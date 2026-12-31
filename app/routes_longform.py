# -*- coding: utf-8 -*-
"""长视频 job 的 HTTP 接口：提交 / 查询 / 列表 / 取消 / 续跑。

全部薄封装 longform.py 的语义函数，状态与账目都在 job JSON 里——前端拿着
job id 轮询一个接口就能画出逐段进度，不需要第二套查询。
"""
from __future__ import annotations

import urllib.parse
from typing import Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, Response, UploadFile
from starlette.concurrency import run_in_threadpool

from . import longform, longform_locks, longform_preflight, longform_prompt, longform_range_preview, media, media_dedupe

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


def _gate_err(exc: longform.LongformError) -> HTTPException:
    """门控拦截 → 409 结构化 detail（锁/修订/缺前置/清单/质量警告）。"""
    lock_detail = longform_locks.gate_error_detail(exc)
    if lock_detail is not None:
        return HTTPException(status_code=409, detail=lock_detail)
    missing = getattr(exc, "missing_dependencies", None)
    if missing:
        return HTTPException(status_code=409, detail={
            "message": str(exc), "missing_dependencies": list(missing)})
    blockers = getattr(exc, "preflight_blockers", None)
    if blockers:
        return HTTPException(status_code=409, detail={
            "message": str(exc), "preflight_blockers": list(blockers),
            "preflight": getattr(exc, "preflight", None),
            "confirm_field": "confirm_preflight"})
    warnings = getattr(exc, "quality_warnings", None)
    if warnings:
        return HTTPException(status_code=409, detail={
            "message": str(exc), "quality_warnings": list(warnings),
            "stale_segments": list(getattr(exc, "stale_segments", None)
                                   or []),
            "confirm_field": "confirm_quality"})
    return _err(exc)


@router.post("/api/longform/jobs")
def create_job(payload: dict = Body(default={})):
    """提交一条长视频 job：audio + images + prompt + target_seconds(+count 可选)。

    服务端异步编排：分析 → 切盘 → 逐段生成（段1 独立 / 段2+ 锚点接续）→ 对齐合并。
    返回 job 视图（含 id），前端拿 id 轮询 GET /api/longform/jobs/{id}。
    """
    try:
        job = longform.create_job(payload)
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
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


@router.get("/api/longform/recipes")
def list_recipes():
    """可选长视频类型（新建节点菜单用）：数字人对口型 / 多参生视频 等配方声明。"""
    return {"recipes": longform.recipes()}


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
            payload.get("segments") or 6,
            provider=str(payload.get("provider") or ""),
            model=str(payload.get("model") or ""))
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


@router.post("/api/longform/plan")
async def plan_cut(payload: dict = Body(default={})):
    """排分镜（不建 job、不烧卡）：手动切点 / 自动闭口/气口 / 剧本镜头表 / AI 拆分。

    payload.script（节点统一提示词/导演稿）：先规则解析（时间码镜头表 > 镜头条目），
    抽不到镜头表时（没显式 ai=0）调 AI 助手按剧本拆镜头；AI 不可用则回退均分并在
    notes 里说明。返回段表带稳定 segmentId 与逐段提示词（可直接提交）。
    """
    payload = payload if isinstance(payload, dict) else {}
    try:
        out = await run_in_threadpool(longform.plan_job, payload)
    except longform.LongformError as exc:
        raise _err(exc) from exc
    ai_raw = payload.get("ai")
    ai_off = ai_raw is False or str(ai_raw).strip().lower() in ("0", "false", "no", "off")
    if out.get("need_ai") and not ai_off:
        from . import longform_ai
        try:
            ai_out = await longform_ai.plan_storyboard(payload)
        except longform_ai.AiPlanUnavailable as exc:
            out["notes"] = list(out.get("notes") or []) + [f"AI 分镜没成：{exc}，已按总时长均分"]
        else:
            if ai_out.get("segments"):
                out = ai_out
    out.pop("need_ai", None)
    from . import longform_plan
    longform_plan.ensure_segment_ids(out.get("segments") or [])
    return out


