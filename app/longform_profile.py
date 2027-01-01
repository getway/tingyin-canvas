# -*- coding: utf-8 -*-
"""导演稿切换配方时同步执行模式；母带与参考音频不能沿用另一种角色。"""
from __future__ import annotations

import copy
from pathlib import Path

from .longform_errors import LongformError


def bind_audio_source(job: dict, source: Path) -> Path:
    """备料时记录实际母带身份；相同节点换版或文件变化后不复用旧驱动片段。"""
    source = Path(source)
    try:
        stat = source.stat()
    except OSError as exc:
        raise LongformError("驱动母带文件无法读取，请检查音频素材") from exc
    stamp = {"path": str(source.resolve()), "size": stat.st_size,
             "mtime_ns": stat.st_mtime_ns}
    audio = job.setdefault("audio", {})
    if audio.get("source_stamp") != stamp:
        for key in ("duration", "whole_file"):
            audio.pop(key, None)
        for seg in job.get("segments") or []:
            seg.pop("audio_file", None)
            seg.pop("local_wav", None)
    audio["source_stamp"] = stamp
    audio["local"] = str(source)
    return source


def _profile(job: dict, patch: dict, recipe_fn) -> dict | None:
    want = str(patch.get("recipe_id") or "").strip()
    if not want:
        return None
    spec = recipe_fn(want)
    if str(spec.get("id") or "") != want or not spec.get("first_workflow"):
        raise LongformError("所选长视频配方不存在，请重新选择生成模式")
    orchestration = str(spec.get("orchestration") or "segmented")
    if orchestration != str(job.get("orchestration") or "segmented"):
        raise LongformError("整曲与分段模式不能在原任务中切换，请新建长视频节点")
    mode = str(spec.get("audio_mode") or
               ("drive" if spec.get("audio_required", True) else "condition"))
    audio = patch.get("audio") if isinstance(patch.get("audio"), dict) else job.get("audio") or {}
    if mode == "drive" and not str(audio.get("url") or "").strip():
        raise LongformError("数字人对口型需要驱动母带，请先选择公共音频")
    first = str(patch.get("first_workflow") or spec["first_workflow"])
    conts = patch.get("continuation_workflows", spec.get("continuation_workflows") or [])
    return {"recipe_id": want, "audio_mode": mode, "orchestration": orchestration,
            "workflows": {"first": first, "continuations": list(conts)}}


def edit(job: dict, patch: dict, recipe_fn, apply_plan_fn) -> dict:
    """在锁定编辑的副本上同步配方，已成片保持原版，仅影响之后提交和合片。"""
    desired = _profile(job, patch, recipe_fn)
    changed = bool(desired and any(job.get(k) != v for k, v in desired.items()))
    old_mode = str(job.get("audio_mode") or "")
    incoming = patch.get("audio") if isinstance(patch.get("audio"), dict) else {}
    audio_changed = bool(incoming.get("url") and
                         incoming["url"] != (job.get("audio") or {}).get("url"))
    if changed:
        job.update(copy.deepcopy(desired))
    # 模式或母带变更后必须按本次音频重切，不能复用上一次的驱动片段。
    if audio_changed or (changed and old_mode != desired["audio_mode"]):
        audio = job.setdefault("audio", {})
        for key in ("local", "whole_file", "duration", "source_stamp"):
            audio.pop(key, None)
        for seg in job.get("segments") or []:
            seg.pop("audio_file", None)
            seg.pop("local_wav", None)
        job["audio_files"] = []
        job["video_files"] = []
    result = apply_plan_fn(job, patch)
    result["changed"] = result.get("changed", False) or changed or audio_changed
    return result
