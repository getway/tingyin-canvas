/* 长视频导演台 · 接缝循环预览（只读本地预览：双 video 交替预载，不改原片、不发起生成） */
(function (root) {
  'use strict';

  var VALID_WINDOWS = [0.5, 1, 2];
  var DEFAULT_WINDOW = 2;
  var MIN_USABLE_SEC = 0.04;
  var LOAD_TIMEOUT_MS = 6000;

  function num(v, fallback) {
    var x = Number(v);
    return Number.isFinite(x) ? x : fallback;
  }

  function clamp(v, lo, hi) {
    if (hi < lo) return lo;
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function round3(v) {
    return Math.round(v * 1000) / 1000;
  }

  function fmtSec(v) {
    var x = num(v, 0);
    return x.toFixed(2) + 's';
  }

  function segIdOf(seg, idx) {
    return String((seg && (seg.segmentId || seg.segment_id)) || ('idx-' + idx));
  }

  function segLabelOf(seg, idx) {
    if (seg && seg.shotLabel) return String(seg.shotLabel);
    var n = (seg && Number(seg.index)) || (idx + 1);
    return 'S' + String(n).padStart(2, '0');
  }

  function isSameOriginMediaUrl(raw, origin) {
    var s = String(raw || '').trim();
    if (!s) return false;
    if (/^(?:javascript|data|blob):/i.test(s)) return false;
    if (s.indexOf('//') === 0 || s.indexOf('\\') >= 0) return false;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(s)) return false;
    var base = origin || (typeof location !== 'undefined' && location && location.origin) || 'http://127.0.0.1';
    try {
      var u = new URL(s, base);
      if (u.origin !== base) return false;
      var p = u.pathname || '';
      if (p.indexOf('/assets/input/') === 0 || p.indexOf('/assets/output/') === 0) return true;
      if (p === '/api/view') return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  function rawTrimIn(seg) {
    if (!seg) return null;
    var keys = ['trimIn', 'trim_in', 'sourceIn', 'source_in', 'clipIn', 'clip_in', 'trimStart', 'trim_start'];
    for (var i = 0; i < keys.length; i++) {
      if (seg[keys[i]] != null && seg[keys[i]] !== '') {
        var x = Number(seg[keys[i]]);
        if (Number.isFinite(x)) return x;
      }
    }
    return null;
  }

  function rawTrimOut(seg) {
    if (!seg) return null;
    var keys = ['trimOut', 'trim_out', 'sourceOut', 'source_out', 'clipOut', 'clip_out', 'trimEnd', 'trim_end'];
    for (var i = 0; i < keys.length; i++) {
      if (seg[keys[i]] != null && seg[keys[i]] !== '') {
        var x = Number(seg[keys[i]]);
        if (Number.isFinite(x)) return x;
      }
    }
    return null;
  }

  function fallbackDuration(seg) {
    if (!seg) return 0;
    var d = num(seg.duration, NaN);
    if (Number.isFinite(d) && d > 0) return d;
    var st = num(seg.start, NaN);
    var en = num(seg.end, NaN);
    if (Number.isFinite(st) && Number.isFinite(en) && en > st) return en - st;
    return 0;
  }

  /* 根据成片实际可用时长和已有裁切信息计算 [in, out) */
  function usableRangeOf(seg, mediaDuration) {
    var hasMedia = Number.isFinite(Number(mediaDuration)) && Number(mediaDuration) > 0;
    var limit = hasMedia ? Number(mediaDuration) : fallbackDuration(seg);
    var tIn = rawTrimIn(seg);
    var tOut = rawTrimOut(seg);
    var lo = tIn != null ? Math.max(0, tIn) : 0;
    var hi = tOut != null ? tOut : limit;
    if (hasMedia) {
      lo = clamp(lo, 0, limit);
      hi = clamp(hi, lo, limit);
    } else if (limit > 0) {
      lo = clamp(lo, 0, limit);
      hi = clamp(hi, lo, limit);
    } else {
      hi = Math.max(lo, hi);
    }
    return { in: round3(lo), out: round3(hi), duration: round3(Math.max(0, hi - lo)) };
  }

  function windowSlice(range, kind, winSec) {
    var w = num(winSec, DEFAULT_WINDOW);
    if (w <= 0) w = DEFAULT_WINDOW;
    if (kind === 'tail') {
      return { start: round3(Math.max(range.in, range.out - w)), end: round3(range.out) };
    }
    if (kind === 'head') {
      return { start: round3(range.in), end: round3(Math.min(range.in + w, range.out)) };
    }
    return { start: round3(range.in), end: round3(range.out) };
  }

  function checkSegMedia(seg, idx, opts) {
    if (!seg) return { ok: false, reason: '缺少该镜头' };
    var label = segLabelOf(seg, idx);
    var file = String(seg.videoFile || seg.video_file || '').trim();
    if (!file) return { ok: false, reason: label + ' 还没有成片' };
    var url = opts && typeof opts.urlOf === 'function' ? String(opts.urlOf(file, seg) || '') : file;
    if (!url) return { ok: false, reason: label + ' 缺少视频地址' };
    if (!isSameOriginMediaUrl(url, opts && opts.origin)) {
      return { ok: false, reason: label + ' 为外部链接，已拦截（仅支持同源本地素材）' };
    }
    return { ok: true, url: url, file: file, label: label };
  }

  function availabilityOf(segs, index, opts) {
    var list = Array.isArray(segs) ? segs : [];
    var i = Number(index);
    var cur = (i >= 0 && i < list.length) ? list[i] : null;
    var prev = i > 0 ? list[i - 1] : null;
    var next = (i >= 0 && i < list.length - 1) ? list[i + 1] : null;

    var curChk = cur ? checkSegMedia(cur, i, opts) : { ok: false, reason: '未选中镜头' };
    var prevChk = prev ? checkSegMedia(prev, i - 1, opts) : { ok: false, reason: '首段没有上段' };
    var nextChk = next ? checkSegMedia(next, i + 1, opts) : { ok: false, reason: '末段没有下段' };

    function joinReasons(a, b, c) {
      var arr = [];
      if (a && !a.ok) arr.push(a.reason);
      if (b && !b.ok) arr.push(b.reason);
      if (c && !c.ok) arr.push(c.reason);
      return arr.join('；');
    }

    return {
      entry: {
        enabled: !!(prevChk.ok && curChk.ok),
        reason: prevChk.ok && curChk.ok ? '' : joinReasons(prevChk, curChk)
      },
      exit: {
        enabled: !!(curChk.ok && nextChk.ok),
        reason: curChk.ok && nextChk.ok ? '' : joinReasons(curChk, nextChk)
      },
      triple: {
        enabled: !!(prevChk.ok && curChk.ok && nextChk.ok),
        reason: prevChk.ok && curChk.ok && nextChk.ok ? '' : joinReasons(prevChk, curChk, nextChk)
      }
    };
  }

  function buildPlan(segs, index, mode, winSec, opts) {
    var list = Array.isArray(segs) ? segs : [];
    var i = Number(index);
    var avail = availabilityOf(list, i, opts);
    if (!avail[mode] || !avail[mode].enabled) {
      return {
        ok: false,
        reason: (avail[mode] && avail[mode].reason) || '当前模式不可用',
        clips: []
      };
    }
    var specs = mode === 'entry'
      ? [{ idx: i - 1, kind: 'tail' }, { idx: i, kind: 'head' }]
      : (mode === 'exit'
        ? [{ idx: i, kind: 'tail' }, { idx: i + 1, kind: 'head' }]
        : [{ idx: i - 1, kind: 'tail' }, { idx: i, kind: 'full' }, { idx: i + 1, kind: 'head' }]);

    var durs = (opts && opts.mediaDurations) || {};
    var clips = [];
    for (var k = 0; k < specs.length; k++) {
      var sp = specs[k];
      var seg = list[sp.idx];
      var sid = segIdOf(seg, sp.idx);
      var chk = checkSegMedia(seg, sp.idx, opts);
      if (!chk.ok) return { ok: false, reason: chk.reason, clips: [] };
      var range = usableRangeOf(seg, durs[sid]);
      var sl = windowSlice(range, sp.kind, winSec);
      clips.push({
        index: sp.idx,
        segmentId: sid,
        label: chk.label,
        kind: sp.kind,
        file: chk.file,
        url: chk.url,
        seg: seg,
        in: range.in,
        out: range.out,
        start: sl.start,
        end: sl.end
      });
    }
    return { ok: true, mode: mode, windowSec: num(winSec, DEFAULT_WINDOW), clips: clips };
  }

  function sessionIdentity(ctx) {
    var list = Array.isArray(ctx && ctx.segs) ? ctx.segs : [];
    var i = Number(ctx && ctx.index);
    var prev = i > 0 ? list[i - 1] : null;
    var cur = (i >= 0 && i < list.length) ? list[i] : null;
    var next = (i >= 0 && i < list.length - 1) ? list[i + 1] : null;
    return {
      canvasId: String((ctx && ctx.canvasId) || ''),
      nodeId: String((ctx && ctx.nodeId) || ''),
      index: i,
      segIds: [
        prev ? segIdOf(prev, i - 1) : '',
        cur ? segIdOf(cur, i) : '',
        next ? segIdOf(next, i + 1) : ''
      ],
      versions: [
        prev ? String(prev.videoFile || prev.video_file || '') : '',
        cur ? String(cur.videoFile || cur.video_file || '') : '',
        next ? String(next.videoFile || next.video_file || '') : ''
      ]
    };
  }

  function sameIdentity(a, b) {
    if (!a || !b) return false;
    if (a.canvasId !== b.canvasId || a.nodeId !== b.nodeId) return false;
    for (var i = 0; i < 3; i++) {
      if (a.segIds[i] !== b.segIds[i] || a.versions[i] !== b.versions[i]) return false;
    }
    return true;
  }

  function planSummary(clips) {
    return (clips || []).map(function (c) {
      return c.label + ' [' + fmtSec(c.start) + '–' + fmtSec(c.end) + ']';
    }).join(' → ');
  }

  function createController(opts) {
    var cfg = opts || {};
    var videos = cfg.videos || [];
    var origin = cfg.origin || (typeof location !== 'undefined' && location && location.origin) || 'http://127.0.0.1';
    var state = {
      active: false,
      gen: 0,
      mode: '',
      windowSec: DEFAULT_WINDOW,
      identity: null,
      clips: [],
      clipIndex: 0,
      loopCount: 0,
      slot: 0,
      muted: true,
      error: '',
      statusText: '',
      summaryText: '',
      mainSnap: null,
      clipAdvanced: false,
      rafId: 0,
      rvfcId: 0,
      rvfcVideo: null,
      timers: [],
      cleanups: []
    };

    function emit() {
      if (typeof cfg.onState === 'function') cfg.onState(getState());
    }

    function getState() {
      var cur = state.clips[state.clipIndex] || null;
      return {
        active: state.active,
        gen: state.gen,
        mode: state.mode,
        windowSec: state.windowSec,
        clipIndex: state.clipIndex,
        clipCount: state.clips.length,
        currentClip: cur ? {
          segmentId: cur.segmentId,
          label: cur.label,
          start: cur.start,
          end: cur.end,
          kind: cur.kind
        } : null,
        loopCount: state.loopCount,
        muted: state.muted,
        error: state.error,
        statusText: state.statusText,
        summaryText: state.summaryText
      };
    }

    function clearLoopWatch() {
      if (state.rafId && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(state.rafId); } catch (e) { }
      }
      state.rafId = 0;
      if (state.rvfcId && state.rvfcVideo && typeof state.rvfcVideo.cancelVideoFrameCallback === 'function') {
        try { state.rvfcVideo.cancelVideoFrameCallback(state.rvfcId); } catch (e2) { }
      }
      state.rvfcId = 0;
      state.rvfcVideo = null;
    }

    function clearTimersAndListeners() {
      clearLoopWatch();
      while (state.timers.length) {
        clearTimeout(state.timers.pop());
      }
      while (state.cleanups.length) {
        var fn = state.cleanups.pop();
        try { fn(); } catch (e) { }
      }
    }

    function addTimer(fn, ms) {
      var id = setTimeout(fn, ms);
      state.timers.push(id);
      return id;
    }

    function listenOnce(el, ev, fn) {
      if (!el || !el.addEventListener) return;
      var wrap = function () {
        el.removeEventListener(ev, wrap);
        fn();
      };
      el.addEventListener(ev, wrap);
      state.cleanups.push(function () {
        try { el.removeEventListener(ev, wrap); } catch (e) { }
      });
    }

    function releaseVideos() {
      for (var i = 0; i < videos.length; i++) {
        var v = videos[i];
        if (!v) continue;
        try { v.pause(); } catch (e) { }
        try { v.removeAttribute('src'); } catch (e2) { }
        try { v.load(); } catch (e3) { }
        if (v.classList) v.classList.toggle('is-active', false);
      }
    }

    function failAndStop(msg) {
      var snap = state.mainSnap;
      state.gen += 1;
      clearTimersAndListeners();
      releaseVideos();
      state.active = false;
      state.mode = '';
      state.clips = [];
      state.clipIndex = 0;
      state.mainSnap = null;
      state.error = String(msg || '接缝预览失败');
      state.statusText = state.error;
      if (snap && typeof cfg.restoreMain === 'function') {
        try { cfg.restoreMain(snap); } catch (e) { }
      }
      emit();
    }

    function stop(optsStop) {
      var silent = optsStop && optsStop.keepError;
      var skipRestore = optsStop && optsStop.skipRestore;
      var wasActive = state.active || state.clips.length > 0;
      var snap = state.mainSnap;
      state.gen += 1;
      clearTimersAndListeners();
      releaseVideos();
      state.active = false;
      state.mode = '';
      state.clips = [];
      state.clipIndex = 0;
      state.loopCount = 0;
      state.mainSnap = null;
      state.identity = null;
      if (!silent) {
        state.error = '';
        state.statusText = '';
        state.summaryText = '';
      }
      if (!skipRestore && snap && typeof cfg.restoreMain === 'function') {
        try { cfg.restoreMain(snap); } catch (e) { }
      }
      if (wasActive || !silent) emit();
    }

    function refineClipWithDuration(clip, dur) {
      if (!(Number.isFinite(dur) && dur > 0)) return false;
      var r = usableRangeOf(clip.seg, dur);
      var sl = windowSlice(r, clip.kind, state.windowSec);
      clip.in = r.in;
      clip.out = r.out;
      clip.start = sl.start;
      clip.end = sl.end;
      return (clip.end - clip.start) >= MIN_USABLE_SEC;
    }

    function preloadSlot(slotIdx, clip, myGen) {
      var v = videos[slotIdx];
      if (!v || !clip) return;
      if (!isSameOriginMediaUrl(clip.url, origin)) return;
      try { v.pause(); } catch (e) { }
      v.muted = state.muted;
      if (v.src !== clip.url && v.getAttribute && v.getAttribute('src') !== clip.url) {
        v.src = clip.url;
        try { v.load(); } catch (e2) { }
      } else if (!v.getAttribute && v.src !== clip.url) {
        v.src = clip.url;
        try { v.load(); } catch (e3) { }
      }
      listenOnce(v, 'loadedmetadata', function () {
        if (myGen !== state.gen || !state.active) return;
        refineClipWithDuration(clip, v.duration);
        try { v.currentTime = clip.start; } catch (e4) { }
      });
    }

    function advanceOnce(myGen) {
      if (myGen !== state.gen || !state.active || state.clipAdvanced) return;
      state.clipAdvanced = true;
      clearLoopWatch();
      var curV = videos[state.slot];
      if (curV) { try { curV.pause(); } catch (e) { } }
      var nextIdx = state.clipIndex + 1;
      if (nextIdx >= state.clips.length) {
        nextIdx = 0;
        state.loopCount += 1;
      }
      state.clipIndex = nextIdx;
      state.slot = state.slot === 0 ? 1 : 0;
      playCurrentClip(myGen);
    }

    function checkBoundary(myGen) {
      if (myGen !== state.gen || !state.active || state.clipAdvanced) return;
      var clip = state.clips[state.clipIndex];
      var v = videos[state.slot];
      if (!clip || !v) return;
      var t = Number(v.currentTime) || 0;
      if (t >= clip.end - 0.015 || v.ended) {
        advanceOnce(myGen);
      }
    }

    function scheduleWatch(v, myGen) {
      clearLoopWatch();
      if (typeof v.requestVideoFrameCallback === 'function') {
        state.rvfcVideo = v;
        var onFrame = function () {
          if (myGen !== state.gen || !state.active || state.clipAdvanced) return;
          checkBoundary(myGen);
          if (myGen === state.gen && state.active && !state.clipAdvanced) {
            state.rvfcId = v.requestVideoFrameCallback(onFrame);
          }
        };
        state.rvfcId = v.requestVideoFrameCallback(onFrame);
      } else if (typeof requestAnimationFrame === 'function') {
        var onRaf = function () {
          if (myGen !== state.gen || !state.active || state.clipAdvanced) return;
          checkBoundary(myGen);
          if (myGen === state.gen && state.active && !state.clipAdvanced) {
            state.rafId = requestAnimationFrame(onRaf);
          }
        };
        state.rafId = requestAnimationFrame(onRaf);
      }
    }

    function playCurrentClip(myGen) {
      if (myGen !== state.gen || !state.active) return;
      clearTimersAndListeners();
      state.clipAdvanced = false;
      var clip = state.clips[state.clipIndex];
      var v = videos[state.slot];
      var otherSlot = state.slot === 0 ? 1 : 0;
      var otherV = videos[otherSlot];
      if (!clip || !v) { failAndStop('接缝播放器未就绪'); return; }
      if (!isSameOriginMediaUrl(clip.url, origin)) {
        failAndStop(clip.label + ' 为外部链接，已拦截');
        return;
      }

      v.muted = state.muted;
      if (v.classList) v.classList.toggle('is-active', true);
      if (otherV && otherV.classList) otherV.classList.toggle('is-active', false);

      state.summaryText = planSummary(state.clips);
      state.statusText = '正在预览 ' + clip.label + ' [' + fmtSec(clip.start) + '–' + fmtSec(clip.end) + ']' +
        (state.loopCount > 0 ? (' · 第 ' + (state.loopCount + 1) + ' 轮') : '');
      emit();

      var timedOut = false;
      var loadTimer = addTimer(function () {
        if (myGen !== state.gen || !state.active) return;
        timedOut = true;
        failAndStop(clip.label + ' 解码超时，已停止预览');
      }, LOAD_TIMEOUT_MS);

      listenOnce(v, 'error', function () {
        if (myGen !== state.gen || !state.active) return;
        failAndStop(clip.label + ' 媒体解码失败，已停止预览');
      });

      function onSeeked() {
        if (myGen !== state.gen || !state.active || timedOut) return;
        clearTimeout(loadTimer);
        state.summaryText = planSummary(state.clips);
        state.statusText = '播放中 ' + clip.label + ' [' + fmtSec(clip.start) + '–' + fmtSec(clip.end) + ']' +
          (state.loopCount > 0 ? (' · 第 ' + (state.loopCount + 1) + ' 轮') : '');
        emit();

        listenOnce(v, 'ended', function () {
          if (myGen !== state.gen || !state.active) return;
          advanceOnce(myGen);
        });

        try {
          var p = v.play();
          if (p && typeof p.then === 'function') {
            p.then(function () {
              if (myGen !== state.gen || !state.active) return;
              scheduleWatch(v, myGen);
            }).catch(function () {
              if (myGen !== state.gen || !state.active) return;
              failAndStop('浏览器拒绝播放（请点击页面后再试），已停止预览');
            });
          } else {
            scheduleWatch(v, myGen);
          }
        } catch (e) {
          failAndStop('浏览器拒绝播放，已停止预览');
          return;
        }

        // 交替预载下一段到另一枚 video
        var nextIdx = (state.clipIndex + 1) % state.clips.length;
        if (otherV && state.clips.length > 1) {
          preloadSlot(otherSlot, state.clips[nextIdx], myGen);
        }
      }

      function onMetadata() {
        if (myGen !== state.gen || !state.active || timedOut) return;
        if (!refineClipWithDuration(clip, v.duration)) {
          failAndStop(clip.label + ' 有效时长不足，无法预览');
          return;
        }
        var seekDone = false;
        var finishSeek = function () {
          if (seekDone) return;
          seekDone = true;
          onSeeked();
        };
        listenOnce(v, 'seeked', finishSeek);
        try {
          v.currentTime = clip.start;
        } catch (e) {
          failAndStop(clip.label + ' 定位失败，已停止预览');
          return;
        }
        // 真实浏览器中如果 currentTime 恰好已在目标位置，可能不再触发 seeked
        if (typeof v.seeking === 'boolean' && !v.seeking && Math.abs((Number(v.currentTime) || 0) - clip.start) < 0.01) {
          addTimer(finishSeek, 0);
        }
      }

      var curAttr = (v.getAttribute && v.getAttribute('src')) || v.src || '';
      if (curAttr !== clip.url) {
        listenOnce(v, 'loadedmetadata', onMetadata);
        v.src = clip.url;
        try { v.load(); } catch (e) { }
      } else if (Number(v.readyState) >= 1 && Number.isFinite(v.duration) && v.duration > 0) {
        onMetadata();
      } else {
        listenOnce(v, 'loadedmetadata', onMetadata);
      }
    }

    function start(ctx, mode, winSec) {
      var w = VALID_WINDOWS.indexOf(Number(winSec)) >= 0 ? Number(winSec) : DEFAULT_WINDOW;
      var plan = buildPlan(ctx && ctx.segs, ctx && ctx.index, mode, w, {
        urlOf: ctx && ctx.urlOf,
        origin: origin
      });
      if (!plan.ok) {
        failAndStop(plan.reason);
        return false;
      }
      // 保留首次进入预览时的主播放头快照（切换模式时不覆盖原播放头）
      var prevSnap = state.mainSnap;
      stop({ skipRestore: true });
      state.mainSnap = prevSnap || (typeof cfg.pauseMain === 'function' ? cfg.pauseMain() : null);
      if (prevSnap && typeof cfg.pauseMain === 'function') {
        try { cfg.pauseMain(); } catch (e) { }
      }

      state.gen += 1;
      var myGen = state.gen;
      state.active = true;
      state.mode = mode;
      state.windowSec = w;
      state.identity = sessionIdentity(ctx);
      state.clips = plan.clips;
      state.clipIndex = 0;
      state.loopCount = 0;
      state.slot = 0;
      state.muted = true;
      state.error = '';
      for (var vi = 0; vi < videos.length; vi++) {
        if (videos[vi]) videos[vi].muted = true;
      }
      playCurrentClip(myGen);
      return true;
    }

    function reconcile(ctx) {
      if (!state.active) return false;
      var nextId = sessionIdentity(ctx);
      if (!sameIdentity(state.identity, nextId)) {
        stop();
        return false;
      }
      return true;
    }

    return {
      start: start,
      stop: stop,
      reconcile: reconcile,
      isActive: function () { return state.active; },
      getState: getState,
      _tickForTest: function () { checkBoundary(state.gen); }
    };
  }

  /* ---- 浏览器单例宿主：挂载两个复用 video 与状态栏，并在 stage 重绘时无缝迁移 ---- */
  var _domStage = null;
  var _domVideos = null;
  var _domBadge = null;
  var _domStatus = null;
  var _ctrl = null;
  var _winSec = DEFAULT_WINDOW;
  var _hostCallbacks = { pauseMain: null, restoreMain: null, onUiSync: null };

  function ensureDomStage() {
    if (_domStage || typeof document === 'undefined') return _domStage;
    var wrap = document.createElement('div');
    wrap.className = 'lfd-seam-stage';
    wrap.setAttribute('data-lfd-seam-stage', '1');
    wrap.hidden = true;

    var v0 = document.createElement('video');
    var v1 = document.createElement('video');
    [v0, v1].forEach(function (v, idx) {
      v.className = 'lfd-seam-vid';
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      v.setAttribute('data-seam-slot', String(idx));
      wrap.appendChild(v);
    });

    var badge = document.createElement('span');
    badge.className = 'lfd-seam-badge';
    badge.textContent = '';
    wrap.appendChild(badge);

    var status = document.createElement('div');
    status.className = 'lfd-seam-status';
    wrap.appendChild(status);

    _domStage = wrap;
    _domVideos = [v0, v1];
    _domBadge = badge;
    _domStatus = status;
    return _domStage;
  }

  function ensureController() {
    if (_ctrl) return _ctrl;
    ensureDomStage();
    _ctrl = createController({
      videos: _domVideos || [],
      pauseMain: function () {
        return typeof _hostCallbacks.pauseMain === 'function' ? _hostCallbacks.pauseMain() : null;
      },
      restoreMain: function (snap) {
        if (typeof _hostCallbacks.restoreMain === 'function') _hostCallbacks.restoreMain(snap);
      },
      onState: function (st) {
        syncDomState(st);
        if (typeof _hostCallbacks.onUiSync === 'function') _hostCallbacks.onUiSync(st);
      }
    });
    return _ctrl;
  }

  function syncDomState(st) {
    if (!_domStage) return;
    var show = !!(st.active || st.error);
    _domStage.hidden = !show;
    _domStage.classList.toggle('is-error', !!st.error);
    if (_domBadge) {
      var modeName = st.mode === 'entry' ? '入点' : (st.mode === 'exit' ? '出点' : (st.mode === 'triple' ? '三镜' : ''));
      var clipLabel = st.currentClip ? st.currentClip.label : '';
      _domBadge.textContent = st.active ? (modeName + ' · ' + clipLabel + ' · 静音') : (st.error ? '预览停止' : '');
    }
    if (_domStatus) {
      _domStatus.textContent = st.error
        ? st.error
        : (st.summaryText ? (st.summaryText + (st.statusText ? ' ｜ ' + st.statusText : '')) : st.statusText);
    }
    // 同步宿主容器内的按钮激活态与停止按钮状态（不重建整个 stage DOM）
    var box = _domStage.closest ? _domStage.closest('.lfd-seam-loop') : null;
    if (box) {
      box.querySelectorAll('[data-lfd="seam-play"]').forEach(function (btn) {
        var m = btn.getAttribute('data-mode');
        btn.classList.toggle('on', !!(st.active && st.mode === m));
      });
      var stopBtn = box.querySelector('[data-lfd="seam-stop"]');
      if (stopBtn) stopBtn.disabled = !st.active;
      var msg = box.querySelector('[data-lfd-seam-msg]');
      if (msg) {
        msg.textContent = st.error || (st.active ? (st.summaryText + (st.statusText ? ' ｜ ' + st.statusText : '')) : (msg.getAttribute('data-default') || ''));
        msg.classList.toggle('is-err', !!st.error);
      }
    }
  }

  function attachToHost(hostEl) {
    if (!hostEl || typeof document === 'undefined') return;
    ensureDomStage();
    if (_domStage && _domStage.parentNode !== hostEl) {
      hostEl.appendChild(_domStage);
    }
    if (_ctrl) syncDomState(_ctrl.getState());
  }

  function setWindowSec(w) {
    var x = Number(w);
    if (VALID_WINDOWS.indexOf(x) >= 0) _winSec = x;
    return _winSec;
  }

  function getWindowSec() { return _winSec; }

  function configure(cbs) {
    if (!cbs) return;
    if (cbs.pauseMain) _hostCallbacks.pauseMain = cbs.pauseMain;
    if (cbs.restoreMain) _hostCallbacks.restoreMain = cbs.restoreMain;
    if (cbs.onUiSync) _hostCallbacks.onUiSync = cbs.onUiSync;
  }

  function startSession(ctx, mode, winSec) {
    var c = ensureController();
    var w = winSec != null ? setWindowSec(winSec) : _winSec;
    return c.start(ctx, mode, w);
  }

  function stopSession() {
    if (_ctrl) _ctrl.stop();
  }

  function reconcileSession(ctx) {
    if (!_ctrl || !_ctrl.isActive()) return false;
    return _ctrl.reconcile(ctx);
  }

  function isSessionActive() {
    return !!(_ctrl && _ctrl.isActive());
  }

  function getSessionState() {
    return _ctrl ? _ctrl.getState() : { active: false, mode: '', windowSec: _winSec, error: '', statusText: '', summaryText: '' };
  }

  var api = {
    VALID_WINDOWS: VALID_WINDOWS,
    DEFAULT_WINDOW: DEFAULT_WINDOW,
    isSameOriginMediaUrl: isSameOriginMediaUrl,
    usableRangeOf: usableRangeOf,
    buildPlan: buildPlan,
    availabilityOf: availabilityOf,
    sessionIdentity: sessionIdentity,
    planSummary: planSummary,
    createController: createController,
    configure: configure,
    attachToHost: attachToHost,
    setWindowSec: setWindowSec,
    getWindowSec: getWindowSec,
    startSession: startSession,
    stopSession: stopSession,
    reconcileSession: reconcileSession,
    isSessionActive: isSessionActive,
    getSessionState: getSessionState
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.__lfdSeamPlayer = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
