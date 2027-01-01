# -*- coding: utf-8 -*-
"""长视频逐段质量门：段成片抽帧算亮度，黑帧/相邻段亮度骤变先警告再合并。

口径：
  * ffmpeg 按 1fps 抽帧、缩到 64 宽灰度 rawvideo，逐帧算亮度均值（0-255）；
  * black：黑帧（均值 ≤ BLACK_LUMA）占比 ≥ BLACK_RATIO_MIN；
  * dark_shift：与上一段亮度均值差 ≥ SHIFT_DELTA（骤暗/骤亮都算，
    名字沿用 dark_shift，message 写清方向）；
  * 抽帧失败（无 ffmpeg/文件读不到）只记 error、不产警告——质量门是
    提醒不是新故障源，不能因为查不了就把合并堵死；
  * warnings 未确认时合并入口拦截，confirm_quality=true 放行并落账
    （segment.quality.confirmed），确认过的警告不再重复拦截。
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any, Optional

BLACK_LUMA = 16.0           # 帧亮度均值 ≤ 此值算黑帧（0-255）
BLACK_RATIO_MIN = 0.3       # 黑帧占比 ≥ 30% 警告
SHIFT_DELTA = 40.0          # 相邻段亮度均值差 ≥ 40 警告骤变
_SAMPLE_FPS = 1
_SAMPLE_WIDTH = 64
_MAX_FRAMES = 180           # 单段最多采样帧数（段长上限 15s，1fps 远够）


def analyze_brightness(means: list[float],
                       prev_mean: Optional[float] = None) -> dict:
    """逐帧亮度均值列表 → 质量账目（纯函数，可单测）。

    prev_mean 给了才判 dark_shift（与上一段比）；警告条目
    {type, message, ...数值}，type 只取 black / dark_shift。
    """
    clean = [float(m) for m in means or []
             if isinstance(m, (int, float)) and m == m]
    if not clean:
        return {"brightness_mean": None, "black_ratio": None, "frames": 0,
                "warnings": []}
    mean = round(sum(clean) / len(clean), 2)
    black = sum(1 for m in clean if m <= BLACK_LUMA)
    ratio = round(black / len(clean), 3)
    warnings: list[dict] = []
    if ratio >= BLACK_RATIO_MIN:
        warnings.append({
            "type": "black",
            "message": (f"黑帧占比 {ratio:.0%}（{black}/{len(clean)} 帧"
                        f"亮度≤{BLACK_LUMA:g}），疑似黑屏/生成失败"),
            "black_ratio": ratio, "brightness_mean": mean})
    if prev_mean is not None:
        delta = round(mean - float(prev_mean), 2)
        if abs(delta) >= SHIFT_DELTA:
            direction = "骤暗" if delta < 0 else "骤亮"
            warnings.append({
                "type": "dark_shift",
                "message": (f"与上一段亮度{direction}：上一段均值 "
                            f"{float(prev_mean):.1f} → 本段 {mean:.1f}"
                            f"（差 {delta:+.1f}），接缝可能跳曝光"),
                "brightness_mean": mean,
                "prev_brightness_mean": round(float(prev_mean), 2),
                "delta": delta})
    return {"brightness_mean": mean, "black_ratio": ratio,
            "frames": len(clean), "warnings": warnings}


def _frame_means(path: Path, ffmpeg: str) -> list[float]:
    """ffmpeg 抽帧 → 逐帧灰度均值。失败抛 RuntimeError（调用方记 error）。"""
    from . import procutil
    # scale 宽 64、高按比例取偶数；format=gray 后每帧字节数 = 64*高，
    # 高未知 → 先 probe 不划算，改 scale=64:64 拉伸（亮度均值不受拉伸影响）
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(path),
           "-vf", f"fps={_SAMPLE_FPS},scale={_SAMPLE_WIDTH}:{_SAMPLE_WIDTH},"
                  "format=gray",
           "-frames:v", str(_MAX_FRAMES), "-f", "rawvideo", "-"]
    proc = procutil.run_hidden(cmd, timeout=120)
    data = proc.stdout or b""
    frame_bytes = _SAMPLE_WIDTH * _SAMPLE_WIDTH
    if proc.returncode != 0 or len(data) < frame_bytes:
        detail = (proc.stderr or b"").decode("utf-8", "ignore").strip()[-200:]
        raise RuntimeError(detail or "ffmpeg 抽帧无产物")
    means = []
    for off in range(0, len(data) - frame_bytes + 1, frame_bytes):
        chunk = data[off:off + frame_bytes]
        means.append(sum(chunk) / frame_bytes)
    return means


def check_segment_video(path: Any,
                        prev_mean: Optional[float] = None,
                        ffmpeg: Optional[str] = None) -> dict:
    """一段成片文件 → segment.quality 账目。永不抛：失败记 error 无警告。"""
    out: dict[str, Any] = {"brightness_mean": None, "black_ratio": None,
                           "frames": 0, "warnings": [], "confirmed": False,
                           "checked_at": time.time()}
    p = Path(str(path or ""))
    if not p.is_file():
        out["error"] = f"段成片读不到：{path}"
        return out
    if ffmpeg is None:
        from . import procutil
        ffmpeg = procutil.ffmpeg_exe() or ""
    if not ffmpeg:
        out["error"] = "找不到 ffmpeg，跳过质量抽帧"
        return out
    try:
        means = _frame_means(p, ffmpeg)
    except Exception as exc:            # noqa: BLE001 - 质量门不挡生成/合并
        out["error"] = f"质量抽帧失败：{exc}"[:300]
        return out
    out.update(analyze_brightness(means, prev_mean))
    out["confirmed"] = False
    return out


def refresh_shift(seg: dict, prev_mean: Optional[float]) -> bool:
    """上一段亮度变了（重烧/换版）→ 本段 dark_shift 警告按新值重判。

    只动 dark_shift 条目，black 警告与 confirmed 状态保留；本段还没
    质量账目或亮度未知时不动。返回是否改动。
    """
    quality = seg.get("quality") if isinstance(seg.get("quality"), dict) else None
    if not quality or quality.get("brightness_mean") is None:
        return False
    mean = float(quality["brightness_mean"])
    kept = [w for w in quality.get("warnings") or []
            if isinstance(w, dict) and w.get("type") != "dark_shift"]
    fresh = analyze_brightness([mean], prev_mean)["warnings"]
    fresh = [w for w in fresh if w.get("type") == "dark_shift"]
    new = kept + fresh
    if new == (quality.get("warnings") or []):
        return False
    quality["warnings"] = new
    if fresh:
        quality["confirmed"] = False    # 新警告没确认过，合并要再拦一次
    return True


def unconfirmed_warnings(segments: list) -> list[dict]:
    """全部段未确认的质量警告清单（合并拦截用，带段号/段 ID）。"""
    out: list[dict] = []
    for i, seg in enumerate(segments or []):
        if not isinstance(seg, dict):
            continue
        quality = seg.get("quality") if isinstance(seg.get("quality"), dict) else {}
        if quality.get("confirmed"):
            continue
        for warn in quality.get("warnings") or []:
            if not isinstance(warn, dict):
                continue
            out.append({
                "index": int(seg.get("index") or i + 1),
                "segmentId": str(seg.get("segmentId") or ""),
                "type": str(warn.get("type") or ""),
                "message": str(warn.get("message") or ""),
                "brightness_mean": warn.get("brightness_mean",
                                            quality.get("brightness_mean")),
                "black_ratio": warn.get("black_ratio",
                                        quality.get("black_ratio")),
            })
    return out


def confirm_warnings(segments: list) -> int:
    """把现有警告全部标已确认（confirm_quality 放行落账），返回确认条数。"""
    count = 0
    for seg in segments or []:
        if not isinstance(seg, dict):
            continue
        quality = seg.get("quality") if isinstance(seg.get("quality"), dict) else None
        if not quality or quality.get("confirmed"):
            continue
        warns = [w for w in quality.get("warnings") or []
                 if isinstance(w, dict)]
        if warns:
            quality["confirmed"] = True
            quality["confirmed_at"] = time.time()
            count += len(warns)
    return count
