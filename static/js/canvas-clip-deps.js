/* canvas-clip-deps.js —— 复制节点：可选「仅选中 / 连同上游依赖」，运行中任务接续
 *
 * 2026-12-28 用户反馈（三个问题里的两个）：
 *   · 「复制，粘贴节点会重新复制一遍资产卡」—— 基线 copyNode 固定把一级上游素材
 *     一起塞进剪贴板，粘出来就多一张旧素材卡。这里在复制前问一档：
 *     只复制选中的节点，还是连同全部上游依赖（递归）。没有上游依赖时不弹窗。
 *   · 「而且进行中的任务也丢失」—— 基线 clipboardPayload 把运行期字段剥得很干净，
 *     复制一个正在生成的节点，粘出来的新卡是静止的空壳。这里在复制时给运行中的
 *     节点带一份 `_clipTask`（只活在本地的剪贴板 payload 里，粘的时候基线会剥掉），
 *     粘贴后由 afterPaste 把任务接回副本：基线生成任务走 __h3.resumePendingTasks(新id)，
 *     派生/媒体工具占位任务走 __mt.trackPending。
 *
 * 接线（基线偏移见 AGENTS §7.1 第 16 处）：
 *   · __h3.copyNode / __msel.copySelected → window.__clipDeps.copy(ids)（返回真 = 已接管）
 *   · pasteNodeAt → window.__clipDeps.afterPaste(added, map, box)
 *
 * 约束：R3 —— 不改基线也能单独撤掉本文件；弹窗用站内 siteChoose（缺席则只复制选中）。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.28.1';
  var CLIP_KEY = 'h3.nodeClipboard';
  var CLIP_API = '/api/clipboard';
  /* 运行期字段一律不进剪贴板：粘出来的必须是干净节点。
     pending 是派生任务占位卡的运行态（含 taskId / retry），复制时由 _clipTask 另行携带。 */
  var RUNTIME_KEYS = ['_pending', 'running', 'error', 'progress', 'taskId', '_clipTask', 'pending'];

  function h3() { return window.__h3 || null; }
  function state() { var h = h3(); return (h && h.state) || null; }

  function nodeById(id) {
    var s = state();
    var list = (s && s.nodes) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) return list[i];
    }
    return null;
  }

  function toast(msg, bad) {
    var h = h3();
    if (h && typeof h.toast === 'function') {
      try { h.toast(msg, !!bad); return; } catch (e) { /* 落到 dom 兜底 */ }
    }
    try {
      if (window.TingyinDOM && typeof window.TingyinDOM.toast === 'function') {
        window.TingyinDOM.toast(msg, !!bad);
      }
    } catch (e) { /* 没 toast 也不影响复制 */ }
  }

  function canvasId() {
    try {
      var s = state();
      if (s && s.canvas && s.canvas.id) return String(s.canvas.id);
      var loc = window.location || {};
      if (loc.search && typeof URLSearchParams === 'function') {
        var q = new URLSearchParams(loc.search).get('id');
        if (q) return q;
      }
      var m = String(loc.pathname || '').match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function titleOf(n) {
    var h = h3();
    var t = '';
    if (h && typeof h.nodeTitle === 'function') {
      try { t = h.nodeTitle(n) || ''; } catch (e) { t = ''; }
    }
    return String(t || n.title || n.name || n.type || n.id || '').slice(0, 16);
  }

  function namesOf(ids) {
    var names = (ids || []).map(function (id) {
      var n = nodeById(id);
      return n ? titleOf(n) : id;
    });
    if (!names.length) return '';
    var head = names.slice(0, 5).join('、');
    return names.length > 5 ? head + ' 等 ' + names.length + ' 个' : head;
  }

  /* 上游依赖闭包：沿 state.connections 的 to → from 递归，返回选中集之外的全部上游节点。
     生成节点与素材节点都算（选「连同依赖」时连线一起带走，粘贴后整条链完整）。 */
  function closureOf(ids) {
    var s = state();
    var live = {};
    ((s && s.nodes) || []).forEach(function (n) { if (n && n.id) live[n.id] = n; });
    var seen = {};
    var queue = [];
    (ids || []).forEach(function (id) {
      if (live[id] && !seen[id]) { seen[id] = 1; queue.push(id); }
    });
    var deps = [];
    while (queue.length) {
      var cur = queue.shift();
      ((s && s.connections) || []).forEach(function (c) {
        if (!c || c.to !== cur) return;
        var from = c.from;
        if (!from || seen[from] || !live[from]) return;
        seen[from] = 1;
        deps.push(from);
        queue.push(from);
      });
    }
    return deps;
  }

  /* 这个节点身上有没有「可接续的运行中任务」：
     · base    —— 基线生成任务，待接清单 h3.pending.<canvas> 里有行（图片/视频/语音）；
     · derived —— 派生/媒体工具占位卡，n.pending 带 taskId 且未失败。 */
  function taskOf(n) {
    if (!n || !n.id) return null;
    var h = h3();
    var row = null;
    try { row = (h && typeof h.pendingOf === 'function') ? h.pendingOf(n.id) : null; } catch (e) { row = null; }
    if (row && row.taskId) {
      var copy;
      try { copy = JSON.parse(JSON.stringify(row)); } catch (e) { return null; }
      return { kind: 'base', row: copy };
    }
    var p = n.pending;
    if (p && p.taskId && !p.failed) {
      var retry = null;
      if (p.retry) {
        try { retry = JSON.parse(JSON.stringify(p.retry)); } catch (e) { retry = null; }
      }
      var detail = null;
      if (p.detail) {
        try { detail = JSON.parse(JSON.stringify(p.detail)); } catch (e) { detail = null; }
      }
      return {
        kind: 'derived',
        taskId: String(p.taskId),
        startedAt: Number(p.t0) > 0 ? Number(p.t0) : Date.now(),
        label: String(p.label || '任务'),
        out: p.kind === 'image' ? 'image' : 'video',
        detail: detail,
        retry: retry
      };
    }
    return null;
  }

  function cloneNode(n) {
    var copy;
    try { copy = JSON.parse(JSON.stringify(n)); } catch (e) { return null; }
    RUNTIME_KEYS.forEach(function (k) { delete copy[k]; });
    return copy;
  }

  /* 组剪贴板盒：与基线 clipGraph 同格式 {v:2, at, from, anchor, nodes, connections}。
     anchor 用第一个选中节点（粘贴落点按它对齐）。 */
  function buildBox(selectedIds, depIds) {
    var s = state();
    var ids = [];
    var seen = {};
    (selectedIds || []).concat(depIds || []).forEach(function (id) {
      if (!id || seen[id]) return;
      if (!nodeById(id)) return;
      seen[id] = 1;
      ids.push(id);
    });
    var nodes = [];
    ids.forEach(function (id) {
      var n = nodeById(id);
      var copy = cloneNode(n);
      if (!copy) return;
      var t = taskOf(n);
      if (t) copy._clipTask = t;
      nodes.push(copy);
    });
    var connections = ((s && s.connections) || []).filter(function (c) {
      return c && seen[c.from] && seen[c.to];
    }).map(function (c) { return JSON.parse(JSON.stringify(c)); });
    return {
      v: 2,
      at: Date.now(),
      from: canvasId(),
      anchor: selectedIds[0] || ids[0],
      nodes: nodes,
      connections: connections
    };
  }

  function writeBox(box) {
    try { localStorage.setItem(CLIP_KEY, JSON.stringify(box)); } catch (e) { /* 服务端还有一份 */ }
    try {
      fetch(CLIP_API, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(box)
      }).catch(function () { });
    } catch (e) { /* 服务端副本失败不影响本地粘贴 */ }
  }

  function notify(box, depCount) {
    var n = box.nodes.length;
    var msg = '已复制 ' + n + ' 个节点'
      + (depCount ? '（含 ' + depCount + ' 个上游依赖）' : '')
      + (box.connections.length ? ' · ' + box.connections.length + ' 条连线' : '')
      + '（Ctrl+V 粘贴）';
    toast(msg);
  }

  function finishCopy(list, deps) {
    var box = buildBox(list, deps);
    if (!box.nodes.length) return;
    writeBox(box);
    notify(box, deps && deps.length ? deps.length : 0);
  }

  /* 有上游依赖才问一档：默认第一项「仅选中」——回车就是最安全的那档（不多出旧素材卡）。 */
  function askDeps(list, deps) {
    var total = list.length + deps.length;
    var answer = null;
    if (typeof window.siteChoose === 'function') {
      try {
        answer = window.siteChoose({
          title: '复制节点',
          message: '选中的节点连着上游依赖：只带走选中的节点，还是连同依赖一起复制？',
          note: '上游依赖：' + namesOf(deps),
          items: [
            { label: '仅复制选中的 ' + list.length + ' 个节点',
              meta: '不带上游依赖，粘贴后不会多出旧素材卡' },
            { label: '连同全部依赖节点（共 ' + total + ' 个）',
              meta: '上游依赖 ' + deps.length + ' 个，连线与素材一并带走' }
          ]
        });
      } catch (e) { answer = null; }
    }
    if (!answer || typeof answer.then !== 'function') {
      finishCopy(list, []);     // 没有弹窗能力：按最安全的一档（仅选中）复制
      return;
    }
    answer.then(function (idx) {
      if (idx === 1) finishCopy(list, deps);
      else if (idx === 0) finishCopy(list, []);
      /* null / false = 取消：不写剪贴板 */
    }).catch(function () { });
  }

  /* 复制入口（基线 copyNode / 多选 copySelected 调）：
     返回真 = 已接管（含弹窗待选、用户取消），调用方直接 return，别再走基线那份；
     返回 false = 没有有效节点，让调用方按原路收尾。 */
  function copy(ids) {
    var list = [];
    (ids || []).forEach(function (id) {
      if (id && list.indexOf(id) < 0 && nodeById(id)) list.push(id);
    });
    if (!list.length) return false;
    var deps = closureOf(list);
    if (!deps.length) {
      finishCopy(list, []);
      return true;
    }
    askDeps(list, deps);
    return true;
  }

  /* 基线待接（图片/视频/语音）：把任务号登记到副本名下，再把这一条接回来。
     startedAt 用原任务的（addPending / resumePendingTasks 都认，见 §7.1 第 16 处）。 */
  function resumeBase(n, row) {
    var h = h3();
    var taskId = String((row && row.taskId) || '');
    if (!h || !taskId) return;
    var startedAt = Number(row.startedAt) > 0 ? Number(row.startedAt) : Date.now();
    var meta = {};
    Object.keys(row).forEach(function (k) { if (k !== 'taskId') meta[k] = row[k]; });
    meta.startedAt = startedAt;
    try { if (typeof h.addPending === 'function') h.addPending(n.id, taskId, meta); } catch (e) { /* 见下 */ }
    try { if (typeof h.setRunning === 'function') h.setRunning(n.id, true); } catch (e) { /* 见下 */ }
    var st = h.state;
    if (st && st.running && st.running[n.id]) st.running[n.id].startedAt = startedAt;
    try {
      if (typeof h.resumePendingTasks === 'function') {
        var p = h.resumePendingTasks(n.id);
        if (p && typeof p.catch === 'function') p.catch(function () { });
      }
    } catch (e) { /* 接不回来时副本停在「生成中」，刷新后 resumePendingTasks 还会再试 */ }
  }

  /* 重试说明里的 snapshot 要改指副本 / 当前画布，失败卡上的「重试」才不会把请求发回原节点。 */
  function retryFor(spec, newId) {
    if (!spec || !spec.url) return null;
    var copy;
    try { copy = JSON.parse(JSON.stringify(spec)); } catch (e) { return null; }
    if (copy.body && typeof copy.body === 'object') {
      var snap = copy.body.snapshot;
      snap = (snap && typeof snap === 'object') ? snap : (copy.body.snapshot = {});
      snap.canvas_id = canvasId();
      snap.node_id = newId;
    }
    return copy;
  }

  /* 派生命中（插帧 / 超分 / 蒙版 / 扩图 / 工具链占位卡）：写回 n.pending 并接上 trackPending。 */
  function resumeDerived(n, t) {
    var taskId = String(t.taskId || '');
    if (!taskId) return;
    var label = String(t.label || '任务');
    var kind = t.out === 'image' ? 'image' : 'video';
    var startedAt = Number(t.startedAt) > 0 ? Number(t.startedAt) : Date.now();
    var retry = retryFor(t.retry, n.id);
    n.pending = { label: label, taskId: taskId, t0: startedAt, kind: kind };
    if (t.detail) n.pending.detail = t.detail;
    if (retry) n.pending.retry = retry;
    var h = h3();
    if (h && typeof h.scheduleSave === 'function') {
      try { h.scheduleSave(); } catch (e) { /* 落盘失败不影响进度 */ }
    }
    var mt = window.__mt;
    if (mt && typeof mt.trackPending === 'function') {
      try { mt.trackPending(n, taskId, label, kind, retry); } catch (e) { /* 刷新后 resumePending 兜底 */ }
    }
  }

  /* 粘贴完成（baseline pasteNodeAt 在节点入 state、连线重映射之后调）：
     box.nodes 里带 _clipTask 的原节点 → map 找到副本 → 接回同一条任务。 */
  function afterPaste(added, map, box) {
    var list = (box && Array.isArray(box.nodes) && box.nodes.length)
      ? box.nodes : (box && box.node ? [box.node] : []);
    var byId = {};
    (added || []).forEach(function (n) { if (n && n.id) byId[n.id] = n; });
    list.forEach(function (src) {
      if (!src || !src._clipTask) return;
      var newId = '';
      try { newId = (map && typeof map.get === 'function') ? String(map.get(src.id) || '') : ''; } catch (e) { newId = ''; }
      var n = byId[newId];
      if (!n) return;
      var t = src._clipTask;
      if (t && t.kind === 'base') resumeBase(n, t.row || {});
      else if (t && t.kind === 'derived') resumeDerived(n, t);
    });
  }

  window.__clipDeps = {
    version: VERSION,
    copy: copy,
    afterPaste: afterPaste,
    closureOf: closureOf
  };
})();
