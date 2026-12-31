# -*- coding: utf-8 -*-
"""参数卡整体样式：可拆可合（2026-12-28 用户「样式支持多种模式选择，可拆可合」）。

设置 → 外观 → 参数卡档位里加了「整体样式」一行：拆分（全 dd 各自独立下拉）/
合并（全 grid 一张卡全展开，也就是截图那种三段并排）/ 横排选项卡（全 tabs）；
下方按类型逐类微调保留，偏离预设就显示「自定义」。

这里锁三层：
1. dock 的 `__ndForm` 预设表、`preset()` 推导、`applyPreset()` 一键写全部组；
2. 设置弹窗的预设按钮 HTML 与联动刷新 `syncParamFormUI`（点预设/点单组都刷新）；
3. 样式表里有 `.sm-pmode` 选中态，且预设按钮无内联样式硬编码。

2026-12-28 补：参考图「连体样式」——新增 seg 形态（同组选项连成一条分段），预设多一格「连体」；
随后用户定「默认就合起来」：默认形态/预设改为 merge（全 grid），连体/拆分/选项卡仍可切；
偏好 key 升 v4，旧 v3（默认 seg）/v2（默认 dd）/v1（默认 tabs）里显式改过的组照旧继承。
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


DOCK_PROBE = r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[1], 'utf8');
const a = src.indexOf('const ND_FORM_KEY');
const b = src.indexOf('/* 多标签页同步');
const code = src.slice(a, b);
const store = {};
const events = [];
const localStorage = {
  getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
  setItem(k, v) { store[k] = String(v); }
};
function CustomEvent(type) { this.type = type; }
const doc = { dispatchEvent(e) { events.push(e && e.type); } };
const win = {};
const api = new Function('window', 'localStorage', 'document', 'CustomEvent',
  code + '\nreturn window.__ndForm;')(win, localStorage, doc, CustomEvent);
const out = {};
out.presets = api.PRESETS.map(p => ({ v: p.v, form: p.form }));
out.defaultForm = api.read();
out.defaultPreset = api.preset();
out.applyMerge = api.applyPreset('merge');
out.afterMerge = api.read();
out.mergePreset = api.preset();
out.storedMerge = JSON.parse(store[api.KEY] || 'null');
out.forms = api.FORMS.map(f => f.v);
out.key = api.KEY;
out.applyTabs = api.applyPreset('tabs');
out.tabsPreset = api.preset();
out.tabsForm = api.read();
const cur = api.read();
cur.aspect = 'dd';
api.write(cur);
out.customPreset = api.preset();
Object.keys(cur).forEach(k => { cur[k] = 'grid'; });
api.write(cur);
out.backToMerge = api.preset();
out.badApply = api.applyPreset('nope');
out.events = events;
console.log(JSON.stringify(out));
"""


