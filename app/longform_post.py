# -*- coding: utf-8 -*-
"""长视频导演台后期（BGM + 字幕内嵌）：post 契约归一 / cues / 校验。

post 契约（与前端 canvas-longform 同构）::

    {bgm: {file, volume, loop, fade_in, fade_out} | None,
     subtitle: {burn: bool, style: 'vertical'|'vertical-large'|'horizontal',
                speaker_prefix: bool},
     audio_policy: 'keep' | 'duck' | 'mute'}

BGM / 字幕样式归一复用 studio_post（创作台短剧后期同一份口径），非法值
明确报错不静默吞。字幕 cues 以「段行」（start/end/dialogue）为输入：
单句占满整段（保持既有 SRT 口径），段内多句按 est 估时比例顺序分布，
断行拆条复用 studio_post.wrap_text / MIN_CUE_S。合并烧入与 SRT/ASS
导出共用 build_cues，时间轴口径只有一处。

本模块不碰磁盘：validate_post 的 BGM 存在性靠注入 resolve_file
（路由层传 media.resolve_local_media），纯函数可测。
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Callable, Optional

from . import studio_post, studio_voice
from .studio_store import StudioError

AUDIO_POLICIES = ("keep", "duck", "mute")
# 缺省原声策略与前端 normalizePost 同口径：keep（原声全量）。
# 对白轨存在时 BGM 的 sidechain ducking 不受此项影响（studio_post 内做）。
DEFAULT_AUDIO_POLICY = "keep"

# prompt 里「画面：…」「镜头：…」这类是导演标注不是台词，抽字幕时不算说话人
_NON_SPEAKER_LABELS = {"画面", "镜头", "场景", "动作", "表情", "运镜", "构图",
                       "光线", "音效", "音乐", "背景", "服装", "道具", "时间",
                       "地点", "氛围", "风格", "转场", "字幕", "提示词"}
_QUOTE_LINE_RE = re.compile(r"[「『“\"]([^」』”\"]+)[」』”\"]")


class LongformPostError(ValueError):
    """post 契约不合法（路由层由 longform 转 LongformError → 400）。"""


def default_post() -> dict[str, Any]:
    """无后期设置的规范形：无 BGM、不烧字幕、原声保留。"""
    return {"bgm": None,
            "subtitle": {"burn": False, "style": studio_post.DEFAULT_STYLE,
                         "speaker_prefix": False},
            "audio_policy": DEFAULT_AUDIO_POLICY}


def _bool(value: Any, label: str) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("true", "1", "yes", "on"):
        return True
    if text in ("false", "0", "no", "off", ""):
        return False
    raise LongformPostError(f"后期设置 {label} 须是布尔值，收到的是：{value}")


def normalize_post(raw: Any) -> dict[str, Any]:
    """post 入参归一成规范形；None/缺失 → default_post()，非法明确报错。

    bgm.file 空 = 清除 BGM（None）；subtitle 缺失补默认样式；
    audio_policy 缺失 = keep。未知键忽略（前端加字段不炸旧后端）。
    """
    if raw is None:
        return default_post()
    if not isinstance(raw, dict):
        raise LongformPostError(
            f"后期设置（post）不合法：须是对象，收到的是 {type(raw).__name__}")
    bgm_raw = raw.get("bgm")
    if bgm_raw is None:
        bgm = None
    elif isinstance(bgm_raw, dict):
        item = dict(bgm_raw)
        if not str(item.get("file") or "").strip() and item.get("url"):
            item["file"] = item["url"]      # 前端个别路径带 url，归一到 file
        try:
            bgm = studio_post.normalize_bgm(item)
        except StudioError as exc:
            raise LongformPostError(str(exc)) from exc
    else:
        raise LongformPostError("后期设置 bgm 不合法：须是对象或 null")

    sub_raw = raw.get("subtitle")
    if sub_raw is None:
        sub_raw = {}
    if not isinstance(sub_raw, dict):
        raise LongformPostError("后期设置 subtitle 不合法：须是对象")
    try:
        style = studio_post.normalize_style(sub_raw.get("style"))
    except StudioError as exc:
        raise LongformPostError(str(exc)) from exc
    subtitle = {"burn": _bool(sub_raw.get("burn"), "subtitle.burn"),
                "style": style,
                "speaker_prefix": _bool(sub_raw.get("speaker_prefix"),
                                        "subtitle.speaker_prefix")}

    policy_raw = raw.get("audio_policy")
    policy = str(policy_raw or "").strip().lower() or DEFAULT_AUDIO_POLICY
    if policy not in AUDIO_POLICIES:
        raise LongformPostError(
            f"audio_policy「{policy_raw}」不合法，可选：keep/duck/mute")
    return {"bgm": bgm, "subtitle": subtitle, "audio_policy": policy}


def post_active(post: Any) -> bool:
    """这份 post 是否需要跑后期：有 BGM 或烧字幕。

    对白轨单独存在也触发后期（混音），但那是段数据不在 post 里，
    由合并阶段另行判断。坏数据按不活跃处理（归一报错在写入时已拦）。
    """
    if not isinstance(post, dict):
        return False
    bgm = post.get("bgm")
    if isinstance(bgm, dict) and str(bgm.get("file") or "").strip():
        return True
    sub = post.get("subtitle")
    return isinstance(sub, dict) and bool(sub.get("burn"))


# ------------------------------------------------------------------- 台词

def dialogue_entries(dialogue: Any) -> list[dict[str, str]]:
    """段 dialogue（字符串 / 条目列表）→ [{speaker, line}]。

    字符串走 studio_voice.parse_dialogue（角色：台词 / 角色「台词」/
    纯引号 / 纯文本）；条目 dict 认 speaker + line/text，字符串条目再解析。
    """
    out: list[dict[str, str]] = []
    if isinstance(dialogue, list):
        for item in dialogue:
            if isinstance(item, dict):
                line = str(item.get("line") or item.get("text") or "").strip()
                speaker = str(item.get("speaker") or "").strip()
                if line:
                    if speaker:
                        out.append({"speaker": speaker, "line": line})
                    else:
                        out += studio_voice.parse_dialogue(line)
            elif item:
                out += studio_voice.parse_dialogue(str(item))
    elif dialogue:
        out += studio_voice.parse_dialogue(str(dialogue))
    return [e for e in out if str(e.get("line") or "").strip()]


def prompt_dialogue_entries(prompt: Any) -> list[dict[str, str]]:
    """段 prompt 里抽台词：角色：台词（导演标注不算）优先，其次引号台词。"""
    text = str(prompt or "")
    entries = [e for e in studio_voice.parse_dialogue(text)
               if str(e.get("speaker") or "").strip()
               and str(e.get("speaker")).strip() not in _NON_SPEAKER_LABELS]
    if entries:
        return entries
    return [{"speaker": "", "line": m.strip()}
            for m in _QUOTE_LINE_RE.findall(text) if m.strip()]


def segment_dialogue_entries(seg: dict) -> list[dict[str, str]]:
    """一段的台词条目：优先段 dialogue 字段，没有再从段 prompt 抽。"""
    if not isinstance(seg, dict):
        return []
    entries = dialogue_entries(seg.get("dialogue"))
    if entries:
        return entries
    return prompt_dialogue_entries(seg.get("prompt"))


def format_entry(entry: dict[str, str]) -> str:
    speaker = str(entry.get("speaker") or "").strip()
    line = str(entry.get("line") or "").strip()
    return f"{speaker}：{line}" if speaker and line else line


# ------------------------------------------------------------------- cues

def _entry_cues(start: float, end: float, text: str, speaker: str,
                index: Any) -> list[dict[str, Any]]:
    """一条台词在 [start, end] 窗口内断行拆条（超 MAX_LINES 行拆多条顺延）。"""
    lines = studio_post.wrap_text(text)
    if not lines:
        return []
    chunks = [lines[j:j + studio_post.MAX_LINES]
              for j in range(0, len(lines), studio_post.MAX_LINES)]
    total_chars = sum(len("".join(c)) for c in chunks) or 1
    span = max(0.0, end - start)
    cues: list[dict[str, Any]] = []
    cursor = start
    for k, chunk in enumerate(chunks):
        if k == len(chunks) - 1:
            chunk_end = end
        else:
            share = len("".join(chunk)) / total_chars
            chunk_end = cursor + span * share
            # 单条至少 MIN_CUE_S（窗口装得下时），且不越过窗口尾
            chunk_end = min(max(chunk_end, cursor + studio_post.MIN_CUE_S),
                            end - 0.1 * (len(chunks) - k - 1))
            chunk_end = max(chunk_end, cursor + 0.1)
        cues.append({"start_s": round(cursor, 3),
                     "end_s": round(max(chunk_end, cursor + 0.1), 3),
                     "text": "\n".join(chunk),
                     "speaker": speaker,
                     "segment_index": index})
        cursor = chunk_end
    return cues


def build_cues(rows: Any, speaker_prefix: bool = False) -> list[dict[str, Any]]:
    """段行 → 字幕 cues（烧入 / SRT / ASS 同一份时间轴）。

    rows: [{index?, start, end, dialogue}]，dialogue 认字符串（多行
    「说话人：台词」）或条目列表。单句占满整段（既有 SRT 口径）；
    多句按 est 估时（下限 MIN_CUE_S）比例在段内顺序分布，末句收在
    段尾。无台词段不产 cue；起止不合法的段行跳过。
    """
    cues: list[dict[str, Any]] = []
    for pos, row in enumerate(rows or []):
        if not isinstance(row, dict):
            continue
        try:
            start = float(row.get("start"))
            end = float(row.get("end"))
        except (TypeError, ValueError):
            continue
        if end <= start:
            continue
        entries = dialogue_entries(row.get("dialogue"))
        if not entries:
            continue
        index = row.get("index", pos + 1)
        if len(entries) == 1:
            windows = [(start, end, entries[0])]
        else:
            weights = [max(studio_voice.estimate_seconds(e["line"]),
                           studio_post.MIN_CUE_S) for e in entries]
            total_w = sum(weights) or 1.0
            windows = []
            cursor = start
            for i, entry in enumerate(entries):
                win_end = end if i == len(entries) - 1 else \
                    cursor + (end - start) * weights[i] / total_w
                windows.append((cursor, win_end, entry))
                cursor = win_end
        for win_start, win_end, entry in windows:
            speaker = str(entry.get("speaker") or "").strip()
            text = str(entry.get("line") or "").strip()
            if speaker_prefix and speaker:
                text = f"{speaker}：{text}"
            cues += _entry_cues(win_start, win_end, text, speaker, index)
    cues.sort(key=lambda c: (c["start_s"], c["end_s"]))
    return cues


# ------------------------------------------------------------------- 校验

def validate_post(post: Any, rows: Any,
                  resolve_file: Optional[Callable[[str], Any]] = None
                  ) -> list[str]:
    """post 生成前校验 → blockers（空 = 可跑）。

    - post 本身非法（样式/policy/BGM 路径）→ 一条 blocker 说清；
    - BGM 文件不存在：resolve_file 注入时才查（路由传
      media.resolve_local_media；纯函数测试可注入假解析）；
    - 开了字幕烧入但段行里没有台词 → blocker（不静默出无字幕版）。
    rows 与 build_cues 同形（start/end/dialogue）。
    """
    try:
        norm = normalize_post(post)
    except LongformPostError as exc:
        return [str(exc)]
    blockers: list[str] = []
    bgm = norm.get("bgm")
    if bgm and resolve_file is not None:
        resolved = None
        try:
            resolved = resolve_file(str(bgm.get("file") or ""))
        except Exception:                    # noqa: BLE001 - 解析异常按不存在报
            resolved = None
        exists = bool(resolved) and (
            not isinstance(resolved, (str, Path))
            or Path(resolved).is_file())
        if not exists:
            blockers.append(
                f"BGM 文件不存在或不是本机文件：{bgm.get('file')}，"
                "重新上传或从资产库选一条再生成")
    if norm["subtitle"]["burn"] and not build_cues(rows):
        blockers.append(
            "已开启字幕烧入，但分镜里没有台词：先在分镜里写台词"
            "（段 dialogue，或提示词里写「角色：台词」），或关掉字幕烧入")
    return blockers
