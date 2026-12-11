/* canvas-far-media.js —— 远景态改用 96px 小图（补丁层）
 *
 * 背景（2026-12-07 真浏览器实测，473 节点 / 1526 连线 / 475 个媒体 4.6GB）：
 *   画布打开时 viewport.s = 0.18（源项目分组横跨上万像素，整幅 fit 必然远景），
 *   卡片只有 60×48 像素，但基线仍为首屏每个节点挂 640/420 档缩略图：
 *   `.h3-fit-bg` 的背景图、video 的 poster、img 的 src、audio 的 metadata。
 *   远景下这些像素根本分辨不出来，199 张图 + 235 个封面全在抢同 6 条连接，
 *   64 个 script 被挤到 1.1 秒才下来。
 *
 * 第一版直接摘掉全部源（省请求最狠），但远景卡片成了纯黑块 —— 用户 2026-12-07
 * 截图反馈「最小版是黑色的」。看不清细节和看不见画面是两件事，于是改成降档：
 *
 *   1. 档位由基线自己算：h3-canvas.js 的 thumbTier() 在 s<0.26 时直接生成 96 档，
 *      高清地址写进 data-thumb-lg / data-poster-lg —— 请求还没发出就小了，
 *      不用等运行时改 URL（改属性赶不上浏览器插 DOM 就发起的 poster 请求）。
 *   2. 本文件负责切换：从 #world 的 transform 读缩放（基线 applyView 写的就是
 *      `translate3d(...) scale(s)`），缩放低于 THIN_S 判远景 ——
 *      已有大图的节点降到 96，模糊底衬 .h3-fit-bg 直接关掉（它不 lazy，每张卡
 *      都发请求，而 cover 铺满的小图已经给了色调），audio 只改 preload=none；
 *      原值/高清值都记在 data-fm-* 里。
 *   3. 近景：交给 IntersectionObserver，进入视口（含 600px 预取边距）才恢复高清 ——
 *      不回到「一次性全量挂载」；缩放跨阈值只做一次切换，不进 rAF 循环。
 *
 * 不读不写 state、不拦事件、不调 render/renderWires，不新增路由。
 * 换过的值都记在 data-fm-* 上，任何时刻都能原样还回去。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.07.7';
  if (window.__farMedia) return;

  var NODE_SEL = '.h3-node';
  var HELD = 'data-fm-held';
  /* 阈值和档位的真值在基线 h3-canvas.js 上（FAR_THUMB_S / FAR_THUMB_W，随
     window.__h3ThumbTier 导出）：基线按 s<0.26 生成 96 档，这边判远景必须用同一个数。
     下面两条只是基线没导出时的兜底（脚本顺序见 static/h3.html，基线在前）。 */
  var THIN_S = 0.26;
  var SMALL_W = 96;
  (function () {
    var t = window.__h3ThumbTier;
    if (t && t.s > 0) THIN_S = t.s;
    if (t && t.w > 0) SMALL_W = t.w;
  })();

  var io = null;
  var thin = false;
  var pending = null;
  var stats = { stripped: 0, restored: 0, skipped: 0 };

  window.__farMedia = {
    VERSION: VERSION,
    stats: function () {
      return { stripped: stats.stripped, restored: stats.restored, skipped: stats.skipped, thin: thin };
    },
    isThin: function () { return thin; },
    /* 排障口：放大到近景后手动补一次「视口内还挂着的 96」 */
    restoreInViewport: function () { restoreInViewport(true); },
  };

  function layer() { return document.getElementById('nodeLayer'); }
  function world() { return document.getElementById('world'); }

  function eachMedia(nodeEl, fn) {
    var bg = nodeEl.querySelector('.h3-fit-bg');
    if (bg) fn(bg, 'bg');
    var vids = nodeEl.querySelectorAll('video');
    for (var i = 0; i < vids.length; i++) fn(vids[i], 'video');
    var imgs = nodeEl.querySelectorAll('img');
    for (var j = 0; j < imgs.length; j++) fn(imgs[j], 'img');
    var auds = nodeEl.querySelectorAll('audio');
    for (var k = 0; k < auds.length; k++) fn(auds[k], 'audio');
  }

  /* 把 media-preview 的 w 换成更小档；不是这个接口（外链图）或本来就比目标小
     时返回 null —— 调用方据此决定「原样不动」，不会把封面/图丢掉。 */
  function downsize(url, w) {
    if (!url) return null;
    try {
      var abs = new URL(url, location.href);
      if (abs.pathname !== '/api/media-preview') return null;
      var cur = parseInt(abs.searchParams.get('w') || '0', 10);
      if (cur && cur <= w) return null;
      abs.searchParams.set('w', String(w));
      return abs.href;
    } catch (e) { return null; }
  }

  function hold(el, kind) {
    if (el.getAttribute(HELD)) { stats.skipped++; return; }
    if (kind === 'bg') {
      var bg = el.style.backgroundImage;
      if (!bg || bg === 'none') return;
      el.setAttribute('data-fm-bg', bg);
      /* 底衬是 blur(20px) 的铺满层，且不 lazy：每张卡都会发一次请求。
         远景交给 cover 铺满的小图给色调，这层直接关掉。 */
      el.style.backgroundImage = 'none';
    } else if (kind === 'video') {
      var poster = el.getAttribute('poster');
      var plg = el.getAttribute('data-poster-lg');
      if (!poster && !plg) return;         /* preload=none，没封面就不会发请求 */
      /* 恢复值永远是高清那个：基线远景写的是 96 档（poster 本身就小），
         补丁层（canvas-img-quality）也可能把 poster 换成了其它档位。 */
      el.setAttribute('data-fm-poster', plg || poster);
      /* 只看「poster 当前档位」够不够小，不靠有没有 lg 值推断：
         quality 层改过档位后 poster 可能是 auto/2048，不降就是远景挂大图。 */
      var ps = downsize(poster, SMALL_W);
      if (ps) el.setAttribute('poster', ps);
    } else if (kind === 'audio') {
      el.setAttribute('data-fm-preload', el.getAttribute('preload') || 'metadata');
      el.setAttribute('preload', 'none');
      el.setAttribute(HELD, 'audio');
      stats.stripped++;
      return;                              /* 音频没有缩略图，src 留着不请求 */
    } else {
      var src = el.getAttribute('src');
      var slg = el.getAttribute('data-thumb-lg');
      if (!src && !slg) return;
      el.setAttribute('data-fm-src', slg || src);
      /* 同样只看当前 src 的实际档位：quality 层会把卡片换成 auto / 2048，
         此时即使有 data-thumb-lg 也不能假设「已经是 96」。 */
      var ss = downsize(src, SMALL_W);
      if (ss) el.setAttribute('src', ss); /* 已是 96 档或外链：downsize 返回 null */
    }
    el.setAttribute(HELD, kind);
    stats.stripped++;
  }

  function release(el, kind) {
    if (kind === 'bg') {
      var bg = el.getAttribute('data-fm-bg');
      if (!bg) return;
      el.style.backgroundImage = bg;
      el.removeAttribute('data-fm-bg');
    } else if (kind === 'video') {
      var poster = el.getAttribute('data-fm-poster');
      if (!poster) return;
      el.setAttribute('poster', poster);
      el.removeAttribute('data-fm-poster');
    } else if (kind === 'audio') {
      var pre = el.getAttribute('data-fm-preload');
      el.setAttribute('preload', pre || 'metadata');
      el.removeAttribute('data-fm-preload');
      el.removeAttribute(HELD);
      stats.restored++;
      return;
    } else {
      var src = el.getAttribute('data-fm-src');
      if (!src) return;
      el.setAttribute('src', src);
      el.removeAttribute('data-fm-src');
    }
    el.removeAttribute(HELD);
    stats.restored++;
  }

  function stripNode(nodeEl) { eachMedia(nodeEl, hold); }
  function restoreNode(nodeEl) { eachMedia(nodeEl, release); }

  /* ---- 近景：只有进入视口的卡才恢复 ---- */

  function onIntersect(entries) {
    if (thin) return;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].isIntersecting) restoreNode(entries[i].target);
    }
  }

  function observeAll() {
    var nodes = layer().querySelectorAll(NODE_SEL);
    for (var i = 0; i < nodes.length; i++) io.observe(nodes[i]);
  }

  function unobserveAll() {
    var nodes = layer().querySelectorAll(NODE_SEL);
    for (var i = 0; i < nodes.length; i++) io.unobserve(nodes[i]);
  }

  function stripAll() {
    var nodes = layer().querySelectorAll(NODE_SEL);
    for (var i = 0; i < nodes.length; i++) stripNode(nodes[i]);
    /* 必须先摘掉观察：一直 observe 着的元素可见性没变化，重新挂载时不会再回调 */
    if (io) unobserveAll();
    var l = layer();
    if (l) l.classList.add('h3-thin');
  }

  /* 视口内（含 600px 预取边距）的卡先同步恢复一遍。
     IO 对「observe 时已经 intersecting」的回调不是同步的，实测放大后停住不动时
     有几张边缘卡一直挂 96（2026-12-07：2 张只露出 24px 的卡）。按**元素自身**的
     rect 判，不按节点：只露半截的卡节点中心可能在视口外。 */
  var lastRestore = 0;
  function restoreInViewport(force) {
    var l = layer();
    if (!l) return;
    var now = Date.now();
    if (!force && now - lastRestore < 900) return;   /* 连续缩放跨阈值时别每帧全扫 */
    lastRestore = now;
    var held = l.querySelectorAll('[' + HELD + ']');
    for (var i = 0; i < held.length; i++) {
      var r = held[i].getBoundingClientRect();
      if (r.bottom > -600 && r.top < innerHeight + 600
          && r.right > -600 && r.left < innerWidth + 600) {
        var node = held[i].closest(NODE_SEL);
        if (node) restoreNode(node);
      }
    }
  }

  /* 巡检：进入近景后还有 held 残留就每 800ms 补一次，最多 3 轮。
     为什么不只靠 clearThin 里那一遍 —— 实测放大后仍有 2 张边缘卡挂着 96，
     而同一时刻手动调用 restoreInViewport 立刻能恢复：那是基线重绘/换档插在
     扫描之后，一次性扫描赶不上，必须允许补几轮。上限 3 轮是为了不常驻定时器：
     视口内恢复干净，视口外的等用户平移时 IO 接手。 */
  var sweepTimer = 0;
  var sweepLeft = 0;
  function sweepHeld() {
    sweepTimer = 0;
    if (thin) return;
    var l = layer();
    if (!l || !l.querySelector('[' + HELD + ']')) return;
    restoreInViewport(true);
    sweepLeft -= 1;
    if (sweepLeft > 0 && l.querySelector('[' + HELD + ']')) {
      sweepTimer = setTimeout(sweepHeld, 800);
    }
  }
  function scheduleSweep() {
    sweepLeft = 3;
    if (!sweepTimer) sweepTimer = setTimeout(sweepHeld, 800);
  }

  function clearThin() {
    var l = layer();
    if (l) l.classList.remove('h3-thin');
    if (io) observeAll();          /* IO 立刻回调视口内的，其余等用户挪到 */
    restoreInViewport(true);
    scheduleSweep();
  }

  function scaleNow() {
    var w = world();
    if (!w) return 1;
    var m = /matrix\(([^)]+)\)/.exec(getComputedStyle(w).transform || '');
    if (!m) return 1;
    var s = parseFloat(m[1].split(',')[0]);
    return isNaN(s) || !s ? 1 : s;
  }

  function check() {
    var next = scaleNow() < THIN_S;
    if (next === thin) return;
    thin = next;
    var root = document.documentElement;
    if (thin) root.setAttribute('data-fm-thin', '1');
    else root.removeAttribute('data-fm-thin');
    if (thin) stripAll(); else clearThin();
  }

  function schedule(fn) {
    if (pending) return;
    pending = requestAnimationFrame(function () { pending = null; fn(); });
  }

  /* 远景态 CSS 兜底：JS 换 URL 是微任务，浏览器对刚插入的 inline background-image
     往往已经把请求排进队列。样式表 !important 压过 inline 非 important 声明，
     远景态那层模糊底衬 computed 直接没有 URL。
     img / video 用 cover 铺满：远景卡片小，96px 小图按 contain 会留黑边，
     cover 裁掉一点反而更像一堵缩略图墙。 */
  function injectStyle() {
    if (document.getElementById('farMediaCss')) return;
    var st = document.createElement('style');
    st.id = 'farMediaCss';
    st.textContent = [
      'html[data-fm-thin] .h3-fit-bg{background-image:none!important}',
      'html[data-fm-thin] .h3-media img,html[data-fm-thin] .h3-media video{object-fit:cover}',
      'html[data-fm-boot] .h3-fit-bg{background-image:none!important}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);
  }

  function scanAdded(added) {
    for (var i = 0; i < added.length; i++) {
      var el = added[i];
      if (!el || el.nodeType !== 1) continue;
      var nodes = [];
      if (el.matches && el.matches(NODE_SEL)) nodes.push(el);
      else if (el.querySelectorAll) nodes = el.querySelectorAll(NODE_SEL);
      for (var j = 0; j < nodes.length; j++) {
        if (thin) stripNode(nodes[j]);
        else if (io) io.observe(nodes[j]);
      }
    }
  }

  function boot() {
    var l = layer();
    var w = world();
    if (!l || !w) return;
    injectStyle();

    /* 首屏抑制：上游「先插入节点、后 applyView」，插入那一帧还没有 transform 可读，
       判定不出来；先挂 html[data-fm-boot] 用一个更保守的规则压住，节点到位后再撤。 */
    var root = document.documentElement;
    var shielded = true;
    root.setAttribute('data-fm-boot', '1');
    function dropShield() {
      if (!shielded) return;
      shielded = false;
      root.removeAttribute('data-fm-boot');
      check();
    }

    io = new IntersectionObserver(onIntersect, { rootMargin: '600px' });
    check();
    observeAll();

    new MutationObserver(function (records) {
      var added = [];
      for (var i = 0; i < records.length; i++) {
        var a = records[i].addedNodes;
        for (var j = 0; j < a.length; j++) added.push(a[j]);
      }
      if (!added.length) return;
      scanAdded(added);                        /* 同步：赶在样式计算前 */
      requestAnimationFrame(function () {
        requestAnimationFrame(dropShield);
      });
    }).observe(l, { childList: true, subtree: false });

    /* 缩放：applyView 每帧写 #world 的 transform，rAF 合并成一次判定 */
    new MutationObserver(function () { schedule(check); })
      .observe(w, { attributes: true, attributeFilter: ['style'] });

    setTimeout(dropShield, 3000);              /* 空画布兜底 */
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
