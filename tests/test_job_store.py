# -*- coding: utf-8 -*-
"""长任务层（`app/job_store.py`）的行为用例。

跑：`python -m unittest tests.test_job_store -v`

覆盖：记录落盘与读回、进度节流与速度/ETA、取消标记、重启后中断收敛、
接口视图不泄内部字段。都是纯函数级，起服务之前就该能红。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 数据目录指到临时目录：这个用例会写记录文件，不能落到仓库的 data/ 里
TEMP_ROOT = Path(tempfile.mkdtemp(prefix="job_store_test_"))
os.environ.setdefault("SIMPLE_HOME", "")
os.environ["SIMPLE_DATA_DIR"] = str(TEMP_ROOT / "data")
os.environ["SIMPLE_ASSET_DIR"] = str(TEMP_ROOT / "assets")
os.environ["SIMPLE_LOG_DIR"] = str(TEMP_ROOT / "logs")
os.environ["SIMPLE_OPEN_BROWSER"] = "0"

from app import job_store  # noqa: E402


class JobStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        job_store.reset()
        for item in job_store._dir().glob("*.json"):
            item.unlink()

    def test_create_and_read_back(self):
        job = job_store.create("import", sources=["包.zip"], total=3, stage="queue")
        self.assertTrue(job["id"].startswith("imp_"))
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["total"], 3)
        # 内存里拿一份、落盘后再从磁盘读一份，两份必须一致
        job_store.JOBS.clear()
        again = job_store.get(job["id"])
        self.assertEqual(again["sources"], ["包.zip"])
        self.assertTrue(job_store.path(job["id"]).is_file())

    def test_unknown_field_is_ignored(self):
        job = job_store.create("import")
        patched = job_store.patch(job["id"], nonsense=1, current="解包中")
        self.assertNotIn("nonsense", patched)
        self.assertEqual(patched["current"], "解包中")

    def test_progress_throttles_but_force_wins(self):
        job = job_store.create("import", total_bytes=1000)
        first = job_store.progress(job["id"], 10, 1000)
        self.assertEqual(first["done_bytes"], 10)
        # 0.5 秒内的第二条普通更新必须被丢掉（每条都是一次整份 JSON 重写）
        self.assertIsNone(job_store.progress(job["id"], 20, 1000))
        forced = job_store.progress(job["id"], 20, 1000, force=True)
        self.assertEqual(forced["done_bytes"], 20)

    def test_speed_and_eta_need_a_real_window(self):
        job = job_store.create("import", total_bytes=10_000)
        job_store.progress(job["id"], 0, 10_000, force=True)
        time.sleep(0.62)
        done = job_store.progress(job["id"], 1000, 10_000, force=True)
        self.assertGreater(done["speed"], 0)
        # 还剩 9000 字节，按刚才速度给一个有限的正数，不是 0 也不是 None
        self.assertGreater(done["eta"], 0)

    def test_cancel_only_marks_then_finish_is_terminal(self):
        job = job_store.create("import")
        job_store.patch(job["id"], status="running")
        self.assertFalse(job_store.cancelled(job["id"]))
        job_store.cancel(job["id"])
        self.assertTrue(job_store.cancelled(job["id"]))
        done = job_store.finish(job["id"], "cancelled", error="已取消")
        self.assertEqual(done["status"], "cancelled")
        self.assertFalse(done["can_cancel"])
        self.assertTrue(done["finished_at"])
        # 终态再取消不该把状态改回去
        self.assertEqual(job_store.cancel(job["id"])["status"], "cancelled")

    def test_init_marks_stale_running_as_failed(self):
        job = job_store.create("import")
        job_store.patch(job["id"], status="running")
        job_store.JOBS.clear()
        job_store.reset()
        job_store._INITED = False
        job_store.init()
        again = job_store.get(job["id"])
        self.assertEqual(again["status"], "failed")
        self.assertIn("服务重启", again["error"])
        # 已写入的部分要说得明白，不能让用户以为数据没了
        self.assertIn("保留", again["error"])

    def test_view_hides_internal_fields(self):
        job = job_store.create("import")
        job_store.progress(job["id"], 5, 10, force=True)
        view = job_store.view(job_store.get(job["id"]))
        self.assertFalse([key for key in view if key.startswith("_")])
        self.assertEqual(view["done_bytes"], 5)

    def test_corrupt_record_is_skipped_not_crashing(self):
        job = job_store.create("import")
        job_store.path(job["id"]).write_text("{not json", encoding="utf-8")
        job_store.JOBS.clear()
        self.assertIsNone(job_store.get(job["id"]))
        self.assertEqual(job_store.list_jobs(), [])

    def test_active_filter(self):
        running = job_store.create("import")
        job_store.patch(running["id"], status="running")
        done = job_store.create("import")
        job_store.finish(done["id"], "succeeded")
        active = job_store.list_jobs(active_only=True)
        self.assertEqual([job["id"] for job in active], [running["id"]])

    def test_relevant_fields_survive_json_round_trip(self):
        job = job_store.create("import", total_bytes=42)
        job_store.patch(job["id"], items=[{"name": "a", "status": "pending"}])
        job_store.JOBS.clear()
        raw = json.loads(job_store.path(job["id"]).read_text(encoding="utf-8"))
        self.assertEqual(raw["total_bytes"], 42)
        self.assertEqual(raw["items"][0]["name"], "a")


if __name__ == "__main__":
    unittest.main()
