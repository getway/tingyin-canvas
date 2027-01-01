# -*- coding: utf-8 -*-
"""仙宫云 GPU 状态机/路由测试（AGENTS 13.10）：全假对象，不碰真实令牌与计费。

假 client 脚本化（no_gpu 两次后成功 / auth 失败 / 余额不足）、假 notify 记录
事件、假 clock/sleep（sleep 记录时长并推进时钟）、假 channel_ops 记录注册/切回。
manager 以 autostart=False + pump() 同步驱动，线程路径不在这里测。

运行：python -m unittest tests.test_xiangongyun_manager -v
"""
from __future__ import annotations

import copy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import xgy_manager  # noqa: E402
from app.xgy_manager import ConflictError, DefaultChannelOps, XgyManager  # noqa: E402

GPU_MODELS = [{"id": "RTX 4090", "label": "RTX 4090 24G", "price": 1.5},
              {"id": "RTX 4090 D", "label": "RTX 4090 D 24G", "price": 2.0}]
START = 1_700_000_000.0


class FakeXgyError(Exception):
    def __init__(self, kind, message=""):
        self.kind = kind
        super().__init__(message or kind)


def no_gpu():
    return FakeXgyError("no_gpu", "可用GPU不足")


class FakeStore:
    """内存版 xgy_store：load/save 深拷贝，save 部分合并（与真实现同口径）。"""

    def __init__(self, **overrides):
        self.data = {"image_id": "img-1", "image_type": "private",
                     "gpu_priority": ["RTX 4090"], "gpu_count": 1,
                     "data_center_id": 1, "storage": True,
                     "storage_mount_path": "/root/cloud",
                     "system_disk_expand": True, "system_disk_expand_size": 1024,
                     "canvas_port": 3200, "comfy_port": 8188,
                     "auto_switch_channel": True, "max_wait_hours": 0,
                     "budget_cny": 0, "balance_warn_cny": 0,
                     "auto_destroy_hours": 2, "destroy_at": 0,
                     "idle_destroy_minutes": 0, "remind_before_minutes": 10,
                     "notify": {}, "job": None}
        self.data.update(overrides)
        self.secrets = {}

    def load(self):
        return copy.deepcopy(self.data)

    def save(self, data):
        self.data.update(copy.deepcopy(data))
        return self.load()

    def update_config(self, patch):
        if "bogus" in patch:
            raise ValueError("未知配置项：bogus")
        self.data.update(copy.deepcopy(patch))
        return self.load()

    def set_secret(self, name, value):
        if name not in ("token", "smtp_pass"):
            raise ValueError(f"未知密钥：{name}")
        if value:
            self.secrets[name] = value
        else:
            self.secrets.pop(name, None)
        return bool(value)

    def has_token(self):
        return bool(self.secrets.get("token"))

    def token(self):
        return self.secrets.get("token", "")

    def public(self):
        view = {k: copy.deepcopy(v) for k, v in self.data.items() if k != "job"}
        return {"config": view, "has_token": self.has_token(),
                "gpu_models": copy.deepcopy(GPU_MODELS),
                "job": copy.deepcopy(self.data.get("job"))}


class FakeClient:
    def __init__(self, deploy_script=None, balance=100.0, inst="default", image_price=None):
        self.deploy_script = list(deploy_script or ["inst-1"])
        self.balance_value = balance
        self.image_price = image_price
        self.inst = {"id": "inst-1", "status": "running"} if inst == "default" else inst
        self.deploy_bodies, self.destroyed, self.actions = [], [], []

    def balance(self):
        if isinstance(self.balance_value, Exception):
            raise self.balance_value
        return self.balance_value

    def whoami(self):
        return {"name": "tester"}

    def deploy(self, body):
        self.deploy_bodies.append(body)
        result = self.deploy_script.pop(0) if self.deploy_script else "inst-1"
        if isinstance(result, Exception):
            raise result
        return result

    def instance(self, instance_id):
        return copy.deepcopy(self.inst)

    def instances(self):
        return [copy.deepcopy(self.inst)] if self.inst else []

    def images(self):
        return [{"id": "img-1", "name": "听音画布"}]

    image_type = "private"
    image_price = None
    missing_images = ()

    def image(self, image_id):
        if image_id in self.missing_images:
            return None
        row = {"id": image_id, "name": "听音画布", "image_type": self.image_type}
        if self.image_price is not None:
            row["price"] = self.image_price
        return row

    def destroy(self, instance_id):
        self.destroyed.append(instance_id)
        self.inst = None

    def shutdown(self, instance_id, mode):
        self.actions.append(("shutdown", instance_id, mode))

    def boot(self, instance_id):
        self.actions.append(("boot", instance_id))

    @staticmethod
    def container_url(instance_id, port):
        return f"https://{instance_id}-{port}.example.test"


