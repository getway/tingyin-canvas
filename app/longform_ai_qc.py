# -*- coding: utf-8 -*-
"""长视频单段 AI 质检：段成片抽 3 帧 + 参考图 → 已配 AI vision 对照段词检查。

口径：
  * 抽帧首/中/尾附近各一帧，512 宽 JPEG data URL；参考图最多 3 张走
    `prompt_materials.collect(refs=[{kind,url}])`（与分镜 AI 同一条 vision 链）；
  * 模型只输出 JSON，这里 parse/normalize 归一成 segment.ai_qc 账目
    {score, verdict, checks{五项:pass|warn|fail}, issues[{type,severity,message}],
     suggestion, model, checked_at, frames[{at,label}]}——帧图本身不落 job
    （data URL 进 JSON 会把账目撑爆），frames 只记抽帧时刻；
  * suggestion 只许给「重跑时补充强调/负面约束」类建议，不得改核心剧情/
    对白/动作/表情（system 里写死，保真口径与 restory 一致）；
  * 未配 AI / 模型不能看图 / 无成片 / 抽帧失败一律抛 AiQcUnavailable
    明确报错，不假成功、不回空质检；
  * ask 可注入（async (system, message, images) -> (raw, model) 或 raw），
    单测不打网络；默认 ask 复用 routes_prompt_ai._pick/_vision_pick/_stream_text。
"""
from __future__ import annotations

import asyncio
import base64
import json
import re
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

from . import prompt_materials

CHECK_KEYS = ("consistency", "action_expression", "text_garbage",
              "people_count", "props")
CHECK_LABELS = {  # hardcode-ok: 质检五项的中文名，非工具清单
    "consistency": "人物一致性",
    "action_expression": "动作表情",
    "text_garbage": "乱字",
    "people_count": "人数",
    "props": "道具",
}
VERDICTS = ("pass", "warn", "fail")
FRAME_WIDTH = 512
MAX_REF_IMAGES = 3
_FRAME_FRACTIONS = (0.05, 0.5, 0.95)
_FRAME_LABELS = ("首帧附近", "中段", "尾帧附近")

# ask 注入契约：async (system, message, images[dataURL...]) -> raw 文本，
# 或 (raw 文本, 实际用的模型名)。默认实现见 _default_ask。
AskFn = Callable[[str, str, list], Awaitable[Any]]


class AiQcUnavailable(Exception):
    """给用户看的失败原因（没配 AI / 模型不能看图 / 无成片 / 输出解析不了）。"""


# --------------------------------------------------------------------------- #
# 抽帧（命令构造是纯函数，可单测；真跑走 procutil，与 quality 同口径）
# --------------------------------------------------------------------------- #

def frame_times(duration: Any) -> list[float]:
    """段时长 → 首/中/尾附近 3 个抽帧时刻（秒）。时长未知按 6s 段估。"""
    try:
        dur = float(duration or 0)
    except (TypeError, ValueError):
        dur = 0.0
    if dur <= 0:
        dur = 6.0
    times = []
    for frac in _FRAME_FRACTIONS:
        at = dur * frac
        if dur > 0.2:
            at = min(max(at, 0.05), dur - 0.05)
        times.append(round(max(0.0, at), 3))
    return times


def frame_command(ffmpeg: str, src: Any, at: float, dst: Any) -> list[str]:
    """一帧抽取命令：-ss 前置快 seek，缩到 512 宽（高取偶数），JPEG 单帧。"""
    return [str(ffmpeg), "-hide_banner", "-loglevel", "error",
            "-ss", f"{float(at):.3f}", "-i", str(src),
            "-frames:v", "1", "-vf", f"scale={FRAME_WIDTH}:-2",
            "-q:v", "4", "-y", str(dst)]


def _probe_seconds(path: Path) -> float:
    try:
        from . import media_tools
        return float(media_tools.probe_duration(path) or 0)
    except Exception:            # noqa: BLE001 - 探测不到用段时长提示兜底
        return 0.0


