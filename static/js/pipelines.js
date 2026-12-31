/* 流程编排页（/pipelines）。
 *
 * 定位：管「一条多步流水线怎么编排」——每步选能力类型、绑规则（短配方或已安装技能包）、
 * 选对应能力的引擎（text 选 AI 助手，image/video 按能力选生成模型）、配确认闸门与上游参考传递。
 * 助手管理已收敛到「设置 → AI 助手」，本页顶部只留紧凑状态条与直达入口，不再维护第二套表单。
 */
(function () {
  'use strict';

  var API = '/api';
  var CAP_LABELS = { text: '文本', image: '图像', video: '视频', audio: '音频', compose: '合成' };
  var RUN_LABELS = {
    pending: '待开始', running: '运行中', awaiting: '待确认',
    paused: '已暂停', done: '已完成', failed: '失败', cancelled: '已取消'
  };
  var state = {
    data: null, runs: [], draftSkill: null, busy: false,
    open: {}, orig: {}, tab: 'packs', presetCat: 'all'
  };

  function esc(v) { return window.TingyinDOM.esc(v); }
  function $(id) { return document.getElementById(id); }
  function safeUrl(u) {
    var s = String(u || '').trim();
    return /^https:\/\//i.test(s) ? s : '';
  }
  function shortRepo(u) {
    return String(u || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
  }
  function flash(text, bad) {
    var el = $('plSaved');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'pl-saved' + (bad ? ' bad' : '');
    clearTimeout(flash.timer);
    flash.timer = setTimeout(function () { el.textContent = ''; }, 2800);
  }
  function openSettings(tab) {
    var m = window.SettingsModal;
    if (m && typeof m.open === 'function') { m.open(tab); return; }
    location.href = '/settings?tab=' + encodeURIComponent(tab);
  }

  function findPipe(id) {
    return ((state.data && state.data.pipelines) || []).filter(function (p) { return p.id === id; })[0];
  }
  function engines() { return (state.data && state.data.engines) || []; }
  function chatAgents() { return (state.data && state.data.chat_agents) || []; }
  function skillPacks() { return (state.data && state.data.skill_packs) || []; }
  function runners() { return (state.data && state.data.runners) || []; }
  function packById(pid) {
    return skillPacks().filter(function (p) { return p.id === pid; })[0] || null;
  }

  function providerIds(cap) {
    var seen = {}, out = [];
    engines().forEach(function (e) {
      if (cap && e.capability !== cap) return;
      if (!e.provider || seen[e.provider]) return;
      seen[e.provider] = 1;
      out.push({ id: e.provider, label: e.provider_label || e.provider });
    });
    return out;
  }
  function modelsOf(pid, cap) {
    return engines().filter(function (e) {
      if (cap && e.capability !== cap) return false;
      return !pid || e.provider === pid;
    }).map(function (e) {
      return { id: e.model || e.id || '', label: e.label || e.model || e.id || '' };
    });
  }
  function agentById(aid) {
    return chatAgents().filter(function (a) { return a.id === aid; })[0] || null;
  }

  function attrHtml(attr, compact) {
    if (!attr || !attr.label) return '';
    var cls = attr.origin === 'third_party' ? 'pl-badge third' : 'pl-badge';
    var url = safeUrl(attr.url);
    var parts = ['<span class="' + cls + '">' + esc(attr.label) + '</span>'];
    if (attr.license) parts.push('<span class="pl-badge">' + esc(attr.license) + '</span>');
    if (!compact && attr.author && attr.origin === 'third_party') {
      parts.push('<span>作者：' + esc(attr.author) + '</span>');
    }
    if (url) {
      parts.push('<a class="pl-src-link" href="' + esc(url) + '" target="_blank" rel="noopener"'
        + ' title="' + esc(url) + '">' + esc(compact ? '来源 ↗' : shortRepo(url) + ' ↗') + '</a>');
    }
    return '<span class="pl-attr">' + parts.join('') + '</span>';
  }

  /* ------------------------------------------------------------ 技能卡状态 */

  function refCount(sid) {
    var n = 0;
    ((state.data && state.data.pipelines) || []).forEach(function (pipe) {
      (pipe.steps || []).forEach(function (step) { if (step.skill === sid) n += 1; });
    });
    return n;
  }

  function limitOf(key) {
    var limits = (state.data && state.data.limits) || {};
    return Number(limits[key] || 0);
  }

  function hintOf(len) {
    var cap = limitOf('context');
    var text = '共 ' + len + ' 字';
    if (!cap) return text;
    return text + ' · 助手每轮读前 ' + cap + ' 字'
      + (len > cap ? '（超出的部分它读不到）' : '');
  }

  function skillBox(id) {
    return document.querySelector('.pl-skill[data-skill="' + id + '"]');
  }

  function fieldsOf(box) {
    var autoEl = box.querySelector('[data-role="auto"]');
    var targets = [];
    Array.prototype.forEach.call(box.querySelectorAll('[data-role="target"]:checked'),
      function (x) { targets.push(x.value); });
    return {
      name: ((box.querySelector('[data-role="name"]') || {}).value || '').trim(),
      prompt: ((box.querySelector('[data-role="prompt"]') || {}).value || ''),
      auto: !!(autoEl && autoEl.checked),
      targets: targets
    };
  }

  function isDirty(box) {
    var old = state.orig[box.getAttribute('data-skill')]
      || { name: '', prompt: '', auto: false, targets: [] };
    var now = fieldsOf(box);
    return now.name !== old.name || now.prompt.trim() !== old.prompt
      || now.auto !== !!old.auto
      || now.targets.join(',') !== (old.targets || []).join(',');
  }

  function markState(box, dirty) {
    box.classList.toggle('is-dirty', !!dirty);
    var badge = box.querySelector('[data-role="state"]');
    if (badge) badge.textContent = dirty ? '未保存' : '';
    Array.prototype.forEach.call(
      box.querySelectorAll('[data-act="save-skill-body"], [data-act="revert-skill"]'),
      function (btn) { btn.disabled = !dirty; });
  }

  function refreshHint(box) {
    var hint = box.querySelector('[data-role="hint"]');
    if (hint) hint.textContent = hintOf(fieldsOf(box).prompt.length);
  }

  function renameInOptions(id, name) {
    Array.prototype.forEach.call(
      document.querySelectorAll('#plDefSkill, select[data-role="skill"]'),
      function (sel) {
        Array.prototype.forEach.call(sel.options, function (opt) {
          if (opt.value === id) opt.textContent = name;
        });
      });
  }

  /* ------------------------------------------------------------ 渲染助手 */

  function optionList(rows, cur, emptyLabel) {
    var h = '<option value=""' + (cur ? '' : ' selected') + '>' + esc(emptyLabel) + '</option>';
    rows.forEach(function (row) {
      var v = String(row.value != null ? row.value : row.id || '');
      h += '<option value="' + esc(v) + '"' + (v === String(cur || '') ? ' selected' : '') + '>'
        + esc(row.label || v) + '</option>';
    });
    return h;
  }

  function skillPackSelectHtml(cur) {
    var key = cur && cur.pack ? (cur.pack + ':' + (cur.path || '')) : '';
    var html = '<option value=""' + (key ? '' : ' selected') + '>不绑技能包</option>';
    var matched = !key;
    skillPacks().forEach(function (p) {
      var attr = p.attribution || {};
      var groupLabel = p.id + (attr.label ? '（' + attr.label + '）' : '');
      html += '<optgroup label="' + esc(groupLabel) + '">';
      (p.options || []).forEach(function (opt) {
        var val = opt.pack + ':' + opt.path;
        if (val === key) matched = true;
        html += '<option value="' + esc(val) + '"' + (val === key ? ' selected' : '') + '>'
          + esc(opt.name || opt.path) + '</option>';
      });
      html += '</optgroup>';
    });
    if (!matched && key) {
      html += '<option value="' + esc(key) + '" selected>' + esc(key + '（包未安装）') + '</option>';
    }
    return html;
  }

  function refsFromOptions(steps, curIndex, curVal) {
    var rows = [{ id: 'upstream', label: '全部上游产物' }];
    for (var i = 0; i < curIndex; i++) {
      var s = steps[i];
      if (s.capability === 'image' || s.capability === 'video' || s.capability === 'audio') {
        rows.push({ id: s.id, label: '仅引用：' + (s.name || s.id) });
      }
    }
    return optionList(rows, curVal, '不传上游参考');
  }

  function renderStatusBar() {
    var bar = $('plAgentBar');
    if (!bar) return;
    var agents = chatAgents();
    var rks = runners();
    var first = agents[0];
    var agentText = first
      ? '<b>' + esc(first.name) + '</b>'
        + (first.model_ref ? ' · ' + esc(first.model_ref) : '')
        + (agents.length > 1 ? '（共 ' + agents.length + ' 个助手）' : '')
      : '<span class="pl-badge warn">未配置对话助手</span>';
    var runnerText = rks.length
      ? rks.map(function (k) { return CAP_LABELS[k] || k; }).join(' / ')
      : '未检测到';
    var packs = skillPacks();
    var thirdCount = packs.filter(function (p) {
      return (p.attribution || {}).origin === 'third_party';
    }).length;
    bar.innerHTML = ''
      + '<span class="pl-status-item">默认对话助手：' + agentText + '</span>'
      + '<span class="pl-status-sep">|</span>'
      + '<span class="pl-status-item">可自动执行：<b>' + esc(runnerText) + '</b></span>'
      + '<span class="pl-status-sep">|</span>'
      + '<span class="pl-status-item">技能包：<b>' + packs.length + '</b> 个'
      + (thirdCount ? '（含 ' + thirdCount + ' 个第三方开源）' : '') + '</span>';
  }

  function renderPresets() {
    var box = $('plPresets');
    var catBox = $('plPresetCats');
    if (!box) return;
    var allRows = (state.data && state.data.presets) || [];
    var cats = (state.data && state.data.preset_categories) || [];
    if (catBox) {
      catBox.innerHTML = cats.map(function (c) {
        var n = c.id === 'all' ? allRows.length
          : allRows.filter(function (r) { return r.category === c.id; }).length;
        if (c.id !== 'all' && !n) return '';
        return '<button class="pl-cat-pill' + (state.presetCat === c.id ? ' is-active' : '') + '"'
          + ' type="button" data-pcat="' + esc(c.id) + '">' + esc(c.name || c.id) + ' ' + n + '</button>';
      }).join('');
    }
    var rows = state.presetCat === 'all' ? allRows
      : allRows.filter(function (r) { return r.category === state.presetCat; });
    if (!rows.length) {
      box.innerHTML = '<div class="pl-empty">该分类下暂无预设模板</div>';
      return;
    }
    box.innerHTML = rows.map(function (pr) {
      var btn = pr.available
        ? '<button class="btn ' + (pr.installed ? 'ghost' : 'primary') + ' sm" type="button"'
          + ' data-act="apply-preset" data-preset="' + esc(pr.id) + '">'
          + (pr.installed ? '重置此模板' : '一键套用') + '</button>'
        : '<button class="btn ghost sm" type="button" data-act="open-packs">先装 ' + esc(pr.requires_pack) + '</button>';
      var tags = '<span class="pl-preset-tags">'
        + (pr.mode_tag ? '<span class="pl-badge">' + esc(pr.mode_tag) + '</span>' : '')
        + '<span class="pl-preset-steps">' + esc(pr.steps_count) + ' 步</span></span>';
      return '<div class="pl-preset">'
        + '<div class="pl-preset-h"><b>' + esc(pr.name) + '</b>' + tags + '</div>'
        + '<p class="pl-preset-desc">' + esc(pr.desc) + '</p>'
        + '<div class="pl-preset-foot">'
        + attrHtml(pr.attribution, true)
        + btn
        + '</div></div>';
    }).join('');
  }

  function stepRow(pipe, step, idx, total) {
    var cap = step.capability || 'text';
    var res = step.resolved || {};
    var pid = step.provider || '';
    var rks = runners();
    var canAuto = !rks.length ? (cap !== 'compose') : (rks.indexOf(cap) >= 0);
    var gate = step.gate || {};
    var sp = step.skill_pack || {};
    var spPack = sp.pack ? packById(sp.pack) : null;
    var spAttr = spPack ? (spPack.attribution || {}) : {};
    var refsFrom = (step.params && step.params.refs_from) || '';

    var engineCols = '';
    if (cap === 'compose') {
      engineCols = '<div class="pl-step-compose-note">内置拼接（ffmpeg） · 自动按序拼接上游视频成片</div>';
    } else if (cap === 'text') {
      var agRows = chatAgents().map(function (a) { return { id: a.id, label: a.name }; });
      var ag = agentById(pid);
      var agModels = ag ? (ag.models || []).map(function (m) { return { id: m, label: m }; }) : [];
      engineCols = ''
        + '<label class="pl-step-field"><span>助手</span><select data-role="provider">'
        + optionList(agRows, pid, '自动选默认助手')
        + '</select></label>'
        + '<label class="pl-step-field"><span>模型</span><select data-role="model">'
        + optionList(agModels, step.model, pid ? '助手默认模型' : '跟助手默认')
        + '</select></label>';
    } else {
      var hint = res.model
        ? (res.source === 'step' ? '本步指定' : (res.source === 'global' ? '全局默认' : '自动挑选'))
        : '自动挑选';
      engineCols = ''
        + '<label class="pl-step-field"><span>厂商</span><select data-role="provider">'
        + optionList(providerIds(cap), pid, hint)
        + '</select></label>'
        + '<label class="pl-step-field"><span>模型</span><select data-role="model">'
        + optionList(modelsOf(pid, cap), step.model, pid ? '自动挑' : hint)
        + '</select></label>';
    }

    var hintText = (res.model_label || res.model)
      ? ((res.model_label || res.model) + (res.source_label ? ' · ' + res.source_label : ''))
      : (cap === 'compose' ? '内置拼接（ffmpeg）' : '未配置');

    var capOpts = ['text', 'image', 'video', 'audio', 'compose'].map(function (k) {
      return '<option value="' + k + '"' + (k === cap ? ' selected' : '') + '>' + CAP_LABELS[k] + '</option>';
    }).join('');

    var refsHtml = (cap === 'image' || cap === 'video' || cap === 'audio' || cap === 'compose')
      ? '<label class="pl-sub-sel"><span>' + (cap === 'compose' ? '拼接来源' : '参考素材')
        + '</span><select data-role="refs-from">'
        + refsFromOptions(pipe.steps || [], idx, refsFrom) + '</select></label>'
      : '';
    var shotMode = (step.params && step.params.shot_mode) || '';
    var shotModes = ((state.data && state.data.shot_modes) || []).map(function (m) {
      return { id: m.id, label: m.name || m.id };
    });
    var modeHtml = (cap === 'video')
      ? '<label class="pl-sub-sel"><span>执行形态</span><select data-role="shot-mode">'
        + optionList(shotModes, shotMode, '自动识别') + '</select></label>'
      : '';
    var thinkMode = (step.params && step.params.thinking) || 'off';
    var thinkModes = ((state.data && state.data.thinking_modes) || []).map(function (m) {
      return { id: m.id, label: m.name || m.id };
    });
    var thinkHtml = (cap === 'text' && thinkModes.length)
      ? '<label class="pl-sub-sel" title="推理模型默认关闭深度思考防跑飞；需长链推理时可切换为允许"><span>思考模式</span><select data-role="thinking">'
        + thinkModes.map(function (m) {
          return '<option value="' + esc(m.id) + '"' + (m.id === thinkMode ? ' selected' : '') + '>'
            + esc(m.label) + '</option>';
        }).join('') + '</select></label>'
      : '';

    var spLink = (spAttr.origin === 'third_party' && safeUrl(spAttr.url))
      ? '<a class="pl-src-link" href="' + esc(safeUrl(spAttr.url)) + '" target="_blank" rel="noopener">'
        + esc((spAttr.license ? spAttr.license + ' · ' : '') + '来源 ↗') + '</a>'
      : '';

    return '<div class="pl-step' + (step.enabled === false ? ' is-disabled' : '') + '"'
      + ' data-step="' + esc(step.id) + '">'
      + '<div class="pl-step-top">'
      + '<label class="pl-on" title="启用/停用此步"><input type="checkbox" data-role="enabled"'
      + (step.enabled === false ? '' : ' checked') + '></label>'
      + '<span class="pl-step-idx' + (canAuto ? '' : ' is-manual') + '"'
      + ' title="' + (canAuto ? '已接自动执行器' : '需在画布手动完成') + '">' + (idx + 1) + '</span>'
      + '<input type="text" class="pl-step-name-in" data-role="step-name" maxlength="40"'
      + ' value="' + esc(step.name || step.id) + '" placeholder="步骤名">'
      + '<select class="pl-step-cap" data-role="cap">' + capOpts + '</select>'
      + engineCols
      + '<div class="pl-step-ops">'
      + '<span class="pl-step-hint' + (res.source === 'none' && cap !== 'compose' ? ' bad' : '') + '"'
      + ' title="' + esc(hintText) + '">' + esc(hintText) + '</span>'
      + '<button class="pl-icon-btn" type="button" data-act="step-up" title="上移"'
      + (idx === 0 ? ' disabled' : '') + '>↑</button>'
      + '<button class="pl-icon-btn" type="button" data-act="step-down" title="下移"'
      + (idx === total - 1 ? ' disabled' : '') + '>↓</button>'
      + '<button class="pl-icon-btn danger" type="button" data-act="step-del" title="删除此步"'
      + (total <= 1 ? ' disabled' : '') + '>×</button>'
      + '</div></div>'
      + '<div class="pl-step-bot">'
      + '<label class="pl-sub-sel"><span>短配方</span><select data-role="skill">'
      + optionList(((state.data && state.data.skills) || []).map(function (s) {
        return { id: s.id, label: s.name || s.id };
      }), step.skill, '不指定')
      + '</select></label>'
      + '<label class="pl-sub-sel"><span>技能包规则</span><select data-role="skill-pack">'
      + skillPackSelectHtml(sp)
      + '</select></label>'
      + spLink
      + thinkHtml
      + refsHtml
      + modeHtml
      + '<div class="pl-gate-pills">'
      + '<label class="pl-gate-pill" title="运行这一步之前停下确认参数"><input type="checkbox" data-role="gate-before"'
      + (gate.before ? ' checked' : '') + '> 跑前确认</label>'
      + '<label class="pl-gate-pill" title="跑完这一步后停下验收产物"><input type="checkbox" data-role="gate-after"'
      + (gate.after ? ' checked' : '') + '> 跑后确认</label>'
      + '</div>'
      + '</div></div>';
  }

  function runsDrawerHtml(pipeId) {
    var list = (state.runs || []).filter(function (r) { return r.pipeline_id === pipeId; }).slice(0, 5);
    if (!list.length) return '';
    var items = list.map(function (r) {
      var done = (r.counts && r.counts.done) || 0;
      var st = RUN_LABELS[r.status] || r.status;
      var t = r.updated_at ? new Date(r.updated_at * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
      var href = r.canvas_id ? '/h3/' + encodeURIComponent(r.canvas_id) : '/';
      return '<div class="pl-run-row">'
        + '<span class="pl-badge">' + esc(st) + '</span>'
        + '<span>' + done + ' / ' + (r.total || 0) + ' 步</span>'
        + '<span class="pl-step-id">' + esc(t) + '</span>'
        + (r.error ? '<span class="pl-badge warn">' + esc(String(r.error).slice(0, 50)) + '</span>' : '')
        + '<a href="' + esc(href) + '">打开画布 →</a>'
        + '</div>';
    }).join('');
    return '<details class="pl-runs"><summary>最近执行记录（' + list.length + ' 条）</summary>'
      + '<div class="pl-runs-list">' + items + '</div></details>';
  }

  function pipelineCard(pipe) {
    var stepsArr = pipe.steps || [];
    var steps = stepsArr.map(function (s, i) { return stepRow(pipe, s, i, stepsArr.length); }).join('');
    return '<div class="pl-card" data-pipe="' + esc(pipe.id) + '">'
      + '<div class="pl-card-h">'
      + '<div class="pl-card-meta">'
      + '<div class="pl-card-title-row">'
      + '<input type="text" class="pl-pipe-name" data-role="pipe-name" maxlength="40" value="' + esc(pipe.name || pipe.id) + '">'
      + '<span class="pl-pipe-id">' + esc(pipe.id) + '</span></div>'
      + '<input type="text" class="pl-pipe-desc" data-role="pipe-desc" maxlength="200"'
      + ' value="' + esc(pipe.desc || '') + '" placeholder="一句话说明这条流程做什么">'
      + '</div>'
      + '<div class="pl-card-acts">'
      + '<button class="btn ghost sm" type="button" data-act="add-step" data-pipe="' + esc(pipe.id) + '">＋ 加一步</button>'
      + '<button class="btn ghost sm danger" type="button" data-act="del-pipe" data-pipe="' + esc(pipe.id) + '">删除</button>'
      + '</div></div>'
      + '<div class="pl-steps">' + steps + '</div>'
      + runsDrawerHtml(pipe.id)
      + '</div>';
  }

  function renderPacksPane() {
    var box = $('plPacksPane');
    if (!box) return;
    var packs = skillPacks();
    $('plPackCount').textContent = String(packs.length);
    if (!packs.length) {
      box.innerHTML = '<div class="pl-empty">尚未安装任何技能包。点击右上角「安装 / 更新技能包」装入。</div>';
      return;
    }
    box.innerHTML = packs.map(function (p) {
      var sk = (p.skills || [])[0] || {};
      var ver = sk.version ? ' v' + sk.version : '';
      var attr = p.attribution || {};
      var canSync = /^https:\/\/(?:github|gitee|gitcode)\.com\//i.test(String(attr.url || ''));
      return '<div class="pl-pack">'
        + '<div class="pl-pack-h"><b>' + esc(p.id) + esc(ver) + '</b>'
        + '<span class="pl-pack-meta">' + (p.skills_count || 0) + ' 个技能 · ' + (p.files || 0) + ' 个文件</span>'
        + (canSync ? '<button class="btn ghost sm" type="button" data-act="update-pack" data-pack="' + esc(p.id) + '">更新</button>' : '')
        + '</div>'
        + attrHtml(attr, false)
        + (sk.desc ? '<p class="pl-pack-desc">' + esc(sk.desc) + '</p>' : '')
        + '<p class="pl-pack-entry">入口：<code>' + esc(p.entry || '—') + '</code></p>'
        + '</div>';
    }).join('');
  }

  function tagsOf(skill) {
    var out = [];
    if (skill.auto === true) out.push('<span class="pl-tag auto">自动内嵌</span>');
    var ts = skill.targets || [];
    if (ts.length) {
      ts.forEach(function (t) {
        out.push('<span class="pl-tag">' + esc(t === 'h3' ? '视频' : (t === 'image' ? '图片' : t)) + '</span>');
      });
    } else {
      out.push('<span class="pl-tag">全部载体</span>');
    }
    if (skill.source) out.push('<span class="pl-tag src">' + esc(skill.source) + '</span>');
    return out.join('');
  }

  function skillCard(skill) {
    var id = skill.id;
    var refs = refCount(id);
    var body = skill.prompt || '';
    var ts = skill.targets || [];
    return '<details class="pl-skill"' + (state.open[id] ? ' open' : '')
      + ' data-skill="' + esc(id) + '">'
      + '<summary><b>' + esc(skill.name || id) + '</b>'
      + '<span class="pl-step-id">' + esc(id) + '</span>'
      + '<span class="pl-tags" data-role="tags">' + tagsOf(skill) + '</span>'
      + '<span class="pl-skill-ref' + (refs ? '' : (skill.auto === true ? '' : ' bad')) + '">'
      + (refs ? '被 ' + refs + ' 个步骤引用'
        : (skill.auto === true ? '画布自动内嵌中 · 助手按配方写'
                               : '未挂步骤 · 可在画布或对话中点名'))
      + '</span>'
      + '<span class="pl-skill-state" data-role="state"></span></summary>'
      + '<div class="pl-skill-body">'
      + '<label class="pl-skill-name"><span>显示名</span>'
      + '<input type="text" data-role="name" maxlength="40" value="' + esc(skill.name || id) + '"></label>'
      + '<div class="pl-skill-auto">'
      + '<label><input type="checkbox" data-role="auto"'
      + (skill.auto === true ? ' checked' : '') + '> 自动内嵌</label>'
      + '<span class="pl-auto-targets">'
      + '<label><input type="checkbox" data-role="target" value="h3"'
      + (ts.indexOf('h3') >= 0 ? ' checked' : '') + '> 视频</label>'
      + '<label><input type="checkbox" data-role="target" value="image"'
      + (ts.indexOf('image') >= 0 ? ' checked' : '') + '> 图片</label></span>'
      + '<span class="pl-auto-note">勾上「自动内嵌」后，画布提示词框不指定技能时会按载体自动用这条；'
      + '载体两个都不勾＝不限制。</span>'
      + '</div>'
      + '<textarea data-role="prompt" rows="6" placeholder="这一步的提示词配方">'
      + esc(body) + '</textarea>'
      + '<div class="pl-skill-foot">'
      + '<span class="pl-skill-hint" data-role="hint">' + esc(hintOf(body.length)) + '</span>'
      + '<button class="btn ghost sm" type="button" data-act="revert-skill"'
      + ' data-skill="' + esc(id) + '" disabled>撤销改动</button>'
      + '<button class="btn sm" type="button" data-act="save-skill-body"'
      + ' data-skill="' + esc(id) + '" disabled>保存</button>'
      + '<button class="btn ghost sm danger" type="button" data-act="del-skill"'
      + ' data-skill="' + esc(id) + '">删除</button>'
      + '</div></div></details>';
  }

  function draftSkillCard() {
    if (!state.draftSkill) return '';
    return '<div class="pl-skill draft">'
      + '<div class="pl-draft-row"><input data-role="new-id" placeholder="技能 id（小写字母/数字/-/_）">'
      + '<input data-role="new-name" placeholder="显示名"></div>'
      + '<textarea data-role="new-prompt" rows="4" placeholder="这一步的提示词配方"></textarea>'
      + '<div class="pl-skill-foot">'
      + '<button class="btn ghost sm" type="button" data-act="cancel-skill">取消</button>'
      + '<button class="btn sm" type="button" data-act="save-skill">保存技能</button>'
      + '</div></div>';
  }

  function pendingEdits() {
    var out = {};
    Array.prototype.forEach.call(
      document.querySelectorAll('.pl-skill:not(.draft)'),
      function (box) {
        if (!isDirty(box)) return;
        out[box.getAttribute('data-skill')] = fieldsOf(box);
      });
    return out;
  }

  function restoreEdits(pending) {
    Object.keys(pending).forEach(function (id) {
      var box = skillBox(id);
      if (!box) return;
      var nameEl = box.querySelector('[data-role="name"]');
      var ta = box.querySelector('[data-role="prompt"]');
      if (nameEl) nameEl.value = pending[id].name;
      if (ta) ta.value = pending[id].prompt;
      var autoEl = box.querySelector('[data-role="auto"]');
      if (autoEl) autoEl.checked = !!pending[id].auto;
      Array.prototype.forEach.call(box.querySelectorAll('[data-role="target"]'),
        function (x) { x.checked = (pending[id].targets || []).indexOf(x.value) >= 0; });
      refreshHint(box);
      markState(box, true);
    });
  }

  function renderAutoBrief() {
    var el = $('plAutoBrief');
    if (!el) return;
    var rows = ((state.data && state.data.skills) || []).filter(function (s) {
      return s.auto === true;
    });
    var by = { h3: [], image: [] };
    rows.forEach(function (s) {
      var ts = s.targets && s.targets.length ? s.targets : ['h3', 'image'];
      ts.forEach(function (t) { if (by[t]) by[t].push(s.name || s.id); });
    });
    var parts = [];
    if (!rows.length) {
      parts.push('<span class="pl-auto-empty">还没有自动内嵌配方：画布提示词框目前用通用写法。</span>');
    } else {
      parts.push('<b>自动内嵌</b>');
      if (by.h3.length) parts.push('<span>视频 → ' + esc(by.h3.join('、')) + '</span>');
      if (by.image.length) parts.push('<span>图片 → ' + esc(by.image.join('、')) + '</span>');
    }
    parts.push('<button class="btn ghost sm" type="button" data-act="goto-skills">管理短配方 ↓</button>');
    el.innerHTML = parts.join('');
  }

  function applyTab() {
    var isPacks = state.tab === 'packs';
    $('plPacksPane').hidden = !isPacks;
    $('plSkillsPane').hidden = isPacks;
    $('plPackActs').hidden = !isPacks;
    $('plSkillActs').hidden = isPacks;
    Array.prototype.forEach.call(document.querySelectorAll('.pl-tab'), function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-tab') === state.tab);
    });
  }

  function render() {
    var d = state.data;
    if (!d) return;
    var pending = $('plSkills').children.length ? pendingEdits() : {};
    $('plCount').textContent = (d.pipelines || []).length + ' 条流程 · '
      + skillPacks().length + ' 个技能包 · ' + (d.skills || []).length + ' 条短配方';
    $('plSkillCount').textContent = String((d.skills || []).length);

    renderStatusBar();
    renderPresets();

    $('plDefSkill').innerHTML = optionList((d.skills || []).map(function (s) {
      return { id: s.id, label: s.name || s.id };
    }), d.defaults.skill, '不指定');
    $('plDefProvider').innerHTML = optionList(providerIds(''), d.defaults.provider, '自动挑一个可用厂商');
    $('plDefModel').innerHTML = optionList(modelsOf(d.defaults.provider, ''), d.defaults.model,
      d.defaults.provider ? '自动挑' : '先选厂商');
    var defSum = [];
    if (d.defaults.provider) defSum.push('厂商：' + d.defaults.provider);
    if (d.defaults.model) defSum.push('模型：' + d.defaults.model);
    if (d.defaults.skill) defSum.push('技能：' + d.defaults.skill);
    $('plDefSummary').textContent = defSum.length ? defSum.join(' · ') : '当前全部跟随自动挑选';

    $('plList').innerHTML = (d.pipelines || []).map(pipelineCard).join('')
      || '<div class="pl-empty">还没有流程。可从上方一键套用全流程模板，或点「新增空流程」。</div>';

    renderPacksPane();
    state.orig = {};
    (d.skills || []).forEach(function (s) {
      state.orig[s.id] = { name: s.name || s.id, prompt: s.prompt || '',
        auto: s.auto === true, targets: s.targets || [] };
    });
    $('plSkills').innerHTML = (d.skills || []).map(skillCard).join('') + draftSkillCard();
    restoreEdits(pending);
    renderAutoBrief();
    applyTab();
  }

  /* ------------------------------------------------------------ 读写 */

  function load() {
    return fetch(API + '/agents/pipelines')
      .then(function (r) { return r.json(); })
      .then(function (d) { state.data = d; render(); })
      .catch(function (e) { flash('读取失败：' + (e && e.message || e), true); });
  }

  function loadRuns() {
    return fetch(API + '/pipeline-runs?limit=30')
      .then(function (r) { return r.ok ? r.json() : { runs: [] }; })
      .then(function (d) {
        state.runs = (d && d.runs) || [];
        if (state.data) render();
      })
      .catch(function () {});
  }

  function send(method, url, body) {
    if (state.busy) return Promise.reject(new Error('上一次还没存完'));
    state.busy = true;
    return fetch(url, {
      method: method, headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      state.busy = false;
      if (r.ok) return r.json();
      return r.json().catch(function () { return {}; }).then(function (err) {
        throw new Error(err.detail || ('HTTP ' + r.status));
      });
    }).catch(function (e) {
      state.busy = false;
      throw e;
    });
  }

  function parsePackVal(val) {
    var s = String(val || '').trim();
    if (!s || s.indexOf(':') < 0) return null;
    var idx = s.indexOf(':');
    var pack = s.slice(0, idx);
    var path = s.slice(idx + 1);
    return pack ? { pack: pack, path: path } : null;
  }

  /* 从 DOM 读回整条流程，同时保留 gate.note / gate.groups 与 params 其他字段。 */
  function collect(pipeId) {
    var pipe = findPipe(pipeId);
    var card = document.querySelector('[data-pipe="' + pipeId + '"]');
    if (!pipe || !card) return null;
    var old = {};
    (pipe.steps || []).forEach(function (s) { old[s.id] = s; });
    var steps = [];
    Array.prototype.forEach.call(card.querySelectorAll('[data-step]'), function (row) {
      var id = row.getAttribute('data-step');
      var prev = old[id] || {};
      var capEl = row.querySelector('[data-role="cap"]');
      var cap = capEl ? capEl.value : (prev.capability || 'text');
      var nameEl = row.querySelector('[data-role="step-name"]');
      var provEl = row.querySelector('[data-role="provider"]');
      var modEl = row.querySelector('[data-role="model"]');
      var spEl = row.querySelector('[data-role="skill-pack"]');
      var refsEl = row.querySelector('[data-role="refs-from"]');
      var modeEl = row.querySelector('[data-role="shot-mode"]');
      var thinkEl = row.querySelector('[data-role="thinking"]');
      var gbEl = row.querySelector('[data-role="gate-before"]');
      var gaEl = row.querySelector('[data-role="gate-after"]');

      var params = Object.assign({}, prev.params || {});
      if (refsEl) {
        if (refsEl.value) params.refs_from = refsEl.value;
        else delete params.refs_from;
      }
      if (modeEl) {
        if (modeEl.value) params.shot_mode = modeEl.value;
        else delete params.shot_mode;
      } else if (cap !== 'video' && cap !== 'text') {
        delete params.shot_mode;
      }
      if (thinkEl) {
        if (thinkEl.value) params.thinking = thinkEl.value;
        else delete params.thinking;
      } else if (cap !== 'text') {
        delete params.thinking;
      }
      var prevGate = prev.gate || {};
      var stepObj = {
        id: id,
        name: ((nameEl && nameEl.value) || '').trim() || prev.name || id,
        capability: cap,
        enabled: row.querySelector('[data-role="enabled"]').checked,
        skill: row.querySelector('[data-role="skill"]').value,
        provider: cap === 'compose' ? '' : (provEl ? provEl.value : ''),
        model: cap === 'compose' ? '' : (modEl ? modEl.value : ''),
        params: params,
        gate: {
          before: !!(gbEl && gbEl.checked),
          after: !!(gaEl && gaEl.checked),
          note: prevGate.note || '',
          groups: prevGate.groups || []
        }
      };
      var spObj = parsePackVal(spEl ? spEl.value : '');
      if (spObj) stepObj.skill_pack = spObj;
      steps.push(stepObj);
    });
    var pnameEl = card.querySelector('[data-role="pipe-name"]');
    var pdescEl = card.querySelector('[data-role="pipe-desc"]');
    return {
      id: pipe.id,
      name: ((pnameEl && pnameEl.value) || '').trim() || pipe.name || pipe.id,
      desc: (pdescEl ? pdescEl.value : (pipe.desc || '')).trim(),
      steps: steps
    };
  }

  function savePipeline(pipeId, overridePayload) {
    var payload = overridePayload || collect(pipeId);
    if (!payload) return;
    return send('PUT', API + '/agents/pipelines', payload)
      .then(function () { flash('已保存'); return load(); })
      .catch(function (e) { flash('没保存：' + e.message, true); return load(); });
  }

  function addStep(pipeId) {
    var payload = collect(pipeId);
    if (!payload) return;
    var n = payload.steps.length + 1;
    var id = 'step' + n;
    while (payload.steps.some(function (s) { return s.id === id; })) { n += 1; id = 'step' + n; }
    payload.steps.push({
      id: id, name: '新步骤 ' + n, skill: '', capability: 'text',
      provider: '', model: '', params: {}, gate: { before: false, after: false, note: '', groups: [] },
      enabled: true
    });
    savePipeline(pipeId, payload);
  }

  function moveStep(pipeId, stepId, delta) {
    var payload = collect(pipeId);
    if (!payload) return;
    var idx = -1;
    payload.steps.forEach(function (s, i) { if (s.id === stepId) idx = i; });
    var target = idx + delta;
    if (idx < 0 || target < 0 || target >= payload.steps.length) return;
    var tmp = payload.steps[idx];
    payload.steps[idx] = payload.steps[target];
    payload.steps[target] = tmp;
    savePipeline(pipeId, payload);
  }

  function removeStep(pipeId, stepId) {
    var payload = collect(pipeId);
    if (!payload || payload.steps.length <= 1) return;
    payload.steps = payload.steps.filter(function (s) { return s.id !== stepId; });
    savePipeline(pipeId, payload);
  }

  function applyPreset(presetId) {
    send('POST', API + '/agents/pipelines/presets', { preset_id: presetId, replace: true })
      .then(function (res) {
        var name = (res.pipeline && res.pipeline.name) || presetId;
        flash('已套用「' + name + '」');
        return load().then(function () {
          var card = document.querySelector('[data-pipe="' + presetId + '"]');
          if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      })
      .catch(function (e) { flash(e.message, true); });
  }

  /* ------------------------------------------------------------ 技能保存 */

  function onDefaultChange() {
    send('PUT', API + '/agents/pipelines/defaults', {
      provider: $('plDefProvider').value,
      model: $('plDefModel').value,
      skill: $('plDefSkill').value
    }).then(function () { flash('已保存'); return load(); })
      .catch(function (e) { flash('没保存：' + e.message, true); return load(); });
  }

  function saveDraftSkill() {
    var idEl = document.querySelector('.pl-skill.draft [data-role="new-id"]');
    var nameEl = document.querySelector('.pl-skill.draft [data-role="new-name"]');
    var promptEl = document.querySelector('.pl-skill.draft [data-role="new-prompt"]');
    var id = (idEl && idEl.value || '').trim();
    var prompt = (promptEl && promptEl.value || '').trim();
    if (!id) { flash('技能 id 不能为空', true); return; }
    if (!prompt) { flash('技能要有提示词', true); return; }
    send('PUT', API + '/agents/pipelines/skills',
      { id: id, name: (nameEl && nameEl.value || '').trim() || id, prompt: prompt })
      .then(function () { state.draftSkill = null; flash('已新建技能'); return load(); })
      .catch(function (e) { flash('没保存：' + e.message, true); });
  }

  function saveSkillBox(box, attempt) {
    if (!box) return Promise.resolve(null);
    if (state.busy) {
      if ((attempt || 0) < 12) {
        return new Promise(function (done) { setTimeout(done, 120); })
          .then(function () { return saveSkillBox(box, (attempt || 0) + 1); });
      }
      flash('还有一次保存没写完，稍等一下再试', true);
      return Promise.resolve(null);
    }
    var id = box.getAttribute('data-skill');
    var now = fieldsOf(box);
    if (!now.prompt.trim()) {
      flash('技能要有提示词，空的不给存', true);
      return Promise.resolve(null);
    }
    return send('PUT', API + '/agents/pipelines/skills',
      { id: id, name: now.name || id, prompt: now.prompt,
        auto: now.auto, targets: now.targets })
      .then(function (res) {
        var skill = (res && res.skill)
          || { id: id, name: now.name || id, prompt: now.prompt.trim(),
               auto: now.auto, targets: now.targets };
        state.orig[id] = { name: skill.name, prompt: skill.prompt,
          auto: skill.auto === true, targets: skill.targets || [] };
        var tagsEl = box.querySelector('[data-role="tags"]');
        if (tagsEl) tagsEl.innerHTML = tagsOf(skill);
        renderAutoBrief();
        var title = box.querySelector('summary b');
        if (title) title.textContent = skill.name;
        var nameEl = box.querySelector('[data-role="name"]');
        if (nameEl) nameEl.value = skill.name;
        var ta = box.querySelector('[data-role="prompt"]');
        if (ta && ta.value !== skill.prompt) ta.value = skill.prompt;
        renameInOptions(id, skill.name);
        refreshHint(box);
        markState(box, false);
        flash('已保存「' + skill.name + '」');
        return skill;
      })
      .catch(function (e) { flash('没保存：' + e.message, true); return null; });
  }

  function revertSkillBox(box) {
    if (!box) return;
    var old = state.orig[box.getAttribute('data-skill')];
    if (!old) return;
    var nameEl = box.querySelector('[data-role="name"]');
    var ta = box.querySelector('[data-role="prompt"]');
    if (nameEl) nameEl.value = old.name;
    if (ta) ta.value = old.prompt;
    refreshHint(box);
    markState(box, false);
    flash('已还原到上次保存的内容');
  }

  function installBuiltins() {
    send('POST', API + '/prompt-skills/install').then(function (res) {
      var n = (res.added || []).length;
      flash(n ? ('装入 ' + n + ' 个内置技能') : '内置技能都已存在，没有覆盖');
      return load();
    }).catch(function (e) { flash('装入失败：' + e.message, true); });
  }

  function uploadSkillFile(file) {
    var fd = new FormData();
    fd.append('file', file);
    fetch(API + '/prompt-skills/upload', { method: 'POST', body: fd })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (box) {
          if (!r.ok) throw new Error(box.detail || ('HTTP ' + r.status));
          return box;
        });
      })
      .then(function (box) {
        flash('已导入技能「' + ((box.skill && box.skill.name) || '?') + '」');
        return load();
      })
      .catch(function (e) { flash('导入失败：' + e.message, true); });
  }

  /* ------------------------------------------------------------ 事件绑定 */

  function bind() {
    var fileEl = $('plSkillFile');
    if (fileEl) fileEl.addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (f) uploadSkillFile(f);
      this.value = '';
    });
    $('plDefSkill').addEventListener('change', onDefaultChange);
    $('plDefProvider').addEventListener('change', onDefaultChange);
    $('plDefModel').addEventListener('change', onDefaultChange);

    document.addEventListener('change', function (e) {
      var el = e.target;
      var card = el.closest && el.closest('[data-pipe]');
      if (!card) return;
      var role = el.getAttribute && el.getAttribute('data-role');
      if (!role) return;
      if (role === 'cap') {
        var row = el.closest('[data-step]');
        var prov = row && row.querySelector('[data-role="provider"]');
        var mod = row && row.querySelector('[data-role="model"]');
        if (prov) prov.value = '';
        if (mod) mod.value = '';
      } else if (role === 'provider') {
        var row2 = el.closest('[data-step]');
        var mod2 = row2 && row2.querySelector('[data-role="model"]');
        if (mod2) mod2.value = '';
      }
      savePipeline(card.getAttribute('data-pipe'));
    });

    document.addEventListener('click', function (e) {
      var pcatBtn = e.target.closest && e.target.closest('[data-pcat]');
      if (pcatBtn) {
        state.presetCat = pcatBtn.getAttribute('data-pcat') || 'all';
        renderPresets();
        return;
      }
      var tabBtn = e.target.closest && e.target.closest('.pl-tab');
      if (tabBtn) {
        state.tab = tabBtn.getAttribute('data-tab') || 'packs';
        applyTab();
        return;
      }
      var btn = e.target.closest && e.target.closest('[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      var card = btn.closest('[data-pipe]');
      var pid = btn.getAttribute('data-pipe') || (card && card.getAttribute('data-pipe'));
      var stepRowEl = btn.closest('[data-step]');
      var sid = stepRowEl && stepRowEl.getAttribute('data-step');

      if (act === 'open-agents') { openSettings('pipelines'); return; }
      if (act === 'open-packs') { openSettings('skills'); return; }
      if (act === 'update-pack') {
        var upId = btn.getAttribute('data-pack');
        if (!upId) return;
        btn.disabled = true;
        btn.textContent = '更新中…';
        send('POST', API + '/prompt-skills/packs/' + encodeURIComponent(upId) + '/update', {})
          .then(function (res) {
            flash('「' + upId + '」' + ((res && res.message) || '已更新'));
            return load();
          })
          .catch(function (err) {
            btn.disabled = false;
            btn.textContent = '更新';
            flash('更新失败：' + err.message, true);
          });
        return;
      }
      if (act === 'update-all-packs') {
        btn.disabled = true;
        btn.textContent = '更新中…';
        send('POST', API + '/prompt-skills/packs/update-all', {})
          .then(function (res) {
            var ok = (res && res.updated) || [];
            var bad = (res && res.failed) || [];
            var changed = ok.filter(function (x) { return x.changed; }).length;
            flash(ok.length || bad.length
              ? ('同步完成：' + ok.length + ' 个成功' + (changed ? '（' + changed + ' 个有新版本）' : '')
                 + (bad.length ? '，' + bad.length + ' 个失败' : ''))
              : '没有可从外部更新的技能包', bad.length > 0 && !ok.length);
            return load();
          })
          .catch(function (err) { flash('批量更新失败：' + err.message, true); })
          .then(function () { btn.disabled = false; btn.textContent = '全部更新外部包'; });
        return;
      }
      if (act === 'apply-preset') { applyPreset(btn.getAttribute('data-preset')); return; }
      if (act === 'add-step') { addStep(pid); return; }
      if (act === 'step-up') { moveStep(pid, sid, -1); return; }
      if (act === 'step-down') { moveStep(pid, sid, 1); return; }
      if (act === 'step-del') { removeStep(pid, sid); return; }
      if (act === 'del-pipe') {
        send('DELETE', API + '/agents/pipelines?pipeline_id=' + encodeURIComponent(pid))
          .then(function () { flash('已删除'); return load(); })
          .catch(function (err) { flash('没删掉：' + err.message, true); });
        return;
      }
      if (act === 'goto-skills') {
        state.tab = 'skills';
        applyTab();
        var target = $('plLibSec');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      if (act === 'install-skills') { installBuiltins(); return; }
      if (act === 'upload-skill') { var fi = $('plSkillFile'); if (fi) fi.click(); return; }
      if (act === 'add-skill') { state.tab = 'skills'; state.draftSkill = {}; render(); return; }
      if (act === 'cancel-skill') { state.draftSkill = null; render(); return; }
      if (act === 'save-skill') { saveDraftSkill(); return; }
      if (act === 'save-skill-body') { saveSkillBox(btn.closest('.pl-skill')); return; }
      if (act === 'revert-skill') { revertSkillBox(btn.closest('.pl-skill')); return; }
      if (act === 'del-skill') {
        var delSid = btn.getAttribute('data-skill');
        send('DELETE', API + '/agents/pipelines/skills?skill_id=' + encodeURIComponent(delSid))
          .then(function () { flash('已删除（引用它的步骤已解绑）'); return load(); })
          .catch(function (err) { flash('没删掉：' + err.message, true); });
        return;
      }
      if (act === 'reset') {
        send('POST', API + '/agents/pipelines/reset')
          .then(function () { flash('已恢复内置'); return load(); })
          .catch(function (err) { flash('没恢复：' + err.message, true); });
        return;
      }
      if (act === 'add-pipeline') {
        var n = ((state.data && state.data.pipelines) || []).length + 1;
        var nid = 'flow' + n;
        var ids = ((state.data && state.data.pipelines) || []).map(function (p) { return p.id; });
        while (ids.indexOf(nid) >= 0) { n += 1; nid = 'flow' + n; }
        send('PUT', API + '/agents/pipelines', {
          id: nid, name: '新流程 ' + n, desc: '',
          steps: [
            { id: 'extract', name: '提取资产', capability: 'text', skill: '', gate: { after: true } },
            { id: 'art', name: '资产参考图', capability: 'image', skill: '', gate: { after: true } },
            { id: 'clip', name: '镜头视频', capability: 'video', skill: '', params: { refs_from: 'art' }, gate: { before: true } }
          ]
        }).then(function () { flash('已新建流程'); return load(); })
          .catch(function (err) { flash('没建成：' + err.message, true); });
      }
    });

    document.addEventListener('input', function (e) {
      var box = e.target.closest && e.target.closest('.pl-skill:not(.draft)');
      if (!box || !e.target.matches('[data-role="name"], [data-role="prompt"]')) return;
      refreshHint(box);
      markState(box, isDirty(box));
    });

    document.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey) || String(e.key).toLowerCase() !== 's') return;
      var box = e.target.closest && e.target.closest('.pl-skill:not(.draft)');
      if (!box) return;
      e.preventDefault();
      if (isDirty(box)) saveSkillBox(box);
    });

    document.addEventListener('toggle', function (e) {
      var box = e.target;
      if (!box || !box.classList || !box.classList.contains('pl-skill')) return;
      var id = box.getAttribute('data-skill');
      state.open[id] = !!box.open;
      if (!box.open && !box.classList.contains('draft') && isDirty(box)) saveSkillBox(box);
    }, true);

    document.addEventListener('blur', function (e) {
      var box = e.target.closest && e.target.closest('.pl-skill:not(.draft)');
      if (!box || !e.target.matches('[data-role="name"], [data-role="prompt"]')) return;
      var next = e.relatedTarget;
      if (next && next.closest && next.closest('.pl-skill') === box) return;
      if (isDirty(box)) saveSkillBox(box);
    }, true);
  }

  function checkEngine() {
    var dot = $('engineDot');
    var txt = $('engineText');
    if (!dot || !txt) return;
    fetch(API + '/status', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (d) {
        var ok = !!(d && (d.comfy_ok || d.comfy_connected || d.online));
        dot.className = 'dot ' + (ok ? 'ok' : 'off');
        txt.textContent = ok ? 'ComfyUI 已连接' : '本机未连接（可用云端）';
      })
      .catch(function () {
        dot.className = 'dot off';
        txt.textContent = '执行端状态未读到';
      });
  }

  bind();
  load();
  loadRuns();
  checkEngine();
})();
