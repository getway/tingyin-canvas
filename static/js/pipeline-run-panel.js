/* 流水线执行面板：把「后台在跑的这次执行」变成看得见的过程。
 *
 * 为什么需要它
 * ------------
 * 编排和生成都在后端线程里（见 app/pipeline_runs.py 顶部说明），这本身是对的：
 * 关掉窗口、换台机器，任务都该接着跑。但「后台跑」一旦没有画面，就等于黑盒 ——
 * 用户看到「执行中」三个字等四十秒，分不清是在正常写、在复读任务要求、还是卡死了。
 *
 * 所以这个面板只做一件事：把后端已经吐出来的过程流（`/trace` 增量）画出来。
 * 它不持有任何状态 —— 关掉它任务照跑，重开它从偏移 0 回放整段历史，
 * 因为过程是 append-only 落盘的。面板是观察窗，不是执行器。
 *
 * 三条约定
 * --------
 * 1. 轮询一律带偏移：`?offset=N&wait=1.2`，新增多少读多少。整段重拉会在跑了几分钟后
 *    变成几 MB 的往返，而其中 99% 是已经画过的。
 * 2. 确认卡按 key 复用 DOM：用户正在改参数时若被轮询重建，输入就没了。
 *    只有「等的是哪一步 / 哪一类闸 / 第几次尝试」变了才重建。
 * 3. 自动跟随到底，但用户往上滚过就停 —— 抢滚动条比不滚更烦人。
 *
 * 数据形状见 app/routes_pipeline_runs.py：`{rows, offset, run}`。
 */
