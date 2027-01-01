# -*- coding: utf-8 -*-
"""创作台阶段执行：文本阶段走现有助手通道，生成走现有 gen 管线，同步走画布存储。

无模型配置时明确报错（StudioError），绝不假成功。文本收集复用
agent_providers.stream（与 pipeline_runners 同一条路），纯文本关原生工具。
"""
from __future__ import annotations

import asyncio
import re
import threading
import time
import uuid
from typing import Any

from . import (agent_store, canvas_store, film_lab, studio_agent,
               studio_canvas_layout, studio_gates, studio_skills, studio_store)
from .agent_protocol import plain_text
from . import agent_providers as providers
from .studio_store import StudioError

TEXT_STAGES = ("script", "asset", "board", "qc")


def _pick_agent(agent_id: str = "", model: str = "") -> tuple[dict[str, Any], str]:
    return studio_agent.pick_agent(agent_id, model)


async def _collect(agent: dict[str, Any], prompt: str, model: str) -> str:
    chunks: list[str] = []
    async for chunk in providers.stream(agent, prompt, [], model, ""):
        text = plain_text(chunk)
        if text:
            chunks.append(text)
    return "".join(chunks)


def film_draft(skill_id: str, text: str, agent_id: str = "", model: str = "",
               meta: dict[str, Any] | None = None) -> str:
    """仅处理用户明确送出的文字，不拼项目数据、参考链接或历史。"""
    _, prompt = studio_agent.build_film_prompt(skill_id, text, meta)
    agent, resolved = _pick_agent(agent_id, model) if (agent_id or model) else _pick_agent()
    try:
        draft = asyncio.run(_collect({**agent, "native_tools": False}, prompt, resolved))
    except providers.ProviderError as exc:
        raise StudioError("文字模型调用失败，请检查助手模型配置和服务状态", 502) from exc
    if not draft.strip():
        raise StudioError("模型没有返回草稿，请检查素材或模型配置", 502)
    return draft.strip()


def locks_text(project: dict[str, Any],
               episode_id: str | None = None) -> str:
    locks = project.get("locks") or {}
    ep = studio_store.get_episode(project, episode_id)
    return (f"题材={locks.get('genre')}；画幅={locks.get('aspect')}；"
            f"画质={locks.get('quality') or '1080p'}；"
            f"单镜默认时长={locks.get('shot_duration_s') or 6}秒；"
            f"风格={locks.get('style')}；模型={locks.get('model')}；"
            f"段缝={locks.get('seam')}；"
            f"目标时长={ep.get('duration_target_s') or locks.get('duration_s')}秒"
            f"（第{ep.get('no')}集）；"
            f"镜数上限={studio_gates.max_shots(project, str(ep['id']))}；"
            f"素材来源={locks.get('source')}")


def style_text(project: dict[str, Any]) -> str:
    locks = project.get("locks") or {}
    base = str(locks.get("style_prompt") or locks.get("style") or "")
    skill = studio_skills.get_skill("style-lock")
    if skill and skill["enabled"] and base:
        return studio_skills.render(skill["template"], {"style": base})
    return base


def _stage_content(project: dict[str, Any], stage: str,
                   episode_id: str | None = None) -> str:
    return str(studio_store.stage_row(project, stage, episode_id)
               .get("content") or "")


def _asset_lines(project: dict[str, Any]) -> str:
    items = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    return "\n".join(f"{i.get('kind')} {i.get('name')}：{i.get('anchor') or i.get('desc') or ''}"
                     for i in items)


def build_prompt(project: dict[str, Any], stage: str,
                 episode_id: str | None = None) -> tuple[str, str]:
    """组装文本阶段提示词（按集）：script 用集原文，board 用集剧本，
    qc 用集分镜，asset 用当前集（或指定集）剧本提取共享资产。"""
    skill = studio_skills.skill_for_stage(stage)
    if skill is None:
        raise StudioError(f"「{studio_store.STAGE_LABELS[stage]}」阶段的 skill 被停用了，"
                          "到 设置 → 创作台 Skills 里启用")
    ep = studio_store.get_episode(project, episode_id)
    ep_id = str(ep["id"])
    upstream = {"script": "", "asset": _stage_content(project, "script", ep_id),
                "board": _stage_content(project, "script", ep_id),
                "qc": _stage_content(project, "board", ep_id)}.get(stage, "")
    source = str(ep.get("source_text") or "")
    if not source.strip() and len(project.get("episodes") or []) <= 1:
        source = str(project.get("source_text") or "")
    values = {"source": source,
              "locks": locks_text(project, ep_id), "style": style_text(project),
              "upstream": upstream, "item": _asset_lines(project)}
    prompt = studio_skills.render(skill["template"], values)
    rules = genre_rules(project)
    if rules:
        prompt += "\n\n" + rules
    return skill["id"], prompt


