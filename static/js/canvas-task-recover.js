/* canvas-task-recover.js —— 把「跑完了但没落进画布」的产物从任务账本补回历史
 *
 * 为什么需要这一层
 * ---------------
 * 生成结果以前只有一条接回路径：浏览器 localStorage 的 `h3.pending.<canvas>`
 * （基线 applyVideoResult / resumePendingTasks）。这条链一断，服务端任务明明
 * succeeded、产物文件躺在 assets/output，画布上却什么都没有：
 *   · 长跑任务期间刷新 / 关页，账本在 finally 里被清掉；
 *   · 服务重启，前端那一次轮询抛错，catch 之后同样 clearPending。
 * 用户看到的就是「生成历史没了」，而且**没有任何入口能找回来**——产物还在，
 * 只是没人把它写进节点的版本池。
 *
 * 服务端任务账本（`/api/gen/tasks`，按 canvas_id / node_id 查）是唯一可信的
 * 一本账：打开画布时对一次，缺的补回来。补过哪条任务记在节点 `__taskRecovered`
 * 上（与画布一起存盘），所以用户手动删掉某一版之后，不会被下次加载又塞回来。
 *
 * 边界
 * ----
 * 只补「画布上确实没有的」产物，按 URL 去重；不改已有版本、不改用户选的最终版；
 * 只有「节点被标成 failed 但没有失败原因」（= 中断，不是真跑挂）时才顺手改回 done。
 *
 * 为什么不只在打开画布时对一次（2026-12-13）
 * ------------------------------------------
 * 基线那条等待链是 `await sleep(1000)` 的**页面内定时器**
 * （h3-canvas.js:6169 waitTask → sleep = setTimeout）。页面被切走超过 5 分钟，
 * Chrome 的 intensive throttling 把它压到每分钟最多一次；再久一点（省电 / 冻结）
 * 直接归零。视频任务正好 5 分钟以上，于是「后端早就 succeeded，画布却要等人把窗口
 * 抬回来才回填」——用户看到的就是「生成很久了不会自动回填，定位到窗口才回填」。
 * 图片任务几十秒，撞不到这个阈值，所以只有视频有这个毛病。
 *
 * 这里因此把对账从「打开时一次」改成「持续心跳」：Worker 心跳 + 页面重新可见 /
 * 窗口重新聚焦。补入的产物与基线同一条去重口径（URL），基线醒来后再 apply 一次
 * 也不会多出版本（applyImageResult / applyVideoResult 都按 URL 去重）。
 */
