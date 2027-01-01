/* canvas-tool-flags.js —— 给「存量工具产物节点」补写 node.promptless。
 *
 * 2026-12-13 用户截图：老画布上那张放大出来的 4096 卡下面还顶着「这一镜要发生
 * 什么：人物、动作、情绪…」的提示词框，问「存量的需要人工改吗」。
 * 答案是不用人工改 —— 页面自己补。
 *
 * 为什么需要补：`node.promptless` 是这次改动之后**新建**节点才落盘的标记
 * （`__mt.derive({promptless:true})`）。改动之前落下的超分 / 放大结果卡上没有这个
 * 键，坞按「生成节点」兜底画，于是给了一张吃提示词的卡。存量卡不会自己长出新键，
 * 所以要么等用户一张张手改，要么按数据补回来 —— 这里选后者。
 *
 * 凭什么补（两边都是现成的数据，没有一份新名单）：
 *   · 「哪些应用不吃提示词」只有后端一份判据：`/api/tool-links` 候选上的
 *     `needs_prompt === false`（`tool_links_tiers._candidate()` 按参数里有没有
 *     prompt 判），经 `__toolLinks.promptlessIds()` 取；
 *   · 「这个节点是哪次任务产出来的」只有任务账本知道：行的 `node_id` ↔ `model_id`。
 *   两边交叉命中就补成 true 并落盘，之后刷新不再需要账本。
 *
 * 三条克制：
 *   1. **只补没标的**：已经有 `promptless` 的节点一个字段都不碰（true / false 都算
 *      用户或新链路的既有结论）。
 *   2. **查不到不猜**：账本里没有这个节点的产物记录，就留原样（宁可多一个提示词框，
 *      也不要把「吃提示词的节点」误判成不吃 —— 后者会让人以为提示词没生效）。
 *   3. **账本按需翻页**：`limit` 上限 100，只在「还有没定位到的节点」时继续翻，
 *      定位齐了立刻停；同一个 node_id 只查一次，不会每秒重扫。
 *   4. **改完就停**：只有真的写进字段（补 flag / 补标题）才算一轮有变化，才
 *      `scheduleSave`。已补过的节点再遇到就当没事发生 —— 否则本函数 1.5 秒跑一次，
 *      存盘会跟着 1.5 秒一轮，顶栏「未保存 / 已同步」来回跳（2026-12-13 用户报的
 *      就是这个），画布还会每 2 秒发一条 PUT。回归探针 `scripts/cdp_save_poll_check.py`。
 */
