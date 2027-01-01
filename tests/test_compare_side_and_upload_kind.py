# -*- coding: utf-8 -*-
"""画布对比回归：上传素材卡（/api/view?filename=xx.mp4）要能识成视频 + 同框对比入口。

背景（2027-01-01 用户截图）：画布上选中「上传的舞蹈视频素材卡」+「视频生成节点」，
多选浮条只剩复制 / 连到 / 对齐，既没有滑动对比也没有同框对比。
根因：kindByUrl 先 split('?') 再测扩展名，`/api/view?filename=xx.mp4&type=input`
被整类判成图片，与生成节点的 /assets/output/xx.mp4（video）配不成同类媒体对 →
canCompare / 批量放大 全部为假。
运行：python tests/test_compare_side_and_upload_kind.py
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


class CompareEntryStaticTests(unittest.TestCase):
    def test_groups_bar_has_side_compare_and_query_safe_kind(self):
        js = read("static/js/canvas-groups.js")
        self.assertIn('data-a="compare-side"', js, "多选浮条要有同框对比入口")
        self.assertIn('data-mm="compare-side"', js, "多选右键菜单要有同框对比")
        self.assertIn("openSide", js, "同框对比要调 __cmp2.openSide")
        self.assertIn("(?:[?&#]|$)", js, "批量放大的媒体类型要认查询串里的扩展名")

    def test_compare_script_exposes_side_mode(self):
        js = read("static/js/canvas-img-compare.js")
        self.assertIn("openSide:", js)
        self.assertIn("data-c=\"mode-side\"", js, "浮层顶栏要有 滑动 / 同框 切换")
        self.assertIn("cmp-side", js)
        self.assertIn("decodeURIComponent", js, "kindByUrl 要解析 filename 参数")

    def test_context_menu_offers_both_modes(self):
        js = read("static/js/canvas-img-context.js")
        self.assertIn("compareItem(target.card, 'image', 'side')", js)
        self.assertIn("compareItem(node, 'video', 'side')", js)
        self.assertIn("'同框对比'", js)

    def test_side_css_present(self):
        css = read("static/css/canvas-img-compare.css")
        self.assertIn(".cmp-mask.cmp-side", css)
        self.assertIn(".cmp-modes", css)


COMPARE_MEDIA_PROBE = r"""
const vm = require('vm'), fs = require('fs');
const code = fs.readFileSync(process.argv[1], 'utf8');
const noop = function () {};
function mkEl(tag) {
  const cls = new Set();
  const el = {
    tagName: (tag || 'div').toUpperCase(), dataset: {}, style: {}, hidden: false,
    className: '', title: '', innerHTML: '', textContent: '', children: [],
    classList: {
      add(c) { cls.add(c); }, remove(c) { cls.delete(c); },
      toggle(c, on) {
        if (on === undefined) { if (cls.has(c)) cls.delete(c); else cls.add(c); }
        else if (on) cls.add(c); else cls.delete(c);
      },
      contains(c) { return cls.has(c); }
    },
    setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { this.children.push(c); },
    contains() { return false; },
    querySelector(sel) {
      this._q = this._q || {};
      if (!this._q[sel]) this._q[sel] = mkEl('div');
      return this._q[sel];
    },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; }
  };
  return el;
}
const doc = {
  readyState: 'complete', head: mkEl('head'), body: mkEl('body'),
  createElement: (t) => mkEl(t), querySelector: () => null, getElementById: () => null,
  addEventListener: noop
};
const state = { nodes: [
  { id: 'm1', type: 'image', nodeKind: 'asset', x: 0, y: 0,
    images: [{ url: '/api/view?filename=replica_funk_dance_1798764332_c30ceb.mp4&type=input', kind: 'video' }] },
  { id: 'm2', type: 'minimax', nodeKind: 'gen', x: 200, y: 0,
    selectedSegmentId: 's1',
    segments: [{ id: 's1', result: { url: '/assets/output/comfy_1798765039_7de89a15b6.mp4' }, results: [] }] },
  { id: 'm3', type: 'image', x: 0, y: 300,
    images: [{ url: '/api/view?filename=replica_funk_audio_1798764332_edd855.wav&type=input', kind: 'audio' }] },
  { id: 'm4', type: 'image', x: 400, y: 0,
    images: [{ url: '/api/view?filename=replica_fashion_anchor_1798764332_6fa13c.png&type=input' }] }
], connections: [] };
const sandbox = {
  console, setTimeout, clearTimeout,
  innerWidth: 1400, innerHeight: 900,
  Image: function () { this.src = ''; },
  document: doc,
  __h3: { state, toast: noop },
  TingyinDOM: { escNoQuote: (s) => String(s == null ? '' : s) },
  __ab: { nodeFinalUrl: (n) => {
    if (n.type === 'minimax') {
      const seg = (n.segments || []).find((x) => x.id === n.selectedSegmentId) || (n.segments || [])[0];
      const r = seg && (seg.result || (seg.results || [])[0]);
      return (r && (r.url || r.path)) || '';
    }
    const pool = n.images || [];
    const last = pool[pool.length - 1];
    return n.finalUrl || (typeof last === 'string' ? last : (last && (last.url || last.path || last.src))) || n.url || '';
  } },
  __msel: { selection: () => ['m1', 'm2'] }
};
sandbox.window = sandbox;
sandbox.addEventListener = noop;
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'canvas-img-compare.js' });
const c = sandbox.__cmp2;
const out = { videoKind: c.kindOf('m1'), genKind: c.kindOf('m2'), audioKind: c.kindOf('m3') };
const p = c.pair();
out.pairKinds = p ? p.map((x) => x.kind) : null;
out.pairNames = p ? p.map((x) => x.url) : null;
out.mixedPair = c.pairOf('m1', 'm4');
out.hasSideApi = typeof c.openSide === 'function';
c.openSide();
const mask = doc.body.children.find((x) => String(x.className).indexOf('cmp-mask') >= 0);
out.isOpen = c.isOpen();
out.modeSide = c.modeOf();
out.sideClass = !!(mask && mask.classList.contains('cmp-side'));
out.stageSide = mask ? parseInt(mask.querySelector('.cmp-stage').style.width, 10) : 0;
out.hintSide = mask ? mask.querySelector('.cmp-hint').textContent : '';
c.setMode('wipe');
out.modeWipe = c.modeOf();
out.sideClassAfter = !!(mask && mask.classList.contains('cmp-side'));
out.stageWipe = mask ? parseInt(mask.querySelector('.cmp-stage').style.width, 10) : 0;
out.hintWipe = mask ? mask.querySelector('.cmp-hint').textContent : '';
console.log(JSON.stringify(out));
"""


@unittest.skipUnless(shutil.which("node"), "需要 Node")
class CompareMediaBehaviorTests(unittest.TestCase):
    def test_uploaded_video_pairs_with_generated_video_and_side_mode_opens(self):
        proc = subprocess.run(
            ["node", "-e", COMPARE_MEDIA_PROBE, str(ROOT / "static/js/canvas-img-compare.js")],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(out["videoKind"], "video", "上传视频素材卡（/api/view?...mp4）要识成视频")
        self.assertEqual(out["genKind"], "video")
        self.assertEqual(out["audioKind"], "", "音频不参与对比")
        self.assertEqual(out["pairKinds"], ["video", "video"], "素材视频 + 生成视频要能配成对")
        self.assertIsNone(out["mixedPair"], "视频和图片不能混比")
        self.assertTrue(out["hasSideApi"])
        self.assertTrue(out["isOpen"])
        self.assertEqual(out["modeSide"], "side")
        self.assertTrue(out["sideClass"], "同框对比打开时浮层要挂 cmp-side")
        self.assertGreater(out["stageSide"], 0)
        self.assertIn("同框", out["hintSide"])
        self.assertEqual(out["modeWipe"], "wipe")
        self.assertFalse(out["sideClassAfter"], "切回滑动对比要摘掉 cmp-side")
        self.assertGreater(out["stageWipe"], 0)
        self.assertIn("滑动对比", out["hintWipe"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
