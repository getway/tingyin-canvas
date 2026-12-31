# -*- coding: utf-8 -*-
"""插件级执行池：多 URL 调度、per-plugin 端点选择与计数。

执行契约由 ``pool_enabled + servers[] + load_policy + 四档超时`` 组成，
并遵守「服务单进程」约束（AGENTS 6）：这里说的「多进程」指**多个独立的
ComfyUI 执行端进程**（每个 URL 一台），主服务本身只用一个线程集合驱动它们并行，
不在本地 fork worker、不复制内存任务表。

**池只做「挑哪台」，不做排队**（2026-12-08）：选中端点就提交，排队交给 ComfyUI
自己的队列 —— 客户端再排一次等于把任务藏起来，服务一重启就丢。

三层配置：
  - manifest.execution     包内默认执行契约（可选，安装时作初值）
  - data/channel_execution/<pid>.json  运行期可执行契约（改这里，升级包不丢）
  - settings.json          单 URL 老配置（execution.enabled=false 时回落到它）

一次任务的全链路（submit / history / cancel / view）必须打在**同一台**执行端上，
所以调度只在任务线程入口做一次，选中结果由 ``comfy.bind_target()`` 绑定到线程。
"""
from __future__ import annotations

import base64
import json
import os
import re
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

import httpx

from . import config, diag, exec_live, node_secrets, plugin_spec, proxy_env

# 契约常量、ExecPoolError 与 normalize 下沉到叶子模块 app/exec_contract.py：包规范
# （plugin_spec）装包时就要校验同一份契约，而本模块反过来要读插件目录与内置声明。
# 名字照旧从这里导出，老调用方一行不用改。
from .exec_contract import (DEAD_PENALTY, DEFAULT_POLICY, DEFAULT_TIMEOUTS,  # noqa: F401
                            MAX_CONCURRENCY, MAX_ENDPOINTS, MAX_ENDPOINTS_TOTAL,
                            MAX_WORKERS, MODES, POLICIES,
                            TIMEOUT_BOUNDS, VERSION, ExecPoolError, normalize)


class Lease:
    """一次执行位。持有者必须在 finally 里 ``release``，否则计数会漂。"""

    __slots__ = ("pid", "endpoint_id", "target", "started_at", "total", "pool")

    def __init__(self, pid: str, endpoint_id: str, target: dict,
                 total: bool = True, pool: Any = None):
        self.pid = pid
        self.endpoint_id = endpoint_id
        self.target = target
        self.started_at = time.time()
        self.total = total
        # 必须留住**签发它的那个池**：任务跑到一半用户改了配置，重建出来的新池
        # 信号量是另一套，拿旧 lease 去新池 release 会把新池的计数放歪。
        self.pool = pool

    def as_dict(self) -> dict:
        return {"pid": self.pid, "endpoint_id": self.endpoint_id,
                "base": self.target.get("base"), "started_at": self.started_at}


def path_of(pid: str) -> Path:
    safe = re.sub(r"[^a-z0-9._-]+", "-", str(pid or "").lower()).strip("-")[:64] or "default"
    return config.DATA_DIR / "channel_execution" / (safe + ".json")


def defaults(pid: str = "") -> dict:
    """没配过就回落成「单 URL」，行为与改造前一致（只是不再本地排队）。"""
    base = config.COMFY_URL
    try:
        from . import channel_plugins
        base = channel_plugins.resolve(pid or "")["base"] or base
    except Exception as exc:  # noqa: BLE001 - 注册表坏不该挡住默认契约
        diag.note("exec_pool.defaults", exc)
    return normalize({
        "enabled": False, "mode": "thread", "load_policy": DEFAULT_POLICY,
        "concurrency": config.COMFY_CONCURRENCY,
        "max_workers": max(2, config.COMFY_CONCURRENCY * 2),
        "timeouts": DEFAULT_TIMEOUTS,
        "endpoints": [{"id": "ep-default", "url": base, "label": "本机 ComfyUI",
                       "enabled": True, "weight": 1,
                       "concurrency": config.COMFY_CONCURRENCY}],
    }, pid)


