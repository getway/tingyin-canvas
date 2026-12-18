# -*- coding: utf-8 -*-
"""创作台 skills 注册表：全流程关键点的提示词模板，后台可启停/编辑/恢复默认。

设计（docs/STUDIO.md §5）：阶段 → skill（模板 + 输出格式）。内置模板在代码里，
用户覆盖存 data/studio-skills.json；恢复默认 = 删覆盖。模板变量 {source}
{locks} {style} {upstream} {item}，未知变量原样保留，不静默吞。

模板口径：立项锁、Seedance 七段式适配器、H3 六段式；
规则出处与许可见 NOTICE，文本为听音自有改写。
"""
from __future__ import annotations

import json
import os
import re
import threading
from pathlib import Path
from typing import Any

from . import config

LOCK = threading.RLock()
VARIABLES = ("source", "locks", "style", "upstream", "item")

BUILTIN: list[dict[str, Any]] = [
    {
        "id": "novel-to-script", "stage": "script", "name": "小说/想法转剧本",
        "desc": "把想法、小说片段或粗纲扩成分场剧本",
        "template": (
            "你是短剧编剧。按立项锁把素材改成分场剧本。\n"
            "【立项锁】{locks}\n【风格】{style}\n【素材】\n{source}\n\n"
            "输出格式（严格遵守，机器要解析）：每场一行场头「## 场N 地点 · 时间」，"
            "其下依次写：人物：…；动作：…（只写看得见的动作）；台词：角色「…」。"
            "一场只推进一个冲突点；台词口语化、单句不超过 25 字；"
            "不要旁白解释，不要写镜头语言（那是分镜阶段的事）。"
        ),
    },
    {
        "id": "asset-extract", "stage": "asset", "name": "资产提取与生图提示词",
        "desc": "从剧本提取角色/场景/道具并给出一致性生图提示词",
        "template": (
            "你是资产设计师。从剧本提取全部角色、场景、关键道具。\n"
            "【立项锁】{locks}\n【风格锁】{style}\n【剧本】\n{upstream}\n\n"
            "输出格式（严格遵守）：每项一行「- [角色|场景|道具] 名称 | 外观锚点 | 生图提示词」。"
            "外观锚点写死不可变的识别特征（发型/服装主色/标志物），后续每镜复述；"
            "生图提示词包含风格锁原文；角色用全身定妆构图，场景用全景空镜，道具用单体特写。"
        ),
    },
    {
        "id": "script-to-board", "stage": "board", "name": "剧本转分镜",
        "desc": "把剧本拆成镜头表，引用资产锚点",
        "template": (
            "你是分镜导演。把剧本拆成可生成的镜头表。\n"
            "【立项锁】{locks}\n【风格】{style}\n【资产】\n{item}\n【剧本】\n{upstream}\n\n"
            "输出格式（严格遵守）：每镜一行「镜N | 景别 | 运镜 | 动作 | 台词 | 时长秒 | 资产:名称,名称」。"
            "一镜只做一个完整物理动作；文戏 6–8 秒长呼吸、武戏短切；"
            "对手不能原地站桩喊话，要写受迫动态或距离变化；动作里复述资产外观锚点。"
        ),
    },
    {
        "id": "style-lock", "stage": "lock", "name": "文生图风格锁",
        "desc": "把风格词组装成全项目统一的风格提示词段",
        "template": "{style}，统一画风，全片一致的色彩与光影，角色外观跨镜不变",
    },
    {
        "id": "prompt-adapt", "stage": "generate", "name": "分镜转模型提示词",
        "desc": "按目标模型（H3/Krea2/Qwen/MOSS/Seedance）组装投喂提示词",
        "template": "{item}",
    },
    {
        "id": "qc-checklist", "stage": "qc", "name": "质检清单",
        "desc": "出稿前机检：一致性/时长/台词/段缝",
        "template": (
            "逐项检查并只报告问题（没问题写「通过」）：角色外观锚点是否每镜复述；"
            "总时长是否符合立项锁；台词是否超长；相邻段衔接是否符合段缝锁；"
            "分镜引用的资产是否都存在。\n【立项锁】{locks}\n【分镜】\n{upstream}"
        ),
    },
]


