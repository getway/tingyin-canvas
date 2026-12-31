"""画布触摸手势（移动 Web 适配）的离线验收。

口径：
- 基线 h3-canvas.js/css 不改（R3）：触摸层是独立补丁
  static/js/canvas-touch.js + static/css/canvas-touch.css，
  把触摸 Pointer Events 翻译成合成鼠标事件复用基线状态机；
- 手势：单指平移 / 拖节点 / 多选整组、双指捏合（走基线 wheel
  通道，缩放范围与滚轮一致）、点按选中、双击空白新建、双击媒体
  节点全屏预览 / 无结果开面板、长按节点与连线出上下文菜单、
  长按空白进框选（复用多选 marquee）、端口命中区放大；
- 防误触：第二指落下取消拖动转捏合、pointercancel 恢复快照、
  长按后抑制 click、兼容鼠标事件按坐标吃掉一份；
- 桌面不回退：鼠标 pointerType 直接放行，样式只在窄屏 / 粗指针下生效。
真浏览器手势验收另走 Playwright 设备模拟（AGENTS §7.4）。
"""
import pathlib
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
JS = "static/js/canvas-touch.js"
CSS = "static/css/canvas-touch.css"


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


class MobileTouchStaticTests(unittest.TestCase):
    def test_files_parse_and_no_third_party_names(self):
        # AGENTS §4.3：前端不出现第三方产品名（对标只写机制描述）
        for rel in (JS, CSS):
            src = read(rel)
            for bad in ("Figma", "figma", "Lovart", "lovart", "LibTV", "libtv.tv"):
                self.assertNotIn(bad, src, f"{rel} 出现了第三方产品名 {bad}")
        if shutil.which("node"):
            subprocess.run(["node", "--check", str(ROOT / JS)],
                           check=True, timeout=15)

    def test_h3_html_wiring(self):
        html = read("static/h3.html")
        self.assertIn("viewport-fit=cover", html)
        self.assertIn('<link rel="stylesheet" href="/static/css/canvas-touch.css">', html)
        self.assertIn('<script src="/static/js/canvas-touch.js" defer></script>', html)
        # R16：静态引用不写版本号
        self.assertNotIn("canvas-touch.css?v=", html)
        self.assertNotIn("canvas-touch.js?v=", html)
        # 补丁层顺序：基线在前，触摸层在补丁层末尾附近
        self.assertLess(html.index("h3-canvas.js"), html.index("canvas-touch.js"))
        self.assertLess(html.index("canvas-guide.js"), html.index("canvas-touch.js"))

    def test_gesture_translation_contract(self):
        js = read(JS)
        # 桌面不回退：鼠标直接放行
        self.assertIn("e.pointerType === 'mouse'", js)
        # 单指翻译成合成鼠标事件复用基线状态机
        for needle in ("new MouseEvent", "fireMouse('mousedown'",
                       "fireMouse('mousemove'", "fireMouse('mouseup'",
                       "fireMouse('click'"):
            self.assertIn(needle, js)
        # 双指捏合走基线 wheel 通道（缩放范围与滚轮同一份）
        self.assertIn("new WheelEvent('wheel'", js)
        self.assertIn("ctrlKey: true", js)
        # 长按：节点/连线合成 contextmenu，空白转 Ctrl 框选
        self.assertIn("LONG_MS = 500", js)
        self.assertIn("fireMouse('contextmenu'", js)
        # dock 盖住节点时双击第二下认回
        self.assertIn("onOverlayDouble", js)
        self.assertIn("g.mode = 'marquee'", js)
        self.assertIn("{ ctrl: true }", js)
        # 双击：空白新建、媒体全屏预览、无结果开面板
        self.assertIn("fireMouse('dblclick'", js)
        self.assertIn(".h3-media img, .h3-media video", js)
        self.assertIn("h.openPanel(nodeId)", js)
        # 端口命中：选中节点边缘几何命中改派基线端口
        self.assertIn("PORT_ZONE = 30", js)
        self.assertIn("'.h3-port.' + side", js)

    def test_misfire_guards(self):
        js = read(JS)
        # 第二指落下取消单指拖动转捏合；pointercancel 同样收尾
        self.assertIn("pointers.size === 2", js)
        self.assertIn("cancelDrag(g, g.x, g.y)", js)
        self.assertIn("'pointercancel'", js)
        # 取消恢复按下时快照（节点位置 / 视图 / 卡片尺寸）
        self.assertIn("function snapshot()", js)
        self.assertIn("function restore(snap)", js)
        # 长按后抑制 click；兼容鼠标事件按坐标+时间窗吃掉
        self.assertIn("g.mode === 'long'", js)
        self.assertIn("e.isTrusted", js)
        self.assertIn("COMPAT_MS = 500", js)
        # 失焦 / 切后台收尾（与基线 releaseGestures 同口径）
        self.assertIn("cancelAll", js)
        self.assertIn("visibilitychange", js)

    def test_touch_css_contract(self):
        css = read(CSS)
        # 舞台防浏览器抢手势
        self.assertIn("#board {\n  touch-action: none;", css)
        self.assertIn("-webkit-touch-callout: none", css)
        # 只在窄屏 / 粗指针下改尺寸，桌面观感不动
        self.assertIn("@media (max-width: 820px), (pointer: coarse)", css)
        # 端口热区放大且中心钉回原位（负 margin）
        self.assertIn("body .ab-plus-zone {", css)
        self.assertIn("width: 60px", css)
        self.assertIn("margin: -8px 0 0 -8px", css)
        # 浮条 / 工具按钮 ≥40px
        self.assertIn("min-height: 40px", css)
        self.assertIn("body .h3-fab-btn {", css)
        # 新建菜单贴底大按钮 + 安全区
        self.assertIn("body .h3-createmenu {", css)
        self.assertIn("env(safe-area-inset-bottom", css)
        self.assertIn("min-height: 52px", css)
        # 上下文菜单大按钮
        self.assertIn("body .h3-ctx-item {", css)
        self.assertIn("min-height: 46px", css)

    def test_mobile_topbar_overflow_and_initial_frame(self):
        # QA 2026-12-22 P1：390/375 顶栏右半截屏外、首开 13% 不可读、
        # 小地图 132×156 占近半屏、左栏 logo 被裁
        js = read(JS)
        css = read(CSS)
        # 溢出项整颗移进「更多」菜单、占位注释保证变宽移回原位
        self.assertIn("syncTopbarOverflow", js)
        self.assertIn("document.createComment('ct-overflow')", js)
        self.assertIn("matchMedia('(max-width: 820px)')", js)
        for sel in ('[data-act="tidy"]', "#execSrcBtn", ".h3-zoom",
                    "#msgBellWrap"):
            self.assertIn(sel, js)
        # 初始取景下限只抬首开、用户先动手取消，不改手动适配范围
        self.assertIn("FRAME_MIN_S = 0.45", js)
        self.assertIn("cancelInitialFrame", js)
        # 左栏 48px 竖排、顶栏不横滚不裁菜单、小地图收敛且收起态不被盖
        self.assertIn("--h3-side-w: 48px !important", css)
        self.assertIn("flex-direction: column !important", css)
        self.assertIn("overflow: visible", css)
        self.assertNotIn("overflow-x: auto; overflow-y: hidden", css)
        self.assertIn("#board .h3-mm:not(.is-collapsed)", css)
        self.assertIn("width: 124px", css)
        self.assertIn("height: 64px", css)


if __name__ == "__main__":
    unittest.main()
