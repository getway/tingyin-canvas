# -*- coding: utf-8 -*-
"""仙宫云 GPU 状态机（AGENTS 13.10）：抢卡→部署→健康检查→注册渠道→监控销毁；线程循环 step()。"""
from __future__ import annotations; import random, threading, time, uuid; from datetime import datetime
CHANNEL_NAME, IMAGE_FEE = "仙宫云 GPU", 0.2  # 镜像费 ¥/小时，计入预估与余额门槛
INTERVAL_MIN, INTERVAL_CAP, MAX_CONSECUTIVE = 5.0, 300.0, 30; DEPLOY_TIMEOUT, HEALTH_TIMEOUT = 30 * 60, 10 * 60
def _interval(cfg: dict) -> float:  # 配置间隔钳制 [5,3600]，防打爆上游 API
    try: return min(3600.0, max(INTERVAL_MIN, float(cfg.get("grab_interval_seconds") or 20)))
    except (TypeError, ValueError): return 20.0
ACTIVE_PHASES = ("grabbing", "deploying", "running", "destroying")
_RUNNING_WORDS = ("run", "online", "开机", "运行", "已启动", "启动完成")
class ConflictError(ValueError): pass  # 已有活跃 job 时再抢卡（路由映射 409）
def _kind(exc: Exception) -> str: return str(getattr(exc, "kind", "") or "api")
def _fmt(ts: float | None) -> str: return time.strftime("%m-%d %H:%M", time.localtime(ts)) if ts else "未定"
def _quiet(fn, default=None):
    try: return fn()
    except Exception: return default  # noqa: BLE001 清理/探活路径容错
def _ts(value) -> float | None:
    if value in (None, "", 0): return None
    if isinstance(value, (int, float)): return float(value)
    try: return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except ValueError: return None
def is_running_status(inst: dict | None) -> bool:  # 是否已开机：字段以实机为准，宽松匹配
    if not inst: return False
    raw = " ".join(str(inst.get(k) or "") for k in ("status", "state", "instance_status", "status_text")).lower()
    return any(word in raw for word in _RUNNING_WORDS)
class DefaultChannelOps:  # 渠道集成：远端 ComfyUI 登记成普通 comfyui 渠道，不另造管线
    def __init__(self, channels_module=None): self._mod = channels_module
    def _channels(self):
        if self._mod is None:
            from . import channels; self._mod = channels
        return self._mod
    def register(self, comfy_url: str, label: str, auto_switch: bool = True) -> dict:
        ch = self._channels(); listing = ch.listing(); prev = listing.get("default") if auto_switch else None
        hit = next((c for c in listing.get("channels") or []
                    if c.get("name") == CHANNEL_NAME), None)
        nodes = [{"url": comfy_url, "label": label, "concurrency": 1}]
        if hit:  # 同名渠道复用：先清空 nodes 再挂新节点（new_nodes 是追加语义）
            ch.update(hit["id"], {"nodes": [], "new_nodes": nodes}); cid = hit["id"]
        else: cid = (ch.create({"name": CHANNEL_NAME, "new_nodes": nodes}) or {}).get("channel")
        if prev == cid: prev = "ch-local"
        if auto_switch and cid: ch.set_default(cid)
        return {"channel_id": cid, "prev_default": prev}
    def unregister(self, cid: str | None, prev_default: str | None) -> None:
        if not cid: return
        ch = self._channels(); current = _quiet(lambda: ch.listing().get("default"))
        _quiet(lambda: ch.delete(cid))  # 渠道已不存在也算清完
        restored = prev_default and prev_default != cid and _quiet(
            lambda: ch.set_default(prev_default), False) is not False
        if not restored and current == cid: _quiet(ch.clear_default)
    def exists(self, cid: str | None) -> bool:
        rows = _quiet(lambda: self._channels().listing().get("channels"), []) or []; return bool(cid) and any(c.get("id") == cid for c in rows)
