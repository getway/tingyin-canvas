# -*- coding: utf-8 -*-
"""创作台短剧配音：拆条 / 音色绑定守卫 / 未绑拦截 / 入队去重与重生 /
harvest 回填不动车 gen_status / retry / 混音命令与小样本真混 / 旧项目兼容。

提交与查状态用 Phase2Base 的假渠道注入；存储 patch 到临时目录。
"""
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from app import (config, routes_canvas_tools, studio_compose, studio_queue,  # noqa: E402
                 studio_store, studio_voice)
from app.studio_store import StudioError  # noqa: E402
from test_studio_phase2 import Phase2Base  # noqa: E402

REF = "/assets/output/voice-linwan.wav"


class ParseTests(unittest.TestCase):
    def test_quote_and_colon_formats_multi_speaker(self):
        self.assertEqual(
            studio_voice.parse_dialogue("林晚「你来了。」沈舟「嗯，好久不见。」"),
            [{"speaker": "林晚", "line": "你来了。"},
             {"speaker": "沈舟", "line": "嗯，好久不见。"}])
        self.assertEqual(
            studio_voice.parse_dialogue("林晚：你来了。沈舟：嗯。"),
            [{"speaker": "林晚", "line": "你来了。"},
             {"speaker": "沈舟", "line": "嗯。"}])
        self.assertEqual(
            studio_voice.parse_dialogue("林晚：你来了\n沈舟：嗯"),
            [{"speaker": "林晚", "line": "你来了"},
             {"speaker": "沈舟", "line": "嗯"}])

    def test_narration_pure_quote_and_mixed(self):
        self.assertEqual(studio_voice.parse_dialogue("旁白：雨下了一整夜。"),
                         [{"speaker": "旁白", "line": "雨下了一整夜。"}])
        self.assertEqual(studio_voice.parse_dialogue("「你来了。」"),
                         [{"speaker": "", "line": "你来了。"}])
        self.assertEqual(studio_voice.parse_dialogue("你来了"),
                         [{"speaker": "", "line": "你来了"}])
        self.assertEqual(
            studio_voice.parse_dialogue("林晚（低声）「别出声。」；旁白：门外有人。"),
            [{"speaker": "林晚", "line": "别出声。"},
             {"speaker": "旁白", "line": "门外有人。"}])
        self.assertEqual(
            studio_voice.parse_dialogue("林晚说「走吧」沈舟：等等"),
            [{"speaker": "林晚", "line": "走吧"},
             {"speaker": "沈舟", "line": "等等"}])
        self.assertEqual(
            studio_voice.parse_dialogue("林晚（低声）：别出声，凌晨3:00见。"),
            [{"speaker": "林晚", "line": "别出声，凌晨3:00见。"}])
        self.assertEqual(studio_voice.parse_dialogue("林晚：「你来了。」"),
                         [{"speaker": "林晚", "line": "你来了。"}])
        # 冒号旁白与引号台词同段无分隔（集成实测发现）
        self.assertEqual(
            studio_voice.parse_dialogue("旁白：雨下了一整夜。林晚「你来了。」"),
            [{"speaker": "旁白", "line": "雨下了一整夜。"},
             {"speaker": "林晚", "line": "你来了。"}])

    def test_no_dialogue_shots_skipped(self):
        for text in ("", "无", "无台词", "（无台词）", "—", None):
            self.assertEqual(studio_voice.parse_dialogue(text), [], text)

    def test_estimate_seconds_four_chars_per_second(self):
        self.assertEqual(studio_voice.estimate_seconds("你来了呀"), 1.0)
        self.assertEqual(studio_voice.estimate_seconds("你来了呀朋友们"), 1.75)
        self.assertEqual(studio_voice.estimate_seconds(""), 0.0)


