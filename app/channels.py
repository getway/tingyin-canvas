# -*- coding: utf-8 -*-
"""渠道：执行来源的统一命名集合（AGENTS 13.1 / 4.10）。

用户心智只有两层：渠道 → 应用（选一个渠道）。渠道有两种协议：

  - ``comfyui``：一组 ComfyUI 节点（多台分流，排队在 ComfyUI 里）。节点是 ``exec_pool`` 端点的
    引用（``"<pid>:<endpoint_id>"``），接在 exec_pool 上，选机 / 四档超时
    / 同机链路全部复用，不另造执行引擎。
  - ``external``：一个外部 REST API 服务商（API 根地址 + 认证 + 其下登记的模型）。
    数据仍落 ``data/external_models.json``（模型映射、密钥文件、任务适配器都依赖
    那份结构），这里只把它**投影成渠道**参与统一列表、统一默认、统一应用下拉。

这样「服务商」和「渠道」是同一个东西，只有一种命名：渠道。新增外部 API 渠道
= 登记一个 provider；删除外部渠道前必须先清空它下面的模型。

数据：``data/channels.json``（tmp + os.replace 原子写）。
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Iterable, Optional
from urllib.parse import urlsplit

from . import config, diag, domains, exec_pool, ext, node_secrets, plugin_spec, proxy_env
# 「是不是本机地址」下沉到叶子模块（app/url_kinds.py）：workflow_models 也要它，
# 而它不能 import 本模块。名字照旧从这里导出，老调用方不用改。
from .url_kinds import is_local_url  # noqa: F401 - 对外沿用

VERSION = 2
DEFAULT_PID = "builtin.comfyui"
LOCAL_ID = "ch-local"
AUTO = "auto"
# 「随机可用」的通道值（见 app_exec.ANY）：不属于任何渠道，展开就是**全部启用端点**，
# 提交时交给执行池按负载挑。别和 AUTO 混用 —— 那边是「跟随全局默认渠道」。
ANY = "any"
PROTOCOMS = ("comfyui", "external")
MAX_CHANNELS = 16
MAX_NODES = exec_pool.MAX_ENDPOINTS
ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,39}$")
ADVANCED_KEYS = ("mode", "load_policy", "concurrency", "per_endpoint",
                 "max_workers", "queue_timeout", "poll_interval",
                 "probe_remote", "timeouts")


class ChannelError(ValueError):
    """渠道配置不合法：给能照着改的中文提示。"""


def path() -> Path:
    return config.DATA_DIR / "channels.json"


def _atomic(data: dict) -> None:
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, target)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _pids() -> list[str]:
    """所有启用的 ComfyUI 插件；顺序与 app_exec.options() 一致。"""
    try:
        from . import channel_plugins
        rows = channel_plugins.list_plugins().get("plugins") or []
    except Exception as exc:  # noqa: BLE001 - 注册表坏不该让渠道页 500
        diag.note("channels.list_plugins", exc)
        rows = []
    out = [str(r["id"]) for r in rows if isinstance(r, dict)
           and r.get("protocol") == "comfyui"
           and r.get("enabled") and not r.get("removed")]
    if DEFAULT_PID not in out:
        out.insert(0, DEFAULT_PID)
    return out


def all_nodes() -> list[dict]:
    """执行池里的**全部**端点，含已停用的。

    停用只是 ``enabled=false`` 标记，机器还在池子里。管理界面必须能看见它 ——
    否则用户停了一台之后，界面上这台就彻底消失，既没法确认停对了、也没法再启用
    （2026-12-12：4 台过期云实例在池里但不在任何渠道，渠道卡片只渲染渠道节点，
    于是「5 个 ComfyUI 节点」看得见数字、看不到是哪 5 台）。
    """
    out = []
    for pid in _pids():
        cfg = exec_pool.load(pid)
        for ep in cfg["endpoints"]:
            out.append({"key": f"{pid}:{ep['id']}", "pid": pid,
                        "endpoint_id": ep["id"], "label": ep["label"],
                        "url": ep["url"], "concurrency": ep["concurrency"],
                        "enabled": bool(ep.get("enabled", True)),
                        "has_token": bool(ep.get("token_env") or ep.get("token_file")),
                        "auth_type": str(ep.get("auth_type") or "bearer"),
                        "auth_user": str(ep.get("auth_user") or ""),
                        "plugin": cfg.get("pid") or pid})
    return out


def available_nodes() -> list[dict]:
    """当前所有可用节点（端点）：渠道页与应用页共用，实时解析不写死 URL。"""
    return [n for n in all_nodes() if n["enabled"]]


def unassigned_nodes(reg: Optional[dict] = None,
                     every: Optional[list[dict]] = None) -> list[dict]:
    """没挂在任何渠道里的端点：数量能在计数里看到，却没有任何卡片列出来。

    这批机器仍可能被「不限端点」的调度用到（画布的「随机可用」走的就是全池），
    所以要单独列出来让用户能停用 —— 过期云端实例留在池里只会拖上传与派单。
    """
    reg = reg or load()
    every = all_nodes() if every is None else every
    used = {str(k) for c in reg.get("channels") or [] for k in (c.get("nodes") or [])}
    return [n for n in every if n["key"] not in used]


def available_keys() -> set[str]:
    return {n["key"] for n in available_nodes()}


def local_key() -> str:
    """当前「本机 ComfyUI」节点：**真的按地址找本机**，不是「第一个启用的端点」。

    以前只取第一个 enabled。端点数组里云端 URL 排在前面时，这个函数会返回云端
    却被当成「本机」使用：渠道节点被停用后的回落、内置 ``ch-local`` 的初始 nodes
    都指向云，用户在 A 渠道上点生成、任务静默跑在 B 渠道的机器上，界面上没有任何
    迹象可查。现在先找回环地址；一台本机端点都没有时才退回第一个 enabled。
    """
    cfg = exec_pool.load(DEFAULT_PID)
    endpoints = [ep for ep in cfg["endpoints"] if ep.get("enabled")]
    for ep in endpoints:
        if is_local_url(str(ep.get("url") or "")):
            return f"{DEFAULT_PID}:{ep['id']}"
    if endpoints:
        return f"{DEFAULT_PID}:{endpoints[0]['id']}"
    return ""


def _seed() -> dict:
    key = local_key()
    return {"version": VERSION, "default": LOCAL_ID, "updated_at": 0.0,
            "channels": [{"id": LOCAL_ID, "name": "本机 ComfyUI",
                          "protocol": "comfyui", "source": "comfyui",
                          "nodes": [key] if key else [],
                          "builtin": True, "enabled": True,
                          "note": "默认渠道，指向本机 ComfyUI"}]}


def _ext_id(provider_id: str, used: set[str]) -> str:
    """服务商 id → 渠道 id：provider id 本身合规就直接用，撞名才加 ``api-`` 前缀。"""
    base = str(provider_id or "").strip().lower()
    if not ID_RE.fullmatch(base):
        base = "api-" + re.sub(r"[^a-z0-9]+", "-", base).strip("-")[:30]
    if not ID_RE.fullmatch(base):
        base = "api-ext"
    if base in used:
        base = (("api-" + base)[:40])
    index = 2
    while base in used:
        base = f"{base[:36]}-{index}"
        index += 1
    return base


def external_rows(used: Optional[set[str]] = None) -> list[dict]:
    """把外部 API 服务商投影成渠道行（只读视图，写回仍走 external_api）。

    没配过外部服务商时返回空列表，渠道列表只有 ComfyUI，行为与改造前一致。
    """
    try:
        from . import external_api
        provs = external_api.providers()
        models = external_api.models()
    except Exception as exc:  # noqa: BLE001 - 外部配置文件坏了不该让渠道页 500
        diag.note("channels.external", exc)
        return []
    grouped: dict[str, list[dict]] = {}
    for item in models:
        grouped.setdefault(str(item.get("provider") or ""), []).append(
            {"id": item["id"], "label": item["label"],
             "capability": item.get("capability"),
             "capability_label": domains.label_of(item.get("capability")),
             "enabled": item.get("enabled") is not False})
    taken = set(used or ())
    out = []
    for p in provs:
        pid = str(p.get("id") or "")
        if not pid:
            continue
        cid = _ext_id(pid, taken)
        taken.add(cid)
        rows = grouped.get(pid, [])
        out.append({"id": cid, "name": str(p.get("label") or pid)[:40],
                    "protocol": "external", "source": "external",
                    "nodes": [], "builtin": False, "enabled": True,
                    "note": str(p.get("base") or "")[:120],
                    "provider": pid, "base": str(p.get("base") or ""),
                    "auth_type": str(p.get("auth_type") or "bearer"),
                    "auth_header": str(p.get("auth_header") or ""),
                    "auth_prefix": str(p.get("auth_prefix") or ""),
                    "configured": bool(p.get("configured"))
                    or str(p.get("auth_type") or "") == "none",
                    "models": rows[:40], "model_count": len(rows)})
    return out


def browser_rows(used: Optional[set[str]] = None) -> list[dict]:
    """扩展声明的渠道行（如本机浏览器渠道）：完全由 `app/ext` 注册表提供。"""
    return ext.registry.channel_rows(used)


def load() -> dict:
    raw: Any = {}
    try:
        if path().is_file():
            raw = json.loads(path().read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        diag.note("channels.load", exc)
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    rows = raw.get("channels")
    clean = []
    for row in (rows if isinstance(rows, list) else []):
        if not isinstance(row, dict):
            continue
        cid = str(row.get("id") or "").strip()
        if not ID_RE.fullmatch(cid):
            continue
        nodes = [str(k) for k in (row.get("nodes") or [])
                 if isinstance(k, str)] if isinstance(row.get("nodes"), list) else []
        clean.append({"id": cid,
                      "name": str(row.get("name") or cid)[:40],
                      "protocol": "comfyui", "source": "comfyui",
                      "nodes": list(dict.fromkeys(nodes))[:MAX_NODES],
                      "builtin": bool(row.get("builtin")),
                      "enabled": row.get("enabled") is not False,
                      "note": str(row.get("note") or "")[:120]})
    clean = clean[:MAX_CHANNELS]
    if not any(c["id"] == LOCAL_ID for c in clean):
        clean.insert(0, _seed()["channels"][0])
    # 外部 API 服务商投影成渠道：同一个列表、同一个默认、同一套应用下拉。
    # 内置的「本机 ComfyUI」始终占 ch-local，外部渠道撞名时由 _ext_id 自动加前缀。
    # 注意外部渠道不占 MAX_CHANNELS 名额，也不写进 channels.json（写回仍走 external_api）。
    clean.extend(external_rows({c["id"] for c in clean}))
    clean.extend(browser_rows({c["id"] for c in clean}))
    default = str(raw.get("default") or LOCAL_ID)
    if default not in {c["id"] for c in clean}:
        default = LOCAL_ID
    # default_explicit 区分「用户点过设为默认」与「种子里的 ch-local」：
    # 前者钉住那一个渠道，后者表示还没表态 —— 那时默认跟随执行端配置（见 expand）。
    # 老盘没有这个字段时**一律按没表态**：旧语义里 default 只表示「跟随全局上次落在
    # 哪条」，既可能来自用户点过「设为默认」，也可能来自配置恢复 / 建渠道时顺手写入
    # （2026-12-12 现场就是恢复配置写成了 ch-1），从数据上分不开。当成表态会让升级后
    # 行为悄悄退回「只走某一台」，而用户要的正是跟随配置。要钉住就在新界面重新点一次
    # 「设为默认」——那条路径会写 explicit，之后才不再漂移。
    explicit = bool(raw.get("default_explicit"))
    return {"version": VERSION, "default": default,
            "default_explicit": explicit,
            "updated_at": float(raw.get("updated_at") or 0),
            "channels": clean}


def _write(reg: dict) -> dict:
    """只落盘 ComfyUI 渠道。

    外部 API 渠道是 ``external_models.json`` 的投影，绝不能反写进 channels.json，
    否则下次 load 会把它们当成 ComfyUI 渠道（协议被强制成 comfyui）。
    """
    reg = dict(reg)
    reg["channels"] = [c for c in (reg.get("channels") or [])
                       if isinstance(c, dict)
                       and c.get("source") not in ("external", "browser")]
    reg["version"] = VERSION
    reg["updated_at"] = time.time()
    _atomic(reg)
    return reg


def find(reg: dict, cid: str) -> Optional[dict]:
    return next((c for c in reg["channels"]
                 if c["id"] == cid and c["enabled"]), None)


def _health_of(live: list[dict], status: dict[str, dict]) -> dict:
    """把一个渠道下所有节点的实时状态合成一行给前端看。

    渠道可能有多台机器：只要有一台在线就算在线（其它台掉线由调度跳过），
    队列取在线那些的合计；``idle`` 是「在线且队列空」——弹层拿它排前面，
    用户点一下就落在最闲的机器上。
    """
    rows = [status[n["key"]] for n in live if n["key"] in status]
    if not rows:
        return {"online": False, "idle": False, "nodes": 0, "online_nodes": 0,
                "running": 0, "pending": 0, "queue": 0, "local": 0,
                "ms": 0, "detail": "没有可用节点"}
    online = [r for r in rows if r.get("online")]
    queue = sum(int(r.get("queue") or 0) for r in online)
    local = sum(int(r.get("local") or 0) for r in online)
    return {"online": bool(online), "online_nodes": len(online), "nodes": len(rows),
            "running": sum(int(r.get("running") or 0) for r in online),
            "pending": sum(int(r.get("pending") or 0) for r in online),
            "queue": queue, "local": local,
            "idle": bool(online) and queue == 0 and local == 0,
            "ms": max((int(r.get("ms") or 0) for r in rows), default=0),
            "detail": (online[0] if online else rows[0]).get("detail") or ""}


def _decorate(reg: dict, probe: bool = False,
              status: Optional[dict] = None,
              every: Optional[list[dict]] = None) -> list[dict]:
    every = all_nodes() if every is None else every
    nodes = {n["key"]: n for n in every if n["enabled"]}
    allmap = {n["key"]: n for n in every}
    out = []
    for c in reg["channels"]:
        live = [nodes[k] for k in c["nodes"] if k in nodes]
        # 挂在渠道上但被停用的：计数里算「有节点已停用」，卡片上要能看见是哪台、
        # 也要能一键启用回来（否则停用＝从界面消失，用户不敢点）。
        off = [allmap[k] for k in c["nodes"] if k in allmap and not allmap[k]["enabled"]]
        out.append({**c, "node_count": len(c["nodes"]),
                    "live_nodes": live, "off_nodes": off,
                    "stale": len(live) != len(c["nodes"]),
                    "is_default": bool(reg.get("default_explicit"))
                    and c["id"] == reg["default"]})
    if probe:
        # 一次并发问完所有节点（串行问 3 台就是 3 个超时叠一起）；listing 已经把
        # 全池探过一遍时直接复用那份结果，别为渠道再探第二轮。
        if status is None:
            status = exec_pool.status_many([n["key"] for r in out for n in r["live_nodes"]])
        for r in out:
            r["health"] = _health_of(r["live_nodes"], status)
    return out


def _channel_name_of(key: str, reg: dict) -> str:
    """端点 key 落在哪个渠道就报渠道名，没挂渠道才让调用方退回端点 label。"""
    for ch in (reg or {}).get("channels") or []:
        if key in (ch.get("nodes") or []):
            return str(ch.get("name") or "")
    return ""


def _any_summary(nodes: list[dict], status: dict[str, dict], reg: dict) -> dict:
    """「随机可用」这一档此刻能不能用：全池合起来算，外加在线节点明细。

    和渠道的 health 分开算的理由：随机可用**不属于任何渠道**，它看的是所有启用
    端点。用户点它就是想「谁闲给谁」，那界面上就得看得出「现在有闲的吗、会落到谁」。
    ``pick`` 优先报渠道名（「本机 ComfyUI」比「127.0.0.1:8188」有用），端点没挂
    在任何渠道上才退回端点自己的 label。

    ``available`` 是当前在线节点的清单（负载升序），让「随机可用」这一档能把
    「会在这几台里挑」摆出来；它只是展示用的投影，调度仍按真实负载现算。
    """
    health = _health_of(nodes, status)
    best: Optional[tuple[int, str, str]] = None
    available: list[dict] = []
    for node in nodes:
        row = status.get(node["key"]) or {}
        if not row.get("online"):
            continue
        load = int(row.get("queue") or 0) + int(row.get("local") or 0)
        label = str(node.get("label") or node["key"])
        name = _channel_name_of(node["key"], reg) or label
        # 端点配置（地址 / 并发 / 要不要 Token）一并带上：弹层里「本机 ComfyUI」
        # 和云端那个都叫渠道名，只看名字分不清连的是哪个 ComfyUI。
        available.append({"key": node["key"], "name": name, "load": load,
                          "label": label, "url": node.get("url") or "",
                          "concurrency": int(node.get("concurrency") or 0),
                          "has_token": bool(node.get("has_token"))})
        if best is None or load < best[0]:
            best = (load, node["key"], name)
    available.sort(key=lambda r: (r["load"], r["name"]))
    health["available"] = available
    if best:
        health["pick"] = best[2]
        health["pick_key"] = best[1]
    else:
        health["pick"] = ""
        health["pick_key"] = ""
    return health


def _default_label(reg: dict) -> str:
    """「跟随全局」在界面上叫什么。

    没显式设过默认时，默认不是某一条渠道，而是按执行端配置自动调度——名字
    必须如实说出来，否则界面写着「本机 ComfyUI」、任务却跑在云端，就是
    静默漂移（``local_key()`` 的注释里已经踩过一次）。台数由 ``nodes`` 那份
    清单自己带，标签不重复一遍。
    """
    if not reg.get("default_explicit"):
        return "自动调度"
    return (find(reg, reg["default"]) or {}).get("name", "")


def listing(probe: bool = False) -> dict:
    """渠道列表。

    ``probe=True`` 附带每个渠道的实时状态（``health``：在线/闲置/队列条数），
    只给渠道弹层用——它要 CPU/网络探活，5 秒缓存，渠道页不需要就别开。
    ``any`` 是同一次探测里算出来的「随机可用」汇总（最闲那台 + 能不能用），
    所以弹层不用为它多付一轮网络超时。
    """
    reg = load()
    data: dict = {}
    every = all_nodes()          # 一次读盘：渠道行、可用清单、未挂清单一起来自这份
    nodes = [n for n in every if n["enabled"]]
    if probe:
        status = exec_pool.status_many([n["key"] for n in nodes])
        rows = _decorate(reg, probe=True, status=status, every=every)
        data["any"] = _any_summary(nodes, status, reg)
    else:
        rows = _decorate(reg, every=every)
    pool_cfg = exec_pool.load(DEFAULT_PID)
    enabled_eps = sum(1 for ep in pool_cfg["endpoints"] if ep.get("enabled"))
    data.update({"channels": rows, "default": reg["default"],
                 "default_name": _default_label(reg),
                 "default_auto": not reg.get("default_explicit"),
                 "nodes": nodes, "unassigned": unassigned_nodes(reg, every),
                 # 执行端名额已用/上限：配满时界面直接说清，不让用户撞报错才知道
                 "endpoint_usage": {"enabled": enabled_eps,
                                    "total": len(pool_cfg["endpoints"]),
                                    "max": exec_pool.MAX_ENDPOINTS},
                 "total": len(rows),
                 "counts": {"comfyui": sum(1 for r in rows if r.get("protocol") == "comfyui"),
                            "external": sum(1 for r in rows if r.get("protocol") == "external"),
                            "browser": sum(1 for r in rows if r.get("protocol") == "browser")}})
    return data


def expand(cid: str = "") -> list[str]:
    """渠道 → 本次允许的执行端 key 列表；失效节点自动过滤并回落本机。

    空 ``cid``（「跟随全局」）= 用户没表态时**跟随执行端配置**：候选就是池里
    所有启用端点，由池子按在线/负载挑（本机没开就落到云端那台）。以前这里
    固定解析成 ``ch-local``（指向回环地址），执行端页明明配了云机器，默认却
    只往没启动的本机派，用户看到的就是「怎么都是本机的」。
    显式点过「设为默认」之后才钉住那一个渠道（``default_explicit``）。

    外部 API 渠道没有 ComfyUI 节点（它的执行走 tasks_external），这里返回本机，
    避免「全局默认设成外部渠道」把所有 ComfyUI 应用一起带崩。
    """
    reg = load()
    wanted = str(cid or "").strip()
    if wanted == ANY:
        # 随机可用：不认渠道，池里所有启用端点都是候选（调度再按在线/负载挑）
        return sorted(available_keys())
    if wanted == AUTO:
        # auto = 跟随全局默认，与空值同一口径。以前 auto 落进下面的
        # find(默认) 分支：没显式设默认时默认是 ch-local，于是「跟随全局」
        # 被钉死离线本机，全局/池里配的远程永远轮不到。
        wanted = ""
    if not wanted and not reg.get("default_explicit"):
        return sorted(available_keys())
    ch = find(reg, wanted) or find(reg, reg["default"]) \
        or find(reg, LOCAL_ID)
    if ch and ch.get("protocol") in ("external", "browser"):
        key = local_key()
        return [key] if key else sorted(available_keys())[:1]
    valid = available_keys()
    keys = [k for k in (ch or {}).get("nodes", []) if k in valid]
    if not keys:
        key = local_key()
        keys = [key] if key else sorted(valid)[:1]
    return keys


def by_provider(provider_id: str) -> Optional[dict]:
    """外部模型 → 它所属的渠道（应用详情页展示「固定使用哪个渠道」）。"""
    pid = str(provider_id or "").strip()
    if not pid:
        return None
    reg = load()
    hit = next((c for c in reg["channels"] if c.get("provider") == pid), None)
    return {**hit, "is_default": bool(reg.get("default_explicit"))
            and hit["id"] == reg["default"]} if hit else None


def channel_name(cid: str) -> str:
    return (find(load(), str(cid or "")) or {}).get("name", "")


def _clean_name(value: Any) -> str:
    name = str(value or "").strip()
    if not name:
        raise ChannelError("渠道名称不能为空")
    return name[:40]


def _new_id(reg: dict, name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:24]
    base = "ch-" + slug if slug else "ch-custom"
    if not ID_RE.fullmatch(base):
        base = "ch-custom"
    used = {c["id"] for c in reg["channels"]}
    if base not in used:
        return base
    for index in range(2, MAX_CHANNELS + 2):
        if f"{base}-{index}" not in used:
            return f"{base}-{index}"
    return f"ch-{uuid.uuid4().hex[:8]}"


def _host_label(url: str) -> str:
    """地址的短名：``http://1.2.3.4:8188/`` → ``1.2.3.4:8188``，给节点行当默认标签。"""
    try:
        netloc = urlsplit(str(url or "")).netloc
    except ValueError:
        netloc = ""
    return (netloc or str(url or ""))[:60]


