# -*- coding: utf-8 -*-
"""长视频优化后端：素材上传压缩 / 逐段质量门 / 清单门控（run-selected、
rerun-all）。restory 总时长推导在 test_longform_restory.py。

运行：python -m unittest tests.test_longform_optimize
"""
from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
os.environ.setdefault("SIMPLE_HOME",
                      tempfile.mkdtemp(prefix="lf_optimize_home_"))

from app import longform, longform_quality  # noqa: E402

FFMPEG = shutil.which("ffmpeg")


def _seg(index, duration=8.0, prompt="画面描述", status="pending", **kw):
    start = (index - 1) * duration
    row = {"index": index, "segmentId": f"seg_{index - 1}",
           "start": start, "end": start + duration, "duration": duration,
           "prompt": prompt, "seed": -1, "status": status,
           "anchor": False, "dialogue": "", "images": None,
           "ref_mode": "inherit"}
    row.update(kw)
    return row


def _job(segments, **kw):
    job = {"id": "a" * 32, "status": "staged", "canvas_id": "",
           "node_id": "", "recipe_id": "h3-multiref",
           "audio_mode": "condition", "total_seconds": 40.0,
           "target_seconds": 12.0, "megapixels": 0.7,
           "continuity_enabled": True, "prompt": "统一提示词",
           "segment_prompts": [], "images": [], "videos": [], "audios": [],
           "audio": {"url": ""}, "post": None,
           "workflows": {"first": "canvas/WF-13-h3-lossless-canvas.json",
                         "continuations": []},
           "segments": segments, "run_requests": {}, "notes": [],
           "progress": {}, "result": None, "error": ""}
    job.update(kw)
    return job


class UploadCompressionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_ref_"))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def _image(self, name, size, color, mode="RGB"):
        from PIL import Image
        path = self.tmp / name
        Image.new(mode, size, color).save(path)
        return path

    def test_large_image_resized_to_1536_jpeg(self):
        src = self._image("big.png", (3000, 1000), (200, 40, 40))
        up_path, up_name, record, tmp = longform._compress_ref_image(
            src, "big.png")
        self.addCleanup(lambda: tmp and tmp.unlink(missing_ok=True))
        self.assertEqual(up_name, "big_lf1536.jpg")
        self.assertTrue(record["compressed"])
        self.assertEqual(record["original_size"], [3000, 1000])
        self.assertEqual(record["uploaded_size"], [1536, 512])
        self.assertEqual(record["original_bytes"], src.stat().st_size)
        self.assertEqual(record["uploaded_bytes"], up_path.stat().st_size)
        from PIL import Image
        with Image.open(up_path) as img:
            self.assertEqual(img.format, "JPEG")
            self.assertEqual(img.size, (1536, 512))

    def test_transparent_png_keeps_png_and_alpha(self):
        src = self._image("cut.png", (2000, 500), (10, 20, 30, 128),
                          mode="RGBA")
        up_path, up_name, record, tmp = longform._compress_ref_image(
            src, "cut.png")
        self.addCleanup(lambda: tmp and tmp.unlink(missing_ok=True))
        self.assertEqual(up_name, "cut_lf1536.png")
        self.assertEqual(record["format"], "png")
        from PIL import Image
        with Image.open(up_path) as img:
            self.assertEqual(img.format, "PNG")
            self.assertEqual(img.size, (1536, 384))
            self.assertEqual(img.getchannel("A").getextrema(), (128, 128))

    def test_palette_transparency_keeps_png(self):
        from PIL import Image
        src = self.tmp / "pal.png"
        img = Image.new("P", (1800, 200), 0)
        img.info["transparency"] = 0
        img.save(src)
        _p, up_name, record, tmp = longform._compress_ref_image(src, "pal.png")
        self.addCleanup(lambda: tmp and tmp.unlink(missing_ok=True))
        self.assertEqual(up_name, "pal_lf1536.png")
        self.assertEqual(record["format"], "png")

    def test_corrupt_image_falls_back_to_original(self):
        src = self.tmp / "bad.png"
        src.write_bytes(b"not an image at all")
        up_path, up_name, record, tmp = longform._compress_ref_image(
            src, "bad.png")
        self.assertEqual((up_path, up_name, tmp), (src, "bad.png", None))
        self.assertFalse(record["compressed"])
        self.assertIn("error", record)
        self.assertEqual(record["uploaded_bytes"], record["original_bytes"])

    def test_ensure_input_ref_compresses_and_records(self):
        src = self._image("hero.png", (2400, 2400), (30, 90, 160))
        uploaded, records = {}, []
        with mock.patch.object(longform, "_ref_path", return_value=src), \
                mock.patch.object(longform, "_input_present",
                                  return_value=False), \
                mock.patch.object(
                    longform, "_upload_input",
                    side_effect=lambda p, n: uploaded.update(
                        path=p, name=n, size=p.stat().st_size) or n):
            name = longform._ensure_input_ref(
                "/assets/input/hero.png", kind="image",
                record=records.append)
        self.assertEqual(name, "hero_lf1536.jpg")
        self.assertEqual(uploaded["name"], "hero_lf1536.jpg")
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["original_bytes"], src.stat().st_size)
        self.assertEqual(records[0]["uploaded_bytes"], uploaded["size"])

    def test_audio_video_upload_untouched(self):
        for kind, fname in (("audio", "voice.wav"), ("video", "ref.mp4")):
            src = self.tmp / fname
            src.write_bytes(b"x" * 4096)
            with mock.patch.object(longform, "_ref_path", return_value=src), \
                    mock.patch.object(longform, "_input_present",
                                      return_value=False), \
                    mock.patch.object(longform, "_upload_input",
                                      side_effect=lambda p, n: n) as up:
                name = longform._ensure_input_ref(
                    f"/assets/input/{fname}", kind=kind,
                    record=lambda info: self.fail("音视频不该压缩"))
            self.assertEqual(name, fname)
            up.assert_called_once_with(src, fname)

    def test_shared_media_records_compression_on_job(self):
        src = self._image("scene.png", (2000, 1000), (80, 80, 20))
        job = _job([_seg(1)], images=[{"url": "/assets/input/scene.png"}],
                   image_files=[], video_files=[], audio_files=[])
        with mock.patch.object(longform, "_ref_path", return_value=src), \
                mock.patch.object(longform, "_input_present",
                                  return_value=False), \
                mock.patch.object(longform, "_slot_limit", return_value=0), \
                mock.patch.object(longform, "_upload_input",
                                  side_effect=lambda p, n: n), \
                mock.patch.object(longform, "_persist", lambda j: None):
            longform._ensure_shared_media(job)
        self.assertEqual(job["image_files"], ["scene_lf1536.jpg"])
        rows = job["upload_compression"]
        self.assertEqual(len(rows), 1)
        self.assertGreater(rows[0]["original_bytes"], 0)
        self.assertGreater(rows[0]["uploaded_bytes"], 0)
        self.assertTrue(any("上传前压缩" in n["note"]
                            for n in job["notes"]))