def _path() -> Path:
    return config.DATA_DIR / "studio-skills.json"


def _overrides() -> dict[str, Any]:
    try:
        data = json.loads(_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_overrides(data: dict[str, Any]) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def list_skills() -> list[dict[str, Any]]:
    """内置 + 覆盖合并后的注册表（前端/后台共用一份口径）。"""
    over = _overrides()
    out = []
    for row in BUILTIN:
        mine = over.get(row["id"]) or {}
        out.append({**row,
                    "enabled": mine.get("enabled", True) is not False,
                    "template": str(mine.get("template") or row["template"]),
                    "customized": bool(mine.get("template"))})
    return out


def get_skill(skill_id: str) -> dict[str, Any] | None:
    return next((s for s in list_skills() if s["id"] == skill_id), None)


def skill_for_stage(stage: str) -> dict[str, Any] | None:
    return next((s for s in list_skills()
                 if s["stage"] == stage and s["enabled"]), None)


def update_skill(skill_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    if not any(s["id"] == skill_id for s in BUILTIN):
        raise KeyError(skill_id)
    with LOCK:
        over = _overrides()
        mine = dict(over.get(skill_id) or {})
        if "enabled" in patch:
            mine["enabled"] = bool(patch["enabled"])
        if "template" in patch:
            text = str(patch["template"] or "").strip()
            if text:
                mine["template"] = text
            else:
                mine.pop("template", None)
        over[skill_id] = mine
        _save_overrides(over)
    row = get_skill(skill_id)
    assert row is not None
    return row


def reset_skill(skill_id: str) -> dict[str, Any]:
    with LOCK:
        over = _overrides()
        over.pop(skill_id, None)
        _save_overrides(over)
    row = get_skill(skill_id)
    if row is None:
        raise KeyError(skill_id)
    return row


def render(template: str, values: dict[str, str]) -> str:
    """填模板变量；未知变量原样保留（用户编辑时能看见自己写错了什么）。"""
    def sub(match: re.Match) -> str:
        return str(values.get(match.group(1), match.group(0)))
    return re.sub(r"\{([a-z_]+)\}", sub, template or "")


def unknown_variables(template: str) -> list[str]:
    return sorted({v for v in re.findall(r"\{([a-z_]+)\}", template or "")
                   if v not in VARIABLES})


def adapt_prompt(model: str, shot: dict[str, Any], style: str = "",
                 anchors: list[str] | None = None) -> str:
    """同一镜头按目标模型组装（docs/STUDIO.md §5 表格，规则可测）。"""
    action = str(shot.get("action") or shot.get("prompt") or "").strip()
    camera = str(shot.get("camera") or "").strip()
    scale = str(shot.get("shot") or "").strip()
    dialogue = str(shot.get("dialogue") or "").strip()
    anchor = "；".join(a for a in (anchors or []) if a)
    style = (style or "").strip()
    key = (model or "h3").strip().lower()
    if key in ("h3", "minimax", "minimax-h3"):
        parts = [f"主体与动作：{action}", f"景别：{scale or '中景'}",
                 f"运镜：{camera or '固定镜头'}"]
        if dialogue:
            parts.append(f"台词：{dialogue}")
        if anchor:
            parts.append(f"一致性锚点：{anchor}")
        if style:
            parts.append(f"风格：{style}")
        return "。".join(parts)
    if key.startswith("seedance"):
        parts = [action, scale, camera, dialogue, anchor, style,
                 "画面稳定，人物不变脸，动作连贯"]
        return "，".join(p for p in parts if p)
    if key.startswith("krea"):
        head = f"{style}。" if style else ""
        return f"{head}{action}。{scale}，{camera}。{anchor}".strip("。")
    if key.startswith("qwen"):
        tail = f"保持不变：{anchor}。" if anchor else ""
        return f"{action}。{style}。{tail}".replace("。。", "。").strip("。")
    if key.startswith("moss"):
        parts = [action, scale or "中景", camera or "50mm 镜头", anchor,
                 style, "照片感", "胶片颗粒", "自然光"]
        return "，".join(p for p in parts if p)
    return "，".join(p for p in [action, scale, camera, anchor, style] if p)
