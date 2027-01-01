/* canvas-pan-middle.js —— 滚珠按住也能拖动画布（2026-11-29 用户需求）
 *                        + 抓手工具 / 按住空格临时平移（主流画布导航对齐）
 *
 * 用户：「鼠标左键拖动画布 增加一个 鼠标滚珠按住也能拖动」。
 * 上游 h3-canvas.js::bindBoard 的入口是 `if (e.button !== 0) return;`（R3：基线不动），
 * 所以这里在补丁层接管 button === 1（中键），平移走同一条通道：
 *   · 只写 state.view.x / state.view.y + __h3.applyView()，与左键拖动完全一致
 *     （缩放、网格、连线、面板定位都由 applyView 自己算，不在这里抄一份 transform）；
 *   · mousedown 就 preventDefault —— 不拦的话 Chromium 会开「自动滚动」圆盘，
 *     松手后页面还在自己滚，用户会以为画布又卡了；
 *   · 不碰选中态：中键是「挪一下看看」，不该把当前选中的节点、打开的面板弄没，
 *     所以这里既不清 selId 也不 closePanel（左键拖空白才会清）。
 *
 * 工具态（V 选择 / H 抓手，键位在 canvas-keys.js，这里只存状态与执行平移）：
 *   · 抓手态下左键在画布任意处（含节点上）都是平移，不拖节点、不开面板；
 *   · 按住空格 = 临时抓手，松开回原工具（选择态下最常用）；
 *   · 两者都不清选中态（与中键同口径：「挪一下看看」）；
 *   · Ctrl/⌘ 起手不接管 —— 那是多选框选（canvas-multi-select.js）的手势；
 *   · 空格在输入框 / 按钮聚焦 / 浮层（对比、灯箱、确认框、快捷键表、引导）开着时
 *     不抢：按钮上空格是激活、对比浮层里空格是播放/暂停，抢了就是回归。
 *
 * 收尾认三处（mouseup / buttons 掉 0 / 失焦切后台）：上游那套 releaseGestures 只管它
 * 自己的 drag，管不到这里；漏一处就会「不按键也一直跟着鼠标飘」——那个坑 2026-11-29
 * 刚在上游修过一次，不在补丁层重犯。空格态同样在失焦时清掉。
 *
 * 浮层不归这里管：面板 / 右键菜单 / 浮层（.h3-panel .h3-pop .h3-ctx .h3-createmenu）
 * 里的中键原样放行；补丁层的弹窗（蒙版 / 对话框）都挂在 body 上，压根不进 #board。
 * 抓手左键同理放行浮层与按钮/输入控件（.h3-mm 小地图自己有导航，也放行）。
 */