@router.post("/api/longform/restoryboard")
async def restoryboard(payload: dict = Body(default={})):
    """AI 重新分镜（不建 job、不烧卡）：原提示词 + 参考图/视频/音频 →
    保真分段 + seam 衔接计划。对白逐字、动作/表情关键词硬校验，
    AI 改动核心内容自动拒绝重写；未配 AI 明确 400 给快速配置入口。
    total_seconds 没填（≤0）不报 400：按提示词时长标记/对白估时/默认
    15s 推导，返回 total_seconds + total_seconds_source/detail 注明来源。"""
    from . import longform_restory
    try:
        return await longform_restory.restoryboard(payload or {})
    except longform_restory.RestoryUnavailable as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/api/longform/jobs/{job_id}/run")
def run_job(job_id: str, payload: dict = Body(default={})):
    """按范围执行已有 job：run_scope.mode=selected/pending/all + 稳定段 ID。

    锚点缺前置默认 409 并列出 missing_dependencies；显式 include_dependencies 才补跑。
    清单门控与主生成一致：目标段 preflight 有 blocker 时 409 带
    preflight_blockers，payload/run_scope 带 confirm_preflight=true 放行并记录。
    """
    try:
        job = longform.run_job(job_id, payload or {})
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"job": longform.job_summary(job)}


def _enrich_preflight_payload(payload: dict) -> dict:
    """清单入参补齐真值：job_id 带母带时长/段长上限/连续性模板/耗时样本，
    无 job 按配方补；payload 显式值优先。"""
    payload = dict(payload or {})
    job = None
    if str(payload.get("job_id") or "").strip():
        try:
            job = longform.load_job(str(payload["job_id"]).strip())
        except longform.LongformError:
            job = None
    if job is not None:
        if not longform_preflight.history_samples(
                payload.get("history_elapsed_s")):
            payload["history_elapsed_s"] = \
                longform.segment_elapsed_samples(job)
        # 母带时长/段长上限/连续性模板从 job 真值补齐（payload 显式值优先）
        payload.setdefault("master_seconds", longform._master_seconds(job))
        payload.setdefault("max_segment_seconds", longform._segment_max_seconds(job))
        payload.setdefault("continuity_enabled",
                           job.get("continuity_enabled", True) is not False)
        payload.setdefault("has_continuation_template",
                           bool((job.get("workflows") or {})
                                .get("continuations")))
        payload.setdefault("orchestration", job.get("orchestration") or "")
        payload.setdefault("canvas_id", job.get("canvas_id") or "")
        if not payload.get("recipe_changed"):
            payload["audio_mode"] = longform.job_audio_mode(job)
    else:
        # 无 job 时按配方补：段长上限/接续模板/整曲豁免与编排同口径
        spec = longform.recipe(str(payload.get("recipe_id") or ""))
        if spec.get("first_workflow"):
            payload.setdefault("orchestration",
                               spec.get("orchestration") or "")
            payload.setdefault("audio_mode", longform.audio_mode(spec))
            if "continuation_workflows" not in payload:
                payload.setdefault(
                    "has_continuation_template",
                    bool(spec.get("continuation_workflows")))
            fake_job = {"recipe_id": spec.get("id") or "",
                        "workflows": {
                            "first": payload.get("first_workflow")
                            or spec.get("first_workflow") or "",
                            "continuations":
                                payload.get("continuation_workflows")
                                or spec.get("continuation_workflows")
                                or []}}
            payload.setdefault("max_segment_seconds", longform._segment_max_seconds(fake_job))
    # 母带时长入参多落点：master_seconds / audio.duration
    audio = payload.get("audio") if isinstance(payload.get("audio"), dict) else {}
    if not payload.get("master_seconds") and audio.get("duration"):
        payload["master_seconds"] = audio["duration"]
    if payload.get("continuity_enabled") is None:
        payload.pop("continuity_enabled", None)
    return payload


