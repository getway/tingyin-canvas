# -*- coding: utf-8 -*-
"""厂商目录的排序与逐条说明：**只读声明，不猜型号名**。

导入面板是用户第一次面对一长串上游 id 的地方（`seedance-2.0-discount-t2v`），
那里没人告诉他哪个便宜、哪个更强、能干什么。这里把已有数据整理成可读的三件事：

  * 起价：把型号声明的 `cost_estimate` 折算成「最低一档 × 5 秒 / 每次」；
  * 说明：声明的人话优先，没有才按 `capabilities.ops` / `params` / 价格拼；
  * 顺序与推荐：先低价、同价看 `tier`，推荐位只给**声明过动作**的型号。

数据只有两个来源
----------------
1. 厂商插件声明（`manifest.models[]`）：`description`、`kinds`、`capabilities.ops`、
   `params`、`cost_estimate`、`tier`、`family`；
2. 上游目录元数据（`catalog.meta`）：`endpoints` 端点类型。

型号名只做显示与「同族去重」的键，**不参与任何语义判断**——没有 `lowprice`
正则、没有版本号解析、没有 `t2v/i2v` 名称推导。新厂商、新型号只需要在插件包里
写声明，这里一行都不用改；上游新冒出来的型号就算没声明，也只是排在后面、
说明写「未声明」，而不是被一段猜名字的规则归错类。
"""
from __future__ import annotations

import math
from typing import Any, Iterable

from . import capability as capability_mod
from . import ops as ops_def

# 动作 → 人话。词表本身来自 `ops.OPS`（协议常量），不是某一家的型号名。
ACTION_TEXT = {
    "image.t2i": "文生图", "image.i2i": "图生图", "image.edit": "改图",
    "image.r2i": "参考出图", "video.t2v": "文生视频", "video.i2v": "图生视频",
    "video.flf2v": "首尾帧补间", "video.r2v": "参考生视频",
    "audio.tts": "语音合成", "audio.ttm": "音乐生成", "text.chat": "对话",
}
KIND_TEXT = {"image": "图片", "video": "视频", "audio": "音频", "text": "文本"}
# 上游目录自报的端点类型 → 人话 / 产物类型，词表在 `ops.ENDPOINTS`（与分类器同一份，
# 不在这里再抄一遍）。改端点词表只改 `ops.py`，两处同时生效。
# 型号声明的档位 → 排序权重。这是插件作者的一句话判断，代码不替他从名字猜。
TIER_RANK = {"flagship": 2, "standard": 1, "economy": 0}
TIERS = tuple(TIER_RANK)
# 折算基准：价格规则里 `per: duration` 的按 5 秒折一次，与界面默认时长一致。
DEFAULT_SECONDS = 5.0
# 推荐位：每种产物最多几条。
TOP_K = 4
# 价格分档：同一数量级（0.1 倍以内）视为同价，档内才比 tier——
# 「低价优先」是主诉求，不能因为档位高就让贵十倍的排到前面。
PRICE_STEP = 10.0


def _rows(value: Any) -> list:
    return [item for item in value or [] if isinstance(item, dict)] if isinstance(
        value, (list, tuple)) else []


def _list(value: Any) -> list[str]:
    return [str(item).strip() for item in value or [] if str(item).strip()] \
        if isinstance(value, (list, tuple)) else []


def ops_of(declared: dict | None) -> list[str]:
    """声明里的动作清单：新型号写 `capabilities.ops`，旧的顶层 `ops` 也认。"""
    declared = declared or {}
    caps = declared.get("capabilities") if isinstance(declared.get("capabilities"), dict) else {}
    return _list((caps or {}).get("ops") or declared.get("ops"))


def _estimate(declared: dict | None) -> Any:
    declared = declared or {}
    return declared.get("cost_estimate") or declared.get("estimate")


def unit_price(estimate: Any) -> float | None:
    """估价值 → 最低一档的可比价（按 5 秒 / 每次）。没规则就是 None。"""
    if not isinstance(estimate, dict):
        return None
    values: list[float] = []
    for rule in _rows(estimate.get("rules")):
        try:
            amount = float(rule.get("amount") or 0)
        except (TypeError, ValueError):
            continue
        if amount <= 0:
            continue
        values.append(amount * DEFAULT_SECONDS
                      if str(rule.get("per") or "") == "duration" else amount)
    return min(values) if values else None


