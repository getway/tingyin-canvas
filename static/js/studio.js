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
  var state = { projects: [], project: null, stage: 'lock', mode: 'image' };
  var $ = function (id) { return document.getElementById(id); };

  function errText(e) {
    return (e && (e.detail || e.message)) || String(e || '出错了');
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

  function renderProjects() {
    if (!state.projects.length) {
      $('projectList').innerHTML = '<div class="st-empty">还没有项目。点右上角「新建项目」，' +
        '填一个想法就能开始。</div>';
      return;
    }
    $('projectList').innerHTML = state.projects.map(function (p) {
      var on = state.project && state.project.id === p.id ? ' on' : '';
      return '<button type="button" class="st-proj' + on + '" data-proj="' + esc(p.id) + '">' +
        esc(p.title) + '<small>' + esc(p.source_kind) + ' · 立项锁' +
        (p.locks_confirmed ? '已确认' : '未确认') + '</small></button>';
    }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('[data-proj]'), function (b) {
      b.addEventListener('click', function () { openProject(b.dataset.proj); });
    });
  }

  async function openProject(id) {
    var d = await api('/api/studio/projects/' + id);
    state.project = d.project;
    state.missing = d.missing_locks || [];
    renderProjects();
    renderDetail();
  }

  function setAgentContext() {
    var p = state.project;
    if (!p) { window.__studioContext = ''; return; }
    var label = (STAGES.filter(function (s) { return s[0] === state.stage; })[0] || [])[1];
    window.__studioContext = 'AI 创作台项目「' + p.title + '」，当前阶段：' + label +
      '，立项锁：' + JSON.stringify(p.locks) +
      '。请围绕当前阶段协助：改剧本/资产/分镜、解释设定、给提示词建议。';
  }

  function renderDetail() {
    var p = state.project;
    if (!p) return;
    setAgentContext();
    var stages = STAGES.map(function (s) {
      var row = (p.stages || {})[s[0]] || {};
      return '<button type="button" class="st-stage' + (state.stage === s[0] ? ' on' : '') +
        '" data-stage="' + s[0] + '">' + s[1] +
        '<span class="st">' + esc(STATUS[row.status] || row.status || '') + '</span></button>';
    }).join('');
    $('projectDetail').innerHTML =
      '<div class="st-card"><h3>' + esc(p.title) + '</h3>' +
      '<div class="st-hint">素材（' + esc(p.source_kind) + '）与画布同一项目：同步后资产/分镜' +
      '变成画布节点，画布精修完可回读状态。</div>' +
      '<textarea id="srcText" rows="4">' + esc(p.source_text || '') + '</textarea>' +
      '<div class="st-actions"><button class="btn ghost" id="btnSaveSrc">保存素材</button>' +
      '<button class="btn ghost" id="btnAuto">全自动跑文本阶段</button>' +
      '<button class="btn ghost" id="btnSync">同步到画布</button>' +
      (p.canvas_id ? '<a class="btn ghost" href="/h3?id=' + esc(p.canvas_id) +
        '">在画布打开</a><button class="btn ghost" id="btnReadback">回读画布状态</button>' : '') +
      '</div><div class="st-err" id="detailErr"></div></div>' +
      '<div class="st-stages">' + stages + '</div><div id="stageBody"></div>';
    Array.prototype.forEach.call(document.querySelectorAll('[data-stage]'), function (b) {
      b.addEventListener('click', function () {
        state.stage = b.dataset.stage; renderDetail();
      });
    });
    $('btnSaveSrc').addEventListener('click', async function () {
      await api('/api/studio/projects/' + p.id, 'PUT',
                { source_text: $('srcText').value });
      toast('素材已保存');
    });
    $('btnAuto').addEventListener('click', function () {
      runCall('/api/studio/projects/' + p.id + '/auto');
    });
    $('btnSync').addEventListener('click', async function () {
      try {
        var d = await api('/api/studio/projects/' + p.id + '/sync-canvas', 'POST', {});
        toast('已同步：资产 ' + d.asset_nodes + ' 个、分镜 ' + d.board_nodes + ' 个节点');
        openProject(p.id);
      } catch (e) { $('detailErr').textContent = errText(e); }
    });
    var rb = $('btnReadback');
    if (rb) rb.addEventListener('click', async function () {
      try {
        var d = await api('/api/studio/projects/' + p.id + '/readback', 'POST', {});
        toast('回读完成：匹配 ' + d.matched + ' 个节点，更新 ' + d.updated + ' 项');
        openProject(p.id);
      } catch (e) { $('detailErr').textContent = errText(e); }
    });
    renderStage();
  }

  async function runCall(path) {
    try {
      var d = await api(path, 'POST', {});
      state.project = d.project || state.project;
      renderDetail();
    } catch (e) {
      var el = $('detailErr') || $('stageErr');
      if (el) el.textContent = errText(e);
      if (state.project) openProject(state.project.id);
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
      '</div><div class="st-hint">段缝：tail-frame 末帧承接 / hard-cut 换机位硬切 / ' +
      'empty-shot 空镜过渡 / transition 技巧转场。确认后改锁会撤销确认并把下游标待复核。</div>' +
      '<div class="st-actions"><button class="btn ghost" id="btnLockSave">保存</button>' +
      '<button class="btn" id="btnLockConfirm">' +
      (l.confirmed ? '已确认（重新确认）' : '确认立项锁，开始生成') + '</button></div>' +
      '<div class="st-err" id="stageErr"></div></div>';
  }

  function stageBody(p) {
    var row = (p.stages || {})[state.stage] || {};
    var items = (row.items || []).map(function (i) {
      if (state.stage === 'asset') {
        return '<div class="st-item"><b>' + esc(i.kind) + ' · ' + esc(i.name) + '</b> ' +
          esc(i.anchor || '') + '<br><small>' + esc(i.prompt || '') + '</small>' +
          (i.image_url ? '<br><a href="' + esc(i.image_url) + '">查看图</a>' : '') + '</div>';
      }
      if (state.stage === 'board' || state.stage === 'generate') {
        return '<div class="st-item"><b>镜' + esc(i.no) + '</b> ' + esc(i.shot || '') +
          ' ' + esc(i.camera || '') + ' · ' + esc(i.action || '') +
          (i.dialogue ? ' 台词：' + esc(i.dialogue) : '') +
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
      esc(row.content || '') + '</textarea>' + items +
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
                 duration_s: Number($('lkDur').value), confirm: confirm };
      };
      var save = async function (confirm) {
        try {
          var d = await api('/api/studio/projects/' + p.id + '/locks', 'PUT', collect(confirm));
          state.project = d.project;
          toast(confirm ? '立项锁已确认' : '已保存');
          renderDetail();
        } catch (e) { $('stageErr').textContent = errText(e); }
      };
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
      try {
        var d = await api('/api/studio/projects/' + p.id + '/stages/' + state.stage,
                          'PUT', { content: $('stageContent').value, status: 'done' });
        state.project = d.project; toast('已保存'); renderDetail();
      } catch (e) { $('stageErr').textContent = errText(e); }
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-shot]'), function (b) {
      b.addEventListener('click', async function () {
        b.disabled = true; b.textContent = '提交中…';
        try {
          await api('/api/studio/projects/' + p.id + '/shots/' + b.dataset.shot + '/submit',
                    'POST', {});
          toast('已提交生成，产物回读后可见');
        } catch (e) { $('stageErr').textContent = errText(e); }
        b.disabled = false; b.textContent = '提交生成';
      });
    });
  }

  async function loadSkills() {
    var d = await api('/api/studio/skills');
    $('skillsList').innerHTML = (d.skills || []).map(function (s) {
      return '<div class="st-skill"><b>' + esc(s.name) + '</b> <small>' + esc(s.id) +
        ' · 阶段 ' + esc(s.stage) + (s.customized ? ' · 已自定义' : '') + '</small>' +
        '<div class="st-hint">' + esc(s.desc) + '</div>' +
        '<textarea rows="5" id="sk-' + esc(s.id) + '">' + esc(s.template) + '</textarea>' +
        '<div class="st-actions"><label><input type="checkbox" id="sk-on-' + esc(s.id) + '"' +
        (s.enabled ? ' checked' : '') + '> 启用</label>' +
        '<button class="btn ghost" data-sk-save="' + esc(s.id) + '">保存</button>' +
        '<button class="btn ghost" data-sk-reset="' + esc(s.id) + '">恢复默认</button></div></div>';
    }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-save]'), function (b) {
      b.addEventListener('click', async function () {
        var id = b.dataset.skSave;
        var d2 = await api('/api/studio/skills/' + id, 'PUT',
          { template: $('sk-' + id).value, enabled: $('sk-on-' + id).checked });
        toast(d2.unknown_variables && d2.unknown_variables.length
          ? '已保存，注意未知变量：' + d2.unknown_variables.join(',')
          : 'skill 已保存');
        loadSkills();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-sk-reset]'), function (b) {
      b.addEventListener('click', async function () {
        await api('/api/studio/skills/' + b.dataset.skReset + '/reset', 'POST', {});
        loadSkills();
      });
    });
  }

  function init() {
    var embed = /[?&]embed=1/.test(location.search);
    if (embed) {  // 设置弹窗 iframe：只露 Skills 配置（一份实现，R20）
      document.querySelector('.st-layout').hidden = true;
      $('promptBox').hidden = true;
      $('skillsPanel').hidden = false;
      loadSkills();
      return;
    }
    $('btnSkills').addEventListener('click', function () {
      var panel = $('skillsPanel');
      panel.hidden = !panel.hidden;
      if (!panel.hidden) loadSkills();
    });
    $('btnNew').addEventListener('click', async function () {
      var title = prompt('项目名', '未命名项目');
      if (title === null) return;
      var kind = prompt('素材类型：idea 想法 / novel 小说 / script 剧本', 'idea');
      var text = prompt('粘贴想法 / 小说片段 / 剧本原文', '');
      if (text === null) return;
      var d = await api('/api/studio/projects', 'POST',
        { title: title, source_kind: kind || 'idea', source_text: text });
      await loadProjects();
      openProject(d.project.id);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.st-modes button'), function (b) {
      b.addEventListener('click', function () {
        state.mode = b.dataset.mode;
        Array.prototype.forEach.call(document.querySelectorAll('.st-modes button'),
          function (x) { x.classList.toggle('on', x === b); });
        $('pbDuration').style.display = state.mode === 'image' ? 'none' : '';
      });
    });
    $('pbDuration').style.display = 'none';
    $('pbSubmit').addEventListener('click', async function () {
      var refs = $('pbRefs').value.split(/[,，]/).map(function (s) { return s.trim(); })
        .filter(Boolean).map(function (url) { return { url: url }; });
      $('pbMsg').textContent = '提交中…';
      try {
        var d = await api('/api/studio/prompt-box/submit', 'POST', {
          mode: state.mode, prompt: $('pbText').value, refs: refs,
          params: { aspect: $('pbAspect').value,
                    duration: Number($('pbDuration').value) } });
        $('pbMsg').textContent = '已提交（' + d.mode + '），任务 ' +
          ((d.task && (d.task.id || d.task.task_id)) || '已入队') + '，到任务记录看进度。';
      } catch (e) { $('pbMsg').textContent = errText(e); }
    });
    loadProjects();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else { init(); }
})();
