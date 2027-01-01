# -*- coding: utf-8 -*-
"""回归测试：音频生成支持音色设计入口/快捷切换 + 小地图收起隐藏按钮清晰可见。"""
from __future__ import annotations

import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class VoiceDesignOptionTests(unittest.TestCase):
    def test_h3_html_has_voice_design_entries(self):
        html = (ROOT / "static" / "h3.html").read_text(encoding="utf-8")
        self.assertIn('data-act="add-voice"', html)
        self.assertGreaterEqual(
            html.count('data-act-voice="design"'), 2,
            "空画布快捷栏与 + 菜单都应提供音色设计入口",
        )

    def test_ext_nodes_injects_voice_design_into_create_menu(self):
        js = (ROOT / "static" / "js" / "canvas-ext-nodes.js").read_text(encoding="utf-8")
        self.assertIn("ensureVoiceDesignMenuItem(menu)", js)
        self.assertIn("data-new-voice", js)
        self.assertIn("createVoiceDesignNode", js)
        # 不能用 data-new="audio-design"，否则会落入基线 createMenu 的 else 上传分支
        self.assertNotIn('data-new="audio-design"', js)

    def test_dock_provides_clone_and_design_quick_switch(self):
        js = (ROOT / "static" / "js" / "canvas-node-dock.js").read_text(encoding="utf-8")
        css = (ROOT / "static" / "css" / "canvas-node-dock.css").read_text(encoding="utf-8")
        self.assertIn("voiceModePill(n)", js)
        self.assertIn("switchVoiceMode", js)
        self.assertIn('data-vmode="clone"', js)
        self.assertIn('data-vmode="design"', js)
        self.assertIn(".nd-voice-seg", css)
        self.assertIn(".nd-vseg-btn.is-on", css)


class MinimapToggleVisibilityTests(unittest.TestCase):
    def test_minimap_toggle_has_visible_label_and_expanded_state(self):
        js = (ROOT / "static" / "js" / "canvas-minimap.js").read_text(encoding="utf-8")
        css = (ROOT / "static" / "css" / "canvas-minimap.css").read_text(encoding="utf-8")
        self.assertIn("h3-mm-toggle-lbl", js)
        self.assertIn("syncToggleUi()", js)
        self.assertIn("aria-expanded", js)
        self.assertIn("'小地图' : '收起'", js)
        # 展开态收起按钮必须有显式边框与填充底色，不再是透明无框小箭头
        m = re.search(r"\.h3-mm-toggle\s*\{([^}]+)\}", css)
        self.assertIsNotNone(m)
        block = m.group(1)
        self.assertNotIn("background: transparent", block)
        self.assertIn("border: 1px solid", block)

    def test_minimap_keeps_fab_clearance_and_z_order(self):
        css = (ROOT / "static" / "css" / "canvas-minimap.css").read_text(encoding="utf-8")
        m = re.search(r"\.h3-mm\s*\{([^}]+)\}", css)
        self.assertIsNotNone(m)
        block = m.group(1)
        self.assertRegex(block, r"right:\s*84px")
        self.assertNotRegex(block, r"\bleft\s*:")
        self.assertRegex(block, r"z-index:\s*68")


if __name__ == "__main__":
    unittest.main()
