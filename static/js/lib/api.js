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
   * 要加鉴权头、超时、重试，只改这里一处。 */
  async function send(path, init, parse, errorMode, empty) {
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
  async function json(path, method, body) {
    return send(path, {
      method: method || 'GET',
      headers: body ? { 'Content-Type': JSON_CT } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    }, 'text', 'detailOrHttp');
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
    return send(path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': JSON_CT } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }, 'jsonEmpty', 'detailStatus');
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

  /* 两个不抛错的出口：失败一律回 null。 */
  function soft(path, opts) {
    return fetch(path, Object.assign({ headers: { Accept: JSON_CT } }, opts || {}))
      .then(function (res) { return res.ok ? res.json() : null; })
      .catch(function () { return null; });
  }

  function softRaw(url, opts) {
    return fetch(url, opts).then(function (res) { return res.json(); })
      .catch(function () { return null; });
  }

  window.TingyinAPI = {
    json: json, jsonStrict: jsonStrict, jsonForm: jsonForm, jsonAccept: jsonAccept,
    jsonDetail: jsonDetail, jsonOpts: jsonOpts, jsonWizard: jsonWizard, postJson: postJson,
    get: get, getDetail: getDetail, getRich: getRich, getNoStore: getNoStore,
    strict: strict, soft: soft, softRaw: softRaw
  };
})();
