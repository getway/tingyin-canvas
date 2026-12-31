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
  /* 普通生成（画布直接点「生成」）不经 watch()，任务号只能从轮询报文里认领。
     卡片右上角「停止」靠它才有出口——以前只有派生任务（插帧 / 长视频段）带任务号，
     普通视频卡在预览帧铺上来之后，基线 badge 里的 × 又被盖住，等于没有取消入口。 */
  var taskIds = Object.create(null);
  var cancelling = Object.create(null);   // nodeId -> 已发取消的任务号（等终态，别再露按钮）
  /* 失败的卡：nodeId → 一句话原因。任务失败时不再把占位卡静默撤掉——卡留在画布上
     带着红条，用户回头能看见「刚点的那次怎么没了」。刷新后由 resumePending 重放。 */
  var failed = Object.create(null);
  var badges = Object.create(null);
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
  /* 卡头那行标题（`h3-node-head > b`）：占位卡的 label 与标题本来就是同一句话，
     状态行里再念一遍就是「扩图画板 · 扩图 / 扩图画板 · 扩图 · 排队中」两行重复。
     这里读一次头部文字，前缀撞了就只留状态本身（截断口径也要认：标题会被切到 24 字）。 */
  function headOf(nodeId) {
    var host = nodeEl(nodeId);
    var b = host && host.querySelector('.h3-node-head b');
    return b ? String(b.textContent || '').replace(/\s+/g, '') : '';
  }

  /* 一行文案收成纯函数（tag / 卡头标题 / 状态 / 百分比 / 有没有帧 / 秒数 / ETA /
     阶段名 / 是否藏百分比）：判据只写一遍，门禁也能在 node 里直接跑真行为，
     不必把正则复制进测试。
     · 前缀跟卡头标题撞了就不念（同一句话写两遍）；
     · omitPct 用在空卡：百分比已经摆在环里的大字上。 */
  function captionOf(tag, head, status, pct, hasFrame, secs, eta, phaseLabel, omitPct) {
    var t = String(tag || '').replace(/\s+/g, '');
    var h = String(head || '').replace(/\s+/g, '');
    if (h && t && (h === t || h.indexOf(t) === 0 || t.indexOf(h) === 0)) tag = '';
    var tick = Number(secs) > 0 ? ' ' + Number(secs) + 's' : '';
    var left = etaText(eta);
    /* omitPct：空卡把百分比摆在环里的大字上，状态行再说一遍 42% 就是同一句话写两遍 */
    var showPct = pct > 0 && !omitPct;
    var base;
    if (status === 'running') {
      if (phaseLabel) {
        /* 后端知道自己在哪个阶段（准备 / 加载模型 / 采样 / 解码 / 编码）就照它说。
           百分比封顶 99，100 只可能来自任务终态——所以这里不再有「收尾中 100%」
           那种既没信息量又像卡死的写法。 */
        base = phaseLabel + (showPct ? ' ' + pct + '%' + left : (left || tick));
      } else if (showPct) {
        base = (hasFrame ? '生成中 ' : '采样中 ') + pct + '%' + left;
      } else if (pct > 0) {
        base = (hasFrame ? '生成中' : '采样中') + (left || tick);
      } else {
        base = '执行中' + tick;
      }
    } else {
      base = '排队中' + tick;
    }
    return tag ? tag + ' · ' + base : base;
  }

  function labelOf(nodeId, status, pct, hasFrame, eta, phaseLabel, omitPct) {
    var tag = (tags[nodeId] && tags[nodeId].tag) || '';
    return captionOf(tag, tag ? headOf(nodeId) : '', status, pct, hasFrame,
                     elapsedOf(nodeId), eta, phaseLabel, omitPct);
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
    var span = bar.querySelector('.cgp-err-msg');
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

  /* --------------------------- 卡上取消 ---------------------------
     排队/执行中的任务在这张卡上就有个出口（后端 `/api/gen/tasks/<id>/cancel`
     本来就存在，此前只能去任务中心翻列表）。图层只管发请求，撤卡交给
     trackPending 那条链：状态变 cancelled 后 waitTask reject、dropDerived 连图层一起收掉。 */
  function cancelBtn(el) {
    return el ? el.querySelector('.cgp-cancel') : null;
  }

  function taskIdOf(nodeId) {
    var t = tags[nodeId];
    var id = String((t && t.taskId) || taskIds[nodeId] || '');
    if (id && cancelling[nodeId] === id) return '';
    return id;
  }

  /* 按钮跟任务号同步：有任务才露出来，任务换了或图层重建了要重置 */
  function syncCancel(el, nodeId) {
    var btn = cancelBtn(el);
    if (!btn) return;
    var taskId = taskIdOf(nodeId);
    if (!taskId) { btn.hidden = true; return; }
    if (btn.dataset.task === taskId && !btn.disabled) { btn.hidden = false; return; }
    btn.hidden = false;
    btn.disabled = false;
    btn.dataset.task = taskId;
    btn.textContent = '停止';
    btn.title = '停止这个任务（结果不会保留）';
  }

  function cancelTask(nodeId) {
    var taskId = taskIdOf(nodeId);
    if (!taskId) return;
    cancelling[nodeId] = taskId;    /* 请求发出后按钮立刻失效，连点不会再发第二条 */
    var t = tags[nodeId];
    if (t) t.taskId = '';
    if (taskIds[nodeId] === taskId) taskIds[nodeId] = '';
    var btn = cancelBtn(layers[nodeId]);
    if (btn) { btn.disabled = true; btn.textContent = '…'; btn.title = '正在停止…'; }
    originalFetch('/api/gen/tasks/' + encodeURIComponent(taskId) + '/cancel', { method: 'POST' })
      .then(function (res) {
        if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : '?'));
      })
      .catch(function () {
        /* 失败（任务已经结束 / 后端撤了这条）：按钮放回去，让用户能再点一次 */
        if (cancelling[nodeId] === taskId) delete cancelling[nodeId];
        if (tags[nodeId]) tags[nodeId].taskId = taskId;
        taskIds[nodeId] = taskId;
        var b = cancelBtn(layers[nodeId]);
        if (b) { b.disabled = false; b.textContent = '停止'; b.title = '没停掉，再点一次'; }
      });
  }

  /* 长视频子节点卡底部有 72px 状态/提示词条、卡外还有 20px 元信息行：
     直接把预览层挂进 .h3-media 内，天然只盖媒体区，绝不压住底部状态条或按钮。 */
  function mountOf(host) {
    if (!host) return null;
    if (host.classList && host.classList.contains('lf-child-node')) {
      var m = host.querySelector && host.querySelector('.h3-media');
      if (m) return m;
    }
    return host;
  }

  function build(nodeId) {
    var host = nodeEl(nodeId);
    var mount = mountOf(host);
    if (!mount) return null;
    var el = document.createElement('div');
    el.className = 'cgp-layer';
    var bar = document.createElement('div');
    bar.className = 'cgp-bar';
    bar.appendChild(document.createElement('i'));
    var msgSpan = document.createElement('span');
    msgSpan.className = 'cgp-err-msg';
    bar.appendChild(msgSpan);
    /* 失败卡上的出口：重试 + 复制错误全文 + AI 诊断。
       重试只在提交方给了重试入口时显示（工具/占位卡失败会带；没有可重放请求的失败
       不显示，免得点了还是同一个错）。复制/AI 诊断默认随红条一起 hidden，
       paintFailed 才显。 */
    var acts = document.createElement('span');
    acts.className = 'cgp-err-acts';
    acts.hidden = true;
    var retryBtn = errActionBtn('retry', '用这次的提交信息重新跑一遍', '重试');
    retryBtn.hidden = true;
    acts.appendChild(retryBtn);
    acts.appendChild(errActionBtn('copy', '复制错误信息（含完整原因）', '复制'));
    acts.appendChild(errActionBtn('diag', '让 AI 助手看这段错误和这次提交的参数，给出原因与改法', 'AI 诊断'));
    acts.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest && ev.target.closest('[data-err-act]');
      if (!b) return;
      /* 覆盖层整体 pointer-events:none 只给按钮开了 auto，这里再吞掉冒泡，
         免得点按钮变成选中卡片 / 拖动节点。 */
      ev.preventDefault();
      ev.stopPropagation();
      var act = b.getAttribute('data-err-act');
      if (act === 'retry') retryNode(nodeId);
      else if (act === 'copy') copyErrText(nodeId);
      else if (act === 'diag') diagnoseNode(nodeId);
    });
    bar.appendChild(acts);
    el.appendChild(bar);
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cgp-cancel';
    cancel.hidden = true;
    cancel.addEventListener('click', function (ev) {
      /* 卡片本身有点选/拖拽，按钮只管取消：吞掉这一个事件的冒泡 */
      ev.preventDefault();
      ev.stopPropagation();
      cancelTask(nodeId);
    });
    el.appendChild(cancel);
    mediaFor(el, 'image');          // 先备一个 <img>：没帧时由 .cgp-bare 藏起来
    layers[nodeId] = el;
    mount.appendChild(el);
    return el;
  }

  /* 节点每次 renderNodeLocal 会重建 innerHTML，图层会被冲掉：
     所以每来一次轮询都确认它还挂在原地，不在就重挂一份（图 URL 记在 data-src 上，
     重挂后能立刻命中缓存，不会闪）。 */
  function ensure(nodeId) {
    var el = layers[nodeId];
    var host = nodeEl(nodeId);
    var mount = mountOf(host);
    if (!mount) return null;
    if (el && el.parentNode === mount) return el;
    var src = el ? (el.getAttribute('data-media-src') || '') : '';
    var kind = el ? (el.getAttribute('data-media-kind') || 'image') : 'image';
    if (el && el.parentNode) el.parentNode.removeChild(el);
    var fresh = build(nodeId);
    if (fresh && src) setMedia(fresh, src, kind);
    return fresh;
  }

  function paint(nodeId, data) {
    var status = String(data && data.status || '');
    if (!RUNNING[status]) {
      drop(nodeId);
      delete taskIds[nodeId];
      delete cancelling[nodeId];
      return;
    }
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
    syncCancel(el, nodeId);                         // 图层可能被节点重渲染重建过
    var bare = !(preview && preview.url);
    var label = labelOf(nodeId, status, pct, !!(preview && preview.url),
                        Number(progress.eta_s) || 0, String(progress.phase_label || ''),
                        bare);                       // 空卡的大字已经念了百分比，状态行不再重复
    if (!bare) {
      el.classList.remove('cgp-bare');
      /* kind 由后端给（mp4 → video）：前端不去嗅扩展名，免得同一条约定写两遍 */
      setMedia(el, preview.url, preview.kind === 'video' ? 'video' : 'image');
      el.setAttribute('data-pct', '');
      var bar = el.querySelector('.cgp-bar');
      var span = bar && bar.querySelector('.cgp-err-msg');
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
    /* 单任务轮询报文自带任务号（id）：普通生成靠它把「停止」露到卡片右上角 */
    var taskId = String(data.id || data.task_id || '');
    if (taskId) {
      taskIds[nodeId] = taskId;
      if (tags[nodeId] && !tags[nodeId].taskId) tags[nodeId].taskId = taskId;
    }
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
     watch(id, '插帧 ×2', taskId) 立刻在节点上铺一层带计时的进度，done(id) 撤掉。
     taskId 给了就在卡片右上角露一个「取消」，没给（拿不到任务号）就只是进度条。
     登记之后照样走轮询那条路——第一次响应到达会把它换成真实状态。 */
  function watch(nodeId, tag, taskId) {
    nodeId = String(nodeId || '');
    if (!nodeId) return;
    tags[nodeId] = { tag: String(tag || ''), t0: Date.now(), taskId: String(taskId || '') };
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
    delete taskIds[nodeId];
    delete cancelling[nodeId];
    clearFailed(nodeId);        // 成功要顺带收掉上一轮留下的红条/角标
  }

  /* --------------------------- 失败态 ---------------------------
     一条任务失败后最需要的是「我刚点的那一次怎么了」。以前是撤卡 + 一条 toast，
     toast 三秒消失、卡也没了，画布上看不出发生过什么，只能去任务中心翻。
     这里把失败钉在卡上：红条 + 一句话原因（悬停看全文），一直留到用户删这张卡。 */
  function brief(message) {
    var s = String(message || '').replace(/\s+/g, ' ').trim();
    if (!s) return '任务失败';
    return s.length > 88 ? s.slice(0, 86) + '…' : s;
  }

  function errActionBtn(act, title, label) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'cgp-err-act';
    b.setAttribute('data-err-act', act);
    b.setAttribute('title', title);
    b.textContent = label;
    return b;
  }

  function toastMsg(msg, bad) {
    try {
      if (window.TingyinDOM && typeof window.TingyinDOM.toast === 'function')
        window.TingyinDOM.toast(msg, !!bad);
    } catch (e) { }
  }

  /* 从节点解析模型 id：与 dock 的 nodeModelId 同一判据（显式绑定优先，再按
     workflow 名反查目录行）。抽成纯函数是为了门禁在 node 里喂假节点跑真行为，
     不复制一份判据到测试里。拿不到就返回空，排查按钮提示先绑模型。 */
  function errModelId(n) {
    if (!n) return '';
    var cm = n.customModel && n.customModel.id;
    if (cm) return String(cm);
    var wf = String(n.workflow || '');
    var spec = wf && window.__cmm && window.__cmm.spec;
    var row = spec ? spec(wf) : null;
    return row ? String(row.id || '') : '';
  }

  function nodeOf(nodeId) {
    var h = window.__h3;
    return h && typeof h.nodeById === 'function' ? h.nodeById(nodeId) : null;
  }

  function fullErr(nodeId) {
    var row = failed[nodeId] || {};
    return String(row.full || row.msg || '任务失败');
  }

  function copyErrText(nodeId) {
    var text = fullErr(nodeId);
    var ok = function () { toastMsg('错误信息已复制'); };
    var no = function () { toastMsg('复制失败，请手动选中', true); };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(ok, no);
        return;
      }
    } catch (e) { }
    /* 无剪贴板权限时降级：临时 textarea + execCommand（跟库里那份同一套兜底） */
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'absolute';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      var done = document.execCommand('copy');
      document.body.removeChild(ta);
      done ? ok() : no();
    } catch (e) { no(); }
  }

  /* AI 诊断：把「错误全文 + 这次提交了什么」整理成一段话，直接交给画布 AI 助手。
     为什么不只是打开工作流体检：体检只按执行端的节点表核对「缺不缺件」，而画布上
     大多数失败是**参数与模板对不上**（枚举差一个前缀、值越界），体检看不见这些。
     助手手里有工作流与任务账本，能把 request 里的实际值一起看。
     上下文统一从 `failed[nodeId].detail` 取（提交方写进来：模型、参数、任务号），
     没写就从节点上反查，最后才退回体检弹窗。 */
  function diagText(nodeId, taskRow) {
    var row = failed[nodeId] || {};
    var n = nodeOf(nodeId);
    return buildDiagText(row.detail || {}, fullErr(nodeId), taskRow, n);
  }

  /* 纯拼装（不读画布状态，门禁直接喂假数据跑）：失败现场 + 任务账本 → 一段问话。
     顺序按「AI 先看到错，再看到这次送了什么」排，参数与契约变量分开列
     （bad_enum 这类错看 vars 就知道是哪个值不对）。 */
  function buildDiagText(detail, full, taskRow, n) {
    detail = detail || {};
    var req = (taskRow && (taskRow.request || taskRow.req)) || {};
    var params = detail.params || req.params || {};
    var vars = req.vars || {};
    var lines = [
      '画布上一个任务失败了，请帮我诊断原因，并给出该怎么改（先只给结论和改法，别直接改我的画布）。',
      '',
      '错误：' + (full || '任务失败'),
      '工作流模型：' + (detail.modelId || errModelId(n) || '未记录') +
        (detail.label ? '（' + detail.label + '）' : ''),
      '工作流文件：' + (detail.workflow || req.workflow_json || (n && n.workflow) || '未记录'),
      '任务号：' + (detail.taskId || (taskRow && taskRow.id) || '未记录'),
      '执行端：' + (detail.endpoint || req.endpoint || '未记录')
    ];
    var keys = Object.keys(params || {});
    if (keys.length) {
      lines.push('提交的参数：' + keys.map(function (k) {
        return k + '=' + JSON.stringify(params[k]);
      }).join('，'));
    }
    var vkeys = Object.keys(vars || {});
    if (vkeys.length) {
      lines.push('落进契约变量的值：' + vkeys.map(function (k) {
        return k + '=' + JSON.stringify(vars[k]);
      }).join('，'));
    }
    if (detail.refs) lines.push('素材：' + detail.refs);
    lines.push('');
    lines.push('（如果这是参数取值与模板枚举不一致，请直接告诉我是哪个参数、模板要什么值。）');
    return lines.join('\n');
  }

  function openAgent(text) {
    var agent = window.__agent;              // 画布页的 AI 助手
    if (agent && typeof agent.send === 'function' && typeof agent.toggle === 'function') {
      try {
        agent.toggle(true);
        agent.send(text);
        return true;
      } catch (e) { /* 落到体检那条路 */ }
    }
    var global = window.__globalAgent;       // 其它页面（应用库）的全局助手
    if (global && typeof global.send === 'function' && typeof global.toggle === 'function') {
      try {
        global.toggle(true);
        global.send(text);
        return true;
      } catch (e) { /* 同上 */ }
    }
    return false;
  }

  function diagnoseNode(nodeId) {
    var row = failed[nodeId] || {};
    var detail = row.detail || {};
    var mid = detail.modelId || errModelId(nodeOf(nodeId));
    /* 有任务号先把账本里的 request 拉回来：那里有真正送进执行器的 vars，
       bad_enum 这类错看那一眼就知道是哪个值不对。拉不到也不拦，照常诊断。 */
    var ready = detail.taskId
      ? fetch('/api/gen/tasks/' + encodeURIComponent(detail.taskId))
        .then(function (res) { return res.json(); })
        .catch(function () { return null; })
      : Promise.resolve(null);
    ready.then(function (taskRow) {
      if (openAgent(diagText(nodeId, taskRow))) return;
      /* 没配助手：退回工作流体检（只查缺不缺件），并提示先配助手。 */
      if (mid && window.__wfHealth) {
        window.__wfHealth.open(mid, { label: detail.label || mid, error: fullErr(nodeId),
                                      fromCanvas: true });
        return;
      }
      copyErrText(nodeId);
      toastMsg('还没配 AI 助手，错误信息已复制，可贴到任意大模型里问', true);
    });
  }

  function paintFailed(el, nodeId) {
    var row = failed[nodeId] || {};
    var msg = row.msg || '任务失败';
    el.classList.remove('cgp-bare');
    el.classList.add('cgp-failed');
    el.setAttribute('data-pct', '');
    el.setAttribute('data-err-text', fullErr(nodeId));  // 全文给复制用（brief 会截断）
    var bar = el.querySelector('.cgp-bar');
    var span = bar && bar.querySelector('.cgp-err-msg');
    if (span && span.textContent !== msg) span.textContent = msg;
    var acts = bar && bar.querySelector('.cgp-err-acts');
    if (acts) acts.hidden = false;
    /* 只有提交方留了可重放请求的失败才露「重试」；没有的不给假按钮 */
    var rb = bar && bar.querySelector('[data-err-act="retry"]');
    if (rb) rb.hidden = !row.retry;
    var fill = bar && bar.querySelector('i');
    if (fill) fill.style.width = '100%';
    el.setAttribute('title', msg);       // 长报错靠悬停看全文
  }

  function idError(nodeId, tries) {
    nodeId = String(nodeId || '');
    if (!nodeId) return;
    var el = ensure(nodeId);
    if (el) { paintFailed(el, nodeId); return; }
    /* 卡片可能比这次调用晚一拍（刚提交完还在渲染），补几次重挂 */
    if (!nodeEl(nodeId) || tries >= 40) return;
    setTimeout(function () { idError(nodeId, tries + 1); }, 150);
  }

  /* 角标：卡片右上角一枚「失败」，点一下收掉。pointer-events 要单独打开——
     覆盖层整体关掉了指针事件（那是为了让拖拽穿透到卡片上）。 */
  function buildBadge(nodeId) {
    var host = nodeEl(nodeId);
    if (!host) return null;
    var el = document.createElement('div');
    el.className = 'cgp-badge';
    el.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();      // 别让点角标变成选中卡片
      clearFailed(nodeId);
    });
    host.appendChild(el);
    badges[nodeId] = el;
    return el;
  }

  function idBadge(nodeId, tries) {
    nodeId = String(nodeId || '');
    if (!nodeId) return;
    var el = badges[nodeId];
    if (!el || !document.contains(el)) {
      if (el && el.parentNode) el.parentNode.removeChild(el);
      delete badges[nodeId];
      el = buildBadge(nodeId);
    }
    if (el) {
      var row = failed[nodeId] || {};
      var msg = row.msg || '任务失败';
      el.textContent = '失败';
      el.setAttribute('title', msg + '\n（点一下收掉这枚角标）');
      el.setAttribute('data-msg', msg);
      return;
    }
    if (!nodeEl(nodeId) || tries >= 40) return;
    setTimeout(function () { idBadge(nodeId, tries + 1); }, 150);
  }

  /* badge=true 用于「卡上已有产物」：只挂角标，不盖内容区。
     opts.detail 是这次失败的现场（模型 / 参数 / 任务号 / 执行端），「AI 诊断」靠它
     把话问对；提交方不传就按节点反查，绝不因此不让按钮出现。 */
  function markFailed(nodeId, message, opts) {
    nodeId = String(nodeId || '');
    if (!nodeId) return;
    var badge = !!(opts && opts.badge);
    failed[nodeId] = {
      msg: brief(message),
      full: String(message == null ? '' : message).replace(/\s+/g, ' ').trim() || '任务失败',
      badge: badge,
      detail: (opts && opts.detail) || null,
      /* 重试入口只活在内存里；失败现场（detail）与可重放请求（node.pending.retry）
         各自落盘，刷新后由 resumePending 重新接回回调 */
      retry: (opts && typeof opts.retry === 'function') ? opts.retry : null
    };
    delete tags[nodeId];
    delete lastData[nodeId];
    delete taskIds[nodeId];
    delete cancelling[nodeId];
    if (badge) {
      drop(nodeId);                          // 万一还挂着进度层，先撤掉
      idBadge(nodeId, 0);
    } else {
      idError(nodeId, 0);
    }
  }

  /* 点失败卡上的「重试」：先清掉这一轮的红条/角标，再把同一张卡交回重放函数。
     重放失败会再次 markFailed（红条重新贴回来），成功则照常走 done / 进度层。 */
  function retryNode(nodeId) {
    nodeId = String(nodeId || '');
    var row = failed[nodeId];
    if (!row || typeof row.retry !== 'function') {
      toastMsg('这条失败没有可重试的提交记录', true);
      return false;
    }
    var fn = row.retry;
    clearFailed(nodeId);
    try {
      var out = fn();
      if (out && typeof out.catch === 'function') out.catch(function () { });
    } catch (e) {
      toastMsg('重试失败：' + (e && e.message ? e.message : e), true);
    }
    return true;
  }

  function clearFailed(nodeId) {
    nodeId = String(nodeId || '');
    if (!nodeId) return;
    delete failed[nodeId];
    drop(nodeId);
    var el = badges[nodeId];
    if (el && el.parentNode) el.parentNode.removeChild(el);
    delete badges[nodeId];
  }

  /* 节点被删 / 切画布后图层缓存会留壳：每隔一会儿扫一遍，不在文档里的丢掉 */
  setInterval(function () {
    Object.keys(layers).forEach(function (id) {
      var el = layers[id];
      if (!el || !document.contains(el)) drop(id);
    });
    /* 失败态也要跟着重挂：节点一旦重渲染（点选整卡重建）图层/角标就被冲掉，
       红条不能只活到下一次点选。 */
    Object.keys(failed).forEach(function (id) {
      if (failed[id] && failed[id].badge) { idBadge(id, 0); return; }
      var el = layers[id];
      if (el && document.contains(el)) return;
      if (nodeEl(id)) idError(id, 0);
    });
  }, 10000);

  window.__cgp = { watch: watch, done: finish, fail: finish, paint: paint,
                   caption: captionOf, error: markFailed, clearError: clearFailed,
                   retry: retryNode,
                   /* 失败卡与底栏共用同一个「AI 诊断」出口：两处都调它，别各写一份提示词 */
                   diagnose: diagnoseNode, copyError: copyErrText,
                   diagText: diagText, buildDiagText: buildDiagText,
                   /* 失败卡动作判据交出口给门禁（纯函数，喂假节点跑真行为）：
                      errModelId 与 dock 的 nodeModelId 同口径，别复制判定到测试。 */
                   errModelId: errModelId };
})();
