# -*- coding: utf-8 -*-
"""长视频导演台规则（纯函数）：分镜同步、改稿生效、锚点过期、重烧范围、剪贴板净化。

为什么单开一个模块：``longform.py`` 是编排主干（线程/ffmpeg/上传都在里面），
导演台新增的规则全是「不碰磁盘、不碰线程」的账目，放这里能直接单测，
``longform.py`` 只在阶段钩子里调用它们。

口径（2026-12-19 用户拍板）：
  * **导演稿存在画布节点里**（段 prompt / images / seed / 起止），job 只负责执行；
  * 改一段的提示词/参考图/种子 → 该段旧产物进 ``history``，状态回 ``pending``；
  * 改切点 → 边界相同的段整段保留（含提示词/图/成片），边界变了的段重排；
  * 重烧默认**只本段**（``cascade=False``），下游锚点旧了标 ``stale`` 黄标不自动重烧；
  * 有 pending 的 job 处于 ``staged``（稿已改、待生成），续跑/生成把 pending 跑完。
  * 多参生视频（无驱动音）总时长在 job.total_seconds，引导改它 + 切点重排。
"""
from __future__ import annotations

import copy
import time
import uuid
from typing import Any

from . import lora_inject
from .longform_errors import LongformError

# 活动态（编排线程在跑）：改稿/重烧/合并一律拒绝，先取消或等完成
ACTIVE_STATUSES = ("queued", "analyzing", "cutting", "running", "merging")
# 可编辑态（含 staged：稿改过还没烧）
EDITABLE_STATUSES = ("done", "failed", "cancelled", "staged")
HISTORY_LIMIT = 5


def _error(message: str):
    return LongformError(message)


def manual_segments(cuts: list[float], total: float) -> list[dict]:
    """手动切点 → 分段表（导演台式手工切点）：切点必须曲内递增，间隔至少 0.01s。"""
    edges = [0.0]
    for cut in cuts or []:
        c = float(cut)
        if c <= edges[-1] + 0.01 or c >= total - 0.01:
            raise LongformError(
                f"手动切点 {c:.2f}s 不在曲内或与上一个太近（总长 {total:.2f}s）")
        edges.append(c)
    edges.append(float(total))
    return [{"index": i + 1, "start": round(edges[i], 3), "end": round(edges[i + 1], 3),
             "duration": round(edges[i + 1] - edges[i], 3), "status": "pending", "seed": -1,
             "prompt": "", "images": None}
            for i in range(len(edges) - 1)]


