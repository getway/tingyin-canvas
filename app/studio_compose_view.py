# -*- coding: utf-8 -*-
"""创作台合成清单与导出格式化（从 studio_queue 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

import json
from typing import Any

from . import studio_compose, studio_seam, studio_store


def compose_list(project_id: str, episode_id: str | None = None) -> dict[str, Any]:
    """合成清单（按集，studio_compose）+ 接缝状态与警告（studio_seam）。"""
    data = studio_compose.compose_list(project_id, episode_id)
    project = studio_store.get_project(project_id)
    ep_id = data.get("episode_id") or episode_id
    board = {row.get("id"): row for row in studio_seam.board_items(project, ep_id)}
    for clip in data.get("clips") or []:
        row = board.get(clip.get("item_id"))
        clip["seam"] = studio_seam.seam_state(project, row) if row else {"state": "none", "label": ""}
    data["seam_warnings"] = studio_seam.seam_warnings(project, ep_id)
    return data


def compose_export(project_id: str, fmt: str = "text",
                   episode_id: str | None = None) -> dict[str, Any]:
    """导出合成清单（按集）：与 compose_list 同一份数据（含接缝检查行）。"""
    data = compose_list(project_id, episode_id)
    if fmt == "json":
        return {"format": "json", "filename": "compose-list.json",
                "content": json.dumps(data, ensure_ascii=False, indent=1)}
    lines = [f"《{data['title']}》第{data.get('episode_no', 1)}集合成清单",
             f"总时长 {data['total_duration_s']}s · 缺失 {data['missing']} 段", ""]
    lines += [f"接缝检查：{w}" for w in data.get("seam_warnings") or []]
    for clip in data["clips"]:
        lines.append(
            f"镜{clip['no']}（{clip['duration_s']}s）{clip['action']}"
            + (f" 台词：{clip['dialogue']}" if clip["dialogue"] else "")
            + (f"\n  {clip['output_url']}" if clip["output_url"] else "\n  [缺失：还没生成]"))
    return {"format": "text", "filename": "compose-list.txt", "content": "\n".join(lines)}
