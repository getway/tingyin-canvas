# -*- coding: utf-8 -*-
"""长视频「按剧本/剧情规划分镜」的 AI 兜底（规则镜头解析抽不到镜头时用）。

纯一次 text(+图)-in / JSON-out：复用提示词 AI 通道（agent_store 里已配的助手、
agent_vision 判断模型能不能看图、prompt_materials 采集参考图），输出与
`longform_script.plan_from_script` 同构的段表（mode=script-ai）。
不开工具调用、不落会话——这是分镜产出，不是对话。
"""
from __future__ import annotations

import asyncio
import re
from typing import Any

from . import longform_script, prompt_materials


class AiPlanUnavailable(Exception):
    """给用户看的失败原因（没配 AI 助手 / 模型不可用 / 输出解析不了）。"""


def _float(v: Any, default: float) -> float:
    try:
        return float(v) if v not in (None, "") else default
    except (TypeError, ValueError):
        return default


def _system(total: float, n_hint: int, max_len: float, ref_hint: str) -> str:
    total_rule = (f"第一个 start=0，最后一个 end={total:g}（全片总时长）"
                  if total > 0 else "第一个 start=0，全片总时长按剧本内容合理给（10–60 秒）")
    return (
        "你是听音画布的长视频分镜师。把用户给的剧本或提示词拆成连续镜头表，"
        "只输出一个 JSON 对象，不要解释、不要代码块、不要多余文字。\n"
        '格式：{"shots":[{"label":"镜头1 · 短标题","start":0,"end":12,'
        '"prompt":"这一镜的画面描述"}]}\n'
        "硬性要求：\n"
        f"1. 镜头首尾相接，{total_rule}。\n"
        f"2. 分段越少越好（避免多次接续导致画质劣化），建议不超过 {n_hint} 段；"
        f"每镜时长不少于 1 秒、不超过 {max_len:g} 秒，同场景动作尽量合并成更长段落，不要切碎成 3–5 秒。\n"
        "3. prompt 只写这一镜的画面：主体动作、机位/景别/运镜、接触与打击的物理反馈；"
        "不写时间码、不写旁白、不要把整片剧情复述一遍；主体特征要点名（外观/武器/服装），"
        "全局风格、角色设定、场景与声音设计会由系统统一附加到每段前面，不用重复长段描写。\n"
        "4. 参考图：" + (ref_hint or "无") + "。正文提到参考图时用 <Picture N> 写法。\n"
        "5. 保持剧本的镜头顺序与情节，不新增角色/道具/场景；不写血腥细节。\n"
        "6. 只输出合法 JSON。")


def _user(script: str, global_text: str, alias_lines: list[str],
          total: float, target: float) -> str:
    lines = ["【剧本 / 提示词】", script[:8000]]
    if alias_lines:
        lines += ["", "【参考图别名】", *alias_lines]
    total_txt = f"{total:g} 秒" if total > 0 else "按剧本内容合理决定"
    lines += ["", f"【全片总时长】{total_txt}；目标单段 {target:g} 秒左右。"]
    if global_text:
        lines += ["", "【全局设定（系统会附加到每段提示词前，镜头 prompt 里不必重复）】",
                  global_text[:4000]]
    return "\n".join(lines)


async def _prepare(payload: dict) -> tuple[dict, str, Any, list[str], str]:
    """选助手/模型 + 采集参考图（能看图的模型才带图）→ (agent, model, facts, images, note)。"""
    from fastapi import HTTPException

    from . import routes_prompt_ai as prompt_ai
    try:
        agent, model = prompt_ai._pick(str(payload.get("provider") or ""),
                                       str(payload.get("model") or ""))
    except HTTPException as exc:
        raise AiPlanUnavailable(str(getattr(exc, "detail", exc))) from exc
    safe = dict(agent)
    safe["native_tools"] = False
    facts = prompt_materials.Facts()
    refs = payload.get("refs")
    if isinstance(refs, list) and refs:
        try:
            facts = await asyncio.to_thread(prompt_materials.collect, refs[:9])
        except Exception:      # noqa: BLE001 - 素材读不出来不挡文字分镜
            facts = prompt_materials.Facts()
    try:
        model, note, can_see = prompt_ai._vision_pick(safe, model, facts)
    except Exception:          # noqa: BLE001 - 老 provider 无模型清单时按原模型走
        note, can_see = "", False
    return safe, model, facts, (list(facts.images) if can_see else []), note