def _f(value, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _i(value, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _round3(value: float) -> float:
    return round(float(value), 3)


def new_segment_id() -> str:
    """稳定段身份：父节点/任务里持久化，不用序号/镜号/秒数当外键。"""
    return "seg_" + uuid.uuid4().hex[:12]


def ensure_segment_ids(segments) -> bool:
    """给缺 segmentId 的老段补持久 ID（只在保存/进入执行账目时调，不在只读加载时写盘）。"""
    changed = False
    for i, seg in enumerate(segments or []):
        if not isinstance(seg, dict):
            continue
        if not str(seg.get("segmentId") or "").strip():
            seg["segmentId"] = new_segment_id()
            changed = True
        if "shotLabel" not in seg or seg.get("shotLabel") is None:
            seg["shotLabel"] = str(seg.get("index") or i + 1)
            changed = True
    return changed


def adopt_segment_ids(segments, overrides) -> bool:
    """把段补丁里带的稳定 segmentId 按 index 落到同序段上（对齐画布身份，不发明新身份）。

    老任务（分段还没有 segmentId）在 PATCH 改稿时，以前由 ensure_segment_ids 随手生成
    一串新 ID：画布子节点绑定的是画布侧 segmentId → 紧接着的按范围执行带旧 ID 报
    「run_scope 含未知段」，子节点也全部对不上段被当成「段已不在」。这里先按 override
    里的 (index, segmentId) 对齐同序段的身份，再交给 ensure_segment_ids 只兜底没带 ID 的。
    只改身份不改内容：只有一个 segmentId 的 override 不会触发 _apply_segment_patch 的
    touched（范围外段不会被存档/打回 pending）。同一 ID 已被别的段占用时不抢，避免两段重身份。
    """
    changed = False
    segs = [s for s in (segments or []) if isinstance(s, dict)]
    by_index = {}
    used = set()
    for i, seg in enumerate(segs):
        by_index[_i(seg.get("index"), i + 1)] = seg
        sid = str(seg.get("segmentId") or "").strip()
        if sid:
            used.add(sid)
    for idx, patch in (overrides or {}).items():
        sid = str((patch or {}).get("segmentId") or "").strip()
        if not sid:
            continue
        seg = by_index.get(_i(idx, 0))
        if seg is None:
            continue
        cur = str(seg.get("segmentId") or "").strip()
        if cur == sid or sid in used:
            continue
        if cur:
            used.discard(cur)
        seg["segmentId"] = sid
        used.add(sid)
        changed = True
    return changed


# --------------------------------------------------------------------------- #
# 入参归一化
# --------------------------------------------------------------------------- #

def norm_seed(raw, default: int = -1) -> int:
    """种子：空/非法 → -1（随机）；0 是合法种子，不能被 or 吞掉。"""
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def norm_images(raw) -> Any:
    """段参考图 override：None/空列表 → None（跟随节点共享图）；否则 URL 字符串列表。"""
    if raw is None: return None
    if isinstance(raw, str): raw = [raw]
    if not isinstance(raw, (list, tuple)): return None
    out: list[str] = []
    for item in raw:
        url = item.get("url") if isinstance(item, dict) else item
        text = str(url or "").strip()
        if text and text not in out: out.append(text)
    return out or None


def normalize_overrides(raw) -> dict[int, dict]:
    """payload.segment_overrides → {index(1 起): {prompt?, seed?, images?, anchor?}}；非法条目忽略。"""
    out: dict[int, dict] = {}
    if not isinstance(raw, list): return out
    for item in raw:
        if not isinstance(item, dict): continue
        idx = _i(item.get("index"), 0)
        sid = str(item.get("segmentId") or "").strip()
        if idx < 1 and not sid: continue
        patch: dict[str, Any] = {}
        if "prompt" in item: patch["prompt"] = str(item.get("prompt") or "").strip()
        if "seed" in item: patch["seed"] = norm_seed(item.get("seed"))
        if "images" in item: patch["images"] = norm_images(item.get("images"))
        if item.get("ref_mode") in ("inherit", "custom", "none"):
            patch["ref_mode"] = str(item.get("ref_mode"))
        if "anchor" in item and item.get("anchor") is not None:
            patch["anchor"] = bool(item.get("anchor"))
        if "shotLabel" in item and item.get("shotLabel") is not None:
            patch["shotLabel"] = str(item.get("shotLabel") or "").strip()[:24]
        if "seam_note" in item:
            patch["seam_note"] = str(item.get("seam_note") or "").strip()[:240]
        if sid: patch["segmentId"] = sid
        if patch: out[idx] = patch
    return out


def seed_overrides(segments: list[dict], raw) -> None:
    """把 segment_overrides 套到刚规划出来的新段上（create_job 用，不动运行态）。"""
    ovs = normalize_overrides(raw)
    for seg in segments or []:
        idx = _i(seg.get("index"), 0)
        patch = ovs.get(idx) or {}
        for key in ("prompt", "seed", "images", "seam_note"):
            if key in patch: seg[key] = patch[key]
        if "anchor" in patch and idx > 1:
            seg["anchor"] = bool(patch["anchor"])


# --------------------------------------------------------------------------- #
# 分段边界同步
# --------------------------------------------------------------------------- #

def _new_segment(index: int, start: float, end: float) -> dict:
    return {"index": int(index), "segmentId": new_segment_id(), "shotLabel": str(int(index)),
            "start": _round3(start), "end": _round3(end),
            "duration": _round3(end - start), "status": "pending", "seed": -1,
            "prompt": "", "images": None}


def _same_bounds(seg: dict, start: float, end: float, tol: float = 1e-3) -> bool:
    return (abs(_f(seg.get("start")) - start) <= tol
            and abs(_f(seg.get("end")) - end) <= tol)


def _history_entry(seg: dict, reason: str) -> dict:
    """当前成片 → history 一条：产物身份 + 逐版元数据（质量/AI 质检/耗时/模板）。

    prompt 一并留档：版本对比面板要逐版看提示词（旧数据没这字段，按空串处理）。
    quality/ai_qc 深拷贝：归档后当前段的账目会被清掉/重写，不能与历史版共用对象。
    """
    return {"video_file": str(seg.get("video_file") or ""),
            "produced_seconds": seg.get("produced_seconds"),
            "task_id": str(seg.get("task_id") or ""),
            "prompt": str(seg.get("prompt") or ""),
            "seed": seg.get("seed"),
            "quality": copy.deepcopy(seg.get("quality"))
                       if isinstance(seg.get("quality"), dict) else None,
            "ai_qc": copy.deepcopy(seg.get("ai_qc"))
                     if isinstance(seg.get("ai_qc"), dict) else None,
            "gen_elapsed_s": seg.get("gen_elapsed_s"),
            # 锚点源随版存：切回这一版时恢复，stale 判定才有依据
            # （以前不存，切版后 anchor_src 被清、stale 恒 False 静默合并）
            "anchor_src": str(seg.get("anchor_src") or ""),
            "continuity": copy.deepcopy(seg.get("continuity")),
            "workflow": str(seg.get("workflow") or ""),
            "ts": time.time(), "reason": reason}


def _archive_segment(seg: dict, reason: str) -> None:
    """把旧产物记进 history（最多 HISTORY_LIMIT 条），再清掉成片字段准备重烧。"""
    if seg.get("video_file"):
        hist = seg.get("history") if isinstance(seg.get("history"), list) else []
        hist.append(_history_entry(seg, reason))
        seg["history"] = hist[-HISTORY_LIMIT:]
    for key in ("video_file", "produced_seconds", "task_id", "anchor_src",
                "quality", "ai_qc", "continuity", "gen_elapsed_s", "gen_started_at",
                "gen_finished_at", "workflow"):
        seg.pop(key, None)


def _same_video_file(a, b) -> bool:
    """同一产物文件的等价判断：job 里 video_file 有的存裸文件名、有的存
    /assets/output/ 地址，旧 history 与新段的写法可能混着，比较按文件名归一。"""
    a = str(a or "").strip()
    b = str(b or "").strip()
    if not a or not b:
        return False
    if a == b:
        return True

    def norm(x: str) -> str:
        x = x.split("?", 1)[0].split("#", 1)[0]
        if "/assets/output/" in x:
            x = x.split("/assets/output/", 1)[1]
        return x

    return norm(a) == norm(b)


def switch_version(seg: dict, video_file: str) -> bool:
    """把段的当前成片切到 history 里的某一版（不重烧、不动提示词）。

    当前版若存在先归档回 history（reason=switch），被选中的那版移出 history
    成为当前版；总版本数不变，所以最多 HISTORY_LIMIT+1 版不会丢。
    返回是否发生变化；目标既不是当前版也不在 history 里抛 ValueError。
    """
    target = str(video_file or "").strip()
    cur = str(seg.get("video_file") or "").strip()
    if not target or _same_video_file(target, cur):
        return False
    hist = seg.get("history") if isinstance(seg.get("history"), list) else []
    hit_i = -1
    for i, h in enumerate(hist):
        if isinstance(h, dict) and _same_video_file(h.get("video_file"), target):
            hit_i = i
            break
    if hit_i < 0:
        raise ValueError("这一版不在该段的历史记录里")
    hit = hist.pop(hit_i)
    if cur:
        hist.append(_history_entry(seg, "switch"))
    seg["history"] = hist[-HISTORY_LIMIT:]
    seg["video_file"] = str(hit.get("video_file") or target)
    seg["produced_seconds"] = hit.get("produced_seconds")
    seg["task_id"] = str(hit.get("task_id") or "")
    seg["status"] = "succeeded"
    seg["error"] = ""
    seg["stale"] = False
    # 恢复被选版生成时用的锚点源；旧 history 没存（无此键）则清掉，
    # refresh_stale 会把「锚点来源不明」的成功段标 stale，不静默放行
    if "anchor_src" in hit:
        seg["anchor_src"] = str(hit.get("anchor_src") or "")
    else:
        seg.pop("anchor_src", None)
    # 恢复被选版的逐版账目（质量/AI 质检/耗时/模板）；旧版没留的清除，
    # 不能把上一版的质检结论安到这一版头上。quality 缺失时调用方重抽。
    for key in ("quality", "ai_qc", "continuity"):
        if isinstance(hit.get(key), dict):
            seg[key] = copy.deepcopy(hit[key])
        else:
            seg.pop(key, None)
    if hit.get("gen_elapsed_s") is not None:
        seg["gen_elapsed_s"] = hit["gen_elapsed_s"]
    else:
        seg.pop("gen_elapsed_s", None)
    seg.pop("gen_started_at", None)     # 起止时刻只属于当次生成，不随版本走
    seg.pop("gen_finished_at", None)
    if str(hit.get("workflow") or ""):
        seg["workflow"] = str(hit["workflow"])
    else:
        seg.pop("workflow", None)
    return True


def sync_segments(job: dict, cuts: list[float], total: float) -> dict:
    """按手动切点重排段边界：始末相同的旧段整段保留（提示词/图/成片/状态都在）。

    返回 {kept:[新段号], reset:[新段号], dropped:[被删旧段号]}。
    手动切点不设 12s 或 target+0.5 上限（与 H3 单段取消时长上限同口径）。
    """
    cuts = list(cuts or [])
    segs_new = manual_segments(cuts, float(total))
    old_segs = list(job.get("segments") or [])
    used: set[int] = set()
    out: list[dict] = []
    kept: list[int] = []
    reset: list[int] = []
    for new in segs_new:
        hit_i = -1
        for i, old in enumerate(old_segs):
            if i in used:
                continue
            if _same_bounds(old, float(new["start"]), float(new["end"])):
                hit_i = i
                break
        if hit_i >= 0:
            used.add(hit_i)
            seg = dict(old_segs[hit_i])
            seg["index"] = int(new["index"])
            seg["start"] = new["start"]
            seg["end"] = new["end"]
            seg["duration"] = new["duration"]
            seg.setdefault("prompt", "")
            seg.setdefault("images", None)
            seg.setdefault("seed", -1)
            if not str(seg.get("segmentId") or "").strip():
                seg["segmentId"] = new_segment_id()
            seg.setdefault("shotLabel", str(int(new["index"])))
            out.append(seg)
            kept.append(int(new["index"]))
        else:
            out.append(_new_segment(int(new["index"]), new["start"], new["end"]))
            reset.append(int(new["index"]))
    dropped = [int(old.get("index") or i + 1)
               for i, old in enumerate(old_segs) if i not in used]
    job["segments"] = out
    job["cut_points"] = cuts
    return {"kept": kept, "reset": reset, "dropped": dropped}


# --------------------------------------------------------------------------- #
# 锚点过期 / 改稿 / 重烧
# --------------------------------------------------------------------------- #

def refresh_stale(job: dict) -> list[int]:
    """锚点过期判定（沿链传递）：成功段 stale 当且仅当衔接关系下——

      * 锚点源（生成时用的上段成片）≠ 上段当前成片；或
      * anchor_src 为空（连续性后开 / 旧数据来源不明：这段不是锚着
        上段当前成片生成的，不能当无缝接续静默合并）；或
      * 上段没成片（被重烧/改稿打回 pending，下游锚的是旧版）；或
      * 上段本身 stale（上段要换版，下游锚点必然跟着过期——传递）。
    段级 anchor=False（独立镜头）或连续性总开关关：不标、且断链
    （其下游只看它当前成片，不继承更上游的 stale）。
    """
    segs = job.get("segments") or []
    master_on = job.get("continuity_enabled", True) is not False
    stale: list[int] = []
    prev_stale = False
    for i, seg in enumerate(segs):
        chained = bool(i > 0 and master_on
                       and seg.get("anchor", True) is not False)
        is_stale = False
        if chained and str(seg.get("status")) == "succeeded":
            anchor = str(seg.get("anchor_src") or "")
            prev = segs[i - 1]
            prev_file = str(prev.get("video_file") or "")
            if prev_stale or not anchor or not prev_file \
                    or str(prev.get("status")) != "succeeded" \
                    or not _same_video_file(anchor, prev_file):
                is_stale = True
        seg["stale"] = is_stale
        if is_stale:
            stale.append(_i(seg.get("index"), i + 1))
        # 链传递：本段 stale 或本段是衔接段但还没成片（下游锚旧版）都往下传；
        # 独立镜头段（anchor=False/首段）成片后断链
        if is_stale:
            prev_stale = True
        elif chained and str(seg.get("status")) != "succeeded":
            prev_stale = True
        else:
            prev_stale = False
    return stale


def _apply_segment_patch(seg: dict, patch: dict) -> bool:
    """把一条 override 写进段；有字段变了就返回 True（succeeded 段旧产物进 history）。"""
    touched = False
    if "seam_note" in patch:
        seg["seam_note"] = patch["seam_note"]  # 下次生成时用，不使成片失效
    if "prompt" in patch and patch["prompt"] != str(seg.get("prompt") or ""):
        seg["prompt"] = patch["prompt"]
        touched = True
    if "seed" in patch and int(patch["seed"]) != _i(seg.get("seed"), -1):
        seg["seed"] = int(patch["seed"])
        touched = True
    if "images" in patch and norm_images(seg.get("images")) != patch["images"]:
        seg["images"] = patch["images"]
        seg["image_files"] = []
        touched = True
    if "ref_mode" in patch and str(seg.get("ref_mode") or "") != patch["ref_mode"]:
        seg["ref_mode"] = patch["ref_mode"]
        if patch["ref_mode"] == "none":
            seg["image_files"] = []
        touched = True
    if "shotLabel" in patch and patch["shotLabel"] != str(seg.get("shotLabel") or ""):
        seg["shotLabel"] = patch["shotLabel"]
        touched = True
    if "anchor" in patch and _i(seg.get("index"), 1) > 1 and patch["anchor"] != seg.get("anchor", True):
        seg["anchor"] = patch["anchor"]
        touched = True
    if not touched:
        return False
    if str(seg.get("status")) == "succeeded":
        _archive_segment(seg, "edit")
    seg["status"] = "pending"
    seg["error"] = ""
    seg["stale"] = False
    return True


def _lift_legacy_prompts(job: dict) -> None:
    """旧 job 的逐段词只在 segment_prompts 里：先落进空段，override 才压得住。"""
    legacy = job.get("segment_prompts") or []
    for i, seg in enumerate(job.get("segments") or []):
        text = str(legacy[i] or "").strip() if i < len(legacy) else ""
        if text and not str(seg.get("prompt") or "").strip(): seg["prompt"] = text


def _apply_header_patch(job: dict, patch: dict, res: dict) -> None:
    """统一字段（prompt / target / total / 画幅 / 像素 / 衔接开关 / 模型）落 job。"""
    if "prompt" in patch:
        text = str(patch.get("prompt") or "").strip()
        if text != str(job.get("prompt") or ""):
            job["prompt"] = text; res["changed"] = True
    if patch.get("target_seconds") not in (None, ""):
        target = _f(patch.get("target_seconds"), 0.0)
        if target < 2.0: raise _error("目标段长不能小于 2s")
        if abs(target - _f(job.get("target_seconds"), 0)) > 1e-6:
            job["target_seconds"] = target; res["changed"] = True
    if patch.get("total_seconds") not in (None, ""):
        total_new = _f(patch.get("total_seconds"), 0.0)
        if total_new <= 0: raise _error("总时长必须大于 0s")
        if abs(total_new - _f(job.get("total_seconds"), 0.0)) > 1e-6:
            job["total_seconds"] = total_new; res["changed"] = True
    if patch.get("aspect_ratio"):
        ar = str(patch.get("aspect_ratio") or "").strip()
        if ar and ar != str(job.get("aspect_ratio") or ""):
            job["aspect_ratio"] = ar; res["changed"] = True
    if patch.get("megapixels") not in (None, ""):
        mp = _f(patch.get("megapixels"), 0.0)
        if not (0.1 <= mp <= 4.0): raise _error("百万像素要在 0.1-4.0 之间")
        if abs(mp - _f(job.get("megapixels"), 0.0)) > 1e-6:
            job["megapixels"] = mp; res["changed"] = True
    if "continuity_enabled" in patch and patch.get("continuity_enabled") is not None:
        ce = bool(patch.get("continuity_enabled"))
        if ce != (job.get("continuity_enabled", True) is not False):
            job["continuity_enabled"] = ce; res["changed"] = True
    if "ai_continuity" in patch and (patch["ai_continuity"] is True) != job.get("ai_continuity", False):
        job["ai_continuity"] = patch["ai_continuity"] is True
        res["changed"] = True
    if "loras" in patch:
        try:
            rows = lora_inject.validate(lora_inject.collect({}, {"loras": patch.get("loras")}))
        except lora_inject.LoraError as exc:
            raise _error(f"LoRA 用不了：{exc.message}")
        if rows != list(job.get("loras") or []):
            job["loras"] = rows; res["changed"] = True
    if patch.get("first_workflow"):
        wf = str(patch.get("first_workflow") or "").strip()
        wfs = job.setdefault("workflows", {})
        if wf and wf != str(wfs.get("first") or ""):
            wfs["first"] = wf; res["changed"] = True
    # 公共素材变更后清备料文件名，和 LoRA、AI 衔接一样仅下次生成生效。
    for bucket, files_key, limit in (("images", "image_files", 9),
                                     ("videos", "video_files", 3),
                                     ("audios", "audio_files", 3)):
        if bucket in patch and isinstance(patch.get(bucket), list):
            rows = []
            for item in patch.get(bucket) or []:
                url = str(item.get("url") if isinstance(item, dict) else item or "").strip()
                if url:
                    rows.append({"url": url})
            rows = rows[:limit]
            cur = [{"url": str(i.get("url") if isinstance(i, dict) else i or "").strip()}
                   for i in (job.get(bucket) or [])]
            if rows != cur:
                job[bucket] = rows
                job[files_key] = []
                res["changed"] = True
    if isinstance(patch.get("audio"), dict) and str(patch["audio"].get("url") or "").strip():
        url = str(patch["audio"].get("url") or "").strip()
        audio = job.setdefault("audio", {})
        if url != str(audio.get("url") or ""):
            audio["url"] = url
            audio.pop("local", None)
            audio.pop("whole_file", None)
            res["changed"] = True
    if "continuation_workflows" in patch and isinstance(patch.get("continuation_workflows"), list):
        conts = [str(x).strip() for x in patch["continuation_workflows"] if str(x or "").strip()]
        wfs = job.setdefault("workflows", {})
        if conts != list(wfs.get("continuations") or []):
            wfs["continuations"] = conts; res["changed"] = True


def apply_edit(job: dict, patch: dict) -> dict:
    """改稿（全量导演稿形式）：切点重排 + 段 override；受影响段回 pending，job 进 staged。

    幂等：字段都没变时不动 status/result（前端「重烧前先 PATCH 同步」可以放心调）。
    """
    if str(job.get("status")) in ACTIVE_STATUSES:
        seg_no = (job.get("progress") or {}).get("segment") or "?"
        raise _error(f"任务进行中（第 {seg_no} 段），先取消或等完成再改")
    patch = patch if isinstance(patch, dict) else {}
    overrides = normalize_overrides(patch.get("segment_overrides"))
    # 先按补丁里的稳定段 ID 对齐同序段（老任务缺 ID 时不能随手发新 ID，否则画布子节点
    # 与 run_scope 引用的画布侧 ID 全对不上），再只给没带 ID 的段兜底补。
    adopt_segment_ids(job.get("segments") or [], overrides)
    ensure_segment_ids(job.get("segments") or [])
    _lift_legacy_prompts(job)
    res: dict[str, Any] = {"changed": False, "kept": [], "reset": [], "dropped": [],
                           "edited": []}
    _apply_header_patch(job, patch, res)
    if "cut_points" in patch and patch.get("cut_points") is not None:
        cuts = _parse_cuts(patch.get("cut_points"))
        total = _total_seconds(job)
        if total <= 0:
            raise _error("还没有音频时长，先规划分镜")
        sync = sync_segments(job, cuts, total)
        res["kept"], res["reset"], res["dropped"] = sync["kept"], sync["reset"], sync["dropped"]
        if sync["reset"] or sync["dropped"]:
            res["changed"] = True

    by_index = {_i(s.get("index"), 0): s for s in (job.get("segments") or [])}
    by_sid = {str(s.get("segmentId") or ""): s for s in (job.get("segments") or [])}
    for idx in sorted(overrides):
        patch_item = overrides[idx]
        seg = (by_sid.get(str(patch_item.get("segmentId") or ""))
               if patch_item.get("segmentId") else None) or by_index.get(idx)
        if seg is None:
            continue
        idx = _i(seg.get("index"), idx)
        if _apply_segment_patch(seg, patch_item):
            res["edited"].append(idx)
            res["changed"] = True

    segs = job.get("segments") or []
    job["segment_prompts"] = [str(s.get("prompt") or "") for s in segs]
    res["stale"] = refresh_stale(job)
    pending = [_i(s.get("index"), 0) for s in segs
               if str(s.get("status")) != "succeeded"]
    res["pending"] = pending
    if pending:
        if str(job.get("status")) != "staged" or job.get("result") is not None:
            res["changed"] = True
        job["status"] = "staged"
        job["result"] = None
        job["error"] = ""
    return res


def rerun_targets(job: dict, index: int, cascade: bool = False) -> dict:
    """重烧目标段（默认只本段；cascade=True 本段及之后）：旧产物进 history，回 pending。"""
    if str(job.get("status")) in ACTIVE_STATUSES:
        seg_no = (job.get("progress") or {}).get("segment") or "?"
        raise _error(f"任务进行中（第 {seg_no} 段），先取消或等完成再重烧")
    segs = job.get("segments") or []
    idx = int(index)
    if not any(_i(s.get("index"), 0) == idx for s in segs):
        raise _error(f"没有第 {idx} 段")
    targets = [idx]
    if cascade:
        targets += [_i(s.get("index"), 0) for s in segs if _i(s.get("index"), 0) > idx]
    for seg in segs:
        seg_idx = _i(seg.get("index"), 0)
        if seg_idx not in targets:
            continue
        if str(seg.get("status")) == "succeeded":
            _archive_segment(seg, "rerun" if seg_idx == idx else "rerun-cascade")
        seg["status"] = "pending"
        seg["error"] = ""
        seg["stale"] = False
        seg.pop("task_id", None)
    job["result"] = None
    job["error"] = ""
    job["status"] = "staged"
    stale = refresh_stale(job)
    return {"rerun": targets, "stale": stale}


def plan_ready(job: dict) -> dict:
    """合并前置：所有段都 succeeded 且有成片；stale 清单供合并门拦截
    （confirm_quality 放行，口径在 longform._merge_gate_blocked）。"""
    refresh_stale(job)
    segs = job.get("segments") or []
    pending = []
    stale = []
    for i, seg in enumerate(segs):
        idx = _i(seg.get("index"), i + 1)
        if str(seg.get("status")) != "succeeded" or not seg.get("video_file"):
            pending.append(idx)
        if seg.get("stale"):
            stale.append(idx)
    return {"ready": bool(segs) and not pending, "pending": pending, "stale": stale}


# --------------------------------------------------------------------------- #
# 小工具
# --------------------------------------------------------------------------- #

def _parse_cuts(raw) -> list[float]:
    """PATCH 里的 cut_points → 升序去重正数（与 longform._parse_cut_points 同口径）。"""
    if not isinstance(raw, (list, tuple)):
        return []
    out: list[float] = []
    for item in raw:
        try:
            value = _round3(float(item))
        except (TypeError, ValueError):
            continue
        if value > 0:
            out.append(value)
    return sorted(set(out))


def _total_seconds(job: dict) -> float:
    """总时长：多参生视频走 total_seconds，口型链走母带时长。"""
    total = _f(job.get("total_seconds"), 0.0)
    if total <= 0:
        total = _f((job.get("audio") or {}).get("duration"), 0.0)
    if total <= 0 and job.get("segments"):
        total = max(_f(s.get("end"), 0.0) for s in job["segments"])
    return total


def sanitize_clip_node(node: dict) -> dict:
    """复制节点时剥离长视频运行态：只留导演稿（段起止/prompt/images/seed）。"""
    if not isinstance(node, dict) or str(node.get("type")) != "longform":
        return node
    for key in ("jobId", "jobStatus", "jobResult", "finalUrl", "jobError", "running"):
        node.pop(key, None)
    pool = [i for i in (node.get("images") or [])
            if not (isinstance(i, dict) and i.get("origin") == "longform")]
    if pool: node["images"] = pool
    else: node.pop("images", None)
    segs = [{"segmentId": new_segment_id(), "shotLabel": str(s.get("shotLabel") or (i + 1)),
             "start": s.get("start"), "end": s.get("end"), "duration": s.get("duration"),
             "prompt": str(s.get("prompt") or ""), "images": norm_images(s.get("images")),
             "seed": norm_seed(s.get("seed")), "anchor": (i > 0 and s.get("anchor", True) is not False),
             "status": "pending"}
            for i, s in enumerate(node.get("segments") or []) if isinstance(s, dict)]
    if segs: node["segments"] = segs
    return node