class FakeNotify:
    def __init__(self):
        self.events = []

    def dispatch(self, event, title, body, config=None):
        self.events.append((event, title, body))
        return [{"channel": "fake", "ok": True, "detail": ""}]

    def test_channel(self, channel, config=None):
        return {"ok": True, "channel": channel}

    def names(self):
        return [e[0] for e in self.events]


class FakeChannelOps:
    def __init__(self, prev_default="ch-local", alive=True):
        self.prev_default, self.alive = prev_default, alive
        self.registered, self.unregistered = [], []

    def register(self, comfy_url, label, auto_switch=True):
        self.registered.append((comfy_url, label, auto_switch))
        return {"channel_id": "ch-xgy", "prev_default": self.prev_default}

    def unregister(self, cid, prev_default):
        self.unregistered.append((cid, prev_default))

    def exists(self, cid):
        return self.alive and cid == "ch-xgy"


class FakeClock:
    def __init__(self):
        self.now = START
        self.sleeps = []

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def make_manager(client=None, store=None, notify=None, ops=None, clock=None,
                 health=True, queue=None, **kw):
    store = store or FakeStore()
    store.secrets.setdefault("token", "fake-token")
    client = client or FakeClient()
    clock = clock or FakeClock()
    manager = XgyManager(
        store=store, client_factory=lambda token: client,
        client_module=SimpleNamespace(GPU_MODELS=GPU_MODELS,
                                      XgyError=FakeXgyError,
                                      container_url=FakeClient.container_url),
        notify=notify or FakeNotify(), clock=clock.time, sleep=clock.sleep,
        channel_ops=ops or FakeChannelOps(),
        health_check=lambda url: health,
        queue_check=queue or (lambda url: None),
        random_fn=lambda: 0.5, autostart=False, **kw)
    return manager, client, store, clock


def drive_to_running(manager, max_steps=50):
    for _ in range(max_steps):
        if manager.status()["job"]["phase"] == "running":
            return
        delay = manager.step()
        assert delay is not None, "未到 running 就终局"
        manager._sleep(delay)
    raise AssertionError("未进入 running")


class ImageVerifyTests(unittest.TestCase):
    def test_grab_auto_corrects_image_type(self):
        client = FakeClient()
        client.image_type = "community"
        manager, _, store, _ = make_manager(client, store=FakeStore(image_type="public"))
        job = manager.start_grab()
        self.assertEqual(job["phase"], "grabbing")
        self.assertEqual(store.data["image_type"], "community")

    def test_grab_blocks_missing_image(self):
        client = FakeClient()
        client.missing_images = ("img-1",)
        manager, _, _, _ = make_manager(client, store=FakeStore())
        with self.assertRaises(ValueError) as ctx:
            manager.start_grab()
        self.assertIn("找不到这个镜像", str(ctx.exception))


