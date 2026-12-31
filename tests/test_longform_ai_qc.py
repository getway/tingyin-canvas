# -*- coding: utf-8 -*-
"""长视频优化后端：AI 质检 / 生成耗时统计 / preflight 历史校准 / 版本元数据。

运行：python -m unittest tests.test_longform_ai_qc
全部 mock/注入，不碰真实 data/、不打网络、不烧卡。
"""
from __future__ import annotations

import asyncio
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import (longform, longform_ai_qc, longform_plan,  # noqa: E402
                 longform_preflight, routes_longform)

GOOD_JSON = json.dumps({
    "score": 88, "verdict": "pass",
    "checks": {"consistency": "pass", "action_expression": "pass",
               "text_garbage": "warn", "people_count": "pass",
               "props": "pass"},
    "issues": [{"type": "text_garbage", "severity": "warning",
                "message": "尾帧招牌有伪字"}],
    "suggestion": "重跑时强调画面不要出现任何文字",
}, ensure_ascii=False)


def _frames():
    return [{"at": at, "label": label, "data_url": f"data:image/jpeg;base64,{i}"}
            for i, (at, label) in enumerate(
                [(0.6, "首帧附近"), (6.0, "中段"), (11.4, "尾帧附近")])]


class NormalizeTests(unittest.TestCase):
    def test_parse_fenced_json_and_normalize_shape(self):
        qc = longform_ai_qc.normalize_qc(
            "```json\n" + GOOD_JSON + "\n```", model="vision-x",
            frames=_frames(), checked_at="2026-12-23T00:00:00+08:00")
        self.assertEqual(qc["score"], 88)
        self.assertEqual(qc["verdict"], "warn", "checks 有 warn，verdict 取最差档")
        self.assertEqual(qc["checks"]["text_garbage"], "warn")
        self.assertEqual(set(qc["checks"]), set(longform_ai_qc.CHECK_KEYS))
        self.assertEqual(qc["issues"][0]["severity"], "medium")
        self.assertEqual(qc["model"], "vision-x")
        self.assertEqual(qc["frames"],
                         [{"at": 0.6, "label": "首帧附近"},
                          {"at": 6.0, "label": "中段"},
                          {"at": 11.4, "label": "尾帧附近"}])
        self.assertNotIn("data_url", json.dumps(qc), "帧图不落账目")

    def test_check_forms_and_score_derived(self):
        qc = longform_ai_qc.normalize_qc({
            "checks": {"consistency": {"status": "fail", "note": "换人了"},
                       "action_expression": True, "text_garbage": 90,
                       "people_count": "通过"}})
        self.assertEqual(qc["checks"]["consistency"], "fail")
        self.assertEqual(qc["checks"]["action_expression"], "pass")
        self.assertEqual(qc["checks"]["props"], "warn", "缺项按 warn 不假装 pass")
        self.assertEqual(qc["verdict"], "fail")
        self.assertTrue(0 <= qc["score"] <= 100)
        types = [i["type"] for i in qc["issues"]]
        self.assertIn("consistency", types, "无 issues 时由 checks 补条目")
        self.assertIn("换人了", qc["issues"][types.index("consistency")]["message"])

    def test_score_clamped_and_verdict_worst_of(self):
        qc = longform_ai_qc.normalize_qc(
            {"score": 150, "verdict": "pass",
             "checks": {k: "pass" for k in longform_ai_qc.CHECK_KEYS}})
        self.assertEqual(qc["score"], 100)
        self.assertEqual(qc["verdict"], "pass")
        qc = longform_ai_qc.normalize_qc({"score": 30, "verdict": "pass"})
        self.assertEqual(qc["verdict"], "fail", "低分不能挂 pass")

    def test_bad_json_raises(self):
        for raw in ("", "模型在胡说", "[1,2]", "{score: }"):
            with self.assertRaises(longform_ai_qc.AiQcUnavailable):
                longform_ai_qc.parse_qc(raw)
        with self.assertRaises(longform_ai_qc.AiQcUnavailable):
            longform_ai_qc.normalize_qc({"verdict": "pass"})


