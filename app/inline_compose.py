"""节点自带内嵌工作流（`node.workflowInline`）时的入参组装。

画布节点可以把整份工作流带在身上：导入一张「复刻画布」，图跟着节点走，机器上
却没有 `workflows/canvas/` 里那份文件，生成目录里也就没有它的契约。以前这种节点
一点生成就死在 `/api/canvas/resources/compose` 的 `tool_unknown`（「目录里没有
canvas/xxx.json」）——**工作流带得过来，素材落点带不过来**，等于工作流和入参被
绑死在一起。

这里按**图自己的连线**组装入参，不看目录、不需要契约：

- 素材（图 / 视频 / 音频）→ 图上对应的 `LoadImage` / `LoadVideo` / `LoadAudio`
  节点。同一类有多个时按它们喂给消费者的 `ref_*` 槽号排序（没写槽号的排后面、
  再按节点号），顺序稳定，不会因为 JSON 键顺序换了就串图。
- 提示词 → 消费者 `prompt` 输入上游那个文本节点的 `value`（`PrimitiveString*`）；
  如果 `prompt` 是字面量，直接写它。
- 种子 → `RandomNoise.noise_seed` 与各节点上的字面量 `seed`（与前端内嵌图补丁
  的搬种口径一致）。
- 时长 → 消费者 `length` 上游那个字面量浮点旋钮（`PrimitiveFloat.value` 之类），
  顺着连线往上找，最多六层。

宽高 / 清晰度档位是图里写死的，这类模板本来就按固定分辨率出片：不做像素级改写，
把「哪些值没落地」放进 `baked` 让前端如实说一句，不假装应用了。
"""

from __future__ import annotations

import copy
from typing import Any, Optional

from . import lora_inject, node_meta, prompt_refs

BUCKETS = ("images", "videos", "audios")
TRACE_DEPTH = 6


def _is_link(value: Any) -> bool:
    """ComfyUI API 格式的连线：`["节点号", 输出槽]`。"""
    return (isinstance(value, list) and len(value) == 2
            and isinstance(value[0], (str, int)) and not isinstance(value[0], bool))


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _inputs(node: Any) -> dict:
    return node.get("inputs") if isinstance(node, dict) and isinstance(node.get("inputs"), dict) else {}


def _slot_of(graph: dict, loader_id: str) -> Optional[tuple[str, int]]:
    """这个加载节点喂给消费者的第一个 `ref_<桶>.<xxx_N>` 槽 → (桶, 序号)。"""
    best: Optional[tuple[str, int]] = None
    for node in graph.values():
        for key, value in _inputs(node).items():
            if not _is_link(value) or str(value[0]) != str(loader_id):
                continue
            head, _, leaf = str(key).partition(".")
            bucket = head[4:] if head.startswith("ref_") else ""
            index = leaf.rsplit("_", 1)[-1]
            if bucket not in BUCKETS or not index.isdigit():
                continue
            candidate = (bucket, int(index))
            if best is None or candidate < best:
                best = candidate
    return best


def _loaders(graph: dict) -> list[dict]:
    """素材加载节点，按 (桶, 槽号, 节点号) 排好序 —— 素材按这个顺序往里放。

    哪些类算加载器、文件名在哪个字段，都问 `node_meta`（机器声明为准）：
    这里以前自己抄了一份五条的类表，和导入链、快照链、内联补丁链各差一两个类，
    于是「画布认得、提交锁死」这类问题只在某一条入口上出现。
    """
    rows: list[dict] = []
    for node_id, node in graph.items():
        if not isinstance(node, dict):
            continue
        info = node_meta.loader_info(str(node.get("class_type") or ""))
        if not info:
            continue
        bucket = node_meta.bucket_of_kind(info["kind"])
        if bucket not in BUCKETS:
            continue
        field = next((name for name in info["fields"]
                      if name in (node.get("inputs") or {})), info["fields"][0])
        slot = _slot_of(graph, node_id)
        rank = slot[1] if slot and slot[0] == bucket else 10 ** 6
        order = int(node_id) if str(node_id).isdigit() else 10 ** 9
        rows.append({"id": str(node_id), "bucket": bucket, "field": field,
                     "rank": rank, "order": order})
    rows.sort(key=lambda row: (BUCKETS.index(row["bucket"]), row["rank"], row["order"]))
    return rows


def _trace_scalar(graph: dict, link: Any, depth: int = 0) -> Optional[tuple[str, str]]:
    """顺着连线往上找「字面量旋钮」：(节点号, 输入名)。找不到返回 None。"""
    if depth > TRACE_DEPTH or not _is_link(link):
        return None
    node = graph.get(str(link[0]))
    if not isinstance(node, dict):
        return None
    inputs = _inputs(node)
    for field in ("value", "float", "number", "seconds"):
        if _is_number(inputs.get(field)):
            return str(link[0]), field
    for value in inputs.values():
        if _is_link(value):
            hit = _trace_scalar(graph, value, depth + 1)
            if hit:
                return hit
    return None