def _auto_name(keys: Iterable[str]) -> str:
    """渠道名称留空时按第一个节点的地址命名，省掉一个必填项。"""
    nodes = {n["key"]: n for n in available_nodes()}
    for key in keys:
        node = nodes.get(key)
        if node:
            return _host_label(node.get("url") or "") or "我的 ComfyUI"
    return "我的 ComfyUI"


def _endpoint_token(row: dict, pid: str, endpoint_id: str) -> str:
    """新节点行里的 token：直接粘贴的口令落 node_secrets，只留文件名。"""
    raw = str(row.get("token") or "").strip()
    if not raw:
        return ""
    try:
        return node_secrets.save(pid, endpoint_id, raw)
    except node_secrets.SecretError as exc:
        raise ChannelError(str(exc)) from exc


def _orphan_keys(cfg: dict, reg: Optional[dict],
                 keep: Iterable[str]) -> list[str]:
    """没挂任何渠道、没被本次请求选中、非本机兜底的端点 key（可回收）。"""
    refs = {str(k) for c in (reg or {}).get("channels") or []
            for k in (c.get("nodes") or [])}
    refs.update(str(k) for k in keep)
    return [f"{DEFAULT_PID}:{ep.get('id')}" for ep in cfg.get("endpoints") or []
            if f"{DEFAULT_PID}:{ep.get('id')}" not in refs
            and not is_local_url(str(ep.get("url") or ""))]


