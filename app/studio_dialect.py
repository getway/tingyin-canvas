# -*- coding: utf-8 -*-
"""创作台提示词方言：同一镜头按目标模型组装，提交前可机检。

视频模型与生图模板分开。H3 出英文六段式；Seedance / 即梦 / 豆包
走各自投喂，不再落到 H3 工作流。渠道模型 id 从已接入目录解析，
目录里没有就明确拦截，不假装用本地 H3 出片。
"""
from __future__ import annotations

import re
from typing import Any

from . import h3_lint

VIDEO_BUILTIN = {"h3": "builtin/h3-full-single"}
ANCHOR_OK = frozenset({"h3"})
CHANNEL_FAMILY = {
    "seedance": "seedance",
    "jimeng": "jimeng",
    "doubao": "doubao",
}
IMAGE_TEMPLATE = {
    "qwen2.1": "builtin/qwen21-turbo-t2i",
    "krea2": "builtin/krea2-character",
    "moss": "builtin/moss-t2i",
}
_CJK = re.compile(r"[\u4e00-\u9fff]")
_SCALE = {
    "特写": "close-up", "近景": "medium close-up", "中景": "medium shot",
    "中近景": "medium close-up", "全景": "wide shot", "远景": "long shot",
}
_CAM = {
    "固定": "the camera holds still",
    "固定镜头": "the camera holds still",
    "缓慢推镜": "the camera slides forward 10 cm over two seconds on a rail",
    "推镜": "the camera slides forward 10 cm over two seconds on a rail",
    "拉镜": "the camera slides back 10 cm over two seconds on a rail",
}


def key_of(model: str) -> str:
    return (model or "h3").strip().lower()


def supports_anchor(model: str) -> bool:
    return key_of(model) in ANCHOR_OK


def video_builtin_id(model: str) -> str:
    return VIDEO_BUILTIN.get(key_of(model), "")


def image_template(locks: dict[str, Any] | None) -> str:
    """生图不跟视频模型走。未指定时，只有本身就是生图模型的锁才沿用。"""
    locks = locks or {}
    image = key_of(str(locks.get("image_model") or ""))
    if image in IMAGE_TEMPLATE:
        return IMAGE_TEMPLATE[image]
    video = key_of(str(locks.get("model") or ""))
    if video in IMAGE_TEMPLATE:
        return IMAGE_TEMPLATE[video]
    return IMAGE_TEMPLATE["qwen2.1"]


def needs_rebuild(model: str, prompt: str) -> bool:
    """已是该方言成稿则保留用户改过的正文。"""
    text = str(prompt or "")
    if key_of(model) in ("h3", "minimax", "minimax-h3"):
        return "subject_definitions" not in text
    if key_of(model) == "seedance":
        return "【主体】" not in text
    return not text.strip()


def adapt(model: str, shot: dict[str, Any], style: str = "",
          anchors: list[str] | None = None) -> str:
    key = key_of(model)
    if key in ("h3", "minimax", "minimax-h3"):
        return h3_prompt(shot, style, anchors)
    if key == "seedance" or key.startswith("seedance"):
        return seedance_prompt(shot, style, anchors)
    if key in ("jimeng", "即梦") or key.startswith("jimeng"):
        return jimeng_prompt(shot, style, anchors)
    if key in ("doubao", "豆包") or key.startswith("doubao"):
        return doubao_prompt(shot, style, anchors)
    return plain_prompt(key, shot, style, anchors)


def submit_block(model: str, prompt: str, duration: float | None = None) -> str:
    """不能提交时返回给人看的原因；空字符串表示可以交。"""
    key = key_of(model)
    if key in ("h3", "minimax", "minimax-h3"):
        return _h3_block(prompt, duration)
    if key in CHANNEL_FAMILY or key.startswith(tuple(CHANNEL_FAMILY)):
        if resolve_channel_model(key):
            return ""
        label = {"seedance": "Seedance", "jimeng": "即梦", "doubao": "豆包"}.get(
            key.split("-")[0], key)
        return (f"立项锁选了 {label}，模型接入里还没有对应的视频模型。"
                "先启用渠道，或改回 H3 本地出片。")
    return ""


