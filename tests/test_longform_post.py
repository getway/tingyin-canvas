# -*- coding: utf-8 -*-
"""长视频导演台后期 BGM+字幕内嵌（后端线）。

覆盖：post 归一/非法、cues 时间轴与 SRT 一致、preflight blocker
（BGM 不存在/烧字幕无台词）、命令构造含 sidechain/ass、持久化
（create/edit 仅 post/set_post/merge 更新）、无后期旧行为（mock merge
不调后期）、ffmpeg 小样本真烧字幕+BGM 真混抽帧验像素。
运行：python -m unittest tests.test_longform_post
"""
from __future__ import annotations

import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
import uuid
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import (config, longform, longform_post, longform_preflight,  # noqa: E402
                 studio_post)

FFMPEG = shutil.which("ffmpeg")

POST = {"bgm": {"file": "/assets/input/bgm.mp3", "volume": 0.3,
                "loop": True, "fade_in": 1, "fade_out": 2},
        "subtitle": {"burn": True, "style": "vertical",
                     "speaker_prefix": True},
        "audio_policy": "duck"}


def _job(**kw):
    base = {"id": "a" * 32, "title": "测试片", "status": "staged",
            "prompt": "统一词", "total_seconds": 16, "megapixels": 0.7,
            "audio_mode": "condition", "images": [], "videos": [],
            "audios": [], "result": None, "notes": [],
            "progress": {"stage": "待生成", "segment": 0, "total": 2},
            "segments": [
                {"index": 1, "segmentId": "seg_1", "start": 0, "end": 8,
                 "duration": 8, "prompt": "画面：教室。林晚：你好呀",
                 "status": "succeeded", "video_file": "v1.mp4"},
                {"index": 2, "segmentId": "seg_2", "start": 8, "end": 16,
                 "duration": 8, "prompt": "走廊",
                 "dialogue": "旁白：天亮了", "status": "pending"}]}
    base.update(kw)
    return base


class NormalizeTests(unittest.TestCase):
    def test_default_and_full(self):
        self.assertEqual(longform_post.normalize_post(None),
                         {"bgm": None,
                          "subtitle": {"burn": False, "style": "vertical",
                                       "speaker_prefix": False},
                          "audio_policy": "keep"})
        out = longform_post.normalize_post(POST)
        self.assertEqual(out["bgm"]["file"], "/assets/input/bgm.mp3")
        self.assertEqual(out["bgm"]["volume"], 0.3)
        self.assertTrue(out["subtitle"]["burn"])
        self.assertEqual(out["audio_policy"], "duck")
        self.assertTrue(longform_post.post_active(out))
        self.assertFalse(longform_post.post_active(
            longform_post.normalize_post(None)))
        # 只烧字幕也算活跃；只改 policy 不算
        self.assertTrue(longform_post.post_active(
            {"subtitle": {"burn": True}}))
        self.assertFalse(longform_post.post_active(
            {"audio_policy": "mute", "subtitle": {"burn": False}}))

    def test_bgm_clear_clamp_and_url_fallback(self):
        out = longform_post.normalize_post(
            {"bgm": {"file": "", "volume": 0.5}})
        self.assertIsNone(out["bgm"])
        out = longform_post.normalize_post(
            {"bgm": {"url": "/assets/input/x.wav", "volume": 5,
                     "fade_in": 99, "loop": "false"}})
        self.assertEqual(out["bgm"]["file"], "/assets/input/x.wav")
        self.assertEqual(out["bgm"]["volume"], 1.0)      # studio 口径 clamp
        self.assertEqual(out["bgm"]["fade_in"], 10.0)
        self.assertFalse(out["bgm"]["loop"])

    def test_illegal_explicit_errors(self):
        bad = [
            ("neon style", {"subtitle": {"style": "neon"}}),
            ("policy", {"audio_policy": "loud"}),
            ("bgm url", {"bgm": {"file": "https://x.com/a.mp3"}}),
            ("bgm not audio", {"bgm": {"file": "note.txt"}}),
            ("bgm type", {"bgm": "bgm.mp3"}),
            ("subtitle type", {"subtitle": "yes"}),
            ("burn type", {"subtitle": {"burn": "maybe"}}),
        ]
        for label, raw in bad:
            with self.subTest(label=label):
                with self.assertRaises(longform_post.LongformPostError):
                    longform_post.normalize_post(raw)
        with self.assertRaises(longform_post.LongformPostError):
            longform_post.normalize_post("post")
        # longform 层翻成 LongformError（路由 400）
        with self.assertRaises(longform.LongformError):
            longform._norm_post({"audio_policy": "loud"})


