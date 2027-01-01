/* 听音 · 统一扩展前端装载器与受控 UI 插槽（v2 · 多扩展治理，不开放顶栏槽）
 *
 * 开放的画布/全局 UI 插槽：
 *   1. 节点右键菜单：window.__extUI.registerMenu('node', fn, { order, group, extId })
 *   2. 多选浮条：    window.__extUI.registerMenu('multi', fn, { order, extId })
 *   3. 空白画布右键：window.__extUI.registerMenu('canvas', fn, { order, group, extId })
 *   4. 执行源弹层：  window.__extUI.registerChannelPopover(key, adapter)
 *   5. 设置分栏/独立页/侧栏导航项：由服务端 /api/extensions/ui 下发，settings-modal / app-nav 自动接管
 *
 * 多扩展治理：
 *   - 单槽汇聚 > 3 条扩展菜单项时自动折进「扩展工具 ▸」二级子菜单，避免右键菜单膨胀；
 *   - 每个扩展回调独立 try/catch 隔离，异常记入 errors()，绝不拖垮画布或其他扩展；
 *   - 永不开放顶栏注入槽。
 */
(function () {
  'use strict';
  if (window.__extUI) return;

  var ALLOWED_MENU_SLOTS = { node: 1, multi: 1, canvas: 1 };
  var FOLD_THRESHOLD = 3;
  var menuProviders = { node: [], multi: [], canvas: [] };
  var popovers = {};
  var uiErrors = [];
  var foldSub = null;
  var cached = {
    extensions: [],
    settings_tabs: [],
    nav_items: [],
    scripts: [],
    styles: [],
    channel_popovers: [],
    nav_prefixes: []
  };

  function recordErr(source, err) {
    uiErrors.push({
      source: String(source || 'ext'),
      message: String((err && err.message) || err || 'unknown'),
      at: Date.now()
    });
    if (uiErrors.length > 50) uiErrors.shift();
  }

  function fetchManifest() {
    return fetch('/api/extensions/ui', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (data && typeof data === 'object') {
          cached = {
            extensions: Array.isArray(data.extensions) ? data.extensions : [],
            settings_tabs: Array.isArray(data.settings_tabs) ? data.settings_tabs : [],
            nav_items: Array.isArray(data.nav_items) ? data.nav_items : [],
            scripts: Array.isArray(data.scripts) ? data.scripts : [],
            styles: Array.isArray(data.styles) ? data.styles : [],
            channel_popovers: Array.isArray(data.channel_popovers) ? data.channel_popovers : [],
            nav_prefixes: Array.isArray(data.nav_prefixes) ? data.nav_prefixes : []
          };
        }
        try {
          window.dispatchEvent(new CustomEvent('extui:ready', { detail: cached }));
        } catch (e) {}
        return cached;
      })
      .catch(function (err) { recordErr('manifest', err); return cached; });
  }

  var ready = fetchManifest();

  function registerMenu(slot, fn, opts) {
    if (!ALLOWED_MENU_SLOTS[slot] || typeof fn !== 'function') return;
    var o = opts && typeof opts === 'object' ? opts : {};
    menuProviders[slot].push({
      fn: fn,
      order: Number.isFinite(Number(o.order)) ? Number(o.order) : 100,
      group: String(o.group || ''),
      extId: String(o.extId || '')
    });
    menuProviders[slot].sort(function (a, b) { return a.order - b.order; });
  }

  function normalizeItems(list, entry) {
    if (!Array.isArray(list)) return [];
    return list.filter(Boolean).map(function (it) {
      if (it.sep) return { sep: true };
      return Object.assign({ group: entry.group, extId: entry.extId }, it);
    });
  }

  function collectMenuSync(slot, ctx) {
    var list = menuProviders[slot] || [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      try {
        var res = list[i].fn(ctx || {});
        var items = normalizeItems(res, list[i]);
        for (var j = 0; j < items.length; j++) out.push(items[j]);
      } catch (e) {
        recordErr(list[i].extId || slot, e);
      }
    }
    return out;
  }

  function collectMenu(slot, ctx) {
    var list = menuProviders[slot] || [];
    if (!list.length) return Promise.resolve([]);
    var tasks = list.map(function (entry) {
      try {
        return Promise.resolve(entry.fn(ctx || {}))
          .then(function (res) { return normalizeItems(res, entry); })
          .catch(function (e) { recordErr(entry.extId || slot, e); return []; });
      } catch (e) {
        recordErr(entry.extId || slot, e);
        return Promise.resolve([]);
      }
    });
    return Promise.all(tasks).then(function (groups) {
      var out = [];
      groups.forEach(function (g) { g.forEach(function (it) { out.push(it); }); });
      return out;
    });
  }

  function registerChannelPopover(key, adapter) {
    var k = String(key || '').trim();
    if (!k || !adapter || typeof adapter !== 'object') return;
    popovers[k] = adapter;
  }

  function popoverFor(row) {
    if (!row || typeof row !== 'object') return null;
    return popovers[String(row.provider || '')]
      || popovers[String(row.id || '')]
      || popovers[String(row.protocol || '')]
      || popovers[String(row.source || '')]
      || null;
  }

  function notifyRefresh() {
    try { window.dispatchEvent(new CustomEvent('extui:refresh')); } catch (e) {}
  }

  /* ── 画布右键菜单槽（node / canvas）统一挂点 + 超阈值自动折叠 ─────────── */
  function hideFoldSub() {
    if (foldSub) foldSub.hidden = true;
  }

  function ensureFoldSub() {
    if (foldSub) return foldSub;
    foldSub = document.createElement('div');
    foldSub.className = 'h3-ctx nd-img-sub ext-fold-sub';
    foldSub.hidden = true;
    document.body.appendChild(foldSub);
    foldSub.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    return foldSub;
  }

  function openCtxEl() {
    var all = document.querySelectorAll('.h3-ctx:not(.nd-img-sub):not([hidden])');
    if (!all.length) return null;
    if (all.length === 1) return all[0];
    var best = all[0];
    for (var i = 1; i < all.length; i++) {
      if ((all[i]._openedAt || 0) >= (best._openedAt || 0)) best = all[i];
    }
    return best;
  }

  function makeMenuBtn(it, onClose) {
    if (it.sep) {
      var s = document.createElement('div');
      s.className = 'h3-ctx-sep';
      return s;
    }
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'h3-ctx-item' + (it.danger ? ' danger' : '');
    if (it.disabled) btn.disabled = true;
    if (it.title) btn.title = String(it.title);
    var label = document.createElement('span');
    label.textContent = String(it.label || '');
    btn.appendChild(label);
    if (it.kbd) {
      var em = document.createElement('em');
      em.textContent = String(it.kbd);
      btn.appendChild(em);
    }
    btn.addEventListener('click', function () {
      onClose();
      if (typeof it.onClick === 'function') {
        try { it.onClick(); } catch (e) { recordErr(it.extId || 'menu', e); }
      }
    });
    return btn;
  }

  function openFoldSub(trigger, menu, items) {
    var sub = ensureFoldSub();
    sub.innerHTML = '';
    items.forEach(function (it) {
      sub.appendChild(makeMenuBtn(it, function () {
        menu.hidden = true;
        hideFoldSub();
      }));
    });
    var r = trigger.getBoundingClientRect();
    sub.hidden = false;
    var sw = sub.offsetWidth || 180;
    var sh = sub.offsetHeight || 120;
    var left = r.right + 4 + sw <= innerWidth ? r.right + 4 : Math.max(8, r.left - sw - 4);
    var top = Math.min(Math.max(8, r.top), Math.max(8, innerHeight - sh - 8));
    sub.style.left = left + 'px';
    sub.style.top = top + 'px';
  }

  function appendMenuItems(menu, items) {
    if (!menu || menu.hidden || !items || !items.length) return;
    if (menu.querySelector('[data-ext-menu-item]')) return;
    var danger = menu.querySelector('.h3-ctx-item.danger');
    var anchor = danger
      ? (danger.previousElementSibling && danger.previousElementSibling.classList.contains('h3-ctx-sep')
        ? danger.previousElementSibling : danger)
      : null;
    var put = function (el) {
      el.setAttribute('data-ext-menu-item', '1');
      if (anchor && anchor.parentNode === menu) menu.insertBefore(el, anchor);
      else menu.appendChild(el);
    };
    var sep = document.createElement('div');
    sep.className = 'h3-ctx-sep';
    put(sep);

    var actionable = items.filter(function (it) { return it && !it.sep; });
    if (actionable.length > FOLD_THRESHOLD) {
      var trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'h3-ctx-item';
      trigger.setAttribute('data-ext-fold', '1');
      trigger.innerHTML = '<span>扩展工具 (' + actionable.length + ')</span><em>▸</em>';
      trigger.addEventListener('mouseenter', function () { openFoldSub(trigger, menu, items); });
      trigger.addEventListener('click', function (e) {
        e.stopPropagation();
        openFoldSub(trigger, menu, items);
      });
      put(trigger);
      return;
    }

    items.forEach(function (it) {
      put(makeMenuBtn(it, function () { menu.hidden = true; hideFoldSub(); }));
    });
  }

  function onContextMenu(e) {
    hideFoldSub();
    var t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('.h3-panel, .h3-pop, .h3-ctx, .h3-createmenu, .h3-top, .h3-side, [data-wire]')) return;
    var board = document.getElementById('board');
    var stage = document.getElementById('stage') || board;
    if (!stage || (!stage.contains(t) && !(board && board.contains(t)))) return;
    var nodeEl = t.closest('.h3-node');
    var slot = nodeEl ? 'node' : 'canvas';
    if (!menuProviders[slot].length) return;
    var nodeId = nodeEl ? (nodeEl.getAttribute('data-id') || '') : '';
    var ctx = { slot: slot, nodeId: nodeId, nodeEl: nodeEl || null, target: t };
    setTimeout(function () {
      var opened = openCtxEl();
      if (!opened) return;
      collectMenu(slot, ctx).then(function (items) {
        if (!items.length) return;
        var cur = openCtxEl();
        if (cur === opened) appendMenuItems(cur, items);
      });
    }, 0);
  }

  document.addEventListener('contextmenu', onContextMenu, true);
  document.addEventListener('mousedown', function (e) {
    if (foldSub && !foldSub.hidden && !e.target.closest('.ext-fold-sub, [data-ext-fold]')) {
      hideFoldSub();
    }
  }, true);

  window.__extUI = {
    version: '2',
    FOLD_THRESHOLD: FOLD_THRESHOLD,
    ready: ready,
    manifest: function () { return cached; },
    navItems: function () { return cached.nav_items.slice(); },
    errors: function () { return uiErrors.slice(); },
    registerMenu: registerMenu,
    collectMenuSync: collectMenuSync,
    collectMenu: collectMenu,
    registerChannelPopover: registerChannelPopover,
    popoverFor: popoverFor,
    notifyRefresh: notifyRefresh
  };
})();
