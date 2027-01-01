"""配方切换保真：真实执行模式/工作流同步，缓存失效、锁定原子性及合片母带。"""
from __future__ import annotations

import copy
import hashlib
import math
import pathlib
import subprocess
import tempfile
import unittest
from array import array
from unittest import mock

from app import longform, longform_locks, longform_plan, longform_profile, procutil


def fixture():
    return {"id": "c" * 32, "recipe_id": "h3-multiref", "audio_mode": "condition",
            "orchestration": "segmented", "status": "done", "total_seconds": 4,
            "audio": {"url": "node:master", "duration": 4, "local": "old.wav"},
            "images": [], "videos": [], "audios": [], "notes": [],
            "workflows": {"first": "old.json", "continuations": ["old-cont.json"]},
            "progress": {}, "result": {"url": "/old.mp4"},
            "segments": [{"index": i, "segmentId": f"s{i}", "start": (i-1)*2,
                          "end": i*2, "duration": 2, "status": "succeeded",
                          "video_file": f"v{i}.mp4", "audio_file": "old-part.wav",
                          "local_wav": "old-part.wav"} for i in (1, 2)]}


def edit(job, patch):
    return longform_profile.edit(job, patch, longform.recipe, longform_plan.apply_edit)


class ProfileTests(unittest.TestCase):
    def test_recover_failed_whole_as_separate_staged_draft(self):
        old = dict(fixture(), orchestration="whole", status="failed", result=None,
                   recipe_id="h3-song-continuum", node_id="director", canvas_id="canvas")
        before = copy.deepcopy(old)
        draft = [{"segmentId": "s1", "start": 0, "end": 2, "prompt": "当前手改词"},
                 {"segmentId": "s2", "start": 2, "end": 4, "video_file": "forged.mp4"}]
        node = {"id": "director", "jobId": old["id"], "type": "longform", "segments": [
            {"segmentId": "s2", "status": "succeeded", "videoFile": "missing.mp4"},
            {"segmentId": "s1", "status": "succeeded", "videoFile": "existing.mp4"}]}
        patch = {"recipe_id": "h3-multiref", "total_seconds": 4, "recover_segments": draft}
        with mock.patch.object(longform, "load_job", return_value=old), \
                mock.patch.object(longform_profile.canvas_store, "load_canvas", return_value={"nodes": [node]}), \
                mock.patch.object(longform.media, "resolve_comfy_local", side_effect=lambda f, k: f == "existing.mp4"), \
                mock.patch.object(longform, "_persist") as save, mock.patch.object(longform.threading, "Thread") as start:
            job = longform.edit_job(old["id"], patch)
            self.assertNotEqual(job["id"], old["id"])
            self.assertEqual(job["recovered_from"], old["id"])
            self.assertEqual((job["status"], job["audio_mode"]), ("staged", "condition"))
            self.assertEqual(job["segments"][0]["video_file"], "existing.mp4")
            self.assertEqual(job["segments"][0]["prompt"], "当前手改词")
            self.assertEqual(job["segments"][1]["status"], "pending")
            self.assertNotIn("video_file", job["segments"][1])
            self.assertEqual(old, before)
            node["jobId"] = "another"
            with self.assertRaises(longform.LongformError):
                longform.edit_job(old["id"], patch)
            old["status"] = "running"
            with self.assertRaises(longform.LongformError):
                longform.edit_job(old["id"], patch)
            save.assert_called_once_with(job)
            start.assert_not_called()

    def test_same_node_replacement_invalidates_old_drive_cache(self):
        with tempfile.TemporaryDirectory(prefix="lf_source_") as tmp:
            root = pathlib.Path(tmp)
            first, second = root / "first.wav", root / "second.wav"
            first.write_bytes(b"old source")
            second.write_bytes(b"replacement source")
            job = fixture()
            longform_profile.bind_audio_source(job, first)
            job["audio"]["duration"] = 4
            job["segments"][0].update(audio_file="cached.wav", local_wav="cached.wav")
            longform_profile.bind_audio_source(job, first)
            self.assertEqual(job["segments"][0]["audio_file"], "cached.wav")
            self.assertEqual(job["audio"]["duration"], 4)
            longform_profile.bind_audio_source(job, second)
            self.assertEqual(job["audio"]["url"], "node:master")
            self.assertEqual(job["audio"]["local"], str(second))
            self.assertNotIn("duration", job["audio"])
            self.assertTrue(all("audio_file" not in s for s in job["segments"]))
            self.assertEqual(first.read_bytes(), b"old source")

    def test_same_path_content_change_and_legacy_cache_are_invalidated(self):
        with tempfile.TemporaryDirectory(prefix="lf_source_") as tmp:
            source = pathlib.Path(tmp) / "master.wav"
            source.write_bytes(b"old")
            job = fixture()
            longform_profile.bind_audio_source(job, source)
            self.assertTrue(all("local_wav" not in s for s in job["segments"]))
            job["segments"][0]["audio_file"] = "old.wav"
            source.write_bytes(b"new longer source")
            longform_profile.bind_audio_source(job, source)
            self.assertNotIn("audio_file", job["segments"][0])

    def test_unreadable_master_does_not_change_job(self):
        with tempfile.TemporaryDirectory(prefix="lf_source_") as tmp:
            job = fixture()
            before = copy.deepcopy(job)
            with self.assertRaises(longform.LongformError):
                longform_profile.bind_audio_source(job, pathlib.Path(tmp) / "missing.wav")
            self.assertEqual(job, before)

    def test_mode_switch_syncs_both_workflows_and_keeps_existing_results(self):
        job = fixture()
        original = copy.deepcopy(job["segments"])
        out = edit(job, {"recipe_id": "h3-song", "audio": {"url": "node:master"}})
        spec = longform.recipe("h3-song")
        self.assertTrue(out["changed"])
        self.assertEqual(job["audio_mode"], "drive")
        self.assertEqual(job["workflows"], {"first": spec["first_workflow"],
                                          "continuations": spec["continuation_workflows"]})
        self.assertEqual(job["result"], {"url": "/old.mp4"})
        self.assertEqual([s["video_file"] for s in job["segments"]],
                         [s["video_file"] for s in original])
        self.assertTrue(all("audio_file" not in s and "local_wav" not in s
                            for s in job["segments"]))
        self.assertNotIn("duration", job["audio"])
        self.assertFalse(edit(job, {"recipe_id": "h3-song"})["changed"])

    def test_custom_model_and_reverse_switch(self):
        job = fixture()
        edit(job, {"recipe_id": "h3-song", "first_workflow": "custom.json",
                   "continuation_workflows": []})
        self.assertEqual(job["workflows"], {"first": "custom.json", "continuations": []})
        edit(job, {"recipe_id": "h3-multiref", "audios": [{"url": "node:voice"}]})
        self.assertEqual(job["audio_mode"], "condition")
        self.assertEqual(job["audios"], [{"url": "node:voice"}])

    def test_changing_master_recuts_audio_even_without_recipe_change(self):
        job = fixture()
        edit(job, {"audio": {"url": "node:new-master"}})
        self.assertEqual(job["audio"]["url"], "node:new-master")
        self.assertNotIn("local", job["audio"])
        self.assertTrue(all("audio_file" not in s for s in job["segments"]))

    def test_invalid_profile_and_locked_edit_are_atomic(self):
        for patch in ({"recipe_id": "missing"}, {"recipe_id": "h3-song-continuum"},
                      {"recipe_id": "h3-song", "audio": {"url": ""}}):
            job = fixture()
            before = copy.deepcopy(job)
            with mock.patch.object(longform, "load_job", return_value=job), \
                    mock.patch.object(longform, "_persist") as persist:
                with self.assertRaises(longform.LongformError):
                    longform.edit_job(job["id"], patch)
                persist.assert_not_called()
            self.assertEqual(job, before)
        job = fixture()
        job["segments"][0]["edit_locked"] = True
        before = copy.deepcopy(job)
        with mock.patch.object(longform, "load_job", return_value=job):
            with self.assertRaises(longform.LongformError):
                longform.edit_job(job["id"], {"recipe_id": "h3-song"})
        self.assertEqual(job, before)

    def test_active_job_rejects_profile_switch_without_writes(self):
        job = fixture()
        job["status"] = "running"
        before = copy.deepcopy(job)
        with mock.patch.object(longform, "load_job", return_value=job):
            with self.assertRaises(longform.LongformError):
                longform.edit_job(job["id"], {"recipe_id": "h3-song"})
        self.assertEqual(job, before)


