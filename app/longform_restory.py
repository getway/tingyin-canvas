# -*- coding: utf-8 -*-
"""长视频保真重新分镜：只分段补衔接，保留剧情、声音类型、动作与表情。
改字或丢事实自动拒绝，最多重试两次；参考素材走 prompt_materials。
"""
from __future__ import annotations

import json
import re
from typing import Any

from . import longform_ai, longform_speech, prompt_materials, studio_voice

SEAM_MODES = ("tail-frame", "hard-cut", "action-match")
MAX_SEGMENT_SECONDS = 15.0

# total_seconds 没给（≤0）时的兜底推导口径：提示词时长标记 > 对白估时
# （约 4 字/秒 + 动作余量）> 默认 15s；结果 clamp 到 5-120s。
# 推导来源随返回带出（total_seconds_source），不再因为没填总时长报 400。
MIN_TOTAL_SECONDS = 5.0
MAX_TOTAL_SECONDS = 120.0
DEFAULT_TOTAL_SECONDS = 15.0
_DIALOGUE_CHARS_PER_SECOND = 4.0

_CN_DIGITS = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
              "六": 6, "七": 7, "八": 8, "九": 9}
_NUM = r"(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百]+)"
_UNIT = r"(分钟|分|min(?:ute)?s?|秒钟|秒|secs?|s)"

# 核心动作 / 表情词表：原提示词里出现过的，必须在分段结果里出现。
# 只收明确的动作与表情词，不收场景/服装等可由参考图承载的描写。
_CORE_WORDS = (
    # 动作
    "走", "跑", "冲", "追", "逃", "跳", "跃", "翻", "滚", "爬", "跪", "站", "坐", "躺",
    "转身", "回头", "抬头", "低头", "点头", "摇头", "挥手", "伸手", "抓住", "握住", "推开",
    "拉住", "抱住", "拥抱", "亲吻", "打", "踢", "刺", "砍", "射", "挡", "躲", "摔", "倒下",
    "站起", "起身", "弯腰", "鞠躬", "递", "接过", "扔", "抛", "举起", "放下", "打开", "关上",
    "推门", "敲门", "上车", "下车", "骑", "驾驶", "游泳", "潜水", "飞", "落下", "升起",
    "唱", "跳舞", "弹", "吹", "喝", "吃", "哭", "笑", "喊", "叫", "吼", "叹气", "喘气",
    "颤抖", "发抖", "僵住", "愣住", "后退", "靠近", "逼近", "转身离开", "冲出去",
    # 表情 / 情绪外显
    "微笑", "大笑", "冷笑", "苦笑", "皱眉", "瞪", "怒视", "凝视", "注视", "闭眼", "睁眼",
    "流泪", "落泪", "眼眶泛红", "咬牙", "抿嘴", "张嘴", "惊讶", "震惊", "愤怒", "悲伤",
    "恐惧", "害怕", "紧张", "害羞", "脸红", "苍白", "阴沉", "温柔", "冷漠", "坚定", "犹豫",
    "绝望", "欣喜", "激动", "平静", "严肃", "慌张", "得意", "羞愧", "委屈",
)


class RestoryUnavailable(Exception):
    """给用户看的失败原因（未配 AI / 保真校验不过 / 输出不可用）。"""


_SPEAKER_MAX = 8   # 说话人标签最长字数：「按参考图生成连贯视频：」这种说明句冒号不是对白


def core_dialogue(original: str) -> list[dict[str, str]]:
    """只认引号台词、短标签冒号与 <d>；说明句不强行转成旁白。"""
    text = str(original or "")
    quoted = {m.group(1).strip() for m in re.finditer(
        r"[「『“\"]([^」』”\"]{2,})[」』”\"]", text)}
    seen: list[dict[str, str]] = []
    for row in studio_voice.parse_dialogue(text):
        line = str(row.get("line") or "").strip()
        speaker = str(row.get("speaker") or "").strip()
        if not line or re.search(r"</?d>", line, re.I):
            continue
        if line not in quoted and (not speaker or len(speaker) > _SPEAKER_MAX):
            continue   # 没引号又没有短说话人：是叙述/说明句，不算对白
        if all(r["line"] != line for r in seen):
            seen.append({"speaker": speaker, "line": line})
    for m in re.finditer(r"[「『“\"]([^」』”\"]{2,})[」』”\"]", text):
        line = m.group(1).strip()
        if line and all(r["line"] != line for r in seen):
            seen.append({"speaker": "", "line": line})
    for row in longform_speech.entries(text):
        item = next((r for r in seen if r["line"] == row["line"] and
                     r.get("kind", row["kind"]) == row["kind"]), None)
        if item is None:
            item = {"speaker": row["cue"], "line": row["line"]}
            seen.append(item)
        item["kind"] = row["kind"]
    return seen


