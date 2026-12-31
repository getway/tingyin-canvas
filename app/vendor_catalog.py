# -*- coding: utf-8 -*-
"""厂商预设：一张表决定「新建连接先挑哪家」。

为什么要有这一层
----------------
以前新建一条连接要手填六件事：根地址、认证方式、头名、前缀、接线策略、领域。
其中五件对同一家厂商永远是同一份值——每家抄一遍，抄错一个字的表现是「连不上」，
而错误提示只会说 401/404，看不出是自己抄错了。这一层把「这家是谁、地址在哪、
怎么鉴权、默认干什么」收进配置，界面只负责渲染。

**数据从哪来**：`workflows/_spec/vendors.json` 的内置表只放 AI 助手默认的三家对话厂商——
智谱 GLM / MiniMax / DeepSeek（2026-12-11 晚口径）；其余厂商一律随插件包进来
（`manifest.vendor_preset`，形状与本表的一条完全相同）。两处合并后同 id 时插件赢；
原随包的 12 家留档在 `vendors.builtin-archive.json`，不参与加载，要恢复某一家就从那份
复制一条回内置表。表里也没有的走「自定义接口」。

三条不能破的规矩
----------------
1. **预设 ≠ 已验证**。`models` 里那几行是**内置候选**，落盘时目录来源只能写
   `static_unverified`；只有真问过厂商 `/models` 才允许写 `remote`。
2. **只做读**。本模块不写 `providers.json`、不碰凭据——落盘一律走
   `/api/provider-wizard/commit` 那一条路（AGENTS 13.5），免得两个写入口
   各长一套规则。
3. **配置写错不许白屏**。单条厂商字段不合法就跳过并在 `errors` 里点名，
   列表照常返回（与 `capability_profile.doc()` 同一口径）。
"""
from __future__ import annotations

import json
import re
import time
from pathlib import Path
from typing import Any, Optional

from . import (agent_kinds, capability, config, diag, domains as domains_mod, ops as ops_def,
               provider_policies, provider_store)

SPEC_NAME = "vendors.json"
VALID_AUTH = ("header", "query", "none", "jwt-aksk")
PLUGIN_TTL = 3.0
_CACHE: dict[str, Any] = {}
_PLUGIN_CACHE: dict[str, Any] = {}


def spec_path() -> Path:
    return Path(config.WORKFLOW_DIR) / "_spec" / SPEC_NAME


def _empty(errors: Optional[list[str]] = None) -> dict:
    return {"spec_version": 0, "updated": "", "note": "", "vendors": [],
            "errors": list(errors or [])}


def plugin_vendors() -> list[dict]:
    """已启用插件自带的厂商条目（`manifest.vendor_preset`）。

    与节点类型、协议库同一套口径：读注册表 + manifest 做 TTL 缓存，启停 / 卸载
    后 `reset_plugin_cache()` 立刻生效。坏一条只丢这一条，其余照常进列表。
    """
    now = time.monotonic()
    hit = _PLUGIN_CACHE.get("rows")
    if hit is not None and now - float(_PLUGIN_CACHE.get("at") or 0) < PLUGIN_TTL:
        return hit
    rows: list[dict] = []
    try:
        from . import channel_plugins, plugin_spec

        for rec in channel_plugins.read_registry().get("plugins") or []:
            pid = str(rec.get("id") or "")
            if not pid or rec.get("removed") or not rec.get("enabled"):
                continue
            if pid in plugin_spec.BUILTIN_IDS:
                continue
            manifest = plugin_spec.manifest_of(pid)
            for item in manifest.get("vendor_presets") or []:
                icon = str(item.get("icon") or "")
                rows.append({**item, "source": f"plugin:{pid}",
                             # 角标与排序权重和内置表同一条清洗规则：两套口径的表现是
                             # 「插件声明了低价角标，接入页没有」而两边都不报错。
                             "badges": _clean_badges(item.get("badges")),
                             "order": _clean_order(item.get("order")),
                             # 图标由后端拼成可取用的地址：前端不必知道插件目录结构，
                             # 也不必自己判断「这个包有没有带图标」。
                             "icon_url": (f"/plugin/{pid}/assets/{icon}" if icon else ""),
                             "plugin_id": pid,
                             "plugin_label": str(manifest.get("name") or pid)[:60]})
    except Exception as exc:  # noqa: BLE001 - 插件层异常不该让接入页打不开
        diag.note("vendor_catalog.plugin_vendors", exc)
    # 厂商预设可带 `order`（越小越靠前）：常用/低价渠道置顶，顺序不按插件安装先后。
    rows.sort(key=lambda row: row.get("order") or 0)
    _PLUGIN_CACHE.update({"at": now, "rows": rows})
    return rows