class ExtractFrameTests(unittest.TestCase):
    def test_frame_times_and_command(self):
        self.assertEqual(longform_ai_qc.frame_times(12), [0.6, 6.0, 11.4])
        cmd = longform_ai_qc.frame_command("ffmpeg", "seg.mp4", 0.6, "f.jpg")
        self.assertIn("scale=512:-2", cmd)
        self.assertEqual(cmd[cmd.index("-ss") + 1], "0.600")
        self.assertLess(cmd.index("-ss"), cmd.index("-i"))

    def test_extract_with_fake_runner(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = pathlib.Path(tmp) / "seg.mp4"
            src.write_bytes(b"fake")
            cmds = []

            def runner(cmd):
                cmds.append(cmd)
                pathlib.Path(cmd[-1]).write_bytes(b"\xff\xd8jpeg")
                return SimpleNamespace(returncode=0, stderr=b"")

            frames = longform_ai_qc.extract_frames(
                src, duration=12, ffmpeg="ffmpeg", runner=runner)
            self.assertEqual(len(frames), 3)
            self.assertEqual([f["at"] for f in frames], [0.6, 6.0, 11.4])
            self.assertTrue(all(f["data_url"].startswith(
                "data:image/jpeg;base64,") for f in frames))
            self.assertEqual(len(cmds), 3)

    def test_extract_missing_file_and_ffmpeg_failure(self):
        with self.assertRaises(longform_ai_qc.AiQcUnavailable):
            longform_ai_qc.extract_frames("/nope/seg.mp4", ffmpeg="ffmpeg")
        with tempfile.TemporaryDirectory() as tmp:
            src = pathlib.Path(tmp) / "seg.mp4"
            src.write_bytes(b"fake")
            with self.assertRaises(longform_ai_qc.AiQcUnavailable):
                longform_ai_qc.extract_frames(
                    src, duration=6, ffmpeg="ffmpeg",
                    runner=lambda cmd: SimpleNamespace(
                        returncode=1, stderr=b"boom"))

    @unittest.skipUnless(shutil.which("ffmpeg"), "无 ffmpeg 跳过真抽帧")
    def test_extract_real_small_video(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = pathlib.Path(tmp) / "seg.mp4"
            subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                 "-i", "testsrc=duration=2:size=320x240:rate=10",
                 "-pix_fmt", "yuv420p", "-y", str(src)],
                check=True, capture_output=True, timeout=60)
            frames = longform_ai_qc.extract_frames(src)
            self.assertEqual(len(frames), 3)
            self.assertTrue(all(len(f["data_url"]) > 100 for f in frames))


