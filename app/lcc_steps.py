# -*- coding: utf-8 -*-
"""LightCC 状态机生命周期步进：创建→开机探活→注册渠道→监控/定时销毁→重启对账。"""
from __future__ import annotations

from .lcc_ops import (
    ACTIVE_PHASES, DEPLOY_TIMEOUT, HEALTH_TIMEOUT, INTERVAL_CAP,
    MAX_CONSECUTIVE, candidate_urls, error_kind as _kind,
    fmt_time as _fmt, format_stop_time, grab_interval as _interval,
    is_gone_status, is_running_status, parse_ts as _ts, quiet as _quiet,
)


class LccStepsMixin:
    """状态步进与恢复方法集，由 LccManager 混入。"""

    def _video_memory(self, model_id: str) -> str:
        mem = (self._job or {}).get("gpu_memory_map", {}).get(str(model_id))
        if mem:
            text = str(mem).strip().rstrip("Gg")
            if text.isdigit():
                return text + "G"
        model = self._model(model_id)
        return str(model.get("memory") or "24G")

    def _create_body(self, cfg: dict, model_id: str) -> dict:
        body = {
            "imageName": str(cfg.get("image_name") or "").strip(),
            "imageId": int(cfg.get("image_id") or 0),
            "gpuModel": str(model_id),
            "numberOfGPUs": int(cfg.get("gpu_count") or 1),
            "billingMethod": str(cfg.get("billing_method") or "0"),
            "cycle": str(cfg.get("cycle") or "0"),
            "videoMemory": self._video_memory(model_id),
        }
        if not body["imageName"] or not body["imageId"]:
            raise ValueError("还没配置 LightCC 镜像 ID / 镜像标签")
        return body

    def _grab_step(self, cfg: dict) -> float | None:
        job, now = self._job, self._clock()
        if job.get("deadline") and now > job["deadline"]:
            return self._fail("grab_failed", "抢卡超时",
                              f"已抢 {job['attempts']} 次仍未抢到，停止抢卡。")
        client, transient, limited = self.make_client(), False, False
        base = _interval(cfg)
        job["grab_interval_seconds"] = base
        for model_id in job["gpu_priority"]:
            job["attempts"] += 1
            job["last_attempt_at"] = self._clock()
            try:
                a_id = client.create(self._create_body(cfg, model_id))
            except Exception as exc:  # noqa: BLE001 按 kind 分类
                kind, job["last_error"] = _kind(exc), str(exc)
                job["last_attempt_result"] = f"{model_id}：{exc}"
                if kind == "no_gpu":
                    continue
                if kind in ("auth", "balance"):
                    return self._fail("balance_low" if kind == "balance" else "error",
                                      "抢卡失败", f"创建被拒：{exc}")
                transient, limited = True, kind == "rate_limit"
                break
            price = self._model(model_id).get("price")
            job.update(
                instance_id=str(a_id), gpu_model=model_id, rate_limited=False,
                current_interval_seconds=base, next_attempt_at=None,
                last_attempt_result=f"{model_id}：已创建，部署中",
                price_per_hour=float(price) if price is not None else None,
                phase="deploying", deploying_since=now, consecutive_errors=0,
            )
            self._set_urls(client, cfg)
            self._persist()
            label = self._model(model_id).get("label") or model_id
            self._notify("grab_deploying", "抢到卡，正在开机",
                         f"{label} 已创建，应用 {a_id}，等 ComfyUI 就绪后会发链接。")
            return self.deploy_poll
        job["consecutive_errors"] = job.get("consecutive_errors", 0) + 1 if transient and not limited else 0
        if job["consecutive_errors"] >= MAX_CONSECUTIVE:
            return self._fail("grab_failed", "抢卡失败",
                              f"上游连续失败 {MAX_CONSECUTIVE} 次：{job['last_error']}")
        if limited:
            cur = float(job.get("current_interval_seconds") or base)
            delay = min(INTERVAL_CAP, max(base * 2, cur * 2)) if job.get("rate_limited") \
                else min(INTERVAL_CAP, base * 2)
            job.update(rate_limited=True, current_interval_seconds=delay)
        else:
            delay = base
            job.update(rate_limited=False, current_interval_seconds=base)
        job["next_attempt_at"] = self._clock() + delay
        self._persist()
        return delay

    def _set_urls(self, client, cfg: dict) -> None:
        """优先探活候选地址，命中即作为 ComfyUI 地址；失败也先记下候选。"""
        inst = _quiet(lambda: client.instance(self._job["instance_id"]), None) or {}
        for key in ("sRentalPrice", "gpuModel", "imageTitle", "aStatus"):
            if key in inst:
                self._job["instance_" + key] = inst[key]
        price = inst.get("sRentalPrice")
        if isinstance(price, (int, float)) and price > 0:
            self._job["price_per_hour"] = float(price)
        comfy = candidate_urls(cfg, inst, int(cfg.get("comfy_port") or 8188))
        canvas = candidate_urls(cfg, inst, int(cfg.get("canvas_port") or 3200))
        self._job["candidate_comfy_urls"] = comfy
        self._job["canvas_url"] = canvas[0] if canvas else ""
        self._job["comfy_url"] = comfy[0] if comfy else ""
        for url in comfy:
            if self._health_check(url):
                self._job["comfy_url"] = url
                return

    def _deploy_step(self, cfg: dict) -> float | None:
        job, now = self._job, self._clock()
        if now - (job.get("deploying_since") or now) > DEPLOY_TIMEOUT:
            return self._fail("error", "实例开机超时",
                              f"应用 {job['instance_id']} 超过 30 分钟未就绪，可能仍在计费，请到 LightCC 控制台确认并手动销毁。")
        try:
            inst = self.make_client().instance(job["instance_id"])
        except Exception as exc:  # noqa: BLE001
            if _kind(exc) == "auth":
                return self._fail("error", "部署对账失败", f"API 密钥无效：{exc}")
            job["last_error"] = str(exc)
            self._persist()
            return self.deploy_poll
        if inst is None or is_gone_status(inst):
            return self._fail("error", "实例已不存在", "部署中实例被外部销毁，抢卡结束。")
        if not is_running_status(inst):
            return self.deploy_poll
        if job.get("health_since") is None:
            job["health_since"] = now
            self._set_urls(self.make_client(), cfg)
            self._persist()
        if self._health_check(job.get("comfy_url") or ""):
            return self._become_running(cfg)
        if now - job["health_since"] > HEALTH_TIMEOUT:
            return self._fail("error", "ComfyUI 未就绪",
                              f"应用 {job['instance_id']} 已开机但 ComfyUI 10 分钟未响应，可能仍在计费，请手动确认/销毁。")
        return self.health_poll

    def _become_running(self, cfg: dict) -> float:
        job, now = self._job, self._clock()
        job.update(phase="running", deployed_at=now, reminded=False)
        planned, auto_hours = _ts(cfg.get("destroy_at")), float(cfg.get("auto_destroy_hours") or 0)
        if planned and planned > now:
            job["destroy_at"] = planned
        elif auto_hours > 0:
            job["destroy_at"] = now + auto_hours * 3600
        if job.get("destroy_at") and cfg.get("upstream_timed_stop", True):
            self._sync_upstream_stop(job["destroy_at"])
        self._register_channel(cfg)
        self._persist()
        label = self._model(job["gpu_model"]).get("label") or job["gpu_model"]
        self._notify("deployed", "LightCC GPU 已就绪",
                     f"{label} 已开机，计费自 {_fmt(now)} 起。\n"
                     f"ComfyUI：{job.get('comfy_url') or '—'}\n"
                     f"画布：{job.get('canvas_url') or '—'}\n"
                     f"定时销毁：{_fmt(job.get('destroy_at'))}")
        return self.tick

    def _sync_upstream_stop(self, destroy_at: float | None) -> None:
        """同步 / 取消 LightCC 官方定时停止接口；失败不拖垮本地调度。"""
        job = self._job
        if not job or not job.get("instance_id"):
            return
        try:
            client = self.make_client()
            if destroy_at:
                client.set_timed_stop(job["instance_id"], format_stop_time(destroy_at))
            else:
                client.cancel_timed_stop(job["instance_id"])
        except Exception as exc:  # noqa: BLE001
            job["last_error"] = f"平台定时停止同步失败：{exc}"

    def _running_step(self, cfg: dict) -> float | None:
        job, now, destroy_at = self._job, self._clock(), self._job.get("destroy_at")
        if destroy_at and now >= destroy_at:
            return None if self._destroy("定时销毁") else self.tick
        remind = float(cfg.get("remind_before_minutes") or 0)
        if destroy_at and remind > 0 and not job.get("reminded") and now >= destroy_at - remind * 60:
            job["reminded"] = True
            self._persist()
            self._notify("destroy_remind", "实例即将销毁",
                         f"LightCC 实例将于 {_fmt(destroy_at)} 自动销毁，要续时请在画布里延时。")
        try:
            inst = self.make_client().instance(job["instance_id"])
        except Exception as exc:  # noqa: BLE001 查不到不误判已销毁
            job["last_error"], inst = str(exc), {}
        if inst is None or is_gone_status(inst):
            return self._finish_gone("实例已被外部销毁，渠道已切回。")
        return self._idle_step(cfg, now)

    def _idle_step(self, cfg: dict, now: float) -> float | None:
        job, idle_minutes = self._job, float(cfg.get("idle_destroy_minutes") or 0)
        if idle_minutes <= 0:
            return self.tick
        idle = self._queue_check(job.get("comfy_url") or "")
        if idle is True:
            if job.get("idle_since") is None:
                job["idle_since"] = now
                self._persist()
            elif now - job["idle_since"] >= idle_minutes * 60:
                return None if self._destroy("空闲自动销毁") else self.tick
        elif idle is False:
            job["idle_since"] = None
        return self.tick

    def _destroy(self, reason: str) -> bool:
        job, previous = self._job, self._job["phase"]
        job["phase"] = "destroying"
        self._persist()
        try:
            self.make_client().destroy(job["instance_id"])
        except Exception as exc:  # noqa: BLE001 已不存在也算销毁完成
            if _kind(exc) != "not_found":
                job.update(phase=previous, last_error=f"销毁失败：{exc}")
                self._persist()
                if not job.get("destroy_fail_notified"):
                    job["destroy_fail_notified"] = True
                    self._notify("error", "销毁失败",
                                 f"应用 {job['instance_id']} 销毁失败，仍在计费：{exc}")
                return False
        self._unregister_channel()
        job.update(phase="done", ended_at=self._clock(), destroy_reason=reason,
                   destroyed_instance_id=job["instance_id"], instance_id=None)
        self._persist()
        cost = self._job_view(job)["estimated_cost"]
        self._notify("destroyed", "实例已销毁", f"{reason}完成，计费已停。本次约 ¥{cost:.2f}。")
        return True

    def recover(self) -> dict:
        with self._lock:
            self._job = None
            job = self._current_job()
            if not job or job.get("phase") not in ACTIVE_PHASES:
                return {"action": "none"}
            if not self.has_api_key():
                self._unregister_channel()
                job.update(phase="failed", ended_at=self._clock(),
                           last_error="API 密钥已移除，无法对账/销毁，请到 LightCC 控制台确认实例")
                self._persist()
                self._notify("error", "LightCC 任务中断", job["last_error"])
                return {"action": "no_key_cleanup"}
            if job["phase"] == "grabbing":
                job["monitor_stopped"] = False
                self._persist()
                self._ensure_worker()
                return {"action": "resume_grab"}
            try:
                inst = self.make_client().instance(job["instance_id"])
            except Exception as exc:  # noqa: BLE001
                job["last_error"], inst = f"启动对账失败：{exc}", {}
            if inst is None or is_gone_status(inst):
                self._finish_gone("启动对账发现实例已不存在，渠道已切回。")
                return {"action": "already_gone"}
            if job.get("destroy_at") and self._clock() >= job["destroy_at"]:
                ok = self._destroy("定时销毁（启动补执行）")
                return {"action": "destroy_overdue" if ok else "destroy_failed"}
            if job["phase"] == "running" and not self._channel_ops.exists(job.get("channel_id")):
                self._register_channel(self._cfg())
                self._persist()
            if job.get("monitor_stopped"):
                return {"action": "monitor_stopped"}
            self._ensure_worker()
            return {"action": "resume_monitor"}
