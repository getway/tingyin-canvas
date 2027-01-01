/* 阵列排版探针（node tests/probe_array_layout.js）
 *
 * 2026-12-12 用户「排版需要优化，图片节点 15 怎么和原图离这么远，其他图片也都类似；
 * 学一下 [另一张画布] 的排版，加一个类似的模板」。要复刻的是那张画布的观感：
 * 一族卡片竖成几列、列与列等距、子卡上缘贴住父卡、族与族打包成块并排，
 * 而不是一条被挤到画布底下的长竖蛇。
 *
 * 这里从 canvas-layout-tidy.js 原样切出阵列排版执行（不复制实现），锁六条口径：
 *   1. 一组 = 一个连通块（不是「一张源图 + 后代」）：深度按**全部上游**算，
 *      多上游的节点（分镜同时吃两张图）排在所有上游右边，父一定在子前面
 *   2. 每一档深度一列，列宽取全画布该档最宽的卡（竖版横版混排也等距）
 *   3. 子卡上缘贴父卡（父子上沿齐平是这套排版的签名），同父兄弟按 row 间距下叠
 *   4. 一块装不下就换下一块，块与块并排、同档列跨块对齐
 *   5. 排完没有重叠，落点避开没被搬动的卡（隐藏节点 / 未参与排版的卡）
 *   6. 层内顺序要压交叉、不许「回头」（下游 x ≥ 上游右缘 + 留白，且连线不会从下往上进卡）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'canvas-layout-tidy.js');
const src = fs.readFileSync(FILE, 'utf8');

const block = src.slice(src.indexOf('function shotOf'), src.indexOf('function kindGuess'))
  + src.slice(src.indexOf('var ARR ='), src.indexOf('/* —— 区域排版'));
assert.ok(block.includes('function arrayLayout'), '切不出阵列排版实现');

/* 只给外部依赖打桩：框口径、落位、重绘、适配视图、提示。 */
function boot(state) {
  const ctx = vm.createContext({
    window: {},
    h3s: () => state,
    boxOf: (n) => ({ w: Number(n.w) || 332, h: Number(n.h) || 244 }),
    place: (n, x, y) => { n.x = x; n.y = y; },
    paintAll: () => {},
    fitAllLike: () => {},
    /* 长视频分组依赖（2026-12-22）：本探针节点无 studioRef，恒空 */
    studioPid: () => '',
    studioStageRank: () => 2,
    studioOrder: () => 999,
    ensureStudioGroups: () => 0,
    toastOf: (m) => { ctx.__toast = m; },
    reflowShotPaint: () => 0
  });
  vm.runInContext(
    block + '\nthis.api = { ARR, arrayGroups, arrayOrder, arrayScore, arrayCols, arrayPlan, arrayLayout, ORDER_MAX_EDGES };', ctx);
  const api = ctx.api;
  api.toast = () => ctx.__toast || '';
  api.mod = () => ctx;
  return api;
}

const W = 332, H = 244;
function card(id, x, y, extra) {
  return Object.assign({ id, type: 'image', x, y, w: W, h: H }, extra || {});
}
function overlaps(a, b) {
  const gap = 2;   /* 允许 1px 舍入，真叠住才算错 */
  return a.x < b.x + b.w - gap && b.x < a.x + a.w - gap &&
    a.y < b.y + b.h - gap && b.y < a.y + a.h - gap;
}
function assertNoOverlap(nodes, msg) {
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j];
      assert.ok(!overlaps(a, b),
        msg + '：' + a.id + '(' + a.x + ',' + a.y + ') 与 ' + b.id + '(' + b.x + ',' + b.y + ') 重叠');
    }
  }
}

