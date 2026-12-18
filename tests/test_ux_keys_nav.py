"""快捷键与画布导航对齐主流画布（任务 17/20/23）的离线验收。

口径：
- 已有键不重复实现：Ctrl+A 在 canvas-multi-select.js、单选方向键与 + / - / 0
  在基线、? 开表与 Esc 关表在 canvas-keys.js 原有实现；
- 新增只补缺口：V/H 工具、空格临时平移、Ctrl+=/-/0、1 实际大小、2 缩放到
  选区、多选方向键整组微移、快捷键表焦点陷阱、小地图适应全部/定位选区按钮、
  空画布一行提示（不弹窗、可关）。
- 行为用 Node 探针真跑 canvas-pan-middle.js + canvas-keys.js（假 DOM）；
  小地图/引导用静态断言锁落点（真浏览器验收另走 AGENTS §7.4）。
"""
import pathlib
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
OWNED = [
    "static/js/canvas-keys.js",
    "static/js/canvas-minimap.js",
    "static/js/canvas-guide.js",
    "static/js/canvas-pan-middle.js",
]


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


class KeysNavStaticTests(unittest.TestCase):
    def test_owned_files_parse_and_no_third_party_names(self):
        # AGENTS §4.3：前端不出现第三方产品名（对齐对象只写机制描述）
        for rel in OWNED:
            src = read(rel)
            for bad in ("Figma", "figma", "tldraw"):
                self.assertNotIn(bad, src, f"{rel} 出现了第三方产品名 {bad}")
        if shutil.which("node"):
            for rel in OWNED:
                subprocess.run(["node", "--check", str(ROOT / rel)],
                               check=True, timeout=15)

    def test_existing_keys_not_duplicated(self):
        keys = read("static/js/canvas-keys.js")
        html = read("static/h3.html")
        msel = read("static/js/canvas-multi-select.js")
        # Ctrl+A 仍只有多选脚本一份，keys 不再抢
        self.assertIn("e.key !== 'a'", msel)
        self.assertNotIn("k === 'a'", keys)
        # 面板主体仍在 h3.html 一份（含已有 Ctrl+A / 方向键行），keys 只补导航行
        self.assertIn('id="keysModal"', html)
        self.assertIn("全选节点", html)
        self.assertIn("移动节点 1px", html)
        self.assertIn("data-keys-nav", keys)
        self.assertIn("injectRows", keys)
        # 过时文案就地订正，而不是改 h3.html
        self.assertIn("平移画布没有快捷键", keys)  # 订正的匹配原文
        self.assertIn("多选时整组一起移动", keys)

    def test_minimap_fit_buttons_and_selection(self):
        mm = read("static/js/canvas-minimap.js")
        for needle in ('data-mm-act="fit-all"', 'data-mm-act="fit-sel"',
                       "适应全部", "定位选区", "function fitSelection()",
                       "function fitNodes(", "is-sel", "msel:change",
                       "fitSelection: fitSelection"):
            self.assertIn(needle, mm)
        # 双击全览保留（按钮是补发现性，不是替代）
        self.assertIn("addEventListener('dblclick'", mm)
        self.assertIn("fitAll();", mm)

    def test_guide_empty_hint_not_a_popup(self):
        guide = read("static/js/canvas-guide.js")
        for needle in ("injectEmptyHint", "EMPTY_HINT_KEY",
                       "双击空白处新建", "把图片拖进画布", "从模板开始",
                       'data-act="add-prompt"', "dismissEmptyHint"):
            self.assertIn(needle, guide)
        # 步骤定位器不变（guide_check 契约）：仍是 7 步
        self.assertEqual(guide.count("locate:"), 7)


@unittest.skipUnless(shutil.which("node"), "需要 Node")
class KeysNavProbeTests(unittest.TestCase):
    def test_keys_and_pan_behavior(self):
        subprocess.run(
            ["node", "-e", PROBE,
             str(ROOT / "static/js/canvas-pan-middle.js"),
             str(ROOT / "static/js/canvas-keys.js")],
            check=True, timeout=15)


