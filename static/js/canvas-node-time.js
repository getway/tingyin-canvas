/* canvas-node-time.js —— 节点头部的「生成时间 · 用时」角标（2026-11-26，2026-12-13 扩到全节点）
 *
 * 缘起（用户口径）：「每个节点生成包括版本都要有生成时间，方便预估」。
 * 之前画布上节点只有标题 + 生成/素材角标 + 媒体区的分辨率，看不出这一版是
 * 什么时候出的、跑一轮花了多久；版本历史里也只有时间没有用时。
 *
 * 做法（不改基线，R3）：
 *   1. 往 .h3-node-head 里追加一枚 .nt-time（标题与类型角标之后），
 *      写「08:03 · 24s」——时间取该节点**当前显示的那一版**的完成时刻，
 *      24s 是那一轮的生成用时；年份不同 / 不是今天时自动补日期。
 *   2. 悬停给完整时间（2026-11-26 08:03:41 生成 · 用时 24 秒）。
 *   3. 把 stampOf / runMsOf / fmtWhen / fmtCost 挂到 window.__nt，
 *      版本历史（canvas-gen-history.js）按需复用，不复制第二份口径。
 *
 * 数据只用已存在的字段（不新增落盘、不改画布 JSON）：
 *   · 时间：图片 n.images[].ts、视频 seg.results[].createdAt / ts、
 *          语音 n.history[].ts、工具派生节点 node.images[0].ts
 *   · 用时：条目自带 runMs（语音）、按产物 url 回查 state.canvas.logs[].runMs，
 *          再查任务账本索引（window.__h3Recover.ledger()，按 url 命中 run_s）
 *
 * 「所有节点都要有」（2026-12-13 用户，截图圈了视频节点空白处）：
 *   视频版本历来只写 createdAt、不写 runMs，工具派生的图连操作日志都没有 ——
 *   于是有的卡有时间没耗时、有的卡（失败 / 刚开跑还没产物）干脆一个都没有。
 *   现在三档口径，保证只要跑过就有东西可看：
 *     · 正在跑 → 「12:20 起 · 1m12s」（开始时间 + 已用，按 4 秒刷新）
 *     · 已完成 → 「12:26 · 5m02s」（完成时间 + 耗时）
 *     · 跑过但没产物（失败 / 中断）→ 同上，取自账本那一行
 *   素材（上传 / 导入）本来就没有「生成」这回事，照旧不显示。
 *   窄卡（竖版）不藏角标，改成上下两行「12:26 / 5m02s」：横着放不下，竖着放得下。
 *
 * 节点重建：基线 renderNodes 在 el._html 变化时整块 innerHTML 重铺，我们注入的
 * 角标会被一起清掉 —— 观察器再补回来。签名（ts + 用时）没变且角标还在时不动 DOM，
 * 防止观察器自激。
 */
