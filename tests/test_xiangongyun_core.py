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
            if request.url.path == "/open/image/gone":
                return fail("未找到该镜像")
            return fail("镜像不存在")

        client = make_client(handler)
        self.assertEqual(client.images()[0]["id"], "img-1")
        self.assertEqual(client.image("img-1")["name"], "canvas")
        self.assertIsNone(client.image("nope"))
        self.assertIsNone(client.image("gone"))  # 「未找到该镜像」也按查无此镜像处理

    def test_extract_image_id(self):
        uuid = "a346eae7-787a-48a7-be70-5d4fcf8244ae"
        for text in (uuid, f"  {uuid}  ",
                     f"https://www.xiangongyun.com/image/detail/{uuid}?r=ABC"):
            self.assertEqual(xgy_store.extract_image_id(text), uuid)
        for text in ("听音画布", "", None, "a346eae7-787a"):
            self.assertEqual(xgy_store.extract_image_id(text), "")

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
        with self.assertRaises(XgyError) as ctx:
            make_client(lambda r: fail("未找到该镜像")).deploy({})
        self.assertEqual(ctx.exception.kind, "image_missing")
        self.assertIn("镜像类型", str(ctx.exception))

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
        self.assertEqual(cfg["image_id"], "a346eae7-787a-48a7-be70-5d4fcf8244ae")
        self.assertEqual(cfg["gpu_priority"], [m["id"] for m in GPU_MODELS])
        self.assertEqual(cfg["system_disk_expand_size"], 21474836480)
        self.assertFalse(cfg["system_disk_expand"])  # 默认不扩容，防有卡被挡
        self.assertFalse(cfg["storage"])  # 云储存可选，默认不挂（用户想开再开）
        self.assertEqual(cfg["storage_mount_path"], "/root/cloud")
        self.assertTrue(cfg["balance_privacy"])  # 余额保密默认开
        self.assertIsNone(cfg["job"])
        self.assertFalse(cfg["notify"]["email"]["enabled"])
        (self.tmp / "xiangongyun.json").write_text("{坏掉的", encoding="utf-8")
        self.assertEqual(xgy_store.load()["canvas_port"], 3200)

    def test_legacy_storage_true_migrates_to_off(self):
        # 旧版本默认把 storage 写成 true 且没有 storage_mount_path 键：升级后按默认关闭
        legacy = {"storage": True, "canvas_port": 3200}
        (self.tmp / "xiangongyun.json").write_text(json.dumps(legacy), encoding="utf-8")
        self.assertFalse(xgy_store.load()["storage"])
        # 用户在新界面真打开过（保存时带 storage_mount_path）不被改回去
        saved = {"storage": True, "storage_mount_path": "/root/cloud"}
        (self.tmp / "xiangongyun.json").write_text(json.dumps(saved), encoding="utf-8")
        self.assertTrue(xgy_store.load()["storage"])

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
                      {"storage_mount_path": "root/cloud"},
                      {"storage_mount_path": "/root/cloud bad"},
                      {"storage_mount_path": ""},
                      {"notify": {"sms": {"enabled": True}}},
                      {"notify": {"feishu": {"webhook": "ftp://x"}}}):
            with self.subTest(patch=patch):
                with self.assertRaises(ValueError):
                    xgy_store.update_config(patch)
        cfg = xgy_store.update_config({"storage_mount_path": "/mnt/cloud"})
        self.assertEqual(cfg["storage_mount_path"], "/mnt/cloud")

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
        ids = {p["id"]: p for p in pub["image_presets"]}
        self.assertEqual(ids["v2"]["image_id"], "bde10520-b973-44de-bdad-e49d3581f662")
        self.assertEqual(ids["v3"]["image_id"], "a346eae7-787a-48a7-be70-5d4fcf8244ae")
        self.assertTrue(all(p["image_type"] == "community" for p in ids.values()))
        # 镜像费按平台登记（v2 ¥0.20、v3 ¥0.10），不再全按 ¥0.20 算
        self.assertEqual((ids["v2"]["price"], ids["v3"]["price"]), (0.2, 0.1))
        self.assertEqual(xgy_store.load()["image_id"], ids["v3"]["image_id"])
        self.assertIn(ids["v3"]["image_id"], pub["links"]["image_page"])
        self.assertIn(ids["v3"]["image_id"], pub["links"]["image_page_v3"])
        self.assertIn(ids["v2"]["image_id"], pub["links"]["image_page_v2"])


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


