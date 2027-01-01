# -*- coding: utf-8 -*-
"""T04/T05 范围目标算法与无副作用预览测试（D01–D06、E01–E04）。"""
from __future__ import annotations

import copy
import os
import sys
import tempfile
import unittest
from pathlib import Path

_TMP_HOME = tempfile.mkdtemp(prefix="ty-longform-range-")
os.environ["SIMPLE_HOME"] = _TMP_HOME
os.environ["SIMPLE_HOST"] = "127.0.0.1"
os.environ["SIMPLE_PORT"] = "0"

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient

from app import config as app_config
from app import longform, longform_range_preview
from app.main import app

assert all(
    p.resolve().is_relative_to(Path(_TMP_HOME).resolve())
    for p in (app_config.DATA_DIR, app_config.OUTPUT_DIR)
), "SIMPLE_HOME isolation failed"


def _fixture_job(job_id: str = "22222222222222222222222222222201") -> dict:
    return {
        "id": job_id,
        "title": "范围预览夹具",
        "prompt": "夜间电车，左侧暖光，细雨。",
        "target_seconds": 12.0,
        "total_seconds": 32.0,
        "audio_mode": "multi",
        "orchestration": "segmented",
        "aspect_ratio": "16:9",
        "megapixels": 0.7,
        "continuity_enabled": True,
        "ai_continuity": False,
        "workflows": {"first": "wf_first.json", "continuations": ["wf_cont.json"]},
        "edit_revision": 0,
        "status": "staged",
        "segments": [
            {"index": 1, "segmentId": "s01", "start": 0, "end": 4, "duration": 4, "prompt": "列车驶入站台", "status": "succeeded", "video_file": "a.webm", "anchor": False, "edit_locked": False, "_promptTouched": False},
            {"index": 2, "segmentId": "s02", "start": 4, "end": 8, "duration": 4, "prompt": "右手抬起票", "status": "succeeded", "video_file": "b.webm", "anchor": True, "anchor_src": "a.webm", "edit_locked": True, "_promptTouched": False},
            {"index": 3, "segmentId": "s03", "start": 8, "end": 12, "duration": 4, "prompt": "", "status": "pending", "video_file": "", "anchor": True, "edit_locked": False, "_promptTouched": False},
            {"index": 4, "segmentId": "s04", "start": 12, "end": 16, "duration": 4, "prompt": "右手仍捏着票", "status": "pending", "video_file": "", "anchor": True, "edit_locked": False, "_promptTouched": False},
            {"index": 5, "segmentId": "s05", "start": 16, "end": 20, "duration": 4, "prompt": "站外雨景", "status": "succeeded", "video_file": "e.webm", "anchor": False, "edit_locked": False, "_promptTouched": False},
            {"index": 6, "segmentId": "s06", "start": 20, "end": 24, "duration": 4, "prompt": "车门合拢", "status": "failed", "video_file": "", "anchor": False, "edit_locked": False, "_promptTouched": False},
            {"index": 7, "segmentId": "s07", "start": 24, "end": 28, "duration": 4, "prompt": "", "status": "pending", "video_file": "", "anchor": True, "edit_locked": True, "_promptTouched": False},
            {"index": 8, "segmentId": "s08", "start": 28, "end": 32, "duration": 4, "prompt": "", "status": "pending", "video_file": "", "anchor": False, "edit_locked": False, "_promptTouched": True},
        ],
    }


