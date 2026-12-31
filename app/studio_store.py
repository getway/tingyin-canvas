# -*- coding: utf-8 -*-
"""创作台项目存储与阶段状态机（docs/STUDIO.md §2/§3/§9 集层）。

项目存 data/studio-projects.json（原子写、软删，守 R2）。阶段：
lock → script → asset → board → generate → qc。立项锁未确认是硬门：
后续阶段拒绝执行。上游重跑只把下游标 stale，不清空产物。

集层（多集长篇）：lock/asset 是项目级共享（全剧一套锁、一套资产），
script/board/generate/qc 下沉到每一集 ``project.episodes[]``，canonical
是集；``project.stages`` 的集阶段镜像当前集（与当前集 stages 同一对象，
旧 API/旧代码读写镜像即读写当前集），每次 mutate 后重新对齐镜像。
旧项目无 episodes 时自动迁移建第 1 集（幂等，get/list/mutate 入口都做）。
"""
from __future__ import annotations

import copy
import json
import os
import re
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
# 项目级共享阶段 vs 集级阶段（集层口径只有这一处）
PROJECT_STAGES = ("lock", "asset")
EPISODE_STAGES = ("script", "board", "generate", "qc")
SOURCE_KINDS = ("idea", "novel", "script")
ASPECTS = ("16:9", "9:16", "21:9", "1:1", "4:3")
QUALITIES = ("720p", "1080p", "2k")
SEAMS = ("tail-frame", "hard-cut", "empty-shot", "transition")
MODELS = ("h3", "seedance", "jimeng", "doubao", "krea2", "qwen2.1", "moss")
IMAGE_MODELS = ("qwen2.1", "krea2", "moss")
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
            "style_prompt": "", "model": "h3",  # hardcode-ok: 立项锁默认目标视频模型，用户可改
            "image_model": "qwen2.1",  # hardcode-ok: 生图与视频模型分开，默认本地出图
            "seam": "tail-frame", "shot_duration_s": 6, "quality": "1080p",
            "duration_s": 60, "max_shots": 0, "genre_pack": "", "confirmed": False}


# ---------------------------------------------------------------- 集层基础

def _locks_duration(project: dict[str, Any]) -> int:
    try:
        return max(1, int((project.get("locks") or {}).get("duration_s") or 60))
    except (TypeError, ValueError):
        return 60


def _new_episode(no: int, title: str = "", source_text: str = "",
                 duration_target_s: int | None = None,
                 stages: dict[str, Any] | None = None) -> dict[str, Any]:
    now = _now()
    ep = {
        "id": uuid.uuid4().hex[:16],
        "no": int(no),
        "title": str(title or "").strip()[:120] or f"第{int(no)}集",
        "source_text": str(source_text or "")[:200_000],
        "duration_target_s": int(duration_target_s) if duration_target_s else 60,
        "status": "empty",
        "created_at": now, "updated_at": now,
        "stages": stages or {name: _blank_stage() for name in EPISODE_STAGES},
    }
    ep["status"] = episode_progress(ep)["status"]
    return ep


def episode_progress(ep: dict[str, Any]) -> dict[str, Any]:
    """由集 stages 派生集状态与进度（纯计算，不写盘）。

    generate 阶段行常为空（生成走队列），故按分镜产物折算：全镜有产物
    算 done、部分有算 draft。progress 为 0..100 整数。
    """
    stages = ep.get("stages") or {}
    board_items = ((stages.get("board") or {}).get("items")) or []
    effective: dict[str, str] = {}
    for name in EPISODE_STAGES:
        row = stages.get(name) or {}
        status = str(row.get("status") or "empty")
        if name == "generate" and status == "empty" and board_items:
            done = sum(1 for i in board_items if i.get("output_url"))
            if done == len(board_items):
                status = "done"
            elif done:
                status = "draft"
        effective[name] = status
    score = 0.0
    for status in effective.values():
        if status in ("done", "confirmed"):
            score += 1.0
        elif status in ("draft", "stale", "running"):
            score += 0.5
    progress = int(round(score * 100 / len(EPISODE_STAGES)))
    statuses = set(effective.values())
    if statuses <= {"done", "confirmed"}:
        status = "done"
    elif "running" in statuses:
        status = "running"
    elif "failed" in statuses:
        status = "failed"
    elif "stale" in statuses:
        status = "stale"
    elif statuses & {"draft", "done", "confirmed"}:
        status = "draft"
    else:
        status = "empty"
    return {"status": status, "progress": progress,
            "stage_status": effective}


