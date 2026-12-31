# -*- coding: utf-8 -*-
"""长视频导演台一镜到底 P0/P1 修复回归：

- P0-1 单段重跑/续跑不被旧 run_scope 劫持；锚点依赖预检；
- P0-2 create/rerun/resume 统一过 preflight 门控；素材验存在/类型；
  段长上限按模板契约（默认 H3 12s）；段级 videos/audios 超槽 warning；
- P0-3 stale 合并拦截（confirm 放行落账）、沿链传递、history 存
  anchor_src 切版恢复、连续性后开空锚点标 stale；
- P0-4 drive 短段尾帧冻结补齐（align_plan pad + tpad 命令）；
- P1-5 node:<id> 按 kind 解析（视频/音频不解析成封面图）；
- P1-7 锚点段提示词连续性注记；连续性开无接续模板 blocker（整曲豁免）；
- P2-12 drive Σ段长与母带差 >0.1s blocker；段间隙/重叠 blocker。

运行：python -m unittest tests.test_longform_director_gates
全部 mock，不碰真实 data/、不启动真生成。
"""
from __future__ import annotations

import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
os.environ.setdefault("SIMPLE_HOME",
                      tempfile.mkdtemp(prefix="lf_gates_home_"))

from app import longform, longform_plan, longform_preflight  # noqa: E402


def _seg(index, duration=8.0, status="pending", **kw):
    start = (index - 1) * duration
    row = {"index": index, "segmentId": f"seg_{index - 1}",
           "start": start, "end": start + duration, "duration": duration,
           "prompt": f"画面{index}", "seed": -1, "status": status,
           "anchor": index > 1, "dialogue": "", "images": None,
           "ref_mode": "inherit"}
    row.update(kw)
    return row


def _job(segments, **kw):
    job = {"id": "a" * 32, "status": "staged", "canvas_id": "",
           "node_id": "", "recipe_id": "h3-multiref",
           "audio_mode": "condition", "total_seconds": 40.0,
           "target_seconds": 8.0, "megapixels": 0.7,
           "continuity_enabled": True, "prompt": "统一提示词",
           "segment_prompts": [], "images": [], "videos": [], "audios": [],
           "audio": {"url": ""}, "post": None,
           "workflows": {"first": "canvas/WF-13-h3-lossless-canvas.json",
                         "continuations":
                             ["canvas/WF-15-h3-anchor-continuation.json"]},
           "segments": segments, "run_requests": {}, "notes": [],
           "progress": {}, "result": None, "error": "",
           "run_scope": None, "run_attempt": 0}
    job.update(kw)
    return job


class _GateBase(unittest.TestCase):
    def setUp(self):
        self.started = []
        for patcher in (
                mock.patch.object(longform, "_persist", lambda j: None),
                mock.patch.object(
                    longform, "_start_thread",
                    side_effect=lambda j: self.started.append(j) or j)):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(longform._ACTIVE.clear)

    def _with_job(self, job):
        return mock.patch.object(longform, "load_job", return_value=job)


