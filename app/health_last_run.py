# -*- coding: utf-8 -*-
"""体检要用的「最近一次执行状态」：由任务表登记，体检不 import 任务表。

任务表（`tasks`）反过来要读体检结论，两边互相 import 会成环；这块只做「按模型查最近一条」
并整理成报告字段，放成叶子，两边都能直接 import。
"""
from __future__ import annotations

_PROVIDER = None


def bind(fn) -> None:
    """登记「按模型查最近一条任务」（tasks 在导入时调用）。"""
    global _PROVIDER
    _PROVIDER = fn


def last_run(model_id: str) -> dict | None:
    """最近一次执行状态：任务表里按 model_id 找最新一条（不额外记账）。"""
    if _PROVIDER is None:
        return None                      # 这个进程没加载任务表：按「查不到」处理
    try:
        rows = _PROVIDER(model_id, limit=1)
    except Exception:  # noqa: BLE001 - 任务表读不到不该让体检失败
        return None
    if not rows:
        return None
    row = rows[0]
    at = int(row.get("finished_at") or row.get("created_at") or 0)
    return {"task_id": str(row.get("task_id") or row.get("id") or ""),
            "status": str(row.get("status") or ""), "error": str(row.get("error") or "")[:400],
            "at": at * 1000 if 0 < at < 10 ** 12 else at}   # 任务表存秒，报告统一毫秒
