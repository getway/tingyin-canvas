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
from typing import Optional
from urllib.parse import quote

# ComfyUI 前端的工作流都放在 userdata 的 workflows 目录下
DIR = "workflows"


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
    from . import comfy

    with comfy._client(10) as client:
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

    with comfy._client(15) as client:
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
    with comfy._client(20) as client:
        response = client.post(_path(name), content=body,
                               headers={"Content-Type": "application/json"})
        if response.status_code not in (200, 201, 204):
            raise comfy.ComfyError(
                f"写入 ComfyUI 工作流失败（HTTP {response.status_code}）：{response.text[:200]}")
    return ensure_json(name)


def delete(name: str) -> bool:
    from . import comfy

    with comfy._client(10) as client:
        response = client.delete(_path(name))
        return response.status_code in (200, 204)


def fingerprint(name: str) -> str:
    """内容指纹。用来判断「用户在 ComfyUI 里改过没有」——比 mtime 可靠，
    编辑器保存一次不一定改内容（点开会顺手 Ctrl+S 的情况很多）。"""
    from . import comfy

    with comfy._client(15) as client:
        response = client.get(_path(name))
        if response.status_code == 404:
            return ""
        response.raise_for_status()
        return hashlib.sha1(response.content).hexdigest()[:16]


def exists(name: str) -> bool:
    return bool(fingerprint(name))


def editor_url(name: Optional[str] = None) -> str:
    """编辑器地址。ComfyUI 前端目前没有稳定的「按名字打开某个工作流」深链，
    所以这里只给根地址，靠列表里那个唯一文件名让人找到。"""
    from . import comfy

    try:
        # 走 _client 而不是 current_target()：后者是线程局部的，请求线程之外取不到，
        # 会稳定返回空串（前端拿到空地址就打不开编辑器了）。
        with comfy._client(5) as client:
            base = str(client.base_url)
    except Exception:  # noqa: BLE001
        return ""
    return base.rstrip("/") + "/"
