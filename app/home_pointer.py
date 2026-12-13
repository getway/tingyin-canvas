# -*- coding: utf-8 -*-
"""数据根指针：把「数据放哪」从启动命令里挪出来，写成一小份文本文件。

为什么需要它
------------
`SIMPLE_HOME` 在导入期就被读成 `config.HOME_ROOT` 常量，改它必须重启进程。桌面版
有壳兜着这件事（安装向导选目录 → 写指针 → 重启后端），**网页版与远程镜像没有壳**：
用户想在浏览器里把数据挪到挂载卷上，下一次 `docker restart` 就发现什么都没记住。

所以指针文件必须有第二份实现。它**不叫 `data-dir.txt`**，而在同一个配置目录里另起一个
`home.txt`——两份指针共存是定案，不是疏漏：

* 桌面壳那份由 **NSIS 安装器**写（`FileWriteUTF16LE`），语义是「这套安装把数据装在哪」，
  壳启动后端时会把结果当 `SIMPLE_HOME` 环境变量注入，**优先级最高、我们不碰它**；
* 我们这份是「在网页里点出来的选择」，只在**没有环境变量**时才生效（源码跑
  `python run.py`、镜像里没写 `SIMPLE_HOME` 的部署）。

合成一份会发生什么：开发者机器上装过桌面版 → `%APPDATA%` 里有安装器写的指针 →
在仓库里 `python run.py` 被静默改到桌面数据目录，仓库 `data/` 从此「看不见了」。
两份文件名分开，这个坑就不存在。

格式沿用壳的定案：纯文本一行路径，编码 UTF-16LE + BOM（与安装器的
`FileWriteUTF16LE` 同一种），读取时三种都认——UTF-16LE / UTF-8 BOM / 裸 UTF-8，
因为用户可能手改，编辑器存什么编码我们管不着。

优先级（实现见 `app/config.py`）
--------------------------------
真实环境变量 > `.env` > **指针** > 仓库默认。

指针排在 `.env` 之后是故意的：写 `.env` 的人是部署时的明确决定，不该被界面上
一次点击悄悄推翻。这两种「钉死」的形态下，首次设置页会把「改数据目录」标成只读
并说明原因（`app/setup_guard.py` 的 `can_move`），而不是收了路径又不用。

配置目录
--------
    Windows  %APPDATA%\\com.tingyin.canvas
    macOS    ~/Library/Application Support/com.tingyin.canvas
    Linux    $XDG_CONFIG_HOME/com.tingyin.canvas（默认 ~/.config/…）

三条与 Tauri 的 `app_config_dir()` 逐字一致 —— 指针文件两端都要认同一个路径。
`SIMPLE_CONFIG_HOME` 可整体覆盖（用例隔离，以及「便携版塞 U 盘」这种玩法）。
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Optional

POINTER_FILE = "home.txt"
APP_DIR = "com.tingyin.canvas"


def config_dir() -> Path:
    """本程序在这台机器上的配置目录（不放业务数据，只放「指向哪儿」这种小纸条）。"""
    override = (os.getenv("SIMPLE_CONFIG_HOME") or "").strip()
    if override:
        return Path(override).expanduser()
    if os.name == "nt":
        base = (os.getenv("APPDATA") or "").strip()
        root = Path(base) if base else Path.home() / "AppData" / "Roaming"
        return root / APP_DIR
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / APP_DIR
    base = (os.getenv("XDG_CONFIG_HOME") or "").strip()
    root = Path(base).expanduser() if base else Path.home() / ".config"
    return root / APP_DIR


def pointer_path() -> Path:
    return config_dir() / POINTER_FILE


def decode_text(raw: bytes) -> Optional[str]:
    """与桌面壳 `decode_text` 同一套判定：BOM 说了算，都没 BOM 按 UTF-8 有损解码。

    有损解码而不是「认不出就当没设置」：得到一个带 � 的路径，用户能看见并自己修；
    静默退化成「没设置过」会让他以为数据丢了。
    """
    if not raw:
        return None
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le", errors="replace")
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", errors="replace")
    return raw.decode("utf-8", errors="replace")


def _expand(text: str) -> Path:
    """支持 `~` 与 `%VAR%` / `$VAR`：指针里不该出现只能在一台机器上用的死路径。"""
    return Path(os.path.expandvars(os.path.expanduser(text))).expanduser()


def read() -> Optional[Path]:
    """读指针。文件不存在 / 读不出来 / 内容是空 → `None`（当作「没设置过」）。"""
    try:
        raw = pointer_path().read_bytes()
    except (OSError, SystemExit):        # 带删除钩子的沙箱里读也会抛 SystemExit
        return None
    text = (decode_text(raw) or "").strip().strip('"').strip()
    if not text:
        return None
    return _expand(text)


def write(home: Path | str) -> Path:
    """写指针（UTF-16LE + BOM，与安装器/壳同一种编码）。先写临时文件再替换。

    临时文件而不是直接覆盖：中途断电或被杀进程不能留下半行路径——那会让下次启动
    拿到一个错误目录，用户看到的是「数据空了」。
    """
    file = pointer_path()
    file.parent.mkdir(parents=True, exist_ok=True)
    payload = b"\xff\xfe" + str(Path(home).expanduser()).encode("utf-16-le")
    tmp = file.with_suffix(".txt.tmp")
    tmp.write_bytes(payload)
    os.replace(tmp, file)
    return file


def clear() -> bool:
    """删掉指针 = 回到「由启动命令决定」。返回是否真的删了东西。"""
    try:
        pointer_path().unlink()
        return True
    except (OSError, SystemExit):
        return False


def status() -> dict:
    """给设置 / 首次设置页的一次性快照。"""
    target = read()
    return {
        "config_dir": str(config_dir()),
        "pointer": str(pointer_path()),
        "exists": target is not None,
        "target": str(target) if target else "",
    }