def _reclaim_slots(cfg: dict, reg: Optional[dict], keep: Iterable[str]) -> None:
    """执行池超限时回收「没挂任何渠道」的旧端点腾位。

    现场：云端临时实例每抢一次就是一个新 URL，旧实例随渠道更新/删除变成未挂节点
    （节点仍停在池里占名额）。到第 9 次再保存，normalize 直接拒收，报出来还是一句
    内部契约话「endpoints 必须是数组，且最多 8 个执行端」（2026-12-19 反馈）。
    名额口径与 exec_contract 一致：启用中最多 MAX_ENDPOINTS 台、清单总数最多
    MAX_ENDPOINTS_TOTAL 台（含停用）。回收只动既没挂渠道、也没被本次请求选中的
    孤儿端点：启用超限先回收启用中的孤儿（停用的不占启用名额，回收了也腾不出），
    总数超限再回收其余孤儿（先停用的、再最早的）；挂着的和本机兜底一律不动，
    回收后仍超限才由调用方明确报错。
    """
    eps = cfg.get("endpoints") or []
    over_total = len(eps) - exec_pool.MAX_ENDPOINTS_TOTAL
    over_enabled = (sum(1 for ep in eps if ep.get("enabled", True))
                    - exec_pool.MAX_ENDPOINTS)
    if over_total <= 0 and over_enabled <= 0:
        return
    orphans = set(_orphan_keys(cfg, reg, keep))
    drop: set[int] = set()
    # 启用名额：只能靠回收启用中的孤儿腾出（最早的先走）
    for i, ep in enumerate(eps):
        if over_enabled <= 0:
            break
        if ep.get("enabled", True) and f"{DEFAULT_PID}:{ep.get('id')}" in orphans:
            drop.add(i)
            over_enabled -= 1
    # 总数名额：其余孤儿先停用的、再最早的
    order = sorted(range(len(eps)),
                   key=lambda i: (bool(eps[i].get("enabled", True)), i))
    for i in order:
        if len(eps) - len(drop) <= exec_pool.MAX_ENDPOINTS_TOTAL:
            break
        if i not in drop and f"{DEFAULT_PID}:{eps[i].get('id')}" in orphans:
            drop.add(i)
    if drop:
        cfg["endpoints"] = [ep for i, ep in enumerate(eps) if i not in drop]


