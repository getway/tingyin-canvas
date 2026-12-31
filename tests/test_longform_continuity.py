"""接缝提示、逐版记录和真实工作流装配。隔离助手与执行器，不访问网络。"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("SIMPLE_HOME", tempfile.mkdtemp(prefix="lf-continuity-"))

from app import longform, longform_continuity as continuity, longform_plan, procutil


def draft(mode="drive", enabled=True):
    spec = next(r for r in longform.recipes()
                if longform.audio_mode(r) == mode and r.get("continuation_workflows"))
    return {
        "recipe_id": spec["id"], "audio_mode": mode, "ai_continuity": enabled,
        "workflows": {"first": spec["first_workflow"], "continuations": spec["continuation_workflows"]},
        "segments": [
            {"index": 1, "segmentId": "seg_first", "prompt": "抬手摸门把", "start": 0, "end": 8,
             "produced_seconds": 8.4, "video_file": "first.mp4", "status": "succeeded",
             "ai_qc": {"checks": {"props": "warn"}}},
            {"index": 2, "segmentId": "seg_second", "prompt": "推开门", "start": 8, "end": 16,
             "duration": 8, "anchor": True, "seam_note": "保持手势", "seed": 12},
        ],
    }


class ContinuityTests(unittest.TestCase):
    def _submit(self, job, anchor="ctx.mp4"):
        seg = job["segments"][1]
        drive = job["audio_mode"] == "drive"
        if not drive:
            job.update(video_files=["reference.mp4"], audio_files=["voice.wav"])
        with patch.object(procutil, "ffmpeg_exe", return_value="ffmpeg"), \
                patch("app.gen_api.submit", return_value={"task_id": "ok"}) as submit:
            longform._submit_segment(job, seg, 2, 2, "part.wav" if drive else "",
                                     ["portrait.png"], anchor, lambda _: None)
            submit.assert_called_once()
            return json.dumps(submit.call_args.args[0], ensure_ascii=False)

    def test_real_assembly_without_ai(self):
        with patch.object(continuity, "_assist") as ask:
            for mode in ("drive", "condition"):
                job = draft(mode, False)
                payload = self._submit(job)
                self.assertIn("ctx.mp4", payload)
                self.assertIn("portrait.png", payload)
                self.assertIn("推开门", payload)
                self.assertNotIn("抬手摸门把", payload)
                if mode == "drive":
                    self.assertIn("逐字同步", payload)
                    self.assertIn("part.wav", payload)
                    self.assertNotIn("音色条件", payload)
                else:
                    self.assertIn("音色条件", payload)
                    self.assertIn("reference.mp4", payload)
                    self.assertIn("voice.wav", payload)
                    self.assertNotIn("重新起唱", payload)
            ask.assert_not_called()

    def test_hard_cut_and_master_off(self):
        job = draft()
        seg = job["segments"][1]
        self.assertFalse(longform.segment_uses_anchor(job, seg, 1))
        for master, anchor in ((True, False), (False, True)):
            job["continuity_enabled"], seg["anchor"] = master, anchor
            self.assertFalse(longform.segment_uses_anchor(job, seg, 2))
        seg["continuity"] = {"source": "vision"}
        with patch.object(continuity, "_assist") as ask:
            body = self._submit(job, "")
            self.assertNotIn("【连续性】", body)
            self.assertNotIn("continuity", seg)
            ask.assert_not_called()

    def test_assistant_uses_trimmed_tail_and_qc_without_rewriting_draft(self):
        for mode, vision in (("drive", True), ("condition", False)):
            job = draft(mode)
            seg = job["segments"][1]
            with patch.object(longform, "_segment_local_video", return_value=Path("first.mp4")), \
                    patch.object(continuity, "_tail_frames", return_value=["frame-a", "frame-b"]) as capture, \
                    patch.object(continuity.routes_prompt_ai, "_pick", return_value=({}, "test")), \
                    patch.object(continuity.agent_vision, "supports_images", return_value=vision), \
                    patch.object(continuity.routes_prompt_ai, "_stream_text",
                                 return_value='{"bridge":"手掌保持压住门把，镜头顺势前移。"}') as ask:
                payload = self._submit(job)
            ask.assert_awaited_once()
            agent, msg, _, system, images = ask.await_args.args
            self.assertFalse(agent["native_tools"])
            self.assertIn("抬手摸门把", msg)
            self.assertIn("推开门", msg)
            self.assertIn("保持手势", msg)
            self.assertIn("道具", msg)
            self.assertIn("手掌保持压住门把", payload)
            self.assertEqual(seg["prompt"], "推开门")
            self.assertNotIn("frame-a", json.dumps(job))
            if vision:
                capture.assert_called_once_with(Path("first.mp4"), 8.0)
                self.assertEqual(images, ["frame-a", "frame-b"])
                self.assertIn("驱动音频", system)
                self.assertEqual(seg["continuity"]["source"], "vision")
            else:
                capture.assert_not_called()
                self.assertFalse(images)
                self.assertIn("音色条件", system)
                self.assertEqual(seg["continuity"]["source"], "text")

    def test_failures_fall_back_without_retries(self):
        for invalid in ('{"bridge":"<Audio 2> 改说新台词"}', 'not json', '{"bridge":5}'):
            with self.assertRaises((ValueError, continuity.longform_ai_qc.AiQcUnavailable)):
                continuity._parse(invalid)
        job = draft()
        with patch.object(continuity, "_assist", side_effect=TimeoutError("private")) as ask:
            payload = self._submit(job)
            ask.assert_called_once()
        self.assertIn("驱动音频", payload)
        info = job["segments"][1]["continuity"]
        self.assertIn("超时", info["fallback"])
        self.assertNotIn("private", str(job))

    def test_patch_by_identity_and_restore(self):
        job = draft(enabled=False)
        job.update(status="staged", total_seconds=16)
        seg = job["segments"][1]
        seg.update(video_file="two.mp4", status="succeeded", continuity={"source": "rule"})
        longform_plan.apply_edit(job, {"ai_continuity": True, "segment_overrides": [
            {"index": 1, "segmentId": seg["segmentId"], "seam_note": "手腕向前"}]})
        self.assertEqual(seg["seam_note"], "手腕向前")
        self.assertTrue(job["ai_continuity"])
        self.assertEqual(seg["status"], "succeeded")
        longform_plan._archive_segment(seg, "rerun")
        self.assertNotIn("continuity", seg)
        seg.update(video_file="new.mp4", continuity={"source": "vision"})
        longform_plan.switch_version(seg, "two.mp4")
        self.assertEqual(seg["continuity"]["source"], "rule")

    def test_job_option_roundtrip_and_legacy_default(self):
        source = draft("condition")
        payload = {"recipe_id": source["recipe_id"], "total_seconds": 16,
                   "prompt": "人物推门", "segments": source["segments"],
                   "ai_continuity": True, "confirm_preflight": True}
        with patch.dict(longform._ACTIVE, {}, clear=True), \
                patch.object(longform.threading, "Thread"), \
                patch.object(longform, "_persist"):
            job = longform.create_job(payload)
        self.assertTrue(longform.job_summary(job, with_live=False)["ai_continuity"])
        self.assertEqual(job["segments"][1]["seam_note"], "保持手势")
        self.assertFalse(longform.job_summary({}, with_live=False)["ai_continuity"])
        job["status"] = "done"
        for seg in job["segments"]:
            seg.update(status="succeeded", video_file=str(seg["index"]) + ".mp4")
        longform_plan.apply_edit(job, {"ai_continuity": False})
        self.assertFalse(job["ai_continuity"])
        self.assertTrue(all(seg["status"] == "succeeded" for seg in job["segments"]))

    def test_ffmpeg_tail_precedes_padding(self):
        exe = procutil.ffmpeg_exe()
        if not exe:
            self.skipTest("缺少 ffmpeg")
        with tempfile.TemporaryDirectory(prefix="lf-frames-") as tmp:
            src = Path(tmp) / "clip.mp4"
            procutil.run_hidden([exe, "-loglevel", "error", "-f", "lavfi", "-i",
                                 "testsrc2=size=128x72:rate=24:duration=2", "-c:v", "mpeg4", str(src)],
                                check=True)
            with patch.object(procutil, "run_hidden", wraps=procutil.run_hidden) as run:
                frames = continuity._tail_frames(src, 1.5)
            self.assertEqual(len(frames), 2)
            self.assertNotEqual(*frames)
            self.assertEqual([cmd.args[0][cmd.args[0].index("-ss") + 1] for cmd in run.call_args_list],
                             ["0.950", "1.420"])

    def test_context_trim_fps_matches_align_plan_frame_count(self):
        """接续源裁切与 align_plan 按 24fps 同口径整帧对齐，避免非整数切点丢 1 帧。"""
        cases = [
            {"index": 1, "start": 0.0, "end": 6.44, "produced_seconds": 6.583, "video_file": "a.mp4"},
            {"index": 2, "start": 6.44, "end": 16.46, "produced_seconds": 10.625, "video_file": "b.mp4"},
            {"index": 3, "start": 16.46, "end": 25.0, "produced_seconds": 9.208, "video_file": "c.mp4"},
        ]
        plan = longform.align_plan(cases, fps=24)
        for seg, clip in zip(cases, plan["clips"]):
            self.assertEqual(continuity.context_trim(seg, fps=24), clip["trim_to"])
        # 具体核验 10.02s (240.48 帧) → 240/24 = 10.0s（而非 10.02s 触发 ffmpeg 输出 241 帧）
        self.assertEqual(continuity.context_trim(cases[1], fps=24), 10.0)

    def test_trim_video_handles_mute_source_and_atomic_context_copy(self):
        """无音轨源片裁剪自动补静音轨不报错，接续源走原子落盘且不留临时文件，失败显式记原因。"""
        exe = procutil.ffmpeg_exe()
        probe = procutil.ffprobe_exe()
        if not exe or not probe:
            self.skipTest("缺少 ffmpeg/ffprobe")
        with tempfile.TemporaryDirectory(prefix="lf-mute-") as tmp:
            td = Path(tmp)
            mute = td / "mute.mp4"
            procutil.run_hidden([exe, "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                                 "testsrc2=size=64x64:rate=24:duration=3",
                                 "-c:v", "libx264", "-pix_fmt", "yuv420p", str(mute)], check=True)
            # 2.02s = 48.48 帧 → 整帧对齐 48 帧 = 2.000s
            dest = td / "lf_12345678_ctx_02.mp4"
            prev = {"start": 0.0, "end": 2.02, "produced_seconds": 3.0}
            trim_to = continuity.context_trim(prev, fps=24)
            self.assertEqual(trim_to, 2.0)
            ok, reason = continuity.stage_context_file(
                longform._trim_video, lambda: exe, mute, dest, trim_to)
            self.assertTrue(ok, reason)
            self.assertTrue(dest.is_file())
            self.assertEqual(list(td.glob("*.tmp*")), [])
            # 验证精确输出 48 帧且带静音音轨（后续 concat 不会因缺音轨失败）
            out = procutil.run_hidden(
                [probe, "-v", "error", "-show_streams", "-of", "json", str(dest)],
                check=True).stdout.decode("utf-8", "ignore")
            streams = json.loads(out).get("streams") or []
            vs = next(s for s in streams if s.get("codec_type") == "video")
            aus = next((s for s in streams if s.get("codec_type") == "audio"), None)
            self.assertEqual(int(vs.get("nb_frames") or 0), 48)
            self.assertIsNotNone(aus)
            # 裁剪失败分支：回退整段拷贝且显式带出原因，不残留临时文件
            dest2 = td / "lf_12345678_ctx_03.mp4"
            ok2, reason2 = continuity.stage_context_file(
                lambda *a, **k: False, lambda: exe, mute, dest2, 2.0,
                err_getter=lambda: "mock ffmpeg fail")
            self.assertFalse(ok2)
            self.assertIn("mock ffmpeg fail", reason2)
            self.assertTrue(dest2.is_file())
            self.assertEqual(dest2.stat().st_size, mute.stat().st_size)
            self.assertEqual(list(td.glob("*.tmp*")), [])
            self.assertEqual(list(td.glob("*.cp*")), [])


if __name__ == "__main__":
    unittest.main()
