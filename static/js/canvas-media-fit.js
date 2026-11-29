/* canvas-media-fit.js —— 画布节点画幅自适应：竖版 / 横版按素材真实比例排，不再留黑边
 *
 * 2026-11-12 用户：「画布素材、节点需要适配竖版还是横版，自动适配，目前看竖版有很大
 * 的黑边」。
 *
 * 根因：基线的媒体框是固定横版尺寸（图片 332×220、视频 430×242），里面是
 * `object-fit:contain`（h3-canvas.css:249）——9:16 的素材塞进横框只占中间窄窄一条，
 * 上下全是被 #08080a 填满的黑边。
 *
 * 做法（不改基线，R3）：按素材真实比例反推媒体框，写进基线本来就认的 cardW / cardH
 * （h3-canvas.js:829 sized()）。框和素材同比例，contain 自然无边。
 * 比例来源，从准到粗：
 *   · 图片：img.naturalWidth / naturalHeight（卡片里放的是等比缩略图）
 *   · 视频：video.videoWidth / videoHeight → poster 首帧比例 → 节点声明的 aspectRatio
 *
 * 2026-11-29 用户：「默认支持 1:1、16:9、9:16、4:3 这种最常用的」——三档只覆盖
 * 16:9/1:1/3:4，4:3 和 9:16 被粗暴吸附到横/竖档，contain 后各留 41px 边。
 * 改为「常用比例清单」：每个档位声明一个比例，框高 = round(332 / ar)，
 * 这几种比例全部零留白；新增常用比例只改清单一行，边界自动算。
 *
 * 约束：
 *   · 只读 window.__h3.state，只写尺寸字段（cardW / cardH / w / h / fitW / fitH）；
 *   · 尺寸由「规范」定死：宽度一律 332、高度只允许常用比例清单派生的那几档，
 *     用户不能再手拖右下角缩放柄（2026-11-15 用户要求，柄已 display:none）；
 *   · 无素材的占位卡 / 音频 / 文本节点不动；
 *   · x/y 不动：尺寸变化不替用户搬节点，宁可让他自己整理。
 */
