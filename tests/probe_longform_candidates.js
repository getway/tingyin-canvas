/* node tests/probe_longform_candidates.js — T03 AI 提示词对比与草稿保护（C01–C06） */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bridgePath = path.join(__dirname, '..', 'static', 'js', 'canvas-longform-bridge.js');
const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
assert.ok(bridgeSrc.includes('__lfdBridgePure'), 'canvas-longform-bridge.js 应暴露 __lfdBridgePure 纯函数集');

const mod = require(bridgePath);
const {
  parseSections,
  canMergeSections,
  mergeSection,
  diffParagraphs,
  checkCandidate,
  createCandidateStore,
  describeOriginPrompt
} = mod;

/* ---- C05: 原稿空值语义区分（继承公共词 vs 显式清空） ---- */
const inheritInfo = describeOriginPrompt('', false, '夜间电车，左侧暖光');
assert.equal(inheritInfo.kind, 'inherit');
assert.ok(inheritInfo.label.includes('继承'));

const explicitEmptyInfo = describeOriginPrompt('', true, '夜间电车，左侧暖光');
assert.equal(explicitEmptyInfo.kind, 'explicit-empty');
assert.ok(explicitEmptyInfo.label.includes('清空'));

/* ---- C03: 最多 3 个会话内候选；超限需指定替换槽 ---- */
const store = createCandidateStore(3);
assert.equal(store.add('候选A').ok, true);
assert.equal(store.add('候选B').ok, true);
assert.equal(store.add('候选C').ok, true);
assert.equal(store.list().length, 3);
const over = store.add('候选D');
assert.equal(over.ok, false);
assert.equal(over.reason, 'full');
assert.equal(store.add('候选D', 1).ok, true);
assert.equal(store.list()[1].text, '候选D');

/* ---- C06: 结构化分块与同结构局部采用；不同结构禁止局部合并 ---- */
const origStruct = '【画面】\n站台微雨\n【动作】\n右手抬票';
const candStruct = '【画面】\n站台微雨暖光\n【动作】\n右手稳稳抬起车票';
const s1 = parseSections(origStruct);
const s2 = parseSections(candStruct);
assert.equal(s1.length, 2);
assert.equal(canMergeSections(s1, s2), true);
const merged = mergeSection(origStruct, candStruct, '动作');
assert.ok(merged.includes('站台微雨') && merged.includes('右手稳稳抬起车票'));

const diffStruct = '【镜头】\n特写车票';
assert.equal(canMergeSections(s1, parseSections(diffStruct)), false, '不同结构禁止局部合并');

const pDiff = diffParagraphs('第一段\n第二段', '第一段\n第二段改写');
assert.equal(pDiff.some(r => r.changed), true);

/* ---- C06 / C02: 候选检查（新增引号对白、丢失本段引用、越界素材编号、自然语言复核） ---- */
const chkBadQuote = checkCandidate('角色笑着说：“快上车！” <Picture 1>', {
  origin: '站台微雨 <Picture 1>',
  allowedDialogue: '',
  multi: true,
  refLimits: { picture: 1, video: 0, audio: 0 }
});
assert.equal(chkBadQuote.blocked, true, '不允许台词却新增引号对白必须阻止一键采用');

const chkOutOfRange = checkCandidate('特写 <Picture 3>', {
  origin: '特写 <Picture 1>',
  allowedDialogue: '',
  multi: true,
  refLimits: { picture: 2, video: 0, audio: 0 }
});
assert.equal(chkOutOfRange.blocked, true, '越界素材编号与丢失原引用必须阻止一键采用');
assert.ok(chkOutOfRange.errors.some(e => e.includes('越界')));
assert.ok(chkOutOfRange.errors.some(e => e.includes('丢失')));

const chkGood = checkCandidate('右手平稳举起车票展示蓝章 <Picture 1>', {
  origin: '右手抬票 <Picture 1>',
  allowedDialogue: '',
  multi: true,
  refLimits: { picture: 2, video: 0, audio: 0 }
});
assert.equal(chkGood.blocked, false);
assert.ok(chkGood.reviews.some(r => r.includes('人工复核')), '自然语言时长/切口应提示需人工复核');

console.log('PASS: T03 candidate store, origin semantics, section merge, rule checks');
