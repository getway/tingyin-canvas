# -*- coding: utf-8 -*-
"""插件 v2 的纯规则：manifest 字段校验、包内文件约束、预览摘要。

从 `plugin_v2` 拆出来的那一半 —— 包规范（`plugin_spec`）装包时就要调这些规则，而
`plugin_v2` 的另一半（注册密钥、目录落点、appid 占用）反过来依赖 `plugin_spec`。
规则只读 `plugin_base`（错误类型与命名正则）和 `config`（运行时目录），所以两边都能
直接 import 它。`plugin_v2` 仍然导出同名符号，老调用方一行不用改。
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from . import config
from .plugin_base import ENV_RE, ID_RE, PluginError

MANIFEST_VERSIONS = (1, 2)
PERMISSIONS = frozenset({
    "data.read", "data.write", "config.read", "config.write",
    "gen.models.read", "gen.tasks.submit", "gen.tasks.read", "apps.import",
    "apps.list", "apps.revoke",
})
ENTRY_RE = re.compile(r"^ui/[a-z0-9][a-z0-9._-]{0,63}\.html$")
LAYOUT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
BACKEND_KEYS = ("script", "python", "backend", "entrypoint")
DEFAULT_LAYOUT = {"data": "data", "config": "user-config"}


# ---------------------------------------------------------------- manifest

def _permissions(rows: Any) -> list[str]:
    if not isinstance(rows, list) or len(rows) > 16:
        raise PluginError("permissions 必须是数组，且不超过 16 项")
    out: list[str] = []
    for row in rows:
        key = str(row or "").strip()
        if key not in PERMISSIONS:
            raise PluginError(f"permissions 不认识：{key[:40]}")
        if key not in out:
            out.append(key)
    return out


def _layout(raw: Any) -> dict:
    out = dict(DEFAULT_LAYOUT)
    if raw is None:
        return out
    if not isinstance(raw, dict):
        raise PluginError("paths 必须是对象")
    for key in ("data", "config"):
        if key not in raw:
            continue
        value = str(raw[key] or "").strip()
        if not LAYOUT_RE.match(value):
            raise PluginError("paths 只能写单层相对目录名（如 data / user-config），不能写绝对路径")
        out[key] = value
    return out


def validate(mf: dict, raw: dict) -> dict:
    """v1 补齐默认值；v2 Fail-loud 校验 appid / entry / permissions / registration。"""
    if mf["version"] != 2:
        mf.update({"appid": mf["id"], "entry": "", "permissions": [],
                   "registration": {}, "layout": dict(DEFAULT_LAYOUT), "v2": False})
        return mf
    appid = str(raw.get("appid") or "").strip()
    if not ID_RE.match(appid) or appid.startswith("builtin."):
        raise PluginError("v2 包的 appid 只能用小写字母/数字/._-，且 builtin.* 是保留前缀")
    ui = raw.get("ui") if isinstance(raw.get("ui"), dict) else {}
    entry = str(raw.get("entry") or ui.get("entry") or "").strip()
    if not ENTRY_RE.match(entry):
        raise PluginError("v2 包的 entry 必须是 ui/<名字>.html")
    reg = raw.get("registration") if isinstance(raw.get("registration"), dict) else {}
    for key in ("key", "secret", "token", "value"):
        if key in reg:
            raise PluginError("registration 里不许写密钥值，密钥由主程序生成")
    key_env = str(reg.get("key_env") or "")
    if key_env and not ENV_RE.match(key_env):
        raise PluginError("registration.key_env 只能是大写环境变量名")
    mf.update({"appid": appid, "entry": entry,
               "permissions": _permissions(raw.get("permissions") or []),
               "registration": {"key_env": key_env},
               "layout": _layout(raw.get("paths")), "v2": True})
    return mf


def check_entries(names: list[str], mf: dict) -> None:
    """v1 不许带前端文件；v2 的前端文件只能在 ui/ 下，入口页与默认配置必须存在。"""
    front = [n for n in names if n.lower().endswith((".html", ".js"))]
    if mf["version"] != 2:
        if front:
            raise PluginError("v1 插件包不允许前端脚本；请把 version 升到 2 并声明 entry")
        return
    for name in front:
        if not name.startswith("ui/"):
            raise PluginError(f"v2 包的前端文件只能放在 ui/ 下：{name[:60]}")
    if mf["entry"] not in names:
        raise PluginError(f"v2 包缺入口页 {mf['entry']}")
    if not any(n.startswith("config/") and n.endswith(".json") for n in names):
        raise PluginError("v2 包应在 config/ 下带至少一份默认配置 JSON")


# ---------------------------------------------------------------- 目录与摘要

def runtime_dir(appid: str) -> Path:
    """运行时数据放 DATA_DIR/plugin-data，与包目录分开：升级时换包不带走数据。"""
    return config.DATA_DIR / "plugin-data" / appid


def default_dirs(mf: dict) -> dict:
    if not mf.get("v2"):
        return {}
    base = runtime_dir(mf["appid"])
    layout = mf.get("layout") or DEFAULT_LAYOUT
    return {"data_dir": str(base / layout["data"]),
            "config_dir": str(base / layout["config"])}


def brief(mf: dict) -> dict:
    """预览摘要里的 v2 字段；不含任何密钥或用户填过的路径。"""
    vendor = mf.get("vendor_presets") or []
    return {"version": mf["version"], "appid": mf["appid"],
            "entry": mf.get("entry") or "", "permissions": mf.get("permissions") or [],
            "profile": mf.get("profile") or "",
            "vendor": str(vendor[0].get("id") or "") if vendor else "",
            "contracts": len(mf.get("contracts") or {}),
            "models": len(mf.get("vendor_models") or mf.get("models") or []),
            "apps": len(mf.get("vendor_apps") or []),
            "default_dirs": default_dirs(mf)}
