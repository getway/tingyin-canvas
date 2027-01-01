# -*- coding: utf-8 -*-
"""本机命令行 AI 助手注册表：统一发现、校验与描述各种 CLI 工具。

为什么单独成表
--------------
不同 CLI 的安装目录、可执行文件名、登录命令、安装方式与非交互协议各不相同：
- ``claude_stream``：CodeBuddy / WorkBuddy / Claude Code（``-p --output-format text|stream-json``）
- ``codex_exec``：OpenAI Codex CLI（``exec --json --ephemeral --sandbox read-only -``）
- ``gemini_headless``：Gemini CLI / Qwen Code（``-p "" --output-format json`` + stdin）
- ``opencode_run``：OpenCode CLI（``run --format json``）
- ``custom_stdin``：任意其它 CLI（支持 ``{prompt}`` / ``{model}`` 模板，或默认 stdin → stdout）

表里只放命令元数据，不含密钥、不启子进程；检测时顺手校验 Windows npm ``.cmd`` 壳
指向的 JS/EXE 是否真存在，避免「有残留 .cmd 却缺包文件」被误判成已安装。
"""
from __future__ import annotations

import os
import re
import shutil
from typing import Any

from .. import sysenv

ENV_DIRS = "TINGYIN_CLI_AGENT_DIRS"

CLI_PROFILES: tuple[dict[str, Any], ...] = (
    {
        "id": "codebuddy",
        "label": "CodeBuddy CLI",
        "abbr": "CB",
        "protocol": "claude_stream",
        "commands": ("codebuddy", "cbc"),
        "install": "npm install -g @tencent-ai/codebuddy-code",
        "login": "codebuddy",
        "login_note": "终端打开后输入 /login 完成登录，回到这里点「测试连接」。",
        "desc": "腾讯 CodeBuddy 命令行，支持常驻会话与多模型切换。",
        "docs": "https://copilot.tencent.com/cli",
        "supports_warm": True,
        "stdin_prompt": False,
        "help_models": True,
        "suggested_models": (),
    },
    {
        "id": "workbuddy",
        "label": "WorkBuddy CLI",
        "abbr": "WB",
        "protocol": "claude_stream",
        "commands": ("workbuddy", "codebuddy"),
        "workbuddy_bundled": True,
        "install": "npm install -g @tencent-ai/codebuddy-code",
        "login": "codebuddy",
        "login_note": "优先自动复用 WorkBuddy 客户端自带的 CLI 与登录态；未登录时在终端输入 /login。",
        "desc": "自动发现 WorkBuddy 内置命令行，免单独装 Node/CLI。",
        "docs": "https://copilot.tencent.com",
        "supports_warm": True,
        "stdin_prompt": False,
        "help_models": True,
        "suggested_models": (),
    },
    {
        "id": "claude",
        "label": "Claude Code",
        "abbr": "CC",
        "protocol": "claude_stream",
        "commands": ("claude",),
        "install": "npm install -g @anthropic-ai/claude-code",
        "login": "claude",
        "login_note": "终端打开后按提示完成登录（或 /login），支持 Claude 订阅额度。",
        "desc": "Anthropic 官方 Claude Code CLI，免填 API Key。",
        "docs": "https://docs.anthropic.com/en/docs/claude-code",
        "supports_warm": True,
        "stdin_prompt": True,
        "help_models": False,
        "suggested_models": ("sonnet", "opus", "haiku"),
    },
    {
        "id": "codex",
        "label": "OpenAI Codex",
        "abbr": "CX",
        "protocol": "codex_exec",
        "commands": ("codex",),
        "install": "npm install -g @openai/codex",
        "login": "codex login",
        "login_note": "终端打开后完成 ChatGPT 账号登录，直接走订阅额度。",
        "desc": "OpenAI 官方 Codex CLI，支持 ChatGPT 账号直连。",
        "docs": "https://github.com/openai/codex",
        "supports_warm": False,
        "stdin_prompt": True,
        "suggested_models": ("gpt-5.3-codex", "gpt-5.2-codex", "o4-mini"),
    },
    {
        "id": "gemini",
        "label": "Gemini CLI",
        "abbr": "GM",
        "protocol": "gemini_headless",
        "commands": ("gemini",),
        "install": "npm install -g @google/gemini-cli",
        "login": "gemini",
        "login_note": "终端打开后完成 Google 账号登录（或配置 GEMINI_API_KEY）。",
        "desc": "Google 官方 Gemini CLI，支持免费个人 Google 账号额度。",
        "docs": "https://github.com/google-gemini/gemini-cli",
        "supports_warm": False,
        "stdin_prompt": True,
        "suggested_models": ("gemini-2.5-pro", "gemini-2.5-flash"),
    },
    {
        "id": "opencode",
        "label": "OpenCode CLI",
        "abbr": "OC",
        "protocol": "opencode_run",
        "commands": ("opencode",),
        "install": "npm install -g opencode-ai",
        "login": "opencode auth login",
        "login_note": "终端打开后选择服务商完成授权登录。",
        "desc": "开源多模型命令行 agent，支持接入多家订阅与本地模型。",
        "docs": "https://opencode.ai/docs/cli",
        "supports_warm": False,
        "stdin_prompt": True,
        "suggested_models": (),
    },
    {
        "id": "qwen",
        "label": "Qwen Code",
        "abbr": "QW",
        "protocol": "gemini_headless",
        "commands": ("qwen",),
        "install": "npm install -g @qwen-code/qwen-code",
        "login": "qwen",
        "login_note": "终端打开后按提示完成通义账号扫码或 Key 登录。",
        "desc": "通义千问开源命令行 agent，兼容无头 JSON 模式。",
        "docs": "https://github.com/QwenLM/qwen-code",
        "supports_warm": False,
        "stdin_prompt": True,
        "suggested_models": (),
    },
    {
        "id": "custom",
        "label": "自定义 CLI",
        "abbr": "自",
        "protocol": "custom_stdin",
        "commands": (),
        "install": "",
        "login": "",
        "login_note": "填任意本机命令或路径；留空参数则通过 stdin 传提示词，或写 {prompt} / {model} 模板。",
        "desc": "任意命令行 AI 工具（如 kimi / aider / ollama / 自研脚本）。",
        "docs": "",
        "supports_warm": False,
        "stdin_prompt": True,
        "suggested_models": (),
    },
)

