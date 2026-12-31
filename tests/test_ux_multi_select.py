# -*- coding: utf-8 -*-
"""多选与菜单交互优化（UX 1/4/7/8/18/22）的静态 + 纯函数/行为测试。

覆盖：
- UX 1：选中两图不自动弹对比，改多选浮条显式「对比」按钮（恰好 2 个同类媒体）。
- UX 4：多选复制全部选中（含内部连线、新 id）；Ctrl/Cmd+D 原地复制单选/多选，
  落点偏移不完全重叠；完整包含的分组一并复制。
- UX 7：Shift/Cmd+点击增减选；Shift 框选与已有选区并集。
- UX 8：多选右键菜单含复制/删除/成组/解组/对齐/分布/连到…。
- UX 18：浮条对齐六向 + 水平/垂直等距分布（≥3 才分布），plan 纯函数。
- UX 22：选区包围盒标签显示数量与尺寸。
运行：python tests/test_ux_multi_select.py
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def read(rel: str) -> str:
    return (ROOT / rel).read_text("utf-8")


def run_node(script: str, *args: str) -> dict:
    proc = subprocess.run(
        ["node", "-e", script, *args],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    return json.loads(proc.stdout.strip().splitlines()[-1])


class CompareExplicitTests(unittest.TestCase):
    def test_no_auto_open(self):
        js = read("static/js/canvas-img-compare.js")
        self.assertNotIn("autoOpen", js, "对比不许再自动弹（UX 1）")
        self.assertNotIn("}, 900);", js, "900ms 延迟自动弹必须撤掉")
        self.assertNotIn("dismissedKey", js)
        sel_fn = js.split("function onSelChange", 1)[1].split("function onKeyUp", 1)[0]
        self.assertNotIn("open(", sel_fn.replace("isOpen()", ""), "选中集变化不许打开浮层")
        # 显式入口仍在：浮条/菜单调 __cmp2.open，右键调 compare
        self.assertIn("open: function", js)
        self.assertIn("compare: function", js)

    def test_bar_compare_button_only_for_pair(self):
        js = read("static/js/canvas-groups.js")
        self.assertIn('data-a="compare"', js, "多选浮条要有显式「对比」按钮")
        self.assertIn("function canCompare", js)
        self.assertIn("ids.length === 2", js, "恰好选中 2 个才出对比")
        self.assertIn("__cmp2.pair()", js, "同类媒体口径问对比脚本，不另数一遍")
        self.assertIn('data-mm="compare"', js, "多选右键菜单也要有对比")

    @unittest.skipUnless(shutil.which("node"), "需要 Node")
    def test_selection_change_does_not_open(self):
        out = run_node(COMPARE_PROBE, str(ROOT / "static/js/canvas-img-compare.js"))
        self.assertEqual(out["pair"], 2)
        self.assertFalse(out["openAfterSelect"], "选中两图后浮层不许自己弹出来")


class MultiMenuAndBarTests(unittest.TestCase):
    def test_context_menu_items(self):
        js = read("static/js/canvas-groups.js")
        for token in ('data-mm="duplicate"', 'data-mm="link"', 'data-mm="group"',
                      'data-mm="ungroup"', 'data-mm="delete"', 'data-mm="clear"',
                      "data-mm=\"align-'", 'data-mm="dist-x"', 'data-mm="dist-y"'):
            self.assertIn(token, js, token)
        # 右键只在选中节点上接管（不抢单节点菜单的其它场景）
        self.assertIn("ids.indexOf(nel.dataset.id) < 0", js)

    def test_bar_align_and_distribute(self):
        js = read("static/js/canvas-groups.js")
        for token in ('data-a="duplicate"', "data-a=\"align-'", 'data-a="dist-x"',
                      'data-a="dist-y"', "alignSelection", "distributeSelection"):
            self.assertIn(token, js, token)
        # 分布 ≥3 才可用：2 个时按钮 disabled 并写明原因
        self.assertIn("ids.length < 3", js)
        self.assertIn("等距分布要选中至少 3 个节点", js)
        for mode in ("left", "center", "right", "top", "middle", "bottom"):
            self.assertIn("'%s'" % mode, js, mode)

    def test_bbox_label_count_and_size(self):
        js = read("static/js/canvas-multi-plus.js")
        self.assertIn("mp-frame-label", js)
        self.assertIn("'已选 ' + ids.length + ' 个'", js)
        self.assertIn("worldBox(ids)", js, "尺寸走世界坐标包围盒")
        self.assertIn("Math.round(wb.w)", js)
        self.assertIn("Math.round(wb.h)", js)


class ShiftSelectStaticTests(unittest.TestCase):
    def test_shift_same_as_ctrl(self):
        js = read("static/js/canvas-multi-select.js")
        self.assertIn("if (e.ctrlKey || e.metaKey || e.shiftKey)", js)
        # 框选落定是往已有选区 add（并集），不是替换
        finish = js.split("function finishMarquee", 1)[1].split("function cancelMarquee", 1)[0]
        self.assertIn("m.hit.forEach(function (id) { selected.add(id); });", finish)
        self.assertNotIn("selected.clear()", finish)


@unittest.skipUnless(shutil.which("node"), "需要 Node")
class MultiSelectBehaviorTests(unittest.TestCase):
    def test_shift_toggle_marquee_union_copy_duplicate(self):
        out = run_node(MSEL_PROBE, str(ROOT / "static/js/canvas-multi-select.js"))
        self.assertEqual(out["shiftSel"], ["b", "a"], "Shift 点选增减")
        self.assertEqual(sorted(out["unionSel"]), ["a", "b", "c"], "Shift 框选与已有选区并集")
        dup = out["dup"]
        self.assertEqual(dup["nodes"], 6, "Ctrl+D 复制全部 3 个选中")
        self.assertEqual(dup["conns"], 4, "内部连线 2 条跟着复制并重映射")
        self.assertEqual(len(set(dup["cloneIds"])), 3, "副本新 id 互不撞")
        self.assertTrue(set(dup["cloneIds"]).isdisjoint({"a", "b", "c"}))
        self.assertEqual(dup["cloneAX"], 36, "落点偏移 36，不与原节点完全重叠")
        self.assertEqual(sorted(dup["selAfter"]), sorted(dup["cloneIds"]), "复制完选中副本")
        self.assertEqual(dup["groups"], 3, "完整包含的分组复制成新组，只含一半的不跟")
        clip = out["clip"]
        self.assertEqual(clip["nodes"], 3, "Ctrl+C 复制全部选中到节点剪贴板")
        self.assertEqual(clip["conns"], 2)
        self.assertTrue(clip["fetched"], "剪贴板双写服务端（基线同格式）")
        self.assertEqual(out["singleDup"]["added"], 1, "无多选时 Ctrl+D 复制单选")
        self.assertEqual(len(out["singleDup"]["sel"]), 1)


@unittest.skipUnless(shutil.which("node"), "需要 Node")
class AlignDistributeTests(unittest.TestCase):
    def test_plans(self):
        out = run_node(LAYOUT_PROBE, str(ROOT / "static/js/canvas-layout-tidy.js"))
        self.assertEqual(out["left"], [0, 0])
        self.assertEqual(out["center"], [150, 50])   # 包围盒 0..400，中线 200，宽 100/300
        self.assertEqual(out["right"], [300, 100])
        self.assertEqual(out["top"], [0, 0])
        self.assertEqual(out["middle"], [75, 50])    # 包围盒 0..200，中线 100，高 50/100
        self.assertEqual(out["bottom"], [150, 100])
        self.assertEqual(out["distX"], [0, 250, 500], "等间隙：首尾不动，中间匀分")
        self.assertEqual(out["distY"], [0, 250, 500])
        self.assertEqual(out["distTwo"], [], "2 个不分布（≥3 才分布）")
        self.assertEqual(out["alignOne"], [], "1 个不对齐")
        self.assertEqual(out["movedX"], 0, "alignSelection 真落位")


MSEL_PROBE = r"""
const vm = require('vm'), fs = require('fs'), assert = require('node:assert/strict');
const code = fs.readFileSync(process.argv[1], 'utf8');
const noop = function () {};
const docL = {}, winL = {};
const rects = { a: [0, 0, 100, 60], b: [200, 0, 300, 60], c: [400, 0, 500, 60] };
function mkEl(id) {
  return { dataset: { id: id }, style: {}, hidden: false, className: '', textContent: '',
    classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
    getBoundingClientRect: function () {
      const r = rects[id] || [0, 0, 100, 60];
      return { left: r[0], top: r[1], right: r[2], bottom: r[3],
               width: r[2] - r[0], height: r[3] - r[1] }; },
    closest: function (sel) { return sel === '.h3-node' ? this : null; },
    contains: () => true, appendChild: noop, setAttribute: noop, addEventListener: noop };
}
const els = { a: mkEl('a'), b: mkEl('b'), c: mkEl('c') };
const board = { contains: () => true, closest: () => null,
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }) };
const doc = { readyState: 'loading',
  getElementById: function (id) {
    if (id === 'board') return board;
    if (id.indexOf('n_') === 0) return els[id.slice(2)] || mkEl(id.slice(2));
    return null; },
  querySelectorAll: (sel) => sel === '.h3-node' ? [els.a, els.b, els.c] : [],
  addEventListener: (t, fn) => { (docL[t] = docL[t] || []).push(fn); },
  createElement: () => mkEl('tmp'),
  body: { appendChild: noop }, head: { appendChild: noop }, activeElement: null };
