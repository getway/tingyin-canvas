/* 镜头顺序统一探针（node tests/probe_shot_order.js）
 *
 * 2026-12-21 用户：「导演台或长视频子节点会按镜头顺序自动排序，包括模板排序
 * 都要以此为准，避免效果不佳」。锁六条口径（纯函数从源码原样切出执行）：
 *   1. ensureShotOrder：段数组被写乱时按 index 稳定重排并重编 1..n；正常数据无操作
 *   2. shotOrderOf / cmpShot：同父按父段下标、不同父按父节点先后，可传递
 *   3. syncChildren：镜头顺序变化时子节点列按镜头序重排；顺序没变不弹回手动摆位
 *   4. 排版模板：shotCmp 用于网络/阵列/分组/分区/分类与块阅读序；基线三档临时填
 *      clipIndex 并还原；compactShotChildren 按镜头序回填槽位
 *   5. 导演台：打开前校正段序；重排/切分/删除 renumber 广播 lf:draft 同步子节点
 *   6. 整组执行：同组内子节点也按镜头序，不再按 x/y 乱序
 *   7. 分组/无分组模板收尾：兄弟镜头段的衔接边不参与块图分层（否则后段掉到
 *      下一列）；无分组模板收尾把子节点按镜头序归位到父卡右侧一列
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const LF = fs.readFileSync(path.join(ROOT, 'static/js/canvas-longform.js'), 'utf8');
const DIR = fs.readFileSync(path.join(ROOT, 'static/js/canvas-longform-director.js'), 'utf8');
const TIDY = fs.readFileSync(path.join(ROOT, 'static/js/canvas-layout-tidy.js'), 'utf8');
const GRP = fs.readFileSync(path.join(ROOT, 'static/js/canvas-groups.js'), 'utf8');

function slice(src, from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error('切片失败：' + from + ' … ' + to);
  return src.slice(a, b);
}

/* ---- 1/2. 段序纯函数（从 canvas-longform.js 原样切出） ---- */
const lfSrc = slice(LF, '  function shotOrderOf(n) {', '  lf.shotOrderOf = shotOrderOf;');
let nodes = [];
const nodeById = (id) => nodes.find((n) => n && String(n.id) === String(id)) || null;
const isChild = (n) => !!(n && n.lfChild && n.lfChild.parentId);
const lfPure = new Function('isChild', 'nodeById', 'stateOf',
  lfSrc + '\nreturn { shotOrderOf, cmpShot, ensureShotOrder };')(
  isChild, nodeById, () => ({ nodes })
);

{
  const n = { segments: [
    { index: 3, segmentId: 'c' }, { index: 1, segmentId: 'a' }, { index: 2, segmentId: 'b' }
  ] };
  assert.strictEqual(lfPure.ensureShotOrder(n), true, '乱序段要重排');
  assert.deepStrictEqual(n.segments.map((s) => s.segmentId), ['a', 'b', 'c']);
  assert.deepStrictEqual(n.segments.map((s) => s.index), [1, 2, 3], '重排后 index 重编 1..n');
  assert.strictEqual(lfPure.ensureShotOrder(n), false, '正常顺序无操作');
  const n2 = { segments: [{ index: 1 }, { index: 2 }] };
  const ref = n2.segments;
  assert.strictEqual(lfPure.ensureShotOrder(n2), false);
  assert.strictEqual(n2.segments, ref, '无需重排不换数组引用');
}