class VoiceBase(Phase2Base):
    def set_board(self, rows, episode_id=None):
        """rows: [(item_id, no, dialogue, duration_s)]，gen_status 预置 done。"""
        items = [{"id": i, "no": no, "shot": "特写", "camera": "固定",
                  "action": "动作", "dialogue": dlg, "duration_s": dur,
                  "asset_names": [], "prompt": "p", "task_id": "shot-task",
                  "output_url": f"/assets/output/{i}.mp4",
                  "gen_status": "done", "gen_error": "", "node_id": ""}
                 for i, no, dlg, dur in rows]
        studio_store.set_stage(self.pid, "board",
                               {"content": "x", "status": "done",
                                "items": items},
                               episode_id=episode_id)
        return items

    def add_character(self, asset_id="a3", name="沈舟"):
        project = studio_store.get_project(self.pid)
        items = project["stages"]["asset"]["items"] + [
            {"id": asset_id, "kind": "角色", "name": name, "anchor": "",
             "prompt": "定妆图", "image_url": "", "node_id": ""}]
        studio_store.set_stage(self.pid, "asset",
                               {"content": "x", "status": "done",
                                "items": items})

    def bind(self, asset_id="a1", ref=REF, **kw):
        return studio_voice.set_voice(
            self.pid, asset_id, {"ref_audio": ref, **kw})

    def board_item(self, item_id, episode_id=None):
        project = studio_store.get_project(self.pid)
        items = studio_store.stage_row(
            project, "board", episode_id).get("items") or []
        return next(i for i in items if i["id"] == item_id)

    def drain(self, url="/assets/output/line.wav"):
        """把假渠道里 running 的任务逐个成功并推进队列，直到全部 done。"""
        for _ in range(20):
            for task_id, state in list(self.task_states.items()):
                if state["status"] == "running":
                    self.task_states[task_id] = {
                        "status": "succeeded",
                        "result": {"audios": [url],
                                   "items": [{"url": "/assets/output/x.mp4",
                                              "kind": "video"}]}}
            out = studio_queue.queue_status(self.pid)
            if out["counts"]["running"] == 0 and \
                    out["counts"]["waiting"] == 0:
                return out
        self.fail("队列没有排空")


class BindingTests(VoiceBase):
    def test_bind_character_and_narration_default_template(self):
        out = self.bind(params={"speed": 1.0})
        self.assertEqual(out["voice"], {
            "ref_audio": REF,
            "template": "builtin/audio-voiceclone-qwen3",
            "params": {"speed": 1.0}})
        project = studio_store.get_project(self.pid)
        self.assertEqual(project["stages"]["asset"]["items"][0]["voice"],
                         out["voice"])
        out = self.bind("narration", ref="https://example.com/narr.wav",
                        template="builtin/custom-tts")
        project = studio_store.get_project(self.pid)
        self.assertEqual(project["narration_voice"]["template"],
                         "builtin/custom-tts")

    def test_unbind_clears_voice(self):
        self.bind()
        self.bind("narration")
        self.bind(ref="")
        self.bind("narration", ref="")
        project = studio_store.get_project(self.pid)
        self.assertNotIn("voice", project["stages"]["asset"]["items"][0])
        self.assertNotIn("narration_voice", project)

    def test_binding_guards(self):
        with self.assertRaises(StudioError) as ctx:  # 场景资产拒绝
            self.bind("a2")
        self.assertIn("只有角色资产", str(ctx.exception))
        with self.assertRaises(StudioError) as ctx:  # 不存在 404
            self.bind("nope")
        self.assertEqual(ctx.exception.status, 404)
        for bad in ("hello", "javascript:alert(1)", "a b.wav", "voice.txt"):
            with self.assertRaises(StudioError, msg=bad):
                self.bind(ref=bad)
        self.bind(ref="voice.wav")  # 裸媒体文件名可接受