function CustomEvent(type, opts) { this.type = type; this.detail = opts && opts.detail; }
const state = {
  nodes: [
    { id: 'a', type: 'image', x: 0, y: 0, w: 100, h: 60, images: [{ url: '/a.png' }] },
    { id: 'b', type: 'image', x: 400, y: 0, w: 100, h: 60, images: [{ url: '/b.png' }] },
    { id: 'c', type: 'prompt', x: 800, y: 0, w: 100, h: 60, text: 'hi' }],
  connections: [
    { id: 'c1', from: 'a', to: 'b' }, { id: 'c2', from: 'b', to: 'c' }],
  view: { x: 0, y: 0, s: 1 }, selId: '',
  canvas: { settings: { canvasGroups: [
    { id: 'grp1', name: '组', color: '#fff', nodeIds: ['a', 'b'] },
    { id: 'grp2', name: '半组', color: '#000', nodeIds: ['a', 'zzz'] }] } } };
let clipBox = null, fetched = false;
const sandbox = { console, document: doc, CustomEvent,
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop,
  localStorage: { setItem: (k, v) => { assert.equal(k, 'h3.nodeClipboard'); clipBox = JSON.parse(v); } },
  fetch: (url) => { fetched = url === '/api/clipboard'; return Promise.resolve({}); },
  getSelection: () => '',
  __h3: { state, render: noop, renderWires: noop, scheduleSave: noop, toast: noop } };
