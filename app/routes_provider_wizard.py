# -*- coding: utf-8 -*-
# hardcode-audit: ui-form —— 向导的请求形状与文案，不是外部地址或模型清单
"""「自定义接口」添加厂商向导：草稿态验证 + 一次落盘。

模型接入页原来那张高级表单要填 9 个字段，且「创建连接 → 单独设 Key → 测连接 →
拉目录 → 逐个加模型」五步分开点。第三方中转站的常见接入其实只要四件事：
叫什么、哪家协议、Key、地址；剩下的型号从厂商目录里勾。这个向导就是那条短路。

三条边界（与 AGENTS 13.4 / 4.19 一致）：

1. **草稿不落盘**。`test` / `catalog` 拿表单里的明文 Key 直接打一次只读端点，
   不写 `data/providers.json`、不进 `secrets_store`。用户点了「取消」就什么都没发生。
   只有 `commit` 才落盘，且落盘前先做全量校验。
2. **只读端点**。「验证连接」打 GET /models，不发 /chat/completions——后者是
   一次真实计费调用，设置页不该有「点一下就扣钱」的按钮。
3. **Key 只写不读**。出参永远不含明文，也不带 raw 响应体（可能含账号信息）；
   失败原因统一过 `http_guard.scrub`。

路径前缀特意用 `/api/provider-wizard`，不叫 `/api/model-providers/wizard/...`：
后者会被已有的 `POST /api/model-providers/{provider_id}/test` 抢先匹配成
provider_id="wizard"，静默走到另一支逻辑上。
"""
from __future__ import annotations

import re
import time
from typing import Any

from fastapi import APIRouter, Body, HTTPException

from . import (agent_store, capability, domains, model_protocol, ops as ops_def,
               provider_policies, provider_store, secrets_store, vendor_catalog)

router = APIRouter()
ERRORS = (provider_store.StoreError, model_protocol.ProtocolError,
          secrets_store.SecretError)

NO_KEY_POLICIES = ("local-openai", "generic-rest")


def _bad(exc: Exception) -> None:
    raise HTTPException(status_code=400, detail=str(exc)) from exc


def guess_capability(name: str, policy_id: str = "", endpoints=()) -> str:
    """推导型号能力。**分类器只有一份**（`capability.guess_capability`）。

    以前这里自带走一份 `CAP_HINTS`，与目录采纳那份的判定不一致：同一个
    `vidu2.5-pro-fast` 在弹窗里是视频、落盘后变图片，两边都不报错。现在统一：
    上游端点类型 → 连接领域 → 策略分组（对话 / 生成）兜底，型号名只做显示。
    """
    group = vendor_catalog.group_of(policy_id)
    return capability.guess_capability(endpoints=endpoints, group=group)


def _clean_base(value: Any) -> str:
    base = str(value or "").strip().rstrip("/")
    if not base.startswith(("http://", "https://")):
        raise provider_store.StoreError("接口地址要以 http:// 或 https:// 开头")
    return base


