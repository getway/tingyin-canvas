/* ui-theme-early.js - first-paint bootstrap
 *
 * Why a separate tiny file: ui-modern.js is 300KB+ and deferred at the end of
 * <body>, so the old template paints for 1-1.5s before the new UI is applied.
 * This file is injected synchronously before </head> (ctx.script head=True).
 * It only reads localStorage and writes attributes on <html>; no DOM building.
 * Rules mirror the migrations in ui-modern.js.
 */
(function () {
  'use strict';
  var h = document.documentElement;
  var cfg = {};
  try { cfg = JSON.parse(localStorage.getItem('tingyin-ui-modern-v1') || '{}') || {}; } catch (e) { cfg = {}; }
  if (!cfg || typeof cfg !== 'object') cfg = {};
  var MAP = { dark: 'minimal-dark', light: 'minimal-light', default: 'original',
    paper: 'original', 'aurora-ui': 'aurora' };
  var KNOWN = { 'original': 1, 'minimal-dark': 1, 'minimal-light': 1, anime: 1,
    cyber: 1, forest: 1, ocean: 1, sakura: 1, retro: 1, aurora: 1 };
  var theme = MAP[cfg.theme] || cfg.theme || 'minimal-dark';
  if (!KNOWN[theme]) theme = 'minimal-dark';
  /* 九主题全版本开放，首帧不做主题回退 */
  var orig = theme === 'original';
  var radius = +cfg.radius;
  if (!(radius >= 0 && radius <= 40)) radius = 14;
  var scale = +cfg.fontScale;
  if (!(scale >= 0.7 && scale <= 1.6)) scale = 1;
  var genFx = cfg.genFx === 'glow' ? 'marquee' : (cfg.genFx || 'marquee');
  h.setAttribute('data-ui-theme', theme);
  h.setAttribute('data-ui-node-fx', cfg.nodeFx || 'pop');
  h.setAttribute('data-ui-gen-fx', orig && genFx !== 'marquee' ? 'off' : genFx);
  var boxFx = cfg.boxFx || 'aurora';
  if (!cfg.boxFxMigratedV0325 && boxFx === 'off') boxFx = 'aurora';
  h.setAttribute('data-ui-box-fx', orig ? 'off' : boxFx);
  h.setAttribute('data-ui-bg', cfg.bg || 'grid');
  h.setAttribute('data-ui-canvas-bg', cfg.canvasBg || 'theme');
  h.style.setProperty('--ui-radius', radius + 'px');
  h.style.setProperty('--ui-font-scale', scale);
  h.style.fontSize = (16 * scale) + 'px';
  if (cfg.accent) h.style.setProperty('--ui-accent', cfg.accent);
  /* 最新首页（谷歌式极简）对全部主题生效——含原始/老主题，首帧就落类不闪旧模板 */
  var p = location.pathname;
  if (p === '/' || p === '/home' || /\/home(?:\.html)?$/.test(p)) {
    h.classList.add('ui-home-minimal', 'ui-home-google');
  }
})();
