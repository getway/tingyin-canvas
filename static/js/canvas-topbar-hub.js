/* hardcode-audit: ui-form —— 胶囊是界面形态；仓库/赞赏地址来自 /api/status，不写死 */
/* canvas-topbar-hub.js —— 顶栏「帮助联系」+ 侧栏左下角「系统状态 / 一键清理」（补丁层，不改 R3 基线）
 *
 * 2026-12-13 第三轮用户口径（照着截图说的）：
 *   「这个监控只保留一个，其他都一样的」—— 侧栏顶部三颗（显存/内存/渠道）点开的是
 *   同一份「系统 · 实时」浮层，内容逐字相同，于是合并成一颗；浮层本身不动。
 *
 * 2026-12-11 两轮用户口径：
 *   ① 「github 和打赏放到显眼位置，显示当前系统配置和使用情况，一键清理 GPU」；
 *   ② 「打赏和 github 合并为 帮助联系 类似的，显存和内存显示放到左侧菜单栏左下角」。
 * 落点：
 *   · 顶栏右列只留一颗「帮助联系」胶囊：弹层里同时给使用说明 / 赞赏码 / 微信 / GitHub；
 *   · 侧栏底部（#side）挂一条系统读数：显存 / 内存常驻，点开看 GPU 与三版本；旁边是「清理显存」；
 *   · 「快捷键」不再占顶栏，收进「更多」菜单（入口在 h3.html，开的是同一份 #keysModal）。
 *
 * 数据源唯一：仓库/赞赏/版本来自 /api/status（app/__init__.py 那份清单），系统读数来自
 * /api/system/stats（读 ComfyUI /system_stats），清理走现有 /api/comfy/free。页面不存第二份地址，
 * 任何链接都校验 http(s) 前缀，接口挂了就不画。颜色只读 --h3-* 主题令牌。
 *
 * 浮层挂 document.body 用 fixed 定位：侧栏 .h3-side 是 overflow:hidden，挂在里面会被裁掉。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.13.3';
  var REFRESH_MS = 5000;          // 浮层开着 / 生成中：趋势与显存要及时
  var IDLE_MS = 15000;            // 空闲只更新顶栏小条，15s 一次（原 5s=12 请求/分）
  var CHANNEL_MS = 120000;        // 渠道清单不常变（exec-source 那边也在刷），两分钟一次
  var lastStatsAt = 0;
  function generating() {
    try {
      var nodes = (window.__h3 && window.__h3.state && window.__h3.state.nodes) || [];
      return nodes.some(function (n) { return n && n.runStatus === 'running'; });
    } catch (e) { return false; }
  }

  var helpSlot = null, helpBtn = null, sysBar = null, sysBtn = null, freeBtn = null;
  var status = null, stats = null, openPop = null, openTrigger = null;
  /* 渠道清单（多来源）：ComfyUI 那几台 + 外部 API + 本机浏览器，一并列在浮层里 */
  var channels = null;
  var timer = null, chanTimer = null, tries = 0;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return window.TingyinDOM.esc(s); }
  function safeUrl(u) { return typeof u === 'string' && /^https?:\/\//i.test(u) ? u : ''; }
  function gb(mb) { return (Number(mb || 0) / 1024).toFixed(1); }
  function pct(used, total) { return total > 0 ? Math.max(0, Math.min(100, (used / total) * 100)) : 0; }

  function api(url, opts) { return window.TingyinAPI.softRaw(url, opts); }

  /* 轻提示只有一份实现（lib/dom.js 队列叠加 + aria-live），一行转发 */
  function toast(msg, bad) { return window.TingyinDOM.toast(msg, bad); }

  function closePop(refocus) {
    var trigger = openTrigger;
    if (openPop && openPop.parentNode) openPop.parentNode.removeChild(openPop);
    openPop = null;
    openTrigger = null;
    if (trigger && trigger.setAttribute) trigger.setAttribute('aria-expanded', 'false');
    /* Esc 关闭时焦点还给触发按钮，键盘用户不丢位置 */
    if (refocus && trigger && trigger.focus) {
      try { trigger.focus(); } catch (e) { /* 已不在 */ }
    }
  }

  /* 浮层 body-fixed，按触发元素矩形定位并夹在视口内；align='side' 向上，其余向下 */
  function placePop(pop, trigger, align) {
    var r = trigger.getBoundingClientRect();
    var vw = document.documentElement.clientWidth || window.innerWidth;
    var vh = document.documentElement.clientHeight || window.innerHeight;
    var w = pop.offsetWidth, h = pop.offsetHeight;
    var left, top;
    if (align === 'side') {
      left = r.left - 4;
      top = r.top - h - 9;
      if (top < 8) top = r.bottom + 9;
    } else {
      left = r.right - w;
      top = r.bottom + 9;
      if (top + h > vh - 8) top = r.top - h - 9;
    }
    left = Math.max(8, Math.min(left, vw - w - 8));
    top = Math.max(8, Math.min(top, vh - h - 8));
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }

  function togglePop(trigger, html, align) {
    if (openPop && openTrigger === trigger) { closePop(); return; }
    closePop();
    var pop = document.createElement('div');
    pop.className = 'h3-hub-pop';
    pop.setAttribute('role', 'dialog');
    pop.innerHTML = html;
    document.body.appendChild(pop);
    openPop = pop;
    openTrigger = trigger;
    if (trigger && trigger.setAttribute) trigger.setAttribute('aria-expanded', 'true');
    placePop(pop, trigger, align);
    bindPop(pop);
  }

  function bindPop(pop) {
    var cp = pop.querySelector('.h3-hub-copy');
    if (cp && cp.dataset.code) {
      cp.addEventListener('click', function () {
        var code = cp.dataset.code;
        var done = function () { cp.textContent = '已复制'; setTimeout(function () { cp.textContent = '复制'; }, 1500); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(code).then(done).catch(function () {});
        } else {
          var ta = document.createElement('textarea');
          ta.value = code; document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); done(); } catch (e) {}
          ta.remove();
        }
      });
    }
    Array.prototype.forEach.call(pop.querySelectorAll('[data-close]'), function (b) {
      b.addEventListener('click', closePop);
    });
    var help = pop.querySelector('[data-help]');
    if (help) {
      help.addEventListener('click', function () {
        closePop();
        var m = $('helpModal');
        if (m) m.hidden = false;
      });
    }
  }

  function meter(used, total) {
    var p = pct(used, total);
    return '<div class="h3-hub-meter' + (p >= 90 ? ' hot' : '') + '"><i style="width:' + p.toFixed(0) + '%"></i></div>';
  }

  /* ---------------------------- 趋势（本地采样） ----------------------------
     2026-12-13 用户「鼠标放上去可以看趋势详情」：后端没有历史库，也不该为一行读数
     建一个 —— 页面自己每 5 秒记一次，横着画一条折线就够看出「这一单吃不吃显存」。
     采样只在页面开着时累积（换页重新开始），所以标注写「本页最近 N 分钟」。 */
  var HIST_MAX = 120;                       // 120 × 5s = 10 分钟
  var hist = { vram: [], ram: [] };
  function pushHist(key, value) {
    var n = Number(value);
    if (!Number.isFinite(n)) return;
    var arr = hist[key];
    arr.push(Math.round(n));
    if (arr.length > HIST_MAX) arr.splice(0, arr.length - HIST_MAX);
  }
  /* 折线：宽度铺满、纵向按「本段最大/最小」自适应（显存从 1.4→15.9 这种变化才看得出来） */
  function spark(arr, w, h) {
    if (!arr || arr.length < 2) return '';
    var max = Math.max.apply(null, arr), min = Math.min.apply(null, arr);
    if (max - min < 1) { max = min + 1; }     // 一条水平线也别把 0 除进去
    var step = w / (arr.length - 1);
    var pts = arr.map(function (v, i) {
      var y = h - ((v - min) / (max - min)) * (h - 2) - 1;
      return (i * step).toFixed(1) + ',' + y.toFixed(1);
    }).join(' ');
    var last = pts.split(' ').pop().split(',');
    return '<svg class="h3-sys-spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">'
      + '<polyline points="' + pts + '" fill="none" stroke="currentColor" stroke-width="1.4"'
      + ' stroke-linejoin="round" stroke-linecap="round"/>'
      + '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="1.8" fill="currentColor"/></svg>';
  }
  function trimNote(key) {
    var arr = hist[key] || [];
    if (arr.length < 2) return '本页刚开始采样';
    var mins = Math.max(1, Math.round(arr.length * REFRESH_MS / 60000));
    return '本页最近 ' + mins + ' 分钟 · ' + arr.length + ' 次采样';
  }

  /* 一个数据源一张小卡：现在多少、占比、趋势。读不到就整块灰掉但不删 ——
     「ComfyUI 没开」也要看得见这一格，否则用户以为这个功能坏了。 */
  function statCard(title, used, total, key, offlineText) {
    var has = Number(total) > 0;
    if (!has) {
      return '<div class="h3-sys-block is-off"><div class="h3-sys-block-h">' + esc(title)
        + '<b>--</b></div><p class="h3-hub-note">' + esc(offlineText || '读不到这一项') + '</p></div>';
    }
    var p = pct(used, total);
    /* 采样不足两次就不占那块高度：否则刚打开时是一块 34px 的空白，
       用户截图里「显存和内存之间怎么空了一大截」就是这么来的。 */
    var sparkHtml = (hist[key] || []).length >= 2
      ? '<div class="h3-sys-spark-wrap">' + spark(hist[key], 300, 34) + '</div>' : '';
    return '<div class="h3-sys-block">'
      + '<div class="h3-sys-block-h">' + esc(title)
      + '<b>' + gb(used) + ' / ' + gb(total) + 'G</b></div>'
      + meter(used, total)
      + sparkHtml
      + '<p class="h3-hub-note">' + esc(trimNote(key)) + ' · 已用 ' + p.toFixed(0) + '%</p>'
      + '</div>';
  }

  /* 渠道（多来源）：这是「ComfyUI 没开也能看到点东西」的那一段 —— 读
     /api/exec-channels（设置 → 渠道那份清单），把每条渠道现在通不通如实写出来。
     ComfyUI 之外的渠道（外部 API / 本机浏览器）没有显存概念，只报「在不在」。 */
  function chanHtml() {
    var rows = channels || [];
    if (!rows.length) {
      return '<p class="h3-hub-note">没读到渠道清单（设置 → 渠道里可以看）</p>';
    }
    return rows.map(function (c) {
      var proto = String(c.protocol || c.source || '');
      var live = (c.live_nodes || []).length;
      var off = (c.off_nodes || []).length;
      var kind = proto === 'comfyui' ? 'ComfyUI' : (proto === 'browser' ? '本机浏览器' : '外部 API');
      var state = proto === 'comfyui'
        ? (live ? '在线 ' + live + (off ? ' / 离线 ' + off : '') : (off ? '离线 ' + off : '未配置'))
        : (proto === 'browser' ? '按账号可用' : '按密钥可用');
      var cls = proto === 'comfyui' ? (live ? 'on' : 'off') : 'idle';
      var count = proto === 'comfyui'
        ? String(c.node_count || live || 0) + ' 台'
        : (proto === 'browser' ? '' : String((c.nodes || []).length || '') + ' 个模型');
      return '<div class="h3-sys-chan ' + cls + '">'
        + '<i class="h3-sys-dot"></i>'
        + '<span class="h3-sys-chan-name" title="' + esc(c.name || '') + '">' + esc(c.name || '未命名渠道') + '</span>'
        + '<em>' + esc(kind) + (count ? ' · ' + esc(count) : '') + '</em>'
        + '<b>' + esc(state) + '</b></div>';
    }).join('');
  }

  function sysHtml() {
    var s = stats;
    var ok = !!(s && s.ok);
    var v = (ok && s.vram) || {};
    var r = (ok && s.ram) || {};
    var ver = (ok && s.versions) || {};
    var head = '<h4>系统 · 实时</h4>';
    /* 读数是谁的：默认机连不上时后端会退到池内在线的那台，把名字写出来，
       否则用户以为在看本机显存，清理却点了另一台（2026-12-12 现场）。 */
    var who = ok ? String(s.node_label || s.node || '执行端') : '执行端';
    var body = statCard('显存 · ' + who, v.used_mb, v.total_mb, 'vram',
      (s && s.reason) || 'ComfyUI 没连上：显存/内存读不到，看下面渠道那一栏')
      + statCard('内存 · ' + who, r.used_mb, r.total_mb, 'ram', '同上');
    var src = '<div class="h3-sys-sec">渠道<span>' + ((channels || []).length) + '</span></div>' + chanHtml();
    var bottom = (ok
      ? '<div class="h3-sys-spec">'
        + [['GPU', s.device], ['ComfyUI', ver.comfyui], ['Python', ver.python],
           ['PyTorch', ver.pytorch], ['系统', s.os]].filter(function (row) { return row[1]; })
          .map(function (row) {
            return '<div class="h3-hub-row"><span>' + esc(row[0]) + '</span><b>' + esc(String(row[1])) + '</b></div>';
          }).join('')
        + '</div>'
      : '')
      + '<div class="h3-sys-foot">'
      + '<button type="button" class="h3-sys-free" id="hubFreeBtn" title="卸载模型释放显存（不重启 ComfyUI）">'
      + ICON.broom + '<span>清理显存</span></button>'
      + '<span class="h3-sys-tip">每 5 秒刷新</span></div>';
    return head + body + src + bottom;
  }

  /* 合并后的「帮助 · 联系」：一份浮层同时给使用说明、赞赏码、微信与 GitHub。
     「在线体验」已撤（体验站下线）：status 不再发 demo_url，这里也不留入口。
     备注提示跟设置页同一件事（打赏后加微信，备注「已打赏」可优先答疑），
     文案差一个字都会让用户以为有两个渠道。 */
  function rewardHtml() {
    var s = status || {};
    var qr = /^[\w.-]+$/.test(s.reward_qr || '')
      ? '<img class="h3-hub-qr" alt="赞赏码" src="/static/images/' + encodeURIComponent(s.reward_qr) + '?v=' + encodeURIComponent(window.__ASSET_V__ || '') + '">' : '';
    var wx = s.reward_wechat
      ? '<div class="h3-hub-row"><span>微信</span><b class="h3-hub-code">' + esc(s.reward_wechat) + '</b>'
        + '<button type="button" class="h3-hub-copy" data-code="' + esc(s.reward_wechat) + '">复制</button></div>'
        + '<p class="h3-hub-note">打赏后加微信请备注「已打赏」，可优先答疑。</p>' : '';
    var repo = safeUrl(s.repo_url)
      ? '<a class="h3-hub-link" href="' + esc(s.repo_url) + '" target="_blank" rel="noopener noreferrer">GitHub 仓库 ↗</a>' : '';
    var links = '<button type="button" class="h3-hub-link" data-help>使用说明</button>' + repo;
    var note = s.reward_note ? '<p class="h3-hub-note">' + esc(s.reward_note) + '</p>' : '';
    return '<h4>帮助 · 联系</h4>' + note + '<div class="h3-hub-links">' + links + '</div>' + qr + wx;
  }

  var ICON = {
    gauge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 15a8 8 0 0116 0"/><path d="M12 15l4-4"/></svg>',
    broom: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 4l6 6"/><path d="M12.5 7.5l4 4-7 7H5v-4.5z"/><path d="M4 20h9"/></svg>',
    help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M21 11.5a8.4 8.4 0 01-8.5 8.4 9 9 0 01-3.1-.6L4 21l1.7-5.1A8.4 8.4 0 1121 11.5z"/><path d="M9.8 11.2a2.3 2.3 0 114 1.6c-.9.8-1.8 1.2-1.8 2.4"/><path d="M12 17.4v.1"/></svg>'
  };

  function buildTop() {
    if (helpSlot) return true;
    var right = document.querySelector('.h3-top-right');
    if (!right) return false;
    helpSlot = document.createElement('div');
    helpSlot.className = 'h3-hub-slot';
    helpBtn = document.createElement('button');
    helpBtn.type = 'button';
    helpBtn.className = 'h3-hub-pill h3-hub-help';
    helpBtn.id = 'hubHelpBtn';
    helpBtn.innerHTML = ICON.help + '<span class="h3-hub-help-text">帮助联系</span>';
    helpBtn.title = '使用说明 / 赞赏 / GitHub';
    helpBtn.setAttribute('aria-label', '帮助联系');
    helpBtn.setAttribute('aria-haspopup', 'dialog');
    helpBtn.setAttribute('aria-expanded', 'false');
    helpSlot.appendChild(helpBtn);
    helpBtn.addEventListener('click', function (e) { e.stopPropagation(); togglePop(helpBtn, rewardHtml(), 'top'); });
    right.insertBefore(helpSlot, right.firstChild);
    return true;
  }

  /* 侧栏顶部只留一颗「系统状态」小钮（2026-12-13 第三轮用户口径：
     「这个监控只保留一个，其他都一样的」）。
     前一版按显存 / 内存 / 渠道拆成三颗，点开却是同一个浮层、内容逐字一样 —— 三份入口
     对应一份内容，只是把侧栏顶挤满。现在合成一颗：底部细条读显存占用，右上小圆点读
     「有没有执行端在线」，hover 或点都打开那个浮层（趋势 / 规格 / 渠道 / 清理显存）。
     挂在 `.h3-side-top`（品牌行右侧）而不是 `#side` 末尾，折叠成图标条时也跟着收。 */
  function buildSide() {
    if (sysBar) return true;
    var top = document.querySelector('.h3-side-top');
    if (!top) return false;
    sysBar = document.createElement('div');
    sysBar.className = 'h3-sys-dots';
    sysBar.id = 'sideSysDots';
    sysBtn = document.createElement('button');
    sysBtn.type = 'button';
    sysBtn.className = 'h3-sys-dot-btn h3-sys-dot-vram';
    sysBtn.id = 'hubSysBtn';
    sysBtn.title = '系统状态：显存 / 内存 / 渠道（悬停看趋势）';
    sysBtn.setAttribute('aria-label', '系统状态');
    sysBtn.setAttribute('aria-haspopup', 'dialog');
    sysBtn.setAttribute('aria-expanded', 'false');
    sysBtn.innerHTML = ICON.gauge + '<i class="h3-sys-bar"><i></i></i><i class="h3-sys-dot-live"></i>';
    /* hover 就出详情（用户口径）；click 只是「确保它在」，不再当开关 ——
       鼠标点按钮时 pointerenter 已经先把浮层打开了，click 再 toggle 一次就是
       「点一下它闪没了」（真机复现）。关闭走点外面或 ESC。 */
    sysBtn.addEventListener('pointerenter', function () { openSys(sysBtn); });
    sysBtn.addEventListener('click', function (e) { e.stopPropagation(); openSys(sysBtn); });
    sysBar.appendChild(sysBtn);
    top.appendChild(sysBar);
    return true;
  }

  /* hover 打开：同一个浮层，鼠标移回来不重开（只挪位置，否则指针一动就闪） */
  function openSys(trigger, toggleMode) {
    if (openPop && openPop.dataset.sys === '1') {
      if (toggleMode) { closePop(); return; }
      placePop(openPop, trigger, 'side');
      return;
    }
    togglePop(trigger, sysHtml(), 'side');
    if (openPop) {
      openPop.dataset.sys = '1';
      bindSysPop(openPop);
      void loadChannels();
    }
  }

  /* 浮层里的「清理显存」是后插进来的（每次重画都换新节点），事件在这里委托 */
  function bindSysPop(pop) {
    pop.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('#hubFreeBtn');
      if (!btn) return;
      e.stopPropagation();
      freeBtn = btn;
      void freeMemory();
    });
  }

  function build() {
    var top = buildTop();
    var side = buildSide();
    return top && side;
  }

  /* 每轮采样刷新那一颗小钮：显存细条 + 离线态 + 渠道小圆点（三件事，一颗钮） */
  function drawSys() {
    if (!sysBar) return;
    /* 侧栏补丁可能重画顶部，图标簇被摘掉就补回去（幂等、每 5s 一次） */
    if (!sysBar.parentNode) {
      var top = document.querySelector('.h3-side-top');
      if (top) top.appendChild(sysBar);
    }
    var s = stats;
    var ok = !!(s && s.ok);
    var v = (ok && s.vram) || {};
    var r = (ok && s.ram) || {};
    if (sysBtn) {
      sysBtn.classList.toggle('is-offline', !ok);
      var bar = sysBtn.querySelector('.h3-sys-bar > i');
      var p = pct(v.used_mb, v.total_mb);
      if (bar) bar.style.width = (ok ? Math.max(2, Math.min(100, p)) : 0) + '%';
      sysBtn.classList.toggle('is-hot', ok && p >= 90);
      /* 渠道在线：小圆点在纽上，不在浮层里 —— 不看弹层也知道有没有执行端 */
      var live = (channels || []).filter(function (c) {
        return String(c.protocol || '') === 'comfyui' && (c.live_nodes || []).length;
      }).length;
      sysBtn.classList.toggle('is-on', live > 0);
      sysBtn.classList.toggle('is-off', !live && (channels || []).length > 0);
      sysBtn.title = ok
        ? '显存 ' + gb(v.used_mb) + '/' + gb(v.total_mb) + 'G · 内存 '
          + gb(r.used_mb) + '/' + gb(r.total_mb) + 'G · 执行端 '
          + ((channels || []).length ? (live ? live + ' 在线' : '全离线') : '未知')
          + '（悬停看趋势）'
        : 'ComfyUI 没连上：点开看渠道状态';
    }
    /* 浮层开着就跟着刷新（趋势是「打开着的这几分钟」才有意义） */
    if (openPop && openPop.dataset.sys === '1') {
      openPop.innerHTML = sysHtml();
      bindSysPop(openPop);
      placePop(openPop, openTrigger || sysBtn, 'side');
    }
  }

  function loadStatus() {
    return api('/api/status').then(function (s) { status = s; });
  }

  function loadChannels() {
    return api('/api/exec-channels').then(function (data) {
      channels = (data && data.channels) || [];
      drawSys();
      return channels;
    });
  }

  function refresh() {
    return api('/api/system/stats').then(function (s) {
      stats = s;
      if (s && s.ok) {
        pushHist('vram', (s.vram || {}).used_mb);
        pushHist('ram', (s.ram || {}).used_mb);
      }
      drawSys();
    });
  }

  function freeMemory() {
    if (!freeBtn) return;
    var label = freeBtn.innerHTML;
    freeBtn.disabled = true;
    freeBtn.innerHTML = ICON.broom + '<span>清理中…</span>';
    api('/api/comfy/free', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      /* 跟系统状态同一台：后端按 node 点名，绝不悄悄回落到默认机。 */
      body: JSON.stringify({ mode: 'unload', wait_idle: true,
                             node: (stats && stats.node) || '' })
    }).then(function (data) {
      if (data && data.ok) {
        var before = (data.before && data.before.used_mb) || 0;
        var after = (data.after && data.after.used_mb) || 0;
        var freed = Math.max(0, before - after);
        var skipped = data.skipped ? '（' + (data.reason || '队列忙，已跳过') + '）' : '';
        toast('显存已清理：释放 ' + freed + ' MB' + skipped);
      } else {
        toast((data && data.reason) || '清理失败，请稍后重试', true);
      }
      void refresh();
    }).catch(function () {
      toast('清理请求失败', true);
      void refresh();
    }).then(function () {
      freeBtn.disabled = false;
      freeBtn.innerHTML = label;
    });
  }

  function boot() {
    if (window.__topHub) return;
    window.__topHub = { version: VERSION, sync: build, refresh: refresh, closePop: closePop };
    function start() {
      if (!build()) return false;
      void loadStatus();
      void refresh();
      void loadChannels();
      if (timer) clearInterval(timer);
      timer = setInterval(function () {
        if (document.visibilityState === 'hidden') return;
        var urgent = (openPop && openPop.dataset.sys === '1') || generating();
        if (!urgent && Date.now() - lastStatsAt < IDLE_MS) return;
        lastStatsAt = Date.now();
        void refresh();
      }, REFRESH_MS);
      if (chanTimer) clearInterval(chanTimer);
      chanTimer = setInterval(function () {
        if (document.visibilityState !== 'hidden') void loadChannels();
      }, CHANNEL_MS);
      return true;
    }
    function ready() {
      if (!start()) {
        var t = setInterval(function () {
          tries += 1;
          if (start() || tries > 30) clearInterval(t);
        }, 100);
      }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
    else ready();
    /* 浮层在 body 上，点触发按钮以外的地方关掉；capture 保证先于别的补丁 */
    document.addEventListener('pointerdown', function (e) {
      if (!openPop) return;
      if (openPop.contains(e.target)) return;
      if (openTrigger && (openTrigger === e.target || openTrigger.contains(e.target))) return;
      closePop();
    }, true);
    /* Esc 关浮层并把焦点还给触发按钮（键盘路径与点外面等价） */
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && openPop) closePop(true);
    });
  }

  boot();
})();
