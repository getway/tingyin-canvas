# -*- coding: utf-8 -*-
"""MCP 协议暴露的技能包资源与提示词配方 + 进程内自检（从 mcp_server 拆出）。"""
from __future__ import annotations

import time
from typing import Any, Callable, Optional

from . import diag


def resources() -> list[dict[str, Any]]:
    try:
        from . import skill_packs
        rows = []
        for pack in skill_packs.list_packs():
            for skill in pack["skills"]:
                rows.append({
                    "uri": "skill://%s/%s" % (pack["id"], skill["path"]),
                    "name": skill.get("name") or skill["path"],
                    "description": str(skill.get("desc") or "")[:200],
                    "mimeType": "text/markdown"})
        return rows[:500]
    except Exception as exc:  # noqa: BLE001
        diag.note("mcp_server.resources", detail=str(exc))
        return []


def resource_text(uri: str) -> Optional[str]:
    if not uri.startswith("skill://"):
        return None
    pack_id, _sep, path = uri[len("skill://"):].partition("/")
    if not pack_id or not path:
        return None
    try:
        from . import skill_packs
        page = skill_packs.read_page(pack_id, path, limit=skill_packs.PAGE_MAX)
        text = page["content"]
        for _ in range(7):
            if page["complete"]:
                break
            page = skill_packs.read_page(pack_id, path, page["next_cursor"], skill_packs.PAGE_MAX)
            text += page["content"]
        return text
    except Exception as exc:  # noqa: BLE001
        diag.note("mcp_server.resource_read", detail=str(exc))
        return None


def prompts() -> list[dict[str, Any]]:
    try:
        from . import prompt_skills
        return [{"name": str(r.get("id")), "title": str(r.get("name") or r.get("id")),
                 "description": str(r.get("desc") or r.get("description") or "")[:200],
                 "arguments": []}
                for r in prompt_skills.all_skills() if r.get("id")][:200]
    except Exception as exc:  # noqa: BLE001
        diag.note("mcp_server.prompts", detail=str(exc))
        return []


def prompt_text(name: str) -> Optional[str]:
    try:
        from . import prompt_skills
        for row in prompt_skills.all_skills():
            if str(row.get("id")) == name:
                return str(row.get("prompt") or "")[:8000] or None
    except Exception as exc:  # noqa: BLE001
        diag.note("mcp_server.prompt_get", detail=str(exc))
    return None


def run_selfcheck(cfg: dict[str, Any], protocols: tuple[str, ...],
                  write_tools: frozenset[str],
                  handle_fn: Callable[[Any], Optional[dict[str, Any]]]) -> dict[str, Any]:
    """在进程内跑一遍 initialize + tools/list，不产生副作用。"""
    started = time.time()
    if not cfg["enabled"]:
        return {"ok": False, "detail": "开关是关的：打开后端点才开始接客", "ms": 0,
                "tools": 0, "write_tools": 0}
    try:
        init = handle_fn({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                          "params": {"protocolVersion": protocols[0], "capabilities": {},
                                     "clientInfo": {"name": "selfcheck", "version": "1"}}})
        row = handle_fn({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "detail": f"自检异常：{exc}", "ms": 0, "tools": 0, "write_tools": 0}
    tools = ((row or {}).get("result") or {}).get("tools") or []
    info = ((init or {}).get("result") or {}).get("serverInfo") or {}
    ok = bool(info) and bool(tools)
    detail = (f"握手成功：{info.get('title') or info.get('name')} v{info.get('version')}"
              f" · 开放 {len(tools)} 个工具") if ok else "握手没有拿到 serverInfo / 工具清单"
    if cfg["read_only"]:
        detail += f"（只读模式，{len(write_tools)} 个写工具已隐藏）"
    return {"ok": ok, "detail": detail, "ms": int((time.time() - started) * 1000),
            "tools": len(tools), "write_tools": 0 if cfg["read_only"] else len(write_tools),
            "protocol": ((init or {}).get("result") or {}).get("protocolVersion", "")}
