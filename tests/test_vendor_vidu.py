# -*- coding: utf-8 -*-
"""Vidu 厂商插件 mock 全链：添加渠道 → 选模型 → 连接测试 → 提交 → 轮询 → 回填。

上游是本机起的假 Vidu（按公开契约 platform.vidu.com 的形状回话），不发真实
请求、不需要真实 Key。重点钉三件事：鉴权头是 ``Authorization: Token <key>``
（不是 Bearer）、四种模式各打各的端点且图生/首尾帧参考图走 base64 内联、
失败原因翻成人话且不漏 Key。

运行：python -m unittest tests.test_vendor_vidu
"""
from __future__ import annotations

import base64
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
if not os.environ.get("SIMPLE_DATA_DIR"):
    _TEMP = Path(tempfile.mkdtemp(prefix="vendor_vidu_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_TEMP / "logs")

from app import (bundled_plugins, config, model_protocol, plugin_spec,  # noqa: E402
                 provider_store, tasks_provider, vendor_catalog)

FAKE_KEY = "vidu-" + "demo-secret-123456"
PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=")
MP4_BYTES = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64


class FakeVidu:
    """假 Vidu 上游：记录每一次请求，按开关决定成功 / 失败形状。"""

    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.polls = 0
        self.fail = ""            # "" | "submit400" | "taskfailed"
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # 测试输出别被访问日志淹了
                pass

            def _send(self, status, payload, ctype="application/json"):
                body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _record(self, body=b""):
                outer.requests.append({
                    "method": self.command, "path": self.path,
                    "auth": self.headers.get("Authorization") or "",
                    "json": json.loads(body) if body else None,
                })

            def _authed(self) -> bool:
                return (self.headers.get("Authorization") or "") == f"Token {FAKE_KEY}"

            def do_GET(self):
                self._record()
                if self.path == "/files/out.mp4":
                    return self._send(200, MP4_BYTES, "video/mp4")
                if not self._authed():
                    return self._send(401, {"err_code": "Unauthorized",
                                            "message": "invalid api key"})
                if self.path == "/":
                    return self._send(200, {"ok": True})
                if self.path == "/ent/v2/tasks/task-123/creations":
                    outer.polls += 1
                    if outer.fail == "taskfailed":
                        return self._send(200, {"id": "task-123", "state": "failed",
                                                "creations": [],
                                                "err_code": "ContentFiltered"})
                    if outer.polls < 2:
                        return self._send(200, {"id": "task-123", "state": "processing",
                                                "creations": [], "err_code": ""})
                    return self._send(200, {
                        "id": "task-123", "state": "success", "err_code": "",
                        "creations": [{"url": f"{outer.base}/files/out.mp4"}]})
                return self._send(404, {"err_code": "NotFound", "message": "no such path"})

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                self._record(body)
                if not self._authed():
                    return self._send(401, {"err_code": "Unauthorized",
                                            "message": "invalid api key"})
                if outer.fail == "submit400":
                    return self._send(400, {"err_code": "InvalidParameter",
                                            "message": "duration out of range"})
                if self.path.startswith("/ent/v2/"):
                    return self._send(200, {"id": "task-123", "state": "created",
                                            "creations": [], "err_code": ""})
                return self._send(404, {"err_code": "NotFound", "message": "no such path"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def reset(self):
        self.requests.clear()
        self.polls = 0
        self.fail = ""

    def posts(self, path_part=""):
        return [r for r in self.requests
                if r["method"] == "POST" and path_part in r["path"]]


def _wipe() -> None:
    f = config.DATA_DIR / "providers.json"
    if f.is_file():
        f.unlink()
    secrets = config.DATA_DIR / "secrets"
    if secrets.is_dir():
        shutil.rmtree(secrets, ignore_errors=True)


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.upstream = FakeVidu().start()

    @classmethod
    def tearDownClass(cls):
        cls.upstream.stop()

    def setUp(self) -> None:
        config.ensure_dirs()
        _wipe()
        self.upstream.reset()
        bundled_plugins.seed()          # 随包种子安装（含 official.vendor-vidu）
        from app import channel_plugins
        for rec in channel_plugins.read_registry().get("plugins") or []:
            if rec.get("id") == "official.vendor-vidu" and not rec.get("enabled"):
                channel_plugins.patch(rec["id"], enabled=True, removed=False)
        vendor_catalog.reset_plugin_cache()
        model_protocol.reset_plugin_cache()
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self) -> None:
        _wipe()

    def commit(self, names, key=FAKE_KEY):
        return self.client.post("/api/provider-wizard/commit", json={
            "vendor_id": "vidu", "key": key, "base": self.upstream.base,
            "models": [{"name": n, "capability": "video"} for n in names]})

    def defaults_of(self, model_id):
        """模拟前端参数面板：把声明默认值随提交一起发。"""
        row = provider_store.model_of(model_id) or {}
        return {k: d.get("default") for k, d in (row.get("params") or {}).items()
                if isinstance(d, dict) and d.get("default") not in (None, "")}


class PresetTests(Base):
    def test_seeded_preset_and_contracts(self):
        vendor = vendor_catalog.get("vidu") or {}
        self.assertTrue(vendor, "种子安装后厂商下拉里应有 vidu")
        self.assertEqual(vendor["sites"][0]["base"], "https://api.vidu.com")
        self.assertEqual(vendor["probe_path"], "/")
        self.assertEqual(vendor["domains"], ["video"])
        self.assertEqual(vendor["auth"]["mode"], "header")
        self.assertEqual(vendor["auth"]["header"], "Authorization")
        self.assertEqual(vendor["auth"]["prefix"], "Token ")
        names = [m["name"] for m in vendor["models"]]
        self.assertEqual(len(names), 20)   # 5 型号 × 4 模式
        for real in ("viduq3-pro", "viduq3-turbo", "viduq2", "viduq1", "vidu2.0"):
            for suffix in ("", "-i2v", "-flf2v", "-r2v"):
                self.assertIn(real + suffix, names)
        library = model_protocol.library()
        for cid, path in (("vidu-text2video", "/ent/v2/text2video"),
                          ("vidu-img2video", "/ent/v2/img2video"),
                          ("vidu-start-end2video", "/ent/v2/start-end2video"),
                          ("vidu-reference2video", "/ent/v2/reference2video")):
            self.assertIn(cid, library)
            proto = library[cid]["protocol"]
            self.assertEqual(proto["submit"]["path"], path, cid)
            self.assertEqual(proto["poll"]["path"],
                             "/ent/v2/tasks/{{task_id}}/creations", cid)
            self.assertEqual(proto["response"]["taskId"], "id", cid)
            self.assertEqual(proto["response"]["urls"], "creations[].url", cid)
            self.assertEqual(proto["response"]["error"], "err_code", cid)
            self.assertEqual(proto["response"]["status"]["path"], "state", cid)
        for cid in ("vidu-img2video", "vidu-start-end2video", "vidu-reference2video"):
            self.assertEqual(library[cid]["protocol"]["submit"]["refsMode"], "base64", cid)
        params = model_protocol.params_of("vidu-text2video")
        self.assertEqual([o["value"] for o in params["resolution"]["options"]],
                         ["540p", "720p", "1080p"])
        self.assertEqual(len(params["upstream_model"]["options"]), 5)

    def test_bundled_zip_and_unverified_note(self):
        archive = ROOT / "desktop/bundled-plugins/official.vendor-vidu.zip"
        self.assertTrue(archive.is_file(), "随包 zip 没打")
        _mf, _sha, summary = plugin_spec.inspect_zip(archive)
        self.assertEqual(summary["vendor"], "vidu")
        self.assertEqual(summary["contracts"], 4)
        self.assertEqual(summary["models"], 20)
        readme = (ROOT / "examples/plugins/vendor-vidu/README.md").read_text(encoding="utf-8")
        self.assertIn("未真机实测", readme)
        self.assertIn("Token", readme)


class WizardChainTests(Base):
    def test_connection_test_uses_token_prefix(self):
        res = self.client.post("/api/provider-wizard/test", json={
            "vendor_id": "vidu", "key": FAKE_KEY, "base": self.upstream.base})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertTrue(res.json()["ok"], res.text)
        probe = [r for r in self.upstream.requests if r["method"] == "GET"]
        self.assertTrue(probe)
        self.assertEqual(probe[-1]["auth"], f"Token {FAKE_KEY}")
        self.assertNotIn("Bearer", probe[-1]["auth"])

    def test_commit_select_models_keeps_mode_contracts(self):
        names = ["viduq3-pro", "viduq3-pro-i2v", "viduq3-pro-flf2v",
                 "viduq3-pro-r2v", "viduq2-i2v"]
        res = self.commit(names)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["count"], len(names))
        provider = provider_store.provider_of("vidu") or {}
        self.assertEqual((provider.get("auth") or {}).get("prefix"), "Token ")
        expect = {
            "vidu/viduq3-pro": ("/ent/v2/text2video", "video.t2v", "viduq3-pro"),
            "vidu/viduq3-pro-i2v": ("/ent/v2/img2video", "video.i2v", "viduq3-pro"),
            "vidu/viduq3-pro-flf2v": ("/ent/v2/start-end2video", "video.flf2v", "viduq3-pro"),
            "vidu/viduq3-pro-r2v": ("/ent/v2/reference2video", "video.r2v", "viduq3-pro"),
            "vidu/viduq2-i2v": ("/ent/v2/img2video", "video.i2v", "viduq2"),
        }
        for mid, (path, op, upstream) in expect.items():
            row = provider_store.model_of(mid) or {}
            self.assertTrue(row, mid)
            self.assertEqual(row["protocol"]["submit"]["path"], path, mid)
            self.assertIn(op, (row.get("capabilities") or {}).get("ops") or [], mid)
            self.assertEqual(row["params"]["upstream_model"]["default"], upstream, mid)
        i2v = provider_store.model_of("vidu/viduq3-pro-i2v") or {}
        self.assertEqual(i2v["protocol"]["submit"]["refsMode"], "base64")


class GenerationChainTests(Base):
    def test_text2video_submit_poll_and_backfill(self):
        """全链：提交 → 轮询 processing→success → 成片下载回填本地资产。"""
        self.assertEqual(self.commit(["viduq3-pro"]).status_code, 200)
        updates = []
        orig_run = model_protocol.run
        request = {
            "prompt": "海边日落，镜头缓慢推进", "provider_id": "vidu",
            "params": {"model": "vidu/viduq3-pro", "upstream_model": "viduq3-pro",
                       "values": self.defaults_of("vidu/viduq3-pro"), "images": []},
            "refs": {"images": [], "videos": [], "audios": []},
        }
        with mock.patch.object(model_protocol, "run",
                               lambda *a, **k: orig_run(*a, sleep=lambda s: None, **k)):
            tasks_provider.run("task-vidu-1", request,
                               update=lambda tid, **kw: updates.append(kw),
                               cancel_requested=lambda tid: False)
        done = [u for u in updates if u.get("status") == "succeeded"]
        self.assertTrue(done, updates)
        result = done[-1]["result"]
        self.assertTrue(result["videos"], result)
        self.assertTrue(result["outputs"][0].startswith("/assets/output/"), result)
        saved = config.OUTPUT_DIR / Path(result["outputs"][0]).name
        self.assertEqual(saved.read_bytes(), MP4_BYTES)
        self.assertEqual(done[-1]["result"]["remote_task_id"], "task-123")

        submit = self.upstream.posts("/ent/v2/text2video")
        self.assertEqual(len(submit), 1)
        self.assertEqual(submit[0]["auth"], f"Token {FAKE_KEY}")
        body = submit[0]["json"]
        self.assertEqual(body["model"], "viduq3-pro")
        self.assertEqual(body["prompt"], "海边日落，镜头缓慢推进")
        self.assertEqual(body["duration"], 5)
        self.assertEqual(body["resolution"], "720p")
        self.assertEqual(body["aspect_ratio"], "16:9")
        self.assertEqual(body["movement_amplitude"], "auto")
        self.assertEqual(body["seed"], 0)
        for absent in ("images", "bgm", "audio"):
            self.assertNotIn(absent, body)   # 没填的字段整段省略，不发空值
        polls = [r for r in self.upstream.requests if "/creations" in r["path"]]
        self.assertGreaterEqual(len(polls), 2)   # processing → success
        self.assertTrue(all(r["auth"] == f"Token {FAKE_KEY}" for r in polls))

    def _run_mode(self, model_id, refs):
        provider = provider_store.provider_of("vidu") or {}
        row = provider_store.model_of(model_id) or {}
        ctx = {"prompt": "让画面动起来",
               "params": self.defaults_of(model_id),
               "refs": {"images": refs, "videos": [], "audios": []}}
        return model_protocol.run(provider, row, ctx, key=FAKE_KEY,
                                  sleep=lambda s: None)

    def test_image_modes_send_base64_refs(self):
        names = ["viduq3-pro-i2v", "viduq3-pro-flf2v", "viduq3-pro-r2v"]
        self.assertEqual(self.commit(names).status_code, 200)
        config.INPUT_DIR.mkdir(parents=True, exist_ok=True)
        (config.INPUT_DIR / "vidu-first.png").write_bytes(PNG_1PX)
        (config.INPUT_DIR / "vidu-last.png").write_bytes(PNG_1PX)
        data_uri = "data:image/png;base64," + base64.b64encode(PNG_1PX).decode()

        out = self._run_mode("vidu/viduq3-pro-i2v", ["/assets/input/vidu-first.png"])
        self.assertEqual(out["state"], "finished", out)
        body = self.upstream.posts("/ent/v2/img2video")[-1]["json"]
        self.assertEqual(body["model"], "viduq3-pro")
        self.assertEqual(len(body["images"]), 1)
        self.assertTrue(body["images"][0].startswith("data:image/png;base64,"), body)

        out = self._run_mode("vidu/viduq3-pro-flf2v",
                             ["/assets/input/vidu-first.png", data_uri])
        self.assertEqual(out["state"], "finished", out)
        body = self.upstream.posts("/ent/v2/start-end2video")[-1]["json"]
        self.assertEqual(len(body["images"]), 2)   # 首尾两张，顺序不乱
        self.assertTrue(body["images"][0].startswith("data:image/png;base64,"))
        self.assertEqual(body["images"][1], data_uri)

        out = self._run_mode("vidu/viduq3-pro-r2v", ["https://example.com/ref.png"])
        self.assertEqual(out["state"], "finished", out)
        body = self.upstream.posts("/ent/v2/reference2video")[-1]["json"]
        self.assertEqual(body["images"], ["https://example.com/ref.png"])  # 公网 URL 原样发


class FailureHumanTests(Base):
    def test_wrong_key_connection_test_is_human(self):
        res = self.client.post("/api/provider-wizard/test", json={
            "vendor_id": "vidu", "key": "wrong-key", "base": self.upstream.base})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertFalse(body["ok"], body)
        self.assertIn("401", body["reason"])
        self.assertIn("Key 不对", body["reason"])
        self.assertNotIn("wrong-key", body["reason"])

    def test_no_key_commit_rejected(self):
        res = self.commit(["viduq3-pro"], key="")
        self.assertEqual(res.status_code, 400, res.text)
        self.assertIn("Key", res.json()["detail"])
        self.assertIsNone(provider_store.provider_of("vidu"))

    def test_submit_400_is_human_and_scrubbed(self):
        self.assertEqual(self.commit(["viduq3-pro"]).status_code, 200)
        self.upstream.fail = "submit400"
        provider = provider_store.provider_of("vidu") or {}
        row = provider_store.model_of("vidu/viduq3-pro") or {}
        ctx = {"prompt": "x", "params": self.defaults_of("vidu/viduq3-pro"),
               "refs": {"images": [], "videos": [], "audios": []}}
        with self.assertRaises(model_protocol.ProtocolError) as caught:
            model_protocol.run(provider, row, ctx, key=FAKE_KEY, sleep=lambda s: None)
        message = str(caught.exception)
        self.assertIn("400", message)
        self.assertIn("请求参数被拒", message)
        self.assertIn("duration out of range", message)
        self.assertNotIn(FAKE_KEY, message)

    def test_task_failed_surfaces_err_code(self):
        self.assertEqual(self.commit(["viduq3-pro"]).status_code, 200)
        self.upstream.fail = "taskfailed"
        provider = provider_store.provider_of("vidu") or {}
        row = provider_store.model_of("vidu/viduq3-pro") or {}
        ctx = {"prompt": "x", "params": self.defaults_of("vidu/viduq3-pro"),
               "refs": {"images": [], "videos": [], "audios": []}}
        out = model_protocol.run(provider, row, ctx, key=FAKE_KEY, sleep=lambda s: None)
        self.assertEqual(out["state"], "failed", out)
        self.assertIn("ContentFiltered", out["message"])


if __name__ == "__main__":
    unittest.main()