def _add_nodes(rows: Any, advanced: Any, reg: Optional[dict] = None,
               keep: Iterable[str] = ()) -> list[str]:
    """把新 URL 追加到内置插件执行池；返回生成/复用的节点 key。

    一个请求内完成「加远端 + 启用并发池 + 建渠道」，应用页不用跳两次页面。
    行里带 ``token`` 就直接存成密钥文件（远端镜像要口令时不用去配环境变量）；
    已存在的地址只在带了新 token 时才改动执行池，避免编辑渠道时把高级调参覆盖掉。
    """
    if rows in (None, ""):
        return []
    if not isinstance(rows, list) or len(rows) > MAX_NODES:
        raise ChannelError(f"新增节点必须是数组，且最多 {MAX_NODES} 个")
    cfg = exec_pool.load(DEFAULT_PID)
    by_url = {ep["url"]: ep for ep in cfg["endpoints"]}
    # 配满先说清再动手：不然 token 先落盘、save 才报错，留一堆孤儿密钥文件
    fresh = set()
    for r in rows:
        if not isinstance(r, dict) or not str(r.get("url") or "").strip():
            continue
        try:
            url = plugin_spec.normalize_base(str(r.get("url") or "").strip())
        except plugin_spec.PluginError:
            continue          # 地址不合法留给下面的正式校验报错
        if url not in by_url:
            fresh.add(url)
    enabled_now = sum(1 for ep in cfg["endpoints"] if ep.get("enabled"))
    # 可回收的启用孤儿不算占名额：保存时 _reclaim_slots 会先腾位（云端临时
    # 实例换 URL 的常态）；腾不出才在这里明确报错，不让 token 先落盘留孤儿。
    orphan_set = set(_orphan_keys(cfg, reg, keep))
    reclaimable = sum(1 for ep in cfg["endpoints"] if ep.get("enabled")
                      and f"{DEFAULT_PID}:{ep.get('id')}" in orphan_set)
    if enabled_now - reclaimable + len(fresh) > exec_pool.MAX_ENDPOINTS:
        raise ChannelError(
            f"启用中的执行端已满（{enabled_now}/{exec_pool.MAX_ENDPOINTS}），"
            "新地址加不进来。解法：在渠道页停用或删除一台用不上的执行端"
            "（停用即释放名额），再添加新的")
    wanted: list[str] = []
    added: list[str] = []          # 本次新建的端点 id：回收名额时它们不算「孤儿」
    touched = False
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            raise ChannelError(f"新增节点[{index}] 必须是对象")
        try:
            url = plugin_spec.normalize_base(str(row.get("url") or "").strip())
        except plugin_spec.PluginError as exc:
            raise ChannelError(f"第 {index + 1} 个节点地址不合法：{exc}") from exc
        if url in wanted:
            continue
        wanted.append(url)
        if url in by_url:
            token = str(row.get("token") or "").strip()
            ep = by_url[url]
            if token:
                ep["token_file"] = _endpoint_token(row, DEFAULT_PID, ep["id"])
                ep["token_env"] = ""      # 直接填的口令赢过变量名，避免两处打架
                touched = True
            if "auth_type" in row or "auth_user" in row:
                ep["auth_type"] = str(row.get("auth_type") or "bearer")
                ep["auth_user"] = str(row.get("auth_user") or "")
                touched = True
            continue
        eid = "ep-" + uuid.uuid5(uuid.NAMESPACE_URL, url).hex[:10]
        added.append(f"{DEFAULT_PID}:{eid}")
        cfg["endpoints"].append({
            "url": url, "id": eid,
            "label": str(row.get("label") or _host_label(url))[:60],
            "enabled": True, "weight": row.get("weight", 1),
            "concurrency": row.get("concurrency", 1),
            "token_env": str(row.get("token_env") or ""),
            "token_file": _endpoint_token(row, DEFAULT_PID, eid),
            "auth_type": str(row.get("auth_type") or "bearer"),
            "auth_user": str(row.get("auth_user") or ""),
        })
        touched = True
    if touched:
        if (len(cfg["endpoints"]) > exec_pool.MAX_ENDPOINTS_TOTAL
                or sum(1 for ep in cfg["endpoints"] if ep.get("enabled"))
                > exec_pool.MAX_ENDPOINTS):
            _reclaim_slots(cfg, reg, list(keep) + added)
            if (len(cfg["endpoints"]) > exec_pool.MAX_ENDPOINTS_TOTAL
                    or sum(1 for ep in cfg["endpoints"] if ep.get("enabled"))
                    > exec_pool.MAX_ENDPOINTS):
                raise ChannelError(
                    f"执行端已达上限（启用 {exec_pool.MAX_ENDPOINTS} 台 / "
                    f"清单 {exec_pool.MAX_ENDPOINTS_TOTAL} 台），现有机器都挂在渠道里。"
                    "先把不用的节点从渠道里移除（编辑渠道删掉那一台），再保存。")
        # 多 URL 必须启用执行池，否则调度器不会接管（旧行为是单 URL 串行）。
        cfg["enabled"] = True
        cfg["mode"] = "thread"
        adv = advanced if isinstance(advanced, dict) else {}
        for key in ADVANCED_KEYS:
            if key in adv:
                cfg[key] = adv[key]
        try:
            saved = exec_pool.save(DEFAULT_PID, cfg)
        except exec_pool.ExecPoolError as exc:
            raise ChannelError(str(exc)) from exc
    else:
        # 地址全都已存在、又没换 token：不写盘，但仍要把 key 交回去，
        # 否则「用已有机器的地址再建一个渠道」会被误判成没有节点。
        saved = cfg
    after = {ep["url"]: ep for ep in saved["endpoints"]}
    return [f"{DEFAULT_PID}:{after[u]['id']}" for u in wanted if u in after]


