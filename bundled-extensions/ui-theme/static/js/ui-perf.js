/* ui-perf.js — UI 二期性能层（纯原生、无依赖、defer 安全、失败静默不抛 pageerror）
 *
 * 真实节点类名依据（2026-12-23 grep 核实）：
 *   static/h3.html:150-151  <div class="h3-world" id="world"><div id="nodeLayer">
 *   static/js/h3-canvas.js:1820  el.className = 'h3-node'（id='n_'+id，dataset.id）
 *   static/css/h3-canvas.css:232 .h3-node{position:absolute;left:0;top:0;...}
 * 注意：ui-modern.js 里用的 '.node' / '[class*="canvas-node"]' 在本仓不存在，
 * 本文件只认 .h3-node，不做猜测式兜底选择器，避免误伤列表类页面。
 *
 * 视口外先缓存节点未缩放的实际宽高，再用content-visibility跳过子树样式与布局。
 * 未量到有效尺寸时保留visibility兜底，不能让节点塌成0尺寸而影响连线与观察器。
 *
 * 用法（在 h3.html 末尾追加一行，本文件不自带挂载）：
 *   <script src="/static/js/ui-perf.js" defer></script>
 *   UIPerf.stats()                 // {nodes, offscreen, fps, degraded, ...}
 *   var h = UIPerf.poll('jobs', fn, 5000);  // 同 key 去重，隐藏暂停
 *   h.stop();  UIPerf.pollStop('jobs');  UIPerf.refresh();  UIPerf.destroy();
 *
 * 低帧降级用data-ui-perf协调主题动画；背景粒子与宠物在ui-modern里读取此标记。
 */
