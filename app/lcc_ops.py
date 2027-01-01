# -*- coding: utf-8 -*-
"""LightCC 状态机辅助层：渠道登记、aStatus 判定、访问地址候选与定时口径。"""
from __future__ import annotations

import time
from datetime import datetime

from .lcc_client import app_link_url
from .xgy_ops import (
    ACTIVE_PHASES, ConflictError, DefaultChannelOps, DEPLOY_TIMEOUT,
    HEALTH_TIMEOUT, INTERVAL_CAP, INTERVAL_MIN, MAX_CONSECUTIVE,
    default_queue_idle as _default_queue, error_kind, fmt_time,
    grab_interval, parse_ts, probe_comfy, quiet,
)

CHANNEL_NAME = "LightCC GPU"
_RUNNING_STATUS = {"1", "running", "online", "开机", "运行"}
_GONE_STATUS = {"6", "destroyed", "deleted", "released", "terminated", "销毁", "已销毁", "已释放"}


def is_running_status(inst: dict | None) -> bool:
    """aStatus：0创建中 / 1运行中 / 2关机 / 3启动中 / 4关机中 / 6销毁 / 7异常。"""
    if not inst:
        return False
    raw = str(inst.get("aStatus") if inst.get("aStatus") is not None else "").strip().lower()
    return raw in _RUNNING_STATUS or any(
        word in raw for word in ("run", "online", "开机", "运行", "已启动"))


def is_gone_status(inst: dict | None) -> bool:
    """aStatus == 6（销毁）或终态销毁词：实例已在平台侧销毁。"""
    if not inst:
        return False
    raw = str(inst.get("aStatus") if inst.get("aStatus") is not None else "").strip().lower()
    return raw in _GONE_STATUS or any(
        word in raw for word in ("destroy", "deleted", "released", "terminated", "销毁", "已释放"))


def candidate_urls(cfg: dict, inst: dict | None, port: int = 0) -> list[str]:
    """按优先级给出可能的 ComfyUI / 画布地址：用户覆写 > 端口推导 > appLink。

    LightCC 的端口转发URL 由平台分配子域，官方 API 只保证详情里的 appLink；
    因此允许用户粘贴浏览器地址栏里的实际地址（comfy_url_override），
    也兼容 ``https://<token>:<port>.online.lightcc.cloud`` 的推导格式。
    """
    inst = inst or {}
    override = str(cfg.get("comfy_url_override") or "").strip() if port == 8188 \
        else str(cfg.get("canvas_url_override") or "").strip()
    app_link = str(inst.get("appLink") or "").strip()
    derived = app_link_url(app_link, int(port or 0))
    out: list[str] = []
    for url in (override, derived, app_link):
        if url and url not in out:
            out.append(url)
    return out


def format_stop_time(ts: float) -> str:
    """本地时间戳 → LightCC 定时停止要求的 yyyy-MM-dd HH:mm:ss。"""
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(float(ts)))


def parse_stop_time(text: str) -> float | None:
    """yyyy-MM-dd HH:mm:ss → 本地时间戳。"""
    try:
        return datetime.strptime(str(text or "").strip(), "%Y-%m-%d %H:%M:%S").timestamp()
    except ValueError:
        return None


def default_channel_ops(channels_module=None):
    return DefaultChannelOps(channels_module, channel_name=CHANNEL_NAME)


default_queue_idle = _default_queue


def merge_notify_log(top: list, job_log: list | None) -> list:
    """顶层的通知记录与当前 job 内的记录合并去重，按时间排序取最近 50 条。"""
    out = list(top or [])
    def key(r):
        return (r.get("at"), r.get("event"), r.get("title"), str(r.get("results")))
    seen = {key(r) for r in out if isinstance(r, dict)}
    for r in (job_log or []):
        if isinstance(r, dict) and key(r) not in seen:
            out.append(r)
    return sorted(out, key=lambda r: r.get("at") or 0)[-50:]


__all__ = [
    "ACTIVE_PHASES", "CHANNEL_NAME", "ConflictError", "DEPLOY_TIMEOUT",
    "HEALTH_TIMEOUT", "INTERVAL_CAP", "INTERVAL_MIN", "MAX_CONSECUTIVE",
    "candidate_urls", "default_channel_ops", "default_queue_idle", "error_kind",
    "fmt_time", "format_stop_time", "grab_interval", "is_gone_status",
    "is_running_status", "merge_notify_log",
    "parse_stop_time", "parse_ts", "probe_comfy", "quiet",
]