_ASSET_RE = re.compile(r"^[-*]\s*\[(角色|场景|道具)\]\s*([^|]+)\|([^|]*)\|(.*)$", re.M)
# 新格式 9 段：镜N|景别|运镜|站位|动作起→动作止|段缝|台词|时长|资产:..
_BOARD_RE = re.compile(
    r"^镜\s*(\d+)\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*"
    r"([^|]*)\|\s*([^|]*)\|\s*([\d.]+)\s*(?:秒|s)?\s*"
    r"(?:\|\s*资产[:：]\s*(.*))?$", re.M)
# 旧格式 7 段（存量项目兼容解析；结构化字段为空，生成门会拦并提示重跑分镜）
_BOARD_OLD_RE = re.compile(
    r"^镜\s*(\d+)\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*"
    r"([\d.]+)\s*(?:秒|s)?\s*(?:\|\s*资产[:：]\s*(.*))?$", re.M)


def _default_sheet_mode(kind: str) -> str:
    return {"角色": "sheet3", "场景": "master", "道具": "single"}.get(kind, "single")


def parse_assets(text: str) -> list[dict[str, Any]]:
    items = []
    for kind, name, anchor, prompt in _ASSET_RE.findall(text or ""):
        mode = _default_sheet_mode(kind)
        req = ("sheet",) if mode in studio_gates.SINGLE_SHEET_MODES else studio_gates.required_views(kind)
        seed = (int(uuid.uuid4().hex[:6], 16) % 899999) + 100000
        items.append({"id": uuid.uuid4().hex[:10], "kind": kind,
                      "name": name.strip()[:60], "anchor": anchor.strip()[:300],
                      "desc": anchor.strip()[:300], "prompt": prompt.strip()[:1000],
                      "sheet_mode": mode, "seed": seed,
                      "image_url": "", "node_id": "",
                      "views": {v: {"url": "", "status": ""} for v in req}})
    return items


def _board_item(no, scale, camera, blocking, action, seam, dialogue,
                dur, assets) -> dict[str, Any]:
    try:
        seconds = max(1.0, min(60.0, float(dur)))
    except ValueError:
        seconds = 5.0
    start, _, end = action.partition("→")
    if not end:
        start, _, end = action.partition("->")
    return {"id": uuid.uuid4().hex[:10], "no": int(no),
            "shot": scale.strip(), "camera": camera.strip(),
            "blocking": blocking.strip()[:300],
            "action": action.strip()[:1000],
            "action_start": start.strip()[:500],
            "action_end": (end or start).strip()[:500],
            "seam": seam.strip()[:300],
            "dialogue": dialogue.strip()[:300],
            "duration_s": seconds,
            "asset_names": [a.strip() for a in re.split(r"[,，、]", assets or "")
                            if a.strip()],
            "prompt": "", "task_id": "", "output_url": "", "node_id": ""}


def parse_board(text: str) -> list[dict[str, Any]]:
    items = [_board_item(*row) for row in _BOARD_RE.findall(text or "")]
    if not items:
        items = [_board_item(no, scale, camera, "", action, "", dialogue,
                             dur, assets)
                 for no, scale, camera, action, dialogue, dur, assets
                 in _BOARD_OLD_RE.findall(text or "")]
    items.sort(key=lambda i: i["no"])
    return items