def plugin_models() -> list[dict]:
    """已启用 vendor 插件声明的模型目录条目，并入统一目录。

    插件只提供数据；是否可用仍由 gen_catalog 按 provider 的 Key 预检决定。
    停用 / 卸载走 channel_plugins._declarations_changed() 一起清缓存。
    """
    now = time.monotonic()
    hit = _PLUGIN_CACHE.get("models")
    if hit is not None and now - float(_PLUGIN_CACHE.get("models_at") or 0) < PLUGIN_TTL:
        return hit
    rows: list[dict] = []
    try:
        from . import channel_plugins, plugin_spec

        for rec in channel_plugins.read_registry().get("plugins") or []:
            pid = str(rec.get("id") or "")
            if not pid or rec.get("removed") or not rec.get("enabled"):
                continue
            manifest = plugin_spec.manifest_of(pid)
            if not manifest.get("profile") == "vendor":
                continue
            for item in manifest.get("vendor_models") or []:
                mid = str(item.get("id") or "").strip()
                if not mid:
                    continue
                outputs = [str(x) for x in (item.get("outputs") or item.get("kinds") or [])]
                kinds = [str(x) for x in (item.get("kinds") or outputs)]
                capability = outputs[0] if outputs else (kinds[0] if kinds else "image")
                provider = mid.split("/", 1)[0] if "/" in mid else "external"
                # 参数控件来自「契约声明 + 型号覆盖」两层：只发型号那一层的话，
                # 装了插件、画布上却一个旋钮都没有（契约里的分辨率 / 时长全丢），
                # 用户只能靠提示词猜。合并顺序与 `starter_contract` 一致：型号优先。
                contract = str(item.get("contract") or "")
                declared = ((manifest.get("contracts") or {}).get(contract) or {}).get("params") or {}
                rows.append({
                    "id": mid,
                    "provider": provider,
                    # 型号自带显示名优先（插件包里的 label），没有才拼「厂商 · 型号名」：
                    # 目录里叫「GPT Image 2.6 · 低价」比「ZZ AI · g-v2.6-lowprice」好认。
                    "label": str(item.get("label") or "").strip()
                             or (str(item.get("vendor_label") or provider) + " · " + mid.split("/", 1)[-1]),
                    "note": "厂商插件包声明；未配置 Key 前不可生成",
                    "description": str(item.get("description") or "")[:240],
                    "mode": capability if capability in ("image", "video", "audio", "text") else "image",
                    "kind": {"image": "image", "video": "video-generic", "audio": "audio",
                             "text": "text"}.get(capability, "image"),
                    "params": {**declared, **(item.get("params") or {})},
                    "inputs": item.get("inputs") or {},
                    "capabilities": item.get("capabilities") or {},
                    "uses": [str(x) for x in (item.get("uses") or [])],
                    "kinds": kinds, "outputs": outputs,
                    "capability": capability,
                    "source_kind": "external",
                    "billing": str(item.get("billing") or "unknown"),
                    "cost_estimate": item.get("cost_estimate"),
                    # 排序与推荐由插件声明驱动（见 catalog_rank）：档位是作者对型号的
                    # 判断，family 是「同一型号的不同动作」，后端不按名字猜。
                    "tier": str(item.get("tier") or ""),
                    "family": str(item.get("family") or ""),
                    "credit_hint": "",
                    "vendor": str(item.get("vendor") or provider),
                    "vendor_label": str(item.get("vendor_label") or ""),
                    "protocol_contract": str(item.get("contract") or ""),
                    "pinned": {"rev": "vendor-plugin:" + pid, "source": "vendor-plugin"},
                    "enabled": True,
                })
    except Exception as exc:  # noqa: BLE001 - 插件目录坏了不该让画布或应用页 500
        diag.note("vendor_catalog.plugin_models", exc)
    _PLUGIN_CACHE.update({"models": rows, "models_at": now})
    return rows


