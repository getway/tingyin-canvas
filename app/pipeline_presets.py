# -*- coding: utf-8 -*-
"""流程编排扩展视图：对话助手清单、已安装技能包目录、一键全流程预设。

为什么单独成模块（不放进 `agent_pipelines.py`）
---------------------------------------------
`skill_packs.py` 在顶层已经依赖了 `agent_pipelines.py`（复用 `ID_RE`）；
如果反过来让 `agent_pipelines.py` 导入 `skill_packs.py`，就会立刻引入导入环。
这一层站在两者之上，只负责拼装 `/pipelines` 页面所需的扩展目录与一键预设，
保持依赖图严格无环。
"""
from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

from . import agent_pipelines, agent_store, pipeline_runs, skill_packs


def chat_agents() -> list[dict[str, Any]]:
    """已启用的对话助手清单：供 `/pipelines` 给 `text` 步骤选助手与模型。"""
    out: list[dict[str, Any]] = []
    for row in agent_store.list_agents():
        if row.get("enabled") is False:
            continue
        models: list[str] = []
        for item in row.get("model_options") or []:
            mid = str(item.get("id") or item.get("name") or "").strip()
            if mid and mid not in models:
                models.append(mid)
        for mid in row.get("models") or []:
            text = str(mid or "").strip()
            if text and text not in models:
                models.append(text)
        ref = str(row.get("model_ref") or "").strip()
        if ref and ref not in models:
            models.insert(0, ref)
        out.append({
            "id": str(row.get("id") or ""),
            "name": str(row.get("name") or row.get("id") or ""),
            "vendor": str(row.get("vendor") or ""),
            "model_ref": ref or (models[0] if models else ""),
            "models": models,
            "vision": bool(row.get("vision")),
        })
    return out


def _pack_options(pack: dict[str, Any]) -> list[dict[str, str]]:
    """把一个技能包里的可挂载条目整理成步骤下拉选项（技能入口 + 核心规则参考）。"""
    pid = str(pack.get("id") or "")
    opts: list[dict[str, str]] = []
    seen: set[str] = set()
    for sk in pack.get("skills") or []:
        rel = str(sk.get("path") or "")
        if not rel or rel in seen:
            continue
        seen.add(rel)
        opts.append({"pack": pid, "path": rel,
                     "name": str(sk.get("name") or Path(rel).parent.name),
                     "desc": str(sk.get("desc") or "")[:90]})
    # 单技能大包（如 forest-laoli-h3）常把分阶段细则拆在 references/*.md 里，
    # 把 references 目录下的核心文档也露出来，步骤才能精准绑定到对应阶段规则。
    if len(opts) <= 2:
        try:
            listing = skill_packs.files(pid).get("files") or []
        except skill_packs.PackError:
            listing = []
        for item in listing:
            rel = str(item.get("path") or "")
            if "/references/" not in ("/" + rel) or not rel.endswith(".md"):
                continue
            if rel in seen:
                continue
            seen.add(rel)
            stem = Path(rel).stem
            opts.append({"pack": pid, "path": rel, "name": f"规则 · {stem}", "desc": ""})
            if len(opts) >= 28:
                break
    return opts


def pack_catalog() -> list[dict[str, Any]]:
    """已安装的技能包（含来源归属、链接与步骤可选条目）。"""
    out: list[dict[str, Any]] = []
    for pack in skill_packs.list_packs():
        out.append({
            "id": pack["id"],
            "entry": pack.get("entry") or "",
            "files": pack.get("files") or 0,
            "bytes": pack.get("bytes") or 0,
            "skills_count": len(pack.get("skills") or []),
            "skills": pack.get("skills") or [],
            "attribution": pack.get("attribution") or {},
            "options": _pack_options(pack),
        })
    return out


