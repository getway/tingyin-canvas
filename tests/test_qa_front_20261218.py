# -*- coding: utf-8 -*-
"""2026-12-18 QA 走查前端/画布修复的回归锁（静态断言 + 一条后端行为）。

真浏览器复现/验证另走 Playwright（新画布刷新坐标不变、向导保留账号、
更多菜单 Tab 序、连线/Esc、空闲轮询计数）；这里锁落点不被后续改动悄悄撤掉。
"""
import pathlib
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


class QaFrontStaticTests(unittest.TestCase):
    def test_new_canvas_born_tidy_and_setup_keeps_user(self):
        store = read("app/canvas_store.py")
        self.assertIn('"settings": {"h3Tidy": True}', store)
        setup = read("static/setup.html")
        self.assertIn("S.user = user;", setup)
        self.assertIn("esc(S.user)", setup)
        self.assertNotIn('id="suUser" type="text" value="admin"', setup)

    def test_invisible_focus(self):
        ux = read("static/css/canvas-node-ux.css")
        self.assertIn("#h3app .h3-menu{visibility:hidden", ux)
        self.assertIn("#h3app .h3-menu.open{visibility:visible", ux)
        self.assertIn(".card-actions .btn:focus-visible", read("static/css/canvas-list.css"))
        self.assertIn(".ct-export:focus-visible", read("static/css/canvas-project-transfer.css"))

    def test_home_failure_not_fake_empty_and_version_source(self):
        home = read("static/js/home.js")
        self.assertIn("state.canvasesFailed", home)
        self.assertIn("画布没读出来", home)
        self.assertIn("recentRetry", home)
        for rel in ("static/home.html", "static/canvas-list.html", "static/settings.html",
                    "static/param-panel.html", "static/plugins.html",
                    "static/workflow-exchange.html", "static/js/settings-modal.js",
                    "static/js/param-panel.js", "static/js/plugin-manager.js",
                    "static/js/workflow-exchange.js"):
            src = read(rel)
            self.assertNotIn("v0.1.0", src, rel)
            self.assertNotIn("v0.2.0", src, rel)
            self.assertNotIn("'0.1.0'", src, rel)

    def test_asset_empty_and_count_failure(self):
        am = read("static/js/asset-manager.js")
        self.assertIn("没有找到和", am)
        self.assertIn("clearAllFilters", am)
        self.assertIn("function countFailed", am)
        self.assertIn("countFailed('#mediaCount'", am)
        self.assertIn("countFailed('#marketCount'", am)

    def test_agent_truncated_stream(self):
        ga = read("static/js/global-agent.js")
        self.assertIn("msg.truncated = true", ga)
        self.assertIn("回复中断了", ga)
        self.assertIn("if (msg.truncated)", ga)

    def test_wire_drop_incompatible_no_menu(self):
        ab = read("static/js/canvas-asset-bridge.js")
        self.assertIn("未连接', true)", ab)
        # 不兼容分支在 openPlusMenu 之前且不落入开菜单分支
        bad = ab.index("松手在不兼容目标上")
        menu = ab.index("openPlusMenu(x, y, side, hostId, 'single')", bad)
        self.assertLess(bad, menu)

    def test_esc_layers_and_rename_and_settings_draft(self):
        ms = read("static/js/canvas-multi-select.js")
        self.assertIn(".h3-ctx:not([hidden])", ms)
        # 多选菜单是 groups 自建元素，Esc 关闭在它自己手里（捕获阶段）
        self.assertIn("closeMultiMenu();", read("static/js/canvas-groups.js"))
        cl = read("static/js/canvas-list.js")
        self.assertIn("名称不能为空，已保留原名", cl)
        self.assertIn("已重命名为", cl)
        self.assertIn("文件夹名称不能为空", cl)
        sm = read("static/js/settings-modal.js")
        self.assertIn("escArmedAt", sm)
        self.assertIn("再按一次 Esc 关闭", sm)

    def test_idle_polling_slowed(self):
        hub = read("static/js/canvas-topbar-hub.js")
        self.assertIn("IDLE_MS = 15000", hub)
        self.assertIn("CHANNEL_MS = 120000", hub)
        self.assertIn("generating()", hub)
        self.assertIn("badgeTick % 2", read("static/js/canvas-activity.js"))
        self.assertIn("FRESH_MS = 45000", read("static/js/canvas-exec-source.js"))
        self.assertIn("job ? POLL_MS : POLL_MS * 2", read("static/js/canvas-xgy-status.js"))
        bell = read("static/js/message-bell.js")
        self.assertIn("60000", bell)
        self.assertIn("document.hidden", bell)

    def test_p3_small_items(self):
        self.assertIn("close();\n      } else if (e.key === 'Escape'",
                      read("static/js/canvas-keys.js"))
        self.assertIn("sig.model = String(next.key)",
                      read("static/js/canvas-asset-bridge.js"))
        shard = read("static/js/h3-canvas/08-context-undo.js")
        self.assertIn("window.__msel.set(added.map", shard)
        self.assertIn("十一处基线偏移", read("AGENTS.md"))
        cl = read("static/js/canvas-list.js")
        self.assertIn("把画布「${name}」移入回收站", cl)
        self.assertIn("label: '撤销'", cl)
        self.assertIn("/restore`", cl)
        self.assertIn("opts.action", read("static/js/lib/dom.js"))
        am = read("static/js/asset-manager.js")
        self.assertIn("把素材「${asset.name", am)

    def test_changed_js_parses(self):
        if not shutil.which("node"):
            self.skipTest("需要 Node")
        for rel in ("static/js/home.js", "static/js/asset-manager.js",
                    "static/js/global-agent.js", "static/js/canvas-asset-bridge.js",
                    "static/js/canvas-multi-select.js", "static/js/canvas-list.js",
                    "static/js/settings-modal.js", "static/js/canvas-topbar-hub.js",
                    "static/js/canvas-activity.js", "static/js/canvas-exec-source.js",
                    "static/js/canvas-xgy-status.js", "static/js/message-bell.js",
                    "static/js/canvas-keys.js", "static/js/lib/dom.js",
                    "static/js/h3-canvas.js"):
            subprocess.run(["node", "--check", str(ROOT / rel)],
                           check=True, timeout=20)


if __name__ == "__main__":
    unittest.main()
