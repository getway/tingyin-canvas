# -*- coding: utf-8 -*-
"""直接读写 ComfyUI 自己的工作流目录（编辑器「工作流」列表背后那份）。

为什么不写磁盘路径：ComfyUI 桌面版、便携版、`--user-directory` 改过的实例，用户目录
都不在同一个地方，猜路径迟早写错地方。`/api/userdata` 是编辑器自己用的通道 —— 写进去
下一秒就出现在它的工作流列表里，读回来也一定是「编辑器看到的那一份」。

和 `comfy.py` 的分工：那边是执行通道（提交/轮询/取产物），这边只碰工作流文件本身。
"""
from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from typing import Optional
from urllib.parse import quote

import httpx

# ComfyUI 前端的工作流都放在 userdata 的 workflows 目录下
DIR = "workflows"


@contextmanager
def _client(timeout: float):
    """统一的 ComfyUI 连接：连不上 / 超时翻成 ComfyError。

    为什么不在每个函数里各写一遍 try：漏一处就是一个 500。2026-11-29 实测
    ComfyUI 没启动时，`httpx.ConnectError` 直接冒到路由，前端拿到的是
    「Internal Server Error」而不是「连不上 ComfyUI」——用户根本不知道该去开它。
    只兜 TransportError（连不上/超时），HTTP 状态码错误照原样往上抛，
    那是「服务器回话了但拒绝了」，不能混成同一句话。
    """
    from . import comfy, comfy_endpoints

    # 统一端点口径：没绑执行端时走默认端点（含远端 Basic / 仙宫云），
    # 不再只认 channel_plugins 的本机+Bearer 旧解析。
    target = comfy.current_target() or comfy_endpoints.default_target()
    try:
        with comfy.target_scope(target):
            with comfy._client(timeout) as client:
                yield client
    except httpx.TransportError as exc:
        raise comfy.ComfyError(
            "连不上 ComfyUI（" + exc.__class__.__name__ + "），先确认它已经启动") from exc


def ensure_json(name: str) -> str:
    """统一成 `xxx.json`，并去掉平台侧可能带上的目录前缀。"""
    raw = str(name or "").replace("\\", "/").strip()
    while raw.startswith("./"):
        raw = raw[2:]
    if "/" in raw:
        raw = raw.rsplit("/", 1)[-1]
    if not raw:
        raise ValueError("工作流名为空")
    return raw if raw.lower().endswith(".json") else raw + ".json"


def _path(name: str) -> str:
    # ComfyUI 的 userdata 路由吃的是「编码后的相对路径」：workflows%2Fxxx.json。
    # 中文文件名直接 quote 成 UTF-8 百分号编码，实测能原样落盘并出现在列表里。
    return "/api/userdata/" + quote(f"{DIR}/{ensure_json(name)}", safe="")


def list_files() -> list[str]:
    """ComfyUI 工作流列表（相对 workflows 目录的文件名）。连不上就抛，调用方决定怎么报。"""

    with _client(10) as client:
        response = client.get("/api/userdata",
                              params={"dir": DIR, "recurse": "true", "split": "false"})
        response.raise_for_status()
        data = response.json()
    if not isinstance(data, list):
        return []
    return [str(item) for item in data if str(item).lower().endswith(".json")]


def read(name: str) -> dict:
    """读回一份工作流原文。JSON 坏了也照实抛，别静默返回空图。"""
    from . import comfy

    with _client(15) as client:
        response = client.get(_path(name))
        response.raise_for_status()
        text = response.text
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise comfy.ComfyError(f"ComfyUI 里的 {ensure_json(name)} 不是合法 JSON：{exc}") from exc
    if not isinstance(data, dict):
        raise comfy.ComfyError(f"ComfyUI 里的 {ensure_json(name)} 不是工作流对象")
    return data


def write(name: str, payload: dict) -> str:
    """把一份 UI 格式工作流写进 ComfyUI 的列表，返回落地后的文件名。"""
    from . import comfy

    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    with _client(20) as client:
        response = client.post(_path(name), content=body,
                               headers={"Content-Type": "application/json"})
        if response.status_code not in (200, 201, 204):
            raise comfy.ComfyError(
                f"写入 ComfyUI 工作流失败（HTTP {response.status_code}）：{response.text[:200]}")
    return ensure_json(name)


