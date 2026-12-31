# -*- coding: utf-8 -*-
"""导演台段缝尾帧衔接：抽上段尾帧、段间依赖判定、衔接状态与 stale 标记。

locks.seam == "tail-frame" 时生效：分镜按段序生成，上一段完成后自动抽
尾帧落项目目录（assets/output/studio/<项目id>/，可经 /assets 访问），
下一段优先走模板原生 anchor（builtin/h3-anchor，refs.context=上段视频，
尾部帧钉进 latent）；模型不支持 anchor 时尾帧图占参考图首位并在提示词
标注续接。其它 seam（hard-cut 等）不加依赖、不抽帧。
"""
from __future__ import annotations

import hashlib
import os
import shutil
import time
from pathlib import Path
from typing import Any

from . import config, studio_store

ANCHOR_MODEL = "builtin/h3-anchor"
# 只有本地 H3 有原生 anchor。Seedance / 即梦 / 豆包不借用这套模板。


def seam_enabled(project: dict[str, Any]) -> bool:
    return str((project.get("locks") or {}).get("seam") or "") == "tail-frame"


def board_items(project: dict[str, Any],
                episode_id: str | None = None) -> list[dict[str, Any]]:
    """某集分镜条目（缺省当前集）；尾帧依赖只在同集内，不跨集。"""
    row = studio_store.stage_row(project, "board", episode_id)
    items = row.get("items") or []
    return sorted(items, key=lambda i: (int(i.get("no") or 0),
                                        str(i.get("id") or "")))


def episode_of_item(project: dict[str, Any],
                    item: dict[str, Any]) -> dict[str, Any] | None:
    """条目属于哪一集（按条目 id 在各集 board 里找）。"""
    studio_store.ensure_episodes(project)
    for ep in project.get("episodes") or []:
        items = ((ep.get("stages") or {}).get("board") or {}).get("items") or []
        if any(i.get("id") == item.get("id") for i in items):
            return ep
    return None


def prev_item(project: dict[str, Any],
              item: dict[str, Any],
              episode_id: str | None = None) -> dict[str, Any] | None:
    if episode_id:
        items = board_items(project, episode_id)
    else:
        ep = episode_of_item(project, item)
        items = board_items(project, str(ep["id"]) if ep else None)
    for idx, row in enumerate(items):
        if row.get("id") == item.get("id"):
            return items[idx - 1] if idx > 0 else None
    return None


def _now() -> int:
    return int(time.time() * 1000)


def _extract_png(source: Path) -> Path | None:
    """ffmpeg 抽尾帧（单测可注入假实现）；失败返回 None 不抛。"""
    from . import media_tools
    try:
        return media_tools.extract_frame(source, at="last")
    except Exception:
        return None


def tail_frame_dir(project_id: str) -> Path:
    return config.OUTPUT_DIR / "studio" / str(project_id)


def ensure_tail_frame(project: dict[str, Any],
                      item: dict[str, Any]) -> dict[str, Any] | None:
    """确保本段尾帧已抽并记录来源；产物非本机文件/抽帧失败返回 None。

    记录写回 item["tail_frame"]：{url, source_item_id, source_no,
    source_output_url, extracted_at}。同一产物重复调用直接复用。"""
    output_url = str(item.get("output_url") or "")
    if not output_url:
        return None
    cached = item.get("tail_frame") or {}
    if cached.get("source_output_url") == output_url and cached.get("url"):
        return cached
    from . import media
    source = media.resolve_local_media(output_url)
    if not source or not source.is_file():
        return None
    png = _extract_png(source)
    if not png or not Path(png).is_file():
        return None
    digest = hashlib.sha1(
        f"{output_url}|{source.stat().st_size}".encode()).hexdigest()[:10]
    name = f"tail-{item.get('id')}-{digest}.png"
    target_dir = tail_frame_dir(str(project.get("id") or ""))
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / name
    tmp = target.with_suffix(".tmp.png")
    shutil.copyfile(png, tmp)
    os.replace(tmp, target)
    try:
        Path(png).unlink(missing_ok=True)
    except OSError:
        pass
    record = {"url": f"/assets/output/studio/{project.get('id')}/{name}",
              "source_item_id": item.get("id"), "source_no": item.get("no"),
              "source_output_url": output_url, "extracted_at": _now()}
    item["tail_frame"] = record
    return record


