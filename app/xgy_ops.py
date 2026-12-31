# -*- coding: utf-8 -*-
"""仙宫云状态机辅助层：渠道登记、ComfyUI 探活与状态格式化工具。"""
from __future__ import annotations

import time
from datetime import datetime

CHANNEL_NAME = "仙宫云 GPU"
IMAGE_FEE = 0.2  # 平台镜像费兜底值（¥/小时）；实际以 /open/image 与实例的 image_price / price_per_hour 为准
INTERVAL_MIN = 5.0
INTERVAL_CAP = 300.0
MAX_CONSECUTIVE = 30
DEPLOY_TIMEOUT = 30 * 60
HEALTH_TIMEOUT = 10 * 60
ACTIVE_PHASES = ("grabbing", "deploying", "running", "destroying")
_RUNNING_WORDS = ("run", "online", "开机", "运行", "已启动", "启动完成")
_GONE_WORDS = ("destroy", "deleted", "released", "terminated", "已销毁", "已释放", "已删除")
_BOOTING_WORDS = ("boot", "start", "deploy", "pending", "creating", "开机", "启动")


class ConflictError(ValueError):
    """已有活跃 job 时再抢卡（路由映射 409）。"""


def grab_interval(cfg: dict) -> float:
    """配置间隔钳制 [5, 3600]，防打爆上游 API。"""
    try:
        return min(3600.0, max(INTERVAL_MIN, float(cfg.get("grab_interval_seconds") or 20)))
    except (TypeError, ValueError):
        return 20.0


def error_kind(exc: Exception) -> str:
    return str(getattr(exc, "kind", "") or "api")


def fmt_time(ts: float | None) -> str:
    return time.strftime("%m-%d %H:%M", time.localtime(ts)) if ts else "未定"


def quiet(fn, default=None):
    try:
        return fn()
    except Exception:  # noqa: BLE001 清理/探活路径容错
        return default


def parse_ts(value) -> float | None:
    if value in (None, "", 0):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def is_running_status(inst: dict | None) -> bool:
    """是否已开机：字段以实机为准，宽松匹配。"""
    if not inst:
        return False
    raw = " ".join(
        str(inst.get(k) or "")
        for k in ("status", "state", "instance_status", "status_text")
    ).lower()
    return any(word in raw for word in _RUNNING_WORDS)


def is_gone_status(inst: dict | None) -> bool:
    """实例已在平台侧销毁/释放（非关机可重启态）：实测 /open/instance/<id> 对已销毁实例
    仍返回 dict 且 status='destroyed'，仅判 inst is None 会永远当成运行中。"""
    if not inst:
        return False
    raw = " ".join(
        str(inst.get(k) or "")
        for k in ("status", "state", "instance_status", "status_text")
    ).lower()
    return any(word in raw for word in _GONE_WORDS)


def instance_status(inst: dict | None) -> str:
    """取平台实例状态原文（小写）。实测关机备份中为 shutdown_backing_up，备份完 shutdown。"""
    if not inst:
        return ""
    for key in ("status", "state", "instance_status", "status_text"):
        raw = str(inst.get(key) or "").strip().lower()
        if raw:
            return raw
    return ""


def image_fee_of(img: dict | None, fallback: float = IMAGE_FEE) -> float:
    """镜像费取平台 /open/image 返回的 price（不同镜像不同：v2 ¥0.20、v3 ¥0.10），
    字段缺失时才退回兜底值。"""
    if isinstance(img, dict):
        for key in ("price", "image_price", "price_per_hour"):
            value = img.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                return float(value)
    return float(fallback)


def power_of(inst_or_status) -> str:
    """实例电源态归一：running / booting / stopped；已销毁或认不出返回空串。"""
    raw = (instance_status(inst_or_status) if isinstance(inst_or_status, dict)
           else str(inst_or_status or "").strip().lower())
    if not raw or any(word in raw for word in _GONE_WORDS):
        return ""
    if any(word in raw for word in _RUNNING_WORDS):
        return "running"
    if any(word in raw for word in _BOOTING_WORDS):
        return "booting"
    return "stopped"


def probe_comfy(comfy_url: str, path: str):
    """同步 httpx 探活（R7：只在线程里调用）；失败回 None。"""
    if not comfy_url:
        return None
    try:
        import httpx
        resp = httpx.get(comfy_url.rstrip("/") + path, timeout=5)
        return resp if resp.status_code == 200 else None
    except Exception:  # noqa: BLE001
        return None


def default_queue_idle(comfy_url: str) -> bool | None:
    resp = probe_comfy(comfy_url, "/queue")
    if resp is None:
        return None  # 查不到绝不误杀
    data = quiet(resp.json, {}) or {}
    return not (data.get("queue_running") or data.get("queue_pending"))


class DefaultChannelOps:
    """渠道集成：远端 ComfyUI 登记成普通 comfyui 渠道，不另造管线。"""

    def __init__(self, channels_module=None, channel_name: str | None = None):
        self._mod = channels_module
        self.channel_name = str(channel_name or CHANNEL_NAME)

    def _channels(self):
        if self._mod is None:
            from . import channels
            self._mod = channels
        return self._mod

    def register(self, comfy_url: str, label: str, auto_switch: bool = True) -> dict:
        ch = self._channels()
        listing = ch.listing()
        prev = listing.get("default") if auto_switch else None
        hit = next(
            (c for c in listing.get("channels") or [] if c.get("name") == self.channel_name),
            None,
        )
        nodes = [{"url": comfy_url, "label": label, "concurrency": 1}]
        if hit:  # 同名渠道复用：先清空 nodes 再挂新节点（new_nodes 是追加语义）
            ch.update(hit["id"], {"nodes": [], "new_nodes": nodes})
            cid = hit["id"]
        else:
            cid = (ch.create({"name": self.channel_name, "new_nodes": nodes}) or {}).get("channel")
        if prev == cid:
            prev = "ch-local"
        if auto_switch and cid:
            ch.set_default(cid)
        return {"channel_id": cid, "prev_default": prev}

    def unregister(self, cid: str | None, prev_default: str | None) -> None:
        if not cid:
            return
        ch = self._channels()
        current = quiet(lambda: ch.listing().get("default"))
        quiet(lambda: ch.delete(cid))  # 渠道已不存在也算清完
        restored = (
            prev_default
            and prev_default != cid
            and quiet(lambda: ch.set_default(prev_default), False) is not False
        )
        if not restored and current == cid:
            quiet(ch.clear_default)

    def exists(self, cid: str | None) -> bool:
        rows = quiet(lambda: self._channels().listing().get("channels"), []) or []
        return bool(cid) and any(c.get("id") == cid for c in rows)
