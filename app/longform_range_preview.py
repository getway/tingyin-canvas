# -*- coding: utf-8 -*-
"""T04/T05 长视频范围目标算法与无副作用预览（纯只读计算，不创建任务、不落盘）。"""
from __future__ import annotations

import copy
import hashlib
import json
from typing import Any

from . import longform_locks, longform_scope
from .longform_errors import LongformError

_ACTIVE_SEG = ("running", "queued")


def _seg_has_video(seg: dict) -> bool:
    return bool(str(seg.get("video_file") or seg.get("videoFile") or "").strip())


def _is_empty_video_seg(seg: dict) -> bool:
    if longform_locks.is_locked(seg):
        return False
    st = str(seg.get("status") or "pending")
    if st != "pending":
        return False
    return not _seg_has_video(seg)


def _is_empty_prompt_seg(seg: dict) -> bool:
    if longform_locks.is_locked(seg) or _seg_has_video(seg):
        return False
    if str(seg.get("status") or "") in _ACTIVE_SEG:
        return False
    if seg.get("_promptTouched") is True:
        return False
    return not str(seg.get("prompt") or "").strip()


def select_intent_ids(job: dict, intent: str, start_id: str = "") -> list[str]:
    """按 02 §4 选取目标稳定 ID（顺序与镜头时间一致）。"""
    segs = list(job.get("segments") or [])
    kind = str(intent or "").strip()
    if kind == "empty_prompt":
        return [longform_scope.seg_id(s) for s in segs if _is_empty_prompt_seg(s)]
    if kind == "empty_video":
        return [longform_scope.seg_id(s) for s in segs if _is_empty_video_seg(s)]
    if kind == "retry_failed":
        return [
            longform_scope.seg_id(s) for s in segs
            if not longform_locks.is_locked(s) and str(s.get("status") or "") == "failed"
        ]
    if kind == "gap_to_next":
        pos = next((i for i, s in enumerate(segs) if longform_scope.seg_id(s) == str(start_id)), -1)
        if pos < 0 or not _is_empty_video_seg(segs[pos]):
            return []
        out: list[str] = []
        for s in segs[pos:]:
            if not _is_empty_video_seg(s):
                break
            out.append(longform_scope.seg_id(s))
        return out
    return []


def _scope_fingerprint(job: dict, targets: list[str], merge_when_ready: bool) -> str:
    segs = {longform_scope.seg_id(s): s for s in (job.get("segments") or [])}
    payload = {
        "job_id": str(job.get("id") or ""),
        "edit_revision": longform_locks.revision_of(job),
        "targets": list(targets),
        "versions": [str((segs.get(t) or {}).get("video_file") or "") for t in targets],
        "continuity": job.get("continuity_enabled", True) is not False,
        "merge": bool(merge_when_ready),
        "aspect": str(job.get("aspect_ratio") or ""),
        "mp": float(job.get("megapixels") or 0.0),
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:20]


def _estimate_cost(pricing: Any, total_seconds: float, video_calls: int) -> dict:
    """服务商货币估算：无可靠单价/币种一律返回 unknown，绝不写成 0 元。"""
    if not isinstance(pricing, list) or not pricing:
        return {"status": "unknown", "display": "未知（未配置服务商单价）", "by_currency": {}}
    by_cur: dict[str, float] = {}
    for item in pricing:
        if not isinstance(item, dict):
            return {"status": "unknown", "display": "未知（报价信息不完整）", "by_currency": {}}
        cur = str(item.get("currency") or "").strip().upper()
        unit = str(item.get("unit") or "").strip()
        price = item.get("unit_price")
        if not cur or not isinstance(price, (int, float)) or price < 0:
            return {"status": "unknown", "display": "未知（缺少币种或单价）", "by_currency": {}}
        qty = total_seconds if unit == "second" else (video_calls if unit == "call" else None)
        if qty is None:
            return {"status": "unknown", "display": "未知（计价单位不支持）", "by_currency": {}}
        by_cur[cur] = round(by_cur.get(cur, 0.0) + float(price) * float(qty), 4)
    disp = " + ".join(f"{v:.2f} {k}" for k, v in sorted(by_cur.items()))
    return {"status": "estimated", "display": disp, "by_currency": by_cur}


