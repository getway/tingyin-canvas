# -*- coding: utf-8 -*-
"""可灵 Kling 厂商插件：mock 厂商全链回归（未用真实 AK/SK 实测）。

链路：随包种子安装 → 向导连接测试（JWT 验签）→ 向导添加渠道选模型 /
目录采纳 → 提交 → 轮询 → 回填成片 urls；失败路径必须是人话。

mock 厂商按公开契约回话：POST /v1/videos/text2video|image2video，
GET 同路径/{task_id} 轮询，响应 code/message/data.task_id/
data.task_status(submitted/processing/succeed/failed)/
data.task_result.videos[].url；鉴权验 HS256 JWT（iss=AK，exp/nbf 窗口）。

运行：python -m unittest tests.test_vendor_kling
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
if not os.environ.get("SIMPLE_DATA_DIR"):
    _TEMP = Path(tempfile.mkdtemp(prefix="vendor_kling_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_TEMP / "logs")

from app import (bundled_plugins, config, media, model_protocol,  # noqa: E402
                 provider_store, tasks_provider, vendor_catalog)

AK = "ak-demo-kling"
SK = "demo-kling-secret-key"
FAKE_KEY = f"{AK}:{SK}"          # Key 框口径：AK:SK 一串


def _b64decode(segment: str) -> bytes:
    return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))


class _KlingMock(BaseHTTPRequestHandler):
    """假可灵：先验 JWT，再按契约回话；请求与 claims 都记下来供断言。"""

    def log_message(self, *args):  # noqa: D102 - 测试输出别刷屏
        pass

    def _send_json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _auth_ok(self) -> bool:
        header = str(self.headers.get("Authorization") or "")
        token = header[len("Bearer "):] if header.startswith("Bearer ") else ""
        parts = token.split(".")
        if len(parts) != 3:
            return False
        head, body, sig = parts
        expect = base64.urlsafe_b64encode(
            hmac.new(SK.encode(), f"{head}.{body}".encode(),
                     hashlib.sha256).digest()).rstrip(b"=").decode("ascii")
        if not hmac.compare_digest(sig, expect):
            return False
        try:
            claims = json.loads(_b64decode(body))
            alg = json.loads(_b64decode(head)).get("alg")
        except (ValueError, UnicodeDecodeError):
            return False
        self.server.claims.append({**claims, "alg": alg})
        now = int(time.time())
        return (alg == "HS256" and claims.get("iss") == AK
                and int(claims.get("nbf") or 0) <= now < int(claims.get("exp") or 0))

    def _handle(self, method: str) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw) if raw else {}
        except ValueError:
            body = {}
        self.server.requests.append(
            {"method": method, "path": self.path, "body": body})
        if not self._auth_ok():
            self._send_json(401, {"code": 1002,
                                  "message": "Authentication failed (mock)"})
            return
        path = self.path.split("?", 1)[0]
        if method == "GET" and path == "/v1/videos/text2video":
            # 连接测试的只读探测：任务列表
            self._send_json(200, {"code": 0, "message": "SUCCEED", "data": []})
            return
        if method == "POST" and path in ("/v1/videos/text2video",
                                         "/v1/videos/image2video"):
            kind = "t2v" if path.endswith("text2video") else "i2v"
            prompt = str(body.get("prompt") or "")
            if "FAIL_SUBMIT" in prompt:
                self._send_json(400, {"code": 1201,
                                      "message": "prompt 含敏感内容（mock）"})
                return
            if kind == "i2v" and not str(body.get("image") or "").strip():
                self._send_json(400, {"code": 1201,
                                      "message": "image 不能为空（mock）"})
                return
            task_id = f"task-{kind}-{len(self.server.tasks) + 1}"
            self.server.tasks[task_id] = {"kind": kind, "prompt": prompt,
                                          "polls": 0}
            self._send_json(200, {"code": 0, "message": "SUCCEED", "data": {
                "task_id": task_id, "task_status": "submitted"}})
            return
        if method == "GET" and path.startswith("/v1/videos/"):
            task_id = path.rsplit("/", 1)[-1]
            task = self.server.tasks.get(task_id)
            if task is None:
                self._send_json(404, {"code": 1404,
                                      "message": "task not found (mock)"})
                return
            task["polls"] += 1
            if "FAIL_TASK" in task["prompt"]:
                self._send_json(200, {"code": 0, "message": "SUCCEED", "data": {
                    "task_id": task_id, "task_status": "failed",
                    "task_status_msg": "生成失败：内容审核未通过（mock）"}})
                return
            if task["polls"] < 2:
                self._send_json(200, {"code": 0, "message": "SUCCEED", "data": {
                    "task_id": task_id, "task_status": "processing"}})
                return
            url = f"https://cdn.example/kling-{task['kind']}.mp4"
            self._send_json(200, {"code": 0, "message": "SUCCEED", "data": {
                "task_id": task_id, "task_status": "succeed",
                "task_result": {"videos": [{"id": "v1", "url": url,
                                            "duration": "5"}]}}})
            return
        self._send_json(404, {"code": 1404, "message": "not found (mock)"})

    def do_GET(self):  # noqa: N802
        self._handle("GET")

    def do_POST(self):  # noqa: N802
        self._handle("POST")


def _wipe() -> None:
    f = config.DATA_DIR / "providers.json"
    if f.is_file():
        f.unlink()
    secrets = config.DATA_DIR / "secrets"
    if secrets.is_dir():
        shutil.rmtree(secrets, ignore_errors=True)


class Base(unittest.TestCase):
    def setUp(self) -> None:
        config.ensure_dirs()
        _wipe()
        bundled_plugins.seed()          # 随包种子安装（含 official.vendor-kling.zip）
        from app import channel_plugins
        for rec in channel_plugins.read_registry().get("plugins") or []:
            pid = str(rec.get("id") or "")
            if pid.startswith("official.vendor-") and not rec.get("enabled"):
                channel_plugins.patch(pid, enabled=True, removed=False)
        vendor_catalog.reset_plugin_cache()
        model_protocol.reset_plugin_cache()
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _KlingMock)
        self.server.requests = []
        self.server.claims = []
        self.server.tasks = {}
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        _wipe()

    def commit(self, models, key=FAKE_KEY):
        return self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "kling", "label": "可灵 Kling", "key": key,
            "base": self.base, "models": models})

    def run_model(self, model_id, ctx):
        provider = provider_store.provider_of("kling")
        model = provider_store.model_of(model_id)
        self.assertIsNotNone(model, model_id)
        return model_protocol.run(provider, model, ctx,
                                  key=provider_store.key_of(provider),
                                  sleep=lambda s: None)

    def posts(self, suffix):
        return [r for r in self.server.requests
                if r["method"] == "POST" and r["path"].endswith(suffix)]


class PresetTests(Base):
    def test_seeded_sites_auth_probe_and_models(self):
        vendor = vendor_catalog.get("kling") or {}
        self.assertTrue(vendor, "种子安装后厂商下拉应有可灵")
        self.assertEqual([s["base"] for s in vendor["sites"]],
                         ["https://api-beijing.klingai.com",
                          "https://api-singapore.klingai.com"])
        self.assertEqual((vendor.get("auth") or {}).get("mode"), "jwt-aksk")
        self.assertEqual(vendor["probe_path"], "/v1/videos/text2video")
        self.assertEqual(vendor["domains"], ["video"])
        names = {m["name"]: m["protocol"] for m in vendor["models"]}
        self.assertEqual(names["kling-v2-1"], "kling-v2-1-t2v")
        self.assertEqual(names["kling-v2-1-i2v"], "kling-v2-1-i2v")
        self.assertEqual(len(names), 8)
        library = model_protocol.library()
        for cname in ("kling-t2v", "kling-i2v", "kling-v2-1-t2v",
                      "kling-v2-1-i2v"):
            self.assertIn(cname, library)
        i2v = library["kling-v2-1-i2v"]["protocol"]
        self.assertEqual(i2v["submit"]["path"], "/v1/videos/image2video")
        self.assertEqual(i2v["submit"]["refsMode"], "base64")
        self.assertEqual(i2v["poll"]["path"],
                         "/v1/videos/image2video/{{task_id}}")
        self.assertEqual(i2v["response"]["taskId"], "data.task_id")
        self.assertEqual(i2v["response"]["urls"],
                         "data.task_result.videos[].url")
        self.assertEqual(i2v["response"]["status"]["success"], ["succeed"])


class WizardTests(Base):
    def test_connection_test_verifies_jwt(self):
        res = self.client.post("/api/provider-wizard/test", json={
            "vendor_id": "kling", "key": FAKE_KEY, "base": self.base})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertTrue(res.json()["ok"], res.text)
        # mock 真验了签：iss=AK、HS256、exp 比 nbf 晚 1805s（30 分钟 + 5 秒容差）
        self.assertTrue(self.server.claims)
        claim = self.server.claims[-1]
        self.assertEqual(claim["iss"], AK)
        self.assertEqual(claim["alg"], "HS256")
        self.assertEqual(int(claim["exp"]) - int(claim["nbf"]), 1805)

    def test_connection_test_wrong_sk_is_human(self):
        res = self.client.post("/api/provider-wizard/test", json={
            "vendor_id": "kling", "key": f"{AK}:wrong-secret",
            "base": self.base})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertFalse(body["ok"], body)
        self.assertIn("401", body["reason"])
        self.assertIn("Key", body["reason"])
        self.assertNotIn("wrong-secret", body["reason"])

    def test_bad_aksk_format_is_human_at_engine_level(self):
        # AK:SK 格式错时连接测试回人话结论，不许穿透路由变 500。
        provider = {"base": self.base, "auth": {"mode": "jwt-aksk"}}
        res = model_protocol.probe(provider, "/v1/videos/text2video",
                                   "GET", "only-ak-no-colon")
        self.assertFalse(res["ok"])
        self.assertIn("AK:SK", res["reason"])

    def test_commit_without_key_rejected(self):
        res = self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "kling", "base": self.base,
            "models": [{"name": "kling-v2-1", "capability": "video"}]})
        self.assertEqual(res.status_code, 400, res.text)
        self.assertIn("Key", res.json()["detail"])
        self.assertIsNone(provider_store.provider_of("kling"))

    def test_commit_t2v_and_i2v_keep_split_contracts(self):
        res = self.commit([
            {"name": "kling-v2-1", "capability": "video"},
            {"name": "kling-v2-1-i2v", "capability": "video"},
        ])
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["count"], 2, res.text)
        provider = provider_store.provider_of("kling") or {}
        self.assertEqual((provider.get("auth") or {}).get("mode"), "jwt-aksk")
        self.assertEqual(provider_store.key_of(provider), FAKE_KEY)
        t2v = provider_store.model_of("kling/kling-v2-1") or {}
        i2v = provider_store.model_of("kling/kling-v2-1-i2v") or {}
        self.assertEqual(t2v["protocol"]["submit"]["path"],
                         "/v1/videos/text2video")
        self.assertEqual(t2v["protocol"]["poll"]["path"],
                         "/v1/videos/text2video/{{task_id}}")
        self.assertEqual(i2v["protocol"]["submit"]["path"],
                         "/v1/videos/image2video")
        self.assertEqual(i2v["protocol"]["poll"]["path"],
                         "/v1/videos/image2video/{{task_id}}")
        # 图生条目名带 -i2v 后缀，但发给上游的 model_name 仍是真型号名
        self.assertEqual(i2v["protocol"]["submit"]["body"]["model_name"],
                         "kling-v2-1")
        ops = (i2v.get("capabilities") or {}).get("ops") or []
        self.assertIn("video.i2v", ops)
        self.assertIn("video.flf2v", ops)

    def test_adopt_i2v_keeps_contract(self):
        res = self.commit([{"name": "kling-v2-1", "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        provider_store.record_catalog("kling", ["kling-v1-6-i2v"],
                                      source="remote")
        out = self.client.post("/api/model-providers/kling/catalog/adopt",
                               json={"names": ["kling-v1-6-i2v"],
                                     "apply": True})
        self.assertEqual(out.status_code, 200, out.text)
        self.assertEqual(out.json()["failed"], [], out.text)
        row = provider_store.model_of("kling/kling-v1-6-i2v") or {}
        self.assertEqual(row["protocol"]["submit"]["path"],
                         "/v1/videos/image2video")
        self.assertEqual(row["protocol"]["submit"]["body"]["model_name"],
                         "kling-v1-6")

    def test_handfilled_new_model_defaults_to_t2v_contract(self):
        res = self.commit([{"name": "kling-v9-9-test",
                            "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        row = provider_store.model_of("kling/kling-v9-9-test") or {}
        self.assertEqual(row["protocol"]["submit"]["path"],
                         "/v1/videos/text2video")
        # 手填型号名烤进 model_name（starter_contract 口径）
        self.assertEqual(row["protocol"]["submit"]["body"]["model_name"],
                         "kling-v9-9-test")


class GenerationTests(Base):
    def test_t2v_submit_poll_and_urls(self):
        res = self.commit([{"name": "kling-v2-1", "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        out = self.run_model("kling/kling-v2-1", {
            "prompt": "海边日落，镜头缓推",
            "params": {"duration": "10", "mode": "pro",
                       "aspect_ratio": "9:16", "negative_prompt": "模糊",
                       "cfg_scale": 0.5},
            "refs": {"images": [], "videos": [], "audios": []},
        })
        self.assertEqual(out["state"], "finished", out)
        self.assertEqual(out["urls"], ["https://cdn.example/kling-t2v.mp4"])
        posts = self.posts("/v1/videos/text2video")
        self.assertEqual(len(posts), 1)
        body = posts[0]["body"]
        self.assertEqual(body["model_name"], "kling-v2-1")
        self.assertEqual(body["duration"], "10")       # 字符串，不是数字
        self.assertIsInstance(body["duration"], str)
        self.assertEqual(body["mode"], "pro")
        self.assertEqual(body["aspect_ratio"], "9:16")
        self.assertEqual(body["negative_prompt"], "模糊")
        self.assertEqual(body["cfg_scale"], 0.5)
        polls = [r for r in self.server.requests if r["method"] == "GET"
                 and r["path"].startswith("/v1/videos/text2video/task-")]
        self.assertGreaterEqual(len(polls), 2)          # processing → succeed
        # 每次请求都带了能验过的 JWT
        self.assertEqual(len(self.server.claims),
                         len(self.server.requests))

    def test_i2v_first_last_frame_submit_poll_and_urls(self):
        res = self.commit([{"name": "kling-v2-1-i2v",
                            "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        out = self.run_model("kling/kling-v2-1-i2v", {
            "prompt": "人物转身微笑",
            "params": {"duration": "5", "mode": "std"},
            "refs": {"images": ["https://cdn.example/first.png",
                                "https://cdn.example/last.png"],
                     "videos": [], "audios": []},
        })
        self.assertEqual(out["state"], "finished", out)
        self.assertEqual(out["urls"], ["https://cdn.example/kling-i2v.mp4"])
        posts = self.posts("/v1/videos/image2video")
        self.assertEqual(len(posts), 1)
        body = posts[0]["body"]
        self.assertEqual(body["model_name"], "kling-v2-1")
        self.assertEqual(body["image"], "https://cdn.example/first.png")
        self.assertEqual(body["image_tail"], "https://cdn.example/last.png")
        self.assertNotIn("aspect_ratio", body)          # 图生画幅由首帧定
        polls = [r for r in self.server.requests if r["method"] == "GET"
                 and r["path"].startswith("/v1/videos/image2video/task-")]
        self.assertGreaterEqual(len(polls), 2)

    def test_i2v_local_first_frame_inlined_base64_tail_omitted(self):
        res = self.commit([{"name": "kling-v1-6-i2v",
                            "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        provider = provider_store.provider_of("kling")
        model = provider_store.model_of("kling/kling-v1-6-i2v")
        from PIL import Image
        path = Path(tempfile.mkdtemp(prefix="kling_ref_")) / "first.png"
        Image.new("RGB", (64, 64), (40, 80, 160)).save(path)
        with mock.patch.object(media, "resolve_ref", lambda _ref: path):
            req = model_protocol.build(provider, model, {
                "prompt": "动起来", "params": {"duration": "5"},
                "refs": {"images": ["/assets/input/first.png"],
                         "videos": [], "audios": []},
            }, FAKE_KEY)
        # 本地图内联成 data URL；只挂一张时 image_tail 整字段省略
        self.assertTrue(req["json"]["image"].startswith("data:image/"),
                        req["json"]["image"][:60])
        self.assertIn(";base64,", req["json"]["image"])
        self.assertNotIn("image_tail", req["json"])
        self.assertTrue(req["headers"]["Authorization"].startswith("Bearer "))

    def test_task_result_fills_back_videos(self):
        """走任务执行器：成片 urls 回填到任务 result.videos。"""
        res = self.commit([{"name": "kling-v2-1", "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        updates = []

        def update(task_id, **kw):
            updates.append(kw)

        with mock.patch.object(model_protocol.time, "sleep",
                               lambda s: None), \
                mock.patch.object(
                    tasks_provider.external_api, "download",
                    lambda url: ("kling-out.mp4",
                                 "/assets/output/kling-out.mp4")):
            tasks_provider.run("task-local-1", {
                "prompt": "云海翻涌", "provider_id": "kling",
                "params": {"model": "kling/kling-v2-1",
                           "upstream_model": "kling-v2-1",
                           "values": {"duration": "5", "mode": "std",
                                      "aspect_ratio": "16:9"},
                           "images": []},
                "refs": {"images": [], "videos": [], "audios": []},
            }, update=update, cancel_requested=lambda task_id: False)
        final = [u for u in updates if u.get("status") == "succeeded"]
        self.assertTrue(final, updates)
        result = final[-1]["result"]
        self.assertEqual(result["videos"], ["/assets/output/kling-out.mp4"])
        self.assertTrue(result["remote_task_id"].startswith("task-t2v-"))


class FailureTests(Base):
    def test_submit_rejected_is_human(self):
        res = self.commit([{"name": "kling-v2-1", "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        with self.assertRaises(model_protocol.ProtocolError) as raised:
            self.run_model("kling/kling-v2-1", {
                "prompt": "FAIL_SUBMIT", "params": {"duration": "5"},
                "refs": {"images": [], "videos": [], "audios": []},
            })
        message = str(raised.exception)
        self.assertIn("1201", message)
        self.assertIn("敏感内容", message)
        self.assertNotIn(SK, message)

    def test_task_failed_reports_status_msg(self):
        res = self.commit([{"name": "kling-v2-1", "capability": "video"}])
        self.assertEqual(res.status_code, 200, res.text)
        out = self.run_model("kling/kling-v2-1", {
            "prompt": "FAIL_TASK", "params": {"duration": "5"},
            "refs": {"images": [], "videos": [], "audios": []},
        })
        self.assertEqual(out["state"], "failed", out)
        self.assertIn("内容审核未通过", out["message"])
        self.assertEqual(out["urls"], [])


if __name__ == "__main__":
    unittest.main()
