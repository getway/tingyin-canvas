# -*- coding: utf-8 -*-
"""创作台短剧配音：角色音色绑定 / 对白拆条 / 配音入队计划（docs/STUDIO.md §10）。

只做纯解析与项目数据读写：队列推进在 studio_queue（kind="dialogue"），
混音在 studio_compose。未绑音色的说话人一律明确拦截，不静默用默认声。
旧项目没有 voice / narration_voice / dialogue_audio 时按未绑/未配处理。
"""
from __future__ import annotations

import re
import time
import uuid
from typing import Any

from . import studio_store
from .studio_store import StudioError

DEFAULT_TEMPLATE = "builtin/audio-voiceclone-qwen3"
NARRATION_ID, NARRATION_SPEAKER = "narration", "旁白"
CHARS_PER_SECOND = 4.0  # 对白时长估算口径：约 4 字/秒
UNLABELED = "未标注说话人"
_CHARACTER_KINDS = ("角色", "character")
_NONE_RE = re.compile(
    r"^(?:无(?:台词|对白|旁白)?(?:[，,、].*)?|没有台词|—+|-+|none|n/a)$",
    re.IGNORECASE)
_QUOTE_RE = re.compile(
    r"(?P<before>[^「『“\"]*?)[「『“\"](?P<line>[^」』”\"]+)[」』”\"]")
_COLON_RE = re.compile(
    r"([^\s：:，。！？、；;「」『』“”\"'（）()]{1,16})\s*[：:]\s*")
_REF_RE = re.compile(
    r"^(?:https?://\S+|/assets/(?:input|output)/\S+|/api/view\?\S+"
    r"|/?[\w.\-/]+\.(?:wav|mp3|m4a|flac|ogg|aac|opus)(?:\?\S*)?)$",
    re.IGNORECASE)
_VERB_RE = re.compile(
    r"(?:低声|轻声|大声|沉声|冷声|笑着|哭着|怒道|叹道|说道|问道|答道"
    r"|说|道|问|答|喊|叫|吼)$")
def _clean_speaker(raw: str) -> str:
    text = re.sub(r"[（(][^）)]*[）)]", "", str(raw or ""))
    text = text.strip(" \t\r\n，,。；;、:：·-—")
    text = _VERB_RE.sub("", text).strip(" \t，,。；;、:：")
    if text.lower() == NARRATION_ID:
        return NARRATION_SPEAKER
    return text[:40]
def _clean_line(raw: str) -> str:
    text = str(raw or "").strip(" \t\r\n；;")
    text = re.sub(r"^[（(][^）)]*[）)]\s*", "", text)  # 句首舞台指示不念
    return text.strip(" \t\r\n；;「」『』“”\"")
def _is_none(text: str) -> bool:
    core = str(text or "").strip(" \t\r\n（）()[]【】。；;，,")
    return not core or bool(_NONE_RE.match(core))
def _split_chunks(text: str) -> list[str]:
    """按换行/分号切段（引号内不切），一镜多句逐段解析。"""
    chunks, buf, in_quote = [], [], False
    for ch in str(text or ""):
        if ch in "「『“\"":
            in_quote = True
        elif ch in "」』”\"":
            in_quote = False
        if ch in "\n；;" and not in_quote:
            chunks.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    chunks.append("".join(buf))
    return [c.strip() for c in chunks if c.strip()]
def _parse_colon(chunk: str) -> list[dict[str, str]] | None:
    chunk = re.sub(r"[（(][^）)]*[）)](?=\s*[：:])", "", chunk)
    # 台词里的时间「凌晨3:00」不是说话人：含数字且冒号后也是数字则跳过
    matches = [m for m in _COLON_RE.finditer(chunk)
               if not (any(c.isdigit() for c in m.group(1))
                       and chunk[m.end():m.end() + 1].isdigit())]
    if not matches:
        return None
    out = []
    for i, m in enumerate(matches):
        end = matches[i + 1].start() if i + 1 < len(matches) else len(chunk)
        line = _clean_line(chunk[m.end():end])
        if line and not _is_none(line):
            out.append({"speaker": _clean_speaker(m.group(1)), "line": line})
    return out or None
def _parse_before(before: str) -> tuple[list[dict[str, str]], str]:
    """引号前文本：可能是「旁白：…。林晚」混合写法。

    冒号段到最后一个句末标点为止是冒号台词，标点后残段是引号说话人；
    无冒号则整段就是引号说话人。"""
    text = str(before or "").strip(" ，,。；;、")
    m = _COLON_RE.search(text)
    if not m or (any(c.isdigit() for c in m.group(1))
                 and text[m.end():m.end() + 1].isdigit()):
        return [], _clean_speaker(text)
    rest = text[m.end():]
    cut = max(rest.rfind(c) for c in "。！？!?")
    if cut < 0:
        return [], _clean_speaker(text)
    line = _clean_line(rest[:cut + 1])
    entries = ([{"speaker": _clean_speaker(m.group(1)), "line": line}]
               if line and not _is_none(line) else [])
    return entries, _clean_speaker(rest[cut + 1:])


