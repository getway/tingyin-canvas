# -*- coding: utf-8 -*-
"""在文件管理器里定位画布素材（「打开文件夹」）。

浏览器出于安全不能打开本机目录，所以画布右键菜单的「打开文件夹」走这条
本地 API：前端把素材 URL 传进来，服务端解析成磁盘路径后用平台命令定位文件。

安全边界（这接口会在用户机器上弹窗口，必须收紧）：
  * URL 只认 media.resolve_local_media 白名单（/assets/input|output、/api/view），
    路径穿越 / 远程 http(s) / 不存在的文件一律拒绝，绝不把用户输入直接拼进命令；
  * 命令用列表参数 + shell=False，路径整体当一个参数传，没有命令注入面；
  * 只做「定位」，不读写、不删除文件 —— 只读体验版也放得开（不碰画布数据）。

平台：
  * Windows  explorer.exe /select,<路径>  —— 打开所在目录并选中文件
              （绝对路径点名，不交给 CreateProcess 的裸名搜索；见「_explorer_exe」）
  * macOS    open -R <路径>               —— 同上
  * Linux    xdg-open <所在目录>          —— 多数文件管理器不支持选中，退化成打开目录

为什么不是一条命令打通：调起文件管理器会被环境拦。实测过「进程能跑 ffmpeg、
偏偏 explorer 回 [WinError 5] 拒绝访问」——受限的作业对象 / 安全软件只拦
GUI 类进程，且对裸名解析直接回拒绝。所以这里按「选中 → 只开目录 →
ShellExecute」逐级降级，并把「没选中」如实告诉前端（前端文案不同），
真全失败时把目录一起写进报错，用户还能自己走过去。
"""
from __future__ import annotations

import ctypes
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, HTTPException

from . import diag, media

router = APIRouter()

IS_WINDOWS = sys.platform == "win32"
IS_MACOS = sys.platform == "darwin"

# COM 用到的常量：只在这一个文件里出现，别从别处再抄一份
COINIT_APARTMENTTHREADED = 0x2
RPC_E_CHANGED_MODE = -2147417850      # 0x80010106：线程已按别的模型初始化过


def _explorer_exe() -> str:
    """explorer.exe 的绝对路径：%WINDIR% → PATH → 裸名。

    裸名交给 CreateProcess 走「父进程目录 / 当前目录 / system32 / PATH」搜索，
    一旦当前目录或 PATH 里撞上同名目录项，返回的就是 ERROR_ACCESS_DENIED(5)，
    而报错完全看不出是被谁挡的。点名绝对路径把这段不确定性去掉。
    不给环境变量不补盘符（R13：服务端代码不写死平台路径），拿不到就退回裸名。
    """
    root = os.environ.get("WINDIR") or os.environ.get("SystemRoot") or ""
    if root:
        exe = Path(root) / "explorer.exe"
        if exe.is_file():
            return str(exe)
    return shutil.which("explorer") or "explorer.exe"


def _shell_select(path: Path) -> bool:
    """Windows：用 SHOpenFolderAndSelectItems 让「已在跑的资源管理器」选中这个文件。

    为什么不只用 ``explorer.exe /select,<路径>``：那是**新建一个 explorer 进程**。
    360 主动防御、火绒、企业策略拦的正是这个动作，实测本机连点名
    ``C:\\Windows\\explorer.exe`` 也回 [WinError 5] 拒绝访问 —— 命令行那条路
    会静默降级成「只开目录」，用户在一堆文件里根本找不到目标。
    shell 接口不创建进程，请求交给系统里已经在跑的 shell 处理：绕开了被拦的动作，
    而且是真的选中（不是只打开目录）。

    调用线程需要 COM：uvicorn 的同步路由跑在线程池里，线程没初始化过 COM，
    这里补一次（S_OK / S_FALSE 由我们收尾，RPC_E_CHANGED_MODE 说明线程已有别的
    模型，照样能用，不要 Uninitialize）。
    """
    shell32 = ctypes.windll.shell32
    ole32 = ctypes.windll.ole32
    pidl = ctypes.c_void_p()
    attrs = ctypes.c_ulong()

    owned = False
    hr = ole32.CoInitializeEx(None, COINIT_APARTMENTTHREADED)
    if hr in (0, 1):                      # S_OK / S_FALSE
        owned = True
    elif hr != RPC_E_CHANGED_MODE:
        raise OSError("COM 初始化失败 hr=0x%08x" % (hr & 0xFFFFFFFF))

    parse = shell32.SHParseDisplayName
    parse.argtypes = [ctypes.c_wchar_p, ctypes.c_void_p,
                      ctypes.POINTER(ctypes.c_void_p), ctypes.c_ulong,
                      ctypes.POINTER(ctypes.c_ulong)]
    parse.restype = ctypes.c_long
    select = shell32.SHOpenFolderAndSelectItems
    select.argtypes = [ctypes.c_void_p, ctypes.c_uint,
                       ctypes.c_void_p, ctypes.c_ulong]
    select.restype = ctypes.c_long
    try:
        hr = parse(str(path), None, ctypes.byref(pidl), 0, ctypes.byref(attrs))
        if hr < 0 or not pidl:
            raise OSError("SHParseDisplayName 失败 hr=0x%08x" % (hr & 0xFFFFFFFF))
        try:
            hr = select(pidl, 0, None, 0)
            if hr < 0:
                raise OSError("SHOpenFolderAndSelectItems 失败 hr=0x%08x" % (hr & 0xFFFFFFFF))
        finally:
            ole32.CoTaskMemFree(pidl)
    finally:
        if owned:
            ole32.CoUninitialize()
    return True


