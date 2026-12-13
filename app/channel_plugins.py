# -*- coding: utf-8 -*-
"""渠道插件注册表与运行状态：插件级设置、查询、默认执行端解析。

分层：包规范与 zip 校验在 ``plugin_spec.py``，安装/启停等动作在
``routes_plugins.py``，REST 模型同步在 ``channel_protocols.py``。

约束：运行数据全落 ``<SIMPLE_HOME>/data``（R1），写盘 ``tmp + os.replace``（R2），
凭据只写环境变量名（R14），单进程 ``RLock``（AGENTS 6）。
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from . import config, diag, plugin_registry, plugin_spec
from .plugin_spec import PluginError  # noqa: F401 - 路由层统一从本模块取

LOCK = threading.RLock()
BUILTIN_IDS = plugin_spec.BUILTIN_IDS
FEATURE = plugin_spec.FEATURE
SETTINGS_FILE = plugin_spec.SETTINGS_FILE

# 协议 → 执行适配器（详情面板展示用）。放在这里而不是 channel_protocols：
# 那个模块反过来依赖本模块读注册表，通道层再回头 import 它就成了环。
DRIVERS = {"comfyui": "comfy.py", "rest": "external_api.py"}

# 三项「由更下层的模块登记进来」的能力（依赖倒置）：
#   · 协议同步：channel_protocols 依赖本模块，所以由它把 sync_rest_models 登记进来；
#   · 清 object_info 缓存：comfy 依赖本模块选执行端，所以由它把 clear_info_cache 登记进来；
#   · 插件 v2：plugin_v2 经 plugin_spec、model_protocol 这条链反过来要用本模块的注册表。
# 没人登记 = 这个进程里那层根本没加载：前两项按「没有」处理并留一条降级记录；插件 v2 例外 ——
# 装插件不能少掉 appid 占用、运行时目录、注册密钥，直接报错。
_PROTOCOL_SYNC: Optional[Callable[[], Any]] = None
_INFO_CACHE_CLEAR: Optional[Callable[[], None]] = None
_PLUGIN_V2: Any = None


def driver_for(protocol: Any) -> str:
    """给详情面板展示「这个插件由哪个适配器执行」。"""
    return DRIVERS.get(str(protocol or ""), "")


def bind_protocol_sync(fn: Callable[[], Any]) -> None:
    """登记「按当前启用状态重建 REST 模型」（channel_protocols 在导入时调用）。"""
    global _PROTOCOL_SYNC
    _PROTOCOL_SYNC = fn


def bind_info_cache_clear(fn: Callable[[], None]) -> None:
    """登记「清 object_info 缓存」（comfy 在导入时调用）。"""
    global _INFO_CACHE_CLEAR
    _INFO_CACHE_CLEAR = fn


def bind_plugin_v2(module: Any) -> None:
    """登记 plugin_v2 模块（它在导入末尾调用）；登记模块对象，patch 它的属性照样生效。"""
    global _PLUGIN_V2
    _PLUGIN_V2 = module


def _v2() -> Any:
    """取 plugin_v2；没人登记就报错，不做静默降级。"""
    if _PLUGIN_V2 is None:
        raise PluginError("插件 v2 模块没加载（plugin_v2），装不了插件")
    return _PLUGIN_V2


def _file() -> Path:
    return config.PLUGIN_REGISTRY_FILE


def _sync_pool_base(pid: str, mf: dict, old: str, new: str) -> None:
    """「设置 → ComfyUI」的地址改了，执行端池里那条老地址跟着改。

    地址在两处各存一份：``channel_settings/<pid>.json`` 的 base 是**配置**，
    ``channel_execution/<pid>.json`` 的 endpoints 是**机器清单**。用户改配置，
    清单却还指着旧地址，界面与任务实际打的那台就分叉了（「默认要跟随配置」
    这条就是为此提的）。只改 url 等于旧 base 的那台，其它机器一台不碰；
    找不到匹配就什么都不做——宁可不动，也不猜哪台是"主"。
    """
    old, new = str(old or "").strip().rstrip("/"), str(new or "").strip().rstrip("/")
    if not old or not new or old == new:
        return
    if mf.get("protocol") != "comfyui":
        return
    from . import exec_pool
    try:
        cfg = exec_pool.load(pid)
        hit = False
        for ep in cfg.get("endpoints") or []:
            if str(ep.get("url") or "").strip().rstrip("/") == old:
                ep["url"] = new
                hit = True
        if hit:
            exec_pool.save(pid, cfg)
    except Exception as exc:  # noqa: BLE001 - 同步失败不该让保存设置报错
        diag.note("channel_plugins.sync_pool_base", exc)


def _atomic_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_registry() -> dict:
    """注册表（只读）：读文件这层在叶子模块 app/plugin_registry.py。"""
    return plugin_registry.read()


def clear_comfy_cache() -> None:
    """切换渠道后别把旧主机的 object_info 发给新主机（由 comfy 登记的清理函数执行）。"""
    if _INFO_CACHE_CLEAR is None:
        return                      # 这个进程没加载 comfy，就没有缓存可清
    try:
        _INFO_CACHE_CLEAR()
    except Exception as exc:  # noqa: BLE001 - 清缓存失败不该让配置写入失败
        diag.note("channel_plugins.cache", exc)


def write_registry(raw: dict) -> None:
    _atomic_json(_file(), raw)
    clear_comfy_cache()


def sync_protocols() -> None:
    """按当前启用状态重建插件的 REST 模型（由 channel_protocols 登记的同步函数执行）。"""
    if _PROTOCOL_SYNC is None:
        diag.note("channel_plugins.sync", detail="协议同步未登记（channel_protocols 没被导入）")
        return
    try:
        _PROTOCOL_SYNC()
    except Exception as exc:  # noqa: BLE001
        diag.note("channel_plugins.sync", exc)


def record(pid: str) -> Optional[dict]:
    return next((r for r in read_registry()["plugins"] if r.get("id") == pid), None)


def patch(pid: str, **fields: Any) -> None:
    """内置渠道的状态也写注册表；第一次改动时补一条记录，避免状态丢失。"""
    with LOCK:
        reg = read_registry()
        hit = next((r for r in reg["plugins"] if r.get("id") == pid), None)
        if hit is None and pid in BUILTIN_IDS:
            hit = {"id": pid, "name": plugin_spec.builtin_manifest(pid)["name"],
                   "enabled": True, "verified": True, "removed": False,
                   "sha256": "", "source": "builtin", "installed_at": 0, "updated_at": 0}
            reg["plugins"].append(hit)
        if hit is not None:
            hit.update(fields)
            hit["updated_at"] = time.time()
            write_registry(reg)
            if "enabled" in fields or "removed" in fields:
                _declarations_changed()


def _declarations_changed() -> None:
    """插件声明的东西（节点类型 / 厂商预设 / 接口契约）都靠缓存读，启停或卸包时一起清。"""
    from . import gen_catalog, model_protocol, node_spec, vendor_catalog

    node_spec.reset_cache()
    vendor_catalog.reset_plugin_cache()
    model_protocol.reset_plugin_cache()
    gen_catalog.invalidate()


# ---------------------------------------------------------------- 设置

def settings_of(pid: str, mf: Optional[dict] = None) -> dict:
    mf = mf or plugin_spec.manifest_of(pid)
    out = plugin_spec.default_settings(pid, mf)
    try:
        saved = json.loads(plugin_spec.settings_path(pid).read_text(encoding="utf-8"))
        if isinstance(saved, dict):
            for row in mf.get("settings") or []:
                if row["key"] in saved:
                    out[row["key"]] = saved[row["key"]]
    except (OSError, ValueError, UnicodeDecodeError):
        pass
    return out


def public_settings(pid: str, mf: Optional[dict] = None) -> dict:
    """只回显声明过的键；值里不含密钥，token_env 只是变量名。"""
    mf = mf or plugin_spec.manifest_of(pid)
    values = settings_of(pid, mf)
    keys = {row["key"] for row in mf.get("settings") or []}
    return {k: v for k, v in values.items() if k in keys}


def configured(mf: dict, values: dict) -> bool:
    for row in mf.get("settings") or []:
        if row.get("required") and not str(values.get(row["key"]) or "").strip():
            return False
    env = str(values.get("token_env") or (mf.get("defaults") or {}).get("token_env") or "")
    return (not env) or bool(os.getenv(env))


def save_settings(pid: str, values: Any) -> dict:
    if pid not in BUILTIN_IDS and not record(pid):
        raise PluginError("插件不存在或已移除")
    if not isinstance(values, dict):
        raise PluginError("设置必须是对象")
    mf = plugin_spec.manifest_of(pid)
    allowed = {row["key"]: row for row in mf.get("settings") or []}
    clean: dict = {}
    for key, value in values.items():
        row = allowed.get(str(key))
        if not row:
            continue
        text = str(value if value is not None else "").strip()
        if row["type"] == "url" and text:
            text = plugin_spec.normalize_base(text)
        elif row["type"] == "number" and text:
            try:
                text = float(text)
            except ValueError as exc:
                raise PluginError(f"{row['label']} 必须是数字") from exc
        elif str(key) == "token_env" and text and not plugin_spec.ENV_RE.match(text):
            raise PluginError("Token 环境变量名只能是大写字母/数字/下划线")
        clean[str(key)] = text
    for row in mf.get("settings") or []:
        if row.get("required") and not str(clean.get(row["key"]) or "").strip():
            raise PluginError(f"必填项没填：{row['label']}")
    old_base = str(settings_of(pid, mf).get("base") or "")
    _atomic_json(plugin_spec.settings_path(pid), clean)
    patch(pid, verified=False)
    sync_protocols()
    _sync_pool_base(pid, mf, old_base, str(clean.get("base") or ""))
    return {"ok": True, "id": pid, "settings": public_settings(pid, mf),
            "configured": configured(mf, clean)}


# ---------------------------------------------------------------- 查询

def brand_of(pid: str, mf: dict) -> dict:
    """插件的品牌区：图标 + 控制台 / 邀请码 / 文档三个入口。

    这些都写在 `vendor_preset` 里（一家厂商一份），不在代码里按厂商名分支。
    图标只认包内文件名，地址在这里拼成 `/plugin/<appid>/assets/<file>` ——
    前端拿到就能直接 `<img>`，不必知道插件目录长什么样；没带图标就返回空串，
    由界面回落到 abbr 色块。
    """
    preset = next((row for row in (mf.get("vendor_presets") or [])
                   if isinstance(row, dict) and row.get("id")), {})
    if not preset:
        return {}
    icon = str(preset.get("icon") or "")
    sites = preset.get("sites") or []
    from . import vendor_catalog  # 延迟导入：vendor_catalog 反向依赖本模块的注册表

    return {"vendor_id": str(preset.get("id") or ""),
            "label": str(preset.get("label") or "")[:60],
            "abbr": str(preset.get("abbr") or "")[:4],
            "tone": str(preset.get("tone") or "info")[:16],
            "desc": str(preset.get("desc") or "")[:160],
            # 角标与排序权重用厂商目录那套清洗器：内置表与插件包必须是同一个口径
            "badges": vendor_catalog._clean_badges(preset.get("badges")),
            "order": vendor_catalog._clean_order(preset.get("order")),
            "icon": (f"/plugin/{pid}/assets/{icon}" if icon else ""),
            "console": str(preset.get("console") or "")[:300],
            "signup": str(preset.get("signup") or "")[:300],
            "docs": str(preset.get("docs") or "")[:300],
            "site": str((sites[0] or {}).get("base") or "")[:300] if sites else ""}


def describe(pid: str, rec: dict, mf: dict, default_id: str) -> dict:
    values = settings_of(pid, mf)
    ready = configured(mf, values)
    enabled, verified = bool(rec.get("enabled")), bool(rec.get("verified"))
    if rec.get("removed"):
        state, label = "removed", "已移除"
    elif not enabled:
        state, label = "disabled", "待配置" if not ready else ("待验证" if not verified else "已停用")
    else:
        state, label = "enabled", "已启用"
    caps = mf.get("capabilities") or []
    return {"id": pid, "name": mf.get("name") or pid, "version": mf.get("version") or 1,
            "protocol": mf.get("protocol") or "comfyui", "capabilities": caps,
            "capability_label": "/".join(caps) or "未声明",
            "group": (mf.get("inject") or {}).get("group") or "未分类",
            "description": mf.get("description") or "", "vendor": mf.get("vendor") or "",
            "state": state, "label": label, "enabled": enabled, "configured": ready,
            "verified": verified, "builtin": pid in BUILTIN_IDS,
            "default": pid == default_id, "sha256": str(rec.get("sha256") or "")[:16],
            "installed_at": rec.get("installed_at") or 0,
            "inject": mf.get("inject") or {}, "models": len(mf.get("models") or []),
            "checks": mf.get("checks") or [], "settings_schema": mf.get("settings") or [],
            "driver": driver_for(mf.get("protocol")),
            "appid": str(rec.get("appid") or mf.get("appid") or pid),
            "entry": mf.get("entry") or "", "permissions": mf.get("permissions") or [],
            "key_env": str(rec.get("key_env") or ""),
            "key_issued": bool(rec.get("key_hash")),
            "brand": brand_of(pid, mf),
            "dirs": rec.get("dirs") or {}}


def list_plugins() -> dict:
    with LOCK:
        reg = read_registry()
        by_id = {r["id"]: r for r in reg["plugins"]}
        rows = []
        for pid in BUILTIN_IDS:
            rec = by_id.get(pid) or {"id": pid, "enabled": True, "verified": True}
            rows.append(describe(pid, rec, plugin_spec.builtin_manifest(pid), reg["default_id"]))
        for rec in reg["plugins"]:
            if rec.get("removed") or rec.get("id") in BUILTIN_IDS:
                continue
            rows.append(describe(rec["id"], rec, plugin_spec.manifest_of(rec["id"]), reg["default_id"]))
        default_id = reg["default_id"]
        if not any(r["id"] == default_id and r["enabled"] and r["protocol"] == "comfyui" for r in rows):
            default_id = BUILTIN_IDS[0]
        for row in rows:
            row["default"] = row["id"] == default_id
        rows.sort(key=lambda r: (not r["default"], not r["builtin"],
                                 int((r.get("brand") or {}).get("order") or 0),
                                 -float(r["installed_at"] or 0)))
        return {"plugins": rows, "default_id": default_id,
                "totals": {"plugins": len(rows),
                           "enabled": sum(1 for r in rows if r["enabled"]),
                           "models": sum(r["models"] for r in rows)},
                "features": [FEATURE]}


def channels() -> dict:
    data = list_plugins()
    return {"channels": [r for r in data["plugins"] if r["enabled"]],
            "default_id": data["default_id"], "totals": data["totals"]}


def resolve(channel_id: str = "") -> dict:
    """给 comfy._client() 用：默认渠道的地址、凭据头与超时。"""
    data = list_plugins()
    wanted = channel_id or data["default_id"]
    row = next((r for r in data["plugins"] if r["id"] == wanted and
                r["enabled"] and r["protocol"] == "comfyui"), None)
    if row is None:
        row = next((r for r in data["plugins"] if r["id"] == BUILTIN_IDS[0]), None)
    if row is None:
        return {"id": "", "name": "", "base": config.COMFY_URL, "headers": {},
                "timeout": float(config.COMFY_TIMEOUT), "configured": False}
    mf = plugin_spec.manifest_of(row["id"])
    values = settings_of(row["id"], mf)
    try:
        base = plugin_spec.normalize_base(values.get("base") or config.COMFY_URL)
    except PluginError:
        base = config.COMFY_URL
    env = str(values.get("token_env") or (mf.get("defaults") or {}).get("token_env") or "")
    key = os.getenv(env) if env else ""
    return {"id": row["id"], "name": row["name"], "base": base,
            "headers": {"Authorization": "Bearer " + key} if key else {},
            "timeout": float(values.get("timeout") or config.COMFY_TIMEOUT),
            "configured": row["configured"]}


# ---------------------------------------------------------------- 安装落盘

def _trash(pid: str) -> None:
    src = plugin_spec.dir_of(pid)
    if not src.is_dir() or src.is_symlink():
        return
    stamp = f"{pid}-{int(time.time())}-{uuid.uuid4().hex[:6]}"
    os.replace(src, config.PLUGIN_DIR / ".trash" / stamp)


def _prepare_dirs(dirs: dict) -> None:
    for value in dirs.values():
        try:
            Path(value).mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise PluginError(f"运行时目录建不出来：{value} · {exc}") from exc


def _key_fields(key: Optional[tuple]) -> dict:
    if not key:
        return {"key_env": "", "key_hash": "", "key_issued": False}
    return _v2().public_record(key[1], key[2])


def commit(mf: dict, incoming: Path, sha: str, options: Optional[dict] = None) -> dict:
    """原子换目录：旧版本进 .trash，设置保留；v2 另建运行时目录与注册密钥。"""
    plugin_v2 = _v2()
    pid, opts = mf["id"], options or {}
    with LOCK:
        config.PLUGIN_DIR.mkdir(parents=True, exist_ok=True)
        (config.PLUGIN_DIR / ".trash").mkdir(parents=True, exist_ok=True)
        reg = read_registry()
        conflicts = plugin_v2.ensure_appid_available(reg, mf, bool(opts.get("overwrite")))
        skip = tuple(str(r.get("id") or "") for r in conflicts)
        dirs = plugin_v2.normalize_dirs(mf, opts, reg, skip)
        key = plugin_v2.new_key(mf["appid"]) if mf.get("v2") else None
        for old in conflicts:
            old.update({"removed": True, "enabled": False, "removed_at": time.time()})
            _trash(str(old.get("id") or ""))
        _prepare_dirs(dirs)
        target = plugin_spec.dir_of(pid)
        saved = (target / SETTINGS_FILE).read_bytes() if (target / SETTINGS_FILE).is_file() else None
        if target.is_dir():
            _trash(pid)
        os.replace(incoming, target)
        if saved:
            (target / SETTINGS_FILE).write_bytes(saved)
        if key:
            plugin_v2.write_key_env(mf["appid"], key[1], key[0])
        rows = [r for r in reg["plugins"] if r.get("id") != pid]
        rows.append({"id": pid, "name": mf["name"], "version": mf["version"],
                     "protocol": mf["protocol"], "enabled": False, "verified": False,
                     "removed": False, "sha256": sha, "source": "zip",
                     "installed_at": time.time(), "updated_at": time.time(),
                     "appid": mf.get("appid") or pid, "entry": mf.get("entry") or "",
                     "permissions": mf.get("permissions") or [], "dirs": dirs,
                     **_key_fields(key)})
        reg["plugins"] = rows
        write_registry(reg)
        # 包内自带执行契约只作初值：用户后来改过就不再覆盖（升级包不丢配置）。
        # 注册表已落盘，exec_pool.save() 才能查到这条插件记录。
        if mf.get("execution"):
            try:
                from . import exec_pool
                if not exec_pool.path_of(pid).is_file():
                    exec_pool.save(pid, mf["execution"])
            except Exception as exc:  # noqa: BLE001 - 初值写坏不该让安装失败
                diag.note("channel_plugins.execution", exc)
        sync_protocols()
    _declarations_changed()
    return {"ok": True, "installed": True, "id": pid, "name": mf["name"],
            "appid": mf.get("appid") or pid,
            "note": "已安装（未启用）；请先打开插件设置，再做连接检查"}
