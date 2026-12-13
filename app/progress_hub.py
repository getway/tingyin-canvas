# -*- coding: utf-8 -*-
"""ComfyUI 采样进度合成。

为什么要有这一层：
  原来任务进度只有「队列第几位」——提交进 ComfyUI 之后采样到第几步完全不可见，
  一条 H3 视频要跑几分钟，前端只能干巴巴显示「执行中」。ComfyUI 的中途进度
  只通过 `/ws` 广播（`progress_state`：各节点的 value/max），history 要等跑完
  才有条目，轮询是拿不到的。

实现分三层：
  * 步骤计划（step plan）：提交前扫一遍工作流，把每个采样类节点的步数加总当总分母。
    步数不再只认 `steps` 输入——采样器把步数挂在 `sigmas` 上（字符串或连线到
    调度器）时顺着连线取，现代自定义采样器（SamplerCustomAdvanced /
    各家 Continuum 采样器）因此也能被认出来，否则 H3 这类模板永远算不出分母。
  * 时间换算（ETA）：步数占比 ≠ 时间占比。采样结束后还有解码 / 编码，占总时长
    三四成；每步耗时也只有实测才知道。这里记步时（相邻两次 step 的间隔），
    再乘 gen_profiles 里同一条工作流的「尾部/采样」经验比，得出剩余秒数。
    没有经验值就**不给 ETA**——宁可只说「已跑多久」，也不编一个数。
  * 没有计划（拿不到工作流 / 没有采样节点）时退化为「所有进度节点取最大百分比」
    —— 粗但单调，总比没有强。

工程约束：
  * 一台执行端一条读线程，断线退避重连；连接失败静默降级——查不到进度只是
    「显示不出百分比」，绝不能影响生成链路。
  * 复用项目自带的最小 WebSocket 客户端（app/ws_client.py），不引新依赖。
  * 二进制预览帧（采样预览图）带出来落盘（app/preview_frames.py）：帧本身不带
    prompt_id，归属靠事件流里最近一条 `execution_start` / `executing` /
    `progress_state` 认领，所以这里要维护 base → 活跃 prompt_id。同一条路上还有
    一条 JSON 事件（`kj_preview_override`，见 app/preview_inject.py），画面更清楚，
    并且顺手给出采样线程自测的每步耗时。
"""
from __future__ import annotations

import base64
import json
import threading
import time
from typing import Any, Optional

from . import comfy_shell, gen_profiles, preview_frames, ws_client
comfy_shell.bind({"progress_snapshot": lambda pid: snapshot(pid)})  # comfy 不 import 本模块，见 comfy_shell

# 进度记录的保质期：任务收尾后前端可能还来查一两次，过期才清。
TTL = 30 * 60.0
# 没有任务提交时读线程的最低轮询节奏：空转时每秒只做一次 STOP 检查。
READ_IDLE = 1.0

_LOCK = threading.Lock()
# prompt_id -> {"base":, "headers":, "total":, "nodes": {node_id: steps}}
PLANS: dict[str, dict] = {}
# prompt_id -> {"percent":, "step":, "total":, "state":, "ratios":, "updated_at":}
STATES: dict[str, dict] = {}
# 已经起了读线程的 base -> True；线程是 daemon，进程退出即收。
_READERS: dict[str, bool] = {}
# base -> 这条连接上最近在跑的 prompt_id。二进制预览帧不带 prompt_id，
# 只能按「谁在跑」认领；一条读线程对应一台执行端，所以键用 base 而不是全局单值。
_LIVE: dict[str, str] = {}

_STOP = threading.Event()

# 采样器类名基本都带 sampler（KSampler / KSamplerAdvanced / SamplerCustomAdvanced /
# 各家 MagiCompile 采样器）。光看名字不够：KSamplerSelect 也带这个词却是个选择器，
# 所以还要它真的持有步数输入（steps 或 sigmas）。
_SAMPLER_HINTS = ("sampler",)
# 顺着 sigmas 连线往上找步数时最多走几层（防环，也防有人拿 20 层图来玩）
_SIGMA_DEPTH = 3

