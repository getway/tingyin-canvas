# -*- coding: utf-8 -*-
"""系统通知 REST 门面：铃铛与通知管理页共用这一套接口。

只读写系统公告（`app/messages.py`）；任务结果走 `/api/task-center/tasks`。
"""
from __future__ import annotations

from fastapi import APIRouter, Body

from . import messages

router = APIRouter()


@router.get("/api/messages")
def list_messages(type: str = "", unread: int = 0, limit: int = 50,
                  offset: int = 0, q: str = "", level: str = "", read: int = 0) -> dict:
    """`type` 只剩 system（问 task 得空列表）；`unread=1` 只看未读，`read=1` 只看已读。"""
    limit = max(1, min(int(limit or 50), 200))
    offset = max(0, int(offset or 0))
    return messages.list_messages(kind=type, unread=bool(unread), read=bool(read),
                                  limit=limit, offset=offset, q=q, level=level)


@router.get("/api/messages/unread-count")
def unread_count() -> dict:
    """铃铛轮询用，一次只回一个数字。"""
    return {"count": messages.unread_count()}


@router.post("/api/messages/read-all")
def read_all(payload: dict | None = Body(default=None)) -> dict:
    data = payload or {}
    return {"updated": messages.mark_all(read=bool(data.get("read", True)),
                                         kind=str(data.get("type") or ""))}


@router.post("/api/messages/refresh")
def refresh() -> dict:
    """手动拉一次系统公告（跳过缓存），返回新条数与当前未读数。"""
    return {"new": messages.sync_notices(force=True),
            "count": messages.unread_count()}


@router.post("/api/messages/{message_id}/read")
def mark_read(message_id: str, payload: dict | None = Body(default=None)) -> dict:
    data = payload or {}
    return {"updated": messages.mark_read([message_id],
                                          read=bool(data.get("read", True)))}


@router.delete("/api/messages/{message_id}")
def delete_message(message_id: str) -> dict:
    return {"deleted": messages.remove(message_id)}
