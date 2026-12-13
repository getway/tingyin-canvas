# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 静态表在这里，解析规则在 node_decl.py，代码只读
"""节点表派生的元数据：谁是素材加载节点、哪些输入是 autogrow 素材组、落点吃什么类型。

为什么要有这一层
----------------
「哪些节点能放素材文件」以前在六个模块里各写一份（`workflow_probe.MEDIA_LOADERS`
4 类 · `workflow_slots.MEDIA_LOADER_FIELDS` 多一个 Goohai · `inline_compose.MEDIA_LOADERS`
多一个 LoadImageOutput · `param_studio.ROLE_RULES` 多一个 LoadDiffusion · `snapshots.MEDIA_TYPES`
· `resource_spec._is_media_source` 用 `startswith("Load")`）。加一个加载器类要改六处，
漏一处就是「导入时认得、提交时锁死」。同类问题还有 autogrow 槽位上限只认一个节点类
（`MiniMaxH3ReferenceToVideo`），换成 `MiniMaxH3UnifiedToVideo` 就少一半槽位。

答案本来就在机器上：ComfyUI 的 `/object_info` 声明了每个节点的输入控件类型与
autogrow 组的 `min/max/prefix`。所以这里只做两件事：

  1. 把 `object_info` 解析成一张**精简索引**（`discover`），进程内缓存；
  2. 解析不到（没开 ComfyUI / 单测 / 新机器）时退回 `workflows/_spec/node_meta.json`
     —— 那份是数据文件，加类只改它。

判定「这是素材加载节点」的判据在 `node_decl.scan_class`（那个模块只管解析一段
声明，不管缓存也不管兜底）：有文件选择控件 + 该控件是**控件**（能被写成文件名）
而不是插座 + 输出里真的有 IMAGE/VIDEO/AUDIO + 自己不吃素材。`LoadImageMask` 只有
MASK 输出，不算 —— 往蒙版节点里写参考图是错语义；`GetVideoComponents` 吃 VIDEO
吐 IMAGE、`Image Save` 的 `output_path` 也是控件，都只是下游。这类边界不靠类名
白名单，靠声明。
"""
from __future__ import annotations

import json

from pathlib import Path
from typing import Any, Callable, Optional

from . import node_decl
from .node_decl import (FIELD_HINTS, KINDS, LEGACY_FIELDS, MEDIA_TYPES,  # noqa: F401
                        UPLOAD_OPTIONS, WIDGET_TYPES)

SPEC_PATH = Path(__file__).resolve().parent.parent / "workflows" / "_spec" / "node_meta.json"

_SPEC: dict = {}
_SPEC_MTIME = -1.0
# 机器真值：class_type → {"media": {...}|None, "autogrow": {...}, "types": {...}}。
# 只收录「有文件控件 / 有 autogrow」的类，负例（LoadImageMask）也收 —— 机器说不是，
# 就不该再退回静态表说它是。
_INDEX: dict = {"ref": None, "rows": {}}
# 「内存里现成的节点表」的来源，由 comfy 在导入时登记（见 bind_info_source）。
_INFO_SOURCE: Optional[Callable[[], dict]] = None


# ---------------------------------------------------------------- 静态兜底（数据）

