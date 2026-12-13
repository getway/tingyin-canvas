# -*- coding: utf-8 -*-
"""地址判定：这条 URL 是不是指向本机。

只有标准库依赖。`channels`（渠道注册表）与 `workflow_models`（模型名映射）都要它，
而后者不能 import 前者（会成环）—— 放成叶子，两边都能直接 import。
`channels` 仍然导出 `is_local_url`，老调用方一行不用改。
"""
from __future__ import annotations

from urllib.parse import urlsplit


def is_local_url(url: str) -> bool:
    """URL 是否指向本机（回环地址）。"""
    raw = str(url or "").strip()
    if not raw:
        return False
    try:
        host = (urlsplit(raw if "//" in raw else f"//{raw}").hostname or "")
    except ValueError:
        return False
    host = host.strip("[]").lower()
    return host in ("localhost", "::1", "0.0.0.0") or host.startswith("127.")
