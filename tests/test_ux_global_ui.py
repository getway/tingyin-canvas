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


class CanvasToastVisibilityTests(unittest.TestCase):
    """17. 画布页提示条（#toast）：报错不许沉在底部、不许被导演台/模态盖住。

    2026-12-26 本地复现云端「提交失败：找不到长视频任务」实测：
    - 基线 .h3-toast 在 bottom:26px、z-index:100，且被 #h3app(position:fixed) 的层叠上下文关住；
      导演台 #lfdDirector(z=500) 一开，elementsFromPoint 在 toast 中心取到的是 lfdDirector
      —— 报错整条不可见。
    口径：基线不改（R3），canvas-dialog.js 把 .h3-toast 挪到 body；ux-global.css 把报错态
    置顶居中、层级压过确认框遮罩，普通成功提示仍留底部。
    """

    def test_error_toast_lifted_out_of_h3app_and_above_overlays(self):
        css = read("static/css/ux-global.css")
        base = read("static/css/h3-canvas.css")
        # 基线保持原样（R3）：底部居中 + z-index:100
        self.assertIn("bottom:26px", base)
        self.assertIn("z-index:100", base)
        # 补丁层：报错态置顶居中
        i = css.index(".h3-toast.err {")
        seg = css[i:css.index("}", i)]
        self.assertIn("top: 14px", seg)
        self.assertIn("bottom: auto", seg)
        # 已挪到 body 时按视口 fixed、顶栏下方 66px 居中
        self.assertIn("body > .h3-toast {", css)
        self.assertIn("position: fixed;", css[css.index("body > .h3-toast {"):css.index("body > .h3-toast {") + 80])
        self.assertIn("body > .h3-toast.err { top: 66px; }", css)
        # 层级：高于确认框遮罩 .cdlg-mask(2147483600)，低于 .ux-toast-stack(2147483640)
        import re
        m = re.search(r"\.h3-toast \{\s*z-index:\s*(\d+);", css)
        self.assertIsNotNone(m, "ux-global.css 要显式抬高 .h3-toast 层级")
        z = int(m.group(1))
        dlg = read("static/css/canvas-dialog.css")
        mask_z = int(re.search(r"\.cdlg-mask\s*\{[^}]*z-index:\s*(\d+)", dlg).group(1))
        self.assertGreater(z, mask_z, "报错条要压过确认框遮罩")
        self.assertGreater(z, 500, "报错条要压过长视频导演台 #lfdDirector(z=500)")
        self.assertGreater(z, 10070, "报错条要压过导演台提及/缩放浮层(z=10060/10070)")

    def test_toast_node_moved_to_body_by_patch_layer(self):
        src = read("static/js/canvas-dialog.js")
        self.assertIn("function liftH3Toast()", src)
        self.assertIn("classList.contains('h3-toast')", src)
        self.assertIn("document.body.appendChild(t)", src)
        self.assertIn("liftH3Toast();", src)
        # h3.html 的 ux-global.css 必须排在基线之后（覆盖靠层叠顺序 + 选择器）
        html = read("static/h3.html")
        self.assertLess(html.index('href="/static/css/h3-canvas.css"'),
                        html.index('href="/static/css/ux-global.css"'))
        self.assertIn('<div class="h3-toast" id="toast"></div>', html)


