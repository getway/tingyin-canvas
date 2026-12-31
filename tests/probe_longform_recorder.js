/* 浏览器授权和磁盘写入边界：流式、暂停、失败、取消、页面离开提示。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function fixture(options = {}) {
  const events = {}, winEvents = {}, writes = [], tracks = [], counters = { close: 0, abort: 0, shares: 0 };
  let now = 1000;
  const panel = { hidden: false, innerHTML: '', setAttribute() {}, querySelector() { return null; } };
  const writer = { async write(blob) { if (options.writeError) throw Error('disk full'); writes.push(blob.size); },
    async close() { if (options.closeError) throw Error('commit failed'); counters.close++; }, async abort() { counters.abort++; } };
  class Recorder {
    static isTypeSupported() { return true; }
    constructor() { this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    pause() { this.state = 'paused'; }
    resume() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; queueMicrotask(() => { this.ondataavailable({ data: new Blob(['tail']) }); this.onstop(); }); }
  }
  const window = { __lfdUx: {}, TingyinDOM: { esc: s => s },
    async showSaveFilePicker() { if (options.cancel) { const e = Error('cancel'); e.name = 'AbortError'; throw e; }
      return { name: 'tutorial.webm', async createWritable() { return writer; } }; },
    MediaRecorder: Recorder, addEventListener: (name, fn) => { winEvents[name] = fn; } };
  const document = { createElement: () => panel, body: { appendChild() {} }, querySelectorAll: () => [],
    addEventListener: (name, fn) => { events[name] = fn; } };
  const navigator = { mediaDevices: { async getDisplayMedia() { counters.shares++;
    if (options.denied) { const e = Error('denied'); e.name = 'NotAllowedError'; throw e; }
    const track = { stop() { tracks.push('stopped'); }, addEventListener() {} };
    return { getTracks: () => [track], getVideoTracks: () => [track] }; }, async getUserMedia() { throw Error('mic denied'); } } };
  vm.runInNewContext(fs.readFileSync('static/js/canvas-longform-recorder.js', 'utf8'), {
    window, navigator, document, MediaRecorder: Recorder, Blob, URL, performance: { now: () => now },
    setInterval: () => 1, clearInterval() {}, setTimeout, console });
  async function click(act) { events.click({ target: { closest: () => ({ dataset: { lfr: act } }) }, preventDefault() {}, stopImmediatePropagation() {} });
    for (let i = 0; i < 15; i++) await new Promise(resolve => setImmediate(resolve)); }
  return { state: window.__lfdUx.recorder.state, click, writes, counters, tracks, winEvents, advance: ms => { now += ms; } };
}
(async () => {
  const f = fixture();
  await f.click('open'); await f.click('choose'); assert.equal(f.counters.shares, 0);
  await f.click('start'); assert.equal(f.state.phase, 'recording');
  f.state.recorder.ondataavailable({ data: new Blob(['abc']) });
  f.advance(2000); await f.click('pause'); f.advance(5000); await f.click('mark');
  assert.equal(f.state.marks.at(-1).seconds, 2, '暂停时间不计入章节时间');
  await f.click('pause'); f.advance(1000);
  let warned = false; f.winEvents.beforeunload({ preventDefault() { warned = true; } }); assert.ok(warned);
  await f.click('stop'); assert.equal(f.state.phase, 'saved'); assert.equal(f.counters.close, 1);
  assert.deepEqual(f.writes, [3, 4]); assert.equal(f.state.marks.at(-1).seconds, 3); assert.equal(f.tracks.length, 1);
  const c = fixture({ cancel: true }); await c.click('open'); await c.click('choose'); assert.equal(c.state.phase, 'idle'); assert.equal(c.counters.shares, 0);
  const d = fixture({ denied: true }); await d.click('open'); await d.click('choose'); await d.click('start'); assert.equal(d.state.phase, 'ready'); assert.equal(d.counters.close, 0);
  const bad = fixture({ writeError: true }); await bad.click('open'); await bad.click('choose'); await bad.click('start');
  bad.state.recorder.ondataavailable({ data: new Blob(['abc']) });
  for (let i = 0; i < 15; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(bad.state.phase, 'idle'); assert.equal(bad.counters.abort, 1); assert.equal(bad.counters.close, 0);
  assert.match(bad.state.error, /写入失败/);
  const close = fixture({ closeError: true }); await close.click('open'); await close.click('choose'); await close.click('start'); await close.click('stop');
  assert.equal(close.state.phase, 'idle'); assert.match(close.state.error, /录屏保存失败/);
  const mic = fixture(); mic.state.mic = true; await mic.click('open'); await mic.click('choose'); await mic.click('start');
  assert.equal(mic.state.phase, 'ready'); assert.equal(mic.tracks.length, 1); assert.match(mic.state.error, /mic denied/);
  assert.equal(f.state.recordingName, 'tutorial.webm');
  console.log('PASS: 分片写盘、暂停计时、章节、停止释放、取消授权、磁盘失败与离页提示');
})().catch(error => { console.error(error); process.exitCode = 1; });