class CueTests(unittest.TestCase):
    ROWS = [{"index": 1, "start": 0, "end": 8, "dialogue": "林晚：你好呀"},
            {"index": 2, "start": 8, "end": 16,
             "dialogue": "旁白：天亮了\n林晚：我们走吧，今天一定要把话说清楚才行"}]

    def test_single_sentence_fills_segment(self):
        cues = longform_post.build_cues(self.ROWS[:1], speaker_prefix=True)
        self.assertEqual(len(cues), 1)
        self.assertEqual((cues[0]["start_s"], cues[0]["end_s"]), (0.0, 8.0))
        self.assertEqual(cues[0]["text"], "林晚：你好呀")
        plain = longform_post.build_cues(self.ROWS[:1])
        self.assertEqual(plain[0]["text"], "你好呀")

    def test_multi_sentence_est_distribution(self):
        cues = longform_post.build_cues(self.ROWS, speaker_prefix=True)
        seg2 = [c for c in cues if c["segment_index"] == 2]
        self.assertEqual(seg2[0]["start_s"], 8.0)
        self.assertEqual(seg2[-1]["end_s"], 16.0)       # 末句收在段尾
        self.assertLess(seg2[0]["end_s"], seg2[1]["start_s"] + 0.001)
        # 短句 est 小 → 占时比长句短（按 est 比例分布）
        self.assertLess(seg2[0]["end_s"] - seg2[0]["start_s"],
                        seg2[-1]["end_s"] - seg2[-1]["start_s"])
        starts = [c["start_s"] for c in cues]
        self.assertEqual(starts, sorted(starts))

    def test_wrap_split_long_line(self):
        rows = [{"index": 1, "start": 0, "end": 10,
                 "dialogue": "林晚：" + "我等了你整整三年今天终于见到你了" * 3}]
        cues = longform_post.build_cues(rows)
        self.assertGreater(len(cues), 1)                # 超 2 行拆条
        for cue in cues:
            self.assertLessEqual(len(cue["text"].split("\n")), 2)
            for line in cue["text"].split("\n"):
                self.assertLessEqual(len(line), studio_post.MAX_CHARS)
        self.assertEqual(cues[0]["start_s"], 0.0)
        self.assertEqual(cues[-1]["end_s"], 10.0)

    def test_srt_timeline_matches_build_cues(self):
        job = _job()
        rows = longform._export_rows(job)
        cues = longform_post.build_cues(rows, speaker_prefix=True)
        name, content, _media = longform.export_job(job, "srt")
        self.assertTrue(name.endswith("-字幕.srt"))
        # 既有 SRT 口径：单句占满段 + 说话人前缀
        self.assertIn("1\n00:00:00,000 --> 00:00:08,000\n林晚：你好呀",
                      content)
        self.assertIn("2\n00:00:08,000 --> 00:00:16,000\n旁白：天亮了",
                      content)
        self.assertEqual([(c["start_s"], c["end_s"]) for c in cues],
                         [(0.0, 8.0), (8.0, 16.0)])
        # 显式关前缀
        _n, plain, _m = longform.export_job(job, "srt", speaker_prefix=False)
        self.assertIn("\n你好呀", plain)
        self.assertNotIn("林晚：", plain)

    def test_ass_export_style_and_prefix(self):
        job = _job(post=POST)
        name, content, media = longform.export_job(job, "ass")
        self.assertTrue(name.endswith("-字幕.ass"))
        self.assertIn("PlayResX: 1080", content)        # post 的 vertical
        self.assertIn("林晚：你好呀", content)           # post 的 speaker_prefix
        _n, horiz, _m = longform.export_job(
            job, "ass", style="horizontal", speaker_prefix=False)
        self.assertIn("PlayResX: 1920", horiz)
        self.assertNotIn("林晚：", horiz)
        with self.assertRaises(longform.LongformError):
            longform.export_job(job, "ass", style="neon")
        empty = _job(segments=[{"index": 1, "start": 0, "end": 8,
                                "duration": 8, "prompt": "画面：空教室",
                                "status": "pending"}])
        with self.assertRaisesRegex(longform.LongformError, "没有台词"):
            longform.export_job(empty, "ass")


