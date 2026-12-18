# -*- coding: utf-8 -*-
"""仙宫云后端基础层（xgy_client / xgy_store / xgy_notify）。

全 mock：上游用 httpx.MockTransport，SMTP / webhook 发送都打桩，
绝不碰真实令牌与网络。数据隔离照 test_setup_gate 的写法：
config.DATA_DIR 指向自己 mkdtemp 的目录，删除只删那个目录。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import pathlib
import shutil
import tempfile
import unittest
from unittest import mock

import httpx

from app import config, xgy_client, xgy_notify, xgy_store
from app.xgy_client import GPU_MODELS, XgyClient, XgyError, container_url

FAKE_TOKEN = "fake-xgy-token-123456"


class Isolated(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="xgy-core-"))
        self._data = mock.patch.object(config, "DATA_DIR", self.tmp)
        self._data.start()

    def tearDown(self):
        self._data.stop()
        root = pathlib.Path(tempfile.gettempdir()).resolve()
        if self.tmp.resolve().is_relative_to(root):
            shutil.rmtree(self.tmp, ignore_errors=True)


def make_client(handler, token=FAKE_TOKEN):
    return XgyClient(token, transport=httpx.MockTransport(handler))


def ok(data):
    return httpx.Response(200, json={"code": 200, "success": True, "data": data})


def fail(msg, status=200):
    return httpx.Response(status, json={"code": 1000, "success": False, "msg": msg})


class ClientTests(Isolated):
    def test_gpu_models_and_container_url(self):
        self.assertEqual([m["price"] for m in GPU_MODELS], [1.99, 2.59, 3.29])
        self.assertEqual(GPU_MODELS[0]["id"], "NVIDIA GeForce RTX 4090 D")
        self.assertEqual(container_url("abc123", 8188),
                         "https://abc123-8188.container.x-gpu.com")

    def test_balance_whoami_and_auth_header(self):
        seen = []

        def handler(request):
            seen.append(request)
            if request.url.path == "/open/balance":
                return ok({"balance": 88.5})
            return ok({"id": 7, "name": "tester", "api_token": "nope",
                       "nested": {"ssh_password": "nope", "keep": 1}})

        client = make_client(handler)
        self.assertEqual(client.balance(), 88.5)
        who = client.whoami()
        self.assertEqual(who, {"id": 7, "name": "tester", "nested": {"keep": 1}})
        self.assertEqual(seen[0].headers["Authorization"], "Bearer " + FAKE_TOKEN)

    def test_rate_limit_classification(self):
        for resp in (fail("请求过于频繁", status=429), fail("触发限流"),
                     httpx.Response(429, text="Too Many Requests")):
            client = make_client(lambda req, r=resp: r)
            with self.assertRaises(XgyError) as ctx:
                client.balance()
            self.assertEqual(ctx.exception.kind, "rate_limit")

    def test_instances_filter_sensitive_fields(self):
        rows = [{"id": "i1", "status": "running", "Password": "x",
                 "jupyter_url": "x", "ssh_port": 22, "gpu": "4090",
                 "meta": {"access_token": "x", "region": "cn"}}]

        def handler(request):
            if request.url.path == "/open/instances":
                return ok(rows)
            if request.url.path == "/open/instance/i1":
                return ok(rows[0])
            return fail("实例不存在")

        client = make_client(handler)
        self.assertEqual(client.instances(),
                         [{"id": "i1", "status": "running", "gpu": "4090",
                           "meta": {"region": "cn"}}])
        self.assertEqual(client.instance("i1")["id"], "i1")
        self.assertIsNone(client.instance("missing"))

    def test_deploy_and_lifecycle_paths(self):
        calls = []

        def handler(request):
            calls.append((request.method, request.url.path,
                          json.loads(request.content or b"{}")))
            if request.url.path.endswith("/deploy"):
                return ok({"id": "inst-9"})
            return ok({})

        client = make_client(handler)
        body = {"gpu_model": GPU_MODELS[0]["id"], "gpu_count": 1,
                "image": "img-1", "image_type": "private"}
        self.assertEqual(client.deploy(body), "inst-9")
        client.shutdown("inst-9", mode="release_gpu")
        client.shutdown("inst-9", mode="keep_gpu")
        client.shutdown("inst-9")  # 默认 destroy
        client.boot("inst-9")
        client.destroy("inst-9")
        self.assertEqual([c[1] for c in calls], [
            "/open/instance/deploy", "/open/instance/shutdown_release_gpu",
            "/open/instance/shutdown", "/open/instance/shutdown_destroy",
            "/open/instance/boot", "/open/instance/destroy"])
        self.assertEqual(calls[0][2], body)
        self.assertEqual(calls[1][2], {"id": "inst-9"})
        with self.assertRaises(ValueError):
            client.shutdown("inst-9", mode="explode")

    def test_images(self):
        def handler(request):
            if request.url.path == "/open/images":
                return ok([{"id": "img-1", "name": "canvas"}])
            if request.url.path == "/open/image/img-1":
                return ok({"id": "img-1", "name": "canvas"})
            return fail("镜像不存在")

        client = make_client(handler)
        self.assertEqual(client.images()[0]["id"], "img-1")
        self.assertEqual(client.image("img-1")["name"], "canvas")
        self.assertIsNone(client.image("nope"))

    def test_error_kinds(self):
        cases = [
            (lambda r: fail("可用GPU不足"), "no_gpu"),
            (lambda r: fail("令牌已失效"), "auth"),
            (lambda r: fail("账户余额不足"), "balance"),
            (lambda r: fail("参数错误"), "api"),
            (lambda r: httpx.Response(401, json={"success": False, "msg": "x"}), "auth"),
            (lambda r: httpx.Response(403, text="forbidden"), "auth"),
        ]
        for handler, kind in cases:
            with self.subTest(kind=kind):
                with self.assertRaises(XgyError) as ctx:
                    make_client(handler).deploy({})
                self.assertEqual(ctx.exception.kind, kind)
                self.assertNotIn(FAKE_TOKEN, str(ctx.exception))

    def test_network_error_and_missing_token(self):
        def handler(request):
            raise httpx.ConnectError("boom", request=request)

        with self.assertRaises(XgyError) as ctx:
            make_client(handler).balance()
        self.assertEqual(ctx.exception.kind, "network")
        with self.assertRaises(XgyError) as ctx:
            make_client(handler, token="").balance()
        self.assertEqual(ctx.exception.kind, "auth")


class StoreTests(Isolated):
    def test_defaults_and_load_tolerance(self):
        cfg = xgy_store.load()
        self.assertEqual(cfg["image_id"], "bde10520-b973-44de-bdad-e49d3581f662")
        self.assertEqual(cfg["gpu_priority"], [m["id"] for m in GPU_MODELS])
        self.assertEqual(cfg["system_disk_expand_size"], 21474836480)
        self.assertFalse(cfg["system_disk_expand"])  # 默认不扩容，防有卡被挡
        self.assertIsNone(cfg["job"])
        self.assertFalse(cfg["notify"]["email"]["enabled"])
        (self.tmp / "xiangongyun.json").write_text("{坏掉的", encoding="utf-8")
        self.assertEqual(xgy_store.load()["canvas_port"], 3200)

    def test_update_config_validation(self):
        cfg = xgy_store.update_config({"gpu_count": 2, "budget_cny": 50.5,
                                       "notify": {"feishu": {"enabled": True,
                                                             "webhook": "https://x.example/hook"}}})
        self.assertEqual(cfg["gpu_count"], 2)
        self.assertTrue(cfg["notify"]["feishu"]["enabled"])
        self.assertEqual(cfg["notify"]["email"]["port"], 465)  # 深合并保留其它渠道
        for patch in ({"nope": 1}, {"gpu_count": 0}, {"gpu_count": "2"},
                      {"canvas_port": 70000}, {"storage": "yes"},
                      {"gpu_priority": []}, {"gpu_priority": ["RTX 3060"]},
                      {"grab_interval_seconds": 1},
                      {"grab_interval_seconds": 99999},
                      {"notify": {"sms": {"enabled": True}}},
                      {"notify": {"feishu": {"webhook": "ftp://x"}}}):
            with self.subTest(patch=patch):
                with self.assertRaises(ValueError):
                    xgy_store.update_config(patch)

    def test_image_id_and_type_validation(self):
        # 任意字符串不许保存，抢卡时才爆太晚（QA 2026-12-18）
        for patch in ({"image_id": "随便写的"}, {"image_id": ""},
                      {"image_id": "bde10520b97344debdade49d3581f662"},
                      {"image_type": "whatever"}, {"image_type": "私有"}):
            with self.subTest(patch=patch):
                with self.assertRaises(ValueError):
                    xgy_store.update_config(patch)
        cfg = xgy_store.update_config(
            {"image_id": "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
             "image_type": "public"})
        self.assertEqual(cfg["image_type"], "public")
        cfg = xgy_store.update_config({"image_type": ""})  # 空 = 按预设
        self.assertEqual(cfg["image_type"], "")

    def test_notify_log_roundtrip_and_not_forgeable(self):
        entry = {"at": 1.0, "event": "test", "title": "通知测试",
                 "results": [{"channel": "webhook", "ok": False,
                              "detail": "还没启用"}]}
        xgy_store.save({"notify_log": [entry]})
        self.assertEqual(xgy_store.load()["notify_log"], [entry])
        self.assertEqual(xgy_store.public()["notify_log"], [entry])
        with self.assertRaises(ValueError):
            xgy_store.update_config({"notify_log": []})

    def test_secret_never_lands_in_json(self):
        xgy_store.update_config({"notify": {"email": {
            "enabled": True, "password": "smtp-secret-value",
            "secret_ref": "evil_ref"}}})
        self.assertTrue(xgy_store.set_secret("token", FAKE_TOKEN))
        self.assertTrue(xgy_store.set_secret("smtp_pass", "smtp-secret-value"))
        raw = (self.tmp / "xiangongyun.json").read_text(encoding="utf-8")
        self.assertNotIn(FAKE_TOKEN, raw)
        self.assertNotIn("smtp-secret-value", raw)
        self.assertNotIn("evil_ref", raw)
        self.assertTrue(xgy_store.has_token())
        self.assertEqual(xgy_store.token(), FAKE_TOKEN)
        self.assertFalse(xgy_store.set_secret("token", ""))  # 空 = 清除
        self.assertFalse(xgy_store.has_token())
        with self.assertRaises(ValueError):
            xgy_store.set_secret("unknown", "x")

    def test_save_job_preserves_config(self):
        xgy_store.update_config({"gpu_count": 3})
        xgy_store.save({"job": {"state": "grabbing", "attempts": 5}})
        cfg = xgy_store.load()
        self.assertEqual(cfg["gpu_count"], 3)
        self.assertEqual(cfg["job"], {"state": "grabbing", "attempts": 5})

    def test_public_is_redacted(self):
        xgy_store.set_secret("token", FAKE_TOKEN)
        xgy_store.set_secret("feishu_secret", "feishu-secret-value")
        xgy_store.save({"job": {"state": "deployed"}})
        pub = xgy_store.public()
        blob = json.dumps(pub, ensure_ascii=False)
        self.assertNotIn(FAKE_TOKEN, blob)
        self.assertNotIn("feishu-secret-value", blob)
        self.assertNotIn("secret_ref", blob)
        self.assertNotIn("token_ref", blob)
        self.assertTrue(pub["has_token"])
        self.assertTrue(pub["token_hint"].endswith(FAKE_TOKEN[-4:]))
        self.assertTrue(pub["config"]["notify"]["feishu"]["has_secret"])
        self.assertFalse(pub["config"]["notify"]["qq"]["has_secret"])
        self.assertEqual(pub["gpu_models"], GPU_MODELS)
        self.assertEqual(pub["job"], {"state": "deployed"})
        self.assertTrue(pub["presets"] and pub["links"]["console"])


def all_enabled_config():
    cfg = xgy_store.load()
    cfg["notify"]["email"].update(
        {"enabled": True, "host": "smtp.example.com", "port": 465, "ssl": True,
         "username": "me@example.com", "from": "me@example.com",
         "to": "you@example.com"})
    cfg["notify"]["feishu"].update(
        {"enabled": True, "webhook": "https://open.feishu.example/hook"})
    cfg["notify"]["qq"].update(
        {"enabled": True, "onebot_url": "http://127.0.0.1:5700",
         "group_id": "12345"})
    cfg["notify"]["webhook"].update(
        {"enabled": True, "url": "https://hook.example/xgy"})
    return cfg


class NotifyTests(Isolated):
    def setUp(self):
        super().setUp()
        xgy_store.set_secret("token", FAKE_TOKEN)
        xgy_store.set_secret("smtp_pass", "smtp-secret-value")
        xgy_store.set_secret("feishu_secret", "feishu-secret-value")
        xgy_store.set_secret("onebot_token", "onebot-secret-value")
        xgy_store.set_secret("webhook_secret", "webhook-secret-value")

    def test_events_titles(self):
        for key in ("grab_started", "grab_deploying", "deployed", "grab_failed",
                    "balance_low", "destroy_remind", "destroyed", "error"):
            self.assertIn(key, xgy_notify.EVENTS)

    def test_dispatch_injected_sender_failure_isolation_and_redaction(self):
        sent = []

        def sender(channel, cfg, title, body):
            sent.append((channel, title, body))
            if channel == "feishu":
                raise RuntimeError("down " + FAKE_TOKEN)

        results = xgy_notify.dispatch(
            "deployed", "", f"实例就绪，令牌 {FAKE_TOKEN} 不该出现",
            config=all_enabled_config(), sender=sender)
        self.assertEqual([r["channel"] for r in results],
                         ["email", "feishu", "qq", "webhook"])
        self.assertEqual([r["ok"] for r in results], [True, False, True, True])
        self.assertNotIn(FAKE_TOKEN, json.dumps(results))
        self.assertNotIn(FAKE_TOKEN, sent[0][2])
        self.assertIn("***", sent[0][2])
        self.assertEqual(sent[0][1], xgy_notify.EVENTS["deployed"])

    def test_dispatch_skips_disabled(self):
        results = xgy_notify.dispatch("error", "t", "b", config=xgy_store.load(),
                                      sender=lambda *a: None)
        self.assertEqual(results, [])

    def test_default_payload_shapes(self):
        posts = []

        def fake_post(url, payload, headers=None, raw=None):
            posts.append({"url": url, "payload": payload,
                          "headers": headers or {}, "raw": raw})
            return {"code": 0, "retcode": 0, "status": "ok"}

        smtp = mock.MagicMock()
        smtp.__enter__.return_value = smtp
        with mock.patch.object(xgy_notify, "_post_json", fake_post), \
                mock.patch.object(xgy_notify.smtplib, "SMTP_SSL",
                                  return_value=smtp) as smtp_ssl:
            results = xgy_notify.dispatch("deployed", "标题", "正文",
                                          config=all_enabled_config())
        self.assertTrue(all(r["ok"] for r in results), results)
        # email：SSL + 登录 + 发信
        smtp_ssl.assert_called_once_with("smtp.example.com", 465, timeout=10)
        smtp.login.assert_called_once_with("me@example.com", "smtp-secret-value")
        message = smtp.send_message.call_args[0][0]
        self.assertEqual(message["Subject"], "标题")
        self.assertEqual(message["To"], "you@example.com")
        # feishu / qq / webhook 三条 POST
        feishu, qq, webhook = posts
        self.assertEqual(feishu["payload"]["msg_type"], "text")
        self.assertIn("标题", feishu["payload"]["content"]["text"])
        ts = feishu["payload"]["timestamp"]
        expected = base64.b64encode(hmac.new(
            f"{ts}\nfeishu-secret-value".encode(), b"", hashlib.sha256
        ).digest()).decode()
        self.assertEqual(feishu["payload"]["sign"], expected)
        self.assertTrue(qq["url"].endswith("/send_group_msg"))
        self.assertEqual(qq["payload"]["group_id"], 12345)
        self.assertEqual(qq["headers"]["Authorization"],
                         "Bearer onebot-secret-value")
        self.assertEqual(webhook["payload"]["event"], "deployed")
        self.assertEqual(webhook["payload"]["title"], "标题")
        sign = hmac.new(b"webhook-secret-value", webhook["raw"],
                        hashlib.sha256).hexdigest()
        self.assertEqual(webhook["headers"]["X-Signature"], sign)

    def test_feishu_sign_helper_and_qq_private(self):
        expected = base64.b64encode(hmac.new(
            b"1700000000\ns3cret", b"", hashlib.sha256).digest()).decode()
        self.assertEqual(xgy_notify._feishu_sign("s3cret", 1700000000), expected)
        posts = []
        cfg = all_enabled_config()
        cfg["notify"]["qq"].update({"group_id": "", "user_id": "6789"})
        for channel in ("email", "feishu", "webhook"):
            cfg["notify"][channel]["enabled"] = False
        with mock.patch.object(
                xgy_notify, "_post_json",
                lambda url, payload, headers=None, raw=None:
                posts.append((url, payload)) or {"retcode": 0}):
            results = xgy_notify.dispatch("error", "t", "b", config=cfg)
        self.assertTrue(results[0]["ok"])
        self.assertTrue(posts[0][0].endswith("/send_private_msg"))
        self.assertEqual(posts[0][1]["user_id"], 6789)

    def test_test_channel(self):
        cfg = xgy_store.load()  # 全部未启用：测试不发，提示先启用（QA 2026-12-18）
        seen = []
        refused = xgy_notify.test_channel(
            "webhook", config=cfg,
            sender=lambda ch, c, t, b: seen.append((ch, t)))
        self.assertFalse(refused["ok"])
        self.assertIn("还没启用", refused["detail"])
        self.assertEqual(seen, [])  # 未启用绝不真发
        cfg["notify"]["webhook"].update(
            {"enabled": True, "url": "https://hook.example/xgy"})
        result = xgy_notify.test_channel(
            "webhook", config=cfg,
            sender=lambda ch, c, t, b: seen.append((ch, t)))
        self.assertTrue(result["ok"])
        self.assertEqual(seen[0][0], "webhook")
        bad = xgy_notify.test_channel("sms", config=cfg, sender=lambda *a: None)
        self.assertFalse(bad["ok"])

    def test_notify_error_is_human_chinese(self):
        # 英文 Errno 原文不许直出（QA 2026-12-18）
        cfg = all_enabled_config()
        cases = [
            (ConnectionRefusedError(111, "Connection refused"), "连接被拒绝"),
            (TimeoutError("timed out"), "连接超时"),
            (RuntimeError("HTTP 502"), "HTTP 502"),
            (ValueError("invalid literal for int() with base 10: 'x'"), "发送失败"),
        ]
        for exc, needle in cases:
            def boom(ch, c, t, b, exc=exc):
                raise exc
            result = xgy_notify.test_channel("webhook", config=cfg, sender=boom)
            self.assertFalse(result["ok"])
            self.assertIn(needle, result["detail"])
            self.assertNotIn("Errno", result["detail"])
            self.assertNotIn("invalid literal", result["detail"])


if __name__ == "__main__":
    unittest.main()
