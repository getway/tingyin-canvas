# -*- coding: utf-8 -*-
"""姊妹仓库 libtvs-local 的读取 helper：目录不在位时测试优雅跳过。

tingyin-canvas 与 libtvs-local 是同级的两个工程（同一批前端画布代码的双端部署：
3200 = 本仓，3100 = libtvs-local）。一部分「两端一致性」用例会直接读姊妹仓库的
静态文件做断言——那是开发机上的约定布局（两仓并排 clone），不是运行时依赖；
新机器只拉本仓时，这些用例应该跳过（skip），而不是 FileNotFoundError 把
整条用例打成 ERROR。

约定：调用方拿 None 就走各自套件的 skip 惯例（unittest → self.skipTest；
脚本式 → print skip + return），helper 不感知测试框架。
"""
from __future__ import annotations

from pathlib import Path

# 与本仓并排的姊妹仓库目录名（开发机约定：两仓同级 clone）
SIBLING_DIR = "libtvs-local"

SIBLING_HINT = "缺姊妹仓库 ../libtvs-local（两端一致性用例只在本机两仓并排时跑）"


def sibling_root() -> Path | None:
    """姊妹仓库根目录；不在位返回 None（不抛）。

    布局约定（开发机）：两仓同级 clone —— <父目录>/tingyin-canvas 与
    <父目录>/libtvs-local 并排，所以从本文件（tests/）往上两级再进姊妹目录。
    """
    root = Path(__file__).resolve().parent.parent.parent / SIBLING_DIR
    return root if root.is_dir() else None


def sibling_text(rel: str) -> str | None:
    """读姊妹仓库里的一个文本文件；仓库或文件不在位返回 None（不抛）。"""
    root = sibling_root()
    if root is None:
        return None
    path = root / rel
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None
