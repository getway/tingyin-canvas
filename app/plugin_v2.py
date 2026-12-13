# -*- coding: utf-8 -*-
"""插件 v2 的纯逻辑层：manifest 校验、导入路径选项、appid 与注册密钥。

分工：`plugin_spec.py` 管 zip 与 manifest 的通用校验，本模块只管 v2 独有的
字段与规则；注册表落盘在 `channel_plugins.commit()`，HTTP 参数在
`routes_plugins.py`。这里不碰 HTTP、不碰注册表写锁。

P0 只做「导入 → 注册」这一段：sandbox 宿主页、postMessage 桥与权限代理是 P1。
见 AGENTS 11.1。注册密钥明文只写运行目录下的 `plugin.env`（不入库、不回显），
注册表里只有环境变量名与 SHA-256。
"""
from __future__ import annotations

import hashlib
import os
import re
import secrets
import sys
import uuid
from pathlib import Path

from . import channel_plugins, config, plugin_spec, sysenv
from .plugin_spec import PluginError

REPO = Path(__file__).resolve().parent.parent
# 纯规则那一半在 app/plugin_v2_rules.py：包规范（plugin_spec）装包时就要调它们，
# 而本模块（注册密钥、目录落点、appid 占用）反过来依赖 plugin_spec。名字照旧从这里
# 导出，老调用方一行不用改。
from .plugin_v2_rules import (BACKEND_KEYS, DEFAULT_LAYOUT, ENTRY_RE, LAYOUT_RE,  # noqa: F401
                              MANIFEST_VERSIONS, PERMISSIONS, brief, default_dirs,
                              runtime_dir)
from .plugin_v2_rules import check_entries as _check_entries
from .plugin_v2_rules import validate as _validate


def validate(mf: dict, raw: dict) -> dict:
    """v1 补齐默认值；v2 Fail-loud 校验（实现在 plugin_v2_rules.validate）。"""
    return _validate(mf, raw)


def check_entries(names: list[str], mf: dict) -> None:
    """v1 不许带前端文件；v2 前端文件只能在 ui/ 下（实现在 plugin_v2_rules.check_entries）。"""
    _check_entries(names, mf)


def key_path(appid: str) -> Path:
    return runtime_dir(appid) / "plugin.env"


# ---------------------------------------------------------------- 导入选项

def _inside(path: Path, parent: Path) -> bool:
    return path == parent or parent in path.parents


def _taken(reg: dict, pid: str, skip_ids: tuple = ()) -> list[Path]:
    out: list[Path] = []
    for row in reg.get("plugins") or []:
        rid = str(row.get("id") or "")
        if row.get("removed") or rid == pid or rid in skip_ids:
            continue
        for key in ("data_dir", "config_dir"):
            value = (row.get("dirs") or {}).get(key)
            if value:
                out.append(Path(str(value)).resolve())
        out.append(plugin_spec.dir_of(str(row.get("id") or "")).resolve())
        appid = str(row.get("appid") or "")
        if appid:
            out.append((config.PLUGIN_DIR / appid).resolve())
            out.append(runtime_dir(appid).resolve())
    return out


def _one_path(raw: str, key: str, taken: list[Path]) -> str:
    rows = sysenv.split_paths(raw)
    if len(rows) > 1:
        raise PluginError(f"{key} 只能填一个目录")
    if ".." in Path(raw).parts:
        raise PluginError(f"{key} 不许用 .. 越级")
    path = (rows[0] if rows else Path(raw)).expanduser().resolve()
    if path.is_file():
        raise PluginError(f"{key} 指向的是文件，不是目录")
    repo, data_root = REPO.resolve(), config.DATA_DIR.resolve()
    if _inside(path, repo) and not _inside(path, data_root):
        raise PluginError(f"{key} 不能落在仓库源码目录里；请放到数据目录或仓库外")
    if path in (repo, config.PLUGIN_DIR.resolve()):
        raise PluginError(f"{key} 不能是仓库根目录或插件根目录")
    for other in taken:
        if _inside(path, other) or _inside(other, path):
            raise PluginError(f"{key} 与另一个插件的目录重叠：{str(other)[:60]}")
    return str(path)


def normalize_dirs(mf: dict, options: dict, reg: dict,
                   skip_ids: tuple = ()) -> dict:
    """导入时用户填的两个目录：默认落在 PLUGIN_DIR/appid 下，允许改到仓库外。"""
    if not mf.get("v2"):
        return {}
    defaults = default_dirs(mf)
    taken = _taken(reg, mf["id"], skip_ids)
    out: dict = {}
    for key in ("data_dir", "config_dir"):
        raw = str((options or {}).get(key) or "").strip()
        out[key] = _one_path(raw, key, taken) if raw else str(
            Path(defaults[key]).resolve())
    if out["data_dir"] == out["config_dir"]:
        raise PluginError("数据目录与配置目录不能是同一个")
    return out


def ensure_appid_available(reg: dict, mf: dict, overwrite: bool) -> list[dict]:
    """v2 的 appid 全局唯一；冲突要显式覆盖，返回将被软删的旧记录。"""
    if not mf.get("v2"):
        return []
    hits = [row for row in reg.get("plugins") or []
            if not row.get("removed") and row.get("id") != mf["id"]
            and str(row.get("appid") or row.get("id") or "") == mf["appid"]]
    if hits and not overwrite:
        raise PluginError(f"appid {mf['appid']} 已被插件 {hits[0].get('id')} 占用；"
                          "确认要替换请勾「覆盖同名 appid」")
    return hits


# ---------------------------------------------------------------- 注册密钥

def new_key(appid: str) -> tuple[str, str, str]:
    """返回 (明文, 环境变量名, 哈希)。明文只写运行目录，不回显、不入库。"""
    key = secrets.token_urlsafe(32)
    suffix = re.sub(r"[^A-Z0-9]", "_", appid.upper())[:40]
    key_env = "SIMPLE_PLUGIN_KEY_" + suffix
    return key, key_env, hashlib.sha256(key.encode("utf-8")).hexdigest()


def write_key_env(appid: str, key_env: str, key: str) -> None:
    path = key_path(appid)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name("plugin.env." + uuid.uuid4().hex[:8] + ".tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write("# 插件注册密钥由主程序生成；运行数据，不入库、不回显\n")
            handle.write(f"{key_env}={key}\n")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()


def public_record(key_env: str, key_hash: str) -> dict:
    """注册表里关于密钥的三项：绝不含明文。"""
    return {"key_env": key_env, "key_hash": key_hash, "key_issued": True}


# channel_plugins 要用本模块的 appid 校验 / 运行时目录 / 注册密钥，而本模块经 plugin_spec、
# model_protocol 已经依赖它（它反过来 import 本模块会成环），所以由本模块在导入末尾把自己
# 登记过去（见 channel_plugins.bind_plugin_v2）。
channel_plugins.bind_plugin_v2(sys.modules[__name__])
