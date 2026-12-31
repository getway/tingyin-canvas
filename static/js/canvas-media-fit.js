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
 *
 * 2026-12-12 用户：「如果出了产物，务必按照产物实际尺寸。中途修改尺寸只要还没生成
 * 结果都不算数」—— 比例来源定序为「有产物 → 产物像素；没产物 → 节点声明」。
 * 上一版让声明优先，改参数卡的比例会在旧产物上立刻改框，与画布上那张图不符。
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
  /* 竖卡（媒体高 > 宽）的标题栏由 canvas-node-time.js 打 .nt-tall 换成两行
     （标题一行 + 时间一行，见 canvas-node-time.css），实测 38px。整框口径必须跟着它走，
     否则排版模板按 24 算、实际画 38 —— 每张竖卡少留 14px，行与行就压上了。 */
  var HEAD_TALL = 38;

  /* 标题栏高度：节点在页面上就量真的（竖卡有角标 38 / 没角标 24，别猜错），
     量不到（还没渲染 / 单测没有 DOM）才按形状估：竖卡 38、横卡 24。 */
  function headOf(n, w, h) {
    var el = n && n.id ? document.getElementById('n_' + n.id) : null;
    var head = el && el.querySelector(':scope > .h3-node-head');
    if (head && head.offsetHeight > 0) return head.offsetHeight;
    return (Number(h) > 0 && Number(w) > 0 && Number(h) > Number(w)) ? HEAD_TALL : HEAD;
  }
  var GAP = 28;        // 同列节点下推时保留的缝隙（与基线 tidyLayout 的 272-244 一致）

  var posterSize = new Map();     // poster url -> 封面像素（0 表示请求中或读不到）
  var watched = new WeakSet();    // 已挂过 load 监听的 img
  /* 起跑那一刻锁住的画幅：节点 id -> 比例。**只在这次生成期间有效**（不落盘、
     不进节点字段），出产物按产物像素、失败/取消就丢掉，回到卡片预览。 */
  var runAspect = {};
  var scanTimer = 0, saveTimer = 0;

  function h3() { return window.__h3 || null; }
  function state() { var h = h3(); return (h && h.state) || null; }

  /* 这个节点现在是不是正在生成（`state.running` 是基线唯一的「在跑」口径，
     本地模板与接入的模型都走它，不是另立一份）。 */
  function runningOf(id) {
    var st = state();
    return !!(st && st.running && st.running[id]);
  }

  function nodeById(id) {
    var h = h3();
    if (h && h.nodeById) return h.nodeById(id);
    var list = (state() && state().nodes) || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  /* 长视频卡自带的底部操作条高度（由 canvas-longform.js 声明，非长视频节点为 0）。
     规范框只算媒体区，写到 cardH 时要加回这一份：否则每轮扫描都把长视频卡压回
     187，媒体区只剩 cardH - 脚注 一条缝（2026-12-20 拖动节点时复现）。 */
  function footH(n) {
    try {
      var lf = window.__longform;
      return (lf && typeof lf.footH === 'function') ? (Number(lf.footH(n)) || 0) : 0;
    } catch (e) { return 0; }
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
    },
    /* 这一镜「该长什么形状」的唯一读法（有产物时由 ratioOf 读像素，不走这里）：
       正在跑 → 这次提交的画幅；否则 → 卡片声明的。0 = 没有可用的形状。 */
    ratio: function (n) { return runRatio(n) || declaredRatio(n); }
  };

  /* 已经等于规范值就不动它，省一次重排（长视频卡：cardH = 媒体高 + 底部操作条高） */
  function inSpec(n, box) {
    return (Number(n.cardW) || 0) === box.w &&
      (Number(n.cardH) || 0) === box.h + footH(n);
  }

  /* 节点声明的画幅：**只在还没有产物时**用它（空占位卡要先摆出这一镜的形状）。
     有产物一律按产物像素 —— 2026-12-12 用户：「如果出了产物，务必按照产物实际尺寸。
     中途修改尺寸只要还没生成结果都不算数」：改参数卡的比例，在结果出来之前不许动
     已经摆在画布上的那张卡的框。

     只认能解析成 `a:b` 的值：`原图` / `自动` / `auto` 这类没有固定形状（编辑模型
     要跟底图走），交给素材真实比例。素材节点（nodeKind != 'gen'）没有声明，不读。

     尺寸卡型模型（外部 API 用 `resolution` 一个值装「比例 + 清晰度」）的画幅**只写在
     卡片那一档里**，`customParams.aspect_ratio` 与 `n.aspectRatio` 都是别的模型/模板
     留下的（2026-12-12 现场：卡片 9:16、出图 941×1672，卡片框还是 16:9 的大横框，
     人像被塞在中间两条模糊边里）。空卡先问卡片那一份（`__cmm.size` 只对这类模型报
     比例，本地模板返回空）。 */
  function declaredRatio(n) {
    if (!n || (n.nodeKind && String(n.nodeKind) !== 'gen')) return 0;
    var card = '';
    try {
      var size = (window.__cmm && window.__cmm.size) ? window.__cmm.size(n) : null;
      if (size && size.aspect) card = String(size.aspect);
    } catch (err) { /* 补丁层没装（老页面）：按下面的旧口径走 */ }
    var raw = card
      || (n.customParams && n.customParams.aspect_ratio)
      || (n.segments && n.segments[0] && n.segments[0].aspectRatio)
      || n.aspectRatio || '';
    var m = String(raw).split(' ')[0].match(/^(\d+(?:\.\d+)?)\s*[:\/]\s*(\d+(?:\.\d+)?)$/);
    if (!m) return 0;
    var a = Number(m[1]), b = Number(m[2]);
    return (a > 0 && b > 0) ? a / b : 0;
  }

  /* 比例文本的常见档（角标只有几十像素宽，约分出来的长串「941:1672」读不了） */
  // hardcode-ok: 画幅标签的常见档位表，不是模型/厂商清单。
  var RATIO_LABELS = [
    ['21:9', 21 / 9], ['16:9', 16 / 9], ['16:10', 16 / 10], ['3:2', 3 / 2],
    ['4:3', 4 / 3], ['5:4', 5 / 4], ['1:1', 1], ['4:5', 4 / 5],
    ['3:4', 3 / 4], ['2:3', 2 / 3], ['9:16', 9 / 16], ['9:21', 9 / 21]
  ];

  /* 宽高 → 角标比例文本：能约分的（720×1280 → 9:16）直接约；约出来数字太长
     （941×1672）按对数容差 2% 吸附到常见档，吸附不上才保留约分结果。 */
  function ratioLabel(w, h) {
    w = Number(w); h = Number(h);
    if (!(w > 0 && h > 0)) return '';
    var a = w, b = h;
    while (b) { var t = a % b; a = b; b = t; }
    var sw = Math.round(w / a), sh = Math.round(h / a);
    if (sw <= 32 && sh <= 32) return sw + ':' + sh;
    var ar = w / h, best = '', gap = 1e9;
    for (var i = 0; i < RATIO_LABELS.length; i++) {
      var d = Math.abs(Math.log(ar / RATIO_LABELS[i][1]));
      if (d < gap) { gap = d; best = RATIO_LABELS[i][0]; }
    }
    return (gap <= 0.02 && best) ? best : sw + ':' + sh;
  }

  /* 卡片「画幅」角标该写什么（视频卡用）。基线左上角是 aspectOf(n)：
     seg.aspectRatio || n.aspectRatio || '16:9' —— 两处会偏：
       · 声明式模型（豆包等）选的比例只写 customParams.aspect_ratio、不回写节点比例，
         角标就停在画布上次的 16:9（真实产物 720×1280 竖版，2026-12-19 现场）；
       · 放大 / 插帧这类派生视频节点没有比例字段，兜底成 16:9（真实 1440×2560）。
     口径与比例框同一顺序：有产物像素按像素，没有才按声明（__cmm.size → decl →
     customParams → seg → n）。只返回文本，不改数据。 */
  function declaredLabel(n) {
    var raw = '';
    try {
      var size = (window.__cmm && window.__cmm.size) ? window.__cmm.size(n) : null;
      if (size && size.aspect) raw = String(size.aspect);
    } catch (err) { /* 补丁层没装：按下面的旧口径走 */ }
    if (!raw) {
      try {
        var d = (window.__cmm && window.__cmm.decl) ? window.__cmm.decl(n) : null;
        if (d && d.ratio) raw = String(d.ratio);
      } catch (err2) { }
    }
    if (!raw) raw = (n.customParams && n.customParams.aspect_ratio) || '';
    if (!raw && n.segments && n.segments[0]) raw = n.segments[0].aspectRatio || '';
    if (!raw) raw = n.aspectRatio || '';
    var m = String(raw).split(/[\s(]/)[0].match(/^(\d+(?:\.\d+)?)\s*[:\/]\s*(\d+(?:\.\d+)?)$/);
    return m ? (m[1] + ':' + m[2]) : '';
  }

  /* 基线 stampImageSizes 已按素材 URL 取过原始尺寸，复用右上角像素值。 */
  function stampedPixels(mediaBox) {
    var sz = mediaBox.querySelector('.h3-tag.tr[data-size]');
    var mm = sz && String(sz.textContent || '').match(/(\d+)\s*[×xX]\s*(\d+)/);
    return mm && +mm[1] && +mm[2] ? { w: +mm[1], h: +mm[2] } : null;
  }

  /* 视频卡左上角比例角标校正。只动「文本本身是比例」的卡：音频卡角标写「音频」，
     图片卡没有左上角标，都不会命中。同值不写（decorate 每轮扫描，空写会引发重排）。 */
  function syncRatioTag(n, mediaBox) {
    var tag = mediaBox.querySelector('.h3-tag.tl');
    if (!tag) return;
    var cur = String(tag.textContent || '').trim();
    if (!/^\d+(?:\.\d+)?\s*:\s*\d+(?:\.\d+)?$/.test(cur) && cur !== '自动' && cur !== '原图') return;
    var want = '';
    var vd = prodMedia(mediaBox, 'video');
    if (vd && vd.videoWidth && vd.videoHeight) {
      want = ratioLabel(vd.videoWidth, vd.videoHeight);
    }
    if (!want) {
      /* 基线自己在右上角把真实像素填进 data-size（「720 × 1280」）：同一份像素的
         比例，比声明值更可信（poster 未解码、video 还没读头时也能立刻对上） */
      var pixels = stampedPixels(mediaBox);
      if (pixels) want = ratioLabel(pixels.w, pixels.h);
    }
    if (!want) want = declaredLabel(n);
    if (want && want !== cur) tag.textContent = want;
  }

  /* 这一镜正在跑的时候，框锁在「这次提交的画幅」上，不跟卡片后续改动走。
     2026-12-12 用户：「出了产物或者点击了生成的生成过程，要按照实际的尺寸比例
     显示」—— 点完生成再改尺寸，结果还是按提交的那一份出来，框不能先变成另
     一形状（改了尺寸就变框，等于谎报这一镜正在画什么）。

     锁的是「起跑那一刻卡片显示的比例」：请求本来就是从这一份收口的
     （`finalSizeParams`），本地模板的 `aspectOf` 读的也是同一处
     （`segments[0].aspectRatio` / `n.aspectRatio`），所以它就是这次真正会出的
     形状。有产物时优先级仍在它之上（产物像素优先），失败 / 取消就丢掉记录，
     回到卡片预览 —— 那时候卡片又代表「下一镜会画成什么」了。 */
  function runRatio(n) {
    var id = n && n.id;
    if (!id) return 0;
    if (!runningOf(id)) { delete runAspect[id]; return 0; }
    if (!runAspect[id]) {
      var ar = declaredRatio(n);
      if (!ar) return 0;              // 「原图」/「自动」没有固定形状，照旧跟素材走
      runAspect[id] = ar;
    }
    return runAspect[id];
  }

  /* 卡片媒体框里真正属于「产物」的 img/video：生成占位层（.ui-gen-ph 的萌宠）、
     预览层（.cgp-layer）、合成台串播层（.cc-preview）里也有 img/video，那是装饰
     不是产物。拿它算比例会把正在跑的空卡按萌宠头像（方图）定成 332×332 ——
     2026-12-28 用户「第一次点生成的时候不是比例的框」：16:9 视频一点生成，
     卡框先变成正方形、产物回来再跳回 16:9。 */
  var DECOR_SEL = '.ui-gen-ph,.cgp-layer,.cc-preview';
  function prodMedia(box, sel) {
    if (!box) return null;
    var list = box.querySelectorAll ? box.querySelectorAll(sel) : null;
    if (!list) {
      var one = box.querySelector ? box.querySelector(sel) : null;
      return (one && !(one.closest && one.closest(DECOR_SEL))) ? one : null;
    }
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!(el.closest && el.closest(DECOR_SEL))) return el;
    }
    return null;
  }

  /* 缩放只该换清晰度。缩略图短边取整后可能在相邻档间反复横跳，优先复用
     基线已取的原始像素。投影到预览图后相差超过 1px 的旧角标或旋转尺寸不采信。 */
  function previewRatio(media, n, w, h) {
    var px = stampedPixels(media);
    if (px && Math.abs(w * px.h - h * px.w) <= Math.max(px.w, px.h)) return px.w / px.h;
    /* 原始尺寸尚未返回或不可用：短边误差足以跨档且已有框属于候选档时，
       沿用该档。角标填入时已有的 DOM 观察器会重扫，不另发请求或持久化锁。 */
    var oldH = Number(n.cardH) - footH(n);
    if (n.cardW > 0 && oldH > 0 && w > 1 && h > 1) {
      var lo = specBox(w >= h ? w / (h + 1) : (w - 1) / h);
      var hi = specBox(w >= h ? w / (h - 1) : (w + 1) / h);
      if (lo.id !== hi.id) {
        var prior = specBox(n.cardW / oldH);
        if (prior.ar && (prior.id === lo.id || prior.id === hi.id)) return prior.ar;
      }
    }
    return w / h;
  }

  function ratioOf(media, kind, n) {
    var img = prodMedia(media, 'img');
    var vid = prodMedia(media, 'video');

    if (kind === 'image') {
      /* 有产物就**只**按产物像素：基线的空卡（`url` 为空）只渲染 `.h3-ph` 占位、
         不渲染 img，所以「有没有 img」就是「有没有产物」。有就等它解码，解码前
         保持现有框（collect 的 pending 分支）；空卡才按声明比例先摆形状。
         2026-12-12 用户：「如果出了产物，务必按照产物实际尺寸。中途修改尺寸只要
         还没生成结果都不算数」。 */
      if (!img) return declaredRatio(n);
      if (img.dataset && img.dataset.full && img.naturalWidth && img.naturalHeight &&
          img.getAttribute('src') !== img.dataset.full) {
        return previewRatio(media, n, img.naturalWidth, img.naturalHeight);
      }
      if (img.naturalWidth && img.naturalHeight) return img.naturalWidth / img.naturalHeight;
      // loading="lazy"：还没解码的图等 load 事件再扫一次
      if (!watched.has(img)) { watched.add(img); img.addEventListener('load', kick); }
      return 0;
    }

    if (vid) {
      /* 同上：视频节点有产物才有 video 元素。videoWidth / 封面都是产物自己的一部分，
         读不到（preload="none" 且封面未解码）就先保持现有框 —— 不拿可能残留的
         `n.aspectRatio` 改框。 */
      if (vid.videoWidth && vid.videoHeight) return vid.videoWidth / vid.videoHeight;
      // 卡片封面（preload="none" 时 video 本身不读 metadata，但 poster 首帧一定在）
      var poster = vid.getAttribute('poster') || '';
      if (poster) {
        if (posterSize.has(poster)) {
          var hit = posterSize.get(poster);
          if (hit) return previewRatio(media, n, hit.w, hit.h);
        } else {
          posterSize.set(poster, 0);         // 占位，避免并发重复请求
          var probe = new Image();
          probe.onload = function () {
            if (!probe.naturalWidth || !probe.naturalHeight) return;
            posterSize.set(poster, { w: probe.naturalWidth, h: probe.naturalHeight });
            kick();
          };
          probe.onerror = function () { posterSize.set(poster, 0); };
          probe.src = poster;
        }
      }
      return 0;
    }

    /* 还没有 video 元素（空视频卡 / 只有占位）：与图片同一条口径 —— 正在跑就认
       这次提交的画幅，否则认卡片声明的。**不直接读 `n.aspectRatio`**：那是画布上一次
       模板留下的值，接上外部模型后就是「卡片 9:16、框按 16:9」的来源。 */
    return runRatio(n) || declaredRatio(n);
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

      /* 纯文档型扩展节点（md.markdown，无 img/video 素材）：没有素材比例可吸附，
         尺寸由节点自己决定（提示词/设定卡按内容定高、宽版可读），不许拉回 332×187。
         只同步 fitW/fitH，不动 cardW/cardH。 */
      if (el.classList.contains('h3-extnode') && !media.querySelector('img,video')) {
        var ownW = Number(n.cardW), ownH = Number(n.cardH);
        if (ownW > 0 && ownH > 0) {
          if (n.fitW !== ownW || n.fitH !== ownH) { n.fitW = ownW; n.fitH = ownH; }
          continue;
        }
      }

      var isVideo = !!prodMedia(media, 'video');
      var hasMedia = isVideo || !!prodMedia(media, 'img');
      var kind = isVideo ? 'video' : 'image';
      /* 有产物按产物像素；还没产物按「这次提交的画幅」（正在跑时锁住的），
         没在跑才按卡片声明的（空卡也要看得出这一镜是竖的）。
         有素材但还没解码出比例时别塌回空占位档——那会把已存好的竖卡瞬间拉成
         332×187，图没到就先在右边露出一条浅色带；等 load 再按真比例吸附。 */
      var ar = hasMedia ? ratioOf(media, kind, n) : (runRatio(n) || declaredRatio(n));
      /* 先落卡再跑的那种占位卡（node.pending，见 canvas-media-tools 的 derive/trackPending）：
         还没产物、也没声明比例，但框是提交那一刻按**本次输出尺寸**预摆的
         （蒙版工作室 / 扩图画板点生成就直接新扩节点并关窗）。这里必须认这份预摆，
         否则竖图占位卡会瞬间塌成 332×187 的横框，产物回来再跳一次。
         长视频卡不认：它的 cardH 含底部操作条，被旧数据压扁后「保持现有框」会把
         错误高度锁死（2026-12-20），一律按规范框重算。 */
      var keepOwnFrame = Number(n.cardW) > 0 && Number(n.cardH) > 0 &&
        (hasMedia || !!n.pending) && !footH(n);
      var box = (!ar && keepOwnFrame)
        ? { w: Number(n.cardW), h: Math.max(1, Number(n.cardH) - footH(n)), id: 'pending', ar: 0 }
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
    return { w: Math.round(w), h: Math.round(h) + headOf(n, w, h) };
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
        /* DOM 媒体框同步回卡片规范尺寸：占位期极简卡（canvas-asset-bridge /
           canvas-node-ux）按 n.w/n.h 铺过 430 宽的媒体框，而节点数据早已是
           cardW 332 —— inSpec() 命中后 scan() 会跳过它，430 的框就永久盖在
           332 的卡外面（2026-12-26「这个超出边界了」）。每轮 decorate 都拉回，
           同值不写；长视频高扣掉底部条，与 --lf-mh 同值（那层 CSS 有 !important）。 */
        var fh = footH(n);
        var mw = w + 'px';
        var mh = Math.max(1, h - fh) + 'px';
        if (mediaBox.style.width !== mw) mediaBox.style.width = mw;
        if (mediaBox.style.height !== mh) mediaBox.style.height = mh;
        /* 左上角比例角标：与框同一口径（产物像素 → 声明），不再停在基线的 16:9 */
        syncRatioTag(n, mediaBox);
        var im = prodMedia(mediaBox, 'img');
        var vd = prodMedia(mediaBox, 'video');
        var waiting = im ? !(im.complete && im.naturalWidth > 0)
                     : vd ? (vd.getAttribute('preload') !== 'none' && vd.readyState < 2) : false;
        if (mediaBox.classList.contains('h3-media-loading') !== waiting) {
          mediaBox.classList.toggle('h3-media-loading', waiting);
        }
      }
      /* 窄卡（12-13 起角标不再隐藏，改成两行摆法）仍把整段时间挂到标题栏 hover：
         画布缩到远景时角标只有几像素，悬停整行能看全 */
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
      var fh = footH(n);
      n.cardW = box.w;
      n.cardH = box.h + fh;        /* 长视频卡：媒体高 + 底部操作条高（footH 其余节点为 0） */
      n.w = box.w;                 // 排版器与连线端点读的是整框（含标题栏，竖卡 38 / 横卡 24）
      n.h = n.cardH + headOf(null, box.w, box.h);   /* 这里只写不读：量 DOM 会跟批量写样式互相触发重排 */
      n.fitW = box.w;
      n.fitH = box.h;
      delete n.fitForce;
      delete n.fitManual;          // 旧画布遗留的手调标记，规范接管后不再有任何豁免
      items[i].media.style.width = box.w + 'px';
      items[i].media.style.height = box.h + 'px';
    }
    decorate();
    /* 尺寸已符合规范时不用重排/重画/落盘，但 decorate 仍要跑：
       DOM 每次 render 都是新的 */
    if (!items.length) return;
    /* 长视频卡的媒体区高度读 --lf-mh（= cardH - 底部操作条高）：cardH 刚写回后
       要让长视频层重算一次，否则卡片数据对了、画面还停在被压扁的旧媒体高 */
    try { window.__longform && window.__longform.decorate && window.__longform.decorate(); } catch (e) { }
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
    /* 角标比例文本的两个纯函数（排障 / 用例直接喂值；syncRatioTag 用同一份） */
    ratioLabel: ratioLabel,
    declaredLabel: declaredLabel,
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