def _atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load(pid: str) -> dict:
    path = path_of(pid)
    try:
        raw = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        diag.note("exec_pool.load", exc)
        raw = None
    if not isinstance(raw, dict):
        # 没配过必须走 defaults()：normalize({}) 不报错但会把 endpoints 洗成空数组，
        # 应用页就永远看不到「本机默认执行端」，默认自动勾选也就无从谈起。
        return defaults(pid)
    try:
        return normalize(raw, pid)
    except ExecPoolError as exc:
        diag.note("exec_pool.bad_config", exc)
        return defaults(pid)


def save(pid: str, raw: Any) -> dict:
    from . import channel_plugins
    if pid not in plugin_spec.BUILTIN_IDS and not channel_plugins.record(pid):
        raise ExecPoolError("插件不存在或已移除")
    clean = normalize(raw, pid)
    clean["updated_at"] = time.time()
    _atomic(path_of(pid), clean)
    with _POOL_LOCK:
        _POOLS.pop(pid, None)
    clear_status_cache()          # 地址/启停改了，弹层不能还显示旧机器的状态
    return public(pid, clean)


def reset(pid: str) -> dict:
    clean = defaults(pid)
    clean["updated_at"] = time.time()
    _atomic(path_of(pid), clean)
    with _POOL_LOCK:
        _POOLS.pop(pid, None)
    clear_status_cache()          # 地址/启停改了，弹层不能还显示旧机器的状态
    return public(pid, clean)


def public(pid: str, cfg: Optional[dict] = None) -> dict:
    cfg = cfg or load(pid)
    enabled = sum(1 for ep in cfg["endpoints"] if ep.get("enabled"))
    return {**cfg, "pid": pid, "policies": list(POLICIES), "modes": list(MODES),
            "limits": {"endpoints": MAX_ENDPOINTS, "endpoints_total": MAX_ENDPOINTS_TOTAL,
                       "concurrency": MAX_CONCURRENCY, "workers": MAX_WORKERS},
            # 已用/上限摆出来：配满时界面要能说清「8/8，停用或删除一台再加」
            "usage": {"endpoints_enabled": enabled,
                      "endpoints_total": len(cfg["endpoints"]),
                      "endpoints_max": MAX_ENDPOINTS},
            "defaults": DEFAULT_TIMEOUTS}


def delete_endpoint(pid: str, endpoint_id: str) -> dict:
    """从执行池里删掉一台执行端，释放名额（连同它的 token 密钥文件）。

    以前只有停用、没有删除：仙宫云每次开机注册新 URL 吃一槽，销毁只删渠道，
    累计 8 个地址后新地址再也加不进来且界面内无解（2026-12-22 P0）。
    最后一台不许删——删完就没有执行端可用，先加一台新的再删旧的。
    渠道引用清理由 channels.delete_node 一并做，这里只动池子本身。
    """
    cfg = load(pid)
    rows = cfg["endpoints"]
    hit = next((ep for ep in rows if str(ep.get("id")) == str(endpoint_id)), None)
    if hit is None:
        raise ExecPoolError(f"执行端不存在：{pid}:{endpoint_id}")
    if len(rows) <= 1:
        raise ExecPoolError("这是池里最后一台执行端，删掉就没有机器可用了；"
                            "先添加一台新的，再删除这台")
    cfg["endpoints"] = [ep for ep in rows if ep is not hit]
    saved = save(pid, cfg)
    if hit.get("token_file"):
        try:
            node_secrets.remove(str(hit["token_file"]))
        except Exception as exc:  # noqa: BLE001 - 密钥文件删不掉不该让删除失败
            diag.note("exec_pool.delete_endpoint.secret", exc)
    return {"ok": True, "pid": pid, "removed": f"{pid}:{endpoint_id}",
            "url": hit.get("url") or "", "usage": saved.get("usage") or {}}


