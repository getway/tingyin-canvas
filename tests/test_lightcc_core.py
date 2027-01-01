# -*- coding: utf-8 -*-
"""LightCC 后端基础层（lcc_client / lcc_store / xgy_notify 多 store / 入口静态锁）。

全 mock：上游用 httpx.MockTransport，通知发送打桩，绝不碰真实密钥与计费。
数据隔离照 test_xiangongyun_core 的写法：config.DATA_DIR 指向临时目录。
"""
from __future__ import annotations

import pathlib
import shutil
import tempfile
import unittest
from unittest import mock

import httpx

from app import comfy_endpoints, config, lcc_client, lcc_ops, lcc_store, xgy_notify
from app.lcc_client import LccClient, LccError, app_link_url, link_url

FAKE_KEY = "fake-lcc-key-123456"


class Isolated(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="lcc-core-"))
        self._data = mock.patch.object(config, "DATA_DIR", self.tmp)
        self._data.start()

    def tearDown(self):
        self._data.stop()
        root = pathlib.Path(tempfile.gettempdir()).resolve()
        if self.tmp.resolve().is_relative_to(root):
            shutil.rmtree(self.tmp, ignore_errors=True)


def ok(data=None, msg="操作成功"):
    return httpx.Response(200, json={"code": 200, "msg": msg, "data": data})


def fail(msg, status=200, code=500):
    return httpx.Response(status, json={"code": code, "msg": msg, "data": None})


def make_client(handler, key=FAKE_KEY):
    return LccClient(key, transport=httpx.MockTransport(handler))


class ClientTests(Isolated):
    def test_auth_header_and_balance(self):
        seen = []

        def handler(req):
            seen.append(req)
            return ok({"balance": 12.5, "voucher": 3.0, "hashrateBalance": 100})

        self.assertEqual(make_client(handler).balance(), 12.5)
        self.assertEqual(seen[0].headers["X-Api-Key"], FAKE_KEY)
        self.assertEqual("/recharge/order-info/openSelectBalance", seen[0].url.path)

    def test_create_returns_aid_from_msg(self):
        seen = []

        def handler(req):
            seen.append(req)
            self.assertEqual(req.method, "POST")
            self.assertEqual(req.url.path, "/equipment/deviceServer/openCreateApplication")
            return ok(None, msg="1933362172036460544")

        aid = make_client(handler).create({
            "imageName": "official/xingshuai-comfyui:v6", "imageId": 6,
            "gpuModel": "4090", "numberOfGPUs": 1, "billingMethod": "0",
            "cycle": "0", "videoMemory": "24G",
        })
        self.assertEqual(aid, "1933362172036460544")

    def test_error_classification_and_key_redaction(self):
        cases = [
            (fail("认证失败"), "auth"),
            (fail("账户余额不足", code=400), "balance"),
            (fail("4090 已售罄"), "no_gpu"),
            (fail("请求过于频繁", status=429), "rate_limit"),
            (fail("应用不存在", code=404), "not_found"),
        ]
        for resp, expected in cases:
            with self.assertRaises(LccError) as ctx:
                make_client(lambda req, r=resp: r).balance()
            self.assertEqual(ctx.exception.kind, expected)
            self.assertNotIn(FAKE_KEY, str(ctx.exception))

    def test_instances_and_sensitive_filter(self):
        rows = [{"aId": "1899", "aStatus": "1", "gpuModel": "4090",
                 "apiKey": "secret-value", "nested": {"password": "x", "keep": 1}}]

        def handler(req):
            return ok(rows if req.url.path.endswith("/openApplication") else rows[0])

        client = make_client(handler)
        self.assertEqual(client.instances()[0]["aId"], "1899")
        inst = client.instance("1899")
        self.assertNotIn("apiKey", inst)
        self.assertEqual(inst["nested"], {"keep": 1})
        self.assertTrue(lcc_ops.is_running_status(inst))

    def test_images_available_gpus_price_and_links(self):
        def handler(req):
            p = req.url.path
            if p.endswith("/openAvailableGpuConfig"):
                self.assertEqual(req.url.params["imageId"], "6")
                return ok([{"gpu": "4090", "gpuMemory": "24", "available": True, "maxAvailable": 8}])
            if p.endswith("/getGpuPrice"):
                return ok({"discountPrice": 1.79, "gpuModelPrice": 1.98})
            if p.endswith("/applicationLinks/1/1899"):
                return ok({"domainName": "lightcc.cloud", "dynamicUrl": "xs90djahsosad"})
            if p.endswith("/openTimedStopApplication/1899"):
                self.assertEqual(req.url.params["stopTime"], "2026-12-26 14:00:00")
                return ok()
            if p.endswith("/checkApplicationStatus"):
                return ok(True)
            return ok([{"id": 6, "title": "ComfyUI 官方版", "fileDirectory": "official/xingshuai-comfyui:v6"}])

        client = make_client(handler)
        self.assertEqual(client.images()[0]["id"], 6)
        self.assertTrue(client.available_gpus(6)[0]["available"])
        self.assertEqual(client.gpu_price("4090")["discountPrice"], 1.79)
        self.assertEqual(client.app_link(1, "1899"), "xs90djahsosad.lightcc.cloud")
        client.set_timed_stop("1899", "2026-12-26 14:00:00")
        self.assertTrue(client.check_status("https://example.lightcc.cloud"))

    def test_app_link_url_and_link_url(self):
        self.assertEqual(app_link_url("https://abc:online.lightcc.cloud", 8188),
                         "https://abc:8188.online.lightcc.cloud")
        self.assertEqual(app_link_url("https://abc.swiftlink54.lightcc.cloud", 8188),
                         "https://abc.swiftlink54.lightcc.cloud")
        self.assertEqual(link_url({"domainName": "lightcc.cloud", "dynamicUrl": "abc"}),
                         "abc.lightcc.cloud")
        self.assertEqual(link_url(None), "")


