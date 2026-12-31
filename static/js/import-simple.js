/* 极简导入 = 全局弹窗（AGENTS 10.3）：选一个类型 + 拖一份 json，参数按类型自动配好。
 *
 * 与上一批（4.28）的区别：表单不再是 workflow-exchange.html 里的一张卡，
 * 而是一个**一份实例的全局弹窗**。任意页面引这一行脚本、给按钮加
 * `data-import-open`（或直接调 `window.__importOpen()`）就能就地打开，不用跳页。
 *
 * 组件不做参数定制：图片只开分辨率（宽高）+ 提示词，视频按文字生成 / 参考生成
 * 决定要不要开参考素材槽，音频只开提示词 + 时长 + 参考音频。要增减参数，
 * 导入后去 /param-panel?source=model|<id>，那里写回同一份 .config.json。
 * 「详细导入」（分析卡 / 参数映射 / 节点图 / 专家模式）仍留在工作流互通页，
 * 弹窗底部只给一条链接，不把大表格塞进浮层。
 *
 * 挂载位置：优先挂 `window.top.document`。设置弹窗用 iframe ?embed=1 嵌了
 * /comfy-simple，弹窗若挂在 iframe 里会被父窗口裁掉；挂顶层即可盖住整个窗口。
 * 同源前提下跨 document 的元素、事件与 FileReader 都可用；跨域访问失败则回落自身。
 * CSS 与版本戳沿用 settings-modal.js 的做法，源码里不写死 ?v=。
 */
