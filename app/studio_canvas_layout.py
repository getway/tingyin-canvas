# -*- coding: utf-8 -*-
"""导演台长视频节点在画布上的默认分组与落位（2026-12-22 用户口径）。

「默认给长视频分节点分组，避免排序到其他长视频节点下」：
  · 一个导演台项目 = 一个画布分组（settings.canvasGroups，组框机制现成），
    资产 + 分镜段节点默认进自己项目的组，组名带项目名；
  · 同步落位按项目分块：新项目整块落在已有内容下方，不与别的长视频
    节点同列交替；块内资产一列、分镜按段序网格；
  · 增量同步只摆新节点（已有节点哪怕被用户拖走也一像素不动），
    新段只进自己组、落在自己块里，撞位就同列往下顺延；
  · 用户手动解组后记 dismissed，重复同步不许把组又建回来；
    用户手动把节点编进别的组，自动分组不抢人（只认领无组节点）。
"""
from __future__ import annotations

import re
from typing import Any

from . import canvas_store
from .studio_store import StudioError

GROUP_COLORS = ["#6f8dff", "#39b98a", "#e79a3c", "#b483ff", "#ef6b8a", "#3fb6d8"]
ASSET_W, ASSET_H, ASSET_DY = 332, 260, 300
BOARD_W, BOARD_H = 380, 280
BOARD_DX, BOARD_DY, BOARD_COLS = 420, 320, 4
BOARD_X_OFF = 480          # 分镜网格左缘相对块原点（资产列 332 + 留白）
BLOCK_GAP = 160            # 新项目块与已有内容之间的纵向空档


def group_id(project_id: str) -> str:
    """确定性组 id：前后端同一口径，重复同步/排版都认同一组。"""
    safe = re.sub(r"[^A-Za-z0-9_-]", "", str(project_id or ""))[:40]
    return f"grp_studio_{safe}"


def make_ref(project: dict, stage: str, item: dict, idx: int,
             episode_id: str = "", episode_no: int | None = None) -> dict:
    """studioRef 带段序与项目名：排版只靠它就能按项目分组、组内按序，
    不必再从标题「镜N」里猜（旧节点没有 order，前端有兜底）。
    集层：board 节点带 episode_id（资产共享为 ""），节点匹配含集，
    防跨集覆盖；分组仍项目级。"""
    ref = {"project_id": str(project.get("id") or ""), "stage": stage,
           "item_id": item.get("id"), "order": idx,
           "episode_id": str(episode_id or ""),
           "project_title": str(project.get("title") or "")[:80]}
    if episode_no is not None:
        ref["episode_no"] = int(episode_no)
    if stage == "board":
        try:
            ref["no"] = int(item.get("no") or idx + 1)
        except (TypeError, ValueError):
            ref["no"] = idx + 1
    return ref


def _pid(node: dict) -> str:
    ref = node.get("studioRef") or {}
    return str(ref.get("project_id") or "") if isinstance(ref, dict) else ""


def _box(node: dict) -> tuple[float, float, float, float]:
    x = float(node.get("x") or 0)
    y = float(node.get("y") or 0)
    w = float(node.get("w") or node.get("cardW") or ASSET_W)
    h = float(node.get("h") or node.get("cardH") or ASSET_H)
    return x, y, w, h


def block_origin(nodes: list, project_id: str) -> tuple[float, float]:
    """项目块原点：已有本项目节点就贴它的左上角（尊重用户拖过的布局，
    新段往自己块里续）；新项目整块落在已有内容下方；空画布 80,80。"""
    mine = [n for n in nodes if isinstance(n, dict) and _pid(n) == project_id]
    if mine:
        return (min(_box(n)[0] for n in mine), min(_box(n)[1] for n in mine))
    live = [n for n in nodes if isinstance(n, dict)]
    if not live:
        return (80.0, 80.0)
    left = min(_box(n)[0] for n in live)
    bottom = max(_box(n)[1] + _box(n)[3] for n in live)
    return (left, bottom + BLOCK_GAP)


def _overlaps(nodes: list, x: float, y: float, w: float, h: float) -> bool:
    for n in nodes:
        if not isinstance(n, dict):
            continue
        nx, ny, nw, nh = _box(n)
        if x < nx + nw + 16 and nx < x + w + 16 \
                and y < ny + nh + 16 and ny < y + h + 16:
            return True
    return False