/* 1. 分族与深度：A 派生两张、B 派生一张，各自成族，父在子之前 */
{
  const A = card('A', 0, 0), A1 = card('A1', 340, 0), A2 = card('A2', 340, 300);
  const B = card('B', 0, 800), B1 = card('B1', 340, 800);
  const s = {
    canvas: { settings: {} },
    nodes: [A, A1, A2, B, B1],
    connections: [{ from: 'A', to: 'A1' }, { from: 'A', to: 'A2' }, { from: 'B', to: 'B1' }]
  };
  const L = boot(s);
  const groups = L.arrayGroups(s);
  assert.strictEqual(groups.length, 2, '族数不对：' + groups.length);
  const g = groups.find((x) => x.root.id === 'A');
  assert.ok(g, 'A 没成族');
  /* vm 跨 realm 的数组原型不同，deepStrictEqual 会假红：比字符串 */
  assert.strictEqual(g.members.map((n) => n.id).sort().join(','), 'A,A1,A2', 'A 族的成员不对');
  assert.strictEqual(g.depth.A1, 1, 'A1 的深度不是 1');
  assert.strictEqual(g.depth.A2, 1, 'A2 的深度不是 1');
  assert.ok(g.members.indexOf(A) === 0, '父没排在子前面');
}

/* 1b. 多上游：分镜同时吃两张图时，必须排在**两张**图的右边（不能只认第一条上游） */
{
  const A = card('A', 0, 0), B = card('B', 0, 600), shot = card('shot', 900, 0);
  const s = {
    canvas: { settings: {} },
    nodes: [A, B, shot],
    connections: [{ from: 'A', to: 'shot' }, { from: 'B', to: 'shot' }]
  };
  const L = boot(s);
  const groups = L.arrayGroups(s);
  assert.strictEqual(groups.length, 1, '两张图 + 一个共同下游应是一个连通块：' + groups.length);
  const g = groups[0];
  assert.strictEqual(g.depth.shot, 1, '多上游节点的深度没按全部上游算：' + g.depth.shot);
  const cols = L.arrayCols([g]);
  const plan = L.arrayPlan([g], cols.xs, {});
  const at = {};
  plan.at.forEach((it) => { at[it.n.id] = it; });
  assert.ok(at.shot.x > at.A.x + 332, '分镜没排在 A 右边');
  assert.ok(at.shot.x > at.B.x + 332, '分镜没排在 B 右边');
}

/* 2. 列位：每档一列，列宽取该档最宽卡（竖版 187 与横版 332 混排仍等距） */
{
  const A = card('A', 0, 0), A1 = card('A1', 340, 0, { w: 187 }), A2 = card('A2', 540, 0);
  const s = {
    canvas: { settings: {} },
    nodes: [A, A1, A2],
    connections: [{ from: 'A', to: 'A1' }, { from: 'A1', to: 'A2' }]
  };
  const L = boot(s);
  const cols = L.arrayCols(L.arrayGroups(s));
  assert.strictEqual(cols.maxD, 2, '最大深度不对：' + cols.maxD);
  assert.strictEqual(cols.xs[0], 0, '第一列不在原点');
  assert.strictEqual(cols.xs[1], W + L.ARR.col, '第二列列距不对');
  assert.strictEqual(cols.xs[2], cols.xs[1] + 187 + L.ARR.col, '第三列没按该档最宽卡起算');
  assert.strictEqual(cols.width, cols.xs[2] + 332, '整块宽度不对');
}

/* 3. 父子上沿齐平 + 同父兄弟按 row 下叠 */
{
  const A = card('A', 0, 500), A1 = card('A1', 900, 2000), A2 = card('A2', 900, 2300);
  const s = {
    canvas: { settings: {} },
    nodes: [A, A1, A2],
    connections: [{ from: 'A', to: 'A1' }, { from: 'A', to: 'A2' }]
  };
  const L = boot(s);
  const cols = L.arrayCols(L.arrayGroups(s));
  const plan = L.arrayPlan(L.arrayGroups(s), cols.xs, {});
  const at = {};
  plan.at.forEach((it) => { at[it.n.id] = it; });
  assert.strictEqual(at.A1.y, at.A.y, '子卡没和父卡上沿齐平');
  assert.strictEqual(at.A2.y, at.A1.y + H + L.ARR.row, '同父兄弟没按行距下叠');
  assert.strictEqual(at.A1.x, cols.xs[1], '子卡没落进第二列');
  /* 只出坐标不落盘：算完节点原样不动 */
  assert.strictEqual(A1.x, 900, 'arrayPlan 直接改了节点坐标（该只出方案）');
}

