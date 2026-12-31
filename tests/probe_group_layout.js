/* 分组组合排版探针（node tests/probe_group_layout.js）
 *
 * 2026-12-20 用户「当前画布排版重新优化，支持分组排版 … 像这种有分组的要支持
 * 组合排版，避免重新排以后混乱」：有 canvasGroups 的画布，组是组合单元——重排
 * 不许把同组卡片拆到不同列/格、组框压到别人身上。这里从 canvas-layout-tidy.js
 * 原样切出分组排版实现执行（不复制实现），锁七条口径：
 *   1. 块识别：canvasGroups 多成员组各成一块，其余可见节点各成单卡块；隐藏/被吞不排
 *   2. 组内形态：够宽的组（幕卡+一排镜头）保持一排；否则按 √n 折成网格（3×2）
 *   3. 块间不重叠、不穿插：任意两个块的外接矩形互不相交，成员不落进别块里
 *   4. 块内连线：组内有向链按深度分列，下游左缘 ≥ 上游右缘 + FLOW_GAP
 *   5. 块间依赖：块图按深度分列，下游块左缘 ≥ 上游块右缘 + FLOW_GAP
 *   6. 孤立块搁架：分组块在前、散卡在后，按原阅读顺序逐行排；组块先于树区
 *   7. keepLinksFlow 不单搬组块成员（保护集），未分组的下游照常校正
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'canvas-layout-tidy.js');
const src = fs.readFileSync(FILE, 'utf8');

function slice(from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error('切片失败：' + from + ' … ' + to);
  return src.slice(a, b);
}

const CODE = [
  slice('function shotOf', 'function kindGuess'),
  slice('function absorbedIdSet', 'function catGroups'),
  slice('function medOfIndices', 'function netColumns'),
  slice('function hasGroupBlocks', '/* 一组 ='),
  slice('function depthsOf', 'function arrayCols'),
  slice('var FLOW_GAP =', 'function runPreset(it, opts)'),
  slice('var GL = {', '/* 找菜单里某个模板项')
].join('\n');

function boot(state, opts) {
  const o = opts || {};
  const win = { __ab: o.absorbed ? { absorbedIds: () => o.absorbed } : undefined,
    __longform: o.longform };
  const ctx = vm.createContext({
    window: win,
    h3s: () => state,
    boxOf: (n) => ({ w: Number(n.w) || 332, h: Number(n.h) || 244 }),
    place: (n, x, y) => { n.x = x; n.y = y; n.w = Number(n.w) || 332; n.h = Number(n.h) || 244; },
    paintAll: () => {},
    fitAllLike: () => {},
    toastOf: (m) => { ctx.__toast = m; }
  });
  vm.runInContext(CODE + '\nthis.api = { FLOW_GAP, GL, groupLayout, groupBlocks, innerBlock, rankTree, '
    + 'blockComponents, hasGroupBlocks, protectedGrouped, keepLinksFlow };', ctx);
  ctx.api.toast = () => ctx.__toast || '';
  return ctx.api;
}

function card(id, x, y, extra) {
  return Object.assign({ id, type: 'image', x, y, w: 332, h: 244 }, extra || {});
}
function grp(id, name, nodeIds) {
  return { id, name, color: '#6f8dff', nodeIds };
}
function stateOf(nodes, conns, groups, settings) {
  return {
    canvas: { settings: Object.assign({}, groups ? { canvasGroups: groups } : {}, settings || {}) },
    nodes, connections: conns || []
  };
}
function bbox(list) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  list.forEach((n) => {
    x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h);
  });
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, x1, y1 };
}
function hit(a, b) {
  return a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1
    && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1;
}
function assertBlocksApart(blocks, msg) {
  const boxes = blocks.map((b) => ({ b, r: bbox(b.nodes) }));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      assert.ok(!hit(boxes[i].r, boxes[j].r),
        msg + '：块 ' + boxes[i].b.id + ' 与 ' + boxes[j].b.id + ' 相交（'
        + JSON.stringify(boxes[i].r) + ' vs ' + JSON.stringify(boxes[j].r) + '）');
    }
  }
}

/* 主场景：仿「风陵渡口」结构 —— 总览组 3 张横排、第一幕组 6 张横排、
   人物组 6 张竖版（3×2 网格）、Demo 组 1 张；人物组两张 → Demo → 两张成片；
   外加一张散卡、一个隐藏节点、一个被吞的成片壳。 */