def declared_models(vendor_id: str) -> dict[str, dict]:
    """某厂商**声明过的全部型号**，按型号名（小写）索引。

    两个来源，后一个覆盖前一个：
      1. 厂商条目自己的候选表（内置 `vendors.json` 或插件 `vendor_preset.models`）；
         那几行至少声明了产物类型（`capability`），是内置厂商唯一能拿到的信息；
      2. 插件 manifest 的 `vendor_models`：动作 / 参数 / 价格 / 档位 / 说明都在这里。

    与 `plugin_models()` 的分工：那份给目录 / 应用库看，只列用户已登记的（2026-12-10
    口径：没勾过的服务商不许自己出现）；这份给「导入型号」那一步看——用户正要勾，
    不能因为还没登记就查不到它声明的模式（图生图 / 参考生图 / 参考生视频）。

    **信息缺失时不许编**：候选表只有 `capability` 就只给 `kinds`，不补 `ops`；
    调用方按 `kinds` 说「图片生成」，说不了「文生图还是图生图」。
    """
    want = str(vendor_id or "").strip().lower()
    if not want:
        return {}
    out: dict[str, dict] = {}
    vendor = get(want) or {}
    preset_rows: list[dict] = []
    for item in vendor.get("models") or []:
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        cap = str(item.get("capability") or "").strip().lower()
        row = {**item, "name": name,
               "kinds": [cap] if cap in ("image", "video", "audio", "text") else []}
        preset_rows.append(row)
        out[name.lower()] = row
    try:
        from . import channel_plugins, plugin_spec

        for rec in channel_plugins.read_registry().get("plugins") or []:
            pid = str(rec.get("id") or "")
            if not pid or rec.get("removed") or not rec.get("enabled"):
                continue
            manifest = plugin_spec.manifest_of(pid)
            if manifest.get("profile") != "vendor":
                continue
            vendors = {str(v.get("id") or "").lower() for v in manifest.get("vendor_presets") or []}
            if want not in vendors:
                continue
            # preset 型号名是上游真实名/展示名（A2A `A2A Img 2`、硅基
            # `Qwen/Qwen3-8B`），vendor_models 的 id 尾段是本地 slug
            # （`a2a-image-v1-2`）。只按 slug 索引时，向导/采纳按真实名查
            # 永远查不到 ops/params（2026-12-23 P1-6 图型号动作全丢）。
            # 别名规则：label 与 preset 名/标签对上，或 contract 在 preset
            # 里唯一对应一条——对上就合并索引到真实名下（preset 的
            # protocol/capability 与 vendor_model 的 ops/params 合并）。
            by_label: dict[str, dict] = {}
            by_contract: dict[str, list[dict]] = {}
            for row in preset_rows:
                for key in (row.get("name"), row.get("label")):
                    if str(key or "").strip():
                        by_label[str(key).strip().lower()] = row
                proto = str(row.get("protocol") or "").strip()
                if proto:
                    by_contract.setdefault(proto, []).append(row)
            for item in manifest.get("vendor_models") or []:
                mid = str(item.get("id") or "").strip()
                if not mid:
                    continue
                name = mid.split("/", 1)[-1]
                out[name.lower()] = {**item, "name": name}
                target = by_label.get(str(item.get("label") or "").strip().lower())
                if target is None:
                    cands = by_contract.get(str(item.get("contract") or "").strip()) or []
                    target = cands[0] if len(cands) == 1 else None
                if target is not None:
                    real = str(target.get("name") or "")
                    merged = {**target, **item, "name": real,
                              "protocol": str(target.get("protocol")
                                              or item.get("contract") or ""),
                              "capability": str(target.get("capability") or ""),
                              "kinds": target.get("kinds") or item.get("kinds") or []}
                    out[real.lower()] = merged
    except Exception as exc:  # noqa: BLE001 - 插件层坏了不该让导入按钮打不开
        diag.note("vendor_catalog.declared_models", exc)
    return out