def free_position(nodes: list, x: float, y: float,
                  w: float, h: float) -> tuple[float, float]:
    """目标位撞了就同列往下顺延找空位（不横移进别的项目块里）。"""
    step = h + 40
    for i in range(200):
        cy = y + i * step
        if not _overlaps(nodes, x, cy, w, h):
            return (x, cy)
    return (x, y + 200 * step)


def asset_position(nodes: list, origin: tuple, idx: int) -> tuple[float, float]:
    return free_position(nodes, origin[0], origin[1] + idx * ASSET_DY,
                         ASSET_W, ASSET_H)


def board_position(nodes: list, origin: tuple, idx: int) -> tuple[float, float]:
    """分镜按段序网格：左→右、上→下，一眼读出长视频段序。"""
    x = origin[0] + BOARD_X_OFF + (idx % BOARD_COLS) * BOARD_DX
    y = origin[1] + (idx // BOARD_COLS) * BOARD_DY
    return free_position(nodes, x, y, BOARD_W, BOARD_H)


def ensure_group(canvas: dict, project: dict, member_ids: list) -> dict | None:
    """把本项目节点认领进自己的分组（settings.canvasGroups）。

    只认领无组节点与已在自己组里的节点；手动解组过的项目不再自动建组。
    返回组 dict；被 dismissed 或无成员时返回 None。
    """
    project_id = str(project.get("id") or "")
    settings = canvas.setdefault("settings", {})
    if not isinstance(settings, dict):
        settings = canvas["settings"] = {}
    dismissed = settings.get("studioGroupDismissed") or {}
    if isinstance(dismissed, dict) and dismissed.get(project_id):
        return None
    groups = settings.setdefault("canvasGroups", [])
    if not isinstance(groups, list):
        groups = settings["canvasGroups"] = []
    gid = group_id(project_id)
    mine = next((g for g in groups if isinstance(g, dict)
                 and (g.get("id") == gid
                      or g.get("studioProjectId") == project_id)), None)
    claimed_elsewhere = set()
    for g in groups:
        if isinstance(g, dict) and g is not mine:
            claimed_elsewhere.update(g.get("nodeIds") or [])
    live = {n.get("id") for n in canvas.get("nodes") or []
            if isinstance(n, dict)}
    keep = [i for i in (mine.get("nodeIds") or []) if i in live] if mine else []
    for nid in member_ids:
        if nid in live and nid not in keep and nid not in claimed_elsewhere:
            keep.append(nid)
    if not keep:
        return None
    title = str(project.get("title") or "长视频").strip() or "长视频"
    if mine is None:
        used = {str(g.get("color") or "") for g in groups
                if isinstance(g, dict)}
        color = next((c for c in GROUP_COLORS if c not in used),
                     GROUP_COLORS[len(groups) % len(GROUP_COLORS)])
        mine = {"id": gid, "name": f"{title} · 长视频", "color": color,
                "nodeIds": keep, "studioProjectId": project_id}
        groups.append(mine)
    else:
        mine["id"] = gid
        mine["studioProjectId"] = project_id
        mine["nodeIds"] = keep
        if not mine.get("name"):
            mine["name"] = f"{title} · 长视频"
        if not mine.get("color"):
            mine["color"] = GROUP_COLORS[0]
    return mine


def resolve_target_canvas(project: dict, target_canvas_id: str = "",
                          create_new: bool = False) -> tuple[dict, str]:
    """同步目标画布三选一（导演台同步弹窗）：已有画布 / 新建 / 当前绑定。

    选已有即双项目同画布（整块排在已有内容下方、单独成组，见上）；
    目标不存在回 404，不静默新建。改绑由调用方落项目记录。
    """
    target = str(target_canvas_id or "").strip()
    if create_new and target:
        raise StudioError("目标画布只能选一个：新建和已有画布不能同时选")
    canvas_id = str(project.get("canvas_id") or "")
    canvas = None
    if target:
        try:
            canvas = canvas_store.load_canvas(target)
        except Exception:
            raise StudioError("目标画布不存在或已删除，请重新选择", 404)
        canvas_id = target
    elif not create_new and canvas_id:
        try:
            canvas = canvas_store.load_canvas(canvas_id)
        except Exception:
            canvas_id = ""
    if canvas is None:
        canvas = canvas_store.new_canvas(title=f"{project['title']} · 创作台")
        canvas_id = canvas["id"]
    return canvas, canvas_id
