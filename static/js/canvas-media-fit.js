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
 * 改为「常用比例清单」：每个档位声明一个比例，档内零留白；新增常用比例只改清单一行，
 * 边界自动算。
 *
 * 2026-12-09 用户：「横版和竖版差异太大了」（截图：横 332×187、竖 332×590）。
 * 根因不是吸附错，而是「宽恒 332 + 保持真实比例」这条口径本身：高度 = 332/ar，
 * 9:16 天然就是 16:9 的 3.16 倍高，只压高度会让图片变形或重新露边。
 * 改成「统一最大边 332」：横竖共用 332×332 外接框，素材按原始比例内接——
 * 横版仍是 332×187，3:4 变 249×332，9:16 变 187×332。高度比 3.16→1.78，
 * 横竖极值面积相等，仍在基线 364 栅格内，零留白口径不动。
 *
 * 约束：
 *   · 只读 window.__h3.state，只写尺寸字段（cardW / cardH / w / h / fitW / fitH）
 *     与节点 DOM 的 width（标题栏要跟卡片同宽，否则窄卡的长标题会压到右列）；
 *   · 尺寸由「规范」定死：最大边与比例清单各只有一份，用户不能再手拖缩放柄
 *     （2026-11-15 用户要求，柄已 display:none）；
 *   · 无素材的占位卡 / 音频 / 文本节点不动；
 *   · x/y 不动：尺寸变化不替用户搬节点，宁可让他自己整理。
 */