{
  const p1 = { id: 'p1', type: 'longform', segments: [
    { index: 1, segmentId: 's1' }, { index: 2, segmentId: 's2' },
    { index: 3, segmentId: 's3' }, { index: 4, segmentId: 's4' }
  ] };
  const p2 = { id: 'p2', type: 'longform', segments: [
    { index: 1, segmentId: 't1' }, { index: 2, segmentId: 't2' }
  ] };
  nodes = [p1, p2];
  const c1 = { id: 'c1', lfChild: { parentId: 'p1', segmentId: 's1' } };
  const c2 = { id: 'c2', lfChild: { parentId: 'p1', segmentId: 's2' } };
  const c3 = { id: 'c3', lfChild: { parentId: 'p1', segmentId: 's3' } };
  const c4 = { id: 'c4', lfChild: { parentId: 'p1', segmentId: 's4' } };
  const t1 = { id: 't1', lfChild: { parentId: 'p2', segmentId: 't1' } };
  const t2 = { id: 't2', lfChild: { parentId: 'p2', segmentId: 't2' } };
  const normal = { id: 'n1', type: 'image' };
  assert.strictEqual(lfPure.shotOrderOf(c3).idx, 2, '子节点回查父段下标');
  assert.strictEqual(lfPure.shotOrderOf(normal), null, '普通节点没有镜头序');
  const shuffled = [t2, c4, normal, c2, t1, c1, c3];
  shuffled.sort(lfPure.cmpShot);
  assert.deepStrictEqual(shuffled.filter(isChild).map((x) => x.id),
    ['c1', 'c2', 'c3', 'c4', 't1', 't2'], '同父按镜头序、不同父按父节点先后分块');
  assert.strictEqual(lfPure.cmpShot(c1, c3) < 0 && lfPure.cmpShot(c3, c1) > 0, true);
}

/* ---- 3. syncChildren：镜头序变化重排子节点；不覆盖顺序未变的手动摆位 ---- */
const syncBody = slice(LF, '  function syncChildren(n) {', '  lf.syncChildren = syncChildren;');
assert.ok(syncBody.indexOf('_lfChildOrderSig') >= 0, 'syncChildren 要记镜头序签名');
assert.ok(syncBody.indexOf('var reflow =') >= 0 && syncBody.indexOf('if (reflow) {') >= 0,
  'syncChildren 要按镜头序重排');
/* 2026-12-25 口径变更（用户「排版模板全是竖排」）：子节点由单列改为按镜头序的网格，
   槽位仍只由镜头下标 i 决定（childSlot(i, 段数)），原「按下标算位」的意图不变。 */
assert.ok(syncBody.indexOf('c.x = wantX; c.y = wantY;') >= 0 &&
  syncBody.indexOf('var slot = childSlot(i, segs.length);') >= 0 &&
  syncBody.indexOf('wantX = colX + slot.dx, wantY = baseY + slot.dy') >= 0,
  '子节点重排始终按镜头下标算网格槽位');
{
  const colsBody = slice(LF, '  function childCols(total) {', '  lf.childCols = childCols;');
  const g = {};
  vm.runInNewContext(colsBody.replace(/var CHILD_W[^;]*;/, '') + '\nthis.childCols = childCols; this.childSlot = childSlot;',
    Object.assign(g, { CHILD_W: 332, CHILD_GX: 36, CHILD_STEP: 330 }));
  assert.deepStrictEqual([1, 3, 4, 6, 8, 15, 30].map(g.childCols), [1, 3, 4, 3, 4, 5, 5],
    '子节点网格列数口径：≤4 一行、更多按 √(n×1.5) 折行、最多 5 列');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(g.childSlot(6, 15))), { dx: 368, dy: 330 },
    '第 7 段（15 段 5 列）应落第二行第二格');
}
assert.ok(LF.indexOf("if (n.expanded) n._lfChildOrderSig = '';") >= 0,
  '收起再展开要强制按镜头序归位');
assert.ok(LF.indexOf('var touched = ensureShotOrder(n);') >= 0,
  'ensureSegIds 要先把乱序段按镜头号校正');

/* ---- 4. 排版模板：镜头序接入各排序点（源码断言） ---- */
for (const tok of [
  'function shotOf(n)', 'function shotCmp(a, c)', 'function enforceShotLayers(layers)',
  "lf.shotOrderOf(n)", 'shotCmp(a, b) || (clipIdx(a) - clipIdx(b))',
  'var sc = shotCmp(a, b);', 'shotCmp(a, c) || (Number(a.y) || 0) - (Number(c.y) || 0)',
  'return shotCmp(a, c) || ((Number(a.y) || 0) - (Number(c.y) || 0))',
  'function layerShotCmp(a, c)', 'shotCmp(a.root, c.root) || a.sortY - c.sortY',
  'shot: (s.nodes || []).filter', '.sort(function (a, c) { return shotCmp(a, c); })',
  'function withShotClipIndex(fn)', 'function compactShotChildren(s)',
  'withShotClipIndex(function () { orig(); });', 'compactShotChildren(s);'
]) {
  assert.ok(TIDY.indexOf(tok) >= 0, '排版模板缺镜头序接线：' + tok);
}
/* orderLayers / arrayOrder 都要收尾强制镜头序；arrayTranspose 不动子视频节点 */
assert.ok(TIDY.indexOf('return enforceShotLayers(best);') >= 0, 'orderLayers/arrayOrder 收尾没强制镜头序');
assert.ok(TIDY.indexOf('if (shotOf(L[k]) || shotOf(L[k + 1])) continue;') >= 0,
  '阵列局部换位会打乱镜头顺序');

