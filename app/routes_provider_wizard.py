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


def guess_capability(name: str, policy_id: str = "", endpoints=(),
                     modalities=()) -> str:
    """推导型号能力。**分类器只有一份**（`capability.guess_capability`）。

    以前这里自带走一份 `CAP_HINTS`，与目录采纳那份的判定不一致：同一个
    `vidu2.5-pro-fast` 在弹窗里是视频、落盘后变图片，两边都不报错。现在统一：
    上游端点 → 上游模态 → 型号名强语义 → 连接领域 → 策略分组兜底
    （2026-12-23：只认端点时没报端点的目录整表同一个标签）。
    """
    group = vendor_catalog.group_of(policy_id)
    return capability.guess_capability(endpoints=endpoints, group=group,
                                       name=name, modalities=modalities)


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
    vendor_id = str(payload.get("vendor_id") or "").strip()
    vendor = vendor_catalog.get(vendor_id) or {}
    if vendor_id and not vendor:
        # 未知 vendor_id 不许冒充厂商建连接：此前按 generic-rest 落一条
        # id 同名的连接、型号全套 /v1/generate，用户以为装了这家插件。
        raise provider_store.StoreError(
            f"厂商 {vendor_id} 不在预设清单里（插件没装或已停用）。"
            "先到插件页安装/启用对应厂商插件，或改用「自定义接口」手填地址")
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
    # 没填 Key 不许自动变 none：那会绕过 commit 的「需要 API Key」检查，
    # 落一条免鉴权连接（2026-12-23 P1-4）。默认 header，Key 后补也认；
    # 真免 Key 的策略/厂商预设在 commit 处按声明放行。
    mode = str(auth.get("mode") or "header").strip().lower()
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


MODEL_ROW_LIMIT = 60


def _model_rows_meta(payload: dict[str, Any], policy_id: str = "") -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """勾选行 → 落盘行 + 明示信息（截断 / 改名 / 重复）。

    以前三件事全静默：slug 撞名后者覆盖前者（count 还报 2）、超过 60 个
    直接截掉、重复行无声丢弃（2026-12-23 P1-3）。现在撞名改名加后缀，
    截断与重复逐条回报，count 只报真落盘数。
    """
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
    taken_slugs: list[str] = []
    info: dict[str, Any] = {"requested": 0, "truncated": [], "renamed": [],
                            "duplicates": []}
    for row in raw:
        if not isinstance(row, dict):
            continue
        # 厂商型号名区分大小写（a2afans 的 `Image 2.5 Sunburst` 写成小写就是另一个
        # 型号，上游会 404）。所以：**登记 id 小写规范化，协议里的真实名字原样保留**。
        real = str(row.get("name") or "").strip()
        if not real:
            continue
        info["requested"] += 1
        if real.lower() in seen:
            info["duplicates"].append(real)
            continue
        if len(out) >= MODEL_ROW_LIMIT:
            info["truncated"].append(real)
            continue
        # slug 与目录采纳同一口径（capability.slug，40 字上限）；撞名加 -2/-3
        # 改名，绝不覆盖已勾选的另一条（`A B` 与 `A-B` 是两个型号）。
        naive = capability.slug(real)
        safe = capability.unique_slug(real, taken_slugs)
        if safe != naive:
            info["renamed"].append({"name": real, "from": naive, "to": safe})
        hit = declared.get(real.lower()) or {}
        cap = str(row.get("capability") or "").strip().lower()
        if cap not in provider_store.VALID_CAPABILITIES:
            # 声明能力优先于猜：目录行没带 capability 时按厂商声明定，
            # 再退到端点/模态/名字启发。
            kinds_hint = [str(x).strip().lower() for x in (hit.get("kinds") or [])]
            cap = (str(hit.get("capability") or "").strip().lower()
                   or (kinds_hint[0] if kinds_hint else "")
                   or guess_capability(real, policy_id, row.get("endpoints") or (),
                                       row.get("output_modalities")
                                       or row.get("modality") or ()))
        if cap not in provider_store.VALID_CAPABILITIES:
            raise provider_store.StoreError(f"模型能力不合法：{cap}")
        # 两轴标准（2026-11-26）：用途 + 能力。没给就按分类推，绝不留空让它在
        # 「AI 助手」和「画布生成」两边都查不到。
        kinds = domains.normalize_kinds(row.get("kinds")) or (
            list(domains.DOMAIN_IDS) if cap == "multimodal" else [cap])
        uses = domains.normalize_uses(row.get("uses")) or domains.uses_of(
            {"capability": cap, "kinds": kinds})
        seen.add(real.lower())
        taken_slugs.append(safe)
        item = {"name": safe, "real": real,
                "label": str(row.get("label") or real).strip()[:80],
                "capability": cap, "kinds": kinds, "uses": uses,
                # 能处理的模态：对话模型勾「图片」＝能看图，助手读图判定读它；
                # 生成用途下它同时是产物，连接按领域筛选也读这份汇总。
                "domains": kinds}
        hit_caps = hit.get("capabilities") or {}
        hit_ops = ops_def.normalize(hit_caps.get("ops"))
        if hit_ops:
            item["capabilities"] = {"ops": hit_ops, "declared": True,
                                    "source": "plugin", "ops_source": "plugin",
                                    **{key: hit_caps[key]
                                       for key in ("maxImageReferences", "maxVideoReferences",
                                                   "durations", "roles")
                                       if key in hit_caps}}
        # 型号级协议随行带到 commit（声明 protocol/contract），与采纳同口径。
        proto_name = str(row.get("protocol") or hit.get("protocol")
                         or hit.get("contract") or "").strip()
        if proto_name:
            item["protocol_name"] = proto_name
        if isinstance(hit.get("params"), dict) and hit["params"]:
            item["declared_params"] = hit["params"]
        out.append(item)
    if not out:
        raise provider_store.StoreError("没有可启用的模型")
    info["accepted"] = len(out)
    info["truncated_count"] = len(info["truncated"])
    return out, info


