# -*- coding: utf-8 -*-
"""长视频后端三件：生成前清单 / 导出 srt·md·json / 暂停状态机 / 探活重试。

运行：python -m unittest tests.test_longform_preflight
全部纯函数 + mock，不碰真实 data/、不打网络。
"""
from __future__ import annotations

import json
import pathlib
import sys
import unittest
import urllib.parse
import uuid
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import exec_pool, longform, longform_preflight  # noqa: E402


def _seg(**kw):
    base = {"start": 0, "end": 8, "duration": 8, "prompt": "女孩走进教室",
            "dialogue": "", "images": ["a.png"], "refMode": "custom",
            "anchor": False, "audio_ref": ""}
    base.update(kw)
    return base


def _payload(**kw):
    base = {"segments": [_seg()], "prompt": "", "total_seconds": 8,
            "megapixels": 0.7, "audio_mode": "condition",
            "refs": {"images": ["a.png"], "videos": [], "audios": []}}
    base.update(kw)
    return base


class PreflightTests(unittest.TestCase):
    def test_ok_case_stats_and_rows(self):
        out = longform_preflight.preflight(_payload(
            segments=[_seg(dialogue="林晚：你好呀")]))
        self.assertTrue(out["ok"])
        self.assertEqual(out["blockers"], [])
        self.assertEqual(out["warnings"], [])
        self.assertEqual(out["stats"]["segments"], 1)
        self.assertEqual(out["stats"]["total_s"], 8.0)
        self.assertEqual(out["stats"]["est_minutes"], [3.0, 6.0])
        self.assertEqual(out["stats"]["cost_tier"], "低")
        row = out["rows"][0]
        self.assertEqual(row["index"], 1)
        self.assertEqual(row["refs"], {"images": 1, "videos": 0, "audios": 0})
        self.assertAlmostEqual(row["dialogue_s"], 0.75)   # 3 字 / 4 字每秒
        self.assertEqual(row["issues"], [])

    def test_no_segments_is_blocker(self):
        out = longform_preflight.preflight(_payload(segments=[]))
        self.assertFalse(out["ok"])
        self.assertTrue(any("还没有分段" in b for b in out["blockers"]))
        self.assertEqual(out["rows"], [])
        self.assertEqual(out["stats"]["est_minutes"], [0.0, 0.0])

    def test_bad_durations_are_blockers(self):
        # 默认不设 12s 上限：>12s（如 20s）放行，≤0 仍拦截
        out = longform_preflight.preflight(_payload(segments=[
            _seg(start=0, end=0, duration=0),
            _seg(start=0, end=20, duration=20)]))
        self.assertFalse(out["ok"])
        self.assertTrue(any("第 1 段时长不合法" in b for b in out["blockers"]))
        self.assertFalse(any("超过单段上限" in b for b in out["blockers"]))
        self.assertEqual(out["rows"][1]["issues"], [])
        self.assertIsNone(out["stats"]["max_segment_seconds"])
        # 显式传入 max_segment_seconds（如受限模板契约）仍按该上限拦
        capped = longform_preflight.preflight(_payload(
            segments=[_seg(start=0, end=20, duration=20)],
            max_segment_seconds=12))
        self.assertFalse(capped["ok"])
        self.assertTrue(any("第 1 段 20s 超过单段上限 12s" in b
                            for b in capped["blockers"]))
        self.assertEqual(len(capped["rows"][0]["issues"]), 1)

    def test_duration_derived_from_start_end(self):
        out = longform_preflight.preflight(_payload(
            segments=[_seg(duration=None, start=8, end=16)],
            total_seconds=8))
        self.assertTrue(out["ok"])
        self.assertEqual(out["rows"][0]["duration"], 8.0)

    def test_missing_prompt_blocker_unified_rescues(self):
        out = longform_preflight.preflight(_payload(segments=[_seg(prompt="")]))
        self.assertFalse(out["ok"])
        self.assertTrue(any("没有提示词" in b for b in out["blockers"]))
        out = longform_preflight.preflight(_payload(
            segments=[_seg(prompt="")], prompt="统一画面描述"))
        self.assertTrue(out["ok"])

    def test_dialogue_over_duration_is_blocker(self):
        # 40 字 ≈ 10s，塞不进 5s 段
        out = longform_preflight.preflight(_payload(segments=[
            _seg(start=0, end=5, duration=5, dialogue="林晚：" + "你" * 40)]))
        self.assertFalse(out["ok"])
        self.assertTrue(any("台词约需 10s" in b for b in out["blockers"]))
        self.assertEqual(out["rows"][0]["dialogue_s"], 10.0)

    def test_refs_over_limit_warn_truncation_not_blocker(self):
        out = longform_preflight.preflight(_payload(refs={
            "images": [f"{i}.png" for i in range(10)],
            "videos": [f"{i}.mp4" for i in range(4)],
            "audios": [f"{i}.wav" for i in range(4)]}))
        self.assertTrue(out["ok"])
        joined = "；".join(out["warnings"])
        self.assertIn("参考图 10 张超过上限 9 张", joined)
        self.assertIn("参考视频 4 条超过上限 3 条", joined)
        self.assertIn("参考音频 4 条超过上限 3 条", joined)
        self.assertIn("截断", joined)

    def test_segment_images_over_limit_warns_on_row(self):
        out = longform_preflight.preflight(_payload(segments=[
            _seg(images=[f"{i}.png" for i in range(11)])]))
        self.assertTrue(out["ok"])
        self.assertEqual(out["rows"][0]["refs"]["images"], 11)
        self.assertTrue(any("第 1 段参考图 11 张" in x
                            for x in out["rows"][0]["issues"]))

    def test_condition_without_images_warns(self):
        out = longform_preflight.preflight(_payload(
            segments=[_seg(images=[])],
            refs={"images": [], "videos": [], "audios": []}))
        self.assertTrue(out["ok"])
        self.assertTrue(any("还没有参考图" in w for w in out["warnings"]))

    def test_drive_without_audio_is_blocker(self):
        out = longform_preflight.preflight(_payload(
            audio_mode="drive",
            refs={"images": ["a.png"], "videos": [], "audios": []}))
        self.assertFalse(out["ok"])
        self.assertTrue(any("没有驱动音频" in b for b in out["blockers"]))
        # 全局驱动音频或段级 audio_ref 任一有就不拦
        out = longform_preflight.preflight(_payload(
            audio_mode="drive",
            refs={"images": [], "videos": [], "audios": ["song.wav"]}))
        self.assertTrue(out["ok"])
        out = longform_preflight.preflight(_payload(
            audio_mode="drive", segments=[_seg(audio_ref="seg.wav")],
            refs={"images": [], "videos": [], "audios": []}))
        self.assertTrue(out["ok"])
        self.assertEqual(out["rows"][0]["refs"]["audios"], 1)

    def test_refmode_none_zeroes_images(self):
        out = longform_preflight.preflight(_payload(segments=[
            _seg(refMode="none", images=[])]))
        self.assertEqual(out["rows"][0]["refs"]["images"], 0)

    def test_estimate_scales_with_segments_and_megapixels(self):
        segs = [_seg(start=i * 8, end=(i + 1) * 8) for i in range(6)]
        out = longform_preflight.preflight(_payload(
            segments=segs, total_seconds=48, megapixels=2.0))
        self.assertEqual(out["stats"]["est_minutes"], [48.0, 84.0])
        self.assertEqual(out["stats"]["cost_tier"], "高")
        out = longform_preflight.preflight(_payload(megapixels=0.4))
        self.assertEqual(out["stats"]["est_minutes"], [2.0, 4.0])
        self.assertEqual(out["stats"]["cost_tier"], "低")