def extract_frames(path: Any, duration: Any = None,
                   ffmpeg: Optional[str] = None,
                   runner: Optional[Callable] = None) -> list[dict]:
    """段成片 → [{at, label, data_url}] ×3。失败抛 AiQcUnavailable。

    runner 可注入（cmd -> CompletedProcess 形），单测不真跑 ffmpeg。
    """
    src = Path(str(path or ""))
    if not src.is_file():
        raise AiQcUnavailable(f"段成片读不到，无法抽帧质检：{path}")
    if ffmpeg is None:
        from . import procutil
        ffmpeg = procutil.ffmpeg_exe() or ""
    if not ffmpeg:
        raise AiQcUnavailable("找不到 ffmpeg，无法抽帧做 AI 质检")
    if runner is None:
        from . import procutil
        runner = lambda cmd: procutil.run_hidden(cmd, timeout=60)  # noqa: E731
    dur = _probe_seconds(src)
    if dur <= 0:
        try:
            dur = float(duration or 0)
        except (TypeError, ValueError):
            dur = 0.0
    frames: list[dict] = []
    with tempfile.TemporaryDirectory(prefix="lf_aiqc_") as tmp:
        for i, at in enumerate(frame_times(dur)):
            dst = Path(tmp) / f"frame_{i}.jpg"
            proc = runner(frame_command(ffmpeg, src, at, dst))
            data = dst.read_bytes() if dst.is_file() else b""
            if getattr(proc, "returncode", 1) != 0 or not data:
                detail = (getattr(proc, "stderr", b"") or b"")
                if isinstance(detail, bytes):
                    detail = detail.decode("utf-8", "ignore")
                raise AiQcUnavailable(
                    f"抽帧失败（{_FRAME_LABELS[i]} {at:g}s）："
                    f"{str(detail).strip()[-200:] or 'ffmpeg 无产物'}")
            frames.append({
                "at": at, "label": _FRAME_LABELS[i],
                "data_url": "data:image/jpeg;base64,"
                            + base64.b64encode(data).decode("ascii"),
            })
    return frames


# --------------------------------------------------------------------------- #
# 提示词（纯函数）
# --------------------------------------------------------------------------- #

def build_system(ref_count: int) -> str:
    ref_txt = (f"附图前 {ref_count} 张是参考图（人物/场景定妆），"
               f"其后 3 张依次是本段成片的首帧附近/中段/尾帧附近抽帧。"
               if ref_count else
               "附图 3 张依次是本段成片的首帧附近/中段/尾帧附近抽帧"
               "（本段没有参考图，人物一致性只看三帧之间是否同一人/同一服装）。")
    return (
        "你是听音画布长视频的质检员。对照本段提示词与对白，检查这一段成片"
        "抽帧有没有生成事故。只输出一个 JSON 对象，不要解释、不要代码块。\n"
        + ref_txt + "\n"
        '格式：{"score":0到100的整数,"verdict":"pass|warn|fail",'
        '"checks":{"consistency":"pass|warn|fail",'
        '"action_expression":"pass|warn|fail","text_garbage":"pass|warn|fail",'
        '"people_count":"pass|warn|fail","props":"pass|warn|fail"},'
        '"issues":[{"type":"consistency|action_expression|text_garbage|'
        'people_count|props|other","severity":"low|medium|high",'
        '"message":"具体问题，写清哪一帧、什么不对"}],'
        '"suggestion":"重跑这一段时可补充的提示词建议"}\n'
        "五项口径：\n"
        "1. consistency 人物一致性：与参考图（或三帧之间）是不是同一个人，"
        "脸/发型/服装有没有变样、换人。\n"
        "2. action_expression 动作表情：提示词/对白要求的动作与表情有没有"
        "做出来，做反/没做/表情错位算问题。\n"
        "3. text_garbage 乱字：画面里有没有乱码文字、伪字幕、招牌乱字"
        "（提示词明确要求出现的文字除外）。\n"
        "4. people_count 人数：人数与提示词/对白是否一致，有没有多出或"
        "少人、复制人。\n"
        "5. props 道具：道具/物件有没有无故增殖、消失、变形、穿模。\n"
        "判定：pass=没问题，warn=小瑕疵能忍，fail=明显事故建议重跑；"
        "verdict 取五项里最差的一档，score 与 verdict 对应"
        "（pass≥80，warn 60–79，fail<60）。没问题 issues 给空数组。\n"
        "suggestion 硬约束：只能给重跑时补充强调/负面约束的建议"
        "（如「强调全程同一人同一服装」「画面不要出现任何文字」），"
        "不得改核心剧情、对白、动作、表情，不得新增剧情/角色/道具；"
        "没问题时给空字符串。\n"
        "只输出合法 JSON。")


def build_message(prompt: str, dialogue: str, frames: list[dict],
                  ref_count: int) -> str:
    lines = ["【本段提示词】", (prompt or "").strip()[:4000] or "（未提供）"]
    if (dialogue or "").strip():
        lines += ["", "【本段对白】", dialogue.strip()[:2000]]
    frame_desc = "、".join(
        f"附图 {ref_count + i + 1}={f.get('label') or '抽帧'}"
        f"（{float(f.get('at') or 0):g}s）"
        for i, f in enumerate(frames))
    lines += ["", f"【附图顺序】{frame_desc}"
              + (f"；附图 1–{ref_count} 为参考图" if ref_count else "")]
    return "\n".join(lines)


# --------------------------------------------------------------------------- #
# 输出归一（纯函数）
# --------------------------------------------------------------------------- #