SETTINGS_PROBE = r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[1], 'utf8');
const a = src.indexOf('function paramCardHtml()');
const b = src.indexOf('function syncParamFormUI()');
const code = src.slice(a, b);
const groups = [
  { key: 'aspect', label: '比例' }, { key: 'size', label: '清晰度' },
  { key: 'count', label: '生成数量' }, { key: 'dur', label: '视频时长' },
  { key: 'quality', label: '画质' }, { key: 'select', label: '其它选项' }
];
const forms = [{ v: 'seg', t: '连体分段' }, { v: 'dd', t: '独立下拉' }, { v: 'tabs', t: '横排选项卡' }, { v: 'grid', t: '常驻网格' }];
const presets = [
  { v: 'merge', t: '合并', meta: '一张卡全部摊开（默认）', form: 'grid' },
  { v: 'split', t: '拆分', meta: '每类各自独立下拉', form: 'dd' },
  { v: 'seg', t: '连体', meta: '同组选项连成一条分段', form: 'seg' },
  { v: 'tabs', t: '横排选项卡', meta: '顶部一条切换', form: 'tabs' }
];
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }
const html = new Function('window', 'esc', code + '\nreturn paramCardHtml();')({
  __ndForm: {
    GROUPS: groups, FORMS: forms, PRESETS: presets,
    read: () => ({ aspect: 'grid', size: 'grid', count: 'grid', dur: 'grid', quality: 'grid', select: 'grid' }),
    preset: () => 'merge'
  }
}, esc);
const htmlCustom = new Function('window', 'esc', code + '\nreturn paramCardHtml();')({
  __ndForm: {
    GROUPS: groups, FORMS: forms, PRESETS: presets,
    read: () => ({ aspect: 'dd', size: 'dd', count: 'grid', dur: 'dd', quality: 'dd', select: 'dd' }),
    preset: () => 'custom'
  }
}, esc);
const out = {
  presetBtns: (html.match(/data-ppreset="/g) || []).length,
  hasSplit: html.includes('data-ppreset="split"'),
  hasMerge: html.includes('data-ppreset="merge"'),
  hasTabs: html.includes('data-ppreset="tabs"'),
  hasSeg: html.includes('data-ppreset="seg"'),
  mergeOn: html.includes('class="sm-pmode on" data-ppreset="merge"'),
  customHiddenWhenMerge: html.includes('id="smParamCustom" hidden'),
  customShownWhenCustom: !htmlCustom.includes('id="smParamCustom" hidden'),
  groupRows: (html.match(/class="sm-param-row"/g) || []).length,
  formBtns: (html.match(/data-pform="/g) || []).length,
  hasSegForm: html.includes('data-pform="seg"')
};
console.log(JSON.stringify(out));
"""


class ParamCardPresetTests(unittest.TestCase):
    def test_dock_preset_behavior(self):
        """拆分=全 dd / 合并=全 grid / 选项卡=全 tabs；逐类改一格落回自定义。"""
        out = json.loads(run_node(DOCK_PROBE, str(ROOT / "static/js/canvas-node-dock.js")).strip().splitlines()[-1])
        self.assertEqual([p["v"] for p in out["presets"]], ["merge", "split", "seg", "tabs"])
        self.assertEqual({p["form"] for p in out["presets"]}, {"seg", "dd", "grid", "tabs"})
        self.assertEqual(out["forms"], ["seg", "dd", "tabs", "grid"], "四种形态：连体分段/独立下拉/横排选项卡/常驻网格")
        self.assertEqual(sorted(set(out["defaultForm"].values())), ["grid"], "默认形态应是合并（全常驻网格，一张卡全部摊开）")
        self.assertEqual(out["defaultPreset"], "merge")
        self.assertNotEqual(out["key"], "libtvs.paramForm.v3", "换默认要升 key，否则旧偏好继续压着新默认")
        self.assertTrue(out["applyMerge"])
        self.assertEqual(set(out["afterMerge"].values()), {"grid"}, "合并模式应把全部组写成常驻网格")
        self.assertEqual(out["mergePreset"], "merge")
        self.assertEqual(set(out["storedMerge"].values()), {"grid"}, "合并模式要落进同一份偏好")
        self.assertTrue(out["applyTabs"])
        self.assertEqual(set(out["tabsForm"].values()), {"tabs"})
        self.assertEqual(out["tabsPreset"], "tabs")
        self.assertEqual(out["customPreset"], "custom", "逐类改一格后应显示自定义")
        self.assertEqual(out["backToMerge"], "merge", "全部改回同一形态应重新归到对应预设")
        self.assertFalse(out["badApply"], "未知预设不得写入")
        self.assertGreaterEqual(out["events"].count("ndform:change"), 4, "每次写入都要广播 ndform:change")
        self.assertNotIn("nope", json.dumps(out["afterMerge"]) if out["badApply"] else "")

    def test_settings_preset_html(self):
        """设置弹窗：三个整体样式按钮 + 六行逐类按钮；自定义提示只在偏离预设时出现。"""
        out = json.loads(run_node(SETTINGS_PROBE, str(ROOT / "static/js/settings-modal.js")).strip().splitlines()[-1])
        self.assertEqual(out["presetBtns"], 4, "应有连体 / 拆分 / 合并 / 选项卡四个整体按钮")
        self.assertTrue(out["hasSplit"] and out["hasMerge"] and out["hasTabs"] and out["hasSeg"])
        self.assertTrue(out["mergeOn"], "当前是合并时高亮的应是合并那颗")
        self.assertTrue(out["customHiddenWhenMerge"], "预设命中时不显示自定义提示")
        self.assertTrue(out["customShownWhenCustom"], "逐类微调后应显示自定义提示")
        self.assertEqual(out["groupRows"], 6)
        self.assertEqual(out["formBtns"], 24)
        self.assertTrue(out["hasSegForm"], "逐类按钮里应有「连体分段」")

    def test_settings_click_handler_wired(self):
        js = read("static/js/settings-modal.js")
        self.assertIn("t.closest('[data-ppreset]')", js, "没接整体预设按钮的点击")
        self.assertIn("window.__ndForm.applyPreset(pv)", js, "整体预设没调 applyPreset")
        self.assertIn("function syncParamFormUI()", js)
        # 单组点击后也要走统一刷新（预设高亮 + 自定义提示一起变）
        pf = js[js.index("var pf = t.closest('[data-pform]');"):js.index("var ws = t.closest('[data-win-size]');")]
        self.assertIn("syncParamFormUI()", pf, "逐类点击后没刷新整体模式高亮")
        self.assertEqual(js.count("syncParamFormUI()"), 3,
                         "定义 1 处 + 两处点击（整体预设 / 逐类）各 1 处")

    def test_dock_preset_source_tokens(self):
        js = read("static/js/canvas-node-dock.js")
        for token in ("const ND_PRESETS = [", "function ndFormPresetOf(all)",
                      "PRESETS: ND_PRESETS", "preset: () => ndFormPresetOf(ndFormAll())",
                      "applyPreset: (v) =>"):
            self.assertIn(token, js, "canvas-node-dock.js 缺 " + token)

    def test_settings_css_has_mode_cards(self):
        css = read("static/css/settings.css")
        for token in (".sm-pmodes", ".sm-pmode", ".sm-pmode.on", ".sm-pcustom"):
            self.assertIn(token, css, "settings.css 缺 " + token + " 样式")


if __name__ == "__main__":
    unittest.main(verbosity=2)
