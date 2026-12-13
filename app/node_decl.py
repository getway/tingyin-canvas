# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 判据在这里，但判的是「声明」，不是类名
"""把 `/object_info` 里的一段节点声明解析成「这个类的输入是什么」。

为什么单独一个模块
------------------
`node_meta` 管索引与查询（机器真值优先、静态表兜底、按 mtime 缓存），解析规则
是另一件事：声明长什么样、哪种输入算控件、多路输出按哪类定性。两者混在一起
一个文件就四百多行，而解析规则恰恰是最需要单点阅读、单点改动的部分。

本模块**不含任何类名**：所有判断都来自声明的三个事实 ——
  ① 输入是控件还是要接线的插座（`WIDGET_TYPES` vs `IMAGE/VIDEO/AUDIO` 这类）；
  ② 输入名与上传选项（`image_upload` / `vhs_path_extensions`）；
  ③ 输出类型（`IMAGE` / `VIDEO` / `AUDIO`）与 autogrow 组的 `prefix/min/max`。

`LoadImage` / `VHS_LoadVideo` / `GetVideoComponents` / `Image Save` 四个类在声明上
的唯一区别，就是这三条的组合，不需要也不允许写名单。
"""
from __future__ import annotations

from typing import Any, Optional

# 素材种类；顺序也是「同类素材按什么次序排」
KINDS = ("image", "video", "audio")
MEDIA_TYPES = ("IMAGE", "VIDEO", "AUDIO")
# 控件类型：值由用户填（文件名 / 数字 / 枚举）。MEDIA_TYPES 与 MASK / LATENT 这类是
# 插座，要接线 —— 把插座当文件控件，`GetVideoComponents.video`、
# `CreateVideo.audio` 这种**消费者**就会被当成加载器。
WIDGET_TYPES = frozenset({"STRING", "INT", "FLOAT", "BOOLEAN", "COMBO"})
# 文件名控件的字段名：认不出 `image_upload` / `vhs_path_extensions` 时按名字兜底。
# 只认「字段本身就是素材本体」的名字，避免把 prompt / url 这类字符串当文件。
FIELD_HINTS = ("image", "audio", "video", "file", "video_file", "videofile", "audio_file",
               "video_path", "audio_path", "image_path", "filename", "path")
# `object_info` 里声明「这个输入是上传控件」的选项键（ComfyUI 前端与 VHS 各一套）
UPLOAD_OPTIONS = ("image_upload", "vhs_path_extensions", "video_upload", "audio_upload")
# 问不到节点表时，源节点判定的老口径：类名像 Loader + 字段名像素材
LEGACY_FIELDS = frozenset({"image", "audio", "file", "video", "video_file", "mask"})


def split_types(value: Any) -> tuple[str, ...]:
    """`"IMAGE,MASK"` / `["IMAGE", "MASK"]` → ("IMAGE", "MASK")。"""
    if isinstance(value, (list, tuple)):
        parts = [str(item) for item in value]
    else:
        parts = str(value or "").split(",")
    return tuple(part.strip().upper() for part in parts if str(part).strip())


def field_of_options(name: str, options: dict) -> bool:
    """这个输入是不是文件选择控件（不看类名，只看声明）。"""
    if any(options.get(key) for key in UPLOAD_OPTIONS):
        return True
    low = str(name).lower()
    return low in FIELD_HINTS or low.endswith(("_file", "_path"))


def kind_of_field(name: str) -> str:
    """字段名 → 素材种类（`audio_file` → audio，`file` → 空，交给输出类型判）。"""
    low = str(name).lower()
    for kind in ("audio", "video", "image"):
        if kind in low:
            return kind
    return ""