class QualityPureTests(unittest.TestCase):
    def test_black_warning(self):
        out = longform_quality.analyze_brightness([0, 2, 5, 200])
        self.assertEqual(out["black_ratio"], 0.75)
        self.assertEqual([w["type"] for w in out["warnings"]], ["black"])

    def test_dark_shift_both_directions(self):
        dark = longform_quality.analyze_brightness([30, 30], prev_mean=180)
        self.assertEqual([w["type"] for w in dark["warnings"]],
                         ["dark_shift"])
        self.assertIn("骤暗", dark["warnings"][0]["message"])
        bright = longform_quality.analyze_brightness([220], prev_mean=60)
        self.assertIn("骤亮", bright["warnings"][0]["message"])

    def test_normal_no_warnings(self):
        out = longform_quality.analyze_brightness([100, 110, 105],
                                                  prev_mean=98)
        self.assertEqual(out["warnings"], [])
        self.assertAlmostEqual(out["brightness_mean"], 105, places=1)

    def test_missing_file_records_error_no_warning(self):
        out = longform_quality.check_segment_video("/no/such/file.mp4")
        self.assertEqual(out["warnings"], [])
        self.assertIn("error", out)


@unittest.skipUnless(FFMPEG, "无 ffmpeg 跳过真抽帧")
class QualityFfmpegTests(unittest.TestCase):
    def _clip(self, tmp, name, color):
        path = pathlib.Path(tmp) / name
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i",
             f"color=c={color}:s=64x64:r=10:d=2",
             "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)],
            check=True, timeout=60)
        return path

    def test_black_and_white_clips(self):
        with tempfile.TemporaryDirectory() as tmp:
            black = self._clip(tmp, "black.mp4", "black")
            white = self._clip(tmp, "white.mp4", "white")
            out_black = longform_quality.check_segment_video(black)
            self.assertGreaterEqual(out_black["frames"], 1)
            self.assertEqual(out_black["black_ratio"], 1.0)
            self.assertIn("black",
                          [w["type"] for w in out_black["warnings"]])
            out_white = longform_quality.check_segment_video(
                white, prev_mean=out_black["brightness_mean"])
            self.assertGreater(out_white["brightness_mean"], 200)
            self.assertIn("dark_shift",
                          [w["type"] for w in out_white["warnings"]])

    def test_attach_stores_segment_quality(self):
        with tempfile.TemporaryDirectory() as tmp:
            black = self._clip(tmp, "seg2.mp4", "black")
            seg1 = _seg(1, status="succeeded", video_file="s1.mp4",
                        quality={"brightness_mean": 190.0, "warnings": [],
                                 "confirmed": False})
            seg2 = _seg(2, status="succeeded", video_file="s2.mp4")
            job = _job([seg1, seg2])
            with mock.patch.object(longform, "_segment_local_video",
                                   return_value=black), \
                    mock.patch.object(longform, "_persist", lambda j: None):
                quality = longform._attach_segment_quality(job, seg2)
            self.assertIs(seg2["quality"], quality)
            types = [w["type"] for w in quality["warnings"]]
            self.assertEqual(types, ["black", "dark_shift"])
            self.assertTrue(any("质量警告" in n["note"]
                                for n in job["notes"]))