_BY_ID: dict[str, dict[str, Any]] = {row["id"]: row for row in CLI_PROFILES}
_VER_RE = re.compile(r"\d+")


def get_profile(cli_id: str) -> dict[str, Any] | None:
    return _BY_ID.get(str(cli_id or "").strip().lower())


def profile_of(agent: dict[str, Any] | None) -> dict[str, Any]:
    """根据助手配置确定它用哪套 CLI 协议（兼容老配置无 cli_id 的情况）。"""
    row = agent or {}
    cid = str(row.get("cli_id") or "").strip().lower()
    if cid in _BY_ID:
        return _BY_ID[cid]
    if str(row.get("type") or "").strip().lower() in ("codex-cli", "codex_cli"):
        return _BY_ID["codex"]
    raw_exec = str(row.get("exec") or "").strip().lower()
    if raw_exec:
        if ".workbuddy" in raw_exec:
            return _BY_ID["workbuddy"]
        base = os.path.splitext(os.path.basename(raw_exec))[0]
        for prof in CLI_PROFILES:
            if base in prof["commands"]:
                return prof
        return _BY_ID["custom"]
    return _BY_ID["codebuddy"]


def bin_dirs() -> list[str]:
    """不靠 PATH 也要找得到：``TINGYIN_CLI_AGENT_DIRS`` + npm / 用户常见 bin 目录。"""
    dirs = [str(p) for p in sysenv.split_paths(os.environ.get(ENV_DIRS))]
    home = os.path.expanduser("~")
    appdata = os.environ.get("APPDATA") or ""
    local = os.environ.get("LOCALAPPDATA") or ""
    common = [
        os.path.join(appdata, "npm") if appdata else "",
        os.path.join(local, "Programs", "nodejs") if local else "",
        os.path.join(home, "AppData", "Roaming", "npm"),
        os.path.join(home, ".opencode", "bin"),
        os.path.join(home, ".npm-global", "bin"),
        os.path.join(home, ".local", "bin"),
        "/usr/local/bin",
        "/opt/homebrew/bin",
    ]
    for item in common:
        if item and item not in dirs:
            dirs.append(item)
    return dirs


def _ver_sort_key(name: str) -> tuple[int, ...]:
    nums = _VER_RE.findall(str(name or ""))
    return tuple(int(x) for x in nums) if nums else (0,)


def workbuddy_dirs() -> list[str]:
    """WorkBuddy 客户端自带的内置 CLI 目录（新版本排最前）。"""
    root = os.path.join(os.path.expanduser("~"), ".workbuddy", "binaries", "node", "versions")
    if not os.path.isdir(root):
        return []
    try:
        names = [d for d in os.listdir(root) if os.path.isdir(os.path.join(root, d))]
    except OSError:
        return []
    names.sort(key=_ver_sort_key, reverse=True)
    return [os.path.join(root, d) for d in names]


def _shim_broken(exe: str) -> str:
    """检查 Windows npm ``.cmd`` 壳指向的 node_modules 目标是否存在。"""
    if os.name != "nt" or not exe.lower().endswith((".cmd", ".bat")):
        return ""
    try:
        with open(exe, "r", encoding="utf-8", errors="ignore") as fp:
            raw = fp.read()
    except OSError:
        return ""
    base = os.path.dirname(exe)
    targets = [q for q in re.findall(r'"([^"]+)"', raw) if "node_modules" in q.lower()]
    if not targets:
        return ""
    for quoted in targets:
        rel = re.sub(r"%dp0%[\\/]*", "", quoted, flags=re.I)
        if os.path.isfile(os.path.normpath(os.path.join(base, rel))):
            return ""
    return "检测到残留命令脚本但缺少包文件，请点击「打开终端安装」重装"