def target_of(endpoint: dict, cfg: dict, pid: str = "") -> dict:
    """把端点变成 comfy._client 能直接吃的路由对象（不回读注册表）。

    口令两种来源：``token_env``（环境变量名，老口径）优先，其次 ``token_file``
    （node_secrets 里的 0600 密钥文件，用户在渠道页直接粘贴的那种）。
    """
    key = node_secrets.resolve(endpoint)
    headers = {}
    if key and str(endpoint.get("auth_type") or "bearer") == "basic":
        # Basic：用户名在端点配置，密码复用 token 密钥文件（0600），不落明文
        raw = f"{endpoint.get('auth_user') or ''}:{key}".encode()
        headers = {"Authorization": "Basic " + base64.b64encode(raw).decode()}
    elif key:
        headers = {"Authorization": "Bearer " + key}
    return {"pid": pid, "endpoint_id": endpoint.get("id") or "",
            "base": endpoint["url"],
            "headers": headers,
            "timeout": float(cfg["timeouts"]["request"]),
            # 四档超时跟着这一次选中结果走：提交 / 轮询 / 间隔 / 下载各用各的
            "timeouts": dict(cfg["timeouts"])}


class Pool:
    """一个插件的执行池：端点选择 + 在途计数。

    只做「挑哪台」：按策略选出端点后立刻签发执行位，**不在本地等待**。
    ComfyUI 自己有队列，客户端再排一次只是把任务藏起来（服务一重启就丢），
    所以 ``concurrency`` / ``per_endpoint`` 只作展示与调度权重，不再阻塞提交。
    """

    def __init__(self, pid: str, cfg: dict):
        self.pid = pid
        self.cfg = cfg
        self.lock = threading.RLock()
        self.state = {ep["id"]: {"running": 0, "waiting": 0, "done": 0,
                                 "failed": 0, "picked": 0, "remote_queue": 0}
                      for ep in cfg["endpoints"] if ep["enabled"]}
        self._rr = 0
        self._probe_at = 0.0
        self._probe_cache: dict[str, int] = {}
        self.running = 0
        self.waiting = 0

    def _limit(self, ep: dict) -> int:
        return int(self.cfg["per_endpoint"] or ep["concurrency"] or 1)

    def _active(self) -> list[dict]:
        return [ep for ep in self.cfg["endpoints"]
                if ep["enabled"] and ep["id"] in self.state]

    def _probe(self) -> dict[str, int]:
        """least_queue 的远端排队：2 秒缓存、并发，与界面共用一份状态缓存。"""
        if not self.cfg["probe_remote"]:
            return {}
        if time.time() - self._probe_at >= 2.0:
            self._probe_at = time.time()
            self._probe_cache = exec_live.loads(self.pid, self._active(), status_many)
        return dict(self._probe_cache)

    def select(self, allowed: Optional[set[str]] = None) -> Optional[dict]:
        """allowed 是应用侧勾选的端点 id 白名单；None = 这个插件的全部端点。
        一台都探不到就不派（None）：改由调用方按默认端提交并报「连不上本机
        ComfyUI」，比一台停着的云实例的 503 好懂。探测在锁外做 —— 见 exec_live。"""
        rows = [ep for ep in self._active()
                if allowed is None or ep["id"] in allowed]
        if not rows:
            return None
        # 探活不只服务 least_queue：round_robin / weighted / first_available
        # 以前不探，离线端照样轮到（「随机可用派给离线本机」就是这条）。
        # 探到了就把离线端剔出候选；一台都探不到不派（None），由
        # acquire_for 明确报错，不许回落默认本机地址赌一把。
        # probe_remote 关着 = 用户明确不要探活，维持老行为（不知道 ≠ 全死）。
        remote = self._probe()
        if exec_live.none_alive(remote, rows):
            return None
        if remote:
            rows = [ep for ep in rows
                    if remote.get(ep["id"], 0) < DEAD_PENALTY]
        with self.lock:
            policy = self.cfg["load_policy"]
            if policy == "round_robin":
                hit = rows[self._rr % len(rows)]
                self._rr += 1
            elif policy == "weighted":
                wheel = [ep for ep in rows for _ in range(min(int(ep["weight"] or 1), 10))]
                hit = wheel[self._rr % len(wheel)]
                self._rr += 1
            elif policy == "first_available":
                hit = min(rows, key=lambda ep: self.state[ep["id"]]["running"]) or rows[0]
            else:  # least_queue：本地在跑 + 远端排队
                hit = min(rows, key=lambda ep: (
                    self.state[ep["id"]]["running"] + remote.get(ep["id"], 0),
                    self.state[ep["id"]]["picked"], ep["id"]))
            self.state[hit["id"]]["picked"] += 1
            return hit

    def acquire(self, cancel: Optional[Callable[[], bool]] = None,
                allowed: Optional[set[str]] = None) -> Optional[Lease]:
        """选一台就交出去：不排队、不等执行位。

        等不到（或配置无效）返回 None 交给调用方；``allowed`` 来自应用侧勾选，
        只在该应用允许的端点里调度。排队交给 ComfyUI —— 提交上去它自己会排，
        而且排在那边用户才看得见、才取消得掉、才不怕我们这边重启。
        """
        if not self.cfg["enabled"] or self.cfg["mode"] != "thread":
            return None
        if cancel and cancel():
            return None
        ep = self.select(allowed)
        if ep is None:
            return None
        with self.lock:
            self.running += 1
            self.state[ep["id"]]["running"] += 1
        return Lease(self.pid, ep["id"], target_of(ep, self.cfg, self.pid), pool=self)

    def release(self, lease: Lease, failed: bool = False) -> None:
        eid = lease.endpoint_id
        with self.lock:
            self.running = max(0, self.running - 1)
            row = self.state.get(eid)
            if row:
                row["running"] = max(0, row["running"] - 1)
                row["failed" if failed else "done"] += 1

    def stats(self) -> dict:
        with self.lock:
            return {"pid": self.pid, "enabled": self.cfg["enabled"],
                    "mode": self.cfg["mode"], "policy": self.cfg["load_policy"],
                    "concurrency": self.cfg["concurrency"],
                    "max_workers": self.cfg["max_workers"],
                    "running": self.running, "waiting": self.waiting,
                    "timeouts": dict(self.cfg["timeouts"]),
                    "endpoints": [{"id": ep["id"], "url": ep["url"],
                                   "label": ep["label"], "enabled": ep["enabled"],
                                   "weight": ep["weight"], "limit": self._limit(ep),
                                   **self.state[ep["id"]]}
                                  for ep in self.cfg["endpoints"] if ep["id"] in self.state]}