class GrabFlowTests(unittest.TestCase):
    def test_full_flow_events_channel_and_auto_destroy(self):
        notify, ops = FakeNotify(), FakeChannelOps()
        client = FakeClient(deploy_script=[no_gpu(), no_gpu(), "inst-1"])
        manager, client, store, clock = make_manager(client, notify=notify, ops=ops)
        job = manager.start_grab()
        self.assertEqual(job["phase"], "grabbing")
        manager.pump()
        job = manager.status()["job"]
        self.assertEqual(job["phase"], "done")
        self.assertEqual(job["attempts"], 3)
        self.assertEqual(notify.names()[:3],
                         ["grab_started", "grab_deploying", "deployed"])
        self.assertEqual(notify.names().count("destroy_remind"), 1)
        self.assertEqual(notify.names()[-1], "destroyed")
        # 通道注册 + 切默认（prev 记录），销毁后切回
        self.assertEqual(len(ops.registered), 1)
        self.assertIn("8188", ops.registered[0][0])
        self.assertTrue(ops.registered[0][2])
        self.assertEqual(ops.unregistered, [("ch-xgy", "ch-local")])
        self.assertEqual(client.destroyed, ["inst-1"])
        # destroy_at = deployed_at + auto_destroy_hours(2h)；间隔按配置 20s 恒定
        self.assertEqual(job["destroy_at"] - job["deployed_at"], 2 * 3600)
        self.assertEqual(clock.sleeps[:2], [20.0, 20.0])
        self.assertEqual(job["canvas_url"], "https://inst-1-3200.example.test")
        self.assertAlmostEqual(job["price_per_hour"], 1.7)  # 1.5 + 0.2 镜像费
        self.assertGreater(job["estimated_cost"], 3.0)
        # job 已落盘
        self.assertEqual(store.load()["job"]["phase"], "done")
        self.assertEqual(len(store.load()["job"]["notify_log"]),
                         len(notify.events))

    def test_disk_expand_rejected_retries_same_model_without_expand(self):
        # 实机：有卡但带扩容参数被「扩容系统盘大小超过最大值」挡掉，
        # 应去掉扩容立即重试同一型号，不当无卡等一个间隔。
        client = FakeClient(deploy_script=[
            FakeXgyError("disk_expand", "扩容系统盘大小超过最大值"), "inst-1"])
        manager, client, store, clock = make_manager(client)
        manager.start_grab()
        manager.pump()
        job = manager.status()["job"]
        self.assertEqual(job["phase"], "done")
        self.assertTrue(job["disk_expand_disabled"])
        self.assertEqual(len(client.deploy_bodies), 2)
        self.assertTrue(client.deploy_bodies[0]["system_disk_expand"])
        self.assertNotIn("system_disk_expand", client.deploy_bodies[1])
        self.assertNotIn("system_disk_expand_size", client.deploy_bodies[1])
        self.assertEqual(client.deploy_bodies[0]["gpu_model"],
                         client.deploy_bodies[1]["gpu_model"])
        self.assertNotIn(20.0, clock.sleeps[:1])  # 没等抢卡间隔

    def test_grab_interval_config_and_clamp(self):
        # 配置 30s：每轮间隔恒定 30；状态带最近尝试/下次倒计时
        client = FakeClient(deploy_script=[no_gpu()] * 10)
        manager, _, _, clock = make_manager(
            client, store=FakeStore(grab_interval_seconds=30))
        manager.start_grab()
        delays = [manager.step() for _ in range(3)]
        self.assertEqual(delays, [30.0, 30.0, 30.0])
        job = manager.status()["job"]
        self.assertEqual(job["attempts"], 3)
        self.assertEqual(job["grab_interval_seconds"], 30.0)
        self.assertFalse(job["rate_limited"])
        self.assertIsNotNone(job["last_attempt_at"])
        self.assertIn("可用GPU不足", job["last_attempt_result"])
        self.assertEqual(job["next_attempt_in_seconds"], 30)
        manager.cancel()
        self.assertEqual(manager.status()["job"]["phase"], "cancelled")
        # 配置 1s 被钳到下限 5s，防打爆 API
        client2 = FakeClient(deploy_script=[no_gpu()] * 3)
        manager2, *_ = make_manager(
            client2, store=FakeStore(grab_interval_seconds=1))
        manager2.start_grab()
        self.assertEqual(manager2.step(), 5.0)

    def test_rate_limit_backoff_and_recovery(self):
        limited = lambda: FakeXgyError("rate_limit", "接口限流")
        client = FakeClient(deploy_script=[limited(), limited(), limited(),
                                           limited(), limited(), no_gpu(),
                                           "inst-1"])
        manager, _, _, clock = make_manager(
            client, store=FakeStore(grab_interval_seconds=10))
        manager.start_grab()
        delays = [manager.step() for _ in range(5)]
        # 限流翻倍：20→40→80→160→300 封顶，状态可见
        self.assertEqual(delays, [20.0, 40.0, 80.0, 160.0, 300.0])
        job = manager.status()["job"]
        self.assertTrue(job["rate_limited"])
        self.assertEqual(job["current_interval_seconds"], 300.0)
        self.assertEqual(job["next_attempt_in_seconds"], 300)
        # 恢复（no_gpu 是正常响应）：回到配置频率 10s
        self.assertEqual(manager.step(), 10.0)
        job = manager.status()["job"]
        self.assertFalse(job["rate_limited"])
        self.assertEqual(job["current_interval_seconds"], 10.0)

    def test_auth_failure_stops_immediately(self):
        notify = FakeNotify()
        client = FakeClient(deploy_script=[FakeXgyError("auth", "令牌无效")])
        manager, *_ = make_manager(client, notify=notify)
        manager.start_grab()
        manager.pump()
        job = manager.status()["job"]
        self.assertEqual(job["phase"], "failed")
        self.assertEqual(job["attempts"], 1)
        self.assertIn("error", notify.names())

    def test_balance_insufficient_fails_before_deploy(self):
        notify = FakeNotify()
        client = FakeClient(balance=1.0)  # < 1.5+0.2
        manager, client, *_ = make_manager(client, notify=notify)
        job = manager.start_grab()
        self.assertEqual(job["phase"], "failed")
        self.assertEqual(client.deploy_bodies, [])
        self.assertEqual(notify.names(), ["balance_low"])

    def test_balance_warn_notifies_but_continues(self):
        notify = FakeNotify()
        store = FakeStore(balance_warn_cny=10, auto_destroy_hours=0)
        client = FakeClient(balance=5.0)
        manager, *_ = make_manager(client, store=store, notify=notify)
        manager.start_grab()
        drive_to_running(manager)
        self.assertEqual(notify.names()[:2], ["balance_low", "grab_started"])
        manager.destroy_now()

    def test_balance_privacy_masks_notify_and_error_by_default(self):
        # 保密默认开（FakeStore 无此键也按开）：低余额通知与 last_error 不带金额
        notify = FakeNotify()
        manager, *_ = make_manager(FakeClient(balance=1.0), notify=notify)
        self.assertTrue(manager.status()["balance_privacy"])
        job = manager.start_grab()
        body = notify.events[0][2]
        self.assertIn("¥ ••••", body)
        self.assertNotIn("1.00", body)
        self.assertNotIn("1.00", job["last_error"])

    def test_balance_privacy_off_shows_amounts(self):
        notify = FakeNotify()
        store = FakeStore(balance_privacy=False)
        manager, *_ = make_manager(FakeClient(balance=1.0), store=store,
                                   notify=notify)
        self.assertFalse(manager.status()["balance_privacy"])
        manager.start_grab()
        self.assertIn("¥1.00", notify.events[0][2])

    def test_grab_timeout(self):
        notify = FakeNotify()
        client = FakeClient(deploy_script=[no_gpu()] * 20)
        manager, *_ = make_manager(client, notify=notify)
        manager.start_grab({"max_wait_hours": 0.01})  # 36 秒
        manager.pump()
        self.assertEqual(manager.status()["job"]["phase"], "failed")
        self.assertIn("grab_failed", notify.names())

    def test_cancel_running_stops_monitor_not_destroy(self):
        manager, client, *_ = make_manager()
        manager.start_grab()
        drive_to_running(manager)
        manager.cancel()
        job = manager.status()["job"]
        self.assertEqual(job["phase"], "running")
        self.assertTrue(job["monitor_stopped"])
        self.assertEqual(client.destroyed, [])
        result = manager.destroy_now()
        self.assertTrue(result["ok"])
        self.assertEqual(client.destroyed, ["inst-1"])

    def test_conflict_and_no_token(self):
        manager, *_ = make_manager()
        manager.start_grab()
        with self.assertRaises(ConflictError):
            manager.start_grab()
        store = FakeStore()  # 无令牌
        manager2, *_ = make_manager(store=store)
        store.secrets.clear()
        with self.assertRaises(ValueError):
            manager2.start_grab()

    def test_schedule_extend_and_cancel(self):
        manager, *_ = make_manager()
        manager.start_grab()
        drive_to_running(manager)
        before = manager.status()["job"]["destroy_at"]
        manager.extend(1)
        self.assertEqual(manager.status()["job"]["destroy_at"], before + 3600)
        with self.assertRaises(ValueError):
            manager.set_destroy_at(START)  # 过去时间
        manager.cancel_destroy()
        self.assertIsNone(manager.status()["job"]["destroy_at"])
        manager.destroy_now()

    def test_idle_destroy(self):
        store = FakeStore(idle_destroy_minutes=1, auto_destroy_hours=0)
        manager, client, *_ = make_manager(store=store, queue=lambda url: True)
        manager.start_grab()
        manager.pump()  # running 后空闲满 1 分钟自动销毁
        self.assertEqual(manager.status()["job"]["phase"], "done")
        self.assertEqual(client.destroyed, ["inst-1"])

    def test_console_destroyed_status_finishes_job_and_unregisters_channel(self):
        # 控制台手动销毁后 /open/instance/<id> 仍回 dict(status='destroyed') 而非 404，
        # 监控与启动对账必须识破并清掉渠道，不能一直挂着「运行中 + 503 渠道」。
        store, ops = FakeStore(), FakeChannelOps()
        seed_running_job(store, None)
        client = FakeClient(inst={"id": "inst-1", "status": "destroyed"})
        manager, *_ = make_manager(client, store=store, ops=ops)
        res = manager.recover()
        self.assertEqual(res["action"], "already_gone")
        job = manager.status()["job"]
        self.assertEqual(job["phase"], "done")
        self.assertIsNone(job["instance_id"])
        self.assertEqual(ops.unregistered, [("ch-xgy", "ch-local")])

        # 运行中步进遇到 status='destroyed' 同样立即收尾并删渠道
        store2, ops2 = FakeStore(), FakeChannelOps()
        seed_running_job(store2, None)
        client2 = FakeClient(inst={"id": "inst-1", "status": "destroyed"})
        manager2, *_ = make_manager(client2, store=store2, ops=ops2)
        self.assertIsNone(manager2.step())
        self.assertEqual(manager2.status()["job"]["phase"], "done")
        self.assertEqual(ops2.unregistered, [("ch-xgy", "ch-local")])


