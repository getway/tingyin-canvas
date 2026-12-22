# -*- coding: utf-8 -*-
"""创作台二期：生成队列（资产回填/分镜批量）、题材助手、合成清单与真拼接。

队列状态持久化在项目 queue 里，并发上限可配（默认 1）；提交走 gen_api.submit、
查状态走 tasks.get，薄封装可注入假实现供单测驱动状态机。硬门与一期一致：
立项锁未确认一律拒绝入队；无渠道时任务如实记 failed，不假装排队。

推进防重复（2026-12-22）：per-project 锁串行化 _advance，提交前先把 job
从 waiting 原子 claim 成 claiming 并落盘，提交成功才转 running；崩溃后
残留 claiming 不自动重提（无法确认是否已入队），记 failed 等用户核对重试。
队列接口只 kick 后台推进并短等，慢提交不阻塞接口。
"""
from __future__ import annotations

import asyncio
import re
import threading
import time
import uuid
from typing import Any

from . import studio_gates, studio_run, studio_seam, studio_skills, studio_store
from . import agent_providers as providers
from .studio_run import (_collect, _fill_board_prompts, _pick_agent,
                         genre_rules, locks_text, style_text)
from .studio_store import StudioError

# ---------------------------------------------------------------- 二期：生成队列
# 资产逐个生图与分镜批量生成共用一条项目级队列：状态持久化在项目 queue 里，
# 并发上限可配（默认 1）；worker 线程推进，GET 队列时也顺手推进一次（双保险）。
# 提交/查状态走可注入的薄封装，单测用假实现驱动状态机，不碰真渠道。
QUEUE_KINDS = ("asset", "shot")
_JOB_ACTIVE = ("waiting", "claiming", "running")
# 接口短等后台推进的上限：快推进同步可见，慢提交转后台不阻塞接口
_ADVANCE_GRACE_S = 0.5
_PROJECT_LOCKS: dict[str, threading.Lock] = {}
_PROJECT_LOCKS_GUARD = threading.Lock()
_ADVANCING: set[str] = set()


def _project_lock(project_id: str) -> threading.Lock:
    with _PROJECT_LOCKS_GUARD:
        return _PROJECT_LOCKS.setdefault(str(project_id), threading.Lock())

_RETRYABLE = ("connection refused", "connection reset", "connection aborted",
              "timed out", "timeout", "temporarily", "502", "503", "504",
              "eof occurred", "remote end closed", "connection refused",
              "连接被拒绝", "没能查清是否已入队")
_submit_sleep = time.sleep  # 单测可注入


def _submit_gen(payload: dict[str, Any]) -> dict[str, Any]:
    """提交生成：连接类瞬时错误自动重试 2 次（网关连接复用问题实测频发）。"""
    from . import gen_api
    last: Exception | None = None
    for attempt in range(3):
        try:
            return gen_api.submit(payload)
        except Exception as exc:
            last = exc
            if attempt == 2 or not any(k in str(exc).lower()
                                       for k in _RETRYABLE):
                raise
            _submit_sleep(3 * (attempt + 1))
    raise last  # pragma: no cover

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

_VIEW_PROMPT = {
    "front": "单人正面全身定妆照，只有一个人，中性站姿正对镜头，纯色背景，均匀光，服装全貌清晰",
    "side": "单人严格侧面全身定妆照，只有一个人，身体与面部完全朝向画面左侧呈90度侧影，"
            "看不到正脸，纯色背景，均匀光，服装侧面轮廓清晰",
    "back": "单人背面全身定妆照，只有一个人，完全背对镜头看不到脸，纯色背景，均匀光，"
            "发型与服装背面细节清晰，不要第二个人，不要正反面拼图",
    "face": "面部大特写，只拍头部与肩部，脸占满画面，五官发型发饰清晰，正对镜头，"
            "中性表情，纯色背景，不要全身",
    "wide": "场景全景空镜，无人物，空间结构与光源方向清晰",
    "detail": "场景细节特写空镜，无人物，关键陈设与质感清晰",
    "single": "道具单体特写，纯色背景，均匀光，材质纹理清晰",
}
_VIEW_ASPECT = {"face": "1:1", "front": "3:4", "side": "3:4", "back": "3:4"}


