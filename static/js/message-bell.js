/* hardcode-audit: ui-form —— 铃铛与面板文案是界面形态，不是数据配置，审计跳过 */
/* message-bell.js —— 全局右上角消息铃铛，**只显示系统通知**。
 *
 * 分工（2026-12-13 拍板）：任务跑完/失败/取消的结果归画布右侧「活动栏」
 * （canvas-activity.js）与 `/tasks` 任务账本；铃铛只收「跟某个任务无关」的
 * 系统公告（停机维护、版本更新、配额提醒）。同一个结果说两遍就是重复，用户
 * 的原话是「任务和消息两个有重合，消息只搞系统通知吧」。
 *
 * 挂载由 app/asset_version.py 的统一出口完成（所有 HTML 自动带本脚本），
 * 本文件只做三件事：
 *   1. 找顶栏：普通页 `.topbar`、画布页 `.h3-top-right`；嵌入模式不挂。
 *   2. 拉 `/api/messages/unread-count` 显示未读数，定时刷新并同步侧栏徽标。
 *   3. 点开面板看最近通知，支持未读筛选 / 单条已读 / 全部已读 / 去通知页。
 *
 * 不碰 h3-canvas.js / h3-canvas.css（R3），样式用注入的 class + 主题变量。
 */
(function () {
  'use strict';

  if (window.__msgBellReady) return;
  window.__msgBellReady = true;
  if (window.self !== window.top || /[?&]embed=1(?:&|$)/.test(location.search)) return;

  var STYLE_ID = 'msgBellStyle';
  var WRAP_ID = 'msgBellWrap';
  var PANEL_ID = 'msgBellPanel';
  var COUNT_ID = 'msgBellCount';
  var unreadOnly = false;
  var busy = false;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = ''
      + '.msg-wrap{position:relative;display:flex;align-items:center;flex:none;}'
      + '.msg-bell{position:relative;width:32px;height:32px;display:grid;place-items:center;'
      + 'border:1px solid var(--line,rgba(255,255,255,.13));border-radius:9px;'
      + 'background:var(--pill,#212126);color:var(--text2,#a7a7b0);}'
      + '.msg-bell:hover{background:var(--pill-hi,#2c2c33);color:var(--text,#ececef);}'
      + '.msg-bell[aria-expanded="true"]{border-color:var(--accent,#5b8cff);color:var(--accent,#5b8cff);}'
      + '.msg-bell svg{width:18px;height:18px;}'
      + '.msg-bell em{position:absolute;top:-5px;right:-5px;min-width:17px;height:17px;'
      + 'padding:0 4px;border-radius:9px;background:#ff5c5c;color:#fff;'
      + 'font:600 10px/17px system-ui,sans-serif;font-style:normal;text-align:center;'
      + 'box-shadow:0 1px 4px rgba(0,0,0,.45);}'
      + '.msg-bell em[hidden]{display:none;}'
      + '.msg-panel{position:fixed;z-index:190;width:min(390px,calc(100vw - 24px));'
      + 'max-height:min(560px,calc(100vh - 24px));display:flex;flex-direction:column;'
      + 'overflow:hidden;background:var(--card,#151518);border:1px solid var(--line2,rgba(255,255,255,.13));'
      + 'border-radius:14px;box-shadow:0 24px 70px rgba(0,0,0,.55);'
      + 'font:12.5px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text,#ececef);}'
      + '.msg-panel[hidden]{display:none!important;}'
      + '.msg-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.msg-head b{font-size:13px;font-weight:600;}'
      + '.msg-head small{color:var(--text3,#6f6f7a);}'
      + '.msg-head .spacer{flex:1;}'
      + '.msg-tabs{display:flex;gap:6px;padding:9px 14px;border-bottom:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.msg-tab{height:25px;padding:0 10px;border-radius:7px;color:var(--text3,#6f6f7a);'
      + 'background:transparent;border:1px solid transparent;font-size:11.5px;cursor:pointer;}'
      + '.msg-tab:hover{color:var(--text,#ececef);}'
      + '.msg-tab.on{background:var(--accent-soft,rgba(91,140,255,.16));color:var(--st-on-accent,#cbdaff);}'
      + '.msg-list{flex:1;min-height:80px;overflow:auto;overscroll-behavior:contain;}'
      + '.msg-row{display:flex;gap:10px;width:100%;padding:11px 14px;text-align:left;'
      + 'border-bottom:1px solid var(--line,rgba(255,255,255,.075));background:transparent;color:inherit;cursor:pointer;}'
      + '.msg-row:hover{background:var(--st-wash,rgba(255,255,255,.055));}'
      + '.msg-row.is-unread{background:rgba(91,140,255,.07);}'
      + '.msg-dot{flex:none;width:7px;height:7px;border-radius:50%;margin-top:6px;background:transparent;}'
      + '.msg-row.is-unread .msg-dot{background:var(--accent,#5b8cff);}'
      + '.msg-main{flex:1;min-width:0;}'
      + '.msg-top{display:flex;align-items:center;gap:7px;}'
      + '.msg-top b{font-size:12.5px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}'
      + '.msg-tag{flex:none;padding:0 6px;border-radius:5px;font-size:10px;line-height:17px;}'
      + '.msg-tag.success{color:var(--tone-ok,#a7f0d2);background:rgba(65,209,154,.12);}'
      + '.msg-tag.critical{color:var(--tone-danger,#ffb3b3);background:rgba(255,92,92,.12);}'
      + '.msg-tag.warn{color:var(--tone-warn,#f5c97b);background:rgba(217,158,74,.14);}'
      + '.msg-tag.info{color:var(--tone-info,#cfe0ff);background:rgba(91,140,255,.14);}'
      + '.msg-time{flex:none;color:var(--text3,#6f6f7a);font-size:10.5px;}'
      + '.msg-body{margin-top:3px;color:var(--text2,#a7a7b0);font-size:11.5px;'
      + 'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}'
      + '.msg-empty{padding:34px 16px;text-align:center;color:var(--text3,#6f6f7a);}'
      + '.msg-foot{display:flex;gap:8px;align-items:center;padding:10px 14px;border-top:1px solid var(--line,rgba(255,255,255,.075));}'
      + '.msg-foot .btn{height:29px;font-size:11.5px;}'
      + '.msg-foot .spacer{flex:1;}'
      + '.msg-link{color:var(--st-on-accent,#cbdaff);font-size:11.5px;}'
      + '.msg-link:hover{text-decoration:underline;}';
    var tag = document.createElement('style');
    tag.id = STYLE_ID;
    tag.textContent = css;
    document.head.appendChild(tag);
  }

  function host() {
    return document.querySelector('.topbar') || document.querySelector('.h3-top-right');
  }

  function api(path, opts) { return window.TingyinAPI.soft(path, opts); }

  function post(path, body) {
    return api(path, {method: 'POST',
                      headers: {'Content-Type': 'application/json', Accept: 'application/json'},
                      body: JSON.stringify(body || {})});
  }

  function setCount(n) {
    var count = document.getElementById(COUNT_ID);
    var side = document.getElementById('sideMsgCount');
    var value = Math.max(0, Number(n) || 0);
    if (count) {
      count.textContent = value > 99 ? '99+' : String(value);
      count.hidden = value === 0;
    }
    if (side) {
      side.textContent = value > 99 ? '99+' : String(value);
      side.hidden = value === 0;
    }
    document.dispatchEvent(new CustomEvent('msg:count', {detail: {count: value}}));
  }

  function loadCount() {
    return api('/api/messages/unread-count').then(function (data) {
      if (data && typeof data.count === 'number') setCount(data.count);
      return data;
    });
  }

  function esc(v) { return window.TingyinDOM.escNoQuote(v); }

  function timeText(ts) {
    var d = new Date((Number(ts) || 0) * 1000);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return hm;
    return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + hm;
  }

  var LEVEL_TEXT = {success: '完成', critical: '重要', warn: '提醒', info: '公告'};

  function rowHtml(row) {
    var level = LEVEL_TEXT[row.level] ? row.level : 'info';
    return '<button class="msg-row' + (row.read_at ? '' : ' is-unread') + '" type="button"'
      + ' data-id="' + esc(row.id) + '" data-link="' + esc(row.link || '') + '">'
      + '<i class="msg-dot"></i><div class="msg-main"><div class="msg-top">'
      + '<span class="msg-tag ' + level + '">' + LEVEL_TEXT[level] + '</span>'
      + '<b>' + esc(row.title) + '</b><span class="msg-time">' + esc(timeText(row.created_at)) + '</span>'
      + '</div><div class="msg-body">' + esc(row.body) + '</div></div></button>';
  }

  function render(rows) {
    var list = document.querySelector('#' + PANEL_ID + ' .msg-list');
    if (!list) return;
    list.innerHTML = rows.length ? rows.map(rowHtml).join('')
      : '<div class="msg-empty">' + (unreadOnly ? '没有未读通知' : '还没有系统通知') + '</div>';
  }

  function loadList() {
    if (busy) return;
    busy = true;
    api('/api/messages?type=system&limit=8&unread=' + (unreadOnly ? 1 : 0)).then(function (data) {
      busy = false;
      if (data && Array.isArray(data.items)) render(data.items);
    });
  }

  function place(panel, bell) {
    var box = bell.getBoundingClientRect();
    var height = panel.offsetHeight || 360;
    var width = panel.offsetWidth || 390;
    panel.style.top = Math.max(8, Math.min(box.bottom + 8, window.innerHeight - height - 8)) + 'px';
    /* 面板比铃铛右缘还宽时（移动端铃铛在顶栏左侧），只按铃铛右对齐会把
       面板大半推到屏外左侧；right 必须钳到左缘 >= 8px。 */
    var right = Math.max(8, window.innerWidth - box.right);
    right = Math.min(right, Math.max(8, window.innerWidth - width - 8));
    panel.style.right = right + 'px';
  }

  function close() {
    var panel = document.getElementById(PANEL_ID);
    if (panel) panel.hidden = true;
    var bell = document.querySelector('.msg-bell');
    if (bell) bell.setAttribute('aria-expanded', 'false');
  }

  function toggle() {
    var panel = document.getElementById(PANEL_ID);
    var bell = document.querySelector('.msg-bell');
    if (!panel || !bell) return;
    if (!panel.hidden) { close(); return; }
    panel.hidden = false;
    bell.setAttribute('aria-expanded', 'true');
    // 先渲染再量：height 为 0 时贴边公式会算错
    requestAnimationFrame(function () { place(panel, bell); });
    loadList();
    loadCount();
  }

  function panelHtml() {
    return '<div class="msg-head"><b>系统通知</b><small id="msgBellHint">公告与提醒</small>'
      + '<span class="spacer"></span><button class="msg-link" type="button" data-act="all">全部标为已读</button></div>'
      + '<div class="msg-tabs"><button class="msg-tab on" type="button" data-filter="all">全部</button>'
      + '<button class="msg-tab" type="button" data-filter="unread">未读</button></div>'
      + '<div class="msg-list"><div class="msg-empty">读取中…</div></div>'
      + '<div class="msg-foot"><span class="spacer"></span>'
      + '<a class="msg-link" href="/messages" data-act="center">查看全部通知 →</a></div>';
  }

  function bind(panel) {
    panel.addEventListener('click', function (ev) {
      var filter = ev.target.closest && ev.target.closest('[data-filter]');
      if (filter) {
        unreadOnly = filter.getAttribute('data-filter') === 'unread';
        Array.prototype.forEach.call(panel.querySelectorAll('.msg-tab'), function (el) {
          el.classList.toggle('on', el === filter);
        });
        loadList();
        return;
      }
      if (ev.target.closest && ev.target.closest('[data-act="all"]')) {
        post('/api/messages/read-all', {read: true}).then(function () {
          loadList(); loadCount();
        });
        return;
      }
      if (ev.target.closest && ev.target.closest('[data-act="center"]')) { close(); return; }
      var row = ev.target.closest && ev.target.closest('.msg-row');
      if (!row) return;
      var id = row.getAttribute('data-id') || '';
      var link = row.getAttribute('data-link') || '';
      post('/api/messages/' + encodeURIComponent(id) + '/read', {read: true}).then(function () {
        loadCount();
        if (link.charAt(0) === '/') { location.href = link; return; }
        row.classList.remove('is-unread');
        if (unreadOnly) loadList();
      });
    });
    document.addEventListener('click', function (ev) {
      if (panel.hidden) return;
      if (ev.target.closest && ev.target.closest('#' + WRAP_ID)) return;
      close();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !panel.hidden) close();
    });
  }

  function mount() {
    var parent = host();
    if (!parent || document.getElementById(WRAP_ID)) return;
    injectStyle();
    var wrap = document.createElement('div');
    wrap.id = WRAP_ID;
    wrap.className = 'msg-wrap';
    wrap.innerHTML = '<button class="msg-bell" type="button" aria-label="系统通知"'
      + ' aria-expanded="false" title="系统通知（任务结果看画布活动栏）">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">'
      + '<path d="M18 8a6 6 0 10-12 0c0 6-2.5 7-3 9h18c-.5-2-3-3-3-9"/>'
      + '<path d="M10 20.5h4"/></svg><em id="' + COUNT_ID + '" hidden>0</em></button>'
      + '<div class="msg-panel" id="' + PANEL_ID + '" role="dialog" aria-label="系统通知" hidden>'
      + panelHtml() + '</div>';
    parent.appendChild(wrap);
    wrap.querySelector('.msg-bell').addEventListener('click', function (ev) {
      ev.stopPropagation();
      toggle();
    });
    bind(document.getElementById(PANEL_ID));
    document.addEventListener('msg:changed', loadCount);
    loadCount();
    setInterval(function () { if (!document.hidden) loadCount(); }, 60000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) loadCount();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, {once: true});
  } else {
    mount();
  }
})();
