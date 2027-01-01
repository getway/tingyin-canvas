/* canvas-img-compare.js —— 选中两张同类媒体 → 滑动对比（擦除式）：图片 + 视频
 *
 * 背景（2026-11-21，用户：「选中两个图片后，支持对比，对比支持滑动显示，方便看出是否有移动」）：
 *   生成链上相邻两步（原图 → 编辑后一张 / 疑似平移过的一对帧）想肉眼确认
 *   「动没动、动了多少」，现在只能分别点开灯箱来回切。这里补一个擦除式对比：
 *   两张图叠在同一舞台，拖中间的分割线，左边是 A、右边露出 B，位移一眼可见。
 *   2026-11-22（用户：「视频和图片都要支持」）：同一套舞台再接一层视频 —— 两路
 *   <video> 各占一层，同样用 clip-path 擦除；区别是要「同一时刻」才比得出东西，
 *   所以加了一路时钟：主时钟固定是画布上左边那个（交换左右不换时钟），另一路
 *   每帧校准（漂移 > 0.12s 才 seek，否则每次都 seek 会卡）。两路都 loop，短的
 *   那路按自己的时长取模对齐，时长不一致也不会各播各的。
 *
 * 入口（2026-12-18 改，UX 1：多选两图约 900ms 自动弹浮层挡操作，撤掉自动弹）：
 *   ① 选中恰好 2 个「带最终媒体」的同类节点时，多选浮条（canvas-groups.js）
 *      出现显式「对比」（滑动叠层擦除）与「同框对比」（左右并排、同屏同步播放）
 *      两个按钮，点了才 open；多选右键菜单里也各有一条。浮层顶栏可在 滑动 / 同框
 *      之间随时切换，不重载媒体、不打断同步播放。画布上左边那个当主时钟，视频两路同步开播；
 *   ② 右键这两个节点之一也有一条同样的入口（canvas-img-context.js）。
 *      **只选一个不出现** —— 对比的前提就是「有两个东西可比」。
 *      实现仍在这一份（对外 open / openSide / compare / pairOf / mediaOf，浮条只调）。
 *   选中集变化只做一件事：浮层开着但已经不是选中的那一对时收掉，
 *   绝不因为选中就自己弹出来。
 *
 * 与基线 / 其它补丁的分工（关键）：
 *   · 媒体口径走 __ab.nodeFinalUrl（素材池最新一版 / 生成节点的成片），素材卡与
 *     生成节点统一；拿不到再退回基线 finalImageUrl。音频不参与对比。
 *   · 只有同类才比：图片比图片、视频比视频。图片和视频混比没有意义（一个动一个不
 *     动、时长也没有），pairOf 直接回 null，调用方据此提示。
 *   · 选中集只读 window.__msel.selection()（msel:change 触发刷新），基线单选字段不碰；
 *   · 浮层自建 .cmp-mask 挂 body —— 不借上游 #lightbox（一开 dock 就被 hostOf 藏掉，
 *     见 canvas-node-dock.js 的自建预览先例）；
 *   · 浮层按钮属性一律 data-c；浮条「对比」按钮在 canvas-groups.js 用 data-a；
 *   · 分割线拖动走 Pointer Events，监听挂在 document 上（不 setPointerCapture 到
 *     document：currentTarget 会变成 document、拿不到元素；直接全局 move/up 就够），
 *     不与画布拖拽 / 框选争事件（msel / groups 的 document 捕获 onDown 对 board
 *     子树外的 target 一律早退）；
 *   · 键盘：Esc 只关浮层（msel 的 Esc 是清空选中，这里在 window 捕获阶段先吃掉），
 *     ←/→ 微调分割线，A / B 整幅对照，S 交换左右；视频另有空格播放/暂停、
 *     , / . 逐帧退进（同帧比对用）。
 *
 * 约束（AGENTS.md R3 / R10）：h3-canvas.js / css 一行不改；原生 ES，无构建链、无 CDN。
 * 样式在 canvas-img-compare.css（运行时注入，带版本查询串）。
 */
