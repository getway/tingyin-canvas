# -*- coding: utf-8 -*-
"""创作台二期：项目级生成队列（资产多视图回填 / 分镜批量生成）。

队列状态持久化在项目 queue 里，并发上限可配（默认 1）；提交走 gen_api.submit、
查状态走 tasks.get，薄封装可注入假实现供单测驱动状态机。硬门与一期一致：
立项锁未确认一律拒绝入队；无渠道时任务如实记 failed，不假装排队。

推进防重复（2026-12-22）：per-project 锁串行化 _advance，提交前先把 job
从 waiting 原子 claim 成 claiming 并落盘，提交成功才转 running；崩溃后
残留 claiming 不自动重提（无法确认是否已入队），记 failed 等用户核对重试。
队列接口只 kick 后台推进并短等，慢提交不阻塞接口。
"""
from __future__ import annotations

import threading
import time
import uuid
from typing import Any

from . import (studio_compose, studio_gates, studio_seam, studio_store,
               studio_voice)
from .studio_compose import compose_list as _compose_list
from .studio_compose import compose_run as _compose_run
from .studio_payload import (
    SHOT_REF_CAP, VIEW_ASPECT as _VIEW_ASPECT, VIEW_PROMPT as _VIEW_PROMPT,
    apply_asset_view as _apply_asset_view, asset_payload as _asset_payload,
    shot_payload_meta as _payload_shot_meta,
    shot_refs as _shot_refs, task_output_url as _task_output_url,
)
from .studio_run import _collect, _pick_agent
from .studio_store import StudioError

QUEUE_KINDS = ("asset", "shot", "dialogue")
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
              "eof occurred", "remote end closed",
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
            if attempt == 2 or not any(k in str(exc).lower() for k in _RETRYABLE):
                raise
            _submit_sleep(3 * (attempt + 1))
    raise last  # pragma: no cover


def _task_state(task_id: str) -> dict[str, Any] | None:
    from . import tasks
    return tasks.get(task_id)


def _queue_of(project: dict[str, Any]) -> dict[str, Any]:
    queue = project.setdefault("queue", {"concurrency": 1, "jobs": [], "notified": False})
    queue.setdefault("concurrency", 1)
    queue.setdefault("jobs", [])
    queue.setdefault("notified", False)
    return queue


def _item_of(project: dict[str, Any], kind: str, item_id: str,
             episode_id: str | None = None) -> dict | None:
    """条目查找：资产项目级；分镜按集（给 episode_id 只在该集找，
    不给则各集找，供 harvest 等已知条目归属的内部路径）。"""
    if kind == "asset":
        items = studio_store.stage_row(project, "asset").get("items") or []
        return next((i for i in items if i.get("id") == item_id), None)
    if episode_id:
        items = studio_store.stage_row(
            project, "board", episode_id).get("items") or []
        return next((i for i in items if i.get("id") == item_id), None)
    studio_store.ensure_episodes(project)
    for ep in project.get("episodes") or []:
        items = ((ep.get("stages") or {}).get("board") or {}).get("items") or []
        hit = next((i for i in items if i.get("id") == item_id), None)
        if hit is not None:
            return hit
    return None


def _check_shot_gates(project: dict[str, Any], items: list[dict[str, Any]],
                      targets: list[str],
                      episode_id: str | None = None) -> None:
    """分镜入队硬门：结构化质检 + 出镜资产视图齐全，不过不许烧 GPU。"""
    target_nos = {i.get("no") for i in items if i.get("id") in targets}
    issues = [msg for no, msg in
              studio_gates.board_issue_entries(project, items, episode_id)
              if no is None or no in target_nos]
    if issues:
        raise StudioError("分镜质检未过，先回改分镜：" + "；".join(issues[:6]))
    names: list[str] = []
    for item in items:
        if item.get("id") in targets:
            names += [str(n) for n in item.get("asset_names") or []]
    gate = studio_gates.asset_gate_issues(project, names)
    if gate:
        raise StudioError("资产视图未齐，不许进分镜生成：" + "；".join(gate[:6]))


