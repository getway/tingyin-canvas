# -*- coding: utf-8 -*-
"""助手自诊断（只读体检：执行端状态 + 队列积压 + 最近失败任务）。"""
from __future__ import annotations

from typing import Any

from . import app_exec, comfy, diag, error_hints
from . import tasks as task_store


def _check_comfy(facts: dict[str, Any], problems: list[dict[str, Any]]) -> None:
    try:
        status = app_exec.dispatch_status()
        if not status.get("online"):
            raise ConnectionError("dispatch targets offline")
        target = next(
            (t for t, row in zip(app_exec.dispatch_targets(), status.get("targets") or [])
             if row.get("online")), None)
        with comfy.target_scope(target):
            snapshot = comfy.queue_snapshot()
        if not snapshot:
            raise ConnectionError("queue_snapshot empty")
        running = len(snapshot.get("queue_running") or [])
        pending = len(snapshot.get("queue_pending") or [])
        facts["comfy"] = {
            "online": True, "running": running, "pending": pending,
            "channel_id": status.get("channel_id"),
            "channel_name": status.get("channel_name"),
            "targets": status.get("targets"),
        }
        if pending >= 3:
            problems.append({
                "level": "warn",
                "problem": f"执行端队列积压 {pending} 个任务",
                "fix": "等队列消化后再提新任务；不需要的到任务中心取消",
            })
    except Exception as exc:  # noqa: BLE001
        diag.note("agent.syscheck.queue", exc)
        facts["comfy"] = {"online": False}
        problems.append({
            "level": "error",
            "problem": "ComfyUI 执行端无响应",
            "fix": "到系统面板确认执行端已启动且地址可达，再重试生成",
        })


def _check_recent_failed(limit: int, facts: dict[str, Any], problems: list[dict[str, Any]]) -> None:
    try:
        rows = (task_store.search(status="failed", limit=limit).get("items") or [])
        facts["recent_failed"] = [
            {"task_id": str(row.get("task_id") or ""), "name": str(row.get("name") or ""),
             "error": str(row.get("error") or "")[:200]} for row in rows]
        for row in rows:
            err = str(row.get("error") or "")
            problems.append({
                "level": "warn",
                "problem": "任务「%s」失败：%s" % (str(row.get("name") or row.get("task_id") or ""),
                                                 err[:120] or "(无报错原文)"),
                "fix": error_hints.hint_for(err) or "到任务中心看详情，确认入参后重试",
            })
    except Exception as exc:  # noqa: BLE001
        diag.note("agent.syscheck.tasks", exc)


def run(limit: int = 3) -> dict[str, Any]:
    """返回 {ok, facts, problems}。"""
    problems: list[dict[str, Any]] = []
    facts: dict[str, Any] = {}
    _check_comfy(facts, problems)
    _check_recent_failed(limit, facts, problems)
    return {"ok": True, "facts": facts, "problems": problems}
