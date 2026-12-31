/* job-dock.js —— 长任务进度卡（导入 / 导出 / 迁移 共用的唯一一份实现）
 *
 * 为什么要有它：
 *   1. 上传原来走 fetch，浏览器对 fetch 的上传**不给任何进度事件**，传一个 7GB 的
 *      画布包时页面安静几分钟，用户以为卡死了。这里走 XHR（`upload.onprogress`）。
 *   2. 任务在上传落盘之后才创建，刷新页面就看不到「正在传」。这里自己发
 *      `X-Job-Id`，服务端在收第一块字节前就把任务建好 → `/api/jobs/active` 能捡回来。
 *   3. 百分比原来按「包内条目数」算（639），一条 2GB 素材只走 0.16%。这里优先用
 *      字节（`done_bytes / total_bytes`），条目数只作副标题。
 *   4. 导出原来走 `location.href` 直开下载：打包在服务端跑，响应头回来之前页面
 *      一点反馈都没有。现在导出也是任务（`POST /api/exports`），这一张卡同时管
 *      「打包进度」和「打完下载」。
 *
 * 对外只有五件事，页面不用关心轮询与 DOM：
 *   JobDock.submit(url, form, opts)   上传 + 自动接管进度（导入）
 *   JobDock.exportPackage(params)     提交导出任务并接管进度（打包完自动下载）
 *   JobDock.watch(jobId, opts)        盯一条已在跑的任务（刷新后恢复用这个）
 *   JobDock.render(job, opts)         手动画一版（比如上传还没返回响应时）
 *   JobDock.hide()
 *
 * opts: { sources, onDone(job), onError(err), onHistory }；`onHistory` 给了才出「导入记录」。
 * 文案只在这一个字典里：stage 是服务端给的 key，未知就退回显示当前项名。
 */
