# -*- coding: utf-8 -*-
"""流水线确定性编排辅助：结构化批次解析、按槽参考绑定、开跑前静态预检。

为什么单独抽成纯模块
--------------------
AI 擅长导演设计、分镜与提示词，但最容易在「数参考槽位、切多条任务、
核对 H3 字段与禁词」上犯低级错。把这三件事做成确定性函数：

1. `extract_batch_items` 从上游文本步的 ```` ```tingyin-batch ```` 块拆出多条任务，
   让一条「资产拆解」或「视频编译」自然扇出为多条独立生成任务；
2. `slot_map_upstream` + `select_item_refs` 按 `P1/P2...` 槽位精确挂载上游产物，
   不再把全部上游图糊成一团；
3. `preflight` 在真正花算力排队之前跑一遍零成本静态体检（`h3_lint` + 槽位齐备性），
   有 FAIL 直接拦住并给出精确病灶码。
"""
from __future__ import annotations

import json
import re
from typing import Any

from . import h3_lint

MAX_BATCH = 24
SHOT_MODES = frozenset({"multi-shot", "one-take", "lipsync", "replica"})
_BATCH_FENCE_RE = re.compile(r"```(?:tingyin-batch|json)\s*\n([\s\S]*?)```", re.I)
_H3_HEAD_RE = re.compile(r"(?im)^\s*(?:subject_definitions|integrated_multimodal_description)\s*:")
_PIC_IDX_RE = re.compile(r"<\s*Picture\s+(\d+)\s*>", re.I)
_CUT_RE = re.compile(
    r"(?:\[\s*Shot\s+[2-9]\d*\s*\]|\b(?:camera|shot)\s+(?:cuts|transitions|switches|changes)\s+to\b|切镜|硬切)",
    re.I,
)


def _norm_slot(value: Any) -> str:
    text = str(value or "").strip().upper()
    return text if re.match(r"^[A-Z]\d{1,2}$", text) else ""


def _clean_item(raw: dict[str, Any], index: int) -> dict[str, Any] | None:
    prompt = str(raw.get("prompt") or "").strip()
    if not prompt:
        return None
    item: dict[str, Any] = {
        "id": str(raw.get("id") or f"item_{index + 1}").strip()[:40],
        "name": str(raw.get("name") or raw.get("id") or f"第 {index + 1} 项").strip()[:60],
        "slot": _norm_slot(raw.get("slot")),
        "shot_mode": "",
        "prompt": prompt,
        "aspect": str(raw.get("aspect") or raw.get("aspect_ratio") or "").strip()[:20],
        "ref_slots": [],
        "params": {},
    }
    mode = str(raw.get("shot_mode") or "").strip().lower()
    if mode in SHOT_MODES:
        item["shot_mode"] = mode
    dur = raw.get("duration") or raw.get("duration_seconds")
    if isinstance(dur, (int, float)) and dur > 0:
        item["duration"] = float(dur)
    slots = raw.get("ref_slots")
    if isinstance(slots, list):
        item["ref_slots"] = [s for s in (_norm_slot(x) for x in slots) if s][:12]
    extra = raw.get("params")
    if isinstance(extra, dict):
        item["params"] = {str(k)[:40]: v for k, v in list(extra.items())[:12]}
    return item


def extract_batch_items(text: str) -> list[dict[str, Any]]:
    """从上游文本提取最后一个合法的 `tingyin-batch`（或同类 JSON 数组）批次清单。"""
    raw_text = str(text or "")
    matches = list(_BATCH_FENCE_RE.finditer(raw_text))
    for match in reversed(matches):
        try:
            parsed = json.loads(match.group(1).strip())
        except ValueError:
            continue
        if isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
            parsed = parsed["items"]
        if not isinstance(parsed, list):
            continue
        items = [c for i, row in enumerate(parsed[:MAX_BATCH])
                 if isinstance(row, dict) and (c := _clean_item(row, i))]
        if items:
            return items
    return []


def slot_map_upstream(run: dict, step: dict, only: str = "") -> tuple[dict[str, list[str]], dict[str, str]]:
    """收集上游产物：返回 `(按媒体分桶的 URL 列表, 槽位号→URL 映射)`。"""
    buckets: dict[str, list[str]] = {}
    by_slot: dict[str, str] = {}
    want = "" if only in ("", "upstream", "*") else only
    for prev in run.get("steps") or []:
        if str(prev.get("id")) == str(step.get("id")):
            break
        if want and str(prev.get("id") or "") != want:
            continue
        arts = prev.get("artifacts")
        if not isinstance(arts, dict):
            continue
        for item in arts.get("items") or []:
            if not isinstance(item, dict):
                continue
            url = str(item.get("url") or "").strip()
            if not url:
                continue
            bucket = {"image": "images", "video": "videos", "audio": "audios"}.get(
                str(item.get("kind") or ""), "")
            if bucket:
                buckets.setdefault(bucket, []).append(url)
            slot = _norm_slot(item.get("slot"))
            if slot:
                by_slot[slot] = url
    return buckets, by_slot