def core_keywords(original: str) -> list[str]:
    """原提示词里出现的核心动作/表情词（去重、长词优先避免子串误判）。"""
    text = str(original or "")
    hits = [w for w in _CORE_WORDS if w in text]
    return [w for w in hits if not any(w != o and w in o for o in hits)]


def _seg_text(seg: dict) -> str:
    parts = [str(seg.get(k) or "") for k in
             ("prompt", "dialogue", "action_start", "action_end",
              "expression", "blocking", "seam_note", "label")]
    return "\n".join(p for p in parts if p)


def check_fidelity(original: str, segments: list[dict]) -> dict[str, Any]:
    """保真校验：对白逐字 + 核心动作/表情关键词覆盖。返回差异清单。"""
    joined = "\n".join(_seg_text(s) for s in segments if isinstance(s, dict))
    dialogue = core_dialogue(original)
    missing_dialogue = [d for d in dialogue if d["line"] not in joined]
    keywords = core_keywords(original)
    missing_keywords = [w for w in keywords if w not in joined]
    changed = longform_speech.type_changes(original, segments)
    return {
        "ok": not missing_dialogue and not missing_keywords and not changed,
        "changed_speech_types": changed,
        "dialogue_total": len(dialogue),
        "dialogue_kept": len(dialogue) - len(missing_dialogue),
        "missing_dialogue": missing_dialogue,
        "keywords_total": len(keywords),
        "keywords_kept": len(keywords) - len(missing_keywords),
        "missing_keywords": missing_keywords,
    }


def dialogue_fit_error(segments: list[dict]) -> str:
    """段内台词按约 4 字/秒估不得超过段时长（与生成前清单同一口径）。

    否则 AI 分镜看着完整，一点生成就被清单拦住「第 N 段台词约需 Xs，超过段长 Ys」
    （2026-12-23 现场：第 1 段 15s 台词塞进 5s 段）。返回 '' 表示全部装得下。
    """
    from . import longform_preflight
    for i, s in enumerate(segments or []):
        if not isinstance(s, dict):
            continue
        dlg_s = longform_preflight._dialogue_seconds(s.get("dialogue"))
        dur = _float(s.get("duration"))
        if dlg_s > 0 and dur > 0 and dlg_s > dur + 0.01:
            return (f"第 {i + 1} 段台词约需 {dlg_s:g}s，超过段长 {dur:g}s："
                    "把台词拆到更多段，或拉长该段（总时长不变就多切几段）")
    return ""


def _float(v: Any, default: float = 0.0) -> float:
    try:
        return float(v) if v not in (None, "") else default
    except (TypeError, ValueError):
        return default


def _cn_number(raw: str) -> float:
    """阿拉伯/中文数字 → float（三十=30、一百二十=120）；认不出回 0。"""
    text = str(raw or "").strip()
    try:
        return float(text)
    except ValueError:
        pass
    total, current = 0, 0
    for ch in text:
        if ch in _CN_DIGITS:
            current = _CN_DIGITS[ch]
        elif ch == "十":
            total += (current or 1) * 10
            current = 0
        elif ch == "百":
            total += (current or 1) * 100
            current = 0
        else:
            return 0.0
    return float(total + current)


def _to_seconds(value: float, unit: str) -> float:
    return value * 60.0 if unit.startswith(("分", "min")) else value


