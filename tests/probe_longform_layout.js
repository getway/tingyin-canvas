/* node tests/probe_longform_layout.js · 导演台预览与提交边界，不联网。 */
'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const wb = require('../static/js/canvas-longform-workbench.js');
const read = path => readFileSync(join(__dirname, '..', path), 'utf8');
const page = read('static/h3.html');
const src = read('static/js/canvas-longform-director.js');
assert.equal(page.split('canvas-longform-workbench.js').length, 2);
assert.equal(page.split('canvas-longform-workbench.css').length, 2);
assert.ok(page.indexOf('canvas-longform-ux.js') < page.indexOf('canvas-longform-workbench.js'));
assert.ok(page.indexOf('canvas-longform-workbench.js') < page.indexOf('canvas-longform-director.js'));
const part = (start, end) => src.slice(src.indexOf('function '+start+'('), src.indexOf('function '+end+'('));
assert.match(part('bottomHtml','noticeModalCards'), /timelineHtml\(n\)/);
assert.doesNotMatch(part('stageHtml','cutRowHtml'), /timelineHtml\(n\)/);
assert.match(part('stageHtml','cutRowHtml'), /seamLoopHtml\(n, i\)/);
assert.match(part('applySelectionFast','scrollSelIntoView'), /setRegion\(el, 'bottom'/);
assert.match(part('confirmScopeNow','confirmDepsNow'), /segment_ids: sc.result.targets.slice\(\), include_dependencies: false/);
assert.match(part('confirmScopeNow','confirmDepsNow'), /sc.signature !== wb.signature/);

const n = {id:'n', prompt:'private text', segments:[
  {segmentId:'one', editLocked:true, status:'succeeded', videoFile:'private file', duration:4},
  {segmentId:'two', prompt:'private words', start:4, end:6},
  {segmentId:'three', duration:5, images:['private asset']}
]};
const draft = wb.draftOf(n, {continuation_workflows:['private workflow']});
assert.doesNotMatch(JSON.stringify(draft), /private/);
assert.equal(draft.segments[0].edit_locked, true);
assert.equal(draft.segments[1].duration, 2);
const scope = {segment_ids:['three'], include_dependencies:false, merge_when_ready:false};
const pv = {can_run:true, targets:['two','three'], missing_dependencies:[], blockers:[],
  dependency_ids:['two'], replace_existing:[], skipped:[{reason:'已锁定'}], total_seconds:7,
  calls:{video:2}, merge_when_ready:false, cost:{display:'未知'}};
assert.equal(wb.matches(pv, draft, scope), false, '未确认依赖不能自动扩围');
scope.include_dependencies = true;
assert.ok(wb.matches(pv, draft, scope));
for (const override of [
  {targets:['two','two']}, {targets:['one','three'],dependency_ids:['one']},
  {targets:['three'],calls:{video:1}}, {merge_when_ready:true}, {calls:null}, {blockers:[{}]}
]) assert.equal(wb.matches({...pv,...override}, draft, scope), false);

for (const [a,b] of [['空',''],['','新'],['转身😊','俯身😊'],['镜头','镜头'],
  ['前'+'旧'.repeat(2500)+'后','前'+'新'.repeat(2200)+'后'],['<标签>','<标签>加字']]) {
  const delta = wb.changes(a,b);
  const without = tag => delta.filter(x => x.tag !== tag).map(x => x.text).join('');
  assert.equal(without('ins'), a);
  assert.equal(without('del'), b);
}

async function main() {
  const state = {scope};
  const api = async (path, data) => {
    assert.equal(path, '/api/longform/range-preview');
    assert.doesNotMatch(JSON.stringify(data), /private/);
    return {preview:pv};
  };
  await wb.preview(api,n,{},state, s => assert.equal(s.pending,false));
  assert.ok(state.result && !state.error);
  assert.match(wb.planHtml(state,String,String), /2 镜 · 7 秒/);
  n.segments[2].images = [];
  assert.notEqual(wb.signature(n, wb.draftOf(n,{})),state.signature);
  const bad = {scope};
  await wb.preview(async () => ({}), n, {}, bad, () => {});
  assert.ok(bad.error && !bad.result && !bad.pending);
  console.log('PASS: timeline, preview privacy, locked segments, dependencies, scope changes, prompt comparison');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