def _active_episode(project: dict[str, Any]) -> dict[str, Any] | None:
    eps = [e for e in project.get("episodes") or [] if isinstance(e, dict)]
    if not eps:
        return None
    active_id = str(project.get("active_episode_id") or "")
    return next((e for e in eps if str(e.get("id")) == active_id), eps[0])


def _sync_mirror(project: dict[str, Any]) -> None:
    """project.stages 集阶段镜像当前集（同一对象引用，旧代码读写即当前集）。

    lock/asset 保持项目级；集 status 按派生值回写（不 bump updated_at）。
    """
    stages = project.setdefault("stages", {})
    for name in PROJECT_STAGES:
        if not isinstance(stages.get(name), dict):
            stages[name] = _blank_stage()
    for ep in project.get("episodes") or []:
        if isinstance(ep, dict):
            ep["status"] = episode_progress(ep)["status"]
    active = _active_episode(project)
    if active is None:
        for name in EPISODE_STAGES:
            if not isinstance(stages.get(name), dict):
                stages[name] = _blank_stage()
        return
    project["active_episode_id"] = str(active.get("id") or "")
    ep_stages = active.setdefault("stages", {})
    for name in EPISODE_STAGES:
        if not isinstance(ep_stages.get(name), dict):
            ep_stages[name] = _blank_stage()
        stages[name] = ep_stages[name]


def ensure_episodes(project: dict[str, Any]) -> bool:
    """旧项目迁移 + 集层规范化（幂等，就地改 project）。

    无 episodes 时建第 1 集：script/board/generate/qc 从旧 project.stages
    深拷贝，source_text=项目原文，duration_target_s=locks.duration_s。
    queue jobs 缺 episode_id 时补第 1 集（资产 job 共享，episode_id=""）。
    返回是否发生了需要落盘的变更（镜像引用对齐不算变更）。
    """
    changed = False
    stages = project.get("stages")
    if not isinstance(stages, dict):
        stages = project["stages"] = {}
        changed = True
    eps = project.get("episodes")
    if not isinstance(eps, list) or not [e for e in eps if isinstance(e, dict)]:
        copied = {}
        for name in EPISODE_STAGES:
            row = stages.get(name)
            copied[name] = copy.deepcopy(row) if isinstance(row, dict) \
                else _blank_stage()
        ep = _new_episode(1, source_text=str(project.get("source_text") or ""),
                          duration_target_s=_locks_duration(project),
                          stages=copied)
        # 迁移集的创建/更新时间跟项目走，不假装刚新建
        ep["created_at"] = int(project.get("created_at") or ep["created_at"])
        ep["updated_at"] = int(project.get("updated_at") or ep["updated_at"])
        project["episodes"] = [ep]
        project["active_episode_id"] = ep["id"]
        changed = True
        eps = project["episodes"]
    # 规范化每一集（缺字段补齐；已有值不动，幂等）
    clean: list[dict[str, Any]] = []
    for idx, ep in enumerate(eps):
        if not isinstance(ep, dict):
            changed = True
            continue
        if not str(ep.get("id") or ""):
            ep["id"] = uuid.uuid4().hex[:16]
            changed = True
        try:
            no = int(ep.get("no"))
            if no < 1:
                raise ValueError
        except (TypeError, ValueError):
            no = idx + 1
            ep["no"] = no
            changed = True
        if not str(ep.get("title") or "").strip():
            ep["title"] = f"第{no}集"
            changed = True
        if not isinstance(ep.get("source_text"), str):
            ep["source_text"] = str(ep.get("source_text") or "")
            changed = True
        try:
            dur = int(ep.get("duration_target_s"))
            if dur < 1:
                raise ValueError
        except (TypeError, ValueError):
            ep["duration_target_s"] = _locks_duration(project)
            changed = True
        if not isinstance(ep.get("stages"), dict):
            ep["stages"] = {}
            changed = True
        for name in EPISODE_STAGES:
            if not isinstance(ep["stages"].get(name), dict):
                ep["stages"][name] = _blank_stage()
                changed = True
        for key in ("created_at", "updated_at"):
            if not isinstance(ep.get(key), int):
                try:
                    ep[key] = int(ep.get(key) or 0) or _now()
                except (TypeError, ValueError):
                    ep[key] = _now()
                changed = True
        clean.append(ep)
    if clean is not eps and len(clean) != len(eps):
        project["episodes"] = clean
        changed = True
    eps = project["episodes"]
    ep_ids = {str(e.get("id")) for e in eps}
    if str(project.get("active_episode_id") or "") not in ep_ids:
        project["active_episode_id"] = str(eps[0]["id"])
        changed = True
    # queue jobs 归属：资产共享（""），分镜缺失/指向已删集时补第 1 集
    queue = project.get("queue")
    if isinstance(queue, dict) and isinstance(queue.get("jobs"), list):
        for job in queue["jobs"]:
            if not isinstance(job, dict):
                continue
            if job.get("kind") == "asset":
                if job.get("episode_id") != "":
                    job["episode_id"] = ""
                    changed = True
            elif str(job.get("episode_id") or "") not in ep_ids:
                job["episode_id"] = str(eps[0]["id"])
                changed = True
    _sync_mirror(project)
    return changed


