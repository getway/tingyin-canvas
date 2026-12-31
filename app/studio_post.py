# -*- coding: utf-8 -*-
"""创作台短剧后期：字幕生成/烧入 + BGM 轨（docs/STUDIO.md §11）。

字幕时间轴复用 studio_voice.dialogue_list 的 lines（start_s/est_s/
speaker/line），不另建数据模型；BGM 存集上 episode.bgm。合成时由
studio_compose 把对白轨+原声策略+BGM+字幕烧入合并成一次 ffmpeg。
字幕与 BGM 各走一条独立轨，合成时一次混音烧入，避免多次重编码。
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from . import studio_store, studio_voice
from .studio_store import StudioError

AUDIO_POLICIES = ("keep", "duck", "mute")


def normalize_audio_policy(value: Any) -> str:
    """混音策略归一：缺省 duck（原声压低让对白）；非法值明确报错。

    住在 studio_post（叶子侧）：studio_compose 已依赖本模块，
    反过来延迟 import compose 会成环（import_lint 门禁）。
    """
    policy = str(value or "").strip().lower() or "duck"
    if policy not in AUDIO_POLICIES:
        raise StudioError(
            f"audio_policy「{value}」不合法，可选：keep/duck/mute")
    return policy


MIN_CUE_S = 1.2          # 单条字幕最小显示时长
MAX_CHARS = 18           # 单行最长字数（竖屏口径），超长自动断行
MAX_LINES = 2            # 单条最多行数，超出拆成多条顺延
_BGM_RE = re.compile(
    r"^(?:/assets/(?:input|output)/\S+|/api/view\?\S+"
    r"|/?[\w.\-/]+\.(?:wav|mp3|m4a|flac|ogg|aac|opus)(?:\?\S*)?)$",
    re.IGNORECASE)
_BREAK_AFTER = "，。！？、；：…,.!?;:"

# 字幕样式预设：PlayRes 与字号/底边距按画幅缩放，白字黑描边
SUBTITLE_STYLES: dict[str, dict[str, Any]] = {  # hardcode-ok: 字幕样式预设数据，非工具清单
    "vertical": {"label": "竖屏短剧（底部安全区）", "play_res": (1080, 1920),
                 "font_size": 56, "margin_v": 220, "margin_lr": 60,
                 "outline": 3},
    "horizontal": {"label": "横屏（底部）", "play_res": (1920, 1080),
                   "font_size": 48, "margin_v": 70, "margin_lr": 80,
                   "outline": 3},
    "vertical-large": {"label": "竖屏大字", "play_res": (1080, 1920),
                       "font_size": 72, "margin_v": 260, "margin_lr": 48,
                       "outline": 4},
}
DEFAULT_STYLE = "vertical"
_FONT = "Noto Sans CJK SC"


def normalize_style(value: Any) -> str:
    style = str(value or "").strip() or DEFAULT_STYLE
    if style not in SUBTITLE_STYLES:
        raise StudioError(
            f"字幕样式「{value}」不合法，可选："
            + "/".join(SUBTITLE_STYLES))
    return style


def wrap_text(text: str, max_chars: int = MAX_CHARS) -> list[str]:
    """按最长字数断行：优先在标点后断，其次硬断；返回行列表。"""
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    if not text:
        return []
    lines: list[str] = []
    rest = text
    while len(rest) > max_chars:
        window = rest[:max_chars + 1]
        cut = -1
        for i, ch in enumerate(window):
            if ch in _BREAK_AFTER and i >= max_chars // 2:
                cut = i + 1
        if cut < 0:
            cut = max_chars
        lines.append(rest[:cut].strip())
        rest = rest[cut:].strip()
    if rest:
        lines.append(rest)
    return lines


def build_cues(project: dict[str, Any], episode_id: str | None = None,
               speaker_prefix: bool = False,
               max_chars: int = MAX_CHARS) -> dict[str, Any]:
    """本集字幕 cues：复用对白时间轴，含断行/拆条/最小时长/不重叠。

    无对白返回 cues=[]（由调用方决定报错口径，不静默产空字幕文件）。"""
    data = studio_voice.dialogue_list(project, episode_id)
    rows = data["lines"]
    cues: list[dict[str, Any]] = []
    for i, row in enumerate(rows):
        start = float(row["start_s"])
        est = float(row["est_s"] or 0)
        nxt = float(rows[i + 1]["start_s"]) if i + 1 < len(rows) else None
        end = start + max(est, MIN_CUE_S)
        if nxt is not None and nxt > start:
            end = min(end, nxt)
        if end <= start:
            end = start + MIN_CUE_S
        text = str(row["line"] or "").strip()
        if speaker_prefix and str(row.get("speaker") or "").strip():
            text = f"{row['speaker']}：{text}"
        lines = wrap_text(text, max_chars)
        # 超过 MAX_LINES 行拆成多条，时长按字数比例顺延
        chunks = [lines[j:j + MAX_LINES]
                  for j in range(0, len(lines), MAX_LINES)] or [[text]]
        total_chars = sum(len("".join(c)) for c in chunks) or 1
        cursor = start
        for k, chunk in enumerate(chunks):
            share = len("".join(chunk)) / total_chars
            chunk_end = end if k == len(chunks) - 1 else \
                round(cursor + (end - start) * share, 3)
            cues.append({"start_s": round(cursor, 3),
                         "end_s": round(max(chunk_end, cursor + 0.1), 3),
                         "text": "\n".join(chunk),
                         "speaker": row.get("speaker") or "",
                         "shot_no": row.get("shot_no")})
            cursor = chunk_end
    return {"episode_id": data["episode_id"],
            "episode_no": data["episode_no"], "cues": cues,
            "total": len(cues)}


def _srt_ts(seconds: float) -> str:
    ms = max(0, int(round(float(seconds) * 1000)))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _ass_ts(seconds: float) -> str:
    cs = max(0, int(round(float(seconds) * 100)))
    h, cs = divmod(cs, 360000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def render_srt(cues: list[dict[str, Any]]) -> str:
    blocks = []
    for i, cue in enumerate(cues, start=1):
        blocks.append(f"{i}\n{_srt_ts(cue['start_s'])} --> "
                      f"{_srt_ts(cue['end_s'])}\n{cue['text']}")
    return "\n\n".join(blocks) + ("\n" if blocks else "")


def render_ass(cues: list[dict[str, Any]],
               style: str = DEFAULT_STYLE) -> str:
    preset = SUBTITLE_STYLES[normalize_style(style)]
    res_x, res_y = preset["play_res"]
    head = (
        "[Script Info]\n"
        "Title: 听音短剧字幕\n"
        "ScriptType: v4.00+\n"
        f"PlayResX: {res_x}\nPlayResY: {res_y}\n"
        "WrapStyle: 2\nScaledBorderAndShadow: yes\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, "
        "OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, "
        "ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Default,{_FONT},{preset['font_size']},&H00FFFFFF,"
        f"&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,"
        f"{preset['outline']},1,2,{preset['margin_lr']},"
        f"{preset['margin_lr']},{preset['margin_v']},1\n\n"
        "[Events]\n"
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, "
        "MarginV, Effect, Text\n")
    events = []
    for cue in cues:
        text = str(cue["text"]).replace("\\", "\\\\") \
            .replace("{", "｛").replace("}", "｝").replace("\n", "\\N")
        events.append(f"Dialogue: 0,{_ass_ts(cue['start_s'])},"
                      f"{_ass_ts(cue['end_s'])},Default,,0,0,0,,{text}")
    return head + "\n".join(events) + ("\n" if events else "")


def export_subtitles(project_id: str, fmt: str = "srt",
                     episode_id: str | None = None,
                     speaker_prefix: bool = False,
                     style: str | None = None) -> dict[str, Any]:
    """导出本集字幕 SRT/ASS；无对白明确报错，不产空文件。"""
    fmt = str(fmt or "srt").strip().lower()
    if fmt not in ("srt", "ass"):
        raise StudioError(f"字幕格式「{fmt}」不合法，可选：srt/ass")
    style_key = normalize_style(style)
    project = studio_store.get_project(project_id)
    data = build_cues(project, episode_id, speaker_prefix=speaker_prefix)
    if not data["cues"]:
        raise StudioError(
            f"第{data['episode_no']}集没有对白，无法生成字幕，"
            "先在分镜里写台词")
    content = render_srt(data["cues"]) if fmt == "srt" else \
        render_ass(data["cues"], style_key)
    return {"format": fmt,
            "filename": f"subtitle-ep{data['episode_no']}.{fmt}",
            "content": content, "cues": data["total"],
            "episode_id": data["episode_id"],
            "episode_no": data["episode_no"], "style": style_key}


# ------------------------------------------------------------------- BGM

def _clamp_float(value: Any, default: float, lo: float, hi: float,
                 label: str) -> float:
    if value is None or value == "":
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        raise StudioError(f"BGM {label}须是数字，收到的是：{value}")
    return round(min(hi, max(lo, num)), 3)


def normalize_bgm(payload: dict[str, Any]) -> dict[str, Any] | None:
    """BGM 入参归一：file 空=清除（None）；只收上传/资产库路径，不收 URL。"""
    if not isinstance(payload, dict):
        raise StudioError("BGM 参数不合法")
    file = str(payload.get("file") or "").strip()
    if not file:
        return None
    if file.lower().startswith(("http://", "https://")):
        raise StudioError("BGM 不支持 URL，请上传文件或从资产库选路径")
    if len(file) > 2000 or not _BGM_RE.match(file):
        raise StudioError(
            "BGM 须是上传/资产库音频路径（如 /assets/input/bgm.mp3），"
            f"收到的是：{file[:80]}")
    loop = payload.get("loop", True)
    return {"file": file,
            "volume": _clamp_float(payload.get("volume"), 0.25, 0.0, 1.0,
                                   "音量"),
            "loop": loop is True or str(loop).strip().lower()
                    in ("true", "1", "yes"),
            "fade_in": _clamp_float(payload.get("fade_in"), 1.0, 0.0, 10.0,
                                    "淡入"),
            "fade_out": _clamp_float(payload.get("fade_out"), 2.0, 0.0, 10.0,
                                     "淡出")}


def set_bgm(project_id: str, episode_id: str | None,
            payload: dict[str, Any]) -> dict[str, Any]:
    """设置/清除集级 BGM：存 episode.bgm，file 空清除。"""
    bgm = normalize_bgm(payload or {})
    holder: dict[str, Any] = {}

    def apply(p: dict[str, Any]) -> None:
        ep = studio_store.get_episode(p, episode_id)
        if bgm is None:
            ep.pop("bgm", None)
        else:
            ep["bgm"] = bgm
        holder["episode_id"] = str(ep["id"])
        holder["episode_no"] = int(ep.get("no") or 1)

    project = studio_store.mutate(project_id, apply)
    return {"ok": True, "bgm": bgm, "project": project, **holder}


def episode_bgm(episode: dict[str, Any]) -> dict[str, Any] | None:
    """读集 BGM（旧集无 bgm 返回 None，坏数据按无 BGM 处理不炸合成）。"""
    raw = episode.get("bgm")
    if not isinstance(raw, dict) or not str(raw.get("file") or "").strip():
        return None
    try:
        return normalize_bgm(raw)
    except StudioError:
        return None


# ------------------------------------------------------- 统一后期 ffmpeg

def _escape_filter_path(path: Path) -> str:
    """ass filter 路径转义（冒号/引号/反斜杠）。"""
    text = str(path).replace("\\", "/")
    return text.replace(":", "\\:").replace("'", "\\'")


def build_post_command(ffmpeg: str, base: Path,
                       tracks: list[tuple[Path, float]], policy: str,
                       out: Path, has_base_audio: bool = True,
                       duration_s: float = 0,
                       bgm: tuple[Path, dict[str, Any]] | None = None,
                       subtitle_ass: Path | None = None) -> list[str]:
    """统一后期命令（纯构造可单测）：对白+原声策略+BGM+字幕烧入一趟。

    BGM：loop 补齐到成片时长、volume、afade 淡入淡出；有对白轨时
    sidechaincompress 以对白混音为侧链自动压低 BGM（ducking）。
    烧字幕需重编码视频（libx264），不烧则视频 copy。"""
    policy = normalize_audio_policy(policy)
    duration = float(duration_s or 0)
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
           "-i", str(base)]
    for path, _start in tracks:
        cmd += ["-i", str(path)]
    bgm_index = None
    if bgm is not None:
        bgm_index = 1 + len(tracks)
        if bgm[1].get("loop"):
            cmd += ["-stream_loop", "-1"]
        cmd += ["-i", str(bgm[0])]

    fmt = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo"
    filters: list[str] = []
    labels: list[str] = []
    if policy != "mute" and has_base_audio:
        gain = "volume=0.25," if policy == "duck" else ""
        filters.append(f"[0:a]{gain}{fmt}[base]")
        labels.append("[base]")
    dialogue_label = ""
    if tracks:
        dlg_labels = []
        for i, (_path, start) in enumerate(tracks, start=1):
            ms = max(0, int(round(float(start) * 1000)))
            filters.append(f"[{i}:a]{fmt},adelay={ms}|{ms}[d{i}]")
            dlg_labels.append(f"[d{i}]")
        if len(dlg_labels) == 1:
            filters.append(f"{dlg_labels[0]}anull[dlg]")
        else:
            filters.append(
                "".join(dlg_labels)
                + f"amix=inputs={len(dlg_labels)}:duration=longest:"
                  "normalize=0[dlg]")
        dialogue_label = "[dlg]"
        labels.append(dialogue_label)
    if bgm is not None and bgm_index is not None:
        cfg = bgm[1]
        chain = [fmt, f"volume={float(cfg.get('volume', 0.25)):.3f}"]
        if duration > 0:
            chain.append(f"atrim=0:{duration:.3f}")
            chain.append("asetpts=PTS-STARTPTS")
        fade_in = float(cfg.get("fade_in") or 0)
        fade_out = float(cfg.get("fade_out") or 0)
        if fade_in > 0:
            chain.append(f"afade=t=in:st=0:d={fade_in:.3f}")
        if fade_out > 0 and duration > fade_out:
            chain.append(
                f"afade=t=out:st={duration - fade_out:.3f}:d={fade_out:.3f}")
        filters.append(f"[{bgm_index}:a]{','.join(chain)}[bgmpre]")
        if dialogue_label:
            # ducking：对白混音分一路做侧链，压低 BGM（简单可测版）
            filters.append("[dlg]asplit=2[dlgmain][dlgsc]")
            labels[labels.index("[dlg]")] = "[dlgmain]"
            filters.append(
                "[bgmpre][dlgsc]sidechaincompress=threshold=0.02:"
                "ratio=8:attack=20:release=300[bgm]")
        else:
            filters.append("[bgmpre]anull[bgm]")
        labels.append("[bgm]")
    if not labels:
        raise StudioError("没有可混的音轨（无原声/对白/BGM）")
    mix_dur = "first" if "[base]" in labels else "longest"
    filters.append(
        "".join(labels)
        + f"amix=inputs={len(labels)}:duration={mix_dur}:normalize=0,"
          "alimiter=limit=0.95,apad[aout]")
    cmd += ["-filter_complex", ";".join(filters)]
    if subtitle_ass is not None:
        cmd += ["-vf", f"ass='{_escape_filter_path(subtitle_ass)}'"]
    cmd += ["-map", "0:v", "-map", "[aout]"]
    if subtitle_ass is not None:
        cmd += ["-c:v", "libx264", "-crf", "18", "-preset", "medium",
                "-pix_fmt", "yuv420p"]
    else:
        cmd += ["-c:v", "copy"]
    cmd += ["-c:a", "aac", "-b:a", "192k"]
    if duration > 0:
        cmd += ["-t", f"{duration:.3f}"]
    cmd += ["-movflags", "+faststart", str(out)]
    return cmd
