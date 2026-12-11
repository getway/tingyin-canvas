/* hardcode-audit: ui-form —— 胶囊是界面形态；仓库/赞赏地址来自 /api/status，不写死 */
/* canvas-topbar-hub.js —— 顶栏「帮助联系」+ 侧栏左下角「系统状态 / 一键清理」（补丁层，不改 R3 基线）
 *
 * 2026-12-11 两轮用户口径：
 *   ① 「github 和打赏放到显眼位置，显示当前系统配置和使用情况，一键清理 GPU」；
 *   ② 「打赏和 github 合并为 帮助联系 类似的，显存和内存显示放到左侧菜单栏左下角」。
 * 落点：
 *   · 顶栏右列只留一颗「帮助联系」胶囊：弹层里同时给使用说明 / 赞赏码 / 微信 / GitHub / 在线体验；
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

  var VERSION = '2026.12.11.2';
  var REFRESH_MS = 5000;

  var helpSlot = null, helpBtn = null, sysBar = null, sysBtn = null, freeBtn = null;
  var status = null, stats = null, openPop = null, openTrigger = null;
  var timer = null, toastEl = null, toastTimer = null, tries = 0;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function safeUrl(u) { return typeof u === 'string' && /^https?:\/\//i.test(u) ? u : ''; }
  function gb(mb) { return (Number(mb || 0) / 1024).toFixed(1); }
  function pct(used, total) { return total > 0 ? Math.max(0, Math.min(100, (used / total) * 100)) : 0; }

  function api(url, opts) {
    return fetch(url, opts).then(function (r) { return r.json(); }).catch(function () { return null; });
  }

  function toast(msg, bad) {
    try {
      if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.className = 'h3-hub-toast';
        document.body.appendChild(toastEl);
      }
      toastEl.textContent = msg;
      toastEl.classList.toggle('is-err', !!bad);
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { if (toastEl) toastEl.remove(); toastEl = null; }, 4200);
    } catch (e) { /* 提示失败不影响主流程 */ }
  }

  function closePop() {
    if (openPop && openPop.parentNode) openPop.parentNode.removeChild(openPop);
    openPop = null;
    openTrigger = null;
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
    pop.innerHTML = html;
    document.body.appendChild(pop);
    openPop = pop;
    openTrigger = trigger;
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

  function sysHtml() {
    if (!stats || !stats.ok) {
      return '<h4>系统状态</h4><p class="h3-hub-note">' + esc(stats && stats.reason ? stats.reason : '读不到 ComfyUI 系统状态，请确认执行端已连接。') + '</p>';
    }
    var v = stats.vram || {}, r = stats.ram || {}, ver = stats.versions || {};
    var rows = [
      ['显存', gb(v.used_mb) + ' / ' + gb(v.total_mb) + ' GB' + meter(v.used_mb, v.total_mb)],
      ['内存', gb(r.used_mb) + ' / ' + gb(r.total_mb) + ' GB' + meter(r.used_mb, r.total_mb)],
      ['GPU', stats.device || '—'],
      ['ComfyUI', ver.comfyui || '—'],
      ['Python', ver.python || '—'],
      ['PyTorch', ver.pytorch || '—'],
      ['系统', stats.os || '—']
    ];
    var body = rows.map(function (row) {
      return '<div class="h3-hub-row"><span>' + esc(row[0]) + '</span><b>' + row[1] + '</b></div>';
    }).join('');
    return '<h4>系统状态 · 实时</h4>' + body
      + '<p class="h3-hub-note">每 5 秒刷新；显存/内存读数由 ComfyUI 上报。</p>';
  }

  /* 合并后的「帮助 · 联系」：一份浮层同时给使用说明、赞赏码、微信、GitHub 与在线体验 */
  function rewardHtml() {
    var s = status || {};
    var qr = /^[\w.-]+$/.test(s.reward_qr || '')
      ? '<img class="h3-hub-qr" alt="赞赏码" src="/static/images/' + encodeURIComponent(s.reward_qr) + '?v=' + encodeURIComponent(window.__ASSET_V__ || '') + '">' : '';
    var wx = s.reward_wechat
      ? '<div class="h3-hub-row"><span>微信</span><b class="h3-hub-code">' + esc(s.reward_wechat) + '</b>'
        + '<button type="button" class="h3-hub-copy" data-code="' + esc(s.reward_wechat) + '">复制</button></div>' : '';
    var repo = safeUrl(s.repo_url)
      ? '<a class="h3-hub-link" href="' + esc(s.repo_url) + '" target="_blank" rel="noopener noreferrer">GitHub 仓库 ↗</a>' : '';
    var demo = safeUrl(s.demo_url)
      ? '<a class="h3-hub-link" href="' + esc(s.demo_url) + '" target="_blank" rel="noopener noreferrer">在线体验 ↗</a>' : '';
    var links = '<button type="button" class="h3-hub-link" data-help>使用说明</button>' + repo + demo;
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
    helpBtn.title = '使用说明 / 赞赏 / GitHub / 在线体验';
    helpSlot.appendChild(helpBtn);
    helpBtn.addEventListener('click', function (e) { e.stopPropagation(); togglePop(helpBtn, rewardHtml(), 'top'); });
    right.insertBefore(helpSlot, right.firstChild);
    return true;
  }

  function buildSide() {
    if (sysBar) return true;
    var side = $('side');
    if (!side) return false;
    sysBar = document.createElement('div');
    sysBar.className = 'h3-side-sys';
    sysBar.id = 'sideSysBar';

    sysBtn = document.createElement('button');
    sysBtn.type = 'button';
    sysBtn.className = 'h3-side-sys-read';
    sysBtn.id = 'hubSysBtn';
    sysBtn.title = '查看系统配置与实时占用';
    sysBtn.addEventListener('click', function (e) { e.stopPropagation(); togglePop(sysBtn, sysHtml(), 'side'); });

    freeBtn = document.createElement('button');
    freeBtn.type = 'button';
    freeBtn.className = 'h3-side-sys-free';
    freeBtn.id = 'hubFreeBtn';
    freeBtn.title = '卸载模型释放显存（不重启 ComfyUI）';
    freeBtn.innerHTML = ICON.broom + '<span>清理显存</span>';
    freeBtn.addEventListener('click', function (e) { e.stopPropagation(); void freeMemory(); });

    sysBar.appendChild(sysBtn);
    sysBar.appendChild(freeBtn);
    side.appendChild(sysBar);
    return true;
  }

  function build() {
    var top = buildTop();
    var side = buildSide();
    return top && side;
  }

  function drawSys() {
    if (!sysBtn) return;
    /* 侧栏补丁可能重建节点列表，读数条被摘掉就补回去（幂等、每 5s 一次） */
    if (sysBar && !sysBar.parentNode) {
      var side = $('side');
      if (side) side.appendChild(sysBar);
    }
    var s = stats;
    sysBtn.classList.toggle('is-offline', !(s && s.ok));
    var v = s && s.vram ? s.vram : null;
    var r = s && s.ram ? s.ram : null;
    sysBtn.innerHTML = ICON.gauge
      + '<span class="h3-side-sys-main">显存 ' + (v ? gb(v.used_mb) + '/' + gb(v.total_mb) + 'G' : '--') + '</span>'
      + '<span class="h3-side-sys-ram"> · 内存 ' + (r ? gb(r.used_mb) + 'G' : '--') + '</span>';
    sysBtn.title = '显存 ' + (v ? gb(v.used_mb) + '/' + gb(v.total_mb) + ' GB' : '--')
      + ' · 内存 ' + (r ? gb(r.used_mb) + '/' + gb(r.total_mb) + ' GB' : '--') + '（点开看配置）';
  }

  function loadStatus() {
    return api('/api/status').then(function (s) { status = s; });
  }

  function refresh() {
    return api('/api/system/stats').then(function (s) { stats = s; drawSys(); });
  }

  function freeMemory() {
    if (!freeBtn) return;
    var label = freeBtn.innerHTML;
    freeBtn.disabled = true;
    freeBtn.innerHTML = ICON.broom + '<span>清理中…</span>';
    api('/api/comfy/free', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'unload', wait_idle: true })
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
      if (timer) clearInterval(timer);
      timer = setInterval(function () {
        if (document.visibilityState !== 'hidden') void refresh();
      }, REFRESH_MS);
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
  }

  boot();
})();
