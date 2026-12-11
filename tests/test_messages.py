# -*- coding: utf-8 -*-
"""统一消息中心：去重 / 已读状态 / 软删除 / REST 契约。"""
from __future__ import annotations

import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

# 单文件直接跑（python tests/test_messages.py）时 sys.path[0] 是 tests/，
# 不补这一行就 ModuleNotFoundError: No module named 'app'（2026-12-06 补）。
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

from app import messages  # noqa: E402
from app.main import app  # noqa: E402


class MessageStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.old_path = messages._PATH_OVERRIDE
        messages._PATH_OVERRIDE = Path(self.tmp.name) / "messages.json"
        self.notices_patch = mock.patch.object(
            messages.notices, "status", return_value={"items": []})
        self.notices_patch.start()
        self.addCleanup(self.notices_patch.stop)

    def tearDown(self):
        messages._PATH_OVERRIDE = self.old_path

    def _task(self, status="succeeded", **extra):
        row = {"id": "tk1", "status": status, "type": "image",
               "started_at": 1000, "finished_at": 1030}
        row.update(extra)
        return row

    def test_terminal_task_is_idempotent_and_read_state_survives(self):
        first = messages.record_task(self._task())
        second = messages.record_task(self._task())
        self.assertEqual(first["id"], "task-tk1")
        self.assertEqual(first["level"], "success")
        self.assertEqual(second["id"], first["id"])
        self.assertEqual(messages.unread_count(), 1)

        messages.mark_read(["task-tk1"])
        self.assertEqual(messages.unread_count(), 0)
        messages.record_task(self._task())
        self.assertEqual(messages.unread_count(), 0, "重复终态回调不能把已读冲掉")

    def test_failed_and_cancelled_have_distinct_levels(self):
        failed = messages.record_task(self._task("failed", error="执行端不可用"))
        cancelled = messages.record_task(self._task("failed", cancelled=True))
        self.assertEqual(failed["level"], "critical")
        self.assertIn("执行端不可用", failed["body"])
        self.assertEqual(cancelled["level"], "warn")
        self.assertEqual(cancelled["title"], "任务已取消")
        self.assertEqual(messages.record_task(self._task("running")), None)

    def test_notice_sync_dedupes_and_preserves_read(self):
        rows = [{"id": "n1", "title": "停机维护", "body": "今晚 22:00",
                 "level": "warn", "updated_at": 1000}]
        with mock.patch.object(messages.notices, "status", return_value={"items": rows}):
            self.assertEqual(messages.sync_notices(), 1)
            self.assertEqual(messages.sync_notices(), 0)
            self.assertEqual(messages.unread_count(), 1)
            messages.mark_read(["hub-n1"])
            rows[0]["title"] = "停机维护（改期）"
            messages.sync_notices(force=True)

        data = messages.list_messages()
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["items"][0]["title"], "停机维护（改期）")
        self.assertTrue(data["items"][0]["read_at"])

    def test_task_update_hook_creates_message(self):
        from app import tasks

        with mock.patch.object(tasks.config, "TASK_DIR", Path(self.tmp.name) / "tasks"):
            tasks.TASKS["hook1"] = {"id": "hook1", "status": "running"}
            try:
                tasks._update("hook1", status="succeeded", finished_at=time.time())
            finally:
                tasks.TASKS.pop("hook1", None)
        rows = messages.list_messages(kind="task")["items"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], "task-hook1")
        self.assertEqual(rows[0]["level"], "success")

    def test_millisecond_notice_timestamp(self):
        rows = [{"id": "ms1", "title": "毫秒时间", "body": "正文",
                 "updated_at": 1700000000000}]
        with mock.patch.object(messages.notices, "status", return_value={"items": rows}):
            messages.sync_notices()
            row = messages.list_messages()["items"][0]
        self.assertEqual(row["created_at"], 1700000000)
        rows[0]["updated_at"] = "2026-12-02T10:00:00Z"
        with mock.patch.object(messages.notices, "status", return_value={"items": rows}):
            messages.sync_notices()
        self.assertGreater(messages.list_messages()["items"][0]["created_at"], 1760000000)

    def test_filters_and_soft_delete(self):
        messages.record_task(self._task())
        with mock.patch.object(messages.notices, "status", return_value={
                "items": [{"id": "n2", "title": "系统公告", "body": "内容", "level": "info"}]}):
            messages.sync_notices()

        self.assertEqual(messages.list_messages(kind="task")["total"], 1)
        self.assertEqual(messages.list_messages(kind="system")["total"], 1)
        self.assertEqual(messages.list_messages(q="维护")["total"], 0)
        self.assertEqual(messages.list_messages(q="公告")["total"], 1)
        self.assertEqual(messages.list_messages(level="success")["total"], 1)
        self.assertEqual(messages.list_messages(read=True)["total"], 0)

        self.assertTrue(messages.remove("task-tk1"))
        self.assertEqual(messages.list_messages()["total"], 1)
        raw = json.loads(messages._path().read_text(encoding="utf-8"))
        self.assertTrue(any(row["id"] == "task-tk1" and row["deleted_at"]
                            for row in raw["items"]))


class MessageApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.old_path = messages._PATH_OVERRIDE
        messages._PATH_OVERRIDE = Path(self.tmp.name) / "messages.json"
        self.notices_patch = mock.patch.object(
            messages.notices, "status", return_value={"items": []})
        self.notices_patch.start()
        self.addCleanup(self.notices_patch.stop)
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self):
        messages._PATH_OVERRIDE = self.old_path

    def test_api_read_count_refresh_and_delete(self):
        messages.record_task({"id": "tk9", "status": "succeeded"})
        with mock.patch.object(messages.notices, "status", return_value={"items": []}):
            listing = self.client.get("/api/messages").json()
            self.assertEqual(listing["total"], 1)
            self.assertEqual(self.client.get("/api/messages/unread-count").json()["count"], 1)

            marked = self.client.post("/api/messages/task-tk9/read", json={})
            self.assertEqual(marked.json()["updated"], 1)
            self.assertEqual(self.client.get("/api/messages/unread-count").json()["count"], 0)

            refresh = self.client.post("/api/messages/refresh").json()
            self.assertEqual(refresh["new"], 0)
            self.assertEqual(self.client.delete("/api/messages/task-tk9").json()["deleted"], True)
            self.assertEqual(self.client.get("/api/messages").json()["total"], 0)

    def test_page_and_global_bell_are_served(self):
        with mock.patch.object(messages.notices, "status", return_value={"items": []}):
            page = self.client.get("/messages")
            self.assertEqual(page.status_code, 200)
            self.assertIn('id="msgRows"', page.text)
            self.assertIn("message-bell.js", page.text)
            home = self.client.get("/")
            self.assertIn("message-bell.js", home.text)


if __name__ == "__main__":
    unittest.main()
