/* 长视频分组排版探针（node tests/probe_longvideo_grouping.js）
 * 2026-12-22 用户「默认给长视频分节点分组，避免排序到其他长视频节点下」：
 * 从 canvas-layout-tidy.js 原样切出长视频分组实现（不复制），锁四条：
 *   1. 分块计划：两个长视频各成一块、块间不重叠，组内资产列+分镜段序网格
 *   2. 分镜分组按项目拆开，乙的段不排进甲的网格
 *   3. 列内收段：同项目节点连续，不交替
 *   4. 老节点 studioRef 无 order 时靠标题「镜N」认段序
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'canvas-layout-tidy.js');
const src = fs.readFileSync(FILE, 'utf8');

function slice(from, to) {
  const a = src.indexOf(from), b = src.indexOf(to);
  assert.ok(a >= 0 && b > a, '切不出实现：' + from);
  return src.slice(a, b);
}
const helpers = slice('var NO_EPISODE', 'function episodeTitleOf');
const packs = slice('function packCols', 'function heightOf');
const blocks = slice('var STUDIO_GAP', '/* —— 多选对齐');

function boot(state) {
  const ctx = vm.createContext({
    console,
    window: {},
    h3s: () => state,
    boxOf: (n) => ({ w: Number(n.w) || 332, h: Number(n.h) || 244 }),
    place: (n, x, y) => { n.x = x; n.y = y; },
    paintAll: () => {},
  });
  vm.runInContext(helpers + packs + blocks +
    '\nthis.api = { studioProjects, studioBlockPlan, shotGroups,' +
    ' partitionStudio, sortStudioContiguous, studioOrder, ensureStudioGroups };', ctx);
  return ctx.api;
}

function node(pid, stage, order, x, y, extra) {
  return Object.assign({
    id: pid + '-' + stage + '-' + order,
    type: stage === 'board' ? 'minimax' : 'image',
    title: stage === 'board' ? '镜' + (order + 1) : '资产' + order,
    x, y, w: stage === 'board' ? 380 : 332, h: 244,
    studioRef: { project_id: pid, stage, item_id: stage + order, order,
                 project_title: '项目' + pid },
  }, extra || {});
}

/* 两条长视频节点故意交替摆（旧同步的落位），计划必须收成两块 */
function fixture() {
  const nodes = [];
  for (let i = 0; i < 3; i++) {
    nodes.push(node('A', 'asset', i, 80, 80 + i * 478));
    nodes.push(node('B', 'asset', i, 80, 319 + i * 478));
  }
  for (let i = 0; i < 6; i++) {
    nodes.push(node('A', 'board', i, 560, 80 + i * 478));
    if (i < 5) nodes.push(node('B', 'board', i, 560, 319 + i * 478));
  }
  nodes.push({ id: 'loose', type: 'prompt', title: '散节点', x: 0, y: 4000, w: 300, h: 134 });
  return { nodes, connections: [], canvas: { settings: {} } };
}

const state = fixture();
const api = boot(state);
const plan = api.studioBlockPlan(state);
assert.strictEqual(plan.blocks.length, 2, '两个长视频应各成一块');
const [ba, bb] = plan.blocks;
assert.ok(bb.y >= ba.y + ba.h, '乙块必须整块在甲块下方，不交替');
const pos = {};
plan.at.forEach((it) => { pos[it.n.id] = it; });
for (let i = 0; i < 5; i++) {
  const a = pos['A-board-' + i], b = pos['A-board-' + (i + 1)];
  assert.ok(b.y > a.y || (b.y === a.y && b.x > a.x), '甲段序左→右上→下');
}
assert.ok(pos['B-board-0'].y >= ba.y + ba.h, '乙镜1 不在甲块里');
/* 无重叠 */
const rects = plan.at.map((it) => ({
  id: it.n.id, x: it.x, y: it.y, w: it.n.w, h: it.n.h }));
for (let i = 0; i < rects.length; i++) {
  for (let j = i + 1; j < rects.length; j++) {
    const a = rects[i], b = rects[j];
    assert.ok(!(a.x < b.x + b.w && b.x < a.x + a.w &&
                a.y < b.y + b.h && b.y < a.y + a.h),
      a.id + ' 与 ' + b.id + ' 重叠');
  }
}

/* 分镜分组按项目拆 */
const shots = api.shotGroups(state);
assert.strictEqual(shots.length, 2, '分镜应按长视频拆成两组');
assert.strictEqual(shots.map((p) => p[1].length).join(','), '6,5');

/* 列内收段 */
const col = [node('A', 'board', 0, 0, 0), node('B', 'board', 0, 0, 0),
             node('A', 'board', 1, 0, 0), node('B', 'board', 1, 0, 0)];
assert.strictEqual(api.partitionStudio(col).map((n) => n.id).join(','),
  'A-board-0,A-board-1,B-board-0,B-board-1');

