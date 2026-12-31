# -*- coding: utf-8 -*-
"""版本与扩展能力视图：主干保持单一开源代码库，附加能力由本地扩展声明。

判据是「对应扩展已加载且启用」：
  - 开源版 = 纯主干（无 internal 级扩展），`mark()` 返回 `open`；
  - 内部版 = 主干 + 带 `edition_tier: "internal"` 的本地扩展，`mark()` 返回 `internal`。

`data/edition.json` 保留「只做关、不做开」的调试开关：写了 `enabled: false` 可以临时
关掉已加载的某项能力，写了 `true` 也无法凭空开出一个未安装的扩展。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import config

FILE_NAME = "edition.json"

# hardcode-audit: ui-form —— 版本徽标与内部能力说明文案（界面形态，不是模型清单）
# 基线内部能力说明：开源版 / 云端版未装配对应扩展时，界面**仍保留入口**并标「内部版专享」，
# 让用户知道有这项能力、也知道去哪拿；这里只补文案，不补任何可执行实现。
# 判据仍是「模块在不在」：缺扩展时 available 恒为 False，`edition.json` 写 true 也开不出；
# 内部版加载 doubao 扩展后，扩展自己声明的 FeatureSpec 覆盖本条（available=True）。
# hardcode-ok: ui-form —— 内部版专享的界面说明文案唯一来源
INTERNAL_CATALOG: dict[str, dict[str, str]] = {
    "doubao": {
        "label": "豆包",
        "tag": "本机浏览器",
        "summary": "用你本机浏览器里已登录的豆包账号出片，不占 ComfyUI 的机器。",
        "detail": "账号登录、额度看管、参考图上传与产物回收都在这一套里；"
                  "画布与 AI 应用把它当成一条普通执行渠道，模型和参数照常选。",
    },
}

INTERNAL_ACCESS_NOTE = "内部版专享，当前仅提供给打赏用户；打赏后按下方联系方式获取（备注「已打赏」）。"

MARK: dict[str, dict[str, str]] = {
    "internal": {
        "kind": "internal",
        "label": "内部版",
        "note": "已加载内部扩展模块（本机浏览器渠道等），随私有扩展包分发",
    },
    "cloud": {
        "kind": "cloud",
        "label": "云端版",
        "note": "云端镜像部署：更新随镜像版本走，不在本机装安装包",
    },
    "open": {
        "kind": "open",
        "label": "开源版",
        "note": "开源主干：完整画布、资产库与统一生成通道；附加能力通过本地扩展包按需装配",
    },
}


def path() -> Path:
    """覆盖配置放数据目录：升级冲不掉，用户也好找。"""
    return Path(config.DATA_DIR) / FILE_NAME


def _cfg() -> dict[str, Any]:
    """``{"features": {"<name>": {"enabled": false}}}``，读不出来就当没有。"""
    try:
        raw = json.loads(path().read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    feats = raw.get("features")
    return feats if isinstance(feats, dict) else {}


def _feature_specs() -> dict[str, Any]:
    try:
        from . import ext
        return ext.registry.feature_specs()
    except Exception:                        # noqa: BLE001
        return {}


def available(name: str) -> bool:
    """已加载扩展声明了该能力，且没被 `edition.json` 显式关掉。"""
    key = str(name or "").strip()
    if not key or key not in _feature_specs():
        return False
    slot = _cfg().get(key)
    return not (isinstance(slot, dict) and slot.get("enabled") is False)


def features() -> dict[str, dict[str, Any]]:
    """给前端的扩展能力清单：可用性 + 说明文案 +（不可用时的）获取方式。

    扩展已加载的项以扩展声明为准；`INTERNAL_CATALOG` 里的基线项即使扩展没装，
    也以 `available=False` 留在清单里 —— 开源/云端版据此保留「内部版专享」入口
    与打赏获取方式，而不是把这项能力从界面上整个抹掉。
    """
    out: dict[str, dict[str, Any]] = {}
    how: dict[str, Any] = {}
    for name, spec in _feature_specs().items():
        avail = available(name)
        if not avail and not how:
            how = howto()
        out[name] = {
            "name": name,
            "label": spec.label,
            "tag": spec.tag,
            "summary": spec.summary,
            "detail": spec.detail,
            "available": avail,
            "how": {} if avail else how,
        }
    for name, base in INTERNAL_CATALOG.items():
        if name in out:
            continue
        if not how:
            how = howto()
        out[name] = {
            "name": name,
            "label": base["label"],
            "tag": base["tag"],
            "summary": base["summary"],
            "detail": base["detail"],
            "available": False,
            "how": how,
        }
    return out


def gate(name: str) -> dict[str, Any]:
    """单个能力的门面：可用就直接说可用，不可用连获取方式一起给。"""
    row = features().get(name)
    if row is None:
        return {"name": name, "available": False, "label": name, "summary": "",
                "detail": "", "tag": "", "how": howto()}
    row["how"] = howto() if not row["available"] else {}
    return row


def internal() -> bool:
    """是否已加载 `edition_tier == "internal"` 的本地扩展。"""
    try:
        from . import ext
        return ext.registry.has_internal_extension()
    except Exception:                        # noqa: BLE001
        return False


def mark() -> dict[str, str]:
    """界面用的版本类型：`{kind, label, note}`（服务端注入页面 / 接口下发）。

    云端版由镜像注入 SIMPLE_EDITION=cloud 声明（同主干部署形态，无扩展判据）；
    其余按内部扩展是否加载分 internal / open。
    """
    import os
    if os.environ.get("SIMPLE_EDITION", "").strip().lower() == "cloud":
        return dict(MARK["cloud"])
    return dict(MARK["internal" if internal() else "open"])


def howto() -> dict[str, Any]:
    """获取扩展 / 内部版的方式：从 distribution 配置与作者常量读取，不硬编码私链。"""
    try:
        from . import __reward_note__, __reward_wechat__, distribution
        cfg = distribution.load()
    except Exception:                        # noqa: BLE001 - 缺依赖就降级
        return {"url": "", "contact": "", "note": ""}

    block = cfg.get("internal")
    block = dict(block) if isinstance(block, dict) else {}
    base_note = str(block.get("note") or "").strip()[:200] \
        or str(__reward_note__ or "").strip()[:200]
    return {
        "url": distribution._safe_url(block.get("url")) or "",
        "contact": str(block.get("contact") or "").strip()[:120]
                   or str(__reward_wechat__ or "").strip()[:120],
        "note": (INTERNAL_ACCESS_NOTE + (" " + base_note if base_note else ""))[:200],
    }

