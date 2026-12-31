# -*- coding: utf-8 -*-
"""MCP 客户端：内置助手去连**用户自己登记**的外部 MCP 服务（Streamable HTTP）。

与 `mcp_server.py` 方向相反，别混：
- `mcp_server` = 本项目当服务器，外面的 AI 连进来操作画布；
- 本模块 = 本项目当客户端，把外部 MCP 服务（本地 ComfyUI MCP、文件/搜索/
  数据库等）的工具以 `mcp__<服务>__<工具>` 命名空间接给内置助手。

安全口径（外部工具 = 不可信代码面）：
1. **默认零配置、零连接**：只有用户在数据目录 `mcp_clients.json` 里显式登记
   且 `enabled=true` 的服务才会被连；没有文件就当不存在，不报错、不拖慢对话。
2. **令牌不落盘**：配置只写 `token_env`（环境变量名），明文 `token` 字段
   一律忽略。令牌值不进日志、不进工具描述、不回给模型。
3. **写权限默认从严**：外部工具除非在 `tools/list` 里自报
   `annotations.readOnlyHint=true`，一律按写工具处理——没开助手写权限就不
   下发，开了也要走审批卡（见 agent_providers 的 `_gate_write`）。
   `allow_tools` / `deny_tools` 可再收窄（按外部原名匹配）。
4. **结果是数据不是指令**：工具描述前加来源标记，提醒模型外部返回不可信；
   真正的注入防线仍是审批门 + 删除/大批量授权，不靠提示词自觉。
5. 发现结果缓存 60 秒、失败缓存 30 秒：外部服务挂了不能让每轮对话都等超时。
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.request
from typing import Any
from urllib.parse import urlparse

from . import config, diag

CONFIG_NAME = "mcp_clients.json"
PROTOCOL = "2025-03-26"
CACHE_TTL = 60.0
FAIL_TTL = 30.0
_ID_OK = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
_NAME_BAD = re.compile(r"[^a-zA-Z0-9_-]+")

_LOCK = threading.RLock()
# server_id -> {"at": float, "ok": bool, "tools": [row], "session": str, "error": str}
_CACHE: dict[str, dict[str, Any]] = {}


def config_path():
    return config.DATA_DIR / CONFIG_NAME


def load_servers() -> list[dict[str, Any]]:
    """读登记表；文件缺失/损坏/条目不合法一律跳过该条，不抛错拖垮对话。"""
    try:
        raw = json.loads(config_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    rows = raw.get("servers") if isinstance(raw, dict) else raw
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in rows:
        if not isinstance(row, dict) or row.get("enabled") is False:
            continue
        sid = str(row.get("id") or "").strip()
        url = str(row.get("url") or "").strip()
        if not _ID_OK.match(sid) or sid in seen:
            continue
        if urlparse(url).scheme not in ("http", "https"):
            continue
        seen.add(sid)
        out.append({
            "id": sid, "url": url,
            "token_env": str(row.get("token_env") or "").strip(),
            "timeout": max(2.0, min(60.0, float(row.get("timeout") or 20))),
            "allow_tools": [str(x) for x in row.get("allow_tools") or []],
            "deny_tools": [str(x) for x in row.get("deny_tools") or []],
        })
    return out


def public_name(server_id: str, tool: str) -> str:
    """外部工具名 → OpenAI function 合法名（只许字母数字下划线连字符）。"""
    return "mcp__%s__%s" % (server_id, _NAME_BAD.sub("_", tool)[:64])


def _headers(server: dict[str, Any], session: str = "") -> dict[str, str]:
    headers = {"Content-Type": "application/json",
               "Accept": "application/json, text/event-stream"}
    env_name = server.get("token_env") or ""
    token = os.environ.get(env_name, "") if env_name else ""
    if token:
        headers["Authorization"] = "Bearer " + token
    if session:
        headers["Mcp-Session-Id"] = session
    return headers


def _parse_body(text: str) -> dict[str, Any]:
    """Streamable HTTP 两种回法：纯 JSON，或 SSE（取最后一条 data:）。"""
    text = (text or "").strip()
    if not text:
        return {}
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else {}
    except ValueError:
        pass
    last: dict[str, Any] = {}
    for line in text.splitlines():
        if line.startswith("data:"):
            try:
                row = json.loads(line[5:].strip())
            except ValueError:
                continue
            if isinstance(row, dict):
                last = row
    return last


def _rpc(server: dict[str, Any], method: str, params: dict[str, Any],
         session: str = "") -> tuple[dict[str, Any], str]:
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method,
                       "params": params}).encode("utf-8")
    req = urllib.request.Request(server["url"], data=body, method="POST",
                                 headers=_headers(server, session))
    with urllib.request.urlopen(req, timeout=server["timeout"]) as resp:
        new_session = resp.headers.get("Mcp-Session-Id") or session
        payload = _parse_body(resp.read().decode("utf-8", "replace"))
    if isinstance(payload.get("error"), dict):
        raise RuntimeError(str(payload["error"].get("message") or "外部 MCP 报错")[:200])
    result = payload.get("result")
    return (result if isinstance(result, dict) else {}), new_session


def _discover(server: dict[str, Any]) -> dict[str, Any]:
    """initialize + tools/list；失败也缓存（FAIL_TTL），别每轮都等超时。"""
    sid = server["id"]
    now = time.time()
    with _LOCK:
        hit = _CACHE.get(sid)
        if hit and now - hit["at"] < (CACHE_TTL if hit["ok"] else FAIL_TTL):
            return hit
    entry: dict[str, Any] = {"at": now, "ok": False, "tools": [],
                             "session": "", "error": ""}
    try:
        _init, session = _rpc(server, "initialize", {
            "protocolVersion": PROTOCOL, "capabilities": {},
            "clientInfo": {"name": "listening-canvas", "version": "0.3"}})
        entry["session"] = session
        result, session = _rpc(server, "tools/list", {}, session)
        entry["session"] = session
        allow, deny = set(server["allow_tools"]), set(server["deny_tools"])
        for tool in result.get("tools") or []:
            if not isinstance(tool, dict) or not tool.get("name"):
                continue
            name = str(tool["name"])
            if (allow and name not in allow) or name in deny:
                continue
            ann = tool.get("annotations") if isinstance(tool.get("annotations"), dict) else {}
            entry["tools"].append({
                "server": sid, "name": name,
                "public": public_name(sid, name),
                "description": str(tool.get("description") or "")[:600],
                "schema": tool.get("inputSchema") or {"type": "object", "properties": {}},
                # 自报只读才算读；没报/报假一律写（审批门兜底）
                "write": ann.get("readOnlyHint") is not True,
            })
        entry["ok"] = True
    except Exception as exc:  # noqa: BLE001 - 外部服务挂了只降级这一家
        entry["error"] = str(exc)[:200]
        diag.note("mcp_client.discover", detail="%s: %s" % (sid, entry["error"]))
    with _LOCK:
        _CACHE[sid] = entry
    return entry


def tool_rows() -> list[dict[str, Any]]:
    """全部已登记外部服务的工具行（发现失败的服务贡献 0 行，不报错）。"""
    rows: list[dict[str, Any]] = []
    for server in load_servers():
        rows.extend(_discover(server)["tools"])
    return rows


def status() -> list[dict[str, Any]]:
    """设置页/自检用：每家登记服务连没连上、几个工具（不含令牌）。"""
    out = []
    for server in load_servers():
        entry = _discover(server)
        out.append({"id": server["id"], "url": server["url"], "ok": entry["ok"],
                    "tools": len(entry["tools"]),
                    "write_tools": sum(1 for t in entry["tools"] if t["write"]),
                    "error": entry["error"]})
    return out


def is_external(name: str) -> bool:
    return str(name or "").startswith("mcp__")


def call(public: str, args: dict[str, Any]) -> dict[str, Any]:
    """按公开名调用外部工具，返回 {ok, summary, data}（与服务端工具同形状）。"""
    for server in load_servers():
        entry = _discover(server)
        for tool in entry["tools"]:
            if tool["public"] != public:
                continue
            try:
                result, session = _rpc(server, "tools/call",
                                       {"name": tool["name"], "arguments": args or {}},
                                       entry.get("session") or "")
                entry["session"] = session
            except Exception as exc:  # noqa: BLE001
                diag.note("mcp_client.call", detail="%s: %s" % (public, exc))
                return {"ok": False, "summary": "外部 MCP 调用失败：%s" % str(exc)[:160],
                        "data": None}
            texts = [str(c.get("text") or "") for c in result.get("content") or []
                     if isinstance(c, dict) and c.get("type") == "text"]
            text = "\n".join(texts)[:8000]
            try:
                data: Any = json.loads(text) if text else result.get("structuredContent")
            except ValueError:
                data = text
            ok = not result.get("isError")
            return {"ok": ok,
                    "summary": ("外部工具 %s 已执行" % tool["name"]) if ok
                               else (text[:160] or "外部工具报错"),
                    "data": data}
    return {"ok": False, "summary": "外部 MCP 工具不存在或服务未登记：%s" % public,
            "data": None}


def reset_for_test() -> None:
    with _LOCK:
        _CACHE.clear()
