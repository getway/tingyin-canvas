/* canvas-pan-middle.js —— 滚珠按住也能拖动画布（2026-11-29 用户需求）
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
 * 收尾认三处（mouseup / buttons 掉 0 / 失焦切后台）：上游那套 releaseGestures 只管它
 * 自己的 drag，管不到这里；漏一处就会「不按键也一直跟着鼠标飘」——那个坑 2026-11-29
 * 刚在上游修过一次，不在补丁层重犯。
 *
 * 浮层不归这里管：面板 / 右键菜单 / 浮层（.h3-panel .h3-pop .h3-ctx .h3-createmenu）
 * 里的中键原样放行；补丁层的弹窗（蒙版 / 对话框）都挂在 body 上，压根不进 #board。
 */
(function () {
  'use strict';

  var BTN_MIDDLE = 1;
  var MASK_MIDDLE = 4;      // MouseEvent.buttons 里的中键位
  var DRAG_SLOP = 2;        // 超过这个位移才算「拖过」，用来决定要不要吃掉 auxclick

  var pan = null;           // { sx, sy, ox, oy, moved }
  var raf = 0;
  var justPanned = false;

  function app() { return window.__h3 || null; }
  function boardEl() { return document.getElementById('board'); }

  /* 面板 / 菜单 / 顶栏里的中键留给它们自己（比如菜单内部滚动） */
  function foreign(target) {
    if (!target || !target.closest) return true;
    return !!target.closest('.h3-panel, .h3-pop, .h3-ctx, .h3-createmenu, .h3-fab, .h3-top, .h3-side');
  }

  function applyView() {
    raf = 0;
    var h = app();
    if (!h || !pan || typeof h.applyView !== 'function') return;
    h.applyView();
  }

  function start(e) {
    var h = app();
    if (!h || !h.state || !h.state.view) return;
    pan = { sx: e.clientX, sy: e.clientY, ox: h.state.view.x, oy: h.state.view.y, moved: false };
    justPanned = false;
    var b = boardEl();
    if (b) b.classList.add('panning');
  }

  function stop() {
    if (!pan) return;
    justPanned = !!pan.moved;
    pan = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    var b = boardEl();
    if (b) b.classList.remove('panning');
    /* 松手那一帧可能还差一帧没画：补一次，避免停手后画布落在半路 */
    var h = app();
    if (h && typeof h.applyView === 'function') h.applyView();
  }

  function onDown(e) {
    if (e.button !== BTN_MIDDLE || pan) return;
    if (foreign(e.target)) return;
    e.preventDefault();          // 拦掉浏览器自动滚动；也顺手挡掉中键拖拽的选区
    start(e);
  }

  function onMove(e) {
    if (!pan) return;
    if (!(e.buttons & MASK_MIDDLE)) { stop(); return; }   // 收尾那次 mouseup 丢了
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
    if (e.button !== BTN_MIDDLE) return;
    stop();
  }

  /* 拖过之后的中键 click 不再往外发：节点里的 <a> 会被浏览器开成新标签页 */
  function onAux(e) {
    if (!justPanned || e.button !== BTN_MIDDLE) return;
    justPanned = false;
    e.preventDefault();
    e.stopPropagation();
  }

  function boot() {
    var b = boardEl();
    if (!b || b.__panMidBound) return;
    b.__panMidBound = true;
    /* capture：先于上游与其它补丁层拿到 mousedown，preventDefault 才拦得住自动滚动 */
    b.addEventListener('mousedown', onDown, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('auxclick', onAux, true);
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', function () { if (document.hidden) stop(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 排障 / 自动化验收：能不能看到「正在用中键拖」，以及手动收尾 */
  window.__panMid = {
    active: function () { return !!pan; },
    moved: function () { return !!(pan && pan.moved); },
    stop: stop
  };
})();