def get_episode(project: dict[str, Any],
                episode_id: str | None = None) -> dict[str, Any]:
    """取集：缺省当前集；指定 id 不存在抛 StudioError 404。"""
    ensure_episodes(project)
    if not episode_id:
        active = _active_episode(project)
        assert active is not None  # ensure 后至少一集
        return active
    ep = next((e for e in project["episodes"]
               if str(e.get("id")) == str(episode_id)), None)
    if ep is None:
        raise StudioError("没有这一集", 404)
    return ep


def stage_row(project: dict[str, Any], stage: str,
              episode_id: str | None = None) -> dict[str, Any]:
    """可写阶段行引用：lock/asset 走项目 stages，集阶段走集 stages。"""
    if stage not in STAGES:
        raise StudioError(f"没有这个阶段：{stage}", 404)
    ensure_episodes(project)
    if stage in PROJECT_STAGES:
        return project["stages"].setdefault(stage, _blank_stage())
    ep = get_episode(project, episode_id)
    return ep["stages"].setdefault(stage, _blank_stage())


def _episode_public(ep: dict[str, Any]) -> dict[str, Any]:
    """集的 API 形态：原字段 + 派生 progress（status 以派生为准）。"""
    derived = episode_progress(ep)
    return {**ep, "status": derived["status"], "progress": derived["progress"]}


def episodes_public(project: dict[str, Any]) -> list[dict[str, Any]]:
    ensure_episodes(project)
    return [_episode_public(e) for e in project["episodes"]]


# ---------------------------------------------------------------- 项目 CRUD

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
        "preview_grid": [],
        "queue": {"concurrency": 1, "jobs": [], "notified": False},
        "stages": {name: _blank_stage() for name in STAGES},
        "episodes": [],
        "active_episode_id": "",
        "created_at": _now(), "updated_at": _now(), "deleted_at": 0,
    }
    project["stages"]["lock"]["status"] = "draft"
    ensure_episodes(project)  # 建第 1 集并对齐镜像
    with LOCK:
        data = _load()
        data[project["id"]] = project
        _save(data)
    return project


def list_projects() -> list[dict[str, Any]]:
    with LOCK:
        data = _load()
        rows = [p for p in data.values()
                if isinstance(p, dict) and not p.get("deleted_at")]
        dirty = False
        for p in rows:
            dirty = ensure_episodes(p) or dirty
        if dirty:
            _save(data)
    rows.sort(key=lambda p: -int(p.get("updated_at") or 0))
    out = []
    for p in rows:
        active = _active_episode(p) or {}
        out.append(
            {k: p.get(k) for k in
             ("id", "title", "source_kind", "canvas_id", "auto_mode",
              "created_at", "updated_at")}
            | {"locks_confirmed": bool((p.get("locks") or {}).get("confirmed")),
               "stage_status": {s: (p.get("stages") or {}).get(s, {}).get("status", "empty")
                                for s in STAGES},
               "episode_count": len(p.get("episodes") or []),
               "active_episode_id": str(p.get("active_episode_id") or ""),
               "active_episode_no": int(active.get("no") or 1),
               "current_episode_no": int(active.get("no") or 1)})
    return out


def get_project(project_id: str) -> dict[str, Any]:
    with LOCK:
        data = _load()
        project = data.get(str(project_id or ""))
        if not isinstance(project, dict) or project.get("deleted_at"):
            raise StudioError("没有这个创作台项目", 404)
        if ensure_episodes(project):
            _save(data)  # 迁移落盘，保证集 id 稳定
        return project


