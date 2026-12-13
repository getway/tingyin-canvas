/* 账号管理页：豆包生成账号 + 账号策略。
 *
 * 这一页只管「有哪些账号、开没开、登没登、任务怎么挑号」；生成怎么走网页是
 * app/doubao/ 的事。网页助手（DeepSeek / 智谱清言等对话账号）2026-12-09 起
 * 整个撤出本页，统一归「AI 助手」栏（settings-modal），这里不再加载 webchat 接口。
 *
 * 状态判定顺序很重要：busy > ready > running。
 * 只看 running 会把「开着窗口但没登录」说成可用，用户点了生成才发现没登。
 */
(function () {
  'use strict';

  var PH = {
    list: document.getElementById('dbList'),
    count: document.getElementById('dbCount'),
    total: document.getElementById('dbTotal'),
    ready: document.getElementById('dbReady'),
    avail: document.getElementById('dbAvail'),
    warn: document.getElementById('dbWarn'),
    browser: document.getElementById('dbBrowser'),
    dot: document.getElementById('engineDot'),
    text: document.getElementById('engineText'),
    policy: document.getElementById('dbPolicy'),
    gate: document.getElementById('dbGate'),
    toastEl: document.getElementById('toast')
  };
  if (!PH.list) return;

  var DATA = { accounts: [], browser: '' };
  var POLICY = null;         // 豆包账号策略（/api/doubao/policy）
  var EDITING = '';        // 正在改名的实例 id：重绘时保留输入框，不吞掉用户正在打的字
  var ADDING = false;
  var TIMER = 0;
  var BUSY = false;        // 有按钮正在等后端（打开要几十秒），期间不轮询重绘
  var GATED = false;       // 开源包：豆包后端不在，页面只读，操作全禁用

  /* 版本门（判据在后端 /api/edition，与内部版同源，前端不自己猜）：
     开源包里豆包后端被剔，available=false。此时填一张说明卡到横幅、
     禁用所有操作按钮、且不发任何豆包 API 请求（发了也是 404）。
     说明卡的文案走 edition-gate 的 card()，不在本文件里另抄一份。
     老页面没引 edition-gate.js 时按可用处理，避免把内部版锁死。 */
  async function applyEditionGate() {
    var ed = window.__edition;
    if (!ed || typeof ed.load !== 'function' || typeof ed.has !== 'function') return;
    try {
      await ed.load();
    } catch (exc) {
      return;               // 判据接口都读不到就别瞎锁，按原样加载由后端报错
    }
    if (ed.has('doubao')) return;
    GATED = true;
    document.body.classList.add('db-gated');
    if (PH.gate) {
      PH.gate.hidden = false;
      if (typeof ed.card === 'function') PH.gate.innerHTML = ed.card('doubao');
    }
    /* 顶部四个动作按钮 + 标题计数 + 状态灯：一律禁用/改口，不给「能点」的假象。 */
    ['dbAdd', 'dbCheck', 'dbQuota', 'dbStopAll'].forEach(function (id) {
      var b = document.getElementById(id);
      if (b) { b.disabled = true; b.title = '仅内部版可用'; }
    });
    if (PH.count) PH.count.textContent = '仅内部版可用';
    if (PH.dot) PH.dot.classList.remove('ok');
    if (PH.text) PH.text.textContent = '开源版不含豆包后端';
    /* 把区域内容换成一句提示，不再渲染空的账号列表 / 策略条。 */
    if (PH.list) PH.list.innerHTML = '<div class="db-empty">这一项只随内部版发布，开源版没有对应后端，无法添加或管理账号。</div>';
    if (PH.policy) PH.policy.innerHTML = '';
  }
  /* --------------------------------- 工具 --------------------------------- */

  var STRATEGY_LABELS = {
    balanced: '均衡轮换', ordered: '按顺序', fixed: '固定首选'
  };
  var STRATEGY_HINTS = {
    balanced: '用得少的、最久没接活的先用：几个号的额度被摊开',
    ordered: '固定用清单里靠前的号，它用完（或额度尽）才轮到下一个',
    fixed: '只用指定的首选账号；它不可用才按顺序兜底'
  };

  function esc(v) { return window.TingyinDOM.esc(v); }

  function toast(msg, bad) {
    if (!PH.toastEl) return;
    PH.toastEl.textContent = msg;
    PH.toastEl.style.borderColor = bad ? 'var(--danger)' : 'var(--line2)';
    PH.toastEl.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { PH.toastEl.hidden = true; }, 4200);
  }

  async function api(path, method, body) {
    if (GATED) throw new Error('仅内部版可用');   // 兜底：误触也不发豆包后端请求
    return window.TingyinAPI.json(path, method, body);
  }

  /* 状态三层：正在生成 / 已登录可用 / 窗口开着没登录 / 没开。
     额度用尽插在「已登录」之前：号是好的，但它今天接不了活 —— 只说「已登录」
     会让用户以为任务会派到它身上。 */
  function stateOf(row) {
    var q = row.quota || {};
    if (row.busy) return { dot: 'live', tone: 'good', text: '正在生成' };
    if (q.exhausted) {
      return { dot: 'live', tone: 'bad', out: true,
               text: '额度用尽 · ' + untilText(q.resume_in) + '恢复' };
    }
    if (row.ready) return { dot: 'live', tone: 'good', text: row.status || '已登录，可以使用' };
    if (row.running) return { dot: 'idle', tone: 'warn', text: row.status || '窗口开着，但还没有登录豆包' };
    return { dot: '', tone: '', text: row.status || '未打开' };
  }

  /* 恢复倒计时说人话：只说「大约多久」，不给具体到秒的假精确。 */
  function untilText(seconds) {
    var s = Math.max(0, Number(seconds) || 0);
    if (s >= 3600) return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分钟后';
    if (s > 60) return Math.floor(s / 60) + ' 分钟后';
    return '很快';
  }

  /* 额度那一行小字。网页不显示余量，所以只写「今日用了几次」和「检查过什么」，
     绝不编一个「还剩 N 次」—— 猜出来的数字会被拿去排计划。 */
  function quotaText(row) {
    var q = row.quota || {};
    var bits = [];
    if (q.used) bits.push('今日已用 ' + q.used + ' 次');
    if (q.exhausted) {
      if (!bits.length) bits.push('今日额度已用尽');
      if (q.evidence) bits.push('据网页原文判定');
    } else if (q.checked_state === 'ok') {
      bits.push('刚检查：未见用尽提示');
    } else if (q.checked_state === 'cleared') {
      bits.push('已手动解除冷却');
    }
    return bits.join(' · ');
  }

  /* -------------------------------- 渲染 -------------------------------- */

  function rowHtml(row) {
    var s = stateOf(row);
    var editing = EDITING === row.id;
    var name = editing
      ? '<input class="db-rename" data-id="' + esc(row.id) + '" value="' + esc(row.name) + '"' +
        ' maxlength="40" autofocus>'
      : '<b title="点一下改名" data-act="rename" data-id="' + esc(row.id) + '">' + esc(row.name) + '</b>';
    var note = quotaText(row);
    return '<div class="db-row' + (s.dot ? ' is-live' : '') + (row.busy ? ' is-busy' : '') +
        (s.out ? ' is-out' : '') + '">' +
      '<span class="db-dot ' + s.dot + '"></span>' +
      '<div class="db-name">' + name + '<small>' + esc(row.id) + '</small></div>' +
      '<div class="db-state ' + s.tone + '">' + esc(s.text) +
        (note ? '<span class="db-quota' + (s.out ? ' out' : '') + '">' + esc(note) + '</span>' : '') +
      '</div>' +
      '<div class="db-acts">' +
        (s.out
          ? '<button class="btn ghost" data-act="clear" data-id="' + esc(row.id) +
            '" title="已经充值或确认还能用时点这里">恢复</button>'
          : '') +
        (row.running
          ? '<button class="btn ghost" data-act="stop" data-id="' + esc(row.id) + '">关闭</button>'
          : '<button class="btn" data-act="start" data-id="' + esc(row.id) + '">打开</button>') +
        '<button class="btn ghost danger" data-act="del" data-id="' + esc(row.id) + '">移除</button>' +
      '</div>' +
    '</div>';
  }

  function addRowHtml() {
    return '<div class="db-row">' +
      '<span class="db-dot"></span>' +
      '<div class="db-name"><input id="dbAddName" maxlength="40" placeholder="账号名字，例如 豆包-1"></div>' +
      '<div class="db-state">创建后点「打开」，在窗口里登录豆包</div>' +
      '<div class="db-acts">' +
        '<button class="btn" data-act="add-ok">创建</button>' +
        '<button class="btn ghost" data-act="add-cancel">取消</button>' +
      '</div>' +
    '</div>';
  }

  function render() {
    var rows = DATA.accounts || [];
    var ready = rows.filter(function (r) { return r.ready; });
    var usable = ready.filter(function (r) { return !(r.quota || {}).exhausted; });
    var out = ready.length - usable.length;
    PH.total.textContent = rows.length;
    PH.ready.textContent = ready.length;
    PH.avail.textContent = usable.length;
    PH.avail.style.color = out ? 'var(--danger)' : '';
    PH.count.textContent = rows.length
      ? rows.length + ' 个账号 · ' + rows.filter(function (r) { return r.running; }).length + ' 个窗口开着' + (out ? ' · ' + out + ' 个额度用尽' : '')
      : '还没有账号';
    /* 浏览器路径只留文件名：一整条磁盘绝对路径比这一屏别的内容都长，
       而且对用户没有信息量 —— 他只需要知道「有没有、是哪个」。 */
    var exe = String(DATA.browser || '');
    var name = exe ? exe.split(/[\\/]/).pop() : '';
    PH.browser.textContent = name ? '浏览器：' + name : '没找到 Chrome / Edge';
    PH.browser.className = 'ch-hint' + (name ? '' : ' ch-warn');
    PH.text.textContent = name ? '浏览器就绪' : '没找到浏览器';
    PH.dot.classList.toggle('ok', !!name);

    if (!rows.length && !ADDING) {
      PH.list.innerHTML = '<div class="db-empty"><b>还没有账号实例</b>' +
        '点右上角「添加账号」建一个，再用它打开豆包登录。每个账号一个独立窗口，互不干扰。</div>';
      return;
    }
    PH.list.innerHTML = rows.map(rowHtml).join('') + (ADDING ? addRowHtml() : '');
    if (ADDING) {
      var input = document.getElementById('dbAddName');
      if (input) {
        input.focus();
        input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); submitAdd(); }
          if (e.key === 'Escape') { e.preventDefault(); ADDING = false; render(); }
        });
      }
    }
    if (EDITING) {
      var box = PH.list.querySelector('.db-rename');
      if (box) {
        box.focus();
        box.select();
        box.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); submitRename(box); }
          if (e.key === 'Escape') { e.preventDefault(); EDITING = ''; render(); }
        });
        box.addEventListener('blur', function () { submitRename(box); });
      }
    }
  }

  /* 轮询：有窗口开着、或有账号在额度冷却期才刷。前者窗口状态会变，后者倒计时
     要走、冷却到期要自己复原；全部关着又没冷却时没有任何状态会变，定时请求只是
     白烧 CPU。 */
  function schedule() {
    clearTimeout(TIMER);
    var live = (DATA.accounts || []).some(function (r) {
      return r.running || (r.quota || {}).exhausted;
    }) || ADDING || EDITING;
    if (!live || BUSY) return;
    TIMER = setTimeout(function () { load(true); }, 5000);
  }

  /* ------------------------- 账号策略（豆包组） ------------------------- */

  function policyHtml() {
    if (!POLICY) return '<div class="db-policy loading">读取策略…</div>';
    var cur = POLICY.strategy || 'balanced';
    var opts = ['balanced', 'ordered', 'fixed'].map(function (s) {
      return '<option value="' + s + '"' + (s === cur ? ' selected' : '') + '>' +
        STRATEGY_LABELS[s] + '</option>';
    }).join('');
    var pref = POLICY.preferred || '';
    var sel = '<select id="dbPrefAccount"><option value="">（选一个账号）</option>' +
      (POLICY.accounts || []).map(function (r) {
        return '<option value="' + esc(r.id) + '"' + (r.id === pref ? ' selected' : '') + '>' +
          esc(r.name) + '</option>';
      }).join('') + '</select>';
    return '<div class="db-policy-head"><b>账号策略</b>' +
      '<select id="dbStrategy">' + opts + '</select>' +
      '<span class="db-policy-pref' + (cur === 'fixed' ? '' : ' hide') + '" id="dbPrefRow">' +
      '首选 ' + sel + '</span>' +
      '<span class="ch-hint" id="dbPolicyHint">' + esc(POLICY.note ||
        STRATEGY_HINTS[cur] || '') + '</span></div>' +
      '<div class="db-nomark-row">' +
      '<label><input type="checkbox" id="dbNomark"' +
      (POLICY.nomark === false ? '' : ' checked') + '> 出片后取无水印母版</label>' +
      '<span class="ch-hint">母版是网页里那份没带平台标识的原件（图更大、视频码率更高）；' +
      '取不到会自动退回带标识的版本，不影响出片。对外发布请自行确认平台的 AI 标识要求。</span>' +
      '</div>' +
      '<div class="db-nomark-get">' +
      '<input id="dbConv" type="url" placeholder="粘贴对话地址，如 https://www.doubao.com/chat/3846…">' +
      '<select id="dbConvKind"><option value="video">视频</option><option value="image">图片</option></select>' +
      '<button type="button" id="dbNomarkGet">取母版</button>' +
      '<span class="ch-hint" id="dbNomarkHint">对已有对话补取一份，不覆盖原文件。</span>' +
      '</div>';
  }

  async function loadPolicy(silent) {
    try {
      POLICY = await api('/api/doubao/policy');
    } catch (exc) {
      POLICY = null;
      if (!silent) toast('读取策略失败：' + exc.message, true);
    }
    paintPolicy();
  }

  function paintPolicy() {
    if (!PH.policy) return;
    PH.policy.innerHTML = policyHtml();
    PH.policy.classList.toggle('is-fixed', !!(POLICY && POLICY.strategy === 'fixed'));
  }

  async function savePolicy(patch) {
    BUSY = true;
    try {
      POLICY = await api('/api/doubao/policy', 'PUT', patch);
      toast('策略已保存：' + (STRATEGY_LABELS[POLICY.strategy] || POLICY.strategy));
    } catch (exc) {
      toast('保存策略失败：' + exc.message, true);
    } finally {
      BUSY = false;
      paintPolicy();
    }
  }

  /* 手动取「母版」：给一条已有对话地址，另存一份不带平台标识的产物（不覆盖原文件）。 */
  async function takeNomark() {
    var box = document.getElementById('dbConv');
    var kind = document.getElementById('dbConvKind');
    var hint = document.getElementById('dbNomarkHint');
    var url = box ? String(box.value || '').trim() : '';
    if (!url) { toast('先粘贴一条豆包对话地址', true); return; }
    BUSY = true;
    if (hint) hint.textContent = '正在取母版…（会切一次浏览器页面，十几秒）';
    try {
      var res = await api('/api/doubao/nomark', 'POST', {
        conversation: url, kind: kind ? kind.value : 'video'
      });
      var items = res.items || [];
      var first = items[0] || {};
      if (hint) {
        hint.textContent = '已存 ' + items.length + ' 个：' +
          items.map(function (r) { return r.name; }).join('、');
      }
      toast('母版已存：' + (first.name || '') +
        (first.width ? '（' + first.width + '×' + first.height + '）' : ''));
    } catch (exc) {
      if (hint) hint.textContent = '取母版失败：' + exc.message;
      toast('取母版失败：' + exc.message, true);
    } finally {
      BUSY = false;
    }
  }

  async function load(silent) {
    try {
      DATA = await api('/api/doubao/accounts');
      if (!silent) {
        PH.warn.hidden = true;
      }
      render();
    } catch (exc) {
      PH.count.textContent = '读取失败';
      if (!silent) toast('读取账号失败：' + exc.message, true);
    }
    schedule();
  }
  /* -------------------------------- 动作 -------------------------------- */

  async function submitAdd() {
    var input = document.getElementById('dbAddName');
    var name = input ? String(input.value || '').trim() : '';
    if (!name) { toast('先给账号起个名字', true); return; }
    BUSY = true;
    try {
      await api('/api/doubao/accounts', 'POST', { name: name });
      ADDING = false;
      toast('已创建「' + name + '」，点「打开」登录豆包');
      await load();
    } catch (exc) {
      toast('创建失败：' + exc.message, true);
    } finally {
      BUSY = false;
      schedule();
    }
  }

  async function submitRename(box) {
    var id = box.getAttribute('data-id');
    var name = String(box.value || '').trim();
    EDITING = '';
    var row = (DATA.accounts || []).filter(function (r) { return r.id === id; })[0];
    if (!row || !name || name === row.name) { render(); return; }
    try {
      await api('/api/doubao/accounts/' + encodeURIComponent(id), 'PATCH', { name: name });
      row.name = name;
      render();
    } catch (exc) {
      toast('改名失败：' + exc.message, true);
      render();
    }
  }

  async function startOne(id) {
    BUSY = true;
    PH.count.textContent = '正在打开窗口…（第一次要选浏览器，可能要十几秒）';
    try {
      await api('/api/doubao/accounts/' + encodeURIComponent(id) + '/start', 'POST');
      toast('窗口已打开：在里面登录豆包，然后点「检查登录」');
    } catch (exc) {
      toast('打开失败：' + exc.message, true);
    } finally {
      BUSY = false;
      await load();
    }
  }

  async function stopOne(id) {
    BUSY = true;
    try {
      var res = await api('/api/doubao/accounts/' + encodeURIComponent(id) + '/stop', 'POST');
      if (res.stopped) toast('已关闭');
      else toast(res.reason || '没有关掉，请手动关那个窗口', true);
    } catch (exc) {
      toast('关闭失败：' + exc.message, true);
    } finally {
      BUSY = false;
      await load();
    }
  }

  /* 检查额度：只看网页上有没有「已用尽」的提示。不发消息、不消耗额度，
     所以结论只有「用尽 / 没看到 / 检查失败」——不报剩余次数（网页没有这个数）。 */
  async function checkQuota() {
    BUSY = true;
    PH.count.textContent = '正在检查额度…（要切新对话，每个号几秒）';
    try {
      var res = await api('/api/doubao/quota/refresh', 'POST', {});
      var rows = res.accounts || [];
      var bad = rows.filter(function (r) { return r.state === 'exhaust'; });
      var err = rows.filter(function (r) { return r.state === 'error'; });
      if (bad.length) {
        toast(bad.length + ' 个账号额度已用尽：' + bad.map(function (r) { return r.name; }).join('、'), true);
      } else if (err.length) {
        toast(err.length + ' 个账号检查失败，其余未见用尽提示', true);
      } else {
        toast('检查完 ' + rows.length + ' 个账号：都没看到额度用尽的提示（网页不显示余量）');
      }
    } catch (exc) {
      toast('检查失败：' + exc.message, true);
    } finally {
      BUSY = false;
      await load();
    }
  }

  /* 解除冷却：判断错了或已经充值，别让一个正则把人卡一整天。 */
  async function clearQuota(id) {
    BUSY = true;
    try {
      await api('/api/doubao/quota/' + encodeURIComponent(id) + '/clear', 'POST');
      toast('已解除额度冷却，现在可以派任务给它');
    } catch (exc) {
      toast('解除失败：' + exc.message, true);
    } finally {
      BUSY = false;
      await load();
    }
  }

  async function removeOne(id) {
    var row = (DATA.accounts || []).filter(function (r) { return r.id === id; })[0];
    var msg = '移除「' + (row ? row.name : id) + '」？\n\n浏览器目录会保留（里面有登录态），' +
              '只是不再出现在列表里。要彻底删掉请手动删除 data/doubao/profiles/' + id;
    /* 站内深色确认框；弹层没加载时回退原生 confirm */
    var yes = window.siteConfirm
      ? await window.siteConfirm({ title: '移除账号', message: msg, danger: true })
      : window.confirm(msg);
    if (!yes) return;
    BUSY = true;
    try {
      var res = await api('/api/doubao/accounts/' + encodeURIComponent(id), 'DELETE');
      toast(res.stop && res.stop.stopped === false ? '已移除，但窗口没关掉' : '已移除');
    } catch (exc) {
      toast('移除失败：' + exc.message, true);
    } finally {
      BUSY = false;
      await load();
    }
  }

  async function checkLogin() {
    try {
      await api('/api/doubao/connect', 'POST');
    } catch (exc) {
      toast(exc.message, true);
      return;
    }
    PH.count.textContent = '正在检查登录…';
    var deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 1200); });
      try {
        var st = await api('/api/doubao/status');
        if (st.phase) PH.count.textContent = st.phase;
        if (!st.connecting) {
          if (st.connected) {
            var usable = typeof st.available_count === 'number' ? st.available_count : st.ready_count;
            toast('已连接：' + usable + ' 个账号可接活' +
                  (st.ready_count > usable ? '（' + (st.ready_count - usable) + ' 个额度用尽）' : ''));
          } else toast(st.error || '没有已登录的账号', true);
          break;
        }
      } catch (exc) { break; }
    }
    await load();
  }

  async function stopAll() {
    var msg = '关闭所有浏览器窗口？登录态会保留，下次打开还是登录状态。';
    /* 站内深色确认框；弹层没加载时回退原生 confirm */
    var yes = window.siteConfirm
      ? await window.siteConfirm({ title: '关闭全部窗口', message: msg })
      : window.confirm(msg);
    if (!yes) return;
    BUSY = true;
    try {
      var res = await api('/api/doubao/stop-all', 'POST');
      var bad = (res.results || []).filter(function (r) { return r.stopped === false; });
      toast(bad.length ? bad.length + ' 个窗口没关掉，请手动关' : '全部已关闭', bad.length > 0);
    } catch (exc) {
      toast('关闭失败：' + exc.message, true);
    } finally {
      BUSY = false;
      await load();
    }
  }

  /* -------------------------------- 绑定 -------------------------------- */

  document.getElementById('dbAdd').addEventListener('click', function () {
    ADDING = true;
    render();
  });
  document.getElementById('dbCheck').addEventListener('click', checkLogin);
  document.getElementById('dbQuota').addEventListener('click', checkQuota);
  document.getElementById('dbStopAll').addEventListener('click', stopAll);

  /* 策略条：策略切换 / 首选账号。change 委托在 document 上（策略条会被重绘）。 */
  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.id) return;
    if (t.id === 'dbStrategy') {
      var patch = { strategy: t.value };
      if (t.value === 'fixed') {
        var sel = document.getElementById('dbPrefAccount');
        if (sel && sel.value) patch.preferred = sel.value;
      }
      savePolicy(patch);
    } else if (t.id === 'dbPrefAccount' && t.value) {
      savePolicy({ strategy: 'fixed', preferred: t.value });
    } else if (t.id === 'dbNomark') {
      savePolicy({ nomark: !!t.checked });
    }
  });

  /* 手动取母版：策略条会被重绘，所以用 document 委托 */
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('#dbNomarkGet') : null;
    if (!btn || BUSY) return;
    takeNomark();
  });

  PH.list.addEventListener('click', function (event) {
    var el = event.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    var id = el.getAttribute('data-id') || '';
    if (act === 'start') startOne(id);
    else if (act === 'stop') stopOne(id);
    else if (act === 'del') removeOne(id);
    else if (act === 'clear') clearQuota(id);
    else if (act === 'rename') { EDITING = id; render(); }
    else if (act === 'add-ok') submitAdd();
    else if (act === 'add-cancel') { ADDING = false; render(); }
  });

  /* 先过版本门再拉数据：开源包里 identified 后直接停住，连一次 404 都不发。 */
  applyEditionGate().then(function () {
    if (GATED) return;
    load();
    loadPolicy();
  });
})();