function scene(opts) {
  const o = opts || {};
  const nodes = [], conns = [];
  const mk = (id, x, y, extra) => { const n = card(id, x, y, extra); nodes.push(n); return n; };
  /* 总览组（宽横排 3 张） */
  for (let i = 0; i < 3; i++) mk('ov' + i, i * 380, 0);
  /* 第一幕组（宽横排 6 张） */
  for (let i = 0; i < 6; i++) mk('act' + i, i * 380, 340);
  /* 人物组（6 张竖版原始散乱，整体包围盒不是宽横排 → 3×2 网格） */
  const px = [83, 358, 739, 973, 333, 584], py = [1902, 2080, 2092, 2097, 1696, 1708];
  for (let i = 0; i < 6; i++) mk('ch' + i, px[i], py[i], { w: 187, h: 370 });
  /* Demo 组（1 张） */
  mk('demo', 1900, 1770);
  /* 两张未分组的成片 + 一张散卡 + 隐藏节点 + 被吞输出壳 */
  mk('o1', 2934, 1891);
  mk('o2', 2934, 2151);
  mk('stray', 3738, 962);
  mk('hid', -9999, -9999, { hidden: true });
  mk('shell', 5000, 5000, { type: 'output' });
  conns.push({ from: 'ch0', to: 'demo' }, { from: 'ch3', to: 'demo' });
  conns.push({ from: 'demo', to: 'o1' }, { from: 'demo', to: 'o2' });
  conns.push({ from: 'demo', to: 'shell' });
  const groups = [
    grp('g_ov', '总览', ['ov0', 'ov1', 'ov2']),
    grp('g_act', '第一幕', ['act0', 'act1', 'act2', 'act3', 'act4', 'act5']),
    grp('g_ch', '人物', ['ch0', 'ch1', 'ch2', 'ch3', 'ch4', 'ch5']),
    grp('g_demo', 'Demo', ['demo'])
  ];
  const s = stateOf(nodes, conns, groups);
  return L_scene(s, o);
}
function L_scene(s, o) { return { s, L: boot(s, o) }; }