class PowerSyncTests(unittest.TestCase):
    """实例在控制台/本页关机、备份、再开机时，job 状态与计费要跟着平台走。"""

    def test_shutdown_from_console_freezes_run_and_cost(self):
        client = FakeClient()
        manager, client, store, clock = make_manager(
            client, store=FakeStore(auto_destroy_hours=0))
        manager.start_grab()
        drive_to_running(manager)
        clock.now += 600
        client.inst = {"id": "inst-1", "status": "shutdown", "retain_price": 0.00792}
        self.assertEqual(manager.step(), 10.0)
        job = manager.status()["job"]
        self.assertEqual(job["phase"], "running")
        self.assertEqual(job["instance_status"], "shutdown")
        self.assertAlmostEqual(job["retain_price"], 0.00792)
        self.assertIsNotNone(job["stopped_at"])
        run_at_stop, cost_at_stop = job["run_seconds"], job["estimated_cost"]
        self.assertGreaterEqual(run_at_stop, 600)
        self.assertAlmostEqual(cost_at_stop, round(1.7 * run_at_stop / 3600, 2), places=2)
        # 关机期间继续步进：已运行时长与预估费用冻结
        clock.now += 1800
        manager.step()
        job2 = manager.status()["job"]
        self.assertEqual(job2["run_seconds"], run_at_stop)
        self.assertEqual(job2["estimated_cost"], cost_at_stop)
        # 再开机：从开机时刻续算，停机的 1800 秒不计费
        client.inst = {"id": "inst-1", "status": "running", "retain_price": 0.00792}
        manager.step()
        self.assertIsNone(manager.status()["job"]["stopped_at"])
        clock.now += 300
        manager.step()
        job4 = manager.status()["job"]
        self.assertAlmostEqual(job4["run_seconds"], run_at_stop + 300, delta=2)
        manager.destroy_now()

    def test_shutdown_action_syncs_status_immediately(self):
        client = FakeClient()

        def fake_shutdown(iid, mode):
            client.actions.append(("shutdown", iid, mode))
            client.inst = {"id": iid, "status": "shutdown_backing_up"}

        client.shutdown = fake_shutdown
        manager, _, _, _ = make_manager(
            client, store=FakeStore(auto_destroy_hours=0))
        manager.start_grab()
        drive_to_running(manager)
        manager.shutdown("release_gpu")
        job = manager.status()["job"]
        self.assertEqual(job["instance_status"], "shutdown_backing_up")
        self.assertTrue(job["stopped_at"])
        self.assertLess(job["run_seconds"], 60)  # 冻结在关机时刻，不再随当前时间增长

    def test_old_job_without_run_fields_keeps_cost(self):
        store = FakeStore()
        seed_running_job(store, None)
        manager, _, _, clock = make_manager(FakeClient(), store=store)
        manager._job = store.data["job"]
        clock.now = START + 3600
        job = manager.status()["job"]
        self.assertEqual(job["run_seconds"], 3600)
        self.assertAlmostEqual(job["estimated_cost"], 1.7)

    def test_power_of_status_words(self):
        from app.xgy_ops import power_of
        self.assertEqual(power_of({"status": "running"}), "running")
        self.assertEqual(power_of({"status": "shutdown_backing_up"}), "stopped")
        self.assertEqual(power_of({"status": "shutdown"}), "stopped")
        self.assertEqual(power_of({"status": "booting"}), "booting")
        self.assertEqual(power_of({"status": "destroyed"}), "")
        self.assertEqual(power_of({}), "")