def _set_node_tokens(rows: Any) -> list[str]:
    """给**已挂**的节点改 Token：``[{key: "pid:ep-x", token: "xxx"}]``，留空＝不改。"""
    if not isinstance(rows, list) or not rows:
        return []
    by_pid: dict[str, list[tuple[str, str]]] = {}
    for item in rows:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or "").strip()
        token = str(item.get("token") or "").strip()
        if not key or ":" not in key:
            continue
        if not token and "auth_type" not in item and "auth_user" not in item:
            continue
        pid, _, eid = key.partition(":")
        by_pid.setdefault(pid, []).append((eid, token, item))
    changed: list[str] = []
    for pid, pairs in by_pid.items():
        cfg = exec_pool.load(pid)
        index = {ep["id"]: ep for ep in cfg["endpoints"]}
        touched = False
        for eid, token, item in pairs:
            ep = index.get(eid)
            if not ep:
                continue
            if token:
                ep["token_file"] = _endpoint_token({"token": token}, pid, eid)
                ep["token_env"] = ""
            if "auth_type" in item or "auth_user" in item:
                ep["auth_type"] = str(item.get("auth_type") or "bearer")
                ep["auth_user"] = str(item.get("auth_user") or "")
            touched = True
        if not touched:
            continue
        try:
            exec_pool.save(pid, cfg)
        except exec_pool.ExecPoolError as exc:
            raise ChannelError(str(exc)) from exc
        changed.append(pid)
    return changed


