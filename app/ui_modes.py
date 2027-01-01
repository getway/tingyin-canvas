# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 分类词表本身就是数据（与 ops.py 同性质），审计跳过。
"""资产任务模式分类：把目录条目 / AI 应用归到用户看得懂的 11 类。

判据优先级（高 → 低）：
  1. 目录/契约已经声明的动作（`ops`：image.edit / video.flf2v / video.r2v …）；
  2. 素材槽位与角色（`inputs` / `role_specs`：几张图、有没有视频/音频/蒙版/首尾帧）；
  3. 参数声明（`params`：mask / expand 这类只有某类任务才有的字段）；
  4. 名称关键词（「扩图」「局部重绘」「视频复刻」「换脸」这种中文标注）。

只做分类、不写盘、不发请求、不 import 路由，方便被目录、元数据层与测试共用。
用户手动选过的分类（`ui_meta.json` 里 `mode_manual=true`）在调用方覆盖这里的结果。
"""
from __future__ import annotations

from typing import Any

# 11 类用户口径（顺序即界面上「任务模式」的展示顺序）。text 只作兜底，不在 11 类里单列。
MODES: list[dict[str, str]] = [
    {"id": "image.t2i", "label": "文生图", "kind": "image"},
    {"id": "image.edit", "label": "单图编辑", "kind": "image"},
    {"id": "image.multi_edit", "label": "多图编辑", "kind": "image"},
    {"id": "image.outpaint", "label": "扩图", "kind": "image"},
    {"id": "image.inpaint", "label": "局部重绘", "kind": "image"},
    {"id": "video.t2v", "label": "文生视频", "kind": "video"},
    {"id": "video.i2v", "label": "图生视频", "kind": "video"},
    {"id": "video.flf2v", "label": "首尾帧", "kind": "video"},
    {"id": "video.r2v", "label": "多图参考生视频", "kind": "video"},
    {"id": "video.vedit", "label": "视频复刻/编辑", "kind": "video"},
    {"id": "audio.gen", "label": "音频/音效/配音", "kind": "audio"},
    {"id": "text.gen", "label": "文本/对话", "kind": "text"},
]
MODE_IDS = [item["id"] for item in MODES]
MODE_LABEL = {item["id"]: item["label"] for item in MODES}
MODE_KIND = {item["id"]: item["kind"] for item in MODES}
# 「音频/音效/配音」是 11 类里最后一类；界面按这个口径只列前 11 项
USER_MODE_IDS = [m for m in MODE_IDS if m != "text.gen"]

# 名称关键词（小写匹配）。只在槽位/动作给不出明确结论时使用，命名习惯因导入来源而异。
_NAME_RULES: list[tuple[str, tuple[str, ...]]] = [
    ("video.vedit", ("复刻", "换脸", "对口型", "动作迁移", "视频编辑", "视频替换",
                     "lipsync", "lip-sync", "face swap", "faceswap", "video edit", "v2v",
                     "vid2vid")),
    ("image.outpaint", ("扩图", "外扩", "扩展画布", "outpaint", "expand image",
                        "uncrop", "zoom out")),
    ("image.inpaint", ("局部重绘", "局部修改", "涂抹重绘", "消除笔", "去水印",
                       "inpaint", "inpaint", "mask edit", "erase", "object removal")),
    ("video.r2v", ("多图参考", "多参", "参考生视频", "reference to video",
                   "ref2v", "r2v", "多主体")),
    ("video.flf2v", ("首尾帧", "首帧尾帧", "first last", "flf2v", "首尾")),
    ("image.multi_edit", ("多图编辑", "多图融合", "多图参考", "multi image", "multi-edit",
                          "多参考")),
]

_PARAM_MASK_KEYS = ("mask", "mask_image", "mask_url", "inpaint_mask", "masked_image")
_PARAM_OUTPAINT_KEYS = ("expand", "expand_left", "expand_right", "expand_top",
                        "expand_bottom", "outpaint", "outpaint_ratio", "canvas_expand")


def _text(value: Any) -> str:
    return str(value if value is not None else "").strip()


def _name_text(row: dict) -> str:
    tags = row.get("tags") if isinstance(row.get("tags"), list) else []
    parts = [row.get("label"), row.get("name"), row.get("id"), row.get("description"),
             row.get("note")]
    parts.extend(str(t) for t in tags)
    return " ".join(_text(p) for p in parts if _text(p)).lower()


def _ops(row: dict) -> list[str]:
    raw = row.get("ops")
    if not isinstance(raw, list) or not raw:
        raw = ((row.get("capabilities") or {}).get("ops")
               if isinstance(row.get("capabilities"), dict) else None)
    return [str(op) for op in (raw or []) if str(op)]


def _param_keys(row: dict) -> set[str]:
    params = row.get("params") if isinstance(row.get("params"), dict) else {}
    return {str(k).lower() for k in params.keys()}


