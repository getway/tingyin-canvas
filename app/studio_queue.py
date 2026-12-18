# -*- coding: utf-8 -*-
"""创作台二期：生成队列（资产回填/分镜批量）、题材助手、合成清单与真拼接。

队列状态持久化在项目 queue 里，并发上限可配（默认 1）；提交走 gen_api.submit、
查状态走 tasks.get，薄封装可注入假实现供单测驱动状态机。硬门与一期一致：
立项锁未确认一律拒绝入队；无渠道时任务如实记 failed，不假装排队。
"""
from __future__ import annotations

import asyncio
import re
import threading
import time
import uuid
from typing import Any

from . import studio_run, studio_skills, studio_store
from . import agent_providers as providers
from .studio_run import (_collect, _fill_board_prompts, _pick_agent,
                         genre_rules, locks_text, style_text)
from .studio_store import StudioError

# ---------------------------------------------------------------- 二期：生成队列
# 资产逐个生图与分镜批量生成共用一条项目级队列：状态持久化在项目 queue 里，
# 并发上限可配（默认 1）；worker 线程推进，GET 队列时也顺手推进一次（双保险）。
# 提交/查状态走可注入的薄封装，单测用假实现驱动状态机，不碰真渠道。
QUEUE_KINDS = ("asset", "shot")
_JOB_ACTIVE = ("waiting", "running")

def _submit_gen(payload: dict[str, Any]) -> dict[str, Any]:
    from . import gen_api
    return gen_api.submit(payload)

def _task_state(task_id: str) -> dict[str, Any] | None:
    from . import tasks
    return tasks.get(task_id)

def _task_output_url(task: dict[str, Any], kind: str) -> str:
    result = task.get("result") or {}
    for item in result.get("items") or []:
        if isinstance(item, dict) and item.get("url"):
            return str(item["url"])
    for key in ("images", "videos", "audios") if kind == "asset" else \
            ("videos", "images", "audios"):
        urls = result.get(key) or []
        if urls:
            return str(urls[0])
    for out in result.get("outputs") or []:
        if isinstance(out, dict) and out.get("url"):
            return str(out["url"])
        if isinstance(out, str) and out:
            return out
    return ""

def _queue_of(project: dict[str, Any]) -> dict[str, Any]:
    queue = project.setdefault("queue", {"concurrency": 1, "jobs": [],
                                         "notified": False})
    queue.setdefault("concurrency", 1)
    queue.setdefault("jobs", [])
    queue.setdefault("notified", False)
    return queue

def _item_of(project: dict[str, Any], kind: str, item_id: str) -> dict | None:
    stage = "asset" if kind == "asset" else "board"
    items = ((project.get("stages") or {}).get(stage) or {}).get("items") or []
    return next((i for i in items if i.get("id") == item_id), None)

