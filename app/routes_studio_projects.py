# -*- coding: utf-8 -*-
"""AI 创作台 HTTP 门面：项目/锁/阶段/skills/同步/提示词框。

薄封装 studio_store / studio_run / studio_skills；同步盘 IO 与模型调用
一律普通 def（R7）。与既有 routes_studio（AI 应用发布）不是一回事。
"""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException
from fastapi.responses import StreamingResponse

from . import (studio_agent, studio_payload, studio_post, studio_preview,
               studio_queue, studio_run, studio_seam, studio_skills,
               studio_store, studio_voice)
from .studio_store import StudioError

router = APIRouter(tags=["studio"])


def _err(exc: StudioError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=str(exc))


def _ep_id(payload: dict | None = None, query: str = "") -> str | None:
    """episode_id 接受 payload 或 query，缺省 None=当前集。"""
    value = ""
    if isinstance(payload, dict):
        value = str(payload.get("episode_id") or "")
    return value or str(query or "") or None


def _truthy(value) -> bool:
    return value is True or str(value).strip().lower() in ("true", "1", "yes")


def _episodes_payload(project: dict) -> dict:
    return {"project": project,
            "episodes": studio_store.episodes_public(project),
            "active_episode_id": str(project.get("active_episode_id") or "")}


@router.get("/api/studio/bootstrap")
def studio_bootstrap():
    """工作台首屏数据：AI 助手列表、视频工坊技能包状态、画风预设、范例与技能分组。"""
    data = studio_agent.bootstrap_payload()
    data["style_presets"] = list(studio_preview.STYLE_PRESETS)
    return data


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
    return {"project": studio_seam.annotate(project),
            "missing_locks": studio_store.missing_locks(project)}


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
def set_stage(project_id: str, stage: str, payload: dict = Body(default={}),
              episode_id: str = ""):
    try:
        return {"project": studio_store.set_stage(
            project_id, stage, payload,
            episode_id=_ep_id(payload, episode_id))}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/stages/{stage}/run")
def run_stage(project_id: str, stage: str, payload: dict = Body(default={}),
              episode_id: str = ""):
    try:
        return {"project": studio_run.run_text_stage(
            project_id, stage,
            agent_id=str(payload.get("agent_id") or ""),
            model=str(payload.get("model") or ""),
            episode_id=_ep_id(payload, episode_id))}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/auto")
def run_auto(project_id: str, payload: dict = Body(default={}),
             episode_id: str = ""):
    try:
        return {"project": studio_run.run_auto(
            project_id,
            agent_id=str(payload.get("agent_id") or ""),
            model=str(payload.get("model") or ""),
            episode_id=_ep_id(payload, episode_id))}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/shots/{item_id}/submit")
def submit_shot(project_id: str, item_id: str,
                payload: dict = Body(default={}), episode_id: str = ""):
    try:
        # 逐镜提交直接走项目队列（与批量同一状态机）；不经 studio_run 转发，
        # 免得 run→queue 延迟 import 成环（import_lint 门禁）。
        return studio_queue.enqueue(
            project_id, "shot", [item_id],
            episode_id=_ep_id(payload, episode_id))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/sync-canvas")
def sync_canvas(project_id: str, payload: dict = Body(default={}),
                episode_id: str = ""):
    """同步到画布：payload 可带 target_canvas_id（已有画布）或
    create_new=true（新建）；都不带走当前绑定/自动新建旧口径。
    episode_id 指定同步哪一集分镜（缺省当前集），资产共享。"""
    try:
        return studio_run.sync_to_canvas(
            project_id,
            target_canvas_id=str(payload.get("target_canvas_id") or ""),
            create_new=bool(payload.get("create_new")),
            episode_id=_ep_id(payload, episode_id))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/readback")
def readback(project_id: str, payload: dict = Body(default={}),
             episode_id: str = ""):
    try:
        return studio_run.readback_canvas(
            project_id, episode_id=_ep_id(payload, episode_id))
    except StudioError as exc:
        raise _err(exc) from exc