def _length_knob(graph: dict) -> Optional[tuple[str, str]]:
    """消费者 `length`（帧数）上游那个可以改的浮点值。"""
    for node in graph.values():
        value = _inputs(node).get("length")
        if _is_number(value):
            return None
        hit = _trace_scalar(graph, value)
        if hit:
            return hit
    return None


def _bucket_names(raw: Any) -> list[str]:
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return []
    return [str(item) for item in raw if isinstance(item, str) and item]


def build(graph: dict, values: Optional[dict] = None, node: Optional[dict] = None,
          refs: Optional[dict] = None, ref_convert: bool = True,
          type_id: str = "") -> dict:
    """按图自己的连线组装执行请求体（返回结构与 resource_spec.build_request 一致）。"""
    graph = {str(key): copy.deepcopy(value) for key, value in (graph or {}).items()
             if isinstance(value, dict)}
    values = dict(values or {})
    node = node if isinstance(node, dict) else {}
    params: dict[str, dict] = {}
    filled: dict[str, Any] = {}
    unplaced: list[str] = []
    unfilled: list[str] = []

    def put(node_id: Any, **fields: Any) -> None:
        slot = params.setdefault(str(node_id), {})
        slot.update(fields)

    # ---- 素材：按桶顺序填加载节点，多出来的素材/槽都如实报 ----
    loaders = _loaders(graph)
    for bucket in BUCKETS:
        names = _bucket_names((refs or {}).get(bucket))
        picks = [row for row in loaders if row["bucket"] == bucket]
        for index, name in enumerate(names[:len(picks)]):
            put(picks[index]["id"], **{picks[index]["field"]: name})
            filled[f"{bucket}[{index}]"] = name
        unplaced.extend(f"{bucket}[{index}]" for index in range(len(picks), len(names)))
        # 素材比槽少（图里两路音频、这次只给一路）：不动图里的连线，交给
        # `workflow_slots.repair_media_loaders` 按「有引用就不瞎猜」的规则处理，
        # 这里只如实记下来，让前端说一句哪个槽没拿到素材。
        unfilled.extend(f"{bucket}<-{row['id']}" for row in picks[len(names):])

    # ---- 提示词：找消费者 prompt 上游的文本节点 ----
    prompt = values.get("prompt")
    if isinstance(prompt, str) and prompt:
        text = prompt_refs.normalize(prompt) if ref_convert else prompt
        done = False
        for node_id, row in graph.items():
            link = _inputs(row).get("prompt")
            if _is_link(link):
                for field in ("value", "text", "string"):
                    if isinstance(_inputs(graph.get(str(link[0]))).get(field), str):
                        put(link[0], **{field: text})
                        done = True
                        break
            elif isinstance(link, str) and link:
                put(node_id, prompt=text)
                done = True
        if done:
            filled["prompt"] = text
        else:
            # 图里没有可写的提示词落点：如实报，别让用户以为这段词进去了
            unplaced.append("prompt")

    # ---- 种子：RandomNoise 与各节点上的字面量 seed 一起搬 ----
    seed = values.get("seed")
    if _is_number(seed):
        for node_id, row in graph.items():
            inputs = _inputs(row)
            for field in ("noise_seed", "seed"):
                if _is_number(inputs.get(field)):
                    put(node_id, **{field: int(seed)})
        filled["seed"] = int(seed)

    # ---- 时长：length 上游的浮点旋钮 ----
    duration = values.get("duration")
    baked: list[str] = []
    if _is_number(duration) and duration > 0:
        knob = _length_knob(graph)
        if knob:
            put(knob[0], **{knob[1]: round(float(duration), 4)})
            filled["duration"] = round(float(duration), 4)
        else:
            baked.append("duration")       # 图里没有时长旋钮：按图里写死的帧数出片

    # ---- 图里写死的：不假装应用 ----
    baked.extend(name for name in ("aspect_ratio", "megapixels", "resolution")
                 if values.get(name) not in (None, "") and name not in baked)

    body = {"workflow_json": graph,
            "type": str(type_id or node.get("workflow") or "inline"),
            "params": {key: val for key, val in params.items() if val}}
    # 内嵌工作流同样能挂 LoRA：节点上的选择跟图一起走，注入在 build_workflow。
    loras = lora_inject.collect(node)
    if loras:
        body["loras"] = loras
    used = {bucket: sum(1 for name in filled if name.startswith(f"{bucket}["))
            for bucket in BUCKETS}
    return {
        "tool": {"id": str(node.get("workflow") or "inline"), "name": "节点自带工作流",
                 "short": "内嵌", "matched_by": "inline", "modes": [],
                 "modes_source": "inline", "needs_source": False, "ops": [],
                 "base_lora": False},
        "body": body, "filled": filled, "missing": [],
        "refs_used": used, "inline": True,
        "baked": baked, "unplaced": unplaced, "unfilled": unfilled,
    }
