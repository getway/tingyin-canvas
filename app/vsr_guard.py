# -*- coding: utf-8 -*-
"""视频超分（Kandinsky VSR2）提交前显存预检。

实测（2026-12-22，RTX 5070 Ti 16GB）：512×288、2 秒、2 档直接在 VAE decode
OOM（已分配 18.12GiB），自动重试仍同错；256×144、1 秒极小样能跑。
节点没有分帧块参数，整段帧一起解码，显存随「输出像素 × 帧数」涨。
与其入队跑 140 秒再 OOM，不如提交时按源视频尺寸/帧数估算并同步拦下，
给出可照做的降档解法（换分块引擎 / 切短 / 降倍数 / 先缩小源）。

**只拦 Kandinsky VSR2**：`c_scale_factor` 是三个超分模板共用的对外参数名，
按参数名拦会把自带分块/流式解码的 SeedVR2、FlashVSR 一起误拦——它们
VAE 分块编解码、显存不随帧数涨，16GB 卡整段能跑（2026-12-27 画布实测：
选 FlashVSR / SeedVR2 都被这条守卫以「会爆显存」拒掉）。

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
# 低于这个帧数，「切短分段」对正常视频已无意义（不到半秒），改推换引擎
MIN_USEFUL_FRAMES = 12
# 分块/流式超分引擎（不会整段一次性进 VAE，不归这条守卫管）
SAFE_ENGINES = ("视频超分 · SeedVR2", "视频超分 · FlashVSR", "视频超分 · RelayVSR 2x")


class VsrTooBig(ValueError):
    """估算会 OOM：提交时同步报错，不入队。"""


def applies_to(model: Optional[dict] = None, workflow: str = "") -> bool:
    """守卫只对「整段一次性进 VAE」的 Kandinsky VSR2 生效。

    传进来的 model/workflow 都不是 Kandinsky 时返回 False（SeedVR2、FlashVSR
    分块/流式解码，16GB 卡能整段跑）；两者都缺（无上下文的直接调用）沿用
    旧口径返回 True，保持调用方不传参时仍是守卫。
    """
    if model is None and not workflow:
        return True
    mid = str((model or {}).get("id") or "").lower()
    wf = str(workflow or (model or {}).get("workflow") or "").lower()
    return "vsr-kandinsky" in mid or "kandinskyvsr2" in wf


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


def _message(est: dict, reduced: bool) -> str:
    ow, oh = est["out_width"], est["out_height"]
    mp = ow * oh / 1_000_000
    max_frames = est["max_frames"]
    head = (
        f"视频超分（Kandinsky VSR2）估算会爆显存：源 {est['width']}×{est['height']}、"
        f"{est['frames']} 帧，{est['factor']} 档输出约 {ow}×{oh}（单帧 {mp:.1f} MP），"
        "16GB 显卡实测这个量级在 VAE 解码 OOM。"
        f"改用分块/流式引擎可直接整段跑：{'、'.join(SAFE_ENGINES)}。"
    )
    if max_frames < MIN_USEFUL_FRAMES:
        leaf = (f"当前输出尺寸下切短不可行（每帧 {mp:.1f} MP，上限仅约 {max_frames} 帧），"
                "要留用 Kandinsky 只能先把源缩小一档。")
    else:
        leaf = (f"要留用 Kandinsky：把源视频切到约 {max_frames} 帧以内分段超分，"
                "或先把源缩小一档、或改用更低倍数（4 档更费显存）。")
    notes = (["分块批大小已自动降到 1"] if reduced else [])
    notes.append("输出帧数会按分块对齐裁剪，成片时长可能略短于源视频")
    return head + leaf + "另注意：" + "；".join(notes)


def check(variables: dict, model: Optional[dict] = None,
          workflow: str = "") -> Optional[dict]:
    """变量里有 c_scale_factor + source_video 时做预检；超限抛 VsrTooBig。

    返回估算 dict（没探到源文件 / 不是 Kandinsky 返回 None）。分块批大小 >1
    时先自动降到 1（最低显存档）再估算——那是现成的降档旋钮，不该让用户
    手动发现；估算回执里 `reduced_tiles_batch` 记是否真的降过。
    """
    if "c_scale_factor" not in variables or not applies_to(model, workflow):
        return None
    reduced = int(variables.get("c_tiles_batch_size") or 1) > 1
    if reduced:
        variables["c_tiles_batch_size"] = 1
    path = _locate(str(variables.get("source_video") or ""))
    probed = _probe(path) if path else None
    if not probed:
        return None
    width, height, frames = probed
    est = estimate(width, height, frames, str(variables.get("c_scale_factor") or "2"))
    est["reduced_tiles_batch"] = reduced
    if est["pixel_frames"] <= MAX_PIXEL_FRAMES:
        return est
    raise VsrTooBig(_message(est, reduced))