def reset_plugin_cache() -> None:
    """插件安装 / 启停 / 卸载后清缓存，让新厂商立刻出现在下拉里。"""
    _PLUGIN_CACHE.clear()
    _CACHE.pop("doc", None)


def doc() -> dict:
    """整份配置（按 mtime + 插件清单失效，存盘即生效）。坏文件不抛异常。"""
    path = spec_path()
    try:
        stamp: Any = path.stat().st_mtime_ns
    except OSError:
        stamp = 0
    plugin_rows = plugin_vendors()
    key = (stamp, tuple((row["id"], str(row.get("source") or "")) for row in plugin_rows))
    cached = _CACHE.get("doc")
    if cached and cached[0] == key:
        return cached[1]
    out = _empty()
    raw: dict = {}
    if not stamp:
        # 内置表丢了也要能列出插件带的厂商：两件事互不牵连
        out["errors"].append(f"缺少厂商预设：{path}")
    else:
        try:
            raw = json.loads(path.read_text(encoding="utf-8")) or {}
        except (OSError, ValueError) as err:
            out["errors"].append(f"厂商预设读不出来：{err}")
        out["spec_version"] = int(raw.get("spec_version") or 0)
        out["updated"] = str(raw.get("updated") or "")
        out["note"] = str(raw.get("note") or "")
        seen: set[str] = set()
        for item in raw.get("vendors") or []:
            vendor, error = clean_vendor(item)
            if vendor is None:
                out["errors"].append(error)
                continue
            if vendor["id"] in seen:
                out["errors"].append(f"厂商 id 重复，已跳过后一条：{vendor['id']}")
                continue
            seen.add(vendor["id"])
            vendor["source"] = "builtin"
            out["vendors"].append(vendor)
    # 插件带的厂商：同 id 时插件赢。插件给的是这一版真实的接口形状，内置那份是
    # 随包发布的旧快照；卸载插件后内置自动回来，不需要「恢复默认」这种动作。
    index = {row["id"]: pos for pos, row in enumerate(out["vendors"])}
    for row in plugin_rows:
        pos = index.get(row["id"])
        if pos is None:
            index[row["id"]] = len(out["vendors"])
            out["vendors"].append(dict(row))
        else:
            out["vendors"][pos] = dict(row)
    _CACHE["doc"] = (key, out)
    return out


def _clean_site(raw: Any) -> Optional[dict]:
    if not isinstance(raw, dict):
        return None
    base = str(raw.get("base") or "").strip().rstrip("/")
    if not base.startswith(("http://", "https://")):
        return None
    return {"id": str(raw.get("id") or "").strip()[:20],
            "label": str(raw.get("label") or "").strip()[:24] or base,
            "base": base}


def _clean_icon(raw: Any) -> str:
    """厂商图标：只认**插件包 ui/ 下的文件名**，不认 URL、不认相对路径。

    为什么要这一层：图标要么随包走（离线可跑，R10），要么没有——让配置写 http 地址
    就是把「打开接入页」变成「向第三方发一次请求」，也顺带把站点可用性绑进本地界面。
    所以这里只收纯文件名 + 图片扩展名；真正的取用走 `/plugin/<appid>/assets/<rel>`
    （`routes_plugin_host.asset`，自带 CSP、扩展名白名单与路径越界校验），不另开一套。
    """
    name = str(raw or "").strip()[:80]
    if not name or "/" in name or "\\" in name or ".." in name:
        return ""
    if not name.lower().endswith((".png", ".svg", ".webp", ".jpg", ".jpeg")):
        return ""
    return name