/* 1 + 2 + 3 + 6：块识别 / 组内形态 / 块不重叠 / 搁架顺序 */
{
  const { s, L } = scene({ absorbed: { shell: 1 } });
  const hiddenBefore = [s.nodes.find((n) => n.id === 'hid').x, s.nodes.find((n) => n.id === 'hid').y];
  const shellBefore = [s.nodes.find((n) => n.id === 'shell').x, s.nodes.find((n) => n.id === 'shell').y];
  const info = L.groupLayout();
  assert.ok(info && info.blocks, 'groupLayout 没返回块信息');
  const blocks = info.blocks;
  assert.strictEqual(blocks.length, 7, '块数不对（4 组 + o1/o2/stray，隐藏与被吞不算）：' + blocks.length);
  assert.strictEqual(blocks.filter((b) => b.isGroup).length, 4, '分组块数不对');

  const bOv = blocks.find((b) => b.gid === 'g_ov');
  const bAct = blocks.find((b) => b.gid === 'g_act');
  const bCh = blocks.find((b) => b.gid === 'g_ch');
  /* 宽横排保持一排 */
  const ysOf = (b) => [...new Set(b.nodes.map((n) => n.y))];
  assert.strictEqual(ysOf(bOv).length, 1, '总览组没保持一排：' + JSON.stringify(ysOf(bOv)));
  assert.strictEqual(ysOf(bAct).length, 1, '第一幕组没保持一排：' + JSON.stringify(ysOf(bAct)));
  const xsOv = bOv.nodes.map((n) => n.x).sort((a, b) => a - b);
  for (let i = 1; i < xsOv.length; i++) {
    assert.strictEqual(xsOv[i] - xsOv[i - 1], 332 + L.GL.innerX, '横排组内列距不对');
  }
  /* 竖版 6 张 → 3×2 网格（两行、每行 3 张、列距 187+24） */
  const chByY = {};
  bCh.nodes.forEach((n) => { (chByY[n.y] = chByY[n.y] || []).push(n); });
  assert.strictEqual(Object.keys(chByY).length, 2, '人物组没折成 2 行：' + JSON.stringify(Object.keys(chByY)));
  Object.values(chByY).forEach((row) => {
    assert.strictEqual(row.length, 3, '人物组每行不是 3 张');
    row.sort((a, b) => a.x - b.x);
    assert.strictEqual(row[1].x - row[0].x, 187 + L.GL.innerX, '人物组列距不对');
  });
  /* 块两两不相交（含组块与散卡） */
  assertBlocksApart(blocks, '排版后');
  /* 组块先于树区；未分组孤立散卡收在最底部（不插进分组幕行 / 资产区中间） */
  const treeBlock = blocks.find((b) => b.id === 'g:g_demo');
  const chBlock = blocks.find((b) => b.gid === 'g_ch');
  assert.ok(treeBlock && chBlock, '找不到 Demo / 人物块');
  const isoBlocks = blocks.filter((b) => ['g:g_ov', 'g:g_act'].includes(b.id));
  isoBlocks.forEach((b) => {
    const r = bbox(b.nodes), tr = bbox(chBlock.nodes);
    assert.ok(r.y1 < tr.y, '孤立分组块 ' + b.id + ' 跑到了树区下面');
  });
  const treeBottom = Math.max(bbox(treeBlock.nodes).y1, bbox(chBlock.nodes).y1,
    bbox(blocks.find((b) => b.id === 'n:o1').nodes).y1,
    bbox(blocks.find((b) => b.id === 'n:o2').nodes).y1);
  const strayR = bbox(blocks.find((b) => b.id === 'n:stray').nodes);
  assert.ok(strayR.y > treeBottom, '未分组散卡没排到树区底部之后：' + strayR.y + ' vs ' + treeBottom);
  /* 隐藏节点与被吞输出壳一个像素不动，也不参与 touched */
  const hid = s.nodes.find((n) => n.id === 'hid');
  const shell = s.nodes.find((n) => n.id === 'shell');
  assert.strictEqual(hid.x, hiddenBefore[0]); assert.strictEqual(hid.y, hiddenBefore[1]);
  assert.strictEqual(shell.x, shellBefore[0]); assert.strictEqual(shell.y, shellBefore[1]);
  /* settings.layout 记 group */
  assert.strictEqual(s.canvas.settings.layout, 'group', '没记 layout=group：' + s.canvas.settings.layout);
  /* 散卡排在分组块之后（孤立分组区在上，未分组散卡在树区之后） */
  const ovR = bbox(bOv.nodes), actR = bbox(bAct.nodes);
  assert.ok(ovR.y < actR.y, '总览没排在第一幕上面');
  assert.ok(actR.y < strayR.y, '散卡没排在分组块后面');
}

/* 4：组内有向链 → 按深度分列，下游 ≥ 上游右缘 + FLOW_GAP */
{
  const r = card('r', 0, 0), e = card('e', 500, 0), u = card('u', 100, 0);
  const s = stateOf([r, e, u],
    [{ from: 'r', to: 'e' }, { from: 'e', to: 'u' }],
    [grp('g_chain', '链', ['r', 'e', 'u'])]);
  const L = boot(s);
  L.groupLayout();
  assert.ok(e.x >= r.x + r.w + L.FLOW_GAP, '组内第二张没排到第一张右边留出 FLOW_GAP：' + e.x + ' vs ' + r.x);
  assert.ok(u.x >= e.x + e.w + L.FLOW_GAP, '组内第三张没排到第二张右边留出 FLOW_GAP');
  assert.strictEqual(u.y, r.y, '链上节点没同 y 对齐');
}