def _mutate(project_id: str, fn) -> dict[str, Any]:
    with LOCK:
        data = _load()
        project = data.get(str(project_id or ""))
        if not isinstance(project, dict) or project.get("deleted_at"):
            raise StudioError("没有这个创作台项目", 404)
        ensure_episodes(project)
        fn(project)
        ensure_episodes(project)  # 对齐镜像/集状态/queue 归属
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
            # 只有一集时整本原文即该集原文，同步过去免得剧本阶段读旧稿；
            # 多集时整本原文与各集原文分开维护，不互相覆盖。
            if len(p.get("episodes") or []) == 1:
                ep = p["episodes"][0]
                ep["source_text"] = p["source_text"]
                ep["updated_at"] = _now()
        if "source_kind" in patch and patch["source_kind"] in SOURCE_KINDS:
            p["source_kind"] = patch["source_kind"]
        if patch.get("auto_mode") in ("step", "auto"):
            p["auto_mode"] = patch["auto_mode"]
        if "canvas_id" in patch:
            p["canvas_id"] = str(patch["canvas_id"] or "")
    return _mutate(project_id, apply)


# ---------------------------------------------------------------- 集 CRUD

def _renumber(project: dict[str, Any]) -> None:
    for idx, ep in enumerate(project.get("episodes") or []):
        ep["no"] = idx + 1


def _parse_duration(value: Any, label: str = "单集目标时长") -> int:
    try:
        return max(1, min(36_000, int(value)))
    except (TypeError, ValueError):
        raise StudioError(f"{label}「{value}」不是数字")


def create_episode(project_id: str, title: str = "", source_text: str = "",
                   duration_target_s: int | None = None) -> dict[str, Any]:
    """追加一集（不自动切换当前集，切换走 activate_episode）。"""
    def apply(p: dict[str, Any]) -> None:
        dur = (_parse_duration(duration_target_s)
               if duration_target_s is not None else _locks_duration(p))
        ep = _new_episode(len(p["episodes"]) + 1, title=title,
                          source_text=source_text, duration_target_s=dur)
        p["episodes"].append(ep)
        _renumber(p)
    return _mutate(project_id, apply)


def update_episode(project_id: str, episode_id: str,
                   patch: dict[str, Any]) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        ep = get_episode(p, episode_id)
        if "title" in patch:
            ep["title"] = str(patch["title"] or "").strip()[:120] or ep["title"]
        if "source_text" in patch:
            ep["source_text"] = str(patch["source_text"] or "")[:200_000]
            if len(p["episodes"]) == 1:
                p["source_text"] = ep["source_text"]
        if "duration_target_s" in patch and patch["duration_target_s"] is not None:
            ep["duration_target_s"] = _parse_duration(patch["duration_target_s"])
        ep["updated_at"] = _now()
    return _mutate(project_id, apply)


def delete_episode(project_id: str, episode_id: str,
                   confirm: bool = False) -> dict[str, Any]:
    """删集：必须显式 confirm；最后一集拒绝；该集 queue jobs 一并移除。"""
    if confirm is not True and str(confirm).lower() not in ("true", "1", "yes"):
        raise StudioError("删除集需要确认（confirm=true），该集剧本/分镜/队列任务会一并删除")
    def apply(p: dict[str, Any]) -> None:
        ep = get_episode(p, episode_id)
        if len(p["episodes"]) <= 1:
            raise StudioError("只剩最后一集，不能删除")
        p["episodes"] = [e for e in p["episodes"] if e is not ep]
        queue = p.get("queue") or {}
        if isinstance(queue.get("jobs"), list):
            queue["jobs"] = [j for j in queue["jobs"]
                             if not (isinstance(j, dict)
                                     and str(j.get("episode_id") or "")
                                     == str(episode_id))]
        if str(p.get("active_episode_id") or "") == str(episode_id):
            p["active_episode_id"] = str(p["episodes"][0]["id"])
        _renumber(p)
    return _mutate(project_id, apply)