def parse_qc(raw: Any) -> dict:
    """模型输出 → dict（容忍代码围栏/前后解释）。坏 JSON 抛 AiQcUnavailable。"""
    if isinstance(raw, dict):
        return raw
    text = str(raw or "").strip()
    text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
    text = re.sub(r"\s*```\s*$", "", text)
    candidates = [text]
    i, j = text.find("{"), text.rfind("}")
    if i >= 0 and j > i:
        candidates.append(text[i:j + 1])
    for cand in candidates:
        try:
            data = json.loads(cand)
        except (ValueError, TypeError):
            continue
        if isinstance(data, dict):
            return data
    raise AiQcUnavailable("AI 质检输出不是合法 JSON，无法归一（可重试一次）")


def _norm_verdict(value: Any) -> str:
    text = str(value or "").strip().lower()
    aliases = {"ok": "pass", "passed": "pass", "通过": "pass",
               "warning": "warn", "警告": "warn",
               "failed": "fail", "error": "fail", "不通过": "fail"}
    text = aliases.get(text, text)
    return text if text in VERDICTS else ""


def _norm_check(value: Any) -> tuple[str, str]:
    """一项 check 的各种写法 → (pass|warn|fail, note)。缺失/看不懂按 warn。"""
    if isinstance(value, dict):
        status = _norm_verdict(value.get("status") or value.get("verdict")
                               or value.get("result"))
        note = str(value.get("note") or value.get("message")
                   or value.get("detail") or "").strip()
        if not status and isinstance(value.get("ok"), bool):
            status = "pass" if value["ok"] else "fail"
        return status or "warn", note
    if isinstance(value, bool):
        return ("pass" if value else "fail"), ""
    if isinstance(value, (int, float)):
        return ("pass" if value >= 80 else "warn" if value >= 60 else "fail"), ""
    return _norm_verdict(value) or "warn", ""


def _norm_severity(value: Any) -> str:
    text = str(value or "").strip().lower()
    aliases = {"critical": "high", "error": "high", "fail": "high",
               "严重": "high", "高": "high",
               "warning": "medium", "warn": "medium", "中": "medium",
               "info": "low", "minor": "low", "低": "low"}
    text = aliases.get(text, text)
    return text if text in ("low", "medium", "high") else "medium"


def _worst(*verdicts: str) -> str:
    rank = {"pass": 0, "warn": 1, "fail": 2}
    known = [v for v in verdicts if v in rank]
    return max(known, key=lambda v: rank[v]) if known else "warn"


def normalize_qc(data: Any, *, model: str = "",
                 frames: Optional[list] = None,
                 checked_at: Any = None) -> dict:
    """模型 JSON → segment.ai_qc 账目（纯函数）。

    score/verdict/checks 互相校准：verdict 取模型 verdict、五项最差档、
    score 档三者最差，避免「95 分但 consistency=fail」这种自相矛盾落账；
    score 缺失时按五项折算；两者都缺直接报错，不编分。
    """
    data = parse_qc(data)
    raw_checks = data.get("checks") if isinstance(data.get("checks"), dict) else {}
    checks: dict[str, str] = {}
    notes: dict[str, str] = {}
    for key in CHECK_KEYS:
        status, note = _norm_check(raw_checks.get(key))
        checks[key] = status
        if note:
            notes[key] = note[:300]
    score_raw = data.get("score")
    try:
        score = float(score_raw) if score_raw not in (None, "") else None
    except (TypeError, ValueError):
        score = None
    if score is None:
        if not raw_checks:
            raise AiQcUnavailable("AI 质检输出缺少 score 与 checks，无法归一")
        points = {"pass": 100.0, "warn": 70.0, "fail": 40.0}
        score = sum(points[checks[k]] for k in CHECK_KEYS) / len(CHECK_KEYS)
    score = round(min(100.0, max(0.0, score)), 1)
    if score == int(score):
        score = int(score)
    score_verdict = "pass" if score >= 80 else "warn" if score >= 60 else "fail"
    verdict = _worst(_norm_verdict(data.get("verdict")),
                     _worst(*checks.values()), score_verdict)

    issues: list[dict] = []
    for item in data.get("issues") or []:
        if isinstance(item, str):
            item = {"message": item}
        if not isinstance(item, dict):
            continue
        message = str(item.get("message") or item.get("text")
                      or item.get("detail") or "").strip()
        if not message:
            continue
        itype = str(item.get("type") or "other").strip()[:40] or "other"
        issues.append({"type": itype,
                       "severity": _norm_severity(item.get("severity")
                                                  or item.get("level")),
                       "message": message[:500]})
        if len(issues) >= 20:
            break
    # 模型只给了 checks 没写 issues：把 warn/fail 项补成问题条目，前端才有话可看
    if not issues:
        for key in CHECK_KEYS:
            if checks[key] == "pass":
                continue
            issues.append({
                "type": key,
                "severity": "high" if checks[key] == "fail" else "medium",
                "message": notes.get(key) or
                           f"{CHECK_LABELS[key]}"
                           f"{'不通过' if checks[key] == 'fail' else '有瑕疵'}"
                           "（模型未写明细节）"})
    frame_rows = []
    for f in frames or []:
        if isinstance(f, dict):
            frame_rows.append({"at": round(float(f.get("at") or 0), 3),
                               "label": str(f.get("label") or "")})
    return {
        "score": score,
        "verdict": verdict,
        "checks": checks,
        "issues": issues,
        "suggestion": str(data.get("suggestion") or "").strip()[:1000],
        "model": str(model or data.get("model") or ""),
        "checked_at": checked_at if checked_at is not None else
                      datetime.now().astimezone().isoformat(timespec="seconds"),
        "frames": frame_rows,
    }


