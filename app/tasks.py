# -*- coding: utf-8 -*-
"""生成任务：提交 ComfyUI、轮询历史、落盘输出、登记资产。

任务状态保存在内存 + data/tasks/<id>.json，服务重启后仍能查询到结果。

两条「可复现」相关的约定：
  1. 任务文件必须存下**当时的请求内容**（prompt/params/vars/type）。只存 workflow 文件名
     等于什么都没存，重启后既不能收尾也不能重跑。
  2. 提交前调用 snapshots.capture() 落一条跑片快照（含最终 workflow 副本与素材指纹），
     快照写失败不影响生成。
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from typing import Any, Optional

from fastapi import HTTPException

from . import (channels, comfy, comfy_result, config, diag, error_hints, exec_pool, ext,
               health_last_run, native_runner, progress_hub, snapshots, task_outputs,
               tela_runner, workflow_models, workflows)
health_last_run.bind(lambda model_id, limit=1: list_recent(model_id, limit=limit))  # 给体检查最近一次执行

# 采样预览的注入器。开源版**随包发**（视频预览不是内部版能力）；这里留容错是
# 给定制精简包：没有它就不挂预览出口，退回「执行端自己推帧」——提交链路不能
# 因为少这一个模块就起不来。
try:
    from . import preview_inject
except ImportError:                    # 只有精简包才可能缺
    preview_inject = None

LOCK = threading.RLock()
_PERSIST_LOCK = threading.Lock()
TASKS: dict[str, dict] = {}
MAX_PERSISTED = 400
# 同时在跑的任务上限（每条任务一个线程）：只为兜住失控的批量提交，正常使用远够不到；
# 真正的排队在 ComfyUI 自己的队列里，这里不做本地排队（见文件头「不设执行位闸门」）。
MAX_ACTIVE = max(1, int(config.env("MAX_ACTIVE_TASKS", "256") or 256))
_ACTIVE = 0
_ACTIVE_LOCK = threading.Lock()

# 任务记录（任务中心）用的两套标签：状态与来源。
# 「所有任务都是异步任务」——提交立刻返回 task_id，下面这张表就是它们共同的账本，
# 不分本机 ComfyUI / 外部 API / 云端：一套状态值、一份流水、一份出入参。
STATUS_LABEL = {
    "queued": "排队中", "submitting": "提交中", "running": "运行中",
    "succeeded": "成功", "failed": "失败", "cancelled": "已取消",
}
SOURCE_LABEL = {
    "native": "独立推理", "local": "本机 ComfyUI", "external": "外部 API",
    # 云端厂商（RunningHub）已下线：只保留给历史任务显示来源，新任务不再产生。
    "cloud": "云端（已下线）", "plugin": "插件执行端",
    # comfy-local 是 provider 类别（自托管 ComfyUI），同一条链路可以落本机也可以落
    # 云端执行端。按任务实际记录的 endpoint 分开，别把云端跑的显示成「本机」。
    "comfy-cloud": "云端 ComfyUI",
    # 浏览器渠道（豆包）：跑在用户自己已登录的网页里，既不是本机 ComfyUI，
    # 也不是外部 API —— 混进 local 会让任务详情写「来源 本机 ComfyUI」。
    "browser": "豆包（浏览器）",
}
# 各家对「这次花多少」的字段名不统一，列表只认这几个
COST_KEYS = ("credits", "consumeCoins", "coins", "cost", "amount")
# 一条任务的流水最多留这么多步：轮询每秒一次，留全量会把任务文件撑爆
EVENT_LIMIT = 60

# 任务提交后每隔几秒核一次「它还在 ComfyUI 队列/历史里吗」。
# ComfyUI 重启会把排队中的任务连号一起丢掉，只靠 history() 轮询要等到
# COMFY_HISTORY_TIMEOUT（默认一小时）才判超时，期间任务一直 running 且占着执行池。
# 模块级常量，测试可以临时改小。
LOST_CHECK_EVERY = 15.0

# 「查不到」要两次确认：一次探测落空可能只是这一秒问不到 ComfyUI。
# 键是 ComfyUI 的任务号（prompt_id），值是第一次确认它真的不在队列里的时间。
# 只在孤儿任务接回（_recover）时用：那条路径由前端轮询触发，没有循环可以重试，
# 所以把「下一次轮询再确认一次」当成第二探。
_LOST_PROBES: dict[str, float] = {}

# 本地提交**不设执行位闸门**（2026-12-08 拍板）：ComfyUI 自己有队列，客户端再排一次
# 等于双队列 —— 任务在本地干等的时候，ComfyUI 队列里根本看不到它，排不到队首、
# 也不能在 ComfyUI 那边取消；服务一重启这条请求就丢了（旧版那句「任务没跑到 ComfyUI
# 就中断了，请重新提交」正是这么来的）。所以拿到 prompt_id 就把它交给 ComfyUI 队列，
# 排队位置由 `progress.queue_position` 如实转述。
# 云端 / 外部 API 走别人家的算力，本来就不在这条链路上。


def queue_stats() -> dict:
    """在途任务一览（`/api/status` 的 `gen_queue`），外加各插件执行池的占用明细。

    「等待」恒为 0：本地没有自己的队列可以等，排队发生在 ComfyUI 里。
    旧键保留，老前端不会读到 undefined。
    """
    active = {"submitting": 0, "running": 0}
    with LOCK:
        for task in TASKS.values():
            status = str(task.get("status") or "")
            if status in active:
                active[status] += 1
    return {"mode": "direct", "mode_label": "提交即入队（ComfyUI 自己的队列）",
            "submitting": active["submitting"], "running": active["running"],
            "waiting": 0, "limit": 0, "pools": exec_pool.all_stats()}



# 瞬时错误才重试。超时、参数错误、节点报错都不重试——重跑一小时换一个同样的错，
# 只会让用户多等一倍。503 /「实例正在启动」算瞬时：云端容器冷启动就是先答这个。
TRANSIENT_HINTS = (
    "outofmemory", "out of memory", "allocation on device", "cuda error",
    "connection refused", "connection reset", "connection aborted", "max retries exceeded",
    "connectionerror", "temporarily unavailable", "service unavailable", "503", "正在启动",
)


def _transient(exc: Exception) -> bool:
    text = str(exc).lower()
    return any(hint in text for hint in TRANSIENT_HINTS)


def _task_path(task_id: str):
    return config.TASK_DIR / f"{task_id}.json"


def _persist(task: dict) -> None:
    """把一条任务落盘。

    临时名唯一 + 先 fsync 再换名：固定 `.tmp` 时两个线程同时写同一条任务会抢同一个
    临时文件（canvas_store 已经踩过 WinError 5），不 fsync 则崩溃后可能留下全 0 文件。
    换名本身也串行化：Windows 上两个线程同时替换同一个目标会互相拒绝访问，重试还会
    留下临时文件。写不进去要留痕 —— 静默丢掉等于这条任务重启后凭空消失。
    """
    task_id = str(task.get("id") or "")
    try:
        config.TASK_DIR.mkdir(parents=True, exist_ok=True)
        target = _task_path(task["id"])
    except OSError as exc:
        diag.note("tasks.persist", exc, task_id)
        return
    with _PERSIST_LOCK:
        for attempt in range(3):
            tmp = target.with_suffix(f".{uuid.uuid4().hex[:8]}.tmp")
            try:
                with open(tmp, "w", encoding="utf-8") as handle:
                    json.dump(task, handle, ensure_ascii=False)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp, target)
                return
            except PermissionError as exc:
                # 目标被别的进程占着（杀毒 / 编辑器）：等一下再来
                _drop_quietly(tmp)
                if attempt == 2:
                    diag.note("tasks.persist", exc, task_id)
                    return
                time.sleep(0.05 * (attempt + 1))
            except OSError as exc:
                _drop_quietly(tmp)
                diag.note("tasks.persist", exc, task_id)
                return


def _drop_quietly(path) -> None:
    try:
        path.unlink()
    except OSError:
        pass


def _push_event(task: dict, note: str, status: str = "", **extra) -> None:
    """往任务里追加一步流水（提交 → 排队 → 提交远端 → 运行 → 收尾）。

    只记「有意义的状态变化或人工说明」，不记每次进度轮询：`_update` 里只有
    状态真的变了（或显式传了 `event=`）才落到这里，否则每秒一条，翻两页全是噪声。
    """
    events = task.get("events")
    if not isinstance(events, list):
        events = task["events"] = []
    item = {"at": round(time.time(), 3),
            "status": status or str(task.get("status") or ""),
            "note": str(note or "")[:300]}
    item.update(extra)
    events.append(item)
    del events[:-EVENT_LIMIT]


def _prune() -> None:
    """任务文件按 mtime 轮转到 MAX_PERSISTED 条。

    这里清的是**运行时账本**，不是审计载体 —— 别把两件事混在一起：
    对外交付的核验清单（`snapshot_audit`）读的是 `data/snapshots`，那份在
    提交时就固化了 request 全量、最终 workflow 副本与素材指纹，另有
    「500 条/画布、有产物的优先留」的独立轮转。所以任务文件轮转掉不影响
    核验清单的完整性。
    """
    if not config.TASK_DIR.is_dir():
        return
    files = sorted(config.TASK_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime)
    for path in files[:-MAX_PERSISTED]:
        try:
            path.unlink()
        except OSError:
            pass


def _heal_degraded(task: dict) -> dict:
    """历史记录纠偏：兜底产物曾被写成 succeeded，读到就改判 failed。

    产物留着（还能下载），但状态不能再说「成功」——云端那次确实没跑。
    只在读盘时做一次并落盘，不做定时扫描。
    """
    result = task.get("result")
    if str(task.get("status") or "") != "succeeded" or not isinstance(result, dict):
        return task
    if not result.get("degraded"):
        return task
    reason = str(result.get("degraded_reason") or "云端没有产出")
    task["status"] = "failed"
    task["error"] = str(task.get("error") or "") or "云端没有产出：%s" % reason[:300]
    _push_event(task, "兜底产物不计成功，改判失败", "failed")
    try:
        _persist(task)
    except Exception as exc:  # noqa: BLE001 - 落盘失败不该让任务读不出来
        diag.note("tasks.heal_degraded", exc, detail=str(task.get("id") or ""))
    return task


def get(task_id: str) -> Optional[dict]:
    with LOCK:
        task = TASKS.get(task_id)
        if task:
            return dict(task)
    path = _task_path(task_id)
    if not path.is_file():
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            task = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    # 服务重启后内存里没有这个任务：查 ComfyUI 历史把它收尾，否则前端会一直等到超时。
    if task.get("status") in ("queued", "submitting", "running"):
        if task.get("provider") == "native":
            return _abandon(task, "服务重启，独立推理已中断")
        if task.get("provider") == "tela-studio":
            return _abandon(task, "服务重启，Tela Studio 任务已中断")
        if task.get("remote_task_id"):
            task = _finish_offline_task(task)
        else:
            recovered = _recover(task)
            if recovered:
                return _heal_degraded(recovered)
    return _heal_degraded(task)


def _finish_offline_task(task: dict) -> dict:
    """把「云端通道已下线」的历史任务收尾成失败（只改状态，产物与审计记录原样保留）。"""
    task = dict(task)
    task["status"] = "failed"
    task["error"] = str(task.get("error") or "") or "云端通道已下线（RunningHub 已移除），这条任务无法再接回"
    task["finished_at"] = task.get("finished_at") or task.get("updated_at") or 0
    try:
        _persist(task)
    except Exception as exc:  # noqa: BLE001 - 落盘失败不该让历史任务读不出来
        diag.note("tasks.offline_task", exc, detail=str(task.get("id") or ""))
    return task


def _abandon(task: dict, reason: str) -> dict:
    """把「没人会再推进它」的任务收尾成失败，并把快照一起收掉。

    `interrupted` 让前端与审计能区分「跑挂了」和「服务重启把它弄丢了」——
    后者重试一次就好，不该被当成模型/模板的问题去查。
    """
    task.update(status="failed", error=reason, finished_at=time.time(), interrupted=True)
    _push_event(task, reason, "failed", interrupted=True)
    _persist(task)
    with LOCK:
        TASKS.setdefault(task["id"], task)
    snapshot_id = str(task.get("snapshot_id") or "")
    if snapshot_id:
        try:
            snapshots.attach_result(snapshot_id, status="failed", error=reason)
        except Exception:  # noqa: BLE001 - 快照收尾失败不影响任务状态
            pass
    return task


def _recover_ext(task: dict, provider: str) -> Optional[dict]:
    """扩展渠道任务在服务重启后的收尾：委托给扩展注册的 `recover(task, helpers)`。"""
    handler = ext.registry.task_handler_of(provider)
    if handler is None or handler.recover is None:
        return _abandon(
            task,
            f"渠道扩展（{provider}）未安装或已停用，这条旧任务无法接回；"
            "请启用对应扩展后查看，或在画布重新提交")
    helpers = {
        "abandon": _abandon,
        "push_event": _push_event,
        "persist": _persist,
        "remember": _remember_recovered,
    }
    return handler.recover(task, helpers)


def _remember_recovered(task: dict) -> dict:
    with LOCK:
        TASKS.setdefault(task["id"], task)
    return task


def _workflow_of_snapshot(snapshot_id: str) -> dict:
    """恢复路径取回提交时那份最终 workflow。

    少了它，`comfy.outputs_of()` 查不到节点的 `class_type`，`_is_preview()`
    一律判 False —— 工作流里的预览图与「对比器」输出就全被当成正式产物收进
    版本池。多输出模板一次提交会变成七八个版本，而且最终版指针落在最浅的
    那一层（低分辨率预览）上，卡片显示的就是「画质低劣的中间版本」。

    快照缺失/损坏一律退回空 dict：宁可少过滤，也不能让任务收不了产物。
    """
    if not snapshot_id:
        return {}
    try:
        workflow = snapshots.get_workflow(snapshot_id)
    except Exception:  # noqa: BLE001 - 快照文件缺失不该拦住恢复
        return {}
    return workflow if isinstance(workflow, dict) else {}


def _recover(task: dict) -> Optional[dict]:
    """从 ComfyUI 历史接回一个「内存已丢失」的任务。失败一律返回 None，不影响查询。

    只有「不在内存里」的任务才会走到这里 —— 内存里有条目说明本次进程的线程还在推进它，
    绝不能被当成僵尸收掉。三种情况：
      ① 连 ComfyUI 的 prompt_id 都没拿到：进程死在组图/提交之间 → 直接判中断；
      ② 有 prompt_id 但 ComfyUI 历史里没有：还在队列里就继续等，队列和历史都没有
         说明它随 ComfyUI 一起重启没了 → 判中断；
      ③ 历史里跑完了：按成功/失败收尾。

    豆包（浏览器渠道）没有 ComfyUI 任务号，走 `_recover_browser`：产物在网页里，
    口径完全不同，不能拿这段 ComfyUI 的话去判它。
    """
    provider = str(task.get("provider") or "")
    if provider and provider not in ("", "comfy", "comfy-local", "external", "protocol-v2",
                                     "native", "tela-studio", "runninghub"):
        return _recover_ext(task, provider)
    prompt_id = str(task.get("prompt_id") or "")
    if not prompt_id:
        if str(task.get("status") or "") == "submitting":
            # 提交请求已经发出、只是没等到 prompt_id 就断了（进程被杀 / 网络中断）。
            # 这时说「没提交」是错的，自动重投更错：ComfyUI 那边可能正在跑，
            # 重投就是同一份活儿跑两遍，付费渠道还要付两次钱。只能如实标「状态未知」。
            return _abandon(
                task, "提交状态未知：请求已发出但没收到任务号。"
                      "请先到 ComfyUI 队列核对是否已在执行，确认没有在跑再重新提交")
        return _abandon(task, "任务没跑到 ComfyUI 就中断了（服务重启 / 进程退出），请重新提交")
    # 服务重启后 comfy._PROMPT_TARGETS 这个内存映射就没了：历史、队列和产物下载
    # 都得打回提交时那台机器。只查默认端会把云端跑着的任务判成「队列和历史都没有」。
    target = endpoint_target(task)
    with comfy.target_scope(target):
        try:
            entry = comfy.history(prompt_id)
        except Exception:  # noqa: BLE001 - ComfyUI 可能没起来：查不了 ≠ 判死
            return None
    if not entry:
        # 历史里没有，还得分两种：ComfyUI 里确实没这条，和我们压根问不到它。
        # 后者（连接被拒 / 读超时 / 正在重启 / 监听 socket 坏掉）一律不能判死。
        # 2026-11-29 09:21 实测：ComfyUI 的监听 socket 在采样中途坏掉（Accept failed），
        # 我们两次探测都落空，就把一条 33 秒后跑完、出了 5.8MB 成片的任务判成了
        # 「队列与历史都没有」。查不了 ≠ 没了，只有 queue_state 明确说 missing 才算数。
        with comfy.target_scope(target):
            where = comfy.queue_state(prompt_id)
        if where != "missing":
            if where != "unknown":
                _LOST_PROBES.pop(prompt_id, None)
            return None
        # 真不在了也要两次：第一次只记账，隔 LOST_CHECK_EVERY 再确认一次才收尾
        # （与 _execute 里那个循环同一套语义，别让两条路对「丢了」的定义不一样）。
        first = _LOST_PROBES.setdefault(prompt_id, time.time())
        if time.time() - first < LOST_CHECK_EVERY:
            return None
        _LOST_PROBES.pop(prompt_id, None)
        return _abandon(
            task,
            "ComfyUI 的队列和历史里都没有这次提交了（通常是它重启过），任务已中断，请重新提交")
    verdict = comfy_result.judge(entry)
    if verdict["state"] == comfy_result.PENDING:
        # 还在跑（或 history 有条目但 completed=false）。返回 None 表示「下次再查」。
        return None
    if verdict["state"] in (comfy_result.FAILED, comfy_result.CANCELLED,
                            comfy_result.UNAVAILABLE):
        # UNAVAILABLE（跑完了但没有文件输出）也收在这一支：原来它落到
        # 「outputs 为空 → 返回 None」，任务永远停在 running，前端转圈到天荒地老。
        task.update(status="failed", finished_at=time.time(), error=verdict["reason"])
    else:
        try:
            request = task.get("request") or {}
            if not request.get("type"):
                # 老任务文件没存 request：至少把类型补上，产物前缀才不会退化成 comfy_
                request = dict(request, type=task.get("type") or "comfy")
            with comfy.target_scope(target):
                result = task_outputs.collect(
                    _workflow_of_snapshot(str(task.get("snapshot_id") or "")),
                    entry, request, snapshot_id=str(task.get("snapshot_id") or ""),
                    task_id=str(task.get("id") or ""))
        except Exception:  # noqa: BLE001 - 下载失败就保持原状，下次再试
            return None
        task.update(status="succeeded", result=result, error="", finished_at=time.time())
        _attach_snapshot(task, result)
    _persist(task)
    with LOCK:
        TASKS.setdefault(task["id"], task)
    return task


def _with_default_channel(request: dict) -> dict:
    """提交没带 ``exec_targets`` 时按渠道补齐（显式 channel_id 优先，
    没带就跟随全局默认渠道；没设默认保持原行为——空 = 执行池调度）。

    ``gen_api.submit`` 两条分支都写了 exec_targets，这里兜的是直达
    ``tasks.submit`` 的入口（快照重跑、视频插帧）：它们以前不带
    channel_id 就不跟随默认渠道，云端默认时任务还往本机派。
    键存在但为空列表 = 上层已表态（豆包不挂池 / 老配置全池均衡），不动。
    外部 API / 协议 v2 / 豆包不参与 ComfyUI 选机，同样不动。
    """
    if not isinstance(request, dict) or "exec_targets" in request:
        return request
    if str(request.get("provider") or "").strip().lower() in (
            "external", "protocol-v2", "doubao", "runninghub"):
        return request
    try:
        from . import app_exec
        keys = app_exec.channel_keys(
            str(request.get("channel_id") or ""),
            str(request.get("channel_node") or ""))
    except Exception:  # noqa: BLE001 - 渠道读不到不能拖垮提交
        return request
    return {**request, "exec_targets": keys}


def submit(request: dict) -> dict:
    """提交一条任务：落账、起线程、立刻返回 task_id。

    同时在跑的任务有上限（`MAX_ACTIVE`）：每条任务一个线程，失控的批量提交会把进程拖死。
    超限回 429；正常批量远够不到，真正排队的地方是 ComfyUI 自己的队列。
    """
    global _ACTIVE
    request = _with_default_channel(request)
    with _ACTIVE_LOCK:
        if _ACTIVE >= MAX_ACTIVE:
            raise HTTPException(status_code=429, detail=(
                "同时在跑的任务已达上限 %d 条，请等几条收尾后再提交" % MAX_ACTIVE))
        _ACTIVE += 1
    try:
        task_id = f"task_{uuid.uuid4().hex}"
        stamp = time.time()
        task = {
            "id": task_id,
            "task_id": task_id,
            "type": str(request.get("type") or "comfy"),
            "provider": str(request.get("provider") or ""),
            "source_kind": ext.registry.task_source_of(request),
            "model_id": str(request.get("model_id") or ""),
            "status": "queued",
            "created_at": stamp,
            "updated_at": stamp,
            "workflow_json": request.get("workflow_json") if not isinstance(request.get("workflow_json"), dict) else "(inline)",
            "prompt_id": "",
            "snapshot_id": "",
            "request": _slim_request(request),
            "result": None,
            "error": "",
            "events": [],
        }
        _push_event(task, "已提交，任务进入队列（异步执行）", "queued")
        with LOCK:
            TASKS[task_id] = task
        _persist(task)
        threading.Thread(target=_run_guarded, args=(task_id, dict(request)), daemon=True).start()
    except BaseException:
        with _ACTIVE_LOCK:
            _ACTIVE -= 1          # 没起成线程就不能占着名额
        raise
    return {"task_id": task_id, "status": "queued"}


def _run_guarded(task_id: str, request: dict) -> None:
    """线程入口：跑完（无论成败）把在跑计数减一。"""
    global _ACTIVE
    try:
        _run(task_id, request)
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE -= 1


def _merged() -> dict[str, dict]:
    """内存 + 落盘合并成一张表；落盘里「上次进程留下的进行中」先尝试接回。

    接回这一步必须在列表入口做：任务中心是用户最先看到的地方，
    在这里显示一个永远不动的「运行中」，比显示「已中断」更误导。
    """
    rows: dict[str, dict] = {}
    with LOCK:
        for task in TASKS.values():
            rows[str(task.get("id"))] = dict(task)
    if config.TASK_DIR.is_dir():
        for path in config.TASK_DIR.glob("*.json"):
            if path.stem not in rows:
                try:
                    rows[path.stem] = _heal_degraded(json.loads(path.read_text(encoding="utf-8")))
                except (OSError, json.JSONDecodeError):
                    continue
    with LOCK:
        live = set(TASKS)
    for task_id, task in list(rows.items()):
        if task_id in live:
            continue
        if str(task.get("status") or "") not in ("queued", "submitting", "running"):
            continue
        recovered = get(task_id)      # 内部走 _recover：能接回就接回，接不回来就判中断
        if recovered:
            rows[task_id] = recovered
    return rows


def list_recent(model_id: str = "", limit: int = 20,
                node_id: str = "", canvas_id: str = "",
                full_prompt: bool = False) -> list[dict]:
    """最近任务（任务审计的主动入口）：内存 + data/tasks 落盘合并，按创建时间倒序。

    每行自带耗时与审计（报文已脱敏截断）——排错就靠这一屏，不用再逐个任务查。

    `node_id` / `canvas_id` 取自提交时的 snapshot（画布点生成一定会带）：
    外部 agent 点完「生成」只知道自己动了哪个节点，按模型 id 反查会漏掉
    内置模板任务（它们的 model_id 是模板名，见 gen_api.submit 的旧契约分支）。
    """
    rows = _merged()
    want = str(model_id or "").strip()
    want_node = str(node_id or "").strip()
    want_canvas = str(canvas_id or "").strip()
    items = []
    for task in rows.values():
        if want and _row_model_id(task) != want:
            continue
        snap = (task.get("request") or {}).get("snapshot") or {}
        if want_node and str(snap.get("node_id") or "") != want_node:
            continue
        if want_canvas and str(snap.get("canvas_id") or "") != want_canvas:
            continue
        items.append(_audit_row(task, full_prompt))
    items.sort(key=lambda t: -(t.get("created_at") or 0))
    return items[: max(1, min(50, int(limit or 20)))]


def _row_model_id(task: dict) -> str:
    mid = str(task.get("model_id") or "")
    if mid:
        return mid
    return str(((task.get("request") or {}).get("params") or {}).get("model") or "")


# 模型使用统计的缓存：选择弹窗每开一次就问一次，不能每次都把 400 个任务文件重读一遍。
# 键里带 days，换个窗口不命中旧结果。
_STATS_CACHE = {"at": 0.0, "days": 0, "data": None}


def usage_stats(days: int = 7, ttl: float = 60.0) -> dict[str, dict]:
    """近 N 天按模型聚合：`{"calls": n, "last": 时间戳}`。

    口径与任务中心一致（`_row_model_id`：内置模板那种 model_id 为空、真值写在
    `params.model` 里的老记录也算得到）。失败任务照样计入——用户问的是「用了几次」，
    不是「成功几次」。只读 `data/tasks`，不碰 ComfyUI、不建任务。
    """
    window = max(1, min(30, int(days or 7)))
    now = time.time()
    cached = _STATS_CACHE
    if cached["data"] is not None and cached["days"] == window and now - cached["at"] < ttl:
        return cached["data"]
    since = now - window * 86400
    out: dict[str, dict] = {}
    if config.TASK_DIR.is_dir():
        for path in config.TASK_DIR.glob("*.json"):
            try:
                task = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            mid = _row_model_id(task)
            if not mid:
                continue
            created = float(task.get("created_at") or 0)
            row = out.setdefault(mid, {"calls": 0, "last": 0})
            row["last"] = max(row["last"], created)
            if created >= since:
                row["calls"] += 1
    for row in out.values():
        row["last"] = round(row["last"], 3)
    cached.update({"at": now, "days": window, "data": out})
    return out


def _audit_row(task: dict, full_prompt: bool = False) -> dict:
    started = task.get("started_at") or 0
    finished = task.get("finished_at") or 0
    created = task.get("created_at") or 0
    prompt = str((task.get("request") or {}).get("prompt") or "")
    row = {
        "id": task.get("id"),
        "task_id": task.get("task_id") or task.get("id"),
        "status": task.get("status"),
        "type": task.get("type"),
        "provider": task.get("provider") or "",
        "model_id": _row_model_id(task),
        # 提交时挂的来源（画布点生成带 canvas_id / node_id / segment_id）：
        # 外部 agent 点完生成后要按节点查「这条任务」，只认模型 id 会漏掉
        # 内置模板任务。列表行带出来，调一次 list 就够。
        "node_id": str(((task.get("request") or {}).get("snapshot") or {}).get("node_id") or ""),
        "canvas_id": str(((task.get("request") or {}).get("snapshot") or {}).get("canvas_id") or ""),
        "prompt": prompt[:120],
        "created_at": created,
        "queued_s": (max(0, round(started - created)) if started and created else None),
        # 中断任务的 finished_at 是「服务重启后我们补记的」，减出来那一段不是真的跑过：
        # 报了反而让人以为它跑了 46 分钟。中断的任务不给运行时长。
        "run_s": (None if task.get("interrupted")
                  else (round(finished - started) if finished and started else None)),
        # 重试痕迹：被闸门/瞬时错误拖过的任务，光看 run_s 会以为是「跑得慢」
        "attempt": task.get("attempt"),
        "retry_count": task.get("retry_count"),
        "error": str(task.get("error") or "")[:300],
        # 「服务重启把它丢了」要和「跑挂了」分开：前者重提一次就好，
        # 后者才需要查模型/模板。前端据此选状态文案与颜色。
        "interrupted": bool(task.get("interrupted")),
        # comfy-local 是 provider 类别（相对 h3 / 模型接入登记的厂商），不是机器位置：
        # 同一类任务可以落在本机，也可以落在云端执行端。真正跑在哪看 endpoint，
        # 列表不带这个字段的话，前端只能显示「本地 ComfyUI 任务」——云端任务被误读。
        "endpoint": str(task.get("endpoint") or ""),
        # ComfyUI 任务的报文留痕在快照里（工作流 + 参数），列表没审计时给这个 id
        "snapshot_id": str(task.get("snapshot_id") or ""),
        "audit": task.get("audit") or {},
        # 成功任务带出产物 URL（不整份 result：workflow_json/items 太重）。
        # 模型应用页「最近任务」点选后靠它把生图结果往右侧大图区回放。
        "result_preview": _result_preview(task),
    }
    if full_prompt:
        # 列表里的 `prompt` 只作「任务中心」的一行摘要（120 字够认人）。但画布的
        # 结果自愈会把它当成「那一版的提示词快照」写进版本池——摘要写进去就是
        # 永久截断（采纳旧版还会把它写回节点提示词）。所以按需再带一份原文，
        # 只给确实要还原版本的那条路（`canvas-task-recover.js`）用。
        row["prompt_full"] = prompt
    return row


def _result_preview(task: dict) -> dict:
    """历史行里的产物速览：分类 URL 列表，供前端渲染回放，不含工作流/参数原文。"""
    result = task.get("result") or {}
    if not isinstance(result, dict):
        return {}
    preview = {}
    for key in ("images", "videos", "audios", "texts", "files"):
        urls = [u for u in (result.get(key) or []) if isinstance(u, str) and u]
        if urls:
            preview[key] = urls[:8]
    return preview


def _slim_request(request: dict) -> dict:
    """任务文件里保存的请求副本：够审计、够人工重跑，不含整份 workflow。"""
    workflow_json = request.get("workflow_json")
    return {
        "type": request.get("type") or "",
        "provider": request.get("provider") or "",
        "model_id": request.get("model_id") or "",
        "client_id": request.get("client_id") or "",
        "prompt": request.get("prompt") or "",
        "params": request.get("params") or {},
        "vars": request.get("vars") or {},
        **({"refs": request.get("refs") or {}, "ref_convert": False} if request.get("provider") in ("native", "tela-studio") else {}),
        "ui_options": request.get("ui_options") or {},
        # 挂了哪些 LoRA 要能审计：以前 request 不回显，跑完查不到挂了什么
        "loras": request.get("loras") or [],
        "output_route": request.get("output_route") or "",
        # 静音出片（workflows._strip_output_audio 消费）：留档才能重放出一样的无声片
        "mute_audio": request.get("mute_audio") or False,
        "workflow_json": workflow_json if isinstance(workflow_json, str) else "(inline)",
        "snapshot": request.get("snapshot") or {},
    }


TERMINAL = ("succeeded", "failed", "cancelled")


# ------------------------- 任务记录（任务中心） -------------------------
#
# 各执行端统一异步提交，任务表保留请求、进度、产物与审计流水。

def source_of(task: dict) -> str:
    """执行端归类：browser（豆包网页）/ external（第三方 REST）/ cloud（已下线的云端通道，只有旧任务）/ local（本机 ComfyUI）。

    「模型接入」登记的模型（protocol-v2）在展示上等同 external：都是打厂商接口、
    都要等对方队列、都可能按次计费。差别只在执行器走哪条代码，不该让任务中心多一列。
    """
    if task.get("provider") in ("native", "tela-studio"):
        return "native"
    remote = str(task.get("remote_provider") or "")
    if remote in ("external", "protocol-v2"):
        return "external"
    # runninghub 只在历史任务里还留着（通道 2026-11-22 已下线），照旧归到「云端」，
    # 免得老记录被重新分类成本机任务。
    if remote == "runninghub":
        return "cloud"
    result = task.get("result") or {}
    kind = str(result.get("provider") or result.get("type") or "")
    if kind == "external":
        return "external"
    if kind == "runninghub":
        return "cloud"
    provider = str(task.get("provider") or "")
    if provider in ("external", "protocol-v2"):
        return "external"
    if provider == "runninghub":
        return "cloud"
    # 扩展渠道（如本机浏览器渠道）：先查扩展注册表，再读任务落盘的 source_kind。
    ext_source = ext.registry.task_source_of(task)
    if ext_source:
        return ext_source
    # 剩下的都是自托管 ComfyUI（provider=comfy-local）。跑在本机还是云端执行端，
    # 看任务落下的 endpoint：它是执行池 lease.target.base。老任务没这个字段，
    # 继续算本机——不能凭空把历史记录改头换面。
    if _remote_endpoint(task.get("endpoint")):
        return "comfy-cloud"
    return "local"


def _remote_endpoint(endpoint: Any) -> bool:
    """endpoint 是不是一台远程 ComfyUI（不是 127.0.0.1 / localhost）。"""
    value = str(endpoint or "").strip()
    if not value:
        return False
    host = re.split(r"^https?://", value, maxsplit=1)[-1].split("/")[0].split(":")[0].lower()
    return host not in ("127.0.0.1", "localhost", "::1", "")


def endpoint_target(task: dict) -> Optional[dict]:
    """从任务落盘的 endpoint 还原这次提交的执行端路由。

    `comfy._PROMPT_TARGETS` 只活在内存里：服务重启后，用户点「取消」或前端轮询
    进度时会找不到提交时那台机器，`_prompt_scope` 直接落回默认端（本机 8188），
    于是本地标了「已取消」、远程那条还在队列里堵着——2026-12-12 声音克隆那次
    就是这样。任务文件里的 `endpoint` 是提交时 lease.target["base"]，重启后还在。

    先按地址回执行池找端点，复用它的 token_env / token_file 和四档超时；端点
    已经从池里删掉时也退回只带 base 的最小 target —— 老任务仍能取消/收尾，
    不会误打到本机默认端。
    """
    base = str(task.get("endpoint") or "").strip().rstrip("/")
    if not base:
        return None
    try:
        nodes = channels.all_nodes()
    except Exception:  # noqa: BLE001 - 执行池配置坏了也不能取消不了老任务
        nodes = []
    for row in nodes:
        if str(row.get("url") or "").rstrip("/") != base:
            continue
        try:
            cfg = exec_pool.load(row["pid"])
            ep = next((e for e in cfg.get("endpoints") or []
                       if str(e.get("id")) == str(row.get("endpoint_id"))), None)
            if ep:
                return exec_pool.target_of(ep, cfg, row["pid"])
        except Exception:  # noqa: BLE001 - 单个端点配置坏掉就退回最小 target
            pass
    return {"base": base}


def cost_of(task: dict) -> float:
    """这次任务花了多少（积分/额度）。各家字段名不同，按 COST_KEYS 依次找。"""
    candidates = [(task.get("result") or {}).get("usage")]
    audit = task.get("audit")
    if isinstance(audit, dict) and isinstance(audit.get("response"), dict):
        candidates.append(audit["response"].get("usage"))
    for usage in candidates:
        if not isinstance(usage, dict):
            continue
        for key in COST_KEYS:
            try:
                value = float(usage.get(key))
            except (TypeError, ValueError):
                continue
            if value:
                return round(value, 2)
    return 0.0


def _elapsed_of(task: dict) -> Optional[float]:
    started = task.get("started_at") or 0
    finished = task.get("finished_at") or 0
    if started and finished:
        return round(finished - started, 1)
    if started and str(task.get("status") or "") in ("submitting", "running"):
        return round(time.time() - started, 1)
    return None


def _refs_of(request: dict) -> list[dict]:
    """入参里的参考素材：画布传的是文件名，外部渠道可能已经是 URL。"""
    params = request.get("params") if isinstance(request.get("params"), dict) else {}
    raw = params.get("images") or params.get("refs") or []
    out = []
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, str):
            out.append({"kind": "image", "name": item.split("/")[-1], "src": item})
        elif isinstance(item, dict):
            src = str(item.get("url") or item.get("name") or item.get("path") or "")
            out.append({"kind": str(item.get("kind") or "image"),
                        "name": src.split("/")[-1], "src": src})
    return out[:24]


_ADOPT_LOCK = threading.Lock()
# prompt_id -> 上次尝试接回的时间。接不回来（快照没落盘 / 计划估不出）时按
# ADOPT_RETRY 节流，别让列表接口每秒读一次磁盘。
_ADOPT_TRIED: dict[str, float] = {}
ADOPT_RETRY = 30.0


def _adopt_running(task: dict, prompt_id: str) -> None:
    """把一条「已经在跑但本进程不认识」的任务接回来。

    步骤计划、阶段表、WS 读线程都只在提交那一刻建起来。服务重启（改代码、换端口、
    崩了自动拉起）之后，正在跑的任务在内存里彻底失联：百分比、阶段、**采样预览帧**
    全都没有——用户看到的就是卡片上一个转不完的圈。这里按任务自己的快照重新登记
    一次计划，读线程随之重建，下一批事件就能接上（帧按 prompt_id 落回同一张）。
    """
    if progress_hub.has_plan(prompt_id):
        return
    now = time.time()
    with _ADOPT_LOCK:
        if now - float(_ADOPT_TRIED.get(prompt_id) or 0) < ADOPT_RETRY:
            return
        _ADOPT_TRIED[prompt_id] = now
        if len(_ADOPT_TRIED) > 500:      # 长跑服务里别让它无限长：只留最近这批
            for key in sorted(_ADOPT_TRIED, key=_ADOPT_TRIED.get)[:200]:
                _ADOPT_TRIED.pop(key, None)
    snapshot_id = str(task.get("snapshot_id") or "")
    if not snapshot_id:
        return
    try:
        workflow = snapshots.get_workflow(snapshot_id)
    except Exception as exc:  # noqa: BLE001 - 接不回只丢进度，不影响生成
        diag.note("progress_hub.adopt.load", exc, detail=snapshot_id)
        return
    if not isinstance(workflow, dict) or not workflow:
        return
    try:
        progress_hub.bind_plan(prompt_id, workflow)
    except Exception as exc:  # noqa: BLE001
        diag.note("progress_hub.adopt.bind", exc, detail=prompt_id[:12])


def _live_progress(task: dict) -> dict:
    """运行中的任务取一次实时进度。

    外部 / 云端由执行器自己把 `progress` 回写进任务；本机 ComfyUI 没有持久化进度，
    只能现查队列。**只在有活跃任务时才查**（通常 0～2 条），不会把列表拖慢。
    """
    status = str(task.get("status") or "")
    progress = task.get("progress") if isinstance(task.get("progress"), dict) else {}
    if status not in ("queued", "submitting", "running"):
        return {}
    prompt_id = str(task.get("prompt_id") or "")
    if not prompt_id or task.get("remote_provider"):
        return progress
    _adopt_running(task, prompt_id)
    try:
        with comfy.target_scope(endpoint_target(task)):
            live = comfy.progress(prompt_id) or progress
    except Exception:  # noqa: BLE001 - 进度查不到不该让列表 500
        return progress
    # 计时起点也存在内存里（mark_submitted 的 _PROMPT_STARTED），重启后一样会丢。
    # 任务自己记着 started_at，按它补一次，免得「已用 0 秒」一直不动。
    if not live.get("elapsed") and task.get("started_at"):
        try:
            live["elapsed"] = max(0, int(time.time() - float(task["started_at"])))
        except (TypeError, ValueError):
            pass
    return live


def _eta_text(eta) -> str:
    """剩余时间的人话。粗粒度报，不报秒级跳动：估得准的是量级，不是个位。

    低于 5 秒按 5 秒报、超过 10 分钟按 5 分钟报——报「还剩 137 秒」既不可靠，
    也让人以为这数很精确。
    """
    try:
        seconds = float(eta)
    except (TypeError, ValueError):
        return ""
    if seconds <= 0:
        return ""
    if seconds < 60:
        return " · 约 %d 秒" % max(5, int(round(seconds / 5.0)) * 5)
    minutes = seconds / 60.0
    if minutes < 10:
        return " · 约 %d 分" % max(1, int(round(minutes)))
    return " · 约 %d 分钟" % max(5, int(round(minutes / 5.0)) * 5)


def _elapsed_text(elapsed) -> str:
    """「已用 24 秒」。没有百分比可报的阶段（加载模型、解码、编码）也得让数字在动——
    一个不动的界面和卡死没有区别。"""
    try:
        seconds = float(elapsed)
    except (TypeError, ValueError):
        return ""
    if seconds < 1:
        return ""
    if seconds < 60:
        return " · 已用 %d 秒" % int(seconds)
    return " · 已用 %d 分" % int(seconds // 60)


# 阶段 → 用户看得懂的一句话。词表在 progress_hub 里（唯一一份），
# 这里只做转发：前端也只读后端算好的 `phase_label`。
_PHASE_LABEL = progress_hub.PHASE_LABEL


def progress_text(task: dict, progress: dict) -> str:
    """一句话说清「现在卡在哪」：排队第几位 / 等第三方 / 执行端没响应。"""
    status = str(task.get("status") or "")
    progress = progress or {}
    if status == "queued":
        pos = int(progress.get("queue_position") or 0)
        return ("排队中 · 前面还有 %d 个" % pos) if pos > 0 else "排队中"
    if status == "submitting":
        return str(progress.get("text") or "正在提交")
    if status == "running":
        if progress.get("remote"):
            return str(progress.get("text") or "第三方生成中")
        if progress.get("state") == "offline":
            return "执行端无响应"
        pos = int(progress.get("queue_position") or 0)
        if pos > 0:
            return "排队中 · 前面还有 %d 个" % pos
        # WS 采样进度（progress_hub）：按阶段说话。百分比只认 `pct`（后端已经按
        # 时间口径算好、且封顶 99），没有就降级成「percent 步进」——老调用方只传
        # percent 时仍然能显示；再没有就只说阶段 + 已用多久。
        phase = str(progress.get("phase") or "")
        label = str(progress.get("phase_label") or _PHASE_LABEL.get(phase, ""))
        percent = progress.get("percent")
        pct = int(progress.get("pct") or 0)
        if pct <= 0 and percent:
            pct = min(99, max(1, int(round(float(percent) * 100))))
        step, total = int(progress.get("step") or 0), int(progress.get("total") or 0)
        # 步数明细只在真的有多步可数时报：一步采样（放大模板的精修）报「1/1 步」等于废话。
        detail = "（采样 %d/%d 步）" % (step, total) if total >= 2 and step > 0 else ""
        if label:
            if pct > 0:
                return "%s · %d%%%s%s" % (label, pct, detail,
                                          _eta_text(progress.get("eta_s")))
            return label + _elapsed_text(progress.get("elapsed"))
        if pct > 0:
            return "执行中 · %d%%%s%s" % (pct, detail, _eta_text(progress.get("eta_s")))
        return "执行中" + _elapsed_text(progress.get("elapsed"))
    return ""


def preview_of(task: dict, progress: dict) -> Optional[dict]:
    """生成过程的实时预览帧：有帧才给地址，`seq` 当缓存版本号。

    帧是 ComfyUI 采样途中推过来的小图（progress_hub → preview_frames 落盘），
    只有本地 ComfyUI 链路有；云端 / 第三方没有这一路，返回 None 前端就不显示。

    **给地址是本函数存在的理由**：hub 与 comfy 那两层只回帧号（`{seq, ext}`），
    因为路径约定不该散落到它们那里；少了这个 `url`，画布卡片那层 `<img>` 就没东西
    可挂——现象是「任务在跑、百分比在跳，画面一直是黑的」。
    """
    frame = (progress or {}).get("preview")
    prompt_id = str(task.get("prompt_id") or "")
    seq = int(frame.get("seq") or 0) if isinstance(frame, dict) else 0
    if not prompt_id or seq <= 0:
        return None
    ext = str(frame.get("ext") or "")
    # 卡片那层按 kind 决定挂 <img> 还是 <video>：动图预览（mp4）只有 <video> 播得动，
    # 让前端去嗅扩展名等于把这条约定复制一份出去。
    kind = "video" if ext in ("mp4", "webm") else "image"
    return {"seq": seq, "ext": ext, "kind": kind,
            "url": f"/api/gen/preview/{prompt_id}?v={seq}"}


def row_of(task: dict, *, name: str = "") -> dict:
    status = str(task.get("status") or "")
    source = source_of(task)
    created = task.get("created_at") or 0
    started = task.get("started_at") or 0
    finished = task.get("finished_at") or 0
    result = task.get("result") or {}
    progress = _live_progress(task)
    return {
        "task_id": task.get("task_id") or task.get("id"),
        "id": task.get("id"),
        "status": status,
        "status_label": STATUS_LABEL.get(status, status),
        # 服务重启弄丢的那条：和「跑挂了」分开，重提一次就好，不该去查模板
        "interrupted": bool(task.get("interrupted")),
        "cancelled": bool(task.get("cancelled")),
        "source": source,
        "source_label": SOURCE_LABEL.get(source, source),
        # 云端 ComfyUI 的来源徽标要带地址，否则「云端」和「本机」在屏幕上一样含糊
        "endpoint": str(task.get("endpoint") or ""),
        "type": task.get("type") or "",
        "model_id": _row_model_id(task),
        "name": name or task.get("workflow_name") or _row_model_id(task) or "画布任务",
        "prompt": str((task.get("request") or {}).get("prompt") or "")[:160],
        "created_at": created,
        "started_at": started,
        "finished_at": finished,
        "queued_s": (max(0, round(started - created)) if started and created else None),
        # 中断任务的 finished_at 是「重启后补记的」，减出来不是真跑过的时间
        "run_s": (None if task.get("interrupted")
                  else (round(finished - started) if finished and started else None)),
        "elapsed_s": _elapsed_of(task),
        "cost": cost_of(task),
        "attempt": task.get("attempt"),
        "retry_count": task.get("retry_count"),
        "error": str(task.get("error") or "")[:300],
        "remote_task_id": str(task.get("remote_task_id") or ""),
        "snapshot_id": str(task.get("snapshot_id") or ""),
        "outputs": list(result.get("outputs") or [])[:8],
        "progress": progress,
        "progress_text": progress_text(task, progress),
        # 生成过程预览帧（本地 ComfyUI 才有）；前端按 node_id 把图叠在对应节点上
        "preview": preview_of(task, progress),
        "node_id": str(((task.get("request") or {}).get("snapshot") or {}).get("node_id") or ""), "canvas_id": str(((task.get("request") or {}).get("snapshot") or {}).get("canvas_id") or ""), "snapshot_label": str(((task.get("request") or {}).get("snapshot") or {}).get("label") or ""),
        # 「重新生成」：本地靠快照原样重跑，远端靠留存的入参重发
        "can_retry": bool(task.get("snapshot_id") or source in ("native", "external", "cloud")),
    }


def search(*, q: str = "", status: str = "", source: str = "", since: float = 0.0,
           until: float = 0.0, limit: int = 20, offset: int = 0) -> dict:
    """任务中心列表：关键词 / 状态 / 来源 / 时间范围，返回当页 + 汇总。

    汇总按**过滤后的全集**算（不是当页），否则「计费合计」翻页就变，等于没算。
    """
    rows = _merged()
    items = [row_of(task) for task in rows.values()]

    keyword = str(q or "").strip().lower()
    if keyword:
        words = [w for w in keyword.split() if w]

        def hit(row: dict) -> bool:
            blob = " ".join(str(row.get(key) or "") for key in
                            ("task_id", "model_id", "name", "prompt", "error", "remote_task_id")).lower()
            return all(word in blob for word in words)
        items = [row for row in items if hit(row)]

    want_status = {s.strip() for s in str(status or "").split(",") if s.strip()}
    if want_status:
        # active 是伪状态：用户关心的是「还在跑的那几条」，不该让他自己拼三个值
        if "active" in want_status:
            want_status |= {"queued", "submitting", "running"}
            want_status.discard("active")
        items = [row for row in items if row["status"] in want_status]

    want_source = str(source or "").strip()
    if want_source:
        items = [row for row in items if row["source"] == want_source]

    if since:
        items = [row for row in items if (row.get("created_at") or 0) >= since]
    if until:
        items = [row for row in items if (row.get("created_at") or 0) <= until]

    items.sort(key=lambda row: -(row.get("created_at") or 0))
    summary = {
        "count": len(items),
        "by_status": {key: sum(1 for row in items if row["status"] == key)
                      for key in STATUS_LABEL},
        "active": sum(1 for row in items if row["status"] in ("queued", "submitting", "running")),
        "run_s": round(sum(row.get("run_s") or 0 for row in items), 1),
        "cost": round(sum(row.get("cost") or 0 for row in items), 2),
    }
    limit = max(1, min(100, int(limit or 20)))
    offset = max(0, int(offset or 0))
    return {"items": items[offset:offset + limit], "total": len(items),
            "limit": limit, "offset": offset, "summary": summary}


def detail(task_id: str) -> Optional[dict]:
    """任务详情：入参（含最终 workflow）+ 出参 + 审计报文 + 状态流水。"""
    task = get(task_id)
    if not task:
        return None
    request = task.get("request") if isinstance(task.get("request"), dict) else {}
    result = task.get("result") if isinstance(task.get("result"), dict) else {}
    snapshot_id = str(task.get("snapshot_id") or "")
    workflow: dict = {}
    if snapshot_id:
        try:
            workflow = snapshots.get_workflow(snapshot_id) or {}
        except Exception:  # noqa: BLE001 - 快照丢了不该让详情打不开
            workflow = {}
    io_in = {
        "model_id": _row_model_id(task),
        "type": task.get("type") or "",
        "workflow_name": task.get("workflow_name") or "",
        "prompt": request.get("prompt") or "",
        "params": request.get("params") or {},
        "vars": request.get("vars") or {},
        "ui_options": request.get("ui_options") or {},
        "output_route": request.get("output_route") or "",
        "mute_audio": request.get("mute_audio") or False,
        "refs": _refs_of(request),
        "workflow": workflow,
    }
    io_out = {
        "items": result.get("items") or [],
        "outputs": result.get("outputs") or [],
        "usage": result.get("usage") or {},
        "error": task.get("error") or "",
        "remote_task_id": str(task.get("remote_task_id") or ""),
        # 云端跑不成时回落到预览取片，产物是工作流里的历史成片——界面要如实说明
        "degraded": bool(result.get("degraded")),
        "note": str(result.get("note") or ""),
        "degraded_reason": str(result.get("degraded_reason") or ""),
    }
    return {
        "task": task,
        "row": row_of(task),
        "io": {"in": io_in, "out": io_out},
        "audit": task.get("audit") or {},
        "events": task.get("events") or [],
        "snapshot": {"snapshot_id": snapshot_id, "has_workflow": bool(workflow)},
    }


def resubmit(task_id: str) -> dict:
    """按记录再跑一次（任务中心「重新生成」）。

    - 本机 ComfyUI：走快照原样重跑（素材先对齐，seed 用当时那个）；
    - 外部 / 云端：用留存的入参重发，模型与参数都取自当时那条记录。
    拿不到可复现的输入就抛 ValueError，让接口回 409 并说清楚缺什么。
    """
    task = get(task_id)
    if not task:
        raise ValueError("任务不存在，可能服务已重启或记录已过期")
    source = source_of(task)
    snapshot_id = str(task.get("snapshot_id") or "")
    if source == "local" and snapshot_id:
        return snapshots.rerun(snapshot_id, {"label": "rerun of %s" % task_id}, submit=submit)
    request = task.get("request") if isinstance(task.get("request"), dict) else {}
    model_id = _row_model_id(task)
    if source == "native":
        return submit({**request, "snapshot": {"label": "rerun of " + task_id}})
    if source in ("external", "cloud") and model_id:
        params = dict(request.get("params") or {})
        params.setdefault("model", model_id)
        submitted = submit({
            "type": task.get("type") or "comfy",
            "provider": task.get("provider") or "",
            "model_id": model_id,
            "prompt": request.get("prompt") or "",
            "params": params,
            "ui_options": request.get("ui_options") or {},
            "output_route": request.get("output_route") or "",
            "mute_audio": request.get("mute_audio") or False,
            "snapshot": {"label": "rerun of %s" % task_id, "parent": snapshot_id or ""},
        })
        return {"task_id": submitted["task_id"], "snapshot_id": "", "seed": None,
                "media_checked": 0}
    raise ValueError("这条任务没留下可复现的入参（缺快照，也没有模型与参数），请回画布重新生成")


def _update(task_id: str, **patch) -> None:
    """改任务字段；状态真的变了（或调用方显式传了 `event=`）就补一条流水。

    `event` 不写进任务本身，只落进 events —— 它描述的是「为什么变」，不是字段。
    """
    note = patch.pop("event", None)
    with LOCK:
        task = TASKS.get(task_id)
        if not task:
            return
        # 取消之后不许后台线程把状态改回 running / succeeded：
        # 前端是按状态收尾的，跳回去会让它以为还在跑（甚至把取消说成失败重来一次）。
        if task.get("cancelled") and patch.get("status") not in (None, "failed", "cancelled"):
            patch.pop("status", None)
            if not patch:
                return
        before = task.get("status")
        task.update(patch)
        task["updated_at"] = time.time()
        after = task.get("status")
        if note or (after and after != before):
            _push_event(task, note or STATUS_LABEL.get(str(after), str(after)), str(after or ""))
        snapshot = dict(task)
    _persist(snapshot)
    # 终态不再写消息收件箱（12-13）：任务结果只走活动栏 / 任务账本，邮件铃铛
    # 只收系统通知。要加「任务完成提示」请加到 canvas-activity.js，别回到 messages。


def _cancel_requested(task_id: str) -> bool:
    with LOCK:
        task = TASKS.get(task_id)
        return bool(task and task.get("cancelled"))


def cancel(task_id: str) -> Optional[dict]:
    """取消一个生成任务。已经结束的任务按幂等处理，不报错。

    状态落成 `failed` 而不是 `cancelled`，是**故意的**：
    前端的 waitTask 只认 succeeded / failed（那是上游代码，R3 不许改），
    写 `cancelled` 它会当作"还没完"继续每秒轮询，一直转到 4000 次为止——
    等于把后端的等待搬到了前端。取消标记另存在 `cancelled: true` 上，审计够用。

    先落状态再通知 ComfyUI：反过来的话，通知期间前端来查还是 running，
    用户会以为没点上而重复点。
    """
    with LOCK:
        task = TASKS.get(task_id)
    if not task:
        # 服务重启过：内存里没有这个任务，但磁盘上有。不捞的话用户点取消会拿到 404，
        # 那条"卡住"的任务就永远卡着——正是这个功能要解决的场景。
        # 放在锁外取：get() 里可能走 _recover 连 ComfyUI，别把整张任务表堵住。
        task = get(task_id)
        if not task:
            return None
    with LOCK:
        task = TASKS.get(task_id) or task
        TASKS[task_id] = task
        if task.get("status") in TERMINAL:
            return dict(task)
        prompt_id = str(task.get("prompt_id") or "")
        task["status"] = "failed"
        task["cancelled"] = True
        task["error"] = "已取消"
        task["finished_at"] = time.time()
        task["updated_at"] = task["finished_at"]
        # 不能在这里就说「已通知执行端停止」：通知成败要看下面的 cancel_detail，
        # 执行端不可达时这句话是假的（2026-12-12 那次本地写着已取消、远程还在跑）。
        _push_event(task, "用户取消（本地已停止，执行端通知结果见详情）", "failed", cancelled=True)
        snapshot = dict(task)
    _persist(snapshot)

    if task.get("provider") == "native":
        detail = {"native": "已请求终止独立推理"}
    elif task.get("provider") == "tela-studio":
        detail = {"tela_studio": "已请求终止 Tela Studio 任务"}
    elif task.get("remote_provider"):
        detail = {"remote": "云端任务无取消接口，已停止本地等待；平台侧仍会跑完并计费"}
    elif ext.registry.task_handler_of(str(task.get("provider") or "")):
        handler = ext.registry.task_handler_of(str(task.get("provider") or ""))
        if handler and handler.cancel:
            detail = handler.cancel(task) or {"extension": f"已请求终止 {handler.label} 任务"}
        else:
            detail = {"extension": f"{handler.label if handler else '扩展'}任务已停止本地等待"}
    else:
        # 取消来自 HTTP 线程，线程里没有任务提交时绑定的 target；重启后
        # comfy._PROMPT_TARGETS 也是空的。按落盘 endpoint 指名原机器，
        # 否则 _prompt_scope 会退到默认本机端，远程那条根本收不到取消。
        with comfy.target_scope(endpoint_target(task)):
            detail = comfy.cancel_prompt(prompt_id)
    _update(task_id, cancel_detail=detail)
    return get(task_id)


def _close_cancelled(snapshot_id: str) -> None:
    """把跑片快照也收成"已取消"，别让它永远挂在运行中。"""
    if not snapshot_id:
        return
    try:
        snapshots.attach_result(snapshot_id, status="failed", error="已取消")
    except Exception:  # noqa: BLE001
        pass


def _error_text(exc: Exception) -> str:
    """异常 → 给人看的一句话。

    `HTTPException` 的 `detail` 是 dict 时（契约校验、组装层都这样回报），starlette 的
    `__str__` 会拼成 `<状态码>: {'code': 'missing_required', ...}` —— 带单引号和大括号、
    中文说明埋在 dict 里，用户读不懂，也看不出该改哪个参数（2026-11-21 真机贴回来的
    就是这串）。detail 里本来就有 `message`，取它。
    """
    detail = getattr(exc, "detail", None)
    if detail is None or not hasattr(exc, "status_code"):
        return str(exc)
    if isinstance(detail, dict):
        message = str(detail.get("message") or "").strip()
        code = str(detail.get("code") or "").strip()
        if message:
            return f"{message}（{code}）" if code else message
        return json.dumps(detail, ensure_ascii=False)
    return str(detail)


def _run(task_id: str, request: dict) -> None:
    try:
        provider = _remote_provider(request)
        if provider in ("native", "tela-studio"):
            runner = native_runner if provider == "native" else tela_runner
            return runner.run(task_id, request, _update, _cancel_requested)
        if provider == "external":
            _update(task_id, started_at=time.time())
            from . import tasks_external
            tasks_external.run(task_id, request, update=_update, cancel_requested=_cancel_requested)
            return
        if provider == "protocol-v2":
            # 「模型接入」登记的模型：协议 v2 负责提交与轮询，执行器只做任务账与产物落盘
            _update(task_id, started_at=time.time())
            from . import tasks_provider
            tasks_provider.run(task_id, request, update=_update, cancel_requested=_cancel_requested)
            return
        ext_handler = ext.registry.task_handler_of(provider)
        if ext_handler is not None:
            _update(task_id, started_at=time.time())
            ext_handler.run(task_id, request, update=_update, cancel_requested=_cancel_requested)
            return
        if provider and provider not in ("", "comfy", "comfy-local", "h3"):
            raise RuntimeError(f"渠道扩展「{provider}」未安装或已停用，本版本无法执行这条任务")
        # 本地 ComfyUI：**不做执行位排队**，执行池只负责「挑哪台」。
        # ComfyUI 自己有队列，客户端再排一次就是双队列：任务在本地等的时候
        # ComfyUI 队列里看不到它，服务一重启这条请求就丢了。
        lease = None
        failed = False
        try:
            lease = exec_pool.acquire_for(request, lambda: _cancel_requested(task_id))
            if lease is None and _cancel_requested(task_id):
                return                          # 选出端点之前就被取消：不提交
            # started_at 记「开始往回推进这条任务」的时刻；排队耗时看 ComfyUI 给的
            # 队列位置（`progress.queue_position`），不再有本地等闸门那一段。
            _update(task_id, started_at=time.time(),
                    endpoint=(lease.target.get("base") if lease else ""))
            if lease:
                comfy.bind_target(lease.target)
            try:
                _run_local(task_id, request)
            except Exception:
                failed = True
                raise
            finally:
                if lease:
                    comfy.clear_target()
        finally:
            if lease:
                exec_pool.release(lease, failed=failed)
    except Exception as exc:  # noqa: BLE001 - 任务失败需要原样回传前端
        # 「还没提交就失败」单独留痕：这类错误没有 ComfyUI 报文，前端只会显示
        # 「这条执行链路没有留痕报文」，用户看不出是配置问题还是服务坏了。
        # 记一条 diagnosis，失败面板据此换成「改配置，不是重试」。
        text = _error_text(exc)
        patch: dict = {}
        if error_hints.stage_of(text):
            current = get(task_id) or {}
            if not current.get("prompt_id"):
                audit = dict(current.get("audit") or {})
                audit["diagnosis"] = {
                    "stage": "preflight",
                    "kind": "config",
                    "message": text[:800],
                }
                patch["audit"] = audit
        _update(task_id, status="failed",
                error=error_hints.with_hint(text), finished_at=time.time(),
                event="失败：%s" % text[:160], **patch)
    finally:
        _prune()


def _run_local(task_id: str, request: dict) -> None:
    """本地 ComfyUI 执行：瞬时错误（OOM / 连接被拒）重试，其余直接抛给 _run 收尾。

    每次重试都重新组图、重新落快照、重新提交：崩溃的那一条在 ComfyUI 里已经废了，
    没有「断点续跑」这回事。上一个 prompt_id 会清掉，否则查询时可能接回那条废任务。
    """
    attempts = 1 + config.COMFY_RETRY
    for attempt in range(1, attempts + 1):
        try:
            _execute(task_id, request, attempt)
            return
        except Exception as exc:  # noqa: BLE001
            if attempt >= attempts or not _transient(exc):
                raise
            # OOM 重试前先让 ComfyUI 卸载模型：刚才那次就是它吃满显存导致的，
            # 原样重试等于把同一块石头再搬一次。队列里还有别人的任务时
            # free_memory 会自己跳过（不能为一家的重试搞挂别人的在跑任务）。
            if error_hints.is_oom(str(exc)):
                freed = comfy.free_memory(unload_models=True)
                note = ("OOM 后已请求卸载模型释放显存" if freed.get("ok")
                        else "OOM 后释放显存跳过：%s" % str(freed.get("reason") or "")[:120])
                _update(task_id, event=note)
            _update(task_id, status="queued", prompt_id="", error=str(exc)[:300],
                    retry_count=attempt, retry_reason=str(exc)[:120],
                    event="第 %d 次重试（%s）" % (attempt, str(exc)[:120]))
            time.sleep(min(5 * attempt, 15))


def _capture_snapshot(task_id: str, request: dict, workflow: dict, meta: dict) -> str:
    """落一张「吃进 ComfyUI 的那一份」快照；写失败只记一笔，绝不阻断生成。"""
    try:
        return snapshots.capture(request, workflow, meta, task_id=task_id)["snapshot_id"]
    except Exception as exc:  # noqa: BLE001
        _update(task_id, snapshot_error=str(exc)[:200])
        return ""


def _submit_workflow(task_id: str, workflow: dict, request: dict, meta: dict,
                     rewrites: Any, snapshot_id: str) -> tuple[str, dict, Any, str]:
    """提交；只在 ComfyUI 报「这个值不在我的清单里」时按它列的名字改一次再提。

    为什么值得自动做：那条报错本身就把候选清单带回来了（见 `comfy.value_repairs`），
    而清单是这台机器此刻真实的文件名。以前遇到这种情况只能让任务失败、用户自己去
    比对反斜杠和正斜杠——2026-11-28 就有一条 `FLUX2-IDEOGRAM4/flux2-vae.safetensors`
    卡了整张图。

    只改一次，且只改「挑得出唯一候选」的条目（`workflow_models.apply_repairs`）：
    第二次还被拒就把原始报错抛上去，重试不该变成猜谜。改了什么写进任务的
    `model_rewrites`，界面上有据可查；快照跟着重落，保证快照=真提交的那一份。
    """
    try:
        return comfy.submit(workflow, client_id="libtvs"), workflow, rewrites, snapshot_id
    except comfy.ComfyValidation as exc:
        fixed_wf, fixed = workflow_models.apply_repairs(
            workflow, comfy.value_repairs(exc.body))
        if not fixed:
            raise
        rewrites = list(rewrites or []) + fixed
        brief = "、".join("%s→%s" % (row["from"], row["to"]) for row in fixed)[:200]
        _update(task_id, model_rewrites=rewrites[:20],
                event="执行端不认 %d 处模型写法，已按它的候选清单改好后重提：%s"
                      % (len(fixed), brief))
        fresh = _capture_snapshot(task_id, request, fixed_wf, meta)
        return (comfy.submit(fixed_wf, client_id="libtvs"), fixed_wf, rewrites,
                fresh or snapshot_id)


def _execute(task_id: str, request: dict, attempt: int = 1) -> None:
    """单次执行：组图 → 快照 → 提交 → 轮询 → 收产物。

    失败时只把**本次**快照收成 failed 再往上抛，不写任务状态：
    重试场景下由 _run_local / _run 决定最终状态，避免前端看到一次假失败。
    """
    snapshot_id = ""
    try:
        workflow, meta = workflows.build_workflow(request)
        # 导入的图不裁节点，本次没填的素材槽会沿用模板原值 —— 这条必须说出来，
        # 否则用户只会看到「我只传了一张图，出片却是模板里那个人」。见 AGENTS §17.14。
        spec_meta = meta.get("spec") or {}
        kept = spec_meta.get("kept_default_slots") or []
        if kept:
            _update(task_id, event="导入的工作流按原图直提：%d 个素材槽本次没填，"
                                  "沿用模板里的原值（%s）"
                    % (int(spec_meta.get("kept_default_count") or len(kept)),
                       "、".join(str(name) for name in kept[:6])))
        # 视频工作流补一个预览出口（解码完就出一帧，不等编码）：见 app/preview_inject.py。
        # 任何意外都原样返回，绝不因为挂预览让生成挂掉。
        # 开源包里没有这个注入器（edition 判据是模块在不在），跳过即可 ——
        # 执行端自己仍会推核心预览帧，只是少了这一步的确定性。
        if preview_inject is not None:
            workflow = preview_inject.attach_quietly(workflow)
        # 选中的执行端可能有自己的一套模型名（本机装了 200 个、云机是官方镜像那几十个）：
        # 组完图先按端点表改名，后面的占位符检查、模型体检、快照都看改名后的这一份。
        endpoint_id = workflow_models.current_endpoint_id()
        workflow = workflow_models.relocalize(workflow, endpoint_id)
        # 用户工作流里写的模型名就是最终提交值：不按缓存节点表反查改名（缓存可能
        # 来自别的机器，猜出来的对齐等于替用户换模型）。真要改也只按 ComfyUI 当场
        # 返回的候选清单改一次（见 `_submit_workflow`），那是被告知，不是猜。
        # 排查对齐逻辑时可 SIMPLE_MODEL_GUARD=1 临时打开。
        workflow, rewrites = workflow_models.align_models(workflow)
        if rewrites:
            _update(task_id, model_rewrites=rewrites[:20])
        # 占位符没配映射时提前报错，否则 ComfyUI 只回一句 "Value not in list"
        workflow_models.ensure_resolved(workflow)
        # 模型名不再预检（MODEL_GUARD 默认关）：名字不对就让 ComfyUI 自己说，
        # 它给的候选清单比我们缓存的那份更准。
        workflow_models.ensure_known(workflow, endpoint_id)
        # 模型名全绿不代表能跑：同一条工作流在本机装了节点包，云端官方镜像可能没装，
        # 提交过去只会得到含糊的 400 或静默跳过节点。按当前执行端的节点表提前核对。
        workflow_models.ensure_nodes(workflow, endpoint_id)
        # ComfyUI 的节点会随版本长出新必填控件（`MiniMaxH3ReferenceToVideo` 的
        # `ref_image_size` 就是后加的）：旧导出/旧内嵌图里没有这个键，导入时看不出来，
        # 一提交就整图校验失败。只补「缺的、且声明里有默认值」的键，用户填过的一个不动。
        filled = comfy.fill_required_defaults(workflow)
        if filled:
            brief = "、".join("%s.%s=%s" % (row["node"], row["input"], row["value"])
                             for row in filled[:6])
            _update(task_id, event="节点新加的必填项已按默认值补上：%s" % brief[:200])
        # 快照必须在提交前落：这时拿到的就是「吃进 ComfyUI 的那一份」最终 workflow。
        # 快照写失败只记一笔，绝不阻断生成。
        snapshot_id = _capture_snapshot(task_id, request, workflow, meta)
        _update(task_id, status="submitting", snapshot_id=snapshot_id,
                workflow_name=meta.get("workflow_name", ""), attempt=attempt,
                event=("已组图并落快照 %s，正在提交 ComfyUI" % snapshot_id) if snapshot_id
                else "已组图，正在提交 ComfyUI（快照写入失败，不影响本次生成）")
        # 取消可能发生在排队期间：组图都要几秒，这时候提交上去就是白占一次显存
        if _cancel_requested(task_id):
            _close_cancelled(snapshot_id)
            return
        prompt_id, workflow, rewrites, snapshot_id = _submit_workflow(
            task_id, workflow, request, meta, rewrites, snapshot_id)
        comfy.mark_submitted(prompt_id)
        # 登记步骤计划：WS 读线程按它把各节点的采样进度加权成总百分比。
        # 登记失败不影响生成（快照已落，最坏情况是前端看不到百分比）。
        try:
            progress_hub.bind_plan(prompt_id, workflow)
        except Exception as exc:  # noqa: BLE001
            diag.note("progress_hub.bind_plan", exc, detail=prompt_id[:12])
        # prompt_id 拿到就立刻落盘，不等后面那几步。中间这段虽然只有几毫秒，
        # 但正好跨着「cancel 检查 + 状态切换」：进程在这里挂掉的话，
        # ComfyUI 那边在跑、我们这边没有 ID，只能判成「没提交」——同一份活儿
        # 用户会重投一次。先落 ID，最坏情况也只是任务卡在 submitting 被 _recover 接回。
        _update(task_id, prompt_id=prompt_id)
        if _cancel_requested(task_id):
            # 提交与取消撞上了：cancel() 拿到的 prompt_id 那时还是空的，这里补一刀
            comfy.cancel_prompt(prompt_id)
            _close_cancelled(snapshot_id)
            return
        _update(task_id, status="running", prompt_id=prompt_id,
                event="已提交 ComfyUI，任务号 %s" % prompt_id[:12])

        # 四档超时里的 poll / interval 由该插件的执行池决定；没配池就用全局值。
        times = (comfy.current_target() or {}).get("timeouts") or {}
        poll_timeout = float(times.get("poll") or config.COMFY_HISTORY_TIMEOUT)
        poll_interval = float(times.get("interval") or 1)
        # ComfyUI 重启会把排队中的任务一起丢掉：prompt_id 既不在队列也不在历史，
        # history() 永远返回 None，循环只能白等到一小时的超时上限 —— 这期间任务一直
        # 显示 running，还占着执行池名额，后面的任务全部排队不发车。
        # 所以每 LOST_CHECK_EVERY 秒核一次「它还在 ComfyUI 里吗」，连续两次都查不到才判
        # 中断：第一次可能是撞上「已提交、还没入队」的那道缝，不能一票定死。
        lost_checks = 0
        next_lost_check = time.time() + LOST_CHECK_EVERY
        entry = None
        deadline = time.time() + poll_timeout
        while time.time() < deadline:
            # 每秒看一次取消标记，不依赖 ComfyUI 是否配合：
            # 它整个掉线时这个循环会白等到一小时超时，那才是真正"卡住要一直等"。
            if _cancel_requested(task_id):
                comfy.cancel_prompt(prompt_id)
                _close_cancelled(snapshot_id)
                return
            entry = comfy.history(prompt_id)
            if entry:
                verdict = comfy_result.judge(entry)
                if verdict["state"] == comfy_result.PENDING:
                    # history 有条目 ≠ 跑完了：多节点工作流跑到一半就会写前面的输出，
                    # status.completed 明确为 false 时必须继续等，否则收上来的是半成品。
                    entry = None
                elif verdict["state"] in (comfy_result.FAILED, comfy_result.CANCELLED,
                                          comfy_result.UNAVAILABLE):
                    raise RuntimeError(verdict["reason"])
                else:
                    break
            elif time.time() >= next_lost_check:
                # 历史里没有它，才去看队列。有 history 条目说明它活着，不用多问。
                next_lost_check = time.time() + LOST_CHECK_EVERY
                where = comfy.queue_state(prompt_id)
                if where == "missing":
                    lost_checks += 1
                    if lost_checks >= 2:
                        raise RuntimeError(
                            "ComfyUI 里已经没有这个任务了（队列和历史都查不到，"
                            "通常是 ComfyUI 重启过），任务已中断，请重新提交")
                elif where != "unknown":
                    lost_checks = 0
                    if where == "queued":
                        # 还在 ComfyUI 队列里排着：这段等待不算「渲染超时」。
                        # 客户端不再自己排队之后，一次压进来十几条是常态，按提交时刻
                        # 起算的 deadline 会把还没轮到的那几条误判成超时。
                        deadline = time.time() + poll_timeout
                # unknown（队列读不到）什么也不做：查不了不等于它死了，继续等。
            time.sleep(poll_interval)
        if not entry:
            raise RuntimeError(f"ComfyUI 渲染超时（等待上限 {int(poll_timeout)}s）")

        result = task_outputs.collect(workflow, entry, request, snapshot_id=snapshot_id, task_id=task_id)
        _update(task_id, status="succeeded", result=result, error="", finished_at=time.time())
        if snapshot_id:
            try:
                snapshots.attach_result(snapshot_id, task_id=task_id, prompt_id=prompt_id,
                                        result=result)
            except Exception:  # noqa: BLE001
                pass
    except Exception as exc:  # noqa: BLE001 - 原样往上抛，由调用方决定重试还是收尾
        if snapshot_id:
            try:
                snapshots.attach_result(snapshot_id, task_id=task_id, status="failed",
                                        error=str(exc)[:500])
            except Exception:  # noqa: BLE001
                pass
        raise


def _attach_snapshot(task: dict, result: dict) -> None:
    snapshot_id = str(task.get("snapshot_id") or "")
    if not snapshot_id:
        return
    try:
        snapshots.attach_result(snapshot_id, task_id=task.get("id", ""),
                                prompt_id=task.get("prompt_id", ""), result=result)
    except Exception:  # noqa: BLE001
        pass


def _remote_provider(request: dict) -> str:
    return str((request or {}).get("provider") or "").strip().lower()
