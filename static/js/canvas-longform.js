/* 长视频节点：画布上的编排前端。
 *
 * 后端（app/longform.py + routes_longform.py）负责真正的编排：分析 → 切盘 →
 * 逐段生成 → 对齐合并。这份补丁只做四件事，基线 h3-canvas.js 一行不动：
 *
 *   1. 节点卡：type=longform 的节点画成「长视频卡」——成片预览 + 逐段进度条；
 *   2. 面板：面板上显示分段账目（每段起止/状态/产物），「生成」按钮改走 job 提交；
 *   3. 轮询：job 运行期间 2s 拉一次状态，逐段进度实时回填节点；
 *   4. 断线接回：页面刷新后，节点上记着 job id 就能继续跟（服务端编排，关页面不断）；
 *      另外跟服务端 job 表对一次账（list_jobs 按 canvas_id+node_id），API 直提的
 *      job 也能认领回节点。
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
  function esc(s) { return window.TingyinDOM.esc(s); }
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

  /* 手动长视频默认建组（与导演台同步同口径：确定性组 id、组名
     「<标题> · 长视频」、只认领无组节点、手动解组 dismissed 后不
     重建）：实现只在 canvas-layout-tidy 的 ensureStudioGroups 一份，
     这里只在「长视频/段节点集合变了」时喊它一次——创建、粘贴、
     增量段（longformRef 指回本节点）出现都走这条，段只进自己组。 */
  var groupSig = '';
  function ensureGroups() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var ids = [];
    st.nodes.forEach(function (n) {
      if (isLongform(n)) {
        ids.push(n.id + ':' + String(n.name || n.prompt || '').slice(0, 24));
      }
      else if (n && n.longformRef && n.longformRef.node_id) {
        ids.push(n.id + '>' + n.longformRef.node_id);
      }
    });
    var sig = ids.join(',');
    if (sig === groupSig || !ids.length) return;
    if (!window.__ltidy || !window.__ltidy.ensureStudioGroups) return;
    groupSig = sig;
    try {
      window.__ltidy.ensureStudioGroups(st);
    } catch (e) { groupSig = ''; /* 排版/打开时还会补建 */ }
  }
  lf.ensureGroups = ensureGroups;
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
      .then(function (d) {
        if (d && d.recipe) {
          recipeCache = d.recipe;
          fillDefaultPrompts();
        }
      })
      .catch(function () { /* 离线/旧后端：planFor 走节点值兜底 */ });
  })();

  /* 新建节点预填提示词（2026-12-13 用户：「连提示词都没有」）：配方 default_prompt
     是这条长视频类型的成片说明，建卡就给底稿，用户在上面改——空框最劝退。
     只填「空的」且只填一次（写完 scheduleSave），绝不覆盖用户已写的词。 */
  function fillDefaultPrompts() {
    var dp = recipeCache && String(recipeCache.default_prompt || '').trim();
    if (!dp) return;
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var touched = false;
    st.nodes.forEach(function (n) {
      if (isLongform(n) && !String(n.prompt || '').trim()) {
        n.prompt = dp;
        touched = true;
      }
    });
    if (touched) saveSoon();
  }
  lf.fillDefaultPrompts = fillDefaultPrompts;

  /* ------------------------------------------------------------ 节点卡增强 */

  /* type=longform 的节点：把基线画不出的部分补上（基线 cardKind 会把它落成
   * 'image'/'video' 之一，这里在其 DOM 之上叠加进度层）。 */
  function decorateCard() {
    if (lf.off) return;
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    ensureGroups();
    st.nodes.forEach(function (n) {
      if (!isLongform(n)) return;
      /* 新建节点预填提示词：配方已缓存且节点还是空词时补底稿（幂等，只写空） */
      var dp = recipeCache && String(recipeCache.default_prompt || '').trim();
      if (dp && !String(n.prompt || '').trim()) {
        n.prompt = dp;
        if (h3() && h3().scheduleSave) h3().scheduleSave();
      }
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
    var refsHtml = refSlotsHtml(n);
    if (!segs.length) {
      return refsHtml + '<div class="lf-empty">还没有分段：接一条完整歌曲（≥10s）后点「生成分段预览」或直接生成。</div>';
    }
    return refsHtml + segRowsHtml(segs);
  }
  /* 参考图槽位说明（2026-12-13 用户要多参考体验）：整曲模板按「第 1 张=首帧主角，
     第 2/3 张=背景 / 服装 / 角色参考」取图，槽位顺序 = 连到节点上的先后。
     最多 3 张，多接的被截断——面板上写明白，别让用户以为都参上了。 */
  function refSlotsHtml(n) {
    var x = h3();
    var up = x && x.upstreamMedia ? x.upstreamMedia(n.id) : { images: [], audios: [] };
    var imgs = up.images || [];
    var rows = imgs.slice(0, 3).map(function (m, i) {
      var label = i === 0 ? '首帧主角' : (i === 1 ? '参考 2（背景/服装）' : '参考 3（角色/风格）');
      var thumb = m && m.url ? '<img src="' + esc(thumbUrlOf(m.url)) + '" alt="">' : '';
      return '<div class="lf-refslot"><span class="lf-slot-tag">' + label + '</span>' + thumb + '</div>';
    });
    var over = imgs.length > 3
      ? '<div class="lf-empty">还接了 ' + (imgs.length - 3) + ' 张图，超过 3 张的部分不会参与生成。</div>'
      : '';
    var audioN = (up.audios || []).length;
    var audioHint = audioN ? '' : '<div class="lf-empty">缺驱动音频：接一条完整歌曲（≥10s）。</div>';
    if (!rows.length && !over && !audioN) {
      return '<div class="lf-empty">把参考图（1–3 张，第 1 张是首帧）和音频连到节点上。</div>';
    }
    return '<div class="lf-refslots">' + rows.join('') + '</div>' + over + audioHint;
  }
  function thumbUrlOf(url) {
    try { return '/api/media-preview?url=' + encodeURIComponent(url) + '&w=96'; }
    catch (e) { return url; }
  }
  function segRowsHtml(segs) {
    return '<div class="lf-seglist">' + segRows(segs) + '</div>';
  }
  function segRows(segs) {
    var rows = segs.map(function (s) {
      var mark = { pending: '·', running: '◐', succeeded: '✓', failed: '✗' }[s.status] || '·';
      var cls = { succeeded: 'lf-ok', failed: 'lf-bad', running: 'lf-run' }[s.status] || '';
      return '<div class="lf-segrow ' + cls + '"><span class="lf-mark">' + mark + '</span>' +
        '<span class="lf-range">' + Number(s.start).toFixed(1) + '–' + Number(s.end).toFixed(1) + 's</span>' +
        '<span class="lf-dur">' + Number(s.duration || (s.end - s.start)).toFixed(1) + 's</span>' +
        '<span class="lf-st">' + esc(s.status || '') + '</span></div>';
    }).join('');
    return rows;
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

  function api(path, body, method) { return window.TingyinAPI.postJson(path, body, method); }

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

  /* 页面加载后：所有带 jobId 且非终态的节点自动接回轮询；再跟服务端 job 表
   * 对一次账——API 直提的 job、或节点上没记上 jobId 的，按 canvas_id+node_id
   * 找回（服务端 list_jobs 的 job_summary 本来就吐这两个字段）。 */
  var LF_TERMINAL = ['done', 'failed', 'cancelled'];
  function adoptJob(n, job) {
    applyJob(n, job);
    n.jobId = job.id;
    if (LF_TERMINAL.indexOf(String(job.status)) < 0) poll(n.id);
    saveSoon();
  }
  function reconcileJobs() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var canvasId = String((st.canvas && st.canvas.id) || window.CANVAS_ID || '');
    window.TingyinAPI.getNoStore('/api/longform/jobs?limit=50').then(function (d) {
      var jobs = (d && d.jobs) || [];
      var claimed = {};   /* nodeId -> true：清单按更新时间倒序，最新一条赢 */
      jobs.forEach(function (job) {
        if (!job || !job.id || claimed[job.node_id]) return;
        if (String(job.canvas_id || '') !== canvasId) return;
        var n = st.nodes.find(function (x) {
          return isLongform(x) && String(x.id) === String(job.node_id || '');
        });
        if (!n) return;
        claimed[n.id] = true;
        if (String(n.jobId || '') === String(job.id)) return;  /* 已对上：poll 覆盖 */
        adoptJob(n, job);
      });
    }).catch(function () { /* 服务不在：节点侧 reattach 已覆盖，静默 */ });
  }
  function reattach() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    st.nodes.forEach(function (n) {
      if (isLongform(n) && n.jobId &&
          LF_TERMINAL.indexOf(String(n.jobStatus)) < 0) {
        poll(n.id);
      }
    });
    reconcileJobs();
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

  /* ------------------------------------------------------------ 创建对话框
   * 2026-12-22 用户：创建长视频节点时增加提示词输入 + 是否 AI 辅助
   * （可选开关）；没配置 AI 时给快速配置入口，配完能回到创建流程。
   * 入口：双击新建菜单注入「长视频」一项（基线入口 2026-12-13 隐藏，
   * 这里在补丁层加回，不动基线）。AI 开 = 扩写整片提示词 + 拆逐段
   * 提示词存节点 segmentPrompts；关 = 原样使用。未配置不阻断手动创建。 */
  var createDlg = null, createAt = null, aiState = null, aiPoll = null;

  function worldAt(clientX, clientY) {
    var st = stateOf();
    var world = document.getElementById('world');
    var s = (st && st.view && st.view.s) || 1;
    var left = 0, top = 0;
    if (world) { var r = world.getBoundingClientRect(); left = r.left; top = r.top; }
    return { x: (clientX - left) / s, y: (clientY - top) / s };
  }

  function refreshAiState() {
    return window.TingyinAPI.getNoStore('/api/longform/ai-status')
      .then(function (d) { aiState = d || { configured: false }; })
      .catch(function () { aiState = { configured: false }; })
      .then(function () { paintAiRow(); return aiState; });
  }

  function paintAiRow() {
    if (!createDlg) return;
    var toggle = createDlg.querySelector('#lfAiToggle');
    var note = createDlg.querySelector('#lfAiNote');
    var quick = createDlg.querySelector('#lfAiQuick');
    var createBtn = createDlg.querySelector('#lfCreateBtn');
    if (!toggle || !note) return;
    var ok = !!(aiState && aiState.configured);
    toggle.disabled = !ok;
    if (!ok) toggle.checked = false;
    if (quick) quick.hidden = ok;
    note.textContent = ok
      ? '已配置：' + (aiState.agent_name || 'AI 助手') + ' · ' + (aiState.model || '')
      : '还没有配置 AI 助手，AI 辅助暂不可用；可先快速配置，或关掉开关手动创建。';
    note.className = 'lf-ai-note' + (ok ? ' lf-ok' : '');
    if (createBtn && !createBtn.disabled) {
      createBtn.textContent = toggle.checked ? 'AI 扩写并创建' : '创建长视频节点';
    }
  }

  function closeCreateDialog() {
    if (aiPoll) { clearInterval(aiPoll); aiPoll = null; }
    if (createDlg) { createDlg.remove(); createDlg = null; }
  }

  function openCreateDialog(at) {
    closeCreateDialog();
    createAt = at || (h3() && h3().boardCenter ? h3().boardCenter() : { x: 0, y: 0 });
    var dp = recipeCache && String(recipeCache.default_prompt || '').trim();
    createDlg = document.createElement('div');
    createDlg.className = 'lf-create-mask';
    createDlg.innerHTML =
      '<div class="lf-create-card" role="dialog" aria-label="创建长视频节点">' +
      '<div class="lf-create-head"><b>创建长视频节点</b>' +
      '<button type="button" class="lf-btn" data-lf-create="close">关闭</button></div>' +
      '<label class="lf-create-label">提示词</label>' +
      '<textarea id="lfCreatePrompt" rows="5" placeholder="一句话说清这条长视频：人物、场景、发生什么、什么风格…">'
      + esc(dp || '') + '</textarea>' +
      '<div class="lf-ai-row">' +
      '<label class="lf-ai-switch"><input type="checkbox" id="lfAiToggle"> AI 辅助扩写 / 拆分段</label>' +
      '<label class="lf-ai-segs">段数 <input type="number" id="lfAiSegs" value="6" min="1" max="24"></label>' +
      '<button type="button" class="lf-btn" id="lfAiQuick" data-lf-create="quick" hidden>快速配置 AI</button>' +
      '</div>' +
      '<div class="lf-ai-note" id="lfAiNote">正在检查 AI 配置…</div>' +
      '<div class="lf-create-err" id="lfCreateErr" hidden></div>' +
      '<div class="lf-create-foot">' +
      '<button type="button" class="lf-btn" data-lf-create="close">取消</button>' +
      '<button type="button" class="lf-btn lf-create-go" id="lfCreateBtn" data-lf-create="create">创建长视频节点</button>' +
      '</div></div>';
    document.body.appendChild(createDlg);
    var promptEl = createDlg.querySelector('#lfCreatePrompt');
    if (promptEl) { promptEl.focus(); promptEl.select(); }
    refreshAiState().then(function () {
      var t = createDlg && createDlg.querySelector('#lfAiToggle');
      if (t && aiState && aiState.configured) { t.checked = true; paintAiRow(); }
    });
    /* 快速配置在设置弹窗里完成（盖在对话框上层）：轮询配置状态，
       配完自动启用开关，对话框与已输入提示词原样保留。 */
    aiPoll = setInterval(function () {
      if (!createDlg) { clearInterval(aiPoll); aiPoll = null; return; }
      if (!(aiState && aiState.configured)) refreshAiState();
    }, 1500);
  }
  lf.openCreateDialog = openCreateDialog;
  lf.closeCreateDialog = closeCreateDialog;
  lf.aiState = function () { return aiState; };

  function createFromDialog() {
    if (!createDlg) return;
    var promptEl = createDlg.querySelector('#lfCreatePrompt');
    var toggle = createDlg.querySelector('#lfAiToggle');
    var segsEl = createDlg.querySelector('#lfAiSegs');
    var errEl = createDlg.querySelector('#lfCreateErr');
    var btn = createDlg.querySelector('#lfCreateBtn');
    var prompt = promptEl ? promptEl.value.trim() : '';
    var useAi = !!(toggle && toggle.checked && aiState && aiState.configured);
    var finish = function (finalPrompt, segmentPrompts) {
      var x = h3();
      if (!x || !x.addLongformNodeAt) { toast('长视频组件未加载', true); return; }
      var n = x.addLongformNodeAt(createAt.x, createAt.y);
      if (n) {
        n.prompt = finalPrompt;
        n.aiAssist = useAi;
        n.segmentPrompts = segmentPrompts || [];
        /* 默认建组：组名按提示词标题，整块排布/不混排走排版同一套 */
        ensureGroups();
        saveSoon();
        if (x.render) x.render();
      }
      closeCreateDialog();
      toast(useAi ? '已创建长视频节点（AI 已扩写拆段）' : '已创建长视频节点');
    };
    if (!useAi) { finish(prompt, []); return; }
    if (!prompt) {
      errEl.hidden = false;
      errEl.textContent = '先写一句提示词，AI 才能帮你扩写拆段；或关掉 AI 辅助直接创建。';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'AI 扩写中…';
    errEl.hidden = true;
    api('/api/longform/prompt-assist', {
      prompt: prompt, segments: Number(segsEl && segsEl.value) || 6
    }).then(function (d) {
      finish(String(d.prompt || prompt), d.segment_prompts || []);
    }).catch(function (e) {
      btn.disabled = false;
      paintAiRow();
      errEl.hidden = false;
      errEl.textContent = 'AI 扩写失败：' + e.message + '（可重试，或关掉 AI 辅助手动创建）';
      refreshAiState();
    });
  }

  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-lf-create]') : null;
    if (!btn) return;
    var act = btn.getAttribute('data-lf-create');
    if (act === 'close') closeCreateDialog();
    else if (act === 'create') createFromDialog();
    else if (act === 'quick') {
      /* 跳设置 → AI 助手快速配置；对话框留在下层，配完回来继续 */
      if (window.__settingsModal && window.__settingsModal.open) {
        window.__settingsModal.open('pipelines');
      } else {
        toast('设置弹窗未加载，请到 设置 → AI 助手 配置', true);
      }
    }
  });
  document.addEventListener('change', function (ev) {
    if (ev.target && ev.target.id === 'lfAiToggle') paintAiRow();
  });

  /* 双击新建菜单注入「长视频」入口（基线菜单无此项，补丁层追加） */
  function watchCreateMenu() {
    var paint = function () {
      var menu = document.querySelector('.h3-createmenu');
      if (!menu || menu.querySelector('[data-lf-menu]')) return;
      var btn = document.createElement('button');
      btn.setAttribute('data-lf-menu', '1');
      btn.innerHTML = '<span>长视频</span>';
      btn.addEventListener('click', function () {
        var r = menu.getBoundingClientRect();
        var at = worldAt(r.left, r.top);
        menu.hidden = true;
        openCreateDialog(at);
      });
      var videoBtn = menu.querySelector('[data-new="video"]');
      if (videoBtn && videoBtn.nextSibling) {
        menu.insertBefore(btn, videoBtn.nextSibling);
      } else {
        menu.appendChild(btn);
      }
    };
    new MutationObserver(paint).observe(document.body,
      { childList: true, subtree: true });
    paint();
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
      '.lf-st{margin-left:auto;opacity:.8}.lf-empty{font-size:12px;opacity:.6;padding:6px 2px}' +
      /* 参考图槽位（2026-12-13）：一眼看清哪张当首帧、哪张当背景参考 */
      '.lf-refslots{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}' +
      '.lf-refslot{display:flex;align-items:center;gap:6px;background:var(--panel-2,rgba(255,255,255,.05));' +
      'border:1px solid var(--line,rgba(255,255,255,.1));border-radius:8px;padding:4px 8px 4px 4px}' +
      '.lf-refslot img{width:44px;height:44px;object-fit:cover;border-radius:6px;display:block}' +
      '.lf-slot-tag{font-size:10.5px;opacity:.75;line-height:1.3}' +
      /* 创建对话框（z 低于设置弹窗 260：快速配置盖上来，配完回来） */
      '.lf-create-mask{position:fixed;inset:0;z-index:240;background:rgba(8,8,10,.55);' +
      'display:flex;align-items:center;justify-content:center;backdrop-filter:blur(3px)}' +
      '.lf-create-card{width:min(560px,94vw);background:#17181d;border:1px solid rgba(120,120,130,.35);' +
      'border-radius:14px;padding:18px;color:#e6e6ea;font:13px/1.5 system-ui,sans-serif;' +
      'box-shadow:0 24px 60px rgba(0,0,0,.6)}' +
      '.lf-create-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}' +
      '.lf-create-head b{font-size:15px}' +
      '.lf-create-label{display:block;font-size:12px;opacity:.75;margin-bottom:6px}' +
      '.lf-create-card textarea{width:100%;box-sizing:border-box;background:rgba(255,255,255,.05);' +
      'border:1px solid rgba(255,255,255,.14);border-radius:10px;color:inherit;padding:10px;' +
      'font:inherit;resize:vertical}' +
      '.lf-ai-row{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin:12px 0 6px}' +
      '.lf-ai-switch{display:flex;align-items:center;gap:6px;cursor:pointer}' +
      '.lf-ai-switch input{width:16px;height:16px;accent-color:#6f9dff}' +
      '.lf-ai-segs input{width:52px;background:rgba(255,255,255,.05);color:inherit;' +
      'border:1px solid rgba(255,255,255,.14);border-radius:6px;padding:2px 6px}' +
      '.lf-ai-note{font-size:12px;opacity:.7}' +
      '.lf-create-err{font-size:12px;color:#ff9c8c;margin-top:8px}' +
      '.lf-create-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}' +
      '.lf-create-go{border-color:#6f9dff;color:#6f9dff}';
    document.head.appendChild(css);
  }

  /* ------------------------------------------------------------ boot */

  function boot() {
    injectCss();
    watchPanel();
    watchCreateMenu();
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
