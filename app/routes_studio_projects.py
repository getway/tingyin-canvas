# -*- coding: utf-8 -*-
"""AI 创作台 HTTP 门面：项目/锁/阶段/skills/同步/提示词框。

薄封装 studio_store / studio_run / studio_skills；同步盘 IO 与模型调用
一律普通 def（R7）。与既有 routes_studio（AI 应用发布）不是一回事。
"""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

from . import studio_queue, studio_run, studio_skills, studio_store
from .studio_store import StudioError

router = APIRouter(tags=["studio"])


def _err(exc: StudioError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=str(exc))


@router.get("/api/studio/projects")
def list_projects():
    return {"projects": studio_store.list_projects(),
            "stages": [{"id": s, "label": studio_store.STAGE_LABELS[s]}
                       for s in studio_store.STAGES]}


@router.post("/api/studio/projects")
def create_project(payload: dict = Body(default={})):
    project = studio_store.create_project(
        str(payload.get("title") or ""), str(payload.get("source_kind") or "idea"),
        str(payload.get("source_text") or ""))
    return {"project": project}


@router.get("/api/studio/projects/{project_id}")
def get_project(project_id: str):
    try:
        project = studio_store.get_project(project_id)
    except StudioError as exc:
        raise _err(exc) from exc
    return {"project": project, "missing_locks": studio_store.missing_locks(project)}


@router.put("/api/studio/projects/{project_id}")
def update_project(project_id: str, payload: dict = Body(default={})):
    try:
        return {"project": studio_store.update_project(project_id, payload)}
    except StudioError as exc:
        raise _err(exc) from exc


@router.delete("/api/studio/projects/{project_id}")
def delete_project(project_id: str):
    try:
        studio_store.delete_project(project_id)
    except StudioError as exc:
        raise _err(exc) from exc
    return {"ok": True}


@router.put("/api/studio/projects/{project_id}/locks")
def set_locks(project_id: str, payload: dict = Body(default={})):
    try:
        project = studio_store.set_locks(
            project_id, payload, confirm=bool(payload.get("confirm")))
    except StudioError as exc:
        raise _err(exc) from exc
    return {"project": project, "missing_locks": studio_store.missing_locks(project)}


@router.put("/api/studio/projects/{project_id}/stages/{stage}")
def set_stage(project_id: str, stage: str, payload: dict = Body(default={})):
    try:
        return {"project": studio_store.set_stage(project_id, stage, payload)}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/stages/{stage}/run")
def run_stage(project_id: str, stage: str):
    try:
        return {"project": studio_run.run_text_stage(project_id, stage)}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/auto")
def run_auto(project_id: str):
    try:
        return {"project": studio_run.run_auto(project_id)}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/shots/{item_id}/submit")
def submit_shot(project_id: str, item_id: str):
    try:
        return studio_run.submit_shot(project_id, item_id)
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/sync-canvas")
def sync_canvas(project_id: str):
    try:
        return studio_run.sync_to_canvas(project_id)
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/readback")
def readback(project_id: str):
    try:
        return studio_run.readback_canvas(project_id)
    except StudioError as exc:
        raise _err(exc) from exc


@router.get("/api/studio/skills")
def list_skills():
    return {"skills": studio_skills.list_skills(),
            "variables": list(studio_skills.VARIABLES)}


@router.put("/api/studio/skills/{skill_id}")
def update_skill(skill_id: str, payload: dict = Body(default={})):
    try:
        skill = studio_skills.update_skill(skill_id, payload)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="没有这个 skill") from exc
    return {"skill": skill,
            "unknown_variables": studio_skills.unknown_variables(skill["template"])}


@router.post("/api/studio/skills/{skill_id}/reset")
def reset_skill(skill_id: str):
    try:
        return {"skill": studio_skills.reset_skill(skill_id)}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="没有这个 skill") from exc


@router.post("/api/studio/prompt-box/submit")
def prompt_box(payload: dict = Body(default={})):
    """一个提示词框：图/视频/音频模式 → 现有 gen 管线，参数胶囊透传。"""
    from . import gen_api
    mode = str(payload.get("mode") or "image")
    prompt = str(payload.get("prompt") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="先写一句提示词")
    defaults = {"image": "builtin/qwen21-turbo-t2i",
                "video": "builtin/h3-full-single",
                "audio": "builtin/audio-voiceclone-qwen3"}
    if mode not in defaults:
        raise HTTPException(status_code=400, detail=f"没有这个模式：{mode}")
    body = {"model_id": str(payload.get("model_id") or defaults[mode]),
            "prompt": prompt,
            "params": payload.get("params") or {},
            "refs": payload.get("refs") or []}
    try:
        return {"task": gen_api.submit(body), "mode": mode}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"生成提交失败：{exc}") from exc


@router.post("/api/studio/adapt")
def adapt(payload: dict = Body(default={})):
    """提示词适配预览：同一镜头在各模型下的组装结果。"""
    shot = payload.get("shot") or {}
    style = str(payload.get("style") or "")
    anchors = payload.get("anchors") or []
    return {"prompts": {m: studio_skills.adapt_prompt(m, shot, style, anchors)
                        for m in studio_store.MODELS}}


@router.get("/api/studio/by-canvas/{canvas_id}")
def by_canvas(canvas_id: str):
    """画布顶栏「返回创作台」判据：普通画布 404，顶栏不显示入口。"""
    row = studio_store.find_by_canvas(canvas_id)
    if row is None:
        raise HTTPException(status_code=404, detail="这张画布不属于创作台项目")
    return {"project": row, "url": f"/studio?project={row['id']}"}


@router.post("/api/studio/projects/{project_id}/queue")
def enqueue(project_id: str, payload: dict = Body(default={})):
    """入队：kind=asset 资产逐个/批量生图，kind=shot 分镜批量生成。"""
    try:
        return studio_queue.enqueue(
            project_id, str(payload.get("kind") or ""),
            payload.get("item_ids") or None,
            payload.get("concurrency"))
    except StudioError as exc:
        raise _err(exc) from exc


@router.get("/api/studio/projects/{project_id}/queue")
def queue_status(project_id: str):
    try:
        return studio_queue.queue_status(project_id)
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/queue/jobs/{job_id}/retry")
def retry_job(project_id: str, job_id: str):
    try:
        return studio_queue.retry_job(project_id, job_id)
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/topic-advice")
def topic_advice(project_id: str, payload: dict = Body(default={})):
    try:
        return studio_queue.topic_advice(
            project_id, str(payload.get("idea") or ""),
            str(payload.get("benchmark") or ""))
    except StudioError as exc:
        raise _err(exc) from exc


@router.get("/api/studio/projects/{project_id}/compose-list")
def compose_list(project_id: str):
    try:
        return studio_queue.compose_list(project_id)
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/compose-export")
def compose_export(project_id: str, payload: dict = Body(default={})):
    try:
        return studio_queue.compose_export(
            project_id, str(payload.get("format") or "text"))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/compose-run")
def compose_run(project_id: str):
    try:
        return studio_queue.compose_run(project_id)
    except StudioError as exc:
        raise _err(exc) from exc
