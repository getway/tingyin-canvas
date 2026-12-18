#!/usr/bin/env python3
"""把听音的安卓定制打到 `tauri android init` 生成的工程上（幂等，可重复跑）。

为什么不把 gen/android 整份提交：它由 Tauri CLI 按版本生成，整份入库会和
CLI 版本强耦合、合并冲突面大。仓库只存「差异」：本脚本 + desktop/android-overlay/，
CI 与本地都在 init 后跑一次本脚本。

做的事：
1. AndroidManifest.xml：应用名「听音 Canvas」、usesCleartextTraffic +
   networkSecurityConfig（局域网 http 连接，取舍见 overlay 里的 xml 注释）、
   权限只留 INTERNET（相机/相册本批不加：上传走 WebView 文件选择器，
   系统相册选择不需要 App 自己持有权限）。
2. 拷 network_security_config.xml 到 res/xml/。
3. mipmap 图标：overlay 里有就覆盖；没有则由 static/images/logo.png 现场生成
   （图标 PNG 不入库，CI/本地 init 时生成；无 Pillow 时保留 Tauri 默认图标）。

用法：python desktop/scripts/android_overlay.py [--gen <gen/android 目录>]
默认 gen 目录为 desktop/src-tauri/gen/android。
"""
from __future__ import annotations

import argparse
import pathlib
import re
import shutil
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
OVERLAY = ROOT / "desktop" / "android-overlay"
APP_LABEL = "听音 Canvas"


def patch_manifest(path: pathlib.Path) -> None:
    text = path.read_text(encoding="utf-8")
    orig = text

    # 权限：确保 INTERNET 在，删掉模板可能带的其他 uses-permission（最小化）。
    text = re.sub(r'\s*<uses-permission[^>]*/>', "", text)
    text = text.replace(
        "<application",
        '<uses-permission android:name="android.permission.INTERNET" />\n    <application',
        1,
    )

    # application 属性：label / cleartext / networkSecurityConfig，逐个 upsert。
    def upsert(tag_text: str, attr: str, value: str) -> str:
        pat = re.compile(rf'{re.escape(attr)}="[^"]*"')
        if pat.search(tag_text):
            return pat.sub(f'{attr}="{value}"', tag_text, count=1)
        return tag_text.replace("<application", f'<application {attr}="{value}"', 1)

    m = re.search(r"<application\b[^>]*>", text, re.S)
    if not m:
        raise SystemExit(f"{path} 里找不到 <application> 标签，模板结构变了，先人工核对")
    tag = m.group(0)
    tag = upsert(tag, "android:label", APP_LABEL)
    tag = upsert(tag, "android:usesCleartextTraffic", "true")
    tag = upsert(tag, "android:networkSecurityConfig", "@xml/network_security_config")
    text = text[: m.start()] + tag + text[m.end():]

    if text != orig:
        path.write_text(text, encoding="utf-8")
        print(f"[overlay] 已 patch {path}")
    else:
        print(f"[overlay] {path} 无变化（已打过）")


def ensure_icons() -> None:
    """overlay 缺 mipmap 图标时由 logo.png 生成（PNG 不入库）。"""
    sizes = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    if all((OVERLAY / f"res/mipmap-{d}/ic_launcher.png").exists() for d in sizes):
        return
    try:
        from PIL import Image
    except ImportError:
        print("[overlay] 无 Pillow，跳过图标生成，保留 Tauri 默认图标")
        return
    src = Image.open(ROOT / "static/images/logo.png").convert("RGBA")
    for density, size in sizes.items():
        out_dir = OVERLAY / f"res/mipmap-{density}"
        out_dir.mkdir(parents=True, exist_ok=True)
        icon = src.resize((size, size), Image.LANCZOS)
        for name in ("ic_launcher.png", "ic_launcher_round.png"):
            icon.save(out_dir / name)
    print("[overlay] 已由 logo.png 生成 mipmap 图标")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--gen", default=str(ROOT / "desktop/src-tauri/gen/android"))
    args = ap.parse_args()
    gen = pathlib.Path(args.gen)
    manifest = gen / "app/src/main/AndroidManifest.xml"
    if not manifest.exists():
        print(f"[overlay] 找不到 {manifest}，先跑 `npm run android:init`（在 desktop/ 下）", file=sys.stderr)
        return 1
    patch_manifest(manifest)

    res_dst = gen / "app/src/main/res"
    ensure_icons()
    copied = 0
    for src in (OVERLAY / "res").rglob("*"):
        if src.is_file():
            dst = res_dst / src.relative_to(OVERLAY / "res")
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
            copied += 1
    print(f"[overlay] 覆盖 res 文件 {copied} 个 -> {res_dst}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
