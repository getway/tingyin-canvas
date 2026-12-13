/* 画布 · 存量豆包产物回溯「母版」（补丁层，不改基线）
 *
 * 2026-12-13：母版（不带「豆包 AI 生成」、且码率高 3 倍的那份原件）是当天才接进生成链的，
 * 之前落盘的全是页面上下载的那一份。存量不会自己变干净 —— 这里给画布一个入口：
 * 扫本画布所有 doubao 产物 → 后端按「产物名 → 任务账本 → 对话地址」反查 → 逐号取母版 →
 * 另存 `*_clean` → 前端把每个引用节点**新增一版**并切过去。
 *
 * 三条不变式：
 * - 原文件不覆盖、旧版本不删：画布上多出来的一版可随时用版本选择切回（AGENTS R2 / R4）；
 * - 后端不碰画布：盘上改了、内存里还是旧的，用户一操作就被覆盖，所以改引用只在前端做；
 * - 失败不改任何东西：一件取不到就只报告它，别的照常。
 */
(function () {
  'use strict';

  var BTN_ID = 'btnNomarkStock';
  var busy = false;

  function h3() { return window.__h3 || null; }

  function toast(msg, bad) {
    var api = h3();
    if (api && typeof api.toast === 'function') api.toast(msg, bad);
  }

  function canvasId() {
    var api = h3();
    var c = api && api.state && api.state.canvas;
    if (c && c.id) return String(c.id);
    var m = location.pathname.match(/\/h3\/([0-9a-zA-Z_-]+)/);
    return m ? m[1] : '';
  }

  function api(path, body) {
    var opt = body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    return fetch(path, opt).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && (data.detail || data.message)) || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  /* 往节点里加一版并切到它。三类共用一套入参，落点各按结构定（不看标题：标题是用户起的）。 */
  function putVersion(n, row) {
    var url = String(row.new_url || '');
    if (!url) return false;
    var stamp = Date.now();
    if (Array.isArray(n.segments) && n.segments.length) {
      var seg = n.segments.filter(function (s) { return s && s.id === n.selectedSegmentId; })[0]
             || n.segments[0];
      if (!seg) return false;
      seg.results = Array.isArray(seg.results) ? seg.results : [];
      var dup = seg.results.some(function (r) { return r && r.url === url; });
      if (!dup) {
        /* 新的放最前（与 applyVideoResult 的次序一致：results[0] 是最新一版） */
        seg.results.unshift({
          url: url, kind: 'video', name: String(row.name || ''),
          createdAt: stamp, ts: stamp,
          duration: Number(seg.duration || n.duration) || 0,
          origin: 'nomark'
        });
      }
      seg.result = { url: url, kind: 'video' };
      return !dup;
    }
    n.images = Array.isArray(n.images) ? n.images : [];
    var have = n.images.some(function (r) { return r && r.url === url; });
    if (!have) {
      n.images.push({ url: url, kind: String(row.kind || 'image'),
                      name: String(row.name || ''), ts: stamp, origin: 'nomark' });
    }
    /* 图片卡片只认 n.finalUrl；翻页索引也得跟着走，否则补回来的那张看不见 */
    n.finalUrl = url;
    var s = h3() && h3().state;
    if (s && s.imgIndex) s.imgIndex[n.id] = n.images.length - 1;
    return !have;
  }

  function applyRows(rows) {
    var api = h3();
    if (!api || !api.state || !api.nodeById) return 0;
    var added = 0;
    (rows || []).forEach(function (row) {
      if (!row || row.same) return;                 /* 旧档与母版一字不差：不动那个节点 */
      (row.node_ids || []).forEach(function (id) {
        var n = api.nodeById(id);
        if (n && putVersion(n, row)) added++;
      });
    });
    if (added) {
      api.render();
      if (api.state.panelId && api.renderPanel) api.renderPanel();
      api.scheduleSave();
    }
    return added;
  }

  function report(out) {
    var items = out.items || [];
    var added = applyRows(items);
    var reused = items.filter(function (r) { return r && r.reused; }).length;
    var same = out.same || 0;
    var failed = out.failed || [];
    var bits = [];
    if (added) bits.push('已换 ' + added + ' 处无水印母版');
    if (reused && !added) bits.push(reused + ' 件本来就是干净版');
    if (same) bits.push(same + ' 件旧档本来就干净');
    if (failed.length) bits.push(failed.length + ' 件没取到（' + failed[0].reason + '）');
    toast(bits.length ? bits.join('，') : '没有可回溯的产物', failed.length && !added);
  }

  /* ── 节点级：右键给「这一件」换回母版 ─────────────────────────────────────
   * 顶栏那颗是整画布回溯；用户真正想换的常是刚发现带标的这一张 / 这一段。
   * 判定不靠文件名（谁都会改名）：拉一次只读的 stock 清单，按 node_ids 建索引，
   * 命中才出菜单项；换不了（账本里没有来源对话，导入的包就是这种）的节点干脆
   * 不出现，别在菜单里制造噪声。
   *
   * 菜单 DOM 复用上游 .h3-ctx / .h3-ctx-item / .h3-ctx-sep（R3：不新增样式），
   * 自己的按钮自挂 click、不占上游的 data-ctx-i 索引（与 canvas-img-context.js
   * 补截帧工具那组同一套做法）。注册在本文件 → 冒泡顺序排在它之后，插项不会被
   * 它的 render 冲掉。
   */
  var stockAt = 0;
  var stockFor = '';
  var stockByNode = null;      // nodeId → [row, ...]；null = 还没拉过

  function loadStock(force) {
    var id = canvasId();
    if (!id) return Promise.resolve(null);
    if (!force && stockByNode && stockFor === id && Date.now() - stockAt < 60000) {
      return Promise.resolve(stockByNode);
    }
    return api('/api/doubao/nomark/stock?canvas_id=' + encodeURIComponent(id))
      .then(function (plan) {
        var by = {};
        (plan && plan.items || []).forEach(function (row) {
          if (!row || !row.conversation) return;     /* 没有来源对话：换不了，不进索引 */
          (row.node_ids || []).forEach(function (nid) {
            (by[nid] = by[nid] || []).push(row);
          });
        });
        stockByNode = by;
        stockFor = id;
        stockAt = Date.now();
        return by;
      })
      .catch(function () { return null; });          /* 取不到就只是不出菜单项 */
  }

  function menuEl() { return document.querySelector('.h3-ctx:not([hidden])'); }

  function insertItem(menu, rows) {
    if (!menu || menu.querySelector('[data-nd-nomark]')) return;
    var danger = menu.querySelector('.h3-ctx-item.danger');
    var anchor = danger
      ? (danger.previousElementSibling && danger.previousElementSibling.classList.contains('h3-ctx-sep')
        ? danger.previousElementSibling : danger)
      : null;
    var put = function (el) { if (anchor) menu.insertBefore(el, anchor); else menu.appendChild(el); };

    var sep = document.createElement('div');
    sep.className = 'h3-ctx-sep';
    sep.setAttribute('data-nd-nomark', '1');
    put(sep);

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'h3-ctx-item';
    btn.setAttribute('data-nd-nomark', '1');
    btn.title = '按来源对话取回平台母版（原文件与旧版本都留着）';
    btn.innerHTML = '<span>换回无水印母版</span>';
    btn.addEventListener('click', function () {
      menu.hidden = true;
      one(rows);
    });
    put(btn);
  }

  function one(rows) {
    if (busy) { toast('还在取母版，等这一轮跑完'); return; }
    var id = canvasId();
    if (!id) { toast('拿不到画布 id，刷新后再试', true); return; }
    var names = (rows || []).map(function (r) { return r && r.name; }).filter(Boolean);
    if (!names.length) { toast('这件拿不到来源对话（可能是导入的包），换不了', true); return; }
    busy = true;
    toast('正在取母版：' + names.length + ' 件（原文件不动）');
    api('/api/doubao/nomark/backfill', { canvas_id: id, names: names })
      .then(function (out) { report(out || {}); stockAt = 0; })
      .catch(function (err) { toast('取母版失败：' + (err && err.message ? err.message : err), true); })
      .then(function () { busy = false; });
  }

  var ctxCount = 0;
  var lastErr = '';
  var stockStale = 0;    // 上次「缓存里没有这个节点 → 重拉」的时刻（5 秒内不重复问）

  function onCtx(e) {
    ctxCount += 1;
    try {
      var t = e.target;
      if (!t || !t.closest) return;
      var node = t.closest('.h3-node');
      if (!node) return;                              /* 空白 / 连线：不归这里管 */
      var nid = node.getAttribute('data-id') || '';
      if (!nid) return;
      var paint = function (by) {
        var rows = by && by[nid];
        if (!rows || !rows.length) return;
        insertItem(menuEl(), rows);                   /* 菜单已关就什么都不画 */
      };
      /* 缓存里没这个节点 ≠ 它不能回溯：可能刚加的、刚生成的，清单那次是旧的。
         这种情况下重拉一次（5 秒节流），别让旧缓存把入口永久藏掉。 */
      if (stockByNode && stockByNode[nid]) { paint(stockByNode); return; }
      if (Date.now() - stockStale < 5000) { paint(stockByNode); return; }
      stockStale = Date.now();
      loadStock(true).then(paint);
    } catch (err) {
      lastErr = String((err && err.stack) || err);    /* 排障入口，别让异常无声消失 */
    }
  }

  function run(btn, plan) {
    busy = true;
    btn.disabled = true;
    var old = btn.getAttribute('title');
    btn.setAttribute('title', '正在取母版…');
    var total = (plan.items || []).length;
    var extra = Math.max(total - (plan.ready || 0), 0);
    toast('正在回溯 ' + total + ' 件：' + (plan.ready || 0) + ' 件要取母版'
      + (extra ? '，' + extra + ' 件已取过' : '') + '（原文件不动）');
    api('/api/doubao/nomark/backfill', { canvas_id: plan.canvas_id })
      .then(function (out) { report(out || {}); })
      .catch(function (err) { toast('回溯失败：' + (err && err.message ? err.message : err), true); })
      .then(function () {
        busy = false;
        btn.disabled = false;
        btn.setAttribute('title', old || '');
      });
  }

  function click(btn) {
    if (busy) { toast('还在取母版，等这一轮跑完'); return; }
    var id = canvasId();
    if (!id) { toast('拿不到画布 id，刷新后再试', true); return; }
    toast('正在扫描本画布的豆包产物…');
    api('/api/doubao/nomark/stock?canvas_id=' + encodeURIComponent(id))
      .then(function (plan) {
        var items = (plan && plan.items) || [];
        if (!items.length) { toast('本画布没有豆包产物'); return; }
        if (!plan.ready) {
          toast('这 ' + items.length + ' 件都拿不到来源对话（可能是导入的包），换不了');
          return;
        }
        run(btn, plan);
      })
      .catch(function (err) {
        toast('扫描失败：' + (err && err.message ? err.message : err), true);
      });
  }

  function mount() {
    if (document.getElementById(BTN_ID)) return true;
    var host = document.querySelector('.h3-top-right');
    if (!host) return false;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = BTN_ID;
    btn.className = 'h3-icon-btn';
    btn.title = '把本画布的豆包产物换回无水印母版（原文件与旧版本都留着）';
    btn.setAttribute('aria-label', '回溯无水印母版');
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">'
      + '<rect x="3.2" y="4.4" width="17.6" height="13.4" rx="2.2"/>'
      + '<path d="M8 20.6h8"/>'
      + '<path d="M4.6 3.6l14.8 17" stroke-width="1.5"/></svg>';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      click(btn);
    });
    var anchor = document.getElementById('btnOpLog');
    if (anchor && anchor.parentNode === host) host.insertBefore(btn, anchor);
    else host.appendChild(btn);
    return true;
  }

  /* 清单预拉（只读）：等画布 id 就绪再拉一次，右键那一刻就不用等网络。
     只拉一次 —— 拉到了写缓存，拉不到也不重试（右键时还会再试）。 */
  function prefetch(tries) {
    if (stockByNode) return;
    if (canvasId()) { loadStock(false); return; }
    if ((tries || 0) < 20) setTimeout(function () { prefetch((tries || 0) + 1); }, 300);
  }

  /* 顶栏是基线首帧之后才挂的：给它留一条重试，别只试一次就放弃（文件加载顺序会变） */
  function boot() {
    /* capture + 与 canvas-img-context.js 同一阶段：它在 capture 里对图片卡
       stopPropagation()，冒泡阶段收不到这个事件（踩过一次）。注册顺序在本文件之后，
       同节点同阶段的监听器照样执行，而那时它的菜单已经建好了。 */
    document.addEventListener('contextmenu', onCtx, true);
    setTimeout(function () { prefetch(0); }, 400);
    if (mount()) return;
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (mount()) { clearInterval(timer); return; }
      /* 只在画布页等：这个脚本只被 h3.html 引用，等不到就是顶栏真的没有 */
      if (tries > 40) clearInterval(timer);
    }, 250);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 排障与验收要有入口：不然只能靠点界面判断逻辑对不对 */
  window.__nomarkStock = { run: click, one: one, applyRows: applyRows,
                          canvasId: canvasId, stock: loadStock,
                          debug: function () { return { ctx: ctxCount, err: lastErr }; } };
})();