(function () {
  'use strict';

  var BTN_MIDDLE = 1;
  var MASK_LEFT = 1;        // MouseEvent.buttons 里的左键位
  var MASK_MIDDLE = 4;      // MouseEvent.buttons 里的中键位
  var DRAG_SLOP = 2;        // 超过这个位移才算「拖过」，用来决定要不要吃掉 click

  var pan = null;           // { btn, mask, sx, sy, ox, oy, moved }
  var raf = 0;
  var justPanned = false;   // 中键拖过：吃掉随后的 auxclick
  var justPannedLeft = false; // 抓手左键拖过：吃掉随后的 click（别顺手开面板）
  var tool = 'select';      // 'select' | 'hand'（V / H 切换，canvas-keys.js 驱动）
  var spaceHeld = false;    // 按住空格的临时抓手

  function app() { return window.__h3 || null; }
  function boardEl() { return document.getElementById('board'); }
  function handActive() { return tool === 'hand' || spaceHeld; }

  /* 面板 / 菜单 / 顶栏里的中键留给它们自己（比如菜单内部滚动） */
  function foreign(target) {
    if (!target || !target.closest) return true;
    return !!target.closest('.h3-panel, .h3-pop, .h3-ctx, .h3-createmenu, .h3-fab, .h3-top, .h3-side');
  }

  /* 抓手左键还要放行：小地图（自带导航）、空画布卡片里的按钮、一切按钮/输入控件 */
  function foreignLeft(target) {
    if (foreign(target)) return true;
    return !!target.closest('.h3-mm, .h3-empty-in, button, input, textarea, select, a, [contenteditable="true"]');
  }

  function isTyping(e) {
    var t = (e && e.target) || document.activeElement;
    if (!t || !t.tagName) return false;
    var tag = String(t.tagName).toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!(t.isContentEditable || (t.closest && t.closest('[contenteditable="true"], .h3-prompt-editor')));
  }

  /* 浮层开着时空格归浮层（对比播放/暂停、确认框、快捷键表、引导…），不进临时抓手 */
  function overlayOpen() {
    if (window.__dlg && typeof window.__dlg.isOpen === 'function' && window.__dlg.isOpen()) return true;
    var ids = ['lightbox', 'compareModal', 'opLogModal', 'verHistModal', 'popover',
               'keysModal', 'helpModal'];
    for (var i = 0; i < ids.length; i += 1) {
      var el = document.getElementById(ids[i]);
      if (el && !el.hidden) return true;
    }
    var gd = document.querySelector && document.querySelector('.h3-gd');
    if (gd && !gd.hidden) return true;
    var sm = document.querySelector && document.querySelector('.smodal');
    if (sm && !sm.hidden) return true;
    return false;
  }

  /* 抓手光标：样式文件不在本补丁所有权内，运行时注入一小段（同小地图注入 CSS 的先例）。
     子元素也要压住（节点卡自带 cursor），否则移到节点上光标就变回去、看不出工具态。 */
  function injectCss() {
    if (!document.createElement || !document.head) return;
    if (document.querySelector && document.querySelector('style[data-pan-tool-css]')) return;
    var st = document.createElement('style');
    st.setAttribute('data-pan-tool-css', '1');
    st.textContent = '#board.h3-hand-tool, #board.h3-hand-tool * { cursor: grab !important; }'
      + '#board.h3-hand-tool.panning, #board.h3-hand-tool.panning * { cursor: grabbing !important; }';
    document.head.appendChild(st);
  }

  function paintTool() {
    var b = boardEl();
    if (b && b.classList) b.classList.toggle('h3-hand-tool', handActive());
  }

  function setTool(next) {
    tool = next === 'hand' ? 'hand' : 'select';
    paintTool();
    return tool;
  }

  function setSpace(held) {
    spaceHeld = !!held;
    paintTool();
    return spaceHeld;
  }

  function applyView() {
    raf = 0;
    var h = app();
    if (!h || !pan || typeof h.applyView !== 'function') return;
    h.applyView();
  }

  function start(e, btn, mask) {
    var h = app();
    if (!h || !h.state || !h.state.view) return false;
    pan = {
      btn: btn, mask: mask,
      sx: e.clientX, sy: e.clientY,
      ox: h.state.view.x, oy: h.state.view.y, moved: false
    };
    var b = boardEl();
    if (b) b.classList.add('panning');
    return true;
  }

  function stop() {
    if (!pan) return;
    if (pan.btn === BTN_MIDDLE) justPanned = !!pan.moved;
    if (pan.btn === 0) {
      justPannedLeft = !!pan.moved;
      /* mouseup 落在窗口外时 click 可能不来：别把「吃掉下一次 click」留给无关点击 */
      if (justPannedLeft && typeof setTimeout === 'function') {
        setTimeout(function () { justPannedLeft = false; }, 350);
      }
    }
    pan = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    var b = boardEl();
    if (b) b.classList.remove('panning');
    /* 松手那一帧可能还差一帧没画：补一次，避免停手后画布落在半路 */
    var h = app();
    if (h && typeof h.applyView === 'function') h.applyView();
  }

  function onDown(e) {
    if (pan) return;
    if (e.button === BTN_MIDDLE) {
      if (foreign(e.target)) return;
      e.preventDefault();          // 拦掉浏览器自动滚动；也顺手挡掉中键拖拽的选区
      justPanned = false;
      start(e, BTN_MIDDLE, MASK_MIDDLE);
      return;
    }
    if (e.button !== 0 || !handActive()) return;
    if (e.ctrlKey || e.metaKey) return;   // Ctrl 起手是框选多选，不抢
    if (foreignLeft(e.target)) return;
    /* capture 阶段截住：基线 board mousedown（拖节点/拖空白清选中）与多选的
       document capture 都不该再收到这次按下。stopPropagation 在 board capture
       即可挡住冒泡到 board 的基线处理（多选只认 Ctrl 起手，上面已放行）。 */
    e.preventDefault();
    e.stopPropagation();
    justPannedLeft = false;
    start(e, 0, MASK_LEFT);
  }

  function onMove(e) {
    if (!pan) return;
    var maskOk = pan.btn === BTN_MIDDLE
      ? !!(e.buttons & MASK_MIDDLE) : !!(e.buttons & MASK_LEFT);
    if (!maskOk) { stop(); return; }   // 收尾那次 mouseup 丢了
    if (!pan.moved &&
        Math.abs(e.clientX - pan.sx) + Math.abs(e.clientY - pan.sy) > DRAG_SLOP) {
      pan.moved = true;
    }
    var h = app();
    if (!h || !h.state || !h.state.view) { stop(); return; }
    h.state.view.x = pan.ox + (e.clientX - pan.sx);
    h.state.view.y = pan.oy + (e.clientY - pan.sy);
    if (!raf) raf = requestAnimationFrame(applyView);     // 一帧一次，别每个 mousemove 都重排
  }

  function onUp(e) {
    if (!pan) return;
    if (e.button !== pan.btn) return;
    stop();
  }

  /* 拖过之后的中键 click 不再往外发：节点里的 <a> 会被浏览器开成新标签页 */
  function onAux(e) {
    if (!justPanned || e.button !== BTN_MIDDLE) return;
    justPanned = false;
    e.preventDefault();
    e.stopPropagation();
  }

  /* 抓手拖过之后的左键 click 不再往外发：nodeLayer 的 click 会顺手 openPanel，
     「挪一下看看」变成「挪完还打开一个面板」。没拖过（原地点击）不吃。 */
  function onClick(e) {
    if (!justPannedLeft) return;
    justPannedLeft = false;
    e.preventDefault();
    e.stopPropagation();
  }

  /* 抓手/空格态下双击不新建（双击空白是基线新建菜单）：连点两下平移不该冒菜单 */
  function onDblClick(e) {
    if (!handActive() || foreignLeft(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
  }

  function onKeyDown(e) {
    if (e.key !== ' ' && e.key !== 'Spacebar') return;
    if (e.repeat || spaceHeld) { if (spaceHeld) e.preventDefault(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTyping(e) || overlayOpen()) return;
    /* 焦点在按钮/链接上时空格是激活它，不抢（键盘用户靠空格点按钮） */
    var ae = document.activeElement;
    if (ae && /^(BUTTON|A)$/.test(ae.tagName || '')) return;
    if (e.target && e.target.closest && e.target.closest('button, a')) return;
    e.preventDefault();            // 别让页面滚动
    setSpace(true);
  }

  function onKeyUp(e) {
    if (e.key !== ' ' && e.key !== 'Spacebar') return;
    if (!spaceHeld) return;
    e.preventDefault();
    setSpace(false);
  }

  function releaseAll() {
    stop();
    if (spaceHeld) setSpace(false);
  }

  function boot() {
    var b = boardEl();
    if (!b || b.__panMidBound) return;
    b.__panMidBound = true;
    injectCss();
    /* capture：先于上游与其它补丁层拿到 mousedown，preventDefault 才拦得住自动滚动 */
    b.addEventListener('mousedown', onDown, true);
    b.addEventListener('dblclick', onDblClick, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('auxclick', onAux, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', stop);
    window.addEventListener('blur', function () { if (spaceHeld) setSpace(false); });
    document.addEventListener('visibilitychange', function () { if (document.hidden) releaseAll(); });
    paintTool();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 排障 / 自动化验收：能不能看到「正在用中键拖」，以及手动收尾。
     工具态也挂这里（不新增 window 全局）：canvas-keys.js 的 V / H 调 setTool。 */
  window.__panMid = {
    active: function () { return !!pan; },
    moved: function () { return !!(pan && pan.moved); },
    stop: stop,
    tool: function () { return tool; },
    setTool: setTool,
    spaceHeld: function () { return spaceHeld; },
    setSpace: setSpace,
    handActive: handActive
  };
})();
