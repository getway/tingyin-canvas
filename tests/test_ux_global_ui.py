# -*- coding: utf-8 -*-
"""全局 UI 交互优化用例（2026-12-18 优化清单 10–16）。

覆盖：窄屏顶栏收纳、搜索无结果与真空区分、设置表单草稿、API 超时与
错误翻译、toast 队列、弹窗焦点陷阱/Esc/后退关闭、focus-visible 与
hover-only 控件的 focus-within。静态断言锁落点，行为断言用 node
跑 lib/api.js 与 lib/dom.js 的真实实现（假 fetch / 假 DOM，不起服务）。
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


def run_node(script: str) -> str:
    proc = subprocess.run(
        ["node", "-e", script], capture_output=True, text=True, encoding="utf-8",
        cwd=ROOT, timeout=60,
    )
    if proc.returncode != 0:
        raise AssertionError(proc.stderr or proc.stdout)
    return proc.stdout.strip()


class NarrowTopbarTests(unittest.TestCase):
    """10. 375px 窄屏顶栏主按钮可达 + 素材库对象树小屏隐藏。"""

    def test_ux_global_responsive_rules(self):
        css = read("static/css/ux-global.css")
        self.assertIn("@media (max-width: 820px)", css)
        self.assertIn(".topbar", css)
        self.assertIn("flex-wrap: wrap", css)
        # 搜索框占满第二行，按钮组不被裁出屏外
        self.assertIn(".topbar .field", css)
        self.assertIn("flex: 1 1 100%", css)
        # 素材库对象树小屏隐藏
        self.assertIn("#assetFacets { display: none; }", css)
        # 画布页顶栏两行 + 侧栏图标条
        self.assertIn(".h3-top-center", css)
        self.assertIn("--h3-side-w: 56px", css)

    def test_core_pages_link_ux_global_without_version(self):
        for page in ("home.html", "canvas-list.html", "asset-manager.html", "h3.html"):
            html = read(f"static/{page}")
            self.assertIn('href="/static/css/ux-global.css"', html, page)
            self.assertNotIn("ux-global.css?v=", html, page + " 不许写死 ?v=（R16）")

    def test_dom_injects_ux_global_as_fallback(self):
        dom = read("static/js/lib/dom.js")
        self.assertIn("ux-global.css", dom)
        self.assertIn("window.__ASSET_V__", dom)


class CanvasListStateTests(unittest.TestCase):
    """11/13. 搜索无结果 vs 真空 vs 读失败 vs 还在读，四态分开。"""

    def test_search_no_result_distinct_from_empty(self):
        src = read("static/js/canvas-list.js")
        self.assertIn("没有找到「${query}」", src)
        self.assertIn("清除搜索", src)
        self.assertIn("还没有画布", src)

    def test_load_error_state_with_retry_and_dash_count(self):
        src = read("static/js/canvas-list.js")
        self.assertIn("画布列表没读出来", src)
        self.assertIn("loadError", src)
        self.assertIn("data-load-retry", src)
        self.assertIn("$('#trashCount').textContent = '—'", src)
        html = read("static/canvas-list.html")
        self.assertIn('id="boardCount">正在读取…', html)
        self.assertIn('id="trashCount">—', html)
        self.assertNotIn('id="boardCount">0 台', html)

    def test_loading_state_does_not_fake_empty(self):
        src = read("static/js/canvas-list.js")
        self.assertIn("if (!state.loaded)", src)
        self.assertIn("正在读取画布…", src)


class SettingsDraftTests(unittest.TestCase):
    """12. 设置弹窗切 tab 保留草稿 + 未保存徽标。"""

    def test_dirty_draft_machinery(self):
        src = read("static/js/settings-modal.js")
        for needle in ("DIRTY_FIELDS", "noteDirty", "restoreDirty",
                       "clearDirtyFields", "has-dirty", "有未保存改动"):
            self.assertIn(needle, src)
        # 常规栏重画后盖回草稿，保存成功先清草稿
        self.assertGreaterEqual(src.count("restoreDirty();"), 2)
        self.assertIn("clearDirtyFields(['netHost', 'netHostCustom', 'netPort'])", src)
        self.assertIn("clearDirtyFields(['authSwitch', 'authUser', 'authPass'])", src)

    def test_dirty_dot_style(self):
        self.assertIn(".smodal-item.has-dirty", read("static/css/settings.css"))


@unittest.skipUnless(shutil.which("node"), "没有 node")
class ApiTimeoutTests(unittest.TestCase):
    """13. lib/api.js 超时 + 网络错误人话翻译，HTTP 口径不变。"""

    def run_api(self, body: str) -> dict:
        lib = read("static/js/lib/api.js")
        script = "globalThis.window = {};\n" + lib + "\n" + body
        return json.loads(run_node(script))

    def test_network_error_translated(self):
        out = self.run_api("""
          globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
          window.TingyinAPI.json('/api/x').then(
            () => console.log(JSON.stringify({ok: true})),
            (e) => console.log(JSON.stringify({ok: false, msg: e.message, code: e.code})));
        """)
        self.assertFalse(out["ok"])
        self.assertIn("连不上服务", out["msg"])
        self.assertEqual(out["code"], "network")

    def test_timeout_and_init_not_polluted(self):
        out = self.run_api("""
          let seenInit = null;
          globalThis.fetch = (url, init) => { seenInit = init; return new Promise(() => {}); };
          window.TingyinAPI.get('/api/x', {timeoutMs: 20}).then(
            () => console.log(JSON.stringify({ok: true})),
            (e) => console.log(JSON.stringify(
              {ok: false, name: e.name, code: e.code, msg: e.message,
               initKeys: Object.keys(seenInit || {})})));
        """)
        self.assertFalse(out["ok"])
        self.assertEqual(out["name"], "TimeoutError")
        self.assertEqual(out["code"], "timeout")
        self.assertIn("请求超时", out["msg"])
        # timeoutMs 是自家约定，不许漏进 fetch 的 init（基线契约）
        self.assertNotIn("timeoutMs", out["initKeys"])

    def test_soft_timeout_returns_null(self):
        out = self.run_api("""
          globalThis.fetch = () => new Promise(() => {});
          window.TingyinAPI.soft('/api/x', {timeoutMs: 20})
            .then((v) => console.log(JSON.stringify({value: v})));
        """)
        self.assertIsNone(out["value"])

    def test_http_error_message_unchanged(self):
        out = self.run_api("""
          globalThis.fetch = async () => ({
            ok: false, status: 500,
            text: async () => '', json: async () => { throw new Error('empty'); },
          });
          window.TingyinAPI.json('/api/x').then(
            () => console.log(JSON.stringify({ok: true})),
            (e) => console.log(JSON.stringify({ok: false, msg: e.message})));
        """)
        self.assertEqual(out["msg"], "HTTP 500")

    def test_caller_abort_not_translated(self):
        out = self.run_api("""
          globalThis.fetch = async () => {
            const e = new Error('The user aborted a request.');
            e.name = 'AbortError';
            throw e;
          };
          window.TingyinAPI.json('/api/x').then(
            () => console.log(JSON.stringify({ok: true})),
            (e) => console.log(JSON.stringify({ok: false, name: e.name})));
        """)
        self.assertEqual(out["name"], "AbortError")


@unittest.skipUnless(shutil.which("node"), "没有 node")
class ToastStackTests(unittest.TestCase):
    """14. toast 队列叠加、aria-live、错误更久、层级高于 modal。"""

    def test_stack_behavior(self):
        lib = read("static/js/lib/dom.js")
        script = """
          const delays = [];
          const realSetTimeout = setTimeout;
          globalThis.setTimeout = (fn, ms) => { delays.push(ms); return 0; };
          function makeEl() {
            const el = {
              className: '', textContent: '', children: [], attrs: {},
              parentNode: null, offsetHeight: 10,
              classList: { _s: new Set(),
                add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); } },
              setAttribute(k, v) { this.attrs[k] = v; },
              appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
              remove() {
                if (el.parentNode) {
                  const i = el.parentNode.children.indexOf(el);
                  if (i >= 0) el.parentNode.children.splice(i, 1);
                  el.parentNode = null;
                }
              },
              get firstChild() { return el.children[0] || null; },
            };
            return el;
          }
          const body = makeEl();
          globalThis.document = {
            head: makeEl(), body,
            querySelector: () => ({}),   // ux-global 已引入，跳过注入
            createElement: () => makeEl(),
          };
          globalThis.window = {};
        """ + lib + """
          const toast = window.TingyinDOM.toast;
          toast('保存成功');
          toast('保存失败：端口被占', true);
          const stack = body.children[0];
          const roles = stack.children.map((c) => c.attrs.role);
          const texts = stack.children.map((c) => c.textContent);
          // 再连发 5 条，栈里最多留 5 张
          for (let i = 0; i < 5; i++) toast('第' + i + '条');
          console.log(JSON.stringify({
            stackClass: stack.className,
            live: stack.attrs['aria-live'],
            roles, texts,
            capped: stack.children.length,
            delays,
          }));
        """
        out = json.loads(run_node(script))
        self.assertEqual(out["stackClass"], "ux-toast-stack")
        self.assertEqual(out["live"], "polite")
        self.assertEqual(out["roles"], ["status", "alert"])
        self.assertEqual(out["texts"], ["保存成功", "保存失败：端口被占"])
        self.assertEqual(out["capped"], 5)
        # 错误卡停留比普通卡久（delays[0]=普通淡出，delays[2]=错误淡出）
        self.assertGreater(out["delays"][2], out["delays"][0])

    def test_stack_above_modal(self):
        css = read("static/css/canvas-dialog.css")
        self.assertIn(".ux-toast-stack", css)
        self.assertIn("z-index: 2147483640", css)   # > .cdlg-mask 的 2147483600
        self.assertIn("z-index: 2147483600", css)

    def test_core_call_sites_forward_to_lib(self):
        for rel in ("static/js/canvas-list.js", "static/js/settings-modal.js",
                    "static/js/canvas-topbar-hub.js", "static/js/canvas-dialog.js"):
            src = read(rel)
            self.assertRegex(
                src,
                r"function toast\(msg, bad(, opts)?\) \{ return window\.TingyinDOM\.toast\(msg, bad(, opts)?\); \}",
                rel + " 的本地 toast 应收敛为一行转发")


class DialogFocusTests(unittest.TestCase):
    """15. 焦点陷阱 + Esc 关闭 + 焦点回位 + 设置后退关闭。"""

    def test_canvas_dialog_trap_esc_refocus(self):
        src = read("static/js/canvas-dialog.js")
        self.assertIn("function trapTab(e)", src)
        self.assertIn("e.key === 'Tab'", src)
        self.assertIn("e.stopPropagation()", src)          # Esc 不连带关设置
        self.assertIn("document.contains(back)", src)      # 焦点回位判存活

    def test_settings_trap_esc_history(self):
        src = read("static/js/settings-modal.js")
        self.assertIn("function trapTab(ev)", src)
        self.assertIn("focusin", src)
        self.assertIn("pushState({ __sm: 1 }", src)
        self.assertIn("popstate", src)
        self.assertIn("function close(fromPop)", src)
        # 确认框在上层时设置不抢 Esc/Tab
        self.assertIn(".cdlg-mask:not([hidden])", src)

    def test_topbar_hub_pop_esc_and_aria(self):
        src = read("static/js/canvas-topbar-hub.js")
        self.assertIn("aria-expanded", src)
        self.assertIn("closePop(true)", src)
        self.assertIn("aria-label', '帮助联系'", src)
        self.assertIn("aria-label', '系统状态'", src)


class FocusVisibleTests(unittest.TestCase):
    """16. focus-visible 全局样式 + hover-only 控件 focus-within 可见。"""

    def test_global_focus_visible(self):
        css = read("static/css/ux-global.css")
        self.assertIn(":focus-visible", css)
        self.assertIn("outline: 2px solid", css)

    def test_hover_only_controls_focus_within(self):
        css = read("static/css/ux-global.css")
        for sel in (".card:focus-within .card-actions",
                    ".mk-card:focus-within .mk-cover .mk-hover",
                    ".rv-card:focus-within .rv-go",
                    ".asset:focus-within .quick-del"):
            self.assertIn(sel, css)
        self.assertIn(".card:focus-within .card-actions{opacity:1}",
                      read("static/css/canvas-list.css"))

    def test_icon_buttons_have_aria_labels(self):
        html = read("static/canvas-list.html")
        for needle in ('aria-label="更多导入方式"', 'aria-label="更多导出范围"',
                       'aria-label="搜索画布标题"', 'aria-label="关闭回收站"'):
            self.assertIn(needle, html)
        src = read("static/js/canvas-list.js")
        self.assertIn('aria-label="重命名文件夹', src)
        self.assertIn('aria-label="删除文件夹', src)
        h3 = read("static/h3.html")
        self.assertIn('aria-label="缩小"', h3)
        self.assertIn('aria-label="放大"', h3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