def reorder_episodes(project_id: str, order_ids: list[str]) -> dict[str, Any]:
    """按 order_ids 重排集序并重编 no 1..n；集合不一致明确报错。"""
    def apply(p: dict[str, Any]) -> None:
        ids = [str(i) for i in (order_ids or [])]
        current = [str(e["id"]) for e in p["episodes"]]
        if len(ids) != len(current) or set(ids) != set(current):
            raise StudioError("重排的集 id 集合与现有集不一致，请刷新后重试")
        by_id = {str(e["id"]): e for e in p["episodes"]}
        p["episodes"] = [by_id[i] for i in ids]
        _renumber(p)
        for ep in p["episodes"]:
            ep["updated_at"] = _now()
    return _mutate(project_id, apply)


def activate_episode(project_id: str, episode_id: str) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        ep = get_episode(p, episode_id)
        p["active_episode_id"] = str(ep["id"])
    return _mutate(project_id, apply)


# ---------------------------------------------------------------- 原文切分

_MARKER_RE = re.compile(
    r"^(?:#{1,6}\s*)?(第\s*[0-9一二三四五六七八九十百千零]+\s*[集回章]"
    r"|EP\.?\s*\d+|Episode\s+\d+)\b.*$", re.IGNORECASE)


def _split_by_marker(text: str, marker: str) -> list[tuple[str, str]]:
    """按行首标记切：返回 [(集题, 正文)]；标记行作集题不进正文。"""
    marker = str(marker or "").strip()
    chunks: list[tuple[str, list[str]]] = []
    preamble: list[str] = []
    for line in str(text or "").splitlines():
        stripped = line.strip()
        is_marker = (stripped.startswith(marker) if marker
                     else bool(_MARKER_RE.match(stripped)))
        if is_marker and stripped:
            title = stripped.lstrip("#").strip()[:120]
            # 集题去掉「第X集」前缀（集号另有 no 字段，前端拼「第N集 标题」不重复）
            m = re.match(r"^(?:第\s*[0-9一二三四五六七八九十百千零]+\s*[集回章]"
                         r"|EP\.?\s*\d+|Episode\s+\d+)[\s:：·、-]*",
                         title, re.IGNORECASE)
            if m and title[m.end():].strip():
                title = title[m.end():].strip()
            chunks.append((title, []))
        elif chunks:
            chunks[-1][1].append(line)
        else:
            preamble.append(line)
    if len(chunks) < 2:
        hint = f"标记「{marker}」" if marker else "「第X集/EP X/Episode X」标记行"
        raise StudioError(f"按{hint}切不出多集：至少需要 2 处行首标记，"
                          "请检查整本原文或换切分方式")
    out = []
    head = "\n".join(preamble).strip()
    for idx, (title, lines) in enumerate(chunks):
        body = "\n".join(lines).strip()
        if idx == 0 and head:
            body = (head + "\n\n" + body).strip()  # 前言不丢，并入第一集
        out.append((title, body))
    return out


def _split_by_paragraph(text: str,
                        paragraphs_per_episode: int) -> list[tuple[str, str]]:
    paras = [p.strip() for p in re.split(r"\n\s*\n", str(text or ""))
             if p.strip()]
    if not paras:
        raise StudioError("整本原文为空，切不出集")
    per = max(1, int(paragraphs_per_episode or 20))
    groups = [paras[i:i + per] for i in range(0, len(paras), per)]
    if len(groups) < 2:
        raise StudioError(f"按每集 {per} 段切不出多集：原文只有 {len(paras)} 段，"
                          "调小每集段数或换切分方式")
    return [("", "\n\n".join(g)) for g in groups]