def reveal_command(path: Path) -> list[str]:
    """按平台给出「选中文件」的命令（列表参数，shell=False）。"""
    if IS_WINDOWS:
        return [_explorer_exe(), "/select," + str(path)]
    if IS_MACOS:
        return ["open", "-R", str(path)]
    return ["xdg-open", str(path.parent)]


def _fallback_commands(path: Path) -> list[list[str]]:
    """选中失败后的降级命令：只把所在目录打开（不保证选中该文件）。"""
    if IS_WINDOWS:
        return [[_explorer_exe(), str(path.parent)]]
    if IS_MACOS:
        return [["open", str(path.parent)]]
    return []


def _shell_open(folder: Path) -> bool:
    """Windows 兜底：ShellExecute 由资源管理器自己起窗口，不经过我们的 CreateProcess。

    受限环境里这条路常常是唯一还通的（进程创建被拦，但 shell 委托不被拦）。
    """
    startfile = getattr(os, "startfile", None)
    if startfile is None:
        return False
    startfile(str(folder))  # type: ignore[misc]
    return True


def open_in_file_manager(path: Path) -> tuple[bool, list[str]]:
    """调起文件管理器。返回 (是否选中了文件, 失败原因文本列表)。

    (False, []) 表示「文件夹开了但没选中」；(False, [...]) 表示全挂了。
    """
    errors: list[str] = []

    # Windows 第一条就走 shell 接口：不新建进程，被主动防御拦的概率最低，且真能选中
    if IS_WINDOWS:
        try:
            if _shell_select(path):
                return True, []
        except OSError as exc:
            errors.append(str(exc))
            diag.note("routes_reveal.shell_select", exc, str(path))

    attempts = [(True, reveal_command(path))]
    attempts += [(False, cmd) for cmd in _fallback_commands(path)]

    for selected, cmd in attempts:
        try:
            subprocess.Popen(cmd, shell=False)
            return selected, []
        except OSError as exc:
            errors.append(str(exc))
            diag.note("routes_reveal.popen", exc, cmd[0])

    if IS_WINDOWS:
        try:
            if _shell_open(path.parent):
                return False, []
        except OSError as exc:
            errors.append(str(exc))
            diag.note("routes_reveal.startfile", exc, str(path.parent))
    return False, errors


def _failure_detail(errors: list[str], path: Path) -> str:
    """报错要说人话：原因 + 目录，用户还能自己走过去。"""
    seen: list[str] = []
    for item in errors:
        if item and item not in seen:
            seen.append(item)
    reason = "；".join(seen) or "系统未返回原因"
    return "无法打开文件管理器：" + reason + "。目录：" + str(path.parent)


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

    selected, errors = open_in_file_manager(path)
    if errors:
        raise HTTPException(status_code=500, detail=_failure_detail(errors, path))
    return {"ok": True, "selected": selected, "path": str(path),
            "name": path.name, "folder": str(path.parent)}


@router.post("/api/reveal")
def api_reveal(payload: dict = Body(default={})):
    return reveal_file(str(payload.get("url") or ""))
