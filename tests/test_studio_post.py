# -*- coding: utf-8 -*-
"""创作台短剧后期：字幕 cues/SRT/ASS/断行/导出守卫、BGM 模型守卫、
统一后期命令构造、ffmpeg 小样本真烧字幕抽帧 + BGM 循环混音、
无对白/无 BGM 旧行为不变。"""
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from app import (config, media, studio_compose, studio_post,  # noqa: E402
                 studio_store)
from app.studio_store import StudioError  # noqa: E402
from test_studio_phase2 import Phase2Base  # noqa: E402
from test_studio_voice import VoiceBase  # noqa: E402

FFMPEG = shutil.which("ffmpeg")


class WrapTests(unittest.TestCase):
    def test_wrap_prefers_punctuation(self):
        lines = studio_post.wrap_text(
            "我等了你整整三年，今天终于在这里见到你了", max_chars=10)
        self.assertTrue(all(len(x) <= 10 for x in lines), lines)
        self.assertEqual("".join(lines),
                         "我等了你整整三年，今天终于在这里见到你了")

    def test_wrap_short_and_empty(self):
        self.assertEqual(studio_post.wrap_text("你来了。"), ["你来了。"])
        self.assertEqual(studio_post.wrap_text("  "), [])


class PostBase(VoiceBase):
    def board_with_dialogue(self):
        self.set_board([
            ("b1", 1, "林晚「你终于来了，我等了你整整三年，今天一定要把话说清楚。」", 6),
            ("b2", 2, "旁白：雨下了一整夜。", 4),
            ("b3", 3, "无台词", 3)])


class CueTests(PostBase):
    def test_cues_timeline_min_duration_and_wrap(self):
        self.board_with_dialogue()
        project = studio_store.get_project(self.pid)
        data = studio_post.build_cues(project)
        self.assertGreaterEqual(data["total"], 2)
        first = data["cues"][0]
        self.assertEqual(first["start_s"], 0)
        self.assertGreaterEqual(first["end_s"] - first["start_s"],
                                studio_post.MIN_CUE_S)
        for cue in data["cues"]:
            self.assertLessEqual(len(cue["text"].split("\n")), 2)
            for line in cue["text"].split("\n"):
                self.assertLessEqual(len(line), studio_post.MAX_CHARS)
        starts = [c["start_s"] for c in data["cues"]]
        self.assertEqual(starts, sorted(starts))
        # 旁白镜在 6s 起
        self.assertTrue(any(c["start_s"] == 6 and "雨下了一整夜" in c["text"]
                            for c in data["cues"]))

    def test_speaker_prefix_optional(self):
        self.board_with_dialogue()
        project = studio_store.get_project(self.pid)
        plain = studio_post.build_cues(project)["cues"][0]["text"]
        prefixed = studio_post.build_cues(
            project, speaker_prefix=True)["cues"][0]["text"]
        self.assertNotIn("林晚：", plain)
        self.assertTrue(prefixed.startswith("林晚："))

    def test_srt_and_ass_content(self):
        self.board_with_dialogue()
        srt = studio_post.export_subtitles(self.pid, "srt")
        self.assertEqual(srt["filename"], "subtitle-ep1.srt")
        self.assertIn("00:00:00,000 -->", srt["content"])
        self.assertIn("你终于来了", srt["content"])
        ass = studio_post.export_subtitles(self.pid, "ass",
                                           style="vertical")
        self.assertIn("PlayResX: 1080", ass["content"])
        self.assertIn("PlayResY: 1920", ass["content"])
        self.assertIn("Dialogue: 0,0:00:00.00", ass["content"])
        self.assertIn("&H00FFFFFF", ass["content"])  # 白字
        horiz = studio_post.export_subtitles(self.pid, "ass",
                                             style="horizontal")
        self.assertIn("PlayResX: 1920", horiz["content"])

    def test_export_no_dialogue_and_bad_params(self):
        self.set_board([("b1", 1, "无台词", 5)])
        with self.assertRaisesRegex(StudioError, "没有对白"):
            studio_post.export_subtitles(self.pid, "srt")
        with self.assertRaisesRegex(StudioError, "不合法"):
            studio_post.export_subtitles(self.pid, "vtt")
        with self.assertRaisesRegex(StudioError, "不合法"):
            studio_post.export_subtitles(self.pid, "ass", style="neon")


class BgmTests(PostBase):
    def test_set_and_clear_bgm_per_episode(self):
        project = studio_store.get_project(self.pid)
        ep_id = project["episodes"][0]["id"]
        out = studio_post.set_bgm(self.pid, ep_id, {
            "file": "/assets/input/bgm.mp3", "volume": 0.3, "loop": True,
            "fade_in": 1.5, "fade_out": 2})
        self.assertEqual(out["bgm"]["volume"], 0.3)
        saved = studio_store.get_project(self.pid)["episodes"][0]["bgm"]
        self.assertEqual(saved["file"], "/assets/input/bgm.mp3")
        self.assertTrue(saved["loop"])
        studio_post.set_bgm(self.pid, ep_id, {"file": ""})
        self.assertNotIn("bgm",
                         studio_store.get_project(self.pid)["episodes"][0])

    def test_bgm_guards_url_and_clamp(self):
        with self.assertRaisesRegex(StudioError, "不支持 URL"):
            studio_post.normalize_bgm({"file": "https://x.com/a.mp3"})
        with self.assertRaisesRegex(StudioError, "资产库"):
            studio_post.normalize_bgm({"file": "not-audio.txt"})
        cfg = studio_post.normalize_bgm(
            {"file": "/assets/input/a.wav", "volume": 5, "fade_in": 99})
        self.assertEqual(cfg["volume"], 1.0)
        self.assertEqual(cfg["fade_in"], 10.0)
        self.assertIsNone(studio_post.normalize_bgm({"file": ""}))

    def test_old_episode_without_bgm(self):
        project = studio_store.get_project(self.pid)
        self.assertIsNone(studio_post.episode_bgm(project["episodes"][0]))
        self.assertIsNone(studio_post.episode_bgm({"bgm": {"file": 1}}))


