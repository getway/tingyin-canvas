# -*- coding: utf-8 -*-
"""创作台二期：题材/对标助手、合成清单导出与真拼接。"""
from __future__ import annotations

import asyncio
import json as _json
import re
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from . import agent_providers as providers
from . import (media, media_tools, procutil, studio_gates, studio_post,
               studio_skills, studio_store, studio_voice)
from .studio_run import _collect, _pick_agent, locks_text, style_text
from .studio_store import StudioError

_ADVICE_RE = re.compile(r"^(题材|受众|卖点|风险|风格|画幅|理由)[:：]\s*(.+)$", re.M)


def topic_advice(
    project_id: str, idea: str = "", benchmark: str = "", *,
    agent_id: str = "", model: str = "",
    pick_agent: Callable = _pick_agent, collect: Callable = _collect
) -> dict[str, Any]:
    """题材/对标助手：输出写入立项锁草稿（不确认，硬门仍由用户点确认）。"""
    project = studio_store.get_project(project_id)
    skill = studio_skills.get_skill("topic-advisor")
    if not skill or not skill["enabled"]:
        raise StudioError("题材助手 skill 被停用了，到 设置 → 创作台 Skills 里启用")
    source = (idea or "").strip() or str(project.get("source_text") or "")
    if not source and not benchmark.strip():
        raise StudioError("先填想法或对标作品名")
    prompt = studio_skills.render(skill["template"], {
        "source": source, "item": benchmark.strip() or "（无）",
        "locks": locks_text(project), "style": style_text(project),
        "upstream": ""})
    agent, resolved = pick_agent(agent_id, model) if (agent_id or model) else pick_agent()
    safe = dict(agent)
    safe["native_tools"] = False
    try:
        text = asyncio.run(collect(safe, prompt, resolved))
    except providers.ProviderError as exc:
        raise StudioError(f"模型调用失败：{exc}", 502) from exc
    if not text.strip():
        raise StudioError("模型没有返回内容", 502)
    fields = {k: v.strip() for k, v in _ADVICE_RE.findall(text)}
    proposed: dict[str, Any] = {}
    if fields.get("题材"):
        proposed["genre"] = fields["题材"][:120]
    if fields.get("风格"):
        proposed["style"] = fields["风格"][:200]
    if fields.get("画幅") in studio_store.ASPECTS:
        proposed["aspect"] = fields["画幅"]
    # 锁硬约束：已有题材/风格或已确认的锁不被助手改写，冲突明示返回；
    # 只有空白项才填草稿（不确认，硬门仍由用户点确认）。
    locks = project.get("locks") or {}
    conflicts = studio_gates.lock_conflicts(project, proposed)
    patch = {
        k: v for k, v in proposed.items()
        if not str(locks.get(k) or "").strip()
        or (k == "aspect" and not locks.get("confirmed")
            and not str(locks.get("genre") or "").strip())}
    key_map = {"题材": "genre", "风格": "style", "画幅": "aspect"}
    kept = [c for c in conflicts
            if not any(label in c for label, key in key_map.items()
                       if key in patch)]
    if patch:
        studio_store.set_locks(project_id, patch, confirm=False)
    studio_store.set_stage(project_id, "lock",
                           {"content": text, "status": "draft"})
    return {"advice": fields, "content": text, "conflicts": kept,
            "applied": patch, "project": studio_store.get_project(project_id)}


def compose_list(project_id: str,
                 episode_id: str | None = None) -> dict[str, Any]:
    """合成清单（按集）：按分镜顺序列片段、时长合计、缺失标记。

    不烧卡、不假装成片；缺省当前集。"""
    project = studio_store.get_project(project_id)
    ep = studio_store.get_episode(project, episode_id)
    board = studio_store.stage_row(
        project, "board", str(ep["id"])).get("items") or []
    clips, total, missing = [], 0.0, 0
    for item in sorted(board, key=lambda i: int(i.get("no") or 0)):
        url = str(item.get("output_url") or "")
        dur = float(item.get("duration_s") or 0)
        total += dur
        if not url:
            missing += 1
        clips.append({"no": item.get("no"), "item_id": item.get("id"),
                      "action": item.get("action") or "",
                      "dialogue": item.get("dialogue") or "",
                      "duration_s": dur, "output_url": url,
                      "missing": not url})
    return {"title": project.get("title") or "", "clips": clips,
            "episode_id": str(ep["id"]),
            "episode_no": int(ep.get("no") or 1),
            "episode_title": ep.get("title") or "",
            "total_duration_s": round(total, 1), "missing": missing,
            "ready": bool(clips) and missing == 0}


def compose_export(project_id: str, fmt: str = "text",
                   episode_id: str | None = None) -> dict[str, Any]:
    data = compose_list(project_id, episode_id)
    if fmt == "json":
        return {"format": "json", "filename": "compose-list.json",
                "content": _json.dumps(data, ensure_ascii=False, indent=1)}
    lines = [f"《{data['title']}》第{data.get('episode_no', 1)}集合成清单",
             f"总时长 {data['total_duration_s']}s · 缺失 {data['missing']} 段", ""]
    for clip in data["clips"]:
        lines.append(
            f"镜{clip['no']}（{clip['duration_s']}s）{clip['action']}"
            + (f" 台词：{clip['dialogue']}" if clip["dialogue"] else "")
            + (f"\n  {clip['output_url']}" if clip["output_url"]
               else "\n  [缺失：还没生成]"))
    return {"format": "text", "filename": "compose-list.txt",
            "content": "\n".join(lines)}


