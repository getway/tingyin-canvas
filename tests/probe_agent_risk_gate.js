/* AI 助手删除/大批量修改授权门探针（node tests/probe_agent_risk_gate.js）。
 * 从 canvas-agent.js / global-agent.js 原样切出风险判定段执行，不复制实现：
 *   1. 删除任意数量 -> confirm（画布）/ 整批挂起（全局）
 *   2. 单批影响 >5 个节点 -> confirm；拆批累计 >5 -> 后一批 confirm
 *   3. 小改动（<=5）自动放行；新建类加法不计批量
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

function slice(src, startMark, endMark) {
  const from = src.indexOf(startMark);
  const to = src.indexOf(endMark, from + startMark.length);
  if (from < 0 || to < 0) throw new Error('源码里找不到 ' + startMark);
  return src.slice(from, to);
}
const step = (tool, args) => ({ tool, args: args || {}, status: 'pending' });
const ids = (n) => Array.from({ length: n }, (_, i) => 'n' + i);

/* ---- 画布助手 ---- */
const canvasSrc = fs.readFileSync(
  path.join(__dirname, '..', 'static', 'js', 'canvas-agent.js'), 'utf8');
const canvasCode = slice(canvasSrc, 'const BULK_LIMIT', '/* ------------------------------ 消息与工具协议');
const canvas = new Function(
  'const state = { autoRun: true, turnModifyCount: 0 };'
  + 'function groupOf(n) { return n === "node.delete" ? "delete" : "write"; } function isAllowed() { return true; }'
  + canvasCode
  + ';return { gateSteps, affectedCount, state };')();

// 删除 1 个也要授权（autoRun 开着也一样）
let steps = [step('node.delete', { node_id: 'n1' })];
canvas.gateSteps(steps);
assert.strictEqual(steps[0].status, 'confirm', '删除必须停在确认卡');
assert.match(steps[0].risk, /删除/);

// 小改动放行
canvas.state.turnModifyCount = 0;
steps = [step('prompt.set', { node_id: 'n1', text: 'x' }),
         step('node.set_params', { node_ids: ids(3), params: {} })];
canvas.gateSteps(steps);
assert.deepStrictEqual(steps.map((s) => s.status), ['pending', 'pending'],
  '影响 <=5 的小改动应自动执行');

// 单步大批量
canvas.state.turnModifyCount = 0;
steps = [step('node.set_params', { node_ids: ids(6), params: {} })];
canvas.gateSteps(steps);
assert.strictEqual(steps[0].status, 'confirm', '单步影响 6 个必须授权');
assert.match(steps[0].risk, /大批量/);

// 拆批绕过：第一批 5 个放行，第二批再改 1 个累计 6 -> 授权
canvas.state.turnModifyCount = 0;
steps = [step('node.move', { nodes: ids(5).map((id) => ({ id })) })];
canvas.gateSteps(steps);
assert.strictEqual(steps[0].status, 'pending');
steps = [step('prompt.set', { node_id: 'n9', text: 'x' })];
canvas.gateSteps(steps);
assert.strictEqual(steps[0].status, 'confirm', '拆批累计超过 5 必须授权');

// 新建是加法，不计批量；flow.batch 不 auto_run 不计、auto_run 大批量计
canvas.state.turnModifyCount = 0;
steps = [step('flow.batch', { shots: ids(12).map(() => ({ prompt: 'x' })) })];
canvas.gateSteps(steps);
assert.strictEqual(steps[0].status, 'pending', '只建节点不开跑不算大批量修改');
canvas.state.turnModifyCount = 0;
steps = [step('flow.batch', { auto_run: true, shots: ids(12).map(() => ({ prompt: 'x' })) })];
canvas.gateSteps(steps);
assert.strictEqual(steps[0].status, 'confirm', 'auto_run 批量生成 12 个必须授权');

/* ---- 全局助手 ---- */
const globalSrc = fs.readFileSync(
  path.join(__dirname, '..', 'static', 'js', 'global-agent.js'), 'utf8');
const globalCode = slice(globalSrc, 'var BULK_LIMIT', '// ------------------------------ UI 构建');
const globalAgent = new Function(
  'var state = { turnModifyCount: 0 }; var DELETE_TOOLS = { "node.delete": 1 }; function capAllowed() { return true; }'
  + globalCode
  + ';return { batchRisk, state };')();

assert.match(globalAgent.batchRisk([step('node.delete', { node_id: 'n1' })]).reason, /删除/);
globalAgent.state.turnModifyCount = 0;
assert.strictEqual(globalAgent.batchRisk(
  [step('node.set_params', { node_ids: ids(5), params: {} })]), null);
assert.match(globalAgent.batchRisk(
  [step('prompt.set', { node_id: 'n9', text: 'x' })]).reason, /大批量/,
  '全局助手拆批累计同样要拦');

console.log('probe_agent_risk_gate: ok');
