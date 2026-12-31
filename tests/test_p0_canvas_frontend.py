# -*- coding: utf-8 -*-
"""P0 前端三项的静态断言（2026-12-18 审查 P0-2 / P0-3 / P0-6）。

真浏览器行为由 Playwright 冒烟覆盖；这里锁住实现口径，防止回退：
- P0-2 确认框：Enter 不覆盖焦点按钮，danger 默认聚焦取消。
- P0-3 图片静默丢图：冲突判定/自动适配/modelPinned/生成前拦截四件套在位，
  krea2 两条 modes 与模板真实能力（文生图、无参考落点）一致。
- P0-6 多选连线：浮条「连到…」+ 选目标模式 + 逐条校验汇总 + 多选右键菜单。
运行：python tests/test_p0_canvas_frontend.py
"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def read(rel: str) -> str:
    return (ROOT / rel).read_text("utf-8")


class ConfirmEnterTests(unittest.TestCase):
    def test_enter_respects_focused_button(self):
        js = read("static/js/canvas-dialog.js")
        # 焦点在按钮上时全局 Enter 必须让路给按钮原生激活
        self.assertIn("closest('[data-cdlg-act],[data-cdlg-i]')", js)
        self.assertIn("if (btn) return;", js)

    def test_danger_focuses_cancel(self):
        js = read("static/js/canvas-dialog.js")
        self.assertIn("opts.danger ? '[data-cdlg-act=\"cancel\"]'", js)


class ImageRefAdaptTests(unittest.TestCase):
    def test_bridge_conflict_and_adapt(self):
        js = read("static/js/canvas-asset-bridge.js")
        for name in ("imageRefConflict", "adaptImageNode", "pickEditModelFor",
                     "modelEatsRefs", "watchImageRefs", "modelPinned"):
            self.assertIn(name, js, name)
        # 自动切换必须明说切了什么，不许静默换模型
        self.assertIn("模型已自动从", js)
        # 挑选走目录 bridgeDefaults，不写死模型 id
        self.assertIn("bridgeDefaults(count).edit", js)

    def test_dock_pin_conflict_bar_and_submit_gate(self):
        js = read("static/js/canvas-node-dock.js")
        # 参数条选模型 = 显式锁定
        self.assertIn("n.modelPinned = true;", js)
        # 常驻冲突条 + 一键切换
        self.assertIn("nd-refconflict", js)
        self.assertIn('data-nd="refadapt"', js)
        # 生成前拦截：dock runHost + 完整面板 #runBtn + Ctrl+Enter
        self.assertIn("confirmRefConflict", js)
        self.assertIn("参考图将被忽略", js)
        self.assertIn("refGuardBypass", js)

    def test_krea2_modes_match_template_reality(self):
        """krea2 模板是 EmptyLatent 文生图、LoadImage 无消费者、request 无
        refs 落点：modes 只能声明 t2i/text。声明 edit 会让自动适配把参考图
        切到一个照样静默丢图的模型上。ref_slots=5 是另一处虚报，修它要连
        模板接线一起做，不在本断言范围。"""
        doc = json.loads(read("workflows/_spec/builtin_apps.json"))
        rows = {a["id"]: a for a in doc["apps"]}
        for app_id in ("builtin/krea2-character", "builtin/krea2-scene"):
            self.assertEqual(["t2i", "text"], rows[app_id].get("modes"), app_id)


class MultiLinkTests(unittest.TestCase):
    def test_bar_link_mode_and_validation(self):
        js = read("static/js/canvas-groups.js")
        self.assertIn('data-a="link"', js)
        self.assertIn("连到…", js)
        self.assertIn("startLinkMode", js)
        self.assertIn("linkSelectedTo", js)
        # 逐条校验复用资产桥 linkReason（自连/重复/成环）+ 目标上限
        self.assertIn("ab.linkReason", js)
        self.assertIn("targetRefCap", js)
        # 汇总 toast：成功 N、跳过 M 及原因
        self.assertIn("跳过 ", js)
        # Esc 取消 + window capture 抢在 msel 清选之前
        self.assertIn("window.addEventListener('mousedown', onLinkDown, true)", js)
        self.assertIn("onLinkKey", js)

    def test_multi_context_menu(self):
        js = read("static/js/canvas-groups.js")
        self.assertIn("openMultiMenu", js)
        self.assertIn("window.addEventListener('contextmenu', onContextMenu, true)", js)
        for act in ('data-mm="link"', 'data-mm="group"',
                    'data-mm="delete"', 'data-mm="clear"'):
            self.assertIn(act, js, act)


if __name__ == "__main__":
    unittest.main(verbosity=2)
