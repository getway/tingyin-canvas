/* MiniMax H3 本地准备 · 三步引导（选择能力 → 安装确认 → 开始安装）
 *
 * 独立组件，两个入口共用：
 *   window.__h3Setup.open({ app: 'builtin/h3-lossless' })   应用页 / 画布都能调
 *
 * 数据只有一份：GET /api/h3/setup（app/h3_setup.py）。权重缺且来源核对过 → 走
 * 已有的 /api/apps/dependencies/download；没有来源的只给放置路径，不猜地址。
 * 节点包不自动装（项目规则：不替用户装自定义节点），只给 ComfyUI Manager 指引。
 *
 * 样式运行时注入，版本戳走 window.__ASSET_V__（与 dependency-panel 同口径）。
 */
(function () {
  'use strict';

  var doc = document;
  var root = window;
  var API = '/api/h3/setup';
  var DL = '/api/apps/dependencies/download';

  var state = {
    report: null, app: '', step: 1,
    picked: {},          // weight.key → true，这一批要下载的
    jobs: {},            // weight.key → { id, percent, received, total, state }
    speed: {},           // weight.key → { last, at, bps }
    queue: [],           // 正在执行的 weight 列表
    index: 0, running: false, stopped: false, paused: false,
    chip: null, wrap: null, loading: false, finished: false
  };
  root.__h3Setup = state;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtSize(bytes) {
    var value = Number(bytes) || 0;
    if (!value) return '大小未知';
    if (value < 1024 * 1024) return Math.max(1, Math.round(value / 1024)) + ' KB';
    if (value < 1024 * 1024 * 1024) return (value / 1048576).toFixed(1) + ' MB';
    return (value / 1073741824).toFixed(2) + ' GB';
  }

  function fmtSpeed(bps) {
    if (!bps || !isFinite(bps)) return '';
    if (bps < 1024 * 1024) return Math.round(bps / 1024) + ' KB/s';
    return (bps / 1048576).toFixed(1) + ' MB/s';
  }

  function fmtEta(seconds) {
    if (!seconds || !isFinite(seconds) || seconds < 0) return '';
    var m = Math.round(seconds / 60);
    if (m < 1) return '不到 1 分钟';
    if (m < 60) return '约 ' + m + ' 分钟';
    return '约 ' + Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
  }

  function badge(kind, text) {
    return '<span class="hs-badge hs-' + kind + '">' + esc(text) + '</span>';
  }

  function stateBadge(row) {
    if (row.state === 'ready') return badge('ready', '已就绪');
    if (row.state === 'missing') return badge('missing', '缺失');
    return badge('info', '未检查');
  }

  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        var detail = data && data.detail;
        var message = typeof detail === 'string' ? detail
          : (detail && detail.message) || ('HTTP ' + res.status);
        var err = new Error(message);
        err.status = res.status;
        err.detail = detail;
        throw err;
      });
    });
  }

  /* ------------------------------------------------------------ 样式 */

  var cssLoaded = false;
  function ensureCss() {
    if (cssLoaded) return;
    cssLoaded = true;
    var v = root.__ASSET_V__ || '';
    var link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/css/h3-setup.css' + (v ? '?v=' + v : '');
    doc.head.appendChild(link);
  }

  /* ------------------------------------------------------------ 数据 */

  function load(app, all) {
    state.loading = true;
    if (app) state.app = app;
    /* all=true 取「五套能力都在」的全量清单：只有回到第 1 步挑用途时需要，
       否则按当前 app 过滤（确认页只列这套模板真正要的东西）。 */
    var url = API + ((all || !state.app) ? '' : '?app=' + encodeURIComponent(state.app));
    return api(url).then(function (report) {
      state.report = report;
      if (!state.app && report.capabilities && report.capabilities.length) {
        state.app = report.capabilities[0].app;
      }
      resetPicks();
      state.loading = false;
      return report;
    }).catch(function (err) {
      state.loading = false;
      throw err;
    });
  }

  function resetPicks() {
    state.picked = {};
    var rows = (state.report && state.report.weights) || [];
    rows.forEach(function (row) {
      if (row.state === 'missing' && row.url) state.picked[row.key] = true;
    });
  }

  function capability() {
    var list = (state.report && state.report.capabilities) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].app === state.app) return list[i];
    }
    return list[0] || null;
  }

  function pickedRows() {
    return ((state.report && state.report.weights) || []).filter(function (row) {
      return row.state === 'missing' && row.url && state.picked[row.key];
    });
  }

  function manualRows() {
    return ((state.report && state.report.weights) || []).filter(function (row) {
      return row.state === 'missing' && !row.url;
    });
  }

  /* ------------------------------------------------------------ 骨架 */

  function ensureModal() {
    if (state.wrap) return state.wrap;
    var wrap = doc.createElement('div');
    wrap.className = 'hs-mask';
    wrap.innerHTML =
      '<div class="hs-modal" role="dialog" aria-modal="true" aria-label="MiniMax H3 本地准备">' +
      '<div class="hs-head"><div class="hs-title">MiniMax H3 本地准备</div>' +
      '<div class="hs-sub" data-hs="sub"></div>' +
      '<button class="hs-x" data-hs="close" title="关闭（下载可在后台继续）">×</button></div>' +
      '<div class="hs-steps" data-hs="steps"></div>' +
      '<div class="hs-body" data-hs="body"></div>' +
      '<div class="hs-foot"><span class="hs-foot-note" data-hs="note"></span>' +
      '<span class="hs-foot-acts" data-hs="acts"></span></div>' +
      '</div>';
    doc.body.appendChild(wrap);
    state.wrap = wrap;
    wrap.addEventListener('click', onClick);
    return wrap;
  }

  function open(opts) {
    opts = opts || {};
    ensureCss();
    var wrap = ensureModal();
    wrap.hidden = false;
    if (state.chip) { state.chip.remove(); state.chip = null; }
    /* 从某台应用点进来：能力已定，直接进「安装确认」；从画布进来先选用途。
       显式传 app:'' 视为「看全部」，不沿用上一次的选中项。 */
    var explicit = Object.prototype.hasOwnProperty.call(opts, 'app');
    if (explicit) state.app = opts.app || '';
    state.step = state.running ? 3 : (state.app ? 2 : 1);
    state.stopped = false;
    /* 先置加载态再画：否则首次 render 时 report 还是空的，stepConfirm 会
       先闪一句「都已就绪，不需要安装」再被真实结果盖掉。 */
    state.loading = true;
    render();
    load(state.app).then(render).catch(function (err) {
      render();
      note('读取准备清单失败：' + err.message);
    });
    return state;
  }

  function close() {
    if (state.wrap) state.wrap.hidden = true;
    if (state.running) showChip();
  }

  function showChip() {
    if (state.chip) return;
    var chip = doc.createElement('button');
    chip.type = 'button';
    chip.className = 'hs-chip';
    chip.innerHTML = '<i></i><span>H3 准备中 · <b data-chip="pct">0%</b></span>';
    chip.addEventListener('click', function () {
      chip.remove();
      state.chip = null;
      if (state.wrap) state.wrap.hidden = false;
      render();
    });
    doc.body.appendChild(chip);
    state.chip = chip;
    updateChip();
  }

  function updateChip() {
    if (!state.chip) return;
    var el = state.chip.querySelector('[data-chip="pct"]');
    if (el) el.textContent = overall().percent + '%';
  }

  /* ------------------------------------------------------------ 渲染 */

  function render() {
    var wrap = state.wrap;
    if (!wrap || wrap.hidden) return;
    var sub = wrap.querySelector('[data-hs="sub"]');
    var cap = capability();
    sub.textContent = state.report
      ? (state.report.executor.state === 'online' ? '执行端在线' : '执行端未连接，节点状态标「未检查」')
      : '正在检查…';
    renderSteps(wrap);
    var body = wrap.querySelector('[data-hs="body"]');
    if (state.loading && !state.report) {
      body.innerHTML = '<div class="hs-empty">正在检查本机执行端与权重…</div>';
    } else if (state.step === 1) {
      body.innerHTML = stepCapabilities();
    } else if (state.step === 2) {
      body.innerHTML = stepConfirm();
    } else {
      body.innerHTML = stepInstall(cap);
    }
    renderFoot(cap);
    if (state.step === 3) refreshProgressDom();
  }

  function renderSteps(wrap) {
    var labels = ['选择能力', '安装确认', '开始安装'];
    var html = '';
    for (var i = 1; i <= 3; i++) {
      var cls = i < state.step ? 'done' : (i === state.step ? 'on' : '');
      html += '<div class="hs-step ' + cls + '"><i>' + (i < state.step ? '✓' : i) + '</i>' +
        '<span>' + labels[i - 1] + '</span></div>';
      if (i < 3) html += '<div class="hs-line' + (i < state.step ? ' done' : '') + '"></div>';
    }
    wrap.querySelector('[data-hs="steps"]').innerHTML = html;
  }

  function capState(row) {
    if (row.state === 'ready') return badge('ready', '已就绪');
    if (row.state === 'missing') return badge('missing', '缺 ' + (row.missing + row.nodes_missing) + ' 项');
    return badge('info', '未检查');
  }

  function stepCapabilities() {
    var caps = (state.report && state.report.capabilities) || [];
    if (!caps.length) return '<div class="hs-empty">这份清单里没有 H3 模板。</div>';
    var cards = caps.map(function (row) {
      var on = row.app === state.app;
      return '<button type="button" class="hs-cap' + (on ? ' on' : '') + '" data-cap="' + esc(row.app) + '">' +
        '<span class="hs-cap-top"><b>' + esc(row.title) + '</b>' + capState(row) + '</span>' +
        '<span class="hs-cap-desc">' + esc(row.desc) + '</span>' +
        '<span class="hs-cap-meta">权重 ' + row.weights + ' 份 · 节点 ' + row.nodes + ' 个' +
        (row.packages.length ? ' · 节点包 ' + row.packages.length + ' 个' : '') + '</span>' +
        '</button>';
    }).join('');
    var cap = capability();
    var summary = cap
      ? (cap.state === 'ready' ? '这套模板的权重与节点都在本机。'
        : cap.state === 'missing' ? '还缺 ' + (cap.missing + cap.nodes_missing) + ' 项，下一步只列缺的。'
          : '执行端未连接：先按本机目录核对，连上后再确认节点。')
      : '';
    return '<div class="hs-lead">选一套要用的能力 —— 五套模板共用同一批 H3 权重，' +
      '差的只是节点包与采样链。</div>' +
      '<div class="hs-caps">' + cards + '</div>' +
      '<div class="hs-hint">' + esc(summary) + '</div>';
  }

  function groupEnv() {
    var rows = (state.report && state.report.env) || [];
    return rows.map(function (row) {
      var st = row.id === 'comfy'
        ? (state.report.executor.state === 'online' ? 'ready' : 'missing') : 'info';
      return '<div class="hs-row"><span class="hs-dot ' + st + '"></span>' +
        '<span class="hs-row-main"><b>' + esc(row.title) + '</b>' +
        '<span class="hs-row-sub">' + esc(row.detail) + '</span></span>' +
        (st === 'ready' ? badge('ready', '在线') : (st === 'missing' ? badge('missing', '未连接') : '')) +
        '</div>';
    }).join('');
  }

  function groupPackages() {
    var pkgs = (state.report && state.report.packages) || [];
    if (!pkgs.length) return '';
    return pkgs.map(function (pkg) {
      return '<div class="hs-row"><span class="hs-dot info"></span>' +
        '<span class="hs-row-main"><b>' + esc(pkg.title) + '</b>' +
        '<span class="hs-row-sub">' + esc(pkg.hint || '') + '</span></span>' +
        (pkg.url ? '<a class="hs-link" href="' + esc(pkg.url) + '" target="_blank" rel="noopener">仓库</a>' : '') +
        '</div>';
    }).join('');
  }

  function groupNodes() {
    var rows = (state.report && state.report.nodes) || [];
    var missing = rows.filter(function (row) { return row.state === 'missing'; });
    var unknown = rows.filter(function (row) { return row.state === 'unknown'; });
    if (!rows.length) return '<div class="hs-empty">这套模板没有额外节点。</div>';
    if (!missing.length) {
      return '<div class="hs-hint">' + (unknown.length
        ? '执行端未连接，' + unknown.length + ' 个节点未检查。'
        : '模板用到的 ' + rows.length + ' 个节点都已安装。') + '</div>';
    }
    return missing.map(function (row) {
      return '<div class="hs-row"><span class="hs-dot missing"></span>' +
        '<span class="hs-row-main"><b>' + esc(row.class_type) + '</b>' +
        '<span class="hs-row-sub">' + (row.source
          ? '安装来源：' + esc(row.source) : '到 ComfyUI Manager 按类名搜索') + '</span></span>' +
        badge('missing', '缺节点') + '</div>';
    }).join('');
  }

  function groupWeights(interactive) {
    var rows = (state.report && state.report.weights) || [];
    if (!rows.length) return '<div class="hs-empty">这套模板没有权重要求。</div>';
    return rows.map(function (row) {
      var checkbox = '';
      if (interactive && row.state === 'missing' && row.url) {
        checkbox = '<label class="hs-check"><input type="checkbox" data-pick="' + esc(row.key) + '"' +
          (state.picked[row.key] ? ' checked' : '') + '><i></i></label>';
      } else {
        checkbox = '<span class="hs-check-ph"></span>';
      }
      var sub = row.state === 'ready'
        ? (row.found ? row.found : '已在执行端')
        : '放入 ' + (row.dir || 'models') + (row.size ? ' · ' + fmtSize(row.size) : '');
      var act = '';
      if (row.state === 'missing' && !row.url) {
        act = '<span class="hs-note">无公开来源，按路径自备</span>';
      }
      return '<div class="hs-row hs-w" data-w="' + esc(row.key) + '">' + checkbox +
        '<span class="hs-row-main"><b>' + esc(row.title) + '</b>' +
        '<span class="hs-row-sub">' + esc(row.file) + ' · ' + esc(sub) + '</span>' +
        (row.note ? '<span class="hs-row-note">' + esc(row.note) + '</span>' : '') + '</span>' +
        stateBadge(row) + act + '</div>';
    }).join('');
  }

  function stepConfirm() {
    if (!state.report) {
      return '<div class="hs-empty">' + (state.loading
        ? '正在检查本机执行端与权重…' : '清单没读到，点下方「重查」再试。') + '</div>';
    }
    var rows = pickedRows();
    var manual = manualRows();
    var bytes = rows.reduce(function (sum, row) { return sum + (Number(row.size) || 0); }, 0);
    var unknown = rows.some(function (row) { return !row.size; });
    var head = rows.length
      ? '将补齐 <b>' + rows.length + '</b> 项' + (bytes ? '，合计 <b>' + fmtSize(bytes) + '</b>' : '') +
        (unknown ? '（个别项大小未知）' : '') + '。下载会串行进行，可随时暂停。'
      : (manual.length
        ? '本机还缺 ' + manual.length + ' 项，但它们没有核对过的公开来源 —— 请在下一步按路径自备后「重查」。'
        : '这套模板需要的权重与节点都已就绪，不需要安装。');
    return '<div class="hs-banner' + (rows.length ? '' : ' ok') + '">' + head + '</div>' +
      '<div class="hs-group"><div class="hs-gtitle">执行环境</div>' + groupEnv() + '</div>' +
      '<div class="hs-group"><div class="hs-gtitle">节点包</div>' + groupPackages() +
      '<div class="hs-gtitle hs-gtitle-2">模板用到的节点</div>' + groupNodes() + '</div>' +
      '<div class="hs-group"><div class="hs-gtitle">模型权重</div>' + groupWeights(true) + '</div>' +
      '<div class="hs-group"><div class="hs-gtitle">工作流模板</div>' +
      '<div class="hs-row"><span class="hs-dot ready"></span><span class="hs-row-main"><b>' +
      esc((capability() || {}).title || '') + '</b><span class="hs-row-sub">随包提供，无需安装</span>' +
      '</span></div></div>';
  }

  function stepInstall() {
    if (state.finished) return finishedView();
    var rows = state.queue.length ? state.queue : pickedRows();
    var list = rows.map(function (row) {
      return '<div class="hs-row hs-i" data-i="' + esc(row.key) + '">' +
        '<span class="hs-dot" data-i-dot="' + esc(row.key) + '"></span>' +
        '<span class="hs-row-main"><b>' + esc(row.title) + '</b>' +
        '<span class="hs-row-sub" data-i-sub="' + esc(row.key) + '">等待中</span>' +
        '<span class="hs-bar"><i data-i-bar="' + esc(row.key) + '"></i></span></span>' +
        '<span class="hs-pct" data-i-pct="' + esc(row.key) + '">0%</span></div>';
    }).join('');
    var manual = manualRows();
    return '<div class="hs-total"><div class="hs-total-top"><b data-hs="pct">0%</b>' +
      '<span data-hs="totaltxt">准备开始…</span></div>' +
      '<div class="hs-total-bar"><i data-hs="totalbar"></i></div></div>' +
      '<div class="hs-group">' + (list || '<div class="hs-empty">没有要下载的项。</div>') + '</div>' +
      (manual.length ? '<div class="hs-warn">另有 ' + manual.length +
        ' 项没有公开来源，安装时不会替你下载：<br>' +
        manual.map(function (row) {
          return '· ' + esc(row.file) + ' → ' + esc(row.dir || 'models');
        }).join('<br>') + '</div>' : '');
  }

  function finishedView() {
    var cap = capability() || {};
    var rows = (state.report && state.report.weights) || [];
    var ready = rows.filter(function (row) { return row.state === 'ready'; });
    var left = rows.filter(function (row) { return row.state !== 'ready'; });
    return '<div class="hs-banner' + (left.length ? ' warn' : ' ok') + '">' +
      (state.stopped ? '已停止。' : '这一批处理完了。') +
      '『' + esc(cap.title || '') + '』' + (left.length
        ? '还有 ' + left.length + ' 项没就位 —— 补齐后点「重查」。'
        : '的权重与节点都已就绪，可以回画布生成。') + '</div>' +
      '<div class="hs-group"><div class="hs-gtitle">模型权重</div>' +
      (rows.length ? groupWeights(false) : '<div class="hs-empty">没有权重项。</div>') + '</div>' +
      (left.length ? '<div class="hs-warn">未就位：<br>' + left.map(function (row) {
        return '· ' + esc(row.file) + ' → ' + esc(row.dir || 'models');
      }).join('<br>') + '</div>' : '');
  }

  function renderFoot(cap) {
    var wrap = state.wrap;
    var acts = wrap.querySelector('[data-hs="acts"]');
    var note = wrap.querySelector('[data-hs="note"]');
    if (state.step === 1) {
      note.textContent = '权重先按 ComfyUI 的清单核对，再决定要不要下。';
      acts.innerHTML = '<button class="hs-btn" data-hs="close">取消</button>' +
        '<button class="hs-btn primary" data-hs="next">下一步：确认清单</button>';
    } else if (state.step === 2) {
      var rows = pickedRows();
      note.textContent = state.report && state.report.executor.state === 'online'
        ? '' : '执行端未连接：节点状态无法确认，可先安装权重。';
      var primary = rows.length
        ? '<button class="hs-btn primary" data-hs="install">开始安装</button>'
        : '<button class="hs-btn primary" data-hs="finish">完成</button>';
      acts.innerHTML = '<button class="hs-btn" data-hs="prev">上一步</button>' +
        '<button class="hs-btn" data-hs="recheck">重查</button>' + primary;
    } else if (state.finished) {
      note.textContent = '这一批已经处理完，可以回画布用了。';
      acts.innerHTML = '<button class="hs-btn" data-hs="recheck">重查</button>' +
        '<button class="hs-btn primary" data-hs="finish">完成</button>';
    } else {
      note.textContent = state.paused ? '已暂停：当前任务已取消，继续时会从断点接着下。' : '';
      acts.innerHTML = '<button class="hs-btn" data-hs="pause">' + (state.paused ? '继续' : '暂停') + '</button>' +
        '<button class="hs-btn" data-hs="stop">停止安装</button>' +
        '<button class="hs-btn" data-hs="bg">后台安装</button>' +
        '<button class="hs-btn primary" data-hs="finish">关闭</button>';
    }
  }

  /* ------------------------------------------------------------ 交互 */

  function onClick(ev) {
    var t = ev.target;
    if (t === state.wrap) { close(); return; }
    if (t.closest('[data-hs="close"]') || t.closest('[data-hs="finish"]')) { close(); return; }
    if (t.closest('[data-hs="x"]')) { close(); return; }

    var capBtn = t.closest('[data-cap]');
    if (capBtn) {
      var app = capBtn.getAttribute('data-cap');
      if (app !== state.app) {
        /* 只切选中项，不再拉一次：手上的全量清单已经够画这 5 张卡，
           真正按用途过滤发生在「下一步」，这样点一张卡不会把其他卡吞掉。 */
        state.app = app;
        render();
      }
      return;
    }

    var pick = t.closest('[data-pick]');
    if (pick) {
      var key = pick.getAttribute('data-pick');
      state.picked[key] = pick.checked;
      renderFoot(capability());
      return;
    }

    if (t.closest('[data-hs="next"]')) {
      state.step = 2;
      /* 从画布进来时手上是全量清单（5 张卡）：进确认页前按当前用途重拉一次，
         免得把别的模板的节点也算进来。 */
      var multi = ((state.report && state.report.capabilities) || []).length > 1;
      if (multi) { state.loading = true; render(); load(state.app).then(render); }
      else render();
      return;
    }
    if (t.closest('[data-hs="prev"]')) {
      state.step = 1;
      state.loading = true;
      render();
      load(state.app, true).then(render);
      return;
    }
    if (t.closest('[data-hs="recheck"]')) { recheck(); return; }
    if (t.closest('[data-hs="install"]')) { startInstall(); return; }
    if (t.closest('[data-hs="pause"]')) { togglePause(); return; }
    if (t.closest('[data-hs="stop"]')) { stopAll(); return; }
    if (t.closest('[data-hs="bg"]')) { close(); return; }
  }

  function recheck() {
    note('正在重新检查…');
    var app = state.app;
    load(app).then(function () {
      state.step = (state.running || state.finished) ? 3 : 2;
      render();
      note('已重新检查');
    }).catch(function (err) { note('重查失败：' + err.message); });
  }

  function note(text) {
    var el = state.wrap && state.wrap.querySelector('[data-hs="note"]');
    if (el) el.textContent = text || '';
  }

  /* ------------------------------------------------------------ 安装 */

  function startInstall() {
    var rows = pickedRows();
    state.queue = rows.slice();
    state.index = 0;
    state.stopped = false;
    state.paused = false;
    state.finished = false;
    state.running = rows.length > 0;
    state.step = 3;
    render();
    if (!rows.length) { finish(); return; }
    runNext();
  }

  function runNext() {
    if (state.stopped || state.paused) { updateFoot(); return; }
    if (state.index >= state.queue.length) { finish(); return; }
    var row = state.queue[state.index];
    var job = state.jobs[row.key];
    if (job && job.state === 'done') { state.index += 1; runNext(); return; }
    postDownload(row);
  }

  function postDownload(row) {
    setItemState(row.key, 'running', '准备下载…', 0);
    var dir = row.dir ? (row.dir + '/' + row.file) : row.file;
    api(DL, {
      method: 'POST',
      body: { file: row.file, role: row.role, url: row.url, dir: dir, sha256: '', on_conflict: 'skip' }
    }).then(function (job) {
      state.jobs[row.key] = {
        id: job.id, received: 0, total: job.total || row.size || 0,
        state: 'running', onConflict: false
      };
      state.speed[row.key] = { last: 0, at: Date.now(), bps: 0 };
      pollJob(row);
    }).catch(function (err) {
      if (err.status === 409) {
        state.jobs[row.key] = { state: 'conflict', error: err.message, onConflict: true };
        setItemState(row.key, 'conflict', '目标目录已有同名文件', 0,
          '<span class="hs-conflict">' +
          '<button class="hs-mini primary" data-conflict="overwrite" data-key="' + esc(row.key) + '">覆盖旧文件</button>' +
          '<button class="hs-mini" data-conflict="backup" data-key="' + esc(row.key) + '">旧文件改名备份</button>' +
          '<button class="hs-mini" data-conflict="skip" data-key="' + esc(row.key) + '">跳过</button></span>');
        return;
      }
      failItem(row, err.message);
    });
  }

  function setItemState(key, cls, text, percent, extra) {
    var wrap = state.wrap;
    if (!wrap) return;
    var dot = wrap.querySelector('[data-i-dot="' + key + '"]');
    if (dot) dot.className = 'hs-dot ' + (cls === 'running' ? 'info' : cls);
    var sub = wrap.querySelector('[data-i-sub="' + key + '"]');
    if (sub) sub.innerHTML = esc(text) + (extra || '');
    var bar = wrap.querySelector('[data-i-bar="' + key + '"]');
    if (bar) bar.style.width = (percent || 0) + '%';
    var pct = wrap.querySelector('[data-i-pct="' + key + '"]');
    if (pct) pct.textContent = (percent || 0) + '%';
  }

  function pollJob(row) {
    var job = state.jobs[row.key];
    if (!job || !job.id) return;
    setTimeout(function () {
      if (!job.id) return;
      api(DL + '/' + encodeURIComponent(job.id)).then(function (data) {
        var now = Date.now();
        var rate = state.speed[row.key] || { last: 0, at: now, bps: 0 };
        var delta = Number(data.received || 0) - Number(rate.last || 0);
        var dt = Math.max(0.2, (now - rate.at) / 1000);
        if (delta > 0) rate.bps = delta / dt;
        rate.last = Number(data.received || 0);
        rate.at = now;
        state.speed[row.key] = rate;
        job.received = Number(data.received || 0);
        job.total = Number(data.total || job.total || row.size || 0);
        job.percent = Number(data.percent || 0);
        if (data.state === 'done') {
          job.state = 'done';
          setItemState(row.key, 'ready', '已下载到 ' + (data.dest || ''),
            100, '<span class="hs-ok"> · 完成</span>');
          state.index += 1;
          updateOverall();
          runNext();
          return;
        }
        if (data.state === 'failed' || data.state === 'cancelled') {
          if (state.paused) {
            job.state = 'paused';
            setItemState(row.key, 'info', '已暂停', job.percent || 0);
            updateOverall();
            updateFoot();
            return;
          }
          failItem(row, data.error || (data.state === 'cancelled' ? '已取消' : '下载失败'));
          updateOverall();
          return;
        }
        var speed = fmtSpeed(rate.bps);
        setItemState(row.key, 'running',
          fmtSize(job.received) + ' / ' + (job.total ? fmtSize(job.total) : '大小未知') +
          (speed ? ' · ' + speed : ''), job.percent);
        updateOverall();
        pollJob(row);
      }).catch(function () {
        // 网络抖动：下一轮再查，别把一行误判成失败
        pollJob(row);
      });
    }, row.size > 1024 * 1024 * 1024 ? 800 : 500);
  }

  function failItem(row, message) {
    var job = state.jobs[row.key] || {};
    job.state = 'failed';
    state.jobs[row.key] = job;
    setItemState(row.key, 'missing', message || '下载失败', job.percent || 0,
      '<span class="hs-retry"><button class="hs-mini" data-retry="' + esc(row.key) + '">重试</button></span>');
    state.index += 1;
    updateFoot();
    runNext();
  }

  function togglePause() {
    if (state.finished) return;
    if (!state.paused) {
      state.paused = true;
      var row = state.queue[state.index];
      var job = row && state.jobs[row.key];
      if (job && job.id && job.state === 'running') {
        api(DL + '/' + encodeURIComponent(job.id) + '/cancel', { method: 'POST' })
          .catch(function () { /* 取消失败就让它在后台跑完，界面照旧 */ });
      }
    } else {
      state.paused = false;
      runNext();
    }
    render();
  }

  function stopAll() {
    state.stopped = true;
    state.running = false;
    var row = state.queue[state.index];
    var job = row && state.jobs[row.key];
    if (job && job.id && job.state === 'running') {
      api(DL + '/' + encodeURIComponent(job.id) + '/cancel', { method: 'POST' })
        .catch(function () { });
    }
    state.finished = true;
    render();
    note('已停止；已下载的部分文件保留，下次会从断点续传。');
  }

  function finish() {
    state.running = false;
    state.finished = true;
    if (state.chip) { state.chip.remove(); state.chip = null; }
    // 重新核对一次：下载完的文件应当变成「已就绪」，别让界面停在旧状态
    load(state.app).then(function () {
      state.step = 3;
      render();
    }).catch(function () { render(); });
  }

  function overall() {
    var rows = state.queue.length ? state.queue : pickedRows();
    var total = 0, done = 0, bytes = 0, got = 0;
    rows.forEach(function (row) {
      var job = state.jobs[row.key] || {};
      total += 1;
      bytes += Number(row.size || job.total || 0);
      if (job.state === 'done') { done += 1; got += Number(row.size || job.total || 0); return; }
      got += Math.min(Number(job.received || 0), Number(job.total || row.size || 0) || 0);
    });
    var percent;
    if (bytes > 0) percent = Math.min(100, Math.round(got * 100 / bytes));
    else percent = total ? Math.round(done * 100 / total) : 0;
    return { total: total, done: done, bytes: bytes, got: got, percent: percent };
  }

  function updateOverall() {
    var o = overall();
    var wrap = state.wrap;
    if (!wrap) return;
    var pct = wrap.querySelector('[data-hs="pct"]');
    if (pct) pct.textContent = o.percent + '%';
    var bar = wrap.querySelector('[data-hs="totalbar"]');
    if (bar) bar.style.width = o.percent + '%';
    var txt = wrap.querySelector('[data-hs="totaltxt"]');
    if (txt) {
      var speed = 0;
      Object.keys(state.speed).forEach(function (key) {
        var item = state.speed[key];
        var job = state.jobs[key];
        if (job && job.state === 'running') speed += Number(item.bps || 0);
      });
      var left = o.bytes && speed ? (o.bytes - o.got) / speed : 0;
      txt.textContent = (o.bytes
        ? fmtSize(o.got) + ' / ' + fmtSize(o.bytes) : (o.done + ' / ' + o.total + ' 项')) +
        (speed ? ' · ' + fmtSpeed(speed) : '') +
        (left ? ' · 剩余 ' + fmtEta(left) : '');
    }
    updateChip();
  }

  function updateFoot() { renderFoot(capability()); }

  function refreshProgressDom() { updateOverall(); }

  /* ------------------------------------------------------------ 后台继续 */

  doc.addEventListener('click', function (ev) {
    var retry = ev.target.closest && ev.target.closest('[data-retry]');
    if (retry) {
      var key = retry.getAttribute('data-retry');
      var row = null;
      state.queue.forEach(function (item) { if (item.key === key) row = item; });
      if (row) {
        state.index = Math.max(0, state.queue.indexOf(row));
        state.stopped = false; state.paused = false;
        runNext();
      }
      return;
    }
    var conflict = ev.target.closest && ev.target.closest('[data-conflict]');
    if (conflict) {
      var ckey = conflict.getAttribute('data-key');
      var mode = conflict.getAttribute('data-conflict');
      var target = null;
      state.queue.forEach(function (item) { if (item.key === ckey) target = item; });
      if (!target) return;
      if (mode === 'skip') {
        state.index += 1;
        runNext();
        return;
      }
      var dir = target.dir ? (target.dir + '/' + target.file) : target.file;
      api(DL, {
        method: 'POST',
        body: { file: target.file, role: target.role, url: target.url, dir: dir,
                sha256: '', on_conflict: mode }
      }).then(function (job) {
        state.jobs[target.key] = { id: job.id, received: 0, total: job.total || target.size || 0,
                                   state: 'running' };
        state.speed[target.key] = { last: 0, at: Date.now(), bps: 0 };
        pollJob(target);
      }).catch(function (err) { failItem(target, err.message); });
    }
  }, true);

  // 关闭弹层不停止下载：进度由轮询继续推进，后台小胶囊显示总体百分比
  root.__h3Setup.open = open;
  root.__h3Setup.close = close;
  root.__h3Setup.reload = function () { return load(state.app); };
})();
