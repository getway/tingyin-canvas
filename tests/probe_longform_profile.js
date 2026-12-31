/* 切换配方后 PATCH 必须同时携带音频角色对应的首段/续段工作流。 */
'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const text = fs.readFileSync('static/js/canvas-longform-director.js', 'utf8');
const code = text.slice(text.indexOf('  function draftBody('), text.indexOf('  function syncDraft('));
const recipes = JSON.parse(fs.readFileSync('workflows/_spec/longform_recipes.json', 'utf8')).recipes;
const make = Function('lf', 'h3Prompt', 'isMulti', 'upstreamImgs', 'sharedMediaRefs', code + '\nreturn draftBody;')(
  () => ({recipeOf: id => recipes.find(r => r.id === id)}), n => n.prompt,
  n => n.recipeId === 'h3-multiref', () => ['node:picture'], () => ['node:master']);
for (const recipeId of ['h3-song', 'h3-multiref']) {
  const body = make({recipeId, prompt:'原稿'});
  const rec = recipes.find(r => r.id === recipeId);
  assert.equal(body.recipe_id, recipeId);
  assert.equal(body.first_workflow, rec.first_workflow);
  assert.deepEqual(body.continuation_workflows, rec.continuation_workflows);
  if (recipeId === 'h3-song') assert.deepEqual(body.audio, {url:'node:master'});
  else assert.deepEqual(body.audios, [{url:'node:master'}]);
}
const custom = make({recipeId:'h3-song', firstWorkflow:'custom.json', continuationWorkflow:'next.json'});
assert.deepEqual([custom.first_workflow, ...custom.continuation_workflows], ['custom.json','next.json']);
console.log('PASS: recipe identity, first and continuation workflows, master binding and custom override');

const syncCode = text.slice(text.indexOf('  function syncDraft('), text.indexOf('  function applyJobLocal('));
let applied = 0;
function syncFor(recipeId) {
  return Function('lf','api','draftBody','saveSoon','forceRender','flushPostSync',
    syncCode + '\nreturn syncDraft;')(
    () => ({applyJob(){applied++;}}), async () => ({job:{recipe_id:recipeId}}),
    () => ({recipe_id:'h3-song'}), () => {}, () => {}, async () => {});
}
(async () => {
  await assert.rejects(syncFor('h3-multiref')({jobId:'old'}), /已阻止继续生成或合片/);
  assert.equal(applied,0,'旧后端忽略配方时禁止写回与后续提交');
  const job = await syncFor('h3-song')({jobId:'current'});
  assert.equal(job.recipe_id,'h3-song');
  assert.equal(applied,1);
  console.log('PASS: stale backend profile blocked before generation, matching backend allowed');
})().catch(error => {console.error(error);process.exitCode=1;});
