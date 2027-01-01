/* 简版镜头工作区：单个编辑器 + 独立预览 + 可排序镜头条。 */
(function () {
  'use strict';
  var U = window.__lfdUx;
  if (!U) return;
  var e = function (s) { return window.TingyinDOM.esc(s == null ? '' : s); };
  var drag = null;
  function button(text, act, idx, disabled, cls) {
    return '<button type="button" class="lfs-btn ' + (cls || 'sm') + '" data-lfd="' + act + '" data-idx="' + idx + '"' +
      (disabled ? ' disabled' : '') + '>' + text + '</button>';
  }
  function current(n, D) { return Math.max(0, Math.min(Number(D.sel) || 0, Math.max(0, (n.segments || []).length - 1))); }
  function modePickerHtml(n, D, active) {
    var L = window.__longform;
    var rows = L && Array.isArray(L.recipeList) ? L.recipeList : [];
    var selected = n.recipeId || (L && L.recipeOf ? (L.recipeOf('', n) || {}).id : '');
    var opts = rows.filter(function (r) { return r.orchestration !== 'whole' || r.id === n.recipeId; }).map(function (r) {
      var label = r.orchestration === 'whole' ? (r.menu_label || r.label) :
        r.audio_required === false ? '多参短剧 · 生成对白' : '数字人口型 · 跟随音频';
      return '<option value="rec:' + e(r.id) + '"' + (!n.firstWorkflow && r.id === selected ? ' selected' : '') + '>' + e(label) + '</option>';
    }).join('');
    if (n.firstWorkflow) opts = '<option value="wf:' + e(n.firstWorkflow) + '" selected>当前自定义模型</option>' + opts;
    if (!opts) return '';
    if (!n.firstWorkflow && !rows.some(function (r) { return r.id === selected; })) opts = '<option value="" selected disabled>请选择创作方式</option>' + opts;
    return '<label class="lfs-creation-mode"><select data-lfd-model-std aria-label="创作方式"' + (active ? ' disabled' : '') + '>' + opts + '</select></label>';
  }
  function promptEditorHtml(s, i, disabled, fallback) {
    var text = String(s.prompt || '');
    var input = '<label class="lfs-field lfs-prompt-field">画面描述<textarea data-lfs-seg-prompt data-idx="' + i + '" placeholder="描述这一镜的主体动作、景别与运镜；留空则跟随统一描述"' +
      (disabled ? ' disabled' : '') + '>' + e(text) + '</textarea></label>';
    var speech = U.speech ? U.speech.summaryHtml(s.dialogue || text || fallback, e) : '';
    if (!/subject_definitions|retention_analysis|detailed_description/.test(text)) return speech + input;
    var match = text.match(/(?:^|\n)summary\s*:?\s*\n([\s\S]*?)(?=\n\s*(?:retention_analysis|detailed_description|overall_soundscape)|$)/i);
    var lines = [], rx = /<d>\s*(?:\[Chinese\])?\s*([\s\S]*?)<\/d>/gi, found;
    while ((found = rx.exec(text))) { if (lines.indexOf(found[1].trim()) < 0) lines.push(found[1].trim()); }
    return speech + (speech ? '' : '<div class="lfs-shot-overview"><span class="lfs-hint">' + (lines.length ? '本镜台词' : '镜头概述') + '</span><p>' +
      e(lines.length ? lines.join('\n') : match ? match[1].trim().slice(0, 220) : '已配置完整镜头描述，可展开查看或修改。') + '</p></div>') +
      '<details class="lfs-details" data-lfs-details="prompt"><summary>查看 / 编辑完整生成描述 · ' + text.length + ' 字</summary>' + input + '</details>';
  }
  function previewHtml(n, D, state, active) {
    var idx = current(n, D), s = (n.segments || [])[idx];
    var finalUrl = n.finalUrl || (n.jobResult && n.jobResult.url) || '';
    var url = state.previewMode === 'final' && finalUrl ? finalUrl : (s && s.videoFile ? D.outUrl(s.videoFile) : '');
    var refs = s ? D.segRefs(n, s) : D.sharedImgs(n);
    var image = refs[0] ? D.refUrl(refs[0]) : '';
    var media = url ? '<video src="' + e(url) + '" controls playsinline preload="metadata"></video>'
      : (image ? '<img class="lfs-reference-preview" src="' + e(image) + '" alt="当前镜头参考图">' : '<span class="lfs-empty-icon">▷</span>');
    return '<section class="lfs-stage-pane"><div class="lfs-stage-top"><span>' + (state.previewMode === 'final' && finalUrl ? '完整成片' : '镜头预览') + '</span>' +
      '<span class="lfs-sp"></span><button class="lfs-pill' + (state.previewMode !== 'final' ? ' on' : '') + '" data-lfs="pv-mode" data-pv="seg">当前镜头</button>' +
      (finalUrl ? '<button class="lfs-pill' + (state.previewMode === 'final' ? ' on' : '') + '" data-lfs="pv-mode" data-pv="final">完整成片</button>' : '') + '</div>' +
      '<div class="lfs-video-box" data-lfd-stage="' + idx + '"><div class="lfd-preview">' + media +
      (!url ? '<div class="lfs-preview-caption">' + (active ? '正在生成，预览自动更新' : image ? '参考图预览 · 生成后在这里播放' : '添加素材或写下想法，开始你的第一个镜头') + '</div>' : '') + '</div></div>' +
      '<div class="lfs-stage-bottom">' + button('←', 'prev-seg', idx, idx <= 0) + '<span>' +
      (s ? '第 ' + (idx + 1) + ' / ' + n.segments.length + ' 镜 · ' + Number(s.start).toFixed(1) + '–' + Number(s.end).toFixed(1) + 's' : '尚未规划镜头') + '</span>' +
      button('→', 'next-seg', idx, idx >= (n.segments || []).length - 1) + '<span class="lfs-sp"></span>' +
      (url ? '<span class="lfs-hint">点击视频播放</span>' : '<button class="lfd-link" data-lfs="step" data-step="2">一键自动分镜 →</button>') + '</div></section>';
  }
  function seamField(n, s, i, disabled) {
    var mode = !i || s.anchor === false || n.continuityEnabled === false ? 'hard-cut' : (s.seam === 'action-match' ? 'action-match' : 'tail-frame');
    return '<label class="lfs-field">接上一镜<select data-lfs-field="seam" data-idx="' + i + '"' + (disabled || !i ? ' disabled' : '') + '>' +
      Object.keys(U.compose.labels).map(function (k) { return '<option value="' + k + '"' + (mode === k ? ' selected' : '') + '>' + U.compose.labels[k] + '</option>'; }).join('') +
      '</select></label>' + (i && n.continuityEnabled === false ? '<span class="lfs-hint">全局衔接已关闭，可在设置中开启</span>' : '');
  }
  function inspectorHtml(n, D, active, state) {
    var i = current(n, D), s = (n.segments || [])[i];
    if (!s) return '<aside class="lfs-inspector"><h3>从一个想法开始</h3><p class="lfs-hint">粘贴剧本，添加音乐或参考图，AI 会给出镜头内容、时长与衔接建议。</p><button class="lfs-btn primary" data-lfs="step" data-step="2">一键分镜</button>' +
      button('＋ 手动添加镜头', 'append-shot', 0, active) + '</aside>';
    var busy = active || D.isPaused(n), disabled = busy || s.editLocked;
    var rewriting = !!(state && state.rewriting[i]);
    return '<aside class="lfs-inspector" aria-label="当前镜头设置"><div class="lfs-card-head"><h3>镜头 ' + (i + 1) + '</h3>' +
      '<span class="lfd-badge ' + D.statusClsOf(D.statusLabelOf(n, s, i, active)) + '">' + e(D.statusLabelOf(n, s, i, active)) + '</span><span class="lfs-sp"></span>' +
      button(s.editLocked ? '解锁' : '锁定', 'toggle-lock', i, busy) + '</div>' +
      '<div class="lfs-field-row"><label class="lfs-field">镜头名称<input data-lfs-field="shotLabel" data-idx="' + i + '" value="' + e(s.shotLabel || '') + '" placeholder="例如：天台近景"' + (disabled ? ' disabled' : '') + '></label>' +
      '<label class="lfs-field short">时长 / 秒<input type="number" min="1" step="0.1" data-lfd-dur data-idx="' + i + '" value="' + D.segDur(s).toFixed(1) + '"' + (disabled ? ' disabled' : '') + '></label></div>' +
      promptEditorHtml(s, i, disabled, D.h3Prompt ? D.h3Prompt(n) : n.prompt) +
      '<div class="lfs-inspector-tools"><button class="lfd-link" data-lfs="ai-rewrite" data-idx="' + i + '"' + (disabled || rewriting ? ' disabled' : '') + '>' + (rewriting ? '正在润色…' : 'AI 润色本镜') + '</button>' +
      (s.videoFile ? button('画面质检', 'ai-qc', i, busy) : '') + '</div>' + seamField(n, s, i, disabled) +
      '<details class="lfs-details" data-lfs-details="shot"><summary>参考素材与对白</summary>' + D.refsSecHtml(n, s, i, disabled) +
      '<label class="lfs-field">衔接说明<textarea rows="2" data-lfs-field="seamNote" data-idx="' + i + '"' + (disabled ? ' disabled' : '') + '>' + e(s.seamNote || '') + '</textarea></label>' +
      '<label class="lfs-field">本镜声音 · 对白 / 自白 / 旁白<textarea rows="3" data-lfs-field="dialogue" data-idx="' + i + '" placeholder="小月：你回来了。&#10;小月（自白）：原来他还记得我。&#10;旁白：夜色渐深。"' + (disabled ? ' disabled' : '') + '>' + e(s.dialogue || '') + '</textarea></label>' +
      '<p class="lfs-hint">对白是角色实际开口；自白是内心声音，角色不张嘴；旁白是画外叙述。请在完整生成描述中保持同样标注。</p></details>' +
      (s.error ? '<p class="lfs-error" role="alert">' + e(s.error) + '</p>' : '') +
      '<p class="lfs-hint lfs-autosave-note">改动自动保存，底部按钮只生成当前镜头。</p></aside>';
  }
  function stripHtml(n, D, active) {
    var segs = n.segments || [], i = current(n, D), busy = active || D.isPaused(n);
    return '<section class="lfs-strip"><div class="lfs-strip-toolbar"><b>分镜</b><span class="lfs-hint">拖动排序 · 点击编辑</span><span class="lfs-sp"></span>' +
      button('← 左移', 'move-left', i, busy || i <= 0) + button('右移 →', 'move-right', i, busy || i >= segs.length - 1) +
      button('复制', 'copy-shot', i, busy || !segs.length) + button('拆分', 'add-group', i, busy || !segs.length || (segs[i] && segs[i].editLocked)) +
      button('移除', 'del-group', i, busy || segs.length < 2 || (segs[i] && segs[i].editLocked)) + '</div>' +
      '<div class="lfs-filmstrip" role="group" aria-label="分镜顺序">' + segs.map(function (s, k) {
        var joined = s.anchor !== false && n.continuityEnabled !== false;
        var refs = D.segRefs(n, s), image = s.videoFile ? D.outUrl(s.videoFile) : (refs[0] ? D.refUrl(refs[0]) : '');
        var label = D.statusLabelOf(n, s, k, active);
        return (k ? '<button class="lfs-joint" data-lfd-joint="' + k + '"' + (busy || s.editLocked || n.continuityEnabled === false ? ' disabled' : '') +
          ' title="' + (!joined ? '独立切镜，点击改为连续衔接' : '衔接上镜，点击改为独立切镜') + '">' + (!joined ? '独立' : '衔接') + '</button>' : '') +
          '<button type="button" class="lfs-frame' + (i === k ? ' sel' : '') + '" data-lfs="sel-shot" data-idx="' + k + '" data-lfs-drag="' + k + '"' +
          ' draggable="' + (!busy && !s.editLocked) + '" aria-label="镜头 ' + (k + 1) + ' ' + e(s.shotLabel || '') + '" aria-current="' + (i === k) + '">' +
          '<span class="lfs-frame-image">' + (image ? '<img src="' + e(D.thumb(image, 220)) + '" alt="" draggable="false" loading="lazy">' : '<span>镜 ' + (k + 1) + '</span>') +
          '<span class="lfs-frame-time">' + D.segDur(s).toFixed(1) + 's</span>' + (s.editLocked ? '<span class="lfs-frame-lock">锁定</span>' : '') + '</span>' +
          '<span class="lfs-frame-title">' + e(s.shotLabel || ('镜头 ' + (k + 1))) + '</span><span class="lfs-frame-status">' + e(label) + '</span></button>';
      }).join('') + button('＋ 添加镜头', 'append-shot', i, busy, 'lfs-frame-add') + '</div></section>';
  }
  function runHtml(n, D, active) {
    var count = (n.segments || []).length, done = D.doneCount(n), paused = D.isPaused(n), busy = active || paused;
    var idx = current(n, D), seg = (n.segments || [])[idx];
    var targets = n._lfRunScope && n._lfRunScope.targets || [];
    var progress = active ? ' · 本次生成 ' + (targets.length || count) + ' 镜' : paused ? ' · 已暂停' : '';
    return '<div class="lfs-runbar"><span class="lfs-hint">' + count + ' 镜 · ' + D.totalOf(n).toFixed(1) + 's · 已完成 ' + done + '/' + count +
      progress + '</span><span class="lfs-sp"></span>' +
      (n._restoryBackup ? button('撤回上次分镜', 'restory-rollback', 0, busy) : '') +
      (active ? button('暂停', 'pause', 0, false) : paused ? button('继续', 'resume', 0, false) : '') +
      (busy ? button('取消任务', 'cancel', 0, false) : '') +
      button('合并成片', 'merge', 0, busy || !n.jobId || done < count || !count) +
      '<details class="lfs-run-more" data-lfs-details="generate"><summary>批量生成</summary><div>' +
      button('补齐未完成（' + (count - done) + ' 镜）', 'run', idx, busy || !count || done >= count) +
      button('全部重新生成（' + count + ' 镜）', 'rerun-all', idx, busy || !count) + '</div></details>' +
      button(seg && seg.videoFile ? '重新生成本镜' : '生成本镜', 'rerun', idx, busy || !seg || seg.editLocked, 'primary') + '</div>';
  }
  function shotEvents(ev) {
    var t = ev.target, D = window.__lfd, H = window.__h3;
    if (!D || !H || !t.matches('[data-lfs-field]')) return;
    var n = H.nodeById(D.openNode), idx = Number(t.dataset.idx), s = n && (n.segments || [])[idx];
    if (!s || s.editLocked || D.isActiveStatus(n.jobStatus) || D.isPaused(n)) return;
    var key = t.getAttribute('data-lfs-field');
    if (key === 'seam') {
      s.seam = t.value; s.anchor = t.value !== 'hard-cut';
      if (s.videoFile) s.stale = true;
      n._draftCuts = true;
    } else s[key] = t.value;
    D.saveSoon();
    if (ev.type === 'change') { D.forceRender(); D.schedule(); }
  }
  document.addEventListener('input', shotEvents);
  document.addEventListener('change', shotEvents);
  document.addEventListener('dragstart', function (ev) {
    var frame = ev.target.closest && ev.target.closest('[data-lfs-drag]');
    if (!frame || frame.draggable === false) return;
    var D = window.__lfd;
    drag = { node: D.openNode, from: Number(frame.dataset.lfsDrag) };
    ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', '镜头排序');
    ev.stopImmediatePropagation();
  }, true);
  document.addEventListener('dragover', function (ev) {
    var frame = ev.target.closest && ev.target.closest('[data-lfs-drag]');
    if (!drag || !frame) return;
    ev.preventDefault(); ev.stopImmediatePropagation(); ev.dataTransfer.dropEffect = 'move';
  }, true);
  document.addEventListener('drop', function (ev) {
    var frame = ev.target.closest && ev.target.closest('[data-lfs-drag]');
    if (!drag || !frame) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    var D = window.__lfd, n = window.__h3.nodeById(drag.node);
    if (n && D.openNode === drag.node) D.reorderSegment(n, drag.from, Number(frame.dataset.lfsDrag));
    drag = null;
  }, true);
  document.addEventListener('dragend', function () { drag = null; }, true);
  U.simpleShots = { previewHtml: previewHtml, inspectorHtml: inspectorHtml, stripHtml: stripHtml, runHtml: runHtml,
    modePickerHtml: modePickerHtml, promptEditorHtml: promptEditorHtml };
})();
