/* node tests/probe_longform_bridge.js — 直接运行导演台的补镜任务与写回保护。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = name => fs.readFileSync(path.join(__dirname, '..', 'static', name), 'utf8');
const bridge = src('js/canvas-longform-bridge.js');
const dir = src('js/canvas-longform-director.js');
const rules = src('skills/ty-shot-bridge/SKILL.md').split('# 补镜导演')[1];
const pure = bridge.slice(bridge.indexOf('  function privateText'), bridge.indexOf('  function seek'));
const { task, privateText } = Function(pure + '\nreturn {task, privateText};')();
const context = { index: 1, seconds: 4, aspect: '16:9', multi: true };
const data = task(context, { mode: '硬切', after: '票在右手', lines: '' }, rules);
assert.ok(data.prompt.includes('第 2 段') && data.prompt.includes('硬切') && data.prompt.includes('票在右手'));
assert.ok(!data.prompt.includes('前镜') && !data.prompt.includes('公共设定'));
assert.ok(data.prompt.includes('无，不加人声') && data.extra.length < 2000);
assert.ok(task({ ...context, multi: false }, {}, rules).prompt.includes('驱动音'));
assert.ok(task(context, { lines: '旅客：车来了。' }, rules).prompt.includes('旅客：车来了。'));
assert.ok(privateText('/assets/output/some.webm') && privateText('https://example.invalid/clip'));
assert.ok(!privateText(data.prompt));

const code = dir.slice(dir.indexOf('  function openShotBridge'), dir.indexOf('  function askCanvasAgent'));
const items = ['前', '中', '后'].map((prompt, index) => ({prompt, segmentId: 's' + index, duration: 4}));
const node = { id: 'n', segments: items };
let args, backup, writes = 0;
const ta = { value: '中', dispatchEvent() { writes++; } };
const deps = {
  ux: () => ({ openShotBridge(c) { args = c; }, pushUndo(k, v) { backup = v; } }),
  d: { openNode: 'n', sel: 1 }, segsOf: n => n.segments, segAt: (n, i) => n.segments[i],
  segIdOf: s => s.segmentId, nodeById: () => node, directorStoreKey: () => 'canvas',
  fillRequestSig: () => '', outUrl: () => '', segDur: s => s.duration, h3Prompt: () => '',
  isMulti: () => true, selectedAiModel: () => ({}), isActiveStatus: Boolean, aiFillBusy: () => false,
  targetTextarea: () => ta, forceRender() {}, toast() {}
};
const open = Function(...Object.keys(deps), code + '\nreturn openShotBridge;')(...Object.values(deps));
open(node, 1);
assert.deepEqual([args.prev.text, args.now, args.next.text], ['前', '中', '后']);
node.segments = items.map(s => ({ ...s }));
assert.ok(args.fresh(), '轮询重建等价对象不阻断');
node.segments[0].videoFile = 'changed';
assert.equal(args.apply('过期'), false);
open(node, 1);
node.segments[2].prompt = '不同的后镜';
assert.equal(args.apply('过期'), false);
open(node, 1);
node.jobStatus = 'running';
assert.equal(args.apply('过期'), false);
node.jobStatus = '';
deps.d.sel = 0;
assert.equal(args.apply('错段'), false);
assert.equal(writes, 0);
deps.d.sel = 1;
assert.ok(args.apply('修订'));
assert.equal(ta.value, '修订');
assert.equal(writes, 1);
assert.deepEqual(backup, { bridgeId: 's1', text: '中', touched: false });
console.log('PASS: bridge context, privacy, stale versions, undo snapshot');
