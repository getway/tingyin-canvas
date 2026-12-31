/* hardcode-audit: ui-form —— 任务台不再自带建助手表单：助手统一在
   「设置 → AI 助手」里建（内置本地代理），网页版不进任务台
   （2026-12-05 拍板：网页账号禁不起助手高频调用，会封号，
   web 通道只留给提示词框的扩写 / 润色） */
/* 全局 AI 助手（听音）：跨全部页面的右侧抽屉。
 *
 * 全局抽屉的前端 Agent 交互，落到听音现有契约上：
 *   - 全局悬浮入口 + 右侧抽屉，16 个页面都能唤起（R10 原生 ES，无构建链）。
 *   - 三层权限：全局模式(request/automatic/full) → 能力勾选(read/write/delete)
 *     → 三按钮审批卡(拒绝/允许一次/本会话允许)。写操作范围由用户自己定。
 *   - SSE 复用 /api/agents/chat；发消息带 permission 字段，后端据此在写工具前挂起。
 *   - 画布内存工具调 window.__cagent.runTool（画布工具内核，与 MCP 同一份语义）；
 *     服务端工具(step_done)后端已执行，这里只渲染卡片，不重复跑。
 *   - R21：会话线程化 + 富媒体。每条消息带附件（图片/音频/视频/文件），本地
 *     预览不再只是链接；执行过程折进 details，结论单独高亮；顶部搜索跨会话。
 *   - R16：样式 URL 用 window.__ASSET_V__ 拼戳，源码不写死版本号。
 *   - R3：不碰 h3-canvas.js / h3-canvas.css 一行。
 */