def _marker_seconds(original: str) -> tuple[float, str]:
    """提示词里的时长标记 → (总秒数, 命中原文)；没命中 (0, "")。

    只认「总时长/全片/X秒视频」这类总长表述与时间轴区间末点
    （0-5秒、5-10秒 → 10），不认「每段5秒」这类段长表述。
    """
    text = str(original or "")
    explicit = re.search(
        r"(?:总时长|总长|全片|整片|整条|duration|total(?:_seconds)?)"
        r"\s*(?:为|是|约|:|：|=)?\s*(" + _NUM + r")\s*" + _UNIT,
        text, re.I)
    if not explicit:
        explicit = re.search(
            r"(?:时长)\s*(?:为|是|约|:|：|=)\s*(" + _NUM + r")\s*" + _UNIT,
            text, re.I)
    if not explicit:
        explicit = re.search(
            r"(" + _NUM + r")\s*" + _UNIT +
            r"\s*(?:的)?\s*(?:长视频|短视频|视频|短片|影片|片子)",
            text, re.I)
    if explicit:
        secs = _to_seconds(_cn_number(explicit.group(1)), explicit.group(2))
        if secs > 0:
            return secs, explicit.group(0)
    # 时间轴区间：0-5秒 / 5~10s / 00:25-00:30，取最大末点
    ends: list[float] = []
    for m in re.finditer(r"(\d+(?:\.\d+)?)\s*[-~—–至]\s*(\d+(?:\.\d+)?)"
                         r"\s*(?:秒钟|秒|secs?|s)(?![a-zA-Z0-9])", text, re.I):
        ends.append(float(m.group(2)))
    for m in re.finditer(r"(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)\s*[-~—–至]\s*"
                         r"(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)", text):
        h, mi, s = m.groups()[3:]
        ends.append(int(h or 0) * 3600 + int(mi) * 60 + float(s))
    if ends and max(ends) > 0:
        return max(ends), f"时间轴末点 {max(ends):g}s"
    return 0.0, ""


def derive_total_seconds(original: str,
                         dialogue: list[dict] | None = None) -> dict:
    """total_seconds ≤0 兜底推导：标记 > 对白估时 > 默认，clamp 5-120。

    返回 {seconds, source, detail}；source ∈ prompt_marker/dialogue/default，
    detail 是给用户看的一句推导说明（随 restoryboard 返回与 notes 带出）。
    对白估时：台词字数（去标点空白）/4 字每秒 + 动作余量
    （对白时长的 30%，至少 2 秒，留动作/表情/转场）。
    """
    marked, hit = _marker_seconds(original)
    if marked > 0:
        seconds = round(min(MAX_TOTAL_SECONDS,
                            max(MIN_TOTAL_SECONDS, marked)), 1)
        return {"seconds": seconds, "source": "prompt_marker",
                "detail": f"按提示词时长标记「{hit}」推导总时长 {seconds:g} 秒"}
    rows = dialogue if dialogue is not None else core_dialogue(original)
    # 只认真对白（带说话人或引号里的台词）：parse_dialogue 会把无引号
    # 叙述整句当台词行，那是字幕口径，拿来估时的话无对白提示词永远
    # 落不到默认 15s
    quoted = {m.group(1).strip() for m in re.finditer(
        r"[「“\"]([^」”\"]{2,})[」”\"]", str(original or ""))}
    rows = [d for d in rows if isinstance(d, dict)
            and (str(d.get("speaker") or "").strip()
                 or str(d.get("line") or "").strip() in quoted)]
    chars = sum(len(re.sub(r"[\s，。！？、；：「」“”\"'‘’（）()…—·,.!?;:]+",
                           "", str(d.get("line") or ""))) for d in rows)
    if chars > 0:
        speak = chars / _DIALOGUE_CHARS_PER_SECOND
        margin = max(2.0, speak * 0.3)
        seconds = round(min(MAX_TOTAL_SECONDS,
                            max(MIN_TOTAL_SECONDS, speak + margin)), 1)
        return {"seconds": seconds, "source": "dialogue",
                "detail": (f"按对白 {chars} 字推导总时长 {seconds:g} 秒"
                           f"（约 4 字/秒念 {speak:.1f} 秒 + 动作余量 "
                           f"{margin:.1f} 秒）")}
    return {"seconds": DEFAULT_TOTAL_SECONDS, "source": "default",
            "detail": f"提示词没写时长也没有对白，按默认 {DEFAULT_TOTAL_SECONDS:g} 秒分段"}


