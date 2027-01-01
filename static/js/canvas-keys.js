/* canvas-keys.js —— 画布快捷键浮层 + 主流画布导航键（补丁层，不碰基线）
 *
 * 2026-12-09 用户：「把快捷键放到画布上比较显眼的位置」。
 * 背景：键位表原来挂在「使用说明」弹窗里，还要再点开一层 <details> 折叠区；
 *   顶栏那个 ? 图标又被 canvas-topbar-tools.js 收进隐藏容器（ITEMS 里有 btnHelp），
 *   结果就是「画布上看不到任何快捷键入口」。
 *
 * 做法：
 *   ① 入口在顶栏「更多」菜单（h3.html 的 #moreMenu [data-act="keys"]，#btnKeys
 *      兼容旧页面），点开 #keysModal；? 随时打开、Esc 只关这一层；
 *   ② 键位表主体在 h3.html 的 #keysModal —— 全仓只有这一份清单，说明弹窗里
 *      只留一句指针 + 一个按钮。本文件新增的导航键行由 injectRows() 补进同一
 *      张表（不改 h3.html、不建第二份表），并把表里两句过时文案就地订正
 *      （方向键多选、平移已有快捷键）；
 *   ③ 浮层焦点陷阱：Tab / Shift+Tab 在浮层内循环，Esc 关闭后焦点回位到
 *      打开它的元素（键盘用户不掉到 body 上）。
 *
 * 导航键（与现有键冲突以现有为准，下面只补缺口，不重复实现）：
 *   已有（不在这里重做）：Ctrl+A 全选（canvas-multi-select.js）、单选方向键
 *     微移 1px / Shift 10px 与 + / - / 0 缩放适配（基线）、Ctrl+Z/Y/C/V/S、
 *     Ctrl+G 建组、Del、Esc 逐层关闭、? 开表（本文件原有）。
 *   新增：V 选择工具、H 抓手工具（状态与平移执行在 canvas-pan-middle.js 的
 *     __panMid.setTool；按住空格临时平移也在那边）、Ctrl/⌘+= / - 缩放、
 *     Ctrl/⌘+0 适配视图、1 实际大小（100%）、2 缩放到选区、多选方向键整组
 *     微移（选中集读 window.__msel.selection()，单选仍交基线，避免双倍位移）。
 *   守卫：输入框/文本域/contenteditable 聚焦时单键不触发；确认框与其它浮层
 *     （灯箱/对比/蒙版/设置/引导等）开着时导航键不抢——浮层里的同名键
 *     （对比 A/B/S/空格、蒙版 B/E/R/L）归浮层。
 *
 * 基线 API 缺口（__h3 已暴露 state/applyView/viewLimits/renderWires/
 *   scheduleSave/toast/fitTo/focusNode，未暴露 fitView/zoomAt/placePanel/
 *   renderNodes）：Ctrl+0 因此点顶栏已有的「适配视图」按钮走基线 fitView
 *   口径（10% 下限+主体裁剪），按钮找不到才退小地图 fitAll；缩放/选区定位
 *   只写 state.view + applyView（同小地图/中键平移的既有通道）；多选微移
 *   只改节点 x/y + 卡片 transform + renderWires，面板位置要等基线下一次
 *   placePanel（placePanel 未暴露，见报告）。
 *
 * 约束（AGENTS.md R3 / R10）：h3-canvas.js / css 一行不改；原生 ES，无构建链、无 CDN。
 * 样式在 canvas-keys.css（h3.html 静态引入，键帽等沿用基线 .h3-kb-*）。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.18.1';
  var ZOOM_IN = 1.15;    /* 与基线 + 键同一步长（08-context-undo.js） */
  var ZOOM_OUT = 0.87;   /* 与基线 - 键同一步长 */
  var FIT_PAD = 80;      /* 缩放到选区的留白（屏幕 px） */

  var modal = null;
  var btn = null;
  var lastFocus = null;

  function $(id) { return document.getElementById(id); }
  function num(v, d) { var n = Number(v); return Number.isFinite(n) ? n : d; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function isOpen() { return !!(modal && !modal.hidden); }

  /* 正在输入时不抢键：input / textarea / contenteditable（提示词框就是可编辑 div） */
  function isTyping(e) {
    var t = (e && e.target) || document.activeElement;
    if (!t || !t.tagName) return false;
    var tag = t.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!(t.isContentEditable || (t.closest && t.closest('[contenteditable="true"], .h3-prompt-editor')));
  }

  /* 确认框 / 其它浮层开着时导航键让路（同 canvas-multi-select.js 的 overlayOpen 口径，
     再加 .h3-modal 通扫：蒙版/裁剪等补丁浮层都是这个类，逐个列 id 迟早漏） */
  function overlayOpen() {
    if (window.__dlg && typeof window.__dlg.isOpen === 'function' && window.__dlg.isOpen()) return true;
    var ids = ['lightbox', 'compareModal', 'opLogModal', 'verHistModal', 'popover', 'helpModal'];
    for (var i = 0; i < ids.length; i += 1) {
      var el = $(ids[i]);
      if (el && !el.hidden) return true;
    }
    try {
      var modals = document.querySelectorAll ? document.querySelectorAll('.h3-modal') : [];
      for (var j = 0; j < modals.length; j += 1) {
        if (modals[j] && modals[j] !== modal && !modals[j].hidden) return true;
      }
      var gd = document.querySelector && document.querySelector('.h3-gd');
      if (gd && !gd.hidden) return true;
      var sm = document.querySelector && document.querySelector('.smodal');
      if (sm && !sm.hidden) return true;
    } catch (err) { /* 选择器不可用时按上面的 id 清单判 */ }
    return false;
  }

  function st() {
    var h = window.__h3;
    if (!h || !h.state) return null;
    return typeof h.state === 'function' ? h.state() : h.state;
  }
  function board() { return $('board'); }

  function scaleLimits() {
    var h = window.__h3;
    var lim = h && typeof h.viewLimits === 'function' ? h.viewLimits() : null;
    return {
      min: lim && lim.min > 0 ? lim.min : 0.02,
      max: lim && lim.max > 0 ? lim.max : 2.4
    };
  }

  /* 选中集：多选优先（__msel），否则基线单选 selId。只读，不写选中态。 */
  function selectionIds() {
    var m = window.__msel;
    if (m && typeof m.selection === 'function') {
      var ids = m.selection() || [];
      if (ids.length) return ids.slice();
    }
    var s = st();
    return s && s.selId ? [s.selId] : [];
  }

  function nodesByIds(ids) {
    var s = st();
    if (!s || !ids.length) return [];
    var want = {};
    ids.forEach(function (id) { want[id] = 1; });
    return (s.nodes || []).filter(function (n) { return n && want[n.id] && !n.hidden; });
  }

  function nodeBox(n) {
    return {
      x: num(n && n.x, 0), y: num(n && n.y, 0),
      w: clamp(num(n && n.w, 332), 60, 1600),
      h: clamp(num(n && n.h, 244), 50, 1200)
    };
  }

  function applyView() {
    var h = window.__h3;
    if (h && typeof h.applyView === 'function') {
      try { h.applyView(); } catch (err) { /* 视图钩子缺失 */ }
    }
  }

  function toast(msg) {
    var h = window.__h3;
    if (h && typeof h.toast === 'function') {
      try { h.toast(msg); } catch (err) { /* 忽略 */ }
    }
  }

  /* 以画布中心为锚缩放（同基线 + / - 键的锚点口径，步长也一致） */
  function zoomStep(factor) {
    var s = st(), b = board();
    if (!s || !s.view || !b) return false;
    var lim = scaleLimits();
    var s0 = clamp(num(s.view.s, 1), 0.01, 8);
    var s1 = clamp(s0 * factor, lim.min, lim.max);
    if (s1 === s0) return true;
    var cx = (b.clientWidth || 0) / 2, cy = (b.clientHeight || 0) / 2;
    var wx = (cx - num(s.view.x, 0)) / s0;
    var wy = (cy - num(s.view.y, 0)) / s0;
    s.view.x = cx - wx * s1;
    s.view.y = cy - wy * s1;
    s.view.s = s1;
    applyView();
    return true;
  }

  /* Ctrl+0 适配：走基线 fitView 的同一入口（顶栏「适配视图」按钮），
     保证与 0 键、顶栏按钮三处口径一致；按钮不在才退小地图全览。 */
  function fitAll() {
    var fitBtn = document.querySelector && document.querySelector('[data-act="fit"]');
    if (fitBtn && fitBtn.click) { fitBtn.click(); return true; }
    var mm = window.__h3mm;
    if (mm && typeof mm.fitAll === 'function') { mm.fitAll(); return true; }
    return false;
  }

  /* 1 实际大小：100%，画布中心的世界点不动 */
  function actualSize() {
    var s = st(), b = board();
    if (!s || !s.view || !b) return false;
    var s0 = clamp(num(s.view.s, 1), 0.01, 8);
    var cx = (b.clientWidth || 0) / 2, cy = (b.clientHeight || 0) / 2;
    var wx = (cx - num(s.view.x, 0)) / s0;
    var wy = (cy - num(s.view.y, 0)) / s0;
    s.view.s = 1;
    s.view.x = cx - wx;
    s.view.y = cy - wy;
    applyView();
    return true;
  }

  /* 2 缩放到选区：多选集（或单选）的包围盒适配进画布，留白 FIT_PAD。
     上限不超实际大小太多：单个小节点别放大到糊（同基线 fitTo 的 1.6 上限）。 */
  function zoomToSelection() {
    var s = st(), b = board();
    if (!s || !s.view || !b) return false;
    var nodes = nodesByIds(selectionIds());
    if (!nodes.length) { toast('先选中节点，再按 2 缩放到选区'); return false; }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    nodes.forEach(function (n) {
      var r = nodeBox(n);
      minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
    });
    var w = Math.max(maxX - minX, 1), hh = Math.max(maxY - minY, 1);
    var bw = b.clientWidth || 1, bh = b.clientHeight || 1;
    var lim = scaleLimits();
    var vs = clamp(Math.min((bw - FIT_PAD * 2) / w, (bh - FIT_PAD * 2) / hh),
                   lim.min, Math.min(lim.max, 1.6));
    s.view.s = vs;
    s.view.x = bw / 2 - (minX + w / 2) * vs;
    s.view.y = bh / 2 - (minY + hh / 2) * vs;
    applyView();
    return true;
  }

  /* 多选方向键整组微移：步长与基线单选一致（1px / Shift 10px）。
     只在多选集非空时接管并截住事件——不截的话基线还会把 selId 再移一次。
     单选（多选集为空）原样放行，基线那份实现负责（含面板跟随）。 */
  function moveMultiSelection(e) {
    var m = window.__msel;
    if (!m || typeof m.selection !== 'function') return false;
    var ids = m.selection() || [];
    if (!ids.length) return false;
    var nodes = nodesByIds(ids);
    if (!nodes.length) return false;
    var step = e.shiftKey ? 10 : 1;
    var dx = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
    var dy = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
    nodes.forEach(function (n) {
      n.x = num(n.x, 0) + dx;
      n.y = num(n.y, 0) + dy;
      var el = $('n_' + n.id);
      if (el && el.style) el.style.transform = 'translate3d(' + n.x + 'px,' + n.y + 'px,0)';
    });
    var h = window.__h3;
    if (h && typeof h.renderWires === 'function') {
      try { h.renderWires(); } catch (err) { /* 忽略 */ }
    }
    if (h && typeof h.scheduleSave === 'function') {
      try { h.scheduleSave(); } catch (err) { /* 忽略 */ }
    }
    return true;
  }

  function setTool(next) {
    var p = window.__panMid;
    if (p && typeof p.setTool === 'function') return p.setTool(next);
    return null;
  }
  function tool() {
    var p = window.__panMid;
    return p && typeof p.tool === 'function' ? p.tool() : 'select';
  }

  /* ------------------------- 快捷键表补行 ------------------------- */
  /* 新增导航键的清单（注入 #keysModal 同一张表；已有键不在这里重复列）。
     keys 是键帽文案数组，what 是说明。改键位先改这里，面板自动跟上。 */
  var navRows = [
    { keys: ['?'], what: '打开 / 关闭这张快捷键表' },
    { keys: ['V'], what: '选择工具（默认）' },
    { keys: ['H'], what: '抓手工具：左键拖动画布平移' },
    { keys: ['按住空格', '拖动'], what: '临时平移画布，松开回选择工具' },
    { keys: ['Ctrl', '='], what: '放大（同 + 键）' },
    { keys: ['Ctrl', '-'], what: '缩小（同 - 键）' },
    { keys: ['Ctrl', '0'], what: '适配视图（同 0 键 / 顶栏按钮）' },
    { keys: ['1'], what: '实际大小（100%）' },
    { keys: ['2'], what: '缩放到选区（多选 / 单选）' }
  ];

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function injectRows() {
    if (!modal || !modal.querySelector) return;
    if (modal.querySelector('[data-keys-nav]')) return;   // 只补一次
    var grid = modal.querySelector('.h3-kb-grid');
    if (!grid || !document.createElement) return;
    var section = document.createElement('section');
    section.className = 'h3-kb-card';
    section.setAttribute('data-keys-nav', '1');
    var html = '<h4><span class="h3-kb-ico">🧭</span>导航</h4>';
    navRows.forEach(function (row) {
      html += '<div class="h3-kb-row"><div class="h3-kb-keys">'
        + row.keys.map(function (k) {
          return '<span class="h3-kb-key">' + escHtml(k) + '</span>';
        }).join('<i>+</i>')
        + '</div><div class="h3-kb-what">' + escHtml(row.what) + '</div></div>';
    });
    section.innerHTML = html;
    grid.appendChild(section);

    /* 订正表里两句已过时的话（原文在 h3.html，不改它、就地订正显示）：
       ① 方向键行补「多选整组」；② 底部注「平移画布没有快捷键」已不成立。 */
    try {
      var whats = modal.querySelectorAll ? modal.querySelectorAll('.h3-kb-what') : [];
      for (var i = 0; i < whats.length; i += 1) {
        var t = whats[i].textContent || '';
        if (t.indexOf('移动节点 1px') >= 0 && t.indexOf('多选') < 0) {
          whats[i].textContent = t + '；多选时整组一起移动';
        }
      }
      var notes = modal.querySelectorAll ? modal.querySelectorAll('.h3-kb-note') : [];
      for (var j = 0; j < notes.length; j += 1) {
        if ((notes[j].textContent || '').indexOf('平移画布没有快捷键') >= 0) {
          notes[j].textContent = '平移画布：左键拖空白、中键拖、H 抓手工具，或按住空格拖动。'
            + '站内确认框开着时画布快捷键全部暂停。';
        }
      }
    } catch (err) { /* 订正失败不挡开表 */ }
  }

  /* ------------------------- 浮层开关 / 焦点 ------------------------- */
  function focusables() {
    if (!modal || !modal.querySelectorAll) return [];
    var all = modal.querySelectorAll(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])');
    var out = [];
    for (var i = 0; i < all.length; i += 1) {
      var el = all[i];
      if (el && !el.hidden && el.offsetParent !== null) out.push(el);
      else if (el && !el.hidden && el === document.activeElement) out.push(el);
    }
    return out.length ? out : Array.prototype.slice.call(all || []);
  }

  function open() {
    if (!modal) return;
    lastFocus = document.activeElement;
    /* 说明弹窗开着时先收掉：两个 h3-modal 同 z-index 叠在一起，关一个会连另一个一起漏出来 */
    var help = $('helpModal');
    if (help) help.hidden = true;
    injectRows();
    modal.hidden = false;
    var body = modal.querySelector('.h3-keys-body');
    if (body) body.scrollTop = 0;
    var close = $('keysClose');
    if (close && close.focus) { try { close.focus(); } catch (err) { } }
  }

  function close() {
    if (!modal) return;
    modal.hidden = true;
    /* 把焦点还给打开它的按钮：键盘用户可以接着 Tab，别掉到 body 上 */
    if (lastFocus && lastFocus.focus && document.contains(lastFocus)) {
      try { lastFocus.focus(); } catch (err) { }
    }
    lastFocus = null;
  }

  function toggle() { if (isOpen()) close(); else open(); }

  /* 焦点陷阱：Tab 在浮层内循环（首尾相接），焦点跑到浮层外时拉回第一个 */
  function trapTab(e) {
    var list = focusables();
    if (!list.length) { e.preventDefault(); return; }
    var idx = list.indexOf(document.activeElement);
    e.preventDefault();
    e.stopPropagation();
    var next;
    if (idx < 0) next = e.shiftKey ? list[list.length - 1] : list[0];
    else if (e.shiftKey) next = list[(idx - 1 + list.length) % list.length];
    else next = list[(idx + 1) % list.length];
    if (next && next.focus) { try { next.focus(); } catch (err) { } }
  }

  function onKeyDown(e) {
    if (isOpen()) {
      if ((e.key === '?' || e.key === '？') && !e.ctrlKey && !e.metaKey && !e.altKey
          && !isTyping(e)) {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Tab') {
        trapTab(e);
      }
      return;
    }
    var mod = e.ctrlKey || e.metaKey;
    /* ? = Shift + /（部分键盘布局是别的码，按字符判比按 keyCode 稳） */
    var isQuestion = !(e.key !== '?' && e.key !== '？');
    if (isQuestion && !mod && !e.altKey) {
      if (isTyping(e) || overlayOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      open();
      return;
    }
    if (isTyping(e) || overlayOpen()) return;

    /* Ctrl/⌘ 缩放：截在基线之前并 preventDefault，否则浏览器整页缩放
       与画布缩放叠在一起（基线 + / - / 0 不 preventDefault）。 */
    if (mod && !e.altKey) {
      if (e.key === '=' || e.key === '+') {
        e.preventDefault(); e.stopPropagation(); zoomStep(ZOOM_IN); return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault(); e.stopPropagation(); zoomStep(ZOOM_OUT); return;
      }
      if (e.key === '0') {
        e.preventDefault(); e.stopPropagation(); fitAll(); return;
      }
      return;   /* 其余 Ctrl 组合（A/Z/C/V/S/G…）归已有实现，不在这里抢 */
    }
    if (e.altKey) return;

    /* 多选方向键整组微移（单选放行给基线） */
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight'
        || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (moveMultiSelection(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    /* 单键工具 / 视图（Shift 只允许 V/H 大写形态；1/2 带 Shift 是 !/@，不认） */
    var k = String(e.key || '').toLowerCase();
    if (k === 'v' && e.key.length === 1) {
      e.preventDefault(); e.stopPropagation(); setTool('select'); return;
    }
    if (k === 'h' && e.key.length === 1) {
      e.preventDefault(); e.stopPropagation(); setTool('hand'); return;
    }
    if (e.shiftKey) return;
    if (e.key === '1') {
      e.preventDefault(); e.stopPropagation(); actualSize(); return;
    }
    if (e.key === '2') {
      e.preventDefault(); e.stopPropagation(); zoomToSelection(); return;
    }
  }

  function boot() {
    if (window.__keys) return;
    modal = $('keysModal');
    if (!modal) return;

    /* 入口 2026-12-11 收进「更多」菜单（用户口径）：键位表仍是 #keysModal 那一份。
       两个入口都留监听：#moreMenu 那条是新家，#btnKeys 兼容旧页面/别的补丁。 */
    var entries = [];
    var more = document.querySelector('#moreMenu [data-act="keys"]');
    if (more) entries.push(more);
    btn = $('btnKeys');
    if (btn) entries.push(btn);
    entries.forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var menu = $('moreMenu');
        if (menu) menu.classList.remove('open');
        toggle();
      });
    });

    var closeBtn = $('keysClose');
    if (closeBtn) closeBtn.addEventListener('click', close);

    /* 点遮罩空白关闭；点卡片内部不动（同基线 .h3-modal 的口径） */
    modal.addEventListener('click', function (e) {
      if (e.target === modal) close();
    });

    /* 说明弹窗里那个「打开快捷键表」按钮（唯一指针，不复制清单） */
    var toKeys = document.querySelector('#helpModal [data-act="keys"]');
    if (toKeys) {
      toKeys.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        open();
      });
    }

    /* 浮层里回跳使用说明 */
    var toHelp = $('keysToHelp');
    if (toHelp) {
      toHelp.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var help = $('helpModal');
        close();
        if (help) help.hidden = false;
      });
    }

    injectRows();
    window.addEventListener('keydown', onKeyDown, true);

    window.__keys = {
      version: VERSION,
      open: open,
      close: close,
      toggle: toggle,
      isOpen: isOpen,
      tool: tool,
      setTool: setTool,
      zoomIn: function () { return zoomStep(ZOOM_IN); },
      zoomOut: function () { return zoomStep(ZOOM_OUT); },
      fitAll: fitAll,
      actualSize: actualSize,
      zoomToSelection: zoomToSelection,
      navRows: navRows
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
