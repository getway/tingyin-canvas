# -*- coding: utf-8 -*-
"""自定义画布工具槽位 + 给每条工具钉执行渠道（AGENTS §18.4 的延伸）。

为什么单独一份：`app/tool_links.py` 是「读清单 + 解析绑定」的内核，已经贴着 400 行
上限（R11）；「用户自己加一条工具」要校验、要增删改，放这里，两边都不超。

用户文件（数据目录的 tool_links.json）三个小节：

    slots     槽位 → 应用 id（空串 = 关掉这条入口）
    channels  槽位 → 渠道 id（空串 = 跟随画布；`any` = 随机可用）
    custom    用户自己加的槽位，字段与出厂清单一致，id 一律 `custom.` 开头

三条硬规矩：
  1. 自定义槽位**只落在数据目录**，出厂清单一个字不改（出厂那份随仓库走）。
  2. 删一条自定义槽位时，它在 slots / channels 里的覆盖一并清掉，不留孤儿键。
  3. 校验失败给能照着改的中文，不抛 500。
"""
from __future__ import annotations

import re
from typing import Any, Optional

from fastapi import APIRouter, Body, HTTPException

router = APIRouter()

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

    没给 param、或一档都没给，就当这条工具不问档位 —— 空档位会让菜单多问一句
    却没有选项可挑。
    """
    if not isinstance(raw, dict):
        return None
    param = _text(raw.get("param"))
    if not param:
        return None
    if str(raw.get("kind") or "") == "factor":
        values = [_text(v) for v in (raw.get("values") or []) if _text(v)][:MAX_TIERS]
        return {"kind": "factor", "param": param, "values": values} if values else None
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


@router.post("/api/tool-links/slots")
def upsert_slot(body: dict = Body(default={})):
    """新增或改一条自定义工具。绑定与渠道仍走各自接口（slots / channels 小节）。"""
    from . import tool_links

    def mutate(doc: dict) -> None:
        rows = clean(doc.get("custom"))
        row = normalize(body or {}, rows)
        doc["custom"] = [r for r in rows if r["id"] != row["id"]] + [row]

    return tool_links.update_doc(mutate)


@router.delete("/api/tool-links/slots/{slot_id}")
def delete_slot(slot_id: str):
    """删一条自定义工具，连它留下的绑定 / 渠道覆盖一起清掉（不留孤儿键）。"""
    from . import tool_links

    def mutate(doc: dict) -> None:
        rows = clean(doc.get("custom"))
        if not any(r["id"] == slot_id for r in rows):
            raise HTTPException(status_code=404, detail=f"没有这个自定义工具：{slot_id}")
        doc["custom"] = [r for r in rows if r["id"] != slot_id]
        for section in ("slots", "channels"):
            block = doc.get(section)
            if isinstance(block, dict):
                block.pop(slot_id, None)

    return tool_links.update_doc(mutate)


@router.post("/api/tool-links/channel")
def set_channel(body: dict = Body(default={})):
    """给一条槽位钉执行渠道：空串 = 跟随画布，`any` = 随机可用，其它 = 指定渠道 id。"""
    from . import channels, tool_links

    slot_id = _text((body or {}).get("slot"))
    if not tool_links.slot(slot_id):
        raise HTTPException(status_code=404, detail=f"没有这个工具槽位：{slot_id}")
    wanted = _text((body or {}).get("channel"))
    if wanted and wanted != channels.ANY:
        known = {str(c.get("id") or "") for c in channels.load().get("channels") or []}
        if wanted not in known:
            raise HTTPException(status_code=400,
                                detail=f"没有这个渠道：{wanted}（去「算力与渠道」里建）")

    def mutate(doc: dict) -> None:
        block = doc.get("channels") if isinstance(doc.get("channels"), dict) else {}
        block = {str(k): str(v or "") for k, v in block.items()}
        if wanted:
            block[slot_id] = wanted
        else:
            block.pop(slot_id, None)
        doc["channels"] = block

    return tool_links.update_doc(mutate)
