/* 前端 API 出口：一份传输层，15 个出口只是「init 怎么拼 + 怎么判错」的差异。
 *
 * 为什么要有它：`api()` 曾在 28 个页面脚本里各抄一份，改一次鉴权头、重试或错误提示
 * 要改 28 处。现在页面里的 `function api(...)` 只是一行别名，指向这里的出口；
 * `scripts/frontend_audit.py` 盯着「不许再抄实现」。
 *
 * 行为基线：`tests/fixtures/api_lib_expect.json` —— 由迁移前各页面脚本里的原始实现跑出来
 * （`tests/fixtures/api_lib_runner.js`），不是手写的。改任何一个出口的行为，基线用例会指出
 * 是哪一组「入参 × 场景」变了；先想清楚是不是有意改的。
 *
 * 由 `app/asset_version.py` 在统一出口注入到每个页面的 <head> 之后（早于任何页面脚本）。
 */
(function () {
  'use strict';

  var JSON_CT = 'application/json';

  /* ---------------------------------------------------------------- 传输层
   * 发请求、按 parse 的口径读响应、按 errorMode 的口径判错。init 由各出口自己拼。
   * 要加鉴权头、超时、重试，只改这里一处。
   *
   * 超时与错误翻译（2026-12-18）：旧口径 send() 无超时，服务挂起时页面
   * 永久「读取中…」；断网时英文 "Failed to fetch" 直出给用户。现在：
   *   · 默认超时：读请求（GET/HEAD）30s，写请求 300s（数据目录迁移、
   *     模型测试这类慢活要留足；真要更久的调用方传 timeoutMs: 0 关掉，
   *     见 settings-modal 的 relocate）。超时抛中文错误，code='timeout'。
   *   · 网络层失败（fetch 直接 reject）翻译成中文，code='network'；
   *     调用方自己 abort 的不翻译（name 仍是 AbortError，判据不破）。
   *   · HTTP 错误的 message 口径**不变**（含 'HTTP 500' 这种）：那是
   *     api_lib_expect.json 基线锁着的契约，改文案要先改基线。
   * 实现上用 Promise.race 而不是给 init 塞 AbortSignal：init 逐字不变
   * （基线比对 fetch 入参），且超时不掐断服务端已经在做的写操作——
   * 代价是请求会在后台跑完，调用方重试前要想清楚幂等。 */
  var READ_TIMEOUT_MS = 30000;
  var WRITE_TIMEOUT_MS = 300000;

  function timeoutOf(init) {
    if (init && init.timeoutMs !== undefined) {
      var n = Number(init.timeoutMs);
      return n > 0 ? n : 0;
    }
    var method = String((init && init.method) || 'GET').toUpperCase();
    return (method === 'GET' || method === 'HEAD') ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS;
  }

  function humanNetworkError(err) {
    if (err && err.name === 'AbortError') return err;
    var msg = String((err && err.message) || err || '');
    if (/failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
      var out = new Error('连不上服务：请确认服务还在运行，稍后重试');
      out.code = 'network';
      out.cause = err;
      return out;
    }
    return err;
  }

  async function send(path, init, parse, errorMode, empty) {
    var ms = timeoutOf(init);
    /* timeoutMs 是我们自己的约定，不是 fetch 的 init 字段：摘掉再发，
       其余字段逐字原样（不传 timeoutMs 时 init 对象本身都不换）。 */
    var wireInit = init;
    if (init && init.timeoutMs !== undefined) {
      wireInit = Object.assign({}, init);
      delete wireInit.timeoutMs;
    }
    var work = sendInner(path, wireInit, parse, errorMode, empty);
    if (!ms) return work.catch(function (err) { throw humanNetworkError(err); });
    var timer = null;
    var deadline = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        var err = new Error('请求超时（' + Math.round(ms / 1000)
          + ' 秒没等到服务响应）：服务可能正忙或已停，稍后重试');
        err.name = 'TimeoutError';
        err.code = 'timeout';
        reject(err);
      }, ms);
    });
    try {
      return await Promise.race([work, deadline]);
    } catch (err) {
      throw humanNetworkError(err);
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendInner(path, init, parse, errorMode, empty) {
    var res = await fetch(path, init);
    if (parse === 'okStrict') {            // postJson：成功直接取 JSON，失败才兜底成 {}
      if (res.ok) return res.json();
      var d = await res.json().catch(function () { return {}; });
      throw new Error((d && d.detail) || ('HTTP ' + res.status));
    }
    if (parse === 'okStrictJson') {        // strict：先判状态，成功才读 JSON
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }
    var data;
    if (parse === 'text') {                // 读文本再解析；解析不了就把原文当 detail
      var text = await res.text();
      try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { detail: text }; }
    } else if (parse === 'jsonEmpty') {
      data = await res.json().catch(function () { return {}; });
    } else {                               // jsonNull
      data = await res.json().catch(function () { return null; });
    }
    if (res.ok) return empty ? (data || {}) : data;
    throw makeError(res, data, errorMode);
  }

  function makeError(res, data, mode) {
    var status = res.status;
    var detail = data && data.detail;
    var message;
    switch (mode) {
      case 'detailMessage':                // jsonDetail：带 detail，不带状态码
        message = typeof detail === 'string' ? detail
          : (detail && detail.message) || ('HTTP ' + status);
        var errDetail = new Error(message);
        errDetail.detail = detail;
        return errDetail;
      case 'richCode':                     // jsonForm：detail 可能是 {code, message}
        message = detail && typeof detail === 'object'
          ? (detail.message || detail.code || ('HTTP ' + status))
          : (detail || ('HTTP ' + status));
        var errCode = new Error(message);
        errCode.status = status;
        errCode.code = (detail && typeof detail === 'object' && detail.code) || '';
        return errCode;
      case 'detailStatus':                 // jsonOpts：带状态码与 detail
        message = typeof detail === 'string' ? detail
          : (detail && detail.message) || ('HTTP ' + status);
        var errStatus = new Error(message);
        errStatus.status = status;
        errStatus.detail = detail;
        return errStatus;
      case 'failText':                     // get：只认字符串 detail
        return new Error(typeof detail === 'string' ? detail : '请求失败（' + status + '）');
      case 'failTextMessage':              // getDetail：detail.message 也认
        return new Error(typeof detail === 'string' ? detail
          : (detail && detail.message) || ('请求失败（' + status + '）'));
      case 'failTextDetailStatus':         // getRich：带状态码与 detail
        message = typeof detail === 'string' ? detail
          : (detail && detail.message) || ('请求失败（' + status + '）');
        var errRich = new Error(message);
        errRich.detail = detail;
        errRich.status = status;
        return errRich;
      default:                             // detailOrHttp
        return new Error(detail || ('HTTP ' + status));
    }
  }

  /* ---------------------------------------------------------------- 出口
   * 13 个会抛错的出口：差异只在 init 与 errorMode。 */
  async function json(path, method, body, opts) {
    var init = {
      method: method || 'GET',
      headers: body ? { 'Content-Type': JSON_CT } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    };
    /* 慢活（数据目录迁移这种几分钟的）传 { timeoutMs: 0 } 关默认超时 */
    if (opts && opts.timeoutMs !== undefined) init.timeoutMs = opts.timeoutMs;
    return send(path, init, 'text', 'detailOrHttp');
  }

  async function jsonStrict(path, method, body) {
    var init = { method: method || 'GET', cache: 'no-store' };
    if (body !== undefined) {
      init.headers = { 'Content-Type': JSON_CT };
      init.body = JSON.stringify(body);
    }
    return send(path, init, 'text', 'detailOrHttp');
  }

  async function jsonForm(path, method, body, isForm) {
    var init = { method: method || 'GET', cache: 'no-store' };
    if (body) {
      if (isForm) { init.body = body; }
      else { init.headers = { 'Content-Type': JSON_CT }; init.body = JSON.stringify(body); }
    }
    return send(path, init, 'text', 'richCode');
  }

  async function jsonAccept(path, method, body) {
    var headers = { Accept: JSON_CT };
    var init = { method: method || 'GET', headers: headers };
    if (body) {
      headers['Content-Type'] = JSON_CT;
      init.body = JSON.stringify(body);
    }
    return send(path, init, 'jsonEmpty', 'detailOrHttp');
  }

  async function jsonDetail(path, method, body) {
    return send(path, {
      method: method,
      headers: { 'Content-Type': JSON_CT },
      body: body ? JSON.stringify(body) : undefined
    }, 'jsonEmpty', 'detailMessage');
  }

  async function jsonOpts(path, opts) {
    opts = opts || {};
    var init = {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': JSON_CT } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    };
    if (opts.timeoutMs !== undefined) init.timeoutMs = opts.timeoutMs;
    return send(path, init, 'jsonEmpty', 'detailStatus');
  }

  async function jsonWizard(path, body, method) {
    return send(path, {
      method: method || 'POST',
      headers: { 'Content-Type': JSON_CT },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      cache: 'no-store'
    }, 'text', 'detailOrHttp');
  }

  async function postJson(path, body, method) {
    return send(path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': JSON_CT },
      body: body ? JSON.stringify(body) : undefined
    }, 'okStrict', 'detailOrHttp');
  }

  async function get(url, opt) {
    return send(url, opt || {}, 'jsonNull', 'failText', true);
  }

  async function getDetail(url, opt) {
    return send(url, opt || {}, 'jsonNull', 'failTextMessage', true);
  }

  async function getRich(url, opt) {
    return send(url, opt === undefined ? {} : opt, 'jsonNull', 'failTextDetailStatus', true);
  }

  async function getNoStore(path) {
    return send(path, { cache: 'no-store' }, 'jsonEmpty', 'detailOrHttp');
  }

  async function strict(path, options) {
    return send(path, options, 'okStrictJson', 'statusOnly');
  }

  /* 两个不抛错的出口：失败一律回 null。超时同样回 null（不抛）——
     轮询类调用方靠「null = 这轮没读到」继续下一轮，挂起比 null 坏得多。 */
  function softWork(promise, init) {
    var ms = timeoutOf(init);
    if (!ms) return promise.catch(function () { return null; });
    var timer = null;
    var deadline = new Promise(function (resolve) {
      timer = setTimeout(function () { resolve(null); }, ms);
    });
    return Promise.race([promise, deadline])
      .catch(function () { return null; })
      .then(function (v) { clearTimeout(timer); return v; });
  }

  function stripTimeout(init) {
    if (!init || init.timeoutMs === undefined) return init;
    var out = Object.assign({}, init);
    delete out.timeoutMs;
    return out;
  }

  function soft(path, opts) {
    var init = Object.assign({ headers: { Accept: JSON_CT } }, opts || {});
    return softWork(
      fetch(path, stripTimeout(init)).then(function (res) { return res.ok ? res.json() : null; }),
      init);
  }

  function softRaw(url, opts) {
    return softWork(
      fetch(url, stripTimeout(opts)).then(function (res) { return res.json(); }),
      opts);
  }

  window.TingyinAPI = {
    json: json, jsonStrict: jsonStrict, jsonForm: jsonForm, jsonAccept: jsonAccept,
    jsonDetail: jsonDetail, jsonOpts: jsonOpts, jsonWizard: jsonWizard, postJson: postJson,
    get: get, getDetail: getDetail, getRich: getRich, getNoStore: getNoStore,
    strict: strict, soft: soft, softRaw: softRaw
  };
})();
