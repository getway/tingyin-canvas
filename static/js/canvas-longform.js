/* 长视频节点：画布上的编排前端。
 *
 * 后端（app/longform.py + routes_longform.py）负责真正的编排：分析 → 切盘 →
 * 逐段生成 → 对齐合并。这份补丁只做四件事，基线 h3-canvas.js 一行不动：
 *
 *   1. 节点卡：type=longform 的节点画成「长视频卡」——成片预览 + 逐段进度条；
 *   2. 面板：面板上显示分段账目（每段起止/状态/产物），「生成」按钮改走 job 提交；
 *   3. 轮询：job 运行期间 2s 拉一次状态，逐段进度实时回填节点；
 *   4. 断线接回：页面刷新后，节点上记着 job id 就能继续跟（服务端编排，关页面不断）。
 *
 * 节点数据形状（存画布 JSON，刷新后还在）：
 *   { id, type: 'longform', prompt, audioUrl, imageUrls, targetSeconds,
 *     jobId, jobStatus, jobResult: {url, video_seconds, segments}, segments: [...] }
 *
 * 关掉：window.__longform.off = true。
 */
(function () {
  'use strict';

  var lf = { off: false };
  window.__longform = lf;

  function h3() { return window.__h3 || null; }
  function stateOf() { var x = h3(); return x && x.state ? x.state : null; }
  function nodeById(id) {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return null;
    return st.nodes.find(function (n) { return n && String(n.id) === String(id); }) || null;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toast(msg, bad) {
    var x = h3();
    if (x && x.toast) x.toast(msg, bad);
    else if (window.console && console.warn) console.warn('[longform] ' + msg);
  }
  function saveSoon() {
    var x = h3();
    if (x && x.scheduleSave) x.scheduleSave();
  }
  function saveNow() {
    var st = stateOf();
    if (st) { st.dirty = true; }
    if (h3() && h3().scheduleSave) h3().scheduleSave();
    /* renderPanel 在基线内部，runBtn 点击后基线自己会刷；这里只需要重绘节点 */
    if (h3() && h3().render) h3().render();
  }

  function isLongform(n) { return !!n && String(n.type) === 'longform'; }
  lf.isLongform = isLongform;
  /* 轮询/冒烟探针共用：把服务端 job 快照回填到节点（segments/成片池/状态） */
  lf.applyJob = applyJob;

  /* ------------------------------------------------------------ 配方声明 */

  /* 服务端配方（模板/段长/比例档位都在 workflows/_spec/longform_recipes.json），
     这里只缓存声明值给面板弹层用；拉不到就用节点自己的值兜底，不写死数值。 */
  var recipeCache = null;
  function planFor(n) {
    var r = recipeCache || {};
    return {
      target: Number(r.target_seconds || n.targetSeconds || 12),
      min: Number(r.target_seconds_min || 2),
      max: Number(r.target_seconds_max || 12),
      aspect: r.aspect_ratio || ''
    };
  }
  lf.planFor = planFor;
  (function loadRecipe() {
    fetch('/api/longform/recipe').then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && d.recipe) recipeCache = d.recipe; })
      .catch(function () { /* 离线/旧后端：planFor 走节点值兜底 */ });
  })();

  /* ------------------------------------------------------------ 节点卡增强 */

  /* type=longform 的节点：把基线画不出的部分补上（基线 cardKind 会把它落成
   * 'image'/'video' 之一，这里在其 DOM 之上叠加进度层）。 */
  function decorateCard() {
    if (lf.off) return;
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    st.nodes.forEach(function (n) {
      if (!isLongform(n)) return;
      var el = document.getElementById('n_' + n.id);
      if (!el) return;
      /* 卡片主体交给基线（有 result 时它按 video 卡画），这里只叠加：进度层 + 状态角标 */
      var old = el.querySelector('.lf-overlay');
      if (old) old.remove();
      var overlay = document.createElement('div');
      overlay.className = 'lf-overlay';
      var segs = Array.isArray(n.segments) ? n.segments : [];
      var done = segs.filter(function (s) { return s && s.status === 'succeeded'; }).length;
      var total = segs.length;
      var status = String(n.jobStatus || '');
      if (total && (status === 'running' || status === 'cutting' || status === 'analyzing' || status === 'merging')) {
        var pct = total ? Math.round(done / total * 100) : 0;
        var stageLabel = { analyzing: '分析音频', cutting: '切分驱动音',
                           running: '生成中 ' + done + '/' + total,
                           merging: '合并成片' }[status] || status;
        overlay.innerHTML =
          '<div class="lf-progress"><i style="width:' + pct + '%"></i></div>' +
          '<div class="lf-stage">' + esc(stageLabel) + '</div>';
      } else if (status === 'queued') {
        overlay.innerHTML = '<div class="lf-stage">排队中…</div>';
      } else if (status === 'failed') {
        overlay.innerHTML = '<div class="lf-stage lf-bad">失败 · 可续跑</div>';
      } else if (status === 'done' && n.jobResult && n.jobResult.video_seconds) {
        overlay.innerHTML = '<div class="lf-stage lf-ok">长片 ' +
          Number(n.jobResult.video_seconds).toFixed(1) + 's · ' + total + ' 段</div>';
      }
      if (overlay.innerHTML) {
        var card = el.querySelector('.h3-card') || el;
        card.appendChild(overlay);
      }
    });
  }

  /* ------------------------------------------------------------ 面板增强 */

  /* 面板（type=longform 时）：在提示词框下方插一块分段账目区。基线 renderPanel
   * 每次都重建面板工具条，这里用 MutationObserver 太重——直接在 renderPanel
   * 之后由 run 按钮与轮询触发重画。 */
  function panelSegsHtml(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    if (!segs.length) {
      return '<div class="lf-empty">还没有分段：接一条完整歌曲（≥10s）后点「生成分段预览」或直接生成。</div>';
    }
    var rows = segs.map(function (s) {
      var mark = { pending: '·', running: '◐', succeeded: '✓', failed: '✗' }[s.status] || '·';
      var cls = { succeeded: 'lf-ok', failed: 'lf-bad', running: 'lf-run' }[s.status] || '';
      return '<div class="lf-segrow ' + cls + '"><span class="lf-mark">' + mark + '</span>' +
        '<span class="lf-range">' + Number(s.start).toFixed(1) + '–' + Number(s.end).toFixed(1) + 's</span>' +
        '<span class="lf-dur">' + Number(s.duration || (s.end - s.start)).toFixed(1) + 's</span>' +
        '<span class="lf-st">' + esc(s.status || '') + '</span></div>';
    }).join('');
    return '<div class="lf-seglist">' + rows + '</div>';
  }

  function ensurePanelBlock(n) {
    var box = document.getElementById('promptBox');
    if (!box) return null;
    var host = document.getElementById('lfPanelBlock');
    if (!host) {
      host = document.createElement('div');
      host.id = 'lfPanelBlock';
      host.className = 'lf-panel-block';
      box.parentNode.insertBefore(host, box.nextSibling);
    }
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var status = String(n.jobStatus || '');
    var html = '';
    if (status === 'failed' && n.jobId) {
      html += '<button class="lf-btn lf-resume" data-lf="resume">从失败处续跑</button>';
    }
    if (status === 'running' || status === 'queued' || status === 'cutting' || status === 'analyzing' || status === 'merging') {
      html += '<button class="lf-btn lf-cancel" data-lf="cancel">取消任务</button>';
    }
    html += panelSegsHtml(n);
    host.innerHTML = html;
    return host;
  }

  function removePanelBlock() {
    var host = document.getElementById('lfPanelBlock');
    if (host) host.remove();
  }

  /* ------------------------------------------------------------ job 通道 */

  function api(path, body, method) {
    return fetch(path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (d) {
        throw new Error((d && d.detail) || ('HTTP ' + r.status));
      });
      return r.json();
    });
  }

  /* 收集节点的上游素材：音频取第一条，图片取全部（与 H3 refs 上限一致） */
  function collectInputs(n) {
    var x = h3();
    var up = x && x.upstreamMedia ? x.upstreamMedia(n.id)
      : { images: [], videos: [], audios: [] };
    return {
      audio: up.audios[0] ? up.audios[0].url : '',
      images: up.images.map(function (i) { return i.url; }).slice(0, 3)
    };
  }

  function submitJob(n) {
    var inputs = collectInputs(n);
    if (!inputs.audio) {
      toast('长视频需要一条完整歌曲：先接一条音频（≥10s）', true);
      return Promise.reject(new Error('no audio'));
    }
    var st = stateOf();
    var body = {
      title: (n.name || '长视频').slice(0, 60),
      canvas_id: st && st.canvas ? st.canvas.id : (window.CANVAS_ID || ''),
      node_id: n.id,
      channel_id: (h3() && h3().channelOf ? h3().channelOf(n) : '') || '',
      prompt: (h3() && h3().promptOf ? h3().promptOf(n) : n.prompt) || '',
      target_seconds: Number(n.targetSeconds || 12),
      audio: { url: inputs.audio },
      images: inputs.images.map(function (u) { return { url: u }; })
    };
    return api('/api/longform/jobs', body).then(function (d) {
      var job = d.job || {};
      n.jobId = job.id;
      n.jobStatus = job.status || 'queued';
      n.segments = [];
      toast('长视频任务已提交（服务端编排，关页面不断）');
      saveSoon();
      poll(n.id);
      return job;
    }).catch(function (e) {
      toast('长视频提交失败：' + e.message, true);
      throw e;
    });
  }

  function resumeJob(n) {
    if (!n.jobId) return Promise.resolve();
    return api('/api/longform/jobs/' + n.jobId + '/resume', {}).then(function (d) {
      n.jobStatus = (d.job && d.job.status) || 'queued';
      toast('续跑已启动');
      saveSoon();
      poll(n.id);
    }).catch(function (e) { toast('续跑失败：' + e.message, true); });
  }

  function cancelJob(n) {
    if (!n.jobId) return Promise.resolve();
    return api('/api/longform/jobs/' + n.jobId + '/cancel', {}).then(function () {
      toast('已请求取消');
    }).catch(function (e) { toast('取消失败：' + e.message, true); });
  }

  var polling = {};   /* nodeId -> true */

  function applyJob(n, job) {
    n.jobStatus = job.status || '';
    if (Array.isArray(job.segments)) {
      /* 服务端 segments 是账目事实：index/start/end/duration/status/produced_seconds */
      n.segments = job.segments.map(function (s) {
        return { index: s.index, start: s.start, end: s.end, duration: s.duration,
                 status: s.status, produced: s.produced_seconds || null };
      });
    }
    if (job.result) {
      var wasDone = n.jobResult && n.jobResult.url === job.result.url;
      n.jobResult = job.result;
      if (!wasDone && job.result.url) {
        /* 成片挂进节点的版本池：卡片直接能播（基线 video 卡逻辑） */
        if (!Array.isArray(n.images)) n.images = [];
        var exists = n.images.some(function (i) { return i && i.url === job.result.url; });
        if (!exists) {
          n.images.push({ url: job.result.url, kind: 'video', name: '长片 ' +
            Number(job.result.video_seconds || 0).toFixed(1) + 's',
            origin: 'longform', ts: Date.now() });
        }
        n.finalUrl = job.result.url;
      }
    }
    if (job.error) n.jobError = job.error;
  }

  function poll(nodeId) {
    var n = nodeById(nodeId);
    if (!n || !n.jobId || polling[nodeId]) return;
    polling[nodeId] = true;
    var tick = function () {
      var cur = nodeById(nodeId);
      if (!cur || !cur.jobId || lf.off) { polling[nodeId] = false; return; }
      api('/api/longform/jobs/' + cur.jobId).then(function (d) {
        var job = d.job || {};
        var before = JSON.stringify([cur.jobStatus, (cur.segments || []).map(function (s) { return s.status; })]);
        applyJob(cur, job);
        var after = JSON.stringify([cur.jobStatus, (cur.segments || []).map(function (s) { return s.status; })]);
        if (before !== after) saveSoon();
        /* 面板开着且就是这个节点：账目区实时重画 */
        var st = stateOf();
        if (st && st.panelId === nodeId) ensurePanelBlock(cur);
        decorateCard();
        if (h3() && h3().render) h3().render();
        var terminal = ['done', 'failed', 'cancelled'].indexOf(String(job.status)) >= 0;
        if (terminal) {
          polling[nodeId] = false;
          if (job.status === 'done') toast('长视频完成：' +
            Number((job.result && job.result.video_seconds) || 0).toFixed(1) + 's 成片');
          else if (job.status === 'failed') toast('长视频失败：' + (job.error || '未知'), true);
        } else {
          setTimeout(tick, 2000);
        }
      }).catch(function () {
        polling[nodeId] = false;   /* 网络/服务断了：停轮询，续跑或刷新页面可再接 */
      });
    };
    tick();
  }

  /* 页面加载后：所有带 jobId 且非终态的节点自动接回轮询 */
  function reattach() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    st.nodes.forEach(function (n) {
      if (isLongform(n) && n.jobId &&
          ['done', 'failed', 'cancelled'].indexOf(String(n.jobStatus)) < 0) {
        poll(n.id);
      }
    });
  }

  /* ------------------------------------------------------------ run 按钮接管 */

  /* 基线 runCurrent 对 type=longform 调 __longform.run(n)——这里就是那个入口。
   * job 在跑时按钮视为「查看进度」，不再重复提交。 */
  lf.run = function (n) {
    if (!isLongform(n)) return;
    if (n.jobId && ['running', 'queued', 'cutting', 'analyzing', 'merging']
        .indexOf(String(n.jobStatus)) >= 0) {
      toast('任务还在跑：' + (n.jobStatus || '') + '，面板里可取消');
      poll(n.id);
      return;
    }
    submitJob(n).then(function () {
      var st2 = stateOf();
      if (st2 && st2.panelId === n.id) ensurePanelBlock(n);
      decorateCard();
      if (h3() && h3().render) h3().render();
    });
  };

  /* 面板重绘后补账目区（renderPanel 是基线内部函数，这里挂 DOM 钩子） */
  var panelObserver = null;
  function watchPanel() {
    var panel = document.getElementById('panel');
    if (!panel || panelObserver) return;
    panelObserver = new MutationObserver(function () {
      if (lf.off) return;
      var st = stateOf();
      var n = st && st.panelId ? nodeById(st.panelId) : null;
      if (isLongform(n)) {
        var host = document.getElementById('lfPanelBlock');
        /* 只有内容真的缺/变才重建，避免打断输入焦点 */
        if (!host) ensurePanelBlock(n);
      } else {
        removePanelBlock();
      }
    });
    panelObserver.observe(panel, { childList: true, subtree: true });
  }

  /* ------------------------------------------------------------ 事件代理 */

  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-lf]') : null;
    if (!btn) return;
    var st = stateOf();
    var n = st && st.panelId ? nodeById(st.panelId) : null;
    if (!isLongform(n)) return;
    var act = btn.getAttribute('data-lf');
    if (act === 'resume') resumeJob(n);
    if (act === 'cancel') cancelJob(n);
  });

  /* ------------------------------------------------------------ 注入样式 */

  function injectCss() {
    if (document.getElementById('lf-style')) return;
    var css = document.createElement('style');
    css.id = 'lf-style';
    css.textContent =
      '.lf-overlay{position:absolute;left:0;right:0;bottom:0;padding:6px 10px;' +
      'background:linear-gradient(transparent,rgba(0,0,0,.55));border-radius:0 0 12px 12px;z-index:3}' +
      '.lf-progress{height:4px;border-radius:2px;background:rgba(255,255,255,.25);overflow:hidden}' +
      '.lf-progress i{display:block;height:100%;background:#6f9dff;border-radius:2px;transition:width .6s}' +
      '.lf-stage{font-size:12px;color:#fff;margin-top:4px;text-shadow:0 1px 2px rgba(0,0,0,.5)}' +
      '.lf-bad{color:#ff9c8c}.lf-ok{color:#7ddba9}.lf-run{color:#9cc0ff}' +
      '.lf-panel-block{margin:8px 0 4px}' +
      '.lf-btn{border:1px solid var(--line,rgba(255,255,255,.14));background:transparent;color:inherit;' +
      'border-radius:8px;padding:4px 12px;font-size:12px;cursor:pointer;margin-right:8px}' +
      '.lf-btn:hover{border-color:#6f9dff;color:#6f9dff}' +
      '.lf-seglist{max-height:180px;overflow:auto;border:1px solid var(--line,rgba(255,255,255,.1));' +
      'border-radius:8px;padding:4px 0}' +
      '.lf-segrow{display:flex;gap:10px;align-items:center;padding:3px 12px;font-size:12px;font-family:ui-monospace,monospace}' +
      '.lf-mark{width:14px;text-align:center}.lf-range{min-width:96px}.lf-dur{min-width:52px;opacity:.75}' +
      '.lf-st{margin-left:auto;opacity:.8}.lf-empty{font-size:12px;opacity:.6;padding:6px 2px}';
    document.head.appendChild(css);
  }

  /* ------------------------------------------------------------ boot */

  function boot() {
    injectCss();
    watchPanel();
    /* 基线 render 是内部轮换的，这里用节流观察 nodeLayer 变化来补卡片叠加层 */
    var layer = document.getElementById('nodeLayer');
    if (layer && !layer.dataset.lfWatch) {
      layer.dataset.lfWatch = '1';
      var mo = new MutationObserver(function () {
        if (lf.off) return;
        decorateCard();
      });
      mo.observe(layer, { childList: true, subtree: false });
    }
    /* 画布数据就绪后接回进行中的 job（基线 boot 异步，这里等 state 出现） */
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (lf.off || stateOf()) { clearInterval(timer); reattach(); }
      else if (tries > 40) clearInterval(timer);
    }, 250);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