class PriceAlignmentTests(unittest.TestCase):
    """计费字段跟平台对齐：镜像费取镜像真实价，跑起来后整份单价以实例返回为准。"""

    def test_image_fee_comes_from_platform_image(self):
        client = FakeClient(image_price=0.1)
        manager, _, _, _ = make_manager(client)
        manager.start_grab()
        manager.step()
        job = manager.status()["job"]
        self.assertAlmostEqual(job["image_price"], 0.1)
        self.assertAlmostEqual(job["price_per_hour"], 1.6)  # 1.5 + v3 镜像费 0.1

    def test_balance_threshold_uses_real_image_fee(self):
        # 余额 1.65 够 1.5+0.1 但不够 1.5+0.2：按平台镜像费不应误判余额不足
        client = FakeClient(image_price=0.1, balance=1.65)
        manager, _, _, _ = make_manager(client)
        job = manager.start_grab()
        self.assertEqual(job["phase"], "grabbing")

    def test_running_syncs_platform_price_fields(self):
        inst = {"id": "inst-1", "status": "running", "price_per_hour": 2.09,
                "base_price": 1.99, "image_price": 0.1, "retain_price": 0.00792,
                "storage_mount_path": "/root/cloud"}
        client = FakeClient(inst=inst)
        manager, _, _, _ = make_manager(client)
        manager.start_grab()
        drive_to_running(manager)
        manager.step()  # 运行监控对一次账
        job = manager.status()["job"]
        self.assertAlmostEqual(job["price_per_hour"], 2.09)
        self.assertAlmostEqual(job["base_price"], 1.99)
        self.assertAlmostEqual(job["image_price"], 0.1)
        self.assertAlmostEqual(job["retain_price"], 0.00792)
        self.assertEqual(job["storage_mount_path"], "/root/cloud")