def _job(**kw):
    base = {"id": "a" * 32, "title": "测试/片", "status": "staged",
            "prompt": "统一词", "total_seconds": 16, "megapixels": 0.7,
            "audio_mode": "condition", "images": [{"url": "hero.png"}],
            "videos": [], "audios": [], "result": None,
            "progress": {"stage": "待生成", "segment": 0, "total": 2},
            "segments": [
                {"index": 1, "start": 0, "end": 8, "duration": 8,
                 "prompt": "画面：教室。林晚：你好呀", "status": "succeeded",
                 "video_file": "v1.mp4", "images": ["a.png"]},
                {"index": 2, "start": 8, "end": 16, "duration": 8,
                 "prompt": "走廊", "dialogue": "旁白：天亮了",
                 "status": "pending"}]}
    base.update(kw)
    return base


class ExportTests(unittest.TestCase):
    def test_srt_from_dialogue_and_prompt_lines(self):
        name, content, media = longform.export_job(_job(), "srt")
        self.assertTrue(name.endswith("-字幕.srt"))
        self.assertNotIn("/", name)                    # 标题路径符已洗
        self.assertIn("x-subrip", media)
        self.assertIn("1\n00:00:00,000 --> 00:00:08,000\n林晚：你好呀", content)
        self.assertIn("2\n00:00:08,000 --> 00:00:16,000\n旁白：天亮了", content)
        self.assertNotIn("画面", content)              # 导演标注不进字幕

    def test_srt_without_dialogue_raises(self):
        job = _job(segments=[{"index": 1, "start": 0, "end": 8, "duration": 8,
                              "prompt": "画面：空教室，阳光洒进来",
                              "status": "pending"}])
        with self.assertRaises(longform.LongformError) as cm:
            longform.export_job(job, "srt")
        self.assertIn("没有台词", str(cm.exception))

    def test_md_storyboard_list(self):
        name, content, media = longform.export_job(_job(), "md")
        self.assertTrue(name.endswith("-分镜清单.md"))
        self.assertIn("markdown", media)
        self.assertIn("第 1 段（0–8s · 8s · succeeded）", content)
        self.assertIn("提示词：画面：教室。林晚：你好呀", content)
        self.assertIn("素材：参考图：a.png", content)
        self.assertIn("成片：v1.mp4", content)
        self.assertIn("台词：旁白：天亮了", content)

    def test_json_same_structure(self):
        name, content, media = longform.export_job(_job(), "json")
        self.assertTrue(name.endswith("-分镜清单.json"))
        doc = json.loads(content)
        self.assertEqual(doc["status_label"], "待生成")
        self.assertEqual(doc["refs"]["images"], ["hero.png"])
        self.assertEqual(len(doc["segments"]), 2)
        self.assertEqual(doc["segments"][0]["dialogue"], "林晚：你好呀")
        self.assertEqual(doc["segments"][1]["status"], "pending")

    def test_bad_format_raises(self):
        with self.assertRaises(longform.LongformError):
            longform.export_job(_job(), "pdf")

    def test_route_download_headers_chinese_filename(self):
        from app import routes_longform
        with mock.patch.object(longform, "load_job", return_value=_job()):
            res = routes_longform.export_job("a" * 32, format="srt")
        disp = res.headers["content-disposition"]
        self.assertIn('filename="longform-aaaaaaaa.srt"', disp)
        self.assertIn("filename*=UTF-8''", disp)
        quoted = disp.split("filename*=UTF-8''", 1)[1]
        self.assertIn("字幕.srt", urllib.parse.unquote(quoted))
        self.assertIn("林晚：你好呀", res.body.decode("utf-8"))

    def test_route_bad_format_400_and_preflight_route(self):
        from fastapi import HTTPException
        from app import routes_longform
        with self.assertRaises(HTTPException) as cm:
            routes_longform.export_job("a" * 32, format="pdf")
        self.assertEqual(cm.exception.status_code, 400)
        out = routes_longform.preflight(_payload())
        self.assertTrue(out["ok"])

    def test_preflight_route_uses_job_audio_mode_when_node_recipe_stale(self):
        """绑定 job 为多参(condition)但节点旧 recipeId 错标对口型(drive)时，清单按 job 真值放行；显式切配方则按新口径校验。"""
        from app import routes_longform
        job = _job(recipe_id="h3-multiref", audio_mode="condition")
        stale = _payload(job_id=job["id"], audio_mode="drive",
                         refs={"images": ["hero.png"], "videos": [], "audios": []})
        with mock.patch.object(longform, "load_job", return_value=job):
            out = routes_longform.preflight(stale)
            self.assertTrue(out["ok"], out.get("blockers"))
            switched = dict(stale, recipe_changed=True)
            out2 = routes_longform.preflight(switched)
            self.assertFalse(out2["ok"])
            self.assertTrue(any("驱动音频" in b for b in out2["blockers"]))


