# -*- coding: utf-8 -*-
"""音色技能（voice-design）与 audio 载体的判定用例。

钉住三件事：
- `data/prompt-skills/voice-design.md` 能被 parse_skill_md 解析成 audio 载体的
  技能条目（targets 含 audio、auto 匹配），且是内置清单的一员——技能文件是
  数据不是代码，删文件等于下线技能，这里守住它的存在与口径。
- `/api/prompt-tasks` 的 target 接受 audio，系统提示词走音色分支：
  expand 补七维、adapt 按序补齐、polish 收敛听感；不写 H3 六段式字段名。
- voice 节点在前端被识别为 audio 载体（nodeKind/targetOf 的 JS 判据），
  静态断言脚本级存在，防回退成 image/video 口径。

运行：python tests/test_voice_skill.py
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for extra in (ROOT, ROOT / "tests"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

from app import prompt_skills, routes_prompt_ai  # noqa: E402


class VoiceSkillParse(unittest.TestCase):
    """技能文件解析与内置清单。"""

    def setUp(self) -> None:
        self.md = (ROOT / "data" / "prompt-skills" / "voice-design.md").read_text(
            encoding="utf-8")
        self.row = prompt_skills.parse_skill_md(self.md, "voice-design")

    def test_file_exists_with_frontmatter(self) -> None:
        self.assertTrue(self.md.startswith("---"), "voice-design.md 要有 frontmatter")
        self.assertIn("targets: [audio]", self.md)

    def test_targets_audio_and_auto(self) -> None:
        self.assertIn("audio", self.row.get("targets") or [])
        self.assertIs(self.row.get("auto"), True)
        self.assertTrue(self.row.get("prompt"), "正文不能为空")

    def test_body_has_seven_dimensions_and_clone_branch(self) -> None:
        body = self.row["prompt"]
        for dim in ("性别 + 年龄段", "音高", "音色质感", "语速", "情绪基调"):
            self.assertIn(dim, body, f"七维框架缺「{dim}」")
        self.assertIn("音色克隆", body, "要区分设计/克隆两种模式")
        self.assertIn("3–30 秒", body, "克隆参考音频要给时长口径")

    def test_builtin_listing_contains_audio_target(self) -> None:
        rows = prompt_skills.builtin_skills()
        hit = next((r for r in rows if r["id"] == "voice-design"), None)
        self.assertIsNotNone(hit, "builtin_skills() 要能读到 voice-design")
        self.assertIn("audio", hit.get("targets") or [])

    def test_auto_select_matches_audio(self) -> None:
        """auto 匹配：技能在用户库里时，target=audio 未点名也能选中它。"""
        got = prompt_skills.select("", "audio", "expand")
        if got is not None:
            # 已安装（本机跑过「装入内置」）：必须正是 voice-design
            self.assertEqual(got.get("id"), "voice-design")
        else:
            # 未安装：返回 None 是既有语义（auto 只扫用户库）
            skills = {r["id"]: r for r in prompt_skills.all_skills()}
            self.assertIn("voice-design", skills, "未安装也要出现在 all_skills 供点名")

    def test_on_demand_selectable_when_installed_false(self) -> None:
        skills = {r["id"]: r for r in prompt_skills.all_skills()}
        hit = skills.get("voice-design")
        self.assertIsNotNone(hit, "all_skills() 要含 voice-design（含未安装）")
        if hit.get("installed") is False:
            self.assertIn("audio", hit.get("targets") or [])
            self.assertIn("expand", hit.get("tasks") or [])


class AudioTargetSystem(unittest.TestCase):
    """/api/prompt-tasks 的 audio 系统提示词分支。"""

    def test_expand_audio_has_seven_dims(self) -> None:
        s = routes_prompt_ai._system("expand", "audio", "auto", "zh")
        self.assertIn("七维", s)
        self.assertIn("性别+年龄段", s)
        self.assertIn("30–80 字", s)
        self.assertNotIn("subject_definitions", s, "音色口径不能带 H3 字段名")

    def test_adapt_audio_structured(self) -> None:
        s = routes_prompt_ai._system("adapt", "audio", "auto", "zh")
        self.assertIn("结构化音色描述", s)
        self.assertIn("逐项补齐", s)

    def test_polish_audio_converge(self) -> None:
        s = routes_prompt_ai._system("polish", "audio", "auto", "zh")
        self.assertIn("润色音色描述", s)

    def test_model_line_audio(self) -> None:
        s = routes_prompt_ai._system(
            "expand", "audio", "auto", "zh", None, None, None,
            {"id": "builtin/audio-voicedesign-qwen3", "label": "音色设计 · Qwen3-TTS"})
        self.assertIn("音色生成模型", s)

    def test_keeps_fact_for_audio(self) -> None:
        s = routes_prompt_ai._system("expand", "audio", "auto", "zh")
        self.assertIn("音色听感事实", s, "audio 的 keeps 要保护听感事实，不是画面事实")


class AudioTargetFrontend(unittest.TestCase):
    """前端 voice 节点 → audio 载体的判据（静态断言，防回退）。"""

    def test_node_kind_voice_audio(self) -> None:
        js = (ROOT / "static" / "js" / "canvas-prompt-ai.js").read_text(encoding="utf-8")
        self.assertRegex(js, r"type === 'voice'\)\s*return 'audio'",
                         "nodeKind 要把 voice 节点判成 audio")
        self.assertIn("gm.kind === 'audio'", js, "targetOf 要认目录 kind=audio")

    def test_targets_allow_audio_in_backend(self) -> None:
        self.assertIn("audio", prompt_skills.TARGETS)

    def test_endpoint_accepts_audio(self) -> None:
        src = (ROOT / "app" / "routes_prompt_ai.py").read_text(encoding="utf-8")
        self.assertIn('("h3", "video", "image", "audio")', src,
                      "prompt-tasks 的 target 白名单要含 audio")


if __name__ == "__main__":
    unittest.main(verbosity=2)
