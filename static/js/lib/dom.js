/* 前端 DOM 小工具：一份实现，页面里的 `function esc(...)` 只是它的一行别名。
 *
 * 为什么要有它：`esc()` 在 47 个脚本里各有一份，14 种写法、其实只有两种语义
 * （差在要不要转义单引号）。`scripts/frontend_audit.py` 盯着「不许再抄」。
 *
 * 三个出口，输出与迁移前逐字一致：
 *   esc(v)         转义 & < > " '（35 个脚本原来那份）
 *   escNoQuote(v)  只转义 & < > "（12 个脚本原来那份，单引号原样留着）
 *   toast(msg,bad) 轻提示（alert 的站内形态）：右下角队列叠加（连发不互相
 *                  顶掉）、aria-live 播报、错误停留更久、层级压过 modal。
 *                  样式在 canvas-dialog.css（同一个出口注入）。
 *
 * 为什么 toast 也在这里：`function toast(` 曾经 52 处各一份。它跟 esc 一样是「全站只有
 * 一种正确写法」的东西，放在 lib 才让页面那份退化成一行别名 —— 放在 canvas-dialog.js
 * 里不算数（那份脚本自己也是页面脚本，只加不减的门禁不认）。`window.siteToast` 由这里
 * 挂出来，非画布页面不用知道 canvas-dialog 的存在。
 *
 * 由 `app/asset_version.py` 在统一出口注入到每个页面的 <head> 之后（紧跟 lib/api.js）。
 */