(() => {
  'use strict';

  const API = '/api';
  const CSS_HREF = '/static/css/pipeline-run-panel.css?v=' + (window.__ASSET_V__ || '');

  const RUN_LABEL = {
    pending: '待开始', running: '运行中', awaiting: '等你确认',
    paused: '已暂停', done: '已完成', failed: '失败', cancelled: '已取消',
  };
  const STEP_LABEL = {
    pending: '未开始', running: '跑着', done: '完成',
    failed: '失败', skipped: '跳过', stale: '上游变了',
  };
  const KIND_LABEL = { text: '文本', image: '图像', video: '视频', audio: '音频', compose: '合成' };

  /* 过程行的样式与图标。后端只给 kind，前台只认这张表 ——
     新增一种事件（比如 image 的进度百分比）时加一行就够。 */
  const EV = {
    create: { cls: 'is-meta', mark: '·' },
    start: { cls: 'is-meta', mark: '▶' },
    step: { cls: 'is-step', mark: '▶' },
    stage: { cls: 'is-stage', mark: '·' },
    delta: { cls: 'is-delta', mark: '' },
    step_done: { cls: 'is-ok', mark: '✓' },
    wait: { cls: 'is-wait', mark: '⏸' },
    resume: { cls: 'is-meta', mark: '▶' },
    pause: { cls: 'is-meta', mark: '⏸' },
    confirm: { cls: 'is-meta', mark: '✓' },
    error: { cls: 'is-bad', mark: '✕' },
    done: { cls: 'is-ok', mark: '✓' },
    cancel: { cls: 'is-meta', mark: '■' },
    recover: { cls: 'is-bad', mark: '!' },
    trace_full: { cls: 'is-meta', mark: '·' },
  };

  const el = {};
  let runId = '';
  let offset = 0;
  let visible = false;
  let timer = 0;
  let seq = 0;                 // 每开一次面板 +1，用来丢弃上一轮的迟到响应
  let lastRun = null;
  let gateKey = '';
  let expanded = {};           // step_id -> true，展开看产物
  let products = {};           // step_id -> {key, html, items, batch, text, kind, name}
  let gateState = null;        // 当前闸门的解析态（{sid, name, fullText, batch, items, selected, prompts, edited}）
  let placedBySlot = {};       // slot（如 P1 / V1 / A1）-> 画布 node_id，用于跨步自动连线
  let placedByStep = {};       // step_id -> [node_id, ...]，用于 compose 自动接上游视频
  let lastDelta = null;        // { step, node }：连续 delta 合并成一块
  let follow = true;
  let lastNoticeKey = '';
  let hasNoticeBaseline = false;
  let bgTimer = 0;

  // ---------------------------------------------------------------- 工具

  function esc(s) { return window.TingyinDOM.esc(s); }

  function sizeText(n) {
    n = Number(n) || 0;
    if (n >= 10000) return (n / 10000).toFixed(1) + ' 万字';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k 字';
    return n + ' 字';
  }

  function clockOf(at) {
    if (!at) return '';
    const d = new Date(Number(at) * 1000);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-CN', { hour12: false });
  }

  function post(url, body) {
    return fetch(API + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(async (res) => {
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { detail: text }; }
      if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
      return data;
    });
  }

  function get(url) {
    return fetch(API + url, { cache: 'no-store' }).then(async (res) => {
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { detail: text }; }
      if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
      return data;
    });
  }

  function note(text, bad) {
    const box = el.notice;
    if (!box) return;
    box.textContent = text || '';
    box.classList.toggle('is-bad', !!bad);
    box.hidden = !text;
    if (text && !bad) {
      clearTimeout(note._t);
      note._t = setTimeout(() => { if (el.notice) el.notice.hidden = true; }, 2600);
    }
  }

  // ---------------------------------------------------------------- DOM

  function injectCss() {
    if (document.querySelector('link[data-prp]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-prp', '1');
    document.head.appendChild(link);
  }

  function buildDom() {
    if (el.panel) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = [
      '<aside class="prp" id="prp" hidden>',
      '  <header class="prp-head">',
      '    <span class="prp-pulse" id="prpPulse"></span>',
      '    <div class="prp-title"><b id="prpName">执行</b><small id="prpMeta">—</small></div>',
      '    <button class="prp-icon" id="prpMin" title="收起（任务继续在后台跑）">—</button>',
      '  </header>',
      '  <div class="prp-bar"><i id="prpBar"></i></div>',
      '  <ol class="prp-steps" id="prpSteps"></ol>',
      '  <div class="prp-gate" id="prpGate" hidden></div>',
      '  <div class="prp-live" id="prpLive"><div class="prp-idle">等待过程…</div></div>',
      '  <div class="prp-notice" id="prpNotice" hidden></div>',
      '  <footer class="prp-foot" id="prpFoot"></footer>',
      '</aside>',
      /* 画布顶栏的常驻条。面板是「想看过程时打开」，这条是「不打开也知道它在跑」
         —— 只在聊天里弹面板是不够的：执行跑完（或刷新过页面）之后画布上一片空白，
         用户会以为流程根本没跑过。原来那枚右下胶囊在这里被取代了：同一个状态
         显示两遍，画布上读起来更乱。 */
      '<button class="prp-runbar" id="prpRunbar" hidden title="这次执行的过程">',
      '  <span class="prp-runbar-dot"></span>',
      '  <span class="prp-runbar-text"><b id="prpRunbarMain">执行</b><em id="prpRunbarSub"></em></span>',
      '  <i class="prp-runbar-line"><i id="prpRunbarBar"></i></i>',
      '</button>',
    ].join('');
    while (wrap.firstChild) document.body.appendChild(wrap.firstChild);

    el.panel = document.getElementById('prp');
    el.pulse = document.getElementById('prpPulse');
    el.name = document.getElementById('prpName');
    el.meta = document.getElementById('prpMeta');
    el.bar = document.getElementById('prpBar');
    el.steps = document.getElementById('prpSteps');
    el.gate = document.getElementById('prpGate');
    el.live = document.getElementById('prpLive');
    el.notice = document.getElementById('prpNotice');
    el.foot = document.getElementById('prpFoot');
    el.runbar = document.getElementById('prpRunbar');
    el.runbarMain = document.getElementById('prpRunbarMain');
    el.runbarSub = document.getElementById('prpRunbarSub');
    el.runbarBar = document.getElementById('prpRunbarBar');

    // 顶栏右侧只放工具图标，这条读起来是「画布的状态」，所以排在最前面。
    const host = document.querySelector('.h3-top-right');
    if (host) host.insertBefore(el.runbar, host.firstChild);

    document.getElementById('prpMin').addEventListener('click', () => close());
    el.runbar.addEventListener('click', () => {
      if (visible) close();
      else if (runId) open(runId);
    });
    el.live.addEventListener('scroll', () => {
      follow = el.live.scrollTop + el.live.clientHeight >= el.live.scrollHeight - 48;
    });
    el.steps.addEventListener('click', onStepClick);
    el.gate.addEventListener('click', onGateClick);
    el.gate.addEventListener('change', onGateChange);
    el.gate.addEventListener('input', onGateInput);
    el.foot.addEventListener('click', onFootClick);
    el.panel.addEventListener('mousedown', () => { el.panel.style.zIndex = '121'; });
    document.addEventListener('mousedown', (e) => {
      if (!el.panel || el.panel.hidden) return;
      if (e.target && e.target.closest && e.target.closest('.ga-win')) {
        el.panel.style.zIndex = '';
      }
    });
  }

  // ---------------------------------------------------------------- 开合

  function open(id) {
    buildDom();
    const next = String(id || '');
    // 从顶栏条恢复出来的 lastRun 是列表瘦身视图（没有 steps），
    // 不能拿它渲染面板，否则步骤区永远是空的。这种情况按「新开」处理。
    const switching = next !== runId || !lastRun || !Array.isArray(lastRun.steps);
    runId = next;
    visible = true;
    el.panel.hidden = false;
    if (el.runbar) el.runbar.classList.add('is-open');
    if (lastRun && !switching) paintBadge(lastRun);
    // 无条件作废上一轮循环：同一个 run 被重复 open（比如模型连调两次 status）
    // 时若只置 visible，就会有两个循环同时轮询，请求翻倍、过程行还会重复。
    seq += 1;
    clearTimeout(timer);
    clearTimeout(bgTimer);
    if (switching) {
      offset = 0;
      lastRun = null;
      gateKey = '';
      gateState = null;
      lastDelta = null;
      follow = true;
      expanded = {};
      products = {};
      placedBySlot = {};
      placedByStep = {};
      lastNoticeKey = '';
      hasNoticeBaseline = false;
      el.live.innerHTML = '<div class="prp-idle">连接中…</div>';
      el.gate.hidden = true;
      el.gate.innerHTML = '';
    }
    loop(seq);
  }

  function close() {
    visible = false;
    if (el.panel) el.panel.hidden = true;
    if (el.runbar) el.runbar.classList.remove('is-open');
    clearTimeout(timer);
    scheduleBgPoll();
  }

  function scheduleBgPoll() {
    clearTimeout(bgTimer);
    if (visible || !runId || !lastRun || lastRun.status !== 'running') return;
    const rid = runId;
    bgTimer = setTimeout(async () => {
      if (visible || rid !== runId) return;
      try {
        const data = await get('/pipeline-runs/' + encodeURIComponent(rid));
        if (visible || rid !== runId || !data || !data.run) return;
        lastRun = data.run;
        paintBadge(data.run);
        emitAssistantNotice(data.run);
        if (data.run.status === 'running') scheduleBgPoll();
      } catch (_) { /* 后台轮询失败静默忽略，下次点开面板再恢复 */ }
    }, 1800);
  }

  function reopen() {
    if (!runId) return;
    buildDom();
    visible = true;
    el.panel.hidden = false;
    if (el.runbar) el.runbar.classList.add('is-open');
    loop(seq);
  }

  /* 顶栏条：把同一个 run 折成一行。列表接口给的是瘦身视图（`counts`），
     面板给的是带 `steps` 的完整视图，两种都要能吃。 */
  function paintBadge(run) {
    if (!el.runbar) return;
    const total = Number(run.total) || (run.steps || []).length || 0;
    const counts = run.counts || {};
    let done = Number(counts.done);
    if (Number.isNaN(done)) {
      done = (run.steps || []).filter((s) => s.status === 'done').length;
    }
    const status = String(run.status || '');
    const wait = run.waiting_step && typeof run.waiting_step === 'object' ? run.waiting_step : null;

    el.runbar.hidden = false;
    el.runbar.className = 'prp-runbar is-' + (status || 'idle') + (visible ? ' is-open' : '');
    let main = '执行 ' + done + '/' + total;
    let sub = RUN_LABEL[status] || '';
    if (status === 'running') {
      const cur = (run.steps || []).find((s) => s.status === 'running');
      sub = (cur && cur.name) || '正在生成';
    } else if (status === 'awaiting') {
      main = '等你确认';
      sub = (wait && wait.name) || (done + '/' + total);
    } else if (status === 'done') {
      main = done + '/' + total + ' 完成';
      sub = '';
    } else if (status === 'failed') {
      main = '执行失败';
      sub = '';
    } else if (status === 'paused') {
      main = '已暂停';
      sub = done + '/' + total;
    } else if (status === 'cancelled') {
      main = '已取消';
      sub = done + '/' + total;
    }
    el.runbarMain.textContent = main;
    el.runbarSub.textContent = sub;
    el.runbarBar.style.width = total ? Math.round((done / total) * 100) + '%' : '0%';
    el.runbar.title = (run.pipeline_name || '执行') + ' · ' + (RUN_LABEL[status] || status)
      + '（点开看过程）';
  }

  // ---------------------------------------------------------------- 轮询

  async function loop(my) {
    clearTimeout(timer);
    if (my !== seq || !visible) return;
    const wait = lastRun && lastRun.status === 'running' ? 1.2 : 0;
    try {
      const data = await get('/pipeline-runs/' + encodeURIComponent(runId)
        + '/trace?offset=' + offset + '&wait=' + wait);
      if (my !== seq || !visible) return;
      if (data.run) {
        lastRun = data.run;
        renderRun(data.run);
      }
      if (data.rows && data.rows.length) appendRows(data.rows);
      if (typeof data.offset === 'number') offset = data.offset;
      el.panel.classList.remove('is-error');
    } catch (err) {
      if (my !== seq || !visible) return;
      el.panel.classList.add('is-error');
      note('读不到执行进度：' + err.message, true);
    }
    if (my !== seq || !visible) return;
    const busy = lastRun && (lastRun.status === 'running' || lastRun.status === 'awaiting');
    timer = setTimeout(() => loop(my), busy ? 120 : 1200);
  }

  // ---------------------------------------------------------------- 渲染：头部与步骤

  function renderRun(run) {
    const total = run.total || (run.steps || []).length;
    const done = (run.steps || []).filter((s) => s.status === 'done').length;
    el.name.textContent = run.pipeline_name || run.pipeline_id || '执行';
    el.meta.textContent = done + '/' + total + ' · ' + (RUN_LABEL[run.status] || run.status)
      + (run.error ? ' · ' + run.error : '');
    el.meta.title = run.error || '';
    el.panel.dataset.state = run.status || '';
    el.pulse.className = 'prp-pulse is-' + (run.status || 'idle');
    el.bar.style.width = total ? Math.round((done / total) * 100) + '%' : '0%';
    renderSteps(run);
    renderGate(run);
    renderFoot(run);
    paintBadge(run);
    emitAssistantNotice(run);
  }

  function emitAssistantNotice(run) {
    if (!run || !run.id) return;
    const steps = run.steps || [];
    const done = steps.filter((s) => s.status === 'done').length;
    const total = Number(run.total) || steps.length;
    const wait = run.waiting_step && typeof run.waiting_step === 'object' ? run.waiting_step : null;
    const failed = steps.find((s) => s.status === 'failed') || null;
    const status = String(run.status || '');
    const key = [run.id, status, wait ? (wait.id + ':' + wait.waiting) : '', done, run.error || ''].join('|');
    if (!hasNoticeBaseline) {
      lastNoticeKey = key;
      hasNoticeBaseline = true;
      return;
    }
    if (key === lastNoticeKey) return;
    lastNoticeKey = key;
    if (status !== 'awaiting' && status !== 'done' && status !== 'failed') return;
    window.dispatchEvent(new CustomEvent('tingyin:pipeline-update', {
      detail: {
        key: key,
        runId: String(run.id),
        canvasId: String(run.canvas_id || canvasIdNow() || ''),
        pipelineName: String(run.pipeline_name || run.pipeline_id || '流水线'),
        status: status,
        waitingStep: wait ? { id: wait.id, name: wait.name, waiting: wait.waiting } : null,
        failedStep: failed ? { id: failed.id, name: failed.name } : null,
        done: done,
        total: total,
        error: String(run.error || (failed && failed.error) || ''),
      },
    }));
  }

  function renderSteps(run) {
    const keep = el.steps.scrollTop;
    const rows = (run.steps || []).map((s) => {
      const wait = s.waiting ? (s.waiting === 'params' ? '等参数' : '等确认') : '';
      const tag = wait || (STEP_LABEL[s.status] || s.status);
      const bits = [tag];
      if (s.chars) bits.push(sizeText(s.chars));
      if (s.attempt > 1) bits.push('第 ' + s.attempt + ' 次');
      if (s.kind) bits.push(KIND_LABEL[s.kind] || s.kind);
      // 「跑这步」只在整条链没在动的时候给：awaiting / running 时点它会和
      // 正在跑的那一步抢游标，看着像点了没反应。
      const canRun = ['pending', 'paused', 'failed', 'stale'].indexOf(s.status) >= 0
        && ['pending', 'paused', 'failed'].indexOf(run.status) >= 0;
      const open = !!expanded[s.id];
      return [
        '<li class="prp-step is-' + esc(s.status || 'pending') + (wait ? ' is-waiting' : '') + '"',
        ' data-step="' + esc(s.id) + '" data-toggle="' + (open ? '1' : '0') + '">',
        '  <span class="prp-st-dot"></span>',
        '  <span class="prp-st-name">' + esc(s.name) + '</span>',
        '  <span class="prp-st-tag">' + esc(bits.join(' · ')) + '</span>',
        canRun ? '  <button class="prp-chip" data-act="only" data-step="' + esc(s.id)
          + '" title="只跑这一步">跑这步</button>' : '',
        '  <span class="prp-st-caret">' + (open ? '▾' : '▸') + '</span>',
        open ? '  <div class="prp-st-body" data-body="' + esc(s.id) + '">'
          + ((products[s.id] && products[s.id].html) || '<div class="prp-idle">加载产物…</div>') + '</div>' : '',
        '</li>',
      ].join('');
    });
    el.steps.innerHTML = rows.join('') || '<li class="prp-idle">这个执行没有步骤</li>';
    el.steps.scrollTop = keep;
    (run.steps || []).forEach((s) => { if (expanded[s.id]) ensureProduct(s); });
  }

  /* 解析上游文本步里的最后一个 ```tingyin-batch``` JSON 数组块。 */
  function parseBatchBlock(text) {
    const raw = String(text || '');
    const rx = /```tingyin-batch\s*([\s\S]*?)```/gi;
    let match = null;
    let found = null;
    while ((match = rx.exec(raw)) !== null) {
      try {
        const parsed = JSON.parse(match[1].trim());
        if (Array.isArray(parsed) && parsed.length) {
          const items = parsed.filter((x) => x && typeof x === 'object' && String(x.prompt || '').trim());
          if (items.length) {
            found = { items: items, start: match.index, end: match.index + match[0].length };
          }
        }
      } catch (_) { /* 忽略格式不合法的块 */ }
    }
    return found;
  }

  function rebuildBatchText(fullText, batchInfo, nextItems) {
    if (!batchInfo) return fullText;
    const block = '```tingyin-batch\n' + JSON.stringify(nextItems, null, 2) + '\n```';
    return fullText.slice(0, batchInfo.start) + block + fullText.slice(batchInfo.end);
  }

  function summarizeMarkdown(text) {
    const raw = String(text || '').trim();
    const lines = raw.split(/\r?\n/);
    const sections = [];
    let cur = null;
    lines.forEach((ln) => {
      const h = ln.match(/^#{1,3}\s+(.+)$/);
      if (h) {
        if (cur) sections.push(cur);
        cur = { title: h[1].replace(/[*`]/g, '').trim(), lines: [] };
      } else if (cur) {
        cur.lines.push(ln);
      } else if (ln.trim()) {
        cur = { title: '概览', lines: [ln] };
      }
    });
    if (cur) sections.push(cur);
    const pending = [];
    sections.forEach((sec) => {
      const body = sec.lines.join('\n').trim();
      sec.body = body;
      const rows = sec.lines.filter((l) => /^\|[^-]/.test(l.trim())).length;
      const bullets = sec.lines.filter((l) => /^[-*•\d]+[.)\s]/.test(l.trim())).length;
      sec.meta = rows > 1 ? ((rows - 1) + ' 行') : (bullets ? (bullets + ' 条') : (sizeText(body.length)));
      if (/待确认|确认卡|闸门/.test(sec.title)) {
        sec.lines.forEach((l) => {
          const clean = l.replace(/^[-*\d.)\s]+/, '').replace(/\*\*/g, '').trim();
          if (clean && pending.length < 5) pending.push(clean);
        });
      }
    });
    return { sections: sections.slice(0, 8), pending: pending };
  }

  function inferDraftNodeType(sid, items) {
    if (lastRun && Array.isArray(lastRun.steps)) {
      const idx = lastRun.steps.findIndex((s) => s.id === sid);
      for (let i = idx + 1; i < lastRun.steps.length; i += 1) {
        const k = String(lastRun.steps[i].kind || '');
        if (k === 'image' || k === 'video' || k === 'audio') return k;
      }
    }
    const firstSlot = String((items && items[0] && items[0].slot) || '').toUpperCase();
    if (firstSlot.startsWith('P')) return 'image';
    if (firstSlot.startsWith('A')) return 'audio';
    return 'video';
  }

  function draftTypeLabel(nodeType) {
    if (nodeType === 'image') return '生图节点';
    if (nodeType === 'audio') return '音频节点';
    return '视频节点';
  }

  function batchCardHtml(it, idx, interactive, checked) {
    const slot = String(it.slot || it.id || ('#' + (idx + 1))).trim();
    const title = String(it.name || it.id || ('第 ' + (idx + 1) + ' 项')).trim();
    const prompt = String(it.prompt || '').trim();
    const tags = [];
    if (it.aspect) tags.push('<span class="prp-pill">' + esc(it.aspect) + '</span>');
    if (it.duration) tags.push('<span class="prp-pill">' + esc(it.duration) + 's</span>');
    if (Array.isArray(it.ref_slots) && it.ref_slots.length) {
      tags.push('<span class="prp-pill is-ref">参考 ' + esc(it.ref_slots.join(',')) + '</span>');
    }
    const isImg = /^P/i.test(slot);
    const isAud = /^A/i.test(slot);
    const slotCls = isImg ? 'is-img' : (isAud ? 'is-aud' : 'is-vid');
    return '<div class="prp-bcard' + (checked === false ? ' is-off' : '') + '" data-bcard="' + idx + '">'
      + '<div class="prp-bcard-h">'
      + (interactive
        ? '<label class="prp-bcheck"><input type="checkbox" data-bidx="' + idx + '"'
          + (checked !== false ? ' checked' : '') + '></label>'
        : '')
      + '<span class="prp-bslot ' + slotCls + '">' + esc(slot) + '</span>'
      + '<b class="prp-bname" title="' + esc(title) + '">' + esc(title) + '</b>'
      + '<span class="prp-btags">' + tags.join('') + '</span>'
      + '</div>'
      + (interactive
        ? '<details class="prp-bprompt"><summary>' + esc(prompt.slice(0, 88))
          + (prompt.length > 88 ? '…' : '') + '</summary>'
          + '<textarea class="prp-bta" data-bprompt="' + idx + '" rows="3" spellcheck="false">'
          + esc(prompt) + '</textarea></details>'
        : '<p class="prp-bprev">' + esc(prompt.slice(0, 96)) + (prompt.length > 96 ? '…' : '') + '</p>')
      + '</div>';
  }

  /* 产物按「状态 + 字数 + 第几次」认版本：这三个没变就不用重拉。
     轮询每 120ms 一次，每轮都把展开的产物整段重拉等于自己做 DoS。 */
  function ensureProduct(s) {
    const key = [s.status, s.chars, s.attempt, s.error || ''].join('|');
    const hit = products[s.id];
    if (hit && hit.key === key) return;
    const sid = s.id;
    get('/pipeline-runs/' + encodeURIComponent(runId) + '/step/' + encodeURIComponent(sid))
      .then((data) => {
        const art = data.artifacts && typeof data.artifacts === 'object' ? data.artifacts : {};
        const items = Array.isArray(art.items) ? art.items.filter((it) => it && it.url) : [];
        const text = String(data.text || '');
        const batch = items.length ? null : parseBatchBlock(text);
        products[sid] = {
          key: key, html: productHtml(data, sid, batch),
          items: items, batch: batch, text: text,
          kind: s.kind || '', name: s.name || sid,
        };
        const box = el.steps.querySelector('[data-body="' + sid + '"]');
        if (box) box.innerHTML = products[sid].html;
      })
      .catch((err) => {
        products[sid] = {
          key: key, html: '<div class="prp-st-err">' + esc(err.message) + '</div>',
          items: [], batch: null, text: '', kind: s.kind || '', name: s.name || sid,
        };
      });
  }

  /* 产物渲染：生成类给缩略图+批量落画布；带 tingyin-batch 的文本步给卡片+一键建画布节点；
     普通长文本步给结构化提要+放成画布笔记卡，告别纯文本墙。 */
  function productHtml(data, sid, batch) {
    const art = data.artifacts && typeof data.artifacts === 'object' ? data.artifacts : {};
    const items = Array.isArray(art.items) ? art.items.filter((it) => it && it.url) : [];
    const body = data.text || (items.length ? '' : (data.artifacts ? JSON.stringify(data.artifacts, null, 2) : ''));
    let html = '';
    if (data.error) html += '<div class="prp-st-err">' + esc(data.error) + '</div>';
    if (items.length) {
      html += '<div class="prp-batch-bar"><span>共 ' + items.length + ' 项产物</span>'
        + '<button class="prp-chip is-accent" data-act="to-canvas-all" data-step="' + esc(sid || '')
        + '">整步批量落画布（' + items.length + ' 项）</button></div>';
      html += '<div class="prp-thumbs">' + items.map((it, idx) => thumbHtml(it, sid, idx)).join('') + '</div>';
    } else if (batch && batch.items.length) {
      const nt = inferDraftNodeType(sid, batch.items);
      html += '<div class="prp-batch-bar"><span>拆出 ' + batch.items.length + ' 个' + draftTypeLabel(nt) + '</span>'
        + '<button class="prp-chip is-accent" data-act="draft-to-canvas" data-step="' + esc(sid || '')
        + '">同步为画布节点（' + batch.items.length + ' 个）</button></div>';
      html += '<div class="prp-bcards">'
        + batch.items.map((it, idx) => batchCardHtml(it, idx, false, true)).join('')
        + '</div>';
      html += '<details class="prp-raw-fold"><summary>查看完整原文（' + sizeText(body.length) + '）</summary>'
        + '<pre>' + esc(body) + '</pre></details>';
    } else if (body) {
      const sum = summarizeMarkdown(body);
      html += '<div class="prp-batch-bar"><span>' + sum.sections.length + ' 个章节 · ' + sizeText(body.length) + '</span>'
        + '<button class="prp-chip is-accent" data-act="note-to-canvas" data-step="' + esc(sid || '')
        + '">放成画布笔记卡</button></div>';
      if (sum.sections.length) {
        html += '<div class="prp-secs">' + sum.sections.map((sec) =>
          '<details class="prp-sec"><summary><b>' + esc(sec.title) + '</b><em>' + esc(sec.meta) + '</em></summary>'
          + '<pre>' + esc(sec.body.slice(0, 1200)) + (sec.body.length > 1200 ? '\n…' : '') + '</pre></details>'
        ).join('') + '</div>';
      } else {
        html += '<pre>' + esc(body) + '</pre>';
      }
    }
    return html || '<div class="prp-idle">（这一步还没有产物）</div>';
  }

  function thumbHtml(item, sid, idx) {
    const url = String(item.url || '');
    const kind = String(item.kind || 'image');
    const slot = String(item.slot || '').trim();
    const rawName = String(item.name || url.split('/').pop() || '产');
    const displayName = (slot ? '[' + slot + '] ' : '') + rawName;
    const safe = esc(url);
    const label = esc(displayName);
    let media = '';
    if (kind === 'video') {
      media = '<video src="' + safe + '" controls preload="metadata" playsinline></video>';
    } else if (kind === 'audio') {
      media = '<audio src="' + safe + '" controls preload="none"></audio>';
    } else {
      media = '<a href="' + safe + '" target="_blank" rel="noreferrer">'
        + '<img src="' + safe + '" loading="lazy" alt="' + label + '"></a>';
    }
    return '<figure class="prp-thumb">' + media
      + '<figcaption><span title="' + label + '">' + label + '</span>'
      + '<button class="prp-chip" data-act="to-canvas" data-url="' + safe
      + '" data-kind="' + esc(kind) + '" data-name="' + label
      + '" data-step="' + esc(sid || '') + '" data-idx="' + idx + '">放上画布</button>'
      + '</figcaption></figure>';
  }

  // ---------------------------------------------------------------- 渲染：闸门卡

  function renderGate(run) {
    const wait = run.waiting_step;
    if (!wait) {
      gateKey = '';
      gateState = null;
      el.gate.hidden = true;
      el.gate.innerHTML = '';
      if (el.panel) el.panel.classList.remove('has-gate');
      return;
    }
    const step = (run.steps || []).find((s) => s.id === wait.id) || {};
    const key = [wait.id, wait.waiting, step.attempt || 0, step.status, run.status].join('|');
    if (key === gateKey) return;        // 同一道闸：不重建，别把用户改到一半的输入冲掉
    gateKey = key;
    el.gate.hidden = false;
    if (el.panel) el.panel.classList.add('has-gate');

    const noteText = step.gate_note || '';
    const params = step.params && Object.keys(step.params).length
      ? JSON.stringify(step.params, null, 2) : '{}';

    if (wait.waiting === 'params') {
      gateState = null;
      el.gate.innerHTML = [
        '<div class="prp-gate-card">',
        '  <b>「' + esc(step.name || wait.name) + '」跑之前先定参数</b>',
        noteText ? '  <p class="prp-gate-note">' + esc(noteText) + '</p>' : '',
        step.gate_groups && step.gate_groups.length
          ? '  <p class="prp-gate-hint">可选：' + step.gate_groups.map((g) => {
            const opts = (g.options || []).map((o) => o.label || o.value).join(' / ');
            return esc(g.label || g.key) + (opts ? '（' + esc(opts) + '）' : '');
          }).join('，') + '</p>' : '',
        '  <textarea class="prp-json" data-field="params" spellcheck="false">' + esc(params) + '</textarea>',
        '  <div class="prp-gate-acts">',
        '    <button class="prp-btn is-primary" data-act="approve">确认，开始跑</button>',
        '    <button class="prp-btn" data-act="approve-hold">确认，先别跑</button>',
        '  </div>',
        '</div>',
      ].join('');
      return;
    }

    // result 闸：先拉完整产物再按类型渲染可视化卡片（媒体网格 / 批量勾选卡 / 章节提要）
    gateState = { sid: step.id, name: step.name || wait.name || step.id, kind: step.kind || '', key: key };
    el.gate.innerHTML = [
      '<div class="prp-gate-card">',
      '  <b>「' + esc(step.name || wait.name) + '」跑完了，请验收</b>',
      noteText ? '  <p class="prp-gate-note">' + esc(noteText) + '</p>' : '',
      step.status === 'stale'
        ? '  <p class="prp-gate-hint">上游改过了，这份产物可能已经过期。</p>' : '',
      '  <div class="prp-idle">正在整理可视化预览…</div>',
      '</div>',
    ].join('');
    loadVisualGate(step, key);
  }

  function loadVisualGate(step, myKey) {
    get('/pipeline-runs/' + encodeURIComponent(runId) + '/step/' + encodeURIComponent(step.id))
      .then((data) => {
        if (myKey !== gateKey || !el.gate || el.gate.hidden) return;
        renderResultGateBody(step, data);
      })
      .catch(() => {
        if (myKey !== gateKey || !el.gate || el.gate.hidden) return;
        renderResultGateBody(step, { text: step.preview || '', artifacts: {} });
      });
  }

  function renderResultGateBody(step, data) {
    const art = data.artifacts && typeof data.artifacts === 'object' ? data.artifacts : {};
    const items = Array.isArray(art.items) ? art.items.filter((it) => it && it.url) : [];
    const fullText = String(data.text || step.preview || '');
    const batch = items.length ? null : parseBatchBlock(fullText);
    const noteText = step.gate_note || '';
    const staleHtml = step.status === 'stale'
      ? '<p class="prp-gate-hint">上游改过了，这份产物可能已经过期。</p>' : '';

    gateState = {
      sid: step.id, name: step.name || step.id, kind: step.kind || '',
      key: gateKey, fullText: fullText, batch: batch, items: items,
      selected: batch ? batch.items.map(() => true) : [],
      prompts: batch ? batch.items.map((it) => String(it.prompt || '')) : [],
      dirty: false,
    };

    // 模式 A：媒体产物（图/视频/音频/合成）——直接展示可视化缩略图 + 一键落画布
    if (items.length) {
      el.gate.innerHTML = [
        '<div class="prp-gate-card">',
        '  <div class="prp-gate-h"><b>「' + esc(step.name || step.id) + '」出片 ' + items.length + ' 项</b>',
        '    <button class="prp-chip is-accent" data-act="gate-drop-media">落画布（' + items.length + ' 个）</button></div>',
        noteText ? '  <p class="prp-gate-note">' + esc(noteText) + '</p>' : '',
        staleHtml,
        '  <div class="prp-thumbs prp-gate-media">' + items.map((it, idx) => thumbHtml(it, step.id, idx)).join('') + '</div>',
        '  <div class="prp-gate-acts">',
        '    <button class="prp-btn is-primary" data-act="approve-result">用它们，继续往下</button>',
        step.status === 'stale' ? '    <button class="prp-btn" data-act="keep">沿用旧的，别重跑</button>' : '',
        '    <button class="prp-btn is-danger" data-act="rerun">重跑这一步</button>',
        '  </div>',
        '</div>',
      ].join('');
      return;
    }

    // 模式 B：含 tingyin-batch —— 可勾选资产/分镜卡片 + 一键生成画布交互节点
    if (batch && batch.items.length) {
      const nt = inferDraftNodeType(step.id, batch.items);
      const n = batch.items.length;
      const sum = summarizeMarkdown(fullText);
      const pendingHtml = sum.pending.length
        ? '<div class="prp-gate-warn"><b>待拍板提醒</b><ul>'
          + sum.pending.map((p) => '<li>' + esc(p) + '</li>').join('') + '</ul></div>'
        : '';
      el.gate.innerHTML = [
        '<div class="prp-gate-card">',
        '  <div class="prp-gate-h"><b>「' + esc(step.name || step.id) + '」已拆出 ' + n + ' 项</b>',
        '    <span class="prp-gate-tools">',
        '      <button class="prp-chip" data-act="batch-all">全选</button>',
        '      <button class="prp-chip" data-act="batch-inv">反选</button>',
        '      <button class="prp-chip" data-act="toggle-raw">原文</button>',
        '    </span></div>',
        noteText ? '  <p class="prp-gate-note">' + esc(noteText) + '</p>' : '',
        staleHtml,
        pendingHtml,
        '  <div class="prp-bcards prp-gate-scroll">'
          + batch.items.map((it, idx) => batchCardHtml(it, idx, true, true)).join('')
          + '</div>',
        '  <textarea class="prp-json prp-json-big" data-field="artifacts" spellcheck="false" hidden>'
          + esc(fullText) + '</textarea>',
        '  <div class="prp-gate-acts">',
        '    <button class="prp-btn is-primary" data-act="approve-result" data-role="go-btn">用已选（' + n + ' 项），继续往下</button>',
        '    <button class="prp-btn is-soft" data-act="gate-drop-draft" data-role="drop-btn">生成 ' + n + ' 个' + draftTypeLabel(nt) + '到画布</button>',
        step.status === 'stale' ? '    <button class="prp-btn" data-act="keep">沿用旧的</button>' : '',
        '    <button class="prp-btn is-danger" data-act="rerun">重跑</button>',
        '  </div>',
        '</div>',
      ].join('');
      const box = el.gate.querySelector('[data-field="artifacts"]');
      if (box) bindArtifactBox(box, fullText);
      gateState.nodeType = nt;
      return;
    }

    // 模式 C：普通长文本步（剧本节拍 / 分镜大纲）—— 结构化章节折叠 + 放成画布笔记卡
    const sum = summarizeMarkdown(fullText);
    const pendingHtml = sum.pending.length
      ? '<div class="prp-gate-warn"><b>待拍板项</b><ul>'
        + sum.pending.map((p) => '<li>' + esc(p) + '</li>').join('') + '</ul></div>'
      : '';
    const secsHtml = sum.sections.length
      ? '<div class="prp-secs prp-gate-scroll">' + sum.sections.map((sec, idx) =>
        '<details class="prp-sec"' + (idx === 0 ? ' open' : '') + '><summary><b>'
        + esc(sec.title) + '</b><em>' + esc(sec.meta) + '</em></summary>'
        + '<pre>' + esc(sec.body.slice(0, 900)) + (sec.body.length > 900 ? '\n…（点右上「编辑原文」看全文）' : '') + '</pre></details>'
      ).join('') + '</div>'
      : '<pre class="prp-gate-scroll">' + esc(fullText.slice(0, 1200)) + '</pre>';
    el.gate.innerHTML = [
      '<div class="prp-gate-card">',
      '  <div class="prp-gate-h"><b>「' + esc(step.name || step.id) + '」跑完了（' + sizeText(fullText.length) + '）</b>',
      '    <button class="prp-chip" data-act="toggle-raw">编辑原文</button></div>',
      noteText ? '  <p class="prp-gate-note">' + esc(noteText) + '</p>' : '',
      staleHtml,
      pendingHtml,
      secsHtml,
      '  <textarea class="prp-json prp-json-big" data-field="artifacts" spellcheck="false" hidden>'
        + esc(fullText) + '</textarea>',
      '  <div class="prp-gate-acts">',
      '    <button class="prp-btn is-primary" data-act="approve-result">用它，继续往下</button>',
      '    <button class="prp-btn is-soft" data-act="gate-drop-note">放成画布笔记卡</button>',
      step.status === 'stale' ? '    <button class="prp-btn" data-act="keep">沿用旧的</button>' : '',
      '    <button class="prp-btn is-danger" data-act="rerun">重跑</button>',
      '  </div>',
      '</div>',
    ].join('');
    const box = el.gate.querySelector('[data-field="artifacts"]');
    if (box) bindArtifactBox(box, fullText);
  }

  function syncGateCounts() {
    if (!gateState || !gateState.batch) return;
    const cnt = gateState.selected.filter(Boolean).length;
    const goBtn = el.gate.querySelector('[data-role="go-btn"]');
    const dropBtn = el.gate.querySelector('[data-role="drop-btn"]');
    if (goBtn) {
      goBtn.textContent = '用已选（' + cnt + ' 项），继续往下';
      goBtn.disabled = cnt === 0;
    }
    if (dropBtn) {
      dropBtn.textContent = '生成 ' + cnt + ' 个' + draftTypeLabel(gateState.nodeType || 'image') + '到画布';
      dropBtn.disabled = cnt === 0;
    }
  }

  function onGateChange(ev) {
    const cb = ev.target && ev.target.closest && ev.target.closest('[data-bidx]');
    if (!cb || !gateState || !gateState.batch) return;
    const i = Number(cb.getAttribute('data-bidx'));
    gateState.selected[i] = !!cb.checked;
    gateState.dirty = true;
    const card = cb.closest('[data-bcard]');
    if (card) card.classList.toggle('is-off', !cb.checked);
    syncGateCounts();
  }

  function onGateInput(ev) {
    const ta = ev.target && ev.target.closest && ev.target.closest('[data-bprompt]');
    if (!ta || !gateState || !gateState.batch) return;
    const i = Number(ta.getAttribute('data-bprompt'));
    gateState.prompts[i] = ta.value;
    gateState.dirty = true;
  }

  function selectedBatchItems() {
    if (!gateState || !gateState.batch) return [];
    const out = [];
    gateState.batch.items.forEach((it, i) => {
      if (!gateState.selected[i]) return;
      const copy = Object.assign({}, it);
      const edited = String(gateState.prompts[i] || '').trim();
      if (edited) copy.prompt = edited;
      out.push(copy);
    });
    return out;
  }

  function bindArtifactBox(box, base) {
    box.dataset.base = base;
    box.addEventListener('input', () => { box.dataset.touched = '1'; });
  }

  // ---------------------------------------------------------------- 渲染：底部动作

  function renderFoot(run) {
    const st = run.status;
    const acts = [];
    // 停在闸上时，动作在确认卡里：底部再放一颗「继续跑」是两颗主按钮打架，
    // 而且点了也只是回到同一张卡（闸没表态，状态机原地不动）。
    const onGate = !!run.waiting_step;
    if (st === 'running') acts.push('<button class="prp-btn" data-act="pause">暂停</button>');
    if (!onGate && (st === 'paused' || st === 'awaiting')) acts.push('<button class="prp-btn is-primary" data-act="resume">继续跑</button>');
    if (st === 'pending') acts.push('<button class="prp-btn is-primary" data-act="resume">开跑</button>');
    if (st !== 'done' && st !== 'cancelled') acts.push('<button class="prp-btn is-danger" data-act="cancel">取消</button>');
    if (st === 'failed') acts.push('<button class="prp-btn" data-act="retry">从断点重跑</button>');
    acts.push('<button class="prp-btn" data-act="close">收起</button>');
    el.foot.innerHTML = acts.join('');
  }

  // ---------------------------------------------------------------- 渲染：过程流

  function appendRows(rows) {
    const idle = el.live.querySelector('.prp-idle');
    if (idle) idle.remove();
    rows.forEach((row) => {
      const kind = String(row.kind || 'log');
      const meta = EV[kind] || EV.stage;

      if (kind === 'delta') {
        const step = String(row.step || '');
        // 连续 delta 拼进同一块：每个 60 字的片段都新建一段的话，
        // 一屏就是几十个碎块，读起来像被切碎的句子。
        if (lastDelta && lastDelta.step === step && lastDelta.node.isConnected) {
          lastDelta.node.textContent += String(row.text || '');
        } else {
          const pre = document.createElement('pre');
          pre.className = 'prp-delta';
          pre.textContent = String(row.text || '');
          el.live.appendChild(pre);
          lastDelta = { step: step, node: pre };
        }
        scrollLive();
        return;
      }

      lastDelta = null;
      const line = document.createElement('div');
      line.className = 'prp-ev ' + meta.cls;
      const time = clockOf(row.at);
      const data = row.data || {};
      let extra = '';
      if (data.chars) extra = ' <em>' + esc(sizeText(data.chars)) + '</em>';
      else if (data.elapsed) extra = ' <em>' + esc(data.elapsed) + 's</em>';
      line.innerHTML = '<span class="prp-ev-t">' + esc(time) + '</span>'
        + '<span class="prp-ev-m">' + esc(meta.mark) + '</span>'
        + '<span class="prp-ev-x">' + esc(row.text) + extra + '</span>';
      el.live.appendChild(line);
      scrollLive();
    });
  }

  function scrollLive() {
    if (!follow) return;
    el.live.scrollTop = el.live.scrollHeight;
  }

  // ---------------------------------------------------------------- 交互

  /* 新节点可能落在视口外（空画布曾经必然如此；已有画布的 maxX+480 也可能）。
     用户刚点完「放上画布」，如果画布上什么都没变，他会以为失败 ——
     所以只在「不在视口里」时把视图对过去，本来就在眼前就不打扰。 */
  function revealNode(id) {
    const h3 = window.__h3;
    const st = h3 && h3.state;
    const board = document.getElementById('board');
    if (!st || !Array.isArray(st.nodes) || !board || !id) return;
    const n = st.nodes.find((x) => x.id === id);
    if (!n) return;
    const v = st.view || { x: 0, y: 0, s: 1 };
    const x = Number(n.x || 0) * v.s + v.x;
    const y = Number(n.y || 0) * v.s + v.y;
    const w = Number(n.w || 332) * v.s;
    const h = Number(n.h || 244) * v.s;
    const inside = x >= 0 && y >= 0
      && x + w <= board.clientWidth && y + h <= board.clientHeight;
    if (!inside && typeof h3.focusNode === 'function') h3.focusNode(id);
  }

  function computeRowBase() {
    const nodes = (window.__h3 && window.__h3.state && window.__h3.state.nodes) || [];
    if (!nodes.length) return { x: 120, y: 120 };
    let minX = Infinity;
    let maxY = -Infinity;
    nodes.forEach((n) => {
      const nx = Number(n.x || 0);
      const ny = Number(n.y || 0) + Number(n.h || 260);
      if (nx < minX) minX = nx;
      if (ny > maxY) maxY = ny;
    });
    return { x: Number.isFinite(minX) ? Math.round(minX) : 120, y: Math.round(maxY + 120) };
  }

  async function autoWireItem(cg, sid, item, nodeId, stepKind) {
    if (!nodeId) return 0;
    const slot = String((item && item.slot) || '').trim().toUpperCase();
    if (slot) placedBySlot[slot] = nodeId;
    if (sid) {
      if (!placedByStep[sid]) placedByStep[sid] = [];
      if (placedByStep[sid].indexOf(nodeId) < 0) placedByStep[sid].push(nodeId);
    }
    const sources = [];
    const refSlots = item && Array.isArray(item.ref_slots) ? item.ref_slots : [];
    refSlots.forEach((rk) => {
      const fid = placedBySlot[String(rk || '').trim().toUpperCase()];
      if (fid && fid !== nodeId && sources.indexOf(fid) < 0) sources.push(fid);
    });
    if (!sources.length && stepKind === 'compose' && lastRun && Array.isArray(lastRun.steps)) {
      const idx = lastRun.steps.findIndex((s) => s.id === sid);
      for (let i = idx - 1; i >= 0; i -= 1) {
        const up = lastRun.steps[i];
        const upIds = placedByStep[up.id] || [];
        if (up.kind === 'video' && upIds.length) {
          upIds.forEach((fid) => {
            if (fid !== nodeId && sources.indexOf(fid) < 0) sources.push(fid);
          });
          break;
        }
      }
    }
    let wired = 0;
    for (let i = 0; i < sources.length; i += 1) {
      try {
        await cg.runTool('node.connect', { from: sources[i], to: nodeId });
        wired += 1;
      } catch (_) { /* 单个连线失败不打断其余落地 */ }
    }
    return wired;
  }

  async function dropMediaItemsToCanvas(sid, items, stepName, stepKind, btn) {
    const cg = window.__cagent;
    if (!cg || typeof cg.runTool !== 'function') {
      note('当前页没有画布能力，去画布页再放', true);
      return;
    }
    if (!items || !items.length) { note('这一步没有可落画布的产物', true); return; }
    const origText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '落画布中…'; }
    const base = computeRowBase();
    const cols = 4;
    const created = [];
    let wired = 0;
    try {
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        const slot = String(it.slot || '').trim();
        const name = (slot ? '[' + slot + '] ' : '') + String(it.name || it.url.split('/').pop() || '产物');
        const col = i % cols;
        const row = Math.floor(i / cols);
        const res = await cg.runTool('node.create', {
          node_type: 'asset',
          materials: [it.url],
          kind: it.kind || 'image',
          name: name,
          x: base.x + col * 390,
          y: base.y + row * 340,
        });
        if (res && res.type === 'prompt') {
          if (btn) { btn.disabled = false; btn.textContent = origText; }
          note('这张画布不支持素材卡，产物在 /media 下，可手动拖入', true);
          return;
        }
        if (res && res.node_id) {
          created.push(res.node_id);
          wired += await autoWireItem(cg, sid, it, res.node_id, stepKind || '');
        }
      }
      if (created.length >= 2) {
        try {
          await cg.runTool('node.group', { node_ids: created, name: (stepName || sid) + '（' + created.length + '）' });
        } catch (_) { /* 分组失败不阻断 */ }
      }
      if (btn) btn.textContent = '已落 ' + created.length + ' 个';
      if (created.length) revealNode(created[0]);
      note('已批量落画布：' + created.length + ' 个节点' + (wired ? '，自动连线 ' + wired + ' 条' : ''));
      close();
    } catch (err) {
      if (btn) { btn.disabled = false; btn.textContent = origText; }
      note(err.message, true);
    }
  }

  async function dropStepToCanvas(sid, btn) {
    const box = products[sid];
    const items = (box && box.items) || [];
    return dropMediaItemsToCanvas(sid, items, (box && box.name) || sid, (box && box.kind) || '', btn);
  }

  async function dropBatchDraftToCanvas(sid, items, stepName, btn) {
    const cg = window.__cagent;
    if (!cg || typeof cg.runTool !== 'function') {
      note('当前页没有画布能力，去画布页再建节点', true);
      return;
    }
    if (!items || !items.length) { note('至少勾选 1 项才能生成画布节点', true); return; }
    const origText = btn ? btn.textContent : '';
    const nodeType = inferDraftNodeType(sid, items);
    if (btn) { btn.disabled = true; btn.textContent = '建节点中…'; }
    const base = computeRowBase();
    const cols = 4;
    const created = [];
    let wired = 0;
    try {
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        const slot = String(it.slot || '').trim();
        const name = (slot ? '[' + slot + '] ' : '') + String(it.name || it.id || ('项 ' + (i + 1)));
        const col = i % cols;
        const row = Math.floor(i / cols);
        const res = await cg.runTool('node.create', {
          node_type: nodeType,
          text: String(it.prompt || ''),
          name: name,
          x: base.x + col * 390,
          y: base.y + row * 370,
        });
        if (res && res.node_id) {
          created.push(res.node_id);
          const pArgs = { node_id: res.node_id };
          let hasParam = false;
          if (it.aspect) { pArgs.aspectRatio = String(it.aspect); hasParam = true; }
          if (it.duration) { pArgs.duration = Number(it.duration); hasParam = true; }
          if (hasParam) {
            try { await cg.runTool('node.set_params', pArgs); } catch (_) { /* 参数不匹配不阻断 */ }
          }
          wired += await autoWireItem(cg, sid, it, res.node_id, nodeType);
        }
      }
      if (created.length >= 2) {
        try {
          await cg.runTool('node.group', { node_ids: created, name: (stepName || sid) + '（' + created.length + '）' });
        } catch (_) { /* 分组失败不阻断 */ }
      }
      if (btn) { btn.disabled = false; btn.textContent = '已生成 ' + created.length + ' 个节点'; }
      if (created.length) revealNode(created[0]);
      note('已在画布生成 ' + created.length + ' 个交互' + draftTypeLabel(nodeType)
        + (wired ? '，自动连线 ' + wired + ' 条' : '') + '，可直接在画布微调或点生成');
      close();
    } catch (err) {
      if (btn) { btn.disabled = false; btn.textContent = origText; }
      note(err.message, true);
    }
  }

  async function dropNoteToCanvas(sid, title, text, btn) {
    const cg = window.__cagent;
    if (!cg || typeof cg.runTool !== 'function') {
      note('当前页没有画布能力，去画布页再放', true);
      return;
    }
    const origText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '写入画布…'; }
    const base = computeRowBase();
    try {
      const res = await cg.runTool('node.create', {
        node_type: 'prompt',
        name: String(title || sid).slice(0, 24),
        text: String(text || '').slice(0, 3600),
        x: base.x,
        y: base.y,
      });
      if (btn) { btn.disabled = false; btn.textContent = '已放上画布'; }
      if (res && res.node_id) revealNode(res.node_id);
      note('已把「' + (title || sid) + '」放成画布笔记卡');
      close();
    } catch (err) {
      if (btn) { btn.disabled = false; btn.textContent = origText; }
      note(err.message, true);
    }
  }

  function onStepClick(e) {
    const toAll = e.target.closest('[data-act="to-canvas-all"]');
    if (toAll) {
      e.stopPropagation();
      dropStepToCanvas(toAll.getAttribute('data-step') || '', toAll);
      return;
    }
    const draftAll = e.target.closest('[data-act="draft-to-canvas"]');
    if (draftAll) {
      e.stopPropagation();
      const sid = draftAll.getAttribute('data-step') || '';
      const box = products[sid];
      const items = (box && box.batch && box.batch.items) || [];
      dropBatchDraftToCanvas(sid, items, (box && box.name) || sid, draftAll);
      return;
    }
    const noteBtn = e.target.closest('[data-act="note-to-canvas"]');
    if (noteBtn) {
      e.stopPropagation();
      const sid = noteBtn.getAttribute('data-step') || '';
      const box = products[sid] || {};
      dropNoteToCanvas(sid, box.name || sid, box.text || '', noteBtn);
      return;
    }
    const toCanvas = e.target.closest('[data-act="to-canvas"]');
    if (toCanvas) {
      e.stopPropagation();
      const cg = window.__cagent;
      if (!cg || typeof cg.runTool !== 'function') {
        note('当前页没有画布能力，去画布页再放', true);
        return;
      }
      const url = toCanvas.getAttribute('data-url');
      const sid = toCanvas.getAttribute('data-step') || '';
      const idx = Number(toCanvas.getAttribute('data-idx') || -1);
      const box = products[sid] || {};
      const item = (box.items && idx >= 0) ? box.items[idx] : null;
      toCanvas.disabled = true;
      cg.runTool('node.create', {
        node_type: 'asset', materials: [url],
        kind: toCanvas.getAttribute('data-kind') || 'image',
        name: toCanvas.getAttribute('data-name') || '',
      }).then(async (res) => {
        if (res && res.type === 'prompt') {
          toCanvas.disabled = false;
          note('这张画布不支持素材卡，产物在 /media 下，可手动拖入', true);
          return;
        }
        const wired = await autoWireItem(cg, sid, item, res && res.node_id, box.kind || '');
        toCanvas.textContent = '已放上';
        revealNode(res && res.node_id);
        note('已放上画布' + (res && res.node_id ? '：' + res.node_id : '')
          + (wired ? '（自动连线 ' + wired + ' 条）' : ''));
        close();
      }).catch((err) => {
        toCanvas.disabled = false;
        note(err.message, true);
      });
      return;
    }
    const only = e.target.closest('[data-act="only"]');
    if (only) {
      e.stopPropagation();
      const sid = only.getAttribute('data-step');
      only.disabled = true;
      only.textContent = '…';
      // 「跑这步」= 从这一步跑到这一步。单步与整跑是同一条指令的两种边界，
      // 不在前台再定义一套「下一步」语义（见 pipeline_runs.start）。
      post('/pipeline-runs/' + encodeURIComponent(runId) + '/start', { only_step: sid })
        .then(() => { note('已让「' + sid + '」单独跑一次'); restartLoop(); })
        .catch((err) => { note(err.message, true); only.disabled = false; only.textContent = '跑这步'; });
      return;
    }
    const li = e.target.closest('[data-step]');
    if (!li) return;
    const sid = li.getAttribute('data-step');
    if (!sid) return;
    expanded[sid] = !expanded[sid];
    if (lastRun) renderSteps(lastRun);
  }

  function readJson(field, fallback) {
    const box = el.gate.querySelector('[data-field="' + field + '"]');
    if (!box) return fallback;
    const text = box.value.trim();
    if (!text) return fallback;
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new Error('参数不是合法 JSON：检查引号与逗号');
    }
  }

  function readArtifactEdits(step) {
    const box = el.gate.querySelector('[data-field="artifacts"]');
    // 如果用户在可视化勾选卡里删减或改了单卡提示词，且没有直接改过原始 textarea，
    // 自动把勾选后的条目重拼回 tingyin-batch 代码块提交给下一步。
    if (gateState && gateState.batch && gateState.dirty && !(box && box.dataset.touched === '1')) {
      const picked = selectedBatchItems();
      if (!picked.length) throw new Error('至少勾选 1 项再继续');
      return { artifacts: { text: rebuildBatchText(gateState.fullText, gateState.batch, picked) } };
    }
    if (!box) return null;
    const text = box.value;
    if (!text.trim()) return null;
    const base = box.dataset.base != null ? box.dataset.base : '';
    if (text === base) return null;         // 没改就别覆盖产物
    return { artifacts: { text } };
  }

  function onGateClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    if (act === 'toggle-raw') {
      const box = el.gate.querySelector('[data-field="artifacts"]');
      if (box) {
        box.hidden = !box.hidden;
        btn.textContent = box.hidden ? '原文' : '收起原文';
        if (!box.hidden) box.focus();
      }
      return;
    }
    if (act === 'batch-all' || act === 'batch-inv') {
      if (!gateState || !gateState.batch) return;
      const cbs = el.gate.querySelectorAll('[data-bidx]');
      cbs.forEach((cb) => {
        cb.checked = act === 'batch-all' ? true : !cb.checked;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      });
      return;
    }
    if (act === 'gate-drop-draft') {
      if (!gateState || !gateState.batch) return;
      dropBatchDraftToCanvas(gateState.sid, selectedBatchItems(), gateState.name, btn);
      return;
    }
    if (act === 'gate-drop-media') {
      if (!gateState || !gateState.items.length) return;
      dropMediaItemsToCanvas(gateState.sid, gateState.items, gateState.name, gateState.kind, btn);
      return;
    }
    if (act === 'gate-drop-note') {
      if (!gateState) return;
      dropNoteToCanvas(gateState.sid, gateState.name, gateState.fullText || '', btn);
      return;
    }
    if (act === 'to-canvas') {
      onStepClick(e);
      return;
    }
    const step = (lastRun && lastRun.waiting_step) || null;
    if (!step) return;
    if (act === 'rerun') {
      send('/confirm', { step_id: step.id, action: 'rerun' });
      return;
    }
    if (act === 'keep') {
      send('/confirm', { step_id: step.id, action: 'keep' });
      return;
    }
    let edits = null;
    try {
      if (act === 'approve' || act === 'approve-hold') {
        // 「先别跑」也要带上改过的参数：否则用户改完点它，改动白改。
        const params = readJson('params', null);
        if (params && typeof params === 'object') edits = { params };
      } else if (act === 'approve-result') {
        edits = readArtifactEdits(step);
      }
    } catch (err) {
      note(err.message, true);
      return;
    }
    send('/confirm', {
      step_id: step.id,
      action: 'approve',
      auto_resume: act !== 'approve-hold',
      edits,
    });
  }

  function onFootClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    if (act === 'close') { close(); return; }
    if (act === 'pause') { send('/pause', {}); return; }
    if (act === 'resume') {
      // 两种「往前走」是两回事：`/resume` 是「从停下的地方继续」，后端只认
      // awaiting/paused；`/start` 才是「开始跑」。pending 的 run 还没开始过，
      // 走 resume 会被 409 顶回来 —— 而那颗按钮恰恰是面板自己渲染的「开跑」。
      if (!lastRun || lastRun.status === 'pending') {
        post('/pipeline-runs/' + encodeURIComponent(runId) + '/start', {})
          .then(() => restartLoop())
          .catch((err) => note(err.message, true));
        return;
      }
      send('/resume', {});
      return;
    }
    if (act === 'cancel') { send('/cancel', {}); return; }
    if (act === 'retry') {
      // 从断点重跑：交给 start 不带参数 —— 游标还停在失败那一步。
      post('/pipeline-runs/' + encodeURIComponent(runId) + '/start', {})
        .then(() => restartLoop())
        .catch((err) => note(err.message, true));
    }
  }

  function send(path, body) {
    return post('/pipeline-runs/' + encodeURIComponent(runId) + path, body)
      .then(() => restartLoop())
      .catch((err) => note(err.message, true));
  }

  /* 动作之后立刻再问一次：等 1.2 秒的长轮询会让「点了没反应」的感觉放大。
     `seq += 1` 不是为了重置状态，是为了让**正在飞的那次长轮询**作废 ——
     不作废的话它回来后又给自己排一个 timer，两个循环同时跑，请求翻倍。 */
  function restartLoop() {
    gateKey = '';
    seq += 1;
    clearTimeout(timer);
    loop(seq);
  }

  // ---------------------------------------------------------------- 对外

  window.__runPanel = {
    open,
    close,
    reopen,
    get runId() { return runId; },
    get visible() { return visible; },
    /* 供别处（AI 工具卡）判断「是不是已经在这个 run 上了」，避免重复清屏。 */
    watching(id) { return visible && String(id || '') === runId; },
  };

  injectCss();

  /* 画布 id 从哪来
   * ----------------
   * `window.__h3.state` 里**没有** `canvasId` 这个字段（之前那段恢复逻辑就是
   * 这么写的，所以永远拿不到 id、永远不显示 —— 顶栏条从来没出现过）。
   * 真实来源是 URL：`/h3/<id>`，旧链接用 `?id=`。画布对象加载完还有 `state.canvas.id`。
   * 按「URL → 已加载的画布对象」找，两者都没有就说明这页根本不在画布上。 */
  function canvasIdNow() {
    const m = location.pathname.match(/^\/h3\/([^/?#]+)\/?$/);
    if (m) return decodeURIComponent(m[1]);
    const q = location.search.match(/[?&]id=([^&?]+)/);
    if (q) return decodeURIComponent(q[1]);
    const st = window.__h3 && window.__h3.state;
    return String((st && st.canvas && st.canvas.id) || '');
  }

  /* 画布一打开就把顶栏条接上。
     `state.canvas` 要等画布 JSON 拉回来，所以先按 URL 挂、拿到 id 后再刷新一次
     —— 赌一次的结果就是「有时候有、有时候没有」。 */
  function restoreBadge(tries) {
    const cid = canvasIdNow();
    if (!cid) {
      if ((tries || 0) < 20) setTimeout(() => restoreBadge((tries || 0) + 1), 250);
      return;
    }
    buildDom();
    get('/pipeline-runs?canvas_id=' + encodeURIComponent(cid) + '&limit=1')
      .then((data) => {
        const run = (data.runs || [])[0];
        if (!run) return;
        runId = String(run.id);
        lastRun = run;
        paintBadge(run);
        emitAssistantNotice(run);
        if (run.status === 'running') scheduleBgPoll();
      })
      .catch(() => {});
  }

  document.addEventListener('DOMContentLoaded', () => restoreBadge(0));
  // defer 脚本执行时 DOMContentLoaded 可能已经过了。
  if (document.readyState !== 'loading') restoreBadge(0);
})();