(() => {
  'use strict';

  const h3 = () => window.__h3 || null;

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /* 与基线 mediaUrl 同口径：条目可能是字符串，也可能是 {url|path|src} */
  function mediaUrl(m) {
    if (!m) return '';
    if (typeof m === 'string') return m;
    return String(m.url || m.path || m.src || '');
  }

  function pad(v) { return String(v).padStart(2, '0'); }

  /* 短时间：今天只写 HH:MM；不是今天补 M/D；跨年补 YY/M/D */
  function fmtWhen(ts) {
    const t = num(ts);
    if (!t) return '';
    const d = new Date(t);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return hm;
    if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
    return String(d.getFullYear()).slice(2) + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
  }

  function fullTime(ts) {
    const t = num(ts);
    if (!t) return '';
    const d = new Date(t);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  /* 用时：<60s 写 24s，往上 1m04s，再往上 1h02m */
  function fmtCost(ms) {
    const v = Math.max(0, Math.round(Number(ms) || 0));
    if (!v) return '';
    const s = Math.round(v / 1000);
    if (s < 60) return Math.max(1, s) + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm' + pad(s % 60) + 's';
    return Math.floor(s / 3600) + 'h' + pad(Math.floor((s % 3600) / 60)) + 'm';
  }

  /* ------------------------- 产物 url → 那一轮的用时 ------------------------- */
  /* 画布操作日志每次落盘都写 outputs + runMs；按 url 反查即可，
     不必给媒体条目新增字段（旧画布也能吃到）。缓存按 logs 头尾签名失效。 */
  let logCache = { key: '', map: new Map() };

  function logRunMsOf(url) {
    if (!url) return 0;
    const api = h3();
    const s = api && api.state;
    const logs = (s && s.canvas && Array.isArray(s.canvas.logs)) ? s.canvas.logs : [];
    const head = logs[0] || {};
    const tail = logs[logs.length - 1] || {};
    const key = logs.length + '|' + (head.createdAt || '') + '|' + (head.runMs || '') + '|' + (tail.createdAt || '');
    if (logCache.key !== key) {
      const map = new Map();
      logs.forEach(l => {
        const ms = num(l && l.runMs);
        if (!ms) return;
        (Array.isArray(l.outputs) ? l.outputs : []).forEach(o => {
          const u = mediaUrl(o);
          if (u && !map.has(u)) map.set(u, ms);
        });
      });
      logCache = { key, map };
    }
    return logCache.map.get(url) || 0;
  }

  /* 用时的唯一出口（版本历史也读这个）：先画布操作日志，再任务账本索引。
     视频版本从来没写过操作日志（applyVideoResult 只写 createdAt），工具派生的图
     （扩图 / 元素移除…）连日志都没有 —— 以前这两类卡面只有时间没有耗时，就是
     少了后面这一跳。账本那一行按产物 url 精确命中，不按节点猜。 */
  function runMsOf(url) {
    const ms = logRunMsOf(url);
    if (ms) return ms;
    const hit = ledgerOfUrl(url);
    return (hit && num(hit.runMs)) || 0;
  }
  /* --------------------- 任务账本索引（耗时的第二来源） --------------------- */
  /* 账本是唯一一份「每一轮都记了 run_s + 产物清单」的账（canvas-task-recover.js
     拉取并建索引，这里只读）。按产物 url 精确命中，不按节点猜 —— 同一节点连跑两次
     时按节点取耗时会张冠李戴。 */
  function ledgerIndex() {
    const rec = window.__h3Recover;
    try { return (rec && typeof rec.ledger === 'function') ? rec.ledger() : null; }
    catch (e) { return null; }
  }

  function ledgerOfUrl(url) {
    const idx = ledgerIndex();
    const hit = (idx && idx.byUrl) ? idx.byUrl.get(url) : null;
    return hit || null;
  }

  function ledgerOfNode(nodeId) {
    const idx = ledgerIndex();
    if (!idx || !idx.byNode) return null;
    const key = String(nodeId);
    const cell = idx.byNode.get(key);
    /* 账本最后一行还挂着 running、节点其实没在跑（刷新撞上提交往返的死壳）：
       退回「最近一次结束的」那一行，别让卡面因此空着 */
    if (cell && cell.status !== 'running') return cell;
    return (idx.byNodeDone && idx.byNodeDone.get(key)) || cell || null;
  }

  /* ----------------------------- 这一版的时间 ----------------------------- */
  function segOf(n) {
    const list = Array.isArray(n && n.segments) ? n.segments : [];
    if (!list.length) return null;
    return list.find(x => x && x.id === n.selectedSegmentId) || list[0];
  }

  /* 一份媒体条目 → { url, ts, runMs }；时间 / 用时都先看条目自己，
     再回查操作日志与账本索引（老版本的条目只写了 url + createdAt） */
  function stampOfItem(item) {
    if (!item) return null;
    const url = mediaUrl(item);
    if (!url) return null;
    const hit = ledgerOfUrl(url);
    const ts = num(item.ts || item.createdAt) || (hit ? num(hit.at) : 0);
    if (!ts) return null;
    const runMs = num(item.runMs) || runMsOf(url);
    return { url, ts, runMs };
  }

  function stampOf(n) {
    if (!n) return null;
    if (n.type === 'minimax') {
      const seg = segOf(n);
      if (!seg) return null;
      const list = Array.isArray(seg.results) ? seg.results.filter(r => r && mediaUrl(r)) : [];
      const want = mediaUrl(seg.result);
      const item = (want && list.find(r => mediaUrl(r) === want)) || list[0] || seg.result;
      const st = stampOfItem(item);
      if (!st) return null;
      /* 视频不写画布操作日志（只有语音 / 图片写），最新那一版还能拿
         seg.lastRunSecs（applyVideoResult 每次出片都刷新）；老版本靠账本索引，
         都没有就是没有 —— 宁可空着也不拿别人的耗时糊上去 */
      if (!st.runMs && list[0] === item) st.runMs = num(seg.lastRunSecs) * 1000;
      return st;
    }
    if (n.type === 'voice') {
      const cur = mediaUrl((Array.isArray(n.images) ? n.images[0] : ''));
      const hist = Array.isArray(n.history) ? n.history.filter(x => x && mediaUrl(x)) : [];
      const item = (cur && hist.find(x => mediaUrl(x) === cur)) || hist[hist.length - 1] ||
        (Array.isArray(n.images) ? n.images[0] : null);
      return stampOfItem(item);
    }
    /* 其余一律按「版本池 = n.images」读（图片节点、output、video-compose 这类
       自定义 type 都在这里）：上传素材没有 ts，自然不显示 */
    if (n.type === 'prompt') return null;
    {
      const pool = Array.isArray(n.images) ? n.images.filter(x => x && mediaUrl(x)) : [];
      if (!pool.length) return null;
      const want = String(n.finalUrl || '');
      const item = (want && pool.find(x => mediaUrl(x) === want)) || pool[pool.length - 1];
      return stampOfItem(item);
    }
  }

  /* 正在跑：基线 setRunning 把 start 记在 state.running[id].startedAt（唯一来源） */
  function runningStart(n) {
    const api = h3();
    const run = api && api.state && api.state.running;
    const r = run && n && run[n.id];
    return num(r && r.startedAt);
  }

  /* 先落卡再跑（蒙版工作室 / 扩图 / 插帧 …）：这些派生任务不走基线的 setRunning，
     起点在 `node.pending.t0`（产物回来 commitDerived 会把 pending 删掉）。
     failed 的那种不算在跑（卡上已有红条），交给账本那一行。 */
  function pendingStart(n) {
    const p = n && n.pending;
    if (!p || p.failed) return 0;
    return num(p.t0);
  }

  /* ------------------------------ 画角标 ------------------------------ */
  /* 一枚角标该写什么（三档口径见文件头）。返回 null = 这个节点没有可写的东西
     （上传 / 导入的素材，本来就没有「生成」这回事）。 */
  function viewOf(n) {
    const start = runningStart(n) || pendingStart(n);
    if (start) {
      const ms = Math.max(0, Date.now() - start);
      return {
        when: fmtWhen(start) + ' 起',
        cost: fmtCost(ms) || '0s',
        title: fullTime(start) + ' 开始（生成中）· 已用 ' + fmtCostCN(ms),
        /* 4 秒一档：签名变了才写 DOM，正在跑的秒表才跟得上而又不会每帧重绘 */
        sig: 'run|' + start + '|' + Math.floor(ms / 4000)
      };
    }
    const st = stampOf(n);
    if (st) {
      const cost = fmtCost(st.runMs);
      return {
        when: fmtWhen(st.ts),
        cost: cost,
        title: fullTime(st.ts) + ' 生成' + (cost ? ' · 用时 ' + fmtCostCN(st.runMs) : ' · 用时未记录'),
        sig: st.ts + '|' + st.runMs
      };
    }
    /* 跑过但没产物（失败 / 中断）：账本里那一行的时间与耗时还是有意义的，
       否则「这个节点到底跑过没有」在卡面上完全看不出来 */
    const lg = ledgerOfNode(n.id);
    if (lg && lg.at && lg.status !== 'running') {
      const cost = fmtCost(lg.runMs);
      return {
        when: fmtWhen(lg.at),
        cost: cost,
        title: fullTime(lg.at) + ' 那一轮结束' + (cost ? ' · 用时 ' + fmtCostCN(lg.runMs) : '')
          + (lg.status === 'failed' ? ' · 生成失败' : ''),
        sig: 'lg|' + lg.at + '|' + lg.runMs
      };
    }
    return null;
  }

  /* 竖卡（媒体比宽高）：横排塞不下「标题 + 生成 + 时间 · 耗时」，标题独占第一行、
     时间挪到第二行（CSS 里 .nt-tall 负责换行）；紧凑档没有第二行的余量，
     退回「时间 / 耗时」上下两行的小角标。
     判据读媒体框实际尺寸（CSS px，不受画布缩放影响），不认 n.cardW/cardH
     —— 那是历史值，竖卡也有没打上标记的。 */
  function isTall(el) {
    const box = el.querySelector('.h3-media');
    if (!box) return false;
    const w = box.offsetWidth || 0;
    const h = box.offsetHeight || 0;
    return w > 0 && h > 0 && w < h;
  }

  function paint(el, n) {
    const head = el.querySelector(':scope > .h3-node-head');
    if (!head) return;
    let span = head.querySelector(':scope > .nt-time');
    const view = viewOf(n);
    if (!view) {
      if (span) span.remove();
      delete el.dataset.nt;
      el.classList.remove('nt-tall');
      return;
    }
    const tall = isTall(el);
    if (el.classList.contains('nt-tall') !== tall) el.classList.toggle('nt-tall', tall);
    const text = view.when + (view.cost ? ' · ' + view.cost : '');
    const sig = view.sig + (tall ? '|t' : '|w');
    if (span && el.dataset.nt === sig && span.textContent === text) return;   // 没变化：DOM 不碰
    el.dataset.nt = sig;
    if (!span) {
      span = document.createElement('span');
      span.className = 'nt-time';
      const actions = head.querySelector(':scope > .h3-node-head-actions');
      head.insertBefore(span, actions || null);
    }
    if (span.textContent !== text) span.textContent = text;
    span.title = view.title;
  }

  function fmtCostCN(ms) {
    const s = Math.max(1, Math.round((Number(ms) || 0) / 1000));
    if (s < 60) return s + ' 秒';
    return Math.floor(s / 60) + ' 分 ' + pad(s % 60) + ' 秒';
  }

  function sweep() {
    const api = h3();
    const layer = document.getElementById('nodeLayer');
    if (!api || !api.state || !layer) return;
    const byId = new Map();
    (api.state.nodes || []).forEach(n => { if (n && n.id) byId.set(String(n.id), n); });
    layer.querySelectorAll('.h3-node').forEach(el => {
      const id = el.dataset.id || String(el.id || '').replace(/^n_/, '');
      const n = byId.get(String(id));
      if (!n) return;
      try { paint(el, n); } catch (e) { /* 单个节点出错不拖累整张画布 */ }
    });
    try { decorateCompare(api.state); } catch (e) { /* 对比窗口没开就算了 */ }
  }

  /* ------------------- 基线「N 个版本对比」窗口的版本时间 ------------------- */
  /* 图片版对比（openImageCompare）的脚注本来就带完整时间；视频版（openCompare）
     只有「v3 · 10.0s」。这里按格子上的 data-cmp-item（产物 url）反查那一版的
     createdAt，补在时长后面 —— 同一格重建时由观察器再补一次。 */
  function tsOfUrl(s, url) {
    if (!url || !s) return 0;
    const nodes = s.nodes || [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      const segs = Array.isArray(n.segments) ? n.segments : [];
      for (let k = 0; k < segs.length; k++) {
        const list = Array.isArray(segs[k] && segs[k].results) ? segs[k].results : [];
        for (let j = 0; j < list.length; j++) {
          if (mediaUrl(list[j]) === url) return num(list[j].createdAt || list[j].ts);
        }
        if (segs[k] && mediaUrl(segs[k].result) === url) return num(segs[k].createdAt);
      }
      const pool = Array.isArray(n.images) ? n.images : [];
      for (let j = 0; j < pool.length; j++) {
        if (mediaUrl(pool[j]) === url) return num(pool[j].ts || pool[j].createdAt);
      }
    }
    return 0;
  }

  function decorateCompare(s) {
    const modal = document.getElementById('compareModal');
    if (!modal || modal.hidden) return;
    const grid = document.getElementById('compareGrid');
    if (!grid) return;
    grid.querySelectorAll('.h3-cmp-item[data-cmp-item]').forEach(item => {
      const foot = item.querySelector('.h3-cmp-foot > span');
      if (!foot || foot.dataset.ntTime) return;
      const ts = tsOfUrl(s, item.getAttribute('data-cmp-item') || '');
      if (!ts) return;
      foot.dataset.ntTime = String(ts);
      foot.title = fullTime(ts) + ' 生成';
      foot.textContent = (foot.textContent || '').trim() + ' · ' + fmtWhen(ts);
    });
  }

  let queued = false;
  let running = false;
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (running) return;
      running = true;
      try { sweep(); } catch (e) { /* 画布没就绪：下一次 DOM 变动再来 */ }
      running = false;
    });
  }

  function boot() {
    const layer = document.getElementById('nodeLayer');
    if (!layer) return;
    /* 只认 childList：节点重建、增删都会走这里；属性变化（拖动坐标）不重扫 */
    const obs = new MutationObserver(muts => {
      for (const m of muts) {
        if (m.type === 'childList' && (m.addedNodes.length || m.removedNodes.length)) {
          schedule();
          return;
        }
        if (m.type === 'attributes') { schedule(); return; }
      }
    });
    obs.observe(layer, { childList: true, subtree: true });
    /* 版本对比窗口是基线按需重建的：打开 / 换版本都会整块重铺 */
    const cmp = document.getElementById('compareModal');
    if (cmp) obs.observe(cmp, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    schedule();
    setTimeout(schedule, 300);
    /* 生成完成 / 采纳换版时 state 变了但末尾可能没触发节点重建（同一 _html），
       低频兜一遍；签名比对过，没变化时零 DOM 写入 */
    setInterval(schedule, 4000);
  }

  window.__nt = { stampOf, runMsOf, logRunMsOf, fmtWhen, fmtCost, fullTime, paint, sweep,
    viewOf, ledgerOfUrl, ledgerOfNode, runningStart, pendingStart };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
