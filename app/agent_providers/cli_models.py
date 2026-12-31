# -*- coding: utf-8 -*-
"""本机命令行 agent 的模型清单：读它自己的 ``--help``，缓存到数据目录。

为什么不在代码里写一张清单
--------------------------
「有哪些模型」是 CLI 版本和账号套餐的事：CLI 升级、换账号、换一个同协议的命令行
agent，这张表就变。写进代码就是第二份真源 —— 新模型要等我们发版才能选，下架的还在列。

来源只用窄的
------------
1. ``--help`` 里 ``--model`` 那条写着 ``Currently supported: (a, b, c)``。这是**命令行
   真正接受的取值**，与本机装的那一版天然同步（2026-12-09 实测 v2.190.0 有 17 个）。
2. 包目录里的 ``product*.json`` 只用来把 id 换成好看的名字；读不到就原样显示 id。

**不读** ``~/.codebuddy/models.json``：那是用户自建的模型条目，里面带 apiKey。

成本
----
``--help`` 要启一次 node（实测约 2.1s），所以结果按「exe 路径 + mtime」缓存 12 小时：
升级或换装 CLI 会改 mtime，缓存自然失效。缓存只是省这 2 秒，读不出来就重新问一次，
永远不拿缓存当唯一真源。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Any

from .. import config, diag, procutil
from . import cli_agent, cli_registry

FALLBACK_LABEL = "CLI 默认模型"
HELP_TIMEOUT = 20.0
CACHE_TTL = 12 * 3600

# 「--model 那条说明里的括号清单」。帮助文本会按宽度折行，所以先切出 --model 附近一段，
# 找不到再退回全文搜一次（别的命令行 agent 可能把清单写在另一处）。
_LIST_RX = re.compile(r"Currently\s+supported:\s*\(([^)]*)\)", re.I | re.S)
# 显示名缓存（exe 路径 + mtime）。进程内一层，落盘那层只管 id 清单。
_NAME_MEMO: dict[tuple[str, float], dict[str, str]] = {}


def _cache_file() -> Path:
    return config.DATA_DIR / "cli-agent" / "models.json"


def parse_help(text: str) -> list[str]:
    """从帮助文本里取 ``--model`` 的可选值。纯函数，便于断言。"""
    body = str(text or "")
    at = body.find("--model <")
    seg = body[at:at + 1200] if at >= 0 else ""
    hit = _LIST_RX.search(seg) or _LIST_RX.search(body)
    if not hit:
        return []
    out: list[str] = []
    for item in hit.group(1).split(","):
        name = item.strip().strip("`'\"")
        if name and name not in out:
            out.append(name)
    return out


def _help_text(exe: str) -> str:
    """跑一次 ``--help``。失败一律回空串：拿不到清单不该让助手列表打不出来。"""
    argv = cli_agent._wrap(exe, ["--help"])           # noqa: SLF001 - 同一个包的壳处理
    try:
        done = procutil.run_hidden(argv, stdin=subprocess.DEVNULL,
                                   timeout=HELP_TIMEOUT, env=cli_agent._child_env())  # noqa: SLF001
    except (OSError, subprocess.SubprocessError) as exc:
        diag.note("agents.cli_models_help", exc)
        return ""
    return cli_agent._decode(done.stdout or b"") or cli_agent._decode(done.stderr or b"")  # noqa: SLF001


def _stamp(exe: str) -> dict[str, Any]:
    try:
        return {"exe": os.path.normcase(exe), "mtime": os.path.getmtime(exe),
                "at": int(time.time())}
    except OSError:
        return {"exe": os.path.normcase(exe), "mtime": 0, "at": int(time.time())}


def _cached(exe: str) -> list[str] | None:
    try:
        data = json.loads(_cache_file().read_text("utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    stamp = _stamp(exe)
    entry = (data.get("entries") or {}).get(stamp["exe"]) if isinstance(data.get("entries"), dict) else data
    if not isinstance(entry, dict):
        return None
    if entry.get("exe") != stamp["exe"] or float(entry.get("mtime") or 0) != stamp["mtime"]:
        return None
    age = stamp["at"] - int(entry.get("at") or 0)
    if age < 0 or age > CACHE_TTL:
        return None
    rows = [str(x) for x in (entry.get("models") or []) if str(x).strip()]
    return rows or None


def _store(exe: str, rows: list[str]) -> None:
    """落盘（tmp + os.replace）。按 exe 路径分条存，切不同 CLI 不会互相顶掉缓存。"""
    path = _cache_file()
    try:
        prev = json.loads(path.read_text("utf-8")) if path.is_file() else {}
    except (OSError, ValueError):
        prev = {}
    entries = dict(prev.get("entries") or {}) if isinstance(prev, dict) else {}
    stamp = _stamp(exe)
    entries[stamp["exe"]] = {**stamp, "models": rows}
    if len(entries) > 16:
        entries = dict(list(entries.items())[-16:])
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({"entries": entries}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    except OSError as exc:                            # noqa: BLE001 - 缓存失败不算错
        diag.note("agents.cli_models_cache", exc)


def models(agent: dict[str, Any] | None = None) -> list[str]:
    """这台机器上这条 CLI 声明的模型 id 清单；读不出来回 ``[]``（界面退回「默认」一项）。"""
    prof = cli_registry.profile_of(agent)
    if prof.get("help_models") is False or prof.get("protocol") != "claude_stream":
        return []
    try:
        exe = cli_agent.exe_path(agent or {})
    except Exception:                                 # noqa: BLE001 - 没装 CLI 就没有清单
        return []
    hit = _cached(exe)
    if hit:
        return hit
    rows = parse_help(_help_text(exe))
    if rows:
        _store(exe, rows)
    return rows


def _product_files(exe: str) -> list[Path]:
    """包目录里的产品元数据（只有 id / 显示名，没有凭据）。"""
    base = Path(exe).parent
    out: list[Path] = list(base.glob("product*.json"))
    out += list(base.glob("node_modules/*/product*.json"))
    out += list(base.glob("node_modules/*/*/product*.json"))
    return out[:8]


def _names(exe: str) -> dict[str, str]:
    """id → 显示名。纯装饰，读不到就让界面显示 id。

    进程内再存一层：``/api/agents`` 每次都要问一遍，而包里那份 json 有 30KB，
    每次重新解析纯属浪费（它只随 CLI 版本变，用 mtime 判）。
    """
    key = (os.path.normcase(exe), _stamp(exe)["mtime"])
    if key in _NAME_MEMO:
        return _NAME_MEMO[key]
    out: dict[str, str] = {}
    for path in _product_files(exe):
        try:
            data = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            continue
        for row in (data.get("models") or []) if isinstance(data, dict) else []:
            if not isinstance(row, dict):
                continue
            mid = str(row.get("id") or "").strip()
            name = str(row.get("name") or "").strip()
            if mid and name and mid not in out:
                out[mid] = name
    if len(_NAME_MEMO) > 8:                            # 换装几次也不会把内存吃穿
        _NAME_MEMO.clear()
    _NAME_MEMO[key] = out
    return out


def options(agent: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """助手面板的模型下拉。形状与 ``openai_http.model_options`` 一致（见那里的注释）。

    ``name`` 原样回发到 ``--model``，所以只能是 CLI 认的 id，不能是显示名。
    ``domains`` 留空：本接法还没有把图片/音频喂给 CLI，标成「能看图」就是骗人。
    """
    prof = cli_registry.profile_of(agent)
    try:
        exe = cli_agent.exe_path(agent or {})
    except Exception:                                 # noqa: BLE001
        return []
    ids = models(agent or {})
    if not ids:
        ids = list(prof.get("suggested_models") or ())
    if not ids:
        return []
    title = _names(exe)
    return [{"name": mid, "id": mid, "label": title.get(mid) or mid,
             "domains": [], "domains_label": [], "vision": False} for mid in ids]


def default_label(agent: dict[str, Any] | None = None) -> str:
    """「不选模型」时用的是哪个：设置里填过的那个，否则 CLI 自己的默认档。"""
    saved = [str(x) for x in ((agent or {}).get("models") or []) if str(x).strip()]
    return saved[0] if saved else FALLBACK_LABEL


__all__ = ["FALLBACK_LABEL", "default_label", "models", "options", "parse_help"]
