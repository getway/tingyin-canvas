# -*- coding: utf-8 -*-
"""长视频「按提示词 / 剧本自动规划分镜」（纯函数，不烧卡不写盘）。

导演台把节点统一提示词（或用户填的剧本）发来：
  1. 抽镜头表：显式时间码（`[00:00-00:03] 镜头1：…`）> 镜头条目（`镜头1：…`）>
     都抽不到就交给上层 AI 拆分（`kind="none"`）。重复贴稿只取第一遍。
  2. 镜头表 → 段表：首尾相接、带 `shotLabel`（数字镜头号）与自包含段提示词。
  3. 全局设定（风格/角色/场景/节奏/声音 + 参考图别名行 `@图片1`→`<Picture 1>`）拼进每段词；
     整片概述（【生成内容】）与【负面提示词】单独拎出——概述写了大结局，塞进去模型会
     首段就演完；负面词是给「负面框」的，混进正向词成了否定句。
"""
from __future__ import annotations

import json
import re
from typing import Any

from .longform_build import ScriptError, build_timed, compose_prompt, seg as _seg


_TIME = r"\d{1,2}:\d{1,2}(?::\d{1,2})?(?:\.\d{1,3})?"
_SPAN_RX = re.compile(
    r"[\[【(（]?\s*(" + _TIME + r")\s*[-–—~～至到]\s*(" + _TIME + r")\s*[\]】)）]?")
_SPAN_SEC_RX = re.compile(
    r"(?<![\d.])(\d{1,2}(?:\.\d{1,2})?)\s*(?:s|秒)?\s*[-–—~～至到]\s*"
    r"(\d{1,2}(?:\.\d{1,2})?)\s*(?:s|秒)")
_LIST_SHOT_RX = re.compile(r"(?:镜头|分镜|Shot)\s*(\d{1,2})\s*[:：、.．]")
_HEAD_RX = re.compile(r"^\s*(?:镜头|分镜|Shot)\s*(\d{1,2})\s*[:：、.．\-—]?\s*")
_BLOCK_RX = re.compile(r"【([^】\n]{1,16})】")
_BLOCK_SPLIT = re.compile(r"(?=【[^】\n]{1,16}】)")
_TAIL_BLOCK_RX = re.compile(r"(?:^|\n)\s*【[^】\n]{1,16}】")
_OVERVIEW_KEYS = ("生成内容", "概述", "总述", "梗概", "简介", "剧情", "故事", "大纲")
_NEG_KEYS = ("负面", "负向", "禁止", "negative")
_ALIAS_RX = re.compile(
    r"[@＠]\s*(图片|视频|音频)\s*#?\s*(\d{1,2})\s*(?:为|是|[:：=])\s*([^\n；;。，,]+)")
_AT_RX = re.compile(r"[@＠]\s*(图片|视频|音频)\s*#?\s*(\d{1,2})")
_TAG_MAP = {"图片": "Picture", "视频": "Video", "音频": "Audio"}


def parse_time(value: Any) -> float:
    """`mm:ss` / `hh:mm:ss` / `ss(.s)` → 秒。解析不了返回 0。"""
    try:
        nums = [float(p) for p in str(value or "").strip().split(":") if p != ""]
    except ValueError:
        return 0.0
    total = 0.0
    for x in nums:
        total = total * 60.0 + x
    return round(total, 3)


def normalize_refs(text: Any) -> str:
    """`@图片N` / `@视频N` / `@音频N` → `<Picture N>` / `<Video N>` / `<Audio N>`。"""
    return _AT_RX.sub(lambda m: f"<{_TAG_MAP[m.group(1)]} {m.group(2)}>", str(text or ""))


def parse_ref_aliases(text: Any) -> dict[str, str]:
    """参考图别名 → `{"1": "巨型甲壳凶兽首领", …}`（给 AI 提示与展示用）。"""
    out: dict[str, str] = {}
    for m in _ALIAS_RX.finditer(str(text or "")):
        alias = m.group(3).strip()
        if alias:
            out[m.group(2)] = alias[:60]
    return out


def _mask_ranges(text: str, ranges: list[tuple[int, int]]) -> str:
    out: list[str] = []
    pos = 0
    for a, b in sorted(ranges):
        if a > pos:
            out.append(text[pos:a])
        pos = max(pos, b)
    out.append(text[pos:])
    return "".join(out)


def _cut_tail_block(s: str) -> str:
    m = _TAIL_BLOCK_RX.search(s)
    return s[:m.start()] if m else s


