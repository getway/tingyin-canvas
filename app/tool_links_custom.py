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
# 纯校验那一半在叶子模块（app/tool_links_slots.py）：内核 tool_links 读用户文件时
# 也要洗 custom 段，而本模块（HTTP 层）反过来要调内核的读写。名字照旧从这里导出。
from .tool_links_slots import (GROUPS, ID_RE, LABEL_MAX, MAX_CUSTOM, MAX_TIERS,  # noqa: F401
                                PREFIX, _group_of, _slug, _text, _tiers, clean, normalize)

router = APIRouter()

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