class AgentVendorSwitchTests(unittest.TestCase):
    """新建/编辑 AI 助手切换厂商时，地址、模型、Key 与脏草稿必须一起切换，不能残留上一家。"""

    def test_switch_vendor_replaces_models_key_and_clears_stale_dirty(self):
        src = read("static/js/settings-modal.js")
        self.assertIn('id="smAgKey" type="password" autocomplete="new-password"', src)
        start = src.index("function agFillFromMode(")
        end = src.index("function agApplyMode(")
        snippet = src[start:end]
        probe = (
            "const assert = require('assert');\n"
            "const AG_MODE_OPENAI = 'openai', AG_MODE_WEB = 'webchat', AG_MODE_CLI = 'cli';\n"
            "const els = {\n"
            "  smAgName: { value: '' }, smAgBase: { value: '' },\n"
            "  smAgModels: { value: '' }, smAgKey: { value: '', placeholder: '' }\n"
            "};\n"
            "function $(id) { return els[id] || null; }\n"
            "const vendors = [\n"
            "  { id: 'glm', label: '智谱 GLM', custom: false, modes: [{ mode: 'openai', credits: true,\n"
            "      base_url: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4.7-flash', 'glm-5.3-flash'] }] },\n"
            "  { id: 'deepseek', label: 'DeepSeek', custom: false, modes: [{ mode: 'openai', credits: true,\n"
            "      base_url: 'https://api.deepseek.com/v1', models: ['deepseek-v4-pro', 'deepseek-flash'] }] },\n"
            "  { id: 'custom', label: '自定义', custom: true, modes: [{ mode: 'openai', credits: true,\n"
            "      base_url: '', models: [] }] }\n"
            "];\n"
            "function agVendor(id) { return vendors.find(v => v.id === id) || null; }\n"
            "function agModeOf(card, m) { return card && (card.modes || []).find(x => x.mode === m) || null; }\n"
            "const dirtyDraft = { smAgBase: { value: 'old' }, smAgModels: { value: 'glm-4.7-flash' }, smAgKey: { value: 'sk-glm' } };\n"
            "function clearDirtyFields(ids) { ids.forEach(id => delete dirtyDraft[id]); }\n"
            "function agSetFetchHint() {}\n"
            "function agApplyMode() {}\n"
            "const state = { agDraft: { id: '', vendor: 'glm', mode: 'openai', name: '智谱 GLM 接口', autoName: '智谱 GLM 接口', has_key: false }, agCatalog: ['x'], agShowAll: true };\n"
            "els.smAgName.value = '智谱 GLM 接口';\n"
            "els.smAgBase.value = 'https://open.bigmodel.cn/api/paas/v4';\n"
            "els.smAgModels.value = 'glm-4.7-flash, glm-5.3-flash';\n"
            "els.smAgKey.value = 'sk-glm-secret';\n"
            + snippet +
            "\n"
            "agPickVendor('deepseek');\n"
            "assert.strictEqual(els.smAgName.value, 'DeepSeek 接口');\n"
            "assert.strictEqual(els.smAgBase.value, 'https://api.deepseek.com/v1');\n"
            "assert.strictEqual(els.smAgModels.value, 'deepseek-v4-pro, deepseek-flash');\n"
            "assert.strictEqual(els.smAgKey.value, '');\n"
            "assert.strictEqual('smAgModels' in dirtyDraft, false);\n"
            "assert.strictEqual('smAgKey' in dirtyDraft, false);\n"
            "agPickVendor('custom');\n"
            "assert.strictEqual(els.smAgBase.value, '');\n"
            "assert.strictEqual(els.smAgModels.value, '');\n"
            "console.log('vendor switch ok');\n"
        )
        proc = subprocess.run(["node", "-e", probe], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, (proc.stderr or "") + (proc.stdout or ""))
        self.assertIn("vendor switch ok", proc.stdout)

    def test_catalog_auto_selects_latest_multimodal_and_marks_vision_badge(self):
        src = read("static/js/settings-modal.js")
        start = src.index("var AG_CHAT_USE = 'chat';")
        end = src.index("async function fetchAgentModels(")
        snippet = src[start:end]
        probe = (
            "const assert = require('assert');\n"
            "const els = { smAgModels: { value: 'glm-4.7-flash, glm-5.3-flash' }, smAgModelBox: { hidden: true, innerHTML: '' }, smAgFetchHint: {} };\n"
            "function $(id) { return els[id] || null; }\n"
            "function esc(s) { return String(s || ''); }\n"
            "const state = { agDraft: { models: ['glm-4.7-flash', 'glm-5.3-flash'], autoModels: [] }, agCatalog: [], agRecommended: '', agShowAll: false };\n"
            + snippet +
            "\n"
            "const catalog = [\n"
            "  { name: 'glm-5.3-flash', label: 'glm-5.3-flash', capability: 'text', capability_label: '文本', vision: true, uses: ['chat'] },\n"
            "  { name: 'glm-5.4', label: 'glm-5.4', capability: 'text', capability_label: '文本', vision: false, uses: ['chat'] }\n"
            "];\n"
            "state.agCatalog = catalog;\n"
            "state.agRecommended = 'glm-5.3-flash';\n"
            "const res = agApplyRecommended(catalog, state.agRecommended);\n"
            "assert.strictEqual(res.picked, 'glm-5.3-flash');\n"
            "assert.deepStrictEqual(res.dropped, ['glm-4.7-flash']);\n"
            "assert.strictEqual(els.smAgModels.value, 'glm-5.3-flash');\n"
            "agPaintModelBox();\n"
            "assert.ok(els.smAgModelBox.innerHTML.includes('推荐 · 文本 · 看图'));\n"
            "console.log('catalog auto-select ok');\n"
        )
        proc = subprocess.run(["node", "-e", probe], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, (proc.stderr or "") + (proc.stdout or ""))
        self.assertIn("catalog auto-select ok", proc.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
