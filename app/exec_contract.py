# -*- coding: utf-8 -*-
"""执行契约（多 URL / 并发 / 调度策略 / 四档超时）的纯校验。

从 `exec_pool` 拆出来：插件包规范（`plugin_spec`）要在装包时校验同一份契约，而
`exec_pool` 反过来要读插件的目录与内置声明 —— 两边都要这一块，所以它自己成一片叶子。
`exec_pool` 仍然导出 `normalize` / `ExecPoolError` 与全部常量，老调用方一行不用改。
"""
from __future__ import annotations

import re
import uuid
from typing import Any

from . import config, node_secrets
from .plugin_base import ENV_RE, PluginError, normalize_base

VERSION = 1
# 名额只算**启用中**的执行端：停用一台就释放一个名额（2026-12-22 全功能测试 P0：
# 以前停用不释放、又没有删除入口，累计 8 个旧地址后新地址永远加不进来）。
# 总数另设宽松上限防配置无限膨胀，停用的旧地址靠「删除执行端」清掉。
MAX_ENDPOINTS = 8
MAX_ENDPOINTS_TOTAL = 32
MAX_CONCURRENCY = 32
MAX_WORKERS = 64
POLICIES = ("least_queue", "round_robin", "weighted", "first_available")
MODES = ("thread", "serial")
DEFAULT_TIMEOUTS = {"request": 30, "poll": 3600, "interval": 1, "download": 300}
TIMEOUT_BOUNDS = {"request": (5, 600), "poll": (30, 86400),
                  "interval": (0.2, 60), "download": (10, 3600)}
DEFAULT_POLICY = "least_queue"
# 探测失败的端点记这个权重，保证 least_queue 永远排在健康端点之后。
# 记 0 会把「连不上」当成「队列最短」，实测会持续把任务派死再报 503/10061。
DEAD_PENALTY = 10 ** 6


class ExecPoolError(ValueError):
    """执行契约写错了：给能照着改的中文提示，绝不静默落盘。"""


def _int(value: Any, low: int, high: int, label: str, fallback: int) -> int:
    if value in (None, ""):
        return fallback
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise ExecPoolError(f"{label} 必须是整数") from exc
    if not low <= number <= high:
        raise ExecPoolError(f"{label} 必须在 {low}–{high} 之间")
    return number


def _float(value: Any, low: float, high: float, label: str, fallback: float) -> float:
    if value in (None, ""):
        return fallback
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise ExecPoolError(f"{label} 必须是数字") from exc
    if not low <= number <= high:
        raise ExecPoolError(f"{label} 必须在 {low}–{high} 之间")
    return number


