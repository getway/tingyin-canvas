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
import re
import shutil
import subprocess
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from . import anchor_overlap, audio_segment, config, diag, media, media_tools
from .h3_engine import timing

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
    "done": "完成",
    "failed": "失败",
    "cancelled": "已取消",
}
# 整曲模式的分块阶段复用 analyzing（读音频实长换算 chunks）与 running（单次生成），
# merging 跳过（产物音轨已连续）；阶段文案不区分模式，job.notes 里有明细。

_ACTIVE: dict[str, dict] = {}
_LOCK = threading.Lock()


class LongformError(Exception):
    """给路由转 400/404 的人话错误。"""


# --------------------------------------------------------------------------- #
# 纯函数（test_core 锁这里）
# --------------------------------------------------------------------------- #

def align_plan(segments: list[dict], fps: int = 24) -> dict:
    """对齐合并的账目（纯函数）：每段裁多少、成片总长、音轨窗。

    输入 segments：已完成段（start/end 为原曲绝对秒；produced_seconds 出片实测；
    video_file 产物名）。规则：
      * 视频逐段裁到 min(出片, 驱动音长)——出片尾部是网格静音垫，裁掉段界才不空拍；
      * 出片短于驱动音（引擎裁帧等）按出片长对齐，不拉长；
      * 音轨窗 = [首段 start, 末段 end]，合并后直铺原曲（唱歌音轨必须连续）。
    """
    fps = max(1, int(fps or 24))
    clips: list[dict] = []
    for seg in segments:
        drive = max(0.0, float(seg.get("end", 0)) - float(seg.get("start", 0)))
        produced = seg.get("produced_seconds")
        trim_to = min(float(produced), drive) if produced else drive
        trim_to = max(1, round(trim_to * fps)) / fps     # 整帧对齐
        clips.append({"index": int(seg.get("index", len(clips) + 1)),
                      "trim_to": round(trim_to, 6),
                      "video_file": str(seg.get("video_file") or "")})
    video_seconds = round(sum(c["trim_to"] for c in clips), 6)
    audio_from = float(segments[0].get("start", 0)) if segments else 0.0
    audio_to = float(segments[-1].get("end", 0)) if segments else 0.0
    return {"clips": clips, "video_seconds": video_seconds,
            "audio_from": round(audio_from, 3), "audio_to": round(audio_to, 3)}


def job_summary(job: dict) -> dict:
    """给前端/外部脚本的 job 视图：只留语义字段。"""
    return {
        "id": job.get("id"),
        "status": job.get("status"),
        "status_label": STATUS_LABEL.get(str(job.get("status")), str(job.get("status"))),
        "title": job.get("title"),
        "canvas_id": job.get("canvas_id"),
        "node_id": job.get("node_id"),
        "progress": job.get("progress"),
        "audio": job.get("audio"),
        "target_seconds": job.get("target_seconds"),
        "segments": job.get("segments"),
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
        frames = timing.frames_for(min(want, timing.MAX_SECONDS))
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


# --------------------------------------------------------------------------- #
# 提交与等待（复用 gen_api.submit legacy 通道）
# --------------------------------------------------------------------------- #

def _param_names(workflow: str) -> dict[str, str]:
    """模板 request.params 里的参数声明名（prompt/aspect_ratio/megapixels/duration/seed）。

    值带 var（如 duration → duration_seconds）：按 var 认语义再回映射声明名，
    模板参数改名时这里跟着目录走，编排代码不写死键名。
    """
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
    missing = [k for k in wanted if k not in out]
    if missing:
        raise LongformError(f"模板 {workflow} 缺参数声明：{'、'.join(missing)}")
    return out


def _submit_segment(job: dict, seg: dict, index: int, total: int,
                    audio_file: str, image_files: list[str], context_file: str,
                    on_event: Callable[[str], None]) -> None:
    """提交一段（gen_api.submit legacy）。阻塞到出片，seg 上记产物与账目。

    与 12-06 手工验证链路逐项一致：
      * refs 全传 input comfy 文件名（LoadImage/LoadAudio 只认它，URL 会 Invalid file）；
      * 组装走 resource_spec.build_request（画布 compose 同一份代码），refs 按
        契约槽填进工作流图——legacy 通道不吃裸 refs，缺这步就报
        「缺少必填参数 drive_audio」（首跑实测）；
      * 补偿（132 落格、9110 merged 音频）由提交链路 anchor_overlap 自动做。
    """
    from . import gen_api, resource_spec

    plan_t = template_for_segment(job["workflows"]["first"],
                                  job["workflows"]["continuations"], index)
    workflow = str(plan_t["workflow"])
    # 参数键 = 目录 request.params 的声明名（不同模板可能不同，不写死）：
    # 时长找「落点带 value 且变量语义是秒」的那项；提示词/比例/像素/种子按名匹配。
    decl = _param_names(workflow)
    # 空 prompt 的兜底从配方声明读（h3-song 的口型强化文案），配方没声明再落通用句
    fallback_prompt = str(recipe().get("default_prompt") or "").strip() \
        or "保持人物自然演唱，画面稳定连贯"
    values: dict[str, Any] = {
        decl["prompt"]: (str(job.get("prompt") or "").strip()
                         or fallback_prompt),
        decl["aspect_ratio"]: str(job.get("aspect_ratio") or DEFAULTS["aspect_ratio"]),
        decl["megapixels"]: float(job.get("megapixels") or DEFAULTS["megapixels"]),
        decl["duration"]: round(float(seg.get("duration")
                                      or DEFAULTS["target_seconds"]), 3),
        decl["seed"]: int(seg.get("seed") or -1),
    }
    refs: dict[str, list[str]] = {"images": list(image_files),
                                  "videos": ([context_file] if context_file else []),
                                  "audios": [audio_file]}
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
    on_event(f"提交第 {index}/{total} 段（{workflow.rsplit('/', 1)[-1]}，"
             f"{values[decl['duration']]:.2f}s）")
    reply = gen_api.submit(payload)
    task_id = str(reply.get("task_id") or "")
    if not task_id:
        raise LongformError(f"第 {index} 段提交失败：没有 task_id")
    seg["task_id"] = task_id
    seg["status"] = "running"
    seg["workflow"] = workflow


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
    import shutil
    ff = shutil.which("ffmpeg")
    if not ff:
        raise LongformError("找不到 ffmpeg（合并成片需要）")
    return ff


def _run_ff(cmd: list[str], timeout: int) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, timeout=timeout)


