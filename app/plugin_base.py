# -*- coding: utf-8 -*-
"""插件世界的最底层：错误类型、命名正则、接口地址归一化。

只有标准库依赖。包规范（`plugin_spec`）、执行契约（`exec_contract`）、v2 规则
（`plugin_v2_rules`）都要这四样，而它们之间互相依赖 —— 把这四样下沉成叶子模块，
环就散了。`plugin_spec` 仍然导出同名符号，老调用方一行不用改。
"""
from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlsplit

ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
ENV_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}$")
# 内置执行端 id（注册表默认渠道的兜底也用它）与注册表 / 导出配置的格式版本。
BUILTIN_IDS = ("builtin.comfyui", "builtin.rest")
REGISTRY_VERSION = 1


class PluginError(RuntimeError):
    pass


def normalize_base(value: Any) -> str:
    """接口地址归一化：只留 http(s)，不许带账号密码，不许超长。"""
    raw = str(value or "").strip().rstrip("/")
    if raw and "://" not in raw:
        raw = "http://" + raw
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise PluginError("接口地址必须是 http(s) 地址")
    if "@" in (parts.netloc or ""):
        raise PluginError("地址里不要带账号密码，请用 Token 环境变量名")
    if len(raw) > 300:
        raise PluginError("接口地址过长")
    return raw