# 阶段推进表：按 class_type 关键词归类，表里没命中的算「准备」（编码提示词、拼参考图）。
# 顺序即推进方向——采样只前进不回退，所以用等级单调，避免某个后置 Loader 把文案拉回去。
# 加一个节点族 = 加一行数据，不改判定逻辑。
_STAGE_RULES = (
    ("encoding", ("createvideo", "savevideo", "saveaudio", "saveimage", "videocombine", "vhs_")),
    ("decoding", ("vaedecode", "vae_decode")),
    ("loading", ("loader", "loadimage", "loadaudio", "loadvideo")),
)
_STAGE_ORDER = ("preparing", "loading", "sampling", "tail", "decoding", "encoding")

# 阶段 → 用户看得懂的一句话。**词表只有这一份**：任务中心、画布卡片、模型应用页
# 都读 `phase_label`，加一个阶段只改这里，不得到三个前端各写一套措辞。
PHASE_LABEL = {
    "preparing": "准备中",
    "loading": "加载模型",
    "sampling": "采样中",
    "tail": "收尾中",
    "decoding": "解码中",
    "encoding": "编码中",
}


def _reset_for_tests() -> None:
    """清空所有内存状态（仅测试用；读线程留着，反正状态空了它什么都不做）。"""
    with _LOCK:
        PLANS.clear()
        STATES.clear()
        _LIVE.clear()
    preview_frames.reset_for_tests()
    gen_profiles.reset_for_tests()


def _steps_of(node: dict, workflow: dict, depth: int = 0) -> int:
    """一个采样器跑多少步：`steps` 优先，否则数 `sigmas` 的段数。

    `sigmas` 有两种写法：字面量字符串（ManualSigmas 的 `"1, .9882, …, 0"`，n 个值
    对应 n-1 步）与连线（`["147", 0]`，指向 ManualSigmas / BasicScheduler）。
    顺着连线取，是因为「步数挂在调度器上」已经是现代工作流的常见结构。
    """
    inputs = node.get("inputs") if isinstance(node, dict) else None
    if not isinstance(inputs, dict) or depth > _SIGMA_DEPTH:
        return 0
    try:
        steps = int(inputs.get("steps") or 0)
    except (TypeError, ValueError):
        steps = 0
    if steps > 0:
        return steps
    sigmas = inputs.get("sigmas")
    if isinstance(sigmas, str):
        return max(0, len([part for part in sigmas.split(",") if part.strip()]) - 1)
    if isinstance(sigmas, (list, tuple)) and sigmas and isinstance(workflow, dict):
        source = workflow.get(str(sigmas[0]))
        if isinstance(source, dict) and source is not node:
            return _steps_of(source, workflow, depth + 1)
    return 0


def _is_sampler(node: dict) -> bool:
    class_type = str(node.get("class_type") or "").lower()
    if not any(hint in class_type for hint in _SAMPLER_HINTS):
        return False
    inputs = node.get("inputs")
    return isinstance(inputs, dict) and ("steps" in inputs or "sigmas" in inputs)


def _stage_of(class_type: str, sampler: bool = False) -> str:
    """这个节点属于哪个阶段。采样器由步骤计划直接认定，不靠名字猜。"""
    if sampler:
        return "sampling"
    low = str(class_type or "").lower()
    for stage, hints in _STAGE_RULES:
        if any(hint in low for hint in hints):
            return stage
    return "preparing"


def _advance_stage(state: dict, stage: str) -> None:
    """推进阶段（只前进）。停在哪一步比「退回哪一步」更有用：解码后又有节点加载
    权重时，用户看到的仍应是「解码中」，而不是闪回「加载模型」。"""
    if not stage:
        return
    try:
        rank = _STAGE_ORDER.index(stage)
    except ValueError:
        return
    if rank >= int(state.get("stage_rank") or 0):
        state["stage_rank"] = rank
        state["phase"] = stage


