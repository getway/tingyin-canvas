# -*- coding: utf-8 -*-
"""流程配置上下文文案渲染（从 agent_pipelines 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

from typing import Any, Callable


def _skill_lines(title: str, rows: list[dict[str, Any]],
                 clip: Callable[[Any, int], str], limit: int) -> list[str]:
    if not rows:
        return []
    out = [title]
    for row in rows:
        sid = str(row.get("id") or "")
        out.append(f"· {row.get('name') or sid}：{clip(row.get('prompt'), limit)}")
    return out


def render_context_doc(data: dict[str, Any], head: str,
                       clip: Callable[[Any, int], str], limit: int) -> str:
    """把流程清单与技能配方拼成助手系统提示词段落。"""
    rows = data["pipelines"]
    if not rows:
        return ""
    skills = {str(s.get("id") or ""): s for s in data["skills"]}
    lines = [head + "（用户可改，按这里的顺序执行）】"]
    for pipe in rows:
        lines.append(f"流程 {pipe.get('name') or pipe.get('id')}（id={pipe.get('id')}）："
                     f"{pipe.get('desc') or ''}".rstrip("："))
        for i, step in enumerate(pipe.get("steps") or [], 1):
            eng = step.get("resolved") or {}
            bits = [f"{i}. {step.get('name') or step.get('id')}"]
            skill = str(step.get("skill") or "")
            if skill:
                bits.append(f"技能={skills.get(skill, {}).get('name') or skill}")
            sp = step.get("skill_pack")
            if isinstance(sp, dict) and sp.get("pack"):
                ref = f"{sp['pack']}/{sp['path']}" if sp.get("path") else sp["pack"]
                bits.append(f"技能包={ref}（执行该步前先用 skill.read 读原文）")
            model = str(eng.get("model") or "")
            bits.append("引擎=" + (f"{model}（{eng.get('source_label')}）" if model else "未配置"))
            if step.get("enabled") is False:
                bits.append("已停用")
            lines.append("   " + " · ".join(bits))

    used: list[str] = []
    for pipe in rows:
        for step in pipe.get("steps") or []:
            sid = str(step.get("skill") or "")
            if sid and sid in skills and sid not in used:
                used.append(sid)
    lines.extend(_skill_lines("【技能配方（步骤里标了技能的，按这份要求做）】",
                              [skills[s] for s in used], clip, limit))
    auto_rows = [r for r in data["skills"]
                 if r.get("auto") is True and str(r.get("id") or "") not in used]
    lines.extend(_skill_lines("【画布自动内嵌的提示词配方（写/改提示词时按这份做）】",
                              auto_rows, clip, limit))
    auto_ids = {str(r.get("id") or "") for r in auto_rows}
    spare = [r for r in data["skills"]
             if str(r.get("id") or "") not in used and str(r.get("id") or "") not in auto_ids]
    lines.extend(_skill_lines("【可点名的技能（用户说出名字时按这份配方做）】",
                              spare, clip, limit))
    lines.append("规则：步骤里指定了引擎就用它；没指定用全局默认；全局也没配才按能力自动挑。"
                 "不要自行增删步骤，需要调整先问用户。"
                 "H3 提示稿写完必须先调 h3.lint 机检，有 FAIL 改完重检再交付。")
    return "\n".join(lines)
