# -*- coding: utf-8 -*-
"""创作台阶段执行：文本阶段走现有助手通道，生成走现有 gen 管线，同步走画布存储。

无模型配置时明确报错（StudioError），绝不假成功。文本收集复用
agent_providers.stream（与 pipeline_runners 同一条路），纯文本关原生工具。
"""
from __future__ import annotations

import asyncio
import re
import uuid
from typing import Any

from . import agent_store, canvas_store, studio_skills, studio_store
from .agent_protocol import plain_text
from . import agent_providers as providers
from .studio_store import StudioError

TEXT_STAGES = ("script", "asset", "board", "qc")


def _pick_agent() -> tuple[dict[str, Any], str]:
    rows = agent_store.list_agents()
    if not rows:
        raise StudioError("还没有配置 AI 助手模型：先到 设置 → AI 助手 / 模型接入 "
                          "里加一个并填 Key，再回来跑这一阶段")
    agent = agent_store.get_agent(str(rows[0].get("id") or ""), raw=True)
    if not agent:
        raise StudioError("找不到可用的 AI 助手")
    models = providers.openai_http.models_of(agent)
    if not models:
        raise StudioError("这个助手还没填模型，没法跑文本阶段")
    return agent, models[0]


async def _collect(agent: dict[str, Any], prompt: str, model: str) -> str:
    chunks: list[str] = []
    async for chunk in providers.stream(agent, prompt, [], model, ""):
        text = plain_text(chunk)
        if text:
            chunks.append(text)
    return "".join(chunks)


def locks_text(project: dict[str, Any]) -> str:
    locks = project.get("locks") or {}
    return (f"题材={locks.get('genre')}；画幅={locks.get('aspect')}；"
            f"风格={locks.get('style')}；模型={locks.get('model')}；"
            f"段缝={locks.get('seam')}；目标时长={locks.get('duration_s')}秒；"
            f"素材来源={locks.get('source')}")


def style_text(project: dict[str, Any]) -> str:
    locks = project.get("locks") or {}
    base = str(locks.get("style_prompt") or locks.get("style") or "")
    skill = studio_skills.get_skill("style-lock")
    if skill and skill["enabled"] and base:
        return studio_skills.render(skill["template"], {"style": base})
    return base


def _stage_content(project: dict[str, Any], stage: str) -> str:
    return str(((project.get("stages") or {}).get(stage) or {}).get("content") or "")


def _asset_lines(project: dict[str, Any]) -> str:
    items = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    return "\n".join(f"{i.get('kind')} {i.get('name')}：{i.get('anchor') or i.get('desc') or ''}"
                     for i in items)


def build_prompt(project: dict[str, Any], stage: str) -> tuple[str, str]:
    skill = studio_skills.skill_for_stage(stage)
    if skill is None:
        raise StudioError(f"「{studio_store.STAGE_LABELS[stage]}」阶段的 skill 被停用了，"
                          "到 设置 → 创作台 Skills 里启用")
    upstream = {"script": "", "asset": _stage_content(project, "script"),
                "board": _stage_content(project, "script"),
                "qc": _stage_content(project, "board")}.get(stage, "")
    values = {"source": str(project.get("source_text") or ""),
              "locks": locks_text(project), "style": style_text(project),
              "upstream": upstream, "item": _asset_lines(project)}
    return skill["id"], studio_skills.render(skill["template"], values)


_ASSET_RE = re.compile(r"^[-*]\s*\[(角色|场景|道具)\]\s*([^|]+)\|([^|]*)\|(.*)$", re.M)
_BOARD_RE = re.compile(
    r"^镜\s*(\d+)\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*"
    r"([\d.]+)\s*(?:秒|s)?\s*(?:\|\s*资产[:：]\s*(.*))?$", re.M)


def parse_assets(text: str) -> list[dict[str, Any]]:
    items = []
    for kind, name, anchor, prompt in _ASSET_RE.findall(text or ""):
        items.append({"id": uuid.uuid4().hex[:10], "kind": kind,
                      "name": name.strip()[:60], "anchor": anchor.strip()[:300],
                      "desc": anchor.strip()[:300], "prompt": prompt.strip()[:1000],
                      "image_url": "", "node_id": ""})
    return items


def parse_board(text: str) -> list[dict[str, Any]]:
    items = []
    for no, scale, camera, action, dialogue, dur, assets in _BOARD_RE.findall(text or ""):
        try:
            seconds = max(1.0, min(60.0, float(dur)))
        except ValueError:
            seconds = 5.0
        items.append({"id": uuid.uuid4().hex[:10], "no": int(no),
                      "shot": scale.strip(), "camera": camera.strip(),
                      "action": action.strip()[:1000],
                      "dialogue": dialogue.strip()[:300],
                      "duration_s": seconds,
                      "asset_names": [a.strip() for a in re.split(r"[,，、]", assets or "")
                                      if a.strip()],
                      "prompt": "", "task_id": "", "output_url": "", "node_id": ""})
    items.sort(key=lambda i: i["no"])
    return items


