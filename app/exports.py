# -*- coding: utf-8 -*-
"""导出任务：服务端打包 + 进度 + 产物下载。

为什么不再让浏览器直接开 `/api/export/all`：打包发生在服务端（几 GB 素材要几十秒到几分钟），
`location.href` 在响应头回来之前页面拿不到任何反馈 —— 用户以为没点到，或者点了三次。
现在把打包放进与导入同一份任务层（`job_store` + `static/js/job-dock.js`）：进度卡只认一套实现，
导出、导入、迁移共用；`/api/export/all` 保留给旧前端与直链（同一个 `build_export_zip`）。

产物落在 `<数据目录>/exports/<job_id>.zip`，由 `/api/exports/{id}/download` 流式发出
（`FileResponse`，不整读进内存）；一天前的由 `init()` 清掉，提交新任务时也顺手清一次。
"""
from __future__ import annotations

import re
import shutil
import threading
import time
from pathlib import Path
from typing import Optional

from . import config, job_store, transfer

# 同时最多两条导出：打包是磁盘密集操作，排太多只互相拖慢（导入侧同一口径 MAX_ACTIVE=2）
MAX_ACTIVE = 2
KEEP_SECONDS = 24 * 3600
_INITED = False


def dir_path() -> Path:
    return config.EXPORT_DIR


def init() -> None:
    """启动清理：上一进程遗留的活动任务由 job_store 标中断；这里只清过期产物。"""
    global _INITED
    if _INITED:
        return
    config.ensure_dirs()
    job_store.init()
    purge_old()
    _INITED = True


def purge_old(seconds: int = KEEP_SECONDS) -> int:
    """删掉过期的导出产物（被打断的任务不会有下载入口，留着只占盘）。"""
    cutoff = time.time() - int(seconds or KEEP_SECONDS)
    removed = 0
    for leftover in dir_path().glob("*.zip"):
        try:
            if leftover.stat().st_mtime < cutoff:
                leftover.unlink()
                removed += 1
        except OSError:
            continue
    return removed


def safe_name(value: str, fallback: str = "canvas") -> str:
    clean = re.sub(r'[\\/:*?"<>|\r\n\t]+', "-", str(value or "")).strip(" .")
    return clean[:40] or fallback


def filename_for(kind: str, scope: str, project: str, canvas_title: str = "") -> str:
    """下载时的文件名：范围不同前缀不同（与 `/api/export/all` 的响应头口径一致）。"""
    stamp = time.strftime("%Y%m%d-%H%M")
    if scope == "canvas":
        return f"tingyin-canvas-{safe_name(canvas_title)}-{stamp}.zip"
    if scope == "project":
        return f"tingyin-canvas-project-{safe_name(project)}-{stamp}.zip"
    safe_kind = re.sub(r"[^a-z0-9]+", "", (kind or "all").lower()) or "all"
    return f"tingyin-canvas-{safe_kind}-{stamp}.zip"


def artifact(job_id: str) -> Path:
    """产物路径：只由任务 id 派生（任务记录里不存绝对路径，迁移数据目录后照旧有效）。"""
    return dir_path() / f"{job_store.path(job_id).stem}.zip"


def submit(kind: str = "h3", project: str = "", canvas_ids: list[str] | None = None,
           job_id: str = "", retry_of: str = "") -> dict:
    ids = [str(item).strip() for item in (canvas_ids or []) if str(item).strip()][:50]
    if ids:
        label = f"画布 {ids[0][:8]}…" if len(ids) == 1 else f"{len(ids)} 台画布"
    elif str(project or "").strip():
        label = f"项目 {str(project).strip()[:40]}"
    else:
        label = "全部画布"
    job = job_store.create("export", job_id=job_id, sources=[label],
                           project=str(project or "").strip()[:80], stage="collect",
                           export_kind=kind, canvas_ids=ids, retry_of=retry_of,
                           scope="canvas" if ids else ("project" if str(project or "").strip() else "all"))
    threading.Thread(target=_run, args=(job["id"], kind, job["project"], ids),
                     daemon=True).start()
    return job_store.get(job["id"]) or job