BADGE_TONES = ("deal", "hot", "info", "warn")


def _clean_badges(raw: Any) -> list[dict]:
    """厂商角标：`[{label, tone}]`，最多三条，标签只做展示。

    「低价渠道」「首发」这类标记各家不同，写在厂商预设里由插件自己带，代码不按
    厂商名分支；`tone` 只认 BADGE_TONES，前端按它挑颜色，认不出的一律按 info 画
    （宁可颜色普通，也不要整块角标消失）。
    """
    rows: list[dict] = []
    for item in (raw if isinstance(raw, list) else [])[:3]:
        if isinstance(item, str):
            label, tone = item.strip(), ""
        elif isinstance(item, dict):
            label, tone = str(item.get("label") or "").strip(), str(item.get("tone") or "").strip()
        else:
            continue
        if not label:
            continue
        rows.append({"label": label[:10], "tone": tone if tone in BADGE_TONES else "info"})
    return rows


def _clean_order(raw: Any) -> int:
    """排序权重：越小越靠前，缺省 0。只影响展示顺序，不影响任何判定。"""
    try:
        return max(-999, min(999, int(raw)))
    except (TypeError, ValueError):
        return 0


def _clean_auth(raw: Any) -> dict:
    src = raw if isinstance(raw, dict) else {}
    mode = str(src.get("mode") or "header").strip().lower()
    if mode not in VALID_AUTH:
        mode = "header"
    return {"mode": mode,
            "header": str(src.get("header") or "Authorization").strip()[:64],
            "prefix": str(src.get("prefix") if src.get("prefix") is not None else "Bearer "),
            "query": str(src.get("query") or "api_key").strip()[:64]}


def _clean_protocols(raw: Any) -> dict[str, str]:
    """能力 → 协议草稿名。键允许 `"*"` 表示兜底；值只是名字，不认识的在取用处回落。"""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key, value in list(raw.items())[:8]:
        name = str(value or "").strip()[:80]
        if name:
            out[str(key or "*").strip().lower()[:24] or "*"] = name
    return out


def _clean_probe_path(raw: Any) -> str:
    """「测试连接」的只读端点。写成 `{"path": "/v1/models"}` 或直接给字符串都认。"""
    if isinstance(raw, dict):
        raw = raw.get("path")
    return str(raw or "").strip()[:200]