def _draft(payload: dict[str, Any]) -> tuple[dict[str, Any], str, str]:
    """把表单翻译成一份**不落盘**的 provider 草稿，返回 (草稿, 明文 Key, 策略 id)。

    `vendor_id` 是「厂商预设」的可选来源：表单里没填的地址 / 认证 / 策略按预设补，
    填了的一律以表单为准（用户改了地址就按他改的发）。预设缺失不影响自定义接口。
    """
    vendor = vendor_catalog.get(str(payload.get("vendor_id") or "")) or {}
    site = vendor_catalog.site_of(vendor, str(payload.get("site_id") or ""))
    base = _clean_base(payload.get("base") or site.get("base") or "")
    # 从助手补齐的草稿自带 agent_id：那条通道就是 OpenAI 兼容的 base_url + api_key，
    # 落到兜底策略会让「拉目录」去打站点首页（200 HTML，看着成功却一个型号都没有）。
    # 按来源给默认值，而不是把某个地址写死成特例。
    by_agent = "openai-compatible" if str(payload.get("agent_id") or "").strip() else ""
    policy_id = str(payload.get("policy_id") or vendor.get("policy_id")
                    or by_agent or provider_policies.DEFAULT_POLICY).strip()
    if policy_id not in provider_policies.POLICIES:
        raise provider_store.StoreError(f"未知的接口协议：{policy_id}")
    key = str(payload.get("key") or "").strip()
    auth = payload.get("auth") if isinstance(payload.get("auth"), dict) else {}
    if not auth and vendor:
        auth = dict(vendor.get("auth") or {})
    mode = str(auth.get("mode") or ("none" if not key else "header")).strip().lower()
    if mode not in provider_store.VALID_AUTH_MODES:
        raise provider_store.StoreError("认证方式只能是 header / query / none")
    draft = {
        "id": "wizard-draft",
        "label": str(payload.get("label") or "自定义接口").strip()[:60],
        "base": base,
        "policy_id": policy_id,
        # 接线偏好随厂商预设带出来（协议草稿 / 只读探测端点）。自定义接口可以直接
        # 在表单里给，等价于「这家不在预设表里，我自己声明」。
        "protocols": (payload.get("protocols")
                      if isinstance(payload.get("protocols"), dict)
                      else dict(vendor.get("protocols") or {})),
        "probe_path": str(payload.get("probe_path") or vendor.get("probe_path") or ""),
        "auth": {
            "mode": mode,
            "header": str(auth.get("header") or "Authorization")[:64],
            "prefix": str(auth.get("prefix") if auth.get("prefix") is not None else "Bearer "),
            "query": str(auth.get("query") or "api_key")[:64],
            "env": str(auth.get("env") or "")[:80],
        },
        "headers": dict(payload.get("headers") or {}),
    }
    return draft, key, policy_id


def _with_saved_agent(payload: dict[str, Any]) -> dict[str, Any]:
    """可选的 `agent_id`：用已存助手补齐地址与 Key（只补空着的字段）。

    设置 →「AI 助手」里点「拉取模型」时，Key 早就存在服务端，前端拿不到明文，
    表单里的 Key 框是空的。不带这一步，编辑一条存过 Key 的助手就只能得到 401。
    取到的明文只活在**这一次**请求的 payload 里：不写盘、不回传、不进日志，
    与「草稿不落盘」是同一条边界（见模块头三条）。
    """
    aid = str(payload.get("agent_id") or "").strip()
    if not aid:
        return dict(payload)
    try:
        agent = agent_store.get_agent(aid, raw=True) or {}
    except Exception:  # noqa: BLE001 - 助手表读坏了不该拦住手填凭据那条路
        return dict(payload)
    out = dict(payload)
    if not str(out.get("key") or "").strip():
        out["key"] = str(agent.get("_key") or "")
    if not str(out.get("base") or "").strip():
        out["base"] = str(agent.get("base_url") or "")
    return out


def _short_id(label: str) -> str:
    """显示名可能是中文，连接 id 必须是合法英文；同名时加序号，不覆盖旧连接。"""
    slug = re.sub(r"[^a-z0-9]+", "-", str(label or "").lower()).strip("-")[:18]
    tail = format(int(time.time() * 1000) % (36 ** 5), "05x")
    base = ("custom-" + slug + "-" if slug else "custom-") + tail
    hit = base
    n = 1
    while provider_store.provider_of(hit) is not None:
        hit = f"{base}-{n}"
        n += 1
    return hit


def _probe_path(payload: dict[str, Any], draft: dict[str, Any], policy_id: str) -> str:
    """表单填的 → 厂商预设带的 → 策略里的 GET 探测 → `/models`。判定只有一份
    （`provider_policies.probe_path`），连接页的「测试连接」用的是同一个。"""
    given = str(payload.get("path") or "").strip()
    if given:
        return given
    return provider_policies.probe_path(policy_id, str(draft.get("probe_path") or ""))


