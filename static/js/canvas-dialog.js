/* canvas-dialog.js —— 全站通用弹窗（画布补丁层 + 应用库 / 画布列表 / 素材库共用）
 *
 * 2026-11-12：把 dock「模板」里会触发 window.confirm 的替换确认换成站内深色弹窗。
 * 2026-11-13：升级为全站删除确认的统一入口——原生 confirm 是浅色系统框，压在深色
 *             界面上很割裂；这里按 libtv 的观感做（圆角深卡、灰字说明、右侧按钮，
 *             确认键白底深字）。对外两个别名：
 *               window.siteConfirm(opts) → Promise<boolean>
 *               window.siteChoose(opts)  → Promise<index|null>
 *             页面没加载本脚本时，调用方用 `(window.siteConfirm ? … : confirm(…))`
 *             一行回退，不会点了没反应。
 * 2026-11-14：补 **输入框模式**——原生 window.prompt（「新项目名称」那种）是浏览器
 *             顶部的一条白条，既不带标签也没法校验，和站内弹层完全两个世界。现在
 *             `window.sitePrompt(opts) → Promise<string|null>`，标题 + 说明 + 单个输入框，
 *             回车即提交、Esc 取消；取消返回 null（和原生 prompt 语义一致）。
 * 约束 R3：不碰 h3-canvas.js（基线删除确认按基线偏移另行登记）。
 */
