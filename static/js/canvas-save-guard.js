/* canvas-save-guard.js —— 画布存盘防覆盖守卫（补丁层，不改 h3-canvas.js 基线）
 *
 * 2026-12-06 用户实际丢图：豆包那边出图了、画布也更新过，12:16 却被整张盖回旧状态。
 * 根因两条：
 *   1) 基线 h3-canvas.js 的 saveNow 遇到 409（别处改过）时把 state.baseUpdatedAt 置 0
 *      后立刻重发（saveNow(true)）；
 *   2) 服务端 app/canvas_store.py 的防覆盖守卫写成 'if base and current and base < current'，
 *      base=0 时整段被跳过 —— 落后标签页的旧快照因此可以整张覆盖新画布。
 * R3 不改基线，所以这里在**请求侧**包一层 window.fetch（canvas-exec-source.js 同一手法）：
 *   · 只盯 PUT /api/canvases/<id>（精确匹配，不碰 /meta、/versions、/duplicate、/bind）；
 *     只认 init.body 是 JSON 字符串的调用（基线 saveNow 与「导入画布」都是这一种）；
 *   · base_updated_at > 0：正常保存，服务端自己有守卫，原样放行；
 *   · base_updated_at = 0 且这页**见过**这块画布（__h3.state.canvas.id 相同）：
 *       先用原生 fetch 探一次服务端当前版本；
 *       没落后（cur <= 本页记忆）→ 原样放行；
 *       落后 → 按 `mode` 处理（见下）；
 *   · 这页没见过的画布 id（「导入画布」写刚新建的那块，base=0 是合法的）→ 原样放行；
 *   · 阻断时抛普通 Error，**不返回 409**：基线见到 409 会把 base 置 0 再重发一次，
 *     变成弹窗循环。
 *
 * 冲突处理两档（`tingyin.canvasConflict.v1`，默认 latest）：
 *
 *   latest（默认，2026-12-13 用户口径「默认加载最新版本的，不要每次再问了」）
 *     ① 服务端版本里 nodes/connections 和本页要写的**一模一样** → 只是版本号新了
 *        （别处存了同样的内容），静默换基接着存，不刷新、不打扰；
 *     ② 内容不一样 → 记一份本页快照到 localStorage，然后整页重载拿最新版本；
 *        刷新后一条 toast 说明「已载入别处最新版本（本页改动已备份）」；
 *     ③ 服务端读不到（离线/半死）→ 绝不覆盖，也不刷新：先把改动留在本页，5 秒内不重试；
 *     ④ 30 秒内已经自动刷了 3 次还在冲突（两个标签页对着存）→ 退回三选一，
 *        宁可问一句也不进无限刷新。
 *
 *   ask
 *     站内三选一（siteChoose）：载入别处最新版本 / 仍然覆盖别处的改动 / 先不存，继续编辑。
 *     选「先不存」后 5 秒内不再弹（基线 saveQueued 的 150ms 补存会连着来）。
 *
 * 本页快照备份：`tingyin.canvasConflict.bak.<canvasId>`（超 2MB 或写不进就放弃备份）。
 * 取回来：控制台 `__saveGuard.backup()`。要改回「每次都问」：`__saveGuard.setMode('ask')`。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.13.1';
  var nativeFetch = window.fetch;
  if (typeof nativeFetch !== 'function') return;

  var CANVAS_RE = /^\/api\/canvases\/([^/?#]+)\/?$/;
  var QUIET_MS = 5000;
  var MODE_KEY = 'tingyin.canvasConflict.v1';          /* 'latest'（默认）| 'ask' */
  var BUDGET_KEY = 'tingyin.canvasConflict.reloads';   /* sessionStorage：自动重载时间戳 */
  var NOTICE_KEY = 'tingyin.canvasConflict.notice';    /* sessionStorage：重载后提示一次 */
  var BACKUP_PREFIX = 'tingyin.canvasConflict.bak.';
  var RELOAD_MAX = 3;            /* 30 秒内最多自动刷这么多次，再多就退回三选一 */
  var RELOAD_WINDOW = 30000;
  var BACKUP_MAX = 2 * 1024 * 1024;
  var NOTICE_FRESH = 60000;

  var quietUntil = 0;
  var reloading = false;
  var lastConflict = null;

  function urlOf(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function methodOf(input, init) {
    return String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  }

  function pathOf(url) {
    try { return new URL(url, window.location.origin).pathname; }
    catch (e) { return String(url || '').split('?')[0].split('#')[0]; }
  }

  function decodeId(raw) {
    try { return decodeURIComponent(raw); } catch (e) { return raw; }
  }

  function parseBody(init) {
    if (!init || typeof init.body !== 'string') return null;
    try { return JSON.parse(init.body); } catch (e) { return null; }
  }

  /* 本机偏好：隐私模式/配额满时读取失败就按默认档走，不许因此拦住存盘。 */
  function store(kind) {
    try { return kind === 'local' ? window.localStorage : window.sessionStorage; }
    catch (e) { return null; }
  }

  function readKey(kind, key) {
    var s = store(kind);
    if (!s) return '';
    try { return s.getItem(key) || ''; } catch (e) { return ''; }
  }

  function writeKey(kind, key, value) {
    var s = store(kind);
    if (!s) return false;
    try { s.setItem(key, value); return true; } catch (e) { return false; }
  }

  function dropKey(kind, key) {
    var s = store(kind);
    if (!s) return;
    try { s.removeItem(key); } catch (e) { }
  }

  function mode() {
    return readKey('local', MODE_KEY) === 'ask' ? 'ask' : 'latest';
  }

  function setMode(next) {
    writeKey('local', MODE_KEY, next === 'ask' ? 'ask' : 'latest');
    return mode();
  }

  /* 这页最后一次从服务端看到的 updated_at。基线 409 分支只清 state.baseUpdatedAt，
     state.canvas.updated_at 留着旧值，正好当「本页记忆」；恢复版本后基线会整页重载。 */
  function knownOf(id) {
    var h = window.__h3;
    var c = h && h.state && h.state.canvas;
    if (!c || String(c.id || '') !== String(id)) return 0;
    return Number(c.updated_at || 0) || 0;
  }

  /* 探一次服务端：拿整份画布（版本号 + 内容），用来判断「只是版本号新」还是真被改过。 */
  function probe(url) {
    return nativeFetch.call(window, url, { method: 'GET', headers: { 'Accept': 'application/json' } })
      .then(function (res) {
        if (!res || !res.ok) return null;
        return res.json().then(function (data) {
          var c = data && data.canvas;
          if (!c) return null;
          return {
            updated_at: Number(c.updated_at || 0) || 0,
            nodes: c.nodes,
            connections: c.connections
          };
        });
      })
      .catch(function () { return null; });
  }

  function sameJson(a, b) {
    if (a === undefined || b === undefined) return false;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
  }

  /* 内容口径只认 nodes/connections：标题、视口、日志这些小字段不值得为它丢掉编辑。 */
  function sameContent(server, body) {
    if (!server || !body) return false;
    return sameJson(server.nodes, body.nodes) && sameJson(server.connections, body.connections);
  }

  function notify(msg) {
    var h = window.__h3;
    if (!h || typeof h.toast !== 'function') return;
    try { h.toast(msg); } catch (e) { }
  }

  /* 照服务端当前版本号重写 base_updated_at 再发（内容一样时的静默换基、或用户选「仍然覆盖」）。 */
  function rebase(input, init, body, cur) {
    var next = Object.assign({}, init);
    var payload = Object.assign({}, body);
    payload.base_updated_at = cur || 0;
    next.body = JSON.stringify(payload);
    if (typeof input === 'string') return nativeFetch.call(window, input, next);
    return nativeFetch.call(window, new Request(input, next));
  }

  function recentReloads() {
    var raw = readKey('session', BUDGET_KEY);
    var now = Date.now();
    if (!raw) return [];
    var arr = null;
    try { arr = JSON.parse(raw); } catch (e) { return []; }
    if (!Array.isArray(arr)) return [];
    return arr.filter(function (t) { return typeof t === 'number' && now - t < RELOAD_WINDOW; });
  }

  function noteReload() {
    var arr = recentReloads().concat([Date.now()]);
    writeKey('session', BUDGET_KEY, JSON.stringify(arr));
  }

  function clearReloads() {
    dropKey('session', BUDGET_KEY);
  }

  /* 本页快照：刷新前落一份，用户真要找回还有东西可捞（控制台 __saveGuard.backup()）。 */
  function saveBackup(id, title, body) {
    var raw = '';
    try {
      raw = JSON.stringify({
        at: Date.now(), canvas_id: id, title: String(title || ''),
        nodes: (body && body.nodes) || [],
        connections: (body && body.connections) || [],
        viewport: (body && body.viewport) || null
      });
    } catch (e) { return false; }
    if (raw.length > BACKUP_MAX) return false;
    return writeKey('local', BACKUP_PREFIX + id, raw);
  }

  function backupOf(id) {
    var raw = readKey('local', BACKUP_PREFIX + (id || ''));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  /* 刷新后把「为什么重载」说一次；只在同一个标签页的 60 秒内有效。 */
  function flushNotice() {
    var raw = readKey('session', NOTICE_KEY);
    if (!raw) return;
    dropKey('session', NOTICE_KEY);
    var note = null;
    try { note = JSON.parse(raw); } catch (e) { return; }
    if (!note || Date.now() - (Number(note.at) || 0) > NOTICE_FRESH) return;
    var tries = 0;
    (function wait() {
      var h = window.__h3;
      if (h && typeof h.toast === 'function') {
        h.toast(note.backed ? '已载入别处最新版本（本页改动已备份）' : '已载入别处最新版本');
        return;
      }
      if (++tries > 80) return;
      setTimeout(wait, 250);
    })();
  }

  /* 三选一（ask 档，以及自动刷新反复冲突时的兜底）。 */
  function choose(info) {
    var opts = {
      title: '这台画布在别处被改过了',
      message: '别处（另一个标签页或窗口）保存过这台画布，比本页新。'
        + '现在保存会把别处的改动整张盖掉。',
      note: '本页记住的版本：' + info.known + '；别处现在：'
        + (info.current == null ? '取不到' : info.current),
      items: [
        { label: '载入别处最新版本', meta: '放弃本页还没保存的改动' },
        { label: '仍然覆盖别处的改动', meta: '本页内容整张写入，别处的改动会丢' }
      ],
      cancelText: '先不存，继续编辑'
    };
    if (typeof window.siteChoose === 'function') return Promise.resolve(window.siteChoose(opts));
    if (typeof window.siteConfirm === 'function') {
      return Promise.resolve(window.siteConfirm({
        title: opts.title, message: opts.message, note: opts.note,
        okText: '仍然覆盖别处的改动', cancelText: '先不存，继续编辑', danger: true
      })).then(function (ok) { return ok ? 1 : false; });
    }
    return Promise.resolve(window.confirm(opts.message + '\n\n确定＝仍然覆盖，取消＝先不存') ? 1 : false);
  }

  function conflictError() {
    var err = new Error('别处已经改过这台画布，本次保存没有写进去（没有覆盖别处的改动）');
    err.saveGuard = true;
    err.status = 0;   /* 千万别给 409：基线见到 409 会把 base 置 0 再重发一次 */
    return err;
  }

  function reloadToLatest(info, body) {
    var backed = saveBackup(info.id, info.title, body);
    writeKey('session', NOTICE_KEY, JSON.stringify({ at: Date.now(), backed: !!backed }));
    noteReload();
    reloading = true;
    try {
      var h = window.__h3;
      if (h && h.state) h.state.dirty = false;   /* 别让 beforeunload 再存一次 */
    } catch (e) { }
    try { window.location.reload(); } catch (e) { }
    throw conflictError();
  }

  /* latest 档：内容一样就静默换基，不一样就载入别处最新版本。 */
  function autoResolve(input, init, body, args, info, probed) {
    var cur = probed.updated_at;
    if (sameContent(probed, body)) {
      notify('别处版本和本页一样，已接着存');
      return rebase(input, init, body, cur);
    }
    if (recentReloads().length >= RELOAD_MAX) {
      /* 刚刷完又撞上：两边都在存。宁可问一句，也别无限刷新。 */
      return Promise.resolve(choose(info)).then(pickFlow(input, init, body, args, cur));
    }
    return reloadToLatest(info, body);
  }

  /* 三选一之后怎么落地：0 载入最新 / 1 仍然覆盖 / 其它先不存。 */
  function pickFlow(input, init, body, args, cur) {
    return function (pick) {
      if (pick === 0) {                       /* 载入别处最新版本 */
        reloading = true;
        try {
          var h = window.__h3;
          if (h && h.state) h.state.dirty = false;   /* 别让 beforeunload 再存一次 */
        } catch (e) { }
        try { window.location.reload(); } catch (e) { }
        throw conflictError();
      }
      if (pick === 1) return rebase(input, init, body, cur);   /* 显式决定：照当前版本号写 */
      quietUntil = Date.now() + QUIET_MS;     /* 先不存：5 秒内不再弹 */
      throw conflictError();
    };
  }

  window.fetch = function (input, init) {
    var args = arguments;
    var m = CANVAS_RE.exec(pathOf(urlOf(input)));
    if (!m || methodOf(input, init) !== 'PUT') return nativeFetch.apply(window, args);
    if (reloading) return Promise.reject(conflictError());
    var id = decodeId(m[1]);
    var body = parseBody(init);
    if (!body) return nativeFetch.apply(window, args);
    var base = Number(body.base_updated_at || 0) || 0;
    if (base > 0) return nativeFetch.apply(window, args);
    var known = knownOf(id);
    if (!known) return nativeFetch.apply(window, args);

    var url = urlOf(input);
    return probe(url).then(function (probed) {
      if (probed && probed.updated_at <= known) return nativeFetch.apply(window, args);
      var info = {
        id: id,
        title: String(body.title || ''),
        known: known,
        current: probed ? probed.updated_at : null
      };
      lastConflict = info;
      if (Date.now() < quietUntil) throw conflictError();

      if (mode() === 'ask') {
        return Promise.resolve(choose(info)).then(pickFlow(input, init, body, args, info.current));
      }
      if (!probed) {
        /* 读不到服务端：既不敢覆盖，也没法「载入最新」。改动留在本页，5 秒内不重试。 */
        quietUntil = Date.now() + QUIET_MS;
        notify('连不上服务端，改动先留在本页');
        throw conflictError();
      }
      return autoResolve(input, init, body, args, info, probed);
    });
  };

  flushNotice();

  window.__saveGuard = {
    version: VERSION,
    known: knownOf,
    lastConflict: function () { return lastConflict; },
    reset: function () {
      quietUntil = 0;
      reloading = false;
      lastConflict = null;
      clearReloads();
    },
    mode: mode,
    setMode: setMode,
    backup: backupOf,
    dropBackup: function (id) { dropKey('local', BACKUP_PREFIX + (id || '')); }
  };
})();
