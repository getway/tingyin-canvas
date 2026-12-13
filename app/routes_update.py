# -*- coding: utf-8 -*-
"""版本更新检查与 ComfyUI 显存这两个轻量运维接口。

为什么单独一个文件：这两件事都不属于厂商层（`routes_provider`）也不属于生成
链路（`routes_gen`），但它们都是「用户偶尔点一下」的运维动作，放在一起比各
自散落更好找。接口约定与 `routes_agent.py` 一致：配置类错误 400，找不到 404。

这两个接口都**不碰任务链路**：不占执行位、不进队列、不影响在跑的任务。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Body, HTTPException, Query

from . import (channels, channel_plugins, comfy, distribution, exec_pool,
               notices, update_check, update_download)

router = APIRouter()


# ---------------------------------------------------------------- 版本更新
# `force=1` 跳过缓存：用户手动点「检查更新」时不该看到一个六小时前的结果。
# 不带 force 时按缓存走，前端可以在启动时无成本地调一次。
@router.get("/api/update")
def read_update(force: int = 0) -> dict:
    """只查有没有新版本，不下载、不安装。"""
    return {"ok": True, **update_check.status(force=bool(force))}


# ---------------------------------------------------------------- 取包与核对
# 「清单只给地址、包放网盘」是发布侧的选择，所以这里分两条路：
#   - 清单里有 direct 地址 → 后端流式下载 + 边下边算 sha256，校验过才落成正式文件名；
#   - 只有网盘地址 → 不做假下载（分享页给程序下不了），把地址与校验值交给界面，
#     用户自己在浏览器里取，回来可以拿文件路径让 `/api/update/verify` 核对。
# 两条路都不改任何版本号、不动安装目录，安装这一步始终由用户点安装器完成。
def _entry(name: str = "") -> dict:
    """从当前清单里挑出要处理的那份包；挑不到就说清楚为什么。"""
    info = update_check.status()
    files = [f for f in (info.get("files") or []) if isinstance(f, dict)]
    if not files:
        raise HTTPException(status_code=409, detail=info.get("message") or "清单里没有安装包信息")
    wanted = str(name or "").strip()
    entry = next((f for f in files if f.get("name") == wanted), None) if wanted else files[0]
    if entry is None:
        raise HTTPException(status_code=404, detail=f"清单里没有这一份包：{wanted}")
    return entry


@router.post("/api/update/download")
def start_download(payload: dict = Body(default={})) -> dict:
    """开始下载清单里的包（只对 direct 地址有效）。重复点不会重复下。"""
    entry = _entry(str(payload.get("name") or ""))
    direct = update_check.primary_direct([entry])
    cached = update_download.local_package(entry)
    if cached:
        # 上次已经下好并且校验过：直接复用，不花第二次带宽。
        return {"ok": True, "state": "done", "cached": True, **cached,
                "message": "本地已有这份包，且校验一致"}
    if not direct:
        raise HTTPException(
            status_code=400,
            detail="这份包只给了网盘地址，服务端不能代下。请在浏览器里从网盘取，"
                   "再用「核对安装包」验证 sha256。")
    try:
        state = update_download.start({**entry, "url": direct})
    except (RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {"ok": True, "cached": False, **state}


@router.get("/api/update/download")
def read_download() -> dict:
    """下载进度。前端在下载期间轮询；没任务时 state=idle。"""
    return {"ok": True, **update_download.status()}


@router.post("/api/update/download/cancel")
def cancel_download() -> dict:
    return {"ok": True, **update_download.cancel()}


@router.post("/api/update/verify")
def verify_package(payload: dict = Body(default={})) -> dict:
    """核对一个本地文件与清单里的 sha256。网盘下回来的包也走这里。"""
    path = str(payload.get("path") or "").strip()
    if not path:
        raise HTTPException(status_code=400, detail="path 不能为空")
    sha = str(payload.get("sha256") or "").strip()
    if not sha:
        try:
            entry = _entry(str(payload.get("name") or ""))
        except HTTPException:
            entry = {}
        sha = str((entry or {}).get("sha256") or "")
    return {"ok": True, **update_download.verify_file(path, sha)}


# ---------------------------------------------------------------- 安装包下载
# 「最新安装包在哪」只有一份配置（数据目录的 distribution.json），网页版与桌面版
# 都从这一处取。这里只读不写：改配置是用户/发布脚本直接编辑那个 JSON 的事，
# 不给 HTTP 开一个能改下载地址的写口子。
@router.get("/api/dist")
def read_dist(ensure_file: int = 0) -> dict:
    """返回安装包分发配置。

    `ensure_file=1` 时顺带把默认配置落成文件 —— 前端首次打开「关于」时用，
    让用户立刻有一份可以照着改的东西可看。
    """
    if ensure_file:
        distribution.ensure_file()
    return {"ok": True, **distribution.status()}


# ---------------------------------------------------------------- 公告
# 公告的源头在 hub（oneops.top/hub，管理后台发布），这里做一层带缓存的代理：
# 前端只认本地 `/api/notices`，不直连公网。为什么不让前端直连：
#   - 桌面 webview 对跨域 fetch 的行为随版本漂，代理让浏览器版与桌面版同路；
#   - hub 不可达时前端要的是「安静地没有公告」，不是一条控制台报错——
#     这个「降级成空列表」的语义在服务端做一次，所有页面都享受。
@router.get("/api/notices")
def read_notices(force: int = 0) -> dict:
    """返回当前生效的公告列表；hub 不可达时返回空列表（不报错）。"""
    return notices.status(force=bool(force))


# ---------------------------------------------------------------- ComfyUI 显存
FREE_MODES = ("unload", "free")


def _node_target(key: str) -> dict:
    """把渠道页的节点 key（`<pid>:<endpoint_id>`）解析成 comfy 能吃的路由对象。

    **认不出来就报错，绝不回落默认执行端。** 多端点池下「以为在 A 机释放、其实打了
    B 机」的后果是：用户看着 A 机的显存没降，又去点第二次、第三次，而 B 机上的
    模型被反复卸载。宁可让前端弹一句「这个节点已经不在了」。
    """
    wanted = str(key or "").strip()
    if not wanted:
        raise HTTPException(status_code=400, detail="node 不能为空")
    node = next((n for n in channels.available_nodes() if n.get("key") == wanted), None)
    if node is None:
        raise HTTPException(status_code=404,
                            detail="这个节点已不在渠道里（可能刚被删除或停用），刷新页面再试")
    pid = str(node.get("pid") or "")
    cfg = exec_pool.load(pid)
    endpoint = next((ep for ep in cfg.get("endpoints") or []
                     if ep.get("id") == node.get("endpoint_id")), None)
    if endpoint is None:
        raise HTTPException(status_code=404, detail="这个节点的执行端配置已经不存在了")
    return exec_pool.target_of(endpoint, cfg, pid)


# 手动释放是**整台服务级**操作：共享机器上会连带影响别人。所以：
#   - 默认 `mode=unload`（只卸模型，保留执行缓存），清缓存必须显式要；
#   - 队列里有任务时默认跳过（wait_idle），并如实说明跳过了；
#   - 结果里带回 queue 条数与释放前后读数，让用户知道发生了什么。
# 为什么不直接用两个布尔：布尔默认值一旦写反就是不可逆的副作用。用模式名，
# 调用方必须从两个词里挑一个，没有「不说就全清」这条路。
@router.post("/api/comfy/free")
def free_comfy_memory(payload: dict = Body(default={})) -> dict:
    mode = str(payload.get("mode") or "unload").strip().lower()
    if mode not in FREE_MODES:
        raise HTTPException(status_code=400, detail="mode 只能是 unload（卸模型）或 free（连缓存一起清）")
    wait_idle = bool(payload.get("wait_idle", True))
    node = str(payload.get("node") or "").strip()
    target = _node_target(node) if node else None
    result = comfy.free_memory(unload_models=True, free_cache=(mode == "free"),
                               wait_idle=wait_idle, target=target)
    return {"ok": bool(result.get("ok")), "mode": mode, "node": node, **result}


@router.get("/api/comfy/memory")
def read_comfy_memory(node: str = Query("", description="节点 key；留空读默认执行端")) -> dict:
    """只读显存占用。无副作用，前端可以放心轮询（比如释放后再点一次看降没降）。"""
    target = _node_target(node.strip()) if node.strip() else None
    stats = comfy.vram(target=target)
    return {"ok": bool(stats.get("ok")), "node": node, **stats}


def _default_base() -> str:
    """渠道默认执行端的地址（当前渠道插件解析出来的那份，不写死配置）。"""
    try:
        return str(channel_plugins.resolve("").get("base") or "").rstrip("/")
    except Exception:  # noqa: BLE001 - 读不到地址时照常遍历池内端点
        return ""


def _status_targets(default_base: str) -> list[tuple[str, str, Optional[dict]]]:
    """按「默认渠道 → 池内其他端点」排好可探的执行端，同一地址只读一次。

    键是渠道页的节点 key，前端拿它把「清理显存」也打到同一台；没有 key 的那条
    是渠道默认（comfy._client 自己解析），只在它不在池内时才补进来。
    """
    reg = channels.load()
    default_id = str(reg.get("default") or "")
    preferred = {str(k) for c in (reg.get("channels") or [])
                 if str(c.get("id")) == default_id for k in (c.get("nodes") or [])}
    rows = channels.available_nodes()
    ordered = [n for n in rows if n.get("key") in preferred]
    ordered += [n for n in rows if n.get("key") not in preferred]
    out: list[tuple[str, str, Optional[dict]]] = []
    seen: set[str] = set()
    has_default = False
    for n in ordered:
        key = str(n.get("key") or "")
        try:
            target = _node_target(key)
        except HTTPException:
            continue
        base = str(target.get("base") or "").rstrip("/")
        if not base:
            continue
        is_default = bool(default_base) and base == default_base
        if is_default:
            if has_default:
                continue
            has_default = True
        elif base in seen:
            continue
        seen.add(base)
        out.append((key, str(n.get("label") or key), target))
    if default_base and not has_default:
        out.insert(0, ("", "默认执行端", None))
    return out


@router.get("/api/system/stats")
def read_system_stats(node: str = Query("", description="节点 key；留空自动选在线执行端")) -> dict:
    """系统状态胶囊的数据源：显存 / 内存 / 版本配置，一次读全。

    只读、无副作用，前端 5 秒轮询一次。显式给 `node` 就只认那台（点名不回退，
    与显存 / 清理接口同一口径）；不给时按默认渠道优先探一遍池内端点，
    默认机连不上就退到在线的那台，回包带 `node` / `node_label` 说明读的是谁。
    全都不在线时返回 ok=False + reason，由前端整块降级。
    """
    wanted = str(node or "").strip()
    if wanted:
        out = comfy.system_snapshot(target=_node_target(wanted))
        out["node"] = wanted
        return out
    for key, label, target in _status_targets(_default_base()):
        if not comfy.alive(target):
            continue
        out = comfy.system_snapshot(target=target)
        if out.get("ok"):
            out["node"], out["node_label"] = key, label
            return out
    return comfy.system_snapshot()