def _run(job_id: str, kind: str, project: str, canvas_ids: list[str]) -> None:
    job_store.patch(job_id, status="running", stage="collect", current="收集画布与素材")

    def on_progress(done: int, total: int, state: dict) -> None:
        job_store.progress(job_id, done, total,
                           stage=str(state.get("phase") or "pack"),
                           assets=int(state.get("assets") or 0),
                           current=str(state.get("current") or ""))

    try:
        temp, stats = transfer.build_export_zip(
            kind, project=project or None, canvas_ids=canvas_ids or None,
            on_progress=on_progress, should_stop=lambda: job_store.cancelled(job_id))
        target = artifact(job_id)
        target.parent.mkdir(parents=True, exist_ok=True)
        # 系统临时目录与数据目录可能不在同一个挂载点，os.replace 会 EXDEV，必须 shutil.move
        shutil.move(str(temp), str(target))
        size = int(stats.get("size") or 0)
        job_store.finish(
            job_id, "partial" if stats.get("partial") else "succeeded",
            stage="finalize", current="",
            filename=filename_for(kind, stats.get("scope") or "all",
                                  project, stats.get("canvas_title") or ""),
            canvases=int(stats.get("canvases") or 0),
            assets=int(stats.get("assets") or 0),
            missing=int(stats.get("missing") or 0),
            missing_urls=list(stats.get("missing_urls") or [])[:50],
            failed_assets=list(stats.get("failed_assets") or [])[:50],
            skipped_entries=list(stats.get("skipped_canvases") or [])[:50],
            scope=str(stats.get("scope") or ""), package_path=target.name,
            bytes=size, total_bytes=size, done_bytes=size,
            error="",
        )
    except transfer.ExportCancelled:
        artifact(job_id).unlink(missing_ok=True)
        job_store.finish(job_id, "cancelled", stage="finalize", current="",
                         error="已取消；没有生成压缩包")
    except Exception as exc:  # noqa: BLE001 - 失败要把原因带回前端
        artifact(job_id).unlink(missing_ok=True)
        job_store.finish(job_id, "failed", stage="finalize", current="",
                         error=str(getattr(exc, "detail", None) or exc)[:300])


def download(job_id: str) -> Optional[tuple[Path, str, dict]]:
    """给下载路由：只有「已完成且产物还在」才发；其余返回 None（由路由给原因）。"""
    job = job_store.get(job_id)
    if not job or job.get("status") not in ("succeeded", "partial"):
        return None
    path = artifact(job_id)
    if not path.is_file():
        return None
    return path, str(job.get("filename") or path.name), job


def get(job_id: str) -> Optional[dict]:
    return job_store.get(job_id)


def list_jobs(active_only: bool = False, limit: int = 50) -> list[dict]:
    return job_store.list_jobs(kind="export", active_only=active_only, limit=limit,
                               include_items=False)


def retry(job_id: str) -> Optional[dict]:
    """按记录里的范围参数重新导出（缺素材补齐后一键重跑）。"""
    job = job_store.get(job_id)
    if not job or job.get("kind") != "export":
        return None
    return submit(str(job.get("export_kind") or "h3"), project=str(job.get("project") or ""),
                  canvas_ids=list(job.get("canvas_ids") or []), retry_of=job_id)


def cancel(job_id: str) -> Optional[dict]:
    return job_store.cancel(job_id)


def remove(job_id: str) -> bool:
    artifact(job_id).unlink(missing_ok=True)
    return job_store.remove(job_id)


def busy() -> int:
    """正在跑的导出任务数：路由用它做并发闸（超了 409 并说清谁在跑）。"""
    return job_store.active_count("export")