def normalize_segments(raw: Any, *, total: float, max_segment: float,
                       refs: list[dict]) -> list[dict]:
    """AI 输出 → 节点段表口径（start/end/prompt/shotLabel/anchor/seam/refs）。

    时长：AI 给 duration 或 start/end；总时长对齐目标（等比缩放后末段补齐），
    单段超上限直接报错让 AI 重写，不静默截断剧情。
    """
    rows = raw.get("segments") if isinstance(raw, dict) else raw
    if not isinstance(rows, list) or not rows:
        raise RestoryUnavailable("AI 没有返回分段结果")
    segs: list[dict] = []
    for i, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        dur = _float(row.get("duration"))
        if dur <= 0:
            dur = _float(row.get("end")) - _float(row.get("start"))
        if dur <= 0:
            dur = 5.0
        if dur > max_segment + 0.01:
            raise RestoryUnavailable(
                f"第 {i + 1} 段 {dur:g} 秒超过单段上限 {max_segment:g} 秒，需要再拆细")
        prompt = str(row.get("prompt") or "").strip()
        if not prompt:
            raise RestoryUnavailable(f"第 {i + 1} 段没有提示词")
        seam = str(row.get("seam") or ("tail-frame" if i else "hard-cut")).strip()
        if seam not in SEAM_MODES:
            seam = "tail-frame" if i else "hard-cut"
        segs.append({
            "shotLabel": str(row.get("label") or f"镜头{i + 1}"),
            "duration": round(dur, 2),
            "prompt": prompt,
            "dialogue": str(row.get("dialogue") or "").strip(),
            "shot_scale": str(row.get("shot_scale") or "").strip(),
            "camera": str(row.get("camera") or "").strip(),
            "blocking": str(row.get("blocking") or "").strip(),
            "action_start": str(row.get("action_start") or "").strip(),
            "action_end": str(row.get("action_end") or "").strip(),
            "expression": str(row.get("expression") or "").strip(),
            "seam": seam if i else "hard-cut",
            "seam_note": str(row.get("seam_note") or "").strip(),
            "_ref_pictures": row.get("ref_pictures"),
            "_ref_videos": row.get("ref_videos"),
            "_ref_audios": row.get("ref_audios"),
        })
    if not segs:
        raise RestoryUnavailable("AI 返回的分段不可用")
    # 总时长对齐：等比缩放，单段仍守上限
    if total > 0:
        cur = sum(s["duration"] for s in segs)
        if cur > 0 and abs(cur - total) > 0.05:
            scale = total / cur
            for s in segs:
                s["duration"] = round(max(1.0, s["duration"] * scale), 2)
                if s["duration"] > max_segment + 0.01:
                    raise RestoryUnavailable(
                        f"按总时长 {total:g} 秒缩放后单段超过上限 {max_segment:g} 秒，"
                        "请增加段数或缩短总时长")
            drift = round(total - sum(s["duration"] for s in segs), 2)
            segs[-1]["duration"] = round(segs[-1]["duration"] + drift, 2)
    _assign_refs(segs, refs)
    start = 0.0
    for i, s in enumerate(segs):
        s["index"] = i + 1
        s["start"] = round(start, 2)
        s["end"] = round(start + s["duration"], 2)
        s["anchor"] = i > 0 and s["seam"] in ("tail-frame", "action-match")
        start = s["end"]
    return segs


def _ref_rows(refs: list[dict], kind: str) -> list[dict]:
    return [r for r in refs if isinstance(r, dict)
            and str(r.get("kind") or "").lower() in
            ({"picture": ("picture", "image"), "video": ("video",),
              "audio": ("audio",)}[kind]) and str(r.get("url") or "").strip()]


def _is_character_ref(row: dict) -> bool:
    name = str(row.get("name") or "") + str(row.get("role") or "")
    return any(k in name for k in ("角色", "人物", "character", "主角", "定妆"))


def _pick(rows: list[dict], idxs: Any, default_all: bool) -> list[str]:
    urls = [str(r["url"]) for r in rows]
    if isinstance(idxs, list) and idxs:
        out = []
        for v in idxs:
            try:
                i = int(v) - 1
            except (TypeError, ValueError):
                continue
            if 0 <= i < len(urls) and urls[i] not in out:
                out.append(urls[i])
        if out:
            return out
    return list(urls) if default_all else []


def _assign_refs(segs: list[dict], refs: list[dict]) -> None:
    """参考素材按段分配：人物图全段、场景图按 AI 指定段、音频绑对白段。

    AI 没指定时：图片全段跟随（与现有公共参考口径一致），
    音频只挂有对白的段，视频全段共享。
    """
    pics, vids, auds = (_ref_rows(refs, "picture"), _ref_rows(refs, "video"),
                        _ref_rows(refs, "audio"))
    char_urls = [str(r["url"]) for r in pics if _is_character_ref(r)]
    for s in segs:
        images = _pick(pics, s.pop("_ref_pictures", None), default_all=True)
        for u in char_urls:            # 人物图每段必挂
            if u not in images:
                images.insert(0, u)
        s["images"] = images or None
        s["refMode"] = "custom" if images else "inherit"
        s["ref_videos"] = _pick(vids, s.pop("_ref_videos", None), default_all=True)
        s["ref_audios"] = _pick(auds, s.pop("_ref_audios", None),
                                default_all=bool(s.get("dialogue")))


