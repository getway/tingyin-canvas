/* 画布工具联动客户端（AGENTS §18.4）
 *
 * 「放大图片…」「局部重绘…」「视频高清…」这些入口背后跑哪个应用 / 工作流，由
 * `workflows/_spec/tool_links.json` 声明、用户在「设置 → 画布工具」里换。
 * 这里只做三件事：
 *   1. 取一次绑定（`/api/tool-links`），给菜单 / 弹层问「这条入口现在指向谁」；
 *   2. 按绑定提交任务（model_id + refs，与蒙版工作室同一条 /api/gen/tasks 通道，
 *      不为「工具」另写一条执行链）；
 *   3. 产物落新节点（借 __mt.derive，裁剪 / 放大 / 视频高清共用同一套落点）。
 *
 * 三条不做的事：
 *   · 不在前端写死任何应用 id：换工作流只改配置，代码不动；
 *   · 不静默回退到别的应用：未绑定 / 应用没了就如实报错并指路去设置（回退等于
 *     背着他跑另一条链路）；
 *   · 不假设参数：槽位问「目标长边」时，只有应用真声明了那个参数才带进请求
 *     （执行器对未知参数是 400，不是忽略）。
 */
(function () {
  'use strict';

  if (window.__toolLinks) return;

  var CACHE = null;       // { list: [...], map: {id: slot} }
  var PENDING = null;
  var POLL_MS = 2500;
  var POLL_LIMIT = 1200;  // 约 50 分钟：视频高清本来就要跑一阵

  function h3() { return window.__h3 || null; }
  function mt() { return window.__mt || null; }
  function toast(text, bad) {
    var m = mt();
    if (m && typeof m.toast === 'function') { m.toast(text, bad); return; }
    if (bad) console.warn(text); else console.log(text);
  }

  function load(force) {
    if (CACHE && !force) return Promise.resolve(CACHE);
    if (PENDING && !force) return PENDING;
    PENDING = fetch('/api/tool-links')
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error((data && data.detail) || ('HTTP ' + res.status));
          return data;
        });
      })
      .then(function (data) {
        var rows = (data && data.slots) || [];
        var map = {};
        rows.forEach(function (row) { if (row && row.id) map[row.id] = row; });
        CACHE = { list: rows, map: map };
        PENDING = null;
        return CACHE;
      })
      .catch(function (err) { PENDING = null; throw err; });
    return PENDING;
  }

  function get(slotId) {
    if (!CACHE || !CACHE.map) return null;
    return CACHE.map[slotId] || null;
  }

  function nodeOf(ref) {
    var h = h3();
    if (!ref) return null;
    if (typeof ref === 'object') return ref;
    if (!h || typeof h.nodeById !== 'function') return null;
    try { return h.nodeById(ref) || null; } catch (e) { return null; }
  }

  function bindError(binding) {
    if (!binding) return '工具配置里没有这条入口，刷新后再试';
    if (!binding.bound) {
      return '「' + binding.label + '」还没有关联应用：去「设置 → 画布工具」选一个';
    }
    if (binding.missing) {
      return '「' + binding.label + '」关联的应用已经不在了：去「设置 → 画布工具」重选';
    }
    if (!binding.app || !binding.app.id) return '「' + binding.label + '」没有可用的关联应用';
    return '';
  }

  function outputsOf(result, kind) {
    var out = [];
    var items = (result && result.items) || [];
    items.forEach(function (it) {
      if (!it || !it.url) return;
      var k = it.kind || '';
      if (!k) k = /\.(mp4|mov|webm|mkv)(\?|$)/i.test(it.url) ? 'video'
        : /\.(mp3|wav|m4a|flac|ogg)(\?|$)/i.test(it.url) ? 'audio' : 'image';
      if (k === kind) out.push(it.url);
    });
    if (out.length) return out;
    var direct = (result && result[kind === 'video' ? 'videos' : kind === 'audio' ? 'audios' : 'images']) || [];
    return direct.filter(Boolean);
  }

  function poll(taskId) {
    var tries = 0;
    return new Promise(function (resolve, reject) {
      (function tick() {
        fetch('/api/gen/tasks/' + encodeURIComponent(taskId))
          .then(function (res) { return res.json(); })
          .then(function (row) {
            var status = row && row.status;
            if (status === 'succeeded') return resolve(row);
            if (status === 'failed' || status === 'cancelled') {
              return reject(new Error((row && row.error) || '任务失败'));
            }
            if (++tries > POLL_LIMIT) return reject(new Error('等太久了，去任务列表看看'));
            setTimeout(tick, POLL_MS);
          })
          .catch(function () {
            if (++tries > POLL_LIMIT) return reject(new Error('拿不到任务进度'));
            setTimeout(tick, POLL_MS * 2);
          });
      })();
    });
  }

  /* 提交一个「用这个应用处理这张素材」的任务。
     opts: { long_side, resultLabel, label, prompt, quiet } */
  function run(slotId, nodeRef, opts) {
    opts = opts || {};
    return load().then(function () {
      var binding = get(slotId);
      var bad = bindError(binding);
      if (bad) throw new Error(bad);
      var node = nodeOf(nodeRef);
      if (!node) throw new Error('找不到这个节点，刷新后再试');
      var m = mt();
      if (!m || typeof m.derive !== 'function') throw new Error('画布工具还没加载，刷新后再试');
      var url = m && typeof m.finalUrl === 'function' ? m.finalUrl(node) : '';
      if (!url) throw new Error('这个节点还没有可处理的素材');
      var accept = binding.accept === 'video' ? 'video' : 'image';
      var refSlot = String(binding.ref_slot || '');
      if (!refSlot) throw new Error('「' + (binding.app.label || binding.app.id) + '」没有声明' + (accept === 'video' ? '视频' : '图片') + '输入槽');
      var params = {};
      var side = Number(opts.long_side) || 0;
      if (side && binding.tiers_param) params[binding.tiers_param] = side;
      if (opts.params && typeof opts.params === 'object') {
        Object.keys(opts.params).forEach(function (k) { params[k] = opts.params[k]; });
      }
      var refs = {};
      refs[accept === 'video' ? 'videos' : 'images'] = [{ slot: refSlot, url: url }];
      var body = {
        model_id: binding.app.id,
        prompt: opts.prompt || '',
        params: params,
        refs: refs,
        channel_id: String(node.channelId || ''),
        snapshot: {
          node_id: node.id,
          label: opts.label || binding.label,
          seed: params.seed === undefined ? '' : params.seed
        }
      };
      var label = opts.label || binding.label;
      return fetch('/api/gen/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error((data && data.detail) || ('HTTP ' + res.status));
          return data;
        });
      }).then(function (task) {
        if (!task || !task.task_id) throw new Error('提交没有返回任务号');
        if (!opts.quiet) toast(label + '已排队，出片后会自动落成新节点');
        return poll(task.task_id).then(function (row) {
          var outs = outputsOf(row && row.result, accept);
          if (!outs.length) throw new Error('任务成功但没有返回' + (accept === 'video' ? '视频' : '图片'));
          var outUrl = outs[0];
          var resultLabel = opts.resultLabel || label;
          if (accept === 'video') {
            var vnode = m && typeof m.derive === 'function'
              ? m.derive(node, { url: outUrl, kind: 'video' }, resultLabel) : null;
            if (vnode) toast(resultLabel + '完成，已落到新节点');
            return vnode;
          }
          return m.loadImage(outUrl).then(function (img) {
            var inode = m.derive(node, { url: outUrl, kind: 'image' }, resultLabel,
              { w: img.naturalWidth, h: img.naturalHeight });
            if (inode) toast(resultLabel + '完成，已落到新节点');
            return inode;
          });
        });
      });
    });
  }

  window.__toolLinks = {
    load: load,
    get: get,
    run: run,
    refresh: function () { return load(true); },
    /* 给菜单用：取到绑定就直接读，取不到返回 null（菜单按「没有这条入口」处理） */
    sync: function (slotId) { return get(slotId); }
  };
})();
