/* 派生卡落位探针（node tests/probe_derived_layout.js）
 *
 * 2026-12-10 用户「位置跑偏了」：画布 0559926d 上「AI 超分」直连「参考图」，
 * 却被排到「高清修复」下面，离它真正的上游 506px。旧实现把一根下的全部后代
 * 不分深度排成一列，且逐个排布时用旧坐标互相占位，越排越远。
 *
 * 这里从 canvas-media-tools.js 原样切出落位逻辑执行（不复制实现），锁四条口径：
 *   1. 生成后只摆这一张，贴它的直接上游，其它兄弟一动不动
 *   2. 被用户拖走的兄弟不再占位，新卡拿第一格而不是被顶下去
 *   3. 手动整理整条链时，同父兄弟依次往下排，且不会被旧坐标互相推挤
 *   4. 深度 2 的节点贴在父节点右侧，不顶到链尾
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'canvas-media-tools.js');
const src = fs.readFileSync(FILE, 'utf8');

function slice(from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error('源码里找不到 ' + from + ' … ' + to);
  return src.slice(a, b);
}

function constOf(name) {
  const m = src.match(new RegExp('var\\s+' + name + '\\s*=\\s*(\\d+)'));
  if (!m) throw new Error('源码里找不到常量 ' + name);
  return Number(m[1]);
}

/* 从 boxOf 起切：卡片整框（cardW/cardH + 24 标题栏）由 media-fit 的 __mf.cardBox
   给；探针里不带 __mf 就走 media-tools 自己的兜底（读 cardW/cardH，再退 w/h）。 */
const code = slice('function boxOf', 'function renderTouched');
const make = new Function('window', 'SPOT_GAP', 'DERIVE_GAP_X', 'SPOT_TRIES',
  code + '\nreturn { deriveSpot: deriveSpot, layoutDerivedTree: layoutDerivedTree,'
  + ' upstreamImage: upstreamImage, consts: { SPOT_GAP: SPOT_GAP, DERIVE_GAP_X: DERIVE_GAP_X } };');
const L = make({}, constOf('SPOT_GAP'), constOf('DERIVE_GAP_X'), constOf('SPOT_TRIES'));

const GAP_X = L.consts.DERIVE_GAP_X;
/* 落位返回中心点、再减半回落左上角，两次 Math.round 会差 1px（负数 .5 向 +∞）。
   1px 容差是这条路本身的舍入，不是布局偏差。 */
function near(actual, expected, msg) {
  assert.ok(Math.abs(actual - expected) <= 1,
    msg + '（实际 ' + actual + '，期望 ' + expected + '）');
}

/* 真实画布 0559926d 的几何：参考图派生了两张 —— 高清修复被用户拖到左上，
   AI 超分留在派生列上。派生列 = 参考图右缘 + DERIVE_GAP_X。 */
function scene() {
  const root = { id: 'root', type: 'image', x: -1013, y: 1134, w: 249, h: 356, cardW: 249, cardH: 356 };
  const hires = { id: 'hires', type: 'image', x: -545, y: 585, w: 249, h: 356, cardW: 249, cardH: 356 };
  const upscale = { id: 'upscale', type: 'image', x: -709, y: 1640, w: 249, h: 356, cardW: 249, cardH: 356 };
  return {
    root, hires, upscale,
    s: {
      nodes: [root, hires, upscale],
      connections: [{ from: 'root', to: 'hires' }, { from: 'root', to: 'upscale' }]
    }
  };
}

/* 1. 生成后只摆这一张：upscale 贴回参考图右侧第一格，hires 完全不动 */
{
  const { s, root, hires, upscale } = scene();
  L.layoutDerivedTree(s, root, [upscale]);
  near(upscale.x, root.x + root.w + GAP_X, 'AI 超分没贴在参考图右侧一列');
  near(upscale.y, root.y, 'AI 超分没拿到第一格（被拖走的兄弟仍在占位）');
  assert.strictEqual(hires.x, -545, '整理新卡时挪动了用户拖走的兄弟（x）');
  assert.strictEqual(hires.y, 585, '整理新卡时挪动了用户拖走的兄弟（y）');
}

/* 2. 手动整理整条链：两张都回到列上，按原上下顺序排，不会越排越远 */
{
  const { s, root, hires, upscale } = scene();
  L.layoutDerivedTree(s, root, [hires, upscale]);
  near(hires.x, root.x + root.w + GAP_X, '整链整理：第一张没对齐列');
  assert.strictEqual(upscale.x, hires.x, '整链整理：同父兄弟没在同一列');
  near(hires.y, root.y, '整链整理：第一张没落在第一格');
  near(upscale.y, hires.y + hires.h + L.consts.SPOT_GAP, '整链整理：第二张间距不对');
  /* 旧实现在这里会跑到 2044 / 2448 —— 用旧坐标互相占位 */
  assert.ok(upscale.y < 1700, '整链整理把卡推得太远：' + upscale.y);
}

