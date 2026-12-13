/* 内嵌工作流提交的「旧图」体检探针（node tests/probe_gg_inline_stale.js）。
 *
 * 从 gg-inline-workflow.js 里原样切出逻辑段执行，不复制实现（复制就会漂）：
 *   1. staleTargets —— 补丁往图里已有节点上写了它没声明的输入 = 这张内嵌图属于换模型之前
 *   2. maybeRewrite —— 判出旧图就不走内嵌，原请求原样放行；对得上才换成整份图
 *
 * 钉的是 2026-11-28 真机连挂三次的那一条：画布节点的模型从「通用参考」换成「口型锁源」，
 * 提交体按新契约写了 136.drive_audio，节点上残留的内嵌图里 136 却是
 * MiniMaxH3ReferenceToVideo —— ComfyUI 报 execute() got an unexpected keyword argument。
 * 后端那道闸由 tests/test_core.py::InlinePatchGuardTests 覆盖，两边各管一半。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'gg-inline-workflow.js');
const src = fs.readFileSync(FILE, 'utf8');

function slice(startMark, endMark) {
  const from = src.indexOf(startMark);
  const to = src.indexOf(endMark, from + startMark.length);
  if (from < 0 || to < 0) throw new Error('源码里找不到 ' + startMark + ' … ' + endMark);
  return src.slice(from, to);
}

/* 起点是 IIFE 里的 'use strict'，所以 api / warned 两个状态也在切片内；
 * 通过返回值把它们带出来给断言用。 */
function boot(node) {
  const byId = {};
  byId[node.id] = node;
  const win = { __h3: { nodeById: (id) => byId[id] || null, toast: (m) => { win.toasts.push(m); } },
    toasts: [] };
  const probe = new Function('window', 'console',
    slice("'use strict';", 'const original = window.fetch;') +
    '\n;return { maybeRewrite, staleTargets, rebind, state: api };')(win, { info() {}, warn() {} });
  probe.state.win = win;
  return probe;
}

const TPL = 'canvas/WF-14-h3-lipsync-canvas.json';
const REF2VA = { class_type: 'MiniMaxH3ReferenceToVideo', inputs: {
  clip: ['128', 0], prompt: ['138', 0], 'ref_images.ref_image_0': ['9000', 0],
  'ref_audios.ref_audio_0': ['9060', 0] } };
const LIPSYNC = { class_type: 'MiniMaxH3AudioConditioningT8', inputs: {
  clip: ['128', 0], prompt: ['138', 0], 'ref_images.ref_image_0': ['9060', 0],
  drive_audio: ['9060', 0] } };
const LOADER = (cls, field) => ({ class_type: cls, inputs: { [field]: 'x.png' } });

function body(params, over) {
  return JSON.stringify(Object.assign({
    type: 'builtin/h3-lipsync', workflow_json: TPL, params,
    snapshot: { canvas_id: 'cv', node_id: 'H3-A', label: 'H3-A' } }, over || {}));
}

// ---- 1. 事故原样：旧图是通用参考，补丁按口型契约写 drive_audio ----
{
  const node = { id: 'H3-A', title: 'A 段', workflow: TPL,
    workflowInline: { '136': REF2VA, '9070': LOADER('LoadImage', 'image'),
      '9110': LOADER('LoadAudio', 'audio') } };
  const probe = boot(node);
  const params = { '136': { drive_audio: ['9110', 0], 'ref_images.ref_image_0': ['9070', 0],
    'ref_images.ref_image_1': null, 'ref_images.ref_image_2': null },
  '9070': LOADER('LoadImage', 'image'), '9110': LOADER('LoadAudio', 'audio') };
  assert.deepStrictEqual(probe.staleTargets(params, node.workflowInline), ['136.drive_audio']);
  const raw = body(params);
  assert.strictEqual(probe.maybeRewrite('/api/canvas-comfy-tasks', { method: 'POST', body: raw }), null,
    '旧图不该顶替所选模板');
  assert.strictEqual(probe.state.staleSkipped, 1);
  assert.deepStrictEqual(probe.state.lastStale, { node: 'H3-A', targets: ['136.drive_audio'] });
  assert.strictEqual(probe.state.win.toasts.length, 1, '提醒一次');
  const said = probe.state.win.toasts[0];
  assert.ok(said.indexOf('A 段') >= 0 && said.indexOf('136.drive_audio') >= 0,
    '提醒要说清是哪个节点、哪处对不上');
  assert.strictEqual(probe.state.hits, 0, '没有按内嵌提交');
  // 再提交一次：照样不走内嵌，但不再重复弹
  assert.strictEqual(probe.maybeRewrite('/api/canvas-comfy-tasks', { method: 'POST', body: raw }), null);
  assert.strictEqual(probe.state.staleSkipped, 2);
  assert.strictEqual(probe.state.win.toasts.length, 1, '同一节点只提醒一次');
  // 内嵌图本身不删：换回原模型时它还得能用
  assert.ok(node.workflowInline, '不许删节点上的内嵌工作流');
}