def _step(sid: str, name: str, cap: str, skill: str = "",
          pack: str = "", path: str = "", pack_name: str = "",
          gate_before: bool = False, gate_after: bool = False,
          refs_from: str = "", shot_mode: str = "") -> dict[str, Any]:
    params: dict[str, Any] = {}
    if refs_from:
        params["refs_from"] = refs_from
    if shot_mode:
        params["shot_mode"] = shot_mode
    row: dict[str, Any] = {
        "id": sid, "name": name, "capability": cap, "skill": skill,
        "provider": "", "model": "",
        "params": params,
        "gate": {"before": gate_before, "after": gate_after, "note": "", "groups": []},
        "enabled": True,
    }
    if pack:
        row["skill_pack"] = {"pack": pack, "path": path, "name": pack_name or name}
    return row


def _tingyin_attr() -> dict[str, str]:
    return {"origin": "builtin", "label": "内置自研",
            "author": "听音", "license": "Apache-2.0", "url": ""}


def _drama_presets() -> list[dict[str, Any]]:
    return [
        {
            "id": "tingyin-drama-studio",
            "name": "听音导演 · 短剧（多参切镜头）",
            "category": "drama", "category_label": "影视短剧", "mode_tag": "多参切镜头",
            "desc": "剧本节拍 → 资产拆批生图 → 分镜预演 → 多模型编译 → 独立艺术评审 → Preflight 预检按槽出视频 → 合成",
            "requires_pack": "tingyin-director",
            "fallback_attribution": _tingyin_attr(),
            "steps": [
                _step("script", "剧本与节拍分段", "text", "", "tingyin-director", "ty-script-beat/SKILL.md", "ty-script-beat", gate_after=True),
                _step("assets", "资产拆解与批量图词", "text", "", "tingyin-director", "ty-asset-forge/SKILL.md", "ty-asset-forge", gate_after=True),
                _step("concept", "资产参考图批量生成", "image", "", gate_after=True),
                _step("storyboard", "分镜调度与首帧预演", "text", "", "tingyin-director", "ty-storyboard-previs/SKILL.md", "ty-storyboard-previs", gate_after=True),
                _step("compile", "视频提示词编译（切镜头）", "text", "", "tingyin-director", "ty-video-compiler/SKILL.md", "ty-video-compiler", shot_mode="multi-shot"),
                _step("critic", "独立艺术评审与返修", "text", "", "tingyin-director", "ty-critic-review/SKILL.md", "ty-critic-review", gate_after=True),
                _step("shot", "多参视频批量生成", "video", "", gate_before=True, refs_from="concept", shot_mode="multi-shot"),
                _step("compose", "合成成片", "compose", "compose"),
            ],
        },
        {
            "id": "tingyin-drama-onetake",
            "name": "听音导演 · 一镜到底长镜头",
            "category": "drama", "category_label": "影视短剧", "mode_tag": "一镜到底",
            "desc": "全段禁切镜连续物理运镜：剧本连续动线 → 资产出图 → 一镜到底调度 → 编译（自动拦切镜）→ 接续/分窗生成 → 合成",
            "requires_pack": "tingyin-director",
            "fallback_attribution": _tingyin_attr(),
            "steps": [
                _step("script", "连续时空与动线剧本", "text", "", "tingyin-director", "ty-script-beat/SKILL.md", "ty-script-beat", gate_after=True),
                _step("assets", "资产拆解与批量图词", "text", "", "tingyin-director", "ty-asset-forge/SKILL.md", "ty-asset-forge", gate_after=True),
                _step("concept", "资产与首帧参考图生成", "image", "", gate_after=True),
                _step("storyboard", "一镜到底连续运镜调度", "text", "", "tingyin-director", "ty-storyboard-previs/SKILL.md", "ty-storyboard-previs", gate_after=True, shot_mode="one-take"),
                _step("compile", "一镜到底提示词编译", "text", "", "tingyin-director", "ty-video-compiler/SKILL.md", "ty-video-compiler", gate_after=True, shot_mode="one-take"),
                _step("shot", "一镜到底 / 接续视频生成", "video", "", gate_before=True, refs_from="concept", shot_mode="one-take"),
                _step("compose", "合成成片", "compose", "compose"),
            ],
        },
    ]