PROBE = r"""
const assert = require('node:assert/strict');
global.window = global;

function makeEl(tag) {
  const el = {
    tagName: (tag || 'DIV').toUpperCase(), hidden: false, style: {},
    dataset: {}, children: [], listeners: {}, offsetParent: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      toggle(c, v) { if (v) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); }
    },
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
    setAttribute(k, v) { this['_attr_' + k] = v; },
    getAttribute(k) { return this['_attr_' + k] || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    appendChild(c) { this.children.push(c); return c; },
    focus() { document.activeElement = this; },
    click() { this.clicked = (this.clicked || 0) + 1; }
  };
  return el;
}

const body = makeEl('body');
const board = makeEl('main'); board.clientWidth = 1000; board.clientHeight = 800;
const grid = makeEl('div');
const arrowWhat = makeEl('div'); arrowWhat.textContent = '移动节点 1px，按住 Shift 一步 10px';
const note = makeEl('p'); note.textContent = '平移画布没有快捷键：左键拖空白或中键拖。站内确认框开着时画布快捷键全部暂停。';
const keysClose = makeEl('button'), keysToHelp = makeEl('button');
const modal = makeEl('div'); modal.hidden = true;
modal.querySelector = sel => sel === '.h3-kb-grid' ? grid
  : sel === '[data-keys-nav]' ? (grid.children[0] || null)
  : sel === '.h3-keys-body' ? makeEl('div') : null;
modal.querySelectorAll = sel => sel.includes('button') ? [keysClose, keysToHelp]
  : sel === '.h3-kb-what' ? [arrowWhat]
  : sel === '.h3-kb-note' ? [note] : [];
const helpModal = makeEl('div'); helpModal.hidden = true;
const fitBtn = makeEl('button');
const nodeEls = { n_a: makeEl('div'), n_b: makeEl('div') };
const byId = { board, keysModal: modal, keysClose, keysToHelp, helpModal, ...nodeEls };

const winHandlers = {};
global.addEventListener = (t, fn) => { (winHandlers[t] ||= []).push(fn); };
global.requestAnimationFrame = fn => { fn(); return 1; };
global.cancelAnimationFrame = () => {};
global.localStorage = { _m: {}, getItem(k) { return this._m[k] || null; },
  setItem(k, v) { this._m[k] = v; } };
global.document = {
  readyState: 'complete', activeElement: body, body,
  head: makeEl('head'),
  getElementById: id => byId[id] || null,
  createElement: tag => makeEl(tag),
  contains: () => true,
  addEventListener() {},
  querySelector: sel => sel === '[data-act="fit"]' ? fitBtn : null,
  querySelectorAll: sel => sel === '.h3-modal' ? [modal, helpModal] : []
};

const state = { view: { x: 0, y: 0, s: 0.5 }, selId: 'a',
  nodes: [{ id: 'a', x: 0, y: 0, w: 332, h: 244 },
          { id: 'b', x: 400, y: 0, w: 332, h: 244 }] };
let applied = 0, saved = 0, wired = 0; const toasts = [];
global.__h3 = { state, applyView: () => applied++,
  viewLimits: () => ({ min: 0.02, max: 2.4 }),
  renderWires: () => wired++, scheduleSave: () => saved++,
  toast: m => toasts.push(m) };
let selection = [];
global.__msel = { selection: () => selection.slice() };

require(process.argv[1]);   // canvas-pan-middle.js
require(process.argv[2]);   // canvas-keys.js
assert.ok(window.__panMid && window.__keys, '两个补丁都应就位');

function ev(props) {
  return Object.assign({ target: body, preventDefault() { this.pd = 1; },
    stopPropagation() { this.sp = 1; } }, props || {});
}
function key(k, props) {
  const e = ev(Object.assign({ key: k }, props || {}));
  (winHandlers.keydown || []).forEach(fn => fn(e));
  return e;
}
function keyUp(k) {
  const e = ev({ key: k });
  (winHandlers.keyup || []).forEach(fn => fn(e));
  return e;
}

// 面板补行 + 文案订正（boot 时注入一次）
assert.equal(grid.children.length, 1);
assert.match(grid.children[0].innerHTML, /抓手工具/);
assert.match(grid.children[0].innerHTML, /按住空格/);
assert.match(grid.children[0].innerHTML, /缩放到选区/);
assert.match(arrowWhat.textContent, /多选时整组/);
assert.match(note.textContent, /H 抓手工具/);

// V / H 工具切换
key('h'); assert.equal(window.__panMid.tool(), 'hand');
assert.ok(board.classList.contains('h3-hand-tool'));
key('V'); assert.equal(window.__panMid.tool(), 'select');
// 输入框聚焦时单键不触发
const input = makeEl('input');
key('h', { target: input }); assert.equal(window.__panMid.tool(), 'select');
key('1', { target: input }); assert.equal(state.view.s, 0.5);
// 浮层开着时不抢
helpModal.hidden = false;
key('h'); assert.equal(window.__panMid.tool(), 'select');
helpModal.hidden = true;

// 空格临时平移：按下进、松开出；按钮聚焦时不抢
let e = key(' '); assert.equal(window.__panMid.spaceHeld(), true); assert.ok(e.pd);
keyUp(' '); assert.equal(window.__panMid.spaceHeld(), false);
document.activeElement = fitBtn;
key(' '); assert.equal(window.__panMid.spaceHeld(), false);
document.activeElement = body;

// 抓手左键平移：截住 mousedown、拖动改 view、拖后 click 被吃掉
key('h');
const down = ev({ button: 0, clientX: 100, clientY: 100 });
board.listeners.mousedown.forEach(fn => fn(down));
assert.ok(down.pd && down.sp, '抓手按下应截住基线拖拽');
const move = ev({ buttons: 1, clientX: 130, clientY: 120 });
(winHandlers.mousemove || []).forEach(fn => fn(move));
assert.equal(state.view.x, 30); assert.equal(state.view.y, 20);
(winHandlers.mouseup || []).forEach(fn => fn(ev({ button: 0 })));
const click1 = ev({}); (winHandlers.click || []).forEach(fn => fn(click1));
assert.ok(click1.sp, '拖后 click 应被吃掉（别顺手开面板）');
const click2 = ev({}); (winHandlers.click || []).forEach(fn => fn(click2));
assert.ok(!click2.sp, '下一次正常 click 不该被吃');
key('v');
state.view = { x: 0, y: 0, s: 0.5 };

// Ctrl+= / - 缩放（截住浏览器缩放），Ctrl+0 走适配按钮
e = key('=', { ctrlKey: true }); assert.ok(e.pd && e.sp);
assert.ok(Math.abs(state.view.s - 0.575) < 1e-9);
key('-', { ctrlKey: true });
assert.ok(Math.abs(state.view.s - 0.5) < 0.01);
key('0', { ctrlKey: true }); assert.equal(fitBtn.clicked, 1);
// 1 实际大小
key('1'); assert.equal(state.view.s, 1);
// 2 缩放到选区（多选包围盒 732x244，留白 80）
selection = ['a', 'b'];
key('2');
assert.ok(Math.abs(state.view.s - 840 / 732) < 1e-9, 's=' + state.view.s);
// 无选区按 2：提示不乱动
selection = []; state.selId = '';
const sBefore = state.view.s;
key('2'); assert.equal(state.view.s, sBefore); assert.ok(toasts.length >= 1);
state.selId = 'a';

// 多选方向键整组微移（Shift 10px），单选放行给基线
selection = ['a', 'b'];
e = key('ArrowRight', { shiftKey: true });
assert.ok(e.pd && e.sp);
assert.equal(state.nodes[0].x, 10); assert.equal(state.nodes[1].x, 410);
assert.ok(saved >= 1 && wired >= 1);
selection = [];
e = key('ArrowRight');
assert.ok(!e.sp, '单选方向键应放行给基线实现');
assert.equal(state.nodes[0].x, 10);

// ? 开表 + 焦点陷阱 + Esc 关闭回位
document.activeElement = fitBtn;
key('?');
assert.equal(modal.hidden, false);
assert.equal(document.activeElement, keysClose);
key('Tab'); assert.equal(document.activeElement, keysToHelp);
key('Tab'); assert.equal(document.activeElement, keysClose, 'Tab 应首尾循环');
key('Tab', { shiftKey: true }); assert.equal(document.activeElement, keysToHelp);
key('Escape');
assert.equal(modal.hidden, true);
assert.equal(document.activeElement, fitBtn, 'Esc 后焦点应回位');
console.log('probe ok');
"""


if __name__ == "__main__":
    unittest.main()
