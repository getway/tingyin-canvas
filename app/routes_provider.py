# -*- coding: utf-8 -*-
"""厂商 / 模型目录 / 协议预览的 HTTP 门面。

这一层只做三件事：
1. 把 `provider_store` 的结果按前端契约包成响应；
2. **守住 Key**：任何出口都不带明文，写 Key 用单独端点；
3. 把协议校验的错误原样翻成人话（400 + detail），前端直接弹。

约定与 `routes_agent.py` 一致：配置类错误一律 400，找不到一律 404，
不把 `ValueError` 漏成 500 堆栈。

**为什么前缀是 `/api/model-providers` 而不是 `/api/providers`**：后者已经被画布
占用，契约是 `{"providers": []}`（提示词模型下拉，本版本恒空），改它会同时破坏
`h3-canvas.js` 与 `test_core` 里的断言。新能力另起一条路径，旧契约一字不动。
"""
from __future__ import annotations

from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Body, HTTPException
from fastapi.responses import Response

from . import (capability, capability_profile, catalog_rank, domains, model_draft,
               model_protocol, ops, provider_export, provider_policies, provider_store,
               secrets_store, vendor_catalog)

router = APIRouter()
ERRORS = (provider_store.StoreError, model_protocol.ProtocolError,
          secrets_store.SecretError)


def _bad(exc: Exception) -> None:
    raise HTTPException(status_code=400, detail=str(exc)) from exc


# --------------------------------------------------------------------- 连接

@router.get("/api/model-providers")
def list_providers():
    """三张表的对外视图：连接 + 模型 + 策略 + 计数。永远不含明文凭据。

    每条连接补一份 `vendor`（名字 / 图标 / 角标 / 排序权重）：接入页要按厂商预设的
    `order` 排队（常用、低价渠道置顶），也直接把「低价渠道」这类角标画在连接卡上——
    连接 id 与厂商 id 同名是既有约定（向导落盘就是这么写的），查一次即可。
    """
    data = provider_store.summary()
    rows = []
    for pos, row in enumerate(data["providers"]):
        vendor = vendor_catalog.get(str(row.get("id") or "")) or {}
        row = dict(row)
        row["vendor"] = {
            "label": str(vendor.get("label") or ""),
            "icon": str(vendor.get("icon_url") or ""),
            "badges": vendor.get("badges") or [],
            "order": int(vendor.get("order") or 0),
        }
        rows.append((row["vendor"]["order"], pos, row))
    rows.sort(key=lambda item: (item[0], item[1]))
    data["providers"] = [item[2] for item in rows]
    return data


@router.get("/api/model-providers/policies")
def list_policies():
    return {"policies": provider_policies.summarizes(),
            "default": provider_policies.DEFAULT_POLICY}


@router.get("/api/model-providers/vocab")
def provider_vocab():
    """下拉选项的唯一真相。

    前端如果自己抄一份 `["image","video",...]`，后台加一个能力就得记得改两个地方，
    漏改的表现是「新能力在界面上选不到」，而且不会报错——最难查的那类。
    认证方式也一并给出，省得前端猜 `header/query/none` 三个词的写法。
    """
    return {"capabilities": list(provider_store.VALID_CAPABILITIES),
            "billings": list(provider_store.VALID_BILLING),
            "auth_modes": ["header", "query", "none"],
            # 动作清单也从这里出：前端不许再抄一份 op 名字与中文名
            "ops": ops.catalog(),
            "roles": [{"role": key, "label": value, "accept": ops.ROLE_ACCEPT.get(key, "image")}
                      for key, value in ops.ROLE_LABELS.items()],
            # 用途（对话 / 生成）的词表也从这里出：模型保存表单里的两个勾选项
            # 和模型卡上的「对话 · 生成」徽标，读的都是这一份。
            "uses": provider_store.use_catalog(),
            # 领域（图片/文本/视频/音频）与「多模态可选类型」的分组，全部来自
            # domains.py 那一份数据：接入页只负责渲染，不自己维护一张分类表。
            "domains": domains.catalog()}


@router.get("/api/model-providers/capability-profiles")
def capability_profiles():
    """内置 ComfyUI 的能力画像（只读）。

    放在 `/api/model-providers/` 下是因为它和「模型接入」回答同一个问题：
    这个模型到底能干什么。改动只改 `workflows/_spec/capability_profiles.json`，
    不提供写接口——画像属于随版本分发的配置，用户要覆盖就写 `capabilities.ops`。
    """
    return capability_profile.catalog()


