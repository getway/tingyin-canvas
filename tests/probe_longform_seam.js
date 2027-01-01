/* node tests/probe_longform_seam.js — T01 接缝循环预览（A01–A04）离线行为测试 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const seamPath = path.join(ROOT, 'static', 'js', 'canvas-longform-seam-player.js');
assert.ok(fs.existsSync(seamPath), '缺少 static/js/canvas-longform-seam-player.js');

const h3Html = fs.readFileSync(path.join(ROOT, 'static', 'h3.html'), 'utf8');
assert.ok(
  h3Html.includes('/static/js/canvas-longform-seam-player.js'),
  'static/h3.html 必须加载 canvas-longform-seam-player.js'
);
assert.ok(
  h3Html.indexOf('canvas-longform-seam-player.js') < h3Html.indexOf('canvas-longform-director.js'),
  'canvas-longform-seam-player.js 应在 canvas-longform-director.js 之前加载'
);
assert.ok(!/canvas-longform-seam-player\.js\?v=/.test(h3Html), '禁止写死 ?v= 版本戳');

const directorSrc = fs.readFileSync(path.join(ROOT, 'static', 'js', 'canvas-longform-director.js'), 'utf8');
assert.ok(directorSrc.includes('__lfdSeamPlayer'), 'canvas-longform-director.js 必须接入 __lfdSeamPlayer');

const seamMod = require(seamPath);
const {
  isSameOriginMediaUrl,
  usableRangeOf,
  buildPlan,
  availabilityOf,
  createController
} = seamMod;

/* ---- A01: 标准 8 段 × 4 秒夹具（fixtures/cases.json preview 口径） ---- */
const baseSegs = [
  { segmentId: 's01', index: 1, start: 0, end: 4, duration: 4, videoFile: 'a.webm', status: 'succeeded' },
  { segmentId: 's02', index: 2, start: 4, end: 8, duration: 4, videoFile: 'b.webm', status: 'succeeded' },
  { segmentId: 's03', index: 3, start: 8, end: 12, duration: 4, videoFile: 'c.webm', status: 'succeeded' },
  { segmentId: 's04', index: 4, start: 12, end: 16, duration: 4, videoFile: 'd.webm', status: 'succeeded' },
  { segmentId: 's05', index: 5, start: 16, end: 20, duration: 4, videoFile: 'e.webm', status: 'succeeded' }
];
const toUrl = f => (f ? '/assets/output/' + f : '');

const entryPlan = buildPlan(baseSegs, 2, 'entry', 2, { urlOf: toUrl });
assert.equal(entryPlan.ok, true);
assert.deepEqual(
  entryPlan.clips.map(c => [c.segmentId, c.start, c.end]),
  [['s02', 2, 4], ['s03', 0, 2]],
  'A01 入点应为 s02[2,4)->s03[0,2)'
);

const exitPlan = buildPlan(baseSegs, 2, 'exit', 2, { urlOf: toUrl });
assert.equal(exitPlan.ok, true);
assert.deepEqual(
  exitPlan.clips.map(c => [c.segmentId, c.start, c.end]),
  [['s03', 2, 4], ['s04', 0, 2]],
  'A01 出点应为 s03[2,4)->s04[0,2)'
);

/* ---- A02: 三镜模式 + 短片(0.7s) + 裁切起播(0.4s) ---- */
const triplePlan = buildPlan(baseSegs, 2, 'triple', 2, { urlOf: toUrl });
assert.equal(triplePlan.ok, true);
assert.deepEqual(
  triplePlan.clips.map(c => [c.segmentId, c.start, c.end]),
  [['s02', 2, 4], ['s03', 0, 4], ['s04', 0, 2]],
  'A02 三镜应完整播放一次中段，不能重复拼接首尾窗口'
);

const edgeSegs = [
  { segmentId: 's02', index: 2, start: 4, end: 8, duration: 4, videoFile: 'b.webm' },
  { segmentId: 's03', index: 3, start: 8, end: 12, duration: 4, trimIn: 0.4, trimOut: 4, videoFile: 'c.webm' },
  { segmentId: 's04', index: 4, start: 12, end: 16, duration: 4, videoFile: 'd.webm' }
];
const edgePlan = buildPlan(edgeSegs, 1, 'triple', 2, {
  urlOf: toUrl,
  mediaDurations: { s02: 0.7, s03: 4.0, s04: 4.0 }
});
assert.equal(edgePlan.ok, true);
assert.deepEqual(
  edgePlan.clips.map(c => [c.segmentId, Number(c.start.toFixed(3)), Number(c.end.toFixed(3))]),
  [['s02', 0, 0.7], ['s03', 0.4, 4], ['s04', 0, 2]],
  'A02 短片不越界，裁切段不从 0 秒误播'
);