_POOL_LOCK = threading.RLock()
_POOLS: dict[str, tuple[str, Pool]] = {}


def pool_for(pid: str) -> Optional[Pool]:
    """按配置内容缓存；改配置后自动重建，不用重启服务。"""
    if not pid:
        return None
    cfg = load(pid)
    if not cfg["enabled"]:
        return None
    key = json.dumps(cfg, sort_keys=True, ensure_ascii=False)
    with _POOL_LOCK:
        hit = _POOLS.get(pid)
        if hit and hit[0] == key:
            return hit[1]
        pool = Pool(pid, cfg)
        _POOLS[pid] = (key, pool)
        return pool


def _direct_lease(targets: list, groups: dict[str, set[str]],
                  cancel: Optional[Callable[[], bool]] = None) -> Optional[Lease]:
    """池未启用时按点名的端点直派（不做池调度计数，release 自然 no-op）。

    只认配置里真实存在且启用的端点；多台候选时探活跳过离线的（全离线
    仍派第一台，让报错落在用户选的那台上，而不是静默改道本机）。
    mode=serial 是用户显式「只用默认执行端」，不在这里抢。
    """
    if cancel and cancel():
        return None
    rows: list[tuple[str, dict, dict]] = []
    for item in targets:
        if not isinstance(item, str) or ":" not in item:
            continue
        pid, _, eid = item.partition(":")
        if eid not in groups.get(pid, set()):
            continue
        cfg = load(pid)
        if cfg.get("enabled") or cfg.get("mode") == "serial":
            continue
        ep = next((row for row in cfg.get("endpoints") or []
                   if str(row.get("id")) == eid and row.get("enabled", True)
                   and str(row.get("url") or "")), None)
        if ep is not None and all(row[2]["id"] != eid or row[0] != pid
                                  for row in rows):
            rows.append((pid, cfg, ep))
    if not rows:
        return None
    picked = rows[0]
    if len(rows) > 1:
        try:
            status = status_many([f"{pid}:{ep['id']}" for pid, _, ep in rows])
            online = [row for row in rows
                      if (status.get(f"{row[0]}:{row[2]['id']}") or {}).get("online")]
            if online:
                picked = online[0]
        except Exception:  # noqa: BLE001 - 探活失败按点名顺序派，不改道
            pass
    pid, cfg, ep = picked
    return Lease(pid, str(ep["id"]), target_of(ep, cfg, pid),
                 total=False, pool=None)


