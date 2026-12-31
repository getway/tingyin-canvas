# -*- coding: utf-8 -*-
"""模型选择器任务筛选与视频参数规范：
- 选模型前按当前素材自动收窄到 文生图 / 图生图 / 首尾帧 / 文生视频 等任务档；
- 视频分辨率档位统一从 param_standard 读，480p 不再只存在于画布节点；
- 首页周期/时长控件与节点共用 TingyinFooter 的边界/吸附口径。
"""
import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class ModelTaskLogicTests(unittest.TestCase):
    """node 探针：tasksOf / defaultTaskFor 的纯逻辑（不依赖浏览器）。"""

    def test_tasks_and_context_default(self):
        if not shutil.which("node"):
            self.skipTest("本机没有 node")
        script = r"""
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(process.argv[1], 'utf8');
const ui = {
  'builtin/qwen21-turbo-t2i': { mode: 'image.t2i' },
  'custom/qwen21-edit': { mode: 'image.edit' },
  'builtin/qwen21-turbo-edit': { mode: 'image.multi_edit' },
  'builtin/qwen21-turbo-inpaint': { mode: 'image.inpaint' },
  'builtin/qwen21-turbo-outpaint': { mode: 'image.outpaint' },
  'native/paint': { mode: 'image.inpaint' },
  'native/edit': { mode: 'image.multi_edit' },
  'doubao/image': { mode: 'image.multi_edit' },
  'custom/up': { mode: 'image.edit' },
  'builtin/h3-lossless': { mode: 'video.vedit' },
  'builtin/h3-i2v-4step': { mode: 'video.flf2v' },
  'custom/h3-multiref': { mode: 'video.vedit' },
  'doubao/seedance-25': { mode: 'video.i2v' },
  'builtin/audio-voiceclone-qwen3': { mode: 'audio.gen' },
  'native/audio': { mode: 'audio.gen' },
};
const labels = {
  'image.t2i': '文生图', 'image.edit': '单图编辑', 'image.multi_edit': '多图编辑',
  'image.inpaint': '局部重绘', 'image.outpaint': '扩图',
  'video.t2v': '文生视频', 'video.i2v': '图生视频', 'video.flf2v': '首尾帧',
  'video.r2v': '多图参考生视频', 'video.vedit': '视频复刻/编辑',
};
const ctx = {
  window: {
    TingyinDOM: { esc: s => String(s) },
    TingyinUI2: { asset: id => ui[id] || null, labelOf: id => labels[id] || id,
      load: () => Promise.resolve({}) },
  },
  document: { getElementById: () => null, body: {}, addEventListener() {} },
  localStorage: { getItem: () => null, setItem() {} },
  fetch: () => Promise.resolve({ json: () => Promise.resolve({ models: [] }) }),
  setTimeout, clearTimeout, console,
};
vm.createContext(ctx);
vm.runInContext(src, ctx);
const P = ctx.window.ModelPicker;
const eq = (actual, expected, msg) => assert.strictEqual(JSON.stringify(actual), JSON.stringify(expected), msg);
const rows = {
  t2i: { id: 'builtin/qwen21-turbo-t2i', label: 'Qwen2.1 Turbo 九步｜生图', capability: 'image',
    kind: 'image', ops: ['image.t2i'], inputs: {} },
  edit: { id: 'custom/qwen21-edit', label: 'Qwen2.1 单图编辑', capability: 'image',
    kind: 'image', ops: ['image.edit'], inputs: { images: { max: 1 } } },
  multi: { id: 'builtin/qwen21-turbo-edit', label: 'Qwen2.1 Turbo 九步｜多图编辑',
    capability: 'image', kind: 'image', ops: ['image.edit'], inputs: { images: { max: 3 } } },
  inpaint: { id: 'builtin/qwen21-turbo-inpaint', label: 'Qwen2.1 Turbo 九步｜局部重绘',
    capability: 'image', kind: 'image', ops: ['image.edit'], inputs: { images: { max: 2 } } },
  outpaint: { id: 'builtin/qwen21-turbo-outpaint', label: 'Qwen2.1 Turbo 九步｜扩图',
    capability: 'image', kind: 'image', ops: ['image.edit'], inputs: { images: { max: 1 } } },
  up: { id: 'custom/up', label: '高清修复', capability: 'image', kind: 'upscale',
    ops: ['image.edit'], inputs: { images: { max: 1 } } },
  paint: { id: 'native/paint', label: '独立 · 局部重绘 · 底图和蒙版', capability: 'image',
    kind: 'image', ops: ['image.t2i', 'image.edit'], ops_declared: false, ops_source: 'derived',
    inputs: { images: { max: 2, required: true, slots: ['source'] } } },
  neoedit: { id: 'native/edit', label: '独立 · Ideogram 4.6 图片编辑', capability: 'image',
    kind: 'image', ops: ['image.t2i', 'image.edit'], ops_declared: false, ops_source: 'derived',
    inputs: { images: { max: 4 } } },
  doubao: { id: 'doubao/image', label: '豆包 · 图片生成', capability: 'image',
    kind: 'image', ops: ['image.t2i', 'image.edit'], ops_declared: false, ops_source: 'derived',
    inputs: { images: { max: 9 } } },
  h3: { id: 'builtin/h3-lossless', label: '无损融合', capability: 'video', kind: 'video-h3',
    ops: ['video.t2v', 'video.r2v'], inputs: { images: { max: 9 }, videos: { max: 3 }, audios: { max: 3 } } },
  flf: { id: 'builtin/h3-i2v-4step', label: '首帧图生视频', capability: 'video', kind: 'video-h3',
    ops: ['video.flf2v', 'video.i2v'], inputs: { images: { max: 2 } } },
  r2v: { id: 'custom/h3-multiref', label: '参考生视频｜多参', capability: 'video',
    kind: 'video-generic', ops: ['video.r2v'], inputs: { images: { max: 9 }, videos: { max: 1 } } },
  seed: { id: 'doubao/seedance-25', label: '豆包 Seedance 2.5', capability: 'video',
    kind: 'video-generic', ops: ['video.t2v', 'video.i2v'], inputs: { images: { max: 9 } } },
  clone: { id: 'builtin/audio-voiceclone-qwen3', label: '音色克隆 · Qwen3-TTS（参考一条音色念台词）', capability: 'audio',
    kind: 'audio', ops: ['audio.tts'], inputs: { audios: { max: 1, slots: ['source_audio'] } } },
  cloneIdx: { id: 'builtin/audio-voiceclone-indextts', label: '音色克隆 · IndexTTS 2.5（参考音色念台词，可调情绪）', capability: 'audio',
    kind: 'audio', ops: ['audio.tts'], inputs: { audios: { max: 1, slots: ['source_audio'] } } },
  designH3: { id: 'builtin/audio-voicedesign-h3', label: '音色设计 · H3（写音色描述，生成对应音色）', capability: 'audio',
    kind: 'audio', ops: ['audio.tts'], inputs: { audios: { max: 0 } } },
  designQwen: { id: 'builtin/audio-voicedesign-qwen3', label: '音色设计 · Qwen3-TTS（音色描述生成对应音色）', capability: 'audio',
    kind: 'audio', ops: ['audio.tts'], note: '写音色描述，Qwen3 直接造声。不吃参考音频。',
    inputs: { audios: { max: 0 } } },
  tts: { id: 'native/audio', label: '独立 · H3 配音与音效', capability: 'audio',
    kind: 'audio', ops: ['audio.tts'], inputs: { audios: { max: 1 } } },
  music: { id: 'ext/suno-music', label: 'Suno 音乐生成', capability: 'audio',
    kind: 'audio', ops: ['audio.ttm'], inputs: {} },
};
eq(P.tasksOf(rows.t2i), ['image.t2i']);
eq(P.tasksOf(rows.edit), ['image.edit']);
eq(P.tasksOf(rows.multi), ['image.edit', 'image.multi_edit']);
eq(P.tasksOf(rows.inpaint), ['image.edit', 'image.inpaint']);
eq(P.tasksOf(rows.outpaint), ['image.edit', 'image.outpaint']);
eq(P.tasksOf(rows.up), ['image.upscale']);
// 推导 ops 的局部重绘/图片编辑不能混进文生图：它们必须带底图/蒙版
eq(P.tasksOf(rows.paint), ['image.edit', 'image.inpaint']);
eq(P.tasksOf(rows.neoedit), ['image.edit', 'image.multi_edit']);
eq(P.tasksOf(rows.doubao), ['image.t2i', 'image.edit', 'image.multi_edit']);
const h3 = P.tasksOf(rows.h3);
assert(h3.includes('video.t2v') && h3.includes('video.r2v') && h3.includes('video.i2v')
  && h3.includes('video.vedit') && h3.includes('video.audio'), h3.join(','));
assert(P.tasksOf(rows.flf).includes('video.flf2v'));
assert(P.tasksOf(rows.flf).includes('video.i2v'));
assert(P.tasksOf(rows.r2v).includes('video.r2v'));
eq(P.tasksOf(rows.clone), ['audio.clone']);
eq(P.tasksOf(rows.cloneIdx), ['audio.clone']);
eq(P.tasksOf(rows.designH3), ['audio.design']);
eq(P.tasksOf(rows.designQwen), ['audio.design']);
eq(P.tasksOf(rows.tts), ['audio.tts']);
eq(P.tasksOf(rows.music), ['audio.ttm']);

// 当前素材 → 默认任务档（没素材就筛文生，避免首屏看到一堆编辑/重绘）
assert.strictEqual(P.defaultTaskFor('image', { images: 0 }), 'image.t2i');
assert.strictEqual(P.defaultTaskFor('image', { images: 1 }), 'image.edit');
assert.strictEqual(P.defaultTaskFor('image', { images: 2 }), 'image.multi_edit');
assert.strictEqual(P.defaultTaskFor('video', {}), 'video.t2v');
assert.strictEqual(P.defaultTaskFor('video', { images: 1 }), 'video.i2v');
assert.strictEqual(P.defaultTaskFor('video', { images: 2 }), 'video.i2v');
assert.strictEqual(P.defaultTaskFor('video', { images: 3 }), 'video.i2v');
assert.strictEqual(P.defaultTaskFor('video', { videos: 1 }), 'video.vedit');
assert.strictEqual(P.defaultTaskFor('video', { audios: 1 }), 'video.audio');
assert.strictEqual(P.defaultTaskFor('audio', {}), '');
assert.strictEqual(P.defaultTaskFor('audio', { audios: 1 }), 'audio.clone');
console.log('tasks probe OK');
"""
        proc = subprocess.run(["node", "-e", script, str(ROOT / "static/js/model-picker.js")],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_callers_pass_context_and_task(self):
        home = (ROOT / "static/js/home-hub.js").read_text(encoding="utf-8")
        for needle in ("context: ctx", "images: state.attachments.filter", "modelFitsAttachments("):
            self.assertIn(needle, home, f"首页模型选择未带当前素材上下文：{needle}")
        menu = (ROOT / "static/js/canvas-model-menu.js").read_text(encoding="utf-8")
        for needle in ("context: ctx", "task: task || undefined", "TingyinUI2.intentOf(node)",
                       "inputs.images && inputs.images.required", "ops_source === 'derived'"):
            self.assertIn(needle, menu, f"画布模型菜单未按素材/任务模式收窄：{needle}")
        ui2 = (ROOT / "static/js/lib/ui2.js").read_text(encoding="utf-8")
        self.assertIn("image\\.(edit|multi_edit|inpaint|outpaint)", ui2, "UI2 图片编辑模式应互通")
        app = (ROOT / "static/js/model-app.js").read_text(encoding="utf-8")
        self.assertIn("task: mode || ''", app, "应用页换模型未带当前任务类型")
        self.assertIn("window.ModelPicker.open", app)
        self.assertIn("tasksOf: tasksOf, defaultTaskFor: defaultTaskFor", (ROOT / "static/js/model-picker.js").read_text(encoding="utf-8"))


class VideoParamConsistencyTests(unittest.TestCase):
    def test_video_tiers_include_480p_from_standard(self):
        sys.path.insert(0, str(ROOT))
        from app import gen_presets, gen_resolutions, gen_standard
        tiers = gen_standard.video_mp_tiers()
        self.assertEqual(tiers, (0.4, 0.7, 1.0, 1.5, 1.8, 2.0), "视频清晰度档位应读 param_standard 六档")
        rows = gen_presets.video_presets()
        self.assertEqual(len(rows), 36, "6 比例 × 6 清晰度档（480P/640P/768P/928P/1024P/1088P）")
        self.assertEqual(rows[0]["tier"], "480p")
        self.assertEqual(rows[0]["tier_label"], "480P · 864×480")
        self.assertEqual(rows[0]["value"], "864x480")
        self.assertEqual(rows[1]["tier"], "720p")
        self.assertEqual(rows[1]["tier_label"], "640P · 1152×640")
        self.assertEqual([r["tier_label"] for r in rows[4:6]],
                         ["1024P · 1824×1024", "1088P · 1920×1088"])
        self.assertEqual(rows[2]["value"], "1376x768")
        self.assertEqual(gen_resolutions.H3_MP_TIERS, tiers)
        narrowed = gen_resolutions.rows_of("video")
        self.assertIn("480p", [r["tier"] for r in narrowed])
        # 声明最低 0.5MP 的模板仍按能力裁掉 480p（不是全局乱塞）
        narrow = gen_resolutions.rows_of("video", "", {"megapixels": {"min": 0.5, "max": 2.0}})
        self.assertNotIn("480p", [r["tier"] for r in narrow])

    def test_home_duration_reads_declared_bounds(self):
        """首页时长控件不再自己写 3/5/8/10/15/20/30：边界/默认走声明与共享库。"""
        js = (ROOT / "static/js/home-hub.js").read_text(encoding="utf-8")
        for needle in ("TingyinFooter.bounds", "TingyinFooter.snap", "TingyinFooter.sliderMax",
                       "TingyinFooter.rangeText", "platformDuration()", "durationPresets(model)",
                       "范围来自模型声明"):
            self.assertIn(needle, js, f"首页时长未走共享规范：{needle}")
        forbidden = "enumOpts.length ? enumOpts : [3, 5, 8, 10, 15, 20, 30]"
        self.assertNotIn(forbidden, js, "首页还留着写死的时长档位表")
        self.assertNotIn("不限上限", js, "声明了 max 的模型不能再写「不限上限」")


if __name__ == "__main__":
    unittest.main(verbosity=2)
