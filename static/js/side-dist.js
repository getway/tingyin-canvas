/*!
 * 侧栏版本行：版本号 + 下载入口 + 更新/公告状态点 + 站内公告卡片。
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
 *   5. 公告正文用**站内卡片**展示，不用 window.alert——原生 alert 是白底
 *      系统框还带「127.0.0.1 显示」前缀，压在深色界面上很割裂（被用户点名
 *      批评过）。这里不用 canvas-dialog.js：side-dist 在 7 个页面加载，其中
 *      3 个没引 dialog，而公告卡只需要「标题+正文+关闭」，自己内建最省，
 *      变量走 --h3-*，与全站弹窗同一套皮。
 */
(function () {
  'use strict';

  var STYLE_ID = 'sdStyle';
  var CARD_ID = 'sdNoticeCard';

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
      + '.sd-note[hidden]{display:none}'
      /* 公告卡片：与 canvas-dialog 同一套观感（深色圆角卡、灰字正文、右下按钮）。
         变量走 --h3-*，非画布页缺失时回落同一组中性深色。 */
      + '.sd-ncard-mask{position:fixed;inset:0;z-index:2147483600;display:grid;'
      + 'place-items:center;padding:24px;background:rgba(0,0,0,.58);backdrop-filter:blur(2px);}'
      + '.sd-ncard-mask[hidden]{display:none!important;}'
      + '.sd-ncard{display:flex;flex-direction:column;width:min(460px,92vw);'
      + 'max-height:min(72vh,620px);overflow:hidden;color:var(--h3-text,#eceef4);'
      + 'background:var(--h3-panel,#22242c);border:1px solid var(--h3-line-2,#343846);'
      + 'border-radius:16px;box-shadow:0 28px 80px rgba(0,0,0,.62);'
      + 'animation:sd-ncard-in .16s ease-out;}'
      + '@keyframes sd-ncard-in{from{opacity:0;transform:translateY(6px) scale(.985);}'
      + 'to{opacity:1;transform:none;}}'
      + '.sd-ncard-head{display:flex;align-items:center;gap:8px;padding:20px 22px 0;}'
      + '.sd-ncard-tag{flex:none;font:600 11px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;'
      + 'padding:1px 8px;border-radius:5px;letter-spacing:.4px;}'
      + '.sd-ncard-tag.info{color:#9ec3f0;background:rgba(74,143,216,.16);}'
      + '.sd-ncard-tag.warn{color:#f0c88e;background:rgba(217,158,74,.16);}'
      + '.sd-ncard-tag.critical{color:#f09e97;background:rgba(208,69,60,.18);}'
      + '.sd-ncard-title{font:600 15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;'
      + 'letter-spacing:.2px;min-width:0;}'
      + '.sd-ncard-body{padding:12px 22px 4px;color:var(--h3-text-2,#a2a7b6);'
      + 'font:13px/1.8 system-ui,-apple-system,"Segoe UI",sans-serif;'
      + 'white-space:pre-wrap;overflow:auto;}'
      + '.sd-ncard-foot{display:flex;justify-content:flex-end;gap:10px;padding:16px 22px 20px;}'
      + '.sd-ncard-btn{min-width:84px;height:34px;padding:0 16px;border-radius:9px;'
      + 'border:1px solid transparent;background:#fff;color:#1b1d24;cursor:pointer;'
      + 'font:600 13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;}'
      + '.sd-ncard-btn:hover{background:#e9eaf0;}';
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

  /* 站内公告卡片。全站只建一份；Esc / 点遮罩 / 点「知道了」三种方式关。
     多条公告时确定后接着弹下一条（后台一次发多条的场景）。 */
  var cardQueue = [];

  function ensureCard() {
    var mask = document.getElementById(CARD_ID);
    if (mask) return mask;
    injectStyle();
    mask = document.createElement('div');
    mask.id = CARD_ID;
    mask.className = 'sd-ncard-mask';
    mask.hidden = true;
    mask.innerHTML = '<div class="sd-ncard" role="dialog" aria-modal="true">'
      + '<div class="sd-ncard-head"><span class="sd-ncard-tag"></span>'
      + '<div class="sd-ncard-title"></div></div>'
      + '<div class="sd-ncard-body"></div>'
      + '<div class="sd-ncard-foot"><button class="sd-ncard-btn" type="button">知道了</button></div>'
      + '</div>';
    document.body.appendChild(mask);
    mask.querySelector('.sd-ncard-btn').addEventListener('click', closeCard);
    mask.addEventListener('click', function (ev) { if (ev.target === mask) closeCard(); });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !mask.hidden) closeCard();
    });
    return mask;
  }

  function closeCard() {
    var mask = document.getElementById(CARD_ID);
    if (mask) mask.hidden = true;
    if (cardQueue.length) showCard(cardQueue.shift());
  }

  function showCard(notice) {
    var mask = ensureCard();
    var level = notice.level === 'critical' ? 'critical'
      : notice.level === 'warn' ? 'warn' : 'info';
    var tagText = level === 'critical' ? '重要' : level === 'warn' ? '通知' : '公告';
    mask.querySelector('.sd-ncard-tag').className = 'sd-ncard-tag ' + level;
    mask.querySelector('.sd-ncard-tag').textContent = tagText;
    mask.querySelector('.sd-ncard-title').textContent = notice.title || '';
    mask.querySelector('.sd-ncard-body').textContent = notice.body || '';
    mask.hidden = false;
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
     不直接连公网）。点颜色取最高级别；点开用站内卡片逐条展示。 */
  function loadNotices(ver) {
    var dot = ensureNoticeDot(ver);
    fetch('/api/notices', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (data) {
        var items = (data && data.items) || [];
        if (!items.length) return;
        injectStyle();
        var critical = items.some(function (n) { return n.level === 'critical'; });
        if (critical) dot.classList.add('is-critical');
        dot.hidden = false;
        dot.title = '公告：' + items[0].title + (items.length > 1 ? ' 等 ' + items.length + ' 条' : '');
        dot.addEventListener('click', function () {
          cardQueue = items.slice(1).map(function (n) { return n || {}; });
          showCard(items[0] || {});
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