@unittest.skipUnless(procutil.ffmpeg_exe(), "需要 ffmpeg 验证实际合片音轨")
class ActualMasterMergeTests(unittest.TestCase):
    def run_ff(self, *args):
        return subprocess.run([procutil.ffmpeg_exe(), "-hide_banner", "-loglevel", "error",
                               "-y", *map(str, args)], check=True, capture_output=True).stdout

    def pcm(self, path):
        return array("h", self.run_ff("-i", path, "-vn", "-ac", "1", "-ar", "8000",
                                     "-f", "s16le", "pipe:1"))

    def test_changed_master_recuts_without_overwriting_previous_drive_files(self):
        with tempfile.TemporaryDirectory(prefix="lf_recut_") as tmp:
            root = pathlib.Path(tmp)
            source = root / "master.wav"
            self.run_ff("-f", "lavfi", "-i", "sine=frequency=317:duration=4", source)
            job = fixture()
            with mock.patch.object(longform.media, "media_path_for_save",
                                   side_effect=lambda name, kind: root / name), \
                    mock.patch.object(longform, "_upload_input", side_effect=lambda p, name: name), \
                    mock.patch.object(longform, "_inputs_present", return_value=True), \
                    mock.patch.object(longform, "_event"), \
                    mock.patch.object(longform.media_tools, "trim_audio",
                                      wraps=longform.media_tools.trim_audio) as trim:
                longform_profile.bind_audio_source(job, source)
                longform._cut_segments(job, source)
                first = pathlib.Path(job["segments"][0]["local_wav"])
                first_bytes = first.read_bytes()
                self.assertEqual(trim.call_count, 2)
                longform_profile.bind_audio_source(job, source)
                longform._cut_segments(job, source)
                self.assertEqual(trim.call_count, 2, "未换版的母带复用已有驱动音")
                self.run_ff("-f", "lavfi", "-i", "sine=frequency=631:duration=4", source)
                longform_profile.bind_audio_source(job, source)
                longform._cut_segments(job, source)
                second = pathlib.Path(job["segments"][0]["local_wav"])
                self.assertEqual(trim.call_count, 4, "同路径换母带后必须真实重切")
                self.assertNotEqual(first, second)
                self.assertEqual(first.read_bytes(), first_bytes, "旧驱动片段保留")
                self.assertNotEqual(self.pcm(first), self.pcm(second), "新驱动音必须随母带改变")

    def test_final_uses_master_samples_and_new_file_per_merge(self):
        with tempfile.TemporaryDirectory(prefix="lf_master_") as tmp:
            root = pathlib.Path(tmp)
            master = root / "master.wav"
            self.run_ff("-f", "lavfi", "-i", "sine=frequency=317:duration=4", master)
            before = hashlib.sha256(master.read_bytes()).hexdigest()
            for i in (1, 2):
                self.run_ff("-f", "lavfi", "-i", "color=c=navy:s=160x96:r=24:d=2",
                            "-f", "lavfi", "-i", "sine=frequency=947:duration=2",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                            "-shortest", root / f"v{i}.mp4")
            job = fixture()
            edit(job, {"recipe_id": "h3-song"})
            with mock.patch.object(longform, "JOBS_DIR", root / "jobs"), \
                    mock.patch.object(longform, "_job_ref_path", return_value=master), \
                    mock.patch.object(longform, "_persist"), \
                    mock.patch.object(longform.media, "schedule_warm_video"), \
                    mock.patch.object(longform.media, "resolve_comfy_local",
                                      side_effect=lambda name, kind: root / name), \
                    mock.patch.object(longform.media, "media_path_for_save",
                                      side_effect=lambda name, kind: root / name):
                longform._stage_merge(job)
                first = root / job["result"]["filename"]
                first_hash = hashlib.sha256(first.read_bytes()).hexdigest()
                job["status"] = "done"
                longform._stage_merge(job)
            self.assertNotEqual(first.name, job["result"]["filename"])
            self.assertEqual(hashlib.sha256(first.read_bytes()).hexdigest(), first_hash)
            self.assertEqual(hashlib.sha256(master.read_bytes()).hexdigest(), before)
            a, b = self.pcm(master), self.pcm(first)
            length = min(len(a), len(b))
            corr = sum(a[i]*b[i] for i in range(length)) / math.sqrt(
                sum(v*v for v in a[:length]) * sum(v*v for v in b[:length]))
            self.assertGreater(corr, 0.99, "合片必须使用母带采样而非模型自生音轨")


if __name__ == "__main__":
    unittest.main()
