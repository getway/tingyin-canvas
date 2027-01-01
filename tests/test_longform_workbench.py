# -*- coding: utf-8 -*-
"""长视频工作台：稳定段身份 / 范围执行 / 素材内容判重（纯逻辑 + 假执行器往返）。

运行：python -m unittest tests.test_longform_workbench
数据隔离：测试用临时 SIMPLE_HOME（见 tests/test_core.py 同口径），不碰真实 data/。
"""
from __future__ import annotations

import json
import os
import pathlib
import shutil
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _segs(n=5, dur=8.0, anchor=False, start_id=0):
    out = []
    for i in range(n):
        out.append({
            "index": i + 1,
            "segmentId": f"seg_{start_id + i}", "shotLabel": f"镜{start_id + i + 1}",
            "start": i * dur, "end": (i + 1) * dur, "duration": dur,
            "prompt": f"p{i}", "seed": -1, "status": "pending",
            "anchor": bool(anchor if not callable(anchor) else anchor(i)),
        })
    return out


class _FakeExec:
    """假执行器：真正走 _submit_segment → resource_spec.build_request → gen_api.submit，
    只截断网络/采样；记录每次实际提交（段由 workflow/参数可区分）与合并次数。"""

    def __init__(self):
        self.calls = []
        self.merges = 0

    def submit(self, payload):
        self.calls.append(json.loads(json.dumps(payload, ensure_ascii=False)))
        return {"task_id": f"task_{len(self.calls)}"}

    def get(self, task_id):
        return {"status": "succeeded",
                "result": {"videos": [{"filename": f"{task_id}.mp4"}]}}