def _slot_bucket(slot: str) -> str:
    prefix = slot[:1].upper()
    if prefix == "V":
        return "videos"
    if prefix == "A":
        return "audios"
    return "images"


def select_item_refs(base_refs: dict[str, list[str]], buckets: dict[str, list[str]],
                     by_slot: dict[str, str], item: dict[str, Any]) -> tuple[dict[str, list[str]], list[str]]:
    """为单条批次项解析参考素材；声明了 `ref_slots` 时按 P/V/A 前缀精确分桶挂载。"""
    refs = {k: list(v) for k, v in base_refs.items() if isinstance(v, list) and v}
    missing: list[str] = []
    wanted = item.get("ref_slots") or []
    wanted_buckets: set[str] = set()
    if wanted:
        grouped: dict[str, list[str]] = {}
        for slot in wanted:
            bucket = _slot_bucket(slot)
            wanted_buckets.add(bucket)
            url = by_slot.get(slot)
            if url:
                grouped.setdefault(bucket, []).append(url)
            else:
                missing.append(slot)
        for bucket, urls in grouped.items():
            if urls and not refs.get(bucket):
                refs[bucket] = urls
    for bucket, urls in buckets.items():
        if bucket in wanted_buckets:
            continue
        if not refs.get(bucket) and urls:
            refs[bucket] = list(urls)
    return refs, missing


def is_h3_prompt(prompt: str) -> bool:
    return bool(_H3_HEAD_RE.search(str(prompt or "")))


def _check_shot_mode(tag: str, mode: str, prompt: str, refs: dict[str, list[str]]) -> list[str]:
    fails: list[str] = []
    if mode == "one-take" and _CUT_RE.search(prompt):
        fails.append(f"[{tag}] 一镜到底模式禁止切镜（检测到 [Shot 2+] 或 cuts to / 切镜词）")
    elif mode == "lipsync":
        if not refs.get("audios"):
            fails.append(f"[{tag}] 数字人口型模式缺少参考音频（请先由上游 audio 步生成或挂载 A1 音轨）")
        if _CUT_RE.search(prompt):
            fails.append(f"[{tag}] 数字人口型模式禁止段内切镜")
    elif mode == "replica" and not refs.get("videos"):
        fails.append(f"[{tag}] 视频复刻/动作迁移模式缺少源视频（请挂载 V1 参考视频）")
    return fails


def _check_one_item(item: dict[str, Any], kind: str, refs: dict[str, list[str]],
                    missing_slots: list[str], default_params: dict[str, Any]) -> tuple[list[str], list[str]]:
    fails: list[str] = []
    warns: list[str] = []
    tag = str(item.get("name") or item.get("id") or "当前项")
    prompt = str(item.get("prompt") or "").strip()
    if not prompt:
        fails.append(f"[{tag}] 提示词为空")
        return fails, warns
    if missing_slots:
        fails.append(f"[{tag}] 缺少参考槽位：{'、'.join(missing_slots)}")
    if kind == "video":
        mode = str(item.get("shot_mode") or default_params.get("shot_mode") or "").strip().lower()
        if mode in SHOT_MODES:
            fails.extend(_check_shot_mode(tag, mode, prompt, refs))
        if is_h3_prompt(prompt):
            dur = item.get("duration") or default_params.get("duration") or default_params.get("duration_seconds")
            aspect = item.get("aspect") or default_params.get("aspect_ratio") or default_params.get("aspect") or None
            rep = h3_lint.lint_text(prompt, duration=float(dur) if dur else None, aspect=aspect)
            for row in rep.get("fails") or []:
                fails.append(f"[{tag}] {row.get('code')}: {row.get('msg')}")
            for row in rep.get("warns") or []:
                warns.append(f"[{tag}] {row.get('code')}: {row.get('msg')}")
            pic_nums = [int(n) for n in _PIC_IDX_RE.findall(prompt)]
            imgs = refs.get("images") or []
            if pic_nums and imgs and max(pic_nums) > len(imgs):
                fails.append(f"[{tag}] H36: 正文引用到 <Picture {max(pic_nums)}>，但实际只挂了 {len(imgs)} 张参考图")
    return fails, warns


def preflight(items: list[dict[str, Any]], kind: str, default_params: dict[str, Any],
              per_item_refs: list[tuple[dict[str, list[str]], list[str]]]) -> dict[str, Any]:
    """开跑前零成本静态预检：返回 `{ok, checked, fails, warns}`。"""
    all_fails: list[str] = []
    all_warns: list[str] = []
    for item, (refs, missing) in zip(items, per_item_refs):
        f, w = _check_one_item(item, kind, refs, missing, default_params)
        all_fails.extend(f)
        all_warns.extend(w)
    return {
        "ok": len(all_fails) == 0,
        "checked": len(items),
        "fails": all_fails,
        "warns": all_warns,
    }
