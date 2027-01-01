/* hardcode-audit: ui-form —— 引导步骤是界面文案清单，不是业务数据模型。
 *
 * canvas-guide.js —— 画布「新手引导」（补丁层，不改 R3 基线）
 *
 * 形态仿通用分步导引：半透明遮罩挖一个高亮框套住目标元素，旁边浮一张说明卡，
 * 卡上有圆点进度与「上一步 / 下一步」。文案全部写本画布真实功能，步骤清单
 * 只在 steps 一处（加一步只改这一处）。
 *
 * 目标一律选画布页稳定存在的元素；目标不可见（空画布 / 面板未开）时退到
 * 下一个定位器，再不行就不画高亮框、卡片居中 —— 引导不能因为找不到某个节点而卡住。
 *
 * 自动跟随界面（AGENTS 7.6）：每步 locate 是一串按优先级排的定位器
 *   anchor=<data-guide 值> / id=<元素 id> / sel=<CSS 选择器> / text=<可见文案>
 * 每次翻步、resize 都重新算，不缓存元素；静态目标在 h3.html / 生成处打 data-guide，
 * 动态目标（节点卡）用 sel + 独立兜底。界面改了只要锚点或文案还在就自动跟上；
 * 全丢时 console.warn 一次，并用 __canvasGuide.audit() 报出是哪一步。
 * 门禁：python scripts/guide_check.py（release_check 已接入），步数写进 chip title。
 *
 * 入口：顶栏 #btnGuide（id 不在 canvas-topbar-tools.js 的 ITEMS 名单里）。
 * 键盘：Esc 关闭、← / → 翻步；输入框打字时不接管（画布提示词框是 contenteditable）。
 *
 * 空画布引导（不弹窗）：#emptyState 里已有一排新建按钮，缺的是三条「不用点按钮」
 * 的路——双击空白新建、把图片拖进画布、从模板开始。injectEmptyHint() 在空状态
 * 卡片里补一行提示 + 一个「新建提示词（可插入模板）」按钮（模板插入要先有提示词
 * 节点，空画布上「更多→插入六段式骨架」无节点可插、是死路，所以入口落在这里）。
 * 提示行可 × 关掉并记 localStorage，老用户关一次永不再见；有节点时空状态整体
 * 隐藏，提示行跟着消失。不自动弹引导、不抢焦点。
 * 样式在 canvas-guide.css，颜色只读 --h3-* 主题令牌，深浅主题都跟得住。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.18.1';
  var SEEN_KEY = 'h3.guide.seen.v1';
  var EMPTY_HINT_KEY = 'h3.guide.emptyHint.v1';

  /* 步骤清单：唯一一份。locate 按优先级排，取第一个真的画出来的；
     加一步只改这里，静态目标记得在 h3.html / 生成处补 data-guide（AGENTS 7.6）。 */
  var steps = [
    {
      title: '左侧：镜头与新建',
      body: '左边列着这块画布的所有镜头。点 logo 旁的小三角展开菜单，可以新建图片、视频和音频；点镜头名直接飞到那一段。',
      locate: ['anchor=sideNav', 'id=side', 'sel=.h3-side']
    },
    {
      title: '中间：无限分镜台',
      body: '这块画布就是分镜台。双击空白处可原地新建镜头，也可以把图片直接拖进画布；生成的图片、视频会落成可拖动的节点卡。拖空白处平移（或按住空格拖动），滚轮缩放。',
      locate: ['anchor=boardEmpty', 'id=emptyState', 'sel=.h3-empty', 'anchor=board']
    },
    {
      title: '节点：点开就能改',
      body: '点任意节点打开提示词面板，改完立即存盘。拖动卡片标题调整位置，从右侧圆点拖出连线接下一个镜头。',
      locate: ['sel=.h3-node', 'anchor=board']
    },
    {
      title: '顶栏：排版与视图',
      body: '镜头多了点「排版模板」一键整理；视角乱了点「适配视图」，所有卡片会回到眼前。',
      locate: ['anchor=topCenter', 'sel=.h3-top-center', 'text=排版模板']
    },
    {
      title: '标题与保存',
      body: '左上角改画布名后自动保存，Ctrl/⌘ + S 立即保存；顶栏「更多」里可以导出、导入画布。',
      locate: ['anchor=canvasTitle', 'id=canvasTitle', 'sel=.h3-title']
    },
    {
      title: '快捷键',
      body: '按 ? 或点顶栏「更多」→「键盘快捷键」打开键位表；V 选择、H 抓手、1 实际大小、2 缩放到选区；Esc 关闭面板、预览和这一层引导。',
      locate: ['anchor=moreMenu', 'text=更多']
    },
    {
      title: '设置与执行端',
      body: '点顶栏齿轮进设置：本地 ComfyUI、外部 API、本机浏览器分栏配置；节点卡上还能单独切换这一镜的生成渠道。',
      locate: ['anchor=topTools', 'id=topToolsBtn', 'text=设置']
    }
  ];

  var state = {
    on: false, index: 0, root: null, ring: null, card: null,
    title: null, body: null, dots: null, prev: null, next: null,
    close: null, lastFocus: null
  };

  function $(id) { return document.getElementById(id); }

  function isTyping(e) {
    var t = (e && e.target) || document.activeElement;
    if (!t || !t.tagName) return false;
    var tag = String(t.tagName).toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!(t.isContentEditable || (t.closest && t.closest('[contenteditable="true"]')));
  }

  var warned = {};

  /* DOM 里有 ≠ 画出来了：0×0 / hidden 的一律不算目标 */
  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8;
  }

  /* 文案兜底：只读可见控件，不认藏在帮助弹窗里的同名词 */
  function byText(word) {
    if (!document.querySelectorAll || !word) return null;
    var all = document.querySelectorAll('button, a, [role="button"], .h3-chip');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!visible(el)) continue;
      var text = (el.textContent || '') + ' ' + (el.getAttribute('title') || '')
        + ' ' + (el.getAttribute('aria-label') || '');
      if (text.indexOf(word) >= 0) return el;
    }
    return null;
  }

  function byLocator(spec) {
    var eq = String(spec || '').indexOf('=');
    if (eq < 0) return null;
    var kind = spec.slice(0, eq), val = spec.slice(eq + 1);
    if (!val) return null;
    if (kind === 'anchor') {
      return document.querySelector ? document.querySelector('[data-guide="' + val + '"]') : null;
    }
    if (kind === 'id') return $(val);
    if (kind === 'text') return byText(val);
    if (kind === 'sel') {
      try { return document.querySelector ? document.querySelector(val) : null; } catch (e) { return null; }
    }
    return null;
  }

  /* 按 locate 顺序挑第一个真画出来的；每次 paint 重算，界面改了自动跟上。
     report 给 audit() 用，逐条记命中情况；全失效只 warn 一次，别刷屏。 */
  function targetOf(step, report) {
    var locators = (step && step.locate) || [];
    for (var i = 0; i < locators.length; i++) {
      var el = byLocator(locators[i]);
      if (report) report.push({ locator: locators[i], found: !!el, visible: visible(el) });
      if (visible(el)) return el;
    }
    var name = (step && step.title) || '?';
    if (!warned[name]) {
      warned[name] = 1;
      if (window.console && console.warn) {
        console.warn('[canvas-guide] 步骤「' + name + '」定位器全失效：' + locators.join(' / ')
          + '。给新元素加 data-guide 或更新 locate，再跑 python scripts/guide_check.py');
      }
    }
    return null;
  }

  function audit() {
    return steps.map(function (step, i) {
      var report = [];
      var el = targetOf(step, report);
      return { index: i, title: step.title, hit: !!el, locators: report };
    });
  }

  function ringRect(el) {
    var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    if (!el) {
      var w = Math.min(360, vw - 24), h = 150;
      return { left: (vw - w) / 2, top: (vh - h) / 2, width: w, height: h, none: true };
    }
    var r = el.getBoundingClientRect();
    var pad = 6;
    var left = Math.max(2, r.left - pad);
    var top = Math.max(2, r.top - pad);
    var width = Math.min(vw - left - 2, r.width + pad * 2);
    var height = Math.min(vh - top - 2, r.height + pad * 2);
    return { left: left, top: top, width: Math.max(0, width), height: Math.max(0, height) };
  }

  /* 卡片贴着高亮框长：下方够就放下方，否则放上方，再不行居中（都不遮目标） */
  function cardRect(box) {
    var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    var cw = (state.card && state.card.offsetWidth) || 360;
    var ch = (state.card && state.card.offsetHeight) || 160;
    var gap = 14, edge = 10, left, top;
    if (box.none || box.width > vw * 0.7 || box.height > vh * 0.7) {
      left = (vw - cw) / 2;
      top = (vh - ch) / 2;
    } else if (box.top + box.height + gap + ch <= vh - edge) {
      left = box.left + box.width / 2 - cw / 2;
      top = box.top + box.height + gap;
    } else if (box.top - gap - ch >= edge) {
      left = box.left + box.width / 2 - cw / 2;
      top = box.top - gap - ch;
    } else {
      left = box.left + box.width / 2 - cw / 2;
      top = (vh - ch) / 2;
    }
    return {
      left: Math.max(edge, Math.min(left, vw - cw - edge)),
      top: Math.max(edge, Math.min(top, vh - ch - edge))
    };
  }

  function markSeen() {
    try { window.localStorage.setItem(SEEN_KEY, '1'); } catch (e) { /* 隐私模式写不进就算了 */ }
    var chip = $('btnGuide');
    if (chip && chip.classList) chip.classList.remove('h3-gd-hint');
  }

  function seen() {
    try { return window.localStorage.getItem(SEEN_KEY) === '1'; } catch (e) { return false; }
  }

  function paint() {
    var step = steps[state.index];
    if (!step || !state.card) return;
    if (state.title) state.title.textContent = step.title;
    if (state.body) state.body.textContent = step.body;

    if (state.dots) {
      var dots = state.dots.children || [];
      for (var i = 0; i < dots.length; i++) {
        if (dots[i].className) dots[i].className = 'h3-gd-dot' + (i === state.index ? ' on' : '');
      }
    }
    if (state.prev && state.prev.disabled !== undefined) state.prev.disabled = state.index === 0;
    if (state.next) state.next.textContent = state.index === steps.length - 1 ? '完成 →' : '下一步 →';

    var box = ringRect(targetOf(step));
    if (state.ring) {
      state.ring.style.left = box.left + 'px';
      state.ring.style.top = box.top + 'px';
      state.ring.style.width = box.width + 'px';
      state.ring.style.height = box.height + 'px';
      state.ring.style.display = box.none ? 'none' : '';
    }
    var pos = cardRect(box);
    state.card.style.left = pos.left + 'px';
    state.card.style.top = pos.top + 'px';
    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(function () {
        var again = cardRect(box);
        state.card.style.left = again.left + 'px';
        state.card.style.top = again.top + 'px';
      });
    }
  }

  function go(i) {
    if (!steps.length) return;
    state.index = Math.max(0, Math.min(steps.length - 1, i));
    paint();
  }

  function next() {
    if (state.index >= steps.length - 1) { close(); return; }
    go(state.index + 1);
  }

  function prev() { go(state.index - 1); }
  function isOpen() { return state.on; }

  function build() {
    if (state.root) return;
    var root = document.createElement('div');
    root.className = 'h3-gd';
    root.hidden = true;
    root.innerHTML = ''
      + '<div class="h3-gd-catch"></div>'
      + '<div class="h3-gd-ring"></div>'
      + '<div class="h3-gd-card" role="dialog" aria-modal="true" aria-label="新手引导">'
      + '  <div class="h3-gd-head">'
      + '    <span class="h3-gd-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.4v.2"/></svg></span>'
      + '    <b class="h3-gd-title"></b>'
      + '    <button type="button" class="h3-gd-close" aria-label="关闭引导">×</button>'
      + '  </div>'
      + '  <div class="h3-gd-body"></div>'
      + '  <div class="h3-gd-foot">'
      + '    <div class="h3-gd-dots"></div>'
      + '    <button type="button" class="h3-gd-prev">← 上一步</button>'
      + '    <button type="button" class="h3-gd-next">下一步 →</button>'
      + '  </div>'
      + '</div>';
    if (!document.body || !document.body.appendChild) return;
    document.body.appendChild(root);
    state.root = root;
    state.ring = root.querySelector('.h3-gd-ring');
    state.card = root.querySelector('.h3-gd-card');
    state.title = root.querySelector('.h3-gd-title');
    state.body = root.querySelector('.h3-gd-body');
    state.dots = root.querySelector('.h3-gd-dots');
    state.prev = root.querySelector('.h3-gd-prev');
    state.next = root.querySelector('.h3-gd-next');
    state.close = root.querySelector('.h3-gd-close');

    if (state.dots && document.createElement) {
      for (var i = 0; i < steps.length; i++) {
        var dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'h3-gd-dot';
        dot.setAttribute('aria-label', '第 ' + (i + 1) + ' 步');
        if (state.dots.appendChild) state.dots.appendChild(dot);
      }
    }
    var catcher = root.querySelector('.h3-gd-catch');
    if (catcher && catcher.addEventListener) catcher.addEventListener('click', close);
    if (state.close && state.close.addEventListener) state.close.addEventListener('click', close);
    if (state.prev && state.prev.addEventListener) state.prev.addEventListener('click', prev);
    if (state.next && state.next.addEventListener) state.next.addEventListener('click', next);
    if (state.dots && state.dots.addEventListener) {
      state.dots.addEventListener('click', function (e) {
        var all = state.dots.children || [];
        for (var j = 0; j < all.length; j++) {
          if (e.target === all[j]) { go(j); return; }
        }
      });
    }
  }

  function open() {
    build();
    if (!state.root || !state.card) return;
    state.lastFocus = document.activeElement;
    state.on = true;
    state.index = 0;
    state.root.hidden = false;
    paint();
    if (state.next && state.next.focus) { try { state.next.focus(); } catch (e) { /* 无焦点环境忽略 */ } }
  }

  function close() {
    if (!state.on) return;
    state.on = false;
    markSeen();
    if (state.root) state.root.hidden = true;
    if (state.lastFocus && state.lastFocus.focus && document.contains && document.contains(state.lastFocus)) {
      try { state.lastFocus.focus(); } catch (e) { /* 节点可能已被画布重画 */ }
    }
    state.lastFocus = null;
  }

  function onKey(e) {
    if (!state.on || isTyping(e)) return;
    var k = e.key;
    if (k === 'Escape' || k === 'Esc') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (k === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      next();
    } else if (k === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      prev();
    }
  }

  /* ------------------------- 空画布提示行 ------------------------- */
  function emptyHintDismissed() {
    try { return window.localStorage.getItem(EMPTY_HINT_KEY) === '1'; } catch (e) { return false; }
  }

  function dismissEmptyHint() {
    try { window.localStorage.setItem(EMPTY_HINT_KEY, '1'); } catch (e) { /* 隐私模式写不进就算了 */ }
    var el = document.querySelector && document.querySelector('[data-guide-empty-hint]');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  /* 只补一行、不弹窗：空状态卡片（#emptyState .h3-empty-in）里追加提示。
     三条路都走已有实现：双击新建（基线 openCreateMenu）、拖入图片
     （canvas-node-ux 的 drop 导入）、模板（先建提示词节点，面板里插六段式骨架；
     按钮复用空状态已有的 data-act="add-prompt" 入口，不自己拼节点）。 */
  function injectEmptyHint() {
    if (emptyHintDismissed()) return false;
    var host = document.querySelector
      && document.querySelector('#emptyState .h3-empty-in');
    if (!host || !document.createElement) return false;
    if (host.querySelector && host.querySelector('[data-guide-empty-hint]')) return true;
    var row = document.createElement('div');
    row.setAttribute('data-guide-empty-hint', '1');
    row.setAttribute('style',
      'margin-top:14px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;'
      + 'justify-content:center;font-size:12px;line-height:1.7;'
      + 'color:var(--h3-text-2,#a8adb8)');
    var text = document.createElement('span');
    text.textContent = '也可以：双击空白处新建 · 把图片拖进画布 · 从模板开始';
    var tpl = document.createElement('button');
    tpl.type = 'button';
    tpl.className = 'h3-ghost';
    tpl.textContent = '新建提示词（可插入模板）';
    tpl.setAttribute('title', '新建提示词节点后，在面板里插入六段式骨架模板');
    tpl.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var add = document.querySelector
        && document.querySelector('#emptyState [data-act="add-prompt"]');
      if (add && add.click) add.click();
    });
    var x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.setAttribute('aria-label', '不再显示这行提示');
    x.setAttribute('title', '不再显示');
    x.setAttribute('style',
      'border:0;background:transparent;color:inherit;cursor:pointer;'
      + 'font-size:14px;line-height:1;padding:2px 4px');
    x.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      dismissEmptyHint();
    });
    row.appendChild(text);
    row.appendChild(tpl);
    row.appendChild(x);
    host.appendChild(row);
    return true;
  }

  function boot() {
    if (window.__canvasGuide) return;
    build();
    injectEmptyHint();
    var btn = $('btnGuide');
    if (btn && btn.setAttribute) btn.setAttribute('title', '新手引导（' + steps.length + ' 步）');
    if (btn && btn.addEventListener) {
      if (!seen() && btn.classList) btn.classList.add('h3-gd-hint');
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (isOpen()) close(); else open();
      });
    }
    /* 帮助弹窗里的「重看新手引导」：先收帮助，免得两层 modal 叠在一起 */
    var helpBtn = document.querySelector && document.querySelector('#helpModal [data-act="guide"]');
    if (helpBtn && helpBtn.addEventListener) {
      helpBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var help = $('helpModal');
        if (help) help.hidden = true;
        open();
      });
    }
    if (window.addEventListener) {
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('resize', function () { if (state.on) paint(); });
    }
    window.__canvasGuide = {
      version: VERSION,
      steps: steps,
      open: open,
      close: close,
      next: next,
      prev: prev,
      go: go,
      isOpen: isOpen,
      audit: audit,
      injectEmptyHint: injectEmptyHint,
      dismissEmptyHint: dismissEmptyHint,
      EMPTY_HINT_KEY: EMPTY_HINT_KEY,
      targetOf: targetOf,
      ringRect: ringRect,
      cardRect: cardRect,
      SEEN_KEY: SEEN_KEY
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
