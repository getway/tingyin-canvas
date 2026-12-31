# -*- coding: utf-8 -*-
"""长视频生成前清单（preflight）：纯函数，不建 job、不碰磁盘、不烧卡。

blockers 不修就别烧（无段/段太长/没词/台词念不完/drive 没音频/素材
不存在或类型不对/连续性无接续模板/母带总长对不上/段间隙重叠），
warnings 能跑但打折（素材超槽截断、condition 没参考图）。逐段 rows
给前端标红/标黄，issues 与顶层文案同一句。对白估时复用
studio_voice（约 4 字/秒）；预计耗时有历史样本时均值 ±30% 校准，
没有才按段数 × 清晰度档粗估，不承诺准数。
"""
from __future__ import annotations

import os
import urllib.parse
from typing import Any, Callable, Optional

from . import longform_post, studio_voice

# 单段上限：仅当模板契约 / 配方 / 入参显式给出正数 max_segment_seconds 时校验；
# 默认不设 12s 上限（与 H3 单段取消时长上限同口径）。
MAX_SEGMENT_SECONDS: Optional[float] = None
REF_SUFFIXES = {
    "images": {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
               ".tif", ".tiff", ".avif"},
    "videos": {".mp4", ".webm", ".mov", ".m4v", ".avi", ".mkv"},
    "audios": {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"},
}
_KIND_OF_BUCKET = {"images": "image", "videos": "video", "audios": "audio"}
REF_LIMITS = {"images": 9, "videos": 3, "audios": 3}   # 多参参考槽上限
_REF_LABEL = {"images": "参考图", "videos": "参考视频", "audios": "参考音频"}
_REF_UNIT = {"images": "张", "videos": "条", "audios": "条"}

# 每段预计分钟数区间（按 megapixels 档粗估：0.7 档 12s 段实测约 5~8 分钟，
# 这里取略宽的区间只作量级提示，机器快慢/排队不在内）
_MP_TIERS = ((0.5, (2.0, 4.0)), (0.8, (3.0, 6.0)), (1.2, (5.0, 9.0)),
             (2.0, (8.0, 14.0)), (float("inf"), (12.0, 20.0)))
_MP_DEFAULT = 0.7


def _num(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _items(value: Any) -> list:
    """素材字段归一成列表：None→[]，单个字符串/对象→[它]，列表原样（滤空）。"""
    if value is None:
        return []
    if isinstance(value, list):
        return [x for x in value if x not in (None, "")]
    if isinstance(value, (str, dict)):
        return [value] if value else []
    return []


def ref_label(item: Any) -> str:
    """素材条目 → 引用标签（url/node: 写法原样保留，供校验与报错）。"""
    if isinstance(item, dict):
        if item.get("node"):
            return f"node:{item['node']}"
        return str(item.get("url") or item.get("path")
                   or item.get("src") or "").strip()
    return str(item or "").strip()


def ref_suffix(label: str) -> str:
    """引用标签的媒体后缀：/api/view?filename=x.mp4 取 filename 的后缀。"""
    raw = str(label or "").strip()
    if raw.startswith("/api/view"):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(raw).query)
        raw = str((query.get("filename") or [""])[0])
    else:
        raw = raw.split("?", 1)[0].split("#", 1)[0]
    return os.path.splitext(raw.replace("\\", "/"))[1].lower()


def _dialogue_seconds(dialogue: Any) -> float:
    """段 dialogue → 估时秒。认字符串（角色：台词/引号）与条目列表。"""
    texts: list[str] = []
    if isinstance(dialogue, list):
        for item in dialogue:
            if isinstance(item, dict):
                texts.append(str(item.get("line") or item.get("text") or ""))
            else:
                texts.append(str(item or ""))
    elif dialogue:
        texts.append(str(dialogue))
    total = 0.0
    for text in texts:
        for entry in studio_voice.parse_dialogue(text):
            total += studio_voice.estimate_seconds(entry.get("line") or "")
    return round(total, 2)


def _seg_refs(seg: dict, global_refs: dict[str, list]) -> dict[str, int]:
    """本段实际会带上的参考素材数：段级 images 优先，refMode=none 时图为 0，
    没写段级就跟随全局 refs；audio_ref 单独算一条音频。"""
    ref_mode = str(seg.get("refMode") or seg.get("ref_mode") or "").strip()
    seg_images = _items(seg.get("images"))
    if ref_mode == "none":
        images = 0
    elif seg_images:
        images = len(seg_images)
    else:
        images = len(global_refs["images"])
    videos = len(_items(seg.get("videos"))) or len(global_refs["videos"])
    audios = len(_items(seg.get("audios"))) or len(global_refs["audios"])
    if seg.get("audio_ref"):
        audios = max(audios, 1) if audios else 1
    return {"images": images, "videos": videos, "audios": audios}


def history_samples(raw: Any) -> list[float]:
    """历史单段耗时样本（秒）归一：只留正数，非法条目丢弃，最多取最近 50 个。"""
    if not isinstance(raw, (list, tuple)):
        return []
    out: list[float] = []
    for item in raw:
        if isinstance(item, bool):
            continue
        value = _num(item, 0.0)
        if value > 0:
            out.append(value)
    return out[-50:]


def _cost_tier(est_hi: float) -> str:
    return "低" if est_hi <= 15 else ("中" if est_hi <= 45 else "高")


def _estimate(segments: int, megapixels: float,
              history: Optional[list] = None) -> dict:
    """预计耗时：有历史样本用均值 ±30% 校准，否则段数 × 清晰度档粗估。

    返回 {est_minutes, cost_tier, estimate_source, history_samples,
    history_avg_s}，直接并进 stats。
    """
    samples = history_samples(history)
    avg_s = round(sum(samples) / len(samples), 1) if samples else None
    base = {"estimate_source": "history" if samples else "tier",
            "history_samples": len(samples), "history_avg_s": avg_s}
    if segments <= 0:
        return {"est_minutes": [0.0, 0.0], "cost_tier": "低", **base}
    if samples:
        est = [round(segments * avg_s * 0.7 / 60.0, 1),
               round(segments * avg_s * 1.3 / 60.0, 1)]
    else:
        mp = megapixels if megapixels > 0 else _MP_DEFAULT
        lo_per, hi_per = next(rng for cap, rng in _MP_TIERS if mp <= cap)
        est = [round(segments * lo_per, 1), round(segments * hi_per, 1)]
    return {"est_minutes": est, "cost_tier": _cost_tier(est[1]), **base}


def preflight(payload: dict,
              resolve_file: Optional[Callable[[str], Any]] = None,
              resolve_ref: Optional[Callable[[Any, str], Any]] = None) -> dict:
    """生成前清单：payload 见 routes_longform.preflight 说明，返回纯 dict。

    resolve_file/resolve_ref 可注入验素材存在与类型（node:<id> 源删/
    类型不符 blocker——只数个数会把已删公共素材算成「有素材」）；
    不注入仍按后缀验类型、本地引用验存在。payload 另认
    max_segment_seconds / master_seconds（Σ段长差 >0.1s blocker）/
    segments_complete=False（选段子集不查间隙/母带）/
    continuity_enabled + has_continuation_template（整曲豁免）。
    """
    payload = payload if isinstance(payload, dict) else {}
    segments = payload.get("segments")
    segments = [s for s in segments if isinstance(s, dict)] \
        if isinstance(segments, list) else []
    unified = str(payload.get("prompt") or "").strip()
    seg_prompts = payload.get("segment_prompts") \
        if isinstance(payload.get("segment_prompts"), list) else []
    audio_mode = str(payload.get("audio_mode") or "").strip()
    refs_raw = payload.get("refs") if isinstance(payload.get("refs"), dict) else {}
    global_refs = {kind: _items(refs_raw.get(kind)) for kind in REF_LIMITS}

    blockers: list[str] = []
    warnings: list[str] = []
    rows: list[dict] = []
    raw_max = _num(payload.get("max_segment_seconds")
                   or payload.get("segment_max_seconds"))
    max_seg: Optional[float] = raw_max if raw_max > 0 else MAX_SEGMENT_SECONDS
    complete = payload.get("segments_complete") is not False
    whole = str(payload.get("orchestration") or "") == "whole"

    def check_ref(item: Any, bucket: str, where: str,
                  sink: list[str]) -> None:
        """一条素材引用验存在 + 类型；问题进 blockers 与 sink（行 issues）。"""
        label = ref_label(item)
        if not label:
            return
        resolved = label
        if resolve_ref is not None:
            try:
                resolved = str(resolve_ref(item, _KIND_OF_BUCKET[bucket])
                               or "").strip()
            except Exception as exc:  # noqa: BLE001 - 解析失败即素材不可用
                msg = f"{where}{_REF_LABEL[bucket]}读不到：{label}（{exc}）"
                blockers.append(msg)
                sink.append(msg)
                return
            if not resolved:
                msg = f"{where}{_REF_LABEL[bucket]}读不到：{label}（源素材已不在）"
                blockers.append(msg)
                sink.append(msg)
                return
        elif resolve_file is not None and label.startswith(
                ("/assets/", "/api/view")):
            try:
                found = resolve_file(label)
            except Exception:  # noqa: BLE001 - 查不到按不存在报
                found = None
            if not found:
                msg = f"{where}{_REF_LABEL[bucket]}不存在：{label}"
                blockers.append(msg)
                sink.append(msg)
                return
        suffix = ref_suffix(resolved)
        if suffix and suffix not in REF_SUFFIXES[bucket]:
            msg = (f"{where}{_REF_LABEL[bucket]}类型不对：{label}"
                   f"（解析到 {resolved}，不是{_REF_LABEL[bucket]}文件）")
            blockers.append(msg)
            sink.append(msg)

    if not segments and payload.get("segments_optional") is not True:
        blockers.append("还没有分段：先排分镜（或填总时长自动分段）再生成")

    # 全局参考素材逐条验存在/类型（node: 源删、封面图冒充视频都在这里拦）
    for bucket in REF_LIMITS:
        for item in global_refs[bucket]:
            check_ref(item, bucket, "", [])

    # 全局参考素材超槽位：生成时只用前 N 个，提前说清截断口径
    for kind, limit in REF_LIMITS.items():
        count = len(global_refs[kind])
        if count > limit:
            warnings.append(
                f"{_REF_LABEL[kind]} {count} {_REF_UNIT[kind]}超过上限 {limit} "
                f"{_REF_UNIT[kind]}，生成时只用前 {limit} {_REF_UNIT[kind]}，"
                f"其余会被截断")

    total_s = 0.0
    post_rows: list[dict] = []       # 后期校验用段行（start/end/dialogue）
    any_images = bool(global_refs["images"])
    prev_end: Optional[float] = None
    prev_index = 0
    for i, seg in enumerate(segments):
        index = int(_num(seg.get("index"), i + 1)) or i + 1
        issues: list[str] = []

        def block(msg: str) -> None:
            blockers.append(msg)
            issues.append(msg)

        def warn(msg: str) -> None:
            warnings.append(msg)
            issues.append(msg)

        start, end = _num(seg.get("start")), _num(seg.get("end"))
        duration = _num(seg.get("duration"), 0.0)
        if duration == 0.0 and (seg.get("start") is not None
                                or seg.get("end") is not None):
            duration = round(end - start, 3)
        duration = round(duration, 3)
        total_s += max(0.0, duration)
        if duration <= 0:
            block(f"第 {index} 段时长不合法（{duration:g}s）："
                  f"段长必须大于 0，先调整切点")
        elif not whole and max_seg is not None and duration > max_seg:
            block(f"第 {index} 段 {duration:g}s 超过单段上限 "
                  f"{max_seg:g}s：把这一段拆成两段再生成")

        # 段间隙/重叠（完整段表才查；选段子集天然不相接不误报）
        if complete and prev_end is not None \
                and seg.get("start") is not None and duration > 0:
            gap = round(start - prev_end, 3)
            if gap > 0.05:
                block(f"第 {prev_index} 段与第 {index} 段之间有 {gap:g}s "
                      f"间隙（{prev_end:g}s → {start:g}s）："
                      f"切点要首尾相接，间隙会让音画错位")
            elif gap < -0.05:
                block(f"第 {index} 段起点 {start:g}s 与第 {prev_index} 段"
                      f"终点 {prev_end:g}s 重叠 {-gap:g}s：切点要首尾相接")
        if seg.get("end") is not None and duration > 0:
            prev_end, prev_index = end, index
        elif duration > 0:
            prev_end, prev_index = None, index

        prompt = str(seg.get("prompt") or "").strip()
        if not prompt and i < len(seg_prompts):
            prompt = str(seg_prompts[i] or "").strip()
        if not prompt and not unified:
            block(f"第 {index} 段没有提示词，统一提示词也是空的："
                  f"至少给这一段写一句画面描述")

        dialogue_s = _dialogue_seconds(seg.get("dialogue"))
        if dialogue_s > 0 and duration > 0 and dialogue_s > duration + 0.01:
            block(f"第 {index} 段台词约需 {dialogue_s:g}s，超过段长 "
                  f"{duration:g}s（按约 4 字/秒估）：删减台词或把段拉长/拆段")

        refs = _seg_refs(seg, global_refs)
        any_images = any_images or refs["images"] > 0
        ref_mode = str(seg.get("refMode") or seg.get("ref_mode") or "")
        for bucket, limit in REF_LIMITS.items():
            seg_items = _items(seg.get(bucket))
            if bucket == "images" and ref_mode == "none":
                seg_items = []
            if len(seg_items) > limit:
                warn(f"第 {index} 段{_REF_LABEL[bucket]} {len(seg_items)} "
                     f"{_REF_UNIT[bucket]}超过上限 {limit} "
                     f"{_REF_UNIT[bucket]}，生成时只用前 {limit} "
                     f"{_REF_UNIT[bucket]}，其余会被截断")
            for item in seg_items:
                check_ref(item, bucket, f"第 {index} 段", issues)
        if seg.get("audio_ref"):
            check_ref(seg.get("audio_ref"), "audios",
                      f"第 {index} 段对白", issues)

        if audio_mode == "drive" and not global_refs["audios"] \
                and not seg.get("audio_ref"):
            block(f"第 {index} 段没有驱动音频：对口型模式每段都要有音频，"
                  f"先给整条选驱动音频（或给这一段单独选）")

        rows.append({"index": index, "duration": duration, "refs": refs,
                     "dialogue_s": dialogue_s, "issues": issues})
        # 后期段行：起止缺失时按累计时长推；台词认 dialogue 或 prompt 抽取
        row_start = start if seg.get("start") is not None \
            else round(total_s - max(0.0, duration), 3)
        row_end = end if seg.get("end") is not None and end > row_start \
            else round(row_start + max(duration, 0.0), 3)
        entries = longform_post.segment_dialogue_entries(
            {"dialogue": seg.get("dialogue"), "prompt": prompt})
        post_rows.append({
            "index": index, "start": row_start, "end": row_end,
            "dialogue": "\n".join(longform_post.format_entry(e)
                                  for e in entries)})

    if audio_mode == "condition" and segments and not any_images:
        msg = ("多参模式还没有参考图：没有参考图人物/场景容易跑偏，"
               "建议至少加 1 张主参考图")
        warnings.append(msg)
        for row in rows:
            if row["refs"]["images"] == 0:
                row["issues"].append(msg)

    # 连续性开着但没有接续模板：段2+ 会静默降级成独立镜头（一镜到底断掉），
    # 提前 blocker；整曲模式模型内接续，不需要接续模板，豁免。
    # 模板信息没传（未知）不误报——路由/编排层负责把真值传进来。
    if not whole and payload.get("continuity_enabled") is True:
        has_cont = payload.get("has_continuation_template")
        conts = payload.get("continuation_workflows")
        if has_cont is None and isinstance(conts, (list, tuple)):
            has_cont = bool([c for c in conts if str(c or "").strip()])
        anchored = [s for i, s in enumerate(segments)
                    if i > 0 and s.get("anchor", True) is not False]
        if has_cont is False and anchored:
            blockers.append(
                "连续性（锚点接续）开着，但没有接续模板：段 2 起会降级成"
                "独立镜头、一镜到底断掉；先配接续模板，或关掉连续性再生成")

    # drive 母带总长：Σ段长与母带差 >0.1s，铺轨必然漂移/截断，blocker
    master_s = _num(payload.get("master_seconds")
                    or payload.get("drive_seconds")
                    or payload.get("audio_seconds"))
    if audio_mode == "drive" and complete and segments and master_s > 0 \
            and abs(total_s - master_s) > 0.1:
        blockers.append(
            f"分段总长 {total_s:g}s 与驱动母带时长 {master_s:g}s 差 "
            f"{abs(total_s - master_s):g}s（>0.1s）：重新切分或换母带，"
            f"否则铺轨对口型必然漂移")

    declared_total = _num(payload.get("total_seconds"))
    if segments and declared_total > 0 and abs(declared_total - total_s) > 1.0:
        warnings.append(
            f"分段总长 {total_s:g}s 与填写的总时长 {declared_total:g}s "
            f"对不上，生成按分段走，先确认切点")
    if not segments and declared_total > 0:
        total_s = declared_total

    # 后期设置纳入清单：BGM 不存在 / 烧字幕无台词 / post 非法都是 blocker
    if payload.get("post") is not None:
        blockers += longform_post.validate_post(
            payload.get("post"), post_rows, resolve_file=resolve_file)

    estimate = _estimate(len(segments), _num(payload.get("megapixels")),
                         payload.get("history_elapsed_s"))
    return {
        "ok": not blockers,
        "blockers": blockers,
        "warnings": warnings,
        "stats": {"segments": len(segments), "total_s": round(total_s, 3),
                  "max_segment_seconds": max_seg,
                  "master_seconds": master_s or None, **estimate},
        "rows": rows,
    }