(function () {
  'use strict';

  /* ---------------- 尺寸规范（唯一口径，别处只能读这里） ----------------
     宽度恒 332（贴合基线 364 排版栅格）。高度不是自由比例，而是「常用比例清单」
     派生的档位——2026-11-15 要框框整齐，2026-11-29 要常用比例零留白，两者靠这份
     清单同时满足：只有清单里的比例才是档，档高由 332/ar 算出，contain 自然无边。

       · 卡片宽：一律 332（图片 / 视频 / 音频 / 空占位都同宽）
       · 媒体框高：按素材真实比例就近吸附到清单里最近的一档
       · 音频卡：332 × 168（播放条固定高）；空占位：332 × 187
       · 非清单比例落到最近档后仍会残边，由 h3-canvas.js 的同图模糊铺底兜住观感
       · 右下角缩放柄已在 h3-canvas.css 里 display:none，手动尺寸这条路径彻底关闭 */
  var SPEC = {
    w: 332,
    audio: { w: 332, h: 168 },
    empty: { w: 332, h: 187 }
  };

  /* 常用比例档位（唯一口径，按 ar 降序）。只声明比例，不写高度：
     h = round(332 / ar) 由 specBox 现算，边界相邻几何平均自动算。 */
  // hardcode-ok: 这份清单本身就是数据层的尺寸档位表，不是模型/工具清单写进代码；新增比例只改这里。
  var RATIOS = [
    { id: 'wide', ar: 16 / 9 },     // 332×187
    { id: 'four3', ar: 4 / 3 },     // 332×249
    { id: 'square', ar: 1 },        // 332×332
    { id: 'three4', ar: 3 / 4 },    // 332×443
    { id: 'nine16', ar: 9 / 16 }    // 332×590
  ];
  var HEAD = 24;       // 基线：节点整框 = 媒体高 + 标题栏 24
  var GAP = 28;        // 同列节点下推时保留的缝隙（与基线 tidyLayout 的 272-244 一致）

  var posterRatio = new Map();    // poster url -> 比例（0 表示读不到，别重复请求）
  var watched = new WeakSet();    // 已挂过 load 监听的 img
  var scanTimer = 0, saveTimer = 0;

  function h3() { return window.__h3 || null; }
  function state() { var h = h3(); return (h && h.state) || null; }

  function nodeById(id) {
    var h = h3();
    if (h && h.nodeById) return h.nodeById(id);
    var list = (state() && state().nodes) || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      try { h3() && h3().scheduleSave && h3().scheduleSave(); } catch (e) { }
    }, 600);
  }

  /* --------------------------- 比例 → 框尺寸 --------------------------- */

  /* 比例 → 规范档位。按相邻两档比例的几何平均做分界，遍历清单取第一档命中；
     档高 = round(宽 / 该档比例)，所以命中档的图片 contain 后零留白。
     这里没有任何「按具体比例写死分支」：新增/删档只改 RATIOS。 */
  function specBox(ar) {
    if (!(ar > 0.2 && ar < 5)) return { w: SPEC.w, h: SPEC.empty.h, id: 'empty' };
    for (var i = 0; i < RATIOS.length - 1; i++) {
      var mid = Math.sqrt(RATIOS[i].ar * RATIOS[i + 1].ar);
      if (ar > mid) return ratioBox(RATIOS[i]);
    }
    return ratioBox(RATIOS[RATIOS.length - 1]);
  }

  function ratioBox(r) {
    return { w: SPEC.w, h: Math.round(SPEC.w / r.ar), id: r.id, ar: r.ar };
  }

  /* 别的补丁层（canvas-media-tools 的派生卡）要算卡片尺寸时读这里，别再自己乘一遍 */
  window.__nodeSpec = {
    spec: SPEC,
    ratios: RATIOS,                 // 常用比例清单（唯一口径），用例可读它验证零留白
    box: specBox,
    card: function (kind) {
      if (kind === 'audio') return { w: SPEC.audio.w, h: SPEC.audio.h };
      return { w: SPEC.w, h: SPEC.empty.h };
    }
  };

  /* 已经等于规范值就不动它，省一次重排 */
  function inSpec(n, box) {
    return (Number(n.cardW) || 0) === box.w && (Number(n.cardH) || 0) === box.h;
  }

  function ratioOf(media, kind, n) {
    var img = media.querySelector('img');
    var vid = media.querySelector('video');

    if (kind === 'image') {
      if (!img) return 0;
      if (img.naturalWidth && img.naturalHeight) return img.naturalWidth / img.naturalHeight;
      // loading="lazy"：还没解码的图等 load 事件再扫一次
      if (!watched.has(img)) { watched.add(img); img.addEventListener('load', kick); }
      return 0;
    }

    if (vid) {
      if (vid.videoWidth && vid.videoHeight) return vid.videoWidth / vid.videoHeight;
      // 卡片封面（preload="none" 时 video 本身不读 metadata，但 poster 首帧一定在）
      var poster = vid.getAttribute('poster') || '';
      if (poster) {
        if (posterRatio.has(poster)) {
          var hit = posterRatio.get(poster);
          if (hit) return hit;
        } else {
          posterRatio.set(poster, 0);         // 占位，避免并发重复请求
          var probe = new Image();
          probe.onload = function () {
            var r = probe.naturalWidth && probe.naturalHeight
              ? probe.naturalWidth / probe.naturalHeight : 0;
            posterRatio.set(poster, r);
            if (r) kick();
          };
          probe.onerror = function () { posterRatio.set(poster, 0); };
          probe.src = poster;
        }
      }
    }

    // 兜底：生成节点自己声明的画幅（素材视频没有这个字段，靠 poster）
    var decl = String(n.aspectRatio
      || (n.segments && n.segments[0] && n.segments[0].aspectRatio) || '');
    var m = decl.match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
    if (m) return Number(m[1]) / Number(m[2]);
    return 0;
  }

  /* ------------------------------ 扫描 ------------------------------ */

  function collect() {
    var out = [];
    if (!state()) return out;
    var layer = document.getElementById('nodeLayer');
    if (!layer) return out;

    var els = layer.querySelectorAll('.h3-node');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var n = nodeById(el.dataset.id);
      if (!n) continue;

      var media = el.querySelector('.h3-media');
      if (!media) continue;

      /* 音频卡：播放条尺寸固定，不参与比例吸附 */
      if (media.classList.contains('h3-audio')) {
        var abox = window.__nodeSpec.card('audio');
        if (!inSpec(n, abox)) out.push({ n: n, media: media, box: abox });
        continue;
      }

      var isVideo = !!media.querySelector('video');
      var hasMedia = isVideo || !!media.querySelector('img');
      var kind = isVideo ? 'video' : 'image';
      /* 没有素材的空占位卡也纳入规范：统一 332×187，不能留基线那一套默认值 */
      var ar = hasMedia ? ratioOf(media, kind, n) : 0;
      var box = specBox(ar);

      if (inSpec(n, box)) { n.fitW = box.w; n.fitH = box.h; continue; }
      out.push({ n: n, media: media, box: box });
    }
    return out;
  }

  function boxOf(n) {
    var w = Math.max(Number(n.w) || 0, Number(n.cardW) || 0, 160);
    var h = Math.max(Number(n.h) || 0, (Number(n.cardH) || 0) + HEAD, 100);
    return { n: n, x: Number(n.x) || 0, y: Number(n.y) || 0, w: w, h: h };
  }

  /* 适配后卡片变高（横版则变矮），基线的整理是固定 364×272 网格，竖版会压住下一张。
     这里只做「同列下推」：按 y 从下往上扫，和上方任意一张卡相交就往下让 ——
     不改 x（用户的列布局原样保留），不相交的卡一个像素都不动。 */
  function settle() {
    var s = state();
    var layer = document.getElementById('nodeLayer');
    if (!s || !layer) return false;

    // 只在画布上真的显示着的节点（被生成节点吞掉的 output 不参与，否则会推出空洞）
    var list = (s.nodes || []).filter(function (n) {
      return n && document.getElementById('n_' + n.id);
    });
    var boxes = list.map(boxOf).sort(function (a, b) { return a.y - b.y; });

    var moved = false;
    for (var i = 1; i < boxes.length; i++) {
      var cur = boxes[i];
      for (var k = 0; k < i; k++) {
        var up = boxes[k];
        if (cur.x >= up.x + up.w - 2 || up.x >= cur.x + cur.w - 2) continue;   // 不同列
        var bottom = up.y + up.h + GAP;
        if (cur.y < bottom - 0.5) { cur.y = bottom; cur.n.y = bottom; moved = true; }
      }
    }
    if (!moved) return false;
    for (var j = 0; j < boxes.length; j++) {
      var b = boxes[j];
      var el = document.getElementById('n_' + b.n.id);
      if (el) el.style.transform = 'translate3d(' + Number(b.n.x || 0) + 'px,' + Number(b.n.y || 0) + 'px,0)';
    }
    return true;
  }

  function scan() {
    var items = collect();
    if (!items.length) return;
    for (var i = 0; i < items.length; i++) {
      var n = items[i].n, box = items[i].box;
      n.cardW = box.w;
      n.cardH = box.h;
      n.w = box.w;                 // 排版器与连线端点读的是整框（含 24 标题栏）
      n.h = box.h + HEAD;
      n.fitW = box.w;
      n.fitH = box.h;
      delete n.fitForce;
      delete n.fitManual;          // 旧画布遗留的手调标记，规范接管后不再有任何豁免
      items[i].media.style.width = box.w + 'px';
      items[i].media.style.height = box.h + 'px';
    }
    settle();
    try { h3() && h3().renderWires && h3().renderWires(); } catch (e) { }
    saveSoon();
  }

  function kick() { scheduleScan(120); }
  function scheduleScan(ms) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, ms || 120);
  }

  /* ------------------- 手动缩放：已关闭（规范接管尺寸） -------------------
     以前这里靠 pointerdown/up 记 fitManual，让用户拖过的节点免于自动适配。
     2026-11-15 用户要求「节点框不允许再自定义大小」，缩放柄在 h3-canvas.css 里
     已 display:none（display:none 不参与命中测试，基线那段 data-resize 分支
     永远进不去），所以这层保护连同「双击恢复」一起删掉——留着就是死代码，
     而且会让旧画布上带 fitManual 的节点永久逃出规范。 */

  /* ------------------------------ 触发 ------------------------------ */

  function observe() {
    var layer = document.getElementById('nodeLayer');
    if (!layer) return false;
    if (window.MutationObserver) {
      new MutationObserver(function (list) {
        for (var i = 0; i < list.length; i++) {
          var t = list[i];
          if (t.type === 'attributes' && t.attributeName !== 'src' && t.attributeName !== 'poster') continue;
          kick();
          return;
        }
      }).observe(layer, {
        childList: true, subtree: true,
        attributes: true, attributeFilter: ['src', 'poster']
      });
    }
    // 图片解码完 / 视频读到头，都会走到这里（load 不冒泡，捕获阶段能拿到）
    document.addEventListener('load', kick, true);
    document.addEventListener('loadedmetadata', kick, true);
    return true;
  }

  function boot() {
    if (!observe()) { setTimeout(boot, 150); return; }
    scheduleScan(80);
    // 兜底：懒加载图片进视口、脚本晚于首帧建节点，靠低频扫描补上（页面隐藏不扫）
    setInterval(function () { if (!document.hidden) scan(); }, 2500);
  }

  window.__mf = {
    scan: scan,
    box: specBox,                   // 排障 / 用例：素材比例 → 规范档位框
    spec: SPEC,                     // 尺寸规范表（唯一口径）
    rescan: function () { scheduleScan(30); },
    /* 恢复自动适配：__mf.auto() 全量 / __mf.auto('n_xxx') 单个 */
    auto: function (id) {
      var s = state();
      var list = id ? [nodeById(id)] : ((s && s.nodes) || []);
      for (var i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        delete list[i].fitManual; delete list[i].fitW; delete list[i].fitH;
        list[i].fitForce = 1;
      }
      scheduleScan(30);
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