def clean_vendor(raw: Any) -> tuple[Optional[dict], str]:
    """一条厂商的校验与归一：返回 (厂商, 错误说明)。

    公开给插件包校验用（`plugin_spec._validate_vendor`）——插件带的厂商条目
    与内置表里的一条是同一种东西，必须过同一个校验器。两套校验器的表现是
    「包装上了，但厂商下拉里没有它」，而两边都不报错。
    """
    if not isinstance(raw, dict):
        return None, "厂商条目不是对象，已跳过"
    try:
        vid = provider_store.clean_id(str(raw.get("id") or "").strip(), "vendor id")
    except provider_store.StoreError as exc:
        return None, f"厂商 id 不合法：{exc}"
    sites = [site for site in (_clean_site(s) for s in (raw.get("sites") or [])) if site]
    if not sites:
        return None, f"厂商 {vid} 没有可用的 API 地址（sites[].base 必须是 http/https）"
    policy_id = str(raw.get("policy_id") or provider_policies.DEFAULT_POLICY).strip()
    if policy_id not in provider_policies.POLICIES:
        return None, f"厂商 {vid} 的 policy_id 不认识：{policy_id}"
    models: list[dict] = []
    for item in raw.get("models") or []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        models.append({"name": name,
                       "label": str(item.get("label") or name).strip()[:80],
                       "capability": str(item.get("capability") or "").strip().lower(),
                       # 型号级协议：同一家既有 `/v1/videos` 又有 `/v1/video/generations`
                       # 时，光按能力分不开，型号自己带一层最准。空 = 按能力/策略走。
                       # 上限 80 不是 40：契约名已有 42 字符的，截断后查不到契约
                       # 会静默回落通用契约、参考图整段丢弃（candidates 同口径）。
                       "protocol": str(item.get("protocol") or "").strip()[:80]})
    return {
        "id": vid,
        "label": str(raw.get("label") or vid).strip()[:60],
        "abbr": str(raw.get("abbr") or vid[:2]).strip()[:4],
        "tone": str(raw.get("tone") or "info").strip()[:16],
        "desc": str(raw.get("desc") or "").strip()[:120],
        "policy_id": policy_id,
        "domains": domains_mod.normalize(raw.get("domains")),
        "auth": _clean_auth(raw.get("auth")),
        "console": str(raw.get("console") or "").strip()[:300],
        "signup": str(raw.get("signup") or "").strip()[:300],
        "docs": str(raw.get("docs") or "").strip()[:300],
        # 品牌图标：插件包 ui/ 下的文件名（空 = 界面上用 abbr 色块兜底）。
        "icon": _clean_icon(raw.get("icon")),
        # 展示层：角标（低价渠道 / 首发…）与置顶权重，都随厂商预设走。
        "badges": _clean_badges(raw.get("badges")),
        "order": _clean_order(raw.get("order")),
        "note": str(raw.get("note") or "").strip()[:400],
        "sites": sites,
        "models": models,
        # 接线偏好（可选）：这家该套哪份协议草稿、测试连接打哪个只读端点。
        # 一家常有几种形状不同的端点（成片在 `metadata.url` 还是 `data.result_url`），
        # 所以按能力声明，型号还能在 models[] 里单独再声明一层。都不写 = 跟策略默认。
        "protocols": _clean_protocols(raw.get("protocols")),
        "probe_path": _clean_probe_path(raw.get("probe")),
        # 对话专用地址（可选）：媒体端点与对话端点不在同一层时用，如百炼
        # 连接 base 是域名根（原生异步 /api/v1/...），助手对话要
        # /compatible-mode/v1。空 = 与站点 base 相同。
        "chat_base": (str(raw.get("chat_base") or "").strip().rstrip("/")[:300]
                      if str(raw.get("chat_base") or "").strip().startswith(
                          ("http://", "https://")) else ""),
    }, ""


def vendors() -> list[dict]:
    return [dict(row) for row in doc()["vendors"]]


def get(vendor_id: str) -> Optional[dict]:
    want = str(vendor_id or "").strip().lower()
    for row in doc()["vendors"]:
        if row["id"] == want:
            return dict(row)
    return None


def site_of(vendor: dict, site_id: str = "") -> dict:
    """取站点；不指定或失效就回落到第一条（配置里站点顺序即优先级）。"""
    sites = (vendor or {}).get("sites") or []
    if not sites:
        return {}
    want = str(site_id or "").strip()
    for row in sites:
        if row.get("id") == want:
            return dict(row)
    return dict(sites[0])


def group_of(policy_id: str) -> str:
    """策略在模型菜单里的分组（「对话」/「生成」）：分类猜不出来时拿它兜底。"""
    policy = provider_policies.get(policy_id)
    return str((policy.get("menu") or {}).get("group") or "")


_VERSION_RE = re.compile(r"(?<![0-9])(\d{1,2})(?:\.(\d{1,2}))?(?:\.(\d{1,2}))?(?![0-9bBkKmM])")
# 垂类 / 扩展 / 尝鲜后缀：同代多模态里有通用基座（如 glm-5.3-flash）时优先选基座，
# 避免把法务/医疗/预览/高价扩展档排到默认第一位。
_NICHE_TOKENS = (
    "-legal", "-medical", "-med", "-finance", "-edu", "-law", "-math",
    "-code", "-coder", "-audio", "-tts", "-asr", "-embed", "-rerank",
    "flashx", "-preview", "-exp", "-beta", "-deprecated",
)