def _ffprobe_seconds(path: Path) -> float:
    try:
        proc = _run_ff(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "default=nw=1:nk=1", str(path)], 60)
    except (OSError, subprocess.SubprocessError):
        return 0.0
    try:
        return float((proc.stdout or b"").decode("utf-8", "ignore").strip())
    except ValueError:
        return 0.0


def _trim_video(ff: str, src: Path, dst: Path, trim_to: float) -> bool:
    """视频+音轨同步裁到 trim_to（整帧收口；routes_canvas_tools._normalize 同手法）。"""
    proc = _run_ff(
        [ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
         "-vf", f"trim=duration={trim_to:.6f}",
         "-af", f"atrim=0:{trim_to:.6f},asetpts=N/SR/TB",
         "-t", f"{trim_to:.6f}",
         "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
         "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
         str(dst)], 300)
    return proc.returncode == 0 and dst.is_file() and dst.stat().st_size > 1024


def _concat_videos(ff: str, clips: list[Path], dst: Path) -> bool:
    """concat 滤镜硬接：一进一出连续时间轴，接缝不顿（routes_canvas_tools._concat 同手法）。"""
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y"]
    for p in clips:
        cmd += ["-i", str(p)]
    n = len(clips)
    chain = "".join(f"[{i}:v][{i}:a]" for i in range(n)) + f"concat=n={n}:v=1:a=1[v][a]"
    proc = _run_ff(
        cmd + ["-filter_complex", chain, "-map", "[v]", "-map", "[a]",
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2", str(dst)], 600)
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
         str(dst)], 600)
    return proc.returncode == 0 and dst.is_file() and dst.stat().st_size > 1024


# --------------------------------------------------------------------------- #
# 编排线程体
# --------------------------------------------------------------------------- #

def _event(job: dict, note: str) -> None:
    job.setdefault("notes", []).append({"ts": time.time(), "note": note})
    job["notes"] = job["notes"][-200:]
    _persist(job)


