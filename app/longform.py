# -*- coding: utf-8 -*-
"""长视频编排：整曲音频 + 参考图 + 提示词 → 自动分段 → 逐段锚点衔接 → 合并成片。

背景（2026-12-06 用户拍板）：
  「节点搞成长视频生成这种，比如原音频 40 多秒的，给参考图，按参考图/音频/提示词
  自动分段再衔接生成，先适配唱歌类型」；三项决策：**服务端编排**（页面关了不断）、
  **新节点类型**（不动 minimax 单段语义）、**默认段长 12s**（数据层可调）。

一条 job 的生命周期（状态落盘 data/longform/<id>.json，进程重启后接口仍可查）：

    queued → analyzing → cutting → running(seg N/M 串行循环) → merging → done
                                              ↘ failed（停在失败段，可续跑）

链路上的既有能力（本期一个都不重写，只做编排）：
  * 分段规划   audio_segment.analyze       闭口检测 + DP 切点
  * 切盘      media_tools.trim_audio      按 start/end 切 WAV
  * 上传      comfy.upload_path           素材进 ComfyUI input 换 comfy 文件名
  * 段生成    gen_api.submit legacy 通道  段1 独立模板 / 段2+ 锚点模板；
              锚点补偿（anchor_overlap.compensate：132=落格值、9110=merged 音频）
              在提交链路里自动触发（2026-12-06 5s×2 手工链路已验证）
  * 合并      ffmpeg 整帧对齐 + concat 滤镜（routes_canvas_tools 同手法，防接缝顿感）

账目（12-06 验证的外推）：锚点段请求 total = 用户时长 + 窗(22帧/24fps)，向上落
17k+5 格；出片帧数 = total帧 − 22；尾部网格差额是静音垫 → 合并前每段裁到驱动音长，
最后音轨直铺原曲——唱歌的音轨必须连续，垫不裁段界就空拍。

通用化边界（AGENTS 硬约束）：编排不写死 WF-14/WF-16 模板名——段1/接续模板来自
DEFAULTS 数据层 + 覆盖项；锚点窗从模板 config 的 anchor_window 契约读；
refs 槽语义（drive_audio / context_video / ref_images）从 standard 契约的 slot 读。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import traceback
import urllib.parse
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Optional

from . import anchor_overlap, audio_segment, config, diag, longform_ai_qc, longform_locks, longform_plan, longform_post, longform_preflight, longform_profile, longform_quality, longform_scope, lora_inject, media, media_tools, procutil, studio_post
from . import longform_continuity, longform_script
from .longform_continuity import _continuity_prompt, context_trim, segment_uses_anchor, stage_context_file
from .h3_engine import timing
from .longform_errors import LongformError  # noqa: F401  转出兼容 longform.LongformError
from .longform_plan import manual_segments  # noqa: F401  纯函数在 plan，这里转出兼容

# --------------------------------------------------------------------------- #
# 数据层配置：默认配方从长视频配方清单（workflows/_spec/longform_recipes.json）
# 解析，代码里不写模板名——清单改了这里跟着变（AGENTS「清单只有一处」）。
# --------------------------------------------------------------------------- #

RECIPE_SPEC_PATH = "workflows/_spec/longform_recipes.json"

# 清单读不到时的保底（只保界面能报错，不是可用配方：没有模板名跑不了）
_FALLBACK_RECIPE: dict[str, Any] = {
    "first_workflow": "",
    "continuation_workflows": [],
    "target_seconds": 12.0,
    "audio_required": True,
    "audio_mode": "drive",
}
# 界面档（比例/像素）：模板契约 fields 里也有，这里只是 job 未声明时的兜底
_ASPECT_DEFAULT = "16:9 (Widescreen)"
_MEGAPIXELS_DEFAULT = 0.7

# 整曲模式（orchestration=whole，如 Continuum）：单条工作流内部自己分块接续，
# 编排不分段、不合并——整曲音频一次提交，产物音轨即驱动音连续版。
# chunk_seconds 从模板 config 契约读（锁定声明），chunks = ceil(音频实长 /
# chunk_seconds)，通过目录 request.params 里 duration 落点（声明名可变）下发。


def recipe(recipe_id: str = "") -> dict:
    """当前长视频配方：清单第一条（或按 id 指定）。"""
    path = config.ROOT / RECIPE_SPEC_PATH
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        diag.note("longform.recipe", exc, RECIPE_SPEC_PATH)
        return dict(_FALLBACK_RECIPE)
    recipes = doc.get("recipes") or []
    want = str(recipe_id or "").strip()
    for item in recipes:
        if not isinstance(item, dict):
            continue
        if want and item.get("id") != want:
            continue
        if item.get("first_workflow"):
            return item
    return dict(_FALLBACK_RECIPE)


def recipes() -> list[dict]:
    """清单里可用的长视频配方（新节点类型菜单/类型判定用，顺序 = 清单顺序）。"""
    path = config.ROOT / RECIPE_SPEC_PATH
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        diag.note("longform.recipes", exc, RECIPE_SPEC_PATH)
        return []
    out: list[dict] = []
    for item in doc.get("recipes") or []:
        if not isinstance(item, dict) or item.get("ship") is False:
            continue
        if not item.get("first_workflow"):
            continue
        out.append(item)
    return out


def audio_mode(recipe_spec: dict) -> str:
    """配方的音频角色：drive=驱动母带（口型链，切段/铺原曲）；condition=音色参考（多参）。"""
    raw = str(recipe_spec.get("audio_mode") or "").strip()
    if raw in ("drive", "condition"):
        return raw
    return "drive" if bool(recipe_spec.get("audio_required", True)) else "condition"


def job_audio_mode(job: dict) -> str:
    raw = str(job.get("audio_mode") or "").strip()
    if raw in ("drive", "condition"):
        return raw
    return audio_mode(recipe(str(job.get("recipe_id") or "")))


DEFAULTS: dict[str, Any] = {  # hardcode-ok: 运行默认常量（段长/比例/清晰度），非工具清单
    "target_seconds": 12.0,        # 默认目标段长（12-06 拍板；清单声明可覆盖）
    "aspect_ratio": _ASPECT_DEFAULT,
    "megapixels": _MEGAPIXELS_DEFAULT,
}

JOBS_DIR = config.DATA_DIR / "longform"

STATUS_LABEL = {  # hardcode-ok: 任务状态文案映射，非工具清单
    "queued": "排队中",
    "analyzing": "分析音频",
    "cutting": "切分驱动音",
    "running": "生成中",
    "merging": "合并成片",
    "staged": "待生成",
    "done": "完成",
    "paused": "已暂停",
    "failed": "失败",
    "cancelled": "已取消",
}
# 整曲模式的分块阶段复用 analyzing（读音频实长换算 chunks）与 running（单次生成），
# merging 跳过（产物音轨已连续）；阶段文案不区分模式，job.notes 里有明细。

_ACTIVE: dict[str, dict] = {}
_LOCK = threading.Lock()
_LAST_FF_ERR: dict = {"detail": ""}


def _norm_post(raw: Any) -> dict:
    """payload/job 的 post → 规范形；非法翻成长视频的人话错误（400）。"""
    try:
        return longform_post.normalize_post(raw)
    except longform_post.LongformPostError as exc:
        raise LongformError(str(exc)) from exc


def _job_post(job: dict) -> dict:
    """读 job.post（旧 job 无此字段 → 默认无后期）；坏数据明确报错不静默。"""
    return _norm_post(job.get("post"))


def _summary_post(job: dict) -> dict:
    """job_summary 的 post 视图：坏数据回默认形，不让列表接口整页炸。"""
    try:
        return _norm_post(job.get("post"))
    except LongformError:
        return longform_post.default_post()


def _seg_audio_ref(seg: dict) -> str:
    """段对白音频绑定地址：audio_ref/audioRef，字符串或 {url/file}。"""
    raw = seg.get("audio_ref") or seg.get("audioRef") or ""
    if isinstance(raw, dict):
        raw = raw.get("url") or raw.get("file") or ""
    return str(raw or "").strip()


def _apply_segment_post_fields(segments: list, overrides: Any) -> bool:
    """segment_overrides 里的 dialogue/audio_ref 落段（后期素材，不触发重烧）。

    longform_plan.normalize_overrides 只认 prompt/seed/images/anchor，
    对白文本与对白音频绑定是后期输入，改它们不该让已成片段回 pending，
    所以在 longform 层单独套用（按 segmentId 优先、index 兜底匹配）。
    """
    if not isinstance(overrides, list) or not segments:
        return False
    by_sid = {str(s.get("segmentId") or ""): s for s in segments
              if isinstance(s, dict) and s.get("segmentId")}
    by_index = {}
    for i, seg in enumerate(segments):
        if isinstance(seg, dict):
            try:
                by_index[int(seg.get("index") or i + 1)] = seg
            except (TypeError, ValueError):
                by_index[i + 1] = seg
    changed = False
    for item in overrides:
        if not isinstance(item, dict):
            continue
        if not any(k in item for k in ("dialogue", "audio_ref", "audioRef")):
            continue
        seg = by_sid.get(str(item.get("segmentId") or ""))
        if seg is None:
            try:
                seg = by_index.get(int(item.get("index") or 0))
            except (TypeError, ValueError):
                seg = None
        if seg is None:
            continue
        if "dialogue" in item:
            value = item.get("dialogue")
            value = value if isinstance(value, (str, list)) else \
                str(value or "")
            if seg.get("dialogue") != value:
                seg["dialogue"] = value
                changed = True
        if "audio_ref" in item or "audioRef" in item:
            value = _seg_audio_ref(item)
            if _seg_audio_ref(seg) != value:
                seg["audio_ref"] = value
                seg.pop("audioRef", None)
                changed = True
    return changed


class _PauseRequested(Exception):
    """段间检查点命中暂停：编排线程落 paused 退出，不是失败（段不标错）。"""


# --------------------------------------------------------------------------- #
# 纯函数（test_core 锁这里）
# --------------------------------------------------------------------------- #

def align_plan(segments: list[dict], fps: int = 24,
               pad_to_drive: bool = False) -> dict:
    """对齐合并的账目（纯函数）：每段裁多少、成片总长、音轨窗。

    输入 segments：已完成段（start/end 为原曲绝对秒；produced_seconds 出片实测；
    video_file 产物名）。规则：
      * 视频逐段裁到 min(出片, 驱动音长)——出片尾部是网格静音垫，裁掉段界才不空拍；
      * pad_to_drive（drive 对口型合并）：出片短于驱动音时尾帧冻结补齐到
        驱动音长（pad_seconds，_trim_video 用 tpad/apad 落地），后续段
        不再整体提前、口型不漂移；不补时按出片长对齐（condition 自带
        音轨的旧口径）；
      * 音轨窗 = [首段 start, 首段 start + 成片总长]（实际铺轨窗）；
        planned_audio_to 是段表末段 end，两者差即 drift_seconds。
    """
    fps = max(1, int(fps or 24))
    clips: list[dict] = []
    for seg in segments:
        drive = max(0.0, float(seg.get("end", 0)) - float(seg.get("start", 0)))
        produced = seg.get("produced_seconds")
        produced_f = float(produced) if produced else 0.0
        if pad_to_drive:
            trim_to = max(1, round(drive * fps)) / fps
            pad = max(0.0, trim_to - produced_f) if produced_f else 0.0
            # 不足 1 帧的差是整帧取整噪声，不冻结补帧
            pad = round(pad, 6) if pad > 1.0 / fps else 0.0
        else:
            trim_to = min(produced_f, drive) if produced_f else drive
            trim_to = max(1, round(trim_to * fps)) / fps     # 整帧对齐
            pad = 0.0
        clips.append({"index": int(seg.get("index", len(clips) + 1)),
                      "trim_to": round(trim_to, 6),
                      "drive_seconds": round(drive, 6),
                      "produced_seconds": round(produced_f, 6) or None,
                      "pad_seconds": pad,
                      "video_file": str(seg.get("video_file") or "")})
    video_seconds = round(sum(c["trim_to"] for c in clips), 6)
    audio_from = float(segments[0].get("start", 0)) if segments else 0.0
    planned_to = float(segments[-1].get("end", 0)) if segments else 0.0
    audio_to = round(audio_from + video_seconds, 6)
    return {"clips": clips, "video_seconds": video_seconds,
            "audio_from": round(audio_from, 3), "audio_to": round(audio_to, 3),
            "planned_audio_to": round(planned_to, 3),
            "drift_seconds": round(audio_to - planned_to, 6),
            "pad_seconds": round(sum(c["pad_seconds"] for c in clips), 6)}


def _parse_cut_points(raw) -> list[float]:
    """payload.cut_points → 升序去重的正数秒列表；不合法条目忽略。"""
    if not isinstance(raw, (list, tuple)):
        return []
    out: list[float] = []
    for item in raw:
        try:
            value = round(float(item), 3)
        except (TypeError, ValueError):
            continue
        if value > 0:
            out.append(value)
    return sorted(set(out))


def _summary_segments(segments, with_live=True):
    base = longform_locks.with_lock_flag(segments)
    try:
        from . import longform_live
        return base if not with_live else longform_live.attach_live(base)
    except Exception:  # noqa: BLE001 - 预览挂不上不影响账目
        return base


def _elapsed_of(seg: dict) -> Optional[float]:
    """段 gen_elapsed_s 合法值（非负数）；缺失/非法 → None（不伪造耗时）。"""
    value = seg.get("gen_elapsed_s") if isinstance(seg, dict) else None
    if isinstance(value, bool) or value in (None, ""):
        return None
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return value if value >= 0 else None


def segment_elapsed_samples(job: dict) -> list[float]:
    """已完成段的生成耗时样本（秒）：preflight 历史校准用。

    只取 succeeded 段——失败尝试的耗时（早失败很短/超时很长）会把均值带偏。
    """
    return [v for seg in job.get("segments") or []
            if isinstance(seg, dict) and str(seg.get("status")) == "succeeded"
            for v in [_elapsed_of(seg)] if v is not None and v > 0]


def _timing_summary(segments: Any) -> dict:
    """job.timing：已完成段耗时汇总（口径同 segment_elapsed_samples）。

    avg_segment_s 无样本时为 None（不拿 0 冒充均值）；失败段的
    gen_elapsed_s 只留在段自己账上，不进汇总。
    """
    per_segment: list[dict] = []
    for i, seg in enumerate(segments or []):
        if not isinstance(seg, dict) or str(seg.get("status")) != "succeeded":
            continue
        elapsed = _elapsed_of(seg)
        if elapsed is None:
            continue
        try:
            index = int(seg.get("index") or i + 1)
        except (TypeError, ValueError):
            index = i + 1
        per_segment.append({"index": index,
                            "elapsed_s": round(elapsed, 2)})
    total = round(sum(r["elapsed_s"] for r in per_segment), 2)
    done = len(per_segment)
    return {"total_elapsed_s": total, "segments_done": done,
            "avg_segment_s": round(total / done, 2) if done else None,
            "per_segment": per_segment}


def job_summary(job: dict, with_live: bool = True) -> dict:
    """给前端/外部脚本的 job 视图：只留语义字段。"""
    return {
        "id": job.get("id"),
        "status": job.get("status"),
        "status_label": STATUS_LABEL.get(str(job.get("status")), str(job.get("status"))),
        "pause_requested": bool(job.get("_pause")),
        "title": job.get("title"),
        "canvas_id": job.get("canvas_id"),
        "node_id": job.get("node_id"),
        "progress": job.get("progress"),
        "audio": job.get("audio"),
        "prompt": job.get("prompt") or "",
        "segment_prompts": job.get("segment_prompts") or [],
        "cut_points": job.get("cut_points") or [],
        "target_seconds": job.get("target_seconds"),
        "total_seconds": job.get("total_seconds"),
        "audio_mode": job.get("audio_mode") or job_audio_mode(job),
        "aspect_ratio": job.get("aspect_ratio"),
        "megapixels": job.get("megapixels"),
        "continuity_enabled": job.get("continuity_enabled", True) is not False,
        "ai_continuity": job.get("ai_continuity") is True,
        "loras": job.get("loras") or [],
        "recipe_id": job.get("recipe_id"),
        "workflows": job.get("workflows") or {},
        "segments": _summary_segments(job.get("segments"), with_live),
        "post": _summary_post(job),
        "run_scope": job.get("run_scope"),
        "upload_compression": (job.get("upload_compression") or [])[-20:],
        "preflight_confirmations": (job.get("preflight_confirmations") or [])[-20:],
        "quality_warnings": longform_quality.unconfirmed_warnings(
            job.get("segments") or []),
        "timing": _timing_summary(job.get("segments")),
        "edit_revision": longform_locks.revision_of(job),
        "run_attempt": int(job.get("run_attempt") or 0),
        "result": job.get("result"),
        "error": job.get("error"),
        "notes": (job.get("notes") or [])[-50:],
        "created_at": job.get("created_at"),
        "updated_at": job.get("updated_at"),
    }


def whole_chunks(audio_seconds: float, chunk_seconds: float, max_chunks: int = 16) -> int:
    """整曲模式的分块数（纯函数）：向上取整，至少 1 块，上限模板声明。

    44s 整曲 ÷ 5s/块 = 9 块（8.8 → 9，末块比前段短，引擎侧音频自然收尾）。
    上限来自 H3ContinuumSamplerV39 的 chunks 声明（max=16），超限裁到 16——
    超长歌曲走 9+ 块本身就该拆多次任务，这里不静默截断音频，交给时长账目提示。
    """
    seconds = max(0.0, float(audio_seconds or 0))
    per = max(0.1, float(chunk_seconds or 5.0))
    cap = max(1, int(max_chunks or 16))
    return max(1, min(cap, int(-(-seconds // per))))


def whole_plan(job: dict) -> dict:
    """整曲模式的提交账目（从模板契约与配方读，不写死值）。

    返回 {workflow, chunks, chunk_seconds, max_chunks}；契约没锁 chunk_seconds
    时按配方 target_seconds 兜底（两者语义一致：单块秒数）。
    """
    workflow = str(job["workflows"]["first"])
    cfg = _load_workflow_config(workflow)
    locked = {str(item.get("input")): item.get("value")
              for item in cfg.get("locked") or [] if isinstance(item, dict)}
    chunk_seconds = float(locked.get("chunk_seconds")
                          or job.get("target_seconds")
                          or DEFAULTS["target_seconds"])
    # 分块上限从模板 fields 的 duration 声明读（max），读不到按节点包硬上限 16
    max_chunks = 16
    for item in cfg.get("fields") or []:
        if (isinstance(item, dict) and str(item.get("input")) == "chunks"
                and isinstance(item.get("max"), int)):
            max_chunks = int(item["max"])
            break
    audio_seconds = float((job.get("audio") or {}).get("duration") or 0)
    return {"workflow": workflow,
            "chunks": whole_chunks(audio_seconds, chunk_seconds, max_chunks),
            "chunk_seconds": chunk_seconds,
            "max_chunks": max_chunks,
            "audio_seconds": audio_seconds}


# --------------------------------------------------------------------------- #
# 落盘（tmp + replace 原子写，canvas_store 同手法）
# --------------------------------------------------------------------------- #

def _job_path(job_id: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{32}", str(job_id or "")):
        raise LongformError("job id 不合法")
    return JOBS_DIR / f"{job_id}.json"


def _persist(job: dict) -> None:
    try:
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        job["updated_at"] = time.time()
        path = _job_path(str(job.get("id")))
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(job, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(path)
    except OSError as exc:
        diag.note("longform.persist", exc, str(job.get("id")))


def load_job(job_id: str) -> dict:
    """内存缓存优先，其次落盘。找不到/损坏抛 LongformError。"""
    with _LOCK:
        job = _ACTIVE.get(job_id)
    if job is not None:
        return job
    path = _job_path(job_id)
    if not path.is_file():
        raise LongformError(f"找不到长视频任务：{job_id}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise LongformError(f"长视频任务状态损坏：{exc}") from exc


# --------------------------------------------------------------------------- #
# 模板契约（不写死模板名：窗、槽语义全从 config 读）
# --------------------------------------------------------------------------- #

def _load_workflow_config(name: str) -> dict:
    """模板同名 `.config.json` 的内容；路径解析与 anchor_overlap._contract 同一份口径。"""
    from .workflows import path_of

    try:
        wf_path = path_of(name)
        cfg_path = wf_path.with_name(wf_path.stem + ".config.json")
    except Exception as exc:  # noqa: BLE001 - 模板不存在：编排没法继续，报人话
        raise LongformError(f"模板不存在：{name}") from exc
    if not cfg_path.is_file():
        raise LongformError(f"模板缺 config 契约：{name}")
    try:
        return json.loads(cfg_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise LongformError(f"模板 config 解不开：{name}（{exc}）") from exc


def _window_of(workflow: str) -> Optional[dict]:
    """锚点窗契约（WF-16 有、WF-14 没有）。anchor_overlap 同一份解析口径。"""
    return anchor_overlap.window_of(workflow)


def template_for_segment(first: str, continuations: list[str], index: int) -> dict:
    """第 index 段（1 起）用哪个模板 + 它的锚点窗。index=1 用独立模板，2+ 用接续清单。"""
    if index <= 1 or not continuations:
        return {"workflow": first, "cfg": _load_workflow_config(first),
                "window": _window_of(first)}
    name = continuations[min(index - 2, len(continuations) - 1)]
    return {"workflow": name, "cfg": _load_workflow_config(name), "window": _window_of(name)}


def estimate_produced_seconds(first: str, continuations: list[str],
                              index: int, user_seconds: float) -> float:
    """契约外推出片时长（ffprobe 不可用时的兜底账目）。

    锚点段：total = 落格(用户时长 + 窗)，出片 = total − 窗秒。12-06 手工验证：
    user 5s → total 158 帧（17×9+5）→ 出片 136 帧 = 5.6667s。
    网格公式与 anchor_overlap._grid_seconds 同方向（向上凑格）；这里不重复实现，
    没有网格声明的模板按 timing.frames_for（公式同源）算。
    """
    plan_t = template_for_segment(first, continuations, index)
    window = plan_t.get("window") or {}
    win_frames = int(window.get("frames") or 0)
    fps = float(window.get("fps") or timing.FPS)
    want = max(0.0, float(user_seconds)) + (win_frames / fps if win_frames else 0.0)
    quant = window.get("quantize")
    if win_frames and quant:
        total = anchor_overlap._grid_seconds(want, quant)      # noqa: SLF001 - 同仓契约复用
        frames = int(round(total * fps))
    else:
        frames = timing.frames_for(want)
    return round(max(0.1, (frames - win_frames) / fps), 3)


# --------------------------------------------------------------------------- #
# 素材解析
# --------------------------------------------------------------------------- #

def _ref_path(item: Any) -> Path:
    """素材条目（{url} 或裸 URL/文件名）→ 本地路径。media.resolve_ref 一份口径。"""
    url = str(item.get("url") if isinstance(item, dict) else item or "").strip()
    if not url:
        raise LongformError("素材引用为空")
    path = media.resolve_ref(url)
    if not path or not Path(path).is_file():
        raise LongformError(f"素材读不到：{url}")
    return Path(path)


def _upload_input(path: Path, name: str) -> str:
    """文件传进 ComfyUI input，返回 comfy 文件名。refs 必须传它（URL 会被拒）。"""
    from . import comfy
    return comfy.upload_path(name, path, media.content_type_for(path))


# 参考图上传前压缩口径：长边上限 1536、JPEG 质量 85；带透明通道的
# PNG 保留 PNG（透明不能进 JPEG）。音频/视频不走这里，原样上传。
REF_IMAGE_MAX_EDGE = 1536
REF_IMAGE_JPEG_QUALITY = 85
_REF_IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def _compressed_ref_name(name: str, transparent: bool) -> str:
    stem = Path(str(name or "ref")).stem or "ref"
    return f"{stem}_lf{REF_IMAGE_MAX_EDGE}{'.png' if transparent else '.jpg'}"


def _compress_ref_image(path: Path, name: str) -> tuple[Path, str, dict, Optional[Path]]:
    """参考图 → (待上传路径, comfy 名, 记录, 临时文件待清理)。

    缩放+重编码失败一律回退原图（记录里 compressed=False + error），
    压缩是优化不是新故障源；压完不比原图小且没缩放也回退原图。
    记录含压缩前后字节数与尺寸，调用方落 job.upload_compression。
    """
    original_bytes = path.stat().st_size if path.is_file() else 0
    record: dict[str, Any] = {"name": name, "uploaded_name": name,
                              "original_bytes": original_bytes,
                              "uploaded_bytes": original_bytes, "compressed": False}
    if path.suffix.lower() not in _REF_IMAGE_SUFFIXES:
        return path, name, record, None
    tmp: Optional[Path] = None
    try:
        from PIL import Image, ImageOps
        with Image.open(path) as opened:
            if getattr(opened, "is_animated", False):
                return path, name, record, None
            img = ImageOps.exif_transpose(opened)
            width, height = img.size
            record["original_size"] = [width, height]
            if img.mode in ("P", "PA") and "transparency" in img.info:
                img = img.convert("RGBA")   # 调色板透明先展开再判 alpha
            alpha = img.getchannel("A") if "A" in img.getbands() else None
            transparent = bool(alpha is not None
                               and alpha.getextrema()[0] < 255)
            long_edge = max(width, height)
            if long_edge > REF_IMAGE_MAX_EDGE:
                scale = REF_IMAGE_MAX_EDGE / long_edge
                img = img.resize((max(1, round(width * scale)),
                                  max(1, round(height * scale))), Image.LANCZOS)
            record["uploaded_size"] = list(img.size)
            out_name = _compressed_ref_name(name, transparent)
            suffix = Path(out_name).suffix
            fd, tmp_name = tempfile.mkstemp(prefix="lf_ref_", suffix=suffix)
            os.close(fd)
            tmp = Path(tmp_name)
            if transparent:
                img.convert("RGBA").save(tmp, "PNG", optimize=True)
            else:
                img.convert("RGB").save(tmp, "JPEG", optimize=True,
                                        quality=REF_IMAGE_JPEG_QUALITY)
        uploaded_bytes = tmp.stat().st_size
        resized = record["uploaded_size"] != record["original_size"]
        if not resized and uploaded_bytes >= original_bytes > 0:
            tmp.unlink(missing_ok=True)
            record["uploaded_size"] = record["original_size"]
            return path, name, record, None
        record.update({"uploaded_name": out_name,
                       "uploaded_bytes": uploaded_bytes,
                       "compressed": True,
                       "format": "png" if transparent else "jpeg"})
        return tmp, out_name, record, tmp
    except Exception as exc:            # noqa: BLE001 - 回退原图，不挡生成
        if tmp is not None:
            tmp.unlink(missing_ok=True)
        record["error"] = f"{type(exc).__name__}: {exc}"[:200]
        record["uploaded_size"] = record.get("original_size")
        return path, name, record, None


def _record_upload_compression(job: dict, record: dict) -> None:
    """压缩记录落 job（前后大小）+ 一条事件；同名同大小不重复记。"""
    if not record:
        return
    rows = job.setdefault("upload_compression", [])
    key = (record.get("name"), record.get("uploaded_name"),
           record.get("original_bytes"), record.get("uploaded_bytes"))
    if any((r.get("name"), r.get("uploaded_name"), r.get("original_bytes"),
            r.get("uploaded_bytes")) == key
           for r in rows if isinstance(r, dict)):
        return
    rows.append({**record, "ts": time.time()})
    job["upload_compression"] = rows[-100:]
    if record.get("compressed"):
        _event(job, f"参考图 {record['name']} 上传前压缩："
                    f"{record['original_bytes'] / 1024:.0f}KB → "
                    f"{record['uploaded_bytes'] / 1024:.0f}KB"
                    f"（{record.get('uploaded_name')}）")
    elif record.get("error"):
        _event(job, f"参考图 {record['name']} 压缩失败，已原图上传"
                    f"（{record['error']}）")
    else:
        _persist(job)


# 素材引用的另一种写法：`node:<画布节点id>` = 从当前素材库（画布资产节点）引用。
# 存的是节点身份，不是当时的图片快照：解析时取节点**当前**最终素材，资产换版/重生成后
# 引用自动跟上（否则旧 URL 与新素材对不上）。
_NODE_REF_PREFIX = "node:"


def _ref_label(item: Any) -> str:
    return str(item.get("url") if isinstance(item, dict) else item or "").strip()


def _node_ref_id(item: Any) -> str:
    """素材引用里的画布节点 id：`node:<id>`（或 {"node": "<id>"}）；普通 URL 返回空。"""
    if isinstance(item, dict) and item.get("node"):
        return str(item.get("node") or "").strip()
    raw = _ref_label(item)
    if raw.startswith(_NODE_REF_PREFIX):
        return raw[len(_NODE_REF_PREFIX):].strip()
    return ""


_NODE_KIND_FIELDS = {
    "image": ("imageUrl", "finalUrl"),
    "video": ("videoUrl", "finalUrl"),
    "audio": ("audioUrl", "finalUrl"),
}
_NODE_KIND_POOLS = {"image": "images", "video": "videos", "audio": "audios"}
_NODE_KIND_LABEL = {"image": "参考图", "video": "参考视频", "audio": "参考音频"}


def _norm_kind(kind: str) -> str:
    raw = str(kind or "").strip().lower()
    return {"images": "image", "videos": "video", "audios": "audio"}.get(
        raw, raw if raw in _NODE_KIND_FIELDS else "")


def _pool_entries(node: dict, pool: str) -> list[tuple[str, str]]:
    """版本池条目 → [(url, 条目自带 kind)]，保序去重。"""
    out: list[tuple[str, str]] = []
    for item in node.get(pool) or []:
        url = item if isinstance(item, str) else ""
        entry_kind = ""
        if isinstance(item, dict):
            url = str(item.get("url") or item.get("path")
                      or item.get("src") or "").strip()
            entry_kind = _norm_kind(str(item.get("kind") or ""))
        url = str(url or "").strip()
        if url and url not in [u for u, _ in out]:
            out.append((url, entry_kind))
    return out


def _kind_matches(url: str, entry_kind: str, kind: str) -> bool:
    if entry_kind:
        return entry_kind == kind
    suffix = longform_preflight.ref_suffix(url)
    if not suffix:
        return True            # 无后缀地址无法判型，不误杀
    bucket = _NODE_KIND_POOLS[kind]
    return suffix in longform_preflight.REF_SUFFIXES[bucket]


def _node_media_url(node: dict, kind: str = "") -> str:
    """画布节点当前最终素材地址，按 bucket kind 选字段并验后缀。

    kind=image/video/audio 时：专属字段（videoUrl/audioUrl/imageUrl）
    优先，其次 finalUrl（后缀须对型），再到对应版本池（videos/audios/
    images）与通用 images 池里找对型条目（公共素材的视频/音频常挂在
    images 版本池里带 kind 标记）。只有不对型的素材（如视频槽只剩
    封面图）明确报错，不把封面图冒充视频送进生成。
    kind 为空保持旧口径（finalUrl 命中版本池用它，否则最后一版）。"""
    kind = _norm_kind(kind)
    if not kind:
        urls = [u for u, _ in _pool_entries(node, "images")]
        if not urls:
            return str(node.get("finalUrl") or node.get("audioUrl")
                       or node.get("videoUrl") or "").strip()
        final = str(node.get("finalUrl") or "").strip()
        return final if final and final in urls else urls[-1]
    seen_any = ""
    for field in _NODE_KIND_FIELDS[kind]:
        url = str(node.get(field) or "").strip()
        if not url:
            continue
        seen_any = seen_any or url
        if _kind_matches(url, "", kind):
            return url
    pools = [_NODE_KIND_POOLS[kind]]
    if "images" not in pools:
        pools.append("images")
    final = str(node.get("finalUrl") or "").strip()
    for pool in pools:
        entries = _pool_entries(node, pool)
        seen_any = seen_any or (entries[-1][0] if entries else "")
        matched = [u for u, k in entries if _kind_matches(u, k, kind)]
        if matched:
            return final if final in matched else matched[-1]
    if seen_any:
        raise LongformError(
            f"画布节点的素材类型不对：需要{_NODE_KIND_LABEL[kind]}，"
            f"节点当前素材是 {seen_any}（重新选一个"
            f"{_NODE_KIND_LABEL[kind]}节点）")
    return ""


class _CanvasRefs:
    """一次准备期内的画布查询缓存：`node:<id>` 引用按**当前**画布节点的最终素材解析。"""

    def __init__(self, canvas_id: str):
        self.canvas_id = str(canvas_id or "").strip()
        self._nodes: Optional[dict] = None

    def _load(self) -> dict:
        if self._nodes is not None:
            return self._nodes
        self._nodes = {}
        if not self.canvas_id:
            return self._nodes
        from . import canvas_store
        try:
            canvas = canvas_store.load_canvas(self.canvas_id)
        except Exception:                   # noqa: BLE001 - 画布读不到按「节点已不在」报
            return self._nodes
        for node in canvas.get("nodes") or []:
            if isinstance(node, dict) and node.get("id"):
                self._nodes[str(node["id"])] = node
        return self._nodes

    def url(self, item: Any, kind: str = "") -> str:
        """素材引用 → 当前地址：`node:<id>` 按 kind 查画布节点当前最终素材
        （源删/类型不符明确报错）；普通 URL 原样返回但验后缀对型。"""
        kind = _norm_kind(kind)
        node_id = _node_ref_id(item)
        if not node_id:
            label = _ref_label(item)
            if kind and label and not _kind_matches(label, "", kind):
                raise LongformError(
                    f"素材类型不对：需要{_NODE_KIND_LABEL[kind]}，"
                    f"引用的是 {label}")
            return label
        if not self.canvas_id:
            raise LongformError(f"引用了画布节点 {node_id}，但任务没有绑定画布")
        node = self._load().get(node_id)
        if node is None:
            raise LongformError(f"画布节点已不在：{node_id}（请重新选素材）")
        url = _node_media_url(node, kind)
        if not url:
            raise LongformError(f"画布节点还没有可用素材：{node_id}")
        return url


def _job_ref_path(job: dict, item: Any, kind: str = "") -> Path:
    """job 绑定的素材引用 → 本地路径：node:<id> 先按画布源节点当前素材解析
    （驱动母带/整曲参考图与共享素材同口径，源节点换版自动跟随）。"""
    refs = _CanvasRefs(str((job or {}).get("canvas_id") or ""))
    return _ref_path({"url": refs.url(item, kind)})


def _comfy_input_name(url: str, path: Path) -> str:
    """素材地址在 ComfyUI input 里的规范文件名：/api/view 用 URL 里的真实名，否则磁盘文件名。"""
    raw = str(url or "")
    if raw.startswith("/api/view"):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(raw).query)
        name = os.path.basename(str((query.get("filename") or [""])[0]).replace("\\", "/"))
        if name:
            return name
    return path.name


def _input_present(name: str) -> bool:
    """该 comfy 文件名是否真在**当前在用**的 ComfyUI input 里（HEAD /view 探测）。

    ComfyUI 重启后 input 目录可能换了（桌面包默认走 Comfy-Shared/input，手动起
    main.py 走内置 input）：只记文件名不够，必须逐个问 ComfyUI 自己。
    """
    from . import comfy
    try:
        return bool(comfy.has_input(name))
    except Exception:                       # noqa: BLE001 - 探测异常按缺失处理（重传兜底）
        return False


def _inputs_present(names: list) -> bool:
    """这些 comfy 文件名是否都在**当前在用**的 ComfyUI input 里（逐个 HEAD 探测）。"""
    clean = [str(n or "").strip() for n in names if str(n or "").strip()]
    return all(_input_present(n) for n in clean)


def _ensure_input_ref(url: str, kind: str = "",
                      record: Optional[Callable[[dict], None]] = None) -> str:
    """素材地址 → ComfyUI input 文件名：已有就复用，没有按**素材自己的名字**补传。

    不再按 job/段复制 `lf_<job>_sNN_ref_K` 副本：同一张素材跨段跨任务共用同一个
    input 文件（/api/view 本来就是 input 里的文件，直接按它的 filename 引用；
    /assets 下的文件按磁盘名只传一次）。素材换了文件名跟着变，引用才对得上；
    ComfyUI 换了 input 目录时 _input_present 为假会自动补传。

    参考图（kind=image，或未声明时按图片后缀认）上传前先缩放压缩
    （长边 ≤1536、JPEG q85、透明 PNG 保留），comfy 名带 _lf1536 后缀；
    压缩版已在 input 里就直接复用、不重复压。音频/视频原样上传不动。
    record 回调收压缩前后大小记录（落 job.upload_compression）。
    """
    path = _ref_path({"url": url})
    name = _comfy_input_name(url, path)
    is_image = kind == "image" or (
        not kind and path.suffix.lower() in _REF_IMAGE_SUFFIXES)
    if not is_image:
        if _input_present(name):
            return name
        return _upload_input(path, name)
    for transparent in (False, True):
        candidate = _compressed_ref_name(name, transparent)
        if _input_present(candidate):
            return candidate
    upload_path, upload_name, info, tmp = _compress_ref_image(path, name)
    try:
        if record is not None and (info.get("compressed")
                                   or info.get("error")):
            record(info)
        if upload_name == name and _input_present(name):
            return name                 # 回退原图且原图已在 input：复用
        return _upload_input(upload_path, upload_name)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def _slot_limit(workflow: str, kind: str) -> int:
    """模板契约里某类参考槽位数（图/视频/音频）：standard 槽声明优先，其次 request.refs.max。"""
    prefix = {"image": "ref_image_", "video": "ref_video_", "audio": "ref_audio_"}[kind]
    bucket = {"image": "images", "video": "videos", "audio": "audios"}[kind]
    try:
        cfg = _load_workflow_config(workflow)
    except LongformError:
        cfg = {}
    count = 0
    for item in cfg.get("standard") or []:
        if not isinstance(item, dict):
            continue
        slot = item.get("slot")
        if isinstance(slot, dict):
            if slot.get("kind") == kind:
                count += 1
        elif str(item.get("var") or "").startswith(prefix):
            count += 1
    if count:
        return count
    try:
        from . import resource_spec
        row, _ = resource_spec.lookup_tool(workflow)
        spec = (((row or {}).get("request") or {}).get("refs") or {}).get(bucket) or {}
        mx = spec.get("max") if isinstance(spec, dict) else 0
        return int(mx or 0)
    except Exception:                       # noqa: BLE001 - 契约读不到按未声明（不截断）
        return 0


def ref_image_limit(workflow: str) -> int:
    """模板契约里图片参考槽位数（段级参考图覆盖不能超过模板真能吃的槽位）。"""
    return _slot_limit(workflow, "image")


def ref_video_limit(workflow: str) -> int:
    """模板契约里参考视频槽位数（多参生视频共享视频按它截断）。"""
    return _slot_limit(workflow, "video")


def ref_audio_limit(workflow: str) -> int:
    """模板契约里参考音频槽位数（多参生视频音色参考按它截断）。"""
    return _slot_limit(workflow, "audio")


def split_duration(total: float, target: float) -> list[dict]:
    """无音频（多参生视频）按总时长均分：每段 ≤ target，段数 = ceil(total / target)。"""
    total = float(total or 0)
    if total <= 0:
        raise LongformError("总时长必须大于 0s")
    per = max(0.5, float(target or 8))
    count = max(1, int(-(-(total / per) // 1)))   # ceil(total / per)
    while count < 64 and total / count > per + 1e-6:
        count += 1
    segs: list[dict] = []
    for i in range(count):
        start = round(i * total / count, 3)
        end = round(total, 3) if i == count - 1 else round((i + 1) * total / count, 3)
        segs.append({"index": i + 1, "start": start, "end": end,
                     "duration": round(end - start, 3), "status": "pending",
                     "seed": -1, "prompt": "", "images": None})
    return segs


def _prepare_segment_images(job: dict, on_event: Callable[[str], None]) -> None:
    """段级参考图 override（seg.images）→ ComfyUI input 文件名（按素材复用，不复制副本）。

    空/None = 跟随节点上游共享图（_stage_generate 用 job.image_files）；
    数组 = 该段专用参考图，条目可以是素材 URL 或 `node:<画布节点id>`（按当前节点的
    最终素材解析，资产换版后引用跟着走）。按契约图槽上限截断并明确提示，不静默丢。
    """
    refs = _CanvasRefs(str(job.get("canvas_id") or ""))
    first = str((job.get("workflows") or {}).get("first") or "")
    limit = ref_image_limit(first) if first else 0
    changed = False
    for seg in job.get("segments") or []:
        if str(seg.get("ref_mode") or "") == "none":
            if seg.get("image_files") != []:
                seg["image_files"] = []
                changed = True
            continue
        images = seg.get("images")
        if not isinstance(images, list) or not images:
            if str(seg.get("ref_mode") or "") == "inherit" and seg.get("image_files"):
                seg["image_files"] = []
                changed = True
            continue
        want = images[:limit] if limit > 0 else list(images)
        names: list[str] = []
        for item in want:
            try:
                names.append(_ensure_input_ref(
                    refs.url(item, "image"), kind="image",
                    record=lambda info: _record_upload_compression(job, info)))
            except LongformError as exc:
                raise LongformError(f"第 {seg.get('index')} 段参考图读不到：{_ref_label(item)}"
                                    f"（{exc}）") from exc
        if seg.get("image_files") == names:
            continue                    # 同名复用：素材没变就不改账（has_input 已在上面探过）
        seg["image_files"] = names
        changed = True
        if limit > 0 and len(images) > limit:
            on_event(f"第 {seg.get('index')} 段参考图 {len(images)} 张，"
                     f"超过模板 {limit} 个图槽，已用前 {limit} 张")
    if changed:
        _persist(job)


def _segment_seed(seg: dict) -> int:
    """段的种子：0 是合法种子，不能写成 `seed or -1` 把 0 吞成随机。"""
    raw = seg.get("seed")
    if raw is None or raw == "":
        return -1
    try:
        return int(raw)
    except (TypeError, ValueError):
        return -1


# --------------------------------------------------------------------------- #
# 提交与等待（复用 gen_api.submit legacy 通道）
# --------------------------------------------------------------------------- #

def _param_names(workflow: str) -> dict[str, str]:
    """模板 request.params 里的参数声明名（prompt/duration/seed 必填，画幅/像素可选）。"""
    from . import resource_spec

    row, _ = resource_spec.lookup_tool(workflow)
    params = (row or {}).get("request") or {}
    params = params.get("params") or {}
    out: dict[str, str] = {}
    wanted = {"prompt": ("prompt",),
              "aspect_ratio": ("aspect_ratio",),
              "megapixels": ("megapixels",),
              "duration": ("duration", "duration_seconds"),
              "seed": ("seed",)}
    for name in params:
        for semantic, aliases in wanted.items():
            if name in aliases and semantic not in out:
                out[semantic] = name
    missing = [k for k in ("prompt", "duration", "seed") if k not in out]
    if missing:
        raise LongformError(f"模板 {workflow} 缺参数声明：{'、'.join(missing)}")
    return out


def _submit_segment(job: dict, seg: dict, index: int, total: int,
                    audio_file: str, image_files: list[str], context_file: str,
                    on_event: Callable[[str], None]) -> None:
    """以 input 文件名组装契约槽，锚点补偿由提交链路完成。"""
    from . import gen_api, resource_spec

    # 锚点接续要 ffmpeg 拼重叠音频；缺了先等自动安装（后台任务线程，不卡界面）
    if not procutil.ffmpeg_exe():
        from . import ffmpeg_setup
        st = ffmpeg_setup.ensure_wait(timeout=180.0)
        if not procutil.ffmpeg_exe():
            raise LongformError(
                f"第 {index} 段需要 ffmpeg（锚点接续拼重叠音频），自动安装未完成："
                f"{st.get('error') or st.get('phase') or '未知原因'}；"
                f"可设置 SIMPLE_FFMPEG_URL 指定下载源，或把 ffmpeg/ffprobe 放进 {st.get('bin_dir')}")

    plan_t = template_for_segment(job["workflows"]["first"],
                                  job["workflows"]["continuations"],
                                  index if context_file else 1)
    workflow = str(plan_t["workflow"])
    # 参数键 = 目录 request.params 的声明名（不同模板可能不同，不写死）：
    # 时长找「落点带 value 且变量语义是秒」的那项；提示词/比例/像素/种子按名匹配。
    decl = _param_names(workflow)
    # 空 prompt 的兜底从配方声明读（按 job 的 recipe_id），配方没声明再落通用句
    recipe_spec = recipe(str(job.get("recipe_id") or ""))
    fallback_prompt = str(recipe_spec.get("default_prompt") or "").strip() \
        or "保持人物自然演唱，画面稳定连贯"
    prompt = longform_continuity.segment_prompt(job, seg, index, fallback_prompt)
    seg.pop("continuity", None)
    if context_file and index > 1:
        prompt = longform_continuity.prepare(
            job, seg, index, prompt, job_audio_mode(job), _segment_local_video, on_event)
        _check_cancel(job)
    values: dict[str, Any] = {
        decl["prompt"]: prompt,
        decl["duration"]: round(float(seg.get("duration")
                                      or DEFAULTS["target_seconds"]), 3),
        decl["seed"]: _segment_seed(seg),
    }
    if "aspect_ratio" in decl:
        values[decl["aspect_ratio"]] = str(job.get("aspect_ratio") or DEFAULTS["aspect_ratio"])
    if "megapixels" in decl:
        values[decl["megapixels"]] = float(job.get("megapixels") or DEFAULTS["megapixels"])
    # 多参（condition）：共享参考视频/音色参考音频随每段送；口型链（drive）只有本段
    # 驱动音（audio_file）与接续源（context_file）。接续源排第一位：WF-15/16 的
    # _promote_context 会把 videos 桶第 1 条提升成 900.file，其余才进 ref_video 槽。
    videos = ([context_file] if context_file else []) + list(job.get("video_files") or [])
    audios = ([audio_file] if audio_file else []) + list(job.get("audio_files") or [])
    refs: dict[str, list[str]] = {"images": list(image_files),
                                  "videos": videos,
                                  "audios": audios}
    # 与画布 compose 同一份装配：refs 按契约槽填进图，产出 legacy body
    try:
        out = resource_spec.build_request("video", workflow, values, {}, refs,
                                          ref_convert=False)
    except resource_spec.ResourceSpecError as exc:
        raise LongformError(f"第 {index} 段组装失败：{exc}") from exc
    body = out.get("body") or {}
    if out.get("missing"):
        raise LongformError(f"第 {index} 段缺参数：{out['missing']}")
    payload = {
        **body,
        "channel_id": str(job.get("channel_id") or ""),
    }
    if job.get("loras"):
        # 额外 LoRA：整条长视频共用（段 1 / 段 2+ 锚点模板 / 整曲模板都走同一条注入）
        payload["loras"] = list(job.get("loras") or [])
    on_event(f"提交第 {index}/{total} 段（{workflow.rsplit('/', 1)[-1]}，"
             f"{values[decl['duration']]:.2f}s）")
    old_tid = str(seg.get("task_id") or "")
    reply = gen_api.submit(payload)
    task_id = str(reply.get("task_id") or "")
    if not task_id:
        raise LongformError(f"第 {index} 段提交失败：没有 task_id")
    if old_tid and old_tid != task_id:
        _cancel_orphan_task(old_tid)        # 同段旧任务若还在跑/排队，别让它继续占队列
    seg["task_id"] = task_id
    seg["status"] = "running"
    seg["workflow"] = workflow


def _resumable_segment(seg: dict) -> bool:
    """重启恢复：段上挂的旧任务还在排队/采样，就接着等它，不重新提交。

    为什么（2026-12-25 实测）：服务重启后 `_recover_jobs` 拉起编排，旧代码只认
    succeeded——仍在 ComfyUI 队列/采样的旧任务被丢下不管，同一段又提交一条新任务
    排在旧任务后面。重启几次队列里就堆几条同段任务，前端只认最新那条（排队中、
    没帧），旧任务在跑却没人认领，界面一直没采样预览。旧任务还活着与否交给
    `tasks.get()` 的重启自愈判定（队列/历史都查不到会被收回 failed），这里只按状态分流。
    """
    from . import tasks as gen_tasks

    task_id = str(seg.get("task_id") or "")
    if not task_id:
        return False
    try:
        task = gen_tasks.get(task_id)
    except Exception:                       # noqa: BLE001 - 任务表读不到就当不能复用
        return False
    if not task:
        return False
    return str(task.get("status") or "") in ("queued", "submitting", "running")


def _cancel_orphan_task(task_id: str) -> None:
    """重提新任务前把同一段的旧任务停掉：旧任务还占着 ComfyUI 队列时新任务永远排不到。"""
    from . import tasks as gen_tasks

    try:
        task = gen_tasks.get(task_id)
        if task and str(task.get("status") or "") in ("queued", "submitting", "running"):
            gen_tasks.cancel(task_id)
    except Exception:                       # noqa: BLE001 - 停旧任务失败不该挡住新提交
        pass


def _wait_segment(job: dict, seg: dict, index: int,
                  on_event: Callable[[str], None]) -> None:
    from . import tasks as gen_tasks

    task_id = str(seg.get("task_id") or "")
    # 整曲模式一块最长 30 分钟（chunks 块一次算完）；分段模式单段硬顶 30 分钟
    # （12s 段实测 5~8 分钟）。统一 120 分钟：分段单段远用不到，整曲 16 块
    # （80s）慢机也吃得下。
    deadline = time.time() + 120 * 60
    last_events = -1
    while time.time() < deadline:
        if job.get("_cancel"):
            raise LongformError("已取消")
        task = gen_tasks.get(task_id)
        if task is None:
            raise LongformError(f"第 {index} 段任务丢失：{task_id}")
        status = str(task.get("status") or "")
        events = task.get("events") or []
        if len(events) != last_events:
            last_events = len(events)
            tail = str((events[-1] or {}).get("note") or "") if events else ""
            if tail:
                on_event(f"段{index}: {tail}")
        if status == "succeeded":
            result = task.get("result") or {}
            files = (result.get("videos") or result.get("files")
                     or result.get("outputs") or [])
            if isinstance(files, dict):
                files = files.get("videos") or files.get("files") or []
            if not files:
                raise LongformError(f"第 {index} 段出片成功但没有产物文件")
            first = files[0]
            name = str(first.get("filename") if isinstance(first, dict) else first or "")
            seg["video_file"] = name
            seg["status"] = "succeeded"
            return
        if status in ("failed", "error", "cancelled"):
            raise LongformError(f"第 {index} 段生成失败：{task.get('error') or '无详情'}")
        time.sleep(4)
    raise LongformError(f"第 {index} 段超时（120 分钟）")


# --------------------------------------------------------------------------- #
# ffmpeg 合并（对齐模式）
# --------------------------------------------------------------------------- #

def _ffmpeg() -> str:
    """ffmpeg 路径（统一走 procutil）；缺了就等后台自动安装，装完直接用。

    2026-12-22：以前 `shutil.which("ffmpeg")` 只认 PATH，服务进程的 PATH 被裁剪
    （或 ffmpeg 装在 WinGet 这类不在 PATH 的目录）时直接报「找不到 ffmpeg」。
    现在 procutil 按 环境变量 → 集成目录 → 自动安装目录 → 常见安装位 → PATH 查；
    真没有就连锁触发自动下载并等完成（任务在后台线程里，等一会不卡界面）。
    """
    ff = procutil.ffmpeg_exe()
    if ff:
        return ff
    from . import ffmpeg_setup
    st = ffmpeg_setup.ensure_wait(timeout=180.0)
    ff = procutil.ffmpeg_exe() or st.get("ffmpeg")
    if ff:
        return str(ff)
    reason = st.get("error") or ("正在安装" if st.get("installing") else st.get("phase") or "未安装")
    raise LongformError(
        f"找不到 ffmpeg（合并成片需要）；自动安装未完成：{reason}。"
        f"可设置 SIMPLE_FFMPEG_URL 指定下载源，或把 ffmpeg/ffprobe 放进 {st.get('bin_dir')}")


def _run_ff(cmd: list[str], timeout: int) -> subprocess.CompletedProcess:
    return procutil.run_hidden(cmd, timeout=timeout)


def _ffprobe_seconds(path: Path) -> float:
    probe = procutil.ffprobe_exe()
    if probe:
        try:
            proc = _run_ff([probe, "-v", "error", "-show_entries", "format=duration",
                            "-of", "default=nw=1:nk=1", str(path)], 60)
            if proc.returncode == 0:
                return float((proc.stdout or b"").decode("utf-8", "ignore").strip())
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    # ffprobe 缺席/失败：退回 `ffmpeg -i` 的 Duration 文本，不因为缺 ffprobe 把时长记成 0
    ff = procutil.ffmpeg_exe()
    if not ff:
        return 0.0
    try:
        proc = _run_ff([ff, "-hide_banner", "-i", str(path)], 30)
    except (OSError, subprocess.SubprocessError):
        return 0.0
    text = (proc.stderr or b"").decode("utf-8", "ignore")
    hit = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    if not hit:
        return 0.0
    hours, minutes, secs = hit.groups()
    return int(hours) * 3600 + int(minutes) * 60 + float(secs)


def _trim_video(ff: str, src: Path, dst: Path, trim_to: float,
                pad_seconds: float = 0.0) -> bool:
    """视频+音轨同步裁到 trim_to（整帧收口；无音轨源自动补等长静音轨，避免裁剪/拼接失败）。"""
    pad = max(0.0, float(pad_seconds or 0.0))
    vf = f"trim=duration={trim_to:.6f},setpts=PTS-STARTPTS"
    af = f"atrim=0:{trim_to:.6f},asetpts=N/SR/TB"
    if pad > 0:
        vf += f",tpad=stop_mode=clone:stop_duration={pad:.6f}"
        af += f",apad=whole_dur={trim_to:.6f},atrim=0:{trim_to:.6f}"
    no_audio = src.is_file() and not media_tools.has_audio(src)
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(src)]
    if no_audio:
        cmd += ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
                "-map", "0:v:0", "-map", "1:a:0"]
    cmd += ["-vf", vf, "-af", af, "-t", f"{trim_to:.6f}",
            "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2", str(dst)]
    proc = _run_ff(cmd, 300)
    ok = proc.returncode == 0 and dst.is_file() and dst.stat().st_size > 1024
    if not ok:
        err = (proc.stderr or b"").decode("utf-8", "ignore").strip()[-240:]
        _LAST_FF_ERR["detail"] = (f"ffmpeg={ff} rc={proc.returncode} "
                                  f"src={src} dst={dst} err={err} "
                                  f"cwd={os.getcwd()} path={os.environ.get('PATH', '')[:160]}")
        diag.note("longform.trim", detail=_LAST_FF_ERR["detail"])
    return ok


def _concat_videos(ff: str, clips: list[Path], dst: Path) -> bool:
    """concat 滤镜硬接：一进一出连续时间轴，接缝不顿（routes_canvas_tools._concat 同手法）。"""
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y"]
    for p in clips:
        cmd += ["-i", str(p)]
    n = len(clips)
    chain = "".join(f"[{i}:v][{i}:a]" for i in range(n)) + f"concat=n={n}:v=1:a=1[v][a]"
    proc = _run_ff(
        cmd + ["-filter_complex", chain, "-map", "[v]", "-map", "[a]",
               "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p",
               "-g", "48", "-keyint_min", "48",
               "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2",
               "-movflags", "+faststart", str(dst)], 600)
    return proc.returncode == 0 and dst.is_file() and dst.stat().st_size > 1024


def _swap_audio(ff: str, video: Path, song: Path, offset: float, dst: Path,
                total: float) -> bool:
    """画面保留、音轨换原曲[offset : offset+总长]。唱歌音轨必须连续。"""
    proc = _run_ff(
        [ff, "-hide_banner", "-loglevel", "error", "-y",
         "-i", str(video), "-ss", f"{max(0.0, offset):.3f}", "-i", str(song),
         "-map", "0:v:0", "-map", "1:a:0",
         "-t", f"{max(0.1, total):.6f}",
         "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2",
         "-movflags", "+faststart",
         str(dst)], 600)
    return proc.returncode == 0 and dst.is_file() and dst.stat().st_size > 1024


# --------------------------------------------------------------------------- #
# 编排线程体
# --------------------------------------------------------------------------- #

def _event(job: dict, note: str) -> None:
    job.setdefault("notes", []).append({"ts": time.time(), "note": note})
    job["notes"] = job["notes"][-200:]
    _persist(job)


@contextmanager
def _job_upload_scope(job: dict):
    """素材上传按 job 渠道分发到候选执行端。

    以前 _upload_input/_input_present 不带渠道，走插件默认地址（常是
    127.0.0.1:8188）：渠道配着远程 GPU 时，段提交还没开始就先在上传
    参考图时连本机失败。gen_api 组请求时已有 upload_multi_scope，
    长视频编排自己上传的素材（参考图/驱动音/接续源）也要同一口径。
    """
    from . import app_exec, comfy
    targets = app_exec.upload_targets_for_channel(str(job.get("channel_id") or ""))
    with comfy.upload_multi_scope(targets):
        yield


def _run_job(job_id: str) -> None:
    job = load_job(job_id)
    with _job_upload_scope(job):
        _run_job_inner(job_id, job)


def _run_job_inner(job_id: str, job: dict) -> None:
    try:
        if job.pop("_merge_only", False):
            # 只合并成片：不调采样器（仅合并入口 /run 之外的专用路径）
            blocked = _quality_merge_blocked(job)
            if blocked:
                # 质量警告未确认：停在 staged 等 confirm_quality，不算失败
                job["status"] = "staged"
                job["error"] = ""
                job.pop("_pause", None)
                job["progress"]["stage"] = STATUS_LABEL["staged"]
                _event(job, "合并被质量门拦截（含锚点过期）：" + "；".join(
                    f"第 {w['index']} 段 {w['type']}" for w in blocked)
                    + "（确认无误后带 confirm_quality=true 再合并）")
                longform_plan.refresh_stale(job)
                _persist(job)
                _deactivate(job_id)
                return
            _stage_merge(job)
            job["status"] = "done"
            job["error"] = ""
            job.pop("_pause", None)
            job["progress"]["stage"] = STATUS_LABEL["done"]
            longform_plan.refresh_stale(job)
            _persist(job)
            _deactivate(job_id)
            return
        if str(job.get("orchestration") or "") == "whole":
            # 整曲模式（配方 orchestration=whole，如 Continuum）：
            # 不分段不切盘不合并——读音频实长 → 一次整曲提交 → 产物直接转存
            _check_pause(job)          # 整曲只有提交前一个检查点（段内不强杀）
            _stage_whole_submit(job)
            _check_cancel(job)
            _stage_whole_collect(job)
            job["status"] = "done"
        else:
            _stage_analyze_cut(job)
            _check_cancel(job)
            _check_pause(job)
            _stage_generate(job)
            _check_cancel(job)
            _check_pause(job)          # 末段跑完才点暂停：停在合并前，续跑只合并
            scope = job.get("run_scope") if isinstance(job.get("run_scope"), dict) else None
            all_done = bool(job.get("segments")) and all(
                str(s.get("status")) == "succeeded" and s.get("video_file")
                for s in job["segments"])
            allow_merge = scope is None or bool(scope.get("merge_when_ready"))
            quality_blocked = _quality_merge_blocked(job) \
                if all_done and allow_merge else []
            if all_done and allow_merge and not quality_blocked:
                _stage_merge(job)
                job["status"] = "done"
            else:
                # 部分执行 / 范围未允许合并 / 质量警告未确认：回 staged，
                # 保留本次产物与上一次整片结果
                job["status"] = "staged"
                job["progress"]["stage"] = STATUS_LABEL["staged"]
                if quality_blocked:
                    _event(job, "全部成片但合并被质量门拦截（含锚点过期）：" + "；".join(
                        f"第 {w['index']} 段 {w['type']}"
                        for w in quality_blocked)
                        + "（确认无误后带 confirm_quality=true 点「只合并成片」）")
                elif all_done:
                    _event(job, "所选范围已全部成片；整片未自动合并（点「只合并成片」）")
                else:
                    _event(job, "本次范围已完成；仍有未成片分段，整片保持上一版")
        job["error"] = ""
        job.pop("_pause", None)        # 已跑完：迟到的暂停请求不再生效
        if job.get("status") == "done":
            job["progress"]["stage"] = STATUS_LABEL["done"]
        longform_plan.refresh_stale(job)
        _persist(job)
        _deactivate(job_id)
    except _PauseRequested:
        job.pop("_pause", None)        # 暂停已生效，标志消费掉（续跑靠 status）
        job["status"] = "paused"
        job["error"] = ""
        job["progress"]["stage"] = STATUS_LABEL["paused"]
        _event(job, "已暂停：当前段已跑完，点「继续」从下一段接着生成")
        longform_plan.refresh_stale(job)
        _persist(job)
        _deactivate(job_id)
    except LongformError as exc:
        job.pop("_pause", None)
        job["status"] = "cancelled" if job.get("_cancel") else "failed"
        job["error"] = str(exc)
        _mark_segment_error(job, str(exc), "cancelled" if job.get("_cancel") else "failed")
        job["progress"]["stage"] = STATUS_LABEL[job["status"]]
        _persist(job)
        _deactivate(job_id)
    except Exception as exc:  # noqa: BLE001 - 线程顶：任何意外都落盘成 failed
        job.pop("_pause", None)
        diag.note("longform.run", exc, job_id)
        job["status"] = "failed"
        job["error"] = f"{type(exc).__name__}: {exc}"
        job["trace"] = traceback.format_exc()[-2000:]
        _mark_segment_error(job, job["error"])
        job["progress"]["stage"] = STATUS_LABEL["failed"]
        _persist(job)
        _deactivate(job_id)


def _mark_segment_error(job: dict, message: str, status: str = "failed") -> None:
    """把正在跑/排队的那一段标 failed/cancelled + 记原因（前端段检查器可显示原因）。"""
    try:
        idx = int((job.get("progress") or {}).get("segment") or 0)
    except (TypeError, ValueError):
        idx = 0
    for seg in job.get("segments") or []:
        if int(seg.get("index") or 0) != idx:
            continue
        if str(seg.get("status")) in ("pending", "running"):
            seg["status"] = status
            seg["error"] = message[:500]
        break
    longform_plan.refresh_stale(job)


def _check_cancel(job: dict) -> None:
    if job.get("_cancel"):
        raise LongformError("已取消")


def _check_pause(job: dict) -> None:
    """段间检查点：暂停只在段与段之间生效，段内生成不强杀（已烧的算力不浪费）。

    取消优先：两个标志都在时按取消走（_check_cancel 在各检查点先调）。
    """
    if job.get("_pause") and not job.get("_cancel"):
        raise _PauseRequested()


def _deactivate(job_id: str) -> None:
    with _LOCK:
        _ACTIVE.pop(job_id, None)


def _audio_seconds(song_path: Path, job: dict) -> float:
    """音频实长：优先用 job 里已记的（首跑分析写入），没有才探测/解码。"""
    dur = float((job.get("audio") or {}).get("duration") or 0)
    if dur > 0:
        return round(dur, 3)
    dur = _ffprobe_seconds(song_path)
    if dur <= 0:
        decoded = audio_segment.decode_pcm(song_path)
        if decoded:
            samples, sr = decoded
            dur = len(samples) / float(sr)
    return round(dur, 3)


def _cut_segments(job: dict, song_path: Path) -> None:
    """按段边界切驱动音并传 ComfyUI input：已切的段（续跑/保留段）跳过。"""
    job["status"] = "cutting"
    job["progress"]["stage"] = STATUS_LABEL["cutting"]
    for seg in job.get("segments") or []:
        if seg.get("audio_file"):
            local = str(seg.get("local_wav") or "")
            if local and Path(local).is_file():
                if _inputs_present([str(seg["audio_file"])]):
                    continue
                seg["audio_file"] = _upload_input(Path(local), Path(local).name)
                _event(job, f"第 {seg['index']} 段驱动音重传（ComfyUI input 里已不在）：{seg['audio_file']}")
                continue
            seg.pop("audio_file", None)      # 本机 wav 也没了：重切
        trimmed = media_tools.trim_audio(song_path, seg["start"], seg["end"])
        if not trimmed:
            raise LongformError(
                f"第 {seg['index']} 段切不出来（{seg['start']:.2f}-{seg['end']:.2f}s）")
        stem = re.sub(r"[^a-zA-Z0-9_\-]+", "_", song_path.stem)[:20] or "audio"
        name = f"lf_{job['id'][:8]}_{stem}_p{seg['index']:02d}_{uuid.uuid4().hex[:8]}.wav"
        dest = media.media_path_for_save(name, "input")
        shutil.move(str(trimmed), str(dest))
        seg["audio_file"] = _upload_input(dest, name)
        seg["local_wav"] = str(dest)
        _event(job, f"第 {seg['index']} 段驱动音就绪：{name}")


def _ensure_shared_media(job: dict) -> None:
    """节点共享素材（job.images/videos/audios）→ ComfyUI input 文件名：按素材复用，不复制副本。

    条目可以是素材 URL 或 `node:<画布节点id>`（按当前节点的最终素材解析）。
    口型链（drive）只用共享参考图；多参（condition）另有参考视频/音色参考音频，
    按模板契约槽位上限截断（超了明确记一条事件，不静默丢）。
    """
    refs = _CanvasRefs(str(job.get("canvas_id") or ""))
    first = str((job.get("workflows") or {}).get("first") or "")
    buckets = (
        ("images", "image_files", "image", "参考图"),
        ("videos", "video_files", "video", "参考视频"),
        ("audios", "audio_files", "audio", "参考音频"),
    )
    changed = False
    for src_key, dst_key, kind, label in buckets:
        items = job.get(src_key) or []
        if not items:
            continue
        limit = _slot_limit(first, kind) if first else 0
        want = items[:limit] if limit > 0 else list(items)
        names: list[str] = []
        for item in want:
            try:
                names.append(_ensure_input_ref(
                    refs.url(item, kind), kind=kind,
                    record=lambda info: _record_upload_compression(job, info)))
            except LongformError as exc:
                raise LongformError(f"共享{label}读不到：{_ref_label(item)}（{exc}）") from exc
        if job.get(dst_key) == names:
            continue                    # 同名复用：素材没变就不改账（has_input 已在上面探过）
        job[dst_key] = names
        changed = True
        if limit > 0 and len(items) > limit:
            _event(job, f"共享{label} {len(items)} 个，超过模板 {limit} 个槽，已用前 {limit} 个")
    if changed:
        _persist(job)


def _plan_new_segments(job: dict, analysis: dict, target: float) -> None:
    """首次规划：手动切点优先，否则用音频分析的闭口/气口段表；套上初始 override。"""
    cuts = job.get("cut_points") or []
    if cuts:
        segs = _check_multi_cuts(cuts, float(job["audio"]["duration"]), _segment_max_seconds(job))
        _event(job, "手动切点：" + "、".join(f"{c:.2f}s" for c in cuts))
    else:
        segs = analysis.get("segments") or []
    if not segs:
        raise LongformError("分段规划为空（音频太短？）")
    job["segments"] = [{"index": i + 1, "start": float(s["start"]),
                        "end": float(s["end"]),
                        "duration": round(float(s["end"]) - float(s["start"]), 3),
                        "status": "pending", "seed": -1, "prompt": "", "images": None}
                       for i, s in enumerate(segs)]
    longform_plan.ensure_segment_ids(job["segments"])
    longform_plan.seed_overrides(job["segments"], job.get("segment_overrides"))
    _apply_segment_post_fields(job["segments"], job.get("segment_overrides"))
    job.pop("segment_overrides", None)
    for note in analysis.get("notes") or []:
        if not cuts:
            _event(job, f"规划: {note}")
    _persist(job)


def _stage_analyze_cut(job: dict) -> None:
    """① 闭口分析 + ② 切盘进 input。续跑/改稿后已有段跳过重新分析，只补缺的驱动音。

    多参（audio_mode=condition）：没有驱动音轨，段边界来自 total_seconds / cut_points，
    没有切点就按目标段长均分；参考图/视频/音色参考音频直接传 input。
    """
    job["status"] = "analyzing"
    job["progress"]["stage"] = STATUS_LABEL["analyzing"]
    if job_audio_mode(job) != "drive":
        total = float(job.get("total_seconds") or 0)
        if total <= 0:
            raise LongformError("缺少总时长（多参生视频按 total_seconds 排段）")
        target = max(2.0, float(job.get("target_seconds") or DEFAULTS["target_seconds"]))
        if job.get("segments"):
            _event(job, "沿用已有分段（跳过重新分析），只补缺的参考素材")
            longform_plan.ensure_segment_ids(job["segments"])
        else:
            cuts = job.get("cut_points") or []
            if cuts:
                segs = _check_multi_cuts(cuts, total, _segment_max_seconds(job))
                _event(job, "手动切点：" + "、".join(f"{c:.2f}" for c in cuts) + "s")
            else:
                segs = split_duration(total, target)
                _event(job, f"多参无驱动音：按总时长 {total:.2f}s 均分 {len(segs)} 段"
                            f"（目标 ≤{target:.1f}s/段）")
            job["segments"] = [{"index": i + 1, "start": float(s["start"]),
                                "end": float(s["end"]),
                                "duration": round(float(s["end"]) - float(s["start"]), 3),
                                "status": "pending", "seed": -1, "prompt": "",
                                "images": None}
                               for i, s in enumerate(segs)]
            longform_plan.ensure_segment_ids(job["segments"])
            longform_plan.seed_overrides(job["segments"], job.get("segment_overrides"))
            _apply_segment_post_fields(job["segments"], job.get("segment_overrides"))
            job.pop("segment_overrides", None)
            _persist(job)
        _ensure_shared_media(job)
        _prepare_segment_images(job, lambda note: _event(job, note))
        return
    song_path = longform_profile.bind_audio_source(job, _job_ref_path(job, job.get("audio") or {}, "audio"))
    target = max(2.0, float(job.get("target_seconds") or DEFAULTS["target_seconds"]))
    if job.get("segments"):
        _event(job, "沿用已有分段（跳过重新分析），只补缺的驱动音")
        dur = _audio_seconds(song_path, job)
        if dur <= 0:
            raise LongformError("音频解不开（换个格式，或用 ffmpeg 转一下）")
        job["audio"]["duration"] = dur
        longform_plan.ensure_segment_ids(job["segments"])
        last_end = max(float(s.get("end") or 0) for s in job["segments"])
        if last_end > dur + 0.05:
            raise LongformError(f"分段稿末段 {last_end:.2f}s 超出音频时长 {dur:.2f}s")
        _cut_segments(job, song_path)
    else:
        _event(job, "分析音频找闭口切点")
        count = (job.get("audio") or {}).get("count")
        # max_sec 给 0.5s 容差：闭口切点常比等分位偏零点几秒，0.5s 内落格吃得下
        analysis = audio_segment.analyze(
            song_path, max_sec=target + 0.5, target_sec=target,
            count=int(count) if count else None, with_peaks=False)
        if analysis is None:
            raise LongformError("音频解不开（换个格式，或用 ffmpeg 转一下）")
        job["audio"]["duration"] = float(analysis.get("duration") or 0)
        _plan_new_segments(job, analysis, target)
        _cut_segments(job, song_path)
    _ensure_shared_media(job)
    _prepare_segment_images(job, lambda note: _event(job, note))


def _harvest_segment(job: dict, seg: dict, index: int) -> bool:
    """孤儿任务收割：段挂着 task_id 但编排线程断了（进程重启），gen 侧可能已成功。

    succeeded 就把产物收进 seg（等价 _wait_segment 的收割分支），返回 True；
    还在跑/失败/没有 task_id 返回 False，调用方照常走提交-等待。
    """
    from . import tasks as gen_tasks

    task_id = str(seg.get("task_id") or "")
    if not task_id or seg.get("video_file"):
        return False
    try:
        task = gen_tasks.get(task_id)
    except Exception:                       # noqa: BLE001 - 任务表读不到照旧重提
        return False
    if not task or str(task.get("status")) != "succeeded":
        return False
    result = task.get("result") or {}
    files = (result.get("videos") or result.get("files")
             or result.get("outputs") or [])
    if isinstance(files, dict):
        files = files.get("videos") or files.get("files") or []
    if not files:
        return False
    first = files[0]
    name = str(first.get("filename") if isinstance(first, dict) else first or "")
    if not name:
        return False
    seg["video_file"] = name
    seg["status"] = "succeeded"
    _event(job, f"段{index}: 重启前已成功，收割产物 {name}")
    return True


def _segment_local_video(seg: dict) -> Optional[Path]:
    """段成片本机路径：comfy output 名优先，其次素材引用解析。"""
    name = str(seg.get("video_file") or "")
    if not name:
        return None
    src = media.resolve_comfy_local(name, "output")
    if src and Path(src).is_file():
        return Path(src)
    try:
        return _ref_path({"url": name})
    except LongformError:
        return None


def _prev_brightness(job: dict, seg: dict) -> Optional[float]:
    """上一段亮度均值：账目里有直接用；没有但上段已成片就补抽一次存账。"""
    segs = job.get("segments") or []
    pos = next((i for i, s in enumerate(segs) if s is seg), -1)
    if pos <= 0:
        return None
    prev = segs[pos - 1]
    quality = prev.get("quality") if isinstance(prev.get("quality"), dict) else {}
    if quality.get("brightness_mean") is not None:
        return float(quality["brightness_mean"])
    if str(prev.get("status")) != "succeeded" or not prev.get("video_file"):
        return None
    path = _segment_local_video(prev)
    if path is None:
        return None
    prev["quality"] = longform_quality.check_segment_video(path)
    mean = prev["quality"].get("brightness_mean")
    return float(mean) if mean is not None else None


def _attach_segment_quality(job: dict, seg: dict) -> dict:
    """段成片后质量门：抽帧算亮度/黑帧/与上一段骤变，存 segment.quality。

    永不抛（抽帧失败只记 error 无警告）；有警告记一条事件，合并前拦截。
    本段亮度变了顺带重判下一段的 dark_shift（旧警告按新亮度更新）。
    """
    try:
        path = _segment_local_video(seg)
        quality = longform_quality.check_segment_video(
            path, prev_mean=_prev_brightness(job, seg))
    except Exception as exc:            # noqa: BLE001 - 质量门不挡出片
        diag.note("longform.quality", exc, str(seg.get("index")))
        quality = {"brightness_mean": None, "black_ratio": None, "frames": 0,
                   "warnings": [], "confirmed": False,
                   "error": f"质量检查失败：{exc}"[:200]}
    seg["quality"] = quality
    segs = job.get("segments") or []
    pos = next((i for i, s in enumerate(segs) if s is seg), -1)
    if 0 <= pos < len(segs) - 1 and quality.get("brightness_mean") is not None:
        longform_quality.refresh_shift(
            segs[pos + 1], float(quality["brightness_mean"]))
    for warn in quality.get("warnings") or []:
        _event(job, f"第 {seg.get('index')} 段质量警告（{warn.get('type')}）："
                    f"{warn.get('message')}")
    return quality


def _stale_segments(job: dict) -> list[dict]:
    """未确认的锚点过期段清单（合并拦截用，type=stale 与质量警告同形）。

    确认按指纹落账（段ID+锚点源+上段当前成片）：确认过的同一状态
    不再重复拦，上段再换版/锚点源再变指纹就变、重新拦截。"""
    longform_plan.refresh_stale(job)
    confirmed = {str(r.get("fingerprint") or "") if isinstance(r, dict)
                 else str(r or "")
                 for r in job.get("stale_confirmations") or []}
    segs = job.get("segments") or []
    out: list[dict] = []
    for i, seg in enumerate(segs):
        if not seg.get("stale"):
            continue
        prev_file = str(segs[i - 1].get("video_file") or "") if i else ""
        fingerprint = "|".join([
            str(seg.get("segmentId") or seg.get("index") or i + 1),
            str(seg.get("anchor_src") or ""), prev_file])
        if fingerprint in confirmed:
            continue
        out.append({
            "index": int(seg.get("index") or i + 1),
            "segmentId": str(seg.get("segmentId") or ""),
            "type": "stale",
            "message": ("锚点已过期：本段不是锚着上一段当前成片生成的"
                        "（上段换过版/重烧过，或连续性后开），接缝可能跳变；"
                        "重烧本段（或 cascade）再合并，或确认无误放行"),
            "anchor_src": str(seg.get("anchor_src") or ""),
            "prev_video_file": prev_file,
            "fingerprint": fingerprint,
        })
    return out


def _merge_gate_blocked(job: dict) -> list[dict]:
    """合并前门：逐段质量警告 + 锚点过期（stale）未确认清单。

    job 带 confirm_quality 时两类一起落账放行（质量警告标 confirmed、
    stale 记指纹），标志一次性消费。返回仍拦截项（空 = 可合并）；
    自动合并/只合并共用这一道，stale 不再静默合并。"""
    warnings = longform_quality.unconfirmed_warnings(job.get("segments") or [])
    stale = _stale_segments(job)
    if not warnings and not stale:
        return []
    if _truthy(job.get("confirm_quality")):
        count = longform_quality.confirm_warnings(job.get("segments") or [])
        if stale:
            records = job.setdefault("stale_confirmations", [])
            records.extend({"ts": time.time(), "index": s["index"],
                            "fingerprint": s["fingerprint"]} for s in stale)
            job["stale_confirmations"] = records[-100:]
        job.pop("confirm_quality", None)    # 一次性放行，不留永久免检
        bits = []
        if count:
            bits.append(f"质量警告 {count} 条")
        if stale:
            bits.append("锚点过期段 " + "、".join(
                f"第 {s['index']} 段" for s in stale))
        _event(job, "；".join(bits) + "已按 confirm_quality 确认放行合并")
        return []
    return warnings + stale


def _quality_merge_blocked(job: dict) -> list[dict]:
    """兼容旧名：合并门（含 stale），见 _merge_gate_blocked。"""
    return _merge_gate_blocked(job)


def _finish_gen_timing(seg: dict, started_at: float) -> None:
    """段生成收尾记账：gen_finished_at + gen_elapsed_s（成功/失败都记）。"""
    finished = time.time()
    seg["gen_started_at"] = started_at
    seg["gen_finished_at"] = finished
    seg["gen_elapsed_s"] = round(max(0.0, finished - started_at), 2)


def _submit_next(job: dict, seg: dict, i: int, seg_index: int, on_event) -> str:
    """只为本次新提交准备接续源。重连已有任务不重复调用助手。"""
    segs = job["segments"]
    context_file = ""
    if segment_uses_anchor(job, seg, seg_index):
        prev = segs[i - 1]
        context_file = _stage_context_copy(
            job, str(prev.get("video_file") or ""),
            seg_index, prev=prev)
        seg["anchor_src"] = str(prev.get("video_file") or "")
    else:
        seg["anchor_src"] = ""
    seg["error"] = ""
    _persist(job)           # gen_started_at 先落盘，前端可算已耗时
    _submit_segment(job, seg, seg_index, len(segs),
                    audio_file=str(seg.get("audio_file") or ""),
                    image_files=([] if str(seg.get("ref_mode") or "") == "none" else
                                 list(seg.get("image_files")
                                      or job.get("image_files") or [])),
                    context_file=context_file, on_event=on_event)
    _persist(job)
    return context_file


def _stage_generate(job: dict) -> None:
    """③ 逐段生成（严格串行：锚点依赖上段成片）。段2+ 先把上段成片拷进 input。"""
    job["status"] = "running"
    job["progress"]["stage"] = STATUS_LABEL["running"]
    segs = job["segments"]
    total = len(segs)
    scope_targets = longform_scope.active_targets(job)
    target_set = set(scope_targets) if scope_targets is not None else None
    attempt = int(job.get("run_attempt") or 0)
    for i, seg in enumerate(segs):
        _check_cancel(job)
        _check_pause(job)
        # 范围执行：未选段不上传、不提交、不清空、不标失败（旧调用无 run_scope → 全跑）
        if target_set is not None and longform_scope.seg_id(seg) not in target_set:
            continue
        if longform_locks.is_locked(seg):
            if target_set is not None:
                longform_locks.raise_locked([longform_scope.seg_id(seg)], "提交前复核发现锁定镜头，已中止")
            continue
        if seg.get("status") == "succeeded":
            continue                                    # 续跑：完成段直接过
        seg_index = int(seg.get("index", i + 1))
        if attempt:
            seg["attempt"] = attempt
        job["progress"]["segment"] = seg_index
        job["progress"]["total"] = total
        _persist(job)

        # 进程重启的孤儿：段在跑但线程没了。gen 侧已成功就直接收割，不重烧一遍。
        # 收割不伪造耗时：真实起止已不可知，清掉旧计时账目（不进 timing 汇总）。
        if _harvest_segment(job, seg, seg_index):
            for key in ("gen_started_at", "gen_finished_at", "gen_elapsed_s"):
                seg.pop(key, None)
            _attach_segment_quality(job, seg)
            longform_plan.refresh_stale(job)
            _persist(job)
            continue

        # 重启恢复但旧任务还在排队/采样：接着等它，不重提（见 _resumable_segment）。
        # gen_started_at 沿用重启前那笔，耗时账目仍按真实起表算。
        reuse = _resumable_segment(seg)
        if reuse:
            gen_started = float(seg.get("gen_started_at") or time.time())
        else:
            # 耗时账目：提交前起表到出片；旧版 ai_qc/耗时先清，避免新成片挂旧结论。
            gen_started = time.time()
            seg["gen_started_at"] = gen_started
            seg.pop("gen_finished_at", None)
            seg.pop("gen_elapsed_s", None)
            seg.pop("ai_qc", None)
        try:
            def on_event(note: str) -> None:
                _event(job, note)

            if reuse:
                context_file = str(seg.get("anchor_src") or "")
                seg["error"] = ""
                _event(job, f"段{seg_index}: 重启前旧任务仍在执行（{str(seg.get('task_id') or '')[:14]}），接着等它出片")
                _persist(job)
            else:
                context_file = _submit_next(job, seg, i, seg_index, on_event)
            _wait_segment(job, seg, seg_index, on_event)

            produced = 0.0
            src = media.resolve_comfy_local(str(seg.get("video_file") or ""), "output")
            if src and Path(src).is_file():
                produced = _ffprobe_seconds(Path(src))
            if produced <= 0:
                produced = estimate_produced_seconds(
                    job["workflows"]["first"], job["workflows"]["continuations"],
                    seg_index if context_file else 1, float(seg["duration"]))
            seg["produced_seconds"] = round(produced, 3)
            seg["stale"] = False
            seg["error"] = ""
            _finish_gen_timing(seg, gen_started)
        except BaseException as exc:    # 失败/取消也记 elapsed + error 再上抛
            _finish_gen_timing(seg, gen_started)
            seg["error"] = (str(exc) or type(exc).__name__)[:500]
            raise
        _attach_segment_quality(job, seg)
        longform_plan.refresh_stale(job)
        _persist(job)
        _event(job, f"第 {seg_index} 段出片 {seg['produced_seconds']:.2f}s")


def _stage_context_copy(job: dict, prev_video: str, seg_index: int,
                        prev: Optional[dict] = None) -> str:
    """上段成片按 24fps 整帧裁齐后原子落盘 → input 换 comfy 名；失败回退整段并留原因。"""
    if not prev_video:
        raise LongformError(f"第 {seg_index} 段接续失败：上段成片缺失")
    src = media.resolve_comfy_local(prev_video, "output")
    if not src or not Path(src).is_file():
        raise LongformError(f"第 {seg_index} 段接续失败：上段成片不在 output（{prev_video}）")
    name = f"lf_{job['id'][:8]}_ctx_{seg_index:02d}{Path(src).suffix.lower() or '.mp4'}"
    dest = media.media_path_for_save(name, "input")
    conts = (job.get("workflows") or {}).get("continuations") or []
    win = _window_of(conts[0]) if conts else None
    fps = int(round(float((win or {}).get("fps") or 24)))
    trim_to = context_trim(prev, fps=fps) if isinstance(prev, dict) else 0.0
    trimmed, reason = stage_context_file(
        _trim_video, _ffmpeg, Path(src), dest, trim_to,
        err_getter=lambda: _LAST_FF_ERR.get("detail") or "")
    if not trimmed and reason:
        diag.note("longform.context_trim", reason, name)
    comfy_name = _upload_input(dest, name)
    suffix = (f"（已裁到 {trim_to:.3f}s）" if trimmed
              else f"（整段回退：{reason or '裁剪失败'}）")
    _event(job, f"第 {seg_index} 段接续源就绪：{name}{suffix}")
    return comfy_name


# --------------------------------------------------------------------------- #
# 整曲模式（orchestration=whole，如 Continuum）：不分段不合并，
# 整曲音频一次提交，工作流内部自己分块接续，产物音轨已是连续驱动音。
# --------------------------------------------------------------------------- #

def _stage_whole_submit(job: dict) -> None:
    """整曲模式 ①：读音频实长换算 chunks，素材进 input，一次提交整曲。"""
    job["status"] = "analyzing"
    job["progress"]["stage"] = STATUS_LABEL["analyzing"]
    _event(job, "整曲模式：读音频实长，按模板块长换算分块数")

    song_path = longform_profile.bind_audio_source(job, _job_ref_path(job, job.get("audio") or {}, "audio"))
    duration = _ffprobe_seconds(song_path)
    if duration <= 0:
        # ffprobe 不可用/解不开：用音频解码兜底（与分段分析同一份解码器）
        decoded = audio_segment.decode_pcm(song_path)
        if not decoded:
            raise LongformError("音频解不开（换个格式，或用 ffmpeg 转一下）")
        samples, sr = decoded
        duration = len(samples) / float(sr)
    job["audio"]["duration"] = round(duration, 3)

    plan = whole_plan(job)
    if plan["audio_seconds"] > plan["chunks"] * plan["chunk_seconds"] + plan["chunk_seconds"]:
        _event(job, f"提示：音频 {plan['audio_seconds']:.1f}s 超过分块上限 "
                    f"{plan['chunks']}×{plan['chunk_seconds']:.0f}s，尾部会被截断；"
                    f"超长歌曲建议拆多次任务")

    if not job.get("image_files"):
        names: list[str] = []
        for i, item in enumerate(job.get("images") or []):
            src = _job_ref_path(job, item, "image")
            name = f"lf_{job['id'][:8]}_ref_{i + 1}{src.suffix.lower() or '.png'}"
            # 参考图上传前缩放压缩（与分段模式同一口径），失败回退原图
            up_path, up_name, info, tmp = _compress_ref_image(src, name)
            try:
                if info.get("compressed") or info.get("error"):
                    _record_upload_compression(job, info)
                if tmp is None:
                    dest = media.media_path_for_save(name, "input")
                    shutil.copyfile(src, dest)
                    up_path = dest
                names.append(_upload_input(up_path, up_name))
            finally:
                if tmp is not None:
                    tmp.unlink(missing_ok=True)
        job["image_files"] = names
        _persist(job)
    audio_name = f"lf_{job['id'][:8]}_whole{song_path.suffix.lower() or '.mp3'}"
    dest = media.media_path_for_save(audio_name, "input")
    shutil.copyfile(song_path, dest)
    audio_file = _upload_input(dest, audio_name)
    job["audio"]["whole_file"] = audio_file
    _event(job, f"整曲音频就绪：{audio_name}（{duration:.1f}s → "
                f"{plan['chunks']} 块 × {plan['chunk_seconds']:.0f}s）")

    # 提交：单段账目复用 segments 结构（前端进度层不用改），index=1 一段到底
    seg = {"index": 1, "start": 0.0, "end": round(duration, 3),
           "duration": round(duration, 3), "status": "pending", "seed": -1}
    job["segments"] = [seg]
    job["status"] = "running"
    job["progress"]["stage"] = STATUS_LABEL["running"]
    job["progress"]["segment"] = 1
    job["progress"]["total"] = 1
    _persist(job)
    _submit_whole(job, seg, plan, audio_file)


def _submit_whole(job: dict, seg: dict, plan: dict, audio_file: str) -> None:
    """整曲模式提交（复用分段通道的装配代码，值域换成整曲语义）。"""
    from . import gen_api, resource_spec

    if not procutil.ffmpeg_exe():
        from . import ffmpeg_setup
        st = ffmpeg_setup.ensure_wait(timeout=180.0)
        if not procutil.ffmpeg_exe():
            raise LongformError(
                f"整曲模式需要 ffmpeg，自动安装未完成："
                f"{st.get('error') or st.get('phase') or '未知原因'}；"
                f"可设置 SIMPLE_FFMPEG_URL 指定下载源，或把 ffmpeg/ffprobe 放进 {st.get('bin_dir')}")

    workflow = str(plan["workflow"])
    decl = _param_names(workflow)
    fallback_prompt = str(recipe(str(job.get("recipe_id") or "")).get("default_prompt")
                          or "").strip() or "保持人物自然演唱，画面稳定连贯"
    values: dict[str, Any] = {
        # 整曲模式 duration 落点是「分块数」（契约里 duration_seconds → chunks）：
        # 编排按音频实长换算好下发，画布单跑时用户手动给块数（同一落点同一语义）
        decl["duration"]: int(plan["chunks"]),
        decl["prompt"]: (str(job.get("prompt") or "").strip() or fallback_prompt),
        decl["aspect_ratio"]: str(job.get("aspect_ratio") or DEFAULTS["aspect_ratio"]),
        decl["megapixels"]: float(job.get("megapixels") or DEFAULTS["megapixels"]),
        decl["seed"]: _segment_seed(seg),
    }
    refs: dict[str, list[str]] = {"images": list(job.get("image_files") or []),
                                  "videos": [],
                                  "audios": [audio_file]}
    try:
        out = resource_spec.build_request("video", workflow, values, {}, refs,
                                          ref_convert=False)
    except resource_spec.ResourceSpecError as exc:
        raise LongformError(f"整曲组装失败：{exc}") from exc
    body = out.get("body") or {}
    if out.get("missing"):
        raise LongformError(f"整曲缺参数：{out['missing']}")
    payload = {
        **body,
        "channel_id": str(job.get("channel_id") or ""),
    }
    if job.get("loras"):
        payload["loras"] = list(job.get("loras") or [])
    _event(job, f"提交整曲生成（{workflow.rsplit('/', 1)[-1]}，"
                f"{plan['chunks']} 块 × {plan['chunk_seconds']:.0f}s）")
    reply = gen_api.submit(payload)
    task_id = str(reply.get("task_id") or "")
    if not task_id:
        raise LongformError("整曲提交失败：没有 task_id")
    seg["task_id"] = task_id
    seg["status"] = "running"
    seg["workflow"] = workflow
    _persist(job)
    _wait_segment(job, seg, 1, lambda note: _event(job, note))


def _stage_whole_collect(job: dict) -> None:
    """整曲模式 ②：产物转存（不裁不拼不铺轨——音轨已是连续驱动音）。"""
    seg = (job.get("segments") or [{}])[0]
    video_file = str(seg.get("video_file") or "")
    if not video_file:
        raise LongformError("整曲出片缺失（生成阶段未记产物）")
    job["status"] = "merging"
    job["progress"]["stage"] = STATUS_LABEL["merging"]
    _event(job, "整曲出片转存（音轨即驱动音连续版，不裁不拼）")
    src = media.resolve_comfy_local(video_file, "output")
    if not src or not Path(src).is_file():
        raise LongformError(f"整曲成片读不到：{video_file}")
    produced = _ffprobe_seconds(Path(src))
    final_name = f"lf_{job['id'][:8]}_{uuid.uuid4().hex[:8]}_final.mp4"
    dest = media.media_path_for_save(final_name, "output")
    shutil.copyfile(src, dest)
    media.schedule_warm_video(dest)
    job["result"] = {
        "url": media.output_url(final_name, "output"),
        "filename": final_name,
        "video_seconds": round(produced, 3) if produced > 0
        else round(float(seg.get("duration") or 0), 3),
        "audio_from": 0.0,
        "audio_to": round(float(seg.get("duration") or 0), 3),
        "segments": 1,
    }
    seg["produced_seconds"] = round(produced, 3)
    _attach_segment_quality(job, seg)
    _persist(job)


def _merge_post_inputs(job: dict, done: list, plan: dict) -> dict:
    """合并后期输入（裁剪前先校验，坏设置不白跑一趟 concat）。

    对白轨 = 各段 audio_ref/audioRef 解析本机文件，偏移 = 累计 trim 时长
    （与成片时间轴对齐）；字幕 cues 段行同样用累计 trim 偏移，与 SRT
    导出共用 longform_post.build_cues（段起止正常相接时两边一致）。
    BGM 找不到 / 烧字幕无台词 / 对白音频读不到都明确报错。
    """
    post = _job_post(job)
    by_index = {int(s.get("index")): s for s in done}
    tracks: list[tuple[Path, float]] = []
    rows: list[dict] = []
    offset = 0.0
    for clip in plan["clips"]:
        seg = by_index[clip["index"]]
        rows.append({"index": clip["index"], "start": round(offset, 3),
                     "end": round(offset + clip["trim_to"], 3),
                     "dialogue": "\n".join(_seg_dialogue_lines(seg))})
        ref = _seg_audio_ref(seg)
        if ref:
            path = media.resolve_local_media(ref) or media.resolve_ref(ref)
            if not path or not Path(path).is_file():
                raise LongformError(
                    f"第 {clip['index']} 段对白音频读不到：{ref}"
                    "（重新绑定该段对白音频，或清掉绑定再合并）")
            tracks.append((Path(path), round(offset, 3)))
        offset += clip["trim_to"]
    bgm = None
    if post.get("bgm"):
        bgm_path = media.resolve_local_media(str(post["bgm"]["file"]))
        if not bgm_path or not Path(bgm_path).is_file():
            raise LongformError(
                f"BGM 文件不存在或不是本机文件：{post['bgm']['file']}"
                "（重新上传或从资产库选一条再合并）")
        bgm = (Path(bgm_path), post["bgm"])
    cues: list[dict] = []
    if post["subtitle"]["burn"]:
        cues = longform_post.build_cues(
            rows, speaker_prefix=bool(post["subtitle"]["speaker_prefix"]))
        if not cues:
            raise LongformError(
                "已开启字幕烧入，但分镜里没有台词，无法烧入字幕："
                "先在分镜里写台词，或关掉字幕烧入再合并")
    return {"post": post, "tracks": tracks, "bgm": bgm, "cues": cues,
            "active": longform_post.post_active(post) or bool(tracks)}


def _run_post_pass(ff: str, base: Path, workdir: Path, inputs: dict,
                   duration_s: float) -> Path:
    """合并后一趟后期 ffmpeg：对白轨 + 原声策略 + BGM ducking + 字幕烧入。

    复用 studio_post.build_post_command；失败明确 LongformError，
    不静默产出无字幕/无 BGM 版。"""
    from .studio_store import StudioError

    post = inputs["post"]
    burn = bool(post["subtitle"]["burn"])
    ass_path = None
    if burn:
        ass_path = workdir / "subtitle.ass"
        ass_path.write_text(
            studio_post.render_ass(inputs["cues"], post["subtitle"]["style"]),
            encoding="utf-8")
    tracks = list(inputs["tracks"])
    # 合并产物必有音轨（trim/concat/铺原曲都产 aac）：不靠 ffprobe 探测，
    # 缺 ffprobe 时 has_audio 误报 False 会把原声整条丢掉
    has_base_audio = True
    if not tracks and inputs["bgm"] is None and \
            post["audio_policy"] == "mute":
        # 只烧字幕且原声静音：补一条静音轨，否则没有可混的音轨标签
        silent = workdir / "post_silence.wav"
        proc = _run_ff(
            [ff, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi",
             "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
             "-t", f"{max(0.1, duration_s):.3f}", str(silent)], 120)
        if proc.returncode != 0 or not silent.is_file():
            raise LongformError("字幕烧入失败：静音轨生成不出来")
        tracks = [(silent, 0.0)]
    out = workdir / "final_post.mp4"
    try:
        cmd = studio_post.build_post_command(
            ff, base, tracks, post["audio_policy"], out,
            has_base_audio=has_base_audio, duration_s=duration_s,
            bgm=inputs["bgm"], subtitle_ass=ass_path)
    except StudioError as exc:
        raise LongformError(f"后期设置用不了：{exc}") from exc
    proc = _run_ff(cmd, 1800)
    if proc.returncode != 0 or not out.is_file() or out.stat().st_size <= 1024:
        detail = (proc.stderr or b"").decode("utf-8", "ignore").strip()[-500:]
        what = "字幕烧入" if burn else "音频混音（BGM/对白）"
        raise LongformError(f"{what}失败：{detail or 'ffmpeg 无产物'}")
    return out


def _stage_merge(job: dict) -> None:
    """④ 对齐合并：逐段裁到驱动音长 → concat → 音轨直铺原曲 → 后期一趟。"""
    job["status"] = "merging"
    job["progress"]["stage"] = STATUS_LABEL["merging"]
    if job_audio_mode(job) == "drive":
        _event(job, "对齐合并（裁网格垫 → concat → 铺原曲音轨）")
    else:
        _event(job, "对齐合并（裁段长 → concat 各段自带音轨）")

    done = [s for s in job["segments"]
            if s.get("status") == "succeeded" and s.get("video_file")]
    if not done:
        raise LongformError("没有可合并的段成片")
    # drive 对口型：短段尾帧冻结补齐到驱动音长，后续段不提前（防漂移）
    plan = align_plan(done, pad_to_drive=job_audio_mode(job) == "drive")
    if plan["pad_seconds"] > 0:
        _event(job, "短段补帧对齐：" + "、".join(
            f"第 {c['index']} 段补 {c['pad_seconds']:.2f}s"
            for c in plan["clips"] if c["pad_seconds"] > 0)
            + "（尾帧冻结，口型不漂移）")
    workdir = JOBS_DIR / str(job["id"])
    workdir.mkdir(parents=True, exist_ok=True)
    # 后期输入先校验（BGM/台词/对白音频）：坏设置在裁剪前就明确报错
    post_inputs = _merge_post_inputs(job, done, plan)
    ff = _ffmpeg()

    trimmed: list[Path] = []
    for clip in plan["clips"]:
        seg = next(s for s in done if int(s.get("index")) == clip["index"])
        src = media.resolve_comfy_local(str(seg["video_file"]), "output")
        if not src or not Path(src).is_file():
            raise LongformError(f"第 {clip['index']} 段成片读不到：{seg['video_file']}")
        dst = workdir / f"trim_{clip['index']:02d}.mp4"
        trimmed_ok = _trim_video(
            ff, Path(src), dst, clip["trim_to"],
            pad_seconds=clip["pad_seconds"]) if clip["pad_seconds"] > 0 \
            else _trim_video(ff, Path(src), dst, clip["trim_to"])
        if not trimmed_ok:
            raise LongformError(f"第 {clip['index']} 段裁剪失败：{_LAST_FF_ERR.get('detail') or ''}")
        trimmed.append(dst)

    merged_raw = workdir / "merged_raw.mp4"
    if not _concat_videos(ff, trimmed, merged_raw):
        raise LongformError("拼接失败（段参数不一致？看 diag 日志）")

    final = workdir / "final.mp4"
    if job_audio_mode(job) != "drive":
        # 多参（condition）：没有母带可铺——每段自带模型生成的音轨，trim/concat 时
        # 已随画面一起保留；不需要 _swap_audio（那会要求一条不存在的驱动音）。
        final = merged_raw
        audio_from, audio_to = 0.0, plan["video_seconds"]
        _event(job, "多参成片：各段自带音轨直接拼接（不铺原曲）")
    else:
        song_path = Path(str((job.get("audio") or {}).get("local") or ""))
        # local 在切盘阶段记录；续跑到合并的场景可能没有，从引用重解析
        if not song_path.is_file():
            song_path = _job_ref_path(job, job.get("audio") or {}, "audio")
        if not _swap_audio(ff, merged_raw, song_path, plan["audio_from"], final,
                           total=plan["video_seconds"]):
            raise LongformError("铺原曲音轨失败")
        audio_from, audio_to = plan["audio_from"], plan["audio_to"]

    # 后期一趟：无对白轨/BGM/不烧字幕时不跑，旧行为不变
    post = post_inputs["post"]
    post_summary = {
        "bgm": str(post["bgm"]["file"]) if post.get("bgm") else None,
        "subtitle_burned": False,
        "subtitle_style": None,
        "subtitle_cues": 0,
        "dialogue_tracks": len(post_inputs["tracks"]),
        "audio_policy": post["audio_policy"],
    }
    if post_inputs["active"]:
        bits = []
        if post_inputs["tracks"]:
            bits.append(f"对白轨 {len(post_inputs['tracks'])} 条")
        if post_inputs["bgm"]:
            bits.append("BGM 混音" + ("（对白 ducking）"
                                      if post_inputs["tracks"] else ""))
        if post["subtitle"]["burn"]:
            bits.append(f"字幕烧入 {len(post_inputs['cues'])} 条"
                        f"（{post['subtitle']['style']}）")
        _event(job, "后期：" + " + ".join(bits)
               + f"，原声策略 {post['audio_policy']}")
        final = _run_post_pass(ff, final, workdir, post_inputs,
                               plan["video_seconds"])
        if post["subtitle"]["burn"]:
            post_summary["subtitle_burned"] = True
            post_summary["subtitle_style"] = post["subtitle"]["style"]
            post_summary["subtitle_cues"] = len(post_inputs["cues"])

    final_name = f"lf_{job['id'][:8]}_{uuid.uuid4().hex[:8]}_final.mp4"
    dest = media.media_path_for_save(final_name, "output")
    shutil.copyfile(final, dest)
    media.schedule_warm_video(dest)
    job["result"] = {
        "url": media.output_url(final_name, "output"),
        "filename": final_name,
        "video_seconds": plan["video_seconds"],
        # 实际铺轨窗（audio_from→audio_to 与成片总长一致），
        # planned_audio_to/drift_seconds 是段表窗与实际差
        "audio_from": audio_from,
        "audio_to": audio_to,
        "planned_audio_to": plan["planned_audio_to"],
        "drift_seconds": plan["drift_seconds"],
        "pad_seconds": plan["pad_seconds"],
        "align_clips": plan["clips"],
        "segments": len(done),
        "post": post_summary,
    }
    _persist(job)


# --------------------------------------------------------------------------- #
# 对外接口（路由层用）
# --------------------------------------------------------------------------- #

def _ref_items(raw) -> list[dict]:
    """payload 的参考素材列表 → [{'url': ...}]（非 dict/空地址忽略）。"""
    out: list[dict] = []
    if not isinstance(raw, (list, tuple)):
        return out
    for item in raw:
        url = longform_preflight.ref_label(item)
        if url:
            out.append({"url": url})
    return out


def _norm_job_loras(payload: dict) -> list[dict]:
    """payload.loras → 规范行（最多 3 条、强度归一、名字过 ComfyUI 清单）。

    长视频每段都落在这个 job 的 LoRA 上（段 1 独立模板 / 段 2+ 锚点模板 / 重烧段），
    所以校验放在建 job / 改稿时做 —— 等提交段时才报错会变成「任务已建、后台线程
    里失败」，用户看不到 400 原因。坏名字/超量翻成长视频的人话错误。
    """
    try:
        rows = lora_inject.collect({}, payload if isinstance(payload, dict) else {})
        return lora_inject.validate(rows) if rows else []
    except lora_inject.LoraError as exc:
        raise LongformError(f"LoRA 用不了：{exc.message}") from exc


def _multi_total(payload: dict, recipe_spec: dict, mode: str, whole: bool) -> float:
    """多参生视频（非 drive / 非整曲）的总时长校验；口型链返回 0。"""
    if mode == "drive" or whole:
        return 0.0
    try:
        total = float(payload.get("total_seconds") or 0)
    except (TypeError, ValueError) as exc:
        raise LongformError("total_seconds 不是数字") from exc
    if total <= 0:
        raise LongformError("多参生视频缺少总时长（total_seconds）")
    lo = float(recipe_spec.get("total_seconds_min") or 1)
    hi = float(recipe_spec.get("total_seconds_max") or 120)
    if not (lo <= total <= hi):
        raise LongformError(f"多参总时长要在 {lo:.0f}-{hi:.0f}s 之间")
    return total


def _check_target(target: float, recipe_spec: dict, whole: bool) -> None:
    lo = float(recipe_spec.get("target_seconds_min") or (1 if whole else 2))
    hi = float(recipe_spec.get("target_seconds_max") or (16 if whole else 0))
    if whole:
        if not (lo <= target <= hi):
            raise LongformError(f"单块时长要在 {lo:.0f}-{hi:.0f}s 之间")
    elif target < lo:
        raise LongformError(f"目标段长不能小于 {lo:g}s")
    elif hi > 0 and target > hi:
        raise LongformError(f"目标段长要在 {lo:g}-{hi:g}s 之间")


def _check_multi_cuts(cuts: list[float], total: float, cap_or_spec: Any = None) -> list[dict]:
    segs = manual_segments(cuts, total)
    cap = float(cap_or_spec.get("target_seconds_max") or 0) if isinstance(cap_or_spec, dict) else float(cap_or_spec or 0)
    if cap > 0:
        for seg in segs:
            if seg["duration"] > cap:
                raise LongformError(f"第 {seg['index']} 段 {seg['duration']:.2f}s 超过单段上限 {cap:.1f}s（把切点往中间挪）")
    return segs


def _norm_draft_segments(raw) -> list[dict]:
    """完整分段稿 → 规范段表（带稳定 segmentId）；必须首尾相接、单调不减、ID 唯一。"""
    if raw is None:
        return []
    if not isinstance(raw, list) or not raw:
        raise LongformError("segments 必须是非空数组")
    out: list[dict] = []
    seen: set[str] = set()
    prev_end = 0.0
    for i, item in enumerate(raw):
        if not isinstance(item, dict):
            raise LongformError(f"第 {i + 1} 段格式不对")
        sid = str(item.get("segmentId") or "").strip() or longform_plan.new_segment_id()
        if sid in seen:
            raise LongformError(f"分段稿 segmentId 重复：{sid}")
        seen.add(sid)
        try:
            start = float(item.get("start"))
            end = float(item.get("end"))
        except (TypeError, ValueError) as exc:
            raise LongformError(f"第 {i + 1} 段起止不是数字") from exc
        if end - start <= 0.01:
            raise LongformError(f"第 {i + 1} 段时长必须大于 0.01s")
        if i == 0 and abs(start) > 0.01:
            raise LongformError("分段稿首段必须从 0s 开始")
        if i > 0 and abs(start - prev_end) > 0.05:
            raise LongformError(f"第 {i + 1} 段起点 {start:.3f}s 与前段终点 {prev_end:.3f}s 不相接")
        prev_end = end
        out.append({
            "index": i + 1, "segmentId": sid,
            "shotLabel": str(item.get("shotLabel") or (i + 1)).strip()[:24],
            "start": round(start, 3), "end": round(end, 3),
            "duration": round(end - start, 3), "status": "pending",
            "seed": longform_plan.norm_seed(item.get("seed")),
            "prompt": str(item.get("prompt") or "").strip(),
            "seam_note": str(item.get("seam_note") or "").strip()[:240],
            "images": longform_plan.norm_images(item.get("images")),
            "anchor": bool(i > 0 and item.get("anchor", True) is not False),
            "ref_mode": (str(item.get("ref_mode")) if item.get("ref_mode") in ("inherit", "custom", "none")
                         else ("none" if item.get("ref_mode") == "none" else "inherit")),
            # 后期输入随段落盘：台词（字幕 cues）+ 对白音频绑定（混音轨）
            "dialogue": (item.get("dialogue")
                         if isinstance(item.get("dialogue"), (str, list))
                         else str(item.get("dialogue") or "")),
            "audio_ref": _seg_audio_ref(item),
            "edit_locked": longform_locks.parse_lock_bool(
                item.get("edit_locked") if "edit_locked" in item else item.get("editLocked"),
                default=False,
            ),
        })
    return out


def _truthy(value: Any) -> bool:
    return value is True or (isinstance(value, (int, float)) and value != 0) \
        or (isinstance(value, str)
            and value.strip().lower() in ("true", "1", "yes", "on"))


def _confirm_flag(payload: Any, scope_raw: Any, *names: str) -> bool:
    """confirm 字段多落点认：payload 顶层 / run_scope 内，任一为真即确认。"""
    for source in (payload, scope_raw):
        if isinstance(source, dict) and any(
                _truthy(source.get(name)) for name in names):
            return True
    return False


def _segment_max_seconds(job: dict) -> Optional[float]:
    """单段上限按模板契约：模板 config fields 里 duration 的 max 优先，
    其次配方 target_seconds_max；均未声明则不设上限（None）。"""
    workflows = job.get("workflows") or {}
    names = [str(workflows.get("first") or "")] + \
        [str(x or "") for x in workflows.get("continuations") or []]
    caps: list[float] = []
    for name in names:
        if not name:
            continue
        try:
            cfg = _load_workflow_config(name)
        except LongformError:
            continue
        for field in cfg.get("fields") or []:
            if not isinstance(field, dict):
                continue
            fid = str(field.get("id") or field.get("var") or "")
            if "duration" not in fid:
                continue
            try:
                cap = float(field.get("max") or 0)
            except (TypeError, ValueError):
                cap = 0.0
            if cap > 0:
                caps.append(cap)
    if caps:
        return min(caps)
    recipe_spec = recipe(str(job.get("recipe_id") or ""))
    try:
        cap = float(recipe_spec.get("target_seconds_max") or 0)
    except (TypeError, ValueError):
        cap = 0.0
    return cap if cap > 0 else None


def _master_seconds(job: dict) -> float:
    """drive 母带时长：job.audio.duration 已记用它，否则解析母带文件实测；
    解析不到回 0（存在性 blocker 由引用校验报，这里不重复拦）。"""
    audio = job.get("audio") or {}
    try:
        known = float(audio.get("duration") or 0)
    except (TypeError, ValueError):
        known = 0.0
    if known > 0:
        return known
    if job_audio_mode(job) != "drive" or not str(audio.get("url") or ""):
        return 0.0
    try:
        path = _job_ref_path(job, audio, "audio")
    except LongformError:
        return 0.0
    return float(_ffprobe_seconds(path) or 0.0)


def _resolve_ref_for_job(job: dict):
    """preflight 引用解析注入：node:<id> 按画布当前素材+kind 解析
    （源删/类型不符抛错）；本地 /assets//api/view 验存在；裸文件名
    （ComfyUI input 名，本地未必有副本）与外链只验类型不验存在。"""
    refs = _CanvasRefs(str(job.get("canvas_id") or ""))

    def resolve(item: Any, kind: str) -> str:
        label = longform_preflight.ref_label(item)
        if _node_ref_id(item):
            return refs.url(item, kind)
        resolved = refs.url(item, kind)      # 普通 URL 在此验后缀对型
        if label.startswith(("/assets/", "/api/view")):
            path = media.resolve_ref(label)
            if not path or not Path(path).is_file():
                return ""
        return resolved

    return resolve


def _preflight_rows(job: dict, target_segs: list[dict]) -> list[dict]:
    """目标段 → preflight 段行（提示词取词链与提交同口径）。"""
    seg_prompts = job.get("segment_prompts") or []
    rows = []
    for seg in target_segs:
        index = int(seg.get("index") or 0)
        prompt = str(seg.get("prompt") or "").strip()
        if not prompt and 0 < index <= len(seg_prompts):
            prompt = str(seg_prompts[index - 1] or "").strip()
        rows.append({
            "index": index, "start": seg.get("start"), "end": seg.get("end"),
            "duration": seg.get("duration"), "prompt": prompt,
            "dialogue": seg.get("dialogue"), "images": seg.get("images"),
            "videos": seg.get("videos"), "audios": seg.get("audios"),
            "anchor": seg.get("anchor", True),
            "refMode": seg.get("ref_mode") or seg.get("refMode"),
            "audio_ref": _seg_audio_ref(seg)})
    return rows


def _preflight_blockers(job: dict, target_segs: list[dict]) -> dict:
    """目标段生成前清单（与主生成同一份 longform_preflight 口径）。

    段级 blocker 只查本次要跑的段（run-selected 不被未选段的坏稿挡）；
    post（BGM/字幕）按全段查——合并时用的就是全段台词，选段无台词
    不该误报「烧字幕无台词」。返回 preflight 原样 dict + blockers 合并。
    """
    rows = _preflight_rows(job, target_segs)
    audios = [longform_preflight.ref_label(x) for x in job.get("audios") or []]
    audios = [a for a in audios if a]
    master = str((job.get("audio") or {}).get("url") or "").strip()
    if job_audio_mode(job) == "drive" and master and master not in audios:
        audios.insert(0, master)
    all_segs = job.get("segments") or []
    complete = bool(all_segs) and len(target_segs) == len(all_segs) and \
        all(any(t is s for s in all_segs) for t in target_segs)
    workflows = job.get("workflows") or {}
    out = longform_preflight.preflight({
        "segments": rows,
        "segments_optional": not rows,
        "segments_complete": complete,
        "prompt": str(job.get("prompt") or ""),
        "total_seconds": round(sum(float(s.get("duration") or 0)
                                   for s in target_segs), 3),
        "megapixels": job.get("megapixels"),
        "audio_mode": job_audio_mode(job),
        "orchestration": str(job.get("orchestration") or ""),
        "max_segment_seconds": _segment_max_seconds(job),
        "master_seconds": _master_seconds(job) if complete else 0,
        "continuity_enabled": job.get("continuity_enabled", True) is not False,
        "has_continuation_template": bool(workflows.get("continuations")),
        "refs": {"images": [longform_preflight.ref_label(x)
                            for x in job.get("images") or []],
                 "videos": [longform_preflight.ref_label(x)
                            for x in job.get("videos") or []],
                 "audios": audios},
    }, resolve_file=media.resolve_local_media,
        resolve_ref=_resolve_ref_for_job(job))
    if job.get("post") is not None:
        post_rows = [{
            "index": int(s.get("index") or i + 1),
            "start": float(s.get("start") or 0),
            "end": float(s.get("end") or 0),
            "dialogue": "\n".join(_seg_dialogue_lines(s)),
        } for i, s in enumerate(job.get("segments") or [])]
        if not post_rows:
            # 还没排段（自动分段 create）：台词未知不误报烧字幕无台词，
            # BGM 存在性/post 合法性照查；台词在合并 _merge_post_inputs 再验
            post_rows = [{"index": 1, "start": 0.0, "end": 1.0,
                          "dialogue": "旁白：占位"}]
        out["blockers"] = list(out.get("blockers") or []) + \
            longform_post.validate_post(
                job.get("post"), post_rows,
                resolve_file=media.resolve_local_media)
        out["ok"] = not out["blockers"]
    return out


def _gate_preflight(job: dict, target_segs: list[dict], payload: Any,
                    scope_raw: Any, mode_label: str) -> None:
    """run-selected / rerun-all 清单门控：blocker 拦截，confirm 放行落账。

    与主生成前端 gateRun 同一口径（blocker 不修别烧），后端再拦一道，
    免得绕过前端直调 API 把坏稿烧掉。confirm 认 payload / run_scope 内的
    confirm / confirm_preflight；放行记录进 job.preflight_confirmations。
    """
    report = _preflight_blockers(job, target_segs)
    blockers = list(report.get("blockers") or [])
    if not blockers:
        return
    if not _confirm_flag(payload, scope_raw, "confirm", "confirm_preflight"):
        exc = LongformError(
            f"生成前清单有 {len(blockers)} 个拦截项，处理后再生成"
            f"（确认要跑可带 confirm_preflight=true）："
            + "；".join(blockers))
        exc.preflight_blockers = blockers          # type: ignore[attr-defined]
        exc.preflight = report                     # type: ignore[attr-defined]
        raise exc
    job.setdefault("preflight_confirmations", []).append({
        "ts": time.time(), "mode": mode_label,
        "targets": [longform_scope.seg_id(s) or int(s.get("index") or 0)
                    for s in target_segs],
        "blockers": blockers})
    job["preflight_confirmations"] = job["preflight_confirmations"][-50:]
    _event(job, f"生成前清单 {len(blockers)} 个拦截项已按 confirm 放行"
                f"（{mode_label}）：" + "；".join(blockers))


def run_job(job_id: str, payload: dict) -> dict:
    """对已有 job 按范围执行（不重排分段稿）：只跑 targets，缺锚点依赖默认拒绝。

    同 request_id 重放返回原 job（不重复计费）；活动态拒绝；未选段保持原状态；
    会重跑的目标先归档旧产物（history）再回 pending。
    """
    with longform_locks.job_mutex(job_id):
        job = load_job(job_id)
        if str(job.get("status")) in longform_plan.ACTIVE_STATUSES or job_id in _ACTIVE:
            seg_no = (job.get("progress") or {}).get("segment") or "?"
            raise LongformError(f"任务进行中（第 {seg_no} 段），等结束或先取消")
        segs = job.get("segments") or []
        longform_plan.ensure_segment_ids(segs)
        scope_raw = payload.get("run_scope") if isinstance(payload, dict) and isinstance(payload.get("run_scope"), dict) else payload
        scope_raw = scope_raw if isinstance(scope_raw, dict) else {}
        req_id = str(scope_raw.get("request_id") or "").strip()
        if req_id and req_id in (job.get("run_requests") or {}):
            return job                                   # 幂等重放：原运行不重复启动
        resolved = longform_scope.resolve(job, scope_raw)
        longform_locks.check_targets_unlocked(job, resolved["targets"], action="按范围执行")
        targets = set(resolved["targets"])
        if not targets:
            raise LongformError("没有可执行的段（范围内没有待生成/选中的分段）")
        by_id = {longform_scope.seg_id(s): s for s in segs}
        # 清单门控（run-selected/rerun-all 与主生成一致）：blocker 先拦，
        # 归档旧产物之前判——被拦时段状态/产物一概不动
        _gate_preflight(job, [by_id[s] for s in resolved["targets"] if s in by_id],
                        payload, scope_raw,
                        f"run-{resolved.get('mode') or 'selected'}")
        # 本次运行的质量放行标志：没带就清掉旧的，上一批的确认不带到新段
        if _confirm_flag(payload, scope_raw, "confirm_quality"):
            job["confirm_quality"] = True
        else:
            job.pop("confirm_quality", None)
        for sid in resolved["targets"]:
            seg = by_id.get(sid)
            if seg is None:
                continue
            if str(seg.get("status")) == "succeeded" and seg.get("video_file"):
                longform_plan._archive_segment(seg, "rerun")   # noqa: SLF001 - 同包规则函数
            seg["status"] = "pending"
            seg["error"] = ""
            seg["stale"] = False
            seg.pop("task_id", None)
        job["run_scope"] = resolved["scope"]
        job["run_attempt"] = int(job.get("run_attempt") or 0) + 1
        if req_id:
            job.setdefault("run_requests", {})[req_id] = {
                "ts": time.time(), "targets": resolved["targets"], "attempt": job["run_attempt"]}
        job["error"] = ""
        _event(job, "按范围执行：" + "、".join(f"第 {by_id[s].get('index')} 段" for s in resolved["targets"] if s in by_id))
        return _start_thread(job)


def create_job(payload: dict) -> dict:
    """建任务并启动编排。口型按驱动音切段，多参按总时长或手动切点切段。"""
    audio = payload.get("audio") if isinstance(payload.get("audio"), dict) else {}
    count = audio.get("count")
    if count is not None:
        try:
            count = int(count)
        except (TypeError, ValueError):
            count = None
    target = payload.get("target_seconds")
    if target is not None:
        try:
            target = float(target)
        except (TypeError, ValueError) as exc:
            raise LongformError("target_seconds 不是数字") from exc

    job_id = uuid.uuid4().hex
    # 配方可按 id 显式选（recipe_id），不声明时取清单第一条（既有口径不变）
    recipe_spec = recipe(str(payload.get("recipe_id") or ""))
    if not recipe_spec.get("first_workflow"):
        raise LongformError("长视频配方未配置（builtin_apps.json 缺 longform 声明）")
    whole = str(recipe_spec.get("orchestration") or "") == "whole"
    mode = audio_mode(recipe_spec)
    multi = mode != "drive" and not whole
    audio_url = str(audio.get("url") or "").strip()
    if mode == "drive" and not audio_url:
        raise LongformError("缺少驱动音频")
    total_seconds = _multi_total(payload, recipe_spec, mode, whole)
    if target is None:
        target = float(recipe_spec.get("target_seconds") or DEFAULTS["target_seconds"])
    _check_target(target, recipe_spec, whole)
    cuts = _parse_cut_points(payload.get("cut_points"))
    # 稳定分段稿（导演台/画布带 segmentId 的完整段表）：保留身份与草稿，不再让线程重排
    draft_segs = _norm_draft_segments(payload.get("segments"))
    # 带完整段表时以段表为准：cut_points 只是旧口径的切点（剧本合并后段可到 12s，不再受 target+0.5 卡）
    if multi and cuts and not draft_segs:
        _check_multi_cuts(cuts, total_seconds, recipe_spec)
    first_wf = str(payload.get("first_workflow") or recipe_spec["first_workflow"])
    if "continuation_workflows" in payload and isinstance(payload.get("continuation_workflows"), list):
        conts = [str(x).strip() for x in payload["continuation_workflows"] if str(x or "").strip()]
    else:
        conts = list(recipe_spec.get("continuation_workflows") or [])
    # 后期设置（BGM/字幕烧入/原声策略）随建 job 落盘，合并时按 job.post 合成；
    # 非法值在建 job 前明确报错，不等合并阶段才发现
    post = _norm_post(payload.get("post"))
    run_scope_raw = payload.get("run_scope")
    if run_scope_raw is not None and recipe_spec.get("orchestration") == "whole":
        raise LongformError("整曲模式（whole）不支持分段执行范围")
    if run_scope_raw is not None and not draft_segs:
        raise LongformError("run_scope 需要携带完整分段稿（segments 含 segmentId）")
    now = time.time()
    job = {
        "id": job_id,
        "title": str(payload.get("title") or "").strip()[:80] or "长视频",
        "canvas_id": str(payload.get("canvas_id") or ""),
        "node_id": str(payload.get("node_id") or ""),
        "channel_id": str(payload.get("channel_id") or ""),
        "prompt": str(payload.get("prompt") or "").strip(),
        # 逐段提示词（可选，list[str] 与段序对齐）：空项退回统一 prompt
        "segment_prompts": [str(x or "").strip() for x in (payload.get("segment_prompts") or [])]
                           if isinstance(payload.get("segment_prompts"), list) else [],
        # 导演稿段级覆盖（可选，[{index,prompt?,seed?,images?,anchor?}]）：排完段后按 1 起下标套用
        "segment_overrides": payload.get("segment_overrides")
                             if isinstance(payload.get("segment_overrides"), list) else [],
        # 手动切点（多参：总时长内段边界；口型：音频内切点，空则自动闭口/气口）
        "cut_points": cuts,
        "target_seconds": target,
        "total_seconds": total_seconds,
        "audio_mode": mode,
        "orchestration": recipe_spec.get("orchestration") or "segmented",
        "recipe_id": str(recipe_spec.get("id") or ""),
        "aspect_ratio": str(payload.get("aspect_ratio") or recipe_spec.get("aspect_ratio")
                            or DEFAULTS["aspect_ratio"]),
        "megapixels": float(payload.get("megapixels") or recipe_spec.get("megapixels")
                            or DEFAULTS["megapixels"]),
        "continuity_enabled": payload.get("continuity_enabled", True) is not False,
        "ai_continuity": not whole and payload.get("ai_continuity") is True,
        # 额外 LoRA（整条长视频共用；每段提交时塞进 payload.loras，重烧段沿用）
        "loras": _norm_job_loras(payload),
        "post": post,
        # 口型链/整曲：audio = 驱动母带；多参：audio 空，音色参考在 audios（可多条）
        "audio": {"url": audio_url if mode == "drive" else "",
                  "count": count if mode == "drive" else None,
                  # 前端已知母带时长可带入，preflight Σ段长对账用
                  **({"duration": float(audio.get("duration")
                                         or payload.get("master_seconds"))}
                     if mode == "drive" and (audio.get("duration")
                                             or payload.get("master_seconds"))
                     else {})},
        "images": _ref_items(payload.get("images")),
        "videos": _ref_items(payload.get("videos")) if multi else [],
        "audios": _ref_items(payload.get("audios")) if multi else [],
        "workflows": {"first": first_wf, "continuations": conts},
        "segments": draft_segs or [],
        "edit_revision": 0,
        "run_scope": None,
        "run_attempt": 0,
        "run_requests": {},
        "image_files": [],
        "video_files": [],
        "audio_files": [],
        "result": None,
        "error": "",
        "notes": [],
        "progress": {"stage": STATUS_LABEL["queued"], "segment": 0, "total": 0},
        "status": "queued",
        "created_at": now,
        "updated_at": now,
    }
    if draft_segs:
        longform_plan.ensure_segment_ids(job["segments"])
        longform_locks.check_whole_unlocked(job)
        if multi:
            last_end = float(job["segments"][-1]["end"])
            if abs(last_end - float(total_seconds or 0)) > 0.1:
                raise LongformError(f"分段稿末段 {last_end:.2f}s 与总时长 {total_seconds:.2f}s 对不上")
    if run_scope_raw is not None:
        resolved = longform_scope.resolve(job, run_scope_raw)
        longform_locks.check_targets_unlocked(job, resolved["targets"], action="新建并执行")
        job["run_scope"] = resolved["scope"]
        job["run_attempt"] = 1
        req_id = str((resolved["scope"] or {}).get("request_id") or "")
        if req_id:
            job["run_requests"][req_id] = {"ts": now, "targets": resolved["targets"], "attempt": 1}
        # 首次按范围执行（run-selected/rerun-all）同样过清单门控：
        # blocker 拦截不建 job，confirm 放行并记录（与主生成一致）
        by_id = {longform_scope.seg_id(s): s for s in job["segments"]}
        _gate_preflight(
            job, [by_id[s] for s in resolved["targets"] if s in by_id],
            payload, run_scope_raw,
            f"create-run-{resolved.get('mode') or 'selected'}")
    else:
        # 普通 create 同样过清单门控（以前只有带 run_scope 才查，
        # 直调 API 可绕过）：有分段稿查全稿；没稿（自动分段/整曲）用
        # 合成段查素材存在/类型、连续性模板、段长上限，confirm 放行落账
        if draft_segs:
            if longform_locks.locked_ids(job):
                job["run_scope"], gate_targets = longform_locks.default_unlocked_scope(
                    job, longform_scope.resolve, False, "所有分段均已锁定，无法启动生成")
            else:
                gate_targets = list(job["segments"])
        elif whole:
            gate_targets = [{"index": 1, "start": 0.0, "end": target,
                             "duration": target, "anchor": False,
                             "prompt": job["prompt"] or "整曲生成",
                             "images": None}]
        else:
            span = total_seconds or _master_seconds(job)
            if cuts:
                edges = [0.0] + list(cuts) + \
                    [span if span > cuts[-1] else cuts[-1] + target]
                spans = [(edges[i], edges[i + 1])
                         for i in range(len(edges) - 1)]
            else:
                est = max(2, int(-(-span // target))) if span > 0 else 2
                spans = [(i * target, (i + 1) * target)
                         for i in range(min(est, 64))]
            gate_targets = [{
                "index": i + 1, "start": start, "end": end,
                "duration": round(end - start, 3), "anchor": i > 0,
                "prompt": job["prompt"] or "自动分段生成",
                "images": None} for i, (start, end) in enumerate(spans)]
        _gate_preflight(job, gate_targets, payload, run_scope_raw, "create")
    if _confirm_flag(payload, run_scope_raw, "confirm_quality"):
        job["confirm_quality"] = True
    with _LOCK:
        _ACTIVE[job_id] = job
    _persist(job)
    threading.Thread(target=_run_job, args=(job_id,), daemon=True).start()
    return job


def resume_job(job_id: str, payload: Any = None) -> dict:
    with longform_locks.job_mutex(job_id):
        job = load_job(job_id)
        if str(job.get("status")) not in ("failed", "cancelled", "staged", "paused"):
            raise LongformError("只有失败/取消/待生成/已暂停的任务能续跑")
        longform_locks.check_whole_unlocked(job)
        if str(job.get("status")) == "staged" and longform_plan.plan_ready(job)["ready"]:
            raise LongformError("分镜都已成片，直接用「只合并成片」")
        segs = job.get("segments") or []
        longform_plan.ensure_segment_ids(segs)
        if longform_locks.locked_ids(job) and str(job.get("orchestration") or "") != "whole":
            scope, pending = longform_locks.default_unlocked_scope(
                job, longform_scope.resolve, True, "待生成分段均已锁定，无法续跑")
            _gate_preflight(job, pending, payload, None, "resume")
            job["run_scope"] = scope
            return _start_thread(job)
        pending = [s for s in segs if str(s.get("status")) != "succeeded"]
        if pending and str(job.get("orchestration") or "") != "whole":
            _gate_preflight(job, pending, payload, None, "resume")
        job["run_scope"] = None
        return _start_thread(job)


def _start_thread(job: dict) -> dict:
    """置回 queued 并拉起编排线程（resume 与重启恢复共用一条路）。"""
    job["status"] = "queued"
    job["error"] = ""
    job.pop("_cancel", None)
    job.pop("_pause", None)
    job["progress"]["stage"] = STATUS_LABEL["queued"]
    with _LOCK:
        _ACTIVE[job["id"]] = job
    _persist(job)
    threading.Thread(target=_run_job, args=(job["id"],), daemon=True).start()
    return job


def _recover_jobs() -> None:
    """进程启动时自恢复：落盘里还在中间态的 job 是重启留下的孤儿，重新拉起。

    _run_job 里 succeeded 段直接跳过；running 段先经 _harvest_segment 收割
    （gen 侧已成功的不重烧），真没产物的才重提。
    """
    if not JOBS_DIR.is_dir():
        return
    try:
        paths = sorted(JOBS_DIR.glob("*.json"),
                       key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return
    for path in paths:
        try:
            job = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if str(job.get("status")) not in ("running", "queued", "cutting",
                                          "analyzing", "merging"):
            continue
        jid = str(job.get("id") or "")
        if not jid or jid in _ACTIVE:
            continue
        _event(job, "服务重启：自动恢复编排")
        with _LOCK:
            _ACTIVE[jid] = job
        threading.Thread(target=_run_job, args=(jid,), daemon=True).start()
        diag.note("longform.recover", None, f"{jid} status={job.get('status')}")


def pause_job(job_id: str) -> dict:
    """暂停活动 job：只置 _pause 标志，编排在段间检查点落 paused。

    段内生成不强杀——当前段跑完才停（已烧的算力不浪费、锚点链不断）；
    前端看 job_summary.pause_requested 显示「暂停中，本段跑完停」。
    没有编排线程的活动态（进程重启遗留）直接落 paused，不等一个不会来的检查点。
    """
    job = load_job(job_id)
    status = str(job.get("status"))
    if status == "paused":
        return job
    if status not in longform_plan.ACTIVE_STATUSES:
        raise LongformError(
            f"只有生成中的任务能暂停（当前状态：{STATUS_LABEL.get(status, status)}）")
    job["_pause"] = True
    with _LOCK:
        alive = job_id in _ACTIVE
        if alive:
            _ACTIVE[job_id] = job
    if not alive:
        job.pop("_pause", None)
        job["status"] = "paused"
        job["error"] = ""
        job["progress"]["stage"] = STATUS_LABEL["paused"]
        _event(job, "已暂停：点「继续」从未完成的段接着生成")
    _persist(job)
    return job


def cancel_job(job_id: str) -> dict:
    job = load_job(job_id)
    if str(job.get("status")) in ("done", "failed", "cancelled", "staged"):
        return job
    job.pop("_pause", None)            # 取消清暂停：两个标志不许同时挂着
    job["_cancel"] = True
    with _LOCK:
        alive = job_id in _ACTIVE
        _ACTIVE[job_id] = job
    if not alive:
        # 没有编排线程会来响应 _cancel（线程已退/进程重启遗留）：直接落终结态，
        # 不然前端永远「生成中」点取消也没反应（12-20 实测卡住）。
        job["status"] = "cancelled"
        job["error"] = "已取消"
        job["progress"]["stage"] = STATUS_LABEL["cancelled"]
        _mark_segment_error(job, "已取消")
        _deactivate(job_id)
    _persist(job)
    return job


def list_jobs(limit: int = 20) -> list[dict]:
    out: list[dict] = []
    if JOBS_DIR.is_dir():
        try:
            paths = sorted(JOBS_DIR.glob("*.json"),
                           key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            return out
        for path in paths[:max(1, int(limit))]:
            try:
                out.append(job_summary(json.loads(path.read_text(encoding="utf-8")), with_live=False))
            except (OSError, json.JSONDecodeError):
                continue
    return out


# --------------------------------------------------------------------------- #
# 导演台接口（画布节点侧直接调）：排分镜 / 改稿 / 单段重烧 / 只合并
# --------------------------------------------------------------------------- #

def _plan_multi(payload: dict, recipe_spec: dict, target: float, cuts: list[float]) -> dict:
    """多参生视频排分镜：total_seconds 定总长；有切点按切点，否则按目标段长均分。"""
    try:
        total = float(payload.get("total_seconds") or 0)
    except (TypeError, ValueError) as exc:
        raise LongformError("total_seconds 不是数字") from exc
    if total <= 0:
        raise LongformError("多参生视频缺少总时长（total_seconds）")
    lo = float(recipe_spec.get("total_seconds_min") or 1)
    hi = float(recipe_spec.get("total_seconds_max") or 120)
    if not (lo <= total <= hi):
        raise LongformError(f"多参总时长要在 {lo:.0f}-{hi:.0f}s 之间")
    if cuts:
        segs = _check_multi_cuts(cuts, total, recipe_spec)
        longform_plan.ensure_segment_ids(segs)
        return {"duration": total, "segments": segs, "mode": "cuts",
                "notes": ["手动切点：" + "、".join(f"{c:.2f}s" for c in cuts)]}
    segs = split_duration(total, target)
    longform_plan.ensure_segment_ids(segs)
    return {"duration": total, "segments": segs, "mode": "duration",
            "notes": [f"按总时长 {total:.2f}s 均分 {len(segs)} 段（目标 ≤{target:.1f}s/段）"]}


def _plan_script_job(payload: dict, recipe_spec: dict, target: float,
                     cuts: list[float]) -> Optional[dict]:
    """payload.script 规则分镜（多参且无手动切点才走）；无剧本/不适用返回 None。

    抽到镜头表 → 段表（带自包含段词）；抽不到 → 均分兜底 + `need_ai`（路由决定调 AI）。
    """
    if audio_mode(recipe_spec) == "drive" or cuts:
        return None
    script = str(payload.get("script") or "").strip()
    if not script:
        return None
    total_raw = payload.get("total_seconds")
    try:
        script_total = float(total_raw) if total_raw not in (None, "") else None
    except (TypeError, ValueError) as exc:
        raise LongformError("total_seconds 不是数字") from exc
    # 剧本分镜的单段规划上限：按 target×1.5 给合并空间（默认 8→12s），仅在配方显式声明上限时收紧
    rec_max = float(recipe_spec.get("target_seconds_max") or 0.0)
    max_len = max(float(target) + 0.5, float(target) * 1.5)
    max_len = min(max_len, rec_max) if rec_max > 0 else max_len
    try:
        planned = longform_script.plan_from_script(
            script, total=script_total, target=target, max_len=max_len)
    except longform_script.ScriptError as exc:
        raise LongformError(str(exc)) from exc
    if planned.get("segments"):
        duration = float(planned.get("duration") or 0)
        lo = float(recipe_spec.get("total_seconds_min") or 1)
        hi = float(recipe_spec.get("total_seconds_max") or 120)
        if not (lo - 1e-6 <= duration <= hi + 1e-6):
            raise LongformError(f"剧本总时长 {duration:.1f}s 超出范围 {lo:.0f}-{hi:.0f}s")
        segs = planned["segments"]
        longform_plan.ensure_segment_ids(segs)
        return {"duration": duration, "segments": segs, "mode": planned.get("mode") or "script",
                "notes": list(planned.get("notes") or []),
                "global_prompt": planned.get("global_prompt") or "",
                "overview": planned.get("overview") or "",
                "negative": planned.get("negative") or "",
                "refs": planned.get("refs") or {}}
    fb = _plan_multi(payload, recipe_spec, target, cuts)
    fb["need_ai"] = True
    fb["notes"] = list(fb.get("notes") or []) + ["提示词里没识别到镜头表：可让 AI 拆分镜"]
    return fb


def plan_job(payload: dict) -> dict:
    """排分镜（不建 job、不烧卡）：类型由 recipe_id 决定（drive 口型 / condition 多参）。

    多参带 `script`（统一提示词/导演稿）且没手动切点时先按剧本排（时间码镜头表 >
    镜头条目）；抽不到镜头表回退均分并标 `need_ai`，由路由决定调 AI 拆分镜。
    """
    payload = payload if isinstance(payload, dict) else {}
    recipe_spec = recipe(str(payload.get("recipe_id") or ""))
    target_raw = payload.get("target_seconds")
    try:
        target = (float(target_raw) if target_raw not in (None, "")
                  else float(recipe_spec.get("target_seconds") or DEFAULTS["target_seconds"]))
    except (TypeError, ValueError) as exc:
        raise LongformError("target_seconds 不是数字") from exc
    _check_target(target, recipe_spec, str(recipe_spec.get("orchestration") or "") == "whole")
    cuts = _parse_cut_points(payload.get("cut_points"))
    script_out = _plan_script_job(payload, recipe_spec, target, cuts)
    if script_out is not None:
        return script_out
    if audio_mode(recipe_spec) != "drive":
        return _plan_multi(payload, recipe_spec, target, cuts)
    audio = payload.get("audio") if isinstance(payload.get("audio"), dict) else {}
    url = str(audio.get("url") or "").strip()
    if not url:
        raise LongformError("缺少驱动音频")
    if _node_ref_id(url):
        url = _CanvasRefs(str(payload.get("canvas_id") or "")).url(url, "audio")
    song_path = _ref_path({"url": url})
    if cuts:
        duration = _audio_seconds(song_path, {})
        if duration <= 0:
            raise LongformError("音频解不开（换个格式，或用 ffmpeg 转一下）")
        segs = _check_multi_cuts(cuts, duration, recipe_spec)
        longform_plan.ensure_segment_ids(segs)
        return {"duration": duration, "segments": segs, "mode": "cuts",
                "notes": ["手动切点：" + "、".join(f"{c:.2f}s" for c in cuts)]}
    count = audio.get("count")
    try:
        count = int(count) if count not in (None, "") else None
    except (TypeError, ValueError):
        count = None
    analysis = audio_segment.analyze(
        song_path, max_sec=target + 0.5, target_sec=target,
        count=count, with_peaks=False)
    if analysis is None:
        raise LongformError("音频解不开（换个格式，或用 ffmpeg 转一下）")
    segs = [{"index": i + 1, "start": float(s["start"]), "end": float(s["end"]),
             "duration": round(float(s["end"]) - float(s["start"]), 3),
             "status": "pending", "seed": -1, "prompt": "", "images": None}
            for i, s in enumerate(analysis.get("segments") or [])]
    longform_plan.ensure_segment_ids(segs)
    return {"duration": float(analysis.get("duration") or 0), "segments": segs,
            "mode": str(analysis.get("mode") or ""),
            "notes": list(analysis.get("notes") or [])}


def _patch_is_post_only(patch: dict) -> bool:
    """PATCH 是否只动后期输入（post / 段 dialogue·audio_ref 绑定）。

    这类改动不影响已生成段：不走 apply_edit（它会把有 pending 段的 job
    打回 staged 并清 result），直接落账。"""
    if not set(patch) <= {"post", "segment_overrides"}:
        return False
    overrides = patch.get("segment_overrides")
    if overrides is None:
        return True
    if not isinstance(overrides, list):
        return False
    allowed = {"index", "segmentId", "dialogue", "audio_ref", "audioRef"}
    return all(isinstance(o, dict) and set(o) <= allowed for o in overrides)


def _save_post(job: dict, post: dict) -> bool:
    """job.post 落账（变了才记事件）；合并进行中拒绝改（防读到一半换设置）。"""
    if str(job.get("status")) == "merging":
        raise LongformError("正在合并成片，后期设置等合并结束再改")
    if _summary_post(job) == post and job.get("post") is not None:
        _persist(job)
        return False
    job["post"] = post
    _event(job, "后期设置已更新（BGM/字幕/原声策略，合并时生效）")
    return True


def set_post(job_id: str, payload: dict) -> dict:
    """单独更新后期设置：payload 认 {post: {...}} 或 post 本体。

    只改 job.post，不重置段、不清 result；生成中可改（合并阶段读最新值），
    正在合并时拒绝。"""
    job = load_job(job_id)
    raw = payload.get("post") if isinstance(payload, dict) \
        and "post" in payload else payload
    _save_post(job, _norm_post(raw))
    return job


def set_segment_locks(job_id: str, payload: dict) -> dict:
    with longform_locks.job_mutex(job_id):
        job = load_job(job_id)
        if str(job.get("status")) in longform_plan.ACTIVE_STATUSES or job_id in _ACTIVE:
            raise LongformError("任务进行中，等结束或先取消再变更锁定状态")
        longform_plan.ensure_segment_ids(job.get("segments") or [])
        body = payload if isinstance(payload, dict) else {}
        if longform_locks.apply_lock_command(
                job, body.get("segment_ids"), body.get("locked"),
                expected_revision=body.get("expected_revision")):
            verb = "锁定" if body.get("locked") else "解锁"
            _event(job, f"分镜{verb}：" + "、".join(str(x) for x in body.get("segment_ids") or []))
        return job


def edit_job(job_id: str, patch: dict) -> dict:
    with longform_locks.job_mutex(job_id):
        job = load_job(job_id)
        patch = patch if isinstance(patch, dict) else {}
        post_only = _patch_is_post_only(patch)
        res, seg_changed, post = longform_locks.run_locked_edit(
            job, patch, post_only=post_only,
            apply_plan_fn=lambda j, p: longform_profile.edit(j, p, recipe, longform_plan.apply_edit),
            apply_post_fields_fn=_apply_segment_post_fields,
            norm_post_fn=_norm_post,
        )
        if post_only:
            if post is not None:
                _save_post(job, post)
            elif seg_changed:
                _event(job, "段对白/对白音频绑定已更新（合并后期生效）")
            else:
                _persist(job)
            return job
        if not res.get("changed") and not seg_changed and post is None:
            _persist(job)
            return job
        bits = [lbl + " " + "、".join(str(i) for i in res[k])
                for k, lbl in (("edited", "改段"), ("reset", "重排段"), ("dropped", "移除段"), ("stale", "锚点过期"))
                if res.get(k)]
        _event(job, "导演稿已更新" + ("：" + "；".join(bits) if bits else ""))
        return job


def rerun_segment(job_id: str, index: int, cascade: bool = False, payload: Any = None) -> dict:
    with longform_locks.job_mutex(job_id):
        job = load_job(job_id)
        if str(job.get("status")) in longform_plan.ACTIVE_STATUSES or job_id in _ACTIVE:
            raise LongformError("任务进行中，等结束或先取消再重烧")
        longform_locks.check_whole_unlocked(job)
        segs = job.get("segments") or []
        longform_plan.ensure_segment_ids(segs)
        idx = int(index)
        pos = next((i for i, s in enumerate(segs) if int(s.get("index") or i + 1) == idx), None)
        if pos is None:
            raise LongformError(f"没有第 {idx} 段")
        targets = segs[pos:] if cascade else segs[pos:pos + 1]
        target_ids = [longform_scope.seg_id(s) for s in targets]
        longform_locks.check_targets_unlocked(job, target_ids, action="级联重烧" if cascade else "重烧")
        if pos > 0 and segment_uses_anchor(job, segs[pos], idx):
            prev = segs[pos - 1]
            if str(prev.get("status")) != "succeeded" or not prev.get("video_file"):
                prev_id = longform_scope.seg_id(prev)
                if longform_locks.is_locked(prev):
                    longform_locks.raise_locked([prev_id], f"必需前置段已锁定且缺少成片（{prev_id}），无法重烧第 {idx} 段")
                prev_idx = int(prev.get("index") or pos)
                exc = LongformError(f"第 {idx} 段要锚点接续第 {prev_idx} 段，但第 {prev_idx} 段还没有成片")
                exc.missing_dependencies = [prev_id]  # type: ignore[attr-defined]
                raise exc
        _gate_preflight(job, list(targets), payload, None, "rerun-cascade" if cascade else "rerun")
        res = longform_plan.rerun_targets(job, index, cascade=bool(cascade))
        job["run_scope"] = {"mode": "selected", "segment_ids": target_ids, "requested_ids": target_ids,
                            "targets": target_ids, "include_dependencies": False, "merge_when_ready": True, "request_id": ""}
        job["run_attempt"] = int(job.get("run_attempt") or 0) + 1
        _event(job, "重烧：" + "、".join(f"第 {i} 段" for i in res["rerun"]))
        return _start_thread(job)


def merge_job(job_id: str, post: Any = None,
              confirm_quality: bool = False) -> dict:
    """只合并成片：所有段都 succeeded 时重新对齐拼接 + 铺原曲（不重跑生成）。

    post 非 None 时先更新后期设置再合并（前端合并请求直接带最新 post，
    不依赖防抖的 /post 同步先到）；post 非法明确报错不启动合并。
    合并门：有未确认质量警告（black/dark_shift）或锚点过期段（stale）
    先拦截并返回清单，confirm_quality=true 放行并落账（同口径）。"""
    job = load_job(job_id)
    if str(job.get("status")) in longform_plan.ACTIVE_STATUSES:
        raise LongformError("任务进行中，等当前任务结束再合并")
    if post is not None:
        _save_post(job, _norm_post(post))
    ready = longform_plan.plan_ready(job)
    if not ready["ready"]:
        pend = "、".join(str(i) for i in ready["pending"])
        raise LongformError(f"还有 {len(ready['pending'])} 段没成片（第 {pend} 段），先重烧或续跑再合并")
    if _truthy(confirm_quality):
        job["confirm_quality"] = True
    blocked = _merge_gate_blocked(job)
    if blocked:
        exc = LongformError(
            f"合并门有 {len(blocked)} 条未确认项（质量警告/锚点过期），"
            "先看段成片再合并（确认无误可带 confirm_quality=true 放行）："
            + "；".join(f"第 {w['index']} 段 {w['type']}：{w['message']}"
                        for w in blocked))
        exc.quality_warnings = blocked             # type: ignore[attr-defined]
        exc.stale_segments = [w for w in blocked   # type: ignore[attr-defined]
                              if w.get("type") == "stale"]
        raise exc
    _event(job, "只合并成片（源段成片都在，不重跑生成）")
    job["_merge_only"] = True
    return _start_thread(job)


def _find_segment(job: dict, seg_ref: str) -> dict:
    """seg_ref（稳定 segmentId 或 1 起段号）→ 段 dict；找不到明确报错。"""
    segs = job.get("segments") or []
    longform_plan.ensure_segment_ids(segs)
    ref = str(seg_ref or "").strip()
    for seg in segs:
        if ref and str(seg.get("segmentId") or "") == ref:
            return seg
    try:
        idx = int(ref)
    except ValueError as exc:
        raise LongformError(f"段号无效：{seg_ref}") from exc
    if idx < 1 or idx > len(segs):
        raise LongformError(f"段号超出范围：{idx}")
    return segs[idx - 1]


def switch_version(job_id: str, seg_ref: str, video_file: str) -> dict:
    """把某段的当前成片切到历史版本（不重烧；整片要重新合并才含所选版本）。"""
    with longform_locks.job_mutex(job_id):
        job = load_job(job_id)
        if str(job.get("status")) in longform_plan.ACTIVE_STATUSES or job_id in _ACTIVE:
            raise LongformError("任务进行中：等结束或先取消再切换版本")
        seg = _find_segment(job, seg_ref)
        if longform_locks.is_locked(seg):
            longform_locks.raise_locked(
                [longform_scope.seg_id(seg)],
                f"第 {seg.get('index', '?')} 段已锁定，禁止切换成片版本")
        try:
            changed = longform_plan.switch_version(seg, video_file)
        except ValueError as exc:
            raise LongformError(str(exc)) from exc
        if changed:
            if not isinstance(seg.get("quality"), dict):
                _attach_segment_quality(job, seg)   # 旧版没留质量账目才重抽
            else:
                # 恢复的亮度账目按当前上一段重判 dark_shift（black/confirmed 保留）
                prev_mean = _prev_brightness(job, seg)
                if prev_mean is not None:
                    longform_quality.refresh_shift(seg, prev_mean)
            # 换了上一段的成片 → 下游用旧锚点生成的段要亮 stale（需复核）
            longform_plan.refresh_stale(job)
            longform_locks.bump_revision(job)
            _event(job, f"第 {seg.get('index', '?')} 段切换成片版本：{video_file}")
        return job


def _qc_ref_urls(job: dict, seg: dict) -> list[str]:
    """AI 质检参考图 URL：段 image_files 优先，无则 job image_files，最多 3 张。

    image_files 存的是 ComfyUI input 裸文件名，prompt_materials 只认
    /assets/... 与 /api/view?...，裸名转 /api/view?type=input 再送。
    ref_mode=none 的段本就没带参考图，不回退共享图冒充。
    """
    if str(seg.get("ref_mode") or "") == "none":
        return []
    names = list(seg.get("image_files") or job.get("image_files") or [])
    urls: list[str] = []
    for item in names:
        if isinstance(item, dict):
            item = (item.get("url") or item.get("name")
                    or item.get("filename") or "")
        name = str(item or "").strip()
        if not name:
            continue
        if name.startswith(("/", "http://", "https://", "data:")):
            urls.append(name)
        else:
            urls.append("/api/view?filename="
                        + urllib.parse.quote(name) + "&type=input")
        if len(urls) >= longform_ai_qc.MAX_REF_IMAGES:
            break
    return urls


async def ai_qc_segment(job_id: str, seg_ref: str,
                        payload: Optional[dict] = None) -> dict:
    """单段 AI 质检：抽帧 + 参考图送已配 vision，结果落 segment.ai_qc。

    seg_ref 认 segmentId 或段号；payload 可带 provider/model 指定助手。
    无成片/未配 AI/模型不能看图明确报错（LongformError → 路由 400）。
    活动态拒绝（与切版同一道闸，避免与编排线程抢写同一份 job 账目）。
    """
    payload = payload if isinstance(payload, dict) else {}
    job = load_job(job_id)
    if str(job.get("status")) in longform_plan.ACTIVE_STATUSES or job_id in _ACTIVE:
        raise LongformError("任务进行中：等结束或先取消再 AI 质检")
    seg = _find_segment(job, seg_ref)
    index = seg.get("index", "?")
    if not seg.get("video_file"):
        raise LongformError(f"第 {index} 段还没有成片，先生成这一段再 AI 质检")
    path = _segment_local_video(seg)
    if path is None or not path.is_file():
        raise LongformError(
            f"第 {index} 段成片文件读不到（{seg.get('video_file')}），"
            "无法抽帧质检")
    segs = job.get("segments") or []
    pos = next((i for i, s in enumerate(segs) if s is seg), 0)
    legacy = job.get("segment_prompts") or []
    prompt = (str(seg.get("prompt") or "").strip()
              or (str(legacy[pos] or "").strip() if pos < len(legacy) else "")
              or str(job.get("prompt") or "").strip())
    try:
        qc = await longform_ai_qc.check_segment(
            path, prompt=prompt,
            dialogue="\n".join(_seg_dialogue_lines(seg)),
            ref_urls=_qc_ref_urls(job, seg),
            duration=seg.get("produced_seconds") or seg.get("duration"),
            provider=str(payload.get("provider") or ""),
            model=str(payload.get("model") or ""))
    except longform_ai_qc.AiQcUnavailable as exc:
        raise LongformError(str(exc)) from exc
    seg["ai_qc"] = qc
    _event(job, f"第 {index} 段 AI 质检：{qc.get('verdict')}"
                f"（{qc.get('score')} 分，{qc.get('model') or 'AI'}）")
    return job


# --------------------------------------------------------------------------- #
# 导出：分镜清单（md/json）与字幕（srt）——只读 job 账目，不碰生成
# --------------------------------------------------------------------------- #

def _seg_dialogue_lines(seg: dict) -> list[str]:
    """一段的台词行（「说话人：台词」）：优先段 dialogue 字段，
    没有再从段 prompt 里抽台词（角色：台词 / 引号台词），画面描述不进字幕。
    解析口径在 longform_post（导出/烧入/preflight 同一份）。"""
    return [longform_post.format_entry(e)
            for e in longform_post.segment_dialogue_entries(seg)]


def _ref_names(items: Any) -> list[str]:
    """素材条目 → 名字列表（字符串原样，对象取 url/name/filename）。"""
    out: list[str] = []
    if isinstance(items, (str, dict)):
        items = [items]
    for item in items or []:
        if isinstance(item, dict):
            name = str(item.get("url") or item.get("name")
                       or item.get("filename") or item.get("file") or "").strip()
        else:
            name = str(item or "").strip()
        if name:
            out.append(name)
    return out


def _export_rows(job: dict) -> list[dict]:
    """导出共用段行：md/json/srt 同一份口径（段号/起止/提示词/台词/素材/状态）。"""
    rows: list[dict] = []
    cursor = 0.0
    for i, seg in enumerate(job.get("segments") or []):
        if not isinstance(seg, dict):
            continue
        duration = float(seg.get("duration") or 0)
        start = seg.get("start")
        start = float(start) if start is not None else cursor
        end = seg.get("end")
        end = float(end) if end is not None else start + duration
        if end <= start:
            end = start + (duration if duration > 0 else 1.0)
        cursor = end
        images = (_ref_names(seg.get("images")) or _ref_names(seg.get("image_files"))
                  or _ref_names(job.get("images")))
        if str(seg.get("ref_mode") or "") == "none":
            images = []
        audios = (_ref_names(seg.get("audios"))
                  or _ref_names(_seg_audio_ref(seg) or seg.get("audio_file"))
                  or _ref_names(job.get("audios")))
        rows.append({
            "index": int(seg.get("index") or i + 1),
            "start": round(start, 3), "end": round(end, 3),
            "duration": round(duration or (end - start), 3),
            "prompt": str(seg.get("prompt") or ""),
            "dialogue": "\n".join(_seg_dialogue_lines(seg)),
            "images": images,
            "videos": _ref_names(seg.get("videos")) or _ref_names(job.get("videos")),
            "audios": audios,
            "status": str(seg.get("status") or "pending"),
            "video_file": str(seg.get("video_file") or ""),
            "error": str(seg.get("error") or ""),
        })
    return rows


def _export_cues(rows: list[dict], speaker_prefix: bool) -> list[dict]:
    """导出字幕 cues：与合并烧入共用 build_cues（单句占满段、多句按 est 分布）。"""
    cues = longform_post.build_cues(rows, speaker_prefix=speaker_prefix)
    if not cues:
        raise LongformError(
            "这条任务没有台词，导不出字幕：先在分镜里写台词"
            "（段 dialogue，或提示词里写「角色：台词」）再导出")
    return cues


def _export_srt(job: dict, rows: list[dict],
                speaker_prefix: bool = True) -> str:
    # SRT 既有口径带说话人前缀（「林晚：你好呀」），缺省保持不变
    return studio_post.render_srt(_export_cues(rows, speaker_prefix))


def _export_ass(job: dict, rows: list[dict], style: str,
                speaker_prefix: bool) -> str:
    from .studio_store import StudioError

    try:
        style_key = studio_post.normalize_style(style)
    except StudioError as exc:
        raise LongformError(str(exc)) from exc
    return studio_post.render_ass(_export_cues(rows, speaker_prefix),
                                  style_key)


def _export_md(job: dict, rows: list[dict]) -> str:
    title = str(job.get("title") or "长视频")
    status = str(job.get("status") or "")
    total = round(sum(r["duration"] for r in rows), 3)
    lines = [f"# {title} · 分镜清单", "",
             f"- 状态：{STATUS_LABEL.get(status, status)}",
             f"- 分段：{len(rows)} 段 · 总长 {total:g}s"]
    if job.get("prompt"):
        lines += ["", "## 统一提示词", "", str(job["prompt"])]
    lines += ["", "## 分段", ""]
    for r in rows:
        mats = []
        if r["images"]:
            mats.append("参考图：" + "、".join(r["images"]))
        if r["videos"]:
            mats.append("参考视频：" + "、".join(r["videos"]))
        if r["audios"]:
            mats.append("参考音频：" + "、".join(r["audios"]))
        lines.append(f"### 第 {r['index']} 段（{r['start']:g}–{r['end']:g}s · "
                     f"{r['duration']:g}s · {r['status']}）")
        lines.append("")
        lines.append(f"- 提示词：{r['prompt'] or '（无）'}")
        if r["dialogue"]:
            lines.append("- 台词：" + r["dialogue"].replace("\n", " / "))
        lines.append("- 素材：" + ("；".join(mats) if mats else "（无）"))
        if r["video_file"]:
            lines.append(f"- 成片：{r['video_file']}")
        if r["error"]:
            lines.append(f"- 错误：{r['error']}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def export_job(job: dict, fmt: str, style: str | None = None,
               speaker_prefix: bool | None = None) -> tuple[str, str, str]:
    """导出一条 job：返回 (文件名, 内容, media_type)。fmt=srt|ass|md|json。

    ASS 的 style/speaker_prefix 缺省取 job.post 的字幕设置（与烧入同口径）；
    SRT 缺省带说话人前缀（既有口径），显式传 speaker_prefix 可关。
    文件名带中文标题（路由层做 RFC 5987 编码）；标题里的路径符/控制字符
    在这里先洗掉，文件名不许带目录成分。
    """
    fmt = str(fmt or "").strip().lower()
    if fmt not in ("srt", "ass", "md", "json"):
        raise LongformError(f"导出格式「{fmt}」不合法，可选：srt/ass/md/json")
    rows = _export_rows(job)
    title = re.sub(r"[\\/:*?\"<>|\x00-\x1f]+", " ",
                   str(job.get("title") or "长视频")).strip()[:40] or "长视频"
    short = str(job.get("id") or "")[:8]
    if fmt == "srt":
        prefix = True if speaker_prefix is None else bool(speaker_prefix)
        return f"{title}-{short}-字幕.srt", \
            _export_srt(job, rows, speaker_prefix=prefix), \
            "application/x-subrip; charset=utf-8"
    if fmt == "ass":
        post = _summary_post(job)
        style_key = style or post["subtitle"]["style"]
        prefix = bool(post["subtitle"]["speaker_prefix"]) \
            if speaker_prefix is None else bool(speaker_prefix)
        return f"{title}-{short}-字幕.ass", \
            _export_ass(job, rows, style_key, prefix), \
            "text/x-ssa; charset=utf-8"
    if fmt == "md":
        return f"{title}-{short}-分镜清单.md", _export_md(job, rows), \
            "text/markdown; charset=utf-8"
    doc = {"id": job.get("id"), "title": job.get("title"),
           "status": job.get("status"),
           "status_label": STATUS_LABEL.get(str(job.get("status")),
                                            str(job.get("status"))),
           "prompt": job.get("prompt") or "",
           "total_seconds": job.get("total_seconds"),
           "megapixels": job.get("megapixels"),
           "audio_mode": job.get("audio_mode") or job_audio_mode(job),
           "refs": {"images": _ref_names(job.get("images")),
                    "videos": _ref_names(job.get("videos")),
                    "audios": _ref_names(job.get("audios"))},
           "segments": rows,
           "post": _summary_post(job),
           "result": job.get("result"),
           "created_at": job.get("created_at"),
           "updated_at": job.get("updated_at")}
    return f"{title}-{short}-分镜清单.json", \
        json.dumps(doc, ensure_ascii=False, indent=2) + "\n", \
        "application/json; charset=utf-8"