def _parse_chunk(chunk: str) -> list[dict[str, str]]:
    if _is_none(chunk):
        return []
    quotes = list(_QUOTE_RE.finditer(chunk))
    if quotes:
        out = []
        for m in quotes:
            entries, speaker = _parse_before(m.group("before"))
            out += entries
            line = _clean_line(m.group("line"))
            if line and not _is_none(line):
                out.append({"speaker": speaker, "line": line})
        # 引号后还跟着「角色：台词」的混合写法，残段继续按冒号格式拆
        tail = chunk[quotes[-1].end():].strip(" ，,。；;、")
        if tail:
            out += _parse_colon(tail) or []
        return out
    colon = _parse_colon(chunk)
    if colon:
        return colon
    line = _clean_line(chunk)
    if not line or _is_none(line):
        return []
    return [{"speaker": "", "line": line}]  # 纯台词未标注说话人，入队时拦截

def parse_dialogue(text: Any) -> list[dict[str, str]]:
    """分镜 dialogue 拆条：角色「台词」/ 角色：台词 / 旁白：… / 纯引号。

    一镜多句、多说话人逐条拆；无台词镜（空/无/无台词）返回空列表。
    纯引号或纯文本台词 speaker=""，由未绑拦截指路补说话人。
    """
    out: list[dict[str, str]] = []
    for chunk in _split_chunks(str(text or "")):
        out += _parse_chunk(chunk)
    return out

def estimate_seconds(line: str) -> float:
    """台词时长估算：约 4 字/秒（标点空白不计）。"""
    chars = len(re.sub(r"[\s，。！？、；：…—·,.!?;:「」『』“”\"]", "",
                       str(line or "")))
    return round(chars / CHARS_PER_SECOND, 2) if chars else 0.0



def _normalize_voice(payload: dict[str, Any]) -> dict[str, Any] | None:
    """绑定入参归一：ref_audio 空=解绑（返回 None）；非空须像 URL/媒体路径。"""
    if not isinstance(payload, dict):
        raise StudioError("音色绑定参数不合法")
    ref = str(payload.get("ref_audio") or "").strip()
    if not ref:
        return None
    if len(ref) > 2000 or not _REF_RE.match(ref):
        raise StudioError(
            "参考音频须是 URL 或媒体路径（如 /assets/output/voice.wav），"
            f"收到的是：{ref[:80]}")
    template = str(payload.get("template") or "").strip() or DEFAULT_TEMPLATE
    params = payload.get("params") or {}
    if not isinstance(params, dict):
        raise StudioError("音色 params 须是对象")
    return {"ref_audio": ref, "template": template[:200],
            "params": dict(params)}

def _assets(project: dict[str, Any]) -> list[dict[str, Any]]:
    return studio_store.stage_row(project, "asset").get("items") or []

def set_voice(project_id: str, asset_id: str,
              payload: dict[str, Any]) -> dict[str, Any]:
    """绑定/解绑音色：asset_id="narration" 存 project.narration_voice，
    普通角色存资产 item.voice；非角色资产拒绝，资产不存在 404。"""
    voice = _normalize_voice(payload or {})
    asset_id = str(asset_id or "").strip()

    def apply(p: dict[str, Any]) -> None:
        if asset_id == NARRATION_ID:
            if voice is None:
                p.pop("narration_voice", None)
            else:
                p["narration_voice"] = voice
            return
        item = next((a for a in _assets(p) if str(a.get("id")) == asset_id),
                    None)
        if item is None:
            raise StudioError("没有这条资产", 404)
        if str(item.get("kind") or "") not in _CHARACTER_KINDS:
            raise StudioError(
                f"只有角色资产能绑音色，「{item.get('name') or asset_id}」"
                f"是{item.get('kind') or '未知类型'}资产")
        if voice is None:
            item.pop("voice", None)
        else:
            item["voice"] = voice

    project = studio_store.mutate(project_id, apply)
    return {"ok": True, "asset_id": asset_id, "voice": voice,
            "project": project}

def _bound(voice: Any) -> dict[str, Any] | None:
    if not isinstance(voice, dict):
        return None
    ref = str(voice.get("ref_audio") or "").strip()
    if not ref:
        return None
    params = voice.get("params")
    return {"ref_audio": ref,
            "template": str(voice.get("template") or "").strip()
            or DEFAULT_TEMPLATE,
            "params": dict(params) if isinstance(params, dict) else {}}

