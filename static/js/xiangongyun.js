/* 云端 GPU（仙宫云）整页：令牌 / 余额、一键抢卡、通知渠道、实例与通知记录。
 * 设置弹窗以 iframe ?embed=1 载入本页（app-nav.js 摘侧栏、shell.css 藏顶栏标题），
 * 整页打开时是同一份实现，不写第二套表单（AGENTS R20）。
 * 数据全部走同源 /api/xiangongyun/*；密钥只写不回显（has_secret 只是占位提示）。
 * 轮询只重画任务面板 / 余额读数 / 通知记录，不碰表单输入——用户正在填的东西
 * 不能被 2 秒一轮的状态刷新抽走。 */
(function () {
  'use strict';

  /* 链接以服务端 config.links 为准，这里只是 config 还没回来时的兜底（与页面文案同一组地址） */
  var FALLBACK_LINKS = {
    register: 'https://www.xiangongyun.com/register/F5ITKQ',
    token_page: 'https://www.xiangongyun.com/console/user/accesstoken',
    image_page: 'https://www.xiangongyun.com/image/detail/bde10520-b973-44de-bdad-e49d3581f662',
    recharge: ''
  };
  var PHASE_LABEL = {
    grabbing: '抢卡中', queued: '排队中', pending: '等待中', deploying: '部署中',
    booting: '开机中', starting: '启动中', running: '运行中', idle: '空闲',
    stopped: '已关机', shutdown: '已关机', off: '已关机', stop: '已关机',
    releasing: '释放中', destroying: '销毁中', destroyed: '已销毁',
    failed: '失败', error: '异常', done: '已完成', cancelled: '已取消', canceled: '已取消'
  };
  var ACTIVE_PHASES = ['grabbing', 'queued', 'pending', 'deploying', 'booting',
    'starting', 'releasing', 'destroying', 'running'];
  var CANCELLABLE = ['grabbing', 'queued', 'pending', 'deploying'];
  var BOOTABLE = ['stopped', 'shutdown', 'off', 'stop'];
  var TERMINAL = ['destroyed', 'failed', 'error', 'done', 'cancelled', 'canceled'];

  /* 通知四渠道的字段表：渲染、收集、校验都读这一份，卡片之间不各写一套。
     secret 是 /secret 的 name，值只写不回显；留空 = 不改。 */
  var CHANNELS = [  // hardcode-ok: 通知表单字段表是界面渲染细节，不是模型/工具清单
    { id: 'email', label: '邮件（SMTP）', secret: 'smtp_pass', secretLabel: 'SMTP 密码 / 授权码',
      desc: '用自己的邮箱服务器发信；多数邮箱要先开 SMTP 并用授权码，不是登录密码。',
      fields: [
        { key: 'host', label: 'SMTP 服务器', type: 'text', placeholder: 'smtp.example.com', wide: true },
        { key: 'port', label: '端口', type: 'number', placeholder: '465' },
        { key: 'ssl', label: 'SSL', type: 'checkbox' },
        { key: 'username', label: '账号', type: 'text', placeholder: 'you@example.com' },
        { key: 'from', label: '发件人', type: 'email', placeholder: 'you@example.com' },
        { key: 'to', label: '收件人', type: 'email', placeholder: 'you@example.com', wide: true }
      ] },
    { id: 'feishu', label: '飞书机器人', secret: 'feishu_secret', secretLabel: '签名密钥（可选）',
      desc: '飞书群里添加「自定义机器人」，把 webhook 地址贴进来；开了签名校验再填密钥。',
      fields: [
        { key: 'webhook', label: '机器人 Webhook', type: 'url', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/…', wide: true }
      ] },
    { id: 'qq', label: 'QQ（OneBot）', secret: 'onebot_token', secretLabel: 'OneBot 访问令牌（可选）',
      desc: '走 OneBot v11 协议：先自己跑一个 OneBot 实现（如 NapCat、Lagrange 等），填它的 HTTP 地址，再填接收的 QQ 号或群号。',
      fields: [
        { key: 'onebot_url', label: 'OneBot HTTP 地址', type: 'url', placeholder: 'http://127.0.0.1:3000', wide: true },  // hardcode-ok: 输入框占位示例，不是写死的服务地址
        { key: 'user_id', label: '接收 QQ 号', type: 'text', placeholder: '私聊接收填这个' },
        { key: 'group_id', label: '接收群号', type: 'text', placeholder: '发到群里填这个' }
      ] },
    { id: 'webhook', label: '通用 Webhook', secret: 'webhook_secret', secretLabel: '签名密钥（可选）',
      desc: '企业微信、钉钉、Telegram 等没有单独的卡，都用这个：事件会以 JSON POST 到下面的地址。',
      fields: [
        { key: 'url', label: 'Webhook URL', type: 'url', placeholder: 'https://example.com/hook', wide: true }
      ] }
  ];
  var CHANNEL_LABEL = { email: '邮件', feishu: '飞书', qq: 'QQ', webhook: 'Webhook' };

  var state = {
    config: null, status: null, statusAt: 0, balance: null, nickname: '',
    gpuOrder: [], gpuChecked: {}, notifyResult: {},
    statusSig: '', jobSig: '', logSig: '', pollTimer: 0, loadingStatus: false
  };

  function $(id) { return document.getElementById(id); }
  function esc(v) { return window.TingyinDOM.esc(v); }
  async function api(path, method, body) { return window.TingyinAPI.json(path, method, body); }

  /* 轻提示只有一份实现：全局 TingyinDOM.toast 队列（连发叠加、aria-live、
     错误停留更久），本页不再自带单槽，错误不会被随后的成功顶掉。 */
  function toast(msg, bad) { return window.TingyinDOM.toast(msg, bad); }
  function confirmBox(opts) {
    if (window.siteConfirm) return window.siteConfirm(opts);
    return Promise.resolve(window.confirm((opts.title || '') + '\n' + (opts.message || '')));
  }
  function links() {
    var l = (state.config && state.config.links) || {};
    return {
      register: l.register || FALLBACK_LINKS.register,
      token_page: l.token_page || FALLBACK_LINKS.token_page,
      image_page: l.image_page || FALLBACK_LINKS.image_page,
      recharge: l.recharge || FALLBACK_LINKS.recharge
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
    return isFinite(n) ? n : (fallback == null ? 0 : fallback);
  }
  function money(v) {
    if (v == null || v === '' || !isFinite(Number(v))) return '—';
    return '¥' + Number(v).toFixed(2);
  }
  function fmtDur(sec) {
    sec = Math.max(0, Math.floor(num(sec)));
    if (sec < 60) return sec + ' 秒';
    var m = Math.floor(sec / 60), s = sec % 60;
    if (m < 60) return m + ' 分' + (s ? ' ' + s + ' 秒' : '');
    var h = Math.floor(m / 60);
    m = m % 60;
    if (h < 24) return h + ' 小时' + (m ? ' ' + m + ' 分' : '');
    return Math.floor(h / 24) + ' 天 ' + (h % 24) + ' 小时';
  }
  /* 时间字段可能是 ISO 字符串、秒或毫秒时间戳，统一成 Date；认不出来返回 null */
  function toDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v);
    var d = new Date(String(v));
    return isNaN(d.getTime()) ? null : d;
  }
  function fmtTime(v) {
    var d = toDate(v);
    if (!d) return v ? String(v) : '—';
    function p(n) { return ('0' + n).slice(-2); }
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function safeUrl(v) {
    var s = String(v || '');
    return /^https?:\/\//i.test(s) ? s : '';
  }
  /* config 两种形状都认：契约的扁平版，与服务端 {config:{…}, links, gpu_models, job} 版。
     统一摊平成扁平版再用，路由层怎么包都不影响本页。 */
  function normalizeConfig(d) {
    if (!d || typeof d !== 'object') return null;
    var inner = (d.config && typeof d.config === 'object') ? d.config : {};
    var out = Object.assign({}, inner, d);
    delete out.config;
    ['has_token', 'token_hint', 'links', 'gpu_models', 'job', 'presets'].forEach(function (k) {
      if (d[k] !== undefined) out[k] = d[k];
      else if (inner[k] !== undefined) out[k] = inner[k];
    });
    return out;
  }
  function applyConfigResponse(d) {
    var cfg = normalizeConfig(d);
    if (cfg && ('has_token' in cfg || 'gpu_models' in cfg || 'notify' in cfg)) {
      state.config = cfg;
      return true;
    }
    return false;
  }
  function gpuLabel(id) {
    var models = (state.config && state.config.gpu_models) || [];
    for (var i = 0; i < models.length; i++) {
      if (String(models[i].id) === String(id)) return models[i].label || String(id);
    }
    return String(id || '—');
  }

  /* ------------------------------------------------------------ 顶部状态卡 */

  function tokenRowHtml(editing) {
    return '<div class="xgy-token-row"' + (editing ? '' : ' hidden') + ' id="xgyTokenRow">'
      + '<input type="password" id="xgyTokenInput" autocomplete="off" spellcheck="false"'
      + ' placeholder="粘贴仙宫云访问令牌">'
      + '<button class="btn primary" type="button" data-act="save-token">保存令牌</button>'
      + '</div>';
  }
  function renderStatusCard(force) {
    var card = $('xgyStatusCard');
    if (!card) return;
    var cfg = state.config;
    var sig = cfg ? [cfg.has_token ? 1 : 0, cfg.token_hint || ''].join('|') : 'none';
    if (!force && sig === state.statusSig) { paintBalance(); return; }
    state.statusSig = sig;
    var lk = links();
    if (!cfg) {
      card.innerHTML = '<h2>云端 GPU 还没读到配置</h2>'
        + '<p>服务端接口暂时没响应，稍后重试；本机画布与 ComfyUI 不受影响。</p>'
        + '<div class="xgy-token-row"><button class="btn primary" type="button" data-act="reload-config">重新读取</button></div>';
      return;
    }
    if (!cfg.has_token) {
      card.innerHTML = '<h2>租一台云端 GPU，本地不用显卡也能跑</h2>'
        + '<p>通过仙宫云租卡：抢到卡后自动部署听音画布集成版镜像，画布与 ComfyUI 打开就能用，'
        + '生成任务切到云端机器上跑。新用户额度、活动与价格以仙宫云平台为准，参考价以仙宫云为准。</p>'
        + '<div class="xgy-steps">'
        + '<div><b>1.</b> <a class="xgy-link" href="' + esc(lk.register) + '" target="_blank" rel="noopener">注册仙宫云账号</a>并充值（新用户额度以平台为准）</div>'
        + '<div><b>2.</b> 到 <a class="xgy-link" href="' + esc(lk.token_page) + '" target="_blank" rel="noopener">访问令牌页</a>创建一个令牌，粘贴到下面保存</div>'
        + '<div><b>3.</b> 回到本页点「一键抢卡部署」；镜像用的是 <a class="xgy-link" href="' + esc(lk.image_page) + '" target="_blank" rel="noopener">听音画布集成版 v2</a>，不用自己装环境</div>'
        + '</div>'
        + tokenRowHtml(true)
        + '<p class="xgy-note">令牌只保存在本机服务端、只用于调用仙宫云接口，本页不会回显明文。</p>';
      return;
    }
    card.innerHTML = '<div class="xgy-balance-row">'
      + '<div class="xgy-balance"><b id="xgyBalance">—</b><span>仙宫云余额'
      + (state.nickname ? ' · ' + esc(state.nickname) : '') + '</span></div>'
      + '<div class="xgy-status-meta">'
      + '<div>访问令牌 <code>' + esc(cfg.token_hint || '已保存') + '</code></div>'
      + '<div id="xgyBalanceWarn" hidden></div>'
      + '</div>'
      + '<div class="xgy-status-acts">'
      + '<button class="btn ghost" type="button" data-act="refresh-balance">刷新余额</button>'
      + (lk.recharge ? '<a class="btn primary" href="' + esc(lk.recharge) + '" target="_blank" rel="noopener">去充值</a>' : '')
      + '<a class="btn ghost" href="' + esc(lk.token_page) + '" target="_blank" rel="noopener">令牌页</a>'
      + '<button class="btn ghost" type="button" data-act="toggle-token-edit">更换令牌</button>'
      + '<button class="btn danger" type="button" data-act="clear-token">清除令牌</button>'
      + '</div></div>'
      + tokenRowHtml(false);
    paintBalance();
  }
  function paintBalance() {
    var el = $('xgyBalance');
    if (!el) return;
    var bal = state.balance;
    if (bal == null && state.status && state.status.balance != null) bal = state.status.balance;
    el.textContent = bal == null ? '—' : money(bal);
    var warnAt = state.config ? num(state.config.balance_warn_cny) : 0;
    var low = bal != null && warnAt > 0 && Number(bal) < warnAt;
    el.classList.toggle('warn', low);
    var warn = $('xgyBalanceWarn');
    if (warn) {
      warn.hidden = !low;
      warn.textContent = low ? '余额已低于提醒线 ' + money(warnAt) + '，记得充值，别让机器中途停机。' : '';
    }
  }
  async function refreshBalance(manual) {
    if (!state.config || !state.config.has_token) return;
    try {
      var d = await api('/api/xiangongyun/balance');
      var bal = (d && typeof d === 'object') ? d.balance : d;
      if (bal && typeof bal === 'object') bal = bal.amount != null ? bal.amount : bal.value;
      state.balance = bal != null && isFinite(Number(bal)) ? Number(bal) : null;
      if (d && d.nickname) state.nickname = String(d.nickname);
      paintBalance();
      if (manual) toast('余额已刷新：' + money(state.balance));
    } catch (e) {
      if (manual) toast('刷新余额失败：' + e.message, true);
    }
  }

  /* ------------------------------------------------------------ GPU 优先级 */

  function initGpuState(cfg) {
    var models = cfg.gpu_models || [];
    var priority = (cfg.gpu_priority || []).map(String);
    var order = priority.filter(function (id) {
      return models.some(function (m) { return String(m.id) === id; });
    });
    models.forEach(function (m) {
      if (order.indexOf(String(m.id)) < 0) order.push(String(m.id));
    });
    state.gpuOrder = order;
    state.gpuChecked = {};
    /* 首次使用（还没令牌）且服务端没给优先级时，预选前三档，顺序即服务端型号表顺序 */
    var preselect = !priority.length && !cfg.has_token;
    order.forEach(function (id, i) {
      state.gpuChecked[id] = priority.indexOf(id) >= 0 || (preselect && i < 3);
    });
  }
  function renderGpu() {
    var host = $('xgyGpuList');
    if (!host) return;
    var models = (state.config && state.config.gpu_models) || [];
    if (!models.length) {
      host.innerHTML = '<div class="xgy-empty">服务端还没下发可选型号，刷新页面再看。</div>';
      return;
    }
    var rank = 0;
    host.innerHTML = state.gpuOrder.map(function (id, idx) {
      var m = models.filter(function (x) { return String(x.id) === id; })[0] || { id: id, label: id };
      var on = !!state.gpuChecked[id];
      if (on) rank += 1;
      var price = m.price != null && isFinite(Number(m.price))
        ? '<span class="xgy-gpu-price">参考 <b>' + money(m.price) + '/h</b> + 镜像费 ¥0.20/h</span>' : '';
      return '<div class="xgy-gpu-row' + (on ? ' on' : '') + '">'
        + '<span class="xgy-gpu-rank">' + (on ? rank : '·') + '</span>'
        + '<input type="checkbox" data-gpu-check="' + esc(id) + '"' + (on ? ' checked' : '')
        + ' aria-label="抢 ' + esc(m.label || id) + '">'
        + '<div class="xgy-gpu-main"><b>' + esc(m.label || id) + '</b>'
        + '<span>' + (on ? '第 ' + rank + ' 优先' : '未勾选，不会抢这一档') + '</span></div>'
        + price
        + '<div class="xgy-gpu-move">'
        + '<button type="button" data-act="gpu-up" data-id="' + esc(id) + '" title="上移"'
        + ' aria-label="上移 ' + esc(m.label || id) + '"'
        + (idx === 0 ? ' disabled' : '') + '>↑</button>'
        + '<button type="button" data-act="gpu-down" data-id="' + esc(id) + '" title="下移"'
        + ' aria-label="下移 ' + esc(m.label || id) + '"'
        + (idx === state.gpuOrder.length - 1 ? ' disabled' : '') + '>↓</button>'
        + '</div></div>';
    }).join('');
  }
  function renderPresets() {
    var host = $('xgyPresets');
    if (!host) return;
    var presets = (state.config && state.config.presets) || [];
    host.innerHTML = presets.filter(function (p) { return p && p.gpu_priority; })
      .map(function (p) {
        return '<button class="btn ghost" type="button" data-act="gpu-preset" data-id="'
          + esc(p.id || '') + '">' + esc(p.label || p.id || '预设') + '</button>';
      }).join('');
  }
  function applyPreset(id) {
    var presets = (state.config && state.config.presets) || [];
    var preset = presets.filter(function (p) { return String(p.id) === String(id); })[0];
    if (!preset || !preset.gpu_priority) return;
    var wanted = preset.gpu_priority.map(String).filter(function (x) {
      return state.gpuOrder.indexOf(x) >= 0;
    });
    state.gpuOrder = wanted.concat(state.gpuOrder.filter(function (x) {
      return wanted.indexOf(x) < 0;
    }));
    state.gpuChecked = {};
    wanted.forEach(function (x) { state.gpuChecked[x] = true; });
    renderGpu();
    persistGrabDraft();
    toast('已套用「' + (preset.label || '预设') + '」，保存或抢卡时生效');
  }
  /* 重画 GPU 列表会销毁被点的控件，焦点不能掉回 BODY（QA 2026-12-18）：
     操作后把焦点还给同一型号的原控件；原控件到边禁用了就给反方向按钮，
     再不行给勾选框。 */
  function focusGpuControl(act, id) {
    var host = $('xgyGpuList');
    if (!host) return;
    var candidates = [];
    Array.prototype.forEach.call(host.querySelectorAll('[data-act], [data-gpu-check]'),
      function (el) {
        var elId = el.getAttribute('data-id') || el.getAttribute('data-gpu-check');
        if (String(elId) === String(id)) candidates.push(el);
      });
    var pick = candidates.filter(function (el) {
      return el.getAttribute('data-act') === act && !el.disabled;
    })[0] || candidates.filter(function (el) { return !el.disabled; })[0];
    if (pick) pick.focus();
  }
  function moveGpu(id, dir) {
    var i = state.gpuOrder.indexOf(String(id));
    var j = i + dir;
    if (i < 0 || j < 0 || j >= state.gpuOrder.length) return;
    var t = state.gpuOrder[i];
    state.gpuOrder[i] = state.gpuOrder[j];
    state.gpuOrder[j] = t;
    renderGpu();
    focusGpuControl(dir < 0 ? 'gpu-up' : 'gpu-down', id);
    persistGrabDraft();
  }

  /* ------------------------------------------------------------ 表单收集 */

  function setVal(id, v) { var el = $(id); if (el && v != null) el.value = v; }
  function fillForm(cfg) {
    setVal('xgyImageId', cfg.image_id || '');
    setVal('xgyImageType', cfg.image_type || '');
    setVal('xgyMaxWait', cfg.max_wait_hours);
    setVal('xgyInterval', cfg.grab_interval_seconds != null ? cfg.grab_interval_seconds : 20);
    setVal('xgyBudget', cfg.budget_cny);
    setVal('xgyAutoDestroy', cfg.auto_destroy_hours);
    setVal('xgyBalanceWarn', cfg.balance_warn_cny);
    var sw = $('xgyAutoSwitch');
    if (sw) sw.checked = cfg.auto_switch_channel !== false;
    setVal('xgyGpuCount', cfg.gpu_count);
    setVal('xgyDataCenter', cfg.data_center_id);
    var st = $('xgyStorage');
    if (st) st.checked = cfg.storage !== false;
    setVal('xgyCanvasPort', cfg.canvas_port);
    setVal('xgyComfyPort', cfg.comfy_port);
    /* 服务端存的是字节（预设 20GB），页面按 GB 填；小数值就当已经是 GB */
    var disk = Number(cfg.system_disk_expand_size);
    if (isFinite(disk)) {
      setVal('xgyDiskExpandSize', disk > 10000 ? Math.round(disk / 1073741824 * 10) / 10 : disk);
    }
    setVal('xgyIdleDestroy', cfg.idle_destroy_minutes);
    setVal('xgyRemindBefore', cfg.remind_before_minutes);
    var de = $('xgyDiskExpand');
    if (de) de.checked = !!cfg.system_disk_expand;
  }
  function formError(msg, id) {
    var err = $('xgyGrabErr');
    if (err) { err.textContent = msg; err.hidden = false; }
    if (id && $(id)) {
      $(id).classList.add('xgy-invalid');
      $(id).focus();
    }
    toast(msg, true);
    return null;
  }
  function clearFormError() {
    var err = $('xgyGrabErr');
    if (err) err.hidden = true;
    Array.prototype.forEach.call(document.querySelectorAll('.xgy-invalid'), function (el) {
      el.classList.remove('xgy-invalid');
    });
  }
  /* 数字字段：必填的空/负数直接报行内错误；高级项留空 = 不进 patch（保持服务端现值） */
  function readNum(id, label, opts) {
    opts = opts || {};
    var el = $(id);
    var raw = el ? String(el.value).trim() : '';
    if (raw === '') {
      if (opts.required) throw { msg: '「' + label + '」不能为空', id: id };
      return undefined;
    }
    var n = Number(raw);
    if (!isFinite(n)) throw { msg: '「' + label + '」要填数字', id: id };
    if (opts.int) n = Math.round(n);
    if (opts.min != null && n < opts.min) throw { msg: '「' + label + '」不能小于 ' + opts.min, id: id };
    if (opts.max != null && n > opts.max) throw { msg: '「' + label + '」不能大于 ' + opts.max, id: id };
    return n;
  }
  function collectConfig() {
    clearFormError();
    try {
      var priority = state.gpuOrder.filter(function (id) { return state.gpuChecked[id]; });
      if (!priority.length) throw { msg: '至少勾选一档 GPU 型号再抢卡', id: null };
      var imageId = String(($('xgyImageId') || {}).value || '').trim();
      if (!imageId) throw { msg: '镜像 ID 不能为空（预设是听音画布集成版 v2）', id: 'xgyImageId' };
      if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(imageId)) {
        throw { msg: '镜像 ID 格式不对：应是平台镜像页上的 UUID（形如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx），预设镜像不用改这一项', id: 'xgyImageId' };
      }
      var imageType = String(($('xgyImageType') || {}).value || '').trim();
      if (imageType && imageType !== 'private' && imageType !== 'public' && imageType !== 'community') {
        throw { msg: '镜像类型只能填 private（私有）、public（公开）或 community（社区），不确定就填 private', id: 'xgyImageType' };
      }
      var patch = {
        gpu_priority: priority,
        image_id: imageId,
        image_type: imageType,
        max_wait_hours: readNum('xgyMaxWait', '最长等待（小时）', { required: true, min: 0 }),
        grab_interval_seconds: readNum('xgyInterval', '抢卡间隔（秒）', { required: true, int: true, min: 5, max: 3600 }),
        budget_cny: readNum('xgyBudget', '预算上限（元）', { required: true, min: 0 }),
        auto_destroy_hours: readNum('xgyAutoDestroy', '部署后自动销毁（小时）', { required: true, min: 0 }),
        balance_warn_cny: readNum('xgyBalanceWarn', '余额提醒线（元）', { required: true, min: 0 }),
        auto_switch_channel: !!($('xgyAutoSwitch') && $('xgyAutoSwitch').checked),
        storage: !!($('xgyStorage') && $('xgyStorage').checked),
        system_disk_expand: !!($('xgyDiskExpand') && $('xgyDiskExpand').checked)
      };
      var diskGb = readNum('xgyDiskExpandSize', '系统盘扩容（GB）', { min: 0 });
      var opt = {
        gpu_count: readNum('xgyGpuCount', 'GPU 数量', { int: true, min: 1 }),
        data_center_id: readNum('xgyDataCenter', '数据中心 ID', { int: true, min: 0 }),
        canvas_port: readNum('xgyCanvasPort', '画布端口', { int: true, min: 1, max: 65535 }),
        comfy_port: readNum('xgyComfyPort', 'ComfyUI 端口', { int: true, min: 1, max: 65535 }),
        /* 页面填 GB，服务端存字节 */
        system_disk_expand_size: diskGb === undefined ? undefined : Math.round(diskGb * 1073741824),
        idle_destroy_minutes: readNum('xgyIdleDestroy', '闲置自动销毁（分钟）', { int: true, min: 0 }),
        remind_before_minutes: readNum('xgyRemindBefore', '销毁前提醒（分钟）', { int: true, min: 0 })
      };
      Object.keys(opt).forEach(function (k) { if (opt[k] !== undefined) patch[k] = opt[k]; });
      return patch;
    } catch (e) {
      if (e && e.msg) return formError(e.msg, e.id);
      throw e;
    }
  }
  async function saveConfig() {
    var patch = collectConfig();
    if (!patch) return false;
    var cfg = await api('/api/xiangongyun/config', 'PUT', patch);
    if (applyConfigResponse(cfg)) renderStatusCard(false);
    markGrabSaved();
    return true;
  }

  /* ------------------------------------------------------------ 表单草稿
   * 与设置弹窗同口径（保留草稿、不打断）：改了没保存就离开本页，回来还在，
   * 挂「有未保存改动」提醒，点保存才生效。草稿只进 sessionStorage（关标签
   * 即清），密钥 / 令牌永不进草稿。草稿记着它基于哪份服务端配置：服务端
   * 已被别处改过时旧草稿直接丢弃，不盖新值。 */
  var GRAB_FIELDS = ['xgyImageId', 'xgyImageType', 'xgyMaxWait', 'xgyInterval',
    'xgyBudget', 'xgyAutoDestroy', 'xgyBalanceWarn', 'xgyGpuCount',
    'xgyDataCenter', 'xgyCanvasPort', 'xgyComfyPort', 'xgyDiskExpandSize',
    'xgyIdleDestroy', 'xgyRemindBefore'];
  var GRAB_SWITCHES = ['xgyAutoSwitch', 'xgyStorage', 'xgyDiskExpand'];
  var draftBase = { grab: '', notify: '' };

  function snapshotGrab() {
    var fields = {};
    GRAB_FIELDS.forEach(function (id) { fields[id] = $(id) ? $(id).value : ''; });
    GRAB_SWITCHES.forEach(function (id) { fields[id] = !!($(id) && $(id).checked); });
    return { fields: fields, gpuOrder: state.gpuOrder.slice(),
      gpuChecked: Object.assign({}, state.gpuChecked) };
  }
  function applyGrabSnapshot(v) {
    if (!v || typeof v !== 'object') return;
    var fields = v.fields || {};
    GRAB_FIELDS.forEach(function (id) {
      if ($(id) && fields[id] != null) $(id).value = fields[id];
    });
    GRAB_SWITCHES.forEach(function (id) {
      if ($(id) && fields[id] != null) $(id).checked = !!fields[id];
    });
    if (Array.isArray(v.gpuOrder) && v.gpuOrder.length) {
      var known = v.gpuOrder.map(String).filter(function (id) {
        return state.gpuOrder.indexOf(id) >= 0;
      });
      state.gpuOrder = known.concat(state.gpuOrder.filter(function (id) {
        return known.indexOf(id) < 0;
      }));
    }
    if (v.gpuChecked && typeof v.gpuChecked === 'object') {
      state.gpuChecked = {};
      state.gpuOrder.forEach(function (id) {
        state.gpuChecked[id] = !!v.gpuChecked[id];
      });
    }
    renderGpu();
  }
  function snapshotNotify() {
    var out = {};
    CHANNELS.forEach(function (ch) {
      var card = document.querySelector('[data-card="' + ch.id + '"]');
      var row = {};
      if (card) {
        Array.prototype.forEach.call(card.querySelectorAll('[data-field]'),
          function (el) {
            row[el.getAttribute('data-field')] =
              el.type === 'checkbox' ? !!el.checked : el.value;
          });
      }
      out[ch.id] = row;
    });
    return out;
  }
  function applyNotifySnapshot(v) {
    if (!v || typeof v !== 'object') return;
    CHANNELS.forEach(function (ch) {
      var row = v[ch.id];
      var card = document.querySelector('[data-card="' + ch.id + '"]');
      if (!row || !card) return;
      Array.prototype.forEach.call(card.querySelectorAll('[data-field]'),
        function (el) {
          var key = el.getAttribute('data-field');
          if (row[key] == null) return;
          if (el.type === 'checkbox') el.checked = !!row[key];
          else el.value = row[key];
        });
      card.classList.toggle('on', !!row.enabled);
    });
  }
  function draftStore(key, value) {
    try {
      if (value == null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
    } catch (e) { /* 存不了草稿不挡填表 */ }
  }
  function draftRead(key) {
    try {
      var raw = sessionStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function paintDirty() {
    var dirty = !!(draftRead('xgy-draft-grab') || draftRead('xgy-draft-notify'));
    Array.prototype.forEach.call(document.querySelectorAll('.xgy-dirty-note'),
      function (el) { el.hidden = !dirty; });
  }
  function persistDraft(kind, snapshot) {
    if (!draftBase[kind]) return;
    var cur = snapshot();
    if (JSON.stringify(cur) === draftBase[kind]) draftStore('xgy-draft-' + kind, null);
    else draftStore('xgy-draft-' + kind, { base: draftBase[kind], values: cur });
    paintDirty();
  }
  function persistGrabDraft() { persistDraft('grab', snapshotGrab); }
  function persistNotifyDraft() { persistDraft('notify', snapshotNotify); }
  function markGrabSaved() {
    draftBase.grab = JSON.stringify(snapshotGrab());
    draftStore('xgy-draft-grab', null);
    paintDirty();
  }
  function markNotifySaved(chId) {
    if (!draftBase.notify) return;
    var base = {};
    try { base = JSON.parse(draftBase.notify); } catch (e) { base = {}; }
    base[chId] = snapshotNotify()[chId];
    draftBase.notify = JSON.stringify(base);
    persistNotifyDraft();
  }
  function initDrafts() {
    draftBase.grab = JSON.stringify(snapshotGrab());
    draftBase.notify = JSON.stringify(snapshotNotify());
    var restored = false;
    [['grab', applyGrabSnapshot], ['notify', applyNotifySnapshot]]
      .forEach(function (pair) {
        var draft = draftRead('xgy-draft-' + pair[0]);
        if (!draft) return;
        if (draft.base !== draftBase[pair[0]]
            || JSON.stringify(draft.values) === draftBase[pair[0]]) {
          draftStore('xgy-draft-' + pair[0], null);  // 服务端已变 / 无差异：丢弃
          return;
        }
        pair[1](draft.values);
        restored = true;
      });
    paintDirty();
    if (restored) toast('已恢复未保存的草稿，点「保存」才生效');
  }

  /* ------------------------------------------------------------ 当前任务 */

  function elapsedOf(j) {
    var base = j.elapsed_seconds != null ? num(j.elapsed_seconds) : null;
    if (base == null) {
      var start = toDate(j.deployed_at || j.started_at);
      base = start ? Math.max(0, (Date.now() - start.getTime()) / 1000) : 0;
      return base;
    }
    return base + Math.max(0, (Date.now() - state.statusAt) / 1000);
  }
  function destroyInOf(j) {
    if (j.destroy_in_seconds != null) {
      return num(j.destroy_in_seconds) - Math.max(0, (Date.now() - state.statusAt) / 1000);
    }
    var at = toDate(j.destroy_at || (state.config && state.config.destroy_at));
    return at ? (at.getTime() - Date.now()) / 1000 : null;
  }
  function tickJob() {
    var j = job();
    if (!j) return;
    var el = document.querySelector('[data-tick="elapsed"]');
    if (el) el.textContent = fmtDur(elapsedOf(j));
    var dn = document.querySelector('[data-tick="destroy-in"]');
    if (dn) {
      var left = destroyInOf(j);
      dn.textContent = left == null ? '不定时' : (left <= 0 ? '已到销毁时间' : fmtDur(left));
    }
    var nx = document.querySelector('[data-tick="next-in"]');
    if (nx && j.next_attempt_in_seconds != null) {
      var remain = num(j.next_attempt_in_seconds) - Math.max(0, (Date.now() - state.statusAt) / 1000);
      nx.textContent = fmtDur(Math.max(0, remain));
    }
  }
  function renderJob() {
    var host = $('xgyJobPanel');
    var badge = $('xgyJobBadge');
    var grabBtn = $('xgyGrabBtn');
    if (!host) return;
    var j = job();
    var phase = phaseOf(j);
    if (badge) {
      badge.textContent = j ? (PHASE_LABEL[phase] || phase || '进行中') : '无任务';
      badge.className = 'xgy-badge' + (isActive(j) ? ' live'
        : (TERMINAL.indexOf(phase) >= 0 && phase !== 'done' ? ' bad' : ''));
    }
    if (grabBtn) {
      grabBtn.disabled = isActive(j);
      grabBtn.textContent = isActive(j) ? '已有任务进行中' : '一键抢卡部署';
    }
    var side = $('xgySideText');
    if (side) side.textContent = j ? '云端 GPU · ' + (PHASE_LABEL[phase] || phase) : '云端 GPU · 无任务';
    var dot = $('xgyDot');
    if (dot) dot.classList.toggle('ok', phase === 'running');
    var count = $('xgyCount');
    if (count) count.textContent = state.config && state.config.has_token
      ? (j ? (PHASE_LABEL[phase] || phase) : '已配置令牌') : '未配置令牌';

    var sig = j ? [phase, j.instance_id || '', j.gpu_model || '', j.attempts || 0,
      j.destroy_at || '', j.canvas_url || '', j.comfy_url || '', j.last_error || '',
      j.last_attempt_at || '', j.rate_limited ? 'rl' : ''].join('|') : 'none';
    if (sig === state.jobSig) { tickJob(); return; }
    state.jobSig = sig;
    if (!j) {
      host.innerHTML = '<div class="xgy-empty">暂无云端任务。选好型号与镜像，点下面的「一键抢卡部署」开始。</div>';
      return;
    }
    var stats = '';
    if (j.gpu_model) stats += '<div><b>' + esc(gpuLabel(j.gpu_model)) + '</b><span>GPU 型号</span></div>';
    if (CANCELLABLE.indexOf(phase) >= 0 || j.attempts) {
      stats += '<div><b>' + esc(j.attempts || 0) + ' 次</b><span>已尝试</span></div>';
    }
    if (phase === 'grabbing') {
      var cur = j.current_interval_seconds != null ? j.current_interval_seconds : j.grab_interval_seconds;
      if (cur != null) {
        stats += '<div><b>' + esc(fmtDur(cur)) + '</b><span>抢卡间隔'
          + (j.rate_limited ? '（接口限流，已自动放慢）' : '') + '</span></div>';
      }
      if (j.next_attempt_in_seconds != null) {
        stats += '<div><b data-tick="next-in">' + esc(fmtDur(Math.max(0, j.next_attempt_in_seconds)))
          + '</b><span>下次尝试倒计时</span></div>';
      }
      if (j.last_attempt_at) {
        stats += '<div><b>' + esc(fmtTime(j.last_attempt_at)) + '</b><span>最近一次尝试'
          + (j.last_attempt_result ? '：' + esc(j.last_attempt_result) : '') + '</span></div>';
      }
    }
    stats += '<div><b data-tick="elapsed">' + esc(fmtDur(elapsedOf(j))) + '</b><span>'
      + (phase === 'running' ? '已运行' : '已等待') + '</span></div>';
    if (j.price_per_hour != null) {
      stats += '<div><b>' + money(j.price_per_hour) + '/h</b><span>单价（含镜像费以账单为准）</span></div>';
    }
    if (j.estimated_cost != null) {
      stats += '<div><b>' + money(j.estimated_cost) + '</b><span>预估已产生费用</span></div>';
    }
    if (phase === 'running' || j.destroy_at || j.destroy_in_seconds != null) {
      var left = destroyInOf(j);
      stats += '<div><b data-tick="destroy-in">'
        + esc(left == null ? '不定时' : (left <= 0 ? '已到销毁时间' : fmtDur(left)))
        + '</b><span>销毁倒计时' + (j.destroy_at ? '（' + esc(fmtTime(j.destroy_at)) + '）' : '') + '</span></div>';
    }
    if (j.instance_id) stats += '<div><b>' + esc(j.instance_id) + '</b><span>实例 ID</span></div>';
    if (j.deployed_at) stats += '<div><b>' + esc(fmtTime(j.deployed_at)) + '</b><span>部署时间</span></div>';

    var acts = '';
    var canvasUrl = safeUrl(j.canvas_url), comfyUrl = safeUrl(j.comfy_url);
    if (canvasUrl) acts += '<a class="btn primary" href="' + esc(canvasUrl) + '" target="_blank" rel="noopener">打开远端画布</a>';
    if (comfyUrl) acts += '<a class="btn ghost" href="' + esc(comfyUrl) + '" target="_blank" rel="noopener">打开远端 ComfyUI</a>';
    if (CANCELLABLE.indexOf(phase) >= 0) {
      acts += '<button class="btn danger" type="button" data-act="cancel-grab">取消抢卡</button>';
    }
    if (BOOTABLE.indexOf(phase) >= 0) {
      acts += '<button class="btn primary" type="button" data-act="boot">开机</button>';
    }
    var canManage = !!j.instance_id && TERMINAL.indexOf(phase) < 0 && CANCELLABLE.indexOf(phase) < 0;
    var schedule = '';
    if (canManage && phase === 'running') {
      acts += '<span class="xgy-sep"></span>'
        + '<button class="btn ghost" type="button" data-act="extend" data-hours="1">延期 +1 小时</button>'
        + '<button class="btn ghost" type="button" data-act="extend" data-hours="3">延期 +3 小时</button>'
        + '<button class="btn ghost" type="button" data-act="schedule-cancel">取消定时销毁</button>';
      schedule = '<div class="xgy-schedule"><span>或指定销毁时间</span>'
        + '<input type="datetime-local" id="xgyDestroyAt">'
        + '<button class="btn ghost" type="button" data-act="schedule-set">设置销毁时间</button></div>';
    }
    if (canManage && BOOTABLE.indexOf(phase) < 0) {
      /* 关机后 job 阶段未必变，开机入口常驻这一排，关了才点得到 */
      acts += '<span class="xgy-sep"></span>'
        + '<button class="btn ghost" type="button" data-act="boot" title="实例关机后用这个重新开机">开机</button>'
        + '<button class="btn ghost" type="button" data-act="shutdown" data-mode="keep_gpu">关机（保留 GPU）</button>'
        + '<button class="btn ghost" type="button" data-act="shutdown" data-mode="release_gpu">关机释放 GPU</button>';
    }
    if (canManage) {
      acts += '<button class="btn danger" type="button" data-act="destroy">销毁实例</button>';
    }

    host.innerHTML = '<div class="xgy-job' + (isActive(j) ? ' live' : '')
      + (TERMINAL.indexOf(phase) >= 0 && phase !== 'done' ? ' bad' : '') + '">'
      + '<div class="xgy-job-head"><b>' + esc(PHASE_LABEL[phase] || phase || '进行中') + '</b>'
      + (phase === 'grabbing' ? '<span class="xgy-badge live">每 2 秒自动刷新</span>' : '')
      + '</div>'
      + '<div class="xgy-job-stats">' + stats + '</div>'
      + (j.last_error ? '<p class="xgy-job-err">最近错误：' + esc(j.last_error) + '</p>' : '')
      + (acts ? '<div class="xgy-job-acts">' + acts + '</div>' : '')
      + schedule
      + '</div>';
  }
  function renderNotifyLog() {
    var host = $('xgyNotifyLog');
    if (!host) return;
    var j = job();
    /* 记录独立于 job（测试发送也记）：status/config 顶层 notify_log 为准，
       旧 job 里的记录兜底。两种形状都认：扁平 {channel,ok,detail,event,ts}
       与服务端 {at,event,title,results:[{channel,ok,detail}]}（摊平） */
    var source = (state.status && state.status.notify_log)
      || (state.config && state.config.notify_log)
      || (j && j.notify_log) || [];
    var rows = [];
    source.forEach(function (r) {
      if (r && Array.isArray(r.results)) {
        if (!r.results.length) {
          rows.push({ channel: '', ok: true, event: r.title || r.event, ts: r.at, detail: '' });
        }
        r.results.forEach(function (res) {
          rows.push({ channel: res.channel, ok: res.ok, detail: res.detail,
            event: r.title || r.event, ts: r.at });
        });
      } else if (r) {
        rows.push(r);
      }
    });
    var sig = rows.map(function (r) {
      return [r.channel, r.ok, r.event, r.ts, r.detail].join(':');
    }).join('|');
    if (sig === state.logSig) return;
    state.logSig = sig;
    if (!rows.length) {
      host.innerHTML = '<div class="xgy-empty">暂无记录。配好渠道后发一条测试消息，这里就能看到结果。</div>';
      return;
    }
    host.innerHTML = '<div class="xgy-table">' + rows.slice().reverse().map(function (r) {
      return '<div class="xgy-log-row"><b>' + esc(CHANNEL_LABEL[r.channel] || r.channel || '通知') + '</b>'
        + '<span class="xgy-badge ' + (r.ok ? 'ok' : 'bad') + '">' + (r.ok ? '已发送' : '失败') + '</span>'
        + (r.event ? '<span>' + esc(r.event) + '</span>' : '')
        + '<span>' + esc(fmtTime(r.ts)) + '</span>'
        + (r.detail ? '<span class="xgy-row-sub">' + esc(r.detail) + '</span>' : '')
        + '</div>';
    }).join('') + '</div>';
  }

  /* ------------------------------------------------------------ 通知渠道 */

  function channelCfg(id) {
    var n = (state.config && state.config.notify) || {};
    return n[id] || {};
  }
  function renderNotify() {
    var host = $('xgyNotifyGrid');
    if (!host) return;
    host.innerHTML = CHANNELS.map(function (ch) {
      var cfg = channelCfg(ch.id);
      var fields = ch.fields.map(function (f) {
        var v = cfg[f.key];
        if (f.type === 'checkbox') {
          return '<label class="xgy-field"><span>' + esc(f.label) + '</span>'
            + '<span class="xgy-switch"><input type="checkbox" data-ch="' + ch.id
            + '" data-field="' + f.key + '"' + (v ? ' checked' : '')
            + '><span class="xgy-switch-track"><i></i></span></span></label>';
        }
        return '<label class="xgy-field' + (f.wide ? ' xgy-wide' : '') + '"><span>' + esc(f.label) + '</span>'
          + '<input type="' + f.type + '" data-ch="' + ch.id + '" data-field="' + f.key + '"'
          + ' value="' + esc(v == null ? '' : v) + '" placeholder="' + esc(f.placeholder || '') + '"'
          + ' spellcheck="false" autocomplete="off"></label>';
      }).join('');
      var secret = '<label class="xgy-field xgy-wide"><span>' + esc(ch.secretLabel) + '</span>'
        + '<input type="password" data-ch="' + ch.id + '" data-secret="' + ch.secret + '"'
        + ' placeholder="' + (cfg.has_secret ? '已保存，留空不改' : '未保存，填了才存') + '"'
        + ' autocomplete="off" spellcheck="false">'
        + '<small>只写不回显；留空保存不会动已存的密钥。</small></label>';
      var result = state.notifyResult[ch.id];
      return '<div class="xgy-notify-card' + (cfg.enabled ? ' on' : '') + '" data-card="' + ch.id + '">'
        + '<div class="xgy-notify-head"><b>' + esc(ch.label) + '</b>'
        + '<label class="xgy-switch xgy-switch-label"><span>启用</span>'
        + '<input type="checkbox" data-ch="' + ch.id + '" data-field="enabled"'
        + (cfg.enabled ? ' checked' : '') + ' aria-label="启用' + esc(ch.label) + '">'
        + '<span class="xgy-switch-track"><i></i></span></label></div>'
        + '<p class="xgy-notify-desc">' + esc(ch.desc) + '</p>'
        + '<div class="xgy-grid">' + fields + secret + '</div>'
        + '<div class="xgy-notify-acts">'
        + '<button class="btn primary" type="button" data-act="notify-save" data-channel="' + ch.id + '">保存</button>'
        + '<button class="btn ghost" type="button" data-act="notify-test" data-channel="' + ch.id + '">发测试消息</button>'
        + (cfg.has_secret
          ? '<button class="btn danger" type="button" data-act="notify-clear-secret" data-channel="' + ch.id + '">清除密钥</button>'
          : '')
        + '</div>'
        + '<p class="xgy-notify-result' + (result ? (result.ok ? ' ok' : ' bad') : '') + '"'
        + ' data-result="' + ch.id + '"' + (result ? '' : ' hidden') + '>'
        + (result ? esc(result.text) : '') + '</p>'
        + '</div>';
    }).join('');
  }
  function setNotifyResult(id, ok, text) {
    state.notifyResult[id] = { ok: !!ok, text: text };
    var el = document.querySelector('[data-result="' + id + '"]');
    if (el) {
      el.hidden = false;
      el.className = 'xgy-notify-result ' + (ok ? 'ok' : 'bad');
      el.textContent = text;
    }
  }
  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); }
  function collectChannel(ch) {
    var card = document.querySelector('[data-card="' + ch.id + '"]');
    var out = {};
    var enabledEl = card.querySelector('[data-field="enabled"]');
    out.enabled = !!(enabledEl && enabledEl.checked);
    ch.fields.forEach(function (f) {
      var el = card.querySelector('[data-field="' + f.key + '"]');
      if (!el) return;
      if (f.type === 'checkbox') { out[f.key] = !!el.checked; return; }
      var v = String(el.value || '').trim();
      if (f.type === 'number') {
        if (v !== '') {
          var n = Number(v);
          if (!isFinite(n) || n < 1 || n > 65535) {
            throw { msg: ch.label + '的「' + f.label + '」要在 1-65535 之间', el: el };
          }
          out[f.key] = Math.round(n);
        }
        return;
      }
      out[f.key] = v;
      if (v && f.type === 'email') {
        var parts = v.split(/[,;，；]/).map(function (s) { return s.trim(); }).filter(Boolean);
        if (!parts.length || parts.some(function (p) { return !validEmail(p); })) {
          throw { msg: ch.label + '的「' + f.label + '」邮箱格式不对', el: el };
        }
      }
      if (v && f.type === 'url' && !/^https?:\/\//i.test(v)) {
        throw { msg: ch.label + '的「' + f.label + '」要以 http:// 或 https:// 开头', el: el };
      }
    });
    if (out.enabled) {
      var need = {
        email: [['host', 'SMTP 服务器'], ['from', '发件人'], ['to', '收件人']],
        feishu: [['webhook', '机器人 Webhook']],
        qq: [['onebot_url', 'OneBot HTTP 地址']],
        webhook: [['url', 'Webhook URL']]
      }[ch.id] || [];
      for (var i = 0; i < need.length; i++) {
        if (!out[need[i][0]]) {
          throw { msg: ch.label + '已启用，「' + need[i][1] + '」不能为空',
            el: card.querySelector('[data-field="' + need[i][0] + '"]') };
        }
      }
      if (ch.id === 'qq' && !out.user_id && !out.group_id) {
        throw { msg: 'QQ 已启用，接收 QQ 号和群号至少填一个',
          el: card.querySelector('[data-field="user_id"]') };
      }
    }
    return out;
  }
  /* PUT 发整份 notify（去掉只读的 has_secret）：不管服务端是深合并还是浅合并，
     都不会把其它三张卡的配置冲掉。 */
  async function saveChannel(ch) {
    var values;
    try {
      values = collectChannel(ch);
    } catch (e) {
      if (e && e.msg) {
        setNotifyResult(ch.id, false, e.msg);
        if (e.el) { e.el.classList.add('xgy-invalid'); e.el.focus(); }
        toast(e.msg, true);
        return false;
      }
      throw e;
    }
    var notify = {};
    CHANNELS.forEach(function (c) {
      var cur = Object.assign({}, channelCfg(c.id));
      delete cur.has_secret;
      notify[c.id] = c.id === ch.id ? values : cur;
    });
    var cfg = await api('/api/xiangongyun/config', 'PUT', { notify: notify });
    if (!applyConfigResponse(cfg) && state.config) {
      state.config.notify = state.config.notify || {};
      state.config.notify[ch.id] = Object.assign({}, channelCfg(ch.id), values);
    }
    var card = document.querySelector('[data-card="' + ch.id + '"]');
    if (card) card.classList.toggle('on', !!values.enabled);
    var secretEl = card && card.querySelector('[data-secret]');
    var secretVal = secretEl ? String(secretEl.value || '') : '';
    if (secretVal) {
      await api('/api/xiangongyun/secret', 'POST', { name: ch.secret, value: secretVal });
      secretEl.value = '';
      secretEl.placeholder = '已保存，留空不改';
      if (state.config && state.config.notify && state.config.notify[ch.id]) {
        state.config.notify[ch.id].has_secret = true;
      }
    }
    markNotifySaved(ch.id);
    return true;
  }

  /* ------------------------------------------------------------ 实例 / 镜像 */

  function pick(row, keys) {
    for (var i = 0; i < keys.length; i++) {
      if (row && row[keys[i]] != null && row[keys[i]] !== '') return row[keys[i]];
    }
    return '';
  }
  function extraText(row, usedKeys) {
    if (!row || typeof row !== 'object') return '';
    var parts = [];
    Object.keys(row).forEach(function (k) {
      if (usedKeys.indexOf(k) >= 0 || parts.length >= 6) return;
      var v = row[k];
      if (v == null || typeof v === 'object') return;
      parts.push(k + '：' + v);
    });
    return parts.join(' · ');
  }
  async function loadInstances(btn) {
    var host = $('xgyInstances');
    if (btn) btn.disabled = true;
    try {
      var d = await api('/api/xiangongyun/instances');
      var rows = Array.isArray(d) ? d : ((d && d.instances) || []);
      if (!rows.length) {
        host.innerHTML = '<div class="xgy-empty">仙宫云账号里现在没有实例。</div>';
        return;
      }
      host.innerHTML = '<div class="xgy-table">' + rows.map(function (r) {
        var id = pick(r, ['instance_id', 'id', 'uuid']);
        var name = pick(r, ['name', 'instance_name', 'label']);
        var status = pick(r, ['status', 'state', 'phase']);
        var gpu = pick(r, ['gpu_model', 'gpu', 'gpu_type', 'model']);
        var price = pick(r, ['price_per_hour', 'price']);
        var extra = extraText(r, ['instance_id', 'id', 'uuid', 'name', 'instance_name',
          'label', 'status', 'state', 'phase', 'gpu_model', 'gpu', 'gpu_type', 'model',
          'price_per_hour', 'price']);
        return '<div class="xgy-inst-row"><b>' + esc(name || id || '实例') + '</b>'
          + (status ? '<span class="xgy-badge">' + esc(PHASE_LABEL[String(status).toLowerCase()] || status) + '</span>' : '')
          + (gpu ? '<span>' + esc(gpuLabel(gpu)) + '</span>' : '')
          + (price !== '' ? '<span>' + money(price) + '/h</span>' : '')
          + (id && name ? '<code>' + esc(id) + '</code>' : '')
          + (extra ? '<span class="xgy-row-sub">' + esc(extra) + '</span>' : '')
          + '</div>';
      }).join('') + '</div>';
    } catch (e) {
      host.innerHTML = '<div class="xgy-empty">拉取实例失败：' + esc(e.message) + '</div>';
      toast('拉取实例失败：' + e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function loadImages(btn) {
    var host = $('xgyImages');
    if (btn) btn.disabled = true;
    try {
      var d = await api('/api/xiangongyun/images');
      var rows = Array.isArray(d) ? d : ((d && d.images) || []);
      host.hidden = false;
      if (!rows.length) {
        host.innerHTML = '<div class="xgy-empty">仙宫云账号里没有可用镜像，继续用预设镜像即可。</div>';
        return;
      }
      host.innerHTML = rows.map(function (r) {
        var id = pick(r, ['image_id', 'id', 'uuid']);
        var name = pick(r, ['name', 'image_name', 'title', 'label']);
        var type = pick(r, ['image_type', 'type']);
        return '<button type="button" class="xgy-image-row" data-act="pick-image"'
          + ' data-id="' + esc(id) + '" data-type="' + esc(type) + '">'
          + '<b>' + esc(name || id) + '</b><code>' + esc(id) + '</code>'
          + (type ? '<span>' + esc(type) + '</span>' : '') + '</button>';
      }).join('');
    } catch (e) {
      host.hidden = false;
      host.innerHTML = '<div class="xgy-empty">拉取镜像失败：' + esc(e.message) + '</div>';
      toast('拉取镜像失败：' + e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ------------------------------------------------------------ 动作 */

  async function withBusy(btn, fn) {
    if (btn && btn.disabled) return;
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
    try {
      await fn();
    } catch (e) {
      toast(e.message || String(e), true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prev; }
      renderJob();
    }
  }
  var BILLING_NOTE = '计费口径：关机保留 GPU 继续按全额计费；关机释放 GPU 后只收磁盘费 '
    + '¥0.00003/GB/h，下次开机要重新抢卡；销毁实例立即停费，但磁盘数据一并没了。'
    + '具体以仙宫云账单为准。';

  async function onAction(act, el) {
    if (act === 'reload-config') return loadConfig(true);
    if (act === 'refresh-all') {
      await refreshStatus();
      await refreshBalance(false);
      toast('状态已刷新');
      return undefined;
    }
    if (act === 'refresh-balance') return withBusy(el, function () { return refreshBalance(true); });
    if (act === 'toggle-token-edit') {
      var row = $('xgyTokenRow');
      if (row) {
        row.hidden = !row.hidden;
        if (!row.hidden && $('xgyTokenInput')) $('xgyTokenInput').focus();
      }
      return undefined;
    }
    if (act === 'save-token') {
      var input = $('xgyTokenInput');
      var value = input ? String(input.value || '').trim() : '';
      if (!value) { toast('先粘贴访问令牌再保存', true); if (input) input.focus(); return undefined; }
      return withBusy(el, async function () {
        await api('/api/xiangongyun/secret', 'POST', { name: 'token', value: value });
        if (input) input.value = '';
        toast('令牌已保存');
        await loadConfig(false);
        await refreshStatus();
        await refreshBalance(false);
      });
    }
    if (act === 'clear-token') {
      var yesClear = await confirmBox({
        title: '清除访问令牌',
        message: '清除后本页不能再抢卡、查余额或管理实例；已经在跑的云端实例不会被关停，仍在计费。',
        okText: '清除令牌', danger: true
      });
      if (!yesClear) return undefined;
      return withBusy(el, async function () {
        await api('/api/xiangongyun/secret', 'POST', { name: 'token', value: '' });
        toast('令牌已清除');
        await loadConfig(false);
        await refreshStatus();
      });
    }
    if (act === 'interval') { setVal('xgyInterval', el.getAttribute('data-sec')); persistGrabDraft(); return undefined; }
    if (act === 'gpu-preset') { applyPreset(el.getAttribute('data-id')); return undefined; }
    if (act === 'gpu-up') { moveGpu(el.getAttribute('data-id'), -1); return undefined; }
    if (act === 'gpu-down') { moveGpu(el.getAttribute('data-id'), 1); return undefined; }
    if (act === 'load-images') return loadImages(el);
    if (act === 'pick-image') {
      setVal('xgyImageId', el.getAttribute('data-id') || '');
      var type = el.getAttribute('data-type');
      if (type) setVal('xgyImageType', type);
      persistGrabDraft();
      toast('已填入镜像，保存设置或直接抢卡时生效');
      return undefined;
    }
    if (act === 'save-config') {
      return withBusy(el, async function () {
        if (await saveConfig()) toast('设置已保存');
      });
    }
    if (act === 'grab') {
      if (!state.config || !state.config.has_token) {
        toast('先在上面保存仙宫云访问令牌，再一键抢卡', true);
        var ti = $('xgyTokenInput');
        if (ti) ti.focus();
        window.scrollTo(0, 0);
        return undefined;
      }
      return withBusy(el, async function () {
        if (!(await saveConfig())) return;
        await api('/api/xiangongyun/grab', 'POST', {});
        toast('已开始抢卡，抢到并部署就绪后会按通知渠道提醒');
        await refreshStatus();
      });
    }
    if (act === 'cancel-grab') {
      var yesCancel = await confirmBox({
        title: '取消抢卡',
        message: '停掉这次抢卡等待；如果已经抢到并创建了实例，取消不会销毁它、仍在计费，要停费请用「销毁实例」，并以实例列表与账单为准。',
        okText: '取消抢卡'
      });
      if (!yesCancel) return undefined;
      return withBusy(el, async function () {
        await api('/api/xiangongyun/grab/cancel', 'POST', {});
        toast('已取消抢卡');
        await refreshStatus();
      });
    }
    if (act === 'boot') {
      return withBusy(el, async function () {
        await api('/api/xiangongyun/boot', 'POST', {});
        toast('已发送开机，开机后开始计费');
        await refreshStatus();
      });
    }
    if (act === 'extend') {
      var hours = num(el.getAttribute('data-hours'), 1);
      return withBusy(el, async function () {
        await api('/api/xiangongyun/schedule', 'POST', { extend_hours: hours });
        toast('已延期 ' + hours + ' 小时');
        await refreshStatus();
      });
    }
    if (act === 'schedule-cancel') {
      var yesSched = await confirmBox({
        title: '取消定时销毁',
        message: '取消后实例会一直运行并持续计费，直到你手动关机或销毁。别忘了回来关。',
        okText: '取消定时销毁', danger: true
      });
      if (!yesSched) return undefined;
      return withBusy(el, async function () {
        await api('/api/xiangongyun/schedule', 'POST', { cancel: true });
        toast('已取消定时销毁');
        await refreshStatus();
      });
    }
    if (act === 'schedule-set') {
      var at = $('xgyDestroyAt');
      var when = at && at.value ? new Date(at.value) : null;
      if (!when || isNaN(when.getTime())) { toast('先选一个销毁时间', true); return undefined; }
      if (when.getTime() <= Date.now()) { toast('销毁时间要选在未来', true); return undefined; }
      return withBusy(el, async function () {
        await api('/api/xiangongyun/schedule', 'POST', { destroy_at: when.toISOString() });
        toast('销毁时间已设为 ' + fmtTime(when));
        await refreshStatus();
      });
    }
    if (act === 'shutdown') {
      var mode = el.getAttribute('data-mode');
      var release = mode === 'release_gpu';
      var yesShut = await confirmBox({
        title: release ? '关机释放 GPU' : '关机（保留 GPU）',
        message: (release
          ? '关机并释放 GPU：之后只收磁盘费，下次开机要重新抢卡，可能抢不到。'
          : '关机但保留 GPU：机器不开机也继续按全额计费，好处是随时开机不用再抢。')
          + '\n' + BILLING_NOTE,
        okText: release ? '关机释放' : '关机保留', danger: release
      });
      if (!yesShut) return undefined;
      return withBusy(el, async function () {
        await api('/api/xiangongyun/shutdown', 'POST', { mode: mode, confirm: true });
        toast(release ? '已关机并释放 GPU' : '已关机（保留 GPU，仍在计费）');
        await refreshStatus();
      });
    }
    if (act === 'destroy') {
      var yesDestroy = await confirmBox({
        title: '销毁云端实例',
        message: '销毁后立即停费，实例与磁盘数据一并删除、不可恢复。'
          + '远端画布里的产物先存回本地再销毁。\n' + BILLING_NOTE,
        okText: '销毁实例', danger: true
      });
      if (!yesDestroy) return undefined;
      return withBusy(el, async function () {
        await api('/api/xiangongyun/destroy', 'POST', { confirm: true });
        toast('实例已销毁，计费停止');
        await refreshStatus();
        await refreshBalance(false);
      });
    }
    if (act === 'notify-save' || act === 'notify-test' || act === 'notify-clear-secret') {
      var ch = CHANNELS.filter(function (c) { return c.id === el.getAttribute('data-channel'); })[0];
      if (!ch) return undefined;
      if (act === 'notify-clear-secret') {
        var yesSecret = await confirmBox({
          title: '清除' + ch.label + '密钥',
          message: '清除后这个渠道可能发不出通知（需要密钥的渠道会直接失败）。',
          okText: '清除密钥', danger: true
        });
        if (!yesSecret) return undefined;
        return withBusy(el, async function () {
          await api('/api/xiangongyun/secret', 'POST', { name: ch.secret, value: '' });
          if (state.config && state.config.notify && state.config.notify[ch.id]) {
            state.config.notify[ch.id].has_secret = false;
          }
          var keepDraft = snapshotNotify();
          setNotifyResult(ch.id, true, '密钥已清除。');
          renderNotify();
          applyNotifySnapshot(keepDraft);
        });
      }
      return withBusy(el, async function () {
        if (!(await saveChannel(ch))) return;
        if (act === 'notify-save') {
          setNotifyResult(ch.id, true, '已保存。');
          toast(ch.label + '已保存');
          return;
        }
        setNotifyResult(ch.id, true, '正在发送测试消息…');
        try {
          var d = await api('/api/xiangongyun/notify/test', 'POST', { channel: ch.id });
          var ok = !d || d.ok !== false;
          var detail = (d && (d.detail || d.message || d.error)) || '';
          setNotifyResult(ch.id, ok, ok
            ? '测试消息已发送，去' + ch.label + '那边看看收到没有。' + (detail ? '（' + detail + '）' : '')
            : '测试发送失败：' + (detail || '服务端没有给出原因'));
        } catch (e) {
          setNotifyResult(ch.id, false, '测试发送失败：' + e.message);
        }
        await refreshStatus();
      });
    }
    if (act === 'load-instances') return loadInstances(el);
    return undefined;
  }

  /* ------------------------------------------------------------ 加载与轮询 */

  async function loadConfig(manual) {
    try {
      var cfg = await api('/api/xiangongyun/config');
      state.config = normalizeConfig(cfg) || {};
      initGpuState(state.config);
      renderStatusCard(true);
      renderPresets();
      renderGpu();
      fillForm(state.config);
      renderNotify();
      initDrafts();
      renderJob();
      renderNotifyLog();
      if (manual) toast('配置已重新读取');
    } catch (e) {
      state.config = null;
      renderStatusCard(true);
      toast('读取云端 GPU 配置失败：' + e.message, true);
    }
  }
  async function refreshStatus() {
    if (state.loadingStatus) return;
    state.loadingStatus = true;
    try {
      var d = await api('/api/xiangongyun/status');
      state.status = d || {};
      state.statusAt = Date.now();
      if (state.status.balance != null) state.balance = state.status.balance;
      renderJob();
      renderNotifyLog();
      paintBalance();
    } catch (e) {
      /* 状态接口暂时失败不刷屏：保留上一帧，下一轮再试 */
    } finally {
      state.loadingStatus = false;
    }
  }
  function schedulePoll() {
    clearTimeout(state.pollTimer);
    var wait = isActive(job()) ? 2000 : 15000;
    state.pollTimer = setTimeout(async function () {
      if (!document.hidden) await refreshStatus();
      schedulePoll();
    }, wait);
  }

  function draftFromEvent(t) {
    if (!t || !t.closest) return;
    if (t.closest('#xgyGrabSec')) persistGrabDraft();
    else if (t.closest('#xgyNotifySec')) persistNotifyDraft();
  }
  function boot() {
    document.addEventListener('click', function (ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!el) return;
      onAction(el.getAttribute('data-act'), el);
    });
    document.addEventListener('change', function (ev) {
      var t = ev.target;
      if (t && t.hasAttribute && t.hasAttribute('data-gpu-check')) {
        var gpuId = t.getAttribute('data-gpu-check');
        state.gpuChecked[gpuId] = !!t.checked;
        renderGpu();
        focusGpuControl('gpu-check', gpuId);
        persistGrabDraft();
      }
      if (t && t.getAttribute && t.getAttribute('data-field') === 'enabled') {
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
    loadConfig(false).then(async function () {
      await refreshStatus();
      await refreshBalance(false);
      schedulePoll();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