class StorageMountTests(unittest.TestCase):
    """云储存挂载：deploy 必须成对传 storage + storage_mount_path（平台 required），
    实例返回的 storage_mount_path 同步进 job，没挂上要能看出来。"""

    def test_deploy_body_pairs_storage_with_mount_path(self):
        client = FakeClient()
        manager, _, _, _ = make_manager(client)
        manager.start_grab()
        manager.step()
        body = client.deploy_bodies[0]
        self.assertTrue(body["storage"])
        self.assertEqual(body["storage_mount_path"], "/root/cloud")

    def test_deploy_body_custom_mount_path(self):
        client = FakeClient()
        manager, _, _, _ = make_manager(
            client, store=FakeStore(storage_mount_path="/mnt/cloud"))
        manager.start_grab()
        manager.step()
        self.assertEqual(client.deploy_bodies[0]["storage_mount_path"], "/mnt/cloud")

    def test_deploy_body_storage_off_by_explicit_flag(self):
        # 平台两字段都是 required：不开时显式传 storage=False，挂载目录仍带默认值。
        client = FakeClient()
        manager, _, _, _ = make_manager(client, store=FakeStore(storage=False))
        manager.start_grab()
        manager.step()
        body = client.deploy_bodies[0]
        self.assertIs(body["storage"], False)
        self.assertEqual(body["storage_mount_path"], "/root/cloud")

    def test_unmounted_instance_shows_empty_mount_path(self):
        # 实测 2026-12-27：实例 storage_mount_path 为空 = 云储存没挂上
        inst = {"id": "inst-1", "status": "running", "storage_mount_path": ""}
        manager, _, _, _ = make_manager(FakeClient(inst=inst))
        manager.start_grab()
        drive_to_running(manager)
        manager.step()
        self.assertEqual(manager.status()["job"]["storage_mount_path"], "")


def seed_running_job(store, clock, **over):
    job = {"id": "job1", "phase": "running", "gpu_priority": ["RTX 4090"],
           "attempts": 1, "started_at": START, "deadline": None,
           "instance_id": "inst-1", "gpu_model": "RTX 4090",
           "price_per_hour": 1.7, "deployed_at": START,
           "destroy_at": START + 7200, "reminded": False,
           "channel_id": "ch-xgy", "prev_default": "ch-local",
           "canvas_url": "https://inst-1-3200.example.test",
           "comfy_url": "https://inst-1-8188.example.test",
           "last_error": None, "balance_at_start": 100.0, "notify_log": [],
           "overrides": {}, "monitor_stopped": False}
    job.update(over)
    store.data["job"] = job
    return job


