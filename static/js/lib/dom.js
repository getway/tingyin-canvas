/* 前端 DOM 小工具：一份实现，页面里的 `function esc(...)` 只是它的一行别名。
 *
 * 为什么要有它：`esc()` 在 47 个脚本里各有一份，14 种写法、其实只有两种语义
 * （差在要不要转义单引号）。`scripts/frontend_audit.py` 盯着「不许再抄」。
 *
 * 三个出口，输出与迁移前逐字一致：
 *   esc(v)         转义 & < > " '（35 个脚本原来那份）
 *   escNoQuote(v)  只转义 & < > "（12 个脚本原来那份，单引号原样留着）
 *   toast(msg,bad) 轻提示（alert 的站内形态）：页面已有 #toast 容器就用它，
 *                  没有就临时挂一颗暗色角标。样式在 canvas-dialog.css（同一个出口注入）。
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

  /* 轻提示：消息类反馈不该用 alert 打断页面。两种落点 —— 页面自带 #toast 容器
     （各页样式自管，只改文字与 error 类），没有就临时挂一颗 3.6s 自动消失的角标。
     定时器挂在函数上（toast._t）：连点两次只保留最后一条，不会叠出两颗。 */
  function toast(msg, bad) {
    var box = document.getElementById('toast');
    if (box) {
      box.textContent = msg;
      box.classList.toggle('error', !!bad);
      box.hidden = false;
      clearTimeout(toast._t);
      toast._t = setTimeout(function () { box.hidden = true; }, 3600);
      return;
    }
    var el = document.createElement('div');
    el.className = 'cdlg-toast' + (bad ? ' bad' : '');
    el.textContent = msg;
    el.setAttribute('data-cdlg-toast', '1');
    document.body.appendChild(el);
    /* 强制一帧 reflow 让过渡生效：出现 → 停留 → 淡出移除 */
    void el.offsetHeight;
    el.classList.add('on');
    setTimeout(function () { el.classList.remove('on'); }, 3200);
    setTimeout(function () { el.remove(); }, 3600);
  }

  window.TingyinDOM = { esc: esc, escNoQuote: escNoQuote, toast: toast };
  /* 全站别名：非画布页面（应用库 / 画布列表 / 素材库）不用知道 __dlg 的来历 */
  window.siteToast = toast;
})();