def _shot_payload_meta(project: dict[str, Any], item: dict[str, Any],
                       force_ref: bool = False) -> tuple[dict[str, Any], dict[str, Any]]:
    """分镜 payload（studio_payload 组装）+ 尾帧衔接挂载（studio_seam）。

    anchor 模板被拒时调用方以 force_ref=True 重组，尾帧图占参考首位。"""
    payload, meta = _payload_shot_meta(project, item)
    meta.setdefault("ref_cap", SHOT_REF_CAP)
    studio_seam.apply_seam(project, item, payload, meta, force_ref=force_ref)
    return payload, meta


def _shot_payload(project: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    payload, _meta = _shot_payload_meta(project, item)
    return payload


def enqueue(project_id: str, kind: str, item_ids: list[str] | None = None,
            concurrency: int | None = None,
            episode_id: str | None = None) -> dict[str, Any]:
    """入队（单条=一个 id，批量=多 id 或空=全部未完成）；硬门与一期一致。

    集层：分镜 job 带 episode_id（缺省当前集），条目只在该集内找；
    资产共享，job episode_id=""。"""
    if kind not in QUEUE_KINDS:
        raise StudioError(f"没有这个队列类型：{kind}")
    if kind == "dialogue":
        # 旧入口转发新配音接口（item_ids=分镜条目，指定即重生）
        return enqueue_dialogue(project_id, episode_id=episode_id,
                                item_ids=item_ids,
                                concurrency=concurrency)
    project = studio_store.get_project(project_id)
    ep = studio_store.get_episode(project, episode_id)  # 不存在 404
    ep_id = str(ep["id"]) if kind == "shot" else ""
    if kind == "asset":
        # 资产生图真正前置只有立项锁+资产条目，不要求先完成分镜
        # （流水线顺序是资产图→分镜引用，旧口径把顺序倒过来了）
        studio_store.require_locks_confirmed(project)
    else:
        studio_store.require_runnable(project, "generate", ep_id)
    stage = "asset" if kind == "asset" else "board"
    items = studio_store.stage_row(
        project, stage, ep_id or None).get("items") or []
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
        _check_shot_gates(project, items, targets, ep_id)

    def apply(p: dict[str, Any]) -> None:
        queue = _queue_of(p)
        if concurrency is not None:
            queue["concurrency"] = max(1, min(8, int(concurrency)))
        active = {(j["kind"], str(j.get("episode_id") or ""),
                   j["item_id"], j.get("view", ""))
                  for j in queue["jobs"] if j["status"] in _JOB_ACTIVE}
        for item_id in targets:
            item = _item_of(p, kind, item_id, ep_id or None)
            if kind == "asset" and item is not None:
                # 批量只补缺视图；逐条点重生（显式 id）=按当前板式全部视图重生
                views = (studio_gates.required_views_of(item)
                         if wanted else studio_gates.missing_views(item))
            else:
                views = ("",)
            for view in views:
                if (kind, ep_id, item_id, view) in active:
                    continue
                queue["jobs"].append({
                    "id": uuid.uuid4().hex[:10], "kind": kind,
                    "episode_id": ep_id,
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


def enqueue_dialogue(project_id: str,
                     episode_id: str | None = None,
                     item_ids: list[str] | None = None,
                     force: bool = False,
                     concurrency: int | None = None,
                     dialogue_idx: int | None = None) -> dict[str, Any]:
    """对白配音入队（kind="dialogue"，按集归属）：未绑音色列名拦截、
    无对白报错、已 done 非 force 跳过、活跃任务去重。返回 queue_status
    形态 + created 新建数。"""
    project = studio_store.get_project(project_id)
    studio_store.require_locks_confirmed(project)
    ep = studio_store.get_episode(project, episode_id)  # 不存在 404
    ep_id = str(ep["id"])
    candidates = studio_voice.plan_enqueue(
        project, ep_id, item_ids=item_ids, force=force,
        dialogue_idx=dialogue_idx)
    created = [0]

    def apply(p: dict[str, Any]) -> None:
        if concurrency is not None:
            _queue_of(p)["concurrency"] = max(1, min(8, int(concurrency)))
        created[0] = studio_voice.apply_enqueue(p, ep_id, candidates)

    studio_store.mutate(project_id, apply)
    _ensure_worker()
    out = queue_status(project_id)
    out["created"] = created[0]
    return out


def retry_job(project_id: str, job_id: str) -> dict[str, Any]:
    project = studio_store.get_project(project_id)
    job = next((j for j in _queue_of(project)["jobs"] if j["id"] == job_id), None)
    if job is None:
        raise StudioError("没有这个队列任务", 404)
    if job["status"] != "failed":
        raise StudioError("只有失败的任务能重试")
    if job["kind"] == "dialogue":
        # 单条重试：force 该条对白（同镜其它句不动）
        return enqueue_dialogue(
            project_id,
            episode_id=str(job.get("episode_id") or "") or None,
            item_ids=[job["item_id"]], force=True,
            dialogue_idx=int(job.get("dialogue_idx") or 0))
    return enqueue(project_id, job["kind"], [job["item_id"]],
                   episode_id=str(job.get("episode_id") or "") or None)


def _new_delta() -> dict[str, dict]:
    return {"jobs": {}, "items": {}, "views": {}, "dialogue": {}}


def _record_dialogue(delta: dict[str, dict], item: dict[str, Any] | None,
                     episode_id: str, job: dict[str, Any],
                     **fields: Any) -> None:
    """配音状态写 item.dialogue_audio[idx]（不碰分镜 gen_status）并记 delta。"""
    if item is None:
        return
    idx = int(job.get("dialogue_idx") or 0)
    entry = {"speaker": str(job.get("speaker") or ""),
             "line": str(job.get("line") or ""),
             "updated_at": int(time.time() * 1000), **fields}
    audio = item.get("dialogue_audio")
    if not isinstance(audio, dict):
        audio = item["dialogue_audio"] = {}
    audio[str(idx)] = {**(audio.get(str(idx)) or {}), **entry}
    delta["dialogue"][(str(episode_id or ""), item["id"], idx)] = entry


def _set_dialogue_entry(item: dict[str, Any], job: dict[str, Any],
                        status: str, error: str) -> None:
    """就地更新 dialogue_audio[idx] 状态（保留已有 url，不动 gen_status）。"""
    audio = item.get("dialogue_audio")
    if not isinstance(audio, dict):
        audio = item["dialogue_audio"] = {}
    key = str(int(job.get("dialogue_idx") or 0))
    audio[key] = {**(audio.get(key) or {}),
                  "speaker": str(job.get("speaker") or ""),
                  "line": str(job.get("line") or ""),
                  "status": status, "error": error,
                  "updated_at": int(time.time() * 1000)}


def _record_job(delta: dict[str, dict], job: dict[str, Any],
                **fields: Any) -> None:
    """改 job 并记 delta；字段值 None 表示删键（如清 wait_reason）。"""
    for key, value in fields.items():
        if value is None:
            job.pop(key, None)
        else:
            job[key] = value
    delta["jobs"].setdefault(job["id"], {}).update(fields)


def _record_item(delta: dict[str, dict], kind: str, item: dict[str, Any] | None,
                 episode_id: str = "", **fields: Any) -> None:
    if item is None:
        return
    for key, value in fields.items():
        if value is None:
            item.pop(key, None)
        else:
            item[key] = value
    delta["items"].setdefault(
        (kind, str(episode_id or ""), item["id"]), {}).update(fields)


def _reap(project: dict[str, Any], queue: dict[str, Any],
          delta: dict[str, dict]) -> bool:
    """回收已结束的运行中任务，产物回填条目并记录精准变更集。"""
    changed = False
    for job in queue["jobs"]:
        if job["status"] != "running" or not job.get("task_id"):
            continue
        task = _task_state(job["task_id"])
        job_ep = str(job.get("episode_id") or "")
        item = _item_of(project, job["kind"], job["item_id"], job_ep or None)
        if task is None:
            _record_job(delta, job, status="failed",
                        error="任务记录不存在（可能服务重启后过期）")
            if job["kind"] == "dialogue":
                _record_dialogue(delta, item, job_ep, job, status="failed",
                                 error="任务记录不存在（可能服务重启后过期）")
        elif str(task.get("status") or "") == "succeeded":
            url = _task_output_url(task, job["kind"])
            if url:
                _record_job(delta, job, status="done", error="",
                            claim_id="", claimed_at=0)
                if item is not None and job["kind"] == "dialogue":
                    _record_dialogue(delta, item, job_ep, job, url=url,
                                     status="done", error="")
                elif item is not None and job["kind"] == "asset":
                    view = job.get("view") or studio_gates.required_views(
                        str(item.get("kind") or ""))[0]
                    _apply_asset_view(item, view, url)
                    delta["views"][(item["id"], view)] = url
                elif item is not None:
                    old_url = str(item.get("output_url") or "")
                    fields: dict[str, Any] = {
                        "output_url": url, "gen_status": "done", "gen_error": ""}
                    if job.get("seam"):
                        fields["seam_used"] = job["seam"]
                    _record_item(delta, "shot", item, episode_id=job_ep,
                                 **fields)
                    # 抽尾帧供下一段衔接；重跑换产物则下游标 stale。
                    # seam 的副作用（tail_frame/seam_stale）逐条收进 delta，
                    # 增量回写不覆盖并发编辑。
                    board = studio_seam.board_items(project, job_ep or None)
                    before = {row.get("id"): (row.get("tail_frame"),
                                               row.get("seam_stale"))
                              for row in board}
                    studio_seam.on_shot_done(project, item, old_url)
                    for row in board:
                        for field, old in zip(("tail_frame", "seam_stale"),
                                              before.get(row.get("id"),
                                                         (None, None))):
                            if row.get(field) != old:
                                _record_item(delta, "shot", row,
                                             episode_id=job_ep,
                                             **{field: row.get(field)})
            else:
                _record_job(delta, job, status="failed",
                            error="任务成功但没有产物链接")
                if job["kind"] == "dialogue":
                    _record_dialogue(delta, item, job_ep, job,
                                     status="failed",
                                     error="任务成功但没有产物链接")
        elif str(task.get("status") or "") in ("failed", "cancelled"):
            error = str(task.get("error") or "生成失败")[:500]
            attempts = int(job.get("attempts") or 0)
            if attempts < 2 and any(k in error.lower() for k in _RETRYABLE):
                msg = f"连接失败自动重试 {attempts + 1}/2：{error}"[:500]
                _record_job(delta, job, status="waiting", task_id="",
                            claim_id="", claimed_at=0,
                            attempts=attempts + 1, error=msg)
                if job["kind"] == "dialogue":
                    _record_dialogue(delta, item, job_ep, job,
                                     status="waiting", error=msg)
                else:
                    _record_item(delta, job["kind"], item, episode_id=job_ep,
                                 gen_status="waiting", gen_error=msg)
            else:
                _record_job(delta, job, status="failed", error=error)
                if job["kind"] == "dialogue":
                    _record_dialogue(delta, item, job_ep, job,
                                     status="failed", error=error)
                else:
                    _record_item(delta, job["kind"], item, episode_id=job_ep,
                                 gen_status="failed", gen_error=error)
        else:
            continue
        changed = True
    return changed


def _dialect_block(project: dict[str, Any], item: dict[str, Any],
                  payload: dict[str, Any]) -> str:
    """H3 机检不通过或渠道模型未接入时，拦住提交。"""
    from . import studio_dialect
    model = str((project.get("locks") or {}).get("model") or "h3")
    try:
        duration = float(item.get("duration_s") or 0) or None
    except (TypeError, ValueError):
        duration = None
    if duration is not None and not 4 <= duration <= 15:
        duration = None
    return studio_dialect.submit_block(model, str(payload.get("prompt") or ""),
                                       duration)


def _bind_channel_model(project: dict[str, Any], payload: dict[str, Any]) -> None:
    if payload.get("model_id"):
        return
    from . import studio_dialect
    model = str((project.get("locks") or {}).get("model") or "")
    found = studio_dialect.resolve_channel_model(model)
    if found:
        payload["model_id"] = found


def _submit_shot(project: dict[str, Any],
                 item: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """提交分镜：anchor 模板提交被拒时回落尾帧参考图重试一次。

    连接类错误已在 _submit_gen 内重试，不在这里回落（怕重复入队）；
    只有模板/节点类硬错误才换尾帧参考模式，原因记进 meta。"""
    payload, meta = _shot_payload_meta(project, item)
    block = _dialect_block(project, item, payload)
    if block:
        raise StudioError(block)
    _bind_channel_model(project, payload)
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


def _recover_claims(project: dict[str, Any], queue: dict[str, Any],
                    delta: dict[str, dict]) -> bool:
    """残留 claiming 恢复：上次推进在提交途中崩溃/重启，是否已入队无从确认。

    不自动重提（防重复烧 GPU），记 failed 并指路核对后手动重试；
    正常推进中 claim 由同一把 per-project 锁护住，不会被这里误伤。"""
    changed = False
    for job in queue["jobs"]:
        if job["status"] != "claiming":
            continue
        error = ("提交被中断（服务重启或推进异常），无法确认是否已进入"
                 "生成队列；请先核对 ComfyUI/渠道队列，确认没有在跑"
                 "再点重试，避免重复生成")
        _record_job(delta, job, status="failed", claim_id="",
                    claimed_at=0, error=error)
        job_ep = str(job.get("episode_id") or "")
        item = _item_of(project, job["kind"], job["item_id"], job_ep or None)
        if job["kind"] == "dialogue":
            _record_dialogue(delta, item, job_ep, job,
                             status="failed", error=error)
        else:
            _record_item(delta, job["kind"], item, episode_id=job_ep,
                         gen_status="failed", gen_error=error)
        changed = True
    return changed


def _claim(project: dict[str, Any], queue: dict[str, Any],
           delta: dict[str, dict]) -> tuple[list[str], bool]:
    """按并发上限 claim 等待任务：waiting→claiming，调用方落盘后才提交。

    尾帧依赖未就绪的段不占并发、不阻塞无关段；依赖被堵死（上段失败/
    未生成）直接记 failed 说清怎么办。claim 与 wait_reason 都进 delta，
    落盘只合并本轮变更，不覆盖并发编辑。"""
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
        job_ep = str(job.get("episode_id") or "")
        item = _item_of(project, job["kind"], job["item_id"], job_ep or None)
        if item is None:
            _record_job(delta, job, status="failed", error="条目已被删除")
            changed = True
            continue
        if job["kind"] == "shot":
            dep, why = studio_seam.dependency(project, item, queue["jobs"])
            if dep == "wait":  # 等上段尾帧，不占并发、不阻塞无关段
                if job.get("wait_reason") != why:
                    _record_job(delta, job, wait_reason=why)
                    changed = True
                continue
            if dep == "blocked":
                _record_job(delta, job, status="failed", error=why[:500])
                _record_item(delta, job["kind"], item, episode_id=job_ep,
                             gen_status="failed", gen_error=why[:500])
                changed = True
                continue
            if job.get("wait_reason"):
                _record_job(delta, job, wait_reason=None)  # None=删键
        _record_job(delta, job, status="claiming",
                    claim_id=uuid.uuid4().hex[:12],
                    claimed_at=int(time.time() * 1000), error="")
        if job["kind"] == "dialogue":
            _record_dialogue(delta, item, job_ep, job,
                             status="claiming", error="")
        else:
            _record_item(delta, job["kind"], item, episode_id=job_ep,
                         gen_status="claiming", gen_error="")
        claimed.append(job["id"])
        running += 1
        changed = True
    return claimed, changed


def _persist_delta(project_id: str, delta: dict[str, dict]) -> None:
    """把本轮 delta 合并落盘（claim 先落盘再提交靠它），不覆盖并发编辑。"""
    studio_store.mutate(
        project_id,
        lambda p: _merge_delta(p, delta, int(time.time() * 1000)))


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
    job_ep = str(job.get("episode_id") or "")
    item = _item_of(project, job["kind"], job["item_id"], job_ep or None)
    meta: dict[str, Any] = {}
    try:
        if item is None:
            raise RuntimeError("条目已被删除")
        if job["kind"] == "asset":
            task = _submit_gen(_asset_payload(project, item,
                                              job.get("view") or ""))
        elif job["kind"] == "dialogue":
            studio_voice.check_job_line(item, job)
            task = _submit_gen(studio_voice.dialogue_payload(project, job))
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
            if meta.get("seam_fallback"):
                outcome["seam_fallback"] = meta["seam_fallback"]

    # apply_seam 抽尾帧时把记录写在快照的上段条目上，落盘时一并带回
    # （只在上段产物没被并发换掉时写，防尾帧记录与产物对不上）
    prev = (studio_seam.prev_item(project, item, job_ep or None)
            if item is not None and job["kind"] == "shot" else None)
    tail = dict(prev.get("tail_frame") or {}) if prev else {}

    def apply(p: dict[str, Any]) -> None:
        fresh = next((j for j in _queue_of(p)["jobs"]
                      if j["id"] == job_id), None)
        if fresh is None or fresh["status"] != "claiming" or \
                (fresh.get("claim_id") or "") != claim_id:
            return
        fresh.update(outcome, claim_id="", claimed_at=0,
                     updated_at=int(time.time() * 1000))
        if tail and prev is not None:
            fresh_prev = _item_of(p, "shot", prev["id"], job_ep or None)
            if fresh_prev is not None and \
                    fresh_prev.get("output_url") == tail.get("source_output_url"):
                fresh_prev["tail_frame"] = tail
        fresh_item = _item_of(p, fresh["kind"], fresh["item_id"],
                              str(fresh.get("episode_id") or "") or None)
        if fresh_item is not None and fresh["kind"] == "dialogue":
            _set_dialogue_entry(fresh_item, fresh, outcome["status"],
                                outcome["error"])
        elif fresh_item is not None:
            if outcome["status"] == "running":
                fresh_item.update(task_id=outcome["task_id"],
                                  gen_status="running", gen_error="")
            else:
                fresh_item.update(gen_status="failed",
                                  gen_error=outcome["error"])
    studio_store.mutate(project_id, apply)
    # 同步内存快照，后续 claim 轮次的并发计数与依赖判断用最新状态
    job.update(outcome, claim_id="", claimed_at=0)
    if item is not None and job["kind"] == "dialogue":
        _set_dialogue_entry(item, job, outcome["status"], outcome["error"])
    elif item is not None:
        item.update(gen_status=outcome["status"],
                    gen_error=outcome["error"])
        if outcome["status"] == "running":
            item["task_id"] = outcome["task_id"]


def _merge_delta(p: dict[str, Any], delta: dict[str, dict], now_ms: int) -> None:
    """只把本轮变更的 job/item 运行态字段合并到最新项目，不覆盖并发编辑。"""
    queue = _queue_of(p)
    for job in queue["jobs"]:
        patch = delta["jobs"].get(job["id"])
        if patch:
            for key, value in patch.items():
                if value is None:
                    job.pop(key, None)
                else:
                    job[key] = value
            job["updated_at"] = now_ms
    for (item_id, view), url in delta["views"].items():
        item = _item_of(p, "asset", item_id)
        if item is not None:
            _apply_asset_view(item, view, url)
    for (kind, ep_id, item_id), patch in delta["items"].items():
        item = _item_of(p, kind, item_id, ep_id or None)
        if item is not None:
            for key, value in patch.items():
                if value is None:
                    item.pop(key, None)
                else:
                    item[key] = value
    for (ep_id, item_id, idx), entry in delta.get("dialogue", {}).items():
        item = _item_of(p, "dialogue", item_id, ep_id or None)
        if item is not None:
            audio = item.get("dialogue_audio")
            if not isinstance(audio, dict):
                audio = item["dialogue_audio"] = {}
            audio[str(idx)] = {**(audio.get(str(idx)) or {}), **entry}


def _advance(project_id: str) -> None:
    """推进一格（per-project 锁串行）：回收、claim 落盘、提交、全完通知。

    落盘走增量 delta 合并（只写本轮 job/item 运行态字段），提交耗时期间
    用户的并发编辑与新入队任务不被旧快照覆盖；claim 在提交前先落盘，
    崩溃后残留 claiming 不自动重提，防重复烧 GPU。"""
    with _project_lock(project_id):
        _advance_locked(project_id)


def _advance_locked(project_id: str) -> None:
    project = studio_store.get_project(project_id)
    queue = _queue_of(project)
    delta = _new_delta()
    changed = _recover_claims(project, queue, delta)
    changed = _reap(project, queue, delta) or changed
    while True:
        claimed, claim_changed = _claim(project, queue, delta)
        if changed or claim_changed:
            _persist_delta(project_id, delta)  # claim 先落盘再提交
            delta = _new_delta()  # 已落盘的 patch 不再重放，免盖掉提交结果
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
    threading.Thread(target=_worker_loop, daemon=True, name="studio-queue").start()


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
                if any(j["status"] in _JOB_ACTIVE for j in _queue_of(project)["jobs"]):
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


def topic_advice(project_id: str, idea: str = "", benchmark: str = "",
                 agent_id: str = "", model: str = "") -> dict[str, Any]:
    """保持 studio_queue._pick_agent / _collect 可注入，转发至 studio_compose。"""
    return studio_compose.topic_advice(
        project_id, idea, benchmark, agent_id=agent_id, model=model,
        pick_agent=_pick_agent, collect=_collect)


def compose_list(project_id: str, episode_id: str | None = None) -> dict[str, Any]:
    from . import studio_compose_view
    return studio_compose_view.compose_list(project_id, episode_id)


def compose_export(project_id: str, fmt: str = "text",
                   episode_id: str | None = None) -> dict[str, Any]:
    from . import studio_compose_view
    return studio_compose_view.compose_export(project_id, fmt, episode_id)


def compose_run(project_id: str, episode_id: str | None = None,
                audio_policy: str | None = None, subtitle_burn: bool = False,
                subtitle_style: str | None = None, speaker_prefix: bool = False) -> dict[str, Any]:
    return _compose_run(project_id, episode_id, audio_policy=audio_policy,
                        subtitle_burn=subtitle_burn, subtitle_style=subtitle_style,
                        speaker_prefix=speaker_prefix)

__all__ = [
    "QUEUE_KINDS", "SHOT_REF_CAP", "_VIEW_ASPECT", "_VIEW_PROMPT",
    "_asset_payload", "_shot_refs", "_shot_payload", "_shot_payload_meta",
    "enqueue", "enqueue_dialogue", "retry_job", "queue_status",
    "topic_advice", "compose_list", "compose_export", "compose_run",
]
