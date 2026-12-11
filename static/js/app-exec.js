/* 应用侧「执行渠道」（AGENTS 13.1）
 *
 * 由 apps.js 在渲染右栏详情后调用 window.AppExec.render(modelId, app)。
 * 默认什么都不用配：不写任何字段，跟随全局默认渠道。
 * 想单独指定就选一个渠道；想加远端机器，在这里填地址一次建完并选中。
 * 「逐台勾选节点」收进高级折叠区，只给确实需要的场景。
 */
(function () {
  'use strict';

  var state = { modelId: '', data: null, dirty: false, creating: false };

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function box() { return document.getElementById('appExecBox'); }

  /* 渠道可执行状态的判定在 channel-health.js（与调试运行页、画布弹层同一口径），
     这里只负责把它摆到下拉框里外。脚本没加载时退回「不显示状态」，不报错。 */
  var CH = window.ChannelHealth || {
    of: function () { return { known: false, ok: null, cls: '', text: '' }; },
    suffix: function () { return ''; },
    row: function () { return null; },
    paint: function () {}
  };

  /* 下拉框当前这条渠道的实时状态：跟随全局时看全局默认那一家 */
  function chanState() {
    var d = state.data || {};
    var rows = d.channels || [];
    var sel = document.getElementById('apExecChannel');
    var id = sel ? sel.value : (d.channel_id || '');
    return CH.of(CH.row(rows, id) || CH.row(rows, d.effective_channel));
  }

  function paintChanState() {
    CH.paint(document.getElementById('apExecChanState'), chanState());
  }

  function toast(msg, bad) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.style.borderColor = bad ? 'var(--danger)' : 'var(--line2)';
    el.hidden = false;
    // 应用页用 .ap-toast + hidden，模型应用页用 shell.css 的 .toast + .show；都兼容
    el.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () {
      el.hidden = true;
      el.classList.remove('show');
    }, 3600);
  }

  async function api(path, method, body) {
    var res = await fetch(path, {
      method: method || 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    });
    var text = await res.text();
    var data;
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { detail: text }; }
    if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
    return data;
  }

  function rowHtml(ep, picked) {
    var on = picked.indexOf(ep.key) >= 0;
    return '<label class="ap-exec-row' + (on ? ' on' : '') + '">' +
      '<input type="checkbox" class="ap-exec-check" value="' + esc(ep.key) + '"' +
      (on ? ' checked' : '') + '>' +
      '<span class="ap-exec-row-main"><b>' + esc(ep.label) + '</b>' +
        (ep.default ? '<span class="ap-exec-tag default">默认 · 本机</span>' : '') +
        '<small>' + esc(ep.url) + ' · 并发 ' + esc(ep.concurrency) + '</small></span>' +
      '</label>';
  }

  function advancedHtml(d) {
    var groups = (d.options && d.options.plugins) || [];
    if (!groups.length) return '';
    var list = groups.map(function (g) {
      return '<div class="ap-exec-group"><div class="ap-exec-group-head"><b>' +
        esc(g.plugin) + '</b>' + (g.builtin ? '<span class="ap-exec-tag">内置</span>' : '') +
        '</div>' + (g.endpoints || []).map(function (ep) {
          return rowHtml(ep, d.targets || []);
        }).join('') + '</div>';
    }).join('');
    return '<details class="ap-exec-advanced"><summary>高级：逐台勾选节点</summary>' +
      '<p class="ap-exec-hint">一般不用。勾选后会按「这个应用指定节点」执行，不再跟随渠道；' +
      '渠道或全局默认变更对它不再生效。</p>' +
      '<div class="ap-exec-groups">' + list + '</div>' +
      '<div class="ap-exec-acts"><button class="ap-btn" type="button" data-exec="save-advanced">保存逐台选择</button></div>' +
      '</details>';
  }

  function newFormHtml() {
    return '<div class="ap-exec-new" id="apExecNew">' +
      '<div class="ap-exec-new-row"><input id="apExecNewName" placeholder="渠道名称（可留空，按地址命名）">' +
      '<input id="apExecNewUrl" placeholder="http://远端主机:8188"></div>' +
      '<div class="ap-exec-new-row"><input id="apExecNewToken" type="password"' +
        ' autocomplete="new-password" placeholder="Token（可选；远端镜像要口令时才填）"></div>' +
      '<div class="ap-exec-acts">' +
        '<button class="ap-btn primary" type="button" data-exec="create">创建并选用</button>' +
        '<button class="ap-btn" type="button" data-exec="test-new">测试连接</button>' +
        '<button class="ap-btn" type="button" data-exec="cancel-new">取消</button>' +
        '<span class="ap-exec-state" id="apExecTestState"></span>' +
      '</div><p class="ap-exec-hint">创建后本机节点不受影响，这个应用会跑在新渠道的节点上。</p>' +
      '</div>';
  }

  function fixedHtml(d) {
    var ch = (d.channels || []).filter(function (c) {
      return c.id === d.effective_channel;
    })[0] || {};
    var models = ch.models || [];
    /* v2 登记的厂商没有渠道行（channels.json 里不落盘），地址由后端另给
       channel_base；两处取一个，别让用户看到一条没有地址的说明。 */
    var base = d.channel_base || ch.base || '';
    return '<div class="ap-detail-sec-head"><b>执行渠道</b>' +
      '<span>外部 API 应用固定在所属渠道</span></div>' +
      '<div class="ap-exec-chan"><b>' + esc(d.channel_name || ch.name || '未绑定渠道') + '</b>' +
        '<span class="ap-exec-tag">外部 API</span></div>' +
      '<p class="ap-exec-hint">这个应用走自己的 REST 接口，固定在它所属的外部 API 渠道上' +
        (base ? '（' + esc(base) + '）' : '') + '，不能换成 ComfyUI 渠道。' +
        (models.length > 1 ? ' 同一渠道下还有 ' + (models.length - 1) + ' 个模型。' : '') + '</p>' +
      '<div class="ap-exec-acts"><a class="ap-btn" href="/channels">去渠道页管理</a></div>';
  }

  /* 浏览器渠道（豆包这类）：执行端不是机器，是用户自己浏览器里已登录的账号。
     它没有渠道可换、没有节点可勾，所以这一块只做两件事：把「现在能不能跑」
     说清楚，给一个能去开窗口/换号的入口。
     状态接口与入口地址都从渠道行上取（`status_api` / `manage_url`），这里不认识
     具体是哪一家——以后接第二家浏览器渠道，后端给得出同样的 status 就能直接用。 */
  function browserHtml(d) {
    var manage = String(d.manage_url || '');
    return '<div class="ap-detail-sec-head"><b>执行渠道</b>' +
      '<span>跑在你自己电脑上的浏览器里，不占 ComfyUI 的机器</span></div>' +
      '<div class="ap-exec-chan"><b>' + esc(d.channel_name || '本机浏览器') + '</b>' +
        '<span class="ap-exec-tag">本机浏览器</span>' +
        '<span class="chstat" id="apExecBrowserState"><i></i>正在读取账号状态…</span></div>' +
      '<div class="ap-exec-accounts" id="apExecBrowserAccounts"></div>' +
      '<p class="ap-exec-hint">先开窗口并登录一个号，它才跑得动；账号没就绪时提交会停在' +
        '「检查登录」，不会带着未登录的页面瞎点。</p>' +
      '<div class="ap-exec-acts">' +
        (manage ? '<a class="ap-btn primary" href="' + esc(manage) + '"' +
          ' target="_blank" rel="noopener">管理账号 →</a>' : '') +
        '<button class="ap-btn" type="button" data-exec="browser-refresh">刷新状态</button>' +
      '</div>';
  }

  /* 账号状态：文案与「豆包账号」页同一套（窗口开着 / 没打开 / 未登录 / 就绪）。
     后端那句「未检查」不直接摆给用户——它说的是「我们还没看」，不是「有问题」。 */
  async function paintBrowser(d) {
    var stateEl = document.getElementById('apExecBrowserState');
    var listEl = document.getElementById('apExecBrowserAccounts');
    if (!stateEl || !listEl) return;
    var url = String(d.status_api || '');
    if (!url) { stateEl.innerHTML = '<i></i>这个渠道没有提供状态接口'; return; }
    try {
      var st = await api(url);
      if (!box() || state.modelId !== d.model_id) return;
      var rows = st.accounts || [];
      var ready = Number(st.ready_count || 0);
      var usable = typeof st.available_count === 'number' ? st.available_count : ready;
      var cls = 'chstat', word;
      if (st.connecting) word = '正在检查：' + (st.phase || '…');
      else if (st.connected && usable > 0) {
        word = usable + ' 个号可接活' + (ready > usable ? '（' + (ready - usable) + ' 个额度用尽）' : '');
        cls += ' cl-idle';
      } else if (st.connected) { word = '已连接 · 额度都用尽了'; cls += ' cl-off'; }
      else if (rows.length) { word = '未连接'; cls += ' cl-off'; }
      else { word = '还没有账号'; cls += ' cl-off'; }
      stateEl.className = cls;
      stateEl.innerHTML = '<i></i>' + esc(word);
      listEl.innerHTML = rows.length ? rows.map(function (a) {
        var q = a.quota || {};
        var live = a.running && a.ready && !q.exhausted;
        var txt = !a.running ? '窗口没打开'
          : (q.exhausted ? '额度用尽 · 等恢复'
            : (a.ready ? ('就绪' + (q.used ? ' · 今日 ' + q.used + ' 次' : ''))
              : (a.logged === false ? '未登录' : (a.status || '检查中'))));
        return '<div class="ap-exec-account"><i class="dot' + (live ? ' live' : '') + '"></i>' +
          '<b>' + esc(a.name || a.id) + '</b><span>' + esc(txt) + '</span></div>';
      }).join('') : '<p class="ap-exec-hint">这个渠道还没有账号，去管理页加一个。</p>';
    } catch (e) {
      stateEl.className = 'chstat cl-off';
      stateEl.innerHTML = '<i></i>读不到账号状态';
      listEl.innerHTML = '';
    }
  }

  function html(d) {
    if (d.kind === 'external') return fixedHtml(d);
    if (d.kind === 'browser') return browserHtml(d);
    // 外部 API 渠道只服务外部模型应用，不出现在 ComfyUI 应用的候选里
    var channels = (d.channels || []).filter(function (c) {
      return c.protocol !== 'external';
    });
    var selected = d.channel_id || '';
    var defName = d.default_channel_name || '本机 ComfyUI';
    var defRow = CH.row(channels, d.default_channel);
    var head = '<div class="ap-detail-sec-head"><b>执行渠道</b>' +
      '<span>什么都不用配，默认跟随全局渠道</span></div>';
    var opts = '<option value="">跟随全局默认（' + esc(defName) + '）' +
      esc(CH.suffix(defRow)) + '</option>' +
      channels.map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (c.id === selected ? ' selected' : '') + '>' +
          esc(c.name) + ' · ' + esc(c.node_count) + ' 台' + esc(CH.suffix(c)) +
          (c.is_default ? '（全局默认）' : '') + '</option>';
      }).join('');
    var nodes = (d.effective_channel
      ? (channels.filter(function (c) { return c.id === d.effective_channel; })[0] || {}).live_nodes
      : null) || [];
    var live = nodes.slice(0, 3).map(function (n) { return esc(n.url); }).join('、');
    var label = d.using === 'channel' ? '当前：指定渠道'
      : d.using === 'custom' ? '当前：逐台勾选' : '当前：跟随全局默认';
    return head +
      '<div class="ap-exec-chan"><select id="apExecChannel">' + opts + '</select>' +
        '<span class="chstat" id="apExecChanState"></span>' +
        '<span class="ap-exec-tag' + (d.using === 'default' ? ' default' : '') + '">' +
        label + '</span></div>' +
      '<p class="ap-exec-hint">' +
        (live ? '当前可用节点：' + live + (nodes.length > 3 ? ' 等 ' + nodes.length + ' 台' : '') + '。'
              : '还没有可用节点，先新建一个渠道。') +
        '任务会自动选最闲的一台，一次任务的提交 / 轮询 / 下载锁在同一台。</p>' +
      '<div class="ap-exec-acts">' +
        '<button class="ap-btn primary" type="button" data-exec="save">保存</button>' +
        '<button class="ap-btn" type="button" data-exec="reset">恢复跟随全局</button>' +
        '<button class="ap-btn" type="button" data-exec="new">＋ 新建渠道</button>' +
        '<span class="ap-exec-state" id="apExecState">' +
          (d.using === 'default' ? '全局默认改了，这里自动跟着变' : '已单独指定') + '</span>' +
      '</div>' +
      (state.creating ? newFormHtml() : '') +
      advancedHtml(d);
  }

  async function render(modelId, app) {
    var host = box();
    if (!host) return;
    state.dirty = false;
    state.creating = false;
    if (!modelId) { host.innerHTML = ''; state.data = null; return; }
    state.modelId = modelId;
    host.innerHTML = '<div class="ap-detail-sec-head"><b>执行渠道</b>' +
      '<span>读取中…</span></div>';
    try {
      var d = await api('/api/app-exec?model_id=' + encodeURIComponent(modelId));
      if (state.modelId !== modelId || !box()) return;   // 期间切换了应用
      state.data = d;
      host.innerHTML = html(d);
      paintChanState();
      /* 浏览器渠道没有机器可探：直接读账号状态，省一次白跑的请求 */
      if (d.kind === 'browser') paintBrowser(d);
      /* 状态要逐台打执行端（网络超时兜底），别挡「先看到选项」：
         探回来再补一次，只补状态，不覆盖用户在这一秒里已经改的选择 */
      else probe(modelId);
    } catch (e) {
      host.innerHTML = '<div class="ap-detail-sec-head"><b>执行渠道</b>' +
        '<span>读取失败</span></div><p class="ap-exec-hint">' + esc(e.message) + '</p>';
    }
  }

  async function probe(modelId) {
    if (state.data && state.data.kind === 'browser') return;
    try {
      var d = await api('/api/app-exec?model_id=' + encodeURIComponent(modelId) + '&probe=1');
      if (state.modelId !== modelId || !box() || state.dirty || state.creating) return;
      var sel = document.getElementById('apExecChannel');
      var keep = sel ? sel.value : '';
      state.data = d;
      box().innerHTML = html(d);
      var next = document.getElementById('apExecChannel');
      if (next) next.value = keep;
      paintChanState();
    } catch (e) { /* 探不到状态就不显示状态，选择与保存都不受影响 */ }
  }

  async function reload() {
    state.data = await api('/api/app-exec?model_id=' + encodeURIComponent(state.modelId));
    var host = box();
    if (host) host.innerHTML = html(state.data);
    paintChanState();
    state.dirty = false;
    if (state.data.kind === 'browser') paintBrowser(state.data);
    else probe(state.modelId);
  }

  function markDirty() {
    state.dirty = true;
    var el = document.getElementById('apExecState');
    if (el) el.textContent = '有未保存的修改';
  }

  async function saveChannel(reset) {
    if (!state.modelId) return;
    var sel = document.getElementById('apExecChannel');
    var cid = reset ? '' : (sel ? sel.value : '');
    try {
      await api(reset ? '/api/app-exec/reset' : '/api/app-exec/channel',
        reset ? 'POST' : 'PUT', { model_id: state.modelId, channel_id: cid });
      toast(reset ? '已恢复跟随全局默认渠道' : '执行渠道已保存');
      await reload();
    } catch (e) { toast('保存失败：' + e.message, true); }
  }

  async function saveAdvanced() {
    var keys = Array.prototype.slice.call(
      document.querySelectorAll('#appExecBox .ap-exec-check:checked')
    ).map(function (el) { return el.value; });
    try {
      await api('/api/app-exec', 'PUT', { model_id: state.modelId, targets: keys });
      toast('逐台选择已保存');
      await reload();
    } catch (e) { toast('保存失败：' + e.message, true); }
  }

  async function createChannel() {
    var name = (document.getElementById('apExecNewName') || {}).value || '';
    var url = (document.getElementById('apExecNewUrl') || {}).value || '';
    var token = (document.getElementById('apExecNewToken') || {}).value || '';
    if (!url.trim()) { toast('填一个 ComfyUI 地址', true); return; }
    var node = { url: url.trim() };
    if (name.trim()) node.label = name.trim();
    if (token.trim()) node.token = token.trim();
    try {
      var out = await api('/api/exec-channels', 'POST', {
        name: name.trim(), new_nodes: [node]
      });
      await api('/api/app-exec/channel', 'PUT',
        { model_id: state.modelId, channel_id: out.channel });
      state.creating = false;
      toast('渠道已创建并选用');
      await reload();
    } catch (e) { toast('创建失败：' + e.message, true); }
  }

  async function testNew() {
    var url = (document.getElementById('apExecNewUrl') || {}).value || '';
    var token = (document.getElementById('apExecNewToken') || {}).value || '';
    var out = document.getElementById('apExecTestState');
    if (!url.trim()) { toast('先填地址再测试', true); return; }
    try {
      if (out) out.textContent = '测试中…';
      var r = await api('/api/exec-channels/test', 'POST',
        { url: url.trim(), token: token.trim() });
      if (out) out.textContent = r.ok ? '连接成功' : '连不上：' + r.detail;
      toast(r.url + ' · ' + r.detail, !r.ok);
    } catch (e) { toast('测试失败：' + e.message, true); }
  }

  document.addEventListener('change', function (ev) {
    if (!ev.target || !ev.target.classList) return;
    if (ev.target.id === 'apExecChannel' ||
        ev.target.classList.contains('ap-exec-check')) {
      var row = ev.target.closest('.ap-exec-row');
      if (row) row.classList.toggle('on', ev.target.checked);
      if (ev.target.id === 'apExecChannel') paintChanState();
      markDirty();
    }
  });

  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest && ev.target.closest('[data-exec]');
    if (!btn) return;
    var act = btn.getAttribute('data-exec');
    if (act === 'save') saveChannel(false);
    else if (act === 'reset') saveChannel(true);
    else if (act === 'save-advanced') saveAdvanced();
    else if (act === 'new') { state.creating = true; if (box()) box().innerHTML = html(state.data); }
    else if (act === 'cancel-new') { state.creating = false; if (box()) box().innerHTML = html(state.data); }
    else if (act === 'create') createChannel();
    else if (act === 'test-new') testNew();
    else if (act === 'browser-refresh') paintBrowser(state.data || {});
  });

  window.AppExec = { render: render };
})();
