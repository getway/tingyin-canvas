# -*- coding: utf-8 -*-
"""复制节点：可选「仅选中 / 连同上游依赖」，运行中任务随副本接续 + 生成占位不撑歪比例框。

覆盖 2026-12-28 三个用户反馈里的两个半：
1. 复制粘贴重复整份资产卡 → canvas-clip-deps.js 复制前问一档（仅选中 / 连同全部上游依赖）。
2. 复制运行中的节点粘贴后任务丢了 → 剪贴板带 _clipTask，afterPaste 接回同一条任务
   （基线生成任务走 __h3.resumePendingTasks(新id)，派生命中走 __mt.trackPending）。
3. 首次点生成框变方 → canvas-media-fit.js 的产物判定不再把 .ui-gen-ph/.cgp-layer/.cc-preview
   装饰层里的 img/video 当作产物（ratioOf / collect / decorate / syncRatioTag 同一份 prodMedia）。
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


def run_node(script: str, *args: str) -> str:
    proc = subprocess.run(
        ["node", "-e", script, *args],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    return proc.stdout


class ClipDepsStaticTests(unittest.TestCase):
    def test_patch_is_wired(self):
        html = read("static/h3.html")
        self.assertIn('src="/static/js/canvas-clip-deps.js"', html,
                      "h3.html 没引入 canvas-clip-deps.js")
        self.assertIn('src="/static/js/canvas-clip-deps.js" defer', html)
        self.assertNotIn("?v=", html.split("canvas-clip-deps.js")[0][-120:],
                         "版本串交给服务端注入（R16）")
        msel = read("static/js/canvas-multi-select.js")
        self.assertIn("window.__clipDeps.copy(ids)", msel,
                      "多选 Ctrl+C 没走「可选依赖」的复制入口")
        js = read("static/js/canvas-clip-deps.js")
        for token in ("window.siteChoose", "_clipTask", "afterPaste",
                      "resumePendingTasks", "trackPending", "'仅复制选中的 '",
                      "'连同全部依赖节点"):
            self.assertIn(token, js, "canvas-clip-deps.js 缺 " + token)

    def test_baseline_hooks_are_in_shards(self):
        """§7.1 第 16 处：三处基线偏移写进了分片（源码）而不是只改拼出来的成品。"""
        ctx = read("static/js/h3-canvas/08-context-undo.js")
        self.assertIn("'_clipTask'", ctx, "clipboardPayload 没剥 _clipTask")
        clip = ctx[ctx.index("function copyNode(id)"):ctx.index("async function pasteNodeAt")]
        self.assertIn("window.__clipDeps", clip, "copyNode 没接补丁层复制入口")
        paste = ctx[ctx.index("async function pasteNodeAt"):ctx.index("window.addEventListener('focus'")]
        self.assertIn("window.__clipDeps", paste, "pasteNodeAt 没接 afterPaste")
        self.assertIn("afterPaste(added, map, box)", paste)
        self.assertLess(paste.index("afterPaste(added, map, box)"),
                        paste.index("const rootNew = map.get(anchorId)"), "afterPaste 必须赶在选中/渲染前")
        gen = read("static/js/h3-canvas/11-gen.js")
        self.assertIn("async function resumePendingTasks(onlyId)", gen)
        self.assertIn("filter(([id]) => !onlyId || id === String(onlyId))", gen)
        self.assertIn("const startedAt = Number(meta && meta.startedAt) > 0", gen)
        self.assertIn("state.running[nodeId].startedAt = Number(info.startedAt)", gen)
        boot = read("static/js/h3-canvas/13-io-boot.js")
        for token in ("pendingOf:", "addPending, clearPending, resumePendingTasks"):
            self.assertIn(token, boot, "13-io-boot 没导出 " + token)
        built = read("static/js/h3-canvas.js")
        for token in ("'_clipTask'", "pendingOf:", "afterPaste(added, map, box)"):
            self.assertIn(token, built, "拼出来的 h3-canvas.js 没包含偏移（先跑 baseline_split.py --build）")


CLIP_PROBE = r"""
const fs = require('fs');
const code = fs.readFileSync(process.argv[1], 'utf8');
const nodes = [
  { id: 'p', type: 'prompt', title: '提示词', x: 0, y: 0, text: 'hello' },
  { id: 'a', type: 'image', title: '底图', x: 200, y: 0, images: [{ url: '/a.png' }] },
  { id: 'v', type: 'minimax', title: '视频', x: 400, y: 0, aspectRatio: '16:9',
    images: [], pending: { label: '插帧', t0: 1, taskId: 'nope' } },
  { id: 'z', type: 'image', title: '孤立图', x: 600, y: 0, images: [{ url: '/z.png' }] }
];
const connections = [
  { id: 'c1', from: 'p', to: 'a' }, { id: 'c2', from: 'a', to: 'v' }
];
const state = { nodes, connections, running: {}, canvas: { id: 'c1' } };
const calls = [];
const pendingRows = {
  v: { taskId: 'task-v', startedAt: 5000, prompt: 'hi', seed: 7, kind: 'video' }
};
const win = {};
const store = {};
global.window = win;
global.localStorage = {
  setItem(k, v) { store[k] = v; },
  getItem(k) { return store[k] === undefined ? null : store[k]; }
};
const puts = [];
global.fetch = function (url, init) {
  puts.push({ url, body: init && init.body });
  return Promise.resolve({ ok: true });
};
new Function(code)();