const edgeEntry = buildPlan(edgeSegs, 1, 'entry', 2, {
  urlOf: toUrl,
  mediaDurations: { s02: 0.7, s03: 4.0 }
});
assert.deepEqual(
  edgeEntry.clips.map(c => [c.segmentId, Number(c.start.toFixed(3)), Number(c.end.toFixed(3))]),
  [['s02', 0, 0.7], ['s03', 0.4, 2.4]],
  'A02 入点对裁切中段应从 [in, min(in+W, out)) 计算'
);

const rClamp = usableRangeOf({ trimIn: 0.4, trimOut: 5.0, duration: 4 }, 3.2);
assert.deepEqual([Number(rClamp.in.toFixed(3)), Number(rClamp.out.toFixed(3))], [0.4, 3.2]);

/* ---- A03: 首段、末段、缺片、外部链接 ---- */
const firstAvail = availabilityOf(baseSegs, 0, { urlOf: toUrl });
assert.equal(firstAvail.entry.enabled, false);
assert.equal(firstAvail.triple.enabled, false);
assert.equal(firstAvail.exit.enabled, true);

const lastAvail = availabilityOf(baseSegs, baseSegs.length - 1, { urlOf: toUrl });
assert.equal(lastAvail.entry.enabled, true);
assert.equal(lastAvail.exit.enabled, false);
assert.equal(lastAvail.triple.enabled, false);

const missingSegs = [
  { segmentId: 's02', index: 2, duration: 4, videoFile: 'b.webm' },
  { segmentId: 's03', index: 3, duration: 4, videoFile: '' },
  { segmentId: 's04', index: 4, duration: 4, videoFile: 'd.webm' }
];
const missAvail = availabilityOf(missingSegs, 1, { urlOf: toUrl });
assert.equal(missAvail.entry.enabled, false);
assert.equal(missAvail.exit.enabled, false);
assert.equal(missAvail.triple.enabled, false);
assert.ok(missAvail.entry.reason.includes('缺') || missAvail.entry.reason.includes('没有'));

assert.equal(isSameOriginMediaUrl('/assets/output/a.webm', 'http://127.0.0.1:8000'), true);
assert.equal(isSameOriginMediaUrl('/assets/input/sub/a.mp4', 'http://127.0.0.1:8000'), true);
assert.equal(isSameOriginMediaUrl('/api/view?filename=a.webm&type=output', 'http://127.0.0.1:8000'), true);
assert.equal(isSameOriginMediaUrl('https://evil.example/a.webm', 'http://127.0.0.1:8000'), false);
assert.equal(isSameOriginMediaUrl('//evil.example/a.webm', 'http://127.0.0.1:8000'), false);
assert.equal(isSameOriginMediaUrl('/assets/output/../secret.webm', 'http://127.0.0.1:8000'), false);

const extSegs = [
  { segmentId: 's02', index: 2, duration: 4, videoFile: 'https://evil.example/b.webm' },
  { segmentId: 's03', index: 3, duration: 4, videoFile: 'c.webm' }
];
const extAvail = availabilityOf(extSegs, 1, {
  urlOf: f => (f.startsWith('http') ? f : '/assets/output/' + f),
  origin: 'http://127.0.0.1:8000'
});
assert.equal(extAvail.entry.enabled, false);
assert.ok(extAvail.entry.reason.includes('外部') || extAvail.entry.reason.includes('同源'));

/* ---- A04: 会话状态机（循环切换、单次推进守卫、轮询不打断、换版/停止/恢复播放头） ---- */
function makeFakeVideo() {
  const listeners = {};
  return {
    src: '',
    muted: false,
    paused: true,
    currentTime: 0,
    duration: 4,
    readyState: 0,
    playCalls: 0,
    pauseCalls: 0,
    loadCalls: 0,
    classList: {
      _set: new Set(),
      toggle(c, on) { if (on) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); }
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    removeEventListener(ev, fn) {
      listeners[ev] = (listeners[ev] || []).filter(x => x !== fn);
    },
    emit(ev) { (listeners[ev] || []).slice().forEach(fn => fn()); },
    removeAttribute(attr) { if (attr === 'src') this.src = ''; },
    load() { this.loadCalls++; },
    play() { this.paused = false; this.playCalls++; return Promise.resolve(); },
    pause() { this.paused = true; this.pauseCalls++; }
  };
}

let mainPaused = 0, audioStopped = 0, restoredTime = null, restoredMuted = null;
const fakeMain = {
  currentTime: 1.75,
  muted: true,
  paused: false,
  pause() { this.paused = true; mainPaused++; }
};
const vA = makeFakeVideo();
const vB = makeFakeVideo();
let statusUpdates = [];

const ctrl = createController({
  videos: [vA, vB],
  origin: 'http://127.0.0.1:8000',
  pauseMain() {
    const snap = { time: fakeMain.currentTime, muted: fakeMain.muted };
    fakeMain.pause();
    audioStopped++;
    return snap;
  },
  restoreMain(snap) {
    if (snap) {
      fakeMain.currentTime = snap.time;
      restoredTime = snap.time;
      restoredMuted = fakeMain.muted;
    }
  },
  onState(st) { statusUpdates.push(Object.assign({}, st)); },
  now: () => 1000
});