def _asset_payload(project: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    locks = project.get("locks") or {}
    model = str(locks.get("model") or "h3")
    template = {"krea2": "builtin/krea2-character",
                "moss": "builtin/moss-t2i"}.get(model, "builtin/qwen21-turbo-t2i")
    prompt = str(item.get("prompt") or item.get("desc") or item.get("name") or "")
    style = style_text(project)
    if style and style not in prompt:
        prompt = f"{prompt}，{style}" if prompt else style
    rules = genre_rules(project)
    if rules:
        prompt += "。" + rules
    return {"model_id": template, "prompt": prompt,
            "params": {"aspect": locks.get("aspect")}}

def _shot_payload(project: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    if not item.get("prompt"):
        _fill_board_prompts(project, [item])
    model = str((project.get("locks") or {}).get("model") or "h3")
    payload: dict[str, Any] = {
        "prompt": item["prompt"],
        "params": {"duration": item.get("duration_s") or 5,
                   "aspect": (project.get("locks") or {}).get("aspect")}}
    if model in ("h3", "seedance"):
        payload["model_id"] = "builtin/h3-full-single"
    return payload

def enqueue(project_id: str, kind: str, item_ids: list[str] | None = None,
            concurrency: int | None = None) -> dict[str, Any]:
    """入队（单条=一个 id，批量=多 id 或空=全部未完成）；硬门与一期一致。"""
    if kind not in QUEUE_KINDS:
        raise StudioError(f"没有这个队列类型：{kind}")
    project = studio_store.get_project(project_id)
    studio_store.require_runnable(project, "generate")
    stage = "asset" if kind == "asset" else "board"
    items = ((project.get("stages") or {}).get(stage) or {}).get("items") or []
    if not items:
        raise StudioError("还没有可生成的条目，先完成"
                          + ("资产" if kind == "asset" else "分镜") + "阶段")
    wanted = [str(i) for i in (item_ids or []) if i]
    if wanted:
        known = {i.get("id") for i in items}
        missing = [i for i in wanted if i not in known]
        if missing:
            raise StudioError("有条目不存在：" + "、".join(missing), 404)
        targets = wanted
    else:
        done_key = "image_url" if kind == "asset" else "output_url"
        targets = [i["id"] for i in items if not i.get(done_key)]
        if not targets:
            raise StudioError("全部条目都已有产物；要重生请逐条点「重生」")

    def apply(p: dict[str, Any]) -> None:
        queue = _queue_of(p)
        if concurrency is not None:
            queue["concurrency"] = max(1, min(8, int(concurrency)))
        active = {(j["kind"], j["item_id"]) for j in queue["jobs"]
                  if j["status"] in _JOB_ACTIVE}
        for item_id in targets:
            if (kind, item_id) in active:
                continue  # 已在队里不重复排
            queue["jobs"].append({
                "id": uuid.uuid4().hex[:10], "kind": kind, "item_id": item_id,
                "status": "waiting", "task_id": "", "error": "",
                "created_at": int(time.time() * 1000), "updated_at": 0})
            item = _item_of(p, kind, item_id)
            if item is not None:
                item["gen_status"] = "waiting"
                item["gen_error"] = ""
        queue["notified"] = False
    studio_store.mutate(project_id, apply)
    _ensure_worker()
    return queue_status(project_id)

def retry_job(project_id: str, job_id: str) -> dict[str, Any]:
    project = studio_store.get_project(project_id)
    job = next((j for j in _queue_of(project)["jobs"] if j["id"] == job_id), None)
    if job is None:
        raise StudioError("没有这个队列任务", 404)
    if job["status"] != "failed":
        raise StudioError("只有失败的任务能重试")
    return enqueue(project_id, job["kind"], [job["item_id"]])

def _reap(project: dict[str, Any], queue: dict[str, Any]) -> bool:
    """回收已结束的运行中任务，产物回填条目。"""
    changed = False
    for job in queue["jobs"]:
        if job["status"] != "running" or not job.get("task_id"):
            continue
        task = _task_state(job["task_id"])
        item = _item_of(project, job["kind"], job["item_id"])
        if task is None:
            job.update(status="failed", error="任务记录不存在（可能服务重启后过期）")
        elif str(task.get("status") or "") == "succeeded":
            url = _task_output_url(task, job["kind"])
            if url:
                job.update(status="done", error="")
                if item is not None:
                    item["image_url" if job["kind"] == "asset"
                         else "output_url"] = url
                    item.update(gen_status="done", gen_error="")
            else:
                job.update(status="failed", error="任务成功但没有产物链接")
        elif str(task.get("status") or "") in ("failed", "cancelled"):
            job.update(status="failed",
                       error=str(task.get("error") or "生成失败")[:500])
            if item is not None:
                item.update(gen_status="failed", gen_error=job["error"])
        else:
            continue
        changed = True
    return changed

def _release(project: dict[str, Any], queue: dict[str, Any]) -> bool:
    """按并发上限放行等待任务（提交失败如实记 failed）。"""
    running = sum(1 for j in queue["jobs"] if j["status"] == "running")
    limit = max(1, min(8, int(queue.get("concurrency") or 1)))
    changed = False
    for job in queue["jobs"]:
        if running >= limit:
            break
        if job["status"] != "waiting":
            continue
        item = _item_of(project, job["kind"], job["item_id"])
        if item is None:
            job.update(status="failed", error="条目已被删除")
            changed = True
            continue
        payload = (_asset_payload(project, item) if job["kind"] == "asset"
                   else _shot_payload(project, item))
        try:
            task = _submit_gen(payload)
        except Exception as exc:  # 无渠道/模型停用等如实记失败，不假装排队
            job.update(status="failed", error=f"生成提交失败：{exc}"[:500])
            item.update(gen_status="failed", gen_error=job["error"])
            changed = True
            continue
        job.update(status="running",
                   task_id=str(task.get("id") or task.get("task_id") or ""),
                   error="")
        item.update(task_id=job["task_id"], gen_status="running")
        running += 1
        changed = True
    return changed

def _advance(project_id: str) -> None:
    """推进一格：回收已结束任务、按并发上限放行等待任务、全完时通知。"""
    project = studio_store.get_project(project_id)
    queue = _queue_of(project)
    reaped, released = _reap(project, queue), _release(project, queue)
    if reaped or released:
        for job in queue["jobs"]:
            job["updated_at"] = int(time.time() * 1000)
        snapshot = project
        studio_store.mutate(project_id, lambda p: p.update(
            queue=snapshot["queue"], stages=snapshot["stages"]))
    jobs = queue["jobs"]
    if jobs and not queue.get("notified") and \
            all(j["status"] in ("done", "failed") for j in jobs):
        done = sum(1 for j in jobs if j["status"] == "done")
        studio_store.mutate(project_id,
                            lambda p: _queue_of(p).update(notified=True))
        _notify_done(project, done, len(jobs) - done)

def _notify_done(project: dict[str, Any], done: int, failed: int) -> None:
    """全部完成通知：复用仙宫云通知渠道（未启用渠道时静默，前端 toast 兜底）。"""
    try:
        from . import xgy_notify
        xgy_notify.dispatch(
            "studio_done", "AI 创作台生成完成",
            f"项目「{project.get('title')}」队列全部结束：成功 {done}、失败 {failed}。"
            "回创作台查看产物。")
    except Exception:
        pass  # 通知失败不影响生成结果本身

_WORKER_LOCK = threading.Lock()
_WORKER_ON = False

def _ensure_worker() -> None:
    global _WORKER_ON
    with _WORKER_LOCK:
        if _WORKER_ON:
            return
        _WORKER_ON = True
    threading.Thread(target=_worker_loop, daemon=True,
                     name="studio-queue").start()

def _worker_loop() -> None:
    global _WORKER_ON
    try:
        while True:
            active = False
            for row in studio_store.list_projects():
                try:
                    project = studio_store.get_project(row["id"])
                except StudioError:
                    continue
                if any(j["status"] in _JOB_ACTIVE
                       for j in _queue_of(project)["jobs"]):
                    active = True
                    try:
                        _advance(row["id"])
                    except Exception:
                        pass
            if not active:
                return
            time.sleep(2)
    finally:
        with _WORKER_LOCK:
            _WORKER_ON = False

def queue_status(project_id: str) -> dict[str, Any]:
    _advance(project_id)
    project = studio_store.get_project(project_id)
    queue = _queue_of(project)
    counts = {s: sum(1 for j in queue["jobs"] if j["status"] == s)
              for s in ("waiting", "running", "done", "failed")}
    return {"queue": queue, "counts": counts, "project": project}

# ---------------------------------------------------------------- 二期：题材助手
_ADVICE_RE = re.compile(r"^(题材|受众|卖点|风险|风格|画幅|理由)[:：]\s*(.+)$", re.M)

def topic_advice(project_id: str, idea: str = "",
                 benchmark: str = "") -> dict[str, Any]:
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
    agent, model = _pick_agent()
    safe = dict(agent)
    safe["native_tools"] = False
    try:
        text = asyncio.run(_collect(safe, prompt, model))
    except providers.ProviderError as exc:
        raise StudioError(f"模型调用失败：{exc}", 502) from exc
    if not text.strip():
        raise StudioError("模型没有返回内容", 502)
    fields = {k: v.strip() for k, v in _ADVICE_RE.findall(text)}
    patch: dict[str, Any] = {}
    if fields.get("题材"):
        patch["genre"] = fields["题材"][:120]
    if fields.get("风格"):
        patch["style"] = fields["风格"][:200]
    if fields.get("画幅") in studio_store.ASPECTS:
        patch["aspect"] = fields["画幅"]
    # 写草稿：set_locks 不带 confirm；已确认的锁会被撤销（改锁口径一致）
    if patch:
        studio_store.set_locks(project_id, patch, confirm=False)
    studio_store.set_stage(project_id, "lock",
                           {"content": text, "status": "draft"})
    return {"advice": fields, "content": text,
            "project": studio_store.get_project(project_id)}

# ---------------------------------------------------------------- 二期：合成清单
def compose_list(project_id: str) -> dict[str, Any]:
    """合成清单：按分镜顺序列片段、时长合计、缺失标记（不烧卡、不假装成片）。"""
    project = studio_store.get_project(project_id)
    board = ((project.get("stages") or {}).get("board") or {}).get("items") or []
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
            "total_duration_s": round(total, 1), "missing": missing,
            "ready": bool(clips) and missing == 0}

def compose_export(project_id: str, fmt: str = "text") -> dict[str, Any]:
    data = compose_list(project_id)
    if fmt == "json":
        import json as _json
        return {"format": "json", "filename": "compose-list.json",
                "content": _json.dumps(data, ensure_ascii=False, indent=1)}
    lines = [f"《{data['title']}》合成清单",
             f"总时长 {data['total_duration_s']}s · 缺失 {data['missing']} 段", ""]
    for clip in data["clips"]:
        lines.append(
            f"镜{clip['no']}（{clip['duration_s']}s）{clip['action']}"
            + (f" 台词：{clip['dialogue']}" if clip["dialogue"] else "")
            + (f"\n  {clip['output_url']}" if clip["output_url"]
               else "\n  [缺失：还没生成]"))
    return {"format": "text", "filename": "compose-list.txt",
            "content": "\n".join(lines)}

def compose_run(project_id: str) -> dict[str, Any]:
    """真拼接：接现有 canvas compose 能力（ffmpeg）；缺片段/非本地文件如实报错。"""
    data = compose_list(project_id)
    if not data["clips"]:
        raise StudioError("还没有分镜，先完成分镜阶段")
    if data["missing"]:
        raise StudioError(f"还有 {data['missing']} 段没生成，补齐再合成")
    from . import media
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
    studio_store.mutate(project_id, lambda p: p.update(compose_url=url))
    return {"url": url, "clips": len(paths),
            "total_duration_s": data["total_duration_s"]}