win.__h3 = {
  state,
  nodeById(id) { return nodes.filter(n => n.id === id)[0] || null; },
  nodeTitle(n) { return n.title || n.type; },
  toast(msg) { calls.push(['toast', msg]); },
  pendingOf(id) { return pendingRows[id] || null; },
  addPending(id, taskId, meta) { calls.push(['addPending', id, taskId, meta]); },
  setRunning(id, on) {
    calls.push(['setRunning', id, on]);
    if (on) state.running[id] = { startedAt: Date.now() };
    else delete state.running[id];
  },
  resumePendingTasks(id) { calls.push(['resumePendingTasks', id]); return Promise.resolve(); },
  scheduleSave() { calls.push(['scheduleSave']); }
};
const choices = [];
let nextIdx = 0;
win.siteChoose = function (opts) {
  choices.push(opts);
  const idx = nextIdx;
  nextIdx = null;
  return Promise.resolve(idx);
};
function box() {
  const raw = store['h3.nodeClipboard'];
  return raw ? JSON.parse(raw) : null;
}
const wait = () => new Promise(r => setTimeout(r, 0));
(async () => {
  const cd = win.__clipDeps;
  if (!cd || typeof cd.copy !== 'function') throw new Error('__clipDeps.copy 没导出');

  // 闭包：v ← a ← p
  const closure = cd.closureOf(['v']);
  if (closure.join(',') !== 'a,p') throw new Error('上游闭包不对：' + closure.join(','));

  // A) 默认档（index 0）：仅选中 v —— 不带资产卡，任务随行
  nextIdx = 0;
  if (cd.copy(['v']) !== true) throw new Error('copy 应返回真表示已接管');
  await wait();
  if (choices.length !== 1) throw new Error('有上游依赖时应弹一次选择');
  if (choices[0].items.length !== 2) throw new Error('选择项应为「仅选中 / 连同依赖」两档');
  if (!/仅复制选中的 1 个节点/.test(choices[0].items[0].label)) throw new Error('第一档文案不对');
  if (!/共 3 个/.test(choices[0].items[1].label)) throw new Error('第二档要报出总节点数：' + choices[0].items[1].label);
  if (choices[0].note.indexOf('底图') < 0) throw new Error('note 没列出上游节点名：' + choices[0].note);
  let b = box();
  if (!b || b.nodes.length !== 1 || b.nodes[0].id !== 'v') throw new Error('仅选中却带上了上游节点');
  if (b.connections.length !== 0) throw new Error('仅选中不该带连线');
  if (b.anchor !== 'v') throw new Error('anchor 应是选中的 v');
  const nv = b.nodes[0];
  if (!nv._clipTask || nv._clipTask.kind !== 'base') throw new Error('运行中节点没带 _clipTask');
  if (nv._clipTask.row.taskId !== 'task-v' || nv._clipTask.row.startedAt !== 5000) throw new Error('待接记录抄错');
  for (const k of ['pending', 'running', 'taskId', 'progress', 'error', '_pending']) {
    if (k in nv) throw new Error('剪贴板节点残留运行期字段 ' + k);
  }
  if (!puts.some(p => p.url === '/api/clipboard' && p.body)) throw new Error('没双写服务端剪贴板副本');
  if (choices[0].title !== '复制节点') throw new Error('弹窗标题不对');

  // B) 选「连同全部依赖」：v + a + p 与两条连线
  nextIdx = 1;
  cd.copy(['v']);
  await wait();
  b = box();
  if (b.nodes.length !== 3) throw new Error('连同依赖应复制 3 个节点，实得 ' + b.nodes.length);
  if (b.connections.length !== 2) throw new Error('内部连线应带 2 条，实得 ' + b.connections.length);
  if (b.nodes[0].id !== 'v') throw new Error('选中节点应排在前面（anchor 对齐用）');
  const ids = b.nodes.map(n => n.id).sort().join(',');
  if (ids !== 'a,p,v') throw new Error('依赖集合不对：' + ids);

  // C) 取消：不写剪贴板
  const before = store['h3.nodeClipboard'];
  nextIdx = null;
  cd.copy(['v']);
  await wait();
  if (store['h3.nodeClipboard'] !== before) throw new Error('取消复制却改了剪贴板');

  // D) 没有上游依赖：不弹窗，直接写（同步完成）
  const askCount = choices.length;
  if (cd.copy(['z']) !== true) throw new Error('无依赖时 copy 也应接管');
  if (choices.length !== askCount) throw new Error('无上游依赖不该弹选择框');
  b = box();
  if (b.nodes.length !== 1 || b.nodes[0].id !== 'z') throw new Error('单节点直接复制失败');
  if (b.connections.length !== 0) throw new Error('单节点复制不该有连线');

  // E) afterPaste：基线生成任务接回副本（时钟按原任务 startedAt）
  const added = [{ id: 'new-b', type: 'image' }];
  const map = new Map([['old-b', 'new-b']]);
  cd.afterPaste(added, map, { nodes: [{
    id: 'old-b', type: 'image',
    _clipTask: { kind: 'base', row: { taskId: 't-b', startedAt: 888, prompt: 'p', seed: 3,
      kind: 'image', dims: { w: 512, h: 512 }, refs: ['/a.png'] } }
  }], connections: [] });
  const addCall = calls.filter(c => c[0] === 'addPending')[0];
  if (!addCall || addCall[1] !== 'new-b' || addCall[2] !== 't-b') throw new Error('副本没登记待接清单');
  if (addCall[3].startedAt !== 888 || addCall[3].prompt !== 'p' || addCall[3].kind !== 'image'
    || addCall[3].dims.w !== 512) throw new Error('待接元数据没抄全：' + JSON.stringify(addCall[3]));
  if (!calls.some(c => c[0] === 'setRunning' && c[1] === 'new-b' && c[2] === true)) throw new Error('副本没标成运行中');
  if (!calls.some(c => c[0] === 'resumePendingTasks' && c[1] === 'new-b')) throw new Error('副本没接回任务');
  if (state.running['new-b'].startedAt !== 888) throw new Error('副本时钟没沿用原任务 startedAt');

  // F) afterPaste：派生命中占位卡写回 pending 并接 __mt.trackPending，retry 指到副本
  const tracks = [];
  win.__mt = { trackPending(n, taskId, label, kind, retry) { tracks.push([n.id, taskId, label, kind, retry]); } };
  const dnode = { id: 'new-d', type: 'image', images: [] };
  cd.afterPaste([dnode], new Map([['old-d', 'new-d']]), { nodes: [{
    id: 'old-d', type: 'image',
    _clipTask: { kind: 'derived', taskId: 'tk-d', startedAt: 777, label: '插帧 ×2', out: 'video',
      retry: { url: '/api/canvas/tools/interpolate',
        body: { video: '/x.mp4', multiplier: 2, snapshot: { node_id: 'old-d', canvas_id: 'c-old' } } } }
  }], connections: [] });
  if (!dnode.pending || dnode.pending.taskId !== 'tk-d') throw new Error('派生占位卡没写回 pending');
  if (dnode.pending.t0 !== 777 || dnode.pending.kind !== 'video' || dnode.pending.label !== '插帧 ×2') {
    throw new Error('派生 pending 字段不对：' + JSON.stringify(dnode.pending));
  }
  if (!tracks.length || tracks[0][0] !== 'new-d' || tracks[0][1] !== 'tk-d' || tracks[0][3] !== 'video') {
    throw new Error('派生任务没接回 __mt.trackPending');
  }
  const snap = tracks[0][4].body.snapshot;
  if (snap.node_id !== 'new-d' || snap.canvas_id !== 'c1') throw new Error('retry snapshot 没改指副本/当前画布');
  // 无 _clipTask 的普通节点：afterPaste 什么都不做
  const plain = { id: 'new-x', type: 'image' };
  cd.afterPaste([plain], new Map([['old-x', 'new-x']]), { nodes: [{ id: 'old-x', type: 'image' }] });
  if (plain.pending || state.running['new-x']) throw new Error('普通节点不该被塞运行态');
  console.log(JSON.stringify({ ok: true }));
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
"""


@unittest.skipUnless(shutil.which("node"), "需要 Node")
class ClipDepsBehaviorTests(unittest.TestCase):
    def test_copy_choice_and_task_resume(self):
        out = run_node(CLIP_PROBE, str(ROOT / "static/js/canvas-clip-deps.js"))
        self.assertTrue(json.loads(out.strip().splitlines()[-1]).get("ok"))


MEDIA_FIT_PROBE = r"""
const fs = require('fs');
const code = fs.readFileSync(process.argv[1], 'utf8');
const node = JSON.parse(process.argv[2]);
global.setTimeout = function () { return 0; };
function cls(init) {
  const s = new Set(init || []);
  return {
    contains(c) { return s.has(c); },
    add(c) { s.add(c); },
    remove(c) { s.delete(c); },
    toggle(c, on) { if (on === undefined) { s.has(c) ? s.delete(c) : s.add(c); } else if (on) s.add(c); else s.delete(c); }
  };
}
for (const x of node.imgs) {
  if (x.decor) x.el.closest = function (sel) { return sel.indexOf('.ui-gen-ph') >= 0 ? {} : null; };
}
const size = { textContent: '—' };
const video = { getAttribute: k => k === 'poster' ? video.poster : null };
const posters = new Map();
global.Image = class {
  set src(url) {
    [this.naturalWidth, this.naturalHeight] = posters.get(url);
    this.onload();
  }
};
const media = {
  style: {},
  classList: cls(),
  querySelectorAll(sel) {
    if (sel === 'img') return node.imgs.map(x => x.el);
    if (sel === 'video') return node.video ? [video] : [];
    return [];
  },
  querySelector(sel) {
    if (sel === 'img') return node.imgs.length ? node.imgs[0].el : null;
    if (sel === '.h3-tag.tr[data-size]' && node.frames) return size;
    return null;
  }
};
const el = {
  dataset: { id: node.id },
  style: {},
  classList: cls(),
  querySelector(sel) {
    if (sel === '.h3-media') return media;
    return null;
  },
  querySelectorAll() { return []; }
};
const layer = { querySelectorAll: sel => sel === '.h3-node' ? [el] : [] };
const n = node.src;
const win = {};
global.window = win;
global.document = {
  readyState: 'loading', hidden: true, addEventListener() {},
  getElementById(id) {
    if (id === 'nodeLayer') return layer;
    if (id === 'n_' + n.id) return el;
    return null;
  },
  querySelector() { return null; },
  querySelectorAll() { return []; }
};
global.localStorage = { getItem() { return null; }, setItem() {} };
new Function('window', 'document', code)(win, global.document);
win.__h3 = {
  state: { nodes: [n], connections: [], running: node.running ? { [n.id]: { startedAt: 1 } } : {} },
  nodeById(id) { return id === n.id ? n : null; },
  renderWires() {},
  scheduleSave() {}
};
if (node.frames) {
  const history = [];
  let renders = 0;
  win.__h3.renderWires = () => renders++;
  for (const [w,h,label,src='a',original=false] of node.frames) {
    size.textContent = label;
    if (node.video) {
      video.poster = src + w;
      posters.set(video.poster, [w,h]);
    } else {
      Object.assign(node.imgs[0].el, { naturalWidth:w, naturalHeight:h, dataset:{full:src}, complete:true,
        getAttribute: k => k === 'src' ? (original ? src : 'preview-' + w) : null });
    }
    win.__mf.scan();
    win.__mf.scan(); // 封面解码后重扫，同一档位不可再改尺寸
    history.push([n.cardW,n.cardH]);
  }
  console.log(JSON.stringify({history,renders}));
} else {
  win.__mf.scan();
  console.log(JSON.stringify({ cardW: n.cardW, cardH: n.cardH, mw: media.style.width, mh: media.style.height }));
}
"""


@unittest.skipUnless(shutil.which("node"), "需要 Node")
class MediaFitDecorTests(unittest.TestCase):
    def _scan(self, node: dict) -> dict:
        out = run_node(MEDIA_FIT_PROBE, str(ROOT / "static/js/canvas-media-fit.js"), json.dumps(node))
        return json.loads(out.strip().splitlines()[-1])

    def test_zoom_rounding_does_not_resize_cards(self):
        """同一素材的多档预览在方形和 4:3 分界两侧，换清晰度不应引起重排。"""
        for video in (False, True):
            for portrait in (False, True):
                with self.subTest(video=video, portrait=portrait):
                    def orient(w, h):
                        return [h, w] if portrait else [w, h]

                    label = " × ".join(map(str, orient(3706, 3214)))
                    frames = [[*orient(w, h), label] for w, h in
                              [(96, 83), (400, 347), (200, 173), (3706, 3214), (96, 83)]]
                    frames += [[*orient(200, 173), "—"], [*orient(200, 173), label],
                               [*orient(96, 83), " × ".join(map(str, orient(3706, 3200))), "b"]]
                    out = self._scan({"id": "n", "src": {"id": "n", "cardW": 332, "cardH": 332},
                                      "video": video, "imgs": [] if video else [{"el": {}}], "frames": frames})
                    self.assertEqual(out["history"], [[332, 332]] * 7 + [orient(332, 249)])
                    self.assertEqual(out["renders"], 1, "只有真正换素材后才应重画连线")

    def test_delayed_size_resolves_ambiguous_thumbnail(self):
        """已有横框不能在缩略图取整有歧义时跳档，原图尺寸到达后仍能纠正旧框。"""
        out = self._scan({"id": "n", "src": {"id": "n", "cardW": 332, "cardH": 249},
                          "imgs": [{"el": {}}], "frames": [
                              [160, 139, "—"], [160, 139, "3706 × 3214"],
                              [96, 83, "3706 × 3214"], [96, 83, "—", "new", True],
                              [96, 54, "—", "wide"]]})
        self.assertEqual(out["history"], [[332, 249], [332, 332], [332, 332], [332, 249], [332, 187]])

    def test_generating_placeholder_pet_does_not_define_box(self):
        """第一次点生成的 16:9 视频卡：.ui-gen-ph 里的萌宠头像是装饰，不能把框撑成 332×332。"""
        fit = read("static/js/canvas-media-fit.js")
        for token in ("var DECOR_SEL = '.ui-gen-ph,.cgp-layer,.cc-preview';",
                      "function prodMedia(box, sel)",
                      "var img = prodMedia(media, 'img');",
                      "var vid = prodMedia(media, 'video');",
                      "var isVideo = !!prodMedia(media, 'video');",
                      "var hasMedia = isVideo || !!prodMedia(media, 'img');",
                      "var im = prodMedia(mediaBox, 'img');",
                      "var vd = prodMedia(mediaBox, 'video');"):
            self.assertIn(token, fit, "缺 " + token)
        node = {
            "id": "v1",
            "src": {"id": "v1", "type": "minimax", "nodeKind": "gen", "aspectRatio": "16:9",
                    "segments": []},
            "imgs": [{"decor": True, "el": {"naturalWidth": 332, "naturalHeight": 332, "complete": True}}],
            "running": True
        }
        out = self._scan(node)
        self.assertEqual(out["cardW"], 332, "16:9 视频空卡宽应是 332")
        self.assertEqual(out["cardH"], 187, "萌宠头像不该把媒体框定成方形（应是 187）")
        self.assertEqual(out["mw"], "332px")
        self.assertEqual(out["mh"], "187px")

    def test_decor_skipped_and_real_product_still_wins(self):
        """装饰层里的 img 被跳过；后面的真产物 img 仍按像素定框（720×1280 → 187×332）。"""
        node = {
            "id": "v2",
            "src": {"id": "v2", "type": "minimax", "nodeKind": "gen", "aspectRatio": "16:9",
                    "segments": []},
            "imgs": [
                {"decor": True, "el": {"naturalWidth": 332, "naturalHeight": 332, "complete": True}},
                {"decor": False, "el": {"naturalWidth": 720, "naturalHeight": 1280, "complete": True}}
            ],
            "running": True
        }
        out = self._scan(node)
        self.assertEqual(out["cardW"], 187, "有真产物时仍要按产物像素（竖图）定框")
        self.assertEqual(out["cardH"], 332)
        self.assertEqual(out["mw"], "187px")
        self.assertEqual(out["mh"], "332px")

    def test_real_product_without_decor_unchanged(self):
        node = {
            "id": "i3",
            "src": {"id": "i3", "type": "image", "nodeKind": "gen", "aspectRatio": "4:3",
                    "images": []},
            "imgs": [{"decor": False, "el": {"naturalWidth": 1024, "naturalHeight": 1024, "complete": True}}],
            "running": False
        }
        out = self._scan(node)
        self.assertEqual(out["cardW"], 332)
        self.assertEqual(out["cardH"], 332)
        self.assertEqual(out["mw"], "332px")
        self.assertEqual(out["mh"], "332px")

if __name__ == "__main__":
    unittest.main()
