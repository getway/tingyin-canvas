# -*- coding: utf-8 -*-
"""时长 ↔ 帧网格换算（17k+5）。

H3 的时长不是自由值：模型按 24fps、每段 `17k+5` 帧出片，前端只给秒，
换算与校验放在引擎里，避免每个入口各写一遍、算出不同的 k。

用户输入不设时长上限（2026-12-12：「取消时长上限设置，有的需要大于15s」）：
只要求 ≥1 秒，帧数按公式对齐到 17k+5；`MAX_SECONDS` 只用于长片/音频的
**分段规划**（单段切多长），不再用来拒绝用户填的秒数。
"""
from __future__ import annotations

FPS = 24
GRID = 17
TAIL = 5
MAX_SECONDS = 12          # 长片/音频分段规划的每段上限（不是输入上限）
MIN_SECONDS = 1

FRAME_BASE = 5


def validate(seconds) -> float:
    try:
        value = float(seconds)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"时长必须是数字：{seconds!r}") from exc
    if value < MIN_SECONDS:
        raise ValueError(f"时长不能小于 {MIN_SECONDS} 秒，收到 {value:g}")
    return value


def frames_for(seconds) -> int:
    """秒 → 帧：向上对齐到最近的 `17k+5`。

    必须与模板里的 ComfyMathExpression 用同一条公式：

        max(5, round(a*24)) + (5 - (max(5, round(a*24)) % 17)) % 17

    以前这里写的是「取最接近的 17k+5」（`round((want-5)/17)`）。8 秒这种刚好落格
    的值两条算法一致，但 1 秒会分叉：模板向上对齐到 39 帧（1.63s），这里算 22 帧
    （0.92s）——回报给用户的帧数比实际出片少一格（2026-11-22 实跑发现）。
    """
    # 只查下限不查上限：帧网格换算本身不限长，长视频分段续接的段长/总时长
    # 不设上限（手动切点排多长都放行）；单段设计上限由 validate() 在 H3
    # 单模板提交入口同步拦截，不能在这里把长段静默截断或误拒。
    try:
        value = float(seconds)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"时长必须是数字：{seconds!r}") from exc
    if value < MIN_SECONDS:
        raise ValueError(f"时长不能小于 {MIN_SECONDS} 秒，收到 {value:g}")
    want = max(FRAME_BASE, int(round(value * FPS)))
    return want + (TAIL - (want % GRID)) % GRID


def seconds_for(frames: int) -> float:
    frames = max(FRAME_BASE + GRID, int(frames or 0))
    return round(frames / FPS, 2)


def segments_for(total_seconds: float) -> int:
    """长片按 ≤12s 分段，返回段数（引擎只做规划，不负责拼接）。"""
    total = max(0.0, float(total_seconds or 0))
    return max(1, int(-(-total // MAX_SECONDS)))


def describe(seconds) -> dict:
    frames = frames_for(seconds)
    return {"seconds": round(frames / FPS, 3), "frames": frames,
            "grid": f"{GRID}k+{FRAME_BASE}"}