def _model_rows(payload: dict[str, Any], policy_id: str = "") -> list[dict[str, Any]]:
    return _model_rows_meta(payload, policy_id)[0]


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
    all_names = [str(m).strip() for m in (result.get("models") or []) if str(m).strip()]
    vendor_id = str(payload.get("vendor_id") or "").strip().lower()
    hints = vendor_catalog.declared_models(vendor_id) if vendor_id else {}
    rows = vendor_catalog.rank_chat_models(
        vendor_catalog.classify(all_names, group=vendor_catalog.group_of(policy_id),
                                metas=result.get("meta") or {}, hints=hints)
    )
    # 侧重：声明过用途的型号排最前，其余按对话推荐序；只展示前 200 个也不挤掉声明型号
    rows.sort(key=lambda row: 0 if row.get("declared") else 1)
    recommended = vendor_catalog.pick_latest_chat(rows)
    models = rows[:200]  # 列表只展示前 200 个；all_names 原样回传，建连接时据此记完整目录
    truncated = len(rows) - len(models)
    return {"ok": True, "status": result.get("status"),
            "latency_ms": result.get("latency_ms"), "policy_id": policy_id,
            "models": models, "all_names": all_names, "count": len(models),
            "total": len(all_names), "total_count": len(all_names),
            "truncated": truncated > 0, "truncated_count": truncated,
            "warning": (f"目录共 {len(all_names)} 个型号，列表只显示前 200 个（声明过用途的优先），其余 {truncated} 个未显示（仍记入目录，可手填型号名添加）" if truncated > 0 else ""),
            "recommended_chat": recommended}


@router.post("/api/provider-wizard/commit")
def wizard_commit(payload: dict = Body(default={})):
    """一次落盘：连接 + Key + 勾选的模型 + 目录来源。

    `vendor_id`（来自内置厂商预设）决定连接 id：用厂商 id 而不是随机串，模型 id
    才会是稳定的 `a2afans/image-2`，换台机器导入画布也不串。同一家已经建过连接
    就回 409——自动加序号会让「我改的是哪一条」变成猜谜。
    """
    try:
        draft, key, policy_id = _draft(payload)
        rows, rows_info = _model_rows_meta(payload, policy_id)
        # 无 Key 放行只认声明：免 Key 策略（本地/通用）、厂商预设 auth=none、
        # 或声明了环境变量名。表单把 mode 改成 none 不能绕过（P1-4）。
        preset_auth = ((vendor_catalog.get(str(payload.get("vendor_id") or "")) or {})
                       .get("auth") or {})
        key_optional = (policy_id in NO_KEY_POLICIES
                        or str(preset_auth.get("mode") or "") == "none"
                        or bool(str(draft["auth"].get("env") or "").strip()))
        if not key and not key_optional:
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
                capability=row["capability"],
                preset=(row.get("protocol_name") or by_model.get(row["real"], "")))
            # 声明参数档位覆盖 starter 通用声明（与采纳同口径）
            if isinstance(row.get("declared_params"), dict):
                merged_params = dict(starter.get("params") or {})
                for pkey, decl in row["declared_params"].items():
                    if isinstance(decl, dict):
                        merged_params[str(pkey)] = decl
                starter["params"] = merged_params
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
        all_ids = [str(m.get("name") or m.get("id") or "")
                   for m in (payload.get("catalog") or []) if isinstance(m, dict)]
        all_ids = list(dict.fromkeys(name for name in all_ids if name))
        if str(payload.get("catalog_source") or "") == "remote" and all_ids:
            cat_note = "" if str((provider_policies.get(policy_id).get("catalog") or {}).get("source") or "") == "remote" else "清单来自厂商目录接口，这家未声明官方目录，未列出的型号可手动填写"
            provider_store.record_catalog(pid, all_ids, source="remote", warning=cat_note)
        else:
            provider_store.record_catalog(
                pid, [r["real"] for r in rows], source="static_unverified",
                warning=str(payload.get("catalog_warning") or "").strip()
                        or "型号来自内置预设或手工登记，尚未向厂商验证权限")
    except ERRORS as exc:
        _bad(exc)
    warnings = []
    if rows_info["truncated_count"]:
        warnings.append(
            f"勾选了 {rows_info['requested']} 个型号，单次最多添加 "
            f"{MODEL_ROW_LIMIT} 个，其余 {rows_info['truncated_count']} 个未添加"
            "（建好后到连接里「拉目录」继续采纳）")
    if rows_info["renamed"]:
        warnings.append("型号 id 撞名已改名：" + "、".join(
            f"{r['name']} → {r['to']}" for r in rows_info["renamed"][:5]))
    if rows_info["duplicates"]:
        warnings.append(f"重复勾选已跳过 {len(rows_info['duplicates'])} 个")
    return {"ok": True, "provider": provider_store.public_provider(
                provider_store.provider_of(pid) or {}),
            "models": provider_store.models(pid), "count": len(rows),
            "requested_count": rows_info["requested"],
            "truncated": rows_info["truncated"],
            "truncated_count": rows_info["truncated_count"],
            "renamed": rows_info["renamed"],
            "duplicates": rows_info["duplicates"],
            "warning": "；".join(warnings)}
