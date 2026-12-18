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

# 资产必出视图：角色四视图（正/侧/背全身+面部特写），场景全景+细节，道具单体。
ASSET_VIEWS: dict[str, tuple[str, ...]] = {
    "角色": ("front", "side", "back", "face"),
    "场景": ("wide", "detail"),
    "道具": ("single",),
}
VIEW_LABELS = {"front": "正面全身", "side": "侧面全身", "back": "背面全身",
               "face": "面部特写", "wide": "全景", "detail": "细节特写",
               "single": "单体特写"}
# 分镜挂载优先序：面部特写保脸、正面全身保服装，其余视图兜底。
VIEW_PRIORITY = ("face", "front", "wide", "single", "side", "detail", "back")

# 中文台词语速折算：约 4 字/秒，留呼吸余量按 4.5 字/秒判超长。
CHARS_PER_SECOND = 4.5
# 总时长对锁容差：超出目标 20% 判越界（锁是硬约束，不是建议）。
DURATION_TOLERANCE = 0.2


def required_views(kind: str) -> tuple[str, ...]:
    return ASSET_VIEWS.get(str(kind or ""), ("single",))


def view_url(item: dict[str, Any], view: str) -> str:
    views = item.get("views") or {}
    row = views.get(view) or {}
    url = str(row.get("url") or "") if isinstance(row, dict) else str(row or "")
    if url:
        return url
    # 旧项目只有 image_url 一张：算作正面全身/全景/单体，不算四视图齐。
    if view in ("front", "wide", "single"):
        return str(item.get("image_url") or "")
    return ""


def missing_views(item: dict[str, Any]) -> list[str]:
    return [v for v in required_views(str(item.get("kind") or ""))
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


def max_shots(project: dict[str, Any]) -> int:
    """镜数上限：锁里显式 max_shots 优先，否则按目标时长折算（每镜≥2.5s）。"""
    locks = project.get("locks") or {}
    explicit = int(locks.get("max_shots") or 0)
    if explicit > 0:
        return explicit
    duration = float(locks.get("duration_s") or 60)
    return max(1, math.ceil(duration / 2.5))


def dialogue_chars(dialogue: str) -> int:
    text = re.sub(r"^[^「『]{0,12}[「『]", "", str(dialogue or ""))
    text = text.strip("」』 。，、！？…")
    return len(re.sub(r"\s", "", text))


def board_issues(project: dict[str, Any],
                 items: list[dict[str, Any]]) -> list[str]:
    """分镜结构化校验 + 质检前置清单（同一判据，生成队列也用它拦）。"""
    locks = project.get("locks") or {}
    issues: list[str] = []
    if not items:
        return ["分镜为空：没有解析到任何镜头（检查输出格式）"]
    cap = max_shots(project)
    if len(items) > cap:
        issues.append(f"镜数 {len(items)} 超过立项锁上限 {cap} 镜"
                      "（类型包/模型不许擅自拆镜，合并镜头或改锁）")
    total = sum(float(i.get("duration_s") or 0) for i in items)
    target = float(locks.get("duration_s") or 0)
    if target and total > target * (1 + DURATION_TOLERANCE):
        issues.append(f"总时长 {total:g}s 超过立项锁 {target:g}s"
                      f"（容差 {int(DURATION_TOLERANCE * 100)}%）")
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    asset_names = {str(a.get("name")) for a in assets}
    anchors = {str(a.get("name")): str(a.get("anchor") or "") for a in assets}
    for item in items:
        no = item.get("no")
        for field, label in (("shot", "景别"), ("camera", "运镜"),
                             ("blocking", "站位"), ("action_start", "动作起"),
                             ("action_end", "动作止"), ("seam", "段缝衔接")):
            if not str(item.get(field) or "").strip():
                issues.append(f"镜{no} 缺{label}")
        if not str(item.get("action") or "").strip() and \
                not str(item.get("action_start") or "").strip():
            issues.append(f"镜{no} 缺动作")
        names = [str(n).strip() for n in item.get("asset_names") or [] if str(n).strip()]
        if not names:
            issues.append(f"镜{no} 未引用出镜资产")
        for name in names:
            if find_asset(assets, name) is None:
                issues.append(f"镜{no} 引用的资产「{name}」不存在")
        dur = float(item.get("duration_s") or 0)
        if dur <= 0:
            issues.append(f"镜{no} 时长不合法")
        chars = dialogue_chars(str(item.get("dialogue") or ""))
        if chars and dur and chars > dur * CHARS_PER_SECOND:
            issues.append(f"镜{no} 台词 {chars} 字，{dur:g}s 说不完"
                          f"（上限约 {int(dur * CHARS_PER_SECOND)} 字）")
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
                    issues.append(f"镜{no} 未复述「{hit.get('name')}」外观锚点")
    return issues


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