(function () {
  'use strict';
  try {
    if (window.UIPerf) return;

    var NODE_SEL = '.h3-node';
    var NODE_THRESHOLD = 200;      /* 节点数 > 200 才启用视口外降级 */
    var ROOT_MARGIN = '200px';     /* 预取边距：平移时提前恢复，避免露白 */
    var LOW_FPS = 30;              /* 持续低于此值降级 */
    var RECOVER_FPS = 50;          /* 持续高于此值才恢复（迟滞防抖动） */
    var LOW_WINDOWS = 3;           /* 连续 3 个 1s 窗口低帧才降级 */
    var RECOVER_WINDOWS = 5;       /* 连续 5 个 1s 窗口达标才恢复 */
    var WARMUP_MS = 2000;          /* 首屏加载期不判低帧 */
    var REDEGRADE_COOLDOWN_MS = 10000; /* 恢复后冷却，防降级/恢复振荡 */
    var BATCH_CHUNK = 200;         /* MutationObserver 批次单次处理上限 */

    var doc = document;
    var root = doc.documentElement;
    var reducedMotion = false;
    try {
      reducedMotion = !!(window.matchMedia &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) { /* 静默 */ }

    function safe(fn) { try { return fn(); } catch (e) { return undefined; } }
    function now() {
      return (window.performance && performance.now) ? performance.now() : Date.now();
    }
    var idle = window.requestIdleCallback
      ? function (fn) { return requestIdleCallback(fn, { timeout: 500 }); }
      : function (fn) { return setTimeout(fn, 50); };

    /* ---------- 注入样式（只注入一次） ---------- */
    function injectStyle() {
      if (doc.getElementById('ui-perf-style')) return;
      var st = doc.createElement('style');
      st.id = 'ui-perf-style';
      st.textContent =
        '.ui-offscreen{visibility:hidden!important;pointer-events:none!important;contain:layout style}' +
        '.ui-offscreen[data-ui-sized="1"]{content-visibility:hidden!important}' +
        '.ui-offscreen *{animation:none!important;transition:none!important}' +
        'html[data-ui-perf="low"] #uiBgFx{display:none!important}' +
        'html[data-ui-perf="low"] .h3-node *{animation:none!important}';
      (doc.head || root).appendChild(st);
    }

    /* ---------- 1. 图片懒加载 ---------- */
    var lazyCount = 0;
    function fixImg(img) {
      if (!img || img.nodeType !== 1 || img.tagName !== 'IMG') return;
      /* 显式要求 eager / 高优先级 / 自行标记不懒的图不碰 */
      if (img.hasAttribute('data-no-lazy') || img.hasAttribute('data-eager')) return;
      var fp = img.getAttribute('fetchpriority');
      if (fp && fp.toLowerCase() === 'high') return;
      if (!img.hasAttribute('loading')) { img.setAttribute('loading', 'lazy'); lazyCount++; }
      if (!img.hasAttribute('decoding')) img.setAttribute('decoding', 'async');
    }
    function fixImgsIn(scope) {
      if (!scope || !scope.querySelectorAll) return;
      if (scope.tagName === 'IMG') fixImg(scope);
      var list = scope.querySelectorAll('img:not([loading])');
      for (var i = 0; i < list.length; i++) fixImg(list[i]);
    }

    /* ---------- 2. 节点视口外降级 ---------- */
    var io = null;
    var offscreenEnabled = false;
    var observed = (typeof WeakSet !== 'undefined') ? new WeakSet() : null;
    var nodeCount = 0;
    var offscreenCount = 0;

    function nodeScope() {
      return doc.getElementById('nodeLayer') || doc;
    }
    function countNodes() {
      var scope = nodeScope();
      nodeCount = scope.querySelectorAll ? scope.querySelectorAll(NODE_SEL).length : 0;
      return nodeCount;
    }
    function clearOffscreen() {
      var list = doc.querySelectorAll(NODE_SEL + '.ui-offscreen');
      for (var i = 0; i < list.length; i++) list[i].classList.remove('ui-offscreen');
      offscreenCount = 0;
    }
    function onIntersect(entries) {
      // 先读后写：不能对数百个节点交替offsetWidth/classList造成逐节点强制布局。
      var sizes = entries.map(function (entry) {
        var el = entry.target;
        if (!el || entry.isIntersecting || el.classList.contains('ui-offscreen') ||
            el.classList.contains('sel') || el.classList.contains('running')) return null;
        return { w: el.offsetWidth, h: el.offsetHeight };
      });
      for (var i = 0; i < entries.length; i++) {
        var el = entries[i].target;
        if (!el || !el.classList) continue;
        if (entries[i].isIntersecting) {
          if (el.classList.contains('ui-offscreen')) {
            el.classList.remove('ui-offscreen');
            if (offscreenCount > 0) offscreenCount--;
          }
        } else {
          /* 选中/生成中的节点不藏：用户正在操作或等结果 */
          if (el.classList.contains('sel') || el.classList.contains('running')) continue;
          /* video 纳入降级：视口外暂停解码（主干 canvas-perf-virtual 还会把
             video 换成 poster 摘出 DOM；这里兜底没装主干补丁的页面）。
             不自动恢复播放——回来时用户点播放，避免多视频齐播。 */
          var vids = el.querySelectorAll ? el.querySelectorAll('video') : [];
          for (var k = 0; k < vids.length; k++) {
            if (!vids[k].paused) { try { vids[k].pause(); } catch (e) { /* 静默 */ } }
          }
          if (!el.classList.contains('ui-offscreen')) {
            var size = sizes[i];
            if (size && size.w > 0 && size.h > 0) {
              el.style.containIntrinsicSize = size.w + 'px ' + size.h + 'px';
              el.setAttribute('data-ui-sized', '1');
            }
            el.classList.add('ui-offscreen');
            offscreenCount++;
          }
        }
      }
    }
    function ensureIO() {
      if (io || typeof IntersectionObserver === 'undefined') return io;
      // board 会裁切超出的内容，以它为根，预取边距才不会被父级 overflow 截掉。
      io = new IntersectionObserver(onIntersect, {
        root: doc.getElementById('board'), rootMargin: ROOT_MARGIN, threshold: 0
      });
      return io;
    }
    function observeNode(el) {
      if (!el || el.nodeType !== 1) return;
      var obs = ensureIO();
      if (!obs) return;
      if (observed) {
        if (observed.has(el)) return;
        observed.add(el);
      }
      obs.observe(el);
    }
    /* 节点数跨阈值时启停；少时完全不干预（含清掉已有 .ui-offscreen） */
    function syncOffscreenMode() {
      var n = countNodes();
      var want = n > NODE_THRESHOLD && typeof IntersectionObserver !== 'undefined';
      if (want === offscreenEnabled) {
        if (want) observeAllNodes();
        return;
      }
      offscreenEnabled = want;
      if (want) {
        observeAllNodes();
      } else {
        if (io) { io.disconnect(); io = null; }
        if (observed && typeof WeakSet !== 'undefined') observed = new WeakSet();
        clearOffscreen();
      }
    }
    function observeAllNodes() {
      var scope = nodeScope();
      if (!scope.querySelectorAll) return;
      var list = scope.querySelectorAll(NODE_SEL);
      for (var i = 0; i < list.length; i++) observeNode(list[i]);
    }

    /* ---------- MutationObserver：动态新增（节流 + 分片） ---------- */
    var pendingRoots = [];
    var flushScheduled = false;
    var nodeListChanged = false;
    var mo = null;

    function flushPending() {
      flushScheduled = false;
      var roots = pendingRoots;
      pendingRoots = [];
      var budget = BATCH_CHUNK;
      for (var i = 0; i < roots.length; i++) {
        var el = roots[i];
        if (!el || el.nodeType !== 1) continue;
        fixImgsIn(el);
        if (offscreenEnabled) {
          if (el.classList && el.classList.contains('h3-node')) observeNode(el);
          if (el.querySelectorAll) {
            var nodes = el.querySelectorAll(NODE_SEL);
            for (var j = 0; j < nodes.length; j++) observeNode(nodes[j]);
          }
        }
        if (--budget <= 0 && i < roots.length - 1) {
          /* 剩余批次让出主线程，下一空闲片继续 */
          pendingRoots = roots.slice(i + 1).concat(pendingRoots);
          scheduleFlush();
          break;
        }
      }
      /* 节点增删可能跨过 200 阈值；countNodes 是一次 querySelectorAll，
         只在批次尾做，不进每条 mutation */
      if (nodeListChanged) {
        nodeListChanged = false;
        safe(syncOffscreenMode);
      }
    }
    function scheduleFlush() {
      if (flushScheduled) return;
      flushScheduled = true;
      idle(function () { safe(flushPending); });
    }
    function startMO() {
      if (mo || typeof MutationObserver === 'undefined' || !doc.documentElement) return;
      mo = new MutationObserver(function (records) {
        var scope = nodeScope();
        for (var i = 0; i < records.length; i++) {
          // 缩放百分比、角标文字、封面替换都不会改变 nodeLayer 的直接成员。
          if (records[i].target === scope) nodeListChanged = true;
          var added = records[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            if (added[j].nodeType === 1) pendingRoots.push(added[j]);
          }
        }
        if (pendingRoots.length || nodeListChanged) scheduleFlush();
      });
      mo.observe(doc.documentElement, { childList: true, subtree: true });
    }

    /* ---------- 3. 帧率监控自动降级 ---------- */
    var fps = 0;
    var degraded = false;
    var savedBg = null;      /* 降级前暂存的 data-ui-bg（null=原本无此属性） */
    var bgStashed = false;
    var rafId = 0;
    var fpsRunning = false;
    var bootAt = now();
    var winStart = 0;
    var winFrames = 0;
    var lastFrameAt = 0;
    var lowStreak = 0;
    var recoverStreak = 0;
    var lastRestoreAt = 0;

    function applyDegrade() {
      if (degraded) return;
      degraded = true;
      root.setAttribute('data-ui-perf', 'low');
      if (!bgStashed) {
        savedBg = root.getAttribute('data-ui-bg'); /* 可能为 null */
        bgStashed = true;
      }
      root.setAttribute('data-ui-bg', 'off');
    }
    function applyRestore() {
      if (!degraded) return;
      degraded = false;
      root.removeAttribute('data-ui-perf');
      /* 只在当前值仍是我们设的 'off' 时还原；期间用户/ui-modern 改过
         data-ui-bg 就尊重新值，不覆盖 */
      if (bgStashed && root.getAttribute('data-ui-bg') === 'off') {
        if (savedBg === null) root.removeAttribute('data-ui-bg');
        else root.setAttribute('data-ui-bg', savedBg);
      }
      bgStashed = false;
      savedBg = null;
      lastRestoreAt = now();
      lowStreak = 0;
      recoverStreak = 0;
    }
    function judgeWindow(windowFps, t) {
      fps = Math.round(windowFps);
      if (t - bootAt < WARMUP_MS) return;
      if (reducedMotion) return; /* 已按 reduced-motion 降级，不自动恢复 */
      if (!degraded) {
        if (windowFps < LOW_FPS) {
          lowStreak++;
          if (lowStreak >= LOW_WINDOWS &&
              (!lastRestoreAt || t - lastRestoreAt >= REDEGRADE_COOLDOWN_MS)) {
            applyDegrade();
            lowStreak = 0;
            recoverStreak = 0;
          }
        } else {
          lowStreak = 0;
        }
      } else {
        if (windowFps >= RECOVER_FPS) {
          recoverStreak++;
          if (recoverStreak >= RECOVER_WINDOWS) applyRestore();
        } else {
          recoverStreak = 0;
        }
      }
    }
    function fpsTick(t) {
      if (!fpsRunning) return;
      rafId = requestAnimationFrame(fpsTick);
      /* 长间隔（切后台回来/单次长任务）重置窗口，避免误判持续低帧；
         rAF 在隐藏时本就停跑，这里兜底可见性切换的边界帧 */
      if (lastFrameAt && t - lastFrameAt > 250) {
        winStart = t;
        winFrames = 0;
        lastFrameAt = t;
        return;
      }
      lastFrameAt = t;
      if (!winStart) { winStart = t; winFrames = 0; return; }
      winFrames++;
      var elapsed = t - winStart;
      if (elapsed >= 1000) {
        judgeWindow(winFrames * 1000 / elapsed, t);
        winStart = t;
        winFrames = 0;
      }
    }
    function startFps() {
      if (fpsRunning || typeof requestAnimationFrame === 'undefined') return;
      fpsRunning = true;
      winStart = 0;
      lastFrameAt = 0;
      rafId = requestAnimationFrame(fpsTick);
    }
    function stopFps() {
      fpsRunning = false;
      if (rafId && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(rafId);
      rafId = 0;
    }

    /* prefers-reduced-motion：直接降级（关背景动态），且不被帧率恢复逻辑还原；
       系统设置中途变化时跟随 */
    function applyReducedMotion() {
      if (reducedMotion) applyDegrade();
      else if (degraded) applyRestore();
    }
    safe(function () {
      if (!window.matchMedia) return;
      var mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      var onChange = function (e) {
        reducedMotion = !!e.matches;
        safe(applyReducedMotion);
      };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    });

    /* ---------- 4. 轮询合并助手 ---------- */
    var polls = {}; /* key -> {key, fn, interval, timer, running, stopped} */

    function schedulePoll(p, delay) {
      if (p.stopped || doc.hidden) return;
      clearTimeout(p.timer);
      p.timer = setTimeout(function () { runPoll(p); }, delay);
    }
    function runPoll(p) {
      if (p.stopped || doc.hidden) return;
      if (p.running) { schedulePoll(p, p.interval); return; } /* 上一轮未完不重叠 */
      p.running = true;
      var done = function () {
        p.running = false;
        schedulePoll(p, p.interval);
      };
      try {
        var r = p.fn();
        if (r && typeof r.then === 'function') r.then(done, done);
        else done();
      } catch (e) {
        done(); /* 轮询函数抛错不冒泡成 pageerror，下一轮照常 */
      }
    }
    function poll(key, fn, interval) {
      if (!key || typeof fn !== 'function') {
        return { key: key, stop: function () {} };
      }
      var ms = Math.max(200, Number(interval) || 5000);
      var existing = polls[key];
      if (existing && !existing.stopped) {
        /* 同 key 去重：不新建定时器，更新回调/间隔（后注册者生效） */
        existing.fn = fn;
        existing.interval = ms;
        return existing.handle;
      }
      var p = {
        key: key, fn: fn, interval: ms,
        timer: 0, running: false, stopped: false, handle: null
      };
      p.handle = {
        key: key,
        stop: function () { pollStop(key); }
      };
      polls[key] = p;
      schedulePoll(p, 0); /* 注册后立即跑一轮，之后按 interval */
      return p.handle;
    }
    function pollStop(key) {
      var p = polls[key];
      if (!p) return;
      p.stopped = true;
      clearTimeout(p.timer);
      delete polls[key];
    }
    function onVisibility() {
      var keys = Object.keys(polls);
      var i, p;
      if (doc.hidden) {
        for (i = 0; i < keys.length; i++) clearTimeout(polls[keys[i]].timer);
        /* rAF 隐藏时自动停；重置窗口防回来误判 */
        winStart = 0;
        winFrames = 0;
        lastFrameAt = 0;
      } else {
        for (i = 0; i < keys.length; i++) {
          p = polls[keys[i]];
          if (p && !p.stopped) schedulePoll(p, 0); /* 可见恢复并立即补一轮 */
        }
      }
    }
    safe(function () {
      doc.addEventListener('visibilitychange', function () { safe(onVisibility); });
    });

    /* ---------- 5. stats / 对外 API ---------- */
    function stats() {
      var n = safe(countNodes);
      var off = safe(function () {
        return doc.querySelectorAll(NODE_SEL + '.ui-offscreen').length;
      });
      return {
        nodes: typeof n === 'number' ? n : nodeCount,
        offscreen: typeof off === 'number' ? off : offscreenCount,
        offscreenEnabled: offscreenEnabled,
        fps: fps,
        degraded: degraded,
        perf: degraded ? 'low' : 'normal',
        bg: root.getAttribute('data-ui-bg'),
        reducedMotion: reducedMotion,
        lazyImgs: lazyCount,
        polls: Object.keys(polls)
      };
    }
    function refresh() {
      safe(function () { fixImgsIn(doc); });
      safe(syncOffscreenMode);
      return stats();
    }
    function destroy() {
      safe(stopFps);
      if (mo) { mo.disconnect(); mo = null; }
      if (io) { io.disconnect(); io = null; }
      safe(clearOffscreen);
      offscreenEnabled = false;
      Object.keys(polls).forEach(pollStop);
      if (degraded) safe(applyRestore);
      var st = doc.getElementById('ui-perf-style');
      if (st) st.remove();
    }

    window.UIPerf = {
      poll: poll,
      pollStop: pollStop,
      stats: stats,
      refresh: refresh,
      destroy: destroy,
      version: '2026.12.23.1'
    };

    /* ---------- 启动（defer 安全：body 未就绪则等 DOMContentLoaded） ---------- */
    function boot() {
      safe(injectStyle);
      safe(function () { fixImgsIn(doc); });
      safe(syncOffscreenMode);
      safe(startMO);
      if (reducedMotion) safe(applyDegrade);
      safe(startFps);
    }
    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', function () { safe(boot); }, { once: true });
    } else {
      boot();
    }
  } catch (e) {
    /* 性能层绝不拖垮页面：任何意外都静默退出，并留一个空壳 API 防调用方报错 */
    try {
      if (!window.UIPerf) {
        window.UIPerf = {
          poll: function (key) { return { key: key, stop: function () {} }; },
          pollStop: function () {},
          stats: function () {
            return { nodes: 0, offscreen: 0, offscreenEnabled: false, fps: 0,
              degraded: false, perf: 'normal', bg: null, reducedMotion: false,
              lazyImgs: 0, polls: [] };
          },
          refresh: function () { return this.stats(); },
          destroy: function () {},
          version: '2026.12.23.1-fallback'
        };
      }
    } catch (e2) { /* 静默 */ }
  }
})();
