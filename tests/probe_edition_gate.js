/* 版本门渲染的探针（node tests/probe_edition_gate.js）。
 *
 * 直接整份执行 `static/js/edition-gate.js`（不切片、不复制实现 —— 复制就会漂），
 * 用最小 DOM stub + mock fetch 喂一份「只剩豆包、且不可用」的能力清单，
 * 钉住四件事：
 *
 *   1. 卡里必须出现「内部版专享」、功能名、联系方式；没有配获取链接时不画「获取」行；
 *   2. `/internal?f=doubao` 进来时展开豆包那一项；
 *   3. 只有一项能力时**不摆能力清单表**（一张卡够了，同一句话不说两遍）；
 *   4. `EG.has()` 与后端 `available` 同义 —— 前端不许自己另判一套。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'edition-gate.js');
const src = fs.readFileSync(FILE, 'utf8');
/* 页面里 `esc()` 是 lib/dom.js 的一行别名（统一出口注入到每个页面），所以这里
   也得先装它再跑 edition-gate —— 少装一次，卡一渲染就 `TingyinDOM is undefined`，
   而那是探针的装载顺序错了，不是页面坏了（2026-12-12 实测）。 */
const DOM_LIB = fs.readFileSync(
  path.join(__dirname, '..', 'static', 'js', 'lib', 'dom.js'), 'utf8');

const HOW = {
  url: '',
  contact: 'shentingchuan123',
  note: '本项目开源免费。',
};
const FEATURES = {
  doubao: {
    name: 'doubao', label: '豆包', tag: '本机浏览器',
    summary: '用你本机浏览器里已登录的豆包账号出片。',
    detail: '账号登录、额度看管、参考图上传与产物回收。',
    available: false, how: HOW,
  },
};

function makeDoc() {
  const store = { egMount: { id: 'egMount', innerHTML: '' }, egTitle: { id: 'egTitle', textContent: '' } };
  return {
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    documentElement: {},
    addEventListener() {},
    getElementById(id) { return store[id] || null; },
    createElement() {
      return { style: {}, setAttribute() {}, appendChild() {}, classList: { add() {} } };
    },
    removeChild() {},
    _store: store,
  };
}

function boot(search) {
  const doc = makeDoc();
  const win = {};
  const ctx = {
    window: win,
    document: doc,
    console,
    Promise,
    setTimeout,
    URLSearchParams,
    navigator: {},
    location: { search, pathname: '/doubao', href: 'http://127.0.0.1:3211/doubao' + search },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ features: FEATURES }) }),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(DOM_LIB, ctx, { filename: 'lib/dom.js' });
  vm.runInContext(src, ctx, { filename: 'edition-gate.js' });
  return { EG: win.EG, doc };
}

(async () => {
  // 1) 卡内容
  const a = boot('');
  await a.EG.load();
  assert.strictEqual(a.EG.has('doubao'), false, '后端说不可用，前端就得是不可用');
  const card = a.EG.card('doubao');
  [['内部版专享', '缺"内部版专享"标签'],
    ['豆包', '缺功能名'],
    ['本机浏览器', '缺档位标签'],
    ['用你本机浏览器里已登录的豆包账号出片', '缺一句话说明'],
    ['shentingchuan123', '缺联系方式'],
  ].forEach(([needle, msg]) => assert.ok(card.includes(needle), msg));
  assert.ok(!card.includes('了解内部版'), '没配获取链接时不能画「获取」行');
  assert.ok(card.includes('eg-card'), '卡没有根类名，样式挂不上');

  // 2) /internal?f=doubao：展开豆包；只有一项时不摆能力清单表
  const b = boot('?f=doubao');
  await b.EG.load();
  b.EG.page();
  await new Promise((r) => setTimeout(r, 20));
  const html = b.doc._store.egMount.innerHTML;
  assert.ok(html.includes('豆包'), '说明页没展开豆包那一项');
  assert.ok(html.includes('本机浏览器'), '缺档位标签');
  assert.ok(html.includes('内部版专享'), '缺「内部版专享」标签');
  assert.ok(!html.includes('版本能力'), '只有一项时不该摆能力清单表');
  assert.strictEqual(b.doc._store.egTitle.textContent, '豆包 · 内部版专享', '标题没跟着能力走');

  // 3) 无获取方式时不编造
  const c = boot('');
  c.EG.load = () => Promise.resolve({});
  await c.EG.load();
  const bare = c.EG.card('nope');
  assert.ok(bare.includes('读不到版本能力清单'), '缺数据时应如实说，不要空白卡');

  console.log('[ok] edition-gate 渲染四组断言全过（单卡、无多余清单表）');
})();