(function () {
  'use strict';

  var FULL = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  var NO_QUOTE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return FULL[c]; });
  }

  function escNoQuote(v) {
    return String(v == null ? '' : v).replace(/[&<>"]/g, function (c) { return NO_QUOTE[c]; });
  }

  /* 全局交互样式兜底：ux-global.css 在核心页静态引入，其余页面靠这里
     补挂同一份（焦点环 / 窄屏顶栏全站都要有，不逐页改 HTML）。
     mobile.css（移动端全局层：安全区 / 底部导航 / 弹窗 sheet 化）沿用
     同一机制：home / canvas-list / asset-manager 三页静态引入，
     其余页面在这里补挂。分镜台（/h3）跳过 mobile.css——画布页的移动
     形态由画布层自己的补丁负责，两层同时改同一块布局必然打架。
     版本戳读出口注入的 __ASSET_V__，不写死（R16，与 canvas-dialog 同口径）。 */
  function injectCss(name, attr) {
    if (document.querySelector('link[href*="' + name + '"]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/css/' + name + '?v=' + (window.__ASSET_V__ || '');
    link.setAttribute(attr, '1');
    document.head.appendChild(link);
  }
  function injectUxCss() {
    try {
      if (!document.head) return;
      injectCss('ux-global.css', 'data-ux-global-css');
      if (!/^\/h3(\/|$)/.test(location.pathname)) {
        injectCss('mobile.css', 'data-mobile-css');
      }
    } catch (e) { /* 样式兜底失败不挡页面脚本 */ }
  }
  /* 等 DOMContentLoaded 再挂：那时静态引入的页面样式都已就位，
     兜底表排在最后才压得住同特异性的页面规则；静态引入过的页面
     在那时也能被 querySelector 认出来，不重复加载同一份。 */
  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectUxCss);
  } else {
    injectUxCss();
  }

  /* 轻提示：消息类反馈不该用 alert 打断页面。
   * 2026-12-18 收敛口径（优化清单 Toast 一项）：
   *   · 队列叠加：右下角一个栈，连发几条就叠几张，不再单槽互相顶掉
   *     （旧口径页面 #toast 只改文字，错误提示常被随后的成功提示盖掉；
   *     页面自带的 #toast 容器从此不再被这里使用，各页本地 toast
   *     逐步改成一行转发到这里）。
   *   · aria-live：栈是 polite live region，错误卡 role=alert 立即播报。
   *   · 时长分级：普通 3.6s，错误 7s（要读完原因再决定下一步），
   *     长文案再按字数加一点，上限封顶免得常驻。
   *   · 层级：栈的 z-index 压过确认框遮罩与设置弹窗（canvas-dialog.css）。
   * 栈里最多留 5 张，超出的先摘最旧的——连环报错不该把屏幕糊满。 */
  var toastStack = null;
  function ensureToastStack() {
    if (toastStack && toastStack.parentNode) return toastStack;
    toastStack = document.createElement('div');
    toastStack.className = 'ux-toast-stack';
    toastStack.setAttribute('aria-live', 'polite');
    toastStack.setAttribute('aria-atomic', 'false');
    document.body.appendChild(toastStack);
    return toastStack;
  }

  function toast(msg, bad, opts) {
    /* 嵌入自动撑高的 iframe 时，右下角 fixed 的提示栈落在整页底部看不见；
       同源顶层窗口有同一套实现就交给它，按真实视口右下角出现。 */
    try {
      if (window.top && window.top !== window && window.top.TingyinDOM
          && typeof window.top.TingyinDOM.toast === 'function'
          && window.top.TingyinDOM.toast !== toast) {
        return window.top.TingyinDOM.toast(msg, bad, opts);
      }
    } catch (e) { /* 跨域 / 沙箱：退回本页实现 */ }
    if (!document.body) return;
    var stack = ensureToastStack();
    while (stack.children.length >= 5) stack.firstChild.remove();
    var text = String(msg == null ? '' : msg);
    var el = document.createElement('div');
    el.className = 'ux-toast' + (bad ? ' bad' : '');
    el.setAttribute('role', bad ? 'alert' : 'status');
    el.setAttribute('data-ux-toast', '1');
    el.textContent = text;
    if (opts && opts.action && typeof opts.action.onClick === 'function') {
      var act = document.createElement('button');
      act.type = 'button';
      act.className = 'ux-toast-act';
      act.textContent = opts.action.label || '撤销';
      act.onclick = function () { el.remove(); opts.action.onClick(); };
      el.appendChild(act);
    }
    stack.appendChild(el);
    /* 强制一帧 reflow 让过渡生效：出现 → 停留 → 淡出移除 */
    void el.offsetHeight;
    el.classList.add('on');
    var stay = opts && Number(opts.duration) > 0 ? Number(opts.duration)
      : (opts && opts.action ? 8000
        : (bad ? 7000 : 3600) + Math.min(2400, Math.max(0, text.length - 40) * 30));
    setTimeout(function () { el.classList.remove('on'); }, stay);
    setTimeout(function () { el.remove(); }, stay + 400);
  }

  /* 移动端软键盘避让：输入框聚焦后键盘弹起，字段常被键盘盖住一半。
     只在粗指针（触屏）启用，桌面与分镜台（/h3，画布自己管视口）不碰。
     口径是「够用就别动」：等键盘动画落定后量一次可视区，字段完整可见
     就什么都不做；被盖住才 scrollIntoView 到中央。visualViewport 的
     resize（键盘开合 / 旋转）同样复查一次当前聚焦字段。 */
  function installKeyboardGuard() {
    try {
      if (/^\/h3(\/|$)/.test(location.pathname)) return;
      if (!window.matchMedia ||
          !window.matchMedia('(hover: none) and (pointer: coarse)').matches) return;
      var timer = 0;
      function editable(el) {
        if (!el || el === document.body) return false;
        var tag = el.tagName;
        return tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable ||
          (tag === 'INPUT' && !/^(checkbox|radio|range|color|file|button|submit|hidden)$/.test(el.type || ''));
      }
      function ensureVisible() {
        var el = document.activeElement;
        if (!editable(el) || !el.getBoundingClientRect) return;
        var vv = window.visualViewport;
        var viewH = vv ? vv.height : window.innerHeight;
        var rect = el.getBoundingClientRect();
        if (rect.bottom <= viewH - 8 && rect.top >= 0) return;
        var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
      }
      function schedule() {
        clearTimeout(timer);
        timer = setTimeout(ensureVisible, 320);
      }
      document.addEventListener('focusin', function (e) {
        if (editable(e.target)) schedule();
      });
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', schedule);
      }
    } catch (e) { /* 键盘避让失败不挡页面脚本 */ }
  }
  installKeyboardGuard();

  /* 首页移动快捷入口条：手机首屏先给创作入口（画布创作 / 对话创作 /
     灵感市集一键复刻 / 模板精选），再往下才是横幅与最近画布。
     只注入 DOM，显隐全由 mobile.css 的断点管（桌面 display:none，
     转屏/拉宽窗口自动收起，不用监听 resize）。动作全部复用现有入口：
     新建画布点页面自己的 #newCanvasBtn、对话创作点全局助手的
     .ga-launch（defer 脚本，点击时早已就位；不在就落到 /pipelines），
     灵感/模板走资产页既有深链 ?tab=market / ?tab=templates。
     底部一行点明多端接力，并给 Web Share 分享当前页到其他设备
     （不支持时退化为复制链接）。 */
  function installHomeQuickBar() {
    try {
      if (!/^\/(home(\.html)?)?$/.test(location.pathname)) return;
      var host = document.getElementById('homeScroll');
      if (!host || host.querySelector('.mob-quick')) return;
      var bar = document.createElement('nav');
      bar.className = 'mob-quick';
      bar.setAttribute('aria-label', '快捷创作入口');
      var row = document.createElement('div');
      row.className = 'mob-quick-row';
      function item(label, sub, primary, onClick, href) {
        var el = document.createElement(href ? 'a' : 'button');
        el.className = 'mob-quick-item' + (primary ? ' primary' : '');
        if (href) el.href = href; else el.type = 'button';
        var b = document.createElement('span');
        b.textContent = label;
        var s = document.createElement('small');
        s.textContent = sub;
        el.appendChild(b);
        el.appendChild(s);
        if (onClick) el.addEventListener('click', onClick);
        row.appendChild(el);
      }
      item('新建画布', '画布创作', true, function () {
        var btn = document.getElementById('newCanvasBtn');
        if (btn) btn.click(); else location.href = '/canvas-list.html';
      });
      item('对话创作', 'AI 助手', false, function () {
        var launch = document.querySelector('.ga-launch');
        if (launch && !launch.hidden) launch.click();
        else location.href = '/pipelines';
      });
      item('灵感市集', '一键复刻', false, null, '/asset-manager.html?tab=market');
      item('模板精选', '提示词模板', false, null, '/asset-manager.html?tab=templates');
      bar.appendChild(row);
      var note = document.createElement('div');
      note.className = 'mob-quick-note';
      var text = document.createElement('span');
      text.textContent = '同一服务器，手机与电脑打开的是同一批画布，可接力创作。';
      note.appendChild(text);
      var share = document.createElement('button');
      share.type = 'button';
      share.className = 'mob-quick-share';
      share.textContent = '分享到其他设备';
      share.addEventListener('click', function () {
        var data = { title: document.title || '听音', url: location.href };
        if (navigator.share) {
          navigator.share(data).catch(function () { /* 用户取消不算错误 */ });
        } else if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(location.href).then(function () {
            toast('链接已复制，在其他设备打开即可接力');
          }, function () { toast('复制失败，请手动复制这个链接：' + location.href, true); });
        } else {
          /* 安卓 WebView 壳里没有地址栏、navigator.share/clipboard 也常不可用，
             兜底文案必须把链接本身给出来，不能只说「复制地址栏」。 */
          toast('当前环境不支持分享，请手动复制这个链接：' + location.href, true);
        }
      });
      note.appendChild(share);
      bar.appendChild(note);
      host.insertBefore(bar, host.firstChild);
    } catch (e) { /* 快捷条失败不挡页面脚本 */ }
  }
  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installHomeQuickBar);
  } else {
    installHomeQuickBar();
  }

  window.TingyinDOM = { esc: esc, escNoQuote: escNoQuote, toast: toast };
  /* 全站别名：非画布页面（应用库 / 画布列表 / 素材库）不用知道 __dlg 的来历 */
  window.siteToast = toast;
})();