def split_source(project_id: str, mode: str = "marker", marker: str = "",
                 append: bool = True,
                 paragraphs_per_episode: int = 20) -> dict[str, Any]:
    """整本原文规则切分到集。

    append=True 追加新集（不动现有集/当前集）；append=False 仅当只有
    一集且该集无剧本/分镜产物时替换为切分结果，否则报错防丢数据。
    """
    if mode not in ("marker", "paragraph"):
        raise StudioError(f"没有这个切分方式：{mode}（可选 marker/paragraph）")
    try:
        per = int(paragraphs_per_episode or 20)
    except (TypeError, ValueError):
        raise StudioError(f"每集段数「{paragraphs_per_episode}」不是数字")
    if per < 1:
        raise StudioError("每集段数至少 1")

    def apply(p: dict[str, Any]) -> None:
        text = str(p.get("source_text") or "")
        if not text.strip():
            raise StudioError("整本原文为空，先填原文再切分")
        parts = (_split_by_marker(text, marker) if mode == "marker"
                 else _split_by_paragraph(text, per))
        dur = _locks_duration(p)
        if append:
            start = len(p["episodes"])
            for idx, (title, body) in enumerate(parts):
                p["episodes"].append(_new_episode(
                    start + idx + 1, title=title, source_text=body,
                    duration_target_s=dur))
            _renumber(p)
            return
        eps = p["episodes"]
        if len(eps) != 1:
            raise StudioError("已有多集，不能用切分结果整体替换（会丢数据）；"
                              "请用追加切分，或逐集删除后再切")
        only = eps[0]
        if stage_has_output(only["stages"].get("script") or {}) or \
                stage_has_output(only["stages"].get("board") or {}):
            raise StudioError("当前集已有剧本/分镜产物，整体替换切分会丢数据；"
                              "请用追加切分，或先清空产物")
        old_id = str(only["id"])
        p["episodes"] = [_new_episode(idx + 1, title=title, source_text=body,
                                      duration_target_s=dur)
                         for idx, (title, body) in enumerate(parts)]
        p["active_episode_id"] = str(p["episodes"][0]["id"])
        queue = p.get("queue") or {}
        for job in queue.get("jobs") or []:
            if isinstance(job, dict) and str(job.get("episode_id") or "") == old_id:
                job["episode_id"] = str(p["episodes"][0]["id"])
    return _mutate(project_id, apply)


# ---------------------------------------------------------------- 锁与阶段

def missing_locks(project: dict[str, Any]) -> list[str]:
    """立项锁缺项清单（硬门判据只有这一处）。"""
    ensure_episodes(project)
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
    has_source = bool(str(project.get("source_text") or "").strip()) or any(
        str(e.get("source_text") or "").strip()
        for e in project.get("episodes") or [])
    if not has_source:
        missing.append("素材原文（想法/小说/剧本）")
    return missing


def set_locks(project_id: str, patch: dict[str, Any],
              confirm: bool = False) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        locks = dict(p.get("locks") or default_locks())
        old_duration = locks.get("duration_s")
        for key in ("source", "genre", "style", "style_prompt"):
            if key in patch:
                locks[key] = str(patch[key] or "").strip()[:500]
        # 锁字段非法值明确报错，不静默丢弃（genre-real 曾被吞掉无提示）
        for key, allowed, label in (("aspect", ASPECTS, "画幅"),
                                    ("quality", QUALITIES, "画质"),
                                    ("model", MODELS, "目标模型"),
                                    ("image_model", IMAGE_MODELS, "生图模型"),
                                    ("seam", SEAMS, "段缝衔接"),
                                    ("genre_pack", GENRE_PACKS, "类型包")):
            if key in patch and patch[key] is not None:
                if patch[key] not in allowed:
                    raise StudioError(
                        f"{label}「{patch[key]}」不合法，可选："
                        + "、".join(a or "（无）" for a in allowed))
                locks[key] = patch[key]
        if "shot_duration_s" in patch and patch["shot_duration_s"] is not None:
            try:
                locks["shot_duration_s"] = max(2, min(30, int(patch["shot_duration_s"])))
            except (TypeError, ValueError):
                raise StudioError(f"单镜时长「{patch['shot_duration_s']}」不是数字")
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
        if locks.get("duration_s") != old_duration:
            # 仍继承旧锁时长的集跟随新锁；单独改过单集时长的集不动
            for ep in p.get("episodes") or []:
                if ep.get("duration_target_s") == old_duration:
                    ep["duration_target_s"] = locks["duration_s"]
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


def _mark_stale(project: dict[str, Any], after_stage: str,
                episode_id: str | None = None) -> None:
    """上游重跑标下游 stale（不清空产物），按集隔离。

    lock 影响全剧；asset 共享影响各集 board 起；script/board/generate
    只影响本集下游（script 另标共享 asset 待复核，资产由剧本提取）。
    """
    ensure_episodes(project)
    targets: list[dict[str, Any]] = []
    eps = project["episodes"]
    if after_stage == "lock":
        targets.append(stage_row(project, "asset"))
        targets += [ep["stages"][name] for ep in eps for name in EPISODE_STAGES]
    elif after_stage == "script":
        targets.append(stage_row(project, "asset"))
        ep = get_episode(project, episode_id)
        targets += [ep["stages"][n] for n in ("board", "generate", "qc")]
    elif after_stage == "asset":
        targets += [ep["stages"][n] for ep in eps
                    for n in ("board", "generate", "qc")]
    elif after_stage == "board":
        ep = get_episode(project, episode_id)
        targets += [ep["stages"][n] for n in ("generate", "qc")]
    elif after_stage == "generate":
        ep = get_episode(project, episode_id)
        targets.append(ep["stages"]["qc"])
    for row in targets:
        if row.get("status") in ("done", "confirmed"):
            row["status"] = "stale"