def run_text_stage(project_id: str, stage: str) -> dict[str, Any]:
    if stage not in TEXT_STAGES:
        raise StudioError(f"这个阶段不是文本阶段：{stage}")
    project = studio_store.get_project(project_id)
    studio_store.require_runnable(project, stage)
    skill_id, prompt = build_prompt(project, stage)
    agent, model = _pick_agent()
    studio_store.stage_started(project_id, stage, skill_id)
    safe = dict(agent)
    safe["native_tools"] = False
    try:
        text = asyncio.run(_collect(safe, prompt, model))
    except providers.ProviderError as exc:
        studio_store.stage_finished(project_id, stage, error=f"模型调用失败：{exc}")
        raise StudioError(f"模型调用失败：{exc}", 502) from exc
    if not text.strip():
        studio_store.stage_finished(project_id, stage, error="模型没有返回内容")
        raise StudioError("模型没有返回内容", 502)
    items = None
    if stage == "asset":
        items = parse_assets(text)
    elif stage == "board":
        items = parse_board(text)
        _fill_board_prompts(project, items)
    return studio_store.stage_finished(project_id, stage, content=text, items=items)


def _anchors_for(project: dict[str, Any], names: list[str]) -> list[str]:
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    by_name = {str(a.get("name")): str(a.get("anchor") or "") for a in assets}
    return [by_name[n] for n in names if by_name.get(n)]


def _fill_board_prompts(project: dict[str, Any], items: list[dict[str, Any]]) -> None:
    model = str((project.get("locks") or {}).get("model") or "h3")
    for item in items:
        item["prompt"] = studio_skills.adapt_prompt(
            model, item, style_text(project),
            _anchors_for(project, item.get("asset_names") or []))


def run_auto(project_id: str) -> dict[str, Any]:
    """全自动：锁确认后依次跑文本阶段；生成阶段只组装提示词不自动烧卡。"""
    project = studio_store.get_project(project_id)
    if not (project.get("locks") or {}).get("confirmed"):
        raise StudioError("全自动也要先确认立项锁（生成前确认是硬门）")
    for stage in ("script", "asset", "board"):
        row = (project.get("stages") or {}).get(stage) or {}
        if row.get("status") == "done":
            continue
        project = run_text_stage(project_id, stage)
    return project


# ---------------------------------------------------------------- 生成与画布
def submit_shot(project_id: str, item_id: str) -> dict[str, Any]:
    """逐镜提交生成：走 /api/gen/tasks 同一条 gen_api.submit。"""
    from . import gen_api
    project = studio_store.get_project(project_id)
    studio_store.require_runnable(project, "generate")
    board = (project.get("stages") or {}).get("board") or {}
    item = next((i for i in board.get("items") or [] if i.get("id") == item_id), None)
    if item is None:
        raise StudioError("没有这个镜头", 404)
    if not item.get("prompt"):
        _fill_board_prompts(project, [item])
    model = str((project.get("locks") or {}).get("model") or "h3")
    template = {"h3": "builtin/h3-full-single", "seedance": "builtin/h3-full-single"}.get(model)
    payload: dict[str, Any] = {"prompt": item["prompt"],
                               "params": {"duration": item.get("duration_s") or 5,
                                          "aspect": (project.get("locks") or {}).get("aspect")}}
    if template:
        payload["model_id"] = template
    try:
        task = gen_api.submit(payload)
    except Exception as exc:  # GenError/ComfyError 都翻成人话，不假成功
        raise StudioError(f"生成提交失败：{exc}", 502) from exc
    item["task_id"] = str(task.get("id") or task.get("task_id") or "")
    studio_store.set_stage(project_id, "generate",
                           {"status": "draft", "content": board.get("content") or ""})
    _save_board_items(project_id, board.get("items") or [])
    return {"task": task, "item": item}


def _save_board_items(project_id: str, items: list) -> None:
    project = studio_store.get_project(project_id)
    content = ((project.get("stages") or {}).get("board") or {}).get("content") or ""
    studio_store.set_stage(project_id, "board",
                           {"content": content, "items": items, "status": "done"})