class RerunScopeTests(_GateBase):
    """P0-1：重跑显式写 scope，旧范围不劫持；锚点缺前置预检。"""

    def test_rerun_writes_scope_targets_only_this_segment(self):
        segs = [_seg(1, status="succeeded", video_file="v1.mp4"),
                _seg(2, status="succeeded", video_file="v2.mp4",
                     anchor_src="v1.mp4"),
                _seg(3)]
        job = _job(segs, run_scope={"mode": "selected",
                                    "targets": ["seg_2"],
                                    "segment_ids": ["seg_2"]})
        with self._with_job(job):
            out = longform.rerun_segment(job["id"], 2)
        self.assertEqual(out["run_scope"]["targets"], ["seg_1"],
                         "重跑段2的 scope 只能是段2，不被旧 targets=[seg_2] 劫持")
        self.assertTrue(out["run_scope"]["merge_when_ready"])
        self.assertEqual(segs[1]["status"], "pending")
        self.assertEqual(segs[2]["status"], "pending")
        self.assertEqual(len(self.started), 1)

    def test_rerun_cascade_scope_is_cascade_set(self):
        segs = [_seg(1, status="succeeded", video_file="v1.mp4"),
                _seg(2, status="succeeded", video_file="v2.mp4",
                     anchor_src="v1.mp4"),
                _seg(3, status="succeeded", video_file="v3.mp4",
                     anchor_src="v2.mp4")]
        job = _job(segs)
        with self._with_job(job):
            out = longform.rerun_segment(job["id"], 2, cascade=True)
        self.assertEqual(out["run_scope"]["targets"], ["seg_1", "seg_2"])

    def test_rerun_anchor_missing_prev_errors_without_mutation(self):
        segs = [_seg(1), _seg(2, status="succeeded", video_file="v2.mp4")]
        job = _job(segs, run_scope={"mode": "selected",
                                    "targets": ["seg_0"]})
        with self._with_job(job):
            with self.assertRaises(longform.LongformError) as ctx:
                longform.rerun_segment(job["id"], 2)
        self.assertIn("第 1 段", str(ctx.exception))
        self.assertIn("还没有成片", str(ctx.exception))
        self.assertEqual(ctx.exception.missing_dependencies, ["seg_0"])
        # 不归档、不标 failed、scope 不动、线程不起
        self.assertEqual(segs[1]["status"], "succeeded")
        self.assertEqual(segs[1]["video_file"], "v2.mp4")
        self.assertNotIn("history", segs[1])
        self.assertEqual(job["run_scope"]["targets"], ["seg_0"])
        self.assertEqual(self.started, [])

    def test_resume_clears_scope_and_gates_pending(self):
        segs = [_seg(1, status="succeeded", video_file="v1.mp4"),
                _seg(2, prompt=""), _seg(3)]
        job = _job(segs, status="failed", prompt="",
                   run_scope={"mode": "selected", "targets": ["seg_2"]})
        with self._with_job(job):
            with self.assertRaises(longform.LongformError) as ctx:
                longform.resume_job(job["id"])
            self.assertTrue(any("没有提示词" in b
                                for b in ctx.exception.preflight_blockers))
            self.assertEqual(self.started, [], "被清单拦时不起线程")
            out = longform.resume_job(job["id"],
                                      {"confirm_preflight": True})
        self.assertIsNone(out["run_scope"], "续跑清 scope 跑全部 pending")
        self.assertEqual(out["preflight_confirmations"][0]["mode"], "resume")
        self.assertEqual(len(self.started), 1)


