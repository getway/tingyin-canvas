# -*- coding: utf-8 -*-
"""创作台首步剧本起稿、关键镜头九宫格试拍与示例项目。

与 studio_queue / studio_run 保持单向依赖，不引入新的循环导入（R11）。
"""
from __future__ import annotations

import asyncio
import time
import uuid
from typing import Any

from . import (agent_providers as providers, gen_api, studio_agent,
               studio_gates, studio_payload, studio_skills, studio_store,
               tasks)
from .agent_protocol import plain_text
from .studio_store import StudioError

STYLE_PRESETS: tuple[dict[str, str], ...] = (
    {"id": "cinema-real", "name": "电影写实", "genre": "都市剧情",
     "prompt": "35mm 电影胶片实拍质感，自然光影，克制景深，真实皮肤与布料纹理，映画级调色"},
    {"id": "anime-jp", "name": "日系电影动画", "genre": "奇幻治愈",
     "prompt": "剧场版日系动画，细腻赛璐珞线稿，通透光影层次，高饱和天空与温暖逆光"},
    {"id": "guofeng", "name": "国风仙侠", "genre": "古装仙侠",
     "prompt": "东方古风电影质感，水墨意境与写实材质融合，云雾层次，汉服织锦细节，暖冷对比光"},
    {"id": "cyber-neon", "name": "赛博霓虹", "genre": "科幻悬疑",
     "prompt": "赛博朋克雨夜都市，霓虹青紫与暖橙反射在湿润路面，体积雾，电影广角镜头"},
    {"id": "film-vintage", "name": "胶片文艺", "genre": "文艺短片",
     "prompt": "复古 16mm 胶片颗粒，柔和窗光，低饱和暖黄与墨绿影调，安静叙事构图"},
    {"id": "3d-stylized", "name": "3D 动画电影", "genre": "奇幻冒险",
     "prompt": "高质量 3D 风格化动画电影渲染，次表面散射皮肤，精致微型道具，戏剧性体积光"},
)


async def _collect_text(agent: dict[str, Any], prompt: str, model: str) -> str:
    chunks: list[str] = []
    async for chunk in providers.stream(agent, prompt, [], model, ""):
        piece = plain_text(chunk)
        if piece:
            chunks.append(piece)
    return "".join(chunks)


def draft_script(project_id: str, agent_id: str = "", model: str = "",
                 episode_id: str | None = None) -> dict[str, Any]:
    """步骤 1：由当前集（或指定集）原文起稿分场剧本，不强制先填完锁。"""
    project = studio_store.get_project(project_id)
    ep = studio_store.get_episode(project, episode_id)
    ep_id = str(ep["id"])
    source = str(ep.get("source_text") or "").strip()
    if not source and len(project.get("episodes") or []) <= 1:
        source = str(project.get("source_text") or "").strip()
    if not source:
        raise StudioError("先给这一集填原文（想法/小说片段/剧本），再生成分场剧本")
    skill = studio_skills.skill_for_stage("script")
    if skill is None:
        raise StudioError("「剧本」阶段的 skill 被停用了，请到 Skills 管理中启用")
    locks = project.get("locks") or {}
    brief_locks = (f"题材={locks.get('genre') or '按原文自然判断'}；"
                   f"目标时长={ep.get('duration_target_s') or locks.get('duration_s') or 60}秒；"
                   f"单镜参考时长={locks.get('shot_duration_s') or 6}秒")
    prompt = studio_skills.render(skill["template"], {
        "source": source, "locks": brief_locks,
        "style": str(locks.get("style") or ""), "upstream": "", "item": "",
    })
    agent, resolved = studio_agent.pick_agent(agent_id, model)
    studio_store.stage_started(project_id, "script", skill["id"],
                               episode_id=ep_id)
    safe = {**agent, "native_tools": False}
    text = ""
    issues: list[str] = []
    for attempt in range(3):
        ask = prompt if attempt == 0 else (
            prompt + "\n\n【请修正以下问题后重新输出完整分场剧本】\n"
            + "\n".join(f"- {i}" for i in issues) + "\n【上一稿】\n" + text)
        try:
            text = asyncio.run(_collect_text(safe, ask, resolved))
        except providers.ProviderError as exc:
            studio_store.stage_finished(project_id, "script",
                                        error=f"模型调用失败：{exc}",
                                        episode_id=ep_id)
            raise StudioError(f"模型调用失败：{exc}", 502) from exc
        if not text.strip():
            studio_store.stage_finished(project_id, "script",
                                        error="模型没有返回剧本内容",
                                        episode_id=ep_id)
            raise StudioError("模型没有返回剧本内容", 502)
        issues = studio_gates.script_issues(text)
        if not issues:
            break
    if issues:
        # 不丢草稿：即便格式略有偏差也保留草稿供用户微调，避免白跑
        return studio_store.set_stage(project_id, "script",
                                      {"content": text.strip(), "status": "draft"},
                                      episode_id=ep_id)
    return studio_store.stage_finished(project_id, "script",
                                       content=text.strip(), episode_id=ep_id)