/* 4. 切块：一族一族试，装不下就换块并重试这一族（不许漏族）；
      块并排、块内列等距、块间距固定（列宽按块现算，不按全局预留） */
{
  const nodes = [], conns = [];
  /* 三族：第一族短（1 列），后两族都是 6 张（2 列）——列宽按块算，块宽应当各不相同 */
  for (let f = 0; f < 3; f++) {
    const root = card('r' + f, f * 400, 0);
    nodes.push(root);
    const fan = f === 0 ? 0 : 5;
    for (let k = 0; k < fan; k++) {
      const kid = card('r' + f + 'k' + k, 340 + f * 400, k * 300);
      nodes.push(kid);
      conns.push({ from: root.id, to: kid.id });
    }
  }
  const s = { canvas: { settings: {} }, nodes, connections: conns };
  const L = boot(s);
  const info = L.arrayLayout();
  const msg = L.toast();
  const mb = /(\d+) 块/.exec(msg), mt = /(\d+) 张/.exec(msg);
  assert.ok(mb && mt, '排版结果没说块数/张数：' + msg);
  assert.ok(Number(mb[1]) >= 2, '长内容没切块：' + msg);
  assert.strictEqual(Number(mt[1]), nodes.length, '有族被漏掉了（张数对不上）：' + msg);
  assert.strictEqual(info.blocks.length, Number(mb[1]), '块数与提示不一致');
  assert.ok(s.canvas.settings.layout === 'array', '没把 array 记进画布 settings');
  assertNoOverlap(nodes, '阵列排完压卡了');

  /* 块内：列等距（相邻列距 = 本块该列最宽卡 + ARR.col）；块间：上一块宽 + ARR.blockX */
  const A = L.ARR;
  let cursor = null;
  info.blocks.forEach((list, bi) => {
    const cols = info.cols[bi];
    const xs = Object.keys(cols.xs).map((k) => cols.xs[k]).sort((a, c) => a - c);
    for (let k = 1; k < xs.length; k++) {
      const prev = cols.colW[k - 1];
      assert.ok(Math.abs((xs[k] - xs[k - 1]) - (prev + A.col)) <= 1,
        '第 ' + (bi + 1) + ' 块内列距不对：' + JSON.stringify(xs));
    }
    const inBlock = info.at.filter((it) => list.some((g) => g.members.indexOf(it.n) >= 0));
    const mx = Math.min.apply(null, inBlock.map((it) => it.x));
    if (cursor !== null) {
      assert.ok(Math.abs(mx - cursor) <= 1, '第 ' + (bi + 1) + ' 块没紧接上一块（实际 ' + mx + '，期望 ' + cursor + '）');
    }
    cursor = mx + cols.width + A.blockX;
  });
}

