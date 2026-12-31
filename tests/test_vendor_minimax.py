# -*- coding: utf-8 -*-
"""MiniMax 海螺视频厂商插件回归：种子安装 → 添加 → 选模型 → 测试连接 →
提交 → 轮询 → retrieve 取下载链接 → 回填任务结果，全链 mock，不发真请求。

契约口径（公开文档，未真机实测）：
- v1 Hailuo：POST /v1/video_generation → task_id；
  GET /v1/query/video_generation?task_id= → status + file_id；
  GET /v1/files/retrieve?file_id= → file.download_url（download.mode=json-url）。
- v2 H3：POST /v2/video_generation（content 数组）→ task_id；
  GET /v2/query/video_generation/{task_id} → status / content.url。
- 双站：国内 api.minimaxi.com / 全球 api.minimax.io，Key 不互通；
  厂商 id 用 hailuo，不覆盖内置 MiniMax 对话预设（minimax）。

运行：python -m unittest tests.test_vendor_minimax
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
if not os.environ.get("SIMPLE_DATA_DIR"):
    _TEMP = Path(tempfile.mkdtemp(prefix="vendor_minimax_test_"))
    os.environ["SIMPLE_HOME"] = ""
    os.environ["SIMPLE_DATA_DIR"] = str(_TEMP / "data")
    os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP / "data" / "canvases")
    os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP / "assets")
    os.environ["SIMPLE_LOG_DIR"] = str(_TEMP / "logs")

from app import (bundled_plugins, config, model_protocol,  # noqa: E402
                 plugin_spec, provider_store, tasks_provider, vendor_catalog)

FAKE_KEY = "sk-" + "demo-minimax-secret-123456"
CN_BASE = "https://api.minimaxi.com"
INTL_BASE = "https://api.minimax.io"
DOWNLOAD_URL = "https://cdn.example/hailuo.mp4?sig=tmp"


def _wipe() -> None:
    f = config.DATA_DIR / "providers.json"
    if f.is_file():
        f.unlink()
    secrets = config.DATA_DIR / "secrets"
    if secrets.is_dir():
        shutil.rmtree(secrets, ignore_errors=True)


class FakeUpstream:
    """按路径回放的假 MiniMax：记录每一次请求，状态序列可逐条改。"""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.poll_v1 = [
            {"status": "Processing", "task_id": "hailuo-task-1"},
            {"status": "Success", "task_id": "hailuo-task-1", "file_id": "file-9"},
        ]
        self.poll_v2 = [
            {"status": "Processing", "task_id": "h3-task-1"},
            {"status": "Success", "task_id": "h3-task-1",
             "content": {"url": "https://cdn.example/h3.mp4"}},
        ]
        self.overrides: dict[str, tuple[int, dict]] = {}

    def __call__(self, request, timeout, key):
        url = str(request["url"])
        self.calls.append({"method": request["method"], "url": url,
                           "headers": dict(request.get("headers") or {}),
                           "json": request.get("json")})
        path = url.split("?", 1)[0]
        for suffix, (status, payload) in self.overrides.items():
            if path.endswith(suffix):
                return status, json.dumps(payload), "application/json"
        if path.endswith("/v1/models"):
            payload = {"data": [{"id": "MiniMax-M3"}]}
        elif path.endswith("/v1/video_generation"):
            payload = {"task_id": "hailuo-task-1",
                       "base_resp": {"status_code": 0, "status_msg": "success"}}
        elif path.endswith("/v1/query/video_generation"):
            payload = self.poll_v1.pop(0) if len(self.poll_v1) > 1 else self.poll_v1[0]
        elif path.endswith("/v1/files/retrieve"):
            payload = {"file": {"file_id": "file-9", "download_url": DOWNLOAD_URL},
                       "base_resp": {"status_code": 0, "status_msg": "success"}}
        elif path.endswith("/v2/video_generation"):
            payload = {"task_id": "h3-task-1",
                       "base_resp": {"status_code": 0, "status_msg": "success"}}
        elif "/v2/query/video_generation/" in path:
            payload = self.poll_v2.pop(0) if len(self.poll_v2) > 1 else self.poll_v2[0]
        else:  # pragma: no cover - 路径写错时让断言能看见打去了哪
            return 404, json.dumps({"base_resp": {"status_code": 404,
                                                  "status_msg": "not found"}}), \
                "application/json"
        return 200, json.dumps(payload), "application/json"

    def paths(self) -> list[str]:
        return [c["url"].split("?", 1)[0].replace(CN_BASE, "").replace(INTL_BASE, "")
                for c in self.calls]


class Base(unittest.TestCase):
    def setUp(self) -> None:
        config.ensure_dirs()
        _wipe()
        bundled_plugins.seed()          # 随包种子安装（含 official.vendor-minimax）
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
        self.upstream = FakeUpstream()

    def tearDown(self) -> None:
        _wipe()

    def commit(self, names=("MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02", "MiniMax-H3"),
               **kw):
        payload = {"vendor_id": "hailuo", "key": FAKE_KEY,
                   "models": [{"name": n, "capability": "video"} for n in names], **kw}
        return self.client.post("/api/provider-wizard/commit", json=payload)

    def run_task(self, model_id, values, refs=None):
        """走执行器全链：提交/轮询/retrieve 都打假上游，产物下载也 mock 掉。"""
        updates: list[dict] = []
        downloaded: list[str] = []

        def fake_download(url):
            downloaded.append(url)
            return "hailuo-out.mp4", "/assets/output/hailuo-out.mp4"

        request = {"provider": "protocol-v2", "provider_id": "hailuo",
                   "prompt": "海边日落，镜头缓推",
                   "params": {"model": model_id, "values": values},
                   "refs": refs or {}}
        with mock.patch.object(model_protocol, "_send", self.upstream), \
                mock.patch.object(model_protocol.time, "sleep", lambda _s: None), \
                mock.patch.object(tasks_provider.external_api, "download",
                                  fake_download):
            tasks_provider.run("t-minimax", request,
                               update=lambda _tid, **kw: updates.append(kw),
                               cancel_requested=lambda _tid: False)
        return updates, downloaded


class PackageTests(Base):
    def test_bundled_zip_and_preset(self):
        archive = ROOT / "desktop/bundled-plugins/official.vendor-minimax.zip"
        self.assertTrue(archive.is_file(), "随包 zip 没打")
        _mf, _sha, summary = plugin_spec.inspect_zip(archive)
        self.assertEqual(summary["id"], "official.vendor-minimax")
        self.assertEqual(summary["vendor"], "hailuo")
        self.assertEqual(summary["contracts"], 2)
        self.assertEqual(summary["models"], 3)

        vendor = vendor_catalog.get("hailuo") or {}
        self.assertEqual([s["base"] for s in vendor["sites"]], [CN_BASE, INTL_BASE])
        self.assertEqual(vendor["probe_path"], "/v1/models")
        self.assertEqual(vendor["policy_id"], "media-async")
        self.assertEqual((vendor.get("auth") or {}).get("prefix"), "Bearer ")
        self.assertIn("不互通", vendor["note"])
        self.assertEqual([m["name"] for m in vendor["models"]],
                         ["MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02", "MiniMax-H3"])

    def test_builtin_minimax_chat_preset_not_clobbered(self):
        # 同 id 时插件赢：视频插件若也叫 minimax，会把对话预设整条换掉。
        chat = vendor_catalog.get("minimax") or {}
        self.assertEqual(chat.get("domains"), ["text"], chat)
        self.assertEqual(chat["sites"][0]["base"], "https://api.minimax.cn/v1")

    def test_readme_declares_unverified_and_dual_site(self):
        text = (ROOT / "examples/plugins/vendor-minimax/README.md").read_text(
            encoding="utf-8")
        self.assertIn("未真机实测", text)
        self.assertIn("Key 不互通", text)


class WizardFlowTests(Base):
    def test_test_connection_uses_selected_site_and_bearer(self):
        with mock.patch.object(model_protocol, "_send", self.upstream):
            res = self.client.post("/api/provider-wizard/test", json={
                "vendor_id": "hailuo", "site_id": "intl", "key": FAKE_KEY})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertTrue(res.json()["ok"], res.text)
        call = self.upstream.calls[0]
        self.assertEqual(call["url"], INTL_BASE + "/v1/models")
        self.assertEqual(call["headers"].get("Authorization"), "Bearer " + FAKE_KEY)
        self.assertNotIn(FAKE_KEY, res.text)

    def test_test_connection_failure_is_human(self):
        self.upstream.overrides["/v1/models"] = (
            401, {"base_resp": {"status_code": 1004, "status_msg": "invalid api key"}})
        with mock.patch.object(model_protocol, "_send", self.upstream):
            res = self.client.post("/api/provider-wizard/test", json={
                "vendor_id": "hailuo", "site_id": "cn", "key": FAKE_KEY})
        body = res.json()
        self.assertFalse(body["ok"], body)
        self.assertIn("Key", body["reason"])
        self.assertNotIn(FAKE_KEY, res.text)

    def test_commit_models_keep_per_model_contracts(self):
        res = self.commit()
        self.assertEqual(res.status_code, 200, res.text)
        provider = provider_store.provider_of("hailuo") or {}
        self.assertEqual(provider["base"], CN_BASE)
        self.assertEqual(provider["policy_id"], "media-async")
        rows = {m["name"]: m for m in provider_store.models("hailuo")}
        self.assertEqual(set(rows),
                         {"MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02", "MiniMax-H3"})
        v1 = rows["MiniMax-Hailuo-2.3"]["protocol"]
        self.assertEqual(v1["submit"]["path"], "/v1/video_generation")
        self.assertEqual(v1["poll"]["path"],
                         "/v1/query/video_generation?task_id={{task_id}}")
        self.assertEqual(v1["download"]["mode"], "json-url")
        self.assertEqual(v1["download"]["path"],
                         "/v1/files/retrieve?file_id={{file_id}}")
        self.assertEqual(v1["download"]["urls"], "file.download_url")
        self.assertEqual(v1["response"]["fileId"], "file_id")
        # 上游型号名烤进请求体，不是本地 id
        self.assertEqual(v1["submit"]["body"]["model"], "MiniMax-Hailuo-2.3")
        v2 = rows["MiniMax-H3"]["protocol"]
        self.assertEqual(v2["submit"]["path"], "/v2/video_generation")
        self.assertEqual(v2["poll"]["path"], "/v2/query/video_generation/{{task_id}}")
        self.assertEqual(v2["response"]["urls"], "content.url")
        for row in rows.values():
            self.assertEqual(row["capability"], "video")
            self.assertIn("duration", row["params"])

    def test_adopt_h3_keeps_v2_contract(self):
        res = self.commit(names=("MiniMax-Hailuo-2.3",))
        self.assertEqual(res.status_code, 200, res.text)
        provider_store.record_catalog("hailuo", ["MiniMax-H3"], source="remote")
        out = self.client.post("/api/model-providers/hailuo/catalog/adopt",
                               json={"names": ["MiniMax-H3"], "apply": True})
        self.assertEqual(out.status_code, 200, out.text)
        self.assertEqual(out.json()["failed"], [], out.text)
        row = provider_store.model_of("hailuo/minimax-h3") or {}
        self.assertEqual(row["protocol"]["submit"]["path"], "/v2/video_generation")


class GenerationFlowTests(Base):
    def setUp(self) -> None:
        super().setUp()
        res = self.commit()
        self.assertEqual(res.status_code, 200, res.text)

    def test_v1_submit_poll_retrieve_backfill(self):
        updates, downloaded = self.run_task(
            "hailuo/minimax-hailuo-2.3",
            {"duration": "10", "hailuo_resolution": "1080P",
             "prompt_optimizer": True},
            refs={"images": ["https://img.example/first.jpg",
                             "https://img.example/last.jpg"]})
        self.assertEqual(self.upstream.paths(), [
            "/v1/video_generation",
            "/v1/query/video_generation",
            "/v1/query/video_generation",
            "/v1/files/retrieve",
        ])
        submit, poll, _poll2, retrieve = self.upstream.calls
        self.assertEqual(submit["json"], {
            "model": "MiniMax-Hailuo-2.3",
            "prompt": "海边日落，镜头缓推",
            "first_frame_image": "https://img.example/first.jpg",
            "last_frame_image": "https://img.example/last.jpg",
            "duration": 10,                    # 字符串时长按声明转成 int
            "resolution": "1080P",
            "prompt_optimizer": True,
        })
        self.assertIn("task_id=hailuo-task-1", poll["url"])
        self.assertIn("file_id=file-9", retrieve["url"])
        for call in self.upstream.calls:
            self.assertEqual(call["headers"].get("Authorization"),
                             "Bearer " + FAKE_KEY)
        # retrieve 的临时链接立即下载落本地，再回填任务结果
        self.assertEqual(downloaded, [DOWNLOAD_URL])
        final = updates[-1]
        self.assertEqual(final["status"], "succeeded")
        self.assertEqual(final["result"]["videos"], ["/assets/output/hailuo-out.mp4"])
        self.assertEqual(final["result"]["remote_task_id"], "hailuo-task-1")

    def test_v2_content_shape_and_backfill(self):
        updates, downloaded = self.run_task(
            "hailuo/minimax-h3",
            {"duration": 15, "h3_resolution": "2K", "aspect_ratio": "9:16"},
            # 挂 2 张也只发首帧 1 张（$limit 截断），不静默多发
            refs={"images": ["https://img.example/first.jpg",
                             "https://img.example/extra.jpg"]})
        self.assertEqual(self.upstream.paths(), [
            "/v2/video_generation",
            "/v2/query/video_generation/h3-task-1",
            "/v2/query/video_generation/h3-task-1",
        ])
        submit = self.upstream.calls[0]
        self.assertEqual(submit["json"], {
            "model": "MiniMax-H3",
            "content": [
                {"type": "text", "text": "海边日落，镜头缓推"},
                {"type": "image_url",
                 "image_url": {"url": "https://img.example/first.jpg"},
                 "role": "first_frame"},
            ],
            "resolution": "2K",
            "duration": 15,
            "ratio": "9:16",
        })
        self.assertEqual(downloaded, ["https://cdn.example/h3.mp4"])
        self.assertEqual(updates[-1]["status"], "succeeded")
        self.assertEqual(updates[-1]["result"]["videos"],
                         ["/assets/output/hailuo-out.mp4"])

    def test_no_refs_omits_frame_fields(self):
        provider = provider_store.provider_of("hailuo")
        v1 = provider_store.model_of("hailuo/minimax-hailuo-02")
        body = model_protocol.build(
            provider, v1,
            {"prompt": "猫", "params": {"duration": 6,
                                        "hailuo_resolution": "768P",
                                        "prompt_optimizer": False},
             "refs": {"images": []}}, FAKE_KEY)["json"]
        self.assertNotIn("first_frame_image", body)
        self.assertNotIn("last_frame_image", body)

        v2 = provider_store.model_of("hailuo/minimax-h3")
        body = model_protocol.build(
            provider, v2,
            {"prompt": "猫", "params": {"duration": 5, "h3_resolution": "768P",
                                        "aspect_ratio": "16:9"},
             "refs": {"images": []}}, FAKE_KEY)["json"]
        self.assertEqual(body["content"], [{"type": "text", "text": "猫"}])


class FailureTests(Base):
    def setUp(self) -> None:
        super().setUp()
        res = self.commit()
        self.assertEqual(res.status_code, 200, res.text)

    def test_poll_fail_surfaces_status_msg(self):
        self.upstream.poll_v1 = [
            {"status": "Fail", "task_id": "hailuo-task-1",
             "base_resp": {"status_code": 1027,
                           "status_msg": "content moderation failed"}}]
        with self.assertRaises(RuntimeError) as ctx:
            self.run_task("hailuo/minimax-hailuo-2.3", {"duration": 6})
        self.assertIn("content moderation failed", str(ctx.exception))
        self.assertNotIn(FAKE_KEY, str(ctx.exception))

    def test_submit_401_is_human_and_scrubbed(self):
        self.upstream.overrides["/v1/video_generation"] = (
            401, {"base_resp": {"status_code": 1004, "status_msg": "invalid api key"}})
        with self.assertRaises(RuntimeError) as ctx:
            self.run_task("hailuo/minimax-hailuo-2.3", {"duration": 6})
        self.assertIn("Key", str(ctx.exception))
        self.assertNotIn(FAKE_KEY, str(ctx.exception))

    def test_success_without_file_id_is_human(self):
        self.upstream.poll_v1 = [{"status": "Success", "task_id": "hailuo-task-1"}]
        with self.assertRaises(RuntimeError) as ctx:
            self.run_task("hailuo/minimax-hailuo-2.3", {"duration": 6})
        self.assertIn("file_id", str(ctx.exception))

    def test_retrieve_without_download_url_is_human(self):
        self.upstream.overrides["/v1/files/retrieve"] = (
            200, {"file": {"file_id": "file-9"},
                  "base_resp": {"status_code": 0, "status_msg": "success"}})
        with self.assertRaises(RuntimeError) as ctx:
            self.run_task("hailuo/minimax-hailuo-2.3", {"duration": 6})
        self.assertIn("取下载链接失败", str(ctx.exception))

    def test_submit_200_base_resp_error_is_human(self):
        """引擎缺口（共享代码，本包不动）：MiniMax 业务错误走 200 +
        base_resp.status_code/status_msg，http_guard.body_error 只认顶层
        error/code，认不出嵌套 base_resp；提交因此只报「没找到任务号」，
        status_msg（余额不足等真因）丢了。修法在 http_guard 认 base_resp，
        修好后去掉 expectedFailure。"""
        self.upstream.overrides["/v1/video_generation"] = (
            200, {"base_resp": {"status_code": 1008,
                                "status_msg": "insufficient balance"}})
        with self.assertRaises(RuntimeError) as ctx:
            self.run_task("hailuo/minimax-hailuo-2.3", {"duration": 6})
        self.assertIn("insufficient balance", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