class ValidatePreflightTests(unittest.TestCase):
    def test_validate_bgm_missing_and_burn_no_dialogue(self):
        rows = [{"index": 1, "start": 0, "end": 8, "dialogue": ""}]
        blockers = longform_post.validate_post(
            POST, rows, resolve_file=lambda f: None)
        self.assertTrue(any("BGM 文件不存在" in b for b in blockers))
        self.assertTrue(any("字幕烧入" in b and "没有台词" in b
                            for b in blockers))
        # 文件在 + 有台词 → 无 blocker；不注入 resolve 不查存在性
        with tempfile.NamedTemporaryFile(suffix=".mp3") as fh:
            ok_rows = [{"index": 1, "start": 0, "end": 8,
                        "dialogue": "林晚：你好"}]
            self.assertEqual(longform_post.validate_post(
                POST, ok_rows, resolve_file=lambda f: pathlib.Path(fh.name)),
                [])
        self.assertEqual(longform_post.validate_post(POST, ok_rows), [])
        # post 非法本身就是 blocker
        bad = longform_post.validate_post({"audio_policy": "loud"}, ok_rows)
        self.assertEqual(len(bad), 1)
        self.assertIn("audio_policy", bad[0])

    def _payload(self, **kw):
        base = {"segments": [{"index": 1, "start": 0, "end": 8,
                              "duration": 8, "prompt": "女孩走进教室",
                              "dialogue": "", "images": ["a.png"],
                              "refMode": "custom", "anchor": False,
                              "audio_ref": ""}],
                "prompt": "", "total_seconds": 8, "megapixels": 0.7,
                "audio_mode": "condition",
                "refs": {"images": ["a.png"], "videos": [], "audios": []}}
        base.update(kw)
        return base

    def test_preflight_post_blockers_merged(self):
        out = longform_preflight.preflight(
            self._payload(post=POST), resolve_file=lambda f: None)
        self.assertFalse(out["ok"])
        self.assertTrue(any("BGM 文件不存在" in b for b in out["blockers"]))
        self.assertTrue(any("没有台词" in b for b in out["blockers"]))
        # 有台词（dialogue 或 prompt 抽取）+ BGM 在 → ok
        seg = dict(self._payload()["segments"][0],
                   prompt="画面：教室。林晚：你好呀")
        with tempfile.NamedTemporaryFile(suffix=".mp3") as fh:
            out = longform_preflight.preflight(
                self._payload(segments=[seg], post=POST),
                resolve_file=lambda f: pathlib.Path(fh.name))
        self.assertTrue(out["ok"], out["blockers"])
        # 无 post 时旧行为不变
        self.assertTrue(longform_preflight.preflight(self._payload())["ok"])

    def test_preflight_route_checks_bgm_on_disk(self):
        from app import routes_longform
        missing = f"/assets/input/lf-missing-{uuid.uuid4().hex}.mp3"
        post = {"bgm": {"file": missing, "volume": 0.3, "loop": True,
                        "fade_in": 1, "fade_out": 2},
                "subtitle": {"burn": False, "style": "vertical",
                             "speaker_prefix": False},
                "audio_policy": "keep"}
        out = routes_longform.preflight(self._payload(post=post))
        self.assertFalse(out["ok"])
        self.assertTrue(any("BGM 文件不存在" in b for b in out["blockers"]))


class _NoThread:
    def __init__(self, *a, **k):
        pass

    def start(self):
        pass


class PersistenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_post_"))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))
        patcher = mock.patch.object(longform, "JOBS_DIR", self.tmp / "jobs")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(longform._ACTIVE.clear)

    def _create(self, **kw):
        # 夹具素材路径是假的：create 现在过清单门控（素材不存在 blocker），
        # confirm_preflight 是用户确认放行的正规路径
        payload = {"recipe_id": "h3-multiref", "total_seconds": 16,
                   "target_seconds": 8, "post": POST,
                   "confirm_preflight": True,
                   "segments": [
                       {"segmentId": "seg_1", "start": 0, "end": 8,
                        "prompt": "教室", "dialogue": "林晚：你好呀",
                        "audio_ref": "/assets/input/dlg1.wav"},
                       {"segmentId": "seg_2", "start": 8, "end": 16,
                        "prompt": "走廊", "dialogue": "旁白：天亮了",
                        "audioRef": {"url": "/assets/input/dlg2.wav"}}]}
        payload.update(kw)
        with mock.patch.object(longform.threading, "Thread", _NoThread):
            return longform.create_job(payload)

    def test_create_stores_post_and_segment_post_fields(self):
        job = self._create()
        self.assertEqual(job["post"]["bgm"]["file"],
                         "/assets/input/bgm.mp3")
        self.assertTrue(job["post"]["subtitle"]["burn"])
        self.assertEqual(job["segments"][0]["dialogue"], "林晚：你好呀")
        self.assertEqual(job["segments"][0]["audio_ref"],
                         "/assets/input/dlg1.wav")
        self.assertEqual(job["segments"][1]["audio_ref"],
                         "/assets/input/dlg2.wav")
        summary = longform.job_summary(job, with_live=False)
        self.assertEqual(summary["post"], job["post"])
        saved = json.loads(
            (self.tmp / "jobs" / f"{job['id']}.json").read_text("utf-8"))
        self.assertEqual(saved["post"], job["post"])     # 落盘持久化
        with self.assertRaises(longform.LongformError):
            self._create(post={"audio_policy": "loud"})

    def test_edit_only_post_no_reset(self):
        job = self._create()
        job["status"] = "staged"
        job["result"] = {"url": "/old.mp4"}
        job["segments"][0]["status"] = "succeeded"
        job["segments"][0]["video_file"] = "v1.mp4"
        new_post = dict(POST, audio_policy="mute")
        out = longform.edit_job(job["id"], {"post": new_post})
        self.assertEqual(out["post"]["audio_policy"], "mute")
        self.assertEqual(out["status"], "staged")        # 不打回/不重置
        self.assertEqual(out["result"], {"url": "/old.mp4"})
        self.assertEqual(out["segments"][0]["status"], "succeeded")
        self.assertEqual(out["segments"][1]["status"], "pending")
        # 仅段对白绑定 PATCH 同样不重置
        out = longform.edit_job(job["id"], {"segment_overrides": [
            {"segmentId": "seg_2", "audio_ref": "/assets/input/new.wav"}]})
        self.assertEqual(out["segments"][1]["audio_ref"],
                         "/assets/input/new.wav")
        self.assertEqual(out["result"], {"url": "/old.mp4"})

    def test_set_post_and_route(self):
        job = self._create()
        out = longform.set_post(job["id"], {"post": {"audio_policy": "duck"}})
        self.assertIsNone(out["post"]["bgm"])            # 全量替换
        self.assertEqual(out["post"]["audio_policy"], "duck")
        from app import routes_longform
        res = routes_longform.set_post(job["id"], {"post": POST})
        self.assertEqual(res["job"]["post"]["bgm"]["file"],
                         "/assets/input/bgm.mp3")
        with self.assertRaises(Exception):
            routes_longform.set_post(job["id"],
                                     {"post": {"audio_policy": "loud"}})

    def test_merge_updates_post(self):
        job = self._create()
        for seg in job["segments"]:
            seg["status"] = "succeeded"
            seg["video_file"] = f"{seg['segmentId']}.mp4"
        job["status"] = "staged"
        started = []
        with mock.patch.object(
                longform, "_start_thread",
                side_effect=lambda j: started.append(j) or j):
            out = longform.merge_job(
                job["id"], post=dict(POST, audio_policy="mute"),
                confirm_quality=True)  # seg2 无锚点源 stale，确认放行
        self.assertEqual(out["post"]["audio_policy"], "mute")
        self.assertTrue(out.get("_merge_only"))
        self.assertEqual(len(started), 1)
        # 非法 post 不启动合并
        with mock.patch.object(longform, "_start_thread") as start:
            with self.assertRaises(longform.LongformError):
                longform.merge_job(job["id"], post={"audio_policy": "loud"})
            start.assert_not_called()
        # 路由 body {post} 透传
        from app import routes_longform
        with mock.patch.object(longform, "merge_job",
                               return_value=job) as merge:
            routes_longform.merge_job(job["id"], {"post": POST})
            merge.assert_called_once_with(job["id"], post=POST,
                                          confirm_quality=False)


