/* 运行 node tests/probe_longform_continuity.js。助手请求期间的改稿与衔接语义。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../static/js/canvas-longform-director.js'), 'utf8');
const start = source.indexOf('  function fillContext(');
const end = source.indexOf('  function doSubmit(', start);
assert.ok(start > 0 && end > start);

function harness(n) {
  const pending = [], calls = [], d = {};
  const noop = function () {};
  const names = ['d', 'ux', 'isLf', 'isActiveStatus', 'toast', 'segsOf', 'h3Prompt', 'totalOf',
    'forceRender', 'saveSoon', 'draftChanged', 'segIdOf', 'segDur', 'fmt2', 'isMulti', 'segRefPool', 'errMsg', 'selectedAiModel'];
  const values = [d, () => ({ aiRewrite: opts => {
    calls.push(opts);
    return new Promise(resolve => pending.push(resolve));
  } }), () => true, () => false, noop, x => x.segments, x => x.prompt,
  x => x.totalSeconds, noop, noop, noop, s => s.segmentId, s => s.end - s.start,
  x => String(x), x => x.recipeId === 'condition', (x, s) => s.images || x.images || [], String, () => ({provider:'test', model:'stub'})];
  const api = new Function(...names, source.slice(start, end) + '\nreturn {fillContext, aiFillSegs};')(...values);
  return { api, d, pending, calls, run: () => api.aiFillSegs(n) };
}

function draft() {
  return { id: 'lf_test', recipeId: 'drive', prompt: '同一个人在门口', totalSeconds: 24,
    segments: [
      { segmentId: 'one', prompt: '走到门前', start: 0, end: 8 },
      { segmentId: 'two', prompt: '', start: 8, end: 16, anchor: true },
      { segmentId: 'three', prompt: '推门走进屋里', start: 16, end: 24, anchor: true }
    ] };
}

async function main() {
  const n = draft(), h = harness(n);
  const context = h.api.fillContext(n, n.segments, 1, false);
  assert.match(context, /驱动音逐字同步/);
  assert.match(context, /不要重新起唱/);
  assert.match(context, /走到门前/);
  assert.match(context, /推门走进屋里/);
  const multi = h.api.fillContext(n, n.segments, 1, true);
  assert.match(multi, /参考音频只定音色/);
  assert.match(multi, /自白为不张嘴的内心声/);
  assert.match(multi, /旁白为画外叙述/);
  assert.doesNotMatch(multi, /重新起唱|嘴形/);
  n.segments[1].anchor = false;
  const cut = h.api.fillContext(n, n.segments, 1, false);
  assert.match(cut, /独立硬切/);
  assert.doesNotMatch(cut, /上段收尾参考|本段承接上一段/);
  n.continuityEnabled = false;
  assert.doesNotMatch(h.api.fillContext(n, n.segments, 1, true), /段尾保持动作可接续/);

  // 服务端轮询替换对象，身份和内容未变时仍接回到当前对象。
  const refreshed = draft(), hr = harness(refreshed), result = hr.run();
  assert.equal(hr.calls.length, 1);
  refreshed.segments = JSON.parse(JSON.stringify(refreshed.segments));
  hr.pending.shift()('本段镜头提示');
  assert.equal(await result, 1);
  assert.equal(refreshed.segments[1].prompt, '本段镜头提示');
  assert.equal(hr.d.aiFill, null);

  const locked = draft();
  locked.segments[1].editLocked = true;
  const hl = harness(locked);
  assert.equal(await hl.run(), 0);
  assert.equal(hl.calls.length, 0, '锁定空镜不能发起配词请求');
  const edits = [
    x => { x.segments[1].editLocked = true; },
    x => { x.segments[1].prompt = '手改台词'; x.segments[1]._promptTouched = true; },
    x => { x.segments[1]._promptTouched = true; },
    x => { x.segments[1].anchor = false; },
    x => { x.continuityEnabled = false; },
    x => { x.recipeId = 'condition'; },
    x => { x.prompt = '新的角色设定'; },
    x => { x.segments[0].prompt = '上段已改为坐下'; },
    x => { x.segments[2].prompt = '下段独立远景'; },
    x => { x.segments[1].start = 9; },
    x => { x.segments[1].images = ['new-portrait.png']; },
    x => { x.segments.splice(1, 1); },
    x => { x.segments.reverse(); }
  ];
  for (const edit of edits) {
    const changed = draft(), hc = harness(changed), task = hc.run();
    edit(changed);
    const expected = JSON.stringify(changed.segments);
    hc.pending.shift()('过时的 AI 提示');
    assert.equal(await task, 0);
    assert.equal(JSON.stringify(changed.segments), expected, '过时返回不得覆盖修改或复活已删段');
    assert.equal(hc.d.aiFill, null);
  }

  // 逐段读取最新的前段结果，避免每段都像重新开场。
  const batch = draft();
  batch.segments[2].prompt = '';
  const hb = harness(batch), all = hb.run();
  hb.pending.shift()('抬手压住门把');
  await Promise.resolve();
  assert.equal(hb.calls.length, 2);
  assert.match(hb.calls[1].extra, /抬手压住门把/);
  hb.pending.shift()('推门进入屋里');
  assert.equal(await all, 2);
  console.log('probe_longform_continuity: 模式、硬切、轮询、12 种改稿与逐段上下文通过');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
