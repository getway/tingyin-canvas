# -*- coding: utf-8 -*-
"""预热缩略图磁盘缓存。

为什么要它：`/api/media-preview` 是**按需生成 + 磁盘缓存**（app/media.py::preview_path，
key = 源文件 + 宽度 + mtime）。没预热时首次打开一张 160 节点画布要现算 80 多张，
每张 25-83ms，实测 83 张要 3.1 秒 CPU，首屏 DOMReady 被拖到 3.8s。
磁盘缓存是「所有浏览器共享」的，所以只要提前算好，任何浏览器首次打开都只是读文件。

用法：
    python scripts/warm_previews.py                 # 全部画布
    python scripts/warm_previews.py --canvas <id>   # 单张画布
    python scripts/warm_previews.py --widths 420,640
    python scripts/warm_previews.py --dry           # 只统计不生成

宽度来源：前端 `thumbUrlFor(url, w)` 的调用点（卡片四档 96/200/400/800）。
默认值可用环境变量 `SIMPLE_PREVIEW_WIDTHS="96,200,400,800"` 覆盖，
脚本 `--widths` 优先级最高 —— 档位是产品参数，不该埋死在代码里。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, media  # noqa: E402

DEFAULT_WIDTHS = (88, 96, 260, 420, 640)


def widths_from_env() -> tuple[int, ...]:
    raw = os.environ.get("SIMPLE_PREVIEW_WIDTHS", "").strip()
    if not raw:
        return DEFAULT_WIDTHS
    out = []
    for part in raw.replace("，", ",").split(","):
        part = part.strip()
        if part.isdigit():
            out.append(int(part))
    return tuple(out) or DEFAULT_WIDTHS


def collect_urls(canvas_id: str = "", video: bool = True) -> list[str]:
    """画布里所有会被缩略图接口请求的媒体 url。

    图片来自 output 卡的 `images[]`，视频来自 minimax 卡的 `segments[].result(s)[]`。
    视频首帧要 ffmpeg，但 `media.preview_path` 现在按源文件只抽一次帧、各档位共用
    （key 由源文件 + mtime 决定），235 个视频一次预热约 40 秒，不再排除。
    """
    urls: list[str] = []
    files = ([Path(config.CANVAS_DIR) / f"{canvas_id}.json"] if canvas_id
             else sorted(Path(config.CANVAS_DIR).glob("*.json")))
    for f in files:
        if not f.is_file():
            continue
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        c = data.get("canvas", data)
        if c.get("deleted_at"):
            continue
        for n in c.get("nodes") or []:
            for item in (n.get("images") or []):
                u = item.get("url") if isinstance(item, dict) else item
                if isinstance(u, str) and u.startswith("/assets/"):
                    urls.append(u)
            if not video:
                continue
            for seg in (n.get("segments") or []):
                picks = [seg.get("result")] + list(seg.get("results") or [])
                for item in picks:
                    u = item.get("url") if isinstance(item, dict) else item
                    if isinstance(u, str) and u.startswith("/assets/"):
                        urls.append(u)
    return list(dict.fromkeys(urls))


def warm_one(url: str, widths: tuple[int, ...], dry: bool) -> tuple[int, int]:
    """返回 (已就绪, 本次新生成)。dry 只统计，不触发计算。"""
    path = media.resolve_local_media(url)
    if not path or not path.is_file():
        return 0, 0
    ready = made = 0
    for w in widths:
        try:
            if media.preview_cached(path, w):
                ready += 1
                continue
            if dry:
                continue
            # 未命中才生成；preview_path 内部命中时直接返回，不会重复解码
            if media.preview_path(path, w):
                made += 1
        except Exception as exc:  # noqa: BLE001 - 单张坏图不该中断整批
            print(f"  ! {Path(url).name} @{w}: {exc}")
    return ready, made


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--canvas", default="")
    ap.add_argument("--widths", default="")
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("--jobs", type=int, default=8)
    ap.add_argument("--no-video", action="store_true", help="只预热图片，跳过视频首帧")
    args = ap.parse_args()

    widths = (tuple(int(x) for x in args.widths.replace(" ", "").split(",") if x.isdigit())
              if args.widths else widths_from_env())
    urls = collect_urls(args.canvas, video=not args.no_video)
    total_tasks = len(urls) * len(widths)
    print(f"[warm] 画布 {'全部' if not args.canvas else args.canvas} | 图片 {len(urls)} 张"
          f" | 宽度 {widths} | 任务 {total_tasks}{'（dry）' if args.dry else ''}")
    if not urls:
        return 0

    ready_total = made_total = 0
    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        futures = [pool.submit(warm_one, u, widths, args.dry) for u in urls]
        for i, fut in enumerate(futures, 1):
            r, m = fut.result()
            ready_total += r
            made_total += m
            if i % 20 == 0 or i == len(futures):
                print(f"  {i}/{len(futures)} 张：已就绪 {ready_total}，"
                      f"新生成 {made_total}，共 {total_tasks} 个档位")

    size_mb = 0
    preview_dir = Path(config.PREVIEW_DIR)
    if preview_dir.is_dir():
        size_mb = sum(f.stat().st_size for f in preview_dir.glob("*.webp")) // (1024 * 1024)
    print(f"[warm] 完成：已就绪 {ready_total} + 新生成 {made_total}"
          f" / {total_tasks}；缓存目录 {size_mb}MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
