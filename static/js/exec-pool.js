/* 执行端池组件：一份实现，两处挂载（AGENTS 9.5）
 *
 *   · /comfy-simple 的「执行端」段 —— 设置弹窗 ComfyUI 那一栏就是它（紧凑模式）
 *   · /channels 独立视图 —— 任务记录 / AI 应用 / 插件管理的深链还指到这里
 *
 * 为什么要抽出来：4.25 那版 ComfyUI 页只有一行「默认执行端 + 地址」，增删改还得跳
 * 另一页；用户口径「执行端全部放到 comfyui 设置里面」。搬整页进 iframe 会在设置
 * 弹窗里再套一层滚动（弹窗本身已经 iframe 了），复制一份表单又变成两处各长一半。
 * 所以把 ch-* 那套列表 / 表单 / 测试 / 显存收成可挂载组件，页面只决定挂在哪。
 *
 * 数据边界不变：真源仍是 `data/channels.json`，全部走 /api/exec-channels；
 * 组件自己不落盘任何东西，也不认环境变量。
 *
 * 一栏一事（2026-12-09 用户口径「不要台混用」）：这份清单的后端投影还含
 * external / browser 行（画布执行源与应用层要用三档），但组件只渲染
 * protocol === 'comfyui' 的行——外部 API 归「外部 API」栏，豆包归「本机浏览器」栏，
 * 各栏只放自己的东西。
 *
 * 用法：
 *   window.__execPool.mount(hostEl, { intro, foot, toast, onData, title, countUnit })
 *     intro   —— 画顶部说明 + 三段计数（独立页用）
 *     foot    —— 画底部口径说明（独立页用）
 *     toast   —— (msg, bad) 提示；不传就用自带的浮层
 *     onData  —— (data) 每次刷新后回调，页面拿同一份数据更新自己的顶栏 / 摘要
 *     title   —— 列表头那行字（默认「ComfyUI 执行端」；/comfy-simple 嵌在「执行端」
 *                页签里，同名三层没意义，传「机器」）
 *     countUnit —— 计数单位（默认「个」；传「台」）
 *     compactNodes —— 节点行只写一遍完整地址（默认 false：主机名一行 + 完整 URL 一行）。
 *                /comfy-simple 把卡片压成行，两行地址在那里是重复的。
 *   返回 { refresh() }
 */
