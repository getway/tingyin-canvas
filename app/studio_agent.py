# -*- coding: utf-8 -*-
"""AI 创作台与 AI 助手打通层：统一选助手（含本机 CLI）、视频工坊流式出稿、草稿铺画布。"""
from __future__ import annotations

import json
import re
import uuid
from typing import Any, AsyncIterator

from . import (agent_providers as providers, agent_store, canvas_store,
               film_lab, skill_packs, studio_skills)
from .agent_protocol import plain_text
from .studio_store import StudioError

_VIDEO_SKILLS = {"tyf-07-motion", "tyf-08-h3", "tyf-10-rewrite"}
_IMAGE_SKILLS = {"tyf-04-design", "tyf-06-frame", "tyf-13-still"}
_FILM_CATS: dict[str, str] = {
    "tyf-00-director": "统筹", "tyf-11-sound": "统筹", "tyf-12-review": "统筹",
    "tyf-01-script": "分镜", "tyf-02-continuity": "分镜", "tyf-03-assets": "分镜",
    "tyf-05-board": "分镜", "tyf-09-binding": "分镜",
    "tyf-04-design": "生图", "tyf-06-frame": "生图", "tyf-13-still": "生图",
    "tyf-07-motion": "视频", "tyf-08-h3": "视频", "tyf-10-rewrite": "视频",
}
_NEXT_SKILL: dict[str, str] = {
    "tyf-00-director": "tyf-05-board",
    "tyf-01-script": "tyf-03-assets",
    "tyf-02-continuity": "tyf-05-board",
    "tyf-03-assets": "tyf-04-design",
    "tyf-04-design": "tyf-05-board",
    "tyf-05-board": "tyf-06-frame",
    "tyf-06-frame": "tyf-08-h3",
    "tyf-07-motion": "tyf-10-rewrite",
    "tyf-08-h3": "tyf-12-review",
    "tyf-09-binding": "tyf-08-h3",
    "tyf-10-rewrite": "tyf-12-review",
    "tyf-11-sound": "tyf-08-h3",
    "tyf-13-still": "tyf-06-frame",
}
_H3_SPLIT_RE = re.compile(
    r"(?m)(?=^(?:integrated_multimodal_description|subject_definitions)\s*:)"
)
_HEAD_SPLIT_RE = re.compile(r"(?m)(?=^#{2,3}\s+\S)")


def _kind_label(agent: dict[str, Any]) -> str:
    kind = str(agent.get("type") or "").strip().lower()
    if kind in ("cli-agent", "codex-cli", "codex_cli"):
        return "CLI"
    if kind.startswith("webchat"):
        return "网页"
    return "API"


def list_studio_agents() -> list[dict[str, Any]]:
    """返回创作台顶栏可用的 AI 助手摘要（不含任何 Key）。"""
    out: list[dict[str, Any]] = []
    for row in agent_store.list_agents():
        if not providers.supports(row):
            continue
        raw = agent_store.get_agent(str(row.get("id") or ""), raw=True) or row
        try:
            opts = providers.model_options(raw)
        except Exception:
            opts = []
        default_label = providers.default_model_label(raw)
        out.append({
            "id": str(row.get("id") or ""),
            "name": str(row.get("name") or row.get("id") or "AI 助手"),
            "type": str(row.get("type") or ""),
            "cli_id": str(row.get("cli_id") or ""),
            "kind_label": _kind_label(row),
            "enabled": bool(row.get("enabled", True)),
            "last_test_ok": row.get("last_test_ok"),
            "default_label": default_label,
            "models": list(row.get("models") or []),
            "model_options": opts,
        })
    return out


def pick_agent(agent_id: str = "", model: str = "") -> tuple[dict[str, Any], str]:
    """统一挑选创作台使用的 AI 助手与模型（兼容本机 CLI 默认档与外部 API）。"""
    rows = agent_store.list_agents()
    if not rows:
        raise StudioError("还没有配置 AI 助手：点右上角「配置 AI 助手」添加本机 CLI 或外部 API 后即可使用")
    target_id = str(agent_id or "").strip()
    if target_id:
        agent = agent_store.get_agent(target_id, raw=True)
        if not agent:
            raise StudioError(f"找不到指定的 AI 助手：{target_id}")
    else:
        supported = [r for r in rows if providers.supports(r)]
        enabled = [r for r in supported if r.get("enabled", True)]
        pool = enabled or supported or rows
        tested = [r for r in pool if r.get("last_test_ok") is True]
        chosen = (tested or pool)[0]
        agent = agent_store.get_agent(str(chosen.get("id") or ""), raw=True)
        if not agent:
            raise StudioError("找不到可用的 AI 助手")
    wanted = str(model or "").strip()
    if wanted:
        return agent, wanted
    default_label = providers.default_model_label(agent)
    models = providers.openai_http.models_of(agent)
    if default_label:
        # 本机 CLI 允许留空（走 CLI 默认档），有配置具体模型时优先用配置项
        return agent, (models[0] if models else "")
    if not models:
        raise StudioError("这个助手还没填模型：到「设置 → AI 助手」里选一个模型后再试")
    return agent, models[0]


