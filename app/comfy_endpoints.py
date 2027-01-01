# -*- coding: utf-8 -*-
"""ComfyUI 统一端点视图：本地 / 远端 / 仙宫云本质都是 ComfyUI 端点。

以前三套入口割裂：执行端页管本地+远端节点、仙宫云页管抢卡、工作流互通
又走 channel_plugins 的旧解析（只有 Bearer、本机地址）——远端 Basic 端点
和仙宫云实例在互通/内嵌里根本用不上。这里给一个统一投影：

- ``list_endpoints`` 一处列全部端点，带来源分类（local/remote/xiangongyun）、
  所属渠道、是否默认、可选实时状态（在线/GPU/显存/队列/版本）；
- ``target_for_key`` / ``default_target`` 把端点 key 翻成 comfy._client 能吃
  的 target（含 Basic/Bearer 头，凭据只在服务端）；
- ``model_check`` 同一模板按端点分别查模型文件命中，跨端点复用同一份映射。

仙宫云抢到卡由 xgy_ops 注册成普通渠道节点，所以它天然出现在这个列表里；
销毁注销后自动消失并切回原默认（xgy_ops.unregister 已有）。这里不另造注册表。
"""
from __future__ import annotations

import concurrent.futures
import re
from urllib.parse import quote, urlsplit

from . import channels, exec_pool

SOURCE_LABELS = {"local": "本地", "remote": "远端",
                 "xiangongyun": "仙宫云", "lightcc": "LightCC"}
_MODEL_EXTS = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf",
               ".onnx", ".sft")


def classify(url: str, channel_names=()) -> str:
    host = (urlsplit(str(url or "")).hostname or "").lower()
    if "lightcc.cloud" in host or any("lightcc" in str(n).lower() for n in channel_names):
        return "lightcc"
    if "x-gpu.com" in host or any("仙宫云" in str(n) for n in channel_names):
        return "xiangongyun"
    if host in ("127.0.0.1", "localhost", "::1") or host.endswith(".local"):
        return "local"
    return "remote"


def embed_url(key: str) -> str:
    """新标签页/画布打开该端点真实 ComfyUI 页面的同源代理地址。"""
    return "/comfy-embed/" + quote(str(key), safe="") + "/"


def _membership() -> tuple[dict, dict]:
    """key -> [渠道名]；以及默认渠道的节点集合。"""
    reg = channels.load()
    member: dict[str, list[str]] = {}
    for ch in reg.get("channels") or []:
        if str(ch.get("protocol") or "comfyui") != "comfyui":
            continue
        for key in ch.get("nodes") or []:
            member.setdefault(str(key), []).append(str(ch.get("name") or ""))
    default_keys: set[str] = set()
    if reg.get("default_explicit"):
        hit = channels.find(reg, reg.get("default") or "")
        if hit:
            default_keys = {str(k) for k in hit.get("nodes") or []}
    return member, default_keys


def list_endpoints(probe: bool = False) -> dict:
    member, default_keys = _membership()
    rows = []
    for node in channels.all_nodes():
        names = member.get(node["key"], [])
        source = classify(node.get("url") or "", names)
        rows.append({
            **node,
            "source": source,
            "source_label": SOURCE_LABELS[source],
            "channels": names,
            "is_default": node["key"] in default_keys,
            "embed_url": embed_url(node["key"]),
            "status": None,
        })
    if probe:
        live = [r for r in rows if r["enabled"]]
        with concurrent.futures.ThreadPoolExecutor(
                max_workers=max(1, min(8, len(live)))) as pool:
            futs = {pool.submit(probe_one, r["key"]): r for r in live}
            for fut in concurrent.futures.as_completed(futs):
                try:
                    futs[fut]["status"] = fut.result()
                except Exception as exc:  # noqa: BLE001 探活失败就是离线
                    futs[fut]["status"] = {"online": False, "error": str(exc)}
    counts = {s: sum(1 for r in rows if r["source"] == s)
              for s in SOURCE_LABELS}
    return {"endpoints": rows, "counts": counts,
            "default_auto": not default_keys}


def target_for_key(key: str) -> dict | None:
    """端点 key（pid:endpoint_id）→ comfy target（含鉴权头，服务端专用）。"""
    pid, _, endpoint_id = str(key or "").partition(":")
    if not pid or not endpoint_id:
        return None
    try:
        cfg = exec_pool.load(pid)
    except Exception:  # noqa: BLE001
        return None
    ep = next((e for e in cfg.get("endpoints") or []
               if str(e.get("id")) == endpoint_id), None)
    if ep is None:
        return None
    return exec_pool.target_of(ep, cfg, pid)


def default_target() -> dict | None:
    """当前默认 ComfyUI 端点：显式默认渠道优先，其次自动调度候选首台在线。

    工作流互通/内嵌以前走 channel_plugins.resolve（本机+Bearer），远端
    Basic 与仙宫云端点用不上；统一改走这里，与生成调度同一口径。
    """
    for key in channels.expand():
        target = target_for_key(key)
        if target and target.get("base"):
            return {**target, "key": key}
    from . import channel_plugins
    resolved = channel_plugins.resolve()
    if resolved.get("base"):
        return {"key": "", "base": resolved["base"],
                "headers": resolved.get("headers") or {},
                "timeout": resolved.get("timeout") or 30}
    return None


