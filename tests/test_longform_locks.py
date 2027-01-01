# -*- coding: utf-8 -*-
"""T02A 后端分镜锁定测试（B01–B07）：离线隔离，不启动真实生成或外部请求。"""
from __future__ import annotations

import copy
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_TMP_HOME = tempfile.mkdtemp(prefix="ty-longform-locks-")
os.environ["SIMPLE_HOME"] = _TMP_HOME
os.environ["SIMPLE_HOST"] = "127.0.0.1"
os.environ["SIMPLE_PORT"] = "0"

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient

from app import config as app_config
from app import longform, longform_plan, longform_scope
from app.main import app

assert all(
    p.resolve().is_relative_to(Path(_TMP_HOME).resolve())
    for p in (app_config.DATA_DIR, app_config.OUTPUT_DIR)
), "SIMPLE_HOME isolation failed"


def _fixture_job(job_id: str = "job-lock-fx") -> dict:
    """按 fixtures/cases.json（8 段 × 4 秒，s02/s07 已锁，s07 缺片）构造隔离任务。"""
    return {
        "id": job_id,
        "title": "锁测试短片",
        "canvas_id": "cv-lock",
        "node_id": "n-lock",
        "channel_id": "",
        "prompt": "夜间电车，左侧暖光，细雨。",
        "segment_prompts": [
            "列车驶入站台",
            "右手抬起票，票背向镜头",
            "",
            "右手仍捏着票，蓝章已清晰，下一拍才收票",
            "站外雨景",
            "车门合拢",
            "",
            "",
        ],
        "cut_points": [4.0, 8.0, 12.0, 16.0, 20.0, 24.0, 28.0],
        "target_seconds": 12.0,
        "total_seconds": 32.0,
        "audio_mode": "multi",
        "orchestration": "segmented",
        "recipe_id": "multi",
        "aspect_ratio": "16:9",
        "megapixels": 0.7,
        "continuity_enabled": True,
        "ai_continuity": False,
        "loras": [],
        "post": {},
        "audio": {"url": "", "count": None},
        "images": [],
        "videos": [],
        "audios": [],
        "workflows": {"first": "wf_first.json", "continuations": ["wf_cont.json"]},
        "edit_revision": 0,
        "segments": [
            {
                "index": 1, "segmentId": "s01", "shotLabel": "1",
                "start": 0.0, "end": 4.0, "duration": 4.0,
                "prompt": "列车驶入站台", "status": "succeeded",
                "video_file": "a.webm", "anchor": False,
                "edit_locked": False, "seed": -1, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [{"video_file": "a_old.webm", "prompt": "旧版站台"}],
            },
            {
                "index": 2, "segmentId": "s02", "shotLabel": "2",
                "start": 4.0, "end": 8.0, "duration": 4.0,
                "prompt": "右手抬起票，票背向镜头", "status": "succeeded",
                "video_file": "b.webm", "anchor": True, "anchor_src": "a.webm",
                "edit_locked": True, "seed": 42, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [{"video_file": "b_old.webm", "prompt": "旧版抬票"}],
            },
            {
                "index": 3, "segmentId": "s03", "shotLabel": "3",
                "start": 8.0, "end": 12.0, "duration": 4.0,
                "prompt": "", "status": "pending",
                "video_file": "", "anchor": True,
                "edit_locked": False, "seed": -1, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [],
            },
            {
                "index": 4, "segmentId": "s04", "shotLabel": "4",
                "start": 12.0, "end": 16.0, "duration": 4.0,
                "prompt": "右手仍捏着票，蓝章已清晰，下一拍才收票", "status": "pending",
                "video_file": "", "anchor": True,
                "edit_locked": False, "seed": -1, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [],
            },
            {
                "index": 5, "segmentId": "s05", "shotLabel": "5",
                "start": 16.0, "end": 20.0, "duration": 4.0,
                "prompt": "站外雨景", "status": "succeeded",
                "video_file": "e.webm", "anchor": False,
                "edit_locked": False, "seed": -1, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [],
            },
            {
                "index": 6, "segmentId": "s06", "shotLabel": "6",
                "start": 20.0, "end": 24.0, "duration": 4.0,
                "prompt": "车门合拢", "status": "failed",
                "video_file": "", "anchor": False,
                "edit_locked": False, "seed": -1, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [],
            },
            {
                "index": 7, "segmentId": "s07", "shotLabel": "7",
                "start": 24.0, "end": 28.0, "duration": 4.0,
                "prompt": "", "status": "pending",
                "video_file": "", "anchor": True,
                "edit_locked": True, "seed": -1, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [],
            },
            {
                "index": 8, "segmentId": "s08", "shotLabel": "8",
                "start": 28.0, "end": 32.0, "duration": 4.0,
                "prompt": "", "status": "pending",
                "video_file": "", "anchor": False,
                "edit_locked": False, "seed": -1, "images": None,
                "ref_mode": "inherit", "dialogue": "",
                "history": [],
            },
        ],
        "run_scope": None,
        "run_attempt": 0,
        "run_requests": {},
        "image_files": [],
        "video_files": [],
        "audio_files": [],
        "result": None,
        "error": "",
        "notes": [],
        "progress": {"stage": "待生成", "segment": 0, "total": 8},
        "status": "staged",
        "created_at": 1000.0,
        "updated_at": 1000.0,
    }