def spec() -> dict:
    """`workflows/_spec/node_meta.json`：按 mtime 缓存，改文件不用重启。"""
    global _SPEC, _SPEC_MTIME
    try:
        mtime = SPEC_PATH.stat().st_mtime
    except OSError:
        _SPEC, _SPEC_MTIME = _SPEC or {}, -1.0
        return _SPEC
    if _SPEC and mtime == _SPEC_MTIME:
        return _SPEC
    try:
        with open(SPEC_PATH, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        data = {}
    _SPEC = data if isinstance(data, dict) else {}
    _SPEC_MTIME = mtime
    return _SPEC


def output_loader(kind: str) -> tuple[str, str]:
    """新建一个「按需插入」的加载节点用：`(class_type, 文件字段)`。"""
    row = (spec().get("kinds") or {}).get(str(kind)) or {}
    return str(row.get("loader") or ""), str(row.get("field") or "")


def bucket_of_kind(kind: str) -> str:
    row = (spec().get("kinds") or {}).get(str(kind)) or {}
    return str(row.get("bucket") or "")


# ---------------------------------------------------------------- 灌节点表

def discover(info: Any) -> int:
    """把整份 `object_info` 灌进索引，返回收录的类数。

    `comfy.object_info()` 每次拿到节点表都会调它（进程内只解析一次）。同一个 dict
    再进来直接返回 —— 判定是同一份对象，不用哈希几 MB 的 JSON。
    """
    if not isinstance(info, dict) or not info:
        return 0
    if _INDEX["ref"] is info:
        return len(_INDEX["rows"])
    rows: dict = {}
    for class_type, entry in info.items():
        if not isinstance(entry, dict):
            continue
        row = node_decl.scan_class(entry)
        if not (row["media"] or row["autogrow"] or row["types"]):
            continue
        rows[str(class_type)] = row
    _INDEX["ref"], _INDEX["rows"] = info, rows
    return len(rows)


def notice(class_type: str, entry: Any) -> bool:
    """单个节点类的声明（`/object_info/{class}`）也灌进来，免得为一条信息拉整份表。"""
    if not isinstance(entry, dict) or not class_type:
        return False
    row = node_decl.scan_class(entry)
    if not (row["media"] or row["autogrow"] or row["types"]):
        return False
    _INDEX["rows"][str(class_type)] = row
    return True


def bind_info_source(fn) -> None:
    """登记「内存里现成的节点表」（comfy 在导入时调用，**不联网**）。

    本模块不 import comfy：comfy 反过来要读这里的声明（节点表解析），再回头 import
    就成了环。没人登记 = 这个进程没加载 comfy，预热无事可做。
    """
    global _INFO_SOURCE
    _INFO_SOURCE = fn


def warm() -> int:
    """把「已经在内存里的节点表」灌进来，**不联网**（离线机器零代价）。"""
    if _INFO_SOURCE is None:
        return 0
    try:
        data = _INFO_SOURCE()
    except Exception:  # noqa: BLE001 - 预热失败不该影响任何调用方
        return 0
    return discover(data) if data else 0


def reset() -> None:
    """清空机器真值（单测用：同一进程里换了假 ComfyUI 才不会串）。"""
    _INDEX["ref"], _INDEX["rows"] = None, {}


def _row(class_type: str) -> Optional[dict]:
    """机器真值优先；没问过这个类（或压根没问过节点表）才退回静态表。"""
    row = _INDEX["rows"].get(str(class_type or ""))
    if row is not None:
        return row
    static = (spec().get("loaders") or {}).get(str(class_type or ""))
    if not static:
        return None
    return {"media": dict(static), "types": {}, "autogrow": {}}


# ---------------------------------------------------------------- 查询接口

def loader_info(class_type: str) -> Optional[dict]:
    """素材加载节点描述 `{kind, fields, same_source}`；不是返回 None。"""
    row = _row(class_type)
    media = (row or {}).get("media")
    if not media:
        return None
    fields = [str(item) for item in (media.get("fields") or []) if str(item)]
    if not fields:
        return None
    return {"kind": str(media.get("kind") or "image"), "fields": fields,
            "same_source": bool(media.get("same_source"))}


def is_loader(class_type: str) -> bool:
    return loader_info(class_type) is not None


def kind_of(class_type: str) -> str:
    info = loader_info(class_type)
    return str(info["kind"]) if info else ""


def fields_of(class_type: str) -> tuple[str, ...]:
    info = loader_info(class_type)
    return tuple(info["fields"]) if info else ()


def field_of(class_type: str) -> str:
    """首选文件字段（写入用；`fields` 里的顺序 = 优先级）。"""
    info = loader_info(class_type)
    return str(info["fields"][0]) if info else ""


def set_filename(node: dict, name: str, field: str = "") -> bool:
    """把文件名写进这台加载节点：优先写模板里**确实存在**的那个字段。

    同一个类在不同版本里字段名会变（`LoadVideo.file` / 老包的 `video`），照声明的
    顺序挑第一个存在的，避免往不存在的字段里写一个 ComfyUI 根本读不到的值。
    """
    if not isinstance(node, dict):
        return False
    info = loader_info(str(node.get("class_type") or ""))
    if not info:
        return False
    inputs = node.setdefault("inputs", {})
    if not isinstance(inputs, dict):
        return False
    for candidate in ([field] if field else []) + list(info["fields"]):
        if candidate in inputs and not isinstance(inputs[candidate], list):
            inputs[candidate] = name
            return True
    inputs[str(field or info["fields"][0])] = name
    return True


def filename_of(node: dict) -> str:
    """这台加载节点当前指向的文件名（`["a.png", 0]` 这种引用式写法也认）。"""
    if not isinstance(node, dict):
        return ""
    info = loader_info(str(node.get("class_type") or ""))
    if not info:
        return ""
    inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    for candidate in info["fields"]:
        value = inputs.get(candidate)
        if isinstance(value, list):
            value = value[0] if value else ""
        text = str(value or "").strip()
        if text:
            return text
    return ""


def input_types(class_type: str, field: str) -> tuple[str, ...]:
    """某个输入声明的类型（`("IMAGE",)` / `("VIDEO",)`）；问不到返回空元组。

    用来判「这个落点吃的是帧还是视频」：H3 的 `ref_videos.ref_video_0` 声明成 IMAGE，
    所以要拆帧；Wan / LTX 的参考视频入参声明成 VIDEO，直接连加载节点的输出。
    """
    row = _row(class_type)
    if not row:
        return ()
    name = str(field or "")
    direct = (row.get("types") or {}).get(name)
    if direct:
        return tuple(direct)
    group, _, _leaf = name.partition(".")
    if group:
        hit = (row.get("autogrow") or {}).get(group) or {}
        return tuple(hit.get("type") or ())
    return ()


def autogrow_groups(class_type: str) -> dict:
    """`{组名: {"max": n, "prefix": "ref_image_", "type": ("IMAGE",)}}`；不是 autogrow 返回空。"""
    row = _row(class_type)
    out: dict = {str(name): dict(hit) for name, hit in ((row or {}).get("autogrow") or {}).items()}
    static = (spec().get("autogrow") or {}).get(str(class_type or "")) or {}
    for name, cap in static.items():
        # 机器声明的上限优先；静态表只补「问不到」的那些组
        if name not in out or not out[name].get("max"):
            out[str(name)] = {"max": int(cap), "prefix": "", "type": ()}
    return out


def autogrow_caps(class_type: str) -> dict:
    """`{组名: 上限}` —— 槽位声明最多能给几个（0/缺失 = 上限未知）。"""
    return {name: int(hit.get("max") or 0)
            for name, hit in autogrow_groups(class_type).items()}


def autogrow_prefix(class_type: str, group: str) -> str:
    """组的叶子前缀（`ref_images` → `ref_image_`）；问不到返回空串，调用方退回变量表。"""
    hit = autogrow_groups(class_type).get(str(group)) or {}
    return str(hit.get("prefix") or "")


# ---------------------------------------------------------------- 兼容入口

def is_source_widget(template: Optional[dict], at: str) -> bool:
    """落点是不是「素材源节点自己的文件名控件」（写文件名，不能写连线）。

    `LoadImage.image` / `LoadAudio.audio` 是控件值，不接受连线：往这里写 `[节点, 0]`
    ComfyUI 会把该输入解析成 None，报一句和真因无关的「没有可交付的文件输出」。
    判据按机器声明走；问不到节点表时才退回「类名像 Loader + 字段名像素材」的老口径。
    """
    node_id, _, field = str(at or "").partition(".")
    if not node_id or not field:
        return False
    node = (template or {}).get(node_id) or {}
    class_type = str(node.get("class_type") or "")
    info = loader_info(class_type)
    if info:
        return field in info["fields"]
    return field in LEGACY_FIELDS and class_type.startswith("Load")


def declared_inputs(entry: Any) -> Optional[tuple[set, dict]]:
    """一个节点类的输入清单：(普通输入名, {autogrow 组名: 叶子前缀})。

    解析在 `node_decl`（它只读声明），这里只做转手 —— 调用方不用知道解析住在哪。
    """
    return node_decl.declared_inputs(entry)