@router.post("/api/longform/preflight")
def preflight(payload: dict = Body(default={})):
    """生成前清单（不建 job、不烧卡）：blockers 不修别生成，warnings 能跑但打折。

    payload: {segments, prompt, total_seconds, megapixels, audio_mode,
    post, refs, master_seconds/audio.duration, continuity_enabled,
    canvas_id, history_elapsed_s 或 job_id}；返回 {ok, blockers,
    warnings, stats, rows}。素材逐条验存在/类型（node:<id> 按画布
    当前素材解析，源删即 blocker）；段长上限仅按模板/配方显式契约校验。
    """
    payload = _enrich_preflight_payload(dict(payload or {}))
    resolve_job = {"canvas_id": str(payload.get("canvas_id") or "")}
    return longform_preflight.preflight(
        payload, resolve_file=media.resolve_local_media,
        resolve_ref=longform._resolve_ref_for_job(resolve_job))


@router.get("/api/longform/jobs/{job_id}/export")
def export_job(job_id: str, format: str = "md", style: str = "",
               speaker_prefix: Optional[bool] = None):
    """导出分镜清单/字幕下载：format=srt|ass|md|json。无台词导字幕明确 400。

    ASS 可带 style / speaker_prefix（1/0）query，与烧入设置同口径；
    不带时取 job.post 的字幕设置。"""
    fmt = str(format or "").strip().lower()
    if fmt not in ("srt", "ass", "md", "json"):
        raise HTTPException(status_code=400,
                            detail=f"导出格式「{format}」不合法，可选：srt/ass/md/json")
    try:
        job = longform.load_job(job_id)
    except longform.LongformError as exc:
        raise _err(exc, 404) from exc
    try:
        filename, content, media_type = longform.export_job(
            job, fmt, style=style or None, speaker_prefix=speaker_prefix)
    except longform.LongformError as exc:
        raise _err(exc) from exc
    # 中文文件名：RFC 5987 filename* 给现代浏览器，ASCII filename 兜底老客户端
    fallback = f"longform-{job_id[:8]}.{fmt}"
    disposition = (f'attachment; filename="{fallback}"; '
                   f"filename*=UTF-8''{urllib.parse.quote(filename)}")
    return Response(content=content, media_type=media_type,
                    headers={"Content-Disposition": disposition})


@router.post("/api/longform/jobs/{job_id}/pause")
def pause_job(job_id: str):
    try:
        job = longform.pause_job(job_id)
    except longform.LongformError as exc:
        raise _err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/cancel")
def cancel_job(job_id: str):
    try:
        job = longform.cancel_job(job_id)
    except longform.LongformError as exc:
        raise _err(exc, 404) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/resume")
def resume_job(job_id: str, payload: dict = Body(default={})):
    try:
        job = longform.resume_job(job_id, payload or {})
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.patch("/api/longform/jobs/{job_id}")
def edit_job(job_id: str, payload: dict = Body(default={})):
    """改导演稿（切点/段提示词/参考图/种子）：受影响段回 pending，不自动开烧。"""
    try:
        job = longform.edit_job(job_id, payload or {})
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/range-preview")
def range_preview(payload: dict = Body(default={})):
    try:
        pv = longform_range_preview.preview_from_payload(payload or {}, longform.load_job)
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"preview": pv}


@router.post("/api/longform/jobs/{job_id}/segment-locks")
def set_segment_locks(job_id: str, payload: dict = Body(default={})):
    try:
        job = longform.set_segment_locks(job_id, payload or {})
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/segments/{index}/rerun")
def rerun_segment(job_id: str, index: str, payload: dict = Body(default={})):
    """重烧单段（默认只本段）；payload.cascade=true 时本段及之后全烧。
    锚点缺前置/清单 blocker 时 409（missing_dependencies /
    preflight_blockers），confirm_preflight=true 放行清单。"""
    try:
        job = longform.rerun_segment(
            job_id, int(index), bool((payload or {}).get("cascade")),
            payload or {})
    except ValueError as exc:
        raise _err(longform.LongformError("段号不是数字")) from exc
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/post")
def set_post(job_id: str, payload: dict = Body(default={})):
    try:
        job = longform.set_post(job_id, payload or {})
    except longform.LongformError as exc:
        raise _err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/merge")
