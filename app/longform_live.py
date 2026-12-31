# -*- coding: utf-8 -*-
"""长视频段的「生成过程预览」：把段任务号对应的采样进度/预览帧挂到段账目上。

长视频的每一段提交后都是一个普通生成任务（`seg["task_id"]`），ComfyUI 采样途中
推的预览帧与百分比都落在任务行上（`/api/gen/tasks/<id>` 那套）。画布展开分镜后，
子视频节点就是普通视频节点，要和单镜生成一样能看到「生成中 + 采样预览」；
这里只在 job 视图里给运行中的段补一份 `live`（不写回 job 文件）：

    seg.live = {"status": "running", "progress": {pct/percent/preview/phase_label/...}}

预览是装饰：任何异常都吞掉，不影响 job 轮询。
"""
from __future__ import annotations

from typing import Any

RUNNING = ("queued", "submitting", "running")
# 只透传前端生成预览层（canvas-gen-preview.js）认的字段，避免把整条任务行塞进 job 视图
_KEEP = ("percent", "pct", "step", "total", "overall", "eta_s", "avg_step_s",
         "phase", "phase_label", "preview", "elapsed", "state", "queue_position",
         "queue_total", "remote", "text", "remote_label")


def _trim_progress(raw: Any) -> dict:
    if not isinstance(raw, dict):
        return {}
    out = {}
    for key in _KEEP:
        if key in raw and raw[key] is not None:
            out[key] = raw[key]
    return out


def live_of_segment(seg: dict) -> dict | None:
    """运行中的段 → {status, progress}；没有任务号/不在跑/任务已终态返回 None。"""
    if not isinstance(seg, dict):
        return None
    task_id = str(seg.get("task_id") or "")
    if not task_id or str(seg.get("status") or "") not in ("running", "queued"):
        return None
    try:
        from . import routes_gen
        from . import tasks as gen_tasks

        task = gen_tasks.get(task_id)
        if not task:
            return None
        # 复用单任务接口的完整口径：远端进度、ComfyUI 队列/耗时、采样预览帧 URL
        payload = routes_gen._task_payload(task_id)  # noqa: SLF001 - 同包生成通道
        status = str(payload.get("status") or "")
        if status not in RUNNING:
            return None
        progress = _trim_progress(payload.get("progress"))
        return {"status": status, "progress": progress}
    except Exception:  # noqa: BLE001 - 预览是装饰，拿不到就当没有
        return None


def attach_live(segments: Any) -> Any:
    """job.segments 的对外视图：运行中的段复制一份并带上 live（原 job 数据不动）。"""
    if not isinstance(segments, list):
        return segments
    out = []
    for seg in segments:
        if not isinstance(seg, dict):
            out.append(seg)
            continue
        live = live_of_segment(seg)
        if live:
            copy = dict(seg)
            copy["live"] = live
            out.append(copy)
        else:
            out.append(seg)
    return out
