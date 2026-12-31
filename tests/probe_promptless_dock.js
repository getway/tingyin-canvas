/* 不吃提示词产物（超分 / 放大）的坞与标题探针（node tests/probe_promptless_dock.js）
 *
 * 2026-12-20 用户截图：放大节点（promptless）底栏顶着
 * 「随机可用 · MOSS 文生图 / 16:9 / 1K / ×1 / 参数 / 随机」，
 * 右侧标题停在「放大 · 视频超分 · RelayVSR 2x（」——括号悬在尾巴上。
 *
 * 两条口径（实现都从源码原样切片，不在探针里抄）：
 *   1. paintParams 的早退守卫走 promptlessNode：工具节点与 promptless 产物都不出
 *      生图档位行；普通文生图节点仍照常摆。
 *   2. shortLabel 截断若落在未闭合括号组内，整组退回括号前；canvas-tool-flags
 *      对存量节点的悬括号标题用同一个 shortLabel 重算，且只在确实变了才写（幂等）。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const DOCK = path.join(__dirname, '..', 'static', 'js', 'canvas-node-dock.js');
const MEDIA = path.join(__dirname, '..', 'static', 'js', 'canvas-media-tools.js');
const FLAGS = path.join(__dirname, '..', 'static', 'js', 'canvas-tool-flags.js');

/* ---------- 1. shortLabel：截断不留半个括号 ---------- */
const mediaSrc = fs.readFileSync(MEDIA, 'utf8');
const slStart = mediaSrc.indexOf('var TITLE_MAX = 24;');
const slEnd = mediaSrc.indexOf('function derive(', slStart);
assert.ok(slStart >= 0 && slEnd > slStart, 'canvas-media-tools.js 里找不到 shortLabel');
const shortLabel = new Function(
  mediaSrc.slice(slStart, slEnd) + '\nreturn shortLabel;'
)();

const LABEL = '放大 · 视频超分 · RelayVSR 2x（均衡档）';
const short = shortLabel(LABEL);
assert.strictEqual(short, '放大 · 视频超分 · RelayVSR 2x',
  '截断应退回括号前，不留悬空的「（」');
