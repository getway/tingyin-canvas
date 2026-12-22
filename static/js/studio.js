/* AI 创作台前端：项目/立项锁/阶段/skills/一个提示词框（docs/STUDIO.md）。
 * 原生 ES、无构建链；api/toast/esc 走 lib 统一实现，不另写一套。 */
(function () {
  'use strict';
  var esc = function (v) { return window.TingyinDOM.esc(v); };
  var api = function (p, m, b) { return window.TingyinAPI.json(p, m, b); };
  var toast = function (t) { if (window.TingyinDOM.toast) window.TingyinDOM.toast(t); };
  var STAGES = [['lock', '立项锁'], ['script', '剧本'], ['asset', '资产'],
                ['board', '分镜'], ['generate', '生成'], ['qc', '质检/合成']];
  var STATUS = { empty: '未开始', draft: '草稿', running: '运行中', done: '完成',
                 failed: '失败', stale: '待复核', confirmed: '已确认' };
  var state = { projects: [], project: null, stage: 'lock', mode: 'image',
                skills: [], skillFilter: 'all', skillQuery: '', skillOpen: {},
                runError: '' };
  var $ = function (id) { return document.getElementById(id); };

  function errText(e) {
    return (e && (e.detail || e.message)) || String(e || '出错了');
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

  async function loadProjects() {
    try {
      var d = await api('/api/studio/projects');
      state.projects = d.projects || [];
      $('studioCount').textContent = state.projects.length + ' 个项目';
      renderProjects();
    } catch (e) {
      $('projectList').innerHTML = '<div class="st-err">' + esc(errText(e)) + '</div>';
    }
  }

  var KIND_LABEL = { idea: '想法', novel: '小说', script: '剧本' };
  function renderProjects() {
    if (!state.projects.length) {
      $('projectList').innerHTML = '<div class="st-proj-empty">还没有项目。' +
        '填一个想法，就能走完整条流水线。<br>' +
        '<button type="button" class="btn" id="btnEmptyNew">新建第一个项目</button></div>';
      $('btnEmptyNew').addEventListener('click', function () { createProject(); });
      return;
    }
    $('projectList').innerHTML = state.projects.map(function (p) {
      var on = state.project && state.project.id === p.id ? ' on' : '';
      return '<button type="button" class="st-proj' + on + '" data-proj="' + esc(p.id) + '">' +
        '<b>' + esc(p.title) + '</b><span class="st-proj-meta">' +
        '<span class="st-badge gold">' + esc(KIND_LABEL[p.source_kind] || p.source_kind) + '</span>' +
        '<span class="st-badge' + (p.locks_confirmed ? ' done' : '') + '">立项锁' +
        (p.locks_confirmed ? '已确认' : '未确认') + '</span></span></button>';
    }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('[data-proj]'), function (b) {
      b.addEventListener('click', function () { openProject(b.dataset.proj); });
    });
  }

  function showRunError(e) {
    // 错误存 state 而不是只写 DOM：刷新项目会重渲染详情，
    // 只写 DOM 的错误会被抹掉，用户点完毫无反应（QA P1-1）
    state.runError = errText(e);
    var el = $('detailErr');
    if (el) el.textContent = state.runError;
  }

  async function refreshProject(id) {
    var d = await api('/api/studio/projects/' + id);
    state.project = d.project;
    state.missing = d.missing_locks || [];
    renderProjects();
    $('projectDetail').hidden = false;  // 先展开，滚动提示才能量到宽度
    renderDetail();
  }

  async function openProject(id) {
    try {
      await refreshProject(id);
      $('projectDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { toast(errText(e)); }
  }

  function setAgentContext() {
    var p = state.project;
    if (!p) { window.__studioContext = ''; return; }
    var label = (STAGES.filter(function (s) { return s[0] === state.stage; })[0] || [])[1];
    window.__studioContext = 'AI 创作台项目「' + p.title + '」，当前阶段：' + label +
      '，立项锁：' + JSON.stringify(p.locks) +
      '。请围绕当前阶段协助：改剧本/资产/分镜、解释设定、给提示词建议。';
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
                          'POST', payload);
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
    if (!p) return;
    setAgentContext();
    var stages = STAGES.map(function (s, i) {
      var row = (p.stages || {})[s[0]] || {};
      return '<button type="button" class="st-stage' + (state.stage === s[0] ? ' on' : '') +
        '" data-stage="' + s[0] + '"><span class="num">' + (i + 1) + '</span>' + s[1] +
        '<span class="st">' + esc(STATUS[row.status] || row.status || '') + '</span></button>';
    }).join('');
    $('projectDetail').innerHTML =
      '<p class="st-eyebrow">项目流水线</p>' +
      '<div class="st-card"><h3>' + esc(p.title) + '</h3>' +
      '<div class="st-hint">素材（' + esc(p.source_kind) + '）与画布同一项目：同步后资产/分镜' +
      '变成画布节点，画布精修完可回读状态。</div>' +
      '<textarea id="srcText" rows="4">' + esc(p.source_text || '') + '</textarea>' +
      '<div class="st-actions"><button class="btn ghost" id="btnSaveSrc">保存素材</button>' +
      '<button class="btn ghost" id="btnAuto">全自动跑文本阶段</button>' +
      '<button class="btn ghost" id="btnSync">同步到画布</button>' +
      (p.canvas_id ? '<a class="btn ghost" href="/h3?id=' + esc(p.canvas_id) +
        '">在画布打开</a><button class="btn ghost" id="btnReadback">回读画布状态</button>' : '') +
      '</div><div class="st-err" id="detailErr">' + esc(state.runError) +
      '</div></div>' +
      '<div class="st-stages-wrap" id="stageBarWrap">' +
      '<div class="st-stages" id="stageBar">' + stages +
      '</div></div><div id="stageBody"></div>';
    Array.prototype.forEach.call(document.querySelectorAll('[data-stage]'), function (b) {
      b.addEventListener('click', function () {
        state.stage = b.dataset.stage; state.runError = ''; renderDetail();
      });
    });
    bindScrollHint($('stageBar'), $('stageBarWrap'),
                   document.querySelector('.st-stage.on'));
    $('btnSaveSrc').addEventListener('click', async function () {
      await api('/api/studio/projects/' + p.id, 'PUT',
                { source_text: $('srcText').value });
      toast('素材已保存');
    });
    $('btnAuto').addEventListener('click', function () {
      runCall('/api/studio/projects/' + p.id + '/auto');
    });
    $('btnSync').addEventListener('click', function () { openSyncDialog(p); });
    var rb = $('btnReadback');
    if (rb) rb.addEventListener('click', async function () {
      try {
        var d = await api('/api/studio/projects/' + p.id + '/readback', 'POST', {});
        state.runError = '';
        toast('回读完成：匹配 ' + d.matched + ' 个节点，更新 ' + d.updated + ' 项');
        refreshProject(p.id);
      } catch (e) { showRunError(e); }
    });
    renderStage();
  }

  async function runCall(path) {
    state.runError = '';
    try {
      var d = await api(path, 'POST', {});
      state.project = d.project || state.project;
      renderDetail();
    } catch (e) {
      showRunError(e);
      // 刷新最新状态（阶段可能已标失败），错误靠 state.runError
      // 在重渲染后继续展示，不被抹掉（QA P1-1）
      if (state.project) {
        try { await refreshProject(state.project.id); } catch (e2) { /* 保留原错误 */ }
      }
    }
  }

  function lockForm(p) {
    var l = p.locks || {};
    function sel(id, opts, val) {
      return '<select id="' + id + '">' + opts.map(function (o) {
        return '<option' + (o === val ? ' selected' : '') + '>' + o + '</option>';
      }).join('') + '</select>';
    }
    return '<div class="st-card"><h3>立项锁（生成前确认，硬门）</h3>' +
      '<div class="st-grid">' +
      '<label>题材<input id="lkGenre" value="' + esc(l.genre || '') + '" placeholder="如：都市逆袭短剧"></label>' +
      '<label>画幅' + sel('lkAspect', ['16:9', '9:16', '21:9', '1:1', '4:3'], l.aspect) + '</label>' +
      '<label>风格锁<input id="lkStyle" value="' + esc(l.style || '') + '" placeholder="如：韩系电影感，冷青色调"></label>' +
      '<label>风格提示词<input id="lkStylePrompt" value="' + esc(l.style_prompt || '') + '" placeholder="留空用风格词"></label>' +
      '<label>目标模型' + sel('lkModel', ['h3', 'krea2', 'qwen2.1', 'moss', 'seedance'], l.model) + '</label>' +
      '<label>段缝衔接' + sel('lkSeam', ['tail-frame', 'hard-cut', 'empty-shot', 'transition'], l.seam) + '</label>' +
      '<label>目标时长（秒）<input id="lkDur" type="number" value="' + esc(l.duration_s || 60) + '"></label>' +
      '<label>镜数上限（0=按时长折算）<input id="lkMaxShots" type="number" min="0" value="' + esc(l.max_shots || 0) + '"></label>' +
      '<label>类型包<select id="lkGenrePack">' +
      [['', '无'], ['combat', '战斗'], ['xuanhuan', '玄幻'], ['real', '真人写实']].map(function (o) {
        return '<option value="' + o[0] + '"' + (o[0] === (l.genre_pack || '') ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select></label>' +
      '</div><div class="st-hint">段缝：tail-frame 末帧承接 / hard-cut 换机位硬切 / ' +
      'empty-shot 空镜过渡 / transition 技巧转场。确认后改锁会撤销确认并把下游标待复核。</div>' +
      '<div class="st-actions"><button class="btn ghost" id="btnLockSave">保存</button>' +
      '<button class="btn" id="btnLockConfirm">' +
      (l.confirmed ? '已确认（重新确认）' : '确认立项锁，开始生成') + '</button></div>' +
      '<div class="st-err" id="stageErr"></div>' +
      '<h3 style="margin-top:28px">题材/对标助手</h3>' +
      '<div class="st-hint">填想法或对标作品名，AI 给题材定位/受众/卖点/风险，' +
      '写入上方锁草稿（不自动确认，仍要你点确认）。</div>' +
      '<div class="st-grid"><label>想法<input id="tpIdea" placeholder="留空用项目素材"></label>' +
      '<label>对标作品<input id="tpBench" placeholder="如：某爆款短剧名"></label></div>' +
      '<div class="st-actions"><button class="btn ghost" id="btnTopic">生成题材建议</button></div>' +
      '<div id="topicOut" class="st-hint"></div></div>';
  }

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
      ? ' <img class="st-thumb" src="' + esc(st.tail_frame_url) +
        '" alt="上段尾帧" title="上段尾帧">' : '';
    return ' <span class="st-badge ' + (SEAM_CLASS[st.state] || '') + '">' +
      esc(st.label) + '</span>' + thumb;
  }

  function stageBody(p) {
    var row = (p.stages || {})[state.stage] || {};
    var items = (row.items || []).map(function (i) {
      if (state.stage === 'asset') {
        var VIEW_LABEL = { front: '正面', side: '侧面', back: '背面', face: '面部',
                           wide: '全景', detail: '细节', single: '单体' };
        var need = i.kind === '角色' ? ['front', 'side', 'back', 'face']
          : i.kind === '场景' ? ['wide', 'detail'] : ['single'];
        var views = need.map(function (v) {
          var url = ((i.views || {})[v] || {}).url ||
            ((v === 'front' || v === 'wide' || v === 'single') ? i.image_url : '');
          return url
            ? '<span class="st-view"><img class="st-thumb" src="' + esc(url) +
              '" alt=""><small>' + VIEW_LABEL[v] + '</small></span>'
            : '<span class="st-view st-view-missing"><small>缺' +
              VIEW_LABEL[v] + '</small></span>';
        }).join('');
        var missing = need.filter(function (v) {
          return !(((i.views || {})[v] || {}).url ||
            ((v === 'front' || v === 'wide' || v === 'single') && i.image_url));
        });
        return '<div class="st-item"><b>' + esc(i.kind) + ' · ' + esc(i.name) +
          '</b> ' + esc(i.anchor || '') + genBadge(i) +
          '<div class="st-views">' + views + '</div>' +
          (missing.length
            ? '<div class="st-err">视图未齐（缺' +
              missing.map(function (v) { return VIEW_LABEL[v]; }).join('、') +
              '），未齐不许进分镜生成</div>' : '') +
          '<small>' + esc(i.prompt || '') + '</small>' +
          (i.gen_error ? '<br><span class="st-err">' + esc(i.gen_error) + '</span>' : '') +
          '<br><button class="btn ghost" data-asset-gen="' + esc(i.id) + '">' +
          (i.image_url ? '重生全部视图' : '生四视图') + '</button></div>';
      }
      if (state.stage === 'board' || state.stage === 'generate') {
        return '<div class="st-item"><b>镜' + esc(i.no) + '</b> ' + esc(i.shot || '') +
          ' ' + esc(i.camera || '') + ' · ' + esc(i.action || '') +
          (i.blocking ? '<br><small>站位：' + esc(i.blocking) + '</small>' : '') +
          (i.seam ? '<br><small>段缝：' + esc(i.seam) + '</small>' : '') +
          (i.dialogue ? ' 台词：' + esc(i.dialogue) : '') + genBadge(i) + seamBadge(i) +
          '（' + esc(i.duration_s) + 's）<br><small>' + esc(i.prompt || '') + '</small>' +
          (state.stage === 'generate'
            ? ' <button class="btn ghost" data-shot="' + esc(i.id) + '">提交生成</button>' +
              (i.output_url ? ' <a href="' + esc(i.output_url) + '">产物</a>' : '')
            : '') + '</div>';
      }
      return '<div class="st-item">' + esc(JSON.stringify(i)) + '</div>';
    }).join('');
    var runnable = ['script', 'asset', 'board', 'qc'].indexOf(state.stage) >= 0;
    return '<div class="st-card"><h3>' +
      esc((STAGES.filter(function (s) { return s[0] === state.stage; })[0] || [])[1]) +
      ' <small>' + esc(STATUS[row.status] || '') + '</small></h3>' +
      (row.error ? '<div class="st-err">' + esc(row.error) + '</div>' : '') +
      '<textarea id="stageContent" rows="10" placeholder="阶段产物（可直接改，改完保存）">' +
      esc(row.content || '') + '</textarea>' +
      (items ? '<div class="st-items">' + items + '</div>' : '') +
      (state.stage === 'generate' || state.stage === 'asset'
        ? '<div class="st-actions"><button class="btn" id="btnBatch">' +
          (state.stage === 'asset' ? '批量生图（未生成的）' : '批量生成全部镜头') +
          '</button><label>并发 <input id="qConc" type="number" min="1" max="8" value="' +
          esc(((p.queue || {}).concurrency) || 1) + '" style="width:56px"></label></div>' +
          '<div class="st-queue" id="queuePanel">队列加载中…</div>'
        : '') +
      (state.stage === 'qc' ? '<div class="st-compose" id="composePanel">合成清单加载中…</div>' : '') +
      '<div class="st-actions">' +
      (runnable ? '<button class="btn" id="btnRun">运行本阶段（AI）</button>' : '') +
      '<button class="btn ghost" id="btnSaveStage">保存修改</button></div>' +
      '<div class="st-err" id="stageErr"></div></div>';
  }

  function renderStage() {
    var p = state.project;
    var body = $('stageBody');
    if (!p || !body) return;
    if (state.stage === 'lock') {
      body.innerHTML = lockForm(p);
      var collect = function (confirm) {
        return { genre: $('lkGenre').value, aspect: $('lkAspect').value,
                 style: $('lkStyle').value, style_prompt: $('lkStylePrompt').value,
                 model: $('lkModel').value, seam: $('lkSeam').value,
                 duration_s: Number($('lkDur').value), max_shots: Number($('lkMaxShots').value), genre_pack: $('lkGenrePack').value, confirm: confirm };
      };
      var save = async function (confirm) {
        try {
          var d = await api('/api/studio/projects/' + p.id + '/locks', 'PUT', collect(confirm));
          state.project = d.project;
          toast(confirm ? '立项锁已确认' : '已保存');
          renderDetail();
        } catch (e) { $('stageErr').textContent = errText(e); }
      };
      $('btnTopic').addEventListener('click', async function () {
        $('topicOut').textContent = '分析中…';
        try {
          var d = await api('/api/studio/projects/' + p.id + '/topic-advice', 'POST',
            { idea: $('tpIdea').value, benchmark: $('tpBench').value });
          state.project = d.project;
          toast((d.conflicts && d.conflicts.length)
            ? '与立项锁冲突以锁为准：' + d.conflicts.join('；')
            : '题材建议已写入锁草稿，确认无误后点确认');
          renderDetail();
        } catch (e) { $('topicOut').textContent = errText(e); }
      });
      $('btnLockSave').addEventListener('click', function () { save(false); });
      $('btnLockConfirm').addEventListener('click', function () { save(true); });
      return;
    }
    if (state.stage === 'generate') {
      var board = (p.stages || {}).board || {};
      var view = JSON.parse(JSON.stringify(p));
      view.stages.generate = { status: (p.stages.generate || {}).status || 'empty',
                               content: '', items: board.items || [] };
      var keep = state.project;
      state.project = view;
      body.innerHTML = stageBody(view);
      state.project = keep;
    } else {
      body.innerHTML = stageBody(p);
    }
    var run = $('btnRun');
    if (run) run.addEventListener('click', function () {
      run.textContent = '运行中…'; run.disabled = true;
      runCall('/api/studio/projects/' + p.id + '/stages/' + state.stage + '/run');
    });
    $('btnSaveStage').addEventListener('click', async function () {
      var content = $('stageContent').value;
      var items = ((p.stages || {})[state.stage] || {}).items || [];
      // 清空保存不标完成、不放行下游（QA P1-4）；服务端同口径兜底
      var status = (content.trim() || items.length) ? 'done' : 'empty';
      try {
        var d = await api('/api/studio/projects/' + p.id + '/stages/' + state.stage,
                          'PUT', { content: content, status: status });
        state.project = d.project;
        toast(status === 'done' ? '已保存' : '已清空保存（未标完成）');
        renderDetail();
      } catch (e) { $('stageErr').textContent = errText(e); }
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-asset-gen]'), function (b) {
      b.addEventListener('click', function () { enqueue('asset', [b.dataset.assetGen]); });
    });
    var batch = $('btnBatch');
    if (batch) batch.addEventListener('click', function () {
      enqueue(state.stage === 'asset' ? 'asset' : 'shot', null);
    });
    if ($('queuePanel')) { refreshQueue(); }
    if ($('composePanel')) { loadCompose(); }
    Array.prototype.forEach.call(document.querySelectorAll('[data-shot]'), function (b) {
      b.addEventListener('click', async function () {
        b.disabled = true; b.textContent = '提交中…';
        try {
          await api('/api/studio/projects/' + p.id + '/shots/' + b.dataset.shot + '/submit',
                    'POST', {});
          toast('已入队生成'); refreshQueue();
        } catch (e) { $('stageErr').textContent = errText(e); }
        b.disabled = false; b.textContent = '提交生成';
      });
    });
  }

  var queueTimer = 0;
  async function enqueue(kind, ids) {
    var p = state.project;
    try {
      var conc = $('qConc') ? Number($('qConc').value) : undefined;
      await api('/api/studio/projects/' + p.id + '/queue', 'POST',
                { kind: kind, item_ids: ids, concurrency: conc });
      toast('已入队');
      refreshQueue();
    } catch (e) { var el = $('stageErr'); if (el) el.textContent = errText(e); }
  }

  async function refreshQueue() {
    var p = state.project;
    var panel = $('queuePanel');
    if (!p || !panel) return;
    try {
      var d = await api('/api/studio/projects/' + p.id + '/queue');
      state.project = d.project;
      var c = d.counts || {};
      var jobs = (d.queue.jobs || []).slice(-12).map(function (j) {
        return '<div>' + (j.kind === 'asset' ? '资产' : '镜头') +
          (j.view ? '·' + esc(j.view) : '') + ' ' +
          esc(GEN_LABEL[j.status] || j.status) +
          (j.wait_reason ? ' <small>' + esc(j.wait_reason) + '</small>' : '') +
          (j.error ? ' <span class="st-err">' + esc(j.error) + '</span>' : '') +
          (j.status === 'failed'
            ? ' <button class="btn ghost" data-retry="' + esc(j.id) + '">重试</button>' : '') +
          '</div>';
      }).join('');
      panel.innerHTML = '<b>生成队列 ' + (d.progress != null ? d.progress : 0) +
        '%</b> 等待 ' + ((c.waiting || 0) + (c.claiming || 0)) + ' · 生成中 ' +
        (c.running || 0) + ' · 完成 ' + (c.done || 0) + ' · 失败 ' + (c.failed || 0) + jobs;
      Array.prototype.forEach.call(panel.querySelectorAll('[data-retry]'), function (b) {
        b.addEventListener('click', async function () {
          await api('/api/studio/projects/' + p.id + '/queue/jobs/' +
                    b.dataset.retry + '/retry', 'POST', {});
          refreshQueue();
        });
      });
      clearTimeout(queueTimer);
      if ((c.waiting || 0) + (c.claiming || 0) + (c.running || 0) > 0) {
        queueTimer = setTimeout(function () { openProject(p.id); }, 4000);
      } else if ((c.done || 0) + (c.failed || 0) > 0 && !panel.dataset.notified) {
        panel.dataset.notified = '1';
        toast('生成队列全部结束：完成 ' + (c.done || 0) + '，失败 ' + (c.failed || 0));
      }
    } catch (e) { panel.textContent = errText(e); }
  }

  async function loadCompose() {
    var p = state.project;
    var panel = $('composePanel');
    try {
      var d = await api('/api/studio/projects/' + p.id + '/compose-list');
      panel.innerHTML = '<b>合成清单</b> 总时长 ' + esc(d.total_duration_s) + 's · 缺失 ' +
        esc(d.missing) + ' 段' + (p.compose_url
          ? ' · <a href="' + esc(p.compose_url) + '">已合成成片</a>' : '') +
        (d.seam_warnings || []).map(function (w) {
          return '<div class="st-err">接缝检查：' + esc(w) + '</div>';
        }).join('') +
        (d.clips || []).map(function (c) {
          return '<div>镜' + esc(c.no) + '（' + esc(c.duration_s) + 's）' + esc(c.action) +
            (c.seam && c.seam.label ? ' <small>' + esc(c.seam.label) + '</small>' : '') +
            (c.missing ? ' <span class="missing">[缺失]</span>'
                       : ' <a href="' + esc(c.output_url) + '">片段</a>') + '</div>';
        }).join('') +
        '<div class="st-actions"><button class="btn ghost" id="btnExportTxt">导出清单（文本）</button>' +
        '<button class="btn ghost" id="btnExportJson">导出清单（JSON）</button>' +
        '<button class="btn" id="btnComposeRun">一键合成成片</button></div>' +
        '<div class="st-err" id="composeErr"></div>';
      var download = async function (fmt) {
        var r = await api('/api/studio/projects/' + p.id + '/compose-export',
                          'POST', { format: fmt });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([r.content], { type: 'text/plain' }));
        a.download = r.filename; a.click();
        URL.revokeObjectURL(a.href);
      };
      $('btnExportTxt').addEventListener('click', function () { download('text'); });
      $('btnExportJson').addEventListener('click', function () { download('json'); });
      $('btnComposeRun').addEventListener('click', async function () {
        this.disabled = true; this.textContent = '合成中…';
        try {
          var r = await api('/api/studio/projects/' + p.id + '/compose-run', 'POST', {});
          toast('合成完成');
          openProject(p.id);
          window.open(r.url, '_blank');
        } catch (e) { $('composeErr').textContent = errText(e); this.disabled = false; }
      });
    } catch (e) { panel.textContent = errText(e); }
  }

  var SKILL_CATS = [['all', '全部'], ['topic', '立项'], ['lock', '风格锁'],
                    ['script', '剧本'], ['asset', '资产'], ['board', '分镜'],
                    ['generate', '生成'], ['qc', '质检'], ['genre', '类型包']];
  var SKILL_STAGE_LABEL = { topic: '立项', lock: '风格锁', script: '剧本',
    asset: '资产', board: '分镜', generate: '生成', qc: '质检', genre: '类型包' };

  async function loadSkills() {
    try {
      var d = await api('/api/studio/skills');
      state.skills = d.skills || [];
      renderSkillFilters();
      renderSkills();
      renderSkillPicker();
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
    var box = $('skillFilters');
    if (!box) return;
    box.innerHTML = SKILL_CATS.filter(function (c) {
      return c[0] === 'all' || state.skills.some(function (s) { return s.stage === c[0]; });
    }).map(function (c) {
      return '<button type="button" data-skill-cat="' + c[0] + '"' +
        (state.skillFilter === c[0] ? ' class="on"' : '') + '>' + c[1] + '</button>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('[data-skill-cat]'), function (b) {
      b.addEventListener('click', function () {
        state.skillFilter = b.dataset.skillCat;
        renderSkillFilters(); renderSkills();
      });
    });
  }

  function renderSkills() {
    var q = state.skillQuery.trim().toLowerCase();
    var list = state.skills.filter(function (s) {
      if (state.skillFilter !== 'all' && s.stage !== state.skillFilter) return false;
      return !q || (s.name + s.desc + s.id).toLowerCase().indexOf(q) >= 0;
    });
    if (!list.length) {
      $('skillsList').innerHTML = '<div class="st-empty">没有匹配的 Skill，换个分类或关键词。</div>';
      return;
    }
    $('skillsList').innerHTML = list.map(function (s) {
      var open = !!state.skillOpen[s.id];
      return '<article class="st-skill' + (s.enabled ? '' : ' off') + '">' +
        '<div class="st-skill-top"><b>' + esc(s.name) + '</b>' +
        '<span class="st-badge gold">' +
        esc(SKILL_STAGE_LABEL[s.stage] || s.stage) + '</span></div>' +
        '<p class="st-skill-desc">' + esc(s.desc) + '</p>' +
        '<div class="st-skill-meta">' + esc(s.id) + ' · 阶段 ' +
        esc(SKILL_STAGE_LABEL[s.stage] || s.stage) + '</div>' +
        '<div class="st-skill-tags">' +
        '<span class="st-badge' + (s.enabled ? ' done' : '') + '">' +
        (s.enabled ? '已启用' : '已停用') + '</span>' +
        (s.customized ? '<span class="st-badge gold">已自定义</span>'
                      : '<span class="st-badge">官方默认</span>') + '</div>' +
        '<button type="button" class="st-skill-toggle" data-sk-toggle="' + esc(s.id) + '">' +
        (open ? '收起模板 ↑' : '编辑模板 ↓') + '</button>' +
        (open
          ? '<div class="st-skill-edit"><textarea rows="6" id="sk-' + esc(s.id) + '">' +
            esc(s.template) + '</textarea>' +
            '<div class="st-actions"><label><input type="checkbox" id="sk-on-' + esc(s.id) + '"' +
            (s.enabled ? ' checked' : '') + '> 启用</label>' +
            '<button class="btn ghost" data-sk-save="' + esc(s.id) + '">保存</button>' +
            '<button class="btn ghost" data-sk-reset="' + esc(s.id) + '">恢复默认</button></div></div>'
          : '') + '</article>';
    }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-toggle]'), function (b) {
      b.addEventListener('click', function () {
        state.skillOpen[b.dataset.skToggle] = !state.skillOpen[b.dataset.skToggle];
        renderSkills();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-save]'), function (b) {
      b.addEventListener('click', async function () {
        var id = b.dataset.skSave;
        try {
          var d2 = await api('/api/studio/skills/' + id, 'PUT',
            { template: $('sk-' + id).value, enabled: $('sk-on-' + id).checked });
          toast(d2.unknown_variables && d2.unknown_variables.length
            ? '已保存，注意未知变量：' + d2.unknown_variables.join(',')
            : 'skill 已保存');
          loadSkills();
        } catch (e) { toast(errText(e)); }
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-reset]'), function (b) {
      b.addEventListener('click', async function () {
        try {
          await api('/api/studio/skills/' + b.dataset.skReset + '/reset', 'POST', {});
          loadSkills();
        } catch (e) { toast(errText(e)); }
      });
    });
  }

  function renderSkillPicker() {
    var pop = $('pbSkillPop');
    if (!pop) return;
    pop.innerHTML = state.skills.filter(function (s) { return s.enabled; })
      .map(function (s) {
        return '<button type="button" data-pick-skill="' + esc(s.id) + '"><b>' +
          esc(s.name) + '</b><small>' + esc(s.desc) + '</small></button>';
      }).join('') || '<div class="st-empty">暂无可用 Skill</div>';
    Array.prototype.forEach.call(pop.querySelectorAll('[data-pick-skill]'), function (b) {
      b.addEventListener('click', function () {
        var s = state.skills.filter(function (x) { return x.id === b.dataset.pickSkill; })[0];
        if (!s) return;
        $('pbText').value = '【' + s.name + '】' + s.desc + '：';
        $('pbSkillBtn').textContent = '✦ ' + s.name;
        pop.hidden = true;
        $('pbSkillBtn').setAttribute('aria-expanded', 'false');
        syncSend();
        $('pbText').focus();
      });
    });
  }

  function syncSend() {
    $('pbSubmit').classList.toggle('ready', !!$('pbText').value.trim());
  }

  // 三模式各自只露默认模板真收的控件：音频克隆没有比例/时长，
  // 参考素材框在音频模式就是必填的参考音频入口（QA P0）
  function syncMode() {
    var audio = state.mode === 'audio';
    $('pbAspect').style.display = audio ? 'none' : '';
    $('pbDuration').style.display = state.mode === 'video' ? '' : 'none';
    $('pbRefs').placeholder = audio
      ? '参考音频 URL（必填，音色克隆用这一条念台词）'
      : '参考图 URL（可选，逗号分隔）';
    $('pbText').placeholder = audio
      ? '要念的台词……例如：雨停了，我们回家吧。'
      : state.mode === 'video'
        ? '描述动作与镜头……例如：少女撑伞回头，镜头缓缓推近，霓虹倒映在积水里'
        : '描述画面……例如：雨夜天台，少女撑伞回头，霓虹倒映在积水里';
  }

  async function createProject(kindPreset) {
    var title = prompt('项目名', '未命名项目');
    if (title === null) return;
    var kind = kindPreset ||
      prompt('素材类型：idea 想法 / novel 小说 / script 剧本', 'idea');
    var text = prompt(kind === 'novel' ? '粘贴小说片段' : '粘贴想法 / 小说片段 / 剧本原文', '');
    if (text === null) return;
    var d = await api('/api/studio/projects', 'POST',
      { title: title, source_kind: kind || 'idea', source_text: text });
    await loadProjects();
    openProject(d.project.id);
  }

  function init() {
    var embed = /[?&]embed=1/.test(location.search);
    if (embed) {  // 设置弹窗 iframe：只露 Skills 配置（一份实现，R20）
      document.body.classList.add('st-embed');
      $('skillsPanel').hidden = false;
      loadSkills();
      bindSkillSearch();
      return;
    }
    $('btnSkills').addEventListener('click', function () {
      $('skillsPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('btnNew').addEventListener('click', function () { createProject(); });
    $('btnQuickNew').addEventListener('click', function () { createProject(); });
    $('btnQuickNovel').addEventListener('click', function () { createProject('novel'); });
    $('btnQuickSkills').addEventListener('click', function () {
      $('skillsPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    bindSkillSearch();
    $('pbSkillBtn').addEventListener('click', function () {
      var pop = $('pbSkillPop');
      pop.hidden = !pop.hidden;
      this.setAttribute('aria-expanded', String(!pop.hidden));
    });
    document.addEventListener('click', function (e) {
      var pop = $('pbSkillPop');
      if (pop && !pop.hidden && !e.target.closest('.st-skillpick')) {
        pop.hidden = true;
        $('pbSkillBtn').setAttribute('aria-expanded', 'false');
      }
    });
    $('pbText').addEventListener('input', syncSend);
    Array.prototype.forEach.call(document.querySelectorAll('.st-modes button'), function (b) {
      b.addEventListener('click', function () {
        state.mode = b.dataset.mode;
        Array.prototype.forEach.call(document.querySelectorAll('.st-modes button'),
          function (x) { x.classList.toggle('on', x === b); });
        syncMode();
      });
    });
    syncMode();
    $('pbSubmit').addEventListener('click', async function () {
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
        params.aspect_ratio = $('pbAspect').value;
        if (state.mode === 'video') {
          params.duration_seconds = Number($('pbDuration').value);
        }
        if (urls.length) refs = { images: urls };
      }
      $('pbMsg').textContent = '提交中…';
      try {
        var d = await api('/api/studio/prompt-box/submit', 'POST', {
          mode: state.mode, prompt: $('pbText').value, refs: refs,
          params: params });
        $('pbMsg').textContent = '已提交（' + d.mode + '），任务 ' +
          ((d.task && (d.task.id || d.task.task_id)) || '已入队') + '，到任务记录看进度。';
      } catch (e) { $('pbMsg').textContent = errText(e); }
    });
    // 移动底栏（侧栏转底栏）溢出提示：只在本页挂，不动全局 mobile 层
    var sideScroll = document.querySelector('.shell > .side .side-scroll');
    var side = document.querySelector('.shell > .side');
    bindScrollHint(sideScroll, side,
                   document.querySelector('.shell > .side .side-item.on'));
    loadSkills();
    loadProjects().then(function () {
      var q = new URLSearchParams(location.search);
      if (q.get('project')) {
        if (q.get('stage')) state.stage = q.get('stage');
        openProject(q.get('project'));
      }
    });
  }

  function bindSkillSearch() {
    var input = $('skillSearch');
    if (!input) return;
    input.addEventListener('input', function () {
      state.skillQuery = input.value;
      renderSkills();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else { init(); }
})();
