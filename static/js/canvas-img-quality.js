/* canvas-img-quality.js —— 卡片清晰度档位（默认跟随卡片尺寸；不改基线 h3-canvas.js）
 *
 * 2026-12-02 用户：「为什么画布上这个图片不清晰？」→ 卡片 <img> 用的是
 * thumbUrlFor(url, 640)（长边 640 的 webp）。高 DPI 屏（125%/150% 缩放）上
 * 332px 卡片实际需要 ~500-660 物理像素，360px 宽的竖图源不够，看着发糊。
 *
 * 2026-12-07 用户再反馈「素材照片很糊，自己生成的 12:9 2K 角色图也糊」→ 默认档
 * 改成 ``auto``：服务端按**源图长边**出图（1K 源就是 1K，2K/4K 等比）。清晰了，
 * 但代价立刻显出来：332px 卡片 + 4K 源会要 4096 档，单张 396KB，而它 2 倍屏
 * 只需要 664 物理像素。
 *
 * 2026-12-07 晚：默认档改成 ``fit`` —— **跟随卡片尺寸**。
 * 基线 h3-canvas.js 的 thumbTierForCard 已经按「卡片屏幕像素 × DPR」吸附到
 * 96/200/400/800/1600 档，本层不再改 src（只在用户手动选档时覆盖）。
 * 4K 源近景从 396KB 降到 49KB，肉眼分辨不出差别（664 < 800）。
 *
 * 做法（补丁层，R3 不改基线）：
 *   · fit 档：基线算多少就是多少，这里只同步 data-thumb-lg（远景恢复值）；
 *   · 手动档（1K / 2K / 4K / 省流 640 / 原图）：观察 #nodeLayer 的 src 变化，
 *     把基线写的地址换成当前档位 —— 基线整卡重建 innerHTML，观察 attributes
 *     就能在每次重绘后接手；
 *   · 新图先预加载，onload 后才换 src：旧图一直可见，不出现白块闪烁；
 *   · 远景态（canvas-far-media.js 的 96 档）只改 data-thumb-lg / data-fm-src，
 *     不拉大图 —— 放大回近景时 far-media 直接用这个值恢复；
 *   · 档位存 localStorage（h3.imgQuality），切换立即生效并重扫；
 *   · 「原图」档换的是 data-full（原图地址），缩略图接口不参与；
 *   · 96px 小图（提示词 chip / 参考条）不动：那是缩略图该有的样子。
 *
 * 2026-12-12 用户：「这个应该是节点不是高清版显示，我们鼠标放上去或点击的时候，
 * 需要显示原图的清晰度」→ 加悬停/选中看原图：指针进节点 120ms 后把 src 换成
 * data-full（节点媒体原图），离开退回当前缩放档；节点被点选后基线会整卡重建
 * （src 又变回档位图），所以「指针在哪个节点上」按节点 id 记账，重绘后自动接回来。
 */