(function () {
  'use strict';

  var host;
  try { host = (window.top && window.top.document) ? window.top : window; }
  catch (e) { host = window; }                 // 跨域 iframe：退回自己
  var inFrame = host !== window;
  var doc = host.document;

  /* 一份实例：顶层页面已经建好弹窗时，iframe 里的脚本只复用它的 open，
     但仍要在自己的 document 上挂委托，否则 iframe 里的按钮点了没反应。 */
  if (host.__importOpen) {
    window.__importOpen = host.__importOpen;
    window.__importClose = host.__importClose;
    if (inFrame) bindDelegate(document, host.__importOpen, host.__importClose);
    return;
  }

  var CSS_HREF = '/static/css/import-modal.css?v=' +
    (host.__ASSET_V__ || window.__ASSET_V__ || '');
  var MAX_BYTES = 8 * 1024 * 1024;
  var FACES = {
    'image': '分辨率（宽 / 高）+ 提示词，其余保持工作流原值。',
    'video|text': '提示词 + 分辨率 + 时长；文字生成不放参考素材槽。',
    'video|reference': '提示词 + 分辨率 + 时长 + 参考图 / 视频 / 音频槽。',
    'audio': '提示词 + 时长 + 参考音频，其余保持工作流原值。'
  };
  var state = { kind: 'image', subtype: 'text', doc: null, fileName: '', fileSize: 0,
    nodes: 0, nameTouched: false, busy: false };
  var modal = null;

  var TEMPLATE = ''
    + '<div class="im-modal" id="importModal" hidden>'
    + '  <div class="im-card" role="dialog" aria-modal="true" aria-label="导入工作流">'
    + '    <div class="im-head">'
    + '      <div><h3>导入工作流</h3><p>选个类型，把 ComfyUI 导出的 json 拖进来；参数自动配好，导入即成 AI 应用</p></div>'
    + '      <div class="spacer"></div>'
    + '      <button class="im-x" id="imClose" type="button" title="关闭">✕</button>'
    + '    </div>'
    + '    <div class="im-body">'
    + '      <div id="simpleCard">'
    + '        <span class="im-label">工作流类型</span>'
    + '        <div class="we-simple-kind" id="simpleKinds">'
    + '          <button type="button" class="on" data-kind="image">生成图像</button>'
    + '          <button type="button" data-kind="video">生成视频</button>'
    + '          <button type="button" data-kind="audio">生成音频</button>'
    + '        </div>'
    + '        <div class="we-simple-sub" id="simpleVideoSub" hidden>'
    + '          <span>这条视频工作流是</span>'
    + '          <button type="button" class="on" data-sub="text">文字生成</button>'
    + '          <button type="button" data-sub="reference">参考生成</button>'
    + '        </div>'
    + '        <label class="im-field"><span>工作流名称（可留空，用文件名）</span>'
    + '          <input id="simpleName" type="text" maxlength="60" placeholder="为你的工作流命名"></label>'
    + '        <div class="im-drop" id="simpleDrop" role="button" tabindex="0">'
    + '          <input type="file" id="simpleFile" accept=".json,application/json" hidden>'
    + '          <div class="im-drop-empty" id="simpleDropEmpty">'
    + '            <div class="im-drop-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 15v3a2 2 0 002 2h12a2 2 0 002-2v-3"/></svg></div>'
    + '            <strong>把工作流文件拖到这里，或 <span class="link" id="simplePick">点这里选择</span></strong>'
    + '            <p>支持 ComfyUI 导出的 json 工作流文件 · 不超过 8 MB</p>'
    + '          </div>'
    + '          <div class="im-file" id="simpleFileRow" hidden>'
    + '            <i class="im-file-ok">✓</i>'
    + '            <span class="im-file-main">'
    + '              <b id="simpleFileName"></b><em id="simpleFileMeta"></em></span>'
    + '            <button class="im-file-act" id="simpleReplace" data-act="replace" type="button">换一份</button>'
    + '            <button class="im-file-act" id="simpleClear" data-act="clear" type="button">移除</button>'
    + '          </div>'
    + '        </div>'
    + '        <div class="we-simple-note" id="simpleNote"></div>'
    + '        <div class="im-foot">'
    + '          <span class="im-tip" id="simpleTip">一次一份；接完画布与 AI 应用库同时出现</span>'
    + '          <div class="spacer"></div>'
    + '          <a class="im-link" id="simpleDetail" href="/workflow-exchange?direction=import&amp;detail=1&amp;from=modal">详细导入 →</a>'
    + '          <button class="im-btn primary" id="simpleConfirm" type="button" disabled>＋ 添加工作流</button>'
    + '        </div>'
    + '        <div class="im-toast" id="imToast" hidden></div>'
    + '      </div>'
    + '      <div class="im-done" id="imDone" hidden>'
    + '        <div class="im-ok"><i>✓</i><b id="imDoneTitle">已经接进来了</b></div>'
    + '        <p id="imDoneText">画布、模型应用、AI 应用库是同一条记录，导入一次就够；'
    + '          要逐参数定制，去参数面板勾选开放哪些字段。</p>'
    + '        <p class="im-warn" id="imDoneWarn" hidden></p>'
    + '        <div class="im-foot">'
    + '          <a class="im-btn primary" id="imDoneParams" href="#">① 设置参数面板</a>'
    + '          <a class="im-btn" id="imDoneApps" href="/apps">② 去 AI 应用库</a>'
    + '          <button class="im-btn" id="imDoneAgain" type="button">再导入一份</button>'
    + '          <button class="im-btn" id="imDoneClose" type="button">完成</button>'
    + '        </div>'
    + '      </div>'
    + '    </div>'
    + '  </div>'
    + '</div>';

  function $(sel, root) { return (root || doc).querySelector(sel); }
  function $$(sel, root) {
    return Array.prototype.slice.call((root || doc).querySelectorAll(sel));
  }
  function injectCss() {
    if (doc.querySelector('link[data-im-css]')) return;
    var link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-im-css', '1');
    doc.head.appendChild(link);
  }
  /* 画布页没有 shell.css，`--card` 不存在，var() 会解成透明；挂 im-bare 用 CSS 里的
     深色兜底。跟 settings-modal.js 的 sm-bare 是同一个坑。 */
  function bareHost() {
    try {
      var v = host.getComputedStyle(doc.documentElement).getPropertyValue('--card');
      return !String(v || '').trim();
    } catch (e) { return false; }
  }
  function toast(msg, bad) {
    var box = $('#imToast', modal);
    if (!box) return;
    box.textContent = msg;
    box.classList.toggle('error', !!bad);
    box.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { box.hidden = true; }, 4200);
  }
  async function postJSON(path, body) {
    var res = await fetch(path, { method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    var text = await res.text();
    var data;
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { detail: text }; }
    if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
    return data;
  }
  function defaultTitle(name) {
    return String(name || '').replace(/\.json$/i, '').trim() || '未命名工作流';
  }
  /* 文件名兜底 id 也用 UUID：同一秒导入两个同名文件时，时间戳式的 slug 会撞成同一条 */
  function uuid4() {
    var c = window.crypto || {};
    if (typeof c.randomUUID === 'function') return c.randomUUID().replace(/-/g, '');
    var b = new Uint8Array(16);
    if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return Array.from(b, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
  }
  function fileSlug(name) {
    var base = defaultTitle(name).toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return base || ('wf-' + uuid4());
  }
  /* 节点数 = 「这份 json 真的解析出来了」的唯一显式证据（读文件成功但内容是空对象时，
     只有文件名好看，用户看不出区别）。API 格式是 id → 节点，UI 格式是 nodes[]。 */
  function nodeCount(doc) {
    if (!doc || typeof doc !== 'object') return 0;
    if (Array.isArray(doc.nodes)) return doc.nodes.length;
    return Object.keys(doc).filter(function (k) { return /^\d+$/.test(k); }).length;
  }
  function sizeText(n) {
    if (!n) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function paint() {
    $$('#simpleKinds button', modal).forEach(function (btn) {
      btn.classList.toggle('on', btn.dataset.kind === state.kind);
    });
    var isVideo = state.kind === 'video';
    var sub = $('#simpleVideoSub', modal);
    if (sub) sub.hidden = !isVideo;
    $$('#simpleVideoSub button', modal).forEach(function (btn) {
      btn.classList.toggle('on', btn.dataset.sub === state.subtype);
    });
    var face = FACES[isVideo ? 'video|' + state.subtype : state.kind];
    $('#simpleNote', modal).textContent =
      '默认开放：' + face + ' 要逐参数定制，导入后到「参数面板」勾。';
    /* 选中文件后，拖拽区就地变成文件卡：文件名 / 节点数 / 大小都在这儿，
       底部只留一句「下一步做什么」，不让两处各说一遍。 */
    var has = !!state.doc;
    $('#simpleDropEmpty', modal).hidden = has;
    $('#simpleFileRow', modal).hidden = !has;
    $('#simpleDrop', modal).classList.toggle('has-file', has);
    $('#simpleDrop', modal).tabIndex = has ? -1 : 0;   /* 已选之后它不再是按钮 */
    if (has) {
      var nameEl = $('#simpleFileName', modal);
      nameEl.textContent = state.fileName;
      nameEl.title = state.fileName;
      $('#simpleFileMeta', modal).textContent = [
        state.nodes ? state.nodes + ' 个节点' : '', sizeText(state.fileSize)
      ].filter(Boolean).join(' · ');
    }
    $('#simpleConfirm', modal).disabled = !has || state.busy;
    $('#simpleTip', modal).textContent = has
      ? '已选好 · 点「添加工作流」接入'
      : '一次一份；接完画布与 AI 应用库同时出现';
    $('#simpleConfirm', modal).textContent = state.busy ? '接入中…' : '＋ 添加工作流';
  }

  /* 丢弃已选文件：名称是自动填的也一起清掉，否则会留一个对不上文件的名字。
     用户自己敲过的名字保留（他可能就是想先定名再选文件）。 */
  function clearFile() {
    state.doc = null; state.fileName = ''; state.fileSize = 0; state.nodes = 0;
    $('#simpleFile', modal).value = '';
    if (!state.nameTouched) $('#simpleName', modal).value = '';
    paint();
  }

  function readFile(file) {
    if (!file) return;
    if (file.size > MAX_BYTES) { toast('文件超过 8 MB，换一份小一点的', true); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      try {
        var data = JSON.parse(text);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('不是工作流对象');
        var nodes = nodeCount(data);
        if (!nodes) throw new Error('里面没有节点，不像是导出的工作流');
        state.doc = data;
        state.fileName = file.name || 'workflow.json';
        state.fileSize = file.size || text.length;
        state.nodes = nodes;
        /* 名称留空时后端本来也拿文件名兜底，这里把隐式变显式：用户看得见将要叫什么，
           想改直接改；自己敲过名字的（nameTouched）换文件不覆盖。 */
        if (!state.nameTouched) $('#simpleName', modal).value = defaultTitle(state.fileName);
        paint();
      } catch (e) {
        state.doc = null;
        toast('读不懂这份 json：' + e.message, true);
        paint();
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  /* 成功后通知所有关心「目录变了」的页面：应用库重载列表、互通页重载来源下拉，
     已接入模型列表直接复用页面自己的刷新按钮（R20：不写第二份刷新实现）。 */
  function emit(out) {
    var fire = function (W) {
      if (!W || !W.CustomEvent) return;
      try { W.dispatchEvent(new W.CustomEvent('import:done', { detail: out })); }
      catch (e) { /* 某个窗口不支持就跳过 */ }
      try { W.dispatchEvent(new W.CustomEvent('we:models-changed')); }
      catch (e) { /* 同上 */ }
    };
    fire(host);
    if (inFrame) fire(window);
    var refresh = doc.getElementById('wmRefresh');
    if (refresh) refresh.click();
  }

  function showDone(out) {
    var model = out.model || {};
    $('#simpleCard', modal).hidden = true;
    $('#imDone', modal).hidden = false;
    $('#imDoneTitle', modal).textContent = '「' + (model.label || model.id || '工作流') + '」已经接进来了';
    $('#imDoneParams', modal).textContent = '① 设置参数面板';
    $('#imDoneParams', modal).href =
      '/param-panel?source=' + encodeURIComponent('model|' + (model.id || ''));
    $('#imDoneApps', modal).href = '/apps?focus=' + encodeURIComponent(model.id || '');
    var warn = $('#imDoneWarn', modal);
    warn.hidden = !(out.simple && out.simple.fallback);
    if (!warn.hidden) warn.textContent = out.simple.fallback;
    /* 从「详细导入」打开的，页面完成卡也同步一份：关掉弹窗后仍看得到老流程的结果。 */
    if (typeof host.__weShowDone === 'function' &&
        doc.body.classList.contains('we-detail')) host.__weShowDone(out);
    emit(out);
    /* UI2：导入后弹轻量确认卡（自动归类 / 展示名 / 一句话说明），可跳过 */
    try {
      if (window.TingyinUI2 && model.id) window.TingyinUI2.confirmImport({ id: model.id });
    } catch (e) { /* 确认弹窗失败不影响导入完成卡 */ }
    /* 依赖清单：工作流导入后说清要哪些权重/节点、本机缺什么、放哪个目录。
       跨目录已有的服务端已标「别处已有」，不会让用户重复下载。 */
    if (out.dependencies && typeof host.__depsOpen === 'function') {
      host.__depsOpen(out.dependencies, { title: model.label || model.id || '工作流' });
    }
  }

  async function submit() {
    if (state.busy) return;
    if (!state.doc) return;
    var btn = $('#simpleConfirm', modal);
    state.busy = true;
    btn.disabled = true;
    btn.textContent = '接入中…';
    try {
      var title = ($('#simpleName', modal).value || '').trim() || defaultTitle(state.fileName);
      var slug = fileSlug(state.fileName);
      var out = await postJSON('/api/workflow-exchange/import-simple', {
        workflow: state.doc,
        kind: state.kind,
        subtype: state.kind === 'video' ? state.subtype : '',
        title: title,
        name: slug,
        model_id: slug
      });
      showDone(out);
    } catch (e) {
      var msg = e.message || '导入失败';
      toast(msg.indexOf('已存在') >= 0
        ? '同名工作流已存在：改个名称重新导入，或到「详细导入」里覆盖'
        : msg, true);
    } finally {
      state.busy = false;
      btn.textContent = '＋ 添加工作流';
      paint();
    }
  }

  function reset() {
    state.doc = null; state.fileName = ''; state.fileSize = 0; state.nodes = 0;
    state.busy = false; state.nameTouched = false;
    $('#simpleName', modal).value = '';
    $('#simpleFile', modal).value = '';
    $('#simpleCard', modal).hidden = false;
    $('#imDone', modal).hidden = true;
    $('#imToast', modal).hidden = true;
    paint();
  }

  function open() {
    if (!modal) return;
    reset();
    modal.hidden = false;
    doc.body.classList.add('im-open');
    modal.classList.toggle('im-bare', bareHost());
    try { $('#simpleName', modal).focus({ preventScroll: true }); }
    catch (e) { /* 老浏览器不支持 focus options，忽略 */ }
  }
  function close() {
    if (!modal) return;
    modal.hidden = true;
    doc.body.classList.remove('im-open');
  }

  function bind() {
    var kinds = $('#simpleKinds', modal);
    kinds.addEventListener('click', function (ev) {
      var btn = ev.target.closest('button[data-kind]');
      if (!btn) return;
      state.kind = btn.dataset.kind;
      paint();
    });
    var subs = $('#simpleVideoSub', modal);
    subs.addEventListener('click', function (ev) {
      var btn = ev.target.closest('button[data-sub]');
      if (!btn) return;
      state.subtype = btn.dataset.sub;
      paint();
    });
    /* 整块拖拽区都可点：那么大一块只有中间几个字能点，是最典型的「交互差」。
       已选文件后点卡片不再重选（误触会白丢一次选择），换文件走卡里的「换一份」。 */
    var drop = $('#simpleDrop', modal);
    var pick = function () { $('#simpleFile', modal).click(); };
    drop.addEventListener('click', function (ev) {
      if (ev.target.closest('[data-act]')) return;
      if (state.doc) return;
      pick();
    });
    drop.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      if (state.doc) return;
      ev.preventDefault();
      pick();
    });
    $('#simplePick', modal).addEventListener('click', function (ev) {
      ev.stopPropagation();       /* 别让 drop 的委托再点一次文件框 */
      pick();
    });
    $('#simpleReplace', modal).addEventListener('click', function (ev) {
      ev.stopPropagation();
      pick();
    });
    $('#simpleClear', modal).addEventListener('click', function (ev) {
      ev.stopPropagation();
      clearFile();
    });
    /* 用户自己敲过名字就不再被文件名覆盖（清空视为没敲过，下次选文件重新填） */
    $('#simpleName', modal).addEventListener('input', function (ev) {
      state.nameTouched = !!String(ev.target.value || '').trim();
    });
    $('#simpleFile', modal).addEventListener('change', function (ev) {
      readFile(ev.target.files && ev.target.files[0]);
      ev.target.value = '';
    });
    /* 弹窗里的 drop 要拦住冒泡：workflow-exchange.js 在 document 上绑了全局 drop，
       不拦的话会被隐藏的老分析流程抢走；拖到遮罩上也不该触发别的页面的处理。 */
    var card = $('#simpleCard', modal);
    ['dragenter', 'dragover'].forEach(function (name) {
      card.addEventListener(name, function (ev) {
        ev.preventDefault(); ev.stopPropagation();
        modal.classList.add('over');
      });
    });
    ['dragleave', 'drop'].forEach(function (name) {
      card.addEventListener(name, function (ev) {
        ev.preventDefault(); ev.stopPropagation();
        modal.classList.remove('over');
      });
    });
    card.addEventListener('drop', function (ev) {
      readFile(ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0]);
    });
    $('#simpleConfirm', modal).addEventListener('click', submit);
    $('#imClose', modal).addEventListener('click', close);
    $('#imDoneClose', modal).addEventListener('click', close);
    $('#imDoneAgain', modal).addEventListener('click', reset);
    modal.addEventListener('click', function (ev) {
      if (ev.target === modal) close();
    });
  }

  /* 委托挂在两个 document 上：按钮可能在顶层页面，也可能在设置弹窗的 iframe 里。 */
  function bindDelegate(target, openFn, closeFn) {
    if (!target || target.__imDelegate) return;
    target.__imDelegate = true;
    target.addEventListener('click', function (ev) {
      var el = ev.target && ev.target.closest && ev.target.closest('[data-import-open]');
      if (!el) return;
      ev.preventDefault();
      openFn();
    });
    target.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && typeof closeFn === 'function') closeFn();
    });
  }

  /* 深链兜底：万一某页把本组件排在页面脚本之后，页面自己的
     applyImportDeepLink() 调用时 __importOpen 还不存在；组件加载完自己补一次。
     已打开的就不重复 reset，避免和页面脚本抢状态。 */
  function autoOpenFromDeepLink() {
    var q = new URLSearchParams(location.search);
    if (!/^\/workflow-exchange(?:\.html)?$/.test(location.pathname)) return;
    if (!q.get('from') || q.get('detail') === '1' ||
        q.get('direction') === 'export') return;
    setTimeout(function () { if (modal && modal.hidden) open(); }, 0);
  }

  injectCss();
  var box = doc.createElement('div');
  box.innerHTML = TEMPLATE;
  modal = box.firstElementChild;
  doc.body.appendChild(modal);
  bind();
  bindDelegate(doc, open, close);
  if (inFrame) bindDelegate(document, open, close);
  host.__importOpen = window.__importOpen = open;
  host.__importClose = window.__importClose = close;
  autoOpenFromDeepLink();
})();
