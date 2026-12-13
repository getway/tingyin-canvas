# -*- coding: utf-8 -*-
"""单实例护栏：同一个数据根同时只允许一个服务进程在跑。

为什么需要
----------
画布存储的锁是**进程内** `RLock`，任务表在内存里，备份 / 命名版本 / 索引都按
「只有我一个写者」设计（AGENTS §6：只能单进程单实例）。两个实例共用一个数据根
不会报错，只会互相覆盖 —— 这是最贵的一类事故，所以加一道启动闸。

判据要准，不能误伤
------------------
锁文件记的是 pid + 端口。只有当**那个 pid 仍然监听着那个端口**时才认定实例还在
（`procutil.listening_pids(port)` 里能找到它）。于是三种情况都不会被误判成占用：
进程崩了留下的陈旧锁、pid 被系统复用给别的程序、测试进程在同一个临时数据根里
import 了 app 却根本没起服务。

真要同时跑两个（调试、迁移）：`SIMPLE_ALLOW_MULTI_INSTANCE=1`。
"""
from __future__ import annotations

import atexit
import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import config, procutil

FILE_NAME = ".instance.lock"
LOCK = threading.RLock()
_HELD: dict | None = None
_TRUE = {"1", "true", "yes", "on"}


class LockHeld(RuntimeError):
    """另一个实例还在服务同一个数据根。"""

    def __init__(self, holder: dict):
        self.holder = holder
        super().__init__(
            "同一个数据目录已经有实例在运行（pid=%s，端口=%s）。两个实例会互相覆盖画布文件。"
            "要同时跑两个：设 SIMPLE_ALLOW_MULTI_INSTANCE=1，或先停掉那个实例。"
            % (holder.get("pid"), holder.get("port")))


def path() -> Path:
    return config.DATA_DIR / FILE_NAME


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _read() -> dict:
    try:
        with open(path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _write(payload: dict) -> None:
    file = path()
    file.parent.mkdir(parents=True, exist_ok=True)
    tmp = file.with_suffix(".%s.tmp" % uuid.uuid4().hex[:8])
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, file)


def holder() -> dict:
    """当前仍然在服务的持锁者；没有、或锁是陈旧的，返回空 dict。"""
    info = _read()
    pid, port = _int(info.get("pid")), _int(info.get("port"))
    if pid <= 0 or port <= 0:
        return {}
    return info if pid in procutil.listening_pids(port) else {}


def multi_allowed() -> bool:
    return os.getenv("SIMPLE_ALLOW_MULTI_INSTANCE", "").strip().lower() in _TRUE


def acquire(port: int, host: str = "") -> dict:
    """拿到锁返回锁内容；别的实例还在服务同一个数据根就抛 LockHeld。"""
    global _HELD
    if multi_allowed():
        return {}
    with LOCK:
        other = holder()
        if other:
            raise LockHeld(other)
        payload = {"pid": os.getpid(), "port": _int(port), "host": str(host or ""),
                   "started_at": time.time()}
        _write(payload)
        _HELD = payload
        atexit.register(release)
        return payload


def release() -> None:
    """只删自己那一份：pid 对不上说明锁已经被别人接管，别动。"""
    global _HELD
    with LOCK:
        if _HELD is None or _int(_read().get("pid")) != os.getpid():
            return
        try:
            path().unlink()
        except OSError:
            pass
        _HELD = None