class MergeInputsTests(unittest.TestCase):
    def test_tracks_offsets_and_command_sidechain_ass(self):
        with tempfile.TemporaryDirectory() as tmp:
            dlg = pathlib.Path(tmp) / "dlg.wav"
            bgm = pathlib.Path(tmp) / "bgm.mp3"
            dlg.write_bytes(b"x" * 2048)
            bgm.write_bytes(b"x" * 2048)
            job = _job(post=POST)
            job["segments"][0].update(
                {"dialogue": "林晚：你好呀",
                 "audio_ref": "/assets/input/dlg1.wav",
                 "produced_seconds": 5.0})   # 出片短于段长 → trim 5s
            job["segments"][1].update(
                {"status": "succeeded", "video_file": "v2.mp4",
                 "audioRef": "/assets/input/dlg2.wav"})
            plan = longform.align_plan(job["segments"])
            mapping = {"/assets/input/dlg1.wav": dlg,
                       "/assets/input/dlg2.wav": dlg,
                       "/assets/input/bgm.mp3": bgm}
            with mock.patch.object(longform.media, "resolve_local_media",
                                   side_effect=lambda u: mapping.get(u)):
                inputs = longform._merge_post_inputs(
                    job, job["segments"], plan)
            self.assertTrue(inputs["active"])
            # 对白轨偏移 = 累计 trim（段2 在 5s 起，不是段表 8s）
            self.assertEqual([t[1] for t in inputs["tracks"]], [0.0, 5.0])
            self.assertEqual(inputs["cues"][1]["start_s"], 5.0)
            self.assertEqual(inputs["cues"][1]["end_s"], 13.0)
            cmd = studio_post.build_post_command(
                "ffmpeg", pathlib.Path("base.mp4"), inputs["tracks"],
                inputs["post"]["audio_policy"], pathlib.Path("out.mp4"),
                duration_s=plan["video_seconds"], bgm=inputs["bgm"],
                subtitle_ass=pathlib.Path("/tmp/sub.ass"))
            joined = " ".join(cmd)
            self.assertIn("sidechaincompress", joined)   # BGM ducking
            self.assertIn("ass='/tmp/sub.ass'", joined)
            self.assertIn("adelay=5000|5000", joined)
            self.assertIn("-stream_loop -1", joined)

    def test_merge_inputs_explicit_errors(self):
        job = _job(post=POST)
        for seg in job["segments"]:
            seg.update({"status": "succeeded", "video_file": "v.mp4"})
        plan = longform.align_plan(job["segments"])
        with mock.patch.object(longform.media, "resolve_local_media",
                               return_value=None):
            with self.assertRaisesRegex(longform.LongformError,
                                        "BGM 文件不存在"):
                longform._merge_post_inputs(job, job["segments"], plan)
        # 烧字幕无台词
        job2 = _job(post={"subtitle": {"burn": True}})
        for seg in job2["segments"]:
            seg.update({"status": "succeeded", "video_file": "v.mp4",
                        "prompt": "画面：空教室", "dialogue": ""})
        with self.assertRaisesRegex(longform.LongformError, "没有台词"):
            longform._merge_post_inputs(
                job2, job2["segments"], longform.align_plan(job2["segments"]))
        # 对白音频读不到
        job3 = _job()
        for seg in job3["segments"]:
            seg.update({"status": "succeeded", "video_file": "v.mp4"})
        job3["segments"][0]["audio_ref"] = "/assets/input/gone.wav"
        with mock.patch.object(longform.media, "resolve_local_media",
                               return_value=None), \
                mock.patch.object(longform.media, "resolve_ref",
                                  return_value=None):
            with self.assertRaisesRegex(longform.LongformError,
                                        "对白音频读不到"):
                longform._merge_post_inputs(
                    job3, job3["segments"],
                    longform.align_plan(job3["segments"]))


class MergeStageMockTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_merge_"))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def _stage(self, job, build_mock):
        src = self.tmp / "seg.mp4"
        src.write_bytes(b"x" * 4096)
        dest = self.tmp / "out" / "final.mp4"
        dest.parent.mkdir(exist_ok=True)

        def fake_trim(ff, s, dst, trim_to):
            dst.write_bytes(b"x" * 4096)
            return True

        def fake_concat(ff, clips, dst):
            dst.write_bytes(b"x" * 4096)
            return True

        with mock.patch.object(longform, "JOBS_DIR", self.tmp / "jobs"), \
                mock.patch.object(longform, "_ffmpeg", return_value="ffmpeg"), \
                mock.patch.object(longform, "_trim_video", fake_trim), \
                mock.patch.object(longform, "_concat_videos", fake_concat), \
                mock.patch.object(longform, "_persist", lambda j: None), \
                mock.patch.object(longform.media, "resolve_comfy_local",
                                  return_value=src), \
                mock.patch.object(longform.media, "media_path_for_save",
                                  return_value=dest), \
                mock.patch.object(longform.media, "output_url",
                                  return_value="/assets/output/final.mp4"), \
                mock.patch.object(longform.media, "schedule_warm_video",
                                  lambda p: None), \
                mock.patch.object(studio_post, "build_post_command",
                                  build_mock):
            longform._stage_merge(job)
        return dest

    def test_no_post_old_behavior_no_post_pass(self):
        job = _job()
        for seg in job["segments"]:
            seg.update({"status": "succeeded", "video_file": "v.mp4",
                        "prompt": "画面", "dialogue": ""})
        build = mock.Mock(side_effect=AssertionError("不该跑后期"))
        dest = self._stage(job, build)
        build.assert_not_called()
        self.assertTrue(dest.is_file())
        self.assertEqual(job["result"]["post"],
                         {"bgm": None, "subtitle_burned": False,
                          "subtitle_style": None, "subtitle_cues": 0,
                          "dialogue_tracks": 0, "audio_policy": "keep"})