class QualityMergeGateTests(unittest.TestCase):
    def _warned_job(self):
        segs = [_seg(1, status="succeeded", video_file="s1.mp4",
                     quality={"brightness_mean": 3.0, "black_ratio": 1.0,
                              "frames": 8, "confirmed": False,
                              "warnings": [{"type": "black",
                                            "message": "黑帧占比 100%",
                                            "black_ratio": 1.0}]}),
                _seg(2, status="succeeded", video_file="s2.mp4")]
        return _job(segs)

    def test_merge_blocked_then_confirm_quality_passes(self):
        job = self._warned_job()
        started = []
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_persist", lambda j: None), \
                mock.patch.object(
                    longform, "_start_thread",
                    side_effect=lambda j: started.append(j) or j):
            with self.assertRaises(longform.LongformError) as ctx:
                longform.merge_job(job["id"])
            warnings = ctx.exception.quality_warnings
            self.assertEqual([(w["index"], w["type"]) for w in warnings],
                             [(1, "black")])
            self.assertEqual(started, [], "被拦时不启动合并")
            out = longform.merge_job(job["id"], confirm_quality=True)
        self.assertEqual(len(started), 1)
        self.assertTrue(out["segments"][0]["quality"]["confirmed"])
        self.assertNotIn("confirm_quality", out, "一次性放行不留永久免检")
        self.assertEqual(
            longform_quality.unconfirmed_warnings(out["segments"]), [])
        self.assertTrue(any("confirm_quality" in n["note"]
                            for n in job["notes"]))

    def test_auto_merge_blocked_goes_staged_not_done(self):
        job = self._warned_job()
        job["status"] = "running"
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_persist", lambda j: None), \
                mock.patch.object(longform, "_stage_analyze_cut",
                                  lambda j: None), \
                mock.patch.object(longform, "_stage_generate",
                                  lambda j: None), \
                mock.patch.object(longform, "_stage_merge") as merge:
            longform._run_job_inner(job["id"], job)
        merge.assert_not_called()
        self.assertEqual(job["status"], "staged")
        self.assertTrue(any("质量门拦截" in n["note"]
                            for n in job["notes"]))

    def test_merge_route_409_with_warning_list(self):
        from fastapi import HTTPException
        from app import routes_longform
        job = self._warned_job()
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_persist", lambda j: None):
            with self.assertRaises(HTTPException) as ctx:
                routes_longform.merge_job(job["id"], {})
        self.assertEqual(ctx.exception.status_code, 409)
        detail = ctx.exception.detail
        self.assertEqual(detail["confirm_field"], "confirm_quality")
        self.assertEqual(detail["quality_warnings"][0]["type"], "black")


