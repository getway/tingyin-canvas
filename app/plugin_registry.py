# -*- coding: utf-8 -*-
"""插件注册表文件：只读。

`channel_plugins`（状态机、启停、设置）与 `plugin_spec`（包规范）都要读它，而前者
依赖后者 —— 「读文件」这件小事下沉成叶子，两边都能直接 import。`channel_plugins`
仍然导出 `read_registry()`，老调用方一行不用改。写盘仍在 `channel_plugins`（带锁）。
"""
from __future__ import annotations

import json

from . import config, diag
from .plugin_base import BUILTIN_IDS, ID_RE, REGISTRY_VERSION


def path():
    return config.PLUGIN_REGISTRY_FILE


def read() -> dict:
    """注册表：读不出来 / 坏文件都当空（不让一个坏文件把服务挡在门外）。"""
    file = path()
    try:
        raw = json.loads(file.read_text(encoding="utf-8")) if file.is_file() else {}
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        diag.note("plugin_registry.read", exc)
        raw = {}
    rows = raw.get("plugins") if isinstance(raw, dict) else None
    plugin_rows = [row for row in rows
                   if isinstance(row, dict) and ID_RE.match(str(row.get("id") or ""))
                   ] if isinstance(rows, list) else []
    default_id = str(raw.get("default_id") or BUILTIN_IDS[0]) if isinstance(raw, dict) else BUILTIN_IDS[0]
    return {"version": REGISTRY_VERSION, "default_id": default_id, "plugins": plugin_rows}