def estimate_plan(workflow: dict) -> dict:
    """从工作流里估「总采样步数」与每个节点的步数权重。

    权重取步数而不是「这一步占多少秒」：同一台机器、同一分辨率下每步耗时相近，
    这个近似足够；真正的耗时换算交给 gen_profiles 的尾部比例，不在这里猜。
    denoise < 1 的节点实际跑的步数少于 steps，也仍按 steps 计——误差远小于
    「没有分母」。
    """
    nodes: dict[str, int] = {}
    total = 0
    for node_id, node in (workflow or {}).items():
        if not isinstance(node, dict) or not _is_sampler(node):
            continue
        steps = _steps_of(node, workflow)
        if steps > 0:
            nodes[str(node_id)] = steps
            total += steps
    return {"total": total, "nodes": nodes}


def bind_plan(prompt_id: str, workflow: dict) -> None:
    """提交成功后登记步骤计划，并确保这台执行端有读线程在跑。

    只在任务线程里调用：此刻 thread-local 还绑着选中的执行端，
    prompt_id → target 的映射也已由 mark_submitted 落好。
    """
    prompt_id = str(prompt_id or "")
    if not prompt_id or not isinstance(workflow, dict):
        return
    plan = estimate_plan(workflow)
    # 找回提交时那台机器：进度读线程要连的就是它（多端点池下别的机器没有这条任务）。
    base, headers = "", {}
    from . import comfy  # 延迟导入：comfy 会拉起渠道插件，别拖慢纯读取路径

    target = comfy.target_of(prompt_id)
    if isinstance(target, dict) and target.get("base"):
        base = str(target["base"])
        headers = dict(target.get("headers") or {})
    if not base:
        try:
            from . import channel_plugins

            resolved = channel_plugins.resolve()
            base, headers = str(resolved["base"]), dict(resolved.get("headers") or {})
        except Exception:  # noqa: BLE001 - 拿不到地址就不建线程，进度退化为「无」
            return
    sig = gen_profiles.signature(workflow, plan.get("total") or 0)
    # 经验值在提交时取一次：同一条任务期间它不会变，别每步读盘
    profile = gen_profiles.profile(sig)
    # 节点号 → 类名：`executing` 事件只带节点号，阶段判定要靠这张表（提交时就有整份
    # 工作流，没必要再向执行端问一次）。
    classes = {str(nid): str(node.get("class_type") or "")
               for nid, node in (workflow or {}).items() if isinstance(node, dict)}
    with _LOCK:
        PLANS[prompt_id] = {"base": base, "headers": headers, **plan,
                            "sig": sig, "profile": profile, "classes": classes}
        STATES.setdefault(prompt_id, _new_state())
    _ensure_reader(base, headers)


def has_plan(prompt_id: str) -> bool:
    """这条任务在本进程里有没有登记过步骤计划（重启后为 False）。

    调用方据此判断「要不要从快照把计划接回来」，所以它必须是纯读、不建任何东西。
    """
    with _LOCK:
        return str(prompt_id or "") in PLANS


def _new_state() -> dict:
    return {"percent": 0.0, "pct": 0, "step": 0, "total": 0, "state": "queued",
            "ratios": {}, "updated_at": time.time(),
            # 时间轴：execution_start / 首个采样步 / 末个采样步，用来算步速与尾部
            "t0": 0.0, "sample_start": 0.0, "sample_done": 0.0,
            "speed_step": 0, "speed_at": 0.0, "avg_step_s": 0.0,
            "eta_s": None, "overall": 0.0, "phase": "",
            # 阶段推进的当前等级（只增不减，见 _advance_stage）
            "stage_rank": 0}


