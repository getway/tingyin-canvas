# -*- coding: utf-8 -*-
"""长任务通用路由（`/api/jobs/*`）：一个进度卡吃遍所有长任务。

导入有自己的域接口（`/api/imports`：含画布包的项目归属等业务字段），这里只提供
**与业务无关**的三件事：活动任务、单条状态、取消。前端进度卡（`static/js/job-dock.js`）
只认这一套，所以以后数据目录迁移、导出打包接进来时，页面一行都不用改。

为什么不复用 `/api/imports/active`：那个按 kind 过滤。迁移不是导入，塞进去会让
「导入记录」列表里出现一条永远打不开的迁移任务。
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from . import job_store

router = APIRouter()


@router.get("/api/jobs/active")
async def active_jobs(limit: int = 20):
    jobs = job_store.list_jobs(active_only=True, limit=limit)
    return {"jobs": [job_store.view(job) for job in jobs]}


@router.get("/api/jobs")
async def list_jobs(kind: str = "", limit: int = 50, items: bool = False):
    jobs = job_store.list_jobs(kind=kind, limit=limit, include_items=items)
    return {"jobs": [job_store.view(job) for job in jobs]}


@router.get("/api/jobs/{job_id}")
async def get_job(job_id: str):
    job = job_store.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    return {"job": job_store.view(job)}


@router.post("/api/jobs/{job_id}/cancel")
async def cancel_job(job_id: str):
    job = job_store.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    return {"job": job_store.view(job)}