class CheckSegmentTests(unittest.TestCase):
    def _video(self, tmp):
        src = pathlib.Path(tmp) / "seg.mp4"
        src.write_bytes(b"fake")
        return src

    def test_injected_ask_refs_capped_and_order(self):
        seen = {}

        async def ask(system, message, images):
            seen.update(system=system, message=message, images=images)
            return GOOD_JSON, "vision-x"

        def collect(refs):
            seen["refs"] = refs
            return SimpleNamespace(images=[f"data:ref{i}" for i in range(3)])

        with tempfile.TemporaryDirectory() as tmp:
            qc = asyncio.run(longform_ai_qc.check_segment(
                self._video(tmp), prompt="女孩挥手说你好",
                dialogue="女孩：你好呀",
                ref_urls=[f"/assets/input/r{i}.png" for i in range(5)],
                ask=ask, extract=lambda p: _frames(), collect=collect))
        self.assertEqual(len(seen["refs"]), 3, "参考图最多 3 张")
        self.assertEqual(seen["refs"][0],
                         {"kind": "image", "url": "/assets/input/r0.png"})
        self.assertEqual(seen["images"][:3],
                         ["data:ref0", "data:ref1", "data:ref2"],
                         "参考图在前、成片帧在后")
        self.assertEqual(len(seen["images"]), 6)
        self.assertIn("女孩挥手", seen["message"])
        self.assertIn("你好呀", seen["message"])
        self.assertIn("不得改核心剧情", seen["system"])
        self.assertEqual(qc["model"], "vision-x")
        self.assertEqual(qc["verdict"], "warn")

    def test_bad_json_retries_once_then_raises(self):
        calls = []

        async def ask(system, message, images):
            calls.append(message)
            return "不是 JSON", "m"

        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(longform_ai_qc.AiQcUnavailable):
                asyncio.run(longform_ai_qc.check_segment(
                    self._video(tmp), ask=ask,
                    extract=lambda p: _frames()))
        self.assertEqual(len(calls), 2)
        self.assertIn("上一次输出不可用", calls[1])

    def test_no_video_raises(self):
        with self.assertRaises(longform_ai_qc.AiQcUnavailable):
            asyncio.run(longform_ai_qc.check_segment(""))
        with self.assertRaises(longform_ai_qc.AiQcUnavailable):
            asyncio.run(longform_ai_qc.check_segment("/nope/seg.mp4"))

    def test_unconfigured_ai_raises_clearly(self):
        from fastapi import HTTPException

        from app import routes_prompt_ai
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
                routes_prompt_ai, "_pick",
                side_effect=HTTPException(
                    status_code=400, detail="还没有配置 AI 大模型")):
            with self.assertRaises(longform_ai_qc.AiQcUnavailable) as ctx:
                asyncio.run(longform_ai_qc.check_segment(
                    self._video(tmp), extract=lambda p: _frames()))
        self.assertIn("还没有配置 AI", str(ctx.exception))

    def test_model_cannot_see_raises_clearly(self):
        from app import routes_prompt_ai
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(routes_prompt_ai, "_pick",
                                  return_value=({"id": "a"}, "text-only")), \
                mock.patch.object(routes_prompt_ai, "_vision_pick",
                                  return_value=("text-only", "看不了图", False)):
            with self.assertRaises(longform_ai_qc.AiQcUnavailable) as ctx:
                asyncio.run(longform_ai_qc.check_segment(
                    self._video(tmp), extract=lambda p: _frames()))
        self.assertIn("不能看图", str(ctx.exception))