def snapshot(prompt_id: str) -> Optional[dict]:
    """取一条任务的合成进度；过期或没有就返回 None（调用方回退到队列位置）。"""
    prompt_id = str(prompt_id or "")
    with _LOCK:
        state = STATES.get(prompt_id)
    if not state:
        return None
    if time.time() - float(state.get("updated_at") or 0) > TTL:
        with _LOCK:
            STATES.pop(prompt_id, None)
        # 任务早就收尾了，预览图留在盘上只会越积越多（画布不会再来读它）
        preview_frames.drop(prompt_id)
        return None
    keys = ("percent", "step", "total", "state", "overall", "phase")
    out = {key: state[key] for key in keys if key in state}
    # 展示用整数百分比（0–100）。**永远不报 100**：到没到终点由任务状态说，
    # 采样跑完还有解码/编码，报 100 就是「卡在 100%」的来源。0 也不报——
    # 前端见到无 pct 就只念阶段与计时，不铺一条假进度条。
    pct = int(state.get("pct") or 0)
    if pct > 0:
        out["pct"] = pct
    label = PHASE_LABEL.get(str(state.get("phase") or ""))
    if label:
        out["phase_label"] = label
    # 负值/零值不出：调用方见到 eta_s 缺失就知道「这单估不出来」，别显示 0 秒
    for key in ("eta_s", "avg_step_s"):
        value = float(state.get(key) or 0)
        if value > 0:
            out[key] = round(value, 3 if key == "avg_step_s" else 1)
    if state.get("preview"):
        # 只有帧号：URL 由调用方按 prompt_id 拼，避免 hub 里再存一份路径约定
        out["preview"] = dict(state["preview"])
    # ratios 是内部累积量，不该漏给调用方
    return out


def _merge_ratios(state: dict, nodes: dict) -> None:
    """progress_state 是增量的：每条消息只带当前活跃节点的读数，历史节点要留着。

    顺手把执行端报的 `max` 记下来：那是**真实步数**，比从 sigmas 条数里数出来的
    估算可信（写死整串 sigma 的节点常常「11 条 sigma 跑 8 步」，按估算当分母
    百分比永远到不了头）。
    """
    ratios = state.setdefault("ratios", {})
    engine = state.setdefault("engine_max", {})
    for node_id, node in (nodes or {}).items():
        if not isinstance(node, dict):
            continue
        try:
            value, maximum = float(node.get("value") or 0), float(node.get("max") or 0)
        except (TypeError, ValueError):
            continue
        if maximum > 0:
            ratio = min(1.0, max(0.0, value / maximum))
            # 只涨不跌：某些后端节点会在收尾时把 value 归零
            ratios[str(node_id)] = max(ratios.get(str(node_id), 0.0), ratio)
            engine[str(node_id)] = int(maximum)


def _weights_of(state: dict, planned: dict) -> dict:
    """每个采样节点占几「步」：执行端报过 max 就用它，没报过才退回估算。"""
    engine = state.get("engine_max") or {}
    weights = {}
    for node_id, weight in (planned or {}).items():
        reported = int(engine.get(str(node_id)) or 0)
        weights[str(node_id)] = reported if reported > 0 else int(weight or 0)
    return weights


def _note_speed(state: dict, total: int, now: float) -> None:
    """从相邻两次 step 的间隔学「每步几秒」。

    一条消息跨了几步就按步均摊——ComfyUI 推得比采样慢时，value 会一次跳 2~3 步，
    直接拿「消息间隔」当步时会高估好几倍。
    """
    step = int(state.get("step") or 0)
    previous = int(state.get("speed_step") or 0)
    last_at = float(state.get("speed_at") or 0)
    if step <= previous:
        return
    if last_at:
        per = (now - last_at) / float(step - previous)
        avg = float(state.get("avg_step_s") or 0)
        # 六四开：单步抖动大（显存回收 / 别的任务抢卡），只取最近趋势
        state["avg_step_s"] = round(per if avg <= 0 else avg * 0.6 + per * 0.4, 4)
    state["speed_step"] = step
    state["speed_at"] = now
    if not state.get("sample_start"):
        state["sample_start"] = now
    if step >= total and not state.get("sample_done"):
        state["sample_done"] = now


