# -*- coding: utf-8 -*-
"""系统通知收件箱：只收公告 / 任务通知已退役 / 去重 / 已读 / 软删 / REST 契约。

2026-12-13 用户口径：任务和消息两个入口有重合，消息只做系统通知。任务结果的
唯一出口是画布活动栏与 `/tasks`，本文件把这条分工钉死（写入口 + 旧数据过滤）。
"""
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

    def _notice(self, nid="n1", **extra):
        row = {"id": nid, "title": "停机维护", "body": "今晚 22:00", "level": "warn",
               "updated_at": 1000}
        row.update(extra)
        return row

    def _write_raw(self, rows):
        messages._save({"version": 1, "items": rows, "updated_at": time.time()})

    def test_task_notification_is_retired(self):
        """任务终态不再进收件箱：恒返回 None，一个字节都不写盘。"""
        self.assertIsNone(messages.record_task(self._task()))
        self.assertIsNone(messages.record_task(self._task("failed", error="执行端不可用")))
        self.assertIsNone(messages.record_task(self._task("failed"), cancelled=True))
        self.assertIsNone(messages.record_task(self._task("running")))
        self.assertEqual(messages.unread_count(), 0)
        self.assertEqual(messages.list_messages()["total"], 0)
        self.assertEqual(messages.list_messages(kind="task")["total"], 0,
                         "问任务就是空：任务结果去活动栏/任务账本看")
        self.assertFalse(messages._path().exists(), "收件箱文件不该被任务回调创建")

    def test_legacy_task_rows_are_hidden_not_deleted(self):
        """老版本存下的 task 行：不显示、不点亮徽标，但也不删（那是用户数据）。"""
        legacy = {"id": "task-old", "type": "task", "level": "success",
                  "title": "任务已完成", "body": "老数据", "created_at": 1000,
                  "read_at": 0.0, "deleted_at": 0.0,
                  "link": "/tasks?task=old", "source": "local", "status": "succeeded"}
        self._write_raw([legacy])
        self.assertEqual(messages.unread_count(), 0)
        self.assertEqual(messages.list_messages()["total"], 0)
        self.assertEqual(messages.mark_all(read=True), 0)
        raw = json.loads(messages._path().read_text(encoding="utf-8"))
        self.assertEqual(raw["items"][0]["id"], "task-old")
        self.assertEqual(raw["items"][0]["deleted_at"], 0, "只过滤不删")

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

    def test_task_update_hook_writes_no_message(self):
        """`tasks._update` 落终态也不再产生消息 —— 否则活动栏里就多一份重复。"""
        from app import tasks

        with mock.patch.object(tasks.config, "TASK_DIR", Path(self.tmp.name) / "tasks"):
            tasks.TASKS["hook1"] = {"id": "hook1", "status": "running"}
            try:
                tasks._update("hook1", status="succeeded", finished_at=time.time())
            finally:
                tasks.TASKS.pop("hook1", None)
        self.assertEqual(messages.list_messages()["total"], 0)
        self.assertEqual(messages.unread_count(), 0)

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
        rows = [self._notice("n2", title="停机维护", body="今晚 22:00"),
                self._notice("n3", title="版本更新", body="0.9.4 已发布",
                             level="info", updated_at=1200)]
        with mock.patch.object(messages.notices, "status", return_value={"items": rows}):
            messages.sync_notices()

        self.assertEqual(messages.list_messages()["total"], 2)
        self.assertEqual(messages.list_messages(kind="system")["total"], 2)
        self.assertEqual(messages.list_messages(q="维护")["total"], 1)
        self.assertEqual(messages.list_messages(level="warn")["total"], 1)
        self.assertEqual(messages.list_messages(read=True)["total"], 0)

        messages.mark_read(["hub-n3"])
        self.assertEqual(messages.list_messages(read=True)["total"], 1)

        self.assertTrue(messages.remove("hub-n2"))
        self.assertEqual(messages.list_messages()["total"], 1)
        raw = json.loads(messages._path().read_text(encoding="utf-8"))
        self.assertTrue(any(row["id"] == "hub-n2" and row["deleted_at"]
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
        rows = [{"id": "n9", "title": "配额提醒", "body": "本月已用 80%",
                 "level": "warn", "updated_at": 1000}]
        with mock.patch.object(messages.notices, "status", return_value={"items": rows}):
            listing = self.client.get("/api/messages").json()
            self.assertEqual(listing["total"], 1)
            self.assertEqual(listing["items"][0]["type"], "system")
            self.assertEqual(self.client.get("/api/messages?type=task").json()["total"], 0)
            self.assertEqual(self.client.get("/api/messages/unread-count").json()["count"], 1)

            marked = self.client.post("/api/messages/hub-n9/read", json={})
            self.assertEqual(marked.json()["updated"], 1)
            self.assertEqual(self.client.get("/api/messages/unread-count").json()["count"], 0)

            refresh = self.client.post("/api/messages/refresh").json()
            self.assertEqual(refresh["new"], 0)
            self.assertEqual(self.client.delete("/api/messages/hub-n9").json()["deleted"], True)
            self.assertEqual(self.client.get("/api/messages").json()["total"], 0)

    def test_page_and_global_bell_are_served(self):
        with mock.patch.object(messages.notices, "status", return_value={"items": []}):
            page = self.client.get("/messages")
            self.assertEqual(page.status_code, 200)
            self.assertIn('id="msgRows"', page.text)
            self.assertIn("message-bell.js", page.text)
            # 任务通知在页面上彻底消失：没有类型筛选、没有任务统计卡
            self.assertIn("系统通知", page.text)
            self.assertNotIn("任务通知", page.text)
            self.assertNotIn('id="msgType"', page.text)
            home = self.client.get("/")
            self.assertIn("message-bell.js", home.text)


if __name__ == "__main__":
    unittest.main()