@router.get("/api/studio/projects/{project_id}/episodes")
def list_episodes(project_id: str):
    try:
        return _episodes_payload(studio_store.get_project(project_id))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/episodes")
def create_episode(project_id: str, payload: dict = Body(default={})):
    try:
        project = studio_store.create_episode(
            project_id,
            title=str(payload.get("title") or ""),
            source_text=str(payload.get("source_text") or ""),
            duration_target_s=payload.get("duration_target_s"))
    except StudioError as exc:
        raise _err(exc) from exc
    data = _episodes_payload(project)
    data["episode"] = data["episodes"][-1] if data["episodes"] else None
    return data


@router.post("/api/studio/projects/{project_id}/episodes/reorder")
def reorder_episodes(project_id: str, payload: dict = Body(default={})):
    order = payload.get("order") or payload.get("order_ids") \
        or payload.get("ids") or []
    try:
        return _episodes_payload(
            studio_store.reorder_episodes(project_id, list(order)))
    except StudioError as exc:
        raise _err(exc) from exc


@router.put("/api/studio/projects/{project_id}/episodes/{episode_id}")
def update_episode(project_id: str, episode_id: str,
                   payload: dict = Body(default={})):
    try:
        project = studio_store.update_episode(project_id, episode_id, payload)
    except StudioError as exc:
        raise _err(exc) from exc
    data = _episodes_payload(project)
    data["episode"] = next(
        (e for e in data["episodes"] if str(e["id"]) == episode_id), None)
    return data


@router.delete("/api/studio/projects/{project_id}/episodes/{episode_id}")
def delete_episode(project_id: str, episode_id: str, confirm: str = "",
                   payload: dict = Body(default={})):
    try:
        project = studio_store.delete_episode(
            project_id, episode_id,
            confirm=_truthy(confirm) or _truthy(
                (payload or {}).get("confirm")))
    except StudioError as exc:
        raise _err(exc) from exc
    return _episodes_payload(project)


@router.post("/api/studio/projects/{project_id}/episodes/{episode_id}/activate")
def activate_episode(project_id: str, episode_id: str):
    try:
        project = studio_store.activate_episode(project_id, episode_id)
    except StudioError as exc:
        raise _err(exc) from exc
    data = _episodes_payload(project)
    data["episode"] = next(
        (e for e in data["episodes"] if str(e["id"]) == episode_id), None)
    return data


@router.post("/api/studio/projects/{project_id}/source/split")
def split_source(project_id: str, payload: dict = Body(default={})):
    """整本原文规则切分：mode=marker（行首标记）/paragraph（空行段落）。

    append=true 追加新集；append=false 仅单集无产物时整体替换。"""
    try:
        before = len(studio_store.get_project(project_id).get("episodes") or [])
        append = payload.get("append", True)
        project = studio_store.split_source(
            project_id,
            mode=str(payload.get("mode") or "marker"),
            marker=str(payload.get("marker") or ""),
            append=_truthy(append) if isinstance(append, str)
            else bool(append),
            paragraphs_per_episode=payload.get("paragraphs_per_episode") or 20)
    except StudioError as exc:
        raise _err(exc) from exc
    data = _episodes_payload(project)
    data["created"] = max(0, len(data["episodes"]) - before) \
        if _truthy(payload.get("append", True)) or \
        payload.get("append", True) is True else len(data["episodes"])
    return data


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


@router.post("/api/studio/film-draft")
def film_draft(payload: dict = Body(default={})):
    try:
        meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else None
        return {"draft": studio_run.film_draft(
            str(payload.get("skill") or ""), str(payload.get("text") or ""),
            agent_id=str(payload.get("agent_id") or ""),
            model=str(payload.get("model") or ""), meta=meta)}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/film-draft/stream")
