# -*- coding: utf-8 -*-
"""导出任务路由：提交、查进度、下载产物、取消。

打包是服务端动作（几 GB 素材要几十秒到几分钟），浏览器 `location.href` 在响应头回来前
拿不到任何反馈。这里把导出提交成与导入同一份任务（`data/imports/<job_id>.json`），
前端进度卡 `static/js/job-dock.js` 只认 `/api/jobs/*` 与 `/api/exports/*` 这一套。

老的 `/api/export/all`（`routes_canvas.py`）保留：直链、旧前端、脚本都还在用它，
和这里共用 `transfer.build_export_zip`，只有「怎么把包交出去」不同。
"""
from __future__ import annotations

import json

from fastapi import APIRouter, Body, HTTPException
from fastapi.responses import FileResponse

from . import exports, job_store, transfer

router = APIRouter()


def _view(job) -> dict:
    return job_store.view(job) if job else {}


def _claim_slot() -> None:
    busy = exports.busy()
    if busy >= exports.MAX_ACTIVE:
        raise HTTPException(
            status_code=409,
            detail=f"已有 {busy} 个导出任务在跑（上限 {exports.MAX_ACTIVE}），等一个结束再提交")


@router.post("/api/exports")
def start_export(payload: dict = Body(default={})):
    """提交导出任务：`{kind, project, canvas_ids}`。

    同步 `def`：建任务要落一份 JSON（R7 不许在 async 里做同步 IO），而且这里
    只需要「立刻回一个 job_id」，真正的打包在后台线程里跑。
    """
    data = payload if isinstance(payload, dict) else {}
    canvas_ids = data.get("canvas_ids")
    if isinstance(canvas_ids, str):
        canvas_ids = [item for item in canvas_ids.split(",") if item.strip()]
    elif not isinstance(canvas_ids, list):
        canvas_ids = []
    canvas_ids = [str(item).strip() for item in canvas_ids if str(item).strip()][:50]
    _claim_slot()
    project = str(data.get("project") or "").strip()[:80]
    kind = str(data.get("kind") or "h3").strip()[:16] or "h3"
    # 先查一次画布：空范围要在**提交时**就 404（和 `/api/export/all` 同口径）。
    # 丢进后台再失败也能报，但用户看到的会是一条「任务失败」，不如当场说清。
    if not transfer.collect_canvases(kind, project=project, canvas_ids=canvas_ids):
        if canvas_ids:
            raise HTTPException(status_code=404,
                                detail="找不到画布「" + "、".join(canvas_ids[:3]) +
                                       "」，可能已删除或在回收站里")
        if project:
            raise HTTPException(status_code=404, detail=f"项目「{project}」没有可导出的画布")
        raise HTTPException(status_code=404, detail="没有可导出的画布")
    return {"job": _view(exports.submit(kind, project=project, canvas_ids=canvas_ids))}


@router.get("/api/exports/{job_id}")
def get_export(job_id: str):
    job = exports.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="导出任务不存在")
    return {"job": _view(job)}


@router.get("/api/exports/{job_id}/download")
def download_export(job_id: str):
    """把打好的 zip 发出去。产物不在这里删：同一张卡上的「下载」可以再点一次。

    过期清理归 `exports.init()` / 新任务提交时顺手扫（一天前的才删）。
    """
    found = exports.download(job_id)
    if not found:
        job = exports.get(job_id)
        if job and job.get("status") in job_store.ACTIVE_STATUSES:
            raise HTTPException(status_code=409, detail="还在打包，稍等几秒")
        raise HTTPException(status_code=404,
                            detail="导出文件不在了（可能已过期清理），请重新导出")
    path, filename, job = found
    stats = {"canvases": job.get("canvases") or 0, "assets": job.get("assets") or 0,
             "bytes": job.get("bytes") or 0, "missing": job.get("missing") or 0,
             "size": job.get("bytes") or path.stat().st_size}
    # 响应头只能放 latin-1：文件名可能含中文，这里必须转义成纯 ASCII 的 \uXXXX
    headers = {"X-Export-Stats": json.dumps(stats, ensure_ascii=True)}
    return FileResponse(path, media_type="application/zip", filename=filename, headers=headers)


@router.get("/api/exports")
def list_exports(limit: int = 50):
    return {"jobs": [_view(job) for job in exports.list_jobs(limit=limit)]}


@router.post("/api/exports/{job_id}/retry")
def retry_export(job_id: str):
    _claim_slot()
    job = exports.retry(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="导出记录不存在，无法重试")
    return {"job": _view(job)}


@router.post("/api/exports/{job_id}/cancel")
def cancel_export(job_id: str):
    job = exports.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="导出任务不存在")
    return {"job": _view(job)}


@router.delete("/api/exports/{job_id}")
def delete_export(job_id: str):
    if not exports.remove(job_id):
        raise HTTPException(status_code=404, detail="导出任务不存在")
    return {"ok": True}