// ---- 2. 对得上：口型模板 + 口型内嵌图，照常换成整份图 ----
{
  const node = { id: 'H3-B', workflow: TPL,
    workflowInline: { '136': LIPSYNC,
      '261': { class_type: 'SelfLiftAvatarH3Sampler', inputs: { seed: 1 } } } };
  const probe = boot(node);
  const params = { '136': { drive_audio: ['9060', 0], 'ref_images.ref_image_0': ['9060', 0] },
    '129': { noise_seed: 42 }, '115': { megapixels: 0.7 } };
  assert.deepStrictEqual(probe.staleTargets(params, node.workflowInline), []);
  const sent = JSON.parse(probe.maybeRewrite('/api/canvas-comfy-tasks',
    { method: 'POST', body: body(params, { snapshot: { canvas_id: 'cv', node_id: 'H3-B' } }) }));
  assert.strictEqual(sent.workflow_json['136'].class_type, 'MiniMaxH3AudioConditioningT8');
  assert.strictEqual(probe.state.hits, 1);
  assert.strictEqual(probe.state.win.toasts.length, 0);
  assert.strictEqual(sent.params['261'].seed, 42, '种子对齐照旧');
  assert.strictEqual(sent.params['115'], undefined, '图里没有 115 就丢补丁，照旧');
}

// ---- 3. 反方向同样要拦：内嵌是口型图，节点换成了通用参考（音频走 ref_audios） ----
{
  const inline = { '136': LIPSYNC };
  const probe = boot({ id: 'H3-C', workflow: 'canvas/WF-13-h3-lossless-canvas.json', workflowInline: inline });
  const params = { '136': { 'ref_images.ref_image_0': ['9000', 0], 'ref_audios.ref_audio_0': ['9060', 0] } };
  assert.deepStrictEqual(probe.staleTargets(params, inline), ['136.ref_audios.ref_audio_0']);
}

// ---- 4. autogrow 加槽不算旧图；图里没有的节点号也不算 ----
{
  const inline = { '136': REF2VA, '132': { class_type: 'PrimitiveFloat', inputs: { value: 8 } } };
  const probe = boot({ id: 'N', workflow: TPL, workflowInline: inline });
  assert.deepStrictEqual(probe.staleTargets({
    '136': { 'ref_images.ref_image_3': ['9030', 0], 'ref_images.ref_image_1': null },
    '115': { megapixels: 1 }, '132': { value: 9 }, '9030': LOADER('LoadImage', 'image') }, inline), []);
  // 点号写法的整字段补丁（"261.seed"）落在图里没有的节点上：不参与判定
  assert.deepStrictEqual(probe.staleTargets({ '999.seed': 5 }, inline), []);
}

// ---- 5. 已经是 inline 的请求、没有内嵌的节点：一律不碰 ----
{
  const probe = boot({ id: 'H3-D', workflow: TPL, workflowInline: { '136': LIPSYNC } });
  const already = JSON.stringify({ workflow_json: { '1': { class_type: 'X', inputs: {} } },
    params: {}, snapshot: { node_id: 'H3-D' } });
  assert.strictEqual(probe.maybeRewrite('/api/canvas-comfy-tasks', { method: 'POST', body: already }), null);
  assert.strictEqual(probe.maybeRewrite('/api/canvas-comfy-tasks',
    { method: 'POST', body: body({}, { snapshot: { node_id: 'nope' } }) }), null);
  assert.strictEqual(probe.state.hits, 0);
}

// ---- 6. 换工作流只换工作流：内嵌图寄存，素材入参一个字节都不动 ----
{
  const node = { id: 'H3-E', workflow: 'canvas/GG-MV-30S-768.json', inputs: ['asset_identity'],
    segments: [{ id: 's', prompt: 'p' }],
    workflowInline: { '136': REF2VA } };
  const probe = boot(node);
  const before = JSON.stringify({ inputs: node.inputs, segments: node.segments });
  assert.strictEqual(probe.rebind(node, TPL), true, '换模板要寄存');
  assert.ok(!node.workflowInline, '同一时刻节点上只留当前模板的图');
  assert.ok(node.workflowInlineByWorkflow['canvas/GG-MV-30S-768.json'], '按旧模板名寄存');
  assert.strictEqual(JSON.stringify({ inputs: node.inputs, segments: node.segments }), before,
    '素材入参不许被换工作流动到');
  // 换回去：图回来
  assert.strictEqual(probe.rebind(node, 'canvas/GG-MV-30S-768.json'), true);
  assert.strictEqual(node.workflowInline['136'].class_type, 'MiniMaxH3ReferenceToVideo');
  assert.ok(!node.workflowInlineByWorkflow, '取回后不留空袋子');
  // 没换模板：什么都不做
  node.workflow = 'canvas/GG-MV-30S-768.json';
  assert.strictEqual(probe.rebind(node, 'canvas/GG-MV-30S-768.json'), false);
  assert.ok(node.workflowInline);
  // 换到第三个模板再回来：图跟着模板名走，不串
  assert.strictEqual(probe.rebind(node, 'canvas/WF-13-h3-lossless-canvas.json'), true);
  assert.strictEqual(node.workflowInline, undefined);
  assert.strictEqual(probe.rebind(node, 'canvas/GG-MV-30S-768.json'), true);
  assert.strictEqual(node.workflowInline['136'].class_type, 'MiniMaxH3ReferenceToVideo');
  // 没有内嵌图的节点：不动、不造字段
  const plain = { id: 'P', workflow: TPL };
  assert.strictEqual(probe.rebind(plain, 'canvas/x.json'), false);
  assert.deepStrictEqual(Object.keys(plain).sort(), ['id', 'workflow']);
}

console.log('probe_gg_inline_stale ok');