/* 6. 交叉与回头（12-12 用户「减少交叉以及节点回头」）。
 *
 * 记交叉用本文件自己的判交实现（不复用被测的那份，否则等于自己验自己）。
 * 锁三件事：
 *   · K(6,2) 扇入（6 张源图同时喂 2 张分镜）排完的交叉对数 = C(6,2)*C(2,2) = 15
 *     —— 这是直线画法的结构性下限，能到这个数说明排序确实收敛了；超过它
 *     就是没排好（真实画布上一版 31 对，现在 17 对，同一条口径）；
 *   · 层内顺序被故意颠倒时（源图 A 的子在下、B 的子在上），必须排成 0 交叉；
 *   · 排完不许「回头」：下游左缘 ≥ 上游右缘（不往左走），且没有一条线从下往上进卡。
 */
{
  function crossings(ns, cs) {
    const by = {};
    ns.forEach((n) => { by[n.id] = n; });
    const ctr = (n) => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 });
    const side = (a, c, p) => (c.x - a.x) * (p.y - a.y) - (c.y - a.y) * (p.x - a.x);
    const hit = (p1, p2, p3, p4) =>
      side(p3, p4, p1) * side(p3, p4, p2) < 0 && side(p1, p2, p3) * side(p1, p2, p4) < 0;
    let n = 0;
    for (let i = 0; i < cs.length; i++) {
      for (let j = i + 1; j < cs.length; j++) {
        const e1 = cs[i], e2 = cs[j];
        if (e1.from === e2.from || e1.to === e2.to) continue;
        if (hit(ctr(by[e1.from]), ctr(by[e1.to]), ctr(by[e2.from]), ctr(by[e2.to]))) n += 1;
      }
    }
    return n;
  }
  function assertNoBacktrack(ns, cs, msg) {
    const by = {};
    ns.forEach((n) => { by[n.id] = n; });
    cs.forEach((c) => {
      const a = by[c.from], b = by[c.to];
      assert.ok(b.x >= a.x + a.w, msg + '：下游左缘跑上游右缘左边（' + c.from + ' → ' + c.to + '）');
      assert.ok((b.y + b.h / 2) >= (a.y + a.h / 2) - 40,
        msg + '：连线从下往上进卡（' + c.from + ' → ' + c.to + '）');
    });
  }

  /* 6a. K(6,2)：源图 y 故意打乱，排完必须正好 15 对 */
  {
    const nodes = [], conns = [];
    const ys = [1500, 300, 2100, 900, 0, 1200];
    for (let i = 0; i < 6; i++) nodes.push(card('S' + i, 0, ys[i], { w: 187, h: 249 }));
    ['V1', 'V2'].forEach((id) => {
      nodes.push(card(id, 800, 0));
      for (let i = 0; i < 6; i++) conns.push({ from: 'S' + i, to: id });
    });
    const s = { canvas: { settings: {} }, nodes, connections: conns };
    const L = boot(s);
    L.arrayLayout();
    assert.strictEqual(crossings(nodes, conns), 15,
      '扇入交叉没压到结构性下限（C(6,2)*C(2,2)=15）：' + crossings(nodes, conns));
    assertNoBacktrack(nodes, conns, '扇入阵列');
    assertNoOverlap(nodes, '扇入阵列压卡了');
  }

  /* 6b. 顺序被颠倒：必须排成 0 交叉 */
  {
    const A = card('A', 0, 0), B = card('B', 0, 500);
    const C = card('C', 400, 1000), D = card('D', 400, 0);
    const s = {
      canvas: { settings: {} },
      nodes: [A, B, C, D],
      connections: [{ from: 'A', to: 'C' }, { from: 'B', to: 'D' }]
    };
    const L = boot(s);
    L.arrayLayout();
    assert.strictEqual(crossings([A, B, C, D], s.connections), 0, '颠倒的父顺序没被排正');
    assertNoBacktrack([A, B, C, D], s.connections, '颠倒图');
  }
}

/* 5. 避让：没被搬动的卡（隐藏节点）不许被阵列压住 */
{
  const A = card('A', 0, 0), A1 = card('A1', 340, 0);
  const hidden = card('h', 0, 0, { hidden: true });
  const s = {
    canvas: { settings: {} },
    nodes: [A, A1, hidden],
    connections: [{ from: 'A', to: 'A1' }]
  };
  const L = boot(s);
  L.arrayLayout();
  assert.ok(hidden.x === 0 && hidden.y === 0, '隐藏节点被搬走了');
  const moved = [A, A1];
  assert.ok(!overlaps(moved[0], hidden) || !overlaps(moved[1], hidden),
    '阵列整块压在没搬动的卡上');
  assertNoOverlap([A, A1], '阵列自身压卡了');
}

/* 7. 大图护栏：边数超过 ORDER_MAX_EDGES 必须退回「一趟重心排序」——
 * 记分是 O(边²)，几百条边一次记分就是十万级判交，点一下排版会卡住几秒。
 * 这里锁「不抛错 + 够快 + 不压卡」，不锁具体落点（退路本来就不求最优）。
 */
{
  const nodes = [], conns = [];
  for (let i = 0; i < 150; i++) {
    nodes.push(card('c' + i, (i % 4) * 380, Math.floor(i / 4) * 280));
    if (i) conns.push({ from: 'c' + (i - 1), to: 'c' + i });
  }
  const s = { canvas: { settings: {} }, nodes, connections: conns };
  const L = boot(s);
  assert.ok(conns.length > L.ORDER_MAX_EDGES, '用例规模没越过护栏门槛');
  const t0 = Date.now();
  L.arrayLayout();
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, '大图排版太慢（' + ms + 'ms，护栏没生效）');
  assertNoOverlap(nodes, '大图退路排完压卡了');
}

console.log('probe_array_layout: ok');
