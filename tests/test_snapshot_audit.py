# -*- coding: utf-8 -*-
"""核验清单（snapshot_audit）的单元测试。

不打真 ComfyUI、不碰 `data/`：只替换 `snapshots` 的读取函数，验本模块
自己的整理与渲染逻辑。字段来源是否完整由 `test_core` 里那条
「真实任务 + 快照」的用例覆盖，这里不重复造数据。
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

# 单文件直接跑时 sys.path[0] 是 tests/，不补这一行就找不到 app（2026-12-06 补）。
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import snapshot_audit  # noqa: E402


def _index_row(**kw) -> dict:
    row = {"snapshot_id": "snap_1", "canvas_id": "c1", "node_id": "n1",
           "label": "第1镜", "status": "succeeded", "created_at": 1000.0,
           "seed": 42, "media_count": 1, "result_url": "/assets/output/a.mp4",
           "parent": "", "workflow_sha256": "wfhash", "prompt_head": "雨夜"}
    row.update(kw)
    return row


def _snapshot(**kw) -> dict:
    rec = {"snapshot_id": "snap_1", "task_id": "t1", "canvas_id": "c1",
           "node_id": "n1", "label": "第1镜", "status": "succeeded",
           "created_at": 1000.0, "finished_at": 1010.5, "type": "video",
           "provider": "comfy-local", "model_id": "h3", "seed": 42,
           "params": {"duration": 5}, "prompt": "雨夜巷口",
           "workflow_name": "canvas/h3.json",
           "workflow": {"sha256": "0123456789abcdef0123"},
           "media": [{"filename": "ref.png", "role": "Picture 1",
                      "sha256": "abcdef0123456789abcdef", "bytes": 100,
                      "referenced": True}],
           "result": {"url": "/assets/output/a.mp4"}, "parent": "", "error": ""}
    rec.update(kw)
    return rec


class SnapshotAuditTests(unittest.TestCase):
    def _patch(self, rows, recs):
        def fake_get(snapshot_id, soft=False):
            return recs.get(snapshot_id)

        return mock.patch.multiple(
            snapshot_audit.snapshots,
            list_snapshots=mock.Mock(return_value=rows),
            get=mock.Mock(side_effect=fake_get),
        )

    def _audit(self, rows, recs, **kw):
        with self._patch(rows, recs):
            return snapshot_audit.audit(**kw)

    def test_empty_canvas(self):
        data = self._audit([], {})
        self.assertEqual(data["total"], 0)
        self.assertEqual(data["records"], [])
        self.assertEqual(data["counts"], {})
        with self._patch([], {}):
            self.assertEqual(snapshot_audit.audit_markdown("c1"), "（没有快照）")

    def test_record_carries_model_and_fingerprints(self):
        data = self._audit([_index_row()], {"snap_1": _snapshot()})
        row = data["records"][0]
        self.assertEqual(row["provider"], "comfy-local")
        self.assertEqual(row["model_id"], "h3")
        self.assertEqual(row["prompt"], "雨夜巷口")
        self.assertEqual(row["seed"], 42)
        # 哈希一律完整保留：截断的只能去重，不能核验
        self.assertEqual(len(row["prompt_sha256"]), 64)
        self.assertEqual(row["workflow_sha256"], "0123456789abcdef0123")
        self.assertEqual(row["media"][0]["role"], "Picture 1")
        self.assertEqual(row["media"][0]["sha256"], "abcdef0123456789abcdef")
        self.assertEqual(row["media_count"], 1)

    def test_include_failed_filters(self):
        rows = [_index_row(), _index_row(snapshot_id="snap_2", status="failed")]
        recs = {"snap_1": _snapshot(),
                "snap_2": _snapshot(snapshot_id="snap_2", status="failed")}
        data = self._audit(rows, recs, include_failed=False)
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["skipped_failed"], 1)
        self.assertEqual(data["counts"], {"succeeded": 1})

    def test_failed_records_kept_by_default(self):
        """废片也是审计的一部分：默认不把它藏掉。"""
        rows = [_index_row(), _index_row(snapshot_id="snap_2", status="failed")]
        recs = {"snap_1": _snapshot(),
                "snap_2": _snapshot(snapshot_id="snap_2", status="failed")}
        data = self._audit(rows, recs)
        self.assertEqual(data["total"], 2)
        self.assertEqual(data["counts"], {"succeeded": 1, "failed": 1})

    def test_lost_snapshot_file_is_counted(self):
        """索引有记录、文件已丢：要显式计数，不能静默少几行。"""
        rows = [_index_row(), _index_row(snapshot_id="snap_gone")]
        data = self._audit(rows, {"snap_1": _snapshot()})
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["lost_files"], 1)

    def test_models_tally(self):
        rows = [_index_row(), _index_row(snapshot_id="s2")]
        recs = {"snap_1": _snapshot(),
                "s2": _snapshot(snapshot_id="s2", model_id="wan")}
        data = self._audit(rows, recs)
        tally = {row["model_id"]: row["count"] for row in data["models"]}
        self.assertEqual(tally, {"h3": 1, "wan": 1})

    def test_markdown_escapes_pipe_and_localizes_status(self):
        rows = [_index_row(label="第1|镜"),
                _index_row(snapshot_id="s2", status="failed")]
        recs = {"snap_1": _snapshot(label="第1|镜"),
                "s2": _snapshot(snapshot_id="s2", status="failed", error="boom")}
        with self._patch(rows, recs):
            md = snapshot_audit.audit_markdown("c1")
        self.assertIn("成功 1 / 失败 1", md)
        self.assertIn("第1/镜", md)          # 竖线会把表格切碎，换成斜杠
        self.assertNotIn("第1|镜", md)
        self.assertIn("comfy-local / h3", md)
        self.assertIn("snap_1", md)
        self.assertIn("10.5", md)            # finished_at - created_at

    def test_markdown_warns_when_incomplete(self):
        rows = [_index_row(), _index_row(snapshot_id="snap_gone")]
        with self._patch(rows, {"snap_1": _snapshot()}):
            md = snapshot_audit.audit_markdown("c1")
        self.assertIn("不完整", md)

    def test_empty_prompt_sha_is_stable(self):
        data = self._audit([_index_row()], {"snap_1": _snapshot(prompt="")})
        self.assertEqual(data["records"][0]["prompt_sha256"],
                         "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")

    def test_error_is_truncated(self):
        data = self._audit([_index_row(status="failed")],
                           {"snap_1": _snapshot(status="failed", error="x" * 500)})
        self.assertLessEqual(len(data["records"][0]["error"]), 300)

    def test_missing_optional_fields_do_not_crash(self):
        """老快照没有 media / workflow / result 时也要能出记录。"""
        bare = {"snapshot_id": "snap_1", "canvas_id": "c1", "created_at": 1.0}
        data = self._audit([_index_row()], {"snap_1": bare})
        row = data["records"][0]
        self.assertEqual(row["media"], [])
        self.assertEqual(row["workflow_sha256"], "")
        self.assertEqual(row["result_url"], "")
        self.assertEqual(row["prompt"], "")


if __name__ == "__main__":
    unittest.main()