def _run_job(job_id: str) -> None:
    job = load_job(job_id)
    try:
        if str(job.get("orchestration") or "") == "whole":
            # 整曲模式（配方 orchestration=whole，如 Continuum）：
            # 不分段不切盘不合并——读音频实长 → 一次整曲提交 → 产物直接转存
            _stage_whole_submit(job)
            _check_cancel(job)
            _stage_whole_collect(job)
        else:
            _stage_analyze_cut(job)
            _check_cancel(job)
            _stage_generate(job)
            _check_cancel(job)
            _stage_merge(job)
        job["status"] = "done"
        job["progress"]["stage"] = STATUS_LABEL["done"]
        _persist(job)
        _deactivate(job_id)
    except LongformError as exc:
        job["status"] = "cancelled" if job.get("_cancel") else "failed"
        job["error"] = str(exc)
        job["progress"]["stage"] = STATUS_LABEL[job["status"]]
        _persist(job)
        _deactivate(job_id)
    except Exception as exc:  # noqa: BLE001 - 线程顶：任何意外都落盘成 failed
        diag.note("longform.run", exc, job_id)
        job["status"] = "failed"
        job["error"] = f"{type(exc).__name__}: {exc}"
        job["trace"] = traceback.format_exc()[-2000:]
        job["progress"]["stage"] = STATUS_LABEL["failed"]
        _persist(job)
        _deactivate(job_id)


def _check_cancel(job: dict) -> None:
    if job.get("_cancel"):
        raise LongformError("已取消")


def _deactivate(job_id: str) -> None:
    with _LOCK:
        _ACTIVE.pop(job_id, None)


def _stage_analyze_cut(job: dict) -> None:
    """① 闭口分析 + ② 切盘进 input。续跑时已完成的部分自动跳过。"""
    job["status"] = "analyzing"
    job["progress"]["stage"] = STATUS_LABEL["analyzing"]
    _event(job, "分析音频找闭口切点")

    song_path = _ref_path(job.get("audio") or {})
    target = min(float(job.get("target_seconds") or DEFAULTS["target_seconds"]),
                 timing.MAX_SECONDS)
    count = (job.get("audio") or {}).get("count")
    # max_sec 给 0.5s 容差：闭口切点常比等分位偏零点几秒（12-06 实测 4.92 vs 5.0，
    # 第二段 5.08s 被硬上限拒掉整段退化成等分）。引擎侧 132→224 本来就会把
    # 超出量落格到 17k+5 网格，0.5s 内完全吃得下；target 只作段长基准。
    analysis = audio_segment.analyze(
        song_path, max_sec=target + 0.5, target_sec=target,
        count=int(count) if count else None, with_peaks=False)
    if analysis is None:
        raise LongformError("音频解不开（换个格式，或用 ffmpeg 转一下）")

    job["audio"]["duration"] = float(analysis.get("duration") or 0)
    if not job.get("segments"):
        segs = analysis.get("segments") or []
        if not segs:
            raise LongformError("分段规划为空（音频太短？）")
        job["segments"] = [{"index": i + 1, "start": float(s["start"]),
                            "end": float(s["end"]),
                            "duration": round(float(s["end"]) - float(s["start"]), 3),
                            "status": "pending", "seed": -1}
                           for i, s in enumerate(segs)]
        for note in analysis.get("notes") or []:
            _event(job, f"规划: {note}")
        _persist(job)

    job["status"] = "cutting"
    job["progress"]["stage"] = STATUS_LABEL["cutting"]
    for seg in job["segments"]:
        if seg.get("audio_file"):
            continue
        trimmed = media_tools.trim_audio(song_path, seg["start"], seg["end"])
        if not trimmed:
            raise LongformError(f"第 {seg['index']} 段切不出来（{seg['start']:.2f}-{seg['end']:.2f}s）")
        stem = re.sub(r"[^a-zA-Z0-9_\-]+", "_", song_path.stem)[:20] or "audio"
        name = f"lf_{job['id'][:8]}_{stem}_p{seg['index']:02d}.wav"
        dest = media.media_path_for_save(name, "input")
        shutil.move(str(trimmed), str(dest))
        seg["audio_file"] = _upload_input(dest, name)
        seg["local_wav"] = str(dest)
        _event(job, f"第 {seg['index']} 段驱动音就绪：{name}")

    if not job.get("image_files"):
        names: list[str] = []
        for i, item in enumerate(job.get("images") or []):
            src = _ref_path(item)
            name = f"lf_{job['id'][:8]}_ref_{i + 1}{src.suffix.lower() or '.png'}"
            dest = media.media_path_for_save(name, "input")
            shutil.copyfile(src, dest)
            names.append(_upload_input(dest, name))
        job["image_files"] = names
        _persist(job)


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