def on_shot_done(project: dict[str, Any], item: dict[str, Any],
                 old_output_url: str) -> None:
    """一段生成完成：抽尾帧；若是重跑换了产物，下游已生成段标 stale。"""
    if not seam_enabled(project):
        return
    ensure_tail_frame(project, item)
    item["seam_stale"] = False
    if old_output_url and old_output_url != item.get("output_url"):
        ep = episode_of_item(project, item)
        items = board_items(project, str(ep["id"]) if ep else None)
        seen = False
        for row in items:
            if seen and row.get("output_url"):
                row["seam_stale"] = True
            if row.get("id") == item.get("id"):
                seen = True


def dependency(project: dict[str, Any], item: dict[str, Any],
               queue_jobs: list[dict[str, Any]]) -> tuple[str, str]:
    """本段现在能不能放行：(状态, 说明)。

    ready=可生成（首段/非尾帧模式/上段产物就绪）；wait=上段在队里生成中；
    blocked=上段没产物也不在队里（失败或未生成），说明里写清怎么办。"""
    if not seam_enabled(project):
        return "ready", ""
    prev = prev_item(project, item)
    if prev is None:
        return "ready", ""
    ep = episode_of_item(project, item)
    ep_id = str(ep["id"]) if ep else ""
    active = [j for j in queue_jobs if j.get("kind") == "shot"
              and j.get("item_id") == prev.get("id")
              and str(j.get("episode_id") or "") in ("", ep_id)
              and j.get("status") in ("waiting", "claiming", "running")]
    if active:
        return "wait", f"待镜{prev.get('no')}生成完抽尾帧后衔接"
    if prev.get("output_url"):
        return "ready", ""
    if prev.get("gen_status") == "failed" or prev.get("gen_error"):
        return "blocked", (f"上段镜{prev.get('no')}生成失败"
                           f"（{prev.get('gen_error') or '见队列'}），"
                           "尾帧衔接无法继续；先重跑上段，再重试本段")
    return "blocked", (f"上段镜{prev.get('no')}还没生成，尾帧衔接需要先"
                       "生成上段（或批量生成全部镜头按段序自动衔接）")


def seam_state(project: dict[str, Any],
               item: dict[str, Any]) -> dict[str, Any]:
    """分镜卡/合成检查用的衔接状态（纯计算，不写盘）。

    state: none=首段或非尾帧模式；mounted=已按当前上段产物衔接生成；
    ready=上段尾帧就绪、本段待生成时将挂载；waiting=待上段；
    stale=上段已重跑、本段产物过期需重跑。"""
    if not seam_enabled(project):
        return {"state": "none", "label": ""}
    prev = prev_item(project, item)
    if prev is None:
        return {"state": "none", "label": "首段"}
    used = item.get("seam_used") or {}
    prev_url = str(prev.get("output_url") or "")
    if item.get("output_url") and (item.get("seam_stale") or (
            used.get("source_output_url")
            and used.get("source_output_url") != prev_url)):
        return {"state": "stale", "label": "衔接已过期，需重跑",
                "from_no": prev.get("no")}
    if item.get("output_url") and used.get("source_output_url") == prev_url \
            and prev_url:
        mode = "anchor" if used.get("mode") == "anchor" else "尾帧参考"
        return {"state": "mounted", "label": f"尾帧已挂（{mode}）",
                "from_no": prev.get("no"),
                "tail_frame_url": used.get("tail_frame_url") or ""}
    if prev_url:
        tail = prev.get("tail_frame") or {}
        return {"state": "ready", "label": "尾帧就绪，生成时自动衔接",
                "from_no": prev.get("no"),
                "tail_frame_url": tail.get("url") or ""}
    return {"state": "waiting", "label": f"待上段镜{prev.get('no')}尾帧",
            "from_no": prev.get("no")}


