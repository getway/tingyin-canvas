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
      soft: 'rgba(96,208,255,.38)', wire: 'rgba(158,236,255,.8)',
      preset: { width: 1.2, glow: 1.5, flow: false, shape: 'curve' } },
    { key: 'neon', label: '霓虹', hint: '紫青发光', bg: '#07030f', accent: '#c15bff',
      soft: 'rgba(255,110,215,.26)', wire: 'rgba(255,160,230,.8)',
      preset: { width: 1.3, glow: 2, flow: false, shape: 'curve' } },
    { key: 'blueprint', label: '蓝图', hint: '工程网格', bg: '#07182b', accent: '#7fc4ff',
      soft: 'rgba(127,196,255,.3)', wire: 'rgba(190,230,255,.8)',
      preset: { width: 1.2, glow: 0.5, flow: false, shape: 'ortho' } },
    { key: 'amber', label: '暖金', hint: '影院暖调', bg: '#120e09', accent: '#e5b96a',
      soft: 'rgba(229,185,106,.28)', wire: 'rgba(246,216,166,.8)',
      preset: { width: 1.4, glow: 0.5, flow: false, shape: 'curve' } },
    /* 极光：整面极光天幕 + 玻璃拟态卡片。hint 里写清"玻璃"，
       因为这是它与上面五套最直观的差别（其余都是平涂底色）。 */
    { key: 'aurora', label: '极光', hint: '玻璃天幕', bg: '#050a14', accent: '#5eead4',
      soft: 'rgba(94,234,212,.3)', wire: 'rgba(158,240,236,.78)',
      preset: { width: 1.3, glow: 1.5, flow: false, shape: 'curve' } }
  ];

  var API = { THEMES: THEMES };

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