class RecoverTests(unittest.TestCase):
    def test_recover_instance_gone_cleans_channel(self):
        store, ops, notify = FakeStore(), FakeChannelOps(), FakeNotify()
        seed_running_job(store, None)
        client = FakeClient(inst=None)
        manager, *_ = make_manager(client, store=store, ops=ops, notify=notify)
        self.assertEqual(manager.recover()["action"], "already_gone")
        self.assertEqual(manager.status()["job"]["phase"], "done")
        self.assertEqual(ops.unregistered, [("ch-xgy", "ch-local")])

    def test_recover_overdue_destroys_immediately(self):
        store = FakeStore()
        seed_running_job(store, None, destroy_at=START - 60)
        manager, client, *_ = make_manager(store=store)
        self.assertEqual(manager.recover()["action"], "destroy_overdue")
        self.assertEqual(client.destroyed, ["inst-1"])
        self.assertEqual(manager.status()["job"]["phase"], "done")

    def test_recover_resume_monitor_and_reregister_channel(self):
        store, ops = FakeStore(), FakeChannelOps(alive=False)
        seed_running_job(store, None)
        manager, *_ = make_manager(store=store, ops=ops)
        self.assertEqual(manager.recover()["action"], "resume_monitor")
        self.assertEqual(len(ops.registered), 1)  # 渠道没了就重注册
        # 渠道还在时不重复注册
        store2, ops2 = FakeStore(), FakeChannelOps(alive=True)
        seed_running_job(store2, None)
        manager2, *_ = make_manager(store=store2, ops=ops2)
        self.assertEqual(manager2.recover()["action"], "resume_monitor")
        self.assertEqual(ops2.registered, [])

    def test_recover_grabbing_resumes(self):
        store = FakeStore()
        seed_running_job(store, None, phase="grabbing", instance_id=None,
                         channel_id=None, deployed_at=None, destroy_at=None)
        manager, *_ = make_manager(store=store)
        self.assertEqual(manager.recover()["action"], "resume_grab")
        drive_to_running(manager)
        manager.destroy_now()


class FakeChannels:
    """channels 模块的最小假实现：listing/create/update/set_default/delete。"""

    def __init__(self):
        self.rows = [{"id": "ch-local", "name": "本机", "nodes": []}]
        self.default = "ch-local"
        self.calls = []

    def listing(self):
        return {"channels": copy.deepcopy(self.rows), "default": self.default}

    def create(self, payload):
        self.calls.append(("create", payload))
        self.rows.append({"id": "ch-new", "name": payload["name"],
                          "nodes": [n["url"] for n in payload["new_nodes"]]})
        return {"ok": True, "channel": "ch-new", "default": self.default}

    def update(self, cid, payload):
        self.calls.append(("update", cid, payload))
        row = next(r for r in self.rows if r["id"] == cid)
        row["nodes"] = [n["url"] for n in payload.get("new_nodes") or []]
        return {"ok": True, "channel": cid}

    def set_default(self, cid):
        self.calls.append(("set_default", cid))
        self.default = cid
        return {"ok": True, "default": cid}

    def clear_default(self):
        self.calls.append(("clear_default",))
        self.default = "ch-local"
        return {"ok": True}

    def delete(self, cid):
        self.calls.append(("delete", cid))
        self.rows = [r for r in self.rows if r["id"] != cid]
        if self.default == cid:
            self.default = "ch-local"
        return {"ok": True}


class ChannelOpsTests(unittest.TestCase):
    def test_register_switch_and_unregister_restore(self):
        fake = FakeChannels()
        ops = DefaultChannelOps(fake)
        result = ops.register("https://x-8188.example.test", "仙宫云 4090", True)
        self.assertEqual(result, {"channel_id": "ch-new", "prev_default": "ch-local"})
        self.assertEqual(fake.default, "ch-new")
        # 同名渠道复用 update，不再 create
        result2 = ops.register("https://y-8188.example.test", "仙宫云 4090", True)
        self.assertEqual(result2["channel_id"], "ch-new")
        self.assertEqual(result2["prev_default"], "ch-local")
        self.assertEqual([c[0] for c in fake.calls].count("create"), 1)
        ops.unregister("ch-new", "ch-local")
        self.assertEqual(fake.default, "ch-local")
        self.assertFalse(ops.exists("ch-new"))