def stage_has_output(row: dict[str, Any]) -> bool:
    """阶段有没有真实产物（正文或条目）；状态虚报的判据只有这一处。"""
    return bool(str(row.get("content") or "").strip()) or bool(row.get("items"))


def set_stage(project_id: str, stage: str, patch: dict[str, Any],
              mark_stale: bool = True,
              episode_id: str | None = None) -> dict[str, Any]:
    """手动编辑阶段产物（每步可单独修改）；改上游标下游 stale。

    空产物不许标完成：内容清空保存只能落 empty，下游门不放行（QA P1-4）。
    同步/回读这类只回填 node_id/产物 URL 的内部保存传 mark_stale=False，
    不把下游误标待复核，也不借机改阶段状态。
    集阶段缺省写当前集，episode_id 指定写哪一集；lock/asset 项目级。
    """
    if stage not in STAGES:
        raise StudioError(f"没有这个阶段：{stage}", 404)
    if episode_id is None and isinstance(patch, dict):
        episode_id = patch.get("episode_id") or None

    def apply(p: dict[str, Any]) -> None:
        row = stage_row(p, stage, episode_id)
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
        if stage in EPISODE_STAGES:
            get_episode(p, episode_id)["updated_at"] = _now()
        if mark_stale:
            _mark_stale(p, stage, episode_id)
    return _mutate(project_id, apply)


def stage_started(project_id: str, stage: str, skill_id: str,
                  episode_id: str | None = None) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        row = stage_row(p, stage, episode_id)
        row.update(status="running", error="", skill_id=skill_id,
                   updated_at=_now())
        if stage in EPISODE_STAGES:
            get_episode(p, episode_id)["updated_at"] = _now()
    return _mutate(project_id, apply)


def stage_finished(project_id: str, stage: str, content: str = "",
                   items: list | None = None, error: str = "",
                   episode_id: str | None = None) -> dict[str, Any]:
    def apply(p: dict[str, Any]) -> None:
        row = stage_row(p, stage, episode_id)
        if stage in EPISODE_STAGES:
            get_episode(p, episode_id)["updated_at"] = _now()
        if error:
            row.update(status="failed", error=error[:1000], updated_at=_now())
            return
        row.update(status="done", error="", updated_at=_now())
        if content:
            row["content"] = content[:400_000]
        if items is not None:
            row["items"] = items[:500]
        _mark_stale(p, stage, episode_id)
    return _mutate(project_id, apply)


def require_locks_confirmed(project: dict[str, Any]) -> None:
    """只查立项锁硬门（资产生图等真正前置只有锁+条目的入口用）。"""
    if not (project.get("locks") or {}).get("confirmed"):
        missing = missing_locks(project)
        raise StudioError("先确认立项锁再生成"
                          + ("，还缺：" + "、".join(missing) if missing else ""))


def require_runnable(project: dict[str, Any], stage: str,
                     episode_id: str | None = None) -> None:
    """阶段执行前置判据：锁未确认一律拦（生成前确认硬门）。

    上游按集判：board/generate/qc 看本集上游；asset 共享，看当前集
    （或指定集）script。
    """
    if stage not in STAGES or stage == "lock":
        raise StudioError(f"这个阶段不能自动执行：{stage}")
    require_locks_confirmed(project)
    upstream = {"script": None, "asset": "script", "board": "script",
                "generate": "board", "qc": "board"}[stage]
    if upstream:
        row = stage_row(project, upstream, episode_id)
        # 只认真实产物，不认状态字样：空内容标了 done 也不放行（QA P1-4）
        if not stage_has_output(row):
            raise StudioError(f"先完成「{STAGE_LABELS[upstream]}」阶段")


def mutate(project_id: str, fn) -> dict[str, Any]:
    """队列/回填等内部状态的统一写入口（仍走同一把锁与原子写）。"""
    return _mutate(project_id, fn)


def find_all_by_canvas(canvas_id: str) -> list[dict[str, Any]]:
    """画布 → 全部创作台项目（按创建时间排序；普通画布返回空列表）。"""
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
