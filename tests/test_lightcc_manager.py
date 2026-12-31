# -*- coding: utf-8 -*-
"""LightCC GPU 状态机/路由测试（AGENTS 13.11）：全假对象，不碰真实密钥与计费。

假 client 脚本化（no_gpu 后成功 / auth / 余额不足）、假 notify 记录事件、
假 clock/sleep、假 channel_ops 记录注册与切回。manager 用 autostart=False +
pump() 同步驱动，线程路径不在这里测。

运行：python -m unittest tests.test_lightcc_manager -v
"""
from __future__ import annotations

import copy
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import lcc_manager  # noqa: E402
from app.lcc_manager import ConflictError, LccManager  # noqa: E402

START = 1_700_000_000.0


class FakeLccError(Exception):
    def __init__(self, kind, message=""):
        self.kind = kind
        super().__init__(message or kind)


class FakeStore:
    def __init__(self, **overrides):
        self.data = {
            "image_id": 6, "image_name": "official/xingshuai-comfyui:v6",
            "gpu_priority": ["4090", "3090"], "gpu_count": 1,
            "billing_method": "0", "cycle": "0", "video_memory": "24G",
            "comfy_url_override": "", "canvas_url_override": "",
            "comfy_port": 8188, "canvas_port": 3200,
            "auto_switch_channel": True, "max_wait_hours": 0,
            "grab_interval_seconds": 20, "budget_cny": 0, "balance_warn_cny": 0,
            "balance_privacy": True, "auto_destroy_hours": 0, "destroy_at": 0,
            "idle_destroy_minutes": 0, "remind_before_minutes": 10,
            "upstream_timed_stop": True, "notify": {}, "job": None,
        }
        self.data.update(overrides)
        self.secrets = {}

    def load(self):
        return copy.deepcopy(self.data)

    def save(self, data):
        self.data.update(copy.deepcopy(data))
        return self.load()

    def update_config(self, patch):
        self.data.update(copy.deepcopy(patch))
        return self.load()

    def set_secret(self, name, value):
        if name == "api_key":
            if value:
                self.secrets[name] = value
            else:
                self.secrets.pop(name, None)
            return bool(value)
        raise ValueError("未知密钥：" + name)

    def api_key(self):
        return self.secrets.get("api_key", "")

    def has_api_key(self):
        return bool(self.api_key())


class FakeClient:
    def __init__(self, key="", fail_times=1, balance_value=30.0, fail_kind="no_gpu"):
        self.key = key
        self.fail_times = fail_times
        self.fail_kind = fail_kind
        self.balance_value = balance_value
        self.bodies = []
        self.destroyed = []
        self.stopped = []
        self.timed_stops = []
        self.cancelled_stops = []
        self.inst = None

    def balance(self):
        if isinstance(self.balance_value, Exception):
            raise self.balance_value
        return self.balance_value

    def create(self, body):
        self.bodies.append(body)
        if self.fail_times > 0:
            self.fail_times -= 1
            raise FakeLccError(self.fail_kind, "4090 已售罄")
        self.inst = {"aId": "1899", "aStatus": "1", "gpuModel": body["gpuModel"],
                     "sRentalPrice": 1.79, "appLink": "https://abc:online.lightcc.cloud"}
        return "1899"

    def instance(self, a_id):
        return self.inst

    def destroy(self, a_id):
        self.destroyed.append(a_id)
        self.inst = None

    def stop(self, a_id):
        self.stopped.append(a_id)

    def set_timed_stop(self, a_id, stop_time):
        self.timed_stops.append((a_id, stop_time))

    def cancel_timed_stop(self, a_id):
        self.cancelled_stops.append(a_id)


class FakeChannelOps:
    def __init__(self):
        self.registered = []
        self.unregistered = []
        self._exists = False

    def register(self, url, label, auto_switch=True):
        self.registered.append((url, label, auto_switch))
        self._exists = True
        return {"channel_id": "ch-lcc", "prev_default": "ch-local"}

    def unregister(self, cid, prev_default):
        self.unregistered.append((cid, prev_default))
        self._exists = False

    def exists(self, cid):
        return self._exists and cid == "ch-lcc"


class FakeNotify:
    def __init__(self, store=None, **_kw):
        self.events = []

    def dispatch(self, event, title, body, store=None, default_title=""):
        self.events.append((event, title, body))
        return [{"channel": "notify", "ok": True, "detail": "已发送"}]