def _version_key(name: str) -> tuple[int, int, int]:
    """从型号名里提主/次/修订版本号（跳过 72b / 128k / 日期串）。"""
    m = _VERSION_RE.search(str(name or ""))
    if not m:
        return (0, 0, 0)
    return (int(m.group(1)), int(m.group(2) or 0), int(m.group(3) or 0))


def _is_niche(name: str) -> bool:
    low = str(name or "").strip().lower()
    return any(tok in low for tok in _NICHE_TOKENS)


def _chat_rank_key(row: dict) -> tuple:
    """对话模型推荐排序键：看图优先 > 通用基座优先 > 版本号高 > 发布新 > 名字短。"""
    name = str(row.get("name") or "")
    return (
        1 if row.get("vision") else 0,
        0 if _is_niche(name) else 1,
        _version_key(name),
        int(row.get("created") or 0),
        -len(name),
    )


def rank_chat_models(rows: list[dict]) -> list[dict]:
    """把可对话型号按「最新多模态优先」排在前面，非对话型号保持原序跟在后面。"""
    chat = [r for r in (rows or []) if "chat" in (r.get("uses") or [])]
    other = [r for r in (rows or []) if "chat" not in (r.get("uses") or [])]
    chat.sort(key=_chat_rank_key, reverse=True)
    return chat + other


def pick_latest_chat(rows: list[dict]) -> str:
    """挑出最适合作为默认勾选的对话型号（最新多模态优先，无视觉则最新文本）。"""
    chat = [r for r in (rows or []) if "chat" in (r.get("uses") or [])]
    if not chat:
        return ""
    chat.sort(key=_chat_rank_key, reverse=True)
    return str(chat[0].get("name") or "")


def classify_one(name: str, *, group: str = "", capability_hint: str = "",
                 endpoints: tuple = (), meta: dict | None = None,
                 taken: tuple = ()) -> dict:
    """一个厂商型号名 → 界面能直接渲染的行（id / 用途 / 能力 / 视觉 / 动作标签）。

    分类口径直接借 `capability.guess_capability`（上游端点 → 连接领域 → 分组兜底），
    **不另写一套**：两套分类器的表现是「列表里标视频、落盘后成图片」，而两边都不报错。
    型号名只用来生成 id 与显示名，不参与大类分类；视觉看图能力优先认上游声明的
    `input_modalities`，上游没给时回退到 `agent_kinds.is_vision_name`。
    """
    cap = str(capability_hint or "").strip().lower()
    if cap not in provider_store.VALID_CAPABILITIES:
        info0 = meta if isinstance(meta, dict) else {}
        cap = capability.guess_capability(
            endpoints=endpoints, group=group, name=name,
            modalities=(info0.get("output_modalities")
                        or info0.get("modality") or ()))
    slug = capability.unique_slug(name, taken)
    ops = ops_def.derive(cap)
    kinds = list(domains_mod.DOMAIN_IDS) if cap == "multimodal" else [cap]
    uses = (["chat", "generate"] if cap == "multimodal"
            else domains_mod.uses_of({"capability": cap, "kinds": kinds}))
    info = meta if isinstance(meta, dict) else {}
    mods = [str(x).strip().lower() for x in (info.get("input_modalities") or [])
            if str(x).strip()]
    if mods:
        vision = "image" in mods
    elif cap == "multimodal":
        vision = True
    elif cap == "text":
        vision = agent_kinds.is_vision_name(name)
    else:
        vision = False
    created = int(info.get("created") or 0)
    return {"name": name, "id": slug, "label": name[:80],
            "capability": cap, "capability_label": domains_mod.label_of(cap),
            "vision": vision, "input_modalities": mods, "created": created,
            "kinds": kinds, "kinds_label": [domains_mod.label_of(item) for item in kinds],
            "uses": uses,
            "use_label": " / ".join(domains_mod.use_label(item) for item in uses),
            # 端点类型随行带回去：向导提交时按它复核分类，不用再猜名字。
            "endpoints": [str(item) for item in endpoints or []],
            "ops": ops, "ops_label": [ops_def.label_of(op) for op in ops]}


