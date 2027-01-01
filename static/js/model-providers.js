/* 模型接入页：连接 / 模型 / 协议三段式（AGENTS 13.4 的三张表第一次有界面）
 *
 * 三条不能破的规矩：
 *   1. **Key 只写不读**。界面永远只显示后端给的 `key_hint`，输入框留空＝不改，
 *      填 `__clear__` 由「清除」按钮负责，用户不需要知道这个哨兵。
 *   2. **目录来源如实显示**。`remote` 才是「从厂商拉到的」，其余三种都必须带警告，
 *      不许把本地登记渲染成"已验证"。
 *   3. **预览不联网**。它调的是后端同一套渲染函数，Key 固定 `********`；
 *      页面上不提供任何"顺手跑一次真请求"的按钮——那会点击即扣费。
 */
(function () {
  'use strict';

  var API = '/api/model-providers';
  var PROTO = '/api/model-protocol';
  var DEFAULT_PARAMS = '{"width":1024,"height":768}';

  var state = {
    providers: [], models: [], policies: [], presets: {},
    vocab: { capabilities: [], billings: [], auth_modes: [], ops: [], roles: [],
      uses: [], domains: null },
    providerForm: null,   // {mode:'new'|'edit', row}
    modelForm: null,      // {pid, mode:'new'|'edit', row}
    domain: '',           // 领域筛选：'' = 全部
    types: [],            // 模型表单里勾的可调用类型（op 名）
    keyFor: '',           // 正在设 Key 的 provider id
    open: {},             // 展开的连接
    preview: null,        // {pid, name, data}
    /* 目录型号的勾选（按连接 id 存）：重渲染不丢。默认只勾「推荐」那几条
       （后端按「低价 + 声明档位」挑的），没有推荐项才退回全选未导入。 */
    adoptPicked: {},
    /* 目录富条目（说明 / 起价 / 推荐），展开连接时向后端要一次：
       型号可能四五百个，塞进列表汇总会让「打开接入页」变慢（见 catalog_rank）。 */
    entries: {},
    entriesBusy: {},
    /* 「＋ 添加」的自动识别：最近一次草稿 + 请求序号（旧响应不许盖新输入）。 */
    draft: null,
    draftSeq: 0,
    adoptFilter: {},   // pid -> {cap, q} 采纳面板能力筛选+搜索
    adoptMore: {},     // pid -> true 展开末尾「未声明用途」的裸名型号
    testResults: {},   // pid -> 分段测试结果（localStorage 持久，留卡片）
    defaults: {},      // 产物 -> model id（localStorage，picker 优先）
    formBase: ''       // 高级表单脏状态基线
  };
  var DEFAULTS_KEY = 'tingyin.defaultModels.v1';
  var TESTS_KEY = 'tingyin.providerTests.v1';
  var DEFAULT_SLOTS = [['image', '图片'], ['video', '视频'],
    ['audio', '音频'], ['text', '对话']];

  function esc(v) { return window.TingyinDOM.esc(v); }
  function $(id) { return document.getElementById(id); }

  /* 改 / 删模型时 URL 里必须放 id 的后半段（slug），不是显示名。
     a2afans-gpt2 的型号 id 是 a2afans-gpt2/image-2，name 却是「Image 2」；
     拿 name 拼路径，后端查的是 a2afans-gpt2/Image 2 →「找不到模型」，
     三条型号的删除和协议保存全废，连接也跟着删不掉（2026-11-18 实测）。
     id 里理论上只有字母数字 . _ -，仍按段编码，防止将来出现多级路径。 */
  function modelSlug(m) {
    var pid = String((m && m.provider) || '');
    var id = String((m && m.id) || '');
    if (pid && id.indexOf(pid + '/') === 0) id = id.slice(pid.length + 1);
    return id.split('/').map(encodeURIComponent).join('/');
  }

  /* 站内确认框：canvas-dialog.js 提供的 window.siteConfirm。原生 confirm 是浅色
     系统框，压在深色设置弹窗里很割裂（用户 2026-11-18 反馈「弹窗没按标准来」）。
     opts 支持 {title, message, note, okText, danger}，返回 Promise<boolean>。
     脚本没加载时回退原生 confirm，不让按钮点了没反应。 */
  function ask(opts) {
    if (window.siteConfirm) return window.siteConfirm(opts);
    return Promise.resolve(confirm(opts.message || opts.title || ''));
  }

  function toast(msg, bad) {
    var el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.style.borderColor = bad ? 'var(--danger)' : 'var(--line2)';
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.hidden = true; }, bad ? 7000 : 4200);
  }

  async function api(path, method, body) { return window.TingyinAPI.json(path, method, body); }

  /* 价格统一口径：≈¥x/次起（目录起价）/ 本地免费 / 按点数 / 未声明，
     与向导、picker 同一套文案，不再三处各说各的。 */
  function priceText(row) {
    var est = row && row.cost_estimate;
    if (est) {
      var amounts = [];
      if (Number(est.amount) > 0) amounts.push(Number(est.amount));
      (est.rules || []).forEach(function (r) {
        var v = Number(r.amount);
        if (v > 0) amounts.push(String(r.per || '') === 'duration' ? v * 5 : v);
      });
      if (amounts.length) return '≈¥' + Math.min.apply(null, amounts) + '/次起';
    }
    var v = String((row && (row.price || row.credit_hint)) || '').trim();
    if (v) return v.indexOf('¥') >= 0 && v.indexOf('≈') < 0 ? '≈' + v : v;
    if (row && row.billing === 'free') return '本地免费';
    if (row && row.billing === 'credits') return '按点数计费';
    return '价格未声明';
  }
  function humanize(msg) {
    var t = String(msg || '未知原因');
    if (/Connection refused|Errno 111|ECONNREFUSED/i.test(t))
      return '连不上这个地址：对方拒绝连接——多半是地址/端口不对，或服务没启动';
    if (/timed out|timeout|Errno 110/i.test(t)) return '连接超时：地址可能不对，或网络/代理挡住了';
    if (/Name or service not known|getaddrinfo|Errno -2|nodename/i.test(t))
      return '域名解析不了：检查地址拼写与网络';
    if (/SSL|certificate/i.test(t)) return 'HTTPS 证书校验失败：检查地址与证书';
    return t.replace(/^连不上[:：]\s*连不上地址[:：]\s*/, '连不上这个地址：')
      .replace(/\[Errno \d+\]\s*/g, '');
  }
  function loadLocal() {
    try { state.defaults = JSON.parse(localStorage.getItem(DEFAULTS_KEY) || '{}') || {}; }
    catch (e) { state.defaults = {}; }
    try { state.testResults = JSON.parse(localStorage.getItem(TESTS_KEY) || '{}') || {}; }
    catch (e) { state.testResults = {}; }
  }
  function saveDefaults() {
    try { localStorage.setItem(DEFAULTS_KEY, JSON.stringify(state.defaults)); } catch (e) {}
  }
  function modelSlot(m) {
    var kinds = m.kinds || [];
    if (kinds.indexOf('image') >= 0 && usesOfModel(m).indexOf('generate') >= 0) return 'image';
    if (kinds.indexOf('video') >= 0) return 'video';
    if (kinds.indexOf('audio') >= 0 && usesOfModel(m).indexOf('generate') >= 0) return 'audio';
    if ((m.capability || '') === 'text' || usesOfModel(m).indexOf('chat') >= 0) return 'text';
    return m.capability || '';
  }
  function isDefault(m) { return state.defaults[modelSlot(m)] === m.id; }
  /* 失效判定：只认「厂商目录已验证(remote)」那份清单——本地登记/上次结果
     不是上游事实，拿它判失效会误伤手填型号。 */
  function staleModels(p) {
    var cat = p.catalog || {};
    if (cat.source !== 'remote' || !(cat.models || []).length) return [];
    /* 带 warning 的目录（未声明官方目录、清单不保证覆盖全部产物）不是全集：
       手填型号不在里面是正常的，拿它判「已消失」会误伤刚加上的型号。 */
    if (cat.warning) return [];
    var live = {};
    cat.models.forEach(function (n) {
      live[String(n).split('/').pop().toLowerCase()] = true;
    });
    return modelsOf(p.id).filter(function (m) {
      var bare = String(m.name || m.id).split('/').pop().toLowerCase();
      return !live[bare];
    });
  }
  function formSnapshot() {
    var host = $('mpForm');
    if (!host || !host.innerHTML) return '';
    var vals = Array.prototype.map.call(
      host.querySelectorAll('input,select,textarea'), function (el) {
        return el.type === 'checkbox' ? (el.checked ? '1' : '0') : el.value;
      });
    var chips = Array.prototype.map.call(host.querySelectorAll('.mp-chip.on'),
      function (el) { return el.textContent; });
    return vals.join('\u0001') + '\u0002' + chips.join(',');
  }
  function formDirty() {
    if (!state.providerForm && !state.modelForm) return false;
    return formSnapshot() !== state.formBase;
  }
  async function confirmDiscard() {
    if (!formDirty()) return true;
    return ask({ title: '放弃未保存的修改？',
      message: '表单里改的内容还没保存，离开就没了。',
      okText: '放弃修改', danger: true });
  }

  /* ------------------------------------------------------------ 数据 */

  async function load() {
    loadLocal();
    try {
      var data = await api(API);
      state.providers = data.providers || [];
      state.models = data.models || [];
      state.policies = data.policies || [];
      var preset = await api(PROTO + '/presets').catch(function () { return {}; });
      state.presets = preset.presets || {};
      if (!state.vocab.ops || !state.vocab.ops.length || !state.vocab.domains) {
        // 词表是可选增强：拿不到就退回后端会校验的那几个值，不让页面直接白屏
        var vocab = await api(API + '/vocab').catch(function () { return null; });
        if (vocab) state.vocab = vocab;
      }
    } catch (err) {
      var box = $('mpList');
      box.innerHTML = '<div class="mp-empty">读不到连接列表：' + esc(err.message) + '</div>';
      $('mpCount').textContent = '读取失败';
      $('backendAlert').hidden = false;
      return;
    }
    $('backendAlert').hidden = true;
    wireStatus();
    renderAll();
  }

  /* 「登记了但生成链路不读」这件事必须在页面上说清楚：否则用户加完模型，
     去画布发现没有，只会以为是自己填错了。能力位由 /api/status 给。 */
  function wireStatus() {
    var box = $('genWired');
    if (!box) return;
    fetch('/api/status').then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (st) {
        var wired = (st.features || []).indexOf('provider-gen') >= 0;
        box.hidden = wired;
      }).catch(function () { box.hidden = false; });
  }

  function modelsOf(pid) {
    return state.models.filter(function (m) { return m.provider === pid; });
  }

  /* 领域清单只有一个来源（后端 /vocab 的 domains）：前端不再写死「图片/文本/视频/音频」。
     拿不到词表时用最小兜底，页面照样能读能改。 */
  function domainList() {
    var list = (state.vocab.domains || {}).domains;
    return (list && list.length) ? list : [
      { id: 'image', label: '图片' }, { id: 'text', label: '文本' },
      { id: 'video', label: '视频' }, { id: 'audio', label: '音频' }
    ];
  }
  function domainLabel(id) {
    if (id === 'multimodal') return '多模态';
    var list = domainList();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i].label;
    return id;
  }
  function typeList() {
    return (state.vocab.domains || {}).types || [];
  }
  /* 连接的领域：显式声明优先，没声明按它下面的模型汇总（后端已算好 domains_effective）。 */
  function domainsOfProvider(p) {
    return (p && (p.domains_effective || p.domains)) || [];
  }
  function policyOf(id) {
    for (var i = 0; i < state.policies.length; i++) {
      if (state.policies[i].id === id) return state.policies[i];
    }
    return null;
  }

  /* ------------------------------------------------------------ 渲染 */

  function renderAll() {
    var counts = { providers: state.providers.length, models: state.models.length, keys: 0 };
    state.providers.forEach(function (p) { if (p.has_key) counts.keys += 1; });
    $('statProviders').textContent = counts.providers;
    $('statModels').textContent = counts.models;
    $('statKeys').textContent = counts.keys;
    $('mpCount').textContent = counts.providers
      ? counts.providers + ' 条连接 · ' + counts.models + ' 个模型'
      : '还没有连接';

    var missing = state.providers.filter(function (p) {
      var auth = p.auth || {};
      return !p.has_key && auth.mode !== 'none' && !auth.env;
    });
    $('mpListHint').textContent = missing.length
      ? '有 ' + missing.length + ' 条连接还没配 Key'
      : '';

    renderForm();
    renderDefaults();
    renderDomainsFilter();
    renderList();
  }

  /* 按产物设默认模型：后端暂无 default 字段，最小实现存 localStorage，
     picker「自动（推荐）」与推荐排序优先读它（同 key）。 */
  function renderDefaults() {
    var host = $('mpDefaults');
    if (!host) return;
    host.innerHTML = '<b>默认模型</b><span class="mp-hint">按产物各钉一个，'
      + '选择器「自动（推荐）」优先用它；留「自动」则按价格/用量推荐。</span>'
      + DEFAULT_SLOTS.map(function (slot) {
        var rows = state.models.filter(function (m) {
          return m.enabled !== false && modelSlot(m) === slot[0];
        });
        var cur = state.defaults[slot[0]] || '';
        var opts = '<option value="">自动（推荐）</option>' + rows.map(function (m) {
          return '<option value="' + esc(m.id) + '"' + (m.id === cur ? ' selected' : '')
            + '>' + esc(m.label || m.name) + ' · ' + esc(priceText(m)) + '</option>';
        }).join('');
        return '<label class="mp-default-slot"><span>默认' + slot[1] + '</span>'
          + '<select data-default-slot="' + slot[0] + '">' + opts + '</select></label>';
      }).join('');
  }

  /* 领域筛选：一条连接可能同时覆盖图片与视频（多模态厂商），所以是「任一命中」。 */
  function renderDomainsFilter() {
    var host = $('mpDomains');
    if (!host) return;
    var items = [{ id: '', label: '全部领域' }].concat(domainList());
    host.innerHTML = items.map(function (item) {
      var count = item.id ? state.providers.filter(function (p) {
        return domainsOfProvider(p).indexOf(item.id) >= 0;
      }).length : state.providers.length;
      return '<button type="button" class="mp-domain' + (state.domain === item.id ? ' on' : '') +
        '" data-domain="' + esc(item.id) + '">' + esc(item.label) +
        '<i>' + count + '</i></button>';
    }).join('');
  }

  var SOURCE_LABEL = {
    remote: '厂商目录 · 已验证',
    static_unverified: '本地登记 · 未验证权限',
    keep_last: '上次结果 · 本次没拉到',
    none: '没有可用目录'
  };

  function providerCard(p) {
    var auth = p.auth || {};
    var models = modelsOf(p.id);
    var open = !!state.open[p.id];
    var tags = [];

    /* 厂商角标（「低价渠道」…）排在最前：这条连接值不值得先用，一眼要看得到。
       角标由 `vendor_preset.badges` 声明，后端按 order 把常用厂商排在前面。 */
    ((p.vendor || {}).badges || []).forEach(function (x) {
      tags.push('<span class="mp-tag" data-tone="' + esc(x.tone || 'info') + '">' +
        esc(x.label) + '</span>');
    });
    tags.push('<span class="mp-tag info">' + esc((policyOf(p.policy_id) || {}).label || p.policy_id) + '</span>');
    if (auth.mode === 'none') {
      tags.push('<span class="mp-tag">免鉴权</span>');
    } else if (p.has_key) {
      tags.push('<span class="mp-tag ok">Key ' + esc(p.key_hint || '已配置') + '</span>');
    } else if (auth.env) {
      tags.push('<span class="mp-tag">读环境变量 ' + esc(auth.env) + '</span>');
    } else {
      tags.push('<span class="mp-tag warn">未配 Key</span>');
    }
    var doms = domainsOfProvider(p);
    if (doms.length) {
      doms.forEach(function (id) {
        tags.push('<span class="mp-tag dom">' + esc(domainLabel(id)) + '</span>');
      });
      if (doms.length > 1) tags.push('<span class="mp-tag dom multi">多模态</span>');
    }
    tags.push('<span class="mp-tag">' + models.length + ' 个模型</span>');
    if (!p.enabled) tags.push('<span class="mp-tag bad">已停用</span>');
    var lastTest = state.testResults[p.id];
    if (lastTest) {
      tags.push('<span class="mp-tag ' + (lastTest.ok ? 'ok' : 'bad') + '">上次测'
        + (lastTest.ok ? '通' : '不通') + ' ' + esc(lastTest.at || '')
        + (lastTest.latency_ms ? ' · ' + lastTest.latency_ms + 'ms' : '') + '</span>');
    }
    var stale = staleModels(p);
    if (stale.length) tags.push('<span class="mp-tag bad">失效模型 ' + stale.length + ' 个</span>');

    var catalog = p.catalog || {};
    var source = catalog.source || '';
    if (source) {
      var cls = source === 'remote' ? 'ok' : (source === 'none' ? 'bad' : 'warn');
      tags.push('<span class="mp-tag ' + cls + '">' +
        esc(SOURCE_LABEL[source] || source) + '</span>');
    }

    var body = '';
    if (open) {
      var authText = auth.mode === 'none' ? '不需要认证'
        : (auth.mode === 'query'
          ? '查询参数 ' + (auth.query || 'api_key')
          : (auth.header || 'Authorization') + '：' + (auth.prefix || '') + '‹Key›');
      body = '<div class="mp-card-body">' +
        '<div class="mp-kv"><span>根地址</span><code>' + esc(p.base || '（未填）') + '</code></div>' +
        '<div class="mp-kv"><span>认证</span><code>' + esc(authText) + '</code></div>' +
        (auth.env ? '<div class="mp-kv"><span>环境变量</span><code>' + esc(auth.env) +
          '</code><span class="mp-hint">优先于本地密钥文件</span></div>' : '') +
        (Object.keys(p.headers || {}).length
          ? '<div class="mp-kv"><span>固定头</span><code>' + esc(JSON.stringify(p.headers)) + '</code></div>'
          : '') +
        (p.notes ? '<div class="mp-kv"><span>备注</span><code>' + esc(p.notes) + '</code></div>' : '') +
        (catalog.warning ? '<p class="mp-note">' + esc(catalog.warning) + '</p>' : '') +
        testPanel(p) +
        stalePanel(p, stale) +
        adoptPanel(p) +
        keyPanel(p) +
        modelsPanel(p, models) +
        '</div>';
    }

    return '<div class="mp-card' + (p.enabled ? '' : ' is-off') + '" data-card="' + esc(p.id) + '">' +
      '<div class="mp-card-head">' +
        '<div class="mp-title"><b>' + esc(p.label || p.id) + '</b><code>' + esc(p.id) + '</code></div>' +
        '<div class="mp-tags">' + tags.join('') + '</div>' +
        '<div class="mp-acts">' +
          '<button class="btn ghost" type="button" data-act="toggle" data-id="' + esc(p.id) + '">' +
            (open ? '收起' : '展开') + '</button>' +
          '<button class="btn ghost" type="button" data-act="key" data-id="' + esc(p.id) + '">设置 Key</button>' +
          '<button class="btn ghost" type="button" data-act="test" data-id="' + esc(p.id) + '">测连接</button>' +
          '<button class="btn ghost" type="button" data-act="catalog" data-id="' + esc(p.id) + '">拉目录</button>' +
          '<button class="btn ghost" type="button" data-act="copy" data-id="' + esc(p.id) + '">复制</button>' +
          '<button class="btn ghost" type="button" data-act="p-toggle" data-id="' + esc(p.id) + '">' +
            (p.enabled ? '停用' : '启用') + '</button>' +
          '<button class="btn ghost" type="button" data-act="export" data-id="' + esc(p.id) + '">导出插件</button>' +
          '<button class="btn ghost" type="button" data-act="edit" data-id="' + esc(p.id) + '">编辑</button>' +
          '<button class="btn ghost danger" type="button" data-act="del" data-id="' + esc(p.id) + '">删除</button>' +
        '</div>' +
      '</div>' + body + '</div>';
  }

  function testPanel(p) {
    var r = state.testResults[p.id];
    if (!r || !r.stages) return '';
    return '<div class="mp-stages"><b>连接测试（' + esc(r.at || '') + '）</b>'
      + r.stages.map(function (st) {
        var mark = st[1] === null ? '○' : st[1] ? '✓' : '✗';
        var cls = st[1] === null ? 'is-wait' : st[1] ? 'is-ok' : 'is-bad';
        return '<div class="mp-stage ' + cls + '"><i>' + mark + '</i><b>' + esc(st[0])
          + '</b><span>' + esc(st[2]) + '</span></div>';
      }).join('') + '</div>';
  }
  function stalePanel(p, stale) {
    if (!stale.length) return '';
    return '<div class="mp-stale"><b>目录里已消失 ' + stale.length + ' 个模型</b>'
      + '<span>' + stale.map(function (m) { return esc(m.label || m.name); }).join('、')
      + '——厂商目录刷新后已无此型号，继续用大概率报错。</span>'
      + '<span class="mp-adopt-acts">'
      + '<button class="btn ghost" type="button" data-act="stale-off" data-id="' + esc(p.id) + '">一键停用失效</button>'
      + '<button class="btn ghost danger" type="button" data-act="stale-del" data-id="' + esc(p.id) + '">一键删除失效</button>'
      + '</span></div>';
  }

  /* 目录行：优先后端给的富条目（说明 / 起价 / 推荐），没拉到时退回裸名。
     裸名也能用——只是没有说明，勾选手感与以前一致。 */
  function adoptRows(p) {
    var rows = state.entries[p.id];
    if (rows && rows.length) return rows;
    return ((p.catalog && p.catalog.models) || []).map(function (name) {
      return { name: String(name) };
    });
  }

  /* 展开连接时拉一次条目：说明与推荐由后端按插件声明算，前端不再自己猜。 */
  async function loadEntries(id) {
    if (state.entries[id] || state.entriesBusy[id]) return;
    state.entriesBusy[id] = true;
    try {
      var r = await api(API + '/' + encodeURIComponent(id) + '/catalog/entries', 'GET');
      state.entries[id] = r.entries || [];
      if (state.open[id]) renderList();
    } catch (e) {
      /* 条目拉不到不该挡住勾选：退回裸名列表，用户照样能导入。 */
      state.entries[id] = [];
    } finally {
      delete state.entriesBusy[id];
    }
  }

  /* 目录里哪些型号被勾上了。
     默认只勾后端标的 `suggested`（每种产物按价格取前几条，见 catalog_rank）；
     没有建议项时退回「全选未导入」，保留原来一键添加的手感。用户取消勾选后
     按他改的来。条目还没到手时先不定默认（返回空），等条目回来再勾——否则会
     先按裸名把「全部」定下来，建议就永远勾不上了。
     目录刷新后型号可能变，已不在目录里的名字就地丢掉，不会拿幽灵名字去请求。 */
  function adoptPicked(p, pending, rows) {
    var loaded = Object.prototype.hasOwnProperty.call(state.entries, p.id);
    if (!state.adoptPicked[p.id]) {
      if (!loaded && pending.length) return [];
      var rec = (rows || []).filter(function (row) {
        return row.suggested && !row.has;
      }).map(function (row) { return row.name; });
      state.adoptPicked[p.id] = (rec.length ? rec : pending).slice();
      return state.adoptPicked[p.id];
    }
    state.adoptPicked[p.id] = state.adoptPicked[p.id].filter(function (name) {
      return pending.indexOf(name) >= 0;
    });
    return state.adoptPicked[p.id];
  }

  /* 从 DOM 回读勾选并刷新按钮文案。**不重渲染**——重渲染会把用户刚点的
     复选框连状态一起丢掉（4.59 在向导型号行上踩过同一个坑）。 */
  function syncAdopt(pid) {
    var host = document.querySelector('[data-adopt-card="' + pid + '"]');
    if (!host) return [];
    var boxes = Array.prototype.slice.call(host.querySelectorAll('.mp-adopt-pick'));
    var names = boxes.filter(function (el) { return el.checked; })
      .map(function (el) { return el.getAttribute('data-adopt-name'); });
    state.adoptPicked[pid] = names;
    var left = boxes.filter(function (el) { return !el.disabled; }).length;
    var visBoxes = boxes.filter(function (el) {
      var row = el.closest('.mp-adopt-row'); return row && !row.hidden;
    });
    var visLeft = visBoxes.filter(function (el) { return !el.disabled; }).length;
    var cnt = host.querySelector('.mp-adopt-count');
    if (cnt) cnt.textContent = left
      ? ('未导入 ' + left + ' 个 · 当前筛选可见 ' + visBoxes.length + ' 个') : '已全部添加';
    var btn = host.querySelector('[data-act="adopt"]');
    if (btn) {
      btn.textContent = names.length ? ('导入选中 ' + names.length + ' 个') : '导入选中';
      btn.disabled = !names.length;
    }
    var all = host.querySelector('[data-act="adopt-all"]');
    if (all) all.disabled = !visLeft || visBoxes.every(function (el) {
      return el.disabled || el.checked; });
    var none = host.querySelector('[data-act="adopt-none"]');
    if (none) none.disabled = !visBoxes.some(function (el) { return el.checked; });
    return names;
  }

  /* 目录行 HTML：说明 / 推荐 / 起价标签统一在这里拼。`rest` 行是没声明用途的
     裸名，默认折叠（`data-rest="1"`），搜索或点「展开」才显示。 */
  function adoptRow(item, picked, af, rest, showRest) {
    var has = item.has;
    var on = !has && picked.indexOf(item.name) >= 0;
    var tags = '';
    if (item.capability) tags += '<span class="mp-tag dom">'
      + esc(domainLabel(item.capability)) + '</span>';
    if (item.recommended && !has) tags += '<span class="mp-tag ok">推荐</span>';
    tags += '<span class="mp-tag">' + esc(priceText(item)) + '</span>';
    if (ctxText(item.context_window)) tags += '<span class="mp-tag">上下文 '
      + esc(ctxText(item.context_window)) + '</span>';
    if (has) tags += '<span class="mp-tag">已添加</span>';
    var searchText = [item.name, item.label, item.description, item.family,
      (item.aliases || []).join(' '),
      item.capability ? domainLabel(item.capability) : ''].join(' ').toLowerCase();
    var visible = (!af.cap || (af.cap === 'other'
        ? ['text','image','video','audio','multimodal'].indexOf(item.capability) < 0
        : item.capability === af.cap))
      && (!af.q || af.q.split(/\s+/).filter(Boolean).every(function (w) {
        return searchText.indexOf(w) >= 0; }))
      && (!rest || showRest);
    return '<label class="mp-adopt-row' + (has ? ' is-has' : '') + '"'
      + (rest ? ' data-rest="1"' : '')
      + ' data-cap="' + esc(item.capability) + '" data-search="' + esc(searchText) + '"'
      + (visible ? '' : ' hidden') + '>' +
      '<input class="mp-adopt-pick" type="checkbox" data-adopt-name="' + esc(item.name) + '"' +
        (on ? ' checked' : '') + (has ? ' disabled' : '') + '>' +
      '<span class="mp-adopt-main">' +
        '<code>' + esc(item.name) + '</code>' +
        (item.label && item.label !== item.name
          ? '<span class="mp-adopt-desc">' + esc(item.label) + '</span>' : '') +
        (item.description
          ? '<span class="mp-adopt-desc" title="' + esc(item.description) + '">' +
            esc(item.description) + '</span>'
          : '') +
      '</span>' +
      '<span class="mp-adopt-tags">' + tags + '</span>' +
      '</label>';
  }

  function adoptPanel(p) {
    var rows = adoptRows(p);
    if (!rows.length) return '';
    var mine = {};
    (state.models || []).forEach(function (m) {
      if (m.provider === p.id) mine[String(m.name || m.id).toLowerCase()] = m.id;
    });
    var items = rows.map(function (row) {
      var name = row.name;
      return {
        name: name, label: row.label || name, description: row.description || '',
        price: row.price || '', capability: row.capability || '',
        context_window: row.context_window || row.context_length || 0,
        aliases: row.aliases || [], family: row.family || '',
        recommended: !!row.recommended, declared: !!row.declared,
        suggested: !!row.suggested, has: !!mine[String(name).toLowerCase()]
      };
    });
    var af = state.adoptFilter[p.id] || { cap: '', q: '' };
    var pending = items.filter(function (item) { return !item.has; })
      .map(function (item) { return item.name; });
    var added = items.length - pending.length;
    var picked = adoptPicked(p, pending, items);
    /* 侧重：声明过用途 / 被推荐 / 已添加的放上面，其余只有目录名的裸名折叠在末尾。
       四五百个型号平铺时「推荐」标签根本看不出重点；一家一个声明都没有时
       （通用中转 / 小厂）没有重点可言，照旧全列，不假装有侧重。 */
    var focus = items.filter(function (it) {
      return it.declared || it.recommended || it.has;
    });
    var rest = items.filter(function (it) {
      return !(it.declared || it.recommended || it.has);
    });
    if (!focus.length) { focus = items; rest = []; }
    var openMore = !!state.adoptMore[p.id];
    var showRest = !!(af.q || af.cap) || openMore;
    var html = focus.map(function (item) {
      return adoptRow(item, picked, af, false, showRest);
    }).join('');
    if (rest.length) {
      html += '<div class="mp-adopt-more">'
        + '<button class="btn ghost" type="button" data-act="adopt-more" data-id="' + esc(p.id) +
          '" data-rest-n="' + rest.length + '">'
        + (openMore ? '收起' : '展开') + '其余 ' + rest.length + ' 个未声明用途的型号</button>'
        + '<span class="mp-hint">上面 ' + focus.length + ' 个有用途说明、被推荐或已添加；'
        + '这几个只有目录名，搜索或按类型筛选时会展开。</span></div>'
        + rest.map(function (item) {
          return adoptRow(item, picked, af, true, showRest);
        }).join('');
    }
    return '<div class="mp-adopt" data-adopt-card="' + esc(p.id) + '">' +
      '<div class="mp-adopt-head"><b>厂商目录：' + items.length + ' 个型号</b>' +
        '<span class="mp-adopt-count">' +
          (pending.length ? '未导入 ' + pending.length + ' 个' : '已全部添加') + '</span>' +
        '<span class="mp-adopt-acts">' +
          (pending.length
            ? '<button class="btn ghost" type="button" data-act="adopt-all" data-id="' + esc(p.id) + '">' +
                '全选当前筛选</button>' +
              '<button class="btn ghost" type="button" data-act="adopt-none" data-id="' + esc(p.id) + '">' +
                '取消当前筛选</button>' +
              '<button class="btn primary" type="button" data-act="adopt" data-id="' + esc(p.id) + '"' +
                (picked.length ? '' : ' disabled') + '>' +
                (picked.length ? '导入选中 ' + picked.length + ' 个' : '导入选中') + '</button>'
            : '<span class="mp-tag ok">已全部添加</span>') +
        '</span>' +
      '</div>' +
      '<p class="mp-hint">按「低价优先、同价看档位」排好序；默认勾了推荐的低价型号，' +
        '没有可推荐的会全选未导入。有用途说明、被推荐或已添加的排在前面，' +
        '未声明用途的收在末尾。' +
        (added ? ' 已加的 ' + added + ' 个会自动跳过。' : '') + '</p>' +
      /* 搜索框常显 + 能力筛选（含未分类兜底），搜索含别名/说明/能力中文名；
         只切显隐，不动勾选；全选只选可见行。 */
      '<div class="mp-adopt-find">' +
        '<input class="mp-adopt-q" data-adopt-q="' + esc(p.id) + '" value="' + esc(af.q || '') + '"' +
          ' placeholder="搜型号 / 别名 / 说明（共 ' + items.length + ' 个）…">' +
        '<span class="mp-adopt-caps">' +
        [['', '全部'], ['text', '对话'], ['image', '图片'], ['video', '视频'],
         ['audio', '音频'], ['other', '未分类']].map(function (c) {
          var n = c[0] === '' ? items.length : items.filter(function (it) {
            return c[0] === 'other'
              ? ['text','image','video','audio','multimodal'].indexOf(it.capability) < 0
              : it.capability === c[0];
          }).length;
          return '<button type="button" class="mp-chip' + (af.cap === c[0] ? ' on' : '')
            + '" data-adopt-cap="' + c[0] + '" data-id="' + esc(p.id) + '">'
            + c[1] + '<i>' + n + '</i></button>';
        }).join('') + '</span></div>' +
      (pending.length ? '<div class="mp-adopt-list">' + html + '</div>' : '') +
      '</div>';
  }

  function applyAdoptFilter(pid) {
    var host = document.querySelector('[data-adopt-card="' + pid + '"]');
    if (!host) return;
    var af = state.adoptFilter[pid] || { cap: '', q: '' };
    var showRest = !!(af.q || af.cap) || !!state.adoptMore[pid];
    Array.prototype.forEach.call(host.querySelectorAll('.mp-adopt-row'), function (row) {
      var cap = row.getAttribute('data-cap') || '';
      var capOk = !af.cap || (af.cap === 'other'
        ? ['text','image','video','audio','multimodal'].indexOf(cap) < 0 : cap === af.cap);
      var hay = row.getAttribute('data-search') || '';
      var qOk = !af.q || af.q.split(/\s+/).filter(Boolean).every(function (w) {
        return hay.indexOf(w) >= 0; });
      var restOk = row.getAttribute('data-rest') !== '1' || showRest;
      row.hidden = !(capOk && qOk && restOk);
    });
    Array.prototype.forEach.call(host.querySelectorAll('[data-adopt-cap]'), function (el) {
      el.classList.toggle('on', el.getAttribute('data-adopt-cap') === af.cap);
    });
    var moreBtn = host.querySelector('[data-act="adopt-more"]');
    if (moreBtn) moreBtn.textContent = (state.adoptMore[pid] ? '收起' : '展开')
      + '其余 ' + moreBtn.getAttribute('data-rest-n') + ' 个未声明用途的型号';
    syncAdopt(pid);
  }

  function keyPanel(p) {
    if (state.keyFor !== p.id) return '';
    return '<div class="mp-form" style="margin:12px 0 0">' +
      '<h3>设置 ' + esc(p.label || p.id) + ' 的 Key</h3>' +
      '<div class="mp-field"><label>API Key（留空＝不改；只写不读，保存后只回显末四位）</label>' +
        '<input id="mpKeyValue" type="password" autocomplete="new-password" placeholder="粘贴 Key"></div>' +
      '<div class="mp-form-acts">' +
        '<button class="btn primary" type="button" data-act="key-save" data-id="' + esc(p.id) + '">保存</button>' +
        (p.has_key
          ? '<button class="btn ghost danger" type="button" data-act="key-clear" data-id="' + esc(p.id) + '">清除 Key</button>'
          : '') +
        '<button class="btn ghost" type="button" data-act="key-cancel">取消</button>' +
        '<span class="mp-hint">Key 落到本机 data/secrets/ 下的独立文件（0600），配置文件里只留引用。</span>' +
      '</div></div>';
  }

  /* 动作徽标要说清「这句话从哪来」：用户写的、厂商插件按文档声明的、内置画像给的、
     按契约推断的、按能力推导的。混成一个「已声明」会让排查时无从下手——
     推出来的值和核对过的值不该长得一样。 */
  var OPS_SOURCE = {
    plugin: { suffix: ' ·按文档', cls: '', title: '来自厂商插件声明，按厂商文档的模式与参考图上限核对' },
    profile: { suffix: ' ·内置', cls: '', title: '来自内置能力画像（workflows/_spec/capability_profiles.json），已核对' },
    contract: { suffix: ' ·按契约', cls: ' warn', title: '按工作流契约暴露的标准变量推断，没人核对过；点「协议」可以改成明确动作' },
    derived: { suffix: ' ·推导', cls: ' warn', title: '按「能力」分类推导，没经过声明；点「协议」可以改成明确的动作' },
    user: { suffix: '', cls: '', title: '已声明' }
  };

  /* 动作名 → 中文：词表（后端 /vocab 的 types）是唯一来源，拿不到才退回原始 op 名。
     卡片上直接印 `image.t2i` 等于让人背枚举（2026-12-10 截图里就是这样）。 */
  function opLabel(name) {
    var list = typeList();
    for (var i = 0; i < list.length; i++) if (list[i].op === name) return list[i].label;
    return name;
  }

  function opsTag(m) {
    var ops = m.ops || [];
    if (!ops.length) return '';
    var meta = OPS_SOURCE[m.ops_source || (m.ops_declared === false ? 'derived' : 'user')] || OPS_SOURCE.user;
    var text = (m.ops_label && m.ops_label.length ? m.ops_label : ops.map(opLabel)).join(' / ');
    return '<span class="mp-tag' + meta.cls + '" title="' + esc(meta.title) + '">' +
      esc(text) + esc(meta.suffix) + '</span>';
  }

  /* 参考素材上限：同一批「参考生图 / 参考生视频」型号之间唯一真实的差别。
     不显示它，用户只能靠试错知道「这家能挂 3 张还是 10 张」。三类分开数：
     视频型号常常是「9 张图 + 3 段视频 + 3 条音频」，只写一个总张数会把后两样藏掉。 */
  function refLimitTag(m) {
    var caps = m.capabilities || {};
    var parts = [];
    var img = Number(caps.maxImageReferences || 0);
    var vid = Number(caps.maxVideoReferences || 0);
    var aud = Number(caps.maxAudioReferences || 0);
    if (img > 0) parts.push(img + ' 张');
    if (vid > 0) parts.push(vid + ' 视频');
    if (aud > 0) parts.push(aud + ' 音频');
    if (!parts.length) return '';
    return '<span class="mp-tag io" title="参考素材上限（厂商文档给的张数）">参考 ≤' +
      parts.join(' · ') + '</span>';
  }

  /* 窗口的显示口径：128000 → 128K。只显示用户/目录填过的值；没填就交给后端
     按模型名识别（`agent_context`），界面上不编一个数字出来。 */
  function ctxText(tokens) {
    var n = Number(tokens || 0);
    if (n <= 0) return '';
    if (n >= 1000000) return (Math.round(n / 100000) / 10) + 'M';
    if (n >= 1000) return Math.round(n / 1000) + 'K';
    return String(n);
  }

  function modelRow(m, staleIds) {
    var mode = ((m.protocol || {}).response || {}).mode || '';
    /* 矛盾徽标去掉：图片/视频模型挂原始枚举 text 只会让人懵；其余模式中文化。 */
    var MODE_ZH = { async: '异步任务', sync: '同步返回', stream: '流式返回',
      text: '文本返回', poll: '轮询取结果' };
    var modeZh = MODE_ZH[mode] || '';
    if (mode === 'text' && (m.kinds || []).some(function (k) { return k !== 'text'; })) modeZh = '';
    var isStale = !!(staleIds && staleIds[m.id]);
    /* 对话模型的能力说的是「能看懂什么」（文本 / 看图 / 听音），生成模型说的是
       「能产出什么」。同一个徽标位，两边的解读不同——所以取哪一份标注要看用途，
       不能一律显示产物：助手模型显示成「文字」会把「能看图」藏起来。 */
    var chatOnly = usesOfModel(m).indexOf('generate') < 0;
    var labels = chatOnly
      ? ((m.domains_label || []).length ? m.domains_label : (m.kinds_label || []))
      : (m.kinds_label || []);
    var kinds = labels.length ? labels.join(' · ') : '';
    return '<div class="mp-model' + (isStale ? ' is-stale' : '') + '">' +
      '<div class="mp-model-main"><b>' + esc(m.label || m.name) + '</b>' +
        '<small>' + esc(m.id) + '</small></div>' +
      (kinds ? '<span class="mp-tag dom" title="' +
        (chatOnly ? '能理解：文本 / 图片 / 音频' : '能产出：文本 / 图片 / 音频 / 视频') + '">' +
        esc(kinds) + '</span>' : '') +
      /* 有动作清单时不再单独印「文→图」：动作中文名（文生图 / 图生图 / 参考生图）
         已经把输入讲得更准，两个徽标并排只是重复。没声明动作时才拿它兜底。 */
      (!(m.ops || []).length && m.io_label
        ? '<span class="mp-tag io" title="吃什么素材 → 出什么产物">' + esc(m.io_label) + '</span>'
        : '') +
      (ctxText(m.context_window)
        ? '<span class="mp-tag" title="上下文窗口（token）：AI 助手按它算读多少字">上下文 ' +
          esc(ctxText(m.context_window)) + '</span>' : '') +
      ((m.ops || []).length ? opsTag(m) : '') +
      refLimitTag(m) +
      (modeZh ? '<span class="mp-tag">' + esc(modeZh) + '</span>' : '') +
      '<span class="mp-tag" title="价格口径与添加时一致，实际以厂商账单为准">'
        + esc(priceText(m)) + '</span>' +
      (isStale ? '<span class="mp-tag bad" title="厂商目录刷新后已无此型号">失效 · 目录已无</span>' : '') +
      (m.enabled === false ? '<span class="mp-tag bad">停用</span>' : '') +
      (isDefault(m) ? '<span class="mp-tag ok">默认' +
        esc((DEFAULT_SLOTS.filter(function (x) { return x[0] === modelSlot(m); })[0] || [])[1] || '')
        + '模型</span>' : '') +
      '<div class="mp-acts">' +
        '<button class="btn ghost" type="button" data-act="m-default" data-id="' + esc(m.id) + '">'
          + (isDefault(m) ? '取消默认' : '设为默认') + '</button>' +
        '<button class="btn ghost" type="button" data-act="m-toggle" data-id="' + esc(m.id) + '">'
          + (m.enabled === false ? '启用' : '停用') + '</button>' +
        '<button class="btn ghost" type="button" data-act="m-edit" data-id="' + esc(m.id) + '">协议</button>' +
        '<button class="btn ghost danger" type="button" data-act="m-del" data-id="' + esc(m.id) + '">删除</button>' +
      '</div></div>';
  }

  function usesOfModel(m) {
    var uses = (m && m.uses) || [];
    return uses.length ? uses : ['generate'];
  }

  /* 模型清单按**用途**分两块：AI 助手（对话）与画布生成（节点）。
     这两块是被两段代码分别消费的（助手模型下拉 / 画布节点菜单），混在一张
     列表里只能靠人肉分辨「这个会不会出现在生图菜单」——2026-11-26 用户口径：
     两块必须分开摆，各自的解读也不一样（助手看上下文，生成看产物）。 */
  function modelsPanel(p, models) {
    var groups = useList().map(function (use) {
      return { use: use, rows: models.filter(function (m) {
        return usesOfModel(m).indexOf(use.id) >= 0;
      }) };
    });
    /* 词表没读到时也别把模型藏起来：退回一块「全部」。 */
    if (!groups.length) groups = [{ use: { id: '', label: '模型', short: '全部' }, rows: models }];
    var body = groups.map(function (group) {
      var head = '<div class="mp-models-head"><b>' + esc(group.use.label) + '（' +
        group.rows.length + '）</b>' +
        (group.use.note ? '<span class="mp-hint">' + esc(group.use.note) + '</span>' : '') +
        '<button class="btn ghost" type="button" data-act="m-new" data-id="' + esc(p.id) +
          '" data-use="' + esc(group.use.id) + '">＋ 添加</button></div>';
      var staleIds = {};
      staleModels(p).forEach(function (m) { staleIds[m.id] = true; });
      var rows = group.rows.map(function (m) { return modelRow(m, staleIds); }).join('');
      if (!rows) {
        rows = '<div class="mp-empty">' + (group.use.id === 'chat'
          ? '还没有对话模型。助手模型下拉只列这一块，生图 / 生视频模型不会出现在那里。'
          : '还没有生成模型。画布节点菜单只列这一块。') + '</div>';
      }
      return '<div class="mp-models-group" data-use="' + esc(group.use.id) + '">' +
        head + '<div class="mp-models">' + rows + '</div></div>';
    }).join('');

    return '<div class="mp-models-head"><b>模型（' + models.length + '）</b>' +
      '<span class="mp-hint">按用途分两块：AI 助手用「对话」那一块，画布节点用「生成」那一块。</span>' +
      '</div>' + body;
  }

  /* ------------------------------------------------------------ 连接表单 */

  function renderForm() {
    var host = $('mpForm');
    if (state.providerForm) host.innerHTML = providerFormHtml();
    else if (state.modelForm) host.innerHTML = modelFormHtml();
    else host.innerHTML = '';
    state.formBase = formSnapshot();
  }

  function authSelect(mode) {
    var opts = [['header', '请求头（最常见）'], ['query', '查询参数'], ['none', '不需要认证']];
    return opts.map(function (o) {
      return '<option value="' + o[0] + '"' + (mode === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
    }).join('');
  }

  /* 领域勾选块：连接与模型共用。selected 是当前已勾的 id 数组。
     用 button 而不是 checkbox：这套页面的表单全是 .btn 风格，原生复选框在深色下
     对比度不够，还要另配一套样式。 */
  function domainChips(selected) {
    return domainList().map(function (item) {
      var on = (selected || []).indexOf(item.id) >= 0;
      return '<button type="button" class="mp-chip' + (on ? ' on' : '') +
        '" data-pick-domain="' + esc(item.id) + '" title="' + esc(item.note || '') + '">' +
        esc(item.label) + '</button>';
    }).join('');
  }

  /* 用途勾选块：对话（AI 助手）与生成（画布 / 应用）。两块清单本来就是分开消费的，
     这里只是把「凭什么进哪一栏」摆到用户眼前。词表来自 /vocab 的 uses：
     前端不再抄一份——加第三种用途时要能只改后端一处。 */
  function useList() { return (state.vocab.uses || []); }

  function useChips(selected) {
    return useList().map(function (item) {
      var on = (selected || []).indexOf(item.id) >= 0;
      return '<button type="button" class="mp-chip' + (on ? ' on' : '') +
        '" data-pick-use="' + esc(item.id) + '" title="' + esc(item.note) + '">' +
        esc(item.label) + '</button>';
    }).join('');
  }

  /* 能力勾选块：勾选清单随「用途」联动——助手只能勾文本/图片/音频（图片＝能看图，
     音频＝能听音），生成勾的是产物。词表来自 /vocab 的 standard，前端不另存一份。 */
  function standardUses() {
    var std = ((state.vocab.domains || {}).standard || {}).uses || [];
    return std.length ? std : useList();
  }

  function kindsForUses(uses) {
    var picked = uses && uses.length ? uses : ['generate'];
    var out = [];
    standardUses().forEach(function (item) {
      if (picked.indexOf(item.id) < 0) return;
      (item.kinds || []).forEach(function (id) { if (out.indexOf(id) < 0) out.push(id); });
    });
    // 固定按「文本 → 图片 → 音频 → 视频」的展示顺序，勾选换用途时位置不跳
    return ['text', 'image', 'audio', 'video'].filter(function (id) {
      return out.indexOf(id) >= 0;
    });
  }

  function kindChips(selected, uses) {
    return kindsForUses(uses).map(function (id) {
      var on = (selected || []).indexOf(id) >= 0;
      return '<button type="button" class="mp-chip' + (on ? ' on' : '') +
        '" data-pick-kind="' + esc(id) + '">' + esc(domainLabel(id)) + '</button>';
    }).join('');
  }

  function kindHint(uses) {
    var picked = uses && uses.length ? uses : ['generate'];
    var notes = standardUses().filter(function (item) {
      return picked.indexOf(item.id) >= 0;
    }).map(function (item) { return item.note; });
    return notes.join('；') || '先选用途，能力清单跟着用途变。';
  }

  /* 可调用类型：按领域分组，一个模型可以横跨多组（多模态）。
     与后端 ops 是同一份定义（/vocab 的 domains.types），这里不维护第二张表。 */
  function typeChips(selected) {
    var groups = (state.vocab.domains || {}).groups || [];
    if (!groups.length) return '<span class="mp-hint">词表没读到，可先保存，稍后回来补类型。</span>';
    return groups.map(function (group) {
      if (!group.types || !group.types.length) return '';
      return '<div class="mp-type-row"><b>' + esc(group.label) + '</b>' +
        group.types.map(function (type) {
          var on = (selected || []).indexOf(type.op) >= 0;
          var io = (type.inputs || []).map(function (key) {
            return key === 'text' ? '文' : key === 'image' ? '图' : key === 'video' ? '视' : '音';
          }).join('＋');
          return '<button type="button" class="mp-chip' + (on ? ' on' : '') +
            '" data-pick-type="' + esc(type.op) + '" title="' + esc(type.op) + '">' +
            esc(type.label) + '<i>' + esc(io) + '</i></button>';
        }).join('') + '</div>';
    }).join('');
  }

  function providerFormHtml() {
    var f = state.providerForm;
    var row = f.row || {};
    var auth = row.auth || { mode: 'header', header: 'Authorization', prefix: 'Bearer ' };
    var isEdit = f.mode === 'edit';
    var policyOpts = state.policies.map(function (p) {
      return '<option value="' + esc(p.id) + '"' +
        (row.policy_id === p.id ? ' selected' : '') + '>' + esc(p.label) + '</option>';
    }).join('');
    var hint = (policyOf(row.policy_id) || {}).label || '';

    return '<div class="mp-form" id="mpProviderForm">' +
      '<h3>' + (isEdit ? '编辑连接' : '新建连接') + '</h3>' +
      '<div class="mp-field-row">' +
        '<div class="mp-field"><label>显示名</label>' +
          '<input id="mpLabel" value="' + esc(row.label || '') + '" placeholder="例如：某某云"></div>' +
        '<div class="mp-field"><label>连接 id（英文，留空按显示名生成）</label>' +
          '<input id="mpId" value="' + esc(row.id || '') + '" placeholder="例如：foo-cloud"' +
          (isEdit ? ' disabled' : '') + '></div>' +
      '</div>' +
      '<div class="mp-field"><label>API 根地址</label>' +
        '<input id="mpBase" placeholder="https://api.foo.com" value="' + esc(row.base || '') + '"></div>' +
      '<div class="mp-field"><label>覆盖领域（可多选；勾两个以上就算多模态厂商）</label>' +
        '<div class="mp-chips" id="mpDomainsPick">' + domainChips(row.domains || []) + '</div>' +
        '<span class="mp-hint">领域决定这条连接被哪些入口看见：画布按领域筛模型，' +
          '应用按领域挑厂商。留空不勾＝按它下面的模型自动汇总。</span></div>' +
      '<div class="mp-field"><label>接线策略（决定目录怎么拉、换 Key 会不会作废旧目录、能不能进对话）</label>' +
        '<select id="mpPolicy">' + policyOpts + '</select>' +
        '<span class="mp-hint" id="mpPolicyHint">' + esc(hint) + '</span></div>' +
      '<div class="mp-field-row-3">' +
        '<div class="mp-field"><label>认证方式</label>' +
          '<select id="mpAuthMode">' + authSelect(auth.mode || 'header') + '</select></div>' +
        '<div class="mp-field" id="mpHeaderField"><label>请求头名</label>' +
          '<input id="mpAuthHeader" value="' + esc(auth.header || 'Authorization') + '"></div>' +
        '<div class="mp-field"><label>前缀（Key 前面那一段）</label>' +
          '<input id="mpAuthPrefix" value="' + esc(auth.prefix == null ? 'Bearer ' : auth.prefix) + '"></div>' +
      '</div>' +
      '<div class="mp-field-row">' +
        '<div class="mp-field" id="mpQueryField"><label>查询参数名（认证方式选「查询参数」时才用）</label>' +
          '<input id="mpAuthQuery" value="' + esc(auth.query || 'api_key') + '"></div>' +
        '<div class="mp-field"><label>读哪个环境变量（可选，配了就不用往界面里贴 Key）</label>' +
          '<input id="mpAuthEnv" value="' + esc(auth.env || '') + '" placeholder="例如 FOO_API_KEY"></div>' +
      '</div>' +
      '<div class="mp-field"><label>备注（可选）</label>' +
        '<input id="mpNotes" value="' + esc(row.notes || '') + '" placeholder="例如：走代理、限流 10 次/分"></div>' +
      '<label class="mp-check"><input type="checkbox" id="mpEnabled"' +
        (row.enabled === false ? '' : ' checked') + '> 启用这条连接</label>' +
      '<div class="mp-form-acts">' +
        '<button class="btn primary" type="button" data-act="p-save">' +
          (isEdit ? '保存' : '创建') + '</button>' +
        '<button class="btn ghost" type="button" data-act="p-cancel">取消</button>' +
        '<span class="mp-hint">创建后先「测连接」再「拉目录」，最后才加模型——顺序反了会在目录为空时以为配置错了。</span>' +
      '</div></div>';
  }

  function modelFormHtml() {
    var f = state.modelForm;
    var row = f.row || {};
    var isEdit = f.mode === 'edit';
    var proto = row.protocol || {};
    var bills = state.vocab.billings.length ? state.vocab.billings : ['free', 'credits', 'unknown'];

    /* 用途/能力：新加的模型从「这一组里点＋」进来，默认就落在那一组；
       编辑时按已存的声明回显。能力没声明就按主产物回显，不凭空补。 */
    var usesNow = (row.uses && row.uses.length) ? row.uses : (f.use ? [f.use] : ['generate']);
    var kindsNow = (row.kinds && row.kinds.length) ? row.kinds
      : ((row.capability && row.capability !== 'multimodal') ? [row.capability] : []);
    /* 对话模型的能力勾的是「能看懂什么」，存在 `domains` 里（产物恒为文字）。
       回显时读 domains，否则「能看图」这个声明在编辑态看不见、一保存就被洗掉。 */
    if (usesNow.indexOf('generate') < 0 && (row.domains || []).length) {
      kindsNow = row.domains.slice();
    }
    var billOpts = bills.map(function (b) {
      return '<option value="' + esc(b) + '"' + ((row.billing || 'unknown') === b ? ' selected' : '') + '>' + esc(b) + '</option>';
    }).join('');
    var presetNames = Object.keys(state.presets);
    var presetOpts = presetNames.map(function (n) {
      return '<option value="' + esc(n) + '">' + esc(n) + '</option>';
    }).join('');

    return '<div class="mp-form" id="mpModelForm">' +
      '<h3>' + (isEdit ? '编辑模型协议' : '添加模型') + ' · ' + esc(f.pid) + '</h3>' +
      '<div class="mp-field-row">' +
        '<div class="mp-field"><label>模型名（英文，接口里传的那个；填完下面自动配好）</label>' +
          '<input id="mpName" value="' + esc(row.name || '') + '" placeholder="例如：flux-dev"' +
          (isEdit ? ' disabled' : '') + '></div>' +
        '<div class="mp-field"><label>显示名</label>' +
          '<input id="mpModelLabel" value="' + esc(row.label || '') + '" placeholder="例如：FLUX 开发版"></div>' +
      '</div>' +
      '<div class="mp-field-row">' +
        '<div class="mp-field"><label>计费</label><select id="mpBilling">' + billOpts + '</select></div>' +
        '<div class="mp-field"><label>计费说明（可选）</label>' +
          '<input id="mpCredit" value="' + esc(row.credit_hint || '') + '" placeholder="例如：1 张 0.2 点"></div>' +
      '</div>' +
      /* 上下文窗口：AI 助手的预算按它算（读多少字、留多少历史）。留空＝后端按
         上游目录里给的 context_length 或内置型号表自动识别；自建网关、改名发布
         的模型认不出来，就在这里填官方值——填一次，两份剧本就能一次读完。 */
      '<div class="mp-field-row">' +
        '<div class="mp-field"><label>上下文窗口（token）</label>' +
          '<input id="mpCtxWindow" type="number" min="0" step="1000" value="' +
            (row.context_window || '') + '" placeholder="留空＝自动识别，例如 128000">' +
          '<span class="mp-hint">助手按「窗口 − 输出预留」算这一轮能读多少字：' +
            '128K 的模型能一次吃完两份剧本，填小了就会在中途截断并写明还剩多少。</span></div>' +
        '<div class="mp-field"><label>单次输出上限（token，可选）</label>' +
          '<input id="mpMaxOutput" type="number" min="0" step="1024" value="' +
            (row.max_output || '') + '" placeholder="留空＝按模型默认，例如 8192"></div>' +
      '</div>' +
      /* 两轴标准（2026-11-26）：只问「用途」和「能力」。以前还要再选一个单选的
         「主领域」，它和多选的能力打架时谁也不知道以哪个为准——现在主产物由
         能力清单的第一项推，界面上不再出现第三个分类控件。 */
      '<div class="mp-field"><label>用途（给谁用）</label>' +
        '<div class="mp-chips" id="mpUsesPick">' + useChips(usesNow) + '</div>' +
        '<span class="mp-hint" id="mpUsesHint">勾「AI 助手」＝进助手模型下拉；' +
          '勾「画布生成」＝进画布节点菜单。两处都要用就都勾。</span></div>' +
      '<div class="mp-field"><label>能力（可多选）</label>' +
        '<div class="mp-chips" id="mpKindPick">' + kindChips(kindsNow, usesNow) + '</div>' +
        '<span class="mp-hint" id="mpKindHint">' + esc(kindHint(usesNow)) + '</span></div>' +
      '<div class="mp-field" id="mpOpsField"' +
        (usesNow.indexOf('generate') < 0 ? ' hidden' : '') + '>' +
        '<label>可调用类型（生成用途的细一级；不勾＝按能力推导）</label>' +
        '<div class="mp-chips mp-chips-block" id="mpTypePick">' + typeChips(state.types) + '</div>' +
        '<span class="mp-hint">类型比能力细一级：图片分文生图 / 图生图 / 参考生图，视频分文生 / 图生 / 首尾帧 / 参考生。' +
          '按厂商文档勾齐它真支持的，横跨两个能力的勾选就是「多模态」。对话用途用不到这一块。' +
          '插件按文档预填过一遍，改这里会覆盖它的声明（标记变成「已声明」）。</span></div>' +
      (isEdit ? '' :
        '<details class="mp-adv"><summary>协议与预设（已按同族型号填好，一般不用动）</summary>' +
        '<div class="mp-field"><label>从预设起稿（只填模板，不会发请求）</label>' +
          '<div style="display:flex;gap:8px">' +
            '<select id="mpPreset" style="flex:1">' + presetOpts + '</select>' +
            '<button class="btn ghost" type="button" data-act="p-fill">填入</button>' +
          '</div><span class="mp-hint">预设只覆盖「提交/响应/轮询」骨架，地址路径和字段名还得按厂商文档改。</span></div>') +
      '<div class="mp-proto">' +
        '<div class="mp-proto-head"><b>协议（v2）</b>' +
          '<span class="mp-hint">提交即计费的请求不会重试；只有查询阶段按状态码退避重试。</span></div>' +
        '<div class="mp-field"><label>submit / response / poll 三段声明</label>' +
          '<textarea id="mpProto" rows="16" spellcheck="false">' +
          esc(JSON.stringify(proto, null, 2)) + '</textarea></div>' +
        '<div class="mp-field-row">' +
          '<div class="mp-field"><label>预览用的提示词</label>' +
            '<input id="mpCtxPrompt" value="一只猫"></div>' +
          '<div class="mp-field"><label>预览用的参数（JSON）</label>' +
            '<input id="mpCtxParams" value=\'' + DEFAULT_PARAMS + '\'></div>' +
        '</div>' +
        (isEdit ? '' : '</details>') +
        '<div class="mp-form-acts">' +
          '<button class="btn ghost" type="button" data-act="p-validate">校验协议</button>' +
          '<button class="btn ghost" type="button" data-act="p-preview">本地预览</button>' +
          '<button class="btn primary" type="button" data-act="p-model-save">' +
            (isEdit ? '保存' : '添加') + '</button>' +
          '<button class="btn ghost" type="button" data-act="p-cancel">取消</button>' +
        '</div>' +
        previewHtml() +
      '</div></div>';
  }

  function previewHtml() {
    var pv = state.preview;
    if (!pv) return '';
    var d = pv.data || {};
    if (!d.ok) {
      return '<div class="mp-preview is-bad"><h4>渲染不出请求</h4><pre>' +
        esc(d.reason || '未知原因') + '</pre></div>';
    }
    var req = d.request || {};
    var body = req.json == null ? req.form : req.json;
    return '<div class="mp-preview">' +
      '<h4>这次会发什么（Key 已掩码，未联网）</h4>' +
      '<pre><span class="mp-url">' + esc((req.method || '?') + ' ' + (req.url || '')) + '</span>\n' +
        esc(JSON.stringify(req.headers || {}, null, 2)) + '\n' +
        esc(JSON.stringify(body || {}, null, 2)) + '</pre>' +
      '<h4 style="margin-top:12px">结果从哪里取</h4>' +
      '<pre>' + esc(JSON.stringify(d.response || {}, null, 2)) +
        (Object.keys(d.poll || {}).length ? '\n\n轮询：' + esc(JSON.stringify(d.poll)) : '') + '</pre>' +
      ((d.notes || []).length
        ? '<ul>' + d.notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>'
        : '') +
      '</div>';
  }

  function renderList() {
    var box = $('mpList');
    var rows = state.providers.filter(function (p) {
      return !state.domain || domainsOfProvider(p).indexOf(state.domain) >= 0;
    });
    if (state.providers.length && !rows.length) {
      box.innerHTML = '<div class="mp-empty">这个领域下还没有连接。' +
        '给已有连接勾上领域，或新建一条。</div>';
      return;
    }
    if (!state.providers.length) {
      box.innerHTML = '<div class="mp-empty">还没有任何连接。<br>' +
        '点右上角「新建连接」先挑一家厂商，填个 Key 就能开始；表里没有的厂商走' +
        '「自定义接口」或「手动填写」。「导入旧配置」可以把渠道页里登记过的' +
        '外部 API 服务商搬过来。</div>';
      return;
    }
    box.innerHTML = rows.map(providerCard).join('');
    /* 展开的连接一律补一次富条目：说明与推荐只来自后端，裸名版只是过渡。
       已加载 / 加载中会被 loadEntries 自己挡掉，重复 render 不会重复请求。 */
    rows.forEach(function (p) { if (state.open[p.id]) loadEntries(p.id); });
  }

  /* ------------------------------------------------------------ 动作 */

  function readProviderPayload() {
    var mode = $('mpAuthMode').value;
    return {
      label: $('mpLabel').value.trim(),
      id: $('mpId').value.trim(),
      base: $('mpBase').value.trim(),
      policy_id: $('mpPolicy').value,
      notes: $('mpNotes').value.trim(),
      enabled: $('mpEnabled').checked,
      domains: pickedDomains(),
      auth: {
        mode: mode,
        header: $('mpAuthHeader').value.trim(),
        prefix: $('mpAuthPrefix').value,
        query: $('mpAuthQuery').value.trim(),
        env: $('mpAuthEnv').value.trim()
      }
    };
  }

  function pickedDomains() {
    var host = $('mpDomainsPick');
    if (!host) return [];
    return Array.prototype.slice.call(host.querySelectorAll('.mp-chip.on'))
      .map(function (el) { return el.getAttribute('data-pick-domain'); });
  }

  async function saveProvider() {
    var f = state.providerForm;
    if (!f) return;
    var payload = readProviderPayload();
    if (!payload.base) { toast('先填 API 根地址', true); return; }
    try {
      if (f.mode === 'edit') {
        await api(API + '/' + encodeURIComponent(f.row.id), 'PUT', payload);
        toast('已保存');
      } else {
        await api(API, 'POST', payload);
        toast('已创建。下一步：设置 Key → 测连接 → 拉目录 → 加模型');
      }
      state.providerForm = null;
      await load();
    } catch (err) { toast('保存失败：' + err.message, true); }
  }

  /* 只回写用户可声明的键。摘要里带回来的 `external` / `protocol_v2` 是内部标记，
     回写会把「这是外部模型」写进模型行，下次读出来就变成两份来源各说一套。 */
  var DECLARABLE_CAPS = ['ops', 'roles', 'limits'];

  function declaredCaps(row) {
    var base = row.capabilities || {};
    var out = {};
    DECLARABLE_CAPS.forEach(function (key) {
      if (base[key] !== undefined && base[key] !== null) out[key] = base[key];
    });
    if (state.types.length) out.ops = state.types.slice();
    else delete out.ops;
    return out;
  }

  async function saveModel() {    var f = state.modelForm;
    if (!f) return;
    var text = $('mpProto').value.trim() || '{}';
    var proto;
    try { proto = JSON.parse(text); }
    catch (e) { toast('协议不是合法 JSON：' + e.message, true); return; }
    var uses = pickedUses();
    var kinds = pickedKinds();
    if (!uses.length) { toast('先选用途：给 AI 助手用，还是给画布节点用', true); return; }
    if (!kinds.length) { toast('至少勾一个能力（文本 / 图片 / 音频 / 视频）', true); return; }
    var payload = {
      provider: f.pid,
      name: $('mpName').value.trim(),
      label: $('mpModelLabel').value.trim(),
      // 主产物由能力清单推（第一项），界面上不再有第三个分类控件
      capability: kinds[0],
      kinds: kinds,
      uses: uses,
      // 能处理的模态：助手勾「图片」＝能看图，写进 domains 供视觉判定；
      // 生成用途下它同时是产物，连接按领域筛选也读这份汇总。
      domains: kinds,
      billing: $('mpBilling').value,
      credit_hint: $('mpCredit').value.trim(),
      // 窗口与输出上限：0 表示交给后端自动识别（上游目录 / 内置型号表）。
      context_window: Math.max(0, Number($('mpCtxWindow').value || 0) || 0),
      max_output: Math.max(0, Number($('mpMaxOutput').value || 0) || 0),
      protocol: proto,
      capabilities: declaredCaps(f.row || {})
    };
    if (!payload.name && f.mode !== 'edit') { toast('模型名不能为空', true); return; }
    try {
      if (f.mode === 'edit') {
        await api(API + '/' + encodeURIComponent(f.pid) + '/models/' +
          modelSlug(f.row), 'PUT', payload);
        toast('协议已保存');
      } else {
        await api(API + '/' + encodeURIComponent(f.pid) + '/models', 'POST', payload);
        toast('已添加模型');
      }
      state.modelForm = null;
      state.preview = null;
      await load();
    } catch (err) { toast('保存失败：' + err.message, true); }
  }

  /* 模型表单上的能力勾选（#mpKindPick），与连接的 #mpDomainsPick 分开取：
     同一页有多个勾选块，按容器取才不会把另一块的勾选算进来。 */
  function pickedKinds() {
    var host = $('mpKindPick');
    if (!host) return [];
    return Array.prototype.slice.call(host.querySelectorAll('.mp-chip.on'))
      .map(function (el) { return el.getAttribute('data-pick-kind'); });
  }

  function pickedUses() {
    var host = $('mpUsesPick');
    if (!host) return [];
    return Array.prototype.slice.call(host.querySelectorAll('.mp-chip.on'))
      .map(function (el) { return el.getAttribute('data-pick-use'); });
  }

  /* 旧口径的「按可调用类型反推领域」已删除：能力清单现在由用户直接勾，
     类型只负责细一级的动作（文生图 / 图生图），不再反向决定分类。 */

  function contextPayload() {
    var prompt = ($('mpCtxPrompt') || {}).value || '';
    var raw = ($('mpCtxParams') || {}).value || '{}';
    var params;
    try { params = JSON.parse(raw); }
    catch (e) { throw new Error('预览参数不是合法 JSON：' + e.message); }
    return { prompt: prompt, params: params };
  }

  function protocolPayload() {
    var text = ($('mpProto') || {}).value || '{}';
    try { return JSON.parse(text); }
    catch (e) { throw new Error('协议不是合法 JSON：' + e.message); }
  }

  async function validateProtocol() {
    var f = state.modelForm;
    if (!f) return;
    try {
      var provider = null;
      for (var i = 0; i < state.providers.length; i++) {
        if (state.providers[i].id === f.pid) provider = state.providers[i];
      }
      var res = await api(PROTO + '/validate', 'POST', {
        base: (provider || {}).base || '',
        protocol: protocolPayload()
      });
      // 后端会补默认值（轮询间隔、超时），校验通过时把这些回填到编辑器里，
      // 让用户看到「实际会被执行成什么」，而不是自己写的那份草稿。
      $('mpProto').value = JSON.stringify(res.protocol, null, 2);
      toast('协议通过校验，已按后端默认值回填');
    } catch (err) { toast('协议有问题：' + err.message, true); }
  }

  async function previewProtocol() {
    var f = state.modelForm;
    if (!f) return;
    try {
      var data = await api(PROTO + '/preview', 'POST', {
        provider: f.pid,
        model: { protocol: protocolPayload() },
        context: contextPayload()
      });
      state.preview = { pid: f.pid, data: data };
      // 只重绘预览块：整表重绘会把用户正在编辑的 textarea 洗掉
      var form = $('mpModelForm');
      var old = form.querySelector('.mp-preview');
      if (old) old.outerHTML = previewHtml();
      else form.querySelector('.mp-proto').insertAdjacentHTML('beforeend', previewHtml());
    } catch (err) { toast('预览失败：' + err.message, true); }
  }

  async function act(fn) {
    try { await fn(); }
    catch (err) { toast(err.message || '操作失败', true); }
  }

  /* ------------------------------------------------------------ 事件 */

  /* 领域筛选、领域勾选、类型勾选：都是「就地切类名」，不重绘整页——
     重绘会把用户正在填的其它字段洗掉（与认证方式切换同一个理由）。 */
  document.addEventListener('click', function (ev) {
    var chip = ev.target.closest('[data-pick-domain],[data-pick-type],[data-pick-use],[data-pick-kind]');
    if (chip) {
      chip.classList.toggle('on');
      if (chip.hasAttribute('data-pick-type')) {
        // 类型按领域分组渲染，勾选要跨组收：所以查整个容器，不查当前这一行。
        var box = $('mpTypePick');
        state.types = box ? Array.prototype.slice.call(box.querySelectorAll('.mp-chip.on'))
          .map(function (el) { return el.getAttribute('data-pick-type'); }) : [];
      }
      /* 换用途要重画能力清单：助手能勾的和生成能勾的不是同一批。已经勾了、
         但新用途下不成立的（比如把「生成」取消勾选后的「视频」）就地丢掉，
         否则会带着一个看不见的声明保存下去。 */
      if (chip.hasAttribute('data-pick-use') && $('mpKindPick')) {
        var uses = pickedUses();
        var allowed = kindsForUses(uses);
        var kept = pickedKinds().filter(function (id) { return allowed.indexOf(id) >= 0; });
        if (!kept.length) kept = allowed.slice(0, 1);
        $('mpKindPick').innerHTML = kindChips(kept, uses);
        var hint = $('mpKindHint');
        if (hint) hint.textContent = kindHint(uses);
        /* 纯对话模型不显示「可调用类型」：那一块全是文生图/图生视频，摆在
           一个只负责聊天的模型下面，只会让人以为它还能画图。 */
        var opsField = $('mpOpsField');
        if (opsField) opsField.hidden = uses.indexOf('generate') < 0;
      }
      return;
    }
    var capBtn = ev.target.closest('[data-adopt-cap]');
    if (capBtn) {
      var pid3 = capBtn.getAttribute('data-id');
      var af3 = state.adoptFilter[pid3] || { cap: '', q: '' };
      af3.cap = capBtn.getAttribute('data-adopt-cap') || '';
      state.adoptFilter[pid3] = af3;
      applyAdoptFilter(pid3);
      return;
    }
    var domainBtn = ev.target.closest('[data-domain]');
    if (domainBtn) {
      state.domain = domainBtn.getAttribute('data-domain') || '';
      renderDomainsFilter();
      renderList();
      return;
    }
  });

  /* 目录型号的勾选：只同步状态与按钮文案，不重渲染。 */
  document.addEventListener('change', function (ev) {
    var el = ev.target;
    if (el && el.hasAttribute && el.hasAttribute('data-default-slot')) {
      var slot = el.getAttribute('data-default-slot');
      if (el.value) state.defaults[slot] = el.value;
      else delete state.defaults[slot];
      saveDefaults();
      renderList();
      toast(el.value ? '已设为默认，选择器「自动（推荐）」会优先用它' : '已恢复自动推荐');
      return;
    }
    if (!el || !el.classList || !el.classList.contains('mp-adopt-pick')) return;
    var host = el.closest('[data-adopt-card]');
    if (host) syncAdopt(host.getAttribute('data-adopt-card'));
  });

  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]');
    if (!el) return;
    var actName = el.getAttribute('data-act');
    var id = el.getAttribute('data-id') || '';

    /* 「新建连接」默认走向导（先挑厂商，地址/认证/策略按内置预设带出来）：
       六件事里五件对同一家永远一样，手填只会多出抄错的机会。向导脚本没加载时
       退回原来那张高级表单，点了不能没反应。 */
    if (actName === 'new' && window.__providerWizardOpen) {
      window.__providerWizardOpen();
      return;
    }

    if (actName === 'new' || actName === 'new-adv') {
      if (formDirty()) { confirmDiscard().then(function (ok) {
        if (ok) { state.providerForm = null; state.modelForm = null;
          el.click(); } }); return; }
      state.providerForm = { mode: 'new', row: { policy_id: (state.policies[0] || {}).id || '' } };
      state.modelForm = null; state.keyFor = ''; state.preview = null;
      renderAll();
      var label = $('mpLabel'); if (label) label.focus();
      return;
    }

    if (actName === 'toggle') {
      state.open[id] = !state.open[id];
      renderList();
      if (state.open[id]) loadEntries(id);
      return;
    }

    if (actName === 'edit') {
      if (formDirty()) { confirmDiscard().then(function (ok) {
        if (ok) { state.providerForm = null; state.modelForm = null; el.click(); } });
        return; }
      var row = null;
      state.providers.forEach(function (p) { if (p.id === id) row = p; });
      if (!row) return;
      state.providerForm = { mode: 'edit', row: row };
      state.modelForm = null; state.keyFor = ''; state.preview = null;
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (actName === 'p-cancel') {
      confirmDiscard().then(function (ok) {
        if (!ok) return;
        state.providerForm = null; state.modelForm = null; state.preview = null;
        renderAll();
      });
      return;
    }

    if (actName === 'key') {
      state.keyFor = (state.keyFor === id) ? '' : id;
      state.open[id] = true;
      renderList();
      var input = $('mpKeyValue'); if (input) input.focus();
      return;
    }

    if (actName === 'key-cancel') { state.keyFor = ''; renderList(); return; }

    if (actName === 'key-save') {
      var value = ($('mpKeyValue') || {}).value || '';
      if (!value.trim()) { toast('留空等于不改；要删除请点「清除 Key」', true); return; }
      act(async function () {
        var r = await api(API + '/' + encodeURIComponent(id) + '/key', 'POST', { key: value });
        var p = r.provider || {};
        state.keyFor = '';
        await load();
        toast('Key 已保存，界面只显示末四位：' + (p.key_hint || '••••'));
      });
      return;
    }

    if (actName === 'key-clear') {
      act(async function () {
        var ok = await ask({
          title: '清除 Key',
          message: '清除这条连接的 Key？',
          note: '清掉之后所有用到它的模型都会鉴权失败。',
          okText: '清除', danger: true
        });
        if (!ok) return;
        await api(API + '/' + encodeURIComponent(id) + '/key', 'POST', { key: '__clear__' });
        state.keyFor = '';
        await load();
        toast('Key 已清除');
      });
      return;
    }

    if (actName === 'test') {
      el.disabled = true;
      act(async function () {
        var r = await api(API + '/' + encodeURIComponent(id) + '/test', 'POST', {});
        var warn = r.warning ? '（警告：' + humanize(r.warning) + '）' : '';
        var n = (r.models || []).length;
        var reason = humanize(r.reason || '');
        var status = Number(r.status || 0);
        var unreachable = !r.ok && !status;
        var authBad = status === 401 || status === 403 || /Key|鉴权/.test(reason);
        var stages = [
          ['地址可达', !unreachable, unreachable ? reason : '已连上对方服务'],
          ['鉴权与目录接口', !!r.ok, r.ok
            ? ('HTTP ' + (status || 200) + ' · ' + (r.latency_ms || 0) + 'ms')
            : (authBad ? 'Key 不对或没权限：' + reason : reason)],
          ['型号清单', r.ok ? !!n : null, r.ok
            ? (n ? '看到 ' + n + ' 个型号（对话是否可用请在 AI 助手里测型号）'
                 : '目录接口通了，但没解析出型号清单')
            : '前一段没过，暂未确认']
        ];
        var d = new Date();
        var at = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
        state.testResults[id] = { ok: !!r.ok, at: at,
          latency_ms: r.latency_ms || 0, stages: stages };
        try { localStorage.setItem(TESTS_KEY, JSON.stringify(state.testResults)); } catch (e) {}
        state.open[id] = true;
        renderList();
        toast(r.ok ? ('目录连通（' + (r.latency_ms || 0) + 'ms），分段结果已留在卡片上' + warn)
                   : (reason + warn), !r.ok);
      }).then(function () { el.disabled = false; });
      return;
    }

    if (actName === 'catalog') {
      el.disabled = true;
      act(async function () {
        var r = await api(API + '/' + encodeURIComponent(id) + '/catalog/refresh', 'POST', {});
        var c = r.catalog || {};
        state.open[id] = true;
        /* 目录换了：说明 / 起价 / 推荐全要重算，默认勾选也跟着重来。 */
        delete state.entries[id];
        delete state.adoptPicked[id];
        await load();
        var prov = state.providers.filter(function (x) { return x.id === id; })[0];
        var staleN = prov ? staleModels(prov).length : 0;
        if (c.source === 'remote') toast('已从厂商拉到 ' + (c.models || []).length + ' 个型号'
          + (staleN ? '；其中已添加的 ' + staleN + ' 个不在新目录里，已标失效可一键清理' : ''),
          staleN > 0);
        else toast('没能拉到目录：' + humanize(c.warning || '原因不明') + '（界面已按策略标注来源，不会当成已验证）', true);
      }).then(function () { el.disabled = false; });
      return;
    }

    if (actName === 'export') {
      /* 把这条跑通的连接打成插件包：协议、厂商条目、型号能力全在里面，凭据一条不带。
         导出前先问一次 plan，是为了把「这条指向本机地址，别人装了连不通」这类
         话当面说清——导出一个别人用不了的包，比不导出更糟。 */
      el.disabled = true;
      act(async function () {
        var plan = await api(API + '/' + encodeURIComponent(id) + '/export/plan', 'GET');
        if (!plan.models) {
          toast('这条连接下还没有型号，导出的包里没有可选项', true);
          return;
        }
        if (plan.warning) {
          var go = await ask({
            title: '导出插件包', message: plan.warning,
            note: '仍然导出吗？', okText: '继续导出'
          });
          if (!go) return;
        }
        var name = plan.plugin_id || 'plugin';
        var a = document.createElement('a');
        a.href = API + '/' + encodeURIComponent(id) + '/export?plugin_id=' + encodeURIComponent(name);
        a.download = name + '-plugin.zip';
        document.body.appendChild(a);
        a.click();
        a.remove();
        toast('已导出 ' + plan.models + ' 个型号；装上后「新建连接」里会多出这家，Key 由用的人自己填');
      }).then(function () { el.disabled = false; });
      return;
    }

    if (actName === 'del') {
      var target = null;
      state.providers.forEach(function (p) { if (p.id === id) target = p; });
      var name = (target && (target.label || target.id)) || id;
      /* 连接下的模型连坐删掉，不再让用户先一个个摘：台数当面说清，一次请求删完。 */
      var under = modelsOf(id);
      act(async function () {
        var ok = await ask({
          title: '删除连接',
          message: '删除连接「' + name + '」？' +
            (under.length ? '\n\n它下面的 ' + under.length + ' 个模型会一起删掉。' : ''),
          note: under.length
            ? '模型从「模型接入」里摘掉，画布与任务里用到它们的地方会失效；Key 会一起清掉。'
            : 'Key 会一起清掉。',
          okText: under.length ? ('删除连接与 ' + under.length + ' 个模型') : '删除',
          danger: true
        });
        if (!ok) return;
        var r = await api(API + '/' + encodeURIComponent(id) + (under.length ? '?cascade=1' : ''), 'DELETE');
        delete state.open[id];
        await load();
        var cut = (r && r.removed_models) || 0;
        toast('连接已删除' + (cut ? '，同时摘掉 ' + cut + ' 个模型' : '') + (r && r.had_key ? '（Key 一并清除）' : ''));
      });
      return;
    }

    if (actName === 'adopt') {
      /* 只导勾上的：目录动辄十几个型号，全导会把画布菜单和助手下拉一起塞满。
         勾选状态以 DOM 为准（用户可能刚点过），提交前先同步一次。 */
      var chosen = syncAdopt(id);
      if (!chosen.length) { toast('先勾选要导入的型号', true); return; }
      el.disabled = true;
      act(async function () {
        var path = API + '/' + encodeURIComponent(id) + '/catalog/adopt';
        var dry = await api(path, 'POST', { names: chosen });
        var todo = (dry.plan || []).filter(function (row) { return !row.exists; });
        if (!todo.length) { toast('选中的型号都已经添加过了'); return; }
        var lines = todo.slice(0, 8).map(function (row) {
          return '· ' + row.name + '  →  ' + row.id +
            '（' + row.capability + '：' + ((row.ops_label || []).join(' / ') || '未定') + '）';
        });
        var more = todo.length > 8 ? '\n… 还有 ' + (todo.length - 8) + ' 个' : '';
        var ok = await ask({
          title: '导入选中的型号',
          message: '将添加 ' + todo.length + ' 个模型：\n\n' + lines.join('\n') + more,
          note: '分类与动作只按声明落：插件写的 kinds / 动作、上游端点类型、连接声明的领域。都没声明的才标「推导」并兜成最常用那一类，不对的话在「协议」里改。',
          okText: '导入'
        });
        if (!ok) return;
        var done = await api(path, 'POST', { names: chosen, apply: true });
        state.open[id] = true;
        /* 导完「已添加」与推荐位都变了，条目重算一遍。 */
        delete state.entries[id];
        delete state.adoptPicked[id];
        await load();
        var failed = done.failed || [];
        toast('已添加 ' + (done.added || []).length + ' 个模型' +
              (failed.length ? '；' + failed.length + ' 个失败：' + failed.map(function (f) {
                return f.id + '：' + humanize(f.error); }).join('；') : ''),
              failed.length > 0);
      }).then(function () { el.disabled = false; });
      return;
    }

    /* 展开 / 收起末尾「未声明用途」的裸名型号：只切显隐，不动勾选。 */
    if (actName === 'adopt-more') {
      state.adoptMore[id] = !state.adoptMore[id];
      applyAdoptFilter(id);
      return;
    }

    /* 全选 / 全不选：只动 DOM 勾选，不重渲染面板（不然会把复选框节点换掉，
       滚动位置也会跳回顶部）。 */
    if (actName === 'adopt-all' || actName === 'adopt-none') {
      var box = document.querySelector('[data-adopt-card="' + id + '"]');
      if (!box) return;
      var on = actName === 'adopt-all';
      /* 全选/取消只动当前筛选可见行，隐藏项的勾选保持不动。 */
      Array.prototype.forEach.call(box.querySelectorAll('.mp-adopt-pick'), function (item) {
        var row = item.closest('.mp-adopt-row');
        if (!item.disabled && row && !row.hidden) item.checked = on;
      });
      syncAdopt(id);
      return;
    }

    if (actName === 'm-new') {
      /* 加型号走**新建连接那个弹窗**（同一个卡片、同一份型号行列表、同一个类型筛选），
         只是跳过第一步与连接信息（2026-12-12 用户：「这个模型添加要和刚接入的时候那个样式」）。
         不再另开一张要手填协议的表单：那张表只有编辑已有协议时才该出现。 */
      var who = null;
      state.providers.forEach(function (row) { if (row.id === id) who = row; });
      if (!who) return;
      if (window.__providerWizardOpen) {
        window.__providerWizardOpen({ provider: who });
        return;
      }
      toast('向导没加载出来，刷新页面再试', true);
      return;
    }

    if (actName === 'm-edit') {
      if (formDirty()) { confirmDiscard().then(function (ok) {
        if (ok) { state.providerForm = null; state.modelForm = null; el.click(); } });
        return; }
      var model = null;
      state.models.forEach(function (m) { if (m.id === id) model = m; });
      if (!model) return;
      state.types = ((model.capabilities || {}).ops || []).slice();
      state.modelForm = { pid: model.provider, mode: 'edit', row: model };
      state.providerForm = null; state.keyFor = ''; state.preview = null;
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (actName === 'm-del') {
      var m2 = null;
      state.models.forEach(function (m) { if (m.id === id) m2 = m; });
      if (!m2) return;
      act(async function () {
        var ok = await ask({
          title: '删除模型',
          message: '删除模型「' + (m2.label || m2.name) + '」？',
          note: '只删登记，不影响厂商后台。',
          okText: '删除', danger: true
        });
        if (!ok) return;
        await api(API + '/' + encodeURIComponent(m2.provider) + '/models/' +
          modelSlug(m2), 'DELETE');
        await load();
        toast('已删除');
      });
      return;
    }

    if (actName === 'p-toggle') {
      var pv = state.providers.filter(function (x) { return x.id === id; })[0];
      if (!pv) return;
      act(async function () {
        await api(API + '/' + encodeURIComponent(id), 'PUT', { enabled: !pv.enabled });
        await load();
        toast(pv.enabled ? '连接已停用：它的模型不再出现在选择器里，登记保留'
                         : '连接已启用');
      });
      return;
    }
    if (actName === 'copy') {
      var src = state.providers.filter(function (x) { return x.id === id; })[0];
      if (!src) return;
      var srcModels = modelsOf(id);
      act(async function () {
        var ok = await ask({ title: '复制连接',
          message: '复制「' + (src.label || src.id) + '」为一条新连接？',
          note: '复制连接配置与 ' + srcModels.length + ' 个模型登记；不复制 Key，'
            + '新连接需要重新设置 Key（换分组/换 Key 场景）。',
          okText: '复制' });
        if (!ok) return;
        var nid = id + '-copy', k = 2;
        while (state.providers.some(function (x) { return x.id === nid; })) {
          nid = id + '-copy' + k; k += 1;
        }
        var auth = src.auth || {};
        await api(API, 'POST', {
          id: nid, label: (src.label || src.id) + ' 副本', base: src.base,
          policy_id: src.policy_id, enabled: src.enabled !== false,
          domains: src.domains || [], headers: src.headers || {},
          notes: src.notes || '', protocols: src.protocols || {},
          probe_path: src.probe_path || '',
          auth: { mode: auth.mode || 'header', header: auth.header || 'Authorization',
                  prefix: auth.prefix == null ? 'Bearer ' : auth.prefix,
                  query: auth.query || 'api_key', env: auth.env || '' }
        });
        var failedCopy = [];
        for (var i = 0; i < srcModels.length; i++) {
          var m = srcModels[i];
          try {
            await api(API + '/' + encodeURIComponent(nid) + '/models', 'POST', {
              provider: nid, name: m.name, label: m.label, capability: m.capability,
              kinds: m.kinds, uses: m.uses, domains: m.domains, billing: m.billing,
              credit_hint: m.credit_hint, description: m.description,
              cost_estimate: m.cost_estimate, context_window: m.context_window,
              max_output: m.max_output, enabled: m.enabled !== false,
              protocol: m.protocol, params: m.params,
              capabilities: m.capabilities, inputs: m.inputs, purpose: m.purpose
            });
          } catch (e) { failedCopy.push(m.name + '：' + humanize(e.message)); }
        }
        state.open[nid] = true;
        await load();
        toast('已复制为「' + nid + '」' + (failedCopy.length
          ? '；' + failedCopy.length + ' 个模型没复制：' + failedCopy.join('；')
          : '，记得给它设置 Key'), failedCopy.length > 0);
      });
      return;
    }
    if (actName === 'm-toggle' || actName === 'm-default') {
      var mm = state.models.filter(function (x) { return x.id === id; })[0];
      if (!mm) return;
      if (actName === 'm-default') {
        var slot2 = modelSlot(mm);
        if (state.defaults[slot2] === mm.id) delete state.defaults[slot2];
        else state.defaults[slot2] = mm.id;
        saveDefaults(); renderDefaults(); renderList();
        toast(state.defaults[slot2] === mm.id
          ? '已设为默认，选择器「自动（推荐）」会优先用它' : '已取消默认');
        return;
      }
      act(async function () {
        await api(API + '/' + encodeURIComponent(mm.provider) + '/models/'
          + modelSlug(mm), 'PUT', { name: mm.name, enabled: mm.enabled === false });
        await load();
        toast(mm.enabled === false ? '模型已启用' : '模型已停用：不再出现在选择器里，登记保留');
      });
      return;
    }
    if (actName === 'stale-off' || actName === 'stale-del') {
      var sp = state.providers.filter(function (x) { return x.id === id; })[0];
      if (!sp) return;
      var staleList = staleModels(sp);
      if (!staleList.length) return;
      var del = actName === 'stale-del';
      act(async function () {
        var ok = await ask({ title: del ? '删除失效模型' : '停用失效模型',
          message: (del ? '删除' : '停用') + '这 ' + staleList.length
            + ' 个目录里已消失的模型？\n\n'
            + staleList.map(function (m) { return '· ' + (m.label || m.name); }).join('\n'),
          note: del ? '只删登记，不影响厂商后台；画布里用到它们的地方会失效。'
                    : '停用后不再出现在选择器里，登记保留，可随时启用。',
          okText: (del ? '删除 ' : '停用 ') + staleList.length + ' 个', danger: del });
        if (!ok) return;
        var fails = [];
        for (var i = 0; i < staleList.length; i++) {
          var m = staleList[i];
          try {
            if (del) await api(API + '/' + encodeURIComponent(id) + '/models/'
              + modelSlug(m), 'DELETE');
            else await api(API + '/' + encodeURIComponent(id) + '/models/'
              + modelSlug(m), 'PUT', { name: m.name, enabled: false });
          } catch (e) { fails.push((m.label || m.name) + '：' + humanize(e.message)); }
        }
        await load();
        toast('已' + (del ? '删除' : '停用') + ' ' + (staleList.length - fails.length)
          + ' 个失效模型' + (fails.length ? '；失败：' + fails.join('；') : ''),
          fails.length > 0);
      });
      return;
    }
    if (actName === 'p-save') { act(saveProvider); return; }
    if (actName === 'p-model-save') { act(saveModel); return; }
    if (actName === 'p-validate') { act(validateProtocol); return; }
    if (actName === 'p-preview') { act(previewProtocol); return; }

    if (actName === 'p-fill') {
      var pick = ($('mpPreset') || {}).value || '';
      var preset = state.presets[pick];
      if (!preset) { toast('没有可用的预设', true); return; }
      $('mpProto').value = JSON.stringify(preset, null, 2);
      toast('已填入 ' + pick + '，记得把路径和字段名改成厂商文档里的');
      return;
    }
  });

  /* 认证方式切换只切显隐，不重绘表单 —— 重绘会把用户已经填好的其它字段清空 */
  document.addEventListener('change', function (ev) {
    if (ev.target && ev.target.id === 'mpAuthMode') {
      var mode = ev.target.value;
      var header = $('mpHeaderField');
      var query = $('mpQueryField');
      if (header) header.hidden = mode !== 'header';
      if (query) query.hidden = mode !== 'query';
      return;
    }
    if (ev.target && ev.target.id === 'mpPolicy') {
      var p = policyOf(ev.target.value);
      var hint = $('mpPolicyHint');
      if (hint && p) hint.textContent = p.label;
    }
  });

  document.addEventListener('input', function (ev) {
    /* 目录筛选用例：四五百个型号，靠肉眼找等于没有。只切显隐——重渲染会把
       用户刚点的复选框连同滚动位置一起丢掉。 */
    if (ev.target && ev.target.classList && ev.target.classList.contains('mp-adopt-q')) {
      var pid2 = ev.target.getAttribute('data-adopt-q');
      var af = state.adoptFilter[pid2] || { cap: '', q: '' };
      af.q = String(ev.target.value || '').trim().toLowerCase();
      state.adoptFilter[pid2] = af;
      applyAdoptFilter(pid2);
    }
  });

  $('mpMigrate').addEventListener('click', function () {
    var btn = this;
    act(async function () {
      var ok = await ask({
        title: '导入旧配置',
        message: '把渠道页里登记的外部 API 服务商与模型导入到这张表？',
        note: '只读取旧文件，不会删除或修改它；已经有同 id 的连接会跳过。',
        okText: '导入'
      });
      if (!ok) return;
      btn.disabled = true;
      var r = await api(API + '/migrate', 'POST', {});
      await load();
      var msg = '导入 ' + (r.providers || 0) + ' 条连接、' + (r.models || 0) + ' 个模型';
      if (r.skipped) msg += '，跳过 ' + r.skipped + ' 项（已存在或缺字段）';
      toast(msg);
    }).then(function () { btn.disabled = false; });
  });

  /* 向导提交后回来刷新：它挂在 window.top 上，只能靠这个钩子叫醒列表。 */
  window.__mpReload = load;
  window.addEventListener('beforeunload', function (ev) {
    if (formDirty()) { ev.preventDefault(); ev.returnValue = ''; }
  });

  /* 服务状态：与渠道页同一口径——只判「后端在不在」，不猜执行端连没连上。
     这个页面全是配置类操作，不会因为 ComfyUI 掉线而不可用，标错反而让人以为不能改配置。 */
  (async function ping() {
    try {
      await api('/api/status');
      var dot = $('engineDot');
      if (dot) dot.classList.add('ok');
      $('engineText').textContent = '服务在线';
    } catch (e) {
      $('engineText').textContent = '服务离线';
    }
  })();

  load();
})();