def build_grid_prompt(project: dict[str, Any], custom_prompt: str = "",
                      mode: str = "grid9") -> str:
    """组装关键镜头九宫格 / 风格试拍提示词（结合剧本、画风与已提取资产锚点）。"""
    if custom_prompt.strip():
        return custom_prompt.strip()
    locks = project.get("locks") or {}
    style = str(locks.get("style_prompt") or locks.get("style") or "电影写实质感").strip()
    genre = str(locks.get("genre") or "").strip()
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    asset_brief = "；".join(
        f"{a.get('kind')}「{a.get('name')}」({a.get('anchor') or a.get('desc') or ''})"
        for a in assets[:6]
    )
    ep = studio_store.get_episode(project)
    script_text = str(studio_store.stage_row(project, "script")
                      .get("content") or "").strip()
    story = (script_text or str(ep.get("source_text") or "")
             or str(project.get("source_text") or "")).replace("\n", " ")[:360]
    head = ("3x3 电影分镜九宫格故事板，9 个连续关键镜头排列在整齐的 3 行 3 列画格中，"
            "展示同一故事的开场建景、主角特写、关键道具、动作冲突、情绪高潮与结尾定格，"
            "全图人物长相服装与光影色调严格统一，无文字水印"
            if mode == "grid9"
            else "单幅电影关键帧样片，展示主角在核心场景中的戏剧瞬间与整体光影色调，无文字水印")
    parts = [head]
    if genre:
        parts.append(f"题材：{genre}")
    if style:
        parts.append(f"画面风格：{style}")
    if asset_brief:
        parts.append(f"核心资产与外观锚点：{asset_brief}")
    if story:
        parts.append(f"剧情片段：{story}")
    return "。".join(parts)


def _asset_preview_url(item: dict[str, Any]) -> str:
    for v in ("sheet", "front", "wide", "face", "single"):
        u = studio_gates.view_url(item, v)
        if u:
            return u
    return str(item.get("image_url") or "")


def _collect_preview_refs(project: dict[str, Any],
                          ref_asset_ids: list[str] | None = None) -> list[dict[str, str]]:
    """收集用于垫图试拍的已出资产图（优先主角与场景）。"""
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    wanted = {str(x) for x in (ref_asset_ids or []) if x}
    order = {"角色": 0, "场景": 1, "道具": 2}
    ordered = sorted(assets, key=lambda a: order.get(str(a.get("kind") or ""), 3))
    out: list[dict[str, str]] = []
    for a in ordered:
        if wanted and str(a.get("id") or "") not in wanted:
            continue
        url = _asset_preview_url(a)
        if url:
            out.append({"id": str(a.get("id") or ""), "name": str(a.get("name") or ""),
                        "kind": str(a.get("kind") or ""), "url": url})
        if len(out) >= 4:
            break
    return out


