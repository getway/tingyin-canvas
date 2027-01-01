/* LightCC 光算云整页：API 密钥 / 余额、一键抢卡、镜像与端口转发、定时销毁、通知。
 * 设置弹窗以 iframe ?embed=1 载入本页（app-nav.js 摘侧栏、shell.css 藏顶栏标题），
 * 整页打开时是同一份实现，不写第二套表单（AGENTS R20）。
 * 数据全部走同源 /api/lightcc/*；密钥只写不回显（has_api_key 只是占位提示）。
 * 轮询只重画任务面板 / 余额读数 / 通知记录，不碰表单输入。 */
(function () {
  'use strict';

  var FALLBACK_LINKS = {
    register: 'https://lightcc.cloud/login?invitationCode=N2VTC2FX124491',
    api_key_page: 'https://lightcc.cloud/user',
    console: 'https://lightcc.cloud/',
    console_instances: 'https://lightcc.cloud/',
    api_docs: 'https://doc.lightcc.cloud/api/%E5%B9%B3%E5%8F%B0API.html'
  };
  var PHASE_LABEL = {
    grabbing: '抢卡中', deploying: '部署中', running: '运行中', destroying: '销毁中',
    failed: '失败', done: '已完成', cancelled: '已取消', destroyed: '已销毁'
  };
  var ACTIVE_PHASES = ['grabbing', 'deploying', 'running', 'destroying'];
  var TERMINAL = ['failed', 'done', 'cancelled', 'destroyed'];
  var CHANNEL_LABEL = { email: '邮件', feishu: '飞书', qq: 'QQ', webhook: 'Webhook' };
  /* 通知四渠道的字段表：渲染、收集、校验都读这一份。 */
  var CHANNELS = [  // hardcode-ok: 通知表单字段表是界面渲染细节，不是模型/工具清单
    { id: 'email', label: '邮件（SMTP）', secret: 'smtp_pass', secretLabel: 'SMTP 密码 / 授权码',
      fields: [
        { key: 'host', label: 'SMTP 服务器', type: 'text', placeholder: 'smtp.example.com', wide: true },
        { key: 'port', label: '端口', type: 'number', placeholder: '465' },
        { key: 'ssl', label: 'SSL', type: 'checkbox' },
        { key: 'username', label: '账号', type: 'text', placeholder: 'you@example.com' },
        { key: 'from', label: '发件人', type: 'email', placeholder: 'you@example.com' },
        { key: 'to', label: '收件人', type: 'email', placeholder: 'you@example.com', wide: true }
      ] },
    { id: 'feishu', label: '飞书机器人', secret: 'feishu_secret', secretLabel: '签名密钥（可选）',
      fields: [
        { key: 'webhook', label: 'webhook 地址', type: 'text', placeholder: 'https://open.feishu.cn/...', wide: true }
      ] },
    { id: 'qq', label: 'QQ（OneBot v11）', secret: 'onebot_token', secretLabel: '访问令牌（可选）',
      fields: [
        { key: 'onebot_url', label: 'OneBot 地址', type: 'text', placeholder: 'http://...', wide: true },
        { key: 'user_id', label: '接收 QQ 号', type: 'text' },
        { key: 'group_id', label: 'QQ 群号', type: 'text' }
      ] },
    { id: 'webhook', label: '通用 Webhook', secret: 'webhook_secret', secretLabel: '签名密钥（可选）',
      fields: [
        { key: 'url', label: '接收地址', type: 'text', placeholder: 'https://...', wide: true }
      ] }
  ];

  var state = {
    config: null, configError: '', status: null, balance: null, balanceDetail: null,
    privacy: (function () { try { return localStorage.getItem('tingyin:balance-privacy') !== '0'; } catch (e) { return true; } })(),
    revealedUntil: 0, revealTimer: 0,
    gpuOrder: [], gpuChecked: {}, availableGpus: [],
    instances: [], instancesLoaded: false,
    notifyAdded: [], notifyResult: {},
    grabOpen: false, notifyOpen: false,
    statusSig: '', jobSig: '', logSig: '',
    pollTimer: 0, loadingStatus: false
  };

  function $(id) { return document.getElementById(id); }
  function h(v) { return window.TingyinDOM.esc(v); }
  function req(path, method, body) { return window.TingyinAPI.json(path, method, body); }
  function tip(msg, bad) { return window.TingyinDOM.toast(msg, bad); }
  function confirmBox(opts) {
    if (window.siteConfirm) return window.siteConfirm(opts);
    return Promise.resolve(window.confirm((opts.title || '') + '\n' + (opts.message || '')));
  }
  function links() {
    var l = (state.config && state.config.links) || {};
    return {
      register: l.register || FALLBACK_LINKS.register,
      api_key_page: l.api_key_page || FALLBACK_LINKS.api_key_page,
      console: l.console || FALLBACK_LINKS.console,
      console_instances: l.console_instances || FALLBACK_LINKS.console_instances,
      api_docs: l.api_docs || FALLBACK_LINKS.api_docs
    };
  }
  function job() {
    if (state.status && state.status.job) return state.status.job;
    if (state.config && state.config.job) return state.config.job;
    return null;
  }
  function phaseOf(j) { return String((j && j.phase) || '').toLowerCase(); }
  function isActive(j) { return !!j && ACTIVE_PHASES.indexOf(phaseOf(j)) >= 0; }
  function num(v, fallback) {
    var n = Number(v);
    return isFinite(n) && n >= 0 ? n : fallback;
  }
  function balHidden() { return state.privacy && Date.now() >= state.revealedUntil; }
  function money(v) {
    if (v == null || v === '') return '—';
    if (balHidden()) return '<span class="lcc-mask">¥ ••••</span>';
    return '¥' + num(v, 0).toFixed(2);
  }
  function maskAmounts(text) {
    if (!state.privacy) return String(text || '');
    return String(text || '').replace(/¥\s*[\d,]+(?:\.\d+)?/g, '¥ ••••');
  }
  function eyeBtnHtml() {
    if (!state.privacy) return '';
    return '<button class="xgy-eye" type="button" data-act="reveal-bal" title="临时显示 5 秒">' +
      (balHidden() ? '👁' : '🙈') + '</button>';
  }
  function syncPrivacy(on) {
    state.privacy = !!on;
    try { localStorage.setItem('tingyin:balance-privacy', state.privacy ? '1' : '0'); } catch (e) {}
    var el = $('lccBalancePrivacy');
    if (el) el.checked = state.privacy;
  }
  function fmtDur(sec) {
    if (sec == null || sec < 0) return '—';
    sec = Math.floor(sec);
    var hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60), ss = sec % 60;
    return (hh ? hh + '小时' : '') + (mm ? mm + '分' : '') + ss + '秒';
  }
  function fmtTime(v) {
    if (!v) return '未定';
    var d = new Date(Number(v) > 1e11 ? Number(v) : Number(v) * 1000);
    if (isNaN(d.getTime())) return '未定';
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function safeUrl(v) {
    var s = String(v || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }
  function setVal(id, v) { var el = $(id); if (el && v != null) el.value = v; }
  function setCheck(id, v) { var el = $(id); if (el) el.checked = !!v; }
  function draftStore(key, value) {
    try { localStorage.setItem('tingyin:lcc:draft:' + key, JSON.stringify(value)); } catch (e) {}
  }
  function draftRead(key) {
    try { var v = localStorage.getItem('tingyin:lcc:draft:' + key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
  }
  function draftClear(key) { try { localStorage.removeItem('tingyin:lcc:draft:' + key); } catch (e) {} }

  function applyConfigResponse(d) {
    state.config = d;
    var cfg = d.config || {};
    var models = d.gpu_models || [];
    var seen = {};
    state.gpuOrder = [];
    models.forEach(function (m) {
      var id = String(m.id || '');
      if (id && !seen[id]) { seen[id] = true; state.gpuOrder.push(id); }
    });
    (cfg.gpu_priority || []).forEach(function (id) {
      id = String(id || '');
      if (id && !seen[id]) { seen[id] = true; state.gpuOrder.push(id); }
    });
    state.gpuChecked = {};
    (cfg.gpu_priority || []).forEach(function (id) { state.gpuChecked[String(id)] = true; });
    state.privacy = cfg.balance_privacy !== false;
    var l = d.links || {};
    var link = $('lccConsoleLink');
    if (link && l.console_instances) link.href = l.console_instances;
  }

  async function loadConfig() {
    try {
      var d = await req('/api/lightcc/config', 'GET');
      state.configError = '';
      applyConfigResponse(d);
      fillForm(d.config || {});
      renderStatusCard();
      renderPresets();
      renderGpu();
      renderNotifyAddBar();
      syncGrabVisibility();
      return d;
    } catch (e) {
      state.config = null;
      state.configError = (e && e.message) ? String(e.message) : '服务端接口暂时没响应';
      renderStatusCard();
      throw e;
    }
  }

  function gpuLabel(id) {
    var models = (state.config && state.config.gpu_models) || [];
    var hit = models.filter(function (m) { return String(m.id) === String(id); })[0];
    return (hit && (hit.label || hit.id)) || String(id || '—');
  }
  function gpuModel(id) {
    var models = (state.config && state.config.gpu_models) || [];
    return models.filter(function (m) { return String(m.id) === String(id); })[0] || {};
  }

  function renderStatusCard() {
    var el = $('lccStatusCard');
    if (!el) return;
    if (!state.config) {
      var why = String(state.configError || '服务端接口暂时没响应').replace(/<[^>]*>/g, ' ').trim().slice(0, 160);
      el.innerHTML = '<h2>LightCC 配置没读到</h2>' +
        '<p class="xgy-note">读取配置失败：<code>' + h(why) + '</code>。可点「重新读取」重试，或直接粘贴 API 密钥保存（走独立密钥接口，不影响本机画布与 ComfyUI）。</p>' +
        '<div class="xgy-token-row">' +
        '<input type="password" id="lccApiKey" autocomplete="off" placeholder="粘贴 LightCC API 密钥（X-Api-Key）">' +
        '<button class="btn primary" type="button" data-act="save-key">保存密钥</button>' +
        '<button class="btn ghost" type="button" data-act="reload-config">重新读取</button>' +
        '</div>';
      return;
    }
    var cfg = state.config.config || {};
    var l = links();
    var hasKey = !!state.config.has_api_key;
    var promo = '<div class="lcc-promo"><span>🖥️ 全网超高性价比算力，4090 低至 <b>¥1.79/小时</b></span>' +
      '<span>🎁 注册送 2 元，填邀请码再送 3 元，共 <b>5 元</b></span>' +
      '<a href="' + h(l.register) + '" target="_blank" rel="noopener">邀请码注册 ↗</a>' +
      '<a href="' + h(l.api_docs) + '" target="_blank" rel="noopener">官方 API 文档 ↗</a></div>';
    var balanceHtml = hasKey
      ? '<div class="xgy-bal"><span>账户余额</span><strong>' + money(state.balance) + '</strong>' + eyeBtnHtml() +
        '<button class="btn ghost mini" type="button" data-act="refresh-bal">刷新余额</button>' +
        '<a class="btn ghost mini" href="' + h(l.console) + '" target="_blank" rel="noopener">充值 / 控制台 ↗</a></div>'
      : '';
    var keyHtml = '<div class="xgy-key-row">' +
      '<label class="xgy-field xgy-wide"><span>API 密钥（X-Api-Key）</span>' +
      '<input type="password" id="lccApiKey" autocomplete="off" spellcheck="false" placeholder="用户中心 → 安全设置 → 申请 API 密钥">' +
      '<small>密钥只写在本地 secrets_store，不回显；' +
      (hasKey ? '当前已配置 ' + h(state.config.api_key_hint || '') : '尚未配置') + '。</small></label>' +
      '<button class="btn primary" type="button" data-act="save-key">' + (hasKey ? '更新密钥' : '保存密钥') + '</button>' +
      (hasKey ? '<button class="btn ghost" type="button" data-act="clear-key">清除密钥</button>' : '') +
      '<a class="btn ghost" href="' + h(l.api_key_page) + '" target="_blank" rel="noopener">去申请密钥 ↗</a>' +
      '</div>';
    el.innerHTML = promo +
      '<div class="xgy-sec-head"><div><h3>连接状态 <span class="xgy-badge ' +
      (hasKey ? 'ok' : '') + '">' + (hasKey ? '已配置密钥' : '未配置密钥') + '</span></h3>' +
      '<p>所有请求走官方 API（https://api.lightcc.cloud），密钥只经 X-Api-Key 请求头发送。</p></div></div>' +
      balanceHtml + keyHtml;
    $('lccDot').className = 'dot ' + (hasKey ? 'ok' : '');
    $('lccSideText').textContent = hasKey ? 'LightCC 已连接' : 'LightCC 未配置';
    $('lccCount').textContent = hasKey ? (money(state.balance) + ' · ' + (job() ? PHASE_LABEL[phaseOf(job())] || phaseOf(job()) : '无任务')) : '待配置';
  }

  async function refreshBalance(manual) {
    if (!state.config || !state.config.has_api_key) { state.balance = null; return; }
    try {
      var d = await req('/api/lightcc/balance', 'GET');
      state.balance = d.balance;
      state.balanceDetail = d.detail || {};
      if (manual) tip('余额已刷新');
    } catch (e) {
      if (manual) tip('刷新余额失败：' + (e.message || e), true);
    }
    renderStatusCard();
  }

  function renderGpu() {
    var el = $('lccGpuList');
    if (!el) return;
    var models = (state.config && state.config.gpu_models) || [];
    var dynamic = state.availableGpus || [];
    var rows = state.gpuOrder.map(function (id) {
      var m = models.filter(function (x) { return String(x.id) === id; })[0] || { id: id, label: id };
      var live = dynamic.filter(function (x) { return String(x.gpu) === id; })[0];
      var price = m.price != null ? '约 ¥' + Number(m.price).toFixed(2) + '/h' : '按实时价';
      var avail = live ? (live.available ? '有卡' : '暂无库存') : '库存以接口为准';
      return '<label class="xgy-gpu-row' + (state.gpuChecked[id] ? ' on' : '') + '">' +
        '<input type="checkbox" data-gpu="' + h(id) + '"' + (state.gpuChecked[id] ? ' checked' : '') + '>' +
        '<span class="xgy-gpu-name">' + h(m.label || id) + '</span>' +
        '<span class="xgy-gpu-price">' + h(price) + '</span>' +
        '<span class="xgy-gpu-avail">' + h(avail) + '</span>' +
        '<span class="xgy-gpu-move"><button type="button" data-act="gpu-up" data-gpu="' + h(id) + '" title="上移">↑</button>' +
        '<button type="button" data-act="gpu-down" data-gpu="' + h(id) + '" title="下移">↓</button></span></label>';
    });
    el.innerHTML = rows.join('') || '<div class="xgy-empty">暂无 GPU 型号</div>';
    paintDirty();
  }

  function renderPresets() {
    var el = $('lccPresets');
    if (!el || !state.config) return;
    el.innerHTML = (state.config.presets || []).map(function (p) {
      return '<button class="btn ghost" type="button" data-act="preset" data-id="' + h(p.id) + '">' + h(p.label) + '</button>';
    }).join('');
  }

  function applyPreset(id) {
    var p = ((state.config && state.config.presets) || []).filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    state.gpuChecked = {};
    (p.gpu_priority || []).forEach(function (x) { state.gpuChecked[String(x)] = true; });
    var ordered = (p.gpu_priority || []).map(String);
    state.gpuOrder = ordered.concat(state.gpuOrder.filter(function (x) { return ordered.indexOf(x) < 0; }));
    renderGpu();
    persistGrabDraft();
  }

  function fillForm(cfg) {
    var draft = draftRead('grab');
    var c = Object.assign({}, cfg || {}, draft || {});
    setVal('lccImageId', c.image_id);
    setVal('lccImageName', c.image_name);
    setVal('lccVideoMemory', c.video_memory);
    setVal('lccComfyUrl', c.comfy_url_override);
    setVal('lccCanvasUrl', c.canvas_url_override);
    setVal('lccMaxWait', c.max_wait_hours);
    setVal('lccInterval', c.grab_interval_seconds);
    setVal('lccBudget', c.budget_cny);
    setVal('lccAutoDestroy', c.auto_destroy_hours);
    setVal('lccBalanceWarn', c.balance_warn_cny);
    setVal('lccIdleDestroy', c.idle_destroy_minutes);
    setVal('lccRemindBefore', c.remind_before_minutes);
    setVal('lccGpuCount', c.gpu_count);
    setVal('lccBillingMethod', c.billing_method || '0');
    setVal('lccCycle', c.cycle != null ? c.cycle : '0');
    setCheck('lccAutoSwitch', c.auto_switch_channel !== false);
    setCheck('lccBalancePrivacy', c.balance_privacy !== false);
    setCheck('lccUpstreamTimedStop', c.upstream_timed_stop !== false);
    if (draft && Array.isArray(draft.gpu_priority) && draft.gpu_priority.length) {
      state.gpuChecked = {};
      draft.gpu_priority.forEach(function (x) { state.gpuChecked[String(x)] = true; });
      var order = draft.gpu_priority.map(String);
      state.gpuOrder = order.concat(state.gpuOrder.filter(function (x) { return order.indexOf(x) < 0; }));
      renderGpu();
    }
    setVal('lccImageSummary', '预设：' + (c.image_name || 'ComfyUI 官方版'));
  }

  function formError(msg, id) {
    var el = $('lccGrabErr');
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
    if (id) { var t = $(id); if (t && t.classList) t.classList.add('xgy-invalid'); }
  }
  function readNum(id, label, opts) {
    var el = $(id);
    if (!el || el.value === '') return null;
    var v = Number(el.value);
    if (!isFinite(v) || v < (opts && opts.min != null ? opts.min : 0) ||
        (opts && opts.max != null && v > opts.max)) {
      throw new Error(label + '必须是合法数字');
    }
    return opts && opts.int ? Math.round(v) : v;
  }
  function collectConfig() {
    var patch = {};
    var ints = [
      ['lccImageId', 'image_id', '镜像 ID', { min: 1, int: true }],
      ['lccInterval', 'grab_interval_seconds', '抢卡间隔', { min: 5, max: 3600, int: true }],
      ['lccGpuCount', 'gpu_count', 'GPU 数量', { min: 1, max: 8, int: true }],
      ['lccIdleDestroy', 'idle_destroy_minutes', '闲置销毁分钟数', { min: 0, int: true }],
      ['lccRemindBefore', 'remind_before_minutes', '销毁前提醒分钟数', { min: 0, int: true }]
    ];
    var nums = [
      ['lccMaxWait', 'max_wait_hours', '最长等待小时数', { min: 0, max: 720 }],
      ['lccBudget', 'budget_cny', '预算上限', { min: 0 }],
      ['lccAutoDestroy', 'auto_destroy_hours', '自动销毁小时数', { min: 0, max: 720 }],
      ['lccBalanceWarn', 'balance_warn_cny', '余额提醒线', { min: 0 }]
    ];
    ints.forEach(function (row) { var v = readNum(row[0], row[2], row[3]); if (v != null) patch[row[1]] = v; });
    nums.forEach(function (row) { var v = readNum(row[0], row[2], row[3]); if (v != null) patch[row[1]] = v; });
    patch.image_name = String(($('lccImageName') || {}).value || '').trim();
    patch.video_memory = String(($('lccVideoMemory') || {}).value || '').trim();
    patch.comfy_url_override = String(($('lccComfyUrl') || {}).value || '').trim();
    patch.canvas_url_override = String(($('lccCanvasUrl') || {}).value || '').trim();
    patch.billing_method = String(($('lccBillingMethod') || {}).value || '0');
    patch.cycle = String(($('lccCycle') || {}).value || '0').trim();
    patch.auto_switch_channel = !!($('lccAutoSwitch') || {}).checked;
    patch.balance_privacy = !!($('lccBalancePrivacy') || {}).checked;
    patch.upstream_timed_stop = !!($('lccUpstreamTimedStop') || {}).checked;
    patch.gpu_priority = state.gpuOrder.filter(function (id) { return !!state.gpuChecked[id]; });
    if (!patch.gpu_priority.length) throw new Error('至少勾选一个 GPU 型号');
    return patch;
  }
  async function saveConfig(silent) {
    var patch;
    try { patch = collectConfig(); }
    catch (e) { formError(e.message, null); throw e; }
    var d = await req('/api/lightcc/config', 'PUT', patch);
    applyConfigResponse(d);
    syncPrivacy(d.config.balance_privacy !== false);
    draftClear('grab');
    paintDirty();
    if (!silent) tip('设置已保存');
    return d;
  }
  function snapshotGrab() {
    var c = {};
    try { c = collectConfig(); } catch (e) {}
    return c;
  }
  function persistGrabDraft() { draftStore('grab', snapshotGrab()); paintDirty(); }
  function paintDirty() {
    var dirty = !!draftRead('grab');
    document.querySelectorAll('#lccGrabSec .xgy-dirty-note').forEach(function (el) { el.hidden = !dirty; });
  }

  function renderJob() {
    var j = job(), el = $('lccJobPanel'), badge = $('lccJobBadge');
    if (!el) return;
    var active = isActive(j);
    badge.textContent = j ? (PHASE_LABEL[phaseOf(j)] || phaseOf(j)) : '无任务';
    badge.className = 'xgy-badge' + (active ? ' ok' : '');
    if (!j) { el.innerHTML = ''; return; }
    var p = phaseOf(j);
    var sig = JSON.stringify([p, j.instance_id, j.gpu_model, j.last_attempt_result, j.last_error,
      j.destroy_at, j.comfy_url, j.canvas_url, j.deployed_at, j.estimated_cost]);
    if (sig === state.jobSig) return;
    state.jobSig = sig;
    var actions = '';
    if (p === 'grabbing') actions += '<button class="btn ghost" type="button" data-act="cancel">取消抢卡</button>';
    if (p === 'running') {
      if (j.comfy_url) actions += '<a class="btn ghost" href="' + h(safeUrl(j.comfy_url)) + '" target="_blank" rel="noopener">打开 ComfyUI ↗</a>';
      if (j.canvas_url) actions += '<a class="btn ghost" href="' + h(safeUrl(j.canvas_url)) + '" target="_blank" rel="noopener">打开画布 ↗</a>';
      actions += '<button class="btn ghost" type="button" data-act="extend" data-hours="1">延时 1 小时</button>';
      actions += '<button class="btn ghost" type="button" data-act="cancel-destroy">取消定时销毁</button>';
      actions += '<button class="btn ghost" type="button" data-act="stop">关机（保留应用）</button>';
      actions += '<button class="btn ghost" type="button" data-act="start">开机</button>';
      actions += '<button class="btn danger" type="button" data-act="destroy">销毁实例</button>';
    }
    if (p === 'failed' && j.last_error) actions += '<span class="xgy-form-err">' + h(maskAmounts(j.last_error)) + '</span>';
    el.innerHTML = '<div class="xgy-job-card">' +
      '<div class="xgy-job-head"><strong>' + h(PHASE_LABEL[p] || p) + '</strong>' +
      '<span class="xgy-badge">' + h(gpuLabel(j.gpu_model)) + '</span>' +
      '<span class="xgy-note">应用 ' + h(j.instance_id || '未分配') + ' · 尝试 ' + num(j.attempts, 0) + ' 次</span></div>' +
      (j.comfy_url ? '<div class="xgy-job-url">ComfyUI：<a href="' + h(safeUrl(j.comfy_url)) + '" target="_blank" rel="noopener">' + h(j.comfy_url) + '</a></div>' : '') +
      (j.canvas_url ? '<div class="xgy-job-url">画布：<a href="' + h(safeUrl(j.canvas_url)) + '" target="_blank" rel="noopener">' + h(j.canvas_url) + '</a></div>' : '') +
      (j.last_attempt_result ? '<div class="xgy-note">最近尝试：' + h(maskAmounts(j.last_attempt_result)) + '</div>' : '') +
      (j.destroy_at ? '<div class="xgy-note">定时销毁：' + h(fmtTime(j.destroy_at)) + '（剩 ' + h(fmtDur(j.destroy_in_seconds)) + '）</div>' : '') +
      (j.deployed_at ? '<div class="xgy-note">已运行 ' + h(fmtDur(j.elapsed_seconds)) + ' · 预估 ' + money(j.estimated_cost) + '（以平台账单为准）</div>' : '') +
      (j.next_attempt_in_seconds ? '<div class="xgy-note">下次尝试：' + h(fmtDur(j.next_attempt_in_seconds)) + ' 后</div>' : '') +
      '<div class="xgy-job-acts">' + actions + '</div></div>';
  }

  function tickJob() {
    var el = $('lccSideText');
    var j = job();
    if (el && state.config) {
      el.textContent = (state.config.has_api_key ? 'LightCC · ' : 'LightCC 未配置 · ') +
        (j ? (PHASE_LABEL[phaseOf(j)] || phaseOf(j)) : '空闲');
    }
    renderJob();
  }

  function renderNotifyLog() {
    var logs = (state.status && state.status.notify_log) || (state.config && state.config.notify_log) || [];
    $('lccLogBadge').textContent = logs.length + ' 条';
    var sig = JSON.stringify(logs.slice(-10));
    if (sig === state.logSig) return;
    state.logSig = sig;
    $('lccNotifyLog').innerHTML = logs.length ? logs.slice().reverse().slice(0, 20).map(function (r) {
      var res = (r.results || []).map(function (x) {
        return (CHANNEL_LABEL[x.channel] || x.channel) + '：' + (x.ok ? '成功' : '失败') +
          (x.detail ? '（' + maskAmounts(x.detail) + '）' : '');
      }).join('；');
      return '<div class="xgy-log-row"><div><strong>' + h(maskAmounts(r.title || r.event)) +
        '</strong><span class="xgy-note">' + h(fmtTime(r.at)) + '</span></div>' +
        '<div class="xgy-note">' + h(res || '无启用渠道') + '</div></div>';
    }).join('') : '<div class="xgy-empty">暂无记录。</div>';
  }

  async function refreshStatus() {
    if (state.loadingStatus) return;
    state.loadingStatus = true;
    try {
      state.status = await req('/api/lightcc/status', 'GET');
      renderJob();
      renderNotifyLog();
      $('lccCount').textContent = (state.config && state.config.has_api_key ? money(state.balance) + ' · ' : '') +
        (job() ? (PHASE_LABEL[phaseOf(job())] || phaseOf(job())) : '无任务');
    } catch (e) {}
    state.loadingStatus = false;
  }

  function pick(row, keys) {
    for (var i = 0; i < keys.length; i++) if (row[keys[i]] != null && row[keys[i]] !== '') return String(row[keys[i]]);
    return '';
  }
  function extraText(row, usedKeys) {
    var used = {};
    usedKeys.forEach(function (k) { used[k] = 1; });
    return Object.keys(row).filter(function (k) {
      return !used[k] && row[k] != null && row[k] !== '' &&
        !/password|token|secret|ssh|jupyter/i.test(k) && typeof row[k] !== 'object';
    }).slice(0, 4).map(function (k) { return k + '=' + row[k]; }).join(' · ');
  }
  function isLiveInstanceRow(r) {
    var s = String(r.aStatus != null ? r.aStatus : r.status || '');
    return s !== '6' && !/destroy|销毁/i.test(s);
  }
  function syncGrabVisibility() {
    var body = $('lccGrabFormBody'), tipEl = $('lccGrabCollapsedTip');
    if (!body) return;
    body.hidden = !state.grabOpen;
    tipEl.hidden = state.grabOpen;
    setCheck('lccGrabEnableToggle', state.grabOpen);
    var text = $('lccGrabCollapsedText');
    if (text) {
      var live = (state.instances || []).some(function (r) { return String(r.aStatus) === '1'; });
      text.textContent = live
        ? '当前已有运行中的现有实例，已默认收起抢卡部署，避免重复开卡计费。'
        : '默认收起；需要租卡时点右侧开关或下方按钮展开配置。';
    }
  }
  function syncNotifyVisibility() {
    var body = $('lccNotifyBody');
    if (!body) return;
    body.hidden = !state.notifyOpen;
    setCheck('lccNotifyEnableToggle', state.notifyOpen);
  }
  function instBadge(text, bad) {
    $('lccInstBadge').textContent = text;
    $('lccInstBadge').className = 'xgy-badge' + (bad ? '' : ' ok');
  }
  async function loadInstances(btn, silent) {
    if (!state.config || !state.config.has_api_key) {
      $('lccInstances').innerHTML = '<div class="xgy-empty">配置 API 密钥后自动拉取现有实例。</div>';
      instBadge('未配置', true);
      return;
    }
    if (btn) btn.disabled = true;
    try {
      var d = await req('/api/lightcc/instances', 'GET');
      state.instances = (d.instances || []).filter(isLiveInstanceRow);
      state.instancesLoaded = true;
      syncGrabVisibility();
      var live = state.instances.filter(function (r) { return String(r.aStatus) === '1'; });
      instBadge(state.instances.length + ' 台（运行中 ' + live.length + '）', false);
      if (!state.instances.length) {
        $('lccInstances').innerHTML = '<div class="xgy-empty">当前账号下没有 LightCC 应用。</div>';
      } else {
        $('lccInstances').innerHTML = state.instances.map(function (r) {
          var st = String(r.aStatus || '');
          var statusLabel = ({ '0': '创建中', '1': '运行中', '2': '关机', '3': '启动中',
            '4': '关机中', '5': '未知', '7': '异常', '8': '重启中' })[st] || st || '未知';
          var aId = String(r.aId || '');
          var price = r.sRentalPrice != null ? '¥' + Number(r.sRentalPrice).toFixed(2) + '/h' : '—';
          var extra = extraText(r, ['aId', 'aStatus', 'gpuModel', 'imageTitle', 'sRentalPrice', 'sConsume', 'startTime']);
          return '<div class="xgy-inst-row"><div><strong>' + h(r.imageTitle || 'LightCC 应用') + '</strong>' +
            '<span class="xgy-badge' + (st === '1' ? ' ok' : '') + '">' + h(statusLabel) + '</span>' +
            '<span class="xgy-note">' + h(r.gpuModel || '') + ' × ' + h(r.aGpuNumbers || 1) +
            ' · ' + h(price) + ' · 已消耗 ' + (r.sConsume != null ? '¥' + Number(r.sConsume).toFixed(2) : '—') + '</span></div>' +
            '<div class="xgy-note">应用 ' + h(aId) + (r.startTime ? ' · 启动 ' + h(r.startTime) : '') +
            (extra ? ' · ' + h(extra) : '') + '</div></div>';
        }).join('');
      }
      if (!silent && btn) tip('现有实例已刷新');
    } catch (e) {
      instBadge('读取失败', true);
      $('lccInstances').innerHTML = '<div class="xgy-form-err">' + h(e.message || e) + '</div>';
    }
    if (btn) btn.disabled = false;
  }

  async function loadImages(btn) {
    if (!state.config || !state.config.has_api_key) return tip('先配置 API 密钥', true);
    btn.disabled = true;
    try {
      var d = await req('/api/lightcc/images', 'GET');
      var rows = d.images || [];
      var box = $('lccImages');
      box.hidden = false;
      box.innerHTML = '<div class="xgy-note">共 ' + rows.length + ' 个镜像，点一条填入（端口由镜像 ports 字段给出）：</div>' +
        rows.slice(0, 30).map(function (r) {
          return '<button class="btn ghost" type="button" data-act="pick-image" data-id="' + h(r.id) +
            '" data-tag="' + h(r.fileDirectory || '') + '">' + h(r.title || r.id) +
            (r.ports ? ' · ' + h(r.ports) : '') + '</button>';
        }).join(' ');
      var g = await req('/api/lightcc/available-gpus?image_id=' + encodeURIComponent($('lccImageId').value || 6), 'GET');
      state.availableGpus = g.gpus || [];
      var gbox = $('lccAvailableGpus');
      gbox.hidden = false;
      gbox.innerHTML = '<div class="xgy-note">该镜像可用 GPU（实时库存）：</div><div class="lcc-available-gpu">' +
        (state.availableGpus.map(function (r) {
          return '<button type="button"' + (r.available ? '' : ' disabled') + ' data-act="pick-gpu"' +
            ' data-gpu="' + h(r.gpu) + '" data-mem="' + h(r.gpuMemory || '') + '">' +
            h(r.gpu) + (r.gpuMemory ? ' ' + h(r.gpuMemory) + 'G' : '') +
            (r.available ? ' · 有卡' : ' · 售罄') + '</button>';
        }).join('') || '<span class="xgy-empty">无可用型号</span>') + '</div>';
      renderGpu();
    } catch (e) { tip('拉取镜像/可用 GPU 失败：' + (e.message || e), true); }
    btn.disabled = false;
  }

  function channelCfg(id) {
    var notify = ((state.config || {}).config || {}).notify || {};
    return notify[id] || {};
  }
  function channelConfigured(ch, cfg) {
    return CHANNELS.filter(function (x) { return x.id === ch; })[0].fields.some(function (f) {
      return f.type === 'checkbox' ? true : !!cfg[f.key];
    });
  }
  function initNotifyAdded() {
    var cfg = ((state.config || {}).config || {}).notify || {};
    state.notifyAdded = Object.keys(cfg).filter(function (ch) {
      return cfg[ch] && (cfg[ch].enabled || channelConfigured(ch, cfg[ch]));
    });
  }
  function renderNotifyAddBar() {
    var sel = $('lccNotifyAddType');
    if (!sel) return;
    var avail = CHANNELS.filter(function (c) { return state.notifyAdded.indexOf(c.id) < 0; });
    sel.innerHTML = avail.map(function (c) {
      return '<option value="' + h(c.id) + '">' + h(c.label) + '</option>';
    }).join('');
    sel.disabled = !avail.length;
  }
  function renderNotify() {
    var grid = $('lccNotifyGrid');
    if (!grid) return;
    var cfg = ((state.config || {}).config || {}).notify || {};
    var enabled = state.notifyAdded.filter(function (ch) { return !!(cfg[ch] || {}).enabled; });
    $('lccNotifyBadge').textContent = enabled.length ? enabled.length + ' 个已启用' : '未开启';
    $('lccNotifySummary').textContent = enabled.length
      ? '已启用：' + enabled.map(function (ch) { return CHANNEL_LABEL[ch] || ch; }).join('、')
      : '默认关闭；需要抢到卡、即将销毁或余额不足提醒时打开开关配置。';
    if (!state.notifyOpen) return;
    grid.innerHTML = state.notifyAdded.map(function (chId) {
      var ch = CHANNELS.filter(function (c) { return c.id === chId; })[0];
      if (!ch) return '';
      var c = cfg[chId] || {};
      var fields = ch.fields.map(function (f) {
        var id = 'lccN_' + chId + '_' + f.key;
        var val = c[f.key];
        var common = 'data-card="' + h(chId) + '" data-field="' + h(f.key) + '"';
        if (f.type === 'checkbox') {
          return '<label class="xgy-field"><span>' + h(f.label) + '</span>' +
            '<input type="checkbox" id="' + h(id) + '" ' + common + (val ? ' checked' : '') + '></label>';
        }
        return '<label class="xgy-field' + (f.wide ? ' xgy-wide' : '') + '"><span>' + h(f.label) + '</span>' +
          '<input type="' + h(f.type) + '" id="' + h(id) + '" ' + common +
          ' value="' + h(val == null ? '' : val) + '" placeholder="' + h(f.placeholder || '') + '"></label>';
      }).join('');
      var result = state.notifyResult[chId];
      return '<div class="xgy-notify-card' + (c.enabled ? ' on' : '') + '" data-card="' + h(chId) + '">' +
        '<div class="xgy-notify-card-head"><strong>' + h(ch.label) + '</strong>' +
        '<label class="xgy-switch"><input type="checkbox" data-card="' + h(chId) + '" data-field="enabled"' +
        (c.enabled ? ' checked' : '') + '><span class="xgy-switch-track"><i></i></span></label></div>' +
        '<div class="xgy-grid">' + fields + '</div>' +
        '<div class="xgy-field"><span>' + h(ch.secretLabel) + '</span>' +
        '<input type="password" id="lccN_' + h(chId) + '_secret" autocomplete="off" placeholder="' +
        (c.has_secret ? '已配置（留空不改，输入新值覆盖）' : '未配置') + '"></div>' +
        '<div class="xgy-notify-card-foot">' +
        '<button class="btn primary mini" type="button" data-act="notify-save" data-ch="' + h(chId) + '">保存渠道</button>' +
        '<button class="btn ghost mini" type="button" data-act="notify-test" data-ch="' + h(chId) + '">测试发送</button>' +
        '<button class="btn ghost mini" type="button" data-act="notify-remove" data-ch="' + h(chId) + '">移除</button>' +
        (result ? '<span class="xgy-note">' + (result.ok ? '✓ ' : '✗ ') + h(result.detail || '') + '</span>' : '') +
        '</div></div>';
    }).join('');
  }

  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); }
  function collectChannel(chId) {
    var ch = CHANNELS.filter(function (c) { return c.id === chId; })[0];
    var cfg = {};
    ch.fields.forEach(function (f) {
      var el = $('lccN_' + chId + '_' + f.key);
      if (!el) return;
      if (f.type === 'checkbox') cfg[f.key] = !!el.checked;
      else cfg[f.key] = String(el.value || '').trim();
    });
    if (chId === 'email' && cfg.to && cfg.to.split(/[,;]/).some(function (x) { return x.trim() && !validEmail(x.trim()); })) {
      throw new Error('收件人邮箱格式不对');
    }
    return cfg;
  }
  async function saveChannel(chId) {
    var cfg = collectChannel(chId);
    var patch = {};
    patch[chId] = cfg;
    var d = await req('/api/lightcc/config', 'PUT', { notify: patch });
    applyConfigResponse(d);
    var sec = String(($('lccN_' + chId + '_secret') || {}).value || '').trim();
    if (sec) {
      var name = CHANNELS.filter(function (c) { return c.id === chId; })[0].secret;
      await req('/api/lightcc/secret', 'POST', { name: name, value: sec });
      var dd = await req('/api/lightcc/config', 'GET');
      applyConfigResponse(dd);
    }
    tip('通知渠道已保存');
    renderNotify();
  }

  async function withBusy(btn, fn) {
    if (!btn) return fn();
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '处理中…';
    try { return await fn(); }
    catch (e) { tip(e.message || String(e), true); throw e; }
    finally { btn.disabled = false; btn.textContent = old; }
  }

  async function onAction(act, el) {
    var l = links();
    if (act === 'refresh-all') {
      await Promise.all([loadConfig(), refreshBalance(false), loadInstances(null, true)]);
      await refreshStatus();
      tip('状态已刷新');
      return;
    }
    if (act === 'reload-config') {
      return withBusy(el, async function () {
        await loadConfig();
        initNotifyAdded();
        renderNotify();
        paintDirty();
        await refreshStatus();
        tip('配置已重新读取');
      });
    }
    if (act === 'refresh-bal') return withBusy(el, function () { return refreshBalance(true); });
    if (act === 'reveal-bal') {
      if (balHidden()) {
        state.revealedUntil = Date.now() + 5000;
        clearTimeout(state.revealTimer);
        state.revealTimer = setTimeout(function () { state.revealedUntil = 0; renderStatusCard(); renderJob(); }, 5100);
      } else state.revealedUntil = 0;
      renderStatusCard(); renderJob();
      return;
    }
    if (act === 'save-key') {
      var inp = $('lccApiKey');
      var val = String((inp || {}).value || '').trim();
      if (!val) return tip('请先粘贴 API 密钥', true);
      return withBusy(el, async function () {
        await req('/api/lightcc/secret', 'POST', { name: 'api_key', value: val });
        await loadConfig();
        await Promise.all([refreshBalance(false), loadInstances(null, true)]);
        tip('API 密钥已保存');
      });
    }
    if (act === 'clear-key') {
      return confirmBox({ title: '清除 API 密钥', message: '清除后本页不再能管理 LightCC 实例，确定吗？' })
        .then(function (ok) {
          if (!ok) return;
          return req('/api/lightcc/secret', 'POST', { name: 'api_key', value: '' })
            .then(function () { return loadConfig(); })
            .then(function () { state.balance = null; renderStatusCard(); tip('密钥已清除'); });
        });
    }
    if (act === 'toggle-grab-form') { state.grabOpen = !state.grabOpen; syncGrabVisibility(); return; }
    if (act === 'toggle-notify-sec') { state.notifyOpen = !state.notifyOpen; syncNotifyVisibility(); renderNotify(); return; }
    if (act === 'load-instances') return withBusy(el, function () { return loadInstances(el, false); });
    if (act === 'load-images') return withBusy(el, function () { return loadImages(el); });
    if (act === 'pick-image') {
      setVal('lccImageId', el.getAttribute('data-id'));
      setVal('lccImageName', el.getAttribute('data-tag'));
      setVal('lccImageSummary', '已选：' + (el.textContent || ''));
      persistGrabDraft();
      return;
    }
    if (act === 'pick-gpu') {
      var id = el.getAttribute('data-gpu');
      state.gpuChecked = {};
      state.gpuChecked[id] = true;
      state.gpuOrder = [id].concat(state.gpuOrder.filter(function (x) { return x !== id; }));
      var mem = el.getAttribute('data-mem');
      if (mem) setVal('lccVideoMemory', String(mem).replace(/G$/, '') + 'G');
      renderGpu(); persistGrabDraft();
      return;
    }
    if (act === 'preset') { applyPreset(el.getAttribute('data-id')); return; }
    if (act === 'gpu-up' || act === 'gpu-down') {
      var gid = el.getAttribute('data-gpu');
      var idx = state.gpuOrder.indexOf(gid);
      var to = idx + (act === 'gpu-up' ? -1 : 1);
      if (idx >= 0 && to >= 0 && to < state.gpuOrder.length) {
        var tmp = state.gpuOrder[idx]; state.gpuOrder[idx] = state.gpuOrder[to]; state.gpuOrder[to] = tmp;
        renderGpu(); persistGrabDraft();
      }
      return;
    }
    if (act === 'interval') { setVal('lccInterval', el.getAttribute('data-sec')); persistGrabDraft(); return; }
    if (act === 'save-config') return withBusy(el, function () { return saveConfig(false); });
    if (act === 'grab') {
      return withBusy(el, async function () {
        formError('');
        await saveConfig(true);
        var d = await req('/api/lightcc/grab', 'POST', {});
        state.status = Object.assign({}, state.status || {}, { job: d.job });
        state.jobSig = '';
        renderJob();
        tip('已开始抢卡，抢到会通知你');
      });
    }
    if (act === 'cancel') return withBusy(el, function () { return req('/api/lightcc/grab/cancel', 'POST', {}).then(function () { return refreshStatus(); }); });
    if (act === 'destroy') {
      return confirmBox({ title: '销毁 LightCC 实例', message: '销毁不可恢复，应用与数据都会被删除并停止计费，确定吗？' })
        .then(function (ok) { return ok ? req('/api/lightcc/destroy', 'POST', { confirm: true }) : null; })
        .then(function (r) { if (r) { state.jobSig = ''; return refreshStatus().then(function () { tip('实例已销毁'); }); } });
    }
    if (act === 'stop') {
      return confirmBox({ title: '关机（保留应用）', message: '关机后应用还在，可能仍有存储费用；要彻底停费请点「销毁实例」。确定关机吗？' })
        .then(function (ok) { return ok ? req('/api/lightcc/stop', 'POST', { confirm: true }) : null; })
        .then(function (r) { if (r) tip('已发送关机指令'); });
    }
    if (act === 'start') return withBusy(el, function () { return req('/api/lightcc/start', 'POST', {}).then(function () { tip('已发送开机指令'); }); });
    if (act === 'extend') return withBusy(el, function () {
      return req('/api/lightcc/schedule', 'POST', { extend_hours: Number(el.getAttribute('data-hours') || 1) })
        .then(function () { state.jobSig = ''; return refreshStatus().then(function () { tip('已延时'); }); });
    });
    if (act === 'cancel-destroy') return withBusy(el, function () {
      return req('/api/lightcc/schedule', 'POST', { cancel: true })
        .then(function () { state.jobSig = ''; return refreshStatus().then(function () { tip('已取消定时销毁'); }); });
    });
    if (act === 'notify-add') {
      var sel = $('lccNotifyAddType');
      if (sel && sel.value && state.notifyAdded.indexOf(sel.value) < 0) {
        state.notifyAdded.push(sel.value);
        renderNotifyAddBar(); renderNotify(); persistGrabDraft();
      }
      return;
    }
    if (act === 'notify-remove') {
      var ch = el.getAttribute('data-ch');
      state.notifyAdded = state.notifyAdded.filter(function (x) { return x !== ch; });
      renderNotifyAddBar(); renderNotify(); persistGrabDraft();
      return;
    }
    if (act === 'notify-save') return withBusy(el, function () { return saveChannel(el.getAttribute('data-ch')); });
    if (act === 'notify-test') return withBusy(el, async function () {
      var ch = el.getAttribute('data-ch');
      await saveChannel(ch);
      var r = await req('/api/lightcc/notify/test', 'POST', { channel: ch });
      state.notifyResult[ch] = r;
      renderNotify();
      tip(r.ok ? '测试通知已发送' : '测试失败：' + (r.detail || ''), !r.ok);
    });
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(async function () {
      await refreshStatus();
      if (!state.status || !state.status.job || ACTIVE_PHASES.indexOf(phaseOf(state.status.job)) >= 0) {
        await refreshBalance(false);
      }
      schedulePoll();
    }, isActive(job()) ? 5000 : 15000);
  }

  function draftFromEvent(t) {
    if (!t || !t.id || String(t.id).indexOf('lcc') !== 0) return;
    if (String(t.id).indexOf('lccN_') === 0 || t.id === 'lccApiKey') return;
    persistGrabDraft();
  }

  function boot() {
    document.addEventListener('click', function (ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!el) return;
      var act = el.getAttribute('data-act');
      if (act) {
        /* 复选框别 preventDefault：否则浏览器会把选中态弹回点击前（开关看着没开） */
        if (!(el.tagName === 'INPUT' && el.type === 'checkbox')) ev.preventDefault();
        onAction(act, el).catch(function () {});
      }
    });
    document.addEventListener('change', function (ev) {
      var t = ev.target;
      if (!t) return;
      if (t.getAttribute && t.getAttribute('data-gpu')) {
        state.gpuChecked[t.getAttribute('data-gpu')] = !!t.checked;
        renderGpu(); persistGrabDraft();
      }
      if (t.id === 'lccBalancePrivacy') {
        var on = !!t.checked;
        syncPrivacy(on);
        req('/api/lightcc/config', 'PUT', { balance_privacy: on })
          .then(function () { tip(on ? '余额保密已开' : '余额保密已关'); })
          .catch(function (e) { syncPrivacy(!on); tip('保存失败：' + e.message, true); });
      }
      if (t.getAttribute && t.getAttribute('data-field') === 'enabled') {
        var card = t.closest('[data-card]');
        if (card) card.classList.toggle('on', !!t.checked);
      }
      draftFromEvent(t);
    });
    document.addEventListener('input', function (ev) {
      if (ev.target && ev.target.classList) ev.target.classList.remove('xgy-invalid');
      draftFromEvent(ev.target);
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { refreshStatus(); schedulePoll(); }
    });
    setInterval(tickJob, 1000);
    loadConfig().then(async function () {
      initNotifyAdded();
      renderNotify();
      paintDirty();
      await refreshStatus();
      await Promise.all([refreshBalance(false), loadInstances(null, true)]);
      schedulePoll();
    }).catch(function (e) { tip('读取配置失败：' + (e.message || e), true); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
