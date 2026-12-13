/* 厂商插件示例界面：只经 postMessage 桥读取自己的配置和主项目目录，不发网络请求。 */
(function () {
  'use strict';

  var ctx = null;
  var booted = false;
  var seq = 0;
  var waits = Object.create(null);

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function fail(err) {
    $('state').textContent = '桥接失败';
    $('state').className = 'pill bad';
    $('factory').textContent = '失败：' + (err && err.message ? err.message : err);
  }

  function call(method, payload) {
    if (!ctx) { return Promise.reject(new Error('还没收到主程序握手')); }
    return new Promise(function (resolve, reject) {
      var id = 'q' + (++seq);
      waits[id] = { resolve: resolve, reject: reject };
      window.parent.postMessage({
        __libtv: 1, type: 'call', id: id,
        appid: ctx.appid, channel_id: ctx.channel_id,
        method: method, payload: payload || {}
      }, '*');
      window.setTimeout(function () {
        if (!waits[id]) { return; }
        delete waits[id];
        reject(new Error(method + ' 等待超时'));
      }, 10000);
    });
  }

  function hasPerm(name) {
    return ((ctx && ctx.permissions) || []).indexOf(name) >= 0;
  }

  function loadFactory() {
    if (!hasPerm('config.read')) {
      $('factory').textContent = '这个插件没有声明 config.read 权限';
      return Promise.resolve();
    }
    return call('config.read', { rel: 'defaults.json' }).then(function (res) {
      var parsed;
      try { parsed = JSON.parse(res.content || '{}'); }
      catch (exc) { parsed = res.content || '{}'; }
      $('factory').textContent = res.exists ? JSON.stringify(parsed, null, 2) : '（包内没有这份配置）';
      $('factorySrc').textContent = res.source === 'package' ? '来源：包内出厂' :
        res.source === 'runtime' ? '来源：我的配置' : '来源：无';
    });
  }

  function loadModels() {
    var box = $('models');
    if (!hasPerm('gen.models.read')) {
      box.innerHTML = '<li>这个插件没有声明 gen.models.read 权限</li>';
      return Promise.resolve();
    }
    return call('gen.models.read', {}).then(function (res) {
      var rows = res.models || [];
      if (!rows.length) { box.innerHTML = '<li>模型目录为空</li>'; return; }
      var html = rows.slice(0, 12).map(function (row) {
        return '<li><strong>' + esc(row.label || row.id || '未命名') + '</strong>' +
          '<span>' + esc(row.capability || '') + ' · ' + esc(row.billing || '') + '</span></li>';
      }).join('');
      if (res.total > 12) {
        html += '<li class="more">共 ' + esc(res.total) + ' 项，这里只显示前 12 项</li>';
      }
      box.innerHTML = html;
    });
  }

  function loadAll() {
    return loadFactory().then(loadModels);
  }

  function onMessage(event) {
    if (event.source !== window.parent) { return; }
    var msg = event.data;
    if (!msg || msg.__libtv !== 1) { return; }
    if (msg.type === 'hello') {
      if (!msg.appid || !msg.channel_id) { return; }
      ctx = { appid: msg.appid, channel_id: msg.channel_id, permissions: msg.permissions || [] };
      $('state').textContent = '沙箱已连接 · ' + msg.appid;
      $('state').className = 'pill ok';
      if (!booted) {
        booted = true;
        loadAll().catch(fail);
      }
      return;
    }
    if (msg.type !== 'result') { return; }
    var job = waits[msg.id];
    if (!job) { return; }
    delete waits[msg.id];
    if (msg.ok) { job.resolve(msg.data || {}); }
    else { job.reject(new Error(msg.error || '调用失败')); }
  }

  window.addEventListener('message', onMessage);
  $('btnRefresh').addEventListener('click', function () { loadAll().catch(fail); });
  window.parent.postMessage({ __libtv: 1, type: 'ready' }, '*');
})();