async def film_draft_stream(payload: dict = Body(default={})):
    """视频工坊流式出稿（SSE）：支持用户自选 AI 助手（含本机 CLI 与外部 API）。"""
    meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else None
    gen = studio_agent.film_draft_sse(
        str(payload.get("skill") or ""), str(payload.get("text") or ""),
        agent_id=str(payload.get("agent_id") or ""),
        model=str(payload.get("model") or ""), meta=meta)
    return StreamingResponse(gen, media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache"})


@router.post("/api/studio/film-draft/to-canvas")
def film_draft_to_canvas(payload: dict = Body(default={})):
    """把工坊草稿一键铺成画布节点。"""
    try:
        return studio_agent.draft_to_canvas(
            str(payload.get("draft") or ""),
            title=str(payload.get("title") or ""),
            skill_id=str(payload.get("skill") or ""),
            canvas_id=str(payload.get("canvas_id") or ""),
            node_kind=str(payload.get("node_kind") or "auto"))
    except StudioError as exc:
        raise _err(exc) from exc


PROMPT_BOX_DEFAULTS = {"image": "builtin/qwen21-turbo-t2i",
                       "video": "builtin/h3-full-single",
                       "audio": "builtin/audio-voiceclone-qwen3"}
# 三个默认模板各自认的参数名（契约 standard 变量）：图只有画幅，
# 视频画幅+时长，音频克隆只有参考音槽（refs.audios），比例/时长都不收。
PROMPT_BOX_PARAMS = {"image": ("aspect_ratio",),
                     "video": ("aspect_ratio", "duration_seconds"),
                     "audio": ()}
# 旧前端发过的别名 → 契约名；只在默认模板时翻译，自选模型原样透传
PROMPT_BOX_ALIASES = {"aspect": "aspect_ratio", "duration": "duration_seconds"}


def _prompt_box_refs(mode: str, refs) -> dict:
    """参考素材归一成 gen 管线的分桶形态 {images|audios: [url]}。

    前端旧形态是 [{url}] 数组，管线只认 dict 分桶，数组会被静默丢掉。
    """
    if isinstance(refs, dict):
        out = {}
        for bucket in ("images", "videos", "audios"):
            rows = [str(r.get("url") if isinstance(r, dict) else r or "").strip()
                    for r in refs.get(bucket) or []]
            rows = [r for r in rows if r]
            if rows:
                out[bucket] = rows
        if refs.get("source_audio"):
            out["audios"] = [str(refs["source_audio"]).strip()]
        return out
    urls = [str(r.get("url") if isinstance(r, dict) else r or "").strip()
            for r in refs or []]
    urls = [u for u in urls if u]
    if not urls:
        return {}
    return {"audios" if mode == "audio" else "images": urls}


def prompt_box_body(payload: dict) -> dict:
    """首页大输入框 → gen 提交体。参数名对齐模板契约（QA P0）。

    音频默认模板是音色克隆，source_audio 必填且没有无参考可跑的
    音频模板，所以音频模式必须给参考音频，缺了在这里说清，不让
    用户撞模板的「不支持参数/缺少必填」。
    """
    mode = str(payload.get("mode") or "image")
    prompt = str(payload.get("prompt") or "").strip()
    if not prompt:
        raise StudioError("先写一句提示词")
    if mode not in PROMPT_BOX_DEFAULTS:
        raise StudioError(f"没有这个模式：{mode}")
    explicit = str(payload.get("model_id") or "").strip()
    params = dict(payload.get("params") or {})
    if not explicit:
        for old, new in PROMPT_BOX_ALIASES.items():
            if old in params and new not in params:
                params[new] = params.pop(old)
            else:
                params.pop(old, None)
        params = {k: v for k, v in params.items()
                  if k in PROMPT_BOX_PARAMS[mode] and v not in (None, "")}
    refs = _prompt_box_refs(mode, payload.get("refs"))
    if mode == "audio" and not explicit and not refs.get("audios"):
        raise StudioError("音频模式是音色克隆：先填参考音频 URL（必填），"
                          "它会用这条音色念你写的台词")
    body = {"model_id": explicit or PROMPT_BOX_DEFAULTS[mode],
            "prompt": prompt, "params": params}
    if refs:
        body["refs"] = refs
    return body


@router.post("/api/studio/prompt-box/submit")
def prompt_box(payload: dict = Body(default={})):
    """一个提示词框：图/视频/音频模式 → 现有 gen 管线。"""
    from . import gen_api
    try:
        body = prompt_box_body(payload)
    except StudioError as exc:
        raise _err(exc) from exc
    try:
        return {"task": gen_api.submit(body),
                "mode": str(payload.get("mode") or "image")}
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
def by_canvas(canvas_id: str, optional: bool = False):
    """画布顶栏「返回创作台」判据：普通画布默认 404；带 optional=1 时回 200 空对象免控制台红字。

    双项目同画布时 projects 列全部项目（顶栏出选择菜单）；
    project/url 保留首个项目，兼容旧前端。
    """
    rows = studio_store.find_all_by_canvas(canvas_id)
    if not rows:
        if optional:
            return {"project": None, "projects": [], "url": ""}
        raise HTTPException(status_code=404, detail="这张画布不属于创作台项目")
    projects = [dict(r, url=f"/studio?project={r['id']}") for r in rows]
    return {"project": projects[0], "projects": projects,
            "url": projects[0]["url"]}


@router.post("/api/studio/projects/{project_id}/queue")
def enqueue(project_id: str, payload: dict = Body(default={}),
            episode_id: str = ""):
    """入队：kind=asset 资产逐个/批量生图，kind=shot 分镜批量生成。"""
    try:
        return studio_queue.enqueue(
            project_id, str(payload.get("kind") or ""),
            payload.get("item_ids") or None,
            payload.get("concurrency"),
            episode_id=_ep_id(payload, episode_id))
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
            str(payload.get("benchmark") or ""),
            agent_id=str(payload.get("agent_id") or ""),
            model=str(payload.get("model") or ""))
    except StudioError as exc:
        raise _err(exc) from exc


