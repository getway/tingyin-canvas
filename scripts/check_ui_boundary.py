# -*- coding: utf-8 -*-
"""新版 UI 核心/插件边界检查：防「两个版本乱跳」。

口径（docs/UI-CORE-PLUGIN-BOUNDARY.md）：只有主题放插件，首页等功能
放核心。两类漂移都会让界面在两个版本之间跳，本脚本逐项报出：

1. 同一扩展两份副本不一致：bundled-extensions/ui-theme 与同级
   tingyin-ext/ui-theme（或 --plugin 指定目录）版本/文件有差异。
   运行时宿主只取第一份，装哪份跑哪份。
2. 插件里混入非主题功能：首页 DOM 改造、组件、宠物、性能层等
   标记出现在插件代码里（应迁核心，迁移完成前为警告清单）。

默认只报告不失败（迁移期）；--strict 时任一问题退出码 1，
供发版门禁使用。只读，不改任何文件。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUNDLED = ROOT / "bundled-extensions" / "ui-theme"

# 非主题功能标记：出现在插件里说明该功能还没迁回核心。
NON_THEME_MARKERS = {
    "homeMinimal": "首页 DOM 改造（应进核心 home.html/home-hub.js）",
    "ui-home-layout": "首页左右栏结构（应进核心）",
    "ui-widgets": "首页组件（应进核心）",
    "ui-perf": "大画布性能层（应进核心）",
    "petMachine": "宠物状态机（应进核心）",
    "balancePrivacy": "余额打码状态（应进核心）",
}
SKIP_DIRS = {"__pycache__", "node_modules", ".git"}


def _files(base: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not base.is_dir():
        return out
    for path in sorted(base.rglob("*")):
        if not path.is_file() or SKIP_DIRS & set(path.parts):
            continue
        out[str(path.relative_to(base))] = hashlib.sha256(
            path.read_bytes()).hexdigest()
    return out


def _version(base: Path) -> str:
    try:
        return str(json.loads(
            (base / "manifest.json").read_text(encoding="utf-8")
        ).get("version", "?"))
    except (OSError, ValueError):
        return "?"


def check_copies(plugin: Path | None) -> list[str]:
    problems: list[str] = []
    if plugin is None or not plugin.is_dir():
        return problems
    bv, pv = _version(BUNDLED), _version(plugin)
    if bv != pv:
        problems.append(
            f"版本不一致：bundled ui-theme {bv} vs 插件副本 {pv}"
            f"（{plugin}）——运行时取第一份，界面会乱跳")
    bf, pf = _files(BUNDLED), _files(plugin)
    for rel in sorted(set(bf) | set(pf)):
        if bf.get(rel) != pf.get(rel):
            problems.append(f"副本文件不一致：{rel}")
    return problems


def check_non_theme(base: Path) -> list[str]:
    hits: list[str] = []
    if not base.is_dir():
        return hits
    for path in sorted(base.rglob("*")):
        if not path.is_file() or path.suffix not in (".js", ".css", ".py", ".json"):
            continue
        if SKIP_DIRS & set(path.parts):
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for marker, why in NON_THEME_MARKERS.items():
            if marker in text:
                hits.append(f"{path.relative_to(base)}: {marker} —— {why}")
    return hits


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--plugin", type=Path, default=None,
                    help="插件仓 ui-theme 目录（默认找同级 tingyin-ext/ui-theme）")
    ap.add_argument("--strict", action="store_true",
                    help="有问题退出码 1（发版门禁）")
    args = ap.parse_args(argv)

    plugin = args.plugin
    if plugin is None:
        sibling = ROOT.parent / "tingyin-ext" / "ui-theme"
        plugin = sibling if sibling.is_dir() else None

    copy_problems = check_copies(plugin)
    non_theme = check_non_theme(BUNDLED)

    print(f"bundled ui-theme 版本：{_version(BUNDLED)}")
    if plugin is not None:
        print(f"插件副本：{plugin}（版本 {_version(plugin)}）")
    else:
        print("插件副本：未找到同级 tingyin-ext/ui-theme，跳过副本比对")
    for p in copy_problems:
        print(f"[副本漂移] {p}")
    for h in non_theme:
        print(f"[非主题待迁核心] {h}")
    if not copy_problems and not non_theme:
        print("边界干净：单副本、插件只剩主题。")
    total = len(copy_problems) + len(non_theme)
    print(f"合计 {total} 项（副本漂移 {len(copy_problems)} / 非主题 {len(non_theme)}）")
    return 1 if (args.strict and total) else 0


if __name__ == "__main__":
    sys.exit(main())