def _get(target: dict, path: str, timeout: float = 4.0):
    import httpx

    from . import proxy_env
    base = str(target.get("base") or "").rstrip("/")
    with httpx.Client(base_url=base, timeout=timeout,
                      headers=target.get("headers") or None,
                      follow_redirects=True,
                      **proxy_env.httpx_kwargs(base)) as client:
        return client.get(path)


def probe_one(key: str) -> dict:
    """一台端点的实时状态：在线/GPU/显存/队列/版本。失败即离线+人话。"""
    target = target_for_key(key)
    if not target:
        return {"online": False, "error": "端点不存在"}
    try:
        resp = _get(target, "/system_stats")
        if resp.status_code != 200:
            return {"online": False,
                    "error": f"HTTP {resp.status_code}（鉴权或地址不对）"}
        stats = resp.json()
    except Exception as exc:  # noqa: BLE001
        return {"online": False, "error": f"连不上：{type(exc).__name__}"}
    system = stats.get("system") or {}
    devices = stats.get("devices") or []
    gpu = devices[0] if devices else {}
    queue = {"running": 0, "pending": 0}
    try:
        q = _get(target, "/queue", timeout=3).json()
        queue = {"running": len(q.get("queue_running") or []),
                 "pending": len(q.get("queue_pending") or [])}
    except Exception:  # noqa: BLE001 队列查不到不拖垮在线判定
        pass
    return {
        "online": True,
        "version": str(system.get("comfyui_version") or ""),
        "gpu": str(gpu.get("name") or ""),
        "vram_total": int(gpu.get("vram_total") or 0),
        "vram_free": int(gpu.get("vram_free") or 0),
        "queue": queue,
    }


def workflow_model_refs(workflow: dict) -> list[str]:
    """工作流里引用的模型文件名（去重保序）。"""
    refs: list[str] = []
    seen: set[str] = set()

    def walk(value):
        if isinstance(value, str):
            name = value.replace("\\", "/").rsplit("/", 1)[-1]
            if name.lower().endswith(_MODEL_EXTS) and name not in seen:
                seen.add(name)
                refs.append(name)
        elif isinstance(value, dict):
            for v in value.values():
                walk(v)
        elif isinstance(value, (list, tuple)):
            for v in value:
                walk(v)

    walk(workflow or {})
    return refs


def _endpoint_model_names(target: dict) -> set[str]:
    """端点上全部模型文件名（basename 集合）。/models 分类逐个拉。"""
    names: set[str] = set()
    resp = _get(target, "/models", timeout=8)
    resp.raise_for_status()
    categories = resp.json()
    if not isinstance(categories, list):
        return names
    def one(cat):
        try:
            r = _get(target, "/models/" + quote(str(cat), safe=""), timeout=8)
            if r.status_code != 200:
                return []
            return [str(i).replace("\\", "/").rsplit("/", 1)[-1]
                    for i in r.json() or []]
        except Exception:  # noqa: BLE001 单个分类失败不拖垮整表
            return []

    # 远端分类逐个串行拉要几十秒（实测超时），并发拉
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for found in pool.map(one, categories[:40]):
            names.update(found)
    return names


def model_check(workflow_name: str) -> dict:
    """同一模板在每个启用端点上的模型命中情况（跨端点复用同一映射）。"""
    from . import workflows
    rel = workflows._safe_rel(workflow_name)
    refs = workflow_model_refs(workflows.load(rel))
    rows = []
    for row in list_endpoints()["endpoints"]:
        if not row["enabled"]:
            continue
        target = target_for_key(row["key"])
        entry = {"key": row["key"], "label": row["label"],
                 "source": row["source"], "source_label": row["source_label"],
                 "url": row["url"], "online": False,
                 "hit": [], "missing": list(refs), "error": ""}
        try:
            names = _endpoint_model_names(target)
            entry["online"] = True
            entry["hit"] = [r for r in refs if r in names]
            entry["missing"] = [r for r in refs if r not in names]
        except Exception as exc:  # noqa: BLE001
            entry["error"] = f"连不上：{type(exc).__name__}"
        rows.append(entry)
    return {"workflow": rel, "models": refs, "endpoints": rows}


def set_default_endpoint(key: str) -> dict:
    """把某台端点设为全局默认：复用只含它的渠道，没有就新建一条。"""
    reg = channels.load()
    hit = None
    for ch in reg.get("channels") or []:
        if str(ch.get("protocol") or "comfyui") != "comfyui":
            continue
        if [str(k) for k in ch.get("nodes") or []] == [str(key)]:
            hit = ch
            break
    if hit is None:
        node = next((n for n in channels.all_nodes()
                     if n["key"] == str(key)), None)
        if node is None:
            raise ValueError(f"端点不存在：{key}")
        if not node["enabled"]:
            raise ValueError("端点已停用，先启用再设为默认")
        created = channels.create(
            {"name": node.get("label") or key, "nodes": [str(key)]})
        hit = {"id": created["channel"]}
    return channels.set_default(hit["id"])
