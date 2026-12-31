# -*- coding: utf-8 -*-
"""长视频 AI 重新分镜：保真硬门（对白逐字/动作表情覆盖）、分段时长、
参考素材按段分配、未配 AI 拦截、保真拒绝自动重写。"""
from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import longform_restory as rs  # noqa: E402

ORIGINAL = ("雨夜便利店门口，林晚撑伞冲出去，抓住沈舟的袖子，眼眶泛红，"
            "林晚「你为什么不接电话？」沈舟转身，皱眉，沈舟「我一直在等你。」"
            "林晚愣住，慢慢松开手，苦笑。")


def seg(prompt, duration=5, dialogue="", seam="tail-frame", **kw):
    row = {"label": "镜头", "duration": duration, "prompt": prompt,
           "dialogue": dialogue, "seam": seam}
    row.update(kw)
    return row


GOOD = {"segments": [
    seg("林晚撑伞冲出去，抓住沈舟的袖子，眼眶泛红，林晚「你为什么不接电话？」",
        dialogue="林晚「你为什么不接电话？」", seam="hard-cut"),
    seg("承接上一段抓袖姿态，沈舟转身，皱眉，沈舟「我一直在等你。」",
        dialogue="沈舟「我一直在等你。」"),
    seg("承接对视，林晚愣住，慢慢松开手，苦笑。"),
]}


class FidelityTest(unittest.TestCase):
    def test_instruction_prompt_is_not_dialogue(self):
        # 配方默认提示词是说明句不是剧情：不能被解析成「对白」逼 AI 写旁白
        # （2026-12-23 现场：保真校验显示对白 2/2，生成前清单报第 1 段台词 15s 超 5s）
        prompt = ("按参考图生成连贯视频：第1张定主体人物/角色，第2张定场景与背景，"
                  "第3张定服装或画风（其余参考图顺延对应 <Picture N>）；"
                  "画面稳定，动作自然，镜头衔接连贯，音画同步。")
        self.assertEqual(rs.core_dialogue(prompt), [])

    def test_colon_dialogue_still_counts(self):
        self.assertEqual([d["line"] for d in rs.core_dialogue("林晚：你为什么不接电话？")],
                         ["你为什么不接电话？"])

    def test_dialogue_longer_than_segment_rejected(self):
        long_line = "你" * 30            # 约 7.5s，塞进 5s 段
        segs = [{"duration": 5, "dialogue": "林晚「" + long_line + "」"}]
        err = rs.dialogue_fit_error(segs)
        self.assertIn("第 1 段台词约需", err)
        self.assertEqual(rs.dialogue_fit_error([{"duration": 8, "dialogue": "林晚「" + long_line + "」"}]), "")

    def test_dialogue_and_keywords_extracted(self):
        lines = [d["line"] for d in rs.core_dialogue(ORIGINAL)]
        self.assertEqual(lines, ["你为什么不接电话？", "我一直在等你。"])
        kws = rs.core_keywords(ORIGINAL)
        for w in ("冲出去", "抓住", "眼眶泛红", "转身", "皱眉", "愣住", "苦笑"):
            self.assertIn(w, kws)

    def test_good_segments_pass(self):
        segs = rs.normalize_segments(GOOD, total=15, max_segment=15, refs=[])
        fid = rs.check_fidelity(ORIGINAL, segs)
        self.assertTrue(fid["ok"], fid)
        self.assertEqual((fid["dialogue_kept"], fid["dialogue_total"]), (2, 2))

    def test_dialogue_one_char_changed_rejected(self):
        bad = json.loads(json.dumps(GOOD))
        bad["segments"][0]["prompt"] = bad["segments"][0]["prompt"].replace(
            "你为什么不接电话？", "你为何不接电话？")
        bad["segments"][0]["dialogue"] = "林晚「你为何不接电话？」"
        segs = rs.normalize_segments(bad, total=15, max_segment=15, refs=[])
        fid = rs.check_fidelity(ORIGINAL, segs)
        self.assertFalse(fid["ok"])
        self.assertEqual(fid["missing_dialogue"][0]["line"], "你为什么不接电话？")

    def test_action_keyword_lost_rejected(self):
        bad = json.loads(json.dumps(GOOD))
        bad["segments"][2]["prompt"] = "林晚看着他，慢慢松开手，苦笑。"
        segs = rs.normalize_segments(bad, total=15, max_segment=15, refs=[])
        fid = rs.check_fidelity(ORIGINAL, segs)
        self.assertFalse(fid["ok"])
        self.assertIn("愣住", fid["missing_keywords"])