def _ensure_pools(keys: Iterable[str]) -> None:
    """渠道挂了节点就把对应执行池打开，否则调度器不会接管。

    以前只在池里 >1 台时启用：渠道只挂一台远程（池里也只有它）时池子
    一直关着，选机选对了也派不出去、回落本机默认地址。判据改成「挂的
    节点里有非本机端点，或池里多台」——只挂本机默认端不启用，保持
    干净安装的单机直连行为不变。
    """
    wanted: dict[str, set[str]] = {}
    for key in keys:
        pid, _, eid = str(key).partition(":")
        if pid and eid:
            wanted.setdefault(pid, set()).add(eid)
    for pid, eids in wanted.items():
        try:
            cfg = exec_pool.load(pid)
            if cfg["enabled"]:
                continue
            remote = any(str(ep.get("id")) in eids
                         and not is_local_url(str(ep.get("url") or ""))
                         for ep in cfg["endpoints"])
            if remote or len(cfg["endpoints"]) > 1:
                cfg["enabled"] = True
                cfg["mode"] = "thread"
                exec_pool.save(pid, cfg)
        except (exec_pool.ExecPoolError, OSError) as exc:
            diag.note("channels.ensure_pools", exc)


def _provider_item(pid: str, payload: dict, name: str, base: str) -> dict:
    """渠道表单 → external_api 的 provider 行（认证三态与旧弹窗保持一致）。"""
    auth_type = str(payload.get("auth_type") or "bearer").strip().lower()
    if auth_type not in ("bearer", "raw", "none"):
        raise ChannelError("认证类型只能是 bearer / raw / none")
    item: dict = {"id": pid, "label": name, "base": base, "auth_type": auth_type}
    if auth_type == "none":
        # 显式清空旧凭证：删掉 key 不会让它「留着上次的」
        item.update({"auth_header": "", "auth_prefix": "",
                     "auth_env": "", "auth_secret": ""})
        return item
    item["auth_header"] = str(payload.get("auth_header") or "Authorization").strip()
    prefix = payload.get("auth_prefix")
    item["auth_prefix"] = ("Bearer " if auth_type == "bearer" else str(prefix or ""))
    key = str(payload.get("auth_key") or payload.get("api_key") or "").strip()
    if key:
        # env:NAME 只记变量名；明文由 external_api 写进 0600 密钥文件，配置里不留明文
        item["auth_key"] = key
    return item


def _check_channel_quota(reg: dict, source: str) -> None:
    """渠道上限按来源分开计：外部/浏览器渠道是投影，不吃 ComfyUI 渠道的名额
    （以前混算，实际配额 = 16 − 豆包 − 外部 API 数，与注释口径矛盾）。"""
    used = sum(1 for c in reg["channels"] if c.get("source") == source)
    if used >= MAX_CHANNELS:
        label = "外部 API 渠道" if source == "external" else "ComfyUI 渠道"
        raise ChannelError(f"{label}最多 {MAX_CHANNELS} 个（已用 {used}/{MAX_CHANNELS}），"
                           "先删除一条不用的再新建")


def _cap_nodes(keys: list[str]) -> list[str]:
    """单渠道挂节点上限：第 9 个显式报错，不再静默截断（保存成功却没挂上）。"""
    deduped = list(dict.fromkeys(keys))
    if len(deduped) > MAX_NODES:
        raise ChannelError(
            f"一个渠道最多挂 {MAX_NODES} 个节点，这次给了 {len(deduped)} 个，"
            f"多出的 {len(deduped) - MAX_NODES} 个没有保存；请去掉几个再保存")
    return deduped


def _create_external(payload: dict) -> dict:
    from . import external_api
    name = _clean_name(payload.get("name") or payload.get("label"))
    base = str(payload.get("base") or payload.get("url") or "").strip()
    if not base.startswith(("http://", "https://")):
        raise ChannelError("API 根地址必须是 http(s) 地址")
    reg = load()
    _check_channel_quota(reg, "external")
    pid = str(payload.get("provider") or "").strip().lower()
    if not pid:
        pid = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:24] \
            or f"api-{uuid.uuid4().hex[:6]}"
    if not ID_RE.fullmatch(pid):
        raise ChannelError("渠道 id 只能用小写字母 / 数字 / . _ -（最长 40 位）")
    if external_api.provider_of(pid) and not payload.get("overwrite"):
        raise ChannelError(f"渠道 {pid} 已存在；要改它请点编辑")
    item = _provider_item(pid, payload, name, base)
    if item["auth_type"] != "none" and not item.get("auth_key") \
            and not external_api.provider_of(pid):
        raise ChannelError("填一下 API Key（直接粘贴即可，也可以填 env:变量名）")
    try:
        external_api.register("provider", item, overwrite=True)
    except external_api.ExternalError as exc:
        raise ChannelError(str(exc)) from exc
    after = load()
    hit = next((c for c in after["channels"] if c.get("provider") == pid), None)
    if hit is None:
        raise ChannelError("渠道保存后没能读回，检查运行数据目录权限")
    if payload.get("set_default"):
        after["default"] = hit["id"]
        after["default_explicit"] = True   # 勾了「设为默认」就是表态，见 expand
        _write(after)
        after = load()
        hit = next((c for c in after["channels"] if c.get("provider") == pid), hit)
    return {"ok": True, "channel": hit["id"], "provider": pid, "protocol": "external",
            "channels": _decorate(after), "default": after["default"], "nodes": []}


def _update_external(hit: dict, payload: dict) -> dict:
    from . import external_api
    pid = str(hit.get("provider") or "")
    name = _clean_name(payload.get("name")) if "name" in payload else str(hit["name"])
    base = str(payload.get("base") or "").strip() if "base" in payload \
        else str(hit.get("base") or "")
    if not base.startswith(("http://", "https://")):
        raise ChannelError("API 根地址必须是 http(s) 地址")
    merged = {"auth_type": payload.get("auth_type") or hit.get("auth_type") or "bearer",
              "auth_header": payload.get("auth_header", hit.get("auth_header")),
              "auth_prefix": payload.get("auth_prefix", hit.get("auth_prefix")),
              "auth_key": payload.get("auth_key") or ""}
    item = _provider_item(pid, merged, name, base)
    if item["auth_type"] != "none" and "auth_key" not in item and not hit.get("configured"):
        raise ChannelError("填一下 API Key（直接粘贴即可，也可以填 env:变量名）")
    try:
        external_api.register("provider", item, overwrite=True)
    except external_api.ExternalError as exc:
        raise ChannelError(str(exc)) from exc
    after = load()
    if payload.get("enabled") is False:
        raise ChannelError("外部 API 渠道不支持单独停用；不用的话删掉它")
    return {"ok": True, "channel": hit["id"], "provider": pid, "protocol": "external",
            "channels": _decorate(after), "default": after["default"]}