class PrivacyUiTests(unittest.TestCase):
    """余额保密的打码只作用在展示区金额；设置表单里的金额输入框必须明文可见
    （预算上限 / 余额提醒线曾被 -webkit-text-security 打成圆点，用户改不了值）。"""

    def test_amount_inputs_are_not_masked(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        css = (root / "static" / "css" / "xiangongyun.css").read_text(encoding="utf-8")
        self.assertNotIn("-webkit-text-security", css)
        html = (root / "static" / "xiangongyun.html").read_text(encoding="utf-8")
        self.assertIn('id="xgyBudget"', html)
        self.assertIn('id="xgyBalanceWarn"', html)


class DestroyCountdownTests(unittest.TestCase):
    """销毁倒计时：配置里的 destroy_at: 0 是「未设置」哨兵，不能变成 1970 年时间戳。"""

    @staticmethod
    def _grab(src, name):
        i = src.index("function " + name + "(")
        depth, started = 0, False
        for k in range(i, len(src)):
            if src[k] == "{":
                depth += 1
                started = True
            elif src[k] == "}":
                depth -= 1
                if started and depth == 0:
                    return src[i:k + 1]
        raise AssertionError("函数 %s 没闭合" % name)

    @unittest.skipUnless(shutil.which("node"), "需要 Node")
    def test_zero_placeholder_is_untimed_and_future_still_counts(self):
        import subprocess
        js = pathlib.Path(__file__).resolve().parents[1] / "static" / "js" / "xiangongyun.js"
        src = js.read_text(encoding="utf-8")
        script = (
            "var state = {config: {destroy_at: 0}, statusAt: Date.now()};\n"
            "function num(v){ var n = Number(v); return isFinite(n) ? n : 0; }\n"
            + self._grab(src, "toDate") + "\n"
            + self._grab(src, "destroyInOf") + "\n"
            "var future = Date.now() / 1000 + 3600;\n"
            "console.log(JSON.stringify({"
            "cfgZero: destroyInOf({}),"
            "future: destroyInOf({destroy_at: future}) > 3500,"
            "serverLeft: destroyInOf({destroy_in_seconds: 60}) > 50"
            "}));"
        )
        proc = subprocess.run(["node", "-e", script], capture_output=True, text=True,
                              encoding="utf-8", check=True, timeout=15)
        out = json.loads(proc.stdout)
        self.assertIsNone(out["cfgZero"], out)
        self.assertTrue(out["future"], out)
        self.assertTrue(out["serverLeft"], out)


class EmbeddedOverlayTests(unittest.TestCase):
    """嵌套 iframe（设置弹窗 → 简洁页 → 云端 GPU 页）里的确认框 / 轻提示要按真实视口居中。

    回归：xgy iframe 被按内容撑到 2778px 高，position:fixed 的 .cdlg-mask 以 iframe
    视口（=整页高度）居中，点「关机」后确认框落在页面中段；用户滚过去才看到弹窗，
    此时远端 GPU 卡片已经滚出视野。现在同源顶层窗口有实现就委托顶层。"""

    ROOT = pathlib.Path(__file__).resolve().parents[1]

    def test_dialog_delegates_to_top_window(self):
        src = (self.ROOT / "static" / "js" / "canvas-dialog.js").read_text(encoding="utf-8")
        assert "function hostApi(name)" in src
        assert "hostApi('siteConfirm')" in src and "hostApi('siteChoose')" in src \
            and "hostApi('sitePrompt')" in src
        assert "window.top.location.origin === window.location.origin" in src

    def test_toast_delegates_to_top_window(self):
        src = (self.ROOT / "static" / "js" / "lib" / "dom.js").read_text(encoding="utf-8")
        assert "window.top.TingyinDOM.toast" in src and "window.top.TingyinDOM.toast !== toast" in src

    def test_shutdown_confirm_carries_instance_context(self):
        src = (self.ROOT / "static" / "js" / "xiangongyun.js").read_text(encoding="utf-8")
        assert "function instNote(j)" in src
        assert "note: instNote(curJob)" in src and "note: instNote(job())" in src
        assert "当前远端 GPU：" in src

    def test_settings_embed_jump_bar(self):
        html = (self.ROOT / "static" / "comfy-simple.html").read_text(encoding="utf-8")
        css = (self.ROOT / "static" / "css" / "comfy-simple.css").read_text(encoding="utf-8")
        assert 'class="cs-jump"' in html and 'href="#cloud-gpu"' in html
        assert 'html[data-embed="1"] .cs-jump' in css and "position: sticky" in css


    def test_comfy_endpoints_open_in_new_tab_not_embed_layer(self):
        """端点列表不再用页内 iframe 弹层（内嵌打开体验差），改新标签页打开同源鉴权代理。"""
        js = (self.ROOT / "static" / "js" / "comfy-endpoints.js").read_text(encoding="utf-8")
        css = (self.ROOT / "static" / "css" / "channels.css").read_text(encoding="utf-8")
        assert "openEmbed" not in js and "ce-embed-layer" not in js
        assert 'target="_blank" rel="noopener"' in js and "r.embed_url" in js
        assert "新标签页打开" in js and "内嵌打开" not in js
        assert ".ce-embed-layer" not in css

    def test_xgy_instance_rows_link_to_console(self):
        store = (self.ROOT / "app" / "xgy_store.py").read_text(encoding="utf-8")
        js = (self.ROOT / "static" / "js" / "xiangongyun.js").read_text(encoding="utf-8")
        css = (self.ROOT / "static" / "css" / "xiangongyun.css").read_text(encoding="utf-8")
        assert "console/instance" in store and '"console_instances"' in store
        assert "console_instances" in js and "xgy-inst-link" in js
        assert "仙宫云控制台" in js
        # 上游 web_url 是 80 端口容器映射，打不开画布；行内不再用它当「实例地址」
        assert "r.web_url" not in js and "r && r.web_url" not in js
        assert "实例地址 ↗" not in js
        assert ".xgy-inst-link" in css
        assert "var consoleLinkHtml" in js and "consoleLinkHtml" in js

    def test_xgy_grab_success_auto_collapses_and_instance_row_actions(self):
        """抢到卡就绪后告知并自动收起；实例详情卡移到上方现有实例区，实例行只留控制台入口。"""
        js = (self.ROOT / "static" / "js" / "xiangongyun.js").read_text(encoding="utf-8")
        html = (self.ROOT / "static" / "xiangongyun.html").read_text(encoding="utf-8")
        assert "function noteGrabReady(" in js and "grabSuccessId" in js
        assert "state.grabManualExpanded = false;" in js
        assert "抢卡部署已自动收起" in js or "已抢到卡" in js
        # 部署详情卡：上方现有实例区有挂载点，运行后渲染到那里，抢卡区不再重复挂运行卡
        assert 'id="xgyInstJob"' in html
        assert "var instHost = $('xgyInstJob');" in js
        assert "var host = (upTop && instHost) ? instHost : grabHost;" in js
        assert "if (otherHost) otherHost.innerHTML = '';" in js
        # 本地已有画布：不再给远端画布/ComfyUI 链接，实例行只留控制台入口
        assert "打开画布" not in js and "打开远端画布" not in js and "打开远端 ComfyUI" not in js
        assert "jobCanvasUrl" not in js
        row = js[js.index("var extra = extraText(r, ["):js.index("+ (extra ? '<span class=\"xgy-row-sub\">'")]
        assert "consoleLinkHtml" in row and 'data-act="destroy"' not in row

    def test_xgy_hides_destroyed_job_card_and_dead_links(self):
        """已销毁的实例（phase=done/destroyed）不再常驻在一键抢卡部署区，也不展示失效远端按钮。"""
        js = (self.ROOT / "static" / "js" / "xiangongyun.js").read_text(encoding="utf-8")
        assert "function isDestroyedJob(" in js
        assert "function visibleJob(" in js
        assert "var j = visibleJob();" in js
        assert "var hasLiveInst = !!j.instance_id && TERMINAL.indexOf(phase) < 0;" in js
        modern = (self.ROOT / "bundled-extensions" / "ui-theme" / "static" / "js" / "ui-modern.js").read_text(encoding="utf-8")
        assert "XGY_SHOW_PHASES" in modern

    def test_xgy_notify_channels_are_added_on_demand(self):
        """通知渠道默认关闭收起，不把 4 张大表单全堆在界面上；按类型选择添加/移除。"""
        html = (self.ROOT / "static" / "xiangongyun.html").read_text(encoding="utf-8")
        js = (self.ROOT / "static" / "js" / "xiangongyun.js").read_text(encoding="utf-8")
        assert 'id="xgyNotifyAddType"' in html and 'data-act="notify-add"' in html
        assert "function channelConfigured(" in js and "function initNotifyAdded(" in js
        assert "data-act=\"notify-remove\"" in js
        assert "当前未开启任何通知渠道" in js

    def test_xgy_instances_promoted_and_hides_grab_when_live(self):
        """现有实例置顶在抢卡部署之前、进页自动拉取；有活实例时默认收起抢卡表单。"""
        html = (self.ROOT / "static" / "xiangongyun.html").read_text(encoding="utf-8")
        js = (self.ROOT / "static" / "js" / "xiangongyun.js").read_text(encoding="utf-8")
        assert html.index('id="xgyInstancesSec"') < html.index('id="xgyGrabSec"')
        assert 'id="xgyGrabFormBody"' in html and 'id="xgyGrabCollapsedTip"' in html
        assert "function existingInstanceCount(" in js and "function syncGrabVisibility(" in js
        assert "loadInstances(null, true)" in js and 'act === \'toggle-grab-form\'' in js

    def test_xgy_config_failure_still_exposes_token_config(self):
        """GET /config 失败 ≠ 没有令牌配置：失败态必须仍能贴令牌保存，并写明失败原因。

        2026-12-26 云端截图「仙宫云现有实例 · 未配置令牌」但整页没有令牌输入框：
        旧 renderStatusCard 在 state.config === null 时只给「重新读取」，加上
        loadConfig 把任何渲染异常也都吞成「没读到配置」，用户看到的就是令牌配置消失。
        """
        js = (self.ROOT / "static" / "js" / "xiangongyun.js").read_text(encoding="utf-8")
        css = (self.ROOT / "static" / "css" / "xiangongyun.css").read_text(encoding="utf-8")
        assert "configError: ''," in js and "function configErrorText(" in js
        # 失败卡：原因印在卡上（收掉网关 HTML）、仍带令牌输入行与访问令牌页入口
        i = js.index("云端 GPU 配置没读到")
        seg = js[i:js.index("if (!cfg.has_token) {", i)]
        assert "configErrorText()" in js and "xgy-err-reason" in seg
        assert "tokenRowHtml(true)" in seg and "reload-config" in seg
        assert "访问令牌页" in seg and "保存令牌走另一个接口" in seg
        # 读配置失败和渲染异常分开：取成功才进逐格 try/catch，单格出错不再清空 config
        li = js.index("async function loadConfig(")
        lseg = js[li:js.index("async function refreshStatus(", li)]
        assert "return false;" in lseg and "return true;" in lseg
        assert "console.error('[xgy] '" in lseg
        assert "attempt < 2" in lseg and "loadConfig(false, attempt + 1)" in lseg
        assert "state.config = null;" in lseg
        # 没读到配置时实例区不再误标「未配置令牌」
        ii = js.index("async function loadInstances(")
        iseg = js[ii:js.index("updateInstBadge('未配置令牌'", ii)]
        assert "配置未读到" in iseg and "if (!state.config) {" in iseg
        # 保存令牌后仍读不到配置要明说
        assert "令牌已保存，但配置接口仍没读到" in js
        assert ".xgy-err-reason" in css


if __name__ == "__main__":
    unittest.main()