def _stage_generate(job: dict) -> None:
    """③ 逐段生成（严格串行：锚点依赖上段成片）。段2+ 先把上段成片拷进 input。"""
    job["status"] = "running"
    job["progress"]["stage"] = STATUS_LABEL["running"]
    segs = job["segments"]
    total = len(segs)
    for i, seg in enumerate(segs):
        if seg.get("status") == "succeeded":
            continue                                    # 续跑：完成段直接过
        seg_index = int(seg.get("index", i + 1))
        job["progress"]["segment"] = seg_index
        job["progress"]["total"] = total
        _persist(job)

        # 进程重启的孤儿：段在跑但线程没了。gen 侧已成功就直接收割，不重烧一遍
        if _harvest_segment(job, seg, seg_index):
            _persist(job)
            continue

        context_file = ""
        if seg_index > 1:
            prev = segs[i - 1]
            context_file = _stage_context_copy(job, str(prev.get("video_file") or ""),
                                               seg_index)

        def on_event(note: str, _seg=seg_index) -> None:
            _event(job, note)

        _submit_segment(job, seg, seg_index, total,
                        audio_file=str(seg.get("audio_file") or ""),
                        image_files=list(job.get("image_files") or []),
                        context_file=context_file, on_event=on_event)
        _persist(job)
        _wait_segment(job, seg, seg_index, on_event)

        produced = 0.0
        src = media.resolve_comfy_local(str(seg.get("video_file") or ""), "output")
        if src and Path(src).is_file():
            produced = _ffprobe_seconds(Path(src))
        if produced <= 0:
            produced = estimate_produced_seconds(
                job["workflows"]["first"], job["workflows"]["continuations"],
                seg_index, float(seg["duration"]))
        seg["produced_seconds"] = round(produced, 3)
        _persist(job)
        _event(job, f"第 {seg_index} 段出片 {seg['produced_seconds']:.2f}s")


def _stage_context_copy(job: dict, prev_video: str, seg_index: int) -> str:
    """上段成片 output → input 换 comfy 名（锚点 900.file 只认 input 文件名，12-06 踩坑）。"""
    if not prev_video:
        raise LongformError(f"第 {seg_index} 段接续失败：上段成片缺失")
    src = media.resolve_comfy_local(prev_video, "output")
    if not src or not Path(src).is_file():
        raise LongformError(f"第 {seg_index} 段接续失败：上段成片不在 output（{prev_video}）")
    name = f"lf_{job['id'][:8]}_ctx_{seg_index:02d}{Path(src).suffix.lower() or '.mp4'}"
    dest = media.media_path_for_save(name, "input")
    shutil.copyfile(src, dest)
    comfy_name = _upload_input(dest, name)
    _event(job, f"第 {seg_index} 段接续源就绪：{name}")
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

    song_path = _ref_path(job.get("audio") or {})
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
            src = _ref_path(item)
            name = f"lf_{job['id'][:8]}_ref_{i + 1}{src.suffix.lower() or '.png'}"
            dest = media.media_path_for_save(name, "input")
            shutil.copyfile(src, dest)
            names.append(_upload_input(dest, name))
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
        decl["seed"]: int(seg.get("seed") or -1),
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
    final_name = f"lf_{job['id'][:8]}_final.mp4"
    dest = media.media_path_for_save(final_name, "output")
    shutil.copyfile(src, dest)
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
    _persist(job)


def _stage_merge(job: dict) -> None:
    """④ 对齐合并：逐段裁到驱动音长 → concat → 音轨直铺原曲。"""
    job["status"] = "merging"
    job["progress"]["stage"] = STATUS_LABEL["merging"]
    _event(job, "对齐合并（裁网格垫 → concat → 铺原曲音轨）")

    done = [s for s in job["segments"]
            if s.get("status") == "succeeded" and s.get("video_file")]
    if not done:
        raise LongformError("没有可合并的段成片")
    plan = align_plan(done)
    workdir = JOBS_DIR / str(job["id"])
    workdir.mkdir(parents=True, exist_ok=True)
    ff = _ffmpeg()

    trimmed: list[Path] = []
    for clip in plan["clips"]:
        seg = next(s for s in done if int(s.get("index")) == clip["index"])
        src = media.resolve_comfy_local(str(seg["video_file"]), "output")
        if not src or not Path(src).is_file():
            raise LongformError(f"第 {clip['index']} 段成片读不到：{seg['video_file']}")
        dst = workdir / f"trim_{clip['index']:02d}.mp4"
        if not _trim_video(ff, Path(src), dst, clip["trim_to"]):
            raise LongformError(f"第 {clip['index']} 段裁剪失败")
        trimmed.append(dst)

    merged_raw = workdir / "merged_raw.mp4"
    if not _concat_videos(ff, trimmed, merged_raw):
        raise LongformError("拼接失败（段参数不一致？看 diag 日志）")

    song_path = Path(str((job.get("audio") or {}).get("local") or ""))
    # local 在切盘阶段记录；续跑到合并的场景可能没有，从引用重解析
    if not song_path.is_file():
        song_path = _ref_path(job.get("audio") or {})
    final = workdir / "final.mp4"
    if not _swap_audio(ff, merged_raw, song_path, plan["audio_from"], final,
                       total=plan["video_seconds"]):
        raise LongformError("铺原曲音轨失败")

    final_name = f"lf_{job['id'][:8]}_final.mp4"
    dest = media.media_path_for_save(final_name, "output")
    shutil.copyfile(final, dest)
    job["result"] = {
        "url": media.output_url(final_name, "output"),
        "filename": final_name,
        "video_seconds": plan["video_seconds"],
        "audio_from": plan["audio_from"],
        "audio_to": plan["audio_to"],
        "segments": len(done),
    }
    _persist(job)


