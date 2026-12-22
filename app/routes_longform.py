# -*- coding: utf-8 -*-
"""长视频 job 的 HTTP 接口：提交 / 查询 / 列表 / 取消 / 续跑。

全部薄封装 longform.py 的语义函数，状态与账目都在 job JSON 里——前端拿着
job id 轮询一个接口就能画出逐段进度，不需要第二套查询。
"""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

from . import longform, longform_prompt

router = APIRouter()


@router.on_event("startup")
def _recover_orphans() -> None:
    """进程起来时把重启留下的中间态 job 拉回编排（succeeded 段不重烧）。"""
    try:
        longform._recover_jobs()   # noqa: SLF001 - 同模块编排私有入口
    except Exception:              # noqa: BLE001 - 恢复失败不挡服务启动
        pass


def _err(exc: longform.LongformError, code: int = 400) -> HTTPException:
    return HTTPException(status_code=code, detail=str(exc))


@router.post("/api/longform/jobs")
def create_job(payload: dict = Body(default={})):
    """提交一条长视频 job：audio + images + prompt + target_seconds(+count 可选)。

    服务端异步编排：分析 → 切盘 → 逐段生成（段1 独立 / 段2+ 锚点接续）→ 对齐合并。
    返回 job 视图（含 id），前端拿 id 轮询 GET /api/longform/jobs/{id}。
    """
    try:
        job = longform.create_job(payload)
    except longform.LongformError as exc:
        raise _err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.get("/api/longform/jobs")
def list_jobs(limit: int = 20):
    return {"jobs": longform.list_jobs(limit)}


@router.get("/api/longform/jobs/{job_id}")
def get_job(job_id: str):
    try:
        job = longform.load_job(job_id)
    except longform.LongformError as exc:
        raise _err(exc, 404) from exc
    return {"job": longform.job_summary(job)}


@router.get("/api/longform/ai-status")
def ai_status():
    """创建长视频对话框查 AI 配置：未配置时前端给快速配置入口。"""
    return longform_prompt.ai_status()


@router.post("/api/longform/prompt-assist")
def prompt_assist(payload: dict = Body(default={})):
    """AI 辅助扩写/拆段（可选开关开时才调）：未配置明确 400，不假成功。"""
    try:
        return longform_prompt.assist_prompt(
            str(payload.get("prompt") or ""),
            payload.get("segments") or 6)
    except longform_prompt.PromptAssistError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api/longform/recipe")
def get_recipe(recipe_id: str = ""):
    """当前长视频配方（模板/段长/档位声明）：面板胶囊与弹层从这里取档位。

    没有显式 recipe_id 时回清单第一条（与 job 未声明时的服务端行为同一份口径）。
    """
    rec = longform.recipe(recipe_id)
    if not rec.get("first_workflow"):
        raise _err(longform.LongformError("配方清单里没有可用条目"), 404)
    return {"recipe": rec}


@router.post("/api/longform/jobs/{job_id}/cancel")
def cancel_job(job_id: str):
    try:
        job = longform.cancel_job(job_id)
    except longform.LongformError as exc:
        raise _err(exc, 404) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/resume")
def resume_job(job_id: str):
    """从失败/取消处续跑：已完成段跳过，从失败段继续（上段成片仍在 output）。"""
    try:
        job = longform.resume_job(job_id)
    except longform.LongformError as exc:
        raise _err(exc) from exc
    return {"job": longform.job_summary(job)}
