'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MENU_SRC = fs.readFileSync(path.join(ROOT, 'static', 'js', 'canvas-model-menu.js'), 'utf8');
const EXEC_SRC = fs.readFileSync(path.join(ROOT, 'static', 'js', 'canvas-exec-source.js'), 'utf8');

function makeSandbox(models) {
  const networkCalls = [];
  const state = {
    canvas: { id: 'c1', settings: { execChannel: 'ch-doubao' } },
    nodes: [],
    connections: [],
    running: {},
    panelId: null,
    selId: null
  };
  const upstreamByNode = {};

  function fakeResponse(data, status) {
    return {
      ok: (status || 200) >= 200 && (status || 200) < 300,
      status: status || 200,
      json: async () => data,
      text: async () => JSON.stringify(data),
      clone() { return fakeResponse(data, status); }
    };
  }

  function FakeResponse(body, init) {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    const status = (init && init.status) || 200;
    return fakeResponse(parsed, status);
  }

  const baseFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('/api/gen/models') === 0) {
      return fakeResponse({ models });
    }
    if (url.indexOf('/api/exec-channels') === 0) {
      return fakeResponse({
        channels: [
          { id: 'ch-local', name: '本机 ComfyUI', protocol: 'comfyui', enabled: true, live_nodes: [{ key: 'local:8188' }] },
          { id: 'ch-doubao', name: '豆包', protocol: 'browser', enabled: true, status: { connected: true, ready: 1 } }
        ],
        default: 'ch-local',
        default_name: '本机 ComfyUI'
      });
    }
    if (url.indexOf('/api/model-providers') === 0) {
      return fakeResponse({ providers: [], models: [] });
    }
    networkCalls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
    return fakeResponse({ comfy_name: 'uploaded_to_comfy.png', reused: false });
  };

  const sandbox = {
    console, JSON, Date, Math, Number, String, Array, Object, Set, Map, RegExp, Error, Promise,
    URLSearchParams, Response: FakeResponse,
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    location: { search: '', pathname: '/h3/c1' },
    localStorage: { getItem: () => null, setItem() {} },
    CustomEvent: function (name, init) { return { type: name, detail: init && init.detail }; },
    dispatchEvent() {},
    addEventListener() {},
    document: {
      readyState: 'complete',
      head: { appendChild() {} },
      body: { appendChild() {} },
      documentElement: { appendChild() {} },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      addEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, appendChild() {}, addEventListener() {} })
    },
    fetch: baseFetch,
    __h3: {
      state,
      nodeById: (id) => state.nodes.find((n) => n.id === id) || null,
      upstreamMedia: (id) => upstreamByNode[id] || { images: [], videos: [], audios: [] },
      channelOf: (n) => {
        const own = String((n && n.channelId) || '').trim();
        if (own && own !== 'any' && own !== 'auto') return own;
        return String((state.canvas.settings && state.canvas.settings.execChannel) || '').trim() || own;
      },
      scheduleSave() {}
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // 按 h3.html 真实顺序加载：先 canvas-model-menu.js，后 canvas-exec-source.js
  vm.runInContext(MENU_SRC, sandbox);
  vm.runInContext(EXEC_SRC, sandbox);
  return { sandbox, state, upstreamByNode, networkCalls };
}

