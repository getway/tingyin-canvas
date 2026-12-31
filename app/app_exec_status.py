# -*- coding: utf-8 -*-
"""按实际派单渠道探活（从 app_exec 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from . import channel_plugins, channels, comfy, config


def dispatch_status(targets: list[dict], channel_id: str = "") -> dict:
    """候选里任一台在线即在线，逐台结果一并给出（不带凭据）。"""
    reg = channels.load()
    default_id = str(reg.get("default") or "")
    channel = channels.find(reg, channel_id or default_id) or {}
    if not targets:
        current = channel_plugins.resolve()
        online = comfy.online()
        return {"online": online, "url": current["base"],
                "channel_id": current["id"], "channel_name": current["name"],
                "targets": [{"label": current["name"], "base": current["base"],
                             "online": online}],
                "basis": "plugin-default"}
    with ThreadPoolExecutor(max_workers=min(8, len(targets))) as pool:
        states = list(pool.map(lambda t: comfy.alive(t, timeout=2.0), targets))
    rows = [{"label": str(t.get("label") or t.get("key") or ""),
             "base": str(t.get("base") or ""), "online": bool(state)}
            for t, state in zip(targets, states)]
    first_online = next((r for r in rows if r["online"]), None)
    return {"online": first_online is not None,
            "url": (first_online or rows[0])["base"],
            "channel_id": channel_id or default_id,
            "channel_name": str(channel.get("name") or ""),
            "targets": rows, "basis": "dispatch-channel",
            "generation": bool(config.GENERATION_ENABLED)}