/* 模板纯函数（从源码原样切出执行）：enforceShotLayers / compactShotChildren / withShotClipIndex */
const tidySrc = slice(TIDY, '  function shotOf(n) {', '  function kindGuess(url) {')
  + slice(TIDY, '  function withShotClipIndex(fn) {', '  function runPreset(it, opts) {')
  + slice(TIDY, '  function compactShotChildren(s) {', '  /* —— 分组排版（组合排版）——');
const tidyCtx = { window: null, h3s: () => tidyState };
let tidyState = null;
const tidy = new Function('window', 'h3s',
  tidySrc + '\nreturn { shotCmp, enforceShotLayers, compactShotChildren, withShotClipIndex };')(
  { __longform: { shotOrderOf: lfPure.shotOrderOf, cmpShot: lfPure.cmpShot } },
  () => tidyState
);
{
  const a1 = { id: 'a1', lfChild: { parentId: 'p', segmentId: 's1' }, x: 900, y: 300 };
  const a2 = { id: 'a2', lfChild: { parentId: 'p', segmentId: 's2' }, x: 900, y: 0 };
  const a3 = { id: 'a3', lfChild: { parentId: 'p', segmentId: 's3' }, x: 900, y: 150 };
  nodes = [{ id: 'p', type: 'longform', segments: [
    { index: 1, segmentId: 's1' }, { index: 2, segmentId: 's2' }, { index: 3, segmentId: 's3' }
  ] }];
  const layers = [[a3, a1, a2]];
  tidy.enforceShotLayers(layers);
  assert.deepStrictEqual(layers[0].map((x) => x.id), ['a1', 'a2', 'a3'], '层内子节点按镜头序');

  /* 位置乱序时按镜头序把槽位填回（槽位来自基线模板，不额外挪区） */
  const s = { nodes: [
    nodes[0],
    { id: 'a1', lfChild: { parentId: 'p', segmentId: 's1' }, x: 100, y: 400 },
    { id: 'a2', lfChild: { parentId: 'p', segmentId: 's2' }, x: 100, y: 0 },
    { id: 'a3', lfChild: { parentId: 'p', segmentId: 's3' }, x: 100, y: 200 }
  ] };
  tidyState = s;
  tidy.compactShotChildren(s);
  const pos = s.nodes.slice(1).map((n) => [n.id, n.y]);
  assert.deepStrictEqual(pos, [['a1', 0], ['a2', 200], ['a3', 400]],
    '槽位按阅读序排序后按镜头序依次填回');

  /* 基线模板临时 clipIndex：同父按镜头序、不同父分块；调用结束还原字段 */
  const p2 = { id: 'p2', type: 'longform', segments: [{ index: 1, segmentId: 't1' }] };
  const b1 = { id: 'b1', lfChild: { parentId: 'p', segmentId: 's1' } };
  const b2 = { id: 'b2', lfChild: { parentId: 'p', segmentId: 's3' } };
  const b3 = { id: 'b3', lfChild: { parentId: 'p2', segmentId: 't1' } };
  const b4 = { id: 'b4', lfChild: { parentId: 'p', segmentId: 's2' }, clipIndex: 7 };
  const s2 = { nodes: [nodes[0], p2, b1, b2, b3, b4] };
  nodes = s2.nodes;
  tidyState = s2;
  let seen = null;
  tidy.withShotClipIndex(() => {
    seen = [b1, b4, b2, b3].map((n) => n.clipIndex);
  });
  assert.ok(seen[0] < seen[1] && seen[1] < seen[2], '同父子节点临时 clipIndex 按镜头序递增');
  assert.ok(seen[2] < seen[3], '不同父节点按父先后分块');
  assert.strictEqual(b4.clipIndex, 7, '临时 clipIndex 被还原');
  assert.ok(!('clipIndex' in b1), '原本没有 clipIndex 的节点排完删除字段');
}

