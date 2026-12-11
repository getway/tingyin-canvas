/* 版本能力门（前端唯一实现）
 *
 * 开源包没有的能力（目前只有豆包渠道）在界面上**留着入口**：用户得知道
 * 有这回事、也知道去哪拿；点开看到的是一张说明卡，而不是 404 或点了没反应的灰壳。
 *
 * 视频生成预览不在这套门里 —— 它开源版默认就有（`app/preview_inject.py`
 * 随包走）。这里不判它，免得出现「界面说本版没有、实际能跑」。
 *
 * 文案只有一个来源：后端 `/api/edition` 从 `app/edition.py` 的 FEATURES 出。
 * 落点（设置页本机浏览器栏 / AI 应用执行渠道 / /doubao 页）都调这里，
 * 不各写一句 —— 同一个功能说三种话，用户会以为有三个功能。
 *
 * 判据在后端：**模块在不在**。前端不要试图自己"猜"可用性，也不要缓存到
 * localStorage —— 换个包就是另一种能力，猜错一次要用户重启才修得回来。
 */
(function () {
  'use strict';

  var PROMISE = null;
  var CACHE = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function css() {
    if (document.getElementById('egCss')) return;
    var st = document.createElement('style');
    st.id = 'egCss';
    st.textContent =
      '.eg-card{border:1px solid var(--line2);background:var(--card);border-radius:var(--r);' +
        'padding:18px 20px;max-width:620px}' +
      '.eg-head{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap}' +
      '.eg-head b{font-size:14px;font-weight:600;color:var(--text)}' +
      '.eg-head em{font-style:normal;font-size:11px;color:var(--text3)}' +
      '.eg-tag{font-size:11px;line-height:1;padding:4px 7px;border-radius:999px;' +
        'border:1px solid var(--line2);background:var(--accent-soft);color:var(--accent)}' +
      '.eg-sum{font-size:13px;line-height:1.7;color:var(--text);margin:0 0 6px}' +
      '.eg-detail{font-size:12px;line-height:1.75;color:var(--text2);margin:0 0 14px}' +
      '.eg-how{border-top:1px solid var(--line);padding-top:12px;display:flex;' +
        'flex-direction:column;gap:8px}' +
      '.eg-row{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--text2);flex-wrap:wrap}' +
      '.eg-row>span{min-width:56px;color:var(--text3);font-size:11px}' +
      '.eg-row code{font-size:12px;padding:3px 8px;border-radius:6px;background:var(--pill);' +
        'color:var(--text);border:1px solid var(--line)}' +
      '.eg-row a{color:var(--accent);text-decoration:none;font-size:12px}' +
      '.eg-row a:hover{text-decoration:underline}' +
      '.eg-copy{font-size:11px;padding:3px 8px;border-radius:6px;cursor:pointer;' +
        'border:1px solid var(--line2);background:var(--pill);color:var(--text2)}' +
      '.eg-copy:hover{background:var(--pill-hi);color:var(--text)}' +
      '.eg-note{font-size:11px;line-height:1.7;color:var(--text3);margin:2px 0 0;max-width:560px}' +
      '.eg-muted{font-size:11px;color:var(--text3)}' +
      '.eg-list{margin-top:18px;max-width:620px;border:1px solid var(--line);' +
        'border-radius:var(--r);overflow:hidden}' +
      '.eg-list-head{font-size:11px;color:var(--text3);padding:9px 14px;' +
        'background:var(--card2);border-bottom:1px solid var(--line)}' +
      '.eg-list-row{display:flex;align-items:center;gap:10px;padding:10px 14px;font-size:12px;' +
        'color:var(--text2);border-bottom:1px solid var(--line)}' +
      '.eg-list-row:last-child{border-bottom:0}' +
      '.eg-list-row b{font-weight:500;color:var(--text);min-width:96px}' +
      '.eg-list-row a{margin-left:auto;color:var(--accent);text-decoration:none;font-size:11.5px}' +
      '.eg-list-row a:hover{text-decoration:underline}' +
      '.eg-on{color:var(--ok);font-size:11.5px}' +
      '.eg-off{color:var(--text3);font-size:11.5px}' +
      '.eg-cur{background:var(--st-wash)}';
    document.head.appendChild(st);
  }

  function load() {
    if (PROMISE) return PROMISE;
    PROMISE = fetch('/api/edition', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (d) { CACHE = (d && d.features) || {}; return CACHE; })
      .catch(function () { CACHE = {}; return CACHE; });
    return PROMISE;
  }

  function get(name) { return (CACHE && CACHE[name]) || null; }
  function has(name) { var f = get(name); return !!(f && f.available); }

  /* 一张说明卡。`f` 来自 /api/edition，缺字段时按「还没配」降级，
     不显示空行、也不编一个联系方式。 */
  function card(name) {
    var f = get(name);
    if (!f) return '<div class="eg-card"><span class="eg-muted">读不到版本能力清单</span></div>';
    var how = f.how || {};
    var html = '<div class="eg-card">' +
      '<div class="eg-head"><span class="eg-tag">仅内部版</span><b>' + esc(f.label) + '</b>' +
        (f.tag ? '<em>' + esc(f.tag) + '</em>' : '') + '</div>' +
      '<p class="eg-sum">' + esc(f.summary) + '</p>' +
      '<p class="eg-detail">' + esc(f.detail) + '</p>' +
      '<div class="eg-how">';
    if (how.url) {
      html += '<div class="eg-row"><span>获取</span>' +
        '<a href="' + esc(how.url) + '" target="_blank" rel="noopener">了解内部版 →</a></div>';
    }
    if (how.contact) {
      html += '<div class="eg-row"><span>联系</span><code>' + esc(how.contact) + '</code>' +
        '<button class="eg-copy" type="button" data-eg-copy="' + esc(how.contact) + '">复制</button></div>';
    }
    if (how.note) {
      html += '<p class="eg-note">' + esc(how.note) + '</p>';
    }
    if (!how.url && !how.contact) {
      html += '<p class="eg-note">这一版没有配获取方式，去「设置 → 关于」看作者联系方式。</p>';
    }
    return html + '</div></div>';
  }

  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest && e.target.closest('[data-eg-copy]');
    if (!b) return;
    var text = b.getAttribute('data-eg-copy') || '';
    var done = function () {
      var old = b.textContent;
      b.textContent = '已复制';
      setTimeout(function () { b.textContent = old; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {});
    } else {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (err) { /* 用户自己选中 */ }
      document.body.removeChild(ta);
    }
  });

  /* 能力清单：**只在不止一项时**摆。一项能力配一张说明卡就够，
     单独拉一张「版本能力」表把同一句话再说一遍，纯属多余。
     多于一项时摆在一起才有意义 —— 用户才知道"缺的不止这一项"。
     当前这项不再给自己一条「查看 →」链接（点了会原地跳）。 */
  function list(current) {
    var names = Object.keys(CACHE || {});
    if (names.length < 2) return '';
    var rows = names.map(function (n) {
      var f = CACHE[n] || {};
      var on = !!f.available;
      return '<div class="eg-list-row' + (n === current ? ' eg-cur' : '') + '">' +
        '<b>' + esc(f.label || n) + '</b>' +
        '<span class="' + (on ? 'eg-on' : 'eg-off') + '">' + (on ? '本版已包含' : '仅内部版') + '</span>' +
        (n === current ? '' : '<a href="/internal?f=' + encodeURIComponent(n) + '">查看 →</a>') +
        '</div>';
    }).join('');
    return '<div class="eg-list"><div class="eg-list-head">版本能力</div>' + rows + '</div>';
  }

  /* /internal 页：`?f=` 指定能力；从 /doubao 过来时没有参数，按豆包算。
     （/doubao 在开源包里被路由改成渲染这一页，pathname 仍是 /doubao。） */
  function pageName() {
    var f = new URLSearchParams(location.search).get('f');
    return f || 'doubao';
  }

  function page() {
    var host = document.getElementById('egMount');
    if (!host) return;
    css();
    load().then(function () {
      var name = pageName();
      var f = get(name);
      if (f && f.available) {
        /* 这一页只在"没有这一项"时才是它；真可用说明路由配错了，
           给一句真话，别把人卡在说明页上。 */
        host.innerHTML = '<div class="eg-card"><span class="eg-muted">本版本已包含' +
          esc(f.label) + '，入口在设置页。</span></div>' + list('');
        return;
      }
      host.innerHTML = card(name) + list(name);
      var title = document.getElementById('egTitle');
      if (title && f) title.textContent = f.label + ' · 仅内部版';
      var crumb = document.getElementById('egCrumb');
      if (crumb && f) crumb.textContent = f.label;
    });
  }

  css();
  window.__edition = { load: load, get: get, has: has, card: card, page: page };
  window.EG = window.__edition;
  if (document.getElementById('egMount')) page();
})();
