# -*- coding: utf-8 -*-
"""OpenAI HTTP provider 的单轮工具分派（从 openai_http.chat_stream 拆出，保持 R11）。"""
from __future__ import annotations

import asyncio
import json
from typing import Any, AsyncIterator, Callable

from .. import agent_protocol as proto
from .. import agent_server_tools as server_tools


def _tool_result_msg(call_id: str, result: dict[str, Any], cap: int = 4000) -> dict[str, Any]:
    return {
        "role": "tool",
        "tool_call_id": call_id,
        "content": json.dumps(
            result.get("data") if result.get("ok") else {"error": result.get("summary")},
            ensure_ascii=False, default=str)[:cap],
    }


async def run_tool_round(
    ordered: list[dict[str, Any]],
    messages: list[dict[str, Any]],
    *,
    allowed: set[str],
    agent_id: str,
    write_allowed: bool,
    permission: dict[str, Any] | None,
    call_of: Callable[[dict[str, Any]], tuple[str, dict[str, Any]]],
    tool_events: Callable[[str, dict[str, Any], bool, str], list[str]],
    gate_write: Callable[..., AsyncIterator[tuple[bool, str]]],
    denied: Callable[[str, dict[str, Any]], dict[str, Any]],
    outcome: dict[str, bool],
) -> AsyncIterator[str]:
    """执行单轮 tool_calls：服务端工具就地执行并回喂，画布工具转 step 帧交前端。

    通过 `outcome["continue"]` 告知调用方是否应继续下一轮模型请求。
    """
    canvas_frames: list[str] = []
    has_server_call = False
    for i, slot in enumerate(ordered):
        name, args = call_of(slot)
        call_id = slot["id"] or f"call_{i}"
        if name == proto.ASK_TOOL and name in allowed:
            canvas_frames.append(proto.embed_event(proto.ask_event(args)))
            continue
        if name == "sys.check":
            name = "listening_status"
        if name in ("skill.files", "skill.read") and name in allowed:
            has_server_call = True
            result = await asyncio.to_thread(server_tools.execute_skill_tool, name, args)
            for frame in tool_events(name, args, bool(result.get("ok")), str(result.get("summary") or "")):
                yield frame
            messages.append(_tool_result_msg(call_id, result, 12000 if name == "skill.read" else 4000))
            continue
        if proto.is_canvas_tool(name) and name in allowed:
            canvas_frames.append(proto.embed_event({
                "type": "step", "tool": name, "label": proto.label_of(name),
                "brief": proto.brief_of(name, args), "args": args}))
            continue
        has_server_call = True
        gate_ok = True
        async for gate_ok, frame in gate_write(name, args, agent_id, permission):
            if frame:
                yield frame
        if name not in allowed:
            result = denied(name, args)
        elif not gate_ok:
            result = {"ok": False, "summary": "你拒绝了这次操作", "data": None}
        else:
            result = await asyncio.to_thread(server_tools.execute, name, args, write_allowed, "")
        for frame in tool_events(name, args, bool(result.get("ok")), str(result.get("summary") or "")):
            yield frame
        messages.append(_tool_result_msg(call_id, result))
    if canvas_frames:
        for frame in canvas_frames:
            yield frame
        outcome["continue"] = False
        return
    outcome["continue"] = has_server_call
