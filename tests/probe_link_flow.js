/* 左右依赖校正探针（node tests/probe_link_flow.js）
 *
 * 2026-12-12 用户口径（截图：「有些左侧的节点放右边，最好遵循左右节点关系，
 * 所有的排版模板都应该类似，如果有左右依赖关系，都需要留空间体现」）：
 * **每一条连线，下游的左缘必须在上游右缘右侧 ≥ FLOW_GAP 处**，中间那段空档
 * 只走连线。旧的「同侧中线」是这条规矩的弱代理，多上游 / 扇出多的画布上照样
 * 把下游排到上游左边。
 *
 * 这里从 canvas-layout-tidy.js 原样切出校正函数执行（不复制实现），锁五条：
 *   1. 下游在左 → 挪到上游右缘 + FLOW_GAP，上游一个像素不动
 *   2. 已经够右 → 不动（幂等，反复点模板不会越排越远）
 *   3. 三层链一趟收敛：每个下游都在它上游右边
 *   4. 多上游：下游必须排在**每一个**上游的右边
 *   5. onlyIds 范围外的不动；目标位被占时往下顺，不压卡
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'canvas-layout-tidy.js');
const src = fs.readFileSync(FILE, 'utf8');

const block = src.slice(src.indexOf('var FLOW_GAP ='), src.indexOf('function runPreset(it, opts)'));
assert.ok(block.includes('function keepLinksFlow'), '切不出左右依赖校正');

function boot(state) {
  const ctx = vm.createContext({
    h3s: () => state,
    boxOf: (n) => ({ w: Number(n.w) || 332, h: Number(n.h) || 244 }),
    place: (n, x, y) => { n.x = x; n.y = y; },
    paintAll: () => {},
    /* 长视频分组依赖（2026-12-22）：本探针节点无 studioRef */
    studioProjects: () => [],
    studioPid: () => ''
  });
  vm.runInContext(block + '\nthis.api = { FLOW_GAP, keepLinksFlow };', ctx);
  return ctx.api;
}

const W = 332, H = 244;
function card(id, x, y, extra) {
  return Object.assign({ id, type: 'image', x, y, w: W, h: H }, extra || {});
}
function state(nodes, conns) {
  return { canvas: { settings: {} }, nodes, connections: conns };
}
function overlaps(a, b) {
  const gap = 2;
  return a.x < b.x + b.w - gap && b.x < a.x + a.w - gap &&
    a.y < b.y + b.h - gap && b.y < a.y + a.h - gap;
}

/* 1. 下游在左：挪到上游右缘 + FLOW_GAP，上游不动 */
{
  const A = card('A', 0, 0), B = card('B', -900, 0);
  const s = state([A, B], [{ from: 'A', to: 'B' }]);
  const L = boot(s);
  L.keepLinksFlow();
  assert.strictEqual(A.x, 0, '上游被搬了（源图是用户的锚，不许动）');
  assert.strictEqual(A.y, 0, '上游被搬了（y）');
  assert.ok(Math.abs(B.x - (W + L.FLOW_GAP)) <= 1, '下游没挪到上游右缘 + 留白：' + B.x);
  assert.ok(!overlaps(A, B), '下游压在上游上');
}

/* 2. 已经够右：幂等 */
{
  const A = card('A', 0, 0), B = card('B', 0 + W + 72, 0);
  const s = state([A, B], [{ from: 'A', to: 'B' }]);
  const L = boot(s);
  const before = B.x;
  L.keepLinksFlow();
  L.keepLinksFlow();
  assert.strictEqual(B.x, before, '已经够右还继续往右推（不幂等）');
}

/* 3. 三层链一趟收敛 */
{
  const A = card('A', 0, 0), B = card('B', -2000, 0), C = card('C', -4000, 0);
  const s = state([A, B, C], [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }]);
  const L = boot(s);
  L.keepLinksFlow();
  assert.ok(B.x >= A.x + W + L.FLOW_GAP - 1, '第二层没在上游右边：' + B.x);
  assert.ok(C.x >= B.x + W + L.FLOW_GAP - 1, '第三层没在第二层右边：' + C.x);
}

/* 4. 多上游：下游要排在每一个上游右边 */
{
  const A = card('A', 0, 0), B = card('B', 2600, 0), shot = card('shot', 300, 700);
  const s = state([A, B, shot], [{ from: 'A', to: 'shot' }, { from: 'B', to: 'shot' }]);
  const L = boot(s);
  L.keepLinksFlow();
  assert.ok(shot.x >= A.x + W + L.FLOW_GAP - 1, '没排在 A 右边');
  assert.ok(shot.x >= B.x + W + L.FLOW_GAP - 1, '没排在 B 右边（多上游只认了一条）');
}

/* 5. onlyIds 范围外不动 + 目标位被占时往下顺、不压卡 */
{
  const A = card('A', 0, 0), B = card('B', -900, 0);
  const blocker = card('blocker', W + 72, 0);
  const s = state([A, B, blocker], [{ from: 'A', to: 'B' }]);
  const L = boot(s);
  L.keepLinksFlow([B.id]);
  assert.ok(B.x >= A.x + W + L.FLOW_GAP - 1, '范围里的下游没被拉正：' + B.x);
  assert.ok(!overlaps(B, blocker), '下游压在挡路卡上了');
  assert.strictEqual(blocker.x, W + 72, '范围外的卡被搬了');

  const B2 = card('B2', -900, 0);
  const s2 = state([A, B2], [{ from: 'A', to: 'B2' }]);
  const L2 = boot(s2);
  L2.keepLinksFlow(['other']);
  assert.strictEqual(B2.x, -900, '不在范围里的下游也被搬了');
}

console.log('probe_link_flow: ok');
