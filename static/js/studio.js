/* AI 创作台前端：分步生产流水线（剧本→规格画风→资产与九宫格试拍→分镜⇄画布→批量生成⇄画布→合成）
 * + 单步提示词工坊 + Skills 管理。原生 ES、无构建链；api/toast/esc 走 lib 统一实现。 */
(function () {
  'use strict';
  var esc = function (v) { return window.TingyinDOM.esc(v); };
  var api = function (p, m, b) { return window.TingyinAPI.json(p, m, b); };
  var toast = function (t) { if (window.TingyinDOM.toast) window.TingyinDOM.toast(t); };
  var $ = function (id) { return document.getElementById(id); };

  var FLOW_STEPS = [
    ['script', 1, '想法 / 剧本', '产物：分场剧本'],
    ['lock', 2, '规格与画风', '产物：画幅/时长/画风锁'],
    ['asset', 3, '资产图与定调试拍', '产物：先出主角/场景图'],
    ['board', 4, '分镜设计', '产物：分镜表 · 可切画布'],
    ['generate', 5, '分镜+资产 批量生成', '产物：镜头成片 · 可切画布'],
    ['qc', 6, '质检与合成', '产物：最终成片']
  ];
  var STATUS_LABEL = {
    empty: '未开始', draft: '草稿', waiting: '等待中', claiming: '提交中',
    running: '生成中', done: '已产出',
    failed: '失败', stale: '待复核', confirmed: '已确认'
  };
  var ASPECT_CARDS = [
    ['16:9', '16:9 横屏', '电影 / B站 / YouTube', 34, 20],
    ['9:16', '9:16 竖屏', '短剧 / 抖音 / 小红书', 20, 34],
    ['1:1', '1:1 方形', '封面 / 社交媒体', 26, 26],
    ['4:3', '4:3 复古', '胶片 / 文艺短片', 30, 22],
    ['21:9', '21:9 影院', '超宽银幕大片', 38, 16]
  ];
  var QUAL_CARDS = [
    ['720p', '720p 标清', '0.7MP · 快速试跑省显存'],
    ['1080p', '1080p 高清', '1.0MP · 默认推荐，画质均衡'],
    ['2k', '2K 超清', '1.5MP · 精细资产与特写']
  ];
  var VIEW_LABELS = {
    sheet: '设定总板', front: '正面全身', side: '侧面全身', back: '背面全身', face: '面部特写',
    wide: '全景空镜', detail: '细节特写', single: '单体特写'
  };
  var VIEW_REQ = {
    '角色': ['front', 'side', 'back', 'face'],
    '场景': ['wide', 'detail'],
    '道具': ['single']
  };
  var SHEET_MODES = {
    '角色': [
      ['sheet3', '3View 三视图板（4:3 · 2.0MP · 推荐）'],
      ['sheet4', '四格纯图板（16:9 · 单一面部锚点）'],
      ['split4', '分拆四张独立图（正/侧/背/脸）']
    ],
    '场景': [
      ['master', '单一平视主视角母版（同成片画幅 · 推荐）'],
      ['grid5', '五宫格场景拼接图（16:9 · 左全景+右四向）'],
      ['split2', '分拆全景 + 细节两张图']
    ],
    '道具': [
      ['single', '纯净单体静物图（1:1 · 严禁人手）']
    ]
  };
  function isSingleSheet(a) {
    var m = a && a.sheet_mode;
    return m === 'sheet3' || m === 'sheet4' || m === 'master' || m === 'grid5' || (m === 'single' && a.kind === '道具');
  }
  function reqViewsOf(a) {
    if (a && (a.sheet_mode === 'sheet3' || a.sheet_mode === 'sheet4' || a.sheet_mode === 'master' || a.sheet_mode === 'grid5')) {
      return ['sheet'];
    }
    return VIEW_REQ[a && a.kind] || ['single'];
  }
  function assetHeroUrl(a) {
    var v = (a && a.views) || {};
    return (v.sheet && v.sheet.url) || (v.front && v.front.url) || (v.wide && v.wide.url) ||
      (v.face && v.face.url) || (v.single && v.single.url) || (a && a.image_url) || '';
  }
  var FILM_CAT_LIST = ['全部', '统筹', '分镜', '生图', '视频'];
  var SKILL_CATS = [['all', '全部'], ['film', '视频工坊'], ['topic', '立项'], ['lock', '风格锁'],
                    ['script', '剧本'], ['asset', '资产'], ['board', '分镜'],
                    ['generate', '生成'], ['qc', '质检'], ['genre', '类型包']];
  var SKILL_STAGE_LABEL = {
    topic: '立项', lock: '风格锁', script: '剧本', asset: '资产',
    board: '分镜', generate: '生成', qc: '质检', genre: '类型包', film: '视频工坊'
  };
  var PREF_AGENT = 'tingyin.studio.agent';
  var PREF_MODEL = 'tingyin.studio.model';
  var SAMPLE_STORY = '雨夜的老街钟表铺，短发女修表师系着藏蓝围裙，眉尾有一道浅疤。她盯着木柜台蓝毡上的黄铜柜台铃，迟疑片刻，抬起右手食指按了下去。清脆的铃声在挂钟滴答声里回荡，右后方的绿色木门缓缓向内推开，她望向门口，紧绷的下颌放松下来，终于露出一丝微笑。';

  var state = {
    view: 'projects',
    agents: [], agentId: '', model: '',
    pack: { id: 'ty-film-lab', source: 'builtin:ty-film-lab', installed: false, name: '听音视频工坊' },
    stylePresets: [],
    filmCats: {}, nextSkill: {}, example: null,
    filmCat: '全部', filmQuery: '', filmSkillId: 'tyf-00-director',
    streaming: false, abortCtrl: null, mode: 'image',
    projects: [], project: null, stage: 'script',
    assetTab: '全部',
    boardMode: 'list',      /* 'list' | 'canvas' */
    genMode: 'list',        /* 'list' | 'canvas' */
    skills: [], skillFilter: 'all', skillQuery: '', skillOpen: {},
    runError: '', pollTimer: null, audioPolicy: 'duck', dialogueTimer: null,
    subtitleBurn: false, subtitleStyle: 'vertical', speakerPrefix: false,
    splitOpen: false, epBusy: false, epBarSig: '',
    splitDraft: { source: null, dirty: false, mode: 'marker', marker: '', per: 5, append: true }
  };

  function errText(e) { return (e && (e.detail || e.message)) || String(e || '出错了'); }
  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { localStorage.setItem(k, String(v || '')); } catch (e) { } }
  function selectedAgent() { return state.agents.find(function (a) { return a.id === state.agentId; }) || null; }
  function agentPayload() {
    var out = {};
    if (state.agentId) out.agent_id = state.agentId;
    if (state.model) out.model = state.model;
    return out;
  }

  /* ------------------------ 集层（episodes） ------------------------
   * 契约：project.episodes[] 每集带 stages{script,board,generate,qc}；
   * lock/asset 在 project.stages 全集共享；project.stages.script/board
   * 是当前集镜像，只作无集数据/集内缺 stage 时的兜底。 */
  var EP_STAGE_KEYS = { script: 1, board: 1, generate: 1, qc: 1 };
  function episodesOf(p) {
    var eps = (p && Array.isArray(p.episodes)) ? p.episodes.slice() : [];
    eps.sort(function (a, b) { return (Number(a.no) || 0) - (Number(b.no) || 0); });
    return eps;
  }
  function activeEpisode(p) {
    var eps = episodesOf(p);
    if (!eps.length) return null;
    return eps.find(function (e) { return e.id === p.active_episode_id; }) || eps[0];
  }
  function epStage(p, stage) {
    var ep = activeEpisode(p);
    if (ep && EP_STAGE_KEYS[stage] && ep.stages &&
        ep.stages[stage] && typeof ep.stages[stage] === 'object') {
      return ep.stages[stage];
    }
    return ((p && p.stages) || {})[stage] || {};
  }
  function epIdOf(p) {
    var ep = activeEpisode(p || state.project);
    return (ep && ep.id) || '';
  }
  function epLabel(p, ep) {
    ep = ep || activeEpisode(p);
    if (!ep) return '';
    var idx = episodesOf(p).indexOf(ep);
    return '第' + (Number(ep.no) || (idx + 1)) + '集';
  }
  /* 阶段保存/run/入队/合成/同步统一带当前集 id；无集旧数据不带，行为不变 */
  function epPayload(extra) {
    var out = Object.assign({}, extra || {});
    var id = epIdOf(state.project);
    if (id) out.episode_id = id;
    return out;
  }
  function epQuery() {
    var id = epIdOf(state.project);
    return id ? ('?episode_id=' + encodeURIComponent(id)) : '';
  }
  /* 返回兼容：{project} / {episodes,project} 直接采用；只有 episodes 时
     先并入本地再由 syncProjectFrom 重新拉项目（契约口径）。 */
  function applyProjectData(d) {
    if (d && d.project) {
      if (d.episodes && !d.project.episodes) d.project.episodes = d.episodes;
      if (d.active_episode_id && !d.project.active_episode_id) {
        d.project.active_episode_id = d.active_episode_id;
      }
      state.project = d.project;
      renderEpisodeBar();
      return true;
    }
    if (d && d.episodes && state.project) {
      state.project.episodes = d.episodes;
      if (d.active_episode_id) state.project.active_episode_id = d.active_episode_id;
    }
    return false;
  }
  async function syncProjectFrom(d, pid) {
    if (applyProjectData(d)) return state.project;
    var fresh = await api('/api/studio/projects/' + pid);
    applyProjectData(fresh);
    if (d && d.episodes && state.project && !state.project.episodes) {
      state.project.episodes = d.episodes;
    }
    return state.project;
  }
  /* 集进度徽标：优先 ep.status/progress，兜底按集内 stages 推导。
     口径只有五档：未开始 / 剧本 / 分镜 / 生成中 / 完成。 */
  function epBadge(ep) {
    var st = String((ep && ep.status) || '').toLowerCase();
    var stages = (ep && ep.stages) || {};
    var script = stages.script || {}, board = stages.board || {};
    var gen = stages.generate || {}, qc = stages.qc || {};
    var shots = board.items || [];
    var doneShots = shots.filter(function (x) { return !!x.output_url; }).length;
    var pct = null, prog = ep && ep.progress;
    if (typeof prog === 'number' && isFinite(prog)) {
      pct = prog <= 1 ? Math.round(prog * 100) : Math.round(prog);
    } else if (prog && typeof prog === 'object') {
      if (typeof prog.percent === 'number') pct = Math.round(prog.percent);
      else if (Number(prog.total) > 0) pct = Math.round((Number(prog.done) || 0) / Number(prog.total) * 100);
    } else if (typeof prog === 'string' && prog.trim() !== '' && !isNaN(Number(prog))) {
      var pv = Number(prog);
      pct = pv <= 1 ? Math.round(pv * 100) : Math.round(pv);
    }
    var label, cls;
    var genRunning = ['running', 'waiting', 'claiming'].indexOf(gen.status) >= 0 ||
      shots.some(function (x) {
        return ['running', 'waiting', 'claiming'].indexOf(x.gen_status) >= 0;
      });
    if (['done', 'completed', 'complete', 'finished', 'confirmed', '完成'].indexOf(st) >= 0 ||
        qc.status === 'done' || qc.status === 'confirmed' ||
        (pct != null && pct >= 100) ||
        (shots.length && doneShots === shots.length)) {
      label = '完成'; cls = 'done';
    } else if (['generating', 'running', 'waiting', 'claiming', 'generate', '生成中'].indexOf(st) >= 0 ||
               genRunning || doneShots > 0) {
      label = '生成中'; cls = 'running';
    } else if (st === 'board' || st === '分镜' || shots.length ||
               String(board.content || '').trim() ||
               board.status === 'done' || board.status === 'draft') {
      label = '分镜'; cls = 'board';
    } else if (st === 'script' || st === '剧本' ||
               String(script.content || '').trim() ||
               script.status === 'done' || script.status === 'draft') {
      label = '剧本'; cls = 'script';
    } else {
      label = '未开始'; cls = 'empty';
    }
    if (pct == null && label === '生成中' && shots.length) {
      pct = Math.round(doneShots / shots.length * 100);
    }
    return {
      label: label + ((pct != null && pct > 0 && pct < 100) ? (' ' + pct + '%') : ''),
      cls: cls
    };
  }
  async function confirmAction(title, message, danger) {
    if (!window.siteConfirm) return false;
    return await window.siteConfirm({ title: title, message: message, danger: !!danger });
  }
  async function promptAction(title, label, value) {
    if (!window.sitePrompt) return null;
    return await window.sitePrompt({
      title: title, label: label, value: value || '',
      placeholder: '例如：雨夜重逢'
    });
  }

  /* ------------------------ 视图切换 & 全局助手上下文 ------------------------ */
  function setView(view) {
    state.view = view;
    var map = { projects: $('viewProjects'), film: $('viewFilm'), skills: $('skillsPanel') };
    Object.keys(map).forEach(function (k) { if (map[k]) map[k].hidden = (k !== view); });
    Array.prototype.forEach.call(document.querySelectorAll('#stViewTabs button'), function (b) {
      var on = b.dataset.view === view;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    });
    setAgentContext();
  }

  function setAgentContext() {
    if (state.view === 'projects' && state.project) {
      var p = state.project;
      var step = FLOW_STEPS.find(function (s) { return s[0] === state.stage; }) || FLOW_STEPS[0];
      window.__studioContext = 'AI 创作台项目「' + p.title + '」' +
        (epLabel(p) ? ('（当前' + epLabel(p) +
          ((activeEpisode(p) || {}).title ? ('《' + activeEpisode(p).title + '》') : '') + '）') : '') +
        '，当前在第 ' + step[1] + ' 步：' + step[2] +
        '（' + step[3] + '）。规格锁：' + JSON.stringify(p.locks || {}) +
        '。（仅当用户讨论该创作台项目时参考；若用户发了新的独立剧本或要求新建画布，以用户本轮输入为准，不要套用本项目标题或步数。）';
      return;
    }
    var sk = filmSkillOf(state.filmSkillId);
    window.__studioContext = sk
      ? ('AI 创作台 · 单步工坊，当前技能：' + sk.id + '「' + sk.name + '」(' + sk.desc + ')')
      : 'AI 创作台（剧本→规格画风→资产九宫格→分镜⇄画布→批量生成→合成）。';
  }

  function openGlobalAssistant(draftText, opts) {
    setAgentContext();
    var ga = window.__globalAgent;
    if (ga && typeof ga.openWithDraft === 'function') {
      ga.openWithDraft(draftText || '', Object.assign({ agentId: state.agentId, autoSend: false }, opts || {}));
      return;
    }
    if (ga && typeof ga.toggle === 'function') { ga.toggle(true); return; }
    toast('AI 助手面板尚未就绪，请稍后重试');
  }

  function openLightbox(url, caption) {
    if (!url) return;
    $('lbImg').src = url;
    $('lbCaption').textContent = caption || '';
    $('imgLightbox').hidden = false;
  }

  /* ------------------------ 顶栏 AI 助手 & 初始化 ------------------------ */
  async function loadBootstrap() {
    try {
      var d = await api('/api/studio/bootstrap');
      state.agents = d.agents || [];
      state.pack = d.pack || state.pack;
      state.stylePresets = d.style_presets || [];
      state.filmCats = d.film_categories || {};
      state.nextSkill = d.next_skill || {};
      state.example = d.example || null;
      pickDefaultAgent();
      renderAiBar();
      renderPackBanner();
      renderFilmNav();
      renderFilmSkillDetail();
      if (state.project && state.stage === 'lock') renderDetail();
    } catch (e) {
      if ($('stPackText')) $('stPackText').textContent = '初始化失败：' + errText(e);
    }
  }

  function pickDefaultAgent() {
    var saved = lsGet(PREF_AGENT);
    var hit = state.agents.find(function (a) { return a.id === saved && a.enabled; });
    if (!hit) hit = state.agents.find(function (a) { return a.enabled && a.last_test_ok === true; });
    if (!hit) hit = state.agents.find(function (a) { return a.enabled; }) || state.agents[0] || null;
    state.agentId = hit ? hit.id : '';
    var savedM = lsGet(PREF_MODEL);
    state.model = (hit && saved === hit.id) ? savedM : '';
    if (hit && !state.model && !hit.default_label && hit.models && hit.models.length) {
      state.model = hit.models[0];
    }
  }

  function renderAiBar() {
    var sel = $('stAgentSel'), msel = $('stModelSel'), dot = $('stAiDot');
    if (!sel || !msel) return;
    sel.replaceChildren();
    if (!state.agents.length) {
      sel.add(new Option('未配置 AI 助手', '')); sel.disabled = true;
      msel.replaceChildren(); msel.add(new Option('请先配置助手', '')); msel.disabled = true;
      if (dot) { dot.className = 'st-ai-dot bad'; dot.title = '尚未配置 AI 助手'; }
      return;
    }
    sel.disabled = false;
    state.agents.forEach(function (a) {
      var mark = a.last_test_ok === true ? '● ' : (a.last_test_ok === false ? '○ ' : '');
      sel.add(new Option(mark + a.name + ' [' + (a.kind_label || 'API') + ']', a.id));
    });
    if (state.agentId) sel.value = state.agentId;
    var cur = selectedAgent();
    msel.replaceChildren();
    if (!cur) { msel.disabled = true; return; }
    msel.disabled = false;
    if (cur.default_label) msel.add(new Option(cur.default_label, ''));
    var seen = {};
    (cur.model_options || []).map(function (o) { return String(o.name || o.id || ''); })
      .concat(cur.models || []).forEach(function (m) {
        if (!m || seen[m]) return;
        seen[m] = true;
        msel.add(new Option(m, m));
      });
    if (!msel.options.length) msel.add(new Option('未填模型', ''));
    if (state.model && seen[state.model]) msel.value = state.model;
    else state.model = msel.value || '';
    if (dot) {
      dot.className = 'st-ai-dot ' + (cur.last_test_ok === true ? 'ok' : (cur.last_test_ok === false ? 'bad' : 'warn'));
      dot.title = cur.last_test_ok === true ? '已连通：' + cur.name : '点击「配置助手」检查登录或 Key';
    }
  }

  function renderPackBanner() {
    var cur = selectedAgent();
    var txt = $('stPackText'), btn = $('btnInstallPack');
    var sTxt = $('skillsPackStatus'), sBtn = $('btnSkillsInstallPack');
    var aiNote = cur ? ('当前引擎：' + cur.name + '（' + (state.model || cur.default_label || '默认') + '）')
      : '尚未配置 AI 助手（点右上角「配置助手」添加本机 CLI 或外部 API）';
    var packNote = state.pack.installed
      ? ' · AI 助手已装载 14 项工坊技能' : ' · 可一键把 14 项技能装入 AI 助手';
    if (txt) txt.textContent = aiNote + packNote;
    if (btn) btn.hidden = !!state.pack.installed;
    if (sTxt) {
      sTxt.textContent = state.pack.installed
        ? '已安装到全局 AI 助手技能包：在任意页面打开 AI 助手，输入 /全流程导演 等即可直接调用。'
        : '尚未装入全局 AI 助手：点击右侧按钮一键装载 14 项技能。';
    }
    if (sBtn) sBtn.textContent = state.pack.installed ? '已安装（重新同步）' : '一键安装到 AI 助手';
  }

  async function installFilmPack(replace) {
    try {
      await api('/api/prompt-skills/packs', 'POST', {
        source_dir: state.pack.source || 'builtin:ty-film-lab', replace: !!replace
      });
      state.pack.installed = true;
      renderPackBanner();
      toast('已装入「听音视频工坊」14 项技能');
    } catch (e) {
      if (String(errText(e)).indexOf('已存在') >= 0 && !replace) return installFilmPack(true);
      toast('安装失败：' + errText(e));
    }
  }

  /* ------------------------ 视图 1：分步创作流水线 ------------------------ */
  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }
  function ensurePolling() {
    stopPolling();
    if (!state.project) return;
    var p = state.project;
    var activeGrid = (p.preview_grid || []).some(function (g) { return g.status === 'running' || g.status === 'waiting' || g.status === 'claiming'; });
    var activeQ = ((p.queue && p.queue.jobs) || []).some(function (j) { return j.status === 'running' || j.status === 'waiting' || j.status === 'claiming'; });
    if (!activeGrid && !activeQ) return;
    state.pollTimer = setInterval(async function () {
      if (!state.project) { stopPolling(); return; }
      var pid = state.project.id;
      try {
        if (activeGrid) await api('/api/studio/projects/' + pid + '/preview-grid');
        if (activeQ) await api('/api/studio/projects/' + pid + '/queue');
        var d = await api('/api/studio/projects/' + pid);
        applyProjectData(d);
        renderDetail();
        var stillGrid = (state.project.preview_grid || []).some(function (g) { return g.status === 'running' || g.status === 'waiting' || g.status === 'claiming'; });
        var stillQ = ((state.project.queue && state.project.queue.jobs) || []).some(function (j) { return j.status === 'running' || j.status === 'waiting' || j.status === 'claiming'; });
        if (!stillGrid && !stillQ) stopPolling();
      } catch (e) { stopPolling(); }
    }, 2500);
  }

  // 横滚条（阶段条/移动底栏）溢出时给右缘渐隐+箭头提示，滚到底自动收起；
  // 当前项先滚进可视区，免得后两阶段/设置入口屏外无提示（QA P1-3）
  function bindScrollHint(bar, wrap, active) {
    if (!bar || !wrap) return;
    var center = function () {
      if (active && bar.scrollWidth > bar.clientWidth) {
        // offsetLeft 相对共同的 offsetParent（.side / 阶段条 wrap），
        // 减掉 bar 自身偏移才是项在滚动内容里的位置
        bar.scrollLeft = Math.max(0, active.offsetLeft - bar.offsetLeft -
          (bar.clientWidth - active.offsetWidth) / 2);
      }
    };
    var sync = function () {
      var overflow = bar.scrollWidth > bar.clientWidth + 4;
      wrap.classList.toggle('has-overflow', overflow);
      wrap.classList.toggle('at-end',
        bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 4);
    };
    var ro = null;
    var refresh = function () {
      if (!bar.isConnected) { if (ro) ro.disconnect(); return; }
      center();
      sync();
    };
    bar.addEventListener('scroll', sync, { passive: true });
    // mobile.css 是运行时注入的：绑定时量到的可能是注入前的桌面布局
    // （底栏还没变横滚），只量一次溢出提示永远不亮。容器尺寸一变
    // （注入生效 / 旋转 / 改窗）就重量并把当前项滚回可视区。
    if (window.ResizeObserver) {
      ro = new ResizeObserver(refresh);
      ro.observe(bar);
    } else {
      window.addEventListener('resize', refresh);
    }
    refresh();
  }

  async function loadProjects(autoOpenId) {    try {
      var d = await api('/api/studio/projects');
      state.projects = d.projects || [];
      if ($('studioCount')) $('studioCount').textContent = String(state.projects.length);
      renderProjBar();
      if (!state.projects.length) {
        state.project = null;
        renderEpisodeBar();
        $('projEmptyHero').hidden = false;
        $('projectDetail').hidden = true;
        return;
      }
      $('projEmptyHero').hidden = true;
      var targetId = autoOpenId || (state.project && state.project.id) || state.projects[0].id;
      if (!state.projects.some(function (x) { return x.id === targetId; })) targetId = state.projects[0].id;
      await openProject(targetId, !autoOpenId && !state.project);
    } catch (e) {
      toast('读取项目失败：' + errText(e));
    }
  }

  function renderProjBar() {
    var sel = $('projSelect'), right = $('projBarRight');
    if (!sel) return;
    sel.replaceChildren();
    if (!state.projects.length) {
      sel.add(new Option('暂无项目 · 在下方创建', ''));
      sel.disabled = true;
      if (right) right.innerHTML = '';
      return;
    }
    sel.disabled = false;
    state.projects.forEach(function (p) {
      sel.add(new Option(p.title + (p.locks_confirmed ? ' · 已定规格' : ''), p.id));
    });
    if (state.project) sel.value = state.project.id;
    if (right && state.project) {
      var cid = state.project.canvas_id;
      right.innerHTML = (cid
        ? '<a class="btn ghost sm" href="/h3?id=' + esc(cid) + '" target="_blank" rel="noopener">新窗口打开画布 ↗</a>'
        : '') +
        '<button class="btn ghost sm" type="button" id="btnAskProjectAi">✦ 请 AI 助手协助</button>' +
        '<button class="btn ghost sm danger" type="button" id="btnDelCurProj">删除项目</button>';
      if ($('btnAskProjectAi')) {
        $('btnAskProjectAi').addEventListener('click', function () {
          var step = FLOW_STEPS.find(function (s) { return s[0] === state.stage; }) || FLOW_STEPS[0];
          openGlobalAssistant('我正在做项目「' + state.project.title + '」的第 ' + step[1] + ' 步（' + step[2] + '），请帮我优化这一步的产出。');
        });
      }
      if ($('btnDelCurProj')) {
        $('btnDelCurProj').addEventListener('click', async function () {
          var ok = window.siteConfirm
            ? await window.siteConfirm({ title: '删除项目', message: '确定删除「' + state.project.title + '」？', danger: true })
            : window.confirm('确定删除？');
          if (!ok) return;
          await api('/api/studio/projects/' + state.project.id, 'DELETE');
          state.project = null;
          renderEpisodeBar();
          toast('项目已删除');
          loadProjects();
        });
      }
    }
  }


  /* ------------------------ 集栏 + 原文切分 ------------------------
   * 独立容器 #episodeBar（项目条下方），签名不变不重渲染：
   * 轮询刷新详情时不打断切分面板里正在编辑的整本原文。 */
  function epAfterChange(msg) {
    state.epBarSig = '';
    renderDetail();
    ensurePolling();
    setAgentContext();
    if (msg) toast(msg);
  }
  async function epActivate(eid) {
    var p = state.project;
    if (!p || state.epBusy || epIdOf(p) === eid) return;
    state.epBusy = true;
    try {
      var d = await api('/api/studio/projects/' + p.id + '/episodes/' + eid + '/activate', 'POST', {});
      await syncProjectFrom(d, p.id);
      state.runError = '';
      epAfterChange('已切换到' + epLabel(state.project) +
        ((activeEpisode(state.project) || {}).title
          ? ('《' + activeEpisode(state.project).title + '》') : ''));
    } catch (e) { toast('切换集失败：' + errText(e)); }
    finally { state.epBusy = false; }
  }
  async function epCreate() {
    var p = state.project;
    if (!p || state.epBusy) return;
    state.epBusy = true;
    try {
      var prevIds = episodesOf(p).map(function (e) { return e.id; });
      var d = await api('/api/studio/projects/' + p.id + '/episodes', 'POST', {});
      await syncProjectFrom(d, p.id);
      var eps = episodesOf(state.project);
      var fresh = (d && d.episode) ||
        eps.find(function (e) { return prevIds.indexOf(e.id) < 0; }) ||
        eps[eps.length - 1];
      /* 新建后直接进入新集（后端若已自动激活则跳过） */
      if (fresh && fresh.id && epIdOf(state.project) !== fresh.id) {
        var d2 = await api('/api/studio/projects/' + p.id + '/episodes/' + fresh.id + '/activate', 'POST', {});
        await syncProjectFrom(d2, p.id);
      }
      state.runError = '';
      epAfterChange('已新建' + epLabel(state.project) + '，剧本/分镜从本集开始');
    } catch (e) { toast('新建集失败：' + errText(e)); }
    finally { state.epBusy = false; }
  }
  async function epRename() {
    var p = state.project, ep = activeEpisode(p);
    if (!p || !ep || state.epBusy) return;
    var title = await promptAction('重命名' + epLabel(p, ep), '集标题', ep.title || '');
    if (title == null) return;
    title = String(title).trim();
    if (!title) { toast('集标题不能为空'); return; }
    if (title === (ep.title || '')) return;
    state.epBusy = true;
    try {
      var d = await api('/api/studio/projects/' + p.id + '/episodes/' + ep.id, 'PUT', { title: title });
      await syncProjectFrom(d, p.id);
      epAfterChange('已重命名为《' + title + '》');
    } catch (e) { toast('重命名失败：' + errText(e)); }
    finally { state.epBusy = false; }
  }
  async function epDelete() {
    var p = state.project, ep = activeEpisode(p), eps = episodesOf(p);
    if (!p || !ep || state.epBusy) return;
    if (eps.length <= 1) { toast('最后一集不可删除：项目至少保留一集'); return; }
    var ok = await confirmAction('删除' + epLabel(p, ep),
      '确定删除' + epLabel(p, ep) + (ep.title ? ('《' + ep.title + '》') : '') +
      '？本集的剧本、分镜与生成进度会一并删除，全集共享的规格与资产不受影响。', true);
    if (!ok) return;
    state.epBusy = true;
    try {
      var d = await api('/api/studio/projects/' + p.id + '/episodes/' + ep.id + '?confirm=true', 'DELETE');
      await syncProjectFrom(d, p.id);
      state.runError = '';
      epAfterChange('已删除该集，当前为' + epLabel(state.project));
    } catch (e) { toast('删除集失败：' + errText(e)); }
    finally { state.epBusy = false; }
  }
  async function epMove(dir) {
    var p = state.project, eps = episodesOf(p), ep = activeEpisode(p);
    if (!p || !ep || state.epBusy) return;
    var idx = eps.indexOf(ep), j = idx + dir;
    if (idx < 0 || j < 0 || j >= eps.length) return;
    var order = eps.map(function (e) { return e.id; });
    var tmp = order[idx]; order[idx] = order[j]; order[j] = tmp;
    state.epBusy = true;
    try {
      var d = await api('/api/studio/projects/' + p.id + '/episodes/reorder', 'POST', { order: order });
      await syncProjectFrom(d, p.id);
      epAfterChange('集顺序已调整，当前为' + epLabel(state.project));
    } catch (e) { toast('调整集顺序失败：' + errText(e)); }
    finally { state.epBusy = false; }
  }
  async function epSaveWholeSource() {
    var p = state.project, ta = $('epSplitSource');
    if (!p || !ta) return false;
    var payload = { source_text: ta.value };
    if (p.source_kind) payload.source_kind = p.source_kind;
    var d = await api('/api/studio/projects/' + p.id, 'PUT', payload);
    applyProjectData(d);
    state.splitDraft.source = ta.value;
    state.splitDraft.dirty = false;
    return true;
  }
  async function epSplitRun() {
    var p = state.project, ta = $('epSplitSource');
    if (!p || !ta || state.epBusy) return;
    if (!ta.value.trim()) { toast('先粘贴整本原文，再执行切分'); ta.focus(); return; }
    var draft = state.splitDraft;
    if (!draft.append) {
      var ok = await confirmAction('替换现有集',
        '切分结果将替换现有全部集，原有各集的剧本/分镜/生成进度会被清掉。确定继续？', true);
      if (!ok) return;
    }
    state.epBusy = true;
    var btn = $('epSplitRun'), msg = $('epSplitMsg');
    if (btn) { btn.disabled = true; btn.textContent = '切分中…'; }
    if (msg) msg.textContent = '正在保存整本原文并切分…';
    try {
      await epSaveWholeSource();
      var payload = {
        mode: draft.mode === 'paragraph' ? 'paragraph' : 'marker',
        paragraphs_per_episode: Math.max(1, Number(draft.per) || 5),
        append: !!draft.append
      };
      if (String(draft.marker || '').trim()) payload.marker = String(draft.marker).trim();
      var d = await api('/api/studio/projects/' + p.id + '/source/split', 'POST', payload);
      await syncProjectFrom(d, p.id);
      state.runError = '';
      var total = (d && Array.isArray(d.episodes) && d.episodes.length) ||
        episodesOf(state.project).length;
      var created = d && (d.created_count || d.created || d.count);
      epAfterChange('原文切分完成' + (created ? ('：新增 ' + created + ' 集') : '') +
        (total ? ('，共 ' + total + ' 集') : ''));
    } catch (e) {
      if (msg && msg.isConnected) msg.textContent = '切分失败：' + errText(e);
      toast('切分失败：' + errText(e));
    } finally {
      state.epBusy = false;
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '执行切分'; }
    }
  }
  function renderEpisodeBar() {
    var bar = $('episodeBar');
    if (!bar) return;
    var p = state.project;
    if (!p) {
      bar.hidden = true;
      bar.innerHTML = '';
      state.epBarSig = '';
      return;
    }
    var eps = episodesOf(p), ep = activeEpisode(p);
    var sig = JSON.stringify([p.id, p.active_episode_id || '', state.splitOpen,
      eps.map(function (e) { return [e.id, e.no, e.title || '', epBadge(e).label]; })]);
    if (sig === state.epBarSig && bar.innerHTML) { bar.hidden = false; return; }
    state.epBarSig = sig;
    bar.hidden = false;

    var chips;
    if (eps.length) {
      chips = eps.map(function (e) {
        var on = ep && e.id === ep.id;
        var badge = epBadge(e);
        var title = String(e.title || '').trim();
        var showTitle = title && title !== epLabel(p, e);
        return '<button type="button" class="st-ep-chip' + (on ? ' on' : '') + '"' +
          ' data-ep-id="' + esc(e.id) + '" role="tab" aria-selected="' + String(!!on) + '"' +
          ' title="' + esc(epLabel(p, e) + (showTitle ? ('《' + title + '》') : '') + ' · ' + badge.label) + '">' +
          '<span class="st-ep-no">' + esc(epLabel(p, e)) + '</span>' +
          (showTitle ? '<span class="st-ep-title">' + esc(title) + '</span>' : '') +
          '<span class="st-ep-badge ' + esc(badge.cls) + '">' + esc(badge.label) + '</span>' +
          '</button>';
      }).join('');
    } else {
      /* 无 episodes 的旧数据：按单集渲染，徽标取项目 stages 推导 */
      var legacyBadge = epBadge({ stages: p.stages || {}, source_text: p.source_text || '' });
      chips = '<span class="st-ep-chip on" aria-current="true">' +
        '<span class="st-ep-no">第1集</span>' +
        '<span class="st-ep-badge ' + esc(legacyBadge.cls) + '">' + esc(legacyBadge.label) + '</span></span>';
    }

    var idx = ep ? eps.indexOf(ep) : -1;
    var ops = ep
      ? '<div class="st-ep-ops"><span class="st-ep-ops-label">当前集操作</span>' +
        '<button class="btn ghost sm" type="button" data-ep-op="rename">重命名</button>' +
        '<button class="btn ghost sm" type="button" data-ep-op="up"' + (idx <= 0 ? ' disabled' : '') +
        ' title="把当前集往前挪一集">↑ 上移</button>' +
        '<button class="btn ghost sm" type="button" data-ep-op="down"' + (idx >= eps.length - 1 ? ' disabled' : '') +
        ' title="把当前集往后挪一集">↓ 下移</button>' +
        '<button class="btn ghost sm danger" type="button" data-ep-op="delete"' +
        (eps.length <= 1 ? ' title="最后一集不可删除"' : ' title="删除当前集"') + '>删除集</button>' +
        (eps.length <= 1 ? '<span class="st-hint">最后一集不可删除</span>' : '') +
        '</div>'
      : '<div class="st-ep-ops"><span class="st-hint">旧项目按单集显示；点「+ 新建集」或用「原文切分」即可启用多集。</span></div>';

    var splitHtml = '';
    if (state.splitOpen) {
      var draft = state.splitDraft;
      var srcVal = draft.source != null ? draft.source : (p.source_text || '');
      var isPara = draft.mode === 'paragraph';
      splitHtml = '<div class="st-ep-split" id="epSplitPanel">' +
        '<div class="st-ep-split-head"><b>原文切分</b>' +
        '<span class="st-hint">整本原文切成多集：每集独立剧本 / 分镜 / 生成 / 质检，规格与资产全集共享。</span></div>' +
        '<label class="st-ep-field">整本原文' +
        '<textarea id="epSplitSource" rows="8" placeholder="粘贴整本小说 / 剧本原文…">' + esc(srcVal) + '</textarea></label>' +
        '<div class="st-ep-split-grid">' +
        '<label class="st-ep-field">切分方式<select id="epSplitMode">' +
        '<option value="marker"' + (!isPara ? ' selected' : '') + '>按集标记</option>' +
        '<option value="paragraph"' + (isPara ? ' selected' : '') + '>按段落</option></select></label>' +
        '<label class="st-ep-field" data-split-row="marker"' + (isPara ? ' hidden' : '') + '>集标记（可选）' +
        '<input id="epSplitMarker" type="text" value="' + esc(draft.marker || '') + '" placeholder="留空用默认标记，如：第X集"></label>' +
        '<label class="st-ep-field" data-split-row="paragraph"' + (!isPara ? ' hidden' : '') + '>每集段落数' +
        '<input id="epSplitPer" type="number" min="1" max="200" value="' + esc(draft.per || 5) + '"></label>' +
        '<label class="st-ep-field">切分结果<select id="epSplitAppend">' +
        '<option value="append"' + (draft.append ? ' selected' : '') + '>追加到现有集之后</option>' +
        '<option value="replace"' + (!draft.append ? ' selected' : '') + '>替换现有集</option></select></label>' +
        '</div>' +
        '<div class="st-actions">' +
        '<button class="btn ghost sm" type="button" id="epSplitSave">保存整本原文</button>' +
        '<button class="btn sm" type="button" id="epSplitRun">执行切分</button>' +
        '<span class="st-hint" id="epSplitMsg" role="status"></span></div></div>';
    }

    bar.innerHTML = '<div class="st-ep-bar">' +
      '<div class="st-ep-head">' +
      '<span class="st-badge gold">集</span>' +
      '<span class="st-ep-summary">' +
      (eps.length ? ('共 ' + eps.length + ' 集 · 当前' + esc(epLabel(p, ep))) : '单集项目') +
      ' · 规格/资产全集共享</span>' +
      '<div class="st-ep-head-acts">' +
      '<button class="btn sm" type="button" id="btnNewEpisode">+ 新建集</button>' +
      '<button class="btn ghost sm" type="button" id="btnSplitToggle" aria-expanded="' +
      String(state.splitOpen) + '">' + (state.splitOpen ? '收起切分' : '原文切分') + '</button>' +
      '</div></div>' +
      '<div class="st-ep-scroll" role="tablist" aria-label="集列表">' + chips + '</div>' +
      ops + splitHtml + '</div>';

    Array.prototype.forEach.call(bar.querySelectorAll('[data-ep-id]'), function (b) {
      b.addEventListener('click', function () { epActivate(b.dataset.epId); });
    });
    Array.prototype.forEach.call(bar.querySelectorAll('[data-ep-op]'), function (b) {
      b.addEventListener('click', function () {
        var op = b.dataset.epOp;
        if (op === 'rename') epRename();
        else if (op === 'delete') epDelete();
        else if (op === 'up') epMove(-1);
        else if (op === 'down') epMove(1);
      });
    });
    $('btnNewEpisode').addEventListener('click', epCreate);
    $('btnSplitToggle').addEventListener('click', function () {
      state.splitOpen = !state.splitOpen;
      if (state.splitOpen && !state.splitDraft.dirty && state.project) {
        state.splitDraft.source = state.project.source_text || '';
      }
      state.epBarSig = '';
      renderEpisodeBar();
    });
    if (state.splitOpen) {
      var ta = $('epSplitSource');
      ta.addEventListener('input', function () {
        state.splitDraft.source = ta.value;
        state.splitDraft.dirty = true;
      });
      $('epSplitMode').addEventListener('change', function () {
        state.splitDraft.mode = this.value;
        var para = this.value === 'paragraph';
        Array.prototype.forEach.call(bar.querySelectorAll('[data-split-row]'), function (row) {
          row.hidden = (row.dataset.splitRow === 'paragraph') !== para;
        });
      });
      $('epSplitMarker').addEventListener('input', function () {
        state.splitDraft.marker = this.value;
      });
      $('epSplitPer').addEventListener('input', function () {
        state.splitDraft.per = Number(this.value) || 5;
      });
      $('epSplitAppend').addEventListener('change', function () {
        state.splitDraft.append = this.value === 'append';
      });
      $('epSplitSave').addEventListener('click', async function () {
        try { await epSaveWholeSource(); toast('整本原文已保存'); }
        catch (e) { toast('保存整本原文失败：' + errText(e)); }
      });
      $('epSplitRun').addEventListener('click', epSplitRun);
    }
    /* 当前集 chip 滚进可视区（只滚集栏自身，不动页面） */
    var sc = bar.querySelector('.st-ep-scroll');
    var activeChip = bar.querySelector('.st-ep-chip.on');
    if (sc && activeChip && sc.scrollWidth > sc.clientWidth) {
      sc.scrollLeft = Math.max(0, activeChip.offsetLeft - (sc.clientWidth - activeChip.offsetWidth) / 2);
    }
  }

  function pickInitialStage(p) {
    var st = p.stages || {};
    var epScript = epStage(p, 'script'), epBoard = epStage(p, 'board');
    var scriptDone = epScript.status === 'done' || (epScript.content || '').trim().length > 20;
    if (!scriptDone) return 'script';
    if (!(p.locks && p.locks.confirmed)) return 'lock';
    var hasAssets = st.asset && (st.asset.items || []).length > 0;
    if (!hasAssets) return 'asset';
    var hasBoard = (epBoard.items || []).length > 0;
    if (!hasBoard) return 'board';
    var anyGen = (epBoard.items || []).some(function (x) { return !!x.output_url; });
    return anyGen ? 'generate' : 'board';
  }

  function showRunError(e) {
    // 错误存 state 而不是只写 DOM：刷新项目会重渲染详情，
    // 只写 DOM 的错误会被抹掉，用户点完毫无反应（QA P1-1）
    state.runError = errText(e);
    var el = $('detailErr');
    if (el) el.textContent = state.runError;
  }

  /* 只刷新数据重渲染：不重选阶段（pickInitialStage）、不滚动，
     与 openProject（打开/切换项目）分工，错误靠 state.runError 保留 */
  async function refreshProject(id) {
    var d = await api('/api/studio/projects/' + id);
    applyProjectData(d);
    state.missing = d.missing_locks || [];
    $('projEmptyHero').hidden = true;
    $('projectDetail').hidden = false;  // 先展开，滚动提示才能量到宽度
    renderProjBar();
    renderDetail();
    setAgentContext();
    ensurePolling();
  }

  async function openProject(id, pickStep) {
    if (!state.project || state.project.id !== id) {
      state.runError = '';
      state.splitOpen = false;
      state.epBarSig = '';
      state.splitDraft = { source: null, dirty: false, mode: 'marker', marker: '', per: 5, append: true };
    }
    try {
      var d = await api('/api/studio/projects/' + id);
      applyProjectData(d);
      if (pickStep) state.stage = pickInitialStage(state.project);
      $('projEmptyHero').hidden = true;
      $('projectDetail').hidden = false;
      renderProjBar();
      renderDetail();
      setAgentContext();
      ensurePolling();
    } catch (e) {
      toast('打开项目失败：' + errText(e));
    }
  }

  function stepStatusOf(p, stepId) {
    var row = epStage(p, stepId);
    if (stepId === 'lock') return (p.locks && p.locks.confirmed) ? 'confirmed' : (row.status || 'draft');
    if (stepId === 'generate') {
      var shots = epStage(p, 'board').items || [];
      if (!shots.length) return 'empty';
      var done = shots.filter(function (s) { return !!s.output_url; }).length;
      if (done === shots.length) return 'done';
      var curEpId = epIdOf(p);
      var running = ((p.queue && p.queue.jobs) || []).some(function (j) {
        return j.kind === 'shot' && (!j.episode_id || !curEpId || j.episode_id === curEpId) &&
          (j.status === 'running' || j.status === 'waiting' || j.status === 'claiming');
      });
      return running ? 'running' : (done > 0 ? 'draft' : 'empty');
    }
    return row.status || 'empty';
  }

  /* 同步目标选择：当前绑定 / 新建 / 已有画布（双项目同画布选已有那张，
   * 整块排在已有内容下方单独成组，重复同步更新不复制）。 */
  async function openSyncDialog(p) {
    var old = $('syncCanvasDialog');
    if (old) old.remove();
    var canvases = [], listErr = '';
    try {
      var d = await api('/api/canvases?kind=h3');
      canvases = d.canvases || [];
    } catch (e) { listErr = errText(e); }
    var bound = canvases.filter(function (c) { return c.id === p.canvas_id; })[0];
    function opt(value, title, sub, checked) {
      return '<label class="st-sync-opt"><input type="radio" name="syncTarget" value="' +
        esc(value) + '"' + (checked ? ' checked' : '') + '><span><b>' + esc(title) +
        '</b><small>' + esc(sub) + '</small></span></label>';
    }
    var opts = '';
    if (p.canvas_id) {
      opts += opt(p.canvas_id,
        '当前绑定画布《' + ((bound && bound.title) || '创作台画布') + '》',
        '重复同步更新已有节点，不复制', true);
    }
    opts += opt('__new__', '新建画布',
      '新建一张《' + p.title + ' · 创作台》并改绑到它', !p.canvas_id);
    canvases.forEach(function (c) {
      if (c.id === p.canvas_id) return;
      opts += opt(c.id, '已有画布《' + (c.title || '画布') + '》',
        (c.node_count || 0) + ' 个节点 · 本项目整块排在已有内容下方、单独成组', false);
    });
    var wrap = document.createElement('div');
    wrap.id = 'syncCanvasDialog';
    wrap.className = 'st-sync-mask';
    wrap.innerHTML = '<div class="st-sync-card" role="dialog" aria-modal="true" ' +
      'aria-label="选择同步目标画布"><h3>同步到哪张画布？</h3>' +
      '<div class="st-hint">选已有画布可把多个项目放同一张画布：每个项目整块' +
      '排布、单独成组，不与别的项目混排；重复同步只更新已有节点。' +
      '同步后本项目改绑到所选画布，旧画布上的节点保留。</div>' +
      (listErr ? '<div class="st-err">画布列表没读到：' + esc(listErr) +
        '（仍可同步到当前绑定或新建）</div>' : '') +
      '<div class="st-sync-list" id="syncTargetList">' + opts + '</div>' +
      '<div class="st-err" id="syncErr"></div>' +
      '<div class="st-actions"><button class="btn" id="btnSyncConfirm">同步到所选画布</button>' +
      '<button class="btn ghost" id="btnSyncCancel">取消</button></div></div>';
    /* 挂进 .st-main：--st-* 变量与 .btn 样式都只在该作用域内 */
    (document.querySelector('.st-main') || document.body).appendChild(wrap);
    function close() {
      wrap.remove();
      document.removeEventListener('keydown', onKey);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    wrap.addEventListener('click', function (e) { if (e.target === wrap) close(); });
    $('btnSyncCancel').addEventListener('click', close);
    $('btnSyncConfirm').addEventListener('click', async function () {
      var sel = wrap.querySelector('input[name="syncTarget"]:checked');
      if (!sel) return;
      var payload = sel.value === '__new__' ? { create_new: true }
        : { target_canvas_id: sel.value };
      var btn = $('btnSyncConfirm');
      btn.disabled = true;
      try {
        var r = await api('/api/studio/projects/' + p.id + '/sync-canvas',
                          'POST', epPayload(payload));
        state.runError = '';
        close();
        toast('已同步到《' + (r.canvas_title || '画布') + '》：资产 ' +
              r.asset_nodes + ' 个、分镜 ' + r.board_nodes + ' 个节点');
        refreshProject(p.id);
      } catch (e) {
        btn.disabled = false;
        $('syncErr').textContent = errText(e);
      }
    });
  }

  function renderDetail() {
    var p = state.project;
    if (!p) { renderEpisodeBar(); return; }
    renderEpisodeBar();
    var stepper = '<div class="st-stepper" role="tablist" aria-label="6 步创作流程">' +
      FLOW_STEPS.map(function (s) {
        var st = stepStatusOf(p, s[0]);
        var ok = (st === 'done' || st === 'confirmed');
        var on = (state.stage === s[0]);
        return '<button type="button" class="st-step' + (on ? ' on' : '') + (ok ? ' ok' : '') +
          '" data-step="' + s[0] + '">' +
          '<div class="st-step-top"><span class="st-step-n">' + (ok ? '✓' : s[1]) + '</span>' +
          '<span class="st-badge ' + esc(st) + '">' + esc(STATUS_LABEL[st] || st) + '</span></div>' +
          '<div class="st-step-name">' + esc(s[2]) + '</div>' +
          '<div class="st-step-sub">' + esc(s[3]) + '</div></button>';
      }).join('') + '</div>';

    var body = '';
    if (state.stage === 'script') body = renderStep1Script(p);
    else if (state.stage === 'lock') body = renderStep2Specs(p);
    else if (state.stage === 'asset') body = renderStep3Assets(p);
    else if (state.stage === 'board') body = renderStep4Board(p);
    else if (state.stage === 'generate') body = renderStep5Generate(p);
    else body = renderStep6Qc(p);

    setAgentContext();
    $('projectDetail').innerHTML = stepper +
      '<div class="st-err" id="detailErr">' + esc(state.runError) + '</div>' + body;
    Array.prototype.forEach.call(document.querySelectorAll('[data-step]'), function (b) {
      b.addEventListener('click', function () {
        state.stage = b.dataset.step;
        state.runError = '';
        renderDetail();
        setAgentContext();
      });
    });
    bindStepEvents(p);
  }

  /* today runCall：阶段运行失败后刷新最新状态，错误靠 state.runError
     在重渲染后继续展示，不被抹掉（QA P1-1） */
  async function runCall(path) {
    state.runError = '';
    try {
      var d = await api(path, 'POST', epPayload());
      applyProjectData(d);
      renderDetail();
    } catch (e) {
      showRunError(e);
      if (state.project) {
        try { await refreshProject(state.project.id); } catch (e2) { /* 保留原错误 */ }
      }
    }
  }

  /* today QA P1-4：清空保存不标完成、不放行下游（服务端同口径兜底） */
  function stageStatusFor(content, items) {
    return (String(content || '').trim() || (items || []).length) ? 'done' : 'empty';
  }

  /* ==================== 第 1 步：想法/小说 → 剧本 ==================== */
  function renderStep1Script(p) {
    var row = epStage(p, 'script');
    var scriptText = row.content || '';
    var ep = activeEpisode(p), eps = episodesOf(p);
    /* 多集时原文框是本集原文；单集/旧数据回落整本原文，不把整本书塞进第 2 集 */
    var epSource = ep
      ? (eps.length > 1 ? (ep.source_text || '') : (ep.source_text || p.source_text || ''))
      : (p.source_text || '');
    return '<div class="st-card">' +
      '<div class="st-card-head"><div>' +
      '<h3>第 1 步 · 想法 / 小说 → 分场剧本' + (ep ? ('（' + esc(epLabel(p, ep)) + '）') : '') + '</h3>' +
      '<p>先把故事想法、小说片段或草稿写成带场次、人物、动作和台词的分场剧本，确认后再去定画幅和画风。</p>' +
      '</div><span class="st-badge ' + esc(row.status || 'empty') + '">' + esc(STATUS_LABEL[row.status || 'empty']) + '</span></div>' +
      '<div class="st-two-col">' +
      '<div class="st-panel-box">' +
      '<div class="st-wb-label-row"><b>' + (ep ? ('本集原文（' + esc(epLabel(p, ep)) + '）') : '原始素材（想法 / 小说 / 原文）') + '</b>' +
      '<select id="s1Kind" style="width:auto;height:30px;padding:0 10px;font-size:12px">' +
      [['idea', '想法'], ['novel', '小说'], ['script', '已有剧本']].map(function (o) {
        return '<option value="' + o[0] + '"' + (p.source_kind === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select></div>' +
      '<textarea id="s1Source" rows="12" placeholder="输入本集的故事想法、小说片段或原始剧本…整本原文在上方集栏「原文切分」里维护">' + esc(epSource) + '</textarea>' +
      '<div class="st-actions">' +
      '<button class="btn" type="button" id="s1AiDraft">✦ AI 助手生成分场剧本</button>' +
      '<button class="btn ghost sm" type="button" id="s1SaveSrc">仅保存本集原文</button>' +
      '<button class="btn ghost sm" type="button" id="s1AskAi">带进助手讨论剧情</button>' +
      '</div><div id="s1Msg" class="st-hint"></div>' +
      '</div>' +
      '<div class="st-panel-box">' +
      '<div class="st-wb-label-row"><b>本步产物：分场剧本（可直接修改）</b>' +
      '<span class="st-hint">' + (scriptText ? (scriptText.length + ' 字') : '等待生成或手写') + '</span></div>' +
      '<textarea id="s1Script" rows="12" placeholder="## 场1 场景名 · 时段&#10;人物：主角、配角&#10;动作：具体可见动作……&#10;台词：人物「原话」">' + esc(scriptText) + '</textarea>' +
      (row.error ? '<div class="st-err">' + esc(row.error) + '</div>' : '') +
      '</div></div>' +
      '<div class="st-confirm-bar"><div><b>确定第 1 步产物：分场剧本</b>' +
      '<small>确认后进入第 2 步设置横竖屏画幅、单镜时长、画质和画风。</small></div>' +
      '<div class="st-actions"><button class="btn ghost sm" type="button" id="s1SaveDraft">保存草稿</button>' +
      '<button class="btn" type="button" id="s1ConfirmNext">✓ 确认剧本，进入第 2 步：规格与画风 →</button></div></div>' +
      '</div>';
  }

  /* ==================== 第 2 步：规格与画风设置 ==================== */
  function renderStep2Specs(p) {
    var l = p.locks || {};
    var curAr = l.aspect || '16:9';
    var curShotDur = Number(l.shot_duration_s) || 6;
    var curQual = l.quality || '1080p';
    var presets = state.stylePresets || [];

    return '<div class="st-card">' +
      '<div class="st-card-head"><div>' +
      '<h3>第 2 步 · 分镜规格与画风设置</h3>' +
      '<p>统一确定横版/竖版、单镜时长、画质档位与整片画风，后续所有图片资产、九宫格试拍和分镜视频都会严格遵守。</p>' +
      '</div><span class="st-badge ' + (l.confirmed ? 'confirmed' : 'draft') + '">' + (l.confirmed ? '规格已锁定' : '待确认') + '</span></div>' +

      '<div class="st-spec-sec"><div class="st-spec-label">1. 画面比例（横版 / 竖版）</div>' +
      '<div class="st-aspect-grid">' +
      ASPECT_CARDS.map(function (a) {
        return '<button type="button" class="st-choice-card' + (curAr === a[0] ? ' on' : '') + '" data-ar="' + a[0] + '">' +
          '<span class="st-ar-box" style="width:' + a[3] + 'px;height:' + a[4] + 'px"></span>' +
          '<b>' + esc(a[1]) + '</b><small>' + esc(a[2]) + '</small></button>';
      }).join('') + '</div></div>' +

      '<div class="st-spec-sec"><div class="st-spec-label">2. 每个镜头默认时长</div>' +
      '<div class="st-pills">' +
      [4, 5, 6, 8, 10, 12].map(function (sec) {
        return '<button type="button" class="st-pill' + (curShotDur === sec ? ' on' : '') + '" data-sdur="' + sec + '">' + sec + ' 秒 / 镜</button>';
      }).join('') + '</div></div>' +

      '<div class="st-spec-sec"><div class="st-spec-label">3. 画质档位</div>' +
      '<div class="st-qual-grid">' +
      QUAL_CARDS.map(function (q) {
        return '<button type="button" class="st-choice-card' + (curQual === q[0] ? ' on' : '') + '" data-qual="' + q[0] + '">' +
          '<b>' + esc(q[1]) + '</b><small>' + esc(q[2]) + '</small></button>';
      }).join('') + '</div></div>' +

      '<div class="st-spec-sec"><div class="st-spec-label">4. 选择整片画风（点选卡片快速填入，也可下方自由改）</div>' +
      '<div class="st-style-grid">' +
      presets.map(function (st) {
        var on = (l.style === st.name);
        return '<button type="button" class="st-choice-card st-style-card' + (on ? ' on' : '') +
          '" data-preset-name="' + esc(st.name) + '" data-preset-genre="' + esc(st.genre) +
          '" data-preset-prompt="' + esc(st.prompt) + '">' +
          '<b>' + esc(st.name) + ' <span class="st-badge">' + esc(st.genre) + '</span></b>' +
          '<p>' + esc(st.prompt) + '</p></button>';
      }).join('') + '</div></div>' +

      '<div class="st-spec-sec"><div class="st-spec-label">5. 详细制作参数</div>' +
      '<div class="st-lock-grid">' +
      '<label>题材分类<input id="l_genre" type="text" value="' + esc(l.genre || '') + '" placeholder="如：悬疑短片 / 都市逆袭 / 国风仙侠"></label>' +
      '<label>画风名称（必填）<input id="l_style" type="text" value="' + esc(l.style || '') + '" placeholder="如：电影写实 / 日系动画"></label>' +
      '<label>成片目标总时长（秒）<input id="l_dur" type="number" min="5" max="3600" value="' + esc(l.duration_s || 60) + '"></label>' +
      '<label>镜数上限（0=按时长自动）<input id="l_maxshots" type="number" min="0" max="500" value="' + esc(l.max_shots || 0) + '"></label>' +
      '<label>生图模型（与视频分开）<select id="l_image_model">' +
      [['qwen2.1', 'Qwen2.1 定妆'], ['krea2', 'Krea2 角色'], ['moss', 'MOSS 照片感']].map(function (m) {
        return '<option value="' + m[0] + '"' + ((l.image_model || 'qwen2.1') === m[0] ? ' selected' : '') + '>' + m[1] + '</option>';
      }).join('') + '</select></label>' +
      '<label>目标视频模型<select id="l_model">' +
      [['h3', 'H3 六段式（本地 · 多图参考）'], ['seedance', 'Seedance 七段式'], ['jimeng', '即梦自然语言'], ['doubao', '豆包短句锁定'], ['qwen2.1', 'Qwen2.1 静态出图'], ['moss', 'MOSS 电影质感'], ['krea2', 'Krea2 角色']].map(function (m) {
        return '<option value="' + m[0] + '"' + ((l.model || 'h3') === m[0] ? ' selected' : '') + '>' + m[1] + '</option>';
      }).join('') + '</select></label>' +
      '<label>镜头衔接方式<select id="l_seam">' +
      [['tail-frame', '尾帧衔接（动作连贯）'], ['hard-cut', '硬切（节奏紧凑）'], ['empty-shot', '空镜过渡'], ['transition', '转场']].map(function (s) {
        return '<option value="' + s[0] + '"' + ((l.seam || 'tail-frame') === s[0] ? ' selected' : '') + '>' + s[1] + '</option>';
      }).join('') + '</select></label>' +
      '<label>类型包<select id="l_genre_pack">' +
      [['', '无'], ['combat', '战斗'], ['xuanhuan', '玄幻'], ['real', '真人写实']].map(function (o) {
        return '<option value="' + o[0] + '"' + (o[0] === (l.genre_pack || '') ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select></label>' +
      '<label style="grid-column:1/-1">画风细节提示词（自动注入到每张资产图和每个分镜）' +
      '<input id="l_sp" type="text" value="' + esc(l.style_prompt || '') + '" placeholder="例如：35mm 电影胶片，暖色窗光，克制景深，真实布料与皮肤纹理"></label>' +
      '</div><div id="s2Err" class="st-err" style="margin-top:8px"></div></div>' +
      '<div class="st-spec-sec"><div class="st-spec-label">6. 题材 / 对标助手（可选）</div>' +
      '<div class="st-hint">填想法或对标作品名，AI 给题材定位/受众/卖点/风险，写入上方锁草稿（不自动确认，仍要你点确认）。</div>' +
      '<div class="st-lock-grid" style="margin-top:8px">' +
      '<label>想法<input id="tpIdea" type="text" placeholder="留空用项目素材"></label>' +
      '<label>对标作品<input id="tpBench" type="text" placeholder="如：某爆款短剧名"></label></div>' +
      '<div class="st-actions" style="margin-top:8px"><button class="btn ghost sm" type="button" id="btnTopic">生成题材建议</button></div>' +
      '<div id="topicOut" class="st-hint"></div></div>' +

      '<div class="st-confirm-bar"><div><b>确定第 2 步产物：规格与画风锁</b>' +
      '<small>锁定后进入第 3 步提取主角/场景/道具并出九宫格先看画风效果。</small></div>' +
      '<div class="st-actions"><button class="btn ghost sm" type="button" id="s2Save">仅保存草稿</button>' +
      '<button class="btn" type="button" id="s2ConfirmNext">✓ 确认规格与画风，进入第 3 步：图片资产 →</button></div></div>' +
      '</div>';
  }

  /* ==================== 第 3 步：先出主角/场景/道具资产图 → 再垫图定调试拍 ==================== */
  function assetViewsHtml(item) {
    var views = item.views || {};
    if (isSingleSheet(item)) {
      var u = assetHeroUrl(item);
      var st = (views.sheet && views.sheet.status) || item.gen_status || '';
      var labelMap = { sheet3: '4:3 3View 三视图设定板（正面 / 侧面 / 背面全身）',
        sheet4: '16:9 四格纯图板（面部特写 + 无脸正/侧/背全身）',
        master: '单一平视主视角场景母版（纯无人空镜）',
        grid5: '16:9 五宫格场景拼接图（左 2/3 全景 + 右 1/3 四向）',
        single: '纯净单体道具静物图（严禁人手）' };
      var ph = (st === 'running' || st === 'waiting' || st === 'claiming') ? '正在生成高清设定板，请稍候…'
        : ('待出图：' + (labelMap[item.sheet_mode] || '高清资产设定板'));
      return '<div class="st-asset-sheet">' +
        (u ? '<img src="' + esc(u) + '" alt="' + esc(item.name) + '" data-zoom="' + esc(u) + '" data-cap="' + esc(item.kind + ' · ' + item.name) + '">'
           : '<span>' + esc(ph) + '</span>') +
        '</div>';
    }
    var req = reqViewsOf(item);
    return '<div class="st-asset-views">' + req.map(function (v) {
      var u = (views[v] && views[v].url) || (v === req[0] ? (item.image_url || '') : '');
      var st = (views[v] && views[v].status) || '';
      var body = u
        ? '<img src="' + esc(u) + '" alt="' + esc(item.name + ' ' + (VIEW_LABELS[v] || v)) + '" data-zoom="' + esc(u) + '" data-cap="' + esc(item.name + ' · ' + (VIEW_LABELS[v] || v)) + '">'
        : (st === 'running' || st === 'waiting' || st === 'claiming' ? '生成中…' : '待生图');
      return '<div class="st-view-slot"><div class="st-view-thumb">' + body + '</div>' +
        '<div class="st-view-cap">' + esc(VIEW_LABELS[v] || v) + '</div></div>';
    }).join('') + '</div>';
  }

  /* ------------------------ 对白配音 / 角色音色 ------------------------
   * 契约：PUT assets/{asset_id}/voice {ref_audio,template,params}
   * （asset_id="narration" 为旁白，存 project.narration_voice；
   * 角色存 item.voice；ref_audio 空=解绑）。
   * GET dialogue?episode_id= / POST dialogue/enqueue 见 loadDialoguePanel。 */
  function voiceBoxHtml(assetId, voice, title, extraClass) {
    var v = voice || {};
    var ref = v.ref_audio || '';
    return '<div class="st-voice-box' + (extraClass ? ' ' + extraClass : '') +
      '" data-voice-wrap="' + esc(assetId) + '">' +
      '<div class="st-voice-head"><b>🎙 ' + esc(title) + '</b>' +
      '<span class="st-badge ' + (ref ? 'done' : 'failed') + '">' +
      (ref ? '已绑音色' : '未绑音色') + '</span></div>' +
      '<div class="st-voice-row">' +
      '<input type="text" data-voice-ref value="' + esc(ref) +
      '" placeholder="参考音频 URL（克隆音色样本，mp3/wav）">' +
      '<button class="btn sm" type="button" data-voice-bind="' + esc(assetId) + '">' +
      (ref ? '更新绑定' : '绑定音色') + '</button>' +
      '<button class="btn ghost sm danger" type="button" data-voice-unbind="' +
      esc(assetId) + '"' + (ref ? '' : ' disabled') + '>解绑</button></div>' +
      (ref ? '<audio controls preload="metadata" src="' + esc(ref) + '"></audio>' : '') +
      (v.template ? '<div class="st-hint">配音模板：' + esc(v.template) + '</div>' : '') +
      '<div class="st-hint">绑定后第 5 步可批量生成对白配音，合成时按原声策略混入成片。</div>' +
      '</div>';
  }
  var DIALOGUE_STATUS = {
    done: '已配音', completed: '已配音', ready: '已配音', success: '已配音',
    running: '生成中', claiming: '提交中', waiting: '排队中', queued: '排队中',
    pending: '排队中', failed: '失败', error: '失败', empty: '未生成',
    none: '未生成', missing: '未生成', unbound: '未绑音色'
  };
  function dialogueStatusOf(ln) {
    var st = String((ln && ln.status) || '').toLowerCase();
    if (!st) st = (ln && ln.audio_url) ? 'done' : 'empty';
    if (ln && ln.voice_bound === false && !ln.audio_url &&
        (st === 'empty' || st === 'none' || st === 'missing')) st = 'unbound';
    return st;
  }
  function dialogueStatusClass(st) {
    if (['done', 'completed', 'ready', 'success'].indexOf(st) >= 0) return 'done';
    if (['failed', 'error', 'unbound'].indexOf(st) >= 0) return 'failed';
    if (['running', 'claiming', 'waiting', 'queued', 'pending'].indexOf(st) >= 0) return 'running';
    return '';
  }
  function dialogueLineHtml(ln) {
    var st = dialogueStatusOf(ln);
    var over = ln.over
      ? '<span class="st-badge failed">超长' +
        (ln.est_s != null ? ' ' + esc(ln.est_s) + 's' : '') +
        (ln.shot_duration_s != null ? ' / 镜头 ' + esc(ln.shot_duration_s) + 's' : '') +
        '</span>' : '';
    return '<div class="st-dialogue-line"><div class="st-dialogue-line-head">' +
      (ln.shot_no != null ? '<span class="st-badge gold">镜 ' + esc(ln.shot_no) + '</span>' : '') +
      '<b>' + esc(ln.speaker || '旁白') + '</b>' +
      '<span class="st-dialogue-text">「' + esc(ln.line || ln.text || '') + '」</span>' +
      '<span class="st-badge ' + dialogueStatusClass(st) + '">' +
      esc(DIALOGUE_STATUS[st] || st) + '</span>' + over + '</div>' +
      (ln.audio_url ? '<audio controls preload="metadata" src="' + esc(ln.audio_url) + '"></audio>' : '') +
      (ln.error ? '<div class="st-err">' + esc(ln.error) + '</div>' : '') +
      '</div>';
  }
  /* 第 4 步分镜卡台词下方：以 sh.dialogue_audio 为准展示配音状态 */
  function shotDialogueHtml(sh) {
    var arr = Array.isArray(sh.dialogue_audio) ? sh.dialogue_audio : [];
    if (arr.length) {
      return '<div class="st-dialogue-audio"><div class="st-hint">对白配音</div>' +
        '<div class="st-dialogue-list">' + arr.map(dialogueLineHtml).join('') + '</div></div>';
    }
    if (String(sh.dialogue || '').trim()) {
      return '<div class="st-hint">对白配音尚未生成，可在第 5 步批量生成（先在第 3 步绑音色）。</div>';
    }
    return '';
  }
  /* 第 6 步原声策略：duck 压低原声（默认）/ keep 保留 / mute 静音 */
  function audioPolicyOf() {
    var sel = $('s6AudioPolicy');
    var v = (sel && sel.value) || state.audioPolicy || 'duck';
    return ['keep', 'duck', 'mute'].indexOf(v) >= 0 ? v : 'duck';
  }
  function composePayload() {
    state.audioPolicy = audioPolicyOf();
    var burn = $('s6SubtitleBurn');
    if (burn) state.subtitleBurn = !!burn.checked;
    var style = $('s6SubtitleStyle');
    if (style) state.subtitleStyle = style.value || 'vertical';
    var prefix = $('s6SpeakerPrefix');
    if (prefix) state.speakerPrefix = !!prefix.checked;
    return epPayload({
      audio_policy: state.audioPolicy,
      subtitle_burn: !!state.subtitleBurn,
      subtitle_style: state.subtitleStyle || 'vertical',
      speaker_prefix: !!state.speakerPrefix
    });
  }
  /* 第 6 步字幕/BGM 区（契约见 docs/STUDIO.md §11） */
  function postPanelHtml(p) {
    var ep = activeEpisode(p) || {};
    var bgm = ep.bgm || {};
    var vol = bgm.volume != null ? bgm.volume : 0.25;
    return '<div class="st-post-box">' +
      '<div class="st-wb-label-row"><b>③ 字幕</b>' +
      '<label class="st-check"><input type="checkbox" id="s6SubtitleBurn"' +
      (state.subtitleBurn ? ' checked' : '') + '> 合成时烧入字幕</label></div>' +
      '<label class="st-audio-policy">样式预设' +
      '<select id="s6SubtitleStyle">' +
      [['vertical', '竖屏短剧（底部安全区）'], ['vertical-large', '竖屏大字'],
       ['horizontal', '横屏（底部）']].map(function (o) {
        return '<option value="' + o[0] + '"' +
          ((state.subtitleStyle || 'vertical') === o[0] ? ' selected' : '') +
          '>' + o[1] + '</option>';
      }).join('') + '</select></label>' +
      '<label class="st-check"><input type="checkbox" id="s6SpeakerPrefix"' +
      (state.speakerPrefix ? ' checked' : '') + '> 字幕带说话人前缀</label>' +
      '<div class="st-actions">' +
      '<button class="btn ghost sm" type="button" id="s6ExportSrt">导出 SRT</button>' +
      '<button class="btn ghost sm" type="button" id="s6ExportAss">导出 ASS</button></div>' +
      '<div class="st-hint">字幕按对白时间轴自动生成；无对白时导出/烧入会明确报错，不出空字幕。</div>' +
      '<div class="st-wb-label-row" style="margin-top:12px"><b>④ BGM 背景音乐</b>' +
      '<span class="st-badge ' + (bgm.file ? 'done' : '') + '">' +
      (bgm.file ? '本集已设 BGM' : '本集未设 BGM') + '</span></div>' +
      '<div class="st-voice-row">' +
      '<input type="text" id="s6BgmFile" value="' + esc(bgm.file || '') +
      '" placeholder="上传或填资产库音频路径（/assets/input/bgm.mp3）">' +
      '<label class="btn ghost sm st-upload-label">上传<input type="file" id="s6BgmUpload" accept="audio/*" hidden></label></div>' +
      '<label class="st-audio-policy">音量 <span id="s6BgmVolVal">' +
      Math.round(vol * 100) + '%</span>' +
      '<input type="range" id="s6BgmVolume" min="0" max="100" value="' +
      Math.round(vol * 100) + '"></label>' +
      '<div class="st-voice-row">' +
      '<label class="st-check"><input type="checkbox" id="s6BgmLoop"' +
      (bgm.loop === false ? '' : ' checked') + '> 循环补齐</label>' +
      '<label class="st-check">淡入 <input type="number" id="s6BgmFadeIn" min="0" max="10" step="0.5" value="' +
      esc(bgm.fade_in != null ? bgm.fade_in : 1) + '">s</label>' +
      '<label class="st-check">淡出 <input type="number" id="s6BgmFadeOut" min="0" max="10" step="0.5" value="' +
      esc(bgm.fade_out != null ? bgm.fade_out : 2) + '">s</label></div>' +
      '<div class="st-actions">' +
      '<button class="btn sm" type="button" id="s6BgmSave">保存本集 BGM</button>' +
      '<button class="btn ghost sm danger" type="button" id="s6BgmClear"' +
      (bgm.file ? '' : ' disabled') + '>清除</button></div>' +
      (bgm.file ? '<audio controls preload="metadata" src="' + esc(bgm.file) + '"></audio>' : '') +
      '<div class="st-hint">合成时自动混入；有对白配音时 BGM 自动压低（ducking），不盖台词。</div>' +
      '<div class="st-err" id="s6PostErr"></div>' +
      '</div>';
  }

  function renderStep3Assets(p) {
    var l = p.locks || {};
    var assets = ((p.stages || {}).asset || {}).items || [];
    var grids = p.preview_grid || [];
    var filtered = state.assetTab === '全部' ? assets
      : assets.filter(function (a) { return a.kind === state.assetTab; });
    var readyCount = assets.filter(function (a) {
      return reqViewsOf(a).every(function (v) { return (a.views && a.views[v] && a.views[v].url) || (v === reqViewsOf(a)[0] && a.image_url); });
    }).length;
    var readyCore = assets.filter(function (a) {
      return (a.kind === '角色' || a.kind === '场景') && !!assetHeroUrl(a);
    });
    var corePending = assets.filter(function (a) {
      return (a.kind === '角色' || a.kind === '场景') && !assetHeroUrl(a);
    });
    var hasApprovedGrid = grids.some(function (g) { return g.approved; });

    var narrationHtml = (state.assetTab === '全部' || state.assetTab === '角色')
      ? voiceBoxHtml('narration', p.narration_voice, '旁白音色', 'st-narration-voice')
      : '';

    /* 区块 ①（最先）：先出主角、场景与道具高质量定稿资产图 */
    var assetHtml = '<div class="st-card">' +
      '<div class="st-card-head"><div>' +
      '<h3>① 先出图片资产：主角 / 场景 / 道具设定板</h3>' +
      '<p>主角默认 4:3「3View 三视图板（2.0MP + 固定 Seed）」1 张锁死正/侧/背全貌；场景默认「单一平视主视角母版」或切「16:9 五宫格拼接图」；道具纯单体无手。已定稿 ' + readyCount + ' / ' + assets.length + ' 项。</p>' +
      '</div><div class="st-actions">' +
      '<button class="btn" type="button" id="s3ExtractAssets">✦ AI 提取主角·场景·道具三清单</button>' +
      '<button class="btn sm" type="button" id="s3GenCore"' + (corePending.length ? '' : ' disabled') + '>✦ 一键先出主角与场景图 (' + corePending.length + ')</button>' +
      '<button class="btn ghost sm" type="button" id="s3GenAllAssets"' + (assets.length ? '' : ' disabled') + '>补齐全部资产图</button>' +
      '<button class="btn ghost sm" type="button" id="s3AddAsset">+ 手动新增资产</button>' +
      '</div></div>' +
      '<div class="st-asset-tabs">' +
      ['全部', '角色', '场景', '道具'].map(function (t) {
        var cnt = t === '全部' ? assets.length : assets.filter(function (a) { return a.kind === t; }).length;
        return '<button type="button" class="st-pill' + (state.assetTab === t ? ' on' : '') + '" data-atab="' + t + '">' +
          (t === '角色' ? '主角与角色' : t) + ' (' + cnt + ')</button>';
      }).join('') + '</div>' +
      '<div id="s3AssetMsg" class="st-hint"></div>' +
      narrationHtml +
      '<div class="st-queue" id="queuePanel">队列加载中…</div>' +
      (filtered.length
        ? '<div class="st-asset-cards">' + filtered.map(function (a) {
            var modes = SHEET_MODES[a.kind] || SHEET_MODES['道具'];
            var curMode = a.sheet_mode || (a.kind === '角色' ? 'split4' : (a.kind === '场景' ? 'split2' : 'single'));
            return '<article class="st-asset-card" data-aid="' + esc(a.id) + '">' +
              '<div class="st-asset-head">' +
              '<div style="display:flex;align-items:center;gap:6px"><span class="st-badge gold">' + esc(a.kind) + '</span>' +
              '<input type="text" data-af="name" value="' + esc(a.name) + '" style="width:140px;height:28px;padding:2px 8px;font-weight:600"></div>' +
              '<span class="st-badge ' + esc(a.gen_status || (assetHeroUrl(a) ? 'done' : 'empty')) + '">' +
              esc(STATUS_LABEL[a.gen_status || (assetHeroUrl(a) ? 'done' : 'empty')] || '待生图') + '</span></div>' +
              assetViewsHtml(a) +
              '<div class="st-asset-ctrl">' +
              '<label>出图板式<select data-af="sheet_mode">' +
              modes.map(function (m) { return '<option value="' + m[0] + '"' + (curMode === m[0] ? ' selected' : '') + '>' + esc(m[1]) + '</option>'; }).join('') +
              '</select></label>' +
              '<label>固定 Seed（可复现）<div class="st-seed-row">' +
              '<input type="number" min="0" data-af="seed" value="' + esc(a.seed || '') + '" placeholder="随机">' +
              '<button class="btn ghost sm" type="button" data-roll-seed="' + esc(a.id) + '" title="随机换一个 Seed" style="padding:0 10px">🎲</button>' +
              '</div></label></div>' +
              '<label style="font-size:11.5px;color:var(--st-text2)">外观锚点（角色写年龄/骨相/记忆点/发型/服装材质；场景写 3~5 件固定物与光向）' +
              '<input type="text" data-af="anchor" value="' + esc(a.anchor || a.desc || '') + '"></label>' +
              '<label style="font-size:11.5px;color:var(--st-text2)">主体描述词（系统自动拼入板式、头身比、画风锁与防崩禁令）' +
              '<textarea rows="2" data-af="prompt">' + esc(a.prompt || '') + '</textarea></label>' +
              '<pre class="st-prompt-prev" id="aprev-' + esc(a.id) + '" hidden></pre>' +
              (a.gen_error ? '<div class="st-err">' + esc(a.gen_error) + '</div>' : '') +
              (a.kind === '角色' ? voiceBoxHtml(a.id, a.voice, '角色音色') : '') +
              '<div class="st-actions">' +
              '<button class="btn sm" type="button" data-agen="' + esc(a.id) + '">' + (assetHeroUrl(a) ? '重生资产图' : '✦ 生成资产图') + '</button>' +
              '<button class="btn ghost sm" type="button" data-aprev="' + esc(a.id) + '">查看完整提示词</button>' +
              '<button class="btn ghost sm" type="button" data-asave="' + esc(a.id) + '">保存</button>' +
              '<button class="btn ghost sm danger" type="button" data-adel="' + esc(a.id) + '">删除</button>' +
              '</div></article>';
          }).join('') + '</div>'
        : '<div class="st-empty">还没有图片资产：先点上方「AI 提取主角·场景·道具三清单」，自动拆出高辨识度角色、场景与道具并出图定稿。</div>') +
      '</div>';

    /* 区块 ②（其次）：垫上已出的主角图 + 场景图做关键镜头定调试拍 */
    var refChips = readyCore.length
      ? '<div class="st-bind-bar" style="margin-bottom:10px"><span class="st-hint">将垫入试拍的已定稿资产参考（可点击开关）：</span>' +
        readyCore.map(function (a) {
          var th = assetHeroUrl(a);
          return '<button type="button" class="st-bind-chip on" data-pref-id="' + esc(a.id) + '">' +
            (th ? '<img src="' + esc(th) + '" alt="">' : '') +
            '<span>' + esc(a.kind + '·' + a.name) + '</span></button>';
        }).join('') + '</div>'
      : '<div class="st-confirm-bar" style="margin:0 0 12px;border-color:rgba(242,200,121,.38)"><div>' +
        '<b>建议先在上方生成主角与场景资产图</b>' +
        '<small>先出完主角三视图与场景母版，再垫入这两张图做关键帧试拍，才能真正检验「这个主角放进这个场景」是否符合预期。</small></div></div>';

    var gridHtml = '<div class="st-card">' +
      '<div class="st-card-head"><div>' +
      '<h3>② 关键镜头定调试拍 / 九宫格预览（垫入已出主角与场景图验证效果）</h3>' +
      '<p>把上方刚出的主角与场景图合成到真实关键帧里，检验画风（' + esc(l.style || '未定') + ' · ' + esc(l.aspect || '16:9') + '）、人物还原度与光影氛围是否满意。</p>' +
      '</div><div class="st-actions">' +
      '<button class="btn" type="button" id="s3GenSingle">✦ 垫图生成关键镜头样片</button>' +
      '<button class="btn ghost sm" type="button" id="s3GenGrid9">生成 3×3 故事板九宫格</button>' +
      '<button class="btn ghost sm" type="button" id="s3BackStyle">不满意？回第 2 步调画风</button>' +
      '</div></div>' +
      refChips +
      '<details class="st-rule-box" style="margin-bottom:10px"><summary>自定义试拍场景动作（留空则自动按剧本+已选资产组装）</summary>' +
      '<textarea id="s3GridPrompt" rows="2" style="margin-top:8px" placeholder="例如：主角站在柜台左侧，暖色窗光洒在桌上黄铜铃上，中近景电影实拍…"></textarea></details>' +
      '<div id="s3GridMsg" class="st-hint"></div>' +
      (grids.length
        ? '<div class="st-preview-gallery">' + grids.map(function (g) {
            var img = g.url
              ? '<img src="' + esc(g.url) + '" alt="定调试拍" data-zoom="' + esc(g.url) + '" data-cap="' + esc(g.mode === 'grid9' ? '3×3 故事板九宫格' : '关键镜头定调试拍') + '">'
              : '<div class="st-hint">' + (g.status === 'failed' ? ('失败：' + esc(g.error || '')) : '正在生成试拍图，稍等片刻…') + '</div>';
            var refNote = (g.used_refs && g.used_refs.length) ? ('垫图参考：' + g.used_refs.join('、')) : '纯文生图试拍（未垫资产图）';
            return '<div class="st-preview-card' + (g.approved ? ' approved' : '') + '">' +
              '<div class="st-preview-img">' + img + '</div>' +
              '<div class="st-preview-body">' +
              '<div class="st-wb-label-row"><span class="st-badge gold">' + (g.mode === 'grid9' ? '3×3 九宫格' : '关键帧样片') + '</span>' +
              '<span class="st-badge ' + (g.approved ? 'confirmed' : g.status) + '">' + (g.approved ? '已确认符合预期' : esc(STATUS_LABEL[g.status] || g.status)) + '</span></div>' +
              '<div class="st-hint" style="font-size:11px">' + esc(refNote) + '</div>' +
              '<div class="st-preview-prompt" title="' + esc(g.prompt || '') + '">' + esc(g.prompt || '') + '</div>' +
              (g.url ? '<div class="st-actions"><button class="btn sm ' + (g.approved ? 'ok' : 'ghost') + '" type="button" data-approve-grid="' + esc(g.id) + '" data-val="' + (g.approved ? '0' : '1') + '">' +
                (g.approved ? '✓ 已确认效果满意' : '✓ 效果符合预期') + '</button></div>' : '') +
              '</div></div>';
          }).join('') + '</div>'
        : '<div class="st-empty" style="padding:18px">等上方主角与场景出图后，点「垫图生成关键镜头样片」即可直观检验合体效果。</div>') +
      '<div class="st-confirm-bar"><div><b>确定第 3 步产物：主角/场景/道具定稿资产图</b>' +
      '<small>资产完备 ' + readyCount + '/' + assets.length + (hasApprovedGrid ? ' · 定调试拍已确认 ✓' : '') + '，确认后进入第 4 步排分镜（可切画布）。</small></div>' +
      '<button class="btn" type="button" id="s3ConfirmNext">✓ 确认资产定稿，进入第 4 步：分镜设计 →</button></div>' +
      '</div>';

    return assetHtml + gridHtml;
  }

  /* ==================== 第 4 步：分镜设计（工作台 ⇄ 画布自由切换） ==================== */
  function assetMainThumb(a) {
    return assetHeroUrl(a);
  }

  /* today 生成状态/衔接徽标：claiming=提交中；seam_state 显示尾帧衔接态 */
  var GEN_LABEL = { waiting: '等待中', claiming: '提交中', running: '生成中', done: '已生成', failed: '失败' };
  function genBadge(i) {
    return i.gen_status ? '<span class="st-badge ' + esc(i.gen_status) + '">' +
      esc(GEN_LABEL[i.gen_status] || i.gen_status) + '</span>' : '';
  }
  var SEAM_CLASS = { mounted: 'done', ready: 'gold', waiting: 'waiting',
                     stale: 'failed' };
  function seamBadge(i) {
    var st = i.seam_state || {};
    if (!st.label || st.state === 'none') return '';
    var thumb = st.tail_frame_url
      ? ' <img class="st-thumb st-seam-thumb" src="' + esc(st.tail_frame_url) +
        '" alt="上段尾帧" title="上段尾帧">' : '';
    return ' <span class="st-badge ' + (SEAM_CLASS[st.state] || '') + '">' +
      esc(st.label) + '</span>' + thumb;
  }

  function renderCanvasEmbed(p, backLabel) {
    if (!p.canvas_id) {
      return '<div class="st-empty">正在同步资产与分镜节点到画布…</div>';
    }
    return '<div class="st-canvas-wrap">' +
      '<div class="st-canvas-banner">' +
      '<span>画布实时视图：左侧是图片资产节点，右侧是分镜节点并已按绑定关系连好线。你可以自由拖拽、改词、加参考图或直接单点生成。</span>' +
      '<div class="st-actions">' +
      '<button class="btn ghost sm" type="button" id="btnCanvasReadback">从画布同步回工作台</button>' +
      '<a class="btn ghost sm" href="/h3?id=' + esc(p.canvas_id) + '" target="_blank" rel="noopener">全屏新标签打开 ↗</a>' +
      '<button class="btn sm" type="button" id="btnBackList">' + esc(backLabel) + '</button>' +
      '</div></div>' +
      '<iframe class="st-canvas-frame" src="/h3?id=' + esc(p.canvas_id) + '" title="分镜画布视图"></iframe></div>';
  }

  function renderStep4Board(p) {
    var assets = ((p.stages || {}).asset || {}).items || [];
    var shots = (epStage(p, 'board').items || []);
    var row = epStage(p, 'board');
    var isCanvas = state.boardMode === 'canvas';

    var modeBar = '<div class="st-mode-bar">' +
      '<div class="st-mode-switch" role="tablist" aria-label="分镜呈现方式">' +
      '<button type="button" class="' + (!isCanvas ? 'on' : '') + '" data-bmode="list">📋 分镜工作台（列表编辑）</button>' +
      '<button type="button" class="' + (isCanvas ? 'on' : '') + '" data-bmode="canvas">🎨 画布呈现（连线排布）</button>' +
      '</div><div class="st-actions">' +
      '<button class="btn" type="button" id="s4AiBoard">✦ AI 生成分镜表</button>' +
      '<button class="btn ghost sm" type="button" id="s4AddShot">+ 新增一镜</button>' +
      '<button class="btn ghost sm" type="button" id="s4SyncCanvas">同步到画布</button>' +
      '</div></div>';

    var body = isCanvas
      ? renderCanvasEmbed(p, '切回分镜列表并回读')
      : (shots.length
        ? '<div class="st-shot-list">' + shots.map(function (sh) {
            var bound = sh.asset_names || [];
            var chips = assets.length
              ? assets.map(function (a) {
                  var on = bound.indexOf(a.name) >= 0;
                  var th = assetMainThumb(a);
                  return '<button type="button" class="st-bind-chip' + (on ? ' on' : '') +
                    '" data-bind-shot="' + esc(sh.id) + '" data-bind-name="' + esc(a.name) + '">' +
                    (th ? '<img src="' + esc(th) + '" alt="">' : '') +
                    '<span>' + esc(a.kind) + '·' + esc(a.name) + '</span></button>';
                }).join('')
              : '<span class="st-hint">暂无资产，可先回第 3 步提取主角/场景/道具</span>';
            return '<article class="st-shot-card" data-sid="' + esc(sh.id) + '">' +
              '<div class="st-shot-top"><div><span class="st-badge gold">镜 ' + esc(sh.no) + '</span> ' +
              '<span class="st-badge">' + esc(sh.duration_s || 5) + 's</span> ' +
              '<span class="st-hint" style="margin-left:6px">绑定资产 ' + bound.length + ' 项</span>' + seamBadge(sh) + '</div>' +
              '<div class="st-actions">' +
              '<button class="btn ghost sm" type="button" data-bridge>补镜导演</button>' +
              '<button class="btn ghost sm" type="button" data-ssave="' + esc(sh.id) + '">保存本镜</button>' +
              '<button class="btn ghost sm danger" type="button" data-sdel="' + esc(sh.id) + '">删除</button>' +
              '</div></div>' +
              '<div class="st-shot-fields">' +
              '<label>时长(秒)<input type="number" min="1" max="60" data-sf="duration_s" value="' + esc(sh.duration_s || 5) + '"></label>' +
              '<label>景别<input type="text" data-sf="shot" value="' + esc(sh.shot || '') + '" placeholder="中景/特写"></label>' +
              '<label>运镜<input type="text" data-sf="camera" value="' + esc(sh.camera || '') + '" placeholder="固定/推镜"></label>' +
              '<label>站位与朝向<input type="text" data-sf="blocking" value="' + esc(sh.blocking || '') + '" placeholder="人物位置、视线方向"></label>' +
              '</div>' +
              '<div class="st-shot-sub">' +
              '<label>画面动作（起势 → 落点）<textarea rows="2" data-sf="action">' + esc(sh.action || '') + '</textarea></label>' +
              '<div class="st-dialogue-col"><label>台词 / 声音<textarea rows="2" data-sf="dialogue">' + esc(sh.dialogue || '') + '</textarea></label>' +
              shotDialogueHtml(sh) + '</div>' +
              '</div>' +
              '<label style="font-size:11.5px;color:var(--st-text2)">视频生成提示词（已自动融合画风与外观锚点，可精修）' +
              '<textarea rows="2" data-sf="prompt">' + esc(sh.prompt || '') + '</textarea></label>' +
              '<div class="st-bind-bar"><span class="st-hint">本镜出镜资产（点击勾选/取消）：</span>' + chips + '</div>' +
              '</article>';
          }).join('') + '</div>'
        : '<div class="st-empty">还没有分镜：点上方「AI 生成分镜表」，将自动按第 2 步的单镜时长、画幅与第 3 步的资产生成逐镜分镜并绑定资产。</div>');

    return '<div class="st-card">' +
      '<div class="st-card-head"><div>' +
      '<h3>第 4 步 · 分镜设计' + (epLabel(p) ? ('（' + esc(epLabel(p)) + '）') : '') + '（支持工作台 ⇄ 画布自由切换）</h3>' +
      '<p>确认每个镜头的时长、动作、台词以及绑定的主角/场景/道具资产；随时可切到画布查看节点连线并双向同步。</p>' +
      '</div><span class="st-badge ' + esc(row.status || 'empty') + '">共 ' + shots.length + ' 镜</span></div>' +
      modeBar +
      (row.error ? '<div class="st-err" style="margin-bottom:10px">' + esc(row.error) + '</div>' : '') +
      '<div id="s4Msg" class="st-hint" style="margin-bottom:8px"></div>' +
      body +
      '<div class="st-confirm-bar"><div><b>确定第 4 步产物：分镜表与资产绑定</b>' +
      '<small>确认后进入第 5 步把「分镜 + 资产参考图」一起送去批量生成视频。</small></div>' +
      '<button class="btn" type="button" id="s4ConfirmNext">✓ 确认分镜，进入第 5 步：批量生成 →</button></div>' +
      '</div>';
  }

  /* ==================== 第 5 步：分镜 + 资产 → 批量生成（工作台 ⇄ 画布） ==================== */
  function renderStep5Generate(p) {
    var assets = ((p.stages || {}).asset || {}).items || [];
    var shots = (epStage(p, 'board').items || []);
    var q = p.queue || { concurrency: 1, jobs: [] };
    var isCanvas = state.genMode === 'canvas';
    var doneCount = shots.filter(function (s) { return !!s.output_url; }).length;
    var pct = shots.length ? Math.round((doneCount / shots.length) * 100) : 0;

    /* 检查本批分镜引用的资产有没有缺图的 */
    var missingViews = [];
    shots.forEach(function (sh) {
      (sh.asset_names || []).forEach(function (nm) {
        var a = assets.find(function (x) { return x.name === nm; });
        if (!a) return;
        var req = reqViewsOf(a);
        var miss = req.filter(function (v) { return !((a.views && a.views[v] && a.views[v].url) || (v === req[0] && a.image_url)); });
        if (miss.length && missingViews.indexOf(nm) < 0) missingViews.push(nm);
      });
    });

    var modeBar = '<div class="st-mode-bar">' +
      '<div class="st-mode-switch" role="tablist" aria-label="批量生成视图">' +
      '<button type="button" class="' + (!isCanvas ? 'on' : '') + '" data-gmode="list">📋 分镜+资产 批量生成台</button>' +
      '<button type="button" class="' + (isCanvas ? 'on' : '') + '" data-gmode="canvas">🎨 画布呈现（节点实时生成）</button>' +
      '</div><div class="st-actions">' +
      '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--st-text2)">并发' +
      '<select id="s5Conc" style="width:auto;height:32px;padding:0 10px">' +
      [1, 2, 4].map(function (n) { return '<option value="' + n + '"' + (Number(q.concurrency || 1) === n ? ' selected' : '') + '>' + n + ' 路</option>'; }).join('') +
      '</select></label>' +
      '<button class="btn" type="button" id="s5BatchRun"' + (shots.length ? '' : ' disabled') + '>✦ 一键批量生成全部未完成镜头</button>' +
      '<button class="btn ghost sm" type="button" id="s5Readback">回读画布成品</button>' +
      '</div></div>';

    var warnHtml = missingViews.length
      ? '<div class="st-confirm-bar" style="margin:0 0 12px;border-color:rgba(242,200,121,.4)"><div>' +
        '<b>提示：' + esc(missingViews.join('、')) + ' 还有资产定妆图未生成</b>' +
        '<small>为避免视频人物换脸或场景漂移，建议先回第 3 步把这些资产图生成完再批量生视频。</small></div>' +
        '<button class="btn ghost sm" type="button" id="s5GoAsset">去第 3 步补齐资产图 →</button></div>'
      : '';

    var body = isCanvas
      ? renderCanvasEmbed(p, '切回批量生成台并回读成品')
      : (shots.length
        ? '<div class="st-gen-list">' + shots.map(function (sh) {
            var refs = (sh.asset_names || []).map(function (nm) {
              var a = assets.find(function (x) { return x.name === nm; });
              var thumb = a ? assetMainThumb(a) : '';
              return '<div class="st-gen-ref-item">' +
                (thumb ? '<img src="' + esc(thumb) + '" alt="' + esc(nm) + '" data-zoom="' + esc(thumb) + '" data-cap="' + esc(nm) + '">'
                  : '<div class="ph">缺资产图</div>') +
                '<span>' + esc(nm) + '</span></div>';
            }).join('');
            var media = sh.output_url
              ? (/\.(png|jpg|jpeg|webp)(\?|$)/i.test(sh.output_url)
                ? '<img src="' + esc(sh.output_url) + '" alt="镜' + esc(sh.no) + '" data-zoom="' + esc(sh.output_url) + '">'
                : '<video controls preload="metadata" src="' + esc(sh.output_url) + '"></video>')
              : (sh.gen_status === 'running' || sh.gen_status === 'waiting' || sh.gen_status === 'claiming' ? '正在队列生成中…' : '待生成成品');
            return '<article class="st-gen-card">' +
              '<div class="st-gen-refs"><div class="st-wb-label-row"><b>已绑定资产参考</b><span class="st-badge">' + (sh.asset_names || []).length + ' 项</span></div>' +
              (refs ? '<div class="st-gen-ref-grid">' + refs + '</div>' : '<div class="st-hint">纯提示词生成（未绑定资产）</div>') +
              '</div>' +
              '<div style="display:flex;flex-direction:column;gap:8px">' +
              '<div class="st-wb-label-row"><div><span class="st-badge gold">镜 ' + esc(sh.no) + '</span> ' +
              '<span class="st-badge">' + esc(sh.duration_s || 5) + 's · ' + esc((p.locks || {}).aspect || '16:9') + '</span> ' +
              '<span class="st-badge">' + esc(sh.shot || '') + ' ' + esc(sh.camera || '') + '</span></div>' +
              '<span class="st-badge ' + esc(sh.gen_status || (sh.output_url ? 'done' : 'empty')) + '">' + esc(STATUS_LABEL[sh.gen_status || (sh.output_url ? 'done' : 'empty')]) + '</span>' + seamBadge(sh) + '</div>' +
              '<div style="font-size:13px;line-height:1.6;color:var(--st-text)">' + esc(sh.prompt || sh.action || '') + '</div>' +
              (sh.dialogue ? '<div class="st-hint">台词：' + esc(sh.dialogue) + '</div>' : '') +
              (sh.gen_error ? '<div class="st-err">' + esc(sh.gen_error) + '</div>' : '') +
              '</div>' +
              '<div class="st-gen-media">' +
              '<div class="st-gen-player">' + media + '</div>' +
              '<div class="st-actions">' +
              '<button class="btn sm" type="button" data-gen-shot="' + esc(sh.id) + '">' + (sh.output_url ? '重新生成' : '生成本镜') + '</button>' +
              (sh.output_url ? '<a class="btn ghost sm" href="' + esc(sh.output_url) + '" target="_blank" rel="noopener">新窗口查看</a>' : '') +
              '</div></div></article>';
          }).join('') + '</div>'
        : '<div class="st-empty">还没有分镜可生成，先完成第 4 步「分镜设计」。</div>');

    return '<div class="st-card">' +
      '<div class="st-card-head"><div>' +
      '<h3>第 5 步 · 分镜 + 资产 → 批量生成' + (epLabel(p) ? ('（' + esc(epLabel(p)) + '）') : '') + '（支持切回画布）</h3>' +
      '<p>每个镜头自动携带已绑定的角色/场景/道具参考图送往生成管线；可随时切到画布精修单个节点并回读成品。</p>' +
      '</div><span class="st-badge done">已出片 ' + doneCount + ' / ' + shots.length + ' 镜</span></div>' +
      '<div class="st-qbar"><i style="width:' + pct + '%"></i></div>' +
      modeBar + warnHtml +
      '<div id="s5Msg" class="st-hint" style="margin-bottom:8px"></div>' +
      '<div class="st-queue" id="queuePanel" style="margin:0 0 12px">队列加载中…</div>' +
      '<div class="st-dialogue-panel" id="s5DialoguePanel">' +
      '<div class="st-wb-label-row"><b>🎙 对白配音（本集）</b>' +
      '<span class="st-hint">配音状态加载中…</span></div></div>' +
      body +
      '<div class="st-confirm-bar"><div><b>确定第 5 步产物：全部分镜成片</b>' +
      '<small>已完成 ' + doneCount + ' / ' + shots.length + ' 镜，满意后进入第 6 步质检与一键合成。</small></div>' +
      '<button class="btn" type="button" id="s5ConfirmNext">✓ 进入第 6 步：质检与合成成片 →</button></div>' +
      '</div>';
  }

  /* ==================== 第 6 步：质检与合成成片 ==================== */
  function renderStep6Qc(p) {
    var shots = (epStage(p, 'board').items || []);
    var qcRow = epStage(p, 'qc');
    var ready = shots.filter(function (s) { return !!s.output_url; });
    var timeline = shots.length
      ? '<div class="st-timeline">' + shots.map(function (s) {
          var box = s.output_url
            ? (/\.(png|jpg|jpeg|webp)(\?|$)/i.test(s.output_url)
              ? '<img src="' + esc(s.output_url) + '" style="width:100%;height:76px;object-fit:cover">'
              : '<video preload="metadata" src="' + esc(s.output_url) + '"></video>')
            : '<div class="ph">缺成片</div>';
          return '<div class="st-tl-clip">' + box + '<div><span>镜' + esc(s.no) + '</span><span>' + esc(s.duration_s || 5) + 's</span></div></div>';
        }).join('') + '</div>'
      : '<div class="st-hint">暂无分镜</div>';

    return '<div class="st-card">' +
      '<div class="st-card-head"><div>' +
      '<h3>第 6 步 · 质检与一键合成成片' + (epLabel(p) ? ('（' + esc(epLabel(p)) + '）') : '') + '</h3>' +
      '<p>核对全部镜头完整性与音画节奏，确认无误后一键拼接输出最终视频。</p>' +
      '</div><span class="st-badge done">就绪 ' + ready.length + ' / ' + shots.length + ' 镜</span></div>' +
      timeline +
      '<div class="st-qc-grid" style="margin-top:14px">' +
      '<div class="st-panel-box">' +
      '<div class="st-wb-label-row"><b>① 机器 + AI 全片质检</b>' +
      '<button class="btn ghost sm" type="button" id="s6RunQc">✦ 运行质检复查</button></div>' +
      '<textarea id="s6QcOut" rows="10" readonly placeholder="点击「运行质检复查」，自动检查镜号、资产引用与分镜规范…">' + esc(qcRow.content || '') + '</textarea>' +
      '</div>' +
      '<div class="st-panel-box">' +
      '<div class="st-wb-label-row"><b>② 一键合成成片 (FFmpeg)</b>' +
      '<div class="st-actions"><button class="btn sm" type="button" id="s6Compose"' + (ready.length ? '' : ' disabled') + '>✦ 合成完整成片</button>' +
      '<button class="btn ghost sm" type="button" id="s6Export">导出清单</button></div></div>' +
      '<label class="st-audio-policy">原声策略' +
      '<select id="s6AudioPolicy">' +
      [['duck', '压低原声（配音优先，默认）'], ['keep', '保留原声'], ['mute', '静音原声']].map(function (o) {
        return '<option value="' + o[0] + '"' + ((state.audioPolicy || 'duck') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select></label>' +
      '<div class="st-hint">有对白配音时按此策略处理镜头原声；无配音镜头不受影响。</div>' +
      postPanelHtml(p) +
      '<div id="s6ComposeBox" class="st-hint">' + (ready.length ? ('已准备 ' + ready.length + ' 个镜头成片，点击右上角一键按镜号拼接合成。') : '先在第 5 步生成至少一个镜头成片，再进行合成。') + '</div>' +
      '<div class="st-compose" id="composePanel">合成清单加载中…</div>' +
      '</div></div></div>';
  }

  /* ==================== 绑定 6 步交互事件 ==================== */
  function bindStepEvents(p) {
    /* Step 1 */
    if (state.stage === 'script') {
      var saveSource = async function () {
        var ep = activeEpisode(p);
        var d;
        if (ep && ep.id) {
          /* 本集原文存回本集，不覆盖整本原文（整本在集栏切分面板维护） */
          d = await api('/api/studio/projects/' + p.id + '/episodes/' + ep.id, 'PUT', {
            source_text: $('s1Source').value
          });
          await syncProjectFrom(d, p.id);
          if ($('s1Kind').value !== (state.project.source_kind || '')) {
            var kd = await api('/api/studio/projects/' + p.id, 'PUT', {
              source_kind: $('s1Kind').value
            });
            applyProjectData(kd);
          }
        } else {
          d = await api('/api/studio/projects/' + p.id, 'PUT', {
            source_kind: $('s1Kind').value, source_text: $('s1Source').value
          });
          applyProjectData(d);
        }
      };
      $('s1SaveSrc').addEventListener('click', async function () {
        try { await saveSource(); toast('本集原文已保存'); } catch (e) { toast(errText(e)); }
      });
      $('s1AskAi').addEventListener('click', function () {
        openGlobalAssistant('请帮我把下面这段素材打磨成适合短视频拍摄的分场剧本：\n' + ($('s1Source').value || ''));
      });
      $('s1AiDraft').addEventListener('click', async function () {
        $('s1AiDraft').disabled = true;
        $('s1Msg').textContent = 'AI 助手正在生成分场剧本…';
        try {
          await saveSource();
          var d = await api('/api/studio/projects/' + p.id + '/script/draft', 'POST', epPayload(agentPayload()));
          applyProjectData(d);
          renderDetail();
          toast('分场剧本已生成，可编辑微调后确认');
        } catch (e) {
          $('s1Msg').textContent = '生成失败：' + errText(e);
        } finally {
          if ($('s1AiDraft')) $('s1AiDraft').disabled = false;
        }
      });
      $('s1SaveDraft').addEventListener('click', async function () {
        try {
          await saveSource();
          var d = await api('/api/studio/projects/' + p.id + '/stages/script', 'PUT', epPayload({
            content: $('s1Script').value,
            status: $('s1Script').value.trim() ? 'draft' : 'empty'
          }));
          applyProjectData(d);
          toast('剧本草稿已保存');
        } catch (e) { toast(errText(e)); }
      });
      $('s1ConfirmNext').addEventListener('click', async function () {
        var sc = ($('s1Script').value || '').trim();
        var src = ($('s1Source').value || '').trim();
        if (!sc && !src) { $('s1Msg').textContent = '请先输入想法/小说或编写剧本'; return; }
        try {
          await saveSource();
          var d = await api('/api/studio/projects/' + p.id + '/stages/script', 'PUT', epPayload({
            content: sc || src, status: 'done'
          }));
          applyProjectData(d);
          state.stage = 'lock';
          renderDetail();
          toast('剧本已确认，进入第 2 步：规格与画风');
        } catch (e) { $('s1Msg').textContent = errText(e); }
      });
    }

    /* Step 2 */
    if (state.stage === 'lock') {
      var pick = {
        aspect: (p.locks || {}).aspect || '16:9',
        shot_duration_s: Number((p.locks || {}).shot_duration_s) || 6,
        quality: (p.locks || {}).quality || '1080p'
      };
      Array.prototype.forEach.call(document.querySelectorAll('[data-ar]'), function (b) {
        b.addEventListener('click', function () {
          pick.aspect = b.dataset.ar;
          Array.prototype.forEach.call(document.querySelectorAll('[data-ar]'), function (x) { x.classList.toggle('on', x === b); });
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-sdur]'), function (b) {
        b.addEventListener('click', function () {
          pick.shot_duration_s = Number(b.dataset.sdur);
          Array.prototype.forEach.call(document.querySelectorAll('[data-sdur]'), function (x) { x.classList.toggle('on', x === b); });
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-qual]'), function (b) {
        b.addEventListener('click', function () {
          pick.quality = b.dataset.qual;
          Array.prototype.forEach.call(document.querySelectorAll('[data-qual]'), function (x) { x.classList.toggle('on', x === b); });
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-preset-name]'), function (b) {
        b.addEventListener('click', function () {
          $('l_style').value = b.dataset.presetName;
          if (!$('l_genre').value.trim()) $('l_genre').value = b.dataset.presetGenre;
          $('l_sp').value = b.dataset.presetPrompt;
          Array.prototype.forEach.call(document.querySelectorAll('[data-preset-name]'), function (x) { x.classList.toggle('on', x === b); });
        });
      });
      var saveLock = async function (confirm) {
        $('s2Err').textContent = '';
        var payload = {
          aspect: pick.aspect,
          shot_duration_s: pick.shot_duration_s,
          quality: pick.quality,
          genre: $('l_genre').value.trim() || '剧情短片',
          style: $('l_style').value.trim(),
          style_prompt: $('l_sp').value.trim(),
          duration_s: Number($('l_dur').value) || 60,
          max_shots: Number($('l_maxshots').value) || 0,
          image_model: $('l_image_model') ? $('l_image_model').value : 'qwen2.1',
          model: $('l_model').value,
          seam: $('l_seam').value,
          genre_pack: $('l_genre_pack') ? $('l_genre_pack').value : '',
          confirm: !!confirm
        };
        try {
          var d = await api('/api/studio/projects/' + p.id + '/locks', 'PUT', payload);
          applyProjectData(d);
          renderProjBar();
          if (confirm) {
            state.stage = 'asset';
            renderDetail();
            toast('规格与画风已锁定，进入第 3 步：图片资产与九宫格试拍');
          } else {
            toast('规格草稿已保存');
          }
        } catch (e) {
          $('s2Err').textContent = errText(e);
        }
      };
      if ($('btnTopic')) $('btnTopic').addEventListener('click', async function () {
        $('topicOut').textContent = '分析中…';
        try {
          var d = await api('/api/studio/projects/' + p.id + '/topic-advice', 'POST',
            { idea: $('tpIdea').value, benchmark: $('tpBench').value });
          applyProjectData(d);
          toast((d.conflicts && d.conflicts.length)
            ? '与立项锁冲突以锁为准：' + d.conflicts.join('；')
            : '题材建议已写入锁草稿，确认无误后点确认');
          renderDetail();
        } catch (e) { $('topicOut').textContent = errText(e); }
      });
      $('s2Save').addEventListener('click', function () { saveLock(false); });
      $('s2ConfirmNext').addEventListener('click', function () { saveLock(true); });
    }

    /* Step 3 */
    if (state.stage === 'asset') {
      refreshQueue();
      var syncAssetCard = async function (aid) {
        var card = document.querySelector('[data-aid="' + aid + '"]');
        var items = (((state.project.stages || {}).asset || {}).items || []).slice();
        var hit = items.find(function (x) { return x.id === aid; });
        if (!hit || !card) return null;
        hit.name = (card.querySelector('[data-af="name"]').value || '').trim() || hit.name;
        hit.sheet_mode = card.querySelector('[data-af="sheet_mode"]').value;
        var seedVal = Number(card.querySelector('[data-af="seed"]').value);
        hit.seed = (seedVal > 0) ? Math.floor(seedVal) : 0;
        hit.anchor = card.querySelector('[data-af="anchor"]').value;
        hit.desc = hit.anchor;
        hit.prompt = card.querySelector('[data-af="prompt"]').value;
        /* hit 是 state.project 里的原对象，item.voice 原样随 items 保存，不在此增删 */
        var d = await api('/api/studio/projects/' + p.id + '/stages/asset', 'PUT', epPayload({
          content: ((state.project.stages || {}).asset || {}).content || '', items: items, status: 'done'
        }));
        applyProjectData(d);
        return hit;
      };
      var runGrid = async function (mode) {
        $('s3GridMsg').textContent = '正在提交试拍任务…';
        var refIds = Array.prototype.map.call(document.querySelectorAll('[data-pref-id].on'), function (x) { return x.dataset.prefId; });
        try {
          var d = await api('/api/studio/projects/' + p.id + '/preview-grid', 'POST', {
            mode: mode, prompt: $('s3GridPrompt').value.trim(), ref_asset_ids: refIds
          });
          state.project.preview_grid = d.preview_grid;
          renderDetail();
          ensurePolling();
          toast(mode === 'grid9' ? '3×3 故事板九宫格已提交' : '关键镜头定调试拍已提交');
        } catch (e) {
          $('s3GridMsg').textContent = errText(e);
        }
      };
      $('s3GenGrid9').addEventListener('click', function () { runGrid('grid9'); });
      $('s3GenSingle').addEventListener('click', function () { runGrid('single'); });
      $('s3BackStyle').addEventListener('click', function () { state.stage = 'lock'; renderDetail(); });
      Array.prototype.forEach.call(document.querySelectorAll('[data-pref-id]'), function (b) {
        b.addEventListener('click', function () { b.classList.toggle('on'); });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-approve-grid]'), function (b) {
        b.addEventListener('click', async function () {
          try {
            var d = await api('/api/studio/projects/' + p.id + '/preview-grid/' + b.dataset.approveGrid + '/approve', 'POST', {
              approved: b.dataset.val === '1'
            });
            state.project.preview_grid = d.preview_grid;
            renderDetail();
          } catch (e) { toast(errText(e)); }
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-atab]'), function (b) {
        b.addEventListener('click', function () { state.assetTab = b.dataset.atab; renderDetail(); });
      });
      $('s3ExtractAssets').addEventListener('click', async function () {
        $('s3ExtractAssets').disabled = true;
        $('s3AssetMsg').textContent = 'AI 正在按防网红脸与空间锚点规范提取主角、场景与道具三清单…';
        try {
          var d = await api('/api/studio/projects/' + p.id + '/stages/asset/run', 'POST', epPayload(agentPayload()));
          applyProjectData(d);
          renderDetail();
          toast('已提取主角、场景与道具三清单，接下来请先出主角与场景图');
        } catch (e) {
          $('s3AssetMsg').textContent = errText(e);
        } finally {
          if ($('s3ExtractAssets')) $('s3ExtractAssets').disabled = false;
        }
      });
      $('s3GenCore').addEventListener('click', async function () {
        var coreIds = (((state.project.stages || {}).asset || {}).items || [])
          .filter(function (a) { return (a.kind === '角色' || a.kind === '场景') && !assetHeroUrl(a); })
          .map(function (a) { return a.id; });
        if (!coreIds.length) { toast('主角与场景资产图均已出齐'); return; }
        try {
          await api('/api/studio/projects/' + p.id + '/queue', 'POST', epPayload({ kind: 'asset', item_ids: coreIds }));
          await openProject(p.id, false);
          toast('已优先将 ' + coreIds.length + ' 项主角与场景资产加入生图队列');
        } catch (e) { $('s3AssetMsg').textContent = errText(e); }
      });
      $('s3GenAllAssets').addEventListener('click', async function () {
        try {
          await api('/api/studio/projects/' + p.id + '/queue', 'POST', epPayload({ kind: 'asset' }));
          await openProject(p.id, false);
          toast('全部缺失资产图已加入生成队列');
        } catch (e) { $('s3AssetMsg').textContent = errText(e); }
      });
      $('s3AddAsset').addEventListener('click', async function () {
        var items = (((p.stages || {}).asset || {}).items || []).slice();
        var kind = state.assetTab === '全部' ? '角色' : state.assetTab;
        var mode = kind === '角色' ? 'sheet3' : (kind === '场景' ? 'master' : 'single');
        var views = mode === 'single' ? { single: { url: '', status: '' } } : { sheet: { url: '', status: '' } };
        items.push({
          id: 'a_' + Date.now().toString(36), kind: kind, name: '新' + kind,
          sheet_mode: mode, seed: Math.floor(100000 + Math.random() * 899999),
          anchor: '', desc: '', prompt: '', image_url: '', node_id: '', views: views
        });
        var d = await api('/api/studio/projects/' + p.id + '/stages/asset', 'PUT', epPayload({
          content: ((p.stages || {}).asset || {}).content || '', items: items, status: 'done'
        }));
        applyProjectData(d);
        renderDetail();
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-roll-seed]'), function (b) {
        b.addEventListener('click', function () {
          var card = b.closest('[data-aid]');
          if (card) card.querySelector('[data-af="seed"]').value = String(Math.floor(100000 + Math.random() * 899999));
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-aprev]'), function (b) {
        b.addEventListener('click', async function () {
          var aid = b.dataset.aprev;
          var pre = $('aprev-' + aid);
          if (!pre) return;
          if (!pre.hidden) { pre.hidden = true; b.textContent = '查看完整提示词'; return; }
          var card = b.closest('[data-aid]');
          var patch = card ? {
            name: card.querySelector('[data-af="name"]').value,
            sheet_mode: card.querySelector('[data-af="sheet_mode"]').value,
            seed: Number(card.querySelector('[data-af="seed"]').value) || 0,
            anchor: card.querySelector('[data-af="anchor"]').value,
            prompt: card.querySelector('[data-af="prompt"]').value
          } : {};
          try {
            var d = await api('/api/studio/projects/' + p.id + '/assets/' + aid + '/prompt-preview', 'POST', patch);
            pre.textContent = '模型：' + d.model_id + ' | 参数：' + JSON.stringify(d.params) + '\n\n' + d.prompt;
            pre.hidden = false;
            b.textContent = '收起完整提示词';
          } catch (e) { toast(errText(e)); }
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-asave]'), function (b) {
        b.addEventListener('click', async function () {
          try { await syncAssetCard(b.dataset.asave); renderDetail(); toast('资产配置已保存'); }
          catch (e) { toast(errText(e)); }
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-agen]'), function (b) {
        b.addEventListener('click', async function () {
          try {
            await syncAssetCard(b.dataset.agen);
            await api('/api/studio/projects/' + p.id + '/queue', 'POST', epPayload({ kind: 'asset', item_ids: [b.dataset.agen] }));
            await openProject(p.id, false);
            toast('资产设定板已入队生成');
          } catch (e) { toast(errText(e)); }
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-adel]'), function (b) {
        b.addEventListener('click', async function () {
          var items = (((p.stages || {}).asset || {}).items || []).filter(function (x) { return x.id !== b.dataset.adel; });
          var d = await api('/api/studio/projects/' + p.id + '/stages/asset', 'PUT', epPayload({
            content: ((p.stages || {}).asset || {}).content || '', items: items,
            status: stageStatusFor(((p.stages || {}).asset || {}).content, items)
          }));
          applyProjectData(d);
          renderDetail();
        });
      });
      var saveVoice = async function (assetId, refAudio, wrap) {
        var cur = assetId === 'narration'
          ? (state.project.narration_voice || {})
          : (((((state.project.stages || {}).asset || {}).items || [])
              .find(function (x) { return x.id === assetId; }) || {}).voice || {});
        var btns = wrap ? wrap.querySelectorAll('button') : [];
        Array.prototype.forEach.call(btns, function (x) { x.disabled = true; });
        try {
          var d = await api('/api/studio/projects/' + p.id + '/assets/' +
            encodeURIComponent(assetId) + '/voice', 'PUT', {
              ref_audio: refAudio,
              template: refAudio ? (cur.template || '') : '',
              params: refAudio ? (cur.params || {}) : {}
            });
          /* 先本地落位再刷新项目：刷新失败也不丢已绑状态 */
          if (assetId === 'narration') {
            state.project.narration_voice = refAudio
              ? { ref_audio: refAudio, template: cur.template || '', params: cur.params || {} } : null;
          } else {
            var item = (((state.project.stages || {}).asset || {}).items || [])
              .find(function (x) { return x.id === assetId; });
            if (item) item.voice = refAudio
              ? { ref_audio: refAudio, template: cur.template || '', params: cur.params || {} } : null;
          }
          try { await syncProjectFrom(d, p.id); } catch (e2) { /* 保留本地状态 */ }
          renderDetail();
          toast(refAudio ? '音色已绑定' : '音色已解绑');
        } catch (e) {
          toast('音色保存失败：' + errText(e));
          Array.prototype.forEach.call(btns, function (x) { x.disabled = false; });
        }
      };
      Array.prototype.forEach.call(document.querySelectorAll('[data-voice-bind]'), function (b) {
        b.addEventListener('click', function () {
          var wrap = b.closest('[data-voice-wrap]');
          var input = wrap ? wrap.querySelector('[data-voice-ref]') : null;
          var ref = input ? input.value.trim() : '';
          if (!ref) { toast('请先填写参考音频 URL 再绑定'); if (input) input.focus(); return; }
          saveVoice(b.dataset.voiceBind, ref, wrap);
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-voice-unbind]'), function (b) {
        b.addEventListener('click', function () {
          saveVoice(b.dataset.voiceUnbind, '', b.closest('[data-voice-wrap]'));
        });
      });
      $('s3ConfirmNext').addEventListener('click', function () {
        state.stage = 'board';
        renderDetail();
        setAgentContext();
      });
    }

    /* Step 4 */
    if (state.stage === 'board') {
      Array.prototype.forEach.call(document.querySelectorAll('[data-bmode]'), function (b) {
        b.addEventListener('click', async function () {
          var target = b.dataset.bmode;
          if (target === 'canvas') {
            $('s4Msg').textContent = '正在同步资产与分镜节点到画布…';
            try {
              var s = await api('/api/studio/projects/' + p.id + '/sync-canvas', 'POST', epPayload());
              state.project.canvas_id = s.canvas_id;
              state.boardMode = 'canvas';
              renderProjBar();
              renderDetail();
            } catch (e) { $('s4Msg').textContent = errText(e); }
          } else {
            if (p.canvas_id) {
              try { await api('/api/studio/projects/' + p.id + '/readback', 'POST', epPayload()); } catch (e) { }
            }
            state.boardMode = 'list';
            await openProject(p.id, false);
          }
        });
      });
      if ($('btnBackList')) {
        $('btnBackList').addEventListener('click', async function () {
          if (p.canvas_id) { try { await api('/api/studio/projects/' + p.id + '/readback', 'POST', epPayload()); } catch (e) { } }
          state.boardMode = 'list';
          await openProject(p.id, false);
          toast('已回读画布状态');
        });
      }
      if ($('btnCanvasReadback')) {
        $('btnCanvasReadback').addEventListener('click', async function () {
          try {
            var r = await api('/api/studio/projects/' + p.id + '/readback', 'POST', epPayload());
            toast('已从画布同步 ' + (r.matched || 0) + ' 个节点（更新 ' + (r.updated || 0) + ' 项）');
          } catch (e) { toast(errText(e)); }
        });
      }
      $('s4AiBoard').addEventListener('click', async function () {
        $('s4AiBoard').disabled = true;
        $('s4Msg').textContent = 'AI 正在按规格与资产生成分镜表…';
        try {
          var d = await api('/api/studio/projects/' + p.id + '/stages/board/run', 'POST', epPayload(agentPayload()));
          applyProjectData(d);
          renderDetail();
          toast('分镜表已生成');
        } catch (e) { $('s4Msg').textContent = errText(e); }
        finally { if ($('s4AiBoard')) $('s4AiBoard').disabled = false; }
      });
      /* 显式「同步到画布」走目标选择弹窗（当前绑定/新建/已有画布，
         双项目同画布选已有那张）；模式切换的自动同步仍直达当前绑定。 */
      $('s4SyncCanvas').addEventListener('click', function () { openSyncDialog(p); });
      $('s4AddShot').addEventListener('click', async function () {
        var items = ((epStage(p, 'board').items || [])).slice();
        var nextNo = items.length ? (Math.max.apply(null, items.map(function (x) { return Number(x.no) || 0; })) + 1) : 1;
        items.push({
          id: 'sh_' + Date.now().toString(36), no: nextNo,
          shot: '中景', camera: '固定', blocking: '', action: '', dialogue: '',
          duration_s: Number((p.locks || {}).shot_duration_s) || 6,
          asset_names: [], prompt: '', output_url: '', node_id: ''
        });
        var d = await api('/api/studio/projects/' + p.id + '/stages/board', 'PUT', epPayload({
          content: epStage(p, 'board').content || '', items: items, status: 'done'
        }));
        applyProjectData(d);
        renderDetail();
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-bind-shot]'), function (b) {
        b.addEventListener('click', async function () {
          var items = ((epStage(p, 'board').items || [])).slice();
          var hit = items.find(function (x) { return x.id === b.dataset.bindShot; });
          if (!hit) return;
          var list = (hit.asset_names || []).slice();
          var nm = b.dataset.bindName;
          var idx = list.indexOf(nm);
          if (idx >= 0) list.splice(idx, 1); else list.push(nm);
          hit.asset_names = list;
          var d = await api('/api/studio/projects/' + p.id + '/stages/board', 'PUT', epPayload({
            content: epStage(p, 'board').content || '', items: items, status: 'done'
          }));
          applyProjectData(d);
          renderDetail();
        });
      });
      document.querySelectorAll('[data-bridge]').forEach(function (b) {
        b.addEventListener('click', function () {
          b.dispatchEvent(new CustomEvent('studio:bridge', { bubbles: true, detail: state.project }));
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-ssave]'), function (b) {
        b.addEventListener('click', async function () {
          var card = b.closest('[data-sid]');
          var items = ((epStage(p, 'board').items || [])).slice();
          var hit = items.find(function (x) { return x.id === b.dataset.ssave; });
          if (!hit || !card) return;
          hit.duration_s = Number(card.querySelector('[data-sf="duration_s"]').value) || 5;
          hit.shot = card.querySelector('[data-sf="shot"]').value;
          hit.camera = card.querySelector('[data-sf="camera"]').value;
          hit.blocking = card.querySelector('[data-sf="blocking"]').value;
          hit.action = card.querySelector('[data-sf="action"]').value;
          hit.dialogue = card.querySelector('[data-sf="dialogue"]').value;
          hit.prompt = card.querySelector('[data-sf="prompt"]').value;
          var d = await api('/api/studio/projects/' + p.id + '/stages/board', 'PUT', epPayload({
            content: epStage(p, 'board').content || '', items: items, status: 'done'
          }));
          applyProjectData(d);
          toast('镜 ' + hit.no + ' 已保存');
        });
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-sdel]'), function (b) {
        b.addEventListener('click', async function () {
          var items = ((epStage(p, 'board').items || [])).filter(function (x) { return x.id !== b.dataset.sdel; });
          var d = await api('/api/studio/projects/' + p.id + '/stages/board', 'PUT', epPayload({
            content: epStage(p, 'board').content || '', items: items,
            status: stageStatusFor(epStage(p, 'board').content, items)
          }));
          applyProjectData(d);
          renderDetail();
        });
      });
      $('s4ConfirmNext').addEventListener('click', function () {
        state.stage = 'generate';
        renderDetail();
        setAgentContext();
      });
    }

    /* Step 5 */
    if (state.stage === 'generate') {
      refreshQueue();
      loadDialoguePanel(p);
      Array.prototype.forEach.call(document.querySelectorAll('[data-gmode]'), function (b) {
        b.addEventListener('click', async function () {
          var target = b.dataset.gmode;
          if (target === 'canvas') {
            $('s5Msg').textContent = '正在同步最新资产与分镜到画布…';
            try {
              var s = await api('/api/studio/projects/' + p.id + '/sync-canvas', 'POST', epPayload());
              state.project.canvas_id = s.canvas_id;
              state.genMode = 'canvas';
              renderProjBar();
              renderDetail();
            } catch (e) { $('s5Msg').textContent = errText(e); }
          } else {
            if (p.canvas_id) { try { await api('/api/studio/projects/' + p.id + '/readback', 'POST', epPayload()); } catch (e) { } }
            state.genMode = 'list';
            await openProject(p.id, false);
          }
        });
      });
      if ($('btnBackList')) {
        $('btnBackList').addEventListener('click', async function () {
          if (p.canvas_id) { try { await api('/api/studio/projects/' + p.id + '/readback', 'POST', epPayload()); } catch (e) { } }
          state.genMode = 'list';
          await openProject(p.id, false);
          toast('已从画布回读成品');
        });
      }
      if ($('btnCanvasReadback')) {
        $('btnCanvasReadback').addEventListener('click', async function () {
          try {
            var r = await api('/api/studio/projects/' + p.id + '/readback', 'POST', epPayload());
            toast('已回读 ' + (r.updated || 0) + ' 项新产物');
          } catch (e) { toast(errText(e)); }
        });
      }
      if ($('s5GoAsset')) $('s5GoAsset').addEventListener('click', function () { state.stage = 'asset'; renderDetail(); });
      $('s5BatchRun').addEventListener('click', async function () {
        $('s5Msg').textContent = '正在提交批量生成队列…';
        try {
          await api('/api/studio/projects/' + p.id + '/queue', 'POST', epPayload({
            kind: 'shot', concurrency: Number($('s5Conc').value) || 1
          }));
          await openProject(p.id, false);
          toast('批量生成队列已启动');
        } catch (e) { $('s5Msg').textContent = errText(e); }
      });
      $('s5Readback').addEventListener('click', async function () {
        try {
          var r = await api('/api/studio/projects/' + p.id + '/readback', 'POST', epPayload());
          await openProject(p.id, false);
          toast('已回读画布成品（更新 ' + (r.updated || 0) + ' 项）');
        } catch (e) { toast(errText(e)); }
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-gen-shot]'), function (b) {
        b.addEventListener('click', async function () {
          try {
            await api('/api/studio/projects/' + p.id + '/shots/' + b.dataset.genShot + '/submit', 'POST', epPayload());
            await openProject(p.id, false);
            toast('该镜已提交生成');
          } catch (e) { toast(errText(e)); }
        });
      });
      $('s5ConfirmNext').addEventListener('click', function () { state.stage = 'qc'; renderDetail(); });
    }

    /* Step 6（today 的通用 btnRun/btnSaveStage 已由各步 AI/保存按钮替代） */
    if (state.stage === 'qc') {
      loadCompose();
      if ($('s6AudioPolicy')) $('s6AudioPolicy').addEventListener('change', function () {
        state.audioPolicy = audioPolicyOf();
      });
      /* 字幕/BGM 后期区 */
      var postErr = function (e) {
        if ($('s6PostErr')) $('s6PostErr').textContent = errText(e);
        toast(errText(e));
      };
      var exportSubtitle = async function (fmt) {
        try {
          composePayload(); /* 同步开关状态 */
          var r = await api('/api/studio/projects/' + p.id + '/subtitle-export',
            'POST', epPayload({ format: fmt, speaker_prefix: !!state.speakerPrefix,
                                style: state.subtitleStyle }));
          var a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([r.content], { type: 'text/plain' }));
          a.download = r.filename; a.click();
          URL.revokeObjectURL(a.href);
          toast('字幕已导出（' + r.cues + ' 条）');
        } catch (e) { postErr(e); }
      };
      if ($('s6ExportSrt')) $('s6ExportSrt').addEventListener('click', function () { exportSubtitle('srt'); });
      if ($('s6ExportAss')) $('s6ExportAss').addEventListener('click', function () { exportSubtitle('ass'); });
      if ($('s6BgmVolume')) $('s6BgmVolume').addEventListener('input', function () {
        if ($('s6BgmVolVal')) $('s6BgmVolVal').textContent = this.value + '%';
      });
      if ($('s6BgmUpload')) $('s6BgmUpload').addEventListener('change', async function () {
        var file = this.files && this.files[0];
        if (!file) return;
        try {
          var fd = new FormData();
          fd.append('files', file);
          var res = await fetch('/api/upload', { method: 'POST', body: fd });
          var data = await res.json().catch(function () { return {}; });
          var row = data.files && data.files[0];
          if (!res.ok || !row || !row.url) {
            throw new Error((data && data.detail) || 'BGM 上传失败');
          }
          $('s6BgmFile').value = row.url;
          toast('BGM 已上传，点「保存本集 BGM」生效');
        } catch (e) { postErr(e); }
        this.value = '';
      });
      var saveBgm = async function (clear) {
        var ep = activeEpisode(p);
        if (!ep || !ep.id) { postErr(new Error('没有当前集')); return; }
        try {
          var body = clear ? { file: '' } : {
            file: $('s6BgmFile').value.trim(),
            volume: Number($('s6BgmVolume').value) / 100,
            loop: !!$('s6BgmLoop').checked,
            fade_in: Number($('s6BgmFadeIn').value),
            fade_out: Number($('s6BgmFadeOut').value)
          };
          var d = await api('/api/studio/projects/' + p.id + '/episodes/' +
            ep.id + '/bgm', 'PUT', body);
          applyProjectData(d);
          renderDetail();
          toast(clear ? '本集 BGM 已清除' : '本集 BGM 已保存，合成时自动混入');
        } catch (e) { postErr(e); }
      };
      if ($('s6BgmSave')) $('s6BgmSave').addEventListener('click', function () { saveBgm(false); });
      if ($('s6BgmClear')) $('s6BgmClear').addEventListener('click', function () { saveBgm(true); });
      $('s6RunQc').addEventListener('click', async function () {
        $('s6RunQc').disabled = true;
        try {
          var d = await api('/api/studio/projects/' + p.id + '/stages/qc/run', 'POST', epPayload(agentPayload()));
          applyProjectData(d);
          renderDetail();
          toast('质检复查已完成');
        } catch (e) { toast(errText(e)); }
        finally { if ($('s6RunQc')) $('s6RunQc').disabled = false; }
      });
      $('s6Compose').addEventListener('click', async function () {
        $('s6Compose').disabled = true;
        $('s6ComposeBox').textContent = '正在调用 FFmpeg 合成完整成片…';
        try {
          var d = await api('/api/studio/projects/' + p.id + '/compose-run', 'POST', composePayload());
          var url = d.url || d.output_url || '';
          $('s6ComposeBox').innerHTML = url
            ? '<video controls src="' + esc(url) + '" style="width:100%;border-radius:10px;background:#000"></video>' +
              '<div class="st-actions" style="margin-top:8px"><a class="btn sm" href="' + esc(url) + '" download>下载成片</a></div>'
            : '合成完成：' + esc(JSON.stringify(d));
          toast('成片合成完成');
          loadCompose();
        } catch (e) { $('s6ComposeBox').textContent = '合成失败：' + errText(e); }
        finally { if ($('s6Compose')) $('s6Compose').disabled = false; }
      });
      $('s6Export').addEventListener('click', async function () {
        try {
          var d = await api('/api/studio/projects/' + p.id + '/compose-export', 'POST', epPayload({ format: 'text' }));
          if (navigator.clipboard && d.content) await navigator.clipboard.writeText(d.content);
          toast('剪辑清单已导出并复制');
        } catch (e) { toast(errText(e)); }
      });
    }

    /* 通用图片点击放大 */
    Array.prototype.forEach.call(document.querySelectorAll('[data-zoom]'), function (img) {
      img.addEventListener('click', function () { openLightbox(img.dataset.zoom, img.dataset.cap || ''); });
    });
  }

  /* ------------------------ 视图 2：单步提示词工坊 ------------------------ */
  function filmSkills() { return state.skills.filter(function (s) { return s.stage === 'film' && s.enabled; }); }
  function filmSkillOf(id) { return filmSkills().find(function (s) { return s.id === id; }) || filmSkills()[0] || null; }
  function filmNumOf(id) { var m = /tyf-(\d+)/.exec(String(id || '')); return m ? m[1] : '--'; }

  function renderFilmNav() {
    var catsEl = $('filmCats'), listEl = $('filmSkillList');
    if (!catsEl || !listEl) return;
    catsEl.innerHTML = FILM_CAT_LIST.map(function (c) {
      return '<button type="button" data-fcat="' + esc(c) + '"' + (state.filmCat === c ? ' class="on"' : '') + '>' + esc(c) + '</button>';
    }).join('');
    Array.prototype.forEach.call(catsEl.querySelectorAll('[data-fcat]'), function (b) {
      b.addEventListener('click', function () { state.filmCat = b.dataset.fcat; renderFilmNav(); });
    });
    var q = state.filmQuery.trim().toLowerCase();
    var rows = filmSkills().filter(function (s) {
      var cat = state.filmCats[s.id] || '统筹';
      if (state.filmCat !== '全部' && cat !== state.filmCat) return false;
      return !q || (s.id + s.name + s.desc + cat).toLowerCase().indexOf(q) >= 0;
    });
    if (!rows.length) { listEl.innerHTML = '<div class="st-empty">没有匹配的工坊技能</div>'; return; }
    if (!filmSkills().some(function (s) { return s.id === state.filmSkillId; })) state.filmSkillId = rows[0].id;
    listEl.innerHTML = rows.map(function (s) {
      var on = s.id === state.filmSkillId ? ' on' : '';
      return '<button type="button" class="st-wb-item' + on + '" data-fskill="' + esc(s.id) + '">' +
        '<div class="st-wb-item-top"><span class="st-wb-num">' + esc(filmNumOf(s.id)) + '</span><b>' + esc(s.name) + '</b></div>' +
        '<small>' + esc(s.desc) + '</small></button>';
    }).join('');
    Array.prototype.forEach.call(listEl.querySelectorAll('[data-fskill]'), function (b) {
      b.addEventListener('click', function () {
        state.filmSkillId = b.dataset.fskill; renderFilmNav(); renderFilmSkillDetail();
      });
    });
  }

  function renderFilmSkillDetail() {
    var sk = filmSkillOf(state.filmSkillId);
    if (!sk) return;
    if ($('filmSkillTag')) $('filmSkillTag').textContent = sk.id;
    if ($('filmSkillCat')) $('filmSkillCat').textContent = state.filmCats[sk.id] || '统筹';
    if ($('filmSkillTitle')) $('filmSkillTitle').textContent = sk.name;
    if ($('filmHint')) $('filmHint').textContent = sk.desc;
    if ($('filmRuleText')) $('filmRuleText').textContent = sk.template || '';
    var nextId = state.nextSkill[sk.id] || '';
    var nextSk = nextId ? filmSkillOf(nextId) : null;
    if ($('filmNext')) {
      $('filmNext').textContent = nextSk ? ('→ 带入「' + nextSk.name + '」') : '→ 带入下一步';
      $('filmNext').dataset.nextSkill = nextId;
    }
    setAgentContext();
  }

  function filmMeta() {
    return {
      aspect: $('filmAspect') ? $('filmAspect').value : '16:9',
      duration: $('filmDur') ? $('filmDur').value : '',
      format_hint: $('filmFmt') ? $('filmFmt').value : ''
    };
  }
  function setFilmStatus(msg, cls) {
    var el = $('filmStatus'); if (!el) return;
    el.textContent = msg || '';
    el.className = 'st-wb-status' + (cls ? (' ' + cls) : '');
  }

  /* today 生成队列面板：claiming 计入等待、wait_reason、失败重试（QA/队列推进） */
  var queueTimer = 0;
  async function refreshQueue() {
    var p = state.project;
    var panel = $('queuePanel');
    if (!p || !panel) return;
    try {
      var d = await api('/api/studio/projects/' + p.id + '/queue' + epQuery());
      applyProjectData(d);
      var c = d.counts || {};
      var jobs = (d.queue.jobs || []).slice(-12).map(function (j) {
        return '<div>' + (j.kind === 'asset' ? '资产' : (j.kind === 'dialogue' ? '对白配音' : '镜头')) +
          (j.view ? '·' + esc(j.view) : '') + ' ' +
          esc(GEN_LABEL[j.status] || j.status) +
          (j.wait_reason ? ' <small>' + esc(j.wait_reason) + '</small>' : '') +
          (j.error ? ' <span class="st-err">' + esc(j.error) + '</span>' : '') +
          (j.status === 'failed'
            ? ' <button class="btn ghost sm" data-retry="' + esc(j.id) + '">重试</button>' : '') +
          '</div>';
      }).join('');
      panel.innerHTML = '<b>生成队列' + (epLabel(p) ? (' · ' + esc(epLabel(p))) : '') + ' ' + (d.progress != null ? d.progress : 0) +
        '%</b> 等待 ' + ((c.waiting || 0) + (c.claiming || 0)) + ' · 生成中 ' +
        (c.running || 0) + ' · 完成 ' + (c.done || 0) + ' · 失败 ' + (c.failed || 0) + jobs;
      Array.prototype.forEach.call(panel.querySelectorAll('[data-retry]'), function (b) {
        b.addEventListener('click', async function () {
          try {
            await api('/api/studio/projects/' + p.id + '/queue/jobs/' +
                      b.dataset.retry + '/retry', 'POST', {});
            state.runError = '';
            refreshQueue();
          } catch (e) { showRunError(e); }
        });
      });
      clearTimeout(queueTimer);
      if ((c.waiting || 0) + (c.claiming || 0) + (c.running || 0) > 0) {
        queueTimer = setTimeout(function () {
          if (state.project && state.project.id === p.id && $('queuePanel')) {
            refreshProject(p.id).catch(function () { /* 保留原错误 */ });
          }
        }, 4000);
      } else if ((c.done || 0) + (c.failed || 0) > 0 && !panel.dataset.notified) {
        panel.dataset.notified = '1';
        toast('生成队列全部结束：完成 ' + (c.done || 0) + '，失败 ' + (c.failed || 0));
      }
    } catch (e) { panel.textContent = errText(e); }
  }

  /* 第 5 步集级对白配音：渲染后异步拉 GET dialogue 填充，不阻塞页面；
     接口未就绪（404 等）静默降级为提示+重试，不白屏。
     seenActive：本轮轮询曾见到生成中的台词，全部结束后刷新项目
     （回填各镜 dialogue_audio）并提示。 */
  async function loadDialoguePanel(p, seenActive) {
    var panel = $('s5DialoguePanel');
    if (!p || !panel) return;
    var pid = p.id, epid = epIdOf(p);
    if (state.dialogueTimer) { clearTimeout(state.dialogueTimer); state.dialogueTimer = null; }
    var d;
    try {
      d = await api('/api/studio/projects/' + pid + '/dialogue' +
        (epid ? ('?episode_id=' + encodeURIComponent(epid)) : ''));
    } catch (e) {
      panel = $('s5DialoguePanel');
      if (panel && state.project && state.project.id === pid && state.stage === 'generate') {
        panel.innerHTML = '<div class="st-wb-label-row"><b>🎙 对白配音（本集）</b>' +
          '<button class="btn ghost sm" type="button" id="s5DialogueRetry">重新加载</button></div>' +
          '<div class="st-hint">对白配音状态暂不可用（后端接口未就绪或网络异常）：' +
          esc(errText(e)) + '。不影响镜头生成与合成。</div>';
        $('s5DialogueRetry').addEventListener('click', function () {
          loadDialoguePanel(state.project || p);
        });
      }
      return;
    }
    if (!state.project || state.project.id !== pid || state.stage !== 'generate') return;
    panel = $('s5DialoguePanel');
    if (!panel) return;
    var lines = Array.isArray(d.lines) ? d.lines : [];
    var total = (typeof d.total === 'number') ? d.total : lines.length;
    var done = (typeof d.done === 'number') ? d.done
      : lines.filter(function (x) { return dialogueStatusClass(dialogueStatusOf(x)) === 'done'; }).length;
    var active = lines.some(function (x) {
      return dialogueStatusClass(dialogueStatusOf(x)) === 'running';
    });
    var failed = lines.filter(function (x) {
      return dialogueStatusOf(x) === 'failed' || dialogueStatusOf(x) === 'error';
    }).length;
    var unbound = [];
    (Array.isArray(d.unbound) ? d.unbound : []).forEach(function (u) {
      var nm = (typeof u === 'string') ? u : ((u && (u.speaker || u.name)) || '');
      if (nm && unbound.indexOf(nm) < 0) unbound.push(nm);
    });
    if (!unbound.length) {
      lines.forEach(function (x) {
        if (x.voice_bound === false && x.speaker && unbound.indexOf(x.speaker) < 0) {
          unbound.push(x.speaker);
        }
      });
    }
    var warnings = (Array.isArray(d.warnings) ? d.warnings : []).map(function (w) {
      return (typeof w === 'string') ? w : ((w && (w.message || w.text || w.detail)) || '');
    }).filter(Boolean);
    if (!warnings.length) {
      lines.filter(function (x) { return x.over; }).forEach(function (x) {
        warnings.push('镜 ' + (x.shot_no != null ? x.shot_no : '?') + ' ' +
          (x.speaker || '旁白') + '台词预计 ' + (x.est_s != null ? x.est_s : '?') +
          's，超过镜头 ' + (x.shot_duration_s != null ? x.shot_duration_s : '?') +
          's，配音可能被截断或需拉长镜头');
      });
    }
    var pct = total ? Math.round((done / total) * 100) : 0;
    var allDone = total > 0 && done >= total;
    panel.innerHTML =
      '<div class="st-wb-label-row"><b>🎙 对白配音（本集）</b>' +
      '<span class="st-badge ' + (allDone ? 'done' : (active ? 'running' : '')) + '">' +
      '已配音 ' + done + ' / ' + total + ' 条' +
      (active ? ' · 生成中' : '') + (failed ? ' · 失败 ' + failed : '') + '</span></div>' +
      '<div class="st-qbar"><i style="width:' + pct + '%"></i></div>' +
      '<div class="st-actions">' +
      '<button class="btn sm" type="button" id="s5DialogueRun"' +
      (total ? '' : ' disabled') + '>' +
      (allDone ? '重新生成对白配音（强制重跑）' : '✦ 生成对白配音') + '</button>' +
      (total ? '' : '<span class="st-hint">本集暂无台词，先在第 4 步分镜里填写台词。</span>') +
      '</div>' +
      (unbound.length
        ? '<div class="st-dialogue-unbound"><span>⚠ 未绑音色：' + esc(unbound.join('、')) +
          '，这些台词无法配音，请先去第 3 步绑定参考音频。</span>' +
          '<button class="btn ghost sm" type="button" id="s5DialogueGoAsset">去第 3 步绑音色 →</button></div>'
        : '') +
      warnings.map(function (w) {
        return '<div class="st-dialogue-warn">⚠ ' + esc(w) + '</div>';
      }).join('') +
      (lines.length
        ? '<details class="st-dialogue-details"><summary>台词明细（' + lines.length +
          ' 条，可试听）</summary><div class="st-dialogue-list">' +
          lines.map(dialogueLineHtml).join('') + '</div></details>'
        : '');
    if ($('s5DialogueGoAsset')) {
      $('s5DialogueGoAsset').addEventListener('click', function () {
        state.stage = 'asset'; renderDetail();
      });
    }
    var runBtn = $('s5DialogueRun');
    if (runBtn) runBtn.addEventListener('click', async function () {
      var label = runBtn.textContent;
      runBtn.disabled = true;
      runBtn.textContent = '提交中…';
      try {
        var r = await api('/api/studio/projects/' + pid + '/dialogue/enqueue', 'POST',
          epPayload(allDone ? { force: true } : {}));
        applyProjectData(r);
        var n = null;
        if (r && typeof r.enqueued === 'number') n = r.enqueued;
        else if (r && typeof r.queued === 'number') n = r.queued;
        else if (r && typeof r.count === 'number') n = r.count;
        toast(n != null ? ('已提交 ' + n + ' 条对白配音') : '对白配音已提交生成');
        refreshQueue();
        loadDialoguePanel(state.project || p);
      } catch (e) {
        toast('对白配音提交失败：' + errText(e));
        if (runBtn.isConnected) { runBtn.disabled = false; runBtn.textContent = label; }
      }
    });
    if (active) {
      state.dialogueTimer = setTimeout(function () {
        if (state.project && state.project.id === pid && state.stage === 'generate') {
          loadDialoguePanel(state.project, true);
        }
      }, 4000);
    } else if (seenActive) {
      toast('对白配音已结束：完成 ' + done + ' / ' + total +
        (failed ? '，失败 ' + failed : ''));
      refreshProject(pid).catch(function () { /* 保留当前面板 */ });
    }
  }

  /* today 合成清单：接缝检查警告 + 每镜衔接标签 + 导出/合成（挂第 6 步） */
  async function loadCompose() {
    var p = state.project;
    var panel = $('composePanel');
    if (!p || !panel) return;
    try {
      var d = await api('/api/studio/projects/' + p.id + '/compose-list' + epQuery());
      var epComposeUrl = ((activeEpisode(p) || {}).compose_url) || p.compose_url;
      panel.innerHTML = '<b>合成清单' + (epLabel(p) ? (' · ' + esc(epLabel(p))) : '') + '</b> 总时长 ' + esc(d.total_duration_s) + 's · 缺失 ' +
        esc(d.missing) + ' 段' + (epComposeUrl
          ? ' · <a href="' + esc(epComposeUrl) + '">已合成成片</a>' : '') +
        (d.seam_warnings || []).map(function (w) {
          return '<div class="st-err">接缝检查：' + esc(w) + '</div>';
        }).join('') +
        (d.clips || []).map(function (c) {
          return '<div>镜' + esc(c.no) + '（' + esc(c.duration_s) + 's）' + esc(c.action) +
            (c.seam && c.seam.label ? ' <small>' + esc(c.seam.label) + '</small>' : '') +
            (c.missing ? ' <span class="missing">[缺失]</span>'
                       : ' <a href="' + esc(c.output_url) + '">片段</a>') + '</div>';
        }).join('') +
        '<div class="st-actions"><button class="btn ghost sm" type="button" id="btnExportTxt">导出清单（文本）</button>' +
        '<button class="btn ghost sm" type="button" id="btnExportJson">导出清单（JSON）</button>' +
        '<button class="btn sm" type="button" id="btnComposeRun">一键合成成片</button></div>' +
        '<div class="st-err" id="composeErr"></div>';
      var download = async function (fmt) {
        try {
          var r = await api('/api/studio/projects/' + p.id + '/compose-export',
                            'POST', epPayload({ format: fmt }));
          var a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([r.content], { type: 'text/plain' }));
          a.download = r.filename; a.click();
          URL.revokeObjectURL(a.href);
        } catch (e) { $('composeErr').textContent = errText(e); }
      };
      $('btnExportTxt').addEventListener('click', function () { download('text'); });
      $('btnExportJson').addEventListener('click', function () { download('json'); });
      $('btnComposeRun').addEventListener('click', async function () {
        this.disabled = true; this.textContent = '合成中…';
        try {
          var r = await api('/api/studio/projects/' + p.id + '/compose-run', 'POST', composePayload());
          toast('合成完成');
          await refreshProject(p.id);
          if (r.url) window.open(r.url, '_blank');
        } catch (e) { $('composeErr').textContent = errText(e); this.disabled = false; }
      });
    } catch (e) { panel.textContent = errText(e); }
  }

  async function runFilmStream() {
    if (state.streaming) return;
    var sk = filmSkillOf(state.filmSkillId);
    var text = ($('filmInput') ? $('filmInput').value : '').trim();
    if (!sk || !text) { setFilmStatus('请先输入素材再出稿', 'err'); return; }
    state.streaming = true;
    state.abortCtrl = new AbortController();
    $('filmRun').disabled = true; $('filmStop').hidden = false;
    $('filmOutput').value = ''; $('filmOutMeta').textContent = '连接 AI 助手…';
    setFilmStatus('正在流式出稿…', '');
    try {
      var res = await fetch('/api/studio/film-draft/stream', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ skill: sk.id, text: text, meta: filmMeta() }, epPayload(agentPayload()))),
        signal: state.abortCtrl.signal
      });
      if (!res.ok || !res.body) throw new Error('请求失败 (' + res.status + ')');
      var reader = res.body.getReader(), dec = new TextDecoder('utf-8'), buf = '';
      while (true) {
        var r = await reader.read();
        if (r.done) break;
        buf += dec.decode(r.value, { stream: true });
        var lines = buf.split('\n'); buf = lines.pop() || '';
        for (var i = 0; i < lines.length; i++) {
          var ln = lines[i].trim();
          if (!ln.startsWith('data:')) continue;
          var obj = null; try { obj = JSON.parse(ln.slice(5).trim()); } catch (e) { continue; }
          if (!obj) continue;
          if (obj.type === 'start') $('filmOutMeta').textContent = (obj.agent || 'AI 助手') + ' · ' + (obj.model || '');
          else if (obj.type === 'delta' && obj.text) { $('filmOutput').value += obj.text; $('filmOutput').scrollTop = $('filmOutput').scrollHeight; }
          else if (obj.type === 'done') { if (obj.text) $('filmOutput').value = obj.text; setFilmStatus('✓ 出稿完成', 'ok'); }
          else if (obj.type === 'error') throw new Error(obj.detail || '出稿失败');
        }
      }
    } catch (e) {
      setFilmStatus(e && e.name === 'AbortError' ? '已停止生成' : errText(e), e && e.name === 'AbortError' ? '' : 'err');
    } finally {
      state.streaming = false; state.abortCtrl = null;
      $('filmRun').disabled = false; $('filmStop').hidden = true;
    }
  }

  /* ------------------------ 视图 3：Skills 管理 ------------------------ */
  async function loadSkills() {
    try {
      var d = await api('/api/studio/skills');
      state.skills = d.skills || [];
      renderFilmNav(); renderFilmSkillDetail();
      renderSkillFilters(); renderSkills();
    } catch (e) {
      // 接口失败给失败态+重试，不许永久「读取中…」+ pageerror（QA P1-2）
      var list = $('skillsList');
      if (list) {
        list.innerHTML = '<div class="st-empty">Skills 读取失败：' +
          esc(errText(e)) + '<br>' +
          '<button type="button" class="btn ghost" id="btnSkillsRetry">重试</button></div>';
        $('btnSkillsRetry').addEventListener('click', loadSkills);
      }
      var pop = $('pbSkillPop');
      if (pop) pop.innerHTML = '<div class="st-empty">Skills 读取失败，稍后重试</div>';
    }
  }

  function renderSkillFilters() {
    var box = $('skillFilters'); if (!box) return;
    box.innerHTML = SKILL_CATS.filter(function (c) {
      return c[0] === 'all' || state.skills.some(function (s) { return s.stage === c[0]; });
    }).map(function (c) {
      return '<button type="button" data-skill-cat="' + c[0] + '"' + (state.skillFilter === c[0] ? ' class="on"' : '') + '>' + c[1] + '</button>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('[data-skill-cat]'), function (b) {
      b.addEventListener('click', function () { state.skillFilter = b.dataset.skillCat; renderSkillFilters(); renderSkills(); });
    });
  }

  function renderSkills() {
    var q = state.skillQuery.trim().toLowerCase();
    var list = state.skills.filter(function (s) {
      if (state.skillFilter !== 'all' && s.stage !== state.skillFilter) return false;
      return !q || (s.name + s.desc + s.id).toLowerCase().indexOf(q) >= 0;
    });
    if (!list.length) { $('skillsList').innerHTML = '<div class="st-empty">没有匹配的 Skill</div>'; return; }
    $('skillsList').innerHTML = list.map(function (s) {
      var open = !!state.skillOpen[s.id];
      return '<article class="st-skill' + (s.enabled ? '' : ' off') + '">' +
        '<div class="st-skill-top"><b>' + esc(s.name) + '</b><span class="st-badge gold">' + esc(SKILL_STAGE_LABEL[s.stage] || s.stage) + '</span></div>' +
        '<p class="st-skill-desc">' + esc(s.desc) + '</p>' +
        '<div class="st-skill-meta">' + esc(s.id) + '</div>' +
        '<div class="st-skill-tags"><span class="st-badge' + (s.enabled ? ' done' : '') + '">' + (s.enabled ? '已启用' : '已停用') + '</span>' +
        (s.customized ? '<span class="st-badge gold">已自定义</span>' : '<span class="st-badge">官方默认</span>') + '</div>' +
        '<button type="button" class="st-skill-toggle" data-sk-toggle="' + esc(s.id) + '">' + (open ? '收起模板 ↑' : '编辑模板 ↓') + '</button>' +
        (open ? '<div class="st-skill-edit"><textarea rows="6" id="sk-' + esc(s.id) + '">' + esc(s.template) + '</textarea>' +
          '<div class="st-actions" style="margin-top:8px"><label><input type="checkbox" id="sk-on-' + esc(s.id) + '"' + (s.enabled ? ' checked' : '') + '> 启用</label>' +
          '<button class="btn ghost sm" data-sk-save="' + esc(s.id) + '">保存</button>' +
          '<button class="btn ghost sm" data-sk-reset="' + esc(s.id) + '">恢复默认</button></div></div>' : '') +
        '</article>';
    }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-toggle]'), function (b) {
      b.addEventListener('click', function () { state.skillOpen[b.dataset.skToggle] = !state.skillOpen[b.dataset.skToggle]; renderSkills(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-save]'), function (b) {
      b.addEventListener('click', async function () {
        var id = b.dataset.skSave;
        try {
          var d2 = await api('/api/studio/skills/' + id, 'PUT',
            { template: $('sk-' + id).value, enabled: $('sk-on-' + id).checked });
          toast(d2.unknown_variables && d2.unknown_variables.length
            ? '已保存 Skill，注意未知变量：' + d2.unknown_variables.join(',')
            : '已保存 Skill');
          loadSkills();
        } catch (e) { toast(errText(e)); }
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-reset]'), function (b) {
      b.addEventListener('click', async function () {
        try {
          await api('/api/studio/skills/' + b.dataset.skReset + '/reset', 'POST', {});
          toast('已恢复默认'); loadSkills();
        } catch (e) { toast(errText(e)); }
      });
    });
  }

  /* ------------------------ 建项目 / 示例项目 / 弹窗 ------------------------ */
  function openNewProjectModal(kindPreset, textPreset, titlePreset) {
    $('npTitle').value = titlePreset || '';
    $('npKind').value = kindPreset || 'idea';
    $('npText').value = textPreset || '';
    $('npErr').textContent = '';
    $('newProjMask').hidden = false;
    $('npTitle').focus();
  }
  function closeNewProjectModal() { $('newProjMask').hidden = true; }

  async function createAndOpenProject(title, kind, text) {
    var d = await api('/api/studio/projects', 'POST', {
      title: (title || '').trim() || '未命名短片项目',
      source_kind: kind || 'idea', source_text: text || ''
    });
    setView('projects');
    state.stage = 'script';
    await loadProjects(d.project.id);
    toast('项目已创建，请先完成第 1 步：生成或确认剧本');
    return d.project;
  }

  async function createDoorbellSampleProject() {
    try {
      var p = await createAndOpenProject('《门铃》12 秒示例短片', 'idea', SAMPLE_STORY);
      await api('/api/studio/projects/' + p.id + '/locks', 'PUT', {
        genre: '文艺短片', aspect: '16:9', shot_duration_s: 6, quality: '1080p',
        style: '胶片文艺',
        style_prompt: '复古 16mm 胶片质感，柔和右窗暖光，低饱和暖黄与藏蓝影调，安静克制构图',
        duration_s: 12, max_shots: 4, model: 'h3', seam: 'tail-frame', confirm: false
      });
      await openProject(p.id, false);
      state.stage = 'script';
      renderDetail();
      toast('已载入《门铃》示例：点「AI 助手生成分场剧本」即可顺着 6 步体验全流程');
    } catch (e) { toast(errText(e)); }
  }

  // 三模式各自只露默认模板真收的控件（QA P0）：音频克隆没有比例/时长，
  // 参考素材框在音频模式就是必填的参考音频入口。工坊的画幅/时长是出稿
  // meta（filmMeta），不随模式隐藏；提交参数在 pbSubmit 里按契约过滤。
  function syncMode() {
    var refs = $('pbRefs');
    if (!refs) return;
    refs.placeholder = state.mode === 'audio'
      ? '参考音频 URL（必填，音色克隆用这一条念台词）'
      : '参考图 URL（可选，逗号分隔）';
  }

  /* ------------------------ 顶层事件绑定与启动 ------------------------ */
  function bindEvents() {
    Array.prototype.forEach.call(document.querySelectorAll('#stViewTabs button'), function (b) {
      b.addEventListener('click', function () { setView(b.dataset.view); });
    });
    $('stAgentSel').addEventListener('change', function () {
      state.agentId = this.value; lsSet(PREF_AGENT, state.agentId);
      var cur = selectedAgent();
      state.model = (cur && !cur.default_label && cur.models && cur.models.length) ? cur.models[0] : '';
      lsSet(PREF_MODEL, state.model); renderAiBar(); renderPackBanner();
    });
    $('stModelSel').addEventListener('change', function () {
      state.model = this.value; lsSet(PREF_MODEL, state.model); renderPackBanner();
    });
    $('btnConfigAgent').addEventListener('click', function () {
      if (window.__settingsModal && window.__settingsModal.open) window.__settingsModal.open('pipelines');
      else location.href = '/settings?tab=pipelines';
    });
    $('btnOpenChat').addEventListener('click', function () { openGlobalAssistant('', { autoSend: false }); });
    $('projSelect').addEventListener('change', function () { if (this.value) openProject(this.value, true); });
    $('btnNew').addEventListener('click', function () { openNewProjectModal('idea'); });
    $('btnQuickNovel').addEventListener('click', function () { openNewProjectModal('novel'); });
    $('btnSampleProj').addEventListener('click', createDoorbellSampleProject);
    $('heroCreate').addEventListener('click', async function () {
      try { await createAndOpenProject($('heroTitle').value, $('heroKind').value, $('heroText').value); }
      catch (e) { toast(errText(e)); }
    });
    $('heroSample').addEventListener('click', createDoorbellSampleProject);
    $('npCancel').addEventListener('click', closeNewProjectModal);
    $('npSubmit').addEventListener('click', async function () {
      $('npSubmit').disabled = true; $('npErr').textContent = '';
      try {
        await createAndOpenProject($('npTitle').value, $('npKind').value, $('npText').value);
        closeNewProjectModal();
      } catch (e) { $('npErr').textContent = errText(e); }
      finally { $('npSubmit').disabled = false; }
    });
    $('newProjMask').addEventListener('click', function (e) { if (e.target === this) closeNewProjectModal(); });
    $('lbClose').addEventListener('click', function () { $('imgLightbox').hidden = true; });
    $('imgLightbox').addEventListener('click', function (e) { if (e.target === this) $('imgLightbox').hidden = true; });

    /* 单步工坊事件 */
    $('btnInstallPack').addEventListener('click', function () { installFilmPack(false); });
    $('btnSkillsInstallPack').addEventListener('click', function () { installFilmPack(!!state.pack.installed); });
    $('btnLoadExample').addEventListener('click', function () {
      if (!state.example) return;
      $('filmInput').value = state.example.brief || '';
      $('filmOutput').value = state.example.full || '';
      $('filmOutMeta').textContent = state.example.title || '范例';
      setFilmStatus('已载入《门铃》范例', 'ok');
    });
    $('btnGoNewProj').addEventListener('click', function () {
      openNewProjectModal('idea', $('filmInput').value.trim());
    });
    $('filmSearch').addEventListener('input', function () { state.filmQuery = this.value; renderFilmNav(); });
    $('filmClearIn').addEventListener('click', function () { $('filmInput').value = ''; setFilmStatus(''); });
    $('filmRun').addEventListener('click', runFilmStream);
    $('filmStop').addEventListener('click', function () { if (state.abortCtrl) state.abortCtrl.abort(); });
    $('filmChat').addEventListener('click', function () {
      var sk = filmSkillOf(state.filmSkillId);
      var t = ($('filmInput').value || '').trim();
      openGlobalAssistant('请按「' + (sk ? sk.name : '视频工坊') + '」协助我：\n' + t, { autoSend: false });
    });
    $('filmBuild').addEventListener('click', function () {
      var sk = filmSkillOf(state.filmSkillId);
      $('filmPreview').value = (sk ? ('# ' + sk.name + '\n' + sk.template + '\n\n') : '') + ($('filmInput').value || '');
      $('filmLocal').hidden = false;
    });
    $('filmCopyLocal').addEventListener('click', function () {
      if (navigator.clipboard) navigator.clipboard.writeText($('filmPreview').value || '');
      toast('已复制完整指令');
    });
    $('filmCloseLocal').addEventListener('click', function () { $('filmLocal').hidden = true; });
    $('filmCopyOut').addEventListener('click', function () {
      if (navigator.clipboard) navigator.clipboard.writeText($('filmOutput').value || '');
      toast('已复制出稿内容');
    });
    $('filmClearOut').addEventListener('click', function () { $('filmOutput').value = ''; $('filmOutMeta').textContent = '已清空'; });
    $('filmNext').addEventListener('click', function () {
      var out = $('filmOutput').value.trim();
      if (!out) return;
      $('filmInput').value = out;
      if (this.dataset.nextSkill) { state.filmSkillId = this.dataset.nextSkill; renderFilmNav(); renderFilmSkillDetail(); }
    });
    $('filmToCanvas').addEventListener('click', async function () {
      var draft = ($('filmOutput').value || '').trim();
      if (!draft) { $('filmHandoffMsg').textContent = '右侧还没有草稿'; return; }
      $('filmHandoffMsg').textContent = '正在铺到画布…';
      try {
        var sk = filmSkillOf(state.filmSkillId);
        var d = await api('/api/studio/film-draft/to-canvas', 'POST', {
          draft: draft, title: (sk ? sk.name : '工坊') + ' · 画布', skill: sk ? sk.id : ''
        });
        $('filmHandoffMsg').innerHTML = '✓ 已铺入 ' + d.node_count + ' 个节点 · <a href="' + esc(d.url) + '" target="_blank" rel="noopener">立即打开画布 ↗</a>';
        toast('已铺到画布');
      } catch (e) { $('filmHandoffMsg').textContent = errText(e); }
    });
    $('filmToProject').addEventListener('click', function () {
      openNewProjectModal('script', $('filmOutput').value.trim() || $('filmInput').value.trim());
    });
    $('filmToggleGen').addEventListener('click', function () { $('filmGenBox').hidden = !$('filmGenBox').hidden; });
    Array.prototype.forEach.call(document.querySelectorAll('#filmGenBox .st-modes button'), function (b) {
      b.addEventListener('click', function () {
        state.mode = b.dataset.mode;
        Array.prototype.forEach.call(document.querySelectorAll('#filmGenBox .st-modes button'), function (x) { x.classList.toggle('on', x === b); });
        syncMode();
      });
    });
    syncMode();
    $('pbSubmit').addEventListener('click', async function () {
      var promptText = ($('filmOutput').value || $('filmInput').value || '').trim();
      if (!promptText) { $('pbMsg').textContent = '先准备提示词'; return; }
      var urls = $('pbRefs').value.split(/[,，]/).map(function (s) { return s.trim(); })
        .filter(Boolean);
      // 参数名对齐默认模板契约（QA P0）：图 aspect_ratio，
      // 视频再加 duration_seconds，音频克隆只收参考音（refs.audios）
      var params = {}, refs = {};
      if (state.mode === 'audio') {
        if (!urls.length) {
          $('pbMsg').textContent = '音频模式是音色克隆：先填参考音频 URL（必填），' +
            '它会用这条音色念你写的台词。';
          $('pbRefs').focus();
          return;
        }
        refs = { audios: [urls[0]] };
      } else {
        params.aspect_ratio = $('filmAspect').value;
        if (state.mode === 'video') {
          params.duration_seconds = Number($('filmDur').value) || 6;
        }
        if (urls.length) refs = { images: urls };
      }
      $('pbMsg').textContent = '提交中…';
      try {
        var d = await api('/api/studio/prompt-box/submit', 'POST', {
          mode: state.mode, prompt: promptText, refs: refs, params: params
        });
        $('pbMsg').textContent = '已提交（' + d.mode + '），任务 ' + ((d.task && (d.task.id || d.task.task_id)) || '已入队') + '，到任务记录看进度。';
      } catch (e) { $('pbMsg').textContent = errText(e); }
    });
    $('skillSearch').addEventListener('input', function () { state.skillQuery = this.value; renderSkills(); });
    window.addEventListener('focus', function () { loadBootstrap(); });
    // 移动底栏（侧栏转底栏）溢出提示：只在本页挂，不动全局 mobile 层（QA P1-3）
    var sideScroll = document.querySelector('.shell > .side .side-scroll');
    var side = document.querySelector('.shell > .side');
    bindScrollHint(sideScroll, side,
                   document.querySelector('.shell > .side .side-item.on'));
  }

  function init() {
    var embed = /[?&]embed=1/.test(location.search);
    if (embed) {
      document.body.classList.add('st-embed');
      $('skillsPanel').hidden = false;
      $('btnSkillsInstallPack').addEventListener('click', function () { installFilmPack(!!state.pack.installed); });
      $('skillSearch').addEventListener('input', function () { state.skillQuery = this.value; renderSkills(); });
      loadBootstrap(); loadSkills();
      return;
    }
    bindEvents();
    setView('projects');
    loadBootstrap();
    loadSkills();
    var q = new URLSearchParams(location.search);
    var pid = q.get('project') || '';
    if (q.get('stage')) state.stage = q.get('stage');
    loadProjects(pid);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
