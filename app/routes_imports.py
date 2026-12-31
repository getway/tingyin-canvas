# -*- coding: utf-8 -*-
"""导入任务路由：提交、查进度、列表、取消、删记录。

为什么不在浏览器里循环导入：刷新/关页会中断，用户不知道导入到哪一步。
所以统一提交为服务端任务（`data/imports/<job_id>.json`），进度可轮询、刷新不丢。

上传这一段是**边收边落盘**的（`app/uploads.py`）：Starlette 的 `UploadFile` 会先把
整个包 spool 到系统临时目录再让我们拷一次，7GB 的包要占两倍磁盘、走两遍 IO，而且
收件期间后端一无所知。这里直接读请求流，收多少报多少。

两处闸，都是「宁可信其有」：
  * 并发：同时最多 `MAX_ACTIVE` 个导入任务（含上传）。大包同时进来会互相抢盘，
    最后谁都很慢，不如让第二个人明确看到「前一个还在跑」。
  * 上限：`config.IMPORT_MAX_BYTES`（默认 8GB，`SIMPLE_IMPORT_MAX_MB` 可调）。
"""
from __future__ import annotations

import json
import time
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from . import config, imports, job_store, transfer, uploads

router = APIRouter()

# 同时在跑的导入任务上限（含上传阶段）。不写进配置：多一档没人会调，
# 真要放宽就是把这里改大——比多加一个环境变量诚实。
MAX_ACTIVE = 2


def _view(job: Optional[dict]) -> dict:
    return job_store.view(job) if job else {}


def _fail_job(job_id: str, detail: str) -> None:
    """上传阶段的失败也要落一条记录：否则页面上那条「上传中」永远不收敛。"""
    if job_id:
        job_store.finish(job_id, "failed", stage="upload", error=detail)


def _start_upload_job(job_id: str, total: int) -> None:
    if not job_id:
        return
    job_store.create("import", job_id=job_id, stage="upload", status="running",
                     total_bytes=max(0, int(total or 0)), current="接收文件")


def _declared_size(request: Request) -> int:
    """客户端自报的包体（`Content-Length`）。拿不到就 0，进度条先当「不知道总量」。"""
    try:
        return int(request.headers.get("content-length") or 0)
    except ValueError:
        return 0


def _claim_slot() -> None:
    """并发闸：同时最多 MAX_ACTIVE 个（含上传阶段）。"""
    busy = imports.busy()
    if busy >= MAX_ACTIVE:
        raise HTTPException(
            status_code=409,
            detail=f"已有 {busy} 个导入任务在跑（上限 {MAX_ACTIVE}），等一个结束再提交")


def _progress_reporter(job_id: str):
    """收件进度回调：0.4 秒一次（再快就是拿整份 JSON 撞磁盘，再慢就看不出「在动」）。"""
    last = [0.0]

    def on_page(done: int, total: int) -> None:
        now = time.time()
        if job_id and now - last[0] >= 0.4:
            last[0] = now
            job_store.progress(job_id, done, total, force=True,
                               stage="upload", current="接收文件")

    return on_page


def _scope(fields: dict, files: list, job_id: str) -> tuple[str, str]:
    """解析归属参数；不合法时把已经收下来的包清掉再抛（别在 _uploads 里留垃圾）。"""
    try:
        return transfer.parse_import_scope(
            fields.get("project", ""), fields.get("project_mode", "keep"))
    except HTTPException:
        uploads.cleanup([item["path"] for item in files])
        _fail_job(job_id, "导入归属参数不合法")
        raise


def _submit_zips(files: list, mode: str, project: str, job_id: str) -> dict:
    source = files[0]
    return {"job": _view(imports.submit_package(
        source["path"], source["filename"], project=project,
        project_mode=mode, job_id=job_id, total_bytes=int(source["size"] or 0)))}