class LongformScopePureTests(unittest.TestCase):
    def _job(self):
        return {"status": "staged", "continuity_enabled": True,
                "workflows": {"first": "canvas/WF-13-h3-lossless-canvas.json",
                              "continuations": ["canvas/WF-15-h3-anchor-continuation.json"]},
                "segments": _segs(5, anchor=lambda i: i in (1, 2, 4))}

    def test_selected_resolves_in_time_order_and_rejects_bad_ids(self):
        from app import longform_scope
        job = self._job()
        # seg_3(index4) 独立；seg_0(index1) 独立：按时间顺序排 targets
        res = longform_scope.resolve(job, {"mode": "selected", "segment_ids": ["seg_3", "seg_0"]})
        self.assertEqual(res["targets"], ["seg_0", "seg_3"])
        with self.assertRaises(Exception) as cm:
            longform_scope.resolve(job, {"mode": "selected", "segment_ids": ["seg_1"]})
        self.assertEqual(getattr(cm.exception, "missing_dependencies", None), ["seg_0"])
        with self.assertRaises(Exception):
            longform_scope.resolve(job, {"mode": "selected", "segment_ids": ["seg_x"]})
        with self.assertRaises(Exception):
            longform_scope.resolve(job, {"mode": "selected", "segment_ids": ["seg_1", "seg_1"]})
        with self.assertRaises(Exception):
            longform_scope.resolve(job, {"mode": "weird"})
        with self.assertRaises(Exception):
            longform_scope.resolve(job, {"mode": "selected", "segment_ids": []})

    def test_include_dependencies_expands_anchor_chain_only(self):
        from app import longform_scope
        job = self._job()
        res = longform_scope.resolve(job, {"mode": "selected", "segment_ids": ["seg_2"],
                                           "include_dependencies": True})
        self.assertEqual(res["targets"], ["seg_0", "seg_1", "seg_2"])
        self.assertNotIn("seg_3", res["targets"])
        self.assertNotIn("seg_4", res["targets"])

    def test_pending_and_all_modes(self):
        from app import longform_scope
        job = self._job()
        job["segments"][1]["status"] = "succeeded"
        job["segments"][1]["video_file"] = "v2.mp4"
        self.assertEqual(longform_scope.resolve(job, {"mode": "pending"})["targets"],
                         ["seg_0", "seg_2", "seg_3", "seg_4"])
        self.assertEqual(longform_scope.resolve(job, {"mode": "all"})["targets"],
                         [f"seg_{i}" for i in range(5)])
        self.assertIsNone(longform_scope.normalize_scope(None))

    def test_stable_ids_survive_edit_and_copy_gets_new_ids(self):
        from app import longform_plan
        job = {"status": "done", "segments": _segs(3, anchor=lambda i: i > 0),
               "cut_points": [8.0, 16.0], "total_seconds": 24.0}
        before = [s["segmentId"] for s in job["segments"]]
        res = longform_plan.apply_edit(job, {"segment_overrides": [
            {"segmentId": "seg_1", "prompt": "改第二段"}]})
        self.assertEqual(res["edited"], [2])
        self.assertEqual([s["segmentId"] for s in job["segments"]], before)
        node = {"type": "longform", "segments": _segs(2)}
        clean = longform_plan.sanitize_clip_node(node)
        self.assertTrue(all(s.get("segmentId") for s in clean["segments"]))
        self.assertNotEqual(clean["segments"][0]["segmentId"], "seg_0", "复制要重建段身份")

    def test_old_segments_get_ids_in_memory(self):
        from app import longform_plan
        job = {"status": "staged", "segments": [
            {"index": 1, "start": 0, "end": 8}, {"index": 2, "start": 8, "end": 16}]}
        longform_plan.ensure_segment_ids(job["segments"])
        ids = [s["segmentId"] for s in job["segments"]]
        self.assertTrue(all(i.startswith("seg_") for i in ids))
        self.assertNotEqual(ids[0], ids[1])
        self.assertEqual([s["shotLabel"] for s in job["segments"]], ["1", "2"])
        longform_plan.apply_edit(job, {"segment_overrides": [{"index": 1, "prompt": "x"}]})
        self.assertEqual([s["segmentId"] for s in job["segments"]], ids, "再改稿 id 不漂")

    def test_legacy_job_adopts_canvas_ids_before_run_scope(self):
        """老任务（分段还没有 segmentId）按范围跑单段：PATCH 要先对齐画布侧稳定 ID。

        以前 ensure_segment_ids 在 override 匹配前随手发新 ID：范围外的段 ID 全变，
        紧接着 /run 带画布旧 ID → 「run_scope 含未知段」；画布子节点绑定的旧 ID 也全
        对不上段（被当「段已不在」）。现在 override 里的 (index, segmentId) 先落到同序段，
        只有没带 ID 的段才兜底补新 ID；只带身份的范围外段不会被打回 pending。
        """
        from app import longform_plan, longform_scope
        job = {"status": "done", "continuity_enabled": True,
               "workflows": {"first": "canvas/WF-14-h3-lipsync-canvas.json",
                             "continuations": ["canvas/WF-16-h3-lipsync-anchor.json"]},
               "result": {"url": "/assets/output/old_final.mp4"},
               "segments": [
                   {"index": 1, "start": 0.0, "end": 6.44, "duration": 6.44,
                    "status": "succeeded", "video_file": "/assets/output/v1.mp4",
                    "prompt": "p1", "seed": -1},
                   {"index": 2, "start": 6.44, "end": 16.46, "duration": 10.02,
                    "status": "succeeded", "video_file": "/assets/output/v2.mp4",
                    "prompt": "p2", "seed": -1},
                   {"index": 3, "start": 16.46, "end": 25.0, "duration": 8.54,
                    "status": "succeeded", "video_file": "/assets/output/v3.mp4",
                    "prompt": "p3", "seed": -1}]}
        ids = ["seg_canvas1", "seg_canvas2", "seg_canvas3"]
        res = longform_plan.apply_edit(job, {"segment_overrides": [
            {"index": 1, "segmentId": ids[0]},          # 范围外：只带身份
            {"index": 2, "segmentId": ids[1], "prompt": "新词2"},
            {"index": 3, "segmentId": ids[2]}]})
        self.assertEqual([s["segmentId"] for s in job["segments"]], ids, "老段身份按画布 ID 对齐")
        self.assertEqual(res["edited"], [2], "只有范围内改词段受影响")
        self.assertEqual([s["status"] for s in job["segments"]],
                         ["succeeded", "pending", "succeeded"], "范围外已成片段不被打回 pending")
        r = longform_scope.resolve(job, {"mode": "selected", "segment_ids": [ids[1]],
                                         "include_dependencies": True, "merge_when_ready": True})
        self.assertEqual(r["targets"], [ids[1]], "紧接着 /run 用画布 ID 能解析到本段")
        # 再改稿一次 ID 不漂（不会因 ensure 再发新 ID）
        longform_plan.apply_edit(job, {"segment_overrides": [{"index": 2, "segmentId": ids[1], "prompt": "三稿"}]})
        self.assertEqual([s["segmentId"] for s in job["segments"]], ids)

    def test_adopt_segment_ids_does_not_steal_duplicate_id(self):
        from app import longform_plan
        segs = [{"index": 1, "segmentId": "seg_a"}, {"index": 2, "segmentId": "seg_b"}]
        self.assertFalse(longform_plan.adopt_segment_ids(
            segs, {1: {"segmentId": "seg_b"}}), "别的段已占用的 ID 不能抢")
        self.assertEqual([s["segmentId"] for s in segs], ["seg_a", "seg_b"])

    def test_switch_version_swaps_current_and_history_without_losing_versions(self):
        from app import longform_plan
        seg = {"index": 1, "segmentId": "seg_1", "start": 0, "end": 6,
               "prompt": "new prompt", "seed": 11, "status": "succeeded",
               "video_file": "new.mp4", "produced_seconds": 6.2, "task_id": "task_new",
               "history": [{"video_file": "old1.mp4", "produced_seconds": 6.1,
                            "task_id": "task_old1", "prompt": "first prompt",
                            "seed": 10, "ts": 1.0, "reason": "rerun"}]}
        self.assertFalse(longform_plan.switch_version(seg, "new.mp4"), "选当前版不动")
        with self.assertRaises(ValueError):
            longform_plan.switch_version(seg, "missing.mp4")
        self.assertTrue(longform_plan.switch_version(seg, "old1.mp4"))
        self.assertEqual(seg["video_file"], "old1.mp4")
        self.assertEqual(seg["produced_seconds"], 6.1)
        self.assertEqual(seg["task_id"], "task_old1")
        self.assertEqual(seg["status"], "succeeded")
        self.assertEqual(len(seg["history"]), 1)
        back = seg["history"][0]
        self.assertEqual(back["video_file"], "new.mp4")
        self.assertEqual(back["prompt"], "new prompt", "换下去的版本要带原提示词")
        self.assertEqual(back["seed"], 11)
        self.assertEqual(back["produced_seconds"], 6.2)
        self.assertEqual(back["reason"], "switch")
        self.assertTrue(longform_plan.switch_version(seg, "new.mp4"), "能再换回来")
        self.assertEqual(seg["video_file"], "new.mp4")
        self.assertEqual([h["video_file"] for h in seg["history"]], ["old1.mp4"])

    def test_archive_records_prompt_and_seed_for_version_compare(self):
        from app import longform_plan
        seg = {"index": 2, "start": 6, "end": 12, "prompt": "第一版词", "seed": 42,
               "status": "succeeded", "video_file": "a.mp4", "produced_seconds": 6.1,
               "task_id": "task_a", "history": []}
        longform_plan._archive_segment(seg, "rerun")
        self.assertEqual(seg["history"][0]["prompt"], "第一版词")
        self.assertEqual(seg["history"][0]["seed"], 42)
        self.assertNotIn("video_file", seg)


