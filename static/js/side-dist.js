/*!
 * 侧栏版本行：版本号 + 下载入口 + 更新/公告状态点。
 *
 * 分发货架现在是两条腿，按可用性自动选边：
 *   - hub（oneops.top/hub，自建版本/公告服务）可达 → 首选。有新版本时把入口
 *     升级成醒目的「新版本 vX.Y.Z」，直链安装包；没有新版时静默。
 *   - hub 不可达 / 没发布过版本 → 回落「网盘下载」（配置在数据目录
 *     `distribution.json`）。这是升级前的老路，留着它保证任何时刻侧栏都有
 *     一个能用的下载入口。
 *
 * 四条硬规矩：
 *   1. 链接只从后端取（`/api/update` / `/api/dist` / `/api/notices`），前端
 *      不存第二份地址——换更新源 / 换网盘只改服务端配置，刷新即生效。
 *   2. 拿不到链接就保持隐藏，绝不留一个点了没反应的假按钮；两条腿都失败时
 *      侧栏安静如常，不出红色报错。
 *   3. 桌面壳里 `target=_blank` 不会唤起系统浏览器，必须走桥接；没有桥接才
 *      交给 <a>。
 *   4. 更新检查走后端 `/api/update`（服务端缓存 + 归一化），前端不做版本
 *      比较——比较逻辑在 `app/update_check.py`，前端只看 `available`。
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
      + '.sd-link.is-new:hover{background:#e88a45;border-color:#e88a45;color:#fff;}'
      /* 公告点：版本行旁的一粒小圆点，hover 显示标题 */
      + '.sd-note{display:inline-block;width:7px;height:7px;border-radius:50%;'
      + 'background:#4a8fd8;margin:0 4px 0 2px;cursor:pointer;vertical-align:middle;}'
      + '.sd-note.is-critical{background:#d0453c;}'
      + '.sd-note[hidden]{display:none}';
    var tag = document.createElement('style');
    tag.id = STYLE_ID;
    tag.textContent = css;
    document.head.appendChild(tag);
  }

  /* 推到 .side-meta 行尾：`v0.2.22 · getway [新版本 v0.2.41] •`
     不动「版本 · 作者」这组既有文案，插在中间会把一对信息拆开。 */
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

  function ensureNoticeDot(ver) {
    var dot = document.getElementById('noticeDot');
    if (dot) return dot;
    dot = document.createElement('span');
    dot.id = 'noticeDot';
    dot.className = 'sd-note';
    dot.hidden = true;
    hostOf(ver).appendChild(dot);
    return dot;
  }

  function loadVersion(ver) {
    fetch('/api/status', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (info) {
        if (info && info.version) {
          ver.textContent = 'v' + String(info.version).replace(/^v/i, '');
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
        window.alert('打不开下载页，链接已尝试复制：\n' + url);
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
        link.title = (upd.notes ? upd.notes.slice(0, 120) : '有新版本') + '（点击下载安装包）';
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

  /* 公告点：后端 `/api/notices` 代理 hub 的公开公告接口（服务端做缓存，前端
     不直接连公网）。只取第一条置顶/活跃公告做提示，完整列表留给设置页。 */
  function loadNotices(ver) {
    var dot = ensureNoticeDot(ver);
    fetch('/api/notices', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (data) {
        var items = (data && data.items) || [];
        if (!items.length) return;
        var top = items[0];
        injectStyle();
        dot.hidden = false;
        if (top.level === 'critical') dot.classList.add('is-critical');
        dot.title = '公告：' + top.title + '（点击查看全文）';
        dot.addEventListener('click', function () {
          /* 公告没有外链字段，正文用 alert 展示——侧栏提示点不做弹窗系统，
             要看完整公告列表走后台（oneops.top/hub）。 */
          window.alert((top.title || '公告') + '\n\n' + (top.body || ''));
        });
      })
      .catch(function () { /* 没公告就不显示，安静如常 */ });
  }

  function paint() {
    var ver = document.getElementById('appVersion');
    if (!ver || ver.getAttribute('data-sd-ready') === '1') return;
    ver.setAttribute('data-sd-ready', '1');
    loadVersion(ver);
    var link = ensureLink(ver);
    /* 先问 hub，问不成（不可达 / 没版本 / 没新版）再落网盘；公告点独立挂。 */
    loadUpdateLink(ver, link)
      .catch(function () { return false; })
      .then(function (took) {
        if (!took) return loadDistLink(ver, link);
      })
      .catch(function () { /* 两条腿都断了就安静 */ });
    loadNotices(ver);
  }

  if (document.getElementById('appVersion')) paint();
  else document.addEventListener('DOMContentLoaded', paint);
})();
