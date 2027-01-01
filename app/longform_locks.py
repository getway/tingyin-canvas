# -*- coding: utf-8 -*-
"""长视频分镜锁定（edit_locked）与修订号（edit_revision）的纯函数规则与任务级互斥。

统一判断锁冲突，避免每条路由或编排入口各自解释。
"""
from __future__ import annotations

import threading
from typing import Any

from .longform_errors import LongformError

_MUTEX_GUARD = threading.Lock()
_JOB_MUTEXES: dict[str, threading.RLock] = {}

_LOCKED_SEG_FIELDS = (
    "prompt", "dialogue", "audio_ref", "images",
    "ref_mode", "seed", "anchor", "seam_note", "video_file",
)
_GLOBAL_RENDER_FIELDS = (
    "continuity_enabled", "aspect_ratio", "megapixels", "workflows", "loras", "recipe_id", "audio_mode", "audio",
)


def job_mutex(job_id: str) -> threading.RLock:
    """按 job_id 返回可重入互斥锁，保护读取→校验→落盘全过程。"""
    key = str(job_id or "")
    with _MUTEX_GUARD:
        lock = _JOB_MUTEXES.get(key)
        if lock is None:
            lock = threading.RLock()
            _JOB_MUTEXES[key] = lock
        return lock


def is_locked(seg: Any) -> bool:
    return isinstance(seg, dict) and seg.get("edit_locked") is True


def seg_id_of(seg: Any) -> str:
    return str((seg or {}).get("segmentId") or "") if isinstance(seg, dict) else ""


def locked_ids(job: dict) -> list[str]:
    return [seg_id_of(s) for s in (job.get("segments") or [])
            if is_locked(s) and seg_id_of(s)]


def parse_lock_bool(raw: Any, default: bool = False) -> bool:
    """严格校验布尔值；缺失返回 default，非布尔值拒绝。"""
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    raise LongformError("edit_locked 必须是布尔值")


def revision_of(job: dict) -> int:
    try:
        return max(0, int(job.get("edit_revision") or 0))
    except (TypeError, ValueError):
        return 0


def bump_revision(job: dict) -> int:
    rev = revision_of(job) + 1
    job["edit_revision"] = rev
    return rev


def raise_locked(segment_ids: list[str], message: str = "") -> None:
    uniq: list[str] = []
    for sid in segment_ids:
        s = str(sid or "").strip()
        if s and s not in uniq:
            uniq.append(s)
    msg = message or ("包含锁定镜头：" + "、".join(uniq))
    exc = LongformError(msg)
    exc.error_code = "locked_segments"       # type: ignore[attr-defined]
    exc.locked_segments = uniq               # type: ignore[attr-defined]
    raise exc


def raise_revision_conflict(current_rev: int) -> None:
    exc = LongformError("导演稿已变化，请刷新")
    exc.error_code = "revision_conflict"     # type: ignore[attr-defined]
    exc.edit_revision = int(current_rev)     # type: ignore[attr-defined]
    raise exc


def check_expected_revision(job: dict, expected: Any) -> None:
    if expected is None:
        return
    if isinstance(expected, bool) or not isinstance(expected, int):
        raise LongformError("expected_revision 必须是整数")
    cur = revision_of(job)
    if expected != cur:
        raise_revision_conflict(cur)


def apply_lock_command(job: dict, segment_ids: Any, locked: Any,
                       expected_revision: Any = None) -> bool:
    """专用锁命令：校验并更新目标段 edit_locked，返回是否发生实际变更。"""
    if not isinstance(locked, bool):
        raise LongformError("locked 必须是布尔值")
    if not isinstance(segment_ids, list) or not segment_ids:
        raise LongformError("segment_ids 必须是非空数组")
    check_expected_revision(job, expected_revision)

    by_id = {seg_id_of(s): s for s in (job.get("segments") or []) if seg_id_of(s)}
    seen: set[str] = set()
    targets: list[dict] = []
    for raw in segment_ids:
        sid = str(raw or "").strip()
        if not sid:
            raise LongformError("segment_ids 含空 ID")
        if sid in seen:
            raise LongformError(f"segment_ids 含重复 ID：{sid}")
        if sid not in by_id:
            raise LongformError(f"未知的镜头 ID：{sid}")
        seen.add(sid)
        targets.append(by_id[sid])

    changed = False
    for seg in targets:
        if is_locked(seg) != locked:
            seg["edit_locked"] = locked
            changed = True
    if changed:
        bump_revision(job)
    return changed


def check_targets_unlocked(job: dict, target_ids: list[str],
                           action: str = "执行") -> None:
    by_id = {seg_id_of(s): s for s in (job.get("segments") or []) if seg_id_of(s)}
    hit = [sid for sid in target_ids if is_locked(by_id.get(sid))]
    if hit:
        raise_locked(hit, f"无法{action}：包含锁定镜头（{'、'.join(hit)}）")


def check_whole_unlocked(job: dict) -> None:
    if str(job.get("orchestration") or "") != "whole":
        return
    hit = locked_ids(job)
    if hit:
        raise_locked(hit, f"整曲模式不能拆段，存在锁定镜头（{'、'.join(hit)}），禁止整体重烧")


