# -*- coding: utf-8 -*-
"""创作台方言：神雕风陵渡口一镜，四套出稿，H3 必须过机检。"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import h3_lint, studio_dialect, studio_payload, studio_skills


# 视觉来自本项目已有的风陵渡口定妆口径，不是小说原文。
FERRY = {
    "shot": "近景",
    "camera": "固定镜头",
    "scene": "风陵渡口石案，左侧一盏矮灯",
    "blocking": "她在石案前，针尖朝画面前方",
    "action": "灰褐短毛斗篷的女子站在石案前，左手掌心平托两枚短金针，右手在胸前横捏第三枚，针尖朝前。",
    "dialogue": "三枚金针，只此三枚。",
    "duration_s": 8,
    "action_en": (
        "medium close-up, the camera holds still; <Subject 1> (S1) stands at the "
        "stone table in a grey-brown short-fur cloak, face from <Picture 1> turned "
        "forward. Two short gold needles from <Subject 2> lie flat in her open left "
        "palm. Her right thumb and forefinger pinch the third needle level at chest "
        "height, tip aimed forward. She says in a low quiet slow voice: "
        "<d>[Chinese] 三枚金针，只此三枚。</d> The lamp beam stays on the needles. "
        "The movement stops and the picture holds still for the last second."
    ),
    "h3_defs": (
        "<Subject 1> is a woman in a grey-brown short-fur cloak, whose face comes from <Picture 1>.\n"
        "<Subject 2> is three short gold needles, whose shape comes from <Picture 2>."
    ),
    "h3_summary": (
        "One locked reference shot at a stone table. The woman and the three "
        "short gold needles stay the same while she speaks one line."
    ),
    "h3_retention": (
        "<Subject 1> (appears in [Shot 1]): fully_preserved - cloak, face, and hands stay the same.\n"
        "<Subject 2> (appears in [Shot 1]): fully_preserved - three short gold needles stay the same."
    ),
}


class ShendiaoDialectTests(unittest.TestCase):
    def test_four_dialects_and_h3_lint(self):
        style = "暖色侧光，尘埃可见"
        anchors = ["女子定妆", "三枚短针"]
        h3 = studio_skills.adapt_prompt("h3", FERRY, style, anchors)
        seed = studio_skills.adapt_prompt("seedance", FERRY, style, anchors)
        jimeng = studio_skills.adapt_prompt("jimeng", FERRY, style, anchors)
        doubao = studio_skills.adapt_prompt("doubao", FERRY, style, anchors)
        report = h3_lint.lint_text(h3, duration=8, aspect="9:16", whole=True)
        self.assertTrue(report["ok"], report["fails"])
        self.assertEqual(studio_dialect.submit_block("h3", h3, 8), "")
        for part in ("【主体】", "【动作】", "【一致性】"):
            self.assertIn(part, seed)
        self.assertIn("不变脸", seed)
        self.assertIn("风陵渡口石案", jimeng)
        self.assertIn("不超过 15 秒", jimeng)
        self.assertIn("参考图顺序", doubao)
        self.assertNotIn("builtin/h3", studio_dialect.video_builtin_id("seedance"))
        self.assertNotIn("builtin/h3", studio_dialect.video_builtin_id("jimeng"))
        self.assertNotIn("builtin/h3", studio_dialect.video_builtin_id("doubao"))

    def test_image_template_ignores_video_lock(self):
        self.assertEqual(
            studio_dialect.image_template({"model": "h3"}),
            "builtin/qwen21-turbo-t2i")
        self.assertEqual(
            studio_dialect.image_template({"model": "seedance", "image_model": "krea2"}),
            "builtin/krea2-character")

    def test_shot_payload_does_not_send_seedance_to_h3(self):
        project = {"locks": {"model": "seedance", "aspect": "9:16",
                             "quality": "720p", "shot_duration_s": 8},
                   "stages": {"asset": {"items": []}}}
        payload = studio_payload.shot_payload(project, dict(FERRY))
        self.assertNotEqual(payload.get("model_id"), "builtin/h3-full-single")
        self.assertEqual(payload.get("dialect"), "seedance")
        self.assertIn("【主体】", payload["prompt"])


if __name__ == "__main__":
    unittest.main()