def acquire_for(request: dict, cancel: Optional[Callable[[], bool]] = None) -> Optional[Lease]:
    """任务入口：优先按应用勾选的 exec_targets 分流，其次按 root_plugin 找池。

    ``exec_targets`` 是 ``["<pid>:<endpoint_id>"]``；跨插件时选当前在跑最少的
    那个池，再在池内只调度这个应用勾过的端点。没配池就返回 None（按默认端提交）。
    """
    req = request or {}
    targets = req.get("exec_targets")
    if isinstance(targets, list) and targets:
        groups: dict[str, set[str]] = {}
        for item in targets:
            if not isinstance(item, str) or ":" not in item:
                continue
            pid, _, eid = item.partition(":")
            if pid and eid:
                groups.setdefault(pid, set()).add(eid)
        candidates = []
        for pid, allowed in groups.items():
            pool = pool_for(pid)
            if pool:
                candidates.append((pool, allowed))
        if candidates:
            # 跨插件只做粗粒度选择：挑占用最轻的池，池内仍走完整策略。点名了端点
            # 就别再退回去挑别的池 —— 那等于让任务跑到用户没选的那家。
            pool, allowed = min(
                candidates, key=lambda it: (it[0].stats()["running"], it[0].pid))
            lease = pool.acquire(cancel, allowed)
            if lease is None:
                _raise_if_dead(pool, cancel, sorted(allowed))
            return lease
        # 点名了端点、但对应池子没启用（pool_for 返回 None）：以前直接落到
        # 下面 root_plugin / 默认地址，默认渠道明明是远程 5070Ti，任务却连
        # 本机 127.0.0.1:8188（2026-12-23 远端抽测；数据副本里渠道与端点
        # 都在、只是 channel_execution 的 enabled 没跟过来，或单远程端点
        # 没触发 _ensure_pools）。点名的端点真实存在就直派那台，不赌默认址。
        lease = _direct_lease(targets, groups, cancel)
        if lease is not None:
            return lease
    pid = str(req.get("root_plugin") or "")
    pool = pool_for(pid)
    if not pool:
        return None
    lease = pool.acquire(cancel)
    if lease is None:
        _raise_if_dead(pool, cancel, [])
    return lease


