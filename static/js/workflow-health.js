/* 工作流体检弹窗：一条应用现在能不能跑、缺什么、怎么补。
 *
 * 判定全在服务端（`app/workflow_health.py`）：这里只负责排版、复制、触发修复。
 * 两个页面共用同一份界面：应用库（列表徽标 + 详情里的按钮）与画布（生成失败的
 * 「排查」入口），所以做成挂到 body 上的独立浮层，不依赖任何页面的组件。
 *
 * 约定：弹窗里出现的路径都能一键复制；能复制给 AI 的说明都带完整上下文
 * （执行端地址、工作流文件、缺什么），用户不用自己补一句话。
 */
(function () {
  'use strict';

  var host = null;
  var state = { id: '', label: '', report: null, error: '', busy: false, fromCanvas: false,
                onReport: null };

  function esc(value) { return window.TingyinDOM.esc(value); }

  function pathOf(id) {
    return String(id || '').split('/').map(encodeURIComponent).join('/');
  }

  function stamp(ms) {
    var n = Number(ms || 0);
    if (!n) return '';
    var d = new Date(n);
    var pad = function (x) { return (x < 10 ? '0' : '') + x; };
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  var LEVEL_TEXT = { error: '跑不了', warn: '能跑但要注意', ok: '可以跑' };
  var RUN_TEXT = { failed: '失败', success: '成功', succeeded: '成功', done: '完成', running: '进行中',
                   queued: '排队中', cancelled: '已取消', canceled: '已取消' };

  /* 候选多台时要说清「落到了哪台、为什么是它」：应用跟随全局、池里有两台以上，
     第一台连不上就换下一台（与派单同口径）。不说这句，用户看不出体检换过机器。 */
  function execNote(ex) {
    var count = Number((ex || {}).count || 0);
    var tried = Number((ex || {}).tried || 0);
    if (count < 2) return '';
    if (tried > 1) return '（前 ' + (tried - 1) + ' 台没连上，已落到这台）';
    return '（共 ' + count + ' 台候选）';
  }

  /* 样式按需注入：画布页不额外引一份 CSS（它整套补丁层都是这个模式），
     应用库页已经在 html 里引了同文件，这里按 href 判重不重复加载。 */
  function ensureCss() {
    var links = document.querySelectorAll('link[href*="workflow-health.css"]');
    if (links.length) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/css/workflow-health.css?v=' + (window.__ASSET_V__ || '');
    document.head.appendChild(link);
  }

  function ensureHost() {
    ensureCss();
    if (host) return host;
    host = document.createElement('div');
    host.className = 'wfhealth-mask';
    host.hidden = true;
    host.innerHTML = '<div class="wfhealth-panel" role="dialog" aria-modal="true">' +
      '<div class="wfhealth-body" id="wfHealthBody"></div></div>';
    document.body.appendChild(host);
    host.addEventListener('click', function (ev) {
      if (ev.target === host || ev.target.closest('[data-a="close"]')) { close(); return; }
      var hit = ev.target.closest('[data-a]');
      if (!hit) return;
      var act = hit.getAttribute('data-a');
      if (act === 'recheck') check(true);
      else if (act === 'repair') repair(hit.getAttribute('data-action') || 'fill_defaults', hit);
      else if (act === 'copy') copyText(hit.getAttribute('data-text') || '', hit);
      else if (act === 'copy-ai') copyAi(hit);
    });
    document.addEventListener('keydown', function (ev) {
      if (!host || host.hidden) return;
      if (ev.key === 'Escape') close();
    });
    return host;
  }

  function open(modelId, opts) {
    opts = opts || {};
    state.id = String(modelId || '');
    state.label = String(opts.label || '');
    state.error = String(opts.error || '');
    state.fromCanvas = !!opts.fromCanvas;
    state.report = opts.report || null;
    /* 检查完要让宿主页把徽标/列表刷新一遍：应用库的「结果已过期，建议重查」
       原来只在打开页面时读一次，重新检查完还挂着旧结论（2026-11-29 用户：
       「应用检查完，这个没有更新」）。每次 open 都重置，画布那边不传就没有。 */
    state.onReport = typeof opts.onReport === 'function' ? opts.onReport : null;
    state.notice = '';
    ensureHost();
    host.hidden = false;
    document.documentElement.classList.add('wfhealth-open');
    if (state.report) paint();
    else paintLoading();
    if (!state.report || opts.force) check(false);
  }

  /* 报告更新后的回执：宿主页自己决定要不要重新读 /api/apps/health。
     回调坏掉不许影响弹窗（体检本身已经出结论了）。 */
  function notify() {
    if (!state.onReport) return;
    try { state.onReport(state.report); } catch (err) { /* 宿主页自己的事 */ }
  }

  function close() {
    if (!host) return;
    host.hidden = true;
    document.documentElement.classList.remove('wfhealth-open');
  }

  function paintLoading() {
    document.getElementById('wfHealthBody').innerHTML =
      '<div class="wfhealth-head"><div><b>' + esc(state.label || state.id) + '</b>' +
      '<span class="wfhealth-sub">正在按执行端的节点表逐项检查…</span></div></div>' +
      '<div class="wfhealth-empty">读取中…</div>';
  }

  async function check(force) {
    if (state.busy || !state.id) return;
    state.busy = true;
    paintLoading();
    try {
      var res = await fetch('/api/apps/' + pathOf(state.id) + '/health', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: !!force })
      });
      var data = await res.json();
      if (!res.ok) throw new Error((data && data.detail) || ('HTTP ' + res.status));
      state.report = data;
      paint();
      notify();
    } catch (err) {
      document.getElementById('wfHealthBody').innerHTML =
        '<div class="wfhealth-head"><div><b>' + esc(state.label || state.id) + '</b></div></div>' +
        '<div class="wfhealth-empty bad">检查没做成：' + esc(err.message) +
        '<br><button class="wfhealth-btn" data-a="recheck">再试一次</button></div>';
    } finally {
      state.busy = false;
    }
  }

  async function repair(action, btn) {
    if (state.busy || !state.id) return;
    state.busy = true;
    var old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '修复中…'; }
    try {
      var res = await fetch('/api/apps/' + pathOf(state.id) + '/health/repair', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: action })
      });
      var data = await res.json();
      if (!res.ok) throw new Error((data && data.detail) || ('HTTP ' + res.status));
      state.report = data.report || state.report;
      state.notice = (data.changes || []).join('；');
      paint();
      notify();
    } catch (err) {
      state.notice = '修复失败：' + err.message;
      paint();
    } finally {
      state.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = old; }
    }
  }

  function copyText(text, btn) {
    var done = function () {
      if (!btn) return;
      var old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(function () { btn.textContent = old; }, 1400);
    };
    var fail = function () {
      if (!btn) return;
      btn.textContent = '复制失败';
      setTimeout(function () { btn.textContent = '复制给 AI'; }, 2000);
    };
    if (!text) return;
    /* WebView2 / 老 Chromium 里本机回环地址不算安全上下文，navigator.clipboard
       是 undefined 或 writeText 直接拒。execCommand('copy') 必须**同步**发生在点击
       手势里才生效——以前先走剪贴板 API、被拒后在回调里补 execCommand，手势已过期
       必败，还无条件调 done() 假报「已复制」（2026-12-05 用户实测点了几次都没复制）。
       顺序倒过来：先同步 execCommand，成了就完；失败再试剪贴板 API（新浏览器只在
       安全上下文里提供它），都失败如实报「复制失败」。 */
    if (fallback(text)) { done(); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fail);
    } else {
      fail();
    }
  }

  function fallback(text, done) {
    var area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(area);
    if (done && ok) done();
    return ok;
  }

  function copyAi(btn) {
    var text = btn.getAttribute('data-prompt') || '';
    copyText(text, btn);
  }

  /* ------------------------------ 排版 ------------------------------ */

  function itemHtml(row) {
    var steps = (row.steps || []).map(function (step) {
      return '<li>' + esc(step) + '</li>';
    }).join('');
    /* 路径要带「在哪台机器上」：执行端可能是云上容器，只给一个相对目录或本机绝对
       路径会被读成「就往这里放」。标签由接口给（path_tags），两个数组一一对应。 */
    var tags = row.path_tags || [];
    var pairs = (row.paths || []).map(function (p, i) { return [p, tags[i] || '']; });
    var paths = pairs.filter(function (pair) { return !!pair[0]; }).map(function (pair) {
      return '<span class="wfhealth-path-item">' +
        (pair[1] ? '<i class="wfhealth-path-tag">' + esc(pair[1]) + '</i>' : '') +
        '<button class="wfhealth-path" data-a="copy" data-text="' + esc(pair[0]) +
        '" title="点击复制这个路径">' + esc(pair[0]) + '</button></span>';
    }).join('');
    var acts = [];
    if (row.ai_prompt) {
      acts.push('<button class="wfhealth-btn" data-a="copy-ai" data-prompt="' +
        esc(row.ai_prompt) + '" title="复制一段带完整上下文的话，粘给任意 AI 就能照着做">复制给 AI</button>');
    }
    if (row.fixable && row.fix_kind === 'auto') {
      acts.push('<button class="wfhealth-btn primary" data-a="repair" data-action="' +
        esc((row.action || {}).type || 'fill_defaults') + '">一键修复</button>');
    }
    return '<section class="wfhealth-item lv-' + esc(row.level) + '">' +
      '<div class="wfhealth-item-head"><b>' + esc(row.title) + '</b>' +
      '<span class="wfhealth-tag lv-' + esc(row.level) + '">' +
      (row.level === 'error' ? '缺' : row.level === 'warn' ? '注意' : '正常') + '</span></div>' +
      (row.detail ? '<pre class="wfhealth-detail">' + esc(row.detail) + '</pre>' : '') +
      (steps ? '<ol class="wfhealth-steps">' + steps + '</ol>' : '') +
      (paths ? '<div class="wfhealth-paths">' + paths + '</div>' : '') +
      (acts.length ? '<div class="wfhealth-acts">' + acts.join('') + '</div>' : '') +
      '</section>';
  }

  function paint() {
    var r = state.report || {};
    var level = String(r.level || 'warn');
    var ex = r.executor || {};
    var run = r.last_run || null;
    var head = '<div class="wfhealth-head">' +
      '<div><b>' + esc(r.label || state.label || state.id) + '</b>' +
      '<span class="wfhealth-tag lv-' + esc(level) + '">' + esc(LEVEL_TEXT[level] || level) + '</span>' +
      '<span class="wfhealth-sub">' + (ex.reachable
        ? '执行端 ' + esc(ex.base || '') + (ex.os_label ? '（' + esc(ex.os_label) + '）' : '') +
          ' · ' + (ex.nodes || 0) + ' 个节点' + execNote(ex)
        : '执行端没连上：' + esc(ex.error || '原因未知')) +
      (r.checked_at ? ' · 检查于 ' + esc(stamp(r.checked_at)) : '') + '</span></div>' +
      '<div class="wfhealth-head-acts">' +
      '<button class="wfhealth-btn" data-a="recheck">重新检查</button>' +
      /* 探的是「这个应用会跑的那台」：机器不对劲要有地方去改，不能只让人回去翻设置。 */
      '<a class="wfhealth-btn" href="/channels" target="_blank" rel="noopener">执行渠道</a>' +
      '<button class="wfhealth-btn" data-a="close">关闭</button></div></div>';

    var notice = state.notice
      ? '<div class="wfhealth-notice">' + esc(state.notice) + '</div>' : '';
    var errBox = state.error
      ? '<div class="wfhealth-last bad"><b>上次失败原因</b><pre>' + esc(state.error) + '</pre></div>' : '';
    var runBox = '';
    if (run && run.status) {
      var okRun = run.status === 'success' || run.status === 'done';
      runBox = '<div class="wfhealth-last' + (okRun ? '' : ' bad') + '">' +
        '<b>上次执行：' + esc(RUN_TEXT[run.status] || run.status) + '</b>' +
        (run.at ? '<span> · ' + esc(stamp(run.at)) + '</span>' : '') +
        (run.error ? '<pre>' + esc(run.error) + '</pre>' : '') + '</div>';
    }
    var items = (r.items || []).map(itemHtml).join('');
    var empty = '<div class="wfhealth-empty">还没检查过。点「重新检查」按执行端的节点表逐项核对。</div>';
    document.getElementById('wfHealthBody').innerHTML = head + notice + errBox + runBox +
      (items || empty);
  }

  window.__wfHealth = { open: open, close: close, check: check };
})();
