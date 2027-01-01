/* canvas-perf-virtual.js —— 大画布视频虚拟化 + 左侧列表虚拟渲染（补丁层）
 *
 * 背景（2026-12-23《长安异闻录》第三卷实测，473 节点 / 235 视频 / 1526 连线）：
 *   235 个 <video> 全量进 DOM，连续缩放 3.4 FPS（headless 软件渲染下限）。
 *   canvas-far-media 只把 poster 降到 96 档，video 元素本身还在——每个 video
 *   都是一块独立合成层 + 解码器占位，远景下卡片只有 60px，根本不需要真 video。
 *
 * 做法（节点 >200 或视频 ≥24 启用媒体虚拟化）：
 *   1. 远景（缩放 <0.26，与 far-media 同阈值）：全部视频卡换成 poster <img>
 *      （进入预取区后再排队请求 96 档小图），video 元素摘除。
 *   2. 近景：IntersectionObserver（以画布边缘为准）——滚入预取区才把 video
 *      建回来，滚出再换回 poster。选中/生成中/播放中的节点不摘。
 *   3. 点播放/展开时若还是 poster，capture 阶段先同步恢复 video，
 *      基线 playInline 随后就能找到它（不改基线）。
 *   4. 左侧节点列表 >200 项时开 content-visibility:auto 虚拟渲染，
 *      浏览器只排版/绘制视口附近的行，滚动条高度靠 intrinsic-size 撑住。
 *   5. 大画布音频 preload 一律 none（far-media 只在远景做，近景视口外也省）。
 *
 * 不读不写 state、不调 render；换过的信息记在 data-pv-* 上，随时可还原。
 * 基线重绘（innerHTML 换新）会把 video 带回来，MutationObserver 扫到再摘。
 */