class CreateGateTests(_GateBase):
    """P0-2：普通 create（无 run_scope）也过清单。"""

    def _create(self, payload):
        with mock.patch.object(longform.threading, "Thread") as thread:
            thread.return_value.start = lambda: None
            return longform.create_job(payload)

    def test_create_without_scope_allows_over_12s_and_gates_real_blocker(self):
        # 取消 12s 限制：单段 13s（以及 12.5s×2）不再被清单拦截
        ok_payload = {"recipe_id": "h3-multiref", "total_seconds": 26,
                      "prompt": "统一词",
                      "segments": [_seg(1, duration=13.0),
                                   _seg(2, duration=13.0)]}
        ok_payload["segments"][1].update({"start": 13.0, "end": 26.0})
        ok_job = self._create(ok_payload)
        self.addCleanup(lambda: longform._ACTIVE.pop(ok_job["id"], None))
        self.assertEqual([s["duration"] for s in ok_job["segments"]], [13.0, 13.0])

        # 真实 blocker（空提示词）仍拦，confirm_preflight 放行
        payload = {"recipe_id": "h3-multiref", "total_seconds": 16,
                   "prompt": "",
                   "segments": [_seg(1, prompt=""), _seg(2, prompt="有词")]}
        with self.assertRaises(longform.LongformError) as ctx:
            self._create(payload)
        self.assertTrue(any("没有提示词" in b
                            for b in ctx.exception.preflight_blockers))
        payload["confirm_preflight"] = True
        job = self._create(payload)
        self.addCleanup(lambda: longform._ACTIVE.pop(job["id"], None))
        self.assertEqual(job["preflight_confirmations"][0]["mode"], "create")

    def test_create_deleted_node_ref_is_blocker_not_counted(self):
        payload = {"recipe_id": "h3-multiref", "total_seconds": 16,
                   "canvas_id": "cv1", "prompt": "统一词",
                   "images": [{"url": "node:gone"}],
                   "segments": [_seg(1), _seg(2)]}
        with mock.patch("app.canvas_store.load_canvas",
                        return_value={"id": "cv1", "nodes": []}):
            with self.assertRaises(longform.LongformError) as ctx:
                self._create(payload)
        self.assertTrue(any("node:gone" in b
                            for b in ctx.exception.preflight_blockers))

    def test_rerun_gated_before_archive(self):
        segs = [_seg(1, status="succeeded", video_file="v1.mp4"),
                _seg(2, prompt="", status="succeeded",
                     video_file="v2.mp4", anchor_src="v1.mp4")]
        job = _job(segs, prompt="")
        with self._with_job(job):
            with self.assertRaises(longform.LongformError):
                longform.rerun_segment(job["id"], 2)
            self.assertEqual(segs[1]["status"], "succeeded",
                             "清单拦下时不归档旧产物")
            self.assertNotIn("history", segs[1])
            longform.rerun_segment(job["id"], 2,
                                   payload={"confirm_preflight": True})
        self.assertEqual(segs[1]["status"], "pending")
        self.assertEqual(job["preflight_confirmations"][0]["mode"], "rerun")


class PreflightRuleTests(unittest.TestCase):
    """P0-2/P1-7/P2-12 纯函数清单规则。"""

    def _payload(self, **kw):
        base = {"segments": [
                    {"index": 1, "start": 0, "end": 8, "duration": 8,
                     "prompt": "一", "anchor": False, "images": ["a.png"]},
                    {"index": 2, "start": 8, "end": 16, "duration": 8,
                     "prompt": "二", "anchor": True, "images": ["a.png"]}],
                "prompt": "", "total_seconds": 16, "audio_mode": "condition",
                "refs": {"images": ["a.png"], "videos": [], "audios": []}}
        base.update(kw)
        return base

    def test_segment_max_uncapped_by_default_and_explicit_override(self):
        segs = self._payload()["segments"]
        segs[0].update({"end": 13, "duration": 13})
        segs[1].update({"start": 13, "end": 16, "duration": 3})
        out = longform_preflight.preflight(self._payload(segments=segs))
        self.assertTrue(out["ok"], out["blockers"])
        self.assertIsNone(out["stats"]["max_segment_seconds"])
        capped = longform_preflight.preflight(
            self._payload(segments=segs, max_segment_seconds=12))
        self.assertTrue(any("超过单段上限 12s" in b
                            for b in capped["blockers"]))
        out = longform_preflight.preflight(
            self._payload(segments=segs, max_segment_seconds=15))
        self.assertTrue(out["ok"], out["blockers"])

    def test_segment_videos_audios_over_slot_warn(self):
        segs = self._payload()["segments"]
        segs[0]["videos"] = [f"{i}.mp4" for i in range(4)]
        segs[0]["audios"] = [f"{i}.wav" for i in range(5)]
        out = longform_preflight.preflight(self._payload(segments=segs))
        joined = "；".join(out["warnings"])
        self.assertIn("第 1 段参考视频 4 条超过上限 3 条", joined)
        self.assertIn("第 1 段参考音频 5 条超过上限 3 条", joined)
        self.assertTrue(out["ok"])

    def test_ref_type_mismatch_blocker(self):
        out = longform_preflight.preflight(self._payload(refs={
            "images": ["a.png"], "videos": ["cover.jpg"], "audios": []}))
        self.assertFalse(out["ok"])
        self.assertTrue(any("参考视频类型不对" in b
                            for b in out["blockers"]))

    def test_continuity_without_template_blocker_whole_exempt(self):
        out = longform_preflight.preflight(self._payload(
            continuity_enabled=True, has_continuation_template=False))
        self.assertTrue(any("没有接续模板" in b for b in out["blockers"]))
        out = longform_preflight.preflight(self._payload(
            continuity_enabled=True, has_continuation_template=False,
            orchestration="whole"))
        self.assertFalse(any("没有接续模板" in b for b in out["blockers"]))

    def test_drive_master_total_mismatch_blocker(self):
        out = longform_preflight.preflight(self._payload(
            audio_mode="drive", master_seconds=20.0,
            refs={"images": [], "videos": [], "audios": ["song.wav"]}))
        self.assertTrue(any("驱动母带时长 20s" in b
                            for b in out["blockers"]))
        out = longform_preflight.preflight(self._payload(
            audio_mode="drive", master_seconds=16.05,
            refs={"images": [], "videos": [], "audios": ["song.wav"]}))
        self.assertTrue(out["ok"], out["blockers"])

    def test_gap_and_overlap_blockers_subset_exempt(self):
        segs = self._payload()["segments"]
        segs[1].update({"start": 9, "end": 17})
        out = longform_preflight.preflight(self._payload(segments=segs))
        self.assertTrue(any("间隙" in b for b in out["blockers"]))
        segs[1].update({"start": 7, "end": 15})
        out = longform_preflight.preflight(self._payload(segments=segs))
        self.assertTrue(any("重叠" in b for b in out["blockers"]))
        out = longform_preflight.preflight(self._payload(
            segments=segs, segments_complete=False))
        self.assertFalse(any("重叠" in b for b in out["blockers"]))