def _note_pct(state: dict) -> None:
    """给展示层一个 0–100 的整数。优先时间口径（overall），没有才用步进。

    上限 **99**：真正跑完由任务状态说。采样结束到产物落盘之间还有解码/编码，
    这时候报 100 就是「卡在 100%」——用户会以为死了。
    """
    overall = float(state.get("overall") or 0)
    percent = float(state.get("percent") or 0)
    value = overall if overall > 0 else percent
    state["pct"] = 0 if value <= 0 else min(99, max(1, int(round(value * 100))))


def _note_eta(state: dict, plan: dict, now: float) -> None:
    """剩余秒数 = 采样剩余 + 采样之后的尾部（按同一条工作流的经验比例）。

    两个数据源缺一不可：本任务的实测步速（各机器差异大）、历史的尾部比例
    （采样之外还要多久）。没有经验值时**不产出** eta_s —— 调用方据此只说
    「已跑多久」，不编一个数。
    """
    total = int(state.get("total") or 0)
    if total < 2:
        # 没有步进分母（一步采样 / 无采样器）就没有「剩余几步」可推。阶段与计时
        # 走 executing 那条路，不在这里编倒计时。
        return
    prof = plan.get("profile") or {}
    ratio = float(prof.get("tail_ratio") or 0)
    avg = float(state.get("avg_step_s") or 0)
    if avg <= 0:
        # 还没量到步速：不拿历史平均时长替它——换台机器、换个分辨率就差几倍，
        # 宁可先只说「采样中」，等两三次读数再报倒计时。
        return
    predicted = avg * total
    start_at = float(state.get("sample_start") or 0)
    done_at = float(state.get("sample_done") or 0)
    if done_at:
        # 采样已结束：只剩尾部，已经过去的那段要扣掉
        sampled = max(0.0, done_at - start_at)
        eta = sampled * ratio - (now - done_at)
        _advance_stage(state, "tail")
    else:
        eta = max(0.0, predicted - (now - start_at if start_at else 0.0)) + predicted * ratio
    eta = max(0.0, eta)
    if state.get("eta_s") is not None:
        eta = float(state["eta_s"]) * 0.65 + eta * 0.35      # 平滑：数字别跳
    state["eta_s"] = round(eta, 1)
    elapsed = max(0.0, now - float(state.get("t0") or start_at or now))
    overall = elapsed / (elapsed + eta) if eta > 0 else float(state.get("percent") or 0)
    # 只会往前走；真正完成由 execution_success 决定，这里最多到 99%
    state["overall"] = round(min(0.99, max(float(state.get("overall") or 0), overall)), 4)


def _recompute(prompt_id: str) -> None:
    now = time.time()
    with _LOCK:
        state = STATES.get(prompt_id)
        if state is None:
            return
        plan = PLANS.get(prompt_id) or {}
        ratios = state.get("ratios") or {}
        planned = plan.get("nodes") or {}
        total = int(plan.get("total") or 0)
        # 只有「至少两步」的采样计划才值得报百分比。一步的采样器（放大模板里的
        # steps=1 精修）只有 0 和 100 两档，一上报就是 100%，用户看到的就是
        # 「点下去就已经跑完了」——那不是进度，是噪声，所以干脆不产出。
        if planned and total >= 2:
            weights = _weights_of(state, planned)
            total = sum(weights.values()) or total
            step = 0.0
            for node_id, weight in weights.items():
                step += ratios.get(str(node_id), 0.0) * weight
            percent = min(1.0, step / total)
            state["total"] = total
            state["step"] = int(round(percent * total))
            _advance_stage(state, "sampling")
            _note_speed(state, total, now)
        else:
            # 没有可用的步骤计划：**不拿节点比例冒充整条进度**。之前这里是
            # `max(ratios)`，而纯放大/声音克隆这类没有采样器的工作流里，
            # 第一个完成的节点就是 value=max=1 → 一进来 100%。留给不确定态用。
            percent = 0.0
            state["total"] = 0
            state["step"] = 0
            state["node_ratio"] = round(max(ratios.values()) if ratios else 0.0, 4)
        state["percent"] = round(percent, 4)
        state["state"] = "running"
        state["updated_at"] = now
        _note_eta(state, plan, now)
        _note_pct(state)