def _endpoints(raw: Any) -> list[dict]:
    """执行端清单：地址只留 http(s)、不带账号密码（R14），空行直接丢。"""
    rows = raw.get("endpoints")
    if rows is None:
        rows = []
    if not isinstance(rows, list):
        raise ExecPoolError("endpoints 必须是数组（执行端清单）")
    if len(rows) > MAX_ENDPOINTS_TOTAL:
        raise ExecPoolError(
            f"执行端清单最多保留 {MAX_ENDPOINTS_TOTAL} 台（含停用的），现在有 {len(rows)} 台；"
            "先在渠道页删除用不上的旧执行端，再添加新的")
    seen, endpoints = set(), []
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            raise ExecPoolError(f"endpoints[{index}] 必须是对象")
        url = str(row.get("url") or "").strip()
        if not url:
            continue                      # 空行直接丢，前端留白行不改配置也能保存
        try:
            url = normalize_base(url)
        except PluginError as exc:
            raise ExecPoolError(f"第 {index + 1} 个执行端地址不合法：{exc}") from exc
        if url in seen:
            raise ExecPoolError(f"执行端地址重复：{url}")
        seen.add(url)
        eid = str(row.get("id") or "").strip()
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,39}", eid):
            eid = "ep-" + uuid.uuid5(uuid.NAMESPACE_URL, url).hex[:10]
        env = str(row.get("token_env") or "").strip()
        if env and not ENV_RE.match(env):
            raise ExecPoolError("执行端 token_env 只能是大写环境变量名")
        key_file = str(row.get("token_file") or "").strip()
        if key_file and not node_secrets.NAME_RE.fullmatch(key_file):
            raise ExecPoolError("执行端 token_file 只能是 node_secrets 里的密钥文件名")
        auth_type = str(row.get("auth_type") or "bearer").strip().lower()
        if auth_type not in ("bearer", "basic"):
            raise ExecPoolError("执行端 auth_type 只能是 bearer / basic")
        auth_user = str(row.get("auth_user") or "").strip()
        if auth_type == "basic" and (not auth_user or ":" in auth_user
                                     or len(auth_user) > 64):
            raise ExecPoolError("Basic 认证要填用户名（不含冒号，最长 64 位）")
        endpoints.append({
            "id": eid, "url": url,
            "label": str(row.get("label") or url)[:60],
            "enabled": row.get("enabled") is not False,
            "weight": _int(row.get("weight"), 1, 100, "weight", 1),
            "concurrency": _int(row.get("concurrency"), 1, MAX_CONCURRENCY, "concurrency", 1),
            "token_env": env,
            "token_file": key_file,
            "auth_type": auth_type,
            "auth_user": auth_user if auth_type == "basic" else "",
        })
    enabled = sum(1 for ep in endpoints if ep["enabled"])
    if enabled > MAX_ENDPOINTS:
        raise ExecPoolError(
            f"启用中的执行端已满（{enabled}/{MAX_ENDPOINTS}），新地址加不进来。"
            "解法：在渠道页停用或删除一台用不上的执行端（停用即释放名额，"
            "删除会连同它的地址一起清掉），再添加新的")
    return endpoints


def normalize(raw: Any, pid: str = "") -> dict:
    """Fail-loud 清洗。地址只留 http(s)、不带账号密码（R14）。"""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ExecPoolError("执行配置必须是对象")
    endpoints = _endpoints(raw)
    policy = str(raw.get("load_policy") or DEFAULT_POLICY).strip()
    if policy not in POLICIES:
        raise ExecPoolError("load_policy 只能是 " + " / ".join(POLICIES))
    mode = str(raw.get("mode") or "thread").strip()
    if mode not in MODES:
        raise ExecPoolError("mode 只能是 " + " / ".join(MODES))
    times = raw.get("timeouts") if isinstance(raw.get("timeouts"), dict) else {}
    timeouts = {}
    for key, (low, high) in TIMEOUT_BOUNDS.items():
        fallback = DEFAULT_TIMEOUTS[key]
        timeouts[key] = _float(times.get(key), low, high, "timeouts." + key, fallback)
    total = _int(raw.get("concurrency"), 1, MAX_CONCURRENCY, "concurrency", 1)
    workers = _int(raw.get("max_workers"), 1, MAX_WORKERS, "max_workers", total * 2)
    if workers < total:
        raise ExecPoolError("max_workers 不能小于 concurrency（历史字段，只作展示）")
    return {
        "version": VERSION,
        "enabled": bool(raw.get("enabled")) and bool(endpoints),
        "mode": mode,
        "load_policy": policy,
        "concurrency": total,
        "per_endpoint": _int(raw.get("per_endpoint"), 0, MAX_CONCURRENCY,
                             "per_endpoint", 0),   # 0 = 用每个端点自己的值
        "max_workers": workers,
        # 历史字段：本地不再排队，这个超时没有等待可管。留着只为老配置文件照样读得进、
        # 写得回（少一个字段就少一次「保存后配置变了」的困惑），调度链路不看它。
        "queue_timeout": _int(raw.get("queue_timeout"), 10, 86400, "queue_timeout",
                              config.COMFY_QUEUE_TIMEOUT),
        "probe_remote": bool(raw.get("probe_remote", True)),
        "poll_interval": _float(raw.get("poll_interval"), 0.2, 60, "poll_interval", 1.0),
        "timeouts": timeouts,
        "endpoints": endpoints,
        "updated_at": float(raw.get("updated_at") or 0),
    }