class NormalizeTest(unittest.TestCase):
    def test_segment_over_15s_rejected(self):
        with self.assertRaises(rs.RestoryUnavailable):
            rs.normalize_segments({"segments": [seg("冲出去", duration=20)]},
                                  total=20, max_segment=15, refs=[])

    def test_total_aligned_and_anchor_seam(self):
        segs = rs.normalize_segments(GOOD, total=30, max_segment=15, refs=[])
        self.assertAlmostEqual(sum(s["duration"] for s in segs), 30, places=1)
        self.assertEqual([s["start"] for s in segs], [0, 10, 20])
        self.assertFalse(segs[0]["anchor"])
        self.assertTrue(segs[1]["anchor"] and segs[2]["anchor"])
        self.assertEqual(segs[1]["seam"], "tail-frame")

    def test_refs_assigned_per_segment(self):
        refs = [
            {"kind": "picture", "url": "/a/char.png", "name": "林晚角色定妆"},
            {"kind": "picture", "url": "/a/scene.png", "name": "便利店场景"},
            {"kind": "video", "url": "/a/ref.mp4", "name": "参考视频"},
            {"kind": "audio", "url": "/a/voice.wav", "name": "音色"},
        ]
        data = json.loads(json.dumps(GOOD))
        data["segments"][0]["ref_pictures"] = [2]     # AI 只指定场景图
        segs = rs.normalize_segments(data, total=15, max_segment=15, refs=refs)
        self.assertIn("/a/char.png", segs[0]["images"])   # 人物图全段必挂
        self.assertIn("/a/scene.png", segs[0]["images"])
        self.assertEqual(segs[0]["ref_videos"], ["/a/ref.mp4"])
        self.assertEqual(segs[0]["ref_audios"], ["/a/voice.wav"])  # 对白段绑音频
        self.assertEqual(segs[2]["ref_audios"], [])               # 无对白段不绑


class DeriveTotalTest(unittest.TestCase):
    """total_seconds ≤0 兜底推导：标记 > 对白估时 > 默认 15s，clamp 5-120。"""

    def test_prompt_marker_variants(self):
        cases = [
            ("总时长30秒，雨夜便利店。", 30),
            ("做一条三十秒的视频，雨夜便利店。", 30),
            ("全片 1 分钟，雨夜便利店。", 60),
            ("时长：45s，雨夜便利店。", 45),
            ("镜头1 0-5秒进门，镜头2 5-12秒对视。", 12),
            ("00:00-00:08 进门，00:08-00:20 对视。", 20),
        ]
        for prompt, want in cases:
            out = rs.derive_total_seconds(prompt)
            self.assertEqual(out["source"], "prompt_marker", prompt)
            self.assertEqual(out["seconds"], want, prompt)

    def test_marker_clamped(self):
        self.assertEqual(rs.derive_total_seconds("总时长300秒")["seconds"], 120)
        self.assertEqual(rs.derive_total_seconds("总时长2秒")["seconds"], 5)

    def test_segment_length_is_not_total_marker(self):
        # 「每段5秒」是段长不是总长，无对白时落默认
        out = rs.derive_total_seconds("每段5秒，雨夜便利店门口对视。")
        self.assertEqual((out["source"], out["seconds"]), ("default", 15))

    def test_dialogue_estimate_with_action_margin(self):
        # 40 字对白：40/4=10s + 30% 动作余量 3s = 13s
        prompt = "林晚「" + "你" * 40 + "」"
        out = rs.derive_total_seconds(prompt)
        self.assertEqual(out["source"], "dialogue")
        self.assertEqual(out["seconds"], 13)
        self.assertIn("40 字", out["detail"])

    def test_default_when_no_marker_no_dialogue(self):
        out = rs.derive_total_seconds("雨夜便利店门口，两人对视，慢慢靠近。")
        self.assertEqual((out["source"], out["seconds"]), ("default", 15))


