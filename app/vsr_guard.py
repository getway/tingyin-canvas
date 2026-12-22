# -*- coding: utf-8 -*-
"""视频超分（Kandinsky VSR2）提交前显存预检。

实测（2026-12-22，RTX 5070 Ti 16GB）：512×288、2 秒、2 档直接在 VAE decode
OOM（已分配 18.12GiB），自动重试仍同错；256×144、1 秒极小样能跑。
节点没有分帧块参数，整段帧一起解码，显存随「输出像素 × 帧数」涨。
与其入队跑 140 秒再 OOM，不如提交时按源视频尺寸/帧数估算并同步拦下，
给出可照做的降档解法（切短 / 降倍数 / 先缩小源）。

阈值取保守值：输出总像素帧 > 2400 万拦截。512×288@2.25x×48 帧 ≈ 3580 万
（实测 OOM）；256×144@2.25x×12 帧 ≈ 220 万（实测可跑）。中间地带宁可拦下
说清，也不让用户等一次注定 OOM 的重试。探不到源文件（远程素材/ffprobe
缺失）时不拦——预检是防呆，不是新的一道必挂的闸。
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Optional

from . import config

# 输出像素帧上限（见模块说明的实测标定）
MAX_PIXEL_FRAMES = 24_000_000
FACTOR_OUT = {"2": 2.25, "4": 4.0}


class VsrTooBig(ValueError):
    """估算会 OOM：提交时同步报错，不入队。"""


def estimate(width: int, height: int, frames: int, factor: str) -> dict:
    out = FACTOR_OUT.get(str(factor), 2.25)
    ow, oh = int(width * out), int(height * out)
    return {"width": width, "height": height, "frames": frames,
            "factor": str(factor), "out_width": ow, "out_height": oh,
            "pixel_frames": ow * oh * max(1, frames),
            "max_frames": max(1, MAX_PIXEL_FRAMES // max(1, ow * oh))}


def _probe(path: Path) -> Optional[tuple[int, int, int]]:
    exe = shutil.which("ffprobe")
    if not exe or not path.is_file():
        return None
    try:
        proc = subprocess.run(
            [exe, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height,nb_frames,r_frame_rate,duration",
             "-of", "json", str(path)],
            capture_output=True, text=True, timeout=15)
        stream = (json.loads(proc.stdout or "{}").get("streams") or [{}])[0]
        width, height = int(stream.get("width") or 0), int(stream.get("height") or 0)
        frames = int(stream.get("nb_frames") or 0)
        if not frames:
            rate = str(stream.get("r_frame_rate") or "24/1")
            num, _, den = rate.partition("/")
            fps = float(num) / float(den or 1) if float(den or 1) else 24.0
            frames = int(round(float(stream.get("duration") or 0) * fps))
        return (width, height, frames) if width and height and frames else None
    except Exception:  # noqa: BLE001 - 探不到就不拦，真实错误留给执行端
        return None


def _locate(value: str) -> Optional[Path]:
    text = str(value or "").strip()
    if not text:
        return None
    name = Path(text.replace("\\", "/")).name
    candidates = [Path(text), config.INPUT_DIR / name, config.OUTPUT_DIR / name]
    candidates += [d / name for d in config.comfy_media_dirs("input")]
    for cand in candidates:
        try:
            if cand.is_file():
                return cand
        except OSError:
            continue
    return None


def check(variables: dict) -> Optional[dict]:
    """变量里有 c_scale_factor + source_video 时做预检；超限抛 VsrTooBig。

    返回估算 dict（没探到源文件返回 None）。分块批大小 >1 时先自动降到 1
    （最低显存档）再估算——那是现成的降档旋钮，不该让用户手动发现。
    """
    if "c_scale_factor" not in variables:
        return None
    if int(variables.get("c_tiles_batch_size") or 1) > 1:
        variables["c_tiles_batch_size"] = 1
    path = _locate(str(variables.get("source_video") or ""))
    probed = _probe(path) if path else None
    if not probed:
        return None
    width, height, frames = probed
    est = estimate(width, height, frames, str(variables.get("c_scale_factor") or "2"))
    if est["pixel_frames"] <= MAX_PIXEL_FRAMES:
        return est
    raise VsrTooBig(
        f"视频超分估算会爆显存：源 {width}×{height}、{frames} 帧，"
        f"{est['factor']} 档输出约 {est['out_width']}×{est['out_height']}，"
        f"16GB 显卡实测这个量级在 VAE 解码 OOM。解法任选："
        f"把源视频切到约 {est['max_frames']} 帧以内分段超分、"
        "或先把源缩小一档、或改用更低倍数；分块批大小已自动降到 1。"
        "另注意输出帧数会按分块对齐裁剪，成片时长可能略短于源视频")