(function () {
  'use strict';

  /* ---------------- 尺寸规范（唯一口径，别处只能读这里） ----------------
     横竖共用同一个 332×332 外接框（贴合基线 364 排版栅格）。素材按原始比例内接：
     长边 = 332，短边 = round(332 / (长边/短边))，所以横版/方图/竖版都在同一方框里，
     contain 自然无边。2026-11-15 要框框整齐、11-29 要常用比例零留白、12-09 要横竖
     差异别太大，三者靠这份清单同时满足——只有清单里的比例才是档。

       · 媒体框：长边恒 332，另一边按档位比例派生（横版 332×187 / 竖版 187×332）
       · 音频卡：332 × 168（播放条固定高）；空占位：332 × 187
       · 非清单比例落到最近档后仍会残边，由 h3-canvas.js 的同图模糊铺底兜住观感
       · 右下角缩放柄已在 h3-canvas.css 里 display:none，手动尺寸这条路径彻底关闭 */
  /* 两档密度（2026-12-11 用户：「上面的适配最好有个紧凑模式，避免用户资料乱放，
     页面很难聚焦」）。**只有「最大边」这一个数字不同** —— 比例清单、吸附算法、
     零留白口径全部共用，所以切换不会让某张卡变形，只是整体缩/放一档。
     音频卡与空占位的第二边按同一比例派生，避免紧凑档里播放条被挤扁。 */
  var DENSITY = {
    normal: { id: 'normal', label: '舒展', max: 332 },
    tight: { id: 'tight', label: '紧凑', max: 220 }
  };
  var DENSITY_KEY = 'tingyin.canvasDensity.v1';
  var density = 'normal';
  var BASE = { max: 332, audioH: 168, emptyH: 187 };   // 派生基准（= 舒展档原值）
  var MAX = BASE.max;
  var SPEC = {
    max: MAX,                       // 统一外接框边长（横竖共用）
    w: MAX,                         // 兼容旧读法：横版宽度 = 最大边
    audio: { w: MAX, h: BASE.audioH },
    empty: { w: MAX, h: BASE.emptyH }
  };

  function applyMax(max) {
    SPEC.max = max;
    SPEC.w = max;
    SPEC.audio = { w: max, h: Math.round(max * BASE.audioH / BASE.max) };
    SPEC.empty = { w: max, h: Math.round(max * BASE.emptyH / BASE.max) };
  }

  /* 常用比例档位（唯一口径，按 ar 降序）。只声明比例，不写尺寸：
     内接框由 ratioBox 按 SPEC.max 现算，边界相邻几何平均自动算。 */
  // hardcode-ok: 这份清单本身就是数据层的尺寸档位表，不是模型/工具清单写进代码；新增比例只改这里。
  var RATIOS = [
    { id: 'wide', ar: 16 / 9 },     // 332×187
    { id: 'four3', ar: 4 / 3 },     // 332×249
    { id: 'square', ar: 1 },        // 332×332
    { id: 'three4', ar: 3 / 4 },    // 249×332
    { id: 'nine16', ar: 9 / 16 }    // 187×332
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
     档内按原始比例内接 332×332 方框，所以命中档的图片 contain 后零留白。
     这里没有任何「按具体比例写死分支」：新增/删档只改 RATIOS。 */
  function specBox(ar) {
    if (!(ar > 0.2 && ar < 5)) return { w: SPEC.w, h: SPEC.empty.h, id: 'empty' };
    for (var i = 0; i < RATIOS.length - 1; i++) {
      var mid = Math.sqrt(RATIOS[i].ar * RATIOS[i + 1].ar);
      if (ar > mid) return ratioBox(RATIOS[i]);
    }
    return ratioBox(RATIOS[RATIOS.length - 1]);
  }

  /* 长边贴 SPEC.max，短边由档位比例派生。横竖走同一条公式，不按「横版/竖版」
     各写一套——新增 21:9 这类超宽档也自动落框。 */
  function ratioBox(r) {
    var longSide = SPEC.max;
    var shortSide = Math.round(longSide / Math.max(r.ar, 1 / r.ar));
    return {
      w: r.ar >= 1 ? longSide : shortSide,
      h: r.ar >= 1 ? shortSide : longSide,
      id: r.id, ar: r.ar
    };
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

  /* 节点声明的画幅：比例选的是 3:4，卡片就该先是 3:4，而不是等出图以后才跟着产物变。
     2026-12-11 用户：「如果选择了比例，这个节点也要随着变，避免生成过程还是有点问题」
     —— 上一版只在有产物时按产物像素定框，参数写 3:4、卡片还是上一版 1:1 的方框，
     两处对不上，生成过程中看着像比例没生效。

     只认能解析成 `a:b` 的值：`原图` / `自动` / `auto` 这类没有固定形状（编辑模型
     要跟底图走），交给素材真实比例。素材节点（nodeKind != 'gen'）没有声明，不读。 */
  function declaredRatio(n) {
    if (!n || (n.nodeKind && String(n.nodeKind) !== 'gen')) return 0;
    var raw = (n.customParams && n.customParams.aspect_ratio)
      || (n.segments && n.segments[0] && n.segments[0].aspectRatio)
      || n.aspectRatio || '';
    var m = String(raw).split(' ')[0].match(/^(\d+(?:\.\d+)?)\s*[:\/]\s*(\d+(?:\.\d+)?)$/);
    if (!m) return 0;
    var a = Number(m[1]), b = Number(m[2]);
    return (a > 0 && b > 0) ? a / b : 0;
  }

  function ratioOf(media, kind, n) {
    var img = media.querySelector('img');
    var vid = media.querySelector('video');

    if (kind === 'image') {
      /* 声明的画幅优先于产物像素：用户刚把比例从 1:1 改成 3:4、产物还是上一版，
         卡片要先长成 3:4，生成完再按新产物（同比例）落定。 */
      var want = declaredRatio(n);
      if (want) return want;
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
      /* 声明了比例就按声明摆框（空占位卡也一样：还没出图时也要看得出这一镜是竖的）；
         没声明（素材卡 / 「原图」）才按素材真实像素——见 declaredRatio。
         有素材但还没解码出比例时别塌回空占位档——那会把已存好的竖卡瞬间
         拉成 332×187，图没到就先在右边露出一条浅色带；等 load 再按真比例吸附。 */
      var ar = hasMedia ? ratioOf(media, kind, n) : declaredRatio(n);
      var box = (hasMedia && !ar && Number(n.cardW) > 0 && Number(n.cardH) > 0)
        ? { w: Number(n.cardW), h: Number(n.cardH), id: 'pending', ar: 0 }
        : specBox(ar);

      if (inSpec(n, box)) { n.fitW = box.w; n.fitH = box.h; continue; }
      out.push({ n: n, media: media, box: box });
    }
    return out;
  }

  /* 卡片整框 = 宽 ×（媒体高 + 标题栏）：基线绘制只认 cardW/cardH（h3-canvas.js
     的 rectOf → cardSize），n.w/n.h 根本不参与绘制。排版类补丁层要按「看得见的
     大小」算行列，必须读这一份 —— 2026-12-10 用户「排版里面对竖版支持不太好」：
     排模板拿 332×220 的框去摆 249×356 的竖卡，行距少 136px，每张都压住下一张。 */
  function cardBox(n) {
    var w = Number(n && n.cardW), h = Number(n && n.cardH);
    if (!(w > 0)) w = Number(n && n.w) > 0 ? Number(n.w) : SPEC.w;
    if (!(h > 0)) h = Number(n && n.h) > 0 ? Number(n.h) - HEAD : SPEC.empty.h;
    return { w: Math.round(w), h: Math.round(h) + HEAD };
  }

  function boxOf(n) {
    var b = cardBox(n);
    return { n: n, x: Number(n.x) || 0, y: Number(n.y) || 0, w: b.w, h: b.h };
  }

  /* 标题栏装饰必须在每次 scan 都跑：inSpec() 命中时 collect 会跳过该节点，
     若把宽度/窄卡标记写在那个分支里，旧画布迁移一次后就再也不打标记了。 */
  function decorate() {
    var layer = document.getElementById('nodeLayer');
    if (!layer || !layer.querySelectorAll) return;
    var els = layer.querySelectorAll('.h3-node');
    for (var i = 0; i < els.length; i++) {
      var el = els[i], n = nodeById(el.dataset.id);
      var w = n && Number(n.cardW), h = n && Number(n.cardH);
      if (!(w > 0 && h > 0)) continue;
      var wantW = w + 'px';
      /* 同值不写：style 属性每写一次都要重算样式，475 张卡 × 每 2.5 秒一轮
         的兜底扫描 = 上千次无意义写入（实测静止 3 秒 3147 次 class/style 变更、
         单帧 100ms）。值没变就让浏览器自己跳过。 */
      if (el.style.width !== wantW) el.style.width = wantW;
      /* toggle(name, force) 在结果没变时仍会重写 class 属性（Chrome 实测），
         兜底扫描每轮跑一遍就是成百上千次空写 —— 先判断再写，幂等即零写入。 */
      var narrow = w < h;
      if (el.classList.contains('h3-narrow') !== narrow) el.classList.toggle('h3-narrow', narrow);
      /* 图片解码前同图铺底可能比 contain 主体先到，右边会露出一条浅色框底。
         标成 loading 让补丁 CSS 只留一种底色；load/loadedmetadata 会再扫一次清掉。
         preload="none" 的视频永远不会走到 readyState>=2，按原判据会 235 张卡
         恒挂 loading（常态不闪，但任何一次重扫都是一批 class 写入）——
         它本来就不打算加载，不算「等待中」。 */
      var mediaBox = el.querySelector('.h3-media');
      if (mediaBox) {
        var im = mediaBox.querySelector('img');
        var vd = mediaBox.querySelector('video');
        var waiting = im ? !(im.complete && im.naturalWidth > 0)
                     : vd ? (vd.getAttribute('preload') !== 'none' && vd.readyState < 2) : false;
        if (mediaBox.classList.contains('h3-media-loading') !== waiting) {
          mediaBox.classList.toggle('h3-media-loading', waiting);
        }
      }
      /* 窄卡隐藏时间角标只是不占位置，信息不能丢：整段时间挪到标题栏 hover */
      var head = el.querySelector('.h3-node-head');
      if (!head) continue;
      if (w < h) {
        var t = head.querySelector('.nt-time');
        if (t) head.title = t.title || t.textContent || '';
      } else if (head.title) {
        head.title = '';
      }
    }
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
    decorate();
    /* 尺寸已符合规范时不用重排/重画/落盘，但 decorate 仍要跑：DOM 每次 render 都是新的 */
    if (!items.length) return;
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

  /* --------------------------- 密度两档 ---------------------------
     入口在顶栏缩放簇旁边（`.h3-zoom` 里 append，基线 h3.html 一字不改 — R3）：
     「看得多大」与「一屏放多少」是同一件事，放一起才找得到。
     偏好存 localStorage，与画布无关：换画布、刷新页面都沿用同一档。
     CSS 打一个 body class（`h3-density-tight`），紧凑档的标题栏字号 / 角标由补丁层收，
     基线样式不动。 */
  function paintToggle() {
    var b = document.getElementById('btnDensity');
    if (!b) return;
    var tight = density === 'tight';
    b.classList.toggle('on', tight);
    b.setAttribute('aria-pressed', tight ? 'true' : 'false');
    b.title = tight
      ? '紧凑模式：节点卡最大边 ' + DENSITY.tight.max + 'px（点一下恢复 ' + DENSITY.normal.max + 'px）'
      : '紧凑模式：点一下把节点卡缩到最大边 ' + DENSITY.tight.max + 'px，一屏放更多';
    b.setAttribute('aria-label', b.title);
    /* 紧凑档的 CSS 收口挂在 #h3app（页面根容器）上，别挂 body：各页根容器不一定同 id */
    var root = document.getElementById('h3app') || document.body;
    if (root && root.classList) root.classList.toggle('h3-density-tight', tight);
  }

  function setDensity(id) {
    var d = DENSITY[id] || DENSITY.normal;
    density = d.id;
    applyMax(d.max);
    try { localStorage.setItem(DENSITY_KEY, d.id); } catch (e) { }
    paintToggle();
    /* 全量重扫：inSpec() 失配的节点会落进新档；高度变了要重排同列、重画连线 */
    kick();
    try { h3() && h3().renderWires && h3().renderWires(); } catch (e) { }
  }

  function toggleDensity() {
    setDensity(density === 'tight' ? 'normal' : 'tight');
  }

  function mountToggle() {
    if (!document.querySelector) return false;
    if (document.getElementById('btnDensity')) { paintToggle(); return true; }
    var zoom = document.querySelector('.h3-zoom');
    if (!zoom) return false;
    var b = document.createElement('button');
    b.type = 'button';
    b.id = 'btnDensity';
    b.className = 'h3-icon-btn h3-density';
    /* 图标：四个小方块 = 「一屏摆更多」；紧凑档用实心，舒展档描边（CSS .on） */
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">'
      + '<rect x="4" y="4" width="6.4" height="6.4" rx="1.4"/>'
      + '<rect x="13.6" y="4" width="6.4" height="6.4" rx="1.4"/>'
      + '<rect x="4" y="13.6" width="6.4" height="6.4" rx="1.4"/>'
      + '<rect x="13.6" y="13.6" width="6.4" height="6.4" rx="1.4"/></svg>';
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      e.preventDefault();
      toggleDensity();
    });
    zoom.appendChild(b);
    paintToggle();
    return true;
  }

  function boot() {
    if (!observe()) { setTimeout(boot, 150); return; }
    try {
      var saved = localStorage.getItem(DENSITY_KEY);
      if (saved && DENSITY[saved]) { density = saved; applyMax(DENSITY[saved].max); }
    } catch (e) { }
    mountToggle();
    /* 顶栏可能比画布晚挂载：一次没找到就低频重试，别把入口丢了 */
    if (!document.getElementById('btnDensity')) {
      var tries = 0;
      var t = setInterval(function () {
        if (mountToggle() || ++tries > 40) clearInterval(t);
      }, 300);
    }
    scheduleScan(80);
    // 兜底：懒加载图片进视口、脚本晚于首帧建节点，靠低频扫描补上（页面隐藏不扫）
    // 2.5s → 8s：load / loadedmetadata 的捕获监听已经覆盖「图到了」的绝大多数场景，
    // 这条只兜「没有任何事件」的漏网节点。475 节点画布上每轮要遍历 + 读样式，
    // 频率降下来对首屏后长时间挂着的画布更友好（实测静止时的周期性卡顿就来自它）。
    setInterval(function () { if (!document.hidden) scan(); }, 8000);
  }

  window.__mf = {
    scan: scan,
    box: specBox,                   // 排障 / 用例：素材比例 → 规范档位框
    spec: SPEC,                     // 尺寸规范表（唯一口径）
    /* 卡片整框（宽 × 整框高）：排版模板 / 派生落位算行列只读这一份，别读 n.w/n.h */
    cardBox: cardBox,
    rescan: function () { scheduleScan(30); },
    /* 密度两档：读/写都只走这一个入口（别处别改 SPEC.max）。写完全量重扫一次，
       已有节点靠 inSpec() 失配自动落回新档；x/y 一个像素都不动（见文件头约束）。 */
    density: function () { return density; },
    setDensity: setDensity,
    densityTable: DENSITY,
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
