# -*- coding: utf-8 -*-
"""把「用户选的 LoRA」插进工作流。

为什么单独一层
--------------
以前 LoRA 只有一条路：模型目录在 ``request.base_lora`` 里把节点号写死（unet/clip/
lora/samplers），``resource_spec._apply_base_lora`` 照着改。那份声明只有作者手工为
某个模板写过才有 —— 于是 krea2、H3 这些模板根本没有 LoRA 选项，用户想给打斗镜头
加个动作 LoRA 只能去 ComfyUI 里改图。

这里做的是**通用注入**：不管模板长什么样，沿「谁在消费 model」这条线找到供给点，
在它后面串一个 LoRA 节点，把消费方重接过去。规则定死三条：

1. **最多 5 个**（``MAX_LORAS``）。动作类 LoRA 常要「武术动作 + 战斗 + 交互 + 动作修复 + 风格」成套上（2026-12-27 用户），3 路放不下；再多就不是调参而是炼丹，显存也不答应。
2. **只追加、不覆盖模板自带的**。模板里的加速 LoRA（H3 turbo 4step 之类）是跑得动
   的前提，被用户选的 LoRA 换掉就是「任务成功、画面崩」。唯一例外是模型目录自己
   声明了 LoRA 槽（``base_lora``）：那一条是「这个模板留给用户的空位」，第 1 个
   写进去，其余追加。
3. **名字必须过 ComfyUI 的清单**（`lora_lib.resolve`）。对不上就 400 说清楚，
   不许把 ComfyUI 不认识的名字塞进图 —— 那会变成「任务 200、执行端报 lora 不存在」。

约定见 AGENTS §15.1（三层参数）与 §17（资源模型）。
"""
from __future__ import annotations

from typing import Any, Optional

from . import lora_lib

MAX_LORAS = 5
DEFAULT_STRENGTH = 0.8
STRENGTH_MIN = 0.0
STRENGTH_MAX = 2.0


class LoraError(ValueError):
    """LoRA 用不了：code 给前端分类，message 直接给人看。"""

    def __init__(self, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra

    def detail(self) -> dict:
        return {"code": self.code, "message": self.message, **self.extra}


def _strength(raw: Any, fallback: float = DEFAULT_STRENGTH) -> float:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return fallback
    if value != value:  # NaN
        return fallback
    return max(STRENGTH_MIN, min(STRENGTH_MAX, round(value, 3)))


def collect(node: Optional[dict], payload: Optional[dict] = None) -> list[dict]:
    """从节点 / 请求里取出要挂的 LoRA（新字段 ``loras`` 优先，旧字段兜底）。

    旧字段是 ``loraName`` + ``loraStrength``（单个）：老画布上存过的值不能因为这次
    改动就哑掉，否则用户打开旧画布点生成，LoRA 悄悄没了。
    """
    node = node if isinstance(node, dict) else {}
    payload = payload if isinstance(payload, dict) else {}
    raw = payload.get("loras")
    if raw is None:
        raw = node.get("loras")
    out: list[dict] = []
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, str):
                # 裸字符串行 = 只给名字、强度吃默认。旧契约直达执行层时
                # 不经 gen_api._loras_of 归一，这里不认就等于静默丢掉。
                item = {"name": item}
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or item.get("lora")
                       or item.get("lora_name") or "").strip()
            if not name:
                continue
            # node = 模板自带的 LoRA 节点号：这种行不追加权重，只调那条已有节点的
            # 强度。名字只在界面上显示用，执行层以 node 为准；没有就不落这个键，
            # 让「普通追加行」保持原来的形状（老调用方按字段比对不会莫名多一个空键）。
            row: dict = {"name": name, "strength": _strength(item.get("strength")),
                         "clip": item.get("clip_strength")}
            node_no = str(item.get("node") or "").strip()
            if node_no:
                row["node"] = node_no
            out.append(row)
    if not out:
        legacy = str(node.get("loraName") or payload.get("lora_name") or "").strip()
        if legacy:
            out.append({"name": legacy,
                        "strength": _strength(node.get("loraStrength")
                                              or payload.get("lora_strength")),
                        "clip": None})
    # 上限只数真正追加的：调自带强度不加载新权重，不占名额。
    if sum(1 for row in out if not row.get("node")) > MAX_LORAS:
        raise LoraError("too_many",
                        f"最多挂 {MAX_LORAS} 个 LoRA，这次给了 "
                        f"{sum(1 for row in out if not row.get('node'))} 个："
                        "再多就不是调参而是炼丹了，显存也吃不消")
    return out