class StaleGateTests(_GateBase):
    """P0-3：stale 不静默合并、沿链传递、history anchor_src。"""

    def _stale_job(self):
        segs = [_seg(1, status="succeeded", video_file="v1_new.mp4"),
                _seg(2, status="succeeded", video_file="v2.mp4",
                     anchor_src="v1_old.mp4"),
                _seg(3, status="succeeded", video_file="v3.mp4",
                     anchor_src="v2.mp4")]
        return _job(segs)

    def test_stale_propagates_along_chain(self):
        job = self._stale_job()
        stale = longform_plan.refresh_stale(job)
        self.assertEqual(stale, [2, 3],
                         "段3锚的段2本身 stale，段3也要标（传递）")

    def test_empty_anchor_src_marks_stale_when_continuity_on(self):
        segs = [_seg(1, status="succeeded", video_file="v1.mp4"),
                _seg(2, status="succeeded", video_file="v2.mp4")]
        job = _job(segs)
        self.assertEqual(longform_plan.refresh_stale(job), [2])
        job["continuity_enabled"] = False
        self.assertEqual(longform_plan.refresh_stale(job), [])

    def test_merge_blocked_by_stale_then_confirm_passes_and_records(self):
        job = self._stale_job()
        with self._with_job(job):
            with self.assertRaises(longform.LongformError) as ctx:
                longform.merge_job(job["id"])
            self.assertEqual(
                [s["index"] for s in ctx.exception.stale_segments], [2, 3])
            self.assertEqual(self.started, [], "stale 拦下时不起合并")
            out = longform.merge_job(job["id"], confirm_quality=True)
            self.assertEqual(len(self.started), 1)
            self.assertTrue(out.get("_merge_only"))
            self.assertEqual(len(out["stale_confirmations"]), 2)
            # 同一状态再合并不再重复拦（指纹已确认）
            longform.merge_job(job["id"])
            self.assertEqual(len(self.started), 2)
            # 上段再换版 → 指纹变 → 重新拦截
            job["segments"][0]["video_file"] = "v1_newer.mp4"
            with self.assertRaises(longform.LongformError):
                longform.merge_job(job["id"])

    def test_auto_merge_blocked_by_stale_goes_staged(self):
        job = self._stale_job()
        job["status"] = "running"
        with mock.patch.object(longform, "load_job", return_value=job), \
                mock.patch.object(longform, "_stage_analyze_cut",
                                  lambda j: None), \
                mock.patch.object(longform, "_stage_generate",
                                  lambda j: None), \
                mock.patch.object(longform, "_stage_merge") as merge:
            longform._run_job_inner(job["id"], job)
        merge.assert_not_called()
        self.assertEqual(job["status"], "staged")
        self.assertTrue(any("stale" in n["note"] for n in job["notes"]))

    def test_history_stores_anchor_src_and_switch_restores(self):
        seg = _seg(2, status="succeeded", video_file="v2.mp4",
                   anchor_src="v1.mp4", produced_seconds=8.1)
        longform_plan._archive_segment(seg, "rerun")
        self.assertEqual(seg["history"][0]["anchor_src"], "v1.mp4")
        seg.update({"status": "succeeded", "video_file": "v2b.mp4",
                    "anchor_src": "v1b.mp4"})
        self.assertTrue(longform_plan.switch_version(seg, "v2.mp4"))
        self.assertEqual(seg["anchor_src"], "v1.mp4",
                         "切回旧版恢复该版锚点源，stale 判定有依据")
        self.assertEqual(seg["history"][-1]["anchor_src"], "v1b.mp4")


