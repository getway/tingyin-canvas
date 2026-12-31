# -*- coding: utf-8 -*-
"""创作台机器硬门：资产四视图 / 分镜结构化校验 / 质检前置 / 立项锁约束。

skills 模板是「写给模型看的规则」，这里是「机器执行的验收」：不合格
打回模型重写（studio_run 负责重试），仍不过如实报错停在当前阶段，
不许进生成队列烧 GPU。纯函数、无 IO，单测直接驱动。
"""
from __future__ import annotations

import math
import re
from typing import Any

# 资产必出视图：未指定 sheet_mode 时保持兼容旧四视图/双视图；
# 指定单板模式（sheet3/sheet4/master/grid5）时以 1 张高清总板完成定稿（省参考槽且更稳）。
ASSET_VIEWS: dict[str, tuple[str, ...]] = {
    "角色": ("front", "side", "back", "face"),
    "场景": ("wide", "detail"),
    "道具": ("single",),
}
SINGLE_SHEET_MODES = ("sheet3", "sheet4", "master", "grid5")
SHEET_MODE_LABELS = {
    "sheet3": "3View 三视图板 (4:3)",
    "sheet4": "四格纯图板 (16:9)",
    "split4": "分拆四张独立图",
    "master": "单一主视角母版",
    "grid5": "五宫格场景拼接图 (16:9)",
    "split2": "分拆全景+细节两图",
    "single": "纯净单体静物图",
}
VIEW_LABELS = {"sheet": "设定总板", "front": "正面全身", "side": "侧面全身",
               "back": "背面全身", "face": "面部特写", "wide": "全景",
               "detail": "细节特写", "single": "单体特写"}
# 分镜挂载优先序：高清总板优先（1 槽锁全貌），其次面部特写与正面全身。
VIEW_PRIORITY = ("sheet", "face", "front", "wide", "single", "side", "detail", "back")

# 中文台词语速折算：约 4 字/秒，留呼吸余量按 4.5 字/秒判超长。
CHARS_PER_SECOND = 4.5
# 总时长对锁容差：超出目标 20% 判越界（锁是硬约束，不是建议）。
DURATION_TOLERANCE = 0.2


def required_views(kind: str) -> tuple[str, ...]:
    return ASSET_VIEWS.get(str(kind or ""), ("single",))


def required_views_of(item: dict[str, Any]) -> tuple[str, ...]:
    mode = str(item.get("sheet_mode") or "").strip()
    if mode in SINGLE_SHEET_MODES:
        return ("sheet",)
    return required_views(str(item.get("kind") or ""))


def view_url(item: dict[str, Any], view: str) -> str:
    views = item.get("views") or {}
    row = views.get(view) or {}
    url = str(row.get("url") or "") if isinstance(row, dict) else str(row or "")
    if url:
        return url
    # 旧项目只有 image_url 一张：算作总板/正面全身/全景/单体。
    if view in ("sheet", "front", "wide", "single"):
        return str(item.get("image_url") or "")
    return ""


def missing_views(item: dict[str, Any]) -> list[str]:
    return [v for v in required_views_of(item)
            if not view_url(item, v)]


def asset_gate_issues(project: dict[str, Any],
                      names: list[str] | None = None) -> list[str]:
    """资产图未齐清单。names 给定时只查分镜引用的资产（生成门判据）。"""
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    issues: list[str] = []
    if names is None:
        targets = assets
        if not targets:
            return ["还没有资产条目，先跑资产阶段"]
    else:
        targets = []
        for name in names:
            hit = find_asset(assets, name)
            if hit is None:
                issues.append(f"分镜引用的资产「{name}」不存在")
            elif hit not in targets:
                targets.append(hit)
    for item in targets:
        miss = missing_views(item)
        if miss:
            labels = "、".join(VIEW_LABELS[v] for v in miss)
            issues.append(f"资产「{item.get('name')}」（{item.get('kind')}）"
                          f"缺视图：{labels}")
    return issues


def find_asset(assets: list[dict[str, Any]], name: str) -> dict | None:
    name = str(name or "").strip()
    if not name:
        return None
    return next((a for a in assets if str(a.get("name")) == name), None) or \
        next((a for a in assets
              if str(a.get("name") or "").startswith(name)), None)


def episode_duration(project: dict[str, Any],
                     episode_id: str | None = None) -> float:
    """单集目标时长：指定集/当前集 duration_target_s，缺集层回落立项锁。"""
    eps = [e for e in project.get("episodes") or [] if isinstance(e, dict)]
    ep = None
    if episode_id:
        ep = next((e for e in eps if str(e.get("id")) == str(episode_id)), None)
    if ep is None and eps:
        active = str(project.get("active_episode_id") or "")
        ep = next((e for e in eps if str(e.get("id")) == active), eps[0])
    if ep is not None and ep.get("duration_target_s"):
        return float(ep["duration_target_s"])
    return float((project.get("locks") or {}).get("duration_s") or 60)


def max_shots(project: dict[str, Any],
              episode_id: str | None = None) -> int:
    """镜数上限：锁里显式 max_shots 优先，否则按单集目标时长折算（每镜≥2.5s）。"""
    locks = project.get("locks") or {}
    explicit = int(locks.get("max_shots") or 0)
    if explicit > 0:
        return explicit
    return max(1, math.ceil(episode_duration(project, episode_id) / 2.5))