def _check_names(rows: list[dict]) -> list[dict]:
    """把名字对齐成 ComfyUI 认的写法；对不上的连同原因一起报出去。

    ComfyUI 离线（清单为空）时**不拦**：这时候任何名字都校验不了，硬拦等于
    「没开 ComfyUI 就不许建任务」，而提交本来就会失败并给出更准确的原因。
    """
    if not lora_lib.names():
        return rows
    bad: list[str] = []
    out: list[dict] = []
    for row in rows:
        name = lora_lib.resolve(row["name"])
        if not name:
            bad.append(row["name"])
            continue
        out.append({**row, "name": name})
    if bad:
        hint = lora_lib.lookup(bad[0])
        reason = (hint or {}).get("reason") or (
            "ComfyUI 的 lora 清单里没有这个文件：确认它在 models/loras 下，"
            "或在 extra_model_paths.yaml 里挂上它所在的目录后重启 ComfyUI")
        raise LoraError("lora_unknown", f"用不了这个 LoRA：{bad[0]}。{reason}",
                        names=bad, hint=reason)
    return out


def validate(rows: list[dict]) -> list[dict]:
    """把收集后的行归一 + 校验名字（建任务 / 改稿时调用，坏名字当场 400）。

    与 `apply()` 同一口径：带 ``node`` 的行只调模板自带 LoRA 的强度，不加载新权重、
    不校验名字；其余行过一遍 ComfyUI 清单（离线时放行，提交失败会给出原因）。
    返回的行顺序与原顺序一致。
    """
    norm = [{**row, "strength": _strength(row.get("strength")),
             "clip": row.get("clip", row.get("clip_strength"))} for row in rows]
    idx = [i for i, row in enumerate(norm) if not str(row.get("node") or "").strip()]
    checked = _check_names([norm[i] for i in idx])
    out = list(norm)
    for i, row in zip(idx, checked):
        out[i] = row
    return out


def _next_id(workflow: dict) -> int:
    top = 0
    for key in workflow:
        text = str(key)
        if text.isdigit():
            top = max(top, int(text))
    return top + 1


def _is_link(value: Any) -> bool:
    return (isinstance(value, (list, tuple)) and len(value) == 2
            and isinstance(value[0], (str, int)) and str(value[0]).isdigit()
            and isinstance(value[1], int))


def _model_consumers(workflow: dict) -> list[tuple[str, str, str]]:
    """所有「消费 model」的接线：(消费方节点号, 输入键, 供给方节点号)。

    只看键名以 ``model`` 开头（``model`` / ``model_high`` / ``model_2``）：``clip``
    与 ``vae`` 也常常来自同一个 loader，把它们的接线一起改掉，扩散模型的文本编码
    就断了 —— 那是「LoRA 生效了但画面全错」的经典成因。
    """
    out: list[tuple[str, str, str]] = []
    for node_id, body in workflow.items():
        if not isinstance(body, dict):
            continue
        inputs = body.get("inputs")
        if not isinstance(inputs, dict):
            continue
        for key, value in inputs.items():
            if not str(key).lower().startswith("model"):
                continue
            if not _is_link(value):
                continue
            source = str(value[0])
            if source in workflow:
                out.append((str(node_id), str(key), source))
    return out


