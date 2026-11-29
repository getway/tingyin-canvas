# -*- coding: utf-8 -*-
"""在文件管理器里定位画布素材（「打开文件夹」）。

浏览器出于安全不能打开本机目录，所以画布右键菜单的「打开文件夹」走这条
本地 API：前端把素材 URL 传进来，服务端解析成磁盘路径后用平台命令选中文件。

安全边界（这接口会在用户机器上弹窗口，必须收紧）：
  * URL 只认 media.resolve_local_media 白名单（/assets/input|output、/api/view），
    路径穿越 / 远程 http(s) / 不存在的文件一律拒绝，绝不把用户输入直接拼进命令；
  * 命令用列表参数 + shell=False，路径整体当一个参数传，没有命令注入面；
  * 只做「定位」，不读写、不删除文件 —— 只读体验版也放得开（不碰画布数据）。

平台：
  * Windows  explorer /select,<路径>   —— 打开所在目录并选中文件
  * macOS    open -R <路径>             —— 同上
  * Linux    xdg-open <所在目录>        —— 多数文件管理器不支持选中，退化成打开目录
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, HTTPException

from . import media

router = APIRouter()

IS_WINDOWS = sys.platform == "win32"
IS_MACOS = sys.platform == "darwin"


def reveal_command(path: Path) -> list[str]:
    """按平台给出「选中文件」的命令（列表参数，shell=False）。"""
    if IS_WINDOWS:
        return ["explorer", "/select," + str(path)]
    if IS_MACOS:
        return ["open", "-R", str(path)]
    return ["xdg-open", str(path.parent)]


def reveal_file(url: str) -> dict[str, Any]:
    """解析素材 URL 并调起文件管理器。返回结构供前端 toast，异常转 HTTPException。"""
    raw = str(url or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="没有素材路径")
    if not (raw.startswith("/assets/") or raw.startswith("/api/view")):
        raise HTTPException(status_code=400, detail="只支持本地素材（/assets/... 或 /api/view）")

    path = media.resolve_local_media(raw)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="本地文件不存在或已被清理")

    cmd = reveal_command(path)
    try:
        subprocess.Popen(cmd, shell=False)
    except OSError as exc:
        raise HTTPException(status_code=500, detail="无法打开文件管理器：" + str(exc))
    return {"ok": True, "path": str(path), "name": path.name}


@router.post("/api/reveal")
def api_reveal(payload: dict = Body(default={})):
    return reveal_file(str(payload.get("url") or ""))