class LongformSwitchVersionTests(unittest.TestCase):
    """段版本选用：只换当前成片（不重烧），落盘 + 路由 + 换上一段后下游 stale。"""

    def setUp(self):
        from app import longform
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_ver_"))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))
        self.jobs = self.tmp / "jobs"
        p = mock.patch.object(longform, "JOBS_DIR", self.jobs)
        p.start()
        self.addCleanup(p.stop)

    def _write(self, jid, segs, status="done"):
        job = {"id": jid, "status": status, "segments": segs, "notes": [],
               "result": {"url": "/assets/output/final.mp4", "video_seconds": 6.2}}
        self.jobs.mkdir(parents=True, exist_ok=True)
        (self.jobs / f"{jid}.json").write_text(
            json.dumps(job, ensure_ascii=False), encoding="utf-8")

    def _segs(self):
        return [
            {"index": 1, "segmentId": "seg_a", "start": 0, "end": 6, "duration": 6,
             "prompt": "新词", "seed": 7, "status": "succeeded",
             "video_file": "/assets/output/new.mp4", "produced_seconds": 6.2,
             "task_id": "task_new", "history": [
                 {"video_file": "/assets/output/old.mp4", "produced_seconds": 6.0,
                  "task_id": "task_old", "ts": 1.0, "reason": "rerun"}]},
            {"index": 2, "segmentId": "seg_b", "start": 6, "end": 12, "duration": 6,
             "prompt": "二段", "seed": -1, "status": "succeeded", "anchor": True,
             "video_file": "/assets/output/seg2.mp4", "produced_seconds": 6.1,
             "anchor_src": "/assets/output/new.mp4", "history": []},
        ]

    def test_route_switch_persists_and_marks_downstream_stale(self):
        from app import longform, routes_longform
        jid = "a" * 32
        self._write(jid, self._segs())
        # 旧 history 存 /assets/output/ 地址、请求传裸文件名也要认
        res = routes_longform.switch_segment_version(jid, "seg_a", {"video_file": "old.mp4"})
        js = res["job"]["segments"]
        self.assertEqual(js[0]["video_file"], "/assets/output/old.mp4")
        self.assertEqual(js[0]["task_id"], "task_old")
        self.assertEqual(js[0]["produced_seconds"], 6.0)
        self.assertTrue(js[0]["history"][0]["video_file"].endswith("new.mp4"))
        self.assertEqual(js[0]["history"][0]["prompt"], "新词", "换下去那版也要留提示词")
        self.assertEqual(js[0]["history"][0]["reason"], "switch")
        self.assertTrue(js[1]["stale"], "上一段换成旧版 → 下游用旧锚点的段标 stale")
        on_disk = json.loads((self.jobs / f"{jid}.json").read_text(encoding="utf-8"))
        self.assertEqual(on_disk["segments"][0]["video_file"], "/assets/output/old.mp4")
        self.assertTrue(on_disk["segments"][1]["stale"], "stale 也要落盘（刷新不回退）")
        # 按 1 起的段号也能定位同一段；选当前版不变
        same = routes_longform.switch_segment_version(jid, "1", {"video_file": "/assets/output/old.mp4"})
        self.assertEqual(same["job"]["segments"][0]["video_file"], "/assets/output/old.mp4")

    def test_active_job_and_unknown_version_rejected(self):
        from app import longform, routes_longform
        jid1 = "b" * 32
        self._write(jid1, self._segs(), status="running")
        with self.assertRaises(Exception) as cm1:
            routes_longform.switch_segment_version(jid1, "seg_a", {"video_file": "old.mp4"})
        self.assertIn("任务进行中", str(cm1.exception))
        jid2 = "c" * 32
        self._write(jid2, self._segs())
        with self.assertRaises(Exception) as cm2:
            routes_longform.switch_segment_version(jid2, "seg_a", {"video_file": "nope.mp4"})
        self.assertIn("历史记录", str(cm2.exception))


class LongformScopedExecutionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_exec_"))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def _run_job_sync(self, job, fake, *, segments=None):
        """走真实 create_job / _run_job，仅替换网络采样与线程。"""
        from app import longform, gen_api, tasks
        created = []

        class _NoThread:
            def __init__(self, *a, **k):
                self.args = a

            def start(self):
                pass

        payload = {"recipe_id": "h3-multiref", "total_seconds": 40,
                   "segments": segments if segments is not None else job.get("segments"), **{
                       k: v for k, v in job.items() if k not in ("segments",)}}
        with mock.patch.object(longform.threading, "Thread", _NoThread), \
             mock.patch.object(gen_api, "submit", fake.submit), \
             mock.patch.object(tasks, "get", fake.get), \
             mock.patch.object(longform, "_ffprobe_seconds", lambda p: 8.0), \
             mock.patch.object(longform, "_persist", lambda j: None):
            job_obj = longform.create_job(payload)
            created.append(job_obj)
            longform._start_thread = lambda j: j
            longform._run_job(job_obj["id"])
            return job_obj

    def test_d01_single_selected_segment_only_one_sampling(self):
        fake = _FakeExec()
        segs = _segs(5)
        job = self._run_job_sync({"run_scope": {"mode": "selected",
                                                "segment_ids": ["seg_2"],
                                                "merge_when_ready": False}},
                                 fake, segments=segs)
        self.assertEqual(len(fake.calls), 1, "只采样所选段")
        self.assertEqual(len(job["segments"]), 5, "父 job 仍含完整 5 段计划")
        self.assertEqual([s["status"] for s in job["segments"]],
                         ["pending", "pending", "succeeded", "pending", "pending"])
        self.assertEqual(job["status"], "staged", "局部完成回 staged，不合并")
        self.assertIsNone(job.get("result"))
        self.assertEqual(job["run_scope"]["targets"], ["seg_2"])
        self.assertEqual([s["segmentId"] for s in job["segments"]],
                         [f"seg_{i}" for i in range(5)], "提交稿稳定 ID 保留")

    def test_d02_batch_selected_preserves_time_order(self):
        fake = _FakeExec()
        job = self._run_job_sync({"run_scope": {"mode": "selected",
                                                "segment_ids": ["seg_3", "seg_1"]}},
                                 fake, segments=_segs(5))
        self.assertEqual(len(fake.calls), 2)
        self.assertEqual([s["status"] for s in job["segments"]],
                         ["pending", "succeeded", "pending", "succeeded", "pending"])
        self.assertEqual(job["status"], "staged")

    def test_anchor_dependency_refused_then_expanded(self):
        from app import longform
        segs = _segs(5, anchor=lambda i: i in (1, 2, 4))
        with self.assertRaises(longform.LongformError) as cm:
            self._create(segs, ["seg_2"])
        self.assertEqual(getattr(cm.exception, "missing_dependencies", None), ["seg_1"])
        res = self._create(segs, ["seg_2"], include_dependencies=True)
        self.assertEqual(res["run_scope"]["targets"], ["seg_0", "seg_1", "seg_2"])

    def _create(self, segs, ids, include_dependencies=False):
        from app import longform
        class _NoThread:
            def __init__(self, *a, **k): pass
            def start(self): pass
        with mock.patch.object(longform.threading, "Thread", _NoThread), \
             mock.patch.object(longform, "_persist", lambda j: None):
            try:
                job = longform.create_job({
                    "recipe_id": "h3-multiref", "total_seconds": 40, "segments": segs,
                    "run_scope": {"mode": "selected", "segment_ids": ids,
                                  "include_dependencies": include_dependencies}})
            finally:
                pass
        return job

    def test_run_existing_job_scope_idempotent_and_keeps_untouched(self):
        from app import longform, longform_plan
        job = {"id": "a" * 32, "status": "staged", "canvas_id": "c1", "node_id": "n1",
               "recipe_id": "h3-multiref", "audio_mode": "condition", "total_seconds": 40.0,
               "target_seconds": 8.0, "continuity_enabled": True,
               "workflows": {"first": "canvas/WF-13-h3-lossless-canvas.json",
                             "continuations": ["canvas/WF-15-h3-anchor-continuation.json"]},
               "segments": _segs(5), "run_requests": {}, "notes": [], "progress": {},
               "result": {"url": "/old.mp4"}, "error": ""}
        for s in job["segments"][:2]:
            s.update({"status": "succeeded", "video_file": f"{s['segmentId']}.mp4"})
        longform_plan.ensure_segment_ids(job["segments"])
        started = []
        with mock.patch.object(longform, "load_job", return_value=job), \
             mock.patch.object(longform, "_start_thread", side_effect=lambda j: started.append(j) or j):
            out = longform.run_job(job["id"], {"run_scope": {
                "mode": "selected", "segment_ids": ["seg_1"], "request_id": "req-1"}})
            self.assertIs(out, job)
            self.assertEqual(len(started), 1)
            self.assertEqual([s["status"] for s in job["segments"]],
                             ["succeeded", "pending", "pending", "pending", "pending"])
            self.assertEqual(job["segments"][1]["history"][-1]["reason"], "rerun")
            self.assertEqual(job["result"], {"url": "/old.mp4"}, "旧整片结果保留")
            # 同 request_id 重放：不重复启动
            longform.run_job(job["id"], {"run_scope": {
                "mode": "selected", "segment_ids": ["seg_1"], "request_id": "req-1"}})
            self.assertEqual(len(started), 1, "同 request_id 幂等")
            # 活动态拒绝
            job["status"] = "running"
            with self.assertRaises(longform.LongformError):
                longform.run_job(job["id"], {"run_scope": {"mode": "selected",
                                                           "segment_ids": ["seg_3"]}})

    def test_merge_only_never_samples(self):
        from app import longform
        fake = _FakeExec()
        job = {"id": "b" * 32, "status": "staged", "segments": [
            dict(s, status="succeeded", video_file=f"{s['segmentId']}.mp4")
            for s in _segs(2)], "note": []}
        called = {}
        with mock.patch.object(longform, "load_job", return_value=job), \
             mock.patch.object(longform, "_start_thread", side_effect=lambda j: called.setdefault("job", j) or j):
            longform.merge_job(job["id"])
        self.assertTrue(called["job"].get("_merge_only"))
        self.assertEqual(len(fake.calls), 0)

    def test_resume_scoped_job_clears_scope(self):
        from app import longform
        job = {"id": "c" * 32, "status": "failed", "segments": _segs(5),
               "run_scope": {"mode": "selected", "segment_ids": ["seg_3", "seg_1"],
                             "targets": ["seg_1", "seg_3"], "merge_when_ready": False}}
        job["segments"][1]["status"] = "succeeded"
        job["segments"][1]["video_file"] = "s1.mp4"
        job["segments"][3]["status"] = "failed"
        started = []
        with mock.patch.object(longform, "load_job", return_value=job), \
             mock.patch.object(longform, "_start_thread", side_effect=lambda j: started.append(j) or j):
            # 续跑清旧 run_scope（旧范围劫持续跑是 P0 缺陷）；夹具无母带
            # 过清单门控需 confirm 放行
            longform.resume_job(job["id"], {"confirm_preflight": True})
        self.assertIsNone(job["run_scope"], "续跑跑全部 pending，不被旧范围劫持")
        self.assertEqual(len(started), 1)
        self.assertEqual(job["segments"][1]["status"], "succeeded")