class TestLongformRangePreview(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app, base_url="http://127.0.0.1")

    # ---- D01 & D02: 五种目标选取规则与 fixtures/cases.json expected 完全一致 ----
    def test_d01_d02_intent_selection_matches_fixture_expected(self):
        job = _fixture_job()
        self.assertEqual(longform_range_preview.select_intent_ids(job, "empty_prompt"), ["s03"])
        self.assertEqual(longform_range_preview.select_intent_ids(job, "empty_video"), ["s03", "s04", "s08"])
        self.assertEqual(longform_range_preview.select_intent_ids(job, "gap_to_next", "s03"), ["s03", "s04"])
        self.assertEqual(longform_range_preview.select_intent_ids(job, "gap_to_next", "s05"), [])
        self.assertEqual(longform_range_preview.select_intent_ids(job, "retry_failed"), ["s06"])

    # ---- D03 & D04: 依赖预览、硬切与无续接工作流、整曲模式 ----
    def test_d03_d04_dependency_preview_and_hard_cut_and_whole(self):
        job = _fixture_job()
        p_no = longform_range_preview.preview_scope(
            job, {"mode": "selected", "segment_ids": ["s04"], "include_dependencies": False, "merge_when_ready": False}
        )
        self.assertEqual(p_no["missing_dependencies"], ["s03"])
        self.assertEqual(p_no["dependency_ids"], ["s03"])
        self.assertFalse(p_no["can_run"])

        p_yes = longform_range_preview.preview_scope(
            job, {"mode": "selected", "segment_ids": ["s04"], "include_dependencies": True, "merge_when_ready": False}
        )
        self.assertTrue(p_yes["can_run"])
        self.assertEqual(p_yes["targets"], ["s03", "s04"])
        self.assertEqual(p_yes["total_seconds"], 8.0)
        self.assertEqual(p_yes["merge_when_ready"], False)
        self.assertEqual(p_yes["calls"]["video"], 2)

        # 硬切 s04 或无续接工作流：不虚构锚点依赖
        job_hard = copy.deepcopy(job)
        job_hard["segments"][3]["anchor"] = False
        p_hard = longform_range_preview.preview_scope(
            job_hard, {"mode": "selected", "segment_ids": ["s04"], "include_dependencies": False}
        )
        self.assertTrue(p_hard["can_run"])
        self.assertEqual(p_hard["targets"], ["s04"])
        self.assertEqual(p_hard["dependency_ids"], [])

    # ---- E01 & E02 & E03: HTTP 无副作用预览、价格未知不写 0 元、指纹防漂移 ----
    def test_e01_e02_e03_http_preview_no_side_effect_and_pricing_and_fp(self):
        job = _fixture_job("22222222222222222222222222222202")
        longform._persist(job)
        before = copy.deepcopy(longform.load_job(job["id"]))

        r = self.client.post(
            "/api/longform/range-preview",
            json={
                "job_id": job["id"],
                "run_scope": {
                    "mode": "selected", "segment_ids": ["s04"],
                    "include_dependencies": True, "merge_when_ready": False,
                },
            },
        )
        self.assertEqual(r.status_code, 200, r.text)
        pv = r.json()["preview"]
        self.assertEqual(pv["targets"], ["s03", "s04"])
        self.assertEqual(pv["total_seconds"], 8.0)
        self.assertEqual(pv["cost"]["status"], "unknown")
        self.assertNotEqual(pv["cost"].get("display"), "0元")
        self.assertTrue(bool(pv["scope_fingerprint"]))

        # 无副作用：原 job 字节未变
        self.assertEqual(longform.load_job(job["id"]), before)

        # 未建 job 的内存草稿同样无副作用预览（不持久化）
        r_draft = self.client.post(
            "/api/longform/range-preview",
            json={
                "draft": {
                    "prompt": "夜间电车",
                    "continuity_enabled": True,
                    "workflows": {"first": "wf_first.json", "continuations": ["wf_cont.json"]},
                    "segments": job["segments"],
                },
                "intent": "gap_to_next",
                "start_id": "s03",
            },
        )
        self.assertEqual(r_draft.status_code, 200, r_draft.text)
        self.assertEqual(r_draft.json()["preview"]["targets"], ["s03", "s04"])

        # E02: 指纹防漂移校验
        job_changed = copy.deepcopy(job)
        job_changed["edit_revision"] = 1
        with self.assertRaises(longform.LongformError) as ctx:
            longform_range_preview.verify_fingerprint(
                job_changed,
                {"mode": "selected", "segment_ids": ["s04"], "include_dependencies": True, "merge_when_ready": False},
                pv["scope_fingerprint"],
            )
        self.assertEqual(getattr(ctx.exception, "error_code", ""), "scope_changed")


if __name__ == "__main__":
    unittest.main()
