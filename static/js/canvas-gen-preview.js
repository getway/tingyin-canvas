/* 生成过程预览（补丁层，不改 h3-canvas.js / h3-canvas.css 基线）
 *
 * 为什么要这层：
 *   一条 H3 视频跑几分钟，生成中的节点一直是空的（或上一版旧图），用户只知道
 *   「还在跑」。后端其实每拿到一帧采样预览图就落一次盘（app/preview_frames.py），
 *   任务轮询的响应里带着 preview.url（缓存版本号在 URL 上）。这里只做一件事：
 *   把那张图铺在对应节点的卡片上，任务一结束就撤掉。
 *
 * 约束（AGENTS.md R3）：
 *   · 不复制生成逻辑、不改基线 DOM 语义：图层是节点内追加的独立 div，随节点移动；
 *   · 只包一层 window.fetch 读任务轮询的 GET 响应，不消费也不改写响应体；
 *   · 没有帧就不占位——基线自己的「生成中 12s」角标还在，别做第二条进度条。
 *
 * 认领方式：响应里的 node_id（画布提交时写在 request.snapshot 里，后端原样回吐）。
 * 云端 / 第三方任务没有这一路帧，拿不到 preview 就当没这回事。
 */
(function () {
  'use strict';

  injectCss();

  var TASK_URL = /\/api\/(?:gen\/tasks|canvas-comfy-tasks)\/([A-Za-z0-9_-]{6,64})(?:$|[?#])/;
  var RUNNING = { queued: 1, submitting: 1, running: 1 };
  var layers = Object.create(null);
  /* 外部登记的运行中节点：{ tag, t0 }。tag 是个前缀（比如「插帧 ×2」），
     t0 用来在没有真实百分比时把「执行中 12s」念出来——插帧那种没有采样步数的
     任务，靠一个诚实的计时比编一个假百分比有用。 */
  var tags = Object.create(null);
  var lastData = Object.create(null);
  var ticker = 0;
  var originalFetch = window.fetch;

  /* 样式运行时注入（h3.html 只静态引两个补丁样式表，其余按这个惯例走） */
  function injectCss() {
    if (document.querySelector('link[data-cgp-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/css/canvas-gen-preview.css?v=' + (window.__ASSET_V__ || '');
    link.setAttribute('data-cgp-css', '1');
    document.head.appendChild(link);
  }

  function nodeEl(id) {
    return document.getElementById('n_' + id);
  }

  function drop(nodeId) {
    var el = layers[nodeId];
    if (el && el.parentNode) el.parentNode.removeChild(el);
    delete layers[nodeId];
  }

  function elapsedOf(nodeId) {
    var t = tags[nodeId];
    if (!t || !t.t0) return 0;
    return Math.max(0, Math.round((Date.now() - t.t0) / 1000));
  }

  /* 剩余时间的粗粒度说法：估得准的是量级，个位数秒只会闪。 */
  function etaText(eta) {
    var sec = Number(eta) || 0;
    if (sec <= 0) return '';
    if (sec < 60) return ' · 约 ' + Math.max(5, Math.round(sec / 5) * 5) + ' 秒';
    var min = sec / 60;
    if (min < 10) return ' · 约 ' + Math.max(1, Math.round(min)) + ' 分';
    return ' · 约 ' + Math.max(5, Math.round(min / 5) * 5) + ' 分钟';
  }

  /* 标签文案：有 tag 就加前缀（「插帧 ×2 · 采样中 12s」），没有就沿用生成节点那套。
     排队也把秒数念出来——队列阶段没有 percent，数字在动至少说明没卡死。
     ETA 只在有采样步数、且后端攒到了同模板的实测比例时才出现（progress.eta_s）。
     阶段名（phaseLabel）由后端给，前端不自己造词：一张卡片说「解码中」还是
     「收尾中」，取决于后端已经推断到哪一步。 */
  function labelOf(nodeId, status, pct, hasFrame, eta, phaseLabel) {
    var tag = (tags[nodeId] && tags[nodeId].tag) || '';
    var secs = elapsedOf(nodeId);
    var tick = secs > 0 ? ' ' + secs + 's' : '';
    var left = etaText(eta);
    var base;
    if (status === 'running') {
      if (phaseLabel) {
        /* 后端知道自己在哪个阶段（准备 / 加载模型 / 采样 / 解码 / 编码）就照它说。
           百分比封顶 99，100 只可能来自任务终态——所以这里不再有「收尾中 100%」
           那种既没信息量又像卡死的写法。 */
        base = phaseLabel + (pct > 0 ? ' ' + pct + '%' + left : tick);
      } else if (pct > 0) {
        base = (hasFrame ? '生成中 ' : '采样中 ') + pct + '%' + left;
      } else {
        base = '执行中' + tick;
      }
    } else {
      base = '排队中' + tick;
    }
    return tag ? tag + ' · ' + base : base;
  }

  /* 还没有图像帧：铺一层「进度」而不是留白。采样逐帧预览依赖 ComfyUI 自己的
     preview 推送（--preview-method），拿不到时这里至少把进度摆上，别让节点看着像死了。 */
  function paintBare(el, pct, text) {
    el.classList.add('cgp-bare');
    clearMedia(el);
    el.removeAttribute('data-media-src');
    el.removeAttribute('data-media-kind');
    el.setAttribute('data-pct', pct > 0 ? pct + '%' : '');
    var bar = el.querySelector('.cgp-bar');
    if (!bar) return;
    var span = bar.querySelector('span');
    if (span && span.textContent !== text) span.textContent = text;
    var fill = bar.querySelector('i');
    if (fill) fill.style.width = (pct > 0 ? pct : 6) + '%';
  }

  /* 媒体元素：单帧用 <img>，动图（mp4 / animated webp）用 <video>。
     两种放同一个位置，切换时只换元素，进度条的定位不动。 */
  function mediaFor(el, kind) {
    var want = kind === 'video' ? 'video' : 'img';
    var cur = el.querySelector('img, video');
    if (cur && cur.tagName.toLowerCase() === want) return cur;
    if (cur && cur.parentNode) cur.parentNode.removeChild(cur);
    var node;
    if (want === 'video') {
      node = document.createElement('video');
      /* 静音 + 循环 + 自动播放：预览只回答「这段视频在怎么长」，不需要声音与控件。
         playsinline 少了在 iOS 上会被全屏接管。 */
      node.muted = true;
      node.loop = true;
      node.autoplay = true;
      node.setAttribute('muted', '');
      node.setAttribute('playsinline', '');
      node.setAttribute('preload', 'auto');
    } else {
      node = document.createElement('img');
      node.alt = '';
      node.decoding = 'async';
    }
    el.insertBefore(node, el.querySelector('.cgp-bar') || null);
    return node;
  }

  function clearMedia(el) {
    var m = el.querySelector('img, video');
    if (!m) return null;
    if (m.tagName.toLowerCase() === 'video') {
      try { m.pause(); } catch (e) { /* 已经停了的再 pause 会抛，忽略 */ }
    }
    m.removeAttribute('data-src');
    m.removeAttribute('src');
    return m;
  }

  /* 换帧：URL 的 v 是帧号，同一个 src 不重复赋值（会让 <video> 从头播）。
     地址与类型记在图层上——节点重渲染把图层冲掉时，ensure 靠它原样补回来。 */
  function setMedia(el, url, kind) {
    var m = mediaFor(el, kind);
    el.setAttribute('data-media-kind', kind);
    if (m.getAttribute('data-src') === url) return m;
    el.setAttribute('data-media-src', url);
    m.setAttribute('data-src', url);
    m.src = url;
    if (m.tagName.toLowerCase() === 'video') {
      /* 静音视频允许无交互自动播放；被浏览器拦了我们也不管——首帧仍旧显示着 */
      var played = m.play();
      if (played && played.catch) played.catch(function () { });
    }
    return m;
  }

  function build(nodeId) {
    var host = nodeEl(nodeId);
    if (!host) return null;
    var el = document.createElement('div');
    el.className = 'cgp-layer';
    var bar = document.createElement('div');
    bar.className = 'cgp-bar';
    bar.appendChild(document.createElement('i'));
    bar.appendChild(document.createElement('span'));
    el.appendChild(bar);
    mediaFor(el, 'image');          // 先备一个 <img>：没帧时由 .cgp-bare 藏起来
    layers[nodeId] = el;
    host.appendChild(el);
    return el;
  }

  /* 节点每次 renderNodeLocal 会重建 innerHTML，图层会被冲掉：
     所以每来一次轮询都确认它还挂在原地，不在就重挂一份（图 URL 记在 data-src 上，
     重挂后能立刻命中缓存，不会闪）。 */
  function ensure(nodeId) {
    var el = layers[nodeId];
    var host = nodeEl(nodeId);
    if (!host) return null;
    if (el && el.parentNode === host) return el;
    var src = el ? (el.getAttribute('data-media-src') || '') : '';
    var kind = el ? (el.getAttribute('data-media-kind') || 'image') : 'image';
    if (el && el.parentNode) el.parentNode.removeChild(el);
    var fresh = build(nodeId);
    if (fresh && src) setMedia(fresh, src, kind);
    return fresh;
  }

  function paint(nodeId, data) {
    var status = String(data && data.status || '');
    if (!RUNNING[status]) { drop(nodeId); return; }
    lastData[nodeId] = data;
    var progress = (data && data.progress) || {};
    /* 帧在 progress.preview 里（comfy.progress 合并 tick 时顺手带的），不是任务顶层 */
    var preview = progress.preview || (data && data.preview);
    /* 百分比只认后端的 pct（0–99 的整数，时间口径）。老接口只回 percent 时降级用它；
       两个都没有就显示 0——卡片宁可只念「解码中 24s」，也不铺一条假进度条。 */
    var pct = Number(progress.pct) || 0;
    if (!pct && Number(progress.percent) > 0) {
      pct = Math.min(99, Math.round(Number(progress.percent) * 100));
    }
    var el = ensure(nodeId);
    if (!el) return;                                // 节点不在当前视图/画布上
    var label = labelOf(nodeId, status, pct, !!(preview && preview.url),
                        Number(progress.eta_s) || 0, String(progress.phase_label || ''));
    if (preview && preview.url) {
      el.classList.remove('cgp-bare');
      /* kind 由后端给（mp4 → video）：前端不去嗅扩展名，免得同一条约定写两遍 */
      setMedia(el, preview.url, preview.kind === 'video' ? 'video' : 'image');
      el.setAttribute('data-pct', '');
      var bar = el.querySelector('.cgp-bar');
      var span = bar && bar.querySelector('span');
      if (span && span.textContent !== label) span.textContent = label;
      var fill = bar && bar.querySelector('i');
      if (fill) fill.style.width = (pct > 0 ? pct : 6) + '%';
    } else {
      paintBare(el, pct, label);
    }
  }

  function handle(data) {
    if (!data || typeof data !== 'object') return;
    /* 轮询响应是任务原样 dict：节点号在 request.snapshot 里（列表行才拍平到顶层 node_id） */
    var snap = (data.request && data.request.snapshot) || {};
    var nodeId = String(data.node_id || snap.node_id || '');
    if (!nodeId) return;
    try { paint(nodeId, data); } catch (e) { /* 预览是装饰，出错不影响生成 */ }
  }

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : ((input && input.url) || '');
    var promise = originalFetch.apply(this, arguments);
    if (!TASK_URL.test(url)) return promise;
    return promise.then(function (res) {
      try {
        if (res && res.ok) {
          res.clone().json().then(handle).catch(function () { });
        }
      } catch (e) { /* clone 失败就算了 */ }
      return res;
    });
  };

  /* 每秒重刷一次「执行中 Ns / 收尾中 100% Ns」：没有 percent 的任务（插帧/RIFE、
     VHS 合流）不会推采样步数，只有计时是真话。真实在爬升的百分比交给轮询自己更新。 */
  function startTicker() {
    if (ticker) return;
    ticker = setInterval(function () {
      var ids = Object.keys(tags);
      if (!ids.length) { clearInterval(ticker); ticker = 0; return; }
      ids.forEach(function (id) {
        var d = lastData[id];
        if (!d) return;
        var pct = Number((d.progress || {}).pct) || 0;
        /* 百分比还在爬的时候文案会自己变；只有「没百分比」和「已经 99% 但没结束」
           这两种需要每秒重算，否则秒数永远停在 0。 */
        if (pct > 0 && pct < 99) return;
        try { paint(id, d); } catch (e) { /* 装饰层，出错不影响生成 */ }
      });
    }, 1000);
  }

  /* 外部登记入口（派生节点的「先占坑再跑」用它）：
     watch(id, '插帧 ×2') 立刻在节点上铺一层带计时的进度，done(id) 撤掉。
     登记之后照样走轮询那条路——第一次响应到达会把它换成真实状态。 */
  function watch(nodeId, tag) {
    nodeId = String(nodeId || '');
    if (!nodeId) return;
    tags[nodeId] = { tag: String(tag || ''), t0: Date.now() };
    startTicker();
    try { paint(nodeId, lastData[nodeId] || { status: 'queued' }); } catch (e) { }
    /* 卡片 DOM 可能比登记晚一拍（刚 commit 完还在渲染队列里），补几次重挂 */
    var tries = 0;
    (function attach() {
      if (!tags[nodeId]) return;
      if (ensure(nodeId)) {
        try { paint(nodeId, lastData[nodeId] || { status: 'queued' }); } catch (e) { }
        return;
      }
      if (++tries < 60) setTimeout(attach, 150);
    })();
  }

  function finish(nodeId) {
    nodeId = String(nodeId || '');
    delete tags[nodeId];
    delete lastData[nodeId];
    drop(nodeId);
  }

  /* 节点被删 / 切画布后图层缓存会留壳：每隔一会儿扫一遍，不在文档里的丢掉 */
  setInterval(function () {
    Object.keys(layers).forEach(function (id) {
      var el = layers[id];
      if (!el || !document.contains(el)) drop(id);
    });
  }, 10000);

  window.__cgp = { watch: watch, done: finish, fail: finish, paint: paint };
})();
