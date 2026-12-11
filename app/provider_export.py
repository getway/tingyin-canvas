# -*- coding: utf-8 -*-
"""把一条跑通的连接导出成渠道插件包。

为什么要反过来做
----------------
协议本身是数据，但让人手写一段五段式 JSON，成本全在「记住字段名」上：成片在
`metadata.url` 还是 `data.result_url`、时长是数字还是字符串、任务号在顶层还是
`data` 里。先让人对着文档写一遍，是在用最贵的方式生产数据。

真正省事的路径是倒过来的：**在界面里把一家接好、真跑通一次，再点「导出」**。
导出的包天然是照实的，别人装上去拿到的是同一份形状；等这家改了接口，改完再导
一次就是新版本。所以导出器不只是分享工具，它同时是协议最靠谱的作者。

包里只有声明，没有任何凭据
--------------------------
`auth` 只留方式（header/query）、头名与前缀，Key 一律不进包——`provider_store`
本来就不存明文，这里连环境变量名也不带（那是别人机器上的名字，带过去毫无意义）。
"""
from __future__ import annotations

import io
import json
import re
import zipfile
from typing import Any, Optional

from . import model_protocol, plugin_spec, provider_store


def _slug(text: str) -> str:
    """包 id / 契约名：只留小写字母数字与 ._-，首字符必须是字母数字。"""
    out = re.sub(r"[^a-z0-9._-]+", "-", str(text or "").lower()).strip("-._")
    out = out[:48]
    if not out or not out[0].isalnum():
        out = ("v-" + out)[:48]
    return out or "provider"


def _protocol_of(provider: dict, model: dict) -> dict[str, Any]:
    """这个型号真跑时用的协议：型号自带的 → 按能力取 → 策略默认。

    走 `starter_contract` 而不是自己拼，是为了和「采纳目录 / 向导登记」拿到同一份
    东西——导出包与新建连接跑出来的协议必须逐字相同，否则导出的包在别人机器上
    跑不出同样的结果。
    """
    declared = model.get("protocol")
    if isinstance(declared, dict) and declared.get("submit"):
        try:
            return model_protocol.validate(declared, base=str(provider.get("base") or ""))
        except model_protocol.ProtocolError:
            pass
    preset = declared if isinstance(declared, str) else ""
    try:
        contract = model_protocol.starter_contract(
            str(provider.get("policy_id") or ""), str(model.get("name") or ""),
            provider, str(model.get("capability") or ""), preset)
    except Exception:  # noqa: BLE001 - 单个型号取不到协议不该让整包导不出
        return {}
    return contract.get("protocol") or {}


def _params_of(model: dict) -> dict[str, Any]:
    raw = model.get("params")
    if not isinstance(raw, dict):
        return {}
    try:
        return model_protocol.clean_params(raw, where="params")
    except model_protocol.ProtocolError:
        return {}