def delete(name: str) -> bool:
    with _client(10) as client:
        response = client.delete(_path(name))
        return response.status_code in (200, 204)


def fingerprint(name: str) -> str:
    """内容指纹。用来判断「用户在 ComfyUI 里改过没有」——比 mtime 可靠，
    编辑器保存一次不一定改内容（点开会顺手 Ctrl+S 的情况很多）。"""
    with _client(15) as client:
        response = client.get(_path(name))
        if response.status_code == 404:
            return ""
        response.raise_for_status()
        return hashlib.sha1(response.content).hexdigest()[:16]


def exists(name: str) -> bool:
    return bool(fingerprint(name))


# ComfyUI 侧栏「收藏」的落盘位置：前端每次启动都从这份索引导出 favorites，
# 不在浏览器里 —— 所以写它是有效的，而且别人已有的收藏能原样保留。
INDEX = ".index.json"


def add_bookmark(name: str) -> bool:
    """把工作流顶到 ComfyUI 侧栏「收藏」的第一条。

    为什么不靠 URL 深链：这个版本的前端没有「按名字打开某个工作流」的入口，
    能把它放到用户第一眼看到的位置，就是收藏区。写的是它自己的索引文件
    （一个 favorites 数组，元素是工作流的相对路径），不是猜内部数据结构。
    别人的收藏原样保留，我们这份挪到最前。
    """
    target = f"{DIR}/{ensure_json(name)}"
    doc: dict = {}
    with _client(10) as client:
        response = client.get(_path(INDEX))
        if response.status_code == 200:
            try:
                loaded = response.json()
            except ValueError:
                loaded = None
            if isinstance(loaded, dict):
                doc = loaded
    favorites = [str(x) for x in (doc.get("favorites") or []) if isinstance(x, str)]
    if target in favorites:
        favorites.remove(target)
    # 插到最前：刚写进去的这份应该就是「打开侧栏第一眼看到的那一条」，
    # 排在末尾等于让用户往下翻，和没做一样。
    favorites.insert(0, target)
    doc["favorites"] = favorites
    write(INDEX, doc)
    return True


def editor_url(name: Optional[str] = None) -> str:
    """编辑器地址；给了文件名就顺带带上 `?workflow=`。

    **为什么带的是一个前端还不认的参数**：把 ComfyUI 1.59 的前端包全量扫过一遍，
    里面没有任何一处读 URL 的 query 或 hash（工作流的「下次打开还在」走的是浏览器
    localStorage 的 `Comfy.Workflow.LastActivePath`），所以这个版本没有「按名字打开
    某个工作流」的深链。多带一个它不认的 query 是零副作用（未匹配路由只认路径），
    哪天前端支持了，这里立刻变成「点开就定位」，不用再动一次代码。

    真正让人两秒内找到那份文件靠的是前端那一步：把 `comfy_file` 送进剪贴板，
    在 ComfyUI 左侧「工作流」的搜索框粘一下就只剩一条。
    """
    # 内嵌优先：同源代理地址（服务端注入 Basic/Bearer、剥 X-Frame-Options），
    # 本地/远端/仙宫云端点都能在画布里打开真实 ComfyUI 页面，不弹登录框。
    from . import comfy_endpoints
    target = comfy_endpoints.default_target()
    if target and target.get("key"):
        url = comfy_endpoints.embed_url(str(target["key"]))
    else:
        try:
            with _client(5) as client:
                base = str(client.base_url)
        except Exception:  # noqa: BLE001
            return ""
        url = base.rstrip("/") + "/"
    if name:
        # 斜杠也要编码（workflows%2Fxxx.json）：ComfyUI 的 userdata 路由把整个相对
        # 路径当成一段。这里跟 _path() 保持一致。
        url += "?workflow=" + quote(f"{DIR}/{ensure_json(name)}", safe="")
    return url