class DialogueListTests(VoiceBase):
    def test_list_unbound_over_warning_and_timeline(self):
        self.add_character()
        self.set_board([
            ("b1", 1, "林晚「你来了呀朋友们好久不见啦」沈舟：嗯", 3),
            ("b2", 2, "旁白：雨下了一整夜。", 4),
            ("b3", 3, "无台词", 2)])
        self.bind("a1")
        data = studio_voice.dialogue_list(
            studio_store.get_project(self.pid))
        self.assertEqual(data["total"], 3)
        self.assertEqual(data["done"], 0)
        self.assertEqual(data["unbound"], ["沈舟", "旁白"])
        first, second, third = data["lines"]
        self.assertTrue(first["voice_bound"])
        self.assertFalse(second["voice_bound"])
        self.assertGreater(first["est_s"] + second["est_s"], 3)
        self.assertTrue(second["over"])  # 镜内累计超出镜时长
        self.assertEqual(len(data["warnings"]), 1)
        self.assertIn("建议拆镜", data["warnings"][0])
        self.assertEqual(third["shot_start_s"], 3.0)
        self.assertEqual(third["start_s"], 3.0)

    def test_done_entry_merged_stale_entry_ignored(self):
        self.set_board([("b1", 1, "林晚「你来了。」", 5)])
        self.bind()

        def seed(p):
            item = p["episodes"][0]["stages"]["board"]["items"][0]
            item["dialogue_audio"] = {"0": {
                "speaker": "林晚", "line": "你来了。",
                "url": "/assets/output/line.wav", "status": "done",
                "error": "", "updated_at": 1}}
        studio_store.mutate(self.pid, seed)
        data = studio_voice.dialogue_list(studio_store.get_project(self.pid))
        self.assertEqual(data["done"], 1)
        self.assertEqual(data["lines"][0]["audio_url"],
                         "/assets/output/line.wav")
        # 台词改过：旧音频不再算这句的产物
        self.set_board([("b1", 1, "林晚「你终于来了。」", 5)])
        studio_store.mutate(self.pid, seed)
        data = studio_voice.dialogue_list(studio_store.get_project(self.pid))
        self.assertEqual(data["done"], 0)
        self.assertEqual(data["lines"][0]["audio_url"], "")
        self.assertEqual(data["lines"][0]["status"], "")

    def test_legacy_project_without_voice_fields(self):
        legacy = {"id": "legacy", "title": "旧剧", "source_text": "原文",
                  "locks": {"duration_s": 60},
                  "stages": {"asset": {"items": [
                      {"id": "a1", "kind": "角色", "name": "林晚"}]},
                      "board": {"items": [
                          {"id": "b1", "no": 1, "dialogue": "林晚「你来了。」",
                           "duration_s": 5}]}}}
        data = studio_voice.dialogue_list(legacy)
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["unbound"], ["林晚"])
        self.assertFalse(data["lines"][0]["voice_bound"])