def run_text_stage(project_id: str, stage: str,
                   agent_id: str = "", model: str = "",
                   episode_id: str | None = None) -> dict[str, Any]:
    if stage not in TEXT_STAGES:
        raise StudioError(f"这个阶段不是文本阶段：{stage}")
    project = studio_store.get_project(project_id)
    ep = studio_store.get_episode(project, episode_id)  # 不存在 404
    ep_id = str(ep["id"])
    studio_store.require_runnable(project, stage, ep_id)
    skill_id, prompt = build_prompt(project, stage, ep_id)
    agent, resolved = _pick_agent(agent_id, model) if (agent_id or model) else _pick_agent()
    studio_store.stage_started(project_id, stage, skill_id, episode_id=ep_id)
    safe = dict(agent)
    safe["native_tools"] = False
    # 机器硬门：剧本自检 / 分镜结构化+质检前置，不合格打回重写（最多 2 次）
    issues: list[str] = []
    text, items = "", None
    for attempt in range(3):
        ask = prompt if attempt == 0 else (
            prompt + "\n\n【上一稿被机器质检打回，逐项修正后重新输出完整稿】\n"
            + "\n".join(f"- {i}" for i in issues)
            + "\n【上一稿】\n" + text)
        try:
            text = asyncio.run(_collect(safe, ask, resolved))
        except providers.ProviderError as exc:
            studio_store.stage_finished(
                project_id, stage, error=f"模型调用失败：{exc}",
                episode_id=ep_id)
            raise StudioError(f"模型调用失败：{exc}", 502) from exc
        if not text.strip():
            studio_store.stage_finished(project_id, stage,
                                        error="模型没有返回内容",
                                        episode_id=ep_id)
            raise StudioError("模型没有返回内容", 502)
        items = None
        if stage == "asset":
            items = parse_assets(text)
            issues = [] if items else ["资产为空：没有解析到任何资产条目"]
        elif stage == "board":
            items = parse_board(text)
            issues = studio_gates.board_issues(project, items, ep_id)
        elif stage == "script":
            issues = studio_gates.script_issues(text)
        elif stage == "qc":
            # 生成后复查：机器清单先行，模型报告附后
            board = studio_store.stage_row(project, "board", ep_id)
            machine = studio_gates.board_issues(
                project, board.get("items") or [], ep_id)
            head = ("【机器质检】" + ("通过" if not machine else
                    "\n" + "\n".join(f"✗ {i}" for i in machine)) + "\n\n")
            text = head + text
            issues = []
        if not issues:
            break
    if issues:
        msg = (f"「{studio_store.STAGE_LABELS[stage]}」两轮打回仍不合格，停在"
               "本阶段：" + "；".join(issues[:8]))
        studio_store.stage_finished(project_id, stage, error=msg,
                                    episode_id=ep_id)
        raise StudioError(msg)
    if stage == "board" and items:
        _fill_board_prompts(project, items)
    return studio_store.stage_finished(project_id, stage, content=text,
                                       items=items, episode_id=ep_id)


def _anchors_for(project: dict[str, Any], names: list[str]) -> list[str]:
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    by_name = {str(a.get("name")): str(a.get("anchor") or "") for a in assets}
    return [by_name[n] for n in names if by_name.get(n)]


def genre_rules(project: dict[str, Any]) -> str:
    """立项锁选的类型包规则（skill 停用则为空，不偷偷生效）。"""
    skill = studio_skills.genre_skill(
        str((project.get("locks") or {}).get("genre_pack") or ""))
    return str(skill["template"]) if skill else ""


def _fill_board_prompts(project: dict[str, Any], items: list[dict[str, Any]]) -> None:
    model = str((project.get("locks") or {}).get("model") or "h3")
    rules = genre_rules(project)
    for item in items:
        item["prompt"] = studio_skills.adapt_prompt(
            model, item, style_text(project),
            _anchors_for(project, item.get("asset_names") or []))
        if rules:
            item["prompt"] += "。" + rules


def run_auto(project_id: str, agent_id: str = "", model: str = "",
             episode_id: str | None = None) -> dict[str, Any]:
    """全自动：锁确认后依次跑文本阶段；生成阶段只组装提示词不自动烧卡。

    按集跑 script/board，asset 共享只跑一次（已 done 跳过）。"""
    project = studio_store.get_project(project_id)
    ep_id = str(studio_store.get_episode(project, episode_id)["id"])
    if not (project.get("locks") or {}).get("confirmed"):
        raise StudioError("全自动也要先确认立项锁（生成前确认是硬门）")
    for stage in ("script", "asset", "board"):
        row = studio_store.stage_row(project, stage, ep_id)
        if row.get("status") == "done":
            continue
        project = run_text_stage(project_id, stage, agent_id=agent_id,
                                 model=model, episode_id=ep_id)
    return project