def preview_scope(job: dict, raw_scope: dict, *, pricing: Any = None) -> dict:
    """纯只读范围预览：计算目标、完整依赖、跳过原因、会替换的成片、秒数、调用数与价格。"""
    snap = copy.deepcopy(job)
    segs = list(snap.get("segments") or [])
    by_id = {longform_scope.seg_id(s): s for s in segs if longform_scope.seg_id(s)}
    scope_in = dict(raw_scope or {})
    merge_when_ready = bool(scope_in.get("merge_when_ready"))
    requested = [str(x) for x in (scope_in.get("segment_ids") or []) if str(x or "").strip()]
    blockers: list[dict] = []
    missing_deps: list[str] = []
    dep_ids: list[str] = []
    targets: list[str] = []

    try:
        res = longform_scope.resolve(snap, scope_in)
        targets = list(res["targets"])
    except LongformError as exc:
        missing_deps = list(getattr(exc, "missing_dependencies", None) or [])
        locked = list(getattr(exc, "locked_segments", None) or [])
        code = getattr(exc, "error_code", "") or ("missing_dependencies" if missing_deps else "blocked")
        blockers.append({"code": code, "message": str(exc), "segment_ids": locked or missing_deps})

    # 即使 include_dependencies=false，也在副本模拟 true 列出完整递归依赖
    if missing_deps and not scope_in.get("include_dependencies"):
        try:
            probe = dict(scope_in, include_dependencies=True)
            res_full = longform_scope.resolve(snap, probe)
            req_set = set(requested)
            dep_ids = [s for s in res_full["targets"] if s not in req_set]
        except LongformError:
            dep_ids = list(missing_deps)
    elif targets and requested:
        req_set = set(requested)
        dep_ids = [s for s in targets if s not in req_set]

    target_set = set(targets)
    replace_existing = [s for s in targets if _seg_has_video(by_id.get(s) or {})]
    skipped = [
        {"segmentId": longform_scope.seg_id(s),
         "reason": "已锁定" if longform_locks.is_locked(s) else ("已有成片" if _seg_has_video(s) else str(s.get("status") or "未选中"))}
        for s in segs if longform_scope.seg_id(s) not in target_set
    ]
    total_sec = round(sum(float((by_id.get(s) or {}).get("duration") or 0.0) for s in targets), 3)
    calls = {"video": len(targets), "prompt": 0, "continuity": max(0, len(targets) - 1) if snap.get("ai_continuity") else 0}
    return {
        "can_run": bool(targets) and not blockers,
        "requested_ids": requested,
        "dependency_ids": dep_ids,
        "missing_dependencies": missing_deps,
        "targets": targets,
        "replace_existing": replace_existing,
        "skipped": skipped,
        "blockers": blockers,
        "total_seconds": total_sec,
        "merge_when_ready": merge_when_ready,
        "calls": calls,
        "cost": _estimate_cost(pricing, total_sec, calls["video"]),
        "edit_revision": longform_locks.revision_of(snap),
        "scope_fingerprint": _scope_fingerprint(snap, targets, merge_when_ready),
    }


def verify_fingerprint(job: dict, raw_scope: dict, expected_fp: str) -> None:
    if not expected_fp:
        return
    pv = preview_scope(job, raw_scope)
    if pv["scope_fingerprint"] != str(expected_fp):
        exc = LongformError("执行范围、版本或参数已变化，请重新预览确认")
        exc.error_code = "scope_changed"               # type: ignore[attr-defined]
        exc.scope_fingerprint = pv["scope_fingerprint"]  # type: ignore[attr-defined]
        raise exc


def preview_from_payload(payload: dict, load_job_fn) -> dict:
    """路由入口薄封装：支持已有 job_id 或未建任务内存 draft，绝不落盘。"""
    body = payload if isinstance(payload, dict) else {}
    job_id = str(body.get("job_id") or "").strip()
    if job_id:
        job = load_job_fn(job_id)
    elif isinstance(body.get("draft"), dict):
        job = copy.deepcopy(body["draft"])
    else:
        raise LongformError("range-preview 需要提供 job_id 或 draft")

    intent = str(body.get("intent") or "").strip()
    raw_scope = body.get("run_scope") if isinstance(body.get("run_scope"), dict) else None
    if intent and not raw_scope:
        ids = select_intent_ids(job, intent, str(body.get("start_id") or ""))
        if not ids:
            return {
                "can_run": False, "requested_ids": [], "dependency_ids": [],
                "missing_dependencies": [], "targets": [], "replace_existing": [],
                "skipped": [], "blockers": [{"code": "empty_scope", "message": "当前条件下没有可执行的镜头", "segment_ids": []}],
                "total_seconds": 0.0, "merge_when_ready": False,
                "calls": {"video": 0, "prompt": 0, "continuity": 0},
                "cost": _estimate_cost(body.get("pricing"), 0.0, 0),
                "edit_revision": longform_locks.revision_of(job),
                "scope_fingerprint": _scope_fingerprint(job, [], False),
            }
        raw_scope = {
            "mode": "selected",
            "segment_ids": ids,
            "include_dependencies": bool(body.get("include_dependencies")),
            "merge_when_ready": bool(body.get("merge_when_ready")),
        }
    return preview_scope(job, raw_scope or {"mode": "pending", "merge_when_ready": False}, pricing=body.get("pricing"))
