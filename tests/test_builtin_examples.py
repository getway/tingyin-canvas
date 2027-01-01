# -*- coding: utf-8 -*-
"""内置应用示例门禁：每个 AI 应用都要有能看 / 能点的例子。

约定（`workflows/_spec/builtin_apps.json` 的 `cover` 与 `examples`）：
  * 图片类：`cover` 指向 `static/demo/img/*.webp`（随发布包分发，不依赖本机 assets）；
  * 音频类 / 视频超分：`examples.media` 指向 `static/demo/` 下的样例音频 / 样片；
  * 有提示词槽的应用：`examples.prompts` 至少一条，点一下把 prompt（及示例自带参数）
    填进表单；示例 params 必须真是这个应用声明过的参数，枚举值也在可选项里。
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for extra in (ROOT, ROOT / "tests"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))
SPEC = ROOT / "workflows" / "_spec" / "builtin_apps.json"


def _apps() -> list[dict]:
    return list(json.loads(SPEC.read_text(encoding="utf-8")).get("apps") or [])


def _local_file(url: str) -> Path | None:
    """`/static/...` 是随仓库分发的演示资源；其它站内地址不属于示例资源目录。"""
    text = str(url or "").strip().split("?", 1)[0]
    if not text.startswith("/static/"):
        return None
    return ROOT / text.lstrip("/")


def _enum_options(decl: dict) -> set[str]:
    out: set[str] = set()
    for opt in decl.get("options") or []:
        val = opt.get("value") if isinstance(opt, dict) else opt
        if val is not None:
            out.add(str(val))
    return out


class BuiltinExampleTests(unittest.TestCase):
    def test_every_builtin_app_has_example(self):
        rows = _apps()
        self.assertGreaterEqual(len(rows), 20)
        for app in rows:
            ex = app.get("examples") or {}
            self.assertTrue(
                app.get("cover") or ex.get("media") or ex.get("prompts"),
                f"{app['id']} 没有示例：给图片封面、音视频样例或示例提示词都行")

    def test_example_media_files_exist(self):
        for app in _apps():
            ex = app.get("examples") or {}
            for label, url in (("cover", app.get("cover")), ("examples.media", ex.get("media"))):
                if not url:
                    continue
                path = _local_file(url)
                self.assertIsNotNone(path, f"{app['id']} {label} 必须指向 /static/：{url}")
                assert path is not None
                self.assertTrue(path.is_file(), f"{app['id']} {label} 文件不存在：{url}")
                self.assertGreater(path.stat().st_size, 1024, f"{app['id']} {label} 文件太小：{url}")
            if app.get("cover"):
                self.assertIn(Path(app["cover"]).suffix.lower(), (".webp", ".png", ".jpg", ".jpeg"),
                              f"{app['id']} cover 要是图片")

    def test_prompt_examples_are_usable(self):
        for app in _apps():
            params = app.get("params") or {}
            ex = app.get("examples") or {}
            prompts = ex.get("prompts") or []
            if not params.get("prompt"):
                continue
            self.assertTrue(prompts, f"{app['id']} 有提示词参数却没有示例提示词")
            for item in prompts:
                self.assertIsInstance(item, dict, f"{app['id']} 示例条目必须是对象")
                self.assertTrue(str(item.get("title") or "").strip(), f"{app['id']} 示例缺标题")
                self.assertTrue(str(item.get("prompt") or "").strip(), f"{app['id']} 示例缺 prompt")
                self.assertLessEqual(len(str(item["prompt"])), 2000, f"{app['id']} 示例 prompt 过长")
                for name, value in (item.get("params") or {}).items():
                    self.assertIn(name, params, f"{app['id']} 示例带了未声明参数 {name}")
                    decl = params[name]
                    if decl.get("type") in ("select", "enum") or decl.get("options"):
                        self.assertIn(str(value), _enum_options(decl),
                                      f"{app['id']} 示例参数 {name}={value!r} 不在选项里")

    def test_catalog_rows_carry_examples(self):
        import os
        os.environ.setdefault("SIMPLE_HOME", str(ROOT / "data"))
        from app import gen_catalog
        rows = {r["id"]: r for r in gen_catalog.models()}
        for app in _apps():
            row = rows.get(app["id"])
            self.assertIsNotNone(row, f"目录里没有 {app['id']}")
            assert row is not None
            self.assertEqual(row.get("cover"), app.get("cover"), f"{app['id']} cover 没透传到目录")
            self.assertEqual(row.get("examples"), app.get("examples"), f"{app['id']} examples 没透传到目录")

    def test_model_app_example_render_and_fill(self):
        """node 行为测试：出厂 media 上舞台、无 media 时右栏列示例卡、点示例填 prompt + 参数。"""
        import shutil
        import subprocess
        if not shutil.which("node"):
            self.skipTest("本机没有 node")
        script = r"""
    const fs = require('fs'), vm = require('vm'), assert = require('assert');
    const src = fs.readFileSync(process.argv[1], 'utf8');
    const idx = src.lastIndexOf('boot();');
    assert(idx > 0, 'model-app.js 结尾结构变了，测试钩子要同步');
    const cut = src.slice(0, idx) + '\nwindow.__modelApp = { renderShow, applyExample, setModel: (m) => { state.model = m; } };\n})();';
    function el(id) {
      return { id, hidden: false, innerHTML: '', textContent: '', value: '', src: '', href: '',
        style: {}, attributes: {}, children: [], dataset: {},
        classList: { add() {}, remove() {}, toggle() { return true; } },
        addEventListener() {}, dispatchEvent() {}, setAttribute(k, v) { this.attributes[k] = v; },
        insertBefore(child) { this.children.unshift(child); }, querySelectorAll() { return []; } };
    }
    const ids = {};
    for (const id of ['showStage','coverImg','showDim','showEmpty','showExamples','showSub',
      'showDownload','stageZoom','promptInput','promptExamples','showMeta','runBtn','runHint',
      'promptBlock','paramBlocks','modelName','modelKind','modelMode','pageBody','showPrompt']) {
      ids['#' + id] = el(id);
    }
    const ctl = {};
    for (const [name, tag, extra] of [
      ['c_lyrics', 'TEXTAREA', {}], ['c_bpm', 'INPUT', { type: 'number' }],
      ['c_language', 'SELECT', { options: [{ value: 'zh' }, { value: 'en' }] }],
      ['duration_seconds', 'INPUT', { type: 'number' }]]) {
      Object.assign(ctl[name] = el(name), { tagName: tag, events: [],
        dispatchEvent(e) { this.events.push(e.type); } }, extra);
    }
    const document = {
      querySelector(sel) { return ids[sel] || el(sel); },
      querySelectorAll(sel) {
        const m = /^\[data-param="(.+)"\]$/.exec(sel);
        return m && ctl[m[1]] ? [ctl[m[1]]] : [];
      },
      createElement(tag) { const e = el(tag); e.tagName = tag.toUpperCase(); return e; },
      addEventListener() {}
    };
    const sandbox = { window: {}, document, console, setTimeout, clearTimeout,
      Event: function (type) { this.type = type; },
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }) };
    vm.createContext(sandbox);
    const libdir = process.argv[2];
    for (const f of fs.readdirSync(libdir)) vm.runInContext(fs.readFileSync(libdir + '/' + f, 'utf8'), sandbox);
    vm.runInContext(cut, sandbox);
    const api = sandbox.window.__modelApp;

    const music = { id: 'builtin/audio-ace-music-flash', cover: '', tags: [], examples: {
      media: '/static/demo/audio/ace-music-flash-sample.mp3',
      prompts: [{ title: '赛博夜行', prompt: 'Cyberpunk synthwave pop',
        params: { c_lyrics: '[Verse]\n霓虹', c_bpm: 112, c_language: 'zh', duration_seconds: 45 } }] } };
    api.renderShow(music);
    assert.strictEqual(ids['#showEmpty'].hidden, true, '有音频样例还留着空态');
    assert.strictEqual(ids['#showDownload'].hidden, false);
    assert.strictEqual(ids['#showDownload'].href, music.examples.media);
    /* media 与 prompts 共存：音频样例上舞台，示例提示词卡照常列出（2026-12-26 起
       不再互斥 —— 音色设计/音乐这类工具既有试音样例又有玩法提示词）。 */
    assert.strictEqual(ids['#showExamples'].hidden, false, 'media 共存时示例卡被隐藏');
    assert(ids['#showExamples'].innerHTML.includes('data-example="0"'), 'media 共存时示例卡没渲染');
    assert.strictEqual(ids['#showSub'].textContent, '这段音频是它的效果示例 · 点示例提示词可直接填入表单');
    api.setModel(music);
    api.applyExample(0);
    assert.strictEqual(ids['#promptInput'].value, 'Cyberpunk synthwave pop');
    assert.strictEqual(ctl.c_lyrics.value, '[Verse]\n霓虹');
    assert.strictEqual(ctl.c_bpm.value, '112');
    assert.strictEqual(ctl.c_language.value, 'zh');
    assert.strictEqual(ctl.duration_seconds.value, '45');
    assert(ctl.c_bpm.events.includes('input'), '示例参数没派发 input');

    const video = { id: 'builtin/h3-lossless', cover: '', tags: [], examples: {
      prompts: [{ title: '雨夜霓虹', prompt: '雨夜老城区' }] } };
    api.renderShow(video);
    assert.strictEqual(ids['#showEmpty'].hidden, true, '有示例提示词不该显示空态');
    assert.strictEqual(ids['#showExamples'].hidden, false);
    assert(ids['#showExamples'].innerHTML.includes('data-example="0"'));
    console.log('probe OK');
    """
        proc = subprocess.run(
            ["node", "-e", script, str(ROOT / "static" / "js" / "model-app.js"),
             str(ROOT / "static" / "js" / "lib")],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_model_app_renders_examples(self):
        js = (ROOT / "static" / "js" / "model-app.js").read_text(encoding="utf-8")
        html = (ROOT / "static" / "model-app.html").read_text(encoding="utf-8")
        self.assertIn('id="showExamples"', html)
        self.assertIn('id="promptExamples"', html)
        for needle in ("examplePromptsOf", "applyExample", "data-example", "showExamples"):
            self.assertIn(needle, js, f"model-app.js 缺少示例入口：{needle}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
