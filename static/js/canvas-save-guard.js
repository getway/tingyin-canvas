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
 *       先用原生 fetch 探一次服务端当前 updated_at；
 *       没落后（cur <= 本页记忆）→ 原样放行；
 *       落后（或探不到）→ **不静默覆盖**，弹站内三选一（siteChoose）：
 *         载入别处最新版本 / 仍然覆盖别处的改动 / 先不存，继续编辑
 *   · 这页没见过的画布 id（「导入画布」写刚新建的那块，base=0 是合法的）→ 原样放行；
 *   · 阻断时抛普通 Error，**不返回 409**：基线见到 409 会把 base 置 0 再重发一次，
 *     变成弹窗循环；
 *   · 选「先不存」后 5 秒内不再弹（基线 saveQueued 的 150ms 补存会连着来）。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.06.1';
  var nativeFetch = window.fetch;
  if (typeof nativeFetch !== 'function') return;

  var CANVAS_RE = /^\/api\/canvases\/([^/?#]+)\/?$/;
  var QUIET_MS = 5000;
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

  /* 这页最后一次从服务端看到的 updated_at。基线 409 分支只清 state.baseUpdatedAt，
     state.canvas.updated_at 留着旧值，正好当「本页记忆」；恢复版本后基线会整页重载。 */
  function knownOf(id) {
    var h = window.__h3;
    var c = h && h.state && h.state.canvas;
    if (!c || String(c.id || '') !== String(id)) return 0;
    return Number(c.updated_at || 0) || 0;
  }

  function probe(url) {
    return nativeFetch.call(window, url, { method: 'GET', headers: { 'Accept': 'application/json' } })
      .then(function (res) {
        if (!res || !res.ok) return null;
        return res.json().then(function (data) {
          return Number((data && data.canvas && data.canvas.updated_at) || 0) || 0;
        });
      })
      .catch(function () { return null; });
  }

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
    return probe(url).then(function (cur) {
      if (cur !== null && cur <= known) return nativeFetch.apply(window, args);
      var info = { id: id, known: known, current: cur };
      lastConflict = info;
      if (Date.now() < quietUntil) throw conflictError();
      return Promise.resolve(choose(info)).then(function (pick) {
        if (pick === 0) {                       /* 载入别处最新版本 */
          reloading = true;
          try {
            var h = window.__h3;
            if (h && h.state) h.state.dirty = false;   /* 别让 beforeunload 再存一次 */
          } catch (e) { }
          try { window.location.reload(); } catch (e) { }
          throw conflictError();
        }
        if (pick === 1) {                       /* 仍然覆盖：显式决定，照当前版本号写 */
          var next = Object.assign({}, init);
          var payload = Object.assign({}, body);
          payload.base_updated_at = (cur === null ? 0 : cur);
          next.body = JSON.stringify(payload);
          if (typeof input === 'string') return nativeFetch.call(window, input, next);
          return nativeFetch.call(window, new Request(input, next));
        }
        quietUntil = Date.now() + QUIET_MS;     /* 先不存：5 秒内不再弹 */
        throw conflictError();
      });
    });
  };

  window.__saveGuard = {
    version: VERSION,
    known: knownOf,
    lastConflict: function () { return lastConflict; },
    reset: function () { quietUntil = 0; reloading = false; lastConflict = null; }
  };
})();