# 混音策略归一住 studio_post（避免 post→compose 成环），这里转出兼容旧调用。
AUDIO_POLICIES = studio_post.AUDIO_POLICIES
normalize_audio_policy = studio_post.normalize_audio_policy


def build_mix_command(ffmpeg: str, base: Path,
                      tracks: list[tuple[Path, float]], policy: str,
                      out: Path, has_base_audio: bool = True,
                      duration_s: float = 0) -> list[str]:
    """混音 ffmpeg 命令（纯构造可单测）：对白轨 adelay 到镜起始时间后 amix。

    keep=原声全量+对白，duck=原声 volume=0.25，mute=只对白；
    原片无音轨时 keep/duck 退化为只对白。"""
    policy = normalize_audio_policy(policy)
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
           "-i", str(base)]
    for path, _start in tracks:
        cmd += ["-i", str(path)]
    filters, labels = [], []
    if policy != "mute" and has_base_audio:
        gain = "volume=0.25," if policy == "duck" else ""
        filters.append(
            f"[0:a]{gain}aresample=48000,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo[base]")
        labels.append("[base]")
    for i, (_path, start) in enumerate(tracks, start=1):
        ms = max(0, int(round(float(start) * 1000)))
        filters.append(
            f"[{i}:a]aresample=48000,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"adelay={ms}|{ms}[d{i}]")
        labels.append(f"[d{i}]")
    mix_dur = "first" if "[base]" in labels else "longest"
    filters.append(
        "".join(labels)
        + f"amix=inputs={len(labels)}:duration={mix_dur}:normalize=0,"
          "alimiter=limit=0.95,apad[aout]")
    cmd += ["-filter_complex", ";".join(filters),
            "-map", "0:v", "-map", "[aout]",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k"]
    if duration_s and float(duration_s) > 0:
        cmd += ["-t", f"{float(duration_s):.3f}"]
    cmd += ["-movflags", "+faststart", str(out)]
    return cmd


def mix_dialogue(base: Path, tracks: list[tuple[Path, float]],
                 policy: str, duration_s: float = 0) -> str:
    """把对白轨混进拼接成片，产物落 media output 目录返回 url。"""
    ffmpeg = media_tools.ffmpeg_exe()
    if not ffmpeg:
        raise StudioError("本机没有 ffmpeg，无法混入对白音频", 501)
    name = f"compose_mix_{int(time.time())}_{uuid.uuid4().hex[:6]}.mp4"
    out = media.media_path_for_save(name, "output")
    cmd = build_mix_command(ffmpeg, base, tracks, policy, out,
                            has_base_audio=media_tools.has_audio(base),
                            duration_s=duration_s)
    try:
        proc = procutil.run_hidden(cmd, timeout=300)
    except (OSError, subprocess.SubprocessError) as exc:
        raise StudioError(f"对白混音失败：{exc}", 502) from exc
    if proc.returncode != 0 or not out.is_file() or out.stat().st_size == 0:
        detail = (proc.stderr or b"").decode("utf-8", "ignore")[-500:]
        raise StudioError(f"对白混音失败：{detail.strip() or 'ffmpeg 无产物'}",
                          502)
    media.schedule_warm_video(out)
    return media.output_url(name, "output")


def run_post(base: Path, tracks: list[tuple[Path, float]], policy: str,
             duration_s: float = 0,
             bgm: tuple[Path, dict[str, Any]] | None = None,
             subtitle_ass_text: str | None = None) -> str:
    """统一后期一趟 ffmpeg：对白+原声策略+BGM（ducking）+字幕烧入。

    烧入/混音任一失败明确报错，不静默产出无字幕/无 BGM 版。"""
    ffmpeg = media_tools.ffmpeg_exe()
    if not ffmpeg:
        raise StudioError("本机没有 ffmpeg，无法做字幕/BGM 后期", 501)
    name = f"compose_post_{int(time.time())}_{uuid.uuid4().hex[:6]}.mp4"
    out = media.media_path_for_save(name, "output")
    ass_path = None
    if subtitle_ass_text is not None:
        ass_path = out.with_suffix(".ass")
        ass_path.write_text(subtitle_ass_text, encoding="utf-8")
    cmd = studio_post.build_post_command(
        ffmpeg, base, tracks, policy, out,
        has_base_audio=media_tools.has_audio(base),
        duration_s=duration_s, bgm=bgm, subtitle_ass=ass_path)
    try:
        proc = procutil.run_hidden(cmd, timeout=600)
    except (OSError, subprocess.SubprocessError) as exc:
        raise StudioError(f"字幕/BGM 后期失败：{exc}", 502) from exc
    finally:
        if ass_path is not None:
            ass_path.unlink(missing_ok=True)
    if proc.returncode != 0 or not out.is_file() or out.stat().st_size == 0:
        detail = (proc.stderr or b"").decode("utf-8", "ignore")[-500:]
        what = "字幕烧入" if subtitle_ass_text is not None else "音频混音"
        raise StudioError(
            f"{what}失败：{detail.strip() or 'ffmpeg 无产物'}", 502)
    media.schedule_warm_video(out)
    return media.output_url(name, "output")


def compose_run(project_id: str,
                episode_id: str | None = None,
                audio_policy: str | None = None,
                subtitle_burn: bool = False,
                subtitle_style: str | None = None,
                speaker_prefix: bool = False) -> dict[str, Any]:
    """真拼接（按集）：接现有 canvas compose（ffmpeg）；缺片段如实报错。

    有已配对白音频时按 audio_policy（keep/duck/mute，缺省 duck）混音：
    对白按镜起始时间（duration_s 累计，镜内按 est_s 顺序）adelay+amix。
    集上设了 BGM 则混入（循环/淡入淡出/对白 ducking）；subtitle_burn
    时按对白时间轴烧入字幕（无对白明确报错，不静默出无字幕版）。
    无对白音频/无 BGM/不烧字幕时行为与旧版一致。"""
    policy = normalize_audio_policy(audio_policy)
    style_key = studio_post.normalize_style(subtitle_style)
    data = compose_list(project_id, episode_id)
    if not data["clips"]:
        raise StudioError("还没有分镜，先完成分镜阶段")
    if data["missing"]:
        raise StudioError(f"还有 {data['missing']} 段没生成，补齐再合成")
    # 后期前置校验：烧字幕无对白/BGM 非本机文件在拼接前就拦截，不白跑
    project = studio_store.get_project(project_id)
    episode = studio_store.get_episode(project, data["episode_id"])
    bgm_cfg = studio_post.episode_bgm(episode)
    ass_text = None
    cue_count = 0
    if subtitle_burn:
        cues = studio_post.build_cues(
            project, data["episode_id"],
            speaker_prefix=bool(speaker_prefix))
        if not cues["cues"]:
            raise StudioError(
                f"第{data['episode_no']}集没有对白，无法烧入字幕，"
                "先在分镜里写台词或关掉字幕烧入")
        cue_count = cues["total"]
        ass_text = studio_post.render_ass(cues["cues"], style_key)
    bgm = None
    if bgm_cfg:
        bgm_path = media.resolve_local_media(bgm_cfg["file"])
        if not bgm_path or not bgm_path.is_file():
            raise StudioError(
                f"BGM 文件不是本机文件，无法混音：{bgm_cfg['file'][:80]}")
        bgm = (bgm_path, bgm_cfg)
    paths = []
    for clip in data["clips"]:
        path = media.resolve_local_media(clip["output_url"])
        if not path or not path.is_file():
            raise StudioError(f"镜{clip['no']} 的产物不是本机文件，无法拼接："
                              f"{clip['output_url'][:80]}")
        paths.append(path)
    from .routes_canvas_tools import _compose
    try:
        result = _compose(paths, "", "none", "keep", 24,
                          "FontName=Microsoft YaHei,FontSize=28,"
                          "PrimaryColour=&H00FFFFFF,Outline=2,Shadow=1", False)
    except Exception as exc:
        raise StudioError(f"合成失败：{exc}", 502) from exc
    items = result.get("items") or []
    url = str(items[0].get("url") or "") if items else ""
    if not url:
        raise StudioError("合成没有产出文件", 502)
    ep_id = data["episode_id"]
    base_url = url
    rows = studio_voice.dialogue_tracks(project, ep_id)
    if rows or bgm_cfg or ass_text is not None:
        base = media.resolve_local_media(url)
        if not base or not base.is_file():
            raise StudioError(f"拼接产物不是本机文件，无法做后期：{url[:80]}")
        tracks: list[tuple[Path, float]] = []
        for row in rows:
            path = media.resolve_local_media(row["audio_url"])
            if not path or not path.is_file():
                raise StudioError(
                    f"镜{row['shot_no']} 对白音频不是本机文件，无法混音："
                    f"{row['audio_url'][:80]}")
            tracks.append((path, float(row["start_s"])))
        url = run_post(base, tracks, policy,
                       duration_s=data["total_duration_s"], bgm=bgm,
                       subtitle_ass_text=ass_text)
    def _record(p: dict[str, Any]) -> None:
        p["compose_url"] = url
        studio_store.get_episode(p, ep_id)["compose_url"] = url
    studio_store.mutate(project_id, _record)
    return {"url": url, "base_url": base_url, "clips": len(paths),
            "episode_id": ep_id, "episode_no": data["episode_no"],
            "total_duration_s": data["total_duration_s"],
            "audio_policy": policy, "dialogue_tracks": len(rows),
            "subtitle_burned": ass_text is not None,
            "subtitle_cues": cue_count, "subtitle_style": style_key,
            "bgm": bool(bgm_cfg)}