@router.post("/api/model-providers")
def create_provider(payload: dict = Body(default={})):
    try:
        return {"provider": provider_store.upsert_provider(payload)}
    except ERRORS as exc:
        _bad(exc)


# ------------------------------------------------------- 厂商预设（新建连接向导）
# 只读一条：厂商清单本身是配置（`workflows/_spec/vendors.json`），落盘仍然只有
# `/api/provider-wizard/commit` 那一条路。路径声明在 `/{provider_id}` 系列之前：
# 路径里出现 "vendors" 时不该被当成某个连接 id 去查。

@router.get("/api/model-providers/vendors")
def list_vendors():
    """厂商清单：内置表与已装插件合并后的结果，按 mtime / 插件清单重读。

    内置表只放 AI 助手默认的三家对话厂商（智谱 / MiniMax / DeepSeek），其余靠插件；
    带进来的厂商，一条都没有时前端仍会摆「自定义接口」。
    """
    return vendor_catalog.catalog()


@router.put("/api/model-providers/{provider_id}")
def update_provider(provider_id: str, payload: dict = Body(default={})):
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    try:
        return {"provider": provider_store.upsert_provider(payload, provider_id)}
    except ERRORS as exc:
        _bad(exc)


@router.delete("/api/model-providers/{provider_id}")
def delete_provider(provider_id: str, cascade: bool = False):
    """`cascade=1` 表示连同这条连接下的模型一起删（界面确认框会写明台数）。
    不带时为老口径：还有模型就 400，让调用方先自己摘。"""
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    try:
        return provider_store.remove_provider(provider_id, cascade=cascade)
    except ERRORS as exc:
        _bad(exc)


@router.post("/api/model-providers/{provider_id}/key")
def set_provider_key(provider_id: str, payload: dict = Body(default={})):
    """设置/清除凭据。**入参是明文，出参永远不含明文。**

    `key` 传 `__clear__` 表示删除（与助手侧同一哨兵）。空串也当作删除，
    避免「点了保存但没填」把旧 Key 悄悄洗成空值。
    """
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    value = payload.get("key")
    if value is None:
        raise HTTPException(status_code=400, detail="缺少 key 字段（清除请传 __clear__）")
    try:
        return {"provider": provider_store.set_key(provider_id, str(value))}
    except ERRORS as exc:
        _bad(exc)