class TestLongformLocks(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def _save(self, job: dict) -> dict:
        longform._persist(job)
        return job

    # ---- B01: 锁定持久化、不清空成片/历史、旧 PATCH 不隐式解锁、无锁旧记录可读 ----
    def test_b01_lock_persist_and_legacy_patch_cannot_unlock(self):
        job = _fixture_job("11111111111111111111111111111101")
        job["segments"][1]["edit_locked"] = False
        self._save(job)

        r = self.client.post(
            "/api/longform/jobs/11111111111111111111111111111101/segment-locks",
            json={"segment_ids": ["s02"], "locked": True, "expected_revision": 0},
        )
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()["job"]
        self.assertEqual(body["edit_revision"], 1)
        s02 = next(s for s in body["segments"] if s["segmentId"] == "s02")
        self.assertTrue(s02["edit_locked"])
        self.assertEqual(s02["video_file"], "b.webm")
        self.assertEqual(len(s02["history"]), 1)
        self.assertEqual(s02["status"], "succeeded")

        # 幂等再锁一次：revision 不递增
        r_dup = self.client.post(
            "/api/longform/jobs/11111111111111111111111111111101/segment-locks",
            json={"segment_ids": ["s02"], "locked": True, "expected_revision": 1},
        )
        self.assertEqual(r_dup.status_code, 200)
        self.assertEqual(r_dup.json()["job"]["edit_revision"], 1)

        # 发送不含锁字段的旧 PATCH（只改未锁的 s03）：s02 锁必须保持
        r_patch = self.client.patch(
            "/api/longform/jobs/11111111111111111111111111111101",
            json={"segment_overrides": [{"index": 3, "segmentId": "s03", "prompt": "新提示词"}]},
        )
        self.assertEqual(r_patch.status_code, 200, r_patch.text)
        reloaded = longform.load_job("11111111111111111111111111111101")
        s02_after = next(s for s in reloaded["segments"] if s["segmentId"] == "s02")
        self.assertTrue(s02_after["edit_locked"])
        self.assertEqual(reloaded["edit_revision"], 2)

        # 古老无 edit_locked / edit_revision 记录仍可读
        legacy = _fixture_job("11111111111111111111111111111100")
        legacy.pop("edit_revision", None)
        for s in legacy["segments"]:
            s.pop("edit_locked", None)
        self._save(legacy)
        r_get = self.client.get("/api/longform/jobs/11111111111111111111111111111100")
        self.assertEqual(r_get.status_code, 200)
        self.assertEqual(r_get.json()["job"]["edit_revision"], 0)
        self.assertTrue(all(s["edit_locked"] is False for s in r_get.json()["job"]["segments"]))

    # ---- B02: 锁定段禁止改词/改对白/改种子/切版/改切点/删段/改影响锁段的公共设定 ----
    def test_b02_locked_segment_blocks_all_edit_and_version_paths(self):
        job = _fixture_job("11111111111111111111111111111102")
        self._save(job)
        snap = copy.deepcopy(longform.load_job("11111111111111111111111111111102"))

        # 1. 改锁段提示词
        r1 = self.client.patch(
            "/api/longform/jobs/11111111111111111111111111111102",
            json={"segment_overrides": [{"index": 2, "segmentId": "s02", "prompt": "篡改"}]},
        )
        self.assertEqual(r1.status_code, 409)
        self.assertEqual(r1.json()["detail"]["code"], "locked_segments")
        self.assertIn("s02", r1.json()["detail"]["segment_ids"])

        # 2. 改锁段对白
        r2 = self.client.patch(
            "/api/longform/jobs/11111111111111111111111111111102",
            json={"segment_overrides": [{"index": 2, "segmentId": "s02", "dialogue": "新增台词"}]},
        )
        self.assertEqual(r2.status_code, 409)
        self.assertEqual(r2.json()["detail"]["code"], "locked_segments")

        # 3. 切锁段版本
        r3 = self.client.post(
            "/api/longform/jobs/11111111111111111111111111111102/segments/s02/version",
            json={"video_file": "b_old.webm"},
        )
        self.assertEqual(r3.status_code, 409)
        self.assertEqual(r3.json()["detail"]["code"], "locked_segments")

        # 4. 改切点破坏锁段边界
        r4 = self.client.patch(
            "/api/longform/jobs/11111111111111111111111111111102",
            json={"cut_points": [4.0, 9.0, 12.0, 16.0, 20.0, 24.0, 28.0]},
        )
        self.assertEqual(r4.status_code, 409)
        self.assertEqual(r4.json()["detail"]["code"], "locked_segments")
        self.assertIn("s02", r4.json()["detail"]["segment_ids"])

        # 5. 改公共提示词影响继承公共词的锁段 s07
        r5 = self.client.patch(
            "/api/longform/jobs/11111111111111111111111111111102",
            json={"prompt": "晴朗白天，完全不同的公共设定"},
        )
        self.assertEqual(r5.status_code, 409)
        self.assertEqual(r5.json()["detail"]["code"], "locked_segments")
        self.assertIn("s07", r5.json()["detail"]["segment_ids"])

        # 验证所有被拒请求零写入
        self.assertEqual(longform.load_job("11111111111111111111111111111102")["segments"], snap["segments"])
        self.assertEqual(longform.load_job("11111111111111111111111111111102")["prompt"], snap["prompt"])

        # 6. 仅改后期 post（不触及锁段）允许通过
        r6 = self.client.patch(
            "/api/longform/jobs/11111111111111111111111111111102",
            json={"post": {"audio_policy": "duck"}},
        )
        self.assertEqual(r6.status_code, 200, r6.text)

    # ---- B03: 直调 selected=[s02,s03]、旧 rerun、级联 rerun、all 附带 confirm 均整批拒绝 ----
    def test_b03_direct_run_rerun_cascade_all_reject_locked_even_with_confirm(self):
        job = _fixture_job("11111111111111111111111111111103")
        self._save(job)
        snap = copy.deepcopy(longform.load_job("11111111111111111111111111111103"))

        with mock.patch.object(longform, "_start_thread") as m_start, \
             mock.patch.object(longform, "_gate_preflight"):
            # selected 含 s02
            r1 = self.client.post(
                "/api/longform/jobs/11111111111111111111111111111103/run",
                json={"run_scope": {
                    "mode": "selected", "segment_ids": ["s02", "s03"],
                    "confirm": True, "confirm_preflight": True, "confirm_quality": True,
                }},
            )
            self.assertEqual(r1.status_code, 409)
            self.assertEqual(r1.json()["detail"]["code"], "locked_segments")

            # 旧 rerun s02
            r2 = self.client.post(
                "/api/longform/jobs/11111111111111111111111111111103/segments/2/rerun",
                json={"cascade": False, "confirm": True, "confirm_preflight": True},
            )
            self.assertEqual(r2.status_code, 409)
            self.assertEqual(r2.json()["detail"]["code"], "locked_segments")

            # 级联 rerun 从 s01 开始会波及 s02
            r3 = self.client.post(
                "/api/longform/jobs/11111111111111111111111111111103/segments/1/rerun",
                json={"cascade": True, "confirm": True, "confirm_preflight": True},
            )
            self.assertEqual(r3.status_code, 409)
            self.assertEqual(r3.json()["detail"]["code"], "locked_segments")

            # all 模式包含受保护锁段
            r4 = self.client.post(
                "/api/longform/jobs/11111111111111111111111111111103/run",
                json={"run_scope": {"mode": "all", "confirm": True, "confirm_preflight": True}},
            )
            self.assertEqual(r4.status_code, 409)
            self.assertEqual(r4.json()["detail"]["code"], "locked_segments")

            self.assertEqual(m_start.call_count, 0)

        # 验证历史长度、原片与任务状态完全不变
        after = longform.load_job("11111111111111111111111111111103")
        self.assertEqual(after["segments"], snap["segments"])
        self.assertEqual(after["status"], snap["status"])

        # 自动选择 mode=pending 应跳过锁段 s07
        res = longform_scope.resolve(job, {"mode": "pending"})
        self.assertNotIn("s02", res["targets"])
        self.assertNotIn("s07", res["targets"])
        self.assertEqual(res["targets"], ["s03", "s04", "s06", "s08"])

    # ---- B04: 只选 s03，s02 已锁且成片可用 → 允许读取 s02 作前置，只跑 s03 ----
    def test_b04_locked_succeeded_prev_allowed_as_read_dependency(self):
        job = _fixture_job("11111111111111111111111111111104")
        res = longform_scope.resolve(
            job, {"mode": "selected", "segment_ids": ["s03"], "include_dependencies": False}
        )
        self.assertEqual(res["targets"], ["s03"])

    # ---- B05: s08.anchor=True 依赖缺片锁段 s07 → 即使 include_dependencies=True 也阻断 ----
    def test_b05_missing_locked_dependency_blocks_even_with_include_deps(self):
        job = _fixture_job("11111111111111111111111111111105")
        job["segments"][7]["anchor"] = True
        self._save(job)

        with mock.patch.object(longform, "_start_thread") as m_start, \
             mock.patch.object(longform, "_gate_preflight"):
            r = self.client.post(
                "/api/longform/jobs/11111111111111111111111111111105/run",
                json={"run_scope": {
                    "mode": "selected", "segment_ids": ["s08"],
                    "include_dependencies": True, "confirm": True,
                }},
            )
            self.assertEqual(r.status_code, 409)
            detail = r.json()["detail"]
            self.assertEqual(detail["code"], "locked_segments")
            self.assertIn("s07", detail["segment_ids"])
            self.assertEqual(m_start.call_count, 0)

        # 不得偷偷改硬切或解锁 s07
        after = longform.load_job("11111111111111111111111111111105")
        self.assertTrue(after["segments"][6]["edit_locked"])
        self.assertTrue(after["segments"][7]["anchor"])

    # ---- B06: 相同 revision 并发冲突 → 过期方得 409 revision_conflict，不覆盖 ----
    def test_b06_revision_conflict_rejects_stale_client(self):
        job = _fixture_job("11111111111111111111111111111106")
        self._save(job)

        r1 = self.client.post(
            "/api/longform/jobs/11111111111111111111111111111106/segment-locks",
            json={"segment_ids": ["s03"], "locked": True, "expected_revision": 0},
        )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["job"]["edit_revision"], 1)

        r2 = self.client.post(
            "/api/longform/jobs/11111111111111111111111111111106/segment-locks",
            json={"segment_ids": ["s03"], "locked": False, "expected_revision": 0},
        )
        self.assertEqual(r2.status_code, 409)
        detail = r2.json()["detail"]
        self.assertEqual(detail["code"], "revision_conflict")
        self.assertEqual(detail["edit_revision"], 1)
        # s03 保持已锁
        after = longform.load_job("11111111111111111111111111111106")
        self.assertTrue(after["segments"][2]["edit_locked"])

    # ---- B07: s01 换版，s02 保持已锁且引用旧版 → stale 传到 s04，在硬切 s05 停止 ----
    def test_b07_stale_propagates_through_locked_segment_and_stops_at_hard_cut(self):
        job = _fixture_job("11111111111111111111111111111107")
        # 造 s03/s04 已按原链生成
        job["segments"][2].update({"status": "succeeded", "video_file": "c.webm", "anchor_src": "b.webm"})
        job["segments"][3].update({"status": "succeeded", "video_file": "d.webm", "anchor_src": "c.webm"})
        self._save(job)

        with mock.patch.object(longform, "_attach_segment_quality"):
            r = self.client.post(
                "/api/longform/jobs/11111111111111111111111111111107/segments/s01/version",
                json={"video_file": "a_old.webm"},
            )
        self.assertEqual(r.status_code, 200, r.text)
        segs = {s["segmentId"]: s for s in r.json()["job"]["segments"]}
        self.assertFalse(segs["s01"]["stale"])
        self.assertTrue(segs["s02"]["edit_locked"])
        self.assertEqual(segs["s02"]["video_file"], "b.webm")
        self.assertTrue(segs["s02"]["stale"], "锁段不能吞掉 stale")
        self.assertTrue(segs["s03"]["stale"])
        self.assertTrue(segs["s04"]["stale"])
        self.assertFalse(segs["s05"]["stale"], "硬切段应断链")

    # ---- B08: 活动态禁止改锁；非法布尔值 / 重复 / 未知 / 空 ID 拒绝 ----
    def test_b08_active_job_and_invalid_lock_payloads_rejected(self):
        job = _fixture_job("11111111111111111111111111111108")
        job["status"] = "running"
        self._save(job)
        r_act = self.client.post(
            "/api/longform/jobs/11111111111111111111111111111108/segment-locks",
            json={"segment_ids": ["s02"], "locked": False},
        )
        self.assertEqual(r_act.status_code, 400)

        job["status"] = "staged"
        self._save(job)
        for bad in (
            {"segment_ids": ["s02"], "locked": "true"},
            {"segment_ids": [], "locked": True},
            {"segment_ids": ["s02", "s02"], "locked": True},
            {"segment_ids": ["unknown-seg"], "locked": True},
        ):
            r = self.client.post(
                "/api/longform/jobs/11111111111111111111111111111108/segment-locks",
                json=bad,
            )
            self.assertEqual(r.status_code, 400, f"should reject {bad}: {r.text}")

    # ---- B09: 续跑跳过锁段；若未锁待跑段依赖缺片锁段则阻断 ----
    def test_b09_resume_skips_locked_and_blocks_missing_locked_dep(self):
        job = _fixture_job("11111111111111111111111111111109")
        self._save(job)
        with mock.patch.object(longform, "_start_thread", side_effect=lambda j: j) as m_start, \
             mock.patch.object(longform, "_gate_preflight"):
            r = self.client.post("/api/longform/jobs/11111111111111111111111111111109/resume", json={})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(m_start.call_count, 1)
            scope = r.json()["job"]["run_scope"]
            self.assertEqual(scope["targets"], ["s03", "s04", "s06", "s08"])

        # 若 s08 锚定缺片锁段 s07，则续跑必须阻断
        job["segments"][7]["anchor"] = True
        self._save(job)
        with mock.patch.object(longform, "_start_thread") as m_start2, \
             mock.patch.object(longform, "_gate_preflight"):
            r2 = self.client.post("/api/longform/jobs/11111111111111111111111111111109/resume", json={})
            self.assertEqual(r2.status_code, 409)
            self.assertEqual(r2.json()["detail"]["code"], "locked_segments")
            self.assertIn("s07", r2.json()["detail"]["segment_ids"])
            self.assertEqual(m_start2.call_count, 0)

    # ---- B10: 整曲模式含受保护锁段禁止整体重烧 ----
    def test_b10_whole_mode_blocks_when_locked_segments_exist(self):
        job = _fixture_job("11111111111111111111111111111110")
        job["orchestration"] = "whole"
        self._save(job)
        with mock.patch.object(longform, "_start_thread") as m_start:
            r = self.client.post("/api/longform/jobs/11111111111111111111111111111110/resume", json={})
            self.assertEqual(r.status_code, 409)
            self.assertEqual(r.json()["detail"]["code"], "locked_segments")
            self.assertEqual(m_start.call_count, 0)


if __name__ == "__main__":
    unittest.main()
