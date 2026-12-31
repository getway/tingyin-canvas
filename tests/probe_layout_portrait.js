/* 竖版卡片排版探针（node tests/probe_layout_portrait.js）
 *
 * 2026-12-10 用户「排版里面对竖版支持不太好」（截图：三张竖版卡互相压住）。
 * 根因：三个排版模板都在按 n.w / n.h（332×220）算行列，而基线绘制只认
 * cardW / cardH —— 竖版卡实际是 249×370（3:4），行距按 220 走就少 136px，
 * 每张都把下一张压住。
 *
 * 这里从 canvas-layout-tidy.js 原样切出 boxOf / place / packCols / packRows
 * 执行（不复制实现），按真实 __mf.cardBox 口径锁五条：
 *   1. 竖版卡整框是 249×370，不是 332×220
 *   2. w/h 被旧模板写坏（332×220）也按 cardW/cardH 的真尺寸排
 *   3. 竖排一列：行距按各自整框走，两两不相交
 *   4. 横排一行：行距按本行最高卡走，列宽按列对齐
 *   5. 只读模式（分区排版量格子）不写坐标
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'canvas-layout-tidy.js'), 'utf8');
const FIT = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'canvas-media-fit.js'), 'utf8');

function slice(src, from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error('源码里找不到 ' + from + ' … ' + to);
  return src.slice(a, b);
}

/* 真口径：media-fit 的 cardBox（渲染只认 cardW/cardH，整框高再加 24 标题栏）。
   cardBox 依赖 headOf（量标题栏真实高度），headOf 与 HEAD_TALL 在它上方——两段一起切，
   否则探针里调用 cardBox 会打到未定义的 headOf。 */
const cardSrc = slice(FIT, 'var HEAD_TALL = 38;', 'var GAP = 28;')
  + slice(FIT, 'function cardBox(n) {', 'function boxOf(n) {');
const HEAD = 24;
const SPEC = { w: 332, empty: { h: 187 } };
const cardBox = new Function('HEAD', 'SPEC', 'document',
  cardSrc + '\nreturn cardBox;')(HEAD, SPEC, { getElementById: () => null });

const laySrc = slice(SRC, 'var HEAD_H = 24;', 'function heightOf');
const make = new Function('window', 'HEAD_H',
  laySrc + '\nreturn { boxOf: boxOf, place: place, packCols: packCols, packRows: packRows, HEAD_H: HEAD_H };');
const L = make({ __mf: { cardBox: cardBox } }, HEAD);

/* 竖版卡：cardW/cardH 是真值，w/h 故意留成旧模板写坏的 332×220 */
const portrait = (id, y) => ({ id: id, x: 0, y: y || 0, w: 332, h: 220, cardW: 249, cardH: 332 });
const wide = (id, y) => ({ id: id, x: 0, y: y || 0, w: 332, h: 220, cardW: 332, cardH: 187 });
const nine = (id, y) => ({ id: id, x: 0, y: y || 0, w: 332, h: 220, cardW: 187, cardH: 332 });

function overlap(a, b) {
  return a.x < b.x + a.w && b.x < a.x + a.w && a.y < b.y + a.h && b.y < a.y + a.h;
}

/* 1. 整框口径 */
assert.deepStrictEqual(L.boxOf(portrait('p1')), { w: 249, h: 370 }, '3:4 竖版卡整框应是 249×370');
assert.deepStrictEqual(L.boxOf(nine('n1')), { w: 187, h: 370 }, '9:16 竖版卡整框应是 187×370');
assert.deepStrictEqual(L.boxOf(wide('w1')), { w: 332, h: 211 }, '16:9 横版卡整框应是 332×211');

/* 5. 没有 cardW/cardH 的节点（提示词 / 空占位）沿用 w/h，行为不变 */
assert.deepStrictEqual(L.boxOf({ id: 't1', w: 460, h: 120 }), { w: 460, h: 120 },
  '无 cardW/cardH 的节点不该被凭空改尺寸');

/* 2 + 3. 竖排一列：行距按各自整框走，两两不相交 */
const col = [wide('a'), portrait('b'), nine('c'), portrait('d')];
const m = L.packCols(col, 0, 0, 6, 18, true);
for (let i = 0; i < col.length; i++) {
  const b = L.boxOf(col[i]);
  assert.strictEqual(col[i].w, b.w, '落位后 w 应同步成整框宽（' + col[i].id + '）');
  assert.strictEqual(col[i].h, b.h, '落位后 h 应同步成整框高（' + col[i].id + '）');
  for (let k = 0; k < i; k++) {
    assert.ok(!overlap(col[k], col[i]),
      '竖排压住了：' + col[k].id + '(' + col[k].y + ',' + col[k].h + ') 与 '
      + col[i].id + '(' + col[i].y + ',' + col[i].h + ')');
  }
}
assert.ok(m.h >= 211 + 370 * 2 + 211 + 18 * 3, '列高没按四张卡的整框累计');
assert.strictEqual(m.w, 332, '列宽取列内最宽卡');

/* 4. 横排一行：列宽按列对齐，行距按本行最高卡 */
const row = [portrait('r1'), wide('r2'), portrait('r3'), wide('r4'), portrait('r5'), wide('r6')];
const rm = L.packRows(row, 0, 0, 5, 18, true);
for (let i = 0; i < row.length; i++) {
  for (let k = 0; k < i; k++) {
    assert.ok(!overlap(row[k], row[i]), '横排压住了：' + row[k].id + ' 与 ' + row[i].id);
  }
}
assert.strictEqual(row[5].x, row[0].x, '第二行第 1 列应与第一行第 1 列同列（列宽对齐）');
assert.ok(row[5].y >= 370 + 18, '第二行应从第一行最高的竖版卡下面开始');

/* 5. 只读模式：量格子不许动坐标 */
const probe = [portrait('m1'), portrait('m2')];
const before = probe.map((n) => n.x + ',' + n.y);
const mm = L.packCols(probe, 40, 60, 5, 18, false);
assert.deepStrictEqual(probe.map((n) => n.x + ',' + n.y), before, '只读模式写了坐标');
assert.strictEqual(mm.h, 370 * 2 + 18, '只读模式量出来的高不对');

console.log('probe_layout_portrait: 5 组断言全部通过');
