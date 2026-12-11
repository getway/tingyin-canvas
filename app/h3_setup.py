# -*- coding: utf-8 -*-
"""MiniMax H3 本地准备：一份「选了模板 → 缺什么 → 怎么补」的报告。

画布里的 H3 模板用的是**占位符**文件名（`h3-base-model.safetensors`），运行时才按
`model_map.default.json` + `.env` 的 `SIMPLE_MODEL_MAP` 换成真实文件。所以判断
「这台机器能不能跑 H3」不能看工作流里的字符串，要看**解析之后**的名字在不在
ComfyUI 的 loader 选项表里 —— 那张表就是 ComfyUI 自己认的文件清单（`object_info`
里 `UNETLoader.unet_name` / `CLIPLoader.clip_name` / `VAELoader.vae_name` /
`LoraLoaderModelOnly.lora_name` 的枚举值）。

这份报告只回答三件事：
1. 每套模板真正要哪些权重（解析后的名字 + 人话标题 + 放哪个目录）；
2. 每个节点类在不在执行端（离线就标 unknown，不瞎报缺失）；
3. 缺的权重里哪些有**核对过**的公开来源，能直接下；没有来源的只给路径。

不下载、不安装、不改 .env —— 那些动作由前端确认后调各自已有接口。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Optional

from . import config, dependency_check, gen_catalog, workflow_models, workflows

SPEC_PATH = Path(__file__).resolve().parent.parent / "workflows" / "_spec" / "h3_setup.json"

# loader 节点 → 它枚举的那一类权重。键与 dependency_layout 的 role 同词。
LOADER_INPUTS = {
    "unet": ("UNETLoader", "unet_name"),
    "clip": ("CLIPLoader", "clip_name"),
    "vae": ("VAELoader", "vae_name"),
    "lora": ("LoraLoaderModelOnly", "lora_name"),
}

_spec_cache: Optional[dict] = None


def spec() -> dict:
    global _spec_cache
    if _spec_cache is None:
        with open(SPEC_PATH, "r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        _spec_cache = loaded if isinstance(loaded, dict) else {}
    return _spec_cache


def _norm(value: str) -> str:
    return str(value or "").replace("\\", "/").strip().strip("/")


def _base(value: str) -> str:
    return _norm(value).rsplit("/", 1)[-1]


def loader_options(info: Optional[dict]) -> dict[str, list[str]]:
    """从 object_info 摘出 loader 的可选值；拿不到就返回空表（状态降 unknown）。"""
    out: dict[str, list[str]] = {}
    if not isinstance(info, dict):
        return out
    for role, (cls, key) in LOADER_INPUTS.items():
        node = info.get(cls) or {}
        required = ((node.get("input") or {}).get("required") or {})
        raw = required.get(key)
        # ComfyUI 的形状是 [ [可选值...], {…} ]；别把 options 当成必填说明
        values = raw[0] if isinstance(raw, list) and raw and isinstance(raw[0], list) else []
        out[role] = [str(item) for item in values]
    return out


def _option_match(value: str, options: list[str]) -> str:
    """在 loader 选项里找同一个文件；Windows 大小写不敏感，返回命中的那一条。"""
    want = _norm(value).lower()
    for item in options:
        if _norm(item).lower() == want:
            return item
    return ""


def _canonical(placeholder: str, resolved: str) -> Optional[dict]:
    """占位符在清单里的条目；解析后的文件必须与公开文件同名才能给下载地址。"""
    row = (spec().get("weights") or {}).get(placeholder)
    if not isinstance(row, dict):
        return None
    item = dict(row)
    item["placeholder"] = placeholder
    same = _base(item.get("file")) and _base(resolved).lower() == _base(item.get("file")).lower()
    item["downloadable"] = bool(same and item.get("remote"))
    if item["downloadable"]:
        item["url"] = "https://huggingface.co/%s/resolve/main/%s" % (
            spec().get("repo") or "Comfy-Org/MiniMax-H3", item["remote"])
    else:
        item.pop("remote", None)
    return item


def _dir_of(resolved: str, role: str) -> str:
    """建议放置目录（含 role 子目录根 + 文件自己的子目录）。

    返回值就是下载接口要的 `dir` 前缀：`text_encoders/Qwen`、`diffusion_models/H3`。
    少了 role 根会把文件下到 models/Qwen 这种 ComfyUI 不认识的位置。
    """
    clean = _norm(resolved)
    roots = dependency_check.role_dirs(role)
    base = roots[0] if roots else ""
    if "/" not in clean:
        return base
    sub = clean.rsplit("/", 1)[0]
    if base and not sub.lower().startswith(base.lower() + "/") and sub.lower() != base.lower():
        return base + "/" + sub
    return sub


def _graph_of(rel: str) -> dict:
    """模板的**原始**图：不本地化。

    `workflows.load()` 会顺手把占位符换成真实文件名；这里的判断需要两边都有
    （占位符用来查清单标题/体积，解析后的名字用来问 ComfyUI 有没有），所以自己读盘。
    """
    try:
        path = workflows.path_of(rel)
        with open(path, "r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        return loaded if isinstance(loaded, dict) else {}
    except Exception:  # noqa: BLE001 - 模板缺失由 available 报，不让整页 500
        return {}


def _required(rel: str) -> tuple[list[dict], list[str]]:
    """一套模板要的权重（占位符 + 解析后）与节点类。"""
    graph = _graph_of(rel)
    if not graph:
        return [], []
    localized = workflow_models.localize(graph)
    weights: list[dict] = []
    nodes: list[str] = []
    for node_id, node in localized.items():
        if not isinstance(node, dict):
            continue
        cls = str(node.get("class_type") or "")
        if cls:
            nodes.append(cls)
        raw_node = graph.get(node_id) if isinstance(graph, dict) else {}
        raw_inputs = (raw_node or {}).get("inputs") or {}
        for name, value in (node.get("inputs") or {}).items():
            if not isinstance(value, str):
                continue
            if not value.lower().endswith(
                    (".safetensors", ".sft", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".onnx")):
                continue
            placed = dependency_check.layout().get("role_by_input", {}).get(name) or "unknown"
            raw_value = str(raw_inputs.get(name) or "")
            weights.append({
                "placeholder": raw_value if raw_value in (spec().get("weights") or {}) else "",
                "value": value, "role": placed, "input": name,
                "node_id": node_id, "cls": cls,
            })
    return weights, sorted(set(nodes))


_MODEL_SUFFIXES = (".safetensors", ".sft", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".onnx")


def _looks_model(value: str) -> bool:
    return str(value or "").lower().endswith(_MODEL_SUFFIXES)


def panel_declared(raw_graph: dict) -> dict:
    """依赖面板用：把模板里的占位符换成人能看懂的真实文件条目。

    依赖面板原先直接读模板原文，于是列出来的是 `model-weights-3.safetensors`
    这种只存在于仓库里的占位符，下载来源、体积、放置目录全空。这里按同一套
    model_map 解析，再补清单里核对过的标题 / 体积 / 来源，和准备向导共用一份
    事实。没配映射的占位符不硬编一个名字，交给面板原样显示。
    """
    if not isinstance(raw_graph, dict) or not raw_graph:
        return {"models": []}
    localized = workflow_models.localize(raw_graph)
    if not isinstance(localized, dict):
        return {"models": []}
    role_by_input = dependency_check.layout().get("role_by_input") or {}
    rows: dict[tuple[str, str], dict] = {}
    for node_id, node in raw_graph.items():
        if not isinstance(node, dict):
            continue
        loc_inputs = ((localized.get(node_id) or {}).get("inputs") or {})
        for name, raw in (node.get("inputs") or {}).items():
            if not isinstance(raw, str) or not _looks_model(raw):
                continue
            resolved = loc_inputs.get(name)
            if not isinstance(resolved, str) or resolved == raw:
                continue          # 占位符没配映射：别把假名字当成可下载的文件
            role = str(role_by_input.get(name) or "unknown")
            key = (role, _norm(resolved).lower())
            if key in rows:
                continue
            canon = _canonical(raw, resolved) or {}
            rows[key] = {
                "file": resolved,
                "role": role,
                "dir": (_dir_of(resolved, role) + "/" + _base(resolved)).lstrip("/"),
                "title": canon.get("title") or workflow_models.title_of(raw),
                "size": canon.get("size") or 0,
                "url": canon.get("url") or "",
                "source": "",
            }
    return {"models": list(rows.values())}


def _weight_state(value: str, role: str, options: dict[str, list[str]],
                  disk: dict[str, list[dict]]) -> tuple[str, str, int]:
    """(状态, 本机命中路径, 体积)。体积只在盘上真的找到文件时才知道。"""
    opts = options.get(role)
    if opts:
        hit = _option_match(value, opts)
        if hit:
            found = _disk_hit(_base(value), disk)
            return "ready", found[0], found[1]
        # 选项表非空且没命中 = 执行端真的没有这个文件
        return "missing", "", 0
    # 执行端离线：退回磁盘索引；连目录都没有就 unknown（别误报缺失）
    found = _disk_hit(_base(value), disk)
    if found[0]:
        return "ready", found[0], found[1]
    if disk:
        return "missing", "", 0
    return "unknown", "", 0


def _disk_hit(base: str, disk: dict[str, list[dict]]) -> tuple[str, int]:
    hits = disk.get(str(base or "").lower()) or []
    if not hits:
        return "", 0
    row = hits[0] or {}
    return str(row.get("path") or ""), int(row.get("size") or 0)


def _node_state(cls: str, info: Optional[dict]) -> str:
    if not isinstance(info, dict):
        return "unknown"
    return "ready" if cls in info else "missing"


def report(app_id: str = "") -> dict:
    """生成准备报告；app_id 为空时返回全部 H3 模板与它们的并集组件。"""
    caps = [row for row in (spec().get("capabilities") or []) if isinstance(row, dict)]
    wanted = str(app_id or "").strip()
    if wanted:
        caps = [row for row in caps if row.get("app") == wanted] or caps

    info: Optional[dict] = None
    online = False
    try:
        from . import comfy
        online = bool(comfy.online())      # 3 秒浅探活：挂了就立刻降级，不拉整张节点表
        if online:
            # 目录可能刚装完节点包：强制拉一次，别拿几分钟前的缓存说「还缺」
            info = comfy.object_info(force=True)
    except Exception:  # noqa: BLE001 - 离线就整页标「未检查」，不拦打开
        info = None
        online = False
    options = loader_options(info)
    try:
        disk = dependency_check.scan_models()
    except Exception:  # noqa: BLE001
        disk = {}
    pkgs = spec().get("packages") or {}

    weight_map: dict[tuple[str, str], dict] = {}
    node_map: dict[str, dict] = {}
    capabilities: list[dict] = []
    templates: list[dict] = []

    for row in caps:
        app = str(row.get("app") or "")
        model = gen_catalog.model(app) or {}
        rel = str(model.get("workflow") or "")
        weights, nodes = _required(rel) if rel else ([], [])
        app_pkgs = [p for p in (row.get("packages") or []) if p in pkgs]

        for item in weights:
            role = str(item.get("role") or "unknown")
            key = (role, _norm(item["value"]).lower())
            slot = weight_map.get(key)
            if slot is None:
                state, found, found_size = _weight_state(item["value"], role, options, disk)
                canon = _canonical(item.get("placeholder") or "", item["value"])
                # 体积优先用盘上真实大小；没落盘时只有「与公开文件同名」才敢用清单体积
                size = int(found_size or 0)
                if not size and (canon or {}).get("url"):
                    size = int((canon or {}).get("size") or 0)
                slot = {
                    "key": "%s:%s" % (role, _norm(item["value"])),
                    "role": role, "value": item["value"], "file": _base(item["value"]),
                    "dir": _dir_of(item["value"], role),
                    "title": (canon or {}).get("title") or _base(item["value"]),
                    "state": state, "found": found,
                    "size": size,
                    "url": (canon or {}).get("url") or "",
                    "note": (canon or {}).get("note") or "",
                    "apps": [],
                }
                weight_map[key] = slot
            if app and app not in slot["apps"]:
                slot["apps"].append(app)

        for cls in nodes:
            if cls not in node_map:
                node_map[cls] = {
                    "class_type": cls, "state": _node_state(cls, info),
                    "source": (dependency_check.layout().get("node_sources") or {}).get(cls, ""),
                    "apps": [],
                }
            if app and app not in node_map[cls]["apps"]:
                node_map[cls]["apps"].append(app)

        missing = sum(1 for item in weights if weight_map[
            (str(item.get("role") or "unknown"), _norm(item["value"]).lower())]["state"] == "missing")
        unknown = sum(1 for item in weights if weight_map[
            (str(item.get("role") or "unknown"), _norm(item["value"]).lower())]["state"] == "unknown")
        nodes_missing = sum(1 for cls in nodes if node_map[cls]["state"] == "missing")
        state = "missing" if (missing or nodes_missing) else ("unknown" if unknown or not online else "ready")
        capabilities.append({
            "app": app,
            "title": str(row.get("title") or model.get("label") or app),
            "short": str(row.get("short") or model.get("short") or ""),
            "desc": str(row.get("desc") or model.get("description") or ""),
            "workflow": rel,
            "packages": app_pkgs,
            "weights": len({(w["role"], _norm(w["value"]).lower()) for w in weights}),
            "nodes": len(nodes),
            "missing": missing, "unknown": unknown,
            "nodes_missing": nodes_missing,
            "state": state,
            "available": bool(rel and _graph_of(rel)),
        })
        templates.append({"app": app, "workflow": rel, "state": "ready" if rel else "missing"})

    weights_out = list(weight_map.values())
    nodes_out = list(node_map.values())
    missing_weights = [w for w in weights_out if w["state"] == "missing"]
    unknown_weights = [w for w in weights_out if w["state"] == "unknown"]

    executor = {
        "state": "online" if online else "offline",
        "detail": ("执行端在线，节点与权重按 ComfyUI 自己的清单核对"
                   if online else
                   "执行端没连上：权重按本机目录核对，节点状态标「未检查」"),
    }
    return {
        "ok": True,
        "schema": spec().get("schema") or "",
        "executor": executor,
        "env": [dict(item) for item in (spec().get("env") or [])],
        "capabilities": capabilities,
        "packages": [{"id": key, **pkgs[key]} for key in
                     {p for cap in capabilities for p in cap["packages"]} if key in pkgs],
        "weights": weights_out,
        "nodes": nodes_out,
        "templates": templates,
        "summary": {
            "weights": len(weights_out),
            "weights_ready": sum(1 for w in weights_out if w["state"] == "ready"),
            "weights_missing": len(missing_weights),
            "weights_unknown": len(unknown_weights),
            "nodes": len(nodes_out),
            "nodes_missing": sum(1 for n in nodes_out if n["state"] == "missing"),
            "nodes_unknown": sum(1 for n in nodes_out if n["state"] == "unknown"),
            "bytes_missing": sum(int(w.get("size") or 0) for w in missing_weights),
            "downloadable": sum(1 for w in missing_weights if w.get("url")),
        },
    }