(function () {
  'use strict';

  var CSS_HREF = '/static/css/canvas-dialog.css?v=' + (window.__ASSET_V__ || '');
  var VERSION = '2026.11.14.1';
  var mask = null;
  var titleEl = null;
  var msgEl = null;
  var noteEl = null;
  var listEl = null;
  var fieldEl = null;
  var labelEl = null;
  var inputEl = null;
  var footEl = null;
  var resolver = null;
  var mode = 'confirm';
  var previousFocus = null;

  function esc(s) { return window.TingyinDOM.escNoQuote(s); }

  function injectCss() {
    /* 样式通常已经由 `app/asset_version.py` 在出口注入（统一样式，全站一份）。
       这里只兜「页面是自己拼的、没走出口」那种情况；判据按 href 认，不按自家属性认，
       否则出口那份与这份各挂一个 link（同一份 CSS 请求两遍，2026-12-12 实测）。 */
    if (document.querySelector('link[data-cdlg-css], link[href*="canvas-dialog.css"]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-cdlg-css', '1');
    document.head.appendChild(link);
  }

  function ensure() {
    if (mask) return;
    injectCss();
    mask = document.createElement('div');
    mask.className = 'cdlg-mask';
    mask.hidden = true;
    mask.innerHTML = '<div class="cdlg-card" role="dialog" aria-modal="true" aria-labelledby="cdlgTitle">'
      + '<div class="cdlg-head"><div class="cdlg-title" id="cdlgTitle"></div></div>'
      + '<div class="cdlg-msg"></div>'
      + '<div class="cdlg-field" hidden><label class="cdlg-label" for="cdlgInput"></label>'
      + '<input class="cdlg-input" id="cdlgInput" type="text" autocomplete="off" spellcheck="false"></div>'
      + '<div class="cdlg-note" hidden></div>'
      + '<div class="cdlg-list" hidden></div>'
      + '<div class="cdlg-foot"></div></div>';
    document.body.appendChild(mask);
    titleEl = mask.querySelector('.cdlg-title');
    msgEl = mask.querySelector('.cdlg-msg');
    noteEl = mask.querySelector('.cdlg-note');
    listEl = mask.querySelector('.cdlg-list');
    fieldEl = mask.querySelector('.cdlg-field');
    labelEl = mask.querySelector('.cdlg-label');
    inputEl = mask.querySelector('.cdlg-input');
    footEl = mask.querySelector('.cdlg-foot');
    mask.addEventListener('mousedown', function (e) {
      // 点遮罩等同取消：删除类确认不该因为点空白就误执行
      if (e.target === mask) finish(null);
    });
    listEl.addEventListener('click', function (e) {
      var b = e.target.closest('[data-cdlg-i]');
      if (!b) return;
      var i = Number(b.dataset.cdlgI);
      if (mode === 'choose' && Number.isFinite(i)) finish(i);
    });
    footEl.addEventListener('click', function (e) {
      var b = e.target.closest('[data-cdlg-act]');
      if (!b) return;
      finish(b.dataset.cdlgAct === 'ok');
    });
    document.addEventListener('keydown', onKey, true);
  }

  function finish(value) {
    if (!resolver) return;
    // 输入模式：回车 / 确定这类「布尔同意」要带出输入框里的值
    if (mode === 'prompt' && value === true) value = inputEl ? inputEl.value : '';
    var done = resolver;
    resolver = null;
    mask.hidden = true;
    /* 焦点回位：回到打开弹窗前那个元素（还在文档里才回，已被重绘摘掉
       就不硬塞，免得焦点落到已脱离文档的节点上等于丢失） */
    var back = previousFocus;
    previousFocus = null;
    if (back && back.focus && document.contains(back)) {
      try { back.focus(); } catch (e) { }
    }
    done(value);
  }

  /* 焦点陷阱：弹窗开着时 Tab 只在卡片内循环。aria-modal 只是宣告，
     不拦 Tab 的话键盘焦点会走到遮罩后面的页面控件上，操作的是
     看不见的东西。列表项/按钮/输入框都算，hidden 的不算。 */
  function trapTab(e) {
    var items = Array.prototype.filter.call(
      mask.querySelectorAll('button, input, [href], [tabindex]:not([tabindex="-1"])'),
      function (el) { return !el.disabled && el.offsetParent !== null; });
    if (!items.length) { e.preventDefault(); return; }
    var first = items[0];
    var last = items[items.length - 1];
    var active = document.activeElement;
    if (e.shiftKey && (active === first || !mask.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !mask.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  }

  function onKey(e) {
    if (!mask || mask.hidden) return;
    if (e.key === 'Tab') { trapTab(e); return; }
    // 输入框里按 Esc 不该顺手关掉确认框；但输入模式里 Esc 就是「取消」
    var tag = (e.target && e.target.tagName || '').toLowerCase();
    if (e.key === 'Escape') {
      /* Esc 一律取消本弹窗（含输入模式）；stopPropagation 防止底下
         的设置弹窗也收到同一次 Esc 跟着关掉——一层一层退。 */
      e.preventDefault();
      e.stopPropagation();
      finish(null);
      return;
    }
    if (e.key === 'Enter' && (mode === 'confirm' || mode === 'prompt')) {
      if (tag === 'textarea') return;
      /* 焦点在按钮上时 Enter 归按钮原生激活（焦点在「取消」就必须取消）：
         全局 capture 一律 finish(true) 会把用户 Shift+Tab 到取消后的回车
         变成确认，删除类确认等于没有取消键（P0-2，2026-12-18 实测）。 */
      var btn = e.target && e.target.closest
        ? e.target.closest('[data-cdlg-act],[data-cdlg-i]') : null;
      if (btn) return;
      /* 焦点不在按钮（输入框 / 卡片本体）：回车等同确定，与原生 prompt 一致 */
      e.preventDefault();
      finish(true);
    }
  }

  function buttons(opts) {
    var cancel = '<button type="button" class="cdlg-btn" data-cdlg-act="cancel">'
      + esc(opts.cancelText || '取消') + '</button>';
    if (mode === 'choose') return cancel;
    // 危险操作也走「白底深字」的确认键（libtv 口径）：红色留给文案，不给按钮上色
    return cancel + '<button type="button" class="cdlg-btn ' + (opts.danger ? 'danger' : 'primary')
      + '" data-cdlg-act="ok">' + esc(opts.okText || (opts.danger ? '确定删除' : '确定')) + '</button>';
  }

  function open(opts) {
    ensure();
    if (resolver) finish(null);
    mode = opts.mode === 'choose' ? 'choose' : (opts.mode === 'prompt' ? 'prompt' : 'confirm');
    previousFocus = document.activeElement;
    titleEl.textContent = opts.title || '提示';
    // 老调用方习惯用 \n 拼多句，textContent + pre-wrap 能原样换行
    msgEl.textContent = opts.message || '';
    msgEl.hidden = !opts.message;
    noteEl.textContent = opts.note || '';
    noteEl.hidden = !opts.note;
    listEl.hidden = mode !== 'choose';
    listEl.innerHTML = mode === 'choose' ? (opts.items || []).map(function (item, i) {
      return '<button type="button" class="cdlg-item" data-cdlg-i="' + i + '"><b>' + esc(item.label)
        + '</b>' + (item.meta ? '<small>' + esc(item.meta) + '</small>' : '') + '</button>';
    }).join('') : '';
    fieldEl.hidden = mode !== 'prompt';
    if (mode === 'prompt') {
      labelEl.textContent = opts.label || '';
      labelEl.hidden = !opts.label;
      inputEl.value = opts.value == null ? '' : String(opts.value);
      inputEl.placeholder = opts.placeholder || '';
      inputEl.maxLength = Number(opts.maxLength) > 0 ? Number(opts.maxLength) : 524288;
    }
    footEl.innerHTML = buttons(opts);
    mask.hidden = false;
    /* danger 默认聚焦「取消」：误删的代价远大于多按一次 Tab（P0-2）。
       非 danger 仍聚焦确定，普通确认回车即过。 */
    var first = mode === 'prompt' ? inputEl
      : (listEl.querySelector('button')
        || footEl.querySelector(opts.danger ? '[data-cdlg-act="cancel"]' : '[data-cdlg-act="ok"]')
        || footEl.querySelector('button'));
    if (first) {
      try {
        first.focus();
        if (mode === 'prompt' && first.select) first.select();
      } catch (e) { }
    }
    return new Promise(function (resolve) { resolver = resolve; });
  }

  function confirm(opts) {
    var o = opts || {};
    o.mode = 'confirm';
    return open(o).then(function (v) { return v === true; });
  }

  function choose(opts) {
    var o = opts || {};
    o.mode = 'choose';
    return open(o).then(function (v) { return v == null ? null : v; });
  }

  /* 输入框模式：取消返回 null（和原生 prompt 一致），确定返回原始字符串
     （不替调用方 trim——「空白视为未填」这类判断留在业务侧）。 */
  function ask(opts) {
    var o = opts || {};
    o.mode = 'prompt';
    return open(o).then(function (v) {
      if (v === true || typeof v === 'string') return String(v);
      return null;
    });
  }

  /* 轻提示：实现只有一份，在 static/js/lib/dom.js（`TingyinDOM.toast`），这里是一行
     别名 —— 跟早先的 esc() 迁移同一套口径（`scripts/frontend_audit.py` 只减不增）。
     画布页没有 #toast 容器时它会自己挂角标，样式见 canvas-dialog.css（同一个出口注入）。 */
  function toast(msg, bad) { return window.TingyinDOM.toast(msg, bad); }

  /* 2026-12-26：画布页 #toast 原先挂在 <main class="h3-board"> 里，被 #h3app(position:fixed)
     的层叠上下文关住，基线 z-index:100 又低于导演台 #lfdDirector(500)。实测导演台开着时
     报错条整条压在面板下面看不到，平时又贴在画布最底边（远景缩放下根本注意不到）。
     基线 h3-canvas.js / h3-canvas.css 不改（R3）：这里把同一个 .h3-toast 节点挪到 body
     直接挂载（toast() 每次按 #toast 现查，不受影响），样式口径见 ux-global.css §17：
     报错态置顶居中、层级压过所有浮层。 */
  function liftH3Toast() {
    var t = document.getElementById('toast');
    if (t && t.classList && t.classList.contains('h3-toast') && t.parentNode !== document.body) {
      document.body.appendChild(t);
    }
  }
  liftH3Toast();

  window.__dlg = {
    version: VERSION,
    confirm: confirm,
    choose: choose,
    prompt: ask,
    toast: toast,
    close: function () { finish(null); },
    isOpen: function () { return !!(mask && !mask.hidden); }
  };
  /* 全站别名：非画布页面（应用库 / 画布列表 / 素材库）不用知道 __dlg 的来历。
     siteToast 不在这里挂 —— 它随实现一起在 lib/dom.js 里（见上面 toast 的注释）。 */
  /* 2026-12-24：被「按内容撑高」的 iframe 包着时（设置弹窗 → 简洁页 → 云端 GPU 页），
     本页视口高度 = 整页文档高度，position:fixed 的确认框会落在内容正中间而不是用户眼前
     （实测 2778px 高的内层 iframe：点关机后确认框出现在中段，滚过去时远端 GPU 卡片已出视野）。
     同源顶层窗口有同一套实现就直接委托过去，按真实视口居中。 */
  function hostApi(name) {
    try {
      if (window.top && window.top !== window && window.top.location
          && window.top.location.origin === window.location.origin) {
        var fn = window.top[name];
        if (typeof fn === 'function') return fn;
      }
    } catch (e) { /* 跨域 / 沙箱：退回本页实现 */ }
    return null;
  }
  var hostConfirm = hostApi('siteConfirm');
  var hostChoose = hostApi('siteChoose');
  var hostPrompt = hostApi('sitePrompt');
  window.siteConfirm = hostConfirm ? function (o) { return hostConfirm(o); } : confirm;
  window.siteChoose = hostChoose ? function (o) { return hostChoose(o); } : choose;
  window.sitePrompt = hostPrompt ? function (o) { return hostPrompt(o); } : ask;
})();
