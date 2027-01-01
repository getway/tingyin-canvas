# -*- coding: utf-8 -*-
"""持久卷探测：把「哪些目录不在容器根分区上」算给首次设置页。

为什么要有这个：容器根分区（overlay / zfs volume）会随实例一起销毁重建，而用户
真正该放数据的是另外挂进来的云存储 / 数据盘。选中根分区当数据目录时，一切看起来
都正常 —— 直到下一次重建，那时数据一起没了。这种事只能提前提醒，事后没有任何
补救手段，所以向导第一步必须把候选盘摆出来、把「一块盘都没有」的情况说破。

判定只认设备号：`os.stat(路径).st_dev` 与本进程根分区不同的挂载点才算另一块盘，
不依赖目录叫什么名字（`/mnt/data`、`/workspace`、`/root/cloud` 都能用）。
Linux 读 `/proc/mounts`；其它系统没有这份表，直接回「不支持」，不猜。
"""
from __future__ import annotations

import os
from typing import Any

from . import config

# 不是「用户的盘」的文件系统：内核伪文件系统 + 容器运行时塞进来的东西。
_PSEUDO_FS = frozenset({
    "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "ramfs", "cgroup", "cgroup2",
    "securityfs", "pstore", "debugfs", "tracefs", "configfs", "fusectl", "mqueue",
    "hugetlbfs", "autofs", "binfmt_misc", "lxcfs", "nsfs", "bpf", "squashfs", "efivarfs",
})

# 这些路径下即使有独立挂载也不该拿来放画布：系统目录、只读快照、容器自己的数据。
_PATH_BLOCK = ("/proc", "/sys", "/dev", "/run", "/boot", "/snap", "/var/lib/docker",
               "/var/lib/kubelet", "/etc")


def _unescape(field: str) -> str:
    """`/proc/mounts` 把空格写成 `\\040`，反斜杠写成 `\\134`。"""
    return field.replace("\\040", " ").replace("\\134", "\\")


def _read_mounts() -> list[tuple[str, str, str, str]]:
    """(设备, 挂载点, 文件系统, 选项)；没有 `/proc/mounts` 时回空表。"""
    rows: list[tuple[str, str, str, str]] = []
    try:
        with open("/proc/mounts", "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                parts = line.split()
                if len(parts) >= 4:
                    rows.append((parts[0], _unescape(parts[1]), parts[2], parts[3]))
    except OSError:
        return []
    return rows


def _volume(path: str) -> dict[str, Any] | None:
    """一个挂载点的可给用户看的画像；不是目录 / 读不到就回 None。

    容量走 `os.statvfs`（只有 POSIX 有；Windows 上留 0，反正那份系统也没有挂载表）。
    """
    try:
        if not os.path.isdir(path):
            return None
        st = os.stat(path)
    except OSError:
        return None
    total = free = 0
    if hasattr(os, "statvfs"):
        try:
            vfs = os.statvfs(path)
            total = vfs.f_blocks * vfs.f_frsize
            free = vfs.f_bavail * vfs.f_frsize
        except OSError:
            return None
    return {
        "path": path,
        "device": st.st_dev,
        "total": total,
        "free": free,
        "writable": os.access(path, os.W_OK),
    }


def _blocked(path: str) -> bool:
    return any(path == p or path.startswith(p + "/") for p in _PATH_BLOCK)


def _advice(volumes: list[dict[str, Any]]) -> str:
    hint = (config.STORAGE_HINT or "").strip()
    if volumes:
        return ("下面这些目录在根分区之外，实例销毁重建后内容还在 —— "
                "建议把数据目录设在其中一个里面。")
    head = ("这台机器只有容器根分区：数据写在这里，实例销毁 / 重建 / 换镜像时会一起消失，"
            "而且没有任何办法事后找回。")
    tail = hint or "先在平台控制台给这台实例挂一块云存储（数据盘），再回到这一步选它。"
    return f"{head} {tail}"


def scan() -> dict[str, Any]:
    """候选持久盘 + 一句「该怎么办」。

    `volumes` 按可用空间从大到小；同一块盘被挂多次时只留路径最短的那个
    （`/mnt/disk` 与 `/mnt/disk/dir` 是同一块盘，摆两条只会让人选错）。
    """
    root = _volume("/")
    mounts = _read_mounts()
    result = {
        "supported": bool(mounts),
        "root": root and {"path": root["path"], "total": root["total"], "free": root["free"]},
        "volumes": [],
    }
    if not mounts:
        result["advice"] = ("当前系统拿不到挂载表（非 Linux），"
                            "数据目录按默认位置放即可；跨机器迁移请自行备份。")
        return result
    if root is None:
        result["advice"] = "读不到根分区的容量，没法比较；按默认位置放即可。"
        return result

    by_dev: dict[int, dict[str, Any]] = {}
    for _dev, point, fstype, options in mounts:
        if fstype in _PSEUDO_FS or _blocked(point):
            continue
        if "ro" in options.split(","):          # 只读挂载当不了数据目录
            continue
        vol = _volume(point)
        if vol is None or vol["device"] == root["device"]:
            continue                            # 同一块盘 = 还是根分区
        keep = by_dev.get(vol["device"])
        if keep is None or len(vol["path"]) < len(keep["path"]):
            by_dev[vol["device"]] = vol

    volumes = sorted(by_dev.values(), key=lambda v: v["free"], reverse=True)
    for vol in volumes:
        vol.pop("device", None)
    result["volumes"] = volumes
    result["advice"] = _advice(volumes)
    return result