(function () {
  'use strict';

  var STAGE = {
    upload: '上传', queue: '排队', scan: '读取压缩包', write: '写入素材',
    collect: '收集素材', pack: '打包素材',
    index: '重建索引', finalize: '收尾', restart: '准备重启'
  };
  var STATUS = {
    queued: '排队中', running: '进行中', succeeded: '已完成',
    partial: '部分完成', failed: '失败', cancelled: '已取消'
  };
  var KIND = { import: '导入', export: '导出', home_move: '数据目录迁移' };
  var TERMINAL = { succeeded: 1, partial: 1, failed: 1, cancelled: 1 };

  var current = null;          // 正在显示的任务（可能是上传期的本地对象）
  var timer = null;
  var abortFn = null;
  var hideTimer = null;

  function say(text, bad) {
    if (typeof window.toast === 'function') window.toast(text, !!bad);
  }

  /* ------------------------------------------------------------ 数字格式 */
  function bytes(value) {
    var n = Number(value || 0);
    if (!n) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    var digits = n >= 100 || i === 0 ? 0 : (n >= 10 ? 1 : 2);
    return n.toFixed(digits) + ' ' + units[i];
  }

  function duration(seconds) {
    var total = Math.round(Number(seconds || 0));
    if (!total) return '';
    if (total < 60) return total + ' 秒';
    if (total < 3600) {
      var m = Math.floor(total / 60);
      return m + ' 分 ' + (total % 60) + ' 秒';
    }
    return Math.floor(total / 3600) + ' 时 ' + Math.round((total % 3600) / 60) + ' 分';
  }

  function speed(value) {
    var n = Number(value || 0);
    return n > 0 ? bytes(n) + '/s' : '';
  }

  function percent(job) {
    if (job.status === 'succeeded' || job.status === 'partial') return 100;
    var total = Number(job.total_bytes || 0);
    var done = Number(job.done_bytes || 0);
    var pct;
    if (total > 0) pct = Math.round(done / total * 100);
    else if (Number(job.total || 0) > 0) pct = Math.round(Number(job.processed || 0) / job.total * 100);
    else pct = 0;
    /* 解包完还要写素材/重建索引：结束前不许报 100%，否则「100% 卡住」比没有进度更糟 */
    if (job.status === 'running' && pct >= 100) pct = 99;
    if (job.status === 'queued') pct = 0;
    return Math.max(0, Math.min(100, pct));
  }

  function titleOf(job) {
    var kind = KIND[job.kind] || '任务';
    var stage = STAGE[job.stage] || '';
    var status = STATUS[job.status] || job.status || '';
    if (!status) return kind;
    if (job.status === 'running' && stage) return kind + ' · ' + stage;
    return kind + ' · ' + status;
  }

  function metaOf(job) {
    var bits = [];
    var total = Number(job.total_bytes || 0);
    var done = Number(job.done_bytes || 0);
    if (total > 0) bits.push(bytes(done) + ' / ' + bytes(total));
    else if (done > 0) bits.push('已处理 ' + bytes(done));
    if (job.status === 'running' && Number(job.speed || 0) > 0) {
      bits.push(speed(job.speed));
      var eta = duration(job.eta);
      if (eta) bits.push('剩余 ' + eta);
    }
    if (Number(job.total || 0) > 0) bits.push((job.processed || 0) + '/' + job.total + ' 个文件');
    if (job.imported) bits.push('画布 ' + job.imported);
    if (job.canvases) bits.push('画布 ' + job.canvases);
    if (job.assets) bits.push('素材 ' + job.assets);
    if (job.failed) bits.push('失败 ' + job.failed);
    if (job.missing) { var mu=(job.missing_urls||job.missing_refs||[])[0]||''; bits.push('缺 ' + job.missing + ' 个素材' + (mu ? '（' + String(mu).split('/').pop().split('?')[0] + '，其余正常，详情见导入导出记录）' : '')); }
    if ((job.failed_assets||[]).length) bits.push('损坏跳过 ' + job.failed_assets.length + ' 个素材');
    if ((job.conflicts||[]).length) bits.push('冲突处理 ' + job.conflicts.length + ' 个');
    if ((job.warnings||[]).length) bits.push(job.warnings[0]);
    if (job.project) bits.push('→ 项目 ' + job.project);
    if (job.current) bits.push(job.current);
    if (job.status === 'cancelled' && job.imported) bits.push('已保留 ' + job.imported + ' 台画布');
    if (job.error) bits.push(job.error);
    return bits.join(' · ') || (job.sources || []).join('、');
  }

  /* ------------------------------------------------------------ DOM */
  function dock() {
    var el = document.getElementById('jobDock') || document.getElementById('importDock');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'jobDock';
    el.className = 'import-dock';
    el.hidden = true;
    document.body.appendChild(el);
    return el;
  }

  function ensure(el) {
    if (el.querySelector('.dock-head')) return;
    el.innerHTML = '<div class="dock-head"><b></b><span></span>'
      + '<button class="icon-btn" data-act="hide" title="隐藏进度（任务仍在后台继续）">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">'
      + '<path d="M6 6l12 12M18 6L6 18"/></svg></button></div>'
      + '<div class="dock-bar"><i></i></div><div class="dock-meta"></div>'
      + '<div class="dock-actions"></div>';
    el.addEventListener('click', function (event) {
      var btn = event.target.closest('[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      if (act === 'hide') { hide(); return; }
      if (act === 'cancel') { cancel(); return; }
      if (act === 'save') { save(current); return; }
      if (act === 'history' && current && current.onHistory) current.onHistory();
    });
  }

  function actions(el, job, opts) {
    var box = el.querySelector('.dock-actions');
    if (!box) return;
    var html = '';
    /* 导出打完了要让用户能「再点一次下载」：自动下载只发生一次，
       浏览器拦掉、或用户点了隐藏，都得有第二个人肉入口 */
    if (job.kind === 'export' && (job.status === 'succeeded' || job.status === 'partial') && job.id) {
      html += '<button class="btn" data-act="save">下载压缩包</button>';
    }
    if (job.can_cancel !== false && !TERMINAL[job.status]) {
      html += '<button class="btn ghost" data-act="cancel">取消</button>';
    }
    if (opts.onHistory) html += '<button class="btn ghost" data-act="history">导入导出记录</button>';
    if (box.innerHTML !== html) box.innerHTML = html;
  }

  /* 下载产物：走 /api/exports/{id}/download（FileResponse 流式，不整读进内存）。
     用 a.download 让浏览器自己接管——大文件不经过页面内存，下载进度在浏览器面板里。 */
  function save(job) {
    if (!job || !job.id) return;
    var a = document.createElement('a');
    a.href = '/api/exports/' + encodeURIComponent(job.id) + '/download';
    if (job.filename) a.download = job.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function render(job, opts) {
    opts = opts || {};
    if (!job) return;
    var el = dock();
    ensure(el);
    current = Object.assign({}, job, { onHistory: opts.onHistory });
    el.hidden = false;
    clearTimeout(hideTimer);
    el.classList.toggle('done', job.status === 'succeeded' || job.status === 'partial');
    el.classList.toggle('error', job.status === 'failed');
    el.classList.toggle('cancelled', job.status === 'cancelled');
    var pct = percent(job);
    el.querySelector('.dock-head b').textContent = titleOf(job);
    el.querySelector('.dock-head span').textContent = pct + '%';
    var bar = el.querySelector('.dock-bar i');
    bar.style.width = Math.max(pct, job.status === 'running' ? 4 : 0) + '%';
    el.querySelector('.dock-meta').textContent = metaOf(job);
    actions(el, job, opts);
  }

  function hide() {
    var el = dock();
    el.hidden = true;
    clearInterval(timer);
    timer = null;
    current = null;
  }

  function cancel() {
    if (abortFn) {                       // 上传阶段：直接掐 XHR
      try { abortFn(); } catch (e) { }
      abortFn = null;
      return;
    }
    if (!current || !current.id) return;
    var id = current.id;
    fetch('/api/jobs/' + encodeURIComponent(id) + '/cancel', { method: 'POST' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (data && data.job) render(data.job, { onHistory: current && current.onHistory });
        say('已请求取消，正在收尾…');
      })
      .catch(function () { say('取消失败：服务没响应', true); });
  }

  /* ------------------------------------------------------------ 轮询 */
  function poll(jobId, opts) {
    fetch('/api/jobs/' + encodeURIComponent(jobId), { cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data || !data.job) return;
        var job = data.job;
        render(job, opts);
        if (!TERMINAL[job.status]) return;
        clearInterval(timer);
        timer = null;
        if (typeof opts.onDone === 'function') opts.onDone(job);
        if (job.kind === 'export') {
          finishExport(job, opts);
          return;
        }
        if (job.status === 'failed') {
          say('导入失败：' + (job.error || '未知错误'), true);
        } else if (job.status === 'cancelled') {
          say('已取消' + (job.imported ? '，已保留 ' + job.imported + ' 台画布' : ''));
        } else {
          say('导入完成：' + (job.imported || 0) + ' 台画布'
            + (job.failed ? '，' + job.failed + ' 项失败' : '')
            + (job.assets ? '，' + job.assets + ' 个素材' : ''));
          /* 失败/取消不自动收——错误原因要留在屏幕上等用户读 */
          hideTimer = setTimeout(hide, 6000);
        }
      })
      .catch(function () { /* 一次拉不到不算失败：下一拍再试 */ });
  }

  /* 导出收尾：成功就把包给浏览器（用户点的就是「导出」，不该再点一次），
     失败/取消留着卡片让人读原因。`opts.noAutoSave` 给「只想再看进度」的场景。 */
  function finishExport(job, opts) {
    if (job.status === 'succeeded' || job.status === 'partial') {
      if (!opts.noAutoSave) save(job);
      say((job.status === 'partial' ? '导出部分完成（个别素材缺失/损坏已跳过）：' : '导出完成：') + (job.canvases || 0) + ' 台画布'
        + (job.assets ? '，' + job.assets + ' 个素材' : '')
        + (job.bytes ? '（' + bytes(job.bytes) + '）' : ''));
      hideTimer = setTimeout(hide, 10000);
      return;
    }
    if (job.status === 'cancelled') { say('已取消导出，没有生成压缩包'); return; }
    say('导出失败：' + (job.error || '未知错误'), true);
  }

  function track(jobId, opts) {
    opts = opts || {};
    clearInterval(timer);
    poll(jobId, opts);                  // 先立刻问一次：否则头 0.8 秒是空卡片
    timer = setInterval(function () { poll(jobId, opts); }, 800);
  }

  function watch(jobId, opts) {
    opts = opts || {};
    if (!jobId) return;
    current = Object.assign({ id: jobId, kind: 'import', status: 'queued',
                              current: '读取任务…' }, opts.seed || {},
                            { onHistory: opts.onHistory });
    render(current, opts);
    track(jobId, opts);
  }

  /* ------------------------------------------------------------ 上传 */
  function upload(url, form, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      if (opts.jobId) xhr.setRequestHeader('X-Job-Id', String(opts.jobId));
      xhr.upload.onprogress = function (event) {
        if (!event.lengthComputable) return;
        if (typeof opts.onProgress === 'function') opts.onProgress(event.loaded, event.total);
      };
      xhr.onload = function () {
        var data = null;
        try { data = xhr.responseText ? JSON.parse(xhr.responseText) : {}; }
        catch (e) { data = { detail: xhr.responseText }; }
        if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
        var detail = data && data.detail;
        var err = new Error(typeof detail === 'string' ? detail
          : (detail && detail.message) || ('HTTP ' + xhr.status));
        err.status = xhr.status;
        err.detail = detail;
        reject(err);
      };
      xhr.onerror = function () { reject(new Error('网络中断，上传没有完成')); };
      xhr.onabort = function () {
        var err = new Error('已取消上传');
        err.aborted = true;
        reject(err);
      };
      xhr.send(form);
      abortFn = function () { xhr.abort(); };
    });
  }

  function submit(url, form, opts) {
    opts = opts || {};
    var kind = opts.kind || 'import';
    var jobId = 'up_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    var sources = opts.sources || [];
    var total = Number(opts.size || 0);
    var last = 0;                      // 已经传上去多少：失败时别把进度显示成 0（撒谎）
    render({ id: jobId, kind: kind, status: 'running', stage: 'upload',
             done_bytes: 0, total_bytes: total, sources: sources, current: '接收文件',
             can_cancel: true }, opts);
    return upload(url, form, {
      jobId: jobId,
      onProgress: function (done, size) {
        last = done;
        render({ id: jobId, kind: kind, status: 'running', stage: 'upload',
                 done_bytes: done, total_bytes: size || total, sources: sources,
                 current: '接收文件', can_cancel: true }, opts);
      }
    }).then(function (data) {
      abortFn = null;
      if (data && data.job) {
        watch(data.job.id, Object.assign({ seed: data.job }, opts));
        return data.job;
      }
      throw new Error('服务端没有返回任务');
    }).catch(function (err) {
      abortFn = null;
      if (err && err.aborted) {
        render({ id: jobId, kind: kind, status: 'cancelled', stage: 'upload',
                 done_bytes: last, total_bytes: total, sources: sources,
                 error: '已取消上传，没有提交任务', can_cancel: false }, opts);
        return null;
      }
      render({ id: jobId, kind: kind, status: 'failed', stage: 'upload',
               done_bytes: last, total_bytes: total, sources: sources,
               error: err.message || '上传失败', can_cancel: false }, opts);
      if (typeof opts.onError === 'function') opts.onError(err);
      throw err;
    });
  }

  /* ------------------------------------------------------------ 导出 */
  /* 导出打包在服务端（见 `app/exports.py`），这里只提交 + 接管进度。
     params: {kind, project, canvas_ids, fallback, opts}
       fallback —— 旧进程没有 /api/exports 时跳的直链（`/api/export/all?...`）；
                   功能不能因为后端没重启就消失。
     失败会弹一条并抛给调用方。 */
  function exportPackage(params) {
    params = params || {};
    var body = { kind: params.kind || 'h3', project: params.project || '',
                 canvas_ids: params.canvas_ids || [] };
    return fetch('/api/exports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { detail: text }; }
        if (res.ok && data && data.job) return data;
        var detail = data && data.detail;
        var err = new Error(typeof detail === 'string' ? detail : ('HTTP ' + res.status));
        /* 旧进程：路由不存在（405 / 404 且 FastAPI 兜底文案）→ 交给直链 */
        err.noJobApi = res.status === 405
          || (res.status === 404 && (detail === 'Not Found' || detail === 'Method Not Allowed'));
        throw err;
      });
    }).then(function (data) {
      watch(data.job.id, Object.assign({ seed: data.job }, params.opts || {}));
      return data.job;
    }).catch(function (err) {
      if (err && err.noJobApi && params.fallback) {
        location.href = params.fallback;
        return null;
      }
      say('导出提交失败：' + (err && err.message ? err.message : '服务没响应'), true);
      throw err;
    });
  }

  window.JobDock = {
    submit: submit,
    exportPackage: exportPackage,
    watch: watch,
    render: render,
    save: save,
    hide: hide,
    label: function (job) { return titleOf(job || {}); },
    statusText: function (status) { return STATUS[status] || status; },
    kindText: function (kind) { return KIND[kind] || kind; },
    bytes: bytes,
    percent: percent
  };
})();
