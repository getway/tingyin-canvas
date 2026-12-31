# -*- coding: utf-8 -*-
"""按提示词/剧本自动规划分镜（规则解析 + plan_job 接入 + 路由 AI 兜底）。

运行：python -m unittest tests.test_longform_script
数据隔离：临时 SIMPLE_HOME（与 test_core 同口径），不碰真实 data/。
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

_TMP = pathlib.Path(tempfile.mkdtemp(prefix="longform_script_test_"))
os.environ.setdefault("SIMPLE_HOME", "")
os.environ.setdefault("SIMPLE_DATA_DIR", str(_TMP / "data"))
os.environ.setdefault("SIMPLE_CANVAS_DIR", str(_TMP / "data" / "canvases"))

from app import longform, longform_ai, longform_script  # noqa: E402

HEAD = """@图片1 为巨型甲壳凶兽首领
@图片2 为黑色女性机甲战士
@图片3 为场景
【生成内容】 一段 8 秒的科幻动作片段：黑色机甲战士在荒漠废墟广场迎战甲壳凶兽首领，短暂交锋后获胜。
【视觉风格】 真人实拍科幻动作电影质感；黄昏暖金色光线，扬尘弥漫。
【角色】 黑方：成年亚洲女性仿生机甲战士，黑色齐耳短发，黑色机械战甲，左右前臂各一把黑色一体化刺刃。凶兽：身高达六七米的庞然大物，全身暗铁色层叠厚甲，双眼暗红。
【场景】 末日荒漠废墟广场：龟裂土黄色地面、倾斜的旧广告牌、锈蚀报废的汽车。
【快速节奏与运镜】 超高速动作编排、快速甩镜、贴身跟拍；全程不间断打斗。
"""
SHOTS = """ [00:00-00:03] 镜头1：背面视角。黑色机甲重重摔在龟裂地面上，翻滚数圈撞上锈蚀汽车才停下，尘土飞溅。镜头跟拍翻滚。
 [00:03-00:05] 镜头2：面部特写。黑色齐耳短发凌乱，脸颊沾尘，眼神锐利。她撑地起身，双刃展开。