def _candidate_names(cmds: tuple[str, ...]) -> list[str]:
    out: list[str] = []
    for cmd in cmds:
        if os.name == "nt":
            # Windows 上 npm 会在 .cmd 旁放一个无后缀的 POSIX sh 壳；
            # 不能把它当可执行文件（CreateProcess 会 WinError 193），只认 .cmd/.exe/.bat。
            out.extend([f"{cmd}.cmd", f"{cmd}.exe", f"{cmd}.bat"])
        else:
            out.append(cmd)
    return out


def _search_exe(cmds: tuple[str, ...], extra_dirs: list[str]) -> tuple[str, str]:
    """返回 ``(可用路径, 损坏壳路径)``；优先返回可用路径。"""
    broken_path = ""
    names = _candidate_names(cmds)
    for folder in extra_dirs:
        for name in names:
            cand = os.path.join(folder, name)
            if not os.path.isfile(cand):
                continue
            norm = os.path.normpath(cand)
            if not _shim_broken(norm):
                return norm, ""
            broken_path = broken_path or norm
    for name in names:
        hit = shutil.which(name)
        if not hit:
            continue
        norm = os.path.normpath(hit)
        if not _shim_broken(norm):
            return norm, ""
        broken_path = broken_path or norm
    for folder in bin_dirs():
        for name in names:
            cand = os.path.join(folder, name)
            if not os.path.isfile(cand):
                continue
            norm = os.path.normpath(cand)
            if not _shim_broken(norm):
                return norm, ""
            broken_path = broken_path or norm
    return "", broken_path


def resolve_exe(cli_id: str, explicit_exec: str = "") -> dict[str, Any]:
    """检测一条 CLI 的安装状态：``{found, broken, path, reason, hint}``。"""
    prof = get_profile(cli_id) or _BY_ID["codebuddy"]
    raw = str(explicit_exec or "").strip()
    if raw:
        if os.path.isabs(raw) or os.sep in raw or "/" in raw:
            if not os.path.isfile(raw):
                return {"found": False, "broken": False, "path": "",
                        "reason": f"配置里的命令行路径不存在：{raw}", "hint": prof["install"]}
            norm = os.path.normpath(raw)
            err = _shim_broken(norm)
            return {"found": not err, "broken": bool(err), "path": norm,
                    "reason": err, "hint": prof["install"]}
        ok, bad = _search_exe((raw,), [])
        if ok:
            return {"found": True, "broken": False, "path": ok, "reason": "", "hint": ""}
        if bad:
            return {"found": False, "broken": True, "path": bad,
                    "reason": _shim_broken(bad), "hint": prof["install"]}
        return {"found": False, "broken": False, "path": "",
                "reason": f"找不到命令：{raw}", "hint": prof["install"]}
    if prof["id"] == "custom":
        return {"found": False, "broken": False, "path": "",
                "reason": "填写任意本机命令名或完整路径即可使用", "hint": ""}
    extra = workbuddy_dirs() if prof.get("workbuddy_bundled") else []
    ok, bad = _search_exe(tuple(prof["commands"]), extra)
    if ok:
        return {"found": True, "broken": False, "path": ok, "reason": "", "hint": ""}
    if bad:
        return {"found": False, "broken": True, "path": bad,
                "reason": _shim_broken(bad), "hint": prof["install"]}
    return {"found": False, "broken": False, "path": "",
            "reason": "", "hint": prof["install"]}


def catalog_with_status() -> list[dict[str, Any]]:
    """给前端渲染 CLI 选择网格的完整清单：已检测到排前面，自定义排末尾。"""
    rows: list[dict[str, Any]] = []
    for idx, prof in enumerate(CLI_PROFILES):
        st = resolve_exe(prof["id"])
        rows.append({
            "id": prof["id"],
            "label": prof["label"],
            "abbr": prof["abbr"],
            "protocol": prof["protocol"],
            "desc": prof["desc"],
            "install": prof["install"],
            "login": prof["login"],
            "login_note": prof["login_note"],
            "docs": prof["docs"],
            "suggested_models": list(prof.get("suggested_models") or ()),
            "status": st,
            "_order": idx,
        })
    rows.sort(key=lambda r: (
        2 if r["id"] == "custom" else (0 if r["status"]["found"] else 1),
        r["_order"],
    ))
    for r in rows:
        r.pop("_order", None)
    return rows


__all__ = ["CLI_PROFILES", "bin_dirs", "catalog_with_status", "get_profile",
           "profile_of", "resolve_exe", "workbuddy_dirs"]