def _model_rows(payload: dict[str, Any], policy_id: str = "") -> list[dict[str, Any]]:
    raw = payload.get("models")
    if not isinstance(raw, list) or not raw:
        raise provider_store.StoreError("至少启用一个模型再添加厂商")
    # 厂商预设里同名型号的动作声明（按文档核对过的图生图 / 参考生图 / 参考生视频）
    # 必须随行落盘：只写 capability 的话，出站时会按分类推导成「文生图 / 文生视频」，
    # 用户在接入页看到的全是同一个模式（2026-12-10）。
    vendor_id = str(payload.get("vendor_id") or "").strip().lower()
    declared = vendor_catalog.declared_models(vendor_id) if vendor_id else {}
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in raw[:60]:
        if not isinstance(row, dict):
            continue
        # 厂商型号名区分大小写（a2afans 的 `Image 2.5 Sunburst` 写成小写就是另一个
        # 型号，上游会 404）。所以：**登记 id 小写规范化，协议里的真实名字原样保留**。
        real = str(row.get("name") or "").strip()
        if not real or real.lower() in seen:
            continue
        safe = re.sub(r"[^a-z0-9._-]+", "-", real.lower()).strip("-")[:100]
        if not safe:
            raise provider_store.StoreError(f"模型 ID 不合法：{real}")
        cap = str(row.get("capability") or guess_capability(
            real, policy_id, row.get("endpoints") or ())).strip()
        if cap not in provider_store.VALID_CAPABILITIES:
            raise provider_store.StoreError(f"模型能力不合法：{cap}")
        # 两轴标准（2026-11-26）：用途 + 能力。没给就按分类推，绝不留空让它在
        # 「AI 助手」和「画布生成」两边都查不到。
        kinds = domains.normalize_kinds(row.get("kinds")) or (
            list(domains.DOMAIN_IDS) if cap == "multimodal" else [cap])
        uses = domains.normalize_uses(row.get("uses")) or domains.uses_of(
            {"capability": cap, "kinds": kinds})
        seen.add(real.lower())
        item = {"name": safe, "real": real,
                "label": str(row.get("label") or real).strip()[:80],
                "capability": cap, "kinds": kinds, "uses": uses,
                # 能处理的模态：对话模型勾「图片」＝能看图，助手读图判定读它；
                # 生成用途下它同时是产物，连接按领域筛选也读这份汇总。
                "domains": kinds}
        hit = declared.get(real.lower()) or {}
        hit_caps = hit.get("capabilities") or {}
        hit_ops = ops_def.normalize(hit_caps.get("ops"))
        if hit_ops:
            item["capabilities"] = {"ops": hit_ops, "declared": True,
                                    "source": "plugin", "ops_source": "plugin",
                                    **{key: hit_caps[key]
                                       for key in ("maxImageReferences", "maxVideoReferences",
                                                   "durations", "roles")
                                       if key in hit_caps}}
        out.append(item)
    if not out:
        raise provider_store.StoreError("没有可启用的模型")
    return out


@router.post("/api/provider-wizard/test")
def wizard_test(payload: dict = Body(default={})):
    """验证连接：打策略声明的只读端点（默认 `/models`），不扣费、不落盘。"""
    try:
        draft, key, policy_id = _draft(_with_saved_agent(payload))
    except ERRORS as exc:
        _bad(exc)
    result = model_protocol.probe(draft, _probe_path(payload, draft, policy_id), "GET", key)
    result.pop("raw", None)
    result.pop("models", None)       # 拉目录是另一个按钮的事，别混在一起
    return result


@router.post("/api/provider-wizard/catalog")
def wizard_catalog(payload: dict = Body(default={})):
    """拉取模型清单：同样只读、不落盘，型号能力只给建议值。

    除了模型接入向导，设置 →「AI 助手」的「拉取模型」也走这条（多带一个
    `agent_id` 以便复用服务端已存的 Key）。两处共用同一份探测与分类，不再各写一套。
    """
    payload = _with_saved_agent(payload)
    try:
        draft, key, policy_id = _draft(payload)
    except ERRORS as exc:
        _bad(exc)
    path = _probe_path(payload, draft, policy_id)
    result = model_protocol.probe(draft, path, "GET", key)
    result.pop("raw", None)
    if not result.get("ok"):
        return {"ok": False, "reason": result.get("reason") or "拉取失败", "models": []}
    names = [str(m).strip() for m in (result.get("models") or []) if str(m).strip()][:200]
    models = vendor_catalog.classify(names, group=vendor_catalog.group_of(policy_id),
                                     metas=result.get("meta") or {})
    return {"ok": True, "status": result.get("status"),
            "latency_ms": result.get("latency_ms"), "policy_id": policy_id,
            "models": models, "count": len(models)}