class PreflightGateTests(unittest.TestCase):
    def _run(self, job, payload):
        started = []
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_persist", lambda j: None), \
                mock.patch.object(
                    longform, "_start_thread",
                    side_effect=lambda j: started.append(j) or j):
            out = longform.run_job(job["id"], payload)
        return out, started

    def test_run_selected_blocker_intercepts_before_archive(self):
        seg = _seg(1, prompt="", status="succeeded",
                   video_file="old.mp4")
        job = _job([seg, _seg(2)], prompt="")
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_persist", lambda j: None), \
                mock.patch.object(longform, "_start_thread") as start:
            with self.assertRaises(longform.LongformError) as ctx:
                longform.run_job(job["id"], {"run_scope": {
                    "mode": "selected", "segment_ids": ["seg_0"]}})
        self.assertTrue(any("没有提示词" in b
                            for b in ctx.exception.preflight_blockers))
        start.assert_not_called()
        # 被拦时旧产物不归档、段状态不动
        self.assertEqual(seg["status"], "succeeded")
        self.assertEqual(seg["video_file"], "old.mp4")
        self.assertNotIn("history", seg)

    def test_run_selected_confirm_preflight_passes_and_records(self):
        seg = _seg(1, prompt="", status="succeeded",
                   video_file="old.mp4")
        job = _job([seg, _seg(2)], prompt="")
        out, started = self._run(job, {
            "confirm_preflight": True,
            "run_scope": {"mode": "selected", "segment_ids": ["seg_0"]}})
        self.assertEqual(len(started), 1)
        self.assertEqual(seg["status"], "pending")
        records = out["preflight_confirmations"]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["mode"], "run-selected")
        self.assertTrue(records[0]["blockers"])
        self.assertTrue(any("confirm 放行" in n["note"]
                            for n in job["notes"]))

    def test_run_selected_allows_over_12s_segment_without_confirm(self):
        seg = _seg(1, duration=20.0, status="pending")
        job = _job([seg, _seg(2)])
        _out, started = self._run(job, {"run_scope": {
            "mode": "selected", "segment_ids": ["seg_0"]}})
        self.assertEqual(len(started), 1)
        self.assertNotIn("preflight_confirmations", job)

    def test_rerun_all_blocker_and_scope_confirm(self):
        job = _job([_seg(1), _seg(2, prompt="")], prompt="")
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_persist", lambda j: None), \
                mock.patch.object(longform, "_start_thread") as start:
            with self.assertRaises(longform.LongformError) as ctx:
                longform.run_job(job["id"],
                                 {"run_scope": {"mode": "all"}})
        self.assertTrue(any("没有提示词" in b
                            for b in ctx.exception.preflight_blockers))
        start.assert_not_called()
        out, started = self._run(job, {"run_scope": {
            "mode": "all", "confirm": True}})
        self.assertEqual(len(started), 1)
        self.assertEqual(out["preflight_confirmations"][0]["mode"], "run-all")
        self.assertTrue(out["run_scope"].get("confirm"))

    def test_unselected_blocker_does_not_block_selected(self):
        job = _job([_seg(1), _seg(2, prompt="")], prompt="")
        _out, started = self._run(job, {"run_scope": {
            "mode": "selected", "segment_ids": ["seg_0"]}})
        self.assertEqual(len(started), 1)
        self.assertNotIn("preflight_confirmations", job)

    def test_create_with_scope_blocker_then_confirm(self):
        segments = [_seg(1, prompt=""), _seg(2, prompt="有词")]
        payload = {"recipe_id": "h3-multiref", "total_seconds": 16,
                   "prompt": "", "segments": segments,
                   "run_scope": {"mode": "selected",
                                 "segment_ids": ["seg_0"]}}
        with mock.patch.object(longform.threading, "Thread") as thread, \
                mock.patch.object(longform, "_persist", lambda j: None):
            with self.assertRaises(longform.LongformError) as ctx:
                longform.create_job(payload)
            self.assertTrue(ctx.exception.preflight_blockers)
            thread.assert_not_called()
            payload["confirm_preflight"] = True
            job = longform.create_job(payload)
        self.addCleanup(lambda: longform._ACTIVE.pop(job["id"], None))
        self.assertEqual(job["preflight_confirmations"][0]["mode"],
                         "create-run-selected")

    def test_run_route_409_with_blockers(self):
        from fastapi import HTTPException
        from app import routes_longform
        job = _job([_seg(1, prompt="")], prompt="")
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_persist", lambda j: None):
            with self.assertRaises(HTTPException) as ctx:
                routes_longform.run_job(job["id"], {"run_scope": {
                    "mode": "selected", "segment_ids": ["seg_0"]}})
        self.assertEqual(ctx.exception.status_code, 409)
        detail = ctx.exception.detail
        self.assertEqual(detail["confirm_field"], "confirm_preflight")
        self.assertTrue(detail["preflight_blockers"])
        self.assertIn("rows", detail["preflight"])


if __name__ == "__main__":
    unittest.main()