def _asset_payload(project: dict[str, Any], item: dict[str, Any],
                   view: str = "") -> dict[str, Any]:
    locks = project.get("locks") or {}
    model = str(locks.get("model") or "h3")
    template = {"krea2": "builtin/krea2-character",
                "moss": "builtin/moss-t2i"}.get(model, "builtin/qwen21-turbo-t2i")
    prompt = str(item.get("prompt") or item.get("desc") or item.get("name") or "")
    anchor = str(item.get("anchor") or "")
    if anchor and anchor not in prompt:
        prompt = f"{prompt}。外观锚点：{anchor}"
    view = view or studio_gates.required_views(
        str(item.get("kind") or ""))[0]
    prompt = f"{prompt}。{_VIEW_PROMPT.get(view, '')}，同一角色同一服装跨视图不变"
    style = style_text(project)
    if style and style not in prompt:
        prompt = f"{prompt}，{style}" if prompt else style
    rules = genre_rules(project)
    if rules:
        prompt += "。" + rules
    payload: dict[str, Any] = {"model_id": template, "prompt": prompt,
            "params": {"aspect_ratio": _VIEW_ASPECT.get(
                view, locks.get("aspect"))}}
    # 其余视图以正面/全景为参考图编辑派生：同一人同一服装靠图像锚点，
    # 纯文生图逐张抽卡必然换脸（实测侧面不侧、背面双人）。
    base_view = "front" if item.get("kind") == "角色" else "wide"
    base_url = studio_gates.view_url(item, base_view)
    if view != base_view and base_url and model not in ("krea2", "moss"):
        payload["model_id"] = "builtin/qwen21-turbo-edit"
        payload["refs"] = {"images": [base_url]}
        payload["params"] = {"megapixels": 1}  # edit 模板不收 aspect_ratio
        payload["prompt"] = ("参考图中的同一个人/同一场景，保持长相发型服装完全不变，"
                             f"只改变视角：{_VIEW_PROMPT.get(view, '')}。{prompt}")
    return payload

# 分镜参考图挂载：h3-full-single 参考槽 5 张；角色优先于场景/道具，
# 超上限截断并在队列任务里记录；资产没图回退纯提示词并标注。
SHOT_REF_CAP = 5
_REF_KIND_ORDER = {"角色": 0, "场景": 1, "道具": 2}
# 1.0MP 档（比模板默认 0.7MP 高一档），按立项锁画幅取真实像素
_SHOT_RESOLUTION = {"9:16": "768x1376", "16:9": "1376x768",
                    "1:1": "1024x1024", "4:3": "1184x896",
                    "3:4": "896x1184", "21:9": "1568x672"}