@unittest.skipUnless(FFMPEG, "无 ffmpeg 跳过真烧/真混")
class FfmpegMergePostTests(unittest.TestCase):
    def _run_ff(self, args):
        subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
                        *args], check=True)

    def test_merge_burn_subtitle_and_bgm_mixed(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_ffpost_"))
        self.addCleanup(lambda: shutil.rmtree(tmp, ignore_errors=True))
        input_dir = tmp / "input"
        input_dir.mkdir()
        segs = []
        for i, (freq, line) in enumerate(
                [(220, "林晚：你终于来了"), (330, "旁白：雨下了一整夜")], 1):
            video = tmp / f"seg{i}.mp4"
            self._run_ff(["-f", "lavfi", "-i",
                          "color=c=0x223344:s=360x640:d=2:r=24",
                          "-f", "lavfi", "-i", f"sine=frequency={freq}:d=2",
                          "-c:v", "libx264", "-pix_fmt", "yuv420p",
                          "-c:a", "aac", "-shortest", str(video)])
            dlg = input_dir / f"dlg{i}.wav"
            self._run_ff(["-f", "lavfi", "-i",
                          f"sine=frequency={700 + i * 100}:d=1.2", str(dlg)])
            segs.append({"index": i, "segmentId": f"seg_{i}",
                         "start": (i - 1) * 2, "end": i * 2, "duration": 2,
                         "prompt": "画面", "dialogue": line,
                         "audio_ref": f"/assets/input/dlg{i}.wav",
                         "status": "succeeded", "video_file": f"seg{i}.mp4",
                         "produced_seconds": 2.0})
        bgm = input_dir / "bgm.wav"
        self._run_ff(["-f", "lavfi", "-i", "sine=frequency=440:d=1",
                      str(bgm)])                    # 1s BGM 靠 loop 补齐
        post = {"bgm": {"file": "/assets/input/bgm.wav", "volume": 0.3,
                        "loop": True, "fade_in": 0.3, "fade_out": 0.3},
                "subtitle": {"burn": True, "style": "vertical",
                             "speaker_prefix": True},
                "audio_policy": "duck"}
        job = _job(post=post, segments=segs, total_seconds=4)
        dest = tmp / "output" / "final.mp4"
        dest.parent.mkdir()
        seg_files = {f"seg{i}.mp4": tmp / f"seg{i}.mp4" for i in (1, 2)}
        with mock.patch.object(longform, "JOBS_DIR", tmp / "jobs"), \
                mock.patch.object(config, "INPUT_DIR", input_dir), \
                mock.patch.object(longform, "_persist", lambda j: None), \
                mock.patch.object(
                    longform.media, "resolve_comfy_local",
                    side_effect=lambda name, *a, **k: seg_files.get(name)), \
                mock.patch.object(longform.media, "media_path_for_save",
                                  return_value=dest), \
                mock.patch.object(longform.media, "output_url",
                                  return_value="/assets/output/final.mp4"), \
                mock.patch.object(longform.media, "schedule_warm_video",
                                  lambda p: None):
            longform._stage_merge(job)
        self.assertTrue(dest.is_file() and dest.stat().st_size > 1024)
        summary = job["result"]["post"]
        self.assertEqual(summary["bgm"], "/assets/input/bgm.wav")
        self.assertTrue(summary["subtitle_burned"])
        self.assertEqual(summary["dialogue_tracks"], 2)
        self.assertGreaterEqual(summary["subtitle_cues"], 2)
        self.assertAlmostEqual(longform._ffprobe_seconds(dest), 4.0,
                               delta=0.6)
        # 抽帧：底部字幕区亮像素（白字），纯色底本身没有
        frame = tmp / "frame.png"
        self._run_ff(["-ss", "1", "-i", str(dest), "-frames:v", "1",
                      str(frame)])
        raw = subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-i", str(frame),
             "-vf", "crop=iw:ih/3:0:ih*2/3,format=gray", "-f", "rawvideo",
             "-"], check=True, capture_output=True).stdout
        bright = sum(1 for b in raw if b > 200)
        self.assertGreater(bright, 50, f"字幕区亮像素太少：{bright}")
        # 音轨有声（原声 duck + 对白 + BGM 混入）
        vol = subprocess.run(
            [FFMPEG, "-hide_banner", "-i", str(dest), "-af", "volumedetect",
             "-f", "null", "-"], capture_output=True, text=True).stderr
        self.assertIn("mean_volume", vol)
        self.assertNotIn("mean_volume: -inf", vol)

    def test_mute_burn_only_gets_silent_track(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="lf_ffmute_"))
        self.addCleanup(lambda: shutil.rmtree(tmp, ignore_errors=True))
        base = tmp / "base.mp4"
        self._run_ff(["-f", "lavfi", "-i",
                      "color=c=0x223344:s=360x640:d=2:r=24",
                      "-f", "lavfi", "-i", "sine=frequency=220:d=2",
                      "-c:v", "libx264", "-pix_fmt", "yuv420p",
                      "-c:a", "aac", "-shortest", str(base)])
        inputs = {"post": {"bgm": None,
                           "subtitle": {"burn": True, "style": "vertical",
                                        "speaker_prefix": False},
                           "audio_policy": "mute"},
                  "tracks": [], "bgm": None,
                  "cues": [{"start_s": 0.2, "end_s": 1.8,
                            "text": "你终于来了", "speaker": "林晚",
                            "segment_index": 1}]}
        out = longform._run_post_pass(FFMPEG, base, tmp, inputs, 2.0)
        self.assertTrue(out.is_file() and out.stat().st_size > 1024)
        vol = subprocess.run(
            [FFMPEG, "-hide_banner", "-i", str(out), "-af", "volumedetect",
             "-f", "null", "-"], capture_output=True, text=True).stderr
        # 原声已静音（AAC 静音约 -91dB）
        self.assertTrue("mean_volume: -inf" in vol
                        or "mean_volume: -9" in vol, vol[-400:])


if __name__ == "__main__":
    unittest.main()