class XgyManager:  # 可注入 store/client/notify/clock/sleep/channel_ops 等；autostart=False 不起线程
    def __init__(self, store=None, client_module=None, client_factory=None, notify=None,
                 clock=None, sleep=None, channel_ops=None, health_check=None, queue_check=None,
                 random_fn=None, autostart=True, tick_seconds=30.0, deploy_poll_seconds=15.0,
                 health_poll_seconds=10.0):
        self._store, self._client_module, self._client_factory, self._notify_mod = \
            store, client_module, client_factory, notify
        self._clock, self._sleep_fn = clock or time.time, sleep
        self._channel_ops = channel_ops or DefaultChannelOps()
        self._health_check = health_check or (lambda u: bool(_probe(u, "/system_stats")))
        self._queue_check, self._random = queue_check or _default_queue, random_fn or random.random
        self.autostart, self.tick, self.deploy_poll, self.health_poll = \
            autostart, tick_seconds, deploy_poll_seconds, health_poll_seconds
        self._job: dict | None = None; self._balance = self._balance_at = None
        self._cancel_requested = False; self._thread: threading.Thread | None = None
        self._wake, self._lock = threading.Event(), threading.RLock()
    # 依赖懒导入：并行模块未落地时 main 也能起
    def _lazy(self, attr: str, name: str):
        if getattr(self, attr) is None:
            from importlib import import_module; setattr(self, attr, import_module(f".{name}", __package__))
        return getattr(self, attr)
    def store(self): return self._lazy("_store", "xgy_store")
    def _client_mod(self): return self._lazy("_client_module", "xgy_client")
    def _notify_module(self): return self._lazy("_notify_mod", "xgy_notify")
    def make_client(self):
        token = self.store().token(); return self._client_factory(token) if self._client_factory \
            else self._client_mod().XgyClient(token)
    def gpu_models(self) -> list: return list(_quiet(lambda: self._client_mod().GPU_MODELS, []) or [])
    def has_token(self) -> bool: return bool(_quiet(lambda: self.store().has_token(), False))
    def note_balance(self, value: float) -> None: self._balance, self._balance_at = float(value), self._clock()
    def notify_test(self, channel: str) -> dict:
        # 测试发送（含失败 / 未启用被拒）也落记录：没 job 时「最近通知记录」
        # 不能恒空（QA 2026-12-18）。记录独立存 store 顶层 notify_log。
        try: r = self._notify_module().test_channel(channel)
        except Exception as exc: r = {"channel": channel, "ok": False, "detail": f"测试发送异常：{exc}"}
        if not isinstance(r, dict): r = {"channel": channel, "ok": bool(r)}
        self._record_notify("test", "通知测试", [r]); return r
    def _record_notify(self, event: str, title: str, results: list) -> None:
        entry = {"at": self._clock(), "event": event, "title": title, "results": results}
        def save_top():
            log = list((self.store().load() or {}).get("notify_log") or [])
            log.append(entry); del log[:-50]; self.store().save({"notify_log": log})
        _quiet(save_top)
        if self._job is not None:
            log = self._job.setdefault("notify_log", []); log.append(entry); del log[:-20]; _quiet(self._persist)
    def _notify_log_view(self) -> list:
        # 顶层记录为准；旧 job 里独有的记录（升级前）并进来，按内容去重。
        top = list(_quiet(lambda: (self.store().load() or {}).get("notify_log"), []) or [])
        seen = {(r.get("at"), r.get("event"), r.get("title"), str(r.get("results"))) for r in top if isinstance(r, dict)}
        job = _quiet(self._current_job, self._job)
        for r in ((job or {}).get("notify_log") or []):
            if isinstance(r, dict) and (r.get("at"), r.get("event"), r.get("title"), str(r.get("results"))) not in seen:
                top.append(r)
        return sorted(top, key=lambda r: r.get("at") or 0)[-50:]
    def _model(self, model_id) -> dict: return next((r for r in self.gpu_models() if str(r.get("id")) == str(model_id)), {})
    def _cfg(self) -> dict: cfg = dict(self.store().load() or {}); cfg.update((self._job or {}).get("overrides") or {}); return cfg
    def _current_job(self) -> dict | None:
        if self._job is None:
            job = (self.store().load() or {}).get("job")
            self._job = job if isinstance(job, dict) and job.get("phase") else None
        return self._job
    def _persist(self) -> None: self.store().save({"job": self._job})  # 部分合并，不覆盖配置
    def _job_view(self, job: dict | None) -> dict | None:
        if not job: return None
        now, view = self._clock(), dict(job); end = job.get("ended_at") or now
        view["elapsed_seconds"] = max(0, int(end - (job.get("started_at") or now))); deployed = job.get("deployed_at")
        view["estimated_cost"] = round((job.get("price_per_hour") or 0) * max(0.0, end - deployed) / 3600, 2) if deployed else 0.0
        view["destroy_in_seconds"] = int(job["destroy_at"] - now) if job.get("destroy_at") else None
        nxt = job.get("next_attempt_at"); view["next_attempt_in_seconds"] = max(0, int(nxt - now)) if nxt else None; return view
    def status(self) -> dict:  # 不联网：余额是缓存值，路由单独查
        return {"configured": self.has_token(), "balance": self._balance,
                "job": self._job_view(_quiet(self._current_job, self._job)),
                "notify_log": self._notify_log_view(),
                "balance_at": self._balance_at, "gpu_models": self.gpu_models(), "now": self._clock()}
    def _notify(self, event: str, title: str, body: str) -> None:
        def dispatch():
            mod = self._notify_module(); return (mod if callable(mod) else mod.dispatch)(event, title, body) or []
        results = _quiet(dispatch)  # 通知失败不拖垮 GPU 流程，只记日志
        if results is None: results = [{"channel": "notify", "ok": False, "detail": "通知发送异常"}]
        self._record_notify(event, title, results)
    def start_grab(self, overrides: dict | None = None) -> dict:
        with self._lock:
            if not self.has_token(): raise ValueError("还没配置仙宫云访问令牌")
            current = self._current_job()
            if current and (current.get("phase") in ACTIVE_PHASES or
                            (current.get("phase") == "failed" and current.get("instance_id"))):
                raise ConflictError("已有进行中的仙宫云任务，先取消或销毁再抢")
            cfg = dict(self.store().load() or {}); cfg.update(overrides or {})
            priority = [str(m) for m in cfg.get("gpu_priority") or [] if str(m).strip()]
            if not priority: raise ValueError("还没选要抢的 GPU 型号")
            if not str(cfg.get("image_id") or "").strip(): raise ValueError("还没配置镜像 ID")
            now, max_wait = self._clock(), float(cfg.get("max_wait_hours") or 0)
            job = dict.fromkeys(("instance_id", "gpu_model", "price_per_hour", "deployed_at",
                "destroy_at", "channel_id", "prev_default", "canvas_url", "comfy_url",
                "last_error", "balance_at_start", "deploying_since", "health_since",
                "idle_since", "ended_at", "destroy_reason"))
            job.update(id=uuid.uuid4().hex[:12], phase="grabbing", gpu_priority=priority,
                attempts=0, started_at=now, reminded=False, notify_log=[],
                deadline=now + max_wait * 3600 if max_wait > 0 else None,
                overrides=dict(overrides or {}), monitor_stopped=False, consecutive_errors=0,
                grab_interval_seconds=_interval(cfg), current_interval_seconds=_interval(cfg),
                rate_limited=False, last_attempt_at=None, last_attempt_result=None, next_attempt_at=None)
            self._job, self._cancel_requested = job, False; self._persist()
            if self._check_balance(cfg, priority): return self._job_view(job)
            self._notify("grab_started", "开始抢卡", f"按 {' → '.join(priority)} 顺序抢卡，抢到会再通知。")
            self._ensure_worker(); return self._job_view(job)
    def _check_balance(self, cfg: dict, priority: list) -> bool:
         # True=已 failed：撑不过 1 小时直接停
        try: balance = float(self.make_client().balance())
        except Exception as exc:  # noqa: BLE001
            if _kind(exc) in ("auth", "balance"):
                self._fail("error", "抢卡失败", f"查余额失败：{exc}"); return True
            self._job["last_error"] = f"查余额失败（继续抢卡）：{exc}"; self._persist(); return False
        self.note_balance(balance); self._job["balance_at_start"] = balance
        prices = [float(p) for m in priority if (p := self._model(m).get("price")) is not None]
        cheapest = min(prices) + IMAGE_FEE if prices else 0.0
        warn, budget = float(cfg.get("balance_warn_cny") or 0), float(cfg.get("budget_cny") or 0)
        if balance < cheapest:
            self._fail("balance_low", "余额不足", f"余额 ¥{balance:.2f}，不够最便宜型号 1 小时"
                       f"（约 ¥{cheapest:.2f} 含镜像费），已停止抢卡，请先充值。"); return True
        if balance <= 0 or (warn > 0 and balance < warn) or (budget > 0 and balance < budget):
            self._notify("balance_low", "余额提醒", f"余额 ¥{balance:.2f}，低于提醒线，抢卡继续，记得充值。")
        self._persist(); return False
    def step(self) -> float | None:
        job = self._job or self._current_job()
        if not job or job.get("phase") not in ACTIVE_PHASES: return None
        if self._cancel_requested:
            self._cancel_requested = False
            if job["phase"] == "grabbing": job.update(phase="cancelled", ended_at=self._clock())
            else: job["monitor_stopped"] = True  # deploying/running 只停监控不销毁
            self._persist(); return None
        if job.get("monitor_stopped"): return None
        handler = {"grabbing": self._grab_step, "deploying": self._deploy_step,
                   "running": self._running_step}.get(job["phase"])
        return handler(self._cfg()) if handler else None
    def pump(self, max_steps: int = 10000) -> int:  # 同步驱动到终局（测试用）
        for steps in range(1, max_steps + 1):
            delay = self.step()
            if delay is None: return steps
            self._sleep(delay)
        return max_steps
    def _sleep(self, seconds: float) -> None:
        if self._sleep_fn is not None: self._sleep_fn(seconds)
        else: self._wake.wait(seconds); self._wake.clear()
    def _ensure_worker(self) -> None:
        if not self.autostart: return
        if self._thread is not None and self._thread.is_alive():
            self._wake.set(); return
        self._thread = threading.Thread(target=self._run, name="xgy-manager", daemon=True); self._thread.start()
    def _run(self) -> None:
        errors = 0
        while True:
            try: delay, errors = self.step(), 0
            except Exception as exc:  # noqa: BLE001 线程不能因一步异常死掉
                errors += 1
                if self._job is not None: self._job["last_error"] = f"监控异常：{exc}"
                if errors >= MAX_CONSECUTIVE:
                    self._notify("error", "仙宫云监控异常", f"连续失败 {errors} 次已停监控：{exc}"); return
                delay = self.tick
            if delay is None: return
            self._sleep(delay)
    def _fail(self, event: str, title: str, body: str) -> None:
        self._job.update(phase="failed", ended_at=self._clock(), last_error=body)
        self._persist(); self._notify(event, title, body); return None
    def _deploy_body(self, cfg: dict, model_id: str) -> dict:
        body = {"gpu_model": model_id, "gpu_count": int(cfg.get("gpu_count") or 1),
                "data_center_id": cfg.get("data_center_id") or 1, "image": cfg.get("image_id"),
                "image_type": cfg.get("image_type") or "private"}
        for key in ("storage", "system_disk_expand", "system_disk_expand_size"):
            if cfg.get(key): body[key] = cfg[key]
        if self._job and self._job.get("disk_expand_disabled"):
            body.pop("system_disk_expand", None); body.pop("system_disk_expand_size", None)
        return body
    def _grab_step(self, cfg: dict) -> float | None:
        job, now = self._job, self._clock()
        if job.get("deadline") and now > job["deadline"]:
            return self._fail("grab_failed", "抢卡超时", f"已抢 {job['attempts']} 次仍未抢到，停止抢卡。")
        client, transient, limited = self.make_client(), False, False
        base = _interval(cfg); job["grab_interval_seconds"] = base
        for model_id in job["gpu_priority"]:
            job["attempts"] += 1; job["last_attempt_at"] = self._clock()
            try: instance_id = client.deploy(self._deploy_body(cfg, model_id))
            except Exception as exc:  # noqa: BLE001 按 kind 分类
                if _kind(exc) == "disk_expand" and not job.get("disk_expand_disabled"):
                    # 有卡被扩容参数挡掉：去掉扩容立即重试同一型号，不当无卡等。
                    job["disk_expand_disabled"] = True; job["attempts"] += 1
                    job["last_attempt_at"] = self._clock()
                    try: instance_id = client.deploy(self._deploy_body(cfg, model_id))
                    except Exception as exc2:  # noqa: BLE001 重试失败走下面统一分类
                        exc = exc2
                    else: exc = None
                if exc is not None:
                    kind, job["last_error"] = _kind(exc), str(exc)
                    job["last_attempt_result"] = f"{model_id}：{exc}"
                    if kind == "no_gpu": continue
                    if kind in ("auth", "balance"):
                        return self._fail("balance_low" if kind == "balance" else "error",
                                          "抢卡失败", f"部署被拒：{exc}")
                    transient, limited = True, kind == "rate_limit"; break
            price = self._model(model_id).get("price")
            job.update(instance_id=str(instance_id), gpu_model=model_id, rate_limited=False,
                       current_interval_seconds=base, next_attempt_at=None,
                       last_attempt_result=f"{model_id}：已抢到，部署中",
                       price_per_hour=float(price) + IMAGE_FEE if price is not None else None,
                       phase="deploying", deploying_since=now, consecutive_errors=0)
            self._set_urls(client, cfg); self._persist(); label = self._model(model_id).get("label") or model_id
            self._notify("grab_deploying", "抢到卡，正在开机", f"{label} 已部署，实例 {instance_id}，等 ComfyUI 就绪后会发链接。")
            return self.deploy_poll
        job["consecutive_errors"] = job.get("consecutive_errors", 0) + 1 if transient and not limited else 0
        if job["consecutive_errors"] >= MAX_CONSECUTIVE:
            return self._fail("grab_failed", "抢卡失败", f"上游连续失败 {MAX_CONSECUTIVE} 次：{job['last_error']}")
        if limited:  # 429/限流：间隔翻倍（上限 5 分钟），状态里可见；恢复后回配置频率
            cur = float(job.get("current_interval_seconds") or base)
            delay = min(INTERVAL_CAP, max(base * 2, cur * 2)) if job.get("rate_limited") else min(INTERVAL_CAP, base * 2)
            job.update(rate_limited=True, current_interval_seconds=delay)
        else: delay = base; job.update(rate_limited=False, current_interval_seconds=base)
        job["next_attempt_at"] = self._clock() + delay; self._persist(); return delay
    def _set_urls(self, client, cfg: dict) -> None:
        fn = getattr(client, "container_url", None) or _quiet(
            lambda: self._client_mod().container_url)
        if fn is None:
            self._job["last_error"] = "拿不到容器访问地址（container_url 不可用）"; return
        iid = self._job["instance_id"]; self._job["canvas_url"] = fn(iid, int(cfg.get("canvas_port") or 3200))
        self._job["comfy_url"] = fn(iid, int(cfg.get("comfy_port") or 8188))
    def _deploy_step(self, cfg: dict) -> float | None:
        job, now = self._job, self._clock()
        if now - (job.get("deploying_since") or now) > DEPLOY_TIMEOUT:
            return self._fail("error", "实例开机超时",
                              f"实例 {job['instance_id']} 超过 30 分钟未就绪，可能仍在计费，"
                              "请到仙宫云控制台确认并手动销毁。")
        try: inst = self.make_client().instance(job["instance_id"])
        except Exception as exc:  # noqa: BLE001
            if _kind(exc) == "auth": return self._fail("error", "部署对账失败", f"令牌无效：{exc}")
            job["last_error"] = str(exc); self._persist(); return self.deploy_poll
        if inst is None: return self._fail("error", "实例已不存在", "部署中实例被外部销毁，抢卡结束。")
        if not is_running_status(inst): return self.deploy_poll
        if job.get("health_since") is None: job["health_since"] = now; self._persist()
        if self._health_check(job.get("comfy_url") or ""): return self._become_running(cfg)
        if now - job["health_since"] > HEALTH_TIMEOUT:
            return self._fail("error", "ComfyUI 未就绪", f"实例 {job['instance_id']} 已开机但 "
                              "ComfyUI 10 分钟未响应，可能仍在计费，请手动确认/销毁。")
        return self.health_poll
    def _become_running(self, cfg: dict) -> float:
        job, now = self._job, self._clock(); job.update(phase="running", deployed_at=now, reminded=False)
        planned, auto_hours = _ts(cfg.get("destroy_at")), float(cfg.get("auto_destroy_hours") or 0)
        if planned and planned > now: job["destroy_at"] = planned  # 过期配置不误杀新实例
        elif auto_hours > 0: job["destroy_at"] = now + auto_hours * 3600
        self._register_channel(cfg); self._persist()
        label = self._model(job["gpu_model"]).get("label") or job["gpu_model"]
        self._notify("deployed", "仙宫云 GPU 已就绪", f"{label} 已开机，计费自 {_fmt(now)} 起。\n"
                     f"画布：{job.get('canvas_url') or '—'}\nComfyUI：{job.get('comfy_url') or '—'}\n"
                     f"定时销毁：{_fmt(job.get('destroy_at'))}")
        return self.tick
    def _register_channel(self, cfg: dict) -> None:
        job = self._job; label = self._model(job["gpu_model"]).get("label") or job["gpu_model"]
        try:
            result = self._channel_ops.register(job.get("comfy_url") or "", f"仙宫云 {label}",
                                                bool(cfg.get("auto_switch_channel", True))) or {}
            job["channel_id"] = result.get("channel_id")
            if result.get("prev_default") is not None: job["prev_default"] = result["prev_default"]
        except Exception as exc:  # noqa: BLE001 渠道失败不拖垮 GPU 流程
            job["last_error"] = f"渠道注册失败：{exc}"
            self._notify("error", "渠道注册失败", f"GPU 已就绪但渠道没登记上，可手动添加 {job.get('comfy_url')}：{exc}")
    def _unregister_channel(self) -> None:
        job = self._job
        if not job or not job.get("channel_id"): return
        try: self._channel_ops.unregister(job["channel_id"], job.get("prev_default"))
        except Exception as exc:  # noqa: BLE001
            job["last_error"] = f"渠道清理失败：{exc}"
        job["channel_id"] = None
    def _finish_gone(self, body: str) -> None:
        self._unregister_channel()  # 实例被外部销毁：清渠道、置 done、通知
        self._job.update(phase="done", ended_at=self._clock(), instance_id=None,
                         destroy_reason="外部已销毁")
        self._persist(); self._notify("destroyed", "实例已销毁", body); return None
    def _running_step(self, cfg: dict) -> float | None:
        job, now, destroy_at = self._job, self._clock(), self._job.get("destroy_at")
        if destroy_at and now >= destroy_at: return None if self._destroy("定时销毁") else self.tick
        remind = float(cfg.get("remind_before_minutes") or 0)
        if destroy_at and remind > 0 and not job.get("reminded") \
                and now >= destroy_at - remind * 60:
            job["reminded"] = True; self._persist()
            self._notify("destroy_remind", "实例即将销毁", f"仙宫云实例将于 {_fmt(destroy_at)} 自动销毁，要续时请在画布里延时。")
        try: inst = self.make_client().instance(job["instance_id"])
        except Exception as exc:  # noqa: BLE001 查不到不误判已销毁
            job["last_error"], inst = str(exc), {}
        if inst is None: return self._finish_gone("实例已被外部销毁，渠道已切回。")
        return self._idle_step(cfg, now)
    def _idle_step(self, cfg: dict, now: float) -> float | None:
        job, idle_minutes = self._job, float(cfg.get("idle_destroy_minutes") or 0)
        if idle_minutes <= 0: return self.tick
        idle = self._queue_check(job.get("comfy_url") or "")
        if idle is True:
            if job.get("idle_since") is None: job["idle_since"] = now; self._persist()
            elif now - job["idle_since"] >= idle_minutes * 60:
                return None if self._destroy("空闲自动销毁") else self.tick
        elif idle is False: job["idle_since"] = None
        return self.tick  # 查不到（None）跳过本轮，不误杀
    def _destroy(self, reason: str) -> bool:
        job, previous = self._job, self._job["phase"]; job["phase"] = "destroying"; self._persist()
        try: self.make_client().destroy(job["instance_id"])
        except Exception as exc:  # noqa: BLE001 已不存在也算销毁完成
            if _kind(exc) != "not_found":
                job.update(phase=previous, last_error=f"销毁失败：{exc}"); self._persist()
                if not job.get("destroy_fail_notified"):
                    job["destroy_fail_notified"] = True
                    self._notify("error", "销毁失败", f"实例 {job['instance_id']} 销毁失败，仍在计费：{exc}")
                return False
        self._unregister_channel()
        job.update(phase="done", ended_at=self._clock(), destroy_reason=reason,
                   destroyed_instance_id=job["instance_id"], instance_id=None)
        self._persist(); cost = self._job_view(job)["estimated_cost"]
        self._notify("destroyed", "实例已销毁", f"{reason}完成，计费已停。本次约 ¥{cost:.2f}。"); return True
    def destroy_now(self, reason: str = "手动销毁") -> dict:
        with self._lock:
            job = self._current_job()
            if not job or not job.get("instance_id"):
                if job and job.get("phase") == "done": return {"ok": True, "job": self._job_view(job)}
                raise ValueError("没有可销毁的实例")
            ok = self._destroy(reason); self._wake.set()
            if not ok: self._ensure_worker()  # 销毁失败恢复监控，别让实例无人管
            return {"ok": ok, "error": None if ok else job.get("last_error"), "job": self._job_view(job)}
    def _instance_action(self, name: str, *args) -> dict:
        job = self._current_job()
        if not job or not job.get("instance_id"): raise ValueError("没有正在运行的实例")
        getattr(self.make_client(), name)(job["instance_id"], *args); return {"ok": True, "job": self._job_view(job)}
    def shutdown(self, mode: str) -> dict: return self._instance_action("shutdown", mode)
    def boot(self) -> dict:
        result = self._instance_action("boot")
        if self._job: self._job["monitor_stopped"] = False; self._persist(); self._ensure_worker()
        return result
    def cancel(self) -> dict:
        job = self._current_job()
        if not job or job.get("phase") not in ACTIVE_PHASES: raise ValueError("没有进行中的任务可取消")
        self._cancel_requested = True; self._wake.set()
        if not self.autostart or self._thread is None or not self._thread.is_alive(): self.step()  # 无线程同步落地
        return {"ok": True, "job": self._job_view(self._job)}
    def _schedule(self, destroy_at: float | None) -> dict:
        job = self._current_job()
        if not job or job.get("phase") not in ("deploying", "running"): raise ValueError("没有运行中的实例可排期")
        job.update(destroy_at=destroy_at, reminded=False, destroy_fail_notified=False, monitor_stopped=False)
        self._persist(); self._wake.set(); self._ensure_worker(); return {"ok": True, "job": self._job_view(job)}
    def extend(self, hours: float) -> dict:
        if float(hours) <= 0: raise ValueError("延时小时数必须大于 0")
        base = max(self._clock(), (self._current_job() or {}).get("destroy_at") or 0); return self._schedule(base + float(hours) * 3600)
    def set_destroy_at(self, value) -> dict:
        ts = _ts(value)
        if not ts or ts <= self._clock(): raise ValueError("销毁时间必须在未来")
        return self._schedule(ts)
    def cancel_destroy(self) -> dict: return self._schedule(None)
    def recover(self) -> dict:
        with self._lock:
            self._job = None; job = self._current_job()
            if not job or job.get("phase") not in ACTIVE_PHASES: return {"action": "none"}
            if not self.has_token():  # 无令牌只清理不联网
                self._unregister_channel()
                job.update(phase="failed", ended_at=self._clock(),
                           last_error="令牌已移除，无法对账/销毁，请到仙宫云控制台确认实例")
                self._persist(); self._notify("error", "仙宫云任务中断", job["last_error"])
                return {"action": "no_token_cleanup"}
            if job["phase"] == "grabbing": job["monitor_stopped"] = False; self._persist(); self._ensure_worker(); return {"action": "resume_grab"}
            try: inst = self.make_client().instance(job["instance_id"])
            except Exception as exc:  # noqa: BLE001 联网失败先恢复监控，tick 里再对账
                job["last_error"], inst = f"启动对账失败：{exc}", {}
            if inst is None: self._finish_gone("启动对账发现实例已不存在，渠道已切回。"); return {"action": "already_gone"}
            if job.get("destroy_at") and self._clock() >= job["destroy_at"]:
                ok = self._destroy("定时销毁（启动补执行）"); return {"action": "destroy_overdue" if ok else "destroy_failed"}
            if job["phase"] == "running" and not self._channel_ops.exists(job.get("channel_id")):
                self._register_channel(self._cfg()); self._persist()
            if job.get("monitor_stopped"): return {"action": "monitor_stopped"}
            self._ensure_worker(); return {"action": "resume_monitor"}
def _probe(comfy_url: str, path: str):  # 同步 httpx 探活（R7：只在线程里）；失败回 None
    if not comfy_url: return None
    try:
        import httpx; resp = httpx.get(comfy_url.rstrip("/") + path, timeout=5)
        return resp if resp.status_code == 200 else None
    except Exception: return None  # noqa: BLE001
def _default_queue(comfy_url: str) -> bool | None:
    resp = _probe(comfy_url, "/queue")
    if resp is None: return None  # 查不到绝不误杀
    data = _quiet(resp.json, {}) or {}; return not (data.get("queue_running") or data.get("queue_pending"))
manager = XgyManager()