def _finish(prompt_id: str, state_name: str) -> None:
    """execution_* 事件：只改状态字样，不动百分比。任务是否真成了由 history 判定。

    顺手把这一单的实测折成画像：采样多久、尾部多久，供下一次估 ETA。
    写盘放在锁外——状态锁不该等 IO。
    """
    now = time.time()
    with _LOCK:
        state = STATES.get(prompt_id)
        if state is None:
            return
        state["state"] = state_name
        state["updated_at"] = now
        plan = dict(PLANS.get(prompt_id) or {})
        sig = str(plan.get("sig") or "")
        start_at = float(state.get("sample_start") or 0)
        done_at = float(state.get("sample_done") or 0)
        total = int(state.get("total") or 0)
        avg = float(state.get("avg_step_s") or 0)
        if not done_at and start_at and total > 0 and avg > 0:
            # 最后一步的 progress_state 有些后端不发：按步速补齐采样结束时刻
            done_at = start_at + avg * total
        tail = max(0.0, now - done_at) if done_at else 0.0
    if state_name == "done" and sig and start_at and done_at:
        gen_profiles.record(sig, done_at - start_at, tail)
    # 收尾即排回收：生成过程中的预览帧只服务「跑着的时候看一眼」，任务完了就是
    # 纯垃圾（每单一个全尺寸 PNG）。延迟几秒是为了收尾那次轮询还能拿到最后一帧，
    # 详见 preview_frames.schedule_drop。
    preview_frames.schedule_drop(prompt_id)


def _claim(base: str, prompt_id: str) -> None:
    """记住「这台执行端此刻在跑谁」——预览帧要靠它认领。"""
    if not base:
        return
    with _LOCK:
        if prompt_id:
            _LIVE[base] = prompt_id
        else:
            _LIVE.pop(base, None)


def _bump(prompt_id: str, ext: str = "") -> None:
    """预览帧换了：把远端看到的帧号 +1，前端拿它当缓存版本号。"""
    with _LOCK:
        state = STATES.setdefault(prompt_id, _new_state())
        frame = state.get("preview") if isinstance(state.get("preview"), dict) else {}
        state["preview"] = {"seq": int(frame.get("seq") or 0) + 1,
                            "ext": ext or frame.get("ext") or "png"}


def _on_executed(base: str, headers: dict, prompt_id: str, data: dict) -> None:
    """`executed` 里的 temp 预览图（工作流挂了 PreviewImage 才有）。

    采样预览走二进制帧，PreviewImage 的图只在这里出现一次；拉回来落成同一张
    「当前画面」，前端不用为两种来源写两套。
    """
    output = data.get("output") if isinstance(data.get("output"), dict) else {}
    images = [item for item in (output.get("images") or [])
              if isinstance(item, dict) and str(item.get("type") or "") == "temp"]
    if not images or not prompt_id:
        return
    blob = preview_frames.fetch_view(base, headers, images[-1])
    if not blob:
        return
    hit = preview_frames.strip_header(blob)
    if hit and preview_frames.save(prompt_id, *hit, source="final"):
        _bump(prompt_id, hit[1])


