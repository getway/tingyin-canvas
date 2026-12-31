/* canvas-prompt-ai.js —— 节点提示词框的 AI 联动（不改 h3-canvas.js 基线）
 *
 * 画布有两个提示词入口，用户真正常用的是 dock 的轻量 textarea：
 *   1. dock（window.__nd）：单击节点 → .nd-dock textarea.nd-prompt，写回 __h3.setPromptOf；
 *   2. 完整面板：只在「参数」入口打开，#promptBox 富文本。
 * 两个入口都挂同一排 AI 动作（扩写 / 适配 / 翻译 / 润色 + 撤销），
 * 复用同一份后端 /api/prompt-tasks，模型从 /api/agents 读已配置的大模型。
 *
 * R3：只操作 DOM + window.__h3 / window.__nd 导出接口，基线一行不动。
 * R16：样式戳走 __ASSET_V__，源码不写版本号。
 */
(function () {
  'use strict';

  var CSS_HREF = '/static/css/canvas-prompt-ai.css?v=' + (window.__ASSET_V__ || '');
  var KEY_MODEL = 'cpa.model';
  var KEY_LANG = 'cpa.lang';
  var KEY_EXTRA = 'cpa.extra';
  var KEY_SKILL = 'cpa.skill';
  var KEY_HIST = 'cpa.hist.';       // + canvasId：每个节点被 AI 改写前的原稿
  var HIST_CAP = 20;                // 每节点最多留 20 份原稿（多的丢最老的）
  var HIST_BYTES = 60000;           // 单节点原稿总量上限（约 60KB 正文）
  var HIST_SHOW = 6;                // 动作条下最多平铺 6 个可点回的版本
  var bus = new WeakMap();          // node -> { running, act }，同一节点只跑一个任务
  var cache = null;                 // { at, agents }
  var skillCache = null;            // 提示词技能清单（/api/prompt-skills）
  var bars = [];                    // 两个入口的动作条
  var observers = [];

  function h3() { return window.__h3 || null; }
  function nd() { return window.__nd || null; }
  function panelNode() {
    var h = h3();
    return h && h.state && h.state.panelId ? h.nodeById(h.state.panelId) : null;
  }
  function esc(s) { return window.TingyinDOM.escNoQuote(s); }
  function notify(msg, bad) {
    var h = h3();
    if (h && h.toast) h.toast(msg, !!bad);
  }
  /* 额外约束存在 localStorage：两个入口共享，重开画布还在。
     点「AI 扩写 / H3 适配」先弹窗让用户填，确认后才发请求。 */
  function loadExtra() {
    try { return localStorage.getItem(KEY_EXTRA) || ''; } catch (e) { return ''; }
  }
  function saveExtra(v) {
    try { localStorage.setItem(KEY_EXTRA, v); } catch (e) { }
  }

  /* --------------------------- 原稿账本（可多级回退） ---------------------------
     以前「撤销本次」只存在内存里的一个 n._cpaBefore：只能退一步，刷新就没，
     而且会被整份写进画布 JSON（每个改写过的节点多背 1~2KB）。
     现在改成按画布存 localStorage：每次 AI 改写前把当时的全文记一份，带动作名与时间，
     动作条下面平铺出来，点哪个回到哪个。它只是「原稿」账本，不参与生成，丢了不影响产物。 */
  function canvasId() {
    try {
      var q = new URLSearchParams(location.search).get('id');
      if (q) return q;
      var m = location.pathname.match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }
  function histKey() { return KEY_HIST + (canvasId() || 'none'); }
  function histAll() {
    try { return JSON.parse(localStorage.getItem(histKey()) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function histSave(map) {
    try { localStorage.setItem(histKey(), JSON.stringify(map)); } catch (e) { }
  }
  function histOf(nodeId) {
    var list = histAll()[nodeId];
    return Array.isArray(list) ? list : [];
  }
  function histPut(nodeId, list) {
    var map = histAll();
    if (list && list.length) {
      var out = list.slice(-HIST_CAP);
      /* 提示词动辄 2~6KB，20 份最坏能顶穿 5MB 的 localStorage 配额；配额一满，
         整份账本就静默写不进去（比丢几份旧稿更糟）。超总量就从最老的开始丢。 */
      var total = 0;
      out.forEach(function (h) { total += String((h && h.text) || '').length; });
      while (out.length > 1 && total > HIST_BYTES) {
        total -= String((out.shift() || {}).text || '').length;
      }
      map[nodeId] = out;
    } else {
      delete map[nodeId];
    }
    histSave(map);
  }
  /* 记一份「改之前」的原文。连续两次内容相同就不重复记（否则连点两下全是同一条）。 */
  function histPush(n, text, label) {
    var body = String(text == null ? '' : text);
    if (!n || !body.trim()) return false;
    var list = histOf(n.id);
    if (list.length && list[list.length - 1].text === body) return false;
    list.push({ text: body, label: label || '改写前', ts: Date.now() });
    histPut(n.id, list);
    return true;
  }
  /* 老节点上还躺着 _cpaBefore / _promptBeforeAdapt（旧版「撤销本次」的唯一来源）。
     第一次打开这个节点时把它收进账本，标成「原文（导入时）」——它就是被 AI 改写前的原稿，
     通常正是导入时那条提示词，也是「初版」那一版对应的文本。重复调用无副作用。 */
  function seedLegacy(n) {
    if (!n) return false;
    var legacy = String(n._promptBeforeAdapt || n._cpaBefore || '');
    if (!legacy.trim()) return false;
    var list = histOf(n.id);
    if (list.some(function (h) { return h && h.text === legacy; })) return false;
    list.unshift({ text: legacy, label: '原文（导入时）', ts: 0 });
    histPut(n.id, list);
    return true;
  }
  function injectCss() {
    if (document.querySelector('link[data-cpa-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = CSS_HREF; link.setAttribute('data-cpa-css', '1');
    document.head.appendChild(link);
  }

  /* --------------------------- 已配置的大模型 --------------------------- */
  function candidates(force) {
    var now = Date.now();
    if (!force && cache && now - cache.at < 15000) return Promise.resolve(cache.items);
    return fetch('/api/prompt-models').then(function (r) {
      if (!r.ok) throw new Error('fallback');
      return r.json();
    }).then(function (box) {
      var list = (box.models || []).filter(function (m) {
        return m && m.provider && m.model;
      });
      cache = { at: now, items: list };
      return list;
    }).catch(function () {
      return fetch('/api/agents').then(function (r) { return r.json(); }).then(function (box) {
        var out = [];
        (box.agents || []).forEach(function (a) {
          if (!a || !a.id || a.enabled === false || a.supported === false || !(a.models || []).length) return;
          (a.models || []).slice(0, 3).forEach(function (m) {
            out.push({
              provider: a.id, model: String(m),
              label: String(a.name || a.id) + ' · ' + m,
              prompt_only: !!a.prompt_only
            });
          });
        });
        cache = { at: now, items: out.slice(0, 12) };
        return cache.items;
      }).catch(function () { return []; });
    });
  }
  function picks(rows) {
    return (rows || []).slice(0, 20);
  }
  function preferred(list) {
    var saved = '';
    try { saved = localStorage.getItem(KEY_MODEL) || ''; } catch (e) { }
    return list.filter(function (p) { return p.provider + '/' + p.model === saved; })[0] || list[0] || null;
  }

  /* ---------------------------- 提示词技能 ----------------------------
     技能就是「这一步该怎么写」的配方，存在 /api/agents/pipelines 的技能库里，
     用户能在「AI 助手」页新增 / 导入 SKILL.md / 改正文。这里只读清单，
     按当前节点的载体过滤后给一次选择；留空表示交给后端按场景自动匹配。 */
  function loadSkills() {
    if (skillCache) return Promise.resolve(skillCache);
    return fetch('/api/prompt-skills').then(function (r) { return r.json(); })
      .then(function (box) {
        skillCache = ((box && box.skills) || []).filter(function (s) {
          return s && (s.installed !== false || s.on_demand === true);
        });
        return skillCache;
      }).catch(function () { return []; });
  }

  /* ------------------------------ 动作条 ------------------------------ */
  var ACTIONS = [
    ['expand', 'AI 扩写', '把短想法扩成可生成的提示词'],
    ['adapt', 'H3 适配', '改写成 H3 六段式'],
    ['translate', '翻译', '只翻译，不改结构'],
    ['polish', '润色', '理顺镜头与动词，不新增事实']
  ];

  function barMarkup(scope, suffix) {
    var lang = 'auto';
    try { lang = localStorage.getItem(KEY_LANG) || 'auto'; } catch (e) { }
    return '<span class="cpa-label">AI</span>' +
      '<div class="cpa-actions">' + ACTIONS.map(function (a) {
        return '<button type="button" class="cpa-btn" data-cpa="' + a[0] + '" title="' + a[2] + '">' +
          esc(a[1]) + '</button>';
      }).join('') + '</div>' +
      '<select class="cpa-lang" data-cpa-role="lang" title="翻译目标语言">' +
      '<option value="auto"' + (lang === 'auto' ? ' selected' : '') + '>自动互译</option>' +
      '<option value="zh"' + (lang === 'zh' ? ' selected' : '') + '>译中文</option>' +
      '<option value="en"' + (lang === 'en' ? ' selected' : '') + '>译英文</option></select>' +
      '<select class="cpa-model" data-cpa-role="model" title="用哪个已配置的大模型"></select>' +
      '<select class="cpa-skill" data-cpa-role="skill" title="提示词技能（留空自动匹配）"></select>' +
      '<button type="button" class="cpa-undo" data-cpa-role="undo" hidden>撤销本次</button>' +
      '<span class="cpa-tip" data-cpa-role="tip">选中文字只改选段，未选中改整段</span>';
  }

  function makeBar(scope, parent, before) {
    var bar = document.createElement('div');
    bar.className = 'cpa-bar cpa-' + scope;
    bar.setAttribute('data-cpa-scope', scope);
    bar.id = 'cpaBar' + (scope === 'dock' ? 'Dock' : '');
    bar.innerHTML = barMarkup(scope);
    parent.insertBefore(bar, before || null);
    /* 原稿条紧贴在动作条后面插入：dock 的动作条本来就插在输入框前面，
       所以它正好落在「输入框上方」——这是用户点回原稿的位置。 */
    var hist = document.createElement('div');
    hist.className = 'cpa-hist cpa-hist-' + scope;
    hist.id = 'cpaHist' + (scope === 'dock' ? 'Dock' : '');
    hist.hidden = true;
    parent.insertBefore(hist, bar.nextSibling);
    bar._hist = hist;
    hist.addEventListener('click', function (e) { onHistClick(bar, e); });
    bar.addEventListener('click', onClick);
    var lang = bar.querySelector('[data-cpa-role="lang"]');
    var model = bar.querySelector('[data-cpa-role="model"]');
    var skill = bar.querySelector('[data-cpa-role="skill"]');
    lang.addEventListener('change', function (e) {
      try { localStorage.setItem(KEY_LANG, e.target.value); } catch (err) { }
      bars.forEach(syncBar);
    });
    model.addEventListener('change', function (e) {
      try { localStorage.setItem(KEY_MODEL, e.target.value); } catch (err) { }
      bars.forEach(syncBar);
    });
    if (skill) skill.addEventListener('change', function (e) {
      try { localStorage.setItem(KEY_SKILL, e.target.value); } catch (err) { }
      bars.forEach(syncBar);
    });
    bars.push(bar);
    return bar;
  }

  function ensurePanelBar() {
    if (bars.some(function (b) { return b.getAttribute('data-cpa-scope') === 'panel'; })) return;
    var foot = document.querySelector('.h3-panel-prompt-foot');
    if (foot) makeBar('panel', foot.parentNode, foot);
  }
  function ensureDockBar() {
    if (!nd()) return;
    if (bars.some(function (b) { return b.getAttribute('data-cpa-scope') === 'dock'; })) return;
    var dock = nd().dock;
    var ta = nd().promptTa && nd().promptTa();
    if (!dock || !ta || !ta.parentNode) return;
    makeBar('dock', ta.parentNode, ta);
  }

  function role(bar, name) { return bar.querySelector('[data-cpa-role="' + name + '"]'); }

  /* H3 适配只对 H3（minimax）上下文有意义：节点自己是 H3，或草稿卡沿下游连到 H3。
     图片节点（包括 Qwen 生图那种）挂这个按钮只会误导——完整面板 renderPanel
     本来就只在 kind==='video'（= isVideoGen = type==='minimax'）时给「H3 适配」。
     这里对齐同一口径：草稿卡自身没时长/画幅，genParamsOf 本就支持沿下游取 H3 参数，
     所以只在「下游确实是 H3」时才留这个入口，不误伤那条链路（R3：只改补丁层）。 */
  function isH3Context(n) {
    if (!n) return false;
    if (n.type === 'minimax') return true;
    if (n.type !== 'prompt') return false;
    var h = h3(), st = (h && h.state) || {};
    var nodes = st.nodes || [], conns = st.connections || [];
    var queue = [n.id], seen = {};
    while (queue.length) {
      var id = queue.shift();
      if (seen[id]) continue;
      seen[id] = 1;
      for (var i = 0; i < conns.length; i += 1) {
        if (conns[i].from !== id) continue;
        var nx = null;
        for (var j = 0; j < nodes.length; j += 1) {
          if (nodes[j].id === conns[i].to) { nx = nodes[j]; break; }
        }
        if (!nx) continue;
        if (nx.type === 'minimax') return true;
        queue.push(nx.id);
      }
    }
    return false;
  }

  /* ---------------------------- 原稿条（可点回） ----------------------------
     只列「跟当前框里不一样」的原稿，越靠右越新；点一下就把框里换成那一份。
     回退前先把当前正文也记一份（标「回退前」），所以点错了还能点回来。 */
  function firstLine(text) {
    var line = String(text || '').split('\n').filter(function (l) { return l.trim(); })[0] || '';
    return line.length > 90 ? line.slice(0, 90) + '…' : line;
  }
  function clock(ts) {
    var d = new Date(Number(ts) || 0);
    if (isNaN(d.getTime())) return '';
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  function syncHist(bar) {
    var box = bar && bar._hist;
    if (!box || !document.body.contains(box)) return;
    var n = barNode(bar);
    if (!n) { box.hidden = true; return; }
    seedLegacy(n);
    var list = histOf(n.id);
    var cur = textOf(n);
    /* 与当前正文相同的条目不用列：点了也没变化，只会让人以为没生效 */
    var picks = [];
    for (var i = list.length - 1; i >= 0 && picks.length < HIST_SHOW; i -= 1) {
      var h = list[i];
      if (h && h.text && h.text !== cur) picks.push({ i: i, h: h });
    }
    if (!picks.length) { box.hidden = true; if (box.innerHTML) box.innerHTML = ''; return; }
    var html = '<span class="cpa-hist-label">原稿</span>' + picks.map(function (p) {
      return '<button type="button" class="cpa-hist-chip" data-cpa-hist-i="' + p.i + '" title="'
        + esc(firstLine(p.h.text)) + '">' + esc(p.h.label || '改写前')
        + (p.h.ts ? ' · ' + clock(p.h.ts) : '') + '</button>';
    }).join('');
    if (list.length > HIST_SHOW) {
      html += '<span class="cpa-hist-more" title="只列最近 ' + HIST_SHOW + ' 份，更早的仍留在账本里">'
        + '共 ' + list.length + ' 份</span>';
    }
    if (box.innerHTML !== html) box.innerHTML = html;
    box.hidden = false;
  }
  function onHistClick(bar, e) {
    var chip = e.target.closest && e.target.closest('[data-cpa-hist-i]');
    if (!chip) return;
    e.preventDefault();
    e.stopPropagation();
    applyHist(bar, Number(chip.getAttribute('data-cpa-hist-i')));
  }
  function applyHist(bar, idx) {
    var h = h3(), n = barNode(bar);
    if (!h || !n) return;
    var list = histOf(n.id);
    var hit = list[idx];
    if (!hit) return;
    var cur = textOf(n);
    applyText(bar, n, hit.text);
    histPush(n, cur, '回退前');       // 点错了能点回来
    notify('已回退到「' + (hit.label || '上一版') + '」');
    bars.forEach(syncBar);
  }

  /* 识别节点实际选中的生成模型（含草稿卡沿下游找目标生成节点），决定扩写/适配/润色口径：
     - 图片模型 → target='image'
     - H3 视频引擎 → target='h3'（按钮写「H3 适配」，六段式）
     - 通用视频模型（如 豆包 · Seedance 2.0 / Kling / Wan / Veo 等）→ target='video'（按钮写「模型适配」，自然镜头描述） */
  function resolveGenNode(n) {
    if (!n) return null;
    if (n.type !== 'prompt') return n;
    var h = h3(), st = (h && h.state) || {};
    var nodes = st.nodes || [], conns = st.connections || [];
    var queue = [n.id], seen = {};
    while (queue.length) {
      var id = queue.shift();
      if (seen[id]) continue;
      seen[id] = 1;
      for (var i = 0; i < conns.length; i += 1) {
        if (conns[i].from !== id) continue;
        var nx = null;
        for (var j = 0; j < nodes.length; j += 1) {
          if (nodes[j].id === conns[i].to) { nx = nodes[j]; break; }
        }
        if (!nx) continue;
        if (nx.type !== 'prompt') return nx;
        queue.push(nx.id);
      }
    }
    return n;
  }

  function genModelOf(n) {
    var gn = resolveGenNode(n);
    var k = nodeKind(gn || n);
    if (!gn) return { id: '', label: '', kind: k, isH3: k === 'video' };
    var cm = gn.customModel && typeof gn.customModel === 'object' ? gn.customModel : null;
    var id = cm && cm.id ? String(cm.id) : '';
    var label = cm && cm.label ? String(cm.label) : '';
    var mk = cm && cm.kind ? String(cm.kind) : '';
    var specFn = window.__cmm && typeof window.__cmm.spec === 'function' ? window.__cmm.spec : null;
    if (!id && gn.workflow && specFn) {
      var wfRow = specFn(String(gn.workflow));
      if (wfRow) {
        id = String(wfRow.id || '');
        label = String(wfRow.label || label || '');
        mk = String(wfRow.kind || mk || '');
      }
    }
    if (!id && gn.imageModel) {
      id = String(gn.imageModel);
      var h = h3();
      var im = h && Array.isArray(h.imageModels)
        ? h.imageModels.filter(function (x) { return String(x.key) === id; })[0] : null;
      if (im && im.label) label = String(im.label);
      if (!label && specFn) {
        var imRow = specFn(id);
        if (imRow && imRow.label) label = String(imRow.label);
      }
      mk = mk || 'image';
    }
    var low = (id + ' ' + label + ' ' + String(gn.workflow || '')).toLowerCase();
    var isH3 = false;
    if (k === 'video' || mk === 'video-h3' || mk === 'video-generic') {
      if (mk === 'video-h3') isH3 = true;
      else if (mk === 'video-generic') isH3 = false;
      else if (id && !/\bh3\b|video-h3|minimax/.test(low)) isH3 = false;
      else isH3 = (k === 'video');
    }
    return {
      id: id,
      label: label || id || (isH3 ? 'H3 引擎' : (k === 'image' ? '图片模型' : '视频模型')),
      kind: mk || k,
      isH3: isH3
    };
  }

  function targetOf(n) {
    var gm = genModelOf(n);
    var k = nodeKind(resolveGenNode(n) || n);
    if (k === 'image' || gm.kind === 'image') return 'image';
    if (k === 'audio' || gm.kind === 'audio') return 'audio';
    return gm.isH3 ? 'h3' : 'video';
  }

  function actionLabel(act, n) {
    if (act === 'adapt') return genModelOf(n).isH3 ? 'H3 适配' : '模型适配';
    return (ACTIONS.filter(function (a) { return a[0] === act; })[0] || [])[1] || act;
  }

  function syncBar(bar) {
    if (!bar || !document.body.contains(bar)) return;
    syncHist(bar);
    /* 显隐与模型列表无关，同步判定，别等 /api/agents 回来才藏——切节点要立即可见。 */
    var curNode = barNode(bar);
    var adaptBtn = bar.querySelector('[data-cpa="adapt"]');
    if (adaptBtn) adaptBtn.hidden = !isH3Context(barNode(bar));
    var gm = genModelOf(curNode);
    var tgt = targetOf(curNode);
    candidates().then(function (rows) {
      var list = picks(rows);
      var sel = role(bar, 'model');
      if (!sel) return;
      var current = sel.value;
      var pref = preferred(list);
      var want = current || (pref ? pref.provider + '/' + pref.model : '');
      var html = list.length
        ? list.map(function (p) {
          return '<option value="' + esc(p.provider + '/' + p.model) + '">' + esc(p.label) + '</option>';
        }).join('')
        : '<option value="">未配置 AI 大模型</option>';
      /* 只在选项真的变了才重建：每次都 innerHTML 会打断用户选择，也会喂给 observer。 */
      if (sel.innerHTML !== html) sel.innerHTML = html;
      if (want && Array.prototype.some.call(sel.options, function (o) { return o.value === want; })) sel.value = want;
      var n = barNode(bar);
      var job = n && bus.get(n);
      gm = genModelOf(n);
      tgt = targetOf(n);
      Array.prototype.forEach.call(bar.querySelectorAll('[data-cpa]'), function (btn) {
        btn.disabled = !list.length || !!(job && job.running);
        var act = btn.getAttribute('data-cpa');
        var label = actionLabel(act, n);
        btn.textContent = job && job.running && job.act === act ? '处理中…' : label;
      });
      var expandBtn = bar.querySelector('[data-cpa="expand"]');
      if (expandBtn) {
        expandBtn.title = tgt === 'image'
          ? '按当前模型「' + gm.label + '」扩写图片提示词（静态画面，无时长/台词）'
          : (tgt === 'h3'
            ? '按当前模型「' + gm.label + '」扩写 H3 六段式视频提示词'
            : '按当前模型「' + gm.label + '」扩写连贯视频提示词（非 H3 六段式）');
      }
      if (adaptBtn) {
        adaptBtn.title = tgt === 'h3'
          ? '改写成 H3 六段式视频提示词'
          : '按当前模型「' + gm.label + '」口径改写视频提示词（非 H3 六段式）';
      }
      var polishBtn = bar.querySelector('[data-cpa="polish"]');
      if (polishBtn) {
        polishBtn.title = '按当前模型「' + gm.label + '」润色提示词，有参考图时自动上传核对';
      }
      var picked = list.filter(function (p) { return p.provider + '/' + p.model === sel.value; })[0] || null;
      var tip = role(bar, 'tip');
      if (tip) {
        tip.textContent = !list.length
          ? '先在 AI 助手配置大模型，或在内置浏览器登录提示词 Web 端'
          : (picked && picked.prompt_only
            ? 'Web 端模型（仅限提示词用） · 选中文字只改选段，未选中改整段'
            : '选中文字只改选段，未选中改整段');
      }
      var undo = role(bar, 'undo');
      /* 有原稿就亮着：退一步 / 退到更早，都走同一个账本（点条上的具体版本更准） */
      if (undo) undo.hidden = !(n && histOf(n.id).length);
    });
    /* 技能按节点载体过滤：图片节点不该看到视频配方，反之亦然。 */
    loadSkills().then(function (rows) {
      var sel = role(bar, 'skill');
      if (!sel) return;
      var want = targetOf(barNode(bar));
      var list = rows.filter(function (s) {
        var ts = s.targets || [];
        return !ts.length || ts.indexOf(want) >= 0 || (want === 'video' && ts.indexOf('h3') >= 0);
      });
      var saved = '';
      try { saved = localStorage.getItem(KEY_SKILL) || ''; } catch (err) { }
      var html = '<option value="">自动匹配</option>' + list.map(function (s) {
        return '<option value="' + esc(s.id) + '">' + esc(s.name || s.id) + '</option>';
      }).join('');
      if (sel.innerHTML !== html) sel.innerHTML = html;
      var chosen = saved && Array.prototype.some.call(sel.options, function (o) {
        return o.value === saved;
      }) ? saved : '';
      sel.value = chosen;
      var selected = list.find(function (s) { return s.id === chosen && s.on_demand; });
      var expand = bar.querySelector('[data-cpa="expand"]');
      if (expand && selected) expand.title = selected.desc;
      if (adaptBtn) {
        adaptBtn.title = selected ? selected.desc : '改写成 H3 六段式';
        adaptBtn.textContent = selected && selected.id === 'tyf-07-motion' ? '通用适配' :
          selected && selected.id === 'tyf-10-rewrite' ? '精修原稿' : 'H3 适配';
      }
      sel.title = chosen
        ? '已指定技能：' + chosen + (selected ? '（内置，按需使用）' : '（在 AI 助手页可改配方）')
        : '技能按当前模型载体自动匹配（H3 / 图片各一套；可在 AI 助手页导入自己的）';
    });
  }

  /* 撤销态必须读节点数据，不能读 DOM：面板/框被切走时 DOM 还停在旧文本上。 */
  function textOf(n) {
    if (!n) return '';
    if (n.segments && n.segments.length && n.segments[0]) return String(n.segments[0].prompt || '');
    if (n.type === 'prompt') return String(n.text || '');
    return String(n.prompt || '');
  }
  function barNode(bar) {
    if (bar.getAttribute('data-cpa-scope') === 'dock') {
      var d = nd();
      var id = d && d.host && d.host();
      var h = h3();
      return id && h ? h.nodeById(id) : null;
    }
    return panelNode();
  }
  function editorOf(bar) {
    return bar.getAttribute('data-cpa-scope') === 'dock'
      ? (nd() && nd().promptTa && nd().promptTa())
      : document.getElementById('promptBox');
  }
  function fullOf(bar) {
    var el = editorOf(bar);
    if (!el) return '';
    if ('value' in el) return String(el.value || '');
    var h = h3();
    return h ? String(h.promptTextOf(el) || '') : '';
  }
  /* dock 的 textarea 用 selectionStart/End，面板的富文本用 window.getSelection。 */
  function selectedText(bar) {
    var el = editorOf(bar);
    if (!el) return '';
    if ('value' in el) {
      var a = el.selectionStart, b = el.selectionEnd;
      return b > a ? String(el.value || '').slice(a, b) : '';
    }
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return '';
    if (!el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) return '';
    return sel.toString();
  }

  /* ------------------------------ 约束弹窗 ------------------------------
     扩写 / H3 适配先弹窗让用户写约束，确认后才发请求：正文里的「不要改场景」会被
     后端当成待改写素材稀释，独立约束块 + 弹窗才能让用户明确知道这是硬约束。
     翻译 / 润色不改事实，直接跑，不弹窗打扰。 */
  var modal = null;
  var modalJob = null;
  var CHIPS = [
    ['场景：街上', '场景是街上，不要摄影棚 / 无缝背景 / 展示底板'],
    ['人物按参考图', '人物长相、脸型、发型、发色、妆容、服装、配饰、体型严格按 <Picture 1>，不做任何改动'],
    ['只补镜头', '只补镜头语言和动作节奏，不新增人物、地点、道具与剧情']
  ];

  function ensureModal() {
    if (modal) return modal;
    var m = document.createElement('div');
    m.className = 'cpa-modal-mask';
    m.hidden = true;
    m.innerHTML =
      '<div class="cpa-modal" role="dialog" aria-modal="true">' +
        '<div class="cpa-modal-head"><strong data-cpa-modal-title>补充说明</strong>' +
        '<button type="button" class="cpa-modal-x" data-cpa-modal-close title="关闭">×</button></div>' +
        '<p class="cpa-modal-desc">勾选需要的约束，或在框里自己补充——每次都由你当场选，' +
        '不会自动套用上次。约束以最高优先级发给模型，冲突时覆盖原文和参考图背景' +
        '（四视图的灰底不算场景）。</p>' +
        '<div class="cpa-modal-chips">' + CHIPS.map(function (c) {
          return '<button type="button" data-cpa-chip="' + esc(c[1]) + '">' + esc(c[0]) + '</button>';
        }).join('') +
        '<button type="button" class="cpa-modal-load" data-cpa-modal-load hidden>载入上次</button>' +
        '</div>' +
        '<textarea class="cpa-modal-ta" data-cpa-modal-input rows="5" maxlength="2000" ' +
        'placeholder="补充自己的约束（可选），例：场景是街上，台词只有一句"></textarea>' +
        '<div class="cpa-modal-foot">' +
        '<span class="cpa-modal-hint">可留空 · Esc 取消</span>' +
        '<button type="button" class="cpa-modal-cancel" data-cpa-modal-close>取消</button>' +
        '<button type="button" class="cpa-modal-ok" data-cpa-modal-ok>开始改写</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(m);
    m.addEventListener('click', onModalClick);
    modal = m;
    return m;
  }

  function onModalClick(e) {
    if (e.target === modal || e.target.closest('[data-cpa-modal-close]')) { closeModal(); return; }
    if (e.target.closest('[data-cpa-modal-ok]')) { confirmModal(); return; }
    var chip = e.target.closest('[data-cpa-chip]');
    if (chip) { chip.classList.toggle('on'); return; }
    if (e.target.closest('[data-cpa-modal-load]')) {
      var ta = modal.querySelector('[data-cpa-modal-input]');
      if (ta) { ta.value = loadExtra(); ta.focus(); }
    }
  }

  function onModalKey(e) {
    if (e.key === 'Escape' && modal && !modal.hidden) closeModal();
  }

  function openModal(bar, task) {
    var m = ensureModal();
    var n = barNode(bar);
    var label = actionLabel(task, n);
    var gm = genModelOf(n);
    m.querySelector('[data-cpa-modal-title]').textContent = label + ' · ' + gm.label + ' · 补充说明';
    m.querySelector('[data-cpa-modal-ok]').textContent = '开始' + (task === 'expand' ? '扩写' : '适配');
    /* 每次打开都从空开始：约束由用户当场勾 / 填，不把上次的内容偷偷带上。 */
    m.querySelector('[data-cpa-modal-input]').value = '';
    Array.prototype.forEach.call(m.querySelectorAll('[data-cpa-chip]'), function (c) {
      c.classList.remove('on');
    });
    var load = m.querySelector('[data-cpa-modal-load]');
    if (load) load.hidden = !loadExtra();
    m.hidden = false;
    modalJob = { bar: bar, task: task };
    document.addEventListener('keydown', onModalKey);
    setTimeout(function () {
      var ta = m.querySelector('[data-cpa-modal-input]');
      if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    }, 0);
  }

  function closeModal() {
    if (!modal) return;
    modal.hidden = true;
    modalJob = null;
    document.removeEventListener('keydown', onModalKey);
  }

  function confirmModal() {
    var job = modalJob;
    var picked = [];
    Array.prototype.forEach.call(modal.querySelectorAll('[data-cpa-chip].on'), function (c) {
      picked.push(c.getAttribute('data-cpa-chip'));
    });
    var ta = modal.querySelector('[data-cpa-modal-input]');
    var typed = ta ? String(ta.value || '').trim() : '';
    if (typed) picked.push(typed);
    var extra = picked.join('\n');
    if (extra) saveExtra(extra);
    closeModal();
    if (job) run(job.bar, job.task, extra);
  }

  /* ------------------------------ 执行任务 ------------------------------ */
  function onClick(e) {
    var bar = e.target.closest && e.target.closest('.cpa-bar');
    if (!bar) return;
    var undo = e.target.closest && e.target.closest('[data-cpa-role="undo"]');
    if (undo) { undoTask(bar); return; }
    var btn = e.target.closest && e.target.closest('[data-cpa]');
    if (!btn || btn.disabled) return;
    e.preventDefault(); e.stopPropagation();
    var task = btn.getAttribute('data-cpa');
    if (task === 'expand' || task === 'adapt') openModal(bar, task);
    else run(bar, task, loadExtra());
  }

  /* 适配要跟着**实际执行的那个节点**走：在独立的提示词卡上点适配时，卡片自己没有
     时长/画幅，旧代码就退回 5 秒 16:9，产出的提示词写着「画面时长5秒，画幅16:9」，
     跟下游节点的 14 秒 9:16 直接打架。查找顺序：自身 → 下游生成节点 → 画布上唯一的
     生成节点（孤儿提示词卡的常见情况）→ 默认值。 */
  function genParamsOf(n) {
    var h = h3();
    var st = (h && h.state) || {};
    var nodes = st.nodes || [];
    var conns = st.connections || [];
    function isGen(x) {
      return x && (x.type === 'minimax' || x.type === 'video') &&
        (x.duration || (x.segments && x.segments.length));
    }
    function read(x) {
      var segs = x.segments || [];
      var seg = segs.filter(function (s) { return s.id === x.selectedSegmentId; })[0] || segs[0] || {};
      return {
        seconds: Number(seg.duration || x.duration || 0) || 5,
        aspect: x.aspectRatio || seg.aspectRatio || '16:9'
      };
    }
    if (isGen(n)) return read(n);
    var queue = [n.id], seen = {};
    while (queue.length) {
      var id = queue.shift();
      if (seen[id]) continue;
      seen[id] = 1;
      for (var i = 0; i < conns.length; i += 1) {
        if (conns[i].from !== id) continue;
        var nx = nodes.filter(function (x) { return x.id === conns[i].to; })[0];
        if (!nx) continue;
        if (isGen(nx)) return read(nx);
        queue.push(nx.id);
      }
    }
    var only = nodes.filter(isGen);
    if (only.length === 1) return read(only[0]);
    return { seconds: Number(n.seconds || n.duration || 5), aspect: n.aspectRatio || '16:9' };
  }

  /* 参考素材必须带 url 上报：后端要靠它把图读出来送进模型。
     只给文件名的话，模型看到 `ref_01.png` 等于什么都不知道，就会照用户那句
     想法编场景（实测图里是室内、扩写却写「城市高楼天台，夜晚」）。 */
  function baseName(url) {
    var raw = String(url || '');
    var q = raw.indexOf('?');
    var qs = q >= 0 ? raw.slice(q + 1) : '';
    if (qs) {
      var m = /(?:^|&)filename=([^&]*)/.exec(qs);
      if (m) {
        try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
      }
    }
    return raw.split('?')[0].split('/').pop() || '素材';
  }

  function collectRefs(h, n) {
    var refs = [];
    ['picture', 'video', 'audio'].forEach(function (kind) {
      (h.promptRefUrls(n, kind) || []).slice(0, 12).forEach(function (url, i) {
        if (!url) return;
        refs.push({ kind: kind, index: i + 1, url: String(url), name: baseName(url) });
      });
    });
    return refs;
  }

  function run(bar, task, extra) {
    var h = h3();
    var n = barNode(bar);
    if (!h || !n || bus.get(n) && bus.get(n).running) return;
    var full = fullOf(bar);
    var sel = selectedText(bar);
    var src = sel || String(full).trim();
    if (!src) { notify('先写一句想法，或选中一段提示词', true); return; }
    var chosen = role(bar, 'model') ? role(bar, 'model').value : '';
    var cut = chosen.indexOf('/');
    var provider = cut > 0 ? chosen.slice(0, cut) : '';
    var model = cut > 0 ? chosen.slice(cut + 1) : '';
    if (!provider || !model) {
      notify('先在 AI 助手配置大模型，或在内置浏览器登录提示词 Web 端', true);
      return;
    }
    var actName = actionLabel(task, n);
    var refs = collectRefs(h, n);
    var langEl = role(bar, 'lang');
    var skillEl = role(bar, 'skill');
    var gp = genParamsOf(n);
    var kind = nodeKind(n);
    var gm = genModelOf(n);
    var target = targetOf(n);
    /* 图片节点没有时长概念：genParamsOf 会沿下游视频节点取时长，那个 5 秒跟图片无关，
       跟着发出去后端的图片口径里就会冒出「视频 5 秒 / 台词 N 字」。只清时长，画幅留着。 */
    if (target === 'image') gp = { seconds: 0, aspect: gp.aspect };
    var payload = {
      task: task,
      target: target,
      gen_model: { id: gm.id, label: gm.label, kind: gm.kind },
      source: 'auto',
      lang: langEl ? langEl.value : 'auto',
      prompt: src,
      extra: extra || '',
      skill_id: skillEl ? skillEl.value : '',
      seconds: gp.seconds,
      aspect: gp.aspect,
      refs: refs,
      provider: provider,
      model: model
    };
    bus.set(n, { running: true, act: task });
    bars.forEach(syncBar);
    /* 扩写/适配/润色带参考图时明确提示上传与核对进度。 */
    var pics = (task === 'expand' || task === 'adapt' || task === 'polish')
      ? refs.filter(function (r) { return r.kind === 'picture'; }).length : 0;
    notify(actName + '中（' + gm.label + '）' + (pics ? ' · 上传核对 ' + pics + ' 张参考图' : ''));

    fetch('/api/prompt-tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (r) {
      return r.json().then(function (box) {
        if (!r.ok) throw new Error(box.detail || ('HTTP ' + r.status));
        return box;
      });
    }).then(function (res) {
      var text = String(res.text || '').trim();
      if (!text) throw new Error('模型没有返回内容');
      var out = sel && full.indexOf(sel) >= 0 ? full.replace(sel, text) : (sel ? text : full.replace(src, text));
      /* 改写前先把原稿记进账本（动作条下面那排在点它）。顺序不能反：applyText 之后
         textOf(n) 已经是新文本，再记就记成了改写结果。 */
      histPush(n, full, actName + '前');
      applyText(bar, n, out);
      var warns = (res.warnings || []).filter(function (w) { return !!w; });
      if (warns.length) {
        /* 降级说明必须让用户看见（模型看不了图 / 有素材没用上），
           否则他拿到一段「看着挺顺」却和参考图不符的提示词。 */
        notify(warns[0] + (warns.length > 1 ? '（另有 ' + (warns.length - 1) + ' 条提示）' : ''), true);
      } else {
        notify(actName + '完成 · ' + res.model);
      }
      bars.forEach(syncBar);
    }).catch(function (err) {
      notify(actName + '失败：' + (err && err.message || err), true);
    }).then(function () {
      var job = bus.get(n);
      if (job) job.running = false;
      bars.forEach(syncBar);
    });
  }

  /* dock 的 textarea 有自己的 input 监听：dispatch 一次让计数 / 引用高亮 / 防抖存盘照常走。 */
  function applyText(bar, n, text) {
    var h = h3();
    h.setPromptOf(n, text);
    var el = editorOf(bar);
    if (el && 'value' in el) {
      el.value = text;
      el.dataset.sig = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      if (h.state.panelId === n.id) {
        h.setPromptText(n, text);
        h.updatePromptFoot();
      }
      h.scheduleSave();
    }
  }

  /* 撤销 = 退回账本里最近的一份原稿（并从账本里摘掉它，所以可以连着退很多步）。
     这一步不写新快照：撤销本身不该再产生一条「可回退」记录把自己绕进去。 */
  function undoTask(bar) {
    var h = h3(); var n = barNode(bar);
    if (!h || !n) return;
    var list = histOf(n.id);
    if (!list.length) { notify('没有可回退的原稿了', true); return; }
    var last = list[list.length - 1];
    histPut(n.id, list.slice(0, -1));
    applyText(bar, n, last.text);
    notify('已撤销本次 AI 改写 · 回到「' + (last.label || '改写前') + '」');
    bars.forEach(syncBar);
  }

  /* 载体判定：**视频先判**。本应用的视频生成节点 type 是 'minimax'（h3-canvas 建节点时的
     取值），不是 'video'；以前先判 image，视频节点一旦带上 imageModel 字段就会被认成图片
     节点，扩写于是产出图片提示词——这就是「图片/视频混了」的入口。音频（voice）节点
     也要在 image 之前判：voice 节点没有任何 imageModel/videoModel 字段，但它属于
     audio 载体，音色技能（voice-design）按 audio 过滤才挂得上。 */
  function nodeKind(n) {
    if (!n) return 'text';
    if (n.type === 'minimax' || n.type === 'video' || n.videoModel ||
      (n.segments && n.segments.length)) return 'video';
    if (n.type === 'voice') return 'audio';
    if (n.type === 'image' || n.imageModel) return 'image';
    return 'text';
  }

  function watch() {
    ensurePanelBar(); ensureDockBar();
    var tools = document.getElementById('panelTools');
    if (tools && observers.indexOf(tools) < 0) {
      var ob = new MutationObserver(function () { ensurePanelBar(); bars.forEach(syncBar); });
      ob.observe(tools, { childList: true });
      observers.push(tools);
    }
    var dock = nd() && nd().dock;
    if (dock && observers.indexOf(dock) < 0) {
      /* 只盯 dock 的显隐与直接子节点：subtree 会把动作条自己的 select 更新也算进来，
         syncBar 改 DOM → observer 再回调 → 死循环，整个页面 DOMContentLoaded 都过不去。 */
      var ob2 = new MutationObserver(function () { ensureDockBar(); bars.forEach(syncBar); });
      ob2.observe(dock, { childList: true, attributes: true, attributeFilter: ['hidden'] });
      observers.push(dock);
    }
  }

  function mount() {
    if (!window.__h3) { setTimeout(mount, 60); return; }
    injectCss();
    watch();
    bars.forEach(syncBar);
    window.addEventListener('focus', function () {
      cache = null;
      bars.forEach(syncBar);
    });
    // dock 由 defer 脚本稍后 boot；等到它挂出来再插第二条动作条。
    var tries = 0;
    var t = setInterval(function () {
      ensureDockBar();
      watch();
      if (bars.some(function (b) { return b.getAttribute('data-cpa-scope') === 'dock'; }) || ++tries > 60) {
        clearInterval(t);
        bars.forEach(syncBar);
      }
    }, 100);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();

  /* 生成历史那边要按「这一版没有提示词」兜底到节点最早的原稿（导入的那版就没存），
     读的是同一份账本，所以只把读写口子开出来，别再各存一份。 */
  window.__cpaHist = {
    list: function (nodeId) { return histOf(nodeId).slice(); },
    seed: function (n) { return seedLegacy(n); },
    push: function (n, text, label) { return histPush(n, text, label); }
  };

  window.__canvasPromptAI = {
    run: function (task) {
      var b = bars[0];
      if (!b) return;
      if (task === 'expand' || task === 'adapt') openModal(b, task);
      else run(b, task, loadExtra());
    },
    undo: function () { var b = bars[0]; if (b) undoTask(b); },
    sync: function () { bars.forEach(syncBar); },
    bars: function () { return bars.map(function (b) { return b.getAttribute('data-cpa-scope'); }); }
  };
})();
