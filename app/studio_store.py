# -*- coding: utf-8 -*-
"""创作台项目存储与阶段状态机（docs/STUDIO.md §2/§3）。

项目存 data/studio-projects.json（原子写、软删，守 R2）。阶段：
lock → script → asset → board → generate → qc。立项锁未确认是硬门：
后续阶段拒绝执行。上游重跑只把下游标 stale，不清空产物。
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import config

LOCK = threading.RLock()
STAGES = ("lock", "script", "asset", "board", "generate", "qc")
STAGE_LABELS = {"lock": "立项锁", "script": "剧本", "asset": "资产",
                "board": "分镜", "generate": "生成", "qc": "质检/合成"}
SOURCE_KINDS = ("idea", "novel", "script")
ASPECTS = ("16:9", "9:16", "21:9", "1:1", "4:3")
SEAMS = ("tail-frame", "hard-cut", "empty-shot", "transition")
MODELS = ("h3", "krea2", "qwen2.1", "moss", "seedance")
GENRE_PACKS = ("", "combat", "xuanhuan", "real")


class StudioError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def _path() -> Path:
    return config.DATA_DIR / "studio-projects.json"


def _load() -> dict[str, Any]:
    try:
        data = json.loads(_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save(data: dict[str, Any]) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def _now() -> int:
    return int(time.time() * 1000)


def _blank_stage() -> dict[str, Any]:
    return {"status": "empty", "content": "", "items": [], "error": "",
            "skill_id": "", "updated_at": 0}


def default_locks() -> dict[str, Any]:
    return {"source": "original", "genre": "", "aspect": "16:9", "style": "",
            "style_prompt": "", "model": "h3",  # hardcode-ok: 立项锁默认目标模型，用户可改
            "seam": "tail-frame",
            "duration_s": 60, "max_shots": 0, "genre_pack": "", "confirmed": False}


def create_project(title: str, source_kind: str, source_text: str) -> dict[str, Any]:
    kind = source_kind if source_kind in SOURCE_KINDS else "idea"
    project = {
        "id": uuid.uuid4().hex[:16],
        "title": (title or "未命名项目").strip()[:80] or "未命名项目",
        "source_kind": kind,
        "source_text": str(source_text or "")[:200_000],
        "canvas_id": "",
        "locks": default_locks(),
        "auto_mode": "step",
        "queue": {"concurrency": 1, "jobs": [], "notified": False},
        "stages": {name: _blank_stage() for name in STAGES},
        "created_at": _now(), "updated_at": _now(), "deleted_at": 0,
    }
    project["stages"]["lock"]["status"] = "draft"
    with LOCK:
        data = _load()
        data[project["id"]] = project
        _save(data)
    return project


def list_projects() -> list[dict[str, Any]]:
    rows = [p for p in _load().values()
            if isinstance(p, dict) and not p.get("deleted_at")]
    rows.sort(key=lambda p: -int(p.get("updated_at") or 0))
    return [{k: p.get(k) for k in
             ("id", "title", "source_kind", "canvas_id", "auto_mode",
              "created_at", "updated_at")}
            | {"locks_confirmed": bool((p.get("locks") or {}).get("confirmed")),
               "stage_status": {s: (p.get("stages") or {}).get(s, {}).get("status", "empty")
                                for s in STAGES}}
            for p in rows]


def get_project(project_id: str) -> dict[str, Any]:
    project = _load().get(str(project_id or ""))
    if not isinstance(project, dict) or project.get("deleted_at"):
        raise StudioError("没有这个创作台项目", 404)
    return project


def _mutate(project_id: str, fn) -> dict[str, Any]:
    with LOCK:
        data = _load()
        project = data.get(str(project_id or ""))
        if not isinstance(project, dict) or project.get("deleted_at"):
            raise StudioError("没有这个创作台项目", 404)
        fn(project)
        project["updated_at"] = _now()
        data[project["id"]] = project
        _save(data)
        return project


def delete_project(project_id: str) -> dict[str, Any]:
    return _mutate(project_id, lambda p: p.update(deleted_at=_now()))


def update_project(project_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        if "title" in patch:
            p["title"] = str(patch["title"] or "").strip()[:80] or p["title"]
        if "source_text" in patch:
            p["source_text"] = str(patch["source_text"] or "")[:200_000]
        if "source_kind" in patch and patch["source_kind"] in SOURCE_KINDS:
            p["source_kind"] = patch["source_kind"]
        if patch.get("auto_mode") in ("step", "auto"):
            p["auto_mode"] = patch["auto_mode"]
        if "canvas_id" in patch:
            p["canvas_id"] = str(patch["canvas_id"] or "")
    return _mutate(project_id, apply)


def missing_locks(project: dict[str, Any]) -> list[str]:
    """立项锁缺项清单（硬门判据只有这一处）。"""
    locks = project.get("locks") or {}
    missing = []
    if not str(locks.get("genre") or "").strip():
        missing.append("题材")
    if locks.get("aspect") not in ASPECTS:
        missing.append("画幅")
    if not str(locks.get("style") or "").strip():
        missing.append("风格锁")
    if locks.get("model") not in MODELS:
        missing.append("目标模型")
    if locks.get("seam") not in SEAMS:
        missing.append("段缝衔接")
    if not str(project.get("source_text") or "").strip():
        missing.append("素材原文（想法/小说/剧本）")
    return missing


def set_locks(project_id: str, patch: dict[str, Any],
              confirm: bool = False) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        locks = dict(p.get("locks") or default_locks())
        for key in ("source", "genre", "style", "style_prompt"):
            if key in patch:
                locks[key] = str(patch[key] or "").strip()[:500]
        # 锁字段非法值明确报错，不静默丢弃（genre-real 曾被吞掉无提示）
        for key, allowed, label in (("aspect", ASPECTS, "画幅"),
                                    ("model", MODELS, "目标模型"),
                                    ("seam", SEAMS, "段缝衔接"),
                                    ("genre_pack", GENRE_PACKS, "类型包")):
            if key in patch and patch[key] is not None:
                if patch[key] not in allowed:
                    raise StudioError(
                        f"{label}「{patch[key]}」不合法，可选："
                        + "、".join(a or "（无）" for a in allowed))
                locks[key] = patch[key]
        if "duration_s" in patch:
            try:
                locks["duration_s"] = max(5, min(3600, int(patch["duration_s"])))
            except (TypeError, ValueError):
                raise StudioError(f"目标时长「{patch['duration_s']}」不是数字")
        if "max_shots" in patch:
            try:
                locks["max_shots"] = max(0, min(500, int(patch["max_shots"])))
            except (TypeError, ValueError):
                raise StudioError(f"镜数上限「{patch['max_shots']}」不是数字")
        p["locks"] = locks
        if confirm:
            missing = missing_locks(p)
            if missing:
                raise StudioError("立项锁还没齐，缺：" + "、".join(missing))
            locks["confirmed"] = True
            p["stages"]["lock"]["status"] = "confirmed"
        elif locks.get("confirmed"):
            # 改锁等于重新开门：已确认状态撤销，下游标 stale 待复核
            locks["confirmed"] = False
            p["stages"]["lock"]["status"] = "draft"
            _mark_stale(p, "lock")
    return _mutate(project_id, apply)


def _mark_stale(project: dict[str, Any], after_stage: str) -> None:
    seen = False
    for name in STAGES:
        if seen:
            stage = project["stages"].get(name) or {}
            if stage.get("status") in ("done", "confirmed"):
                stage["status"] = "stale"
        if name == after_stage:
            seen = True


def stage_has_output(row: dict[str, Any]) -> bool:
    """阶段有没有真实产物（正文或条目）；状态虚报的判据只有这一处。"""
    return bool(str(row.get("content") or "").strip()) or bool(row.get("items"))


def set_stage(project_id: str, stage: str, patch: dict[str, Any],
              mark_stale: bool = True) -> dict[str, Any]:
    """手动编辑阶段产物（每步可单独修改）；改上游标下游 stale。

    空产物不许标完成：内容清空保存只能落 empty，下游门不放行（QA P1-4）。
    同步/回读这类只回填 node_id/产物 URL 的内部保存传 mark_stale=False，
    不把下游误标待复核，也不借机改阶段状态。
    """
    if stage not in STAGES:
        raise StudioError(f"没有这个阶段：{stage}", 404)

    def apply(p: dict[str, Any]) -> None:
        row = p["stages"].setdefault(stage, _blank_stage())
        if "content" in patch:
            row["content"] = str(patch["content"] or "")[:400_000]
        if isinstance(patch.get("items"), list):
            row["items"] = patch["items"][:500]
        if patch.get("status") in ("draft", "done", "empty", "stale"):
            row["status"] = patch["status"]
        elif row["status"] in ("empty", "failed", "stale"):
            row["status"] = "draft"
        if stage != "lock" and not stage_has_output(row) \
                and row["status"] in ("done", "draft"):
            row["status"] = "empty"
        row["error"] = ""
        row["updated_at"] = _now()
        if mark_stale:
            _mark_stale(p, stage)
    return _mutate(project_id, apply)


def stage_started(project_id: str, stage: str, skill_id: str) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        row = p["stages"].setdefault(stage, _blank_stage())
        row.update(status="running", error="", skill_id=skill_id,
                   updated_at=_now())
    return _mutate(project_id, apply)


def stage_finished(project_id: str, stage: str, content: str = "",
                   items: list | None = None, error: str = "") -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        row = p["stages"].setdefault(stage, _blank_stage())
        if error:
            row.update(status="failed", error=error[:1000], updated_at=_now())
            return
        row.update(status="done", error="", updated_at=_now())
        if content:
            row["content"] = content[:400_000]
        if items is not None:
            row["items"] = items[:500]
        _mark_stale(p, stage)
    return _mutate(project_id, apply)


def require_locks_confirmed(project: dict[str, Any]) -> None:
    """只查立项锁硬门（资产生图等真正前置只有锁+条目的入口用）。"""
    if not (project.get("locks") or {}).get("confirmed"):
        missing = missing_locks(project)
        raise StudioError("先确认立项锁再生成"
                          + ("，还缺：" + "、".join(missing) if missing else ""))


def require_runnable(project: dict[str, Any], stage: str) -> None:
    """阶段执行前置判据：锁未确认一律拦（生成前确认硬门）。"""
    if stage not in STAGES or stage == "lock":
        raise StudioError(f"这个阶段不能自动执行：{stage}")
    require_locks_confirmed(project)
    upstream = {"script": None, "asset": "script", "board": "script",
                "generate": "board", "qc": "board"}[stage]
    if upstream:
        row = (project.get("stages") or {}).get(upstream) or {}
        # 只认真实产物，不认状态字样：空内容标了 done 也不放行（QA P1-4）
        if not stage_has_output(row):
            raise StudioError(f"先完成「{STAGE_LABELS[upstream]}」阶段")


def mutate(project_id: str, fn) -> dict[str, Any]:
    """队列/回填等内部状态的统一写入口（仍走同一把锁与原子写）。"""
    return _mutate(project_id, fn)


def find_all_by_canvas(canvas_id: str) -> list[dict[str, Any]]:
    """画布 → 全部创作台项目（双项目同画布时返回入口要能逐个选）。

    按项目创建时间排序，顺序稳定；普通画布返回空列表。
    """
    cid = str(canvas_id or "").strip()
    if not cid:
        return []
    rows = [p for p in _load().values()
            if isinstance(p, dict) and not p.get("deleted_at")
            and str(p.get("canvas_id") or "") == cid]
    rows.sort(key=lambda p: (int(p.get("created_at") or 0), str(p.get("id"))))
    return [{"id": p["id"], "title": p.get("title") or ""} for p in rows]


def find_by_canvas(canvas_id: str) -> dict[str, Any] | None:
    """画布 → 第一个创作台项目（兼容旧调用；多项目用 find_all_by_canvas）。"""
    rows = find_all_by_canvas(canvas_id)
    return rows[0] if rows else None
