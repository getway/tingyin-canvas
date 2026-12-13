/* 顶栏胶囊组的 DOM 探针（node tests/probe_topbar_hub.js）。
 *
 * 用最小 DOM stub 真跑 canvas-topbar-hub.js 的纯逻辑段（读数换算 / 浮层内容），
 * 不复制实现 —— 复制就会漂。钉住三条：
 *   ① gb/meter 把 MiB 换成 GB、高占用标红；
 *   ② 系统浮层含 GPU / 版本 / 显存内存，读不到时显示原因；
 *   ③ 打赏浮层用 /api/status 的地址（含版本戳），非法地址被过滤。
 * 事件绑定 / DOM 注入留给浏览器端 CDP 验收，这里不切进来。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'canvas-topbar-hub.js');
const src = fs.readFileSync(FILE, 'utf8');

function slice(startMark, endMark) {
  const from = src.indexOf(startMark);
  const to = src.indexOf(endMark, from + startMark.length);
  if (from < 0 || to < 0) throw new Error('源码里找不到 ' + startMark + ' … ' + endMark);
  return src.slice(from, to);
}

/* 纯函数段：工具函数（含 esc/safeUrl/gb/pct）+ 浮层内容生成。
   源码里 stats/status 是闭包变量，这里在返回前用入参重新赋值，模拟接口回来后的状态。
   页面里 `esc()` 是 lib/dom.js 的一行别名（63a4e08 起 `esc` → `TingyinDOM.esc`），
   探针得先把那份真库装进 window —— 复制一份 esc 就是第二实现，会漂。 */
const DOM_LIB = fs.readFileSync(
  path.join(__dirname, '..', 'static', 'js', 'lib', 'dom.js'), 'utf8');

const code = slice("var VERSION =", "function toast(")
  + slice("function meter(", "var ICON =");

function harness(state) {
  const win = { __ASSET_V__: 'v1' };
  const document = { getElementById() { return null; } };
  /* dom.js 是 IIFE，先在 factory 里跑一遍把 TingyinDOM 挂到 window */
  const factory = new Function('window', 'document', 'S',
    DOM_LIB + '\n' + code + '\n;stats = S.stats || null;status = S.status || null;'
      + '\nreturn { sysHtml, rewardHtml, gb, meter };');
  return factory(win, document, state);
}

const stats = {
  ok: true,
  device: 'cuda:0 Test 4090',
  vram: { total_mb: 16384, used_mb: 8192, free_mb: 8192 },
  ram: { total_mb: 65536, used_mb: 32768, free_mb: 32768 },
  versions: { comfyui: '0.43.0', python: '3.13.12', pytorch: '2.12.1' },
  os: 'win32'
};

// ① 系统读数换算 + 占用条
{
  const h = harness({ stats, status: null });
  assert.strictEqual(h.gb(16384), '16.0');
  assert.strictEqual(h.gb(8192), '8.0');
  assert.ok(h.meter(90, 100).includes('hot'), '高占用应标红');
  assert.ok(!h.meter(10, 100).includes('hot'), '低占用不应标红');
}

// ② 系统浮层内容来自真实读数
{
  const html = harness({ stats, status: null }).sysHtml();
  assert.ok(html.includes('cuda:0 Test 4090'), '浮层应含 GPU 型号');
  assert.ok(html.includes('0.43.0'), '浮层应含 ComfyUI 版本');
  assert.ok(html.includes('8.0 / 16.0 GB'), '浮层应含显存 GB 读数');
  assert.ok(html.includes('32.0 / 64.0 GB'), '浮层应含内存 GB 读数');
  const bad = harness({ stats: { ok: false, reason: 'offline' }, status: null }).sysHtml();
  assert.ok(bad.includes('offline'), '读不到时应显示原因');
}

// ③ 打赏浮层用 /api/status 的地址，不写死
{
  const status = {
    reward_qr: 'reward-qr.png', reward_wechat: 'wx_demo',
    reward_note: '开源免费', repo_url: 'https://github.com/getway/tingyin-canvas'
  };
  const html = harness({ stats, status }).rewardHtml();
  assert.ok(html.includes('/static/images/reward-qr.png?v=v1'), '赞赏码路径 + 版本戳');
  assert.ok(html.includes('wx_demo'), '微信号');
  assert.ok(html.includes('已打赏') && html.includes('优先答疑'), '打赏备注提示（与设置页同口径）');
  assert.ok(html.includes('https://github.com/getway/tingyin-canvas'), '仓库链接来自 status');
  assert.ok(!html.includes('在线体验'), '体验站已下线，帮助浮层不再给在线体验入口');
  const evil = harness({ stats, status: { repo_url: 'javascript:alert(1)' } }).rewardHtml();
  assert.ok(!evil.includes('javascript:'), '非法地址必须被过滤');
}

console.log('probe_topbar_hub: OK');
