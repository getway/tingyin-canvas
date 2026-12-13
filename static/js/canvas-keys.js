/* canvas-keys.js —— 画布快捷键浮层（补丁层，不碰基线）
 *
 * 2026-12-09 用户：「把快捷键放到画布上比较显眼的位置」。
 * 背景：键位表原来挂在「使用说明」弹窗里，还要再点开一层 <details> 折叠区；
 *   顶栏那个 ? 图标又被 canvas-topbar-tools.js 收进隐藏容器（ITEMS 里有 btnHelp），
 *   结果就是「画布上看不到任何快捷键入口」。
 *
 * 做法（三件事，别再加第四件）：
 *   ① 顶栏「保存」右边放一个常驻 chip（h3.html 的 #btnKeys，不叫 btnHelp，
 *      免得被 topbar-tools 的 ITEMS 名单收走），点开 #keysModal；
 *   ② 键位表从使用说明弹窗**整块搬进** #keysModal —— 全仓只有这一份清单，
 *      说明弹窗里只留一句指针 + 一个按钮（AGENTS §4「清单唯一」）；
 *   ③ 补两个键盘入口：? 随时打开、Esc 只关这一层。
 *
 * 与其它补丁的边界：
 *   · Esc 挂在 window 捕获阶段、且只在浮层开着时才 eat —— 关掉之后按 Esc
 *     仍旧交给 msel 清空选中（同 canvas-img-compare.js 的先例）；
 *   · 输入框里打字时 ? 不抢键（提示词框是 contenteditable）；
 *   · 不建第二套键位数据：所有文案仍在 h3.html，这里只做开关与聚焦。
 *
 * 约束（AGENTS.md R3 / R10）：h3-canvas.js / css 一行不改；原生 ES，无构建链、无 CDN。
 * 样式在 canvas-keys.css（h3.html 静态引入，键帽等沿用基线 .h3-kb-*）。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.11.1';

  var modal = null;
  var btn = null;
  var lastFocus = null;

  function $(id) { return document.getElementById(id); }

  function isOpen() { return !!(modal && !modal.hidden); }

  /* 正在输入时不抢键：input / textarea / contenteditable（提示词框就是可编辑 div） */
  function isTyping(e) {
    var t = (e && e.target) || document.activeElement;
    if (!t || !t.tagName) return false;
    var tag = t.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!(t.isContentEditable || (t.closest && t.closest('[contenteditable="true"]')));
  }

  function open() {
    if (!modal) return;
    lastFocus = document.activeElement;
    /* 说明弹窗开着时先收掉：两个 h3-modal 同 z-index 叠在一起，关一个会连另一个一起漏出来 */
    var help = $('helpModal');
    if (help) help.hidden = true;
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

  function onKeyDown(e) {
    if (isOpen()) {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
      return;
    }
    /* ? = Shift + /（部分键盘布局是别的码，按字符判比按 keyCode 稳） */
    if (e.key !== '?' && e.key !== '？') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTyping(e)) return;
    e.preventDefault();
    e.stopPropagation();
    open();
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

    window.addEventListener('keydown', onKeyDown, true);

    window.__keys = {
      version: VERSION,
      open: open,
      close: close,
      toggle: toggle,
      isOpen: isOpen
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