def _clip_source(workflow: dict, source: str) -> Optional[list]:
    """给要插的 LoraLoader 找一份 clip 接线：优先抄同图里已有 LoRA 节点的。

    抄已有节点的而不是自己找 CLIPLoader：模板作者已经把 clip 那条链路（编码器、
    量化、甚至转接节点）接好了，顺着他的接法才和「模板原本出图的样子」一致。
    """
    for body in workflow.values():
        if not isinstance(body, dict):
            continue
        if str(body.get("class_type") or "") not in ("LoraLoader", "LoraLoaderModelOnly"):
            continue
        clip = (body.get("inputs") or {}).get("clip")
        if _is_link(clip):
            return list(clip)
    return None


def _new_node(class_type: str, model: list, name: str, strength: float,
              clip: Optional[list], label: str) -> dict:
    inputs: dict[str, Any] = {"model": model, "lora_name": name,
                              "strength_model": strength}
    if class_type == "LoraLoader":
        inputs["clip"] = clip if clip else model  # 抄不到 clip 就同源，至少不断链
        inputs["strength_clip"] = strength
    return {"class_type": class_type, "inputs": inputs,
            "_meta": {"title": f"LoRA · {label}"}}


def _chain_tail(workflow: dict, links: list[tuple[str, str, str]]) -> str:
    """多 model 链时选「主生成链」的挂点：最后一个 LoRA 之后、处理层之前。

    为什么不「挑被引用最多的那个节点」：H3 的链是
    ``UNETLoader → LoraLoaderModelOnly(加速) → ModelAttentionBackend →
    BlockSparseAttention → 采样器``，每一环都只被引用一次，按次数排序只能靠
    节点号大小决胜负 —— 那样插在注意力后端**之后**就成了「LoRA 绕过后端」，
    画面不报错但明显不对。走链才说得清：LoRA 一律叠在已有 LoRA 之后、
    处理层之前。

    为什么不能像以前那样只从 ``roots[0]`` 出发：roots 来自集合，迭代顺序随
    进程哈希随机。KREA2 人物资产流有 3 条 model 链（raw→一采、turbo→风格
    LoRA→二采、SeedVR2 超分），同一份提交挂哪条全凭随机数 —— 挂到超分链或
    第一段采样，用户选的风格 LoRA 就静默失效（画面照旧、任务还 200）。
    判「主生成链」两级：先看链上 LoRA 数量（超分/预处理链没有 LoRA，主链
    一定有），再看链下游有没有采样器（LoRA 是扩散权重，挂在没有 KSampler 的
    像素超分链上等于白挂 —— 内置的 VOSR2+SeedVR2 模板就是这样两条链）。
    同分按根节点号排序，保证任何进程、任何插入顺序都落同一个点。
    """
    consumed = {item[0] for item in links}
    sources = {item[2] for item in links}
    roots = sorted(item for item in sources if item not in consumed) or sorted(sources)
    kids: dict[str, list[str]] = {}
    for consumer, _key, src in links:
        kids.setdefault(src, []).append(consumer)

    def samplers_below(root: str) -> int:
        """沿 model 消费边从 root 往下游数采样器（走全部分叉，不只第一个孩子）。"""
        seen: set[str] = set()
        stack = [root]
        found = 0
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            if "KSampler" in str((workflow.get(cur) or {}).get("class_type") or ""):
                found += 1
            stack.extend(kids.get(cur) or [])
        return found

    best_score = (-1, -1, 0)
    tail = roots[0] if roots else ""
    for root in roots:
        node, last, seen, count = root, "", set(), 0
        while node and node not in seen:
            seen.add(node)
            if str((workflow.get(node) or {}).get("class_type") or "").startswith("LoraLoader"):
                last, count = node, count + 1
            children = kids.get(node) or []
            node = children[0] if len(children) == 1 else ""
        score = (count, samplers_below(root), -int(root) if root.isdigit() else 0)
        if score > best_score:
            best_score, tail = score, last or root
    return tail


