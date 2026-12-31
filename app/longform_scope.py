# -*- coding: utf-8 -*-
"""长视频分段执行范围（run_scope）的纯函数规则。

为什么单开一个模块：``longform.py`` 已有 1780 行编排主干，新加的「部分执行」
规则全是账目（选哪些稳定段、锚点依赖缺谁、是否允许自动合并），放这里能直接单测，
编排线程只在阶段钩子里查结果。

口径（与 AGENTS.md「长视频导演台」一致）：
  * 段身份是 ``segmentId``（父节点/任务里持久化），**不是**序号、镜号或起止秒；
  * 老调用不传 ``run_scope`` → 保持原整片行为（所有 pending 段都跑，齐了就合并）；
  * 传了 ``run_scope`` → 只跑 targets，未选段不上传、不提交、不清空、不标失败；
  * 锚点依赖缺前置时默认拒绝（列出缺失段），显式 ``include_dependencies=true``
    才自动补跑前置；绝不静默扩增范围；
  * 只有全部段都成片且 ``merge_when_ready=true`` 才自动合并；否则回 staged，
    旧整片结果保留（局部试片不写父节点整片 finalUrl）。
"""
from __future__ import annotations

from . import longform_locks
from .longform_errors import LongformError

MODES = ("selected", "pending", "all")


def _error(message: str, missing=None):
    exc = LongformError(message)
    if missing is not None:
        exc.missing_dependencies = list(missing)   # type: ignore[attr-defined]
    return exc


def seg_id(seg: dict) -> str:
    return str((seg or {}).get("segmentId") or "")


def normalize_scope(raw) -> dict | None:
    """payload 的 run_scope → 规整 dict；None/空 → None（旧整片行为）。"""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise _error("run_scope 必须是对象")
    mode = str(raw.get("mode") or "selected").strip()
    if mode not in MODES:
        raise _error(f"未知的 run_scope 模式：{mode}（只能是 {'/'.join(MODES)}）")
    ids: list[str] = []
    seen: set[str] = set()
    raw_ids = raw.get("segment_ids")
    if raw_ids is not None and not isinstance(raw_ids, (list, tuple)):
        raise _error("run_scope.segment_ids 必须是数组")
    for item in raw_ids or []:
        sid = str(item or "").strip()
        if not sid:
            raise _error("run_scope.segment_ids 含空 ID")
        if sid in seen:
            raise _error(f"run_scope.segment_ids 重复：{sid}")
        seen.add(sid)
        ids.append(sid)
    if mode == "selected" and not ids:
        raise _error("run_scope.mode=selected 需要至少一个 segment_id")
    out = {
        "mode": mode,
        "segment_ids": ids,
        "include_dependencies": bool(raw.get("include_dependencies")),
        "merge_when_ready": bool(raw.get("merge_when_ready")),
        "request_id": str(raw.get("request_id") or "").strip(),
    }
    # 门控确认标志随 scope 落账（清单 blocker / 质量警告的放行凭据）
    for name in ("confirm", "confirm_preflight", "confirm_quality"):
        value = raw.get(name)
        if value is True or (isinstance(value, str)
                             and value.strip().lower() in
                             ("true", "1", "yes", "on")):
            out[name] = True
    return out


def _anchor_chained(job: dict, seg: dict, index: int) -> bool:
    """该段是否按锚点协议依赖上一段（与 longform.segment_uses_anchor 同口径）。"""
    if index <= 0:
        return False
    if job.get("continuity_enabled", True) is False:
        return False
    if seg.get("anchor", True) is False:
        return False
    return bool((job.get("workflows") or {}).get("continuations"))


def _by_id(job: dict) -> dict[str, tuple[int, dict]]:
    out: dict[str, tuple[int, dict]] = {}
    for i, seg in enumerate(job.get("segments") or []):
        sid = seg_id(seg)
        if sid:
            out[sid] = (i, seg)
    return out