def is_widget_spec(inner: Any) -> bool:
    """这个输入的声明是控件还是要接线的插座。

    COMBO（`inner` 是选项列表）与 STRING/INT/… 是控件；`["VIDEO", {...}]`、
    `["IMAGE", {...}]` 是插座。少了这一道，`GetVideoComponents`（吃 VIDEO、吐
    IMAGE+AUDIO）会因为字段名叫 `video` 被认成「视频加载器」——它其实是下游，
    读文件名时会顺着连线把上游节点号当文件名读出来。
    """
    if isinstance(inner, (list, tuple)):
        return True                      # COMBO：选项列表本身就是控件
    return str(inner or "").strip().upper() in WIDGET_TYPES


def scan_class(entry: dict) -> dict:
    """一个节点类的声明 → `{media, types, autogrow}`，三项互不牵连。

    `media` 非空才说明它是素材加载节点，判据四条缺一不可：① 有文件选择控件；
    ② 该输入声明的是控件（能被写成文件名）而不是插座；③ 输出里真的有素材；
    ④ **自己不吃素材**。只输出 MASK 的 `LoadImageMask` 因此被排除；吃 VIDEO 的
    `GetVideoComponents`、`output_path` 也叫文件名的 `Image Save` 同样不算 ——
    它们是下游，顺着连线会把上游节点号或保存路径当成「加载了哪个文件」。
    `VHS_LoadVideo`（IMAGE+INT+AUDIO）仍靠字段名 `video` 定性为视频。
    `types` 只收素材类型（IMAGE/VIDEO/AUDIO）的输入 —— 就是「这个落点吃什么」。
    """
    inputs = entry.get("input") if isinstance(entry.get("input"), dict) else {}
    fields: list[str] = []
    types: dict = {}
    for section in ("required", "optional"):
        for name, decl in (inputs.get(section) or {}).items():
            spec_list = decl if isinstance(decl, (list, tuple)) else []
            inner = spec_list[0] if spec_list else None
            options = spec_list[1] if len(spec_list) > 1 and isinstance(spec_list[1], dict) else {}
            if isinstance(inner, str):
                media = split_types(inner)
                if set(media) & set(MEDIA_TYPES) and "AUTOGROW" not in inner.upper():
                    types[str(name)] = media
            if field_of_options(str(name), options) and is_widget_spec(inner):
                fields.append(str(name))
    outputs = split_types(entry.get("output"))
    media_out = [kind for kind in MEDIA_TYPES if kind in outputs]
    kind = next((kind_of_field(name) for name in fields if kind_of_field(name)), "")
    if not kind and media_out:
        if len(media_out) == 1:
            kind = media_out[0].lower()
        else:
            # 多路输出（VHS_LoadVideo：IMAGE + AUDIO）：按「最具体」定成 image 会让
            # 视频槽认不出来，有 VIDEO 就按视频。
            kind = "video" if "VIDEO" in media_out else "image"
    media = None
    if fields and kind and media_out and not types:
        media = {"kind": kind, "fields": fields, "same_source": False}
    return {"media": media, "types": types, "autogrow": scan_autogrow(inputs)}


def scan_autogrow(inputs: dict) -> dict:
    """`AUTOGROW` 组 → {max, prefix, type}；不是 autogrow 的输入不进来。

    声明长这样（实测 `/object_info`）：
        "ref_images": ["COMFY_AUTOGROW_V3", {"prefix": "ref_image_", "min": 0, "max": 9,
                       "template": {"input": {"required": {"ref_image": ["IMAGE", {}]}}}}]
    老快照没有 `prefix` 只有 `template`，前缀取模板里那个输入名加下划线。
    """
    groups: dict = {}
    for section in ("required", "optional"):
        for name, decl in (inputs.get(section) or {}).items():
            spec_list = decl if isinstance(decl, (list, tuple)) else []
            inner = spec_list[0] if spec_list else None
            kind = str(inner if not isinstance(inner, (list, tuple)) else " ".join(map(str, inner)))
            if "AUTOGROW" not in kind.upper():
                continue
            options = spec_list[1] if len(spec_list) > 1 and isinstance(spec_list[1], dict) else {}
            # prefix/min/max 的落点不统一：官方 H3 系列写在 `template` 里，
            # 有些包写在外层。两处都认，别逼调用方按包名分支。
            meta = autogrow_meta(options)
            leaf = options.get("template") if isinstance(options.get("template"), dict) else {}
            inner_inputs = leaf.get("input") if isinstance(leaf.get("input"), dict) else {}
            leaf_type, leaf_name = "", ""
            for part in ("required", "optional"):
                for leaf_id, leaf_decl in (inner_inputs.get(part) or {}).items():
                    leaf_name = str(leaf_id)
                    leaf_type = "".join(split_types(leaf_decl[0] if leaf_decl else "")) \
                        if isinstance(leaf_decl, (list, tuple)) else ""
                    break
                if leaf_name:
                    break
            prefix = str(meta.get("prefix") or (f"{leaf_name}_" if leaf_name else ""))
            try:
                cap = int(meta.get("max") or 0)
            except (TypeError, ValueError):
                cap = 0
            groups[str(name)] = {"max": max(0, cap), "prefix": prefix,
                                 "type": split_types(leaf_type)}
    return groups