def _raise_if_dead(pool: Pool, cancel: Optional[Callable[[], bool]],
                   allowed: list[str]) -> None:
    """池子在、却一台都派不出去时明确报错，不许静默回落默认本机地址。

    以前这里返回 None，tasks._run 就不绑 target 按插件默认地址（本机
    127.0.0.1:8188）提交：全局默认明明是远程、候选里也有远程，任务却
    打到离线本机报 Connection refused（2026-12-22 全流程 P1）。
    两种合法的 None 不拦：用户取消了；mode=serial（「只用默认执行端」，
    本来就靠回落默认地址）。没配池（pool_for 返回 None）也不走这里。
    """
    if cancel and cancel():
        return
    if pool.cfg.get("mode") != "thread":
        return
    scope = "、".join(allowed) if allowed else "池里全部启用端点"
    raise ExecPoolError(
        f"候选执行端都连不上（{scope}），这次没有派单："
        "确认渠道里那台 ComfyUI 在线（远程渠道先在渠道页点测试），"
        "或把节点/全局默认渠道改到在线的那台再生成")


def release(lease: Lease, failed: bool = False) -> None:
    pool = lease.pool
    if pool:
        pool.release(lease, failed)


def all_stats() -> list[dict]:
    with _POOL_LOCK:
        pids = sorted(_POOLS)
    out = []
    for pid in pids:
        pool = pool_for(pid)
        if pool:
            out.append(pool.stats())
    return out


def check_endpoints(pid: str) -> dict:
    """连接检查：逐个端点打 /system_stats，给前端点「体检」用。"""
    cfg = load(pid)
    rows = []
    for ep in cfg["endpoints"]:
        if not ep["enabled"]:
            continue
        target = target_of(ep, cfg, pid)
        started = time.time()
        try:
            with httpx.Client(base_url=target["base"], timeout=3,
                              **proxy_env.httpx_kwargs(target["base"]),
                              headers=target["headers"] or None) as client:
                res = client.get("/system_stats")
            ok = res.status_code == 200
            detail = f"HTTP {res.status_code} · {int((time.time() - started) * 1000)}ms"
        except Exception as exc:  # noqa: BLE001
            ok, detail = False, str(exc)[:120]
        rows.append({"id": ep["id"], "url": ep["url"], "label": ep["label"],
                     "ok": ok, "detail": detail})
    return {"pid": pid, "ok": bool(rows) and all(r["ok"] for r in rows),
            "endpoints": rows}


# --------------------------------------------------------------------------
# 实时状态（渠道弹层「这台机器闲不闲」）
# --------------------------------------------------------------------------
# 为什么单独一套而不是复用 Pool._probe：那个是调度热路径（0.4 秒超时、无缓存、
# 失败记 DEAD_PENALTY 影响选机），口径是「别把任务派给死机器」。这里口径是
# 「给用户看」，要拿到 running/pending 分项和延迟，并且要能并发问多台 ——
# 串行问 3 台、每台等 1.2 秒，开一次弹层就是 3.6 秒，体感等于卡死。
STATUS_TTL = 5.0
STATUS_TIMEOUT = 1.2

_STATUS_LOCK = threading.Lock()
_STATUS_CACHE: dict[str, tuple[float, dict]] = {}