def seam_warnings(project: dict[str, Any],
                  episode_id: str | None = None) -> list[str]:
    """合成前接缝检查：过期/未衔接的接缝逐条说清（按集，缺省当前集）。"""
    if not seam_enabled(project):
        return []
    out = []
    for item in board_items(project, episode_id):
        state = seam_state(project, item)
        if state["state"] == "stale":
            out.append(f"镜{item.get('no')}衔接已过期（上段已重跑），"
                       "合成前建议重跑本段")
        elif state["state"] == "waiting" and item.get("output_url"):
            out.append(f"镜{item.get('no')}未走尾帧衔接"
                       f"（上段镜{state.get('from_no')}无产物时生成），"
                       "接缝可能是跳切")
        elif state["state"] == "ready" and item.get("output_url"):
            out.append(f"镜{item.get('no')}产物未记录尾帧衔接来源，"
                       "接缝可能是跳切，重跑可自动衔接")
    return out


def apply_seam(project: dict[str, Any], item: dict[str, Any],
               payload: dict[str, Any], meta: dict[str, Any],
               force_ref: bool = False) -> dict[str, Any]:
    """把尾帧衔接挂进分镜 payload（就地改 payload/meta），返回衔接记录。

    原生 anchor：换 h3-anchor 模板 + refs.context=上段视频；
    否则尾帧图占 refs.images 首位（资产参考顺延、超上限截断尾部），
    提示词标注 <Picture 1> 为上段尾帧续接。无上段/非尾帧模式返回 {}。"""
    if not seam_enabled(project):
        return {}
    prev = prev_item(project, item)
    if prev is None or not prev.get("output_url"):
        return {}
    tail = ensure_tail_frame(project, prev)
    tail_url = str((tail or {}).get("url") or "")
    model = str((project.get("locks") or {}).get("model") or "h3")
    refs = payload.setdefault("refs", {})
    note = (f"段缝衔接：本段紧接上一段（镜{prev.get('no')}）尾帧继续，"
            "人物站位、动作、光影与上一段结尾画面无缝续接，不要跳切、"
            "不要换场景。")
    from . import studio_dialect
    if not force_ref and studio_dialect.supports_anchor(model):
        payload["model_id"] = ANCHOR_MODEL
        refs["context"] = str(prev["output_url"])
        mode = "anchor"
        if tail_url:
            note += "上一段尾帧画面即本段起始画面。"
    else:
        if not tail_url:
            raise ValueError(
                f"上段镜{prev.get('no')}尾帧抽取失败（产物不在本机或"
                "ffmpeg 不可用），无法用尾帧参考衔接；先确认上段产物"
                "在本机再重试")
        images = [u for u in refs.get("images") or [] if u != tail_url]
        cap = int(meta.get("ref_cap") or 5)
        refs["images"] = [tail_url] + images[:cap - 1]
        # 资产参考顺延一位：提示词里已写的 <Picture N> 声明整体 +1
        import re as _re
        payload["prompt"] = _re.sub(
            r"<Picture (\d+)>",
            lambda m: f"<Picture {int(m.group(1)) + 1}>",
            str(payload.get("prompt") or ""))
        mode = "tail-ref"
        note += ("<Picture 1> 是上一段的尾帧，本段第一帧从这张画面"
                 "继续；其余参考图只用于人物/场景一致性。")
    payload["prompt"] = note + "\n" + str(payload.get("prompt") or "")
    record = {"mode": mode, "from_item_id": prev.get("id"),
              "from_no": prev.get("no"),
              "source_output_url": str(prev["output_url"]),
              "tail_frame_url": tail_url, "used_at": _now()}
    meta["seam"] = record
    return record


def annotate(project: dict[str, Any]) -> dict[str, Any]:
    """给每集分镜条目挂计算态 seam_state 供 UI 显示（不落盘口径）。"""
    studio_store.ensure_episodes(project)
    for ep in project.get("episodes") or []:
        for row in board_items(project, str(ep["id"])):
            row["seam_state"] = seam_state(project, row)
    return project