def _slot_counts(row: dict) -> dict[str, int]:
    """按 inputs 桶与 ref_slots 数素材槽上限（只看上限，不看这次填了几个）。"""
    counts = {"image": 0, "video": 0, "audio": 0}
    inputs = row.get("inputs") if isinstance(row.get("inputs"), dict) else {}
    bucket_kind = {"images": "image", "image": "image", "videos": "video",
                   "video": "video", "audios": "audio", "audio": "audio",
                   "masks": "image", "mask": "image"}
    for bucket, kind in bucket_kind.items():
        decl = inputs.get(bucket)
        if not isinstance(decl, dict):
            continue
        slots = decl.get("slots") if isinstance(decl.get("slots"), list) else []
        counts[kind] = max(counts[kind], int(decl.get("max") or 0), len(slots))
    ref = (row.get("capabilities") or {}).get("ref_slots")
    if isinstance(ref, dict):
        for kind in counts:
            counts[kind] = max(counts[kind], int(ref.get(kind) or 0))
    return counts


def _roles(row: dict) -> set[str]:
    roles = set()
    specs = row.get("role_specs")
    if isinstance(specs, dict):
        roles.update(str(k).lower() for k in specs.keys())
    caps = row.get("capabilities") if isinstance(row.get("capabilities"), dict) else {}
    declared = caps.get("roles")
    if isinstance(declared, dict):
        roles.update(str(k).lower() for k in declared.keys())
    return roles


def _kind(row: dict, ops: list[str]) -> str:
    cap = _text(row.get("capability")).lower()
    if cap in ("video", "video-generic", "video-h3"):
        return "video"
    if cap in ("audio", "text"):
        return cap
    if any(op.startswith("video.") for op in ops):
        return "video"
    if any(op.startswith("audio.") for op in ops):
        return "audio"
    if any(op.startswith("text.") for op in ops):
        return "text"
    out = _text(row.get("output_kind") or row.get("mode") or row.get("kind")).lower()
    if out in ("video", "video-generic", "video-h3"):
        return "video"
    if out == "audio":
        return "audio"
    if out == "text":
        return "text"
    return "image"


def _name_hit(name: str, mode: str) -> bool:
    for mid, words in _NAME_RULES:
        if mid == mode and any(word in name for word in words):
            return True
    return False


def _classify_video(name: str, ops: list[str], roles: set[str],
                    slots: dict[str, int]) -> tuple[str, str]:
    if slots["video"] > 0 or "video" in roles or "context" in roles:
        return "video.vedit", "槽位含参考视频/接续视频"
    if _name_hit(name, "video.vedit"):
        return "video.vedit", "名称关键词"
    if "video.flf2v" in ops or {"first_frame", "last_frame"} <= roles:
        return "video.flf2v", "动作声明首尾帧"
    if "video.r2v" in ops or _name_hit(name, "video.r2v"):
        return "video.r2v", "动作声明参考生视频"
    if "video.i2v" in ops or "first_frame" in roles:
        return "video.i2v", "动作声明图生视频"
    if slots["audio"] > 0 and slots["image"] == 0 and "video.t2v" not in ops:
        return "video.i2v", "槽位含音频参考"
    return "video.t2v", "无素材槽位的视频动作"


def _classify_image(name: str, ops: list[str], roles: set[str],
                    slots: dict[str, int], params: set[str]) -> tuple[str, str]:
    if _name_hit(name, "image.outpaint") or params & set(_PARAM_OUTPAINT_KEYS):
        return "image.outpaint", "扩图关键词/参数"
    if "mask" in roles or params & set(_PARAM_MASK_KEYS) or _name_hit(name, "image.inpaint"):
        return "image.inpaint", "蒙版槽位/参数"
    if slots["image"] >= 2 or _name_hit(name, "image.multi_edit"):
        if ("image.edit" in ops or "image.r2i" in ops or "source" in roles
                or "subject" in roles or slots["image"] >= 2):
            return "image.multi_edit", f"图片槽位上限 {slots['image']}"
    if "image.r2i" in ops or "subject" in roles:
        return "image.edit", "参考生图（单槽）"
    if "image.edit" in ops or "source" in roles:
        return "image.edit", "动作声明图生图"
    return "image.t2i", "无素材槽位的图片动作"


def classify(row: dict) -> dict:
    """返回 {mode, label, kind, reason}；只消费目录条目/应用记录里的声明字段。"""
    row = row if isinstance(row, dict) else {}
    ops = _ops(row)
    name = _name_text(row)
    roles = _roles(row)
    slots = _slot_counts(row)
    params = _param_keys(row)
    kind = _kind(row, ops)
    if kind == "audio":
        mode, reason = "audio.gen", "产物为音频"
    elif kind == "text":
        mode, reason = "text.gen", "产物为文本"
    elif kind == "video":
        mode, reason = _classify_video(name, ops, roles, slots)
    else:
        mode, reason = _classify_image(name, ops, roles, slots, params)
    return {"mode": mode, "label": MODE_LABEL[mode], "kind": MODE_KIND[mode],
            "reason": reason}


def taxonomy() -> list[dict[str, str]]:
    """给前端的模式表（唯一来源；前端不再抄一份中文名）。"""
    return [dict(item) for item in MODES if item["id"] in USER_MODE_IDS]