def _media_presets() -> list[dict[str, Any]]:
    return [
        {
            "id": "tingyin-mv-flow",
            "name": "听音导演 · 舞蹈 MV / 卡点短片",
            "category": "mv", "category_label": "舞蹈 MV", "mode_tag": "卡点 / 唱段",
            "desc": "歌曲节拍与乐句切窗 → 主视觉资产拆批生图 → 卡点分镜与视频编译 → Preflight 批量出片 → 铺原曲合成",
            "requires_pack": "tingyin-director",
            "fallback_attribution": _tingyin_attr(),
            "steps": [
                _step("audio-sync", "音乐节拍与声画分段", "text", "", "tingyin-director", "ty-audio-sync/SKILL.md", "ty-audio-sync", gate_after=True),
                _step("assets", "主视觉资产与批量图词", "text", "", "tingyin-director", "ty-asset-forge/SKILL.md", "ty-asset-forge", gate_after=True),
                _step("concept", "资产参考图批量生成", "image", "", gate_after=True),
                _step("compile", "卡点分镜与视频编译", "text", "", "tingyin-director", "ty-video-compiler/SKILL.md", "ty-video-compiler", gate_after=True),
                _step("shot", "MV 视频批量生成", "video", "", gate_before=True, refs_from="concept", shot_mode="multi-shot"),
                _step("compose", "对齐原曲合成成片", "compose", "compose"),
            ],
        },
        {
            "id": "tingyin-motion-replica",
            "name": "听音导演 · 动作迁移（视频复刻）",
            "category": "replica", "category_label": "动作迁移", "mode_tag": "视频复刻",
            "desc": "适配 H3 视频复刻 / 多参混用：拆解源视频运动相位 → 生成目标角色/场景资产图 → 复刻提示词编译 → 动作迁移生成",
            "requires_pack": "tingyin-director",
            "fallback_attribution": _tingyin_attr(),
            "steps": [
                _step("analyze", "源视频运动相位拆解", "text", "", "tingyin-director", "ty-motion-transfer/SKILL.md", "ty-motion-transfer", gate_after=True),
                _step("assets", "目标角色与场景图词", "text", "", "tingyin-director", "ty-asset-forge/SKILL.md", "ty-asset-forge", gate_after=True),
                _step("concept", "目标资产图生成", "image", "", gate_after=True),
                _step("compile", "动作迁移视频稿编译", "text", "", "tingyin-director", "ty-video-compiler/SKILL.md", "ty-video-compiler", gate_after=True, shot_mode="replica"),
                _step("shot", "视频复刻 / 迁移生成", "video", "", gate_before=True, refs_from="upstream", shot_mode="replica"),
            ],
        },
        {
            "id": "tingyin-digital-human",
            "name": "听音导演 · 数字人口播 / 唱段贴轨",
            "category": "digital-human", "category_label": "数字人", "mode_tag": "音频口型驱动",
            "desc": "音频先行：口播分句与气口 → TTS 音色克隆合成音轨（A1+）→ 稳机位画面编译 → 音频驱动口型生成（h3-lipsync / Pika）",
            "requires_pack": "tingyin-director",
            "fallback_attribution": _tingyin_attr(),
            "steps": [
                _step("script", "口播文案分句与 TTS 批次", "text", "", "tingyin-director", "ty-digital-human/SKILL.md", "ty-digital-human", gate_after=True),
                _step("voice", "音色克隆 / 配音生成", "audio", "", gate_after=True),
                _step("assets", "主播形象图词（已有图可停用）", "text", "", "tingyin-director", "ty-asset-forge/SKILL.md", "ty-asset-forge"),
                _step("concept", "主播定妆图生成（已有图可停用）", "image", "", gate_after=True),
                _step("compile", "口型驱动画面编译", "text", "", "tingyin-director", "ty-digital-human/SKILL.md", "ty-digital-human", gate_after=True, shot_mode="lipsync"),
                _step("shot", "音频驱动口型视频生成", "video", "", gate_before=True, refs_from="upstream", shot_mode="lipsync"),
                _step("compose", "拼接成片", "compose", "compose"),
            ],
        },
    ]