sandbox.window = sandbox;
sandbox.addEventListener = (t, fn) => { (winL[t] = winL[t] || []).push(fn); };
sandbox.dispatchEvent = (e) => { (winL[e.type] || []).forEach((fn) => fn(e)); return true; };
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'canvas-multi-select.js' });
(docL.DOMContentLoaded || []).forEach((fn) => fn());
function ev(target, mods, x, y) {
  return Object.assign({ target, button: 0, ctrlKey: false, metaKey: false, shiftKey: false,
    clientX: x || 10, clientY: y || 10, preventDefault: noop, stopPropagation: noop }, mods || {});
}
function click(target, mods) {
  (docL.mousedown || []).forEach((fn) => fn(ev(target, mods)));
  (winL.mouseup || []).forEach((fn) => fn(ev(target, mods)));
}
function key(k, mods) {
  (docL.keydown || []).forEach((fn) => fn(Object.assign(
    { key: k, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
      preventDefault: noop, stopPropagation: noop }, mods || {})));
}
/* Shift 点选增减 */
click(els.a, { shiftKey: true });
click(els.b, { shiftKey: true });
click(els.a, { shiftKey: true });          // 再点一次减掉
click(els.a, { metaKey: true });           // Cmd 点选加回
const shiftSel = sandbox.__msel.selection();
/* Shift 框选只圈 c，应与已有 {a,b} 并集 */
(docL.mousedown || []).forEach((fn) => fn(ev(board, { shiftKey: true }, 390, 5)));
(winL.mousemove || []).forEach((fn) => fn(ev(board, { shiftKey: true }, 510, 55)));
(winL.mouseup || []).forEach((fn) => fn(ev(board, { shiftKey: true }, 510, 55)));
const unionSel = sandbox.__msel.selection();
/* Ctrl+D 原地复制全部选中 */
key('d');
const cloneIds = sandbox.__msel.selection();
const cloneA = state.nodes.find((n) => n.type === 'image' && n.id !== 'a' && n.id !== 'b'
  && Math.abs(n.x - 36) < 400 && n.images && n.images[0].url === '/a.png');