class MediaDedupeTests(unittest.TestCase):
    def setUp(self):
        from app import config
        self.config = config
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="lf_media_"))
        self.addCleanup(lambda: shutil.rmtree(self.root, ignore_errors=True))
        self._in = config.INPUT_DIR
        config.INPUT_DIR = self.root / "input"
        config.INPUT_DIR.mkdir(parents=True, exist_ok=True)
        self.addCleanup(lambda: setattr(config, "INPUT_DIR", self._in))

    def _put(self, name, data):
        tmp = self.root / ("tmp_" + name + ".part")
        tmp.write_bytes(data)
        return tmp

    def test_same_content_reused_different_content_new_file(self):
        from app import media_dedupe
        p1 = media_dedupe.finalize_upload(self._put("P.png", b"A" * 100), "P.png", "a" * 64, 100)
        self.assertFalse(p1["reused"])
        p2 = media_dedupe.finalize_upload(self._put("P2.png", b"A" * 100), "P2.png", "a" * 64, 100)
        self.assertTrue(p2["reused"], "同内容不同名复用已持久文件")
        self.assertEqual(p1["filename"], p2["filename"])
        self.assertEqual(p2["name"], "P2.png")
        files = sorted(x.name for x in self.config.INPUT_DIR.iterdir())
        self.assertEqual(len(files), 1, "不新增重复持久文件")
        q = media_dedupe.finalize_upload(self._put("P.png", b"B" * 100), "P.png", "b" * 64, 100)
        self.assertFalse(q["reused"], "同名不同内容新建，不覆盖 P")
        self.assertNotEqual(q["filename"], p1["filename"])
        self.assertEqual(len(list(self.config.INPUT_DIR.iterdir())), 2)
        self.assertFalse(any(x.name.startswith(".") for x in self.config.INPUT_DIR.iterdir()),
                         "临时文件不残留")

    def test_resolve_errors_are_chinese_and_strict(self):
        from app import media_dedupe
        row = self._put("sheet.png", b"\x89PNG" + b"0" * 64)
        dest = self.config.INPUT_DIR / "sheet.png"
        os.replace(row, dest)
        ok = media_dedupe.check_url("/assets/input/sheet.png")
        self.assertEqual(ok["kind"], "image")
        for bad, expect in [("/assets/input/missing.png", "不存在"),
                            ("/assets/input/../config.py", "不存在"),
                            ("file:///etc/passwd", "不存在")]:
            with self.assertRaises(media_dedupe.MediaError) as cm:
                media_dedupe.check_url(bad)
            self.assertIn(expect, str(cm.exception))
        with self.assertRaises(media_dedupe.MediaError) as cm:
            media_dedupe.check_url("/assets/input/sheet.png", expect_kind="video")
        self.assertIn("类型不匹配", str(cm.exception))

    def test_reject_non_media_and_empty(self):
        from app import media_dedupe
        tmp = self._put("note.txt", b"hello")
        with self.assertRaises(media_dedupe.MediaError):
            media_dedupe.finalize_upload(tmp, "note.txt", "c" * 64, 5)
        self.assertFalse(tmp.exists(), "拒绝时清理临时文件")