class _JobFileCase(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_qc_"))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))
        self.jobs = self.tmp / "jobs"
        patcher = mock.patch.object(longform, "JOBS_DIR", self.jobs)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.jid = "b" * 32

    def write_job(self, segments, **kw):
        job = {"id": self.jid, "status": "done", "segments": segments,
               "notes": [], "progress": {}, "prompt": "统一词",
               "image_files": ["shared.png"]}
        job.update(kw)
        self.jobs.mkdir(parents=True, exist_ok=True)
        (self.jobs / f"{self.jid}.json").write_text(
            json.dumps(job, ensure_ascii=False), encoding="utf-8")
        return job

    def on_disk(self):
        return json.loads((self.jobs / f"{self.jid}.json").read_text(
            encoding="utf-8"))


class AiQcRouteTests(_JobFileCase):
    def _segs(self):
        return [{"index": 1, "segmentId": "seg_a", "start": 0, "end": 6,
                 "duration": 6, "prompt": "女孩挥手", "status": "succeeded",
                 "video_file": "seg1.mp4", "image_files": ["ref1.png"]},
                {"index": 2, "segmentId": "seg_b", "start": 6, "end": 12,
                 "duration": 6, "prompt": "女孩转身", "status": "pending"}]

    def test_route_persists_ai_qc_by_segment_id_and_index(self):
        self.write_job(self._segs())
        video = self.tmp / "seg1.mp4"
        video.write_bytes(b"fake")
        qc = longform_ai_qc.normalize_qc(GOOD_JSON, model="vision-x",
                                        frames=_frames())
        seen = {}

        async def fake_check(path, **kw):
            seen.update(path=path, **kw)
            return qc

        with mock.patch.object(longform, "_segment_local_video",
                               return_value=video), \
                mock.patch.object(longform.longform_ai_qc, "check_segment",
                                  side_effect=fake_check):
            out = asyncio.run(routes_longform.ai_qc_segment(
                self.jid, "seg_a", {}))
        self.assertEqual(out["ai_qc"]["score"], 88)
        self.assertEqual(out["job"]["segments"][0]["ai_qc"]["verdict"], "warn")
        self.assertEqual(self.on_disk()["segments"][0]["ai_qc"]["score"], 88,
                         "ai_qc 落盘")
        self.assertEqual(seen["ref_urls"],
                         ["/api/view?filename=ref1.png&type=input"],
                         "段 image_files 裸名转可解析 URL")
        self.assertEqual(seen["prompt"], "女孩挥手")

    def test_route_no_video_and_unknown_segment_400(self):
        self.write_job(self._segs())
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(routes_longform.ai_qc_segment(self.jid, "2", {}))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("还没有成片", str(ctx.exception.detail))
        with self.assertRaises(HTTPException):
            asyncio.run(routes_longform.ai_qc_segment(self.jid, "seg_zzz", {}))


class TimingTests(_JobFileCase):
    def _job(self, seg):
        return {"id": self.jid, "status": "running", "progress": {},
                "segments": [seg], "notes": [],
                "workflows": {"first": "wf-a", "continuations": []},
                "image_files": []}

    def _seg(self, **kw):
        seg = {"index": 1, "segmentId": "seg_a", "start": 0, "end": 6,
               "duration": 6, "prompt": "词", "status": "pending",
               "ai_qc": {"score": 50}}
        seg.update(kw)
        return seg

    def test_stage_generate_records_timing_on_success(self):
        seg = self._seg()
        job = self._job(seg)

        def submit(job_, seg_, index, total, **kw):
            seg_["task_id"] = "t1"
            seg_["workflow"] = "wf-a"

        def wait(job_, seg_, index, on_event):
            seg_["video_file"] = "seg1.mp4"
            seg_["status"] = "succeeded"

        with mock.patch.object(longform, "_submit_segment", side_effect=submit), \
                mock.patch.object(longform, "_wait_segment", side_effect=wait), \
                mock.patch.object(longform, "estimate_produced_seconds",
                                  return_value=6.0), \
                mock.patch.object(longform, "_attach_segment_quality",
                                  return_value={}):
            longform._stage_generate(job)
        self.assertGreater(seg["gen_started_at"], 0)
        self.assertGreaterEqual(seg["gen_finished_at"], seg["gen_started_at"])
        self.assertGreaterEqual(seg["gen_elapsed_s"], 0)
        self.assertNotIn("ai_qc", seg, "新成片不挂旧质检结论")

    def test_stage_generate_records_timing_and_error_on_failure(self):
        seg = self._seg()
        job = self._job(seg)
        with mock.patch.object(longform, "_submit_segment"), \
                mock.patch.object(
                    longform, "_wait_segment",
                    side_effect=longform.LongformError("第 1 段生成失败：OOM")):
            with self.assertRaises(longform.LongformError):
                longform._stage_generate(job)
        self.assertIn("OOM", seg["error"])
        self.assertGreaterEqual(seg["gen_elapsed_s"], 0)
        self.assertGreaterEqual(seg["gen_finished_at"], seg["gen_started_at"])

    def test_harvest_does_not_fabricate_timing(self):
        seg = self._seg(task_id="t-old", gen_started_at=1.0,
                        gen_finished_at=2.0, gen_elapsed_s=999.0)
        job = self._job(seg)

        def harvest(job_, seg_, index):
            seg_["video_file"] = "old.mp4"
            seg_["status"] = "succeeded"
            return True

        with mock.patch.object(longform, "_harvest_segment",
                               side_effect=harvest), \
                mock.patch.object(longform, "_submit_segment") as submit, \
                mock.patch.object(longform, "_attach_segment_quality",
                                  return_value={}):
            longform._stage_generate(job)
        submit.assert_not_called()
        for key in ("gen_started_at", "gen_finished_at", "gen_elapsed_s"):
            self.assertNotIn(key, seg)

    def test_job_summary_timing_shape(self):
        job = {"id": self.jid, "status": "done", "segments": [
            {"index": 1, "status": "succeeded", "gen_elapsed_s": 300},
            {"index": 2, "status": "succeeded", "gen_elapsed_s": 360},
            {"index": 3, "status": "failed", "gen_elapsed_s": 10},
            {"index": 4, "status": "succeeded"}]}
        timing = longform.job_summary(job, with_live=False)["timing"]
        self.assertEqual(timing, {
            "total_elapsed_s": 660.0, "segments_done": 2,
            "avg_segment_s": 330.0,
            "per_segment": [{"index": 1, "elapsed_s": 300.0},
                            {"index": 2, "elapsed_s": 360.0}]})
        empty = longform.job_summary({"segments": []}, with_live=False)["timing"]
        self.assertEqual(empty["segments_done"], 0)
        self.assertIsNone(empty["avg_segment_s"])


class PreflightHistoryTests(_JobFileCase):
    def _payload(self, **kw):
        base = {"segments": [
                    {"index": 1, "start": 0, "end": 8, "duration": 8,
                     "prompt": "词", "images": ["a.png"]},
                    {"index": 2, "start": 8, "end": 16, "duration": 8,
                     "prompt": "词", "images": ["a.png"]}],
                "total_seconds": 16, "megapixels": 0.7,
                "audio_mode": "condition",
                "refs": {"images": ["a.png"], "videos": [], "audios": []}}
        base.update(kw)
        return base

    def test_history_mean_plus_minus_30pct(self):
        out = longform_preflight.preflight(
            self._payload(history_elapsed_s=[300, 360, "x", -5, None]))
        stats = out["stats"]
        self.assertEqual(stats["estimate_source"], "history")
        self.assertEqual(stats["history_samples"], 2)
        self.assertEqual(stats["history_avg_s"], 330.0)
        self.assertEqual(stats["est_minutes"], [7.7, 14.3])

    def test_no_history_falls_back_to_tier(self):
        stats = longform_preflight.preflight(self._payload())["stats"]
        self.assertEqual(stats["estimate_source"], "tier")
        self.assertEqual(stats["history_samples"], 0)
        self.assertIsNone(stats["history_avg_s"])
        self.assertEqual(stats["est_minutes"], [6.0, 12.0])

    def test_route_job_id_samples_from_succeeded_segments(self):
        self.write_job([
            {"index": 1, "status": "succeeded", "gen_elapsed_s": 300},
            {"index": 2, "status": "succeeded", "gen_elapsed_s": 300},
            {"index": 3, "status": "failed", "gen_elapsed_s": 10}])
        out = routes_longform.preflight(self._payload(job_id=self.jid))
        self.assertEqual(out["stats"]["estimate_source"], "history")
        self.assertEqual(out["stats"]["history_samples"], 2)
        self.assertEqual(out["stats"]["est_minutes"], [7.0, 13.0])

    def test_route_unknown_job_id_falls_back_to_tier(self):
        out = routes_longform.preflight(self._payload(job_id="c" * 32))
        self.assertEqual(out["stats"]["estimate_source"], "tier")


class VersionMetadataTests(_JobFileCase):
    def _seg(self, **kw):
        seg = {"index": 1, "segmentId": "seg_a", "start": 0, "end": 6,
               "duration": 6, "prompt": "新词", "seed": 7,
               "status": "succeeded", "video_file": "new.mp4",
               "produced_seconds": 6.2, "task_id": "task_new",
               "workflow": "wf-new", "gen_elapsed_s": 320.0,
               "quality": {"brightness_mean": 100.0, "warnings": []},
               "ai_qc": {"score": 90, "verdict": "pass"},
               "history": [{"video_file": "old.mp4", "produced_seconds": 6.0,
                            "task_id": "task_old", "prompt": "旧词", "seed": 6,
                            "workflow": "wf-old", "gen_elapsed_s": 280.0,
                            "quality": {"brightness_mean": 90.0,
                                        "warnings": []},
                            "ai_qc": {"score": 70, "verdict": "warn"},
                            "ts": 1.0, "reason": "rerun"}]}
        seg.update(kw)
        return seg

    def test_archive_keeps_metadata_and_clears_current(self):
        seg = self._seg()
        quality_ref = seg["quality"]
        longform_plan._archive_segment(seg, "rerun")
        entry = seg["history"][-1]
        self.assertEqual(entry["quality"]["brightness_mean"], 100.0)
        self.assertEqual(entry["ai_qc"]["score"], 90)
        self.assertEqual(entry["gen_elapsed_s"], 320.0)
        self.assertEqual(entry["workflow"], "wf-new")
        quality_ref["brightness_mean"] = 1.0
        self.assertEqual(entry["quality"]["brightness_mean"], 100.0,
                         "归档深拷贝，不与当前账目共用对象")
        for key in ("video_file", "quality", "ai_qc", "gen_elapsed_s",
                    "workflow"):
            self.assertNotIn(key, seg)

    def test_switch_restores_metadata_both_ways(self):
        seg = self._seg()
        self.assertTrue(longform_plan.switch_version(seg, "old.mp4"))
        self.assertEqual(seg["quality"]["brightness_mean"], 90.0)
        self.assertEqual(seg["ai_qc"]["score"], 70)
        self.assertEqual(seg["gen_elapsed_s"], 280.0)
        self.assertEqual(seg["workflow"], "wf-old")
        back = seg["history"][-1]
        self.assertEqual(back["video_file"], "new.mp4")
        self.assertEqual(back["ai_qc"]["score"], 90)
        self.assertEqual(back["gen_elapsed_s"], 320.0)
        self.assertTrue(longform_plan.switch_version(seg, "new.mp4"))
        self.assertEqual(seg["ai_qc"]["score"], 90)
        self.assertEqual(seg["gen_elapsed_s"], 320.0)

    def test_switch_to_legacy_version_clears_metadata(self):
        seg = self._seg(history=[{"video_file": "legacy.mp4",
                                  "produced_seconds": 6.0,
                                  "task_id": "t", "ts": 1.0,
                                  "reason": "rerun"}])
        self.assertTrue(longform_plan.switch_version(seg, "legacy.mp4"))
        for key in ("quality", "ai_qc", "gen_elapsed_s", "workflow"):
            self.assertNotIn(key, seg, "旧版没留的账目清除，不串版")

    def test_history_limit_five(self):
        self.assertEqual(longform_plan.HISTORY_LIMIT, 5)
        seg = self._seg(history=[])
        for i in range(7):
            seg["video_file"] = f"v{i}.mp4"
            seg["status"] = "succeeded"
            longform_plan._archive_segment(seg, "rerun")
        self.assertEqual([h["video_file"] for h in seg["history"]],
                         ["v2.mp4", "v3.mp4", "v4.mp4", "v5.mp4", "v6.mp4"])

    def test_longform_switch_keeps_restored_quality(self):
        self.write_job([self._seg()])
        with mock.patch.object(longform, "_attach_segment_quality") as attach:
            job = longform.switch_version(self.jid, "seg_a", "old.mp4")
        attach.assert_not_called()
        seg = job["segments"][0]
        self.assertEqual(seg["quality"]["brightness_mean"], 90.0)
        self.assertEqual(seg["ai_qc"]["score"], 70)
        self.assertEqual(self.on_disk()["segments"][0]["ai_qc"]["score"], 70)


if __name__ == "__main__":
    unittest.main()