@router.get("/api/studio/projects/{project_id}/compose-list")
def compose_list(project_id: str, episode_id: str = ""):
    try:
        return studio_queue.compose_list(
            project_id, episode_id=_ep_id(None, episode_id))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/compose-export")
def compose_export(project_id: str, payload: dict = Body(default={}),
                   episode_id: str = ""):
    try:
        return studio_queue.compose_export(
            project_id, str(payload.get("format") or "text"),
            episode_id=_ep_id(payload, episode_id))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/script/draft")
def draft_script(project_id: str, payload: dict = Body(default={}),
                 episode_id: str = ""):
    """步骤 1：直接由想法/小说/原文起稿分场剧本，不强制先填完画风与模型。"""
    try:
        return {"project": studio_preview.draft_script(
            project_id,
            agent_id=str(payload.get("agent_id") or ""),
            model=str(payload.get("model") or ""),
            episode_id=_ep_id(payload, episode_id))}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/assets/{item_id}/prompt-preview")
def preview_asset_prompt(project_id: str, item_id: str, payload: dict = Body(default={})):
    """预览某条资产当前板式下实际送往生图模型的完整提示词与参数。"""
    try:
        project = studio_store.get_project(project_id)
        items = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
        item = next((i for i in items if i.get("id") == item_id), None)
        if item is None:
            raise StudioError("没有这条资产", 404)
        merged = {**item, **(payload if isinstance(payload, dict) else {})}
        req = studio_payload.asset_payload(project, merged)
        return {"prompt": req.get("prompt") or "", "params": req.get("params") or {},
                "model_id": req.get("model_id") or ""}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/preview-grid")
def submit_preview_grid(project_id: str, payload: dict = Body(default={})):
    """步骤 3 下半段：垫入已出主角与场景资产图做关键帧/九宫格定调试拍。"""
    try:
        refs = payload.get("ref_asset_ids") if isinstance(payload.get("ref_asset_ids"), list) else None
        return studio_preview.submit_preview_grid(
            project_id,
            custom_prompt=str(payload.get("prompt") or ""),
            mode=str(payload.get("mode") or "single"),
            ref_asset_ids=refs)
    except StudioError as exc:
        raise _err(exc) from exc