const groups = state.canvas.settings.canvasGroups;
const newGroup = groups.find((g) => g.id !== 'grp1' && g.id !== 'grp2');
assert.ok(newGroup, '完整包含的分组要复制成新组');
assert.equal(newGroup.nodeIds.length, 2);
newGroup.nodeIds.forEach((id) => assert.ok(cloneIds.includes(id), '新组成员是副本 id'));
const dup = { nodes: state.nodes.length, conns: state.connections.length,
  cloneIds, cloneAX: cloneA && cloneA.x, selAfter: cloneIds.slice(),
  groups: groups.length, newGroupMembers: newGroup.nodeIds.slice() };
/* Ctrl+C 复制全部选中（当前选中的副本）到节点剪贴板 */
key('c');
const clip = { nodes: clipBox.nodes.length, conns: clipBox.connections.length, fetched };
/* 无多选时 Ctrl+D 复制基线单选 */
sandbox.__msel.clear();
state.selId = 'a';
const before = state.nodes.length;
key('d');
const singleDup = { added: state.nodes.length - before, sel: sandbox.__msel.selection() };
console.log(JSON.stringify({ shiftSel, unionSel, dup, clip, singleDup }));
"""

LAYOUT_PROBE = r"""
const vm = require('vm'), fs = require('fs');
const code = fs.readFileSync(process.argv[1], 'utf8');
const noop = function () {};
const state = { nodes: [
  { id: 'n1', type: 'image', x: 0, y: 0, w: 100, h: 50 },
  { id: 'n2', type: 'image', x: 300, y: 200, w: 100, h: 50 }],
  connections: [], canvas: { settings: {} } };
const sandbox = { console, setTimeout, clearTimeout, setInterval: () => 0,
  MutationObserver: class { observe() {} disconnect() {} },
  document: { readyState: 'complete', querySelector: () => null, body: {},
    addEventListener: noop, createElement: () => ({ style: {}, setAttribute: noop }) },
  __h3: { state, loadUiSpec: noop, renderWires: noop, scheduleSave: noop },
  __ab: { renderNodeLocal: noop }, __mt: { toast: noop } };
sandbox.window = sandbox;
sandbox.addEventListener = noop;
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'canvas-layout-tidy.js' });
const lt = sandbox.__ltidy;
const items = [
  { id: 'a', x: 0, y: 0, w: 100, h: 50 },
  { id: 'b', x: 100, y: 100, w: 300, h: 100 }];
const xs = (plan) => plan.map((p) => p.x), ys = (plan) => plan.map((p) => p.y);
const row = [
  { id: 'a', x: 0, y: 0, w: 100, h: 50 },
  { id: 'b', x: 150, y: 9, w: 100, h: 50 },
  { id: 'c', x: 500, y: 3, w: 100, h: 50 }];
const col = row.map((it) => ({ id: it.id, x: it.y, y: it.x, w: 50, h: 100 }));
lt.alignSelection(['n1', 'n2'], 'left');
console.log(JSON.stringify({
  left: xs(lt.alignPlan(items, 'left')), center: xs(lt.alignPlan(items, 'center')),
  right: xs(lt.alignPlan(items, 'right')), top: ys(lt.alignPlan(items, 'top')),
  middle: ys(lt.alignPlan(items, 'middle')), bottom: ys(lt.alignPlan(items, 'bottom')),
  distX: xs(lt.distributePlan(row, 'x')), distY: ys(lt.distributePlan(col, 'y')),
  distTwo: lt.distributePlan(row.slice(0, 2), 'x'),
  alignOne: lt.alignPlan(items.slice(0, 1), 'left'),
  movedX: state.nodes[1].x }));
"""

COMPARE_PROBE = r"""
const vm = require('vm'), fs = require('fs');
const code = fs.readFileSync(process.argv[1], 'utf8');
const noop = function () {};
const winL = {};
const state = { nodes: [
  { id: 'a', type: 'image', x: 0, y: 0, finalUrl: '/a.png', images: [] },
  { id: 'b', type: 'image', x: 400, y: 0, finalUrl: '/b.png', images: [] }],
  connections: [] };
