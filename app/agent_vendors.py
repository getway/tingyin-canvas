# -*- coding: utf-8 -*-
"""AI 助手的「厂商卡」数据：一家厂商 + 它支持哪几种接入方式，只有这一份来源。

为什么要有这一层
----------------
「新建助手」其实要回答两个问题：**连哪家**、**怎么连**。第二问的两种答案在
计费上正好相反：

  - ``openai``（OpenAI 接口）：填这家给的地址与 Key，每轮按 token 计费 ——
    ``credits: true``，卡片上标「需积分」；
  - ``webchat``（网页版）：用本机已登录的那个网页账号，不填 Key、不扣积分 ——
    ``credits: false``，卡片上标「免积分」。

两张表各管一段，本模块只做配对，**页面不认识任何厂商 id / 域名 / 地址**：

  - 有 API 的厂商：``workflows/_spec/vendors.json``（与「设置 → 模型接入」同一份，
    加一家 = 加一条数据）；
  - 能用网页顶替的站点：``app/webchat/sites.py``，用 ``vendor`` 指回厂商 id
    （加一个站点 = 加一条数据，前端自动多一种「免积分」接法）。

同一家两种都支持时（现在是 DeepSeek），卡片同时挂两个徽标，第二排「接入方式」
让用户自己选。**模式的顺序即默认**：免积分排在前面，因为它是「不花钱就能先试」
的那条；改成收费优先只需要调这个顺序。

``custom`` 也在这里占一张卡：它是「表外的接法」，让前端的厂商网格只有一个
数据来源，不必在 JS 里补分支。
"""
from __future__ import annotations

from typing import Any

from . import vendor_catalog
try:
    from .webchat import sites as wc_sites
except ImportError:                     # 开源包不含网页版助手（见 app/edition.py）
    wc_sites = None

MODE_API = "openai"
MODE_WEB = "webchat"
MODE_CLI = "cli"

# 「OpenAI 接口」这一种接法的固定形状：地址与预设型号按厂商填，计费口径一样。
_API_MODE: dict[str, Any] = {
    "mode": MODE_API,
    "label": "OpenAI 接口",
    "badge": "需积分",
    "credits": True,
    "note": "填这家的 Key 与地址，按 token 计费。",
    "agent_type": "openai-http",
    "base_url": "",
    "models": [],
}


def serves_chat(vendor: dict[str, Any]) -> bool:
    """能不能当「AI 助手」的底座：这家得提供对话（text）能力。

    早先这一条写的是「domains 全是 text」——那样硅基流动、智谱、百炼这些
    「对话 + 生图」的厂商会被整家挡掉，可它们恰恰是常用的中转。判据改成
    「含 text 即可」：助手只需要对话模型，挑选与过滤由型号清单那边负责。
    """
    domains = [str(item) for item in (vendor or {}).get("domains") or []]
    return "text" in domains


def api_mode(vendor: dict[str, Any]) -> dict[str, Any]:
    row = dict(_API_MODE)
    row["base_url"] = str((vendor_catalog.site_of(vendor) or {}).get("base") or "")
    # 预设型号：只是候选（static_unverified 那张表的真源），填完 Key 可以「拉取模型」覆盖。
    # 只挑对话型号：§13.7 里助手只吃 uses=chat，生图型号进「模型」框会在
    # /chat/completions 上失败（A2A Fans 的预设恰好全是生图），等于给用户挖坑。
    # 前端拿到的是纯字符串数组、判不了用途，过滤只能落在这里这一处。
    row["models"] = [str(item.get("name") or "") for item in vendor_catalog.candidates(vendor)
                     if item.get("name") and "chat" in (item.get("uses") or [])]
    return row


def web_mode(site: dict[str, Any]) -> dict[str, Any]:
    credits = bool(site.get("credits", False))
    return {
        "mode": MODE_WEB,
        "label": "%s 网页版" % (site.get("label") or site.get("id") or ""),
        "badge": "需积分" if credits else "免积分",
        "credits": credits,
        "note": str(site.get("account_hint") or "用本机已登录的网页当模型，不填 Key。"),
        "agent_type": "%s-web" % site.get("id"),
        "site": str(site.get("id") or ""),
        "site_label": str(site.get("label") or ""),
        "account_label": str(site.get("account_label") or ""),
    }


def _card(vendor: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": vendor["id"],
        "label": vendor.get("label") or vendor["id"],
        "abbr": vendor.get("abbr") or vendor["id"][:2],
        "tone": vendor.get("tone") or "info",
        "desc": vendor.get("desc") or "",
        "console": vendor.get("console") or "",
        "signup": vendor.get("signup") or "",
        "docs": vendor.get("docs") or "",
        # 「拉取模型」要按这家的接法打 /models（本地 Ollama 与云厂商的问法不同）
        "policy_id": vendor.get("policy_id") or "openai-compatible",
        "custom": False,
        "local": False,
        "modes": [api_mode(vendor)],
    }