const ctx = {
  canvasId: 'cv1',
  nodeId: 'n1',
  segs: baseSegs,
  index: 2,
  urlOf: toUrl
};
const started = ctrl.start(ctx, 'entry', 2);
assert.equal(started, true, 'A04 应能启动入点循环');
assert.equal(ctrl.isActive(), true);
assert.equal(mainPaused, 1, '启动时暂停主播放器');
assert.equal(audioStopped, 1, '启动时暂停时间线音频');
assert.equal(vA.muted, true, '初始必须静音');
assert.equal(vB.muted, true, '双 video 均初始静音');

// 模拟 metadata + seeked 完成
vA.readyState = 1;
vA.emit('loadedmetadata');
assert.equal(vA.currentTime, 2, 's02 尾窗应定位到 2s');
vA.emit('seeked');
assert.equal(vA.playCalls, 1, 'seeked 后才 play');

// 普通轮询：相同身份与版本不应打断
const sameCtx = {
  canvasId: 'cv1',
  nodeId: 'n1',
  segs: baseSegs.map(s => Object.assign({}, s)),
  index: 2,
  urlOf: toUrl
};
assert.equal(ctrl.reconcile(sameCtx), true, '普通轮询（身份和版本未变）不得打断预览');
assert.equal(ctrl.isActive(), true);

// 模拟到达片段终点，测试单次推进守卫（连续两次触发只推进一次）
vA.currentTime = 4.01;
ctrl._tickForTest();
ctrl._tickForTest();
assert.equal(ctrl.getState().clipIndex, 1, '切段回调只允许推进一次，跳到 s03');

// 模拟 s03 播放完毕 → 回到 clip 0 且 loopCount++
vB.readyState = 1;
vB.emit('loadedmetadata');
assert.equal(vB.currentTime, 0, 's03 首窗应定位到 0s');
vB.emit('seeked');
vB.currentTime = 2.02;
ctrl._tickForTest();
assert.equal(ctrl.getState().clipIndex, 0, '一轮结束应循环回 clip 0');
assert.equal(ctrl.getState().loopCount, 1, '循环计数应递增');

// 换版（s03.videoFile 变了）→ reconcile 必须自动停止并恢复主播放头
const changedVerCtx = {
  canvasId: 'cv1',
  nodeId: 'n1',
  segs: baseSegs.map(s => (s.segmentId === 's03' ? Object.assign({}, s, { videoFile: 'c_v2.webm' }) : Object.assign({}, s))),
  index: 2,
  urlOf: toUrl
};
assert.equal(ctrl.reconcile(changedVerCtx), false, '换版后必须停止会话');
assert.equal(ctrl.isActive(), false);
assert.equal(restoredTime, 1.75, '停止后必须恢复主播放头');
assert.equal(restoredMuted, true, '停止后不得擅自恢复声音');

// 过期回调废弃：停止后再次触发旧 video 事件不能重启播放
const playCallsBefore = vA.playCalls + vB.playCalls;
vA.emit('loadedmetadata');
vA.emit('seeked');
vA.emit('ended');
assert.equal(vA.playCalls + vB.playCalls, playCallsBefore, '停止后的过期回调必须被废弃');

// A03 异常注入：媒体解码失败 → 报错停止，不越过继续
assert.equal(ctrl.start(ctx, 'entry', 2), true);
vA.emit('error');
assert.equal(ctrl.isActive(), false, '解码失败后必须停止循环');
assert.ok(ctrl.getState().error.includes('解码失败'), '解码失败必须给出中文提示');

// A03 异常注入：浏览器拒绝播放（play() reject）→ 报错停止
const vRejA = makeFakeVideo();
const vRejB = makeFakeVideo();
vRejA.play = function () { return Promise.reject(new Error('NotAllowedError')); };
const rejCtrl = createController({ videos: [vRejA, vRejB], origin: 'http://127.0.0.1:8000' });
assert.equal(rejCtrl.start(ctx, 'entry', 2), true);
vRejA.readyState = 1;
vRejA.emit('loadedmetadata');
vRejA.emit('seeked');

// 导演台接线检查：Esc 优先停循环再关导演台
const escIdx = directorSrc.lastIndexOf("ev.key === 'Escape'");
const escBlock = directorSrc.slice(escIdx, escIdx + 900);
assert.ok(
  escBlock.indexOf('stopSeamPreview') > 0 && escBlock.indexOf('stopSeamPreview') < escBlock.indexOf('closeDirector'),
  'Esc 必须优先停止接缝循环，最后才退出导演台'
);

setTimeout(() => {
  assert.equal(rejCtrl.isActive(), false, 'play() 被拒绝后必须停止循环');
  assert.ok(rejCtrl.getState().error.includes('拒绝播放'), 'play() 被拒绝必须给出中文提示');
  console.log('PASS: seam preview plan, trim/clamp, security, loop state machine, poll keepalive, error handling, cleanup');
}, 10);
