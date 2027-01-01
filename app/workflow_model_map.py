# -*- coding: utf-8 -*-
"""模型占位映射的交互层：工作流里的模型名 × 已连 ComfyUI 的模型清单。

以前这件事只有脚本（``scripts/check_model_map.py``）和手改
``data/model_maps.json`` 两条路：导入页只报一句「缺模型权重」，用户不知道
本机到底有哪些可替代、选了又该写到哪。这一层只做三件事：

1. ``collect_refs`` —— 把工作流里每个模型文件名引用列出来（节点/输入/role）；
2. ``match`` —— 与清单逐项比对：命中 / 已映射 / 未命中（给候选下拉）/
   清单拿不到（unknown，不误报缺失）；
3. ``save`` —— 把用户选的替代写进端点改名表（``model_maps``），
   不动随包默认表 ``model_map.default.json``，也不改工作流文件本身。

清单三种给法都认，方便真机与 mock 共用同一条判定：
  * object_info 字典（真机：按节点类+输入取该下拉的候选，最准）；
  * ``{role: [文件名...]}``（按 checkpoint/lora/vae… 分桶）；
  * ``[文件名...]``（一整池）。
"""
from __future__ import annotations

from typing import Any, Optional

from . import dependency_check, model_maps, workflow_models, workflow_probe

# role → 人话。role 本身来自 dependency_layout.json，这里只翻译展示名。
ROLE_LABEL = {
    "checkpoint": "大模型", "diffusion": "扩散模型", "unet": "扩散模型",
    "lora": "LoRA", "vae": "VAE", "clip": "文本编码器",
    "controlnet": "ControlNet", "upscale": "超分模型",
    "embedding": "Embedding", "unknown": "模型",
}


class ModelMapError(ValueError):
    """映射请求不合法（目标不在清单里、端点为空等），路由层转 400。"""


def collect_refs(workflow: dict) -> list[dict]:
    """工作流里全部模型文件引用，按 (节点, 输入) 去重保序。"""
    refs: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for node_id, node in (workflow or {}).items():
        if not isinstance(node, dict):
            continue
        klass = str(node.get("class_type") or "")
        for name, value in (node.get("inputs") or {}).items():
            if not workflow_probe.is_model_file(value):
                continue
            key = (str(node_id), str(name))
            if key in seen:
                continue
            seen.add(key)
            role = dependency_check.role_of(klass, str(name))
            refs.append({
                "node": str(node_id), "input": str(name), "class_type": klass,
                "value": str(value), "role": role,
                "role_label": ROLE_LABEL.get(role, role or "模型"),
                "placeholder": workflow_models.is_placeholder(value),
                "title": workflow_models.title_of(str(value)),
            })
    return refs


def _inventory_candidates(ref: dict, inventory: Any) -> Optional[list[str]]:
    """某个引用在清单里的候选；清单没给/给不出返回 None（= 无法核对）。

    object_info 形态按 (class_type, input) 取那一个下拉的候选——整池并集
    会把别的节点的写法也算进来，「认」不等于这个节点认（与
    ``comfy.options_in`` 同口径）。下拉里一个模型文件都没有时退回整池，
    免得 weight_dtype 这类枚举把候选清零。
    """
    if inventory is None:
        return None
    if isinstance(inventory, (list, tuple, set)):
        return sorted({str(item) for item in inventory if str(item).strip()})
    if not isinstance(inventory, dict) or not inventory:
        return None
    # object_info：值是节点声明 dict（含 input 段）
    sample = next(iter(inventory.values()), None)
    if isinstance(sample, dict) and "input" in sample:
        from . import comfy
        options = comfy.options_in(inventory, ref["class_type"], ref["input"])
        models = [item for item in options if workflow_probe.is_model_file(item)]
        if models:
            return sorted(set(models))
        pool: set[str] = set()
        for meta in inventory.values():
            if not isinstance(meta, dict):
                continue
            for section in ("required", "optional"):
                inputs = ((meta.get("input") or {}).get(section) or {})
                for spec in inputs.values():
                    if isinstance(spec, (list, tuple)) and spec \
                            and isinstance(spec[0], list):
                        pool.update(str(item) for item in spec[0]
                                    if workflow_probe.is_model_file(item))
        return sorted(pool)
    # 分桶清单：{role: [...]}，也认 {"models": [...]} / {"all": [...]}
    for key in (ref["role"], "models", "all", "*"):
        rows = inventory.get(key)
        if isinstance(rows, (list, tuple, set)):
            return sorted({str(item) for item in rows if str(item).strip()})
    # 分了桶但没有这一 role：清单里确实没有这类模型，候选为空（未命中），
    # 不是「无法核对」——mock 清单实测就靠这个区分。
    if any(isinstance(rows, (list, tuple, set)) for rows in inventory.values()):
        return []
    return None