/* 5：块间依赖 → 下游块整体在每一个上游块右边（块列距 ≥ FLOW_GAP），多上游也是 */
{
  const a = card('a', 0, 0), b = card('b', 0, 600), out = card('out', 0, 0);
  const s = stateOf([a, b, out],
    [{ from: 'a', to: 'out' }, { from: 'b', to: 'out' }],
    [grp('ga', 'A', ['a']), grp('gb', 'B', ['b']), grp('go', 'Out', ['out'])]);
  /* 组只有一个成员时 hasGroupBlocks 为假，但 groupLayout 仍按块排 */
  const L = boot(s);
  assert.strictEqual(L.hasGroupBlocks(s), false, '单成员组不该触发分组保护');
  const info = L.groupLayout();
  const go = info.blocks.find((x) => x.gid === 'go');
  const ga = info.blocks.find((x) => x.gid === 'ga');
  const gb = info.blocks.find((x) => x.gid === 'gb');
  assert.ok(go.nodes[0].x >= ga.nodes[0].x + ga.nodes[0].w + L.FLOW_GAP, '下游块没在 A 块右边');
  assert.ok(go.nodes[0].x >= gb.nodes[0].x + gb.nodes[0].w + L.FLOW_GAP, '下游块没在 B 块右边');
}

/* 6b：多上游块 → 下游块按上游中心中位数竖向对齐（落在两块中间） */
{
  const a = card('a', 0, 0), b = card('b', 0, 800), m = card('m', 900, 0);
  const s = stateOf([a, b, m],
    [{ from: 'a', to: 'm' }, { from: 'b', to: 'm' }],
    [grp('ga', 'A', ['a']), grp('gb', 'B', ['b']), grp('gm', 'M', ['m'])]);
  const L = boot(s);
  L.groupLayout();
  assert.ok(m.y > a.y + 80 && m.y < b.y, '多上游下游块没落在两块中间：m.y=' + m.y);
}

/* 7：keepLinksFlow 保护分组块成员、不保护散卡 */
{
  const a = card('a', 1000, 0), b = card('b', 0, 0);
  const x = card('x', 1000, 400), y = card('y', 0, 400);
  const s = stateOf([a, b, x, y],
    [{ from: 'a', to: 'b' }, { from: 'x', to: 'y' }],
    [grp('g1', '组', ['a', 'b'])]);
  const L = boot(s);
  const prot = L.protectedGrouped(s);
  assert.ok(prot.a && prot.b, '保护集没覆盖多成员组成员');
  L.keepLinksFlow();
  assert.strictEqual(b.x, 0, '组块成员被 keepLinksFlow 单独搬走了：' + b.x);
  assert.ok(y.x >= x.x + x.w + L.FLOW_GAP, '未分组下游没被校正到右边：' + y.x);
}

/* 8：幂等 —— 连跑两次坐标一致（反复点分组排版不会越排越远） */
{
  const { s, L } = scene();
  L.groupLayout();
  const snap = s.nodes.map((n) => [n.id, n.x, n.y]);
  L.groupLayout();
  s.nodes.forEach((n, i) => {
    assert.strictEqual(n.x, snap[i][1], '第二次排版 ' + n.id + ' x 漂移');
    assert.strictEqual(n.y, snap[i][2], '第二次排版 ' + n.id + ' y 漂移');
  });
}

