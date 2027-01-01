/* 验收探针：
 *   1. 长视频创建弹窗：数字人对口型隐藏写死 20 秒的「总时长」输入框，改为探测并展示音频实长；
 *   2. 画布节点 dock 参考条：删除 (×) 与原地替换 (⇄)（不删旧卡、原地换线保 P_n 编号与提示词不变）；
 *   3. 画布节点 dock `@` 提及菜单：已引用 + 画布素材分类（图/视/音/文）直连 + 资产库上画布直连。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const DOCK_JS = path.join(ROOT, 'static', 'js', 'canvas-node-dock.js');
const LF_JS = path.join(ROOT, 'static', 'js', 'canvas-longform.js');

function makeMiniEl(tag) {
  const listeners = {};
  const el = {
    tagName: String(tag || 'DIV').toUpperCase(),
    className: '',
    id: '',
    hidden: false,
    disabled: false,
    value: '',
    title: '',
    textContent: '',
    _html: '',
    style: {},
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    isConnected: true,
    classList: {
      _set: new Set(),
      add(...xs) { xs.forEach(x => this._set.add(x)); el.className = [...this._set].join(' '); },
      remove(...xs) { xs.forEach(x => this._set.delete(x)); el.className = [...this._set].join(' '); },
      toggle(x, f) {
        const on = f === undefined ? !this._set.has(x) : !!f;
        if (on) this._set.add(x); else this._set.delete(x);
        el.className = [...this._set].join(' ');
        return on;
      },
      contains(x) { return this._set.has(x); }
    },
    setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return this.attributes[k] || null; },
    removeAttribute(k) { delete this.attributes[k]; },
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(x => x !== this); },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent(ev) { (listeners[ev.type] || []).forEach(fn => fn(ev)); },
    contains(t) { return t === this || this.children.some(c => c.contains && c.contains(t)); },
    focus() {},
    blur() {},
    click() {},
    load() {},
    getBoundingClientRect() { return { left: 100, top: 100, right: 500, bottom: 260, width: 400, height: 160 }; },
    querySelector(sel) { return this._qs ? this._qs(sel) : null; },
    querySelectorAll(sel) { return this._qsa ? this._qsa(sel) : []; },
    closest() { return null; },
    set innerHTML(v) { this._html = String(v || ''); },
    get innerHTML() { return this._html; }
  };
  return el;
}

/* ==================== 1. 静态与切片级验证：canvas-longform.js 对口型音频实长 ==================== */
{
  const lfSrc = fs.readFileSync(LF_JS, 'utf8');
  assert.ok(lfSrc.includes('id="lfCreateAudioDur"'), '创建弹窗必须有音频实长只读展示槽');
  assert.ok(lfSrc.includes('totalWrap.hidden = g.audioRequired'), '对口型模式必须隐藏「总时长」输入框');
  assert.ok(lfSrc.includes('probeCreateAudioDuration'), '创建弹窗必须探测所选音频实际时长');
  assert.ok(lfSrc.includes('音频实长 '), '探测成功后必须显示「音频实长 Xs」');
  assert.ok(!lfSrc.includes('总时长仅作参考'), '不应再保留令人困惑的「总时长仅作参考」文案');
  assert.ok(lfSrc.includes('rec.audio_required !== false && typeof probedAud === \'number\' && probedAud > 0'),
    '创建对口型节点时若已探得音频时长，应写入真实时长而非写死的 20');
  console.log('[PASS] 1. 对口型创建弹窗音频实长展示与总时长框隐藏检查通过');
}

