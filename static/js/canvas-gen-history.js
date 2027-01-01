/* canvas-gen-history.js —— 节点生成历史（大图预览 + 参数详情 + 多版本对比）
 *
 * 2026-11-12：用户口径「版本历史也参考这种思路：要有对比，也要有详情」。
 * 上游面板里的「生成历史」是一排小缩略图，dock 浮层只有文字行，都没有
 * 「这一版到底怎么生成的」。这里给两者一个统一落地页：
 *   左：大图/播放器 + 完成/生成中/失败统计 + 版本缩略图条（可多选对比）
 *   右：参数详情（编号 / 状态 / 模型 / 方式 / 比例 / 分辨率 / 时长 / 时间 / 类型）
 *       + 参考素材 + 这一版提示词（可复制）
 *   底：采纳到节点（= 设为最终版，画布显示与下游连线都换成它）
 *
 * 约束：
 *   R3  不改 h3-canvas.js / h3-canvas.css：入口挂 dock 的「版本」按钮与面板
 *       「生成历史」标题栏（DOM 注入），数据全从 __h3 已导出的钩子读；
 *   R2  只切「最终版」指针，不删任何版本、不动原图；
 *   R7  纯前端，无后端往返（缩略图走 /api/media-preview 的既有预览接口）。
 */