/* 老节点无 order：标题镜N 兜底 */
const old = node('A', 'board', 2, 0, 0);
delete old.studioRef.order;
assert.strictEqual(api.studioOrder(old), 2);

/* 自动建组：两组、成员齐；dismissed 后不重建 */
api.ensureStudioGroups(state);
let groups = state.canvas.settings.canvasGroups;
assert.strictEqual(groups.length, 2);
assert.strictEqual(groups[0].nodeIds.length, 9);
state.canvas.settings.canvasGroups = groups.filter(
  (g) => g.studioProjectId !== 'A');
state.canvas.settings.studioGroupDismissed = { A: true };
api.ensureStudioGroups(state);
groups = state.canvas.settings.canvasGroups;
assert.ok(!groups.some((g) => g.studioProjectId === 'A'),
  '手动解组后不许自动重建');

/* 手动长视频（2026-12-22 全流程 P1）：创建即默认建组、两条不混排、
   增量段只进自己组、手动解组不重建——与导演台同步同一套口径 */
function manualState() {
  return {
    nodes: [
      { id: 'lf_one', type: 'longform', name: '', x: 80, y: 80, w: 430, h: 266,
        prompt: '长视频一：少女清晨在山间小路上奔跑' },
      { id: 'lf_two', type: 'longform', name: '', x: 80, y: 500, w: 430, h: 266,
        prompt: '长视频二：夜晚海边灯塔与渔船' },
      { id: 'seg_b', type: 'minimax', title: '镜2', x: 900, y: 80, w: 380, h: 280,
        longformRef: { node_id: 'lf_one', order: 1 } },
      { id: 'seg_a', type: 'minimax', title: '镜1', x: 560, y: 80, w: 380, h: 280,
        longformRef: { node_id: 'lf_one', order: 0 } },
      { id: 'loose2', type: 'prompt', title: '散节点', x: 0, y: 2000, w: 300, h: 134 },
    ],
    connections: [], canvas: { settings: {} },
  };
}
const mState = manualState();
const mApi = boot(mState);
mApi.ensureStudioGroups(mState);
let mGroups = mState.canvas.settings.canvasGroups;
assert.strictEqual(mGroups.length, 2, '两条手动长视频各建一组');
const gOne = mGroups.find((g) => g.longformNodeId === 'lf_one');
const gTwo = mGroups.find((g) => g.longformNodeId === 'lf_two');
assert.ok(gOne && gTwo, '手动组带 longformNodeId');
assert.strictEqual(gOne.id, 'grp_longform_lf_one');
assert.ok(gOne.name.endsWith('· 长视频'), '组名与导演台同口径: ' + gOne.name);
assert.strictEqual(gOne.nodeIds.slice().sort().join(','),
  'lf_one,seg_a,seg_b', '段节点进自己组');
assert.strictEqual(gTwo.nodeIds.join(','), 'lf_two', '另一条长视频不混入');
/* 整块排布：两块纵向分开，段序左→右 */
const mPlan = mApi.studioBlockPlan(mState);
assert.strictEqual(mPlan.blocks.length, 2);
assert.ok(mPlan.blocks[1].y >= mPlan.blocks[0].y + mPlan.blocks[0].h,
  '手动长视频整块排布不混排');
const mPos = {};
mPlan.at.forEach((it) => { mPos[it.n.id] = it; });
assert.ok(mPos.seg_b.x > mPos.seg_a.x, '段序左→右');
assert.ok(mPos.lf_two.y >= mPlan.blocks[0].y + mPlan.blocks[0].h,
  '第二条长视频不在第一块里');
/* 增量段：新段只进自己组，不抢已在别组的节点 */
mState.nodes.push({ id: 'seg_c', type: 'minimax', title: '镜3',
  x: 1240, y: 80, w: 380, h: 280,
  longformRef: { node_id: 'lf_one', order: 2 } });
mApi.ensureStudioGroups(mState);
mGroups = mState.canvas.settings.canvasGroups;
assert.strictEqual(mGroups.length, 2, '增量段不新建组');
assert.ok(mGroups.find((g) => g.longformNodeId === 'lf_one')
  .nodeIds.includes('seg_c'), '增量段进自己组');
assert.ok(!mGroups.find((g) => g.longformNodeId === 'lf_two')
  .nodeIds.includes('seg_c'), '增量段不进别组');
/* 手动解组：dismissed 后不重建，另一条不受影响 */
mState.canvas.settings.canvasGroups = mGroups.filter(
  (g) => g.longformNodeId !== 'lf_one');
mState.canvas.settings.studioGroupDismissed = { 'manual:lf_one': true };
mApi.ensureStudioGroups(mState);
mGroups = mState.canvas.settings.canvasGroups;
assert.ok(!mGroups.some((g) => g.longformNodeId === 'lf_one'),
  '手动解组后不许自动重建手动组');
assert.ok(mGroups.some((g) => g.longformNodeId === 'lf_two'),
  '另一条长视频组保留');

console.log('probe_longvideo_grouping: OK');