# ---------------------------------------------------------------- 生成与画布
def _save_board_items(project_id: str, items: list,
                      status: str = "",
                      episode_id: str | None = None) -> None:
    _save_items(project_id, "board", items, status=status,
                episode_id=episode_id)


def sync_to_canvas(project_id: str, target_canvas_id: str = "",
                   create_new: bool = False,
                   episode_id: str | None = None) -> dict[str, Any]:
    """资产/分镜同步为画布节点（studioRef 映射，重复同步更新不复制）。

    目标三选一：target_canvas_id 已有画布（双项目同画布）/ create_new
    新建 / 都不给走当前绑定。选后改绑，旧画布节点保留。
    集层：资产共享同步，分镜只同步指定集（缺省当前集）；节点匹配键含
    episode_id 防跨集覆盖（旧节点无 episode_id 时只认领给第一集）；
    分组仍项目级一个组。
    """
    project = studio_store.get_project(project_id)
    ep = studio_store.get_episode(project, episode_id)
    ep_id = str(ep["id"])
    is_first_ep = bool(project["episodes"]) and \
        str(project["episodes"][0]["id"]) == ep_id
    canvas, canvas_id = studio_canvas_layout.resolve_target_canvas(
        project, target_canvas_id, create_new)
    if str(project.get("canvas_id") or "") != canvas_id:
        studio_store.update_project(project_id, {"canvas_id": canvas_id})
    nodes = canvas.setdefault("nodes", [])
    by_ref = {}
    for node in nodes:
        ref = node.get("studioRef") or {}
        if ref.get("project_id") != project_id:
            continue
        ref_ep = str(ref.get("episode_id") or "")
        if ref.get("stage") == "board" and not ref_ep and is_first_ep:
            ref_ep = ep_id  # 旧节点（集层前同步）归第一集，不复制一排
        by_ref[(ref.get("stage"), ref_ep, ref.get("item_id"))] = node
    assets = studio_store.stage_row(project, "asset").get("items") or []
    board = studio_store.stage_row(project, "board", ep_id).get("items") or []
    # 长视频默认分项目成块落位（studio_canvas_layout）：新项目整块在已有
    # 内容下方，不与别的长视频同列交替；已有节点不挪（尊重手动布局）。
    origin = studio_canvas_layout.block_origin(nodes, project_id)
    asset_node: dict[str, str] = {}
    for idx, item in enumerate(assets):
        node = by_ref.get(("asset", "", item["id"]))
        prompt = item.get("prompt") or item.get("desc") or item.get("name") or ""
        if node is None:
            x, y = studio_canvas_layout.asset_position(nodes, origin, idx)
            node = {"id": uuid.uuid4().hex[:12], "type": "image", "nodeKind": "gen",
                    "x": x, "y": y, "w": 332, "h": 260,
                    "title": f"{item.get('kind')} · {item.get('name')}"}
            nodes.append(node)
        node["studioRef"] = studio_canvas_layout.make_ref(
            project, "asset", item, idx, episode_id="")
        node["prompt"] = prompt
        if item.get("image_url"):
            node["images"] = [{"url": item["image_url"]}]
        item["node_id"] = node["id"]
        asset_node[str(item.get("name"))] = node["id"]
    conns = canvas.setdefault("connections", [])
    have = {(c.get("from"), c.get("to")) for c in conns if isinstance(c, dict)}
    for idx, item in enumerate(board):
        node = by_ref.get(("board", ep_id, item["id"]))
        if node is None:
            seg_id = uuid.uuid4().hex[:10]
            x, y = studio_canvas_layout.board_position(nodes, origin, idx)
            node = {"id": uuid.uuid4().hex[:12], "type": "minimax", "nodeKind": "gen",
                    "x": x, "y": y, "w": 380, "h": 280,
                    "title": f"镜{item.get('no')}",
                    "segments": [{"id": seg_id, "prompt": item.get("prompt") or "",
                                  "refs": []}],
                    "selectedSegmentId": seg_id, "materials": []}
            nodes.append(node)
        node["studioRef"] = studio_canvas_layout.make_ref(
            project, "board", item, idx, episode_id=ep_id,
            episode_no=int(ep.get("no") or 1))
        if node.get("segments"):
            node["segments"][0]["prompt"] = item.get("prompt") or ""
        item["node_id"] = node["id"]
        for name in item.get("asset_names") or []:
            src = asset_node.get(name)
            if src and (src, node["id"]) not in have:
                conns.append({"id": uuid.uuid4().hex[:10], "from": src, "to": node["id"]})
                have.add((src, node["id"]))
    # 默认给长视频分节点分组：本项目资产+分镜进自己的组（手动解组后不重建）；
    # 分组项目级，同步某一集不把其它集已入组节点踢出组。
    member_ids = [str(it.get("node_id")) for it in assets + board
                  if it.get("node_id")]
    group = studio_canvas_layout.ensure_group(canvas, project, member_ids)
    canvas_store.save_canvas(canvas)
    # 同步只回填 node_id，不改阶段状态：空项目同步完仍是未开始，
    # 不许把分镜标完成、资产标草稿（QA P1-4）
    _save_items(project_id, "asset", assets,
                status=str(studio_store.stage_row(project, "asset")
                           .get("status") or ""))
    _save_board_items(project_id, board,
                      status=str(studio_store.stage_row(project, "board", ep_id)
                                 .get("status") or ""),
                      episode_id=ep_id)
    return {"canvas_id": canvas_id, "canvas_title": str(canvas.get("title") or ""),
            "asset_nodes": len(assets),
            "board_nodes": len(board), "url": f"/h3?id={canvas_id}",
            "episode_id": ep_id, "episode_no": int(ep.get("no") or 1),
            "group_id": (group or {}).get("id", ""),
            "group_name": (group or {}).get("name", "")}