def price_text(estimate: Any) -> str:
    """给人读的起价：按秒的写每秒价，按次的写每次价。"""
    unit = unit_price(estimate)
    if unit is None:
        return ""
    per_sec = [float(rule.get("amount") or 0) for rule in _rows(estimate.get("rules"))
               if str(rule.get("per") or "") == "duration"]
    if per_sec and min(per_sec) * DEFAULT_SECONDS <= unit * 1.001:
        return "¥%g/秒起" % round(min(per_sec), 4)
    return "¥%g/次起" % round(unit, 4)


def tier_of(declared: dict | None) -> str:
    """声明的档位（flagship / standard / economy），没声明或不认识就是空串。"""
    value = str((declared or {}).get("tier") or "").strip().lower()
    return value if value in TIER_RANK else ""


def family_of(name: str, declared: dict | None = None) -> str:
    """同族键：插件声明 `family` 就用它，否则退回型号名本身（等于不去重）。"""
    own = str((declared or {}).get("family") or "").strip().lower()
    return own or str(name or "").strip().lower()


def kind_of(declared: dict | None = None, name: str = "") -> str:
    """产物类型：声明动作 > 声明产物 > 上游硬端点 > 上游模态 > 型号名启发。

    上游的 `openai` 只能说明走通用协议，不能说明产物是什么——拿它当分类依据
    会把视频型号归成文本模型。2026-12-23 修订：以前认不出就空着，前端
    `capability || 'image'` 把未知型号一律显示成图片；现在模态声明与强语义
    型号名也参与（与 capability.guess_capability 同一口径），entries 能力
    不再为空。真认不出仍返回空，由 entries 用连接领域/分组兜底。
    """
    declared = declared or {}
    for item in ops_of(declared):
        head = str(item).split(".", 1)[0]
        if head in KIND_TEXT:
            return head
    for item in _list(declared.get("kinds") or declared.get("outputs")):
        head = str(item).split(".", 1)[0]
        if head in KIND_TEXT:
            return head
    cap = str(declared.get("capability") or "").strip().lower()
    if cap in KIND_TEXT:
        return cap
    kind = ops_def.endpoint_kind(declared.get("endpoints"))
    if kind:
        return kind
    kind = capability_mod.modality_kind(
        declared.get("output_modalities") or declared.get("modality") or ())
    if kind:
        return kind
    return capability_mod.name_capability_hint(name)


def action_text(declared: dict | None = None) -> str:
    """能力短语：声明动作 > 上游硬端点 > 声明产物 > 上游协议说法。全都没有就是空串。"""
    declared = declared or {}
    ends = declared.get("endpoints")
    seen: list[str] = [ACTION_TEXT[str(item)] for item in ops_of(declared)
                       if str(item) in ACTION_TEXT]
    if seen:
        return " · ".join(dict.fromkeys(seen))[:60]
    if ops_def.endpoint_kind(ends):
        return " · ".join(dict.fromkeys(ops_def.endpoint_text(ends)))[:60]
    kinds = _list(declared.get("kinds") or declared.get("outputs"))
    names = [KIND_TEXT[item] for item in kinds if item in KIND_TEXT]
    if names:
        return "%s生成" % names[0]
    return " · ".join(dict.fromkeys(ops_def.endpoint_text(ends)))[:60]


def _range_text(param: dict) -> str:
    """时长 / 数量这类数值参数 → `4–15 秒` 这样的区间。"""
    label = str(param.get("label") or "")
    low, high = param.get("min"), param.get("max")
    unit = "秒" if "秒" in label or "duration" in label.lower() else (
        "个" if "数量" in label or "count" in label.lower() else "")
    try:
        low_i, high_i = int(low), int(high)
    except (TypeError, ValueError):
        return ""
    if low_i <= 0 and high_i <= 0:
        return ""
    if low_i == high_i:
        return "%d%s" % (low_i, unit)
    return "%d–%d%s" % (low_i, high_i, unit) if low_i else "≤%d%s" % (high_i, unit)


def _options_text(param: dict) -> str:
    """选项 → `480p/720p`、`1K/2K/4K` 这样的短枚举。

    像素枚举（`1024x1024`、`864x1536`…）一列能排八个，逐个写进说明是噪音，
    对选型也没用——统一折成「N 档尺寸」。
    """
    rows = _rows(param.get("options"))
    if not rows:
        return ""
    tiers: list[str] = []
    for item in rows:
        tier = str(item.get("tier") or "").strip()
        if tier and tier not in tiers:
            tiers.append(tier)
    if tiers:
        return "/".join(tiers[:3]) if len(tiers) <= 3 else "%s 等 %d 档" % (
            "/".join(tiers[:3]), len(tiers))
    values: list[str] = []
    for item in rows:
        value = str(item.get("value") or "").strip()
        if value and value not in values:
            values.append(value)
    if not values:
        return ""
    if all(len(v) >= 3 and v.replace("x", "").isdigit() for v in values):
        return "%d 档尺寸" % len(values) if len(values) > 1 else values[0]
    if len(values) <= 3:
        return "/".join(values)
    return "%s 等 %d 档" % ("/".join(values[:3]), len(values))


