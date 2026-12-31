# -*- coding: utf-8 -*-
"""本地工具型 AI 助手 provider：本机 Codex CLI。

设计取舍：
- 不走 npm 依赖，只发现本机已安装的 CLI；助手会话仍由本项目落盘。
- 收敛为 ``chat_stream`` 的文本增量，上层 SSE / 前端不用分叉。

画布自己的「内置本地代理」不走这里：它要能在浏览器里执行工具，
由 ``openai_http``（模型 + 原生 function calling + 画布 / 服务端工具）承载。
"""
from __future__ import annotations

import asyncio
import json
import shutil
import time
from pathlib import Path
from typing import Any, AsyncIterator

from .. import agent_store, config
from . import cli_agent, cli_protocols, cli_registry
from .openai_http import ProviderError

CODEX_TIMEOUT = 240.0


def _text(value: Any) -> str:
    if isinstance(value, list):
        return "\n".join(str(item or "") for item in value).strip()
    return str(value or "").strip()


def _prompt(agent: dict[str, Any], message: str,
            history: list[dict[str, Any]] | None = None, context: str = "") -> str:
    role = str(agent.get("system_prompt") or "").strip() or agent_store.DEFAULT_SYSTEM_PROMPT
    chunks = [role]
    if context:
        chunks.append("【当前画布上下文】\n" + context)
    for item in (history or [])[-12:]:
        role_name = str(item.get("role") or "").strip()
        content = str(item.get("content") or "").strip()
        if role_name in ("user", "assistant") and content:
            chunks.append(("用户" if role_name == "user" else "助手") + "：" + content)
    chunks.append("用户：" + str(message).strip())
    return "\n\n".join(chunks)


def _codex_exe() -> str:
    info = cli_registry.resolve_exe("codex")
    if info["found"]:
        return str(info["path"])
    raise ProviderError(info["reason"] or "没有找到本机 Codex CLI；请先安装并登录 Codex")


def _codex_cwd(agent: dict[str, Any]) -> Path:
    raw = str(agent.get("base_url") or "").strip()
    if not raw:
        return config.ROOT
    path = Path(raw).expanduser()
    try:
        path = path.resolve()
    except OSError as exc:
        raise ProviderError("Codex 工作目录不合法") from exc
    if not path.is_dir():
        raise ProviderError(f"Codex 工作目录不存在：{path}")
    return path


def codex_command(agent: dict[str, Any], prompt: str, model: str = "") -> list[str]:
    caps = agent.get("capabilities") or {}
    sandbox = "workspace-write" if caps.get("write") else "read-only"
    command = [_codex_exe(), "exec", "--json", "--ephemeral", "--skip-git-repo-check",
               "--sandbox", sandbox, "--color", "never", "-C", str(_codex_cwd(agent))]
    wanted = str(model or "").strip()
    if wanted:
        command.extend(["-m", wanted])
    command.append(_prompt(agent, prompt))
    return command


async def codex_stream(agent: dict[str, Any], message: str,
                       history: list[dict[str, Any]] | None = None,
                       model: str = "", context: str = "") -> AsyncIterator[str]:
    async for chunk in cli_protocols.stream_codex(
            _codex_exe(), agent, message, history, model, context,
            cli_agent._wrap, cli_agent._child_env):   # noqa: SLF001 - 同包壳处理
        yield chunk


async def probe(agent: dict[str, Any], model: str = "") -> dict[str, Any]:
    started = time.time()
    try:
        chunks = []
        async for chunk in codex_stream(agent, "请只回复两个字：正常", [], model, ""):
            chunks.append(chunk)
        return {"ok": True, "latency_": int((time.time() - started) * 1000),
                "model": str(model or "默认"), "preview": "".join(chunks)[:40]}
    except ProviderError as exc:
        return {"ok": False, "reason": str(exc), "latency_": int((time.time() - started) * 1000)}


__all__ = ["probe", "codex_command", "codex_stream"]