const sandbox = { console, setTimeout, clearTimeout,
  document: { readyState: 'complete', querySelector: () => null,
    getElementById: () => null, addEventListener: noop,
    createElement: () => ({ style: {}, setAttribute: noop, classList: { toggle: noop } }),
    head: { appendChild: noop }, body: { appendChild: noop } },
  __h3: { state, toast: noop },
  __msel: { selection: () => ['a', 'b'] } };
sandbox.window = sandbox;
sandbox.addEventListener = (t, fn) => { (winL[t] = winL[t] || []).push(fn); };
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'canvas-img-compare.js' });
(winL['msel:change'] || []).forEach((fn) => fn({ detail: { ids: ['a', 'b'], multi: true } }));
console.log(JSON.stringify({
  pair: (sandbox.__cmp2.pair() || []).length,
  openAfterSelect: sandbox.__cmp2.isOpen() }));
"""


class SeedFromSingleTests(unittest.TestCase):
    def test_shift_click_seeds_baseline_single_selection(self):
        js = (ROOT / "static/js/canvas-multi-select.js").read_text(encoding="utf-8")
        self.assertIn("function seedFromSingle()", js)
        self.assertIn("seedFromSingle();\n    if (selected.has(id)", js)


MULTI_PLUS_PROBE = r"""
const vm = require('vm'), fs = require('fs'), path = require('path');
const code = fs.readFileSync(process.argv[1], 'utf8');
function mkEl(tag) {
  const cls = new Set();
  return {
    tagName: tag, dataset: {}, type: '', className: '', hidden: false, title: '', innerHTML: '', textContent: '',
    offsetWidth: 180, offsetHeight: 160, _x: 0, _y: 0, children: [], _l: {},
    /* 2026-12-27：隐藏节点（导演台收起子段 lfd-child-hidden）不再画多选预览线。
       桩默认可见；置 el._hidden=true 模拟 display:none（getClientRects 为空）。 */
    _hidden: false,
    getClientRects() {
      return this._hidden ? [] : [{ left: this._x, top: this._y, width: this.offsetWidth, height: this.offsetHeight }];
    },
    style: { left: '', top: '', outline: '', _v: {},
      setProperty(k, v) { this._v[k] = v; },
      getPropertyValue(k) { return this._v[k] || ''; } },
    classList: {
      add(c) { cls.add(c); }, remove(c) { cls.delete(c); },
      toggle(c, on) { if (on) cls.add(c); else cls.delete(c); },
      contains(c) { return cls.has(c); }
    },
    setAttribute() {}, getAttribute() { return null; },
    addEventListener(t, fn) { (this._l[t] = this._l[t] || []).push(fn); },
    appendChild(c) { this.children.push(c); return c; },
    contains(t) { return t === this || this.children.indexOf(t) >= 0; },
    closest(sel) {
      if (sel.indexOf('.h3-node') >= 0 && this.dataset && this.dataset.id) return this;
      return null;
    },
    querySelector() { return null; },
    getBoundingClientRect() {
      return { left: this._x, top: this._y, width: this.offsetWidth, height: this.offsetHeight,
               right: this._x + this.offsetWidth, bottom: this._y + this.offsetHeight };
    }
  };
}
function mkNodeEl(id, x, y) {
  const el = mkEl('div');
  el._x = x; el._y = y; el.offsetWidth = 300; el.offsetHeight = 200;
  el.dataset.id = id;
  return el;
}
const els = { n1: mkNodeEl('n1', 100, 100), n2: mkNodeEl('n2', 100, 360), n3: mkNodeEl('n3', 700, 220) };
const board = mkEl('div');
board.offsetWidth = 1500; board.offsetHeight = 900;
const nodeLayer = mkEl('div');
let hitAt = null;
const winL = {};
const doc = {
  readyState: 'complete',
  documentElement: { getAttribute: () => null },
  body: mkEl('body'), head: mkEl('head'),
  createElement: (t) => mkEl(t),
  elementFromPoint: () => hitAt,
  getElementById(id) {
    if (id === 'board') return board;
    if (id === 'nodeLayer') return nodeLayer;
    if (id.indexOf('n_') === 0) return els[id.slice(2)] || null;
    return null;
  },
  querySelector: () => null,
  addEventListener() {}
};
const state = {
  canvas: { id: 'c1' }, view: { x: 0, y: 0, s: 1 }, selId: '', connections: [],
  nodes: [
    { id: 'n1', type: 'image', nodeKind: 'asset', x: 100, y: 100, w: 300, h: 200, images: [{ url: '/a.png', kind: 'image' }] },
    { id: 'n2', type: 'image', nodeKind: 'asset', x: 100, y: 360, w: 300, h: 200, images: [{ url: '/b.png', kind: 'image' }] },
    { id: 'n3', type: 'minimax', title: '视频节点·C02', x: 700, y: 220, w: 300, h: 200, images: [] }
  ]
};
let sel = ['n2', 'n1'];
const toasts = [];
let wires = 0, saves = 0;
const sandbox = {
  console, document: doc, Date, Math, Array, String, Number, JSON, Object, Set, Uint8Array,
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
  innerWidth: 1600, innerHeight: 900,
  crypto: { randomUUID: () => 'uuid-1111' },
  __h3: {
    state, render: () => {}, applyView: () => {},
    renderWires: () => { wires += 1; }, scheduleSave: () => { saves += 1; },
    toast: (m, err) => { toasts.push([m, !!err]); }
  },
  __msel: { selection: () => sel.slice(), clear: () => { sel = []; } },
  __ab: {
    nodeFinalUrl: (n) => (n.images && n.images[0] && n.images[0].url) || '',
    linkReason: (s, from, to) => {
      if (from === to) return '不能连到自己';
      if (s.connections.some(c => c.from === from && c.to === to)) return '这两个节点已经连过';
      return '';
    },
    connectBridge: (s, from, to) => { s.connections.push({ id: 'c_' + s.connections.length, from, to }); },
    addImageGenNode: (s, at) => {
      const n = { id: 'made_i', type: 'image', x: at.x, y: at.y, w: 320, h: 200 };
      s.nodes.push(n); return n;
    },
    addVideoNode: (s, at) => {
      const n = { id: 'made_v', type: 'minimax', x: at.x, y: at.y, w: 320, h: 200 };
      s.nodes.push(n); return n;
    },
    commit: (s, n) => { s.selId = n.id; }
  }
};
sandbox.window = sandbox;
sandbox.addEventListener = (t, fn) => { (winL[t] = winL[t] || []).push(fn); };
sandbox.removeEventListener = (t, fn) => {
  if (!winL[t]) return;
  winL[t] = winL[t].filter(x => x !== fn);
};
vm.createContext(sandbox);
const libDir = path.join(path.dirname(process.argv[1]), 'lib');
for (const f of fs.readdirSync(libDir)) {
  vm.runInContext(fs.readFileSync(path.join(libDir, f), 'utf8'), sandbox);
}
vm.runInContext(code, sandbox, { filename: 'canvas-multi-plus.js' });