def _shot_refs(project: dict[str, Any],
               item: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    """分镜出镜资产 → 参考图：角色优先面部特写+正面全身，场景全景，道具单体。

    返回 (挂载列表, 没图/被截断的名字)。上限 5 张，主角在前。"""
    assets = ((project.get("stages") or {}).get("asset") or {}).get("items") or []
    picked, missing = [], []
    for name in item.get("asset_names") or []:
        name = str(name).strip()
        if not name:
            continue
        hit = studio_gates.find_asset(assets, name)
        if hit is None:
            missing.append(name)
            continue
        kind = str(hit.get("kind") or "")
        want = ("face", "front") if kind == "角色" else \
            studio_gates.required_views(kind)[:1]
        got = []
        for view in want:
            url = studio_gates.view_url(hit, view)
            if url and all(x["url"] != url for x in picked):
                got.append({"name": str(hit.get("name")), "kind": kind,
                            "view": view, "url": url})
        if got:
            picked.extend(got)
        elif all(x["name"] != hit.get("name") for x in picked):
            missing.append(name)
    picked.sort(key=lambda x: (_REF_KIND_ORDER.get(x["kind"], 3),
                               studio_gates.VIEW_PRIORITY.index(x["view"])
                               if x["view"] in studio_gates.VIEW_PRIORITY else 9))
    dropped = sorted({x["name"] for x in picked[SHOT_REF_CAP:]})
    return picked[:SHOT_REF_CAP], missing + dropped

def _shot_payload(project: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    payload, _meta = _shot_payload_meta(project, item)
    return payload

def _shot_payload_meta(project: dict[str, Any], item: dict[str, Any],
                       force_ref: bool = False) -> tuple[dict[str, Any], dict[str, Any]]:
    if not item.get("prompt"):
        _fill_board_prompts(project, [item])
    locks = project.get("locks") or {}
    model = str(locks.get("model") or "h3")
    prompt = str(item["prompt"])
    refs, missing = _shot_refs(project, item)
    if refs:
        decl = "、".join(
            f"{r['name']}（{studio_gates.VIEW_LABELS.get(r.get('view'), '')}）"
            f"=<Picture {i + 1}>" for i, r in enumerate(refs))
        prompt = (f"参考图：{decl}。出镜人物长相、发型、服装与对应参考图"
                  f"严格一致，不要换脸。{prompt}")
    params: dict[str, Any] = {
        "duration_seconds": item.get("duration_s") or 5,
        "aspect_ratio": locks.get("aspect")}
    resolution = _SHOT_RESOLUTION.get(str(locks.get("aspect") or ""))
    if resolution:
        params["resolution"] = resolution
    payload: dict[str, Any] = {"prompt": prompt, "params": params}
    if refs:
        payload["refs"] = {"images": [r["url"] for r in refs]}
    if model in ("h3", "seedance"):
        payload["model_id"] = "builtin/h3-full-single"
    meta = {"ref_names": [r["name"] for r in refs],
            "ref_missing": missing, "ref_cap": SHOT_REF_CAP}
    # 尾帧衔接：有上段产物时挂 anchor/尾帧参考（首段与非尾帧模式无操作）
    studio_seam.apply_seam(project, item, payload, meta, force_ref=force_ref)
    return payload, meta

def enqueue(project_id: str, kind: str, item_ids: list[str] | None = None,
            concurrency: int | None = None) -> dict[str, Any]:
    """入队（单条=一个 id，批量=多 id 或空=全部未完成）；硬门与一期一致。"""
    if kind not in QUEUE_KINDS:
        raise StudioError(f"没有这个队列类型：{kind}")
    project = studio_store.get_project(project_id)
    if kind == "asset":
        # 资产生图真正前置只有立项锁+资产条目，不要求先完成分镜
        # （流水线顺序是资产图→分镜引用，旧口径把顺序倒过来了）
        studio_store.require_locks_confirmed(project)
    else:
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
    elif kind == "asset":
        targets = [i["id"] for i in items if studio_gates.missing_views(i)]
        if not targets:
            raise StudioError("全部资产视图都已齐；要重生请逐条点「重生」")
    else:
        targets = [i["id"] for i in items if not i.get("output_url")]
        if not targets:
            raise StudioError("全部条目都已有产物；要重生请逐条点「重生」")
    if kind == "shot":
        # 按段序入队：尾帧衔接依赖上段先生成，队列顺序即段序
        order = {i.get("id"): int(i.get("no") or 0) for i in items}
        targets.sort(key=lambda i: order.get(i, 0))
        # 生成硬门：质检前置 + 出镜资产四视图齐全，不过不许烧 GPU
        target_nos = {i.get("no") for i in items if i.get("id") in targets}
        board_issues = [i for i in studio_gates.board_issues(project, items)
                        if not i.startswith("镜")
                        or any(i.startswith(f"镜{no} ") or
                               i.startswith(f"镜{no}未") or
                               i.startswith(f"镜{no}引") or
                               i.startswith(f"镜{no}台") or
                               i.startswith(f"镜{no}缺") or
                               i.startswith(f"镜{no}时")
                               for no in target_nos)]
        if board_issues:
            raise StudioError("分镜质检未过，先回改分镜："
                              + "；".join(board_issues[:6]))
        names: list[str] = []
        for item in items:
            if item.get("id") in targets:
                names += [str(n) for n in item.get("asset_names") or []]
        gate = studio_gates.asset_gate_issues(project, names)
        if gate:
            raise StudioError("资产视图未齐，不许进分镜生成："
                              + "；".join(gate[:6]))

    def apply(p: dict[str, Any]) -> None:
        queue = _queue_of(p)
        if concurrency is not None:
            queue["concurrency"] = max(1, min(8, int(concurrency)))
        active = {(j["kind"], j["item_id"], j.get("view", ""))
                  for j in queue["jobs"] if j["status"] in _JOB_ACTIVE}
        for item_id in targets:
            item = _item_of(p, kind, item_id)
            if kind == "asset" and item is not None:
                # 批量只补缺视图；逐条点重生（显式 id）=全部视图重生
                views = (studio_gates.required_views(str(item.get("kind") or ""))
                         if wanted else studio_gates.missing_views(item))
            else:
                views = ("",)
            for view in views:
                if (kind, item_id, view) in active:
                    continue  # 已在队里不重复排
                queue["jobs"].append({
                    "id": uuid.uuid4().hex[:10], "kind": kind,
                    "item_id": item_id, "view": view,
                    "status": "waiting", "task_id": "", "error": "",
                    "claim_id": "", "claimed_at": 0,
                    "created_at": int(time.time() * 1000), "updated_at": 0})
                if item is not None and view:
                    item.setdefault("views", {}).setdefault(
                        view, {"url": "", "status": ""})["status"] = "waiting"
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
                    if job["kind"] == "asset":
                        view = job.get("view") or studio_gates.required_views(
                            str(item.get("kind") or ""))[0]
                        item.setdefault("views", {})[view] = {
                            "url": url, "status": "done"}
                        # image_url 保持正面/全景/单体，旧界面与画布同步兼容
                        main = studio_gates.view_url(
                            item, studio_gates.required_views(
                                str(item.get("kind") or ""))[0])
                        if main:
                            item["image_url"] = main
                        item["gen_status"] = ("done" if not
                            studio_gates.missing_views(item) else "running")
                        item["gen_error"] = ""
                    else:
                        old_url = str(item.get("output_url") or "")
                        item["output_url"] = url
                        item.update(gen_status="done", gen_error="")
                        if job.get("seam"):
                            item["seam_used"] = job["seam"]
                        # 抽尾帧供下一段衔接；重跑换产物则下游标 stale
                        studio_seam.on_shot_done(project, item, old_url)
            else:
                job.update(status="failed", error="任务成功但没有产物链接")
        elif str(task.get("status") or "") in ("failed", "cancelled"):
            error = str(task.get("error") or "生成失败")[:500]
            attempts = int(job.get("attempts") or 0)
            # 连接类瞬时失败自动重排队（最多 2 次），不让用户逐条点重试；
            # 业务失败（参数/模型）如实记 failed。
            if attempts < 2 and any(k in error.lower() for k in _RETRYABLE):
                job.update(status="waiting", task_id="", claim_id="",
                           claimed_at=0, attempts=attempts + 1,
                           error=f"连接失败自动重试 {attempts + 1}/2：{error}"[:500])
                if item is not None:
                    item.update(gen_status="waiting", gen_error=job["error"])
            else:
                job.update(status="failed", error=error)
                if item is not None:
                    item.update(gen_status="failed", gen_error=error)
        else:
            continue
        changed = True
    return changed


def _submit_shot(project: dict[str, Any],
                 item: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """提交分镜：anchor 模板提交被拒时回落尾帧参考图重试一次。

    连接类错误已在 _submit_gen 内重试，不在这里回落（怕重复入队）；
    只有模板/节点类硬错误才换尾帧参考模式，原因记进 meta。"""
    payload, meta = _shot_payload_meta(project, item)
    try:
        return _submit_gen(payload), meta
    except Exception as exc:
        seam = meta.get("seam") or {}
        if seam.get("mode") != "anchor" or any(
                k in str(exc).lower() for k in _RETRYABLE):
            raise
        payload2, meta2 = _shot_payload_meta(project, item, force_ref=True)
        meta2["seam_fallback"] = f"anchor 提交失败回落尾帧参考：{exc}"[:300]
        return _submit_gen(payload2), meta2

def _recover_claims(project: dict[str, Any], queue: dict[str, Any]) -> bool:
    """残留 claiming 恢复：上次推进在提交途中崩溃/重启，是否已入队无从确认。

    不自动重提（防重复烧 GPU），记 failed 并指路核对后手动重试；
    正常推进中 claim 由同一把 per-project 锁护住，不会被这里误伤。"""
    changed = False
    for job in queue["jobs"]:
        if job["status"] != "claiming":
            continue
        job.update(status="failed", claim_id="", claimed_at=0,
                   error="提交被中断（服务重启或推进异常），无法确认是否已进入"
                         "生成队列；请先核对 ComfyUI/渠道队列，确认没有在跑"
                         "再点重试，避免重复生成")
        item = _item_of(project, job["kind"], job["item_id"])
        if item is not None:
            item.update(gen_status="failed", gen_error=job["error"])
        changed = True
    return changed

def _claim(project: dict[str, Any],
           queue: dict[str, Any]) -> tuple[list[str], bool]:
    """按并发上限 claim 等待任务：waiting→claiming，调用方落盘后才提交。"""
    running = sum(1 for j in queue["jobs"]
                  if j["status"] in ("running", "claiming"))
    limit = max(1, min(8, int(queue.get("concurrency") or 1)))
    claimed: list[str] = []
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
        if job["kind"] == "shot":
            dep, why = studio_seam.dependency(project, item, queue["jobs"])
            if dep == "wait":  # 等上段尾帧，不占并发、不阻塞无关段
                if job.get("wait_reason") != why:
                    job["wait_reason"] = why
                    changed = True
                continue
            if dep == "blocked":
                job.update(status="failed", error=why[:500])
                item.update(gen_status="failed", gen_error=job["error"])
                changed = True
                continue
            job.pop("wait_reason", None)
        job.update(status="claiming", claim_id=uuid.uuid4().hex[:12],
                   claimed_at=int(time.time() * 1000), error="")
        item.update(gen_status="claiming", gen_error="")
        claimed.append(job["id"])
        running += 1
        changed = True
    return claimed, changed

def _persist_snapshot(project_id: str, project: dict[str, Any]) -> None:
    for job in _queue_of(project)["jobs"]:
        job["updated_at"] = int(time.time() * 1000)
    studio_store.mutate(project_id, lambda p: p.update(
        queue=project["queue"], stages=project["stages"]))

def _submit_claimed(project_id: str, project: dict[str, Any],
                    job_id: str) -> None:
    """提交一个已 claim 的 job，结果 targeted 落盘（不覆盖并发编辑）。

    成功 claiming→running，失败 claiming→failed 并释放 claim 可重试；
    落盘时 claim_id 对不上（已被恢复/改动）则不覆盖。"""
    queue = _queue_of(project)
    job = next((j for j in queue["jobs"] if j["id"] == job_id), None)
    if job is None or job["status"] != "claiming":
        return
    claim_id = job.get("claim_id") or ""
    item = _item_of(project, job["kind"], job["item_id"])
    meta: dict[str, Any] = {}
    try:
        if item is None:
            raise RuntimeError("条目已被删除")
        if job["kind"] == "asset":
            task = _submit_gen(_asset_payload(project, item,
                                              job.get("view") or ""))
        else:
            task, meta = _submit_shot(project, item)
    except Exception as exc:  # 无渠道/模型停用等如实记失败，不假装排队
        outcome = {"status": "failed",
                   "error": f"生成提交失败：{exc}"[:500]}
    else:
        outcome = {"status": "running", "error": "",
                   "task_id": str(task.get("id") or task.get("task_id") or "")}
        if meta:
            outcome["ref_names"] = meta["ref_names"]
            outcome["ref_missing"] = meta["ref_missing"]
            if meta.get("seam"):
                outcome["seam"] = meta["seam"]

    def apply(p: dict[str, Any]) -> None:
        fresh = next((j for j in _queue_of(p)["jobs"]
                      if j["id"] == job_id), None)
        if fresh is None or fresh["status"] != "claiming" or \
                (fresh.get("claim_id") or "") != claim_id:
            return
        fresh.update(outcome, claim_id="", claimed_at=0,
                     updated_at=int(time.time() * 1000))
        fresh_item = _item_of(p, fresh["kind"], fresh["item_id"])
        if fresh_item is not None:
            if outcome["status"] == "running":
                fresh_item.update(task_id=outcome["task_id"],
                                  gen_status="running", gen_error="")
            else:
                fresh_item.update(gen_status="failed",
                                  gen_error=outcome["error"])
    studio_store.mutate(project_id, apply)
    # 同步内存快照，后续 claim 轮次的并发计数与依赖判断用最新状态
    job.update(outcome, claim_id="", claimed_at=0)
    if item is not None:
        item.update(gen_status=outcome["status"],
                    gen_error=outcome["error"])
        if outcome["status"] == "running":
            item["task_id"] = outcome["task_id"]

def _advance(project_id: str) -> None:
    """推进一格（per-project 锁串行）：回收、claim 落盘、提交、全完通知。"""
    with _project_lock(project_id):
        _advance_locked(project_id)

def _advance_locked(project_id: str) -> None:
    project = studio_store.get_project(project_id)
    queue = _queue_of(project)
    changed = _recover_claims(project, queue)
    changed = _reap(project, queue) or changed
    while True:
        claimed, claim_changed = _claim(project, queue)
        if changed or claim_changed:
            _persist_snapshot(project_id, project)  # claim 先落盘再提交
            changed = False
        if not claimed:
            break
        for job_id in claimed:
            _submit_claimed(project_id, project, job_id)
        # 提交失败释放了名额则继续 claim 下一条；全 running 时下轮 claimed 空退出
    project = studio_store.get_project(project_id)
    queue = _queue_of(project)
    jobs = queue["jobs"]
    if jobs and not queue.get("notified") and \
            all(j["status"] in ("done", "failed") for j in jobs):
        done = sum(1 for j in jobs if j["status"] == "done")
        studio_store.mutate(project_id,
                            lambda p: _queue_of(p).update(notified=True))
        _notify_done(project, done, len(jobs) - done)

def _kick_advance(project_id: str) -> threading.Thread | None:
    """后台推进（同项目只跑一个）；已在推进则返回 None，接口不排队等。"""
    with _PROJECT_LOCKS_GUARD:
        if project_id in _ADVANCING:
            return None
        _ADVANCING.add(project_id)

    def run() -> None:
        try:
            _advance(project_id)
        except Exception:
            pass  # 后台推进失败下轮 poll/worker 再试，状态已落盘不丢
        finally:
            with _PROJECT_LOCKS_GUARD:
                _ADVANCING.discard(project_id)
    thread = threading.Thread(target=run, daemon=True,
                              name=f"studio-advance-{project_id[:8]}")
    thread.start()
    return thread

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
                    _kick_advance(row["id"])  # 后台推进，慢提交不堵其它项目
            if not active:
                return
            time.sleep(2)
    finally:
        with _WORKER_LOCK:
            _WORKER_ON = False

def queue_status(project_id: str) -> dict[str, Any]:
    """队列状态：kick 后台推进并短等，快推进同步可见、慢提交不阻塞接口。"""
    thread = _kick_advance(project_id)
    if thread is not None:
        thread.join(timeout=_ADVANCE_GRACE_S)
    project = studio_store.get_project(project_id)
    queue = _queue_of(project)
    counts = {s: sum(1 for j in queue["jobs"] if j["status"] == s)
              for s in ("waiting", "claiming", "running", "done", "failed")}
    total = len(queue["jobs"])
    finished = counts["done"] + counts["failed"]
    progress = round(finished * 100 / total) if total else 100
    studio_seam.annotate(project)
    return {"queue": queue, "counts": counts, "progress": progress,
            "project": project}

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
    patch = {k: v for k, v in proposed.items()
             if not str(locks.get(k) or "").strip()
             or (k == "aspect" and not locks.get("confirmed")
                 and not str(locks.get("genre") or "").strip())}
    kept = [c for c in conflicts
            if not any(k in c for k in ("题材", "风格", "画幅")
                       if {"题材": "genre", "风格": "style",
                           "画幅": "aspect"}[k] in patch)]
    if patch:
        studio_store.set_locks(project_id, patch, confirm=False)
    studio_store.set_stage(project_id, "lock",
                           {"content": text, "status": "draft"})
    return {"advice": fields, "content": text, "conflicts": kept,
            "applied": patch,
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
                      "missing": not url,
                      "seam": studio_seam.seam_state(project, item)})
    warnings = studio_seam.seam_warnings(project)
    return {"title": project.get("title") or "", "clips": clips,
            "total_duration_s": round(total, 1), "missing": missing,
            "seam_warnings": warnings,
            "ready": bool(clips) and missing == 0}

def compose_export(project_id: str, fmt: str = "text") -> dict[str, Any]:
    data = compose_list(project_id)
    if fmt == "json":
        import json as _json
        return {"format": "json", "filename": "compose-list.json",
                "content": _json.dumps(data, ensure_ascii=False, indent=1)}
    lines = [f"《{data['title']}》合成清单",
             f"总时长 {data['total_duration_s']}s · 缺失 {data['missing']} 段", ""]
    lines += [f"接缝检查：{w}" for w in data.get("seam_warnings") or []]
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