def _same_bounds(a: dict, b: dict) -> bool:
    for key in ("start", "end", "duration"):
        try:
            if abs(float(a.get(key) or 0.0) - float(b.get(key) or 0.0)) > 0.02:
                return False
        except (TypeError, ValueError):
            return False
    return True


def _seg_inherits_prompt(seg: dict) -> bool:
    return not str(seg.get("prompt") or "").strip()


def _seg_inherits_refs(seg: dict) -> bool:
    if str(seg.get("ref_mode") or "inherit") == "none":
        return False
    return seg.get("images") is None


def check_edit_against_locks(before_job: dict, after_job: dict) -> None:
    """比较改稿前后的副本：任何已锁段的边界、内容或有效公共输入被改变即拒绝。"""
    before_segs = before_job.get("segments") or []
    locked_before = [s for s in before_segs if is_locked(s)]
    if not locked_before:
        return

    after_by_id = {seg_id_of(s): s for s in (after_job.get("segments") or [])
                   if seg_id_of(s)}
    prompt_changed = str(before_job.get("prompt") or "") != str(after_job.get("prompt") or "")
    refs_changed = any(
        before_job.get(k) != after_job.get(k) for k in ("images", "videos", "audios")
    )
    global_changed = any(
        before_job.get(k) != after_job.get(k) for k in _GLOBAL_RENDER_FIELDS
    )

    affected: list[str] = []
    for old in locked_before:
        sid = seg_id_of(old)
        new = after_by_id.get(sid)
        if new is None:
            affected.append(sid)
            continue
        if not _same_bounds(old, new):
            affected.append(sid)
            continue
        if any(old.get(k) != new.get(k) for k in _LOCKED_SEG_FIELDS):
            affected.append(sid)
            continue
        if prompt_changed and _seg_inherits_prompt(old):
            affected.append(sid)
            continue
        if refs_changed and _seg_inherits_refs(old):
            affected.append(sid)
            continue
        if global_changed:
            affected.append(sid)
            continue

    if affected:
        raise_locked(affected, f"包含锁定镜头（{'、'.join(affected)}），禁止修改受保护镜头或其有效输入")


def gate_error_detail(exc: LongformError) -> dict | None:
    """将锁冲突 / 修订冲突 / 范围变化异常转换为 409 detail；非此类异常返回 None。"""
    code = getattr(exc, "error_code", None)
    if code == "revision_conflict":
        return {"code": "revision_conflict", "message": str(exc),
                "edit_revision": int(getattr(exc, "edit_revision", 0) or 0)}
    if code == "scope_changed":
        return {"code": "scope_changed", "message": str(exc),
                "scope_fingerprint": str(getattr(exc, "scope_fingerprint", "") or "")}
    locked_segs = getattr(exc, "locked_segments", None)
    if code == "locked_segments" or locked_segs:
        return {"code": "locked_segments", "message": str(exc),
                "segment_ids": list(locked_segs or [])}
    return None


def with_lock_flag(segments: Any) -> list:
    return [({**s, "edit_locked": is_locked(s)} if isinstance(s, dict) else s)
            for s in (segments or [])]


def default_unlocked_scope(job: dict, resolve_fn, merge_when_ready: bool,
                           empty_msg: str) -> tuple[dict, list[dict]]:
    """无显式 run_scope 但存在锁段时，计算跳过锁段的默认待生成范围。"""
    resolved = resolve_fn(job, {"mode": "pending", "merge_when_ready": merge_when_ready})
    if not resolved["targets"]:
        raise_locked(locked_ids(job), empty_msg)
    by_id = {seg_id_of(s): s for s in (job.get("segments") or [])}
    return resolved["scope"], [by_id[s] for s in resolved["targets"] if s in by_id]


def run_locked_edit(job: dict, patch: dict, *, post_only: bool,
                    apply_plan_fn, apply_post_fields_fn, norm_post_fn) -> tuple[dict, bool, Any]:
    """在副本上执行改稿并比对锁定镜头；通过后提交回 job，失败零写入。"""
    import copy

    check_expected_revision(job, patch.get("expected_revision"))
    post = norm_post_fn(patch["post"]) if "post" in patch else None
    draft = copy.deepcopy(job)
    if post_only:
        seg_changed = bool(apply_post_fields_fn(
            draft.get("segments") or [], patch.get("segment_overrides")))
        check_edit_against_locks(job, draft)
        if seg_changed:
            bump_revision(draft)
        job.clear()
        job.update(draft)
        return {"post_only": True, "changed": seg_changed}, seg_changed, post
    res = apply_plan_fn(draft, patch)
    seg_changed = bool(apply_post_fields_fn(
        draft.get("segments") or [], patch.get("segment_overrides")))
    check_edit_against_locks(job, draft)
    if post is not None:
        draft["post"] = post
    if res.get("changed") or seg_changed:
        bump_revision(draft)
    job.clear()
    job.update(draft)
    return res, seg_changed, post