def _system(total: float, max_segment: float, dialogue: list[dict],
            keywords: list[str], audio_mode: str = "condition",
            target_segments: int = 0) -> str:
    mode_rule = ("【数字人对口型】围绕驱动音频稳定演绎，只在自然气口或段落转换处切段，保持口型连贯不编造歌词。"
                 if audio_mode == "drive" else
                 "【多参生视频】同场景连续动作尽量合并在同一段，只在明确换场、时间跳跃或单段过长时切段。")
    seg_hint = f"建议总段数尽量不超过 {target_segments} 段（能更少就更少）。" if target_segments > 0 else ""
    lines = [
        "你是听音画布长视频的重新分镜师。只输出一个 JSON 对象，不要解释、不要代码块。",
        '格式：{"segments":[{"label":"镜头1 · 短标题","duration":12,"shot_scale":"景别","camera":"机位/运镜",'
        '"blocking":"站位调度","action_start":"段首动作姿态","action_end":"段尾动作姿态","expression":"表情",'
        '"dialogue":"说话人「台词原文」","seam":"tail-frame|hard-cut|action-match","seam_note":"与上一段如何衔接",'
        '"ref_pictures":[1],"ref_videos":[],"ref_audios":[],"prompt":"本段完整生成提示词"}]}',
        f"0. 核心原则（分段越少越好，避免多次接续劣化）：{mode_rule}在不超过 {max_segment:g} 秒前提下优先合并成长段"
        "（≤15秒尽量1段、20–30秒尽量2段），严禁切碎成3–5秒。" + seg_hint,
        "1. 核心剧情、对白、动作、表情一字不改、不删、不新增剧情；只决定切段位置与衔接。",
        "2. 声音原文逐字保留在 dialogue 与 prompt，类型不可互换（对白=开口，自白=不张嘴心声，旁白=画外叙述）；"
        "<d> 画外声写 says in an off-screen voiceover 并明确 lips remain completely closed。动作表情词原样保留。",
        f"3. 单段时长 1–{max_segment:g} 秒" + (f"，各段之和等于总时长 {total:g} 秒。" if total > 0 else "，总时长按内容合理给。") +
        "音频建议切点仅作辅助，不得编造歌词或声称精确识别节拍。",
        "4. seam：同场景用 tail-frame，动作延续用 action-match，换场才用 hard-cut；seam_note 写清承接姿态或运动方向。",
        "5. 参考素材按编号分配：人物图全段挂，场景图挂对应段，音频挂有对白段；正文用 <Picture N>/<Video N>/<Audio N>。",
        "6. prompt 自包含（画面+动作+表情+对白+衔接），不写时间码；每段台词按约 4 字/秒估算不得超过该段 duration。",
    ]
    if dialogue:
        lines.append("必须逐字保留的对白：" + "；".join(
            f"{d['speaker']}（{longform_speech.LABELS.get(d.get('kind'), '对白')}）「{d['line']}」" for d in dialogue))
    if keywords:
        lines.append("必须原样保留的动作/表情词：" + "、".join(keywords))
    return "\n".join(lines)


def _user(original: str, total: float, facts_brief: str,
          audio_text: str, feedback: str) -> str:
    lines = ["【原分镜提示词（核心剧情/对白/动作/表情不许改）】", original[:12000]]
    if facts_brief:
        lines += ["", "【已连参考素材】", facts_brief]
    if audio_text:
        lines += ["", "【参考音频台词信息】", audio_text[:2000]]
    lines += ["", f"【目标总时长】{total:g} 秒" if total > 0 else "【目标总时长】按内容合理决定"]
    if feedback:
        lines += ["", "【上一次被保真校验拒绝，请修正后重新输出完整 JSON】", feedback]
    return "\n".join(lines)