[00:05-00:08] 镜头3：蹬地冲回，飞跃劈砍。她踩上汽车引擎盖腾空，双刃交叉劈向凶兽面甲，火星迸出。
【声音设计】 废墟风声、金属碰撞、甲壳碎裂；快节奏电子鼓点。
【负面提示词】 慢动作、站桩摆拍、血腥、字幕、水印
"""
FULL = HEAD + SHOTS
SCRIPT = FULL + FULL       # 用户真实稿：同一份提示词贴了两遍


class LongformScriptParseTests(unittest.TestCase):
    def test_timed_script_merges_short_shots_merges_global_and_drops_negative(self):
        out = longform_script.plan_from_script(SCRIPT, total=8, target=8, max_len=12.5)
        self.assertEqual(out["mode"], "script-timed")
        self.assertEqual(out["duration"], 8.0)
        # 3 镜共 8s、每镜都短于目标段长 8s → 并成 1 段（不再 3s 一段）
        self.assertEqual(len(out["segments"]), 1)
        self.assertEqual([(s["start"], s["end"]) for s in out["segments"]], [(0.0, 8.0)])
        self.assertEqual([s["shotLabel"] for s in out["segments"]], ["1-3"])
        self.assertEqual(len([k for k in ("segmentId",) if k in out["segments"][0]]), 0)
        p1 = out["segments"][0]["prompt"]
        # 别名行归一成 H3 槽位 + 全局设定并入段词 + 本段各镜（带秒段）依次排开
        self.assertIn("<Picture 1> 为巨型甲壳凶兽首领", p1)
        self.assertIn("<Picture 2> 为黑色女性机甲战士", p1)
        for key in ("【视觉风格】", "【角色】", "【场景】", "【快速节奏与运镜】", "【声音设计】",
                    "【本段镜头】镜头1（0-3s）：背面视角", "镜头2（3-5s）：面部特写",
                    "镜头3（5-8s）：蹬地冲回"):
            self.assertIn(key, p1, "段提示词缺 " + key)
        # 概述/负面/原始时间码标签不进段词（否则模型首段就演完结局、否定句进正向词）
        for bad in ("【生成内容】", "【负面提示词】", "慢动作、站桩摆拍", "[00:00-00:03]"):
            self.assertNotIn(bad, p1)
        self.assertIn("【生成内容】", out["overview"])
        self.assertIn("【负面提示词】", out["negative"])
        self.assertEqual(out["refs"], {"1": "巨型甲壳凶兽首领", "2": "黑色女性机甲战士", "3": "场景"})
        # 重复贴稿只取第一遍 + 记录合并
        self.assertTrue(any("重复稿" in n for n in out["notes"]), out["notes"])
        self.assertTrue(any("并成 1 段" in n for n in out["notes"]), out["notes"])
        # 重复稿的全局设定块也只留一份（否则 8 秒的段词里【视觉风格】【角色】各写两遍）
        self.assertEqual(p1.count("【视觉风格】"), 1)
        self.assertEqual(p1.count("【角色】"), 1)

    def test_timed_short_shots_grouped_into_8_12s_segments(self):
        parts = []
        edges = [0, 3, 5, 8, 11, 14, 17, 20, 23, 26, 30]
        for i in range(10):
            parts.append(f"[00:{edges[i]:02d}-00:{edges[i + 1]:02d}] 镜头{i + 1}：第 {i + 1} 镜的动作。")
        out = longform_script.plan_from_script("\n".join(parts), total=30, target=8, max_len=12)
        segs = out["segments"]
        self.assertEqual(len(segs), 3)
        self.assertEqual([(s["start"], s["end"]) for s in segs],
                         [(0.0, 11.0), (11.0, 20.0), (20.0, 30.0)])
        self.assertEqual([s["shotLabel"] for s in segs], ["1-4", "5-7", "8-10"])
        for s in segs:
            self.assertGreaterEqual(s["duration"], 8.0)
            self.assertLessEqual(s["duration"], 12.0)
        self.assertIn("镜头1（0-3s）：第 1 镜的动作。", segs[0]["prompt"])
        self.assertIn("镜头4（8-11s）：第 4 镜的动作。", segs[0]["prompt"])
        self.assertNotIn("镜头5（11-14s）", segs[0]["prompt"])
        self.assertTrue(any("并成 3 段" in n for n in out["notes"]), out["notes"])

    def test_listed_shots_without_timecode_split_evenly(self):
        script = "【风格】冷色霓虹。\n镜头1：主角奔跑。\n镜头2：回头张望。\n镜头3：霓虹灯下停住。\n【负面提示词】模糊"
        out = longform_script.plan_from_script(script, total=24, target=8)
        self.assertEqual(out["mode"], "script-list")
        self.assertEqual([(s["start"], s["end"]) for s in out["segments"]],
                         [(0.0, 8.0), (8.0, 16.0), (16.0, 24.0)])
        self.assertIn("【本段镜头】镜头1：主角奔跑。", out["segments"][0]["prompt"])
        self.assertNotIn("【负面提示词】", out["segments"][0]["prompt"])
        self.assertEqual(out["negative"], "【负面提示词】模糊")

    def test_no_shot_markers_returns_empty_for_ai_fallback(self):
        out = longform_script.plan_from_script("一只猫在窗台上晒太阳，镜头缓缓推近。", total=12)
        self.assertEqual(out["segments"], [])
        self.assertEqual(out["kind"], "none")

    def test_reference_shorthand_normalizes(self):
        self.assertEqual(longform_script.normalize_refs("@图片1 为甲 @视频2 @音频3"),
                         "<Picture 1> 为甲 <Video 2> <Audio 3>")
        self.assertEqual(longform_script.parse_ref_aliases("@图片1 为巨型甲壳凶兽首领\n@图片2 为黑方"),
                         {"1": "巨型甲壳凶兽首领", "2": "黑方"})

    def test_timecode_over_single_segment_limit_raises(self):
        script = "[00:00-00:20] 镜头1：一镜到底。\n[00:20-00:24] 镜头2：收尾。"
        with self.assertRaises(longform_script.ScriptError):
            longform_script.plan_from_script(script, total=24, max_len=12.5)
        with self.assertRaises(longform.LongformError):      # 与 create_job 单段上限同口径（target+0.5）
            longform.plan_job({"recipe_id": "h3-multiref", "script": script,
                               "total_seconds": 24, "target_seconds": 8})

    def test_from_ai_shots_scales_to_total_and_composes(self):
        shot_json = {"shots": [
            {"label": "镜头1 · 摔落", "start": 0, "end": 5, "prompt": "黑色机甲砸地翻滚。"},
            {"label": "镜头2 · 反击", "start": 5, "end": 10, "prompt": "她蹬地冲回，双刃交叉劈下。"},
        ]}
        out = longform_script.from_ai_shots(shot_json, global_text="【视觉风格】冷色。",
                                            total=20, max_len=12.5)
        self.assertEqual(out["mode"], "script-ai")
        self.assertEqual(out["duration"], 20.0)
        self.assertEqual([(s["start"], s["end"]) for s in out["segments"]],
                         [(0.0, 10.0), (10.0, 20.0)])
        self.assertEqual([s["shotLabel"] for s in out["segments"]], ["1", "2"])
        self.assertIn("【视觉风格】冷色。", out["segments"][0]["prompt"])
        self.assertIn("【本段镜头】镜头1：黑色机甲砸地翻滚。", out["segments"][0]["prompt"])
        self.assertTrue(any("缩放" in n for n in out["notes"]), out["notes"])


class LongformPlanScriptTests(unittest.TestCase):
    def test_plan_job_uses_script_timecodes(self):
        out = longform.plan_job({"recipe_id": "h3-multiref", "script": SCRIPT,
                                 "total_seconds": 8, "target_seconds": 8})
        self.assertEqual(out["mode"], "script-timed")
        self.assertEqual(out["duration"], 8.0)
        self.assertEqual(len(out["segments"]), 1)      # 短镜并成一段 8s
        self.assertTrue(all(s.get("segmentId") for s in out["segments"]))
        self.assertIn("【本段镜头】镜头1（0-3s）：背面视角", out["segments"][0]["prompt"])
        self.assertIn("\n镜头2（3-5s）：面部特写", out["segments"][0]["prompt"])

    def test_plan_job_short_shots_become_8_12s_segments(self):
        parts = []
        edges = [0, 3, 5, 8, 11, 14, 17, 20, 23, 26, 30]
        for i in range(10):
            parts.append(f"[00:{edges[i]:02d}-00:{edges[i + 1]:02d}] 镜头{i + 1}：第 {i + 1} 镜的动作。")
        out = longform.plan_job({"recipe_id": "h3-multiref", "script": "\n".join(parts),
                                 "total_seconds": 30, "target_seconds": 8})
        self.assertEqual(out["mode"], "script-timed")
        self.assertEqual([(s["start"], s["end"]) for s in out["segments"]],
                         [(0.0, 11.0), (11.0, 20.0), (20.0, 30.0)])   # 目标 8s → 允许并到 12s
        self.assertTrue(all(8.0 <= s["duration"] <= 12.0 for s in out["segments"]))

    def test_plan_job_no_shots_falls_back_and_marks_need_ai(self):
        out = longform.plan_job({"recipe_id": "h3-multiref",
                                 "script": "一段只有剧情没有镜头标记的文字。",
                                 "total_seconds": 24, "target_seconds": 8})
        self.assertTrue(out.get("need_ai"))
        self.assertEqual(len(out["segments"]), 3)     # 均分兜底
        self.assertEqual(out["segments"][0]["prompt"], "")

    def test_plan_job_without_script_unchanged(self):
        out = longform.plan_job({"recipe_id": "h3-multiref", "total_seconds": 24,
                                 "target_seconds": 8})
        self.assertEqual(len(out["segments"]), 3)
        self.assertFalse(out.get("need_ai"))

    def test_plan_job_manual_cuts_win_over_script(self):
        out = longform.plan_job({"recipe_id": "h3-multiref", "script": SCRIPT,
                                 "total_seconds": 8, "target_seconds": 8,
                                 "cut_points": [4]})
        self.assertEqual(out["mode"], "cuts")
        self.assertEqual([(s["start"], s["end"]) for s in out["segments"]], [(0.0, 4.0), (4.0, 8.0)])


class LongformPlanRouteAiTests(unittest.TestCase):
    """路由：need_ai 时调 AI / AI 不可用回退带 note / ai=0 不调。一个事件循环跑完（省端口）。"""

    def _payload(self, **kw):
        base = {"recipe_id": "h3-multiref", "script": "一段只有剧情没有镜头标记的文字：主角在雨中奔跑。",
                "total_seconds": 24, "target_seconds": 8, "refs": []}
        base.update(kw)
        return base

    def test_ai_route_matrix(self):
        import asyncio

        from app import routes_longform

        async def matrix():
            ai_out = {"duration": 24.0, "mode": "script-ai", "notes": ["AI 按剧本拆 3 镜"],
                      "segments": [{"index": i + 1, "shotLabel": str(i + 1), "start": i * 8.0,
                                    "end": (i + 1) * 8.0, "duration": 8.0, "status": "pending",
                                    "seed": -1, "prompt": "AI 段词 %d" % (i + 1), "images": None}
                                   for i in range(3)]}

            async def ok_plan(payload):
                return ai_out

            with mock.patch.object(longform_ai, "plan_storyboard", side_effect=ok_plan):
                out = await routes_longform.plan_cut(self._payload())
            self.assertEqual(out["mode"], "script-ai")
            self.assertEqual(len(out["segments"]), 3)
            self.assertTrue(all(s.get("segmentId") for s in out["segments"]))
            self.assertNotIn("need_ai", out)

            async def bad_plan(payload):
                raise longform_ai.AiPlanUnavailable("还没配置 AI 大模型")

            with mock.patch.object(longform_ai, "plan_storyboard", side_effect=bad_plan):
                out = await routes_longform.plan_cut(self._payload())
            self.assertEqual(len(out["segments"]), 3)
            self.assertTrue(any("AI 分镜没成" in n for n in out.get("notes") or []), out.get("notes"))

            called = []

            async def never_plan(payload):
                called.append(1)
                return {}

            with mock.patch.object(longform_ai, "plan_storyboard", side_effect=never_plan):
                out = await routes_longform.plan_cut(self._payload(ai=0))
            self.assertFalse(called)
            self.assertEqual(len(out["segments"]), 3)
            self.assertTrue(any("没识别到镜头表" in n for n in out.get("notes") or []), out.get("notes"))

        asyncio.run(matrix())



if __name__ == "__main__":
    unittest.main()
