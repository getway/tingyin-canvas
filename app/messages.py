# -*- coding: utf-8 -*-
"""统一消息收件箱：任务通知 + 系统公告，共用一份已读状态。

消息落 ``<SIMPLE_HOME>/data/messages.json``，原子写（tmp + os.replace）。
三条边界：

1. **只读公告**：hub 公告由 `notices.status()` 拉取，这里只做去重物化；原始
   公告没拉到就当没有，不把失败当消息。
2. **一处状态**：已读 / 删除都写在消息本身。公告再次拉取时按 id 更新正文，
   不改 `read_at`，用户读过一次就不会反复变红。
3. **幂等**：同一个任务只留一条终态通知（按任务 id 去重），取消单独记一条。
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import threading
import time
from pathlib import Path
from typing import Any

from . import config, notices

LOCK = threading.RLock()
_PATH_OVERRIDE: Path | None = None   # 测试可指向临时文件

TYPES = ("task", "system")
LEVELS = ("info", "success", "warn", "critical")


def _path() -> Path:
    return _PATH_OVERRIDE if _PATH_OVERRIDE is not None else config.DATA_DIR / "messages.json"


def _blank() -> dict:
    return {"version": 1, "items": [], "updated_at": 0.0}


def _load() -> dict:
    try:
        with open(_path(), encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError, TypeError):
        return _blank()
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        return _blank()
    items = [row for row in data["items"] if isinstance(row, dict) and row.get("id")]
    return {"version": 1, "items": items, "updated_at": float(data.get("updated_at") or 0)}


def _save(data: dict) -> bool:
    """原子写；失败返回 False，调用方保留内存结果但不谎报落盘成功。"""
    try:
        path = _path()
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        return False
    return True


def _safe_ts(value: Any) -> float:
    """秒 / 毫秒 / ISO 时间都归一成秒；公告源给的是毫秒，别显示成五位数年份。"""
    try:
        number = float(value)
        return number / 1000 if number > 1e11 else number
    except (TypeError, ValueError):
        pass
    if isinstance(value, str) and value.strip():
        try:
            return _dt.datetime.fromisoformat(value.strip().replace("Z", "+00:00")).timestamp()
        except ValueError:
            pass
    return time.time()


def _text(value: Any, limit: int = 240) -> str:
    return str(value or "").strip()[:limit]


def _hub_id(raw: dict) -> str:
    """公告 id 优先；后台没给 id 时用正文指纹，重复拉取不会堆出两条。"""
    key = _text(raw.get("id"), 80)
    if key:
        return "hub-" + key
    fingerprint = "|".join((_text(raw.get("title")), _text(raw.get("body")),
                            _text(raw.get("updated_at"))))
    return "hub-" + hashlib.sha1(fingerprint.encode("utf-8")).hexdigest()[:16]


def _row(mid: str, kind: str, level: str, title: str, body: str,
         *, created: float | None = None, link: str = "", source: str = "",
         status: str = "") -> dict:
    return {
        "id": mid, "type": kind, "level": level,
        "title": _text(title, 120), "body": _text(body),
        "created_at": created if created is not None else time.time(),
        "read_at": 0.0, "deleted_at": 0.0,
        "link": link, "source": source, "status": status,
    }


def sync_notices(force: bool = False) -> int:
    """把 hub 公告并进收件箱，返回本次新增条数。失败静默当作没有公告。"""
    result = notices.status(force=force)
    rows = result.get("items") if isinstance(result, dict) else None
    if not isinstance(rows, list):
        return 0
    added = 0
    dirty = False
    with LOCK:
        store = _load()
        index = {row.get("id"): row for row in store["items"]}
        for raw in rows:
            if not isinstance(raw, dict):
                continue
            mid = _hub_id(raw)
            level = raw.get("level")
            level = level if level in LEVELS else "info"
            title = _text(raw.get("title"), 120)
            body = _text(raw.get("body"))
            created = _safe_ts(raw.get("updated_at") or raw.get("starts_at"))
            existing = index.get(mid)
            if existing:
                # 正文可能改过；已读状态与创建时间保持原样。内容变了也要落盘，
                # 否则「只更新、无新增」时改动会随进程退出丢掉。
                if (existing.get("title"), existing.get("body"), existing.get("level"),
                        existing.get("created_at")) != (title, body, level, created):
                    # created_at 跟着源改（毫秒误判的旧记录能自愈），read_at 保留。
                    existing.update(level=level, title=title, body=body,
                                    created_at=created, type="system", source="hub")
                    dirty = True
                continue
            row = _row(mid, "system", level, title or "系统公告", body,
                       created=created, source="hub")
            store["items"].append(row)
            index[mid] = row
            added += 1
        if added or dirty:
            store["updated_at"] = time.time()
            _save(store)
    return added


def _task_body(task: dict, status: str) -> str:
    label = (task.get("label") or task.get("name") or task.get("title")
             or task.get("type") or "生成任务")
    source = "外部渠道" if (task.get("provider") or task.get("remote_provider")) else "本机执行端"
    parts = [_text(label, 60), source]
    started = _safe_ts(task.get("started_at")) if task.get("started_at") else 0
    finished = _safe_ts(task.get("finished_at")) if task.get("finished_at") else 0
    if started and finished and finished >= started:
        parts.append("用时 %ss" % int(finished - started))
    if status == "failed":
        reason = _text(task.get("error"), 120)
        if reason:
            parts.append("原因：" + reason)
    return " · ".join(parts)


def record_task(task: dict, cancelled: bool = False) -> dict | None:
    """任务落终态时入账；同任务同状态幂等，重复回调不产生第二条消息。"""
    if not isinstance(task, dict):
        return None
    tid = _text(task.get("id"), 80)
    if not tid:
        return None
    status = "cancelled" if (cancelled or task.get("cancelled")) else str(task.get("status") or "")
    if status not in ("succeeded", "failed", "cancelled"):
        return None
    level = {"succeeded": "success", "failed": "critical", "cancelled": "warn"}[status]
    title = {"succeeded": "任务已完成", "failed": "任务失败", "cancelled": "任务已取消"}[status]
    mid = "task-" + tid
    with LOCK:
        store = _load()
        index = {row.get("id"): row for row in store["items"]}
        existing = index.get(mid)
        if existing and existing.get("status") == status:
            return existing
        row = _row(mid, "task", level, title, _task_body(task, status),
                   link="/tasks?task=" + tid, source="local", status=status)
        if existing:
            row["read_at"] = 0.0
            existing.update(row)
        else:
            store["items"].append(row)
        store["updated_at"] = time.time()
        _save(store)
    return row


def _visible(store: dict) -> list[dict]:
    return [row for row in store["items"] if not row.get("deleted_at")]


def list_messages(kind: str = "", unread: bool = False, limit: int = 50,
                  offset: int = 0, q: str = "", level: str = "",
                  read: bool = False) -> dict:
    """列表按时间倒序；返回总数与未读数，供铃铛和消息页共用。"""
    sync_notices()
    with LOCK:
        rows = _visible(_load())
        if kind in TYPES:
            rows = [row for row in rows if row.get("type") == kind]
        if unread:
            rows = [row for row in rows if not row.get("read_at")]
        elif read:
            rows = [row for row in rows if row.get("read_at")]
        if level in LEVELS:
            rows = [row for row in rows if row.get("level") == level]
        needle = _text(q, 80).lower()
        if needle:
            rows = [row for row in rows
                    if needle in (_text(row.get("title")) + " " + _text(row.get("body"))).lower()]
        rows.sort(key=lambda row: float(row.get("created_at") or 0), reverse=True)
        total = len(rows)
        unread_count = sum(1 for row in rows if not row.get("read_at"))
        page = rows[max(0, offset):max(0, offset) + limit]
        return {"items": page, "total": total, "unread": unread_count,
                "limit": limit, "offset": offset}


def unread_count() -> int:
    sync_notices()
    with LOCK:
        return sum(1 for row in _visible(_load()) if not row.get("read_at"))


def mark_read(ids: list[str], read: bool = True) -> int:
    wanted = set(str(item) for item in (ids or []))
    if not wanted:
        return 0
    stamp = time.time() if read else 0.0
    changed = 0
    with LOCK:
        store = _load()
        for row in store["items"]:
            if row.get("id") in wanted and bool(row.get("read_at")) != read:
                row["read_at"] = stamp
                changed += 1
        if changed:
            store["updated_at"] = time.time()
            _save(store)
    return changed


def mark_all(read: bool = True, kind: str = "") -> int:
    stamp = time.time() if read else 0.0
    changed = 0
    with LOCK:
        store = _load()
        for row in _visible(store):
            if kind and row.get("type") != kind:
                continue
            if bool(row.get("read_at")) != read:
                row["read_at"] = stamp
                changed += 1
        if changed:
            store["updated_at"] = time.time()
            _save(store)
    return changed


def remove(message_id: str) -> bool:
    """软删除：只写 deleted_at，不抹数据（R2）。"""
    changed = False
    with LOCK:
        store = _load()
        for row in store["items"]:
            if row.get("id") == message_id and not row.get("deleted_at"):
                row["deleted_at"] = time.time()
                changed = True
        if changed:
            store["updated_at"] = time.time()
            _save(store)
    return changed