(function () {
  'use strict';

  var VERSION = '2027.01.01.1';

  var mask = null;           /* 对比浮层（全屏） */
  var els = null;            /* 浮层内部引用 */
  var cur = null;            /* 当前对比对 [{id,url,name,kind,w,h}]，按画布 x 从左到右 */
  var versionPool = null;    /* 同节点多版本对比时的候选列表 [{id,url,name,kind}]，null 表示跨节点模式 */
  var versionNodeId = '';    /* 同节点多版本对比对应的节点 id */
  var versionIdx = [0, 1];   /* 当前选中的 [左版索引, 右版索引]（对应 cur[0], cur[1]） */
  var audioSrc = 'left';     /* 视频音轨：'left' | 'right' | 'mute' */
  var seeking = false;       /* 正在拖动进度条，避免 timeupdate 回弹 */
  var swapped = false;       /* true = B 在左、A 在右 */
  var mode = 'wipe';         /* 'wipe' = 滑动叠层擦除（默认）| 'side' = 同框左右并排同步播放 */
  var SIDE_GAP = 14;         /* 同框对比两栏之间的缝隙（px） */
  var pct = 50;              /* 分割线位置 1-99（左边露 A 的比例） */
  var dragging = false;
  var clock = 0;             /* 视频同步用的 rAF 句柄 */
  var pendingPlay = false;   /* 打开时就要求同步播放，等两路视频都拿到元数据再起播 */
  var ctrlHeld = false;      /* Ctrl/⌘ 还按着：浮层点穿，别吞掉后续多选点击 */

  /* ------------------------------- 基础工具 ------------------------------- */
  function st() {
    var h = window.__h3;
    if (!h || !h.state) return null;
    return typeof h.state === 'function' ? h.state() : h.state;
  }
  function nodeById(id) {
    var s = st();
    var list = (s && s.nodes) || [];
    for (var i = 0; i < list.length; i += 1) if (list[i] && list[i].id === id) return list[i];
    return null;
  }
  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function esc(s) { return window.TingyinDOM.escNoQuote(s); }
  function toast(msg, isErr) {
    var h = window.__h3;
    if (h && typeof h.toast === 'function') h.toast(msg, !!isErr);
  }
  /* 媒体类型按 URL 判：路径扩展名与查询串里的文件名都认。
     2027-01-01 修：上传素材卡的地址是 `/api/view?filename=xxx.mp4&type=input`，扩展名
     在查询参数里；旧实现先 `split('?')` 再测路径后缀，整类被当成图片 → 素材视频卡 +
     视频生成节点配不成「同类媒体对」，多选浮条的「对比」按钮和右键菜单全不出现。 */
  function kindByUrl(u) {
    var raw = String(u || '');
    var path = raw.split('#')[0].split('?')[0].toLowerCase();
    var name = path;
    var m = /[?&](?:filename|file|name|path)=([^&#]*)/i.exec(raw);
    if (m && m[1]) {
      try { name = decodeURIComponent(m[1]).toLowerCase(); } catch (e) { name = m[1].toLowerCase(); }
    }
    var ext = /\.(mp4|webm|mov|m4v)$/;
    var aext = /\.(mp3|wav|m4a|aac|ogg|flac)$/;
    if (ext.test(path) || ext.test(name)) return 'video';
    if (aext.test(path) || aext.test(name)) return 'audio';
    return 'image';
  }

  /* 节点的「当前最终媒体」：素材卡与生成节点统一走资产桥 nodeFinalUrl
     （素材池最新一版 / 生成节点的成片），拿不到再退回基线 finalImageUrl。
     音频不参与对比，直接回 null；既没图也没视频也回 null。
     顺手把这张图自己的版本元信息带出去（label/model）：对比标签说的是
     「正在比的那张图」，不是节点标题——标题可能是用户手动起的旧模型名
     （如先跑过 Qwen 后来重跑成 KREA2 的卡），照抄会张冠李戴。 */
  function mediaOf(n) {
    if (!n) return null;
    var u = '';
    var it = null;                    /* 最终媒体对应的版本对象（有时） */
    try {
      var ab = window.__ab;
      if (ab && typeof ab.nodeFinalUrl === 'function') u = ab.nodeFinalUrl(n) || '';
    } catch (e) { u = ''; }
    if (!u) {
      try {
        var h = window.__h3;
        u = (h && typeof h.finalImageUrl === 'function') ? (h.finalImageUrl(n) || '') : '';
      } catch (e) { u = ''; }
    }
    if (!u) u = String(n.finalUrl || '');
    if (!u) {
      /* 从版本池自己挑最后一版：这样才能拿到那一版的 name / model 元信息 */
      var pool = Array.isArray(n.images) ? n.images : [];
      it = pool.length ? pool[pool.length - 1] : null;
      u = String((it && (it.url || it.path)) || (typeof pool[0] === 'string' ? pool[0] : ''));
    }
    if (!u) return null;
    /* 走桥拿地址时也回查版本池：按 url 对上号，把这一版的 name/model 带上 */
    var pool2 = Array.isArray(n.images) ? n.images : [];
    for (var i = pool2.length - 1; i >= 0; i -= 1) {
      var row = pool2[i];
      var ru = String((row && (row.url || row.path)) || (typeof row === 'string' ? row : ''));
      if (ru && ru === u) { it = row; break; }
    }
    var k = kindByUrl(u);
    if (k !== 'image' && k !== 'video') return null;
    var label = it ? String(it.name || it.model || '') : '';
    return { url: u, kind: k, vlabel: label, vmodel: it ? String(it.model || '') : '' };
  }

  /* 只要图片的旧口径：图片右键菜单的候选列表还按它筛（视频不进图片对比） */
  function imageUrlOf(n) {
    var m = mediaOf(n);
    return (m && m.kind === 'image') ? m.url : '';
  }
  function videoUrlOf(n) {
    var m = mediaOf(n);
    return (m && m.kind === 'video') ? m.url : '';
  }
  /* 对比标签的取名顺序：**当前这张图自己的版本名**（如「KREA2人物资产流」，
     超分/插帧这类工具产物也带自己的名字）→ 节点标题 → 裸 id。
     节点标题只当后备：它可能是用户起的旧模型名，跟现在这张图对不上。 */
  function nameOf(n) {
    return String(n.title || n.name || n.id || '节点');
  }
  function labelOf(n, media) {
    if (media && media.vlabel) return media.vlabel;
    return nameOf(n);
  }

  /* 提取单个节点全部可滑动对比的同类版本列表（新的在前：vN → v1）。
     视频节点取当前段 results（兼容只有 result 的旧数据）；图片节点取 images 版本池。 */
  function versionsOf(n) {
    if (!n) return [];
    var out = [], seen = {};
    var push = function (url, label, kind) {
      url = String(url || '').trim();
      if (!url || seen[url]) return;
      var k = kind || kindByUrl(url);
      if (k !== 'video' && k !== 'image') return;
      seen[url] = 1;
      out.push({ id: n.id + '#' + out.length, url: url, name: label, kind: k, x: out.length });
    };
    if (n.type === 'minimax') {
      var segs = Array.isArray(n.segments) ? n.segments : [];
      var seg = segs.filter(function (s) { return s && s.id === n.selectedSegmentId; })[0] || segs[0];
      var list = seg && Array.isArray(seg.results) ? seg.results.filter(function (r) { return r && (r.url || r.path || r.src); }) : [];
      if (!list.length && seg && seg.result && (seg.result.url || seg.result.path || seg.result.src)) list = [seg.result];
      var total = list.length;
      for (var i = 0; i < total; i += 1) {
        var r = list[i];
        var ru = String(r.url || r.path || r.src || '');
        var tag = 'v' + (total - i);
        var extra = r.label ? String(r.label) : (r.seed !== undefined && r.seed !== '' ? ('seed ' + String(r.seed).slice(-6)) : '');
        push(ru, extra ? (tag + ' · ' + extra) : tag, 'video');
      }
      return out;
    }
    var pool = [];
    try {
      var h = window.__h3;
      if (h && typeof h.imageVersions === 'function') pool = h.imageVersions(n) || [];
    } catch (e) { pool = []; }
    if (pool.length) {
      for (var j = pool.length - 1; j >= 0; j -= 1) {
        var iv = pool[j];
        var iu = String((iv && iv.url) || '');
        if (!iu) continue;
        var itag = 'v' + (j + 1);
        var imeta = iv.model ? String(iv.model) : '';
        push(iu, imeta ? (itag + ' · ' + imeta) : itag, kindByUrl(iu));
      }
    } else if (Array.isArray(n.images)) {
      for (var k2 = n.images.length - 1; k2 >= 0; k2 -= 1) {
        var row = n.images[k2];
        var u2 = String((row && (row.url || row.path)) || (typeof row === 'string' ? row : ''));
        if (!u2) continue;
        var ktag = 'v' + (k2 + 1);
        var kname = row && (row.name || row.model) ? String(row.name || row.model) : '';
        push(u2, kname ? (ktag + ' · ' + kname) : ktag, kindByUrl(u2));
      }
    }
    if (!out.length) return [];
    var primary = out[0].kind;
    return out.filter(function (x) { return x.kind === primary; });
  }

  /* 两个指定 id → [{id,url,name,x,kind}]（左=A 右=B）。
     要求两个都有媒体、且**同类**：图片比图片、视频比视频。混比回 null。
     右键菜单的「滑动对比」走这里：它不要求这两个节点在选中集里。 */
  function pairOf(ida, idb) {
    if (!ida || !idb || ida === idb) return null;
    var a = nodeById(ida), b = nodeById(idb);
    if (!a || !b) return null;
    var ma = mediaOf(a), mb = mediaOf(b);
    if (!ma || !mb || ma.kind !== mb.kind) return null;
    var pair = [
      { id: a.id, url: ma.url, name: labelOf(a, ma), x: Number(a.x) || 0, kind: ma.kind },
      { id: b.id, url: mb.url, name: labelOf(b, mb), x: Number(b.x) || 0, kind: mb.kind }
    ];
    pair.sort(function (p, q) { return (p.x - q.x) || (p.id < q.id ? -1 : 1); });
    return pair;
  }

  /* 恰好 2 个选中节点都是同类媒体 → 同款结构（左=A 右=B），否则 null */
  function mediaPair() {
    if (!window.__msel || typeof window.__msel.selection !== 'function') return null;
    var ids = window.__msel.selection();
    if (!ids || ids.length !== 2) return null;
    return pairOf(ids[0], ids[1]);
  }

  /* 一对节点的稳定标识：交换左右、先后点选都不改变它 */
  function keyOf(pairs) {
    if (!pairs || pairs.length !== 2) return '';
    return [String(pairs[0].id), String(pairs[1].id)].sort().join('|');
  }

  /* Ctrl/⌘ 没松手时浮层只做背景：用户还在 Ctrl+点选 / 框选，
     点击必须穿过遮罩落到画布节点上（否则第 3 次点选就没了）。 */
  function setPassthrough(on) {
    if (!mask || !mask.classList) return;
    mask.classList.toggle('cmp-passthrough', !!on);
  }

  /* ------------------------------- 对比浮层 ------------------------------- */
  function ensureMask() {
    if (mask && mask.isConnected) return mask;
    mask = document.createElement('div');
    mask.className = 'cmp-mask';
    mask.hidden = true;
    /* 四层媒体：图片两层 + 视频两层，按当前对比的 kind 只显示其中一对。
       都留在 DOM 里是为了交换左右 / 换一对再比时不用重建节点（重建会让正在
       播的那一路重新 load，位置回到 0）。 */
    mask.innerHTML = ''
      + '<div class="cmp-topbar">'
      + '<span class="cmp-title"></span>'
      + '<div class="cmp-ver-pick" hidden>'
      + '<select class="cmp-sel cmp-sel-a" data-c="sela" title="选择左侧对比版本"></select>'
      + '<em class="cmp-vs">⇄</em>'
      + '<select class="cmp-sel cmp-sel-b" data-c="selb" title="选择右侧对比版本"></select>'
      + '</div>'
      + '<div class="cmp-modes">'
      + '<button type="button" class="cmp-mode" data-c="mode-wipe" title="滑动对比：两层叠放，拖中间分割线擦除对比">滑动</button>'
      + '<button type="button" class="cmp-mode" data-c="mode-side" title="同框对比：左右并排，同屏同步播放">同框</button>'
      + '</div>'
      + '<span class="cmp-flex"></span>'
      + '<button type="button" class="cmp-swap" data-c="swap" title="交换左右（A ⇄ B）">交换左右</button>'
      + '<button type="button" class="cmp-close" data-c="close" title="关闭（Esc）">✕</button>'
      + '</div>'
      + '<div class="cmp-stage">'
      + '<img class="cmp-media cmp-img cmp-imga" alt="" draggable="false">'
      + '<video class="cmp-media cmp-vida" preload="auto" playsinline></video>'
      + '<img class="cmp-media cmp-img cmp-imgb" alt="" draggable="false">'
      + '<video class="cmp-media cmp-vidb" preload="auto" playsinline muted></video>'
      + '<div class="cmp-line"><button type="button" class="cmp-handle" data-c="handle" title="左右拖动对比">⇔</button></div>'
      + '<span class="cmp-tag cmp-taga"></span>'
      + '<span class="cmp-tag cmp-tagb"></span>'
      + '</div>'
      + '<div class="cmp-vbar" hidden>'
      + '<button type="button" class="cmp-play" data-c="play" title="播放 / 暂停（空格）">▶ 播放</button>'
      + '<button type="button" class="cmp-step" data-c="prev" title="上一帧（,）">⟨ 帧</button>'
      + '<button type="button" class="cmp-step" data-c="next" title="下一帧（.）">帧 ⟩</button>'
      + '<input type="range" class="cmp-seek" min="0" max="1000" step="1" value="0" title="拖动同步进度条">'
      + '<span class="cmp-time"></span>'
      + '<button type="button" class="cmp-audio" data-c="audio" title="切换播放哪一侧的声音 / 静音">🔊 左声</button>'
      + '</div>'
      + '<div class="cmp-hint"></div>';
    document.body.appendChild(mask);
    els = {
      stage: mask.querySelector('.cmp-stage'),
      imgA: mask.querySelector('.cmp-imga'),
      imgB: mask.querySelector('.cmp-imgb'),
      vidA: mask.querySelector('.cmp-vida'),
      vidB: mask.querySelector('.cmp-vidb'),
      line: mask.querySelector('.cmp-line'),
      tagA: mask.querySelector('.cmp-taga'),
      tagB: mask.querySelector('.cmp-tagb'),
      title: mask.querySelector('.cmp-title'),
      modeWipe: mask.querySelector('.cmp-mode[data-c="mode-wipe"]'),
      modeSide: mask.querySelector('.cmp-mode[data-c="mode-side"]'),
      verPick: mask.querySelector('.cmp-ver-pick'),
      selA: mask.querySelector('.cmp-sel-a'),
      selB: mask.querySelector('.cmp-sel-b'),
      vbar: mask.querySelector('.cmp-vbar'),
      play: mask.querySelector('.cmp-play'),
      seek: mask.querySelector('.cmp-seek'),
      audio: mask.querySelector('.cmp-audio'),
      time: mask.querySelector('.cmp-time'),
      hint: mask.querySelector('.cmp-hint')
    };
    /* 视频播完自己回绕：两路都 loop，短的按自己时长取模对齐（见 syncTick） */
    [els.vidA, els.vidB].forEach(function (v) {
      v.loop = true;
      v.addEventListener('loadedmetadata', onVidMeta);
      v.addEventListener('timeupdate', paintTime);
      v.addEventListener('play', paintPlayBtn);
      v.addEventListener('pause', paintPlayBtn);
    });
    /* 进度条拖动：两路视频实时同步跳转 */
    if (els.seek) {
      els.seek.addEventListener('pointerdown', function () { seeking = true; });
      els.seek.addEventListener('pointerup', function () { seeking = false; });
      els.seek.addEventListener('change', function () { seeking = false; seekByRatio(Number(els.seek.value) / 1000); });
      els.seek.addEventListener('input', function () { seekByRatio(Number(els.seek.value) / 1000); });
    }
    /* 同节点版本下拉切换：随时换左/右对比哪一版 */
    if (els.selA) els.selA.addEventListener('change', function () { pickVersion(0, Number(els.selA.value)); });
    if (els.selB) els.selB.addEventListener('change', function () { pickVersion(1, Number(els.selB.value)); });
    return mask;
  }

  function isOpen() { return !!(mask && !mask.hidden); }
  function isVideo() { return !!(cur && cur[0] && cur[0].kind === 'video'); }

  /* 同框对比：左右并排、同屏同步播放。两栏按同一个缩放系数摆，尺寸不同也能直接比
     大小；舞台宽 = 左宽 + 缝 + 右宽，高取较高那栏。 */
  function sideBoxes() {
    var a = cur[swapped ? 1 : 0];
    var b = cur[swapped ? 0 : 1];
    var dim = function (x) {
      var w = (x.w && x.h) ? x.w : (x.natW || 1024);
      var h = (x.w && x.h) ? x.h : (x.natH || 1024);
      return { w: w || 1024, h: h || 1024 };
    };
    var da = dim(a), db = dim(b);
    var maxH = Math.max(160, (isVideo() ? 0.66 : 0.72) * innerHeight);
    var maxW = Math.max(120, (innerWidth * 0.92 - SIDE_GAP) / 2);
    var k = Math.min(maxW / da.w, maxH / da.h, maxW / db.w, maxH / db.h);
    if (!isFinite(k) || k <= 0) k = 1;
    var wa = Math.round(da.w * k), ha = Math.round(da.h * k);
    var wb = Math.round(db.w * k), hb = Math.round(db.h * k);
    return { wa: wa, ha: ha, wb: wb, hb: hb, W: wa + SIDE_GAP + wb, H: Math.max(ha, hb) };
  }

  /* 舞台尺寸：滑动模式以 A 的自然比例铺满视口的 86%×74%（允许放大，看位移更清楚）； */
  function fitStage() {
    if (!cur || !els) return;
    if (mode === 'side') {
      var sb = sideBoxes();
      els.stage.style.width = sb.W + 'px';
      els.stage.style.height = sb.H + 'px';
      return;
    }
    var a = cur[swapped ? 1 : 0];
    var w = (a.w && a.h) ? a.w : (a.natW || 1024);
    var h = (a.w && a.h) ? a.h : (a.natH || 1024);
    if (!w || !h) return;
    var maxH = isVideo() ? 0.66 : 0.72;
    var k = Math.min((innerWidth * 0.86) / w, (innerHeight * maxH) / h);
    els.stage.style.width = Math.round(w * k) + 'px';
    els.stage.style.height = Math.round(h * k) + 'px';
  }

  /* 切换 滑动 / 同框：只换舞台摆法，不重载媒体（正在播的两路不会回 0） */
  function setMode(m) {
    mode = (m === 'side') ? 'side' : 'wipe';
    if (!isOpen()) return;
    fitStage();
    paintLayer();
  }

  /* ---------------------------- 视频：主时钟 / 同步 ----------------------------
     主时钟固定是 cur[0]（画布上左边那个）。交换左右只改显示层，不换时钟——
     换时钟就得把相位搬过去，两边时长不一致时搬不干净，交换瞬间会跳一下。
     slave 每帧对齐；漂移阈值 0.12s 是「看得出的错位」下限，比它小的不动，
     否则每帧 seek 会让解码器一直重来，反而卡。 */
  function masterVid() { return swapped ? els.vidB : els.vidA; }
  function slaveVid() { return swapped ? els.vidA : els.vidB; }
  function inRange(t, d) { return isFinite(t) && t >= 0 && (!d || t <= d); }

  function alignSlave(force) {
    if (!isOpen() || !isVideo() || !els) return;
    var m = masterVid(), s = slaveVid();
    if (!m || !s) return;
    var sd = s.duration || 0;
    if (!isFinite(sd) || sd <= 0) return;
    var want = m.currentTime % sd;          /* 短的那路按自己时长取模，不会各播各的 */
    if (force || Math.abs(s.currentTime - want) > 0.12) {
      if (inRange(want, sd)) { try { s.currentTime = want; } catch (e) { } }
    }
  }

  function syncTick() {
    clock = 0;
    if (!isOpen() || !isVideo() || !els) return;
    alignSlave(false);
    var m = masterVid();
    if (m && !m.paused && !m.ended) clock = requestAnimationFrame(syncTick);
  }

  function playing() {
    var m = isVideo() && els ? masterVid() : null;
    return !!(m && !m.paused && !m.ended);
  }
  function paintPlayBtn() {
    if (!els || !els.play) return;
    els.play.textContent = playing() ? '❚❚ 暂停' : '▶ 播放';
  }
  function playBoth() {
    if (!isVideo() || !els) return;
    var a = els.vidA, b = els.vidB;
    a.loop = b.loop = true;
    var p1 = a.play(), p2 = b.play();
    /* 带声音的自动播放被浏览器拦下时（无用户手势的路径），静音后重试一次：
       先把画面动起来，用户再按「播放」要声音。 */
    var rescue = function (p, v) {
      if (!p || !p.catch) return;
      p.catch(function () {
        v.muted = true;
        var r = v.play();
        if (r && r.catch) r.catch(function () { });
        paintPlayBtn();
      });
    };
    rescue(p1, a);
    rescue(p2, b);
    if (!clock) clock = requestAnimationFrame(syncTick);
    paintPlayBtn();
  }
  function pauseBoth() {
    if (els) {
      [els.vidA, els.vidB].forEach(function (v) { try { v.pause(); } catch (e) { } });
    }
    if (clock) { cancelAnimationFrame(clock); clock = 0; }
    paintPlayBtn();
  }
  function togglePlay() { if (playing()) pauseBoth(); else playBoth(); }

  function fmtTime(t) {
    if (!isFinite(t) || t < 0) t = 0;
    var m = Math.floor(t / 60), s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }
  function paintTime() {
    if (!els || !isVideo()) return;
    var m = masterVid();
    if (!m) return;
    var d = m.duration || 0;
    els.time.textContent = fmtTime(m.currentTime) + ' / ' + fmtTime(d);
    if (els.seek && !seeking && d > 0 && isFinite(d)) {
      els.seek.value = String(Math.round(clamp(m.currentTime / d, 0, 1) * 1000));
    }
  }

  function seekByRatio(ratio) {
    if (!isVideo() || !els) return;
    var m = masterVid();
    if (!m) return;
    var d = m.duration || 0;
    if (!isFinite(d) || d <= 0) return;
    var t = clamp(ratio, 0, 1) * Math.max(0, d - 0.001);
    try { m.currentTime = t; } catch (e) { }
    alignSlave(true);
    paintTime();
  }

  function applyAudio() {
    if (!els || !isVideo()) return;
    els.vidA.muted = (audioSrc !== 'left');
    els.vidB.muted = (audioSrc !== 'right');
    if (els.audio) {
      els.audio.textContent = audioSrc === 'left' ? '🔊 左声'
        : (audioSrc === 'right' ? '🔊 右声' : '🔇 静音');
    }
  }

  function cycleAudio() {
    audioSrc = audioSrc === 'left' ? 'right' : (audioSrc === 'right' ? 'mute' : 'left');
    applyAudio();
  }

  function paintVersionPickers() {
    if (!els || !els.verPick) return;
    var on = !!(versionPool && versionPool.length >= 2);
    els.verPick.hidden = !on;
    if (!on) return;
    var opts = versionPool.map(function (v, i) {
      return '<option value="' + i + '">' + esc(v.name) + '</option>';
    }).join('');
    if (els.selA.dataset.sig !== opts) {
      els.selA.innerHTML = opts;
      els.selB.innerHTML = opts;
      els.selA.dataset.sig = opts;
    }
    var leftIdx = swapped ? versionIdx[1] : versionIdx[0];
    var rightIdx = swapped ? versionIdx[0] : versionIdx[1];
    els.selA.value = String(leftIdx);
    els.selB.value = String(rightIdx);
  }

  function pickVersion(side, idx) {
    if (!versionPool || idx < 0 || idx >= versionPool.length) return;
    var slot = (side === 0) ? (swapped ? 1 : 0) : (swapped ? 0 : 1);
    versionIdx[slot] = idx;
    var wasPlaying = playing();
    var keepT = (isVideo() && els && masterVid()) ? (masterVid().currentTime || 0) : 0;
    cur = [
      Object.assign({}, versionPool[versionIdx[0]]),
      Object.assign({}, versionPool[versionIdx[1]])
    ];
    pendingPlay = isVideo() && wasPlaying;
    paintLayer();
    probeSize(cur[0], function () {
      probeSize(cur[1], function () {
        if (!cur) return;
        fitStage();
        paintLayer();
        if (isVideo() && keepT > 0) {
          try { masterVid().currentTime = keepT; } catch (e) { }
          alignSlave(true);
        }
        paintTime();
        maybeAutoPlay();
      });
    });
  }

  /* 逐帧退进（, / .）：同帧比对用。步长按 24fps 取（H3 出片是 24fps；
     源片 30fps 时这一步会跨过去一帧，看差异仍然够用）。 */
  var FRAME_STEP = 1 / 24;
  function nudge(sec) {
    if (!isVideo() || !els) return;
    var m = masterVid();
    if (!m) return;
    var d = m.duration || 0;
    var t = m.currentTime + sec;
    if (d > 0) t = Math.min(t, Math.max(0, d - 0.001));
    try { m.currentTime = Math.max(0, t); } catch (e) { }
    alignSlave(true);
    paintTime();
  }

  /* 视频元数据回来：补上真实像素尺寸，舞台按 A 的比例贴合一次 */
  function onVidMeta(e) {
    if (!isVideo() || !cur) return;
    var v = e.currentTarget;
    if (!(v && v.videoWidth && v.videoHeight)) return;
    var idx = (v === els.vidA) ? (swapped ? 1 : 0) : (swapped ? 0 : 1);
    var it = cur[idx];
    if (it) {
      it.w = v.videoWidth;
      it.h = v.videoHeight;
      it.dur = v.duration || 0;
    }
    fitStage();
    paintLayer();
    paintTime();
    maybeAutoPlay();
  }

  /* 两路视频都拿到元数据（videoWidth 非 0）才开始同步播放，
     否则先起播的那一路会自己往前跑，另一路后到就错位。 */
  function maybeAutoPlay() {
    if (!pendingPlay || !isVideo() || !els) return;
    var a = els.vidA, b = els.vidB;
    if (!a || !b || !a.videoWidth || !b.videoWidth) return;
    pendingPlay = false;
    playBoth();
  }

  function setSrc(el, url, kind) {
    if (!el) return;
    if (el.dataset.src === url) return;
    el.dataset.src = url;
    if (kind === 'video') {
      el.src = url;
      try { el.load(); } catch (e) { }
    } else {
      el.src = url;
    }
  }

  function paintLayer() {
    if (!cur || !els) return;
    var a = cur[swapped ? 1 : 0];
    var b = cur[swapped ? 0 : 1];
    var vid = a.kind === 'video';
    var side = mode === 'side';
    if (mask) {
      mask.classList.toggle('is-video', vid);
      mask.classList.toggle('cmp-side', side);
    }
    els.imgA.style.display = vid ? 'none' : '';
    els.imgB.style.display = vid ? 'none' : '';
    els.vidA.style.display = vid ? '' : 'none';
    els.vidB.style.display = vid ? '' : 'none';
    if (vid) {
      applyAudio();
      setSrc(els.vidA, a.url, 'video');
      setSrc(els.vidB, b.url, 'video');
    } else {
      setSrc(els.imgA, a.url, 'image');
      setSrc(els.imgB, b.url, 'image');
    }
    /* 同框模式：左栏 = A、右栏 = B，两栏按同一缩放系数并排摆；滑动模式清掉内联
       盒位，交回 CSS 的 inset:0 铺满同一舞台。 */
    var actA = vid ? els.vidA : els.imgA;
    var actB = vid ? els.vidB : els.imgB;
    var setBox = function (el, x, w, h) {
      if (!el || !el.style) return;
      el.style.left = x + 'px';
      el.style.top = '0px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
      el.style.width = w + 'px';
      el.style.height = h + 'px';
    };
    var clearBox = function (el) {
      if (!el || !el.style) return;
      el.style.left = el.style.top = el.style.right = el.style.bottom = '';
      el.style.width = el.style.height = '';
    };
    if (side) {
      var sb = sideBoxes();
      [els.imgA, els.imgB, els.vidA, els.vidB].forEach(clearBox);
      setBox(actA, 0, sb.wa, sb.ha);
      setBox(actB, sb.wa + SIDE_GAP, sb.wb, sb.hb);
    } else {
      [els.imgA, els.imgB, els.vidA, els.vidB].forEach(clearBox);
    }
    /* 分割线在 pct%：线左边露 A、线右边露 B。B 是叠在上面的那层，
       所以只保留它的右半段（inset 的第四个值 = 从左边裁掉多少）。
       2026-12-09 修：原先写成 `inset(0 (100-pct)% 0 0)`（保留 B 的左半段），
       结果线左边露的是 B、右边露的是 A —— 和左右两个标签正好反了。
       同框模式两栏分开摆，不做裁切。 */
    var clip = side ? '' : ('inset(0 0 0 ' + pct + '%)');
    /* clip 加在「上层那层」上：图片对比加给 imgB，视频对比加给 vidB；同框模式下 clip 为空串 */
    els.imgB.style.clipPath = vid ? '' : clip;
    els.vidB.style.clipPath = vid ? clip : '';
    els.line.style.left = pct + '%';
    if (els.modeWipe) els.modeWipe.classList.toggle('on', !side);
    if (els.modeSide) els.modeSide.classList.toggle('on', side);
    /* 标签带分辨率和时长：超分前后（1024×1824 vs 4168×7424）这类对比，光看画面
       看不出倍数；视频再补时长，两段不一样长时一眼知道差在哪。 */
    var size = function (x) {
      var s = (x.w && x.h) ? (x.w + '×' + x.h) : '';
      if (x.kind === 'video' && x.dur > 0) s += (s ? ' · ' : '') + x.dur.toFixed(1) + 's';
      return s;
    };
    els.tagA.textContent = a.name + (size(a) ? ' · ' + size(a) : '');
    els.tagB.textContent = b.name + (size(b) ? ' · ' + size(b) : '');
    els.title.innerHTML = esc(a.name) + (size(a) ? ' <i>' + size(a) + '</i>' : '')
      + ' <em>⇄</em> ' + esc(b.name) + (size(b) ? ' <i>' + size(b) + '</i>' : '');
    if (els.vbar) els.vbar.hidden = !vid;
    if (els.play) els.play.hidden = !vid;
    if (els.time) els.time.hidden = !vid;
    paintVersionPickers();
    if (els.hint) {
      els.hint.textContent = side
        ? (vid
          ? '同框对比：左右并排同步播放 · 空格 播放/暂停 · 进度条同步跳转 · , / . 逐帧退进 · S 交换左右 · Esc 关闭'
          : '同框对比：左右并排同屏查看 · S 交换左右 · Esc 关闭')
        : (vid
          ? '空格 播放/暂停 · 拖动分割线滑动对比 · 进度条同步跳转 · ←/→ 微调 · , / . 逐帧退进 · A / B 整幅对照 · Esc 关闭'
          : '拖动分割线滑动对比 · ←/→ 微调（Shift 大步）· A / B 整幅对照 · Esc 关闭');
    }
    paintPlayBtn();
  }

  /* 预载拿自然尺寸（舞台贴合比例 + 标题显示分辨率）。视频走 hidden video 的
     loadedmetadata —— 同一个解码器，拿到的尺寸就是真实播放尺寸。 */
  function probeSize(item, done) {
    if (item.w && item.h) { done(); return; }
    if (item.kind === 'video') {
      var v = document.createElement('video');
      v.preload = 'metadata';
      v.onloadedmetadata = function () {
        item.w = v.videoWidth || 0;
        item.h = v.videoHeight || 0;
        item.dur = v.duration || 0;
        done();
      };
      v.onerror = function () { done(); };
      v.src = item.url;
      return;
    }
    var im = new Image();
    im.onload = function () {
      item.natW = im.naturalWidth;
      item.natH = im.naturalHeight;
      if (!item.w) item.w = im.naturalWidth;
      if (!item.h) item.h = im.naturalHeight;
      done();
    };
    im.onerror = function () { done(); };
    im.src = item.url;
  }

  function open(pairs, opts) {
    if (!pairs || pairs.length !== 2) return;
    pauseBoth();                      /* 上一对如果还在播，先停掉 */
    cur = pairs;
    versionPool = (opts && Array.isArray(opts.versions) && opts.versions.length >= 2) ? opts.versions : null;
    versionNodeId = (opts && opts.nodeId) ? String(opts.nodeId) : '';
    versionIdx = (opts && Array.isArray(opts.indices)) ? opts.indices.slice(0, 2) : [0, 1];
    audioSrc = 'left';
    swapped = false;
    mode = (opts && opts.mode === 'side') ? 'side' : 'wipe';
    pct = 50;
    /* 视频对比一打开就同步播放（用户：「视频还可以同步播放」）。两路元数据
       都回来才起播 —— 先播的那一路会自己往前跑，另一路后到就错位了。 */
    pendingPlay = pairs[0].kind === 'video';
    ensureMask();
    mask.hidden = false;
    setPassthrough(ctrlHeld);
    paintLayer();                     /* 先按 kind 摆好四层的显隐，再贴合尺寸 */
    probeSize(cur[0], function () {
      probeSize(cur[1], function () {
        if (!cur) return;             /* 期间被关掉了 */
        fitStage();
        paintLayer();
        paintTime();
      });
    });
    fitStage();                       /* 尺寸没回来前先按兜底比例摆好，不闪跳 */
    paintTime();
    maybeAutoPlay();                  /* 两路已经缓存过（同一对再打开）时元数据不会重发 */
  }

  /* 单节点多版本滑动对比：默认比最新版（vN）vs 次新版（vN-1），弹窗顶栏可切换任意两版 */
  function compareVersions(nodeId, idxA, idxB) {
    var n = nodeById(nodeId);
    var list = versionsOf(n);
    if (list.length < 2) {
      toast('至少需要 2 个同类版本才能滑动对比', true);
      return false;
    }
    var ia = (typeof idxA === 'number' && idxA >= 0 && idxA < list.length) ? idxA : 0;
    var ib = (typeof idxB === 'number' && idxB >= 0 && idxB < list.length && idxB !== ia)
      ? idxB : (ia === 0 ? 1 : 0);
    open([Object.assign({}, list[ia]), Object.assign({}, list[ib])],
         { versions: list, nodeId: nodeId, indices: [ia, ib] });
    return true;
  }

  function close() {
    if (!mask) return;
    pendingPlay = false;
    pauseBoth();
    mask.hidden = true;
    cur = null;
    versionPool = null;
    versionNodeId = '';
    swapped = false;
    mode = 'wipe';
    dragging = false;
    seeking = false;
  }

  function setPct(clientX) {
    if (!cur || !els) return;
    var r = els.stage.getBoundingClientRect();
    if (!r.width) return;
    pct = clamp(((clientX - r.left) / r.width) * 100, 1, 99);
    paintLayer();
  }

  /* ------------------------------- 事件 ------------------------------- */
  function onClick(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    /* 浮层内：按钮 / 点空白关闭 */
    if (isOpen() && (t === mask || t.closest('.cmp-mask'))) {
      var act = t.closest('[data-c]');
      if (act) {
        if (act.tagName === 'SELECT') return;
        e.preventDefault();
        e.stopPropagation();
        var what = act.dataset.c;
        if (what === 'close') close();
        else if (what === 'swap') {
          /* 交换只改显示层，时钟不变；对齐一次免得上一步的漂移被带过去 */
          swapped = !swapped;
          paintLayer();
          alignSlave(true);
        }
        else if (what === 'mode-wipe') { if (mode !== 'wipe') setMode('wipe'); }
        else if (what === 'mode-side') { if (mode !== 'side') setMode('side'); }
        else if (what === 'play') togglePlay();
        else if (what === 'prev') { pauseBoth(); nudge(-FRAME_STEP); }
        else if (what === 'next') { pauseBoth(); nudge(FRAME_STEP); }
        else if (what === 'audio') cycleAudio();
        /* handle / select 各自有专属事件，click 不拦截 */
        return;
      }
      if (t === mask) { close(); }       /* 只有点到遮罩空白才关，点舞台不关 */
      return;
    }
  }

  function onLineDown(e) {
    if (!isOpen() || e.button !== 0) return;
    if (!e.target.closest || !e.target.closest('.cmp-line')) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    setPct(e.clientX);
  }
  function onLineMove(e) {
    if (!dragging) return;
    e.preventDefault();
    setPct(e.clientX);
  }
  function onLineUp() {
    dragging = false;
  }

  function onKeyDown(e) {
    var k = e.key;
    if (k === 'Control' || k === 'Meta') {
      ctrlHeld = true;
      setPassthrough(true);
      return;
    }
    if (!isOpen()) return;
    if (k === 'Escape' || k === 'Esc') {
      /* 只关浮层，不让 msel 的 Esc 顺手把选中集清空 —— 关掉还能再点开看，
         真要取消选中再按一次 Esc（浮层已关，这里直接早退，交回 msel）。 */
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (!cur || !els) return;
    /* 视频：空格播放/暂停，, / . 逐帧退进（同帧比对靠这两个键；Shift 走 10 帧） */
    if (isVideo()) {
      if (k === ' ' || k === 'Spacebar') {
        e.preventDefault();
        e.stopPropagation();
        togglePlay();
        return;
      }
      if (k === ',' || k === '<' || k === '.' || k === '>') {
        e.preventDefault();
        e.stopPropagation();
        var n = e.shiftKey ? 10 : 1;
        nudge((k === ',' || k === '<' ? -1 : 1) * FRAME_STEP * n);
        return;
      }
    }
    if (mode === 'wipe' && (k === 'ArrowLeft' || k === 'ArrowRight')) {
      e.preventDefault();
      e.stopPropagation();
      var step = e.shiftKey ? 10 : 1;
      pct = clamp(pct + (k === 'ArrowRight' ? step : -step), 0, 100);
      paintLayer();
      return;
    }
    /* A / B：整幅看 A 或 B（反复按 A、B 就是原图对照，位移最容易被眼睛抓住）。
       pct 是「线左边露 A 的比例」：全看 A = 线推到最右（100），全看 B = 推到最左（0）。
       同框模式两栏并排摆，不做整幅切换。 */
    if (mode === 'wipe' && (k === 'a' || k === 'A' || k === 'b' || k === 'B')) {
      e.preventDefault();
      e.stopPropagation();
      pct = (k === 'a' || k === 'A') ? 100 : 0;
      paintLayer();
      return;
    }
    if (k === 's' || k === 'S') {
      e.preventDefault();
      e.stopPropagation();
      swapped = !swapped;
      paintLayer();
      alignSlave(true);
    }
  }

  /* 选中集变化（UX 1）：**不自动弹**——对比只由多选浮条「对比」按钮 /
     右键菜单显式打开。这里只收尾：浮层开着但选中已经不是那一对时关掉，
     否则屏幕上留着一对「已经没选中」的图。 */
  function onSelChange() {
    if (!isOpen() || versionPool) return;
    var pair = mediaPair();
    if (!pair || keyOf(cur) !== keyOf(pair)) close();
  }

  function onKeyUp(e) {
    if (e.key !== 'Control' && e.key !== 'Meta') return;
    ctrlHeld = false;
    setPassthrough(false);        /* 松手才恢复实体浮层，这时多选已经结束 */
  }

  function onResize() {
    if (isOpen()) { fitStage(); paintLayer(); }
  }

  /* ------------------------------- 启动 ------------------------------- */
  function injectCss() {
    if (document.querySelector('link[data-cmp-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.setAttribute('data-cmp-css', '1');
    link.href = '/static/css/canvas-img-compare.css?v=' + (window.__ASSET_V__ || VERSION);
    (document.head || document.body).appendChild(link);
  }

  function boot() {
    if (window.__cmp2) return;
    injectCss();
    document.addEventListener('click', onClick, true);
    /* Esc / 方向键挂在 window 捕获阶段：msel 的 Esc（清空选中）挂在 document 捕获，
       同元素同阶段按注册顺序，这里必须抢在它前面，否则关浮层会顺手清掉选中集。 */
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('msel:change', onSelChange);
    /* line 的事件绑在浮层容器上（委托）：ensureMask 重建也不丢 */
    document.addEventListener('pointerdown', function (e) { onLineDown(e); }, true);
    document.addEventListener('pointermove', onLineMove, true);
    document.addEventListener('pointerup', onLineUp, true);
    document.addEventListener('pointercancel', onLineUp, true);

    window.__cmp2 = {
      version: VERSION,
      open: function () {
        var p = mediaPair();
        if (p) open(p);
        else toast('选中里没有两张同类的媒体（都是图 / 都是视频）', true);
      },
      /* 同框对比：左右并排、同屏同步播放（浮层右上角也能在 滑动 / 同框 间切换） */
      openSide: function () {
        var p = mediaPair();
        if (p) open(p, { mode: 'side' });
        else toast('选中里没有两张同类的媒体（都是图 / 都是视频）', true);
      },
      /* 右键菜单入口：按两个 id 直接比，不要求它们在选中集里。
         opts.mode 可传 'side' 开同框；任一没媒体、或两者不同类，就回 false，
         由调用方决定提示什么。 */
      compare: function (ida, idb, opts) {
        var p = pairOf(ida, idb);
        if (!p) return false;
        open(p, opts);
        return true;
      },
      compareVersions: compareVersions,
      modeOf: function () { return mode; },
      setMode: setMode,
      versionsOf: function (id) { return versionsOf(nodeById(id)); },
      pairOf: pairOf,
      mediaOf: mediaOf,
      imageUrlOf: imageUrlOf,
      videoUrlOf: videoUrlOf,
      /* 一个 id 的媒体类型（'image' / 'video' / ''）：菜单侧用它筛候选 */
      kindOf: function (id) {
        var m = mediaOf(nodeById(id));
        return m ? m.kind : '';
      },
      close: close,
      isOpen: isOpen,
      pair: mediaPair,
      /* 视频调试口：探针要读两路是否同步 / 是否在播 */
      videoState: function () {
        if (!isVideo() || !els) return null;
        return {
          a: { t: els.vidA.currentTime, d: els.vidA.duration || 0, paused: els.vidA.paused },
          b: { t: els.vidB.currentTime, d: els.vidB.duration || 0, paused: els.vidB.paused },
          playing: playing(),
          swapped: swapped
        };
      },
      togglePlay: togglePlay
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