(function () {
  'use strict';
  if (window.__perfVirtual) return;

  var NODE_THRESHOLD = 200;
  var VIDEO_THRESHOLD = 24;
  var WIRE_CANVAS_THRESHOLD = 300;
  var THIN_S = 0.26;
  (function () {
    var t = window.__h3ThumbTier;
    if (t && t.s > 0) THIN_S = t.s;
  })();

  var enabled = false;
  var thin = false;
  var io = null;
  var nearby = new Set();
  var posterPending = new WeakSet();
  var scanQueued = false;
  var stats = { virtualized: 0, restored: 0, scans: 0 };
  /* 大画布冷启动缩略图限流队列：远景 235 个视频同时变成 img.h3-vposter 若一齐设 src，
     Chromium 会并发打出 200+ 条 /api/media-preview 触发 ERR_INSUFFICIENT_RESOURCES。
     限流在 6 并发以内，离视口/DOM 已摘除的自动跳过。 */
  var POSTER_CONCURRENCY = 6;
  var posterQueue = [];
  var posterInFlight = 0;

  function drainPosterQueue() {
    while (posterInFlight < POSTER_CONCURRENCY && posterQueue.length) {
      var img = posterQueue.shift();
      posterPending.delete(img);
      if (!img || !img.isConnected || img.getAttribute('src')) continue;
      if (io && !nearby.has(img.closest('.h3-node'))) continue;
      var url = img.getAttribute('data-pv-poster') || '';
      if (!url) continue;
      posterInFlight++;
      (function (el, u) {
        var settled = false;
        var guard = setTimeout(finish, 12000);
        function finish() {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          el.removeEventListener('load', finish);
          el.removeEventListener('error', finish);
          posterInFlight = Math.max(0, posterInFlight - 1);
          drainPosterQueue();
        }
        el.addEventListener('load', finish, { once: true });
        el.addEventListener('error', finish, { once: true });
        // IO 已筛过可见范围。浏览器自带的 lazy 会让离屏图片占住全部队列名额。
        el.loading = 'eager';
        el.src = u;
      })(img, url);
    }
  }

  function enqueuePoster(img) {
    if (!img || img.getAttribute('src') || posterPending.has(img)) return;
    if (io && !nearby.has(img.closest('.h3-node'))) return;
    posterPending.add(img);
    posterQueue.push(img);
    drainPosterQueue();
  }

  window.__perfVirtual = {
    VERSION: '2026.12.23.1',
    stats: function () {
      return {
        enabled: enabled, thin: thin,
        virtualized: stats.virtualized, restored: stats.restored, scans: stats.scans,
        wireCount: wireCount || 0, wireCanvas: !!wireActive, viewportWires: viewportWires,
        posterInFlight: posterInFlight, posterQueued: posterQueue.length,
        nearbyNodes: nearby.size,
        videosInDom: document.querySelectorAll('#nodeLayer video').length,
        postersInDom: document.querySelectorAll('#nodeLayer img.h3-vposter').length
      };
    },
    forEachNearby: function (fn) {
      if (!enabled || !io) return false;
      nearby.forEach(function (el) { if (el.isConnected) fn(el); });
      return true;
    },
    refresh: function () { scheduleScan(); }
  };

  function layer() { return document.getElementById('nodeLayer'); }
  function scaleNow() {
    var w = document.getElementById('world');
    if (!w) return 1;
    var m = /scale\(([^)]+)\)/.exec(w.style.transform || '');
    return m ? (parseFloat(m[1]) || 1) : 1;
  }
  function keepReal(nodeEl) {
    return nodeEl.classList.contains('sel') ||
      nodeEl.classList.contains('running') ||
      nodeEl.classList.contains('playing');
  }

  /* video -> poster img。poster 地址优先当前 poster（far-media 已降档），
     没有 poster 时用 media-preview 96 档兜底（后端抽首帧，修好 415 后可用）。 */
  function virtualizeVideo(v) {
    var src = v.getAttribute('src') || '';
    if (!src) return;
    var img = document.createElement('img');
    img.className = 'h3-vposter';
    img.alt = '';
    img.decoding = 'async';
    var poster = v.getAttribute('poster') || '';
    if (!poster) {
      poster = '/api/media-preview?url=' + encodeURIComponent(src) + '&w=96';
    }
    img.setAttribute('data-pv-poster', poster);
    img.setAttribute('data-pv-src', src);
    var lg = v.getAttribute('data-poster-lg');
    if (lg) img.setAttribute('data-poster-lg', lg);
    if (v.getAttribute('data-fm-held')) img.setAttribute('data-fm-held', 'video');
    var fmPoster = v.getAttribute('data-fm-poster');
    if (fmPoster) img.setAttribute('data-fm-poster', fmPoster);
    v.replaceWith(img);
    enqueuePoster(img);
    stats.virtualized++;
  }

  function restoreVideo(img) {
    var src = img.getAttribute('data-pv-src');
    if (!src) return null;
    var v = document.createElement('video');
    v.setAttribute('src', src);
    var poster = img.getAttribute('src') || img.getAttribute('data-pv-poster') || '';
    if (poster) v.setAttribute('poster', poster);
    var lg = img.getAttribute('data-poster-lg');
    if (lg) v.setAttribute('data-poster-lg', lg);
    // 离屏时可能以图片身份被降档，也可能还没入队。回到近景仍需恢复高清封面。
    var fmPoster = img.getAttribute('data-fm-poster') || lg || img.getAttribute('data-fm-src');
    if (fmPoster && fmPoster !== poster) {
      v.setAttribute('data-fm-held', 'video');
      v.setAttribute('data-fm-poster', fmPoster);
    }
    v.setAttribute('loop', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('preload', 'none');
    v.setAttribute('data-nudge', '');
    img.replaceWith(v);
    stats.restored++;
    return v;
  }

  function virtualizeNode(nodeEl) {
    if (keepReal(nodeEl)) return;
    var vids = nodeEl.querySelectorAll('.h3-media > video');
    for (var i = 0; i < vids.length; i++) {
      if (!vids[i].paused) continue;
      virtualizeVideo(vids[i]);
    }
    var auds = nodeEl.querySelectorAll('audio[preload="metadata"]');
    for (var j = 0; j < auds.length; j++) auds[j].setAttribute('preload', 'none');
  }

  function restoreNode(nodeEl) {
    var imgs = nodeEl.querySelectorAll('img.h3-vposter');
    for (var i = 0; i < imgs.length; i++) restoreVideo(imgs[i]);
    if (imgs.length && !thin && window.__farMedia && window.__farMedia.restoreNear) {
      window.__farMedia.restoreNear(nodeEl);
    }
  }

  function restoreAll() {
    var l = layer();
    if (!l) return;
    var imgs = l.querySelectorAll('img.h3-vposter');
    for (var i = 0; i < imgs.length; i++) restoreVideo(imgs[i]);
  }

  function onIntersect(entries) {
    if (!enabled) return;
    for (var i = 0; i < entries.length; i++) {
      var el = entries[i].target;
      if (entries[i].isIntersecting && el.isConnected) {
        nearby.add(el);
        if (thin) enqueuePoster(el.querySelector('img.h3-vposter'));
        else restoreNode(el);
      } else {
        nearby.delete(el);
        if (!thin && el.isConnected) virtualizeNode(el);
      }
    }
  }

  function ensureIO() {
    if (io || typeof IntersectionObserver === 'undefined') return io;
    io = new IntersectionObserver(onIntersect, {
      root: document.getElementById('board'), rootMargin: '200px', threshold: 0
    });
    return io;
  }

  function scan() {
    scanQueued = false;
    var l = layer();
    if (!l) return;
    stats.scans++;
    var nodes = l.querySelectorAll('.h3-node');
    var want = nodes.length > NODE_THRESHOLD ||
      l.querySelectorAll('.h3-media > video, img.h3-vposter').length >= VIDEO_THRESHOLD;
    if (want !== enabled) {
      enabled = want;
      document.documentElement.toggleAttribute('data-pv-large', enabled);
      if (!enabled) {
        document.documentElement.removeAttribute('data-pv-thin');
        if (io) { io.disconnect(); io = null; }
        nearby.clear();
        posterQueue.length = 0;
        posterPending = new WeakSet();
        restoreAll();
        syncSideVirtual();
        return;
      }
    }
    if (!enabled) { syncSideVirtual(); return; }
    thin = scaleNow() < THIN_S;
    document.documentElement.toggleAttribute('data-pv-thin', thin);
    var obs = ensureIO();
    nearby.forEach(function (el) {
      if (el.parentNode !== l) nearby.delete(el);
    });
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (obs) obs.observe(el);
      if (!thin && (!obs || nearby.has(el))) restoreNode(el);
      else virtualizeNode(el);
    }
    syncSideVirtual();
  }

  function scheduleScan() {
    if (scanQueued) return;
    scanQueued = true;
    requestAnimationFrame(function () {
      requestAnimationFrame(scan);
    });
  }

  /* 左侧列表虚拟渲染：content-visibility 让浏览器跳过视口外行的排版绘制 */
  function injectStyle() {
    if (document.getElementById('perfVirtualCss')) return;
    var st = document.createElement('style');
    st.id = 'perfVirtualCss';
    st.textContent = [
      '#sideClips.pv-virtual .h3-clip{content-visibility:auto;contain-intrinsic-size:auto 34px}',
      '#sideClips.pv-virtual .h3-clip-group{content-visibility:auto;contain-intrinsic-size:auto 22px}',
      /* 远景大画布绘制降级：卡片只有 ~60px，模糊底衬（434 层 blur(20px)）、
         卡片阴影、头部小按钮/端口/角标全是看不见的合成开销，远景直接关。
         近景（data-pv-thin 摘掉）自动恢复原样。 */
      'html[data-pv-large][data-pv-thin] #nodeLayer .h3-fit-bg{display:none!important}',
      'html[data-pv-large][data-pv-thin] #nodeLayer .h3-node-head-actions,' +
        'html[data-pv-large][data-pv-thin] #nodeLayer .h3-port,' +
        'html[data-pv-large][data-pv-thin] #nodeLayer .h3-tag,' +
        'html[data-pv-large][data-pv-thin] #nodeLayer .ab-card-tools{display:none!important}',
      'html[data-pv-large][data-pv-thin] #nodeLayer .h3-card{box-shadow:none!important}',
      'html[data-pv-large][data-pv-thin] #nodeLayer .h3-node *{transition:none!important;animation:none!important}',
      /* 大画布千级连线 Canvas 2D 快路径：启用时隐藏 SVG #wires，避免每帧平移/缩放重栅格化 1500+ 贝塞尔 path */
      '#h3WireCanvas{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none}',
      'html[data-pv-wire-cvs="1"] #h3WireCanvas{display:block}',
      'html[data-pv-wire-cvs="1"] #wires{display:none!important}',
      '#wireLayer .h3-wire[data-pv-out],#wireLayer .h3-wire[data-pv-out]+.h3-wire-hit{display:none!important}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);
  }
  function syncSideVirtual() {
    var box = document.getElementById('sideClips');
    if (!box) return;
    box.classList.toggle('pv-virtual', box.childElementCount > NODE_THRESHOLD);
  }

  /* 点播放/展开/双击时先把 video 建回来，基线 handler 随后照常工作 */
  document.addEventListener('click', function (e) {
    if (!enabled) return;
    var btn = e.target.closest && e.target.closest('[data-play],[data-expand],[data-preview-sound]');
    if (!btn) return;
    var node = btn.closest('.h3-node');
    if (node) restoreNode(node);
  }, true);
  document.addEventListener('dblclick', function (e) {
    if (!enabled) return;
    var node = e.target.closest && e.target.closest('.h3-node');
    if (node) restoreNode(node);
  }, true);

  /* ---------- 千级连线 Canvas 2D 快路径（>=300 条线生效，不改基线） ---------- */
  var wireCvs = null, wireCtx = null;
  var wireCoords = null;      /* Float32Array: 每条线 8 个数 [x1,y1,cx1,cy1,cx2,cy2,x2,y2] */
  var wireLitIdx = [];        /* 高亮/选中连线索引 */
  var wireCount = 0;
  var wirePaths = [], viewportWires = 0;
  var wireShapes = new Map();
  var wireStroke = 'rgba(130,136,155,0.34)';
  var wireAlpha = 0.55;
  var wireWidth = 1.4;
  var wireLitStroke = '#5b8cff';
  var wireActive = false;
  var wireDrawRaf = 0;
  var wireRebuildRaf = 0;
  var wireMovingTimer = 0;
  var wireMoving = false;

  function ensureWireCanvas() {
    if (wireCvs && wireCvs.isConnected) return wireCvs;
    var svg = document.getElementById('wires');
    if (!svg || !svg.parentNode) return null;
    wireCvs = document.createElement('canvas');
    wireCvs.id = 'h3WireCanvas';
    wireCvs.setAttribute('aria-hidden', 'true');
    svg.insertAdjacentElement('afterend', wireCvs);
    wireCtx = wireCvs.getContext('2d');
    return wireCvs;
  }

  function parseView() {
    var api = window.__h3;
    if (api && api.state && api.state.view) {
      var v = api.state.view;
      return { x: Number(v.x) || 0, y: Number(v.y) || 0, s: Number(v.s) || 1 };
    }
    var w = document.getElementById('world');
    var tr = (w && w.style && w.style.transform) || '';
    var tm = /translate(?:3d)?\(\s*([-\d.]+)px,\s*([-\d.]+)px/.exec(tr);
    var sm = /scale\(\s*([-\d.]+)/.exec(tr);
    return { x: tm ? parseFloat(tm[1]) : 0, y: tm ? parseFloat(tm[2]) : 0, s: sm ? parseFloat(sm[1]) : 1 };
  }

  function rebuildWireCache() {
    wireRebuildRaf = 0;
    var wl = document.getElementById('wireLayer');
    if (!wl) { wireCount = 0; wireCoords = null; wirePaths = []; syncWireCanvasMode(); return; }
    var paths = wl.querySelectorAll('.h3-wire');
    var n = paths.length;
    wireCount = n;
    wirePaths = [];
    wireShapes.clear();
    if (n < WIRE_CANVAS_THRESHOLD) {
      wl.querySelectorAll('[data-pv-out]').forEach(function (p) { p.removeAttribute('data-pv-out'); });
      viewportWires = n;
      wireCoords = null;
      wireLitIdx = [];
      syncWireCanvasMode();
      return;
    }
    var buf = new Float32Array(n * 8);
    var lit = [];
    var filled = 0;
    var sample = null;
    for (var i = 0; i < n; i++) {
      var p = paths[i];
      if (p.getAttribute('data-lf-wire-hidden') === '1' || p.style.display === 'none') continue;
      var d = p.getAttribute('d');
      if (!d) continue;
      if (!sample && !p.classList.contains('lit') && !p.classList.contains('active')) sample = p;
      var nums = d.match(/-?[\d.]+(?:e[+-]?\d+)?/ig);
      if (!nums || nums.length < 4) continue;
      wirePaths.push(p);
      // 自定义折线含多个 L/Q 段，不能把前四个点误当作一条三次曲线。
      if (nums.length !== 4 && !(nums.length === 8 && d.indexOf('C') >= 0)) {
        var shape = { path: typeof Path2D === 'function' ? new Path2D(d) : null,
          left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
        for (var j = 0; j < nums.length; j += 2) {
          shape.left = Math.min(shape.left, +nums[j]);
          shape.right = Math.max(shape.right, +nums[j]);
          shape.top = Math.min(shape.top, +nums[j + 1]);
          shape.bottom = Math.max(shape.bottom, +nums[j + 1]);
        }
        wireShapes.set(filled, shape);
      }
      var o = filled * 8;
      if (nums.length >= 8) {
        buf[o] = +nums[0]; buf[o + 1] = +nums[1];
        buf[o + 2] = +nums[2]; buf[o + 3] = +nums[3];
        buf[o + 4] = +nums[4]; buf[o + 5] = +nums[5];
        buf[o + 6] = +nums[6]; buf[o + 7] = +nums[7];
      } else {
        var x1 = +nums[0], y1 = +nums[1];
        var x2 = +nums[nums.length - 2], y2 = +nums[nums.length - 1];
        buf[o] = x1; buf[o + 1] = y1;
        buf[o + 2] = x1; buf[o + 3] = y1;
        buf[o + 4] = x2; buf[o + 5] = y2;
        buf[o + 6] = x2; buf[o + 7] = y2;
      }
      if (p.classList.contains('lit') || p.classList.contains('active')) lit.push(filled);
      filled++;
    }
    wireCoords = filled === n ? buf : buf.subarray(0, filled * 8);
    wireLitIdx = lit;
    /* 采样当前主题的线色、透明度与线宽（读一次 computedStyle，不进帧循环） */
    try {
      if (sample) {
        var cs = getComputedStyle(sample);
        if (cs && cs.stroke && cs.stroke !== 'none') wireStroke = cs.stroke;
        var op = parseFloat(cs && cs.opacity);
        var sop = parseFloat(cs && cs.strokeOpacity);
        wireAlpha = (isFinite(op) ? op : 1) * (isFinite(sop) ? sop : 1);
        /* 若主题用不透明纯色且未设 opacity，大画布千线叠绘时压到柔和不遮画 */
        if (wireAlpha >= 0.99 && /^rgb\(/.test(wireStroke)) wireAlpha = 0.35;
        var sw = parseFloat(cs && cs.strokeWidth);
        wireWidth = (isFinite(sw) && sw > 0) ? sw : 1.4;
      }
      var rs = getComputedStyle(document.documentElement);
      var acc = (rs.getPropertyValue('--tc-sel') || rs.getPropertyValue('--h3-accent') || '').trim();
      if (acc) wireLitStroke = acc;
    } catch (e) { /* 保留默认色 */ }
    var wasActive = wireActive;
    syncWireCanvasMode();
    if (wireActive) scheduleWireDraw();
    else if (!wasActive) clipSvgWires();
  }

  function scheduleWireRebuild() {
    if (wireRebuildRaf) return;
    wireRebuildRaf = requestAnimationFrame(rebuildWireCache);
  }

  function wantWireCanvas() {
    if (wireCount < WIRE_CANVAS_THRESHOLD || !wireCoords ||
        (wireShapes.size && typeof Path2D !== 'function')) return false;
    var far = document.documentElement.getAttribute('data-h3-far') === '1';
    return far || wireMoving;
  }

  function syncWireCanvasMode() {
    var want = wantWireCanvas();
    if (want === wireActive) return;
    wireActive = want && !!ensureWireCanvas() && !!wireCtx;
    if (wireActive) {
      document.documentElement.setAttribute('data-pv-wire-cvs', '1');
      scheduleWireDraw();
    } else {
      clipSvgWires();
      document.documentElement.removeAttribute('data-pv-wire-cvs');
    }
  }

  function wireViewport(v, width, height) {
    var s = Math.max(v.s, .01);
    return { left: (-v.x - 80) / s, right: (width - v.x + 80) / s,
      top: (-v.y - 80) / s, bottom: (height - v.y + 80) / s };
  }

  // 控制点的包围盒能排除整段曲线。长线再二分几次缩小范围，边界不确定时保留。
  function curveVisible(box, x, y, a, b, c, d, u, v, depth) {
    if (Math.max(x, a, c, u) < box.left || Math.min(x, a, c, u) > box.right ||
        Math.max(y, b, d, v) < box.top || Math.min(y, b, d, v) > box.bottom) return false;
    if (!depth || (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) ||
        (u >= box.left && u <= box.right && v >= box.top && v <= box.bottom)) return true;
    var ax = (x + a) / 2, ay = (y + b) / 2, bx = (a + c) / 2, by = (b + d) / 2;
    var cx = (c + u) / 2, cy = (d + v) / 2;
    var dx = (ax + bx) / 2, dy = (ay + by) / 2, ex = (bx + cx) / 2, ey = (by + cy) / 2;
    var mx = (dx + ex) / 2, my = (dy + ey) / 2;
    return curveVisible(box, x, y, ax, ay, dx, dy, mx, my, depth - 1) ||
      curveVisible(box, mx, my, ex, ey, cx, cy, u, v, depth - 1);
  }

  function inViewport(box, buf, o) {
    var shape = wireShapes.get(o / 8);
    if (shape) return shape.right >= box.left && shape.left <= box.right &&
      shape.bottom >= box.top && shape.top <= box.bottom;
    return curveVisible(box, buf[o], buf[o + 1], buf[o + 2], buf[o + 3],
      buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7], 4);
  }

  function clipSvgWires() {
    var board = document.getElementById('board');
    if (!wireCoords || !board || wireActive) return;
    var box = wireViewport(parseView(), board.clientWidth, board.clientHeight);
    viewportWires = 0;
    for (var i = 0; i < wirePaths.length; i++) {
      var path = wirePaths[i], show = inViewport(box, wireCoords, i * 8);
      if (show) viewportWires++;
      if (path.hasAttribute('data-pv-out') === show) path.toggleAttribute('data-pv-out', !show);
    }
  }

  function addWire(buf, o, box, path) {
    if (!inViewport(box, buf, o)) return false;
    var shape = wireShapes.get(o / 8);
    if (shape) path.addPath(shape.path);
    else {
      path.moveTo(buf[o], buf[o + 1]);
      path.bezierCurveTo(buf[o + 2], buf[o + 3], buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]);
    }
    return true;
  }

  function wireBudget(scale, count, highlighted) {
    var far = scale < THIN_S;
    return {
      alpha: far ? Math.min(1, Math.sqrt(WIRE_CANVAS_THRESHOLD / Math.max(1, count))) : 1,
      minWidth: far ? .32 : .42,
      litWidth: far ? .9 : 1.3,
      litAlpha: far ? Math.max(.3, Math.min(1, 24 / Math.max(1, highlighted))) : 1
    };
  }

  function drawWireCanvas() {
    wireDrawRaf = 0;
    if (!wireActive || !wireCoords || !wireCtx) return;
    var b = document.getElementById('board');
    if (!b) return;
    var cw = b.clientWidth || 1, ch = b.clientHeight || 1;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var pw = Math.round(cw * dpr), ph = Math.round(ch * dpr);
    if (wireCvs.width !== pw || wireCvs.height !== ph) {
      wireCvs.width = pw; wireCvs.height = ph;
    }
    var v = parseView();
    var s = Math.max(v.s, 0.01);
    var budget = wireBudget(s, wireCoords.length / 8, wireLitIdx.length);
    var ctx = wireCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * v.x, dpr * v.y);

    /* 视口裁剪（世界坐标），跳出视口外的连线不送进路径 */
    var box = wireViewport(v, cw, ch);
    var buf = wireCoords, len = buf.length;
    var custom = wireShapes.size && typeof Path2D === 'function';
    var path = custom ? new Path2D() : ctx;
    viewportWires = 0;
    ctx.beginPath();
    for (var o = 0; o < len; o += 8) {
      if (addWire(buf, o, box, path)) viewportWires++;
    }
    ctx.globalAlpha = wireAlpha * budget.alpha;
    ctx.strokeStyle = wireStroke;
    /* 千线远景按密度减墨，选中仍更粗；近景恢复普通线宽与完整高亮。 */
    ctx.lineWidth = Math.max(wireWidth, budget.minWidth / s);
    if (custom) ctx.stroke(path); else ctx.stroke();

    if (wireLitIdx.length) {
      ctx.beginPath();
      if (custom) path = new Path2D();
      for (var k = 0; k < wireLitIdx.length; k++) {
        addWire(buf, wireLitIdx[k] * 8, box, path);
      }
      ctx.globalAlpha = budget.litAlpha;
      ctx.strokeStyle = wireLitStroke;
      ctx.lineWidth = Math.max(wireWidth * 1.4, budget.litWidth / s);
      if (custom) ctx.stroke(path); else ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  function scheduleWireDraw() {
    if (wireDrawRaf) return;
    wireDrawRaf = requestAnimationFrame(drawWireCanvas);
  }

  function onWorldTransform() {
    if (wireCount >= WIRE_CANVAS_THRESHOLD && wireCoords) {
      wireMoving = true;
      syncWireCanvasMode();
      if (wireActive) scheduleWireDraw();
      else clipSvgWires();
      clearTimeout(wireMovingTimer);
      wireMovingTimer = setTimeout(function () {
        wireMoving = false;
        syncWireCanvasMode();
      }, 180);
    }
    // 同档平移和缩放由 IO 增量处理，只有切换远近景才需要重新分配视频。
    clearTimeout(worldSettle);
    if (!enabled || thin === (scaleNow() < THIN_S)) return;
    worldSettle = setTimeout(scheduleScan, 250);
  }

  var worldSettle = 0;
  function boot() {
    var l = layer();
    if (!l) return;
    injectStyle();
    /* 节点增删/基线重绘/缩放平移（world transform）都可能改变该摘谁 */
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var target = records[i].target;
        if (target === l || target.parentNode === l) { scheduleScan(); return; }
      }
    }).observe(l, { childList: true, subtree: true });
    var w = document.getElementById('world');
    if (w) {
      new MutationObserver(onWorldTransform)
        .observe(w, { attributes: true, attributeFilter: ['style'] });
    }
    var wl = document.getElementById('wireLayer');
    if (wl) {
      new MutationObserver(scheduleWireRebuild)
        .observe(wl, { childList: true, attributes: true, subtree: true,
          attributeFilter: ['class', 'd', 'data-lf-wire-hidden'] });
      scheduleWireRebuild();
    }
    new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var a = recs[i].attributeName;
        if (a === 'data-ui-theme' || a === 'data-h3-theme') { scheduleWireRebuild(); return; }
      }
      syncWireCanvasMode();
      if (wireActive) scheduleWireDraw();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-h3-far', 'data-ui-theme', 'data-h3-theme'] });
    function resizeWires() { if (wireActive) scheduleWireDraw(); else clipSvgWires(); }
    var board = document.getElementById('board');
    if (board && typeof ResizeObserver !== 'undefined') new ResizeObserver(resizeWires).observe(board);
    else window.addEventListener('resize', resizeWires);
    var side = document.getElementById('sideClips');
    if (side) new MutationObserver(syncSideVirtual).observe(side, { childList: true });
    scheduleScan();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