def _split_head(raw: str) -> tuple[str, str, str]:
    """`镜头1：背面视角。…` → ("镜头1", "1", "背面视角。…")；没有镜头头时 label 为空。"""
    s = str(raw or "").strip()
    m = _HEAD_RX.match(s)
    if not m:
        return "", "", s
    return f"镜头{m.group(1)}", m.group(1), s[m.end():].strip()


def _clean_ws(s: str) -> str:
    return re.sub(r"[ \t]+\n", "\n", re.sub(r"\n{3,}", "\n\n", str(s or ""))).strip()


def _scan_timed(text: str) -> dict | None:
    """显式时间码镜头表 → shots + 剩余文本；不足 2 镜返回 None。"""
    spans: list[tuple[int, int, float, float]] = []
    for m in _SPAN_RX.finditer(text):
        st, en = parse_time(m.group(1)), parse_time(m.group(2))
        if en > st + 0.05:
            spans.append((m.start(), m.end(), st, en))
    if len(spans) < 2:
        for m in _SPAN_SEC_RX.finditer(text):
            st, en = float(m.group(1)), float(m.group(2))
            if en > st + 0.05:
                spans.append((m.start(), m.end(), st, en))
    if len(spans) < 2:
        return None
    valid: list[tuple[int, int, float, float]] = []
    cut_at = len(text)
    prev_end: float | None = None
    for a, b, st, en in spans:
        if prev_end is not None and st < prev_end - 0.05:
            cut = text.rfind("【", 0, a)          # 时间倒回 = 重复贴稿：截断，只取第一遍
            if cut <= 0:
                cut = max(0, text.rfind("\n", 0, a) + 1) or a
            cut_at = cut
            break
        valid.append((a, b, st, en))
        prev_end = en if prev_end is None else max(prev_end, en)
    if len(valid) < 2:
        return None
    eff = text[:cut_at]
    shots: list[dict] = []
    used: list[tuple[int, int]] = []
    for i, (a, b, st, en) in enumerate(valid):
        nxt = valid[i + 1][0] if i + 1 < len(valid) else len(eff)
        tail_keep = _cut_tail_block(eff[b:nxt])   # 只遮到镜头描述截断处，留【声音设计】等分类
        label, num, body = _split_head(tail_keep.strip())
        used.append((a, b + len(tail_keep)))
        shots.append({"num": num or str(i + 1), "label": label or f"镜头{i + 1}",
                      "start": float(st), "end": float(en), "text": body or tail_keep.strip()})
    return {"shots": shots, "rest": _mask_ranges(eff, used), "dup": cut_at < len(text)}


def _scan_listed(text: str) -> dict | None:
    """无时间码的镜头条目（`镜头1：… 镜头2：…`）→ shots + 剩余文本；不足 2 条返回 None。"""
    marks = list(_LIST_SHOT_RX.finditer(text))
    if len(marks) < 2:
        return None
    shots: list[dict] = []
    used: list[tuple[int, int]] = []
    for i, m in enumerate(marks):
        nxt = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        tail_keep = _cut_tail_block(text[m.start():nxt])
        label, num, body = _split_head(tail_keep.strip())
        if not body:
            continue
        shots.append({"num": num or str(i + 1), "label": label or f"镜头{i + 1}",
                      "start": None, "end": None, "text": body})
        used.append((m.start(), m.start() + len(tail_keep)))
    if len(shots) < 2:
        return None
    return {"shots": shots, "rest": _mask_ranges(text, used), "dup": False}


def _classify_rest(rest: str) -> tuple[str, str, str]:
    """删掉镜头段后的剩余文本 → (global 设定, 整片概述, 负面提示词)。"""
    g_parts: list[str] = []
    overview: list[str] = []
    negative: list[str] = []
    seen: set[str] = set()
    for part in _BLOCK_SPLIT.split(rest or ""):
        p = part.strip()
        if not p:
            continue
        key = re.sub(r"\s+", "", p)
        if key in seen:
            continue                      # 重复贴稿：同一块出现两遍只留一份
        seen.add(key)
        m = _BLOCK_RX.match(p)
        title = m.group(1).strip() if m else ""
        if title and any(k in title.lower() for k in _NEG_KEYS):
            negative.append(p)
        elif title and any(k in title for k in _OVERVIEW_KEYS):
            overview.append(p)
        else:
            g_parts.append(p)
    return (_clean_ws("\n\n".join(g_parts)), _clean_ws("\n".join(overview)),
            _clean_ws("\n".join(negative)))


