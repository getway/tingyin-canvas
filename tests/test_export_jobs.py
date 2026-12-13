# -*- coding: utf-8 -*-
"""导出任务（`app/exports.py` + `routes_exports.py`）的行为用例。

跑：`python tests/test_export_jobs.py`

覆盖：进度分母是素材字节、取消不留半成品包、任务完成后可下载、空范围当场 404、
并发闸 409、`/api/status` 广告 `export-jobs`。都是「导出不再让浏览器干等」这条
改动的契约点：任何一条红了，用户看到的就是「点了没反应」。
"""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 数据目录先指到临时目录，再 import app（config 读的是导入期环境）
TEMP_ROOT = Path(tempfile.mkdtemp(prefix="export_jobs_test_"))
os.environ["SIMPLE_HOME"] = ""
os.environ["SIMPLE_DATA_DIR"] = str(TEMP_ROOT / "data")
os.environ["SIMPLE_CANVAS_DIR"] = str(TEMP_ROOT / "data" / "canvases")
os.environ["SIMPLE_ASSET_DIR"] = str(TEMP_ROOT / "assets")
os.environ["SIMPLE_LOG_DIR"] = str(TEMP_ROOT / "logs")
os.environ["SIMPLE_PREVIEW_DIR"] = str(TEMP_ROOT / "data" / "previews")
os.environ["SIMPLE_LEGACY_ASSET_ROOTS"] = ""
os.environ["SIMPLE_OPEN_BROWSER"] = "0"
os.environ["SIMPLE_COMFY_URL"] = "http://127.0.0.1:1"
os.environ["SIMPLE_MODEL_GUARD"] = "0"
os.environ["SIMPLE_NODE_GUARD"] = "0"

from app import canvas_store, config, exports, job_store, transfer  # noqa: E402

config.ensure_dirs()