class RefModeTests(unittest.TestCase):
    """显式参考模式：inherit / custom / none；none 不继承上游共享图（不是空数组归一）。"""

    def test_override_ref_mode_patch_and_clear(self):
        from app import longform_plan
        segs = _segs(2, anchor=False)
        segs[0]["images"] = ["/assets/input/a.png"]
        segs[0]["_custom"] = True
        segs[0]["image_files"] = ["a.png"]
        job = {"status": "done", "segments": segs, "cut_points": [8.0],
               "segment_prompts": [], "prompt": ""}
        res = longform_plan.apply_edit(job, {"segment_overrides": [
            {"segmentId": "seg_0", "ref_mode": "none"}]})
        self.assertEqual(res["edited"], [1])
        seg = job["segments"][0]
        self.assertEqual(seg["ref_mode"], "none")
        self.assertEqual(seg["image_files"], [], "无参考要清掉旧段图账")
        longform_plan.apply_edit(job, {"segment_overrides": [
            {"segmentId": "seg_0", "ref_mode": "inherit", "images": None}]})
        self.assertEqual(job["segments"][0]["ref_mode"], "inherit")
        self.assertEqual(job["segments"][0]["image_files"], [], "恢复继承后重新走共享图")

    def test_prepare_segment_images_skips_none_segment(self):
        from app import longform
        segs = _segs(2, anchor=False)
        segs[0]["ref_mode"] = "none"
        segs[0]["images"] = []
        segs[0]["image_files"] = ["old.png"]
        segs[1]["ref_mode"] = "inherit"
        segs[1]["images"] = None
        job = {"id": "a" * 32, "canvas_id": "", "workflows": {"first": ""},
               "segments": segs, "image_files": []}
        notes = []
        longform._prepare_segment_images(job, notes.append)
        self.assertEqual(segs[0]["image_files"], [], "none 段不挂任何参考图")
        self.assertFalse(segs[1].get("image_files"), "inherit 段也不写段级图账")