def parse_script(script: Any) -> dict:
    """导演稿 → 镜头表 + 全局设定（不抛错；抽不到镜头时 shots 为空）。"""
    raw = str(script or "").strip()
    text = normalize_refs(raw) if raw else ""
    found, kind = None, "none"
    if raw:
        found, kind = _scan_timed(text), "timed"
        if not found:
            found, kind = _scan_listed(text), "listed"
    g, o, n = _classify_rest(found["rest"] if found else text)
    return {"kind": kind if found else "none", "shots": found["shots"] if found else [],
            "global": g, "overview": o, "negative": n,
            "refs": parse_ref_aliases(raw) if raw else {},
            "dup": bool(found and found.get("dup"))}


def _build_listed(shots: list[dict], g: str, total: float | None, target: float | None,
                  max_len: float, notes: list[str]) -> tuple[list[dict], float]:
    n = len(shots)
    try:
        total_v = float(total) if total not in (None, "") else 0.0
    except (TypeError, ValueError):
        total_v = 0.0
    if total_v <= 0:
        total_v = round(max(2.0, n * float(target or 8.0)), 3)
        notes.append(f"未填总时长：按 {n} 镜 × 目标段长 {float(target or 8.0):.1f}s 估 {total_v:.1f}s")
    per = total_v / n
    if per > max_len + 1e-6:
        raise ScriptError(
            f"共 {n} 个镜头，按 {total_v:.1f}s 均分每段 {per:.1f}s 超过单段上限 {max_len:.1f}s"
            f"（把总时长改短，或把剧本拆成更多镜头）")
    edges = [round(i * total_v / n, 3) for i in range(n)] + [round(total_v, 3)]
    return ([_seg(i, edges[i], edges[i + 1], shots[i]["num"],
                  compose_prompt(g, shots[i]["text"], shots[i]["label"]))
             for i in range(n)], round(total_v, 3))


def plan_from_script(script: Any, total: float | None = None,
                     target: float | None = None, max_len: float = 12.5) -> dict:
    """剧本/提示词 → 段表（不建 job）。抽不到镜头时 `segments=[]`、`kind` 说明。"""
    parsed = parse_script(script)
    if not parsed["shots"]:
        return {"kind": parsed["kind"], "shots": [], "segments": [], "duration": 0.0,
                "mode": "", "notes": [], "global_prompt": parsed.get("global") or "",
                "overview": parsed.get("overview") or "",
                "negative": parsed.get("negative") or "", "refs": parsed.get("refs") or {}}
    notes: list[str] = []
    if parsed.get("dup"):
        notes.append("检测到重复稿：只取第一遍镜头表")
    g = parsed.get("global") or ""
    if parsed.get("kind") == "timed":
        segs, duration = build_timed(parsed["shots"], g, total, max_len, notes, target)
        notes.append(f"按提示词镜头时间码排 {len(segs)} 段（0–{duration:.1f}s）")
        mode = "script-timed"
    else:
        segs, duration = _build_listed(parsed["shots"], g, total, target, max_len, notes)
        notes.append(f"按提示词镜头条目均分 {len(segs)} 段（{duration:.1f}s）")
        mode = "script-list"
    return {"kind": parsed["kind"], "shots": parsed["shots"], "segments": segs,
            "duration": duration, "mode": mode, "notes": notes, "global_prompt": g,
            "overview": parsed.get("overview") or "", "negative": parsed.get("negative") or "",
            "refs": parsed.get("refs") or {}}


def extract_json(text: Any) -> Any:
    """从模型输出里抠 JSON（允许 ```json 围栏、前后解释文字）。失败抛 ScriptError。"""
    s = re.sub(r"^```[a-zA-Z]*\s*", "", str(text or "").strip())
    s = re.sub(r"\s*```\s*$", "", s)
    candidates = [s]
    for a, b in (("{", "}"), ("[", "]")):
        i, j = s.find(a), s.rfind(b)
        if i >= 0 and j > i:
            candidates.append(s[i:j + 1])
    for c in candidates:
        try:
            return json.loads(c)
        except (ValueError, TypeError):
            continue
    raise ScriptError("模型返回里没有可解析的 JSON 镜头表")