class EnqueueTests(VoiceBase):
    def test_unbound_speakers_blocked_by_name(self):
        self.add_character()
        self.set_board([("b1", 1, "林晚「你来了。」沈舟：嗯", 6)])
        self.bind("a1")
        with self.assertRaises(StudioError) as ctx:
            studio_queue.enqueue_dialogue(self.pid)
        self.assertIn("沈舟", str(ctx.exception))
        self.assertIn("还没绑音色", str(ctx.exception))
        jobs = studio_store.get_project(self.pid)["queue"]["jobs"]
        self.assertEqual(jobs, [])  # 拦截时不建 job、不静默默认声

    def test_unlabeled_line_blocked(self):
        self.set_board([("b1", 1, "「你来了。」", 5)])
        with self.assertRaises(StudioError) as ctx:
            studio_queue.enqueue_dialogue(self.pid)
        self.assertIn("未标注说话人", str(ctx.exception))

    def test_no_dialogue_rejected(self):
        self.set_board([("b1", 1, "无台词", 5), ("b2", 2, "", 5)])
        with self.assertRaises(StudioError) as ctx:
            studio_queue.enqueue_dialogue(self.pid)
        self.assertIn("没有对白", str(ctx.exception))

    def test_enqueue_jobs_payload_and_gen_status_untouched(self):
        self.add_character()
        self.set_board([("b1", 1, "林晚「你来了。」沈舟：嗯", 6),
                        ("b2", 2, "旁白：雨夜。", 4)])
        self.bind("a1", params={"speed": 0.9})
        self.bind("a3", ref="/assets/output/voice-shenzhou.wav")
        self.bind("narration", ref="/assets/output/voice-narr.wav")
        out = studio_queue.enqueue_dialogue(self.pid, concurrency=8)
        self.assertEqual(out["created"], 3)
        jobs = out["queue"]["jobs"]
        self.assertEqual([j["kind"] for j in jobs], ["dialogue"] * 3)
        ep_id = studio_store.get_project(self.pid)["active_episode_id"]
        self.assertTrue(all(j["episode_id"] == ep_id for j in jobs))
        self.assertEqual([(j["item_id"], j["dialogue_idx"], j["speaker"],
                           j["shot_no"]) for j in jobs],
                         [("b1", 0, "林晚", 1), ("b1", 1, "沈舟", 1),
                          ("b2", 0, "旁白", 2)])
        payload = self.submitted[0][1]
        self.assertEqual(payload, {
            "model_id": "builtin/audio-voiceclone-qwen3",
            "prompt": "你来了。", "refs": {"audios": [REF]},
            "params": {"speed": 0.9}})
        item = self.board_item("b1")
        self.assertEqual(item["gen_status"], "done")  # 视频状态不被覆盖
        self.assertEqual(item["output_url"], "/assets/output/b1.mp4")
        self.assertEqual(item["dialogue_audio"]["0"]["status"], "running")

    def test_dedupe_active_and_done_skip_force_item_ids(self):
        self.set_board([("b1", 1, "林晚「你来了。」", 5),
                        ("b2", 2, "林晚：走吧", 5)])
        self.bind()
        out = studio_queue.enqueue_dialogue(self.pid, concurrency=8)
        self.assertEqual(out["created"], 2)
        out = studio_queue.enqueue_dialogue(self.pid, force=True)
        self.assertEqual(out["created"], 0)  # 活跃任务去重
        self.assertEqual(len(out["queue"]["jobs"]), 2)
        self.drain()
        out = studio_queue.enqueue_dialogue(self.pid)
        self.assertEqual(out["created"], 0)  # 已 done 非 force 跳过
        out = studio_queue.enqueue_dialogue(self.pid, item_ids=["b1"])
        self.assertEqual(out["created"], 1)  # 指定条目重生
        self.drain()
        out = studio_queue.enqueue_dialogue(self.pid, force=True)
        self.assertEqual(out["created"], 2)  # force 全部重生

    def test_episode_attribution(self):
        self.set_board([("b1", 1, "林晚「第一集。」", 5)])
        ep2 = studio_store.create_episode(self.pid, "第二集", "原文2")
        ep2_id = ep2["episodes"][-1]["id"]
        self.set_board([("c1", 1, "林晚「第二集。」", 5)], episode_id=ep2_id)
        self.bind()
        out = studio_queue.enqueue_dialogue(self.pid, episode_id=ep2_id)
        self.assertEqual(out["created"], 1)
        job = out["queue"]["jobs"][0]
        self.assertEqual((job["episode_id"], job["item_id"]), (ep2_id, "c1"))
        self.assertNotIn("dialogue_audio", self.board_item("b1"))

    def test_harvest_prefers_audios_and_keeps_video_state(self):
        self.set_board([("b1", 1, "林晚「你来了。」", 5)])
        self.bind()
        studio_queue.enqueue_dialogue(self.pid)
        out = self.drain(url="/assets/output/voice-line.wav")
        self.assertEqual(out["counts"]["done"], 1)
        item = self.board_item("b1")
        entry = item["dialogue_audio"]["0"]
        self.assertEqual(entry["status"], "done")
        self.assertEqual(entry["url"], "/assets/output/voice-line.wav")
        self.assertEqual(item["gen_status"], "done")
        self.assertEqual(item["output_url"], "/assets/output/b1.mp4")
        data = studio_voice.dialogue_list(studio_store.get_project(self.pid))
        self.assertEqual((data["total"], data["done"]), (1, 1))

    def test_failed_single_retry_only_that_line(self):
        self.add_character()
        self.set_board([("b1", 1, "林晚「你来了。」沈舟：嗯", 6)])
        self.bind("a1")
        self.bind("a3", ref="/assets/output/voice-shenzhou.wav")
        out = studio_queue.enqueue_dialogue(self.pid, concurrency=8)
        self.assertEqual(out["created"], 2)
        self.task_states["task1"] = {"status": "failed", "error": "渠道离线"}
        self.task_states["task2"] = {
            "status": "succeeded",
            "result": {"audios": ["/assets/output/ok.wav"]}}
        out = studio_queue.queue_status(self.pid)
        self.assertEqual(out["counts"]["failed"], 1)
        item = self.board_item("b1")
        self.assertEqual(item["dialogue_audio"]["0"]["status"], "failed")
        self.assertEqual(item["dialogue_audio"]["0"]["error"], "渠道离线")
        self.assertEqual(item["gen_status"], "done")
        failed = next(j for j in out["queue"]["jobs"]
                      if j["status"] == "failed")
        out = studio_queue.retry_job(self.pid, failed["id"])
        self.assertEqual(out["created"], 1)  # 只重试失败那条
        self.assertEqual(len(out["queue"]["jobs"]), 3)
        self.drain()
        item = self.board_item("b1")
        self.assertEqual(item["dialogue_audio"]["0"]["status"], "done")
        self.assertEqual(item["dialogue_audio"]["1"]["url"],
                         "/assets/output/ok.wav")

    def test_old_queue_kind_dialogue_forwarded(self):
        self.set_board([("b1", 1, "林晚「你来了。」", 5)])
        self.bind()
        out = studio_queue.enqueue(self.pid, "dialogue", ["b1"])
        self.assertEqual(out["created"], 1)
        self.assertEqual(out["queue"]["jobs"][0]["kind"], "dialogue")


