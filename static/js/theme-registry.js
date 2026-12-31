/* hardcode-audit: ui-form —— 主题清单是渲染配置；审计跳过，模型/模板清单不在此列 */
/* 主题注册表 · 全站唯一一份清单（2026-11-30）
 *
 * 这张表以前在 site-theme.js（8 个自建页）与 canvas-theme.js（画布页）里各抄了一份，
 * 加一套皮肤要改两处，漏一处就是「画布能选、主页看不见」。
 * 现在只在这里定义，两个脚本都从这里取：
 *   - site-theme.js  用 key / label / hint / bg / accent（面板色块与圆点）；
 *   - canvas-theme.js 额外用 soft / wire / preset（连线基调），缺省项按 default 兜底。
 *
 * 新增一套主题只有两步（AGENTS §8）：
 *   1) 这里加一条；
 *   2) canvas-themes.css 里加 html[data-h3-theme="<key>"] 一段，并把它加进
 *      「站点外壳变量映射」与「首页跟随主题」两个选择器列表。
 * 两处都是声明，代码里没有任何按 key 分支的判断。
 *
 * 浏览器：<script> 同步加载，早于各页的主题脚本；node：可 require 出来做纯逻辑测试。
 */
(function (root) {
  'use strict';

  /* soft/wire/accent 三个连线色必须给半透明值：八十个节点的画布上几百条线叠起来，
     不透明的饱和色会糊成一堵光墙，把结构盖住（实测过，别改回不透明）。 */
  var THEMES = [
    { key: 'default', label: '原味', hint: '深色极简', bg: '#0a0a0b', accent: '#5b8cff',
      soft: 'rgba(255,255,255,.22)', wire: 'rgba(255,255,255,.5)',
      preset: { width: 1.4, glow: 0, flow: false, shape: 'curve' } },
    { key: 'paper', label: '简约', hint: '纸白细线', bg: '#f2f3f6', accent: '#3b6dff',
      soft: 'rgba(16,20,32,.24)', wire: 'rgba(16,20,32,.55)',
      preset: { width: 1.4, glow: 0, flow: false, shape: 'curve' } },
    { key: 'starmap', label: '星图', hint: '深空星点', bg: '#04060f', accent: '#4fd6ff',
      soft: 'rgba(255,255,255,.22)', wire: 'rgba(158,236,255,.8)',
      preset: { width: 1.2, glow: 0, flow: false, shape: 'curve' } },
    { key: 'neon', label: '霓虹', hint: '紫青发光', bg: '#07030f', accent: '#c15bff',
      soft: 'rgba(255,255,255,.22)', wire: 'rgba(255,160,230,.8)',
      preset: { width: 1.3, glow: 0, flow: false, shape: 'curve' } },
    { key: 'blueprint', label: '蓝图', hint: '工程网格', bg: '#07182b', accent: '#7fc4ff',
      soft: 'rgba(255,255,255,.22)', wire: 'rgba(190,230,255,.8)',
      preset: { width: 1.2, glow: 0, flow: false, shape: 'ortho' } },
    { key: 'amber', label: '暖金', hint: '影院暖调', bg: '#120e09', accent: '#e5b96a',
      soft: 'rgba(255,255,255,.22)', wire: 'rgba(246,216,166,.8)',
      preset: { width: 1.4, glow: 0, flow: false, shape: 'curve' } },
    /* 极光：整面极光天幕 + 玻璃拟态卡片。hint 里写清"玻璃"，
       因为这是它与上面五套最直观的差别（其余都是平涂底色）。 */
    { key: 'aurora', label: '极光', hint: '玻璃天幕', bg: '#050a14', accent: '#5eead4',
      soft: 'rgba(255,255,255,.22)', wire: 'rgba(158,240,236,.78)',
      preset: { width: 1.3, glow: 0, flow: false, shape: 'curve' } }
  ];

  /* 新版 UI 主题（内置扩展 bundled-extensions/ui-theme 提供实现，所有版本
     默认加载）：九套新主题全版本开放，无 internal 锁；新用户默认简约深
     （minimal-dark），原始主题保留为回退。切换由 window.__uiModernThemes 接管，
     开放口径与 ui-modern.js 的 OPEN_THEMES 保持一致。base 是兼容映射到的
     原主题（画布连线基调跟它走），新主题与之前主题设置互通靠它。 */
  var INTERNAL_THEMES = [
    { key: 'minimal-dark', label: '简约深', hint: '新版 UI · 默认', bg: '#0b0c10', accent: '#7c6cff', tier: 'open', open: true, base: 'default' },
    { key: 'minimal-light', label: '简约浅', hint: '新版 UI', bg: '#f6f5f2', accent: '#5b4ee6', tier: 'open', open: true, base: 'paper' },
    { key: 'anime', label: '二次元', hint: '新版 UI', bg: '#fff3f7', accent: '#ff6fa5', tier: 'open', open: true, base: 'paper' },
    { key: 'cyber', label: '赛博霓虹', hint: '新版 UI', bg: '#070812', accent: '#00e5ff', tier: 'open', open: true, base: 'neon' },
    { key: 'forest', label: '森系治愈', hint: '新版 UI', bg: '#f3f6ee', accent: '#4e9464', tier: 'open', open: true, base: 'default' },
    { key: 'ocean', label: '海洋清新', hint: '新版 UI', bg: '#eef7fa', accent: '#0e9bd8', tier: 'open', open: true, base: 'blueprint' },
    { key: 'sakura', label: '樱花粉', hint: '新版 UI', bg: '#fff5f7', accent: '#f06a9a', tier: 'open', open: true, base: 'paper' },
    { key: 'retro', label: '复古暖棕', hint: '新版 UI', bg: '#f6efe6', accent: '#b06a35', tier: 'open', open: true, base: 'amber' },
    { key: 'aurora-ui', label: '极光渐变', hint: '新版 UI', bg: '#0a1020', accent: '#34d399', tier: 'open', open: true, base: 'aurora' }
  ];

  /* 全版本开放的新主题（与 ui-modern.js OPEN_THEMES 同口径） */
  var OPEN_THEMES = INTERNAL_THEMES.filter(function (t) { return t.open; })
    .map(function (t) { return t.key; });

  var API = { THEMES: THEMES, INTERNAL_THEMES: INTERNAL_THEMES, OPEN_THEMES: OPEN_THEMES };

  /* ------------------------------ 自定义背景 ------------------------------
   * 主题的"天幕"是纯 CSS 生成的；想让画布像一张插画壁纸，就把用户自己的图挂上去。
   * 这条能力**不属于任何一套主题**：换主题不影响壁纸，换壁纸也不改主题。
   * 落地方式只有两个：html 上的 data-ct-wall 属性 + --ct-wall 变量，
   * 画布页与自建页的样式各自认这两个东西（canvas-themes.css 末尾）。
   *
   * url 由调用方给（本文件不碰上传接口，也不认识 localStorage 的 key ——
   * 那两个都在各页的主题脚本里，这里只负责"把它挂上去"）。
   */
  function applyWall(url) {
    var html = typeof document !== 'undefined' ? document.documentElement : null;
    if (!html) return '';
    var u = typeof url === 'string' ? url.trim() : '';
    /* 只接受本站 /assets、/api/view 与 http(s)：壁纸是画在页面上的 CSS 变量，
       放开 javascript: 之类的协议等于把变量变成执行入口。 */
    if (!u || !/^(\/|https?:\/\/)/i.test(u)) {
      html.removeAttribute('data-ct-wall');
      html.style.removeProperty('--ct-wall');
      return '';
    }
    html.style.setProperty('--ct-wall', 'url("' + u.replace(/["\\]/g, '') + '")');
    html.setAttribute('data-ct-wall', '1');
    return u;
  }

  API.applyWall = applyWall;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.__themeRegistry = API;
}(typeof window !== 'undefined' ? window : globalThis));