function fireWin(t, ev) { (winL[t] || []).slice().forEach(fn => fn(ev)); }

(async () => {
  sandbox.__mp.sync();
  const btn = doc.body.children.find(c => c.className === 'mp-plus');
  btn._x = 430; btn._y = 316; btn.offsetWidth = 28; btn.offsetHeight = 28;

  // 1. Short click opens menu with "连到已有节点…"
  (btn._l.pointerdown || []).forEach(fn => fn({ button: 0, clientX: 444, clientY: 330, preventDefault() {}, stopPropagation() {} }));
  fireWin('pointerup', { clientX: 445, clientY: 330 });
  const menuEl = doc.body.children.find(c => c.className === 'mp-menu');
  const menuHasLink = menuEl.innerHTML.indexOf('data-mp-link="1"') >= 0;
  sandbox.__mp.close();

  // 2. Drag onto target node n3 -> batch connects n1 & n2 (sorted) to n3
  hitAt = els.n3;
  (btn._l.pointerdown || []).forEach(fn => fn({ button: 0, clientX: 444, clientY: 330, preventDefault() {}, stopPropagation() {} }));
  fireWin('pointermove', { clientX: 760, clientY: 280, buttons: 1 });
  const draggingOnMove = sandbox.__mp.dragging();
  const targetHighlighted = els.n3.classList.contains('ab-connect-target');
  fireWin('pointerup', { clientX: 760, clientY: 280 });
  const connsAfterDrag = state.connections.map(c => [c.from, c.to]);
  const draggingAfterUp = sandbox.__mp.dragging();

  // 3. Drag onto selected node n1 -> rejected, no menu opened
  hitAt = els.n1;
  (btn._l.pointerdown || []).forEach(fn => fn({ button: 0, clientX: 444, clientY: 330, preventDefault() {}, stopPropagation() {} }));
  fireWin('pointermove', { clientX: 200, clientY: 180, buttons: 1 });
  fireWin('pointerup', { clientX: 200, clientY: 180 });
  const menuAfterSelf = sandbox.__mp.menuOpen();
  const selfToast = toasts[toasts.length - 1];

  // 4. Drag onto blank canvas -> opens menu at drop point; creating places node at drop point
  hitAt = null;
  (btn._l.pointerdown || []).forEach(fn => fn({ button: 0, clientX: 444, clientY: 330, preventDefault() {}, stopPropagation() {} }));
  fireWin('pointermove', { clientX: 920, clientY: 420, buttons: 1 });
  fireWin('pointerup', { clientX: 920, clientY: 420 });
  const dropMenuOpen = sandbox.__mp.menuOpen();
  const dropMenuLeft = parseFloat(menuEl.style.left);
  const made = await sandbox.__mp.create('video', { x: 920, y: 420 });
  const dropConns = state.connections.filter(c => c.to === 'made_v').map(c => [c.from, c.to]);

  // 5. Escape cancels drag cleanly
  sel = ['n1', 'n2'];
  sandbox.__mp.sync();
  (btn._l.pointerdown || []).forEach(fn => fn({ button: 0, clientX: 444, clientY: 330, preventDefault() {}, stopPropagation() {} }));
  fireWin('pointermove', { clientX: 600, clientY: 330, buttons: 1 });
  const dragBeforeEsc = sandbox.__mp.dragging();
  fireWin('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  const dragAfterEsc = sandbox.__mp.dragging();

  // 6. 隐藏节点（导演台收起子段 lfd-child-hidden）不进预览连线,展开恢复
  sel = ['n1', 'n2'];
  sandbox.__mp.sync();
  const wiresBeforeHide = sandbox.__mp.decor().wires;
  els.n1._hidden = true;                    /* 同 display:none：getClientRects 为空 */
  sandbox.__mp.sync();
  const wiresWithHidden = sandbox.__mp.decor().wires;
  els.n1._hidden = false;
  sandbox.__mp.sync();
  const wiresAfterShow = sandbox.__mp.decor().wires;

  console.log(JSON.stringify({
    menuHasLink, draggingOnMove, targetHighlighted, draggingAfterUp,
    connsAfterDrag, menuAfterSelf, selfToast,
    dropMenuOpen, dropMenuLeft, madePos: made && { x: made.x, y: made.y }, dropConns,
    dragBeforeEsc, dragAfterEsc,
    wiresBeforeHide, wiresWithHidden, wiresAfterShow
  }));
})().catch((e) => { console.error(e); process.exit(1); });
"""


class MultiPlusDragAndLinkTests(unittest.TestCase):
    def test_static_contracts(self):
        js = read("static/js/canvas-multi-plus.js")
        css = read("static/css/canvas-multi-plus.css")
        for token in ("function startDrag", "function linkTo", "function evalTarget",
                      "function cancelDrag", 'data-mp-link="1"', "mp-ghost", "mp-connect-hint"):
            self.assertIn(token, js, token)
        for token in (".mp-ghost", ".mp-ghost-line.is-valid", ".mp-ghost-line.is-invalid",
                      ".mp-connect-hint", ".mp-menu-sep", ".mp-menu-link"):
            self.assertIn(token, css, token)

    def test_group_palette_distinct_from_single(self):
        """多选（组合）+ / 选区框 / 预览连线用独立配色，不再和单选 +（--h3-accent）一个样。"""
        css = read("static/css/canvas-multi-plus.css")
        js = read("static/js/canvas-multi-plus.js")
        self.assertIn("--mp-c:", css, "多选控件要有独立主色变量")
        for sel in (".mp-plus {", ".mp-frame {", ".mp-wires path {"):
            self.assertIn(sel, css, sel)
            block = css.split(sel, 1)[1].split("}", 1)[0]
            self.assertIn("var(--mp-c", block, sel + " 要使用多选主色")
            self.assertNotIn("--h3-accent", block, sel + " 不许再沿用单选强调色")
        plus_block = css.split(".mp-plus {", 1)[1].split("}", 1)[0]
        self.assertIn("background: var(--mp-c", plus_block, "多选 + 要是实心色，与单选空心蓝圈区分")
        self.assertNotIn("frameLabel.style.cssText", js, "标签样式归 CSS 的 .mp-frame-label 管")
        self.assertIn(".mp-frame-label {", css)
        self.assertIn('html[data-h3-theme="paper"]', css, "纸白主题要有可读的深色变体")
        self.assertIn('html[data-h3-theme="amber"]', css, "暖金主题要与金色 accent 拉开")

    @unittest.skipUnless(shutil.which("node"), "需要 Node")
    def test_click_drag_connect_and_drop_create(self):
        out = run_node(MULTI_PLUS_PROBE, str(ROOT / "static/js/canvas-multi-plus.js"))
        self.assertTrue(out["menuHasLink"], "点开多选 + 菜单里应有「连到已有节点…」入口")
        self.assertTrue(out["draggingOnMove"], "拖动超过 4px 应进入拖线态")
        self.assertTrue(out["targetHighlighted"], "悬停兼容目标节点应高亮目标")
        self.assertFalse(out["draggingAfterUp"], "松手后必须退出拖线态")
        self.assertEqual(out["connsAfterDrag"], [["n1", "n3"], ["n2", "n3"]],
                         "拖到目标节点松手应按从上到下顺序批量连线")
        self.assertFalse(out["menuAfterSelf"], "松手在不兼容节点上不许弹新建菜单")
        self.assertIn("节点已在当前选区中", out["selfToast"][0])
        self.assertTrue(out["dropMenuOpen"], "拖到空白松手应弹出新建菜单")
        self.assertGreater(out["dropMenuLeft"], 800, "拖到空白松手菜单应落在松手位置旁")
        self.assertEqual(out["madePos"], {"x": 920, "y": 320}, "拖到空白新建应落在松手世界坐标处")
        self.assertEqual(out["dropConns"], [["n1", "made_v"], ["n2", "made_v"]])
        self.assertTrue(out["dragBeforeEsc"])
        self.assertFalse(out["dragAfterEsc"], "Esc 必须干净取消拖线")
        # 隐藏节点（导演台收起子段）不画预览线；展开后自动回来（2026-12-27）
        self.assertEqual(out["wiresBeforeHide"], 2, "两个可见节点各一条预览线")
        self.assertEqual(out["wiresWithHidden"], 1, "隐藏节点不得再出预览线（线头悬在空白处）")
        self.assertEqual(out["wiresAfterShow"], 2, "节点恢复可见后预览线要回来")


class GroupHeadButtonTests(unittest.TestCase):
    """组头按钮（▶ 整组执行 / ✎ 改名 / ⤫ 解组 / 色点）点击回归。

    2026-12-20 用户实测：点组头 ⤫ 解组毫无反应、分组还在。根因是 onClick 第一个
    分支把 '.grp-head [data-g]' 也收进多选浮条的选择器，组头按钮落进去后
    act=undefined 直接 return，下面真正处理 data-g 的分支永远到不了。
    """

    def test_head_buttons_not_swallowed_by_bar_branch(self):
        js = read("static/js/canvas-groups.js")
        on_click = js.split("function onClick(e)", 1)[1]
        bar_part = on_click.split("var btn =", 1)[0]
        # 去注释，只看真正执行的选择器代码
        import re as _re
        bar_code = _re.sub(r"/\*[\s\S]*?\*/", "", bar_part)
        self.assertIn("closest('.grp-bar [data-a]')", bar_code,
                      "浮条分支只认 .grp-bar [data-a]")
        self.assertNotIn("[data-g]", bar_code,
                         "组头 [data-g] 不许被浮条分支截胡（会直接 return，按钮全死）")
        self.assertIn("what === 'ungroup'", on_click, "组头解组分支必须还在")
        self.assertIn("what === 'run'", on_click)
        self.assertIn("what === 'rename'", on_click)
        self.assertIn("what === 'color'", on_click)


if __name__ == "__main__":
    unittest.main(verbosity=2)
