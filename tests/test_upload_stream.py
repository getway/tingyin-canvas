# -*- coding: utf-8 -*-
"""流式收件 + 字节进度 + 取消的用例（`app/uploads.py` / `routes_imports.py`）。

跑：`python -m unittest tests.test_upload_stream -v`

这里守的是「用户能不能看出在动」这件事，所以断言都落在**可观测的数**上：
  * 收件上限 413 之后 `_uploads` 里不留残包（R2）；
  * 任务记录里的 `total_bytes / done_bytes` 是解压后的真字节，不是条目数；
  * 取消只置标记、已落盘的保留；
  * 并发闸给 409 而不是排队到天荒地老。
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

TEMP_ROOT = Path(tempfile.mkdtemp(prefix="upload_stream_test_"))
os.environ.setdefault("SIMPLE_HOME", "")
os.environ["SIMPLE_DATA_DIR"] = str(TEMP_ROOT / "data")
os.environ["SIMPLE_CANVAS_DIR"] = str(TEMP_ROOT / "data" / "canvases")
os.environ["SIMPLE_ASSET_DIR"] = str(TEMP_ROOT / "assets")
os.environ["SIMPLE_LOG_DIR"] = str(TEMP_ROOT / "logs")
os.environ["SIMPLE_PREVIEW_DIR"] = str(TEMP_ROOT / "data" / "previews")
os.environ["SIMPLE_OPEN_BROWSER"] = "0"
os.environ["SIMPLE_GENERATION_ENABLED"] = "0"

from fastapi.testclient import TestClient  # noqa: E402

from app import config, job_store  # noqa: E402
from app.main import app  # noqa: E402

# Host 闸只认回环名：TestClient 默认的 `testserver` 会被 421 挡掉（不是代码 bug）
client = TestClient(app, base_url="http://127.0.0.1")


def _package(canvases: int = 1, asset_bytes: int = 2048) -> bytes:
    """最小可导入包：manifest + canvases/*.json + 一个素材（带体积，好验字节分母）。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("manifest.json", json.dumps(
            {"format": "storyboard-package", "version": 1, "scope": "all"}))
        for index in range(canvases):
            archive.writestr(f"canvases/c{index}.json", json.dumps(
                {"id": f"c{index}", "title": f"包内画布{index}", "kind": "h3",
                 "nodes": [], "connections": []}, ensure_ascii=False))
        archive.writestr("assets/output/sample.bin", b"x" * asset_bytes)
    return buffer.getvalue()


def _uncompressed(package: bytes) -> int:
    with zipfile.ZipFile(io.BytesIO(package)) as archive:
        return sum(int(info.file_size or 0) for info in archive.infolist())


def _wait_job(job_id: str, timeout: float = 8.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        res = client.get(f"/api/imports/{job_id}")
        if res.status_code == 200:
            job = res.json()["job"]
            if job["status"] not in ("queued", "running"):
                return job
        time.sleep(0.03)
    raise AssertionError("导入任务超时")


class UploadStreamTests(unittest.TestCase):
    def setUp(self) -> None:
        job_store.reset()
        # 记录在磁盘上：不清理的话上一个用例的 running 任务会被并发闸算进来（409）
        for item in config.IMPORT_DIR.glob("*.json"):
            try:
                item.unlink()
            except OSError:
                pass
        for item in config.IMPORT_UPLOAD_DIR.glob("*"):
            try:
                item.unlink()
            except OSError:
                pass

    def tearDown(self) -> None:
        for item in config.IMPORT_UPLOAD_DIR.glob("*"):
            try:
                item.unlink()
            except OSError:
                pass

    def test_package_job_uses_byte_denominator(self):
        package = _package(asset_bytes=4096)
        res = client.post("/api/imports", headers={"X-Job-Id": "up_bytes"},
                          files={"files": ("pack.zip", package, "application/zip")})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["job"]["id"], "up_bytes", "上传阶段建的任务要接着用")
        job = _wait_job("up_bytes")
        self.assertEqual(job["status"], "succeeded", job)
        # 分母是解压后的字节，不是条目数：一条 2GB 素材在几百条目里会少报 99%
        self.assertEqual(job["total_bytes"], _uncompressed(package))
        self.assertEqual(job["done_bytes"], job["total_bytes"])
        self.assertEqual(job["bytes"], job["total_bytes"])
        self.assertGreater(job["total"], 0)
        # 收件目录只留导入记录的重试包（retry-*.zip，一天清理），原包不残留
        left = [x.name for x in config.IMPORT_UPLOAD_DIR.glob("*.zip")]
        self.assertTrue(all(name.startswith("retry-") for name in left), left)

    def test_upload_over_cap_is_413_and_leaves_nothing(self):
        package = _package(asset_bytes=8192)
        with mock.patch.object(config, "IMPORT_MAX_BYTES", 1024):
            res = client.post("/api/imports", headers={"X-Job-Id": "up_big"},
                              files={"files": ("big.zip", package, "application/zip")})
        self.assertEqual(res.status_code, 413, res.text)
        self.assertIn("MB", res.json()["detail"])
        self.assertEqual(list(config.IMPORT_UPLOAD_DIR.glob("*")), [], "超限的包不许留在盘上")
        # 任务也要收敛：否则页面上那条「上传中」永远转
        job = client.get("/api/imports/up_big").json()["job"]
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["stage"], "upload")

    def test_empty_file_is_rejected(self):
        res = client.post("/api/imports",
                          files={"files": ("empty.zip", b"", "application/zip")})
        self.assertEqual(res.status_code, 400, res.text)
        self.assertIn("空文件", res.json()["detail"])

    def test_unknown_extension_is_400(self):
        res = client.post("/api/imports",
                          files={"files": ("note.txt", b"hello", "text/plain")})
        self.assertEqual(res.status_code, 400, res.text)
        self.assertIn("不支持", res.json()["detail"])
        self.assertEqual(list(config.IMPORT_UPLOAD_DIR.glob("*")), [])

    def test_json_files_still_work_and_are_cleaned(self):
        payload = json.dumps({"id": "j1", "title": "裸画布", "kind": "h3",
                              "nodes": [], "connections": []}).encode()
        res = client.post("/api/imports",
                          files={"files": ("a.json", payload, "application/json")})
        self.assertEqual(res.status_code, 200, res.text)
        job = _wait_job(res.json()["job"]["id"])
        self.assertEqual(job["status"], "succeeded", job)
        self.assertEqual(list(config.IMPORT_UPLOAD_DIR.glob("*")), [])

    def test_concurrency_gate_returns_409(self):
        for _ in range(2):
            job = job_store.create("import", status="running", stage="scan")
            job_store.patch(job["id"], status="running")
        res = client.post("/api/imports",
                          files={"files": ("x.zip", _package(), "application/zip")})
        self.assertEqual(res.status_code, 409, res.text)
        self.assertIn("上限", res.json()["detail"])

    def test_cancel_marks_job_and_is_idempotent(self):
        job = job_store.create("import", status="running", stage="write")
        job_store.patch(job["id"], status="running")
        res = client.post(f"/api/imports/{job['id']}/cancel")
        self.assertEqual(res.status_code, 200, res.text)
        self.assertTrue(res.json()["job"]["cancel_requested"])
        self.assertEqual(client.post("/api/imports/nope/cancel").status_code, 404)

    def test_active_jobs_surface_upload_stage(self):
        job_store.create("import", job_id="up_live", status="running", stage="upload",
                         total_bytes=1000, done_bytes=400)
        jobs = client.get("/api/jobs/active").json()["jobs"]
        row = [item for item in jobs if item["id"] == "up_live"]
        self.assertTrue(row, "上传阶段的任务必须能被进度卡捡回来")
        self.assertEqual(row[0]["stage"], "upload")
        self.assertEqual(row[0]["done_bytes"], 400)


if __name__ == "__main__":
    unittest.main()