assert.ok(short.length <= 24, 'shortLabel 不能超过卡头 24 字上限');
assert.ok(!/[（(]$/.test(short), '标题尾巴不能悬着左括号');
assert.strictEqual(shortLabel('短名'), '', '没超长就返回空串（用原名）');

/* 截断落在闭合括号之后：括号组完整就保留 */
const kept = shortLabel('放大 · AB（CD）吗吗吗吗吗吗吗吗吗吗吗吗吗吗吗');
assert.ok(kept.indexOf('（CD）') >= 0, '闭合的括号组不该被吃掉：' + kept);

/* 没括号的长名：仍按 24 字截断并去掉尾巴分隔符 */
const plain = shortLabel('放大到 4K · VOSR2 + SeedVR2 · 极速高清修复');
assert.ok(plain.length <= 24 && !/[\s·\-–—:：,，/|、]$/.test(plain),
  '普通长名截断后不能留分隔符：' + JSON.stringify(plain));

/* ---------- 2. paintParams 守卫：promptless 节点不出参数行，但保留 LoRA 入口 ---------- */
const dockSrc = fs.readFileSync(DOCK, 'utf8');
const plStart = dockSrc.indexOf('function promptlessNode(n) {');
const plEnd = dockSrc.indexOf('function paintToolChrome', plStart);
assert.ok(plStart >= 0 && plEnd > plStart, '找不到 promptlessNode');
const promptlessSrc = dockSrc.slice(plStart, plEnd);

const ppStart = dockSrc.indexOf('function paintParams(n) {');
const guardStart = dockSrc.indexOf("if (!n) { setHidden(holder, true); lastParamSig = ''; return; }", ppStart);
const guardEnd = dockSrc.indexOf('\n    setHidden(holder, false);\n    let sig', guardStart);
assert.ok(ppStart >= 0 && guardStart > ppStart && guardEnd > guardStart,
  'paintParams 里找不到无档位节点的守卫');
const guardSrc = dockSrc.slice(guardStart, guardEnd);
assert.ok(guardSrc.indexOf('promptlessNode(n)') >= 0,
  'paintParams 守卫要统一走 promptlessNode');
assert.ok(guardSrc.indexOf('paramPill(n, 0)') >= 0,
  '无档位节点仍要摆「参数」pill 作为 LoRA 入口');

function makeGuard(opts) {
  opts = opts || {};
  const lora = !!opts.lora;
  return new Function('setHidden', 'isAssetCard', 'isToolNode', 'loraOk', 'paramPill', 'window', `
    ${promptlessSrc}
    return function (n) {
      let lastParamSig = '';
      const holder = { hidden: false, dataset: {}, innerHTML: '' };
      const dock = { querySelector: () => holder };
      (function () {
        ${guardSrc}
      })();
      return { hidden: holder.hidden, html: holder.innerHTML };
    };
  `)((el, v) => { el.hidden = !!v; }, n => !!(n && String(n.id).indexOf('asset') === 0),
    n => !!(n && n.id === 't1'), () => lora, () => '<span class="nd-nd">参数</span>', {});
}

// 2026-12-22 起所有节点都能挂 LoRA：promptless 只摆「参数」pill（不再铺生图档位）
const entryGuard = makeGuard({ lora: true });
const a1 = entryGuard({ id: 'up', type: 'image', promptless: true });
assert.strictEqual(a1.hidden, false, 'promptless 图片产物仍要留 LoRA 入口');
assert.ok(a1.html.indexOf('参数') >= 0 && a1.html.indexOf('16:9') < 0,
  'promptless 产物只能有参数 pill，不能铺比例/清晰度档位');
assert.strictEqual(entryGuard({ id: 'uv', type: 'minimax', promptless: true }).hidden, false,
  'promptless 视频产物仍要留 LoRA 入口');
assert.strictEqual(entryGuard({ id: 'prompt', type: 'prompt' }).hidden, false,
  '提示词节点也要能挂 LoRA');
assert.strictEqual(entryGuard({ id: 'md', type: 'md.markdown' }).hidden, false,
  '文本节点也要能挂 LoRA');
assert.strictEqual(entryGuard({ id: 'asset1', type: 'image', nodeKind: 'asset' }).hidden, false,
  '素材卡也要留 LoRA 入口');
assert.strictEqual(entryGuard({ id: 'g1', type: 'image' }).hidden, false,
  '普通文生图节点仍要摆参数行');
assert.strictEqual(entryGuard({ id: 'g2', type: 'minimax' }).hidden, false,
  '普通视频节点仍要摆参数行');
assert.strictEqual(entryGuard(null).hidden, true, '空节点要藏');
assert.strictEqual(entryGuard({ id: 't1', type: 'image' }).hidden, false,
  '外部工具节点也留 LoRA 入口');

// 厂商通道模型被 loraAllowed 挡掉（loraOk=false）时：没档位的节点整条藏掉
const blocked = makeGuard({ lora: false });
assert.strictEqual(blocked({ id: 'up', type: 'image', promptless: true }).hidden, true,
  '拿不到 LoRA 入口的无档位节点要藏');
assert.strictEqual(blocked({ id: 'assetX', type: 'image' }).hidden, true,
  '素材卡在无 LoRA 入口时仍藏');
assert.strictEqual(blocked({ id: 'md', type: 'md.markdown' }).hidden, true,
  '无 LoRA 入口的文本节点藏参数条');
assert.strictEqual(blocked({ id: 'g1', type: 'image' }).hidden, false,
  '普通生成节点不因厂商判定被整个涂掉（只是不摆 LoRA 入口）');

/* ---------- 3. canvas-tool-flags.healTitles：存量悬括号标题会被修正且幂等 ---------- */
const flagsSrc = fs.readFileSync(FLAGS, 'utf8');
const hStart = flagsSrc.indexOf('function healTitles(s) {');
const hEnd = flagsSrc.indexOf('function tick()', hStart);
assert.ok(hStart >= 0 && hEnd > hStart, 'canvas-tool-flags.js 里找不到 healTitles');
const healSrc = flagsSrc.slice(hStart, hEnd);

const nodes = [
  { id: 'u1', promptless: true, name: LABEL, title: '放大 · 视频超分 · RelayVSR 2x（' },
  { id: 'u2', promptless: true, name: LABEL, title: '我的自定义标题' },
  { id: 'u3', promptless: true, name: LABEL, title: '放大 · 视频超分 · RelayVSR 2x' }
];
let saves = 0;
const st = { healed: [] };
const healTitles = new Function('window', 'state', 'h3', 'repaint', healSrc + '\nreturn healTitles;')(
  { __mt: { shortLabel } },
  st,
  () => ({ scheduleSave: () => { saves += 1; } }),
  () => {}
);

const hit1 = healTitles({ nodes });
assert.deepStrictEqual(hit1, ['u1'], '只有悬括号的旧截断标题要修');
assert.strictEqual(nodes[0].title, '放大 · 视频超分 · RelayVSR 2x', '存量标题要修掉悬括号');
assert.strictEqual(nodes[1].title, '我的自定义标题', '自定义标题不是名字前缀，不碰');
assert.strictEqual(nodes[2].title, '放大 · 视频超分 · RelayVSR 2x', '已修好的标题不再动');
assert.strictEqual(saves, 1, '改了标题要存一次盘');

const hit2 = healTitles({ nodes });
assert.deepStrictEqual(hit2, [], '第二轮不该再算改动（否则 1.5s 存盘循环）');
assert.strictEqual(saves, 1, '幂等：第二遍不再存盘');

/* 已标过 promptless 的老节点不进 targets（apply 轮不到），tick 也必须先跑 healTitles */
const tickStart = flagsSrc.indexOf('function tick() {');
const tickBlock = flagsSrc.slice(tickStart, flagsSrc.indexOf('function start()', tickStart));
assert.ok(tickBlock.indexOf('healTitles(s);') >= 0, 'tick 要在 targets 早退之前跑 healTitles');
assert.ok(tickBlock.indexOf('healTitles(s);') < tickBlock.indexOf('if (!want.length) return;'),
  'healTitles 必须排在 want 空早退前面');

console.log('probe_promptless_dock: ok');