(function () {
  'use strict';

  /* 产物类别 → 账本 result_preview 的键 + 节点侧写入口 */
  var KINDS = {
    video: 'videos',
    audio: 'audios',
    image: 'images'
  };

  function canvasId() {
    try {
      var q = new URLSearchParams(location.search).get('id');
      if (q) return q;
      var m = location.pathname.match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function h3() { return window.__h3 || null; }

  function toast(msg, bad) {
    var h = h3();
    if (h && h.toast) h.toast(msg, bad); else console.log('[recover]', msg);
  }

  /* 节点类型：按结构判，不看标题（标题是用户起的） */
  function kindOf(n) {
    if (!n) return '';
    if (n.type === 'voice') return 'audio';
    if (Array.isArray(n.segments) && n.segments.length) return 'video';
    if (n.type === 'image' || n.type === 'output') return 'image';
    return '';
  }

  function segOf(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    return segs.find(function (s) { return s.id === n.selectedSegmentId; }) || segs[0] || null;
  }

  function urlsOf(list) {
    var out = [];
    (list || []).forEach(function (it) {
      var u = typeof it === 'string' ? it : (it && it.url);
      if (u) out.push(String(u).split('?')[0]);
    });
    return out;
  }

  /* 节点上已经有的产物 URL（三类各自的池） */
  function haveOf(n, kind) {
    var have = new Set();
    if (kind === 'video') {
      (n.segments || []).forEach(function (s) {
        urlsOf(s.results).forEach(function (u) { have.add(u); });
        urlsOf([s.result]).forEach(function (u) { have.add(u); });
      });
    } else if (kind === 'audio') {
      urlsOf(n.history).forEach(function (u) { have.add(u); });
    } else {
      urlsOf(n.images).forEach(function (u) { have.add(u); });
    }
    return have;
  }

  /* 往节点里写：三类共用一套入参（url / 提示词 / 种子 / 时间），落点各不相同
   *
   * 图片节点必须顺手把「最终版」指到补回来的这张：卡片只认 `n.finalUrl`，
   * 不指就等于补了看不见（`finalImageUrl` 只在 finalUrl 为空时兜底取最后一条，
   * 而翻页索引 `state.imgIndex` 会停在旧值上）。视频那边 `seg.result` 已经是落点。
   *
   * 运行态只在「这个节点没在等别的任务」时才收尾：同一节点连跑两次时，第一次的
   * 产物被补回来不该把第二次正在跑的转圈收掉。 */
  function put(n, kind, rows, taskId) {
    var seg = kind === 'video' ? segOf(n) : null;
    var cur = (h3() && h3().pendingTaskOf) ? String(h3().pendingTaskOf(n.id) || '') : '';
    var mine = !cur || (taskId && cur === taskId);
    rows.forEach(function (row) {
      if (kind === 'video' && seg) {
        seg.results = Array.isArray(seg.results) ? seg.results : [];
        /* 新的放最前（与 applyVideoResult 的次序一致：results[0] 是最新一版） */
        seg.results.unshift(row);
        if (!seg.result || !seg.result.url) seg.result = { url: row.url, kind: 'video' };
      } else if (kind === 'audio') {
        n.history = Array.isArray(n.history) ? n.history : [];
        n.history.push(row);
      } else {
        n.images = Array.isArray(n.images) ? n.images : [];
        n.images.push(row);
        n.finalUrl = row.url;
        var s = (h3() || {}).state;
        if (s && s.imgIndex) s.imgIndex[n.id] = n.images.length - 1;
      }
    });
    if (mine) { n.runStatus = 'done'; n.runError = ''; }
  }

  /* 旧版本里可能已经存了「120 字摘要」当提示词快照（服务端列表行以前只给摘要，
     自愈又把它原样写进了版本池）。账本原文还在，且旧值确实是原文的前缀，就就地补全：
     只修「截断」和「没有快照」两种，用户手改过的文字一个字都不碰。 */
  function healPrompt(n, kind, url, full) {
    if (!full) return 0;
    var box = kind === 'video' ? (((segOf(n) || {}).results) || [])
      : kind === 'audio' ? (n.history || []) : (n.images || []);
    var fixed = 0;
    box.forEach(function (r) {
      if (!r || String(r.url || '').split('?')[0] !== url) return;
      var old = String(r.prompt || '');
      if (!old || (old.length <= 120 && full.length > old.length && full.indexOf(old) === 0)) {
        r.prompt = full;
        fixed += 1;
      }
    });
    return fixed;
  }

  /* 一行任务 → 一个版本对象
   *
   * 时间口径按「完成时刻」写（= 提交时刻 + 这轮耗时），并把这轮耗时一起带上：
   * 版本角标要显示的是「这一版什么时候出的、跑了多久」，写提交时刻会差出一整轮
   * （视频 5 分钟差得很显眼）。`run_s` 是账本自己算好的秒数，不用前端再猜。 */
  function versionOf(n, kind, watch) {
    var seg = kind === 'video' ? segOf(n) : null;
    var start = Number(watch.created_at || 0);
    var runS = Number(watch.run_s || 0);
    var ts = start ? (start + runS) * 1000 : 0;
    return {
      url: watch.url,
      kind: kind,
      name: watch.url.split('/').pop(),
      createdAt: ts,
      ts: ts,
      runMs: runS > 0 ? runS * 1000 : 0,
      duration: Number((seg && (seg.duration || n.duration)) || 0) || 0,
      prompt: String(watch.prompt || ''),
      model: String(watch.model_id || '')
    };
  }

  var busy = false;

  /* 账本索引：产物 URL → 那一轮的时长 / 完成时刻，节点 → 最近一条任务。
   *
   * 为什么要有这一层（2026-12-13 用户「所有节点都需要完成或开始时间和耗时」）：
   * 画布上写进版本池的字段并不齐 —— 视频版本只有 createdAt（没有 runMs，只有最新
   * 一版的 `seg.lastRunSecs`），工具派生出来的图（扩图 / 元素移除…）连操作日志都没有，
   * 于是卡面只能显示时间、显示不出耗时。而**账本每一行都记了 run_s 与产物清单**，
   * 按 URL 反查一次就能补齐，不用改画布 JSON、也不用给媒体条目新增字段。
   *
   * 只读：索引本身不落盘，随每次拉账本重建（`stampOf` 那边按需取）。 */
  var ledger = { byUrl: new Map(), byNode: new Map(), byNodeDone: new Map(), at: 0 };

  function indexLedger(rows) {
    var byUrl = new Map(), byNode = new Map(), byNodeDone = new Map();
    (rows || []).forEach(function (row) {
      var nodeId = String(row.node_id || '');
      var start = Number(row.created_at || 0);
      var runS = Number(row.run_s || 0);
      var status = String(row.status || '');
      if (nodeId && start) {
        var cell = {
          taskId: String(row.task_id || row.id || ''),
          status: status,
          start: start,
          runMs: runS > 0 ? runS * 1000 : 0,
          at: runS ? (start + runS) * 1000 : 0
        };
        var prev = byNode.get(nodeId);
        if (!prev || start >= prev.start) byNode.set(nodeId, cell);
        /* 还留一条「最近一次结束的」：节点没在跑、账本最后一行却是 running
           （刷新撞上 POST 往返留下的死壳）时，用它而不是空着 */
        if (status !== 'running' && start) {
          var done = byNodeDone.get(nodeId);
          if (!done || start >= done.start) byNodeDone.set(nodeId, cell);
        }
      }
      if (status !== 'succeeded' || !start) return;
      var preview = row.result_preview || {};
      Object.keys(preview).forEach(function (k) {
        (preview[k] || []).forEach(function (u) {
          var url = String(u).split('?')[0];
          if (!url) return;
          byUrl.set(url, {
            nodeId: nodeId,
            start: start,
            runMs: runS > 0 ? runS * 1000 : 0,
            at: runS ? (start + runS) * 1000 : 0
          });
        });
      });
    });
    ledger = { byUrl: byUrl, byNode: byNode, byNodeDone: byNodeDone, at: Date.now() };
  }

  /* 心跳调用带一道「别抢基线」的门槛：正常节奏下基线的 waitTask 每秒一查，
   * 任务一成功它立刻 apply（还会写操作日志、切最终版）。只有它被节流/冻结、
   * 结果落地 8 秒还没人接，才轮到这边补 —— 那时才算真的「断链」。 */
  var SETTLE_MS = 8000;

  async function once(opts) {
    if (busy) return;
    var h = h3();
    var cid = canvasId();
    if (!h || !cid || !Array.isArray(h.state.nodes) || !h.state.nodes.length) return;
    var settle = Number((opts && opts.settleMs) || 0) / 1000;
    busy = true;
    var added = 0, fixed = 0, healed = 0;
    try {
      /* `full=1` 是为了 `prompt_full`：列表行的 `prompt` 是 120 字摘要（任务中心
         一行够认人），而这里写进版本池的是「那一版的提示词快照」——用摘要就等于
         把这一版永久截断，采纳旧版还会截断后写回节点提示词（长提示词只剩开头）。 */
      var res = await fetch('/api/gen/tasks?canvas_id=' + encodeURIComponent(cid)
        + '&limit=50&full=1',
        { headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      var data = await res.json();
      var rows = (data && data.tasks) || [];
      /* 先建索引再补版本：索引是「耗时」的唯一外部来源，补出来的版本也用它 */
      indexLedger(rows);
      /* 老 → 新处理：unshift 之后最新的自然排在最前 */
      rows = rows.slice().sort(function (a, b) { return (a.created_at || 0) - (b.created_at || 0); });
      var dirty = false;
      rows.forEach(function (row) {
        if (String(row.status) !== 'succeeded') return;
        var nodeId = String(row.node_id || '');
        if (!nodeId) return;
        var n = h.state.nodes.find(function (x) { return x.id === nodeId; });
        if (!n) return;
        var kind = kindOf(n);
        if (!kind) return;
        var preview = (row.result_preview || {})[KINDS[kind]] || [];
        if (!preview.length) return;
        /* 刚跑完的这一小段留给基线的 waitTask：它一醒来就会自己 apply，
           这边先动手只会把「操作日志」那一行抢掉（产物本身按 URL 去重，不会重复）。 */
        if (settle) {
          var ended = (Number(row.created_at) || 0) + (Number(row.run_s) || 0);
          if (ended && (Date.now() / 1000 - ended) < settle) return;
        }
        var done = Array.isArray(n.__taskRecovered) ? n.__taskRecovered : [];
        var have = haveOf(n, kind);
        var fresh = [];
        var full = String(row.prompt_full || row.prompt || '');
        preview.forEach(function (u) {
          var url = String(u).split('?')[0];
          /* 已在版本池里的先补提示词（老版本可能只存了 120 字摘要） */
          if (have.has(url)) { healed += healPrompt(n, kind, url, full); return; }
          var watch = { url: url, created_at: row.created_at,
                        run_s: row.run_s,
                        prompt: full,
                        model_id: row.model_id };
          fresh.push(versionOf(n, kind, watch));
          have.add(url);
        });
        if (healed) dirty = true;
        var taskId = String(row.task_id || row.id || '');
        if (!fresh.length) {
          if (taskId && done.indexOf(taskId) < 0) { done.push(taskId); n.__taskRecovered = done; }
          return;
        }
        put(n, kind, fresh, taskId);
        if (taskId && done.indexOf(taskId) < 0) done.push(taskId);
        n.__taskRecovered = done;
        added += fresh.length;
        /* 节点被标成「失败」但没有原因 = 前端丢账本，不是真跑挂 */
        if (kind === 'video' && n.runStatus === 'failed' && !n.runError) {
          n.runStatus = 'done';
          fixed += 1;
        }
        dirty = true;
      });
      if (dirty) {
        h.render();
        if (h.scheduleSave) h.scheduleSave();
        var say = [];
        if (added) say.push('补回 ' + added + ' 个版本');
        if (healed) say.push('补齐 ' + healed + ' 个版本的提示词');
        toast('已从任务账本' + (say.length ? say.join('、') : '核对完成')
          + (fixed ? '（节点状态已修正）' : ''));
      }
    } catch (e) {
      /* 账本查不到不影响画布：静默跳过，别给用户报错 */
    } finally {
      busy = false;
    }
  }

  /* 有没有「在等结果」的节点：没有就不必每隔 20 秒问一次账本。
     判据与基线同一份（runStatus / state.running / 待接清单），不另造一套。 */
  function waiting() {
    var h = h3();
    var s = (h && h.state) || {};
    var nodes = Array.isArray(s.nodes) ? s.nodes : [];
    var run = s.running || {};
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n || !n.id) continue;
      if (n.runStatus === 'running' || run[n.id]) return true;
      if (h.pendingTaskOf && h.pendingTaskOf(n.id)) return true;
    }
    return false;
  }

  function beat() {
    if (!waiting()) return;
    once({ settleMs: SETTLE_MS });
  }

  /* 心跳计数：排障时总数一下就知道「是 Worker 活着、只是没东西可补」还是
     「Worker 根本没起来」（后者只剩前台那条兜底，长任务又回到要人抬窗口）。 */
  var beats = 0;

  /* 等基线把节点加载完再对账（boot 是异步拉画布的）。
     这一次不设 settle：刚打开画布，没有「基线正在等」可言，缺什么就补什么。 */
  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    var h = h3();
    if (h && Array.isArray(h.state.nodes) && h.state.nodes.length) {
      clearInterval(timer);
      once();
      return;
    }
    if (tries > 100) clearInterval(timer);   // 20s 还没画布就当空画布，别一直轮
  }, 200);

  /* Worker 心跳：隐藏页面的主线程定时器被 Chrome 压到每分钟一次、冻结时不跑，
     Worker 的定时器单独计，被压得没那么狠。建不起来（file:// / CSP 拦 Blob）
     就静默降级 —— 只剩下面那条兜底，行为退回「回到前台才补」。

     引用必须留在外层作用域：`var` 在 IIFE 里就是函数作用域，出了 try 还在，
     Worker 不会被回收掉（被回收 = 心跳静默停掉，最难查的那种）。 */
  var worker = null;
  try {
    var src = 'setInterval(function () { postMessage(1); }, 20000);';
    var blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    worker = new Worker(blobUrl);
    worker.onmessage = function () { beats += 1; beat(); };
    /* 立刻 revoke 会让个别浏览器在脚本还没取到时就把 URL 断掉：等它跑起来再收 */
    setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 10000);
  } catch (e) {
    worker = null;                // 没有 Worker 也能用，别让一条唤醒源缺失带倒整个对账
  }

  /* 页面重新可见 / 窗口重新聚焦：立刻补一次。基线那条链也会在同一拍醒来，
     所以这一次仍带 settle —— 正常情况它先接走，这边命中不到东西。 */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) beat();
  });
  window.addEventListener('focus', beat);
  /* 前台兜底：Worker 不可用时唯一还活着的唤醒源 */
  setInterval(beat, 30000);

  window.__h3Recover = {
    once: once,
    /* 自检出口（排查「怎么又要在后台等」时先看它）：
       worker=false → 心跳没起来，只剩前台兜底；beats 一直不涨 → 心跳也停了。 */
    status: function () { return { waiting: waiting(), worker: !!worker, beats: beats }; },
    /* 账本索引（只读）：`canvas-node-time.js` 用它补「版本上没有的耗时」。
       byUrl 按产物 URL 精确命中，byNode 给「没产物但跑过（失败 / 正在跑）」的节点兜底。 */
    ledger: function () { return ledger; }
  };
})();
