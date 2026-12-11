/* 选模型弹窗（应用页与画布节点共用一份实现）
 *
 * 为什么要有它：节点上的模型菜单是「贴着节点」的小面板，能搜索、能按产物收窄，
 * 但一屏只看得下六七条，也没有厂商维度的入口；应用页则连切换模型的入口都没有。
 * 这里提供一张大一点的卡片面板：搜索 + 推荐/热门/最新/全部 + 厂商胶囊 + 双列卡片，
 * 名称、厂商、能力描述、近 7 天调用次数一眼可见。
 *
 * 数据只来自两个现有接口，不新增后端契约：
 *   GET /api/gen/models        目录（与节点菜单、应用库同一份）
 *   GET /api/gen/models/stats  近 N 天调用次数；拿不到就按目录顺序，不编造数字
 *
 * 用法：
 *   ModelPicker.open({ kind: 'image', currentId: 'xxx', onPick: function (model) {} })
 *   onPick 拿到的是目录里的整条模型记录，调用方决定「换页」还是「套到节点」。
 */
(function () {
  'use strict';

  var KIND_LABEL = { image: '图片', video: '视频', audio: '音频', text: '文本', '': '模型' };
  // 页签是渲染形态，不是「加一条模型就要跟着改」的清单。
  // hardcode-ok: 四个页签只决定这面板怎么排，与目录里有哪些模型无关
  var TABS = [
    { key: 'rec', label: '推荐' },
    { key: 'hot', label: '热门' },
    { key: 'new', label: '最新' },
    { key: 'all', label: '全部' }
  ];

  var cache = { models: null, at: 0, stats: null, statsAt: 0, vendors: null, vendorsAt: 0 };
  var CACHE_MS = 60000;

  var state = { open: false, kind: '', tab: 'rec', vendor: '', q: '',
    currentId: '', rows: [], stats: {}, onPick: null };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function modelKind(m) {
    var cap = String((m && m.capability) || '');
    if (cap) return cap;
    var kinds = (m && m.kinds) || [];
    return kinds.length ? String(kinds[0]) : '';
  }

  /* 厂商显示名：目录行里的 provider_label 就是 id（zzai / a2afans），
     连接表里才有「ZZ AI」「A2A Fans」这种给人看的名字。拿不到就退回 id。 */
  function modelVendor(m) {
    var pid = String((m && m.provider) || '');
    var named = cache.vendors && pid ? cache.vendors[pid] : '';
    return String(named || (m && (m.provider_label || m.vendor_label)) || pid || '未标注厂商');
  }

  function callsOf(m) {
    var hit = state.stats[m.id] || {};
    return Number(hit.calls) || 0;
  }

  function lastOf(m) {
    var hit = state.stats[m.id] || {};
    return Number(hit.last) || 0;
  }

  /* 一次（或 5 秒）要花多少：只读目录里的估价声明，算不出来就 null，不猜。
     视频规则里同时有「按秒」和「按 5 秒估算」两档，后者才是单次总价，优先取它。 */
  function priceInfo(m) {
    var est = m && m.cost_estimate;
    var out = { free: m && m.billing === 'free', once: null, perSec: null, unit: (est && est.unit) || '次' };
    if (!est) return out;
    var flat = Number(est.amount);
    if (isFinite(flat) && flat > 0) { out.once = flat; return out; }
    var once = [], perSec = [];
    (est.rules || []).forEach(function (r) {
      var v = Number(r.amount);
      if (!isFinite(v) || v <= 0) return;
      if (String(r.per || '') === 'duration') perSec.push(v); else once.push(v);
    });
    if (once.length) out.once = Math.min.apply(null, once);
    if (perSec.length) out.perSec = Math.min.apply(null, perSec);
    return out;
  }

  function priceOf(m) {
    var p = priceInfo(m);
    if (p.free) return 0;
    if (p.once != null) return p.once;
    if (p.perSec != null) return p.perSec * 5;
    return null;
  }

  function priceTag(m) {
    var p = priceInfo(m);
    if (p.free) return '本地免费';
    if (p.once != null) return '≈¥' + p.once + '/' + p.unit;
    if (p.perSec != null) return '≈¥' + (Math.round(p.perSec * 5 * 1000) / 1000) + '/5 秒';
    return '';
  }

  /* 推荐：先看「跑起来要不要钱」，再看报不报得出价，最后才是用得多不多。
     本地免费（billing=free）直接排最前；云端按单次价分档加分，贵的扣分——
     以前拿贵模型做过验证，使用量一高就把它们顶到推荐首位，那是烧钱的排序，
     不能留（2026-12-10 用户口径：测试不许用贵的）。使用量只留 25 分做微调。 */
  function recScore(m) {
    var score = 0;
    var price = priceOf(m);
    if (m.billing === 'free' || price === 0) {
      score += 60;
    } else if (price != null) {
      score += 30;
      if (price <= 0.1) score += 45;
      else if (price <= 0.3) score += 35;
      else if (price <= 1) score += 22;
      else if (price <= 3) score += 8;
      else score -= 15;
    }
    score += Math.min(25, callsOf(m));
    if (String(m.id) === state.currentId) score += 20;
    return score;
  }

  function sortRows(rows) {
    var base = rows.slice();
    var order = {};
    base.forEach(function (m, i) { order[m.id] = i; });
    if (state.tab === 'hot') {
      base.sort(function (a, b) { return (callsOf(b) - callsOf(a)) || (order[a.id] - order[b.id]); });
    } else if (state.tab === 'new') {
      base.sort(function (a, b) { return (lastOf(b) - lastOf(a)) || (order[a.id] - order[b.id]); });
    } else if (state.tab === 'rec') {
      base.sort(function (a, b) { return (recScore(b) - recScore(a)) || (order[a.id] - order[b.id]); });
    }
    return base;
  }

  function visibleRows() {
    var q = state.q.trim().toLowerCase();
    return state.rows.filter(function (m) {
      if (state.vendor && modelVendor(m) !== state.vendor) return false;
      if (!q) return true;
      var hay = [m.label, m.id, m.provider_label, m.provider, m.description,
        (m.tags || []).join(' ')].join(' ').toLowerCase();
      return q.split(/\s+/).filter(Boolean).every(function (w) { return hay.indexOf(w) >= 0; });
    });
  }

  function vendorsOf(rows) {
    var seen = {};
    var out = [];
    rows.forEach(function (m) {
      var v = modelVendor(m);
      if (seen[v]) return;
      seen[v] = 1;
      out.push(v);
    });
    return out.sort(function (a, b) { return a.localeCompare(b, 'zh'); });
  }

  function iconOf(m) {
    var name = String((m && (m.label || m.id)) || '?').trim();
    var ch = name.slice(0, 1).toUpperCase();
    var hue = 0;
    for (var i = 0; i < name.length; i++) hue = (hue * 31 + name.charCodeAt(i)) % 360;
    return '<span class="mp-ico" style="--h:' + hue + '">' + esc(ch) + '</span>';
  }

  function cardHtml(m) {
    var calls = callsOf(m);
    var note = calls ? ('近 7 天调用 ' + calls + ' 次') : '近 7 天还没用过';
    var bill = priceTag(m);
    return '<button type="button" class="mp-card' + (m.id === state.currentId ? ' on' : '') +
      '" data-id="' + esc(m.id) + '" role="option"' +
      (m.id === state.currentId ? ' aria-selected="true"' : '') + '>' +
      iconOf(m) +
      '<span class="mp-main"><b>' + esc(m.label || m.id) + '</b>' +
        '<em>' + esc(modelVendor(m)) + '</em>' +
        (m.description ? '<span class="mp-desc">' + esc(m.description) + '</span>' : '') +
        '<span class="mp-note">' + esc(note) + (bill ? ' · ' + esc(bill) : '') + '</span>' +
      '</span></button>';
  }

  function render() {
    var body = document.getElementById('mpBody');
    var tabs = document.getElementById('mpTabs');
    var vend = document.getElementById('mpVendors');
    if (!body || !tabs || !vend) return;
    tabs.innerHTML = TABS.map(function (t) {
      return '<button type="button" class="mp-tab' + (t.key === state.tab ? ' on' : '') +
        '" data-mp-tab="' + t.key + '">' + t.label + '</button>';
    }).join('');
    var vs = vendorsOf(state.rows);
    vend.innerHTML = ['<button type="button" class="mp-chip' + (state.vendor ? '' : ' on') +
      '" data-mp-vendor="">全部厂商</button>'].concat(vs.map(function (v) {
        return '<button type="button" class="mp-chip' + (state.vendor === v ? ' on' : '') +
          '" data-mp-vendor="' + esc(v) + '">' + esc(v) + '</button>';
      })).join('');
    var rows = sortRows(visibleRows());
    var count = document.getElementById('mpCount');
    if (count) count.textContent = rows.length + ' 个';
    if (!rows.length) {
      body.innerHTML = '<div class="mp-empty">' +
        (state.q ? '没有匹配「' + esc(state.q) + '」的模型' : '这一类还没有登记模型') +
        '<small>换个关键词，或去「模型接入」加一个</small></div>';
      return;
    }
    body.innerHTML = rows.map(cardHtml).join('');
    var on = body.querySelector('.mp-card.on');
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
  }

  function ensureDom() {
    var box = document.getElementById('mpOverlay');
    if (box) return box;
    box = document.createElement('div');
    box.id = 'mpOverlay';
    box.className = 'mp-overlay';
    box.hidden = true;
    box.innerHTML =
      '<div class="mp-card-wrap" role="dialog" aria-modal="true" aria-label="选择模型">' +
        '<div class="mp-head"><div><b id="mpTitle">选择模型</b>' +
          '<small id="mpSub">可从推荐开始，也可按厂商浏览</small></div>' +
          '<span class="mp-count" id="mpCount"></span>' +
          '<button type="button" class="mp-close" id="mpClose" title="关闭">×</button></div>' +
        '<label class="mp-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
          'stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
          '<input id="mpInput" type="text" placeholder="搜索模型名 / 厂商 / 能力" ' +
          'autocomplete="off" spellcheck="false"></label>' +
        '<div class="mp-tabs" id="mpTabs"></div>' +
        '<div class="mp-chips" id="mpVendors"></div>' +
        '<div class="mp-body" id="mpBody" role="listbox"></div>' +
      '</div>';
    document.body.appendChild(box);

    box.addEventListener('click', function (ev) {
      if (ev.target === box || ev.target.closest('.mp-close')) { close(); return; }
      var tab = ev.target.closest('[data-mp-tab]');
      if (tab) { state.tab = tab.getAttribute('data-mp-tab'); render(); return; }
      var chip = ev.target.closest('[data-mp-vendor]');
      if (chip) { state.vendor = chip.getAttribute('data-mp-vendor'); render(); return; }
      var card = ev.target.closest('.mp-card');
      if (card) pick(card.getAttribute('data-id'));
    });
    box.querySelector('#mpInput').addEventListener('input', function () {
      state.q = this.value || '';
      render();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && state.open) close();
    });
    return box;
  }

  function pick(id) {
    var row = state.rows.filter(function (m) { return String(m.id) === String(id); })[0];
    if (!row) return;
    state.currentId = row.id;
    close();
    if (typeof state.onPick === 'function') state.onPick(row);
  }

  function close() {
    var box = document.getElementById('mpOverlay');
    if (box) box.hidden = true;
    state.open = false;
  }

  function fetchModels(kind) {
    var fresh = cache.models && Date.now() - cache.at < CACHE_MS;
    if (fresh) return Promise.resolve(cache.models);
    return fetch('/api/gen/models' + (kind ? '?kind=' + encodeURIComponent(kind) : ''))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var rows = (d && d.models) || [];
        cache.models = rows; cache.at = Date.now();
        return rows;
      });
  }

  function fetchStats() {
    var fresh = cache.stats && Date.now() - cache.statsAt < CACHE_MS;
    if (fresh) return Promise.resolve(cache.stats);
    return fetch('/api/gen/models/stats?days=7')
      .then(function (r) { return r.json(); })
      .then(function (d) { cache.stats = (d && d.models) || {}; cache.statsAt = Date.now(); return cache.stats; })
      .catch(function () { cache.stats = cache.stats || {}; cache.statsAt = Date.now(); return cache.stats; });
  }

  function fetchVendors() {
    var fresh = cache.vendors && Date.now() - cache.vendorsAt < CACHE_MS;
    if (fresh) return Promise.resolve(cache.vendors);
    return fetch('/api/model-providers')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var map = {};
        (d && d.providers || []).forEach(function (p) {
          if (p && p.id) map[String(p.id)] = String(p.label || p.id);
        });
        cache.vendors = map; cache.vendorsAt = Date.now();
        return map;
      })
      .catch(function () { cache.vendors = cache.vendors || {}; cache.vendorsAt = Date.now(); return cache.vendors; });
  }

  function open(opts) {
    var cfg = opts || {};
    var box = ensureDom();
    state.kind = String(cfg.kind || '');
    state.currentId = String(cfg.currentId || '');
    state.tab = cfg.tab || 'rec';
    state.vendor = '';
    state.q = '';
    state.onPick = cfg.onPick || null;
    state.open = true;
    document.getElementById('mpTitle').textContent = '选择' + (KIND_LABEL[state.kind] || '') + '模型';
    document.getElementById('mpInput').value = '';
    box.hidden = false;
    document.getElementById('mpBody').innerHTML = '<div class="mp-loading">读取模型目录…</div>';
    var input = document.getElementById('mpInput');
    if (input) setTimeout(function () { input.focus(); }, 30);

    Promise.all([fetchModels(state.kind), fetchStats(), fetchVendors()]).then(function (res) {
      if (!state.open) return;
      state.stats = res[1] || {};
      /* 目录按 kind 在服务端收窄过；再挡一道，免得把文本模型摆进图片弹窗 */
      state.rows = (res[0] || []).filter(function (m) {
        return !state.kind || modelKind(m) === state.kind;
      });
      render();
    }).catch(function () {
      var body = document.getElementById('mpBody');
      if (body) body.innerHTML = '<div class="mp-empty">模型目录读不到<small>稍后再试，或去「模型接入」看看</small></div>';
    });
  }

  /* priceTag 也对外：画布执行渠道弹层的模型卡要摆同一个价格口径，
     不能让那边再抄一份「按秒 ×5 / 取最低档」的算法。 */
  window.ModelPicker = { open: open, close: close, priceTag: priceTag };
})();
