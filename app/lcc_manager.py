# -*- coding: utf-8 -*-
"""LightCC GPU 状态机（AGENTS 13.11）：抢卡→创建→探活→注册渠道→监控销毁。"""
from __future__ import annotations

import re
import threading
import time
import uuid

from .lcc_ops import (
    ACTIVE_PHASES, ConflictError, MAX_CONSECUTIVE,
    default_channel_ops, default_queue_idle as _default_queue,
    error_kind as _kind, fmt_time as _fmt, grab_interval as _interval,
    merge_notify_log, parse_ts as _ts, probe_comfy as _probe, quiet as _quiet,
)
from .lcc_steps import LccStepsMixin


class LccManager(LccStepsMixin):
    """可注入 store/client/notify/clock/sleep/channel_ops；autostart=False 不起线程。"""

    def __init__(
        self, store=None, client_module=None, client_factory=None, notify=None,
        clock=None, sleep=None, channel_ops=None, health_check=None,
        queue_check=None, autostart=True,
        tick_seconds=30.0, deploy_poll_seconds=15.0, health_poll_seconds=10.0,
    ):
        self._store, self._client_module = store, client_module
        self._client_factory, self._notify_mod = client_factory, notify
        self._clock, self._sleep_fn = clock or time.time, sleep
        self._channel_ops = channel_ops or default_channel_ops()
        self._health_check = health_check or (lambda u: bool(_probe(u, "/system_stats")))
        self._queue_check = queue_check or _default_queue
        self.autostart, self.tick = autostart, tick_seconds
        self.deploy_poll, self.health_poll = deploy_poll_seconds, health_poll_seconds
        self._job: dict | None = None
        self._balance = self._balance_at = None
        self._cancel_requested = False
        self._thread: threading.Thread | None = None
        self._wake, self._lock = threading.Event(), threading.RLock()

    def _lazy(self, attr: str, name: str):
        if getattr(self, attr) is None:
            from importlib import import_module
            setattr(self, attr, import_module(f".{name}", __package__))
        return getattr(self, attr)

    def store(self): return self._lazy("_store", "lcc_store")
    def _client_mod(self): return self._lazy("_client_module", "lcc_client")
    def _notify_module(self): return self._lazy("_notify_mod", "xgy_notify")

    def make_client(self):
        key = self.store().api_key()
        if self._client_factory:
            return self._client_factory(key)
        return self._client_mod().LccClient(key)

    def gpu_models(self) -> list:
        return list(_quiet(lambda: self._client_mod().GPU_MODELS, []) or [])

    def has_api_key(self) -> bool:
        return bool(_quiet(lambda: self.store().has_api_key(), False))

    def note_balance(self, value: float) -> None:
        self._balance, self._balance_at = float(value), self._clock()

    def notify_test(self, channel: str) -> dict:
        try:
            r = self._notify_module().test_channel(
                channel, store=self.store(), test_title="LightCC 通知测试")
        except Exception as exc:
            r = {"channel": channel, "ok": False, "detail": f"测试发送异常：{exc}"}
        if not isinstance(r, dict):
            r = {"channel": channel, "ok": bool(r)}
        self._record_notify("test", "通知测试", [r])
        return r

    def _record_notify(self, event: str, title: str, results: list) -> None:
        entry = {"at": self._clock(), "event": event, "title": title, "results": results}
        def save_top():
            log = list((self.store().load() or {}).get("notify_log") or [])
            log.append(entry)
            del log[:-50]
            self.store().save({"notify_log": log})
        _quiet(save_top)
        if self._job is not None:
            log = self._job.setdefault("notify_log", [])
            log.append(entry)
            del log[:-20]
            _quiet(self._persist)

    def _notify_log_view(self) -> list:
        top = _quiet(lambda: (self.store().load() or {}).get("notify_log"), []) or []
        job = _quiet(self._current_job, self._job)
        return merge_notify_log(top, (job or {}).get("notify_log"))

    def _model(self, model_id) -> dict:
        return next((r for r in self.gpu_models() if str(r.get("id")) == str(model_id)), {})

    def _cfg(self) -> dict:
        cfg = dict(self.store().load() or {})
        cfg.update((self._job or {}).get("overrides") or {})
        return cfg

    def _current_job(self) -> dict | None:
        if self._job is None:
            job = (self.store().load() or {}).get("job")
            self._job = job if isinstance(job, dict) and job.get("phase") else None
        return self._job

    def _persist(self) -> None:
        self.store().save({"job": self._job})

    def _job_view(self, job: dict | None) -> dict | None:
        if not job:
            return None
        now, view = self._clock(), dict(job)
        end = job.get("ended_at") or now
        view["elapsed_seconds"] = max(0, int(end - (job.get("started_at") or now)))
        deployed = job.get("deployed_at")
        view["estimated_cost"] = (
            round((job.get("price_per_hour") or 0) * max(0.0, end - deployed) / 3600, 2)
            if deployed else 0.0
        )
        view["destroy_in_seconds"] = (
            int(job["destroy_at"] - now) if job.get("destroy_at") else None
        )
        nxt = job.get("next_attempt_at")
        view["next_attempt_in_seconds"] = max(0, int(nxt - now)) if nxt else None
        return view

    def balance_privacy(self) -> bool:
        cfg = _quiet(lambda: self.store().load(), {}) or {}
        return cfg.get("balance_privacy") is not False

    def mask_amounts(self, text: str) -> str:
        if not self.balance_privacy():
            return text
        return re.sub(r"¥\s*[\d,]+(?:\.\d+)?", "¥ ••••", str(text))

    def status(self) -> dict:
        return {
            "configured": self.has_api_key(),
            "balance": self._balance,
            "balance_privacy": self.balance_privacy(),
            "job": self._job_view(_quiet(self._current_job, self._job)),
            "notify_log": self._notify_log_view(),
            "balance_at": self._balance_at,
            "gpu_models": self.gpu_models(),
            "now": self._clock(),
        }

    def _notify(self, event: str, title: str, body: str) -> None:
        body = self.mask_amounts(body)
        def dispatch():
            mod = self._notify_module()
            return (mod if callable(mod) else mod.dispatch)(
                event, title, body, store=self.store(), default_title="LightCC 通知") or []

        results = _quiet(dispatch)
        if results is None:
            results = [{"channel": "notify", "ok": False, "detail": "通知发送异常"}]
        self._record_notify(event, title, results)

    def start_grab(self, overrides: dict | None = None) -> dict:
        with self._lock:
            if not self.has_api_key():
                raise ValueError("还没配置 LightCC API 密钥")
            current = self._current_job()
            if current and (
                current.get("phase") in ACTIVE_PHASES
                or (current.get("phase") == "failed" and current.get("instance_id"))
            ):
                raise ConflictError("已有进行中的 LightCC 任务，先取消或销毁再抢")
            cfg = dict(self.store().load() or {})
            cfg.update(overrides or {})
            priority = [str(m).strip() for m in cfg.get("gpu_priority") or [] if str(m).strip()]
            if not priority:
                raise ValueError("还没选要抢的 GPU 型号")
            if not str(cfg.get("image_id") or "").strip():
                raise ValueError("还没配置镜像 ID")
            now, max_wait = self._clock(), float(cfg.get("max_wait_hours") or 0)
            job = dict.fromkeys((
                "instance_id", "gpu_model", "price_per_hour", "deployed_at",
                "destroy_at", "channel_id", "prev_default", "canvas_url", "comfy_url",
                "last_error", "balance_at_start", "deploying_since", "health_since",
                "idle_since", "ended_at", "destroy_reason",
            ))
            job.update(
                id=uuid.uuid4().hex[:12], phase="grabbing", gpu_priority=priority,
                attempts=0, started_at=now, reminded=False, notify_log=[],
                deadline=now + max_wait * 3600 if max_wait > 0 else None,
                overrides=dict(overrides or {}), monitor_stopped=False, consecutive_errors=0,
                grab_interval_seconds=_interval(cfg), current_interval_seconds=_interval(cfg),
                rate_limited=False, last_attempt_at=None, last_attempt_result=None,
                next_attempt_at=None, gpu_memory_map=dict((self._job or {}).get("gpu_memory_map") or {}),
            )
            self._job, self._cancel_requested = job, False
            self._persist()
            if self._check_balance(cfg, priority):
                return self._job_view(job)
            self._notify("grab_started", "开始抢卡",
                         f"按 {' → '.join(priority)} 顺序抢卡，抢到会再通知。")
            self._ensure_worker()
            return self._job_view(job)

    def _check_balance(self, cfg: dict, priority: list) -> bool:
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
        cheapest = min(prices) if prices else 0.0
        warn, budget = float(cfg.get("balance_warn_cny") or 0), float(cfg.get("budget_cny") or 0)
        if balance < cheapest:
            self._fail("balance_low", "余额不足", f"余额 ¥{balance:.2f}，不够最便宜型号 1 小时"
                       f"（约 ¥{cheapest:.2f}），已停止抢卡，请先充值。")
            return True
        if balance <= 0 or (warn > 0 and balance < warn) or (budget > 0 and balance < budget):
            self._notify("balance_low", "余额提醒", f"余额 ¥{balance:.2f}，低于提醒线，抢卡继续，记得充值。")
        self._persist()
        return False

    def step(self) -> float | None:
        job = self._job or self._current_job()
        if not job or job.get("phase") not in ACTIVE_PHASES:
            return None
        if self._cancel_requested:
            self._cancel_requested = False
            if job["phase"] == "grabbing":
                job.update(phase="cancelled", ended_at=self._clock())
            else:
                job["monitor_stopped"] = True
            self._persist()
            return None
        if job.get("monitor_stopped"):
            return None
        handler = {"grabbing": self._grab_step, "deploying": self._deploy_step,
                   "running": self._running_step}.get(job["phase"])
        return handler(self._cfg()) if handler else None

    def pump(self, max_steps: int = 10000) -> int:
        for steps in range(1, max_steps + 1):
            delay = self.step()
            if delay is None:
                return steps
            self._sleep(delay)
        return max_steps

    def _sleep(self, seconds: float) -> None:
        if self._sleep_fn is not None:
            self._sleep_fn(seconds)
        else:
            self._wake.wait(seconds)
            self._wake.clear()

    def _ensure_worker(self) -> None:
        if not self.autostart:
            return
        if self._thread is not None and self._thread.is_alive():
            self._wake.set()
            return
        self._thread = threading.Thread(target=self._run, name="lcc-manager", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        errors = 0
        while True:
            try:
                delay, errors = self.step(), 0
            except Exception as exc:  # noqa: BLE001 线程不能因一步异常死掉
                errors += 1
                if self._job is not None:
                    self._job["last_error"] = f"监控异常：{exc}"
                if errors >= MAX_CONSECUTIVE:
                    self._notify("error", "LightCC 监控异常", f"连续失败 {errors} 次已停监控：{exc}")
                    return
                delay = self.tick
            if delay is None:
                return
            self._sleep(delay)

    def _fail(self, event: str, title: str, body: str) -> None:
        body = self.mask_amounts(body)
        self._job.update(phase="failed", ended_at=self._clock(), last_error=body)
        self._persist()
        self._notify(event, title, body)
        return None

    def _register_channel(self, cfg: dict) -> None:
        job = self._job
        label = self._model(job["gpu_model"]).get("label") or job["gpu_model"]
        try:
            result = self._channel_ops.register(
                job.get("comfy_url") or "", f"LightCC {label}",
                bool(cfg.get("auto_switch_channel", True)),
            ) or {}
            job["channel_id"] = result.get("channel_id")
            if result.get("prev_default") is not None:
                job["prev_default"] = result["prev_default"]
        except Exception as exc:  # noqa: BLE001
            job["last_error"] = f"渠道注册失败：{exc}"
            self._notify("error", "渠道注册失败",
                         f"GPU 已就绪但渠道没登记上，可手动添加 {job.get('comfy_url')}：{exc}")

    def _unregister_channel(self) -> None:
        job = self._job
        if not job or not job.get("channel_id"):
            return
        try:
            self._channel_ops.unregister(job["channel_id"], job.get("prev_default"))
        except Exception as exc:  # noqa: BLE001
            job["last_error"] = f"渠道清理失败：{exc}"
        job["channel_id"] = None

    def _finish_gone(self, body: str) -> None:
        self._unregister_channel()
        self._job.update(phase="done", ended_at=self._clock(), instance_id=None,
                         destroy_reason="外部已销毁")
        self._persist()
        self._notify("destroyed", "实例已销毁", body)
        return None

    def destroy_now(self, reason: str = "手动销毁") -> dict:
        with self._lock:
            job = self._current_job()
            if not job or not job.get("instance_id"):
                if job and job.get("phase") == "done":
                    return {"ok": True, "job": self._job_view(job)}
                raise ValueError("没有可销毁的实例")
            ok = self._destroy(reason)
            self._wake.set()
            if not ok:
                self._ensure_worker()
            return {"ok": ok, "error": None if ok else job.get("last_error"),
                    "job": self._job_view(job)}

    def _instance_action(self, name: str, *args) -> dict:
        job = self._current_job()
        if not job or not job.get("instance_id"):
            raise ValueError("没有正在运行的实例")
        getattr(self.make_client(), name)(job["instance_id"], *args)
        return {"ok": True, "job": self._job_view(job)}

    def stop(self) -> dict: return self._instance_action("stop")
    def start(self) -> dict:
        result = self._instance_action("restart")
        if self._job:
            self._job["monitor_stopped"] = False
            self._persist()
            self._ensure_worker()
        return result

    def cancel(self) -> dict:
        job = self._current_job()
        if not job or job.get("phase") not in ACTIVE_PHASES:
            raise ValueError("没有进行中的任务可取消")
        self._cancel_requested = True
        self._wake.set()
        if not self.autostart or self._thread is None or not self._thread.is_alive():
            self.step()
        return {"ok": True, "job": self._job_view(self._job)}

    def _schedule(self, destroy_at: float | None) -> dict:
        job = self._current_job()
        if not job or job.get("phase") not in ("deploying", "running"):
            raise ValueError("没有运行中的实例可排期")
        job.update(destroy_at=destroy_at, reminded=False,
                   destroy_fail_notified=False, monitor_stopped=False)
        self._sync_upstream_stop(destroy_at)
        self._persist()
        self._wake.set()
        self._ensure_worker()
        return {"ok": True, "job": self._job_view(job)}

    def extend(self, hours: float) -> dict:
        if float(hours) <= 0:
            raise ValueError("延时小时数必须大于 0")
        base = max(self._clock(), (self._current_job() or {}).get("destroy_at") or 0)
        return self._schedule(base + float(hours) * 3600)

    def set_destroy_at(self, value) -> dict:
        ts = _ts(value)
        if not ts or ts <= self._clock():
            raise ValueError("销毁时间必须在未来")
        return self._schedule(ts)

    def cancel_destroy(self) -> dict: return self._schedule(None)


manager = LccManager()