def _site_card(site: dict[str, Any], vendor_id: str) -> dict[str, Any]:
    """只在 vendors.json 里没有这家时才用：站点自己当一张卡（地址留空，只有网页版）。"""
    return {
        "id": vendor_id,
        "label": site.get("vendor_label") or site.get("label") or vendor_id,
        "abbr": (site.get("label") or vendor_id)[:2],
        "tone": "ok",
        "desc": "只有网页版：用本机已登录的账号对话，不走 API。",
        "console": "",
        "signup": "",
        "docs": "",
        "policy_id": "openai-compatible",
        "custom": False,
        "local": False,
        "modes": [],
    }


def _custom_card() -> dict[str, Any]:
    row = dict(_API_MODE)
    row["note"] = "表里没有的中转站 / 自建网关：自己填地址与 Key。"
    return {
        "id": "custom",
        "label": "自定义 / 中转站",
        "abbr": "自",
        "tone": "warn",
        "desc": "OpenAI 兼容地址自己填，按量计费。",
        "console": "", "signup": "", "docs": "",
        "policy_id": "openai-compatible",
        "custom": True,
        "local": False,
        "modes": [row],
    }


def _local_cli_card() -> dict[str, Any]:
    """本机命令行 agent：不填 Key、不按 token 计费，用它自己的账号额度。

    ``credits=False``：它不按 token 计费（走 CLI 自己的账号额度），卡片徽标因此是
    「免积分」。这不影响默认选中——这张卡在 ``sort`` 之后才 append，永远排在末尾，
    ``agDefaultPick`` 仍会先选到前面那条网页版。
    """
    return {
        "id": "local-cli",
        "label": "本机命令行 agent",
        "abbr": "CLI",
        "tone": "info",
        "desc": "用本机已登录的命令行 agent 当模型，不填 Key、不按 token 计费。",
        "console": "", "signup": "", "docs": "",
        "policy_id": "",
        "custom": False,
        # 不置 local：那个字段是「外部桌面助理」那一类接法的标记（2026-12-07 已拆除，
        # 卡片表里不许再出现）。本机 CLI 是**本地进程型 provider**，卡片右边显示
        # 「本机」靠的是 modes[].badge，不靠这个字段，别把两个语义混用。
        "local": False,
        "modes": [{
            "mode": MODE_CLI,
            "label": "本机 CLI",
            "badge": "本机",
            "credits": False,
            "note": "不填地址与 Key；工具仍在画布这一侧执行。首次使用要先去终端登录一次。",
            "agent_type": "cli-agent",
            "base_url": "",
            "models": [],
        }],
    }


def catalog() -> dict[str, Any]:
    """给助手表单的厂商卡：一家一条，``modes`` 按「先免积分」排。"""
    doc = vendor_catalog.doc()
    cards: list[dict[str, Any]] = []
    index: dict[str, dict[str, Any]] = {}
    for vendor in doc["vendors"]:
        if not serves_chat(vendor):
            continue
        card = _card(vendor)
        index[card["id"]] = card
        cards.append(card)
    # 网页版接法（`<站点>-web`）来自 `app/webchat/sites.py`；开源包里那份不在，
    # 这一圈直接跳过 —— 厂商卡片只剩接口型的，不是漏渲染。
    for site in (wc_sites.SITES.values() if wc_sites is not None else ()):
        vendor_id = str(site.get("vendor") or site.get("id") or "")
        if not vendor_id:
            continue
        card = index.get(vendor_id)
        if card is None:
            card = _site_card(site, vendor_id)
            index[vendor_id] = card
            cards.append(card)
        # 免积分排前面：默认选中它，用户点一下就能先试，再决定要不要买 Key
        card["modes"].insert(0, web_mode(site))
    # 有免积分接法的排最前（「先试再买」是默认路径），其余按厂商表原顺序
    cards.sort(key=lambda row: 0 if any(not m["credits"] for m in row["modes"]) else 1)
    cards.append(_local_cli_card())
    cards.append(_custom_card())
    return {"vendors": cards, "errors": list(doc.get("errors") or []),
            "path": "workflows/_spec/vendors.json"}


def get(vendor_id: str) -> dict[str, Any]:
    """按 id 取一张卡；取不到回 ``custom``（前端拿它兜底，不给「空白表单」）。"""
    want = str(vendor_id or "").strip().lower()
    rows = catalog()["vendors"]
    for row in rows:
        if row["id"] == want:
            return row
    for row in rows:
        if row["custom"]:
            return row
    return _custom_card()


def mode_of(vendor_id: str, mode: str) -> dict[str, Any]:
    """取某种接法；没有这种接法就当没指定，回第一条（顺序即默认）。"""
    card = get(vendor_id)
    want = str(mode or "").strip().lower()
    for row in card["modes"]:
        if row["mode"] == want:
            return row
    return card["modes"][0] if card["modes"] else dict(_API_MODE)
