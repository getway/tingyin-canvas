# -*- coding: utf-8 -*-
"""执行端「此刻活着吗、排了几条」—— 调度与界面读同一份数据。

以前是两套口径：渠道弹层 1.2 秒并发 + 5 秒缓存，调度 0.4 秒串行 + 无缓存。
分叉的后果 2026-12-12 实测到了：本机在跑长任务、``/queue`` 回得慢，0.4 秒就判成
「死」；全池一并列，``least_queue`` 按 id / 轮次随便派，任务落到一台正在冷启动的
云实例上（503），而界面上「随机可用」写的是「会在这几台里挑」（只列在线的）。

所以调度读的这一份直接复用界面那套 ``status_of``（同一批 key、同一份 5 秒缓存），
只有「在线」与「排队数」两个字段参与选机。

本模块是**叶子**：不 import ``exec_pool``（那会成环），探针函数由调用方传进来。
两条给调用方（``Pool.select``）的硬约束：探测放在 ``self.lock`` 之外 ——
``status_of`` 会回头 ``pool_for()`` 取 ``_POOL_LOCK``，而 ``all_stats()`` 是先
``_POOL_LOCK`` 再 ``self.lock``，留在锁里就是一次锁反序；一台都探不到时不派，
交给调用方按默认端提交，报「连不上本机 ComfyUI」比报别人的 503 好懂。
"""
from __future__ import annotations

from typing import Callable

from .exec_contract import DEAD_PENALTY


def key_of(pid: str, ep: dict) -> str:
    """端点的全名 ``<pid>:<endpoint_id>``——状态缓存与渠道注册表共用这一个写法。"""
    return f"{pid}:{str(ep.get('id') or '')}"


def loads(pid: str, endpoints: list[dict],
          status_many: Callable[..., dict[str, dict]]) -> dict[str, int]:
    """``{endpoint_id: 排队条数}``；探不到的记 ``DEAD_PENALTY``。

    排队数只认 ComfyUI 自己的 ``/queue``：``status_of`` 里的 ``local`` 是网关侧在途
    计数，``Pool.select`` 会再加一遍，并进来就是双计。
    """
    by_key = {key_of(pid, ep): ep for ep in endpoints}
    rows = status_many(list(by_key), endpoints=by_key) if by_key else {}
    out: dict[str, int] = {}
    for ep in endpoints:
        row = rows.get(key_of(pid, ep)) or {}
        alive = bool(row.get("online"))
        out[str(ep.get("id") or "")] = int(row.get("queue") or 0) if alive else DEAD_PENALTY
    return out


def none_alive(loads_map: dict[str, int], rows: list[dict]) -> bool:
    """这批候选里一台都没探到：别派（见 ``Pool.select``）。

    ``loads_map`` 为空＝这一轮没探测（``probe_remote`` 关着），那是「不知道」，
    维持老行为，不能当成「全死了」。
    """
    if not loads_map:
        return False
    return all(loads_map.get(str(ep.get("id") or ""), 0) >= DEAD_PENALTY for ep in rows)