def build(provider_id: str, plugin_id: str = "") -> dict:
    """连接 → 插件清单。返回的 dict 就是 manifest.json 的内容。"""
    provider = provider_store.provider_of(provider_id)
    if not provider:
        raise ValueError(f"没有这条连接：{provider_id}")
    base = str(provider.get("base") or "").strip()
    models = [m for m in provider_store.models(provider_id) if m.get("enabled", True)]
    if not models:
        raise ValueError("这条连接下还没有型号，导出的插件装上也没东西可选")

    slug = _slug(plugin_id or provider_id)
    # 按协议内容去重：同一条连接里的型号常常共用一份形状，各存一份会让包变大一倍，
    # 而且改一处要记得改 N 处（这正是插件化要消灭的那种负担）。
    groups: dict[str, dict] = {}
    counts: dict[str, int] = {}
    vendor_models: list[dict] = []
    for model in models:
        proto = _protocol_of(provider, model)
        if not proto:
            continue
        fingerprint = json.dumps(proto, sort_keys=True, ensure_ascii=False)
        cap = str(model.get("capability") or "image")
        if fingerprint not in groups:
            counts[cap] = counts.get(cap, 0) + 1
            name = f"{slug}-{cap}" if counts[cap] == 1 else f"{slug}-{cap}-{counts[cap]}"
            groups[fingerprint] = {
                "name": name, "capability": cap,
                "label": str(model.get("name") or name)[:60],
                "protocol": proto, "params": _params_of(model),
            }
        vendor_models.append({
            "name": str(model.get("name") or model.get("id") or "")[:80],
            "capability": cap,
            "protocol": groups[fingerprint]["name"],
        })

    contracts = {row["name"]: {"label": row["label"], "capability": row["capability"],
                               "protocol": row["protocol"], "params": row["params"]}
                 for row in groups.values()}
    # 能力 → 契约名：同能力有多份形状时，第一份当默认，具体型号各自在 models[] 点名。
    protocols: dict[str, str] = {}
    for row in groups.values():
        protocols.setdefault(row["capability"], row["name"])

    auth = provider.get("auth") if isinstance(provider.get("auth"), dict) else {}
    vendor = {
        "id": slug,
        "label": str(provider.get("label") or slug)[:60],
        "desc": f"由一条已跑通的连接导出（{base}）"[:120],
        "policy_id": str(provider.get("policy_id") or ""),
        "domains": [row["capability"] for row in groups.values() if row["capability"]],
        "auth": {"mode": str(auth.get("mode") or "header"),
                 "header": str(auth.get("header") or "Authorization"),
                 "prefix": str(auth.get("prefix") if auth.get("prefix") is not None else "Bearer "),
                 "query": str(auth.get("query") or "api_key")},
        "sites": [{"id": "main", "label": "主站", "base": base}],
        "models": vendor_models,
        "protocols": protocols,
    }
    if provider.get("probe_path"):
        vendor["probe"] = str(provider["probe_path"])

    caps = sorted({row["capability"] for row in groups.values() if row["capability"]})
    return {
        "format": plugin_spec.FORMAT,
        "version": 1,
        "id": slug,
        "appid": slug,
        "name": str(provider.get("label") or slug)[:60],
        "vendor": "exported",
        "protocol": "rest",
        "capabilities": [cap for cap in caps if cap in plugin_spec.CAPABILITIES],
        "description": f"由连接「{provider.get('label') or provider_id}」导出，"
                       f"含 {len(vendor_models)} 个型号",
        "vendor_preset": vendor,
        "contracts": contracts,
        "settings": [],
        "checks": [],
        "models": [],
        "inject": {"models": False, "workflows": False, "group": "外部 API"},
    }


def package(provider_id: str, plugin_id: str = "") -> tuple[str, bytes]:
    """打成交付用的 zip：`<id>-plugin.zip`，里面只有一份 manifest.json。

    先 `validate_manifest` 再打包：**导出的包必须是能被自家 install 直接装的包**，
    格式差一个字就得让人去改，那等于没导出。校验不过直接抛，让问题留在导出这一侧。
    """
    manifest = build(provider_id, plugin_id)
    plugin_spec.validate_manifest(manifest)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        info = zipfile.ZipInfo(plugin_spec.MANIFEST)
        info.compress_type = zipfile.ZIP_DEFLATED
        zf.writestr(info, json.dumps(manifest, ensure_ascii=False, indent=2))
    return f"{manifest['id']}-plugin.zip", buf.getvalue()


def suggest_id(provider_id: str) -> str:
    """给界面一个默认包名：沿用连接 id 的 slug，撞了由用户在界面上改。"""
    return _slug(provider_id)


def warning_of(provider_id: str) -> Optional[str]:
    """导出前该提醒的一句：地址是本机 / 内网时，别人装上根本连不到。"""
    provider = provider_store.provider_of(provider_id) or {}
    base = str(provider.get("base") or "")
    host = (re.sub(r"^https?://", "", base).split("/")[0] or "").lower()
    private = (host.startswith(("127.", "192.168.", "10."))
               or host in ("localhost", "0.0.0.0")
               or re.match(r"^172\.(1[6-9]|2\d|3[01])\.", host))
    if private:
        return ("这条连接指向本机 / 内网地址，导出的包在别人机器上连不通——"
                "它更适合自己换电脑时复用。")
    return None