def _speaker_asset(project: dict[str, Any],
                   speaker: str) -> dict[str, Any] | None:
    chars = [a for a in _assets(project)
             if str(a.get("kind") or "") in _CHARACTER_KINDS]
    exact = next((a for a in chars if str(a.get("name") or "") == speaker),
                 None)
    if exact is not None:
        return exact
    prefixed = [a for a in chars
                if str(a.get("name") or "").startswith(speaker)]
    return prefixed[0] if len(prefixed) == 1 else None

def voice_for_speaker(project: dict[str, Any],
                      speaker: str) -> tuple[dict[str, Any] | None, str]:
    """说话人 → (voice, asset_id)；未绑返回 (None, 对应资产 id 或 "")。"""
    speaker = _clean_speaker(speaker)
    if speaker == NARRATION_SPEAKER:
        return _bound(project.get("narration_voice")), NARRATION_ID
    if not speaker:
        return None, ""
    asset = _speaker_asset(project, speaker)
    if asset is None:
        return None, ""
    return _bound(asset.get("voice")), str(asset.get("id") or "")

def build_payload(voice: dict[str, Any], line: str) -> dict[str, Any]:
    """配音生成入参：模板 + 台词 + 参考音频槽（走现有 gen 管线）。"""
    return {"model_id": voice.get("template") or DEFAULT_TEMPLATE,
            "prompt": str(line or ""),
            "refs": {"audios": [voice["ref_audio"]]},
            "params": dict(voice.get("params") or {})}

def dialogue_payload(project: dict[str, Any],
                     job: dict[str, Any]) -> dict[str, Any]:
    """提交时按当前绑定组装 payload；提交前被解绑则明确失败列名。"""
    speaker = str(job.get("speaker") or "")
    voice, _ = voice_for_speaker(project, speaker)
    if voice is None:
        raise StudioError(
            f"说话人「{speaker or UNLABELED}」还没绑音色，先绑音色再配音")
    return build_payload(voice, str(job.get("line") or ""))



def _audio_entry(item: dict[str, Any], idx: int) -> dict[str, Any]:
    raw = item.get("dialogue_audio")
    entry = None
    if isinstance(raw, dict):
        entry = raw.get(str(idx), raw.get(idx))
    elif isinstance(raw, list) and 0 <= idx < len(raw):
        entry = raw[idx]
    return entry if isinstance(entry, dict) else {}

def dialogue_list(project: dict[str, Any],
                  episode_id: str | None = None) -> dict[str, Any]:
    """本集对白清单：逐镜拆条 + 估时/超长 + 绑定与配音状态合并。

    start_s/shot_start_s 是字幕时间轴预留：镜起始由各镜 duration_s 累计，
    镜内多句按 est_s 顺序排。
    """
    ep = studio_store.get_episode(project, episode_id)
    board = studio_store.stage_row(
        project, "board", str(ep["id"])).get("items") or []
    lines: list[dict[str, Any]] = []
    warnings: list[str] = []
    unbound: list[str] = []
    shot_start = 0.0
    for item in sorted(board, key=lambda i: int(i.get("no") or 0)):
        dur = float(item.get("duration_s") or 0)
        parsed = parse_dialogue(item.get("dialogue"))
        offset = 0.0
        total_est = sum(estimate_seconds(p["line"]) for p in parsed)
        for idx, part in enumerate(parsed):
            est = estimate_seconds(part["line"])
            voice, asset_id = voice_for_speaker(project, part["speaker"])
            if voice is None:
                label = part["speaker"] or UNLABELED
                if label not in unbound:
                    unbound.append(label)
            entry = _audio_entry(item, idx)
            fresh = (str(entry.get("speaker") or "") == part["speaker"]
                     and str(entry.get("line") or "") == part["line"])
            lines.append({
                "item_id": str(item.get("id") or ""),
                "shot_no": item.get("no"), "idx": idx,
                "speaker": part["speaker"], "line": part["line"],
                "est_s": est, "shot_duration_s": dur,
                "shot_start_s": round(shot_start, 2),
                "start_s": round(shot_start + offset, 2),
                "over": bool(dur and offset + est > dur),
                "voice_bound": voice is not None,
                "voice_asset_id": asset_id,
                "audio_url": str(entry.get("url") or "") if fresh else "",
                "status": str(entry.get("status") or "") if fresh else "",
                "error": str(entry.get("error") or "") if fresh else "",
            })
            offset += est
        if parsed and dur and total_est > dur:
            warnings.append(
                f"镜{item.get('no')} 台词约 {round(total_est, 1)}s 超过镜时长 "
                f"{round(dur, 1)}s，建议拆镜或精简台词")
        shot_start += dur
    return {"episode_id": str(ep["id"]),
            "episode_no": int(ep.get("no") or 1),
            "lines": lines, "unbound": unbound, "warnings": warnings,
            "total": len(lines),
            "done": sum(1 for row in lines if row["status"] == "done")}