def param_text(params: Any) -> str:
    """参数要点：时长、分辨率/档位、画面比例——只写「会改变选型」的那几项。"""
    if not isinstance(params, dict):
        return ""
    parts: list[str] = []
    span = _range_text(params.get("duration") if isinstance(params.get("duration"), dict) else {})
    if span:
        parts.append(span)
    for key in ("tier", "resolution"):
        opts = _options_text(params.get(key)) if isinstance(params.get(key), dict) else ""
        if opts:
            parts.append(opts)
            break
    if params.get("aspect_ratio"):
        parts.append("比例可调")
    if len(params) > 3:
        parts.append("参数 %d 项" % len(params))
    return " · ".join(parts)


def brief(name: str, declared: dict | None = None) -> str:
    """说明：声明的人话优先，没有才按数据拼「能干什么 · 参数 · 起价」。"""
    declared = declared or {}
    own = str(declared.get("description") or "").strip()
    if own:
        return own[:240]
    parts: list[str] = []
    action = action_text(declared)
    if action:
        parts.append(action)
    params = param_text(declared.get("params"))
    if params:
        parts.append(params)
    price = price_text(_estimate(declared))
    if price:
        parts.append(price)
    return (" · ".join(parts) or "未声明用途与参数")[:240]


def price_band(unit: float) -> float:
    """可比价的数量级：0.044 与 0.06 同档，0.02 与 0.9 差三档。"""
    return round(math.log(max(unit, 1e-6)) / math.log(PRICE_STEP), 1)


def order_key(row: dict) -> tuple:
    """排序键：有价优先 → 价格档 → 声明档位高 → 基础动作优先 → 精确价低。

    `tier` 只在**同价档内**起作用：用户说「导入时优先低价」，让旗舰型号凭着
    `flagship` 就排到贵十倍的型号前面，等于没听这条。

    「基础动作优先」指同一族同价时 `文生*` 排在 `图生*` / `参考生*` 前面——
    同族那几个动作通常同价、同名不同后缀，光按名字排会把 `i2v` 排到 `t2v`
    前面，默认勾选就漏掉了最常用的那个。动作顺序取协议词表 `ACTION_TEXT`。
    """
    unit = row.get("unit_price")
    ops = [str(item) for item in (row.get("ops") or [])]
    rank = [list(ACTION_TEXT).index(item) for item in ops if item in ACTION_TEXT]
    action_rank = min(rank) if rank else len(ACTION_TEXT)
    if unit is None:
        return (1, 0.0, -TIER_RANK.get(row.get("tier") or "", 1), action_rank,
                row.get("name") or "")
    return (0, price_band(float(unit)), -TIER_RANK.get(row.get("tier") or "", 1),
            action_rank, float(unit), row.get("name") or "")