async def _submit_jsons(files: list, mode: str, project: str, job_id: str) -> dict:
    """单个/多个 .json 画布：逐条解析，坏的那条按「单条失败」记，不整体 500。"""
    entries: list[tuple[str, Optional[dict]]] = []
    for item in files:
        name = item["filename"] or "canvas.json"
        if not name.lower().endswith(".json"):
            uploads.cleanup([row["path"] for row in files])
            _fail_job(job_id, f"不支持的文件类型：{name}")
            raise HTTPException(status_code=400, detail=f"不支持的文件类型：{name}")
        try:
            raw = await run_in_threadpool(item["path"].read_bytes)
            payload = json.loads(raw.decode("utf-8-sig"))
        except Exception:  # noqa: BLE001 - 单条解析失败按单条失败上报，不整体 500
            payload = None
        entries.append((name, payload))
    uploads.cleanup([item["path"] for item in files])
    return {"job": _view(imports.submit_json(
        entries, project=project, project_mode=mode, job_id=job_id,
        total_bytes=sum(int(item["size"] or 0) for item in files)))}


@router.post("/api/imports")
async def start_import(request: Request):
    """收一次上传并提交为导入任务：一个 .zip 全量包，或一个/多个 .json 画布。

    `project` / `project_mode`（表单字段）控制导入后的项目归属：keep 保留包内分组、
    target 强制挂到指定项目、clear 全部不分组。
    `X-Job-Id`（请求头）让任务在上传阶段就存在：页面刷新后仍能看到「正在上传 43%」。
    """
    _claim_slot()
    job_id = (request.headers.get("x-job-id") or "").strip()[:40]
    _start_upload_job(job_id, _declared_size(request))

    try:
        received = await uploads.receive(request, config.IMPORT_UPLOAD_DIR,
                                         max_bytes=config.IMPORT_MAX_BYTES,
                                         on_page=_progress_reporter(job_id))
    except uploads.UploadError as err:
        _fail_job(job_id, err.detail)
        raise HTTPException(status_code=err.status, detail=err.detail) from err

    files = received["files"]
    if not files:
        _fail_job(job_id, "没有收到文件")
        raise HTTPException(status_code=400, detail="没有收到文件")
    mode, project = _scope(received["fields"], files, job_id)

    if any(str(item["filename"]).lower().endswith(".zip") for item in files):
        if len(files) > 1:
            uploads.cleanup([item["path"] for item in files])
            _fail_job(job_id, "全量包一次只能上传一个")
            raise HTTPException(status_code=400, detail="全量包一次只能上传一个，请分批导入")
        return _submit_zips(files, mode, project, job_id)
    return await _submit_jsons(files, mode, project, job_id)


@router.get("/api/imports/active")
async def active_imports():
    return {"jobs": [_view(job) for job in imports.list_jobs(active_only=True, limit=20)]}


@router.get("/api/imports")
async def list_imports(active: bool = False, limit: int = 50, items: bool = True):
    jobs = imports.list_jobs(active_only=active, limit=limit, include_items=items)
    return {"jobs": [_view(job) for job in jobs]}


@router.get("/api/imports/{job_id}")
async def get_import_job(job_id: str):
    job = imports.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="导入记录不存在")
    return {"job": _view(job)}


@router.post("/api/imports/{job_id}/retry")
async def retry_import_job(job_id: str):
    _claim_slot()
    job = imports.retry(job_id)
    if not job:
        raise HTTPException(status_code=404,
                            detail="导入包已过期清理或记录不存在，请重新上传导入")
    return {"job": _view(job)}


@router.post("/api/imports/{job_id}/cancel")
async def cancel_import_job(job_id: str):
    """取消：只置标记，worker 在下一条目开始时收摊，已写入的保留。"""
    job = imports.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="导入记录不存在")
    return {"job": _view(job)}


@router.delete("/api/imports/{job_id}")
async def delete_import_job(job_id: str):
    if not imports.remove(job_id):
        raise HTTPException(status_code=404, detail="导入记录不存在")
    return {"ok": True}