class MixTests(VoiceBase):
    def test_build_mix_command_policies(self):
        base, track, out = Path("base.mp4"), Path("line.wav"), Path("o.mp4")
        duck = studio_compose.build_mix_command(
            "ffmpeg", base, [(track, 2.0)], "duck", out, duration_s=4)
        joined = " ".join(duck)
        self.assertIn("volume=0.25", joined)
        self.assertIn("adelay=2000|2000", joined)
        self.assertIn("amix=inputs=2", joined)
        keep = " ".join(studio_compose.build_mix_command(
            "ffmpeg", base, [(track, 0)], "keep", out))
        self.assertNotIn("volume=0.25", keep)
        self.assertIn("[base]", keep)
        mute = " ".join(studio_compose.build_mix_command(
            "ffmpeg", base, [(track, 0)], "mute", out))
        self.assertNotIn("[base]", mute)
        self.assertIn("amix=inputs=1", mute)
        silent_base = " ".join(studio_compose.build_mix_command(
            "ffmpeg", base, [(track, 0)], "keep", out,
            has_base_audio=False))
        self.assertNotIn("[base]", silent_base)  # 原片无音轨退化为只对白
        with self.assertRaises(StudioError):
            studio_compose.normalize_audio_policy("loud")
        self.assertEqual(studio_compose.normalize_audio_policy(None), "duck")

    @unittest.skipUnless(shutil.which("ffmpeg"), "本机没有 ffmpeg")
    def test_compose_run_real_mix_duck(self):
        media_root = Path(self.tmp.name) / "media"
        for name in ("input", "output"):
            (media_root / name).mkdir(parents=True)
        with patch.object(config, "INPUT_DIR", media_root / "input"), \
                patch.object(config, "OUTPUT_DIR", media_root / "output"):
            base = media_root / "output" / "base.mp4"
            line = media_root / "output" / "line.wav"
            subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                 "-f", "lavfi", "-i", "color=c=black:s=64x64:r=10:d=4",
                 "-f", "lavfi", "-i", "sine=frequency=220:d=4",
                 "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", str(base)], check=True)
            subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                 "-f", "lavfi", "-i", "sine=frequency=880:d=1",
                 str(line)], check=True)
            for clip in ("b1.mp4", "b2.mp4"):
                shutil.copy2(base, media_root / "output" / clip)
            self.set_board([("b1", 1, "无台词", 2),
                            ("b2", 2, "林晚「你来了。」", 2)])
            self.bind()

            def seed(p):
                item = p["episodes"][0]["stages"]["board"]["items"][1]
                item["dialogue_audio"] = {"0": {
                    "speaker": "林晚", "line": "你来了。",
                    "url": "/assets/output/line.wav", "status": "done",
                    "error": "", "updated_at": 1}}
            studio_store.mutate(self.pid, seed)
            fake = lambda *a: {"items": [  # noqa: E731
                {"url": "/assets/output/base.mp4", "kind": "video"}]}
            with patch.object(routes_canvas_tools, "_compose", fake):
                out = studio_queue.compose_run(self.pid,
                                               audio_policy="duck")
            self.assertEqual(out["dialogue_tracks"], 1)
            self.assertEqual(out["audio_policy"], "duck")
            self.assertNotEqual(out["url"], out["base_url"])
            mixed = media_root / "output" / Path(out["url"]).name
            self.assertTrue(mixed.is_file() and mixed.stat().st_size > 0)
            from app import media_tools
            self.assertTrue(media_tools.has_audio(mixed))
            self.assertAlmostEqual(media_tools.probe_duration(mixed), 4.0,
                                   delta=0.6)
            project = studio_store.get_project(self.pid)
            self.assertEqual(project["compose_url"], out["url"])

    def test_compose_without_dialogue_unchanged(self):
        self.set_board([("b1", 1, "林晚「你来了。」", 5)])
        fake = lambda *a: {"items": [  # noqa: E731
            {"url": "/assets/output/base.mp4", "kind": "video"}]}
        with patch.object(routes_canvas_tools, "_compose", fake), \
                patch("app.media.resolve_local_media",
                      return_value=Path(__file__)):
            out = studio_queue.compose_run(self.pid)
        self.assertEqual(out["url"], "/assets/output/base.mp4")
        self.assertEqual(out["dialogue_tracks"], 0)
        with self.assertRaises(StudioError):
            studio_queue.compose_run(self.pid, audio_policy="loud")