def entries(names: Iterable[str], declared: dict[str, dict] | None = None,
            imported: Iterable[str] = (), metas: dict[str, dict] | None = None,
            group: str = "", domains: Iterable[str] = ()) -> list[dict]:
    """目录型号 → 排好序的展示项。

    `declared` 是厂商插件声明（按裸名小写索引），`metas` 是拉目录时存下的上游
    元数据（端点类型 / 归属），`imported` 是已导入的型号名。返回项自带
    `description` / `capability` / `price` / `tier` / `recommended`，前端照顺序画即可。

    型号名一律收敛成**不带渠道前缀的裸名**：目录里两种写法都存在
    （`seedance-2.0-mini-t2v` 与 `zzai/seedance-2.0-mini-t2v`），带前缀那批
    与声明、已导入条目全都对不上——说明是空的、已导入的还显示成「未导入」。
    """
    declared = {str(k).lower(): v for k, v in (declared or {}).items() if isinstance(v, dict)}
    metas = {str(k).lower(): v for k, v in (metas or {}).items() if isinstance(v, dict)}
    done = {str(item).split("/")[-1].lower() for item in imported or []}
    rows: list[dict] = []
    seen: set[str] = set()
    for raw in names:
        full = str(raw or "").strip()
        bare = full.split("/")[-1]
        # 大小写敏感的厂商里 CaseModel / casemodel 是两个型号，按小写去重
        # 会静默丢一个（2026-12-23 P2-3）；只按完整写法去重。
        # 带斜杠的真实名（vendor/model-8B、vendor/model/dev）声明按全名索引，
        # 命中时展示名保留全名，否则采纳时对不上目录原名。
        if not bare:
            continue
        own = declared.get(full.lower()) or declared.get(bare.lower()) or {}
        shown = full if full.lower() in declared else bare
        # 展示名相同即同一型号的两种写法（zzai/x 与 x）只留一条；
        # 展示名大小写不同仍是两个型号，不按小写去重。
        if shown in seen:
            continue
        seen.add(shown)
        # 上游元数据只补声明里没有的键（端点类型 / 归属），声明永远优先。
        meta = {**(metas.get(full.lower()) or metas.get(bare.lower()) or {}), **own}
        estimate = _estimate(meta)
        rows.append({
            "name": shown,
            "label": str(meta.get("label") or shown),
            "description": brief(shown, meta),
            # 能力不许为空：声明/端点/模态/名字都认不出时按连接领域/分组兜底，
            # 与 adopt 落盘口径一致，前端不用再 `|| 'image'` 猜。
            "capability": kind_of(meta, shown) or capability_mod.guess_capability(
                group=group, domains=domains, name=shown),
            "ops": ops_of(meta),
            "tier": tier_of(meta),
            "family": family_of(shown, meta),
            "price": price_text(estimate),
            "unit_price": unit_price(estimate),
            "declared": bool(own),
            "imported": shown.lower() in done or bare.lower() in done,
            "recommended": False,
            "suggested": False,
        })
    rows.sort(key=order_key)
    _mark_suggested(rows)
    _mark_recommended(rows)
    return rows


def _mark_suggested(rows: list[dict]) -> None:
    """默认勾选：每种产物按排序取前 TOP_K 条未导入的。

    这是「导入时优先低价」的字面落点——勾上的就是最便宜的那几条。与
    `recommended`（打标签）分开：标签要按 `family` 去重，免得一屏全是同族；
    默认勾选不去重，否则同族的另外几个动作会被漏掉。
    """
    count: dict[str, int] = {}
    for row in rows:
        cap = row.get("capability") or ""
        if row.get("imported") or not cap or not row.get("ops") or row.get("suggested"):
            continue
        if count.get(cap, 0) >= TOP_K:
            continue
        count[cap] = count.get(cap, 0) + 1
        row["suggested"] = True


def _mark_recommended(rows: list[dict]) -> None:
    """给每种产物挑几条「先试试这几个」并打标签。

    只给**声明过动作**的未导入型号：动作用 `ops` 是插件作者写的，不是这里按名字
    猜的。没声明的型号照常排在列表里（低价在前），只是不占推荐位——把一堆
    「不知道能干什么」的排到最前面，比不推荐更糟。

    同 `family` 只占一个标签：同一个型号的四个动作不必每个都标「推荐」；
    `family` 也是插件声明的，没写就各算各的。
    """
    taken: dict[str, set[str]] = {}
    count: dict[str, int] = {}
    for row in rows:
        if row.get("imported") or row.get("recommended"):
            continue
        cap = row.get("capability") or ""
        if not cap or not row.get("ops"):
            continue
        used = taken.setdefault(cap, set())
        fam = row.get("family") or row.get("name")
        if fam in used:
            continue
        if count.get(cap, 0) >= TOP_K:
            continue
        used.add(fam)
        count[cap] = count.get(cap, 0) + 1
        row["recommended"] = True


def entries_for(provider_id: str) -> list[dict]:
    """读这条连接的上游目录，补上厂商声明与上游元数据，返回排好序的展示项。"""
    from . import provider_store, vendor_catalog

    catalog = provider_store.catalog_of(provider_id)
    names = [str(item) for item in (catalog.get("models") or []) if str(item).strip()]
    try:
        declared = vendor_catalog.declared_models(provider_id)
    except Exception:  # noqa: BLE001 - 插件层坏了不该让导入面板打不开
        declared = {}
    imported = [str(m.get("name") or m.get("id") or "")
                for m in provider_store.models(provider_id)]
    provider = provider_store.provider_of(provider_id) or {}
    return entries(names, declared, imported, catalog.get("meta") or {},
                   group=vendor_catalog.group_of(str(provider.get("policy_id") or "")),
                   domains=provider.get("domains") or [])
