# -*- coding: utf-8 -*-
"""移动端全局层静态断言（static/css/mobile.css + lib/dom.js 注入）。

为什么只做静态断言：移动形态全是 CSS 覆盖与一处 DOM 注入，没有后端
行为可测；真正的版式验收靠 Playwright 设备模拟逐页截图（390×844 /
375×667 / 768×1024 查横向溢出）。这里守的是「别被后续改动悄悄删掉」
的那批口径：viewport 全覆盖、安全区、16px 输入字号、点击目标、
减少动态、底部导航、设置弹窗全屏化、dom.js 注入与键盘避让。

分镜台 h3.html 不在本层范围（画布层自己的移动补丁负责），
viewport 断言只覆盖其余 21 页，dom.js 对 /h3 跳过 mobile.css 注入。
"""
from __future__ import annotations

import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
VIEWPORT = ('<meta name="viewport" content="width=device-width, '
            'initial-scale=1, viewport-fit=cover">')
# 静态引入 mobile.css 的三页（与 ux-global.css 同一机制，其余靠 dom.js）
STATIC_PAGES = ("home.html", "canvas-list.html", "asset-manager.html")


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


class ViewportTests(unittest.TestCase):
    def test_viewport_covers_all_non_canvas_pages(self):
        pages = sorted(p.name for p in STATIC.glob("*.html")
                       if p.name != "h3.html")
        # doubao.html 已随豆包能力迁到本地扩展（/ext/doubao/static），主干 static 少一页
        self.assertEqual(len(pages), 22)  # +xiangongyun.html +lightcc.html +studio.html -doubao.html
        for name in pages:
            with self.subTest(page=name):
                self.assertIn(VIEWPORT, read(f"static/{name}"))

    def test_static_mobile_css_link_without_version_stamp(self):
        # R16：静态引用不写 ?v=，版本戳由服务端出口统一注入
        for name in STATIC_PAGES:
            with self.subTest(page=name):
                html = read(f"static/{name}")
                self.assertIn(
                    '<link rel="stylesheet" href="/static/css/mobile.css">',
                    html)
                self.assertNotIn("mobile.css?v=", html)


class MobileCssTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.css = read("static/css/mobile.css")

    def test_breakpoints_and_desktop_isolation(self):
        self.assertIn("@media (max-width: 820px)", self.css)
        self.assertIn("@media (max-width: 560px)", self.css)
        self.assertIn("(hover: none) and (pointer: coarse)", self.css)

    def test_safe_area_and_overflow(self):
        for token in ("env(safe-area-inset-top)",
                      "env(safe-area-inset-bottom)",
                      "env(safe-area-inset-left)",
                      "env(safe-area-inset-right)"):
            self.assertIn(token, self.css)
        # clip 而非 hidden：不建滚动容器，页内 sticky 不失效
        self.assertIn("overflow-x: clip", self.css)
        self.assertIn("100dvh", self.css)

    def test_touch_targets_and_input_font(self):
        self.assertIn("min-height: 40px", self.css)
        self.assertIn("min-height: 44px", self.css)
        # iOS 聚焦缩放防线：移动断点内输入字号 ≥16px
        self.assertIn("font-size: 16px !important", self.css)

    def test_scroll_and_selection(self):
        self.assertIn("overscroll-behavior", self.css)
        self.assertIn("-webkit-overflow-scrolling: touch", self.css)
        self.assertIn("-webkit-touch-callout: none", self.css)
        self.assertIn("user-select: none", self.css)

    def test_reduced_motion(self):
        self.assertIn("@media (prefers-reduced-motion: reduce)", self.css)

    def test_bottom_nav_and_sheets(self):
        # 侧栏转底栏：容器竖排、侧栏沉底、导航项图标+文字
        self.assertIn('html:not([data-embed="1"]) .shell', self.css)
        self.assertIn("flex-direction: column", self.css)
        self.assertIn("#appNav { display: contents; }", self.css)
        # .side-scroll 本身就是 #appNav 的页面（studio 等）：contents 会
        # 把底栏唯一的横滚容器摊没，溢出项屏外且滚不到（QA 残留 P1）。
        # 恢复规则必须在 contents 之后且特异性更高（多一个类）。
        restore = ".shell > .side .side-scroll#appNav { display: flex; }"
        self.assertIn(restore, self.css)
        self.assertGreater(self.css.index(restore),
                           self.css.index("#appNav { display: contents; }"))
        self.assertIn("overflow-x: auto", self.css)
        # 设置弹窗全屏 + 分类横滚（R20：只覆盖类名，不改实现）
        self.assertIn("body .smodal-win", self.css)
        self.assertIn("body .smodal-nav-list", self.css)
        # 通用弹窗贴底 sheet 与 toast 贴底全宽
        self.assertIn("body .cdlg-card", self.css)
        self.assertIn("body .ux-toast-stack", self.css)
        self.assertIn("body .modal-card", self.css)

    def test_assistant_and_home_quick_bar(self):
        # 对话创作显眼入口 + 面板贴底输入区
        self.assertIn('content: "对话创作"', self.css)
        self.assertIn("body .ga-input", self.css)
        # 首页快捷入口条桌面隐藏、移动显示
        self.assertIn(".mob-quick { display: none; }", self.css)
        self.assertIn(".mob-quick-row", self.css)


class DomJsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.js = read("static/js/lib/dom.js")

    def test_mobile_css_injection_skips_canvas(self):
        self.assertIn("injectCss('mobile.css', 'data-mobile-css')", self.js)
        self.assertIn(r"/^\/h3(\/|$)/", self.js)
        # 版本戳读出口注入值，不写死（R16）
        self.assertIn("window.__ASSET_V__", self.js)

    def test_keyboard_guard_touch_only(self):
        self.assertIn("visualViewport", self.js)
        self.assertIn("scrollIntoView", self.js)
        self.assertIn("(hover: none) and (pointer: coarse)", self.js)

    def test_home_quick_bar_entries(self):
        self.assertIn("mob-quick", self.js)
        self.assertIn("/asset-manager.html?tab=market", self.js)
        self.assertIn("/asset-manager.html?tab=templates", self.js)
        self.assertIn("newCanvasBtn", self.js)
        self.assertIn("ga-launch", self.js)
        # 多端接力文案 + Web Share（不支持时复制链接兜底）
        self.assertIn("接力创作", self.js)
        self.assertIn("navigator.share", self.js)


if __name__ == "__main__":
    unittest.main()
