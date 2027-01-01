# -*- coding: utf-8 -*-
"""流水线的媒体生成与合成执行器（从 pipeline_runners 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

import time
from pathlib import Path

from . import config, gen_api, media_tools, pipeline_batch, pipeline_runs, tasks
from .pipeline_runs import PipelineError

GEN_POLL = 0.7
GEN_TIMEOUT = 45 * 60


def _nearest_text(run: dict, step: dict) -> str:
    """只取紧邻上游那一步的正文，不做 Markdown 包装。"""
    last = ""
    for prev in run.get("steps") or []:
        if str(prev.get("id")) == str(step.get("id")):
            break
        arts = prev.get("artifacts")
        if isinstance(arts, dict) and isinstance(arts.get("text"), str) and arts["text"].strip():
            last = arts["text"]
    return last


def _refs_upstream(run: dict, step: dict, only: str = "") -> dict[str, list[str]]:
    """把上游生成出来的图/视频收成参考素材，喂给多参考模型。"""
    out: dict[str, list[str]] = {}
    want = "" if only in ("", "upstream", "*") else only
    for prev in run.get("steps") or []:
        if str(prev.get("id")) == str(step.get("id")):
            break
        pid = str(prev.get("id") or "")
        if want and pid != want:
            continue
        arts = prev.get("artifacts")
        if not isinstance(arts, dict):
            continue
        for item in arts.get("items") or []:
            if not isinstance(item, dict):
                continue
            url = str(item.get("url") or "")
            if not url:
                continue
            bucket = {"image": "images", "video": "videos", "audio": "audios"}.get(
                str(item.get("kind") or ""), "")
            if bucket:
                out.setdefault(bucket, []).append(url)
    return out


def _extract_items(result: dict, kind: str, tag: str, slot: str,
                   ref_slots: list[str] | None) -> list[dict]:
    """从已完成任务的 result 中归一产出条目。"""
    raw_items = [it for it in (result.get("items") or []) if isinstance(it, dict) and it.get("url")]
    if not raw_items:
        for bkey, bkind in (("images", "image"), ("videos", "video"), ("audios", "audio")):
            for u in (result.get(bkey) or []):
                if isinstance(u, str) and u.strip():
                    raw_items.append({"url": u.strip(), "kind": bkind})
    items: list[dict] = []
    for it in raw_items:
        row: dict = {
            "url": str(it.get("url") or ""),
            "kind": str(it.get("kind") or kind),
            "name": str(it.get("name") or tag or ""),
            "label": str(it.get("label") or tag or ""),
        }
        if slot:
            row["slot"] = slot
        if ref_slots:
            row["ref_slots"] = list(ref_slots)
        items.append(row)
    return items


def _cancel_safe(tid: str) -> None:
    try:
        tasks.cancel(tid)
    except Exception:                       # noqa: BLE001
        pass


def _submit_and_wait(rid: str, sid: str, kind: str, model_id: str,
                     prompt: str, params: dict, refs: dict,
                     tag: str = "", slot: str = "",
                     ref_slots: list[str] | None = None) -> tuple[str, list[dict]]:
    """提交单条生成任务并轮询到完成，返回 `(task_id, items)`。"""
    ref_count = sum(len(v) for v in refs.values() if isinstance(v, list))
    payload = {"model_id": model_id, "prompt": prompt, "params": params, "type": "pipeline"}
    if ref_count:
        payload["refs"] = refs
    prefix = f"[{tag}] " if tag else ""
    pipeline_runs.emit(
        rid, "stage",
        f"{prefix}提交 {model_id}（提示词 {len(prompt)} 字"
        + (f"，参考素材 {ref_count} 件" if ref_count else "") + "）",
        sid, {"model": model_id, "prompt_chars": len(prompt), "refs": ref_count})
    try:
        task = gen_api.submit(payload)
    except Exception as exc:                # noqa: BLE001 - GenError 等一律转成这一步的失败
        pipeline_runs.emit(rid, "error", f"{prefix}提交失败：{exc}", sid)
        raise PipelineError(f"{prefix}提交失败：{exc}") from exc

    tid = str(task.get("task_id") or task.get("id") or "")
    if not tid:
        raise PipelineError(f"{prefix}提交后没拿到任务号，无法跟踪进度")
    pipeline_runs.emit(rid, "stage", f"{prefix}已进队列（任务 {tid[:8]}），等待执行端", sid,
                       {"task_id": tid})
    started = time.time()
    deadline = started + GEN_TIMEOUT
    last_line, last_emit = "", 0.0
    while time.time() < deadline:
        if pipeline_runs.cancelled(rid):
            _cancel_safe(tid)
            raise PipelineError("已取消")
        now = tasks.get(tid) or {}
        status = str(now.get("status") or "")
        progress = now.get("progress") if isinstance(now.get("progress"), dict) else {}
        if status == "succeeded":
            result = now.get("result") if isinstance(now.get("result"), dict) else {}
            items = _extract_items(result, kind, tag, slot, ref_slots)
            if not items:
                raise PipelineError(f"{prefix}任务跑完了但没有拿到产物（可能是工作流没有输出节点）")
            pipeline_runs.emit(rid, "stage", f"{prefix}出片 {len(items)} 个", sid,
                               {"items": len(items), "elapsed": round(time.time() - started, 1)})
            return tid, items
        if status in ("failed", "cancelled"):
            reason = str(now.get("error") or "执行失败")[:300]
            pipeline_runs.emit(rid, "error", f"{prefix}{reason}", sid)
            raise PipelineError(f"{prefix}{reason}")
        line = tasks.progress_text(now, progress) or "等待执行端"
        if line != last_line and time.time() - last_emit >= 1.0:
            last_emit, last_line = time.time(), line
            pipeline_runs.emit(rid, "stage", f"{prefix}{line}", sid,
                               {"status": status,
                                "percent": round(float(progress.get("percent") or 0) * 100)})
        time.sleep(GEN_POLL)
    _cancel_safe(tid)
    raise PipelineError(f"{prefix}生成超时（等待上限 {GEN_TIMEOUT // 60} 分钟）")


def _plan_gen_items(step: dict, run: dict, params: dict) -> list[dict]:
    """决定本步是跑单条，还是从上游 `tingyin-batch` 自动拆批。"""
    explicit = str(params.pop("prompt", "") or "").strip()
    if explicit:
        return [{"id": str(step.get("id") or "s1"), "name": "", "slot": "",
                 "prompt": explicit, "aspect": "", "ref_slots": [], "params": {}}]
    upstream_text = _nearest_text(run, step)
    batch = pipeline_batch.extract_batch_items(upstream_text)
    if batch:
        return batch
    if not upstream_text:
        raise PipelineError(f"「{step.get('name')}」没有提示词：上游没出正文，也没在参数里写 prompt")
    return [{"id": str(step.get("id") or "s1"), "name": "", "slot": "",
             "prompt": upstream_text, "aspect": "", "ref_slots": [], "params": {}}]


def run_generate(step: dict, run: dict) -> dict:
    """图像 / 视频类步骤：支持上游 `tingyin-batch` 一对多自动拆批 + 开跑前预检。"""
    rid, sid = str(run.get("id") or ""), str(step.get("id") or "")
    kind = str(step.get("kind") or "image")
    params = dict(step.get("params") or {})
    model_id = str(params.pop("model_id", "") or step.get("model") or "").strip()
    if not model_id:
        kind_cn = {"image": "图片", "video": "视频", "audio": "音频"}.get(kind, kind)
        raise PipelineError(
            f"「{step.get('name')}」没选生成模型：在流程编排里给它指定一个{kind_cn}模型")

    skip_pre = bool(params.pop("skip_preflight", False))
    step_shot_mode = str(params.pop("shot_mode", "") or "").strip().lower()
    base_refs = params.pop("refs", None)
    refs_from = str(params.pop("refs_from", "") or "")
    base_refs = base_refs if isinstance(base_refs, dict) else {}
    items = _plan_gen_items(step, run, params)
    want_upstream = bool(refs_from) or any(it.get("ref_slots") for it in items)
    buckets, by_slot = pipeline_batch.slot_map_upstream(run, step, refs_from) if want_upstream else ({}, {})
    per_refs = [pipeline_batch.select_item_refs(base_refs, buckets, by_slot, it) for it in items]

    pre = {"ok": True, "checked": len(items), "fails": [], "warns": []}
    if not skip_pre:
        pre_params = {**params, **({"shot_mode": step_shot_mode} if step_shot_mode else {})}
        pre = pipeline_batch.preflight(items, kind, pre_params, per_refs)
        if not pre["ok"]:
            summary = "；".join(pre["fails"][:4])
            pipeline_runs.emit(rid, "error", f"开跑前预检未通过（{len(pre['fails'])} 项）：{summary}", sid)
            raise PipelineError(f"开跑前预检未通过（已拦截，未提交任务）：{summary}")
        if pre["warns"]:
            pipeline_runs.emit(rid, "stage",
                               f"预检通过（{len(items)} 项，{len(pre['warns'])} 条提醒）", sid)

    all_items: list[dict] = []
    task_ids: list[str] = []
    total = len(items)
    for idx, (it, (item_refs, _)) in enumerate(zip(items, per_refs), 1):
        it_params = {**params, **(it.get("params") or {})}
        if it.get("aspect") and "aspect_ratio" not in it_params:
            it_params["aspect_ratio"] = it["aspect"]
        if it.get("duration") and "duration" not in it_params:
            it_params["duration"] = it["duration"]
        tag = f"{idx}/{total} {it['name']}" if total > 1 else str(it.get("name") or "")
        tid, got = _submit_and_wait(rid, sid, kind, model_id, it["prompt"],
                                    it_params, item_refs, tag=tag,
                                    slot=str(it.get("slot") or ""),
                                    ref_slots=it.get("ref_slots") or None)
        task_ids.append(tid)
        all_items.extend(got)

    return {
        "kind": kind, "task_id": task_ids[0] if task_ids else "",
        "task_ids": task_ids, "model_id": model_id,
        "prompt": items[0]["prompt"][:500], "items": all_items,
        "count": len(all_items), "urls": [it["url"] for it in all_items],
        "preflight": {"checked": pre["checked"], "warns": len(pre["warns"])},
    }


def _asset_path(url: str) -> Path | None:
    """把 `/assets/<input|output>/<rel>` 映射回安全本地路径，拒绝任何越界路径。"""
    text = str(url or "").strip().split("?", 1)[0]
    if not text.startswith("/assets/"):
        return None
    rel = text[len("/assets/"):].lstrip("/")
    if not rel or ".." in Path(rel).parts:
        return None
    base = config.ASSET_DIR.resolve()
    try:
        resolved = (config.ASSET_DIR / rel).resolve()
    except OSError:
        return None
    if not resolved.is_relative_to(base) or not resolved.is_file():
        return None
    return resolved


def run_compose(step: dict, run: dict) -> dict:
    """合成成片步骤：按上游视频产物顺序自动通过 ffmpeg 拼接成一条成片 MP4。"""
    rid, sid = str(run.get("id") or ""), str(step.get("id") or "")
    refs_from = str((step.get("params") or {}).get("refs_from") or "")
    buckets, _ = pipeline_batch.slot_map_upstream(run, step, refs_from)
    video_urls = buckets.get("videos") or []
    if not video_urls:
        raise PipelineError("「合成成片」上游没有可用视频产物：请先跑通前面的视频生成步骤")
    files: list[Path] = []
    missing: list[str] = []
    for url in video_urls:
        p = _asset_path(url)
        (files.append(p) if p else missing.append(url))
    if missing:
        raise PipelineError(f"以下上游视频文件不存在，无法合成：{', '.join(missing[:3])}")
    if len(files) > 1 and not media_tools.ffmpeg_exe():
        raise PipelineError("本机未检测到 ffmpeg，无法自动拼接多段视频")
    pipeline_runs.emit(rid, "stage", f"开始合成 {len(files)} 段视频…", sid, {"sources": len(files)})
    name = f"compose_{rid}_{int(time.time())}.mp4"
    if not media_tools.concat_videos(files, config.OUTPUT_DIR / name):
        pipeline_runs.emit(rid, "error", "ffmpeg 拼接失败，请检查各段视频文件是否完整", sid)
        raise PipelineError("视频拼接失败：ffmpeg 未产出成片文件")
    out_url = f"/assets/output/{name}"
    pipeline_runs.emit(rid, "stage", f"成片已合成（{len(files)} 段 → {name}）", sid, {"url": out_url})
    return {
        "kind": "video",
        "items": [{"url": out_url, "kind": "video", "name": "最终成片", "label": "最终成片"}],
        "count": 1, "urls": [out_url], "sources": len(files),
    }
