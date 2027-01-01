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
    token_page: 'https://www.xiangongyun.com/console/user/accesstoken?r=F5ITKQ',
    image_page: 'https://www.xiangongyun.com/image/detail/a346eae7-787a-48a7-be70-5d4fcf8244ae?r=F5ITKQ',
    image_page_v3: 'https://www.xiangongyun.com/image/detail/a346eae7-787a-48a7-be70-5d4fcf8244ae?r=F5ITKQ',
    image_page_v2: 'https://www.xiangongyun.com/image/detail/bde10520-b973-44de-bdad-e49d3581f662?r=F5ITKQ',
    recharge: '',
    console_instances: 'https://www.xiangongyun.com/console/instance?r=F5ITKQ'
  };
  /* 内置已知镜像兜底（与服务端 xgy_store.IMAGE_PRESETS 同一组；config 回来以服务端为准） */
  var FALLBACK_IMAGE_PRESETS = [ // hardcode-ok: 服务端 IMAGE_PRESETS 的前端兜底，config 回来即被覆盖
    { id: 'v3', label: '听音画布 v3', image_id: 'a346eae7-787a-48a7-be70-5d4fcf8244ae', image_type: 'community' },
    { id: 'v2', label: '听音画布集成版 v2', image_id: 'bde10520-b973-44de-bdad-e49d3581f662', image_type: 'community' }
  ];
  var PHASE_LABEL = {
    grabbing: '抢卡中', queued: '排队中', pending: '等待中', deploying: '部署中',
    booting: '开机中', starting: '启动中', running: '运行中', idle: '空闲',
    stopped: '已关机', shutdown: '已关机', off: '已关机', stop: '已关机',
    shutdown_backing_up: '正在备份数据', backing_up: '正在备份数据',
    shutting_down: '正在关机', saving_image: '正在储存镜像',
    freezing: '正在冻结', freeze: '已冻结', replacing_image: '正在更换镜像',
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
    config: null, configError: '', status: null, statusAt: 0, balance: null, nickname: '',
    /* 余额保密默认开：服务端 balance_privacy 为真源，localStorage 镜像供
       ComfyUI 云端卡/插件首帧即打码；revealedUntil 内临时放开（5 秒回隐藏） */
    privacy: (function () { try { return localStorage.getItem('tingyin:balance-privacy') !== '0'; } catch (e) { return true; } })(),
    revealedUntil: 0, revealTimer: 0,
    gpuOrder: [], gpuChecked: {}, notifyResult: {}, notifyAdded: [],
    instances: [], instancesLoaded: false, grabManualExpanded: null, notifyManualExpanded: null,
    statusSig: '', jobSig: '', logSig: '', pollTimer: 0, loadingStatus: false,
    grabSuccessId: '', grabWaiting: false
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
      image_page_v3: l.image_page_v3 || FALLBACK_LINKS.image_page_v3,
      image_page_v2: l.image_page_v2 || FALLBACK_LINKS.image_page_v2,
      recharge: l.recharge || FALLBACK_LINKS.recharge,
      console_instances: l.console_instances || FALLBACK_LINKS.console_instances
    };
  }
  function job() {
    if (state.status && state.status.job) return state.status.job;
    if (state.config && state.config.job) return state.config.job;
    return null;
  }
  function phaseOf(j) { return String((j && j.phase) || '').toLowerCase(); }
  function isActive(j) { return !!j && ACTIVE_PHASES.indexOf(phaseOf(j)) >= 0; }
  /* 实例电源态：后端 _sync_instance 从平台 status 同步进 job.instance_status。
     旧任务没有该字段 → 空串，调用方按 phase 老逻辑显示。 */
  var INST_OFF_RE = /^(shutdown|stop|off|backing|hold|freez)/;
  var INST_BOOT_RE = /^(boot|start|deploy|pending|creating|restart)/;
  function instStatusOf(j) { return String((j && j.instance_status) || '').toLowerCase().trim(); }
  function instPowerOf(j) {
    var st = instStatusOf(j);
    if (!st) return '';
    if (st.indexOf('backing') >= 0) return 'backing';
    if (INST_OFF_RE.test(st)) return 'off';
    if (INST_BOOT_RE.test(st)) return 'booting';
    if (/run|online|ready/.test(st)) return 'running';
    return '';
  }
  function instIsDown(j) {
    var p = instPowerOf(j);
    return p === 'off' || p === 'backing';
  }
  /* 任务卡/状态卡上的状态名：运行中阶段按实例电源态对齐平台（已关机 / 正在备份数据 / 开机中） */
  function jobStateLabel(j, phase) {
    if (phase !== 'running') return PHASE_LABEL[phase] || phase || '进行中';
    var p = instPowerOf(j), st = instStatusOf(j);
    if (p === 'backing') return '正在备份数据';
    if (p === 'off') return PHASE_LABEL[st] || '已关机';
    if (p === 'booting') return PHASE_LABEL[st] || '开机中';
    return PHASE_LABEL[phase] || phase;
  }
  /* 已销毁实例（后端留档 phase='done'/'destroyed' 或无 instance_id 且带 destroy_reason）：
     不在「一键抢卡部署」区常驻成一张活卡，避免误以为机器还在跑、还在计费；
     销毁记录仍留在通知日志里可查。 */
  function isDestroyedJob(j) {
    if (!j) return false;
    var p = phaseOf(j);
    return p === 'done' || p === 'destroyed' || (!j.instance_id && !!j.destroy_reason);
  }
  function visibleJob() {
    var j = job();
    return isDestroyedJob(j) ? null : j;
  }
  function num(v, fallback) {
    var n = Number(v);
    return isFinite(n) ? n : (fallback == null ? 0 : fallback);
  }
  function money(v) {
    if (v == null || v === '' || !isFinite(Number(v))) return '—';
    return '¥' + Number(v).toFixed(2);
  }
  /* 小额单价（关机保留磁盘费 ¥0.00792/h 这类）保留有效小数，不被两位四舍五入吃掉 */
  function moneyTiny(v) {
    if (v == null || v === '' || !isFinite(Number(v))) return '—';
    return '¥' + Number(v).toFixed(5).replace(/0+$/, '').replace(/\.$/, '');
  }
  /* ---- 余额保密：个人金额（余额/预估费用/提醒线）默认打码 ¥ ••••，
     点眼睛或长按金额放开 5 秒自动回隐藏；公开参考价（GPU 单价）不打码。
     设置开关关保密后全部直显。 ---- */
  function balHidden() { return state.privacy && Date.now() >= state.revealedUntil; }
  function moneyPrivate(v) {
    if (v == null || v === '' || !isFinite(Number(v))) return '—';
    return balHidden() ? '¥ ••••' : money(v);
  }
  function maskAmounts(text) {
    text = String(text == null ? '' : text);
    return balHidden() ? text.replace(/¥\s*[\d,]+(?:\.\d+)?/g, '¥ ••••') : text;
  }
  function eyeBtnHtml() {
    if (!state.privacy) return '';
    var open = !balHidden();
    return '<button class="xgy-eye" type="button" data-act="toggle-balance-eye"'
      + ' aria-label="' + (open ? '隐藏金额' : '显示金额（5 秒后自动隐藏）') + '"'
      + ' aria-pressed="' + open + '" title="' + (open ? '隐藏金额' : '显示金额，5 秒后自动隐藏') + '">'
      + (open ? '🙈' : '👁') + '</button>';
  }
  function applyPrivacyClass() {
    document.documentElement.classList.toggle('xgy-balance-privacy', balHidden());
  }
  function repaintAmounts() {
    applyPrivacyClass();
    state.jobSig = ''; state.logSig = ''; state.statusSig = '';
    renderStatusCard(true); renderJob(); renderNotifyLog();
  }
  function revealAmounts() {
    state.revealedUntil = Date.now() + 5000;
    clearTimeout(state.revealTimer);
    state.revealTimer = setTimeout(function () {
      state.revealedUntil = 0; repaintAmounts();
    }, 5000);
    repaintAmounts();
  }
  function hideAmounts() {
    state.revealedUntil = 0; clearTimeout(state.revealTimer); repaintAmounts();
  }
  function syncPrivacy(v) {
    if (typeof v !== 'boolean' || v === state.privacy) { applyPrivacyClass(); return; }
    state.privacy = v;
    try { localStorage.setItem('tingyin:balance-privacy', v ? '1' : '0'); } catch (e) {}
    if (!v) { state.revealedUntil = 0; clearTimeout(state.revealTimer); }
    var sw = $('xgyBalancePrivacy'); if (sw) sw.checked = v;
    repaintAmounts();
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
    /* 0 / '0' 是配置里的「未设置」占位（xgy_store 默认 destroy_at: 0），
       不能当 1970 年时间戳，否则倒计时会永远显示「已到销毁时间」。 */
    if (v == null || v === '' || v === 0 || v === '0') return null;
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
  /* 错误文案收干净再上卡面：网关故障页有时整页 HTML 塞进 detail，原样贴出来没法读 */
  function configErrorText() {
    var t = String(state.configError || '服务端没有响应');
    t = t.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return t.length > 160 ? (t.slice(0, 157) + '…') : (t || '服务端没有响应');
  }
  function renderStatusCard(force) {
    var card = $('xgyStatusCard');
    if (!card) return;
    var cfg = state.config;
    var sig = cfg ? [cfg.has_token ? 1 : 0, cfg.token_hint || ''].join('|')
      : ('err|' + (state.configError || ''));
    if (!force && sig === state.statusSig) { paintBalance(); return; }
    state.statusSig = sig;
    var lk = links();
    if (!cfg) {
      /* 读配置失败也要能配令牌（2026-12-26）：保存令牌走 POST /api/xiangongyun/secret，
         不依赖 GET /config；以前这一格只剩「重新读取」，用户看到的就是「令牌配置没了」。
         失败原因直接印在卡上（不靠一闪而过的 toast），并给令牌页入口。 */
      var why = configErrorText();
      card.innerHTML = '<h2>云端 GPU 配置没读到</h2>'
        + '<p>读取配置接口失败：<code class="xgy-err-reason">' + esc(why) + '</code>'
        + '。多见于服务刚重启还没就绪；可以点「重新读取」重试，或直接粘贴访问令牌保存'
        + '（保存令牌走另一个接口，不受影响）。</p>'
        + '<div class="xgy-steps">'
        + '<div><b>1.</b> 到 <a class="xgy-link" href="' + esc(lk.token_page) + '" target="_blank" rel="noopener">访问令牌页</a>创建一个令牌，粘贴到下面保存</div>'
        + '<div><b>2.</b> 保存后会自动重新读取配置；还没恢复就再点一次「重新读取」</div>'
        + '</div>'
        + tokenRowHtml(true)
        + '<div class="xgy-token-row"><button class="btn ghost" type="button" data-act="reload-config">重新读取</button></div>'
        + '<p class="xgy-note">令牌只保存在本机服务端、只用于调用仙宫云接口，本页不会回显明文。本机画布与 ComfyUI 不受影响。</p>';
      return;
    }
    if (!cfg.has_token) {
      card.innerHTML = '<h2>租一台云端 GPU，本地不用显卡也能跑</h2>'
        + '<p>通过仙宫云租卡：抢到卡后自动部署听音画布集成版镜像，画布与 ComfyUI 打开就能用，'
        + '生成任务切到云端机器上跑。新用户额度、活动与价格以仙宫云平台为准，参考价以仙宫云为准。</p>'
        + '<div class="xgy-steps">'
        + '<div><b>1.</b> <a class="xgy-link" href="' + esc(lk.register) + '" target="_blank" rel="noopener">注册仙宫云账号</a>并充值（新用户额度以平台为准）</div>'
        + '<div><b>2.</b> 到 <a class="xgy-link" href="' + esc(lk.token_page) + '" target="_blank" rel="noopener">访问令牌页</a>创建一个令牌，粘贴到下面保存</div>'
        + '<div><b>3.</b> 回到本页点「一键抢卡部署」；镜像配置已内置 <a class="xgy-link" href="' + esc(lk.image_page) + '" target="_blank" rel="noopener">听音画布 v3</a>（默认）与 <a class="xgy-link" href="' + esc(lk.image_page_v2) + '" target="_blank" rel="noopener">听音画布集成版 v2</a>，不用自己装环境</div>'
        + '</div>'
        + tokenRowHtml(true)
        + '<p class="xgy-note">令牌只保存在本机服务端、只用于调用仙宫云接口，本页不会回显明文。</p>';
      return;
    }
    card.innerHTML = '<div class="xgy-balance-row">'
      + '<div class="xgy-balance"><b id="xgyBalance" data-bal-amount title="长按显示金额">—</b>'
      + eyeBtnHtml() + '<span>仙宫云余额<span id="xgyNickname">'
      + (state.nickname ? ' · ' + esc(state.nickname) : '') + '</span></span></div>'
      + '<div class="xgy-status-meta">'
      + '<div>访问令牌 <code>' + esc(cfg.token_hint || '已保存') + '</code></div>'
      + '<div id="xgyBalanceWarnText" hidden></div>'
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
    el.textContent = bal == null ? '—' : moneyPrivate(bal);
    var estBal = $('xgyEstBalance');
    if (estBal) estBal.textContent = bal == null ? '—' : moneyPrivate(bal);
    var warnAt = state.config ? num(state.config.balance_warn_cny) : 0;
    var low = bal != null && warnAt > 0 && Number(bal) < warnAt;
    el.classList.toggle('warn', low);
    var warn = $('xgyBalanceWarnText');
    if (warn) {
      warn.hidden = !low;
      warn.textContent = low ? (balHidden()
        ? '余额已低于提醒线，记得充值，别让机器中途停机。'
        : '余额已低于提醒线 ' + money(warnAt) + '，记得充值，别让机器中途停机。') : '';
    }
  }
  async function refreshBalance(manual) {
    if (!state.config || !state.config.has_token) return;
    try {
      var d = await api('/api/xiangongyun/balance');
      var bal = (d && typeof d === 'object') ? d.balance : d;
      if (bal && typeof bal === 'object') bal = bal.amount != null ? bal.amount : bal.value;
      state.balance = bal != null && isFinite(Number(bal)) ? Number(bal) : null;
      /* 后端 /balance 返回 {balance, whoami:{nickname, uuid, phone}}；兼容直接给 nickname 的旧形状 */
      var nick = d && (d.nickname || (d.whoami && d.whoami.nickname));
      if (nick) state.nickname = String(nick);
      var nickEl = $('xgyNickname');
      if (nickEl) nickEl.textContent = state.nickname ? ' · ' + state.nickname : '';
      paintBalance();
      if (manual) toast('余额已刷新：' + moneyPrivate(state.balance));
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
  /* 当前所选镜像的镜像费（¥/h）：平台镜像校验结果优先，其次内置预设价；
     不同镜像镜像费不同（v2 ¥0.20、v3 ¥0.10），认不出就返回 null 不瞎写数 */
  function currentImageFee() {
    var id = imageIdOf((($('xgyImageId') || {}).value) || '');
    if (!id) return null;
    var live = imageLiveOf(id);
    if (live && live.price != null) {
      var lp = Number(live.price);
      if (isFinite(lp)) return lp;
    }
    if (state.imageProbe && state.imageProbe.id === id) {
      var probed = Number(state.imageProbe.price);
      if (state.imageProbe.price != null && isFinite(probed)) return probed;
    }
    var preset = imagePresetOf(id);
    var fee = preset && preset.price != null ? Number(preset.price) : NaN;
    return isFinite(fee) ? fee : null;
  }
  /* 平台镜像信息实时查询（/api/xiangongyun/image）：卡片上的镜像名 / 类型 / 镜像费
     优先用平台返回，改名或调价后刷新即跟上；查不到（没令牌 / 网络失败 / 镜像被删）
     才退回内置预设的兜底文案。TTL 5 分钟，失败也记一次避免反复打接口。 */
  var IMAGE_LIVE_TTL = 5 * 60 * 1000;
  function imageLiveOf(id) {
    var row = (id && state.imageLive) ? state.imageLive[id] : null;
    return row && (Date.now() - row.at) < IMAGE_LIVE_TTL ? row : null;
  }
  function ensureImageLive(id, force) {
    if (!id || !(state.config && state.config.has_token)) return;
    if (!force && imageLiveOf(id)) return;
    state.imageLiveBusy = state.imageLiveBusy || {};
    if (state.imageLiveBusy[id]) return;
    state.imageLiveBusy[id] = true;
    api('/api/xiangongyun/image?id=' + encodeURIComponent(id)).then(function (d) {
      var img = (d && d.image) || {};
      state.imageLive = state.imageLive || {};
      state.imageLive[id] = {
        ok: !!(img.name || img.id), name: img.name || '', price: img.price,
        image_type: img.image_type || '', status: img.status || '', at: Date.now()
      };
      if (img.name || img.price != null) {
        paintDeploySummary();
        renderImagePresets();
        syncGrabVisibility();
      }
    }).catch(function () {
      state.imageLive = state.imageLive || {};
      state.imageLive[id] = { ok: false, at: Date.now() };
    }).then(function () {
      if (state.imageLiveBusy) delete state.imageLiveBusy[id];
    });
  }
  function renderGpu() {
    var host = $('xgyGpuList');
    if (!host) return;
    var models = (state.config && state.config.gpu_models) || [];
    if (!models.length) {
      host.innerHTML = '<div class="xgy-empty">服务端还没下发可选型号，刷新页面再看。</div>';
      paintDeploySummary();
      return;
    }
    var imgFee = currentImageFee();
    var rank = 0;
    host.innerHTML = state.gpuOrder.map(function (id, idx) {
      var m = models.filter(function (x) { return String(x.id) === id; })[0] || { id: id, label: id };
      var on = !!state.gpuChecked[id];
      if (on) rank += 1;
      var price = m.price != null && isFinite(Number(m.price))
        ? '<span class="xgy-gpu-price">' + money(m.price) + '<i>/时</i></span>'
          + '<span class="xgy-gpu-fee">+ 镜像费 '
          + (imgFee != null ? money(imgFee) + '/时' : '另计') + '</span>'
        : '';
      return '<div class="xgy-gpu-card' + (on ? ' on' : '') + '">'
        + '<div class="xgy-gpu-top">'
        + '<label class="xgy-gpu-pick">'
        + '<input type="checkbox" data-gpu-check="' + esc(id) + '"' + (on ? ' checked' : '')
        + ' aria-label="抢 ' + esc(m.label || id) + '">'
        + '<span class="xgy-gpu-name">' + esc(m.label || id) + '</span></label>'
        + '<span class="xgy-gpu-order">' + (on ? '第 ' + rank + ' 优先' : '未勾选') + '</span>'
        + '</div>'
        + '<div class="xgy-gpu-bot">' + price
        + '<span class="xgy-gpu-move">'
        + '<button type="button" data-act="gpu-up" data-id="' + esc(id) + '" title="上移"'
        + ' aria-label="上移 ' + esc(m.label || id) + '"'
        + (idx === 0 ? ' disabled' : '') + '>↑</button>'
        + '<button type="button" data-act="gpu-down" data-id="' + esc(id) + '" title="下移"'
        + ' aria-label="下移 ' + esc(m.label || id) + '"'
        + (idx === state.gpuOrder.length - 1 ? ' disabled' : '') + '>↓</button>'
        + '</span>'
        + '</div></div>';
    }).join('');
    paintDeploySummary();
  }
  /* 部署面板的实时摘要：镜像卡 / 数量 chips / 底部结算条（交互对齐官方控制台） */
  function imageTypeLabel(t) {
    return t === 'public' ? '公开镜像' : t === 'private' ? '私有镜像'
      : t === 'community' ? '社区镜像' : (t || '镜像');
  }
  function imageDisplay() {
    var raw = String(($('xgyImageId') || {}).value || '').trim();
    var id = imageIdOf(raw);
    var preset = imagePresetOf(id);
    var probed = (state.imageProbe && state.imageProbe.id === id) ? state.imageProbe : null;
    var live = imageLiveOf(id);
    var liveName = (live && live.ok && live.name) ? live.name : '';
    var liveType = (live && live.ok && IMAGE_TYPES.indexOf(live.image_type) >= 0) ? live.image_type : '';
    var name = liveName || ((probed && probed.name) ? probed.name
      : preset ? preset.label
        : (id ? ('自定义镜像 ' + id.slice(0, 8)) : '未选镜像'));
    var type = liveType || String(($('xgyImageType') || {}).value || 'community');
    return { id: id, name: name, type: type, fee: currentImageFee(), builtin: !!preset, live: !!liveName };
  }
  function paintImageCard() {
    var host = $('xgyImageCard');
    if (!host) return;
    var d = imageDisplay();
    var initial = String(d.name || '镜').replace(/^自定义镜像\s*/, '').charAt(0) || '镜';
    host.innerHTML = '<span class="xgy-image-ico" aria-hidden="true">' + esc(initial) + '</span>'
      + '<div class="xgy-image-meta"><b>' + esc(d.name) + '</b>'
      + '<span>' + esc(imageTypeLabel(d.type)) + (d.builtin ? ' · 内置' : '') + '</span></div>'
      + '<div class="xgy-image-fee"><b>' + (d.fee != null ? money(d.fee) : '—') + '</b>'
      + '<span>镜像费 / 时</span></div>';
  }
  function paintQtyChips() {
    var host = $('xgyQtyChips');
    if (!host) return;
    if (!host.children.length) {
      var html = '';
      for (var n = 1; n <= 8; n++) {
        html += '<button type="button" class="xgy-chip" data-act="qty" data-n="' + n + '">' + n + '</button>';
      }
      host.innerHTML = html;
    }
    var cur = Math.round(num(($('xgyGpuCount') || {}).value, 1));
    Array.prototype.forEach.call(host.querySelectorAll('[data-act="qty"]'), function (btn) {
      var on = Number(btn.getAttribute('data-n')) === cur;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function paintEstimate() {
    var models = (state.config && state.config.gpu_models) || [];
    var picked = (state.gpuOrder || []).filter(function (id) { return state.gpuChecked[id]; });
    var first = picked[0];
    var model = models.filter(function (m) { return String(m.id) === String(first); })[0] || null;
    var count = Math.max(1, Math.round(num(($('xgyGpuCount') || {}).value, 1)));
    var imgFee = currentImageFee();
    var totalEl = $('xgyEstTotal');
    var detailEl = $('xgyEstDetail');
    var sumEl = $('xgyEstSummary');
    if (model && model.price != null && isFinite(Number(model.price))) {
      var base = Number(model.price) * count;
      if (totalEl) totalEl.textContent = imgFee != null ? money(base + imgFee) : (money(base) + '+');
      if (detailEl) {
        detailEl.textContent = '基础 ' + money(model.price) + ' × ' + count
          + (imgFee != null ? ' + 镜像 ' + money(imgFee) + ' × 1' : ' · 镜像费另计');
      }
    } else {
      if (totalEl) totalEl.textContent = '—';
      if (detailEl) detailEl.textContent = picked.length ? '镜像费另计' : '先勾选一档 GPU 型号';
    }
    if (sumEl) {
      sumEl.textContent = picked.length
        ? ('已选 ' + picked.length + ' 档型号，首抢 ' + gpuLabel(first)
          + (picked.length > 1 ? '（其余候选按各自单价）' : ''))
        : '未勾选 GPU 型号';
    }
    var rc = $('xgyEstRecharge');
    if (rc) {
      var url = links().recharge;
      rc.hidden = !url;
      if (url) rc.href = url;
    }
  }
  function paintDeploySummary() {
    paintImageCard();
    paintQtyChips();
    paintEstimate();
    var cur = imageIdOf((($('xgyImageId') || {}).value) || '');
    if (cur) ensureImageLive(cur);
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
  function imagePresets() {
    var rows = (state.config && state.config.image_presets) || [];
    return rows.length ? rows : FALLBACK_IMAGE_PRESETS;
  }
  function imagePresetOf(imageId) {
    if (!imageId) return null;
    return imagePresets().filter(function (p) { return p && p.image_id === imageId; })[0] || null;
  }
  function renderImagePresets() {
    var host = $('xgyImagePresets');
    if (!host) return;
    host.innerHTML = imagePresets().filter(function (p) { return p && p.image_id; })
      .map(function (p) {
        var live = imageLiveOf(p.image_id);
        var ok = live && live.ok;
        var label = (ok && live.name) ? live.name : (p.label || p.id || '镜像');
        var ptype = (ok && live.image_type) ? live.image_type : (p.image_type || '');
        var price = (ok && live.price != null) ? live.price : p.price;
        return '<button class="xgy-image-pick' + (ok ? ' is-live' : '') + '" type="button" data-act="image-preset" data-id="'
          + esc(p.id || '') + '"><b>' + esc(label) + '</b>'
          + '<small>' + esc(ptype) + (price != null && isFinite(Number(price))
            ? ' · ' + money(price) + '/时' : '') + '</small></button>';
      }).join('');
    paintImagePresets();
    imagePresets().forEach(function (p) { if (p && p.image_id) ensureImageLive(p.image_id); });
  }
  function paintImagePresets() {
    var host = $('xgyImagePresets');
    if (!host) return;
    var cur = imageIdOf((($('xgyImageId') || {}).value) || '');
    Array.prototype.forEach.call(host.querySelectorAll('[data-act="image-preset"]'), function (btn) {
      var p = imagePresets().filter(function (x) { return String(x.id) === String(btn.getAttribute('data-id')); })[0];
      btn.classList.toggle('is-on', !!(p && cur && p.image_id === cur));
    });
  }
  function applyImagePreset(id) {
    var preset = imagePresets().filter(function (p) { return String(p.id) === String(id); })[0];
    if (!preset || !preset.image_id) return;
    setVal('xgyImageId', preset.image_id);
    if (IMAGE_TYPES.indexOf(preset.image_type) >= 0) setVal('xgyImageType', preset.image_type);
    var hint = $('xgyImageProbe');
    if (hint) {
      var lp = imageLiveOf(preset.image_id);
      hint.textContent = '已选内置镜像：' + ((lp && lp.ok && lp.name) || preset.label) + '，保存或抢卡时生效。';
      hint.className = 'xgy-probe-ok';
    }
    persistGrabDraft();
    syncGrabVisibility();
    renderGpu();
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
  var IMAGE_TYPES = ['community', 'public', 'private'];
  function imageIdOf(text) {
    var m = String(text || '').match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    return m ? m[0] : '';
  }
  function fillForm(cfg) {
    setVal('xgyImageId', cfg.image_id || '');
    setVal('xgyImageType', IMAGE_TYPES.indexOf(cfg.image_type) >= 0 ? cfg.image_type : 'community');
    setVal('xgyMaxWait', cfg.max_wait_hours);
    setVal('xgyInterval', cfg.grab_interval_seconds != null ? cfg.grab_interval_seconds : 20);
    setVal('xgyBudget', cfg.budget_cny);
    setVal('xgyAutoDestroy', cfg.auto_destroy_hours);
    setVal('xgyBalanceWarn', cfg.balance_warn_cny);
    var sw = $('xgyAutoSwitch');
    if (sw) sw.checked = cfg.auto_switch_channel !== false;
    var pv = $('xgyBalancePrivacy');
    if (pv) pv.checked = cfg.balance_privacy !== false;
    syncPrivacy(cfg.balance_privacy !== false);
    setVal('xgyGpuCount', cfg.gpu_count);
    setVal('xgyDataCenter', cfg.data_center_id);
    var st = $('xgyStorage');
    if (st) st.checked = !!cfg.storage;
    setVal('xgyStorageMount', cfg.storage_mount_path || '/root/cloud');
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
    renderGpu();  /* 型号参考价旁边的镜像费跟所选镜像走，填完镜像 ID 再按它重画一次 */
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
      var rawImage = String(($('xgyImageId') || {}).value || '').trim();
      if (!rawImage) throw { msg: '镜像 ID 不能为空：选一个内置镜像，或粘贴镜像详情页链接', id: 'xgyImageId' };
      var imageId = imageIdOf(rawImage);
      if (!imageId) {
        throw { msg: '镜像 ID 认不出来：粘贴平台镜像详情页链接或 UUID（形如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx）', id: 'xgyImageId' };
      }
      setVal('xgyImageId', imageId);
      var imageType = String(($('xgyImageType') || {}).value || '').trim();
      if (IMAGE_TYPES.indexOf(imageType) < 0) {
        throw { msg: '请从下拉里选镜像类型（community / public / private）', id: 'xgyImageType' };
      }
      var mount = String(($('xgyStorageMount') || {}).value || '').trim() || '/root/cloud';
      if (mount.charAt(0) !== '/' || /\s/.test(mount)) {
        throw { msg: '「云储存挂载目录」要以 / 开头且不含空格（默认 /root/cloud）', id: 'xgyStorageMount' };
      }
      setVal('xgyStorageMount', mount);
      var patch = {
        gpu_priority: priority,
        image_id: imageId,
        image_type: imageType,
        storage_mount_path: mount,
        max_wait_hours: readNum('xgyMaxWait', '最长等待（小时）', { required: true, min: 0 }),
        grab_interval_seconds: readNum('xgyInterval', '抢卡间隔（秒）', { required: true, int: true, min: 5, max: 3600 }),
        budget_cny: readNum('xgyBudget', '预算上限（元）', { required: true, min: 0 }),
        auto_destroy_hours: readNum('xgyAutoDestroy', '部署后自动销毁（小时）', { required: true, min: 0 }),
        balance_warn_cny: readNum('xgyBalanceWarn', '余额提醒线（元）', { required: true, min: 0 }),
        auto_switch_channel: !!($('xgyAutoSwitch') && $('xgyAutoSwitch').checked),
        balance_privacy: !($('xgyBalancePrivacy')) || !!$('xgyBalancePrivacy').checked,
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
  var GRAB_FIELDS = ['xgyImageId', 'xgyImageType', 'xgyStorageMount', 'xgyMaxWait', 'xgyInterval',
    'xgyBudget', 'xgyAutoDestroy', 'xgyBalanceWarn', 'xgyGpuCount',
    'xgyDataCenter', 'xgyCanvasPort', 'xgyComfyPort', 'xgyDiskExpandSize',
    'xgyIdleDestroy', 'xgyRemindBefore'];
  var GRAB_SWITCHES = ['xgyAutoSwitch', 'xgyStorage', 'xgyDiskExpand', 'xgyBalancePrivacy'];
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
    /* 草稿里有尚未展开的渠道时先把对应卡片加出来再回填 */
    var needRender = false;
    CHANNELS.forEach(function (ch) {
      var row = v[ch.id];
      if (!row || !Object.keys(row).length) return;
      if (state.notifyAdded.indexOf(ch.id) < 0) {
        state.notifyAdded.push(ch.id);
        needRender = true;
      }
    });
    if (needRender) renderNotify();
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
    var running = phaseOf(j) === 'running';
    var base = running && j.run_seconds != null
      ? num(j.run_seconds)
      : (j.elapsed_seconds != null ? num(j.elapsed_seconds) : null);
    if (base == null) {
      var start = toDate(j.deployed_at || j.started_at);
      return start ? Math.max(0, (Date.now() - start.getTime()) / 1000) : 0;
    }
    /* 关机/备份中已运行时长冻结（与平台一致：不再按 GPU 时长计） */
    var frozen = running && (!!j.stopped_at || instIsDown(j));
    return base + (frozen ? 0 : Math.max(0, (Date.now() - state.statusAt) / 1000));
  }
  function destroyInOf(j) {
    if (j.destroy_in_seconds != null) {
      return num(j.destroy_in_seconds) - Math.max(0, (Date.now() - state.statusAt) / 1000);
    }
    var at = toDate(j.destroy_at);
    if (!at) {
      /* 配置里的 planned destroy_at 只在真填了正数时兜底；0 是哨兵不是时间 */
      var planned = state.config && state.config.destroy_at;
      if (typeof planned === 'string') planned = planned.trim();
      if (planned && planned !== '0') at = toDate(planned);
    }
    return at ? (at.getTime() - Date.now()) / 1000 : null;
  }
  function tickJob() {
    var j = visibleJob();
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
    var costEl = document.querySelector('[data-tick="cost"]');
    if (costEl) costEl.textContent = moneyPrivate(j.estimated_cost || 0);
  }
  function jobDeployed(j, phase) {
    return !!j && phase === 'running' && !!j.instance_id;
  }
  function grabRunningCollapsed(j, phase) {
    return jobDeployed(j, phase) && state.grabManualExpanded !== true;
  }
  /* 抢到卡并部署就绪后：告知一次、自动收起抢卡部署；实例操作用（控制台查看 / 销毁实例）
     挂到上方现有实例行，不再让整张运行中卡片常驻抢卡区。 */
  function noteGrabReady(j, phase) {
    if (!j) return false;
    if (phase === 'grabbing' || phase === 'queued' || phase === 'pending' ||
        phase === 'deploying' || phase === 'booting' || phase === 'starting') {
      state.grabWaiting = true;
      return false;
    }
    if (!jobDeployed(j, phase) || state.grabSuccessId === j.instance_id) return false;
    state.grabSuccessId = j.instance_id;
    var announce = state.grabWaiting;
    state.grabWaiting = false;
    state.grabManualExpanded = false;
    if (announce) {
      toast('已抢到卡：' + gpuLabel(j.gpu_model) + ' · 实例 ' + j.instance_id
        + ' 已就绪，抢卡部署已自动收起');
      loadInstances(null, true);
    }
    return true;
  }
  function renderJob() {
    var grabHost = $('xgyJobPanel');
    var badge = $('xgyJobBadge');
    var grabBtn = $('xgyGrabBtn');
    if (!grabHost) return;
    var j = visibleJob();
    var phase = phaseOf(j);
    noteGrabReady(j, phase);
    /* 抢到卡并运行后，实例详情卡（延期/关机/销毁/定时销毁）归到上方「仙宫云现有实例」区，
       下方抢卡区不再重复挂一张运行卡片；抢卡/部署中仍留在抢卡区。 */
    var upTop = !!j && !!j.instance_id && TERMINAL.indexOf(phase) < 0 && CANCELLABLE.indexOf(phase) < 0;
    var instHost = $('xgyInstJob');
    var host = (upTop && instHost) ? instHost : grabHost;
    var otherHost = host === grabHost ? instHost : grabHost;
    if (otherHost) otherHost.innerHTML = '';
    var power = phase === 'running' ? instPowerOf(j || {}) : '';
    var offNow = power === 'off' || power === 'backing';
    var stateLabel = jobStateLabel(j, phase);
    if (badge) {
      var badgeText = j ? (offNow ? stateLabel
        : (jobDeployed(j, phase) ? '已抢到卡' : stateLabel)) : '无任务';
      badge.textContent = badgeText;
      badge.className = 'xgy-badge' + (offNow ? ' warn' : (isActive(j) ? ' live'
        : (TERMINAL.indexOf(phase) >= 0 && phase !== 'done' ? ' bad' : '')));
    }
    if (grabBtn) {
      grabBtn.disabled = isActive(j);
      grabBtn.textContent = isActive(j) ? '已有任务进行中' : '一键抢卡部署';
    }
    var side = $('xgySideText');
    if (side) side.textContent = j ? '云端 GPU · ' + stateLabel : '云端 GPU · 无任务';
    var dot = $('xgyDot');
    if (dot) dot.classList.toggle('ok', phase === 'running' && !offNow);
    var count = $('xgyCount');
    if (count) count.textContent = state.config && state.config.has_token
      ? (j ? stateLabel : '已配置令牌') : '未配置令牌';

    var sig = j ? [phase, j.instance_id || '', j.gpu_model || '', j.attempts || 0,
      j.instance_status || '', j.stopped_at ? 'stopped' : '',
      j.retain_price != null ? String(j.retain_price) : '',
      j.storage_mount_path != null ? String(j.storage_mount_path) : '',
      j.destroy_at || '', j.canvas_url || '', j.comfy_url || '', j.last_error || '',
      j.last_attempt_at || '', j.rate_limited ? 'rl' : '',
      balHidden() ? 'masked' : 'shown'].join('|') : 'none';
    if (sig === state.jobSig) { tickJob(); syncGrabVisibility(); return; }
    state.jobSig = sig;
    if (!j) {
      grabHost.innerHTML = '';
      if (instHost) instHost.innerHTML = '';
      syncGrabVisibility();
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
      + (phase === 'running' ? (offNow ? '已运行（已停机）' : '已运行') : '已等待') + '</span></div>';
    if (offNow && j.retain_price != null) {
      stats += '<div><b>' + moneyTiny(j.retain_price) + '/h</b><span>关机保留磁盘</span></div>';
    } else if (j.price_per_hour != null) {
      stats += '<div><b>' + money(j.price_per_hour) + '/h</b><span>单价（含镜像费以账单为准）</span></div>';
    }
    if (j.estimated_cost != null) {
      stats += '<div><b><span data-bal-amount title="长按显示金额"><span data-tick="cost">'
        + moneyPrivate(j.estimated_cost) + '</span></span>' + eyeBtnHtml()
        + '</b><span>预估已产生费用</span></div>';
    }
    if (phase === 'running' || j.destroy_at || j.destroy_in_seconds != null) {
      var left = destroyInOf(j);
      stats += '<div><b data-tick="destroy-in">'
        + esc(left == null ? '不定时' : (left <= 0 ? '已到销毁时间' : fmtDur(left)))
        + '</b><span>销毁倒计时' + (j.destroy_at ? '（' + esc(fmtTime(j.destroy_at)) + '）' : '') + '</span></div>';
    }
    if (j.instance_id) stats += '<div><b>' + esc(j.instance_id) + '</b><span>实例 ID</span></div>';
    if (j.instance_id && (phase === 'deploying' || phase === 'running')) {
      stats += j.storage_mount_path
        ? '<div><b>' + esc(j.storage_mount_path) + '</b><span>云储存挂载</span></div>'
        : '<div><b>未挂载</b><span>云储存（实例销毁数据即丢）</span></div>';
    }
    if (j.deployed_at) stats += '<div><b>' + esc(fmtTime(j.deployed_at)) + '</b><span>部署时间</span></div>';

    var acts = '';
    var hasLiveInst = !!j.instance_id && TERMINAL.indexOf(phase) < 0;
    /* 本地已有画布：远端入口默认只给仙宫云控制台，不再拼远端画布 / ComfyUI 地址 */
    var consoleUrl = hasLiveInst ? safeUrl(links().console_instances) : '';
    if (consoleUrl) acts += '<a class="btn ghost" href="' + esc(consoleUrl) + '" target="_blank" rel="noopener">仙宫云控制台 ↗</a>';
    if (CANCELLABLE.indexOf(phase) >= 0) {
      acts += '<button class="btn danger" type="button" data-act="cancel-grab">取消抢卡</button>';
    }
    if (BOOTABLE.indexOf(phase) >= 0) {
      acts += '<button class="btn primary" type="button" data-act="boot">开机</button>';
    }
    var canManage = !!j.instance_id && TERMINAL.indexOf(phase) < 0 && CANCELLABLE.indexOf(phase) < 0;
    var schedule = '';
    if (canManage && phase === 'running' && !offNow && power !== 'booting') {
      acts += '<span class="xgy-sep"></span>'
        + '<button class="btn ghost" type="button" data-act="extend" data-hours="1">延期 +1 小时</button>'
        + '<button class="btn ghost" type="button" data-act="extend" data-hours="3">延期 +3 小时</button>'
        + '<button class="btn ghost" type="button" data-act="schedule-cancel">取消定时销毁</button>';
      schedule = '<div class="xgy-schedule"><span>或指定销毁时间</span>'
        + '<input type="datetime-local" id="xgyDestroyAt">'
        + '<button class="btn ghost" type="button" data-act="schedule-set">设置销毁时间</button></div>';
    }
    if (canManage && BOOTABLE.indexOf(phase) < 0) {
      /* 关机后 job 阶段仍是 running（监控不断），操作按平台实例电源态给：
         已关机/备份中只给开机；运行中给关机；开机过渡中不给，避免重复点 */
      acts += '<span class="xgy-sep"></span>';
      if (offNow) {
        acts += '<button class="btn primary" type="button" data-act="boot" title="实例已关机，点此开机">开机</button>';
      } else if (power !== 'booting') {
        acts += '<button class="btn ghost" type="button" data-act="boot" title="实例关机后用这个重新开机">开机</button>'
          + '<button class="btn ghost" type="button" data-act="shutdown" data-mode="keep_gpu">关机（保留 GPU）</button>'
          + '<button class="btn ghost" type="button" data-act="shutdown" data-mode="release_gpu">关机释放 GPU</button>';
      }
    }
    if (canManage) {
      acts += '<button class="btn danger" type="button" data-act="destroy">销毁实例</button>';
    }

    host.innerHTML = '<div class="xgy-job' + (isActive(j) && !offNow ? ' live' : '')
      + (TERMINAL.indexOf(phase) >= 0 && phase !== 'done' ? ' bad' : '') + '">'
      + '<div class="xgy-job-head"><b>' + esc(stateLabel) + '</b>'
      + (phase === 'grabbing' ? '<span class="xgy-badge live">每 2 秒自动刷新</span>' : '')
      + '</div>'
      + '<div class="xgy-job-stats">' + stats + '</div>'
      + (j.last_error ? '<p class="xgy-job-err">最近错误：' + esc(maskAmounts(j.last_error)) + '</p>' : '')
      + (acts ? '<div class="xgy-job-acts">' + acts + '</div>' : '')
      + schedule
      + '</div>';
    syncGrabVisibility();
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
    var logBadge = $('xgyLogBadge');
    if (logBadge) logBadge.textContent = rows.length + ' 条';
    var logSum = $('xgyLogSummary');
    if (logSum) {
      if (!rows.length) logSum.textContent = '暂无通知记录。';
      else {
        var latest = rows[0] || {};
        logSum.textContent = '最近：' + (latest.event || '通知') + (latest.ts ? ' · ' + fmtTime(latest.ts) : '') + '（点右侧展开查看）';
      }
    }
    var sig = (balHidden() ? 'masked|' : 'shown|') + rows.map(function (r) {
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
        + (r.detail ? '<span class="xgy-row-sub">' + esc(maskAmounts(r.detail)) + '</span>' : '')
        + '</div>';
    }).join('') + '</div>';
  }

  /* ------------------------------------------------------------ 通知渠道 */

  function channelCfg(id) {
    var n = (state.config && state.config.notify) || {};
    return n[id] || {};
  }
  function channelConfigured(ch, cfg) {
    if (!cfg) return false;
    if (cfg.enabled || cfg.has_secret) return true;
    return ch.fields.some(function (f) {
      /* email 默认带 port=465 和 ssl=true，不能把默认值当成已配置 */
      if (f.type === 'checkbox' || f.key === 'port') return false;
      return String(cfg[f.key] == null ? '' : cfg[f.key]).trim() !== '';
    });
  }
  function initNotifyAdded() {
    state.notifyAdded = CHANNELS.filter(function (ch) {
      return channelConfigured(ch, channelCfg(ch.id));
    }).map(function (ch) { return ch.id; });
  }
  function renderNotifyAddBar() {
    var bar = $('xgyNotifyAddBar');
    var sel = $('xgyNotifyAddType');
    if (!bar || !sel) return;
    var avail = CHANNELS.filter(function (ch) {
      return state.notifyAdded.indexOf(ch.id) < 0;
    });
    bar.hidden = !avail.length;
    if (!avail.length) return;
    var prev = sel.value;
    sel.innerHTML = avail.map(function (ch) {
      return '<option value="' + esc(ch.id) + '">' + esc(ch.label) + '</option>';
    }).join('');
    if (avail.some(function (ch) { return ch.id === prev; })) sel.value = prev;
  }
  function renderNotify() {
    var host = $('xgyNotifyGrid');
    if (!host) return;
    renderNotifyAddBar();
    var shown = CHANNELS.filter(function (ch) {
      return state.notifyAdded.indexOf(ch.id) >= 0;
    });
    if (!shown.length) {
      host.innerHTML = '<div class="xgy-empty">当前未开启任何通知渠道。需要提醒时，在上方选择类型添加即可。</div>';
      syncNotifyVisibility();
      return;
    }
    host.innerHTML = shown.map(function (ch) {
      var cfg = channelCfg(ch.id);
      var isNew = !channelConfigured(ch, cfg);
      var enabledOn = isNew ? true : !!cfg.enabled;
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
      return '<div class="xgy-notify-card' + (enabledOn ? ' on' : '') + '" data-card="' + ch.id + '">'
        + '<div class="xgy-notify-head"><b>' + esc(ch.label) + '</b>'
        + '<label class="xgy-switch xgy-switch-label"><span>启用</span>'
        + '<input type="checkbox" data-ch="' + ch.id + '" data-field="enabled"'
        + (enabledOn ? ' checked' : '') + ' aria-label="启用' + esc(ch.label) + '">'
        + '<span class="xgy-switch-track"><i></i></span></label></div>'
        + '<p class="xgy-notify-desc">' + esc(ch.desc) + '</p>'
        + '<div class="xgy-grid">' + fields + secret + '</div>'
        + '<div class="xgy-notify-acts">'
        + '<button class="btn primary" type="button" data-act="notify-save" data-channel="' + ch.id + '">保存</button>'
        + '<button class="btn ghost" type="button" data-act="notify-test" data-channel="' + ch.id + '">发测试消息</button>'
        + (cfg.has_secret
          ? '<button class="btn danger" type="button" data-act="notify-clear-secret" data-channel="' + ch.id + '">清除密钥</button>'
          : '')
        + '<button class="btn ghost" type="button" data-act="notify-remove" data-channel="' + ch.id + '">移除</button>'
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
  /* 实例行副文案：只列平台实例里有用的规格（区域 / CPU / 内存 / 系统盘），
     不把 create_timestamp、xgcos_url 这类原始字段整串倒在界面上 */
  function extraText(row, usedKeys) {
    if (!row || typeof row !== 'object') return '';
    var parts = [];
    var dc = pick(row, ['data_center_name']);
    if (dc) parts.push(String(dc));
    var cpu = pick(row, ['cpu_core_count']);
    if (cpu !== '' && isFinite(Number(cpu)) && Number(cpu) > 0) parts.push(Number(cpu) + ' 核');
    var mem = Number(pick(row, ['memory_size']));
    if (isFinite(mem) && mem > 0) parts.push(Math.round(mem / 1073741824) + 'GB 内存');
    var disk = Number(pick(row, ['system_disk_size']));
    if (isFinite(disk) && disk > 0) parts.push(Math.round(disk / 1073741824) + 'GB 系统盘');
    return parts.join(' · ');
  }
  function isLiveInstanceRow(r) {
    var st = String(pick(r, ['status', 'state', 'phase']) || '').toLowerCase();
    return TERMINAL.indexOf(st) < 0 && st !== 'deleted' && st !== 'released';
  }
  function existingInstanceCount() {
    var liveRows = (state.instances || []).filter(isLiveInstanceRow);
    if (liveRows.length) return liveRows.length;
    var j = visibleJob();
    var p = phaseOf(j);
    if (j && j.instance_id && TERMINAL.indexOf(p) < 0) return 1;
    return 0;
  }
  function syncGrabVisibility() {
    var sec = $('xgyGrabSec');
    var body = $('xgyGrabFormBody');
    var tip = $('xgyGrabCollapsedTip');
    var tipText = $('xgyGrabCollapsedText');
    var toggleBtn = $('xgyGrabToggleBtn');
    var sw = $('xgyGrabEnableToggle');
    var sum = $('xgyGrabSummary');
    if (!body) return;
    var cnt = existingInstanceCount();
    var hasInst = cnt > 0;
    var j = visibleJob();
    var phase = phaseOf(j);
    var success = jobDeployed(j, phase);
    /* 克制原则：抢卡表单默认关闭不展开；仅当用户主动拨开开关时才展开详细配置。
       抢到卡就绪后自动收起；实例详情卡已归到上方「仙宫云现有实例」区，此处只留成功提示。 */
    var open = state.grabManualExpanded === true;
    body.hidden = !open;
    if (sec) sec.classList.toggle('is-open', open || (!!j && !success));
    if (sw) sw.checked = open;
    if (tip) {
      tip.hidden = !(success || (hasInst && !open));
      tip.classList.toggle('is-success', success);
    }
    if (tipText) {
      if (success) {
        var successLabel = jobStateLabel(j, phase);
        var downNow = instIsDown(j);
        tipText.textContent = '已抢到卡：' + gpuLabel(j.gpu_model) + ' · 实例 ' + j.instance_id
          + ' ' + successLabel + '，实例详情与操作（' + (downNow ? '开机/销毁' : '延期/关机/销毁')
          + '）已移到上方「仙宫云现有实例」。';
      } else if (hasInst) {
        tipText.textContent = '当前已有 ' + cnt + ' 台现有实例，已默认收起抢卡部署，避免重复开卡计费。';
      }
    }
    if (toggleBtn) toggleBtn.textContent = open ? '收起抢卡部署 ▴' : '展开抢卡部署 ▾';
    if (sum) {
      var picked = (state.gpuOrder || []).filter(function (id) { return state.gpuChecked[id]; }).map(gpuLabel);
      var interval = ($('xgyInterval') && $('xgyInterval').value) || (state.config && state.config.grab_interval_seconds) || 30;
      if (open) {
        sum.textContent = '按优先级依次尝试抢卡，抢到后用预设镜像部署并自动接入执行端。';
      } else if (success) {
        var readyLabel = instIsDown(j) ? jobStateLabel(j, phase) : '已就绪';
        sum.textContent = '已抢到卡：' + gpuLabel(j.gpu_model) + ' · 实例 ' + j.instance_id
          + ' ' + readyLabel + '，详情见上方现有实例。';
      } else if (hasInst) {
        sum.textContent = '已有 ' + cnt + ' 台现有实例；如需加开新卡可打开右侧开关。';
      } else {
        sum.textContent = '默认收起' + (picked.length ? ' · 已选 ' + picked.slice(0, 2).join(' / ') : '') + ' · 间隔 ' + interval + 's，打开右侧开关开始抢卡。';
      }
    }
    var imgSum = $('xgyImageSummary');
    if (imgSum) {
      var rawImg = String(($('xgyImageId') && $('xgyImageId').value) || '').trim();
      var imgId = imageIdOf(rawImg);
      var imgType = ($('xgyImageType') && $('xgyImageType').value) || 'community';
      var imgPreset = imagePresetOf(imgId);
      var imgLive = imageLiveOf(imgId);
      if (imgLive && imgLive.ok && imgLive.name) {
        imgSum.textContent = imgLive.name + ' · ' + imageTypeLabel(imgLive.image_type || imgType);
      } else {
        imgSum.textContent = imgPreset ? (imgPreset.label + ' · ' + imageTypeLabel(imgType))
          : !rawImg ? '未填镜像 ID'
            : imgId ? ('镜像 ' + imgId.slice(0, 12) + '… · ' + imgType)
              : ('自定义镜像 · ' + imgType);
      }
    }
    paintImagePresets();
    paintDeploySummary();
    var budSum = $('xgyBudgetSummary');
    if (budSum) {
      var mw = ($('xgyMaxWait') && $('xgyMaxWait').value) || '0';
      var iv = ($('xgyInterval') && $('xgyInterval').value) || '30';
      var bg = ($('xgyBudget') && $('xgyBudget').value) || '0';
      var ad = ($('xgyAutoDestroy') && $('xgyAutoDestroy').value) || '0';
      budSum.textContent = (Number(mw) > 0 ? '等 ' + mw + 'h' : '不限时')
        + ' · 间隔 ' + iv + 's'
        + (Number(bg) > 0 ? ' · 预算 ¥' + bg : '')
        + (Number(ad) > 0 ? ' · ' + ad + 'h 自动销毁' : '');
    }
  }
  function syncNotifyVisibility() {
    var sec = $('xgyNotifySec');
    var body = $('xgyNotifyBody');
    var sw = $('xgyNotifyEnableToggle');
    var badge = $('xgyNotifyBadge');
    var sum = $('xgyNotifySummary');
    if (!body) return;
    var activeNames = (state.notifyAdded || []).filter(function (id) {
      var cfgMap = (state.config && state.config.notify) || {};
      return cfgMap[id] && cfgMap[id].enabled;
    }).map(function (id) { return CHANNEL_LABEL[id] || id; });
    var hasAny = (state.notifyAdded || []).length > 0;
    var open = state.notifyManualExpanded !== null ? state.notifyManualExpanded : hasAny;
    body.hidden = !open;
    if (sec) sec.classList.toggle('is-open', open);
    if (sw) sw.checked = open;
    if (badge) {
      badge.textContent = activeNames.length ? ('已开启 ' + activeNames.length + ' 项') : (hasAny ? '已添加' : '未开启');
      badge.className = 'xgy-badge' + (activeNames.length ? ' ok' : '');
    }
    if (sum) {
      sum.textContent = activeNames.length
        ? ('已启用：' + activeNames.join('、') + '；需要修改时保持开关打开。')
        : (open ? '选择渠道类型后按需添加；保存后生效。' : '默认关闭；需要抢到卡、即将销毁或余额不足提醒时打开开关。');
    }
  }
  function updateInstBadge(text, kind) {
    var b = $('xgyInstBadge');
    if (!b) return;
    b.textContent = text;
    b.className = 'xgy-badge' + (kind ? ' ' + kind : '');
  }
  async function loadInstances(btn, silent) {
    var host = $('xgyInstances');
    var sec = $('xgyInstancesSec');
    var cl = $('xgyConsoleLink');
    if (cl) cl.href = links().console_instances;
    if (!state.config || !state.config.has_token) {
      state.instances = [];
      state.instancesLoaded = false;
      if (sec) sec.classList.remove('has-live');
      if (!state.config) {
        /* 配置没读到 ≠ 没配令牌：别把两件事都说成「未配置令牌」 */
        updateInstBadge('配置未读到', '');
        if (host) host.innerHTML = '<div class="xgy-empty">配置接口暂时没读到，先到上方点「重新读取」或直接保存访问令牌；读到后这里会自动展示账号里现有的全部实例。</div>';
      } else {
        updateInstBadge('未配置令牌', '');
        if (host) host.innerHTML = '<div class="xgy-empty">配置仙宫云访问令牌后，这里会自动展示账号里现有的全部实例。</div>';
      }
      syncGrabVisibility();
      return;
    }
    if (btn) btn.disabled = true;
    updateInstBadge('刷新中…', 'live');
    try {
      var d = await api('/api/xiangongyun/instances');
      var rows = Array.isArray(d) ? d : ((d && d.instances) || []);
      state.instances = rows;
      state.instancesLoaded = true;
      var liveCount = rows.filter(isLiveInstanceRow).length;
      if (sec) sec.classList.toggle('has-live', liveCount > 0);
      if (!rows.length) {
        updateInstBadge('无现有实例', '');
        if (host) host.innerHTML = '<div class="xgy-empty">仙宫云账号里当前没有实例，可在下方一键抢卡部署。</div>';
        syncGrabVisibility();
        return;
      }
      updateInstBadge(liveCount ? ('已有 ' + liveCount + ' 台实例') : ('共 ' + rows.length + ' 条记录'), liveCount ? 'ok' : '');
      /* 本地已有画布：每一行只给仙宫云控制台入口（上游 web_url 是 80 端口容器映射，不能用）；
         本页实例的延期/关机/销毁等操作在列表下方的详情卡（#xgyInstJob）里。 */
      var consoleUrl = safeUrl(links().console_instances);
      var consoleLinkHtml = consoleUrl
        ? '<a class="xgy-inst-link" href="' + esc(consoleUrl) + '" target="_blank" rel="noopener">仙宫云控制台 ↗</a>'
        : '';
      if (host) {
        host.innerHTML = '<div class="xgy-inst-cards">' + rows.map(function (r) {
          var id = pick(r, ['instance_id', 'id', 'uuid']);
          var name = pick(r, ['name', 'instance_name', 'label']);
          var status = pick(r, ['status', 'state', 'phase']);
          var stLow = String(status || '').toLowerCase();
          var isRun = stLow === 'running' || stLow === 'booting' || stLow === 'starting' || stLow === 'deploying';
          var isStop = BOOTABLE.indexOf(stLow) >= 0 || stLow.indexOf('freeze') === 0;
          var isBusy = isRun || stLow.indexOf('backing_up') >= 0 || stLow.indexOf('shutting_down') >= 0
            || stLow === 'destroying' || stLow.indexOf('saving') === 0
            || stLow.indexOf('freezing') === 0 || stLow.indexOf('replacing') === 0;
          var dotCls = isRun ? ' ok' : (isStop || isBusy ? ' warn' : '');
          var badgeCls = isRun ? ' ok' : (isStop || isBusy ? ' warn' : '');
          var statusText = PHASE_LABEL[stLow] || status || '';
          if (stLow.indexOf('backing_up') >= 0) {
            /* 上游开放接口只有 status=shutdown_backing_up；progress 目前恒为 0（网页端 6.8% 那个值不返回），有值才显示 */
            var bkPg = Number(pick(r, ['progress', 'backup_progress']));
            if (isFinite(bkPg) && bkPg > 0 && bkPg <= 100) statusText += ' ' + bkPg + '%';
          }
          var gpu = pick(r, ['gpu_model', 'gpu', 'gpu_type', 'model']);
          var price = pick(r, ['price_per_hour', 'price']);
          var imgFee = Number(pick(r, ['image_price']));
          var rowOff = isStop || stLow.indexOf('shutdown') === 0 || stLow.indexOf('backing') >= 0
            || stLow.indexOf('freez') === 0;
          var priceText = '';
          if (rowOff) {
            /* 已关机按平台口径显示磁盘保留费，不再拿 GPU 单价误导 */
            var retain = Number(pick(r, ['retain_price']));
            if (isFinite(retain) && retain > 0) priceText = '关机保留 ' + moneyTiny(retain) + '/h';
          } else if (price !== '') {
            /* 平台 price_per_hour 已含镜像费（base_price + image_price），把构成写出来 */
            priceText = money(price) + '/h'
              + (isFinite(imgFee) && imgFee > 0 ? '（含镜像 ' + money(imgFee) + '/h）' : '');
          }
          var extra = extraText(r, ['instance_id', 'id', 'uuid', 'name', 'instance_name',
            'label', 'status', 'state', 'phase', 'gpu_model', 'gpu', 'gpu_type', 'model',
            'price_per_hour', 'price', 'web_url', 'progress', 'backup_progress',
            'retain_price']);
          return '<div class="xgy-inst-card' + (isRun ? ' is-running' : '') + '">'
            + '<div class="xgy-inst-head">'
            + '<span class="xgy-inst-dot' + dotCls + '" aria-hidden="true"></span>'
            + '<b>' + esc(name || id || '实例') + '</b>'
            + (status ? '<span class="xgy-badge' + badgeCls + '">' + esc(statusText) + '</span>' : '')
            + consoleLinkHtml
            + '</div>'
            + '<div class="xgy-inst-meta">'
            + (gpu ? '<div class="xgy-inst-kv"><i>GPU 型号</i><span>' + esc(gpuLabel(gpu)) + '</span></div>' : '')
            + (priceText ? '<div class="xgy-inst-kv"><i>计费</i><span>' + esc(priceText) + '</span></div>' : '')
            + (id && name ? '<div class="xgy-inst-kv"><i>实例 ID</i><code>' + esc(id) + '</code></div>' : '')
            + '</div>'
            + (extra ? '<span class="xgy-row-sub">' + esc(extra) + '</span>' : '')
            + '</div>';
        }).join('') + '</div>';
      }
      syncGrabVisibility();
    } catch (e) {
      updateInstBadge('读取失败', 'bad');
      if (host) host.innerHTML = '<div class="xgy-empty">拉取实例失败：' + esc(e.message) + '</div>';
      if (!silent) toast('拉取实例失败：' + e.message, true);
      syncGrabVisibility();
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function probeImage(btn) {
    var hint = $('xgyImageProbe');
    var raw = String(($('xgyImageId') || {}).value || '').trim();
    var id = imageIdOf(raw);
    if (!id) {
      if (hint) {
        hint.textContent = '这不是镜像 ID：粘贴平台镜像详情页链接或 UUID';
        hint.className = 'xgy-probe-err';
      }
      toast('镜像 ID 认不出来：粘贴详情页链接或 UUID', true);
      return;
    }
    setVal('xgyImageId', id);
    if (btn) btn.disabled = true;
    try {
      var d = await api('/api/xiangongyun/image?id=' + encodeURIComponent(id));
      var img = (d && d.image) || {};
      if (IMAGE_TYPES.indexOf(img.image_type) >= 0) setVal('xgyImageType', img.image_type);
      state.imageProbe = { id: id, name: img.name || '', price: img.price };
      state.imageLive = state.imageLive || {};
      state.imageLive[id] = { ok: !!(img.name || img.id), name: img.name || '', price: img.price,
        image_type: img.image_type || '', status: img.status || '', at: Date.now() };
      if (hint) {
        hint.textContent = '已核对：' + (img.name || id)
          + ' · 类型 ' + (img.image_type || '未知')
          + (img.price != null ? ' · 镜像费 ' + money(img.price) + '/h' : '')
          + '（类型已按平台登记回填）';
        hint.className = 'xgy-probe-ok';
      }
      persistGrabDraft();
      syncGrabVisibility();
      renderGpu();
      toast('镜像已核对：' + (img.name || id));
    } catch (e) {
      if (hint) {
        hint.textContent = '核对失败：' + (e.message || String(e));
        hint.className = 'xgy-probe-err';
      }
      toast('镜像核对失败：' + (e.message || String(e)), true);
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
        host.innerHTML = '<div class="xgy-empty">仙宫云账号里没有自建镜像；可点上面的内置镜像，其他公开/社区镜像请把详情页链接贴到「镜像 ID」再点「校验」。</div>';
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
  /* 关机 / 销毁确认框带上当前远端 GPU 信息：弹窗在设置弹窗里按真实视口居中后，
     背后的任务卡可能被遮住，靠这一行确认操作的是哪台机器。 */
  function instNote(j) {
    if (!j) return '';
    var parts = [];
    if (j.gpu_model) parts.push(gpuLabel(j.gpu_model));
    if (j.instance_id) parts.push(j.instance_id);
    if (j.deployed_at) parts.push('部署于 ' + fmtTime(j.deployed_at));
    return parts.length ? '当前远端 GPU：' + parts.join(' · ') : '';
  }
  var BILLING_NOTE = '计费口径：关机保留 GPU 继续按全额计费；关机释放 GPU 后只收磁盘费 '
    + '¥0.00003/GB/h，下次开机要重新抢卡；销毁实例立即停费，但磁盘数据一并没了。'
    + '具体以仙宫云账单为准。';

  async function onAction(act, el) {
    if (act === 'reload-config') return loadConfig(true);
    if (act === 'toggle-grab-form') {
      if (el && el.type === 'checkbox') state.grabManualExpanded = !!el.checked;
      else {
        var body = $('xgyGrabFormBody');
        state.grabManualExpanded = !!(body && body.hidden);
      }
      syncGrabVisibility();
      return undefined;
    }
    if (act === 'qty') {
      var n = Math.max(1, Math.min(8, Math.round(Number(el.getAttribute('data-n')) || 1)));
      setVal('xgyGpuCount', n);
      paintQtyChips();
      paintEstimate();
      persistGrabDraft();
      syncGrabVisibility();
      return undefined;
    }
    if (act === 'toggle-notify-sec') {
      if (el && el.type === 'checkbox') state.notifyManualExpanded = !!el.checked;
      else {
        var nb = $('xgyNotifyBody');
        state.notifyManualExpanded = !!(nb && nb.hidden);
      }
      syncNotifyVisibility();
      return undefined;
    }
    if (act === 'refresh-all') {
      await refreshStatus();
      await refreshBalance(false);
      await loadInstances(null, true);
      toast('状态已刷新');
      return undefined;
    }
    if (act === 'refresh-balance') return withBusy(el, function () { return refreshBalance(true); });
    if (act === 'toggle-balance-eye') {
      if (balHidden()) revealAmounts(); else hideAmounts();
      return undefined;
    }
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
        var okCfg = await loadConfig(false, 2);
        toast(okCfg ? '令牌已保存' : '令牌已保存，但配置接口仍没读到：' + configErrorText(), !okCfg);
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
        await loadConfig(false, 2);
        await refreshStatus();
      });
    }
    if (act === 'interval') { setVal('xgyInterval', el.getAttribute('data-sec')); persistGrabDraft(); return undefined; }
    if (act === 'gpu-preset') { applyPreset(el.getAttribute('data-id')); return undefined; }
    if (act === 'image-preset') { applyImagePreset(el.getAttribute('data-id')); return undefined; }
    if (act === 'gpu-up') { moveGpu(el.getAttribute('data-id'), -1); return undefined; }
    if (act === 'gpu-down') { moveGpu(el.getAttribute('data-id'), 1); return undefined; }
    if (act === 'load-images') return loadImages(el);
    if (act === 'probe-image') return probeImage(el);
    if (act === 'pick-image') {
      setVal('xgyImageId', el.getAttribute('data-id') || '');
      var type = el.getAttribute('data-type');
      if (IMAGE_TYPES.indexOf(type) >= 0) setVal('xgyImageType', type);
      persistGrabDraft();
      syncGrabVisibility();
      renderGpu();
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
        state.grabWaiting = true;   // 本次会话点过抢卡：就绪时告知「已抢到卡」并自动收起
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
      var curJob = job();
      var yesShut = await confirmBox({
        title: release ? '关机释放 GPU' : '关机（保留 GPU）',
        message: (release
          ? '关机并释放 GPU：之后只收磁盘费，下次开机要重新抢卡，可能抢不到。'
          : '关机但保留 GPU：机器不开机也继续按全额计费，好处是随时开机不用再抢。')
          + '\n' + BILLING_NOTE,
        note: instNote(curJob),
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
        note: instNote(job()),
        okText: '销毁实例', danger: true
      });
      if (!yesDestroy) return undefined;
      return withBusy(el, async function () {
        await api('/api/xiangongyun/destroy', 'POST', { confirm: true });
        toast('实例已销毁，计费停止');
        await refreshStatus();
        await loadInstances(null, true);
        await refreshBalance(false);
      });
    }
    if (act === 'notify-add') {
      var sel = $('xgyNotifyAddType');
      var pickId = sel ? String(sel.value || '') : '';
      if (!pickId || state.notifyAdded.indexOf(pickId) >= 0) return undefined;
      var keepBefore = snapshotNotify();
      state.notifyAdded.push(pickId);
      renderNotify();
      applyNotifySnapshot(keepBefore);
      var addedCard = document.querySelector('[data-card="' + pickId + '"]');
      var firstInp = addedCard && addedCard.querySelector('input:not([type="checkbox"])');
      if (firstInp) firstInp.focus();
      return undefined;
    }
    if (act === 'notify-remove') {
      var rmCh = CHANNELS.filter(function (c) { return c.id === el.getAttribute('data-channel'); })[0];
      if (!rmCh) return undefined;
      var savedCfg = channelCfg(rmCh.id);
      if (!channelConfigured(rmCh, savedCfg)) {
        var keepLocal = snapshotNotify();
        delete keepLocal[rmCh.id];
        state.notifyAdded = state.notifyAdded.filter(function (id) { return id !== rmCh.id; });
        delete state.notifyResult[rmCh.id];
        renderNotify();
        applyNotifySnapshot(keepLocal);
        persistNotifyDraft();
        return undefined;
      }
      var yesRm = await confirmBox({
        title: '移除' + rmCh.label,
        message: '将关闭并清空该通知渠道的已保存配置与密钥，之后如需使用可重新添加。',
        okText: '移除渠道', danger: true
      });
      if (!yesRm) return undefined;
      return withBusy(el, async function () {
        var notify = {};
        CHANNELS.forEach(function (c) {
          var cur = Object.assign({}, channelCfg(c.id));
          delete cur.has_secret;
          if (c.id === rmCh.id) {
            cur.enabled = false;
            c.fields.forEach(function (f) {
              if (f.type === 'checkbox') cur[f.key] = c.id === 'email' && f.key === 'ssl';
              else if (f.key === 'port') cur[f.key] = 465;
              else cur[f.key] = '';
            });
          }
          notify[c.id] = cur;
        });
        var cfg = await api('/api/xiangongyun/config', 'PUT', { notify: notify });
        if (!applyConfigResponse(cfg) && state.config) {
          state.config.notify = state.config.notify || {};
          state.config.notify[rmCh.id] = Object.assign({}, notify[rmCh.id], { has_secret: false });
        }
        if (savedCfg.has_secret) {
          await api('/api/xiangongyun/secret', 'POST', { name: rmCh.secret, value: '' });
          if (state.config && state.config.notify && state.config.notify[rmCh.id]) {
            state.config.notify[rmCh.id].has_secret = false;
          }
        }
        var keepAfter = snapshotNotify();
        delete keepAfter[rmCh.id];
        state.notifyAdded = state.notifyAdded.filter(function (id) { return id !== rmCh.id; });
        delete state.notifyResult[rmCh.id];
        renderNotify();
        applyNotifySnapshot(keepAfter);
        markNotifySaved(rmCh.id);
        toast(rmCh.label + '已移除');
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

  /* 配置加载分两段：先取，再渲染。
     - 取不到：state.config=null + configError=真实原因，由状态卡给出原因和令牌入口；
       自动加载（非手动）时短退避重试两轮，服务刚重启的 503 自己就好了。
     - 取到了但某一格渲染抛错：只丢那一格（console.error 留痕），不再掉进 catch
       被误报成「配置没读到」——2026-12-26 之前一个渲染异常就会让整张令牌卡消失。 */
  async function loadConfig(manual, _try) {
    var cfg;
    try {
      cfg = await api('/api/xiangongyun/config');
    } catch (e) {
      var attempt = _try || 0;
      if (!manual && attempt < 2) {
        await new Promise(function (r) { setTimeout(r, 1200 * (attempt + 1)); });
        return loadConfig(false, attempt + 1);
      }
      state.configError = String((e && e.message) || e || '');
      state.config = null;
      state.statusSig = '';
      renderStatusCard(true);
      if (manual) toast('读取云端 GPU 配置失败：' + configErrorText(), true);
      return false;
    }
    state.configError = '';
    state.config = normalizeConfig(cfg) || {};
    var steps = [
      ['GPU 选项', function () { initGpuState(state.config); }],
      ['状态卡', function () { renderStatusCard(true); }],
      ['GPU 预设', function () { renderPresets(); }],
      ['镜像预设', function () { renderImagePresets(); }],
      ['GPU 列表', function () { renderGpu(); }],
      ['抢卡表单', function () { fillForm(state.config); }],
      ['通知新增', function () { initNotifyAdded(); }],
      ['通知表单', function () { renderNotify(); }],
      ['草稿', function () { initDrafts(); }],
      ['任务卡', function () { renderJob(); }],
      ['通知记录', function () { renderNotifyLog(); }],
      ['抢卡折叠', function () { syncGrabVisibility(); }],
      ['通知折叠', function () { syncNotifyVisibility(); }]
    ];
    steps.forEach(function (st) {
      try { st[1](); } catch (err) {
        try { console.error('[xgy] ' + st[0] + ' 渲染失败', err); } catch (e2) {}
      }
    });
    if (manual) toast('配置已重新读取');
    return true;
  }
  async function refreshStatus() {
    if (state.loadingStatus) return;
    state.loadingStatus = true;
    try {
      var d = await api('/api/xiangongyun/status');
      state.status = d || {};
      state.statusAt = Date.now();
      if (typeof state.status.balance_privacy === 'boolean') syncPrivacy(state.status.balance_privacy);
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
    if (t.closest('#xgyGrabSec')) { persistGrabDraft(); syncGrabVisibility(); }
    else if (t.closest('#xgyNotifySec')) { persistNotifyDraft(); syncNotifyVisibility(); }
  }
  function boot() {
    applyPrivacyClass();
    renderImagePresets();
    /* 长按金额（≥450ms）临时放开 5 秒；普通点击不触发，避免误露 */
    var pressTimer = 0;
    document.addEventListener('pointerdown', function (ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('[data-bal-amount]') : null;
      if (!el || !balHidden()) return;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(revealAmounts, 450);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (t) {
      document.addEventListener(t, function () { clearTimeout(pressTimer); });
    });
    document.addEventListener('click', function (ev) {
      var jump = ev.target && ev.target.closest ? ev.target.closest('.xgy-jump a[href]') : null;
      if (jump) {
        var href = jump.getAttribute('href') || '';
        if (href === '#xgyGrabSec' || href === '#xgyGpuList' || href === '#xgyBudgetSec') {
          state.grabManualExpanded = true;
          syncGrabVisibility();
          if (href === '#xgyBudgetSec') {
            var bf = $('xgyBudgetSec'); if (bf) bf.open = true;
          }
        } else if (href === '#xgyNotifySec') {
          state.notifyManualExpanded = true;
          syncNotifyVisibility();
        }
      }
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
      if (t && t.id === 'xgyBalancePrivacy') {
        /* 保密开关即时生效并单独落服务端（不等整表保存），镜像同步各处 */
        var on = !!t.checked;
        syncPrivacy(on);
        api('/api/xiangongyun/config', 'PUT', { balance_privacy: on })
          .then(function () { toast(on ? '余额保密已开：金额默认打码' : '余额保密已关：金额直接显示'); })
          .catch(function (e) { syncPrivacy(!on); toast('保存保密设置失败：' + e.message, true); });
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
      await Promise.all([refreshBalance(false), loadInstances(null, true)]);
      schedulePoll();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