class PauseTests(unittest.TestCase):
    def setUp(self):
        self.persist = mock.patch.object(longform, "_persist", lambda job: None)
        self.persist.start()
        self.addCleanup(self.persist.stop)
        self.addCleanup(longform._ACTIVE.clear)

    def _active_job(self, status="running"):
        job = _job(status=status, id=uuid.uuid4().hex)
        job["segments"] = [
            {"index": i + 1, "start": i * 8, "end": (i + 1) * 8,
             "duration": 8, "prompt": f"p{i}", "status": "pending"}
            for i in range(3)]
        job["workflows"] = {"first": "wf1", "continuations": []}
        longform._ACTIVE[job["id"]] = job
        return job

    def test_pause_active_job_sets_flag_only(self):
        job = self._active_job()
        out = longform.pause_job(job["id"])
        self.assertTrue(out["_pause"])
        self.assertEqual(out["status"], "running")     # 段内不强杀，等检查点
        self.assertTrue(longform.job_summary(out, with_live=False)
                        ["pause_requested"])

    def test_pause_non_active_raises_and_paused_idempotent(self):
        job = self._active_job(status="staged")
        with self.assertRaises(longform.LongformError):
            longform.pause_job(job["id"])
        job["status"] = "paused"
        self.assertEqual(longform.pause_job(job["id"])["status"], "paused")

    def test_pause_orphan_active_lands_paused_directly(self):
        job = _job(status="running")                   # 不在 _ACTIVE：无线程
        with mock.patch.object(longform, "load_job", return_value=job):
            out = longform.pause_job(job["id"])
        self.assertEqual(out["status"], "paused")
        self.assertNotIn("_pause", out)
        self.assertEqual(longform.STATUS_LABEL["paused"], "已暂停")

    def _fake_generate_mocks(self, job, pause_after_first=True):
        submitted = []

        def fake_submit(j, seg, index, total, **kw):
            submitted.append(index)

        def fake_wait(j, seg, index, on_event):
            seg["status"] = "succeeded"
            seg["video_file"] = f"v{index}.mp4"
            if pause_after_first and index == 1:
                j["_pause"] = True      # 模拟生成途中用户点暂停

        return submitted, [
            mock.patch.object(longform, "_submit_segment", fake_submit),
            mock.patch.object(longform, "_wait_segment", fake_wait),
            mock.patch.object(longform, "_harvest_segment",
                              lambda j, s, i: False),
            mock.patch.object(longform, "segment_uses_anchor",
                              lambda j, s, i: False),
            mock.patch.object(longform, "estimate_produced_seconds",
                              lambda *a: 8.0),
        ]

    def test_stage_generate_checkpoint_stops_between_segments(self):
        job = self._active_job()
        submitted, patches = self._fake_generate_mocks(job)
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        with self.assertRaises(longform._PauseRequested):
            longform._stage_generate(job)
        self.assertEqual(submitted, [1])               # 第 2 段没提交
        self.assertEqual(job["segments"][0]["status"], "succeeded")
        self.assertEqual(job["segments"][1]["status"], "pending")
        self.assertEqual(job["segments"][2]["status"], "pending")

    def test_run_job_lands_paused_then_resume_and_cancel(self):
        job = self._active_job()
        submitted, patches = self._fake_generate_mocks(job)
        patches.append(mock.patch.object(
            longform, "_stage_analyze_cut", lambda j: None))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        longform._run_job(job["id"])
        self.assertEqual(job["status"], "paused")
        self.assertEqual(job["error"], "")
        self.assertNotIn("_pause", job)                # 标志已消费
        self.assertNotIn(job["id"], longform._ACTIVE)  # 线程已退
        self.assertEqual(job["segments"][1]["status"], "pending")

        # resume 接受 paused（mock 掉拉线程，只验状态机入口；_persist 被 mock，
        # load_job 直接给回同一份账目，模拟从落盘读回）
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_start_thread",
                                  side_effect=lambda j: j) as start:
            out = longform.resume_job(
                job["id"], {"confirm_preflight": True})  # 夹具无母带，门控放行
        self.assertIs(out, job)
        start.assert_called_once()

        # cancel 清 pause 并直接落 cancelled（paused 无编排线程）
        job["_pause"] = True
        with mock.patch.object(longform, "load_job", return_value=job):
            out = longform.cancel_job(job["id"])
        self.assertEqual(out["status"], "cancelled")
        self.assertNotIn("_pause", out)

    def test_cancel_wins_over_pause_at_checkpoint(self):
        job = self._active_job()
        job["_pause"] = True
        job["_cancel"] = True
        with self.assertRaises(longform.LongformError):
            longform._check_cancel(job)
        longform._check_pause(job)                     # 不抛暂停：取消优先


