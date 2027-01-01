# -*- coding: utf-8 -*-
"""多协议本机 CLI 执行适配器：Codex / Gemini / Qwen / OpenCode / 自定义 CLI。

与 ``cli_agent`` 的分工：
- ``cli_agent`` 保留 ``claude_stream``（CodeBuddy / WorkBuddy / Claude Code 的常驻与一次性通道）
  及进程包装工具（``_wrap`` / ``_child_env``）；
- 本模块承载其余四类协议，全走 stdin 传提示词（避开 Windows 8191 字符与 .cmd 换行截断），
  统一产出正文增量并带 ``agent-tool`` 围栏规则，让任意 CLI 都能直接操作画布。
"""
from __future__ import annotations

import asyncio
import json
import shlex
import tempfile
import time
from pathlib import Path
from typing import Any, AsyncIterator, Callable

from .. import config, diag
from .cli_output import _clean, _decode, failure_message, parse_output
from .cli_prompt import prompt_text, system_prompt
from .openai_http import ProviderError

CLI_TIMEOUT = 240.0
WrapFn = Callable[[str, list[str]], list[str]]
EnvFn = Callable[[], dict[str, str]]


def combined_prompt(agent: dict[str, Any], message: str,
                    history: list[dict[str, Any]] | None = None,
                    context: str = "") -> str:
    """把系统提示（含画布上下文 + agent-tool 围栏规则）与历史/本轮话拼成一段文本。"""
    return system_prompt(agent, context) + "\n\n" + prompt_text(message, history)


