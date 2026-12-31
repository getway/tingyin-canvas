/* 教程录屏：浏览器授权选取画面，分片直接写用户选择的本机文件。 */
(function () {
  'use strict';
  const S = { phase: 'idle', handle: null, writer: null, recorder: null, streams: [], context: null,
    queue: Promise.resolve(), bytes: 0, pending: 0, started: 0, pausedAt: 0, pausedMs: 0, marks: [], error: '', name: '' };
  let panel, timer;
  const esc = value => window.TingyinDOM.esc(String(value || ''));
  const active = () => ['recording', 'paused', 'stopping'].includes(S.phase);
  function elapsed() { return S.started ? Math.max(0, ((S.pausedAt || performance.now()) - S.started - S.pausedMs) / 1000) : 0; }
  function clock(seconds) { return Math.floor(seconds / 60).toString().padStart(2, '0') + ':' + Math.floor(seconds % 60).toString().padStart(2, '0'); }
  function button(act, label, disabled) { return '<button type="button" data-lfr="' + act + '"' + (disabled ? ' disabled' : '') + '>' + label + '</button>'; }
  function triggerHtml() { return button('open', active() ? '● 录屏中' : '录制教程'); }
  function render() {
    if (!panel) return;
    const running = active(), busy = S.phase === 'choosing' || S.phase === 'starting' || S.phase === 'stopping';
    panel.innerHTML = '<div class="lfr-head"><b>制作过程录屏</b>' + button('hide', '收起', false) + '</div>' +
      '<p class="lfr-note">先选保存位置，再开始并选择要录制的标签页或窗口。声音取决于浏览器分享选项。</p>' +
      '<p role="status">' + esc(S.error || ({idle:'尚未开始', ready:'保存位置已选，点击开始录屏', choosing:'正在选择保存位置…',
        starting:'正在等待画面授权…', recording:'● 正在录制', paused:'Ⅱ 已暂停', stopping:'正在保存…', saved:'已保存录屏'}[S.phase])) +
      ' <strong data-lfr-clock>' + clock(elapsed()) + '</strong></p>' +
      (S.name ? '<small>' + esc(S.name) + '</small>' : '') +
      '<div class="lfr-actions">' + (running ? button('pause', S.phase === 'paused' ? '继续' : '暂停', busy) +
        button('mark', '标记章节', busy) + button('stop', '结束并保存', busy) :
        button('choose', '① 选择保存位置', busy) + button('start', '② 开始录屏', busy || !S.handle)) + '</div>' +
      (!running ? '<label class="lfr-mic"><input type="checkbox" data-lfr-mic' + (S.mic ? ' checked' : '') + (busy ? ' disabled' : '') + '> 同时录制麦克风讲解</label>' : '') +
      (S.marks.length ? '<p class="lfr-note">已标记 ' + S.marks.length + ' 个章节（' + esc(S.marks.at(-1).label) + '）</p>' + button('chapters', '导出章节清单', busy) : '') +
      (running ? '<p class="lfr-note">切回画布仍会继续录制；离开网页前请结束并保存。</p>' : '');
    document.querySelectorAll('#lfdDirector [data-lfr="open"]').forEach(b => { b.textContent = running ? '● 录屏中' : '录制教程'; });
  }
  function open() {
    if (!panel) { panel = document.createElement('aside'); panel.className = 'lfd-recorder'; panel.setAttribute('aria-label', '教程录屏控制'); document.body.appendChild(panel); }
    panel.hidden = false; render();
  }
  async function choose() {
    if (!window.showSaveFilePicker || !navigator.mediaDevices?.getDisplayMedia || !window.MediaRecorder) {
      S.error = '当前浏览器不支持流式录屏保存，请使用桌面 Chrome 或 Edge，并通过本地或 HTTPS 地址打开。'; render(); return;
    }
    S.phase = 'choosing'; S.error = ''; render();
    try {
      S.handle = await window.showSaveFilePicker({ suggestedName: 'director-tutorial-' + new Date().toISOString().replace(/[:.]/g, '-') + '.webm',
        types: [{ description: 'WebM 录屏', accept: { 'video/webm': ['.webm'] } }] });
      S.name = S.handle.name; S.phase = 'ready';
    } catch (error) { S.phase = S.handle ? 'ready' : 'idle'; if (error.name !== 'AbortError') S.error = '选择保存位置失败：' + error.message; }
    render();
  }
  function release() {
    S.streams.forEach(stream => stream.getTracks().forEach(t => t.stop())); S.streams = [];
    if (S.context) { S.context.close().catch(() => {}); S.context = null; }
    clearInterval(timer);
  }
  function mark(label) {
    if (!S.started || !['recording', 'paused'].includes(S.phase)) return;
    const D = window.__lfd, n = D && window.__h3?.nodeById(D.openNode), seg = n?.segments?.[D.sel];
    S.marks.push({ seconds: Math.round(elapsed() * 1000) / 1000, label: label || '镜头 ' + ((D?.sel || 0) + 1) + (seg?.shotLabel ? ' · ' + seg.shotLabel : ''),
      node_id: n?.id || '', segment_id: seg?.segmentId || '' });
    render();
  }
  function enqueue(blob) {
    if (!blob.size || S.writeFailed) return;
    S.pending += blob.size;
    S.queue = S.queue.then(() => S.writer.write(blob)).then(() => { S.bytes += blob.size; S.pending -= blob.size; }).catch(error => {
      S.writeFailed = true; S.error = '写入失败：' + error.message + '。请保留原稿并重新录制。'; stop();
    });
    if (S.pending > 32 * 1024 * 1024) { S.error = '磁盘写入过慢，已停止录制并保存已接收内容。'; stop(); }
  }
  async function finish() {
    release(); await S.queue;
    try {
      if (S.writeFailed) await S.writer.abort();
      else { await S.writer.close(); S.phase = 'saved'; }
    } catch (error) { S.error = '录屏保存失败：' + error.message; }
    finally { S.writer = null; S.recorder = null; S.handle = null; if (S.phase !== 'saved') S.phase = 'idle'; render(); }
  }
  async function audioStream(display) {
    if (!S.mic) return display;
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true }); S.streams.push(mic);
    S.context = new AudioContext();
    const dest = S.context.createMediaStreamDestination();
    [display, mic].filter(s => s.getAudioTracks().length).forEach(s => S.context.createMediaStreamSource(s).connect(dest));
    await S.context.resume();
    return new MediaStream([...display.getVideoTracks(), ...dest.stream.getAudioTracks()]);
  }
  async function start() {
    if (active() || S.phase !== 'ready' || !S.handle) return;
    S.phase = 'starting'; S.error = ''; render();
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
      S.streams = [display];
      const stream = await audioStream(display);
      S.writer = await S.handle.createWritable();
      const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
      if (!mimeType) throw new Error('浏览器没有可用的 WebM 编码器');
      S.recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4500000 });
      Object.assign(S, { recordingName: S.name, queue: Promise.resolve(), bytes: 0, pending: 0, started: performance.now(), pausedAt: 0, pausedMs: 0, marks: [], writeFailed: false });
      S.recorder.ondataavailable = event => enqueue(event.data);
      S.recorder.onstop = finish;
      S.recorder.onerror = event => { S.error = '录屏中断：' + (event.error?.message || '浏览器编码失败'); stop(); };
      display.getVideoTracks()[0].addEventListener('ended', stop, { once: true });
      S.recorder.start(1000); S.phase = 'recording'; mark('录制开始');
      timer = setInterval(() => { const el = panel?.querySelector('[data-lfr-clock]'); if (el) el.textContent = clock(elapsed()); }, 500);
    } catch (error) {
      release(); if (S.writer) { await S.writer.abort().catch(() => {}); S.writer = null; }
      S.recorder = null; S.phase = 'ready'; S.error = error.name === 'NotAllowedError' ? '未授权录屏，尚未开始。可再次点击开始。' : '录屏未开始：' + error.message;
    }
    render();
  }
  function pause() {
    if (S.phase === 'recording') { S.recorder.pause(); S.pausedAt = performance.now(); S.phase = 'paused'; }
    else if (S.phase === 'paused') { S.recorder.resume(); S.pausedMs += performance.now() - S.pausedAt; S.pausedAt = 0; S.phase = 'recording'; }
    render();
  }
  function stop() {
    if (!S.recorder || S.recorder.state === 'inactive' || S.phase === 'stopping') return;
    mark('录制结束'); S.pausedAt = S.pausedAt || performance.now(); S.phase = 'stopping'; S.recorder.stop(); render();
  }
  function chapters() {
    const name = S.recordingName || S.name;
    const blob = new Blob([JSON.stringify({ format: 'director-recording/v1', video: name, seconds: elapsed(), chapters: S.marks }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name.replace(/\.webm$/i, '') + '-chapters.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  document.addEventListener('click', event => {
    const b = event.target.closest?.('[data-lfr]'); if (!b) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const actions = { open, choose, start, pause, stop, mark: () => mark(), chapters, hide: () => { panel.hidden = true; } };
    actions[b.dataset.lfr]?.();
  }, true);
  document.addEventListener('change', event => { if (event.target.matches?.('[data-lfr-mic]')) S.mic = event.target.checked; });
  window.addEventListener('beforeunload', event => { if (active()) { event.preventDefault(); event.returnValue = ''; } });
  window.__lfdUx.recorder = { triggerHtml, open, mark, state: S };
})();