def build_film_prompt(skill_id: str, text: str,
                      meta: dict[str, Any] | None = None) -> tuple[dict[str, Any], str]:
    """组装视频工坊提示词，仅处理用户明确送出的素材与参数。"""
    rows = studio_skills.list_skills()
    skill = next((r for r in rows if r["stage"] == "film" and r["enabled"]
                  and r["id"] == skill_id), None)
    if not skill or not text.strip():
        raise StudioError("请选择已启用的视频工坊技能并填写素材")
    if len(text) > 50000:
        raise StudioError("素材超过 5 万字，请按场次分批出稿")
    body = text.strip()
    if isinstance(meta, dict):
        notes: list[str] = []
        if str(meta.get("aspect") or "").strip():
            notes.append(f"画幅={str(meta['aspect']).strip()}")
        if str(meta.get("duration") or "").strip():
            notes.append(f"时长={str(meta['duration']).strip()}秒")
        if str(meta.get("format_hint") or "").strip():
            notes.append(f"格式要求={str(meta['format_hint']).strip()}")
        if notes:
            body = "【参数约束】" + "；".join(notes) + "\n\n" + body
    prompt = film_lab.draft_prompt(skill, body, rows)
    if film_lab.sensitive(prompt):
        raise StudioError("素材或模板中可能含个人路径或凭据，请替换后再出稿")
    return skill, prompt


async def film_draft_sse(skill_id: str, text: str, agent_id: str = "",
                         model: str = "", meta: dict[str, Any] | None = None) -> AsyncIterator[str]:
    """视频工坊流式出稿 SSE（与全局 AI 助手同源通道，支持本机 CLI 与外部 API）。"""
    def _evt(obj: dict[str, Any]) -> str:
        return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"

    try:
        skill, prompt = build_film_prompt(skill_id, text, meta)
        agent, resolved_model = pick_agent(agent_id, model)
    except StudioError as exc:
        yield _evt({"type": "error", "detail": str(exc)})
        return
    label = resolved_model or providers.default_model_label(agent) or "默认模型"
    yield _evt({"type": "start", "skill": skill["id"], "agent": agent.get("name") or "",
                "model": label})
    safe = {**agent, "native_tools": False}
    chunks: list[str] = []
    try:
        async for chunk in providers.stream(safe, prompt, [], resolved_model, ""):
            piece = plain_text(chunk)
            if piece:
                chunks.append(piece)
                yield _evt({"type": "delta", "text": piece})
    except providers.ProviderError as exc:
        yield _evt({"type": "error", "detail": f"AI 助手调用失败：{exc}"})
        return
    except Exception as exc:
        yield _evt({"type": "error", "detail": f"出稿异常：{exc}"})
        return
    full = "".join(chunks).strip()
    if not full:
        yield _evt({"type": "error", "detail": "AI 助手没有返回内容，请检查模型配置或重新测试连接"})
        return
    yield _evt({"type": "done", "text": full})


def _trim_h3_tail(part: str) -> str:
    """去掉 H3 段落末尾紧跟的 Markdown 标题/代码块围栏，保留纯净字段正文。"""
    cleaned = re.split(r"\n#{1,6}\s+\S", part, maxsplit=1)[0]
    cleaned = re.sub(r"\n?```\s*$", "", cleaned.strip())
    return cleaned.strip()


