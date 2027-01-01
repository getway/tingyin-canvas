# -*- coding: utf-8 -*-
"""公告拉取：从 hub（自建版本/公告服务）取当前生效的公告，带缓存与静默降级。

与 `update_check` 同一套纪律，但语义更宽松——更新检查失败要告诉用户「没查成」，
公告失败只需要安静地当作「没有公告」：一条维护通知拉不下来，不该在侧栏挂一块
红色报错。

三条边界：
  1. **只读**。不缓存到磁盘、不写任何文件，内存缓存按 TTL 过期。
  2. **失败即空**。hub 不可达 / 超时 / 格式不对，一律返回 `items: []`，另外带
     `reachable: false` 让调用方（未来的设置页公告列表）能区分「没有公告」和
     「没连上」。
  3. **字段不透传嵌套对象**。公告体是后台管理员手打的文本，白名单取标量。
"""
from __future__ import annotations

import threading
import time
from typing import Any

import httpx

from . import __version__, config, proxy_env

# 缓存 TTL：公告不是即时消息，10 分钟足够新；`force=1`（未来公告页刷新按钮）跳过。
_TTL = 600
_FAIL_TTL = 300

_LOCK = threading.Lock()
_CACHE: dict[str, Any] = {"at": 0.0, "data": None}

# 公开接口返回的公告字段就这些；新增字段时在后台 `_shape` 与这里同步加。
_ITEM_FIELDS = ("id", "level", "title", "body", "pinned",
                "starts_at", "ends_at", "updated_at")


def _fetch(timeout: float) -> list[dict]:
    """请求 hub 公开公告接口，返回归一后的 items；失败抛异常由上层兜。"""
    url = str(config.HUB_NOTICES_URL or "").strip()
    if not url:
        return []
    with httpx.Client(timeout=httpx.Timeout(timeout), follow_redirects=True,
                      **proxy_env.httpx_kwargs(url)) as client:
        response = client.get(url, headers={
            "User-Agent": f"libtvs-simple/{__version__}",
            "Accept": "application/json",
        })
    response.raise_for_status()
    payload = response.json()
    items = payload.get("items") if isinstance(payload, dict) else None
    if not isinstance(items, list):
        return []
    out: list[dict] = []
    for raw in items:
        if not isinstance(raw, dict):
            continue
        out.append({key: raw.get(key) for key in _ITEM_FIELDS if key in raw})
    return out


def status(force: bool = False) -> dict:
    """返回 `{ok, reachable, items, cached}`。失败不抛——公告是装饰性信息。"""
    with _LOCK:
        cached = _CACHE.get("data")
        age = time.time() - float(_CACHE.get("at") or 0)
        ttl = _TTL if (cached and cached.get("reachable")) else _FAIL_TTL
        if cached and not force and age < ttl:
            return dict(cached, cached=True)
        try:
            items = _fetch(config.UPDATE_TIMEOUT)
            data = {"ok": True, "reachable": True, "items": items}
        except Exception:  # noqa: BLE001 - 公告拉不到就当没有，不往上传异常
            data = {"ok": True, "reachable": False, "items": []}
        _CACHE["data"] = data
        _CACHE["at"] = time.time()
        return dict(data, cached=False)


def reset() -> None:
    """清空缓存（测试用）。"""
    with _LOCK:
        _CACHE["data"] = None
        _CACHE["at"] = 0.0