@router.get("/api/studio/projects/{project_id}/preview-grid")
def poll_preview_grid(project_id: str):
    try:
        return {"preview_grid": studio_preview.poll_preview_grid(project_id)}
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/preview-grid/{preview_id}/approve")
def approve_preview_grid(project_id: str, preview_id: str, payload: dict = Body(default={})):
    try:
        return {"preview_grid": studio_preview.approve_preview_grid(
            project_id, preview_id, approved=bool(payload.get("approved", True)))}
    except StudioError as exc:
        raise _err(exc) from exc


@router.put("/api/studio/projects/{project_id}/assets/{asset_id}/voice")
def set_asset_voice(project_id: str, asset_id: str,
                    payload: dict = Body(default={})):
    """角色音色绑定：asset_id="narration" 为旁白；ref_audio 空=解绑。

    body {ref_audio, template, params}，template 缺省音色克隆模板。"""
    try:
        return studio_voice.set_voice(project_id, asset_id, payload)
    except StudioError as exc:
        raise _err(exc) from exc


@router.get("/api/studio/projects/{project_id}/dialogue")
def dialogue_list(project_id: str, episode_id: str = ""):
    """本集对白清单：拆条/估时/超长/绑定与配音状态（缺省当前集）。"""
    try:
        project = studio_store.get_project(project_id)
        return studio_voice.dialogue_list(
            project, episode_id=_ep_id(None, episode_id))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/dialogue/enqueue")
def dialogue_enqueue(project_id: str, payload: dict = Body(default={}),
                     episode_id: str = ""):
    """对白配音入队：body {episode_id, item_ids?, force?}。

    未绑音色的说话人列名拦截，不静默用默认声；返回 queue_status + created。"""
    try:
        return studio_queue.enqueue_dialogue(
            project_id, episode_id=_ep_id(payload, episode_id),
            item_ids=payload.get("item_ids") or None,
            force=_truthy(payload.get("force"))
            if isinstance(payload.get("force"), str)
            else bool(payload.get("force")),
            concurrency=payload.get("concurrency"))
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/subtitle-export")
def subtitle_export(project_id: str, payload: dict = Body(default={}),
                    episode_id: str = ""):
    """导出本集字幕 SRT/ASS；body {format,episode_id,speaker_prefix,style}。

    无对白明确报错，不产空文件。"""
    try:
        return studio_post.export_subtitles(
            project_id, fmt=payload.get("format") or "srt",
            episode_id=_ep_id(payload, episode_id),
            speaker_prefix=_truthy(payload.get("speaker_prefix")),
            style=payload.get("style"))
    except StudioError as exc:
        raise _err(exc) from exc


@router.put("/api/studio/projects/{project_id}/episodes/{episode_id}/bgm")
def set_episode_bgm(project_id: str, episode_id: str,
                    payload: dict = Body(default={})):
    """集级 BGM：body {file,volume,loop,fade_in,fade_out}，file 空清除。

    只收上传/资产库路径，不收 URL。"""
    try:
        return studio_post.set_bgm(project_id, episode_id, payload)
    except StudioError as exc:
        raise _err(exc) from exc


@router.post("/api/studio/projects/{project_id}/compose-run")
def compose_run(project_id: str, payload: dict = Body(default={}),
                episode_id: str = ""):
    """真拼接；body 可带 audio_policy=keep|duck|mute（缺省 duck）、
    subtitle_burn/subtitle_style/speaker_prefix（烧字幕，无对白报错）；
    集上设了 BGM 自动混入。"""
    try:
        return studio_queue.compose_run(
            project_id, episode_id=_ep_id(payload, episode_id),
            audio_policy=payload.get("audio_policy"),
            subtitle_burn=_truthy(payload.get("subtitle_burn")),
            subtitle_style=payload.get("subtitle_style"),
            speaker_prefix=_truthy(payload.get("speaker_prefix")))
    except StudioError as exc:
        raise _err(exc) from exc