def split_draft_items(draft: str, skill_id: str = "") -> list[dict[str, str]]:
    """把工坊草稿拆成可铺上画布的节点列表（H3 段 / 标题段 / @ 分隔 / 整段）。"""
    raw = str(draft or "").strip()
    if not raw:
        return []
    h3_parts = [_trim_h3_tail(p) for p in _H3_SPLIT_RE.split(raw) if p.strip()
                and re.match(r"^(?:integrated_multimodal_description|subject_definitions)\s*:", p.strip())]
    if len(h3_parts) >= 1 and (skill_id == "tyf-08-h3" or len(h3_parts) >= 2):
        return [{"title": f"G{i + 1:02d} · H3 分段", "text": part, "kind": "video"}
                for i, part in enumerate(h3_parts)]
    if "\n@\n" in raw:
        parts = [p.strip() for p in raw.split("\n@\n") if p.strip()]
        if len(parts) >= 2:
            return [{"title": f"段 {i + 1:02d}", "text": part, "kind": "auto"}
                    for i, part in enumerate(parts)]
    heads = [p.strip() for p in _HEAD_SPLIT_RE.split(raw) if p.strip()]
    if len(heads) >= 2 and all(h.startswith("#") for h in heads):
        items: list[dict[str, str]] = []
        for idx, blk in enumerate(heads):
            first, _, rest = blk.partition("\n")
            title = re.sub(r"^#+\s*", "", first).strip()[:40] or f"段 {idx + 1:02d}"
            body = rest.strip() or blk
            items.append({"title": title, "text": body, "kind": "auto"})
        return items
    return [{"title": "工坊草稿", "text": raw, "kind": "auto"}]


def _resolve_node_kind(item_kind: str, skill_id: str, forced: str) -> str:
    if forced in ("image", "video", "prompt"):
        return forced
    if item_kind in ("image", "video", "prompt"):
        return item_kind
    if skill_id in _VIDEO_SKILLS:
        return "video"
    if skill_id in _IMAGE_SKILLS:
        return "image"
    return "prompt"


def draft_to_canvas(draft: str, title: str = "", skill_id: str = "",
                    canvas_id: str = "", node_kind: str = "auto") -> dict[str, Any]:
    """把工坊草稿一键铺成画布节点（按行横向排布，直接打开 `/h3?id=...` 精修）。"""
    items = split_draft_items(draft, skill_id)
    if not items:
        raise StudioError("先生成或输入一段草稿，再铺到画布")
    cid = str(canvas_id or "").strip()
    canvas = None
    if cid:
        try:
            canvas = canvas_store.load_canvas(cid)
        except Exception:
            canvas = None
    if canvas is None:
        canvas = canvas_store.new_canvas(title=str(title or "").strip() or "听音视频工坊")
        cid = canvas["id"]
    nodes = canvas.setdefault("nodes", [])
    start_x = 100
    base_y = 140
    if nodes:
        base_y = max(int(n.get("y") or 0) + int(n.get("h") or 260) for n in nodes) + 80
    for idx, item in enumerate(items):
        kind = _resolve_node_kind(item["kind"], skill_id, node_kind)
        nid = uuid.uuid4().hex[:12]
        x = start_x + idx * 420
        if kind == "video":
            seg_id = uuid.uuid4().hex[:10]
            nodes.append({
                "id": nid, "type": "minimax", "nodeKind": "gen",
                "x": x, "y": base_y, "w": 360, "h": 260,
                "title": item["title"],
                "segments": [{"id": seg_id, "prompt": item["text"], "refs": []}],
                "selectedSegmentId": seg_id, "materials": [],
            })
        elif kind == "image":
            nodes.append({
                "id": nid, "type": "image", "nodeKind": "gen",
                "x": x, "y": base_y, "w": 332, "h": 260,
                "title": item["title"], "prompt": item["text"],
            })
        else:
            nodes.append({
                "id": nid, "type": "prompt", "nodeKind": "gen",
                "x": x, "y": base_y, "w": 340, "h": 220,
                "title": item["title"], "text": item["text"],
            })
    canvas_store.save_canvas(canvas)
    return {"canvas_id": cid, "title": canvas.get("title") or "",
            "node_count": len(items), "url": f"/h3?id={cid}"}


def bootstrap_payload() -> dict[str, Any]:
    """工作台首屏初始化数据：AI 助手清单 + 技能包状态 + 范例 + 工坊分类表。"""
    packs = skill_packs.list_packs()
    installed = any(str(p.get("id") or "") == film_lab.PACK for p in packs)
    return {
        "agents": list_studio_agents(),
        "pack": {
            "id": film_lab.PACK,
            "source": film_lab.SOURCE,
            "installed": installed,
            "name": "听音视频工坊（14 项技能）",
        },
        "film_categories": _FILM_CATS,
        "next_skill": _NEXT_SKILL,
        "example": {
            "title": "《门铃》12 秒完整范例",
            "brief": "把「钟表铺的铃响了，门缓缓打开，修表师笑了」拆成 12 秒、16:9 的两段视频（每段 6 秒）。先给时间轴和首尾帧，再给每段独立的三段式视频词。",
            "full": film_lab._EXAMPLE,
        },
    }
