/* 长视频节点：画布上的编排前端。
 *
 * 后端（app/longform.py + routes_longform.py）负责真正的编排：分析 → 切盘 →
 * 逐段生成 → 对齐合并。这份补丁只做四件事，基线 h3-canvas.js 一行不动：
 *
 *   1. 节点卡：type=longform 的节点画成「长视频卡」——成片预览 + 逐段进度条；
 *   2. 面板：面板上显示分段账目（每段起止/状态/产物），「生成」按钮改走 job 提交；
 *   3. 轮询：job 运行期间 2s 拉一次状态，逐段进度实时回填节点；
 *   4. 断线接回：页面刷新后，节点上记着 job id 就能继续跟（服务端编排，关页面不断）；
 *      另外跟服务端 job 表对一次账（list_jobs 按 canvas_id+node_id），API 直提的
 *      job 也能认领回节点。
 *
 * 节点数据形状（存画布 JSON，刷新后还在）：
 *   { id, type: 'longform', prompt, audioUrl, imageUrls, targetSeconds,
 *     jobId, jobStatus, jobResult: {url, video_seconds, segments}, segments: [...] }
 *
 * 关掉：window.__longform.off = true。
 */
(function () {
  'use strict';

  var lf = { off: false };
  window.__longform = lf;

  function h3() { return window.__h3 || null; }
  function stateOf() { var x = h3(); return x && x.state ? x.state : null; }
  function nodeById(id) {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return null;
    return st.nodes.find(function (n) { return n && String(n.id) === String(id); }) || null;
  }
  function esc(s) { return window.TingyinDOM.esc(s); }
  function toast(msg, bad) {
    var x = h3();
    if (x && x.toast) x.toast(msg, bad);
    else if (window.console && console.warn) console.warn('[longform] ' + msg);
  }
  function saveSoon() {
    var x = h3();
    if (x && x.scheduleSave) x.scheduleSave();
  }
  /* 段刚出片 / 任务终态时立即落盘，避免刚生成完刷新浏览器后画布读回旧的 pending 态 */
  function flushSave() {
    var x = h3();
    if (!x) return;
    var st = stateOf();
    if (st) st.dirty = true;
    if (typeof x.saveNow === 'function') { try { x.saveNow(); return; } catch (e) { } }
    if (typeof x.save === 'function') { try { x.save(); return; } catch (e) { } }
    if (x.scheduleSave) x.scheduleSave();
  }
  function saveNow() {
    var st = stateOf();
    if (st) { st.dirty = true; }
    if (h3() && h3().scheduleSave) h3().scheduleSave();
    /* renderPanel 在基线内部，runBtn 点击后基线自己会刷；这里只需要重绘节点 */
    if (h3() && h3().render) h3().render();
  }


  /* 后期 post 契约（与导演台同一口径）：node.post / job.post 同构
     {bgm:{file,volume,loop,fade_in,fade_out}|null,
      subtitle:{burn,style:'vertical'|'vertical-large'|'horizontal',speaker_prefix},
      audio_policy:'keep'|'duck'|'mute'}。归一化只读不写节点。 */
  function normalizePost(raw) {
    var r = (raw && typeof raw === 'object') ? raw : {};
    var b = (r.bgm && typeof r.bgm === 'object') ? r.bgm : null;
    var file = b ? String(b.file || b.url || '').trim() : '';
    var vol = b && b.volume != null ? Number(b.volume) : 0.3;
    if (!isFinite(vol)) vol = 0.3;
    function fade(v) {
      var x = Number(v);
      return isFinite(x) ? Math.max(0, Math.min(10, x)) : 0;
    }
    var sub = (r.subtitle && typeof r.subtitle === 'object') ? r.subtitle : {};
    var style = ['vertical', 'vertical-large', 'horizontal'].indexOf(String(sub.style || '')) >= 0
      ? String(sub.style) : 'vertical';
    var pol = ['keep', 'duck', 'mute'].indexOf(String(r.audio_policy || '')) >= 0
      ? String(r.audio_policy) : 'keep';
    return {
      bgm: file ? {
        file: file,
        volume: Math.round(Math.max(0, Math.min(1, vol)) * 100) / 100,
        loop: b.loop !== false,
        fade_in: fade(b.fade_in),
        fade_out: fade(b.fade_out)
      } : null,
      subtitle: { burn: !!sub.burn, style: style, speaker_prefix: !!sub.speaker_prefix },
      audio_policy: pol
    };
  }
  function postOf(n) { return normalizePost(n && n.post); }
  function mergeLabel(n) {
    var post = postOf(n);
    var parts = [];
    if (post.bgm) parts.push('BGM');
    if (post.subtitle.burn) parts.push('字幕');
    return parts.length ? ('合并成片（含' + parts.join('/') + '）') : '只合并成片';
  }
  lf.normalizePost = normalizePost;
  lf.postOf = postOf;
  lf.mergeLabel = mergeLabel;

  function isLongform(n) { return !!n && String(n.type) === 'longform'; }
  lf.isLongform = isLongform;
  /* 展开分镜后的子节点是**普通视频节点**（type=minimax），用 lfChild 绑定父节点某一段：
     不算长视频父节点、不能自己提交 job；成片/提示词/运行态都由父段投影。 */
  function isChild(n) {
    return !!n && !!(n.lfChild && n.lfChild.parentId);
  }
  function isParent(n) { return isLongform(n) && !isChild(n); }
  lf.isChild = isChild;
  lf.isParent = isParent;
  lf.newSegId = newSegId;
  lf.ensureSegIds = ensureSegIds;

  /* 镜头顺序统一口径（导演台 / 子视频节点 / 排版模板 / 整组执行共用）：
     父节点 segments 数组的当前顺序就是镜头顺序（规划、切分、删除、时间轴拖拽
     重排都改这个数组，并由 renumber 同步 index）；子节点按 segmentId 回查下标。 */
  function shotOrderOf(n) {
    if (!isChild(n) || !n.lfChild) return null;
    var p = nodeById(n.lfChild.parentId);
    if (!p || !Array.isArray(p.segments)) return null;
    var sid = String(n.lfChild.segmentId || '');
    for (var i = 0; i < p.segments.length; i++) {
      var s = p.segments[i];
      if (s && String(s.segmentId || '') === sid) {
        return { parentId: String(p.id), idx: i, index: Number(s.index || (i + 1)) };
      }
    }
    return null;
  }
  /* 同父子节点按镜头序；不同父按父节点在画布数组中的先后分块，保证排序可传递。 */
  function cmpShot(a, b) {
    var oa = shotOrderOf(a), ob = shotOrderOf(b);
    if (!oa || !ob) return 0;
    if (oa.parentId !== ob.parentId) {
      var st = stateOf(), nodes = (st && st.nodes) || [];
      var pa = nodes.findIndex(function (x) { return x && String(x.id) === oa.parentId; });
      var pb = nodes.findIndex(function (x) { return x && String(x.id) === ob.parentId; });
      if (pa !== pb) return (pa < 0 ? 1e9 : pa) - (pb < 0 ? 1e9 : pb);
      return oa.parentId < ob.parentId ? -1 : 1;
    }
    return oa.idx - ob.idx;
  }
  /* 段数组被外部写乱（index 不递增）时按镜头号稳定重排并重编 index；
     正常数据无操作、返回 false。 */
  function ensureShotOrder(n) {
    if (!n || !Array.isArray(n.segments) || n.segments.length < 2) return false;
    var segs = n.segments;
    var out = segs.map(function (s, i) {
      var k = s && Number(s.index);
      return { s: s, k: (isFinite(k) && k > 0) ? k : (i + 1), i: i };
    });
    out.sort(function (a, b) { return (a.k - b.k) || (a.i - b.i); });
    var moved = false;
    for (var j = 0; j < out.length; j++) { if (out[j].i !== j) { moved = true; break; } }
    if (!moved) return false;
    n.segments = out.map(function (x) { return x.s; });
    n.segments.forEach(function (s, i) { if (s) s.index = i + 1; });
    return true;
  }
  lf.shotOrderOf = shotOrderOf;
  lf.cmpShot = cmpShot;
  lf.ensureShotOrder = ensureShotOrder;

  /* 手动长视频默认建组（与导演台同步同口径：确定性组 id、组名
     「<标题> · 长视频」、只认领无组节点、手动解组 dismissed 后不
     重建）：实现只在 canvas-layout-tidy 的 ensureStudioGroups 一份，
     这里只在「长视频/段节点集合变了」时喊它一次——创建、粘贴、
     增量段（longformRef 指回本节点）出现都走这条，段只进自己组。 */
  var groupSig = '';
  function ensureGroups() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var ids = [];
    st.nodes.forEach(function (n) {
      if (isLongform(n)) {
        ids.push(n.id + ':' + String(n.name || n.prompt || '').slice(0, 24));
      }
      else if (n && n.longformRef && n.longformRef.node_id) {
        ids.push(n.id + '>' + n.longformRef.node_id);
      }
    });
    var sig = ids.join(',');
    if (sig === groupSig || !ids.length) return;
    if (!window.__ltidy || !window.__ltidy.ensureStudioGroups) return;
    groupSig = sig;
    try {
      window.__ltidy.ensureStudioGroups(st);
    } catch (e) { groupSig = ''; /* 排版/打开时还会补建 */ }
  }
  lf.ensureGroups = ensureGroups;
  /* 轮询/冒烟探针共用：把服务端 job 快照回填到节点（segments/成片池/状态） */
  lf.applyJob = applyJob;

  /* ------------------------------------------------------------ 配方声明 */

  /* 服务端配方清单（模板/段长/比例档位/类型都在 workflows/_spec/longform_recipes.json）：
     - 类型（recipe_id）：h3-song=数字人对口型（必须有驱动音）；h3-multiref=多参生视频（无音频也能排段）；
     - 新建菜单/导演台按节点 n.recipeId 取对应配方；拉不到就按节点值兜底，不写死数值。 */
  var recipeList = [];
  lf.recipeList = recipeList;
  function recipeById(id) {
    var want = String(id || '');
    if (!want) return null;
    for (var i = 0; i < recipeList.length; i++) {
      if (String(recipeList[i].id) === want) return recipeList[i];
    }
    return null;
  }
  /* 节点素材概况（配方推导用）：上游连线分类 + 节点自带音频/图片字段。
     upstreamMedia 拿不到（探针/老页面）时退回字段判断，不抛错。 */
  function materialKindsOf(n) {
    var kinds = { image: 0, video: 0, audio: 0 };
    if (!n) return kinds;
    var x = h3();
    try {
      var up = x && x.upstreamMedia && n.id ? x.upstreamMedia(n.id) : null;
      if (up) {
        kinds.image += (Array.isArray(n.sharedImages) ? n.sharedImages.length : (up.images || []).length);
        kinds.video += (Array.isArray(n.sharedVideos) ? n.sharedVideos.length : (up.videos || []).length);
        kinds.audio += (Array.isArray(n.sharedAudios) ? n.sharedAudios.length : (up.audios || []).length);
      }
    } catch (e) { /* 上游分类失败只影响推导口径，不挡渲染 */ }
    if (n.audioUrl) kinds.audio += 1;
    if (Array.isArray(n.imageUrls)) kinds.image += n.imageUrls.length;
    (Array.isArray(n.segments) ? n.segments : []).forEach(function (s) {
      if (s && Array.isArray(s.images)) kinds.image += s.images.length;
      if (s && (s.audio_ref || s.audioRef)) kinds.audio += 1;
    });
    return kinds;
  }
  lf.materialKindsOf = materialKindsOf;
  /* 默认配方智能推导（2026-12-23）：有参考图/视频 → h3-multiref；无参考 →
     h3-multiref 单采口径（无参考也能排段生成）；不回落 h3-song——数字人对口型
     只在「有驱动音频且用户明确选了」时用（用户选 = recipeId 已落节点，recipeOf
     先认显式 id）。唯一例外：历史口型链节点（已建 job/已有分段 + 有驱动音频）
     视为用户早先选过对口型，继续认 h3-song，不把进行中的链改成多参。 */
  function deriveRecipeId(n) {
    var kinds = materialKindsOf(n);
    var inFlight = !!(n && (n.jobId ||
      (Array.isArray(n.segments) && n.segments.length)));
    if (kinds.audio > 0 && inFlight && recipeById('h3-song')) return 'h3-song';
    if (recipeById('h3-multiref')) return 'h3-multiref';
    for (var i = 0; i < recipeList.length; i++) {
      if (recipeList[i].audio_required === false) return String(recipeList[i].id);
    }
    return recipeList[0] ? String(recipeList[0].id) : 'h3-multiref';
  }
  lf.deriveRecipeId = deriveRecipeId;
  /* 素材组创建（选素材新建）同口径：kinds = {image,video,audio} 计数，
     有参考图 → 多参；无参考 → 多参单采；只有驱动音频也不自动对口型，
     对话框里可改选。 */
  function defaultRecipeIdForKinds(kinds) {
    void kinds;
    if (recipeById('h3-multiref')) return 'h3-multiref';
    for (var i = 0; i < recipeList.length; i++) {
      if (recipeList[i].audio_required === false) return String(recipeList[i].id);
    }
    return recipeList[0] ? String(recipeList[0].id) : 'h3-multiref';
  }
  lf.defaultRecipeIdForKinds = defaultRecipeIdForKinds;
  /* recipeOf(id, node)：显式 id 命中优先；无 id（或 id 不在清单）时按节点素材
     推导，不再无脑取清单第一条（第一条常是 h3-song，没驱动音的节点会被误判
     成对口型、生成直接被「需要完整歌曲」挡下）。清单未拉到时返回 {}，
     调用方按节点值兜底。 */
  function recipeOf(id, n) {
    var hit = recipeById(id);
    if (hit) return hit;
    if (!recipeList.length) return {};
    return recipeById(deriveRecipeId(n)) || recipeList[0] || {};
  }
  lf.recipeOf = recipeOf;
  function needsAudio(n) { return recipeOf(n && n.recipeId, n).audio_required !== false; }
  lf.needsAudio = needsAudio;
  function planFor(n) {
    var r = recipeOf(n && n.recipeId, n);
    var target = Number((n && n.targetSeconds) || r.target_seconds || 12);
    var rawMax = r.target_seconds_max;
    var explicitMax = (rawMax != null && rawMax !== '' && Number(rawMax) > 0) ? Number(rawMax) : 0;
    return {
      target: Number(r.target_seconds || (n && n.targetSeconds) || 12),
      min: Number(r.target_seconds_min || 2),
      /* 配方未设 target_seconds_max 时不锁 12s，滑轨按当前值动态抬高（同单段 durSliderMax 口径） */
      max: explicitMax || Math.max(30, Math.ceil(target / 10) * 10),
      aspect: r.aspect_ratio || '',
      /* 多参口径总时长兜底 15s：节点没落 totalSeconds 时也不传 0 给后端/AI 分段 */
      total: Number((n && n.totalSeconds) || r.total_seconds ||
        (r.audio_required === false ? 15 : 0)),
      audioRequired: r.audio_required !== false
    };
  }
  lf.planFor = planFor;
  function setRecipes(list) {
    recipeList.length = 0;
    (list || []).forEach(function (r) { if (r && r.id) recipeList.push(r); });
    fillDefaultPrompts();
    try { document.dispatchEvent(new CustomEvent('lf:recipes')); } catch (e) { /* 老浏览器无 CustomEvent 构造 */ }
  }
  function loadRecipes() {
    return fetch('/api/longform/recipes').then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && Array.isArray(d.recipes)) { setRecipes(d.recipes); return; }
        return fetch('/api/longform/recipe').then(function (r) { return r.ok ? r.json() : null; })
          .then(function (x) { if (x && x.recipe) setRecipes([x.recipe]); });
      })
      .catch(function () { /* 离线/旧后端：planFor 走节点值兜底 */ });
  }
  lf.loadRecipes = loadRecipes;
  loadRecipes();

  /* 隐藏模板的可读短名：长视频续段用的 WF-16「口播接续」/ WF-15 等被 registry.hidden
     挡在画布模型目录（/api/gen/models?canvas=1）之外，子视频节点的 dock 按 workflow
     反查不到目录行时会退回裸文件名。这里用 include_hidden=1 拉一次全量建立 wf→短名
     映射，给 dock 兜底显示用（不改目录可见性，隐藏模板仍不出现在模型选择里）。 */
  var wfNames = null, wfNamesLoading = null;
  function loadWfNames() {
    if (wfNames || wfNamesLoading) return wfNamesLoading || Promise.resolve(wfNames);
    wfNamesLoading = fetch('/api/gen/models?include_hidden=1')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var m = {};
        ((d && d.models) || []).forEach(function (row) {
          if (!row || !row.workflow) return;
          var nm = String(row.short || row.label || '').trim();
          if (nm) m[String(row.workflow)] = nm;
        });
        wfNames = m;
        wfNamesLoading = null;
        try {   /* 目录晚到：把当前选中节点的底栏补画一次（dock 签名没变会自己跳过） */
          var s = stateOf();
          var cur = s && s.selId ? nodeById(s.selId) : null;
          if (cur && window.__nd && window.__nd.paintParams) window.__nd.paintParams(cur);
        } catch (e) { /* dock 没开着，忽略 */ }
        return m;
      })
      .catch(function () { wfNamesLoading = null; return null; });
    return wfNamesLoading;
  }
  function wfLabelOf(wf) {
    wf = String(wf || '');
    if (!wf) return '';
    if (wfNames) return wfNames[wf] || '';
    loadWfNames();
    return '';
  }
  lf.wfLabelOf = wfLabelOf;
  loadWfNames();

  /* 创建时均分预排段（字段口径同导演台 newSeg）：分段越少越好、避免劣化，
     未显式给段数时按 ~15s/段取最少段数（≤15s 直接 1 段、20–30s 排 2 段）。 */
  function minSegmentsFor(total, perSec) {
    var t = Number(total) || 0;
    var per = Number(perSec) > 0 ? Number(perSec) : 15;
    return t > 0 ? Math.max(1, Math.min(48, Math.ceil(t / per))) : 1;
  }
  lf.minSegmentsFor = minSegmentsFor;
  function evenSegments(total, count) {
    var t = Math.round(Number(total) * 1000) / 1000;
    if (!(t > 0)) return [];
    var cnt = Math.round(Number(count) || 0);
    if (!(cnt > 0)) cnt = minSegmentsFor(t, 15);
    cnt = Math.max(1, Math.min(48, cnt));
    var out = [];
    for (var i = 0; i < cnt; i++) {
      var a = Math.round((i * t / cnt) * 1000) / 1000;
      var b = i === cnt - 1 ? t : Math.round(((i + 1) * t / cnt) * 1000) / 1000;
      out.push({
        index: i + 1, segmentId: newSegId(), shotLabel: String(i + 1),
        start: a, end: b, duration: Math.round((b - a) * 1000) / 1000,
        prompt: '', images: null, seed: -1, anchor: i > 0,
        seam: i > 0 ? 'tail-frame' : 'hard-cut',
        status: 'pending', stale: false, produced: null,
        videoFile: '', taskId: '', error: '', history: []
      });
    }
    return out;
  }

  /* 各类型说明与专属提示词模板（以服务端配方清单为真源，离线/未加载时兜底） */
  var FALLBACK_GUIDES = { // hardcode-ok: 离线兜底引导文案，非模型目录
    'h3-multiref': {
      title: '多参生视频', tag: '剧情 / 自由生成音画',
      summary: '无须预录对口型音频，按剧本与参考素材自主生成剧情、动作与对白',
      points: [
        '适用：短剧剧情、角色互动、动作叙事、自由写对白/旁白/环境音',
        '素材：支持最多 9 图 + 3 视频 + 3 音频参考（无音频也能直接生成）',
        '音画：模型按提示词原生生成音画，分段越少画质越稳、避免接续劣化'
      ],
      templates: [
        { id: 'story-dialogue', label: '剧情对白', desc: '角色出场 + 动作推进 + 开口台词',
          prompt: '按参考图生成连贯剧情视频：第1张（<Picture 1>）定主体人物/角色，第2张（<Picture 2>）定场景与背景，第3张（<Picture 3>）定服装或画风；人物在场景中自然推进动作，开口说出对白「在这里填写角色台词」，表情与口型自然贴合情绪，配合真实环境音效，镜头平滑连贯，尽量少切镜保持画面稳定。' },
        { id: 'action-cinematic', label: '视觉动作 / 一镜叙事', desc: '纯画面与运镜推进，无对白',
          prompt: '按参考图生成连贯电影感画面：第1张（<Picture 1>）定主体角色，第2张（<Picture 2>）定场景环境，第3张（<Picture 3>）定服装画风；主体完成起势、移动与关键交互动作，镜头平稳跟拍并缓慢变换景别，光影与物理细节真实连贯，搭配沉浸式环境音效与配乐，全程不开口说话。' },
        { id: 'voiceover-monologue', label: '旁白 / 内心自白', desc: '画面演绎 + 画外旁白或内心独白',
          prompt: '按参考图生成连贯叙事画面：第1张（<Picture 1>）定主体人物，第2张（<Picture 2>）定场景氛围，第3张（<Picture 3>）定造型色调；人物在画面中沉默行走与凝望，嘴唇保持闭合不开口；旁白：「在这里填写画外旁白内容」。画面光影柔和、运镜克制连贯，情绪完整统一。' }
      ]
    },
    'h3-song': {
      title: '数字人对口型', tag: '唱歌 / 配音逐字对口型',
      summary: '已有歌曲或配音音频，让人物随声音逐字对口型演唱 / 播报',
      points: [
        '适用：歌曲 MV、人物口播讲解、已有配音需要精准对口型',
        '素材：需要 1 条完整驱动音频 + 人物/场景参考图（最多 9 图）',
        '音画：按音频实长尽量少切段并逐字对口型，成片直铺原曲/原配音音轨'
      ],
      templates: [
        { id: 'song-mv', label: '歌曲演唱 MV', desc: '随歌声自然演唱与轻微律动',
          prompt: '人物按首帧参考出镜演唱：嘴随歌声一张一合，口型与歌词逐字对上，听到歌声立即开口；有第2张参考时，人物所处环境换成第2张参考的场景（光照与人物自然融合）；有第3张参考时，服装与风格向第3张看齐；头部随旋律轻微律动，镜头稳定缓慢推拉，画面连贯不乱切。' },
        { id: 'talking-head', label: '人物口播 / 讲解', desc: '面向镜头自然讲话，眼神稳定',
          prompt: '人物按首帧参考面向镜头自然讲话：嘴型与配音逐字同步，语气温和自然，眼神与镜头保持稳定交流，配合轻微点头与自然手势；有第2张参考时置于该场景中，光照自然融合；有第3张参考时保持其服装风格；中近景固定机位，画面清晰稳定。' },
        { id: 'emotional-perf', label: '情绪递进表演', desc: '轻语到高潮的细腻表情推进',
          prompt: '人物按首帧参考深情演绎：口型紧贴驱动音频逐字对齐，前半段眼神克制轻柔，随旋律或语气推进逐渐投入动情，伴随细腻眉眼与发丝微动；有第2张参考时融入该环境光影；有第3张参考时呼应其造型氛围；缓慢电影级推镜，尽量一镜到底减少切镜。' }
      ]
    }
  };
  function recipeGuide(recipeId) {
    var r = recipeById(recipeId) || {};
    var isDrive = r.id ? (r.audio_required !== false) : (String(recipeId) === 'h3-song');
    var fb = FALLBACK_GUIDES[isDrive ? 'h3-song' : 'h3-multiref'];
    return {
      id: String(r.id || recipeId || (isDrive ? 'h3-song' : 'h3-multiref')),
      title: String(r.menu_label || fb.title),
      tag: isDrive ? '唱歌 / 配音逐字对口型' : '剧情 / 自由生成音画',
      summary: String(r.summary || fb.summary),
      points: (Array.isArray(r.guide_points) && r.guide_points.length) ? r.guide_points : fb.points,
      audioRequired: isDrive,
      whole: String(r.orchestration || '') === 'whole'
    };
  }
  /* 按实际参考图数量裁剪模板里多余的 <Picture 2>/<Picture 3> 描述：
     只有 1 张参考图时不再硬写不存在的第2张场景/第3张服装画风，
     避免多参模型对着空槽自由发挥导致段间跳戏或莫名换衣换景。 */
  function adaptTemplatePrompt(text, imgCount) {
    var s = String(text || '').trim();
    if (!s) return s;
    var n = Number(imgCount);
    if (!isFinite(n) || n < 0 || n >= 3) return s;
    if (n === 2) {
      return s.replace(/[，,]\s*第\s*3\s*张[^；;。！？\n]*/g, '')
        .replace(/（其余参考图顺延对应\s*<Picture\s*N>）/g, '');
    }
    if (n === 1) {
      return s.replace(/[，,]\s*第\s*2\s*张[^；;。！？\n]*/g, '')
        .replace(/[，,]\s*第\s*3\s*张[^；;。！？\n]*/g, '')
        .replace(/（其余参考图顺延对应\s*<Picture\s*N>）/g, '');
    }
    return s.replace(/^按参考图生成连贯([^：:]+)[：:]\s*第\s*1\s*张[^；;。]+[；;]\s*/, '生成连贯$1：');
  }
  function templatesFor(recipeId, imgCount) {
    var r = recipeById(recipeId) || {};
    var isDrive = r.id ? (r.audio_required !== false) : (String(recipeId) === 'h3-song');
    var base = (Array.isArray(r.prompt_templates) && r.prompt_templates.length)
      ? r.prompt_templates
      : FALLBACK_GUIDES[isDrive ? 'h3-song' : 'h3-multiref'].templates;
    if (imgCount == null || isDrive) return base;
    return base.map(function (t) {
      if (!t) return t;
      return Object.assign({}, t, { prompt: adaptTemplatePrompt(t.prompt, imgCount) });
    });
  }
  function matchesBuiltinRaw(s, raw) {
    var r = String(raw || '').trim();
    if (!r) return false;
    if (s === r) return true;
    for (var k = 0; k <= 2; k++) {
      if (s === adaptTemplatePrompt(r, k)) return true;
    }
    return false;
  }
  function isBuiltinPrompt(text) {
    var s = String(text || '').trim();
    if (!s) return true;
    var hit = false;
    recipeList.forEach(function (r) {
      if (!r) return;
      if (matchesBuiltinRaw(s, r.default_prompt)) hit = true;
      (r.prompt_templates || []).forEach(function (t) {
        if (t && matchesBuiltinRaw(s, t.prompt)) hit = true;
      });
    });
    Object.keys(FALLBACK_GUIDES).forEach(function (k) {
      (FALLBACK_GUIDES[k].templates || []).forEach(function (t) {
        if (t && matchesBuiltinRaw(s, t.prompt)) hit = true;
      });
    });
    return hit;
  }
  lf.recipeGuide = recipeGuide;
  lf.adaptTemplatePrompt = adaptTemplatePrompt;
  lf.templatesFor = templatesFor;
  lf.isBuiltinPrompt = isBuiltinPrompt;

  /* 新建节点预填提示词（2026-12-13 用户：「连提示词都没有」）：每个类型配方的
     default_prompt 是成片说明，建卡就给底稿，用户在上面改——空框最劝退。
     只填「空的」且只填一次（写完 scheduleSave），绝不覆盖用户已写的词。 */
  function fillDefaultPrompts() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var touched = false;
    st.nodes.forEach(function (n) {
      if (!isParent(n) || String(n.prompt || '').trim()) return;
      var dp = String(recipeOf(n.recipeId, n).default_prompt || '').trim();
      if (dp) { n.prompt = dp; touched = true; }
    });
    if (touched) saveSoon();
  }
  lf.fillDefaultPrompts = fillDefaultPrompts;

  /* ------------------------------------------------------------ 展开分镜子节点
     展开 = 父节点右侧按段幂等创建子视频节点（稳定的 minimax 视频生成节点 + lfChild 绑定），
     父→子连线；收起 = 只隐藏子节点与内部连线（节点坐标、产物、任务、连线都留在 state 里），
     不改基线渲染；下游连线以父卡代理行显示段号。
     子视频节点是真正的视频节点（type=minimax）：卡片、面板、提示词框、生成预览都走基线那套；
     lfChild 只记录它绑定父节点哪一段，段成片/运行态由父段投影过来。 */
  function childIdOf(parentId, sid) { return 'lfseg_' + parentId + '_' + sid; }
  function ensureConn(fromId, toId) {
    var st = stateOf(); if (!st) return;
    if (!Array.isArray(st.connections)) st.connections = [];
    var hit = st.connections.find(function (c) { return c && c.from === fromId && c.to === toId; });
    if (hit) return;
    st.connections.push({ id: 'conn_lf_' + fromId + '_' + toId, from: fromId, to: toId });
  }
  function findSeg(p, sid) {
    var segs = p && Array.isArray(p.segments) ? p.segments : [];
    for (var i = 0; i < segs.length; i++) {
      if (segs[i] && String(segs[i].segmentId || '') === String(sid || '')) return segs[i];
    }
    return null;
  }
  lf.findSeg = findSeg;
  function childSegOf(c) {
    if (!c || !Array.isArray(c.segments) || !c.segments.length) return null;
    var sid = String((c.lfChild && c.lfChild.segmentId) || '');
    for (var i = 0; i < c.segments.length; i++) {
      if (c.segments[i] && String(c.segments[i].id || '') === sid) return c.segments[i];
    }
    return c.segments[0] || null;
  }
  /* 这一段「实际在用的提示词」：段自写词优先；空且没被用户显式清空 → 回退父节点统一词；
     显式清空（_promptTouched 且空串）就是空。 */
  function segEffectivePrompt(p, seg) {
    var sp = seg && seg.prompt != null ? String(seg.prompt) : '';
    if (sp.trim()) return sp;
    if (seg && seg._promptTouched) return sp;
    return String((p && p.prompt) || '');
  }
  /* ------------------------------------------------------------ 子节点参考信息
     子视频节点是普通视频节点，但它的参考素材挂在父段上（不在自己的连线里）：
     dock 的参考条 / 引用条 / @ 候选 / 提示词 chip 都要能对上这一段的真实素材。
     生效口径与后端分段提交一致：
       - ref_mode=none → 无图；段 images 非空 → 该段专用图；custom 空数组 → 就是不配图；
         否则沿用父节点上游共享图；
       - 视频/音频按配方取父节点上游（口型链只取第 1 条驱动音，多参生视频前 3 条）；
       - `node:<画布节点id>` 素材引用按素材节点当前最终版解析，解析不到的留空占位
         （保持 P 编号不错位，dock 会标「缺」）。 */
  var NODE_REF_PREFIX = 'node:';
  function resolveRefUrl(v) {
    var s = String(v == null ? '' : v);
    if (s.indexOf(NODE_REF_PREFIX) !== 0) return s;
    var m = nodeById(s.slice(NODE_REF_PREFIX.length));
    if (!m) return '';
    var x = h3();
    return (x && x.finalImageUrl ? x.finalImageUrl(m) : '') || String(m.finalUrl || '');
  }
  lf.resolveRefUrl = resolveRefUrl;
  function refItemOf(raw) {
    if (raw && typeof raw === 'object') {
      return { url: resolveRefUrl(raw.url || raw.path || ''), name: String(raw.name || '') };
    }
    return { url: resolveRefUrl(raw), name: '' };
  }
  function childRefBuckets(c) {
    var out = { picture: [], video: [], audio: [] };
    if (!isChild(c)) return out;
    var p = nodeById(c.lfChild.parentId);
    var seg = p ? findSeg(p, c.lfChild.segmentId) : null;
    if (!p || !seg) return out;
    var x = h3();
    var up = x && x.upstreamMedia ? x.upstreamMedia(p.id)
      : { images: [], videos: [], audios: [] };
    var refMode = String(seg.refMode || '');
    if (refMode !== 'none') {
      var custom = seg._custom === true || refMode === 'custom';
      var pics;
      if (Array.isArray(seg.images) && seg.images.length) pics = seg.images.map(refItemOf);
      else if (custom) pics = [];
      else pics = sharedRefsOf(p).map(refItemOf);
      out.picture = pics.slice(0, REF_SLOT_LIMIT);
    }
    var rec = recipeOf(p.recipeId, p);
    var drive = rec.audio_required !== false && (!rec.audio_mode || rec.audio_mode === 'drive');
    out.video = (drive ? [] : (up.videos || [])).slice(0, 3).map(refItemOf);
    out.audio = (up.audios || []).slice(0, drive ? 1 : 3).map(refItemOf);
    return out;
  }
  /* dock 参考条同形状（图片→视频→音频分组编号 P1../V1../A1..，带 url 的才出条）；
     非长视频子节点返回 null（dock 走原来的连线口径）。 */
  lf.childRefsOf = function (nodeId) {
    var c = nodeById(nodeId);
    if (!isChild(c)) return null;
    var b = childRefBuckets(c);
    var out = [];
    [['image', 'picture', 'P'], ['video', 'video', 'V'], ['audio', 'audio', 'A']].forEach(function (g) {
      (b[g[1]] || []).forEach(function (it, i) {
        if (!it || !it.url) return;
        out.push({ url: it.url, kind: g[0], index: i + 1, code: g[2] + (i + 1), name: it.name || '' });
      });
    });
    return out;
  };
  lf.childRefBuckets = function (nodeId) {
    var c = nodeById(nodeId);
    return isChild(c) ? childRefBuckets(c) : null;
  };
  /* 基线内部调用读不到这里 —— dock 走导出的 __h3.promptRefUrls：子节点改读段实际参考。
     挂在 __h3 上（对象引用不变，dock 等层拿到的还是同一个 H）。 */
  function wrapPromptRefUrls() {
    var x = h3();
    if (!x || x._lfRefUrlsWrapped) return;
    if (typeof x.promptRefUrls === 'function') {
      var orig = x.promptRefUrls;
      x._lfRefUrlsWrapped = true;
      x.promptRefUrls = function (n, kind) {
        if (n && isChild(n)) {
          var b = childRefBuckets(n);
          var key = kind === 'video' || kind === 'audio' ? kind : 'picture';
          return (b[key] || []).map(function (it) { return it && it.url ? it.url : ''; });
        }
        return orig.apply(this, arguments);
      };
    }
    if (typeof x.promptImageThumbs === 'function') {
      var origThumbs = x.promptImageThumbs;
      x.promptImageThumbs = function (n) {
        if (n && isChild(n)) return x.promptRefUrls(n, 'picture');
        return origThumbs.apply(this, arguments);
      };
    }
  }
  lf.wrapPromptRefUrls = wrapPromptRefUrls;

  /* 段产物名（output 目录下的裸文件名）→ 可播放地址；已是 URL/绝对路径原样返回 */
  function outUrlOf(v) {
    v = String(v || '');
    if (!v) return '';
    if (/^(https?:)?\/\//.test(v) || v.charAt(0) === '/') return v;
    return '/assets/output/' + v;
  }
  /* 成片文件名里常带生成时间戳（`..._1797894584_3171307c68.mp4`）：当前版没有独立
     的 ts 字段，从 URL 里抠出来给历史面板的「时间」用；抠不到留 0。 */
  function tsOfOutUrl(u) {
    var m = /_(\d{10})[_\.]/.exec(String(u || ''));
    return m ? Number(m[1]) * 1000 : 0;
  }
  /* 子节点当前成片（results[0]）也要带全「这一版」的说明：提示词 / 时长 / 种子 / 时间。
     2026-12-22 用户截图：从子节点单独提交后的最新版在生成历史里提示词、时长、时间全是 —，
     因为这里以前只塞了 url/kind/name；旧的 history 条目有 prompt，当前版反而没有。 */
  function childResultItem(seg, parent) {
    var idx = seg && seg.index != null ? seg.index : '?';
    var url = outUrlOf(seg && seg.videoFile);
    var prompt = parent ? segEffectivePrompt(parent, seg) : String((seg && seg.prompt) || '');
    var dur = Number((seg && (seg.produced || seg.produced_seconds)) || 0) || 0;
    var seed = (seg && seg.seed !== '' && seg.seed != null) ? seg.seed : undefined;
    return {
      url: url, kind: 'video', name: '第 ' + idx + ' 段',
      createdAt: tsOfOutUrl(url),
      duration: dur,
      prompt: String(prompt || ''),
      seed: seed
    };
  }
  /* 结果池比较必须把「每一条的内容」也比进去：只比 URL 的话，提示词/时长补齐后
     因为 URL 没变就不落盘，老画布刷新也修不好历史面板里那一个「—」。 */
  function resultSig(it) {
    if (!it) return '';
    return [String(it.url || it.path || ''), String(it.prompt || ''),
      String(it.createdAt || it.ts || 0), String(Number(it.duration || 0) || 0),
      String(it.seed == null ? '' : it.seed), String(it.name || '')].join('\u0001');
  }
  function sameUrls(list, want) {
    if (!Array.isArray(list) || list.length !== want.length) return false;
    for (var i = 0; i < want.length; i++) {
      if (resultSig(list[i]) !== resultSig(want[i])) return false;
    }
    return true;
  }
  /* 子节点 = 普通视频节点（type=minimax）：老画布的 longform 子节点原地迁到 minimax，
     补齐基线的原生 segments[0]（id 用稳定 segmentId，selectedSegmentId 指向它）。 */
  function ensureChildShape(c, sid) {
    if (!c) return false;
    var changed = false;
    if (String(c.type) !== 'minimax') { c.type = 'minimax'; changed = true; }
    if (c.nodeKind !== 'gen') { c.nodeKind = 'gen'; changed = true; }
    if (!c.minimaxEngine) { c.minimaxEngine = 'comfyui'; changed = true; }
    var dur = Number(c.duration || 5) || 5;
    if (!Array.isArray(c.segments) || !c.segments.length) {
      c.segments = [{
        id: String(sid), start: 0, duration: dur,
        prompt: String(c.lfSegPrompt || c.lfProjPrompt || ''),
        aspectRatio: c.aspectRatio || '16:9', megapixels: Number(c.megapixels || 0.7) || 0.7,
        refs: [], result: null, results: [], trimIn: 0, trimOut: dur
      }];
      c.selectedSegmentId = String(sid);
      changed = true;
    } else {
      var s = childSegOf(c);
      if (s) {
        if (String(s.id || '') !== String(sid)) { s.id = String(sid); changed = true; }
        if (String(c.selectedSegmentId || '') !== String(s.id)) { c.selectedSegmentId = String(s.id); changed = true; }
        if (!Array.isArray(s.results)) { s.results = []; changed = true; }
        if (!Array.isArray(s.refs)) { s.refs = []; changed = true; }
        if (typeof s.prompt !== 'string') { s.prompt = String(s.prompt || ''); changed = true; }
      }
    }
    if (!String(c.title || '').trim()) {
      var nm = String(c.name || '').trim();
      if (nm) { c.title = nm; changed = true; }
    }
    return changed;
  }
  lf.ensureChildShape = ensureChildShape;

  function projectChild(c, p, seg) {
    if (!c || !p) return false;
    var sid = String((c.lfChild && c.lfChild.segmentId) || '');
    var changed = ensureChildShape(c, sid);
    var cs = childSegOf(c);
    if (!cs) return changed;
    var vf = outUrlOf(seg && seg.videoFile);
    /* 旧字段保留：下游连线/导出按 images 读成片 */
    if (String(c.finalUrl || '') !== vf) { c.finalUrl = vf; changed = true; }
    var cur = Array.isArray(c.images) ? c.images : [];
    if (vf) {
      var hit = cur.some(function (i) { return i && String(i.url || '') === vf; });
      if (!hit) {
        c.images = [{ url: vf, kind: 'video', name: '第 ' + ((seg && seg.index) || '?') + ' 段', origin: 'longform' }];
        changed = true;
      }
    } else if (cur.some(function (i) { return i && i.origin === 'longform'; })) {
      c.images = cur.filter(function (i) { return !(i && i.origin === 'longform'); });
      changed = true;
    }
    /* 原生视频节点成片：segments[0].result / results（基线 videoResultOf / segVersions 只认这个）。
       results 第 0 条 = 当前成片，其后按新→旧铺 history：基线的「N 版」角标 / 生成历史面板 /
       对比播放 / 设为最终输出（lf.useVersion 接管）/ 逐版提示词对比直接可用。 */
    var prevCur = (Array.isArray(cs.results) && cs.results[0] &&
      String(cs.results[0].url || cs.results[0].path || '') === vf) ? cs.results[0] : null;
    var resItem = vf ? childResultItem(seg, p) : null;
    /* 同一个成片 URL 的提示词一旦记下就冻结：那是这一版提交时的词，之后改稿不覆盖它 */
    if (resItem && prevCur && String(prevCur.prompt || '')) resItem.prompt = String(prevCur.prompt);
    var curRes = cs.result && (cs.result.url || cs.result.path) ? String(cs.result.url || cs.result.path) : '';
    if (curRes !== vf) { cs.result = resItem; changed = true; }
    var wantList = [];
    if (resItem) {
      wantList.push(resItem);
      var hist0 = Array.isArray(seg.history) ? seg.history : [];
      for (var hvi = hist0.length - 1; hvi >= 0; hvi--) {
        var hv = hist0[hvi];
        if (!hv || !hv.video_file) continue;
        var hu = outUrlOf(hv.video_file);
        if (!hu || hu === resItem.url) continue;
        if (wantList.some(function (x) { return x && String(x.url || '') === hu; })) continue;
        wantList.push({
          url: hu, kind: 'video', name: '',
          createdAt: hv.ts ? Math.round(Number(hv.ts) * 1000) : 0,
          duration: Number(hv.produced_seconds || 0) || 0,
          prompt: String(hv.prompt || ''),
          seed: (hv.seed !== '' && hv.seed != null) ? hv.seed : undefined,
          historyFile: String(hv.video_file || '')
        });
      }
    }
    if (!sameUrls(cs.results, wantList)) { cs.results = wantList; changed = true; }
    var dur = Number((seg && seg.duration) || 5) || 5;
    if (Number(cs.duration) !== dur) { cs.duration = dur; changed = true; }
    if (Number(cs.trimOut) !== dur) { cs.trimOut = dur; changed = true; }
    /* 子节点的模型/模板名必须按实际工作流显示：段自带（job 回填的 workflow）优先，
       还没跑过的段按配方「首段 / 续段」推（数字人对口型 = WF-14 口型贴轨 / WF-16 口播接续）。
       以前子节点不带 workflow → dock 落到默认视频模板，所有段都错显「无损融合」。 */
    var wf = String((seg && seg.workflow) || '');
    if (!wf) {
      var rec0 = recipeOf(p.recipeId, p) || {};
      var idxN = Number((seg && seg.index) || 1) || 1;
      var fw0 = String((p && p.firstWorkflow) || rec0.first_workflow || '');
      var cws0 = (p && p.continuationWorkflow) ? [String(p.continuationWorkflow)]
        : (Array.isArray(rec0.continuation_workflows) ? rec0.continuation_workflows : []);
      wf = idxN <= 1 ? fw0 : String(cws0[0] || fw0 || '');
    }
    if (wf && String(c.workflow || '') !== wf) { c.workflow = wf; changed = true; }
    /* 长视频子段固定走本机 H3 工作流：清掉被画布默认模型/渠道误写入的云端 customModel / browser vendor */
    if (c.customModel) { delete c.customModel; delete c.customParams; changed = true; }
    if (c.vendor && c.vendor !== 'comfyui') { c.vendor = 'comfyui'; changed = true; }
    if (c.minimaxEngine !== 'comfyui') { c.minimaxEngine = 'comfyui'; changed = true; }
    /* 提示词：父段是唯一编辑稿。子节点面板 / dock / 扩写改了词（与上次投影值不同）
       → 回写父段并标 _promptTouched；否则按父段（段自写词或统一词）投影到视频节点。 */
    var eff = segEffectivePrompt(p, seg);
    var curP = String(cs.prompt == null ? '' : cs.prompt);
    var last = c._lfProjPrompt;
    if (last !== undefined && curP !== String(last) && curP !== eff) {
      seg.prompt = curP;
      seg._promptTouched = true;
      changed = true;
      eff = curP;
    } else if (curP !== eff) {
      cs.prompt = eff;
      changed = true;
    }
    if (String(c.prompt == null ? '' : c.prompt) !== eff) { c.prompt = eff; changed = true; }
    c._lfProjPrompt = eff;
    /* 只读投影缓存（兼容旧字段/探针） */
    var ptxt = String((seg && seg.prompt) || '');
    if (String(c.lfSegPrompt || '') !== ptxt) { c.lfSegPrompt = ptxt; changed = true; }
    var stt = String((seg && seg.status) || '');
    if (String(c.lfSegStatus || '') !== stt) { c.lfSegStatus = stt; changed = true; }
    var segErr = (stt === 'failed' || stt === 'cancelled') ? String((seg && seg.error) || '') : '';
    if (String(c.runError || '') !== segErr) { c.runError = segErr; changed = true; }
    var shot = String((seg && (seg.shotLabel || seg.index)) || '');
    if (String(c.lfShotLabel || '') !== shot) { c.lfShotLabel = shot; changed = true; }
    return changed;
  }

  /* 节点卡底部操作条：媒体区高度单独用 --lf-mh 卡住，卡高 = 媒体 + 操作条，
     rectOf(n) = cardH + 24 与 DOM 高度一致，端口与连线端点不偏（2026-12-20）。 */
  var CHILD_W = 332, CHILD_MEDIA_H = 187, CHILD_FOOT_H = 72, CHILD_H = 259;
  var CHILD_STEP = 330, CHILD_GAP = 70, CHILD_GX = 36;
  /* 子节点按镜头序排成网格（2026-12-25 用户「排版模板全是竖排，不好看」）：
     ≤4 段一行排开；更多段按 √(n×1.5) 折行、最多 5 列（15 段 = 5×3），
     行内左→右、行间上→下即镜头序，衔接线始终朝右走。 */
  function childCols(total) {
    total = Math.max(0, Number(total) || 0);
    if (total <= 4) return Math.max(1, total);
    return Math.min(5, Math.ceil(Math.sqrt(total * 1.5)));
  }
  function childSlot(i, total) {
    var cols = childCols(total);
    return { dx: (i % cols) * (CHILD_W + CHILD_GX), dy: Math.floor(i / cols) * CHILD_STEP };
  }
  lf.childCols = childCols;
  lf.childSlot = childSlot;
  var PARENT_MEDIA_H = 187, PARENT_FOOT_H = 96;

  /* 节点卡底部操作条高度：media-fit 写回 cardH 时会加上这一份（规范框只算媒体区），
     否则扫描一轮就把长视频卡压回 187，媒体只剩一条缝（2026-12-20 拖动时复现）。 */
  function footH(n) {
    if (!isChild(n) && !isLongform(n)) return 0;
    return isChild(n) ? CHILD_FOOT_H : PARENT_FOOT_H;
  }
  lf.footH = footH;

  /* 展开分镜后的内部连线：父→子只是归属线；「衔接上一个」= 上一段子节点 → 本段子节点，
     单独一条 lfAnchor 连线（虚线橙色，见 decorateAnchorWires）。 */
  function anchorConnId(prevId, nextId) { return 'conn_lf_anchor_' + prevId + '_' + nextId; }
  function segAnchorOn(n, s) {
    if (!s) return false;
    if (s.anchor === false) return false;
    if (n && n.continuityEnabled === false) return false;
    return true;
  }
  function syncAnchorConn(prevId, curId, want) {
    var st = stateOf();
    if (!st || !Array.isArray(st.connections)) return false;
    var id = anchorConnId(prevId, curId);
    var idx = -1;
    for (var i = 0; i < st.connections.length; i++) {
      var c = st.connections[i];
      /* 旧版展开时直接用普通 ensureConn 连过 prev→cur（无 lfAnchor）：认领它，不另起重复线 */
      if (c && (c.id === id || (c.from === prevId && c.to === curId))) { idx = i; break; }
    }
    if (want) {
      if (idx < 0) {
        st.connections.push({ id: id, from: prevId, to: curId, lfAnchor: true, lfAnchorKind: 'continuation' });
        st.dirty = true;
        return true;
      }
      if (!st.connections[idx].lfAnchor) {
        st.connections[idx].lfAnchor = true;
        st.connections[idx].lfAnchorKind = 'continuation';
        st.dirty = true;
        return true;
      }
      return false;
    }
    if (idx >= 0) {
      st.connections.splice(idx, 1);
      st.dirty = true;
      return true;
    }
    return false;
  }
  /* 结构判定兜底：旧画布上已存在的「相邻子节点之间」连线（父节点开了衔接）也算锚点线 */
  function isAnchorConn(c, byId) {
    if (!c) return false;
    if (c.lfAnchor) return true;
    var a = byId ? byId[c.from] : nodeById(c.from);
    var b = byId ? byId[c.to] : nodeById(c.to);
    if (!a || !b || !isChild(a) || !isChild(b)) return false;
    if (String(a.lfChild.parentId) !== String(b.lfChild.parentId)) return false;
    var p = byId ? byId[a.lfChild.parentId] : nodeById(a.lfChild.parentId);
    if (!p) return false;
    var segs = Array.isArray(p.segments) ? p.segments : [];
    var ia = segs.findIndex(function (s) { return String(s && s.segmentId) === String(a.lfChild.segmentId); });
    var ib = segs.findIndex(function (s) { return String(s && s.segmentId) === String(b.lfChild.segmentId); });
    if (ia < 0 || ib !== ia + 1) return false;
    return segAnchorOn(p, segs[ib]);
  }
  function decorateAnchorWires() {
    var st = stateOf();
    if (!st || !Array.isArray(st.connections)) return;
    var byId = Object.create(null);
    (st.nodes || []).forEach(function (n) { if (n) byId[n.id] = n; });
    var marks = {};
    st.connections.forEach(function (c) { if (isAnchorConn(c, byId)) marks[c.id] = true; });
    var hits = document.querySelectorAll('[data-wire]');
    for (var i = 0; i < hits.length; i++) {
      var hit = hits[i];
      var id = hit.getAttribute('data-wire');
      var line = hit.previousElementSibling;
      if (!line || !line.classList || !line.classList.contains('h3-wire')) continue;
      var on = !!marks[id];
      if (line.classList.contains('lf-anchor-wire') !== on) line.classList.toggle('lf-anchor-wire', on);
    }
  }

  function syncChildren(n) {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes) || !isParent(n) || n._lfSyncing) return;
    n._lfSyncing = true;
    try {
      ensureSegIds(n);
      var segs = Array.isArray(n.segments) ? n.segments : [];
      /* 父卡就是普通 332 视频卡宽：子节点列排在父卡右侧（旧 780 宽列排同步迁过来） */
      var pw = Number(n.cardW || 332);
      var colX = Number(n.x || 0) + pw + CHILD_GAP;
      var baseY = Number(n.y || 0);
      /* 镜头顺序变了（首次打开 / 规划 / 切分 / 拖拽重排）→ 子节点列按镜头序重排；
         顺序没变时保留用户手动摆放的位置，拖动子卡不会被弹回。 */
      var ordSig = segs.map(function (s) { return String((s && s.segmentId) || ''); }).join('|');
      var reflow = String(n._lfChildOrderSig || '') !== ordSig;
      var reflowMoved = false;
      var used = {};
      var projChanged = false;
      var wantAnchors = {};
      var migratedChild = false;
      segs.forEach(function (s, i) {
        var sid = String((s && s.segmentId) || '');
        if (!sid) return;
        var cid = childIdOf(n.id, sid);
        used[cid] = true;
        var slot = childSlot(i, segs.length);
        var c = st.nodes.find(function (x) { return x && x.id === cid; });
        var nm = '第 ' + (s.index || i + 1) + ' 段 · 镜' + (s.shotLabel || s.index || i + 1);
        if (!c) {
          var segDur = Number(s.duration || 5) || 5;
          c = {
            id: cid, type: 'minimax', nodeKind: 'gen', title: nm, name: nm,
            minimaxEngine: 'comfyui',
            x: colX + slot.dx, y: baseY + slot.dy,
            w: CHILD_W, h: CHILD_H, cardW: CHILD_W, cardH: CHILD_H, _lfFoot: 1,
            prompt: '', duration: segDur,
            aspectRatio: n.aspectRatio || '16:9', megapixels: Number(n.megapixels || 0.7) || 0.7,
            selectedSegmentId: sid,
            segments: [{
              id: sid, start: 0, duration: segDur, prompt: '',
              aspectRatio: n.aspectRatio || '16:9', megapixels: Number(n.megapixels || 0.7) || 0.7,
              refs: [], result: null, results: [], trimIn: 0, trimOut: segDur
            }],
            lfChild: { parentId: n.id, segmentId: sid },
            images: []
          };
          projectChild(c, n, s);
          projChanged = true;
          st.nodes.push(c);
          ensureConn(n.id, cid);
          st.dirty = true;
        } else {
          c.lfChild = { parentId: n.id, segmentId: sid };
          if (c.name !== nm) c.name = nm;
          if (String(c.title || '') !== nm) { c.title = nm; projChanged = true; }
          c.lfMissing = false;
          /* 旧子节点补尺寸/脚注标记；位置只迁旧自动列排（用户自己拖过的位置不动） */
          if (!c._lfFoot) {
            var oldCardH = Number(c.cardH) || CHILD_MEDIA_H;
            var oldX1 = Number(n.x || 0) + 780 + CHILD_GAP;
            var oldX2 = Number(n.x || 0) + 430 + 60 + (i % 3) * 240;
            var oldY2 = baseY + Math.floor(i / 3) * 250;
            var wasAuto = Math.abs(Number(c.x || 0) - oldX1) < 3 ||
              (Math.abs(Number(c.x || 0) - oldX2) < 3 && Math.abs(Number(c.y || 0) - oldY2) < 3);
            c.cardW = CHILD_W; c.cardH = oldCardH + CHILD_FOOT_H;
            c.w = CHILD_W; c.h = c.cardH;
            c._lfFoot = 1;
            if (wasAuto) { c.x = colX + slot.dx; c.y = baseY + slot.dy; }
            c._lfFoot = 1;
            migratedChild = true;
            st.dirty = true;
            projChanged = true;
          }
          if (!(Number(c.cardW) > 0)) { c.cardW = CHILD_W; c.cardH = CHILD_H; }
          if (reflow) {
            var wantX = colX + slot.dx, wantY = baseY + slot.dy;
            if (Math.abs(Number(c.x) - wantX) > 0.5 || Math.abs(Number(c.y) - wantY) > 0.5) {
              c.x = wantX; c.y = wantY; st.dirty = true; reflowMoved = true;
            }
          }
          if (projectChild(c, n, s)) projChanged = true;
          ensureConn(n.id, cid);
        }
        if (i > 0) {
          var prevSeg = segs[i - 1] || {};
          var prevId = childIdOf(n.id, String(prevSeg.segmentId || ''));
          if (prevId && prevId !== cid) {
            wantAnchors[anchorConnId(prevId, cid)] = true;
            if (syncAnchorConn(prevId, cid, segAnchorOn(n, s))) st.dirty = true;
          }
        }
      });
      /* 旧子节点刚补上底部操作条：若原本是整齐竖列（同 x、步长 264），按新卡高重排到父卡右侧 */
      if (migratedChild && segs.length > 1) {
        var kids = [];
        segs.forEach(function (s) {
          var cid = childIdOf(n.id, String((s && s.segmentId) || ''));
          var kk = st.nodes.find(function (x) { return x && x.id === cid; });
          if (kk) kids.push(kk);
        });
        if (kids.length > 1) {
          var sameX = true, stepOk = true;
          for (var ki = 0; ki < kids.length; ki++) {
            if (Math.abs(Number(kids[ki].x || 0) - Number(kids[0].x || 0)) > 2) sameX = false;
            if (ki > 0 && Math.abs((Number(kids[ki].y || 0) - Number(kids[ki - 1].y || 0)) - 264) > 4) stepOk = false;
          }
          if (sameX && stepOk) {
            kids.forEach(function (kk, ii) {
              var ks = childSlot(ii, kids.length);
              kk.x = colX + ks.dx; kk.y = baseY + ks.dy;
            });
            st.dirty = true;
          }
        }
      }
      /* 段删了 / 衔接关了的锚点连线清掉 */
      for (var k = st.connections.length - 1; k >= 0; k--) {
        var cn = st.connections[k];
        if (!cn || !(cn.lfAnchor || String(cn.id || '').indexOf('conn_lf_anchor_') === 0)) continue;
        var fa = nodeById(cn.from);
        var belongs = fa && isChild(fa) && String(fa.lfChild.parentId) === String(n.id);
        if (belongs && !wantAnchors[cn.id]) { st.connections.splice(k, 1); st.dirty = true; }
      }
      var pruneIds = Object.create(null);
      st.nodes.forEach(function (c) {
        if (!isChild(c) || String(c.lfChild.parentId) !== String(n.id) || used[c.id]) return;
        c.lfMissing = true;
        /* 空幽灵段自动清理：没有任何已生成媒体、也没有下游用户连线的旧缺失段节点直接移除，
           防止左侧栏残留「第 3 段 · 镜3」且点击后弹出错位面板；有产物或下游连线的仍保留（R2 不毁用户数据）。 */
        var cs0 = childSegOf(c);
        var hasMedia = !!(c.finalUrl ||
          (Array.isArray(c.images) && c.images.length) ||
          (cs0 && (cs0.result || (Array.isArray(cs0.results) && cs0.results.length))));
        var hasUserWire = st.connections.some(function (cn) {
          if (!cn) return false;
          if (String(cn.from) === String(c.id)) {
            var toN = nodeById(cn.to);
            return !(toN && isChild(toN) && String(toN.lfChild.parentId) === String(n.id));
          }
          return false;
        });
        if (!hasMedia && !hasUserWire) pruneIds[c.id] = true;
      });
      var pruneKeys = Object.keys(pruneIds);
      if (pruneKeys.length) {
        st.nodes = st.nodes.filter(function (x) { return !x || !pruneIds[x.id]; });
        st.connections = st.connections.filter(function (cn) {
          return !cn || (!pruneIds[cn.from] && !pruneIds[cn.to]);
        });
        st.dirty = true;
        projChanged = true;
      }
      if (reflow) {
        n._lfChildOrderSig = ordSig;
        if (reflowMoved) projChanged = true;
      }
      if (projChanged) n._lfProjChanged = true;
    } finally { n._lfSyncing = false; }
  }
  lf.syncChildren = syncChildren;

  /* 把父段成片/提示词/形态投影到所有子节点（子节点仍是真视频节点，只投影绑定段的账目） */
  function projectAllChildren() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return false;
    var any = false;
    st.nodes.forEach(function (c) {
      if (!isChild(c)) return;
      var p = nodeById(c.lfChild.parentId);
      if (!p || !Array.isArray(p.segments)) return;
      var seg = findSeg(p, c.lfChild.segmentId);
      if (seg && projectChild(c, p, seg)) any = true;
    });
    return any;
  }
  lf.projectAllChildren = projectAllChildren;

  function childOfHidden(c) { return isChild(c) && !!(c._lfHidden || c.lfChild && !(nodeById(c.lfChild.parentId) || {}).expanded); }

  /* 收起时隐藏子节点 DOM 与相关连线（DOM 级隐藏，不动 state/连接/结果） */
  function applyChildVisibility() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var hidden = {}, byId = Object.create(null);
    st.nodes.forEach(function (n) { if (n) byId[n.id] = n; });
    st.nodes.forEach(function (c) {
      if (!isChild(c)) return;
      var p = byId[c.lfChild && c.lfChild.parentId];
      /* 段已不在（分镜重排/删除后的旧子节点）连同连线一起藏起来：留在画布上就是一张
         写着「段已不在（缺失占位）」的旧视频卡，和新段子卡混在一列里没法用。
         节点与账目仍留在 state（不删用户数据），段回来还能复用。 */
      var segGone = !p || !findSeg(p, c.lfChild && c.lfChild.segmentId);
      if (segGone && !c.lfMissing) c.lfMissing = true;
      var hide = !(p && p.expanded) || segGone;
      if (c._lfHidden) { try { delete c._lfHidden; } catch (e0) { c._lfHidden = undefined; } }
      if (hide) hidden[c.id] = true;
      var el = document.getElementById('n_' + c.id);
      if (el && el.classList.contains('lfd-child-hidden') !== hide) el.classList.toggle('lfd-child-hidden', hide);
    });
    var conns = Array.isArray(st.connections) ? st.connections : [];
    var hiddenWires = Object.create(null);
    conns.forEach(function (c) { if (c && (hidden[c.from] || hidden[c.to])) hiddenWires[c.id] = true; });
    // 普通画布不为每条连线查DOM；只处理本层隐藏过或本次需隐藏的命中路径。
    var hits = document.querySelectorAll('#wireLayer [data-wire]');
    for (var i = 0; i < hits.length; i++) {
      var hit = hits[i], hide = !!hiddenWires[hit.getAttribute('data-wire')];
      var line = hit.previousElementSibling;
      if (!line || !line.classList || !line.classList.contains('h3-wire')) line = null;
      [hit, line].forEach(function (el) {
        if (!el || !el.style) return;
        var held = el.getAttribute('data-lf-wire-hidden') === '1';
        if (hide && !held) {
          el.setAttribute('data-lf-wire-hidden', '1');
          el.setAttribute('data-lf-wire-display', el.style.display || '');
          if (el.style.display !== 'none') el.style.display = 'none';
        } else if (!hide && held) {
          el.style.display = el.getAttribute('data-lf-wire-display') || '';
          el.removeAttribute('data-lf-wire-hidden');
          el.removeAttribute('data-lf-wire-display');
        }
      });
    }
    var anyHiddenWire = false;
    for (var hk in hiddenWires) { if (hiddenWires[hk]) { anyHiddenWire = true; break; } }
    /* 同步过滤高亮流光层 .h3-wire-flow 与端点圆点：只在存在隐藏连线（或曾隐藏过）时介入，
       普通画布零额外 DOM 查询（test_theme_performance 约束）。 */
    var wl = document.getElementById('wireLayer');
    var flowList = wl && wl.getElementsByClassName ? wl.getElementsByClassName('h3-wire-flow') : null;
    var flowEl = flowList && flowList[0];
    if (flowEl && (anyHiddenWire || flowEl.getAttribute('data-lf-flow-filtered') === '1')) {
      var visD = [];
      for (var fi = 0; fi < hits.length; fi++) {
        var lp = hits[fi].previousElementSibling;
        if (!lp || !lp.classList || !lp.classList.contains('h3-wire') || !lp.classList.contains('lit')) continue;
        if (lp.getAttribute('data-lf-wire-hidden') === '1' || lp.style.display === 'none') continue;
        var ld = lp.getAttribute('d');
        if (ld) visD.push(ld);
      }
      if (anyHiddenWire) flowEl.setAttribute('data-lf-flow-filtered', '1');
      else flowEl.removeAttribute('data-lf-flow-filtered');
      if (visD.length) {
        flowEl.setAttribute('d', visD.join(' '));
        flowEl.removeAttribute('display');
      } else {
        flowEl.setAttribute('display', 'none');
      }
    }
    if (st.wireSel && hiddenWires[st.wireSel] && wl && wl.getElementsByClassName) {
      var dots = wl.getElementsByClassName('h3-wire-dot');
      for (var di = 0; di < dots.length; di++) {
        dots[di].setAttribute('cx', '-99');
        dots[di].setAttribute('cy', '-99');
      }
    }
    decorateAnchorWires();
  }
  lf.applyChildVisibility = applyChildVisibility;
  lf.decorate = function () { decorateCard(); };

  lf.setExpanded = function (n, on) {
    if (!isParent(n)) return;
    n.expanded = !!on;
    /* 收起后重新展开：强制按当前镜头顺序归位（手动拖乱的子卡也回到镜头序） */
    if (n.expanded) n._lfChildOrderSig = '';
    if (n.expanded) { syncChildren(n); projectAllChildren(); n._lfProjChanged = false; }
    saveSoon();
    if (h3() && h3().render) h3().render();
    applyChildVisibility();
    decorateCard();
  };

  /* ------------------------------------------------------------ 卡内操作条 / 提示词 */

  /* 节点卡底部一条：媒体区高度用 --lf-mh 固定，卡高 = 媒体 + 底部条，
     rectOf(n)=cardH+24 与 DOM 高度一致，端口/连线端点不偏。 */
  function activeStatus(s) {
    return ['running', 'queued', 'cutting', 'analyzing', 'merging'].indexOf(String(s || '')) >= 0;
  }
  /* 这一夹段是否在本次按范围执行的目标里（父节点 _lfRunScope 由 applyJob 回填）：
     旧 job 没带 run_scope（整片执行）视为全部段都算；只用于「排队中」这类运行态文案。 */
  function segInRunScope(p, seg) {
    var sc = p && p._lfRunScope;
    if (!sc || !Array.isArray(sc.targets) || !sc.targets.length) return true;
    var sid = String((seg && seg.segmentId) || '');
    return !!sid && sc.targets.indexOf(sid) >= 0;
  }
  function segQueued(p, seg) {
    if (!seg || String(seg.status || 'pending') !== 'pending') return false;
    if (!p || !activeStatus(p.jobStatus)) return false;
    return segInRunScope(p, seg);
  }
  function ensureFootBox(n, el, extraH) {
    var footH_ = footH(n);
    var mediaDefault = isChild(n) ? CHILD_MEDIA_H : PARENT_MEDIA_H;
    if (!n._lfFoot) {
      var oldH = Number(n.cardH) > 0 ? Number(n.cardH) : mediaDefault;
      if (!(Number(n.cardW) > 0)) n.cardW = isChild(n) ? CHILD_W : 332;
      n.cardH = oldH + footH_;
      n.h = (Number(n.h) || (oldH + 24)) + footH_;
      n._lfFoot = 1;
      saveSoon();
    }
    var mh = Math.max(80, Number(n.cardH) - footH_ - (extraH || 0));
    el.style.setProperty('--lf-mh', mh + 'px');
    return mh;
  }
  function promptRaw(n) {
    if (!n) return '';
    if (isChild(n)) {
      var p = nodeById(n.lfChild.parentId);
      var seg = p ? findSeg(p, n.lfChild.segmentId) : null;
      if (p && seg) return String(segEffectivePrompt(p, seg) || '').trim();
      var cs0 = childSegOf(n);
      return String((cs0 && cs0.prompt) || '').trim();
    }
    return String(n.prompt || '').trim();
  }
  function promptTitle(n) {
    if (isChild(n)) {
      var p = nodeById(n.lfChild.parentId);
      var seg = p ? findSeg(p, n.lfChild.segmentId) : null;
      var own = !!(seg && String(seg.prompt || '').trim());
      return '第 ' + (seg ? (seg.index || '?') : '?') + ' 段 · 镜' +
        (seg ? (seg.shotLabel || seg.index || '?') : '?') + ' · 提示词' +
        (seg && !own ? '（沿用统一词）' : '');
    }
    return String(n.name || '长视频') + ' · 统一提示词';
  }
  function ensurePromptPop() {
    var el = document.getElementById('lfPromptPop');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lfPromptPop';
      el.setAttribute('data-lfd-root', '1');
      el.hidden = true;
      el.innerHTML = '<div class="lf-pp-card" role="dialog" aria-modal="true">' +
        '<div class="lf-pp-head"><b class="lf-pp-title"></b><span class="lf-pp-n"></span><span class="lf-pp-sp"></span>' +
        '<button type="button" class="lf-pp-x" data-lf="pv-close" title="关闭">×</button></div>' +
        '<pre class="lf-pp-body"></pre>' +
        '<div class="lf-pp-foot"><span>只读查看 · 修改请进「导演台」或节点面板</span>' +
        '<button type="button" class="lf-fbtn" data-lf="pv-close">关闭</button></div></div>';
      document.body.appendChild(el);
    }
    return el;
  }
  function openPromptPop(n) {
    if (!n) return;
    var el = ensurePromptPop();
    var txt = promptRaw(n);
    el.querySelector('.lf-pp-title').textContent = promptTitle(n);
    el.querySelector('.lf-pp-n').textContent = txt ? (txt.length + ' 字符') : '';
    var body = el.querySelector('.lf-pp-body');
    body.textContent = txt || '（这个节点还没有提示词）';
    body.classList.toggle('empty', !txt);
    el.hidden = false;
  }
  function closePromptPop() {
    var el = document.getElementById('lfPromptPop');
    if (el) el.hidden = true;
  }
  function footPromptBtn(n, cls) {
    var raw = promptRaw(n);
    var flat = raw.replace(/\s+/g, ' ').trim();
    var empty = !flat;
    return '<button type="button" class="lf-pv ' + cls + (empty ? ' empty' : '') +
      '" data-lf="pv-toggle" data-lf-node="' + esc(n.id) + '" title="点开单独查看完整提示词">' +
      '<span class="lf-pv-tag">提示词</span>' +
      '<span class="lf-pv-pre">' + esc(empty ? '未填写提示词' : flat) + '</span>' +
      '<span class="lf-pv-n">' + (empty ? '' : (raw.length + ' 字')) + '</span>' +
      '<span class="lf-pv-caret">▸</span></button>';
  }
  function parentHasVideo(n) {
    if (!n) return false;
    if (n.result && (typeof n.result === 'string' ? n.result.trim() : (n.result.url || n.result.src))) return true;
    var imgs = Array.isArray(n.images) ? n.images : [];
    for (var i = 0; i < imgs.length; i++) {
      var it = imgs[i];
      if (it && (it.url || it.src)) return true;
    }
    return false;
  }
  function segLiveObj(seg) {
    if (!seg) return null;
    var tid = String(seg.taskId || '');
    var live = (tid && typeof taskLive === 'object' && taskLive[tid]) ||
      (seg.live && typeof seg.live === 'object' ? seg.live : null);
    return live || null;
  }
  function livePctOf(live) {
    if (!live || typeof live !== 'object') return 0;
    var prog = live.progress || {};
    var pct = Number(prog.pct) || 0;
    if (!pct && Number(prog.percent) > 0) pct = Math.min(99, Math.round(Number(prog.percent) * 100));
    return Math.max(0, Math.min(99, Math.round(pct)));
  }
  function livePhaseOf(live) {
    if (!live || typeof live !== 'object') return '';
    var prog = live.progress || {};
    var pl = String(prog.phase_label || '').trim();
    if (pl) return pl;
    var st = String(live.status || '');
    if (st === 'queued') return '排队中';
    if (st === 'submitting') return '提交中';
    if (st === 'running') return livePctOf(live) > 0 ? '采样中' : '生成中';
    return '';
  }
  /* 父长视频卡的统一运行态摘要（供媒体区状态舞台 + 底部状态条 + 门禁单测共用） */
  function parentStageInfo(n) {
    var segs = Array.isArray(n && n.segments) ? n.segments : [];
    var total = segs.length;
    var done = 0, failed = 0, runningSeg = null, runningLive = null;
    var segStates = [];
    for (var i = 0; i < total; i++) {
      var s = segs[i] || {};
      var sv = String(s.status || 'pending');
      var lv = segLiveObj(s);
      var lvActive = !!(lv && ['queued', 'submitting', 'running'].indexOf(String(lv.status || '')) >= 0);
      if (sv === 'succeeded') { done += 1; segStates.push('done'); }
      else if (sv === 'failed') { failed += 1; segStates.push('fail'); }
      else if (sv === 'running' || sv === 'queued' || lvActive) {
        if (!runningSeg) { runningSeg = s; runningLive = lv; }
        segStates.push('run');
      } else {
        segStates.push('wait');
      }
    }
    var status = String((n && n.jobStatus) || '');
    var active = activeStatus(status);
    var hasVideo = parentHasVideo(n);
    var segPct = runningLive ? livePctOf(runningLive) : 0;
    var segPhase = runningLive ? livePhaseOf(runningLive) : '';
    var overallPct = 0;
    if (active) {
      if (status === 'merging') overallPct = 94;
      else if (status === 'analyzing' || status === 'cutting') overallPct = 10;
      else if (status === 'queued') overallPct = 4;
      else if (total > 0) {
        var frac = segPct > 0 ? (segPct / 100) : (runningSeg ? 0.08 : 0);
        overallPct = Math.max(4, Math.min(99, Math.round((done + frac) / total * 100)));
      } else overallPct = 8;
    } else if (total > 0) {
      overallPct = Math.round(done / total * 100);
    }
    var kind = 'empty', title = '', sub = '', footSum = '';
    var curIdx = runningSeg ? Number(runningSeg.index || (segs.indexOf(runningSeg) + 1)) : 0;
    if (active) {
      kind = 'active';
      if (status === 'merging') {
        title = '合并成片中…';
        sub = total ? ('正在拼接 ' + total + ' 段视频与音轨') : '正在封装成片';
        footSum = '合并成片中…';
      } else if (status === 'analyzing') {
        title = '分析音频中…';
        sub = '正在检测气口与节奏区间';
        footSum = '分析音频…';
      } else if (status === 'cutting') {
        title = '切分驱动音…';
        sub = '正在按分镜区间切分驱动音频';
        footSum = '切分驱动音…';
      } else if (status === 'queued') {
        title = '任务排队中…';
        sub = total ? ('共 ' + total + ' 段 · 等待执行通道空闲') : '等待执行通道空闲';
        footSum = '排队中…';
      } else if (runningSeg) {
        var phaseTxt = segPhase || (String(runningSeg.status || '') === 'queued' ? '排队中' : '生成中');
        title = '正在生成第 ' + curIdx + '/' + total + ' 段';
        sub = phaseTxt + (segPct > 0 ? (' ' + segPct + '%') : '…') + (done > 0 ? (' · 已完成 ' + done + ' 段') : '');
        footSum = '第 ' + curIdx + '/' + total + ' 段 · ' + phaseTxt + (segPct > 0 ? (' ' + segPct + '%') : '');
      } else {
        title = '生成中 ' + done + '/' + total;
        sub = '正在调度分段任务…';
        footSum = '生成中 ' + done + '/' + total;
      }
    } else if (status === 'failed') {
      kind = 'failed';
      title = '生成失败';
      sub = String((n && n.jobError) || '').trim() || (total ? ('已完成 ' + done + '/' + total + ' 段，可点「续跑」重试') : '任务执行失败，可点「续跑」重试');
      footSum = '失败 · ' + done + '/' + total + ' 成片';
    } else if (total > 0 && done === total) {
      kind = 'ready';
      title = hasVideo ? '已合成成片' : ('已完成 ' + done + '/' + total + ' 段');
      sub = hasVideo ? (total + ' 段已全部成片') : ('点下方「' + mergeLabel(n) + '」合成最终成片');
      footSum = hasVideo ? (total + ' 段 · 已成片') : (total + ' 段全完成 · 待合并');
    } else if (total > 0 && done > 0) {
      kind = 'partial';
      title = '已完成 ' + done + '/' + total + ' 段';
      sub = '剩余 ' + (total - done) + ' 段待生成，可继续生成或进导演台调整';
      footSum = total + ' 段 · ' + done + '/' + total + ' 成片';
    } else if (total > 0) {
      kind = 'planned';
      title = '已排 ' + total + ' 段分镜';
      sub = '点「▶ 生成」开始制作，或进导演台精调分镜';
      footSum = total + ' 段 · 待生成';
    } else {
      kind = 'empty';
      title = '';
      sub = '';
      footSum = '未排分镜';
    }
    return {
      active: active, status: status, hasVideo: hasVideo,
      total: total, done: done, failed: failed,
      curIdx: curIdx, segPct: segPct, segPhase: segPhase,
      overallPct: overallPct, kind: kind,
      title: title, sub: sub, footSum: footSum, segStates: segStates
    };
  }
  lf.parentStageInfo = parentStageInfo;

  function parentStageHtml(info, sig) {
    if (!info || info.kind === 'empty') return '';
    if (info.hasVideo && !info.active) return '';
    if (info.hasVideo && info.active) {
      return '<div class="lf-parent-stage is-banner is-active" data-sig="' + esc(sig) + '">' +
        '<span class="lf-st-dot"></span>' +
        '<span class="lf-st-btxt">' + esc(info.title) + (info.sub ? (' · ' + esc(info.sub)) : '') + '</span>' +
        '<span class="lf-st-bpct">' + info.overallPct + '%</span>' +
        '<div class="lf-st-bbar"><i style="width:' + info.overallPct + '%"></i></div>' +
      '</div>';
    }
    var segBar = info.segStates.length
      ? '<div class="lf-st-segs" aria-label="各段进度">' + info.segStates.map(function (st, idx) {
          return '<i class="s-' + st + '" title="第 ' + (idx + 1) + ' 段"></i>';
        }).join('') + '</div>'
      : '';
    var badge = info.kind === 'active'
      ? '<div class="lf-st-ring" aria-hidden="true"><span>' + (info.overallPct > 0 ? (info.overallPct + '%') : '…') + '</span></div>'
      : (info.kind === 'failed'
        ? '<div class="lf-st-ico fail">!</div>'
        : (info.kind === 'ready'
          ? '<div class="lf-st-ico ready">✓</div>'
          : '<div class="lf-st-ico plan">' + info.done + '/' + info.total + '</div>'));
    return '<div class="lf-parent-stage is-' + esc(info.kind) + '" data-sig="' + esc(sig) + '">' +
      badge +
      '<div class="lf-st-title">' + esc(info.title) + '</div>' +
      (info.sub ? '<div class="lf-st-sub" title="' + esc(info.sub) + '">' + esc(info.sub) + '</div>' : '') +
      segBar +
    '</div>';
  }

  function decorateParentStage(n, el, info) {
    if (!el) return;
    var media = el.querySelector('.h3-media');
    if (!media) return;
    info = info || parentStageInfo(n);
    var oldSt = media.querySelector('.lf-parent-stage');
    if (info.kind === 'empty' || (info.hasVideo && !info.active)) {
      if (oldSt) oldSt.remove();
      return;
    }
    var stSig = [info.kind, info.hasVideo ? 1 : 0, info.overallPct, info.title,
      info.sub.slice(0, 48), info.segStates.join('')].join('|');
    if (oldSt && oldSt.dataset.sig === stSig) return;
    if (oldSt) oldSt.remove();
    var box = document.createElement('div');
    box.innerHTML = parentStageHtml(info, stSig);
    if (box.firstChild) media.appendChild(box.firstChild);
  }

  function parentFootHtml(n, sig, info) {
    info = info || parentStageInfo(n);
    var total = info.total;
    var done = info.done;
    var active = info.active;
    var status = info.status;
    var indet = active && info.overallPct <= 8;
    var bar = active
      ? '<div class="lf-progress' + (indet ? ' is-indet' : '') + '"><i style="width:' + info.overallPct + '%"></i></div>'
      : '';
    var canMerge = !active && total > 0 && done === total;
    var mergeTip = !total ? '先规划并生成分镜后再合并'
      : (done < total ? ('还有 ' + (total - done) + ' 段未成片，全部完成后可合并') : '合并全部已成片段落');
    var pErr = status === 'failed' ? String(n.jobError || '') : '';
    var errHtml = pErr
      ? '<div class="lf-err-line" title="' + esc(pErr) + '">' + esc(pErr) + '</div>' : '';
    return '<div class="lf-foot lf-parent-foot' + (pErr ? ' has-err' : '') + '" data-lfd-root="1" data-sig="' + esc(sig) + '">' + bar +
      '<div class="lf-foot-row"><span class="lf-pf-sum is-' + esc(info.kind) + '" title="' + esc(info.footSum) + '">' + esc(info.footSum) + '</span><span class="lf-foot-sp"></span>' +
        (active ? '<button type="button" class="lf-fbtn danger" data-lfd="cancel" title="停止当前长视频任务">停止</button>'
          : '<button type="button" class="lf-fbtn primary" data-lfd="run">' +
            (status === 'failed' ? '▶ 续跑' : '▶ 生成') + '</button>') +
        '<button type="button" class="lf-fbtn" data-lfd="director">导演台</button>' +
      '</div>' +
      '<div class="lf-foot-row lf-pf-row2">' +
        '<button type="button" class="lf-fbtn ghost" data-lfd="merge"' + (canMerge ? '' : ' disabled') +
          ' title="' + esc(mergeTip) + '">' + esc(mergeLabel(n)) + '</button>' +
        '<span class="lf-foot-sp"></span>' +
        '<button type="button" class="lf-fbtn ghost" data-lfd="toggle">' +
          (n.expanded ? '收起分镜 ▴' : '展开分镜 ▾') + '</button>' +
      '</div>' +
      errHtml +
      footPromptBtn(n, 'lf-pf-pv') +
    '</div>';
  }
  function childFootHtml(c, p, seg, label, sig, tone) {
    var stt = seg ? String(seg.status || 'pending') : '';
    var liveObj = segLiveObj(seg);
    var live = !!(liveObj && ['queued', 'submitting', 'running'].indexOf(String(liveObj.status || '')) >= 0);
    var liveSt = live ? String((liveObj && liveObj.status) || '') : '';
    /* 只按本段自己的状态判定：父 job 在跑别的段时，已成片的段仍应是可点的「↻ 重烧」，
       不能整列都挂成禁用的「生成中…」（2026-12-21 用户反馈运行中显示不对）。 */
    var busy = !!c._lfBusy || live || stt === 'running' || stt === 'queued';
    var queued = !busy && segQueued(p, seg);
    var gen = '';
    if (seg) {
      if (c._lfBusy) {
        gen = '<button type="button" class="lf-fbtn" disabled>提交中…</button>';
      } else if (busy) {
        var lbl = (stt === 'queued' || liveSt === 'queued') ? '排队中…' : '生成中…';
        gen = '<button type="button" class="lf-fbtn" disabled>' + lbl + '</button>';
      } else if (queued) {
        gen = '<button type="button" class="lf-fbtn" disabled title="任务正在运行，本段排在本次执行范围里">排队中…</button>';
      } else {
        gen = '<button type="button" class="lf-fbtn primary" data-lf="seg-gen" data-lf-node="' + esc(c.id) +
          '" title="只生成/重烧这一段（不跑其他段）">' + (stt === 'succeeded' ? '↻ 重烧' : '▶ 生成') + '</button>';
      }
    }
    var cErr = (stt === 'failed' || stt === 'cancelled') ? String((seg && seg.error) || '') : '';
    var cErrHtml = cErr
      ? '<div class="lf-err-line" title="' + esc(cErr) + '">' + esc(cErr) + '</div>' : '';
    var toneCls = tone ? (' is-' + esc(tone)) : '';
    return '<div class="lf-foot lf-child-ov' + (cErr ? ' has-err' : '') + '" data-lfd-root="1" data-sig="' + esc(sig) + '">' +
      '<div class="lf-foot-row"><span class="lf-stage lf-cf-stage' + toneCls + '" title="' + esc(label) + '">' + esc(label) + '</span><span class="lf-foot-sp"></span>' +
        (p && seg ? '<button type="button" class="lf-fbtn" data-lf="seg-edit" data-lf-node="' + esc(c.id) +
          '" title="在导演台查看/编辑这一段">✎ 编辑</button>' : '') +
        gen +
      '</div>' + cErrHtml + footPromptBtn(c, 'lf-child-prompt') + '</div>';
  }
  lf.openPromptPop = openPromptPop;
  lf.closePromptPop = closePromptPop;

  /* ------------------------------------------------------------ 节点卡增强 */

  /* type=longform 的节点：把基线画不出的部分补上（基线 cardKind 会把它落成
   * 'image'/'video' 之一，这里在其 DOM 之上叠加进度层）。 */
  function decorateCard() {
    if (lf.off) return;
    wrapPromptRefUrls();
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    ensureGroups();
    /* 先让父→子投影就位，再装饰卡片：子节点卡片的成片/提示词来自父段，
       若投影变了必须补一次基线渲染，否则卡片停在「待生成视频」占位。 */
    var needRender = false;
    st.nodes.forEach(function (n) {
      if (isLongform(n) && isParent(n) && n.expanded && !n._lfSyncing) {
        syncChildren(n);
        if (n._lfProjChanged) { n._lfProjChanged = false; needRender = true; }
      }
    });
    if (projectAllChildren()) needRender = true;
    if (needRender) {
      saveSoon();
      if (!lf._projPending) {
        lf._projPending = true;
        setTimeout(function () {
          lf._projPending = false;
          if (lf.off || !stateOf()) return;
          var x = h3();
          if (x && x.render) x.render();
          decorateCard();
        }, 0);
      }
    }
    st.nodes.forEach(function (n) {
      /* 子视频节点是普通 minimax 视频节点（type 不再是 longform），必须先认 lfChild */
      if (isChild(n)) { decorateChildCard(n); return; }
      if (!isLongform(n)) return;
      /* 新建节点预填提示词：按节点类型配方补底稿（幂等，只写空） */
      var dp = String(recipeOf(n.recipeId, n).default_prompt || '').trim();
      if (dp && !String(n.prompt || '').trim()) {
        n.prompt = dp;
        if (h3() && h3().scheduleSave) h3().scheduleSave();
      }
      /* 历史节点 recipeId 错标为 h3-song 但无驱动音频且已绑定 job：后台核对一次真实 job 配方并自动回正 */
      if (n.jobId && !n._lfJobMetaChecked && !n._recipeTouched && !n.firstWorkflow &&
          String(n.recipeId || '') === 'h3-song' && !String(n.audioUrl || '').trim()) {
        syncJobMeta(n);
      }
      var el = document.getElementById('n_' + n.id);
      if (!el) return;
      el.classList.add('lf-parent-node');
      /* 卡片主体交给基线（有 result 时它按 video 卡画）；底部操作条 + 提示词条由这里追加 */
      var oldOv = el.querySelector('.lf-overlay');
      if (oldOv) oldOv.remove();
      var info = parentStageInfo(n);
      var pErr = String(n.jobStatus || '') === 'failed' ? String(n.jobError || '') : '';
      ensureFootBox(n, el, pErr ? 24 : 0);
      if (String(n.runError || '') !== pErr) n.runError = pErr;
      decorateParentStage(n, el, info);
      var pfSig = [String(n.jobStatus || ''), info.done, info.total, info.overallPct, info.footSum,
        n.expanded ? 1 : 0, String(n.prompt || '').length, String(n.prompt || '').slice(0, 24),
        String(n.name || ''), mergeLabel(n), pErr.slice(0, 48)].join('|');
      var oldFoot = el.querySelector('.lf-parent-foot');
      if (!oldFoot || oldFoot.dataset.sig !== pfSig) {
        if (oldFoot) oldFoot.remove();
        var host = document.createElement('div');
        host.innerHTML = parentFootHtml(n, pfSig, info);
        var foot = host.firstChild;
        var cardEl = el.querySelector('.h3-card') || el;
        cardEl.appendChild(foot);
      }

      decorateProxyRows(n, el);
    });
    applyChildVisibility();
  }

  /* 收起时下游连线代理行：父卡上显示「镜X → 下游节点名」（点击定位子节点） */
  function decorateProxyRows(n, el) {
    var st = stateOf();
    if (!st || !Array.isArray(st.connections)) return;
    var oldP = el.querySelector('.lf-proxy');
    if (n.expanded) { if (oldP) oldP.remove(); return; }
    var rows = [];
    st.connections.forEach(function (c) {
      if (!c) return;
      var from = nodeById(c.from), to = nodeById(c.to);
      if (!from || !to || !isChild(from)) return;
      if (String(from.lfChild.parentId) !== String(n.id)) return;
      if (isChild(to)) return;
      var seg = (n.segments || []).find(function (x) { return String(x && x.segmentId) === String(from.lfChild.segmentId); });
      var lbl = seg ? ('镜' + (seg.shotLabel || seg.index || '?')) : '段已不在';
      rows.push({ lbl: lbl, to: to.id, name: nodeNameOf(to) });
    });
    if (!rows.length) { if (oldP) oldP.remove(); return; }
    var pHtml = rows.map(function (r) {
      return '<span class="lf-proxy-row" data-lf-proxy-to="' + esc(r.to) + '" title="展开查看分镜后直达下游">' +
        esc(r.lbl) + ' → ' + esc(r.name) + '</span>';
    }).join('');
    if (oldP && oldP.dataset.sig === pHtml) return;
    if (oldP) oldP.remove();
    var box = document.createElement('div');
    box.className = 'lf-proxy';
    box.dataset.sig = pHtml;
    box.innerHTML = pHtml;
    var card = el.querySelector('.h3-card') || el;
    card.appendChild(box);
  }
  function nodeNameOf(x) { return String((x && (x.name || x.title)) || '下游节点').slice(0, 18); }

  /* 子节点卡（展开分镜后的段节点 = 普通视频节点）：成片/提示词/运行态由父段投影过来，
     卡片主体（视频/占位/面板）全走基线，这里只加底部操作条（段号·镜号·状态 + 提示词条 + 生成/编辑） */
  function decorateChildCard(c) {
    var p = nodeById(c.lfChild && c.lfChild.parentId);
    var seg = p ? findSeg(p, c.lfChild.segmentId) : null;
    if (seg) projectChild(c, p, seg);
    var el = document.getElementById('n_' + c.id);
    if (!el) return;
    el.classList.add('lf-child-node');
    el.dataset.lfChildOf = String((c.lfChild && c.lfChild.parentId) || '');
    el.dataset.lfSegId = String((c.lfChild && c.lfChild.segmentId) || '');
    var oldOv = el.querySelector('.lf-overlay');
    if (oldOv) oldOv.remove();
    var oldFoot = el.querySelector('.lf-child-ov');
    /* 收起态 / 旧子节点隐藏时也要让 class 挂着（applyChildVisibility 按它隐藏），
       但不在收起态重建脚注。 */
    if (!(p && p.expanded)) {
      if (oldFoot) oldFoot.remove();
      return;
    }
    var stt = seg ? String(seg.status || 'pending') : '';
    var cHasErr = (stt === 'failed' || stt === 'cancelled') && !!String((seg && seg.error) || '').trim();
    ensureFootBox(c, el, cHasErr ? 24 : 0);
    var liveObj = segLiveObj(seg);
    var live = !!(liveObj && ['queued', 'submitting', 'running'].indexOf(String(liveObj.status || '')) >= 0);
    var label, tone = 'idle';
    if (!p) { label = '源长视频已不在（缺失占位）'; tone = 'fail'; }
    else if (!seg) { label = '段已不在（缺失占位）'; tone = 'fail'; }
    else {
      var stat = { pending: '待生成', running: '生成中', queued: '排队中', succeeded: '已成片', failed: '失败', cancelled: '已取消' }[stt] || '待生成';
      if (stt === 'succeeded') tone = 'ok';
      else if (stt === 'failed' || stt === 'cancelled') tone = 'fail';
      else if (stt === 'running') tone = 'run';
      else if (stt === 'queued') tone = 'queue';
      if (live) {
        var lp = livePhaseOf(liveObj);
        var lpct = livePctOf(liveObj);
        if (String(liveObj.status || '') === 'queued') { stat = '排队中'; tone = 'queue'; }
        else { stat = (lp || '生成中') + (lpct > 0 ? (' ' + lpct + '%') : ''); tone = 'run'; }
      }
      if (!live && segQueued(p, seg)) { stat = '排队中'; tone = 'queue'; }
      /* 节点卡头已显示「第 N 段 · 镜M」，底部只留精简状态，不再重复一遍 */
      var bits = [stat];
      if (seg.stale) bits.push('需复核');
      if (seg.refMode === 'none') bits.push('无参考');
      label = bits.join(' · ');
    }
    var eff = p && seg ? String(segEffectivePrompt(p, seg) || '') : '';
    var liveTag = live ? (String(liveObj.status || '') + ':' + livePctOf(liveObj) + ':' + livePhaseOf(liveObj)) : '';
    var cErrSig = (stt === 'failed' || stt === 'cancelled') ? String((seg && seg.error) || '').slice(0, 48) : '';
    var cfSig = [label, tone, eff.length, eff.slice(0, 24), stt, String((p && p.jobStatus) || ''),
      p && p.expanded ? 1 : 0, c._lfBusy ? 1 : 0, liveTag, segQueued(p, seg) ? 1 : 0,
      String((p && p.prompt) || '').length, cErrSig].join('|');
    if (oldFoot && oldFoot.dataset.sig === cfSig) return;
    if (oldFoot) oldFoot.remove();
    var host = document.createElement('div');
    host.innerHTML = childFootHtml(c, p, seg, label, cfSig, tone);
    var foot = host.firstChild;
    var card = el.querySelector('.h3-card') || el;
    card.appendChild(foot);
  }

  /* ------------------------------------------------------------ 面板增强 */

  /* 面板（type=longform 时）：在提示词框下方插一块分段账目区。基线 renderPanel
   * 每次都重建面板工具条，这里用 MutationObserver 太重——直接在 renderPanel
   * 之后由 run 按钮与轮询触发重画。 */
  function panelSegsHtml(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var refsHtml = refSlotsHtml(n);
    if (!segs.length) {
      return refsHtml + '<div class="lf-empty">' + (needsAudio(n)
        ? '还没有分段：接一条完整歌曲（≥10s）后点「生成分段预览」或直接生成。'
        : '还没有分镜：点「规划分镜」按提示词镜头时间码/条目排（没有就 AI 拆，再没有按总时长），或直接生成。') + '</div>';
    }
    return refsHtml + segRowsHtml(segs);
  }
  /* 参考图槽位说明（2026-12-13 用户要多参考体验；2026-12-19 对齐导演台 9 图槽）：
     整曲模板按「第 1 张=首帧主角，第 2/3 张=背景 / 服装 / 角色参考，其余顺延」取图，
     槽位顺序 = 连到节点上的先后。WF-14/16 契约已扩到 9 个图槽（MiniMaxH3ReferenceToVideo
     原生 ref_image_0..8），超过 9 张才截断——面板上写明白。 */
  var REF_SLOT_LIMIT = 9;
  function refSlotsHtml(n) {
    var x = h3();
    var up = x && x.upstreamMedia ? x.upstreamMedia(n.id) : { images: [], audios: [] };
    var imgs = sharedRefsOf(n).map(function (v) {
      var u = resolveRefUrl(v);
      return u ? { url: u } : null;
    }).filter(Boolean);
    var rows = imgs.slice(0, REF_SLOT_LIMIT).map(function (m, i) {
      var label = i === 0 ? '首帧主角' : (i === 1 ? '参考 2（背景/服装）'
        : (i === 2 ? '参考 3（角色/风格）' : ('参考 ' + (i + 1))));
      var thumb = m && m.url ? '<img src="' + esc(thumbUrlOf(m.url)) + '" alt="">' : '';
      return '<div class="lf-refslot"><span class="lf-slot-tag">' + label + '</span>' + thumb + '</div>';
    });
    var over = imgs.length > REF_SLOT_LIMIT
      ? '<div class="lf-empty">还接了 ' + (imgs.length - REF_SLOT_LIMIT) + ' 张图，超过 9 张的部分不会参与生成。</div>'
      : '';
    var audioN = (up.audios || []).length;
    var needAudio = needsAudio(n);
    var audioHint = needAudio && !audioN
      ? '<div class="lf-empty">缺驱动音频：接一条完整歌曲（≥10s）。</div>' : '';
    if (!rows.length && !over && !audioHint) {
      return '<div class="lf-empty">把参考图（1–9 张，第 1 张是首帧）' +
        (needAudio ? '和音频' : '（可加参考视频 / 音色参考音频）') + '连到节点上。</div>';
    }
    return '<div class="lf-refslots">' + rows.join('') + '</div>' + over + audioHint;
  }
  function thumbUrlOf(url) {
    try { return '/api/media-preview?url=' + encodeURIComponent(url) + '&w=96'; }
    catch (e) { return url; }
  }
  function segRowsHtml(segs) {
    return '<div class="lf-seglist">' + segRows(segs) + '</div>';
  }
  function segRows(segs) {
    var rows = segs.map(function (s) {
      var mark = { pending: '·', running: '◐', succeeded: '✓', failed: '✗' }[s.status] || '·';
      var cls = { succeeded: 'lf-ok', failed: 'lf-bad', running: 'lf-run' }[s.status] || '';
      return '<div class="lf-segrow ' + cls + '"><span class="lf-mark">' + mark + '</span>' +
        '<span class="lf-range">' + Number(s.start).toFixed(1) + '–' + Number(s.end).toFixed(1) + 's</span>' +
        '<span class="lf-dur">' + Number(s.duration || (s.end - s.start)).toFixed(1) + 's</span>' +
        '<span class="lf-st">' + esc(s.status || '') + '</span></div>';
    }).join('');
    return rows;
  }

  function ensurePanelBlock(n) {
    var box = document.getElementById('promptBox');
    if (!box) return null;
    var host = document.getElementById('lfPanelBlock');
    if (!host) {
      host = document.createElement('div');
      host.id = 'lfPanelBlock';
      host.className = 'lf-panel-block';
      box.parentNode.insertBefore(host, box.nextSibling);
    }
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var status = String(n.jobStatus || '');
    var html = '';
    if (status === 'failed' && n.jobId) {
      html += '<button class="lf-btn lf-resume" data-lf="resume">从失败处续跑</button>';
    }
    if (status === 'running' || status === 'queued' || status === 'cutting' || status === 'analyzing' || status === 'merging') {
      html += '<button class="lf-btn lf-cancel" data-lf="cancel">取消任务</button>';
    }
    html += panelSegsHtml(n);
    host.innerHTML = html;
    return host;
  }

  function removePanelBlock() {
    var host = document.getElementById('lfPanelBlock');
    if (host) host.remove();
  }

  /* ------------------------------------------------------------ job 通道 */

  function api(path, body, method) { return window.TingyinAPI.postJson(path, body, method); }

  /* 素材引用：上游素材的当前地址 → `node:<画布图片节点id>`（默认从当前素材库引用）。
     解析在后端按节点**当前**最终素材做：资产换版/重生成后引用自动跟上；对不上画布
     图片节点的（本地上传、外部地址、同节点非最终版）保持普通 URL。 */
  function nodeRefUrl(url) {
    url = String(url || '');
    var x = h3(), st = stateOf();
    if (!url || !x || !st || !Array.isArray(st.nodes)) return url;
    for (var k = 0; k < st.nodes.length; k++) {
      var m = st.nodes[k];
      if (!m || String(m.type) !== 'image') continue;
      if (x.finalImageUrl && x.finalImageUrl(m) === url) return 'node:' + m.id;
    }
    return url;
  }
  lf.nodeRefUrl = nodeRefUrl;

  /* 公共参考图（2026-12-24）：节点上 n.sharedImages 为数组时以它为准（导演台里直接调整），
     否则跟随画布上游连线；返回引用列表（node:<id> 或 URL），与提交输入同口径。 */
  function sharedRefsOf(n) {
    if (n && Array.isArray(n.sharedImages)) {
      return n.sharedImages.map(function (v) { return String(v == null ? '' : v); })
        .filter(Boolean).slice(0, REF_SLOT_LIMIT);
    }
    var x = h3();
    var up = (x && x.upstreamMedia && n && n.id) ? x.upstreamMedia(n.id) : null;
    return ((up && up.images) || []).map(function (i) { return nodeRefUrl(i && i.url); })
      .filter(Boolean).slice(0, REF_SLOT_LIMIT);
  }
  lf.sharedRefsOf = sharedRefsOf;

  /* 公共参考视频/音频（与公共图同口径）：n.sharedVideos / n.sharedAudios 为数组时
     以它为准（node:<id> 引用或上传 URL），否则跟随画布上游连线。 */
  function sharedMediaRefsOf(n, kind) {
    var field = kind === 'video' ? 'sharedVideos' : 'sharedAudios';
    if (n && Array.isArray(n[field])) {
      var list0 = n[field].map(function (v) { return String(v == null ? '' : v); })
        .filter(Boolean).slice(0, 3);
      if (list0.length || n['_empty_' + field]) return list0;
    }
    var x = h3();
    var up = (x && x.upstreamMedia && n && n.id) ? x.upstreamMedia(n.id) : null;
    var list = (up && up[kind + 's']) || [];
    return list.map(function (i) { return i && i.url; }).filter(Boolean).slice(0, 3);
  }
  lf.sharedMediaRefsOf = sharedMediaRefsOf;

  /* 收集节点的上游素材：图片取前 9 张（存节点身份，默认从当前素材库引用）；
     视频前 3、音频前 3（多参生视频用；口型链只用第 1 条音频当驱动母带） */
  function collectInputs(n) {
    var audios = sharedMediaRefsOf(n, 'audio');
    return {
      /* 驱动母带 = 公共音频第 1 条（可为 node:<id> 引用，后端按源节点当前素材解析） */
      audio: audios[0] || '',
      images: sharedRefsOf(n),
      videos: sharedMediaRefsOf(n, 'video'),
      audios: audios
    };
  }
  lf.collectInputs = collectInputs;

  /* 导演稿 → 请求体（canvas-longform 与 canvas-longform-director 共用这一份）：
     cut_points = 段边界（首段起点 0、末段终点母带长，只发中间刀）；
     segment_overrides = 段级提示词/种子/参考图覆盖（images=null 跟随上游共享图）。 */
  function draftCuts(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    if (segs.length > 1) {
      return segs.slice(0, -1).map(function (s) { return Math.round(Number(s.end) * 1000) / 1000; });
    }
    if (n.cutMode === 'cuts' && Array.isArray(n.cutPoints)) {
      return n.cutPoints.map(function (x) { return Math.round(Number(x) * 1000) / 1000; })
        .filter(function (x) { return isFinite(x) && x > 0; }).sort(function (a, b) { return a - b; });
    }
    return [];
  }
  function draftOverrides(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    return segs.map(function (s, i) {
      var out = { index: Number(s.index || i + 1),
                  seed: (s.seed == null || s.seed === '') ? -1 : Number(s.seed),
                  images: (Array.isArray(s.images) && s.images.length) ? s.images.slice() : null,
                  anchor: i === 0 ? false : (s.anchor !== false) };
      /* 段词为空且用户没动过 = 沿用（旧 job 的 segment_prompts / 统一词）：不发空串，
         否则 PATCH 会把服务端逐段词清掉；用户显式清空时 _promptTouched 为 true 才带空串。 */
      if (s.segmentId) out.segmentId = String(s.segmentId);
      if (s.shotLabel != null && s.shotLabel !== '') out.shotLabel = String(s.shotLabel);
      if (s.refMode) out.ref_mode = String(s.refMode);
      if (s.seamNote != null) out.seam_note = String(s.seamNote);
      if (String(s.prompt == null ? '' : s.prompt).length || s._promptTouched) {
        out.prompt = String(s.prompt == null ? '' : s.prompt);
      }
      /* 段台词/对白音频绑定随导演稿同步：后期字幕时间轴与对白轨靠这两项，
         不带的话服务端 job 段里永远没有 dialogue/audio_ref。 */
      if (s.dialogue != null && String(s.dialogue).length) out.dialogue = s.dialogue;
      var ar = s.audio_ref || s.audioRef;
      if (ar) out.audio_ref = ar;
      return out;
    });
  }
  lf.draftCuts = draftCuts;
  lf.draftOverrides = draftOverrides;
  /* 完整分段稿（带稳定 segmentId）：首次按范围执行时随创建请求一起提交，
     后端据此建包含全部分段的父 job，只执行选中段。 */
  function draftSegments(n) {
    ensureSegIds(n);
    var segs = Array.isArray(n.segments) ? n.segments : [];
    return segs.map(function (s, i) {
      return {
        segmentId: String(s.segmentId), shotLabel: String(s.shotLabel || (s.index || i + 1)),
        start: Number(s.start), end: Number(s.end),
        prompt: String(s.prompt == null ? '' : s.prompt),
        images: (Array.isArray(s.images) && s.images.length) ? s.images.slice() : null,
        seed: (s.seed == null || s.seed === '') ? -1 : Number(s.seed),
        anchor: i === 0 ? false : (s.anchor !== false),
        seam_note: String(s.seamNote || ''),
        ref_mode: (s.refMode === 'custom' || s.refMode === 'none') ? s.refMode : 'inherit',
        dialogue: s.dialogue != null ? s.dialogue : '',
        audio_ref: s.audio_ref || s.audioRef || '',
        edit_locked: !!(s && s.editLocked === true)
      };
    });
  }
  lf.draftSegments = draftSegments;

  /* ---- 任务不在本机（导入/复制的画布带着原机器的 jobId）--------------------------
   * 导入链保留节点结构（AGENTS R9），但 longform 的 jobId 指向原机器 data/longform/<id>.json，
   * 本机没有这个文件。只停轮询不够（12-24）：生成/重烧/续跑仍拿死 jobId 打 /run、PATCH，
   * 永远 400「找不到长视频任务」（2026-12-26 云端导入画布点「重烧」实测）。
   * 口径：isMissingJobError 认出错 → forgetJob 摘掉失效绑定（导演稿/分镜/已成片照常展示）
   * → 该动作按节点上的导演稿新建任务（submitJob 带完整段表 + run_scope，稳定段 ID 不变）。 */
  function isMissingJobError(e) {
    var m = String((e && e.message) || e || '');
    return m.indexOf('找不到长视频任务') >= 0;
  }
  function forgetJob(n) {
    if (!n) return false;
    var had = !!(n.jobId || n.jobStatus || n.jobError || n._jobMissing || n._lfRunScope);
    n.jobId = '';
    n.jobStatus = '';
    n.jobError = '';
    n._lfRunScope = null;
    n._jobMissing = true;
    delete n._lfRecoverJob;
    if (had) {
      saveSoon();
      try {
        document.dispatchEvent(new CustomEvent('lfd:job', { detail: { nodeId: n.id, job: {} } }));
      } catch (e) { /* 老浏览器无 CustomEvent 构造：下一次重画兜底 */ }
    }
    return had;
  }
  /* 长视频写接口统一走 jsonOpts：失败保留 status / detail（postJson 会把 409 的对象 detail
     丢成 "[object Object]"；按范围执行缺锚点前置的 409 就靠 detail.missing_dependencies 进确认条）。 */
  function jobPost(path, body) {
    var T = window.TingyinAPI;
    if (T && typeof T.jsonOpts === 'function') {
      return T.jsonOpts(path, { method: body === undefined ? 'GET' : 'POST', body: body });
    }
    return api(path, body, body === undefined ? 'GET' : 'POST');
  }
  function shapeJobError(e) {
    var det = e && e.detail;
    if (det && typeof det === 'object') {
      if (Array.isArray(det.missing_dependencies)) e.missingDependencies = det.missing_dependencies.slice();
      if (Array.isArray(det.preflight_blockers)) e.preflight_blockers = det.preflight_blockers.slice();
      if (Array.isArray(det.quality_warnings)) e.quality_warnings = det.quality_warnings.slice();
    }
    return e;
  }
  lf.isMissingJobError = isMissingJobError;
  lf.forgetJob = forgetJob;
  lf.jobPost = jobPost;

  function submitJob(n, opts) {
    opts = opts || {};
    ensureSegIds(n);
    var scope = opts.scope || null;
    var inputs = collectInputs(n);
    var rec = recipeOf(n.recipeId, n);
    /* 无 recipeId 的节点按素材推导后落盘，下次不再靠推导（推导口径见 deriveRecipeId） */
    if (!n.recipeId && rec.id) n.recipeId = String(rec.id);
    var drive = rec.audio_required !== false && (!rec.audio_mode || rec.audio_mode === 'drive');
    /* 总时长兜底：节点值 → 配方值 → 15s，绝不传 0（后端/AI 分段都按 0 会排不出段） */
    var totalSeconds = Number(n.totalSeconds || rec.total_seconds || 15);
    if (!drive && !(Number(n.totalSeconds) > 0)) n.totalSeconds = totalSeconds;
    if (drive && !inputs.audio) {
      toast('数字人对口型需要一条完整歌曲：先接一条音频（≥10s）', true);
      return Promise.reject(new Error('no audio'));
    }
    var st = stateOf();
    var body = {
      title: (n.name || '长视频').slice(0, 60),
      canvas_id: st && st.canvas ? st.canvas.id : (window.CANVAS_ID || ''),
      node_id: n.id,
      channel_id: (h3() && h3().channelOf ? h3().channelOf(n) : '') || '',
      recipe_id: n.recipeId || '',
      prompt: (h3() && h3().promptOf ? h3().promptOf(n) : n.prompt) || '',
      target_seconds: Number(n.targetSeconds || rec.target_seconds || 12),
      total_seconds: totalSeconds,
      aspect_ratio: n.aspectRatio || rec.aspect_ratio || '',
      megapixels: Number(n.megapixels || rec.megapixels || 0.7),
      continuity_enabled: n.continuityEnabled !== false,
      ai_continuity: n.aiContinuity === true,
      audio: drive ? { url: inputs.audio } : {},
      images: inputs.images.map(function (u) { return { url: u }; }),
      /* 多参生视频：参考视频/音色参考音频随每段送（口型链模板没有这些槽，不发） */
      videos: drive ? [] : inputs.videos.map(function (u) { return { url: u }; }),
      audios: drive ? [] : inputs.audios.map(function (u) { return { url: u }; }),
      cut_points: draftCuts(n),
      segment_overrides: draftOverrides(n),
      /* 后期设置随建 job 落盘（BGM/字幕烧入/原声策略，合并时服务端按 job.post 合成） */
      post: postOf(n)
    };
    /* 额外 LoRA（整条长视频共用）：节点上选的那几条随建 job 落盘，段提交时逐段注入 */
    var loraPick = window.__loraPicker;
    body.loras = (loraPick && typeof loraPick.lorasOf === 'function')
      ? loraPick.lorasOf(n) : (Array.isArray(n.loras) ? n.loras : []);
    var isWholeRecipe = String(rec.orchestration || '') === 'whole';
    if (scope && !isWholeRecipe) {
      /* 按范围首次执行：带完整分段稿（稳定 ID）+ run_scope（整曲模式不发 run_scope） */
      body.segments = draftSegments(n);
      body.run_scope = {
        mode: 'selected',
        segment_ids: (scope.segment_ids || []).map(String),
        include_dependencies: !!scope.include_dependencies,
        merge_when_ready: !!scope.merge_when_ready,
        request_id: String(scope.request_id || ('req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)))
      };
    }
    if (n.firstWorkflow) {
      body.first_workflow = n.firstWorkflow;
      body.continuation_workflows = n.continuationWorkflow ? [n.continuationWorkflow] : [];
    }
    return jobPost('/api/longform/jobs', body).then(function (d) {
      var job = d.job || {};
      n.jobId = job.id;
      n.jobStatus = job.status || 'queued';
      n._jobMissing = false;
      /* 导演稿留存在节点里（规划好的段不因提交丢失）；运行态由 applyJob 回填 */
      if (typeof applyJob === 'function' && job.segments) applyJob(n, job);
      toast(scope ? ('已按范围提交：' + (job.run_scope && job.run_scope.targets || []).length + ' 段') : '长视频任务已提交（服务端编排，关页面不断）');
      saveSoon();
      poll(n.id);
      return job;
    }).catch(function (e) {
      shapeJobError(e);
      toast('长视频提交失败：' + e.message, true);
      throw e;
    });
  }
  lf.submitJob = submitJob;

  /* 对已有 job 按稳定段 ID 执行（POST /run）；409 带缺依赖列表时抛出 missingDependencies。
     首次没有 job → 走 submitJob(n,{scope})（带完整分段稿）。 */
  function runScope(n, scope) {
    ensureSegIds(n);
    scope = scope || {};
    var payload = {
      mode: scope.mode || 'selected',
      segment_ids: (scope.segment_ids || []).map(String),
      include_dependencies: !!scope.include_dependencies,
      merge_when_ready: !!scope.merge_when_ready,
      request_id: String(scope.request_id || ('req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)))
    };
    if (!n.jobId || n._jobMissing) return submitJob(n, { scope: payload });
    return fetch('/api/longform/jobs/' + n.jobId + '/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_scope: payload })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 409 && data && data.detail && typeof data.detail === 'object') {
          var err = new Error(data.detail.message || '缺前置依赖');
          err.missingDependencies = data.detail.missing_dependencies || [];
          err.status = 409;
          err.detail = data.detail;
          throw err;
        }
        if (!res.ok) {
          var det = data && data.detail;
          var e2 = new Error((det && (det.message || det)) || ('HTTP ' + res.status));
          if (isMissingJobError(e2)) {
            /* 原 job 只存在于别的机器（导入画布 / 任务文件被清）：摘掉死绑定，
               按节点上的导演稿新建任务，同一范围继续执行 */
            forgetJob(n);
            return submitJob(n, { scope: payload });
          }
          throw e2;
        }
        var job = (data && data.job) || {};
        applyJob(n, job);
        saveSoon();
        poll(n.id);
        return job;
      });
    });
  }
  lf.runScope = runScope;

  function resumeJob(n) {
    if (!n.jobId) return Promise.resolve();
    if (window.__lfd && window.__lfd.syncAndRun) return window.__lfd.syncAndRun(n);
    return api('/api/longform/jobs/' + n.jobId + '/resume', {}).then(function (d) {
      n.jobStatus = (d.job && d.job.status) || 'queued';
      toast('续跑已启动');
      saveSoon();
      poll(n.id);
    }).catch(function (e) { toast('续跑失败：' + e.message, true); });
  }

  function cancelJob(n) {
    if (!n.jobId) return Promise.resolve();
    return api('/api/longform/jobs/' + n.jobId + '/cancel', {}).then(function () {
      toast('已请求取消');
    }).catch(function (e) { toast('取消失败：' + e.message, true); });
  }

  var polling = {};   /* nodeId -> true */

  /* 单段运行态回填：服务端 segments 是运行账目（index/start/end/status/produced_seconds/
     video_file/error/history…）；导演稿（prompt/images/seed）以节点本地为准，不覆盖。 */
  /* 稳定段身份：创建一次持久化；不用序号/镜号/起止秒当外键（导演台与后端同口径）。 */
  function newSegId() {
    var h = '';
    try { if (window.crypto && crypto.getRandomValues) {
      var a = new Uint8Array(6); crypto.getRandomValues(a);
      for (var i = 0; i < a.length; i++) h += ('0' + a[i].toString(16)).slice(-2);
    } } catch (e) { h = ''; }
    if (!h) h = Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-4);
    return 'seg_' + h.slice(0, 12);
  }
  function ensureSegIds(n) {
    if (!n || !Array.isArray(n.segments)) return false;
    var touched = ensureShotOrder(n);
    var seen = Object.create(null);
    n.segments.forEach(function (s, i) {
      if (!s) return;
      var sid = String(s.segmentId || '').trim();
      if (!sid || seen[sid]) {
        sid = newSegId();
        s.segmentId = sid;
        touched = true;
      }
      seen[sid] = true;
      if (s.shotLabel == null || s.shotLabel === '') { s.shotLabel = String(s.index || i + 1); touched = true; }
    });
    return touched;
  }
  function mergeSegmentRuntime(old, s, i) {
    old = old || {};
    var idx = Number(s.index || old.index || (i + 1));
    var start = Number(s.start), end = Number(s.end);
    var base = (old && typeof old === 'object') ? old : {};
    return {
      index: idx, start: start, end: end,
      segmentId: (s && s.segmentId) || base.segmentId || newSegId(),
      shotLabel: (s && s.shotLabel != null && s.shotLabel !== '') ? String(s.shotLabel)
        : (base.shotLabel != null && base.shotLabel !== '' ? String(base.shotLabel) : String(idx)),
      duration: Number(s.duration != null ? s.duration : (end - start)),
      prompt: old && typeof old.prompt === 'string' ? old.prompt : '',
      images: old && ('images' in old) ? old.images : (Array.isArray(s.images) ? s.images : null),
      seed: old && old.seed != null && old.seed !== '' ? Number(old.seed)
        : (s.seed != null ? Number(s.seed) : -1),
      anchor: idx <= 1 ? false : (old && typeof old.anchor === 'boolean' ? old.anchor : (s.anchor !== false)),
      status: s.status || 'pending',
      stale: !!s.stale,
      anchorSrc: s.anchor_src || '',
      produced: s.produced_seconds != null ? s.produced_seconds : null,
      videoFile: s.video_file || '',
      taskId: s.task_id || '',
      error: s.error || '',
      history: Array.isArray(s.history) ? s.history : [],
      /* 这一段实际跑的工作流（首段 WF-14 口型贴轨 / 续段 WF-16 口播接续…）：
         子视频节点靠它显示真实模板名，不能落到默认视频模板（错显「无损融合」）。 */
      workflow: (s && s.workflow) || (base && base.workflow) || '',
      /* 运行中段的采样预览/百分比（服务端 job_summary 只读补的 live；终态不带） */
      live: (s && s.live && typeof s.live === 'object') ? s.live : undefined,
      _custom: old._custom ? true : undefined,
      refMode: (old && old.refMode) || (s && s.ref_mode) || undefined,
      _promptTouched: old._promptTouched ? true : undefined,
      /* 对白与对白音频绑定（导演台「音频与后期」区展示/试听）：服务端段带了就用服务端的，
         没带保留本地稿，别在 applyJob 重建段对象时丢掉 */
      dialogue: (s && s.dialogue != null) ? String(s.dialogue) : String(base.dialogue || ''),
      audio_ref: (s && (s.audio_ref || s.audioRef)) || base.audio_ref || base.audioRef || '',
      refVideos: (s && (s.ref_videos || s.refVideos)) || base.refVideos || [],
      refAudios: (s && (s.ref_audios || s.refAudios)) || base.refAudios || [],
      seam: (s && s.seam) || base.seam || '',
      seamNote: base.seamNote != null ? base.seamNote : (s.seam_note || s.seamNote || ''),
      continuity: s.continuity || undefined,
      /* 质量校验（后端 segment.quality：{warnings:[...]} / 数组 / {ok:false}）：
         服务端带了就用服务端的（null = 已清）；没带时只给已成片段保留本地旧值，
         重跑中/待生成段清掉，避免拿上一版的警告吓人。导演台段卡徽标读它。 */
      quality: (s && ('quality' in s)) ? (s.quality || undefined)
        : (String(s.status || '') === 'succeeded' ? base.quality : undefined),
      /* AI质检 / 本段生成耗时（导演台段卡/版本记录读它）：口径同 quality——
         服务端带了用服务端的（null = 已清）；没带时只给已成片段保留本地旧值。 */
      ai_qc: (s && ('ai_qc' in s)) ? (s.ai_qc || undefined)
        : (String(s.status || '') === 'succeeded' ? base.ai_qc : undefined),
      gen_elapsed_s: (s && s.gen_elapsed_s != null) ? Number(s.gen_elapsed_s)
        : (String(s.status || '') === 'succeeded' ? base.gen_elapsed_s : undefined),
      editLocked: (s && typeof s.edit_locked === 'boolean') ? s.edit_locked : !!(base && base.editLocked === true)
    };
  }

  function failedWholeOnDraft(n, job) {
    return (job.status === 'failed' || job.status === 'cancelled') &&
      job.orchestration === 'whole' && !job.result &&
      n.recipeId && n.recipeId !== job.recipe_id && Array.isArray(n.segments) && n.segments.length > 0;
  }
  /* 历史元数据可回填，但不覆盖用户的模式选择和现有分段稿。 */
  function syncJobMeta(n) {
    if (!n || !n.jobId || n._lfJobMetaChecked || n._recipeTouched || n.firstWorkflow) return;
    n._lfJobMetaChecked = true;
    var jid = String(n.jobId);
    var req = window.TingyinAPI && window.TingyinAPI.getNoStore
      ? window.TingyinAPI.getNoStore('/api/longform/jobs/' + encodeURIComponent(jid))
      : api('/api/longform/jobs/' + encodeURIComponent(jid));
    req.then(function (data) {
      var job = data && data.job;
      if (!job || String(n.jobId || '') !== jid || n._recipeTouched || n.firstWorkflow) return;
      if (failedWholeOnDraft(n, job)) return;
      if (job.recipe_id && String(n.recipeId || '') !== String(job.recipe_id)) {
        n.recipeId = String(job.recipe_id);
        saveSoon();
        decorateCard();
        try { document.dispatchEvent(new CustomEvent('lfd:job', { detail: { nodeId: n.id, job: job } })); } catch (e) { }
      }
    }).catch(function () { /* 离线或旧 job 已删：静默跳过 */ });
  }
  lf.syncJobMeta = syncJobMeta;

  function applyJob(n, job) {
    // 分段稿不能被旧整曲任务的一段失败记录覆盖。真正同步稿件时再建立独立分段任务。
    if (failedWholeOnDraft(n, job)) {
      n._lfRecoverJob = job.id;
      n.jobStatus = 'staged';
      n.jobError = '';
      n._lfRunScope = null;
      delete n.jobTiming;
      delete n._audioDuration;
      return;
    }
    delete n._lfRecoverJob;
    n.jobStatus = job.status || '';
    if (job.audio_mode === 'drive' && Number((job.audio || {}).duration) > 0) n._audioDuration = Number(job.audio.duration);
    if (typeof job.edit_revision === 'number') {
      n.editRevision = job.edit_revision;
      n._lockApiSupported = true;
    }
    /* 历史画布节点 recipeId 曾错落 h3-song，但绑定 job 真值是 h3-multiref：未手动切换模式时按 job 回正 */
    if (job.recipe_id && !n._recipeTouched && !n.firstWorkflow &&
        String(n.recipeId || '') !== String(job.recipe_id)) {
      n.recipeId = String(job.recipe_id);
    }
    /* 生成耗时汇总（导演台头部/清单读 n.jobTiming）：后端带了才更新，
       没带保留旧值（字段容忍缺失）；显式 null 则清掉。 */
    if (job.timing && typeof job.timing === 'object') n.jobTiming = job.timing;
    else if ('timing' in job && job.timing == null) n.jobTiming = undefined;
    /* 后期回填：节点还没有 post 时用 job.post（换设备/认领旧 job 也能看到 BGM/字幕设置）；
       节点已有本地稿优先，不被轮询覆盖（改动走 POST /post 同步）。 */
    if (!n.post && job.post && typeof job.post === 'object') n.post = normalizePost(job.post);
    /* 本次执行范围（哪些段排队/在跑）：子卡「排队中」判断只读这个，不再把整列都当生成中 */
    var scRaw = job.run_scope && typeof job.run_scope === 'object' ? job.run_scope : null;
    n._lfRunScope = (scRaw && Array.isArray(scRaw.targets))
      ? { mode: String(scRaw.mode || ''), targets: scRaw.targets.map(String) } : null;
    var jsegs = Array.isArray(job.segments) ? job.segments : null;
    var local = Array.isArray(n.segments) ? n.segments : [];
    ensureSegIds(n);
    var jp = Array.isArray(job.segment_prompts) ? job.segment_prompts : [];
    var sameBounds = !!(jsegs && local.length === jsegs.length && jsegs.every(function (s, i) {
      return local[i] && Math.abs(Number(local[i].start) - Number(s.start)) < 1e-3 &&
        Math.abs(Number(local[i].end) - Number(s.end)) < 1e-3;
    }));
    /* 稳定段 ID 优先：重排后按 ID 对齐运行态，不落到新序号指向的段上 */
    var bySid = {};
    (jsegs || []).forEach(function (s) { if (s && s.segmentId) bySid[String(s.segmentId)] = s; });
    var idMatch = !!(jsegs && local.length && local.some(function (o) { return o && bySid[String(o.segmentId || '')]; }));
    if (jsegs) {
      if (local.length && idMatch && !sameBounds) {
        /* 按稳定 ID 对齐：本地顺序/草稿保留，运行态取同 ID 服务端段 */
        n._draftCuts = !local.every(function (old, i) {
          var s0 = bySid[String(old.segmentId || '')];
          return s0 && Math.abs(Number(old.start) - Number(s0.start)) < 1e-3 &&
            Math.abs(Number(old.end) - Number(s0.end)) < 1e-3;
        });
        n.segments = local.map(function (old, i) {
          var s = bySid[String(old.segmentId || '')];
          if (!s) {
            var keep0 = Object.assign({}, old);
            keep0.segmentId = old.segmentId || newSegId();
            keep0.index = Number(old.index || i + 1);
            keep0.live = undefined;
            if (keep0.status !== 'succeeded') keep0.status = 'pending';
            return keep0;
          }
          var m = mergeSegmentRuntime(old, s, i);
          m.segmentId = old.segmentId || m.segmentId;
          m.shotLabel = old.shotLabel || m.shotLabel;
          if (!m._promptTouched && !String(m.prompt || '').trim()) {
            var sp0 = String(s.prompt || '').trim() || String(jp[Number(s.index || i + 1) - 1] || '').trim();
            if (sp0) m.prompt = sp0;
          }
          return m;
        });
      } else if (local.length && !sameBounds) {
        /* 本地重排了分镜（还没同步）：保留本地导演稿结构，只按边界回填运行态；
           服务端旧段对不上的本地新段保持待生成，等「生成」时按当前分镜重排。 */
        n.segments = local.map(function (old, i) {
          var s = jsegs.find(function (x) {
            return Math.abs(Number(x.start) - Number(old.start)) < 1e-3 &&
              Math.abs(Number(x.end) - Number(old.end)) < 1e-3;
          });
          var keep;
          if (!s) {
            keep = Object.assign({}, old);
            keep.index = Number(old.index || i + 1);
            keep.live = undefined;
            if (keep.status !== 'succeeded') keep.status = 'pending';
          } else {
            keep = mergeSegmentRuntime(old, s, i);
          }
          /* 本地空词且用户没动过 → 用服务端逐段词（旧 job 的 segment_prompts）回填：
             重排后边界对不上时也要能看到每段真实在用的提示词。 */
          if (!keep._promptTouched && !String(keep.prompt || '').trim()) {
            var sp = (s && String(s.prompt || '').trim()) ||
              String(jp[Number(keep.index || i + 1) - 1] || '').trim();
            if (sp) keep.prompt = sp;
          }
          return keep;
        });
        n._draftCuts = true;
      } else {
        n._draftCuts = false;
        n.segments = jsegs.map(function (s, i) {
          var idx = Number(s.index || i + 1);
          var old = sameBounds ? local[i] : local.find(function (x) {
            return x && Math.abs(Number(x.start) - Number(s.start)) < 1e-3 &&
              Math.abs(Number(x.end) - Number(s.end)) < 1e-3;
          });
          var seg = mergeSegmentRuntime(old, s, i);
          /* 本地空词 + 服务端有逐段词（旧 job 的 segment_prompts）→ 导入节点稿：
             导演台要能看到真实在用的提示词，也方便用户直接改。用户点过的不动。 */
          if (!seg._promptTouched && !String(seg.prompt || '').trim()) {
            var sp = String(s.prompt || '').trim() || String(jp[idx - 1] || '').trim();
            if (sp) seg.prompt = sp;
          }
          return seg;
        });
      }
    }
    if (!local.length && Array.isArray(job.cut_points) && job.cut_points.length) {
      n.cutPoints = job.cut_points.map(function (x) { return Number(x); });
      n.cutMode = 'cuts';
    }
    if (!n.aspectRatio && job.aspect_ratio) n.aspectRatio = job.aspect_ratio;
    if (!n.megapixels && job.megapixels) n.megapixels = Number(job.megapixels);
    if (typeof n.aiContinuity !== 'boolean') n.aiContinuity = job.ai_continuity === true;
    if (typeof n.continuityEnabled !== 'boolean' && typeof job.continuity_enabled === 'boolean') {
      n.continuityEnabled = job.continuity_enabled;
    }
    if (job.result) {
      var wasDone = n.jobResult && n.jobResult.url === job.result.url;
      n.jobResult = job.result;
      if (!wasDone && job.result.url) {
        /* 成片挂进节点的版本池：卡片直接能播（基线 video 卡逻辑） */
        if (!Array.isArray(n.images)) n.images = [];
        var exists = n.images.some(function (i) { return i && i.url === job.result.url; });
        if (!exists) {
          n.images.push({ url: job.result.url, kind: 'video', name: '长片 ' +
            Number(job.result.video_seconds || 0).toFixed(1) + 's',
            origin: 'longform', ts: Date.now() });
        }
        n.finalUrl = job.result.url;
      }
    } else if (String(job.status) === 'staged' && !(job.run_scope && job.run_scope.targets)) {
      /* 旧整片 staged：清旧成片等重烧；范围执行的 staged（部分完成）保留上一版整片 */
      n.jobResult = null;
      n.finalUrl = '';
    }
    n.jobError = job.error || '';
    try {
      document.dispatchEvent(new CustomEvent('lfd:job', { detail: { nodeId: n.id, job: job } }));
    } catch (e) { /* 老浏览器无 CustomEvent 构造：轮询仍会靠 DOM 观察兜底 */ }
  }

  function poll(nodeId, quiet) {
    var n = nodeById(nodeId);
    if (!n || !n.jobId || polling[nodeId] || lf.off) return;
    polling[nodeId] = true;
    var fails = 0;
    var tick = function () {
      var cur = nodeById(nodeId);
      if (!cur || !cur.jobId || lf.off) { polling[nodeId] = false; return; }
      var jid = String(cur.jobId);
      var req = (window.TingyinAPI && window.TingyinAPI.getNoStore)
        ? window.TingyinAPI.getNoStore('/api/longform/jobs/' + encodeURIComponent(jid))
        : api('/api/longform/jobs/' + encodeURIComponent(jid));
      req.then(function (d) {
        fails = 0;
        var now = nodeById(nodeId);
        if (!now || lf.off) { polling[nodeId] = false; return; }
        if (String(now.jobId || '') !== jid) {   /* 轮询途中换了 job：让新 job 自己起轮询 */
          polling[nodeId] = false; poll(nodeId, quiet); return;
        }
        cur = now;
        var job = d.job || {};
        var doneBefore = (cur.segments || []).filter(function (s) { return s && s.status === 'succeeded'; }).length;
        var fp = function (n) {
          return JSON.stringify([n.jobStatus || '', n.jobError || '', n.finalUrl || '', n._lfRecoverJob || '',
            (n._lfRunScope && n._lfRunScope.targets ? n._lfRunScope.targets.join(',') : ''),
            n.jobTiming ? [n.jobTiming.total_elapsed_s, n.jobTiming.avg_segment_s,
              n.jobTiming.segments_done] : null,
            (n.segments || []).map(function (s) {
              return [s && s.status, s && s.produced, s && s.videoFile, s && s.error, s && s.taskId,
                s && s.gen_elapsed_s,
                s && s.ai_qc ? JSON.stringify(s.ai_qc).length + ':' +
                  JSON.stringify(s.ai_qc).slice(0, 120) : '',
                !!s && !!s.live, s && Array.isArray(s.history) ? s.history.length : 0,
                s && s.workflow || '',
                s && (typeof s.audio_ref === 'string' ? s.audio_ref : JSON.stringify(s.audio_ref || '')),
                s && String(s.dialogue || '').length,
                s && s.quality ? JSON.stringify(s.quality).length + ':' +
                  JSON.stringify(s.quality).slice(0, 80) : ''];
            })]);
        };
        var before = fp(cur);
        applyJob(cur, job);
        var after = fp(cur);
        var changed = before !== after;
        var doneAfter = (cur.segments || []).filter(function (s) { return s && s.status === 'succeeded'; }).length;
        var terminal = ['done', 'failed', 'cancelled', 'staged'].indexOf(String(job.status)) >= 0;
        if (changed) {
          if (doneAfter > doneBefore || terminal) flushSave();
          else saveSoon();
        }
        /* 只有真变了才重画：原来每 2 秒无条件 decorateCard() + h3().render()，整张画布
           跟着闪，导演台的 DOM 观察器也被带着空转（2026-12-20 修）。 */
        if (changed) {
          /* 面板开着且就是这个节点：账目区实时重画；
             先 render 再 decorate：子节点成片/提示词投影就地生效、叠加层落在新 DOM 上 */
          var st = stateOf();
          if (st && st.panelId === nodeId) ensurePanelBlock(cur);
          projectAllChildren();
          if (h3() && h3().render) h3().render();
          decorateCard();
        }
        /* 运行中段的采样预览逐拍刷（只刷子节点预览层，不重建整张画布） */
        if (!liveTimer) liveTick(); else paintChildLive(cur);
        if (terminal) {
          polling[nodeId] = false;
          if (!quiet) {
            if (job.status === 'done') toast('长视频完成：' +
              Number((job.result && job.result.video_seconds) || 0).toFixed(1) + 's 成片');
            else if (job.status === 'failed') toast('长视频失败：' + (job.error || '未知'), true);
          }
        } else {
          setTimeout(tick, 2000);
        }
      }).catch(function (err) {
        /* 网络/服务短暂抖动不能把轮询永久停掉：原来一次失败就 polling=false 再也不拉起，
           后台 job 早已 done，界面一直转圈到刷新（2026-12-21 实测）。退避重试到拿到终态；
           节点没了 / 关掉才真正停。
           但 404「找不到长视频任务」是终局：导入的画布包带着原机器的 jobId，
           本机没有这个 job，重试永远 404（2026-12-24 夸克素材包实测每 2~5s 一次）。
           摘掉死绑定（forgetJob）停轮询：分镜/成片照常展示，点生成/重烧按导演稿新建任务
           （只置 _jobMissing 不够：生成/重烧仍拿死 jobId 打接口 → 400，2026-12-26 云端实测）。 */
        var c = nodeById(nodeId);
        if (!c || !c.jobId || lf.off) { polling[nodeId] = false; return; }
        var msg = String((err && err.message) || err || '');
        if (msg.indexOf('找不到长视频任务') >= 0 || msg === 'HTTP 404') {
          polling[nodeId] = false;
          if (String(c.jobId || '') === jid) {
            forgetJob(c);
            projectAllChildren();
            if (h3() && h3().render) h3().render();
            decorateCard();
          }
          return;
        }
        fails += 1;
        setTimeout(tick, Math.min(5000, 1500 + fails * 500));
      });
    };
    tick();
  }
  /* watchdog：节点还挂着进行中的 job 但轮询丢了（抖动静默、休眠唤醒 / 切回标签页）就接回。
     导演台 / 画布 渲染与 focus / visibilitychange 都会调它，幂等（polling 里有就直接跳过）。 */
  function ensureActivePolls() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes) || lf.off) return;
    st.nodes.forEach(function (n) {
      if (!isParent(n) || !n.jobId || n._jobMissing || polling[n.id]) return;
      if (LF_ACTIVE.indexOf(String(n.jobStatus || '')) >= 0) poll(n.id, true);
    });
  }
  lf.ensurePolls = ensureActivePolls;

  /* 子视频节点运行态预览：父 job 里每段的任务号就是普通 gen 任务。
     前端自己直接轮询 /api/gen/tasks/<taskId>（和单镜视频同一份报文：pct /
     phase_label / preview 帧），不依赖 job_summary 是否已带 live、也不依赖
     服务进程是否已重启到新版；同一份数据既喂画布子卡 __cgp，也派发 lf:live
     给导演台铺预览。段任务终态即停，XHR 绕开 __cgp 的 fetch 包装，避免按
     snapshot.node_id 把进度层误铺到父长节点上。 */
  var RUN_LIVE = ['queued', 'submitting', 'running'];
  var taskLive = {};       /* taskId -> 任务报文（原样：status + progress） */
  var taskLiveXhr = {};    /* taskId -> true（在飞，防重） */
  var taskFailAt = {};     /* taskId -> 上次失败时间（失败后短退避） */
  var liveTimer = 0;
  var liveWatch = {};
  function taskLiveOf(tid) { return taskLive[String(tid || '')] || null; }
  function fetchTaskLive(tid) {
    if (!tid || taskLiveXhr[tid]) return;
    taskLiveXhr[tid] = true;
    var ok = function (data) {
      delete taskLiveXhr[tid];
      if (data && typeof data === 'object') { taskLive[tid] = data; delete taskFailAt[tid]; notifyLive(); }
      else taskFailAt[tid] = Date.now();
    };
    var fail = function () { delete taskLiveXhr[tid]; taskFailAt[tid] = Date.now(); };
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/gen/tasks/' + encodeURIComponent(tid) + '?_=' + Date.now(), true);
      xhr.timeout = 8000;
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) {
          try { ok(JSON.parse(xhr.responseText || 'null')); } catch (e) { fail(); }
        } else fail();
      };
      xhr.onerror = fail; xhr.ontimeout = fail;
      xhr.send();
    } catch (e) { fail(); }
  }
  /* 任务报文一到就立刻刷（不必等下一拍定时器）：画布子卡 + 导演台同步跟上 */
  function notifyLive() {
    var st = stateOf();
    if (st && Array.isArray(st.nodes)) {
      st.nodes.forEach(function (p) { if (isParent(p)) paintChildLive(p); });
    }
    try { document.dispatchEvent(new CustomEvent('lf:live')); } catch (e) { /* 导演台下一拍兜底 */ }
  }
  function liveTick() {
    var st = stateOf();
    var any = false;
    if (st && Array.isArray(st.nodes)) {
      st.nodes.forEach(function (p) {
        if (!isParent(p) || !Array.isArray(p.segments)) return;
        var running = false;
        p.segments.forEach(function (seg) {
          if (!seg || !seg.taskId) return;
          var sv = String(seg.status || '');
          if (sv !== 'running' && sv !== 'queued') return;
          running = true;
          var tid = String(seg.taskId);
          var row = taskLive[tid];
          if (row && RUN_LIVE.indexOf(String(row.status || '')) < 0) return;
          if (taskFailAt[tid] && Date.now() - taskFailAt[tid] < 6000) return;
          fetchTaskLive(tid);
        });
        if (running) any = true;
        paintChildLive(p);
      });
    }
    try { document.dispatchEvent(new CustomEvent('lf:live')); } catch (e) { /* 老浏览器：导演台下一拍兜底 */ }
    if (any) {
      if (!liveTimer) liveTimer = setInterval(liveTick, 1000);
    } else if (liveTimer) {
      clearInterval(liveTimer); liveTimer = 0;
    }
  }
  lf.taskLiveOf = taskLiveOf;
  lf.liveTick = liveTick;
  lf.ensureLiveTick = function () {
    if (!liveTimer) { liveTick(); if (!liveTimer) liveTimer = setInterval(liveTick, 1000); }
  };
  function paintChildLive(p) {
    if (!p || !Array.isArray(p.segments)) return;
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var cgp = window.__cgp;
    st.nodes.forEach(function (c) {
      if (!isChild(c) || String(c.lfChild.parentId) !== String(p.id)) return;
      var seg = findSeg(p, c.lfChild.segmentId);
      var tid = String((seg && seg.taskId) || '');
      var live = (tid && taskLive[tid]) || (seg && seg.live && typeof seg.live === 'object' ? seg.live : null);
      var segSt = String((seg && seg.status) || '');
      var lst = String((live && live.status) || segSt);
      var active = !!live && RUN_LIVE.indexOf(lst) >= 0 &&
        (segSt === 'running' || segSt === 'queued' || segSt === 'pending' || segSt === '');
      if (active) {
        var key = tid || ('s:' + segSt);
        if (liveWatch[c.id] !== key) {
          liveWatch[c.id] = key;
          if (cgp && cgp.watch) {
            try { cgp.watch(c.id, '第 ' + ((seg && seg.index) || '?') + ' 段', tid); } catch (e0) { /* 预览是装饰 */ }
          }
        }
        if (cgp && cgp.paint) {
          try { cgp.paint(c.id, live); } catch (e1) { /* 预览是装饰，出错不影响轮询 */ }
        }
        try { decorateChildCard(c); } catch (e1b) { /* 同步子卡底部实时百分比/阶段文案 */ }
      } else if (liveWatch[c.id] !== undefined) {
        delete liveWatch[c.id];
        if (cgp) {
          try { if (cgp.paint) cgp.paint(c.id, { status: 'done' }); } catch (e2) { /* 忽略 */ }
          try { if (cgp.done) cgp.done(c.id); } catch (e3) { /* 忽略 */ }
        }
        try { decorateChildCard(c); } catch (e3b) { /* 忽略 */ }
      }
    });
    /* 同步刷新父长视频卡的媒体区状态舞台与底部进度条，消除「底栏生成中但主画面仍写待生成视频」 */
    try {
      var pel = document.getElementById('n_' + p.id);
      if (pel) {
        var info = parentStageInfo(p);
        decorateParentStage(p, pel, info);
        var pErr = String(p.jobStatus || '') === 'failed' ? String(p.jobError || '') : '';
        var pfSig = [String(p.jobStatus || ''), info.done, info.total, info.overallPct, info.footSum,
          p.expanded ? 1 : 0, String(p.prompt || '').length, String(p.prompt || '').slice(0, 24),
          String(p.name || ''), mergeLabel(p), pErr.slice(0, 48)].join('|');
        var oldFoot = pel.querySelector('.lf-parent-foot');
        if (!oldFoot || oldFoot.dataset.sig !== pfSig) {
          if (oldFoot) oldFoot.remove();
          var host = document.createElement('div');
          host.innerHTML = parentFootHtml(p, pfSig, info);
          var cardEl = pel.querySelector('.h3-card') || pel;
          if (host.firstChild) cardEl.appendChild(host.firstChild);
        }
      }
    } catch (e4) { /* 装饰层出错不影响轮询 */ }
  }
  lf.paintChildLive = paintChildLive;

  /* 页面加载后：所有带 jobId 且非终态的节点自动接回轮询；再跟服务端 job 表
   * 对一次账——API 直提的 job、或节点上没记上 jobId 的，按 canvas_id+node_id
   * 找回（服务端 list_jobs 的 job_summary 本来就吐这两个字段）。 */
  var LF_ACTIVE = ['running', 'queued', 'cutting', 'analyzing', 'merging'];
  var LF_TERMINAL = ['done', 'failed', 'cancelled', 'staged'];
  lf.poll = poll;
  lf.isActiveStatus = function (s) { return LF_ACTIVE.indexOf(String(s || '')) >= 0; };
  lf.isLongform = isLongform;
  function adoptJob(n, job) {
    applyJob(n, job);
    n.jobId = job.id;
    n._jobMissing = false;
    if (LF_TERMINAL.indexOf(String(job.status)) < 0) poll(n.id);
    saveSoon();
  }
  function reconcileJobs() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var canvasId = String((st.canvas && st.canvas.id) || window.CANVAS_ID || '');
    window.TingyinAPI.getNoStore('/api/longform/jobs?limit=50').then(function (d) {
      var jobs = (d && d.jobs) || [];
      var claimed = {};   /* nodeId -> true：清单按更新时间倒序，最新一条赢 */
      jobs.forEach(function (job) {
        if (!job || !job.id || claimed[job.node_id]) return;
        if (String(job.canvas_id || '') !== canvasId) return;
        var n = st.nodes.find(function (x) {
          return isParent(x) && String(x.id) === String(job.node_id || '');
        });
        if (!n) return;
        if (String(n.jobId || '') !== String(job.id) && failedWholeOnDraft(n, job)) return;
        claimed[n.id] = true;
        if (String(n.jobId || '') === String(job.id)) return;  /* 已对上：poll 覆盖 */
        adoptJob(n, job);
      });
    }).catch(function () { /* 服务不在：节点侧 reattach 已覆盖，静默 */ });
  }
  function reattach() {
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    st.nodes.forEach(function (n) {
      /* 有 jobId 就拉一次对账（终态也拉：刷新后把段提示词/运行态/成片补齐到节点；
         本地重排的分镜由 applyJob 的本地稿优先保留，不会被旧 job 结构覆盖） */
      if (isParent(n) && n.jobId && !n._jobMissing) poll(n.id, true);
    });
    if (!liveTimer) liveTick();
    reconcileJobs();
  }

  /* ------------------------------------------------------------ run 按钮接管 */

  /* 子视频节点单独生成：只提交这一稳定段（走父 job 按范围编排），不是普通 runVideo。
     面板 #runBtn / Ctrl+Enter / dock 生成 / 卡片「生成」都汇到这一入口。 */
  var childBusy = {};
  lf.runChild = function (c) {
    if (!c || !isChild(c)) return;
    var p = nodeById(c.lfChild && c.lfChild.parentId);
    var seg = p ? findSeg(p, c.lfChild.segmentId) : null;
    if (!p || !seg) { toast('这个分镜段的父长视频或分镜已不在', true); return; }
    if (childBusy[c.id]) { toast('这一段正在提交…'); return; }
    if (String(p.jobStatus || '') === 'paused') {
      toast('任务已暂停：去导演台点「继续」，或取消任务后重新生成');
      poll(p.id);
      return;
    }
    if (p.jobId && LF_ACTIVE.indexOf(String(p.jobStatus)) >= 0) {
      toast('任务还在跑：' + (p.jobStatus || '') + '，等结束或先取消');
      poll(p.id);
      return;
    }
    if (seg.status === 'running' || seg.status === 'queued') { toast('这一段正在生成中…'); poll(p.id); return; }
    if (!(window.__lfd && typeof window.__lfd.runSegmentById === 'function')) {
      toast('长视频导演台未加载，刷新页面再试', true);
      return;
    }
    childBusy[c.id] = true;
    c._lfBusy = true;
    decorateCard();
    var done = function () {
      delete childBusy[c.id];
      if (c._lfBusy) c._lfBusy = false;
      decorateCard();
      if (p && p.jobId) poll(p.id, true);
      liveTick();
    };
    var out = window.__lfd.runSegmentById(p.id, c.lfChild.segmentId);
    if (out && typeof out.then === 'function') out.then(done, done); else done();
    return out;
  };

  /* ------------------------------------------------------------ 段版本切换 */

  function versionFileOfUrl(u) {
    u = String(u || '');
    var m = u.match(/\/assets\/output\/([^?#]+)/);
    if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } }
    return u.replace(/[?#].*$/, '').replace(/^.*[\\/]/, '');
  }
  lf.versionFileOfUrl = versionFileOfUrl;

  /* 选用某段的历史成片：只换服务端 job 里这一段当前版（不重烧、不动提示词），
     再拿回 job 快照回填父/子节点。父节点整片要重新合并才含所选版本。 */
  function switchSegVersion(p, seg, file) {
    if (!p || !seg) return Promise.reject(new Error('段已不在'));
    if (seg.editLocked === true) {
      toast('该分镜已锁定：可预览、复制，不可替换版本', true);
      return Promise.reject(new Error('locked'));
    }
    if (!p.jobId) {
      toast('这一段还没提交过任务，没有可切换的版本', true);
      return Promise.reject(new Error('no job'));
    }
    if (LF_ACTIVE.indexOf(String(p.jobStatus)) >= 0) {
      toast('任务进行中：等结束或先取消再切版本', true);
      poll(p.id);
      return Promise.reject(new Error('busy'));
    }
    var want = String(file || '').trim();
    if (!want) return Promise.reject(new Error('缺版本文件'));
    if (String(seg.videoFile || '') === want) return Promise.resolve(false);
    var sid = String(seg.segmentId || '');
    if (!sid) return Promise.reject(new Error('段缺少稳定 ID'));
    if (p._lfRecoverJob) return window.__lfd.ensureSegmentJob(p).then(function () {
      return switchSegVersion(p, p.segments.find(function (s) { return s.segmentId === sid; }), file);
    });
    return api('/api/longform/jobs/' + encodeURIComponent(p.jobId) + '/segments/' +
      encodeURIComponent(sid) + '/version', { video_file: want })
      .then(function (d) {
        var job = (d && d.job) || null;
        if (!job) return false;
        applyJob(p, job);
        projectAllChildren();
        saveSoon();
        decorateCard();
        var x = h3();
        if (x && x.render) x.render();
        var st = stateOf();
        var pc = st && st.panelId ? nodeById(st.panelId) : null;
        if (pc && isChild(pc) && String(pc.lfChild.parentId) === String(p.id) && x && x.renderPanel) {
          try { x.renderPanel(); } catch (e0) { /* 面板刷新是附加 */ }
        }
        return true;
      })
      .catch(function (e) {
        toast('切换版本失败：' + (e && e.message ? e.message : e), true);
        throw e;
      });
  }
  lf.switchSegVersion = switchSegVersion;

  /* 专用分镜锁定命令：有 jobId 以服务端确认为准（不支持/404 不伪装成功），无 jobId 落本地草稿 */
  function setSegmentLocks(p, segIds, locked) {
    if (!p || !Array.isArray(segIds) || !segIds.length) return Promise.reject(new Error('缺锁定目标'));
    if (LF_ACTIVE.indexOf(String(p.jobStatus)) >= 0) {
      toast('任务进行中：等结束或先取消再改锁', true);
      return Promise.reject(new Error('busy'));
    }
    var want = !!locked;
    var ids = segIds.map(String).filter(Boolean);
    if (!p.jobId) {
      var segs = Array.isArray(p.segments) ? p.segments : [];
      segs.forEach(function (s) {
        if (s && ids.indexOf(String(s.segmentId || '')) >= 0) s.editLocked = want;
      });
      saveSoon();
      decorateCard();
      return Promise.resolve({ local: true, locked: want });
    }
    if (p._lfRecoverJob) return window.__lfd.ensureSegmentJob(p).then(function () {
      return setSegmentLocks(p, ids, want);
    });
    var body = { segment_ids: ids, locked: want };
    if (typeof p.editRevision === 'number') body.expected_revision = p.editRevision;
    return jobPost('/api/longform/jobs/' + encodeURIComponent(p.jobId) + '/segment-locks', body)
      .then(function (d) {
        var job = (d && d.job) || null;
        if (!job) throw new Error('服务端未返回确认结果');
        applyJob(p, job);
        projectAllChildren();
        saveSoon();
        decorateCard();
        return job;
      })
      .catch(function (e) {
        var st = e && e.status;
        var det = e && e.detail && typeof e.detail === 'object' ? e.detail : null;
        if (st === 404 || st === 501) {
          toast('当前服务端不支持分镜锁定，未修改锁定状态', true);
        } else if (st === 409 && det && det.code === 'revision_conflict') {
          toast('导演稿已在别处变化，请刷新后再操作', true);
          poll(p.id);
        } else {
          toast('锁定操作失败：' + ((det && det.message) || (e && e.message) || e), true);
        }
        throw e;
      });
  }
  lf.setSegmentLocks = setSegmentLocks;

  function resultHasUrl(c, url) {
    var cs = childSegOf(c);
    var list = cs && Array.isArray(cs.results) ? cs.results : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].url || '') === String(url || '')) return true;
    }
    return false;
  }

  /* 基线的「设为最终输出」只改节点本地 segments[0].result，子节点投影下一拍就会
     覆盖回来；这里接管子节点的版本选用，落到服务端 job（刷新/合并都认这一版）。 */
  lf.useVersion = function (c, url) {
    if (!c || !isChild(c)) return false;
    var p = nodeById(c.lfChild && c.lfChild.parentId);
    var seg = p ? findSeg(p, c.lfChild.segmentId) : null;
    if (!p || !seg) { toast('源长视频或这段分镜已不在', true); return true; }
    var cs = childSegOf(c);
    var list = cs && Array.isArray(cs.results) ? cs.results : [];
    var hit = null;
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (r && String(r.url || '') === String(url || '')) { hit = r; break; }
    }
    var file = (hit && hit.historyFile) ? String(hit.historyFile) : versionFileOfUrl(url);
    if (!file) { toast('这一版找不到文件', true); return true; }
    if (String(seg.videoFile || '') === file) return true;
    switchSegVersion(p, seg, file).then(function (changed) {
      if (changed) toast('已选用这一版：本段成片已切换，整片请点「只合并成片」重新合并');
    }).catch(function () { /* 错误已提示 */ });
    return true;
  };

  document.addEventListener('click', function (ev) {
    if (lf.off) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    var b1 = t.closest('[data-ver-set]');
    var b2 = b1 ? null : t.closest('[data-cmp-set]');
    if (!b1 && !b2) return;
    var url = b1 ? b1.getAttribute('data-ver-set') : b2.getAttribute('data-cmp-set');
    var st = stateOf();
    if (!st || !Array.isArray(st.nodes)) return;
    var n = st.panelId ? nodeById(st.panelId) : null;
    if (!n || !isChild(n) || !resultHasUrl(n, url)) {
      n = st.nodes.find(function (x) { return isChild(x) && resultHasUrl(x, url); }) || null;
    }
    if (!n) return;
    ev.preventDefault();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    ev.stopPropagation();
    lf.useVersion(n, url);
  }, true);

  /* 基线 runCurrent 对 type=longform 调 __longform.run(n)——这里就是那个入口。
   * job 在跑时按钮视为「查看进度」，不再重复提交。 */
  lf.run = function (n) {
    if (!n) return;
    if (isChild(n)) return lf.runChild(n);
    if (!isLongform(n)) return;
    if (n.jobId && LF_ACTIVE.indexOf(String(n.jobStatus)) >= 0) {
      toast('任务还在跑：' + (n.jobStatus || '') + '，面板里可取消');
      poll(n.id);
      return;
    }
    /* 已有 job：先同步导演稿再续跑（导演台脚本负责 PATCH → resume/提示） */
    if (n.jobId && window.__lfd && typeof window.__lfd.syncAndRun === 'function') {
      window.__lfd.syncAndRun(n);
      return;
    }
    /* 没有可用的本机 job 但节点上已有导演稿（导入画布的原 job 不在了 / 新排好的分镜）：
       走导演台生成入口（清单门控 → 带完整段表 + run_scope 新建任务，稳定段 ID 不重排） */
    if (!n.jobId && window.__lfd && typeof window.__lfd.runPrimary === 'function' && (n.segments || []).length) {
      window.__lfd.runPrimary(n);
      return;
    }
    submitJob(n).then(function () {
      var st2 = stateOf();
      if (st2 && st2.panelId === n.id) ensurePanelBlock(n);
      decorateCard();
      if (h3() && h3().render) h3().render();
    });
  };

  /* 面板重绘后补账目区（renderPanel 是基线内部函数，这里挂 DOM 钩子） */
  var panelObserver = null;
  function watchPanel() {
    var panel = document.getElementById('panel');
    if (!panel || panelObserver) return;
    panelObserver = new MutationObserver(function () {
      if (lf.off) return;
      var st = stateOf();
      var n = st && st.panelId ? nodeById(st.panelId) : null;
      if (isLongform(n)) {
        var host = document.getElementById('lfPanelBlock');
        /* 只有内容真的缺/变才重建，避免打断输入焦点 */
        if (!host) ensurePanelBlock(n);
      } else {
        removePanelBlock();
      }
    });
    panelObserver.observe(panel, { childList: true, subtree: true });
  }

  /* ------------------------------------------------------------ 创建对话框
   * 2026-12-22 用户：创建长视频节点时增加提示词输入 + 是否 AI 辅助
   * （可选开关）；没配置 AI 时给快速配置入口，配完能回到创建流程。
   * 入口：双击新建菜单注入「长视频」一项（基线入口 2026-12-13 隐藏，
   * 这里在补丁层加回，不动基线）。AI 开 = 扩写整片提示词 + 拆逐段
   * 提示词存节点 segmentPrompts；关 = 原样使用。未配置不阻断手动创建。 */
  var createDlg = null, createAt = null, aiState = null, aiPoll = null, createMaterials = [];
  var createUndoKey = '', createAiBusy = false;

  function worldAt(clientX, clientY) {
    var st = stateOf();
    var world = document.getElementById('world');
    var s = (st && st.view && st.view.s) || 1;
    var left = 0, top = 0;
    if (world) { var r = world.getBoundingClientRect(); left = r.left; top = r.top; }
    return { x: (clientX - left) / s, y: (clientY - top) / s };
  }

  function refreshAiState() {
    return window.TingyinAPI.getNoStore('/api/longform/ai-status')
      .then(function (d) { aiState = d || { configured: false }; })
      .catch(function () { aiState = { configured: false }; })
      .then(function () { paintAiRow(); return aiState; });
  }

  function aiModelList() {
    var rows = aiState && Array.isArray(aiState.models) ? aiState.models : [];
    if (rows.length) return rows;
    if (aiState && aiState.configured && aiState.model) {
      return [{
        provider: String(aiState.provider || ''),
        model: String(aiState.model || ''),
        label: String(aiState.agent_name || 'AI 助手') + ' · ' + String(aiState.model || '')
      }];
    }
    return [];
  }
  function pickedCreateAiModel() {
    var list = aiModelList();
    if (!list.length) return { provider: '', model: '', label: '' };
    var sel = createDlg && createDlg.querySelector('#lfAiModel');
    var val = sel && sel.value ? String(sel.value) : '';
    if (!val) {
      try { val = localStorage.getItem('cpa.model') || ''; } catch (e) { val = ''; }
    }
    for (var i = 0; i < list.length; i++) {
      var key = String(list[i].provider || '') + '/' + String(list[i].model || '');
      if (key === val) return list[i];
    }
    return list[0];
  }
  function savePickedAiModel(provider, model) {
    if (!provider || !model) return;
    if (window.__lfux && typeof window.__lfux.saveAiModel === 'function') {
      window.__lfux.saveAiModel(provider, model);
    } else {
      try { localStorage.setItem('cpa.model', String(provider) + '/' + String(model)); } catch (e) { }
    }
  }

  function createDialogRefs() {
    var refs = { images: [], videos: [], audios: [] };
    createMaterials.forEach(function (m) {
      if (!m || !m.url) return;
      if (m.kind === 'video') refs.videos.push(String(m.url));
      else if (m.kind === 'audio') refs.audios.push(String(m.url));
      else refs.images.push(String(m.url));
    });
    return refs;
  }

  function paintCreateAiButtons() {
    if (!createDlg) return;
    var ok = !!(aiState && aiState.configured);
    var U = window.__lfux;
    var canUndo = !!(U && U.hasUndo && createUndoKey && U.hasUndo(createUndoKey));
    var undoBtn = createDlg.querySelector('#lfCreateAiUndo');
    if (undoBtn) {
      undoBtn.hidden = !canUndo;
      undoBtn.disabled = createAiBusy;
    }
    var quickTop = createDlg.querySelector('#lfAiQuickTop');
    if (quickTop) quickTop.hidden = ok;
    createDlg.querySelectorAll('[data-lf-prompt-ai]').forEach(function (b) {
      if (b.getAttribute('data-lf-prompt-ai') === 'undo') return;
      b.disabled = createAiBusy || !ok;
      if (!ok) b.title = '请先配置 AI 助手大模型';
    });
  }

  function runCreatePromptAi(act, btn) {
    if (!createDlg || createAiBusy) return;
    var ta = createDlg.querySelector('#lfCreatePrompt');
    var U = window.__lfux;
    if (!ta) return;
    if (act === 'undo') {
      var prev = U && U.popUndo && createUndoKey ? U.popUndo(createUndoKey) : null;
      if (prev != null) {
        ta.value = prev;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        toast('已撤回上次 AI 改写');
      }
      paintCreateAiButtons();
      return;
    }
    if (!(aiState && aiState.configured)) {
      toast('还没有配置 AI 助手，请先点击「配置 AI」', true);
      return;
    }
    var pick = pickedCreateAiModel();
    if (!pick || !pick.provider || !pick.model) {
      toast('请先选择一个 AI 大模型', true);
      return;
    }
    savePickedAiModel(pick.provider, pick.model);
    if (!U || typeof U.runAiPrompt !== 'function') {
      toast('AI 辅助组件未加载', true);
      return;
    }
    var totalEl = createDlg.querySelector('#lfCreateTotal');
    var secs = Math.max(5, Math.min(600, Math.round(Number(totalEl && totalEl.value) || 20)));
    var origLabel = btn ? btn.textContent : '';
    createAiBusy = true;
    if (btn) btn.textContent = '…';
    paintCreateAiButtons();
    U.runAiPrompt({
      ta: ta,
      act: act,
      undoKey: createUndoKey,
      refs: createDialogRefs(),
      seconds: secs,
      aspect: '16:9',
      provider: pick.provider,
      model: pick.model
    }).catch(function (e) {
      toast('AI 改写失败：' + ((e && e.message) || e), true);
    }).then(function () {
      createAiBusy = false;
      if (btn) btn.textContent = origLabel;
      paintCreateAiButtons();
      syncCreateRecipeUI(false);
    });
  }

  function paintAiRow() {
    if (!createDlg) return;
    var toggle = createDlg.querySelector('#lfAiToggle');
    var note = createDlg.querySelector('#lfAiNote');
    var quick = createDlg.querySelector('#lfAiQuick');
    var createBtn = createDlg.querySelector('#lfCreateBtn');
    var modelRow = createDlg.querySelector('#lfAiModelRow');
    var modelSel = createDlg.querySelector('#lfAiModel');
    if (!toggle || !note) return;
    var ok = !!(aiState && aiState.configured);
    toggle.disabled = !ok;
    if (!ok) toggle.checked = false;
    if (quick) quick.hidden = ok;
    var list = ok ? aiModelList() : [];
    if (modelRow && modelSel) {
      /* AI 提示词辅助与 AI 自动分段共用此 LLM：只要配置了 AI 就始终展示可选，不再等勾选自动分段才露出来 */
      modelRow.hidden = !list.length;
      if (list.length) {
        var cur = pickedCreateAiModel();
        var curKey = String(cur.provider || '') + '/' + String(cur.model || '');
        modelSel.innerHTML = list.map(function (m) {
          var k = String(m.provider || '') + '/' + String(m.model || '');
          var lbl = String(m.label || (m.provider + ' · ' + m.model));
          return '<option value="' + esc(k) + '"' + (k === curKey ? ' selected' : '') + '>' +
            esc(lbl) + '</option>';
        }).join('');
        modelSel.disabled = createAiBusy;
      }
    }
    paintCreateAiButtons();
    var picked = ok ? pickedCreateAiModel() : null;
    var modelLbl = picked && picked.label ? picked.label : ((aiState.agent_name || 'AI 助手') + ' · ' + (aiState.model || ''));
    note.textContent = ok
      ? (toggle.checked
        ? '当前 LLM：' + modelLbl + '（创建后按最少段数自动保真分镜）'
        : '当前 LLM：' + modelLbl + '（上方可直接 AI 扩写/适配/润色；不勾选则按预排段数创建，进导演台可随时「一键分镜」）')
      : '还没有配置 AI 助手，AI 提示词辅助与自动分段暂不可用；可先快速配置，或直接手动创建。';
    note.className = 'lf-ai-note' + (ok && toggle.checked ? ' lf-ok' : '');
    if (createBtn && !createBtn.disabled) {
      createBtn.textContent = toggle.checked ? '创建并 AI 自动分段' : '创建长视频节点';
    }
  }

  var createMatPickerOpen = false, createMatDragIdx = -1, createMatUploading = 0;
  var createMatAudio = null, createMatAudioUrl = '', createMatPreviewEl = null;

  function stopCreateAudio() {
    if (createMatAudio) { try { createMatAudio.pause(); } catch (e) { } createMatAudio = null; }
    createMatAudioUrl = '';
  }
  function closeCreatePreview() {
    if (createMatPreviewEl) { createMatPreviewEl.remove(); createMatPreviewEl = null; }
  }
  function closeCreateDialog() {
    if (aiPoll) { clearInterval(aiPoll); aiPoll = null; }
    stopCreateAudio();
    closeCreatePreview();
    createMatPickerOpen = false;
    createMatDragIdx = -1;
    if (createDlg) { createDlg.remove(); createDlg = null; }
  }

  function matThumbUrl(url) {
    url = String(url || '');
    if (!url) return '';
    try { return '/api/media-preview?url=' + encodeURIComponent(url) + '&w=220'; }
    catch (e) { return url; }
  }
  function createMatName(m) {
    if (!m) return '素材';
    if (m.name) return String(m.name);
    if (m.label) return String(m.label).replace(/^(图|视频|音频|素材)「|」$/g, '');
    return String(m.id || m.url || '素材').split('/').pop().split('?')[0];
  }
  function createMatSlotTags() {
    var seq = { image: 0, video: 0, audio: 0 };
    var pfx = { image: 'P', video: 'V', audio: 'A' };
    return createMaterials.map(function (m) {
      var k = (m && seq[m.kind] != null) ? m.kind : 'image';
      seq[k] += 1;
      return (pfx[k] || 'M') + seq[k];
    });
  }
  function canvasCandidateNodes() {
    var st = stateOf();
    var nodes = (st && Array.isArray(st.nodes)) ? st.nodes : [];
    var out = [];
    nodes.forEach(function (nd) {
      if (!nd || isLongform(nd) || isChild(nd)) return;
      var info = detectMaterialInfo(nd);
      if (!info.url || !info.kind) return;
      out.push({
        id: String(nd.id),
        kind: info.kind,
        url: info.url,
        name: String(nd.name || nd.title || nd.id).slice(0, 22)
      });
    });
    return out;
  }
  function createMatsBoxHtml() {
    var kinds = createMaterialKinds();
    var tags = createMatSlotTags();
    var parts = [];
    if (kinds.image) parts.push(kinds.image + ' 图');
    if (kinds.video) parts.push(kinds.video + ' 视频');
    if (kinds.audio) parts.push(kinds.audio + ' 音频');
    var sum = createMaterials.length
      ? ('已选 ' + createMaterials.length + ' 个（' + parts.join(' · ') + '）· 拖拽或点箭头可调顺序')
      : '可选：直接上传或从画布挑素材，也支持把文件拖到这里';
    var upTxt = createMatUploading > 0
      ? '<span class="lf-mat-up">正在上传 ' + createMatUploading + ' 个文件…</span>' : '';
    var cards = createMaterials.length
      ? '<div class="lf-mat-strip">' + createMaterials.map(function (m, i) {
          var tag = tags[i];
          var nm = createMatName(m);
          var isAud = m.kind === 'audio', isVid = m.kind === 'video';
          var playing = isAud && createMatAudioUrl && createMatAudioUrl === m.url;
          var audDur = isAud && typeof createAudioDurCache[m.url] === 'number' && createAudioDurCache[m.url] > 0
            ? createAudioDurCache[m.url] : 0;
          var media = isAud
            ? '<div class="lf-mat-aud' + (playing ? ' playing' : '') + '"><span>♪</span><em>' +
              (playing ? '试听中' : (audDur ? fmtCreateAudioSec(audDur) : '音频')) + '</em></div>'
            : (m.url
              ? '<img src="' + esc(matThumbUrl(m.url)) + '" alt="" draggable="false">' +
                (isVid ? '<span class="lf-mat-play">▶</span>' : '')
              : '<span class="lf-mat-ph">' + (isVid ? '▶' : '🖼') + '</span>');
          return '<div class="lf-mat-card" draggable="true" data-lf-mat-idx="' + i + '">' +
            '<div class="lf-mat-thumb" data-lf-mat="preview" data-idx="' + i + '" title="' +
              esc(isAud ? (playing ? '点击暂停试听' : '点击试听音频') : '点击查看效果预览') + '">' +
              media +
              '<span class="lf-mat-tag ' + esc(m.kind) + '">' + esc(tag) + '</span>' +
              (m.id ? '<span class="lf-mat-src" title="来自画布节点（创建后自动连线）">画布</span>'
                : '<span class="lf-mat-src up" title="本地上传素材">本地</span>') +
            '</div>' +
            '<div class="lf-mat-name" title="' + esc(nm) + '">' + esc(nm) + '</div>' +
            '<div class="lf-mat-ops">' +
              '<button type="button" data-lf-mat="left" data-idx="' + i + '" title="左移（调前顺序）"' + (i <= 0 ? ' disabled' : '') + '>←</button>' +
              '<button type="button" data-lf-mat="right" data-idx="' + i + '" title="右移（调后顺序）"' + (i >= createMaterials.length - 1 ? ' disabled' : '') + '>→</button>' +
              '<button type="button" data-lf-mat="preview" data-idx="' + i + '" title="' + (isAud ? (playing ? '暂停' : '试听') : '预览') + '">' +
                (isAud ? (playing ? '❚❚' : '▶') : '👁') + '</button>' +
              '<button type="button" class="del" data-lf-mat="remove" data-idx="' + i + '" title="移除（不删画布原节点）">×</button>' +
            '</div></div>';
        }).join('') + '</div>'
      : '<div class="lf-mat-empty">还没有参考素材：点右上角「上传本地」/「从画布选」，或直接把图片/视频/音频拖进这里</div>';
    var picker = '';
    if (createMatPickerOpen) {
      var cands = canvasCandidateNodes();
      var pickedIds = {};
      createMaterials.forEach(function (m) { if (m && m.id) pickedIds[String(m.id)] = true; });
      picker = '<div class="lf-mat-picker">' +
        '<div class="lf-mat-picker-head"><span>从画布挑选素材节点（点击加入 / 取消，创建后自动连线）</span>' +
        '<button type="button" class="lf-mat-btn" data-lf-mat="picker-toggle">收起</button></div>' +
        (cands.length
          ? '<div class="lf-mat-pgrid">' + cands.map(function (c) {
              var on = !!pickedIds[c.id];
              var th = c.kind === 'audio'
                ? '<span class="lf-mat-aud-ic">♪</span>'
                : '<img src="' + esc(matThumbUrl(c.url)) + '" alt="" draggable="false">' +
                  (c.kind === 'video' ? '<span class="lf-mat-play sm">▶</span>' : '');
              return '<button type="button" class="lf-mat-pitem' + (on ? ' on' : '') +
                '" data-lf-mat="pick-canvas" data-nid="' + esc(c.id) + '">' +
                '<span class="lf-mat-pthumb">' + th + '</span>' +
                '<span class="lf-mat-pname">' + (on ? '✓ ' : '') + esc(c.name) + '</span></button>';
            }).join('') + '</div>'
          : '<div class="lf-mat-empty">当前画布暂无可用的图片 / 视频 / 音频节点，可直接上传本地文件</div>') +
        '</div>';
    }
    return '<div class="lf-mat-box" id="lfMatDrop">' +
      '<div class="lf-mat-head">' +
        '<span class="lf-mat-title">参考素材</span>' +
        '<span class="lf-mat-sum">' + esc(sum) + '</span>' + upTxt +
        '<span class="lf-mat-sp"></span>' +
        '<label class="lf-mat-btn primary">＋ 上传本地<input type="file" id="lfMatUpload" accept="image/*,video/*,audio/*" multiple hidden></label>' +
        '<button type="button" class="lf-mat-btn' + (createMatPickerOpen ? ' on' : '') + '" data-lf-mat="picker-toggle">从画布选</button>' +
      '</div>' + cards + picker + '</div>';
  }
  function paintCreateMaterials() {
    if (!createDlg) return;
    var host = createDlg.querySelector('#lfCreateMatsHost');
    if (host) host.innerHTML = createMatsBoxHtml();
    var typesHost = createDlg.querySelector('#lfCreateTypesHost');
    var sel = createDlg.querySelector('#lfCreateRecipe');
    if (typesHost) typesHost.innerHTML = createTypeCardsHtml((sel && sel.value) || 'h3-multiref', createMaterialKinds());
    syncCreateRecipeUI(false);
  }
  function openCreatePreview(idx) {
    var m = createMaterials[idx];
    if (!m || !m.url) { toast('该素材暂无可预览的地址', true); return; }
    if (m.kind === 'audio') {
      if (createMatAudio && createMatAudioUrl === m.url && !createMatAudio.paused) {
        stopCreateAudio();
        paintCreateMaterials();
        return;
      }
      stopCreateAudio();
      createMatAudio = new Audio(m.url);
      createMatAudioUrl = m.url;
      createMatAudio.addEventListener('ended', function () { stopCreateAudio(); paintCreateMaterials(); });
      createMatAudio.addEventListener('error', function () {
        stopCreateAudio(); paintCreateMaterials(); toast('音频试听失败', true);
      });
      createMatAudio.play().catch(function () {
        stopCreateAudio(); paintCreateMaterials(); toast('浏览器阻止了音频播放', true);
      });
      paintCreateMaterials();
      return;
    }
    closeCreatePreview();
    var tag = createMatSlotTags()[idx] || '';
    var nm = createMatName(m);
    var body = m.kind === 'video'
      ? '<video src="' + esc(m.url) + '" controls autoplay playsinline></video>'
      : '<img src="' + esc(m.url) + '" alt="' + esc(nm) + '">';
    createMatPreviewEl = document.createElement('div');
    createMatPreviewEl.className = 'lf-mat-pv-mask';
    createMatPreviewEl.innerHTML =
      '<div class="lf-mat-pv-card" role="dialog" aria-label="素材预览">' +
        '<div class="lf-mat-pv-head"><span class="lf-mat-tag ' + esc(m.kind) + '">' + esc(tag) + '</span>' +
          '<b>' + esc(nm) + '</b><span class="lf-mat-sp"></span>' +
          '<button type="button" class="lf-btn" data-lf-mat="pv-close">关闭</button></div>' +
        '<div class="lf-mat-pv-body">' + body + '</div>' +
      '</div>';
    document.body.appendChild(createMatPreviewEl);
  }
  function guessUploadKind(file, srvKind) {
    var sk = String(srvKind || '').toLowerCase();
    if (sk === 'image' || sk === 'video' || sk === 'audio') return sk;
    var tp = String((file && file.type) || '').toLowerCase();
    var nm = String((file && file.name) || '').toLowerCase();
    if (tp.indexOf('video/') === 0 || /\.(mp4|webm|mov|m4v|mkv)$/.test(nm)) return 'video';
    if (tp.indexOf('audio/') === 0 || /\.(mp3|wav|m4a|aac|ogg|flac|opus)$/.test(nm)) return 'audio';
    if (tp.indexOf('image/') === 0 || /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(nm)) return 'image';
    return '';
  }
  function uploadOneCreateFile(file) {
    var send = function (url) {
      var fd = new FormData();
      fd.append('files', file, file.name || 'upload.bin');
      return fetch(url, { method: 'POST', body: fd }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
          return { status: r.status, ok: r.ok, data: d };
        });
      });
    };
    return send('/api/longform/assets/upload').then(function (res) {
      return (res.status === 404 || res.status === 405) ? send('/api/upload') : res;
    }).then(function (res) {
      if (!res.ok) {
        var det = res.data && res.data.detail;
        throw new Error((det && (det.message || det)) || ('HTTP ' + res.status));
      }
      var f0 = ((res.data && res.data.files) || [])[0];
      if (!f0 || !f0.url) throw new Error('上传未返回文件地址');
      return f0;
    });
  }
  function uploadCreateMaterials(fileList) {
    var files = Array.prototype.slice.call(fileList || []).filter(function (f) { return !!guessUploadKind(f); });
    if (!files.length) { toast('只支持图片、视频或音频文件', true); return; }
    createMatUploading += files.length;
    paintCreateMaterials();
    var kindName = { image: '图', video: '视频', audio: '音频' };
    var added = 0;
    Promise.all(files.map(function (f) {
      return uploadOneCreateFile(f).then(function (f0) {
        var k = guessUploadKind(f, f0.kind) || 'image';
        var nm = String(f.name || f0.filename || '上传素材').slice(0, 28);
        createMaterials.push({
          id: '', kind: k, url: String(f0.url), name: nm,
          label: (kindName[k] || '素材') + '「' + nm.slice(0, 18) + '」'
        });
        added += 1;
      }).catch(function (err) {
        toast('上传「' + (f.name || '文件') + '」失败：' + (err && err.message || err), true);
      }).then(function () {
        createMatUploading = Math.max(0, createMatUploading - 1);
        paintCreateMaterials();
      });
    })).then(function () {
      if (added) toast('已添加 ' + added + ' 个本地素材');
    });
  }
  function moveCreateMaterial(from, to) {
    if (from === to || from < 0 || to < 0 || from >= createMaterials.length || to >= createMaterials.length) return;
    var item = createMaterials.splice(from, 1)[0];
    createMaterials.splice(to, 0, item);
    paintCreateMaterials();
  }

  /* 创建对话框素材概况：createMaterials 带 kind（image/video/audio），
     配方默认值按它智能推导（有参考图 → 多参；无参考 → 多参单采；
     有驱动音频也不自动对口型，下拉里可改选）。 */
  function createMaterialKinds() {
    var kinds = { image: 0, video: 0, audio: 0 };
    createMaterials.forEach(function (m) {
      if (m && kinds[m.kind] != null) kinds[m.kind] += 1;
    });
    return kinds;
  }
  function createRecipeOptionsHtml(selId) {
    var list = recipeList.length ? recipeList : [
      { id: 'h3-multiref', menu_label: '多参生视频', audio_required: false },
      { id: 'h3-song', menu_label: '数字人对口型', audio_required: true }
    ];
    return list.filter(function (r) { return r.orchestration !== 'whole' || r.id === selId; }).map(function (r) {
      var lbl = String(r.menu_label || r.label || r.id) +
        (r.audio_required === false ? ' · 多参续写（无音频可排段）' : ' · 口型接续（需驱动音频）');
      return '<option value="' + esc(r.id) + '"' +
        (String(r.id) === String(selId) ? ' selected' : '') + '>' + esc(lbl) + '</option>';
    }).join('');
  }
  function createTypeCardsHtml(selId, kinds) {
    var pair = ['h3-multiref', 'h3-song'];
    return '<div class="lf-type-grid" role="radiogroup" aria-label="选择长视频类型">' + pair.map(function (id) {
      var g = recipeGuide(id);
      var on = String(selId) === id;
      var audioTip = (id === 'h3-song' && kinds.audio > 0)
        ? '<span class="lf-type-pill ok">已选音频 · 可直接对口型</span>'
        : (id === 'h3-multiref' && (kinds.image > 0 || kinds.video > 0)
          ? '<span class="lf-type-pill">支持多图 / 视频参考</span>' : '');
      return '<button type="button" class="lf-type-card' + (on ? ' on' : '') +
        '" role="radio" aria-checked="' + (on ? 'true' : 'false') + '" data-lf-pick-type="' + esc(id) + '">' +
        '<div class="lf-type-head"><b>' + esc(g.title) + '</b><span class="lf-type-tag">' + esc(g.tag) + '</span>' + audioTip + '</div>' +
        '<div class="lf-type-sum">' + esc(g.summary) + '</div>' +
        '<ul class="lf-type-pts">' + g.points.map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ul>' +
        '</button>';
    }).join('') + '</div>';
  }
  function createTemplatesHtml(selId, curPrompt) {
    var kinds = createMaterialKinds();
    var list = templatesFor(selId, kinds.image);
    var cur = String(curPrompt || '').trim();
    return '<div class="lf-tpl-bar"><span class="lf-tpl-lbl">' +
      esc(recipeGuide(selId).title + '提示词模板') + '</span>' +
      list.map(function (t, i) {
        var on = cur && String(t.prompt || '').trim() === cur;
        return '<button type="button" class="lf-tpl-chip' + (on ? ' on' : '') +
          '" data-lf-tpl="' + i + '" title="' + esc(t.desc || t.label) + '">' + esc(t.label) + '</button>';
      }).join('') + '</div>';
  }
  var createAudioDurCache = {};
  function fmtCreateAudioSec(sec) {
    var v = Number(sec);
    if (!(v > 0) || !isFinite(v)) return '';
    return (Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1)) + 's';
  }
  function firstCreateAudio() {
    for (var i = 0; i < createMaterials.length; i++) {
      if (createMaterials[i] && createMaterials[i].kind === 'audio' && createMaterials[i].url) {
        return createMaterials[i];
      }
    }
    return null;
  }
  function probeCreateAudioDuration(url) {
    if (!url || typeof document === 'undefined' || !document.createElement) return;
    if (createAudioDurCache[url] != null) return;
    createAudioDurCache[url] = 'loading';
    try {
      var el = document.createElement('audio');
      var done = false;
      var finish = function (d) {
        if (done) return;
        done = true;
        var val = Number(d);
        createAudioDurCache[url] = (isFinite(val) && val > 0) ? val : 0;
        try { el.removeAttribute('src'); el.load(); } catch (_) { }
        if (createDlg) {
          var host = createDlg.querySelector('#lfCreateMatsHost');
          if (host) host.innerHTML = createMatsBoxHtml();
          syncCreateRecipeUI(false);
        }
      };
      el.preload = 'metadata';
      el.addEventListener('loadedmetadata', function () { finish(el.duration); });
      el.addEventListener('error', function () { finish(0); });
      setTimeout(function () { finish(0); }, 6000);
      el.src = url;
    } catch (_) {
      createAudioDurCache[url] = 0;
    }
  }
  function syncCreateRecipeUI(swapPromptIfBuiltin) {
    if (!createDlg) return;
    var sel = createDlg.querySelector('#lfCreateRecipe');
    var selId = String((sel && sel.value) || 'h3-multiref');
    var kinds = createMaterialKinds();
    var g = recipeGuide(selId);
    createDlg.querySelectorAll('[data-lf-pick-type]').forEach(function (card) {
      var on = card.getAttribute('data-lf-pick-type') === selId;
      card.classList.toggle('on', on);
      card.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    var promptEl = createDlg.querySelector('#lfCreatePrompt');
    if (promptEl && isBuiltinPrompt(promptEl.value)) {
      var tpls = templatesFor(selId, kinds.image);
      var rawTpls = templatesFor(selId);
      var curTrim = String(promptEl.value || '').trim();
      var matchedIdx = -1;
      for (var ti = 0; ti < rawTpls.length; ti++) {
        if (matchesBuiltinRaw(curTrim, rawTpls[ti] && rawTpls[ti].prompt)) { matchedIdx = ti; break; }
      }
      if (swapPromptIfBuiltin || matchedIdx >= 0) {
        var pickIdx = (swapPromptIfBuiltin && matchedIdx < 0) ? 0 : (matchedIdx >= 0 ? matchedIdx : 0);
        var nextPrompt = (tpls[pickIdx] && tpls[pickIdx].prompt) ||
          adaptTemplatePrompt(String((recipeById(selId) || {}).default_prompt || '').trim(), kinds.image);
        if (nextPrompt && nextPrompt !== curTrim) promptEl.value = nextPrompt;
      }
    }
    var lblEl = createDlg.querySelector('#lfCreatePromptLbl');
    if (lblEl) {
      lblEl.textContent = g.audioRequired
        ? '提示词（人物演唱/口播状态、表情神态、场景光影与运镜）'
        : '提示词（核心剧情、人物动作、对白/旁白、景别与运镜）';
    }
    if (promptEl) {
      promptEl.placeholder = g.audioRequired
        ? '描述人物如何随音频演唱/口播、表情变化、场景氛围与镜头稳定感…'
        : '描述完整剧情、人物动作、对白/旁白与画面风格（尽量连贯，减少不必要切镜）…';
    }
    var tplHost = createDlg.querySelector('#lfCreateTplHost');
    if (tplHost) tplHost.innerHTML = createTemplatesHtml(selId, promptEl && promptEl.value);
    var audMat = firstCreateAudio();
    if (audMat) probeCreateAudioDuration(audMat.url);
    var audDur = audMat ? createAudioDurCache[audMat.url] : null;
    var hint = createDlg.querySelector('#lfCreateRecipeHint');
    if (hint) {
      if (g.audioRequired) {
        hint.textContent = kinds.audio
          ? '对口型将按所选音频实长自动落气口排段（分段越少画质越稳），不以手动时长截断。'
          : '对口型需要 1 条完整驱动音频：选入或创建后连入音频，即按实长自动落气口排段。';
        hint.classList.remove('is-warn');
      } else {
        var curTot = Number((createDlg.querySelector('#lfCreateTotal') || {}).value) || 0;
        var curSegs = Number((createDlg.querySelector('#lfAiSegs') || {}).value) || 0;
        if (curTot > 0 && curTot <= 15 && curSegs > 1) {
          hint.textContent = '提示：总时长 ≤15s 建议设为 1 段直出；拆成多段易出现段间接续跳戏或画质劣化。';
          hint.classList.add('is-warn');
        } else {
          hint.textContent = '分段越少画质越稳（避免多次接续劣化）：默认按 ~15s/段取最少段数，≤15s 可 1 段直出。';
          hint.classList.remove('is-warn');
        }
      }
    }
    var totalWrap = createDlg.querySelector('#lfCreateTotalWrap');
    var segsWrap = createDlg.querySelector('#lfAiSegsWrap');
    var audioDurEl = createDlg.querySelector('#lfCreateAudioDur');
    if (totalWrap) {
      totalWrap.hidden = g.audioRequired;
      totalWrap.classList.toggle('is-muted', false);
    }
    if (segsWrap) segsWrap.hidden = g.audioRequired;
    if (audioDurEl) {
      audioDurEl.hidden = !g.audioRequired;
      if (g.audioRequired) {
        if (!audMat) {
          audioDurEl.className = 'lf-create-auddur is-empty';
          audioDurEl.textContent = '总时长：以所选驱动音频实长为准';
        } else if (typeof audDur === 'number' && audDur > 0) {
          audioDurEl.className = 'lf-create-auddur is-ready';
          audioDurEl.textContent = '音频实长 ' + fmtCreateAudioSec(audDur);
        } else if (audDur === 'loading') {
          audioDurEl.className = 'lf-create-auddur';
          audioDurEl.textContent = '音频实长 读取中…';
        } else {
          audioDurEl.className = 'lf-create-auddur is-ready';
          audioDurEl.textContent = '按所选音频实长自动排段';
        }
      }
    }
  }
  function paintCreateRecipeHint() { syncCreateRecipeUI(false); }
  /* 总时长主导最少段数：改总时长自动按「分段越少越好（~15s/段）」更新预排段数，
     不再按 5s/段硬切 6 段；用户手改过预排段数则尊重用户值。 */
  function syncCreateSegsFromTotal() {
    if (!createDlg) return;
    var totalEl = createDlg.querySelector('#lfCreateTotal');
    var segsEl = createDlg.querySelector('#lfAiSegs');
    if (!totalEl || !segsEl) return;
    var total = Number(totalEl.value);
    if (!segsEl.dataset.touched && isFinite(total) && total > 0) {
      segsEl.value = String(minSegmentsFor(total, 15));
    }
    paintCreateRecipeHint();
  }

  function openCreateDialog(at) {
    closeCreateDialog();
    createUndoKey = 'lf-create:' + Date.now();
    createAiBusy = false;
    createAt = at || (h3() && h3().boardCenter ? h3().boardCenter() : { x: 0, y: 0 });
    var kinds = createMaterialKinds();
    var defRecipe = defaultRecipeIdForKinds(kinds);
    var initTpls = templatesFor(defRecipe, kinds.image);
    var dp = String((initTpls[0] && initTpls[0].prompt) ||
      adaptTemplatePrompt((recipeById(defRecipe) || {}).default_prompt || '', kinds.image)).trim();
    createDlg = document.createElement('div');
    createDlg.className = 'lf-create-mask';
    createDlg.innerHTML =
      '<div class="lf-create-card" role="dialog" aria-label="创建长视频节点">' +
      '<div class="lf-create-head"><b>创建长视频节点</b>' +
      '<button type="button" class="lf-btn" data-lf-create="close">关闭</button></div>' +
      '<div id="lfCreateMatsHost">' + createMatsBoxHtml() + '</div>' +
      '<div class="lf-create-label">① 选择创作类型（两者生成方式与提示词写法不同）</div>' +
      '<div id="lfCreateTypesHost">' + createTypeCardsHtml(defRecipe, kinds) + '</div>' +
      '<select id="lfCreateRecipe" hidden>' + createRecipeOptionsHtml(defRecipe) + '</select>' +
      '<div class="lf-create-label" id="lfCreatePromptLbl">② 提示词（核心剧情、人物动作、对白/旁白、景别与运镜）</div>' +
      '<div id="lfCreateTplHost"></div>' +
      '<textarea id="lfCreatePrompt" rows="4" placeholder="描述完整剧情、人物动作、对白/旁白与画面风格…">'
      + esc(dp || '') + '</textarea>' +
      '<div class="lf-create-ai-bar" id="lfCreateAiBar">' +
        '<span class="lf-create-ai-tag">AI 辅助</span>' +
        '<button type="button" class="lf-create-ai-btn" data-lf-prompt-ai="expand" title="结合已选参考素材将简短想法扩写成完整提示词">扩写</button>' +
        '<button type="button" class="lf-create-ai-btn" data-lf-prompt-ai="adapt" title="改写成 H3 六段式镜头结构提示词">H3 适配</button>' +
        '<button type="button" class="lf-create-ai-btn" data-lf-prompt-ai="translate" title="中英互译（保留参考占位符）">翻译</button>' +
        '<button type="button" class="lf-create-ai-btn" data-lf-prompt-ai="polish" title="理顺动作与运镜表述，不新增事实">润色</button>' +
        '<button type="button" class="lf-create-ai-btn undo" data-lf-prompt-ai="undo" id="lfCreateAiUndo" hidden title="撤回上次 AI 改写">撤销</button>' +
        '<span class="lf-create-ai-sp"></span>' +
        '<label class="lf-create-ai-model" id="lfAiModelRow" hidden title="AI 提示词辅助与 AI 自动分镜共用此大模型">' +
          '<span>LLM</span><select id="lfAiModel"></select></label>' +
        '<button type="button" class="lf-create-ai-btn quick" id="lfAiQuickTop" data-lf-create="quick" hidden>配置 AI</button>' +
      '</div>' +
      '<div class="lf-create-row">' +
      '<label class="lf-create-fld" id="lfCreateTotalWrap">总时长 <input type="number" id="lfCreateTotal" value="15" min="5" max="600" step="1"> 秒</label>' +
      '<label class="lf-ai-segs" id="lfAiSegsWrap">预排段数 <input type="number" id="lfAiSegs" value="1" min="1" max="24"> 段</label>' +
      '<span class="lf-create-auddur" id="lfCreateAudioDur" hidden></span>' +
      '<span class="lf-create-hint" id="lfCreateRecipeHint"></span>' +
      '</div>' +
      '<div class="lf-ai-row">' +
      '<label class="lf-ai-switch"><input type="checkbox" id="lfAiToggle"> AI 自动分段（按最少段数原则，保真不改剧情对白动作表情）</label>' +
      '<button type="button" class="lf-btn" id="lfAiQuick" data-lf-create="quick" hidden>快速配置 AI</button>' +
      '</div>' +
      '<div class="lf-ai-note" id="lfAiNote">正在检查 AI 配置…</div>' +
      '<div class="lf-create-err" id="lfCreateErr" hidden></div>' +
      '<div class="lf-create-foot">' +
      '<button type="button" class="lf-btn" data-lf-create="close">取消</button>' +
      '<button type="button" class="lf-btn lf-create-go" id="lfCreateBtn" data-lf-create="create">创建长视频节点</button>' +
      '</div></div>';
    document.body.appendChild(createDlg);
    syncCreateRecipeUI(false);
    syncCreateSegsFromTotal();
    var promptEl = createDlg.querySelector('#lfCreatePrompt');
    if (promptEl) promptEl.focus();
    refreshAiState();
    /* 快速配置在设置弹窗里完成（盖在对话框上层）：轮询配置状态，
       配完自动启用开关，对话框与已输入提示词原样保留。 */
    aiPoll = setInterval(function () {
      if (!createDlg) { clearInterval(aiPoll); aiPoll = null; return; }
      if (!(aiState && aiState.configured)) refreshAiState();
    }, 1500);
  }
  lf.openCreateDialog = openCreateDialog;
  lf.closeCreateDialog = closeCreateDialog;
  lf.aiState = function () { return aiState; };

  function createFromDialog() {
    if (!createDlg) return;
    var promptEl = createDlg.querySelector('#lfCreatePrompt');
    var toggle = createDlg.querySelector('#lfAiToggle');
    var errEl = createDlg.querySelector('#lfCreateErr');
    var btn = createDlg.querySelector('#lfCreateBtn');
    var prompt = promptEl ? promptEl.value.trim() : '';
    var useAi = !!(toggle && toggle.checked && aiState && aiState.configured);
    if (useAi && !prompt) {
      errEl.hidden = false;
      errEl.textContent = '先写核心提示词，AI 才能保真分段；或关掉 AI 手动创建后自己加镜头。';
      return;
    }
    var x = h3();
    if (!x || !x.addLongformNodeAt) { toast('长视频组件未加载', true); return; }
    var recipeEl = createDlg.querySelector('#lfCreateRecipe');
    var totalEl = createDlg.querySelector('#lfCreateTotal');
    var segsEl = createDlg.querySelector('#lfAiSegs');
    var recipeId = String((recipeEl && recipeEl.value) ||
      defaultRecipeIdForKinds(createMaterialKinds()));
    var rec = recipeById(recipeId) || {};
    var segCount = Math.round(Number(segsEl && segsEl.value));
    var totalSeconds = Number(totalEl && totalEl.value);
    var firstAud = firstCreateAudio();
    var probedAud = firstAud ? createAudioDurCache[firstAud.url] : 0;
    if (rec.audio_required !== false && typeof probedAud === 'number' && probedAud > 0) {
      totalSeconds = Math.round(probedAud * 10) / 10;
    } else {
      if (!(totalSeconds > 0)) {
        totalSeconds = (isFinite(segCount) && segCount > 0) ? segCount * 15 : 20;
      }
      totalSeconds = Math.max(5, Math.min(600, Math.round(totalSeconds)));
    }
    if (!(segCount > 0)) segCount = minSegmentsFor(totalSeconds, 15);
    var pickedAi = (aiState && aiState.configured) ? pickedCreateAiModel() : { provider: '', model: '' };
    if (pickedAi.provider && pickedAi.model) {
      savePickedAiModel(pickedAi.provider, pickedAi.model);
    }
    var n = x.addLongformNodeAt(createAt.x, createAt.y);
    if (!n) return;
    n.prompt = prompt;
    n.aiAssist = useAi;
    if (pickedAi.provider && pickedAi.model) {
      n.aiProvider = pickedAi.provider;
      n.aiModel = pickedAi.model;
    }
    n.segmentPrompts = [];
    /* 配方 + 总时长落节点：AI 分段/规划/提交都读 node.totalSeconds，
       不再出现传 0 排不出段；对口型也落总时长作参考（排段仍按驱动音）。 */
    n.recipeId = recipeId;
    n.totalSeconds = totalSeconds;
    if (Number(rec.target_seconds) > 0) n.targetSeconds = Number(rec.target_seconds);
    if (!n.name) {
      n.name = '长视频 · ' + String(rec.menu_label || rec.label || recipeId);
    }
    /* 多参口径（condition）先按对话框的总时长/段数均分段：建卡即有段、可直接生成；
       驱动音频配方（对口型）要按音频气口排段，带入音频时创建后立刻自动排段。 */
    var multi = rec.audio_required === false;
    if (multi) n.segments = evenSegments(totalSeconds, segCount);
    /* 素材组带入：画布节点逐条连到新长视频（参考顺序=弹窗内排好的顺序）；
       同时把图片/视频/音频按排好的顺序写入 sharedImages/sharedVideos/sharedAudios
       （画布节点存 node:<id>，本地上传存 URL），无需回画布补建节点。 */
    var st = stateOf();
    var linked = 0;
    var firstAudioUrl = '';
    var shImgs = [], shVids = [], shAuds = [], hasLocalUpload = false;
    if (createMaterials.length) {
      if (st) st.connections = st.connections || [];
      createMaterials.forEach(function (m) {
        if (!m) return;
        if (!firstAudioUrl && m.kind === 'audio' && m.url) firstAudioUrl = m.url;
        var refVal = m.id ? ('node:' + m.id) : String(m.url || '');
        if (!m.id && m.url) hasLocalUpload = true;
        if (refVal) {
          if (m.kind === 'video') shVids.push(refVal);
          else if (m.kind === 'audio') shAuds.push(refVal);
          else shImgs.push(refVal);
        }
        if (st && m.id && String(m.id) !== String(n.id)) {
          if (!st.connections.some(function (c) {
            return String(c.from) === String(m.id) && String(c.to) === String(n.id);
          })) {
            st.connections.push({ id: 'conn_' + Date.now() + '_' + linked,
              from: m.id, to: n.id });
          }
        }
        linked += 1;
      });
      if (shImgs.length) n.sharedImages = shImgs.slice(0, REF_SLOT_LIMIT);
      if (shVids.length) n.sharedVideos = shVids.slice(0, 3);
      if (shAuds.length) n.sharedAudios = shAuds.slice(0, 3);
    }
    if (firstAudioUrl && !n.audioUrl) n.audioUrl = firstAudioUrl;
    var hasAudioMat = !!firstAudioUrl;
    createMaterials = [];
    ensureGroups(); saveSoon();
    if (x.render) x.render();
    closeCreateDialog();
    toast('已创建长视频节点' + (linked ? '，已挂 ' + linked + ' 个素材' : ''));
    /* AI 自动分段 / 对口型自动排段：
       1. 多参口径：有剧情词则后台保真重新分镜；仍是模板底稿则明确提示，不再静默跳过。
       2. 对口型口径：已带入音频则立刻按驱动音频自动排段（勾选 AI 时顺带用所选大模型逐段配词）；
          没带入音频则明确提示先接音频再点「规划分镜」。 */
    var hasScript = !!prompt && !isBuiltinPrompt(prompt);
    var aiOpts = {
      provider: pickedAi.provider || '',
      model: pickedAi.model || '',
      targetSegments: segCount
    };
    if (multi) {
      if (useAi && hasScript) {
        setTimeout(function () {
          var d = window.__lfd;
          if (d && typeof d.restoryInPlace === 'function') d.restoryInPlace(n, aiOpts);
        }, 350);
      } else if (useAi && !hasScript) {
        toast('当前是均分预排的 ' + (n.segments || []).length +
          ' 段，尚未进行 AI 分镜；填写具体剧情后可在导演台点「一键分镜」', true);
      }
    } else if (hasAudioMat) {
      setTimeout(function () {
        var d = window.__lfd;
        if (d && typeof d.planInPlace === 'function') {
          d.planInPlace(n, { aiFill: useAi, provider: aiOpts.provider, model: aiOpts.model });
        }
      }, 350);
    } else if (useAi) {
      toast('对口型需要驱动音频才能排段：请先连入一条完整音频，再点「规划分镜」', true);
    }
  }

  /* 识别素材节点真实媒体类型：导入音频节点 type 可能是 'image' 但 images[0].kind === 'audio' */
  function detectMaterialInfo(nd) {
    var kind = '';
    var url = '';
    if (!nd) return { kind: '', url: '' };
    if (nd.type === 'minimax') kind = 'video';
    else if (nd.type === 'voice' || nd.type === 'audio') kind = 'audio';
    var items = Array.isArray(nd.images) ? nd.images : [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it) continue;
      var k = String(it.kind || it.mediaType || '').toLowerCase();
      var u = String(it.url || it.src || '');
      if (k === 'audio' || /\.(mp3|wav|m4a|aac|flac|ogg|opus)(\?|&|$)/i.test(u)) {
        return { kind: 'audio', url: u };
      }
      if (k === 'video' || /\.(mp4|webm|mov|mkv)(\?|&|$)/i.test(u)) {
        return { kind: 'video', url: u };
      }
      if (!url && u) url = u;
    }
    var fu = String(nd.finalUrl || nd.audioUrl || url || '');
    if (!kind) {
      if (/\.(mp3|wav|m4a|aac|flac|ogg|opus)(\?|&|$)/i.test(fu)) kind = 'audio';
      else if (/\.(mp4|webm|mov|mkv)(\?|&|$)/i.test(fu)) kind = 'video';
      else if (nd.type === 'image' || fu) kind = 'image';
    }
    return { kind: kind, url: fu };
  }
  lf.detectMaterialInfo = detectMaterialInfo;

  /* 选素材组建长视频：多选图片/视频/音频节点（或分组内素材）一键带入。
     位置落在选区右侧；提示词与 AI 开关在创建对话框里填。 */
  function createFromSelection(ids) {
    var nodes = (ids || []).map(nodeById).filter(Boolean)
      .filter(function (nd) { return !isLongform(nd) && !isChild(nd); });
    if (!nodes.length) { toast('先选中图片/视频/音频素材节点，再新建长视频', true); return; }
    var kindName = { image: '图', video: '视频', audio: '音频' };
    createMaterials = nodes.map(function (nd) {
      var info = detectMaterialInfo(nd);
      var nm = String(nd.name || nd.title || nd.id).slice(0, 24);
      return {
        id: String(nd.id),
        kind: info.kind,
        url: info.url,
        name: nm,
        label: (kindName[info.kind] || '素材') + '「' + nm.slice(0, 18) + '」'
      };
    });
    var maxX = Math.max.apply(null, nodes.map(function (nd) {
      return (Number(nd.x) || 0) + (Number(nd.w) || 260);
    }));
    var minY = Math.min.apply(null, nodes.map(function (nd) { return Number(nd.y) || 0; }));
    openCreateDialog({ x: maxX + 80, y: minY });
  }
  lf.createFromSelection = createFromSelection;

  document.addEventListener('click', function (ev) {
    if (createMatPreviewEl) {
      if (ev.target === createMatPreviewEl || (ev.target.closest && ev.target.closest('[data-lf-mat="pv-close"]'))) {
        closeCreatePreview();
        return;
      }
    }
    if (createDlg && ev.target && ev.target.closest) {
      var matBtn = ev.target.closest('[data-lf-mat]');
      if (matBtn && createDlg.contains(matBtn)) {
        var mact = matBtn.getAttribute('data-lf-mat');
        var midx = Number(matBtn.getAttribute('data-idx'));
        if (mact === 'picker-toggle') { createMatPickerOpen = !createMatPickerOpen; paintCreateMaterials(); return; }
        if (mact === 'preview') { openCreatePreview(midx); return; }
        if (mact === 'left') { moveCreateMaterial(midx, midx - 1); return; }
        if (mact === 'right') { moveCreateMaterial(midx, midx + 1); return; }
        if (mact === 'remove') {
          var dropped = createMaterials.splice(midx, 1)[0];
          if (dropped && dropped.url && dropped.url === createMatAudioUrl) stopCreateAudio();
          paintCreateMaterials();
          return;
        }
        if (mact === 'pick-canvas') {
          var nid = String(matBtn.getAttribute('data-nid') || '');
          var pos = createMaterials.findIndex(function (x) { return x && String(x.id) === nid; });
          if (pos >= 0) {
            var rm = createMaterials.splice(pos, 1)[0];
            if (rm && rm.url && rm.url === createMatAudioUrl) stopCreateAudio();
          } else {
            var nd = nodeById(nid);
            if (nd) {
              var info = detectMaterialInfo(nd);
              var kn = { image: '图', video: '视频', audio: '音频' };
              var nm = String(nd.name || nd.title || nd.id).slice(0, 24);
              createMaterials.push({
                id: nid, kind: info.kind || 'image', url: info.url || '', name: nm,
                label: (kn[info.kind] || '素材') + '「' + nm.slice(0, 18) + '」'
              });
            }
          }
          paintCreateMaterials();
          return;
        }
      }
      var pickCard = ev.target.closest('[data-lf-pick-type]');
      if (pickCard && createDlg.contains(pickCard)) {
        var rid = pickCard.getAttribute('data-lf-pick-type');
        var sel = createDlg.querySelector('#lfCreateRecipe');
        if (sel && rid) { sel.value = rid; syncCreateRecipeUI(true); }
        return;
      }
      var tplBtn = ev.target.closest('[data-lf-tpl]');
      if (tplBtn && createDlg.contains(tplBtn)) {
        var sel2 = createDlg.querySelector('#lfCreateRecipe');
        var tpls = templatesFor((sel2 && sel2.value) || 'h3-multiref', createMaterialKinds().image);
        var hit = tpls[Number(tplBtn.getAttribute('data-lf-tpl'))];
        var ta = createDlg.querySelector('#lfCreatePrompt');
        if (hit && ta) { ta.value = hit.prompt; ta.focus(); syncCreateRecipeUI(false); }
        return;
      }
      var aiPromptBtn = ev.target.closest('[data-lf-prompt-ai]');
      if (aiPromptBtn && createDlg.contains(aiPromptBtn)) {
        runCreatePromptAi(aiPromptBtn.getAttribute('data-lf-prompt-ai'), aiPromptBtn);
        return;
      }
    }
    var btn = ev.target.closest ? ev.target.closest('[data-lf-create]') : null;
    if (!btn) return;
    var act = btn.getAttribute('data-lf-create');
    if (act === 'close') closeCreateDialog();
    else if (act === 'create') createFromDialog();
    else if (act === 'quick') {
      /* 跳设置 → AI 助手快速配置；对话框留在下层，配完回来继续 */
      if (window.__settingsModal && window.__settingsModal.open) {
        window.__settingsModal.open('pipelines');
      } else {
        toast('设置弹窗未加载，请到 设置 → AI 助手 配置', true);
      }
    }
  });
  document.addEventListener('change', function (ev) {
    if (!ev.target) return;
    if (ev.target.id === 'lfMatUpload' && createDlg && createDlg.contains(ev.target)) {
      uploadCreateMaterials(ev.target.files);
      try { ev.target.value = ''; } catch (e) { }
      return;
    }
    if (ev.target.id === 'lfAiToggle') paintAiRow();
    if (ev.target.id === 'lfAiModel') {
      var p = pickedCreateAiModel();
      if (p.provider && p.model) savePickedAiModel(p.provider, p.model);
      paintAiRow();
    }
    if (ev.target.id === 'lfCreateRecipe') syncCreateRecipeUI(true);
    if (ev.target.id === 'lfCreateTotal') syncCreateSegsFromTotal();
    if (ev.target.id === 'lfAiSegs') { ev.target.dataset.touched = '1'; paintCreateRecipeHint(); }
  });
  document.addEventListener('dragstart', function (ev) {
    var card = createDlg && ev.target && ev.target.closest ? ev.target.closest('[data-lf-mat-idx]') : null;
    if (!card || !createDlg.contains(card)) return;
    createMatDragIdx = Number(card.getAttribute('data-lf-mat-idx'));
    card.classList.add('dragging');
    try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', String(createMatDragIdx)); } catch (e) { }
  });
  document.addEventListener('dragover', function (ev) {
    if (!createDlg || !ev.target || !ev.target.closest) return;
    var card = ev.target.closest('[data-lf-mat-idx]');
    if (createMatDragIdx >= 0 && card && createDlg.contains(card)) {
      ev.preventDefault();
      card.classList.add('over');
      return;
    }
    var box = ev.target.closest('#lfMatDrop');
    if (box && createDlg.contains(box) && createMatDragIdx < 0) {
      ev.preventDefault();
      box.classList.add('is-over');
    }
  });
  document.addEventListener('dragleave', function (ev) {
    if (!createDlg || !ev.target || !ev.target.closest) return;
    var card = ev.target.closest('[data-lf-mat-idx]');
    if (card) card.classList.remove('over');
    var box = ev.target.closest('#lfMatDrop');
    if (box && !box.contains(ev.relatedTarget)) box.classList.remove('is-over');
  });
  document.addEventListener('drop', function (ev) {
    if (!createDlg || !ev.target || !ev.target.closest) return;
    var card = ev.target.closest('[data-lf-mat-idx]');
    if (createMatDragIdx >= 0 && card && createDlg.contains(card)) {
      ev.preventDefault();
      var to = Number(card.getAttribute('data-lf-mat-idx'));
      var from = createMatDragIdx;
      createMatDragIdx = -1;
      moveCreateMaterial(from, to);
      return;
    }
    var box = ev.target.closest('#lfMatDrop');
    if (box && createDlg.contains(box)) {
      ev.preventDefault();
      box.classList.remove('is-over');
      if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
        uploadCreateMaterials(ev.dataTransfer.files);
      }
    }
  });
  document.addEventListener('dragend', function () {
    createMatDragIdx = -1;
    if (createDlg) createDlg.querySelectorAll('.lf-mat-card.dragging,.lf-mat-card.over').forEach(function (el) {
      el.classList.remove('dragging', 'over');
    });
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    if (createMatPreviewEl) { ev.stopImmediatePropagation(); closeCreatePreview(); }
  }, true);
  document.addEventListener('input', function (ev) {
    if (!ev.target) return;
    if (ev.target.id === 'lfCreateTotal') syncCreateSegsFromTotal();
    if (ev.target.id === 'lfAiSegs') { ev.target.dataset.touched = '1'; paintCreateRecipeHint(); }
    if (ev.target.id === 'lfCreatePrompt' && createDlg) {
      var sel = createDlg.querySelector('#lfCreateRecipe');
      var tplHost = createDlg.querySelector('#lfCreateTplHost');
      if (tplHost) tplHost.innerHTML = createTemplatesHtml((sel && sel.value) || 'h3-multiref', ev.target.value);
    }
  });
  /* 配方清单晚到（对话框先开）：刷新选项与模板，保留当前选择 */
  document.addEventListener('lf:recipes', function () {
    if (!createDlg) return;
    var sel = createDlg.querySelector('#lfCreateRecipe');
    if (!sel) return;
    var cur = sel.value;
    sel.innerHTML = createRecipeOptionsHtml(cur);
    if (recipeById(cur)) sel.value = cur;
    syncCreateRecipeUI(false);
  });

  /* 双击新建菜单注入「长视频」入口（基线菜单无此项，补丁层追加） */
  function watchCreateMenu() {
    var paint = function () {
      var menu = document.querySelector('.h3-createmenu');
      if (!menu || menu.querySelector('[data-lf-menu]')) return;
      var btn = document.createElement('button');
      btn.setAttribute('data-lf-menu', '1');
      btn.innerHTML = '<span>长视频</span>';
      btn.addEventListener('click', function () {
        var r = menu.getBoundingClientRect();
        var at = worldAt(r.left, r.top);
        menu.hidden = true;
        createMaterials = [];
        openCreateDialog(at);
      });
      var videoBtn = menu.querySelector('[data-new="video"]');
      if (videoBtn && videoBtn.nextSibling) {
        menu.insertBefore(btn, videoBtn.nextSibling);
      } else {
        menu.appendChild(btn);
      }
    };
    new MutationObserver(paint).observe(document.body,
      { childList: true, subtree: true });
    paint();
  }

  /* ------------------------------------------------------------ 事件代理 */

  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-lf]') : null;
    if (!btn) return;
    var st = stateOf();
    var n = st && st.panelId ? nodeById(st.panelId) : null;
    if (!isLongform(n)) return;
    var act = btn.getAttribute('data-lf');
    if (act === 'resume') resumeJob(n);
    if (act === 'cancel') cancelJob(n);
  });

  /* ------------------------------------------------------------ 注入样式 */

  function injectCss() {
    if (document.getElementById('lf-style')) return;
    var css = document.createElement('style');
    css.id = 'lf-style';
    css.textContent =
      '.lf-overlay{position:absolute;left:0;right:0;bottom:0;padding:6px 10px;' +
      'background:linear-gradient(transparent,rgba(0,0,0,.55));border-radius:0 0 12px 12px;z-index:3}' +
      '.lf-progress{height:4px;border-radius:2px;background:rgba(255,255,255,.25);overflow:hidden}' +
      '.lf-progress i{display:block;height:100%;background:#6f9dff;border-radius:2px;transition:width .6s}' +
      '.lf-stage{font-size:12px;color:#fff;margin-top:4px;text-shadow:0 1px 2px rgba(0,0,0,.5)}' +
      '.lf-bad{color:#ff9c8c}.lf-ok{color:#7ddba9}.lf-run{color:#9cc0ff}' +
      '.lf-panel-block{margin:8px 0 4px}' +
      '.lf-btn{border:1px solid var(--line,rgba(255,255,255,.14));background:transparent;color:inherit;' +
      'border-radius:8px;padding:4px 12px;font-size:12px;cursor:pointer;margin-right:8px}' +
      '.lf-btn:hover{border-color:#6f9dff;color:#6f9dff}' +
      '.lf-seglist{max-height:180px;overflow:auto;border:1px solid var(--line,rgba(255,255,255,.1));' +
      'border-radius:8px;padding:4px 0}' +
      '.lf-segrow{display:flex;gap:10px;align-items:center;padding:3px 12px;font-size:12px;font-family:ui-monospace,monospace}' +
      '.lf-mark{width:14px;text-align:center}.lf-range{min-width:96px}.lf-dur{min-width:52px;opacity:.75}' +
      '.lf-st{margin-left:auto;opacity:.8}.lf-empty{font-size:12px;opacity:.6;padding:6px 2px}' +
      /* 参考图槽位（2026-12-13）：一眼看清哪张当首帧、哪张当背景参考 */
      '.lf-refslots{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}' +
      '.lf-refslot{display:flex;align-items:center;gap:6px;background:var(--panel-2,rgba(255,255,255,.05));' +
      'border:1px solid var(--line,rgba(255,255,255,.1));border-radius:8px;padding:4px 8px 4px 4px}' +
      '.lf-refslot img{width:44px;height:44px;object-fit:cover;border-radius:6px;display:block}' +
      '.lf-slot-tag{font-size:10.5px;opacity:.75;line-height:1.3}' +
      /* 创建对话框（z 低于设置弹窗 260：快速配置盖上来，配完回来） */
      '.lf-create-mask{position:fixed;inset:0;z-index:240;background:rgba(8,8,10,.55);' +
      'display:flex;align-items:center;justify-content:center;backdrop-filter:blur(3px)}' +
      '.lf-create-card{width:min(560px,94vw);background:#17181d;border:1px solid rgba(120,120,130,.35);' +
      'border-radius:14px;padding:18px;color:#e6e6ea;font:13px/1.5 system-ui,sans-serif;' +
      'box-shadow:0 24px 60px rgba(0,0,0,.6)}' +
      '.lf-create-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}' +
      '.lf-create-head b{font-size:15px}' +
      '.lf-create-label{display:block;font-size:12px;opacity:.75;margin-bottom:6px}' +
      '.lf-create-card textarea{width:100%;box-sizing:border-box;background:rgba(255,255,255,.05);' +
      'border:1px solid rgba(255,255,255,.14);border-radius:10px;color:inherit;padding:10px;' +
      'font:inherit;resize:vertical}' +
      '.lf-ai-row{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin:12px 0 6px}' +
      '.lf-ai-switch{display:flex;align-items:center;gap:6px;cursor:pointer}' +
      '.lf-ai-switch input{width:16px;height:16px;accent-color:#6f9dff}' +
      '.lf-ai-segs input{width:52px;background:rgba(255,255,255,.05);color:inherit;' +
      'border:1px solid rgba(255,255,255,.14);border-radius:6px;padding:2px 6px}' +
      '.lf-ai-note{font-size:12px;opacity:.7}' +
      '.lf-create-err{font-size:12px;color:#ff9c8c;margin-top:8px}' +
      '.lf-create-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}' +
      '.lf-create-go{border-color:#6f9dff;color:#6f9dff}';
    document.head.appendChild(css);
  }

  /* ------------------------------------------------------------ 卡内按钮 / 提示词查看器事件 */

  document.addEventListener('click', function (ev) {
    if (lf.off) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    var pop = t.closest('#lfPromptPop');
    if (pop) {
      var pc = t.closest('[data-lf="pv-close"]');
      if (pc) { ev.stopPropagation(); closePromptPop(); }
      return;   /* 弹层内部点击不落到画布 */
    }
    var popEl = document.getElementById('lfPromptPop');
    var btn = t.closest('[data-lf="pv-toggle"], [data-lf="seg-gen"], [data-lf="seg-edit"]');
    if (!btn) {
      if (popEl && !popEl.hidden) closePromptPop();
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    var act = btn.getAttribute('data-lf');
    var nid = btn.getAttribute('data-lf-node') || '';
    if (!nid) {
      var host = btn.closest('.h3-node');
      nid = host ? String(host.dataset.id || '') : '';
    }
    var n = nodeById(nid);
    if (!n) return;
    if (act === 'pv-toggle') {
      var cur = document.getElementById('lfPromptPop');
      if (cur && !cur.hidden && cur.dataset.nodeId === String(n.id)) { closePromptPop(); return; }
      openPromptPop(n);
      var pp = document.getElementById('lfPromptPop');
      if (pp) pp.dataset.nodeId = String(n.id);
      return;
    }
    if (act === 'seg-gen') {
      if (isChild(n)) lf.runChild(n);
      return;
    }
    if (act === 'seg-edit') {
      if (!isChild(n)) return;
      var p = nodeById(n.lfChild.parentId);
      var segs = p && Array.isArray(p.segments) ? p.segments : [];
      var idx = segs.findIndex(function (s) { return String(s && s.segmentId) === String(n.lfChild.segmentId); });
      if (p && idx >= 0 && window.__lfd && window.__lfd.openDirector) window.__lfd.openDirector(p.id, idx);
      else toast('源长视频或这段分镜已不在', true);
      return;
    }
  }, true);
  document.addEventListener('keydown', function (ev) {
    if (lf.off || ev.key !== 'Escape') return;
    var el = document.getElementById('lfPromptPop');
    if (!el || el.hidden) return;
    ev.preventDefault();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    closePromptPop();
  }, true);

  /* 子视频节点（普通 minimax 视频节点）在面板/dock 里点生成或 Ctrl+Enter：
     基线 runCurrent 会走 runVideo 本地单镜链，这里在捕获阶段改道「单段编排」。 */
  function panelChildNode() {
    var st = stateOf();
    var n = st && st.panelId ? nodeById(st.panelId) : null;
    return n && isChild(n) && !isLongform(n) ? n : null;
  }
  function stopEv(ev) {
    ev.preventDefault();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    ev.stopPropagation();
  }
  document.addEventListener('click', function (ev) {
    if (lf.off) return;
    var t = ev.target;
    if (!t || !t.closest || !t.closest('#runBtn')) return;
    var c = panelChildNode();
    if (!c) return;
    stopEv(ev);
    lf.runChild(c);
  }, true);
  document.addEventListener('keydown', function (ev) {
    if (lf.off) return;
    if (!(ev.ctrlKey || ev.metaKey) || (ev.key !== 'Enter' && ev.keyCode !== 13)) return;
    var t = ev.target;
    if (!t || !t.closest || !t.closest('#promptBox')) return;
    var c = panelChildNode();
    if (!c) return;
    stopEv(ev);
    lf.runChild(c);
  }, true);

  /* 提示词编辑回写父段：子节点的原生提示词框（面板 #promptBox 与节点 dock .nd-prompt）
     写的是子节点 segments[0].prompt；这里同步成父段 seg.prompt（标 _promptTouched），
     父段才是唯一编辑稿。用冒泡阶段——基线目标监听已先把值写进节点。 */
  function syncChildPromptFromInput(t) {
    if (!t) return;
    var n = null;
    var txt = '';
    if (t.id === 'promptBox') {
      var st = stateOf();
      n = st && st.panelId ? nodeById(st.panelId) : null;
      if (!n || !isChild(n) || isLongform(n)) return;
      var x = h3();
      txt = String(x && x.promptTextOf ? x.promptTextOf(t)
        : (t.value != null ? t.value : (t.textContent || '')));
    } else if (t.classList && t.classList.contains('nd-prompt')) {
      var hid = window.__nd && window.__nd.host ? String(window.__nd.host() || '') : '';
      n = hid ? nodeById(hid) : null;
      if (!n || !isChild(n) || isLongform(n)) return;
      txt = String(t.value || '');
    } else return;
    var p = nodeById(n.lfChild.parentId);
    var seg = p ? findSeg(p, n.lfChild.segmentId) : null;
    if (!seg) return;
    if (seg.editLocked === true) {
      var prevTxt = String(seg.prompt == null ? '' : seg.prompt);
      if (t.id === 'promptBox') {
        if (t.textContent !== prevTxt) t.textContent = prevTxt;
      } else if (t.value !== prevTxt) {
        t.value = prevTxt;
      }
      toast('该分镜已锁定：不能通过子节点修改提示词', true);
      return;
    }
    if (seg._promptTouched && String(seg.prompt == null ? '' : seg.prompt) === txt) return;
    seg.prompt = txt;
    seg._promptTouched = true;
    var cs = childSegOf(n);
    if (cs && String(cs.prompt == null ? '' : cs.prompt) !== txt) cs.prompt = txt;
    n._lfProjPrompt = txt;
    if (String(n.prompt == null ? '' : n.prompt) !== txt) n.prompt = txt;
    saveSoon();
    /* 父卡/子卡脚注上的提示词预览条即时跟随（不重渲染节点，避免打断输入） */
    decorateCard();
  }
  document.addEventListener('input', function (ev) {
    if (lf.off) return;
    syncChildPromptFromInput(ev.target);
  });
  lf.syncChildPromptFromInput = syncChildPromptFromInput;

  /* 导演台/别处改父段提示词后，子视频节点要跟上（节流一拍，避免打字时逐键重绘） */
  var draftSyncTimer = 0;
  function scheduleChildSync() {
    if (draftSyncTimer) return;
    draftSyncTimer = setTimeout(function () {
      draftSyncTimer = 0;
      if (lf.off || !stateOf()) return;
      var changed = projectAllChildren();
      if (changed) {
        saveSoon();
        if (h3() && h3().render) h3().render();
      }
      decorateCard();
      /* 节点 dock 的提示词框是 rAF 按签名同步的：叫醒它，导演台改词后 dock 跟着变 */
      if (window.__ndWake) { try { window.__ndWake(3); } catch (e) { /* 可选组件 */ } }
    }, 120);
  }
  document.addEventListener('lf:draft', function () { scheduleChildSync(); });
  lf.scheduleChildSync = scheduleChildSync;

  /* __h3.runCurrent 是导出引用：历史面板「按这一版重跑」等直接调它；包一层让子节点也走单段编排 */
  function wrapRunCurrent() {
    var x = h3();
    if (!x || x._lfRunWrapped || typeof x.runCurrent !== 'function') return;
    var orig = x.runCurrent;
    x._lfRunWrapped = true;
    x.runCurrent = function () {
      var st = stateOf();
      var n = st && st.panelId ? nodeById(st.panelId) : null;
      if (n && isChild(n) && !isLongform(n)) return lf.runChild(n);
      return orig.apply(this, arguments);
    };
  }

  /* ------------------------------------------------------------ boot */

  function boot() {
    injectCss();
    watchPanel();
    watchCreateMenu();
    /* 基线 render 是内部轮换的，这里用节流观察 nodeLayer 变化来补卡片叠加层 */
    var layer = document.getElementById('nodeLayer');
    if (layer && !layer.dataset.lfWatch) {
      layer.dataset.lfWatch = '1';
      var mo = new MutationObserver(function () {
        if (lf.off || lf._decTimer) return;
        lf._decTimer = setTimeout(function () {
          lf._decTimer = 0;
          decorateCard();
        }, 20);
      });
      /* subtree:true：基线 renderNodes 重写节点 innerHTML 后也能把子节点投影/叠加层补回来；
         decorateCard 自身幂等（overlay/proxy 有签名），不会因自己 append 而循环。 */
      mo.observe(layer, { childList: true, subtree: true });
    }
    /* 切回标签页 / 窗口重新聚焦：兜底把丢掉的轮询接回来（见 ensureActivePolls）。
       2026-12-21 实测：一次请求超时后轮询永久停摆，后台 job 早已 done，界面还一直转圈。 */
    window.addEventListener('focus', ensureActivePolls);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) ensureActivePolls(); });
    /* 画布数据就绪后接回进行中的 job（基线 boot 异步，这里等 state 出现） */
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (lf.off || stateOf()) { clearInterval(timer); wrapRunCurrent(); wrapPromptRefUrls(); reattach(); }
      else if (tries > 40) clearInterval(timer);
    }, 250);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