async def emit_chunks(answer: str) -> AsyncIterator[str]:
    step = max(24, len(answer) // 40)
    for start in range(0, len(answer), step):
        yield answer[start:start + step]
        await asyncio.sleep(0)


def _clean_cwd(agent: dict[str, Any]) -> tuple[Path, tempfile.TemporaryDirectory | None]:
    raw = str(agent.get("base_url") or "").strip()
    if raw:
        path = Path(raw).expanduser()
        try:
            path = path.resolve()
        except OSError as exc:
            raise ProviderError("CLI 工作目录不合法") from exc
        if not path.is_dir():
            raise ProviderError(f"CLI 工作目录不存在：{path}")
        return path, None
    # 留空时用隔离空目录：避免 Codex 扫仓库根 300KB AGENTS.md 或被仓库文件干扰
    tmp = tempfile.TemporaryDirectory(prefix="tingyin-cli-cwd-")
    return Path(tmp.name), tmp


def _text(value: Any) -> str:
    if isinstance(value, list):
        return "\n".join(str(item or "") for item in value).strip()
    return str(value or "").strip()


def codex_argv(exe: str, agent: dict[str, Any], model: str, cwd: Path,
               wrap: WrapFn) -> list[str]:
    caps = agent.get("capabilities") or {}
    sandbox = "workspace-write" if caps.get("write") else "read-only"
    args = [
        "exec", "--json", "--ephemeral", "--skip-git-repo-check",
        "--sandbox", sandbox, "--color", "never",
        "-c", "mcp_servers={}",
        "-C", str(cwd),
    ]
    wanted = str(model or "").strip()
    if wanted:
        args.extend(["-m", wanted])
    args.append("-")
    return wrap(exe, args)


async def stream_codex(exe: str, agent: dict[str, Any], message: str,
                       history: list[dict[str, Any]] | None, model: str, context: str,
                       wrap: WrapFn, env_fn: EnvFn) -> AsyncIterator[str]:
    """OpenAI Codex CLI（``codex exec --json -``，stdin 传提示词，首条 turn.completed 即收尾）。"""
    cwd, tmp = _clean_cwd(agent)
    try:
        argv = codex_argv(exe, agent, model, cwd, wrap)
        try:
            proc = await asyncio.create_subprocess_exec(
                *argv, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env=env_fn())
        except OSError as exc:
            raise ProviderError(f"无法启动 Codex CLI：{exc}") from None
        body = combined_prompt(agent, message, history, context)
        if proc.stdin:
            proc.stdin.write(body.encode("utf-8"))
            await proc.stdin.drain()
            proc.stdin.close()
        text, errors = await _read_codex_events(proc)
        if not text.strip() and errors:
            raise ProviderError(failure_message("", "；".join(errors[:3]),
                                                cli_name="codex", login_cmd="codex login"))
        if not text.strip():
            err = _clean(_decode(await proc.stderr.read() if proc.stderr else b""))
            raise ProviderError(failure_message("", err, cli_name="codex", login_cmd="codex login"))
        async for chunk in emit_chunks(text):
            yield chunk
    finally:
        if tmp is not None:
            tmp.cleanup()


async def _read_codex_events(proc: asyncio.subprocess.Process) -> tuple[str, list[str]]:
    text = ""
    errors: list[str] = []
    deadline = time.monotonic() + CLI_TIMEOUT
    try:
        while proc.stdout is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                proc.kill()
                await proc.wait()
                raise ProviderError("Codex 执行超时（%d 秒）" % int(CLI_TIMEOUT))
            line = await asyncio.wait_for(proc.stdout.readline(), timeout=remaining)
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
            etype = event.get("type")
            if etype == "item.completed" and item.get("type") == "agent_message":
                text = _text(item.get("text"))
            elif etype == "item.completed" and item.get("type") == "error":
                detail = _text(item.get("message"))
                if detail:
                    errors.append(detail)
            elif etype in ("error", "turn.failed"):
                err_obj = event.get("error")
                detail = _text(err_obj.get("message") if isinstance(err_obj, dict)
                               else (event.get("message") or err_obj))
                if detail:
                    errors.append(detail)
            if etype in ("turn.completed", "turn.failed"):
                proc.kill()
                await proc.wait()
                break
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise ProviderError("Codex 执行超时（%d 秒）" % int(CLI_TIMEOUT)) from None
    return text, errors


def gemini_argv(exe: str, model: str, wrap: WrapFn) -> list[str]:
    args = ["-p", "", "--output-format", "json"]
    wanted = str(model or "").strip()
    if wanted:
        args.extend(["-m", wanted])
    return wrap(exe, args)


def _parse_gemini_json(out_text: str) -> tuple[str, str]:
    """返回 ``(answer, error)``；兼容单 JSON、JSONL 与纯文本。"""
    cleaned = _clean(out_text)
    if not cleaned:
        return "", ""
    try:
        obj = json.loads(cleaned)
    except ValueError:
        obj = None
    if isinstance(obj, dict):
        err = obj.get("error")
        if isinstance(err, dict):
            return "", str(err.get("message") or err)
        if isinstance(err, str) and err.strip():
            return "", err.strip()
        resp = obj.get("response") or obj.get("result") or obj.get("text")
        if isinstance(resp, str) and resp.strip():
            return resp.strip(), ""
    return parse_output(cleaned), ""


async def stream_gemini(exe: str, agent: dict[str, Any], message: str,
                        history: list[dict[str, Any]] | None, model: str, context: str,
                        wrap: WrapFn, env_fn: EnvFn,
                        cli_name: str = "gemini") -> AsyncIterator[str]:
    """Gemini CLI / Qwen Code（``-p "" --output-format json`` + stdin）。"""
    argv = gemini_argv(exe, model, wrap)
    body = combined_prompt(agent, message, history, context)
    out_text, err_text = await _run_oneshot(argv, body, env_fn(), cli_name)
    answer, jerr = _parse_gemini_json(out_text)
    if jerr and not answer:
        raise ProviderError(failure_message("", jerr, cli_name=cli_name, login_cmd=cli_name))
    if not answer.strip():
        diag.note("agents.cli_gemini_output", detail=json.dumps(
            {"cli": cli_name, "stderr": err_text[:400], "stdout": _clean(out_text)[:400]},
            ensure_ascii=False))
        raise ProviderError(failure_message(out_text, err_text,
                                            cli_name=cli_name, login_cmd=cli_name))
    async for chunk in emit_chunks(answer):
        yield chunk


def opencode_argv(exe: str, model: str, wrap: WrapFn) -> list[str]:
    args = ["run", "--format", "json"]
    wanted = str(model or "").strip()
    if wanted:
        args.extend(["-m", wanted])
    return wrap(exe, args)


def _parse_opencode_jsonl(out_text: str) -> tuple[str, str]:
    pieces: list[str] = []
    errors: list[str] = []
    for raw in _clean(out_text).splitlines():
        line = raw.strip()
        if not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict):
            continue
        if ev.get("type") == "error" or ev.get("error"):
            err = ev.get("error")
            errors.append(str(err.get("message") if isinstance(err, dict) else (err or ev.get("message") or "")))
            continue
        part = ev.get("part") if isinstance(ev.get("part"), dict) else {}
        txt = part.get("text") or ev.get("text") or ev.get("content") or ev.get("result")
        if isinstance(txt, str) and txt:
            pieces.append(txt)
    if pieces:
        return "".join(pieces).strip(), ""
    if errors:
        return "", "；".join(e for e in errors if e)[:300]
    return parse_output(out_text), ""