# --------------------------------------------------------------------------- #
# 对外接口（路由层用）
# --------------------------------------------------------------------------- #

def create_job(payload: dict) -> dict:
    """校验 + 建 job 落盘 + 起编排线程。"""
    audio = payload.get("audio") or {}
    if not str(audio.get("url") or "").strip():
        raise LongformError("缺少驱动音频")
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
    if target is None:
        target = float(recipe_spec.get("target_seconds") or DEFAULTS["target_seconds"])
    if whole:
        # 整曲模式：target 语义是「单块秒数」，声明区间按配方来（不受 2-12 网格约束）
        lo = float(recipe_spec.get("target_seconds_min") or 1)
        hi = float(recipe_spec.get("target_seconds_max") or 16)
        if not (lo <= target <= hi):
            raise LongformError(f"单块时长要在 {lo:.0f}-{hi:.0f}s 之间")
    elif not (2.0 <= target <= timing.MAX_SECONDS):
        raise LongformError(f"目标段长要在 2-{timing.MAX_SECONDS:.0f}s 之间")
    first_wf = str(payload.get("first_workflow") or recipe_spec["first_workflow"])
    conts = list(payload.get("continuation_workflows")
                 or recipe_spec.get("continuation_workflows") or [])
    job = {
        "id": job_id,
        "title": str(payload.get("title") or "").strip()[:80] or "长视频",
        "canvas_id": str(payload.get("canvas_id") or ""),
        "node_id": str(payload.get("node_id") or ""),
        "channel_id": str(payload.get("channel_id") or ""),
        "prompt": str(payload.get("prompt") or "").strip(),
        "target_seconds": target,
        "orchestration": recipe_spec.get("orchestration") or "segmented",
        "recipe_id": str(recipe_spec.get("id") or ""),
        "aspect_ratio": str(payload.get("aspect_ratio") or recipe_spec.get("aspect_ratio")
                            or DEFAULTS["aspect_ratio"]),
        "megapixels": float(payload.get("megapixels") or recipe_spec.get("megapixels")
                            or DEFAULTS["megapixels"]),
        "audio": {"url": str(audio.get("url") or ""), "count": count},
        "images": [{"url": str(it.get("url") if isinstance(it, dict) else it or "")}
                   for it in (payload.get("images") or [])],
        "workflows": {
            "first": first_wf,
            "continuations": conts,
        },
        "segments": [],
        "image_files": [],
        "result": None,
        "error": "",
        "notes": [],
        "progress": {"stage": STATUS_LABEL["queued"], "segment": 0, "total": 0},
        "status": "queued",
        "created_at": time.time(),
        "updated_at": time.time(),
    }
    with _LOCK:
        _ACTIVE[job_id] = job
    _persist(job)
    threading.Thread(target=_run_job, args=(job_id,), daemon=True).start()
    return job


def resume_job(job_id: str) -> dict:
    """从失败处续跑：已完成段跳过，上段成片仍在 output 就能接。"""
    job = load_job(job_id)
    if str(job.get("status")) not in ("failed", "cancelled"):
        raise LongformError("只有失败/取消的任务能续跑")
    return _start_thread(job)


def _start_thread(job: dict) -> dict:
    """置回 queued 并拉起编排线程（resume 与重启恢复共用一条路）。"""
    job["status"] = "queued"
    job["error"] = ""
    job.pop("_cancel", None)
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


def cancel_job(job_id: str) -> dict:
    job = load_job(job_id)
    if str(job.get("status")) in ("done", "failed", "cancelled"):
        return job
    job["_cancel"] = True
    with _LOCK:
        _ACTIVE[job_id] = job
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
                out.append(job_summary(json.loads(path.read_text(encoding="utf-8"))))
            except (OSError, json.JSONDecodeError):
                continue
    return out