def _succeeded(seg: dict) -> bool:
    return str(seg.get("status")) == "succeeded" and bool(seg.get("video_file"))


def _resolve_anchor_deps(job: dict, by_id: dict[str, tuple[int, dict]],
                         targets: list[str], include_deps: bool) -> list[str]:
    """沿锚点链检查前置成片：缺片锁段直接阻断；未锁缺片按 include_deps 决定扩展或报错。"""
    target_set = set(targets)
    deps_missing: list[str] = []
    locked_deps: list[str] = []
    expanded: list[str] = []
    segs = job.get("segments") or []
    for sid in list(targets):
        cur = by_id[sid][0]
        while cur > 0:
            if not _anchor_chained(job, segs[cur], cur):
                break
            prev = segs[cur - 1]
            prev_id = seg_id(prev)
            if _succeeded(prev):
                break
            if longform_locks.is_locked(prev):
                if prev_id not in locked_deps:
                    locked_deps.append(prev_id)
                break
            if prev_id in target_set or prev_id in expanded:
                cur -= 1
                continue
            if include_deps:
                expanded.append(prev_id)
                target_set.add(prev_id)
                cur -= 1
                continue
            if prev_id not in deps_missing:
                deps_missing.append(prev_id)
            break
    if locked_deps:
        longform_locks.raise_locked(
            locked_deps,
            "必需前置段已锁定且缺少成片（" + "、".join(locked_deps) + "），无法自动重跑或改硬切",
        )
    if deps_missing and not include_deps:
        labels = [f"第 {by_id.get(s, (0, {}))[1].get('index', by_id.get(s, (0, {}))[0] + 1)} 段（{s}）"
                  for s in deps_missing]
        raise _error("锚点接续缺前置成片，先加入依赖段：" + "、".join(labels),
                     missing=deps_missing)
    return [seg_id(s) for s in segs if seg_id(s) in target_set] if expanded else targets


def resolve(job: dict, raw_scope) -> dict:
    """校验 run_scope 并解析出最终目标（按时间顺序的稳定 ID）。"""
    scope = normalize_scope(raw_scope)
    if scope is None:
        return {"scope": None, "targets": [], "requested": [],
                "missing_dependencies": [], "mode": ""}
    longform_locks.check_whole_unlocked(job)
    by_id = _by_id(job)
    if job.get("segments") and not by_id:
        raise _error("任务的分段缺少稳定 segmentId，无法按范围执行")
    requested = list(scope["segment_ids"])
    if scope["mode"] == "selected":
        missing = [sid for sid in requested if sid not in by_id]
        if missing:
            raise _error("run_scope 含未知段：" + "、".join(missing))
        chosen = set(requested)
        targets = [seg_id(seg) for _, seg in
                   sorted(((by_id[s][0], by_id[s][1]) for s in chosen),
                          key=lambda pair: pair[0])]
        longform_locks.check_targets_unlocked(job, targets, action="按范围执行")
    elif scope["mode"] == "pending":
        targets = [seg_id(seg) for seg in job.get("segments") or []
                   if not _succeeded(seg) and not longform_locks.is_locked(seg)]
    else:  # all
        targets = [seg_id(seg) for seg in job.get("segments") or []]
        longform_locks.check_targets_unlocked(job, targets, action="全部重跑")

    targets = _resolve_anchor_deps(job, by_id, targets, bool(scope["include_dependencies"]))
    scope = dict(scope)
    scope["requested_ids"] = requested
    scope["targets"] = targets
    return {"scope": scope, "targets": targets, "requested": requested,
            "missing_dependencies": [], "mode": scope["mode"]}


def active_targets(job: dict) -> list[str] | None:
    """编排线程用：任务保存了 run_scope → 只跑 targets；没有 → None（旧整片行为）。"""
    scope = job.get("run_scope")
    if not isinstance(scope, dict):
        return None
    targets = scope.get("targets")
    if not isinstance(targets, list):
        return None
    return [str(x) for x in targets if str(x or "").strip()]