def dialogue_chars(dialogue: str) -> int:
    text = re.sub(r"^[^「『]{0,12}[「『]", "", str(dialogue or ""))
    text = text.strip("」』 。，、！？…")
    return len(re.sub(r"\s", "", text))


def board_issue_entries(project: dict[str, Any],
                        items: list[dict[str, Any]],
                        episode_id: str | None = None) -> list[tuple[Any, str]]:
    """结构化分镜质检：返回 (镜号或 None, 错误文案)，供队列按目标镜号精准过滤。"""
    entries: list[tuple[Any, str]] = []
    if not items:
        return [(None, "分镜为空：没有解析到任何镜头（检查输出格式）")]
    cap = max_shots(project, episode_id)
    if len(items) > cap:
        entries.append((None, f"镜数 {len(items)} 超过立项锁上限 {cap} 镜"
                        "（类型包/模型不许擅自拆镜，合并镜头或改锁）"))
    total = sum(float(i.get("duration_s") or 0) for i in items)
    target = episode_duration(project, episode_id)
    if target and total > target * (1 + DURATION_TOLERANCE):
        entries.append((None, f"总时长 {total:g}s 超过单集目标 {target:g}s"
                        f"（容差 {int(DURATION_TOLERANCE * 100)}%）"))
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    anchors = {str(a.get("name")): str(a.get("anchor") or "") for a in assets}
    for item in items:
        no = item.get("no")
        for field, label in (("shot", "景别"), ("camera", "运镜"),
                             ("blocking", "站位"), ("action_start", "动作起"),
                             ("action_end", "动作止"), ("seam", "段缝衔接")):
            if not str(item.get(field) or "").strip():
                entries.append((no, f"镜{no} 缺{label}"))
        if not str(item.get("action") or "").strip() and \
                not str(item.get("action_start") or "").strip():
            entries.append((no, f"镜{no} 缺动作"))
        names = [str(n).strip() for n in item.get("asset_names") or [] if str(n).strip()]
        if not names:
            entries.append((no, f"镜{no} 未引用出镜资产"))
        for name in names:
            if find_asset(assets, name) is None:
                entries.append((no, f"镜{no} 引用的资产「{name}」不存在"))
        dur = float(item.get("duration_s") or 0)
        if dur <= 0:
            entries.append((no, f"镜{no} 时长不合法"))
        chars = dialogue_chars(str(item.get("dialogue") or ""))
        if chars and dur and chars > dur * CHARS_PER_SECOND:
            entries.append((no, f"镜{no} 台词 {chars} 字，{dur:g}s 说不完"
                            f"（上限约 {int(dur * CHARS_PER_SECOND)} 字）"))
        # 锚点复述：出镜角色的标志物至少在动作/站位里出现一处关键词
        text = " ".join(str(item.get(k) or "") for k in
                        ("action", "blocking", "action_start", "action_end"))
        for name in names:
            hit = find_asset(assets, name)
            if hit and hit.get("kind") == "角色":
                anchor = anchors.get(str(hit.get("name")), "")
                keys = [k for k in re.split(r"[，、；/·\s]+", anchor)
                        if len(k) >= 2]
                if keys and not any(k in text for k in keys) \
                        and str(hit.get("name")) not in text:
                    entries.append((no, f"镜{no} 未复述「{hit.get('name')}」外观锚点"))
    return entries


def board_issues(project: dict[str, Any],
                 items: list[dict[str, Any]],
                 episode_id: str | None = None) -> list[str]:
    """分镜结构化校验 + 质检前置清单（同一判据，生成队列也用它拦）。"""
    return [msg for _, msg in board_issue_entries(project, items, episode_id)]


def script_issues(text: str) -> list[str]:
    """剧本自检：场头/冲突点/台词长度/起承转合的机器可判部分。"""
    body = str(text or "").strip()
    if not body:
        return ["剧本为空"]
    issues: list[str] = []
    scenes = re.findall(r"^##\s*场\s*\d+", body, re.M)
    if not scenes:
        issues.append("没有「## 场N」场头（格式不合规，机器无法解析）")
    if len(scenes) == 1 and len(body) > 600:
        issues.append("只有一场但篇幅过长：一场只推进一个冲突点，拆场")
    for line in body.splitlines():
        if "台词" in line:
            for said in re.findall(r"[「『]([^」』]+)[」』]", line):
                if len(re.sub(r"\s", "", said)) > 25:
                    issues.append(f"台词单句超 25 字：「{said[:20]}…」")
    if "人物" not in body:
        issues.append("剧本未标注出场人物")
    if "动作" not in body:
        issues.append("剧本未写可见动作（只有台词/旁白拍不出来）")
    return issues


def lock_conflicts(project: dict[str, Any],
                   proposed: dict[str, Any]) -> list[str]:
    """题材助手等外部建议与已有锁的冲突（以锁为准，明示不静默改写）。"""
    locks = project.get("locks") or {}
    labels = {"genre": "题材", "style": "风格", "aspect": "画幅",
              "duration_s": "时长", "model": "模型", "seam": "段缝"}
    conflicts = []
    for key, label in labels.items():
        new = proposed.get(key)
        old = locks.get(key)
        if new in (None, "") or old in (None, ""):
            continue
        if str(new) != str(old):
            conflicts.append(f"{label}：建议「{new}」与立项锁「{old}」冲突，以锁为准")
    return conflicts
