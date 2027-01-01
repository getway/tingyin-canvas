#!/usr/bin/env python3
"""由 static/images/logo.png 生成安卓各密度启动图标到 desktop/android-overlay/res/。

Tauri android init 本身会用 tauri.conf.json 的 bundle.icon 生成图标；这份脚本是
兜底/对齐用：保证 overlay 覆盖后图标与品牌 logo 一致。需要 Pillow（仓库运行依赖里有）。
密度：mdpi 48 / hdpi 72 / xhdpi 96 / xxhdpi 144 / xxxhdpi 192。
"""
from __future__ import annotations

import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[2]
SIZES = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}


def main() -> int:
    from PIL import Image

    src = Image.open(ROOT / "static/images/logo.png").convert("RGBA")
    for density, size in SIZES.items():
        out_dir = ROOT / f"desktop/android-overlay/res/mipmap-{density}"
        out_dir.mkdir(parents=True, exist_ok=True)
        icon = src.resize((size, size), Image.LANCZOS)
        for name in ("ic_launcher.png", "ic_launcher_round.png"):
            icon.save(out_dir / name)
        print(f"[icons] mipmap-{density} {size}x{size}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