class StoreTests(Isolated):
    def test_defaults_and_invite_link(self):
        cfg = lcc_store.load()
        self.assertEqual(cfg["image_id"], 6)
        self.assertEqual(cfg["gpu_priority"], ["4090", "3090"])
        view = lcc_store.public()
        self.assertIn("N2VTC2FX124491", view["links"]["register"])
        self.assertFalse(view["has_api_key"])
        self.assertNotIn("api_key_ref", view["config"])

    def test_secret_only_in_store_and_public_no_plain(self):
        self.assertTrue(lcc_store.set_secret("api_key", FAKE_KEY))
        self.assertEqual(lcc_store.api_key(), FAKE_KEY)
        if lcc_store.path().is_file():
            self.assertNotIn(FAKE_KEY, lcc_store.path().read_text(encoding="utf-8"))
        view = lcc_store.public()
        self.assertTrue(view["has_api_key"])
        self.assertNotIn(FAKE_KEY, str(view))

    def test_update_config_strict(self):
        with self.assertRaises(ValueError):
            lcc_store.update_config({"bogus": 1})
        with self.assertRaises(ValueError):
            lcc_store.update_config({"gpu_priority": []})
        with self.assertRaises(ValueError):
            lcc_store.update_config({"comfy_url_override": "ftp://bad"})
        cfg = lcc_store.update_config({"gpu_priority": ["4090", "5090"], "grab_interval_seconds": 30})
        self.assertEqual(cfg["gpu_priority"], ["4090", "5090"])
        self.assertEqual(cfg["grab_interval_seconds"], 30)

    def test_notify_dispatch_uses_custom_store(self):
        lcc_store.set_secret("api_key", FAKE_KEY)
        lcc_store.update_config({"notify": {"webhook": {"enabled": True, "url": "https://example.invalid/hook"}}})
        seen = []
        res = xgy_notify.dispatch("deployed", "LightCC 已就绪",
                                  "密钥 " + FAKE_KEY + " 已配置",
                                  sender=lambda ch, cfg, title, body: seen.append((title, body)),
                                  store=lcc_store, default_title="LightCC 通知")
        self.assertTrue(res[0]["ok"])
        self.assertNotIn(FAKE_KEY, seen[0][1])
        self.assertIn("***", seen[0][1])


class IntegrationTests(Isolated):
    def test_classify_and_entry_files(self):
        self.assertEqual(comfy_endpoints.classify("https://abc.swiftlink54.lightcc.cloud"), "lightcc")
        self.assertEqual(comfy_endpoints.classify("https://x", ["LightCC GPU"]), "lightcc")
        self.assertEqual(comfy_endpoints.SOURCE_LABELS["lightcc"], "LightCC")
        root = pathlib.Path(__file__).resolve().parent.parent
        self.assertIn("lightcc-gpu", (root / "app/main.py").read_text(encoding="utf-8"))
        self.assertIn("{ id: 'lightcc', label: 'LightCC'",
                      (root / "static/js/settings-modal.js").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