def make_manager(store=None, client=None, notify=None, clock=None):
    store = store or FakeStore()
    store.set_secret("api_key", "fake-key")
    client = client or FakeClient()
    channels = FakeChannelOps()
    notify = notify or FakeNotify()
    times = [START]
    def fake_clock():
        return times[0]
    def fake_sleep(sec):
        times[0] += sec
    mgr = LccManager(
        store=store, client_factory=lambda key: client, notify=notify,
        channel_ops=channels, clock=clock or fake_clock, sleep=fake_sleep,
        health_check=lambda url: url.startswith("https://"),
        autostart=False,
    )
    return mgr, store, client, channels, notify


class ManagerTests(unittest.TestCase):
    def test_grab_deploy_register_and_destroy(self):
        mgr, store, client, channels, notify = make_manager(
            client=FakeClient(fail_times=2))
        mgr.start_grab()
        self.assertEqual(mgr.step(), 20.0)     # 两个型号都售罄 → 退避
        self.assertEqual(client.bodies[0]["gpuModel"], "4090")
        self.assertEqual(client.bodies[0]["imageId"], 6)
        self.assertEqual(client.bodies[0]["imageName"], "official/xingshuai-comfyui:v6")
        self.assertEqual(client.bodies[0]["videoMemory"], "24G")
        mgr.step()                              # 第二次创建成功
        job = mgr._current_job()
        self.assertEqual(job["phase"], "deploying")
        self.assertEqual(job["instance_id"], "1899")
        self.assertEqual(job["price_per_hour"], 1.79)
        mgr.step()                              # 部署探活 → running
        self.assertEqual(job["phase"], "running")
        self.assertEqual(channels.registered[0][0], "https://abc:8188.online.lightcc.cloud")
        self.assertIn("LightCC RTX 4090 24G", channels.registered[0][1])
        self.assertTrue(any(e[0] == "deployed" for e in notify.events))
        result = mgr.destroy_now()
        self.assertTrue(result["ok"])
        self.assertEqual(client.destroyed, ["1899"])
        self.assertEqual(channels.unregistered, [("ch-lcc", "ch-local")])
        self.assertEqual(job["phase"], "done")
        self.assertTrue(any(e[0] == "destroyed" for e in notify.events))

    def test_auth_error_stops_immediately(self):
        mgr, _store, client, _channels, _notify = make_manager(
            client=FakeClient(fail_times=1, fail_kind="auth"))
        mgr.start_grab()
        self.assertIsNone(mgr.step())
        self.assertEqual(mgr._current_job()["phase"], "failed")
        self.assertEqual(len(client.bodies), 1)  # 创建被拒，未继续轮询

    def test_balance_low_stops_before_grab(self):
        mgr, _store, _client, _channels, _notify = make_manager(
            client=FakeClient(balance_value=0.5))
        mgr.start_grab()
        self.assertEqual(mgr._current_job()["phase"], "failed")
        self.assertIn("已停止抢卡", mgr._current_job()["last_error"])
        self.assertNotIn("¥0.50", mgr._current_job()["last_error"])  # 余额保密

    def test_schedule_syncs_upstream_timed_stop(self):
        mgr, _store, client, _channels, _notify = make_manager(
            store=FakeStore(auto_destroy_hours=2))
        mgr.start_grab()
        mgr.step()
        mgr.step()
        mgr.step()
        self.assertEqual(mgr._current_job()["phase"], "running")
        mgr.extend(2)
        self.assertEqual(len(client.timed_stops), 2)  # become_running + extend
        mgr.cancel_destroy()
        self.assertEqual(client.cancelled_stops, ["1899"])

    def test_conflict_and_recover_no_key(self):
        mgr, store, _client, channels, _notify = make_manager()
        mgr.start_grab()
        with self.assertRaises(ConflictError):
            mgr.start_grab()
        store.set_secret("api_key", "")
        self.assertEqual(mgr.recover()["action"], "no_key_cleanup")
        self.assertEqual(mgr._current_job()["phase"], "failed")

    def test_console_destroyed_status_unregisters_channel(self):
        client = FakeClient()
        mgr, _store, _, channels, _notify = make_manager(client=client)
        mgr.start_grab()
        mgr.step()
        mgr.step()
        self.assertEqual(mgr._current_job()["phase"], "running")
        # 平台侧已销毁返回 aStatus=6（非 None）
        client.instance = lambda iid: {"appId": iid, "aStatus": 6}
        self.assertIsNone(mgr.step())
        self.assertEqual(mgr._current_job()["phase"], "done")
        self.assertIsNone(mgr._current_job()["instance_id"])
        self.assertEqual(channels.unregistered, [("ch-lcc", "ch-local")])


if __name__ == "__main__":
    unittest.main()