async def _ask(prompt_ai, agent: dict, model: str, vision_note: str, system: str,
               message: str, images: list[str], ctx: dict) -> dict:
    """要一次；输出 JSON 解析不了或镜头表不合法就补一句话再要一次。"""
    last_err = ""
    for attempt in range(2):
        try:
            raw = await prompt_ai._stream_text(agent, message, model, system, images)
            out = longform_script.from_ai_shots(longform_script.extract_json(raw), **ctx)
            if vision_note:
                out.setdefault("notes", []).insert(0, vision_note)
            out["ai"] = {"provider": str(agent.get("id") or ""), "model": model}
            return out
        except longform_script.ScriptError as exc:
            last_err = str(exc)
        except Exception as exc:   # noqa: BLE001 - 上游 provider 报错统一转人话
            raise AiPlanUnavailable(f"AI 分镜失败：{exc}") from exc
        if attempt == 0:
            message = message + (
                "\n\n上一次输出不可用（" + last_err[:160] + "）。请严格只输出一个合法 JSON："
                "{\"shots\":[{\"label\":\"镜头1 · 标题\",\"start\":0,\"end\":3,\"prompt\":\"...\"}]}，"
                "不要解释、不要代码块。")
    raise AiPlanUnavailable("AI 分镜失败：" + (last_err or "模型没有返回可用的镜头表"))


async def plan_storyboard(payload: dict[str, Any]) -> dict:
    """剧本 → AI 镜头表 → 段表；失败抛 `AiPlanUnavailable`（路由转成 note 回退均分）。"""
    from . import routes_prompt_ai as prompt_ai
    payload = payload if isinstance(payload, dict) else {}
    script = str(payload.get("script") or "").strip()
    if not script:
        raise AiPlanUnavailable("没有剧本/提示词可拆分")
    parsed = longform_script.parse_script(script)
    global_text = str(parsed.get("global") or "")
    overview = str(parsed.get("overview") or "")
    # 自由剧情段（`剧情：…` / `故事：…`，没有【标题】）是整片概述，不拼进每段词
    m_plot = re.search(r"(?:^|\n|\s)(?:剧情|故事|梗概|概述|大纲)\s*[:：]", global_text)
    if m_plot:
        overview = (overview + "\n" + global_text[m_plot.start():].strip()).strip()
        global_text = global_text[:m_plot.start()].strip()
    refs_map = parsed.get("refs") or {}
    target = _float(payload.get("target_seconds"), 15.0) or 15.0
    total = _float(payload.get("total_seconds"), 0.0)
    max_len = _float(payload.get("max_segment_seconds"), 0.0) or max(2.0, target) + 0.5
    n_hint = max(1, min(40, int(-(-(total or 24.0) // max(2.0, target)))))
    safe_agent, model, facts, images, vision_note = await _prepare(payload)
    if images and facts.materials:
        global_text = (global_text + "\n\n" + prompt_materials.brief(facts)).strip()
    alias_lines = [f"<Picture {k}> = {v}" for k, v in
                   sorted(refs_map.items(), key=lambda kv: int(kv[0]) if str(kv[0]).isdigit() else 99)]
    ctx = {"global_text": global_text, "total": total or None, "max_len": max_len,
           "refs": refs_map, "overview": overview,
           "negative": str(parsed.get("negative") or "")}
    return await _ask(prompt_ai, safe_agent, model, vision_note,
                      _system(total, n_hint, max_len, "；".join(alias_lines)),
                      _user(script, global_text, alias_lines, total, target), images, ctx)