def classify(names: list[str], *, group: str = "", taken: tuple = (),
             metas: dict | None = None, hints: dict | None = None) -> list[dict]:
    """批量分类。`metas` 是拉目录时存下的上游元数据（端点类型 / 模态 / 发布时间），按同名索引。

    `hints` 是厂商声明（declared_models）：目录里已声明型号的能力/协议以声明
    为准，不再靠端点/名字猜——A2A 展示名、ZZ Seedance 这类声明里写明了的
    型号，拉目录时就该直接标对（2026-12-23 P1-1）。
    """
    rows: list[dict] = []
    pool = {str(key).strip().lower(): value for key, value in (metas or {}).items()
            if isinstance(value, dict)}
    hint_pool = {str(key).strip().lower(): value for key, value in (hints or {}).items()
                 if isinstance(value, dict)}
    used = [str(item) for item in taken]
    for raw in names:
        name = str(raw or "").strip()
        if not name:
            continue
        info = pool.get(name.lower()) or {}
        hint = hint_pool.get(name.lower()) or hint_pool.get(
            name.split("/")[-1].strip().lower()) or {}
        cap_hint = str(hint.get("capability") or "").strip().lower()
        if cap_hint not in provider_store.VALID_CAPABILITIES:
            kinds = [str(x).strip().lower() for x in (hint.get("kinds") or [])]
            cap_hint = kinds[0] if kinds else ""
        row = classify_one(name, group=group, taken=tuple(used),
                           capability_hint=cap_hint,
                           endpoints=info.get("endpoints") or (), meta=info)
        if hint: row["declared"] = True
        proto = str(hint.get("protocol") or hint.get("contract") or "").strip()
        if proto: row["protocol"] = proto
        used.append(row["id"])
        rows.append(row)
    return rows


def candidates(vendor: dict) -> list[dict]:
    """配置里声明的内置候选型号：**未验证权限**，来源由调用方如实标注。"""
    group = group_of(str((vendor or {}).get("policy_id") or ""))
    rows: list[dict] = []
    used: list[str] = []
    for item in (vendor or {}).get("models") or []:
        row = classify_one(str(item.get("name") or ""), group=group,
                           capability_hint=str(item.get("capability") or ""),
                           taken=tuple(used))
        if item.get("label"):
            row["label"] = str(item["label"])[:80]
        if item.get("protocol"):
            row["protocol"] = str(item["protocol"])[:80]
        used.append(row["id"])
        rows.append(row)
    return rows


def public(vendor: dict, installed: bool = False) -> dict:
    """对外形状：补策略名 / 领域中文名 / 目录来源 / 已分类的候选型号。"""
    out = dict(vendor)
    out["policy_label"] = str(provider_policies.get(vendor.get("policy_id"))["label"])
    out["domains_label"] = [domains_mod.label_of(item) for item in vendor.get("domains") or []]
    rule = (provider_policies.get(str(vendor.get("policy_id") or "")).get("catalog") or {})
    out["catalog_source"] = str(rule.get("source") or "static")
    out["default_site"] = (site_of(vendor) or {}).get("id", "")
    out["installed"] = bool(installed)
    out["models"] = candidates(vendor)
    return out


def _shown_path() -> str:
    """配置的展示路径：能相对仓库根就相对（界面提示会引用它）。"""
    try:
        return spec_path().relative_to(Path(config.ROOT)).as_posix()
    except ValueError:
        return spec_path().as_posix()


def catalog() -> dict:
    """给接入页的厂商列表：已经建过连接的标 installed，界面据此提示「去列表里改」。"""
    have = {str(row.get("id") or "") for row in provider_store.providers()}
    data = doc()
    return {"spec_version": data["spec_version"], "updated": data["updated"],
            "note": data["note"], "errors": data["errors"], "path": _shown_path(),
            "vendors": [public(row, row["id"] in have) for row in data["vendors"]]}
