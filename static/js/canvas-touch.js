/* canvas-touch.js —— 画布触摸手势（移动 Web 适配，补丁层，不改基线 R3）
 *
 * 为什么是「翻译层」而不是重写一套拖拽：
 *   基线 bindBoard 与多选 / 分组 / 抓手等补丁的状态机只认 mouse 事件
 *   （mousedown / mousemove / mouseup / click / dblclick / contextmenu），
 *   触摸的兼容鼠标事件要等手指抬起才补发，拖动过程根本不跟手。
 *   这里把触摸 / 手写笔的 Pointer Events 翻译成同坐标的合成鼠标事件
 *   派发给原目标，于是单指平移、拖节点（4px 阈值 + 吸附）、多选整组拖、
 *   组框拖、拖线、卡片缩放、点选 / 取消、右键菜单全部复用既有实现，
 *   一份状态机、两种输入，不会出现「触摸能拖、鼠标拖坏」的分叉。
 *   鼠标 pointerType 直接放行，桌面路径一像素不改。
 *
 * 手势口径（主流移动画布的通用模式）：
 *   · 单指拖空白 = 平移；拖节点 = 拖节点；拖任一已选节点 = 整组移动；
 *   · 双指捏合 = 以双指中心为锚缩放（走基线 wheel 通道，范围与滚轮
 *     完全一致 VIEW_MIN_S..VIEW_MAX_S），中心移动同时平移；
 *   · 点按节点 = 选中并开面板（基线口径）；点按空白 = 取消选中；
 *   · 双击空白 = 原地新建菜单（视频 / 图片 / 音频 / 上传素材，基线
 *     openCreateMenu，移动端由 canvas-touch.css 呈现为贴底大按钮）；
 *   · 双击有结果的媒体节点 = 全屏预览（基线 nodeLayer dblclick →
 *     lightbox）；无结果节点双击 = 打开面板；
 *   · 长按（500ms）节点 / 连线 = 上下文菜单（合成 contextmenu，
 *     复用右键菜单入口，含多选菜单与图片菜单）；长按空白 = 进框选
 *     （转成 Ctrl 起手的合成 mousedown，复用 canvas-multi-select 的
 *     marquee，松手落选区）；空白的画布菜单在触摸下没有入口，新建走
 *     双击 / 右下「+」，撤销等走顶栏——这是二选一里选框选的代价；
 *   · 连线：选中节点左右边缘 30px（屏幕）内起手 = 从该侧端口拖线
 *     （几何命中后把 mousedown 改派给基线 .h3-port，走基线 dragWire）；
 *     节点外侧的「+」热区（canvas-asset-bridge，本身已是 Pointer
 *     Events）由 canvas-touch.css 放大到 60px，两条拖线通道并存；
 *   · 防误触：第二指落下先取消进行中的单指拖动（恢复按下时快照的
 *     节点位置 / 视图 / 卡片尺寸，再补 mouseup 收尾）转捏合；
 *     pointercancel / 失焦 / 切后台同样恢复快照收尾；
 *     长按触发后抑制随后的 click（菜单项在手指底下，抬手不该误点）；
 *     浏览器补发的兼容鼠标事件按坐标 + 时间窗吃掉，避免双份处理。
 *
 * 同文件还管两件移动布局（QA 2026-12-22 P1，样式在配套 CSS §4）：
 * ≤820 顶栏溢出项移进「更多」菜单、首开取景不低于 45%。
 *
 * 不接管的区域（原生触摸照旧）：表单控件 / 可编辑区、音频控件、
 * 播放条（基线 pointerdown 自己接）、小地图（自带 pointer 导航）、
 * 空画布卡片按钮（要触发文件选择器，合成 click 不可信）、以及
 * #board 之外的一切（顶栏 / 侧栏 / 面板 / dock / 菜单 / FAB）。
 */