(() => {
  'use strict';

  var VERSION = '2026.12.12.1';
  var KEY = 'h3.imgQuality';

  /* 档位表：v 就是 /api/media-preview 的 w 参数。
     fit = 跟随卡片尺寸（基线算，本层不干预）；auto = 按源图长边；0 = 原图地址。
     顺序即「更多」菜单里循环切换的顺序。 */
  // hardcode-ok: 这份清单是 UI 档位表（缩略图宽度档），不是模型/工具清单写进代码。
  var LEVELS = [
    { v: 'fit', label: '跟随卡片尺寸' },
    { v: 'auto', label: '自适应（源图 1K 基准）' },
    { v: 1024, label: '1K（1024）' },
    { v: 2048, label: '2K（2048）' },
    { v: 4096, label: '4K（4096）' },
    { v: 640, label: '省流（640）' },
    { v: 0, label: '原图' },
  ];

  function hit(v) {
    return LEVELS.filter(function (l) { return l.v === v; })[0] || LEVELS[0];
  }

  function read() {
    try {
      var raw = localStorage.getItem(KEY);
      if (raw == null) return 'fit';
      var v = (raw === 'auto' || raw === 'fit') ? raw : parseInt(raw, 10);
      if (LEVELS.some(function (l) { return l.v === v; })) return v;
    } catch (e) { /* 隐私模式：用默认 */ }
    return 'fit';
  }
  function write(v) {
    try { localStorage.setItem(KEY, String(v)); } catch (e) { }
  }

  var cur = read();

  function tierOf(v) {
    return (v === 'auto' || v === 'fit') ? v : String(v);
  }

  /* 口径与基线 thumbUrlFor 一致：只缩本机 /assets/ 与 /api/view，外部 http 原样。 */
  function isLocal(url) {
    return /^\/assets\//.test(url) || /^\/api\/view(\b|$)/.test(url);
  }

  function previewUrl(url, v) {
    if (!url || v === 0) return url;
    if (!isLocal(url)) return url;
    return '/api/media-preview?url=' + encodeURIComponent(url) + '&w=' + tierOf(v);
  }

  function thin() {
    var fm = window.__farMedia;
    return !!(fm && typeof fm.isThin === 'function' && fm.isThin());
  }

  /* 卡片主图 = .h3-media 里那枚 img（chip / 参考条 / 版本条 / 对比浮层都在别处）。
     不能再用「有没有 data-thumb-lg」判：近景的档位算出来就是 800，基线与高清值
     相同，那枚属性根本不会输出（见 cardHtml 里的 `thumbLg !== thumb` 判断）。 */
  function isCardThumb(img) {
    if (!img || img.tagName !== 'IMG') return false;
    if (!img.closest('.h3-media') || img.hasAttribute('data-cmp-img')) return false;
    return true;
  }

  /* 预加载成功才换 src：直接改属性会先清空当前图，整片卡片白闪一下。 */
  function setSrc(img, url) {
    if (!url || img.getAttribute('src') === url) return;
    img.dataset.iqWant = url;
    var pre = new Image();
    pre.onload = function () {
      /* 加载期间可能已缩到远景（far-media 接管成 96）：此时不要抢回大图，
         高清值已经写进 data-thumb-lg，放大回近景时由它恢复。 */
      if (img.dataset.iqWant === url && !thin()) img.setAttribute('src', url);
    };
    pre.src = url;
  }

  /* 一枚卡片图该用什么地址。fit 档走基线公式（近景 800 / 远景 96），手动档
     一律用用户选的宽度。返回 { src: 当前该显示, lg: 放大后恢复 } ——
     手动档下两者相同，fit 档下分别对应「当前缩放」与「满宽」。
     cssW 用 offsetWidth（transform 缩放不影响布局宽），px 用 rect（含画布缩放）。 */
  function targetOf(img) {
    var full = img.getAttribute('data-full') || img.getAttribute('data-src') || '';
    if (!full) return null;
    if (cur !== 'fit') {
      var one = previewUrl(full, cur);
      return { src: one, lg: one };
    }
    var fit = window.__h3ThumbFit;
    var box = img.closest('.h3-media');
    if (!fit || !box) return null;
    var cssW = box.offsetWidth || 0;
    var cssH = box.offsetHeight || 0;
    var rect = box.getBoundingClientRect();
    var px = Math.max(rect.width || 0, rect.height || 0);   /* 档位限长边：竖卡按高要档 */
    if (!cssW || !px) return null;
    return {
      src: previewUrl(full, fit.forPx(px)),
      lg: previewUrl(full, fit.forCard(Math.max(cssW, cssH), 1)),
    };
  }

  /* ---------------------- 悬停 / 点选看原图 ---------------------- */
  /* 卡片平时只出「按屏幕像素吸附」的档（近景最多 800），放大到 2 倍屏或大卡上
     仍能看出软。这里补一条临时高清：指针停在节点上 120ms → 换 data-full（原图，
     就是节点媒体本身，浏览器有缓存），离开退回当前档。
     为什么按「节点 id」而不是按 img 记账：点选节点时基线整卡重绘 innerHTML，
     img 被换掉、src 回到档位图 —— 只盯 img 的话，用户「点击想看清晰」反而变糊。 */

  var HOVER_DELAY = 120;
  var hoverId = '';      /* 指针所在的节点 id（点击重绘后靠它把原图接回来） */
  var hoverT = 0;

  function idOf(img) {
    var el = img && img.closest && img.closest('.h3-node');
    return (el && el.dataset && el.dataset.id) || '';
  }

  /* 原图地址：基线卡片写的 data-full（外部 http / data: 时 src 本身就是原图，
     比较后为空 → 不折腾）。 */
  function fullOf(img) {
    var full = img.getAttribute('data-full') || img.getAttribute('data-src') || '';
    return full && full !== img.getAttribute('src') ? full : '';
  }

  function upgrade(img) {
    var full = fullOf(img);
    if (!full || img.dataset.hovFull === '1' || thin()) return;
    img.dataset.hovBack = img.getAttribute('src') || '';
    img.dataset.hovFull = '1';
    var pre = new Image();
    pre.onload = function () {
      /* 加载期间指针可能已经离开 / 画布缩到远景（far-media 拿走 src）：
         那就别抢，等下次悬停再来。 */
      if (img.dataset.hovFull === '1' && !thin()) {
        img.dataset.iqWant = full;
        img.setAttribute('src', full);
      }
    };
    pre.src = full;
  }

  function restore(img) {
    if (img.dataset.hovFull !== '1') return;
    delete img.dataset.hovFull;
    var t = targetOf(img);
    var back = (t && t.src) || img.dataset.hovBack || '';
    delete img.dataset.hovBack;
    if (back) setSrc(img, back);
  }

  function onOver(e) {
    var el = e.target && e.target.closest && e.target.closest('.h3-node');
    if (!el || !el.dataset || !el.dataset.id) return;      /* 画布空白 / 连线 / 工具条 */
    /* 只在画面区起高清：标题条与参数区的悬停不加载原图（4K 动辄几 MB），
       拖拽中（buttons 非 0）也不起，免得搬卡时抢带宽。 */
    if (e.buttons) return;
    if (!e.target.closest('.h3-media')) return;
    if (hoverId === el.dataset.id) return;                 /* 节点内部挪动不算换目标 */
    hoverId = el.dataset.id;
    clearTimeout(hoverT);
    hoverT = setTimeout(function () {
      var img = el.querySelector('.h3-media img');
      if (img && isCardThumb(img)) upgrade(img);
    }, HOVER_DELAY);
  }

  function onOut(e) {
    var el = e.target && e.target.closest && e.target.closest('.h3-node');
    if (!el || !el.dataset || !el.dataset.id) return;
    var to = e.relatedTarget;
    if (to && to.closest && to.closest('.h3-node') === el) return;   /* 标题→画面→角标 */
    if (hoverId !== el.dataset.id) return;
    hoverId = '';
    clearTimeout(hoverT);
    var imgs = el.querySelectorAll('.h3-media img');
    for (var i = 0; i < imgs.length; i += 1) restore(imgs[i]);
  }

  function wireHover(layer) {
    if (layer.dataset.iqHover === '1') return;
    layer.dataset.iqHover = '1';
    layer.addEventListener('pointerover', onOver);
    layer.addEventListener('pointerout', onOut);
  }

  function applyTo(img) {
    if (img.dataset.iqDone) return;
    if (!isCardThumb(img)) return;
    var t = targetOf(img);
    if (!t) return;
    /* 远景高清值同步成「满宽档」：far-media 放大回近景时直接用它恢复，
       否则会先回到远景档，再由这里二次升级（多一次请求 + 一次跳变）。 */
    if (img.hasAttribute('data-thumb-lg')) img.setAttribute('data-thumb-lg', t.lg);
    img.dataset.iqDone = '1';
    if (thin()) {
      /* 已在远景：far-media 把原值记在 data-fm-src 上，恢复读的是它，一并同步。 */
      if (img.hasAttribute('data-fm-src')) img.setAttribute('data-fm-src', t.lg);
      return;
    }
    setSrc(img, t.src);
    /* 点选 / 换版本会让基线整卡重建，新 img 的 src 又回到档位图；指针还停在
       这个节点上就顺手把原图接回来（用户「点击要看清晰」的落点）。 */
    if (hoverId && idOf(img) === hoverId) upgrade(img);
  }

  function scan() {
    var layer = document.getElementById('nodeLayer');
    if (!layer) return;
    var imgs = layer.querySelectorAll('.h3-media img');
    for (var i = 0; i < imgs.length; i += 1) applyTo(imgs[i]);
  }

  /* 切换档位：所有卡片图重算一遍（含已处理过的，先清标记）。 */
  function repaint() {
    var layer = document.getElementById('nodeLayer');
    if (!layer) return;
    var imgs = layer.querySelectorAll('.h3-media img');
    for (var i = 0; i < imgs.length; i += 1) {
      if (!isCardThumb(imgs[i])) continue;
      delete imgs[i].dataset.iqDone;
      applyTo(imgs[i]);
    }
  }

  var kickT = 0;
  function kick() {
    if (kickT) return;
    kickT = setTimeout(function () { kickT = 0; scan(); }, 30);
  }

  function observe() {
    var layer = document.getElementById('nodeLayer');
    if (!layer) return false;
    if (window.MutationObserver) {
      new MutationObserver(function (list) {
        for (var i = 0; i < list.length; i += 1) {
          var t = list[i];
          if (t.type === 'attributes' && t.attributeName !== 'src') continue;
          kick();
          return;
        }
      }).observe(layer, {
        childList: true, subtree: true,
        attributes: true, attributeFilter: ['src'],
      });
    }
    return true;
  }

  /* ------------------------------ 入口 ------------------------------ */
  /* 「更多」菜单加一条「卡片清晰度」：点开是循环切换，菜单文字跟随当前档位。
     基线的 data-act 委托不认识它也不会报错 —— 这里在 document 上补自己的监听。 */
  function ensureMenuItem() {
    var menu = document.getElementById('moreMenu');
    if (!menu || menu.querySelector('[data-act="img-quality"]')) return;
    var btn = document.createElement('button');
    btn.setAttribute('data-act', 'img-quality');
    paintMenuItem(btn);
    var help = menu.querySelector('[data-act="help"]');
    if (help) menu.insertBefore(btn, help);
    else menu.appendChild(btn);
  }
  function paintMenuItem(btn) {
    btn.innerHTML = '<span>卡片清晰度：' + hit(cur).label + '</span><em>点击切换</em>';
    btn.title = '画布卡片缩略图的分辨率档位。默认「跟随卡片尺寸」按卡片在屏幕上的'
      + '实际像素（×屏幕倍率）自动选档：远景小图省流量，近景按需给到 800 档。'
      + '想看更大可以手动切 1K / 2K / 4K / 原图，越高内存与流量越大。'
      + '改完立即生效，不用刷新。';
  }
  function cycle() {
    var idx = LEVELS.findIndex(function (l) { return l.v === cur; });
    var next = LEVELS[(idx + 1) % LEVELS.length];
    setLevel(next.v);
  }
  function setLevel(v) {
    /* 排障口（__iq.set）常传字符串 '1024'，档表里是数字，先归一化再匹配，
       否则会被当成未知值悄悄退回默认档，看着像「点了没反应」。 */
    if (typeof v === 'string' && /^\d+$/.test(v)) v = parseInt(v, 10);
    cur = LEVELS.some(function (l) { return l.v === v; }) ? v : 'fit';
    write(cur);
    var btn = document.querySelector('#moreMenu [data-act="img-quality"]');
    if (btn) paintMenuItem(btn);
    repaint();
    var h = window.__h3;
    if (h && typeof h.toast === 'function') {
      h.toast('卡片清晰度已切到「' + hit(cur).label + '」');
    }
  }

  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest && e.target.closest('[data-act="img-quality"]');
    if (t) { e.preventDefault(); cycle(); }
  }, true);

  function boot() {
    if (!observe()) { setTimeout(boot, 150); return; }
    wireHover(document.getElementById('nodeLayer'));
    ensureMenuItem();
    scan();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  /* 排障 / 自动化验收口 */
  window.__iq = {
    version: VERSION,
    get: function () { return cur; },
    set: setLevel,
    levels: function () { return LEVELS; },
    rescan: function () { scan(); },
    /* 悬停看原图的状态：给验收脚本量「指针停上去 src 是否变成原图」用 */
    hover: function () { return hoverId; },
    hovering: function (id) { hoverId = id || ''; clearTimeout(hoverT); },
  };
})();