def _num_or_none(v: Any) -> float | None:
    try:
        return float(v) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def _ai_rows(items: list) -> list[dict]:
    rows: list[dict] = []
    for i, it in enumerate(items):
        if not isinstance(it, dict):
            continue
        body = str(it.get("prompt") or it.get("text") or it.get("description") or "").strip()
        if not body:
            continue
        label = str(it.get("label") or it.get("title") or f"镜头{i + 1}").strip()
        m = re.search(r"(\d{1,2})", label)
        rows.append({"num": m.group(1) if m else str(len(rows) + 1), "label": label,
                     "start": _num_or_none(it.get("start")), "end": _num_or_none(it.get("end")),
                     "duration": it.get("duration"), "text": body})
    return rows


def _ai_fill_times(rows: list[dict], total: float) -> None:
    """补齐起止：显式 start/end 优先，其次 duration 累加，全都没有则均分 total。"""
    cur = 0.0
    for r in rows:
        st, en = r["start"], r["end"]
        if st is None or en is None:
            try:
                dur = float(r["duration"] or 0)
            except (TypeError, ValueError):
                dur = 0.0
            st, en = (cur, cur + dur) if dur > 0 else (None, None)
        if st is not None and en is not None:
            r["start"], r["end"] = st, en
            cur = en
    if any(r["start"] is None for r in rows):
        n = len(rows)
        base = total or cur or float(n * 5)
        for i, r in enumerate(rows):
            r["start"], r["end"] = round(i * base / n, 3), round((i + 1) * base / n, 3)


def _ai_edges(rows: list[dict], total: float, max_len: float) -> tuple[list[float], list[str]]:
    """排序 + 归零 + 按 total 等比缩放 + 接缝对齐 + 单段上限校验 → (edges, notes)。"""
    rows.sort(key=lambda r: float(r["start"]))
    off = float(rows[0]["start"])
    if off > 0.05:
        for r in rows:
            r["start"] = max(0.0, float(r["start"]) - off)
            r["end"] = max(0.0, float(r["end"]) - off)
        rows[0]["start"] = 0.0
    last_end = max(float(r["end"]) for r in rows)
    notes: list[str] = []
    if total > 0.05 and last_end > 0.05 and abs(last_end - total) > 0.05:
        k = total / last_end
        notes.append(f"AI 镜头表总长 {last_end:.1f}s，已按面板总时长 {total:.1f}s 等比缩放")
        for r in rows:
            r["start"], r["end"] = float(r["start"]) * k, float(r["end"]) * k
        last_end = total
    edges = [0.0]
    for i, r in enumerate(rows):
        en = float(r["end"])
        if en <= edges[-1] + 0.05:
            if i == len(rows) - 1 and last_end > edges[-1] + 0.05:
                en = last_end
            else:
                raise ScriptError(f"第 {i + 1} 镜时长无效（AI 返回的起止重叠）")
        if en - edges[-1] > max_len + 1e-6:
            raise ScriptError(
                f"第 {i + 1} 镜 {en - edges[-1]:.2f}s 超过单段上限 {max_len:.1f}s，请调小总时长或增加镜头")
        edges.append(round(en, 3))
    return edges, notes


def from_ai_shots(raw: Any, global_text: str = "", total: float | None = None,
                  max_len: float = 12.5, refs: dict | None = None,
                  overview: str = "", negative: str = "") -> dict:
    """AI 镜头表（`{"shots":[{label,start?,end?,duration?,prompt}]}` 或裸数组）→ 段表。"""
    items = ((raw.get("shots") or raw.get("segments") or raw.get("镜头") or [])
             if isinstance(raw, dict) else raw)
    if not isinstance(items, list):
        raise ScriptError("模型返回的镜头表格式不对（应为 shots 数组）")
    rows = _ai_rows(items)
    if not rows:
        raise ScriptError("模型没有返回任何镜头")
    total_v = float(total) if total not in (None, "") and float(total) > 0 else 0.0
    _ai_fill_times(rows, total_v)
    edges, notes = _ai_edges(rows, total_v, max_len)
    segs = [_seg(i, edges[i], edges[i + 1], rows[i]["num"],
                 compose_prompt(global_text, rows[i]["text"], f"镜头{rows[i]['num']}"))
            for i in range(len(rows))]
    notes.insert(0, f"AI 按剧本拆 {len(segs)} 镜（0–{edges[-1]:.1f}s）")
    return {"duration": round(edges[-1], 3), "segments": segs, "mode": "script-ai",
            "notes": notes, "global_prompt": global_text or "", "overview": overview or "",
            "negative": negative or "", "refs": refs or {}}