(function () {
  'use strict';

  var CSS_HREF = '/static/css/canvas-gen-history.css?v=' + (window.__ASSET_V__ || '');
  var VERSION = '2026.11.12.3';
  var mask = null;
  var resizeDrag = null;
  /* sound: mute（默认静音）/ all（全部出声）/ 某个 url（只听这一条）
     diff: 右侧换成「逐版提示词对比」；board: 放大成整屏对比
     size/pos: 用户拖出来的自定义宽高与左上角，board 时让位给整屏 CSS */
  var cur = { node: null, items: [], sel: 0, cmp: false, picks: {}, sound: 'mute', diff: false,
              board: false, size: null, pos: null };

  function h3api() { return window.__h3 || null; }
  function st() { var h = h3api(); return (h && h.state) || null; }
  function nodeOf(id) {
    var s = st();
    return s ? (s.nodes || []).find(function (x) { return x.id === id; }) || null : null;
  }
  function esc(s) { return window.TingyinDOM.esc(s); }

  /* UUIDv4：补回参考连线时一帧里可能连造十条，旧的 10 位随机撞了会让两条线共用一条 path */
  function uuid4() {
    var c = window.crypto || {};
    if (typeof c.randomUUID === 'function') return c.randomUUID().replace(/-/g, '');
    var b = new Uint8Array(16);
    if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return Array.from(b, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
  }
  function mediaUrl(it) {
    if (!it) return '';
    if (typeof it === 'string') return it;
    return it.url || it.path || it.src || '';
  }
  /* 版本池条目按 URL 认类型（素材节点往 images 池里装的可能是 mp4 / mp3）。
     查询串一把梭要认：上传素材卡是 /api/view?filename=xx.mp4&type=input，扩展名在参数里。 */
  function kindByUrl(u) {
    var raw = String(u || '');
    var path = raw.split('#')[0].split('?')[0].toLowerCase();
    var name = path;
    var m = /[?&](?:filename|file|name|path)=([^&#]*)/i.exec(raw);
    if (m && m[1]) { try { name = decodeURIComponent(m[1]).toLowerCase(); } catch (e) { name = m[1].toLowerCase(); } }
    var vid = /\.(mp4|webm|mov|m4v)$/, aud = /\.(mp3|wav|m4a|aac|ogg|flac)$/;
    if (vid.test(path) || vid.test(name)) return 'video';
    if (aud.test(path) || aud.test(name)) return 'audio';
    return 'image';
  }
  function thumb(url, w) {
    if (!url) return '';
    return /^\/assets\//.test(url) || /^\/api\/view(\b|$)/.test(url)
      ? '/api/media-preview?url=' + encodeURIComponent(url) + '&w=' + w : url;
  }
  function fmtTime(ts) {
    var t = Number(ts || 0);
    if (!t) return '—';
    var d = new Date(t);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { hour12: false });
  }
  function pad(n) { return String(n).padStart(2, '0'); }

  /* 这一版的生成用时（2026-11-26 用户：「包括版本都要有生成时间，方便预估」）：
     条目自带 runMs（语音）就用它，否则按产物 url 回查画布操作日志的 runMs
     （口径只有一份，实现在 canvas-node-time.js，挂在 window.__nt 上）。
     都没有就返回 0，界面上不写这一行 —— 老画布本来就没有这数据。 */
  function costOf(url, raw) {
    var ms = Number(raw || 0);
    if (ms > 0) return ms;
    var nt = window.__nt;
    if (!nt || !nt.runMsOf) return 0;
    try { return Number(nt.runMsOf(url) || 0) || 0; } catch (e) { return 0; }
  }

  function fmtCost(ms) {
    var v = Number(ms || 0);
    if (!(v > 0)) return '';
    var nt = window.__nt;
    if (nt && nt.fmtCost) {
      try { return nt.fmtCost(v) || ''; } catch (e) { /* 退回本地口径 */ }
    }
    var s = Math.max(1, Math.round(v / 1000));
    return s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + pad(s % 60) + 's';
  }

  /* ------------------------------- toast ------------------------------- */
  var toastEl = null;
  var toastTimer = 0;
  function toast(msg, bad) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'vh-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.className = 'vh-toast show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.className = 'vh-toast'; }, bad ? 3600 : 2200);
  }

  /* --------------------------- 节点 → 版本列表 --------------------------- */
  function kindOf(n) {
    if (!n) return '';
    if (n.type === 'minimax') return 'video';
    if (n.type === 'voice') return 'audio';
    if (n.type === 'image' || n.type === 'output') return 'image';
    return '';
  }

  function segOf(n) {
    if (!n || !Array.isArray(n.segments) || !n.segments.length) return null;
    return n.segments.find(function (x) { return x.id === n.selectedSegmentId; }) || n.segments[0];
  }

  /* 升序：老 → 新（v1 是最早那版），展示时倒过来 */
  function itemsOf(n) {
    var h = h3api();
    if (!n || !h) return [];
    var kind = kindOf(n);
    var items = [];
    if (kind === 'video') {
      var seg = segOf(n);
      var raw = seg && Array.isArray(seg.results)
        ? seg.results.filter(function (r) { return r && mediaUrl(r); }) : [];
      if (!raw.length && seg && mediaUrl(seg.result)) raw = [seg.result];
      var fin = seg ? mediaUrl(seg.result) : '';
      items = raw.slice().reverse().map(function (r, i) {
        /* 视频不写画布操作日志，runMs 只能从 seg.lastRunSecs 拿，而它只记最近一次
           —— 只补给最新那一版（raw 已 reverse，最新的在末尾 i === raw.length - 1），
           老版本留空，别拿别人的耗时顶上 */
        var cost = costOf(mediaUrl(r), r.runMs);
        if (!cost && i === raw.length - 1) cost = Number(seg && seg.lastRunSecs || 0) * 1000;
        return {
          url: mediaUrl(r), kind: 'video', ver: i + 1,
          prompt: String(r.prompt || ''), model: String(r.model || ''),
          seed: r.seed, ts: r.createdAt || r.ts || 0, name: r.name || '',
          dur: Number(r.duration || 0) || 0, final: mediaUrl(r) === fin,
          runMs: cost
        };
      });
      /* 老版本可能没带提示词（导入的那一版就没有）：按「那时的现场」→「节点最早的原稿」
         兜底，让每一版都能看到自己当时的提示词，而不是一片 —。 */
      items.forEach(function (it) {
        if (it.prompt) return;
        var pf = promptFor(n, it);
        it.prompt = pf.text;
        it.derived = pf.derived;
      });
      return items;
    }
    if (kind === 'audio') {
      var hist = (Array.isArray(n.history) ? n.history : []).filter(function (x) { return x && mediaUrl(x); });
      var curv = mediaUrl((Array.isArray(n.images) ? n.images : [])[0] || '');
      return hist.map(function (it, i) {
        return {
          url: mediaUrl(it), kind: 'audio', ver: i + 1,
          prompt: String(it.prompt || ''), model: '', seed: it.seed,
          ts: it.ts || 0, name: it.name || '语音', dur: 0, final: mediaUrl(it) === curv,
          runMs: costOf(mediaUrl(it), it.runMs)
        };
      });
    }
    if (kind !== 'image') return [];
    var vers = h.imageVersions ? (h.imageVersions(n) || []) : [];
    var finalUrl = h.finalImageUrl ? h.finalImageUrl(n) : (n.finalUrl || '');
    return vers.map(function (v, i) {
      return {
        /* 素材节点的版本池里可能是视频/音频（images 池是唯一真相）：
           按 URL 认类型，缩略图与播放器才不会把 mp4 当 <img> 渲染 */
        url: v.url, kind: kindByUrl(v.url), ver: i + 1,
        prompt: String(v.prompt || ''), model: String(v.model || ''),
        seed: v.seed, ts: v.ts || 0, name: v.name || '', dur: 0,
        final: v.url === finalUrl, runMs: costOf(v.url, v.runMs)
      };
    });
  }

  /* 这一版当时的提示词：版本自带 → 那一次开跑的现场 → 节点最早的原稿（导入版）。
     第三种只能是近似（导入时按版本存提示词这一环当时没有），所以标 derived 让界面说明白。 */
  function promptFor(n, it) {
    if (it && it.prompt) return { text: it.prompt, derived: false };
    var run = runFor(n, it && it.ts);
    if (run && run.prompt) return { text: run.prompt, derived: false };
    var api = window.__cpaHist;
    if (api && api.seed) api.seed(n);
    var hist = (api && api.list ? api.list(n.id) : []).filter(function (h) { return h && h.text; });
    return hist.length ? { text: hist[0].text, derived: true } : { text: '', derived: false };
  }

  /* ------------------- 生成中 / 失败：关联到真实任务 ------------------- */
  /* 任务号在上游自己的账本里（localStorage `h3.pending.<canvasId>`），进度在
     `state.running[id].progress`，失败原因在 `n.runError`——三处都是上游已写的数据，
     这里只读不写，刷新后（resumePendingTasks 接回）也照样有。 */
  function canvasIdOf() {
    try {
      var q = new URLSearchParams(location.search).get('id');
      if (q) return q;
      var m = location.pathname.match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function pendingOf(nodeId) {
    try {
      var raw = localStorage.getItem('h3.pending.' + (canvasIdOf() || 'none'));
      var map = raw ? JSON.parse(raw) : {};
      return (map && map[nodeId]) || null;
    } catch (e) { return null; }
  }

  /* 上游在任务结束后会清掉 pending 账本，失败条目就查不到任务号了。
     这里只缓存「这个节点最后一次跑过的任务」（任务号/提交时间/提示词），
     纯 UI 缓存，丢了最多显示 —，不影响任何生成逻辑。 */
  function cacheKey() { return 'h3.vh.lasttask.' + (canvasIdOf() || 'none'); }

  function recallTask(nodeId) {
    try {
      var map = JSON.parse(localStorage.getItem(cacheKey()) || '{}');
      return (map && map[nodeId]) || null;
    } catch (e) { return null; }
  }

  function rememberTask(nodeId, task) {
    if (!task || !task.taskId) return;
    try {
      var map = JSON.parse(localStorage.getItem(cacheKey()) || '{}');
      map[nodeId] = { taskId: task.taskId, startedAt: task.startedAt || 0, prompt: task.prompt || '' };
      localStorage.setItem(cacheKey(), JSON.stringify(map));
    } catch (e) { }
  }

  /* ------------------ 生成时的「现场」快照（采纳时用来还原） ------------------ */
  /* 上游只把产物和提示词写进版本池，素材连线、画幅、清晰度、时长都没按版本存。
     这里在「开始跑」的那一刻抄一份现场，采纳时才有东西可还原（纯 UI 缓存）。 */
  var RUNS_CAP = 20;

  function runsKey() { return 'h3.vh.runs.' + (canvasIdOf() || 'none'); }

  function loadRuns() {
    try { return JSON.parse(localStorage.getItem(runsKey()) || '{}') || {}; }
    catch (e) { return {}; }
  }

  function saveRuns(map) {
    try { localStorage.setItem(runsKey(), JSON.stringify(map)); } catch (e) { }
  }

  function upstreamIds(n) {
    var s = st();
    if (!s || !n) return [];
    return (s.connections || []).filter(function (c) { return c.to === n.id; })
      .map(function (c) { return c.from; });
  }

  function watchRuns() {
    var s = st();
    if (!s || !s.nodes) return;
    var map = loadRuns(), dirty = false;
    s.nodes.forEach(function (n) {
      var run = s.running && s.running[n.id];
      if (!run || !run.startedAt) return;
      var list = map[n.id] || (map[n.id] = []);
      var seen = list.some(function (r) { return r.startedAt === run.startedAt; });
      if (seen) return;
      var seg = segOf(n);
      list.push({
        startedAt: run.startedAt,
        prompt: String((seg && seg.prompt) || n.prompt || ''),
        aspectRatio: (seg && seg.aspectRatio) || n.aspectRatio || '',
        megapixels: Number((seg && seg.megapixels) || n.megapixels || 0) || 0,
        duration: Number((seg && seg.duration) || n.duration || 0) || 0,
        refs: upstreamIds(n)
      });
      if (list.length > RUNS_CAP) list.splice(0, list.length - RUNS_CAP);
      dirty = true;
    });
    if (dirty) saveRuns(map);
  }

  /* 按版本时间找那一次的现场：取「开始时间 ≤ 版本时间」里最新的那条 */
  function runFor(n, ts) {
    var list = (loadRuns()[n.id] || []).slice();
    if (!list.length) return null;
    list.sort(function (a, b) { return a.startedAt - b.startedAt; });
    var hit = null;
    list.forEach(function (r) { if (!ts || r.startedAt <= ts) hit = r; });
    return hit || list[list.length - 1];
  }

  /* 素材还原：按记录的连线重接（去掉现在进来的线，再按原顺序接回去） */
  function restoreRefs(n, run) {
    var s = st();
    if (!s || !run || !Array.isArray(run.refs)) return 0;
    var want = run.refs.filter(function (id) {
      return (s.nodes || []).some(function (x) { return x.id === id; });
    });
    var have = upstreamIds(n);
    if (want.join('|') === have.join('|')) return 0;
    s.connections = (s.connections || []).filter(function (c) { return c.to !== n.id; });
    want.forEach(function (from) {
      s.connections.push({
        id: 'conn_' + uuid4(),
        from: from,
        to: n.id
      });
    });
    return want.length;
  }

  /* ------------------- 固定种子：复用某一版的种子再生成 ------------------- */
  /* 与基线 11-gen.js 的 fixedSeedOf / pickSeed 同一口径：>0 固定、0/空随机。
     落点：视频写当前段 seg.seed（没建段时写 n.seed），图片 / 语音写 n.seed。
     为什么不在采纳时自动固定：采纳只是「显示这一版」，用户未必想让下次也跑同一颗；
     这里给两个显式动作 ——「固定此种子」（只设种子，接着自己改画质再生成）与
     「用此种子重跑」（设种子 + 立刻按当前参数跑，先改好清晰度再点就提高画质）。 */
  function seedTargetOf(n) {
    if (!n) return null;
    if (n.type === 'minimax') {
      var list = Array.isArray(n.segments) ? n.segments.filter(function (x) { return x && typeof x === 'object'; }) : [];
      if (!list.length) return null;
      return list.find(function (s) { return s.id === n.selectedSegmentId; }) || list[0];
    }
    if (n.type === 'voice' || n.type === 'image' || n.type === 'output') return n;
    return null;
  }

  function fixedSeedOfNode(n) {
    var t = seedTargetOf(n);
    var raw = t && t.seed != null && t.seed !== '' ? t.seed
      : (n && n.seed != null && n.seed !== '' ? n.seed : 0);
    var v = Number(raw);
    return isFinite(v) && v > 0 ? Math.floor(v) : 0;
  }

  function setFixedSeedOfNode(n, seed) {
    var v = Math.floor(Number(seed) || 0);
    if (!(v > 0)) return 0;
    var t = seedTargetOf(n);
    if (t) t.seed = v;
    else if (n) n.seed = v;
    return v;
  }

  function afterSeedChange(n) {
    var h = h3api();
    if (h && h.scheduleSave) h.scheduleSave();
    try {
      if (window.__nd && window.__nd.paintParams && window.__nd.host && window.__nd.host() === n.id) {
        window.__nd.paintParams(n);
      }
    } catch (e) { }
  }

  function fixSeedFor(n, seed, rerun) {
    if (!n) return;
    var v = setFixedSeedOfNode(n, seed);
    if (!v) { toast('种子无效', true); return; }
    afterSeedChange(n);
    if (cur.node === n) { cur.items = entriesOf(n); paint(); }
    if (!rerun) {
      toast('已固定种子 ' + v + '：改完清晰度 / 画质再点生成，画面更接近这一版');
      return;
    }
    toast('已固定种子 ' + v + '，按当前参数重新生成');
    close();
    var h = h3api();
    if (h && typeof h.runCurrent === 'function' && h.state) {
      h.state.panelId = n.id;
      Promise.resolve().then(function () { h.runCurrent(); });
      return;
    }
    var btn = document.querySelector('.nd-dock [data-nd="run"]') || document.getElementById('runBtn');
    if (btn) btn.click();
  }

  /* 把一版的提示词/参数/素材写回节点，返回还原了什么，供 toast 说清楚 */
  function restoreFor(n, it) {
    var kind = kindOf(n);
    var run = runFor(n, it.ts);
    var seg = kind === 'video' ? segOf(n) : null;
    var did = { prompt: false, params: false, refs: 0 };
    var prompt = it.prompt || (run && run.prompt) || '';
    if (prompt) {
      if (seg) { if (seg.prompt !== prompt) { seg.prompt = prompt; did.prompt = true; } }
      else if (n.prompt !== prompt) { n.prompt = prompt; did.prompt = true; }
    }
    if (seg) {
      if (it.duration && Number(seg.duration) !== Number(it.duration)) {
        seg.duration = Number(it.duration);
        did.params = true;
      }
      if (run) {
        if (run.duration && Number(seg.duration) !== Number(run.duration)) {
          seg.duration = Number(run.duration);
          did.params = true;
        }
        if (run.aspectRatio && seg.aspectRatio !== run.aspectRatio) {
          seg.aspectRatio = run.aspectRatio;
          did.params = true;
        }
        if (run.megapixels && Number(seg.megapixels) !== Number(run.megapixels)) {
          seg.megapixels = run.megapixels;
          did.params = true;
        }
      }
      if (it.seed != null && seg.lastSeed !== it.seed) { seg.lastSeed = it.seed; did.params = true; }
    }
    did.refs = restoreRefs(n, run);
    return { run: !!run, did: did };
  }

  /* 卡面归上游 renderNodes 管（render 没导出）：给节点一次真实点击，
     上游走完整的 render + 面板刷新，之后把面板收掉——dock 换版也是这么做的。 */
  function forceCardRefresh(n) {
    var el = document.getElementById('n_' + n.id);
    if (el) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    var h = h3api();
    if (h && h.renderWires) { try { h.renderWires(); } catch (e) { } }
    if (h && h.scheduleSave) h.scheduleSave();
  }

  function fmtClock(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    return Math.floor(s / 60) + ':' + pad(s % 60);
  }

  function runUsed(entry) {
    var p = entry.progress || null;
    if (p && Number(p.elapsed) > 0) return Number(p.elapsed);
    return Math.max(0, (Date.now() - Number(entry.startedAt || 0)) / 1000);
  }

  function runStatusOf(entry) {
    var p = entry.progress || null;
    if (p && p.state === 'queued') {
      return p.queue_position > 0 ? '排队第 ' + p.queue_position + ' 位' : '排队中';
    }
    if (p && p.offline) return '已提交（ComfyUI 无响应）';
    return '生成中 ' + Math.round(runUsed(entry)) + 's';
  }

  /* 上游没给百分比：有历史时长才画确定进度，否则画「不确定」条纹，
     不编一个假 34% 骗人 */
  function runEstimate() {
    var seg = cur.node ? segOf(cur.node) : null;
    return Number((seg && seg.lastRunSecs) || 0);
  }

  function runIndet(entry) {
    var p = entry.progress || null;
    if (p && (p.state === 'queued' || p.state === 'finished')) return false;
    return !(p && p.state === 'running' && runEstimate() > 0);
  }

  function runWidth(entry) {
    var p = entry.progress || null;
    if (p && p.state === 'queued') return '6%';
    if (p && p.state === 'finished') return '100%';
    var est = runEstimate();
    if (p && p.state === 'running' && est > 0) {
      return Math.min(98, (Number(p.elapsed) || 0) / est * 100) + '%';
    }
    return '100%';
  }

  /* 运行态条目只追加在版本列表末尾（= 最新），不占 vN 编号、不参与「采纳」 */
  function runtimeOf(n) {
    var s = st();
    var out = [];
    if (!n || !s) return out;
    var pend = pendingOf(n.id) || {};
    var cached = recallTask(n.id) || {};
    var run = s.running && s.running[n.id];
    if (run) {
      var entry = {
        runtime: 'running', kind: kindOf(n), url: '', ver: 0,
        taskId: pend.taskId || cached.taskId || '',
        prompt: String(pend.prompt || cached.prompt || ''), seed: pend.seed,
        ts: Number(pend.startedAt || run.startedAt || cached.startedAt || 0),
        startedAt: Number(run.startedAt || 0), progress: run.progress || null
      };
      rememberTask(n.id, { taskId: entry.taskId, startedAt: entry.ts, prompt: entry.prompt });
      out.push(entry);
      return out;
    }
    if (n.runError) {
      out.push({
        runtime: 'failed', kind: kindOf(n), url: '', ver: 0,
        taskId: pend.taskId || cached.taskId || '',
        prompt: String(pend.prompt || cached.prompt || ''), seed: pend.seed,
        ts: Number(pend.startedAt || cached.startedAt || 0), error: String(n.runError)
      });
    }
    return out;
  }

  function entriesOf(n) {
    return itemsOf(n).concat(runtimeOf(n));
  }

  function keyOf(it) {
    if (!it) return '';
    return it.runtime ? 'rt:' + it.runtime : (it.url || '');
  }

  /* 参考素材：上游连进来的节点，每个只取「最终版」一张（与生成口径一致） */
  function refsOf(n) {
    var s = st(), h = h3api();
    if (!s || !n) return [];
    var out = [];
    (s.connections || []).forEach(function (c) {
      if (c.to !== n.id) return;
      var src = (s.nodes || []).find(function (x) { return x.id === c.from; });
      if (!src) return;
      if (src.type === 'image' || src.type === 'output') {
        var u = h && h.finalImageUrl ? h.finalImageUrl(src) : (src.finalUrl || '');
        if (u) out.push({ url: u, kind: 'image', name: src.id });
        return;
      }
      if (src.type === 'minimax') {
        var seg = segOf(src);
        var vu = seg ? mediaUrl(seg.result) : '';
        if (vu) out.push({ url: vu, kind: 'video', name: src.id });
        return;
      }
      var own = mediaUrl((Array.isArray(src.images) ? src.images : [])[0] || '');
      if (own) out.push({ url: own, kind: 'audio', name: src.id });
    });
    return out;
  }

  function aspOf(n) {
    var seg = kindOf(n) === 'video' ? segOf(n) : null;
    return (seg && seg.aspectRatio) || n.aspectRatio || '';
  }

  function ratioText(w, h) {
    if (!w || !h) return '';
    var a = w, b = h;
    while (b) { var t = a % b; a = b; b = t; }
    return (w / a) + ':' + (h / a);
  }

  /* 方式：编辑模型 / 有参考素材 决定「文生 / 图生 / 编辑」 */
  function modeOf(n, kind) {
    var refs = refsOf(n);
    if (n && n.nodeKind === 'asset') return '素材版本';
    if (kind === 'audio') return '语音合成';
    if (kind === 'video') return refs.length ? '图文参考' : '文生视频';
    var model = String(n.imageModel || '').toLowerCase();
    if (/edit|qwen/.test(model)) return '图片编辑';
    return refs.length ? '图生图' : '文生图';
  }

  function modelText(n, it) {
    if (it && it.model) return it.model;
    if (n.imageModel) return n.imageModel;
    if (n.model) return n.model;
    return kindOf(n) === 'video' ? 'H3 引擎' : '—';
  }

  function workflowText(n) {
    if (!n.workflow) return '';
    return String(n.workflow).split('/').pop().replace(/\.json$/i, '');
  }

  function titleOf(n) {
    if (!n) return '';
    return n.name || n.id;
  }

  /* ------------------------------ 渲染：外壳 ------------------------------ */
  function shellHtml() {
    return '<div class="vh-card" role="dialog" aria-modal="true" aria-label="节点生成历史">'
      + '<div class="vh-head"><b>节点生成历史</b><em></em><span class="vh-grow"></span>'
      + '<button class="vh-x" data-vh-close aria-label="关闭">✕</button></div>'
      + '<div class="vh-body"><div class="vh-left">'
      + '<div class="vh-stage"></div>'
      + '<div class="vh-stats"></div>'
      + '<div class="vh-strip"><div class="vh-strip-head"></div><div class="vh-thumbs"></div></div>'
      + '</div><div class="vh-right"><div class="vh-right-title">参数详情</div>'
      + '<div class="vh-scroll"></div></div></div>'
      + '<div class="vh-foot"><span class="vh-foot-note"></span>'
      + '<button class="vh-del-btn" data-vh-del-cur hidden>删除此版</button>'
      + '<button class="vh-primary" data-vh-adopt></button></div>'
      + '<div class="vh-resize" data-vh-resize title="拖动调整窗口大小" aria-hidden="true"></div>'
      + '</div>';
  }

  function ensureDom() {
    if (mask) return;
    mask = document.createElement('div');
    mask.className = 'vh-mask';
    mask.hidden = true;
    mask.innerHTML = shellHtml();
    document.body.appendChild(mask);
    mask.addEventListener('click', onCardClick);
    mask.addEventListener('change', onCardChange);
    mask.addEventListener('keydown', onThumbKey);
    mask.addEventListener('mousedown', onResizeDown);
    mask.addEventListener('dblclick', onResizeDbl);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', clampSizeToViewport);
  }

  /* ------------------------------ 渲染：舞台 ------------------------------ */
  function mediaHtml(it, opts) {
    opts = opts || {};
    if (!it || !it.url) return '<div class="vh-thumb-ico">空</div>';
    if (it.kind === 'video') {
      return '<video src="' + esc(it.url) + '" controls playsinline preload="metadata"'
        + (opts.muted ? ' muted' : '') + '></video>';
    }
    if (it.kind === 'audio') return '<audio src="' + esc(it.url) + '" controls preload="metadata"></audio>';
    return '<img src="' + esc(it.url) + '" alt="">';
  }

  /* 生成中 / 失败：这条没有产物可放，位置留给任务本身（进度、任务号、失败原因） */
  function runCardHtml(it) {
    if (it.runtime === 'failed') {
      return '<div class="vh-run bad"><b>生成失败</b>'
        + '<pre>' + esc(it.error || '未知原因') + '</pre>'
        + '<div class="vh-run-note">修好提示词或参数后重新生成；失败这一次不会进版本池。</div></div>';
    }
    return '<div class="vh-run"><b data-vh-run-text>' + esc(runStatusOf(it)) + '</b>'
      + '<div class="vh-run-bar"><i data-vh-run-bar class="' + (runIndet(it) ? 'indet' : '')
      + '" style="width:' + runWidth(it) + '"></i></div>'
      + '<div class="vh-run-note">任务 ' + esc(it.taskId || '无任务号（刷新前提交的）')
      + ' · 提交于 ' + esc(fmtTime(it.ts)) + '</div></div>';
  }

  function stageHtml() {
    if (!cur.cmp) {
      var it = cur.items[cur.sel];
      var nav = cur.items.length > 1
        ? '<button class="vh-nav" data-vh-dir="prev"' + (cur.sel <= 0 ? ' disabled' : '') + '>‹</button>'
        + '<button class="vh-nav" data-vh-dir="next"' + (cur.sel >= cur.items.length - 1 ? ' disabled' : '') + '>›</button>'
        : '';
      return (it && it.runtime ? runCardHtml(it) : mediaHtml(it)) + nav;
    }
    var picks = pickedItems();
    if (picks.length < 2) return '<div class="vh-thumb-ico">勾选 2 个以上版本开始对比</div>';
    var cols = Math.min(4, picks.length);
    return '<div class="vh-grid" style="--vh-cols:' + cols + '">' + picks.map(function (it) {
      var solo = it.kind === 'video'
        ? '<button data-vh-solo="' + esc(it.url) + '" title="只听这一版的声音">🔊</button>' : '';
      return '<div class="vh-cell' + (it.url === (cur.items[cur.sel] || {}).url ? ' on' : '') + '">'
        + '<div class="vh-cell-body" data-vh-pick-cell="' + esc(it.url) + '">'
        + mediaHtml(it, { muted: true }) + '</div>'
        + '<div class="vh-cell-foot"><span>v' + it.ver + ' · ' + esc(shortTime(it.ts))
        + (it.runMs ? ' · ' + esc(fmtCost(it.runMs)) : '') + '</span>'
        + solo
        + (it.final ? '<b>最终</b>' : '<button data-vh-set="' + esc(it.url) + '">采纳</button>')
        + '</div></div>';
    }).join('') + '</div>';
  }

  function pickedItems() {
    return cur.items.filter(function (it) { return cur.picks[it.url]; });
  }

  function stageVideos() {
    if (!mask) return [];
    return [].slice.call(mask.querySelectorAll('.vh-stage video'));
  }

  /* ------------------------------- 声音三态 ------------------------------- */
  function soundLabel() {
    if (cur.sound === 'mute') return '声音：静音';
    if (cur.sound === 'all') return '声音：全部出声';
    var hit = cur.items.filter(function (x) { return x.url === cur.sound; })[0];
    return '声音：只听 v' + (hit ? hit.ver : '—');
  }

  function applySound() {
    if (!mask) return;
    var soloing = cur.sound !== 'mute' && cur.sound !== 'all';
    stageVideos().forEach(function (v) {
      var u = v.getAttribute('src') || '';
      v.muted = cur.sound === 'mute' || (soloing && u !== cur.sound);
      v.volume = 1;
      var cell = v.closest('.vh-cell');
      if (cell) cell.classList.toggle('soloing', soloing && u === cur.sound);
    });
    var btn = mask.querySelector('[data-vh-sound]');
    if (btn) btn.textContent = soundLabel();
  }

  function cycleSound() {
    var urls = pickedItems().filter(function (x) { return x.kind === 'video'; })
      .map(function (x) { return x.url; });
    if (!urls.length) return;
    if (cur.sound === 'mute') cur.sound = 'all';
    else if (cur.sound === 'all') cur.sound = urls[0];
    else {
      var i = urls.indexOf(cur.sound);
      cur.sound = (i >= 0 && i < urls.length - 1) ? urls[i + 1] : 'mute';
    }
    applySound();
    if (cur.sound !== 'mute') syncPlay();
  }

  function soloSound(url) {
    cur.sound = cur.sound === url ? 'mute' : url;
    applySound();
    if (cur.sound !== 'mute') syncPlay();
  }

  /* ------------------------------ 渲染：条与右栏 ------------------------------ */
  function stripHtml() {
    var doneCount = cur.items.filter(function (x) { return !x.runtime; }).length;
    var runCount = cur.items.filter(function (x) { return x.runtime === 'running'; }).length;
    var canSlide = canSlideCompare(cur.node);
    var head = '<b>版本</b><em style="font-style:normal">共 ' + doneCount + ' 版'
      + (runCount ? ' · ' + runCount + ' 个在跑' : '') + '</em>';
    /* 只有 1 版就没什么可对比的，不给假按钮 */
    if (canSlide) {
      head += '<button data-vh-slide title="两版叠层拖动分割线对比（图片 / 视频同步）">滑动对比</button>';
    }
    if (doneCount > 1 || cur.cmp) {
      head += '<button data-vh-cmp class="' + (cur.cmp ? 'on' : '') + '">'
        + (cur.cmp ? '退出对比' : '对比') + '</button>';
    }
    if (cur.cmp && cur.items.length > 1) {
      var pickCount = pickedItems().length;
      head += '<button data-vh-all>全选</button><button data-vh-none>清空</button>';
      if (pickCount > 0) {
        head += '<button class="danger" data-vh-del-picked title="从当前节点移除勾选的历史版本（至少保留 1 版，不删磁盘原文件）">'
          + '删除所选 (' + pickCount + ')</button>';
      }
      var hasVideo = cur.items.some(function (x) { return x.kind === 'video'; });
      if (hasVideo) {
        head += '<button data-vh-sync title="所有视频从头同时播放，比运镜/节奏">同步播放</button>'
          + '<button data-vh-sound title="静音 → 全部出声 → 只听某一条（点某格的 🔊 也可）">'
          + esc(soundLabel()) + '</button>';
      }
      head += '<button data-vh-diff class="' + (cur.diff ? 'on' : '') + '"'
        + ' title="逐行比对各版提示词：灰色=各版相同，绿色=这一版独有">提示词对比</button>'
        + '<button data-vh-board title="放大成整屏对比">' + (cur.board ? '还原' : '放大') + '</button>';
    }
    var thumbs = cur.items.slice().reverse().map(function (it) {
      var on = keyOf(it) === keyOf(cur.items[cur.sel] || {});
      /* 生成中 / 失败：没有产物缩略图，用状态卡代替；不参与对比勾选（也没有 vN） */
      if (it.runtime) {
        var tag = it.runtime === 'running' ? 'run' : 'bad';
        var word = it.runtime === 'running' ? '生成中' : '失败';
        return '<div class="vh-thumb' + (on ? ' on' : '') + '" role="button" tabindex="0"'
          + ' data-vh-thumb="' + esc(keyOf(it)) + '"'
          + ' title="' + esc(word) + ' · ' + esc(it.taskId || '无任务号') + '">'
          + '<div class="vh-thumb-ico">' + (it.runtime === 'running' ? '⏳' : '!') + '</div>'
          + '<span class="vh-thumb-tag ' + tag + '">' + word + '</span>'
          + '<span class="vh-thumb-time">' + esc(shortTime(it.ts)) + '</span></div>';
      }
      var inner = it.kind === 'image'
        ? '<img src="' + esc(thumb(it.url, 160)) + '" alt="" loading="lazy">'
        : '<div class="vh-thumb-ico">' + (it.kind === 'video' ? '▶' : '♪') + '</div>';
      var check = cur.cmp
        ? '<input class="vh-check" type="checkbox" data-vh-pick="' + esc(it.url) + '"'
        + (cur.picks[it.url] ? ' checked' : '') + '>'
        : (doneCount > 1
          ? '<button class="vh-del-x" type="button" data-vh-del="' + esc(it.url) + '"'
            + ' title="从当前节点移除 v' + it.ver + '（不删磁盘原文件）" aria-label="删除 v' + it.ver + '">✕</button>'
          : '');
      /* 对比模式下不挂「最终」角标：那格已经在格子脚上写了，挤在 74px 里只会折行 */
      var when = shortTime(it.ts);
      var badge = it.final && !cur.cmp ? '<span class="vh-thumb-final">最终</span>' : '';
      /* 不再把 checkbox 塞进 <button>：浏览器会把点勾选当成点整张缩略图，
         先把版本条重画掉，自定义勾选就永远落不了地。 */
      var role = cur.cmp ? 'role="group"' : 'role="button"';
      return '<div class="vh-thumb' + (on ? ' on' : '') + '" ' + role + ' tabindex="0"'
        + ' data-vh-thumb="' + esc(keyOf(it)) + '"'
        + ' title="v' + it.ver + ' · ' + esc(fmtTime(it.ts))
        + (it.runMs ? ' · 用时 ' + esc(fmtCost(it.runMs)) : '') + '">' + inner
        + '<span class="vh-thumb-no">v' + it.ver + '</span>' + badge
        + '<span class="vh-thumb-time">' + esc(when) + '</span>' + check + '</div>';
    }).join('');
    return { head: head, thumbs: thumbs };
  }

  function shortTime(ts) {
    var t = Number(ts || 0);
    if (!t) return '—';
    var d = new Date(t);
    if (isNaN(d.getTime())) return '—';
    return pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function row(label, value, extra) {
    return '<div class="vh-row"><span>' + esc(label) + '</span><span>' + value
      + (extra || '') + '</span></div>';
  }

  /* 生成中 / 失败条目的右栏：把「任务」本身讲清楚（编号 / 状态 / 已用时 / 原因） */
  function runtimeRightHtml(it) {
    var n = cur.node, kind = kindOf(n);
    var running = it.runtime === 'running';
    var rows = '';
    rows += row('工作编号', '<em>' + esc(it.taskId || '—') + '</em>',
      it.taskId ? '<button class="vh-mini" data-vh-copy="' + esc(it.taskId) + '"'
        + ' style="margin-left:6px">复制</button>' : '');
    rows += row('状态', running ? '<b class="wait">' + esc(runStatusOf(it)) + '</b>' : '<b class="bad">失败</b>');
    rows += row('模型', esc(modelText(n, it)));
    if (workflowText(n)) rows += row('工作流', esc(workflowText(n)));
    rows += row('方式', esc(modeOf(n, kind)));
    rows += row('比例', '<em>' + esc(aspOf(n) || '—') + '</em>');
    if (running) rows += row('已用时', '<em data-vh-run-used>' + esc(fmtClock(runUsed(it))) + '</em>');
    if (it.seed !== '' && it.seed != null) rows += row('种子', '<em>' + esc(it.seed) + '</em>');
    rows += row('提交时间', '<em>' + esc(fmtTime(it.ts)) + '</em>');
    rows += row('类型', esc(kind === 'video' ? '视频生成' : kind === 'audio' ? '语音生成' : '图片生成'));
    if (!running) rows += row('失败原因', '<span class="vh-err">' + esc(it.error || '—') + '</span>');
    var prompt = it.prompt || '';
    return rows
      + '<div class="vh-sub">' + (running ? '这一版还在跑' : '这一次没有产出') + '</div>'
      + '<div class="vh-refs"><span>' + (running
        ? '任务在 ComfyUI 队列里，进度每秒刷新；关掉这个窗口不会中断生成。'
        : '失败记录只留原因，不会写进版本池。') + '</span></div>'
      + '<div class="vh-sub">提交时的提示词</div><div class="vh-prompt">'
      + '<pre data-vh-prompt>' + esc(prompt || '—') + '</pre>'
      + (prompt ? '<button class="vh-mini" data-vh-copy-prompt="1">复制</button>' : '')
      + '</div>';
  }

  function rightHtml() {
    var n = cur.node;
    var it = cur.items[cur.sel] || {};
    if (it.runtime) return runtimeRightHtml(it);
    var kind = kindOf(n);
    var refs = refsOf(n);
    var code = n.id + '·v' + (it.ver || 1);
    var stateText = it.url
      ? (n.running && cur.sel === cur.items.length - 1 ? '<b class="wait">生成中</b>' : '<b>成功</b>')
      : (n.runError ? '<b class="bad">失败</b>' : '<b class="wait">生成中</b>');
    var rows = '';
    rows += row('工作编号', '<em>' + esc(code) + '</em>',
      '<button class="vh-mini" data-vh-copy="' + esc(code) + '" style="margin-left:6px">复制</button>');
    rows += row('状态', stateText);
    rows += row('模型', esc(modelText(n, it)));
    if (workflowText(n)) rows += row('工作流', esc(workflowText(n)));
    rows += row('方式', esc(modeOf(n, kind)));
    rows += row('比例', '<em data-vh-ar>' + esc(aspOf(n) || '—') + '</em>');
    rows += row('分辨率', '<em data-vh-px>' + esc(dimsFromName(it.name)) + '</em>');
    if (it.seed !== '' && it.seed != null) {
      var seedNum = Number(it.seed);
      var fixedNow = seedNum > 0 && fixedSeedOfNode(n) === Math.floor(seedNum);
      rows += row('种子', '<em>' + esc(it.seed) + '</em>'
        + '<button class="vh-mini" data-vh-copy-seed="' + esc(it.seed) + '" style="margin-left:6px">复制</button>'
        + (fixedNow
          ? '<em class="vh-seed-on" style="margin-left:6px;font-style:normal" title="当前节点已固定为这颗种子">已固定</em>'
          : '<button class="vh-mini" data-vh-fix-seed="' + esc(it.seed) + '" style="margin-left:6px"'
            + ' title="把当前节点设为固定种子（不立即生成），改完画质再点生成">固定此种子</button>')
        + '<button class="vh-mini" data-vh-rerun-seed="' + esc(it.seed) + '" style="margin-left:6px"'
        + ' title="固定为这颗种子并立刻按当前参数重新生成：先调高清晰度 / 画质，画面更接近这一版">用此种子重跑</button>');
    }
    if (kind === 'video' || kind === 'audio') {
      rows += row('时长', it.dur ? it.dur.toFixed(1) + ' 秒' : '—');
    }
    rows += row('时间', '<em>' + esc(fmtTime(it.ts)) + '</em>');
    if (it.runMs) rows += row('用时', '<em>' + esc(fmtCost(it.runMs)) + '</em>');
    rows += row('类型', esc(kind === 'video' ? '视频生成' : kind === 'audio' ? '语音生成' : '图片生成'));

    var refsHtml = refs.length
      ? refs.map(function (r) {
        return r.kind === 'video'
          ? '<video src="' + esc(r.url) + '" muted preload="metadata" title="' + esc(r.name) + '"></video>'
          : '<img src="' + esc(thumb(r.url, 96)) + '" alt="" title="' + esc(r.name) + '">';
      }).join('')
      : '<span>这一版没有参考素材（纯文本生成）</span>';

    var prompt = it.prompt || '';
    var diffOn = cur.cmp && cur.diff;
    var sub = '提示词' + (it.derived
      ? '<em class="vh-note">这一版导入时没随版本存提示词，下面是节点最早的原稿</em>' : '');
    return rows
      /* 对比时提示词对比放最上面：它才是这一屏要看的东西，别让人滚到底 */
      + (diffOn ? diffHtml() : '')
      + '<div class="vh-sub">参考素材 (' + refs.length + ')</div><div class="vh-refs">' + refsHtml + '</div>'
      + (diffOn ? ''
        : '<div class="vh-sub">' + sub + '</div><div class="vh-prompt">'
        + '<pre data-vh-prompt>' + esc(prompt || '—') + '</pre>'
        + (prompt ? '<button class="vh-mini" data-vh-copy-prompt="1">复制</button>' : '')
        + '</div>');
  }

  /* 逐版提示词对比：各版都有的行淡化，只在某一版出现的行标绿
     （与旧版对比弹窗同一口径：先求「所有版都有的非空行」做公共集） */
  function diffHtml() {
    var picks = pickedItems();
    if (picks.length < 2) {
      return '<div class="vh-sub">提示词对比</div><div class="vh-refs"><span>勾选 2 个以上版本才对比</span></div>';
    }
    var perVer = picks.map(function (p) {
      return String(p.prompt || '').split('\n').map(function (l) { return l.trim(); })
        .filter(function (l) { return !!l; });
    });
    var common = perVer[0].filter(function (line) {
      return perVer.every(function (arr) { return arr.indexOf(line) >= 0; });
    });
    var blocks = picks.map(function (p, i) {
      var lines = String(p.prompt || '').split('\n');
      var body = lines.map(function (line) {
        var t = line.trim();
        if (!t) return '<div class="vh-pl empty">&nbsp;</div>';
        return '<div class="vh-pl' + (common.indexOf(t) >= 0 ? ' dim' : ' new') + '">'
          + esc(line) + '</div>';
      }).join('');
      return '<div class="vh-pblock"><b>v' + p.ver + '</b>'
        + (body || '<div class="vh-pl dim">（这一版没有提示词）</div>')
        + '</div>';
    });
    return '<div class="vh-sub">提示词对比（灰=各版相同，绿=这一版独有）</div>' + blocks.join('');
  }

  function dimsFromName(name) {
    var hit = String(name || '').match(/(\d{2,5})×(\d{2,5})/);
    return hit ? hit[1] + '×' + hit[2] : '—';
  }

  /* -------------------------------- 渲染总入口 -------------------------------- */
  function paint() {
    if (!mask) return;
    var n = cur.node;
    if (!n) return;
    var it = cur.items[cur.sel] || {};
    var strip = stripHtml();
    var done = countOf('done'), running = countOf('running'), failed = countOf('failed');
    mask.querySelector('.vh-head em').textContent =
      titleOf(n) + ' · ' + done + ' 版' + (cur.cmp ? ' · 对比中' : '')
      + (running ? ' · 生成中' : '');
    var stage = mask.querySelector('.vh-stage');
    stage.innerHTML = stageHtml();
    mask.querySelector('.vh-stats').innerHTML =
      '<i>完成<b>' + done + '</b></i>'
      + '<i>生成中<b>' + running + '</b></i>'
      + '<i>失败<b>' + failed + '</b></i>'
      + '<i style="margin-left:auto">' + esc(fmtTime(it.ts))
      + (it.runMs ? ' · 用时 ' + esc(fmtCost(it.runMs)) : '') + '</i>';
    mask.querySelector('.vh-strip-head').innerHTML = strip.head;
    mask.querySelector('.vh-thumbs').innerHTML = strip.thumbs;
    mask.querySelector('.vh-scroll').innerHTML = rightHtml();
    paintFoot(it);
    applyBox();
    if (cur.cmp) applySound();
    stampDims();
  }

  function countOf(what) {
    return cur.items.filter(function (x) {
      if (what === 'done') return !x.runtime;
      return x.runtime === what;
    }).length;
  }

  /* -------------------------- 可拖动的弹层尺寸 -------------------------- */
  /* 右下角把手拖出来的宽高写内联 style；整屏 board 时清掉内联，让 CSS 接管。
     自定义尺寸期间把卡片改成绝对定位并锁住左上角，避免 flex 居中让把手跟丢鼠标。 */
  function clampNum(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function sizeBounds() {
    var maxW = Math.max(360, window.innerWidth - 32);
    var maxH = Math.max(300, window.innerHeight - 32);
    var minW = Math.min(720, maxW);
    var minH = Math.min(420, maxH);
    return { minW: minW, minH: minH,
             maxW: Math.max(minW, Math.min(1800, maxW)),
             maxH: Math.max(minH, Math.min(1200, maxH)) };
  }

  function applyBox() {
    if (!mask) return;
    var card = mask.querySelector('.vh-card');
    if (!card) return;
    var b = sizeBounds();
    var custom = !cur.board && !!cur.size;
    card.classList.toggle('board', !!cur.board);
    card.classList.toggle('sized', custom);
    if (custom) {
      var w = clampNum(Number(cur.size.w) || b.minW, b.minW, b.maxW);
      var h = clampNum(Number(cur.size.h) || b.minH, b.minH, b.maxH);
      var p = cur.pos || { x: (window.innerWidth - w) / 2, y: (window.innerHeight - h) / 2 };
      var x = clampNum(Number(p.x) || 0, 8, Math.max(8, window.innerWidth - w - 8));
      var y = clampNum(Number(p.y) || 0, 8, Math.max(8, window.innerHeight - h - 8));
      cur.size = { w: w, h: h };
      cur.pos = { x: x, y: y };
      card.style.width = w + 'px';
      card.style.height = h + 'px';
      card.style.left = x + 'px';
      card.style.top = y + 'px';
    } else {
      card.style.width = '';
      card.style.height = '';
      card.style.left = '';
      card.style.top = '';
    }
    var btn = card.querySelector('[data-vh-board]');
    if (btn) btn.textContent = cur.board ? '还原' : '放大';
    var grip = card.querySelector('[data-vh-resize]');
    if (grip) grip.title = custom ? '拖动调整窗口大小；双击还原默认大小' : '拖动调整窗口大小';
  }

  function clampSizeToViewport() {
    if (!cur.size) return;
    var b = sizeBounds();
    cur.size.w = clampNum(Number(cur.size.w) || b.minW, b.minW, b.maxW);
    cur.size.h = clampNum(Number(cur.size.h) || b.minH, b.minH, b.maxH);
    if (mask) applyBox();
  }

  function resetSize() {
    cur.board = false;
    cur.size = null;
    cur.pos = null;
    applyBox();
    toast('已还原默认大小');
  }

  function stopResizeDrag() {
    if (!resizeDrag) return;
    document.removeEventListener('mousemove', onResizeMove);
    document.removeEventListener('mouseup', onResizeUp);
    resizeDrag = null;
    document.body.classList.remove('vh-resizing');
    if (mask) mask.classList.remove('resizing');
  }

  function onResizeDown(e) {
    var grip = e.target.closest && e.target.closest('[data-vh-resize]');
    if (!grip || e.button !== 0 || !mask) return;
    var card = mask.querySelector('.vh-card');
    if (!card) return;
    var r = card.getBoundingClientRect();
    e.preventDefault();
    e.stopPropagation();
    cur.board = false;                 // 从整屏开始拖，也按当前实际尺寸继续调
    cur.size = { w: r.width, h: r.height };
    cur.pos = { x: r.left, y: r.top };
    applyBox();
    resizeDrag = { x: e.clientX, y: e.clientY, w: r.width, h: r.height, left: r.left, top: r.top };
    document.body.classList.add('vh-resizing');
    mask.classList.add('resizing');
    document.addEventListener('mousemove', onResizeMove);
    document.addEventListener('mouseup', onResizeUp);
  }

  function onResizeMove(e) {
    if (!resizeDrag || !mask) return;
    var b = sizeBounds();
    cur.size = {
      w: clampNum(resizeDrag.w + e.clientX - resizeDrag.x, b.minW, b.maxW),
      h: clampNum(resizeDrag.h + e.clientY - resizeDrag.y, b.minH, b.maxH)
    };
    cur.pos = { x: resizeDrag.left, y: resizeDrag.top };
    applyBox();
  }

  function onResizeUp() {
    if (!resizeDrag) return;
    stopResizeDrag();
    applyBox();
  }

  function onResizeDbl(e) {
    if (!e.target.closest || !e.target.closest('[data-vh-resize]')) return;
    e.preventDefault();
    e.stopPropagation();
    resetSize();
  }

  function onThumbKey(e) {
    var t = e.target;
    if (!t || !t.closest || t.closest('[data-vh-pick]')) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var thumb = t.closest('[data-vh-thumb]');
    if (!thumb) return;
    e.preventDefault();
    e.stopPropagation();
    setSel(thumb.dataset.vhThumb);
  }

  /* 底栏按钮随选中项变：正常版=采纳；生成中=取消这次生成；失败=不可采纳 */
  /* 这一版还有没有「除了画面之外」要还原的东西（提示词 / 参数 / 素材连线）。
     已经是最终版但参数对不上时，采纳按钮必须仍然可点——之前一律禁用成
     「已是最终版」，用户点了没反应，就是「采纳功能失效」的由来。 */
  function pendingRestore(it) {
    var n = cur.node;
    if (!n) return false;
    var kind = kindOf(n);
    var seg = kind === 'video' ? segOf(n) : null;
    var run = runFor(n, it.ts);
    var prompt = it.prompt || (run && run.prompt) || '';
    if (prompt && (seg ? seg.prompt : n.prompt) !== prompt) return true;
    if (seg) {
      if (it.duration && Number(seg.duration) !== Number(it.duration)) return true;
      if (run && run.aspectRatio && seg.aspectRatio !== run.aspectRatio) return true;
      if (run && run.megapixels && Number(seg.megapixels) !== Number(run.megapixels)) return true;
      if (it.seed != null && seg.lastSeed !== it.seed) return true;
    }
    if (run && run.refs) {
      var want = run.refs.filter(Boolean).join('|');
      if (want !== upstreamIds(n).join('|')) return true;
    }
    return false;
  }

  function paintFoot(it) {
    var btn = mask.querySelector('[data-vh-adopt]');
    var delBtn = mask.querySelector('[data-vh-del-cur]');
    var note = mask.querySelector('.vh-foot-note');
    var doneCount = countOf('done');
    if (delBtn) {
      var canDel = !it.runtime && !!it.url && doneCount > 1;
      delBtn.hidden = !!it.runtime || !it.url;
      delBtn.disabled = !canDel;
      delBtn.textContent = it.ver ? ('删除 v' + it.ver) : '删除此版';
      delBtn.title = canDel
        ? '从当前节点历史移除这一版（不删磁盘原文件）'
        : '至少保留 1 个版本；如需清空请直接删除节点';
    }
    btn.classList.toggle('danger', it.runtime === 'running');
    if (it.runtime === 'running') {
      btn.disabled = false;
      btn.textContent = '取消这次生成';
      note.textContent = '这一版还在生成：进度每秒刷新，关掉窗口不会中断；取消会先请求后端，再等上游确认。';
      return;
    }
    if (it.runtime === 'failed') {
      btn.disabled = true;
      btn.textContent = '这一版失败了';
      note.textContent = '失败记录只留原因，不会写进版本池；改好提示词或参数后重新生成即可。';
      return;
    }
    var need = pendingRestore(it);
    if (it.final) {
      btn.disabled = !need;
      btn.textContent = need ? '还原参数与素材' : '画布上就是这版';
    } else {
      btn.disabled = !it.url;
      btn.textContent = '采纳到节点';
    }
    note.textContent = cur.cmp
      ? '对比中：点格子切到它的参数详情；「采纳」= 画面 + 提示词 + 参数 + 素材一起还原；🔊 = 只听这一版。'
      : '采纳 = 画面、提示词、参数、素材连线都还原成这一版（旧版本仍然保留）；之后再次生成出新版，画面会自动跟到最新一版。';
  }

  /* 分辨率 / 比例以真实像素为准：加载完再补，不猜 */
  function stampDims() {
    var media = mask.querySelector('.vh-stage img, .vh-stage video');
    if (!media) return;
    var fill = function () {
      var w = media.naturalWidth || media.videoWidth || 0;
      var h = media.naturalHeight || media.videoHeight || 0;
      if (!w || !h) return;
      var px = mask.querySelector('[data-vh-px]');
      if (px) px.textContent = w + '×' + h;
      var ar = mask.querySelector('[data-vh-ar]');
      /* 节点没记比例时，用真实像素折算（只补空，不改用户设过的 16:9 之类） */
      if (ar && (!ar.textContent || ar.textContent === '—')) ar.textContent = ratioText(w, h);
    };
    if (media.tagName === 'IMG' ? media.complete : media.readyState >= 1) fill();
    media.addEventListener('load', fill);
    media.addEventListener('loadedmetadata', fill);
  }

  /* -------------------------------- 交互 -------------------------------- */
  function setSel(key) {
    var i = cur.items.findIndex(function (x) { return keyOf(x) === key; });
    if (i < 0) return;
    cur.sel = i;
    paint();
  }

  function toggleCmp() {
    cur.cmp = !cur.cmp;
    cur.picks = {};
    cur.diff = false;
    cur.board = false;
    cur.sound = 'mute';   // 每次进对比都先静音，别让上一轮的出声吓人
    if (cur.cmp) {
      /* 一进来就选好两版（当前 + 最终版/相邻版），点一下就能看差异；
         生成中/失败那条没有产物，不参与勾选 */
      var done = cur.items.filter(function (x) { return !x.runtime; });
      var a = done.indexOf(cur.items[cur.sel]) >= 0 ? cur.items[cur.sel] : done[done.length - 1];
      if (a) cur.picks[a.url] = true;
      var b = done.filter(function (x) { return x.final && x.url !== (a && a.url); })[0]
        || done[done.length - 2] || done[0];
      if (b && b.url !== (a && a.url)) cur.picks[b.url] = true;
    }
    paint();
    if (cur.cmp) syncPlay();
  }

  /* 换完最终版必须按 state 重算一遍版本列表：只改内存里的 it.final 会留下
     两个「最终」角标（旧那版还标着） */
  function refreshAfterAdopt(url) {
    var n = cur.node;
    if (!n) return;
    cur.items = entriesOf(n);
    var i = cur.items.findIndex(function (x) { return x.url === url; });
    cur.sel = i >= 0 ? i : Math.min(cur.sel, cur.items.length - 1);
    paint();
  }

  /* 取消这次生成：先请求后端，再由上游轮询确认（任务表只有一份，不在这边假装成功） */
  function cancelRun(it) {
    if (!it || !it.taskId) {
      toast('这条没有任务号（刷新前提交的），去 ComfyUI 队列里清', true);
      return;
    }
    fetch('/api/canvas-comfy-tasks/' + encodeURIComponent(it.taskId) + '/cancel', { method: 'POST' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        toast('已请求取消，等上游确认后这里会变成失败记录');
        setTimeout(function () {
          if (!cur.node) return;
          cur.items = entriesOf(cur.node);
          cur.sel = Math.max(0, cur.items.length - 1);
          paint();
        }, 1500);
      })
      .catch(function (e) { toast('取消失败：' + (e && e.message ? e.message : e), true); });
  }

  function adoptMsg(it, res) {
    var parts = ['画面'];
    if (res.did.prompt) parts.push('提示词');
    if (res.did.params) parts.push('参数');
    if (res.did.refs) parts.push(res.did.refs + ' 条素材');
    if (!res.run) return '已采纳 v' + it.ver + '：还原了' + parts.join(' + ')
      + '（这一版没有素材记录，素材连线保持现状）';
    return '已采纳 v' + it.ver + '：还原了' + parts.join(' + ');
  }

  /* 面板正开着这个节点时，把可见的提示词框一起换成还原后的文本。
     不换的话：用户下一次点别处，上游会把框里的旧文本提交回 state，等于白还原。 */
  function syncPanelPrompt(n) {
    var s = st();
    if (!s || s.panelId !== n.id) return;
    var box = document.getElementById('promptBox');
    if (!box) return;
    var seg = segOf(n);
    var text = String((seg ? seg.prompt : n.prompt) || '');
    if (String(box.innerText || '').replace(/\s+$/, '') !== text.replace(/\s+$/, '')) {
      box.innerText = text;
    }
  }

  function adopt(url) {
    var n = cur.node;
    if (!n || !url) return;
    var it = cur.items.find(function (x) { return x.url === url; });
    if (!it) return;
    var h = h3api();
    var kind = kindOf(n);
    var res;
    if (kind === 'image') {
      if (h && h.setFinalImage) h.setFinalImage(n, url);
      /* 上游重画会顺手把面板里的旧值提交回 state：先让它画完，再写还原值 */
      res = restoreFor(n, it);
      syncPanelPrompt(n);
      if (h && h.scheduleSave) h.scheduleSave();
      toast(adoptMsg(it, res));
      refreshAfterAdopt(url);
      return;
    }
    if (kind === 'video') {
      var seg = segOf(n);
      if (!seg) return;
      seg.result = { url: url, kind: 'video', name: it.name || '' };
      seg.finalPicked = true;
      var s = st();
      var out = s && (s.nodes || []).find(function (x) {
        return x.type === 'output' && (s.connections || []).some(function (c) {
          return c.from === n.id && c.to === x.id;
        });
      });
      if (out) out.images = [{ url: url, kind: 'video', name: n.id + ' · ' + (it.dur || n.duration || '') + 's' }];
      /* 卡面归上游管（render 没导出）：先点一次让它按新 state 重画（这一步会把
         面板里的旧值提交回 state），再写还原值，顺序不能反，否则参数被旧值盖掉。 */
      forceCardRefresh(n);
      res = restoreFor(n, it);
      syncPanelPrompt(n);
      if (h && h.scheduleSave) h.scheduleSave();
      toast(adoptMsg(it, res));
      refreshAfterAdopt(url);
      return;
    }
    n.images = [{ url: url, kind: 'audio', name: it.name || '语音' }];
    forceCardRefresh(n);
    res = restoreFor(n, it);
    syncPanelPrompt(n);
    if (h && h.scheduleSave) h.scheduleSave();
    toast('已切到这一版语音' + (res.did.prompt ? '，提示词也还原了' : ''));
    refreshAfterAdopt(url);
  }

  function copyText(text, ok) {
    if (!text) return;
    var done = function () { toast(ok || '已复制'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { toast('复制失败', true); });
      return;
    }
    var ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败', true); }
    ta.remove();
  }

  function syncPlay() {
    var vids = stageVideos();
    vids.forEach(function (v) { try { v.currentTime = 0; } catch (e) { } });
    vids.forEach(function (v) {
      var p = v.play();
      if (p && p.catch) p.catch(function () { });
    });
    applySound();   // 播起来之后浏览器可能重置 muted，重新贴一遍音量态
  }

  /* ---------------------------- 滑动对比 & 版本删除 ---------------------------- */
  function canSlideCompare(n) {
    if (!n || !window.__cmp2 || typeof window.__cmp2.versionsOf !== 'function') return false;
    try {
      return (window.__cmp2.versionsOf(n.id) || []).length >= 2;
    } catch (e) { return false; }
  }

  /* 打开擦除式滑动对比（复用 canvas-img-compare.js 的同一套舞台与视频同步时钟）。
     对比模式下已勾选 >=2 版时直接比所选前两版；普通浏览时比「当前查看版 vs 最终版
     （若当前即最终版则 vs 相邻次新版）」。弹窗顶栏仍可随时切换任意两版。 */
  function openSlideCompare() {
    var n = cur.node;
    var cmp = window.__cmp2;
    if (!n || !cmp || typeof cmp.compareVersions !== 'function' || typeof cmp.versionsOf !== 'function') {
      toast('滑动对比组件还没加载，刷新后再试', true);
      return false;
    }
    var list = cmp.versionsOf(n.id) || [];
    if (list.length < 2) {
      toast('至少需要 2 个同类图片/视频版本才能滑动对比', true);
      return false;
    }
    var findIdx = function (url) {
      for (var i = 0; i < list.length; i += 1) if (list[i].url === url) return i;
      return -1;
    };
    var idxA = -1, idxB = -1;
    if (cur.cmp) {
      var picks = pickedItems();
      for (var p = 0; p < picks.length; p += 1) {
        var pi = findIdx(picks[p].url);
        if (pi < 0) continue;
        if (idxA < 0) idxA = pi;
        else if (idxB < 0 && pi !== idxA) { idxB = pi; break; }
      }
    }
    if (idxA < 0) {
      var curIt = cur.items[cur.sel];
      if (curIt && !curIt.runtime) idxA = findIdx(curIt.url);
    }
    if (idxA < 0) idxA = 0;
    if (idxB < 0) {
      var finIt = cur.items.filter(function (x) { return !x.runtime && x.final; })[0];
      var fi = finIt ? findIdx(finIt.url) : -1;
      if (fi >= 0 && fi !== idxA) idxB = fi;
      else idxB = idxA === 0 ? 1 : 0;
    }
    if (mask) {
      mask.querySelectorAll('video, audio').forEach(function (v) { try { v.pause(); } catch (e) { } });
    }
    return cmp.compareVersions(n.id, idxA, idxB);
  }

  function confirmDialog(title, message, note) {
    if (window.siteConfirm) {
      return window.siteConfirm({ title: title, message: message, note: note || '', danger: true });
    }
    return Promise.resolve(window.confirm(message + (note ? '\n\n' + note : '')));
  }

  /* 从节点版本池移除一个或多个历史版本：只改节点历史列表，不删磁盘上的原文件（R2）。
     至少保留 1 个完成版本；若移除的包含「最终版」，自动切到剩余最新一版并刷新画布。 */
  function removeFromNode(n, urls) {
    var drop = {};
    urls.forEach(function (u) { if (u) drop[u] = 1; });
    var h = h3api(), s = st(), kind = kindOf(n);
    if (kind === 'image') {
      n.images = (Array.isArray(n.images) ? n.images : []).filter(function (m) {
        return !drop[mediaUrl(m)];
      });
      if (Array.isArray(n.history)) {
        n.history = n.history.filter(function (m) { return !drop[mediaUrl(m)]; });
      }
      if (Array.isArray(n.genHistory)) {
        n.genHistory = n.genHistory.filter(function (m) { return !drop[mediaUrl(m)]; });
      }
      n.versionsMigrated = true;
      var rem = h && h.imageVersions ? (h.imageVersions(n) || []) : [];
      if (drop[n.finalUrl] || !rem.some(function (v) { return v.url === n.finalUrl; })) {
        n.finalUrl = rem.length ? rem[rem.length - 1].url : '';
      }
    } else if (kind === 'video') {
      var seg = segOf(n);
      if (!seg) return false;
      var raw = Array.isArray(seg.results) ? seg.results : [];
      seg.results = raw.filter(function (r) { return r && !drop[mediaUrl(r)]; });
      var curFin = mediaUrl(seg.result);
      if (!curFin || drop[curFin]) {
        var nextRes = seg.results[0] || null;
        seg.result = nextRes ? Object.assign({}, nextRes) : null;
        var out = s && (s.nodes || []).find(function (x) {
          return x.type === 'output' && (s.connections || []).some(function (c) {
            return c.from === n.id && c.to === x.id;
          });
        });
        if (out && nextRes) {
          out.images = [{ url: mediaUrl(nextRes), kind: 'video',
            name: n.id + ' · ' + (nextRes.duration || n.duration || '') + 's' }];
        }
      }
    } else if (kind === 'audio') {
      n.history = (Array.isArray(n.history) ? n.history : []).filter(function (x) {
        return x && !drop[mediaUrl(x)];
      });
      var curv = mediaUrl((Array.isArray(n.images) ? n.images : [])[0] || '');
      if (!curv || drop[curv]) {
        var last = n.history[n.history.length - 1];
        n.images = last ? [{ url: mediaUrl(last), kind: 'audio', name: last.name || '语音' }] : [];
      }
    } else {
      return false;
    }
    if (h && h.render) h.render();
    if (s && s.panelId === n.id && h && h.renderPanel) h.renderPanel();
    if (h && h.renderWires) { try { h.renderWires(); } catch (e) { } }
    if (h && h.scheduleSave) h.scheduleSave();
    return true;
  }

  function deleteVersions(urls, skipConfirm) {
    var n = cur.node;
    if (!n || !Array.isArray(urls) || !urls.length) return Promise.resolve(false);
    var done = cur.items.filter(function (x) { return !x.runtime && x.url; });
    var targetItems = done.filter(function (x) { return urls.indexOf(x.url) >= 0; });
    if (!targetItems.length) return Promise.resolve(false);
    if (done.length - targetItems.length < 1) {
      toast('至少保留 1 个版本；如需移除请直接删除该节点', true);
      return Promise.resolve(false);
    }
    var hitFinal = targetItems.some(function (x) { return x.final; });
    var labels = targetItems.map(function (x) { return 'v' + x.ver; }).join('、');
    var msg = targetItems.length === 1
      ? ('从当前节点历史移除 ' + labels + '？')
      : ('从当前节点历史移除已选的 ' + targetItems.length + ' 个版本（' + labels + '）？');
    var note = '仅从该节点历史列表移除，不会删除磁盘原文件（已存资产库或被其它节点引用的不受影响）。'
      + (hitFinal ? ' 其中包含当前「最终版」，移除后会自动切换到剩余最新一版。' : '');
    var go = skipConfirm ? Promise.resolve(true) : confirmDialog('删除历史版本', msg, note);
    return go.then(function (ok) {
      if (!ok || cur.node !== n) return false;
      var dropUrls = targetItems.map(function (x) { return x.url; });
      if (!removeFromNode(n, dropUrls)) return false;
      dropUrls.forEach(function (u) { delete cur.picks[u]; });
      var prevKey = keyOf(cur.items[cur.sel] || {});
      cur.items = entriesOf(n);
      var remainDone = countOf('done');
      if (remainDone < 2) {
        cur.cmp = false;
        cur.picks = {};
        cur.diff = false;
        cur.board = false;
      }
      var kept = cur.items.findIndex(function (x) { return keyOf(x) === prevKey; });
      if (kept >= 0) cur.sel = kept;
      else cur.sel = Math.max(0, Math.min(cur.sel, cur.items.length - 1));
      paint();
      toast(targetItems.length === 1
        ? ('已移除 ' + labels + (hitFinal ? '，最终版已切到剩余最新版' : ''))
        : ('已移除 ' + targetItems.length + ' 个历史版本'));
      return true;
    });
  }

  function deleteVersion(url, skipConfirm) {
    return deleteVersions(url ? [url] : [], skipConfirm);
  }

  function onCardClick(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    /* checkbox 的 click 不能再被整张缩略图截走；change 事件才是唯一勾选入口 */
    if (t.closest('[data-vh-pick]')) return;
    if (t.closest('[data-vh-resize]')) return;
    if (t.closest('[data-vh-close]')) { close(); return; }
    var delThumb = t.closest('[data-vh-del]');
    if (delThumb) { e.stopPropagation(); deleteVersion(delThumb.dataset.vhDel); return; }
    if (t.closest('[data-vh-del-cur]')) {
      var curIt = cur.items[cur.sel];
      if (curIt && !curIt.runtime && curIt.url) deleteVersion(curIt.url);
      return;
    }
    if (t.closest('[data-vh-del-picked]')) {
      deleteVersions(pickedItems().map(function (x) { return x.url; }));
      return;
    }
    if (t.closest('[data-vh-slide]')) { openSlideCompare(); return; }
    var thumbBtn = t.closest('[data-vh-thumb]');
    if (thumbBtn) { setSel(thumbBtn.dataset.vhThumb); return; }
    var cell = t.closest('[data-vh-pick-cell]');
    if (cell && cur.cmp) { setSel(cell.dataset.vhPickCell); return; }
    var setBtn = t.closest('[data-vh-set]');
    if (setBtn) { adopt(setBtn.dataset.vhSet); return; }
    if (t.closest('[data-vh-adopt]')) {
      var it = cur.items[cur.sel];
      if (!it) return;
      if (it.runtime === 'running') { cancelRun(it); return; }
      if (!it.runtime) adopt(it.url);
      return;
    }
    if (t.closest('[data-vh-cmp]')) { toggleCmp(); return; }
    if (t.closest('[data-vh-all]')) {
      /* 最多 4 屏：再多谁也看不清，取最新 4 个「有产物」的版本 */
      cur.picks = {};
      cur.items.filter(function (x) { return !x.runtime; }).slice(-4)
        .forEach(function (x) { cur.picks[x.url] = true; });
      paint();
      return;
    }
    if (t.closest('[data-vh-none]')) { cur.picks = {}; paint(); return; }
    if (t.closest('[data-vh-sync]')) { syncPlay(); return; }
    if (t.closest('[data-vh-sound]')) { cycleSound(); return; }
    var solo = t.closest('[data-vh-solo]');
    if (solo) { soloSound(solo.dataset.vhSolo); return; }
    if (t.closest('[data-vh-diff]')) { cur.diff = !cur.diff; paint(); return; }
    if (t.closest('[data-vh-board]')) { cur.board = !cur.board; paint(); return; }
    var dir = t.closest('[data-vh-dir]');
    if (dir) {
      var step = dir.dataset.vhDir === 'next' ? 1 : -1;
      var next = cur.sel + step;
      if (next >= 0 && next < cur.items.length) { cur.sel = next; paint(); }
      return;
    }
    var cp = t.closest('[data-vh-copy]');
    if (cp) { copyText(cp.dataset.vhCopy, '已复制工作编号'); return; }
    var cpSeed = t.closest('[data-vh-copy-seed]');
    if (cpSeed) { copyText(cpSeed.dataset.vhCopySeed, '已复制种子'); return; }
    var fixSeed = t.closest('[data-vh-fix-seed]');
    if (fixSeed) { fixSeedFor(cur.node, fixSeed.dataset.vhFixSeed, false); return; }
    var rerunSeed = t.closest('[data-vh-rerun-seed]');
    if (rerunSeed) { fixSeedFor(cur.node, rerunSeed.dataset.vhRerunSeed, true); return; }
    if (t.closest('[data-vh-copy-prompt]')) {
      copyText((cur.items[cur.sel] || {}).prompt || '', '已复制这一版的提示词');
      return;
    }
    if (t === mask) close();
  }

  function onCardChange(e) {
    var box = e.target.closest('[data-vh-pick]');
    if (!box) return;
    var picked = pickedItems().length;
    if (box.checked && picked >= 4) {
      box.checked = false;
      toast('最多同时对比 4 版', true);
      return;
    }
    if (box.checked) cur.picks[box.dataset.vhPick] = true;
    else delete cur.picks[box.dataset.vhPick];
    paint();
  }

  function onKey(e) {
    if (!mask || mask.hidden) return;
    if (window.__cmp2 && window.__cmp2.isOpen && window.__cmp2.isOpen()) return;
    if (document.querySelector('.cdlg-mask:not([hidden])')) return;
    if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
    if (cur.cmp) return;
    if (e.key === 'ArrowLeft' && cur.sel > 0) { e.stopPropagation(); cur.sel -= 1; paint(); }
    if (e.key === 'ArrowRight' && cur.sel < cur.items.length - 1) { e.stopPropagation(); cur.sel += 1; paint(); }
  }

  /* --------------------------- 每秒对一次任务账 --------------------------- */
  /* 生成中那一条的进度由上游 waitTask 写进 state.running；这里只做「读 + 局部更新」，
     不重新 paint，免得每秒把正在看的视频打断。版本落地 / 任务失败才整屏重画。 */
  var tickTimer = 0;

  function startTick() {
    stopTick();
    tickTimer = setInterval(tick, 1000);
  }

  function stopTick() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
  }

  function tick() {
    if (!mask || mask.hidden || !cur.node) return;
    var fresh = entriesOf(cur.node);
    var sigOf = function (list) { return list.map(keyOf).join('|'); };
    if (sigOf(fresh) !== sigOf(cur.items)) {
      var keepKey = keyOf(cur.items[cur.sel] || {});
      var idx = fresh.findIndex(function (x) { return keyOf(x) === keepKey; });
      cur.items = fresh;
      cur.sel = idx >= 0 ? idx : Math.max(0, fresh.length - 1);
      paint();
      return;
    }
    var it = cur.items[cur.sel] || {};
    if (it.runtime !== 'running') return;
    var s = st();
    var run = s && s.running && s.running[cur.node.id];
    if (!run) return;
    it.progress = run.progress || null;
    var txt = mask.querySelector('[data-vh-run-text]');
    if (txt) txt.textContent = runStatusOf(it);
    var bar = mask.querySelector('[data-vh-run-bar]');
    if (bar) bar.style.width = runWidth(it);
    var used = mask.querySelector('[data-vh-run-used]');
    if (used) used.textContent = fmtClock(runUsed(it));
  }

  /* -------------------------------- 开关 -------------------------------- */
  function open(id) {
    var n = nodeOf(id);
    if (!n) { toast('找不到这个节点', true); return false; }
    var items = entriesOf(n);
    if (!items.length) { toast('这个节点还没有生成结果'); return false; }
    ensureDom();
    cur.node = n;
    cur.items = items;
    cur.cmp = false;
    cur.picks = {};
    cur.diff = false;
    cur.board = false;
    cur.sound = 'mute';
    clampSizeToViewport();       // 窗口可能在关闭期间被拉小
    /* 正在跑的优先选中：用户点「版本」多半就是想看这一单到哪一步了 */
    var runIdx = items.findIndex(function (x) { return x.runtime === 'running'; });
    var finIdx = items.findIndex(function (x) { return x.final; });
    cur.sel = runIdx >= 0 ? runIdx : (finIdx >= 0 ? finIdx : items.length - 1);
    mask.hidden = false;
    paint();
    startTick();
    return true;
  }

  function close() {
    if (!mask) return;
    stopResizeDrag();
    stopTick();
    mask.hidden = true;
    mask.querySelectorAll('video, audio').forEach(function (v) { try { v.pause(); } catch (e) { } });
    cur.node = null;
    cur.items = [];
  }

  /* ------------------------------ 入口接线 ------------------------------ */
  function injectCss() {
    if (document.querySelector('link[data-vh-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-vh-css', '1');
    document.head.appendChild(link);
  }

  /* dock「版本」按钮：捕获阶段截住，换成这个落地页（语音仍走 dock 原生浮层） */
  function hookDock() {
    document.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('[data-nd="hist"]');
      if (!btn) return;
      var host = (window.__nd && window.__nd.host) ? window.__nd.host() : '';
      var n = host ? nodeOf(host) : null;
      if (!n || kindOf(n) === 'audio') return;
      e.preventDefault();
      e.stopPropagation();
      open(n.id);
    }, true);
  }

  /* 面板开着但 state.panelId 被 dock 收走了（syncPanelTakeover）：按历史条里的
     素材地址反查是哪个节点，别让「详情」变成死按钮 */
  function nodeFromHistoryDom(box) {
    var urls = [];
    box.querySelectorAll('[data-img-hist],[data-ver-url],[data-img-check],[data-ver-check]')
      .forEach(function (b) {
        var u = b.dataset.imgHist || b.dataset.verUrl || b.dataset.imgCheck || b.dataset.verCheck;
        if (u) urls.push(u);
      });
    if (!urls.length) return null;
    var s = st();
    if (!s) return null;
    return (s.nodes || []).find(function (n) {
      return itemsOf(n).some(function (x) { return urls.indexOf(x.url) >= 0; });
    }) || null;
  }

  /* 上游面板「生成历史」标题栏加一个「详情」，两边入口一致 */
  function hookPanel() {
    var box = document.getElementById('panelHistory');
    if (!box) return;
    var attach = function () {
      var head = box.querySelector('.h3-hist-head');
      if (!head || head.querySelector('[data-vh-open]')) return;
      var b = document.createElement('button');
      b.className = 'h3-hist-cmp';
      b.setAttribute('data-vh-open', '1');
      b.textContent = '详情';
      b.title = '大图 + 参数详情 + 多版本对比';
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var s = st();
        var n = (s && s.panelId) ? nodeOf(s.panelId) : null;
        if (!n) n = nodeFromHistoryDom(box);
        if (!n) { toast('先点一个节点，再打开它的版本历史', true); return; }
        open(n.id);
      });
      head.appendChild(b);
    };
    new MutationObserver(attach).observe(box, { childList: true, subtree: true });
    attach();
  }

  function boot() {
    if (window.__vhist) return;
    injectCss();
    ensureDom();
    hookDock();
    hookPanel();
    /* 现场快照要一直盯着：用户点生成时窗口可能没开，等开到历史页才记就晚了 */
    watchRuns();
    setInterval(watchRuns, 1500);
    window.__vhist = {
      version: VERSION,
      open: open,
      close: close,
      isOpen: function () { return !!(mask && !mask.hidden); },
      current: function () {
        return { nodeId: cur.node && cur.node.id, items: cur.items.length, sel: cur.sel,
                 cmp: cur.cmp, picks: pickedItems().length, board: cur.board, size: cur.size };
      },
      adopt: adopt,
      deleteVersion: deleteVersion,
      deleteVersions: deleteVersions,
      slideCompare: openSlideCompare,
      itemsOf: itemsOf,
      toggleCompare: toggleCmp,
      picks: function () { return pickedItems().map(function (x) { return x.url; }); },
      setSize: function (w, h) {
        cur.board = false;
        cur.size = { w: Number(w) || 0, h: Number(h) || 0 };
        cur.pos = null;
        applyBox();
      },
      resetSize: resetSize,
      /* 排查看：某次生成的现场（提示词/参数/素材连线）记到了什么 */
      runs: function (nodeId) { return loadRuns()[nodeId] || []; }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