@router.post("/api/provider-wizard/commit")
def wizard_commit(payload: dict = Body(default={})):
    """一次落盘：连接 + Key + 勾选的模型 + 目录来源。

    `vendor_id`（来自内置厂商预设）决定连接 id：用厂商 id 而不是随机串，模型 id
    才会是稳定的 `a2afans/image-2`，换台机器导入画布也不串。同一家已经建过连接
    就回 409——自动加序号会让「我改的是哪一条」变成猜谜。
    """
    try:
        draft, key, policy_id = _draft(payload)
        rows = _model_rows(payload, policy_id)
        if not key and policy_id not in NO_KEY_POLICIES and draft["auth"]["mode"] != "none":
            raise provider_store.StoreError("这个协议需要 API Key")
        vendor_id = str(payload.get("vendor_id") or "").strip().lower()
        if vendor_id:
            pid = provider_store.clean_id(vendor_id, "连接 id")
            if provider_store.provider_of(pid) is not None:
                raise HTTPException(
                    status_code=409,
                    detail=f"这条厂商已经有一份连接（{pid}）。要改就在列表里点「编辑」；"
                           "另建一份请用「自定义接口」。")
            label = str(payload.get("label") or draft["label"]).strip()[:60]
        else:
            pid = _short_id(draft["label"])
            label = draft["label"]
        # 连接覆盖哪些领域：表单优先，其次按厂商预设补——应用页与画布按领域挑厂商，
        # 这里空着会让新连接在「图片」筛选里消失（看起来像没建成）。
        preset = vendor_catalog.get(vendor_id) or {}
        domains = payload.get("domains")
        if not isinstance(domains, list) or not domains:
            domains = preset.get("domains") or []
        provider_store.upsert_provider({
            "id": pid, "label": label, "base": draft["base"],
            "policy_id": policy_id, "enabled": True,
            "auth": draft["auth"], "headers": draft["headers"],
            "notes": str(payload.get("notes") or "")[:400],
            "domains": domains,
            "protocols": draft["protocols"], "probe_path": draft["probe_path"],
        })
        if key:
            provider_store.set_key(pid, key)
        # 型号级的协议声明（厂商预设里逐个型号写的）优先于「按能力」那一层：
        # 同一家既有 /v1/videos 又有 /v1/video/generations 时，只有型号名能分清。
        by_model = {str(m.get("name") or ""): str(m.get("protocol") or "")
                    for m in (preset.get("models") or [])}
        for row in rows:
            starter = model_protocol.starter_contract(
                policy_id, row["real"], draft,
                capability=row["capability"], preset=by_model.get(row["real"], ""))
            record = {
                # id 走规范化 slug；name 留厂商真实型号名（`Qwen/Qwen3-8B` 这种带 / 的
                # 名字进不了 id，但上游只认它，所以两者必须分开存）。
                "id": f"{pid}/{row['name']}", "provider": pid,
                "name": row["real"], "label": row["label"],
                "capability": row["capability"], "enabled": True,
                # 用途 + 能力一起落：只落主产物的话，界面上「这条能不能进助手」
                # 又要靠汇总推，推错就是「对话里选了生图模型」。
                "kinds": row["kinds"], "uses": row["uses"],
                "domains": row["domains"],
                "protocol": starter["protocol"], "params": starter["params"],
            }
            if row.get("capabilities"):   # 厂商按文档声明的动作，原样落盘
                record["capabilities"] = row["capabilities"]
            provider_store.upsert_model(record)
        # 目录来源如实标注：内置候选 / 手工登记的型号不能冒充「厂商目录已验证」
        all_ids = [str(m.get("name") or m.get("id") or "")
                   for m in (payload.get("catalog") or []) if isinstance(m, dict)]
        all_ids = [name for name in all_ids if name][:200]
        if str(payload.get("catalog_source") or "") == "remote" and all_ids:
            provider_store.record_catalog(pid, all_ids, source="remote")
        else:
            provider_store.record_catalog(
                pid, [r["real"] for r in rows], source="static_unverified",
                warning=str(payload.get("catalog_warning") or "").strip()
                        or "型号来自内置预设或手工登记，尚未向厂商验证权限")
    except ERRORS as exc:
        _bad(exc)
    return {"ok": True, "provider": provider_store.public_provider(
                provider_store.provider_of(pid) or {}),
            "models": provider_store.models(pid), "count": len(rows)}