def _extra_presets() -> list[dict[str, Any]]:
    return [
        {
            "id": "tingyin-asset-pack",
            "name": "听音导演 · 纯图片资产工坊",
            "category": "assets", "category_label": "图片资产", "mode_tag": "纯生图拆批",
            "desc": "只出角色六视图、场景空景、道具多角度与关键首帧，不触发视频生成，适合前置定妆与世界观铺图",
            "requires_pack": "tingyin-director",
            "fallback_attribution": _tingyin_attr(),
            "steps": [
                _step("assets", "资产三清单与9槽批量图词", "text", "", "tingyin-director", "ty-asset-forge/SKILL.md", "ty-asset-forge", gate_after=True),
                _step("concept", "资产图批量生成", "image", "", gate_after=True),
                _step("review", "资产一致性复核", "text", "", "tingyin-director", "ty-critic-review/SKILL.md", "ty-critic-review"),
            ],
        },
        {
            "id": "laoli-h3-drama",
            "name": "老李 H3 短剧全流程",
            "category": "drama", "category_label": "影视短剧", "mode_tag": "H3 多参切镜头",
            "desc": "适配 MiniMax H3：G0 锁与剧本 → 资产三清单与9图槽图词 → 资产出图 → H3 四轴分镜表演 → 六段式编译与词根清洗 → H3 批量生视频 → 合成",
            "requires_pack": "forest-laoli-h3",
            "fallback_attribution": {"origin": "third_party", "label": "第三方开源", "author": "lixiaoxiao9888-create", "license": "MIT", "url": "https://github.com/lixiaoxiao9888-create/forest-laoli-h3"},
            "steps": [
                _step("script", "G0 锁与剧本节拍", "text", "", "forest-laoli-h3", "forest-laoli-h3/references/script-layer.md", "剧本层", gate_after=True),
                _step("assets", "资产三清单与9图槽图词", "text", "", "forest-laoli-h3", "forest-laoli-h3/references/asset-layer.md", "资产层", gate_after=True),
                _step("concept", "资产参考图生成", "image", "", gate_after=True),
                _step("storyboard", "H3 分镜与四区表演", "text", "", "forest-laoli-h3", "forest-laoli-h3/references/camera-four-axis-h3.md", "四轴分镜", gate_after=True),
                _step("h3-compile", "H3 六段式编译与清洗", "text", "shot-video", "forest-laoli-h3", "forest-laoli-h3/references/h3-format.md", "H3 六段式", gate_after=True),
                _step("shot", "H3 视频生成", "video", "", gate_before=True, refs_from="concept", shot_mode="multi-shot"),
                _step("compose", "合成成片", "compose", "compose"),
            ],
        },
        {
            "id": "laoli-seedance-drama",
            "name": "老李 Seedance 短剧全流程",
            "category": "drama", "category_label": "影视短剧", "mode_tag": "Seedance 多参",
            "desc": "适配 Seedance 2.5 / 2.0：五道锁与剧本开发 → 资产五宫格与四格/八格图词 → 资产出图 → 分镜调度与故事板 → 七段式投喂与质检 → 视频生成 → 合成",
            "requires_pack": "manju-laoli-skill",
            "fallback_attribution": {"origin": "third_party", "label": "第三方开源", "author": "lixiaoxiao9888-create", "license": "MIT", "url": "https://github.com/lixiaoxiao9888-create/manju-laoli-skill"},
            "steps": [
                _step("script", "立项锁与剧本开发", "text", "", "manju-laoli-skill", "sd-script-engine/SKILL.md", "sd-script-engine", gate_after=True),
                _step("assets", "资产锁定与五宫格图词", "text", "", "manju-laoli-skill", "sd-asset-engine/SKILL.md", "sd-asset-engine", gate_after=True),
                _step("concept", "资产参考图生成", "image", "", gate_after=True),
                _step("storyboard", "分镜调度与故事板", "text", "", "manju-laoli-skill", "sd-storyboard-engine/SKILL.md", "sd-storyboard-engine", gate_after=True),
                _step("feed", "七段式投喂与出稿质检", "text", "", "manju-laoli-skill", "sd-feed-engine/SKILL.md", "sd-feed-engine", gate_after=True),
                _step("shot", "视频批量生成", "video", "", gate_before=True, refs_from="concept", shot_mode="multi-shot"),
                _step("compose", "合成成片", "compose", "compose"),
            ],
        },
    ]