(function () {
  'use strict';

  var API = '/api';
  var CSS_HREF = '/static/css/global-agent.css?v=' + (window.__ASSET_V__ || '');
  var PREF_KEY = 'libtvs.global-agent.v1';
  /* 工具轮次：每批最多连跑 MAX_ROUNDS 轮；到顶不再马上停下来问人，先自动再续
     MAX_BATCHES 批（模型一次要读七八个东西是常态，5 轮就断等于逼用户当人肉
     调度器）。整批全失败就不续了 —— 那不是轮次不够，是它卡住了。 */
  var MAX_ROUNDS = 6;
  var MAX_BATCHES = 3;
  var GLOBAL_SCOPE = '__global__';
  var ACCEPT = 'image/*,audio/*,video/*,.txt,.json,.csv,.srt,.vtt,.md,.pdf,' +
    '.doc,.docx,.xls,.xlsx,.ppt,.pptx';

  // 工具能力分组：与后端 agent_store.TOOL_GROUPS 保持一致（read/write/delete）。
  var WRITE_TOOLS = {
    'canvas.create': 1,
    'prompt.set': 1, 'prompt.append': 1, 'node.create': 1, 'node.move': 1,
    'node.rename': 1, 'node.connect': 1, 'node.focus': 1, 'node.generate': 1,
    'node.delete': 1, 'node.set_params': 1, 'node.copy': 1, 'node.generate_many': 1,
    'node.group': 1, 'flow.batch': 1, 'assets.save': 1,
    'media.op': 1, 'media.crop': 1, 'media.frame': 1, 'media.interpolate': 1,
    'media.upscale': 1,
    'generation_submit': 1, 'task_cancel': 1
  };
  // 所有画布工具（含只读）：这些由前端 __cagent.runTool 执行并回喂模型。
  // WRITE_TOOLS 只用于权限分组判断，不能拿它当"前端可执行"的清单——
  // canvas.stats / node.list / node.get 是只读工具，不在 WRITE_TOOLS 里，
  // 但同样要在前端执行，否则助手读不到画布状态，从零编排的链路会断。
  var CANVAS_TOOLS = {
    'canvas.stats': 1, 'canvas.create': 1, 'node.list': 1, 'node.get': 1, 'asset.search': 1,
    'prompt.set': 1, 'prompt.append': 1, 'sys.check': 1,
    'node.create': 1, 'node.move': 1, 'node.rename': 1, 'node.connect': 1,
    'node.focus': 1, 'node.generate': 1, 'node.delete': 1, 'node.set_params': 1,
    'node.copy': 1, 'node.generate_many': 1, 'node.group': 1, 'flow.batch': 1,
    'assets.save': 1, 'h3.lint': 1,
    /* 技能包：读原文与列文件都不碰画布，转给 __cagent 走同一套接口 */
    'skill.files': 1, 'skill.read': 1,
    /* 媒体工具：实现只在 canvas-media-tools / h3-canvas，同一套 __cagent 入口转发 */
    'media.op': 1, 'media.crop': 1, 'media.frame': 1, 'media.interpolate': 1,
    'media.upscale': 1,
    /* 流水线执行在后端线程里，但发起要当前画布 id、展示要用画布页的执行器，
       所以统一转给 __cagent。不在画布页时明确报「去画布页跑」——
       在那儿写第二套直连实现，只会让「画布页能跑、设置页不能跑」变成两个 bug。 */
    'pipeline.start': 1, 'pipeline.status': 1, 'pipeline.confirm': 1
  };
  var DELETE_TOOLS = { 'node.delete': 1 };
  var LABELS = {
    'canvas.stats': '画布概况', 'canvas.create': '新建画布',
    'node.list': '列节点', 'node.get': '看节点',
    'asset.search': '搜素材', 'prompt.set': '改提示词', 'prompt.append': '追加提示词',
    'node.create': '建节点', 'node.move': '移动节点', 'node.rename': '改节点名',
    'node.connect': '连线', 'node.focus': '定位节点', 'node.generate': '生成',
    'node.delete': '删节点', 'node.set_params': '改参数', 'node.copy': '复制节点',
    'node.generate_many': '批量生成', 'node.group': '分组', 'flow.batch': '批量编排',
    'assets.save': '存素材', 'sys.check': '自诊断',
    'media.op': '旋转翻转', 'media.crop': '裁剪', 'media.frame': '截帧',
    'media.interpolate': '插帧', 'media.upscale': '放大',
    'h3.lint': '提示稿机检',
    'skill.files': '列技能包文件', 'skill.read': '读技能包原文',
    'pipeline.start': '开跑流水线',
    'pipeline.status': '查流水线进度',
    'pipeline.confirm': '确认这一步',
    'listening_status': '执行端体检', 'models_list': '列模型',
    'generation_submit': '提交生成', 'task_get': '查任务', 'task_list': '列任务',
    'task_cancel': '取消任务', 'skill_search': '检索技能',
    'ui.ask': '确认'
  };
  // 服务端工具：后端已执行，前端只渲染，不重复跑。
  // sys.check 不在这里：它由前端直连 /api/agents/syscheck（见 sysCheck），
  // 列进来会让「执行端体检」这一步只声明不执行，整轮静默停住（2026-11-23 修）。
  var SERVER_TOOLS = { listening_status: 1, models_list: 1, generation_submit: 1,
    task_get: 1, task_list: 1, task_cancel: 1, skill_search: 1 };
  var quickPrompts = [
    // 流程入口：让用户不用背步骤名也能起跑。真正的步骤与引擎来自「设置 → AI 流程」，
    // 这里只负责把话头递过去，不写死任何步骤内容（写死了配置就白配了）。
    { t: '剧本成片', p: '按「剧本成片」流程来：先从剧本里提取角色 / 场景 / 道具，' +
        '出确认卡让我勾资产并选风格与画幅；我确认后再逐步生成，最后合成成片。' },
    { t: '体检画布', p: '检查当前画布，指出提示词、参考图和连线上最需要修的问题。' },
    { t: '查执行端', p: '执行端现在在线吗？队列里积压了多少任务？' },
    { t: '列最近任务', p: '列出最近的任务，告诉我有没有失败的。' }
  ];

  var state = {
    mode: 'request',            // request / automatic / full
    caps: { read: true, write: true, delete: false },
    open: false, busy: false, controller: null, hops: 0,
    messages: [], pendingApproval: null, draft: '', turnModifyCount: 0,
    /* lastSend：出错卡片上「重试」要原样重发的那一条（文字 + 附件 + 引用）。
       只记用户真实发过的话，工具回喂（opts.results）不覆盖它。 */
    lastSend: null,
    scope: GLOBAL_SCOPE, agentId: '', threadId: '', threads: [], hasAgent: true,
    /* 模型是「这一轮的偏好」，不是「新会话的开关」：记住它，换它不重开会话。
       models 来自 /api/agents 的 model_options（名字 + 模态标签），空就说明这个
       助手还没关联任何模型，界面给一句「先到模型接入登记」。 */
    agents: [], models: [], model: '',
    // 未测通的助手只在设置里可见，不进对话下拉；这里只记数量用来解释空态。
    untested: 0,
    // 自动弹配置每个页面会话只做一次：用户关掉后不该每次开抽屉都被打断。
    autoSetupDone: false,
    attachments: [], search: '', searchResults: null, searchOpen: false,
    // mention.mute：刚插入/刚按 Esc 的那个 @（或 /）的下标，别让它一打字又弹回来
    // mention.trigger：本轮候选是 `@` 引用（节点/素材）还是 `/` 菜单（已装技能包的技能）
    mention: { open: false, anchor: -1, mute: -1, query: '', items: [], active: 0,
      assets: [], trigger: '@' },
    refs: [],
    /* 已装技能包（null = 还没拉过）。`/` 菜单的候选来自这里，正文仍不进上下文：
       选中只是把 pack + path 附在这一轮，读不读、读多少由助手自己 skill.read。 */
    packs: null,
    /* 浮窗几何：{x,y,w,h} 视口坐标，null = 还没挪过，用默认落点。
       窄屏（<=720）不做浮窗，仍是贴右通高的抽屉。 */
    rect: null
  };
  var el = {};
  var persistTimer = null;
  var searchTimer = null;

  // ------------------------------ 偏好 ------------------------------
  function loadPrefs() {
    try {
      var raw = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      if (raw.mode === 'request' || raw.mode === 'automatic' || raw.mode === 'full') state.mode = raw.mode;
      if (typeof raw.model === 'string') state.model = raw.model;
      if (raw.caps && typeof raw.caps === 'object') {
        ['read', 'write', 'delete'].forEach(function (k) {
          if (typeof raw.caps[k] === 'boolean') state.caps[k] = raw.caps[k];
        });
      }
      if (raw.rect && typeof raw.rect === 'object') state.rect = raw.rect;
    } catch (e) { /* 坏偏好用默认值 */ }
  }
  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({
        mode: state.savedMode || state.mode, caps: state.caps, model: state.model, rect: state.rect }));
    }
    catch (e) { /* 隐私模式写不了 localStorage，忽略 */ }
  }

  // ------------------------------ 浮窗几何 ------------------------------
  /* 原来是一根贴右通高的抽屉：打开就压暗整个画布、点外面就关，想边看边改画布
     也做不到。改成浮窗之后几何全在这里：拖标题栏移动、右下角缩放、位置存偏好。
     窄屏（<=720）仍走抽屉——那里铺满才合理，浮窗会小到没法用。 */
  var EDGE = 10, MIN_W = 340, MAX_W = 900, MIN_H = 320;
  var FLOAT_TOP = 64, FLOAT_GAP = 32, FLOAT_MAX_H = 680;

  function viewport() {
    return { vw: Math.max(320, window.innerWidth), vh: Math.max(360, window.innerHeight) };
  }
  function floating() {
    return window.innerWidth > 720;
  }
  function defaultRect() {
    var v = viewport();
    var w = Math.min(460, v.vw - FLOAT_GAP * 2);
    var h = Math.max(MIN_H, Math.min(FLOAT_MAX_H, v.vh - FLOAT_TOP - FLOAT_GAP));
    /* 默认落在画面中间：贴右的话，用户只会看到「它定死在右边」，哪怕其实能拖。 */
    return { x: Math.round((v.vw - w) / 2), y: FLOAT_TOP, w: w, h: h };
  }
  /* 夹取：宽高有上限，位置始终完整留在视口里。宁可拖到边停住，也不让窗口探出去半截。 */
  function clampRect(raw) {
    var v = viewport();
    var src = raw || defaultRect();
    var w = Math.round(Math.min(Math.max(Number(src.w) || 0, MIN_W), Math.min(MAX_W, v.vw - EDGE * 2)));
    var h = Math.round(Math.min(Math.max(Number(src.h) || 0, MIN_H), v.vh - EDGE * 2));
    var x = Math.round(Math.min(Math.max(Number(src.x) || 0, EDGE), Math.max(EDGE, v.vw - w - EDGE)));
    var y = Math.round(Math.min(Math.max(Number(src.y) || 0, EDGE), Math.max(EDGE, v.vh - h - EDGE)));
    return { x: x, y: y, w: w, h: h };
  }
  function applyRect() {
    if (!el.panel) return;
    if (!floating()) {
      el.panel.classList.remove('is-float');
      ['left', 'top', 'width', 'height'].forEach(function (k) { el.panel.style[k] = ''; });
      if (el.resize) el.resize.hidden = true;
      return;
    }
    var rect = clampRect(state.rect || defaultRect());
    state.rect = rect;
    el.panel.classList.add('is-float');
    el.panel.style.left = rect.x + 'px';
    el.panel.style.top = rect.y + 'px';
    el.panel.style.width = rect.w + 'px';
    el.panel.style.height = rect.h + 'px';
    if (el.resize) el.resize.hidden = false;
  }
  /* 标题栏空白处拖动 = 整扇窗跟着走。按钮 / 下拉 / 输入框照常点，别被拖动吃掉。 */
  function bindMove() {
    var head = el.panel.querySelector('.ga-head');
    if (!head) return;
    var drag = null;
    var move = function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      var dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
        drag.moved = true;
        head.classList.add('is-drag');
        document.body.classList.add('ga-dragging');
      }
      if (!drag.moved) return;
      state.rect = clampRect({ x: drag.ox + dx, y: drag.oy + dy, w: drag.w, h: drag.h });
      applyRect();
    };
    var up = function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      var done = drag; drag = null;
      head.classList.remove('is-drag');
      document.body.classList.remove('ga-dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      try { head.releasePointerCapture(done.id); } catch (err) { /* 已释放 */ }
      if (done.moved) savePrefs();
    };
    head.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || !floating()) return;
      if (e.target.closest && e.target.closest('button, select, input, textarea, a, label')) return;
      var rect = clampRect(state.rect || defaultRect());
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY,
        ox: rect.x, oy: rect.y, w: rect.w, h: rect.h, moved: false };
      e.preventDefault();
      try { head.setPointerCapture(e.pointerId); } catch (err) { /* 不支持就算了 */ }
      /* move / up 挂在 window，不挂标题栏：指针捕获会丢（实测合成事件下按下后
         第一步就丢），挂在元素上等于「指针一离开标题栏就断」。挂 window 稳。 */
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
  }
  /* 右下角缩放：同时改宽高。 */
  function bindResize() {
    var handle = el.resize;
    if (!handle) return;
    var drag = null;
    var move = function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      state.rect = clampRect({ x: drag.x, y: drag.y,
        w: drag.w + (e.clientX - drag.sx), h: drag.h + (e.clientY - drag.sy) });
      applyRect();
    };
    var up = function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      handle.classList.remove('is-drag');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      try { handle.releasePointerCapture(e.pointerId); } catch (err) { /* 已释放 */ }
      savePrefs();
    };
    handle.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || !floating()) return;
      e.preventDefault(); e.stopPropagation();
      var rect = clampRect(state.rect || defaultRect());
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY,
        x: rect.x, y: rect.y, w: rect.w, h: rect.h };
      handle.classList.add('is-drag');
      try { handle.setPointerCapture(e.pointerId); } catch (err) { /* 不支持就算了 */ }
      /* 同 bindMove：挂 window，不靠指针捕获。 */
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
  }

  // ------------------------------ 上下文 ------------------------------
  function currentCanvasId() {
    var m = location.pathname.match(/\/h3(?:\/([^/?#]+))?/);
    return m && m[1] ? decodeURIComponent(m[1]) : '';
  }
  function buildContext() {
    var parts = ['当前页面：' + location.pathname];
    if (window.__studioContext) parts.push(String(window.__studioContext));
    var cg = window.__cagent;
    if (cg && cg.canvasState) {
      try {
        var s = cg.canvasState();
        if (s) {
          var nodes = (s.nodes || []).map(function (n) {
            return (n.id || '') + ':' + (n.type || '') + ':' + String(n.title || n.name || '').slice(0, 24);
          }).slice(0, 40);
          parts.push('画布：' + ((s.canvas && s.canvas.title) || '') +
            '，节点 ' + (s.nodes || []).length + ' 个，连线 ' + (s.connections || []).length + ' 条。');
          if (nodes.length) parts.push('节点清单：' + nodes.join(' | '));
        }
      } catch (e) { /* 取画布快照失败不影响对话 */ }
    }
    /* 生成会花钱，助手要先让用户挑模型；不给这份清单，它只能凭记忆编 id，
       set_params 会一条条被「目录里没有」拒掉（2026-12-12 现场：六套衣服
       建完节点就卡在生成前，用户问「怎么没让选择模型」）。清单与画布同一份
       目录（__h3.imageModels 就是被目录替换过的那一份），不在这里另写型号表。 */
    try {
      var h3 = window.__h3 || {};
      var ims = Array.isArray(h3.imageModels) ? h3.imageModels : [];
      if (ims.length) {
        parts.push('可用图片模型：' + ims.slice(0, 24).map(function (m) {
          return String(m.key) + (m.default ? '（默认）' : '')
            + (m.mode === 'edit' ? '[编辑]' : '');
        }).join('、'));
      }
    } catch (e) { /* 模型清单读不到不影响对话 */ }
    return parts.join('\n');
  }

  // ------------------------------ 工具能力 ------------------------------
  function groupOf(name) {
    if (DELETE_TOOLS[name]) return 'delete';
    if (WRITE_TOOLS[name]) return 'write';
    return 'read';
  }
  function capAllowed(name) {
    return !!state.caps[groupOf(name)];
  }

  /* 删除 / 大批量修改授权（2026-12-25 用户口径）：与画布助手同一口径——
     权限模式（automatic/full）与能力勾选只决定「能不能做」，删除（任意数量）
     和大批量修改（单步/单批/本轮累计影响 > 5 个已有节点）每次都要用户
     当场授权，不给「本会话允许」。累计计数防拆批绕过。 */
  var BULK_LIMIT = 5;
  var MODIFY_TOOLS = {
    'prompt.set': 1, 'prompt.append': 1, 'node.move': 1, 'node.rename': 1,
    'node.connect': 1, 'node.set_params': 1, 'node.group': 1,
    'node.generate': 1, 'node.generate_many': 1,
    'media.op': 1, 'media.crop': 1, 'media.frame': 1,
    'media.interpolate': 1, 'media.upscale': 1,
    'pipeline.start': 1, 'pipeline.confirm': 1
  };
  function affectedCount(step) {
    var args = (step && step.args) || {};
    var keys = ['node_ids', 'ids', 'nodes', 'items', 'connections'];
    for (var i = 0; i < keys.length; i++) {
      if (Array.isArray(args[keys[i]]) && args[keys[i]].length) return args[keys[i]].length;
    }
    if (step.tool === 'flow.batch') {
      return args.auto_run && Array.isArray(args.shots) ? args.shots.length : 0;
    }
    return (MODIFY_TOOLS[step.tool] || step.tool === 'node.delete') ? 1 : 0;
  }
  function isModifyStep(step) {
    return !!MODIFY_TOOLS[step.tool]
      || (step.tool === 'flow.batch' && !!(step.args && step.args.auto_run));
  }
  /* 一批待执行步骤的风险结论：null = 可直接跑；否则 {reason, batch, turn}，
     整批挂起等授权（不先跑一半，免得后半步依赖前半步时顺序乱掉）。 */
  function batchRisk(todo) {
    var batch = 0, hasDelete = false;
    todo.forEach(function (step) {
      if ((step.tool === 'node.delete' || DELETE_TOOLS[step.tool]) && capAllowed(step.tool)) hasDelete = true;
      if (isModifyStep(step)) batch += affectedCount(step);
    });
    var turn = (state.turnModifyCount || 0) + batch;
    state.turnModifyCount = turn;
    if (hasDelete) return { reason: '删除操作', batch: batch, turn: turn };
    if (batch > BULK_LIMIT || turn > BULK_LIMIT) {
      return { reason: '大批量修改（本批影响 ' + batch + ' 个节点、本轮累计 '
        + turn + ' 个）', batch: batch, turn: turn };
    }
    return null;
  }

  // ------------------------------ UI 构建 ------------------------------
  function injectCss() {
    if (document.querySelector('link[data-ga-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-ga-css', '1');
    document.head.appendChild(link);
  }

  function buildDom() {
    if (document.getElementById('gaLaunch')) return;
    var launch = document.createElement('button');
    launch.id = 'gaLaunch';
    launch.className = 'ga-launch';
    launch.title = 'AI 助手（跨全部页面）';
    launch.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">'
      + '<path d="M12 3l1.7 4.6L18.5 9l-4.8 1.4L12 15l-1.7-4.6L5.5 9l4.8-1.4z"/>'
      + '<path d="M18.5 15l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9z"/></svg>'
      + '<i class="ga-dot"></i>';
    document.body.appendChild(launch);

    var veil = document.createElement('div');
    veil.id = 'gaVeil'; veil.className = 'ga-veil'; veil.hidden = true;
    document.body.appendChild(veil);

    var panel = document.createElement('aside');
    panel.id = 'gaPanel'; panel.className = 'ga-panel'; panel.hidden = true;
    panel.innerHTML = ''
      + '<div class="ga-head"><span class="ga-mark">✦</span><b>AI 助手</b><span class="ga-sp"></span>'
      + '<button class="ga-icon" type="button" data-ga="search" title="搜索全部会话">⌕</button>'
      + '<button class="ga-icon" type="button" data-ga="new" title="新会话">＋</button>'
      + '<button class="ga-icon" type="button" data-ga="close" title="收起">×</button></div>'
      + '<div class="ga-bar">'
      + '<label>权限 <select id="gaMode" title="写操作如何确认；删除和大批量修改始终当场授权">'
      + '<option value="request">请求批准</option>'
      + '<option value="automatic">自动审查</option>'
      + '<option value="full">完全访问</option></select></label>'
      + '<label><input type="checkbox" id="gaCapRead">读</label>'
      + '<label><input type="checkbox" id="gaCapWrite">写</label>'
      + '<label><input type="checkbox" id="gaCapDelete">删</label>'
      + '</div>'
      /* 助手下拉（2026-11-26）：以前这里只能看不能说 —— 助手只在建画布时绑一次，
         全局页连绑都没法绑，想换代只能去画布页改绑定，改完回来说不清现在用的是谁。
         换助手＝换模型清单＋换会话记录（各助手各记），所以切换要连带重载线程。 */
      + '<div class="ga-agentbar"><span>助手</span>'
      + '<select id="gaAgent" title="当前 AI 助手：换助手会一起换掉模型清单和会话记录"></select>'
      + '<button class="ga-icon" type="button" data-ga="setup-agent" '
      + 'title="配置 / 新建 AI 助手（设置 → AI 助手）">＋</button></div>'
      + '<div class="ga-threadbar"><select id="gaThread" title="当前会话"></select>'
      + '<span class="ga-thread-scope" id="gaScope"></span></div>'
      + '<div class="ga-search" id="gaSearchBox" hidden>'
      + '<input id="gaSearch" type="search" placeholder="搜会话正文、提示词、附件名…">'
      + '<div class="ga-search-results" id="gaSearchResults"></div></div>'
      + '<div class="ga-status" id="gaStatus"></div>'
      + '<div class="ga-setup" id="gaSetup" hidden></div>'
      + '<div class="ga-msgs" id="gaMsgs"></div>'
      + '<div class="ga-input">'
      + '<div class="ga-mention" id="gaMention" role="listbox" hidden></div>'
      + '<div class="ga-quick" id="gaQuick"></div>'
      + '<div class="ga-refs" id="gaRefs" hidden></div>'
      + '<div class="ga-attachments" id="gaAttachments"></div>'
      /* 模型下拉（2026-11-23 补）：以前任务台只能用在助手配置里固定的那一个模型，
         想换个更会写字的 / 能看图的都得回画布页改配置。放在输入框正上方单独一行，
         和画布面板同一个位置与语义（只影响下一轮，这段对话继续在）。 */
      + '<div class="ga-modelrow"><span>模型</span>'
      + '<select id="gaModel" class="ga-model" title="模型：只影响下一轮，这段对话继续在">'
      + '</select></div>'
      + '<textarea id="gaText" rows="3" placeholder="问点什么；打 @ 引用画布节点或素材，打 / 点名技能包里的技能，也可拖入图片 / 音频 / 视频 / 文件"></textarea>'
      + '<div class="ga-row">'
      + '<button class="ga-icon ga-attach" type="button" data-ga="attach" title="添加附件">＋</button>'
      + '<span class="ga-hint">Enter 发送 · Shift+Enter 换行 · @ 引用节点/素材 · / 点名技能</span>'
      + '<button class="ga-stop" type="button" data-ga="stop" hidden>停止</button>'
      + '<button class="ga-primary" type="button" data-ga="send">发送</button></div>'
      + '<input id="gaFiles" type="file" multiple accept="' + ACCEPT + '" hidden>'
      + '</div>'
      /* 右下角缩放手柄：只在浮窗里显示，窄屏抽屉用不上 */
      + '<div class="ga-resize" id="gaResize" hidden></div>';
    document.body.appendChild(panel);

    el.launch = launch; el.veil = veil; el.panel = panel;
    el.mode = panel.querySelector('#gaMode');
    el.capRead = panel.querySelector('#gaCapRead');
    el.capWrite = panel.querySelector('#gaCapWrite');
    el.capDelete = panel.querySelector('#gaCapDelete');
    el.status = panel.querySelector('#gaStatus');
    el.setup = panel.querySelector('#gaSetup');
    el.msgs = panel.querySelector('#gaMsgs');
    el.text = panel.querySelector('#gaText');
    el.quick = panel.querySelector('#gaQuick');
    el.thread = panel.querySelector('#gaThread');
    el.agent = panel.querySelector('#gaAgent');
    el.model = panel.querySelector('#gaModel');
    el.stop = panel.querySelector('[data-ga="stop"]');
    el.scope = panel.querySelector('#gaScope');
    el.search = panel.querySelector('#gaSearch');
    el.searchBox = panel.querySelector('#gaSearchBox');
    el.searchResults = panel.querySelector('#gaSearchResults');
    el.attachments = panel.querySelector('#gaAttachments');
    el.mention = panel.querySelector('#gaMention');
    el.refs = panel.querySelector('#gaRefs');
    el.files = panel.querySelector('#gaFiles');
    el.resize = panel.querySelector('#gaResize');
  }

  function syncPrefsUI() {
    el.mode.value = state.mode;
    el.capRead.checked = state.caps.read;
    el.capWrite.checked = state.caps.write;
    el.capDelete.checked = state.caps.delete;
  }

  function toggle(force, ready) {
    var open = typeof force === 'boolean' ? force : !state.open;
    state.open = open;
    el.panel.hidden = !open;
    /* 浮窗不压暗画布：开着助手也能继续点节点、拖画布。窄屏仍是抽屉，保留遮罩。 */
    el.veil.hidden = !open || floating();
    el.launch.classList.toggle('has-unread', false);
    if (open) {
      applyRect();
      syncPrefsUI(); renderMessages(); el.text.focus();
      /* `/` 菜单要有候选才叫「能用」：打开面板就拉一次已装技能包，
         用户打字时不该再等一次往返。 */
      ensurePacks();
      /* 每次打开都重读一次助手清单并在面板内展示配置提示卡，不强行叠弹设置弹窗打断用户；
         仅在用户点击「配置 AI 助手」或明确发消息却无可用助手时再打开设置。 */
      if (ready) return;
      refreshAgentState().then(function (has) {
        if (!has) return;
        /* 本机 CLI 这类进程型助手：首轮要等 9.8s，第二轮 1.4s（实测）。
           打开面板就把会话建好，用户真正开口时那 8 秒已经花在打字上了。 */
        prewarm();
      }).catch(function () { /* 清单没读到就保留上次的引导卡，不拦对话 */ });
    }
  }

  var prewarmSig = '';
  function prewarm() {
    if (!state.agentId || typeof fetch !== 'function') return;
    /* 用 currentCanvasId()：与 chat 请求里的 canvas_id 同源，预热出的才是同一个进程 */
    var canvas = currentCanvasId();
    var sig = [canvas, state.agentId, state.model || ''].join('|');
    if (sig === prewarmSig) return;
    prewarmSig = sig;
    fetch(API + '/agents/prewarm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: state.agentId, model: state.model || '',
        canvas_id: canvas }),
    }).catch(function () { /* 预热是加速手段，失败不打扰用户 */ });
  }

  // ------------------------------ 文本 / 富媒体渲染 ------------------------------
  function esc(s) { return window.TingyinDOM.escNoQuote(s); }
  function safeUrl(u) {
    var s = String(u || '').trim();
    if (/^(https?:\/\/|\/|data:image\/(png|jpeg|gif|webp);base64,)/i.test(s)) return s.replace(/"/g, '%22');
    return '';
  }
  function sizeText(n) {
    var v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / 1024 / 1024).toFixed(1) + ' MB';
  }
  function inlineMd(s) {
    var out = esc(s);
    out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (_, alt, url) {
      var u = safeUrl(url);
      return u ? '<img class="ga-md-img" src="' + u + '" alt="' + alt + '">' : alt;
    });
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function (_, label, url) {
      var u = safeUrl(url);
      return u ? '<a href="' + u + '" target="_blank" rel="noopener">' + label + '</a>' : label;
    });
    out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    return out;
  }
  /* 表格分隔行：`|---|---|`、`| :-- | --: |`、`--- | ---` 都算。
     以前 md() 完全没有表格分支，模型给的「最近任务失败清单」会原样漏成
     一行行 `| 任务 | 类型 | 耗时 |`，长行还被气泡裁掉 —— 用户看到的就是「格式全乱」。 */
  var TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;
  var PIPE_TOKEN = '\u0001P\u0001';

  /* 拆一行表格：去掉首尾竖线，按未转义的 | 切格，`\|` 还原成字面竖线。 */
  function mdCells(line) {
    var body = String(line == null ? '' : line).trim().replace(/^\|/, '').replace(/\|$/, '');
    var cells = [], buf = '';
    for (var i = 0; i < body.length; i++) {
      var ch = body.charAt(i);
      if (ch === '\\' && body.charAt(i + 1) === '|') { buf += PIPE_TOKEN; i++; continue; }
      if (ch === '|') { cells.push(buf.trim()); buf = ''; continue; }
      buf += ch;
    }
    cells.push(buf.trim());
    return cells.map(function (cell) { return cell.split(PIPE_TOKEN).join('|'); });
  }
  function isTableStart(lines, i) {
    return i + 1 < lines.length && lines[i].indexOf('|') >= 0
      && lines[i + 1].indexOf('|') >= 0 && TABLE_SEP.test(lines[i + 1]);
  }
  function tableHtml(head, rows) {
    var th = head.map(function (cell) { return '<th>' + inlineMd(cell) + '</th>'; }).join('');
    var tb = rows.map(function (row) {
      return '<tr>' + row.map(function (cell) { return '<td>' + inlineMd(cell) + '</td>'; }).join('') + '</tr>';
    }).join('');
    // 外层包一层可横滚的容器：列多时滚，而不是把字切掉。
    return '<div class="ga-table"><table><thead><tr>' + th + '</tr></thead><tbody>' + tb + '</tbody></table></div>';
  }

  function md(s) {
    // 自带极简 Markdown（无外部库，R10）：代码块 / 表格 / 标题 / 列表 / 引用 / 粗斜体 / 链接。
    // 先把整段转义再套标签，消息正文永远不可能注入 HTML。
    var lines = String(s == null ? '' : s).replace(/\r/g, '').split('\n');
    var html = [], para = [], listKind = '', listItems = [], code = null, lang = '';
    function flushPara() {
      if (!para.length) return;
      html.push('<p>' + para.map(inlineMd).join('<br>') + '</p>');
      para = [];
    }
    function flushList() {
      if (!listItems.length) return;
      html.push('<' + listKind + '>' + listItems.map(function (x) {
        return '<li>' + inlineMd(x) + '</li>';
      }).join('') + '</' + listKind + '>');
      listItems = []; listKind = '';
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (code !== null) {
        if (/^\s*```/.test(line)) {
          html.push('<pre class="ga-code"' + (lang ? ' data-lang="' + esc(lang) + '"' : '') +
            '><code>' + esc(code.join('\n')) + '</code></pre>');
          code = null; lang = '';
        } else code.push(line);
        continue;
      }
      var fence = line.match(/^\s*```([\w+#-]*)/);
      if (fence) { flushPara(); flushList(); code = []; lang = fence[1] || ''; continue; }
      if (!line.trim()) { flushPara(); flushList(); continue; }
      if (isTableStart(lines, i)) {
        flushPara(); flushList();
        var head = mdCells(line);
        var rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0) rows.push(mdCells(lines[i++]));
        i--;   // for 循环还会 +1，回到表格块后的第一行
        html.push(tableHtml(head, rows));
        continue;
      }
      var headLine = line.match(/^\s*(#{1,4})\s+(.*)$/);
      if (headLine) {
        flushPara(); flushList();
        var lv = Math.min(6, headLine[1].length + 1);
        html.push('<h' + lv + '>' + inlineMd(headLine[2]) + '</h' + lv + '>');
        continue;
      }
      var ul = line.match(/^\s*[-*+]\s+(.*)$/);
      var ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ul || ol) {
        flushPara();
        var want = ul ? 'ul' : 'ol';
        if (listKind && listKind !== want) flushList();
        listKind = want;
        listItems.push((ul || ol)[1]);
        continue;
      }
      var quote = line.match(/^\s*>\s?(.*)$/);
      if (quote) {
        flushPara(); flushList();
        html.push('<blockquote>' + inlineMd(quote[1]) + '</blockquote>');
        continue;
      }
      flushList();
      // 段落里遇到表格 / 围栏就收尾：否则「最近 30 条…：」会把下一张表吞进段落。
      while (i < lines.length && lines[i].trim() && !isTableStart(lines, i)
        && !/^\s*```/.test(lines[i]) && !/^\s*(#{1,4}\s|[-*+]\s|\d+[.)]\s|>\s?)/.test(lines[i])) {
        para.push(lines[i++]);
      }
      i--;
      flushPara();
    }
    if (code !== null) html.push('<pre class="ga-code"><code>' + esc(code.join('\n')) + '</code></pre>');
    flushPara(); flushList();
    return html.join('');
  }

  function splitConclusion(text) {
    // 结论抽取两条路：模型写了「结论/总结/最终」小节就取该小节；否则取最后
    // 一段短正文当结论。过程说明仍在正文里，不混进结论卡。
    var raw = String(text == null ? '' : text);
    var lines = raw.split('\n');
    var start = -1, level = 9;
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(/^\s*(#{1,4})?\s*(结论|总结|最终结果|最终建议|建议)\s*[:：]?\s*(.*)$/);
      if (m) { start = i; level = m[1] ? m[1].length : 9; break; }
    }
    if (start >= 0) {
      var first = lines[start].match(/^\s*(?:#{1,4})?\s*(?:结论|总结|最终结果|最终建议|建议)\s*[:：]?\s*(.*)$/);
      var parts = first && first[1] ? [first[1]] : [];
      var j = start + 1;
      for (; j < lines.length; j++) {
        var h = lines[j].match(/^\s*(#{1,4})\s+/);
        if (h && h[1].length <= level) break;
        parts.push(lines[j]);
      }
      var conclusion = parts.join('\n').trim();
      var rest = lines.slice(0, start).concat(lines.slice(j)).join('\n').trim();
      return { conclusion: conclusion, body: rest };
    }
    var paragraphs = raw.split(/\n\s*\n/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (paragraphs.length >= 2) {
      var tail = paragraphs[paragraphs.length - 1];
      // 「结论」兜底只认**断言**。反问句（要不要我先动手…？）、表格、列表、代码都不是结论：
      // 以前只要最后一段 ≤260 字就抬进结论卡，结果卡片里放的是「要不要我先动手？」，
      // 真正的判断还被压在正文里，读起来顺序全乱。
      if (tail.length <= 260 && !/^\s*```/.test(tail) && !notConclusion(tail)) {
        return { conclusion: tail, body: paragraphs.slice(0, -1).join('\n\n') };
      }
    }
    if (raw.length && raw.length <= 180 && !notConclusion(raw)) return { conclusion: raw.trim(), body: '' };
    return { conclusion: '', body: raw };
  }

  /* 这一段「不能当结论」吗：问句、表格、列表、代码一律不抬进结论卡。 */
  function notConclusion(text) {
    var t = String(text || '').trim();
    if (!t) return true;
    if (/[?？]\s*$/.test(t) || /(要不要|需不需要|是否可以|要不要我)[^。！!]*[?？]/.test(t)) return true;
    var lines = t.split('\n').filter(function (x) { return x.trim(); });
    return lines.some(function (line) {
      return /^\s*\|/.test(line) || TABLE_SEP.test(line) || /^\s*```/.test(line)
        || /^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line) || /^\s*#{1,4}\s/.test(line);
    });
  }

  // ------------------------------ @ 引用（节点 / 素材） ------------------------------
  /* 聊天框里打 @ 弹候选，选中把 `@名称` 写进正文，真正的 id 另存进 refs 随消息发。
     名称给人看、id 给工具用 —— 模型对着「那个视频节点」猜错对象，是画布会话里
     最常见的失败，这一层就是消歧。

     refs 必须**跟着正文走**：正文里把 token 删了，引用自动失效。否则会出现
     「界面上删掉了、请求里还在」的鬼影，助手照着已删对象动手。 */

  var MENTION_MAX = 8;
  var MENTION_QUERY_MAX = 24;

  /* 光标前正在输入的触发符查询：返回 {start, query, trigger} 或 null。
     `@` 只在行首 / 空白 / 中文标点之后认 —— 邮箱 a@b、代码里的 obj@x 不该弹面板。
     `/` 更严：只认行首或空白之后，否则一句「/api/gen/models 那个接口」里最后那个
     斜杠就会把菜单弹出来，吞掉用户正在打的路径。 */
  function mentionQueryAt(text, caret, trigger) {
    var mark = trigger === '/' ? '/' : '@';
    var s = String(text == null ? '' : text);
    var end = typeof caret === 'number' && caret >= 0 ? Math.min(caret, s.length) : s.length;
    var at = s.lastIndexOf(mark, end - 1);
    if (at < 0) return null;
    if (at > 0) {
      var prev = s.charAt(at - 1);
      if (mark === '/') {
        if (!/\s/.test(prev)) return null;
      } else if (!/[\s（(【\[，,。；;：:、"'「]/.test(prev)) {
        return null;
      }
    }
    var query = s.slice(at + 1, end);
    // 空白 = 这个触发符已经写完了：用户要么已经点完候选，要么在往下写句子。
    // 继续弹面板只会挡住正文，而且 query 会把整句都吞进去（匹配必然为空）。
    if (/\s/.test(query)) return null;
    // 技能 token 形如 `/包/技能`，中间那个斜杠不该把菜单再弹一次
    if (mark === '/' && query.indexOf('/') >= 0) return null;
    if (query.length > MENTION_QUERY_MAX) return null;
    return { start: at, query: query, trigger: mark };
  }

  /* 两个触发符各试一次，取离光标更近的那个（同一位置只会有一个成立）。 */
  function mentionHitAt(text, caret, muted) {
    var best = null;
    ['@', '/'].forEach(function (mark) {
      var hit = mentionQueryAt(text, caret, mark);
      if (!hit || hit.start === muted) return;
      if (!best || hit.start > best.start) best = hit;
    });
    return best;
  }

  /* 正文里还留着 token 才算数；同一对象重复 @ 只留一条（工具参数只该有一个 id）。 */
  function liveRefs(refs, text) {
    var body = String(text == null ? '' : text);
    var seen = {}, out = [];
    (refs || []).forEach(function (r) {
      if (!r || !r.id || !r.token || body.indexOf(r.token) < 0) return;
      var key = (r.kind || '') + ':' + r.id;
      if (seen[key]) return;
      seen[key] = 1;
      out.push(r);
    });
    return out.slice(0, 12);
  }

  /* 候选过滤：名称前缀命中 > 名称包含 > id/类型/提示词命中。 */
  function matchMentions(items, query) {
    var q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return (items || []).slice(0, MENTION_MAX);
    var scored = [];
    (items || []).forEach(function (it) {
      if (!it) return;
      var name = String(it.name || it.id || '').toLowerCase();
      var hay = [name, it.id, it.type, it.assetKind, it.prompt, it.extra, it.desc]
        .join(' ').toLowerCase();
      if (hay.indexOf(q) < 0) return;
      scored.push({ it: it, s: name.indexOf(q) === 0 ? 0 : (name.indexOf(q) > 0 ? 1 : 2) });
    });
    scored.sort(function (a, b) { return a.s - b.s; });
    return scored.map(function (x) { return x.it; }).slice(0, MENTION_MAX);
  }

  /* 引用清单：与 app/agent_mentions.py 的 digest() 同一套文案（各有一条测试钉住）。
     本轮的清单由服务端按结构化 mentions 再拼一次；这一份进历史正文，保证刷新
     或翻旧账之后，模型仍知道 `@首帧参考图` 指的是哪个 node_id。 */
  function mentionSummary(refs) {
    if (!refs || !refs.length) return '';
    var lines = refs.map(function (r) {
      var name = String(r.name || '').replace(/\s+/g, ' ').slice(0, 60);
      if (r.kind === 'node') {
        var bits = ['- 节点 ' + r.id + ' [' + (r.type || '?') + ']「' + name + '」'];
        if (r.xy) bits.push('坐标(' + r.xy + ')');
        if (r.prompt) bits.push('提示词：' + String(r.prompt).replace(/\s+/g, ' ').slice(0, 160));
        return bits.join(' ');
      }
      var row = ['- 素材 ' + r.id + '（' + (r.assetKind || r.type || 'file') + '）' + name];
      if (r.url) row.push('地址：' + r.url);
      return row.join(' ');
    });
    return '【用户 @ 点名的对象】（工具参数里的 node_id / asset_id 直接用这里的 id，不要猜）\n'
      + lines.join('\n');
  }

  function kindOfFile(a) {
    var k = String(a.kind || '');
    if (k === 'image' || k === 'audio' || k === 'video' || k === 'text') return k;
    var ext = String(a.name || a.url || '').split('?')[0].split('.').pop().toLowerCase();
    if (/^(png|jpe?g|gif|webp|bmp|avif)$/.test(ext)) return 'image';
    if (/^(mp3|wav|m4a|aac|ogg|flac)$/.test(ext)) return 'audio';
    if (/^(mp4|webm|mov|m4v|avi|mkv)$/.test(ext)) return 'video';
    if (/^(txt|json|csv|md|srt|vtt)$/.test(ext)) return 'text';
    return 'file';
  }
  function mediaHtml(a, removable) {
    var url = safeUrl(a.url);
    var name = esc(a.name || a.filename || '附件');
    var meta = '<span class="ga-media-name" title="' + name + '">' + name + '</span>' +
      '<span class="ga-media-size">' + sizeText(a.size) + '</span>';
    var rm = removable ? '<button type="button" class="ga-media-rm" data-rm="' +
      esc(removable) + '" title="移除">×</button>' : '';
    var kind = kindOfFile(a);
    if (!url) {
      return '<div class="ga-media ga-file"><span class="ga-file-icon">◧</span>' + meta + rm + '</div>';
    }
    if (kind === 'image') {
      return '<div class="ga-media ga-image"><a href="' + url + '" target="_blank" rel="noopener" title="点击查看大图">'
        + '<img src="' + url + '" alt="' + name + '" loading="lazy"></a>' + meta + rm + '</div>';
    }
    if (kind === 'audio') {
      return '<div class="ga-media ga-audio"><audio controls preload="metadata" src="' + url + '"></audio>'
        + meta + rm + '</div>';
    }
    if (kind === 'video') {
      return '<div class="ga-media ga-video"><video controls preload="metadata" playsinline src="' + url + '"></video>'
        + meta + rm + '</div>';
    }
    return '<div class="ga-media ga-file"><span class="ga-file-icon">◧</span><a href="' + url +
      '" target="_blank" rel="noopener">' + meta + '</a>' + rm + '</div>';
  }
  function attachmentsHtml(list, removable) {
    if (!list || !list.length) return '';
    return '<div class="ga-atts">' + list.map(function (a, i) {
      return mediaHtml(a, removable ? i : '');
    }).join('') + '</div>';
  }
  function attachmentSummary(list) {
    if (!list || !list.length) return '';
    var lines = (function () { return list; })().map(function (a) {
      var bits = ['- ' + String(a.name || '附件') + '（' + (a.kind || 'file') + '，' + sizeText(a.size) + '）'];
      if (a.url) bits.push('本地地址：' + a.url);
      if (a.comfy_name) bits.push('ComfyUI 文件名：' + a.comfy_name);
      return bits.join('  ');
    });
    return '【用户本次上传的附件】\n' + lines.join('\n');
  }

  // ------------------------------ @ 候选面板 ------------------------------
  var mentionAssetTimer = null;
  // 面板上显示的是给人看的类型名：直接怼 `image` / `minimax` 这种内部类型，
  // 用户得先翻译一遍才知道是不是他要的那个节点。
  var TYPE_LABELS = {
    image: '图片', video: '视频', audio: '音频', prompt: '提示词', text: '文本',
    minimax: '分段视频', asset: '素材', group: '分组', file: '文件'
  };
  /* 会被当作「可看图对象」的节点类型：和后端 agent_vision.IMAGE_TYPES 对齐。 */
  var IMAGE_NODE_TYPES = ['image', 'img', 'picture', 'photo'];
  function typeLabel(value) {
    var key = String(value || '').toLowerCase();
    return TYPE_LABELS[key] || String(value || '节点');
  }

  /* 节点的「当前那张图」：finalUrl 是用户选定的成片，没有就取版本池最后一张。
     只给地址不给像素——编码在后端做（agent_vision），前端不算图也不该算。 */
  function nodeImage(n) {
    var final = String((n && n.finalUrl) || '');
    if (final) return final;
    var list = (n && n.images) || [];
    for (var i = list.length - 1; i >= 0; i--) {
      var it = list[i];
      var u = typeof it === 'string' ? it : String((it && (it.url || it.path || it.src)) || '');
      if (u) return u;
    }
    return '';
  }

  /* 画布节点：选中节点排最前（用户 @ 的十次里有八次是眼前那个）。 */
  function canvasNodeItems() {
    var cg = window.__cagent;
    if (!cg || !cg.canvasState) return [];
    try {
      var s = cg.canvasState();
      var selId = (s && s.selId) || '';
      return ((s && s.nodes) || []).map(function (n, i) {
        var seg = n.segments && n.segments[0];
        var type = String(n.type || '');
        // 只有图片节点带图：视频/音频节点也有 url，一并带上会让后端白编码一次，
        // 还可能把模型切到视觉模型去读一个解不开的文件。
        var pic = IMAGE_NODE_TYPES.indexOf(type.toLowerCase()) >= 0;
        /* 名字跟画布卡片对齐（nodeTitle：自定义标题 > 素材文件名 > 默认名）。
           旧写法 `n.name || n.title` 把裸文件名顶在用户改的名字前面——卡片写着
           「现代女子」，@ 候选却显示 comfy_xxx.png，按卡片名打 @ 搜不到
           （2026-11-21 用户实测）。nodeTitle 由 h3-canvas.js 挂在 __h3 上，
           没有画布的页面（无 __h3）退回旧链。 */
        var title = '';
        var fn = window.__h3 && window.__h3.nodeTitle;
        if (typeof fn === 'function') {
          try { title = String(fn(n) || '').trim(); } catch (e) { /* 掉回旧链 */ }
        }
        var raw = String(n.name || '').trim();
        var name = title || String(n.title || raw || (seg && seg.title) || n.id || '');
        return {
          kind: 'node', id: String(n.id || ''), type: type,
          name: name,
          prompt: String(n.prompt || n.text || ''),
          xy: Math.round(n.x || 0) + ',' + Math.round(n.y || 0),
          image: pic ? nodeImage(n) : '',
          /* 裸文件名留着：候选副标题能看到出处，检索也能按文件名命中 */
          extra: raw && raw !== name ? raw.slice(0, 60) : '',
          sel: selId === n.id, ord: i
        };
      }).filter(function (n) { return n.id; })
        .sort(function (a, b) { return (b.sel ? 1 : 0) - (a.sel ? 1 : 0) || a.ord - b.ord; });
    } catch (e) { return []; }
  }
  function assetMentionItems() {
    return (state.mention.assets || []).map(function (a) {
      var size = (a.width && a.height) ? a.width + '×' + a.height : '';
      return {
        kind: 'asset', id: String(a.id || ''), name: String(a.name || a.id || ''),
        type: '素材', assetKind: String(a.kind || 'file'),
        url: String(a.url || ''), extra: size, prompt: String(a.prompt || '')
      };
    }).filter(function (a) { return a.id; });
  }
  function mentionPool() { return canvasNodeItems().concat(assetMentionItems()); }

  /* `/` 菜单的候选：已装技能包里的每一个技能（含总控与其子技能）。
     包本身不占候选位 —— 用户要的是「按哪套规则做」，是技能而不是包。
     路径由后端给的 `path` 原样带走，前端不拼、不猜（拼错了就白点名）。 */
  function skillMentionItems() {
    var out = [];
    (state.packs || []).forEach(function (p) {
      (p.skills || []).forEach(function (s) {
        out.push({
          kind: 'skill', pack: String(p.id || ''), path: String(s.path || ''),
          name: String(s.name || s.path || ''),
          version: String(s.version || ''),
          desc: String(s.desc || ''),
          /* 包的入口技能（`pack.entry`，就是那一份总控）排最前：候选有上限，
             一个包 11 个技能时先被截掉的必须是子技能，不能是总控。 */
          rank: s.path && s.path === p.entry ? 0 : 1,
          extra: [p.id, (s.files || 0) + ' 文件'].join(' · ')
        });
      });
    });
    return out.filter(function (it) { return it.pack && it.path; })
      .sort(function (a, b) { return a.rank - b.rank; });
  }

  /* 已装包清单：面板打开时拉一次就够；只用于 `/` 候选，失败不打扰对话。
     **空清单不算「拉过了」**：`[]` 在 JS 里是真值，光看 `if (state.packs)` 会把
     「一个包都没装」永久缓存下来 —— 用户在设置里装完包、回到这里打 `/` 还是
     「还没有装技能包」，得刷新页面才好，看着像功能坏了。空结果给 1.5 秒冷却，
     既不让人等，也不会每敲一个字就发一次请求。 */
  var packFetchAt = 0;
  function ensurePacks(force) {
    if (state.packs && state.packs.length && !force) return Promise.resolve(state.packs);
    if (!force && Date.now() - packFetchAt < 1500) return Promise.resolve(state.packs);
    packFetchAt = Date.now();
    return fetch(API + '/prompt-skills/packs').then(function (r) {
      return r.ok ? r.json() : { packs: [] };
    }).then(function (box) {
      state.packs = (box && box.packs) || [];
      if (state.mention.open && state.mention.trigger === '/') {
        state.mention.items = matchMentions(skillMentionItems(), state.mention.query);
        renderMention();
      }
      return state.packs;
    }).catch(function () {
      state.packs = state.packs || [];
    });
  }

  /* 素材检索走 /api/assets（与素材库同一份查询），空查询就给最近更新的几条。 */
  function loadMentionAssets(query) {
    clearTimeout(mentionAssetTimer);
    var q = String(query || '').trim();
    mentionAssetTimer = setTimeout(function () {
      var url = API + '/assets?limit=6&sort=updated' + (q ? '&q=' + encodeURIComponent(q) : '');
      fetch(url).then(function (r) { return r.ok ? r.json() : { assets: [] }; })
        .then(function (box) {
          state.mention.assets = box.assets || [];
          if (!state.mention.open) return;
          state.mention.items = matchMentions(mentionPool(), state.mention.query);
          renderMention();
        })
        .catch(function () { /* 素材检索失败不该挡住对话：节点候选照常可用 */ });
    }, q ? 180 : 0);
  }

  function renderMention() {
    var m = state.mention;
    if (!el.mention) return;
    el.mention.hidden = !m.open;
    if (!m.open) return;
    if (!m.items.length) {
      /* 「还没装」不能是死路一条：这里直接给一个入口，点了就落到设置那一屏。
         用户已经站在输入框里了，再让他自己去找「设置 → 技能包」是白费一步。 */
      var none = m.trigger === '/' && !m.query && !(state.packs || []).length;
      if (none) {
        el.mention.innerHTML = '<div class="ga-mi-empty">还没有装技能包 ·'
          + '<button type="button" class="ga-mi-link" data-skills="1">去装一个</button></div>';
        return;
      }
      var empty = m.trigger === '/'
        ? (m.query ? '没有匹配「' + esc(m.query) + '」的技能，删几个字再试'
          : (state.packs === null ? '正在读已装技能包…'
            : (state.packs === undefined ? '正在读已装技能包…' : '这个技能包里没有技能')))
        : (m.query ? '没有匹配「' + esc(m.query) + '」的节点或素材'
          : '这个页面没有画布节点，素材库里也没有东西可引用');
      el.mention.innerHTML = '<div class="ga-mi-empty">' + empty + '</div>';
      return;
    }
    el.mention.innerHTML = m.items.map(function (it, i) {
      var isSkill = it.kind === 'skill';
      /* 徽标只写「技能」：把版本塞进徽标会被 12 字截断，`v8.2.0-SLIM` 显示成
         `v8.2.0-SL`，看着像打错了。版本挪到副标题（副标题本来就截断）与
         悬浮提示里，主行留给「包 · 文件数 · 用途」。 */
      var badge = isSkill ? '技能' : typeLabel(it.kind === 'node' ? it.type : it.assetKind);
      var sub = (isSkill
        ? [(it.version ? 'v' + it.version : ''), it.extra, it.desc].filter(Boolean).join(' · ')
        : [it.id, it.xy ? '(' + it.xy + ')' : '', it.extra, it.prompt]
          .filter(Boolean).join(' · ')).slice(0, 90);
      var thumb = (it.kind === 'asset' && it.assetKind === 'image' && safeUrl(it.url))
        ? '<img class="ga-mi-thumb" src="' + safeUrl(it.url) + '" alt="" loading="lazy">' : '';
      var tip = isSkill ? ' title="' + esc('包 ' + it.pack + ' · ' + it.path
        + (it.version ? ' · v' + it.version : '')) + '"' : '';
      return '<div class="ga-mi' + (i === m.active ? ' on' : '') + '" data-mi="' + i + '" role="option"' + tip + '>'
        + thumb
        + '<span class="ga-mi-badge">' + esc(String(badge).slice(0, 12)) + '</span>'
        + '<span class="ga-mi-main"><b>' + esc(it.name || it.id) + '</b><em>' + esc(sub) + '</em></span>'
        + (it.kind === 'node'
          ? '<button type="button" class="ga-mi-locate" data-locate="' + i + '" title="在画布上定位这个节点">◎</button>'
          : '')
        + '</div>';
    }).join('');
    var active = el.mention.querySelector('.ga-mi.on');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }
  function closeMention() {
    state.mention.open = false;
    state.mention.items = [];
    if (el.mention) el.mention.hidden = true;
  }
  /* 让某个下标上的 @ 不再唤起面板：选中之后 token 里那个 @ 就是这个下标。 */
  function muteMention(at) {
    state.mention.mute = typeof at === 'number' ? at : state.mention.anchor;
    closeMention();
  }
  function syncMention() {
    if (!el.text) return;
    var value = el.text.value;
    // 被静音的那个触发符已经不在原位（用户删掉了 token）：解除静音，
    // 否则「全选删除再打一个 @」会怎么点都不弹。
    if (state.mention.mute >= 0
      && !/[@/]/.test(value.charAt(state.mention.mute) || '')) {
      state.mention.mute = -1;
    }
    var hit = mentionHitAt(value, el.text.selectionStart, state.mention.mute);
    if (!hit) {
      if (state.mention.open) closeMention();
      return;
    }
    var same = state.mention.open && state.mention.anchor === hit.start
      && state.mention.query === hit.query && state.mention.trigger === hit.trigger;
    state.mention.open = true;
    state.mention.anchor = hit.start;
    state.mention.query = hit.query;
    if (!same) {
      state.mention.trigger = hit.trigger;
      state.mention.active = 0;
      if (hit.trigger === '/') {
        /* 技能候选来自后端清单，第一层先给已缓存的（可能为空），拉到之后自己重画 */
        state.mention.items = matchMentions(skillMentionItems(), hit.query);
        ensurePacks();
      } else {
        state.mention.items = matchMentions(mentionPool(), hit.query);
        loadMentionAssets(hit.query);
      }
    }
    renderMention();
  }
  function moveMention(delta) {
    var n = state.mention.items.length;
    if (!n) return;
    state.mention.active = (state.mention.active + delta + n) % n;
    renderMention();
  }
  /* 记一条引用。token 是正文里的锚点，id 才是给工具用的；
     image 是「这张图在哪」，后端拿它取像素——没有它，@ 一个图片节点等于只
     @ 了一个名字，助手照样看不见画面。
     技能引用多带 pack + path：这两个正是 `skill.read` 的必填参数，后端照抄进
     清单，前端不拼路径。token 用 `/包/技能`，与 WorkBuddy 那种斜杠点名同形。 */
  function addRef(item) {
    var isSkill = item.kind === 'skill';
    var token = isSkill ? ('/' + item.pack + '/' + String(item.name || item.path))
      : ('@' + String(item.name || item.id));
    var ref = {
      kind: item.kind,
      id: isSkill ? (item.pack + '/' + item.path) : item.id,
      name: item.name, token: token,
      type: item.type || '', assetKind: item.assetKind || '',
      url: item.url || '', image: item.image || '', xy: item.xy || '',
      prompt: item.prompt || '',
      pack: isSkill ? item.pack : '', path: isSkill ? item.path : ''
    };
    state.refs = liveRefs(state.refs.concat([ref]), el.text.value);
  }
  function pickMention(index) {
    var item = state.mention.items[index];
    if (!item || !el.text) return;
    var ta = el.text;
    var value = ta.value;
    var start = state.mention.anchor;
    var caret = ta.selectionStart;
    if (start < 0 || start > Math.min(caret, value.length)) start = caret;
    var isSkill = item.kind === 'skill';
    var insert = (isSkill ? ('/' + item.pack + '/' + String(item.name || item.path))
      : ('@' + String(item.name || item.id))) + ' ';
    ta.value = value.slice(0, start) + insert + value.slice(caret);
    var pos = start + insert.length;
    ta.setSelectionRange(pos, pos);
    muteMention(start);
    addRef(item);
    renderRefs();
    ta.focus();
    status(isSkill ? ('已点名技能 ' + String(item.name || item.path))
      : (item.kind === 'node' ? '已引用节点 ' + item.id
        : '已引用素材 ' + String(item.name || item.id)));
  }
  /* 定位是**视图跳转**，不是写操作：用户亲手点的，不该被「写」权限勾选挡住。 */
  function focusNode(id) {
    var cg = window.__cagent;
    if (!cg || !cg.runTool) { status('当前页面没有画布，定位不了节点'); return; }
    try {
      Promise.resolve(cg.runTool('node.focus', { node_id: id })).then(function () {
        status('已定位到节点 ' + id);
      }).catch(function (e) { status('定位失败：' + ((e && e.message) || e)); });
    } catch (e) { status('定位失败：' + ((e && e.message) || e)); }
  }
  function renderRefs() {
    if (!el.refs) return;
    state.refs = liveRefs(state.refs, el.text ? el.text.value : '');
    el.refs.hidden = !state.refs.length;
    el.refs.innerHTML = state.refs.map(function (r, i) {
      var label = r.kind === 'node' ? '节点' : (r.kind === 'skill' ? '技能' : '素材');
      var tip = r.kind === 'node' ? '点击在画布定位'
        : (r.kind === 'skill'
          ? '本轮点名的技能：助手会先读它原文再动手（' + (r.pack || '') + '）'
          : '点击在素材库打开');
      // 「带图」要显式标出来：@ 一个图片节点 = 这张图会发到云端模型，这是
      // 隐式发生的付费 + 出网动作，用户有权在发之前看见。
      var pic = !!r.image;
      if (pic) tip += ' · 这张图会随消息发给模型（约 384 token）';
      return '<span class="ga-ref' + (pic ? ' ga-ref-pic' : '') + '" data-rref="' + i
        + '" title="' + esc(tip) + '">'
        + '<i>' + label + '</i><span class="ga-ref-name">' + esc(r.name || r.id) + '</span>'
        + (pic ? '<em class="ga-ref-eye" title="这张图会发给模型">图</em>' : '')
        + '<button type="button" class="ga-ref-rm" data-rref-rm="' + i + '" title="取消引用">×</button></span>';
    }).join('');
  }
  /* 素材的「定位」= 在素材库打开它的详情（深链 #asset=<id>，那份页面自己会读）。
     新开标签页：正在聊的画布不能被顶掉。 */
  function openAsset(id) {
    try { window.open('/asset-manager.html#asset=' + encodeURIComponent(id), '_blank', 'noopener'); }
    catch (e) { status('打不开素材库：' + ((e && e.message) || e)); }
  }
  /* 取消引用 = 把正文里的 token 一起删掉，不留「显示没了、请求还带着」的鬼影。 */
  function dropRef(index) {
    var ref = state.refs[index];
    if (!ref || !el.text) return;
    var value = el.text.value;
    var at = value.indexOf(ref.token);
    if (at >= 0) {
      var after = value.slice(at + ref.token.length);
      el.text.value = value.slice(0, at) + after.replace(/^ +/, '');
      if (el.text.setSelectionRange) {
        var pos = Math.min(at, el.text.value.length);
        el.text.setSelectionRange(pos, pos);
      }
    }
    state.refs.splice(index, 1);
    renderRefs();
    el.text.focus();
  }

  /* 步骤行：一行一个，高度固定，点开才看参数。
     以前每步是一张卡 + 一段 `JSON.stringify(args)`，9 步就能铺满两屏，
     用户真正的诉求是「知道跑到哪了」，不是「读一遍入参」。 */
  var STEP_STATE = { wait: '等待', running: '进行中', done: '已完成', fail: '失败',
    skip: '未执行' };

  function stepStateOf(step) {
    if (step.status === 'done') return 'done';
    if (step.status === 'fail' || step.decision === 'decline') return 'fail';
    if (step.status === 'running') return 'running';
    /* skip 必须有独立终态：以前它落进 `return 'wait'`，界面上显示「等待」，
       而流早就结束了 —— 用户看到的是一张永远不动的卡，比报错更让人无从下手。 */
    if (step.status === 'skip') return 'skip';
    return 'wait';
  }

  /* 把还没执行的步骤落成终态。`declared` 只在「流还没结束」时有意义；
     流一结束它就没有任何东西会来推进它了，留在界面上就是一个假进度。
     `includeRunning` 用于「用户点了停止」：那一步的 Promise 可能永远不 resolve
     （连接已断），留着「进行中」比留着「等待」更让人以为还在跑。 */
  function settleSteps(msg, reason, includeRunning) {
    var hit = 0;
    (msg.steps || []).forEach(function (s) {
      if (s.status !== 'declared' && !(includeRunning && s.status === 'running')) return;
      s.status = 'skip';
      s.brief = reason || s.brief;
      hit += 1;
    });
    return hit;
  }

  function stepHtml(step, key) {
    var label = step.label || LABELS[step.tool] || step.tool || '工具';
    var st = stepStateOf(step);
    var decided = step.decision
      ? ({ accept: '已允许', acceptForSession: '本会话允许', decline: '已拒绝' }[step.decision] || step.decision)
      : '';
    var args = step.args && Object.keys(step.args).length ? JSON.stringify(step.args, null, 2) : '';
    var more = args || decided;
    var head = '<summary class="ga-step-h">'
      + '<i class="ga-dot"></i>'
      + '<span class="ga-name">' + esc(label) + '</span>'
      + (step.brief ? '<span class="ga-brief">' + esc(step.brief) + '</span>' : '')
      + '<span class="ga-st">' + esc(decided || STEP_STATE[st]) + '</span>'
      + '</summary>';
    if (!more) {
      return '<div class="ga-step ' + st + ' no-more" data-k="' + esc(key) + '">' + head + '</div>';
    }
    return '<details class="ga-step ' + st + '" data-k="' + esc(key) + '">' + head
      + '<div class="ga-step-body">'
      + (args ? '<pre class="ga-args">' + esc(args) + '</pre>' : '')
      + '</div></details>';
  }

  /* 整块过程：默认收起成一行（标题就带进度），展开是紧凑的步骤清单。
     收起时也要能看出「跑到哪」——所以标题右侧始终写状态，不写「点击展开」。 */
  function traceHtml(m, mi) {
    var steps = m.steps || [];
    if (!steps.length) return '';
    var live = state.busy && m === state.messages[state.messages.length - 1];
    var done = 0, fail = 0, running = -1;
    steps.forEach(function (s, i) {
      var st = stepStateOf(s);
      if (st === 'done') done += 1;
      else if (st === 'fail') fail += 1;
      else if (st === 'running') running = i;
    });
    var sub = done + '/' + steps.length;
    if (fail) sub += ' · ' + fail + ' 失败';
    else if (live && running < 0) sub += ' · 进行中';
    var open = live || fail ? ' open' : '';
    var body = steps.map(function (s, i) { return stepHtml(s, 'st:' + mi + ':' + i); }).join('');
    return '<details class="ga-trace" data-k="tr:' + mi + '"' + open + '>'
      + '<summary><span class="ga-tr-t">执行过程</span>'
      + '<span class="ga-tr-s">' + esc(sub) + '</span></summary>'
      + '<div class="ga-trace-body">' + body + '</div></details>';
  }
  /* 推理模型的思考过程：默认收起成一行，流式期间展开。纯文本渲染、不过 md ——
     思考内容常带未闭合的符号，走 md 会渲染出怪东西，每帧重跑一遍也是白花的开销。
     data-k 让 renderLast 的「展开态保留」认得它（与执行过程同一套机制）。 */
  function thinkHtml(m, mi) {
    var live = state.busy && m === state.messages[state.messages.length - 1];
    return '<details class="ga-think" data-k="th:' + mi + '"' + (live ? ' open' : '') + '>'
      + '<summary><span class="ga-think-t">思考过程</span></summary>'
      + '<div class="ga-think-body">' + esc(m.thinking || '') + '</div></details>';
  }

  function approvalHtml(msg) {
    var ap = msg.approval;
    if (!ap || ap.decision) return '';
    if (ap.local) {
      /* 画布工具的本地授权卡：删除/大批量整批挂起，只给拒绝/允许一次，
         没有「本会话允许」——授权只覆盖卡上这一批的范围。 */
      var lines = (ap.steps || []).map(function (st) {
        return '<li>' + esc(LABELS[st.tool] || st.tool)
          + (st.brief ? '：' + esc(st.brief) : '') + '</li>';
      }).join('');
      return '<div class="ga-approval"><div class="ga-ap-title">需要你的授权</div>'
        + '<div>助手想执行<b>' + esc(ap.reason || '高风险操作') + '</b>，共 '
        + (ap.steps || []).length + ' 步：</div>'
        + (lines ? '<ul class="ga-ap-list">' + lines + '</ul>' : '')
        + '<div class="ga-ap-btns">'
        + '<button class="ga-btn decline" data-ap="local-decline">拒绝</button>'
        + '<button class="ga-btn" data-ap="local-accept">授权执行这一批</button>'
        + '</div></div>';
    }
    var label = LABELS[ap.tool] || ap.tool || '写操作';
    /* 删除类服务端工具（取消任务等）不给本会话免确认，每次当场授权。 */
    var noSession = ap.risk === 'delete' || ap.tool === 'task_cancel';
    return '<div class="ga-approval"><div class="ga-ap-title">需要你的批准</div>'
      + '<div>助手想执行 <b>' + esc(label) + '</b>：</div>'
      + (ap.args && Object.keys(ap.args).length
        ? '<pre class="ga-args">' + esc(JSON.stringify(ap.args, null, 2)) + '</pre>' : '')
      + '<div class="ga-ap-btns">'
      + '<button class="ga-btn decline" data-ap="decline" data-id="' + esc(ap.requestId) + '">拒绝</button>'
      + '<button class="ga-btn" data-ap="accept" data-id="' + esc(ap.requestId) + '">允许一次</button>'
      + (noSession ? '' : '<button class="ga-btn session" data-ap="acceptForSession" data-id="'
        + esc(ap.requestId) + '">本会话允许</button>')
      + '</div></div>';
  }
  /* 用户消息里的 `@名字` 上色：让人一眼看出「这句里点了谁」，和上面的引用胶囊对上。
     只作用在已经转义过的 HTML 上，加的是 span，不会把模型/用户输入变成标签。 */
  function highlightMentions(html) {
    return String(html).replace(/(^|[\s（(【>])@([^\s@<>，。；：、]{1,40})/g,
      function (_, pre, name) { return pre + '<span class="ga-at">@' + name + '</span>'; });
  }

  /* 确认卡：一次问清「要做什么、按什么规格做」，再做。
     为什么不用三按钮审批那一套：审批只回答「能不能执行」，回答不了「执行哪些」。
     剧本成片这类任务，开跑之后才发现资产勾错、画幅选错，代价是几十个生成任务。 */
  function askHtml(m, mi) {
    var ask = m.ask;
    if (!ask) return '';
    if (ask.done) {
      return '<div class="ga-ask done"><div class="ga-ask-title">' + esc(ask.title || '已确认') + '</div>'
        + '<div class="ga-ask-note">' + esc(ask.picked || '已按你的选择继续。') + '</div></div>';
    }
    var h = '<div class="ga-ask" data-askbox="' + mi + '">'
      + '<div class="ga-ask-title">' + esc(ask.title || '确认一下') + '</div>';
    if (ask.note) h += '<div class="ga-ask-note">' + md(ask.note) + '</div>';
    (ask.groups || []).forEach(function (g) {
      h += '<div class="ga-ask-group"><div class="ga-ask-glabel">' + esc(g.label || g.key || '')
        + '</div><div class="ga-ask-opts">';
      (g.options || []).forEach(function (o, oi) {
        h += '<label class="ga-ask-opt">'
          + '<input type="' + (g.multi ? 'checkbox' : 'radio') + '" name="ga-ask-' + mi + '-' + esc(g.key)
          + '" data-g="' + esc(g.key) + '" data-v="' + esc(o.label || o.value) + '"'
          + (o.checked ? ' checked' : '') + '>'
          + '<span class="ga-ask-ot">' + esc(o.label || o.value) + '</span>'
          + (o.desc ? '<span class="ga-ask-od">' + esc(o.desc) + '</span>' : '')
          + '</label>';
      });
      h += '</div></div>';
    });
    h += '<div class="ga-ask-btns"><button class="ga-btn primary" data-ask="' + mi + '">'
      + esc(ask.submit || '确认，开始') + '</button></div></div>';
    return h;
  }

  /* 把勾选结果拼成一句人话回给助手。
     不发明第二套回传协议：这就是一条普通的用户消息，模型读得懂，
     会话记录里也留得下「当初按什么规格生成的」。 */
  function submitAsk(mi) {
    if (state.busy) return;
    var msg = state.messages[mi];
    if (!msg || !msg.ask || msg.ask.done) return;
    var picked = {};
    var inputs = el.msgs.querySelectorAll('[data-askbox="' + mi + '"] input:checked');
    for (var i = 0; i < inputs.length; i += 1) {
      var g = inputs[i].getAttribute('data-g');
      var v = inputs[i].getAttribute('data-v');
      (picked[g] = picked[g] || []).push(v);
    }
    var lines = ['【已确认的选择】'];
    var summary = [];
    (msg.ask.groups || []).forEach(function (g) {
      var got = picked[g.key];
      if (!got || !got.length) return;
      lines.push((g.label || g.key) + '：' + got.join('、'));
      summary.push(got.join('、'));
    });
    if (lines.length === 1) { status('至少选一项再确认'); return; }
    var text = lines.join('\n');
    msg.ask.done = true;
    msg.ask.picked = summary.join(' · ');
    /* 必须落成一条真实 user 消息进 state.messages 并落盘：以前只直接调 send(text)，
       确认结果只活在那一轮请求里，下一轮工具回喂时 history 里根本没有「用户选了哪 9 项」，
       助手只能靠猜。 */
    state.messages.push({ role: 'user', text: text, attachments: [], refs: [],
      steps: [], time: Date.now() });
    renderMessages(); persistMessages();
    send(text);
  }

  function msgHtml(m, mi) {
    var body = '';
    if (m.role === 'user') {
      body += '<div class="ga-bubble">' +
        (m.text ? highlightMentions(md(m.text)) : '<span class="ga-muted">仅附件</span>') + '</div>';
      body += attachmentsHtml(m.attachments);
    } else {
      if (m.thinking) body += thinkHtml(m, mi);
      var split = splitConclusion(m.text || '');
      var conclusion = m.conclusion || split.conclusion;
      if (conclusion) {
        body += '<div class="ga-final"><div class="ga-final-label">结论</div><div class="ga-final-text">' +
          md(conclusion) + '</div></div>';
      }
      var rest = m.conclusion ? split.body : split.body;
      if (rest && rest.trim()) body += '<div class="ga-bubble">' + md(rest) + '</div>';
      if (!m.text && !(m.steps || []).length && !m.err && !m.stopped && !m.ask) {
        body += '<div class="ga-bubble ga-thinking">正在处理<span class="ga-dots"><i></i><i></i><i></i></span></div>';
      }
      /* 出错单独成卡，不再拼进正文：拼进去会被 persistMessages 写回历史，
         下一轮模型读到自己上一次的报错，还会照着往下接（2026-11-26 改）。 */
      if (m.err) body += errHtml(m);
      if (m.stopped) body += '<div class="ga-stopped">已停止 · 已生成的部分保留在上面</div>';
      /* 提示行只进界面、不进历史（persistMessages 不读 m.hint）：它是给用户看
         「为什么停在这」，不该被下一轮当成助手说过的话回喂给模型。 */
      if (m.hint) {
        body += '<div class="ga-hint">' + esc(m.hint.text || '')
          + (m.hint.act ? '<button class="ga-errbtn primary" type="button" data-err="'
            + esc(m.hint.act) + '">继续跑</button>' : '') + '</div>';
      }
      body += attachmentsHtml(m.attachments);
      body += traceHtml(m, mi);
      if (m.approval) body += approvalHtml(m);
      if (m.ask) body += askHtml(m, mi);
      if (m.setupHint && !m.err) body += setupHintHtml(true);
    }
    var time = m.time ? '<span class="ga-time">' + new Date(m.time).toLocaleTimeString('zh-CN',
      { hour: '2-digit', minute: '2-digit' }) + '</span>' : '';
    return '<div class="ga-msg ' + (m.role === 'user' ? 'user' : 'ai') + '"' +
      (m.anchor ? ' id="gaMsg' + esc(m.anchor) + '"' : '') + '>' + body + time + '</div>';
  }

  /* ------------------------- 出错：说人话 + 给下一步 -------------------------
     上游的报错是写给开发者看的（英文原句 + HTTP 码）。直接塞进气泡，用户只会
     得出「AI 坏了」；真正的原因往往是「这条连接不认这个模型」「Key 过期」
     「余额没了」。所以按「下一步该做什么」分类，原文折进可展开的细节里。 */
  /* hardcode-ok: 上游错误文案 → 下一步动作，是「怎么读这句话」的代码逻辑，
     不是模型 / 工具 / 档位清单；新增一类错误本来就要改这里，没有外部配置源可迁。 */
  var ERR_RULES = [                             // hardcode-ok: 错误分类表
    { k: 'model', acts: ['pick-model', 'pick-agent'],
      title: '模型和这个助手对不上',
      hint: '这个助手连的服务不认当前选的模型。换成它支持的型号，或切到连对的助手，再点重试。',
      re: /supported API model names|model[\s\S]{0,20}not (found|exist)|invalid[\s\S]{0,12}model|no such model|不支持的?模型|模型[\s\S]{0,8}(不存在|无效)/i },
    { k: 'key', acts: ['models'],
      title: 'API Key 无效或没权限',
      hint: '到「设置 → 模型接入」检查这条连接：Key 是否过期、是否填错、这个型号是否在它的权限内。',
      re: /\b40[13]\b|API Key (不对|无效|已失效)|unauthor|invalid[\s\S]{0,12}api.?key|authentication|鉴权|没有这个模型的权限/i },
    { k: 'quota', acts: ['retry', 'pick-model'],
      title: '限流或余额不足',
      hint: '上游这次没接：等几十秒再点重试，或换一个服务商 / 型号。',
      re: /\b429\b|rate.?limit|too many requests|insufficient|quota|余额|限流/i },
    { k: 'context', acts: ['new', 'pick-model'],
      title: '内容超出这个模型的窗口',
      hint: '这一段太长了：新建会话接着说，或换一个上下文更大的模型。',
      re: /context[\s\S]{0,14}(length|window|limit)|maximum context|token[\s\S]{0,10}(limit|exceed)|超出[\s\S]{0,8}(长度|窗口|上限)/i },
    { k: 'net', acts: ['retry', 'models'],
      title: '连不上模型服务',
      hint: '检查「设置 → 模型接入」里的接口地址（要填到 /v1 为止），以及本机网络 / 代理。',
      re: /连不上|请求失败|timed? ?out|超时|ECONNREFUSED|ENOTFOUND|network|fetch failed/i }
  ];
  var ERR_ACTS = { 'retry': '重试', 'models': '去模型接入', 'pick-model': '换模型',
    'pick-agent': '换助手', 'new': '新建会话' };
  function classifyError(text, status) {
    var raw = String(text || '出错了');
    var probe = status ? (status + ' ' + raw) : raw;
    for (var i = 0; i < ERR_RULES.length; i += 1) {
      if (ERR_RULES[i].re.test(probe)) {
        return { kind: ERR_RULES[i].k, title: ERR_RULES[i].title,
          hint: ERR_RULES[i].hint, acts: ERR_RULES[i].acts.slice(), detail: raw };
      }
    }
    return { kind: 'other', title: '这一轮没跑完', acts: ['retry'], detail: raw,
      hint: '可以先点「重试」再发一次；反复失败就把下面的原文发给维护者。' };
  }
  function errHtml(m) {
    var e = m.err || {};
    var acts = (e.acts || []).map(function (k) {
      var primary = (k === 'retry' || k === 'pick-model' || k === 'pick-agent') ? ' primary' : '';
      return '<button class="ga-errbtn' + primary + '" type="button" data-err="' + esc(k) + '">' +
        esc(ERR_ACTS[k] || k) + '</button>';
    }).join('');
    return '<div class="ga-errbox ga-err-' + esc(e.kind || 'other') + '">'
      + '<div class="ga-err-title">' + esc(e.title || '出错了') + '</div>'
      + (e.hint ? '<div class="ga-err-hint">' + esc(e.hint) + '</div>' : '')
      + (e.detail ? '<details class="ga-err-detail"><summary>上游原文</summary><pre>' +
          esc(String(e.detail).slice(0, 600)) + '</pre></details>' : '')
      + (acts ? '<div class="ga-erracts">' + acts + '</div>' : '')
      + '</div>';
  }
  function flashPick(node, tip) {
    if (!node) { status(tip); return; }
    node.focus();
    node.classList.remove('ga-flash');
    void node.offsetWidth;            // 重启动画：连点两次也要看得见
    node.classList.add('ga-flash');
    setTimeout(function () { node.classList.remove('ga-flash'); }, 1600);
    status(tip);
  }
  function doErrAction(k) {
    if (k === 'retry') { retryLast(); return; }
    /* 轮次到上限时的「继续跑」：不当成重发（重发会把整轮从头再做一遍，
       已经执行过的工具会重复改画布），只补一句「继续」，让模型接着往下做。
       预算由 send() 重置（!opts.results 即新的一轮）——不重置的话这里点了也白点。 */
    if (k === 'goon') { if (state.busy) { status('这一轮还没结束'); return; } send('继续'); return; }
    if (k === 'models') { openModelSetup(); return; }
    if (k === 'new') { newThread(); return; }
    if (k === 'pick-model') { flashPick(el.model, '选一个这个助手支持的模型，再点重试'); return; }
    if (k === 'pick-agent') { flashPick(el.agent, '换一个连对了服务的助手，再点重试'); return; }
  }
  /* 重试＝把上一条原样再发一次。空失败气泡（一个字都没出就报错的）先摘掉，
     免得历史里堆一串「没跑完」的卡片；有正文的保留，用户还要回看。 */
  function retryLast() {
    if (state.busy) { status('这一轮还没结束'); return; }
    var last = state.lastSend;
    if (!last) { status('没有可重发的消息'); return; }
    var tail = state.messages[state.messages.length - 1];
    if (tail && tail.err && !String(tail.text || '').trim()) state.messages.pop();
    renderMessages();
    send(last.text, { attachments: last.attachments, refs: last.refs });
  }
  /* 流式期间只换最后一条：全量重建会把整段历史重新 md() 一遍，
     二十轮以后每来一帧卡一下，用户体感就是「越聊越黏」。 */
  function renderLast() {
    if (!el.msgs || !state.messages.length) { renderMessages(); return; }
    var nodes = el.msgs.querySelectorAll('.ga-msg');
    if (nodes.length !== state.messages.length) { renderMessages(); return; }
    var stick = el.msgs.scrollHeight - el.msgs.scrollTop - el.msgs.clientHeight < 140;
    var oldNode = nodes[nodes.length - 1];
    var opened = {};
    var olds = oldNode.querySelectorAll('details[data-k]');
    for (var i = 0; i < olds.length; i += 1) {
      if (olds[i].open) opened[olds[i].getAttribute('data-k')] = 1;
    }
    var box = document.createElement('div');
    box.innerHTML = msgHtml(state.messages[state.messages.length - 1], state.messages.length - 1);
    var fresh = box.firstChild;
    if (!fresh) { renderMessages(); return; }
    oldNode.replaceWith(fresh);
    var news = fresh.querySelectorAll('details[data-k]');
    for (var j = 0; j < news.length; j += 1) {
      if (opened[news[j].getAttribute('data-k')]) news[j].open = true;
    }
    if (stick) el.msgs.scrollTop = el.msgs.scrollHeight;
  }
  /* 没配助手时要告诉用户「去哪儿配」，不是甩一句 HTTP 400。两个入口都指向
     已有配置界面：助手在画布面板的齿轮里，模型目录在设置 → 模型接入。
     非画布页没有画布助手配置弹窗，就只给模型入口并说明要去画布页建助手——
     不在这里造第二套配置界面。 */
  function setupHintHtml(compact) {
    var path = state.untested
      ? '有 ' + state.untested + ' 个助手还没测通。到「设置 → AI 助手」点「测试」，成功后才会出现在这里。'
      : '到「设置 → AI 助手」选一家 LLM 厂商，填 Key、拉取模型并测试；测通后才会在对话里可用。';
    var btns = '<button class="ga-setup-btn primary" type="button" data-ga="setup-agent">配置 AI 助手</button>';
    return '<div class="ga-setup-card' + (compact ? ' compact' : '') + '">'
      + '<div class="ga-setup-title">' + (state.untested ? '助手还没测通' : '还没有配置可用的 AI 助手') + '</div>'
      + '<div class="ga-setup-note">' + esc(path) + '</div>'
      + '<div class="ga-setup-btns">' + btns + '</div></div>';
  }
  function renderSetup() {
    if (!el.setup) return;
    el.setup.hidden = !!state.hasAgent;
    if (state.hasAgent) { el.setup.dataset.rendered = ''; return; }
    /* 流式期间 renderMessages 每帧都会来：别反复重建按钮，免得点下去那一刻 DOM 被换掉。 */
    if (el.setup.dataset.rendered) return;
    el.setup.innerHTML = setupHintHtml(false);
    el.setup.dataset.rendered = '1';
  }
  function openAgentSetup() {
    /* LLM 厂商在「设置 → AI 助手」里选，不再先去「模型接入」绕一圈。 */
    var s = window.__settingsModal;
    if (s && typeof s.open === 'function') { s.open('pipelines'); return; }
    var a = window.__agent;
    if (a && typeof a.openConfig === 'function') { a.openConfig(); return; }
    location.href = '/settings?tab=pipelines';
  }
  function openModelSetup() {
    var s = window.__settingsModal;
    if (s && typeof s.open === 'function') { s.open('models'); return; }
    location.href = '/settings?tab=models';
  }
  /* 自动打开配置入口。force=true 用于用户明确发了消息却因没配置失败——
     这时再弹一次不算打扰；平时每页只弹一次。 */
  function autoOpenSetup(force) {
    if (state.hasAgent || (state.autoSetupDone && !force)) return;
    state.autoSetupDone = true;
    openAgentSetup();
    status('已打开 AI 助手配置，测通后再发消息');
  }
  function renderMessages() {
    if (!el.msgs) return;
    renderSetup();
    var stick = el.msgs.scrollHeight - el.msgs.scrollTop - el.msgs.clientHeight < 140;
    /* 整块重建会把 details 的展开状态冲掉：用户点开某个步骤想看参数，下一条
       事件到达又全部合上，只能再点一次。渲染前按 data-k 记下开着的，渲染后还原。 */
    var opened = {};
    var olds = el.msgs.querySelectorAll('details[data-k]');
    for (var i = 0; i < olds.length; i += 1) {
      if (olds[i].open) opened[olds[i].getAttribute('data-k')] = 1;
    }
    if (!state.messages.length) {
      el.msgs.innerHTML = '<div class="ga-empty"><b>有什么可以帮你？</b><br>'
        + '改画布、查任务、跑体检 —— 写操作会先问你确认范围。<br>'
        + '打 @ 可以直接点名画布节点或素材库里的素材。<br>'
        + '图片、音频、视频、文件也能直接拖进来。</div>';
    } else {
      el.msgs.innerHTML = state.messages.map(msgHtml).join('');
    }
    var news = el.msgs.querySelectorAll('details[data-k]');
    for (var j = 0; j < news.length; j += 1) {
      var key = news[j].getAttribute('data-k');
      if (opened[key] && !news[j].open) news[j].open = true;
    }
    if (stick) el.msgs.scrollTop = el.msgs.scrollHeight;
  }
  function renderDraft() {
    if (!el.attachments) return;
    el.attachments.innerHTML = attachmentsHtml(state.attachments, true);
    el.attachments.hidden = !state.attachments.length;
  }
  /* 助手下拉：列出这台机器上所有可用助手，标出各自关联了几个模型。
     只有一个助手时下拉 disabled（没什么可换的），但仍要显示名字——用户至少
     知道自己现在在跟谁说话，而不是靠模型名反推。 */
  function renderAgents() {
    if (!el.agent) return;
    var list = state.agents || [];
    if (!list.length) {
      el.agent.innerHTML = '<option value="">（还没有可用助手）</option>';
      el.agent.disabled = true;
      return;
    }
    el.agent.disabled = list.length < 2;
    el.agent.innerHTML = list.map(function (a) {
      var n = String(a.name || a.id || '');
      var cnt = (a.model_options || []).length;
      /* 进程型接法（本机 CLI）不声明模型，但有自己的默认档：服务端会回
         model_default_label，别一律写成「未关联模型」。 */
      return '<option value="' + esc(a.id) + '">' + esc(n) +
        (cnt ? ' · ' + cnt + ' 个模型'
          : ' · ' + esc(a.model_default_label || '未关联模型')) + '</option>';
    }).join('');
    if (state.agentId) el.agent.value = state.agentId;
  }

  /* 换助手：绑定 → 重载模型清单 → 重载这个助手在本地 scope 的会话。
     不静默吞掉失败：换人失败还留着旧助手，下拉得弹回去，否则界面说 A、
     请求发 B，就是 4.60 那类 400 的翻版。 */
  function switchAgent(id) {
    if (!id || id === state.agentId || !state.hasAgent) { renderAgents(); return; }
    if (state.busy) {
      status('这一轮还没结束：等它跑完，或先点「停止」');
      renderAgents();
      return;
    }
    var prev = state.agentId;
    state.agentId = id;
    state.messages = []; state.threads = []; state.threadId = ''; state.hops = 0;
    /* 模型是上一个助手的偏好，换人就退回「自动」；留着会在新助手的清单里
       静默失效（applyModels 本来也会清，这里提前清是为了不闪一下旧值）。 */
    state.model = '';
    applyModels(); renderAgents(); renderThreads(); renderMessages();
    status('正在切到 ' + id + '…');
    fetch(API + '/agents/bind', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ canvas_id: state.scope, agent_id: id })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) {
        if (!r.ok) throw new Error((b && b.detail) || ('HTTP ' + r.status));
        return b;
      });
    }).then(function () {
      return loadThreads(true);
    }).then(function () {
      var a = (state.agents || []).filter(function (x) { return x.id === id; })[0] || {};
      var cnt = (a.model_options || []).length;
      status('已切到「' + (a.name || id) + '」' + (cnt ? '，' + cnt + ' 个模型可选' : '，还没关联模型'));
      savePrefs();
      /* 换助手同样换 warm key（agent_id 在签名里），补一次预热避免冷启动首轮。 */
      prewarm();
    }).catch(function (e) {
      state.agentId = prev;
      applyModels(); renderAgents();
      status('切换助手失败：' + ((e && e.message) || e));
    });
  }

  function renderThreads() {
    if (!el.thread) return;
    var html = state.threads.map(function (t) {
      return '<option value="' + esc(t.id) + '"' + (t.id === state.threadId ? ' selected' : '') + '>' +
        esc(t.title || '新会话') + (t.count ? ' · ' + t.count : '') + '</option>';
    }).join('');
    if (!html) html = '<option value="">新会话</option>';
    el.thread.innerHTML = html;
    if (el.scope) el.scope.textContent = state.scope === GLOBAL_SCOPE ? '全局会话' : '画布会话';
  }
  function highlight(s, q) {
    var out = esc(s);
    if (!q) return out;
    try {
      return out.replace(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
        function (hit) { return '<mark>' + hit + '</mark>'; });
    } catch (e) { return out; }
  }
  function renderSearch() {
    if (!el.searchResults) return;
    var q = state.search.trim();
    if (!q) { el.searchResults.innerHTML = '<div class="ga-hint">输入关键词，搜全部画布的会话正文与附件名。</div>'; return; }
    if (!state.searchResults) { el.searchResults.innerHTML = '<div class="ga-hint">搜索中…</div>'; return; }
    var items = state.searchResults.items || [];
    if (!items.length) { el.searchResults.innerHTML = '<div class="ga-hint">没有找到相关消息。</div>'; return; }
    el.searchResults.innerHTML = '<div class="ga-search-count">找到 ' + state.searchResults.total + ' 条，显示前 ' + items.length + ' 条</div>' +
      items.map(function (it, i) {
        return '<button class="ga-hit" type="button" data-hit="' + i + '"><b>' + esc(it.title) + '</b>' +
          '<span class="ga-hit-meta">' + (it.role === 'user' ? '我' : '助手') + ' · ' +
          (it.canvas_id === GLOBAL_SCOPE ? '全局' : '画布') + '</span>' +
          '<span class="ga-hit-text">' + highlight(it.snippet, q) + '</span></button>';
      }).join('');
  }
  function status(text) { if (el.status) el.status.textContent = text || ''; }

  // ------------------------------ 会话线程 ------------------------------
  function refreshAgentState() {
    state.scope = currentCanvasId() || GLOBAL_SCOPE;
    return fetch(API + '/agents/state?canvas_id=' + encodeURIComponent(state.scope))
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (data) {
        var all = (data.agents || []).filter(function (a) { return a && a.id; });
        /* 没测通的不进对话：设置里还能看到并点「测试」，避免用户对着一个
           注定 401 的下拉反复重试。之前测通、最近一次失败仍保留，带失败态提示。
           网页版（`<站点>-web`）不进任务台的助手下拉：2026-12-05 拍板，网页账号
           禁不起助手高频调用（会封号），web 模型只在提示词框的扩写 / 润色里可选。
           过滤只有这一处，与 canvas-agent.js 的 panelAgents 同口径。 */
        var agents = all.filter(function (a) {
          if (String(a.type || '').slice(-4) === '-web') return false;
          return !!a.tested_at && a.last_test_ok !== false;
        });
        state.untested = all.length - agents.length;
        state.agents = agents;
        state.hasAgent = agents.length > 0;
        var bound = String(data.agent_id || '');
        var boundOk = agents.some(function (a) { return a.id === bound; });
        state.agentId = boundOk ? bound : String((agents[0] && agents[0].id) || '');
        applyModels();
        renderAgents();
        renderSetup();
        return state.hasAgent;
      });
  }

  // 模态简写：与接入页的「领域」一一对应，下拉里只放单字，不然一行撑不下。
  var MODALITY_SHORT = { text: '文', image: '图', video: '视', audio: '音' };

  function modelLabel(m) {
    var tags = ((m && m.domains) || []).map(function (k) { return MODALITY_SHORT[k] || ''; })
      .filter(Boolean).join('');
    var name = String((m && m.name) || '');
    var label = String((m && m.label) || '');
    var head = label && label !== name ? name + '（' + label + '）' : name;
    return head + (tags ? ' · ' + tags : '');
  }

  /* 换助手就换它的模型清单；上次选的那个不在清单里就退回「自动」。
     空清单要给一句话，不然用户只看到一个灰下拉，不知道去哪儿配。 */
  function applyModels() {
    var hit = (state.agents || []).filter(function (a) { return a.id === state.agentId; })[0]
      || (state.agents || [])[0] || {};
    state.models = hit.model_options || [];
    /* 进程型接法（本机 CLI）不声明模型，模型由它自己挑默认档：服务端给了
       model_default_label 就照它显示，别让用户看到「没有可用模型」这种假空态。 */
    state.modelDefault = hit.model_default_label || '';
    var names = state.models.map(function (m) { return String(m.name || ''); });
    if (state.model && names.indexOf(state.model) < 0) state.model = '';
    renderModels();
  }

  /* 第一项是「自动」：空字符串交给后端按助手配置取默认模型——带图时它还会
     自动切到能看图的型号（见 agent_vision.pick_model）。用户明确选了哪个，
     就按哪个发，不再替他换。标题里写出默认是谁，免得「自动」变成一个黑盒。 */
  function renderModels() {
    if (!el.model) return;
    var rows = state.models || [];
    el.model.disabled = !rows.length;
    if (!rows.length) {
      /* 有自己的默认档（本机 CLI 这类）就不是「没配」：给一句实话，别指去拉模型。 */
      if (state.modelDefault) {
        el.model.disabled = false;
        el.model.innerHTML = '<option value="">自动 · ' + esc(state.modelDefault) + '</option>';
        return;
      }
      el.model.innerHTML = '<option value="">（没有可用模型：到 设置 → AI 助手 拉取并测通）</option>';
      return;
    }
    /* 「自动」写的是「不选时用哪个」：有默认档的接法（本机 CLI）就照它写，
       没有默认档的接口型才退回清单第一项。 */
    var head = '<option value="">自动 · ' + esc(state.modelDefault || modelLabel(rows[0])) + '</option>';
    el.model.innerHTML = head + rows.map(function (m) {
      return '<option value="' + esc(m.name) + '">' + esc(modelLabel(m)) + '</option>';
    }).join('');
    el.model.value = state.model || '';
  }
  var HOME_HANDOFF_KEY = 'tingyin.homeHandoff.v1';
  function consumeHomeHandoff() {
    try {
      var raw = sessionStorage.getItem(HOME_HANDOFF_KEY);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (!data || !data.prompt) { sessionStorage.removeItem(HOME_HANDOFF_KEY); return; }
      var cid = currentCanvasId();
      if (!cid || (data.canvasId && data.canvasId !== cid)) return;
      if (data.ts && Date.now() - Number(data.ts) > 120000) {
        sessionStorage.removeItem(HOME_HANDOFF_KEY);
        return;
      }
      sessionStorage.removeItem(HOME_HANDOFF_KEY);
      if (typeof data.requireConfirm === 'boolean') {
        // 首页的授权只用于本页，窗口移动或尺寸变化也不能把临时权限写进全局设置。
        state.savedMode = state.mode;
        state.mode = data.requireConfirm ? 'request' : 'automatic';
        syncPrefsUI();
      }
      var usable = !data.agentId || state.agents.some(function (a) {
        return a.id === data.agentId && a.supported !== false;
      });
      if (data.agentId && usable) {
        state.agentId = data.agentId;
        state.model = data.model || '';
        applyModels();
        renderAgents();
      }
      if (!state.open) toggle(true, true);
      state.attachments = Array.isArray(data.attachments) ? data.attachments.slice() : [];
      state.refs = (Array.isArray(data.skills) ? data.skills : []).filter(function (s) {
        return s && s.pack && s.path;
      }).map(function (s) {
        return { kind: 'skill', id: s.pack + '/' + s.path, pack: s.pack, path: s.path,
          name: s.name || s.path, token: '/' + s.pack + '/' + (s.name || s.path) };
      });
      var draft = state.refs.map(function (r) { return r.token + '\n'; }).join('') + String(data.prompt);
      el.text.value = draft;
      renderRefs();
      renderDraft();
      if (!usable || !state.hasAgent || (data.model && state.model !== data.model)) {
        status('原助手或模型已不可用，请重新选择后发送');
        return;
      }
      var tries = 0;
      var fire = function () {
        if (!state.open || state.busy || el.text.value !== draft || currentCanvasId() !== cid ||
            (data.agentId && data.agentId !== state.agentId) || (data.model || '') !== state.model) return;
        var canvas = window.__h3 && window.__h3.state && window.__h3.state.canvas;
        if (canvas && canvas.id === cid && window.__cagent && window.__cagent.runTool) {
          submit();
          return;
        }
        if (++tries >= 100) { status('画布尚未就绪，加载完成后请手动发送'); return; }
        setTimeout(fire, 150);
      };
      fire();
    } catch (e) { status('首页任务载入失败，请返回首页重新发起'); }
  }
  function initSession() {
    return refreshAgentState()
      .then(function () {
        return loadThreads(true);
      })
      .then(function () { consumeHomeHandoff(); })
      .catch(function () { status('会话列表加载失败，仍可继续对话'); });
  }
  function loadThreads(loadCurrent) {
    if (!state.agentId) { renderThreads(); return Promise.resolve(null); }
    return fetch(API + '/agents/threads?canvas_id=' + encodeURIComponent(state.scope) +
      '&agent_id=' + encodeURIComponent(state.agentId))
      .then(function (r) { return r.json(); })
      .then(function (box) {
        state.threads = box.threads || [];
        state.threadId = box.current || (state.threads[0] && state.threads[0].id) || '';
        renderThreads();
        if (loadCurrent && state.threadId) return loadThread(state.threadId);
        return null;
      })
      .catch(function () { status('会话列表加载失败'); return null; });
  }
  function rowFromServer(row) {
    var text = String(row.text || row.content || '');
    // 老会话只存了带附件摘要的 content；展示时把那段机器说明拿掉。
    text = text.replace(/【用户本次上传的附件】[\s\S]*?(?=\n\n|$)/, '').trim() || String(row.content || '');
    /* 已经被旧版本写进 content 的轨迹块：读回来就摘掉，别让历史会话一直显示它。 */
    text = scrub(text);
    return { role: row.role, text: text, attachments: row.attachments || [],
      conclusion: row.conclusion || '', steps: row.steps || [], ask: row.ask || null,
      time: row.time || 0, refs: row.refs || [], thinking: String(row.thinking || '') };
  }
  function loadThread(tid) {
    if (!tid || !state.agentId) return Promise.resolve(null);
    return fetch(API + '/agents/threads/messages?canvas_id=' + encodeURIComponent(state.scope) +
      '&agent_id=' + encodeURIComponent(state.agentId) + '&thread_id=' + encodeURIComponent(tid))
      .then(function (r) { return r.json(); })
      .then(function (box) {
        state.threadId = tid;
        state.messages = (box.messages || []).map(rowFromServer);
        state.hops = 0;
        renderThreads(); renderMessages();
        return box;
      })
      .catch(function () { status('会话消息加载失败'); return null; });
  }
  function newThread() {
    if (!state.agentId) { status('助手还没准备好'); return; }
    fetch(API + '/agents/threads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ canvas_id: state.scope, agent_id: state.agentId, title: '新会话' })
    }).then(function (r) { return r.json(); }).then(function (box) {
      state.threadId = box.current || '';
      state.messages = [];
      renderThreads(); renderMessages(); status('已新建会话');
    }).catch(function () { status('新建会话失败'); });
  }
  function serializeMessages() {
    return state.messages.filter(function (m) {
      return (m.role === 'user' || m.role === 'assistant') &&
        ((m.text && m.text.trim()) || (m.attachments && m.attachments.length) || m.ask);
    }).map(function (m) {
      /* content 是回喂/落盘用的正文：**不带轨迹**（withTrace=false）。
         轨迹只在发请求那一刻拼进 history，带进落盘就会显示在对话里。 */
      return { role: m.role, text: m.text || '', content: historyText(m, false),
        attachments: m.attachments || [], refs: m.refs || [], conclusion: m.conclusion || '',
        /* thinking 单独存：回看用。回喂模型走 historyText(m)，那里只有正文，
           推理过程不会跟着下一轮发出去。 */
        thinking: m.thinking || '',
        steps: (m.steps || []).slice(-20), ask: m.ask || null, time: m.time || 0 };
    });
  }
  function persistMessages() {
    /* 空 threadId 也要发：首次会话后端保存时会顺手建一条线程并把 id 交回来
       （见 save_messages / current_id）。以前这里直接 return，等于「第一次
       开口的话不落盘」—— 只要列表接口不再预建空线程，这个分支就必须补上。 */
    if (!state.agentId) return;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(function () {
      var rows = serializeMessages();
      fetch(API + '/agents/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvas_id: state.scope, agent_id: state.agentId,
          thread_id: state.threadId, messages: rows })
      }).then(function (r) { return r.json(); }).then(function (box) {
        if (!state.threadId && box && box.thread_id) state.threadId = box.thread_id;
        state.threads.forEach(function (t) {
          if (t.id === state.threadId) { t.count = rows.length; t.title = rows.length && rows[0].text ?
            rows[0].text.slice(0, 24) : t.title; }
        });
        renderThreads();
      }).catch(function () { /* 保存失败不打断对话 */ });
    }, 200);
  }
  /* 非画布页（如 /studio）新建画布后，把当前会话原样搬到新画布并带着交接指令跳过去，
     切到 /h3/<id> 后分镜台挂好画布内核即自动续跑，不丢前文也不用手动点界面。 */
  function handoffToCanvas(canvasId, title) {
    var cid = String(canvasId || '').trim();
    if (!cid) return;
    var label = String(title || '画布').trim();
    status('已建好画布「' + label + '」，正在进入分镜台继续…');
    var rows = serializeMessages();
    var jobs = [];
    if (state.agentId) {
      jobs.push(fetch(API + '/agents/bind', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvas_id: cid, agent_id: state.agentId })
      }).catch(function () {}));
      if (rows.length) {
        jobs.push(fetch(API + '/agents/session', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ canvas_id: cid, agent_id: state.agentId,
            thread_id: '', messages: rows })
        }).catch(function () {}));
      }
    }
    Promise.all(jobs).then(function () {
      try {
        sessionStorage.setItem(HOME_HANDOFF_KEY, JSON.stringify({
          canvasId: cid, kind: 'agent',
          prompt: '新画布「' + label + '」已建好并打开，请直接按刚才已确认的规格继续执行下一步。',
          agentId: state.agentId || '', model: state.model || '',
          ts: Date.now()
        }));
      } catch (e) { /* 隐私模式忽略 */ }
      location.href = '/h3/' + encodeURIComponent(cid);
    });
  }
  function doSearch(q) {
    state.search = q || '';
    if (!state.search.trim()) { state.searchResults = null; renderSearch(); return; }
    fetch(API + '/agents/threads/search?q=' + encodeURIComponent(state.search.trim()) + '&limit=40')
      .then(function (r) { return r.json(); })
      .then(function (box) { state.searchResults = box; renderSearch(); })
      .catch(function () { status('搜索失败'); });
  }
  function openHit(index) {
    var hit = state.searchResults && (state.searchResults.items || [])[index];
    if (!hit) return;
    state.searchOpen = false;
    if (el.searchBox) el.searchBox.hidden = true;
    var box = { agent_id: hit.agent_id || state.agentId };
    state.scope = hit.canvas_id;
    state.agentId = box.agent_id;
    loadThreads(false).then(function () {
      return loadThread(hit.thread_id);
    }).then(function () {
      setTimeout(function () {
        var target = document.getElementById('gaMsg' + hit.index);
        if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        else if (el.msgs) el.msgs.scrollTop = el.msgs.scrollHeight;
      }, 60);
    });
  }

  // ------------------------------ 工具执行 ------------------------------
  /* 机检不碰画布：在设置页、资产库这些没有画布的页面也该能用，
     所以它不走 __cagent，直接打接口。 */
  function lintH3(args) {
    var a = args || {};
    var body = { text: String(a.text || '') };
    if (!body.text.trim()) return Promise.resolve({ ok: false, summary: 'text 必填' });
    if (a.duration != null && a.duration !== '') body.duration = Number(a.duration);
    if (a.aspect) body.aspect = String(a.aspect);
    return fetch(API + '/h3/lint', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { r: r, d: d }; });
    }).then(function (x) {
      if (!x.r.ok) throw new Error((x.d && x.d.detail) || ('请求失败 ' + x.r.status));
      var d = x.d || {};
      return { ok: d.ok !== false, summary: d.headline || '机检完成', data: d };
    }).catch(function (e) {
      return { ok: false, summary: '机检失败：' + ((e && e.message) || e) };
    });
  }

  /* 自诊断只查服务端状态，不该依赖「当前页面有没有画布」：全局助手在任务台、
     设置页也要能问「队列积压了吗 / 有没有失败任务」。画布页的 runTool 走同一个
     /api/agents/syscheck 接口，这里直连只是补上非画布页缺的那条腿。 */
  function sysCheck(args) {
    var a = args || {};
    var lim = Math.min(10, Math.max(1, Number(a.limit) || 3));
    return fetch(API + '/agents/syscheck?limit=' + lim).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { r: r, d: d }; });
    }).then(function (x) {
      if (!x.r.ok) throw new Error((x.d && x.d.detail) || ('请求失败 ' + x.r.status));
      var problems = (x.d.problems || []);
      var headline = problems.length
        ? '发现 ' + problems.length + ' 个问题：' + problems.slice(0, 3).map(function (p) {
          return p.problem;
        }).join('；')
        : '执行端正常，最近没有失败任务';
      return { ok: true, summary: headline, data: x.d };
    }).catch(function (e) {
      return { ok: false, summary: '体检失败：' + ((e && e.message) || e) };
    });
  }

  /* 技能包只读接口不碰画布：非画布页（如 /studio）在文本协议下也必须能直接读到原文。 */
  function skillFiles(args) {
    var pack = String((args && args.pack) || '').trim();
    if (!pack) return Promise.resolve({ ok: false, summary: 'pack 必填（技能包 id）' });
    return fetch(API + '/prompt-skills/packs/' + encodeURIComponent(pack) + '/files')
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) { return { r: r, d: d }; });
      }).then(function (x) {
        if (!x.r.ok) throw new Error((x.d && x.d.detail) || ('请求失败 ' + x.r.status));
        var rows = (x.d && x.d.files) || [];
        return { ok: true, summary: '共 ' + (x.d.total || rows.length) + ' 个文件',
          data: { pack: pack, total: x.d.total || rows.length, files: rows.slice(0, 200) } };
      }).catch(function (e) {
        return { ok: false, summary: '列技能包文件失败：' + ((e && e.message) || e) };
      });
  }

  function skillRead(args) {
    var a = args || {};
    var pack = String(a.pack || '').trim();
    var path = String(a.path || '').trim();
    if (!pack || !path) return Promise.resolve({ ok: false, summary: 'pack 与 path 必填' });
    var body = { path: path };
    if (a.cursor) body.cursor = String(a.cursor);
    if (a.limit) body.limit = Number(a.limit);
    return fetch(API + '/prompt-skills/packs/' + encodeURIComponent(pack) + '/read', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { r: r, d: d }; });
    }).then(function (x) {
      if (!x.r.ok) throw new Error((x.d && x.d.detail) || ('请求失败 ' + x.r.status));
      var d = x.d || {};
      var text = String(d.content || '');
      return { ok: true,
        summary: (d.offset || 0) + '–' + ((d.offset || 0) + text.length) + ' / ' + (d.chars || 0) + ' 字'
          + (d.complete ? '（已读完）' : '（还有后续页，带 next_cursor 接着读）'),
        data: { pack: pack, path: d.path || path, content: text,
          next_cursor: d.next_cursor || '', complete: !!d.complete } };
    }).catch(function (e) {
      return { ok: false, summary: '读技能包失败：' + ((e && e.message) || e) };
    });
  }

  /* 新建画布不依赖当前页是否有画布：在 /studio 等非画布页创建后，
     由 finish() 带着当前对话自动切进 /h3/<id> 继续建节点与生成。 */
  function createCanvas(args) {
    var a = args || {};
    var title = String(a.title || a.name || '画布').trim() || '画布';
    var body = { title: title, kind: 'h3' };
    if (a.project) body.project = String(a.project);
    return fetch(API + '/canvases', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { r: r, d: d }; });
    }).then(function (x) {
      if (!x.r.ok) throw new Error((x.d && x.d.detail) || ('请求失败 ' + x.r.status));
      var c = (x.d && x.d.canvas) || {};
      if (!c.id) throw new Error('未能创建新画布');
      var url = '/h3/' + encodeURIComponent(c.id);
      return { ok: true, summary: '已新建画布「' + (c.title || title) + '」',
        data: { canvas_id: c.id, title: c.title || title, url: url, handoff: !currentCanvasId() } };
    }).catch(function (e) {
      return { ok: false, summary: '新建画布失败：' + ((e && e.message) || e) };
    });
  }

  function execCanvasTool(name, args) {
    if (name === 'h3.lint') {
      if (!capAllowed(name)) return Promise.resolve({ ok: false, summary: '这类操作没在能力勾选里打开' });
      return lintH3(args);
    }
    if (name === 'sys.check') {
      if (!capAllowed(name)) return Promise.resolve({ ok: false, summary: '这类操作没在能力勾选里打开' });
      return sysCheck(args);
    }
    if (name === 'skill.files') {
      if (!capAllowed(name)) return Promise.resolve({ ok: false, summary: '这类操作没在能力勾选里打开' });
      return skillFiles(args);
    }
    if (name === 'skill.read') {
      if (!capAllowed(name)) return Promise.resolve({ ok: false, summary: '这类操作没在能力勾选里打开' });
      return skillRead(args);
    }
    if (name === 'canvas.create') {
      if (!capAllowed(name)) return Promise.resolve({ ok: false, summary: '这类操作没在能力勾选里打开' });
      return createCanvas(args);
    }
    var cg = window.__cagent;
    if (!cg || !cg.runTool) return Promise.resolve({ ok: false, summary: '当前页面没有画布，无法执行画布工具（可先调用 canvas.create 新建并进入画布）' });
    if (!capAllowed(name)) return Promise.resolve({ ok: false, summary: '这类操作没在能力勾选里打开' });
    /* `runTool` 是 async：它里面 throw 会变成**被拒绝的 Promise**，外层 try/catch
       抓不到。以前只挂了 `.then`，于是一个「找不到节点」就能让整条工具链停在
       「进行中」——不报错、不继续、也不结束（2026-11-23 现场：助手把新节点的 id
       猜成「<新节点id>」，连线那一步抛错，界面挂死十分钟）。失败必须变成结果。 */
    return Promise.resolve(cg.runTool(name, args || {})).then(function (r) {
      return { ok: r && r.ok !== false, summary: (r && (r.summary || r.title)) || '', data: r };
    }).catch(function (e) {
      return { ok: false, summary: '执行失败：' + ((e && e.message) || e), data: null };
    });
  }

  // ------------------------------ 发送 ------------------------------
  function findAgent() {
    /* 面板里已经定下了用哪个助手（模型下拉列的就是它的模型清单），发请求必须点名
       同一个：后端 `_pick_agent` 只认 agent_id / canvas_id 绑定，全局页没有画布，
       它只能退到「第一个可用助手」。两边一旦不是同一个，就会出现「下拉里选的是
       B 的模型、请求打到 A 的地址」，必然 400（实测：选 glm-5.3-flash 被发到
       DeepSeek，回 `supported API model names are deepseek-*`）。
       state.agentId 来自 `/api/agents/state`，是服务端当前绑定，不是 window.__agent
       那种会过期的前端缓存。 */
    return state.agentId || '';
  }
  /* 上游把安全判定块（<ds_safety>…</ds_safety>）混在正文里发过来：原样显示会变成
     「结论」里的一段乱码，回喂模型还会让它照着模仿（2026-12-13 现场）。流式、落盘、
     回喂三处都过这一遍。 */
  var SAFETY_BLOCK = /<[a-z_]*safety>[\s\S]*?(?:<\/[a-z_]*safety>|$)/gi;
  /* 轨迹块是给模型看的机器说明，绝不能出现在正文里：有一个版本把它一起落盘了，
     读回会话时正文就多出这一段（2026-12-13 现场）。清洗时顺手摘掉。 */
  var TRACE_BLOCK = /【这一轮你已经执行过的工具[^\n]*】\n?(?:[ \t]*\d+\.[^\n]*\n?)*/g;
  function scrub(text) {
    return String(text == null ? '' : text).replace(SAFETY_BLOCK, '').replace(TRACE_BLOCK, '')
      .replace(/\n{3,}/g, '\n\n').trim();
  }
  function compact(value, limit) {
    if (value == null || value === '') return '';
    var text;
    try { text = JSON.stringify(value); } catch (e) { text = String(value); }
    limit = limit || 600;
    return text.length > limit ? text.slice(0, limit) + '…已截断' : text;
  }
  /* 一轮里已经跑过的工具（入参 + 结果摘要）必须跟着历史回喂。
     以前只回喂正文，模型下一轮看不到自己读过什么，于是反复重读、反复说
     「上一轮结果没回来」——整段空转就是这么来的。 */
  var TRACE_MESSAGES = 8;      // 只给最近几条带轨迹，再早的正文够了
  var TRACE_CHARS = 1200;      // 单条消息的轨迹总长上限
  var TRACE_STEP_CHARS = 320;  // 单步结果摘要上限
  function traceText(m) {
    var steps = (m.steps || []).filter(function (s) {
      return s && s.tool && (s.status === 'done' || s.status === 'fail');
    });
    if (!steps.length) return '';
    var lines = [];
    var used = 0;
    steps.forEach(function (s, i) {
      if (used > TRACE_CHARS) return;
      var bits = [(i + 1) + '. ' + s.tool + ' · ' + (s.status === 'fail' ? '失败' : '成功')];
      if (s.args) bits.push('入参 ' + String(s.args).slice(0, 160));
      if (s.brief) bits.push(String(s.brief).slice(0, 120));
      if (s.result) bits.push('数据 ' + String(s.result).slice(0, TRACE_STEP_CHARS));
      /* 入参和结果都没存下来（老会话读回来的）：不能装作「已经读过」。
         2026-12-13 现场就是这么卡住的 —— 模型把「读另一个节点」当成重读，直接收尾。 */
      if (!s.args && !s.result) {
        bits.push('（入参与结果没存下来，不确定当时读的是哪个：要确认就照常再读一次）');
      }
      var line = bits.join('｜');
      used += line.length;
      lines.push(line);
    });
    return '【这一轮你已经执行过的工具（结果仍在上下文里；同一个工具 + 同一个入参不要重读，' +
      '要读别的对象照常调用）】\n' + lines.join('\n');
  }
  function askTraceText(m) {
    if (!m || !m.ask) return '';
    var title = String(m.ask.title || '确认卡').slice(0, 60);
    if (m.ask.done) {
      return '【已发出的确认卡】' + title + '（用户已确认：' + String(m.ask.picked || '').slice(0, 240) + '）';
    }
    return '【已发出的确认卡】' + title + '（等待用户确认，不要重复发同一张确认卡）';
  }
  function historyText(m, withTrace) {
    var base = scrub(m.text);
    var blocks = [mentionSummary(m.refs), attachmentSummary(m.attachments),
      withTrace === false ? '' : traceText(m),
      withTrace === false ? '' : askTraceText(m)].filter(Boolean);
    if (!blocks.length) return base;
    var tail = blocks.join('\n');
    return base ? base + '\n\n' + tail : tail;
  }
  function send(text, opts) {
    opts = opts || {};
    /* 已经确认一个助手都没有，就别再发一趟注定 400 的请求：
       直接把「怎么配」摆到用户眼前。工具结果续发（opts.results）不算新对话，放行。 */
    if (!opts.results && !state.hasAgent) {
      /* 状态可能已经过期：用户刚在自动弹出的配置里建好助手就回来发消息。
         先重读一次，别把他又一次推进配置弹窗。 */
      refreshAgentState().then(function (has) {
        if (has) { send(text, opts); return; }
        var hint = { role: 'assistant', text: '', steps: [], setupHint: true, time: Date.now() };
        state.messages.push(hint);
        finish(hint);
        autoOpenSetup(true);
        status('先配置 AI 助手，再发消息');
      }).catch(function () { status('没能读到助手配置，请重试'); });
      return;
    }
    var msg = { role: 'assistant', text: '', steps: [], approval: null, time: Date.now() };
    state.messages.push(msg);
    if (!opts.results) {
      /* 工具预算按「用户这一轮」算：凡是自动喂回来的工具结果都不重置，其余
         （新消息 / 错误卡上的重试 / 轮次到顶的「继续跑」）都算新的一轮。
         以前只在 submit() 里重置，而「继续跑」走 doErrAction → send('继续')，
         绕过了 submit：点一次仍是 5/5，模型再声明一遍、步骤再落一次「未执行」，
         按钮看着像坏的（2026-12-12 现场：连点三次都没跑去生成）。 */
      state.hops = 0;
      state.batches = 0;
      state.turnModifyCount = 0;
      state.lastAllFailed = false;
      state.lastSend = { text: text, attachments: (opts.attachments || []).slice(),
        refs: (opts.refs || []).slice() };
    }
    renderMessages();
    state.busy = true; status('思考中…'); syncSendBtn();

    var history = state.messages.slice(0, -1).filter(function (m) {
      return (m.role === 'user' || m.role === 'assistant') && historyText(m).trim();
    }).slice(-24).map(function (m, i, all) {
      /* 工具轨迹只给最近 TRACE_MESSAGES 条：再早的轮次正文已经够用，
         全量带上会把上下文撑大，反而挤掉用户真正说过的话。 */
      return { role: m.role, content: historyText(m, i >= all.length - TRACE_MESSAGES) };
    });

    var payload = {
      message: text, messages: history,
      // 补镜任务有自己的上下文选择，不能再自动附上项目标题、原文和完整规格锁。
      context: String(text).startsWith('【补镜导演·独立任务】') ? '仅依据本次任务单补镜。' : buildContext(),
      canvas_id: currentCanvasId(), agent_id: findAgent(),
      thread_id: state.threadId, conversation_id: state.threadId,
      model: state.model || '',
      permission: { mode: state.mode, capabilities: state.caps },
      attachments: opts.attachments || [],
      /* mentions 的契约只有节点与素材（agent_mentions 只认这两种）；技能走
         skills 一条独立字段，别让视觉/清单那两条腿读到第三种 kind。 */
      mentions: (opts.refs || []).filter(function (r) {
        return r && r.kind !== 'skill';
      }),
      /* `/` 点名的技能：只带 pack + path，正文一个字都不带 —— 后端拼一句
         「先读原文再动手」的清单，读多少页由助手自己 skill.read 决定。 */
      skills: (opts.refs || []).filter(function (r) {
        return r && r.kind === 'skill' && r.pack && r.path;
      }).map(function (r) {
        return { pack: r.pack, path: r.path, name: r.name || '' };
      })
    };
    if (opts.results) payload.tool_results = opts.results;

    var controller = new AbortController();
    state.controller = controller;
    fetch(API + '/agents/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal
    }).then(function (resp) {
      if (!resp.ok) {
        /* 400 的 detail 里已经写了怎么配：把它带出来，别只剩 HTTP 状态码。 */
        return resp.json().catch(function () { return {}; }).then(function (d) {
          var detail = d && (typeof d.detail === 'string' ? d.detail
            : (d.detail && d.detail.message));
          var err = new Error(detail || ('HTTP ' + resp.status));
          err.status = resp.status;
          err.setup = resp.status === 400 && /助手|模型|Key|地址/.test(String(detail || ''));
          throw err;
        });
      }
      var reader = resp.body.getReader(), decoder = new TextDecoder(), buf = '';
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            /* 流干净地关了、但没收到 done 事件 = 中途断开（上游/代理掐流）。
               半截正文不许当完整结论（2026-12-18 QA）：标截断 + 错误卡重试，
               已收到的部分保留给用户看。用户自己点的停止走 stopped，不算截断。 */
            if (!msg.done && !msg.err && !msg.stopped) {
              msg.truncated = true;
              msg.err = { kind: 'truncated', title: '回复中断了',
                hint: '连接在回复完成前断开，上面是已收到的部分，可能不完整。点「重试」重新生成。',
                acts: ['retry'], detail: '' };
            }
            finish(msg); return;
          }
          buf += decoder.decode(r.value, { stream: true });
          var lines = buf.split('\n'); buf = lines.pop();
          lines.forEach(function (line) {
            if (!line.startsWith('data:')) return;
            try { handleEvent(JSON.parse(line.slice(5).trim()), msg); } catch (e) { /* 坏帧跳过 */ }
          });
          renderLast();
          return pump();
        });
      }
      return pump();
    }).catch(function (err) {
      if (err && err.name === 'AbortError') {
        /* 停止：已经吐出来的正文留着，只记一个标记。不往 text 里写「（已停止）」
           —— 那句会随历史发给模型，被当成它自己说过的话。 */
        msg.stopped = true;
      } else {
        msg.err = classifyError(err && err.message ? err.message : err, err && err.status);
        if (err && err.setup) {
          msg.setupHint = true; renderSetup(); autoOpenSetup(true);
        }
      }
      finish(msg);
    });
  }

  function handleEvent(ev, msg) {
    var t = ev.type;
    if (t === 'text') {
      msg.raw = (msg.raw || '') + ((ev.delta != null ? ev.delta : (ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content) || ''));
      msg.text = scrub(msg.raw);
    } else if (t === 'step') {
      msg.steps.push({ tool: ev.tool, label: ev.label, brief: ev.brief, args: ev.args, status: 'declared' });
    } else if (t === 'step_done') {
      var s = msg.steps.filter(function (x) { return x.tool === ev.tool && x.status !== 'done' && x.status !== 'fail'; }).pop();
      if (s) { s.status = ev.ok ? 'done' : 'fail'; s.brief = ev.note || s.brief; }
      else msg.steps.push({ tool: ev.tool, brief: ev.note, status: ev.ok ? 'done' : 'fail' });
    } else if (t === 'thinking') {
      /* 推理模型的思考增量：单独成块，**不进正文** —— 拼进 text 会被 persistMessages
         写回历史、下一轮又发给模型，模型会把自己上次的推理过程当成对话内容。 */
      msg.thinkingRaw = (msg.thinkingRaw || '') + String(ev.delta || '');
      msg.thinking = scrub(msg.thinkingRaw);
    } else if (t === 'ask') {
      // 确认卡：助手把「要你拍板的事」一次问全，不再边做边回头问
      msg.ask = { id: ev.id || '', title: ev.title || '', note: ev.note || '',
        groups: ev.groups || [], submit: ev.submit || '', done: false, picked: '' };
      status('等你确认…');
    } else if (t === 'approval_request') {
      msg.approval = { requestId: ev.requestId, tool: ev.tool, args: ev.args, risk: ev.risk || '', decision: '' };
      status('等待你的批准…');
    } else if (t === 'approval_resolved') {
      if (msg.approval && msg.approval.requestId === ev.requestId) msg.approval.decision = ev.decision;
      status('已收到决策，继续处理…');
    } else if (t === 'done') {
      msg.done = true; status('');
    } else if (t === 'error') {
      var problem = String(ev.error || '出错了');
      /* 流内错误也是 200：同样走分类卡片，不再把英文原句拼进正文。
         地址/Key/模型这类问题仍要点出「去哪儿改」——交给 err 卡的按钮。 */
      msg.err = classifyError(problem, ev.status || ev.code);
    }
  }

  function finish(msg) {
    state.busy = false; state.controller = null; status(''); syncSendBtn();
    var split = splitConclusion(scrub(msg.text || ''));
    msg.conclusion = split.conclusion;
    persistMessages();
    renderMessages();
    /* 用户已经点过停止：剩下的步骤一律不再执行。喊停之后还去改画布，
       是最不该有的「听话不及时」。 */
    if (msg.stopped) return;
    /* 截断同理：声明了一半的步骤不执行（参数可能没吐完），落终态等重试。 */
    if (msg.truncated) {
      settleSteps(msg, '回复中断，未执行');
      renderMessages(); persistMessages();
      return;
    }
    var todo = msg.steps.filter(function (s) {
      return s.status === 'declared' && s.tool && CANVAS_TOOLS[s.tool] && !SERVER_TOOLS[s.tool];
    });
    /* 删除/大批量先授权：整批挂起出卡，用户点了才继续执行链。放在轮次
       预算判断之前——授权与否不该被预算吞掉，拒绝也是一次明确结论。 */
    if (todo.length && !msg.riskApproved) {
      var risk = batchRisk(todo);
      if (risk) {
        msg.approval = { local: true, reason: risk.reason, steps: todo, decision: '' };
        status('等待你的授权…');
        renderMessages(); persistMessages();
        return;
      }
    }
    /* 到顶先别停：还有步骤要跑、且上一批不是整批全失败，就自动再续一批。
       整批全失败说明它卡住了，再续只是把同一个错再犯一遍。 */
    var over = (state.hops || 0) >= MAX_ROUNDS;
    var auto = over && (state.batches || 0) < MAX_BATCHES - 1 && !state.lastAllFailed;
    if (todo.length && (!over || auto)) {
      if (auto) {
        state.batches = (state.batches || 0) + 1;
        state.hops = 0;
        status('自动续跑第 ' + (state.batches + 1) + ' 批…');
      }
      state.hops = (state.hops || 0) + 1;
      var chain = Promise.resolve([]);
      /* 每步执行前后各刷一次：以前是整串跑完才 render，界面上那几秒
         完全静止，用户以为卡死了。现在行状态从一开始就往前走。 */
      todo.forEach(function (s) {
        chain = chain.then(function (acc) {
          s.status = 'running';
          renderMessages();
          return execCanvasTool(s.tool, s.args).then(function (r) {
            s.status = r.ok ? 'done' : 'fail'; s.brief = r.summary || s.brief;
            /* 结果留一份紧凑版：跟着历史回喂模型，也落盘给回看用。 */
            s.result = compact(r.data, 600);
            renderMessages();
            acc.push({ tool: s.tool, ok: r.ok, summary: r.summary || '', data: r.data });
            return acc;
          });
        });
      });
      chain.then(function (results) {
        renderMessages(); persistMessages();
        state.lastAllFailed = !!results.length && results.every(function (r) { return !r.ok; });
        /* 同轮带了未确认的确认卡：停在这里等用户点确认，绝不自动回喂续跑——
           否则模型看不到自己的确认卡记录，会连续发出两张互相矛盾的确认卡。 */
        if (msg.ask && !msg.ask.done) {
          status('等你确认…');
          return;
        }
        /* 非画布页刚建完画布：带着当前会话直接切进新画布续跑，别在旧页空转回喂。 */
        var created = results.filter(function (r) {
          return r && r.ok && r.data && r.data.handoff && r.data.canvas_id;
        }).pop();
        if (created) {
          handoffToCanvas(created.data.canvas_id, created.data.title);
          return;
        }
        if (results.length) send('', { results: results });
      });
      return;   // 交给续跑链，别在下面再判一次「还有没有没执行的」
    }
    /* 走到这里说明「有步骤要跑，但跑不了」。以前这里什么都不做：步骤永远停在
       declared，界面显示「等待」，而流已经结束 —— 助手刚说完「结果回来后我会贴出
       终稿」，然后永远没有然后。三种来路都要落终态 + 说人话：
         ① 工具轮次到顶（MAX_ROUNDS）—— 模型还想接着做，预算没了；
         ② 步骤声明的工具前端没有实现（既不在 CANVAS_TOOLS 也不在 SERVER_TOOLS），
            结果永远不会回来；
         ③ 用户点了停止 —— 上面 `if (msg.stopped) return;` 已拦住，stopRun 里另行落终态。 */
    if (todo.length) {
      settleSteps(msg, '自动连跑 ' + MAX_BATCHES + ' 批（每批 ' + MAX_ROUNDS + ' 轮）已到上限，这一步没执行');
      msg.hint = { text: '已自动连跑 ' + MAX_BATCHES + ' 批工具（每批 ' + MAX_ROUNDS + ' 轮），先停在这里。'
        + '点「继续跑」接着做，或直接说下一步。', act: 'goon' };
      status('轮次到上限，等你说继续');
    } else if (settleSteps(msg, '这一步前端没有实现，未执行')) {
      msg.hint = { text: '这一步没有可执行的实现，结果不会回来。换个说法，或到画布页用画布助手重试。' };
      status('有步骤没跑成');
    }
    renderMessages(); persistMessages();
  }

  /* 忙的时候多发一个「停止」：上游 120s 才超时，原来这段时间用户只能干等，
     第一反应是「卡死了」（画布面板一直有这个键，全局面板没有）。
     abort 之后后端那条流会随连接断开收尾，已吐出来的正文留在气泡里。 */
  function syncSendBtn() {
    var btn = el.panel && el.panel.querySelector('[data-ga="send"]');
    if (btn) btn.disabled = state.busy;
    if (el.stop) el.stop.hidden = !state.busy;
  }
  function stopRun() {
    if (!state.busy) return;
    /* 标记写在 abort 之前：Chrome 里中断一个正在读的 SSE，`reader.read()`
       常常是**正常 resolve 成 done**、而不是 reject AbortError（实测 2026-11-26）。
       等 catch 去识别，就会出现「确实停住了，但界面说它跑完了」。 */
    var last = state.messages[state.messages.length - 1];
    if (last && last.role === 'assistant') {
      last.stopped = true;
      /* 喊停之后这些步骤不会再有结果：落成「未执行」而不是继续显示「等待」，
         否则用户停完再看，界面上还挂着一排在等。正在跑的那一步也一起落，
         它的 Promise 可能因为连接断开永远不 resolve。 */
      settleSteps(last, '已停止，未执行', true);
    }
    var c = state.controller;
    state.controller = null;
    state.busy = false; syncSendBtn();
    status('已停止');
    renderMessages();
    if (c) { try { c.abort(); } catch (e) { /* 已经结束了 */ } }
  }
  function decideApproval(requestId, decision) {
    fetch(API + '/agents/approval', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: requestId, decision: decision })
    }).catch(function (e) { status('提交决策失败：' + (e && e.message || e)); });
  }

  // ------------------------------ 附件上传 ------------------------------
  function uploadFiles(fileList) {
    var files = [];
    for (var i = 0; i < fileList.length; i++) files.push(fileList[i]);
    if (!files.length) return;
    var fd = new FormData();
    files.forEach(function (f) { fd.append('files', f); });
    status('上传 ' + files.length + ' 个附件…');
    fetch(API + '/upload', { method: 'POST', body: fd })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (box) {
        (box.files || []).forEach(function (f) {
          state.attachments.push({ name: f.name || f.filename, filename: f.filename,
            url: f.url, kind: f.kind, size: f.size, comfy_name: f.comfy_name });
        });
        renderDraft();
        status(state.attachments.length ? '已添加 ' + state.attachments.length + ' 个附件' : '');
        el.text.focus();
      })
      .catch(function (err) { status('上传失败：' + (err && err.message || err)); });
  }
  function hasFiles(e) {
    var types = e.dataTransfer && e.dataTransfer.types;
    return !!types && Array.prototype.indexOf.call(types, 'Files') >= 0;
  }

  // ------------------------------ 事件绑定 ------------------------------
  function bind() {
    el.launch.addEventListener('click', function () { toggle(); });
    el.veil.addEventListener('click', function () { toggle(false); });
    bindMove(); bindResize();
    /* 窗口变了先夹几何：不然拖到右下的窗会跟着屏幕一起「出界」；
       宽度掉到 720 以下时切回抽屉，遮罩也要跟着回来。 */
    window.addEventListener('resize', function () {
      if (!state.open) return;
      applyRect();
      el.veil.hidden = floating();
    });
    el.panel.addEventListener('click', function (e) {
      /* 空态的「去装一个」：直接落到设置那一屏。面板不关 —— 装完回来接着打 `/`，
         技能候选会自己重拉（ensurePacks 不缓存空清单）。 */
      var toSkills = e.target.closest && e.target.closest('[data-skills]');
      if (toSkills) {
        closeMention();
        if (window.__settingsModal) window.__settingsModal.open('skills');
        return;
      }
      var rm = e.target.closest && e.target.closest('[data-rm]');
      if (rm) { state.attachments.splice(Number(rm.getAttribute('data-rm')), 1); renderDraft(); return; }
      var askBtn = e.target.closest && e.target.closest('[data-ask]');
      if (askBtn) { submitAsk(Number(askBtn.getAttribute('data-ask'))); return; }
      var ap = e.target.closest && e.target.closest('[data-ap]');
      if (ap && (ap.getAttribute('data-ap') === 'local-accept'
          || ap.getAttribute('data-ap') === 'local-decline')) {
        var lmsg = state.messages[state.messages.length - 1];
        if (lmsg && lmsg.approval && lmsg.approval.local && !lmsg.approval.decision) {
          var accept = ap.getAttribute('data-ap') === 'local-accept';
          lmsg.approval.decision = accept ? 'accept' : 'decline';
          if (accept) {
            lmsg.riskApproved = true;
            renderMessages();
            finish(lmsg);
          } else {
            var held = lmsg.approval.steps || [];
            held.forEach(function (st) {
              st.status = 'fail'; st.brief = '你拒绝了这次授权，未执行';
            });
            renderMessages(); persistMessages();
            send('', { results: held.map(function (st) {
              return { tool: st.tool, ok: false,
                summary: '用户拒绝授权，未执行', data: null };
            }) });
          }
        }
        return;
      }
      if (ap) {
        var id = ap.getAttribute('data-id'), d = ap.getAttribute('data-ap');
        decideApproval(id, d);
        if (state.messages.length) {
          var last = state.messages[state.messages.length - 1];
          if (last.approval && last.approval.requestId === id) last.approval.decision = d;
        }
        renderMessages(); persistMessages();
        return;
      }
      var hit = e.target.closest && e.target.closest('[data-hit]');
      if (hit) { openHit(Number(hit.getAttribute('data-hit'))); return; }
      var quick = e.target.closest && e.target.closest('[data-q]');
      if (quick) { el.text.value = quick.getAttribute('data-q'); el.text.focus(); return; }
      // @ 候选：定位按钮要先于整行判断（它在行内，点在它上面不该顺带插入）
      var locate = e.target.closest && e.target.closest('[data-locate]');
      if (locate) {
        var node = state.mention.items[Number(locate.getAttribute('data-locate'))];
        if (node && node.kind === 'node') { focusNode(node.id); closeMention(); }
        return;
      }
      var mi = e.target.closest && e.target.closest('[data-mi]');
      if (mi) { pickMention(Number(mi.getAttribute('data-mi'))); return; }
      // 引用胶囊：× 取消引用，点本体在画布上定位
      var rmRef = e.target.closest && e.target.closest('[data-rref-rm]');
      if (rmRef) { dropRef(Number(rmRef.getAttribute('data-rref-rm'))); return; }
      var chip = e.target.closest && e.target.closest('[data-rref]');
      if (chip) {
        var ref = state.refs[Number(chip.getAttribute('data-rref'))];
        if (ref && ref.kind === 'node') focusNode(ref.id);
        else if (ref && ref.kind === 'asset') openAsset(ref.id);
        return;
      }
      var errAct = e.target.closest && e.target.closest('[data-err]');
      if (errAct) { doErrAction(errAct.getAttribute('data-err')); return; }
      var act = e.target.closest && e.target.closest('[data-ga]');
      if (!act) return;
      var a = act.getAttribute('data-ga');
      if (a === 'close') toggle(false);
      else if (a === 'send') submit();
      else if (a === 'stop') stopRun();
      else if (a === 'new') newThread();
      else if (a === 'setup-agent') openAgentSetup();
      else if (a === 'setup-models') openModelSetup();
      else if (a === 'attach') el.files.click();
      else if (a === 'search') {
        state.searchOpen = !state.searchOpen;
        el.searchBox.hidden = !state.searchOpen;
        if (state.searchOpen) { renderSearch(); el.search.focus(); }
      }
    });
    el.thread.addEventListener('change', function () { loadThread(el.thread.value); });
    if (el.agent) {
      el.agent.addEventListener('change', function () { switchAgent(el.agent.value); });
    }
    if (el.model) {
      el.model.addEventListener('change', function () {
        // 只记偏好，**不碰** messages / threadId / 正在跑的流：换模型是「下一轮
        // 换个脑子接着说」，不是重开一段对话。
        state.model = el.model.value;
        savePrefs();
        status(state.model ? '下一轮用 ' + state.model : '');
        /* 常驻 CLI 进程按「画布+助手+模型」分键：换模型后原进程复用不上，
           不补预热的话下一轮是冷启动（首轮多等几秒）。prewarm 内部有签名去重，
           与打开面板时的那次不会重复发。 */
        prewarm();
      });
    }
    el.search.addEventListener('input', function () {
      clearTimeout(searchTimer);
      var q = el.search.value;
      searchTimer = setTimeout(function () { doSearch(q); }, 220);
    });
    el.files.addEventListener('change', function () {
      uploadFiles(el.files.files);
      el.files.value = '';
    });
    el.text.addEventListener('keydown', function (e) {
      // 面板开着时上下键/Enter 归面板，别让它一边选候选一边把消息发出去
      if (state.mention.open && state.mention.items.length) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault(); moveMention(e.key === 'ArrowDown' ? 1 : -1); return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault(); pickMention(state.mention.active); return;
        }
      }
      if (e.key === 'Escape' && state.mention.open) { e.preventDefault(); muteMention(); return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
    });
    el.text.addEventListener('input', function () {
      syncMention();
      renderRefs();      // 手删 token 时引用跟着掉，不留鬼影
    });
    el.text.addEventListener('click', function () { syncMention(); });
    if (el.mention) {
      // 保住光标：不给 mousedown 默认行为，textarea 不失焦，点完还能接着打字
      el.mention.addEventListener('mousedown', function (e) { e.preventDefault(); });
    }
    document.addEventListener('mousedown', function (e) {
      if (!state.mention.open) return;
      if (el.mention && el.mention.contains(e.target)) return;
      if (e.target === el.text) return;
      closeMention();
    });
    el.text.addEventListener('paste', function (e) {
      var items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        if (item.kind === 'file' && /^image\//.test(item.type)) {
          var blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            var name = 'paste-' + Date.now() + (blob.type === 'image/png' ? '.png' : '.jpg');
            try { uploadFiles([new File([blob], name, { type: blob.type })]); }
            catch (err) { status('这张图没法直接粘贴，点＋号上传吧'); }
            break;
          }
        }
      }
    });
    el.panel.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); el.panel.classList.add('ga-drag');
    });
    el.panel.addEventListener('dragleave', function (e) {
      if (e.target === el.panel) el.panel.classList.remove('ga-drag');
    });
    el.panel.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); el.panel.classList.remove('ga-drag');
      uploadFiles(e.dataTransfer.files);
    });
    el.mode.addEventListener('change', function () {
      var next = el.mode.value;
      if (next !== 'full') { state.savedMode = ''; state.mode = next; savePrefs(); return; }
      var msg = '完全访问将不再逐项确认写操作，确定开启吗？';
      /* 站内深色确认框；弹层没加载时回退原生 confirm（异步回来再落状态） */
      var apply = function (ok) {
        if (!ok) { el.mode.value = state.mode; return; }
        state.savedMode = ''; state.mode = next; savePrefs();
      };
      if (window.siteConfirm) {
        window.siteConfirm({ title: '开启完全访问', message: msg, danger: true }).then(apply);
      } else {
        apply(window.confirm(msg));
      }
    });
    [['capRead', 'read'], ['capWrite', 'write'], ['capDelete', 'delete']].forEach(function (pair) {
      el[pair[0]].addEventListener('change', function () {
        state.caps[pair[1]] = el[pair[0]].checked; savePrefs();
      });
    });
  }

  function submit() {
    if (state.busy) return;
    var text = (el.text.value || '').trim();
    var refs = liveRefs(state.refs, el.text.value);
    if (!text && !state.attachments.length) return;
    el.text.value = '';
    state.refs = []; renderRefs(); closeMention();
    var attached = state.attachments.slice();
    state.attachments = [];
    renderDraft();
    /* 工具预算的重置在 send() 里（唯一一处）：submit / 继续跑 / 重试都走那条路，
       在这里再写一遍就是两份来源，将来只改一处必然又漏（2026-12-12）。 */
    state.messages.push({ role: 'user', text: text, attachments: attached, refs: refs,
      steps: [], time: Date.now() });
    renderMessages(); persistMessages();
    send(text || '请处理这些附件。', { attachments: attached, refs: refs });
  }

  var seenPipelineNotices = {};
  function onPipelineUpdate(e) {
    var d = e && e.detail;
    if (!d || !d.runId || !d.status) return;
    var curCid = currentCanvasId();
    if (d.canvasId && curCid && d.canvasId !== curCid) return;
    var key = String(d.key || (d.runId + '|' + d.status + '|' + d.done));
    if (seenPipelineNotices[key]) return;
    seenPipelineNotices[key] = 1;
    var pname = d.pipelineName || '流水线';
    var prog = (d.done || 0) + '/' + (d.total || 0);
    var text = '';
    if (d.status === 'awaiting') {
      var w = d.waitingStep || {};
      var wkind = w.waiting === 'params' ? '跑前参数确认' : '跑后产物验收';
      text = '【流水线待确认】「' + pname + '」已停在「' + (w.name || w.id || '当前步')
        + '」（' + wkind + '，进度 ' + prog + '）。请点击顶部执行条打开面板确认，或让我帮你继续。';
    } else if (d.status === 'done') {
      text = '【流水线已完成】「' + pname + '」全部 ' + prog
        + ' 步已完成。点顶部执行条展开任意生成步，即可点击「整步批量落画布」并自动连线。';
    } else if (d.status === 'failed') {
      var f = d.failedStep || {};
      text = '【流水线中断】「' + pname + '」在「' + (f.name || f.id || '步骤') + '」失败（进度 '
        + prog + '）：' + (d.error || '请打开执行面板查看详情') + '。可在执行面板点「从断点重跑」。';
    }
    if (!text) return;
    status(text.slice(0, 48));
    if (state.busy) return;
    state.messages.push({ role: 'assistant', text: text, steps: [], time: Date.now() });
    renderMessages();
    persistMessages();
  }

  // ------------------------------ 启动 ------------------------------
  function mount() {
    if (document.getElementById('gaLaunch')) return;
    // 设置弹窗的 iframe（?embed=1）与其它内嵌场景不挂全局助手：
    // 避免出现第二套助手入口（R20 设置只有一份实现的同款口径）。
    if (location.search.indexOf('embed=1') >= 0 || window.top !== window) return;
    injectCss();
    loadPrefs();
    buildDom();
    bind();
    window.addEventListener('tingyin:pipeline-update', onPipelineUpdate);
    syncPrefsUI();
    var oldChip = document.getElementById('agentOpenBtn');
    if (oldChip) oldChip.style.display = 'none';
    el.quick.innerHTML = quickPrompts.map(function (q) {
      return '<button type="button" data-q="' + esc(q.p) + '">' + esc(q.t) + '</button>';
    }).join('');
    renderDraft(); renderMessages(); initSession();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();

  /* 创作台等页面一键唤起助手并带入草稿/发送（与全局助手共用同一会话与工具通道） */
  function openWithDraft(text, opts) {
    opts = opts || {};
    if (!state.open) toggle(true);
    if (opts.agentId && typeof switchAgent === 'function') {
      try {
        if (state.agentId !== opts.agentId) switchAgent(opts.agentId);
      } catch (e) { /* 忽略切换失败 */ }
    }
    if (el.text) {
      if (typeof text === 'string' && text) el.text.value = text;
      el.text.focus();
    }
    if (opts.autoSend && text && !state.busy) submit();
  }

  window.__globalAgent = { state: state, mount: mount, toggle: toggle, send: send,
    openWithDraft: openWithDraft,
    handleEvent: handleEvent, buildContext: buildContext, uploadFiles: uploadFiles,
    doSearch: doSearch, newThread: newThread, md: md, splitConclusion: splitConclusion,
    stopRun: stopRun, switchAgent: switchAgent, retryLast: retryLast,
    classifyError: classifyError,
    /* 步骤收尾（回归用）：流结束时把没执行的步骤落成「未执行」，别留假「等待」 */
    settleSteps: settleSteps, renderMessages: renderMessages,
    mentionQueryAt: mentionQueryAt, matchMentions: matchMentions, liveRefs: liveRefs,
    mentionSummary: mentionSummary, canvasNodeItems: canvasNodeItems,
    /* 浮窗几何（vm 回归用）：默认落点 / 夹取 / 是否浮窗 */
    defaultRect: defaultRect, clampRect: clampRect, floating: floating,
    syncMention: syncMention, pickMention: pickMention, renderRefs: renderRefs };
})();
