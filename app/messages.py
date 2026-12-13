# -*- coding: utf-8 -*-
"""系统通知收件箱：**只放系统公告**，任务结果不进来。

消息落 ``<SIMPLE_HOME>/data/messages.json``，原子写（tmp + os.replace）。
四条边界：

1. **只有系统通知**（12-13 拍板）：停机维护、版本更新、配额提醒这类「跟某个
   任务无关」的公告。任务跑完/失败/取消的结果归画布右侧「活动栏」和
   `/tasks` 任务账本 —— 同一个结果在铃铛和活动栏各说一遍就是重复，
   用户的原话是「任务和消息两个有重合，消息只搞系统通知吧」。
2. **旧数据只读不搬**：老版本把任务终态写成 `type="task"` 存在同一份文件里，
   读的时候按 `_visible()` 过滤掉（不删用户数据、也不点亮未读数）。
3. **只读公告**：hub 公告由 `notices.status()` 拉取，这里只做去重物化；原始
   公告没拉到就当没有，不把失败当消息。
4. **一处状态**：已读 / 删除都写在消息本身。公告再次拉取时按 id 更新正文，
   不改 `read_at`，用户读过一次就不会反复变红。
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

TYPES = ("system",)            # 收件箱只收系统通知
LEGACY_TYPES = ("task",)       # 老版本写入的任务通知：读时过滤，不删数据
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


def _row(mid: str, level: str, title: str, body: str,
         *, created: float | None = None, link: str = "", source: str = "",
         status: str = "") -> dict:
    """唯一的建行口：`type` 固定 system，任务通知没有第二条写入口。"""
    return {
        "id": mid, "type": "system", "level": level,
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
            row = _row(mid, level, title or "系统公告", body,
                       created=created, source="hub")
            store["items"].append(row)
            index[mid] = row
            added += 1
        if added or dirty:
            store["updated_at"] = time.time()
            _save(store)
    return added


def record_task(task: dict, cancelled: bool = False) -> dict | None:
    """**已退役**（2026-12-13）：任务终态不再写进收件箱，恒返回 None。

    保留函数签名只为「旧代码/第三方插件还在调」时不炸；任务结果的唯一出口是
    画布活动栏（`static/js/canvas-activity.js`，读 `/api/task-center/tasks`）
    与 `/tasks` 任务账本。别再把它接回来 —— 用户明确要求消息只做系统通知。
    """
    return None


def _visible(store: dict) -> list[dict]:
    """收件箱里「看得见的」只有系统通知：历史 `type="task"` 行一律过滤。

    过滤而不是删：那份文件是用户数据，且消息页还要能按 id 兼容旧链接；只要
    不显示、不计未读，铃铛就不会被一堆任务完成通知点亮。
    """
    return [row for row in store["items"]
            if not row.get("deleted_at") and row.get("type") not in LEGACY_TYPES]


def list_messages(kind: str = "", unread: bool = False, limit: int = 50,
                  offset: int = 0, q: str = "", level: str = "",
                  read: bool = False) -> dict:
    """列表按时间倒序；返回总数与未读数，供铃铛和消息页共用。

    `kind` 只为兼容旧调用：收件箱里只有 `system`，问 `task` 得到的是空列表
    （任务去活动栏/任务账本看，不在这儿）。
    """
    sync_notices()
    with LOCK:
        rows = _visible(_load())
        if kind:
            rows = [row for row in rows if row.get("type") == kind] if kind in TYPES else []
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
    """铃铛徽标：只数系统通知的未读（历史任务行不计）。"""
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
