/* hardcode-audit: ui-form —— 活动栏是界面形态（tab 名称、分组文案），不是数据配置，审计跳过 */
/* canvas-activity.js —— 画布右上角「活动栏」：任务队列 + 详情抽屉（补丁层，不改 R3 基线）
 *
 * 2026-12-13 第三轮用户口径（照着截图说的）：
 *   「名字太长，默认就是任务；里面有进行中 / 已完成 / 失败等筛选；选择某个后在右侧
 *     形成这个任务的抽屉看详情，避免再跳转到其他页面」。
 *   → 胶囊与面板标题都只写「任务」，在跑的数量退成小数字；
 *   → 筛选补「进行中」；点一行不再 location.href，改为右侧滑出详情抽屉。
 *
 * 2026-12-13 首轮用户口径：「右侧消息栏可以参考 comfyui，有个活动栏」。
 * ComfyUI 的活动栏长这样：顶栏一颗「N 个跑着的任务」的胶囊 → 点开是任务队列，
 * 队列里分「全部 / 已完成 / 失败」，按天分组，每行一张缩略图 + 名字 + 耗时。
 *
 * 这里照做，数据不另开一套：读 `/api/task-center/tasks`（全渠道一本账），
 * 详情读同一个账本的 `/api/task-center/tasks/{id}`，点「在画布定位」回到那个节点。
 *
 * 三条不做的事：
 *   · 不自己拼任务号、不猜状态 —— 状态文案一律用账本的 `status_label`；
 *   · 不动消息铃铛（`message-bell.js` 只收系统公告，任务结果只在这里出现一次）；
 *   · 不往基线 h3-canvas.js 里加一行：胶囊挂在顶栏右列，面板与抽屉 body-fixed
 *     （`.h3-side` / 顶栏都是 overflow:hidden，挂里面会被裁）。
 */