/* 9：hasGroupBlocks 口径 —— 至少 2 个可见成员才算；hidden/被吞不算成员 */
{
  const a = card('a', 0, 0), b = card('b', 400, 0), h = card('h', 0, 400, { hidden: true });
  const s = stateOf([a, b, h], [], [grp('g', '组', ['a', 'h'])]);
  const L = boot(s);
  assert.strictEqual(L.hasGroupBlocks(s), false, '只有 1 个可见成员也触发了分组保护');
  const s2 = stateOf([a, b, h], [], [grp('g', '组', ['a', 'b'])]);
  assert.strictEqual(L.hasGroupBlocks(s2), true, '两个可见成员没触发分组保护');
}

/* 10：长视频子镜头段合成「镜头网格块」—— 15 段折成 5×3、按镜头序行优先，
   不再一列竖排；两个父卡的子块互不相交，全部在各自父卡右边（2026-12-25） */
{
  const nodes = [card('src', 0, 0), card('pa', 0, 0), card('pb', 0, 0), card('g1', 0, -900), card('g2', 400, -900)];
  const conns = [{ from: 'src', to: 'pa' }, { from: 'src', to: 'pb' }];
  const kids = { pa: 15, pb: 3 };
  Object.keys(kids).forEach((pid) => {
    for (let i = 0; i < kids[pid]; i++) {
      const id = pid + '_k' + i;
      /* 打乱初始坐标（旧版竖列），排完必须按镜头序 */
      nodes.push(card(id, 1977, (kids[pid] - i) * 371, { lfChild: { parentId: pid, idx: i } }));
      conns.push({ from: pid, to: id });
      if (i) conns.push({ from: pid + '_k' + (i - 1), to: id });
    }
  });
  const s = stateOf(nodes, conns, [grp('gg', '组', ['g1', 'g2'])]);
  const longform = {
    shotOrderOf: (n) => (n && n.lfChild ? { parentId: n.lfChild.parentId, idx: n.lfChild.idx } : null),
    cmpShot: (a, c) => a.lfChild.idx - c.lfChild.idx,
    childCols: (t) => (t <= 4 ? Math.max(1, t) : Math.min(5, Math.ceil(Math.sqrt(t * 1.5))))
  };
  const L = boot(s, { longform });
  const info = L.groupLayout();
  const bA = info.blocks.find((b) => b.id === 'lf:pa');
  const bB = info.blocks.find((b) => b.id === 'lf:pb');
  assert.ok(bA && bA.shotGrid && bA.nodes.length === 15, '15 段没合成一个镜头网格块');
  assert.ok(bB && bB.nodes.length === 3, '3 段没合成镜头网格块');
  const rowsA = [...new Set(bA.nodes.map((n) => n.y))].sort((a, b) => a - b);
  const colsA = [...new Set(bA.nodes.map((n) => n.x))];
  assert.strictEqual(rowsA.length, 3, '15 段应折成 3 行：' + rowsA.length);
  assert.strictEqual(colsA.length, 5, '15 段应排 5 列：' + colsA.length);
  const byIdx = bA.nodes.slice().sort((a, b) => a.lfChild.idx - b.lfChild.idx);
  for (let i = 1; i < byIdx.length; i++) {
    const p = byIdx[i - 1], q = byIdx[i];
    assert.ok(q.y > p.y || (q.y === p.y && q.x > p.x), '镜头序没按行优先：第 ' + i + ' 段');
  }
  assert.strictEqual([...new Set(bB.nodes.map((n) => n.y))].length, 1, '3 段应一行排开');
  assertBlocksApart(info.blocks, '镜头网格块');
  const pa = nodes.find((n) => n.id === 'pa'), pb = nodes.find((n) => n.id === 'pb');
  bA.nodes.forEach((n) => assert.ok(n.x >= pa.x + pa.w + L.FLOW_GAP, '子段没在父卡右边'));
  bB.nodes.forEach((n) => assert.ok(n.x >= pb.x + pb.w + L.FLOW_GAP, '子段没在父卡右边'));
}

console.log('probe_group_layout: ok (10 组断言全部通过)');