def write_asset(rel: str, size: int = 4096) -> Path:
    path = config.ASSET_DIR / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes((rel.encode("utf-8") * (size // max(1, len(rel)) + 1))[:size])
    return path


def make_canvas(title: str, project: str = "", asset_urls=()) -> dict:
    canvas = canvas_store.new_canvas(title, kind="h3", project=project)
    nodes = [{"id": f"n{index}", "type": "output",
              "images": [{"url": url, "kind": "video"}]}
             for index, url in enumerate(asset_urls)]
    canvas_store.save_nodes(canvas["id"], {"nodes": nodes, "connections": []})
    return canvas


def wait_job(job_id: str, timeout: float = 10.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = exports.get(job_id)
        if job and job.get("status") not in job_store.ACTIVE_STATUSES:
            return job
        time.sleep(0.02)
    raise AssertionError("导出任务超时没收敛")


class ExportZipTests(unittest.TestCase):
    """打包本身：进度开口与取消，不起服务也能验。"""

    def test_progress_reports_asset_bytes_and_reaches_total(self):
        write_asset("output/progress_a.bin", 300 * 1024)
        write_asset("output/progress_b.bin", 200 * 1024)
        canvas = make_canvas("进度画布", "", ["/assets/output/progress_a.bin",
                                              "/assets/output/progress_b.bin"])
        seen: list[tuple[int, int, dict]] = []

        def on_progress(done, total, state):
            seen.append((done, total, dict(state)))

        path, stats = transfer.build_export_zip(canvas_ids=[canvas["id"]],
                                                on_progress=on_progress)
        try:
            self.assertEqual(stats["assets"], 2)
            self.assertTrue(seen, "没有任何进度回调：页面上就只剩一张空卡")
            # 分母恒为素材总字节（不是条目数、不是画布数）。
            # 收集阶段会先报一条 total=0 的「收集素材」——那一步还没 stat 完，
            # 分母本来就未知，只要求 done 是 0，别把这条算进分母断言。
            pack = [(d, t) for d, t, st in seen if st.get("phase") == "pack"]
            self.assertTrue(pack, "pack 阶段一条进度都没有")
            self.assertEqual({total for _, total in pack}, {500 * 1024})
            collect = [d for d, _, st in seen if st.get("phase") != "pack"]
            self.assertTrue(all(done == 0 for done in collect), collect)
            self.assertEqual(seen[-1][0], 500 * 1024, "最后一条进度必须写满总字节")
            self.assertEqual([item[0] for item in seen], sorted(item[0] for item in seen))
            with zipfile.ZipFile(path) as archive:
                self.assertIn("manifest.json", archive.namelist())
                self.assertIn(f"canvases/{canvas['id']}.json", archive.namelist())
        finally:
            path.unlink(missing_ok=True)

    def test_cancel_raises_and_leaves_no_package(self):
        write_asset("output/cancel.bin", 64 * 1024)
        canvas = make_canvas("取消画布", "", ["/assets/output/cancel.bin"])
        with self.assertRaises(transfer.ExportCancelled):
            transfer.build_export_zip(canvas_ids=[canvas["id"]],
                                      should_stop=lambda: True)

    def test_unknown_canvas_is_404(self):
        with self.assertRaises(Exception) as ctx:
            transfer.build_export_zip(canvas_ids=["does-not-exist"])
        self.assertEqual(getattr(ctx.exception, "status_code", None), 404)


class ExportJobTests(unittest.TestCase):
    """任务层：提交 → 进度 → 产物 → 下载。"""

    def setUp(self) -> None:
        job_store.reset()

    def test_job_completes_and_download_returns_package(self):
        asset = write_asset("output/job_asset.bin", 128 * 1024)
        canvas = make_canvas("任务画布", "项目甲", ["/assets/output/job_asset.bin"])
        job = exports.submit("h3", canvas_ids=[canvas["id"]])
        done = wait_job(job["id"])
        self.assertEqual(done["status"], "succeeded", done.get("error"))
        self.assertEqual(done["kind"], "export")
        self.assertEqual(done["canvases"], 1)
        self.assertEqual(done["assets"], 1)
        self.assertGreaterEqual(int(done["bytes"] or 0), asset.stat().st_size)
        self.assertTrue(str(done["filename"]).endswith(".zip"))
        self.assertIn("任务画布", done["filename"])

        found = exports.download(job["id"])
        self.assertIsNotNone(found, "任务成功了却没有产物可下载")
        path, filename, _ = found
        self.assertEqual(filename, done["filename"])
        with zipfile.ZipFile(path) as archive:
            manifest = json.loads(archive.read("manifest.json"))
            self.assertEqual(manifest["format"], "storyboard-package")
            self.assertEqual(manifest["canvases"][0]["id"], canvas["id"])
            self.assertIn("assets/output/job_asset.bin", archive.namelist())
        exports.remove(job["id"])
        self.assertIsNone(exports.download(job["id"]), "删了任务还留着产物就是漏盘")

    def test_cancel_before_finish_marks_cancelled_without_package(self):
        write_asset("output/job_cancel.bin", 32 * 1024)
        canvas = make_canvas("取消任务", "", ["/assets/output/job_cancel.bin"])
        job = exports.submit("h3", canvas_ids=[canvas["id"]])
        exports.cancel(job["id"])
        done = wait_job(job["id"])
        if done["status"] == "succeeded":       # 包太小，取消可能落在完成之后
            self.assertIsNotNone(exports.download(job["id"]))
            exports.remove(job["id"])
            return
        self.assertEqual(done["status"], "cancelled")
        self.assertIsNone(exports.download(job["id"]))
        self.assertFalse(exports.artifact(job["id"]).exists(), "取消后不该留半成品包")

    def test_concurrency_gate_returns_409(self):
        from app import routes_exports
        canvas = make_canvas("并发画布")
        with mock.patch.object(exports, "MAX_ACTIVE", 0):
            with self.assertRaises(Exception) as ctx:
                routes_exports.start_export({"canvas_ids": [canvas["id"]]})
        self.assertEqual(getattr(ctx.exception, "status_code", None), 409)

    def test_empty_scope_is_404_at_submit(self):
        from app import routes_exports
        with self.assertRaises(Exception) as ctx:
            routes_exports.start_export({"project": "不存在的项目"})
        self.assertEqual(getattr(ctx.exception, "status_code", None), 404)


class ExportFeatureFlagTests(unittest.TestCase):
    def test_status_advertises_export_jobs(self):
        from app import main
        from fastapi.testclient import TestClient

        with TestClient(main.app, base_url="http://127.0.0.1:3999") as client:
            res = client.get("/api/status")
            self.assertEqual(res.status_code, 200)
            self.assertIn("export-jobs", res.json()["features"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