def resolve_channel_model(model: str) -> str:
    """已接入目录里按族名找一条视频模型；没有就返回空。"""
    family = CHANNEL_FAMILY.get(key_of(model).split("-")[0], "")
    if not family:
        return ""
    try:
        from . import gen_catalog
        rows = gen_catalog.models(kind="video")
    except Exception:  # noqa: BLE001 - 目录读不到就当未接入
        return ""
    family = family.lower()
    for row in rows:
        blob = " ".join(str(row.get(k) or "") for k in
                        ("id", "name", "label", "provider", "vendor")).lower()
        if family in blob and row.get("id"):
            return str(row["id"])
    return ""


def _fields(shot: dict[str, Any]) -> dict[str, str]:
    return {
        "action": str(shot.get("action") or shot.get("prompt") or "").strip(),
        "action_en": str(shot.get("action_en") or "").strip(),
        "camera": str(shot.get("camera") or "").strip(),
        "scale": str(shot.get("shot") or "").strip(),
        "dialogue": str(shot.get("dialogue") or "").strip(),
        "blocking": str(shot.get("blocking") or "").strip(),
        "scene": str(shot.get("scene") or shot.get("seam") or "").strip(),
        "anchor": "",
    }


def _anchor_text(anchors: list[str] | None) -> str:
    return "；".join(a for a in (anchors or []) if a)


def h3_prompt(shot: dict[str, Any], style: str = "",
              anchors: list[str] | None = None) -> str:
    """英文六段式。中文动作没有 action_en 时用保底姿态，不把中文塞进正文。"""
    fields = _fields(shot)
    scale = _SCALE.get(fields["scale"], "medium shot")
    camera = _CAM.get(fields["camera"], "the camera holds still")
    tail = str(shot.get("action_en") or "").strip() or _generic_tail(fields["dialogue"])
    if ";" not in tail:
        tail = f"{scale}, {camera}; {tail}"
    light = ("One low lamp at the left throws a hard pool of warm light "
             "across the table. Thin dust hangs in that beam. A blurred "
             "bronze bowl sits in the near foreground.")
    sections = [
        ("subject_definitions", str(shot.get("h3_defs") or "").strip()
         or _generic_defs()),
        ("summary", str(shot.get("h3_summary") or "").strip()
         or "One locked reference shot. The person in <Picture 1> stays the same."),
        ("retention_analysis", str(shot.get("h3_retention") or "").strip()
         or "<Subject 1> (appears in [Shot 1]): fully_preserved - face, clothes, and hands stay the same."),
        ("detailed_description", f"{light}\n\n[Shot 1] {tail}"),
        ("overall_soundscape",
         "Air moves once through the space. Cloth rubs once."),
        ("non_diegetic_music", "N/A"),
    ]
    return "\n\n".join(f"{name}\n{body}" for name, body in sections)


def _generic_defs() -> str:
    return ("<Subject 1> is the person whose face and clothes come from "
            "<Picture 1>.")


def _generic_tail(dialogue: str) -> str:
    line = _dialogue_tag(dialogue)
    spoken = f" She says in a low quiet slow voice: {line}" if line else ""
    return (
        "<Subject 1> (S1) stands with weight on both feet, both hands held "
        "in front of the waist, face turned toward the lamp"
        f"{spoken}. The movement stops and the picture holds still "
        "for the last second."
    )


def _strip_end(text: str) -> str:
    return str(text or "").strip(" \t\r\n。；;，,")


def _dialogue_tag(dialogue: str) -> str:
    text = str(dialogue or "").strip()
    if not text or text in ("无", "无台词", "none", "N/A"):
        return ""
    text = text.replace("<", "").replace(">", "")
    return f"<d>[Chinese] {text}</d>"