class RouteTests(VoiceBase):
    def setUp(self):
        super().setUp()
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from app import routes_studio_projects
        app = FastAPI()
        app.include_router(routes_studio_projects.router)
        self.client = TestClient(app)
        self.set_board([("b1", 1, "林晚「你来了。」", 5)])

    def test_voice_dialogue_enqueue_routes(self):
        base = f"/api/studio/projects/{self.pid}"
        resp = self.client.post(f"{base}/dialogue/enqueue", json={})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("林晚", resp.json()["detail"])
        resp = self.client.put(f"{base}/assets/a2/voice",
                               json={"ref_audio": REF})
        self.assertEqual(resp.status_code, 400)  # 场景资产拒绝
        resp = self.client.put(f"{base}/assets/nope/voice",
                               json={"ref_audio": REF})
        self.assertEqual(resp.status_code, 404)
        resp = self.client.put(f"{base}/assets/a1/voice",
                               json={"ref_audio": REF})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["voice"]["template"],
                         "builtin/audio-voiceclone-qwen3")
        resp = self.client.get(f"{base}/dialogue")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual((data["total"], data["unbound"]), (1, []))
        self.assertTrue(data["lines"][0]["voice_bound"])
        resp = self.client.post(f"{base}/dialogue/enqueue", json={})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["created"], 1)
        resp = self.client.post(f"{base}/compose-run",
                                json={"audio_policy": "loud"})
        self.assertEqual(resp.status_code, 400)


if __name__ == "__main__":
    unittest.main()
