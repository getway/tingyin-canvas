# -*- coding: utf-8 -*-
"""长任务记录：一条状态机，导入与「数据目录迁移」共用。

为什么要单独一层
----------------
导入原来自己管一份 `data/imports/<id>.json`，数据目录迁移是同步跑的（几 GB 直接
堵在请求里，页面只知道"转圈"）。两处各写一遍就会出现「一边有进度、一边没有」，
下次再接长任务又要抄第三遍。这里只做四件事：建记录、按字段打补丁、列表、取消。

字段口径（前端只认这些 key，文案在 `static/js/job-dock.js` 的字典里）：

  stage      upload / scan / write / index / finalize / restart（自由字符串，未知按当前项显示）
  total_bytes / done_bytes   真字节进度（比条目数诚实：一条 2GB 素材在 639 条目里只占 0.16%）
  total / processed          条目数，作副标题「488/639 个文件」
  speed / eta                最近 3 秒滑窗算出的字节速度与剩余秒数；窗口不足就不给 ETA

落盘与寿命
----------
记录仍写在 `<数据目录>/imports/*.json`（历史沿用，不新开目录）：旧记录照常列出来，
`MAX_JOBS` 滚动保留 100 条。**写盘一律 tmp + os.replace**（R2），坏文件按「没有」处理
——一条记录坏了不该把整个列表带崩。

服务重启后：上个进程遗留的 running/queued 一律标 failed 并写清楚「已写入的保留」，
不然用户永远看到一个不会动 99% 的任务。
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional

from . import config

LOCK = threading.RLock()
JOBS: dict[str, dict] = {}
MAX_JOBS = 100
ACTIVE_STATUSES = {"queued", "running"}
TERMINAL_STATUSES = {"succeeded", "partial", "failed", "cancelled"}

# 进度落盘的最小间隔：大包每秒几十次补丁会把磁盘写满（每次都是整份 JSON）。
REPORT_INTERVAL = 0.5
# 速度窗口：太短会被单次大文件的抖动带偏，太长则「刚卡住」时还在报好速度。
SPEED_WINDOW = 3.0

_SPEED: dict[str, list[tuple[float, int]]] = {}
_INITED = False


class ConfigError(ValueError):
    """参数不合法：路由层据此回 400。"""


def now_ms() -> int:
    return int(time.time() * 1000)


def _dir() -> Path:
    return config.IMPORT_DIR


def _safe_id(job_id: str) -> str:
    return "".join(char for char in str(job_id) if char.isalnum() or char in "_-")


def path(job_id: str) -> Path:
    return _dir() / f"{_safe_id(job_id)}.json"


def _persist(job: dict) -> None:
    try:
        _dir().mkdir(parents=True, exist_ok=True)
        target = path(job["id"])
        tmp = target.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(job, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, target)
    except OSError:
        return                      # 写不进盘只是「重启后看不到这条」，不该阻断任务


def _load(job_id: str) -> Optional[dict]:
    file = path(job_id)
    if not file.is_file():
        return None
    try:
        with open(file, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _prune() -> None:
    if not _dir().is_dir():
        return
    files = sorted(_dir().glob("*.json"), key=lambda item: item.stat().st_mtime)
    for item in files[:-MAX_JOBS]:
        try:
            item.unlink()
        except OSError:
            pass


def blank(kind: str, *, sources: list[str] | None = None, total: int = 0,
          items: list[dict] | None = None, job_id: str = "") -> dict:
    stamp = now_ms()
    prefix = "imp_" if kind == "import" else "job_"
    return {
        "id": job_id or f"{prefix}{uuid.uuid4().hex[:16]}",
        "kind": str(kind or "task")[:32],
        "status": "queued",
        "stage": "",
        "sources": [str(name)[:160] for name in (sources or [])][:200],
        "project": "",
        "project_mode": "keep",
        "source_project": "",
        "total": int(total),
        "processed": 0,
        "imported": 0,
        "failed": 0,
        "assets": 0,
        # 导出任务专用：包内画布数、缺源文件的素材数、产物文件名（导入不用这三项）
        "canvases": 0,
        "missing": 0,
        "missing_urls": [],
        # 导入导出容错报告：个别失败不拖垮整体，明细进记录可查可重试
        "failed_assets": [], "conflicts": [], "missing_refs": [],
        "warnings": [], "skipped_entries": [], "assets_skipped": 0,
        "package_path": "", "scope": "", "canvas_ids": [],
        "export_kind": "", "retry_of": "",
        "filename": "",
        "bytes": 0,
        "done_bytes": 0,
        "total_bytes": 0,
        "speed": 0.0,
        "eta": 0,
        "current": "",
        "error": "",
        "items": list(items or []),
        "can_cancel": True,
        "cancel_requested": False,
        "created_at": stamp,
        "updated_at": stamp,
        "finished_at": 0,
    }


def create(kind: str, **fields) -> dict:
    """建一条任务并落盘。`job_id` 给定时复用（上传阶段先建、提交后接着用）。"""
    job = blank(kind, sources=fields.pop("sources", None),
                total=fields.pop("total", 0), items=fields.pop("items", None),
                job_id=str(fields.pop("job_id", "") or ""))
    job.update({key: value for key, value in fields.items() if key in job})
    with LOCK:
        JOBS[job["id"]] = job
        _prune()
    _persist(job)
    return get(job["id"]) or job


def patch(job_id: str, **fields) -> Optional[dict]:
    """按字段更新。未知 key 直接忽略（老前端/新后端混跑时不炸）。

    `_` 开头的内部字段（节流时间戳）照写，但不出现在接口视图里（见 `view`）。
    """
    with LOCK:
        job = JOBS.get(job_id) or _load(job_id)
        if not job:
            return None
        JOBS[job_id] = job
        job.update({key: value for key, value in fields.items()
                    if key in job or key.startswith("_")})
        job["updated_at"] = now_ms()
        snapshot = json.loads(json.dumps(job))
    _persist(snapshot)
    return snapshot


def get(job_id: str) -> Optional[dict]:
    with LOCK:
        job = JOBS.get(job_id) or _load(job_id)
        if job:
            JOBS[job_id] = job
            return json.loads(json.dumps(job))
    return None


def list_jobs(kind: str = "", active_only: bool = False, limit: int = 50,
              include_items: bool = True) -> list[dict]:
    init()
    jobs: list[dict] = []
    if _dir().is_dir():
        for item in _dir().glob("*.json"):
            try:
                with open(item, "r", encoding="utf-8") as handle:
                    job = json.load(handle)
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(job, dict) and job.get("id"):
                jobs.append(job)
    if kind:
        jobs = [job for job in jobs if job.get("kind") == kind]
    if active_only:
        jobs = [job for job in jobs if job.get("status") in ACTIVE_STATUSES]
    jobs.sort(key=lambda job: int(job.get("created_at") or 0), reverse=True)
    jobs = jobs[: max(1, min(200, int(limit or 50)))]
    if not include_items:
        for job in jobs:
            job["items"] = (job.get("items") or [])[:20]
    return jobs


def active_count(kind: str = "") -> int:
    return len(list_jobs(kind=kind, active_only=True, limit=200))


def remove(job_id: str) -> bool:
    with LOCK:
        JOBS.pop(job_id, None)
    _SPEED.pop(job_id, None)
    file = path(job_id)
    if file.is_file():
        try:
            file.unlink()
        except OSError:
            return False
        return True
    return False


def cancel(job_id: str) -> Optional[dict]:
    """只置标记，不杀线程：worker 在下一条目开始前自己收摊，已落盘的不丢。"""
    job = get(job_id)
    if not job:
        return None
    if job.get("status") in TERMINAL_STATUSES:
        return job
    return patch(job_id, cancel_requested=True, current="正在停止…")


def cancelled(job_id: str) -> bool:
    job = get(job_id)
    return bool(job and job.get("cancel_requested"))


def finish(job_id: str, status: str, **fields) -> Optional[dict]:
    if status not in TERMINAL_STATUSES:
        raise ConfigError(f"不认识的终态：{status}")
    _SPEED.pop(job_id, None)
    return patch(job_id, status=status, finished_at=now_ms(), can_cancel=False, **fields)


def _remember(job_id: str, done: int) -> float:
    """记一次字节样本，返回最近窗口内的速度（字节/秒）。"""
    now = time.time()
    samples = [item for item in _SPEED.get(job_id, []) if now - item[0] <= SPEED_WINDOW]
    samples.append((now, int(done)))
    _SPEED[job_id] = samples
    if len(samples) < 2:
        return 0.0
    span = samples[-1][0] - samples[0][0]
    if span < 0.5:                  # 窗口太短算出来是噪声，宁可先不给数字
        return 0.0
    return max(0.0, (samples[-1][1] - samples[0][1]) / span)


def progress(job_id: str, done_bytes: int, total_bytes: int = 0, *,
             force: bool = False, **fields) -> Optional[dict]:
    """字节进度补丁：自己算速度/ETA，自己节流落盘。

    `force=True` 用于阶段切换与收尾（必须立刻可见）；否则 0.5 秒内的重复调用直接丢弃
    —— 一次落盘就是整份 JSON 重写，7GB 的包能把它刷成磁盘风暴。
    """
    job = get(job_id)
    if not job:
        return None
    done = max(0, int(done_bytes))
    total = int(total_bytes or job.get("total_bytes") or 0)
    if total:
        total = max(total, done)
    now = time.time()
    last = float(job.get("_report_at") or 0)
    if not force and done not in (0, total) and now - last < REPORT_INTERVAL:
        return None
    speed = _remember(job_id, done)
    eta = int((total - done) / speed) if (speed > 0 and total > done) else 0
    return patch(job_id, done_bytes=done, total_bytes=total, speed=round(speed, 1),
                 eta=eta, _report_at=now, **fields)


def init() -> None:
    """启动清理：上个进程遗留的活动任务标中断 + 记录滚动。只有第一次调用有效。"""
    global _INITED
    with LOCK:
        if _INITED:
            return
        _INITED = True
    _dir().mkdir(parents=True, exist_ok=True)
    for item in _dir().glob("*.json"):
        if item.stem in JOBS:
            continue
        try:
            with open(item, "r", encoding="utf-8") as handle:
                job = json.load(handle)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(job, dict):
            continue
        if job.get("status") in ACTIVE_STATUSES:
            patch(job["id"], status="failed", can_cancel=False, finished_at=now_ms(),
                  error="服务重启导致任务中断；已写入的部分已保留，可重新提交剩余内容")
    _prune()


def view(job: dict) -> dict:
    """给接口的读视图：去掉内部节流字段（`_report_at` 不该出现在 API 里）。"""
    return {key: value for key, value in job.items() if not key.startswith("_")}


def env() -> dict:
    """诊断用：记录目录与上限，重启排查时不用问用户路径。"""
    return {"dir": str(_dir()), "max_jobs": MAX_JOBS,
            "active": len(list_jobs(active_only=True, limit=200))}


def reset() -> None:
    """只给测试用：清内存与样本（磁盘记录由各自的用例自己收）。"""
    with LOCK:
        JOBS.clear()
    _SPEED.clear()