/* ---- 5. 导演台：打开校正段序 + 结构变化广播同步 ---- */
const openBody = slice(DIR, '  function openDirector(nodeId, idx) {', '  function closeDirector() {');
assert.ok(openBody.indexOf('lf().ensureSegIds(n)') >= 0 &&
  openBody.indexOf('saveSoon()') >= 0, '打开导演台先校正段序并保存');
const renBody = slice(DIR, '  function renumber(n) {', '  function doSplitGroup(');
assert.ok(renBody.indexOf('draftChanged(n.id);') >= 0, 'renumber 要通知画布重排子节点');
const planBody = slice(DIR, '  function applyPlan(n, data) {', '  function planCutsFromUI(');
assert.ok(planBody.indexOf('draftChanged(n.id);') >= 0, '规划分镜后要同步子节点');

/* ---- 6. 整组执行：按镜头顺序 ---- */
const grpBody = slice(GRP, '  async function runGroup(g) {', '  /* --------------------- 多选连到已有节点');
assert.ok(grpBody.indexOf('lo.cmpShot(na, nb)') >= 0 && grpBody.indexOf('sc ||') >= 0,
  '整组执行排序要先按镜头序再按坐标');

/* ---- 7. 分组块图兄弟边不参与分层 + 无分组模板收尾归位 ---- */
const gbBody = slice(TIDY, '  function groupBlocks(s) {', '  /* 组内有向链');
assert.ok(gbBody.indexOf('var oa = shotOf(byIdNode[c.from]), ob = shotOf(byIdNode[c.to]);') >= 0 &&
  gbBody.indexOf('if (oa && ob && oa.parentId === ob.parentId) return;') >= 0,
  'groupBlocks 未跳过同父兄弟镜头段的衔接边（会按深度把后段顶到下一列）');
assert.ok(TIDY.indexOf('function reflowShotChildren(s)') >= 0 &&
  TIDY.indexOf('function reflowShotPaint(s)') >= 0,
  '缺无分组模板收尾的子节点归位函数');
assert.ok(TIDY.indexOf("n._lfChildOrderSig = '';") >= 0 &&
  TIDY.indexOf('lf.syncChildren(n)') >= 0, '归位要走 syncChildren 并清镜头序签名强制重排');
const reflowBody = slice(TIDY, '  function reflowShotChildren(s) {', '  function reflowShotPaint(s) {');
assert.ok(reflowBody.indexOf('!n.expanded') < 0,
  '收起态父卡的子节点也要归位（否则模板把子节点排散、连线拉到画布底部）');
assert.ok(!/if \(!n \|\| !lf\.isParent\(n\) \|\| /.test(reflowBody),
  'reflowShotChildren 的父卡过滤条件只能是 isParent');
for (const fn of ['compactCategory', 'networkLayout', 'arrayLayout', 'zoneLayout']) {
  const body = TIDY.split('function ' + fn + '(')[1].split('\n  function ')[0];
  assert.ok(body.indexOf('reflowShotPaint(s);') >= 0, fn + ' 收尾没按镜头序归位子节点');
}
const runBody = slice(TIDY, '  function runPreset(it, opts) {', '  /* 基线模板落位后');
const lastFlow = runBody.lastIndexOf('keepLinksFlow()');
const lastReflow = runBody.lastIndexOf('reflowShotPaint(s)');
assert.ok(lastReflow > lastFlow && lastFlow > 0, 'runPreset 收尾要在 keepLinksFlow 之后归位子节点');
/* 拖拽：跨过阈值当次事件就进入 reorder 计算目标位（只动一次不能丢目标） */
assert.ok(DIR.indexOf("      } else {\n        return;\n      }\n    }\n    if (dr.kind === 'reorder') {") >= 0,
  '时间轴拖拽跨阈值后当次未计算落点');
assert.ok((TIDY.match(/reflowShotPaint\(s\);/g) || []).length >= 5,
  '四个模板 + runPreset 都要调用 reflowShotPaint');

console.log('probe_shot_order: 7 组断言全部通过');
