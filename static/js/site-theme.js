/* hardcode-audit: ui-form —— 站点主题是渲染细节；审计跳过，新增模型/模板清单不在此列 */
/* 全站主题 · 8 个自建页与画布页共用一份偏好
 *
 * 画布页由 canvas-theme.js 接管（它还管连线），这里只负责「主题」这一项：
 *   - 共用 localStorage key `libtvs.canvasTheme.v1`，写回时保留 wire 对象；
 *   - 共用皮肤表 canvas-themes.css 与 html[data-h3-theme] 属性（9 页同一套色板）；
 *   - 顶栏给一个小面板，任意页面切换，其它页面一起生效；
 *   - 另一标签页改了主题，storage 事件即时同步。
 * ?ct=<key> 是预览态（与画布一致）：只套用、不落盘。
 * 脚本放在 <head> 且不加 defer：先上属性再画第一帧，避免闪一下默认深色。
 */
(function () {
  'use strict';

  var KEY = 'libtvs.canvasTheme.v1';
  var CSS_HREF = '/static/css/canvas-themes.css?v=' + (window.__ASSET_V__ || '');
  /* 清单只有一份，在 theme-registry.js（本文件之前同步加载）。这里不再抄一遍：
     加皮肤只改注册表 + canvas-themes.css，两个脚本自动跟上。
     末尾那一条只是「注册表没加载」时的降级占位，不随主题数量增长。 */
  var THEMES = (window.__themeRegistry && window.__themeRegistry.THEMES) || [
    { key: 'default', label: '原味', hint: '深色极简', bg: '#0a0a0b', accent: '#5b8cff' }
  ];
  var ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" '
    + 'stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M12 3a9 9 0 1 0 0 18h1.4a2.2 2.2 0 0 0 1.6-3.8c-.5-.5-.1-1.5.6-1.5H18a3 3 0 0 0 3-3A8.8 8.8 0 0 0 12 3Z"/>'
    + '<circle cx="7.6" cy="11.6" r="1.1"/><circle cx="10.6" cy="7.9" r="1.1"/>'
    + '<circle cx="15.2" cy="8.6" r="1.1"/><circle cx="17" cy="12.6" r="1.1"/></svg>';

  function query(search) {
    var out = {};
    String(search || '').replace(/^\?/, '').split('&').forEach(function (part) {
      if (!part) return;
      var eq = part.indexOf('=');
      var k = eq < 0 ? part : part.slice(0, eq);
      var v = eq < 0 ? '' : part.slice(eq + 1);
      try { out[decodeURIComponent(k)] = decodeURIComponent(v); } catch (e) { out[k] = v; }
    });
    return out;
  }

  var search = typeof location !== 'undefined' ? location.search : '';
  var FORCED = query(search).ct || '';
  var active = 'default';
  var btn = null;
  var panel = null;

  function valid(key) {
    for (var i = 0; i < THEMES.length; i += 1) if (THEMES[i].key === key) return true;
    return false;
  }

  function themeOf(key) {
    for (var i = 0; i < THEMES.length; i += 1) if (THEMES[i].key === key) return THEMES[i];
    return THEMES[0];
  }

  function readRaw() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
  }

  function current() {
    if (FORCED && valid(FORCED)) return FORCED;
    var raw = readRaw();
    return raw && valid(raw.theme) ? raw.theme : 'default';
  }

  function apply(key) {
    active = key;
    document.documentElement.setAttribute('data-h3-theme', key);
    var t = themeOf(key);
    if (!btn) return;
    btn.title = '主题：' + t.label + '（全站统一）';
    var dot = btn.querySelector('.st-dot');
    if (dot) dot.style.background = t.accent;
  }

  /* 背景图：存在同一个 key 的 wall 字段里，主题脚本只负责开页时挂上去。
     上传与清除在设置 → 外观里（设置是唯一入口，AGENTS R20）。 */
  function applyWallFromPrefs() {
    if (!window.__themeRegistry || typeof window.__themeRegistry.applyWall !== 'function') return;
    var raw = readRaw();
    window.__themeRegistry.applyWall(raw && typeof raw.wall === 'string' ? raw.wall : '');
  }

  function injectCss() {
    if (document.querySelector('link[data-ct-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-ct-css', '1');
    document.head.appendChild(link);
  }

  /* 只改 theme 字段：连线形状/颜色/线宽是画布面板的偏好，不能被主页覆盖掉。 */
  function setTheme(key) {
    if (!valid(key)) return;
    if (!FORCED) {
      var raw = readRaw();
      if (!raw || typeof raw !== 'object') raw = {};
      raw.theme = key;
      try { localStorage.setItem(KEY, JSON.stringify(raw)); } catch (e) { /* 隐私模式：只当前页生效 */ }
    }
    apply(key);
    render();
  }

  function render() {
    if (!panel) return;
    /* 用当前实际生效的主题，不用 current()：?ct= 预览态下点别的皮肤也要立刻
       把勾选挪过去，否则面板会一直高亮 URL 里那套。
       插件主题（内部版）生效时主干皮肤不标勾，勾落在对应的内部主题上。 */
    var cur = active;
    var list = panel.querySelector('#stList');
    if (!list) return;
    var REG = window.__themeRegistry || {};
    var themes = typeof REG.panelThemes === 'function' ? REG.panelThemes() : THEMES;
    var pcur = typeof REG.pluginTheme === 'function' ? REG.pluginTheme() : '';
    list.innerHTML = themes.map(function (t) {
      var on = t.internal ? (pcur === t.key) : (!pcur && t.key === cur);
      return '<button type="button" class="st-item' + (on ? ' on' : '') + '" data-theme="' + t.key + '">'
        + '<span class="st-sw" style="background:' + t.bg + ';border-color:' + t.accent + '"></span>'
        + '<span>' + t.label + '<small>' + (t.internal ? '内部版 · ' + t.hint : t.hint) + '</small></span>'
        + (on ? '<i>✓</i>' : '') + '</button>';
    }).join('');
  }

  function place() {
    if (!btn || !panel) return;
    var r = btn.getBoundingClientRect();
    panel.style.top = Math.round(r.bottom + 8) + 'px';
    /* 移动端按钮在顶栏左侧、面板 238px 宽：只按按钮右对齐会左溢出屏。
       place() 在取消 hidden 前调用，offsetWidth 为 0，宽度按 CSS 238 兜底。 */
    var width = panel.offsetWidth || 238;
    var right = Math.max(8, Math.round(window.innerWidth - r.right));
    right = Math.min(right, Math.max(8, window.innerWidth - width - 8));
    panel.style.right = right + 'px';
  }

  function hide() {
    if (panel) panel.hidden = true;
    if (btn) btn.classList.remove('on');
  }

  function show() {
    if (!panel) return;
    render();
    place();
    panel.hidden = false;
    if (btn) btn.classList.add('on');
  }

  function toggle() { if (panel && !panel.hidden) hide(); else show(); }

  function mount() {
    var bar = document.querySelector('.topbar');
    if (!bar) return;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'stBtn';
    btn.className = 'icon-btn st-btn';
    btn.setAttribute('aria-label', '主题');
    btn.innerHTML = ICON + '<i class="st-dot"></i>';
    btn.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
    bar.appendChild(btn);

    panel = document.createElement('div');
    panel.id = 'stPanel';
    panel.className = 'st-panel';
    panel.hidden = true;
    panel.innerHTML = '<div class="st-head"><b>全站主题</b><em>9 个页面同步</em></div>'
      + '<div class="st-list" id="stList"></div>'
      + '<div class="st-foot">在任意页面切换，画布与其它页面一起生效；连线样式仍只在画布面板里调。</div>';
    document.body.appendChild(panel);
    panel.addEventListener('click', function (e) {
      var el = e.target && e.target.closest ? e.target.closest('[data-theme]') : null;
      if (!el) return;
      var key = el.getAttribute('data-theme');
      var REG = window.__themeRegistry || {};
      /* 内部主题：交给 UI 主题插件套主题（先落兼容的主干皮肤） */
      if (typeof REG.pickInternal === 'function' && REG.pickInternal(key, setTheme)) { hide(); return; }
      setTheme(key);
      /* 主干皮肤：若当前被插件主题盖着，让插件回 original，主干皮肤才真正生效 */
      if (typeof REG.yieldToPlugin === 'function') REG.yieldToPlugin();
      hide();
    });
    document.addEventListener('click', function (e) {
      if (!panel || panel.hidden) return;
      if (panel.contains(e.target) || (btn && btn.contains(e.target))) return;
      hide();
    }, true);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') hide(); });
    window.addEventListener('resize', function () { if (panel && !panel.hidden) place(); });
    apply(current());
    render();
  }

  function boot() {
    injectCss();
    apply(current());
    applyWallFromPrefs();
    window.addEventListener('storage', function (e) {
      if (FORCED || (e.key && e.key !== KEY)) return;
      apply(current());
      applyWallFromPrefs();   // 别的页面换了壁纸，这一页跟着换
      render();
    });
    /* 配置台的 ?embed=1 是插件管理页里的 iframe：跟着换色，但不重复挂按钮。 */
    if (/[?&]embed=1(?:&|$)/.test(search)) return;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
  }

  window.__siteTheme = { KEY: KEY, CSS_HREF: CSS_HREF, THEMES: THEMES,
                         current: current, setTheme: setTheme, apply: apply };
  boot();
})();