def submit_preview_grid(project_id: str, custom_prompt: str = "",
                        mode: str = "single",
                        ref_asset_ids: list[str] | None = None) -> dict[str, Any]:
    """垫入已出的主角与场景资产图进行关键帧/九宫格定调试拍（无图时退回纯文生图）。"""
    project = studio_store.get_project(project_id)
    locks = project.get("locks") or {}
    refs = _collect_preview_refs(project, ref_asset_ids)
    prompt = build_grid_prompt(project, custom_prompt, mode)
    aspect = str(locks.get("aspect") or "16:9")
    mp = {"720p": 0.7, "1080p": 1.0, "2k": 1.5}.get(str(locks.get("quality") or "1080p"), 1.0)
    if refs:
        decl = "、".join(f"图{i + 1}={r['kind']}「{r['name']}」" for i, r in enumerate(refs))
        prompt = (f"严格参照参考图（{decl}），保持主角五官发型服装与场景空间结构完全一致，"
                  f"将参考图中的主角自然置入参考场景中，单镜成片实拍质感（禁止把参考图三视图或五宫格分格带进画面）。{prompt}")
        payload: dict[str, Any] = {
            "model_id": "builtin/qwen21-turbo-edit",
            "prompt": prompt,
            "refs": {"images": [r["url"] for r in refs]},
            "params": {"megapixels": mp},
        }
    else:
        payload = {
            "model_id": "builtin/qwen21-turbo-t2i",
            "prompt": prompt,
            "params": {"aspect_ratio": aspect, "megapixels": mp},
        }
    try:
        task = gen_api.submit(payload)
    except Exception as exc:
        raise StudioError(f"试拍提交失败：{exc}", 502) from exc
    tid = str(task.get("id") or task.get("task_id") or "")
    entry = {
        "id": uuid.uuid4().hex[:10],
        "mode": "grid9" if mode == "grid9" else "single",
        "task_id": tid,
        "prompt": prompt,
        "used_refs": [f"{r['kind']}·{r['name']}" for r in refs],
        "url": "",
        "status": "running" if tid else "failed",
        "approved": False,
        "error": "" if tid else "未返回任务编号",
        "created_at": int(time.time() * 1000),
    }

    def apply(p: dict[str, Any]) -> None:
        rows = p.setdefault("preview_grid", [])
        rows.insert(0, entry)
        del rows[12:]

    updated = studio_store.mutate(project_id, apply)
    return {"entry": entry, "preview_grid": updated.get("preview_grid") or []}


def poll_preview_grid(project_id: str) -> list[dict[str, Any]]:
    """轮询并回填运行中的九宫格/风格试拍任务结果。"""
    project = studio_store.get_project(project_id)
    rows = list(project.get("preview_grid") or [])
    updates: dict[str, dict[str, Any]] = {}
    for row in rows:
        if row.get("status") not in ("running", "waiting") or not row.get("task_id"):
            continue
        t = tasks.get(str(row["task_id"]))
        if t is None:
            updates[row["id"]] = {"status": "failed", "error": "任务记录已过期"}
            continue
        st = str(t.get("status") or "")
        if st == "succeeded":
            url = studio_payload.task_output_url(t, "asset")
            updates[row["id"]] = {"status": "done" if url else "failed",
                                  "url": url, "error": "" if url else "任务完成但未返回图片"}
        elif st in ("failed", "canceled", "cancelled"):
            updates[row["id"]] = {"status": "failed",
                                  "error": str(t.get("error") or "生成失败")[:300]}
    if updates:
        def apply(p: dict[str, Any]) -> None:
            for item in p.get("preview_grid") or []:
                patch = updates.get(item.get("id"))
                if patch:
                    item.update(patch)
        project = studio_store.mutate(project_id, apply)
    return list(project.get("preview_grid") or [])


def approve_preview_grid(project_id: str, preview_id: str,
                         approved: bool = True) -> list[dict[str, Any]]:
    """标记某张九宫格/风格试拍为已确认（符合预期）。"""
    def apply(p: dict[str, Any]) -> None:
        hit = False
        for item in p.get("preview_grid") or []:
            if item.get("id") == preview_id:
                item["approved"] = bool(approved)
                hit = True
        if not hit:
            raise StudioError("没有这条试拍记录", 404)
    project = studio_store.mutate(project_id, apply)
    return list(project.get("preview_grid") or [])