def autogrow_meta(options: dict) -> dict:
    """`prefix` / `min` / `max` 从声明里取：外层优先，其次 `template` 里那份。"""
    inner = options.get("template")
    merged = dict(inner) if isinstance(inner, dict) else {}
    merged.update({key: val for key, val in options.items() if key != "template"})
    return merged


def template_prefix(template: Any) -> str:
    """autogrow 模板里那个叶子输入名加下划线（`ref_image` → `ref_image_`）。"""
    inner = template.get("input") if isinstance(template, dict) else None
    for section in ("required", "optional"):
        for name in ((inner or {}).get(section) or {}):
            return f"{name}_"
    return ""


def empty_autogrow_ok(decl: Any) -> bool:
    """声明为必填的 autogrow 组，`min` 明写为 0 时「一个槽都不放」是合法的。

    实测 `TextEncodeQwenImage21.images`：`["COMFY_AUTOGROW_V3", {"min": 0, "max": ...,
    "template": ...}]`。包升级后它从 optional 变成 required，于是「图里没有这个键」
    被当成缺必填——可它本来就是零素材的文本编码节点，空着是常态。
    这类只能补成 `{}`（零个槽），不能等人去填。
    """
    spec = decl if isinstance(decl, (list, tuple)) else []
    inner = spec[0] if spec else None
    kind = str(inner if not isinstance(inner, (list, tuple)) else " ".join(map(str, inner)))
    if "AUTOGROW" not in kind.upper():
        return False
    options = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
    meta = autogrow_meta(options)
    if "min" not in meta:
        return False          # 没写明下限就不猜，宁可让体检报出来
    try:
        return int(meta.get("min")) == 0
    except (TypeError, ValueError):
        return False


def declared_inputs(entry: Any) -> Optional[tuple[set, dict]]:
    """一个节点类的输入清单：(普通输入名, {autogrow 组名: 叶子前缀})。

    节点类查不到、或者声明段是空的（迷你节点表 / 离线快照）都返回 None ——
    「问不到」不等于「不能用」，调用方据此跳过不判。
    """
    inputs = entry.get("input") if isinstance(entry, dict) else None
    if not isinstance(inputs, dict):
        return None
    names: set = set()
    groups: dict = {}
    for section in ("required", "optional"):
        for name, decl in (inputs.get(section) or {}).items():
            names.add(str(name))
            spec_list = decl if isinstance(decl, (list, tuple)) else []
            inner = spec_list[0] if spec_list else None
            kind = str(inner if not isinstance(inner, (list, tuple)) else " ".join(map(str, inner)))
            if "AUTOGROW" not in kind.upper():
                continue
            options = spec_list[1] if len(spec_list) > 1 and isinstance(spec_list[1], dict) else {}
            prefix = str(autogrow_meta(options).get("prefix") or "")
            groups[str(name)] = prefix or template_prefix(options.get("template"))
    return names, groups
