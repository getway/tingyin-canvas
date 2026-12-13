# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 协议/分类/变量表本身是数据，审计跳过
"""渠道插件 → 协议驱动的桥接：把已启用的 REST 插件模型同步进通用适配器。

为什么不写新执行器：``external_api.py`` 已经把「请求怎么拼、任务号在哪、
产物 URL 怎么取」做成了声明式配置，``tasks_external.py`` 复用同一张任务表。
插件只要按它的契约登记 provider + models，就能被 ``/api/gen/models`` 看到、
被画布选中并真正跑通，``gen_catalog.py`` 一行都不用改。

ComfyUI 协议插件不走这里：它由 ``channel_plugins.resolve()`` 直接给
``comfy._client()`` 提供地址与凭据头。
"""
from __future__ import annotations

from . import channel_plugins, diag, plugin_spec
# 协议 → 适配器这张小表归通道层（channel_plugins.driver_for）；这里沿用同名导出，
# 老调用方不用改。通道层不再回头 import 本模块，所以这条边是单向的。
from .channel_plugins import DRIVERS, driver_for  # noqa: F401 - 对外沿用


def _clear_plugin_rows() -> None:
    from . import external_api
    summary = external_api.config_summary()
    for kind, key in (("model", "models"), ("provider", "providers")):
        for row in summary.get(key) or []:
            rid = str(row.get("id") or "")
            if not rid.startswith("plugin/"):
                continue
            try:
                external_api.remove(kind, rid)
            except Exception as exc:  # noqa: BLE001 - 单个残留不该中断同步
                diag.note("channel_protocols.clear", exc, rid)


def _register(plugin: dict) -> None:
    from . import external_api
    mf = plugin_spec.manifest_of(plugin["id"])
    models = mf.get("models") or []
    if not models or not (mf.get("inject") or {}).get("models"):
        return
    values = channel_plugins.settings_of(plugin["id"], mf)
    pid = "plugin/" + plugin["id"]
    base = str(values.get("base") or (mf.get("defaults") or {}).get("base") or "")
    if not base:
        return
    try:
        external_api.register("provider", {
            "id": pid, "label": plugin["name"], "base": base,
            "auth_env": str(values.get("token_env") or ""),
            "auth_header": "Authorization", "auth_prefix": "Bearer ",
        }, overwrite=True)
        for item in models:
            row = dict(item)
            row["id"] = pid + "/" + str(item.get("id") or "")
            row["provider"] = pid
            external_api.register("model", row, overwrite=True)
    except Exception as exc:  # noqa: BLE001
        diag.note("channel_protocols.register", exc, pid)


def sync_rest_models() -> dict:
    """按当前启用状态重建插件模型；只增删 ``plugin/`` 前缀，不碰用户自己的登记。"""
    _clear_plugin_rows()
    count = 0
    for row in channel_plugins.list_plugins()["plugins"]:
        if row["state"] != "enabled" or row["protocol"] != "rest" or row["builtin"]:
            continue
        _register(row)
        count += 1
    return {"ok": True, "plugins": count}


# 把自己登记给通道层（见 channel_plugins.bind_protocol_sync）：通道层写完注册表后
# 调 sync_protocols()，由这里登记的函数执行。通道层不 import 本模块，所以不成环；
# 谁需要这条同步（routes_plugins）就由谁 import 本模块。
channel_plugins.bind_protocol_sync(lambda: sync_rest_models())   # 晚绑定：patch 照样生效