class RestoryFlowTest(unittest.TestCase):
    def _run(self, replies, payload=None):
        calls = {"n": 0}

        async def fake_prepare(_payload):
            from app import prompt_materials
            return ({"id": "glm"}, "GLM-5.3-flash", prompt_materials.Facts(), [], "")

        async def fake_stream(agent, message, model, system, images):
            out = replies[min(calls["n"], len(replies) - 1)]
            calls["n"] += 1
            return out

        body = {"prompt": ORIGINAL, "total_seconds": 15, "refs": []}
        body.update(payload or {})
        with mock.patch.object(rs.longform_ai, "_prepare", fake_prepare), \
                mock.patch("app.routes_prompt_ai._stream_text", fake_stream):
            return asyncio.run(rs.restoryboard(body)), calls["n"]

    def test_fidelity_reject_then_rewrite_passes(self):
        bad = json.loads(json.dumps(GOOD))
        bad["segments"][1]["dialogue"] = "沈舟「我等你很久了。」"
        bad["segments"][1]["prompt"] = "沈舟转身，皱眉，沈舟「我等你很久了。」"
        out, calls = self._run([json.dumps(bad, ensure_ascii=False),
                                json.dumps(GOOD, ensure_ascii=False)])
        self.assertEqual(calls, 2)
        self.assertTrue(out["fidelity"]["ok"])
        self.assertEqual(len(out["segments"]), 3)

    def test_fidelity_never_passes_raises_with_diff(self):
        bad = json.loads(json.dumps(GOOD))
        bad["segments"][0]["prompt"] = "林晚走过去问话。"
        bad["segments"][0]["dialogue"] = ""
        with self.assertRaises(rs.RestoryUnavailable) as ctx:
            self._run([json.dumps(bad, ensure_ascii=False)])
        self.assertIn("保真校验拒绝", str(ctx.exception))
        self.assertIn("你为什么不接电话？", str(ctx.exception))

    def test_no_ai_configured_blocked(self):
        async def fake_prepare(_payload):
            raise rs.longform_ai.AiPlanUnavailable("还没有配置 AI 助手")

        with mock.patch.object(rs.longform_ai, "_prepare", fake_prepare):
            with self.assertRaises(rs.RestoryUnavailable) as ctx:
                asyncio.run(rs.restoryboard({"prompt": ORIGINAL, "total_seconds": 15}))
        self.assertIn("还没有配置 AI", str(ctx.exception))

    def test_empty_prompt_blocked(self):
        with self.assertRaises(rs.RestoryUnavailable):
            asyncio.run(rs.restoryboard({"prompt": "  "}))

    def test_zero_total_derived_from_marker_not_400(self):
        out, _ = self._run(
            [json.dumps(GOOD, ensure_ascii=False)],
            payload={"prompt": "总时长15秒。" + ORIGINAL, "total_seconds": 0})
        self.assertEqual(out["total_seconds"], 15)
        self.assertEqual(out["total_seconds_source"], "prompt_marker")
        self.assertTrue(any("时长标记" in n for n in out["notes"]))

    def test_missing_total_derived_from_dialogue(self):
        out, _ = self._run(
            [json.dumps(GOOD, ensure_ascii=False)],
            payload={"total_seconds": -3})
        # 对白 14 字：14/4=3.5s + 动作余量 2s = 5.5s
        self.assertEqual(out["total_seconds_source"], "dialogue")
        self.assertEqual(out["total_seconds"], 5.5)
        self.assertAlmostEqual(out["duration"], 5.5, places=1)

    def test_payload_total_source_reported(self):
        out, _ = self._run([json.dumps(GOOD, ensure_ascii=False)])
        self.assertEqual(out["total_seconds_source"], "payload")
        self.assertEqual(out["total_seconds"], 15)

    def test_system_prompt_prefers_fewer_segments_and_distinguishes_mode(self):
        sys_multi = rs._system(30, 15, [], [], audio_mode="condition", target_segments=2)
        sys_drive = rs._system(30, 15, [], [], audio_mode="drive", target_segments=2)
        self.assertIn("分段越少越好", sys_multi)
        self.assertIn("【多参生视频】", sys_multi)
        self.assertIn("不超过 2 段", sys_multi)
        self.assertIn("【数字人对口型】", sys_drive)
        self.assertIn("分段越少越好", sys_drive)

    def test_recipes_have_distinct_guides_and_prompt_templates(self):
        from pathlib import Path
        root = Path(__file__).resolve().parent.parent
        doc = json.loads((root / "workflows/_spec/longform_recipes.json").read_text(encoding="utf-8"))
        by_id = {r["id"]: r for r in doc.get("recipes") or []}
        multi, song = by_id["h3-multiref"], by_id["h3-song"]
        self.assertTrue(len(multi.get("guide_points") or []) >= 3)
        self.assertTrue(len(song.get("guide_points") or []) >= 3)
        m_tpls = {t["prompt"] for t in multi.get("prompt_templates") or []}
        s_tpls = {t["prompt"] for t in song.get("prompt_templates") or []}
        self.assertTrue(len(m_tpls) >= 2 and len(s_tpls) >= 2)
        self.assertTrue(m_tpls.isdisjoint(s_tpls), "多参生视频与数字人对口型必须有不同的提示词模板")