def resolve_endpoint(endpoint_id: str = "") -> str:
    """映射写到哪个端点表：显式给的 > 当前绑定执行端 > 本机端点。

    本机端点 id 从渠道的 local_key 取（精确条目本机也吃，只有通配表
    本机不吃，见 model_maps.table）。都拿不到返回空串，调用方报错让
    用户先连执行端，而不是写进一张永远没人读的表。
    """
    wanted = str(endpoint_id or "").strip()
    if wanted:
        return wanted
    current = workflow_models.current_endpoint_id()
    if current:
        return current
    try:
        from . import channels
        key = channels.local_key()
        if ":" in key:
            return key.split(":", 1)[1]
    except Exception:  # noqa: BLE001 - 渠道读不到不该让映射页 500
        pass
    return ""


def match(workflow: dict, inventory: Any = None,
          endpoint_id: str = "") -> dict:
    """逐项比对。inventory=None 时试真机 object_info，拿不到标 unknown。"""
    endpoint = resolve_endpoint(endpoint_id)
    checked = inventory is not None
    if inventory is None:
        try:
            from . import comfy
            inventory = comfy.cached_info() or comfy.object_info()
            checked = bool(inventory)
        except Exception:  # noqa: BLE001 - 离线不判缺失，只说无法核对
            inventory = None
            checked = False
    global_map = workflow_models.mapping()
    endpoint_map = workflow_models.endpoint_mapping(endpoint) if endpoint else {}
    rows: list[dict] = []
    for ref in collect_refs(workflow):
        value = ref["value"]
        # 生效链：端点表（占位符或本机名作键）> 全局表（占位符→本机名）
        mapped = endpoint_map.get(value) or ""
        if not mapped and value in global_map:
            mapped = endpoint_map.get(global_map[value]) or global_map[value]
        candidates = _inventory_candidates(ref, inventory)
        effective = mapped or value
        if candidates is None:
            status = "unknown"
        elif effective in candidates:
            status = "mapped" if mapped and mapped != value else "matched"
        elif value in candidates:
            status = "matched"
        else:
            status = "unmatched"
        suggestion = ""
        if status == "unmatched" and candidates:
            suggestion = workflow_models.pick(effective, candidates) or ""
        rows.append({
            **ref,
            "mapped": mapped if mapped != value else "",
            "effective": effective,
            "status": status,
            "candidates": candidates or [],
            "suggestion": suggestion,
        })
    summary = {
        "total": len(rows),
        "matched": sum(1 for row in rows if row["status"] == "matched"),
        "mapped": sum(1 for row in rows if row["status"] == "mapped"),
        "unmatched": sum(1 for row in rows if row["status"] == "unmatched"),
        "unknown": sum(1 for row in rows if row["status"] == "unknown"),
    }
    return {"endpoint_id": endpoint, "checked": checked,
            "rows": rows, "summary": summary}


def save(mapping: dict, endpoint_id: str = "",
         inventory: Any = None, workflow: Optional[dict] = None) -> dict:
    """把 {原模型名: 替代文件名} 合并写进端点表（保留该端点其它条目）。

    给了 inventory（或 workflow 可推出候选）就校验目标必须在清单里——
    下拉选的本来就在清单里，这道校验挡的是手改请求把错名写进表、
    之后每次提交都撞 Value not in list。目标为空 = 删除该条映射。
    """
    endpoint = resolve_endpoint(endpoint_id)
    if not endpoint:
        raise ModelMapError("还没有连上执行端，映射无处落盘；先在执行端页连上 ComfyUI 再保存")
    if not isinstance(mapping, dict) or not mapping:
        raise ModelMapError("没有要保存的映射")
    refs = {ref["value"]: ref for ref in collect_refs(workflow or {})}
    existing = dict(model_maps.load()["endpoints"].get(endpoint) or {})
    changed: dict[str, str] = {}
    removed: list[str] = []
    for source, target in mapping.items():
        source, target = str(source or "").strip(), str(target or "").strip()
        if not source:
            continue
        if not target:
            if existing.pop(source, None) is not None:
                removed.append(source)
            continue
        if inventory is not None:
            ref = refs.get(source) or {
                "class_type": "", "input": "", "role": "unknown", "value": source}
            candidates = _inventory_candidates(ref, inventory)
            if candidates is not None and target not in candidates:
                raise ModelMapError(
                    f"替代文件 {target} 不在已连 ComfyUI 的模型清单里，已拒绝保存")
        existing[source] = target
        changed[source] = target
    model_maps.save(endpoint, existing)
    return {"ok": True, "endpoint_id": endpoint, "saved": changed,
            "removed": removed, "table": existing}
