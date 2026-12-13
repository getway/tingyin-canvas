/* 画布执行源 → 新节点默认模型的行为探针（node tests/probe_exec_source_default_model.js）。
 *
 * 不启浏览器：canvas-exec-source.js 的逻辑与 DOM 分开装（逻辑都挂在 window.__execSrc），
 * 喂一份假渠道清单就能跑。钉住三件事：
 *   1. 浏览器渠道（豆包）是可单选的执行源，选中后 chip 说「画布 · 豆包」，不再误报
 *      「非 ComfyUI 渠道」；
 *   2. 有效执行源是浏览器渠道时，按 capability 取默认模型（数据层顺序即默认）；
 *   3. ComfyUI 渠道不在这里给模型 —— 它继续走基线目录默认。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'static/js/canvas-exec-source.js'), 'utf8');
const DOCK = fs.readFileSync(path.join(ROOT, 'static/js/canvas-node-dock.js'), 'utf8');

function chipEl() {
  const txt = { textContent: '' };
  return { textContent: '', title: '', className: '', hidden: true,
    querySelector(sel) { return sel === '.xes-chip-txt' ? txt : null; },
    classList: { add() {}, remove() {}, contains() { return false; } },
    addEventListener() {}, getBoundingClientRect() { return { top: 0, right: 0, bottom: 0 }; },
    style: {}, _txt: txt };
}

function build(channels, canvasSettings) {
  const created = [];
  const state = { canvas: { settings: Object.assign({}, canvasSettings || {}) } };
  const urls = [];
  const sandbox = {
    console, JSON, Date, Math, Number, String, Array, Object, Set, RegExp, Error,
    setTimeout, clearTimeout, Promise,
    /* ensureDom 由 bootDom 里那个 100ms 重试计时器首帧建出来：假计时器要至少跑一次，
       否则 chip/pop 永远是 null，paintChip 直接 return。 */
    setInterval: (fn) => { try { fn(); } catch (e) { /* 首帧失败不致命 */ } return 0; },
    clearInterval: () => {},
    innerWidth: 1200, innerHeight: 800,
    addEventListener() {}, removeEventListener() {},
    CustomEvent: function (name) { this.name = name; },
    dispatchEvent() {},
    URLSearchParams, location: { search: '', pathname: '/h3.html' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      readyState: 'complete',
      body: { appendChild() {} }, documentElement: { appendChild() {} },
      head: { appendChild() {} },
      /* chip 挂顶栏中列（2026-12-13：和「排版模板」并排）—— 假 DOM 只认这一处，
         换成右列就会建不出 chip，paintChip 直接返回，断言自然红。 */
      querySelector(s) {
        return s === '.h3-top-center'
          ? { insertBefore() {}, appendChild() {}, querySelector() { return null; } }
          : null;
      },
      getElementById(id) { return created.find(x => x.id === id) || null; },
      createElement() {
        const el = { id: '', innerHTML: '', className: '', textContent: '', title: '',
          hidden: false, scrollTop: 0, style: {},
          classList: { add() {}, remove() {}, contains() { return false; } },
          addEventListener() {}, appendChild() {}, insertBefore() {}, remove() {},
          setAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
          querySelector(sel) { return sel === '.xes-chip-txt' ? this._txt : null; },
          querySelectorAll() { return []; }, contains() { return false; },
          getBoundingClientRect() { return { top: 0, right: 0, bottom: 0 }; } };
        el._txt = { textContent: '' };
        created.push(el);
        return el;
      },
      addEventListener() {}, activeElement: null
    },
    fetch: async (url) => {
      urls.push(url);
      const path = String(url || '').split('?')[0];
      if (path === '/api/exec-channels') {
        return { ok: true, status: 200, json: async () => ({ channels, default: 'ch-local',
          default_name: '本机 ComfyUI' }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
  };
  sandbox.window = sandbox;
  sandbox.__h3 = { state, scheduleSave() {} };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const chip = created.find(x => x.id === 'execSrcBtn') || chipEl();
  const pop = created.find(x => x.id === 'xesPop') || { innerHTML: '', hidden: true };
  return { sandbox, chip, pop, state, urls };
}

const CHANNELS = [
  { id: 'ch-local', name: '本机 ComfyUI', protocol: 'comfyui', enabled: true,
    live_nodes: [{ key: 'local:8188', label: '本机' }] },
  { id: 'ch-doubao', name: '豆包', protocol: 'browser', enabled: true,
    status: { connected: true, ready: 2, quota_out: 0 },
    models: [
      { id: 'doubao/seedance-20-fast', label: '豆包 Fast', capability: 'video', enabled: true },
      { id: 'doubao/image', label: '豆包图片', capability: 'image', enabled: true }
    ] },
  /* 外部 API 渠道（2026-12-13 用户：「渠道增加下 外部 API，还是画布默认的话，新的节点
     就用这个默认就好」）—— 它没有机器，只有按能力登记的模型清单。 */
  { id: 'ext-fans', name: '某外部厂商', protocol: 'external', enabled: true,
    configured: true, model_count: 2,
    models: [
      { id: 'ext/video-1', label: '外部视频', capability: 'video', enabled: true },
      { id: 'ext/image-1', label: '外部图片', capability: 'image', enabled: true }
    ] },
  /* 没配密钥的外部渠道：可以列出来，但不可选（副标题要说清原因） */
  { id: 'ext-nokey', name: '没配密钥的厂商', protocol: 'external', enabled: true,
    configured: false, model_count: 1,
    models: [{ id: 'ext/x', label: '某模型', capability: 'image', enabled: true }] }
];

(async function main() {
  const b = build(CHANNELS);
  const es = b.sandbox.__execSrc;
  assert.ok(es, '执行源逻辑没挂到 window.__execSrc');
  await es.load(true);
  /* bootDom 里已经发过一次 load（非 forced），此时 S.loading 可能还没落 ——
     等一拍让那次回来，别拿「正在加载」的空清单做断言。 */
  await new Promise(r => setTimeout(r, 20));
  assert.ok(b.urls.includes('/api/exec-channels'), '没读渠道清单');

  // ① 跟随全局：chip 报全局默认渠道名，不给浏览器默认模型
  assert.strictEqual(es.canvasChannel(), '');
  assert.strictEqual(es.resolve(null).scope, 'global');
  es.paintChip();
  assert.ok(b.chip._txt.textContent.includes('本机 ComfyUI'), b.chip._txt.textContent);
  /* 跟全局时只写名字（2026-12-13：「要显示当前默认的渠道」）—— 名字不能被前缀挤掉 */
  assert.ok(!b.chip._txt.textContent.includes('全局 · '), b.chip._txt.textContent);
  assert.ok(!b.chip._txt.textContent.includes('画布 · '), b.chip._txt.textContent);
  assert.strictEqual(es.defaultModelFor('video'), null, '本机渠道不该在这里给模型');

  // ② 浏览器行是合法单选：写画布执行源后 chip 说「画布 · 豆包」，且不误标 dead
  b.pop.hidden = false;
  es.renderPop();
  const html = b.pop.innerHTML;
  assert.ok(html.includes('data-xch="ch-doubao"'), '豆包行没做成渠道单选：' + html);
  assert.ok(html.includes('xes-brw-edit'), '账号管理展开入口丢了');
  es.setCfg('execChannel', 'ch-doubao');
  const r = es.resolve(null);
  assert.strictEqual(r.scope, 'canvas');
  assert.strictEqual(r.name, '豆包');
  assert.strictEqual(r.dead, false, '浏览器渠道被误判成不可用');
  es.paintChip();
  assert.ok(b.chip._txt.textContent.includes('画布 · 豆包'), b.chip._txt.textContent);
  assert.ok(!b.chip._txt.textContent.includes('非 ComfyUI'), b.chip._txt.textContent);

  // ③ 按 capability 取默认模型，顺序来自数据层（免费档在首项）
  const video = es.defaultModelFor('video');
  const image = es.defaultModelFor('image');
  assert.ok(video && video.id === 'doubao/seedance-20-fast', JSON.stringify(video));
  assert.ok(image && image.id === 'doubao/image', JSON.stringify(image));
  assert.strictEqual(es.defaultModelFor('audio'), null, '浏览器渠道没音频模型就不编一个');

  // ④ 新节点绑定只走 __cmm.pick；已绑节点与素材节点不回填
  const picked = [];
  const dockSandbox = {
    console, JSON, Date, Math, Number, String, Array, Object, Set, RegExp, Error,
    setTimeout, clearTimeout, Promise, URLSearchParams,
    setInterval: () => 0, clearInterval: () => {},
    location: { search: '', pathname: '/h3.html' },
    localStorage: { getItem: () => null, setItem() {} },
    document: { readyState: 'loading', querySelector() { return null; },
      getElementById() { return null; }, addEventListener() {}, createElement() { return {}; } },
    __h3: { isAssetNode: () => false, nodeKindOf: () => 'gen' },
    __execSrc: es,
    __cmm: { pick(id, node) { picked.push({ id, node: node.id }); node.customModel = { id }; return true; } }
  };
  dockSandbox.window = dockSandbox;
  vm.createContext(dockSandbox);
  vm.runInContext(DOCK, dockSandbox);
  const nd = dockSandbox.__nd;
  assert.ok(nd && typeof nd.defaultModelOnNew === 'function', '__nd 没暴露新节点默认模型钩子');

  const vNode = { id: 'v1', type: 'minimax' };
  assert.strictEqual(nd.defaultModelOnNew(vNode), true);
  assert.strictEqual(vNode.customModel.id, 'doubao/seedance-20-fast');
  const iNode = { id: 'i1', type: 'image' };
  assert.strictEqual(nd.defaultModelOnNew(iNode), true);
  assert.strictEqual(iNode.customModel.id, 'doubao/image');
  const bound = { id: 'i2', type: 'image', customModel: { id: 'keep-me' } };
  assert.strictEqual(nd.defaultModelOnNew(bound), false, '已绑模型不该被覆盖');
  assert.strictEqual(bound.customModel.id, 'keep-me');
  const voice = { id: 'a1', type: 'voice' };
  assert.strictEqual(nd.defaultModelOnNew(voice), false, '没对应模型就不绑');
  assert.deepStrictEqual(picked.map(x => x.id), ['doubao/seedance-20-fast', 'doubao/image']);

  // ⑤ 跟随本机后，新节点不再绑浏览器模型
  es.setCfg('execChannel', '');
  assert.strictEqual(nd.defaultModelOnNew({ id: 'v2', type: 'minimax' }), false);
  assert.strictEqual(picked.length, 2);

  // ⑥ 外部 API 渠道：可单选、不当死渠道；选中后新节点用它的模型（画布默认）
  es.renderPop();
  const extHtml = b.pop.innerHTML;
  assert.ok(extHtml.includes('data-xch="ext-fans"'), '外部 API 渠道没进渠道单选：' + extHtml);
  assert.ok(!/data-xch="ext-fans"[^>]*disabled/.test(extHtml), '配好的外部渠道被当成不可选');
  assert.ok(/data-xch="ext-nokey"[^>]*disabled/.test(extHtml), '没配密钥的外部渠道该置灰不可选');
  assert.ok(extHtml.includes('没配密钥'), '不可选的原因要说出来');
  es.setCfg('execChannel', 'ext-fans');
  const er = es.resolve(null);
  assert.strictEqual(er.scope, 'canvas');
  assert.strictEqual(er.name, '某外部厂商');
  assert.strictEqual(er.dead, false, '外部 API 渠道被误判成不可用');
  es.paintChip();
  assert.ok(b.chip._txt.textContent.includes('画布 · 某外部厂商'), b.chip._txt.textContent);
  assert.ok(!b.chip._txt.textContent.includes('非 ComfyUI'), b.chip._txt.textContent);
  const ev = es.defaultModelFor('video');
  const ei = es.defaultModelFor('image');
  assert.ok(ev && ev.id === 'ext/video-1', JSON.stringify(ev));
  assert.ok(ei && ei.id === 'ext/image-1', JSON.stringify(ei));
  assert.strictEqual(es.defaultModelFor('audio'), null, '外部渠道没音频模型就不编一个');
  /* 画布默认是外部渠道 → 新建节点直接绑它的模型（用户的「新的节点就用这个默认」） */
  const v3 = { id: 'v3', type: 'minimax' };
  assert.strictEqual(nd.defaultModelOnNew(v3), true);
  assert.strictEqual(v3.customModel.id, 'ext/video-1');

  console.log('执行源 → 新节点默认模型 OK');
})().catch(err => { console.error(err); process.exit(1); });
