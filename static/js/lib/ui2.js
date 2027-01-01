/* 资产元数据前端出口（UI2）：别名 / 任务模式 / 一句话简介。
 *
 * 与 app/ui_meta.py、app/ui_modes.py 配套：后端是唯一存储与分类引擎，
 * 这里只做「读一次、缓存、写入后同步缓存」，并提供一个轻量编辑弹窗
 * （导入确认 / 列表行内改名改分类 / 恢复原名共用这一套）。
 *
 * 为什么放 static/js/lib/：所有页面都要用（画布模型菜单、应用库、导入流程），
 * 由 app/asset_version.py 在统一出口注入到每个页面 <head> 之后，
 * 并且不占 scripts/frontend_audit.py 的 window 全局额度（lib/ 目录不计入）。
 *
 * 对外：window.TingyinUI2 = { load, asset, displayName, modeLabel, save, reset,
 *                              openEdit, confirmImport, refresh }
 */
(function () {
  'use strict';

  var state = { loaded: false, loading: null, modes: [], assets: {} };

  function esc(v) { return window.TingyinDOM.esc(v); }
  function toast(msg, bad) { window.TingyinDOM.toast(msg, bad); }
  function apiJson(path, method, body) {
    return window.TingyinAPI.json(path, method || 'GET', body);
  }

  /* ------------------------------ 读取与缓存 ------------------------------ */

  function load(force) {
    if (state.loaded && !force) return Promise.resolve(state);
    if (state.loading) return state.loading;
    state.loading = apiJson('/api/ui-meta/assets').then(function (out) {
      state.modes = (out && out.modes) || [];
      state.assets = (out && out.assets) || {};
      state.loaded = true;
      state.loading = null;
      return state;
    }, function (err) {
      state.loading = null;
      throw err;
    });
    return state.loading;
  }

  function refresh() { return load(true); }

  function asset(id) {
    return state.assets[String(id || '')] || null;
  }

  /* 采样策略后缀：导入模板标题常把「任务｜策略」拼在一起（如「视频复刻｜无损融合单采」）。
     展示名只留任务段，策略拆出来放进「参数(n)」抽屉里说明；目录里的原始 label 不改。 */
  var STRATEGY_TAIL = /(单采|满血|无损融合|一次成片|升格|采样|加速|精修|turbo|一采|二采)/i;
  function splitStrategy(raw) {
    var s = String(raw == null ? '' : raw);
    var cut = Math.max(s.lastIndexOf('｜'), s.lastIndexOf('|'));
    if (cut <= 0) return { name: s, strategy: '' };
    var head = s.slice(0, cut).trim();
    var tail = s.slice(cut + 1).trim();
    if (!head || !tail || !STRATEGY_TAIL.test(tail)) return { name: s, strategy: '' };
    return { name: head, strategy: tail };
  }
  function strategyOf(raw) { return splitStrategy(raw).strategy; }

  function displayName(row) {
    var m = asset(row && row.id);
    if (m && m.display_name) {
      /* 用户自己起的别名原样尊重；没别名时服务端给的是原始全名，同样拆掉策略尾巴 */
      if (!m.user_alias) return splitStrategy(String(m.display_name)).name;
      return String(m.display_name);
    }
    var s = String((row && (row.short || row.label || row.name || row.id)) || '');
    return splitStrategy(s).name;
  }

  function modeLabel(modeId) {
    for (var i = 0; i < state.modes.length; i += 1) {
      if (state.modes[i].id === modeId) return state.modes[i].label;
    }
    return '';
  }

  function putAsset(id, next) {
    if (next) state.assets[id] = next;
    try {
      window.dispatchEvent(new CustomEvent('ui2:meta-changed', { detail: { id: id } }));
    } catch (err) { /* 老环境没有 CustomEvent 也不影响数据已保存 */ }
  }

  function save(id, patch) {
    var key = String(id || '');
    if (!key) return Promise.reject(new Error('缺少模型 id'));
    return apiJson('/api/ui-meta/' + encodeURIComponent(key), 'PUT', patch || {}).then(function (out) {
      if (out && out.asset) putAsset(key, out.asset);
      else { state.loaded = false; }
      return out;
    });
  }

  function reset(id) {
    var key = String(id || '');
    if (!key) return Promise.reject(new Error('缺少模型 id'));
    return apiJson('/api/ui-meta/' + encodeURIComponent(key), 'DELETE').then(function (out) {
      if (out && out.asset) putAsset(key, out.asset);
      else { state.loaded = false; }
      return out;
    });
  }

  /* ------------------------------ 编辑弹窗 ------------------------------ */

  var dlg = { el: null, ctx: null };

  function modalHtml() {
    return '<div class="u2-mask" hidden>' +
      '<div class="u2-card" role="dialog" aria-modal="true" aria-labelledby="u2Title">' +
      '<div class="u2-head"><strong class="u2-title" id="u2Title"></strong>' +
      '<button type="button" class="u2-x" data-u2="close" aria-label="关闭">×</button></div>' +
      '<div class="u2-body">' +
      '<div class="u2-raw">原名 <b data-u2="raw"></b><span class="u2-auto" data-u2="auto"></span></div>' +
      '<label class="u2-field"><span>任务模式</span>' +
      '<select class="u2-mode" data-u2="mode"></select></label>' +
      '<label class="u2-field"><span>展示名 <small>留空 = 使用原名</small></span>' +
      '<input class="u2-alias" type="text" maxlength="40" data-u2="alias" autocomplete="off"></label>' +
      '<label class="u2-field"><span>一句话说明 <small>可选，用于引导卡</small></span>' +
      '<input class="u2-desc" type="text" maxlength="80" data-u2="desc" autocomplete="off"></label>' +
      '<p class="u2-hint" data-u2="hint"></p>' +
      '</div>' +
      '<div class="u2-foot"><button type="button" class="u2-btn reset" data-u2="reset" hidden>恢复原名与分类</button>' +
      '<span class="u2-spacer"></span>' +
      '<button type="button" class="u2-btn" data-u2="cancel">取消</button>' +
      '<button type="button" class="u2-btn ok" data-u2="ok">保存</button></div>' +
      '</div></div>';
  }

  function q(sel) { return dlg.el.querySelector('[data-u2="' + sel + '"]'); }

  function ensureModal() {
    if (dlg.el) return dlg.el;
    var wrap = document.createElement('div');
    wrap.innerHTML = modalHtml();
    dlg.el = wrap.firstChild;
    document.body.appendChild(dlg.el);
    dlg.el.addEventListener('click', function (ev) {
      if (ev.target === dlg.el) { closeModal(null); return; }
      var btn = ev.target.closest('[data-u2]');
      if (!btn) return;
      var act = btn.getAttribute('data-u2');
      if (act === 'close' || act === 'cancel') closeModal(null);
      else if (act === 'ok') submitModal();
      else if (act === 'reset') resetModal();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && dlg.el && !dlg.el.hidden) closeModal(null);
    });
    return dlg.el;
  }

  function paintModal(entry, opts) {
    var modes = state.modes || [];
    q('mode').innerHTML = modes.map(function (m) {
      return '<option value="' + esc(m.id) + '">' + esc(m.label) + '</option>';
    }).join('');
    q('raw').textContent = entry.raw_name || entry.display_name || entry.id || '';
    q('auto').textContent = entry.mode_manual
      ? '已手动锁定为「' + (entry.mode_label || entry.mode) + '」· 自动识别为「' +
        (entry.auto_label || entry.auto_mode) + '」'
      : '自动识别为「' + (entry.auto_label || entry.mode_label || entry.mode) + '」' +
        (entry.mode_reason ? ' · ' + entry.mode_reason : '');
    q('mode').value = entry.mode || '';
    q('alias').value = entry.user_alias || '';
    q('desc').value = entry.short_desc || '';
    q('title').textContent = opts.title || '改名与分类';
    q('cancel').textContent = opts.importMode ? '跳过' : '取消';
    q('ok').textContent = opts.importMode ? '确认并保存' : '保存';
    q('reset').hidden = !!opts.importMode;
    q('hint').textContent = opts.importMode
      ? '已自动归类，可直接确认；改名或改分类只影响展示，不会改动原模型参数与调用方式。'
      : '手动改过的分类会被记住，后续自动刷新不会覆盖；点「恢复原名与分类」可一键还原。';
  }

  function openEdit(opts) {
    opts = opts || {};
    var id = String(opts.id || '');
    if (!id) return Promise.resolve(null);
    var mode = opts.importMode ? 'import' : 'edit';
    var ready = load(false).catch(function () { return state; });
    return ready.then(function () {
      var known = asset(id);
      return known ? known : apiJson('/api/ui-meta/asset/' + encodeURIComponent(id)).then(function (out) {
        if (out && out.modes && !state.modes.length) state.modes = out.modes;
        if (out && out.asset) { state.assets[id] = out.asset; putAsset(id, out.asset); }
        return out && out.asset;
      });
    }).then(function (entry) {
      if (!entry) { toast('目录里还没有这条模型，稍后可在应用列表里改名', true); return null; }
      if (opts.title) opts.title = opts.title.replace('{name}', entry.display_name || entry.raw_name || '');
      else opts.title = (mode === 'import' ? '确认导入信息 · ' : '改名与分类 · ') +
        (entry.display_name || entry.raw_name || '');
      ensureModal();
      dlg.ctx = { id: id, mode: mode, entry: entry, onDone: opts.onDone || null };
      paintModal(entry, opts);
      dlg.el.hidden = false;
      setTimeout(function () { q('alias').focus(); }, 20);
      return null;
    });
  }

  function closeModal(result) {
    var ctx = dlg.ctx;
    dlg.ctx = null;
    if (dlg.el) dlg.el.hidden = true;
    if (ctx && typeof ctx.onDone === 'function') {
      try { ctx.onDone(result); } catch (err) { /* 回调异常不影响弹窗已关 */ }
    }
  }

  function submitModal() {
    var ctx = dlg.ctx;
    if (!ctx) return;
    var picked = q('mode').value;
    var patch = {
      userAlias: q('alias').value.trim(),
      shortDesc: q('desc').value.trim()
    };
    /* 选中的就是自动分类 → 清掉手动锁定，继续跟随自动识别；选别的才锁定 */
    patch.mode = picked && picked !== ctx.entry.auto_mode ? picked : '';
    q('ok').disabled = true;
    save(ctx.id, patch).then(function (out) {
      q('ok').disabled = false;
      toast('已保存展示信息');
      closeModal(out && out.asset);
    }, function (err) {
      q('ok').disabled = false;
      toast('保存失败：' + (err && err.message ? err.message : err), true);
    });
  }

  function resetModal() {
    var ctx = dlg.ctx;
    if (!ctx) return;
    q('reset').disabled = true;
    reset(ctx.id).then(function (out) {
      q('reset').disabled = false;
      toast('已恢复原名与自动分类');
      closeModal(out && out.asset);
    }, function (err) {
      q('reset').disabled = false;
      toast('恢复失败：' + (err && err.message ? err.message : err), true);
    });
  }

  function confirmImport(opts) {
    opts = opts || {};
    return openEdit({ id: opts.id, importMode: true, title: opts.title, onDone: opts.onDone });
  }

  /* ------------------------------ 任务模式与意图路由 ------------------------------ */

  /* 后端分类表未到时的兜底中文名（只影响首帧几毫秒；接口到了以 state.modes 为准） */
  var FALLBACK_LABELS = {
    'image.t2i': '文生图', 'image.edit': '单图编辑', 'image.multi_edit': '多图编辑',
    'image.outpaint': '扩图', 'image.inpaint': '局部重绘', 'video.t2v': '文生视频',
    'video.i2v': '图生视频', 'video.flf2v': '首尾帧', 'video.r2v': '多图参考生视频',
    'video.vedit': '视频复刻/编辑', 'audio.gen': '音频/音效/配音'
  };
  var PLACEHOLDERS = {
    'image.t2i': '描述你想生成的画面：主体、构图、光线、风格…（输入 @ 选参考素材）',
    'image.edit': '说明要怎么改这张图：改哪里、改成什么、保留什么…',
    'image.multi_edit': '说明这几张图怎么安排：谁当主体、保留什么、合成或参考成什么…',
    'image.outpaint': '描述画面向外延伸的部分：多出来的场景、构图与风格…',
    'image.inpaint': '描述蒙版里要重绘成什么，蒙版外会保持原样…',
    'video.t2v': '这一镜要发生什么：人物、动作、情绪、镜头运动、光影与声音…',
    'video.i2v': '描述让这张图怎么动起来：动作、运镜、节奏与光影变化…',
    'video.flf2v': '描述从首帧到尾帧之间发生了什么：动作过渡、镜头与节奏…',
    'video.r2v': '描述参考图里的主体在画面里怎么动、发生什么…',
    'video.vedit': '描述要复刻或替换成什么：动作、人物、场景与镜头…',
    'audio.gen': '描述要生成的声音：音色、情绪、节奏与时长…'
  };

  function labelOf(modeId) {
    for (var i = 0; i < state.modes.length; i += 1) {
      if (state.modes[i].id === modeId) return state.modes[i].label;
    }
    return FALLBACK_LABELS[modeId] || modeId || '';
  }

  function nodeKind(node) {
    if (!node) return '';
    if (node.type === 'minimax') return 'video';
    if (node.type === 'voice') return 'audio';
    if (node.type !== 'image') return '';
    try {
      if (window.__h3 && window.__h3.isAssetNode && window.__h3.isAssetNode(node)) return '';
    } catch (err) { /* 判定失败按生成节点处理 */ }
    return 'image';
  }

  /* 纯函数：素材数量/类型 → 默认任务模式（0图=文生图，1图=单图编辑，2图+=多图编辑；
     视频含视频=视频复刻/编辑，1图=图生视频，2图=首尾帧，3图+=多图参考）。 */
  function inferMode(input) {
    var kind = (input && input.kind) || 'image';
    var imgs = Number(input && input.images) || 0;
    var vids = Number(input && input.videos) || 0;
    var auds = Number(input && input.audios) || 0;
    if (kind === 'audio') return 'audio.gen';
    if (kind === 'video') {
      if (vids > 0) return 'video.vedit';
      if (imgs >= 3) return 'video.r2v';
      if (imgs === 2) return 'video.flf2v';
      if (imgs === 1) return 'video.i2v';
      return auds > 0 ? 'video.i2v' : 'video.t2v';
    }
    if (input && input.hasMask) return 'image.inpaint';
    if (imgs >= 2) return 'image.multi_edit';
    if (imgs === 1) return 'image.edit';
    return 'image.t2i';
  }

  function inputOf(node) {
    var up = { images: [], videos: [], audios: [] };
    try {
      if (window.__h3 && window.__h3.upstreamMedia && node && node.id) {
        up = window.__h3.upstreamMedia(node.id) || up;
      }
    } catch (err) { /* 拿不到上游按「没连素材」算，不阻塞菜单 */ }
    return {
      kind: nodeKind(node),
      images: (up.images || []).length,
      videos: (up.videos || []).length,
      audios: (up.audios || []).length,
      hasMask: !!(node && (node.mask || node.maskUrl || node.maskImage || node.maskData))
    };
  }

  function describeInput(input) {
    var parts = [];
    if (input.images) parts.push(input.images + ' 张图');
    if (input.videos) parts.push(input.videos + ' 段视频');
    if (input.audios) parts.push(input.audios + ' 段音频');
    return parts.length ? '已连 ' + parts.join('、') : '还没连素材';
  }

  /* 时长显示清洁口径：5.166667 → 5，真半秒档保留 2.5，最多 1 位小数。
     只用于展示；提交值仍走原字段与后端帧对齐换算。 */
  function cleanSeconds(v) {
    var n = Number(v);
    if (!isFinite(n)) return String(v === null || v === undefined ? '' : v);
    var r = Math.round(n);
    if (Math.abs(n - r) < 0.2) return String(r);
    var half = Math.round(n * 2) / 2;
    if (Math.abs(n - half) < 0.05) return String(half);
    return String(Math.round(n * 10) / 10);
  }

  function intentOf(node) {
    var input = inputOf(node);
    var auto = inferMode(input);
    var lock = String((node && node.modeLock) || '').trim();
    var validLock = Object.prototype.hasOwnProperty.call(FALLBACK_LABELS, lock) ? lock : '';
    var mode = validLock || auto;
    return {
      kind: input.kind, mode: mode, label: labelOf(mode), auto: auto, autoLabel: labelOf(auto),
      locked: !!validLock, reason: describeInput(input), input: input
    };
  }

  function fireIntent(node) {
    try {
      window.dispatchEvent(new CustomEvent('ui2:intent-changed', {
        detail: { nodeId: node && node.id, intent: intentOf(node) }
      }));
    } catch (err) { /* 忽略 */ }
  }

  function setIntentLock(node, mode) {
    if (!node) return;
    node.modeLock = mode || '';
    try { if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave(); } catch (err) { /* 忽略 */ }
    fireIntent(node);
    return intentOf(node);
  }

  /* 自动模式下素材变了 → 一键任务模式跟着变，并轻提示一次；手动锁定不打扰 */
  var lastIntent = {};
  function syncIntent(node, quiet) {
    if (!node || !nodeKind(node)) return null;
    var intent = intentOf(node);
    var prev = lastIntent[node.id];
    lastIntent[node.id] = intent.mode;
    if (prev && prev !== intent.mode && !intent.locked && !quiet) {
      toast('已自动切换任务模式：' + intent.label + '（' + intent.reason + '）');
    }
    paintPromptHint(node, intent);
    return intent;
  }

  /* 模型是否适配当前任务模式：完全一致，或可向下兼容的编辑类 */
  function modeAccepts(intentMode, modelMode) {
    if (!modelMode || !intentMode) return true;
    if (modelMode === intentMode) return true;
    /* 图片编辑族内部互通：单图/多图/重绘/扩图需要的都是底图，不能因为
       节点只有 1 张图、意图识别成 image.edit 就把「局部重绘 / 扩图」模型判死；
       反过来重绘意图也应能选通用编辑模型。 */
    if (/^image\./.test(intentMode) && /^image\.(edit|multi_edit|inpaint|outpaint)$/.test(modelMode) &&
        /^image\.(edit|multi_edit|inpaint|outpaint)$/.test(intentMode)) return true;
    if (intentMode === 'image.inpaint' || intentMode === 'image.outpaint') {
      return modelMode === 'image.edit';
    }
    if (intentMode === 'image.multi_edit') return modelMode === 'image.edit';
    /* 视频子模式（文生 / 图生 / 首尾帧 / 多图参考 / 复刻）的自动分类很粗——同一套
       H3 模板多半既能吃图也能吃视频。同属 video.* 就按可用放行，别把一屏模板全
       判进「不兼容」；真正错类的（图片模型出现在视频节点）仍被产物种类挡在外面。 */
    if (String(intentMode).indexOf('video.') === 0 && String(modelMode).indexOf('video.') === 0) {
      return true;
    }
    return false;
  }

  function modelCompat(model, intent) {
    if (!intent || !intent.kind) return true;
    var meta = asset(model && model.id);
    if (!meta) return true;
    return modeAccepts(intent.mode, meta.mode);
  }

  function incompatReason(model, intent) {
    var meta = asset(model && model.id);
    if (!meta || !intent) return '';
    return '它用于「' + (meta.mode_label || meta.mode) + '」，当前是「' + intent.label + '」（' +
      intent.reason + '）';
  }

  /* 首页提交用生成目录 id，画布原生图片节点用工具目录的 key（可能是别名或消歧后的完整 id）。
     tools 可以是资源接口返回的原始行，也可以是画布已经过滤过的 imageModels。 */
  function homeImageBinding(model, tools) {
    if (!model || !model.id || model.capability !== 'image') return null;
    var source = model.source_kind;
    if (model.workflow && !model.owner_appid && ['builtin', 'local', 'imported'].includes(source)) {
      var row = (tools || []).find(function (t) {
        return t && t.key && t.workflow === model.workflow &&
          (t.catalogId ? t.catalogId === model.id : t.runnable && t.id === model.id);
      });
      return row ? { imageModel: row.key, workflow: row.workflow, vendor: 'comfyui' } : null;
    }
    return {
      customModel: { id: model.id, label: model.label || model.id, kind: 'image' },
      vendor: source === 'external' || source === 'browser' ? source : 'comfyui'
    };
  }

  function paintPromptHint(node, intent) {
    var ta = document.querySelector('.nd-prompt');
    if (!ta) return;
    if (!ta.dataset.u2Ph) ta.dataset.u2Ph = ta.getAttribute('placeholder') || '';
    if (!intent || !intent.mode) { ta.setAttribute('placeholder', ta.dataset.u2Ph); return; }
    var text = PLACEHOLDERS[intent.mode] || ta.dataset.u2Ph;
    var modelId = '';
    try {
      if (node && node.customModel && node.customModel.id) modelId = node.customModel.id;
    } catch (err) { /* 忽略 */ }
    if (!modelId && node && node.imageModel) modelId = node.imageModel;
    /* 只绑了 workflow 的节点（内置模板 / 反查目录）：按 workflow 找到目录 id 再取别名与简介 */
    if (!modelId && node && node.workflow) {
      try {
        var spec = (window.__cmm && window.__cmm.spec) ? window.__cmm.spec(node.workflow) : null;
        if (spec && spec.id) modelId = spec.id;
      } catch (err) { /* 忽略 */ }
    }
    var meta = modelId ? asset(modelId) : null;
    if (meta && meta.short_desc) text = meta.short_desc + '。' + text;
    ta.setAttribute('placeholder', text);
  }

  function proMode() {
    try { return localStorage.getItem('tingyin.ui2.pro.v1') === '1'; } catch (err) { return false; }
  }

  function setProMode(on) {
    try { localStorage.setItem('tingyin.ui2.pro.v1', on ? '1' : '0'); } catch (err) { /* 忽略 */ }
    try { window.dispatchEvent(new CustomEvent('ui2:pro-changed', { detail: { on: !!on } })); } catch (err) { /* 忽略 */ }
  }

  /* 进页面就读一次（别名 / 任务模式 / 简介）：画布底栏的意图路由、兼容判定与
     展示名都依赖这份缓存，之前只在应用库与导入弹窗里主动 load，画布上是空的。
     等 DOM 就绪再发：脚本注入顺序早于 lib/api.js 也没关系。 */
  if (typeof document !== 'undefined') {
    var kickMeta = function () {
      if (!window.TingyinAPI) return;
      load(false).catch(function () { /* 接口不可用按原名显示 */ });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', kickMeta);
    else setTimeout(kickMeta, 0);
  }

  window.TingyinUI2 = {
    load: load, refresh: refresh, asset: asset, displayName: displayName,
    splitStrategy: splitStrategy, strategyOf: strategyOf,
    modeLabel: modeLabel, save: save, reset: reset, openEdit: openEdit,
    confirmImport: confirmImport,
    inferMode: inferMode, intentOf: intentOf, syncIntent: syncIntent,
    setIntentLock: setIntentLock, modelCompat: modelCompat,
    incompatReason: incompatReason, paintPromptHint: paintPromptHint,
    describeInput: describeInput, labelOf: labelOf, proMode: proMode, setProMode: setProMode,
    homeImageBinding: homeImageBinding, cleanSeconds: cleanSeconds
  };
})();