(function () {
  'use strict';

  var LONG_MS = 500;        // 长按判定
  var LONG_SLOP = 10;       // 长按期间允许的手指漂移（屏幕 px）
  var TAP_SLOP = 10;        // 超过算拖动，不再合成 click
  var DOUBLE_MS = 380;      // 双击间隔
  var DOUBLE_SLOP = 44;     // 双击两下允许的位置差
  var PORT_ZONE = 30;       // 选中节点边缘端口命中宽（屏幕 px，仅触摸）
  var PORT_BAND = 36;       // 端口命中带半高（屏幕 px）
  var COMPAT_MS = 500;      // 兼容鼠标事件抑制窗（抬手后）
  var COMPAT_SLOP = 56;     // 抑制只认与触摸点同位置的兼容事件

  var board = null;
  var pointers = new Map(); // pointerId -> {x, y}（只收已接管的触摸/笔）
  var single = null;        // 单指手势状态
  var pinch = null;         // 双指 {a, b, cx, cy, dist}
  var pinchPan = null;      // 捏合抬一指后剩余手指的平移 {id, x, y}
  var dead = new Set();     // 已取消手势的残余手指，抬起前不响应
  var lastTap = null;       // {t, x, y, kind, nodeId}
  var guard = null;         // 兼容事件抑制 {x, y, until}
  var ctMode = '';          // 移动复杂操作模式 ''|marquee|multi|link
  var linkSrc = [];         // 连到模式已选源节点
  var wireMagnet = null;    // 拖线磁吸目标 {id,x,y,el}

  function app() { return window.__h3 || null; }
  function state() {
    var h = app();
    return h && h.state ? h.state : null;
  }
  function boardEl() {
    if (!board) board = document.getElementById('board');
    return board;
  }

  /* ---------- 合成鼠标事件：喂给基线与各补丁的既有状态机 ---------- */
  function fireMouse(type, target, x, y, opts) {
    if (!target || !target.dispatchEvent) target = boardEl();
    if (!target) return;
    opts = opts || {};
    var ev;
    try {
      ev = new MouseEvent(type, {
        bubbles: true, cancelable: true, view: window,
        clientX: x, clientY: y, button: 0,
        buttons: (type === 'mousedown' || type === 'mousemove') ? 1 : 0,
        ctrlKey: !!opts.ctrl, altKey: !!opts.alt,
        detail: opts.detail || 0
      });
    } catch (e) { return; }
    ev.__ctSynth = true;
    target.dispatchEvent(ev);
  }
  function elAt(x, y) {
    var el = null;
    try { el = document.elementFromPoint(x, y); } catch (e) { }
    return el || boardEl();
  }

  /* ---------- 快照：取消手势时把节点 / 视图 / 卡片尺寸原样放回 ---------- */
  function snapshot() {
    var s = state();
    if (!s) return null;
    var nodes = {};
    (s.nodes || []).forEach(function (n) {
      nodes[n.id] = { x: n.x, y: n.y, w: n.w, h: n.h, cardW: n.cardW, cardH: n.cardH };
    });
    var v = s.view || { x: 0, y: 0, s: 1 };
    return { view: { x: v.x, y: v.y, s: v.s }, nodes: nodes };
  }
  function restore(snap) {
    var s = state();
    if (!s || !snap) return;
    (s.nodes || []).forEach(function (n) {
      var o = snap.nodes[n.id];
      if (!o) return;
      n.x = o.x; n.y = o.y; n.w = o.w; n.h = o.h;
      n.cardW = o.cardW; n.cardH = o.cardH;
      var el = document.getElementById('n_' + n.id);
      if (el) el.style.transform = 'translate3d(' + n.x + 'px,' + n.y + 'px,0)';
    });
    if (s.view) { s.view.x = snap.view.x; s.view.y = snap.view.y; s.view.s = snap.view.s; }
    var h = app();
    if (h) {
      if (h.applyView) h.applyView();
      if (h.renderWires) h.renderWires();
    }
  }

  /* ---------- 命中分类 ---------- */
  function foreign(t) {
    return !!(t && t.closest && t.closest(
      'input,textarea,select,audio,[contenteditable="true"],.h3-scrub,.h3-mm,' +
      '.h3-empty-in,.h3-panel,.h3-pop,.h3-ctx,.h3-createmenu,.ab-plus-zone,' +
      '.ab-plus,.ab-menu,.nux-bar,.grp-bar,.mp-menu,.mp-plus,.nd-dock'));
  }
  function selectedIds() {
    var s = state();
    var ids = [];
    if (s && s.selId) ids.push(s.selId);
    if (window.__msel && window.__msel.selection) {
      window.__msel.selection().forEach(function (id) {
        if (ids.indexOf(id) < 0) ids.push(id);
      });
    }
    return ids;
  }
  /* 选中节点边缘的端口几何命中：手指落在边缘带内就当按在端口上。
     只认已选节点——未选节点边缘仍是拖节点，不抢；选中后「+」热区在
     节点外侧、这里管节点内侧 30px，合起来一条完整的端口命中带。 */
  function portTarget(nodeEl, x, y) {
    if (!nodeEl || selectedIds().indexOf(nodeEl.dataset.id) < 0) return null;
    var r = nodeEl.getBoundingClientRect();
    if (!r.width || Math.abs(y - (r.top + r.height / 2)) > PORT_BAND) return null;
    var side = '';
    if (x >= r.left - 6 && x <= r.left + PORT_ZONE) side = 'in';
    else if (x >= r.right - PORT_ZONE && x <= r.right + 6) side = 'out';
    if (!side) return null;
    return nodeEl.querySelector('.h3-port.' + side);
  }
  function classify(t, x, y) {
    var wire = t && t.closest ? t.closest('[data-wire]') : null;
    if (wire) return { kind: 'wire', target: wire, wireId: wire.dataset.wire };
    var nodeEl = t && t.closest ? t.closest('.h3-node') : null;
    if (nodeEl) {
      /* 端口带优先于节点内按钮：短节点上边缘带与头部按钮重叠，
         点按不拖时 click 仍派回原按钮，fit/删除照常触发 */
      var port = portTarget(nodeEl, x, y);
      if (port) return { kind: 'port', target: port, nodeId: nodeEl.dataset.id, nodeEl: nodeEl };
    }
    if (nodeEl) return { kind: 'node', target: t, nodeId: nodeEl.dataset.id, nodeEl: nodeEl };
    var grp = t && t.closest ? t.closest('.grp-head,.grp-box') : null;
    if (grp) return { kind: 'group', target: t, grpHead: !!t.closest('.grp-head') };
    return { kind: 'blank', target: t };
  }

  /* ---------- 单指手势收尾的三种形态 ---------- */
  /* 正常抬手：mouseup 落在手指下元素（拖线靠它判落点），点按再补 click */
  function finishSingle(x, y, cancelled) {
    var g = single;
    single = null;
    if (!g) return;
    clearTimeout(g.longTimer);
    if (g.mode === 'marquee') {
      fireMouse('mouseup', elAt(x, y), x, y, { ctrl: true });
      if (ctMode === 'marquee') {
        var keep = selCount();
        ctMode = ''; syncModeBar();
        showHint(keep ? ('已框选 ' + keep + ' 个节点，可拖动整组或点「连到」') : '没圈到节点，点「框选」再试');
        setTimeout(function () { if (!ctMode) showHint(''); }, 3200);
      }
      return;
    }
    if (g.mode === 'modetap') {
      if (!g.moved && !cancelled) modeTap(g.nodeId);
      return;
    }
    if (g.mode === 'long') return; // 长按已收尾并抑制 click
    if (cancelled) { clearWireMagnet(); cancelDrag(g, x, y); return; }
    if (g.kind === 'port' && wireMagnet) {
      /* 磁吸落点：mouseup 派到目标节点中心，基线按落点连线 */
      var mx = wireMagnet.x, my = wireMagnet.y, mel = wireMagnet.el;
      clearWireMagnet();
      fireMouse('mouseup', mel, mx, my);
      lastTap = null;
      return;
    }
    clearWireMagnet();
    fireMouse('mouseup', elAt(x, y), x, y);
    var tap = !g.moved && (Date.now() - g.downAt) < LONG_MS;
    if (!tap) { lastTap = null; return; }
    /* click 派回按下时的原目标：mouseup 可能已开面板盖住手指，
       按抬手位置重算目标会把 click 落到面板上、节点收不到 */
    fireMouse('click', g.target && g.target.isConnected ? g.target : elAt(x, y),
      x, y, { detail: 1 });
    handleTap(g, x, y);
  }
  /* 取消（第二指落下 / pointercancel / 失焦）：先抖 8px 让基线 drag
     记成 moved（否则 mouseup 会顺手开面板 / 取消选中），恢复快照，
     mouseup 改派给 FAB——拖线状态机见落点在 .h3-fab 就静默收尾，
     不会误连、不会弹新建菜单。 */
  function cancelDrag(g, x, y) {
    fireMouse('mousemove', elAt(x, y), x + 8, y, { alt: true });
    restore(g.snap);
    var fab = document.getElementById('fab');
    fireMouse('mouseup', fab || boardEl(), x, y);
  }
  /* 长按触发前先把基线拖动原地收掉：抖出去再抖回来，节点 / 视图 /
     整组位置由基线自己的数学还原，mouseup 时 moved=true 不开面板、
     不取消选中；随后合成 contextmenu 或转框选。 */
  function settleDrag(g, x, y) {
    fireMouse('mousemove', elAt(x, y), x + 8, y, { alt: true });
    fireMouse('mousemove', elAt(x, y), x, y, { alt: true });
    fireMouse('mouseup', elAt(x, y), x, y);
  }

  function handleTap(g, x, y) {
    var now = Date.now();
    var prev = lastTap;
    var isDouble = prev && (now - prev.t) <= DOUBLE_MS &&
      Math.hypot(x - prev.x, y - prev.y) <= DOUBLE_SLOP &&
      prev.kind === g.kind && prev.nodeId === (g.nodeId || '');
    if (!isDouble) {
      lastTap = { t: now, x: x, y: y, kind: g.kind, nodeId: g.nodeId || '' };
      return;
    }
    lastTap = null;
    fireDouble(g.kind, g.nodeId || '', x, y, g.grpHead);
  }

  function fireDouble(kind, nodeId, x, y, grpHead) {
    if (kind === 'blank') {
      /* 基线 board dblclick → openCreateMenu（落点即新建位置） */
      fireMouse('dblclick', elAt(x, y), x, y, { detail: 2 });
    } else if (kind === 'node') {
      var el = document.getElementById('n_' + nodeId);
      var hasMedia = !!(el && el.querySelector('.h3-media img, .h3-media video'));
      if (hasMedia && el) {
        /* 基线 nodeLayer dblclick → lightbox 全屏预览 */
        fireMouse('dblclick', el, x, y, { detail: 2 });
      } else {
        var h = app();
        if (h && h.openPanel) h.openPanel(nodeId);
      }
    } else if (kind === 'group' && grpHead) {
      fireMouse('dblclick', elAt(x, y), x, y, { detail: 2 }); // 组头双击 = 重命名
    }
    /* 连线双击在桌面是删线，触摸不合成——误删代价太高，
       删线走长按菜单；这是与桌面有意不同的取舍。 */
  }

  function onLongPress() {
    var g = single;
    if (!g || g.moved || g.mode !== 'drag') return;
    var x = g.x, y = g.y;
    lastTap = null;
    if (g.kind === 'blank') {
      /* 空白长按进框选：收掉平移，转 Ctrl 起手复用多选 marquee；
         后续 move/up 继续翻译（带 ctrl），松手落选区。 */
      settleDrag(g, x, y);
      g.mode = 'marquee';
      fireMouse('mousedown', elAt(x, y), x, y, { ctrl: true });
      if (navigator.vibrate) { try { navigator.vibrate(10); } catch (e) { } }
      return;
    }
    if (g.kind === 'port') return; // 端口按住是拖线意图，不弹菜单
    settleDrag(g, x, y);
    g.mode = 'long';
    fireMouse('contextmenu', g.target && g.target.isConnected ? g.target : elAt(x, y), x, y);
    if (navigator.vibrate) { try { navigator.vibrate(10); } catch (e) { } }
  }

  /* ---------- 双指捏合 ---------- */
  function pinchGeom() {
    var a = pointers.get(pinch.a), b = pointers.get(pinch.b);
    if (!a || !b) return null;
    return {
      cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2,
      dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
    };
  }
  function startPinch() {
    var ids = Array.from(pointers.keys());
    pinch = { a: ids[0], b: ids[1], cx: 0, cy: 0, dist: 0 };
    var geo = pinchGeom();
    if (geo) { pinch.cx = geo.cx; pinch.cy = geo.cy; pinch.dist = geo.dist; }
  }
  function movePinch() {
    var geo = pinchGeom();
    var s = state();
    if (!geo || !s || !s.view) return;
    /* 中心移动 = 平移；距离比 = 缩放。缩放走基线 wheel 通道：
       deltaY 换算成对数步长后 zoomAt 以中心为锚、按 VIEW 范围夹取，
       与滚轮同一份边界与面板跟随逻辑，这里不抄第二份缩放数学。 */
    s.view.x += geo.cx - pinch.cx;
    s.view.y += geo.cy - pinch.cy;
    var h = app();
    if (h && h.applyView) h.applyView();
    var ratio = geo.dist / Math.max(1, pinch.dist);
    if (Math.abs(Math.log(ratio)) > 0.0015) {
      var ev;
      try {
        ev = new WheelEvent('wheel', {
          bubbles: true, cancelable: true, view: window,
          clientX: geo.cx, clientY: geo.cy, ctrlKey: true,
          deltaY: -Math.log(ratio) / 0.0012 / 3, deltaMode: 0
        });
      } catch (e) { ev = null; }
      if (ev) { ev.__ctSynth = true; boardEl().dispatchEvent(ev); }
    }
    pinch.cx = geo.cx; pinch.cy = geo.cy; pinch.dist = geo.dist;
  }

  /* ---------- Pointer Events 入口 ---------- */
  function onDown(e) {
    cancelInitialFrame(); // 用户先动手，初始取景不再抢镜头
    if (e.pointerType === 'mouse') return; // 桌面路径原样放行
    var b = boardEl();
    if (!b || !b.contains(e.target) || foreign(e.target)) return;
    e.preventDefault();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    guard = { x: e.clientX, y: e.clientY, until: Infinity };
    if (pointers.size === 2 && !pinch) {
      /* 第二指落下：取消单指拖动（恢复快照）转捏合 */
      if (single) {
        var g = single;
        single = null;
        clearTimeout(g.longTimer);
        if (g.mode === 'marquee') {
          fireMouse('mouseup', elAt(g.x, g.y), g.x, g.y, { ctrl: true });
        } else if (g.mode === 'drag') {
          cancelDrag(g, g.x, g.y);
        }
      }
      pinchPan = null;
      startPinch();
      return;
    }
    if (pointers.size > 1) return; // 第三指起忽略，抬起前不响应
    var c = classify(e.target, e.clientX, e.clientY);
    if (ctMode === 'marquee') {
      single = { id: e.pointerId, mode: 'marquee', kind: c.kind, nodeId: c.nodeId || '',
        target: c.target, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
        moved: false, downAt: Date.now(), snap: snapshot(), longTimer: 0 };
      fireMouse('mousedown', elAt(e.clientX, e.clientY), e.clientX, e.clientY, { ctrl: true });
      return;
    }
    if (ctMode === 'multi' || ctMode === 'link') {
      /* 点选模式不派 mousedown：不拖节点、不开面板，抬手才判定点选；
         拖动则平移画布（模式下也能挪视野找目标） */
      single = { id: e.pointerId, mode: 'modetap', kind: c.kind, nodeId: c.nodeId || '',
        target: c.target, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
        moved: false, downAt: Date.now(), snap: snapshot(), longTimer: 0 };
      return;
    }
    single = {
      id: e.pointerId, mode: 'drag', kind: c.kind, nodeId: c.nodeId || '',
      grpHead: !!c.grpHead, target: c.target,
      sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
      moved: false, downAt: Date.now(), snap: snapshot(), longTimer: 0
    };
    single.longTimer = setTimeout(onLongPress, LONG_MS);
    fireMouse('mousedown', c.target, e.clientX, e.clientY);
  }

  function onMove(e) {
    if (e.pointerType === 'mouse' || !pointers.has(e.pointerId)) return;
    e.preventDefault();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (guard) { guard.x = e.clientX; guard.y = e.clientY; }
    if (pinch) { movePinch(); return; }
    if (pinchPan && pinchPan.id === e.pointerId) {
      var s = state();
      if (s && s.view) {
        s.view.x += e.clientX - pinchPan.x;
        s.view.y += e.clientY - pinchPan.y;
        var h = app();
        if (h && h.applyView) h.applyView();
      }
      pinchPan.x = e.clientX; pinchPan.y = e.clientY;
      return;
    }
    var g = single;
    if (!g || g.id !== e.pointerId) return;
    g.x = e.clientX; g.y = e.clientY;
    if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > TAP_SLOP) {
      g.moved = true;
      clearTimeout(g.longTimer);
    }
    if (g.mode === 'long') return; // 菜单已开，手指滑动不拖画布
    if (g.mode === 'modetap') {
      if (g.moved) {
        var st2 = state();
        if (st2 && st2.view) {
          st2.view.x += e.clientX - (g.px != null ? g.px : g.sx);
          st2.view.y += e.clientY - (g.py != null ? g.py : g.sy);
          var h2 = app(); if (h2 && h2.applyView) h2.applyView();
        }
      }
      g.px = e.clientX; g.py = e.clientY;
      return;
    }
    if (g.kind === 'port') updateWireMagnet(e.clientX, e.clientY, g.nodeId);
    fireMouse('mousemove', elAt(e.clientX, e.clientY), e.clientX, e.clientY,
      { ctrl: g.mode === 'marquee' });
  }

  function onUp(e, cancelled) {
    if (e.pointerType === 'mouse') return;
    if (dead.has(e.pointerId)) { dead.delete(e.pointerId); pointers.delete(e.pointerId); return; }
    if (!pointers.has(e.pointerId)) return;
    e.preventDefault();
    pointers.delete(e.pointerId);
    if (guard) {
      guard.x = e.clientX; guard.y = e.clientY;
      guard.until = Date.now() + COMPAT_MS;
    }
    if (dead.has(e.pointerId)) { dead.delete(e.pointerId); return; }
    if (pinch && (e.pointerId === pinch.a || e.pointerId === pinch.b)) {
      var restId = e.pointerId === pinch.a ? pinch.b : pinch.a;
      pinch = null;
      var rest = pointers.get(restId);
      if (rest && !cancelled) {
        /* 剩一指继续平移（直接写 view，不重开基线 drag，
           免得手指下是节点时跳变成拖节点） */
        pinchPan = { id: restId, x: rest.x, y: rest.y };
      } else if (rest) {
        dead.add(restId);
      }
      lastTap = null;
      return;
    }
    if (pinchPan && pinchPan.id === e.pointerId) { pinchPan = null; return; }
    if (single && single.id === e.pointerId) {
      finishSingle(e.clientX, e.clientY, cancelled);
    }
  }

  /* 失焦 / 切后台：与基线 releaseGestures 同口径收尾，恢复快照 */
  function cancelAll() {
    if (single) {
      var g = single;
      single = null;
      clearTimeout(g.longTimer);
      if (g.mode === 'marquee') fireMouse('mouseup', elAt(g.x, g.y), g.x, g.y, { ctrl: true });
      else if (g.mode === 'drag') cancelDrag(g, g.x, g.y);
    }
    pinch = null;
    pinchPan = null;
    clearWireMagnet();
    pointers.forEach(function (_, id) { dead.add(id); });
    pointers.clear();
    lastTap = null;
  }

  /* 浏览器在触摸后补发的兼容鼠标事件（isTrusted）与我们的合成事件
     同坐标同窗出现时吃掉一份；真实鼠标在别处点击不受影响。 */
  function onCompat(e) {
    if (!e.isTrusted || !guard) return;
    if (Date.now() > guard.until) { guard = null; return; }
    /* 不限 board 内：双击/长按刚打开的菜单就贴在手指底下，
       兼容 click 落在菜单项上会误触发新建/菜单动作，同样要吃掉 */
    if (Math.hypot(e.clientX - guard.x, e.clientY - guard.y) > COMPAT_SLOP) return;
    e.preventDefault();
    e.stopPropagation();
  }

  /* 点按节点会开 dock/面板，移动端 dock 占屏近半、常盖住刚点的节点：
     双击的第二下就落在 dock 上，进不了 board。这里在 window 捕获阶段
     把「380ms 内、同位置、落在 dock/面板上」的第二下认回双击；
     代价是选完节点立刻点 dock 同位置按钮会被吃一次（窗口很短）。 */
  function onOverlayDouble(e) {
    if (e.pointerType === 'mouse' || !lastTap) return;
    var b = boardEl();
    if (!b || b.contains(e.target)) return;
    if (!e.target.closest || !e.target.closest('.nd-dock,.h3-panel')) return;
    if (Date.now() - lastTap.t > DOUBLE_MS) return;
    if (Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) > DOUBLE_SLOP) return;
    e.preventDefault();
    e.stopPropagation();
    guard = { x: e.clientX, y: e.clientY, until: Date.now() + COMPAT_MS };
    var t = lastTap;
    lastTap = null;
    fireDouble(t.kind, t.nodeId, e.clientX, e.clientY, false);
  }

  /* ---------- 移动顶栏收纳（QA 2026-12-22 P1）----------
   * ≤820 顶栏只留 返回/标题/适配/更多/任务/设置，其余原按钮整颗
   * 移进「更多」菜单（不克隆：事件、徽标计数、弹层锚点都还是原
   * 节点那一份）；原位留注释占位，变宽按占位移回，桌面零影响。
   * 晚挂载的补丁按钮靠 center/right 的 childList 观察补收。 */
  var OVERFLOW = ['[data-act="tidy"]', '#execSrcBtn',
    '#xgyStatusBtn', '#btnGuide', '[data-act="save"]', '.h3-zoom',
    '#agentOpenBtn', '.h3-hub-slot', '[data-topbar-overflow]'  /* 扩展按钮自标此属性进移动端更多菜单，主干不写死扩展 id */, '#msgBellWrap'];
  var overflowMoved = [];   // [{el, ph}]
  var overflowBusy = false;

  function ensureOverflowLabel(el) {
    if (el.classList.contains('h3-zoom')) return; // 缩放组自带百分比
    var btn = el.tagName === 'BUTTON' ? el : el.querySelector('button');
    if (!btn || btn.querySelector('.ct-overflow-label')) return;
    if (btn.textContent.trim() && el.id !== 'msgBellWrap') return;
    var text = btn.getAttribute('aria-label') || btn.title || '';
    if (!text) return;
    var span = document.createElement('span');
    span.className = 'ct-overflow-label';
    span.textContent = text.split('（')[0];
    btn.appendChild(span);
  }

  function syncTopbarOverflow() {
    var menu = document.getElementById('moreMenu');
    if (!menu || overflowBusy) return;
    overflowBusy = true;
    try {
      if (window.matchMedia('(max-width: 820px)').matches) {
        var divider = menu.querySelector('.ct-overflow-divider');
        OVERFLOW.forEach(function (sel) {
          var el = document.querySelector('.h3-top ' + sel);
          if (!el || el.closest('#moreMenu') || !el.parentNode) return;
          if (!divider) {
            divider = document.createElement('div');
            divider.className = 'ct-overflow-divider';
            menu.insertBefore(divider, menu.firstChild);
          }
          var ph = document.createComment('ct-overflow');
          el.parentNode.insertBefore(ph, el);
          ensureOverflowLabel(el);
          el.classList.add('ct-overflow');
          menu.insertBefore(el, divider);
          overflowMoved.push({ el: el, ph: ph });
        });
      } else {
        overflowMoved.splice(0).forEach(function (m) {
          m.el.classList.remove('ct-overflow');
          if (m.ph.parentNode) {
            /* 云端状态 chip 会被自己的 paint() 摘掉重建，脱离文档的
               旧节点不许移回顶栏复活，只清占位 */
            if (m.el.isConnected) m.ph.parentNode.insertBefore(m.el, m.ph);
            m.ph.remove();
          }
        });
        var div = menu.querySelector('.ct-overflow-divider');
        if (div) div.remove();
        menu.classList.remove('open');
      }
    } finally {
      overflowBusy = false;
    }
  }

  function bootTopbarOverflow() {
    var menu = document.getElementById('moreMenu');
    if (!menu) return;
    syncTopbarOverflow();
    ['.h3-top-center', '.h3-top-right'].forEach(function (sel) {
      var host = document.querySelector(sel);
      if (host && typeof MutationObserver !== 'undefined') {
        new MutationObserver(syncTopbarOverflow)
          .observe(host, { childList: true });
      }
    });
    var mq = window.matchMedia('(max-width: 820px)');
    if (mq.addEventListener) mq.addEventListener('change', syncTopbarOverflow);
    /* 点收纳项后关菜单（等它自己的 handler 先量完锚点 rect）；
       缩放组例外，连点放大不该每下重开菜单。capture 阶段听：
       执行源/帮助/铃铛的 handler 都 stopPropagation，冒泡收不到 */
    menu.addEventListener('click', function (e) {
      /* 不认 .ct-overflow 类：执行源 paintChip 会重写 className 把它抹掉 */
      if (e.target.closest('button') &&
          !e.target.closest('.h3-zoom')) {
        setTimeout(function () { menu.classList.remove('open'); }, 0);
      }
    }, true);
  }

  /* ---------- 移动初始取景下限（QA 2026-12-22 P1）----------
   * 基线 fitView 的 FIT_PAD=90 在 334px 宽的板面上只剩 154px，
   * 4 节点画布首开就缩到 13%，标题不可读。移动端首开若适配结果
   * 低于 45%，改以枢纽节点（连线最多，无连线取坐标中位数）居中
   * 按 45% 取景；只做一次、用户先动手就取消，手动「适配视图」/
   * 捏合/滚轮的范围一律不动，桌面不进这条路。 */
  var FRAME_MIN_S = 0.45;
  var frameDone = false;
  var frameTimer = 0;

  function frameAnchor(s) {
    var deg = {};
    (s.connections || []).forEach(function (c) {
      deg[c.from] = (deg[c.from] || 0) + 1;
      deg[c.to] = (deg[c.to] || 0) + 1;
    });
    var hub = null, best = 0;
    s.nodes.forEach(function (n) {
      if ((deg[n.id] || 0) > best) { best = deg[n.id]; hub = n; }
    });
    var list = hub ? [hub] : s.nodes;
    var cx = list.map(function (n) { return n.x + (n.w || 300) / 2; })
      .sort(function (a, b) { return a - b; });
    var cy = list.map(function (n) { return n.y + (n.h || 240) / 2; })
      .sort(function (a, b) { return a - b; });
    var mid = Math.floor(cx.length / 2);
    return { x: cx[mid], y: cy[mid] };
  }

  function initialFrame() {
    if (frameDone) return;
    if (!window.matchMedia('(max-width: 820px)').matches) {
      frameDone = true;
      clearInterval(frameTimer);
      return;
    }
    var s = state();
    if (!s || !s.nodes || !s.nodes.length || !s.view) return;
    /* 节点与 fitView 在基线 boot 的同一同步块里落位，轮询看到
       节点时初始适配已经算完，这里只抬下限、不抢时序 */
    frameDone = true;
    clearInterval(frameTimer);
    if (s.view.s >= FRAME_MIN_S) return;
    var b = boardEl() && boardEl().getBoundingClientRect();
    if (!b || !b.width || !b.height) return;
    var a = frameAnchor(s);
    s.view = {
      x: b.width / 2 - a.x * FRAME_MIN_S,
      y: b.height / 2 - a.y * FRAME_MIN_S,
      s: FRAME_MIN_S
    };
    var h = app();
    if (h && h.applyView) h.applyView();
  }

  function cancelInitialFrame() {
    frameDone = true;
    clearInterval(frameTimer);
  }



  /* ---------- 移动复杂操作模式（2026-12-24 真机反馈）----------
   * 桌面靠 Ctrl/右键/精准拖线的操作，手机上必须有看得见的入口：
   * 底栏「框选 / 多选 / 连到」三模式 + 顶部提示条说明下一步，
   * 全部复用既有多选集（__msel）与连线（__grp.linkTo）实现，
   * 不抄第二份选中/连线数学。 */
  function hintEl() {
    var el = document.getElementById('ctModeHint');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ctModeHint'; el.className = 'ct-mode-hint'; el.hidden = true;
      el.innerHTML = '<span></span><button type="button">完成</button>';
      el.querySelector('button').addEventListener('click', function () { setMode(''); });
      document.body.appendChild(el);
    }
    return el;
  }
  function showHint(text) {
    var el = hintEl();
    el.querySelector('span').textContent = text;
    el.hidden = !text;
  }
  function syncModeBar() {
    document.querySelectorAll('#ctMobileBar button[data-ct]').forEach(function (b) {
      b.classList.toggle('ct-on', b.dataset.ct === ctMode);
      b.setAttribute('aria-pressed', b.dataset.ct === ctMode ? 'true' : 'false');
    });
  }
  function selCount() {
    return (window.__msel && window.__msel.selection)
      ? window.__msel.selection().length : selectedIds().length;
  }
  function setMode(mode) {
    ctMode = (ctMode === mode) ? '' : mode;
    linkSrc = [];
    if (ctMode === 'marquee') showHint('框选：单指拖出矩形圈住节点，松手选中');
    else if (ctMode === 'multi') showHint('多选：逐个点节点加选/取消，已选 ' + selCount() + ' 个，点「完成」退出');
    else if (ctMode === 'link') {
      var cur = (window.__msel && window.__msel.selection) ? window.__msel.selection() : [];
      if (cur.length) { linkSrc = cur.slice(); showHint('连到：已选 ' + cur.length + ' 个源节点，再点要连到的目标节点'); }
      else showHint('连到：先点源节点，再点目标节点完成连线');
    } else showHint('');
    syncModeBar();
    if (navigator.vibrate) { try { navigator.vibrate(8); } catch (e) {} }
  }
  function modeTap(nodeId) {
    if (!nodeId) return;
    if (ctMode === 'multi') {
      var cur = window.__msel ? window.__msel.selection() : [];
      if (cur.indexOf(nodeId) >= 0) window.__msel.set(cur.filter(function (i) { return i !== nodeId; }));
      else window.__msel.add([nodeId]);
      showHint('多选：逐个点节点加选/取消，已选 ' + selCount() + ' 个，点「完成」退出');
    } else if (ctMode === 'link') {
      if (!linkSrc.length) {
        linkSrc = [nodeId];
        if (window.__msel) window.__msel.set([nodeId]);
        showHint('连到：源节点已选，再点要连到的目标节点');
        return;
      }
      if (linkSrc.indexOf(nodeId) >= 0 && linkSrc.length === 1) {
        showHint('连到：不能连到自己，点另一个节点作目标');
        return;
      }
      if (window.__msel) window.__msel.set(linkSrc);
      var done = null;
      if (window.__grp && window.__grp.linkTo) done = window.__grp.linkTo(nodeId);
      else if (window.__mp && window.__mp.linkTo) done = window.__mp.linkTo(nodeId);
      var n = done && done.linked ? done.linked : 0;
      setMode('');
      showHint(n ? ('已连上 ' + n + ' 条线') : '没连上：看目标节点是否已连/超参考上限');
      setTimeout(function () { if (!ctMode) showHint(''); }, 2600);
    }
    if (navigator.vibrate) { try { navigator.vibrate(10); } catch (e) {} }
  }
  /* 拖线磁吸：手指离目标节点 ≤56px 就高亮，松手吸附到节点中心，
     不用在小屏上精准压住节点边缘（基线落点判定不变，只是落点坐标吸附） */
  function updateWireMagnet(x, y, srcId) {
    var best = null, bestD = 57;
    document.querySelectorAll('.h3-node').forEach(function (el) {
      if (el.dataset.id === srcId) return;
      var r = el.getBoundingClientRect();
      if (!r.width) return;
      var dx = Math.max(r.left - x, 0, x - r.right);
      var dy = Math.max(r.top - y, 0, y - r.bottom);
      var d = Math.hypot(dx, dy);
      if (d < bestD) { bestD = d; best = { id: el.dataset.id, el: el,
        x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
    });
    if (wireMagnet && (!best || wireMagnet.el !== best.el))
      wireMagnet.el.classList.remove('ct-wire-target');
    wireMagnet = best;
    if (best) best.el.classList.add('ct-wire-target');
  }
  function clearWireMagnet() {
    if (wireMagnet) wireMagnet.el.classList.remove('ct-wire-target');
    wireMagnet = null;
  }

  /* ---------- 移动底部工具栏（真机反馈 2026-12-24）----------
   * 手机上左侧图标条+顶栏一排小钮够不着也看不清：≤820 注入贴底
   * 大按钮工具栏（新建/适配/缩小/缩放%/放大/更多），全部转发现有
   * 按钮的 click，不复制业务；缩放%与顶栏 #zoomLabel 同步。 */
  function bootMobileBar() {
    if (document.getElementById('ctMobileBar')) return;
    var bar = document.createElement('nav');
    bar.id = 'ctMobileBar'; bar.className = 'ct-mobile-bar';
    bar.setAttribute('aria-label', '画布工具栏');
    bar.innerHTML =
      '<button type="button" data-ct="new"><b>＋</b><span>新建</span></button>' +
      '<button type="button" data-ct="marquee"><b>▭</b><span>框选</span></button>' +
      '<button type="button" data-ct="multi"><b>☑</b><span>多选</span></button>' +
      '<button type="button" data-ct="link"><b>⤴</b><span>连到</span></button>' +
      '<button type="button" data-ct="fit"><b>⛶</b><span>适配</span></button>' +
      '<button type="button" data-ct="zoom" class="ct-zoom-label">100%</button>' +
      '<button type="button" data-ct="more"><b>•••</b><span>更多</span></button>';
    document.body.appendChild(bar);
    function click(sel) { var el = document.querySelector(sel); if (el) el.click(); }
    bar.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-ct]'); if (!btn) return;
      var act = btn.dataset.ct;
      if (act === 'new') click('#fabBtn');
      else if (act === 'marquee' || act === 'multi' || act === 'link') setMode(act);
      else if (act === 'fit' || act === 'zoom') click('[data-act="fit"]');
      else if (act === 'more') click('[data-act="more"]');
      if (navigator.vibrate) { try { navigator.vibrate(8); } catch (err) {} }
    });
    var label = bar.querySelector('.ct-zoom-label');
    var src = document.getElementById('zoomLabel');
    function syncZoom() {
      if (src && label && label.textContent !== src.textContent) label.textContent = src.textContent;
    }
    syncZoom();
    if (src && typeof MutationObserver !== 'undefined')
      new MutationObserver(syncZoom).observe(src, { childList: true, characterData: true, subtree: true });
  }

  function boot() {
    var b = boardEl();
    if (!b || b.__ctBound) return;
    b.__ctBound = true;
    b.addEventListener('pointerdown', onDown, { capture: true, passive: false });
    window.addEventListener('pointerdown', onOverlayDouble,
      { capture: true, passive: false });
    window.addEventListener('pointermove', onMove, { capture: true, passive: false });
    window.addEventListener('pointerup', function (e) { onUp(e, false); },
      { capture: true, passive: false });
    window.addEventListener('pointercancel', function (e) { onUp(e, true); },
      { capture: true, passive: false });
    window.addEventListener('blur', cancelAll);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) cancelAll();
    });
    ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu']
      .forEach(function (t) { document.addEventListener(t, onCompat, true); });
    bootTopbarOverflow();
    bootMobileBar();
    frameTimer = setInterval(initialFrame, 120);
    setTimeout(cancelInitialFrame, 15000);
    b.addEventListener('wheel', cancelInitialFrame, { passive: true });
    /* 排障 / 自动化验收钩子 */
    window.__ctouch = {
      version: '2026.12.24.2',
      overflow: function () { return overflowMoved.length; },
      frame: function () {
        return { done: frameDone, minS: FRAME_MIN_S };
      },
      active: function () {
        return {
          pointers: pointers.size,
          mode: pinch ? 'pinch' : pinchPan ? 'pinch-pan'
            : single ? single.mode : '',
          kind: single ? single.kind : ''
        };
      },
      cancel: cancelAll,
      mode: function () { return ctMode; },
      setMode: setMode
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else boot();
})();