class _FakeResponse:
    def __init__(self, status_code=200, data=None):
        self.status_code = status_code
        self._data = data or {"queue_running": [1], "queue_pending": [1, 2]}

    def json(self):
        return self._data


class _FakeClient:
    """按脚本逐次响应：异常实例就抛，_FakeResponse 就返回；记录每次超时。"""
    script: list = []
    timeouts: list = []

    def __init__(self, base_url=None, timeout=None, **kw):
        type(self).timeouts.append(timeout)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def get(self, path):
        item = type(self).script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class StatusRetryTests(unittest.TestCase):
    def setUp(self):
        import httpx
        self.httpx = httpx
        exec_pool.clear_status_cache()
        self.addCleanup(exec_pool.clear_status_cache)
        _FakeClient.script = []
        _FakeClient.timeouts = []
        ep = {"id": "ep1", "url": "http://127.0.0.1:8188", "label": "本机",
              "enabled": True}
        cfg = {"endpoints": [ep], "timeouts": {"request": 5}}
        for patcher in (
                mock.patch.object(exec_pool, "load", return_value=cfg),
                mock.patch.object(exec_pool, "pool_for", return_value=None),
                mock.patch.object(exec_pool.httpx, "Client", _FakeClient)):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.ep = ep

    def test_transport_failure_retries_once_with_wider_timeout(self):
        _FakeClient.script = [self.httpx.ConnectError("boom"),
                              _FakeResponse(200)]
        out = exec_pool.status_of("pid:ep1", timeout=0.5, endpoint=self.ep)
        self.assertTrue(out["online"])
        self.assertEqual((out["running"], out["pending"]), (1, 2))
        self.assertEqual(_FakeClient.timeouts, [0.5, 2.5])  # max(0.5*2, 2.5)

    def test_retry_timeout_doubles_when_above_floor(self):
        _FakeClient.script = [self.httpx.ReadTimeout("slow"),
                              _FakeResponse(200)]
        out = exec_pool.status_of("pid:ep1", timeout=2.0, endpoint=self.ep)
        self.assertTrue(out["online"])
        self.assertEqual(_FakeClient.timeouts, [2.0, 4.0])

    def test_http_error_does_not_retry(self):
        _FakeClient.script = [_FakeResponse(503)]
        out = exec_pool.status_of("pid:ep1", timeout=0.5, endpoint=self.ep)
        self.assertFalse(out["online"])
        self.assertEqual(out["detail"], "HTTP 503")
        self.assertEqual(len(_FakeClient.timeouts), 1)

    def test_two_transport_failures_give_up_offline(self):
        _FakeClient.script = [self.httpx.ConnectError("a"),
                              self.httpx.ConnectError("b")]
        out = exec_pool.status_of("pid:ep1", timeout=0.5, endpoint=self.ep)
        self.assertFalse(out["online"])
        self.assertEqual(len(_FakeClient.timeouts), 2)

    def test_success_first_try_and_cache_unchanged(self):
        _FakeClient.script = [_FakeResponse(200)]
        out = exec_pool.status_of("pid:ep1", timeout=0.5, endpoint=self.ep)
        self.assertTrue(out["online"])
        self.assertEqual(len(_FakeClient.timeouts), 1)
        again = exec_pool.status_of("pid:ep1", timeout=0.5, endpoint=self.ep)
        self.assertTrue(again["online"])
        self.assertEqual(len(_FakeClient.timeouts), 1)   # TTL 内走缓存