def merge_job(job_id: str, payload: dict = Body(default={})):
    payload = payload if isinstance(payload, dict) else {}
    confirm_quality = payload.get("confirm_quality",
                                  payload.get("confirmQuality"))
    if "post" in payload:
        post = payload.get("post")
    elif any(k in payload for k in ("bgm", "subtitle", "audio_policy")):
        post = {k: v for k, v in payload.items()
                if k not in ("confirm_quality", "confirmQuality")}
    else:
        post = None
    try:
        job = longform.merge_job(job_id, post=post,
                                 confirm_quality=bool(confirm_quality))
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/segments/{seg_ref}/version")
def switch_segment_version(job_id: str, seg_ref: str, payload: dict = Body(default={})):
    try:
        job = longform.switch_version(job_id, seg_ref, str((payload or {}).get("video_file") or ""))
    except longform.LongformError as exc:
        raise _gate_err(exc) from exc
    return {"job": longform.job_summary(job)}


@router.post("/api/longform/jobs/{job_id}/segments/{seg_ref}/ai-qc")
async def ai_qc_segment(job_id: str, seg_ref: str,
                        payload: dict = Body(default={})):
    """单段 AI 质检：成片抽首/中/尾 3 帧 + 参考图（最多 3 张）送已配
    AI vision，对照段提示词/对白查人物一致性/动作表情/乱字/人数/道具。

    seg_ref 认稳定 segmentId 或 1 起段号；body 可带 {provider, model}。
    结果落 segment.ai_qc={score,verdict,checks,issues,suggestion,model,
    checked_at,frames} 并返回 job summary（顶层另带 ai_qc 方便就地回填）。
    无成片/未配 AI/模型不能看图明确 400，不假成功。
    """
    try:
        job = await longform.ai_qc_segment(job_id, seg_ref, payload or {})
    except longform.LongformError as exc:
        raise _err(exc) from exc
    seg = longform._find_segment(job, seg_ref)  # noqa: SLF001 - 同编排层定位
    return {"job": longform.job_summary(job), "ai_qc": seg.get("ai_qc")}


# --------------------------------------------------------------------------- #
# 素材：内容判重上传 + 身份解析（画布接线 / 导演台选择 / 上传拖放共用）
# --------------------------------------------------------------------------- #

@router.post("/api/longform/assets/upload")
async def upload_asset(files: list[UploadFile] = File(default=[]),
                       file: Optional[UploadFile] = File(default=None),
                       canvas_id: str = Form(default="")):
    """长视频素材上传：SHA-256 内容判重，相同内容不同名复用已有持久文件。"""
    incoming = [x for x in (files or []) if x is not None]
    if file is not None:
        incoming.append(file)
    if not incoming:
        raise HTTPException(status_code=400, detail="没有收到文件")
    out = []
    for item in incoming:
        original = item.filename or "upload.bin"
        try:
            tmp, digest, size = await media_dedupe.stream_to_temp(item, original)
            row = await run_in_threadpool(media_dedupe.finalize_upload, tmp, original, digest, size)
        except media_dedupe.MediaError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        out.append(row)
    return {"files": out}

@router.post("/api/longform/media/resolve")
def resolve_media(payload: dict = Body(default={})):
    """素材 URL / 别名 → 规范媒体身份（存在性、越界、类型不符都给中文错误）。"""
    try:
        return {"media": media_dedupe.check_url(
            str((payload or {}).get("url") or ""), str((payload or {}).get("kind") or ""))}
    except media_dedupe.MediaError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
