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

  /* 往节点里写：三类共用一套入参（url / 提示词 / 种子 / 时间），落点各不相同 */
  function put(n, kind, rows) {
    var seg = kind === 'video' ? segOf(n) : null;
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
      }
    });
  }

  /* 一行任务 → 一个版本对象 */
  function versionOf(n, kind, watch) {
    var seg = kind === 'video' ? segOf(n) : null;
    var ts = Number(watch.created_at || 0);
    return {
      url: watch.url,
      kind: kind,
      name: watch.url.split('/').pop(),
      createdAt: ts ? ts * 1000 : 0,
      ts: ts ? ts * 1000 : 0,
      duration: Number((seg && (seg.duration || n.duration)) || 0) || 0,
      prompt: String(watch.prompt || ''),
      model: String(watch.model_id || '')
    };
  }

  var busy = false;

  async function once() {
    if (busy) return;
    var h = h3();
    var cid = canvasId();
    if (!h || !cid || !Array.isArray(h.state.nodes) || !h.state.nodes.length) return;
    busy = true;
    var added = 0, fixed = 0;
    try {
      var res = await fetch('/api/gen/tasks?canvas_id=' + encodeURIComponent(cid) + '&limit=50',
        { headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      var data = await res.json();
      var rows = (data && data.tasks) || [];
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
        var done = Array.isArray(n.__taskRecovered) ? n.__taskRecovered : [];
        var have = haveOf(n, kind);
        var fresh = [];
        preview.forEach(function (u) {
          var url = String(u).split('?')[0];
          if (have.has(url)) return;
          var watch = { url: url, created_at: row.created_at, prompt: row.prompt,
                        model_id: row.model_id };
          fresh.push(versionOf(n, kind, watch));
          have.add(url);
        });
        var taskId = String(row.task_id || row.id || '');
        if (!fresh.length) {
          if (taskId && done.indexOf(taskId) < 0) { done.push(taskId); n.__taskRecovered = done; }
          return;
        }
        put(n, kind, fresh);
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
        toast('已从任务账本补回 ' + added + ' 个版本' + (fixed ? '（节点状态已修正）' : ''));
      }
    } catch (e) {
      /* 账本查不到不影响画布：静默跳过，别给用户报错 */
    } finally {
      busy = false;
    }
  }

  /* 等基线把节点加载完再对账（boot 是异步拉画布的） */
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

  window.__h3Recover = { once: once };
})();