def _feedback(fidelity: dict) -> str:
    bits = []
    for d in fidelity.get("missing_dialogue") or []:
        bits.append(f"对白被改/丢失：「{d['line']}」必须逐字出现")
    for d in fidelity.get("changed_speech_types") or []:
        bits.append(f"声音类型被改：「{d['line']}」必须保留为{d['label']}，dialogue 与 prompt 均须标明")
    if fidelity.get("missing_keywords"):
        bits.append("动作/表情词丢失：" + "、".join(fidelity["missing_keywords"]) +
                    "，必须原样写回对应段")
    return "；".join(bits)


async def restoryboard(payload: dict[str, Any]) -> dict:
    """原提示词 + 参考素材 → 保真重新分镜；失败抛 RestoryUnavailable。"""
    from . import routes_prompt_ai as prompt_ai
    payload = payload if isinstance(payload, dict) else {}
    original = str(payload.get("prompt") or payload.get("script") or "").strip()
    if not original:
        raise RestoryUnavailable("先在公共参数写原分镜提示词，再 AI 重新分镜")
    total = _float(payload.get("total_seconds"))
    max_segment = _float(payload.get("max_segment_seconds")) or MAX_SEGMENT_SECONDS
    refs = payload.get("refs") if isinstance(payload.get("refs"), list) else []
    dialogue, keywords = core_dialogue(original), core_keywords(original)
    # 没填总时长不再 400：标记/对白/默认兜底推导，来源随返回注明
    if total > 0:
        total_source, total_detail = "payload", f"按填写的总时长 {total:g} 秒分段"
    else:
        derived = derive_total_seconds(original, dialogue)
        total = float(derived["seconds"])
        total_source, total_detail = derived["source"], derived["detail"]
    try:
        agent, model, facts, images, vision_note = await longform_ai._prepare(payload)
    except longform_ai.AiPlanUnavailable as exc:
        raise RestoryUnavailable(str(exc)) from exc
    system = _system(total, max_segment, dialogue, keywords,
                     str(payload.get("audio_mode") or "condition"), int(_float(payload.get("target_segments")) or 0))
    feedback = ""
    last_err = ""
    for attempt in range(3):       # 首发 + 保真拒绝重写最多 2 次
        message = _user(original, total, prompt_materials.brief(facts),
                        str(payload.get("audio_text") or ""), feedback)
        try:
            raw = await prompt_ai._stream_text(agent, message, model, system, images)
        except Exception as exc:   # noqa: BLE001
            raise RestoryUnavailable(f"AI 重新分镜失败：{exc}") from exc
        try:
            data = json.loads(re.search(r"\{.*\}", raw or "", re.S).group(0))
            segs = normalize_segments(data, total=total,
                                      max_segment=max_segment, refs=refs)
        except (AttributeError, json.JSONDecodeError) as exc:
            last_err = "模型没有返回合法 JSON 分段"
            feedback = last_err + "，请严格只输出 JSON 对象。"
            continue
        except RestoryUnavailable as exc:
            last_err = str(exc)
            feedback = last_err
            continue
        fidelity = check_fidelity(original, segs)
        # 台词装不下只在总时长是用户给定（payload）时拦截：推导出来的总时长本身
        # 是估时兜底，卡死会与 derive_total_seconds 的容差互相打架。
        fit_err = dialogue_fit_error(segs) if total_source == "payload" else ""
        if fidelity["ok"] and not fit_err:
            notes = [vision_note] if vision_note else []
            if total_source != "payload":
                notes.append(total_detail)
            notes.append(
                f"保真校验通过：对白 {fidelity['dialogue_kept']}/{fidelity['dialogue_total']} "
                f"逐字保留，动作/表情词 {fidelity['keywords_kept']}/{fidelity['keywords_total']} 覆盖")
            return {"segments": segs, "duration": round(sum(s["duration"] for s in segs), 2),
                    "total_seconds": total,
                    "total_seconds_source": total_source,
                    "total_seconds_detail": total_detail,
                    "fidelity": fidelity, "notes": notes,
                    "materials": facts.as_dict(),
                    "ai": {"provider": str(agent.get("id") or ""), "model": model}}
        last_err = _feedback(fidelity)
        if fit_err:
            last_err = (last_err + "；" + fit_err) if last_err else fit_err
        feedback = last_err
    raise RestoryUnavailable(
        "AI 重新分镜被保真校验拒绝（已自动重写 2 次仍不过）："
        + (last_err or "输出不可用") + "。原分镜未被修改。")