(function () {
  'use strict';

  if (window.__execPool) return;

  var PH_URL = 'http://主机:8188 或云端镜像地址';

  function esc(v) { return window.TingyinDOM.esc(v); }

  async function api(path, method, body) { return window.TingyinAPI.json(path, method, body); }

  /* ------------------------------- 地址工具 ------------------------------- */

  /* 与后端 plugin_spec.normalize_base 同口径：补协议、去尾斜杠，让用户看到最终地址 */
  /* 本地 ComfyUI 默认地址：服务端 config.COMFY_URL 经 /api/exec-channels 下发（.env 可改），前端不写死 */
  var LOCAL_DEFAULT = '';
  function normalizeUrl(value) {
    var s = String(value || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    return s.replace(/\/+$/, '');
  }

  function hostOf(url) {
    try { return new URL(url).host || url; } catch (e) { return url; }
  }

  function tokenTag(has) {
    return has ? '<span class="ch-tag ok">已配 Token</span>' : '';
  }

  function gb(mb) { return (Number(mb || 0) / 1024).toFixed(1) + ' GB'; }

  /* ------------------------------- 表单 ------------------------------- */

  function newRowHtml(r, preset) {
    var showAuth = !!(r.show_auth || r.auth_user || r.token || preset === 'cloud');
    var ph = preset === 'local' ? (LOCAL_DEFAULT || PH_URL) : PH_URL;
    return '<div class="ch-node-row" data-row>' +
      '<div class="ch-node-primary">' +
        '<input class="ch-node-url" placeholder="' + esc(ph) + '" value="' + esc(r.url || '') + '">' +
        '<button class="btn ghost ch-test" type="button" data-act="test">测试</button>' +
        '<button class="btn ghost ch-auth-toggle' + (showAuth ? ' on' : '') + '" type="button" data-act="toggle-auth" title="配置 Basic 用户名或 Token 鉴权">鉴权</button>' +
        '<button class="btn ghost" type="button" data-act="del-row">移除</button>' +
      '</div>' +
      '<div class="ch-node-auth"' + (showAuth ? '' : ' hidden') + '>' +
        '<input class="ch-node-user" placeholder="用户名（Basic 鉴权，可选）" value="' + esc(r.auth_user || '') + '">' +
        '<input class="ch-node-token" type="password" autocomplete="new-password"' +
          ' placeholder="Token / Basic 密码（可选）" value="' + esc(r.token || '') + '">' +
      '</div>' +
      '</div>';
  }

  function pinnedRowHtml(r) {
    var showAuth = !!(r.show_auth || r.auth_user || r.token);
    return '<div class="ch-node-row is-pinned" data-row data-key="' + esc(r.key) +
        '" data-url="' + esc(r.url) + '">' +
      '<div class="ch-node-primary">' +
        '<div class="ch-node-main"><b>' + esc(hostOf(r.url)) + '</b>' +
          '<small>' + esc(r.url) + '</small></div>' +
        '<button class="btn ghost ch-test" type="button" data-act="test">测试</button>' +
        '<button class="btn ghost ch-auth-toggle' + (showAuth ? ' on' : '') + '" type="button" data-act="toggle-auth" title="修改 Basic 用户名或 Token 鉴权">鉴权</button>' +
        '<button class="btn ghost" type="button" data-act="del-row">移除</button>' +
      '</div>' +
      '<div class="ch-node-auth"' + (showAuth ? '' : ' hidden') + '>' +
        '<input class="ch-node-user" placeholder="用户名（Basic 鉴权，可选）" value="' + esc(r.auth_user || '') + '">' +
        '<input class="ch-node-token" type="password" autocomplete="new-password"' +
          ' placeholder="Token / Basic 密码（留空＝不改）" value="">' +
      '</div>' +
      '</div>';
  }

  function comfyFields(d, f) {
    var pinned = f.rows.filter(function (r) { return r.key; });
    var added = f.rows.filter(function (r) { return !r.key; });
    if (!added.length) added = [{ url: f.preset === 'local' ? LOCAL_DEFAULT : '', token: '' }];
    var local = (d.nodes || [])[0];
    var isCloud = f.preset !== 'local';
    return (pinned.length
        ? '<div class="ch-field"><label>这个渠道已挂的节点（移除只解绑，不会删掉机器）</label>' +
          '<div class="ch-pinned">' + pinned.map(pinnedRowHtml).join('') + '</div></div>'
        : '') +
      '<div class="ch-field"><label>' + (pinned.length ? '再加一台 ComfyUI' : (isCloud ? '云端 / 远端 ComfyUI 地址' : '本机 ComfyUI 地址')) + '</label>' +
        '<div class="ch-rows">' + added.map(function (r) { return newRowHtml(r, f.preset); }).join('') + '</div>' +
        '<div class="ch-add-row-wrap">' +
          '<button class="btn ghost" type="button" data-act="add-row">＋ 再加一台（并发分流）</button>' +
          (isCloud ? '<a class="btn ghost" href="/settings?tab=xiangongyun" target="_top" data-act="open-xgy">没有云端机器？去仙宫云抢卡 →</a>' : '') +
        '</div></div>' +
      '<details class="ch-advanced"><summary>高级设置（并发数 / 调度策略 / 超时）</summary>' +
        '<div class="ch-advanced-grid">' +
          '<div class="ch-field"><label>总并发</label><input id="chConcurrency" type="number" min="1" max="32" value="' +
            esc(f.advanced.concurrency || 2) + '"></div>' +
          '<div class="ch-field"><label>负载策略</label><select id="chPolicy">' +
            '<option value="least_queue">最闲优先（推荐）</option>' +
            '<option value="round_robin">轮转</option>' +
            '<option value="weighted">加权轮转</option>' +
            '<option value="first_available">最少在运行</option></select></div>' +
          '<div class="ch-field"><label>请求超时（秒）</label><input id="chReq" type="number" min="5" max="600" value="' +
            esc((f.advanced.timeouts && f.advanced.timeouts.request) || 30) + '"></div>' +
        '</div></details>' +
      '<p class="ch-hint">' + (isCloud
        ? '粘贴云端镜像或局域网 ComfyUI 的完整地址（如 <code>https://xxx.example.com</code> 或 <code>http://IP:8188</code>）；需要登录时展开「鉴权」填用户名或 Token。'
        : '本机地址默认 ' + (local ? '<code>' + esc(local.url) + '</code>' : (LOCAL_DEFAULT ? '<code>' + esc(LOCAL_DEFAULT) + '</code>' : '本机 ComfyUI 地址')) + '；若本机起了多个端口，点「再加一台」可自动并发分流。') + '</p>';
  }

  function formHtml(state) {
    var f = state.form;
    var isEdit = f.mode === 'edit';
    var isLocal = f.preset === 'local';
    return '<div class="ch-form"><div class="ch-form-head"><h3>' + (isEdit ? '编辑执行端' : '新建 ComfyUI 执行端') + '</h3>' +
      (!isEdit ? '<div class="ch-preset-tabs" role="tablist" aria-label="连接类型">' +
        '<button type="button" class="ch-preset-btn' + (isLocal ? ' on' : '') + '" data-act="preset" data-preset="local">本地 ComfyUI</button>' +
        '<button type="button" class="ch-preset-btn' + (!isLocal ? ' on' : '') + '" data-act="preset" data-preset="cloud">云端 · 远端 ComfyUI</button>' +
      '</div>' : '') + '</div>' +
      '<div class="ch-field"><label>渠道名称' +
        (!isEdit ? '（可留空）' : '') + '</label>' +
        '<input id="chName" maxlength="40" placeholder="' + (isLocal ? '例如：本机 8189 副卡（留空自动命名）' : '例如：云端 4090 / 工作室算力机（留空用地址命名）') +
        '" value="' + esc(f.name) + '"></div>' +
      comfyFields(state.data, f) +
      (!isEdit ? '<label class="ch-check"><input id="chDefault" type="checkbox"' +
        (f.set_default ? ' checked' : '') + '> 同时设为全局默认渠道</label>' : '') +
      '<div class="ch-form-acts">' +
        '<button class="btn primary" type="button" data-act="save">' +
          (state.retry ? '仍然保存' : '保存渠道') + '</button>' +
        '<button class="btn ghost" type="button" data-act="cancel">取消</button>' +
        (state.retry ? '<small class="ch-warn">地址刚才没测通，确认没问题就再点一次保存。</small>' : '') +
      '</div></div>';
  }

  /* --------------------------------- 卡片 --------------------------------- */

  /* 每个节点两件事：停用/启用（改了立刻参与或退出派单与上传）、释放显存。
     停用的机器留在池子里但那三处过滤（渠道展开 / 应用勾选 / 上传目标）都不再含它，
     所以必须还能看见、还能启用回来 —— 这里按钮文案跟着 enabled 走。 */
  function nodeActs(n) {
    var on = n.enabled !== false;
    return '<div class="ch-node-acts">' +
      '<button class="btn ghost ch-toggle" type="button" data-act="node-toggle" data-node="' +
        esc(n.key) + '" data-next="' + (on ? '0' : '1') + '">' +
        (on ? '停用' : '启用') + '</button>' +
      (on ? '<button class="btn ghost ch-vram-btn" type="button" data-act="vram" data-node="' +
        esc(n.key) + '">释放显存</button>' +
        '<span class="ch-vram" data-vram="' + esc(n.key) + '"></span>' : '') +
      /* 删除 = 地址与 Token 一并清掉、释放名额；停用只是不派单。
         以前没有删除入口，旧云实例累计配满后新地址加不进来且无解。 */
      '<button class="btn ghost ch-node-del" type="button" data-act="node-del" data-node="' +
        esc(n.key) + '" data-url="' + esc(n.url || '') + '">删除</button>' +
      '</div>';
  }

  function cardHtml(c, opts) {
    var nodes = c.live_nodes || [];
    var off = c.off_nodes || [];
    var compact = !!(opts && opts.compactNodes);
    return '<article class="ch-card' + (c.is_default ? ' is-default' : '') + '">' +
      '<div class="ch-card-top"><b>' + esc(c.name) + '</b>' +
        '<span class="ch-tag">ComfyUI</span>' +
        '<span class="ch-tag">' + esc(c.node_count) + ' 个节点</span>' +
        (c.is_default ? '<span class="ch-tag default">全局默认</span>' : '') +
        (c.builtin ? '<span class="ch-tag">内置</span>' : '') +
        (c.stale ? '<span class="ch-tag warn">有节点已停用</span>' : '') +
        '<div class="ch-card-acts">' +
          (c.is_default
            ? '<button class="btn ghost" type="button" data-act="default-reset" data-cid="' +
              esc(c.id) + '" title="不再钉这一条：回到按执行端配置自动调度">改回自动调度</button>'
            : '<button class="btn ghost" type="button" data-act="default" data-cid="' +
              esc(c.id) + '">设为全局默认</button>') +
          '<button class="btn ghost" type="button" data-act="edit" data-cid="' + esc(c.id) + '">编辑</button>' +
          (!c.builtin ? '<button class="btn ghost" type="button" data-act="del" data-cid="' +
            esc(c.id) + '">删除</button>' : '') +
        '</div></div>' +
      (nodes.length ? '<div class="ch-nodes">' + nodes.map(function (n) {
            /* 紧凑档：单行横向排布，地址与操作按钮分列左右，不再换行空出半边。 */
            var head = compact
              ? '<div class="ch-node-info"><b title="' + esc(n.url) + '">' + esc(n.url) + tokenTag(n.has_token) + '</b></div>'
              : '<div class="ch-node-info"><b>' + esc(hostOf(n.url)) + tokenTag(n.has_token) + '</b><small>' + esc(n.url) + '</small></div>';
            return '<div class="ch-node">' + head + nodeActs(n) + '</div>';
          }).join('') + '</div>' : '') +
      (off.length ? '<div class="ch-nodes is-off">' + off.map(function (n) {
            return '<div class="ch-node is-off"><div class="ch-node-info">' +
              '<b>' + esc(hostOf(n.url)) + '</b>' +
              '<small>已停用 · 不派单、不传素材</small></div>' + nodeActs(n) + '</div>';
          }).join('') + '</div>' : '') +
      (!nodes.length && !off.length ? '<p class="ch-hint">这个渠道还没有可用节点。</p>' : '') +
      '</article>';
  }

  /* 没挂到任何渠道的节点：计数里有、卡片里没有——过期云端实例就藏在这个缝里。
     它们仍可能被「不限端点」的调度用到（画布的随机可用走全池），所以要能停。 */
  function unassignedHtml(rows, opts) {
    if (!rows || !rows.length) return '';
    var compact = !!(opts && opts.compactNodes);
    return '<section class="ch-unassigned">' +
      '<div class="ch-list-head"><div class="ch-head-main"><b>没挂到渠道的节点</b>' +
        '  <span class="ch-count">' + rows.length + ' 台</span></div></div>' +
      '<p class="ch-hint">这些机器在执行池里，但没有任何渠道引用它们。启用中的仍会被' +
        '「随机可用」的调度用到；用完的云实例先停用，别再让它吃上传带宽。</p>' +
      '<div class="ch-nodes">' + rows.map(function (n) {
        var head = compact
          ? '<div class="ch-node-info"><b title="' + esc(n.url) + '">' + esc(n.url) + tokenTag(n.has_token) + '</b>'
          : '<div class="ch-node-info"><b>' + esc(hostOf(n.url)) + tokenTag(n.has_token) + '</b><small>' + esc(n.url) + '</small>';
        return '<div class="ch-node' + (n.enabled === false ? ' is-off' : '') + '">' +
          head + (n.enabled === false ? '<small>已停用 · 不派单、不传素材</small>' : '') + '</div>' +
          nodeActs(n) + '</div>';
      }).join('') + '</div></section>';
  }

  /* --------------------------------- 说明块 --------------------------------- */

  function introHtml() {
    return '<div class="ch-intro"><div>' +
      '<h2>粘一个地址就能用：本机 ComfyUI 已经是默认执行端。</h2>' +
      '<p>执行端只回答一件事：<b>画图出片的任务往哪台 ComfyUI 机器发</b>。一组节点可以填多个地址，' +
      '自动分发到最闲的一台。这一栏只管 ComfyUI：外部 API 模型去' +
      '<a href="/model-providers">「外部 API」</a>登记，豆包这类网页出片去「本机浏览器」管理——' +
      '各栏只放各栏的东西。应用默认跟随全局执行端；只有想让某个应用单独跑在指定机器上时，' +
      '才去「AI 应用」页给它选。</p>' +
      '</div><div class="ch-stat">' +
      '<div><b data-stat="channels">0</b><span>执行端</span></div>' +
      '<div><b data-stat="nodes">0</b><span>ComfyUI 节点</span></div>' +
      '<div><b data-stat="default">—</b><span>全局默认</span></div>' +
      '</div></div>';
  }

  function footHtml() {
    return '<p class="ch-foot">ComfyUI 执行端的节点地址保存在内置 ComfyUI 插件的执行池里；' +
      '节点 Token 需要口令时才填，明文只写在本机运行数据目录（0600），配置里只留文件名引用。' +
      '需要改并发、调度策略、四档超时，去「高级调参」。</p>';
  }

  /* -------------------------------- 自带提示 -------------------------------- */

  function floatToast(msg, bad) {
    var el = document.getElementById('chToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'chToast';
      el.className = 'ch-toast';
      el.hidden = true;
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'ch-toast' + (bad ? ' bad' : '');
    el.hidden = false;
    clearTimeout(floatToast._t);
    floatToast._t = setTimeout(function () { el.hidden = true; }, 4200);
  }

  /* -------------------------------- 一个实例 -------------------------------- */

  function create(host, opts) {
    opts = opts || {};
    var state = { data: null, form: null, retry: false };
    var toast = typeof opts.toast === 'function' ? opts.toast : floatToast;

    function q(sel) { return host.querySelector(sel); }
    function qa(sel) { return Array.prototype.slice.call(host.querySelectorAll(sel)); }
    function stat(name, v) {
      var el = q('[data-stat="' + name + '"]');
      if (el) el.textContent = v;
    }

    host.classList.add('ch-pool');
    host.innerHTML = ''
      + (opts.intro ? introHtml() : '')
      + '<div class="ch-list-head"><div class="ch-head-main"><b>'
      + esc(opts.title || 'ComfyUI 执行端') + '</b>'
      + '  <span class="ch-count"></span></div>'
      + '  <button class="btn primary" type="button" data-act="new">＋ 新建执行端</button></div>'
      + '<div class="ch-form-host"></div>'
      + '<div class="ch-list"><div class="ch-empty">读取中…</div></div>'
      + (opts.foot ? footHtml() : '');

    function render() {
      var d = state.data;
      if (!d) return;
      /* 一栏一事：清单里的 external / browser 行是给画布执行源、应用层用的投影，
         这份管理界面只管 ComfyUI 执行端，其余协议在此不渲染。 */
      var rows = (d.channels || []).filter(function (c) {
        return c.protocol === 'comfyui' || !c.protocol;
      });
      stat('channels', rows.length);
      stat('nodes', (d.nodes || []).length);
      stat('default', d.default_name || '—');
      var cnt = q('.ch-count');
      var usage = d.endpoint_usage || {};
      if (cnt) {
        cnt.textContent = rows.length + ' ' + (opts.countUnit || '个') +
          (usage.max ? ' · 执行端名额 ' + (usage.enabled || 0) + '/' + usage.max +
            (usage.enabled >= usage.max ? '（已满：停用或删除一台再加）' : '') : '');
      }
      var list = q('.ch-list');
      if (list) {
        list.innerHTML = (rows.length
          ? rows.map(function (c) { return cardHtml(c, opts); }).join('')
          : '<div class="ch-empty">还没有执行端，点「＋ 新建执行端」粘一个地址。</div>') +
          unassignedHtml(d.unassigned || [], opts);
      }
      var fh = q('.ch-form-host');
      if (fh) fh.innerHTML = state.form ? formHtml(state) : '';
      if (state.form) {
        var policy = q('#chPolicy');
        if (policy) policy.value = state.form.advanced.load_policy || 'least_queue';
      }
    }

    function notifyChanged() {
      try { window.dispatchEvent(new CustomEvent('tingyin:comfy-changed', { detail: { source: 'exec-pool' } })); } catch (e) {}
    }

    async function refresh() {
      state.data = await api('/api/exec-channels');
        LOCAL_DEFAULT = normalizeUrl((state.data && state.data.local_default) || '');
      render();
      if (typeof opts.onData === 'function') opts.onData(state.data);
      return state.data;
    }

    /* ----------------------------- 表单取值/提交 ----------------------------- */

    function rowValue(row, sel) {
      var el = row.querySelector(sel);
      return el ? String(el.value || '') : '';
    }

    function collectForm() {
      var f = state.form;
      f.name = (q('#chName') || {}).value || '';
      f.rows = qa('[data-row]').map(function (row) {
        var input = row.querySelector('.ch-node-url');
        var auth = row.querySelector('.ch-node-auth');
        return {
          key: row.getAttribute('data-key') || '',
          url: input ? normalizeUrl(input.value) : (row.getAttribute('data-url') || ''),
          token: rowValue(row, '.ch-node-token').trim(),
          auth_user: rowValue(row, '.ch-node-user').trim(),
          show_auth: !!(auth && !auth.hidden)
        };
      });
      f.advanced = {
        load_policy: (q('#chPolicy') || {}).value || 'least_queue',
        concurrency: Number((q('#chConcurrency') || {}).value || 2),
        timeouts: { request: Number((q('#chReq') || {}).value || 30) }
      };
      var def = q('#chDefault');
      f.set_default = !!(def && def.checked);
      return f;
    }

    function payload(f) {
      var body = {
        protocol: 'comfyui', name: f.name.trim(),
        nodes: f.rows.filter(function (r) { return r.key; }).map(function (r) { return r.key; }),
        new_nodes: f.rows.filter(function (r) { return !r.key && r.url; })
          .map(function (r) { return { url: r.url, token: r.token, auth_type: r.auth_user ? 'basic' : 'bearer', auth_user: r.auth_user || '' }; }),
        advanced: { load_policy: f.advanced.load_policy,
                    concurrency: f.advanced.concurrency,
                    timeouts: { request: f.advanced.timeouts.request } }
      };
      var tokens = f.rows.filter(function (r) { return r.key && (r.token || r.auth_user); })
        .map(function (r) { return { key: r.key, token: r.token, auth_type: r.auth_user ? 'basic' : 'bearer', auth_user: r.auth_user || '' }; });
      if (tokens.length) body.node_tokens = tokens;
      if (f.mode === 'create') body.set_default = f.set_default;
      return body;
    }

    /* 保存前先测一遍新地址：连不上就只提示，用户再点一次才真存 */
    async function preflight(rows) {
      var bad = [];
      for (var i = 0; i < rows.length; i++) {
        try {
          var out = await api('/api/exec-channels/test', 'POST',
            { url: rows[i].url, protocol: 'comfyui', token: rows[i].token || '', auth_type: rows[i].auth_user ? 'basic' : 'bearer', auth_user: rows[i].auth_user || '' });
          if (!out.ok) bad.push(rows[i].url + ' · ' + out.detail);
        } catch (e) { bad.push(rows[i].url + ' · ' + e.message); }
      }
      return bad;
    }

    async function save() {
      var f = collectForm();
      var news = f.rows.filter(function (r) { return !r.key && r.url; });
      var pinned = f.rows.filter(function (r) { return r.key; });
      if (!news.length && !pinned.length) { toast('填一个 ComfyUI 地址', true); return; }
      if (news.length && !state.retry) {
        toast('正在测试地址…');
        var bad = await preflight(news);
        if (bad.length) {
          state.retry = true;
          render();
          toast('连不上：' + bad[0] + '（确认要存就再点一次「仍然保存」）', true);
          return;
        }
        toast('地址通，正在保存…');
      }
      try {
        var res = f.mode === 'create'
          ? await api('/api/exec-channels', 'POST', payload(f))
          : await api('/api/exec-channels/' + encodeURIComponent(f.cid), 'PUT', payload(f));
        state.form = null;
        state.retry = false;
        await refresh();
        notifyChanged();
        var made = (res && res.channel) || '';
        var hit = (state.data.channels || []).filter(function (c) { return c.id === made; })[0];
        toast(hit ? '执行端「' + hit.name + '」已保存' : '执行端已保存');
      } catch (e) { toast('保存失败：' + e.message, true); }
    }

    function blankForm(protocol, preset) {
      var p = preset === 'local' ? 'local' : 'cloud';
      return { mode: 'create', protocol: protocol || 'comfyui', preset: p, name: '',
               rows: p === 'local' ? [{ key: '', url: LOCAL_DEFAULT, token: '', auth_user: '', show_auth: false }] : [],
               advanced: { load_policy: 'least_queue', concurrency: 2,
                           timeouts: { request: 30 } }, set_default: false };
    }

    function editForm(c) {
      var g = blankForm('comfyui');
      g.mode = 'edit'; g.cid = c.id; g.name = c.name;
      g.rows = (c.live_nodes || []).map(function (n) {
        return { key: n.key, url: n.url, token: '', auth_user: n.auth_user || '' };
      });
      return g;
    }

    /* ------------------------------ 显存（按节点） ------------------------------ */

    /* 释放是异步生效的（ComfyUI 要等这一轮 idle），立刻读往往还是旧值。
     * 所以读几次：每次把实时读数写上去，空出大半就停，最多等 9 秒。 */
    async function vramWatch(key, el, tries) {
      if (!el) return;
      for (var i = 0; i < (tries || 6); i++) {
        try {
          var m = await api('/api/comfy/memory?node=' + encodeURIComponent(key));
          if (m && m.ok) {
            el.textContent = '空闲 ' + gb(m.free_mb) + ' / ' + gb(m.total_mb);
            el.title = '显存实时读数' + (m.device ? '（' + m.device + '）' : '') +
              (m.used_mb ? '，已占用 ' + gb(m.used_mb) : '');
            el.className = 'ch-vram ok';
            if (m.total_mb && m.free_mb / m.total_mb > 0.6) return;
          } else if (i === 0) {
            el.textContent = '';
            return;
          }
        } catch (e) { /* 读不到就少显示一块，不影响已完成的释放 */ }
        await new Promise(function (r) { setTimeout(r, 1500); });
      }
    }

    async function freeVram(btn, key) {
      var box = btn.closest('.ch-node');
      var nameEl = box ? box.querySelector('b') : null;
      var name = nameEl ? String(nameEl.textContent || '').trim() : key;
      var msg = '释放「' + name + '」的显存？\n\n' +
        '· 只卸载模型权重，执行缓存保留\n' +
        '· 下次生成要重新加载模型，会慢一些\n' +
        '· 队列里还有任务时会自动跳过，不会打断它\n\n' +
        '这是整台机器级别的操作：如果还有别人在用这台 ComfyUI，会影响他们。';
      /* 站内深色确认框（canvas-dialog.js 的 siteConfirm）；没加载时回退原生 confirm */
      var yes = window.siteConfirm
        ? await window.siteConfirm({ title: '释放显存', message: msg, okText: '释放' })
        : window.confirm(msg);
      if (!yes) return;
      var prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '释放中…';
      try {
        var out = await api('/api/comfy/free', 'POST', { node: key, mode: 'unload' });
        var el = q('[data-vram="' + key + '"]');
        if (out.skipped) {
          toast(out.reason || '队列里有任务，已跳过', true);
          if (el) { el.textContent = '队列忙，已跳过'; el.className = 'ch-vram'; }
        } else if (!out.ok) {
          toast('释放失败：' + (out.reason || '未知原因'), true);
        } else {
          var after = out.after || {};
          var before = out.before || {};
          if (el && after.ok) {
            el.textContent = '空闲 ' + gb(after.free_mb) + ' / ' + gb(after.total_mb);
            el.className = 'ch-vram ok';
          }
          toast(after.ok && before.ok
            ? '已释放 · 空闲 ' + gb(before.free_mb) + ' → ' + gb(after.free_mb)
            : '已提交释放请求');
          vramWatch(key, el);
        }
      } catch (e) {
        toast('释放失败：' + e.message, true);
      }
      btn.disabled = false;
      btn.textContent = prev;
    }

    /* --------------------------------- 交互 --------------------------------- */

    function resetRetry() {
      if (!state.retry) return;
      state.retry = false;
      var btn = q('[data-act="save"]');
      if (btn) btn.textContent = '保存渠道';
      var tip = q('.ch-form-acts .ch-warn');
      if (tip) tip.remove();
    }

    host.addEventListener('click', async function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      var cid = btn.getAttribute('data-cid') || '';
      try {
        if (act === 'new') {
          state.form = blankForm('comfyui', btn.getAttribute('data-preset') || 'cloud');
          state.retry = false;
          render();
          var first = q('.ch-node-url') || q('#chName');
          if (first) first.focus();
        } else if (act === 'preset') {
          if (!state.form) return;
          collectForm();
          var nextPreset = btn.getAttribute('data-preset') === 'local' ? 'local' : 'cloud';
          state.form.preset = nextPreset;
          if (nextPreset === 'local') {
            var onlyEmpty = state.form.rows.length <= 1 && (!state.form.rows[0] || !state.form.rows[0].url);
            if (onlyEmpty) state.form.rows = [{ key: '', url: LOCAL_DEFAULT, token: '', auth_user: '', show_auth: false }];
          } else if (state.form.rows.length === 1 && LOCAL_DEFAULT && state.form.rows[0].url === LOCAL_DEFAULT) {
            state.form.rows = [{ key: '', url: '', token: '', auth_user: '', show_auth: true }];
          }
          render();
        } else if (act === 'toggle-auth') {
          var rowEl = btn.closest('[data-row]');
          var authBox = rowEl && rowEl.querySelector('.ch-node-auth');
          if (authBox) {
            authBox.hidden = !authBox.hidden;
            btn.classList.toggle('on', !authBox.hidden);
          }
        } else if (act === 'open-xgy') {
          if (window.parent && window.parent !== window && window.parent.__settingsModal && window.parent.__settingsModal.open) {
            ev.preventDefault();
            window.parent.__settingsModal.open('xiangongyun');
          }
        } else if (act === 'cancel') {
          state.form = null; state.retry = false; render();
        } else if (act === 'add-row') {
          collectForm();
          var blank = { key: '', url: '', token: '', auth_user: '', show_auth: state.form.preset === 'cloud' };
          var at = state.form.rows.map(function (r) { return !!r.key; }).lastIndexOf(true);
          state.form.rows.splice(at + 1, 0, blank);
          render();
        } else if (act === 'del-row') {
          collectForm();
          var row = btn.closest('[data-row]');
          var index = qa('[data-row]').indexOf(row);
          if (index >= 0) state.form.rows.splice(index, 1);
          render();
        } else if (act === 'test') {
          var line = btn.closest('[data-row]');
          var addr = line.getAttribute('data-url') || normalizeUrl(rowValue(line, '.ch-node-url'));
          if (!addr) { toast('先填地址再测试', true); return; }
          var token = rowValue(line, '.ch-node-token').trim();
          var authUser = rowValue(line, '.ch-node-user').trim();
          var prev = btn.textContent;
          btn.textContent = '测试中…';
          var out = await api('/api/exec-channels/test', 'POST',
            { url: addr, protocol: 'comfyui', token: token, auth_type: authUser ? 'basic' : 'bearer', auth_user: authUser });
          btn.textContent = out.ok ? '连接成功' : '连不上';
          btn.className = 'btn ghost ch-test ' + (out.ok ? 'good' : 'bad');
          toast(out.url + ' · ' + out.detail + '（' + out.elapsed_ms + 'ms）', !out.ok);
          setTimeout(function () {
            btn.textContent = prev;
            btn.className = 'btn ghost ch-test';
          }, 2600);
        } else if (act === 'save') {
          await save();
        } else if (act === 'default') {
          await api('/api/exec-channels/' + encodeURIComponent(cid) + '/default', 'POST', {});
          await refresh(); notifyChanged(); toast('已设为全局默认，跟随全局的应用立即生效');
        } else if (act === 'default-reset') {
          /* 反悔：钉住之后只剩这一条能取消钉，界面不能只有「设为默认」没有退路。 */
          await api('/api/exec-channels/default/reset', 'POST', {});
          await refresh(); notifyChanged();
          toast('已改回自动调度：按执行端配置挑在线机器');
        } else if (act === 'vram') {
          await freeVram(btn, btn.getAttribute('data-node') || '');
        } else if (act === 'node-toggle') {
          /* 停用 / 启用：后端改的是 exec_pool 端点的 enabled，三处过滤同时生效
             （渠道展开、应用勾选、上传目标）。停用前不弹确认——它是可逆的，
             而且卡片上有一条「已停用」行可以随时点回来。 */
          var nkey = btn.getAttribute('data-node') || '';
          var next = btn.getAttribute('data-next') === '1';
          btn.disabled = true;
          var rep = await api('/api/exec-channels/nodes/' +
            encodeURIComponent(nkey) + '/enabled', 'POST', { enabled: next });
          await refresh(); notifyChanged();
          toast(rep && rep.enabled === false
            ? '已停用：不再派单、不再传素材'
            : '已启用：回到派单与上传里');
        } else if (act === 'node-del') {
          var dkey = btn.getAttribute('data-node') || '';
          var durl = btn.getAttribute('data-url') || dkey;
          var yes = window.siteConfirm
            ? await window.siteConfirm({ title: '删除执行端', danger: true,
                message: '删除执行端「' + durl + '」？\n\n地址与 Token 会一并清掉，' +
                  '名额随即释放；挂着它的渠道会摘掉这个节点。只是暂时不用就点「停用」。' })
            : window.confirm('删除执行端「' + durl + '」？地址与 Token 会一并清掉。');
          if (!yes) return;
          btn.disabled = true;
          await api('/api/exec-channels/nodes/' + encodeURIComponent(dkey), 'DELETE');
          await refresh(); notifyChanged();
          toast('执行端已删除，名额已释放');
        } else if (act === 'edit') {
          var c = (state.data.channels || []).filter(function (x) { return x.id === cid; })[0];
          if (!c) return;
          state.form = editForm(c);
          state.retry = false;
          render();
        } else if (act === 'del') {
          var delOut = await api('/api/exec-channels/' + encodeURIComponent(cid), 'DELETE');
          await refresh(); notifyChanged();
          var freed = (delOut && delOut.removed_endpoints || []).length;
          toast('渠道已删除' + (freed ? '，其独占的 ' + freed + ' 台执行端一并清掉、名额已释放' : '') +
            '；引用它的应用会回落到全局默认');
        }
      } catch (e) { toast('操作失败：' + e.message, true); }
    });

    /* 地址框失焦就补全协议，让用户看到最终要连的地址 */
    host.addEventListener('blur', function (ev) {
      var el = ev.target;
      if (el && el.classList && el.classList.contains('ch-node-url')) {
        var fixed = normalizeUrl(el.value);
        if (fixed !== el.value) el.value = fixed;
      }
    }, true);

    host.addEventListener('input', function (ev) {
      var el = ev.target;
      if (!el || !el.classList) return;
      if (el.classList.contains('ch-node-url') || el.classList.contains('ch-node-token')) resetRetry();
    });

    (async function boot() {
      try { await refresh(); }
      catch (e) {
        var list = q('.ch-list');
        if (list) {
          list.innerHTML = '<div class="ch-empty">读取失败：' + esc(e.message) +
            '（服务是旧进程时重启一次；接口在 /api/exec-channels）</div>';
        }
      }
    })();

    function openNew(preset) {
      state.form = blankForm('comfyui', preset || 'cloud');
      state.retry = false;
      render();
      var fh = q('.ch-form-host');
      if (fh && fh.scrollIntoView) fh.scrollIntoView({ behavior: 'smooth', block: 'center' });
      var first = q('.ch-node-url') || q('#chName');
      if (first) setTimeout(function () { first.focus(); }, 120);
    }

    window.addEventListener('tingyin:comfy-changed', function (ev) {
      if (ev && ev.detail && ev.detail.source === 'exec-pool') return;
      refresh().catch(function () {});
    });

    return {
      refresh: refresh,
      openNew: openNew,
      data: function () { return state.data; }
    };
  }

  window.__execPool = {
    mount: function (host, opts) {
      if (!host) return null;
      return create(host, opts);
    }
  };
})();