if __name__ == "__main__":
    unittest.main()


class JobUploadScopeTests(unittest.TestCase):
    def test_upload_scope_uses_job_channel(self):
        # 长视频素材上传必须按 job 渠道分发，不能走默认本机地址
        seen = {}

        def fake_targets(channel_id="", node_key=""):
            seen["channel_id"] = channel_id
            return [{"base": "https://comfy.example.test"}]

        from app import app_exec, comfy
        with mock.patch.object(app_exec, "upload_targets_for_channel", fake_targets):
            with longform._job_upload_scope({"channel_id": "ch-5070ti"}):
                self.assertEqual(seen["channel_id"], "ch-5070ti")
                self.assertEqual([t["base"] for t in comfy.current_targets()],
                                 ["https://comfy.example.test"])
        self.assertEqual(comfy.current_targets(), [])


class ResumeReuseTests(unittest.TestCase):
    """重启恢复：旧任务还在排队/采样就复用，不再重提（2026-12-25 队列堆重复任务）。"""

    def setUp(self):
        self.persist = mock.patch.object(longform, "_persist", lambda job: None)
        self.persist.start()
        self.addCleanup(self.persist.stop)
        self.addCleanup(longform._ACTIVE.clear)

    def _job(self):
        job = _job(status="running", id=uuid.uuid4().hex)
        job["workflows"] = {"first": "wf1", "continuations": []}
        job["segments"] = [
            {"index": 1, "start": 0, "end": 8, "duration": 8, "prompt": "p1",
             "status": "succeeded", "video_file": "v1.mp4"},
            {"index": 2, "start": 8, "end": 16, "duration": 8, "prompt": "p2",
             "status": "running", "task_id": "task-old", "gen_started_at": 100.0},
        ]
        return job

    def _run(self, job, task_status):
        waited = []

        def fake_wait(j, seg, index, on_event):
            waited.append((index, seg.get("task_id")))
            seg["status"] = "succeeded"
            seg["video_file"] = f"v{index}.mp4"

        with mock.patch("app.tasks.get", return_value={"status": task_status}), \
                mock.patch.object(longform, "_submit_segment") as submit, \
                mock.patch.object(longform, "_wait_segment", fake_wait), \
                mock.patch.object(longform, "_attach_segment_quality", return_value={}), \
                mock.patch.object(longform, "estimate_produced_seconds",
                                  lambda *a: 8.0):
            longform._stage_generate(job)
        return waited, submit

    def test_running_orphan_reused_not_resubmitted(self):
        job = self._job()
        waited, submit = self._run(job, "running")
        submit.assert_not_called()
        self.assertEqual(waited, [(2, "task-old")])
        seg = job["segments"][1]
        self.assertEqual(seg["status"], "succeeded")
        self.assertEqual(seg["task_id"], "task-old")
        self.assertEqual(seg["gen_started_at"], 100.0)   # 沿用旧起表，不重置

    def test_failed_orphan_resubmitted(self):
        job = self._job()

        def fake_submit(j, seg, index, total, **kw):
            seg["task_id"] = "task-new"

        waited = []

        def fake_wait(j, seg, index, on_event):
            waited.append((index, seg.get("task_id")))
            seg["status"] = "succeeded"
            seg["video_file"] = f"v{index}.mp4"

        with mock.patch("app.tasks.get", return_value={"status": "failed"}), \
                mock.patch.object(longform, "_submit_segment", fake_submit), \
                mock.patch.object(longform, "_wait_segment", fake_wait), \
                mock.patch.object(longform, "_attach_segment_quality", return_value={}), \
                mock.patch.object(longform, "estimate_produced_seconds",
                                  lambda *a: 8.0):
            longform._stage_generate(job)
        self.assertEqual(waited, [(2, "task-new")])
        self.assertGreaterEqual(job["segments"][1]["gen_started_at"], 100.0)