class NotifyLogTests(unittest.TestCase):
    def test_notify_test_records_without_job(self):
        # 没抢过卡（无 job）发测试，记录也要落盘并出现在 status（QA 2026-12-18）
        manager, _, store, _ = make_manager()
        self.assertIsNone(manager.status()["job"])
        result = manager.notify_test("feishu")
        self.assertTrue(result["ok"])
        log = manager.status()["notify_log"]
        self.assertEqual(len(log), 1)
        self.assertEqual(log[0]["event"], "test")
        self.assertEqual(log[0]["results"][0]["channel"], "feishu")
        self.assertEqual(store.load()["notify_log"], log)  # 真落盘，不只是内存

    def test_notify_test_failure_records_too(self):
        class BoomNotify(FakeNotify):
            def test_channel(self, channel, config=None):
                return {"channel": channel, "ok": False, "detail": "还没启用"}
        manager, _, store, _ = make_manager(notify=BoomNotify())
        result = manager.notify_test("qq")
        self.assertFalse(result["ok"])
        log = manager.status()["notify_log"]
        self.assertEqual(len(log), 1)
        self.assertFalse(log[0]["results"][0]["ok"])


class RouteTests(unittest.TestCase):
    def setUp(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from app import routes_xiangongyun
        self.store = FakeStore()
        self.manager, self.client, _, _ = make_manager(store=self.store)
        self.store.secrets.clear()  # 先测未配置令牌
        self._saved = xgy_manager.manager
        xgy_manager.manager = self.manager
        app = FastAPI()
        app.include_router(routes_xiangongyun.router)
        self.http = TestClient(app, raise_server_exceptions=False)

    def tearDown(self):
        xgy_manager.manager = self._saved

    def test_no_token_error_shape(self):
        resp = self.http.get("/api/xiangongyun/balance")
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json(), {"detail": "还没配置仙宫云访问令牌"})
        resp = self.http.post("/api/xiangongyun/grab", json={})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("令牌", resp.json()["detail"])

    def test_config_secret_and_status(self):
        resp = self.http.put("/api/xiangongyun/config",
                             json={"auto_destroy_hours": 3})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["config"]["auto_destroy_hours"], 3)
        resp = self.http.put("/api/xiangongyun/config", json={"bogus": 1})
        self.assertEqual(resp.status_code, 400)
        resp = self.http.post("/api/xiangongyun/secret",
                              json={"name": "token", "value": "fake"})
        self.assertEqual(resp.json(), {"ok": True, "has_token": True})
        resp = self.http.get("/api/xiangongyun/balance")
        self.assertEqual(resp.json()["balance"], 100.0)
        self.assertEqual(resp.json()["whoami"], {"name": "tester"})
        resp = self.http.get("/api/xiangongyun/status")
        self.assertTrue(resp.json()["configured"])
        self.assertEqual(resp.json()["balance"], 100.0)  # 缓存值

    def test_image_probe_accepts_link_and_reports_type(self):
        uid = "a346eae7-787a-48a7-be70-5d4fcf8244ae"
        self.store.secrets["token"] = "fake"
        resp = self.http.get("/api/xiangongyun/image",
                             params={"id": f"https://www.xiangongyun.com/image/detail/{uid}?r=X"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["image"]["image_type"], "private")
        self.assertEqual(self.http.get("/api/xiangongyun/image",
                                       params={"id": "听音画布"}).status_code, 400)
        self.client.missing_images = (uid,)
        self.assertEqual(self.http.get("/api/xiangongyun/image",
                                       params={"id": uid}).status_code, 404)

    def test_grab_conflict_destroy_confirm_and_schedule(self):
        self.store.secrets["token"] = "fake"
        resp = self.http.post("/api/xiangongyun/grab", json={})
        self.assertEqual(resp.status_code, 200)
        resp = self.http.post("/api/xiangongyun/grab", json={})
        self.assertEqual(resp.status_code, 409)
        resp = self.http.post("/api/xiangongyun/destroy", json={})
        self.assertEqual(resp.status_code, 400)  # 无 confirm
        resp = self.http.post("/api/xiangongyun/schedule", json={})
        self.assertEqual(resp.status_code, 400)
        resp = self.http.post("/api/xiangongyun/notify/test",
                              json={"channel": "feishu"})
        self.assertEqual(resp.json(), {"ok": True, "channel": "feishu"})
        resp = self.http.post("/api/xiangongyun/grab/cancel")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.manager.status()["job"]["phase"], "cancelled")


if __name__ == "__main__":
    unittest.main()