(function () {
  'use strict';

  if (window.__canvasActivity) return;

  var LIST_MS = 3000;      // 面板开着时的刷新间隔（有任务在跑就更快）
  var BADGE_MS = 15000;    // 有任务在跑时刷新胶囊数字的间隔（空闲翻倍，见 ready）
  var API = '/api/task-center/tasks';

  var state = { rows: [], summary: null, filter: 'all', total: 0, timer: 0, busy: false };
  var pill = null, panel = null, listEl = null, tabsEl = null, sumEl = null, openAt = 0;
  var hostMode = '';

  function $(id) { return document.getElementById(id); }
  function esc(v) { return window.TingyinDOM.escNoQuote(v); }
  function api(url) { return window.TingyinAPI.softRaw(url); }

  /* 缩略图只认图/视频：账本里的 outputs 还带着 .txt（节点日志），拿它当封面会是破图 */
  function firstMedia(row) {
    var outs = (row && row.outputs) || [];
    for (var i = 0; i < outs.length; i++) {
      var u = String(outs[i] || '');
      if (!u) continue;
      if (/\.(png|jpe?g|webp|gif|bmp|avif)(\?|$)/i.test(u)) return { url: u, kind: 'image' };
      if (/\.(mp4|webm|mov|m4v)(\?|$)/i.test(u)) return { url: u, kind: 'video' };
    }
    var pv = String((row && row.preview) || '');
    return pv ? { url: pv, kind: 'image' } : null;
  }

  /* 名字：有产物就用产物文件名（和 ComfyUI 一致），没有就用工作流名。
     工作流名在账本里是路径（canvas/WF-13-….json / 一长串中文），去掉目录和后缀。 */
  function titleOf(row) {
    var media = firstMedia(row);
    if (media) {
      var base = String(media.url).split('?')[0].split('/').pop();
      if (base) return base;
    }
    var name = String((row && row.name) || '').split('?')[0];
    name = name.split('/').pop().replace(/\.(json|config\.json)$/i, '');
    if (name) return name;
    var mid = String((row && row.model_id) || '');
    return mid.split('/').pop() || '任务';
  }

  function isRunning(row) {
    var s = String((row && row.status) || '');
    return s === 'running' || s === 'queued' || s === 'submitting';
  }

  function durText(row) {
    var s = row && (row.run_s != null ? row.run_s : row.elapsed_s);
    if (s == null || s === '') return '';
    var n = Math.max(0, Math.round(Number(s) || 0));
    if (n < 60) return n + 's';
    var m = Math.floor(n / 60), rest = n % 60;
    if (m < 60) return m + ':' + String(rest).padStart(2, '0');
    return Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') + ':' + String(rest).padStart(2, '0');
  }

  function clockText(ts) {
    var d = new Date((Number(ts) || 0) * 1000);
    if (isNaN(d.getTime()) || !ts) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /* 「今天 / 昨天 / 12-11」——按本地日期切，不用后端再算一份 */
  function dayKey(ts) {
    var d = new Date((Number(ts) || 0) * 1000);
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var that = new Date(d.getTime()); that.setHours(0, 0, 0, 0);
    var diff = Math.round((today - that) / 86400000);
    if (diff === 0) return '今天';
    if (diff === 1) return '昨天';
    return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  /* ------------------------------ 样式 ------------------------------ */
  var STYLE_ID = 'h3ActStyle';
  function injectStyle() {
    if ($(STYLE_ID)) return;
    var css = ''
      + '.h3-act-pill{display:flex;align-items:center;gap:6px;height:30px;padding:0 11px;'
      + 'border:1px solid var(--line,rgba(255,255,255,.13));border-radius:9px;background:var(--pill,#212126);'
      + 'color:var(--text2,#a7a7b0);font:12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;}'
      + '.h3-act-pill:hover{background:var(--pill-hi,#2c2c33);color:var(--text,#ececef);}'
      + '.h3-act-pill[aria-expanded="true"]{border-color:var(--accent,#5b8cff);color:var(--accent,#5b8cff);}'
      + '.h3-act-pill svg{width:15px;height:15px;flex:none;}'
      + '.h3-act-pill em{font-style:normal;color:var(--accent,#5b8cff);font-weight:600;}'
      + '.h3-act-pill.is-idle em{color:var(--text3,#6f6f7a);font-weight:400;}'
      + '.h3-act-pill i.live{width:6px;height:6px;border-radius:50%;background:var(--accent,#5b8cff);'
      + 'animation:h3ActPulse 1.4s ease-in-out infinite;}'
      + '@keyframes h3ActPulse{0%,100%{opacity:.25}50%{opacity:1}}'
      + '.h3-act-panel{position:fixed;z-index:191;width:min(392px,calc(100vw - 24px));'
      + 'max-height:min(600px,calc(100vh - 24px));display:flex;flex-direction:column;overflow:hidden;'
      + 'background:var(--card,#151518);border:1px solid var(--line2,rgba(255,255,255,.13));border-radius:14px;'
      + 'box-shadow:0 24px 70px rgba(0,0,0,.55);color:var(--text,#ececef);'
      + 'font:12.5px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;}'
      + '.h3-act-panel[hidden]{display:none!important;}'
      + '.h3-act-head{display:flex;align-items:center;gap:8px;padding:12px 14px 10px;}'
      + '.h3-act-head b{font-size:13px;font-weight:600;}'
      + '.h3-act-head small{color:var(--text3,#6f6f7a);font-size:11px;}'
      + '.h3-act-head .spacer{flex:1;}'
      + '.h3-act-x{width:24px;height:24px;border:0;border-radius:7px;background:transparent;'
      + 'color:var(--text3,#6f6f7a);cursor:pointer;font-size:15px;line-height:1;}'
      + '.h3-act-x:hover{background:var(--st-wash,rgba(255,255,255,.06));color:var(--text,#ececef);}'
      + '.h3-act-tabs{display:flex;gap:6px;padding:0 14px 9px;}'
      + '.h3-act-tab{height:25px;padding:0 10px;border-radius:7px;border:1px solid transparent;background:transparent;'
      + 'color:var(--text3,#6f6f7a);font-size:11.5px;cursor:pointer;}'
      + '.h3-act-tab:hover{color:var(--text,#ececef);}'
      + '.h3-act-tab.on{background:var(--accent-soft,rgba(91,140,255,.16));color:var(--st-on-accent,#cbdaff);}'
      + '.h3-act-tab span{opacity:.7;margin-left:3px;}'
      + '.h3-act-list{flex:1;min-height:90px;overflow:auto;overscroll-behavior:contain;'
      + 'border-top:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.h3-act-day{padding:9px 14px 4px;color:var(--text3,#6f6f7a);font-size:10.5px;letter-spacing:.04em;}'
      + '.h3-act-row{display:flex;gap:10px;width:100%;padding:8px 14px;border:0;border-bottom:1px solid'
      + ' var(--line,rgba(255,255,255,.075));background:transparent;color:inherit;text-align:left;cursor:pointer;}'
      + '.h3-act-row:hover{background:var(--st-wash,rgba(255,255,255,.055));}'
      + '.h3-act-thumb{flex:none;width:38px;height:38px;border-radius:8px;overflow:hidden;'
      + 'background:var(--pill,#212126);display:grid;place-items:center;color:var(--text3,#6f6f7a);}'
      + '.h3-act-thumb img,.h3-act-thumb video{width:100%;height:100%;object-fit:cover;display:block;}'
      + '.h3-act-thumb svg{width:17px;height:17px;}'
      + '.h3-act-main{flex:1;min-width:0;}'
      + '.h3-act-name{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}'
      + '.h3-act-meta{margin-top:2px;display:flex;align-items:center;gap:6px;color:var(--text3,#6f6f7a);font-size:10.5px;}'
      + '.h3-act-meta .st{display:inline-flex;align-items:center;gap:4px;}'
      + '.h3-act-meta .dot{width:6px;height:6px;border-radius:50%;background:var(--text3,#6f6f7a);}'
      + '.h3-act-row.is-running .dot{background:var(--accent,#5b8cff);animation:h3ActPulse 1.4s ease-in-out infinite;}'
      + '.h3-act-row.is-ok .dot{background:var(--tone-ok,#41d19a);}'
      + '.h3-act-row.is-fail .dot{background:var(--tone-danger,#ff5c5c);}'
      + '.h3-act-row.is-fail .h3-act-name{color:var(--tone-danger,#ffb3b3);}'
      + '.h3-act-empty{padding:34px 16px;text-align:center;color:var(--text3,#6f6f7a);}'
      + '.h3-act-foot{display:flex;align-items:center;gap:8px;padding:9px 14px;'
      + 'border-top:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.h3-act-foot small{color:var(--text3,#6f6f7a);font-size:10.5px;}'
      + '.h3-act-foot .spacer{flex:1;}'
      + '.h3-act-link{color:var(--st-on-accent,#cbdaff);font-size:11.5px;text-decoration:none;}'
      + '.h3-act-link:hover{text-decoration:underline;}'
      /* --- 详情抽屉（2026-12-13 第三轮：点某条任务在右侧展开，不再跳页面） --- */
      + '.h3-act-drawer{position:fixed;top:0;right:0;bottom:0;z-index:196;width:min(430px,100vw);'
      + 'display:flex;flex-direction:column;overflow:hidden;background:var(--card,#151518);'
      + 'border-left:1px solid var(--line2,rgba(255,255,255,.13));box-shadow:-18px 0 60px rgba(0,0,0,.5);'
      + 'color:var(--text,#ececef);font:12.5px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;'
      + 'animation:h3ActIn .2s ease both;}'
      + '.h3-act-drawer[hidden]{display:none!important;}'
      + '@keyframes h3ActIn{from{transform:translateX(22px);opacity:.3}to{transform:none;opacity:1}}'
      + '.h3-act-dhead{display:flex;align-items:flex-start;gap:10px;padding:13px 14px 11px;'
      + 'border-bottom:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.h3-act-dhead .h3-act-thumb{width:44px;height:44px;}'
      + '.h3-act-dhead.is-running .h3-act-thumb{box-shadow:inset 0 0 0 1px var(--accent,#5b8cff);}'
      + '.h3-act-dhead.is-fail .h3-act-thumb{box-shadow:inset 0 0 0 1px var(--tone-danger,#ff5c5c);}'
      + '.h3-act-dtitle{flex:1;min-width:0;}'
      + '.h3-act-dtitle b{display:block;font-size:13px;font-weight:600;overflow:hidden;'
      + 'text-overflow:ellipsis;white-space:nowrap;}'
      + '.h3-act-dtitle small{display:block;margin-top:3px;color:var(--text3,#6f6f7a);font-size:11px;}'
      + '.h3-act-dbody{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding-bottom:8px;}'
      + '.h3-act-dsec{padding:11px 14px;border-bottom:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.h3-act-dsec:last-child{border-bottom:0;}'
      + '.h3-act-dsec h5{margin:0 0 7px;font-size:10.5px;font-weight:600;letter-spacing:.05em;'
      + 'color:var(--text3,#6f6f7a);text-transform:uppercase;}'
      + '.h3-act-kv{display:grid;grid-template-columns:66px minmax(0,1fr);gap:3px 10px;font-size:11.5px;}'
      + '.h3-act-kv span{color:var(--text3,#6f6f7a);}'
      + '.h3-act-kv b{font-weight:500;color:var(--text,#ececef);word-break:break-all;}'
      + '.h3-act-err{margin:0;padding:8px 10px;border-radius:8px;background:rgba(255,92,92,.12);'
      + 'color:var(--tone-danger-t,#ffb3b3);font-size:11.5px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-all;}'
      + '.h3-act-outs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;}'
      + '.h3-act-out{position:relative;display:block;aspect-ratio:1/1;border-radius:8px;overflow:hidden;'
      + 'background:var(--pill,#212126);text-decoration:none;}'
      + '.h3-act-out img,.h3-act-out video{width:100%;height:100%;object-fit:cover;display:block;}'
      + '.h3-act-out em{position:absolute;left:4px;bottom:4px;font-style:normal;font-size:9.5px;'
      + 'padding:1px 4px;border-radius:4px;background:rgba(0,0,0,.55);color:#fff;}'
      + '.h3-act-out-name{display:grid;place-items:center;width:100%;height:100%;padding:4px;'
      + 'font-size:10px;color:var(--text3,#6f6f7a);text-align:center;word-break:break-all;}'
      /* 文本/音频这类非媒体产物不占图片格：一行一个文件名，点开看内容 */
      + '.h3-act-files{list-style:none;margin:6px 0 0;padding:0;font-size:11.5px;}'
      + '.h3-act-files li{display:flex;align-items:center;gap:8px;padding:3px 0;'
      + 'border-bottom:1px solid var(--line,rgba(255,255,255,.06));}'
      + '.h3-act-files li:last-child{border-bottom:0;}'
      + '.h3-act-files a{flex:1;min-width:0;color:var(--st-on-accent,#cbdaff);text-decoration:none;'
      + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}'
      + '.h3-act-files a:hover{text-decoration:underline;}'
      + '.h3-act-files em{flex:none;font-style:normal;font-size:9.5px;padding:1px 5px;border-radius:4px;'
      + 'background:var(--pill,#212126);color:var(--text3,#6f6f7a);}'
      + '.h3-act-text{margin:0;padding:8px 10px;border-radius:8px;background:var(--pill,#212126);'
      + 'color:var(--text,#ececef);font-size:11.5px;line-height:1.6;white-space:pre-wrap;'
      + 'word-break:break-word;max-height:140px;overflow:auto;}'
      + '.h3-act-text + .h3-act-text{margin-top:6px;}'
      + '.h3-act-flow{list-style:none;margin:0;padding:0;font-size:11px;}'
      + '.h3-act-flow li{display:flex;align-items:flex-start;gap:8px;min-width:0;padding:3px 0;color:var(--text3,#6f6f7a);}'
      + '.h3-act-flow time{flex:none;font-variant-numeric:tabular-nums;}'
      + '.h3-act-flow b{flex:1;min-width:0;font-weight:500;color:var(--text2,#a7a7b0);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-all;line-height:1.45;}'
      + '.h3-act-dfoot{display:flex;align-items:center;gap:8px;padding:10px 14px;'
      + 'border-top:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.h3-act-dfoot .spacer{flex:1;}'
      + '.h3-act-btn{display:inline-flex;align-items:center;justify-content:center;height:27px;padding:0 10px;border-radius:8px;'
      + 'border:1px solid var(--line2,rgba(255,255,255,.13));background:var(--pill,#212126);'
      + 'color:var(--text,#ececef);font-size:11.5px;line-height:1;cursor:pointer;text-decoration:none;}'
      + '.h3-act-btn:hover{background:var(--pill-hi,#2c2c33);}'
      + '.h3-act-hint{margin:0;color:var(--text3,#6f6f7a);font-size:11.5px;}';
    var tag = document.createElement('style');
    tag.id = STYLE_ID;
    tag.textContent = css;
    document.head.appendChild(tag);
  }

  /* ------------------------------ 渲染 ------------------------------ */
  function visibleRows() {
    return state.rows.filter(function (row) {
      if (state.filter === 'running') return isRunning(row);
      if (state.filter === 'done') return String(row.status) === 'succeeded';
      if (state.filter === 'fail') return String(row.status) === 'failed' || String(row.status) === 'cancelled';
      return true;
    });
  }

  function rowHtml(row) {
    var media = firstMedia(row);
    var status = String(row.status || '');
    var cls = isRunning(row) ? ' is-running'
      : (status === 'succeeded' ? ' is-ok' : (status === 'failed' || status === 'cancelled' ? ' is-fail' : ''));
    /* 视频别拿 <img> 装 mp4：浏览器画不出首帧，只会留一个破图图标（真机截图里
       doubao_*.mp4 那一行就是）。<video preload="metadata"> 才出首帧。 */
    var thumb = media
      ? (media.kind === 'video'
        ? '<video src="' + esc(media.url) + '" muted playsinline preload="metadata"></video>'
        : '<img src="' + esc(media.url) + '" alt="" loading="lazy">')
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">'
        + '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 15l4.5-4 4 3.5 3-2.5 4.5 4"/></svg>';
    var label = String(row.status_label || '');
    var parts = [];
    if (label) parts.push('<span class="st"><i class="dot"></i>' + esc(label) + '</span>');
    var dur = durText(row);
    if (dur) parts.push(esc(dur));
    var clock = clockText(row.started_at || row.created_at);
    if (clock) parts.push(esc(clock));
    if (row.progress_text && isRunning(row)) parts.push(esc(String(row.progress_text).slice(0, 18)));
    var src = String(row.source_label || '');
    if (src) parts.push(esc(src));
    if (hostMode === 'home' && row.snapshot_label) parts.push(esc(String(row.snapshot_label)));
    return '<button type="button" class="h3-act-row' + cls + '" data-id="' + esc(row.task_id || row.id || '') + '"'
      + ' data-node="' + esc(row.node_id || '') + '" title="' + esc(String(row.error || titleOf(row))) + '">'
      + '<span class="h3-act-thumb">' + thumb + '</span>'
      + '<span class="h3-act-main"><span class="h3-act-name">' + esc(titleOf(row)) + '</span>'
      + '<span class="h3-act-meta">' + parts.join('<span>·</span>') + '</span></span></button>';
  }

  function emptyText() {
    if (state.filter === 'running') return '现在没有在跑的任务';
    if (state.filter === 'done') return '还没有完成的任务';
    if (state.filter === 'fail') return '没有失败的任务';
    return '还没有任务';
  }

  function render() {
    if (!listEl) return;
    var rows = visibleRows();
    if (!rows.length) {
      listEl.innerHTML = '<div class="h3-act-empty">' + esc(emptyText()) + '</div>';
      return;
    }
    /* 按天分组：运行中的永远在最前（用户点开活动栏就是要看「现在在跑什么」） */
    var out = [], day = '', runningDone = false;
    rows.sort(function (a, b) {
      var ra = isRunning(a) ? 0 : 1, rb = isRunning(b) ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return Number(b.started_at || b.created_at || 0) - Number(a.started_at || a.created_at || 0);
    });
    rows.forEach(function (row) {
      if (!isRunning(row) || runningDone) {
        var key = isRunning(row) ? '进行中' : dayKey(row.started_at || row.created_at);
        if (key !== day) { day = key; out.push('<div class="h3-act-day">' + esc(key) + '</div>'); }
      }
      if (!isRunning(row)) runningDone = true;
      out.push(rowHtml(row));
    });
    listEl.innerHTML = out.join('');
  }

  function renderTabs() {
    if (!tabsEl) return;
    var s = (state.summary && state.summary.by_status) || {};
    var counts = {
      all: state.summary ? state.summary.count : state.rows.length,
      running: state.summary ? (state.summary.active || 0) : state.rows.filter(isRunning).length,
      done: s.succeeded || 0,
      fail: (s.failed || 0) + (s.cancelled || 0)
    };
    /* 2026-12-13 第三轮用户口径：筛选要有「进行中 / 已完成 / 失败」，全部仍然留着兜底 */
    var defs = [['all', '全部'], ['running', '进行中'], ['done', '已完成'], ['fail', '失败']];
    tabsEl.innerHTML = defs.map(function (d) {
      return '<button type="button" class="h3-act-tab' + (state.filter === d[0] ? ' on' : '') + '"'
        + ' data-filter="' + d[0] + '">' + d[1] + '<span>' + (counts[d[0]] || 0) + '</span></button>';
    }).join('');
    if (sumEl) {
      var active = state.summary ? state.summary.active : 0;
      sumEl.textContent = active ? active + ' 个在跑' : '空闲';
    }
  }

  /* 胶囊文案固定「任务」（用户：「名字太长，默认就是任务」）：
     在跑的数量退成右侧一个小数字，不再写成一句话把胶囊撑长。 */
  function renderPill() {
    if (!pill) return;
    var active = state.summary ? Number(state.summary.active || 0) : 0;
    pill.classList.toggle('is-idle', !active);
    pill.innerHTML = (active ? '<i class="live"></i>' : '')
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">'
      + '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M7.5 9.5h6M7.5 13h9M7.5 16.5h4"/></svg>'
      + '<span>任务</span>' + (active ? '<em>' + active + '</em>' : '');
    pill.title = active ? '任务队列：' + active + ' 个在跑（点开看全部 / 进行中 / 已完成 / 失败）'
      : '任务队列（全部渠道）';
  }

  function load() {
    if (state.busy) return Promise.resolve();
    state.busy = true;
    return api(API + '?limit=60').then(function (data) {
      state.busy = false;
      if (!data || !Array.isArray(data.items)) return;
      state.rows = data.items;
      state.summary = data.summary || null;
      state.total = data.total || state.rows.length;
      renderPill();
      if (panel && !panel.hidden) { renderTabs(); render(); }
    }).catch(function () { state.busy = false; });
  }

  /* ------------------------------ 浮层 ------------------------------ */
  function close() {
    if (!panel) return;
    panel.hidden = true;
    if (pill) pill.setAttribute('aria-expanded', 'false');
  }

  function place() {
    if (!panel || !pill) return;
    var r = pill.getBoundingClientRect();
    var w = panel.offsetWidth || 392, h = panel.offsetHeight || 420;
    var vw = document.documentElement.clientWidth || window.innerWidth;
    var vh = document.documentElement.clientHeight || window.innerHeight;
    var left = Math.max(8, Math.min(r.right - w, vw - w - 8));
    var top = r.bottom + 8;
    if (top + h > vh - 8) top = Math.max(8, r.top - h - 8);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  /* ------------------------------ 详情抽屉 ------------------------------
     2026-12-13 第三轮用户口径：「选某个后可以在右侧形成这个任务的抽屉看详情，
     避免再跳转到其他页面」。所以点行不再 location.href 去 /tasks，而是在右侧
     滑出一张抽屉，读完就能关；节点还在的话底部给「在画布定位」，点完回画布。
     数据仍走任务中心那本账的同一个详情接口（/api/task-center/tasks/{id}），
     不另拼一份字段，也不在这里重算状态。 */
  var drawer = null, drawerId = '', drawerBack = false;

  function escA(v) { return window.TingyinDOM.esc(v); }

  function fullTime(ts) {
    var d = new Date((Number(ts) || 0) * 1000);
    if (!ts || isNaN(d.getTime())) return '';
    return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
      + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function kindOf(url, kind) {
    var k = String(kind || '');
    var u = String(url || '');
    if (/\.(mp4|webm|mov|m4v)(\?|$)/i.test(u)) return 'video';
    if (/\.(mp3|wav|flac|ogg|m4a|aac)(\?|$)/i.test(u)) return 'audio';
    if (/\.(txt|json|srt|vtt|md|csv)(\?|$)/i.test(u)) return 'text';
    if (/\.(png|jpe?g|webp|gif|bmp|avif)(\?|$)/i.test(u)) return 'image';
    if (k === 'video' || k === 'audio' || k === 'text' || k === 'file') return k;
    return k || 'file';
  }

  function kv(pairs) {
    var rows = pairs.filter(function (p) { return p[1] != null && p[1] !== ''; });
    if (!rows.length) return '<p class="h3-act-hint">没有记录</p>';
    return '<div class="h3-act-kv">' + rows.map(function (p) {
      return '<span>' + esc(p[0]) + '</span><b>' + esc(String(p[1])) + '</b>';
    }).join('') + '</div>';
  }

  function kvLine(obj) {
    if (!obj || !Object.keys(obj).length) return '';
    return Object.keys(obj).map(function (k) { return k + '=' + JSON.stringify(obj[k]); }).join('  ');
  }

  /* 名字只有文件名那一截：账本里 `name` 常是 `canvas/WF-Upscale-….json`（路径），
     整串铺进抽屉要占三行，把「概况」挤成流水账。model_id 同理取末段。 */
  function shortName(v) {
    var s = String(v || '');
    if (!s) return '';
    var base = s.split('?')[0].split('/').pop() || s;
    return base.replace(/\.(json|config\.json)$/i, '') || s;
  }

  /* 出参合并去重：items 带 kind，outputs 是纯 URL（旧记录只有后者） */
  function outUrls(data) {
    var outs = (data.io && data.io.out) || {};
    var list = [], seen = {};
    (outs.items || []).forEach(function (it) {
      if (!it) return;
      var url = typeof it === 'string' ? it : String(it.url || '');
      if (!url || seen[url]) return;
      seen[url] = 1;
      list.push({ url: url, kind: typeof it === 'string' ? '' : String(it.kind || '') });
    });
    (outs.outputs || []).forEach(function (u) {
      if (!u || seen[u]) return;
      seen[u] = 1;
      list.push({ url: String(u), kind: '' });
    });
    return list;
  }

  function bodyHtml(data) {
    var row = data.row || {};
    var io = data.io || {};
    var inArgs = io.in || {}, outArgs = io.out || {};
    var secs = [];

    secs.push('<div class="h3-act-dsec"><h5>概况</h5>' + kv([
      ['状态', String(row.status_label || row.status || '')],
      ['来源', String(row.source_label || '') + (row.endpoint ? ' · ' + row.endpoint : '')],
      ['模型', shortName(row.name)
        + (row.model_id && row.model_id !== row.name ? '（' + shortName(row.model_id) + '）' : '')],
      ['触发页面', String(row.snapshot_label || snapOf(data).label || '')],
      ['发起', fullTime(row.created_at)],
      ['开始', fullTime(row.started_at)],
      ['结束', fullTime(row.finished_at)],
      ['排队', row.queued_s != null ? durText({ run_s: row.queued_s }) : ''],
      ['执行', row.run_s != null ? durText(row)
        : (row.elapsed_s != null ? durText({ run_s: row.elapsed_s }) + (isRunning(row) ? '（进行中）' : '') : '')],
      ['积分', row.cost ? String(row.cost) : ''],
      ['远端任务', String(row.remote_task_id || '')],
      ['任务号', String(row.task_id || '')],
      ['快照', String(row.snapshot_id || '')]
    ]) + '</div>');

    var snap = snapOf(data);
    var assoc = [];
    if (snap.canvas_id || row.canvas_id) assoc.push(['画布', String(row.canvas_id || snap.canvas_id)]);
    if (row.node_id || snap.node_id) assoc.push(['节点', String(row.node_id || snap.node_id)]);
    if (row.model_id) assoc.push(['模型应用', String(row.model_id)]);
    if (assoc.length) secs.push('<div class="h3-act-dsec"><h5>关联</h5>' + kv(assoc) + '</div>');

    if (row.error) {
      secs.push('<div class="h3-act-dsec"><h5>报错</h5><div class="h3-act-err">'
        + esc(row.error) + '</div></div>');
    }
    if (outArgs.degraded) {
      secs.push('<div class="h3-act-dsec"><h5>兜底产物</h5><p class="h3-act-hint">'
        + esc(outArgs.note || '这是该工作流预览里已有的成片，不是本次生成的')
        + (outArgs.degraded_reason ? '（' + esc(outArgs.degraded_reason) + '）' : '') + '</p></div>');
    }

    var outs = outUrls(data);
    if (outs.length) {
      var mediaOuts = outs.filter(function (o) {
        var k = kindOf(o.url, o.kind);
        return k === 'image' || k === 'video';
      });
      var otherOuts = outs.filter(function (o) { return mediaOuts.indexOf(o) < 0; });
      var blocks = [];
      if (mediaOuts.length) {
        blocks.push('<div class="h3-act-outs">' + mediaOuts.slice(0, 9).map(function (o) {
          var k = kindOf(o.url, o.kind);
          var inner = k === 'video'
            ? '<video src="' + escA(o.url) + '" muted playsinline preload="metadata"></video>'
            : '<img src="' + escA(o.url) + '" alt="" loading="lazy">';
          return '<a class="h3-act-out" href="' + escA(o.url) + '" target="_blank" rel="noopener"'
            + ' title="' + escA(o.url) + '">' + inner + '<em>' + esc(k) + '</em></a>';
        }).join('') + '</div>'
          + (mediaOuts.length > 9 ? '<p class="h3-act-hint">还有 ' + (mediaOuts.length - 9) + ' 个，去任务中心看全部</p>' : ''));
      }
      /* 字幕 / 转写 / json 这类别铺成格子：灰方块里挤一个文件名，占满三行还读不出内容 */
      if (otherOuts.length) {
        blocks.push('<ul class="h3-act-files">' + otherOuts.map(function (o) {
          var name = String(o.url).split('?')[0].split('/').pop() || o.url;
          return '<li><a href="' + escA(o.url) + '" target="_blank" rel="noopener"'
            + ' title="' + escA(o.url) + '">' + esc(name) + '</a>'
            + '<em>' + esc(kindOf(o.url, o.kind)) + '</em></li>';
        }).join('') + '</ul>');
      }
      secs.push('<div class="h3-act-dsec"><h5>产物 ' + outs.length + '</h5>'
        + blocks.join('') + '</div>');
    } else if (!isRunning(row)) {
      secs.push('<div class="h3-act-dsec"><h5>产物</h5><p class="h3-act-hint">这条任务没有产出文件。</p></div>');
    }

    if (inArgs.prompt) {
      secs.push('<div class="h3-act-dsec"><h5>提示词</h5><pre class="h3-act-text">'
        + esc(inArgs.prompt) + '</pre></div>');
    }
    var params = kvLine(inArgs.params), vars = kvLine(inArgs.vars);
    if (params || vars) {
      secs.push('<div class="h3-act-dsec"><h5>参数</h5>'
        + (params ? '<pre class="h3-act-text">' + esc(params) + '</pre>' : '')
        + (vars ? '<pre class="h3-act-text">' + esc(vars) + '</pre>' : '')
        + '</div>');
    }

    var evs = (data.events || []).slice(-8);
    if (evs.length) {
      secs.push('<div class="h3-act-dsec"><h5>状态流水</h5><ul class="h3-act-flow">'
        + evs.map(function (e) {
          return '<li><time>' + esc(clockText(e.at)) + '</time><b>'
            + esc(String(e.note || e.status || '')) + '</b></li>';
        }).join('') + '</ul></div>');
    }
    return secs.join('');
  }

  function titleHtml(row) {
    var media = firstMedia(row);
    var status = String(row.status || '');
    var cls = isRunning(row) ? ' is-running'
      : (status === 'failed' || status === 'cancelled' ? ' is-fail' : '');
    var thumb = media
      ? (media.kind === 'video'
        ? '<video src="' + escA(media.url) + '" muted playsinline preload="metadata"></video>'
        : '<img src="' + escA(media.url) + '" alt="" loading="lazy">')
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">'
        + '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 15l4.5-4 4 3.5 3-2.5 4.5 4"/></svg>';
    var meta = [];
    if (row.status_label) meta.push(String(row.status_label));
    var dur = durText(row);
    if (dur) meta.push(dur);
    var clock = clockText(row.started_at || row.created_at);
    if (clock) meta.push(clock);
    if (row.source_label) meta.push(String(row.source_label));
    return '<div class="h3-act-dhead' + cls + '">'
      + '<span class="h3-act-thumb">' + thumb + '</span>'
      + '<span class="h3-act-dtitle"><b title="' + escA(titleOf(row)) + '">' + esc(titleOf(row)) + '</b>'
      + '<small>' + esc(meta.join(' · ')) + '</small></span>'
      + '<button type="button" class="h3-act-x" title="关闭">×</button></div>';
  }

  function snapOf(data) {
    var task = (data && data.task) || {};
    var req = task.request || {};
    return (req.snapshot && typeof req.snapshot === 'object') ? req.snapshot : {};
  }

  function modelAppHref(row) {
    var mid = String((row && row.model_id) || '');
    if (!mid) return '';
    var tid = String((row && (row.task_id || row.id)) || '');
    return '/model-app?id=' + encodeURIComponent(mid)
      + (tid ? '&task=' + encodeURIComponent(tid) : '')
      + '&from=' + (hostMode === 'home' ? 'home' : 'activity');
  }

  function footHtml(row) {
    var out = [];
    if (row.node_id && hostMode !== 'home') {
      out.push('<button type="button" class="h3-act-btn" data-dact="focus" data-node="'
        + escA(row.node_id) + '">在画布定位</button>');
    } else if (row.canvas_id) {
      out.push('<a class="h3-act-btn" href="/h3/' + encodeURIComponent(String(row.canvas_id))
        + '" target="_blank" rel="noopener">在画布打开</a>');
    }
    if (row.model_id) {
      out.push('<a class="h3-act-btn" href="' + escA(modelAppHref(row))
        + '">在 AI 应用打开</a>');
    }
    if (row.error) {
      out.push('<button type="button" class="h3-act-btn" data-dact="copy-err" data-text="'
        + escA(row.error) + '">复制报错</button>');
    }
    out.push('<span class="spacer"></span>'
      + '<a class="h3-act-link" href="/tasks" target="_blank" rel="noopener">任务中心 ↗</a>');
    return out.join('');
  }

  function copyText(text) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () {});
      return;
    }
    var ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* 复制失败不影响判读 */ }
    ta.remove();
  }

  function ensureDrawer() {
    if (drawer) return drawer;
    drawer = document.createElement('div');
    drawer.className = 'h3-act-drawer';
    drawer.id = 'h3ActDrawer';
    drawer.hidden = true;
    document.body.appendChild(drawer);
    drawer.addEventListener('click', function (ev) {
      if (ev.target.closest && ev.target.closest('.h3-act-x')) { closeDrawer(); return; }
      var btn = ev.target.closest && ev.target.closest('[data-dact]');
      if (!btn) return;
      var act = btn.getAttribute('data-dact');
      if (act === 'focus') {
        var node = btn.getAttribute('data-node') || '';
        var h = window.__h3;
        if (node && h && typeof h.focusNode === 'function') {
          try { h.focusNode(node); closeDrawer(); return; } catch (e) { /* 节点被删了就留在抽屉里 */ }
        }
        btn.disabled = true;
        btn.textContent = '节点已不在画布';
        return;
      }
      if (act === 'copy-err') {
        copyText(btn.getAttribute('data-text') || '');
        btn.textContent = '已复制';
        setTimeout(function () { btn.textContent = '复制报错'; }, 1500);
      }
    });
    /* 点抽屉以外的地方就收起来（画布照常能点）；面板与抽屉互斥，不叠两层 */
    document.addEventListener('pointerdown', function (ev) {
      if (!drawer || drawer.hidden) return;
      if (drawer.contains(ev.target)) return;
      if (pill && (pill === ev.target || pill.contains(ev.target))) return;
      closeDrawer();
    }, true);
    return drawer;
  }

  function closeDrawer() {
    if (!drawer || drawer.hidden) return;
    drawer.hidden = true;
    drawerId = '';
    if (drawerBack && pill) { drawerBack = false; pill.click(); }
  }

  function openDrawer(taskId) {
    if (!taskId) return;
    var d = ensureDrawer();
    drawerBack = !!(panel && !panel.hidden);   // 从队列点进来：关掉抽屉要回到队列
    close();                                    // 右侧只留一张抽屉，不让面板压在上面
    drawerId = taskId;
    d.hidden = false;
    d.innerHTML = titleHtml(findRow(taskId) || {})
      + '<div class="h3-act-dbody"><div class="h3-act-empty">读取中…</div></div><div class="h3-act-dfoot"></div>';
    api(API + '/' + encodeURIComponent(taskId)).then(function (data) {
      if (drawerId !== taskId || !drawer) return;
      var row = (data && data.row) || {};
      if (!data || !data.row) {
        drawer.innerHTML = titleHtml(findRow(taskId) || {})
          + '<div class="h3-act-dbody"><div class="h3-act-empty">详情读不到：这条记录可能已被清理或服务重启过</div></div>'
          + '<div class="h3-act-dfoot"><span class="spacer"></span>'
          + '<a class="h3-act-link" href="/tasks" target="_blank" rel="noopener">去任务中心看</a></div>';
        return;
      }
      drawer.innerHTML = titleHtml(row)
        + '<div class="h3-act-dbody">' + bodyHtml(data) + '</div>'
        + '<div class="h3-act-dfoot">' + footHtml(row) + '</div>';
    }).catch(function () {
      if (drawerId !== taskId || !drawer) return;
      var body = drawer.querySelector('.h3-act-dbody');
      if (body) body.innerHTML = '<div class="h3-act-empty">详情读取失败，稍后再试</div>';
    });
  }

  function findRow(taskId) {
    for (var i = 0; i < state.rows.length; i++) {
      var r = state.rows[i];
      if (String(r.task_id || r.id || '') === String(taskId)) return r;
    }
    return null;
  }

  function build() {
    pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'h3-act-pill is-idle';
    pill.id = 'h3ActPill';
    pill.setAttribute('aria-expanded', 'false');
    panel = document.createElement('div');
    panel.className = 'h3-act-panel';
    panel.id = 'h3ActPanel';
    panel.hidden = true;
    panel.innerHTML = '<div class="h3-act-head"><b>任务</b><small id="h3ActSum"></small>'
      + '<span class="spacer"></span><button type="button" class="h3-act-x" title="关闭">×</button></div>'
      + '<div class="h3-act-tabs" id="h3ActTabs"></div>'
      + '<div class="h3-act-list" id="h3ActList"><div class="h3-act-empty">读取中…</div></div>'
      + '<div class="h3-act-foot"><small>全部渠道共用一本账</small><span class="spacer"></span>'
      + '<a class="h3-act-link" href="/tasks">打开任务中心 →</a></div>';
    sumEl = panel.querySelector('#h3ActSum');
    tabsEl = panel.querySelector('#h3ActTabs');
    listEl = panel.querySelector('#h3ActList');
    document.body.appendChild(panel);

    pill.addEventListener('click', function (ev) {
      ev.stopPropagation();
      /* 抽屉开着时点胶囊 = 回到队列：先把抽屉收掉，且不许它再把自己弹回来 */
      if (drawer && !drawer.hidden) { drawerBack = false; closeDrawer(); }
      if (!panel.hidden) { close(); return; }
      panel.hidden = false;
      pill.setAttribute('aria-expanded', 'true');
      openAt = Date.now();
      renderTabs(); render();
      void load();
      requestAnimationFrame(place);
      /* 有任务在跑时刷得更勤：进度文字就是「加载模型 · 已用 30 秒」这句 */
      if (state.timer) clearInterval(state.timer);
      state.timer = setInterval(function () {
        if (panel.hidden) return;
        var active = state.summary && Number(state.summary.active || 0);
        if (active || Date.now() - openAt < 12000) void load();
      }, LIST_MS);
    });
    panel.addEventListener('click', function (ev) {
      var tab = ev.target.closest && ev.target.closest('[data-filter]');
      if (tab) { state.filter = tab.getAttribute('data-filter'); renderTabs(); render(); return; }
      if (ev.target.closest && ev.target.closest('.h3-act-x')) { close(); return; }
      var row = ev.target.closest && ev.target.closest('.h3-act-row');
      if (!row) return;
      openDrawer(row.getAttribute('data-id') || '');
    });
    document.addEventListener('pointerdown', function (ev) {
      if (!panel || panel.hidden) return;
      if (panel.contains(ev.target)) return;
      if (pill && (pill === ev.target || pill.contains(ev.target))) return;
      close();
    }, true);
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (drawer && !drawer.hidden) { closeDrawer(); return; }
      if (panel && !panel.hidden) close();
    });
  }

  /* ------------------------------ 挂载 ------------------------------ */
  function mount() {
    var right = document.querySelector('.h3-top-right');
    var home = right ? null : document.getElementById('homeTaskMount');
    var host = right || home;
    if (!host) return false;
    hostMode = right ? 'canvas' : 'home';
    if (!$('h3ActPill')) {
      injectStyle();
      build();
      if (right) {
        /* 放在「帮助联系」左边、消息铃铛左边：先插最前，铃铛脚本稍后 append 也不会打架 */
        right.insertBefore(pill, right.firstChild);
      } else {
        /* 主页复用同一套任务队列与右侧详情抽屉（任务触发页也要有任务关联入口） */
        host.appendChild(pill);
      }
    }
    renderPill();
    void load();
    return true;
  }

  function ready() {
    if (mount()) {
      /* 关着的时候也要更新胶囊上那个数字，否则用户不知道有新任务跑起来 */
      var badgeTick = 0;
      setInterval(function () {
        if (document.visibilityState === 'hidden') return;
        if (panel && !panel.hidden) { void load(); return; }
        /* 空闲降频：没任务在跑时隔一拍（30s）才刷徽标，活跃时保持 15s */
        badgeTick += 1;
        var active = state.summary && Number(state.summary.active || 0);
        if (!active && badgeTick % 2 === 0) return;
        void load();
      }, BADGE_MS);
      return;
    }
    var tries = 0;
    var t = setInterval(function () {
      tries += 1;
      if (mount() || tries > 40) clearInterval(t);
    }, 150);
  }

  window.__canvasActivity = {
    sync: mount,
    load: load,
    toggle: function () { if (pill) pill.click(); },
    openDrawer: openDrawer,
    closeDrawer: closeDrawer
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
})();
