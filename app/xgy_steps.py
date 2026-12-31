# -*- coding: utf-8 -*-
"""仙宫云状态机生命周期步进：抢卡、开机探活、运行监控、空闲/定时销毁与重启对账。"""
from __future__ import annotations

from .xgy_ops import (
    ACTIVE_PHASES, DEPLOY_TIMEOUT, HEALTH_TIMEOUT, IMAGE_FEE, INTERVAL_CAP,
    MAX_CONSECUTIVE, error_kind as _kind, fmt_time as _fmt,
    grab_interval as _interval, instance_status, is_gone_status,
    is_running_status, parse_ts as _ts, power_of, quiet as _quiet,
)


class XgyStepsMixin:
    """状态步进与恢复方法集，由 XgyManager 混入。"""

    def _verify_image(self, cfg: dict) -> dict:
        """抢卡前向平台核验镜像：查无此镜像直接拦下，类型不符按平台登记自动改正。
        返回平台镜像信息（含名称与镜像费 price）；网络失败按空 dict 继续，
        留给部署阶段按原错误提示。"""
        client = self.make_client()
        lookup = getattr(client, "image", None)
        if not callable(lookup):
            return {}
        image_id = str(cfg.get("image_id") or "").strip()
        try:
            img = lookup(image_id)
        except Exception as exc:  # noqa: BLE001 网络/限流不挡，只认「镜像不存在」
            if _kind(exc) not in ("image_missing", "not_found"):
                return {}
            img = None
        if not img:
            raise ValueError("仙宫云找不到这个镜像：核对镜像 ID 是否抄全，"
                             "或选内置镜像（听音画布集成版 v2 / v3）")
        actual = str(img.get("image_type") or "").strip()
        if actual in ("private", "public", "community") \
                and actual != str(cfg.get("image_type") or "").strip():
            self.store().update_config({"image_type": actual})
            cfg["image_type"] = actual
        return img if isinstance(img, dict) else {}

    def _check_balance(self, cfg: dict, priority: list,
                       image_fee: float = IMAGE_FEE) -> bool:
        try:
            balance = float(self.make_client().balance())
        except Exception as exc:  # noqa: BLE001
            if _kind(exc) in ("auth", "balance"):
                self._fail("error", "抢卡失败", f"查余额失败：{exc}")
                return True
            self._job["last_error"] = f"查余额失败（继续抢卡）：{exc}"
            self._persist()
            return False
        self.note_balance(balance)
        self._job["balance_at_start"] = balance
        prices = [float(p) for m in priority if (p := self._model(m).get("price")) is not None]
        cheapest = min(prices) + image_fee if prices else 0.0
        warn, budget = float(cfg.get("balance_warn_cny") or 0), float(cfg.get("budget_cny") or 0)
        if balance < cheapest:
            self._fail("balance_low", "余额不足", f"余额 ¥{balance:.2f}，不够最便宜型号 1 小时"
                       f"（约 ¥{cheapest:.2f} 含镜像费），已停止抢卡，请先充值。")
            return True
        if balance <= 0 or (warn > 0 and balance < warn) or (budget > 0 and balance < budget):
            self._notify("balance_low", "余额提醒", f"余额 ¥{balance:.2f}，低于提醒线，抢卡继续，记得充值。")
        self._persist()
        return False

    def _refresh_instance(self, job: dict) -> None:
        """关机/开机等动作后立即向平台对一次账，界面不用等下一轮轮询；
        查询失败不影响动作结果（下一轮轮询会补）。"""
        try:
            inst = self.make_client().instance(job["instance_id"])
        except Exception:  # noqa: BLE001
            return
        if isinstance(inst, dict) and inst and not is_gone_status(inst):
            self._sync_instance(job, inst)

    def _deploy_body(self, cfg: dict, model_id: str) -> dict:
        body = {
            "gpu_model": model_id, "gpu_count": int(cfg.get("gpu_count") or 1),
            "data_center_id": cfg.get("data_center_id") or 1,
            "image": cfg.get("image_id"), "image_type": cfg.get("image_type") or "community",
        }
        # 平台 deploy 两个字段都是 required：storage 默认 false（不挂云储存，可选），
        # 挂载目录始终带上默认值，开启 storage 才真正挂到该目录（缺目录时实测没挂上）。
        body["storage"] = bool(cfg.get("storage"))
        body["storage_mount_path"] = str(cfg.get("storage_mount_path") or "/root/cloud")
        for key in ("system_disk_expand", "system_disk_expand_size"):
            if cfg.get(key):
                body[key] = cfg[key]
        if self._job and self._job.get("disk_expand_disabled"):
            body.pop("system_disk_expand", None)
            body.pop("system_disk_expand_size", None)
        return body

    def _grab_step(self, cfg: dict) -> float | None:
        job, now = self._job, self._clock()
        if job.get("deadline") and now > job["deadline"]:
            return self._fail("grab_failed", "抢卡超时", f"已抢 {job['attempts']} 次仍未抢到，停止抢卡。")
        client, transient, limited = self.make_client(), False, False
        base = _interval(cfg)
        job["grab_interval_seconds"] = base
        for model_id in job["gpu_priority"]:
            instance_id, fate = self._deploy_attempt(client, cfg, model_id)
            if fate == "skip":
                continue
            if fate == "fatal":
                return None
            if fate != "ok":
                transient, limited = True, fate == "rate_limit"
                break
            price = self._model(model_id).get("price")
            fee = job.get("image_price")
            price_per_hour = None if price is None else float(price) + float(
                fee if isinstance(fee, (int, float)) else IMAGE_FEE)
            job.update(
                instance_id=str(instance_id), gpu_model=model_id, rate_limited=False,
                current_interval_seconds=base, next_attempt_at=None,
                last_attempt_result=f"{model_id}：已抢到，部署中",
                price_per_hour=price_per_hour,
                phase="deploying", deploying_since=now, consecutive_errors=0,
            )
            self._set_urls(client, cfg)
            self._persist()
            label = self._model(model_id).get("label") or model_id
            self._notify("grab_deploying", "抢到卡，正在开机",
                         f"{label} 已部署，实例 {instance_id}，等 ComfyUI 就绪后会发链接。")
            return self.deploy_poll
        job["consecutive_errors"] = job.get("consecutive_errors", 0) + 1 if transient and not limited else 0
        if job["consecutive_errors"] >= MAX_CONSECUTIVE:
            return self._fail("grab_failed", "抢卡失败",
                              f"上游连续失败 {MAX_CONSECUTIVE} 次：{job['last_error']}")
        if limited:
            cur = float(job.get("current_interval_seconds") or base)
            delay = min(INTERVAL_CAP, max(base * 2, cur * 2)) if job.get("rate_limited") else min(INTERVAL_CAP, base * 2)
            job.update(rate_limited=True, current_interval_seconds=delay)
        else:
            delay = base
            job.update(rate_limited=False, current_interval_seconds=base)
        job["next_attempt_at"] = self._clock() + delay
        self._persist()
        return delay

    def _deploy_attempt(self, client, cfg: dict, model_id: str):
        """对单个型号试部署一次，返回 (instance_id, fate)：ok 成功 / skip 无卡换下一个 /
        stop 记错转重试 / rate_limit 限流 / fatal 已终止任务（_fail 已写状态）。"""
        job = self._job
        job["attempts"] += 1
        job["last_attempt_at"] = self._clock()
        try:
            instance_id = client.deploy(self._deploy_body(cfg, model_id))
        except Exception as exc:  # noqa: BLE001 按 kind 分类
            if _kind(exc) == "disk_expand" and not job.get("disk_expand_disabled"):
                job["disk_expand_disabled"] = True
                job["attempts"] += 1
                job["last_attempt_at"] = self._clock()
                try:
                    instance_id = client.deploy(self._deploy_body(cfg, model_id))
                except Exception as exc2:  # noqa: BLE001
                    exc = exc2
                else:
                    exc = None
            if exc is None:
                return instance_id, "ok"
            kind, job["last_error"] = _kind(exc), str(exc)
            job["last_attempt_result"] = f"{model_id}：{exc}"
            if kind == "no_gpu":
                return None, "skip"
            if kind in ("auth", "balance"):
                self._fail("balance_low" if kind == "balance" else "error",
                           "抢卡失败", f"部署被拒：{exc}")
                return None, "fatal"
            return None, "rate_limit" if kind == "rate_limit" else "stop"
        return instance_id, "ok"

    def _set_urls(self, client, cfg: dict) -> None:
        fn = getattr(client, "container_url", None) or _quiet(lambda: self._client_mod().container_url)
        if fn is None:
            self._job["last_error"] = "拿不到容器访问地址（container_url 不可用）"
            return
        iid = self._job["instance_id"]
        self._job["canvas_url"] = fn(iid, int(cfg.get("canvas_port") or 3200))
        self._job["comfy_url"] = fn(iid, int(cfg.get("comfy_port") or 8188))

    def _deploy_step(self, cfg: dict) -> float | None:
        job, now = self._job, self._clock()
        if now - (job.get("deploying_since") or now) > DEPLOY_TIMEOUT:
            return self._fail("error", "实例开机超时",
                              f"实例 {job['instance_id']} 超过 30 分钟未就绪，可能仍在计费，请到仙宫云控制台确认并手动销毁。")
        try:
            inst = self.make_client().instance(job["instance_id"])
        except Exception as exc:  # noqa: BLE001
            if _kind(exc) == "auth":
                return self._fail("error", "部署对账失败", f"令牌无效：{exc}")
            job["last_error"] = str(exc)
            self._persist()
            return self.deploy_poll
        if inst is None or is_gone_status(inst):
            return self._fail("error", "实例已不存在", "部署中实例被外部销毁，抢卡结束。")
        if self._sync_inst_fields(job, inst):
            self._persist()
        if not is_running_status(inst):
            return self.deploy_poll
        if job.get("health_since") is None:
            job["health_since"] = now
            self._persist()
        if self._health_check(job.get("comfy_url") or ""):
            return self._become_running(cfg)
        if now - job["health_since"] > HEALTH_TIMEOUT:
            return self._fail("error", "ComfyUI 未就绪", f"实例 {job['instance_id']} 已开机但 "
                              "ComfyUI 10 分钟未响应，可能仍在计费，请手动确认/销毁。")
        return self.health_poll

    def _become_running(self, cfg: dict) -> float:
        job, now = self._job, self._clock()
        job.update(phase="running", deployed_at=now, reminded=False,
                   running_since=now, billed_seconds=0.0, stopped_at=None,
                   instance_status="running")
        planned, auto_hours = _ts(cfg.get("destroy_at")), float(cfg.get("auto_destroy_hours") or 0)
        if planned and planned > now:
            job["destroy_at"] = planned
        elif auto_hours > 0:
            job["destroy_at"] = now + auto_hours * 3600
        self._register_channel(cfg)
        self._persist()
        label = self._model(job["gpu_model"]).get("label") or job["gpu_model"]
        self._notify("deployed", "仙宫云 GPU 已就绪", f"{label} 已开机，计费自 {_fmt(now)} 起。\n"
                     f"画布：{job.get('canvas_url') or '—'}\nComfyUI：{job.get('comfy_url') or '—'}\n"
                     f"定时销毁：{_fmt(job.get('destroy_at'))}")
        return self.tick

    def _running_step(self, cfg: dict) -> float | None:
        job, now, destroy_at = self._job, self._clock(), self._job.get("destroy_at")
        if destroy_at and now >= destroy_at:
            return None if self._destroy("定时销毁") else self.tick
        remind = float(cfg.get("remind_before_minutes") or 0)
        if destroy_at and remind > 0 and not job.get("reminded") and now >= destroy_at - remind * 60:
            job["reminded"] = True
            self._persist()
            self._notify("destroy_remind", "实例即将销毁",
                         f"仙宫云实例将于 {_fmt(destroy_at)} 自动销毁，要续时请在画布里延时。")
        try:
            inst = self.make_client().instance(job["instance_id"])
        except Exception as exc:  # noqa: BLE001 查不到不误判已销毁
            job["last_error"], inst = str(exc), {}
        if inst is None or is_gone_status(inst):
            return self._finish_gone("实例已被外部销毁，渠道已切回。")
        self._sync_instance(job, inst)
        return self._idle_step(cfg, now)

    def _sync_inst_fields(self, job: dict, inst: dict) -> bool:
        """计费与云储存挂载以平台实例返回为准：price_per_hour 已含 base_price +
        image_price（v3 ¥0.10 / v2 ¥0.20），storage_mount_path 为空 = 云储存没挂上。"""
        if not isinstance(inst, dict):
            return False
        changed = False
        pp = inst.get("price_per_hour")
        if isinstance(pp, (int, float)) and not isinstance(pp, bool) and pp > 0 \
                and job.get("price_per_hour") != float(pp):
            job["price_per_hour"], changed = float(pp), True
        for key in ("base_price", "image_price"):
            value = inst.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool) \
                    and job.get(key) != float(value):
                job[key], changed = float(value), True
        mount = inst.get("storage_mount_path")
        if isinstance(mount, str) and job.get("storage_mount_path") != mount:
            job["storage_mount_path"], changed = mount, True
        return changed

    def _sync_instance(self, job: dict, inst: dict) -> None:
        """把平台实例状态同步进 job：控制台或本页关机/开机后，界面状态、运行时长、
        预估费用都跟着平台走（关机即冻结，备份中/已关机不显示成运行中）。"""
        status, power, now = instance_status(inst), power_of(inst), self._clock()
        changed = self._sync_inst_fields(job, inst)
        if status and job.get("instance_status") != status:
            job["instance_status"], changed = status, True
        retain = inst.get("retain_price")
        if isinstance(retain, (int, float)) and job.get("retain_price") != retain:
            job["retain_price"], changed = float(retain), True
        if power == "stopped":
            if job.get("running_since"):
                job["billed_seconds"] = float(job.get("billed_seconds") or 0) \
                    + max(0.0, now - float(job["running_since"]))
                job["running_since"], changed = None, True
            elif "billed_seconds" not in job:
                # 升级前的旧任务没有运行段字段：按部署到此刻补一次累计，之后照常冻结
                deployed = job.get("deployed_at")
                job["billed_seconds"] = max(0.0, now - float(deployed)) if deployed else 0.0
                job["running_since"], changed = None, True
            if not job.get("stopped_at"):
                job["stopped_at"], changed = now, True
        elif power == "running":
            was_stopped = bool(job.get("stopped_at"))
            if was_stopped:
                job["stopped_at"], changed = None, True
            if not job.get("running_since"):
                # 旧数据没有 running_since：从部署时刻补算；关机后再开机从此刻起算
                fresh = was_stopped or bool(job.get("billed_seconds"))
                job["running_since"] = now if fresh else (job.get("deployed_at") or now)
                changed = True
        if changed:
            self._persist()

    def _idle_step(self, cfg: dict, now: float) -> float | None:
        job, idle_minutes = self._job, float(cfg.get("idle_destroy_minutes") or 0)
        # 已关机不去探活 ComfyUI（连不上只会白等超时），空闲销毁也不适用于关机态
        if idle_minutes <= 0 or job.get("stopped_at"):
            return min(self.tick, 10.0)
        idle = self._queue_check(job.get("comfy_url") or "")
        if idle is True:
            if job.get("idle_since") is None:
                job["idle_since"] = now
                self._persist()
            elif now - job["idle_since"] >= idle_minutes * 60:
                return None if self._destroy("空闲自动销毁") else self.tick
        elif idle is False:
            job["idle_since"] = None
        return min(self.tick, 10.0)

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
                    self._notify("error", "销毁失败", f"实例 {job['instance_id']} 销毁失败，仍在计费：{exc}")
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
            if not self.has_token():
                self._unregister_channel()
                job.update(phase="failed", ended_at=self._clock(),
                           last_error="令牌已移除，无法对账/销毁，请到仙宫云控制台确认实例")
                self._persist()
                self._notify("error", "仙宫云任务中断", job["last_error"])
                return {"action": "no_token_cleanup"}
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
            if job["phase"] == "running":
                self._sync_instance(job, inst)
                if not self._channel_ops.exists(job.get("channel_id")):
                    self._register_channel(self._cfg())
                    self._persist()
            if job.get("monitor_stopped"):
                return {"action": "monitor_stopped"}
            self._ensure_worker()
            return {"action": "resume_monitor"}
