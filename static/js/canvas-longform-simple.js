/* 长视频导演台 · 简洁创作工作区（补丁层，不改基线 h3-canvas.js / 不另建数据模型）。
 * 与专业版共用同一个节点对象、后端接口与确认弹窗，通过右上角「简版 / 专业」随时切换。 */
(function () {
  'use strict';

  var MODE_KEY = 'lfd.mode.v1';
  /* 电影感运镜 & 高级视觉特效快捷胶囊（点选写入/移除统一提示词，与专业版实时同步） */
  var CAM_PRESETS = [ // hardcode-ok: 运镜提示词快捷文案，不是模型目录
    { label: '缓慢推近', text: '镜头从半身中景缓慢平滑推近至近景，焦点始终锁在人物眼神与口型' },
    { label: '弧形环绕', text: '电影级低速弧形环绕运镜（约30度小弧度），背景灯火产生柔和视差流动' },
    { label: '低机位仰拍', text: '微低机位轻仰拍，拉长人物轮廓并收入大片暮色天空与城市天际线' },
    { label: '手持呼吸感', text: '轻柔电影手持微呼吸感运镜，随音乐节拍自然轻晃，增强现场临场感' },
    { label: '长镜头跟拍', text: '稳定器丝滑缓慢横移跟拍，人物自然转身与微步律动' },
    { label: '尾奏缓拉远', text: '高潮后镜头缓缓拉远并微微上扬，人物融入璀璨夜景收尾' }
  ];
  var FX_PRESETS = [ // hardcode-ok: 画面风格快捷文案，不是模型目录
    { label: '逆光轮廓光', text: '暖金色夕阳逆光勾勒发丝与肩部轮廓光晕，梦幻电影边缘光' },
    { label: '镜头炫光散景', text: '宽银幕变形镜头柔和暖色拉丝炫光，背景灯火化作大光圈奶油散景光斑' },
    { label: '飘浮金色光尘', text: '空气中缓缓飘浮细腻的暖金色微光粒子与星芒尘埃，随微风轻轻流动' },
    { label: '风吹发丝飘动', text: '柔和晚风持续轻拂长发与衣摆，发丝在逆光中产生细腻丝滑动态' },
    { label: '雨滴霓虹反光', text: '空气微湿带细密雨丝反光，地面与栏杆折射冷蓝与暖粉霓虹光影' },
    { label: '电影胶片质感', text: '35mm电影胶片色调，柔和胶片颗粒与细腻暗部层次，高级MV调色' }
  ];
  var state = {
    mode: readMode(),       /* 'simple' | 'pro'，默认简版 */
    step: 0,                /* 0=自动 1=素材 2=AI写分镜 3=预览与生成 */
    lastNodeId: '',
    pickerOpen: false,
    previewMode: 'final',   /* 'final' | 'seg'：有整片时支持切看单镜 */
    planning: '',           /* '' | 'plan' | 'fill' */
    planErrors: {},         /* 失败留在原位置，不依赖短暂 toast */
    rewriting: {}           /* segIdx -> true */
  };

  function readMode() {
    try { return localStorage.getItem(MODE_KEY) === 'pro' ? 'pro' : 'simple'; }
    catch (e) { return 'simple'; }
  }
  function saveMode(m) {
    state.mode = m === 'pro' ? 'pro' : 'simple';
    try { localStorage.setItem(MODE_KEY, state.mode); } catch (e) { }
  }

  function lfd() { return window.__lfd || null; }
  function ux() { return window.__lfdUx || null; }
  function h3() { return window.__h3 || null; }
  function esc(v) { return window.TingyinDOM.esc(v); }
  function toast(msg, bad) { return window.TingyinDOM.toast(msg, bad); }
  function errMsg(e) { return (e && (e.message || e.detail)) || String(e || '失败'); }

  function toggleHtml() {
    var isS = state.mode === 'simple';
    return '<span class="lfd-mode-seg" role="group" aria-label="导演台模式">' +
      '<button type="button" class="' + (isS ? 'on' : '') + '" data-lfs="mode" data-mode="simple" title="预览、镜头编辑与一键分镜">简版</button>' +
      '<button type="button" class="' + (!isS ? 'on' : '') + '" data-lfs="mode" data-mode="pro" title="完整时间轴、接缝循环、字幕与 LoRA 参数">专业</button>' +
    '</span>';
  }

  function setMode(mode) {
    var next = mode === 'pro' ? 'pro' : 'simple';
    if (state.mode === next) return;
    saveMode(next);
    var dir = document.getElementById('lfdDirector');
    if (dir) dir.querySelectorAll('video').forEach(function (v) { try { v.pause(); } catch (e) { } });
    var D = lfd();
    if (D) {
      D._force = true;
      if (typeof D.forceRender === 'function') D.forceRender();
      else if (typeof D.schedule === 'function') D.schedule();
    }
  }

  function segsOf(n) { return (n && Array.isArray(n.segments)) ? n.segments : []; }
  function hasAssets(n) {
    var D = lfd();
    if (!D) return false;
    return D.sharedImgs(n).length + D.sharedMediaRefs(n, 'video').length + D.sharedMediaRefs(n, 'audio').length > 0;
  }
  function assetsReady(n) {
    var D = lfd();
    if (!D) return false;
    if (D.needsAudio(n)) return D.sharedImgs(n).length > 0 && D.sharedMediaRefs(n, 'audio').length > 0;
    return D.sharedImgs(n).length > 0 || D.sharedMediaRefs(n, 'video').length > 0;
  }
  function resolveStep(n) {
    if (state.lastNodeId !== String(n.id)) {
      state.lastNodeId = String(n.id);
      state.pickerOpen = false;
      state.previewMode = 'final';
      state.step = 3;
    }
    if (state.step < 1 || state.step > 4) state.step = 1;
    return state.step;
  }

  /* ---- 顶栏 ---- */
  function topBarHtml(n, active) {
    var D = lfd();
    var segs = segsOf(n);
    var total = D.totalOf(n);
    var done = D.doneCount(n);
    var st = h3() && h3().state;
    var parents = (st && Array.isArray(st.nodes) ? st.nodes : []).filter(function (m) {
      return D.isLf(m) && !(window.__longform && window.__longform.isChild && window.__longform.isChild(m));
    });
    var opts = parents.map(function (x, i) {
      return '<option value="' + esc(x.id) + '"' + (String(x.id) === String(n.id) ? ' selected' : '') + '>' +
        esc((x.name || '长视频').slice(0, 14) + (parents.length > 1 ? ' · 方案' + (i + 1) : '')) + '</option>';
    }).join('');
    var stat = segs.length
      ? (segs.length + ' 镜 · ' + total.toFixed(1) + 's · 完成 ' + done + '/' + segs.length)
      : (D.typeLabel(n) + ' · 待规划');
    return '<header class="lfs-top">' +
      '<button type="button" class="lfs-btn sm" data-lfd="close-director" title="Esc">← 返回画布</button>' +
      '<span class="lfs-title">导演台</span>' +
      (opts ? '<label class="lfs-node-sel"><select data-lfd-pick-node>' + opts + '</select></label>' : '') +
      (ux().simpleShots ? ux().simpleShots.modePickerHtml(n, D, active) : '') +
      '<span class="lfs-stat">' + esc(stat) + '</span>' +
      '<span class="lfs-sp"></span>' +
      '<button type="button" class="lfs-btn sm" data-lfs="step" data-step="1">素材</button>' +
      '<button type="button" class="lfs-btn sm" data-lfs="step" data-step="4">设置</button>' +
      '<button type="button" class="lfs-btn primary" data-lfs="step" data-step="2"' + (active || state.planning ? ' disabled' : '') + '>✦ 一键分镜</button>' +
      (ux().recorder ? ux().recorder.triggerHtml() : '') + toggleHtml() +
      '<button type="button" class="lfd-x" data-lfd="close-director" title="关闭 (Esc)">×</button>' +
    '</header>';
  }

  /* ---- 三步导航 ---- */
  /* ---- 步骤 ①：统一素材 ---- */
  function assetCardsHtml(n, active) {
    var D = lfd();
    var groups = [
      { kind: 'image', prefix: 'P', arr: D.sharedImgs(n), rm: 'g-rm' },
      { kind: 'video', prefix: 'V', arr: D.sharedMediaRefs(n, 'video'), rm: 'gm-rm' },
      { kind: 'audio', prefix: 'A', arr: D.sharedMediaRefs(n, 'audio'), rm: 'gm-rm' }
    ];
    var cards = [];
    groups.forEach(function (g) {
      g.arr.forEach(function (ref, k) {
        var miss = D.refMissing(ref);
        var url = D.refUrl(ref);
        var name = D.refName(ref);
        var media = g.kind === 'image' && url && !miss
          ? '<img src="' + esc(D.thumb(url, 320)) + '" alt="" draggable="false">'
          : (g.kind === 'video' ? '▶' : (g.kind === 'audio' ? '♪' : '🖼'));
        var playBtn = g.kind === 'audio' && url && !miss
          ? '<button type="button" class="play" data-lfd="aud-preview" data-url="' + esc(url) + '" title="试听">▶</button>'
          : '';
        var rmAttrs = g.kind === 'image'
          ? 'data-lfd="g-rm" data-k="' + k + '"'
          : 'data-lfd="gm-rm" data-kind="' + g.kind + '" data-k="' + k + '"';
        cards.push('<div class="lfs-asset' + (miss ? ' miss' : '') + '">' +
          '<div class="lfs-asset-media">' + media + '</div>' +
          '<div class="lfs-asset-ops">' + playBtn +
            (active ? '' : '<button type="button" ' + rmAttrs + ' title="移除（不删源节点）">×</button>') +
          '</div>' +
          '<div class="lfs-asset-meta">' +
            '<span class="lfs-asset-tag ' + g.kind + '">' + g.prefix + (k + 1) + '</span>' +
            '<span class="lfs-asset-name" title="' + esc(name) + '">' + esc(name) + (miss ? '（已删）' : '') + '</span>' +
          '</div></div>');
      });
    });
    return cards.length ? '<div class="lfs-assets">' + cards.join('') + '</div>' : '';
  }

  function pickerHtml(n) {
    if (!state.pickerOpen) return '';
    var D = lfd();
    var items = [];
    var imgs = D.sharedImgs(n), vids = D.sharedMediaRefs(n, 'video'), auds = D.sharedMediaRefs(n, 'audio');
    D.candidateImages(n).forEach(function (c) {
      items.push({ kind: 'image', id: c.id, url: c.url, name: c.name || '图片', on: imgs.indexOf('node:' + c.id) >= 0 });
    });
    D.candidateMedia(n, 'video').forEach(function (c) {
      items.push({ kind: 'video', id: c.id, url: c.url, name: c.name || '视频', on: vids.indexOf('node:' + c.id) >= 0 });
    });
    D.candidateMedia(n, 'audio').forEach(function (c) {
      items.push({ kind: 'audio', id: c.id, url: c.url, name: c.name || '音频', on: auds.indexOf('node:' + c.id) >= 0 });
    });
    var body = items.length
      ? '<div class="lfs-picker-grid">' + items.map(function (it) {
          var th = it.kind === 'image' && it.url
            ? '<img src="' + esc(D.thumb(it.url, 220)) + '" alt="" draggable="false">'
            : (it.kind === 'video' ? '▶' : '♪');
          return '<button type="button" class="lfs-pick-item' + (it.on ? ' on' : '') +
            '" data-lfs="pick-node" data-kind="' + it.kind + '" data-node-id="' + esc(it.id) +
            '" data-url="' + esc(it.url || '') + '">' +
            '<div class="lfs-pick-thumb">' + th + '</div>' +
            '<div class="lfs-pick-name">' + (it.on ? '✓ ' : '') + esc(it.name) + '</div></button>';
        }).join('') + '</div>'
      : '<div class="lfs-hint">画布上暂时没有其它可用的图片 / 视频 / 音频节点，可直接上传本地文件。</div>';
    return '<div class="lfs-picker">' +
      '<div class="lfs-card-head"><b>选择画布素材节点</b><span class="lfs-hint">点选即引用并自动连线到当前节点</span>' +
      '<span class="lfs-sp"></span><button type="button" class="lfs-btn sm" data-lfs="picker-toggle">收起</button></div>' +
      body + '</div>';
  }

  function stepAssetsHtml(n, active) {
    var D = lfd();
    var isDrive = D.needsAudio(n);
    var tip = isDrive
      ? '数字人对口型：先放人物参考图 + 整段驱动音频（第 1 条音频用作口型驱动母带）。'
      : '多参生视频：图片 / 视频 / 音频都可选，拖进来自动分类；关联画布节点会自动连线。';
    var dis = active ? ' disabled' : '';
    var hasCustom = D.sharedCustom(n) || D.sharedMediaCustom(n, 'video') || D.sharedMediaCustom(n, 'audio');
    return '<section class="lfs-card">' +
      '<div class="lfs-card-head"><h3>素材</h3><span class="lfs-sp"></span><button class="lfs-btn sm" data-lfs="step" data-step="3">返回镜头</button></div><p class="lfs-hint">' + esc(tip) + '</p>' +
      '<div class="lfs-drop" data-lfs-drop="1">' +
        '<div class="lfs-drop-title">把图片 / 视频 / 音频拖到这里，或点击按钮添加</div>' +
        '<div class="lfs-drop-acts">' +
          '<label class="lfs-btn primary' + (active ? ' disabled' : '') + '">＋ 上传本地素材' +
            '<input type="file" accept="image/*,video/*,audio/*" multiple hidden data-lfs-upload' + dis + '></label>' +
          '<button type="button" class="lfs-btn" data-lfs="picker-toggle"' + dis + '>选画布节点</button>' +
          (hasCustom && !active ? '<button type="button" class="lfs-btn sm" data-lfs="restore-links">恢复跟随画布连线</button>' : '') +
        '</div>' +
      '</div>' +
      D.uploadStateHtml(n, 'gimg') + D.uploadStateHtml(n, 'gvideo') + D.uploadStateHtml(n, 'gaudio') +
      pickerHtml(n) +
      assetCardsHtml(n, active) +
      '<div class="lfs-cta-row"><span class="lfs-sp"></span>' +
        '<button type="button" class="lfs-btn primary" data-lfs="step" data-step="2">下一步：AI 写分镜 →</button>' +
      '</div>' +
    '</section>';
  }

  function presetRowHtml(title, list, promptText, dis) {
    return '<div class="lfs-preset-row"><span class="lfs-preset-lbl">' + esc(title) + '</span>' +
      '<div class="lfs-preset-chips">' + list.map(function (it, idx) {
        var on = promptText.indexOf(it.text) >= 0;
        return '<button type="button" class="lfs-chip' + (on ? ' on' : '') +
          '" data-lfs="preset" data-ptype="' + (list === CAM_PRESETS ? 'cam' : 'fx') +
          '" data-pidx="' + idx + '"' + dis + ' title="' + esc(it.text) + '">' +
          (on ? '✓ ' : '+ ') + esc(it.label) + '</button>';
      }).join('') + '</div></div>';
  }

  /* ---- 步骤 ②：AI 写分镜 ---- */
  function stepPlanHtml(n, active) {
    var D = lfd(), source = n.boardSource || 'script';
    var dis = active || state.planning ? ' disabled' : '';
    var sources = [['script', '按剧本'], ['music', '按音乐'], ['images', '按参考图']];
    var audios = D.sharedMediaRefs(n, 'audio'), images = D.sharedImgs(n);
    var refs = source === 'music' ? audios : source === 'images' ? images : [];
    var chosen = source === 'music' ? n.boardMusic : n.boardImage;
    var hint = source === 'music' ? '读取音频时长与气口，辅助安排镜头节奏。不会识别歌词或精确节拍。'
      : source === 'images' ? '选择主要参考图，结合想法设计景别、运镜与衔接。图像理解取决于助手的看图能力。'
      : '粘贴完整剧本或写下一个想法，保留原有对白、动作与情节。';
    var L = window.__longform;
    var curRecId = String(n.recipeId || (D.needsAudio(n) ? 'h3-song' : 'h3-multiref'));
    var typeCards = (L && typeof L.recipeGuide === 'function')
      ? '<div class="lfs-type-grid" role="radiogroup" aria-label="创作类型">' + ['h3-multiref', 'h3-song'].map(function (id) {
          var g = L.recipeGuide(id), on = curRecId === id;
          return '<button type="button" class="lfs-type-card' + (on ? ' on' : '') + '" data-lfs="pick-recipe" data-rid="' + id + '"' + dis + '>' +
            '<div class="lfs-type-head"><b>' + esc(g.title) + '</b><span>' + esc(g.tag) + '</span></div>' +
            '<p>' + esc(g.summary) + '</p></button>';
        }).join('') + '</div>' : '';
    var tpls = (L && typeof L.templatesFor === 'function') ? L.templatesFor(curRecId, images.length) : [];
    var curPromptTrim = D.h3Prompt(n).trim();
    var tplBar = tpls.length
      ? '<div class="lfs-tpl-bar"><span class="lfs-hint">' + esc((L && L.recipeGuide ? L.recipeGuide(curRecId).title : '') + '提示词模板：') + '</span>' +
        tpls.map(function (t, ti) {
          var on = curPromptTrim && String(t.prompt || '').trim() === curPromptTrim;
          return '<button type="button" class="lfs-chip' + (on ? ' on' : '') + '" data-lfs="apply-tpl" data-tpl="' + ti + '" title="' + esc(t.desc || t.label) + '"' + dis + '>' + esc(t.label) + '</button>';
        }).join('') + '</div>' : '';
    return '<section class="lfs-card lfs-plan-card"><div class="lfs-card-head"><div><h3>让想法变成一组镜头</h3><p class="lfs-hint">先确认创作类型，再按「分段越少越好、避免劣化」的原则规划分镜。</p></div>' +
      '<span class="lfs-sp"></span><button class="lfs-btn sm" data-lfs="step" data-step="3">返回镜头</button></div>' +
      typeCards +
      '<div class="lfs-source-tabs" role="group" aria-label="分镜依据">' + sources.map(function (s) {
        return '<button class="lfs-chip' + (source === s[0] ? ' on' : '') + '" data-lfs="source" data-source="' + s[0] + '"' + dis + '>' + s[1] + '</button>';
      }).join('') + '</div><p class="lfs-hint">' + hint + '</p>' +
      (source !== 'script' ? '<label class="lfs-field">' + (source === 'music' ? '分镜用音乐' : '主要参考图') +
        '<select data-lfs-option="' + (source === 'music' ? 'boardMusic' : 'boardImage') + '"' + dis + '>' +
        (refs.length ? refs.map(function (r) { return '<option value="' + esc(r) + '"' + (r === chosen ? ' selected' : '') + '>' + esc(D.refName(r)) + '</option>'; }).join('')
          : '<option value="">请先添加' + (source === 'music' ? '音乐' : '参考图') + '</option>') + '</select></label>' : '') +
      tplBar +
      '<label class="lfs-field">' + (source === 'script' ? (D.needsAudio(n) ? '演唱 / 口播画面描述' : '剧本 / 画面想法') : '补充想法（可选）') +
      '<textarea class="lfs-prompt" data-lfs-prompt placeholder="' + (D.needsAudio(n)
        ? '描述人物随音频演唱或口播的表情神态、场景光影与稳定运镜…'
        : '粘贴剧本，或描述你想拍什么。可用 <Picture 1> 指代参考图。') + '"' + dis + '>' + esc(D.h3Prompt(n)) + '</textarea></label>' +
      '<div class="lfs-material-summary"><span>已关联 ' + images.length + ' 张图 · ' + audios.length + ' 条音频 · ' + D.sharedMediaRefs(n, 'video').length + ' 条视频</span>' +
      '<button class="lfd-link" data-lfs="step" data-step="1"' + dis + '>添加 / 管理素材</button></div>' +
      '<div class="lfs-opts">' + ((D.moreAiModelHtml && D.moreAiModelHtml(n, !!dis)) || '<span class="lfs-hint">AI 模型：未配置（点右下角「配置 AI」）</span>') + (source !== 'music' && D.isMulti(n) ? '<label>总时长 / 秒<input type="number" min="2" max="120" data-lfd-total value="' + D.totalOf(n) + '"' + dis + '></label>' : '') +
      '<label>分段长度<select data-lfs-option="targetSeconds"' + dis + '>' + (function () {
        var curT = Number(n.targetSeconds || 15);
        var opts = [[15,'少段稳画质 · 约15秒（推荐）'],[12,'舒缓 · 约12秒'],[20,'超长镜 · 约20秒'],[8,'适中 · 约8秒'],[4,'紧凑 · 约4秒']];
        if (curT > 0 && !opts.some(function (x) { return x[0] === curT; })) opts.push([curT, '自定义 · 约' + curT + '秒']);
        return opts.map(function (x) {
          return '<option value="' + x[0] + '"' + (curT === x[0] ? ' selected' : '') + '>' + x[1] + '</option>';
        }).join('');
      })() + '</select></label><label>衔接<select data-lfs-option="boardSeam"' + dis + '>' +
      [['auto','自动判断'],['tail-frame','连续接续'],['hard-cut','独立切镜']].map(function (x) {
        return '<option value="' + x[0] + '"' + ((n.boardSeam || 'auto') === x[0] ? ' selected' : '') + '>' + x[1] + '</option>';
      }).join('') + '</select></label><span class="lfs-hint">分段越少画质越稳，避免多次接续劣化</span></div>' +
      '<details class="lfs-details" data-lfs-details="style"><summary>运镜与画面风格</summary><div class="lfs-presets">' +
      presetRowHtml('运镜', CAM_PRESETS, D.h3Prompt(n), dis) + presetRowHtml('画面', FX_PRESETS, D.h3Prompt(n), dis) + '</div></details>' +
      (state.planErrors[String(n.id)] ? '<div class="lfs-plan-error" role="alert"><b>分镜暂未完成</b><p>' + esc(state.planErrors[String(n.id)]) + '</p><span>原分镜已保留。修正后可重新规划。</span></div>' : '') +
      '<div class="lfs-cta-row"><span class="lfs-hint" role="status">' + (state.planning ? '正在分析素材并编排分镜…' : '将调用已配置的 AI 助手，可能产生调用费用；此操作只出分镜稿。') + '</span><span class="lfs-sp"></span>' +
      '<button class="lfd-link" data-lfs="open-settings">配置 AI</button><button class="lfs-btn primary" data-lfs="plan-go"' + dis + '>' +
      (state.planning ? '规划中…' : '生成分镜预览') + '</button></div></section>';
  }

  function settingsHtml(n, active) {
    var D = lfd();
    return '<section class="lfs-card"><div class="lfs-card-head"><h3>生成与后期</h3><span class="lfs-sp"></span><button class="lfs-btn sm" data-lfs="step" data-step="3">返回镜头</button></div>' +
      D.modelSelectHtml(n, active) +
      D.stdBarHtml(n, active) + D.audioPostHtml(n, active) + '</section>';
  }

  /* ---- 步骤 ③：预览与生成 ---- */
  function patchPart(root, name, html, identity) {
    var part = root.querySelector('[data-lfs-part="' + name + '"]');
    if (!part || part._lfsHtml === html) return;
    var ae = document.activeElement;
    if (identity && part._lfsIdentity === identity && ae && part.contains(ae) && /^(TEXTAREA|INPUT|SELECT)$/.test(ae.tagName)) return;
    var positions = [];
    part.querySelectorAll('[data-lfs-details]').forEach(function (d) { if (d.open) positions.push(d.dataset.lfsDetails); });
    var strip = part.querySelector('.lfs-filmstrip'), scroll = strip ? strip.scrollLeft : 0;
    var top = part.scrollTop;
    part.innerHTML = html; part._lfsHtml = html; part._lfsIdentity = identity;
    positions.forEach(function (key) { var d = part.querySelector('[data-lfs-details="' + key + '"]'); if (d) d.open = true; });
    part.scrollTop = top;
    strip = part.querySelector('.lfs-filmstrip'); if (strip) strip.scrollLeft = scroll;
  }
  function render(el, n, active) {
    var D = lfd(), shots = ux() && ux().simpleShots;
    if (!el || !n || !D || !shots) return;
    var host = el.querySelector('[data-lfd-region="simple"]');
    if (!host) {
      host = document.createElement('div'); host.className = 'lfd-simple-wrap';
      host.setAttribute('data-lfd-region', 'simple'); host.setAttribute('data-lfd-root', '1');
      host.innerHTML = '<div data-lfs-part="top"></div><main class="lfs-body" data-lfs-part="body"></main><div data-lfs-part="run"></div>';
      var modal = el.querySelector('#lfdModal');
      if (modal) el.insertBefore(host, modal); else el.appendChild(host);
    }
    var cur = resolveStep(n), body = host.querySelector('[data-lfs-part="body"]');
    var viewKey = n.id + ':' + cur;
    patchPart(host, 'top', topBarHtml(n, active));
    patchPart(host, 'run', shots.runHtml(n, D, active));
    if (body.dataset.view !== viewKey) {
      body.innerHTML = cur === 3 ? '<div class="lfs-workspace"><div data-lfs-part="preview"></div><div data-lfs-part="inspector"></div></div><div data-lfs-part="strip"></div>' : '';
      body._lfsHtml = ''; body.dataset.view = viewKey;
    }
    body.classList.toggle('is-shots', cur === 3);
    if (cur === 3) {
      patchPart(body, 'preview', shots.previewHtml(n, D, state, active));
      var seg = segsOf(n)[D.sel] || {};
      var identity = JSON.stringify([n.id, D.sel, active, D.isPaused(n), seg.editLocked, seg.images, seg.refMode, n.jobId]);
      patchPart(body, 'inspector', shots.inspectorHtml(n, D, active, state), identity);
      patchPart(body, 'strip', shots.stripHtml(n, D, active));
    } else {
      patchPart(host, 'body', cur === 1 ? stepAssetsHtml(n, active) : cur === 4 ? settingsHtml(n, active) : stepPlanHtml(n, active), viewKey + ':' + !!state.planning + ':' + active + ':' + state.pickerOpen);
    }
    if (typeof D.paintDirectorLive === 'function') D.paintDirectorLive();
  }

  /* ---- 统一拖放与文件上传分流 ---- */
  function handleMixedFiles(n, files) {
    var D = lfd();
    if (!D || !n) return;
    var imgs = [], vids = [], auds = [];
    Array.prototype.slice.call(files || []).forEach(function (f) {
      var tp = String((f && f.type) || '').toLowerCase();
      var nm = String((f && f.name) || '').toLowerCase();
      if (tp.indexOf('video/') === 0 || /\.(mp4|webm|mov|m4v|mkv)$/.test(nm)) vids.push(f);
      else if (tp.indexOf('audio/') === 0 || /\.(mp3|wav|m4a|aac|ogg|flac)$/.test(nm)) auds.push(f);
      else if (tp.indexOf('image/') === 0 || /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(nm)) imgs.push(f);
    });
    if (imgs.length) D.uploadGlobalRefs(n, imgs);
    if (vids.length) D.uploadGlobalMedia(n, 'video', vids);
    if (auds.length) D.uploadGlobalMedia(n, 'audio', auds);
    if (!imgs.length && !vids.length && !auds.length) toast('只支持图片、视频或音频文件', true);
  }

  /* ---- 事件委托 ---- */
  document.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-lfd="prev-seg"], [data-lfd="next-seg"], [data-lfd="goto-seg"]')) state.previewMode = 'seg';
    var batch = t.closest('.lfs-run-more');
    if (batch && t.closest('[data-lfd]')) batch.open = false;
    var btn = t.closest('[data-lfs]');
    if (!btn) return;
    var act = btn.getAttribute('data-lfs');
    if (act === 'mode') { ev.stopPropagation(); setMode(btn.getAttribute('data-mode')); return; }
    var D = lfd();
    var n = D && D.openNode ? (h3() && h3().nodeById(D.openNode)) : null;
    if (!D || !n) return;
    ev.stopPropagation();
    if (act === 'step') {
      state.step = Number(btn.getAttribute('data-step')) || 1;
      D.forceRender();
      if (state.step === 2 && D.ensureAiModels) D.ensureAiModels().then(function () { D.forceRender(); }).catch(function () {});
      return;
    }
    if (act === 'picker-toggle') { state.pickerOpen = !state.pickerOpen; D.forceRender(); return; }
    if (act === 'pick-node') {
      var kind = btn.getAttribute('data-kind') || 'image';
      var nid = btn.getAttribute('data-node-id') || '';
      var url = btn.getAttribute('data-url') || '';
      if (kind === 'image') D.onGlobalPick(n, url, nid);
      else D.onGlobalMediaPick(n, kind, nid);
      return;
    }
    if (act === 'restore-links') {
      delete n.sharedImages; delete n.sharedVideos; delete n.sharedAudios;
      D.saveSoon(); D.forceRender(); toast('已恢复跟随画布上游连线'); return;
    }
    if (act === 'preset') {
      var list = btn.getAttribute('data-ptype') === 'cam' ? CAM_PRESETS : FX_PRESETS;
      var item = list[Number(btn.getAttribute('data-pidx'))];
      if (!item) return;
      var cur = D.h3Prompt(n);
      var next;
      if (cur.indexOf(item.text) >= 0) {
        next = cur.split(item.text).join('').replace(/[；;\s]{2,}/g, '；').replace(/^[；;\s]+|[；;\s]+$/g, '');
      } else {
        var trimmed = cur.trim().replace(/[。；;]+$/, '');
        next = (trimmed ? (trimmed + '；') : '') + item.text + '。';
      }
      var x = h3();
      if (x && x.setPromptOf) x.setPromptOf(n, next);
      else n.prompt = next;
      D.saveSoon(); D.forceRender();
      return;
    }
    if (act === 'source') {
      if (state.planning || D.isActiveStatus(n.jobStatus)) return;
      n.boardSource = btn.getAttribute('data-source'); D.saveSoon(); D.forceRender(); return;
    }
    if (act === 'plan-go') {
      if (state.planning || !ux().compose) return;
      delete state.planErrors[String(n.id)];
      state.planning = 'plan'; D.forceRender();
      ux().compose.plan(n, D).then(function () {
        toast('分镜预览已就绪，确认后应用');
      }).catch(function (e) {
        state.planErrors[String(n.id)] = errMsg(e);
        toast('自动分镜失败：' + errMsg(e), true);
      }).then(function () { state.planning = ''; D.forceRender(); });
      return;
    }
    if (act === 'fill-empty') {
      if (state.planning || typeof D.aiFillSegs !== 'function') return;
      state.planning = 'fill'; D.forceRender();
      Promise.resolve(D.aiFillSegs(n, { onlyEmpty: true })).catch(function () { }).then(function () {
        state.planning = ''; D.forceRender();
      });
      return;
    }
    if (act === 'pick-recipe') {
      var rid = btn.getAttribute('data-rid') || '';
      var L = window.__longform;
      if (!rid || D.isActiveStatus(n.jobStatus)) return;
      var rec = L && L.recipeOf ? L.recipeOf(rid) : {};
      n.recipeId = rid; delete n.firstWorkflow; delete n.continuationWorkflow;
      if (rec.audio_required === false && !n.totalSeconds) n.totalSeconds = Number(rec.total_seconds || 20);
      var swapped = false;
      if (L && typeof L.isBuiltinPrompt === 'function' && L.isBuiltinPrompt(D.h3Prompt(n))) {
        var ts = typeof L.templatesFor === 'function' ? L.templatesFor(rid) : [];
        var np = (ts[0] && ts[0].prompt) || String(rec.default_prompt || '').trim();
        if (np) {
          var hx = h3();
          if (hx && hx.setPromptOf) hx.setPromptOf(n, np); else n.prompt = np;
          swapped = true;
        }
      }
      n._draftCuts = true; D.saveSoon(); D.forceRender();
      toast('已切换为「' + (rec.menu_label || rid) + '」' + (swapped ? '，并更新对应提示词模板' : ''));
      return;
    }
    if (act === 'apply-tpl') {
      var L2 = window.__longform;
      var rid2 = String(n.recipeId || (D.needsAudio(n) ? 'h3-song' : 'h3-multiref'));
      var list2 = L2 && typeof L2.templatesFor === 'function' ? L2.templatesFor(rid2, D.sharedImgs(n).length) : [];
      var hit2 = list2[Number(btn.getAttribute('data-tpl'))];
      if (!hit2 || !hit2.prompt) return;
      var hx2 = h3();
      if (hx2 && hx2.setPromptOf) hx2.setPromptOf(n, hit2.prompt); else n.prompt = hit2.prompt;
      D.saveSoon(); D.forceRender();
      toast('已套用「' + hit2.label + '」提示词模板');
      return;
    }
    if (act === 'pv-mode') {
      state.previewMode = btn.getAttribute('data-pv') === 'seg' ? 'seg' : 'final';
      D.forceRender(); return;
    }
    if (act === 'open-paste') {
      saveMode('pro');
      if (typeof D.openPaste === 'function') D.openPaste(n);
      else { D._force = true; D.forceRender(); }
      return;
    }
    if (act === 'ask-agent') {
      var toggle = document.querySelector('[data-act="agent-toggle"], #agentBtn, .ag-fab');
      if (toggle && toggle.click) { toggle.click(); toast('已打开 AI 助手'); }
      else toast('当前页面未找到 AI 助手入口，可先点「配置 AI」');
      return;
    }
    if (act === 'open-settings') {
      if (window.__settingsModal && window.__settingsModal.open) window.__settingsModal.open('pipelines');
      else {
        var sb = document.querySelector('[data-act="settings"], #btnSettings');
        if (sb && sb.click) sb.click();
      }
      return;
    }
    if (act === 'sel-shot') {
      D.sel = Number(btn.getAttribute('data-idx')) || 0;
      state.previewMode = 'seg';
      D.forceRender(); return;
    }
    if (act === 'rerun-shot') {
      D.doRerun(n, Number(btn.getAttribute('data-idx')) || 0, false); return;
    }
    if (act === 'ai-rewrite') {
      var idx = Number(btn.getAttribute('data-idx')) || 0;
      var seg = segsOf(n)[idx];
      var U = ux();
      if (!seg || !U || !U.aiRewrite || seg.editLocked || D.isActiveStatus(n.jobStatus) || state.rewriting[idx]) return;
      var sig = U.compose.fingerprint(n, D);
      var model = D.selectedAiModel ? D.selectedAiModel(n) : {};
      state.rewriting[idx] = true; D.forceRender();
      var baseText = String(seg.prompt || '').trim() || D.h3Prompt(n).trim();
      U.aiRewrite({
        provider: model.provider,
        model: model.model,
        text: baseText || '优化这一镜的画面动作、构图与光影细节',
        task: 'adapt',
        seconds: Math.max(1, Math.round(D.segDur(seg) || 5)),
        aspect: n.aspectRatio || '16:9',
        refs: D.sharedImgs(n).map(D.refUrl).filter(Boolean)
      }).then(function (out) {
        if (sig !== U.compose.fingerprint(n, D) || seg.editLocked || D.isActiveStatus(n.jobStatus)) throw new Error('导演稿已改变，请重新润色');
        seg.prompt = out; seg._promptTouched = true;
        D.saveSoon(); toast('镜 ' + (idx + 1) + ' 已由 AI 重写');
      }).catch(function (e) {
        toast('AI 重写失败：' + errMsg(e), true);
      }).then(function () {
        delete state.rewriting[idx]; D.forceRender();
      });
      return;
    }
    if (act === 'qc-apply') {
      var qIdx = Number(btn.getAttribute('data-idx')) || 0;
      var qSeg = segsOf(n)[qIdx];
      var sug = qSeg && qSeg.ai_qc && String(qSeg.ai_qc.suggestion || '').trim();
      if (!qSeg || !sug) return;
      qSeg.prompt = String(qSeg.prompt || '').trim() + (qSeg.prompt ? '\n' : '') + sug;
      qSeg._promptTouched = true;
      D.saveSoon(); D.forceRender();
      toast('已把体检建议写入镜 ' + (qIdx + 1) + ' 提示词，可点「重跑」验证');
    }
  }, true);

  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.matches) return;
    var D = lfd();
    var n = D && D.openNode ? (h3() && h3().nodeById(D.openNode)) : null;
    if (!D || !n || D.isActiveStatus(n.jobStatus) || state.planning) return;
    if (t.matches('[data-lfs-option]')) {
      var key = t.getAttribute('data-lfs-option');
      n[key] = key === 'targetSeconds' ? Number(t.value) : t.value;
      D.saveSoon(); D.forceRender(); return;
    }
    if (!t.matches('[data-lfs-upload]')) return;
    handleMixedFiles(n, t.files);
    try { t.value = ''; } catch (e) { }
  });

  document.addEventListener('input', function (ev) {
    var t = ev.target;
    if (!t || !t.matches) return;
    var D = lfd();
    var n = D && D.openNode ? (h3() && h3().nodeById(D.openNode)) : null;
    if (!D || !n || D.isActiveStatus(n.jobStatus) || D.isPaused(n) || state.planning) return;
    if (t.matches('[data-lfs-prompt]')) {
      var x = h3();
      if (x && x.setPromptOf) x.setPromptOf(n, t.value);
      else n.prompt = t.value;
      D.saveSoon();
      return;
    }
    if (t.matches('[data-lfs-seg-prompt]')) {
      var idx = Number(t.getAttribute('data-idx'));
      var seg = segsOf(n)[idx];
      if (!seg || seg.editLocked) return;
      seg.prompt = t.value; seg._promptTouched = true;
      D.saveSoon(); D.schedule();
    }
  });

  document.addEventListener('dragover', function (ev) {
    var z = ev.target && ev.target.closest ? ev.target.closest('[data-lfs-drop]') : null;
    if (!z) return;
    ev.preventDefault(); ev.stopPropagation(); z.classList.add('is-over');
  }, true);
  document.addEventListener('dragleave', function (ev) {
    var z = ev.target && ev.target.closest ? ev.target.closest('[data-lfs-drop]') : null;
    if (z && !z.contains(ev.relatedTarget)) z.classList.remove('is-over');
  }, true);
  document.addEventListener('drop', function (ev) {
    var z = ev.target && ev.target.closest ? ev.target.closest('[data-lfs-drop]') : null;
    if (!z) return;
    ev.preventDefault(); ev.stopPropagation(); z.classList.remove('is-over');
    var D = lfd();
    var n = D && D.openNode ? (h3() && h3().nodeById(D.openNode)) : null;
    var files = ev.dataTransfer && ev.dataTransfer.files;
    if (D && n && files && files.length) handleMixedFiles(n, files);
  }, true);

  document.addEventListener('lfd:restory-applied', function () { state.step = 3; state.previewMode = 'seg'; });
  window.__lfdSimple = {
    isSimple: function () { return state.mode === 'simple'; },
    mode: function () { return state.mode; },
    setMode: setMode,
    back: function () { if (state.mode !== 'simple' || state.step === 3) return false; state.step = 3; return true; },
    toggleHtml: toggleHtml,
    render: render
  };
})();