def _on_preview_override(base: str, data: dict) -> None:
    """采样预览覆盖节点推来的画面（`kj_preview_override`）。

    三种用法，互相不依赖：
      * 画面：`image` 是 base64 的 jpeg / webp / mp4，落盘当「当前帧」；
      * 步速：`avg_step_ms` 是**采样线程自己量的**每步耗时，比我们按事件间隔
        推算的准（消息会被合并、网络会抖），有它就先信它；
      * 动图：`preview_frames > 1` 时推的是该步 latent 抽出来的短片，装了 NVENC 就是
        `video/mp4`、否则 animated webp —— 两条都收（画布那层见到 `kind=video` 会换
        `<video>` 播，见 static/js/canvas-gen-preview.js）。

    这条事件没有 prompt_id，归属靠「这台执行端此刻在跑谁」认领（与二进制帧同一条路）。
    """
    with _LOCK:
        prompt_id = _LIVE.get(base, "")
    if not prompt_id:
        return
    now = time.time()
    try:
        avg_ms = float(data.get("avg_step_ms") or 0)
        step = int(data.get("step") or 0)
    except (TypeError, ValueError):
        avg_ms, step = 0.0, 0
    if avg_ms > 0:
        per = avg_ms / 1000.0
        with _LOCK:
            state = STATES.setdefault(prompt_id, _new_state())
            if not state.get("t0"):
                state["t0"] = now
            if not state.get("sample_start"):
                # 首帧（step=0）就带 sigmas，用它把采样起点回推出来
                state["sample_start"] = max(0.0, now - step * per)
            old = float(state.get("avg_step_s") or 0)
            # 它量的是同一步内部的净耗时，比我们「两次消息的间隔」干净得多
            state["avg_step_s"] = round(per if old <= 0 else old * 0.3 + per * 0.7, 4)
            # 顺手把「步速基准」推到这一步：随后到的 progress_state 按间隔推算时，
            # 会因为 `step <= previous` 直接跳过，不会把更准的这个值搅回去。
            state["speed_step"] = max(int(state.get("speed_step") or 0), step)
            state["speed_at"] = now
    encoded = str(data.get("image") or "")
    if not encoded:
        return
    mime = str(data.get("mime") or "")
    if mime and not mime.startswith(("image/", "video/")):
        return
    try:
        blob = base64.b64decode(encoded)
    except (ValueError, TypeError):
        return
    hit = preview_frames.strip_header(blob)
    if hit and preview_frames.save(prompt_id, *hit, source="kj"):
        _bump(prompt_id, hit[1])


def _note_stage(base: str, prompt_id: str, node_id: str) -> None:
    """`executing` 只带节点号：查提交时存下的节点表，据此推进阶段。

    没有这次查询，「解码中 / 编码中」就无从得知——而它们恰好是百分比跑满之后
    那段最让人以为卡死的等待。
    """
    with _LOCK:
        pid = prompt_id or _LIVE.get(base, "")
        plan = PLANS.get(pid) or {}
        state = STATES.get(pid)
        if state is None:
            return
        if node_id in (plan.get("nodes") or {}):
            _advance_stage(state, "sampling")
            return
        _advance_stage(state, _stage_of((plan.get("classes") or {}).get(node_id, "")))


def _dispatch(message: dict, base: str = "", headers: Optional[dict] = None) -> None:
    """处理一条 ComfyUI WS 广播。只认几类事件，其余（status / 资产索引等）忽略。"""
    if not isinstance(message, dict):
        return
    kind = str(message.get("type") or "")
    data = message.get("data") if isinstance(message.get("data"), dict) else {}
    prompt_id = str(data.get("prompt_id") or "")
    if kind == "progress_state":
        if prompt_id:
            _claim(base, prompt_id)
            nodes_data = data.get("nodes") or {}
            with _LOCK:
                state = STATES.setdefault(prompt_id, _new_state())
                # 计时起点：execution_start 丢了（重连/换连接）也要有个基准
                if not state.get("t0"):
                    state["t0"] = time.time()
                # 这一步是不是采样器在报——判据是步骤计划里有这个节点号，不猜名字。
                # 与「报不报百分比」分开：一步采样不报百分比，但阶段仍是「采样中」。
                planned = (PLANS.get(prompt_id) or {}).get("nodes") or {}
                if any(str(nid) in planned for nid in nodes_data):
                    _advance_stage(state, "sampling")
            _merge_ratios(state, nodes_data)
            _recompute(prompt_id)
    elif kind == "executed" and prompt_id:
        _on_executed(base, headers or {}, prompt_id, data)
    elif kind == "kj_preview_override":
        # 定向事件，载荷里没有 prompt_id：认领不到（没任务在跑 / client_id 被别的
        # 客户端抢走）就只当没见过，绝不贴到别人的任务上。
        _on_preview_override(base, data)
    elif kind == "execution_success" and prompt_id:
        _finish(prompt_id, "done")
    elif kind == "execution_error" and prompt_id:
        _finish(prompt_id, "error")
    elif kind == "execution_interrupted" and prompt_id:
        _finish(prompt_id, "cancelled")
    elif kind == "execution_start" and prompt_id:
        _claim(base, prompt_id)
        with _LOCK:
            state = STATES.setdefault(prompt_id, _new_state())
            state["t0"] = time.time()
            _advance_stage(state, "preparing")
    elif kind == "executing":
        # node 为 None 是「这台机器跑空了」的收尾信号；有节点就说明谁在跑
        node_id = data.get("node")
        _claim(base, prompt_id if node_id is not None else "")
        if node_id is not None:
            _note_stage(base, prompt_id, str(node_id))