def _save_items(project_id: str, stage: str, items: list,
                status: str = "",
                episode_id: str | None = None) -> None:
    """内部回填条目（同步/回读）：原样保留阶段状态，空产物落 empty。"""
    project = studio_store.get_project(project_id)
    row = studio_store.stage_row(project, stage, episode_id)
    keep = status or str(row.get("status") or "")
    if keep not in ("done", "draft", "stale", "empty"):
        keep = "draft" if (items or str(row.get("content") or "").strip()) \
            else "empty"
    studio_store.set_stage(project_id, stage,
                           {"content": row.get("content") or "", "items": items,
                            "status": keep}, mark_stale=False,
                           episode_id=episode_id)


def readback_canvas(project_id: str,
                    episode_id: str | None = None) -> dict[str, Any]:
    """画布侧产物/状态回读到条目（按 studioRef 对账，含集防跨集串写）。"""
    project = studio_store.get_project(project_id)
    ep = studio_store.get_episode(project, episode_id)
    ep_id = str(ep["id"])
    is_first_ep = bool(project["episodes"]) and \
        str(project["episodes"][0]["id"]) == ep_id
    canvas_id = str(project.get("canvas_id") or "")
    if not canvas_id:
        raise StudioError("还没同步到画布，先点「同步到画布」")
    canvas = canvas_store.load_canvas(canvas_id)
    found = {}
    for node in canvas.get("nodes") or []:
        ref = node.get("studioRef") or {}
        if ref.get("project_id") != project_id:
            continue
        ref_ep = str(ref.get("episode_id") or "")
        if ref.get("stage") == "board" and not ref_ep and is_first_ep:
            ref_ep = ep_id
        if ref.get("stage") == "board" and ref_ep != ep_id:
            continue
        found[(ref.get("stage"), ref_ep, ref.get("item_id"))] = node
    updated = 0
    for stage in ("asset", "board"):
        row_ep = ep_id if stage == "board" else None
        items = studio_store.stage_row(project, stage, row_ep).get("items") or []
        for item in items:
            node = found.get((stage, ep_id if stage == "board" else "",
                              item.get("id")))
            if not node:
                continue
            url = _node_output_url(node)
            if url and url != item.get("output_url") and url != item.get("image_url"):
                item["output_url" if stage == "board" else "image_url"] = url
                updated += 1
        if items:
            _save_items(project_id, stage, items, episode_id=row_ep)
    return {"canvas_id": canvas_id, "matched": len(found), "updated": updated,
            "episode_id": ep_id, "episode_no": int(ep.get("no") or 1)}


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
