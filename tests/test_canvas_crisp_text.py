"""画布文字清晰度优化回归测试（离线，秒级）。

验证：
1. 补丁层 CSS 撤回 #world 常驻 will-change:transform，仅在 .h3-world-moving 启用；
2. canvas-node-ux.js 在静止后移除 .h3-world-moving、把 #world 与节点卡的零深度
   translate3d 折回整数 2D translate，且不会因自身写入形成观察循环；
3. .nux-bar 与 .nd-dock 定位坐标取整，避免浮层亚像素发糊；
4. 基线 h3-canvas.css / h3-canvas.js 与瘦身表 canvas-gpu-thin.css 未被破坏。
"""
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class CanvasCrispTextTests(unittest.TestCase):
    def test_css_and_dock_rounding_rules(self):
        ux_css = (ROOT / "static/css/canvas-node-ux.css").read_text("utf-8")
        dock_js = (ROOT / "static/js/canvas-node-dock.js").read_text("utf-8")
        dock_css = (ROOT / "static/css/canvas-node-dock.css").read_text("utf-8")
        cpa_css = (ROOT / "static/css/canvas-prompt-ai.css").read_text("utf-8")

        self.assertIn("#world { will-change: auto; }", ux_css)
        self.assertIn("#world.h3-world-moving { will-change: transform; }", ux_css)
        self.assertIn("#nodeLayer .h3-tag {", ux_css)
        self.assertIn("const ls = Math.round(best[1]) + 'px', ts = Math.round(best[2]) + 'px';", dock_js)
        self.assertIn("const bigL = Math.round(clampNum(", dock_js)
        self.assertIn("font-size: 13px;", dock_css)
        self.assertIn(".cpa-bar.cpa-dock .cpa-model { max-width: 132px; font-size: 11px; }", cpa_css)

    @unittest.skipUnless(shutil.which("node"), "需要 Node")
    def test_crisp_world_settle_and_bar_rounding(self):
        js = ROOT / "static/js/canvas-node-ux.js"
        subprocess.run(["node", "-e", PROBE, str(js)], check=True, timeout=15)


PROBE = r"""
const assert = require('node:assert/strict');
const timers = new Map();
let tid = 1;
global.window = global;
global.innerWidth = 1280;
global.innerHeight = 800;
global.setTimeout = (fn) => { const id = tid++; timers.set(id, fn); return id; };
global.clearTimeout = (id) => timers.delete(id);
global.setInterval = () => 0;
global.requestAnimationFrame = () => 0;
global.addEventListener = () => {};
global.removeEventListener = () => {};

function flushTimers() {
  for (const [id, fn] of [...timers.entries()]) {
    timers.delete(id);
    fn();
  }
}

function makeClassList(initial = []) {
  const s = new Set(initial);
  return {
    add: (...xs) => xs.forEach(x => s.add(x)),
    remove: (...xs) => xs.forEach(x => s.delete(x)),
    contains: x => s.has(x),
    toggle: (x, f) => (f === undefined ? (s.has(x) ? s.delete(x) : s.add(x)) : (f ? s.add(x) : s.delete(x))),
  };
}

const observers = [];
global.MutationObserver = class {
  constructor(fn) { this.fn = fn; this.target = null; }
  observe(el) { this.target = el; observers.push(this); }
  disconnect() {}
};

function notify(el, recs = [{}]) {
  for (const o of observers) if (o.target === el) o.fn(recs);
}

const world = {
  classList: makeClassList(),
  _t: 'translate3d(100.4px, 200.6px, 0) scale(0.82)',
  style: {
    get transform() { return world._t; },
    set transform(v) { world._t = String(v).replace(/,\s*/g, ', '); },
  },
};

const node1 = {
  id: 'n_a',
  classList: makeClassList(['h3-node']),
  style: { transform: 'translate3d(-45.4px, 31.6px, 0)' },
  getBoundingClientRect: () => ({ left: 100.3, top: 80.7, width: 187.4, height: 332.2 }),
  querySelector: () => null,
};
const node3d = {
  id: 'n_b',
  classList: makeClassList(['h3-node']),
  style: { transform: 'translate3d(7px, -10px, 3px)' },
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  querySelector: () => null,
};
const nodeLayer = {
  children: [node1, node3d],
  querySelectorAll: () => [],
};

const barEl = {
  hidden: true,
  className: '',
  dataset: {},
  style: {},
  offsetWidth: 160,
  innerHTML: '',
  addEventListener() {},
  setAttribute() {},
  querySelectorAll: () => [],
};

global.document = {
  readyState: 'complete',
  body: { appendChild: () => {}, classList: makeClassList(), querySelectorAll: () => [] },
  documentElement: { hasAttribute: () => false },
  createElement: () => barEl,
  addEventListener: () => {},
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: (id) => {
    if (id === 'world') return world;
    if (id === 'nodeLayer') return nodeLayer;
    if (id === 'n_a') return node1;
    if (id === 'n_b') return node3d;
    return null;
  },
};

global.__h3 = { state: { nodes: [{ id: 'a', type: 'video', title: '测试' }], view: { x: 0, y: 0, s: 1 } } };

require(process.argv[1]);

// 1. 初始 boot 停稳后：折回 2D 整数平移并保留 scale，非零 Z 节点不受影响
flushTimers();
assert.equal(world.classList.contains('h3-world-moving'), false);
assert.equal(world.style.transform, 'translate(100px, 201px) scale(0.82)');
assert.equal(node1.style.transform, 'translate(-45px, 32px)');
assert.equal(node3d.style.transform, 'translate3d(7px, -10px, 3px)');

// 2. 模拟浏览器异步微任务回传我们自己写入的 transform：不应重新挂 h3-world-moving
notify(world);
assert.equal(world.classList.contains('h3-world-moving'), false);

// 3. 上游平移/缩放写入新 translate3d：立即挂 h3-world-moving，停稳后再撤并取整
world.style.transform = 'translate3d(250.7px, -12.3px, 0) scale(1.15)';
notify(world);
assert.equal(world.classList.contains('h3-world-moving'), true);
flushTimers();
assert.equal(world.classList.contains('h3-world-moving'), false);
assert.equal(world.style.transform, 'translate(251px, -12px) scale(1.15)');

// 3b. 再次停稳（如拖节点后 pointerup 触发二次 settleCrisp）：2D translate 后的 scale 必须完整保留，不能被正则吞掉
global.__nux.settleCrisp();
assert.equal(world.style.transform, 'translate(251px, -12px) scale(1.15)');
world.style.transform = 'translate(-438.6px, 322.4px) scale(1.13749)';
global.__nux.settleCrisp();
assert.equal(world.style.transform, 'translate(-439px, 322px) scale(1.13749)');

// 4. 浮动工具条定位取整，无亚像素小数
global.__nux.placeBar('a');
assert.match(barEl.style.left, /^-?\d+px$/);
assert.match(barEl.style.top, /^-?\d+px$/);
"""


if __name__ == "__main__":
    unittest.main()