(function () {
  'use strict';

  if (window.__toolFlags) return;

  var PAGE = 100;        // 账本接口的单页上限
  var MAX_PAGES = 12;    // 兜底：最多翻 1200 条，够覆盖一年日常使用
  var TICK_MS = 1500;

  var state = {
    ids: null,           // model_id -> kind（不吃提示词的那批）
    map: null,           // node_id -> model_id（本次账本扫描结果）
    seen: {},            // node_id -> 已查过（账本翻完了也没有，就不再反复翻页）
    mapComplete: false,  // 账本是否已翻到底（翻到底了这张表才是权威）
    healed: [],          // 本次页面补过的节点 id
    scanning: false,
    started: false
  };

  function h3() { return window.__h3 || null; }

  function st() {
    var h = h3();
    return (h && h.state) || null;
  }

  /* 当前页面番号：画布切换时 state.nodes 会整批换掉，补写必须只落在「这一本」上，
     否则会把上一本的节点对象标脏、接着 scheduleSave 存到新画布里去。 */
  function pageCanvasId() {
    try {
      var q = new URLSearchParams(location.search).get('id');
      if (q) return q;
      var m = location.pathname.match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function canvasReady() {
    var s = st();
    if (!s || !Array.isArray(s.nodes) || !s.nodes.length) return null;
    var cur = s.canvas && s.canvas.id ? String(s.canvas.id) : '';
    var url = pageCanvasId();
    if (url && cur && cur !== url) return null;   // 还在装配 / 正在切本
    return s;
  }

  /* 有产物的节点才值得查账本：空卡、占位卡（pending）都不用管。 */
  function hasResult(n) {
    if (!n || n.pending) return false;
    if (Array.isArray(n.images) && n.images.length) return true;
    if (Array.isArray(n.results) && n.results.length) return true;
    return !!(n.finalUrl || n.finalPicked);
  }

  function isTool(n) {
    try {
      var ext = window.__extNodes;
      return !!(n && ext && ext.isTool && ext.isTool(n.type));
    } catch (e) { return false; }
  }

  /* 待补清单：没标过 + 有产物 + 不是工具节点 + 还没查过 */
  function targets(s) {
    return (s.nodes || []).filter(function (n) {
      return n && n.id && !n.promptless && !state.seen[n.id] && hasResult(n) && !isTool(n);
    });
  }

  function fetchPage(offset) {
    return fetch('/api/task-center/tasks?limit=' + PAGE + '&offset=' + offset)
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) { return (data && data.items) || []; });
  }

  /* 翻账本建 `node_id -> model_id`。账本是全站一份（不分画布），所以整页只翻一次，
     翻完记 `mapComplete`；之后换画布、换节点都直接查这张表，不再打接口。
     同一 node_id 有多条任务（重跑）时取最新那条 —— items 是按时间倒序的。 */
  function scan() {
    var map = state.map || {};

    function step(offset) {
      if (offset / PAGE >= MAX_PAGES) return Promise.resolve(map);
      return fetchPage(offset).then(function (rows) {
        if (!rows.length) { state.mapComplete = true; return map; }
        rows.forEach(function (row) {
          var nid = row && row.node_id ? String(row.node_id) : '';
          var mid = row && row.model_id ? String(row.model_id) : '';
          if (!nid || !mid || map[nid]) return;
          map[nid] = mid;
        });
        state.map = map;
        if (rows.length < PAGE) { state.mapComplete = true; return map; }
        return step(offset + PAGE);
      });
    }
    return step(0).then(function (out) { state.map = out; return out; })
      /* 翻页失败：表当成不完整，别拿半张表当权威（caller 看 mapComplete） */
      .catch(function () { return state.map || {}; });
  }

  function repaint(ids) {
    var nd = window.__nd;
    if (!nd) return;
    try {
      var host = nd.host && nd.host();
      if (!host || ids.indexOf(host.id) < 0) return;   // 当前没开着这张卡：下次选中自然是对的
      if (typeof nd.syncHost === 'function') nd.syncHost();
      if (typeof nd.syncPanelTakeover === 'function') nd.syncPanelTakeover();
    } catch (e) { }
  }

  /* 交叉比对并落盘。导出给验收直接用假数据跑这条判定（不真的翻账本）。

     两件事一起做，判据同一个（账本里的 model 属于「不吃提示词」那批）：
       · 没标的补 `promptless`；
       · 已经标了但名字长过卡头 24 字、标题被退化（早期补写只标了 flag 没修标题的
         节点也算在这里）→ 把名字收进 `title`。 */
  function apply(ids, map) {
    var s = canvasReady();
    if (!s || !ids || !map) return [];
    var hit = [];
    (s.nodes || []).forEach(function (n) {
      if (!n || !n.id) return;
      var mid = map[n.id];
      var tool = !!(mid && ids[mid] !== undefined);
      if (!tool && !n.promptless) return;          // 跟这条链无关的节点，一个字段都不碰
      /* 只把**真改过的**记进 hit：hit 会触发 scheduleSave，而这个函数每 1.5 秒跑一次。
         老写法「已经标过 flag 的节点也算命中」会让存盘每 1.5 秒来一次 —— 顶栏
         「未保存 / 已同步」来回跳（2026-12-13 用户截图报的就是这个）。 */
      var changed = false;
      if (!n.promptless) { n.promptless = true; changed = true; }
      if (!n.title) {
        var m2 = window.__mt;
        var short = m2 && typeof m2.shortLabel === 'function' ? m2.shortLabel(n.name) : '';
        if (short) { n.title = short; changed = true; }
      }
      if (changed) hit.push(n.id);
    });
    if (hit.length) {
      state.healed = state.healed.concat(hit);
      var h = h3();
      try { if (h && typeof h.scheduleSave === 'function') h.scheduleSave(); } catch (e) { }
      repaint(hit);
    }
    return hit;
  }

  /* 尾巴悬着左括号的存量标题（旧版 shortLabel 截断正好停在括号上：「…RelayVSR 2x（」）：
     纯本地修复，不查账本，每轮 tick 都先跑一遍 —— 已标过 promptless 的老节点不会进
     targets，等 apply() 就永远等不到。判据只有两个：
       · 标题尾巴是未闭合的左括号；
       · 标题就是 n.name 的前缀（机器截断的产物）—— 用户自己改过的标题不是前缀，不碰。
     用同一个 shortLabel 重算，只有确实变了才写（幂等，不会每 1.5 秒反复存盘）。 */
  function healTitles(s) {
    var m = window.__mt;
    if (!m || typeof m.shortLabel !== 'function') return [];
    var hit = [];
    (s.nodes || []).forEach(function (n) {
      if (!n || !n.id || !n.title || !n.name) return;
      if (!/[（(]\s*$/.test(n.title)) return;
      if (String(n.name).indexOf(n.title) !== 0) return;
      var fixed = m.shortLabel(n.name);
      if (fixed && fixed !== n.title) { n.title = fixed; hit.push(n.id); }
    });
    if (hit.length) {
      state.healed = state.healed.concat(hit);
      var h = h3();
      try { if (h && typeof h.scheduleSave === 'function') h.scheduleSave(); } catch (e) { }
      repaint(hit);
    }
    return hit;
  }

  function tick() {
    var s = canvasReady();
    if (!s) return;
    healTitles(s);
    var want = targets(s);
    if (!want.length) return;
    if (state.scanning) return;
    state.scanning = true;

    var wait = state.ids && state.mapComplete
      ? Promise.resolve({ ids: state.ids, map: state.map })
      : Promise.all([
        window.__toolLinks && typeof window.__toolLinks.promptlessIds === 'function'
          ? window.__toolLinks.promptlessIds() : Promise.resolve({}),
        state.mapComplete ? Promise.resolve(state.map) : scan()
      ]).then(function (r) {
        state.ids = r[0] || {};
        state.map = r[1] || {};
        return { ids: state.ids, map: state.map };
      });

    wait.then(function (r) {
      var ids = (r && r.ids) || {};
      var map = (r && r.map) || {};
      /* 本轮没定位到的记下来：账本翻完了都没有 = 这个节点不是账本产出的（手工上传、
         老版本写入），就不猜，也不再每 1.5 秒重翻一遍。账本没翻完（接口挂了 / 到了
         翻页上限）不算结论，下一轮继续。 */
      if (state.mapComplete) {
        want.forEach(function (n) { if (!map[n.id]) state.seen[n.id] = true; });
      }
      var hit = apply(ids, map);
      if (hit.length) {
        console.info('[tool-flags] 存量工具产物补写 promptless：' + hit.length + ' 个');
      }
    }).catch(function () {
      /* 接口挂了就当没这回事：提示词框还在，功能不残 */
    }).then(function () { state.scanning = false; });
  }

  function start() {
    if (state.started) return;
    state.started = true;
    tick();
    setInterval(function () {
      try { tick(); } catch (e) { }
    }, TICK_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  /* 测试钩子：`apply` 用假 ids / map 直接验判定；`state` 读补写结果 */
  window.__toolFlags = {
    apply: apply,
    healTitles: healTitles,
    tick: tick,
    scan: scan,
    state: state,
    healed: function () { return state.healed.slice(); }
  };
})();