def _preset_specs() -> list[dict[str, Any]]:
    """内置一键全流程模板（按 业务路线 × 执行形态 组织，听音自研与第三方开源来源均明示）。"""
    return [*_drama_presets(), *_media_presets(), *_extra_presets()]


def presets() -> list[dict[str, Any]]:
    """返回可直接套用的全流程预设（自动标注依赖的技能包是否已安装 + 第三方归属）。"""
    installed_packs = {p["id"]: p for p in skill_packs.list_packs()}
    existing_pipes = {str(p.get("id") or "") for p in agent_pipelines.load().get("pipelines") or []}
    out: list[dict[str, Any]] = []
    for spec in _preset_specs():
        req = spec["requires_pack"]
        pack_info = installed_packs.get(req) if req else None
        attr = (pack_info.get("attribution") if pack_info else None) or spec["fallback_attribution"]
        is_builtin_pack = req in skill_packs.BUILTIN_PACKS
        out.append({
            "id": spec["id"],
            "name": spec["name"],
            "category": spec.get("category") or "drama",
            "category_label": spec.get("category_label") or "",
            "mode_tag": spec.get("mode_tag") or "",
            "desc": spec["desc"],
            "steps_count": len(spec["steps"]),
            "requires_pack": req,
            "available": (not req) or is_builtin_pack or (req in installed_packs),
            "installed": spec["id"] in existing_pipes,
            "attribution": attr,
        })
    return out


def apply_preset(preset_id: str, replace: bool = True) -> dict[str, Any]:
    """将一条预设落盘成可编辑流程；若用户删了某个内置短技能则自动跳过该短技能引用。"""
    spec = next((s for s in _preset_specs() if s["id"] == str(preset_id or "").strip()), None)
    if not spec:
        raise agent_pipelines.ConfigError(f"没有这个流程模板：{preset_id}")
    req = spec["requires_pack"]
    installed_packs = {p["id"] for p in skill_packs.list_packs()}
    if req and req not in installed_packs:
        if req == "tingyin-director":
            skill_packs.install_from_dir("builtin:tingyin-director", replace=True)
        else:
            raise agent_pipelines.ConfigError(
                f"请先到「设置 → 技能包」安装「{req}」，再套用这条全流程模板")
    data = agent_pipelines.load()
    known_skills = {str(s.get("id") or "") for s in data.get("skills") or []}
    steps = copy.deepcopy(spec["steps"])
    for step in steps:
        if step.get("skill") and step["skill"] not in known_skills:
            step["skill"] = ""
    pid = spec["id"]
    if not replace:
        used = {str(p.get("id") or "") for p in data.get("pipelines") or []}
        idx = 2
        while pid in used:
            pid = f"{spec['id']}-{idx}"
            idx += 1
    return agent_pipelines.upsert_pipeline({
        "id": pid,
        "name": spec["name"],
        "desc": spec["desc"],
        "steps": steps,
    })


def enriched_public() -> dict[str, Any]:
    """在 `agent_pipelines.public()` 基础上附带页面需要的助手、技能包、预设与执行器状态。"""
    data = agent_pipelines.public()
    data["chat_agents"] = chat_agents()
    data["skill_packs"] = pack_catalog()
    data["presets"] = presets()
    data["runners"] = pipeline_runs.registered_kinds()
    data["shot_modes"] = [
        {"id": "multi-shot", "name": "多参切镜头"},
        {"id": "one-take", "name": "一镜到底"},
        {"id": "lipsync", "name": "数字人口型"},
        {"id": "replica", "name": "视频复刻"},
    ]
    data["thinking_modes"] = [
        {"id": "off", "name": "快速直出（推荐）"},
        {"id": "auto", "name": "允许深度思考"},
    ]
    data["preset_categories"] = [
        {"id": "all", "name": "全部"},
        {"id": "drama", "name": "影视短剧"},
        {"id": "mv", "name": "舞蹈 MV"},
        {"id": "replica", "name": "动作迁移"},
        {"id": "digital-human", "name": "数字人"},
        {"id": "assets", "name": "图片资产"},
    ]
    return data