/* 3. 深度 2 贴父节点，不顶到链尾 */
{
  const root = { id: 'root', type: 'image', x: -1013, y: 1134, w: 249, h: 356, cardW: 249, cardH: 356 };
  const mid = { id: 'mid', type: 'image', x: -692, y: 1134, w: 249, h: 356, cardW: 249, cardH: 356 };
  const deep = { id: 'deep', type: 'image', x: -692, y: 1538, w: 249, h: 356, cardW: 249, cardH: 356 };
  const s = {
    nodes: [root, mid, deep],
    connections: [{ from: 'root', to: 'mid' }, { from: 'mid', to: 'deep' }]
  };
  L.layoutDerivedTree(s, root, [mid, deep]);
  near(mid.x, root.x + root.w + GAP_X, '第一层没贴根');
  near(deep.x, mid.x + mid.w + GAP_X, '第二层没贴在父节点右侧（顶到链尾了）');
  near(deep.y, mid.y, '第二层没和父节点同高');
}

/* 4. 被无关节点挡道时贴着它的下缘落，不许跳过紧邻的空档 */
{
  const root = { id: 'root', type: 'image', x: -1013, y: 1134, w: 249, h: 356, cardW: 249, cardH: 356 };
  /* 音频卡压在派生列上：x 与派生列重叠，下缘 1170 */
  const audio = { id: 'audio', type: 'image', x: -639, y: 1002, w: 332, h: 168 };
  const upscale = { id: 'upscale', type: 'image', x: -709, y: 1640, w: 249, h: 356, cardW: 249, cardH: 356 };
  const s = {
    nodes: [root, audio, upscale],
    connections: [{ from: 'root', to: 'upscale' }]
  };
  L.layoutDerivedTree(s, root, [upscale]);
  near(upscale.x, root.x + root.w + GAP_X, '被挡道时换列了（该原地贴挡路卡下缘）');
  near(upscale.y, audio.y + audio.h + L.consts.SPOT_GAP, '没贴上挡路卡的下缘，跳过了空档');
}

/* 5. 繁忙画布：派生列远处的一张卡不许把新卡拽下去
 *    2026-12-12 用户「图片节点 15 怎么和原图离这么远，其他图片也都类似」：
 *    旧实现「撞了就取撞车卡的下缘」，一列里有远邻时连锁跳远（实测落到
 *    1082/1462/1842/2222/2602，用户得滚半屏才找到刚点出来的那张）。
 *    现在只认源图行 + 挡路卡下缘（上下 4 格窗口内），取离源图行最近的空档。 */
{
  const root = { id: 'root', type: 'image', x: 0, y: 0, w: 249, h: 356, cardW: 249, cardH: 356 };
  /* 挡路卡正好压在派生列第一格的上半截：下缘 = 0 + 220 + SPOT_GAP = 244 */
  const blockNear = { id: 'near', type: 'image', x: 321, y: 0, w: 332, h: 220 };
  /* 远处的同列卡：旧实现会把它当成「同列兄弟」累加下缘，一路推到 1280 以外 */
  const farCard = { id: 'far', type: 'image', x: 321, y: 900, w: 249, h: 356, cardW: 249, cardH: 356 };
  const upscale = { id: 'upscale', type: 'image', x: 321, y: 2600, w: 249, h: 356, cardW: 249, cardH: 356 };
  const s = {
    nodes: [root, blockNear, farCard, upscale],
    connections: [{ from: 'root', to: 'upscale' }]
  };
  L.layoutDerivedTree(s, root, [upscale]);
  near(upscale.x, root.x + root.w + GAP_X, '繁忙画布：没落在源图右侧那一列');
  near(upscale.y, blockNear.y + blockNear.h + L.consts.SPOT_GAP, '繁忙画布：没贴紧最近的空档');
  assert.ok(upscale.y < 600, '繁忙画布：被远处的同列卡拽下去了（y=' + upscale.y + '）');
  assert.ok(upscale.y + upscale.h <= farCard.y,
    '繁忙画布：新卡与远邻重叠/越界（y=' + upscale.y + '）');
}

/* 6. 派生列这一排被整列占满时换下一列，仍然贴着源图那一行，不往下掉 */
{
  const root = { id: 'root', type: 'image', x: 0, y: 0, w: 249, h: 356, cardW: 249, cardH: 356 };
  const stack = [0, 380, 760, 1140, 1520, 1900, 2280].map((y, i) => ({
    id: 'a' + i, type: 'image', x: 321, y, w: 249, h: 356, cardW: 249, cardH: 356
  }));
  const upscale = { id: 'upscale', type: 'image', x: 321, y: 2600, w: 249, h: 356, cardW: 249, cardH: 356 };
  const s = { nodes: [root].concat(stack, [upscale]), connections: [{ from: 'root', to: 'upscale' }] };
  L.layoutDerivedTree(s, root, [upscale]);
  near(upscale.x, root.x + root.w + GAP_X + upscale.w + GAP_X, '派生列占满时没换到下一列');
  near(upscale.y, root.y, '换列后又往下掉了（该跟源图同高）');
}

/* 7. 上游没连线时不乱贴 */
{
  const orphan = { id: 'orphan', type: 'image', x: 0, y: 0, w: 249, h: 356 };
  const s = { nodes: [orphan], connections: [] };
  assert.strictEqual(L.upstreamImage(s, 'orphan'), null, '无上游却识别出了上游');
}

console.log('probe_derived_layout: ok');
