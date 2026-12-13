/* 画布打开提速与顶部进度条（补丁层 追加，不改基线一行）
 * ------------------------------------------------------------------
 * 背景（2026-11-08 实测）：打开一张 161 节点画布时，浏览器要在无缓存状态下
 * 拉 16 个 JS/CSS + 1.3MB 画布 JSON + 首屏几十张缩略图，期间顶栏一直写着
 * 「0 段 / 已同步」，用户只能看着白屏等。后端已加 GZip + Cache-Control
 * （见 app/main.py），二次打开缩略图与静态资源直接走浏览器缓存、零请求。
 *
 * 本组件只做「感知」部分：
 *   1. boot 早期把顶栏 canvasMeta 改成「载入中…」、saveState 改成「同步画布…」，
 *      告诉用户数据在拉取，而不是画布是空的；
 *   2. 页面顶部加一条 2px 的跑动进度条（没有真实百分比，按阶段推进）；
 *   3. 上游 render() 把 canvasMeta 覆写成「N 个节点 · N 段」时视为载入完成，
 *      进度条充满后淡出，文案交给上游管理。
 *   4. 载入完成（或超时兜底）时把「同步画布…」归位成「已同步 / 未保存」——
 *      上游只在真要存盘时重写这个元素，只打开看看的画布没人归位（见 settleSave）。
 * 不拦截任何请求、不改任何上游状态字段；MutationObserver 只听 canvasMeta。
 */
  (function () {
    'use strict';
    var VERSION = '2026.12.12.1';
    if (window.__bootBoost) return;
    window.__bootBoost = { VERSION: VERSION };

    function $(sel) { return document.querySelector(sel); }

    /* ---- 顶部进度条 ---- */
    var bar = document.createElement('div');
    bar.className = 'bb-topbar';
    bar.innerHTML = '<i class="bb-fill"></i>';
    (document.body || document.documentElement).appendChild(bar);

    /* 阶段推进：不确定进度用「跑到 80% 后放慢」的经典做法 */
    var fill = bar.querySelector('.bb-fill');
    var pct = 8;
    function paint() { fill.style.width = pct + '%'; }
    paint();
    var timer = setInterval(function () {
      if (pct >= 85) return;               // 后面等 render 完成的信号
      pct += pct < 45 ? 7 : 3;             // 先快后慢，视觉上一直在动
      paint();
    }, 120);

    function finish() {
      clearInterval(timer);
      pct = 100;
      paint();
      bar.classList.add('bb-done');        // CSS 淡出后自动 display:none
      setTimeout(function () { if (bar.parentNode) bar.parentNode.removeChild(bar); }, 700);
      settleSave();
    }

    /* ---- 保存态文案归位 ----
       「同步画布…」是我们盖上去的遮罩，为的是别让人把「还没拉回来」看成「画布是空的」。
       但上游 #saveState 只在**真要存盘**时才重写（scheduleSave / saveNow）——
       打开了不编辑的画布一次都不写，于是这句遮罩永远挂着：干净的 0 节点画布也显示
       「同步画布…」，看起来像在后台一直同步（2026-12-12 用户截图「一个空的画布为什么
       还要同步」）。实测空画布与 36 节点画布打开 7 秒内 PUT 都是 0 次、updated_at 不变。
       所以载入完成 / 超时两条路都归位一次；**只动我们自己写的那句**，上游已经写成
       「未保存 / 保存失败」时不许覆盖（那是真状态）。 */
    function settleSave() {
      var el = $('#saveState');
      if (!el || el.textContent !== '同步画布…') return;
      var h = window.__h3;
      var dirty = !!(h && h.state && h.state.dirty);
      el.textContent = dirty ? '未保存' : '已同步';
      el.className = dirty ? 'dirty' : 'saved';
    }

    /* ---- 顶栏文案：载入中 ---- */
    var meta = $('#canvasMeta');
    var save = $('#saveState');
    if (meta && meta.textContent === '0 段') meta.textContent = '载入中…';
    if (save && save.textContent === '已同步') save.textContent = '同步画布…';

    /* ---- 完成信号：上游 render() 写 canvasMeta ----
       性能约定（与 canvas-far-mode 同款）：observer 只挂目标元素本身，
       不挂全文档 subtree——大画布每帧都有 DOM 写入，挂文档上会每帧回调。 */
    var done = false;
    var mo = new MutationObserver(function () {
      if (done) return;
      var t = (meta || $('#canvasMeta') || {}).textContent || '';
      /* 上游写的是 `${n} 个节点 · ${m} 段`；「载入中…」是我们自己写的 */
      if (t.indexOf('载入中') === -1 && t.trim() !== '' && t !== '0 段') {
        done = true;
        mo.disconnect();
        finish();
      }
    });
    function watchMeta() {
      meta = $('#canvasMeta');
      if (meta) {
        mo.observe(meta, { childList: true, characterData: true });
        /* 信号可能已经来过（脚本挂 defer，boot 可能先跑完）——立刻查一次 */
        var t = meta.textContent || '';
        if (t.indexOf('载入中') === -1 && t.trim() !== '' && t !== '0 段') {
          done = true; mo.disconnect(); finish();
        }
      } else {
        /* h3app 还没解析到？下一轮再试（boot-boost 挂 body 末尾，正常直接命中） */
        setTimeout(watchMeta, 60);
      }
    }
    watchMeta();

    /* 兜底：任何没等到完成信号的情况（空画布/接口 404/请求被挂住），超时自动撤条。
       并且**必须把顶栏的「载入中…」改掉**：上游一次 render 都没跑成时，那句文案会
       一直挂着，用户看到的就是「画布加载中」永不结束（2026-11-29 实测）。改成
       可点的失败态，让人一步就能重试，而不是反复刷新等。 */
    var BOOT_TIMEOUT_MS = Number(window.__bootTimeoutMs) || 12000;
    setTimeout(function () {
      if (done) return;
      mo.disconnect();
      finish();
      var el = $('#canvasMeta');
      if (el && (el.textContent || '').indexOf('载入中') >= 0) {
        el.textContent = '载入超时 · 点击重试';
        el.style.cursor = 'pointer';
        el.title = '画布数据没有在预期时间内返回，点这里重新载入';
        el.onclick = function () { location.reload(); };
      }
    }, BOOT_TIMEOUT_MS);
  })();