def _delete_external(hit: dict) -> dict:
    from . import external_api
    rows = hit.get("models") or []
    if rows:
        raise ChannelError(
            f"这个渠道下还有 {len(rows)} 个模型（{rows[0].get('label') or rows[0]['id']}…），"
            "先把模型移除再删渠道")
    try:
        external_api.remove("provider", str(hit.get("provider") or ""))
    except external_api.ExternalError as exc:
        raise ChannelError(str(exc)) from exc
    reg = load()
    if reg["default"] == hit["id"]:
        reg["default"] = LOCAL_ID
        reg["default_explicit"] = False
        _write(reg)
    return {"ok": True, "removed": hit["id"], "default": reg["default"],
            "channels": _decorate(reg)}


def create(payload: dict) -> dict:
    proto = str(payload.get("protocol") or "").strip().lower()
    if proto == "external":
        return _create_external(payload)
    if proto == "browser":
        raise ChannelError("浏览器渠道（豆包）只有内置的一条，不用新建")
    if proto and proto not in PROTOCOMS:
        raise ChannelError("渠道类型只能是 comfyui / external")
    reg = load()
    _check_channel_quota(reg, "comfyui")
    name = str(payload.get("name") or "").strip()
    picked = payload.get("nodes")
    keys = [str(k) for k in picked if isinstance(k, str)] \
        if isinstance(picked, list) else []
    valid = available_keys()
    bad = [k for k in keys if k not in valid]
    if bad:
        raise ChannelError(f"节点不存在或已停用：{bad[0]}")
    keys += _add_nodes(payload.get("new_nodes"), payload.get("advanced"), reg, keys)
    keys = _cap_nodes(keys)
    if not keys:
        raise ChannelError("渠道至少要有一个节点（填一个 ComfyUI 地址）")
    _ensure_pools(keys)
    # 名称留空就按地址命名：用户只要粘贴一个地址就能建渠道
    name = _clean_name(name or _auto_name(keys))
    cid = _new_id(reg, name)
    row = {"id": cid, "name": name, "protocol": "comfyui",
           "nodes": keys, "builtin": False, "enabled": True,
           "note": str(payload.get("note") or "")[:120]}
    reg["channels"].append(row)
    if payload.get("set_default"):
        reg["default"] = cid
        # 漏写这一行时 expand("") 当用户没表态、候选放全池：界面说默认是
        # 这条渠道，生成却不跟随（2026-12-18 仙宫云实机）。
        reg["default_explicit"] = True
    _write(reg)
    return {"ok": True, "channel": cid, "channels": _decorate(reg),
            "default": reg["default"], "nodes": keys}


def update(cid: str, payload: dict) -> dict:
    reg = load()
    hit = next((c for c in reg["channels"] if c["id"] == cid), None)
    if hit is None:
        raise ChannelError(f"渠道不存在：{cid}")
    if hit.get("source") == "external":
        return _update_external(hit, payload)
    if hit.get("source") == "browser":
        raise ChannelError("豆包渠道的开关与登录在渠道卡片上操作，这里不改它")
    if hit["builtin"] and payload.get("protocol") == "external":
        raise ChannelError("内置渠道不能改成外部 API 渠道")
    if "name" in payload:
        hit["name"] = _clean_name(payload.get("name"))
    if "nodes" in payload:
        rows = payload.get("nodes")
        if not isinstance(rows, list):
            raise ChannelError("nodes 必须是数组")
        keys = [str(k) for k in rows if isinstance(k, str)]
        valid = available_keys()
        bad = [k for k in keys if k not in valid]
        if bad:
            raise ChannelError(f"节点不存在或已停用：{bad[0]}")
        hit["nodes"] = _cap_nodes(keys)
    extra = _add_nodes(payload.get("new_nodes"), payload.get("advanced"),
                       reg, hit.get("nodes") or []) \
        if "new_nodes" in payload else []
    if extra:
        hit["nodes"] = _cap_nodes(hit["nodes"] + extra)
    # 已挂节点改 Token：留空＝不动，绝不因为用户没填就把旧口令清掉
    _set_node_tokens(payload.get("node_tokens"))
    if hit["nodes"]:
        _ensure_pools(hit["nodes"])
    if "enabled" in payload:
        if hit["builtin"] and not payload.get("enabled"):
            raise ChannelError("内置渠道不能停用")
        hit["enabled"] = bool(payload.get("enabled"))
    if "note" in payload:
        hit["note"] = str(payload.get("note") or "")[:120]
    _write(reg)
    return {"ok": True, "channel": cid, "channels": _decorate(reg),
            "default": reg["default"]}


def set_default(cid: str) -> dict:
    reg = load()
    if find(reg, cid) is None:
        raise ChannelError(f"渠道不存在或已停用：{cid}")
    reg["default"] = cid
    # 用户表态了才钉：之后 expand("") 只用这个渠道，不再跟随执行端配置。
    reg["default_explicit"] = True
    _write(reg)
    return {"ok": True, "default": cid, "channels": _decorate(reg)}


def clear_default() -> dict:
    """取消钉住的全局默认，退回「跟随执行端配置」。

    点过「设为默认」之后 ``expand("")`` 只走那一条，而这条路径是唯一的反悔口：
    把表态标记清掉，默认重新按池里全部启用端点展开（``_default_label`` 跟着变回
    「自动调度」）。渠道与节点一个不动，只改「全局默认」这一件事。
    """
    reg = load()
    reg["default_explicit"] = False
    _write(reg)
    return {"ok": True, "default": reg["default"], "default_auto": True,
            "default_name": _default_label(reg), "channels": _decorate(reg)}



def delete(cid: str) -> dict:
    reg = load()
    hit = next((c for c in reg["channels"] if c["id"] == cid), None)
    if hit is None:
        raise ChannelError(f"渠道不存在：{cid}")
    if hit["builtin"]:
        raise ChannelError("内置渠道不能删除")
    if hit.get("source") == "external":
        return _delete_external(hit)
    if hit.get("source") == "browser":
        raise ChannelError("豆包渠道是内置的浏览器渠道，不能删除；不用就在画布上换别的模型")
    # 同步清槽：只被这个渠道引用的执行端一并从池里删除（仙宫云销毁走的就是这条，
    # 以前只删渠道、端点留在池里吃名额，累计 8 个后新地址加不进来）。
    # 还被别的渠道引用的、以及本机回环地址（兜底执行端）不动。
    others = {k for c in reg["channels"] if c["id"] != cid
              for k in (c.get("nodes") or [])}
    urls = {n["key"]: n["url"] for n in all_nodes()}
    removed_eps = []
    for key in hit.get("nodes") or []:
        if key in others or is_local_url(urls.get(key) or ""):
            continue
        pid, _, eid = str(key).partition(":")
        try:
            exec_pool.delete_endpoint(pid, eid)
            removed_eps.append(key)
        except exec_pool.ExecPoolError as exc:
            diag.note("channels.delete.endpoint", exc)
    reg["channels"] = [c for c in reg["channels"] if c["id"] != cid]
    if reg["default"] == cid:
        reg["default"] = LOCAL_ID
        reg["default_explicit"] = False   # 默认被删 = 没表态，退回跟随配置
    _write(reg)
    # 不删应用数据：引用了它的应用下一次 resolve 自动回落全局默认（R2）。
    return {"ok": True, "removed": cid, "default": reg["default"],
            "removed_endpoints": removed_eps,
            "channels": _decorate(reg)}


