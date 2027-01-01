# -*- coding: utf-8 -*-
"""长视频「镜头表 → 段表」的纯函数（被 longform_script 与 AI 分镜共用）。

  * 时间码镜头太短（如 2–3s 一镜）时按目标段长合并成 [min, max] 的段（group_shots DP）；
  * compose_prompt 把全局设定（风格/角色/场景/声音）与本段镜头描述拼成自包含段提示词。
"""
from __future__ import annotations

import re


class ScriptError(ValueError):
    """给路由转 400 的人话错误（上层统一包成 LongformError）。"""


def compose_prompt(global_text: str, shot_text: str, label: str = "") -> str:
    """全局设定 + 本段镜头描述 → 自包含段提示词（多参自然语言口径）。"""
    g = str(global_text or "").strip()
    body = str(shot_text or "").strip()
    if label and body and not re.match(r"^(?:镜头|分镜|Shot)\s*\d", body):
        body = f"{label}：{body}"
    return (g + "\n\n【本段镜头】" + body) if g else body


def seg(i: int, start: float, end: float, shot_label: str, prompt: str) -> dict:
    return {"index": i + 1, "shotLabel": str(shot_label), "start": round(start, 3),
            "end": round(end, 3), "duration": round(end - start, 3), "status": "pending",
            "seed": -1, "prompt": prompt, "images": None}


def group_shots(durs: list[float], min_len: float, max_len: float) -> list[tuple[int, int]]:
    """时间码镜头太短（如 2–3s 一镜）时并成每段 [min_len, max_len] 的段。

    DP 求「各段偏离理想段长 (min+max)/2 的平方和」最小的划分；单镜本身已够长
    （≥ min_len）时自然独占一段。完全没有可行划分时：整片 ≤ max_len 就整片一段，
    否则报错让用户拆镜/改时长。
    """
    n = len(durs)
    total = sum(durs)
    ideal = (min_len + max_len) / 2.0
    for i, d in enumerate(durs):
        if d > max_len + 1e-6:
            raise ScriptError(
                f"第 {i + 1} 镜 {d:.2f}s 超过单段上限 {max_len:.1f}s"
                f"（把这一镜拆成两镜，或缩短该段时长/调大目标段长）")
    inf = float("inf")
    dp: list[tuple[float, int]] = [(inf, 0)] * (n + 1)
    dp[n] = (0.0, 0)
    for i in range(n - 1, -1, -1):
        acc = 0.0
        best = (inf, 0)
        for j in range(i, n):
            acc += durs[j]
            if acc > max_len + 1e-6:
                break
            last = j + 1 == n
            # 中间段必须够 min_len；只有「整片都不够 min_len」时才允许整片当一段
            if acc < min_len - 1e-6 and not (i == 0 and last):
                continue
            nxt = dp[j + 1][0]
            if nxt == inf:
                continue
            cost = nxt + (acc - ideal) ** 2 + 1e-3
            if cost < best[0]:
                best = (cost, j + 1)
        dp[i] = best
    if dp[0][0] == inf:
        if total <= max_len + 1e-6:
            return [(0, n)]
        raise ScriptError(
            f"按时间码没法把 {n} 镜分成每段 {min_len:g}–{max_len:g}s 的段（共 {total:.1f}s）："
            f"把总时长改长，或把镜头时长调开一些")
    out: list[tuple[int, int]] = []
    i = 0
    while i < n:
        j = dp[i][1]
        out.append((i, j))
        i = j
    return out


def fmt_sec(v: float) -> str:
    return f"{round(float(v), 2):g}"


def merged_body(shots: list[dict], edges: list[float], a: int, b: int) -> str:
    """合并段的镜头正文：保留每镜的镜号 + 起止秒，串成一段内的连续镜头。"""
    return "\n".join(
        f"{shots[k]['label']}（{fmt_sec(edges[k])}-{fmt_sec(edges[k + 1])}s）："
        f"{str(shots[k].get('text') or '').strip()}"
        for k in range(a, b))


def build_timed(shots: list[dict], g: str, total: float | None, max_len: float,
                 notes: list[str], target: float | None = None) -> tuple[list[dict], float]:
    edges = [0.0]
    for i, sh in enumerate(shots):
        en = float(sh["end"])
        if en <= edges[-1] + 0.05:
            raise ScriptError(f"第 {i + 1} 镜时间码 {en:.2f}s 与前一段冲突（起点必须晚于前段终点）")
        edges.append(en)
    if float(shots[0]["start"] or 0) > 0.05:
        notes.append(f"镜头 1 起点 {float(shots[0]['start']):.2f}s 归到 0s")
    try:
        target_v = float(target) if target not in (None, "") else 8.0
    except (TypeError, ValueError):
        target_v = 8.0
    # 区间口径：[target, min(target×1.5, max_len)]（默认 8→12s）；单镜已 ≥ target 时独占一段，
    # 更短的镜头并到够长为回调。上限压到 max_len×0.75 是为了 target=上限（如 12s）时仍有划分空间
    min_len = max(1.0, min(target_v, max_len * 0.75))
    durs = [edges[i + 1] - edges[i] for i in range(len(shots))]
    groups = group_shots(durs, min_len, max_len)
    segs: list[dict] = []
    for a, b in groups:
        st, en = edges[a], edges[b]
        if b - a == 1:
            label, prompt = shots[a]["num"], compose_prompt(g, shots[a]["text"], shots[a]["label"])
        else:
            label = f"{shots[a]['num']}-{shots[b - 1]['num']}"
            prompt = compose_prompt(g, merged_body(shots, edges, a, b))
        segs.append(seg(len(segs), st, en, label, prompt))
    if len(groups) < len(shots):
        notes.append(f"原 {len(shots)} 镜按时间码并成 {len(groups)} 段（每段 {min_len:g}–{max_len:g}s）")
    duration = round(edges[-1], 3)
    if total not in (None, "") and abs(float(total) - duration) > 0.1:
        notes.append(f"按剧本时间码排到 {duration:.1f}s（未按填写的总时长 {float(total):.1f}s）")
    return segs, duration
