# -*- coding: utf-8 -*-
"""「再加一个型号」的草稿：型号名 → 分类 / 动作 / 协议 / 参数。

为什么单独一层：一条连接接通过第一个型号以后，同族的第二、第三个型号长得几乎
一模一样 —— 同一家、同一端点、同一份请求体，差的只有 `model` 那个值。让人为此
重填十几格表单、再手写几十行协议 JSON，是这条链上最贵的一步（2026-12-12 用户
口径：「第一次加完模型以后，后续模型靠手动完全不知道怎么加」）。

三条边界：

1. **草稿不落盘**。与 `catalog/adopt` 的预演同一个口径：先给摘要，用户点了才写。
2. **同族模板优先**。已登记的型号里取同产物的那份协议当模板，只把烤进去的型号名
   换掉；没有同族才退回策略草稿（`model_protocol.starter_contract`）。
3. **声明优先于模板**。厂商插件里写过的参数（档位表 / 参考图上限 / 显示名）覆盖
   模板带来的值——那是按文档核对过的事实，模板只负责「大概形状」。

不按厂商名或型号名做分支：同族按连接的 `capability` 判，声明按型号名查表。
"""
from __future__ import annotations

import copy
from typing import Any

from . import (capability as capability_mod, model_protocol, ops as ops_mod,
               provider_policies, provider_store, vendor_catalog)

USES = ("chat", "generate")


def _swap(value: Any, old: str, new: str) -> Any:
    """协议里烤进去的型号名换成新的。

    只认**整串相等**：路径里的子串（`/v1/models/<name>` 这种）不敢动，改坏了
    是静默打错端点，比留个没换的型号名难查得多。
    """
    if isinstance(value, str):
        return new if value.strip() == old else value
    if isinstance(value, list):
        return [_swap(item, old, new) for item in value]
    if isinstance(value, dict):
        return {key: _swap(item, old, new) for key, item in value.items()}
    return value


def _sibling(rows: list[dict], want: str, use: str, like: str = "") -> dict | None:
    """同族里挑一份已跑通的协议当模板。

    同族 = 同产物（图片借视频那份会静默打错端点）。`like` 是用户点名要照的那个，
    给了就用它——他比我们清楚哪个型号是刚调通的。
    """
    pool = [row for row in rows if (row.get("protocol") or {}).get("submit")]
    if like:
        for row in pool:
            if like in (row.get("name"), row.get("id")):
                return row
    if use == "chat":
        pool = [row for row in pool if "chat" in (row.get("uses") or [])]
    else:
        pool = [row for row in pool if str(row.get("capability") or "") == want]
    # 参数最全的那个最像「已经调好的那一份」；同分按 id 定序，两次结果一致。
    pool.sort(key=lambda row: (-len(row.get("params") or {}), str(row.get("id") or "")))
    return pool[0] if pool else None


def _context(provider_id: str) -> tuple[dict, dict, dict]:
    provider = provider_store.provider_of(provider_id)
    if provider is None:
        raise provider_store.StoreError(f"没有这条连接：{provider_id}")
    vendor_id = str(provider.get("id") or provider_id)
    presets = {str(row.get("name") or "").strip(): row
               for row in (vendor_catalog.get(vendor_id) or {}).get("models") or []}
    presets.update(vendor_catalog.declared_models(vendor_id))
    return provider, provider_policies.get(str(provider.get("policy_id") or "")), presets


def _blueprint(provider: dict, row: dict, declared: dict, rows: list[dict],
               like: str, use: str) -> tuple[dict, dict, dict]:
    """协议 + 参数 + 来源说明。同族模板优先，插件声明覆盖模板。"""
    name = str(row.get("name") or "")
    # 型号级声明协议最准（与向导首建 / 目录采纳同口径）：同族模板可能是
    # 另一系列的端点（ZZ Seedance vs H3、A2A 图 vs 视频），借错就静默 404。
    declared_proto = str(declared.get("protocol") or declared.get("contract")
                         or row.get("protocol_name") or "").strip()
    sibling = None if declared_proto else _sibling(
        rows, str(row.get("capability") or ""), use, like)
    if sibling:
        old = str(sibling.get("name") or "")
        protocol = _swap(copy.deepcopy(sibling.get("protocol") or {}), old, name)
        params = copy.deepcopy(sibling.get("params") or {})
        source = "sibling"
    else:
        starter = model_protocol.starter_contract(
            str(provider.get("policy_id") or ""), name, provider,
            capability=str(row.get("capability") or ""), preset=declared_proto)
        protocol = starter.get("protocol") or {}
        params = starter.get("params") or {}
        source = "plugin" if declared_proto else "starter"
    overlaid = False
    for key, decl in (declared.get("params") or {}).items():
        if isinstance(decl, dict):
            params[str(key)] = decl
            overlaid = True
    return protocol, params, {"protocol": source,
                              "params": "plugin" if overlaid else source,
                              "sibling": str((sibling or {}).get("id") or "")}