@router.post("/api/model-providers/{provider_id}/test")
def test_provider(provider_id: str, payload: dict = Body(default={})):
    """测试连接：打连接声明的只读端点（默认 `/models`），可用 body.path 改。"""
    provider = provider_store.provider_of(provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    path = str(payload.get("path") or "").strip() or provider_policies.probe_path(
        str(provider.get("policy_id") or ""), str(provider.get("probe_path") or ""))
    result = model_protocol.probe(provider, path, "GET", provider_store.key_of(provider))
    result.pop("raw", None)  # 响应体可能很大，也可能含账号信息，不回前端
    return result


@router.post("/api/model-providers/{provider_id}/catalog/refresh")
def refresh_catalog(provider_id: str, payload: dict = Body(default={})):
    """刷新目录。拉失败**不会**显示成成功——按策略落 keep_last / static_unverified。

    `catalog.source` 说的是「目录从哪来」，不是「能不能拉」。以前按它一刀切：
    策略标 `static` 就直接回「这个连接没有目录接口」，连试都不试——于是同一家厂商
    在建连接时（向导按 `probe_path` 打）能拉到型号，加第二个型号时却拉不到，
    界面只剩空勾选，只能手抄型号名（2026-12-12 用户口径：「最初新建的时候能拉模型，
    为什么现在不行了」）。

    现在只判「有没有可打的只读端点」，用的是与「测试连接」同一份判定
    （`provider_policies.probe_path`：连接声明的 `probe_path` → 策略的 GET 探测 →
    `/models`）。真拉到了才记 `remote`；端点回 200 但没有型号清单（拿 `/` 当目录的
    那种）算**没拉到**，按策略落兜底并写明原因——不许拿一份空清单冒充已验证。
    """
    provider = provider_store.provider_of(provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    policy = provider_policies.get(str(provider.get("policy_id") or ""))
    path = str(payload.get("path") or "").strip() or provider_policies.probe_path(
        str(provider.get("policy_id") or ""), str(provider.get("probe_path") or ""))
    probe = model_protocol.probe(provider, path, "GET", provider_store.key_of(provider))
    if not probe.get("ok"):
        return {"catalog": provider_store.catalog_result(
            provider_id, fetched=None, error=str(probe.get("reason") or "拉取失败"))}
    models = [m for m in (probe.get("models") or [])]
    if not models:
        return {"catalog": provider_store.catalog_result(
            provider_id, fetched=None,
            error=f"{path} 没有返回型号清单（这个端点可能不是目录接口）")}
    # 策略没声明「目录来自厂商」时补一句实话：清单是拉到的，但不保证覆盖全部产物
    # （视频类接口的 /models 往往只有对话模型）。
    note = ""
    if str((policy.get("catalog") or {}).get("source") or "") != "remote":
        note = (f"清单来自 {path}；这家没有声明官方目录接口，列出来的不一定覆盖全部产物类型，"
                "没出现的型号手动填即可")
    # 目录里带的窗口 / 输出上限一起落盘：采纳型号时写进模型行，助手预算就不用
    # 按模型名猜（猜不出来的只能按 32K 保守估，等于把 128K 的模型当 32K 用）。
    return {"catalog": provider_store.catalog_result(
        provider_id, fetched=models, meta=probe.get("meta") or {}, note=note)}


@router.get("/api/model-providers/{provider_id}/catalog")
def get_catalog(provider_id: str):
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    return {"catalog": provider_store.catalog_of(provider_id)}


@router.get("/api/model-providers/{provider_id}/catalog/entries")
def catalog_entries(provider_id: str):
    """导入面板的展示数据：按「低价优质」排好序，每条带说明与起价。

    为什么不塞进 `summary()`：一条连接的目录动辄四五百个型号（实测 456），
    给每个连接都算一遍说明与分数，会让「打开接入页」变成几万次字符串拼接。
    界面展开某条连接时再问这一次就够。
    """
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    rows = catalog_rank.entries_for(provider_id)
    return {"entries": rows,
            "recommended": [row["name"] for row in rows if row.get("recommended")],
            "suggested": [row["name"] for row in rows if row.get("suggested")],
            "count": len(rows)}


@router.post("/api/model-providers/{provider_id}/catalog/adopt")
def adopt_catalog(provider_id: str, payload: dict = Body(default={})):
    """把目录里的型号一键变成模型：**先预演，确认才落盘**。

    为什么需要这条：目录给的是厂商的显示名（`Image 2.5 Sunburst`、`Image-2.5-Sunburst-原生API`），
    而模型 id 只允许 `[a-z0-9._-]`，手填必被拒——这就是「目录里有 5 个型号、模型 0 个」的由来。
    这里做三件事：id 规范化、产物分类按名字/策略分组猜、动作先按分类推导并标 `declared=false`。

    `apply` 默认 false：只回预演清单（每个型号的 id / 分类 / 动作 / 是否已存在），
    与 `workflow-exchange` 的 `dry_run`、插件包的 `inspect_zip` 同一个口径。
    """
    provider = provider_store.provider_of(provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    policy = provider_policies.get(str(provider.get("policy_id") or ""))
    group = str((policy.get("menu") or {}).get("group") or "")
    listed = [str(item) for item in (provider_store.catalog_of(provider_id).get("models") or [])]
    wanted = payload.get("names")
    if wanted in (None, "", "*") or wanted == ["*"]:
        names = listed
    elif isinstance(wanted, list):
        # 只认目录里真有的名字：前端拼错一个字就造出一个永远拉不到的幽灵模型
        names = [name for name in (str(item).strip() for item in wanted) if name in listed]
    else:
        raise HTTPException(status_code=400, detail="names 要么是型号名数组，要么是 *")
    existing_rows = provider_store.models(provider_id)
    existing = [str(item.get("id") or "").split("/", 1)[-1]
                for item in existing_rows]
    existing_names = [str(item.get("name") or "") for item in existing_rows]
    # 连接的领域声明也参与分类兜底：只声明「图片」的连接，目录里出现没有语义的
    # 型号名（Demo Gamma / m1）时不该被策略分组兜成对话（2026-11-26 实测）。
    # 厂商预设里同名型号的动作必须带过来：那是按厂商文档核对过的（图生图 /
    # 参考生图 / 参考生视频），丢了就只剩「按分类推导」的文生图 / 文生视频。
    preset = vendor_catalog.get(str(provider.get("id") or provider_id)) or {}
    presets = {str(m.get("name") or "").strip(): m for m in (preset.get("models") or [])}
    # 插件声明过的型号（含还没登记过的）才带着按文档核对的动作；内置厂商表里的候选
    # 没有能力声明，合并进去也不会覆盖推导值。
    presets.update(vendor_catalog.declared_models(str(provider.get("id") or provider_id)))
    plan = capability.adopt_plan(names, existing, provider=provider_id, group=group,
                                 domains=provider.get("domains") or [], presets=presets,
                                 existing_names=existing_names,
                                 metas=provider_store.catalog_of(provider_id).get("meta") or {})
    if not plan:
        return {"plan": [], "added": [], "skipped": [], "failed": [],
                "note": "目录里没有可加的型号：先拉一次目录，或检查型号名是否被目录收录"}
    if not bool(payload.get("apply")):
        return {"plan": plan, "dry_run": True, "added": [],
                "skipped": [item["id"] for item in plan if item.get("exists")], "failed": []}
    added: list[str] = []
    skipped: list[str] = []
    failed: list[dict] = []
    # 目录里带的窗口元数据：采纳时一并落库，省得用户再手填一遍。
    meta = provider_store.catalog_of(provider_id).get("meta") or {}
    for item in plan:
        if item.get("exists"):
            skipped.append(item["id"])
            continue
        try:
            # 只写 id/分类会造出跑不起来的空壳：列表「0 参数」、详情页没提示词框、
            # 运行报「submit.path 不能为空」。按策略补一份最小可跑契约再落盘。
            # 型号级协议必须与向导首建同口径带上（preset=）：此前采纳不传，
            # ZZ Seedance 被套 task-video、A2A 全套 /v1/generate、ToAPIs/方舟
            # 参考型降级成普通型（2026-12-23 P0-1）。
            _nm = str(item.get("name") or "").strip()
            preset_row = (presets.get(_nm) or presets.get(_nm.lower())
                          or presets.get(_nm.split("/")[-1].strip().lower()) or {})
            starter = model_protocol.starter_contract(
                str(provider.get("policy_id") or ""), item["name"], provider,
                capability=str(item.get("capability") or ""),
                preset=str(item.get("protocol_name")
                           or preset_row.get("protocol")
                           or preset_row.get("contract") or ""))
            # 厂商插件按文档核对过的参数必须带过来（与上面 `capabilities.ops` 同一条
            # 口径）：starter 只给「这条协议大概会用到哪几个字段」的通用声明（清晰度是
            # 自由文本、输出格式是自由文本），插件里有档位表就不用猜。2026-12-10 用户
            # 截图里「清晰度 / 输出格式 = 按模板默认」的空输入框就是这条丢了。
            params = dict(starter.get("params") or {})
            for key, decl in (preset_row.get("params") or {}).items():
                if isinstance(decl, dict):
                    params[str(key)] = decl
            if params:
                starter["params"] = params
            extra = meta.get(str(item.get("name") or "")) or {}
            provider_store.upsert_model({**item, "provider": provider_id,
                                         **starter, **extra})
            added.append(item["id"])
        except ERRORS as exc:   # 一条失败不影响其余（型号名冲突等），逐条回报
            failed.append({"id": item["id"], "error": str(exc)})
    return {"plan": plan, "added": added, "skipped": skipped, "failed": failed,
            "added_count": len(added), "skipped_count": len(skipped),
            "failed_count": len(failed)}


# --------------------------------------------------------------------- 模型

@router.get("/api/model-providers/{provider_id}/models")
def list_models(provider_id: str):
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    return {"models": provider_store.models(provider_id)}


@router.post("/api/model-providers/{provider_id}/models/draft")
def draft_model(provider_id: str, payload: dict = Body(default={})):
    """加模型前先给一份草稿：分类 / 动作 / 协议 / 参数。

    表单里那 40 行协议 JSON 是同一条连接上所有型号共用的一份，只有 `model` 那个值
    不同。这条端点把「填型号名 → 自动配好其余」做成一次只读请求，落盘仍然只有
    `POST /models` 一条路。
    """
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    try:
        return model_draft.build(provider_id, str(payload.get("name") or ""),
                                 like=str(payload.get("like") or ""),
                                 use=str(payload.get("use") or ""),
                                 kind=str(payload.get("kind") or ""))
    except ERRORS as exc:
        _bad(exc)


@router.post("/api/model-providers/{provider_id}/models")
def create_model(provider_id: str, payload: dict = Body(default={})):
    if provider_store.provider_of(provider_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到 provider {provider_id}")
    body = dict(payload)
    body["provider"] = provider_id
    try:
        return {"model": provider_store.upsert_model(body)}
    except ERRORS as exc:
        _bad(exc)


@router.put("/api/model-providers/{provider_id}/models/{model_name:path}")
def update_model(provider_id: str, model_name: str, payload: dict = Body(default={})):
    model_id = f"{provider_id}/{model_name}"
    if provider_store.model_of(model_id) is None:
        raise HTTPException(status_code=404, detail=f"找不到模型 {model_id}")
    body = dict(payload)
    body["provider"] = provider_id
    try:
        return {"model": provider_store.upsert_model(body, model_id)}
    except ERRORS as exc:
        _bad(exc)


@router.delete("/api/model-providers/{provider_id}/models/{model_name:path}")
def delete_model(provider_id: str, model_name: str):
    model_id = f"{provider_id}/{model_name}"
    try:
        return provider_store.remove_model(model_id)
    except ERRORS as exc:
        _bad(exc)


# --------------------------------------------------------------------- 协议

@router.get("/api/model-protocol/presets")
def list_presets():
    """协议库：内置草稿 + 插件契约。

    `presets` 与旧契约逐字同构（名字 → 协议体），老调用方不用改；`sources` 补一份
    「这条是哪来的、哪一版」，界面据此标出插件来源、也便于排查「是不是插件旧了」。
    """
    lib = model_protocol.library()
    return {"presets": {name: item["protocol"] for name, item in lib.items()},
            "sources": {name: {"source": item.get("source") or "builtin",
                               "label": item.get("label") or name,
                               "updated": item.get("updated") or ""}
                        for name, item in lib.items()}}


# --------------------------------------------------------------------- 导出插件包

@router.get("/api/model-providers/{provider_id}/export/plan")
def export_plan(provider_id: str):
    """导出前给界面的建议值：包名、能带几个型号、有没有「别人连不上」的风险。"""
    provider = provider_store.provider_of(provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail=f"没有这条连接：{provider_id}")
    return {"plugin_id": provider_export.suggest_id(provider_id),
            "label": str(provider.get("label") or provider_id),
            "models": len([m for m in provider_store.models(provider_id)
                           if m.get("enabled", True)]),
            "warning": provider_export.warning_of(provider_id) or ""}


@router.get("/api/model-providers/{provider_id}/export")
def export_provider(provider_id: str, plugin_id: str = ""):
    """把这条跑通的连接导出成插件包（zip）。

    包里只有声明、没有凭据；导出前会过一遍 `validate_manifest`——导出的包必须能被
    自家的安装入口直接装回去，差一个字就得让人手改，那等于没导出。
    """
    if not provider_store.provider_of(provider_id):
        raise HTTPException(status_code=404, detail=f"没有这条连接：{provider_id}")
    try:
        filename, data = provider_export.package(provider_id, plugin_id)
    except ValueError as exc:
        _bad(exc)
    return Response(content=data, media_type="application/zip",
                    headers={"Content-Disposition":
                             f"attachment; filename*=UTF-8''{quote(filename)}"})


@router.post("/api/model-protocol/validate")
def validate_protocol(payload: dict = Body(default={})):
    """保存前校验：红线不满足就是 400，不是「警告」。"""
    base = str(payload.get("base") or "")
    protocol = payload.get("protocol") or payload
    try:
        clean = model_protocol.validate(protocol, base)
    except ERRORS as exc:
        _bad(exc)
    return {"protocol": clean}


@router.post("/api/model-protocol/preview")
def preview_protocol(payload: dict = Body(default={})):
    """零网络本地试跑：不发请求，跑生产同一套渲染，Key 固定显示成掩码。"""
    provider = payload.get("provider") or {}
    if isinstance(provider, str):
        provider = provider_store.provider_of(provider) or {}
    model = payload.get("model") or {"protocol": payload.get("protocol") or {}}
    context = payload.get("context") or {}
    if not isinstance(context, dict):
        raise HTTPException(status_code=400, detail="context 必须是对象")
    return model_protocol.preview(provider, model, context)


@router.post("/api/model-providers/migrate")
def migrate_legacy():
    """把老 `external_models.json` 的登记导入三张表（幂等，不改旧文件）。"""
    return provider_store.migrate_legacy()


@router.get("/api/model-providers/summary")
def provider_summary():
    """给其它页面用的一行摘要：有几个连接、几个可用、几条 Key 已配。"""
    data = provider_store.summary()
    missing = [p["id"] for p in data["providers"] if not p.get("has_key")
               and (p.get("auth") or {}).get("mode") != "none"]
    return {"counts": data["counts"], "missing_key": missing,
            "policies": [p["id"] for p in data["policies"]]}
