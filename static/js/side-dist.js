/*!
 * 侧栏版本行：版本号 + 下载入口（更新状态）。公告已统一收进右上角消息铃铛，
 * 这里只管版本与安装包链接，不再单独挂公告点 / 弹卡。
 *
 * 分发货架现在是两条腿，按可用性自动选边：
 *   - hub（oneops.top/hub，自建版本/公告服务）可达 → 首选。有新版本时把入口
 *     升级成醒目的「新版本 vX.Y.Z」，直链安装包；没有新版时静默。
 *   - hub 不可达 / 没发布过版本 → 回落「网盘下载」（配置在数据目录
 *     `distribution.json`）。这是升级前的老路，留着它保证任何时刻侧栏都有
 *     一个能用的下载入口。
 *
 * 五条硬规矩：
 *   1. 链接只从后端取（`/api/update` / `/api/dist` / `/api/notices`），前端
 *      不存第二份地址——换更新源 / 换网盘只改服务端配置，刷新即生效。
 *   2. 拿不到链接就保持隐藏，绝不留一个点了没反应的假按钮；两条腿都失败时
 *      侧栏安静如常，不出红色报错。
 *   3. 桌面壳里 `target=_blank` 不会唤起系统浏览器，必须走桥接；没有桥接才
 *      交给 <a>。
 *   4. 更新检查走后端 `/api/update`（服务端缓存 + 归一化），前端不做版本
 *      比较——比较逻辑在 `app/update_check.py`，前端只看 `available`。
 *   5. 公告由后端 /api/messages 并入统一收件箱，入口是右上角铃铛
 *      （message-bell.js），侧栏不再有第二处通知位。
 */
(function () {
  'use strict';

  var STYLE_ID = 'sdStyle';

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = ''
      + '.sd-link{font:inherit;font-size:11px;line-height:1.5;'
      + 'color:var(--text2,#a7a7b0);text-decoration:none;padding:0 6px;'
      + 'border:1px solid var(--line,rgba(127,127,127,.28));border-radius:6px;white-space:nowrap;}'
      + '.sd-link:hover{color:var(--text,#ececef);background:var(--st-wash,rgba(127,127,127,.12));}'
      + '.sd-link[hidden]{display:none}'
      /* 有新版本：入口升级为主题色胶囊，让它从「一枚安静的链接」变成「该点了」 */
      + '.sd-link.is-new{color:#fff;background:#d97a35;border-color:#d97a35;font-weight:600;}'
      + '.sd-link.is-new:hover{background:#e88a45;border-color:#e88a45;color:#fff;}';
    var tag = document.createElement('style');
    tag.id = STYLE_ID;
    tag.textContent = css;
    document.head.appendChild(tag);
  }

  /* 推到 .side-meta 行尾：`v0.2.22 [新版本 v0.2.41] •`
     不动「版本」这段既有文案，插在中间会把它和下载入口拆开。 */
  function hostOf(ver) {
    return (ver.closest && ver.closest('.side-meta')) || ver.parentNode;
  }

  function ensureLink(ver) {
    var link = document.getElementById('distLink');
    if (link) return link;
    link = document.createElement('a');
    link.id = 'distLink';
    link.textContent = '网盘下载';
    link.href = '#';
    link.target = '_blank';
    link.rel = 'noopener';
    link.hidden = true;
    hostOf(ver).appendChild(link);
    return link;
  }

  function loadVersion(ver) {
    fetch('/api/status', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (info) {
        if (info && info.version) {
          var vText = 'v' + String(info.version).replace(/^v/i, '');
          ver.textContent = vText;
          var foot = document.getElementById('footVer');
          if (foot) foot.textContent = vText;
        }
      })
      .catch(function () { /* 读不到就留页面自己的默认值，不影响出图 */ });
  }

  function onClick(url) {
    return function (ev) {
      var bridge = window.__TINGYIN_CANVAS_DESKTOP__;
      if (!bridge || typeof bridge.openExternal !== 'function') return;   // 浏览器：<a> 自己开
      ev.preventDefault();
      Promise.resolve(bridge.openExternal(url)).catch(function () {
        /* 打不开系统浏览器至少还能让人把地址带走，而不是点了没反应 */
        try { navigator.clipboard.writeText(url); } catch (e) { /* 老 webview 没有剪贴板 API */ }
        /* 站内轻提示（canvas-dialog.js 的 siteToast）；没加载时回退 alert */
        var m = '打不开下载页，链接已尝试复制：\n' + url;
        if (window.siteToast) window.siteToast(m, true);
        else window.alert(m);
      });
    };
  }

  /* 腿一：hub 更新源。`/api/update` 后端已做缓存（6h）与归一化，前端只认
     `available` 与 `url`。available 但没有直链（老版本回落网盘的场景）也
     照样亮出来，点开落 hub 的下载跳转。 */
  function loadUpdateLink(ver, link) {
    return fetch('/api/update', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (upd) {
        if (!upd || upd.state !== 'ok' || !upd.available) return false;
        var url = String(upd.url || '').trim();
        if (!/^https?:\/\//i.test(url)) return false;
        injectStyle();
        link.textContent = '新版本 v' + String(upd.latest).replace(/^v/i, '');
        link.className = 'sd-link is-new';
        link.href = url;
        link.hidden = false;
        /* 有没有直链决定「点了会发生什么」：直链是直接取包，网盘是打开分享页。
           两种都照实说，别让用户点了才发现要去网盘找文件。 */
        var how = upd.direct_url ? '（点击下载安装包）' : '（打开网盘取包）';
        link.title = (upd.notes ? upd.notes.slice(0, 120) : '有新版本') + how;
        link.addEventListener('click', onClick(url));
        return true;
      })
      .catch(function () { return false; });
  }

  /* 腿二：网盘。hub 没接住时兜底；hub 接住且没新版时不出现——侧栏不该同时
     挂两个下载入口。 */
  function loadDistLink(ver, link) {
    return fetch('/api/dist', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (dist) {
        var win = (dist && dist.windows) || {};
        var url = String(win.link || '').trim();
        if (!/^https?:\/\//i.test(url) || link.hidden === false) return;
        injectStyle();
        link.className = 'sd-link';
        link.textContent = '网盘下载';
        link.href = url;
        link.hidden = false;
        link.title = '网盘下载最新安装包' + (win.passcode ? ' · 提取码 ' + win.passcode : '');
        link.addEventListener('click', onClick(url));
      })
      .catch(function () { /* 接口没响应：只剩版本号，不留假链接 */ });
  }

  function paint() {
    var ver = document.getElementById('appVersion');
    if (!ver || ver.getAttribute('data-sd-ready') === '1') return;
    ver.setAttribute('data-sd-ready', '1');
    loadVersion(ver);
    var link = ensureLink(ver);
    /* 先问 hub，问不成（不可达 / 没版本 / 没新版）再落网盘。 */
    loadUpdateLink(ver, link)
      .catch(function () { return false; })
      .then(function (took) {
        if (!took) return loadDistLink(ver, link);
      })
      .catch(function () { /* 两条腿都断了就安静 */ });
  }

  if (document.getElementById('appVersion')) paint();
  else document.addEventListener('DOMContentLoaded', paint);
})();