class AlignPadTests(unittest.TestCase):
    """P0-4：drive 短段补齐，实际铺轨窗。"""

    def test_align_plan_pads_short_segment_to_drive(self):
        segs = [{"index": 1, "start": 0, "end": 8, "video_file": "v1.mp4",
                 "produced_seconds": 7.5},
                {"index": 2, "start": 8, "end": 16, "video_file": "v2.mp4",
                 "produced_seconds": 8.4}]
        plan = longform.align_plan(segs, pad_to_drive=True)
        self.assertEqual(plan["clips"][0]["trim_to"], 8.0)
        self.assertEqual(plan["clips"][0]["pad_seconds"], 0.5)
        self.assertEqual(plan["clips"][1]["pad_seconds"], 0.0)
        self.assertEqual(plan["video_seconds"], 16.0)
        self.assertEqual((plan["audio_from"], plan["audio_to"]), (0.0, 16.0))
        self.assertEqual(plan["drift_seconds"], 0.0)
        # 不补时旧口径：短段按出片长，后续提前（drift 为负）
        old = longform.align_plan(segs)
        self.assertLess(old["drift_seconds"], 0)

    def test_trim_video_command_uses_tpad_apad(self):
        cmds = []

        class _Proc:
            returncode = 0
            stderr = b""

        def fake_run(cmd, timeout):
            cmds.append(cmd)
            pathlib.Path(cmd[-1]).write_bytes(b"x" * 2048)
            return _Proc()

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(longform, "_run_ff", fake_run):
            dst = pathlib.Path(tmp) / "trim.mp4"
            ok = longform._trim_video("ffmpeg", pathlib.Path("src.mp4"),
                                      dst, 8.0, pad_seconds=0.5)
        self.assertTrue(ok)
        joined = " ".join(cmds[0])
        self.assertIn("tpad=stop_mode=clone:stop_duration=0.500000", joined)
        self.assertIn("apad=whole_dur=8.000000", joined)