def _h3_block(prompt: str, duration: float | None) -> str:
    text = str(prompt or "")
    if "subject_definitions" not in text:
        return "H3 稿不是六段式，不能提交"
    try:
        report = h3_lint.lint_text(text, duration=duration, whole=True)
    except ValueError as exc:
        return str(exc)
    if not report.get("ok"):
        fail = (report.get("fails") or [{}])[0]
        return f"{report.get('headline')}：{fail.get('code', '')} {fail.get('msg', '')}".strip()
    return ""


def seedance_prompt(shot: dict[str, Any], style: str = "",
                    anchors: list[str] | None = None) -> str:
    fields = _fields(shot)
    rows = [
        ("主体", fields["anchor"] or _anchor_text(anchors) or "出镜人物与参考图同一张脸、同一套衣服"),
        ("动作", fields["action"] or "人物保持当前姿态"),
        ("场景", fields["scene"] or fields["blocking"] or "延续上一镜空间"),
        ("光影", (style or "暖色侧光，尘埃可见").strip()),
        ("运镜", fields["camera"] or fields["scale"] or "固定镜头"),
        ("台词", fields["dialogue"] or "无台词"),
        ("一致性", "人物不变脸，服装与三枚短针的数量、长短与参考图一致，动作连贯"),
    ]
    return "\n".join(f"【{name}】{body}" for name, body in rows)


def jimeng_prompt(shot: dict[str, Any], style: str = "",
                  anchors: list[str] | None = None) -> str:
    fields = _fields(shot)
    bits = [
        _strip_end(fields["scene"] or "延续当前场景"),
        f"{fields['scale'] or '近景'}，{fields['camera'] or '固定镜头'}",
        _strip_end(fields["action"] or "人物保持当前姿态"),
        f"参考图按顺序锁定人脸与服装：{_anchor_text(anchors) or '已挂参考图'}",
        (style or "电影侧光").strip(),
        "单段不超过 15 秒",
    ]
    if fields["dialogue"]:
        bits.append(f"台词只说这一句：{fields['dialogue']}")
    return "。".join(b for b in bits if b)


def doubao_prompt(shot: dict[str, Any], style: str = "",
                  anchors: list[str] | None = None) -> str:
    fields = _fields(shot)
    lines = [
        f"主体：{_anchor_text(anchors) or '出镜人物以参考图为准'}。",
        f"动作：{_strip_end(fields['action'] or '保持当前姿态')}。",
        f"景别与运镜：{fields['scale'] or '近景'}，{fields['camera'] or '固定镜头'}。",
        f"场景：{fields['scene'] or fields['blocking'] or '延续当前空间'}。",
        "参考图顺序即人脸与服装来源，先图后人。",
    ]
    if fields["dialogue"]:
        lines.append(f"台词：{_strip_end(fields['dialogue'])}。")
    if style:
        lines.append(f"光色：{style}。")
    lines.append("时长按镜头秒数，不超过 15 秒。")
    return "\n".join(lines)


def plain_prompt(model: str, shot: dict[str, Any], style: str = "",
                 anchors: list[str] | None = None) -> str:
    """生图向模型保持原短句口径，避免和视频六段式混用。"""
    fields = _fields(shot)
    action, camera, scale = fields["action"], fields["camera"], fields["scale"]
    anchor = _anchor_text(anchors)
    style = (style or "").strip()
    if model.startswith("krea"):
        head = f"{style}。" if style else ""
        return f"{head}{action}。{scale}，{camera}。{anchor}".strip("。")
    if model.startswith("qwen"):
        tail = f"保持不变：{anchor}。" if anchor else ""
        return f"{action}。{style}。{tail}".replace("。。", "。").strip("。")
    if model.startswith("moss"):
        parts = [action, scale or "中景", camera or "50mm 镜头", anchor,
                 style, "照片感", "胶片颗粒", "自然光"]
        return "，".join(p for p in parts if p)
    return "，".join(p for p in [action, scale, camera, anchor, style] if p)