def sync_to_canvas(project_id: str) -> dict[str, Any]:
    """资产/分镜同步为画布节点（studioRef 映射，重复同步更新不复制）。"""
    project = studio_store.get_project(project_id)
    canvas_id = str(project.get("canvas_id") or "")
    if canvas_id:
        try:
            canvas = canvas_store.load_canvas(canvas_id)
        except Exception:
            canvas_id = ""
    if not canvas_id:
        canvas = canvas_store.new_canvas(title=f"{project['title']} · 创作台")
        canvas_id = canvas["id"]
        studio_store.update_project(project_id, {"canvas_id": canvas_id})
    nodes = canvas.setdefault("nodes", [])
    by_ref = {}
    for node in nodes:
        ref = node.get("studioRef") or {}
        if ref.get("project_id") == project_id:
            by_ref[(ref.get("stage"), ref.get("item_id"))] = node
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    board = ((project.get("stages") or {}).get("board") or {}).get("items") or []
    asset_node: dict[str, str] = {}
    for idx, item in enumerate(assets):
        node = by_ref.get(("asset", item["id"]))
        prompt = item.get("prompt") or item.get("desc") or item.get("name") or ""
        if node is None:
            node = {"id": uuid.uuid4().hex[:12], "type": "image", "nodeKind": "gen",
                    "x": 80, "y": 80 + idx * 300, "w": 332, "h": 260,
                    "title": f"{item.get('kind')} · {item.get('name')}",
                    "studioRef": {"project_id": project_id, "stage": "asset",
                                  "item_id": item["id"]}}
            nodes.append(node)
        node["prompt"] = prompt
        if item.get("image_url"):
            node["images"] = [{"url": item["image_url"]}]
        item["node_id"] = node["id"]
        asset_node[str(item.get("name"))] = node["id"]
    conns = canvas.setdefault("connections", [])
    have = {(c.get("from"), c.get("to")) for c in conns if isinstance(c, dict)}
    for idx, item in enumerate(board):
        node = by_ref.get(("board", item["id"]))
        if node is None:
            seg_id = uuid.uuid4().hex[:10]
            node = {"id": uuid.uuid4().hex[:12], "type": "minimax", "nodeKind": "gen",
                    "x": 560, "y": 80 + idx * 320, "w": 380, "h": 280,
                    "title": f"镜{item.get('no')}",
                    "segments": [{"id": seg_id, "prompt": item.get("prompt") or "",
                                  "refs": []}],
                    "selectedSegmentId": seg_id, "materials": [],
                    "studioRef": {"project_id": project_id, "stage": "board",
                                  "item_id": item["id"]}}
            nodes.append(node)
        if node.get("segments"):
            node["segments"][0]["prompt"] = item.get("prompt") or ""
        item["node_id"] = node["id"]
        for name in item.get("asset_names") or []:
            src = asset_node.get(name)
            if src and (src, node["id"]) not in have:
                conns.append({"id": uuid.uuid4().hex[:10], "from": src, "to": node["id"]})
                have.add((src, node["id"]))
    canvas_store.save_canvas(canvas)
    _save_items(project_id, "asset", assets)
    _save_board_items(project_id, board)
    return {"canvas_id": canvas_id, "asset_nodes": len(assets),
            "board_nodes": len(board), "url": f"/h3?id={canvas_id}"}


def _save_items(project_id: str, stage: str, items: list) -> None:
    project = studio_store.get_project(project_id)
    row = (project.get("stages") or {}).get(stage) or {}
    studio_store.set_stage(project_id, stage,
                           {"content": row.get("content") or "", "items": items,
                            "status": row.get("status") if row.get("status") in
                            ("done", "draft") else "draft"})


def readback_canvas(project_id: str) -> dict[str, Any]:
    """画布侧产物/状态回读到条目（按 studioRef 对账）。"""
    project = studio_store.get_project(project_id)
    canvas_id = str(project.get("canvas_id") or "")
    if not canvas_id:
        raise StudioError("还没同步到画布，先点「同步到画布」")
    canvas = canvas_store.load_canvas(canvas_id)
    found = {}
    for node in canvas.get("nodes") or []:
        ref = node.get("studioRef") or {}
        if ref.get("project_id") == project_id:
            found[(ref.get("stage"), ref.get("item_id"))] = node
    updated = 0
    for stage in ("asset", "board"):
        items = ((project.get("stages") or {}).get(stage) or {}).get("items") or []
        for item in items:
            node = found.get((stage, item.get("id")))
            if not node:
                continue
            url = _node_output_url(node)
            if url and url != item.get("output_url") and url != item.get("image_url"):
                item["output_url" if stage == "board" else "image_url"] = url
                updated += 1
        if items:
            _save_items(project_id, stage, items)
    return {"canvas_id": canvas_id, "matched": len(found), "updated": updated}


def _node_output_url(node: dict[str, Any]) -> str:
    for key in ("outputUrl", "output_url", "resultUrl", "url"):
        if node.get(key):
            return str(node[key])
    for seg in node.get("segments") or []:
        for key in ("outputUrl", "output_url", "resultUrl", "url"):
            if isinstance(seg, dict) and seg.get(key):
                return str(seg[key])
    images = node.get("images") or []
    if images and isinstance(images[0], dict) and images[0].get("url"):
        return str(images[0]["url"])
    return ""