class AiModelSelectionTests(unittest.TestCase):
    def test_ai_status_returns_model_list(self):
        from app import longform_prompt as lp
        fake_models = [
            {"provider": "ag_ds", "model": "deepseek-flash",
             "label": "DeepSeek · deepseek-flash", "prompt_only": False},
            {"provider": "ag_oai", "model": "gpt-4o",
             "label": "OpenAI · gpt-4o", "prompt_only": False},
        ]
        with mock.patch("app.routes_prompt_ai.list_prompt_models",
                        return_value={"models": fake_models}), \
                mock.patch("app.agent_store.get_agent",
                           return_value={"id": "ag_ds", "name": "DeepSeek"}):
            st = lp.ai_status()
        self.assertTrue(st["configured"])
        self.assertEqual(st["provider"], "ag_ds")
        self.assertEqual(st["model"], "deepseek-flash")
        self.assertEqual(len(st["models"]), 2)
        self.assertEqual(st["models"][1]["model"], "gpt-4o")

    def test_assist_prompt_respects_explicit_provider_and_model(self):
        from app import longform_prompt as lp
        seen = {}

        def fake_pick(provider="", model=""):
            seen["provider"] = provider
            seen["model"] = model
            return {"id": provider or "ag_oai", "name": "OpenAI"}, (model or "gpt-4o")

        async def fake_collect(agent, ask, model):
            seen["called_model"] = model
            return json.dumps({"prompt": "完整剧情", "segment_prompts": ["段1", "段2"]},
                              ensure_ascii=False)

        with mock.patch.object(lp, "_pick", side_effect=fake_pick), \
                mock.patch.object(lp, "_collect", side_effect=fake_collect):
            out = lp.assist_prompt("测试剧本", segments=2,
                                   provider="ag_oai", model="gpt-4o")
        self.assertEqual(seen["provider"], "ag_oai")
        self.assertEqual(seen["model"], "gpt-4o")
        self.assertEqual(seen["called_model"], "gpt-4o")
        self.assertEqual(out["provider"], "ag_oai")
        self.assertEqual(out["model"], "gpt-4o")


if __name__ == "__main__":
    unittest.main()