async def stream_opencode(exe: str, agent: dict[str, Any], message: str,
                          history: list[dict[str, Any]] | None, model: str, context: str,
                          wrap: WrapFn, env_fn: EnvFn) -> AsyncIterator[str]:
    """OpenCode CLI（``opencode run --format json`` + stdin）。"""
    argv = opencode_argv(exe, model, wrap)
    body = combined_prompt(agent, message, history, context)
    out_text, err_text = await _run_oneshot(argv, body, env_fn(), "opencode")
    answer, jerr = _parse_opencode_jsonl(out_text)
    if jerr and not answer:
        raise ProviderError(failure_message("", jerr, cli_name="opencode", login_cmd="opencode auth login"))
    if not answer.strip():
        raise ProviderError(failure_message(out_text, err_text,
                                            cli_name="opencode", login_cmd="opencode auth login"))
    async for chunk in emit_chunks(answer):
        yield chunk


def custom_argv(exe: str, agent: dict[str, Any], body: str, model: str,
                wrap: WrapFn) -> tuple[list[str], bool]:
    """解析自定义 CLI 参数模板；返回 ``(argv, use_stdin)``。"""
    tmpl = str(agent.get("cli_args") or "").strip()
    tokens = shlex.split(tmpl) if tmpl else []
    wanted = str(model or "").strip()
    out: list[str] = []
    used_prompt = False
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "{model}":
            if wanted:
                out.append(wanted)
            elif out and out[-1] in ("-m", "--model"):
                out.pop()
            i += 1
            continue
        if "{model}" in tok:
            if wanted:
                out.append(tok.replace("{model}", wanted))
            i += 1
            continue
        if "{prompt}" in tok:
            used_prompt = True
            out.append(tok.replace("{prompt}", body))
            i += 1
            continue
        out.append(tok)
        i += 1
    return wrap(exe, out), not used_prompt


async def stream_custom(exe: str, agent: dict[str, Any], message: str,
                        history: list[dict[str, Any]] | None, model: str, context: str,
                        wrap: WrapFn, env_fn: EnvFn) -> AsyncIterator[str]:
    """任意自定义 CLI：支持 ``{prompt}`` / ``{model}`` 模板，默认 stdin → stdout。"""
    body = combined_prompt(agent, message, history, context)
    argv, use_stdin = custom_argv(exe, agent, body, model, wrap)
    out_text, err_text = await _run_oneshot(argv, body if use_stdin else None, env_fn(),
                                            str(agent.get("name") or "自定义 CLI"))
    answer = parse_output(out_text)
    if not answer.strip():
        raise ProviderError(failure_message(out_text, err_text,
                                            cli_name=str(agent.get("exec") or "CLI")))
    async for chunk in emit_chunks(answer):
        yield chunk


async def _run_oneshot(argv: list[str], stdin_text: str | None,
                       env: dict[str, str], label: str) -> tuple[str, str]:
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdin=(asyncio.subprocess.PIPE if stdin_text is not None else asyncio.subprocess.DEVNULL),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env=env)
    except OSError as exc:
        raise ProviderError(f"无法启动 {label}：{exc}") from None
    try:
        raw_in = stdin_text.encode("utf-8") if stdin_text is not None else None
        out, err = await asyncio.wait_for(proc.communicate(raw_in), timeout=CLI_TIMEOUT)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise ProviderError("%s 执行超时（%d 秒）" % (label, int(CLI_TIMEOUT))) from None
    return _decode(out), _clean(_decode(err))


__all__ = ["codex_argv", "combined_prompt", "custom_argv", "emit_chunks", "gemini_argv",
           "opencode_argv", "stream_codex", "stream_custom", "stream_gemini", "stream_opencode"]
