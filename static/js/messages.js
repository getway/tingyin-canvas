/* hardcode-audit: ui-form —— 消息页的筛选与操作是界面形态，不是数据配置，审计跳过 */
/* messages.js —— 消息管理页：筛选 / 分页 / 已读未读 / 批量操作 / 公告刷新。 */
(function () {
  'use strict';

  if (window.__msgPageReady) return;
  window.__msgPageReady = true;

  var state = {q: '', type: '', state: '', level: '', page: 1, size: 20, total: 0};
  var selected = new Set();

  function $(id) { return document.getElementById(id); }

  function api(path, opts) {
    return fetch(path, Object.assign({headers: {Accept: 'application/json'}}, opts || {}))
      .then(function (res) { return res.ok ? res.json() : null; })
      .catch(function () { return null; });
  }

  function post(path, body) {
    return api(path, {method: 'POST',
                      headers: {'Content-Type': 'application/json', Accept: 'application/json'},
                      body: JSON.stringify(body || {})});
  }

  var toastTimer = null;
  function toast(text, err) {
    var el = $('msgToast');
    if (!el) return;
    el.textContent = text;
    el.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = 'toast'; }, 2200);
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function timeText(ts) {
    var d = new Date((Number(ts) || 0) * 1000);
    if (isNaN(d.getTime())) return '—';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    var now = new Date();
    var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
  }

  var LEVEL_TEXT = {success: '完成', critical: '失败 / 重要', warn: '提醒', info: '公告'};

  function queryString() {
    var p = new URLSearchParams();
    p.set('limit', String(state.size));
    p.set('offset', String((state.page - 1) * state.size));
    if (state.q) p.set('q', state.q);
    if (state.type) p.set('type', state.type);
    if (state.state === 'unread') p.set('unread', '1');
    if (state.state === 'read') p.set('read', '1');
    if (state.level) p.set('level', state.level);
    return p.toString();
  }

  function renderRows(items) {
    var body = $('msgRows');
    if (!body) return;
    if (!items.length) {
      body.innerHTML = '<tr><td colspan="6" class="mc-empty">没有符合条件的消息</td></tr>';
      return;
    }
    body.innerHTML = items.map(function (row) {
      var level = LEVEL_TEXT[row.level] ? row.level : 'info';
      var kind = row.type === 'task' ? '任务' : '系统';
      var read = !!row.read_at;
      var id = esc(row.id);
      var link = row.link && row.link.charAt(0) === '/' ? esc(row.link) : '';
      return '<tr data-id="' + id + '"' + (read ? '' : ' class="mc-unread"') + '>'
        + '<td><input type="checkbox" data-check="' + id + '"' + (selected.has(row.id) ? ' checked' : '') + '></td>'
        + '<td><span class="mc-kind-tag ' + esc(row.type) + '">' + kind + '通知</span></td>'
        + '<td class="mc-title"><b><i class="mc-dot' + (read ? ' read' : '') + '"></i>'
        + esc(row.title) + '<span class="mc-level ' + level + '">' + LEVEL_TEXT[level] + '</span></b>'
        + '<small title="' + esc(row.body) + '">' + esc(row.body || '—') + '</small></td>'
        + '<td class="mc-time">' + timeText(row.created_at) + '</td>'
        + '<td class="mc-state' + (read ? '' : ' on') + '">' + (read ? '已读' : '未读') + '</td>'
        + '<td><div class="mc-acts">'
        + '<button class="btn ghost" type="button" data-act="' + (read ? 'unread' : 'read') + '">'
        + (read ? '标为未读' : '标为已读') + '</button>'
        + (link ? '<a class="mc-link" href="' + link + '">查看</a>' : '')
        + '<button class="btn danger" type="button" data-act="delete">删除</button>'
        + '</div></td></tr>';
    }).join('');
  }

  function renderPager() {
    var host = $('msgPager');
    if (!host) return;
    var totalPage = Math.max(1, Math.ceil(state.total / state.size));
    var html = '<span>共 ' + state.total + ' 条 · 第 ' + state.page + '/' + totalPage + ' 页</span>';
    html += '<button class="btn ghost" type="button" data-page="' + (state.page - 1) + '"'
      + (state.page <= 1 ? ' disabled' : '') + '>上一页</button>';
    var from = Math.max(1, state.page - 2);
    var to = Math.min(totalPage, from + 4);
    for (var i = from; i <= to; i++) {
      html += '<button class="btn ghost' + (i === state.page ? ' on' : '') + '" type="button"'
        + ' data-page="' + i + '">' + i + '</button>';
    }
    html += '<button class="btn ghost" type="button" data-page="' + (state.page + 1) + '"'
      + (state.page >= totalPage ? ' disabled' : '') + '>下一页</button>';
    host.innerHTML = html;
  }

  function renderSelected() {
    var bar = $('mcBulk');
    if (!bar) return;
    bar.hidden = selected.size === 0;
    $('mcSelected').textContent = '已选 ' + selected.size + ' 条';
    var all = $('msgAll');
    var boxes = Array.prototype.slice.call(document.querySelectorAll('[data-check]'));
    if (all) all.checked = boxes.length > 0 && boxes.every(function (el) { return el.checked; });
  }

  function load() {
    api('/api/messages?' + queryString()).then(function (data) {
      if (!data || !Array.isArray(data.items)) {
        toast('消息读取失败，请稍后重试', true);
        return;
      }
      state.total = data.total;
      $('msgCount').textContent = data.unread + ' 条未读 · 共 ' + data.total + ' 条';
      renderRows(data.items);
      renderPager();
      renderSelected();
    });
  }

  function loadStats() {
    api('/api/messages?limit=1').then(function (all) {
      if (!all) return;
      $('statTotal').textContent = all.total;
      $('statUnread').textContent = all.unread;
    });
    api('/api/messages?limit=1&type=task').then(function (task) {
      if (task) $('statTask').textContent = task.total;
    });
    api('/api/messages?limit=1&type=system').then(function (sys) {
      if (sys) $('statSystem').textContent = sys.total;
    });
  }

  function afterChange(message) {
    selected.clear();
    document.dispatchEvent(new CustomEvent('msg:changed'));
    load();
    loadStats();
    if (message) toast(message);
  }

  function setRead(id, read) {
    post('/api/messages/' + encodeURIComponent(id) + '/read', {read: read}).then(function (data) {
      afterChange(data && data.updated ? (read ? '已标为已读' : '已标为未读') : '');
    });
  }

  function bind() {
    $('msgQuery').addEventListener('click', function () {
      state.q = $('msgQ').value.trim();
      state.type = $('msgType').value;
      state.state = $('msgState').value;
      state.level = $('msgLevel').value;
      state.page = 1;
      load();
    });
    $('msgQ').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') $('msgQuery').click();
    });
    $('msgReset').addEventListener('click', function () {
      $('msgQ').value = ''; $('msgType').value = ''; $('msgState').value = ''; $('msgLevel').value = '';
      state.q = ''; state.type = ''; state.state = ''; state.level = ''; state.page = 1;
      load();
    });
    $('msgRefresh').addEventListener('click', function () {
      post('/api/messages/refresh', {}).then(function (data) {
        afterChange(data ? '公告已刷新，新增 ' + data.new + ' 条' : '公告刷新失败');
      });
    });
    $('msgReadAll').addEventListener('click', function () {
      post('/api/messages/read-all', {read: true}).then(function (data) {
        afterChange(data ? '已标记 ' + data.updated + ' 条为已读' : '操作失败');
      });
    });
    $('msgPager').addEventListener('click', function (ev) {
      var btn = ev.target.closest && ev.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      state.page = Math.max(1, Number(btn.getAttribute('data-page')) || 1);
      load();
    });
    $('msgRows').addEventListener('click', function (ev) {
      var btn = ev.target.closest && ev.target.closest('[data-act]');
      var tr = ev.target.closest && ev.target.closest('tr[data-id]');
      if (!btn || !tr) return;
      var id = tr.getAttribute('data-id') || '';
      if (btn.getAttribute('data-act') === 'read') setRead(id, true);
      else if (btn.getAttribute('data-act') === 'unread') setRead(id, false);
      else if (btn.getAttribute('data-act') === 'delete') {
        api('/api/messages/' + encodeURIComponent(id), {method: 'DELETE'}).then(function () {
          afterChange('消息已删除');
        });
      }
    });
    $('msgRows').addEventListener('change', function (ev) {
      var box = ev.target.closest && ev.target.closest('[data-check]');
      if (!box) return;
      var id = box.getAttribute('data-check');
      if (box.checked) selected.add(id); else selected.delete(id);
      renderSelected();
    });
    $('msgAll').addEventListener('change', function (ev) {
      Array.prototype.forEach.call(document.querySelectorAll('[data-check]'), function (box) {
        box.checked = ev.target.checked;
        var id = box.getAttribute('data-check');
        if (ev.target.checked) selected.add(id); else selected.delete(id);
      });
      renderSelected();
    });
    $('mcBulk').addEventListener('click', function (ev) {
      var btn = ev.target.closest && ev.target.closest('[data-bulk]');
      if (!btn || !selected.size) return;
      var act = btn.getAttribute('data-bulk');
      var ids = Array.from(selected);
      var calls = ids.map(function (id) {
        if (act === 'delete') {
          return api('/api/messages/' + encodeURIComponent(id), {method: 'DELETE'});
        }
        return post('/api/messages/' + encodeURIComponent(id) + '/read',
                    {read: act === 'read'});
      });
      Promise.all(calls).then(function () {
        afterChange('已处理 ' + ids.length + ' 条');
      });
    });
  }

  bind();
  load();
  loadStats();
})();