def builtin(workflow: dict) -> list[dict]:
    """工作流自带的 LoRA 节点清单：模板作者预置的那几条权重。

    为什么要有这一层：用户往画布上叠自己的风格 LoRA，出来却「没效果」，排查半天
    才发现模板里本来就有一条风格 LoRA（比如 KREA2 人物流节点 220 挂着
    「风情万种-风格」0.65）把它盖住了。把自带的摆出来，问题一眼可见；
    强度也一并给 —— 调低自带的、突出自己的，比盲调额外 LoRA 有效得多。

    只认 ``LoraLoader`` / ``LoraLoaderModelOnly`` 两类节点（与 apply/插入口径一致），
    返回 ``[{node, name, strength}]``，node 是字符串节点号（JSON 键本就是字符串）。
    """
    out: list[dict] = []
    for node_id, body in workflow.items():
        if not isinstance(body, dict):
            continue
        class_type = str(body.get("class_type") or "")
        if not class_type.startswith("LoraLoader"):
            continue
        inputs = body.get("inputs") or {}
        name = str(inputs.get("lora_name") or "").strip()
        if not name:
            continue
        strength = inputs.get("strength_model", inputs.get("strength"))
        out.append({"node": str(node_id), "name": name,
                    "strength": _strength(strength)})
    out.sort(key=lambda item: int(item["node"]) if item["node"].isdigit() else 0)
    return out


