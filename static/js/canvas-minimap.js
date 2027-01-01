/* canvas-minimap.js —— 画布小地图（右下角缩略图 + 视口框）
 *
 * 需求（2026-12-07，用户给 libtv 截图：左下角缩略图 + 「显示小地图」勾选）：
 *   大画布缩到 10% 时只能看见一屏，想跳到另一块不知道往哪拖。补一块小地图：
 *   所有节点按世界坐标铺成灰块，视口位置画成亮框，点一下/拖着就能到。
 *
 * 交互：
 *   · 点小地图空白 = 把该点居中；按住拖动 = 连续平移（点哪去哪，与基线 focusNode 同口径）；
 *   · 双击 = 全览所有节点（按包围盒算缩放，边界读 __h3.viewLimits()）；
 *   · 标题栏「适应全部」= 双击同效（双击不好发现，给个看得见的按钮）；
 *     「定位选区」= 缩放到多选集/单选包围盒（同快捷键 2，无选区时提示）；
 *     选中节点在小地图里亮色描边，一眼看出选区在哪；
 *   · 标题栏右侧 ▾ 收起成小方块，状态记在 localStorage（默认展开）；
 *   · 画布没有节点时整块隐藏（空框没有信息量）。
 *
 * 布局：补丁层加的控件不许抢基线的位置。左下角的「+」（#fab，fixed，left = 侧栏 + 14 /
 *   38×38 / bottom 20）是新建节点的唯一入口，本块挂在 #board 里与它同坐标系，所以按
 *   left:62px / bottom:20px 排在它右边、与它同底（2026-12-08 用户口径「小地图放到 + 右边」）。
 *   z-index 68 低于 fab 的 70：「+」的弹出菜单（min-width 130，从按钮左侧往上弹）会压住
 *   小地图左半边，保证菜单可点 —— 谁在上面由 z 决定，不能靠运气。
 *
 * 数据与分工（AGENTS.md R3：h3-canvas.js 一行不改）：
 *   · 节点位置/尺寸只读 state.nodes 的 x/y/w/h（归一化时已保证存在），**不读 DOM**：
 *     153/479 节点画布上读 offsetWidth 是强制布局，小地图只是概览，不需要像素级尺寸；
 *   · 视口框从 state.view 算世界矩形（applyView 写的是 translate3d+scale，同一套映射）；
 *   · 导航只写 state.view.x/y 再调 __h3.applyView()，缩放/网格/连线/面板定位全由基线自己算；
 *   · 不常驻 rAF：鼠标/滚轮/键盘/DOM 变动「加热」600ms，热期内每帧比签名，变了才写 DOM；
 *     结构（节点块）按数值哈希比对，视口框只改 4 个属性 —— 平移缩放不会重建整棵 SVG。
 *
 * 约束：原生 ES、无构建链、无 CDN；样式在 canvas-minimap.css（运行时注入，带统一版本戳）。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.18.1';
  var HOT_MS = 600;          /* 交互后保持逐帧检查的时长 */
  var PAD_RATIO = 0.06;      /* 世界范围留白：包围盒边长的一定比例 */
  var PAD_MIN = 40;          /* 至少留 40px，单节点画布才不会顶满边框 */
  /* 缩放边界的真值在基线（VIEW_MIN_S / VIEW_MAX_S，随 __h3.viewLimits 导出）。
     下面两条只是基线没导出时的兜底，两边必须能装下同一幅画布 —— 各存一份的结果是
     「顶栏适配视图能缩到 2.8%，小地图双击全览却停在 10%」。
     延迟读而不是启动时读一次：脚本可能先于 __h3 就位（顺序见 static/h3.html）。 */
  var MIN_SCALE = 0.02, MAX_SCALE = 2.4;
  function scaleLimits() {
    var h = window.__h3;
    var lim = h && typeof h.viewLimits === 'function' ? h.viewLimits() : null;
    return {
      min: lim && lim.min > 0 ? lim.min : MIN_SCALE,
      max: lim && lim.max > 0 ? lim.max : MAX_SCALE
    };
  }

  var box = null, svg = null, gNodes = null, viewRect = null, tipEl = null;
  var rafOn = false, hotUntil = 0;
  var nodeSig = '';
  var collapsed = false;
  try { collapsed = localStorage.getItem('h3.minimap.collapsed') === '1'; } catch (e) { /* 隐私模式 */ }

  /* ------------------------------- 基础 ------------------------------- */
  function st() {
    var h = window.__h3;
    if (!h || !h.state) return null;
    return typeof h.state === 'function' ? h.state() : h.state;
  }
  function board() { return document.getElementById('board'); }
  function num(v, d) { var n = Number(v); return Number.isFinite(n) ? n : d; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  /* 节点在世界坐标里的占位：基线 normalizeCanvasNode 保证 x/y/w/h 是数字，
     这里再兜一次（老数据/手工编辑画布 JSON 可能缺字段） */
  function nodeBox(n) {
    return {
      x: num(n && n.x, 0),
      y: num(n && n.y, 0),
      w: clamp(num(n && n.w, 332), 60, 1600),
      h: clamp(num(n && n.h, 244), 50, 1200)
    };
  }

  /* 选中集（多选优先，否则单选）：只读 __msel / state.selId，不写选中态 */
  function selectionIds() {
    var m = window.__msel;
    if (m && typeof m.selection === 'function') {
      var ids = m.selection() || [];
      if (ids.length) return ids;
    }
    var s = st();
    return s && s.selId ? [s.selId] : [];
  }

  /* ------------------------------- 渲染 ------------------------------- */
  function paint() {
    var s = st();
    var b = board();
    if (!s || !b || !svg) return;
    var nodes = Array.isArray(s.nodes) ? s.nodes : [];
    if (!nodes.length) { box.hidden = true; return; }
    if (box.hidden) box.hidden = false;
    if (collapsed) return;   /* 收起时只剩按钮，不画图 */

    var view = s.view || { x: 0, y: 0, s: 1 };
    var vs = clamp(num(view.s, 1), 0.01, 8);
    var bw = b.clientWidth || 1, bh = b.clientHeight || 1;
    /* 视口在世界坐标里的矩形：world 的 transform 是 translate3d(view.x, view.y) scale(s) */
    var vx = -num(view.x, 0) / vs, vy = -num(view.y, 0) / vs;
    var vw = bw / vs, vh = bh / vs;

    var selSet = {};
    selectionIds().forEach(function (id) { selSet[id] = 1; });
    var minX = vx, minY = vy, maxX = vx + vw, maxY = vy + vh;
    var hash = nodes.length | 0, count = 0;
    var i, n, x, y, w, h;
    for (i = 0; i < nodes.length; i += 1) {
      n = nodes[i];
      if (!n || n.hidden) continue;
      x = num(n.x, 0); y = num(n.y, 0);
      w = clamp(num(n.w, 332), 60, 1600);
      h = clamp(num(n.h, 244), 50, 1200);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + w > maxX) maxX = x + w;
      if (y + h > maxY) maxY = y + h;
      /* 数值哈希：479 节点也别每帧拼大字符串（x/y/w/h 取整后做乘法混合） */
      hash = ((hash * 33) ^ (x | 0)) >>> 0;
      hash = ((hash * 33) ^ (y | 0)) >>> 0;
      hash = ((hash * 33) ^ (w | 0)) >>> 0;
      hash = ((hash * 33) ^ (h | 0)) >>> 0;
      hash = ((hash * 33) ^ String(n.id || '').length) >>> 0;
      if (selSet[n.id]) hash = ((hash * 33) ^ 0x5e1) >>> 0;   /* 选区变化也要重建块 */
      count += 1;
    }

    var spanX = Math.max(maxX - minX, 1), spanY = Math.max(maxY - minY, 1);
    var padX = Math.max(PAD_MIN, spanX * PAD_RATIO);
    var padY = Math.max(PAD_MIN, spanY * PAD_RATIO);
    minX -= padX; minY -= padY;
    spanX += padX * 2; spanY += padY * 2;

    // 重写相同 viewBox 也会让浏览器重新布局每一个节点矩形。
    setGeometry(svg, 'viewBox', minX.toFixed(2) + ' ' + minY.toFixed(2) + ' ' +
      spanX.toFixed(2) + ' ' + spanY.toFixed(2));

    /* 节点块只在签名变了才重建一次；平移/缩放/拖动视口不碰这棵树 */
    var sig = hash + ':' + count;
    if (sig !== nodeSig) {
      nodeSig = sig;
      var parts = [];
      for (i = 0; i < nodes.length; i += 1) {
        n = nodes[i];
        if (!n || n.hidden) continue;
        x = num(n.x, 0); y = num(n.y, 0);
        w = clamp(num(n.w, 332), 60, 1600);
        h = clamp(num(n.h, 244), 50, 1200);
        parts.push('<rect' + (selSet[n.id] ? ' class="is-sel"' : '') +
          ' x="' + x + '" y="' + y + '" width="' + w +
          '" height="' + h + '" rx="3"></rect>');
      }
      gNodes.innerHTML = parts.join('');
    }

    setGeometry(viewRect, 'x', vx.toFixed(2));
    setGeometry(viewRect, 'y', vy.toFixed(2));
    setGeometry(viewRect, 'width', vw.toFixed(2));
    setGeometry(viewRect, 'height', vh.toFixed(2));
  }

  function setGeometry(el, key, value) {
    if (el.getAttribute(key) !== value) el.setAttribute(key, value);
  }

  /* 热期刷新：交互后 600ms 内逐帧比签名；空闲完全不跑（大画布零开销） */
  function pulse(ms) {
    hotUntil = Math.max(hotUntil, Date.now() + (ms || HOT_MS));
    if (rafOn) return;
    rafOn = true;
    requestAnimationFrame(function step() {
      paint();
      if (Date.now() < hotUntil) requestAnimationFrame(step);
      else rafOn = false;
    });
  }

  /* ------------------------------- 导航 ------------------------------- */
  function centerOn(wx, wy) {
    var s = st(), b = board(), h = window.__h3;
    if (!s || !b || !h || typeof h.applyView !== 'function') return;
    var vs = clamp(num(s.view && s.view.s, 1), 0.01, 8);
    s.view.x = b.clientWidth / 2 - wx * vs;
    s.view.y = b.clientHeight / 2 - wy * vs;
    try { h.applyView(); } catch (e) { /* 视图钩子缺失 */ }
    pulse(200);
  }

  function worldAt(ev) {
    if (!svg || typeof svg.getScreenCTM !== 'function') return null;
    var m = svg.getScreenCTM();
    if (!m) return null;
    var pt = svg.createSVGPoint();
    pt.x = ev.clientX; pt.y = ev.clientY;
    var p = pt.matrixTransform(m.inverse());
    return { x: p.x, y: p.y };
  }

  /* 把一组节点的包围盒适配进画布（双击全览 / 适应全部 / 定位选区共用一份） */
  function fitNodes(nodes, maxScale) {
    var s = st(), b = board(), h = window.__h3;
    if (!s || !b || !h || typeof h.applyView !== 'function') return false;
    if (!nodes.length) return false;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    nodes.forEach(function (n) {
      var r = nodeBox(n);
      minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
    });
    var w = Math.max(maxX - minX, 1), hh = Math.max(maxY - minY, 1);
    var bw = b.clientWidth, bh = b.clientHeight;
    var lim = scaleLimits();
    var vs = clamp(Math.min((bw - 80) / w, (bh - 120) / hh),
                   lim.min, maxScale ? Math.min(lim.max, maxScale) : lim.max);
    s.view.s = vs;
    s.view.x = bw / 2 - (minX + w / 2) * vs;
    s.view.y = bh / 2 - (minY + hh / 2) * vs;
    try { h.applyView(); } catch (e) { /* 视图钩子缺失 */ }
    pulse(200);
    return true;
  }

  /* 双击 / 「适应全部」：全览所有节点（按整个包围盒算，不跟适配视图的 10% 下限） */
  function fitAll() {
    var s = st();
    if (!s) return false;
    return fitNodes((s.nodes || []).filter(function (n) { return n && !n.hidden; }));
  }

  /* 「定位选区」：缩放到多选集/单选包围盒（同快捷键 2，上限 1.6 别放大到糊） */
  function fitSelection() {
    var s = st();
    if (!s) return false;
    var want = {};
    selectionIds().forEach(function (id) { want[id] = 1; });
    var nodes = (s.nodes || []).filter(function (n) {
      return n && !n.hidden && want[n.id];
    });
    if (!nodes.length) {
      var h = window.__h3;
      if (h && typeof h.toast === 'function') {
        try { h.toast('先选中节点，再定位选区'); } catch (e) { /* 忽略 */ }
      }
      return false;
    }
    return fitNodes(nodes, 1.6);
  }

  /* ------------------------------- 结构 ------------------------------- */
  function injectCss() {
    /* 标题栏动作按钮 + 选区块样式：canvas-minimap.css 不在本补丁所有权内，
       运行时注入一小段（颜色只读主题令牌，同原 css 口径） */
    if (document.createElement && document.head
        && !(document.querySelector && document.querySelector('style[data-mm-nav-css]'))) {
      var stEl = document.createElement('style');
      stEl.setAttribute('data-mm-nav-css', '1');
      stEl.textContent = [
        '.h3-mm-acts{display:inline-flex;gap:2px;margin-left:auto}',
        '.h3-mm-act{height:20px;padding:0 6px;border:0;border-radius:5px;background:transparent;',
        'color:var(--h3-text-2,#a6a7b4);font-size:11px;line-height:20px;cursor:pointer;white-space:nowrap}',
        '.h3-mm-act:hover{background:var(--h3-accent-soft,rgba(90,130,255,.14));color:var(--h3-accent,#7ea2ff)}',
        '.h3-mm.is-collapsed .h3-mm-acts{display:none}',
        '.h3-mm-nodes rect.is-sel{fill:var(--h3-accent,#7ea2ff);color:var(--h3-accent,#7ea2ff);opacity:.9}'
      ].join('');
      document.head.appendChild(stEl);
    }
    if (document.querySelector('link[data-mm-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.setAttribute('data-mm-css', '1');
    link.href = '/static/css/canvas-minimap.css?v=' + (window.__ASSET_V__ || VERSION);
    (document.head || document.body).appendChild(link);
  }

  function syncToggleUi() {
    if (!tipEl) return;
    var lbl = tipEl.querySelector('.h3-mm-toggle-lbl');
    if (lbl) lbl.textContent = collapsed ? '小地图' : '收起';
    tipEl.setAttribute('title', collapsed ? '展开小地图' : '收起隐藏小地图');
    tipEl.setAttribute('aria-label', collapsed ? '展开小地图' : '收起小地图');
    tipEl.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }

  function setCollapsed(v) {
    collapsed = !!v;
    box.classList.toggle('is-collapsed', collapsed);
    syncToggleUi();
    try { localStorage.setItem('h3.minimap.collapsed', collapsed ? '1' : '0'); } catch (e) { /* 忽略 */ }
    if (!collapsed) { pulse(200); }
  }

  function ensureDom() {
    var b = board();
    if (!b || box) return !!box;
    box = document.createElement('div');
    box.className = 'h3-mm';
    box.hidden = true;
    box.innerHTML = [
      '<div class="h3-mm-head">',
      '  <span class="h3-mm-title">小地图</span>',
      '  <span class="h3-mm-acts">',
      '    <button class="h3-mm-act" type="button" data-mm-act="fit-all"',
      '      title="适应全部：全览所有节点（双击小地图同效）" aria-label="适应全部">适应全部</button>',
      '    <button class="h3-mm-act" type="button" data-mm-act="fit-sel"',
      '      title="定位选区：缩放到选中节点（快捷键 2）" aria-label="定位选区">定位选区</button>',
      '  </span>',
      '  <button class="h3-mm-toggle" type="button" title="收起隐藏小地图" aria-label="收起小地图" aria-expanded="true">',
      '    <span class="h3-mm-toggle-lbl">收起</span>',
      '    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">',
      '      <path d="M6 9l6 6 6-6"></path>',
      '    </svg>',
      '  </button>',
      '</div>',
      '<div class="h3-mm-body">',
      '  <svg class="h3-mm-svg" preserveAspectRatio="xMidYMid meet" aria-label="画布缩略图">',
      '    <g class="h3-mm-nodes"></g>',
      '    <rect class="h3-mm-view" x="0" y="0" width="0" height="0" rx="4"></rect>',
      '  </svg>',
      '</div>'
    ].join('');
    b.appendChild(box);

    svg = box.querySelector('.h3-mm-svg');
    gNodes = box.querySelector('.h3-mm-nodes');
    viewRect = box.querySelector('.h3-mm-view');
    tipEl = box.querySelector('.h3-mm-toggle');

    tipEl.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      setCollapsed(!collapsed);
    });
    box.querySelectorAll('[data-mm-act]').forEach(function (el) {
      el.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (el.getAttribute('data-mm-act') === 'fit-sel') fitSelection();
        else fitAll();
      });
    });
    if (collapsed) box.classList.add('is-collapsed');
    syncToggleUi();

    /* 点击定位 / 拖动平移：pointer 事件，捕获到小地图自己身上（不惊动基线拖拽） */
    /* 基线把「空白处拖动平移 / 双击新建」挂在 #board 的冒泡阶段；小地图在 board 里，
       mousedown/click/dblclick 必须在这里截住，否则点小地图的同时画布也在平移、
       双击还会再开一个新建菜单。pointer 事件是独立通道，另在下面单独处理。 */
    ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'].forEach(function (type) {
      box.addEventListener(type, function (ev) { ev.stopPropagation(); });
    });
    svg.addEventListener('pointerdown', function (ev) {
      if (ev.button != null && ev.button !== 0) return;
      var p = worldAt(ev);
      if (!p) return;
      ev.preventDefault();
      ev.stopPropagation();
      centerOn(p.x, p.y);
      try { svg.setPointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
      box.classList.add('is-dragging');
    });
    svg.addEventListener('pointermove', function (ev) {
      if (!(ev.buttons & 1)) return;
      var p = worldAt(ev);
      if (!p) return;
      ev.preventDefault();
      centerOn(p.x, p.y);
    });
    svg.addEventListener('pointerup', function () {
      box.classList.remove('is-dragging');
    });
    svg.addEventListener('pointercancel', function () {
      box.classList.remove('is-dragging');
    });
    svg.addEventListener('dblclick', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      fitAll();
    });
    /* 滚轮在小地图上是缩放画布（透传基线语义），别被小地图吃掉 */
    return true;
  }

  /* 视口/结构变化的触发源：applyView 每帧写 #world 的 transform；节点增删/拖动改 nodeLayer */
  function attachObservers() {
    if (typeof MutationObserver === 'undefined') return false;
    var world = document.getElementById('world');
    var nl = document.getElementById('nodeLayer');
    if (!world) return false;
    new MutationObserver(function () { pulse(120); })
      .observe(world, { attributes: true, attributeFilter: ['style'] });
    if (nl) {
      new MutationObserver(function () { pulse(260); })
        .observe(nl, { childList: true, attributes: true, attributeFilter: ['style'] });
    }
    return true;
  }

  function boot() {
    if (window.__h3mm) return;
    injectCss();
    var tries = 0;
    var t = setInterval(function () {
      tries += 1;
      if (ensureDom()) {
        attachObservers();
        pulse(0);
        clearInterval(t);
        window.__h3mm = {
          version: VERSION,
          show: function () { setCollapsed(false); },
          hide: function () { setCollapsed(true); },
          collapse: setCollapsed,
          isCollapsed: function () { return collapsed; },
          paint: paint,
          fitAll: fitAll,
          fitSelection: fitSelection,
          centerOn: centerOn
        };
      } else if (tries > 60) clearInterval(t);
    }, 100);
    window.addEventListener('resize', function () { pulse(320); });
    /* 键盘（方向键微调 / Ctrl+0 等）与滚轮也改变视口 */
    window.addEventListener('wheel', function () { pulse(320); }, { capture: true, passive: true });
    window.addEventListener('keydown', function () { pulse(320); }, true);
    /* 选区变化（框选/点选/Ctrl+A）要刷新选区块高亮 */
    window.addEventListener('msel:change', function () { pulse(200); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