def _kinds(row: dict, use: str) -> list[str]:
    """用途决定能力清单：对话的产物恒为文字，生成的产物就是声明的那几样。"""
    if use == "chat":
        return ["text"]
    kinds = [str(item) for item in (row.get("kinds") or []) if str(item).strip()]
    return kinds or [str(row.get("capability") or "image")]


def build(provider_id: str, name: str, like: str = "", use: str = "",
          kind: str = "") -> dict:
    """给一个型号名，返回可直接 `upsert_model` 的草稿（不写盘）。

    `kind` 是用户手选的产物（图片 / 视频 / 音频 / 文本）。分类器只看声明与上游
    端点、**从不看型号名**，所以「这家同时接了图片和视频、目录接口又没报端点」
    时它只能挑一个默认值——用户在卡片上点一下，就该按他选的这族重配协议。
    """
    name = str(name or "").strip()
    if not name:
        raise provider_store.StoreError("先填型号名（厂商文档或上游目录里那个），其余会自动配好")
    provider, policy, presets = _context(provider_id)
    rows = provider_store.models(provider_id)
    existing = [str(row.get("id") or "").split("/", 1)[-1] for row in rows]
    plan = capability_mod.adopt_plan(
        [name], existing, provider=provider_id,
        group=str((policy.get("menu") or {}).get("group") or ""),
        domains=provider.get("domains") or [], presets=presets,
        metas=provider_store.catalog_of(provider_id).get("meta") or {})
    if not plan:
        raise provider_store.StoreError(f"认不出这个型号名：{name}")
    row = plan[0]
    picked = str(kind or "").strip().lower()
    if picked in ("image", "video", "audio", "text"):
        # 手选产物：动作跟着重推一遍，否则会出现「能力＝视频、动作＝文生图」，
        # 画布按动作分流时仍当图片型号用。插件按文档写过的动作不动——那是事实。
        caps = dict(row.get("capabilities") or {})
        if not caps.get("declared"):
            caps["ops"] = ops_mod.derive(picked)
            caps["source"] = "catalog"
        row = {**row, "capability": picked, "kinds": [picked], "capabilities": caps,
               "ops_label": [ops_mod.label_of(op) for op in (caps.get("ops") or [])]}
    use = use if use in USES else ("chat" if row.get("capability") == "text" else "generate")
    if use == "chat" and row.get("capability") != "text":
        # 对话用途的产物恒为文字（§13.7）：分类器按端点猜出来的产物要收掉，
        # 否则会拿图片那份协议去发一个只会聊天的型号。**动作也要跟着重推** ——
        # 只改 capability 会留下「能力 文本 · 动作 文生图」这种自相矛盾的摘要
        # （2026-12-12 真机截图撞见），存下去就是 §13.7 说的两处分类不同。
        caps = dict(row.get("capabilities") or {})
        if not caps.get("declared"):
            caps["ops"] = ops_mod.derive("text")
            caps["source"] = "catalog"
        row = {**row, "capability": "text", "kinds": ["text"], "capabilities": caps,
               "ops_label": [ops_mod.label_of(op) for op in (caps.get("ops") or [])]}
    pool = {str(key).strip().lower(): value for key, value in presets.items()}
    declared = pool.get(name.lower()) or pool.get(name.split("/")[-1].strip().lower()) or {}
    protocol, params, source = _blueprint(provider, row, declared, rows, like, use)
    kinds = _kinds(row, use)
    capability_name = str(row.get("capability") or kinds[0])
    try:
        window = int(declared.get("context_window") or 0)
    except (TypeError, ValueError):
        window = 0
    return {
        "draft": {
            "provider": provider_id,
            "id": row.get("id"),
            "name": row.get("name"),
            "label": str(declared.get("label") or row.get("label") or name)[:80],
            "capability": capability_name,
            "kinds": kinds,
            "uses": [use],
            "domains": kinds,
            "billing": "unknown",
            "context_window": window,
            "capabilities": row.get("capabilities") or {},
            "protocol": protocol,
            "params": params,
        },
        "ops_label": row.get("ops_label") or [],
        "source": source,
        "exists": bool(row.get("exists")),
    }