async function postEnsure(sandbox, payload) {
  const res = await sandbox.window.fetch('/api/upload/ensure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
}

(async function main() {
  const MODELS = [
    { id: 'doubao/seedance-20-fast', label: '豆包 · Seedance 2.0 Fast', provider: 'doubao', source_kind: 'browser', output_kind: 'video' },
    { id: 'doubao/image', label: '豆包 · 图片生成', provider: 'doubao', source_kind: 'browser', output_kind: 'image' },
    { id: 'ark/seedance-pro', label: '火山 · Seedance Pro', provider: 'ark', source_kind: 'external', output_kind: 'video' },
    { id: 'native/image', label: '本机独立生图', provider: 'native', source_kind: 'local', output_kind: 'image' },
    { id: 'custom/my-comfy', label: '自定义 ComfyUI 工作流', provider: 'comfy-local', source_kind: 'imported', output_kind: 'video' }
  ];

  // 1. 目录尚未加载完时（靠 node.vendor='browser' 兜底）：豆包视频节点跳过 ComfyUI 上传
  {
    const { sandbox, state, upstreamByNode, networkCalls } = makeSandbox([]);
    state.nodes.push({
      id: 'H3-C02', type: 'minimax', channelId: 'any', vendor: 'browser',
      customModel: { id: 'doubao/seedance-20-fast', kind: 'video' }
    });
    upstreamByNode['H3-C02'] = { images: [{ url: '/assets/output/cat.png' }], videos: [], audios: [] };
    state.running['H3-C02'] = { startedAt: Date.now() };
    const out = await postEnsure(sandbox, { url: '/assets/output/cat.png', channel_id: 'ch-doubao' });
    assert.strictEqual(out.comfy_name, '/assets/output/cat.png');
    assert.strictEqual(networkCalls.length, 0, '豆包节点（目录未加载）不应发 /api/upload/ensure 到 ComfyUI');
  }

  // 2. 目录已加载：旧画布没有 node.vendor 字段的豆包节点，按 model.source_kind='browser' 照样跳过
  const env = makeSandbox(MODELS);
  await new Promise((r) => setTimeout(r, 20));
  const { sandbox, state, upstreamByNode, networkCalls } = env;

  state.nodes.push(
    { id: 'H3-C02', type: 'minimax', channelId: 'any', customModel: { id: 'doubao/seedance-20-fast', kind: 'video' } },
    { id: 'IMG-DB', type: 'image', channelId: 'any', finalUrl: '/assets/output/self_edit.png', customModel: { id: 'doubao/image', kind: 'image' } },
    { id: 'EXT-V1', type: 'minimax', channelId: '', customModel: { id: 'ark/seedance-pro', kind: 'video' } },
    { id: 'H3-C01', type: 'minimax', channelId: '', workflow: 'canvas/WF-13-h3-lossless-canvas.json' },
    { id: 'UP-1', type: 'image', promptless: true }
  );
  upstreamByNode['H3-C02'] = { images: [{ url: '/assets/output/cat.png' }], videos: [], audios: [] };
  upstreamByNode['EXT-V1'] = { images: [{ url: '/assets/input/ext_ref.png' }], videos: [], audios: [] };
  upstreamByNode['H3-C01'] = { images: [{ url: '/assets/input/comfy_ref.png' }], videos: [], audios: [] };
  upstreamByNode['UP-1'] = { images: [{ url: '/assets/output/self_edit.png' }], videos: [], audios: [] };

  // 2a. 豆包视频节点带参考图 → 跳过 ComfyUI 上传
  state.running = { 'H3-C02': { startedAt: Date.now() } };
  let out = await postEnsure(sandbox, { url: '/assets/output/cat.png', channel_id: 'ch-doubao' });
  assert.strictEqual(out.comfy_name, '/assets/output/cat.png');
  assert.strictEqual(networkCalls.length, 0, '豆包视频节点不应上传到 ComfyUI');

  // 2b. 外部 API 模型（即使画布是默认 ComfyUI）→ 跳过 ComfyUI 上传
  state.canvas.settings.execChannel = '';
  state.running = { 'EXT-V1': { startedAt: Date.now() } };
  out = await postEnsure(sandbox, { url: '/assets/input/ext_ref.png', channel_id: '' });
  assert.strictEqual(out.comfy_name, '/assets/input/ext_ref.png');
  assert.strictEqual(networkCalls.length, 0, '外部 API 节点不应上传到 ComfyUI');

  // 2c. 豆包图片节点编辑自身 finalUrl（无上游连线）→ 跳过 ComfyUI 上传
  state.running = { 'IMG-DB': { startedAt: Date.now() } };
  out = await postEnsure(sandbox, { url: '/assets/output/self_edit.png', channel_id: 'ch-doubao' });
  assert.strictEqual(out.comfy_name, '/assets/output/self_edit.png');
  assert.strictEqual(networkCalls.length, 0, '豆包图片节点编辑自身图不应上传到 ComfyUI');

  // 3. 同一画布（execChannel='ch-doubao'）上的 ComfyUI 节点 → 必须照常上传 ComfyUI
  state.canvas.settings.execChannel = 'ch-doubao';
  state.running = { 'H3-C01': { startedAt: Date.now() } };
  out = await postEnsure(sandbox, { url: '/assets/input/comfy_ref.png', channel_id: 'ch-doubao' });
  assert.strictEqual(out.comfy_name, 'uploaded_to_comfy.png');
  assert.strictEqual(networkCalls.length, 1, 'ComfyUI 节点必须照常走 /api/upload/ensure');

  // 4. 对豆包图片产物点「放大」（超分占位卡 UP-1 无 customModel）→ 必须照常上传 ComfyUI
  state.running = { 'UP-1': { startedAt: Date.now() } };
  out = await postEnsure(sandbox, { url: '/assets/output/self_edit.png', channel_id: 'ch-doubao' });
  assert.strictEqual(out.comfy_name, 'uploaded_to_comfy.png');
  assert.strictEqual(networkCalls.length, 2, '超分占位卡必须照常走 /api/upload/ensure');

  // 5. 并发：豆包节点（cat.png）与 ComfyUI 节点（comfy_ref.png）同时运行，各自互不干扰
  state.running = { 'H3-C02': { startedAt: Date.now() }, 'H3-C01': { startedAt: Date.now() } };
  out = await postEnsure(sandbox, { url: '/assets/output/cat.png', channel_id: 'ch-doubao' });
  assert.strictEqual(out.comfy_name, '/assets/output/cat.png');
  assert.strictEqual(networkCalls.length, 2, '并发时豆包节点的素材应跳过上传');
  out = await postEnsure(sandbox, { url: '/assets/input/comfy_ref.png', channel_id: 'ch-doubao' });
  assert.strictEqual(out.comfy_name, 'uploaded_to_comfy.png');
  assert.strictEqual(networkCalls.length, 3, '并发时 ComfyUI 节点的素材仍须上传');

  // 6. 并发：豆包与 ComfyUI 同时引用同一份素材 → 放行上传，保证 ComfyUI 侧可用
  upstreamByNode['H3-C01'] = { images: [{ url: '/assets/output/cat.png' }], videos: [], audios: [] };
  out = await postEnsure(sandbox, { url: '/assets/output/cat.png', channel_id: 'ch-doubao' });
  assert.strictEqual(out.comfy_name, 'uploaded_to_comfy.png');
  assert.strictEqual(networkCalls.length, 4, '共享素材被 ComfyUI 节点引用时不能跳过上传');

  // 7. 独立引擎旧契约（channel_id='__local_media__'，无 state.running）→ 照旧跳过
  state.running = {};
  out = await postEnsure(sandbox, { url: '/assets/input/native.png', channel_id: '__local_media__' });
  assert.strictEqual(out.comfy_name, '/assets/input/native.png');
  assert.strictEqual(networkCalls.length, 4, '__local_media__ 契约必须保持跳过');

  console.log('probe_skip_comfy_upload: ALL 7 SCENARIOS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