def _on_binary(base: str, payload: bytes) -> None:
    """二进制帧：采样预览图。认领不到 prompt_id 就丢——宁可少一帧，不贴错人。"""
    with _LOCK:
        prompt_id = _LIVE.get(base, "")
    if not prompt_id:
        return
    hit = preview_frames.strip_header(payload)
    if not hit:
        return          # UNENCODED_PREVIEW_IMAGE（原始张量）之类，不是图片，跳过
    if preview_frames.save(prompt_id, *hit, source="binary"):
        _bump(prompt_id, hit[1])


# ---------------------------------------------------------------- 读线程

def _ws_url(base: str) -> str:
    url = str(base or "").rstrip("/")
    if url.startswith("https://"):
        return "wss://" + url[len("https://"):] + "/ws?clientId=libtvs"
    if url.startswith("http://"):
        return "ws://" + url[len("http://"):] + "/ws?clientId=libtvs"
    return url + "/ws?clientId=libtvs"


def _reader_loop(base: str, headers: dict) -> None:
    backoff = 1.0
    while not _STOP.is_set():
        try:
            ws = ws_client.WebSocket(_ws_url(base), timeout=READ_IDLE * 5, headers=headers)
        except Exception:  # noqa: BLE001 - 连不上是常态（ComfyUI 没起 / 云端换了地址）
            if _STOP.wait(backoff):
                return
            backoff = min(backoff * 2, 30.0)
            continue
        backoff = 1.0
        try:
            while not _STOP.is_set():
                try:
                    message = ws.read()
                except ws_client.WebSocketTimeout:
                    continue      # 这几秒没有事件，连接是活的
                if message is None:
                    break         # 对端优雅关闭
                opcode, payload = message
                if opcode == 2:
                    # 二进制帧 = 采样预览图。解析失败/写盘失败都不许影响读线程，
                    # 否则一次脏帧就能把整条进度连接带走。
                    try:
                        _on_binary(base, payload)
                    except Exception:  # noqa: BLE001
                        pass
                    continue
                if opcode != 1:
                    continue
                try:
                    data = json.loads(payload.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                try:
                    _dispatch(data, base, headers)
                except Exception:  # noqa: BLE001 - 单条事件出错只丢这一条
                    pass
        except (ws_client.WebSocketError, OSError):
            pass                    # 断线：走下面的重连
        finally:
            try:
                ws.close()
            except Exception:  # noqa: BLE001
                pass
        if _STOP.wait(READ_IDLE):
            return


def _ensure_reader(base: str, headers: dict) -> None:
    with _LOCK:
        if _READERS.get(base):
            return
        _READERS[base] = True
    try:
        threading.Thread(target=_reader_loop, args=(base, headers),
                         name=f"comfy-progress-{base}", daemon=True).start()
    except Exception:  # noqa: BLE001 - 线程起不来就放弃进度，别影响提交
        with _LOCK:
            _READERS.pop(base, None)


def stats() -> dict:
    """给体检/测试看一眼：几张计划、几条状态、几个读线程在跑。"""
    with _LOCK:
        return {"plans": len(PLANS), "states": len(STATES), "readers": sorted(_READERS)}