def delete_node(key: str) -> dict:
    """删除单个执行端：从执行池移除并摘掉所有渠道对它的引用，释放名额。

    与停用的区别：停用只是不派单（地址还在、名额已释放但清单保留），
    删除是把这台机器的地址与 Token 一并清掉，用完的云实例走这条。
    池里最后一台不许删（exec_pool 拦），免得删完没有执行端可用。
    """
    pid, _, eid = str(key or "").strip().partition(":")
    if not pid or not eid:
        raise ChannelError("执行端格式应为 <插件 id>:<端点 id>")
    try:
        out = exec_pool.delete_endpoint(pid, eid)
    except exec_pool.ExecPoolError as exc:
        raise ChannelError(str(exc)) from exc
    reg = load()
    touched = False
    for ch in reg["channels"]:
        if key in (ch.get("nodes") or []):
            ch["nodes"] = [k for k in ch["nodes"] if k != key]
            touched = True
    if touched:
        _write(reg)
    return {"ok": True, "removed": key, "url": out.get("url") or "",
            "endpoint_usage": {"enabled": (out.get("usage") or {}).get("endpoints_enabled"),
                               "total": (out.get("usage") or {}).get("endpoints_total"),
                               "max": exec_pool.MAX_ENDPOINTS}}


def set_node_enabled(key: str, enabled: bool) -> dict:
    """停用 / 启用执行池里的一个端点（``<插件 id>:<端点 id>``）。

    「停用」是**不给它派单、也不给它传素材**：``available_keys()`` 会把它滤掉，
    渠道展开、应用勾选、上传目标三处读的都是这份过滤结果，所以没有第二条真相源。

    两条拒绝，都是为了不让用户把自己的路堵死：

    * 本机（回环地址）不能停 —— 它是 ``local_key()`` 的兜底，停了之后渠道回落会
      落到云端机器上，用户点「在本机跑」却跑在别人的实例里；
    * 池里最后一台启用中的不能停 —— 停完就没有执行端了，报错比「生成按钮全灭」好懂。
    """
    pid, _, eid = str(key or "").strip().partition(":")
    if not pid or not eid:
        raise ChannelError("执行端格式应为 <插件 id>:<端点 id>")
    cfg = exec_pool.load(pid)
    row = next((ep for ep in cfg["endpoints"] if str(ep.get("id")) == eid), None)
    if row is None:
        raise ChannelError(f"执行端不存在：{key}")
    want = bool(enabled)
    if want and not row.get("enabled", True):
        enabled_now = sum(1 for ep in cfg["endpoints"] if ep.get("enabled"))
        if enabled_now >= exec_pool.MAX_ENDPOINTS:
            raise ChannelError(
                f"启用中的执行端已满（{enabled_now}/{exec_pool.MAX_ENDPOINTS}），"
                "先停用或删除一台再启用这台")
    if not want:
        if is_local_url(str(row.get("url") or "")):
            raise ChannelError("本机 ComfyUI 是兜底执行端，不能停用；"
                              "不想用它就把应用/画布改到别的渠道上")
        rest = [ep for ep in cfg["endpoints"]
                if ep.get("enabled", True) and str(ep.get("id")) != eid]
        if not rest:
            raise ChannelError("这是最后一台启用中的机器，停用后就没有执行端可用了")
    row["enabled"] = want
    exec_pool.save(pid, cfg)
    return {"ok": True, "key": key, "enabled": want}


def test_url(url: str, protocol: str = "comfyui", token: str = "",
             auth_type: str = "bearer", auth_user: str = "") -> dict:
    """保存前就能验：ComfyUI 打 /system_stats，外部 API 只验根地址可达。

    外部 API 不做鉴权探测（各家的鉴权错误码不一致），401/403/404 都算「地址通了」。
    ComfyUI 支持带上 Token 一起验：远端镜像要口令时，401 比「超时」好懂太多。
    """
    try:
        base = plugin_spec.normalize_base(str(url or "").strip())
    except plugin_spec.PluginError as exc:
        raise ChannelError(str(exc)) from exc
    import httpx
    started = time.time()
    key = str(token or "").strip()
    if str(protocol or "").strip().lower() == "external":
        try:
            with httpx.Client(timeout=4.0, **proxy_env.httpx_kwargs(base),
                              follow_redirects=True) as client:
                res = client.get(base if base.endswith("/") else base + "/")
                code = res.status_code
                if code < 400:
                    ok, detail = True, f"地址可达（HTTP {code}）"
                elif code in (401, 403, 404, 405):
                    ok, detail = True, f"地址可达，需要认证或路径受限（HTTP {code}）"
                else:
                    ok, detail = False, f"HTTP {code}"
        except Exception as exc:  # noqa: BLE001 - 体检失败要给用户看原因
            ok, detail = False, str(exc)[:160]
        return {"ok": ok, "url": base, "detail": detail,
                "elapsed_ms": int((time.time() - started) * 1000)}
    headers = None
    if key and str(auth_type or "bearer").strip().lower() == "basic":
        import base64
        raw = f"{str(auth_user or '').strip()}:{key}".encode()
        headers = {"Authorization": "Basic " + base64.b64encode(raw).decode()}
    elif key:
        headers = {"Authorization": "Bearer " + key}
    try:
        with httpx.Client(base_url=base, timeout=3.0,
                          **proxy_env.httpx_kwargs(base),
                          headers=headers) as client:
            res = client.get("/system_stats")
            code = res.status_code
            if code == 200:
                ok, detail = True, "连接成功"
            elif code in (401, 403):
                ok, detail = False, ("地址通了，但 Token 不对（HTTP %d）" % code) if key \
                    else ("这个地址要口令，填一下 Token（HTTP %d）" % code)
            else:
                ok, detail = False, f"HTTP {code}"
    except Exception as exc:  # noqa: BLE001 - 体检失败要给用户看原因
        ok, detail = False, str(exc)[:160]
    return {"ok": ok, "url": base, "detail": detail,
            "elapsed_ms": int((time.time() - started) * 1000)}