def dialogue_tracks(project: dict[str, Any],
                    episode_id: str | None = None) -> list[dict[str, Any]]:
    """已配好（done 且台词未改）的对白轨，供混音/字幕按 start_s 排布。"""
    return [row for row in dialogue_list(project, episode_id)["lines"]
            if row["status"] == "done" and row["audio_url"]]



def plan_enqueue(project: dict[str, Any], episode_id: str | None = None,
                 item_ids: list[str] | None = None, force: bool = False,
                 dialogue_idx: int | None = None) -> list[dict[str, Any]]:
    """校验并选出要配音的条目：无对白/未绑音色明确报错列名拦截。

    已 done 且非 force、未指定 item_ids 时跳过；force 或指定 item_ids
    （含单条 retry 的 dialogue_idx）视为重生。"""
    data = dialogue_list(project, episode_id)
    lines = data["lines"]
    if isinstance(item_ids, str):
        item_ids = [item_ids]
    wanted = [str(i) for i in (item_ids or []) if i]
    if wanted:
        board = studio_store.stage_row(
            project, "board", data["episode_id"]).get("items") or []
        known = {str(i.get("id") or "") for i in board}
        missing = [i for i in wanted if i not in known]
        if missing:
            raise StudioError("有分镜条目不存在：" + "、".join(missing), 404)
        lines = [row for row in lines if row["item_id"] in wanted]
    if dialogue_idx is not None:
        lines = [row for row in lines if row["idx"] == int(dialogue_idx)]
    if not lines:
        raise StudioError("本集没有对白，先在分镜里写台词再配音"
                          if not wanted else
                          "选中的分镜没有对白，先写台词再配音")
    if not force and not wanted:
        lines = [row for row in lines if row["status"] != "done"]
    unbound = []
    for row in lines:
        if not row["voice_bound"]:
            label = row["speaker"] or UNLABELED
            if label not in unbound:
                unbound.append(label)
    if unbound:
        raise StudioError(
            "以下说话人还没绑音色，先绑音色再配音：" + "、".join(unbound))
    return lines

def apply_enqueue(project: dict[str, Any], episode_id: str,
                  candidates: list[dict[str, Any]]) -> int:
    """把候选条目写进项目 queue（kind="dialogue"），活跃任务去重。

    返回新建 job 数；条目 dialogue_audio 同步标 waiting（不动 gen_status）。
    调用方负责 mutate 落盘与 kick 推进。"""
    queue = project.setdefault(
        "queue", {"concurrency": 1, "jobs": [], "notified": False})
    queue.setdefault("jobs", [])
    active = {(str(j.get("episode_id") or ""), str(j.get("item_id") or ""),
               int(j.get("dialogue_idx") or 0))
              for j in queue["jobs"]
              if j.get("kind") == "dialogue"
              and j.get("status") in ("waiting", "claiming", "running")}
    board = studio_store.stage_row(
        project, "board", episode_id).get("items") or []
    by_id = {str(i.get("id") or ""): i for i in board}
    now = int(time.time() * 1000)
    created = 0
    for row in candidates:
        key = (episode_id, row["item_id"], int(row["idx"]))
        item = by_id.get(row["item_id"])
        if key in active or item is None:
            continue
        queue["jobs"].append({
            "id": uuid.uuid4().hex[:10], "kind": "dialogue",
            "episode_id": episode_id, "item_id": row["item_id"],
            "view": "", "dialogue_idx": int(row["idx"]),
            "speaker": row["speaker"], "line": row["line"],
            "shot_no": row["shot_no"],
            "status": "waiting", "task_id": "", "error": "",
            "claim_id": "", "claimed_at": 0,
            "created_at": now, "updated_at": 0})
        old = _audio_entry(item, int(row["idx"]))
        keep_url = (str(old.get("url") or "")
                    if str(old.get("line") or "") == row["line"] else "")
        audio = item.get("dialogue_audio")
        if not isinstance(audio, dict):
            audio = item["dialogue_audio"] = {}
        audio[str(row["idx"])] = {
            "speaker": row["speaker"], "line": row["line"],
            "url": keep_url, "status": "waiting", "error": "",
            "updated_at": now}
        active.add(key)
        created += 1
    if created:
        queue["notified"] = False
    return created

def check_job_line(item: dict[str, Any], job: dict[str, Any]) -> None:
    """提交前核对台词未被改：改过就失败指路重新入队，不念旧台词。"""
    parsed = parse_dialogue(item.get("dialogue"))
    idx = int(job.get("dialogue_idx") or 0)
    if idx >= len(parsed) or parsed[idx]["line"] != str(job.get("line") or "") \
            or parsed[idx]["speaker"] != str(job.get("speaker") or ""):
        raise StudioError("这条台词已修改，请重新入队配音")