class NodeKindTests(unittest.TestCase):
    """P1-5：node:<id> 按 kind 选字段验后缀。"""

    def test_video_node_resolves_video_not_cover(self):
        node = {"id": "v1", "finalUrl": "/assets/output/cover.jpg",
                "images": [{"url": "/assets/output/cover.jpg"}],
                "videos": [{"url": "/assets/output/clip.mp4"}]}
        self.assertEqual(longform._node_media_url(node, "video"),
                         "/assets/output/clip.mp4")
        node2 = {"id": "v2", "videoUrl": "/assets/output/clip2.mp4",
                 "finalUrl": "/assets/output/cover.jpg"}
        self.assertEqual(longform._node_media_url(node2, "video"),
                         "/assets/output/clip2.mp4")

    def test_audio_node_and_type_mismatch_errors(self):
        node = {"id": "a1", "audioUrl": "/assets/input/voice.wav",
                "finalUrl": "/assets/output/cover.jpg"}
        self.assertEqual(longform._node_media_url(node, "audio"),
                         "/assets/input/voice.wav")
        cover_only = {"id": "v3", "finalUrl": "/assets/output/cover.jpg",
                      "images": [{"url": "/assets/output/cover.jpg"}]}
        with self.assertRaises(longform.LongformError) as ctx:
            longform._node_media_url(cover_only, "video")
        self.assertIn("类型不对", str(ctx.exception))
        with self.assertRaises(longform.LongformError):
            longform._node_media_url(cover_only, "audio")

    def test_image_pool_kind_tagged_entries(self):
        node = {"id": "m1", "finalUrl": "/assets/output/clip.mp4",
                "images": [{"url": "/assets/output/clip.mp4",
                            "kind": "video"},
                           {"url": "/assets/input/hero.png",
                            "kind": "image"}]}
        self.assertEqual(longform._node_media_url(node, "image"),
                         "/assets/input/hero.png")
        self.assertEqual(longform._node_media_url(node, "video"),
                         "/assets/output/clip.mp4")


class ContinuityPromptTests(unittest.TestCase):
    """P1-7：锚点段拼连续性注记，独立段不拼、不重复拼。"""

    def test_note_appended_only_when_anchored(self):
        out = longform._continuity_prompt("人物走进教室", anchored=True)
        self.assertIn("紧接上一段尾帧", out)
        self.assertIn("不要切镜", out)
        self.assertIn("不要重新开场", out)
        self.assertEqual(longform._continuity_prompt(out, anchored=True),
                         out, "已含注记不重复拼")
        self.assertEqual(
            longform._continuity_prompt("人物走进教室", anchored=False),
            "人物走进教室")


class MissingJobContractTests(unittest.TestCase):
    """原 job 不在本机（导入/复制画布带着原机器 jobId）。

    后端这句文案是前端自动恢复的判定依据：
    static/js/canvas-longform.js::isMissingJobError 匹配「找不到长视频任务」→
    forgetJob 摘死绑定 → 按节点导演稿新建任务（2026-12-26 云端导入画布点重烧实测）。
    改后端文案必须同步改前端（probe_longform_director 的 13 组断言守前端侧）。
    """

    def test_load_missing_job_message_is_contract(self):
        with mock.patch.object(longform, "_job_path") as jp:
            jp.return_value = ROOT / "tests" / "_no_such_longform_job_.json"
            with self.assertRaises(longform.LongformError) as ctx:
                longform.load_job("538b584557fc42fd8f4d2baf747c9d9b")
        self.assertTrue(str(ctx.exception).startswith("找不到长视频任务"),
                        "文案变了前端 isMissingJobError 就认不出，导入画布重烧会回到 400 死绑")

    def test_run_route_maps_missing_job_to_400_plain_text(self):
        from fastapi import HTTPException
        from app import routes_longform
        with mock.patch.object(longform, "run_job") as rj:
            rj.side_effect = longform.LongformError(
                "找不到长视频任务：538b584557fc42fd8f4d2baf747c9d9b")
            with self.assertRaises(HTTPException) as ctx:
                routes_longform.run_job("538b584557fc42fd8f4d2baf747c9d9b", {})
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("找不到长视频任务", str(ctx.exception.detail),
                      "/run 必须把「找不到」作为 400 纯文案 detail 回前端（前端按文案识别恢复）")


if __name__ == "__main__":
    unittest.main()