/* ==================== 2. 真运行 canvas-node-dock.js：删除 / 原地替换 / @ 直连 ==================== */
{
  const dockSrc = fs.readFileSync(DOCK_JS, 'utf8');

  const elementsBySel = new Map();
  const body = makeMiniEl('body');
  const toastEl = makeMiniEl('div'); toastEl.id = 'toast';
  const promptTa = makeMiniEl('textarea');
  promptTa.className = 'nd-prompt';
  promptTa.selectionStart = 0;
  promptTa.selectionEnd = 0;
  promptTa.setSelectionRange = (s, e) => { promptTa.selectionStart = s; promptTa.selectionEnd = e; };
  const refStripEl = makeMiniEl('div'); refStripEl.className = 'nd-refstrip';
  const refBarEl = makeMiniEl('div'); refBarEl.className = 'nd-refbar';
  const refConflictEl = makeMiniEl('div'); refConflictEl.className = 'nd-refconflict';
  const countEl = makeMiniEl('span'); countEl.className = 'nd-count';
  const titleEl = makeMiniEl('span'); titleEl.className = 'nd-title';
  const kindEl = makeMiniEl('span'); kindEl.className = 'nd-kind';
  const paramsEl = makeMiniEl('div'); paramsEl.className = 'nd-params';
  const errEl = makeMiniEl('div'); errEl.className = 'nd-error';
  const histBtn = makeMiniEl('button');
  const saveBtn = makeMiniEl('button');
  const mediaBtn = makeMiniEl('button');
  const runBtn = makeMiniEl('button');

  let mentionBodyEl = null;
  let mentionSearchIn = null;
  let refRepListEl = null;

  const createdEls = [];
  const doc = {
    readyState: 'complete',
    activeElement: promptTa,
    head: makeMiniEl('head'),
    body,
    createElement(tag) {
      const el = makeMiniEl(tag);
      createdEls.push(el);
      if (tag === 'div') {
        el._qs = sel => {
          if (sel === '.nd-prompt') return promptTa;
          if (sel === '.nd-refstrip') return refStripEl;
          if (sel === '.nd-refbar') return refBarEl;
          if (sel === '.nd-refconflict') return refConflictEl;
          if (sel === '.nd-count') return countEl;
          if (sel === '.nd-title') return titleEl;
          if (sel === '.nd-kind') return kindEl;
          if (sel === '.nd-params') return paramsEl;
          if (sel === '.nd-error') return errEl;
          if (sel === '[data-nd="hist"]') return histBtn;
          if (sel === '[data-nd="save"]') return saveBtn;
          if (sel === '[data-nd="media"]') return mediaBtn;
          if (sel === '[data-nd="run"]') return runBtn;
          if (sel === '.nd-mb') {
            if (!mentionBodyEl) mentionBodyEl = makeMiniEl('div');
            return mentionBodyEl;
          }
          if (sel === '.nd-ms-in') {
            if (!mentionSearchIn) mentionSearchIn = makeMiniEl('input');
            return mentionSearchIn;
          }
          if (sel === '.nd-rr-list') {
            if (!refRepListEl) refRepListEl = makeMiniEl('div');
            return refRepListEl;
          }
          return null;
        };
        el._qsa = () => [];
      }
      return el;
    },
    getElementById(id) {
      if (id === 'toast') return toastEl;
      return elementsBySel.get(id) || null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    execCommand() { return false; }
  };

  const state = {
    canvas: { id: 'c1' },
    selId: 'vid1',
    nodes: [
      { id: 'img1', type: 'image', nodeKind: 'asset', name: '场景图', x: 0, y: 0, w: 332, h: 244, images: [{ url: '/assets/input/a.png', kind: 'image', name: '场景图' }] },
      { id: 'img2', type: 'image', nodeKind: 'asset', name: '姜玄策', x: 0, y: 300, w: 332, h: 244, images: [{ url: '/assets/input/b.png', kind: 'image', name: '姜玄策' }] },
      { id: 'img3', type: 'image', nodeKind: 'asset', name: '皇宫长廊', x: 0, y: 600, w: 332, h: 244, images: [{ url: '/assets/input/c.png', kind: 'image', name: '皇宫长廊' }] },
      { id: 'img4', type: 'image', nodeKind: 'asset', name: '姜玄策换龙袍', x: 0, y: 900, w: 332, h: 244, images: [{ url: '/assets/input/d.png', kind: 'image', name: '姜玄策换龙袍' }] },
      { id: 'txt1', type: 'prompt', nodeKind: 'gen', name: '分镜草稿', text: '古风大殿逆光慢推镜头', x: 0, y: 1200, w: 300, h: 120 },
      { id: 'vid1', type: 'minimax', nodeKind: 'gen', name: '视频节点', x: 600, y: 300, w: 430, h: 266,
        segments: [{ id: 'seg1', prompt: '角色 <Picture 1> 与 <Picture 2> 和 {{Mixed 3}} 同框' }], selectedSegmentId: 'seg1' }
    ],
    connections: [
      { id: 'e1', from: 'img1', to: 'vid1' },
      { id: 'e2', from: 'img2', to: 'vid1' },
      { id: 'e3', from: 'img3', to: 'vid1' }
    ]
  };

  let refConvOn = false;
  let renderedCount = 0;
  let savedCount = 0;
  let nextUid = 1;

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0,
    URLSearchParams,
    location: { search: '?id=c1', href: 'http://127.0.0.1/h3?id=c1', pathname: '/h3' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: doc,
    window: null,
    fetch: async (url) => {
      assert.ok(String(url).startsWith('/api/assets?'), '资产库查询应走 /api/assets');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          assets: [
            { id: 'lib_1', name: '明黄圣旨', kind: 'image', url: '/assets/input/lib1.png' }
          ],
          total: 1
        })
      };
    }
  };
  sandbox.window = sandbox;
  sandbox.innerWidth = 1440;
  sandbox.innerHeight = 900;
  sandbox.addEventListener = () => {};
  sandbox.__ASSET_V__ = 'test';
  sandbox.__h3 = {
    state,
    nodeById: id => state.nodes.find(x => x.id === id) || null,
    promptOf: n => n.type === 'minimax' ? n.segments[0].prompt : (n.prompt || n.text || ''),
    setPromptOf: (n, t) => { if (n.type === 'minimax') n.segments[0].prompt = t; else n.prompt = t; },
    refConvertOn: () => refConvOn,
    setRefConvert: v => { refConvOn = !!v; },
    render: () => { renderedCount++; },
    renderWires: () => { renderedCount++; },
    scheduleSave: () => { savedCount++; },
    freeSpotAt: (x, y) => ({ x, y })
  };
  sandbox.__ab = {
    wouldCycle: (s, from, to) => from === to,
    linkNodes: (s, from, to) => {
      if (from === to) return '不能连到自己';
      if (s.connections.some(c => c.from === from && c.to === to)) return '这两个节点已经连过';
      s.connections.push({ id: 'ec_' + (nextUid++), from, to });
      return '';
    },
    connectBridge: (s, from, to) => {
      if (!s.connections.some(c => c.from === from && c.to === to)) {
        s.connections.push({ id: 'ec_' + (nextUid++), from, to });
      }
    },
    addAssetNode: (s, asset, at) => {
      const node = {
        id: 'asset_node_' + (nextUid++), type: 'image', nodeKind: 'asset',
        x: Math.round((at ? at.x : 0) - 166), y: Math.round((at ? at.y : 0) - 122),
        w: 332, h: 244, name: asset.name || '',
        images: [{ url: asset.url, kind: asset.kind || 'image', name: asset.name || '' }]
      };
      s.nodes.push(node);
      return node;
    },
    nodeFinalUrl: () => ''
  };

  vm.runInNewContext(dockSrc, sandbox, { filename: 'canvas-node-dock.js' });
  const nd = sandbox.__nd;
  assert.ok(nd && typeof nd.removeDockRef === 'function', '__nd 应导出 removeDockRef');
  assert.ok(typeof nd.replaceDockRef === 'function', '__nd 应导出 replaceDockRef');

  // 2a. 同步宿主后，参考条渲染出 × 删除钮与 ⇄ 替换钮
  nd.syncHost();
  assert.ok(refStripEl.innerHTML.includes('data-nd="refdel"'), '参考条必须渲染删除按钮 ×');
  assert.ok(refStripEl.innerHTML.includes('data-nd="refrep"'), '参考条必须渲染替换按钮 ⇄');

  // 2b. 原地替换 P2（img2 -> img4）：顺序不变、提示词不变、旧卡保留在画布上
  const beforeRefs = nd.refListOf('vid1');
  assert.deepStrictEqual(Array.from(beforeRefs, r => r.srcId), ['img1', 'img2', 'img3']);
  const promptBeforeRep = sandbox.__h3.promptOf(state.nodes.find(x => x.id === 'vid1'));
  const okRep = nd.replaceDockRef('vid1', beforeRefs[1], 'img4');
  assert.strictEqual(okRep, true, '原地替换应成功');
  const afterRepRefs = nd.refListOf('vid1');
  assert.deepStrictEqual(Array.from(afterRepRefs, r => r.srcId), ['img1', 'img4', 'img3'],
    '替换 P2 后连线顺序必须保持 [img1, img4, img3]，槽位号 P2 不漂移');
  assert.strictEqual(afterRepRefs[1].code, 'P2', '替换后的新素材仍占 P2');
  assert.strictEqual(sandbox.__h3.promptOf(state.nodes.find(x => x.id === 'vid1')), promptBeforeRep,
    '替换参考不应改写提示词里的 <Picture 2>');
  assert.ok(state.nodes.some(x => x.id === 'img2'), '旧素材卡 img2 必须保留在画布上');
  console.log('[PASS] 2. 参考条原地替换 (⇄) 槽位号与提示词不变、旧卡保留验证通过');

  // 2c. 删除 P2（img4）：断线留旧卡、P3 前移为 P2、提示词 <Picture 3> 与 {{Mixed 3}} 同步前移、原 P2 标 99
  const okDel = nd.removeDockRef('vid1', '/assets/input/d.png');
  assert.strictEqual(okDel, true, '移除参考应成功');
  const afterDelRefs = nd.refListOf('vid1');
  assert.deepStrictEqual(Array.from(afterDelRefs, r => r.srcId), ['img1', 'img3'], '删掉 P2 后只剩 [img1, img3]');
  assert.ok(state.nodes.some(x => x.id === 'img4'), '被移除的素材卡 img4 仍保留在画布上');
  const promptAfterDel = sandbox.__h3.promptOf(state.nodes.find(x => x.id === 'vid1'));
  assert.strictEqual(promptAfterDel, '角色 <Picture 1> 与 <Picture 99> 和 {{Mixed 2}} 同框',
    '删除 P2 后 <Picture 2> 应标 99，且 {{Mixed 3}} 同步前移为 {{Mixed 2}}，实际：' + promptAfterDel);
  console.log('[PASS] 3. 参考条删除 (×) 断线留旧卡与双语法标签重排验证通过');

  // 2d. @ 菜单根视图：包含 已引用 + 素材引用(图片/视频/音频/文本) + 资产
  const vid1 = state.nodes.find(x => x.id === 'vid1');
  promptTa.value = '画面 @';
  promptTa.selectionStart = 4;
  promptTa.selectionEnd = 4;
  nd.openMention(vid1, 3, '');
  const ms = nd.mentionState();
  assert.strictEqual(ms.open, true);
  assert.ok(mentionBodyEl.innerHTML.includes('已引用'), '@ 菜单应含「已引用」分组');
  assert.ok(mentionBodyEl.innerHTML.includes('素材引用'), '@ 菜单应含「素材引用」分组');
  assert.ok(ms.items.some(it => it.itemType === 'cat' && it.cat === 'image'), '应含图片分类');
  assert.ok(ms.items.some(it => it.itemType === 'cat' && it.cat === 'text'), '应含文本分类');
  assert.ok(ms.items.some(it => it.itemType === 'cat' && it.cat === 'asset'), '应含资产库入口');

  // 2e. 在 @ 菜单里按关键词匹配未连线的画布图片节点「姜玄策」并回车选中 → 自动连线 + 插 <Picture 3>
  promptTa.value = '镜头 @姜玄策';
  promptTa.selectionStart = 7;
  promptTa.selectionEnd = 7;
  nd.openMention(vid1, 3, '姜玄策');
  const canvasIdx = ms.items.findIndex(it => it.itemType === 'canvas-media' && it.nodeId === 'img2');
  assert.ok(canvasIdx >= 0, '搜索「姜玄策」应匹配未连线的画布图片节点 img2');
  ms.sel = canvasIdx;
  // 模拟 Enter 确认
  promptTa.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.ok(state.connections.some(c => c.from === 'img2' && c.to === 'vid1'),
    '@ 选中未连线画布素材后应自动连线到当前节点');
  assert.ok(promptTa.value.includes('<Picture 3>'),
    '自动连线后应按新分配编号插入 <Picture 3>，实际：' + promptTa.value);
  console.log('[PASS] 4. @ 菜单选中画布未连线图片自动连线并插入新编号验证通过');

  // 2f. 在 @ 菜单里选画布「文本」节点 → 自动连线并插入文本内容
  promptTa.value = '前半句 @分镜草稿';
  promptTa.selectionStart = 9;
  promptTa.selectionEnd = 9;
  nd.openMention(vid1, 4, '分镜草稿');
  const txtIdx = ms.items.findIndex(it => it.itemType === 'canvas-text' && it.nodeId === 'txt1');
  assert.ok(txtIdx >= 0, '应匹配画布文本卡 txt1');
  ms.sel = txtIdx;
  promptTa.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.ok(state.connections.some(c => c.from === 'txt1' && c.to === 'vid1'),
    '@ 选中文本卡后应连线到当前节点');
  assert.ok(promptTa.value.includes('古风大殿逆光慢推镜头'),
    '@ 选中文本卡应把内容插进提示词，实际：' + promptTa.value);
  console.log('[PASS] 5. @ 菜单选中画布文本卡自动连线并插入文本验证通过');

  // 2g. 在 @ 菜单里点进「资产」并选中资产库条目 → 落画布卡 + 自动连线 + 保持 selId 不切走 + 插 <Picture 4>
  promptTa.value = '再用 @';
  promptTa.selectionStart = 4;
  promptTa.selectionEnd = 4;
  nd.openMention(vid1, 3, '');
  const assetCatIdx = ms.items.findIndex(it => it.itemType === 'cat' && it.cat === 'asset');
  assert.ok(assetCatIdx >= 0, '根菜单应有资产库入口');
  ms.sel = assetCatIdx;
  promptTa.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  // 等异步 fetch('/api/assets') 完成
  setTimeout(() => {
    try {
      const libIdx = ms.items.findIndex(it => it.itemType === 'library-asset' && it.assetId === 'lib_1');
      assert.ok(libIdx >= 0, '进入资产视图后应展示 /api/assets 返回的条目');
      const countBefore = state.nodes.length;
      ms.sel = libIdx;
      promptTa.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
      assert.strictEqual(state.nodes.length, countBefore + 1, '选中资产库条目应在画布上自动创建素材节点');
      const spawned = state.nodes[state.nodes.length - 1];
      assert.ok(state.connections.some(c => c.from === spawned.id && c.to === 'vid1'),
        '新落画布的资产卡应自动连到当前节点');
      assert.strictEqual(state.selId, 'vid1', '选中资产库上画布后宿主选中态不能切走（dock 不能关）');
      assert.ok(promptTa.value.includes('<Picture 4>'),
        '资产库上画布连线后应插入 <Picture 4>，实际：' + promptTa.value);
      assert.ok(renderedCount > 0 && savedCount > 0, '改动应触发渲染与存盘');
      console.log('[PASS] 6. @ 菜单选中资产库条目自动落卡连线、保持宿主选中并插入编号验证通过');

      // 2h. 画布素材选择器新增参考：复用原卡，保留提示词，拒绝重复 URL、自连与循环。
      state.nodes.push({ ...state.nodes.find(x => x.id === 'img4'), id: 'duplicate4' });
      sandbox.__ab.wouldCycle = (s, from, to) => from === to || from === 'txt1';
      const beforeAddCount = state.nodes.length;
      const beforeAddPrompt = sandbox.__h3.promptOf(vid1);
      const candidates = nd.refReplaceCandidates('vid1', null, '换龙袍');
      assert.strictEqual(candidates.length, 2, '按名称搜索应列出两张同源素材卡');
      nd.openRefReplace(makeMiniEl('button'), vid1, null);
      const picker = createdEls.find(x => x.className === 'nd-refrep');
      assert.ok(picker && !picker.hidden, '没有已有参考也能打开新增选择器');
      assert.ok(picker.innerHTML.includes('从画布添加参考素材'));
      assert.ok(picker.innerHTML.includes('从电脑上传'));
      assert.ok(!picker.innerHTML.includes('undefined'));
      assert.strictEqual(nd.addDockRef('vid1', 'img4'), true);
      assert.strictEqual(state.nodes.length, beforeAddCount, '选择已有素材不能重复创建节点');
      assert.strictEqual(sandbox.__h3.promptOf(vid1), beforeAddPrompt, '新增参考不得覆盖提示词');
      const linksAfterAdd = state.connections.length;
      assert.strictEqual(nd.addDockRef('vid1', 'img4'), false);
      assert.strictEqual(nd.addDockRef('vid1', 'duplicate4'), false, '同 URL 素材不能重复引用');
      assert.strictEqual(nd.addDockRef('vid1', 'vid1'), false);
      assert.strictEqual(nd.addDockRef('vid1', 'txt1'), false);
      assert.strictEqual(state.connections.length, linksAfterAdd);
      assert.strictEqual(nd.refListOf('vid1').slice(-1)[0].code, 'P5');
      assert.strictEqual(state.selId, 'vid1');
      console.log('[PASS] 7. 画布素材新增参考、名称搜索、复用原卡与重复连线防护通过');
      console.log('ALL 7 PROBES PASSED');
    } catch (e) {
      console.error(e);
      process.exit(1);
    }
  }, 40);
}