def status_of(key: str, timeout: float = STATUS_TIMEOUT,
              ttl: float = STATUS_TTL, fresh: bool = False,
              endpoint: Optional[dict] = None) -> dict:
    """单个执行端（``"<pid>:<endpoint_id>"``）的在线状态与队列深度。

    ComfyUI 的 ``/queue`` 一次给全：``queue_running``（正在跑）+
    ``queue_pending``（排队中）。只探 ``/queue`` 不探 ``/system_stats``：
    多打一次接口就多一倍超时风险，而队列接口本身就能证明「在线」。

    结果缓存 ``ttl`` 秒（失败也缓存）：弹层开一次会问全部节点，云端离线时
    每台都要等到超时，不缓存会把「点开渠道」拖成秒级。
    """
    key = str(key or "")
    now = time.time()
    if not fresh:
        with _STATUS_LOCK:
            hit = _STATUS_CACHE.get(key)
            if hit and now - hit[0] < ttl:
                return dict(hit[1])

    pid, _, eid = key.partition(":")
    out = {"key": key, "online": False, "running": 0, "pending": 0, "queue": 0,
           "local": 0, "ms": 0, "detail": "", "at": now}
    cfg = load(pid) if pid else None
    ep = endpoint or next((e for e in (cfg or {}).get("endpoints", []) if e.get("id") == eid), None)
    if not ep or not ep.get("enabled"):
        out["detail"] = "节点未启用"
    else:
        target = target_of(ep, cfg, pid)
        started = time.time()
        # 探活重试一次：云端刚醒/隧道抖一下时第一次超时不等于离线，第二次
        # 超时放宽到 max(timeout*2, 2.5)。只重试传输层失败（超时/连接错）；
        # HTTP 非 200 是对端明确回答，不重试。status_many 并发探多台，
        # 这里只拖失败的那一台，弹层其余行不等它。缓存口径不变（存最终结果）。
        for attempt, probe_timeout in enumerate(
                (timeout, max(timeout * 2, 2.5))):
            try:
                with httpx.Client(base_url=target["base"], timeout=probe_timeout,
                                  **proxy_env.httpx_kwargs(target["base"]),
                                  headers=target["headers"] or None) as client:
                    res = client.get("/queue")
                if res.status_code == 200:
                    data = res.json() or {}
                    run = len(data.get("queue_running") or [])
                    pend = len(data.get("queue_pending") or [])
                    out.update(online=True, running=run, pending=pend,
                               queue=run + pend, detail="HTTP 200")
                else:
                    out["detail"] = f"HTTP {res.status_code}"
                break
            except httpx.TransportError as exc:
                out["detail"] = str(exc)[:80] or exc.__class__.__name__
                if attempt == 1:
                    break
            except Exception as exc:  # noqa: BLE001 - 探测失败只是一种状态，不是错误
                out["detail"] = str(exc)[:80] or exc.__class__.__name__
                break
        out["ms"] = int((time.time() - started) * 1000)
        # 本进程内已经占着执行位的（网关侧计数）：云端刚提交、/queue 还没列出来的
        # 那一小段空档，只看远端会显示「闲置」。
        try:
            pool = pool_for(pid)
            state = (pool.state.get(eid) if pool else None) or {}
            out["local"] = int(state.get("running") or 0)
        except Exception:  # noqa: BLE001 - 计数拿不到不影响在线判定
            pass

    with _STATUS_LOCK:
        _STATUS_CACHE[key] = (now, dict(out))
    return out


def status_many(keys: Iterable[str], timeout: float = STATUS_TIMEOUT,
                endpoints: Optional[dict[str, dict]] = None) -> dict[str, dict]:
    """并发探多个执行端，返回 ``{key: status}``。顺序与去重都在这里做。

    ``endpoints`` 是 ``{key: 端点行}``：没落盘配置的合成池（测试、包内初值）用它递
    端点，``status_of`` 就不用回读注册表 —— 调度那条路（``exec_live.loads``）走这里。
    """
    uniq = [k for k in dict.fromkeys(str(k) for k in (keys or []) if k)]
    if not uniq:
        return {}
    with ThreadPoolExecutor(max_workers=min(8, len(uniq))) as pool:
        rows = list(pool.map(lambda k: status_of(
            k, timeout=timeout, endpoint=(endpoints or {}).get(k)), uniq))
    return {r["key"]: r for r in rows}


def clear_status_cache() -> None:
    """改完端点配置要清缓存——否则弹层还会拿旧地址的状态显示 5 秒。"""
    with _STATUS_LOCK:
        _STATUS_CACHE.clear()