class LongformLiveTests(unittest.TestCase):
    """段运行态预览（longform_live）：运行中段在 job 视图里带 live（采样帧/百分比），
    终态或没任务号不带；只读任务行，不改 job 里的原段账目。"""

    def test_running_segment_carries_trimmed_live_preview(self):
        from app import longform_live
        seg = {"index": 1, "status": "running", "task_id": "t_live_1", "video_file": ""}
        payload = {"status": "running", "progress": {
            "pct": 42, "percent": 0.42, "phase_label": "采样中", "eta_s": 18.5,
            "preview": {"seq": 7, "ext": "png", "kind": "image",
                        "url": "/api/gen/preview/p1?v=7"},
            "noise": "should-not-leak"}}
        with mock.patch("app.tasks.get", return_value={"id": "t_live_1"}), \
             mock.patch("app.routes_gen._task_payload", return_value=payload):
            live = longform_live.live_of_segment(seg)
        self.assertEqual(live["status"], "running")
        self.assertEqual(live["progress"]["pct"], 42)
        self.assertEqual(live["progress"]["preview"]["url"], "/api/gen/preview/p1?v=7")
        self.assertNotIn("noise", live["progress"])

    def test_live_none_when_terminal_or_missing(self):
        from app import longform_live
        seg = {"status": "running", "task_id": "t1"}
        with mock.patch("app.tasks.get", return_value=None):
            self.assertIsNone(longform_live.live_of_segment(seg), "任务行没了不当运行中")
        with mock.patch("app.tasks.get", return_value={"id": "t1"}), \
             mock.patch("app.routes_gen._task_payload",
                        return_value={"status": "succeeded", "progress": {"state": "finished"}}):
            self.assertIsNone(longform_live.live_of_segment(seg), "任务已终态不给 live")
        self.assertIsNone(longform_live.live_of_segment({"status": "succeeded", "task_id": "t1"}))
        self.assertIsNone(longform_live.live_of_segment({"status": "running", "task_id": ""}))
        with mock.patch("app.tasks.get", side_effect=RuntimeError("boom")):
            self.assertIsNone(longform_live.live_of_segment(seg), "预览异常必须吞掉")

    def test_attach_live_does_not_mutate_job_segments(self):
        from app import longform_live, longform
        segs = [{"index": 1, "status": "running", "task_id": "t1"},
                {"index": 2, "status": "pending"}]
        payload = {"status": "queued",
                   "progress": {"state": "queued", "queue_position": 0, "queue_total": 1}}
        with mock.patch("app.tasks.get", return_value={"id": "t1"}), \
             mock.patch("app.routes_gen._task_payload", return_value=payload):
            out = longform_live.attach_live(segs)
            self.assertIn("live", out[0])
            self.assertEqual(out[0]["live"]["status"], "queued")
            self.assertNotIn("live", out[1])
            self.assertNotIn("live", segs[0], "原段账目不能被 job 视图污染")
            job = {"id": "j1", "status": "running", "segments": segs}
            summary = longform.job_summary(job)
        self.assertIn("live", summary["segments"][0])
        self.assertNotIn("live", job["segments"][0], "job_summary 同样只读补视图")
        with mock.patch("app.tasks.get", return_value={"id": "t1"}), \
             mock.patch("app.routes_gen._task_payload", return_value=payload):
            lean = longform.job_summary(job, with_live=False)
        self.assertNotIn("live", lean["segments"][0], "列表摘要不逐段问进度")


if __name__ == "__main__":
    unittest.main(verbosity=2)
