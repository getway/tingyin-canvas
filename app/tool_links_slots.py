# -*- coding: utf-8 -*-
"""自定义工具槽位的纯校验：读时清洗、写时校验。

从 `tool_links_custom` 拆出来的那一半 —— 内核 `tool_links` 读用户文件时要洗一遍
`custom` 段，而 `tool_links_custom`（HTTP 层）反过来要调内核的读写；两边都要这块，
所以它自己成一片叶子（只依赖标准库与 fastapi 的异常）。`tool_links_custom` 仍然
导出同名符号，老调用方一行不用改。
"""
from __future__ import annotations

import re
from typing import Any, Optional

from fastapi import HTTPException

PREFIX = "custom."
ID_RE = re.compile(r"^custom\.[a-z0-9][a-z0-9._-]{0,39}$")
GROUPS = ("image.upscale", "image.tools", "video.tools")
LABEL_MAX = 24
MAX_CUSTOM = 24
MAX_TIERS = 8


def _text(value: Any, limit: int = 0) -> str:
    text = str(value or "").strip()
    return text[:limit] if limit else text


def _slug(label: str) -> str:
    """名字 → id 片段：只留小写字母数字与连字符；纯中文名会退化成空，用 tool 兜底。"""
    body = re.sub(r"[^a-z0-9]+", "-", str(label or "").lower()).strip("-")[:24]
    return body or "tool"


def _tiers(raw: Any) -> Optional[dict]:
    """档位声明：长边档要 sides（正整数），倍数档要 values（原样字符串）。

    **倍数档可以不写 values**：只声明「落到哪个参数」，取值就问应用目录里那份声明
    （`tool_links_tiers.declared_options`）。用户在设置里只填一个参数名就能用，
    也不用把应用的选项再抄一遍 —— 抄一份就迟早和契约差一个字符（2026-12-13 的
    bad_enum 就是这么来的）。
    没给 param 就当这条工具不问档位：空档位会让菜单多问一句却没有选项可挑。
    """
    if not isinstance(raw, dict):
        return None
    param = _text(raw.get("param"))
    if not param:
        return None
    if str(raw.get("kind") or "") == "factor":
        values = [_text(v) for v in (raw.get("values") or []) if _text(v)][:MAX_TIERS]
        return {"kind": "factor", "param": param, "values": values} if values \
            else {"kind": "factor", "param": param}
    sides = [int(x) for x in (raw.get("sides") or []) if str(x).isdigit()][:MAX_TIERS]
    return {"kind": "long_side", "param": param, "sides": sides} if sides else None


def _group_of(accept: str, wanted: str) -> str:
    """分组与素材类型必须对得上：视频工具只能进「视频工具」，图片工具不能进它。"""
    if wanted in GROUPS and (accept == "video") == wanted.startswith("video."):
        return wanted
    return "video.tools" if accept == "video" else "image.tools"


def clean(rows: Any) -> list[dict]:
    """读：把用户文件里的 custom 段洗成合法槽位行（脏行跳过，不让设置页 500）。"""
    out: list[dict] = []
    for row in (rows if isinstance(rows, list) else []):
        if not isinstance(row, dict):
            continue
        slot_id = _text(row.get("id"))
        label = _text(row.get("label"), LABEL_MAX)
        if not ID_RE.fullmatch(slot_id) or not label:
            continue
        accept = "video" if str(row.get("accept") or "") == "video" else "image"
        bucket = "videos" if accept == "video" else "images"
        needs = row.get("needs") if isinstance(row.get("needs"), dict) else {}
        item = {"id": slot_id, "label": label, "accept": accept,
                "group": _group_of(accept, _text(row.get("group"))),
                "entry": _text(row.get("entry"), 80), "tip": _text(row.get("tip"), 80),
                "kinds": [_text(k) for k in (row.get("kinds") or []) if _text(k)],
                "needs": {bucket: max(1, min(4, int(needs.get(bucket) or 1)))},
                "default": _text(row.get("default"))}
        tiers = _tiers(row.get("tiers"))
        if tiers:
            item["tiers"] = tiers
        out.append(item)
    return out[:MAX_CUSTOM]


def normalize(body: dict, existing: list[dict]) -> dict:
    """写：校验一份提交。传了 `id` 就必须是已存在的自定义槽位（改它），否则新建。"""
    label = _text(body.get("label"), LABEL_MAX)
    if not label:
        raise HTTPException(status_code=400, detail="给这个工具起个名字（最多 24 个字）")
    accept = "video" if str(body.get("accept") or "") == "video" else "image"
    wanted_group = _text(body.get("group")) or ("video.tools" if accept == "video" else "image.tools")
    if wanted_group not in GROUPS:
        raise HTTPException(status_code=400,
                            detail="菜单分组只能是：放大图片… / 图片「我的工具」/ 视频工具")
    if (accept == "video") != wanted_group.startswith("video."):
        raise HTTPException(status_code=400,
                            detail="视频工具只能放进「视频工具」分组，图片工具不能放进它")
    known = {row["id"] for row in existing}
    want = _text(body.get("id"))
    if want:
        if want not in known:
            raise HTTPException(status_code=404, detail=f"没有这个自定义工具：{want}")
        slot_id = want
    else:
        if len(existing) >= MAX_CUSTOM:
            raise HTTPException(status_code=400, detail=f"自定义工具最多 {MAX_CUSTOM} 条")
        base = PREFIX + _slug(label)
        slot_id, index = base, 2
        while slot_id in known:
            slot_id = f"{base}-{index}"
            index += 1
    bucket = "videos" if accept == "video" else "images"
    row = {"id": slot_id, "label": label, "accept": accept, "group": wanted_group,
           "entry": _text(body.get("entry"), 80), "tip": _text(body.get("tip"), 80),
           "kinds": [_text(k) for k in (body.get("kinds") or []) if _text(k)],
           "needs": {bucket: 1}, "default": _text(body.get("default"))}
    tiers = _tiers(body.get("tiers"))
    if tiers:
        row["tiers"] = tiers
    return row