class CommandTests(unittest.TestCase):
    def test_post_command_bgm_ducking_and_burn(self):
        cmd = studio_post.build_post_command(
            "ffmpeg", Path("base.mp4"), [(Path("d1.wav"), 1.0)], "duck",
            Path("out.mp4"), duration_s=10,
            bgm=(Path("bgm.mp3"), {"volume": 0.3, "loop": True,
                                   "fade_in": 1, "fade_out": 2}),
            subtitle_ass=Path("/tmp/sub.ass"))
        joined = " ".join(cmd)
        self.assertIn("-stream_loop -1", joined)
        self.assertIn("sidechaincompress", joined)
        self.assertIn("afade=t=in:st=0:d=1.000", joined)
        self.assertIn("afade=t=out:st=8.000:d=2.000", joined)
        self.assertIn("volume=0.300", joined)
        self.assertIn("ass='/tmp/sub.ass'", joined)
        self.assertIn("libx264", joined)
        self.assertIn("adelay=1000|1000", joined)

    def test_post_command_no_burn_copies_video(self):
        cmd = studio_post.build_post_command(
            "ffmpeg", Path("base.mp4"), [], "keep", Path("out.mp4"),
            duration_s=5,
            bgm=(Path("bgm.mp3"), {"volume": 0.25, "loop": False,
                                   "fade_in": 0, "fade_out": 0}))
        joined = " ".join(cmd)
        self.assertNotIn("-stream_loop", joined)
        self.assertNotIn("sidechaincompress", joined)  # 无对白不 ducking
        self.assertIn("-c:v copy", joined)


@unittest.skipUnless(FFMPEG, "无 ffmpeg 跳过真烧/真混")
class FfmpegPostTests(PostBase):
    def _make_media(self):
        """竖屏小样本：纯色视频+原声、对白音、BGM（1s 需循环补齐）。"""
        work = Path(self.tmp.name) / "post"
        work.mkdir(exist_ok=True)
        base = work / "base.mp4"
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i", "color=c=0x223344:s=360x640:d=3:r=24",
             "-f", "lavfi", "-i", "sine=frequency=220:d=3",
             "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
             "-shortest", str(base)], check=True)
        dlg = work / "dlg.wav"
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i", "sine=frequency=880:d=1.5",
             str(dlg)], check=True)
        bgm = work / "bgm.wav"
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i", "sine=frequency=440:d=1",
             str(bgm)], check=True)
        return work, base, dlg, bgm

    def test_burn_subtitle_frame_visible_and_bgm_mixed(self):
        work, base, dlg, bgm = self._make_media()
        cues = [{"start_s": 0.2, "end_s": 2.8,
                 "text": "你终于来了\n我等了你三年", "speaker": "林晚",
                 "shot_no": 1}]
        ass_text = studio_post.render_ass(cues, "vertical")
        with patch.object(config, "DATA_DIR", Path(self.tmp.name)):
            url = studio_compose.run_post(
                base, [(dlg, 0.2)], "duck", duration_s=3,
                bgm=(bgm, {"volume": 0.3, "loop": True,
                           "fade_in": 0.5, "fade_out": 0.5}),
                subtitle_ass_text=ass_text)
        out = media.resolve_local_media(url)
        self.assertTrue(out and out.is_file() and out.stat().st_size > 0)
        # 抽帧：底部字幕区应有亮色像素（白字），纯色底本身没有
        frame = work / "frame.png"
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-ss", "1", "-i", str(out), "-frames:v", "1", str(frame)],
            check=True)
        raw = subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-i",
             str(frame), "-vf", "crop=iw:ih/3:0:ih*2/3,format=gray",
             "-f", "rawvideo", "-"], check=True,
            capture_output=True).stdout
        self.assertTrue(raw)
        bright = sum(1 for b in raw if b > 200)
        self.assertGreater(bright, 50, f"字幕区亮像素太少：{bright}")
        # 音轨存在且有声（对白+BGM 混入）
        vol = subprocess.run(
            [FFMPEG, "-hide_banner", "-i", str(out), "-af", "volumedetect",
             "-f", "null", "-"], capture_output=True, text=True).stderr
        self.assertIn("mean_volume", vol)
        self.assertNotIn("mean_volume: -inf", vol)

    def test_compose_run_burn_without_dialogue_errors(self):
        self.set_board([("b1", 1, "无台词", 5)])
        with self.assertRaisesRegex(StudioError, "无法烧入字幕"):
            studio_compose.compose_run(self.pid, subtitle_burn=True)


if __name__ == "__main__":
    unittest.main()