def apply(workflow: dict, rows: list[dict], declared: Optional[dict] = None) -> dict:
    """把 LoRA 链插进 workflow（原地改），返回报告。

    ``declared`` 是模型目录的 ``request.base_lora``（可能没有）：有它就用它的 lora
    节点当第一个落点（那是模板留给用户的空位），没有就在 model 供给点后追加。

    行分两种（2026-12-12 起）：带 ``node`` 的是「调模板自带 LoRA 的强度」—— 直接改
    那个节点的 ``strength_model``，**不插新节点、不占追加路数**（显存没多花一份权重，
    上限只该数真正新增的）；不带 ``node`` 的照旧在链尾追加。两种行混在一份数据里
    （``node.loras``），执行顺序天然正确：先参数写回（含自带强度的契约行），最后
    注入层改强度、插新节点 —— 同一个节点上后者赢。

    行里的 ``strength`` 一律过一遍 ``_strength``：正常链路都经 ``collect()`` 归一过，
    但这里不能假设 —— 少一个键就 KeyError 500，比「按默认强度挂上」糟得多。
    """
    rows = [{**row, "strength": _strength(row.get("strength")),
             "clip": row.get("clip", row.get("clip_strength"))} for row in rows]
    # 带 node 的行不做过清单校验：它不加载新权重，只调已有节点的强度 —— ComfyUI
    # 离线（清单为空）时把这种行也拦掉，等于「没开 ComfyUI 就不许调滑杆」。
    retarget = [row for row in rows if str(row.get("node") or "").strip()]
    append = _check_names([row for row in rows if not str(row.get("node") or "").strip()])
    report: dict = {"applied": [], "skipped": []}
    for row in retarget:
        node_id = str(row["node"]).strip()
        body = workflow.get(node_id)
        if not isinstance(body, dict) or \
                not str(body.get("class_type") or "").startswith("LoraLoader"):
            report["skipped"].append({**row, "reason": "node_not_lora"})
            continue
        inputs = body.setdefault("inputs", {})
        key = "strength_model" if "strength_model" in inputs else "strength"
        inputs[key] = row["strength"]
        report["applied"].append({"name": str(inputs.get("lora_name") or row.get("name") or ""),
                                  "strength": row["strength"], "node": node_id,
                                  "mode": "retuned"})
    rows = append
    if not rows:
        return report
    # 图里已经挂着同名 LoRA 的不再追加：声明槽那条由 resource_spec 先写好了，
    # 同一份权重挂两遍 = 强度翻倍，出图会糊成一团，而且没人看得出原因。
    present = {str((body.get("inputs") or {}).get("lora_name") or "").lower()
               for body in workflow.values()
               if isinstance(body, dict)
               and str(body.get("class_type") or "").startswith("LoraLoader")}
    skipped = [{"name": row["name"], "reason": "工作流里已经挂着这个 LoRA"}
               for row in rows if row["name"].lower() in present]
    rows = [row for row in rows if row["name"].lower() not in present]
    if not rows:
        report["skipped"] = skipped
        return report
    links = _model_consumers(workflow)
    if not links:
        # 没有扩散模型接线（语音 TTS、剪辑合成、纯音频/图像后处理链）：所有节点在
        # 画布上都能挂 LoRA（2026-12-22 用户），但这类模板没有可插的权重链。
        # 不炸整个任务 —— 记进 skipped（reason=no_model_chain）让日志可查，照常出片。
        report["skipped"] = skipped + [
            {"name": row["name"], "strength": row["strength"],
             "reason": "no_model_chain"} for row in rows]
        return report

    slot = str((declared or {}).get("lora") or "")
    applied: list[dict] = []
    queue = list(rows)

    # 1) 声明了 LoRA 槽：第一条写进那个节点（模板自带的权重被换掉是有意的，
    #    那是「这个模板给用户留的空位」，不是加速器）。
    slot_node = workflow.get(slot) if slot else None
    slot_is_lora = isinstance(slot_node, dict) and str(
        slot_node.get("class_type") or "").startswith("LoraLoader")
    if slot_is_lora:
        row = queue.pop(0)
        body = workflow[slot]
        inputs = body.setdefault("inputs", {})
        inputs["lora_name"] = row["name"]
        inputs["strength_model"] = row["strength"]
        if "strength_clip" in inputs:
            inputs["strength_clip"] = _strength(row["clip"], row["strength"])
        applied.append({**row, "node_id": slot, "mode": "declared"})
        source = slot
    else:
        # 没有声明：挂在 model 链上最后一个 LoRA 之后（模板自带的加速器先跑）。
        source = _chain_tail(workflow, links)

    # 2) 剩下的逐个追加成链。类名优先 LoraLoaderModelOnly（只要 model，不碰 clip，
    #    对所有模板都安全）；图里已有 LoraLoader 时改用 LoraLoader 并抄它的 clip，
    #    这样 clip 侧的权重也生效，出图与作者原本的接法一致。
    clip = _clip_source(workflow, source)
    class_type = "LoraLoader" if clip else "LoraLoaderModelOnly"
    tail = source
    for row in queue:
        node_id = str(_next_id(workflow))
        label = row["name"].replace("/", "\\").rsplit("\\", 1)[-1]
        workflow[node_id] = _new_node(class_type, [tail, 0], row["name"],
                                      row["strength"], clip, label)
        applied.append({**row, "node_id": node_id, "mode": "appended"})
        tail = node_id
    if not applied:
        report["skipped"] = skipped
        return report

    # 3) 把所有指向原供给点的 model 接线改接到链尾。新插的节点自己的 model 指向
    #    旧尾巴，不在 links 里（links 是插之前拍的），所以不会被反向改坏。
    for consumer, key, src in links:
        if src != source:
            continue
        body = workflow.get(consumer)
        if isinstance(body, dict) and isinstance(body.get("inputs"), dict):
            body["inputs"][key] = [tail, 0]
    report["applied"] = report["applied"] + applied
    report["skipped"] = skipped
    return report


def describe(rows: list[dict]) -> str:
    """一行摘要（写进任务 meta / 日志用）。"""
    if not rows:
        return ""
    return "、".join(f"{str(row['name']).replace(chr(92), '/').rsplit('/', 1)[-1]}"
                    f"({row['strength']})" for row in rows)