# --------------------------------------------------------------------------- #
# 编排：抽帧 + 参考图 + vision 问答（ask 可注入）
# --------------------------------------------------------------------------- #

def _default_ask(provider: str, model: str) -> AskFn:
    """默认 ask：已配 AI 助手 + vision 模型挑选（不能看图明确报错）。"""
    async def ask(system: str, message: str, images: list) -> tuple[str, str]:
        from fastapi import HTTPException

        from . import routes_prompt_ai as prompt_ai
        try:
            agent, picked = prompt_ai._pick(provider, model)
        except HTTPException as exc:
            raise AiQcUnavailable(
                f"AI 质检用不了：{getattr(exc, 'detail', exc)}") from exc
        safe = dict(agent)
        safe["native_tools"] = False
        facts = prompt_materials.Facts(images=list(images))
        try:
            picked, _note, can_see = prompt_ai._vision_pick(safe, picked, facts)
        except Exception:        # noqa: BLE001 - 老 provider 无清单按不能看图处理
            can_see = False
        if not can_see:
            raise AiQcUnavailable(
                f"已配 AI 模型「{picked}」不能看图，AI 质检需要支持 vision "
                "的模型（在 AI 助手里换一个能看图的型号再试）")
        try:
            raw = await prompt_ai._stream_text(safe, message, picked,
                                               system, list(images))
        except Exception as exc:  # noqa: BLE001 - 上游报错统一转人话
            raise AiQcUnavailable(f"AI 质检失败：{exc}") from exc
        return raw, picked
    return ask


async def check_segment(video_path: Any, *, prompt: str = "",
                        dialogue: str = "", ref_urls: Optional[list] = None,
                        duration: Any = None, provider: str = "",
                        model: str = "", ask: Optional[AskFn] = None,
                        extract: Optional[Callable] = None,
                        collect: Optional[Callable] = None) -> dict:
    """一段成片 → ai_qc 账目。无成片/未配 AI/模型不能看图抛 AiQcUnavailable。

    ref_urls：参考图 URL 列表（最多取 3 张，经 prompt_materials.collect
    读成本地 data URL；读不到的图不带、也不假装模型看过）。
    extract/collect 可注入供单测（默认真抽帧/真采集，走线程不堵事件循环）。
    """
    src = Path(str(video_path or ""))
    if not video_path or not src.is_file():
        raise AiQcUnavailable("这一段还没有成片（或成片文件读不到），"
                              "先生成这一段再 AI 质检")
    extract_fn = extract or (lambda p: extract_frames(p, duration=duration))
    frames = await asyncio.to_thread(extract_fn, src)
    refs = [{"kind": "image", "url": str(u)}
            for u in (ref_urls or []) if str(u or "").strip()][:MAX_REF_IMAGES]
    ref_images: list[str] = []
    if refs:
        collect_fn = collect or prompt_materials.collect
        facts = await asyncio.to_thread(collect_fn, refs)
        ref_images = list(getattr(facts, "images", []) or [])[:MAX_REF_IMAGES]
    images = ref_images + [f["data_url"] for f in frames]
    system = build_system(len(ref_images))
    message = build_message(prompt, dialogue, frames, len(ref_images))
    ask_fn = ask or _default_ask(provider, model)
    last_err = ""
    for attempt in range(2):
        out = await ask_fn(system, message, images)
        raw, used_model = out if isinstance(out, tuple) else (out, model)
        try:
            return normalize_qc(raw, model=str(used_model or model),
                                frames=frames)
        except AiQcUnavailable as exc:
            last_err = str(exc)
            if attempt == 0:
                message = message + (
                    "\n\n上一次输出不可用（" + last_err[:160] + "）。"
                    "请严格只输出一个合法 JSON 对象（score/verdict/checks/"
                    "issues/suggestion），不要解释、不要代码块。")
    raise AiQcUnavailable(last_err or "AI 质检失败：模型没有返回可用结果")
