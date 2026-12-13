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
    # Windows npm shim 是 .cmd，直接用 asyncio 拉起不可靠；官方包附带 codex.exe。
    exe = shutil.which("codex.exe") or shutil.which("codex")
    if not exe:
        raise ProviderError("没有找到本机 Codex CLI；请先安装并登录 Codex")
    return exe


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
    command = codex_command(agent, message, model)
    try:
        process = await asyncio.create_subprocess_exec(
            *command, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    except OSError as exc:
        raise ProviderError(f"无法启动 Codex CLI：{exc}") from None

    text = ""
    errors: list[str] = []
    deadline = time.monotonic() + CODEX_TIMEOUT
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                process.kill()
                raise ProviderError("Codex 执行超时（240 秒）")
            line = await asyncio.wait_for(process.stdout.readline(), timeout=remaining)
            if not line:
                break
            raw = line.decode("utf-8", "ignore").strip()
            if not raw.startswith("{"):
                continue
            try:
                event = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            item = event.get("item") if isinstance(event.get("item"), dict) else {}
            if event.get("type") == "item.completed" and item.get("type") == "agent_message":
                text = _text(item.get("text"))
            elif event.get("type") == "item.completed" and item.get("type") == "error":
                detail = _text(item.get("message"))
                if detail:
                    errors.append(detail)
            elif event.get("type") in ("error", "turn.failed"):
                detail = _text(event.get("message") or event.get("error"))
                if detail:
                    errors.append(detail)
            if event.get("type") == "turn.completed":
                # Codex CLI 收尾时可能还在等插件 / MCP 清理；正文已完成就不等进程退出。
                process.kill()
                await process.wait()
                break
    except asyncio.TimeoutError as exc:
        process.kill()
        await process.wait()
        raise ProviderError("Codex 执行超时（240 秒）") from exc
    except ProviderError:
        await process.wait()
        raise

    if not text.strip() and errors:
        raise ProviderError("Codex 返回错误：" + "；".join(errors[:3]))
    if not text.strip():
        stderr = (await process.stderr.read() if process.stderr else b"").decode("utf-8", "ignore")
        raise ProviderError("Codex 没有返回回复：" + stderr.strip()[:240])
    # Codex exec 一次返回完整 item；切成小块可复用现有打字机渲染。
    step = max(24, len(text) // 40)
    for start in range(0, len(text), step):
        yield text[start:start + step]
        await asyncio.sleep(0)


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
