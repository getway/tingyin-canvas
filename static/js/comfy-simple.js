/* ComfyUI 简洁模式（AGENTS 9.4 / 4.31）。
 *
 * 这一页是三段汇总 + 一处就地管理：
 *   · 执行端       ← `exec-pool.js` 挂在 #csPool 上（列表 / 新建 / 编辑 / 测试 / 显存），
 *                    与 /channels 是同一个组件，设置弹窗的 ComfyUI 一栏就是本页
 *   · 工作流数量   ← GET  /api/gen/workflows/imported
 *   · 显存读数/释放 ← GET  /api/comfy/memory、POST /api/comfy/free（只发 unload）
 * 配置真源仍在 data/channels.json、执行池与 workflows/imported/，这里不落盘任何东西；
 * 本文件自己只发三个接口（test / imported / memory+free），写配置全在组件里。
 *
 * 与设置弹窗的关系：TABS 里 ComfyUI 一类走 iframe ?embed=1 载入整页，
 * 所以这里照常引 app-nav.js（嵌入时它摘掉侧栏）与 settings-modal.js（IN_FRAME 直接返回）。
 */
(function () {
  'use strict';

  var state = { node: '', url: '', name: '', nodes: 0, wf: 0, free: null, busy: false,
                chRows: [] };
  var booted = false;

  /* ---------------------- 新节点默认渠道策略（AGENTS 9.4 唯一落盘例外） ------
     用户 2026-11-28：全局默认策略要能在这里配。这是本页唯一写 localStorage 的项，
     画布补丁层 canvas-node-dock.js 读同一把 key；坏值一律退回随机可用。
     渠道清单复用执行端组件的 onData 回调，不新增接口。 */
  var NCP_KEY = 'libtvs.canvasNewNodeChannel.v1';
  function readNcp() {
    try {
      var raw = window.localStorage && window.localStorage.getItem(NCP_KEY);
      if (!raw) return { mode: 'random', channel: '' };
      var v = JSON.parse(raw);
      return {
        mode: v && v.mode === 'fixed' ? 'fixed' : 'random',
        channel: v && typeof v.channel === 'string' ? v.channel : ''
      };
    } catch (e) {
      return { mode: 'random', channel: '' };
    }
  }
  function writeNcp(mode, channel) {
    var v = { mode: mode === 'fixed' ? 'fixed' : 'random',
              channel: mode === 'fixed' ? String(channel || '') : '' };
    try { if (window.localStorage) window.localStorage.setItem(NCP_KEY, JSON.stringify(v)); }
    catch (e) { toast('浏览器不让存设置，这次改动只对当前页面有效', true); }
    return v;
  }
  function renderNcp(rows) {
    var pol = readNcp();
    var r = $('ncpRandom'), f = $('ncpFixed'), pick = $('ncpPick'), sel = $('ncpChannel');
    if (!r || !f) return;
    function paint() {
      r.checked = pol.mode !== 'fixed';
      f.checked = pol.mode === 'fixed';
      var rl = r.closest('.cs-ncp-opt'), fl = f.closest('.cs-ncp-opt');
      if (rl) rl.classList.toggle('on', r.checked);
      if (fl) fl.classList.toggle('on', f.checked);
      if (pick) pick.hidden = !f.checked;
    }
    paint();
    /* 外部 API 走模型层，钉在节点渠道上没意义，这里只列 ComfyUI。 */
    var list = (rows || []).filter(function (c) {
      return c && c.enabled !== false && c.protocol === 'comfyui';
    });
    if (sel) {
      var html = '';
      list.forEach(function (c) {
        html += '<option value="' + esc(c.id) + '">' + esc(c.name || c.id) + '</option>';
      });
      sel.innerHTML = html;
      var exists = list.some(function (c) { return c.id === pol.channel; });
      if (exists) sel.value = pol.channel;
      else if (pol.mode === 'fixed' && pol.channel) {
        /* 策略指向的渠道已删：退回随机并提示，不静默换成另一台。 */
        writeNcp('random', '');
        pol = readNcp();
        paint();
        toast('原先固定的渠道已不存在，已退回随机可用', true);
      }
    }
    var hint = $('ncpHint');
    if (hint) {
      if (!list.length) hint.textContent = '还没有可用的 ComfyUI 渠道：先在上面新建一个执行端。';
      else if (pol.mode === 'fixed') hint.textContent = '已保存：新节点固定使用「'
        + (sel && sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : pol.channel)
        + '」。';
      else hint.textContent = '已保存：新节点默认随机可用，提交时从在线执行端里挑最闲的一台。';
    }
  }

  function $(id) { return document.getElementById(id); }
  function esc(v) { return window.TingyinDOM.esc(v); }
  function text(id, v) { var el = $(id); if (el) el.textContent = v; }
  function html(id, v) { var el = $(id); if (el) el.innerHTML = v; }
  function gb(mb) { return (Number(mb || 0) / 1024).toFixed(1) + ' GB'; }
  function countOf(v) {
    return Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 0);
  }
  function badge(id, label, kind) {
    var el = $(id);
    if (!el) return;
    el.textContent = label;
    el.className = 'cs-badge' + (kind ? ' ' + kind : '');
  }

  var toastTimer = 0;
  function toast(msg, bad) {
    var el = $('csToast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'cs-toast' + (bad ? ' bad' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 4200);
  }

  async function api(path, method, body) { return window.TingyinAPI.jsonAccept(path, method, body); }

  function stamp() {
    var now = new Date();
    text('csCount', '已更新 · ' + ('0' + now.getHours()).slice(-2) + ':'
      + ('0' + now.getMinutes()).slice(-2));
  }

  /* ---------------------------------------------------------- 执行端摘要 */
  /* 摘要与下面的卡片读同一份数据（组件的 onData 回调），不再各拉一次。 */
  function paintSummary(d) {
    var rows = (d && d.channels) || [];
    state.chRows = rows;
    renderNcp(rows);
    var def = rows.filter(function (c) { return c.is_default; })[0];
    var live = (def && def.live_nodes) || (d && d.nodes) || [];
    var first = live[0] || ((d && d.nodes) || [])[0] || null;
    state.nodes = ((d && d.nodes) || []).length;
    state.node = first ? String(first.key || '') : '';
    state.url = first ? String(first.url || '') : '';
    state.name = String((d && d.default_name) || (def && def.name) || '本机 ComfyUI');

    text('csServerName', state.name);
    text('csServerUrl', state.url || '还没配执行端：在下面「＋ 新建执行端」粘一个地址');
    text('csStatNodes', state.nodes);
    badge('csServerState', '未检测', '');
    syncServerSummary();
    /* 左下角状态灯：执行端读得到就说明服务在线（嵌入设置弹窗时侧栏是隐藏的） */
    var dot = $('engineDot');
    if (dot) dot.classList.add('ok');
    text('engineText', '服务在线');
  }

  function syncServerSummary() {
    var sum = $('csServerSummary');
    var body = $('csServerBody');
    var open = !!(body && !body.hidden);
    if (!sum) return;
    var pol = readNcp();
    var polText = pol.mode === 'fixed' ? '指定渠道' : '随机可用';
    if (open) {
      sum.textContent = '管理多台 ComfyUI 分组、新节点默认派单策略与本地 LoRA 扫描目录。';
    } else {
      sum.textContent = '默认：' + (state.name || '自动调度') + ' · 新节点策略：' + polText + '（打开右侧开关展开配置）';
    }
  }
  function setServerSecOpen(open) {
    var sec = $('csServer'), body = $('csServerBody'), sw = $('csServerToggle');
    if (body) body.hidden = !open;
    if (sec) sec.classList.toggle('is-open', !!open);
    if (sw) sw.checked = !!open;
    syncServerSummary();
  }

  async function testLink(btn) {
    if (!state.url) { toast('还没有可测试的地址：先在下面新建一个执行端', true); return; }
    var prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = '测试中…';
    badge('csServerState', '测试中…', 'warn');
    try {
      var out = await api('/api/exec-channels/test', 'POST',
        { url: state.url, protocol: 'comfyui' });
      badge('csServerState', out.ok ? '连接正常' : '连不上', out.ok ? 'ok' : 'bad');
      toast((out.ok ? '已连通：' : '未连通：') + (out.detail || ''), !out.ok);
    } catch (e) {
      badge('csServerState', '连不上', 'bad');
      toast('测试失败：' + e.message, true);
    }
    btn.disabled = false;
    btn.textContent = prev;
  }

  /* ------------------------------------------------------------ 工作流 */
  async function loadWorkflows() {
    try {
      var d = await api('/api/gen/workflows/imported');
      var rows = d.models || [];
      state.wf = Number(d.total || rows.length || 0);
      text('csStatWf', state.wf);
      if (!rows.length) {
        html('csWfList', '<span class="cs-empty">还没导入工作流。到「工作流互通」贴一份 ComfyUI 导出的 json 即可。</span>');
        return;
      }
      var chips = rows.slice(0, 6).map(function (m) {
        var kind = String(m.kind || m.mode || 'workflow');
        var n = countOf(m.params) + countOf(m.inputs);
        return '<span class="cs-chip"><b>' + esc(m.label || m.id) + '</b>'
          + '<em>' + esc(kind) + '</em>' + (n ? '<em>' + n + ' 项参数</em>' : '') + '</span>';
      }).join('');
      if (rows.length > 6) chips += '<span class="cs-empty">还有 ' + (rows.length - 6) + ' 个…</span>';
      html('csWfList', chips);
    } catch (e) {
      text('csStatWf', '—');
      html('csWfList', '<span class="cs-empty">读取失败：' + esc(e.message) + '</span>');
    }
  }

  /* -------------------------------------------------------------- 显存 */
  function paintMemory(m) {
    if (!m || !m.ok) {
      text('csMemText', '读不到显存（ComfyUI 没起或服务不可达）');
      badge('csMemState', '不可读', 'bad');
      html('csMemBar', '');
      text('csStatVram', '—');
      state.free = null;
      return;
    }
    var total = Number(m.total_mb || 0), free = Number(m.free_mb || 0);
    var used = Number(m.used_mb || (total - free));
    var pct = total ? Math.max(0, Math.min(100, Math.round(used / total * 100))) : 0;
    text('csMemText', '已用 ' + gb(used) + ' / ' + gb(total) + ' · 空闲 ' + gb(free)
      + (m.device ? '（' + m.device + '）' : ''));
    badge('csMemState', pct + '% 占用', pct >= 85 ? 'warn' : 'ok');
    var bar = $('csMemBar');
    if (bar) {
      bar.style.width = pct + '%';
      bar.className = pct >= 85 ? 'warn' : '';
    }
    text('csStatVram', gb(free));
    state.free = free;
  }

  async function loadMemory() {
    try {
      var q = state.node ? '?node=' + encodeURIComponent(state.node) : '';
      paintMemory(await api('/api/comfy/memory' + q));
    } catch (e) {
      paintMemory(null);
      text('csMemText', '读取失败：' + e.message);
    }
  }

  /* 释放是整台服务级操作：默认只卸模型、保留执行缓存，且必须先问一句。
   * 与执行端组件里的口径完全一致（那里按节点逐台释放，这里只读默认执行端）。 */
  async function freeVram(btn) {
    if (state.busy) return;
    var msg = '释放本机 ComfyUI 的显存？\n\n'
      + '· 只卸载模型权重，执行缓存保留\n'
      + '· 下次生成要重新加载模型，会慢一些\n'
      + '· 队列里还有任务时会自动跳过，不会打断它\n\n'
      + '这是整台机器级别的操作：如果还有别人在用这台 ComfyUI，会影响他们。';
    /* 站内深色确认框（canvas-dialog.js 的 siteConfirm）；没加载时回退原生 confirm */
    var yes = window.siteConfirm
      ? await window.siteConfirm({ title: '释放显存', message: msg, okText: '释放' })
      : window.confirm(msg);
    if (!yes) return;
    var prev = btn.textContent;
    state.busy = true;
    btn.disabled = true;
    btn.textContent = '释放中…';
    try {
      var out = await api('/api/comfy/free', 'POST', { node: state.node, mode: 'unload' });
      if (out.skipped) {
        toast(out.reason || '队列里有任务，已跳过', true);
      } else if (!out.ok) {
        toast('释放失败：' + (out.reason || '未知原因'), true);
      } else {
        var after = out.after || {}, before = out.before || {};
        if (after.ok) paintMemory(after);
        toast(after.ok && before.ok
          ? '已释放 · 空闲 ' + gb(before.free_mb) + ' → ' + gb(after.free_mb)
          : '已提交释放请求');
        /* 异步生效：立刻读往往还是旧值，读几次再停 */
        for (var i = 0; i < 3; i++) {
          await new Promise(function (r) { setTimeout(r, 1200); });
          await loadMemory();
          if (state.free == null) break;
        }
      }
    } catch (e) {
      toast('释放失败：' + e.message, true);
    }
    state.busy = false;
    btn.disabled = false;
    btn.textContent = prev;
  }

  /* ------------------------------------------------------------ 执行端组件 */
  /* 组件自己拉 /api/exec-channels，并把数据回调过来——摘要格与显存段跟着同一份数据走。
     增删改 / 设默认之后组件会再回调一次，摘要与显存即时对齐，不用用户手动刷新。 */
  var pool = window.__execPool.mount($('csPool'), {
    intro: false,
    foot: false,
    title: '执行端机器',
    countUnit: '台',
    compactNodes: true,
    toast: toast,
    onData: function (d) {
      paintSummary(d);
      if (booted) { loadMemory(); return; }
      booted = true;
      /* 首次进页：工作流与显存一起读，都回来才盖「已更新」的时间戳——
         先盖戳后读数的话，数字还在路上，用户会以为读不到。 */
      Promise.all([loadWorkflows(), loadMemory()]).then(stamp);
    }
  });

  /* ------------------------------------------------------------ 汇总 */
  async function refresh() {
    text('csCount', '检测中…');
    try { if (pool) await pool.refresh(); } catch (e) { /* 组件自己会把错误画在列表里 */ }
    var jobs = [loadWorkflows(), loadMemory(), loadCloud()];
    if (window.__comfyEndpoints && window.__comfyEndpoints.reload) jobs.push(window.__comfyEndpoints.reload());
    await Promise.all(jobs);
    stamp();
  }

  /* 顶部统一端点探测回来后，把默认执行端在线状态顺手同步到摘要徽标（不再总显示「未检测」） */
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('tingyin:comfy-endpoints-loaded', function (ev) {
      var d = ev && ev.detail;
      var rows = (d && d.endpoints) || [];
      if (!rows.length) return;
      var hit = rows.filter(function (r) { return r.is_default; })[0]
        || rows.filter(function (r) { return r.url === state.url; })[0]
        || rows[0];
      if (!hit || !hit.status) return;
      if (hit.enabled === false) badge('csServerState', '已停用', 'warn');
      else badge('csServerState', hit.status.online ? '连接正常' : '离线', hit.status.online ? 'ok' : 'bad');
    });
  }

  document.addEventListener('click', function (ev) {
    var jump = ev.target && ev.target.closest ? ev.target.closest('.cs-jump a[href="#csServer"]') : null;
    if (jump) { setServerSecOpen(true); return; }
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
    if (!btn) return;
    /* 执行端组件里的 data-act（new / save / test / vram …）由组件自己处理：
       这里不拦，行内「测试」会被本页当成「测试默认执行端」再跑一遍。 */
    if (btn.closest('#csPool')) return;
    var act = btn.getAttribute('data-act');
    if (act === 'refresh') { refresh(); }
    else if (act === 'test') { testLink(btn); }
    else if (act === 'free') { freeVram(btn); }
    else if (act === 'toggle-server-sec') { setServerSecOpen(!!btn.checked); }
  });

  document.addEventListener('change', function (ev) {
    var id = ev.target && ev.target.id;
    if (id === 'ncpRandom' || id === 'ncpFixed') {
      var mode = id === 'ncpFixed' ? 'fixed' : 'random';
      var sel = $('ncpChannel');
      writeNcp(mode, sel ? sel.value : '');
      renderNcp(state.chRows);
      syncServerSummary();
      toast(mode === 'fixed' ? '已保存：新节点固定使用所选渠道'
                             : '已保存：新节点默认随机可用');
    } else if (id === 'ncpChannel') {
      writeNcp('fixed', ev.target.value);
      renderNcp(state.chRows);
      syncServerSummary();
      toast('已保存：新节点固定使用「' + (ev.target.selectedOptions[0] || {}).text + '」');
    }
  });


  /* 云端 GPU 入口卡：摘要与「云端 GPU」栏同源（/api/xiangongyun/status），
     这里只看状态+跳转，不重复一份配置表单。
     余额保密默认开（服务端 balance_privacy 为真源，localStorage 镜像首帧
     打码）：余额 ¥ ••••，点眼睛/长按放开 5 秒自动回隐藏。 */
  var cloudBal = { privacy: (function () {
      try { return localStorage.getItem('tingyin:balance-privacy') !== '0'; }
      catch (e) { return true; } })(),
    revealedUntil: 0, timer: 0, data: null };
  function cloudBalHidden() {
    return cloudBal.privacy && Date.now() >= cloudBal.revealedUntil;
  }
  function paintCloud() {
    var el = $('csCloudSum'); var d = cloudBal.data; if (!el || !d) return;
    var go = $('csCloudGo');
    if (go) go.hidden = !!d.configured; /* 已配置令牌的用户不再推销注册链接 */
    if (!d.configured) { el.textContent = '未配置令牌 · 点「打开仙宫云设置」填令牌'; return; }
    var job = d.job || {};
    var activePhase = { grabbing: '抢卡中', deploying: '部署中', running: '运行中', failed: '失败' }[job.phase] || '';
    var phase = activePhase || '空闲';
    var parts = ['状态：' + phase];
    /* 已销毁/空闲态不再回显旧实例的 GPU 型号与实例 ID，避免误以为机器还在运行 */
    if (activePhase && job.gpu_model) parts.push(job.gpu_model);
    if (activePhase && job.instance_id) parts.push('实例 ' + String(job.instance_id).slice(0, 8));
    el.textContent = parts.join(' · ');
    if (d.balance != null) {
      var hidden = cloudBalHidden();
      var seg = document.createElement('span');
      seg.textContent = ' · 余额 ';
      var amt = document.createElement('span');
      amt.setAttribute('data-bal-amount', '');
      amt.title = '长按显示金额';
      amt.textContent = hidden ? '¥ ••••' : '¥' + Number(d.balance).toFixed(2);
      seg.appendChild(amt);
      if (cloudBal.privacy) {
        var eye = document.createElement('button');
        eye.type = 'button'; eye.className = 'cs-bal-eye';
        eye.textContent = hidden ? '👁' : '🙈';
        eye.setAttribute('aria-label', hidden ? '显示余额（5 秒后自动隐藏）' : '隐藏余额');
        eye.setAttribute('aria-pressed', String(!hidden));
        eye.addEventListener('click', function () {
          if (cloudBalHidden()) revealCloudBal(); else hideCloudBal();
        });
        seg.appendChild(eye);
      }
      el.appendChild(seg);
    }
  }
  function revealCloudBal() {
    cloudBal.revealedUntil = Date.now() + 5000;
    clearTimeout(cloudBal.timer);
    cloudBal.timer = setTimeout(hideCloudBal, 5000);
    paintCloud();
  }
  function hideCloudBal() {
    cloudBal.revealedUntil = 0; clearTimeout(cloudBal.timer); paintCloud();
  }
  (function bindCloudLongPress() {
    var t = 0;
    document.addEventListener('pointerdown', function (ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('#csCloudSum [data-bal-amount]') : null;
      if (!el || !cloudBalHidden()) return;
      clearTimeout(t); t = setTimeout(revealCloudBal, 450);
    });
    ['pointerup', 'pointercancel'].forEach(function (name) {
      document.addEventListener(name, function () { clearTimeout(t); });
    });
  })();
  async function loadCloud() {
    var el = $('csCloudSum'); if (!el) return;
    try {
      var r = await fetch('/api/xiangongyun/status'); var d = await r.json();
      if (typeof d.balance_privacy === 'boolean') {
        cloudBal.privacy = d.balance_privacy;
      }
      cloudBal.data = d;
      paintCloud();
    } catch (e) { el.textContent = '云端状态读取失败，去仙宫云设置页看'; }
  }
  /* 页内锚点滚动（hash / 设置弹窗 postMessage 送 anchor 进来）。 */
  function scrollToAnchor(id) {
    if (id === 'csServer') setServerSecOpen(true);
    var el = id && document.getElementById(id);
    if (el) setTimeout(function () {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  }
  if (window.location && window.location.hash) scrollToAnchor(window.location.hash.slice(1));
  if (window.addEventListener) window.addEventListener('message', function (ev) {
    if (!window.location || ev.origin !== window.location.origin) return;
    var d = ev.data || {};
    if (d.type === 'tingyin:scroll-anchor' && d.anchor) scrollToAnchor(String(d.anchor));
  });
  /* 嵌入设置弹窗时，点「打开仙宫云设置」直接切 tab 零刷新跳转 */
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href="/settings?tab=xiangongyun"]') : null;
    if (!a) return;
    if (window.parent && window.parent !== window && window.parent.__settingsModal && window.parent.__settingsModal.open) {
      ev.preventDefault();
      window.parent.__settingsModal.open('xiangongyun');
    }
  });
  loadCloud();


  /* 纯函数出口：用例直接验算策略读写，不必真在页面上点。 */
  window.__comfySimple = {
    ncpKey: NCP_KEY, read: readNcp, write: writeNcp, render: renderNcp,
    openNew: function (preset) {
      setServerSecOpen(true);
      if (pool && pool.openNew) pool.openNew(preset);
    }
  };
})();
