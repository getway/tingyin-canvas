/* 长视频导演台（补丁层，基线 h3-canvas.js / h3-canvas.css 一字不动）。
 *
 *   1. 画布节点卡：收起态底沿刻度条（▶ 生成 / 导演台）；展开态分镜条
 *      （段块 = 缩略图 + 提示词预览 + 单段 ▶/↻）；不改基线卡片。
 *   2. 导演台浮层 #lfdDirector（全屏遮罩 + 1280×930 面板，不挂 #panel，dock 收不走）：
 *      - 顶栏：节点统一模型/模式标准选择 / 实时时长帧数汇总 / 规划分镜 / ▶ 生成 / 全部重烧 / 只合并成片 / 取消 / ×；
 *      - 时间轴：自适应时间刻度尺 + 红线播放头（支持母带音频跟听 + 播放头切分）+ 缩放滑块 +
 *        按时长比例严格对应的段块（多图胶片条 + 提示词预览）+ 黄色可拖切点手柄 +
 *        段间可点击衔接开关（S1→S2 ↔ / ✂ 硬切）+ 段块拖拽调换位置；
 *      - 工具条：✂ 拆分本段 / ＋ 添加镜头 / 上一段 / 下一段 / 复制当前分组 / 删除当前分组 /
 *        单显模式 / 公共参数（统一提示词 + 公共参考图）；
 *      - 素材组卡（每段一张；单显模式只画选中的）：左「参考图」9 槽 3 列网格
 *        （支持拖拽换序 / 悬停原图放大 / 快捷插入引用），右「提示词」对齐画布节点体验
 *        （正文缩略图胶囊 + @ 唤起素材菜单 + 引用统计条 + AI 扩写/H3 适配/翻译/润色/模板/撤销）；
 *      - 底栏：单节点统一标准（输出比例 / 百万像素 / 实时分辨率预览 / 默认段长 / 段间衔接引导总开关）。
 *
 * 导演稿存节点（segments[].prompt/images/seed/anchor、cutMode/cutPoints 及节点统一标准），
 * job 只回填运行态（canvas-longform.js applyJob 本地稿优先，派发 lfd:job）。
 * 关掉：window.__lfd.off = true。
 */
(function () {
  'use strict';

  var REF_SLOTS = 9;   /* 契约 9 个参考图槽（ref_image_0..8） */
  var REF_STEP = 3;    /* 参考图网格每次多露 3 格（3 → 6 → 9） */

  var d = {
    off: false, openNode: '', sel: -1, picker: -1, pickSlot: -1, gpick: false, gmpick: '',
    pasteOpen: false, pasteText: '',
    common: {}, picksVisible: {}, single: true, _menuNew: false, _force: false,
    zoom: 1, playhead: 0, _drag: null, _dragRef: null,
    /* 工作台双视图会话态（按画布 + 父节点隔离；切画布清空） */
    filter: 'all', search: '', checked: {}, zoomMode: 'fit',
    continuing: false, _autoPlayNext: false, finalPlay: null, scopeConfirm: null, depConfirm: null,
    lastOpen: {}, _sessionCanvas: '', _onlyHome: true, aiFill: null,
    /* 版本选择和对比（按 nodeId:segmentId 记勾选） */
    verChecks: {}, _restored: false, restory: null,
    /* 生成前清单（preflight）会话态：{nodeId,busy,open,data,error,fp,ts,promise} */
    pf: null,
    /* 素材上传会话态：key=nodeId:segIdx（BGM 为 nodeId:bgm）→
       {nodeId,idx,total,done,pct,current,busy,failed:[{name,error,file,slot}]}；
       failed 里留 File 对象供「重试」直传（只存会话，不落节点） */
    uploads: {},
    /* 合并前质量确认：{nodeId,idxs:[有质量警告的段下标]}，保留/重跑二选一 */
    mergeConfirm: null,
    /* AI质检调用中：key=nodeId:segmentId → true（防重复点击，按钮禁用） */
    aiQcBusy: {},
    /* 后期 post 同步防抖态：{nodeId:{timer,dirty}}（有 job 时 POST /post） */
    postSync: {},
    /* 舞台下方「AI质检 + 接缝预览」详情区：默认收起（占位大），点开才渲染 */
    moreOpen: false,
    /* 版本历史展开态：默认收起（不点不冒出来）；切段/切节点时复位 */
    versOpen: false,
    /* 左右栏手动收起（腾空间：收起后时间轴与舞台变宽） */
    leftCollapsed: false, rightCollapsed: false,
    /* 顶栏「更多」菜单展开态（低频操作收进菜单，精简顶栏按钮） */
    topMoreOpen: false,
    /* 提示词框折叠：key=nodeId:global|段下标 → true=显式展开（聚焦编辑靠 CSS :focus-within 临时展开） */
    promptOpen: {}
  };
  window.__lfd = d;

  function h3() { return window.__h3 || null; }
  function lf() { return window.__longform || null; }
  function ux() { return window.__lfdUx || null; }
  /* 导演稿改了提示词 → 通知画布补丁把子视频节点同步过来（canvas-longform.js 节流一拍） */
  function draftChanged(nodeId) {
    try {
      document.dispatchEvent(new CustomEvent('lf:draft', { detail: { nodeId: String(nodeId || '') } }));
    } catch (e) { /* 老浏览器无 CustomEvent 构造：下次轮询/重绘自会投影 */ }
  }
  function st() { var x = h3(); return x && x.state ? x.state : null; }
  function nodeById(id) {
    var s = st();
    if (!s || !Array.isArray(s.nodes)) return null;
    return s.nodes.find(function (n) { return n && String(n.id) === String(id); }) || null;
  }
  function isLf(n) { return !!n && String(n.type) === 'longform'; }
  /* 节点上额外 LoRA 的规范行：优先走 LoRA 选择器的归一（与画布节点同一口径），
     拿不到选择器（脚本/老页面）时退回 node.loras。 */
  function loraRowsOf(n) {
    var P = window.__loraPicker;
    if (P && typeof P.lorasOf === 'function') return P.lorasOf(n);
    return Array.isArray(n && n.loras) ? n.loras : [];
  }
  function esc(v) { return window.TingyinDOM.esc(v == null ? '' : v); }
  function toast(msg, bad) {
    var x = h3();
    if (x && x.toast) x.toast(msg, bad);
    else if (window.console && console.warn) console.warn('[lfd] ' + msg);
  }
  function saveSoon() { var x = h3(); if (x && x.scheduleSave) x.scheduleSave(); }
  function api(path, body, method) { return window.TingyinAPI.postJson(path, body || {}, method); }
  function errMsg(e) { return e && e.message ? e.message : String(e || '未知错误'); }
  function h3Prompt(n) {
    var x = h3();
    if (x && x.promptOf) return String(x.promptOf(n) || '');
    return String((n && (n.prompt || n.text)) || '');
  }

  /* ------------------------------------------------------------ 纯工具 */

  function fmt1(v) { var n = Number(v); return isFinite(n) ? n.toFixed(1) : '—'; }
  function fmt2(v) { var n = Number(v); return isFinite(n) ? n.toFixed(2) : '—'; }
  function pad2(n) { n = Number(n) || 0; return n < 10 ? '0' + n : String(n); }
  function outUrl(v) {
    v = String(v || '');
    if (!v) return '';
    if (/^(https?:)?\/\//.test(v) || v.charAt(0) === '/') return v;
    return '/assets/output/' + v;
  }
  function thumb(url, w) {
    /* 素材引用 `node:<id>` 一律按节点当前最终素材解析后再出缩略图 */
    url = refUrl(url);
    if (!url) return '';
    return '/api/media-preview?url=' + encodeURIComponent(url) + '&w=' + (w || 96);
  }
  /* 切点输入：逗号/中文逗号/顿号/分号/空格都能分隔；去重升序，非法丢弃 */
  function parseCuts(text) {
    return String(text == null ? '' : text).split(/[\s,，、;；]+/)
      .map(function (x) { return Number(x); })
      .filter(function (x) { return isFinite(x) && x > 0; })
      .sort(function (a, b) { return a - b; })
      .filter(function (x, i, a) { return i === 0 || x - a[i - 1] > 1e-3; });
  }
  function isActiveStatus(sv) {
    var l = lf();
    if (l && l.isActiveStatus) return l.isActiveStatus(sv);
    return ['running', 'queued', 'cutting', 'analyzing', 'merging'].indexOf(String(sv || '')) >= 0;
  }
  function statusText(sv) {
    return { pending: '待生成', running: '生成中', succeeded: '已成片', failed: '失败' }[sv] || String(sv || '待生成');
  }
  function statusCls(sv) {
    return { pending: '', running: 'run', succeeded: 'ok', failed: 'bad' }[sv] || '';
  }
  function jobText(sv) {
    return { queued: '排队中', analyzing: '分析音频', cutting: '切驱动音', running: '生成中',
             merging: '合并成片', done: '已成片', staged: '待生成', failed: '失败',
             paused: '已暂停',
             cancelled: '已取消' }[sv] || (sv ? String(sv) : '未提交');
  }
  function segDur(s) {
    var v = Number(s && s.duration);
    if (isFinite(v) && v > 0) return v;
    var e = Number(s && s.end), b = Number(s && s.start);
    return isFinite(e) && isFinite(b) ? Math.max(0, e - b) : 0;
  }
  function r3(v) { return Math.round(Number(v) * 1000) / 1000; }
  function newSeg(i, s) {
    return {
      index: i + 1,
      shotLabel: (s && s.shotLabel != null && s.shotLabel !== '') ? String(s.shotLabel) : '',
      start: Number(s.start), end: Number(s.end),
      duration: Number(s.duration != null ? s.duration : (Number(s.end) - Number(s.start))),
      prompt: String((s && s.prompt) || ''),
      images: (s && Array.isArray(s.images)) ? s.images.slice() : null,
      refMode: (s && s.refMode) || undefined,
      seam: (s && s.seam) || (i > 0 ? 'tail-frame' : 'hard-cut'),
      seamNote: (s && (s.seamNote || s.seam_note)) || '',
      dialogue: (s && s.dialogue) || '',
      refVideos: (s && (s.refVideos || s.ref_videos)) || [],
      refAudios: (s && (s.refAudios || s.ref_audios)) || [],
      seed: -1, anchor: (s && s.anchor != null) ? !!s.anchor : i > 0,
      status: 'pending', stale: false, produced: null,
      videoFile: '', taskId: '', error: '', history: []
    };
  }
  /* 规划结果带回的逐段提示词/镜头号：只在旧段没被手工改过时覆盖（_promptTouched 保护 AI 配词/手改稿） */
  function planFreshMeta(target, s) {
    if (!target || !s) return target;
    var p = String(s.prompt == null ? '' : s.prompt);
    if (p && !target._promptTouched) target.prompt = p;
    if (s.shotLabel != null && s.shotLabel !== '') target.shotLabel = String(s.shotLabel);
    return target;
  }
  /* 旧段表按边界保留（同边界整段保留）；边界变了的段标 pending 但留稿 */
  function mergeSegments(oldList, fresh) {
    var old = Array.isArray(oldList) ? oldList : [];
    return (fresh || []).map(function (s, i) {
      var st0 = Number(s.start), en = Number(s.end);
      var hit = old.find(function (x) {
        return x && Math.abs(Number(x.start) - st0) < 1e-3 && Math.abs(Number(x.end) - en) < 1e-3;
      });
      if (hit) {
        hit.index = i + 1;
        hit.start = st0; hit.end = en;
        hit.duration = Number(s.duration != null ? s.duration : en - st0);
        if (hit.prompt == null) hit.prompt = '';
        if (!('images' in hit)) hit.images = null;
        if (hit.seed == null || hit.seed === '') hit.seed = -1;
        if (!hit.status) hit.status = 'pending';
        return planFreshMeta(hit, s);
      }
      return newSeg(i, s);
    });
  }
  /* 规划/重排合并：同边界整段保留；边界变了的段按「重叠最多」的旧段继承提示词/图/种子，
     只清运行态（改切点不该把长提示词清空）。 */
  function planMergeSegments(oldList, fresh) {
    var old = Array.isArray(oldList) ? oldList : [];
    return (fresh || []).map(function (s, i) {
      var st0 = Number(s.start), en = Number(s.end), du = Number(s.duration != null ? s.duration : en - st0);
      var exact = old.find(function (x) {
        return x && Math.abs(Number(x.start) - st0) < 1e-3 && Math.abs(Number(x.end) - en) < 1e-3;
      });
      if (exact) {
        exact.index = i + 1; exact.start = st0; exact.end = en; exact.duration = du;
        if (exact.prompt == null) exact.prompt = '';
        if (!('images' in exact)) exact.images = null;
        if (exact.seed == null || exact.seed === '') exact.seed = -1;
        if (!exact.status) exact.status = 'pending';
        return planFreshMeta(exact, s);
      }
      var best = null, bestOv = 0;
      old.forEach(function (o) {
        var ov = Math.min(Number(o.end), en) - Math.max(Number(o.start), st0);
        if (ov > bestOv) { bestOv = ov; best = o; }
      });
      if (best && bestOv >= du * 0.4) {
        var keep = Object.assign({}, best);
        keep.index = i + 1; keep.start = st0; keep.end = en; keep.duration = du;
        keep.status = 'pending'; keep.stale = false; keep.produced = null;
        keep.videoFile = ''; keep.taskId = ''; keep.error = ''; keep.history = [];
        keep.ai_qc = undefined; keep.gen_elapsed_s = undefined;
        if (keep.prompt == null) keep.prompt = '';
        if (!('images' in keep)) keep.images = null;
        if (keep.seed == null || keep.seed === '') keep.seed = -1;
        return planFreshMeta(keep, s);
      }
      return newSeg(i, s);
    });
  }
  /* 素材引用（默认）= 画布节点身份 `node:<节点id>`：从当前素材库（画布上的资产节点）
     引用，解析时取节点**当前**最终素材——资产换版/重生成后引用自动跟上，对得上；
     没有对应画布节点的（本地上传、外部地址）仍是普通 URL。 */
  var NODE_REF = 'node:';
  function kindOfUrl(url) {
    var raw = String(url || '');
    var fn = '';
    try {
      var m = /[?&]filename=([^&#]+)/i.exec(raw);
      if (m) fn = decodeURIComponent(m[1]);
    } catch (e) { }
    var u = (fn || raw.split('?')[0]).toLowerCase();
    if (/\.(mp4|webm|mov|m4v|mkv)$/.test(u)) return 'video';
    if (/\.(mp3|wav|m4a|aac|ogg|flac)$/.test(u)) return 'audio';
    return 'image';
  }
  /* 画布节点当前最终素材（图/视频/音频同口径，与后端 _node_media_url 对齐） */
  function nodeMediaUrl(m) {
    if (!m) return '';
    var x = h3();
    var fin = (x && x.finalImageUrl ? x.finalImageUrl(m) : '') || '';
    if (fin) return fin;
    if (m.finalUrl) return String(m.finalUrl);
    if (m.audioUrl) return String(m.audioUrl);
    var list = Array.isArray(m.images) ? m.images : [];
    for (var i = list.length - 1; i >= 0; i--) {
      var it = list[i];
      var u = typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '';
      if (u) return String(u);
    }
    return m.url ? String(m.url) : '';
  }
  function refUrl(v) {
    var s = String(v == null ? '' : v);
    if (s.indexOf(NODE_REF) !== 0) return s;
    var m = nodeById(s.slice(NODE_REF.length));
    if (!m) return '';
    return nodeMediaUrl(m);
  }
  /* 引用是否失效：node:<id> 指向的节点已被删 / 已无素材（删引用只删引用，不删源节点） */
  function refMissing(v) {
    var s = String(v == null ? '' : v);
    return s.indexOf(NODE_REF) === 0 && !refUrl(s);
  }
  function refName(v) {
    var s = String(v == null ? '' : v);
    if (s.indexOf(NODE_REF) === 0) {
      var m = nodeById(s.slice(NODE_REF.length));
      if (!m) return '源节点已删除';
      var x = h3();
      return (x && x.nodeTitle ? x.nodeTitle(m) : '') || m.name || ('节点 ' + m.id);
    }
    var nm = '';
    try { nm = decodeURIComponent(s.split('filename=')[1] || '').split('&')[0]; } catch (e) { nm = ''; }
    return nm || s.split('/').pop() || s;
  }
  function nodeRefOfUrl(url) {
    url = String(url || '');
    var s = st(), x = h3();
    if (!url || !s || !Array.isArray(s.nodes)) return url;
    for (var k = 0; k < s.nodes.length; k++) {
      var m = s.nodes[k];
      if (!m || String(m.type) !== 'image') continue;
      if (x && x.finalImageUrl && x.finalImageUrl(m) === url) return NODE_REF + m.id;
    }
    return url;
  }
  function baseUpstreamImgs(n) {
    var x = h3();
    var up = x && x.upstreamMedia ? x.upstreamMedia(n.id) : null;
    return up && Array.isArray(up.images)
      ? up.images.map(function (m) { return nodeRefOfUrl(m && m.url || ''); }).filter(Boolean) : [];
  }
  /* 公共参考图（2026-12-24）：节点上 n.sharedImages 为数组时以它为准（导演台里直接增删/排序），
     没有该字段时跟随画布上游连线。所有「继承公共图」的位置都走这里。 */
  function sharedCustom(n) { return !!(n && Array.isArray(n.sharedImages)); }
  function sharedImgs(n) {
    if (sharedCustom(n)) {
      return n.sharedImages.map(function (v) { return String(v == null ? '' : v); })
        .filter(Boolean).slice(0, REF_SLOTS);
    }
    return baseUpstreamImgs(n).slice(0, REF_SLOTS);
  }
  function upstreamImgs(n) { return sharedImgs(n); }
  /* 第一次改公共图时把上游连线那张清单复制进 n.sharedImages（像段的「改为自定义」） */
  function ensureSharedArr(n) {
    if (!Array.isArray(n.sharedImages)) n.sharedImages = baseUpstreamImgs(n).slice(0, REF_SLOTS);
    return n.sharedImages;
  }
  /* 公共参考视频 / 音频（与公共图同口径）：n.sharedVideos / n.sharedAudios 为数组时
     以它为准（条目 = node:<画布节点id> 引用或上传 URL，跨段共享、改源节点自动跟随），
     没有该字段时跟随画布上游连线。口型链的驱动母带 = 公共音频第 1 条。 */
  var MEDIA_SLOTS = 3;
  function sharedMediaField(kind) { return kind === 'video' ? 'sharedVideos' : 'sharedAudios'; }
  function sharedMediaCustom(n, kind) { return !!(n && Array.isArray(n[sharedMediaField(kind)])); }
  function baseUpstreamMedia(n, kind) {
    var x = h3();
    var up = x && x.upstreamMedia ? x.upstreamMedia(n.id) : null;
    var list = up && Array.isArray(up[kind + 's']) ? up[kind + 's'] : [];
    return list.map(function (m) { return (m && m.url) || ''; }).filter(Boolean);
  }
  function sharedMediaRefs(n, kind) {
    var f = sharedMediaField(kind);
    if (sharedMediaCustom(n, kind)) {
      var list0 = n[f].map(function (v) { return String(v == null ? '' : v); })
        .filter(Boolean).slice(0, MEDIA_SLOTS);
      if (list0.length || n['_empty_' + f]) return list0;
    }
    return baseUpstreamMedia(n, kind).slice(0, MEDIA_SLOTS);
  }
  /* URL → 节点引用：只有一个画布节点的最终素材与它相同才转 node:<id>，
     多个节点同素材时保留 URL，避免引错节点（引用不复制、也不张冠李戴） */
  function nodeRefOfMediaUrl(url, kind) {
    url = String(url || '');
    var s = st();
    if (!url || !s || !Array.isArray(s.nodes)) return url;
    var hit = null, cnt = 0;
    s.nodes.forEach(function (m) {
      if (!m || String(m.type) === 'longform') return;
      if (nodeMediaUrl(m) === url && (!kind || kindOfUrl(url) === kind)) { hit = m; cnt += 1; }
    });
    return cnt === 1 ? NODE_REF + hit.id : url;
  }
  function ensureSharedMediaArr(n, kind) {
    var f = sharedMediaField(kind);
    if (!Array.isArray(n[f])) {
      n[f] = baseUpstreamMedia(n, kind).slice(0, MEDIA_SLOTS)
        .map(function (u) { return nodeRefOfMediaUrl(u, kind); });
    }
    return n[f];
  }
  function upstreamAudioInfo(n) {
    var refs = sharedMediaRefs(n, 'audio');
    var url = refs.length ? refUrl(refs[0]) : '';
    var name = refs.length ? refName(refs[0]) : '';
    if (!url) url = n.audioUrl || '';
    if (!name && url) {
      try { name = decodeURIComponent(String(url).split('filename=')[1] || '').split('&')[0]; } catch (e) { name = ''; }
      if (!name) name = String(url).split('/').pop() || '';
    }
    return { url: url, name: name };
  }
  function upstreamAudio(n) {
    var info = upstreamAudioInfo(n);
    return info.url || '';
  }
  /* 类型（配方）判定：显式 recipeId 优先；空 = 按节点素材推导
     （有参考图/无参考都多参单采口径，不回落对口型；历史口型链例外，
     推导口径在 canvas-longform.js deriveRecipeId）。
     口型链（drive）必须有驱动音频；多参生视频（condition）按总时长排段、音频可选。 */
  function recOf(n) {
    var l = lf();
    if (l && l.recipeOf) return l.recipeOf(n && n.recipeId, n) || {};
    return {};
  }
  function needsAudio(n) { return recOf(n).audio_required !== false; }
  function isMulti(n) { return !needsAudio(n); }
  function isWhole(n) { return String(recOf(n).orchestration || '') === 'whole'; }
  function typeLabel(n) {
    var r = recOf(n);
    return String(r.menu_label || r.label || (needsAudio(n) ? '数字人对口型' : '多参生视频'));
  }
  function upstreamVideos(n) {
    return sharedMediaRefs(n, 'video').map(refUrl).filter(Boolean);
  }
  function upstreamAudios(n) {
    return sharedMediaRefs(n, 'audio').map(refUrl).filter(Boolean);
  }

  function upstreamAudioItems(n) {
    var seen = {}, out = [];
    sharedMediaRefs(n, 'audio').forEach(function (v) {
      var url = refUrl(v);
      if (!url || seen[url]) return;
      seen[url] = 1;
      out.push({ url: url, name: refName(v) });
    });
    return out;
  }
  /* 后期 post 契约（与 canvas-longform.js 同一口径）：node.post / job.post 同构
     {bgm:{file,volume,loop,fade_in,fade_out}|null,
      subtitle:{burn,style:'vertical'|'vertical-large'|'horizontal',speaker_prefix},
      audio_policy:'keep'|'duck'|'mute'}。postOf 只读归一化，不写节点
     （打开表单不算改动，job.post 才能回填）；updatePost 才落 n.post。 */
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
  function defaultBgm(file) {
    return { file: String(file || ''), volume: 0.3, loop: true, fade_in: 1, fade_out: 2 };
  }
  /* 改动即写 n.post + 存画布；有 job 时防抖 POST /post 同步服务端。
     render=false 给滑杆/秒数输入用：不重建右栏打断拖动，只把分区签名对齐到
     当前值（否则下一拍轮询渲染会因签名过期重建表单）。 */
  function updatePost(n, mut, render) {
    var post = postOf(n);
    mut(post);
    n.post = normalizePost(post);
    saveSoon();
    schedulePostSync(n);
    if (render === false) {
      var el = document.getElementById('lfdDirector');
      if (el && String(d.openNode || '') === String(n.id)) {
        var rr = el.querySelector('[data-lfd-region="right"]');
        if (rr) rr.dataset.sig = rightSig(n);
        var tr = el.querySelector('[data-lfd-region="top"]');
        if (tr) tr.dataset.sig = topSig(n);
        el.dataset.sig = directorSig(n);
      }
    } else {
      forceRender();
    }
    return n.post;
  }
  function schedulePostSync(n) {
    if (!n || !n.jobId) return;
    var key = String(n.id);
    var slot = d.postSync[key] || (d.postSync[key] = { timer: null, dirty: false });
    slot.dirty = true;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = setTimeout(function () {
      slot.timer = null;
      flushPostSync(nodeById(key) || n).catch(function () { /* 已 toast */ });
    }, 600);
  }
  function flushPostSync(n) {
    if (!n || !n.jobId) return Promise.resolve(null);
    var slot = d.postSync[String(n.id)];
    if (!slot || !slot.dirty) return Promise.resolve(null);
    if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
    slot.dirty = false;
    return api('/api/longform/jobs/' + encodeURIComponent(n.jobId) + '/post',
      { post: postOf(n) }).then(function (out) {
      return out || null;
    }).catch(function (e) {
      slot.dirty = true;   /* 失败留脏：下次改动/同步导演稿时重试，合并请求本身也带 post */
      toast('后期设置同步失败：' + errMsg(e) + '（已存到节点，点合并时会再带上）', true);
      throw e;
    });
  }
  function clearPostSync(n) {
    var slot = n && d.postSync[String(n.id)];
    if (!slot) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null; slot.dirty = false;
  }
  /* ---- 素材上传（XHR 真进度 + 失败留档重试）----
     fetch 拿不到上传进度，改 XMLHttpRequest.upload.onprogress；
     状态存 d.uploads（会话态），段卡/BGM 区渲染进度条，失败保留 File 供重试。 */
  function uploadKey(n, idx) { return String(n.id) + ':' + idx; }
  function uploadEntry(n, idx) { return d.uploads[uploadKey(n, idx)] || null; }
  function xhrUpload(url, file, onPct) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      if (xhr.upload && onPct) {
        xhr.upload.onprogress = function (ev) {
          if (ev && ev.lengthComputable && ev.total > 0) onPct(ev.loaded, ev.total);
        };
      }
      xhr.onload = function () {
        var data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = {}; }
        resolve({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, data: data });
      };
      xhr.onerror = function () { reject(new Error('网络错误，上传中断')); };
      xhr.onabort = function () { reject(new Error('上传已取消')); };
      var fd = new FormData();
      fd.append('files', file, file.name || 'upload.bin');
      xhr.send(fd);
    });
  }
  /* 单文件上传：长视频素材接口优先，404/405（旧服务端）退通用上传；
     成功返回服务端 file 行 {url,kind,reused}，失败抛带原因的 Error。 */
  function postUploadFile(file, onPct) {
    return xhrUpload('/api/longform/assets/upload', file, onPct).then(function (res) {
      if (res.status === 404 || res.status === 405) {
        return xhrUpload('/api/upload', file, onPct);
      }
      return res;
    }).then(function (res) {
      if (!res.ok) {
        var det = res.data && res.data.detail;
        throw new Error((det && (det.message || det)) || ('HTTP ' + res.status));
      }
      var f0 = ((res.data && res.data.files) || [])[0];
      if (!f0 || !f0.url) throw new Error('上传没有返回文件地址');
      return f0;
    });
  }
  function uploadStateHtml(n, idx) {
    var u = uploadEntry(n, idx);
    if (!u) return '';
    var key = uploadKey(n, idx);
    var html = '<div class="lfd-upload' + (u.failed.length && !u.busy ? ' bad' : '') +
      '" data-lfd-upload-state="' + esc(key) + '">';
    if (u.busy) {
      html += '<div class="lfd-upload-row"><span data-lfd-upload-txt>上传中 ' +
        u.done + '/' + u.total + ' · ' + u.pct + '%' +
        (u.current ? ' · ' + esc(u.current) : '') + '</span></div>' +
        '<div class="lfd-upload-bar"><i data-lfd-upload-bar style="width:' + u.pct + '%"></i></div>';
    } else if (u.failed.length) {
      html += '<div class="lfd-upload-row"><span>⚠ ' + u.failed.length + ' 个上传失败：' +
        u.failed.map(function (f) {
          return esc(f.name) + '（' + esc(f.error) + '）';
        }).join('；') + '</span>' +
        '<button type="button" class="lfd-mini-btn" data-lfd="upload-retry" data-up-idx="' +
          esc(idx) + '">重试失败项</button>' +
        '<button type="button" class="lfd-mini-btn" data-lfd="upload-dismiss" data-up-idx="' +
          esc(idx) + '">忽略</button></div>';
    }
    return html + '</div>';
  }
  /* 进度回调只就地刷进度条/文字，不整区重建（免得打断正在编辑的提示词）；
     状态条还没挂上 DOM 时才 forceRender。 */
  function paintUpload(n, idx) {
    var u = uploadEntry(n, idx);
    var el = document.querySelector('[data-lfd-upload-state="' + uploadKey(n, idx) + '"]');
    if (!el || !u) { forceRender(); return; }
    var bar = el.querySelector('[data-lfd-upload-bar]');
    var txt = el.querySelector('[data-lfd-upload-txt]');
    if (bar) bar.style.width = u.pct + '%';
    if (txt) {
      txt.textContent = '上传中 ' + u.done + '/' + u.total + ' · ' + u.pct + '%' +
        (u.current ? ' · ' + u.current : '');
    }
  }
  function uploadBgm(n, file) {
    if (!file) return Promise.resolve();
    var idx = 'bgm';
    var u = { nodeId: String(n.id), idx: idx, total: 1, done: 0, pct: 0,
      current: file.name || 'bgm.mp3', busy: true, failed: [] };
    d.uploads[uploadKey(n, idx)] = u;
    forceRender();
    toast('BGM 上传中…');
    return postUploadFile(file, function (loaded, total) {
      u.pct = Math.min(99, Math.round(loaded / total * 100));
      paintUpload(n, idx);
    }).then(function (f0) {
      if (f0.kind && f0.kind !== 'audio') throw new Error('素材类型不匹配：BGM 只收音频');
      updatePost(n, function (post) {
        var keep = post.bgm || defaultBgm('');
        post.bgm = { file: String(f0.url), volume: keep.volume, loop: keep.loop,
          fade_in: keep.fade_in, fade_out: keep.fade_out };
      });
      delete d.uploads[uploadKey(n, idx)];
      forceRender();
      toast('BGM 已选：' + (file.name || String(f0.url).split('/').pop()));
    }).catch(function (e) {
      u.busy = false; u.current = '';
      u.failed = [{ name: file.name || 'bgm.mp3', error: errMsg(e), file: file, slot: -1 }];
      forceRender();
      toast('BGM 上传失败：' + errMsg(e) + '（可在 BGM 区点重试）', true);
    });
  }
  function totalOf(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    if (segs.length && lastEnd(n) > 0) return lastEnd(n);
    /* 多参口径兜底默认 15s：AI 分段/规划/preflight 都读这里，绝不传 0 */
    if (isMulti(n)) return Number(n.totalSeconds || recOf(n).total_seconds || 15);
    return Number(n._audioDuration || n.totalSeconds || 0);
  }
  /* 段质量警告（后端 segment.quality）：容忍 {warnings:[...]} / 直接数组 /
     {issues:[...]} / {ok:false}，条目可为字符串或 {code,message,level}。
     归一成 [{text,level}]，段卡徽标/合并确认共用。 */
  function qualityWarnings(seg) {
    var q = seg && seg.quality;
    if (!q) return [];
    var list = Array.isArray(q) ? q
      : (Array.isArray(q.warnings) ? q.warnings
        : (Array.isArray(q.issues) ? q.issues : []));
    var out = list.map(function (x) {
      if (x == null) return null;
      if (typeof x === 'string') return { text: x, level: 'warn' };
      var text = String(x.message || x.text || x.detail || x.code || '').trim();
      if (!text) return null;
      return { text: text, level: String(x.level || x.severity || 'warn') };
    }).filter(Boolean);
    if (!out.length && !Array.isArray(q) && q.ok === false) {
      out.push({ text: '质量校验未通过', level: 'warn' });
    }
    return out;
  }
  function qualityIdxs(n) {
    var out = [];
    segsOf(n).forEach(function (s, i) {
      if (qualityWarnings(s).length) out.push(i);
    });
    return out;
  }
  /* stale 段（上段成片已变、本段仍用旧锚点）：合并前与质量警告同条确认，
     不闷头把旧锚点段合进一镜到底成片。 */
  function staleIdxs(n) {
    var out = [];
    segsOf(n).forEach(function (s, i) { if (s && s.stale) out.push(i); });
    return out;
  }
  /* 单段显式上限：仅配方声明正数 target_seconds_max 时返回该值；不设上限（H3）返回 0 */
  function recMaxSeconds(n) {
    var raw = n ? recOf(n).target_seconds_max : null;
    var v = Number(raw);
    return (raw != null && raw !== '' && Number.isFinite(v) && v > 0) ? v : 0;
  }
  /* 单段超限：仅当配方显式声明上限时提示；不设上限的配方不再报超 12s */
  function overDur(seg, n) {
    var cap = recMaxSeconds(n);
    return cap > 0 && segDur(seg) > cap + 0.05;
  }
  function overDurBadge(seg, n) {
    if (!overDur(seg, n)) return '';
    var cap = recMaxSeconds(n);
    return '<span class="lfd-badge lfd-overdur" data-lfd-overdur title="单段超过 ' + fmt1(cap) +
      's 上限：生成可能被截断或失败，建议拆成两段衔接">⚠ 超' + fmt1(cap) + 's · ' +
      fmt1(segDur(seg)) + 's</span>';
  }
  function qualitySig(seg) {
    return qualityWarnings(seg).map(function (w) { return w.text; }).join('~');
  }
  function qualityBadgeHtml(seg) {
    var ws = qualityWarnings(seg);
    if (!ws.length) return '';
    var tip = ws.map(function (w) { return w.text; }).join('；');
    return '<span class="lfd-badge lfd-qwarn" data-lfd-qwarn title="质量警告：' +
      esc(tip) + '">⚠ 质量 ' + ws.length + '</span>';
  }
  /* ---- AI质检 / 生成耗时（后端 ai_qc / gen_elapsed_s / job.timing，字段容忍缺失） ---- */
  function segElapsed(seg) {
    var v = seg && (seg.gen_elapsed_s != null ? seg.gen_elapsed_s : seg.genElapsedS);
    v = Number(v);
    return isFinite(v) && v >= 0 && seg && (seg.gen_elapsed_s != null || seg.genElapsedS != null) ? v : null;
  }
  function fmtElapsed(v) {
    v = Number(v);
    if (!isFinite(v) || v < 0) return '';
    if (v < 60) return (Math.round(v * 10) / 10) + 's';
    var m = Math.floor(v / 60), sec = Math.round(v - m * 60);
    if (sec === 60) { m += 1; sec = 0; }
    return m + '分' + (sec < 10 ? '0' : '') + sec + '秒';
  }
  function aiQcOf(x) {
    var q = x && (x.ai_qc || x.aiQc);
    return (q && typeof q === 'object' && !Array.isArray(q)) ? q : null;
  }
  function aiQcVerdict(q) {
    var v = String((q && q.verdict) || '').toLowerCase();
    return ['pass', 'warn', 'fail'].indexOf(v) >= 0 ? v : '';
  }
  function aiQcVerdictLabel(v) {
    return { pass: '通过', warn: '警告', fail: '不通过' }[v] || '';
  }
  function aiQcCls(v) { return v === 'pass' ? 'ok' : (v === 'fail' ? 'bad' : 'warn'); }
  function aiQcScore(q) {
    var v = q && q.score != null ? Number(q.score) : NaN;
    return isFinite(v) ? Math.round(v * 10) / 10 : null;
  }
  function aiQcIssues(q) {
    var list = q && Array.isArray(q.issues) ? q.issues : [];
    return list.map(function (x) {
      if (x == null) return null;
      if (typeof x === 'string') return { type: '', severity: '', message: x };
      var msg = String(x.message || x.text || x.detail || '').trim();
      if (!msg && !x.type) return null;
      return { type: String(x.type || ''), severity: String(x.severity || x.level || ''),
        message: msg || String(x.type) };
    }).filter(Boolean);
  }
  /* 签名：ai_qc 任一可见字段变了都要重画（轮询回填不丢质检结果） */
  function aiQcSig(x) {
    var q = aiQcOf(x);
    if (!q) return '';
    return [aiQcScore(q), aiQcVerdict(q),
      aiQcIssues(q).map(function (it) { return it.severity + ':' + it.type + ':' + it.message; }).join('~'),
      String(q.suggestion || ''), String(q.model || ''), String(q.checked_at || ''),
      q.checks && typeof q.checks === 'object' ? JSON.stringify(q.checks).slice(0, 300) : ''
    ].join('|');
  }
  function aiQcBadgeHtml(x) {
    var q = aiQcOf(x);
    if (!q) return '';
    var v = aiQcVerdict(q), sc = aiQcScore(q);
    if (!v && sc == null) return '';
    var txt = 'AI质检 ' + (sc != null ? sc + '分' : '') +
      (v ? (sc != null ? ' · ' : '') + aiQcVerdictLabel(v) : '');
    var tip = aiQcIssues(q).map(function (it) { return it.message; }).join('；');
    return '<span class="lfd-badge lfd-aiqc-badge ' + aiQcCls(v) + '" data-lfd-aiqc-badge' +
      (tip ? ' title="' + esc(tip) + '"' : '') + '>' + esc(txt) + '</span>';
  }
  function aiQcBusyKey(n, seg) { return String(n && n.id) + ':' + segIdOf(seg); }
  function aiQcBusy(n, seg) { return !!(d.aiQcBusy && d.aiQcBusy[aiQcBusyKey(n, seg)]); }
  function aiQcChecksHtml(q) {
    var c = q && q.checks;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return '';
    var chips = Object.keys(c).map(function (k) {
      var v = c[k];
      if (v == null || typeof v === 'object') return '';
      var txt = typeof v === 'boolean' ? (v ? '✓' : '✕') : String(v);
      return '<span class="lfd-aiqc-check">' + esc(k) + '：' + esc(txt) + '</span>';
    }).filter(Boolean);
    return chips.length ? '<div class="lfd-aiqc-checks">' + chips.join('') + '</div>' : '';
  }
  /* 段卡 / 舞台详情共用的 AI质检面板：有成片才出现；建议只复制、不自动改提示词 */
  function aiQcHtml(n, seg, i, active) {
    if (!seg || !seg.videoFile) return '';
    var q = aiQcOf(seg);
    var busy = aiQcBusy(n, seg);
    var noJob = !n.jobId;
    var btnTxt = busy ? 'AI质检中…' : (q ? '重新AI质检' : 'AI质检');
    var head = '<div class="lfd-aiqc-head"><b>AI质检</b>' + aiQcBadgeHtml(seg) +
      (q && q.model ? '<span class="lfd-aiqc-dim">' + esc(q.model) + '</span>' : '') +
      (q && q.checked_at ? '<span class="lfd-aiqc-dim">' + esc(q.checked_at) + '</span>' : '') +
      '<span class="lfd-sp"></span>' +
      '<button type="button" class="lfd-btn sm" data-lfd="ai-qc" data-idx="' + i + '"' +
      (busy || noJob ? ' disabled' : '') +
      ' title="' + (noJob ? '还没有任务，生成后才能质检' : '对本段成片做 AI 质检（不改提示词、不重烧）') +
      '">' + btnTxt + '</button></div>';
    if (!q) {
      return '<div class="lfd-aiqc" data-lfd-aiqc="' + i + '">' + head +
        '<div class="lfd-aiqc-dim">' + (busy ? '正在质检本段成片…' : '还没质检过本段成片。') +
        '</div></div>';
    }
    var issues = aiQcIssues(q);
    var sug = String(q.suggestion || '').trim();
    return '<div class="lfd-aiqc v-' + (aiQcVerdict(q) || 'warn') + '" data-lfd-aiqc="' + i + '">' + head +
      aiQcChecksHtml(q) +
      (issues.length
        ? '<ul class="lfd-aiqc-issues">' + issues.map(function (it) {
            var sev = String(it.severity || '').toLowerCase();
            var sevTxt = { high: '高', medium: '中', low: '低', error: '错误', warn: '警告',
              warning: '警告', fail: '不通过' }[sev] || it.severity;
            return '<li>' + (sevTxt ? '<span class="lfd-aiqc-sev">' + esc(sevTxt) + '</span>' : '') +
              (it.type ? '<span class="lfd-aiqc-type">' + esc(it.type) + '</span>' : '') +
              '<span>' + esc(it.message) + '</span></li>';
          }).join('') + '</ul>'
        : '<div class="lfd-aiqc-dim">未发现问题。</div>') +
      (sug
        ? '<div class="lfd-aiqc-sug"><span class="lfd-aiqc-sug-txt">建议：' + esc(sug) + '</span>' +
          '<button type="button" class="lfd-btn sm" data-lfd="ai-qc-copy" data-idx="' + i +
          '" title="只复制建议文本，不会自动改提示词">复制建议</button></div>'
        : '') +
      '</div>';
  }
  /* job.timing 优先；后端没给时用各段 gen_elapsed_s 汇总兜底 */
  function timingOf(n) {
    var t = n && (n.jobTiming || n.timing);
    if (t && typeof t === 'object') {
      var total = t.total_elapsed_s != null ? Number(t.total_elapsed_s) : NaN;
      var avg = t.avg_segment_s != null ? Number(t.avg_segment_s) : NaN;
      var done = t.segments_done != null ? Number(t.segments_done) : NaN;
      if (isFinite(total) || isFinite(avg)) {
        return { total: isFinite(total) ? total : null, avg: isFinite(avg) ? avg : null,
          done: isFinite(done) ? done : null };
      }
    }
    var vals = segsOf(n).map(segElapsed).filter(function (v) { return v != null; });
    if (!vals.length) return null;
    var sum = vals.reduce(function (a, b) { return a + b; }, 0);
    return { total: sum, avg: sum / vals.length, done: vals.length };
  }
  function timingText(n) {
    var t = timingOf(n);
    if (!t) return '';
    var parts = [];
    if (t.total != null) parts.push('总耗时 ' + fmtElapsed(t.total));
    if (t.avg != null) parts.push('平均段耗时 ' + fmtElapsed(t.avg));
    return parts.join(' · ');
  }
  function timingSig(n) {
    var t = timingOf(n);
    return t ? [t.total, t.avg, t.done].join('|') : '';
  }
  function candidateImages(n) {
    var s = st(), x = h3(), seen = {}, out = [];
    if (!s || !Array.isArray(s.nodes) || !x || !x.imageVersions) return out;
    s.nodes.forEach(function (m) {
      if (!m || String(m.id) === String(n.id)) return;
      var url = x.finalImageUrl ? x.finalImageUrl(m) : '';
      if (!url || seen[url]) return;
      if (/\.(mp4|webm|mov|mkv|avi|wav|mp3|m4a)(\?|&|$)/i.test(url)) return;
      if (!(x.imageVersions(m) || []).length) return;
      seen[url] = 1;
      out.push({ url: url, name: x.nodeTitle ? x.nodeTitle(m) : String(m.id), id: m.id });
    });
    return out;
  }
  /* 画布上可引用的公共视频/音频节点：只认节点最终素材的类型（引用跟随最终版） */
  function candidateMedia(n, kind) {
    var s = st(), x = h3(), out = [];
    if (!s || !Array.isArray(s.nodes)) return out;
    s.nodes.forEach(function (m) {
      if (!m || String(m.id) === String(n.id) || String(m.type) === 'longform') return;
      var url = nodeMediaUrl(m);
      if (!url || kindOfUrl(url) !== kind) return;
      out.push({ url: url, name: (x && x.nodeTitle ? x.nodeTitle(m) : '') || m.name || String(m.id), id: m.id });
    });
    return out;
  }
  function pendingList(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var out = [];
    segs.forEach(function (s, i) {
      if (!s || s.status !== 'succeeded' || s.stale) out.push(i);
    });
    return out;
  }
  function runLabel(n) {
    if (isActiveStatus(n.jobStatus)) return '运行中…';
    if (isWhole(n)) return n.jobId ? '↻ 整曲重烧' : '▶ 整曲生成';
    if (!n.jobId) return '▶ 生成';
    var pend = pendingList(n);
    if (pend.length) return '▶ 生成（' + pend.length + ' 段待烧）';
    return '↻ 全部重烧';
  }
  function promptPreview(n, seg) {
    var p = String(seg && seg.prompt || '').trim();
    if (p) return p;
    var u = String(h3Prompt(n)).trim();
    return u ? ('统一词：' + u) : '未填提示词（空 = 沿用统一提示词）';
  }
  function segIndexAt(n, pos) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var seg = segs[pos];
    return seg ? Number(seg.index || pos + 1) : pos + 1;
  }
  function idxFromEl(el) {
    var raw = el && el.getAttribute ? el.getAttribute('data-idx') : null;
    if (raw == null || raw === '') return -1;
    var v = Number(raw);
    return isFinite(v) ? v : -1;
  }
  function segAt(n, i) {
    var segs = n && Array.isArray(n.segments) ? n.segments : [];
    return i >= 0 && i < segs.length ? segs[i] : null;
  }
  function isCustom(seg) { return !!seg && (Array.isArray(seg.images) || seg._custom === true); }
  function segRefs(n, seg) {
    if (!seg) return [];
    if (Array.isArray(seg.images)) return seg.images.slice(0, REF_SLOTS);
    if (seg._custom === true) return [];
    return upstreamImgs(n).slice(0, REF_SLOTS);
  }
  function lastEnd(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    return segs.length ? Number(segs[segs.length - 1].end) : 0;
  }

  /* 提示词 token 高亮（底衬用）：<Picture N> / <Subject N> / <d> </d> 原样字符输出，
     只用 inset 阴影上色，不加 padding/margin/字重 —— 和 textarea 里原文逐字等宽，
     底衬与透明字文本框才能严格对齐（打字不飘、光标不歪）。 */
  function tokenizedHtml(text, refsCount) {
    text = String(text == null ? '' : text);
    var out = '', last = 0;
    var re = /<(Picture|Subject)\s+(\d+)>|<\/?d>/g, m;
    while ((m = re.exec(text))) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      var tok = m[0];
      if (m[1] === 'Picture') {
        var n1 = Number(m[2]);
        var miss = !(n1 >= 1 && n1 <= Number(refsCount || 0));
        out += '<span class="lfd-tk pic' + (miss ? ' miss' : '') + '">' + esc(tok) + '</span>';
      } else if (m[1] === 'Subject') {
        out += '<span class="lfd-tk subj">' + esc(tok) + '</span>';
      } else {
        out += '<span class="lfd-tk lyric">' + esc(tok) + '</span>';
      }
      last = m.index + tok.length;
    }
    out += esc(text.slice(last));
    return out;
  }
  function maxPicRef(text) {
    var m, re = /<Picture\s+(\d+)\s*>/gi, mx = 0;
    while ((m = re.exec(String(text || '')))) mx = Math.max(mx, Number(m[1]) || 0);
    return mx;
  }
  function refsVisibleKey(n, i) { return String(n.id) + ':' + i; }
  function visibleSlots(n, seg, i) {
    var stored = Number(d.picksVisible[refsVisibleKey(n, i)]) || REF_SLOTS;
    stored = Math.max(REF_STEP, Math.min(REF_SLOTS, stored));
    var filled = Array.isArray(seg && seg.images) ? seg.images.length : 0;
    /* 填到第 4 张以上自动露到 6 / 9 格（同导演台 3→6→9） */
    var minVis = Math.min(REF_SLOTS, Math.max(REF_STEP, Math.ceil(filled / REF_STEP) * REF_STEP));
    return Math.min(REF_SLOTS, Math.max(stored, minVis));
  }

  /* ------------------------------------------------------------ 卡片：分镜条 / 收起态刻度条 */

  function segsHtml(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    if (!segs.length) {
      return '<div class="lfd-empty">' + (isMulti(n)
        ? '还没有分镜：点「规划分镜」按提示词里的镜头时间码/条目排（没有镜头就 AI 拆，不烧卡），或打开「导演台」手动切点；也可以直接点「生成」。'
        : '还没有分镜：点「规划分镜」按音频自动排（不烧卡），或打开「导演台」手动切点；也可以直接点「生成」让服务端自动切。') +
        '</div>';
    }
    var active = isActiveStatus(n.jobStatus);
    return segs.map(function (s, i) {
      if (!s) return '';
      var sv = String(s.status || 'pending');
      var vf = s.videoFile ? outUrl(s.videoFile) : '';
      var dur = segDur(s);
      var prod = s.produced != null ? Number(s.produced) : null;
      var over = prod != null && prod - dur > 0.5;
      var cls = ['lfd-seg', 'st-' + sv];
      if (d.openNode === n.id && d.sel === i) cls.push('sel');
      if (s.stale) cls.push('stale');
      var custom = Array.isArray(s.images) && s.images.length;
      var refs = custom ? s.images : upstreamImgs(n);
      var thumbInner = vf
        ? '<img src="' + esc(thumb(vf, 360)) + '" alt="" loading="lazy">'
        : '<span>' + (sv === 'running' ? '生成中…' : sv === 'failed' ? '失败' : '待生成') + '</span>';
      var acc = fmt1(dur) + 's';
      if (prod != null) acc += ' → ' + fmt2(prod) + 's';
      var refChips = '';
      if (custom) {
        refChips = '<span class="lfd-seg-refs" title="自定义参考图 ' + s.images.length + ' 张">' +
          s.images.slice(0, 2).map(function (u) { return '<img src="' + esc(thumb(u, 240)) + '" alt="">'; }).join('') +
          (s.images.length > 2 ? '<b>+' + (s.images.length - 2) + '</b>' : '') + '</span>';
      } else if (refs.length) {
        refChips = '<span class="lfd-seg-refs up" title="跟随上游参考图 ' + refs.length + ' 张">' +
          '<img src="' + esc(thumb(refs[0], 240)) + '" alt=""><b>公共</b></span>';
      }
      var pv = promptPreview(n, s);
      var hasOwnPrompt = !!String(s.prompt || '').trim();
      return '<div class="' + cls.join(' ') + '" data-lfd-seg="' + i + '" title="点击打开导演台编辑素材组 ' +
          esc(s.index || i + 1) + '">' +
        '<div class="lfd-thumb"' + (vf ? ' data-lfd-play="' + esc(vf) + '" title="点击播放本段成片"' : '') + '>' +
          thumbInner + refChips + '</div>' +
        '<div class="lfd-seg-meta">' +
          '<span class="lfd-seg-title">' + pad2(s.index || i + 1) + ' · ' +
            fmt2(s.start) + '–' + fmt2(s.end) + '</span>' +
          '<span class="lfd-seg-acc"><i class="lfd-dot"></i>' + esc(statusText(sv)) + ' · ' +
            '<span class="' + (over ? 'lfd-warn' : '') + '">' + esc(acc) + '</span></span>' +
        '</div>' +
        '<div class="lfd-seg-prompt' + (hasOwnPrompt ? ' own' : '') + '">' + esc(pv) + '</div>' +
        (active ? '' : '<button class="lfd-seg-run" data-lfd="seg-run" data-idx="' + i + '" title="' +
          (sv === 'succeeded' ? '重烧本段（只烧这一段）' : '生成/续跑本段') + '">' +
          (sv === 'succeeded' ? '↻' : '▶') + '</button>') +
        (s.stale ? '<span class="lfd-stale" title="上段成片变了，本段仍用旧锚点">⛓锚点已变</span>' : '') +
        '</div>';
    }).join('');
  }

  function miniHtml(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var bars = segs.map(function (s) {
      var cls = ['lfd-mini-seg', 'st-' + String(s.status || 'pending')];
      if (s.stale) cls.push('stale');
      return '<span class="' + cls.join(' ') + '" title="' +
        esc('第 ' + (s.index || '') + ' 段 ' + fmt2(s.start) + '–' + fmt2(s.end) + 's · ' +
          statusText(s.status) + ' · ' + promptPreview(n, s).slice(0, 60)) +
        '" style="flex-grow:' + Math.max(0.2, segDur(s)).toFixed(2) + '"></span>';
    }).join('');
    var active = isActiveStatus(n.jobStatus);
    var lbl = segs.length ? ('分镜 ' + segs.length + ' 段' + (active ? ' · 进行中' : ''))
      : (typeLabel(n) + ' · 未排分镜');
    var run = active
      ? '<button class="lfd-mini-run" disabled title="运行中">…</button>'
      : '<button class="lfd-mini-run' + (!n.jobId || pendingList(n).length ? ' primary' : '') +
        '" data-lfd="run" title="' + esc(runLabel(n)) + '">▶</button>';
    return '<div class="lfd-mini" data-lfd="toggle" data-lfd-root="1" title="展开导演卡">' +
      '<span class="lfd-mini-lbl">' + esc(lbl) + '</span>' +
      '<span class="lfd-minis">' + bars + '</span>' +
      run +
      '<button class="lfd-mini-open" data-lfd="director">导演台</button>' +
      '<button class="lfd-mini-open" data-lfd="toggle">展开 ▾</button></div>';
  }

  function stripHtml(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var active = isActiveStatus(n.jobStatus);
    var multi = isMulti(n);
    var dur = totalOf(n);
    var mode = n.cutMode === 'cuts' ? '手动' : (n.cutMode === 'script' ? '剧本' : '自动');
    var sum = segs.length
      ? ((multi ? '🎬 多参 ' : '♪ 母带 ') + fmt1(dur) + 's · ' + segs.length + ' 段 · 切点 ' + mode +
         (n._draftCuts ? ' · 分镜已改待重排' : ''))
      : (typeLabel(n) + ' · 未排分镜 · 切点 ' + mode + ' · 目标段长 ' + fmt1(n.targetSeconds || 12) + 's' +
         (multi ? ' · 总 ' + fmt1(dur) + 's' : ''));
    var run = active
      ? '<button class="lfd-btn" disabled>运行中…</button>'
      : '<button class="lfd-btn primary" data-lfd="run" title="' + esc(runLabel(n)) + '">' + esc(runLabel(n)) + '</button>';
    return '<div class="lfd-strip" data-lfd-root="1">' +
      '<div class="lfd-strip-head">' +
        '<span class="lfd-sum" title="' + esc(sum) + '">' + esc(sum) + '</span>' +
        '<span class="lfd-sp"></span>' +
        '<button class="lfd-btn" data-lfd="plan"' + (active ? ' disabled' : '') + '>规划分镜</button>' +
        '<button class="lfd-btn" data-lfd="restory"' + (active ? ' disabled' : '') +
          ' title="AI 按原提示词+参考图/视频/音频重新分段衔接；核心剧情/对白/动作/表情保真校验，不改原文">' +
          (d.restory && d.restory.busy && d.restory.nodeId === String(n.id) ? 'AI 重新分镜中…' : 'AI 重新分镜') + '</button>' +
        (n._restoryBackup ? '<button class="lfd-btn" data-lfd="restory-rollback" title="恢复 AI 重新分镜前的原分镜">回滚原分镜</button>' : '') +
        '<button class="lfd-btn" data-lfd="merge"' + (active ? ' disabled' : '') + '>' +
          esc(mergeLabel(n)) + '</button>' +
        '<button class="lfd-btn" data-lfd="director">导演台</button>' +
        run +
        '<button class="lfd-btn" data-lfd="collapse" title="收起导演卡">▸ 收起</button>' +
      '</div>' +
      '<div class="lfd-segs">' + segsHtml(n) + '</div>' +
    '</div>';
  }

  function cardSig(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var ss = segs.map(function (s) {
      return s ? [s.index, s.start, s.end, s.status, s.stale ? 1 : 0, s.produced,
        s.videoFile || '', String(s.prompt || '').length, String(s.prompt || '').slice(0, 20),
        Array.isArray(s.images) ? s.images.map(refUrl).join(',') : 'u'].join(',') : '';
    }).join('|');
    var sel = d.openNode === n.id ? d.sel : -1;
    return [n.expanded ? 1 : 0, n.jobId || '', n.jobStatus || '', n.cutMode || 'auto',
      n.targetSeconds || '', sel, n._draftCuts ? 1 : 0, h3Prompt(n).slice(0, 24),
      upstreamImgs(n).map(refUrl).join(','), mergeLabel(n), ss].join('~');
  }

  function syncCards() {
    var s = st();
    if (!s || !Array.isArray(s.nodes)) return;
    s.nodes.forEach(function (n) {
      if (!isLf(n)) return;
      if (lf() && lf().isChild && lf().isChild(n)) return;
      var el = document.getElementById('n_' + n.id);
      if (!el) return;
      /* 2026-12-20 用户口径：画布长视频节点回到普通视频卡样式——媒体 + 卡内底部操作条
         （canvas-longform.js 的 .lf-parent-foot 管生成/导演台/规划/合并/展开收起/提示词）；
         不再在卡上拉伸 780 宽或塞 192 高的分镜条（旧 .lfd-strip/.lfd-mini 若还残留就清掉，
         函数与样式保留给探针/回退用）。 */
      if (el.classList.contains('lfd-expanded')) el.classList.remove('lfd-expanded');
      var olds = el.querySelectorAll(':scope .h3-card > .lfd-strip, :scope .h3-card > .lfd-mini');
      olds.forEach(function (o) { o.remove(); });
    });
  }

  /* ------------------------------------------------------------ 导演台浮层（原版素材组界面） */

  function ensureDirector() {
    var el = document.getElementById('lfdDirector');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lfdDirector';
      el.setAttribute('data-lfd-root', '1');
      el.hidden = true;
      document.body.appendChild(el);
    }
    return el;
  }

  /* ---- 弹窗层 #lfdModal（挂在 #lfdDirector 内，复用导演台全部样式）----
     预览清单 / 范围确认 / 依赖 / 合并确认 / AI 重新分镜预览统一走这里；
     导演台没开（画布卡直接点生成）时给 #lfdDirector 加 .lfd-only-modal：只显示弹窗，面板隐藏 */
  function modalNodeId() {
    if (d.pf && d.pf.open && d.pf.nodeId) return String(d.pf.nodeId);
    var list = [d.scopeConfirm, d.depConfirm, d.mergeConfirm, d.restory];
    for (var k = 0; k < list.length; k++) {
      if (list[k] && list[k].nodeId) return String(list[k].nodeId);
    }
    return '';
  }
  function ensureModal() {
    var el = document.getElementById('lfdModal');
    if (el) return el;
    var host = ensureDirector();
    el = document.createElement('div');
    el.id = 'lfdModal';
    el.className = 'lfd-modal';
    el.hidden = true;
    host.appendChild(el);
    return el;
  }
  /* 点遮罩 / 按 Esc：按优先级关掉当前这一张弹窗（不清其他状态） */
  function closeModalCard() {
    if (d.pf && d.pf.open) { d.pf.open = false; }
    else if (d.scopeConfirm) { d.scopeConfirm = null; d.depConfirm = null; }
    else if (d.depConfirm) { d.depConfirm = null; }
    else if (d.mergeConfirm) { d.mergeConfirm = null; }
    else if (d.restory && !d.restory.busy) { d.restory = null; }
  }
  function modalHtmlOf(n) {
    if (!n) return '';
    if (d.pf && d.pf.open && String(d.pf.nodeId) === String(n.id)) {
      var pfh = preflightHtml(n);
      if (pfh) return pfh;
    }
    return noticeModalCards(n);
  }
  function renderModal() {
    var el = ensureModal();
    var mid = modalNodeId();
    var n = mid ? nodeById(mid) : null;
    var html = (n && isLf(n)) ? modalHtmlOf(n) : '';
    if (!html) {
      if (!el.hidden) { el.hidden = true; el.innerHTML = ''; el.dataset.sig = ''; }
      return false;
    }
    if (el.dataset.sig === html && !el.hidden) return true;
    el.innerHTML = html;
    el.dataset.sig = html;
    el.hidden = false;
    return true;
  }

  function segRefPool(n, seg) {
    return {
      /* 池子给 UX 模块（提示词胶囊 / 引用条）直接用：refs → 节点当前素材 URL */
      images: segRefs(n, seg).map(refUrl).filter(Boolean),
      videos: isMulti(n) ? upstreamVideos(n) : [],
      audios: isMulti(n) ? upstreamAudios(n) : (upstreamAudio(n) ? [upstreamAudio(n)] : [])
    };
  }
  function globalRefPool(n) {
    return {
      images: upstreamImgs(n).slice(0, REF_SLOTS).map(refUrl).filter(Boolean),
      videos: isMulti(n) ? upstreamVideos(n) : [],
      audios: isMulti(n) ? upstreamAudios(n) : (upstreamAudio(n) ? [upstreamAudio(n)] : [])
    };
  }
  /* 真实引用关系清单：把当前提示词实际可用的 <Picture N> / <Video N> / <Audio N>
     全部列出，标清每张图/音/视频来自「公共」还是「本段」以及在正文里被引用了几次。 */
  function refMapEntries(n, seg) {
    var sharedSet = {};
    sharedImgs(n).forEach(function (r) { if (r) sharedSet[String(r)] = true; });
    var rawImgs = seg ? segRefs(n, seg) : sharedImgs(n);
    var customSeg = !!(seg && isCustom(seg));
    var out = [];
    var pi = 0;
    rawImgs.forEach(function (r) {
      var u = refUrl(r);
      if (!u) return;
      pi += 1;
      var src = (!seg || !customSeg) ? '公共' : (sharedSet[String(r)] ? '公共' : '本段');
      out.push({ kind: 'picture', idx: pi, code: 'P' + pi, token: '<Picture ' + pi + '>',
        url: u, name: refName(r), source: src });
    });
    if (isMulti(n)) {
      var vi = 0;
      sharedMediaRefs(n, 'video').forEach(function (r) {
        var u = refUrl(r);
        if (!u) return;
        vi += 1;
        out.push({ kind: 'video', idx: vi, code: 'V' + vi, token: '<Video ' + vi + '>',
          url: u, name: refName(r), source: '公共' });
      });
    }
    var ai = 0;
    var rawAuds = isMulti(n) ? sharedMediaRefs(n, 'audio')
      : (sharedMediaRefs(n, 'audio').slice(0, 1));
    rawAuds.forEach(function (r) {
      var u = refUrl(r);
      if (!u) return;
      ai += 1;
      out.push({ kind: 'audio', idx: ai, code: 'A' + ai, token: '<Audio ' + ai + '>',
        url: u, name: refName(r), source: '公共' });
    });
    return out;
  }
  function refMapHtml(n, seg, text, idxAttr) {
    var entries = refMapEntries(n, seg);
    var U = ux();
    var usage = U && U.refUsage ? U.refUsage(text || '', seg ? segRefPool(n, seg) : globalRefPool(n)) : { list: [], lack: 0 };
    var usedMap = {};
    (usage.list || []).forEach(function (x) { usedMap[x.kind + ':' + x.idx] = x.n || 0; });
    var missingChips = (usage.list || []).filter(function (x) { return !x.url; }).map(function (x) {
      return '<span class="lfd-rm-chip is-missing" title="' + esc('正文引用了 ' + x.code + '，但当前没有对应素材') + '">' +
        '<span class="lfd-rm-ico">!</span><em>' + esc(x.code) + '</em><span class="lfd-rm-nm">缺失</span></span>';
    });
    if (!entries.length && !missingChips.length) {
      return '<div class="lfd-refmap is-empty">暂无参考素材：可在「公共素材」或「本段参考图」中添加后点击插入引用</div>';
    }
    var chips = entries.map(function (e) {
      var cnt = usedMap[e.kind + ':' + e.idx] || 0;
      var shortNm = String(e.name || '').replace(/\.[^.]+$/, '').slice(0, 10);
      var media = e.kind === 'picture'
        ? '<img src="' + esc(thumb(e.url, 64)) + '" data-zoom-src="' + esc(e.url) + '" data-zoom-code="' + esc(e.code) + '" alt="" draggable="false">'
        : '<span class="lfd-rm-ico">' + (e.kind === 'audio' ? '♪' : '▶') + '</span>';
      var tip = e.token + ' · ' + e.name + '（来源：' + e.source + '）' +
        (cnt ? (' · 已引用 ' + cnt + ' 次，点击插入，Shift+点击定位') : ' · 未引用，点击插入到光标处');
      return '<button type="button" class="lfd-rm-chip' + (cnt ? ' is-used' : '') + (e.source === '本段' ? ' is-own' : ' is-shared') +
        '" data-lfd-ux="refhit" data-idx="' + esc(idxAttr) + '" data-kind="' + e.kind + '" data-num="' + e.idx + '" title="' + esc(tip) + '">' +
        media + '<em>' + esc(e.code) + '</em>' +
        '<span class="lfd-rm-src">' + esc(e.source) + '</span>' +
        (shortNm ? '<span class="lfd-rm-nm">' + esc(shortNm) + '</span>' : '') +
        (cnt ? '<b>×' + cnt + '</b>' : '') + '</button>';
    });
    return '<div class="lfd-refmap"><span class="lfd-rm-lbl">引用映射</span>' +
      chips.join('') + missingChips.join('') + '</div>';
  }
  function chainStats(n) {
    var segs = segsOf(n);
    var total = Math.max(0, segs.length - 1);
    if (!total) return { chained: 0, total: 0 };
    var master = n.continuityEnabled !== false;
    var chained = 0;
    for (var k = 1; k < segs.length; k++) {
      if (master && segs[k] && segs[k].anchor !== false) chained += 1;
    }
    return { chained: chained, total: total };
  }

  function rulerHtml(total, stagePx) {
    var U = ux();
    var dur = Math.max(0.1, Number(total) || 1);
    var pxPerSec = Math.max(2, (stagePx || 1200) / dur);
    var step = U ? U.pickRulerStep(pxPerSec) : { major: 5, minor: 1 };
    var ticks = '';
    if (step.minor < step.major) {
      var nm = Math.floor(dur / step.minor + 1e-6);
      for (var m = 0; m <= nm; m++) {
        var sm = m * step.minor;
        if (Math.abs(sm % step.major) < 1e-4) continue;
        var pm = (sm / dur) * 100;
        if (pm > 100) continue;
        ticks += '<i class="lfd-tick-min" style="left:' + pm.toFixed(3) + '%"></i>';
      }
    }
    var nM = Math.floor(dur / step.major + 1e-6);
    for (var k = 0; k <= nM; k++) {
      var s = k * step.major;
      var p = (s / dur) * 100;
      if (p > 100) continue;
      var lbl = U ? U.fmtRuler(s) : (s === 0 ? '0' : s + 's');
      ticks += '<i class="lfd-tick-maj" style="left:' + p.toFixed(3) + '%"><em>' + esc(lbl) + '</em></i>';
    }
    return ticks;
  }

  function timelineHtml(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    if (!segs.length) {
      return '<div class="lfd-tl-empty">' + (isMulti(n)
        ? '还没有分镜：点顶栏「规划分镜」按提示词里的镜头时间码/镜头条目排（没镜头就 AI 拆；没写剧本才按总时长均分），或在下方切点条切到「手动切点」填秒数后点「按切点重排」。'
        : '还没有分镜：点顶栏「规划分镜」按音频闭口/气口自动排段（不烧卡、秒回），或在下方切点条切到「手动切点」填秒数后点「按切点重排」。') +
        '</div>';
    }
    var U = ux();
    var total = Math.max(0.1, lastEnd(n) || totalOf(n) || 1);
    var zoom = Math.max(1, Math.min(6, Number(d.zoom) || 1));
    var masterChain = n.continuityEnabled !== false;
    var active = isActiveStatus(n.jobStatus);
    var phPct = Math.max(0, Math.min(100, ((Number(d.playhead) || 0) / total) * 100));
    var viewport = Math.max(300, window.innerWidth - 26);
    var stagePx = Math.round((d.trackFit ? viewport : Math.max(viewport, 92 * segs.length)) * zoom);
    var ranges = '', clips = '', seams = '', joints = '';
    var accFrames = 0;
    segs.forEach(function (seg, i) {
      var sv = String(seg.status || 'pending');
      var st0 = Number(seg.start || 0), en = Number(seg.end || 0);
      var dur = Math.max(0.05, segDur(seg));
      var leftPct = (st0 / total) * 100;
      var widthPct = (dur / total) * 100;
      var frames = U ? U.alignFrames(dur, 24) : Math.round(dur * 24);
      var f0 = accFrames + 1, f1 = accFrames + frames;
      accFrames = f1;
      ranges += '<div class="lfd-range-item' + (d.sel === i ? ' sel' : '') + '" data-lfd-range="' + i +
        '" style="left:' + leftPct.toFixed(4) + '%;width:' + widthPct.toFixed(4) + '%" title="' +
        esc(fmt2(st0) + '–' + fmt2(en) + 's · 约 ' + f0 + '-' + f1 + 'f') + '">' +
        '<span>' + fmt1(st0) + '–' + fmt1(en) + 's</span><em>' + f0 + '-' + f1 + 'f</em></div>';

      var rf = segRefs(n, seg);
      var mediaHtml = '';
      if (seg.videoFile) {
        var vu = thumb(outUrl(seg.videoFile), 640);
        mediaHtml = '<div class="lfd-clip-strip"><img src="' + esc(vu) + '" alt="" draggable="false"></div>';
      } else if (rf.length) {
        var tiles = rf.slice(0, 4);
        mediaHtml = '<div class="lfd-clip-strip">' + tiles.map(function (u) {
          return '<img src="' + esc(thumb(u, 360)) + '" alt="" draggable="false">';
        }).join('') + '</div>';
      } else {
        mediaHtml = '<span class="lfd-clip-nomedia"></span>';
      }
      var cls = ['lfd-clip', 'c' + (i % 8)];
      if (d.sel === i) cls.push('sel');
      if (sv === 'running') cls.push('is-run');
      if (sv === 'failed') cls.push('is-bad');
      if (seg.stale) cls.push('stale');
      if (seg.editLocked === true) cls.push('is-locked');
      if (i > 0 && (!masterChain || seg.anchor === false)) cls.push('is-cut');
      var stc = sv === 'succeeded' ? 'ok' : (sv === 'running' ? 'run' : (sv === 'failed' ? 'bad' : 'idle'));
      var stT = sv === 'succeeded' ? '✓' : (sv === 'running' ? '●' : (sv === 'failed' ? '!' : '·'));
      var pSnip = String(seg.prompt || '').trim().replace(/\s+/g, ' ');
      clips += '<div class="' + cls.join(' ') + '" data-lfd-clip="' + i + '" style="left:' +
          leftPct.toFixed(4) + '%;width:' + widthPct.toFixed(4) + '%" title="' +
          esc('素材组 ' + (seg.index || i + 1) + ' · ' + fmt2(st0) + '–' + fmt2(en) +
            's（' + fmt2(dur) + 's）· ' + statusText(sv) +
            (i > 0 ? (masterChain && seg.anchor !== false ? ' · 衔接上段' : ' · 独立硬切') : '') +
            (seg.stale ? ' · 锚点已变' : '') + ' · 拖拽可调换顺序') + '">' +
        mediaHtml +
        '<span class="lfd-clip-range">S' + esc(seg.index || i + 1) + ' · ' + fmt1(dur) + 's</span>' +
        (seg.editLocked === true ? '<span class="lfd-clip-lock" title="已锁定：可预览、复制，不可替换">🔒 锁</span>' : '') +
        '<span class="lfd-clip-st ' + stc + '">' + stT + '</span>' +
        '<div class="lfd-clip-foot"><span class="lfd-clip-name">' +
          esc(pSnip ? pSnip.slice(0, 32) : ('素材组 ' + (seg.index || i + 1))) +
          '</span><span class="lfd-clip-meta">' + fmt1(dur) + 's</span></div>' +
      '</div>';

      if (i > 0) {
        var cutPct = (st0 / total) * 100;
        if (!active) {
          seams += '<div class="lfd-seam" data-lfd-seam="' + (i - 1) + '" style="left:' + cutPct.toFixed(4) +
            '%" title="左右拖动调整第 ' + i + '/' + (i + 1) + ' 段切点（当前 ' + fmt2(st0) + 's）"><i></i></div>';
        }
        var chained = masterChain && seg.anchor !== false;
        joints += '<button type="button" class="lfd-joint' + (chained ? ' on' : '') +
          '" data-lfd-joint="' + i + '" style="left:' + cutPct.toFixed(4) + '%"' + (active || seg.editLocked ? ' disabled' : '') +
          ' title="' + esc(chained
            ? ('S' + i + '↔S' + (i + 1) + ' 已衔接（锚点接续上段画面）· 点击切换为独立硬切')
            : ('S' + i + ' ✂ S' + (i + 1) + ' 独立硬切（换景不继承上段）· 点击单独开启本处衔接')) + '">' +
          '<span>S' + i + (chained ? '🔗' : '✂') + 'S' + (i + 1) + '</span></button>';
      }
    });
    return '<div class="lfd-tl-stage" style="width:' + (zoom * 100).toFixed(1) + '%" data-total="' + total.toFixed(4) + '">' +
      '<div class="lfd-ruler" data-lfd-ruler="1" title="点击或拖动标尺移动播放头">' + rulerHtml(total, stagePx) + '</div>' +
      '<div class="lfd-ranges">' + ranges + '</div>' +
      '<div class="lfd-track">' + clips + seams + joints + '</div>' +
      '<div class="lfd-playhead" style="left:' + phPct.toFixed(4) + '%" data-lfd-playhead="1"><i></i></div>' +
      '<div class="lfd-drag-hud" hidden></div>' +
    '</div>';
  }

  function tlBarHtml(n, active) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var U = ux();
    var total = Math.max(0, lastEnd(n) || totalOf(n) || 0);
    var audUrl = upstreamAudio(n);
    var playing = !!(U && U.audioPlaying && U.audioPlaying());
    var tc = (U ? U.fmtTimecode(d.playhead) : fmt1(d.playhead) + 's') + ' / ' +
      (U ? U.fmtTimecode(total) : fmt1(total) + 's');
    var zoom = Math.max(1, Math.min(6, Number(d.zoom) || 1));
    return '<div class="lfd-tlbar">' +
      (audUrl ? '<button type="button" class="lfd-mini-btn' + (playing ? ' on' : '') +
        '" data-lfd="audio-toggle" title="从红线播放头试听母带音频">' +
        (playing ? '⏸ 暂停' : '▶ 试听') + '</button>' : '') +
      '<span class="lfd-tc" data-lfd-tc>' + esc(tc) + '</span>' +
      '<button type="button" class="lfd-mini-btn" data-lfd="split-playhead"' +
        (active || !segs.length ? ' disabled' : '') +
        ' title="在红色播放头当前位置切开所在素材组">✂ 播放头切分</button>' +
      '<span class="lfd-tl-hint">拖黄条调切点 · 拖段块调顺序 · 点 S1↔S2 切衔接/硬切</span>' +
      '<span class="lfd-sp"></span>' +
      '<button type="button" class="lfd-mini-btn" data-lfd="zoom-fit" aria-pressed="' + !!d.trackFit + '" title="切换全片概览 / 分镜详情">适配</button>' +
      '<label class="lfd-zoom-ctl" title="缩放时间轴"><span>缩放</span>' +
        '<input type="range" min="1" max="6" step="0.2" value="' + zoom.toFixed(1) + '" data-lfd-zoom>' +
        '<b data-lfd-zoom-val>' + zoom.toFixed(1) + '×</b></label>' +
    '</div>';
  }

  function inheritRefsHtml(up, segIdx) {
    return up.map(function (u, k) {
      var ins = segIdx != null
        ? '<span class="ins" data-lfd="ins-ref" data-idx="' + segIdx + '" data-k="' + k +
            '" title="把 <Picture ' + (k + 1) + '> 插入提示词光标处">+P' + (k + 1) + '</span>'
        : '';
      return '<div class="lfd-ref has-img inherit" data-zoom-src="' + esc(refUrl(u)) + '" data-zoom-code="P' + (k + 1) +
        '" title="公共参考图 图片' + (k + 1) + '（悬停放大 · 点 +P' + (k + 1) + ' 插入提示词）">' +
        '<img src="' + esc(thumb(u, 240)) + '" alt="" draggable="false">' +
        '<span class="dot"></span><span class="cap">图片' + (k + 1) + '</span>' + ins + '</div>';
    }).join('');
  }

  function pickerHtml(n, seg, i, curRefs, active) {
    if (d.picker !== i) return '';
    var cands = candidateImages(n);
    var curUrls = curRefs.map(refUrl);
    var target = d.pickSlot >= 0 ? ('图片' + (d.pickSlot + 1)) : ('图片' + (curRefs.length + 1));
    var grid = cands.length ? '<div class="lfd-picker-grid">' + cands.map(function (c) {
      var at = curRefs.indexOf(NODE_REF + c.id);
      if (at < 0) at = curUrls.indexOf(c.url);
      return '<div class="lfd-pick' + (at >= 0 ? ' on' : '') + '" data-lfd="pick-img" data-idx="' + i +
        '" data-url="' + esc(c.url) + '" data-node-id="' + esc(c.id) + '" data-zoom-src="' + esc(c.url) + '" data-zoom-code="' + esc(c.name || '') +
        '" title="' + esc((c.name || '') + ' · ' + (at >= 0 ? ('已选 图片' + (at + 1)) : '点击加入')) + '">' +
        '<img src="' + esc(thumb(c.url, 220)) + '" alt="" draggable="false">' +
        '<span class="lfd-pick-n">' + (at >= 0 ? (at + 1) : '') + '</span></div>';
    }).join('') + '</div>' : '<div class="lfd-picker-empty">画布上没有其它图片节点；可点「上传本地」从本机选图。</div>';
    return '<div class="lfd-picker">' +
      '<div class="lfd-picker-head"><span class="lfd-picker-title">选画布图片 → ' + esc(target) + '</span>' +
        '<span class="lfd-sp"></span>' +
        '<label class="lfd-mini-btn' + (active ? ' disabled' : '') + '">上传本地' +
          '<input type="file" accept="image/*" multiple hidden data-lfd-upload data-idx="' + i +
          '" data-slot="' + (d.pickSlot >= 0 ? d.pickSlot : -1) + '"' + (active ? ' disabled' : '') + '></label>' +
        '<button class="lfd-mini-btn" data-lfd="close-picker">关闭</button>' +
      '</div>' + grid + '</div>';
  }

  function refsSecHtml(n, seg, i, active) {
    var custom = isCustom(seg);
    var up = upstreamImgs(n).slice(0, REF_SLOTS);
    var curRefs = custom ? (Array.isArray(seg.images) ? seg.images.slice(0, REF_SLOTS) : []) : up;
    var dis = active ? ' disabled' : '';
    var head = '<div class="lfd-sec-head">' +
      '<span class="lfd-sec-title">参考图</span>' +
      '<span class="lfd-sec-actions">' +
        '<span class="lfd-count">' + curRefs.length + '/' + REF_SLOTS + '</span>' +
        '<button class="lfd-mini-btn" data-lfd="pick-start" data-idx="' + i + '"' +
          (active || curRefs.length >= REF_SLOTS ? ' disabled' : '') +
          ' title="从画布图片节点挑图（追加/替换）">选画布图</button>' +
        '<label class="lfd-mini-btn' + (active ? ' disabled' : '') + '" title="上传本地图片（追加）">上传' +
          '<input type="file" accept="image/*" multiple hidden data-lfd-upload data-idx="' + i +
          '" data-slot="-1"' + dis + '></label>' +
      '</span></div>';

    var body;
    if (!custom) {
      body = '<div class="lfd-refs-wrap" data-lfd-drop data-idx="' + i + '" data-slot="-1">' +
        (up.length ? '<div class="lfd-inherit"><div class="lfd-inherit-cap">跟随公共参考图（上游连线 ' + up.length +
          ' 张，按顺序编号）</div><div class="lfd-refs">' + inheritRefsHtml(up, i) + '</div></div>'
          : '<div class="lfd-ref-empty-hint">还没有公共参考图：把图片节点连到长视频节点上游，或点「改为自定义」单独挑图。</div>') +
      '</div>';
    } else {
      var arr = curRefs;
      var visible = visibleSlots(n, seg, i);
      var cells = '';
      for (var k = 0; k < REF_SLOTS; k++) {
        var hidden = k >= visible ? ' lfd-hidden' : '';
        if (k < arr.length) {
          cells += '<div class="lfd-ref has-img' + hidden + '" data-lfd="slot-pick" data-idx="' + i +
            '" data-slot="' + k + '" data-zoom-src="' + esc(refUrl(arr[k])) + '" data-zoom-code="P' + (k + 1) +
            '" draggable="' + (active ? 'false' : 'true') + '" data-ref-drag="' + i + ':' + k +
            '" title="点击替换 · 拖拽换序 · Shift+点击插入 <Picture ' + (k + 1) + '>">' +
            '<img src="' + esc(thumb(arr[k], 240)) + '" alt="" draggable="false">' +
            '<span class="dot"></span><span class="cap">图片' + (k + 1) + '</span>' +
            '<span class="ins" data-lfd="ins-ref" data-idx="' + i + '" data-k="' + k +
              '" title="插入 <Picture ' + (k + 1) + '>">+P' + (k + 1) + '</span>' +
            '<span class="x" data-lfd="rm-ref" data-idx="' + i + '" data-k="' + k + '" title="移除 图片' + (k + 1) + '">×</span>' +
            '</div>';
        } else {
          cells += '<div class="lfd-ref' + hidden + '" data-lfd="slot-pick" data-idx="' + i + '" data-slot="' + k +
            '" data-ref-drag="' + i + ':' + k +
            '" title="点击选图 / 上传 图片' + (k + 1) + '"><span class="cap">图片' + (k + 1) + '</span></div>';
        }
      }
      body = '<div class="lfd-refs-wrap" data-lfd-drop data-idx="' + i + '" data-slot="-1">' +
        '<div class="lfd-refs">' + cells + '</div>' +
        (visible >= REF_SLOTS
          ? '<button class="lfd-refs-toggle" data-lfd="more-slots" data-idx="' + i + '">收起参考图</button>'
          : '<button class="lfd-refs-toggle" data-lfd="more-slots" data-idx="' + i + '">展开更多（' +
            visible + '/' + REF_SLOTS + '）</button>') +
      '</div>';
    }

    var noRef = custom && seg.refMode === 'none' && !curRefs.length;
    var foot = custom
      ? '<div class="lfd-refs-foot"><span class="lfd-refs-hint">' +
          (noRef ? '本段显式「无参考」：不继承公共参考图，也不发送参考图槽。' :
            ('自定义参考图可拖拽换序，点 +P1 插入引用（当前 ' + curRefs.length + ' 张）。')) +
          '</span>' +
          (noRef ? '' : '<button class="lfd-mini-btn" data-lfd="noref-refs" data-idx="' + i + '"' + dis +
            ' title="本段不使用任何参考图（不继承公共图）">无参考</button>') +
          '<button class="lfd-mini-btn" data-lfd="up-refs" data-idx="' + i +
          '"' + dis + '>恢复跟随公共</button></div>'
      : '<div class="lfd-refs-foot"><span class="lfd-refs-hint">没改自定义时跟随公共参考图（' + up.length +
          ' 张）；点「改为自定义」可单独增删/换序。</span>' +
          '<button class="lfd-mini-btn" data-lfd="noref-refs" data-idx="' + i + '"' + dis +
          ' title="本段不使用任何参考图（不继承公共图）">无参考</button>' +
          '<button class="lfd-mini-btn" data-lfd="custom-refs" data-idx="' + i + '"' + dis +
          '>改为自定义</button></div>';

    return '<div class="lfd-sec lfd-refs-sec">' + head + uploadStateHtml(n, i) + body +
      pickerHtml(n, seg, i, curRefs, active) + foot + '</div>';
  }

  function videosSecHtml(n, segIdx) {
    if (!isMulti(n)) return '';
    var vids = upstreamVideos(n);
    function nm(u) {
      try { return decodeURIComponent(String(u).split('filename=')[1] || '').split('&')[0]; }
      catch (e) { return ''; }
    }
    var rows = vids.map(function (u, k) {
      var name = nm(u);
      return '<div class="lfd-audio-row" title="' + esc(u) + '"><span class="lfd-audio-ico">▶</span>' +
        '<span class="lfd-audio-name">视频' + (k + 1) + (name ? ' · ' + esc(name) : '') + '</span>' +
        (segIdx != null ? '<span class="ins" data-lfd="ins-gmedia-seg" data-kind="video" data-idx="' + segIdx +
          '" data-k="' + k + '" title="把 &lt;Video ' + (k + 1) + '&gt; 插入本段提示词光标处">+V' + (k + 1) + '</span>' : '') +
        '</div>';
    }).join('');
    return '<div class="lfd-sec lfd-videos">' +
      '<div class="lfd-sec-head"><span class="lfd-sec-title">参考视频</span><span class="lfd-sp"></span>' +
        '<span class="lfd-count">' + vids.length + '/3</span></div>' +
      (vids.length ? rows
        : '<div class="lfd-tok-hint">（可选）在右栏「公共素材」里选画布视频节点引用或上传 1–3 条：给动作 / 运镜 / 角色表演作参考，各段共享。</div>') +
      '</div>';
  }

  function audioSecHtml(n, segIdx) {
    var info = upstreamAudioInfo(n);
    if (!needsAudio(n)) {
      var auds = upstreamAudios(n);
      var arows = auds.map(function (u, k) {
        var nm = '';
        try { nm = decodeURIComponent(String(u).split('filename=')[1] || '').split('&')[0]; } catch (e2) { nm = ''; }
        return '<div class="lfd-audio-row" title="' + esc(u) + '"><span class="lfd-audio-ico">♪</span>' +
          '<span class="lfd-audio-name">音频' + (k + 1) + (nm ? ' · ' + esc(nm) : '') + '</span>' +
          (segIdx != null ? '<span class="ins" data-lfd="ins-gmedia-seg" data-kind="audio" data-idx="' + segIdx +
            '" data-k="' + k + '" title="把 &lt;Audio ' + (k + 1) + '&gt; 插入本段提示词光标处">+A' + (k + 1) + '</span>' : '') +
          '</div>';
      }).join('');
      return '<div class="lfd-sec lfd-audio">' +
        '<div class="lfd-sec-head"><span class="lfd-sec-title">参考音频（音色条件）</span><span class="lfd-sp"></span>' +
          '<span class="lfd-count">' + auds.length + '/3</span></div>' +
        (auds.length ? arows
          : '<div class="lfd-audio-row"><span class="lfd-audio-ico">♪</span>' +
            '<span class="lfd-audio-name">（可选）没接参考音频</span></div>') +
        '<div class="lfd-tok-hint">多参生视频不靠驱动音轨：在「公共素材」里引用/上传音频时当音色参考（模型照音色说台词），不接也能生成；成片保留模型自带音轨。</div>' +
        '</div>';
    }
    var dur = Number(n._audioDuration || lastEnd(n) || 0);
    return '<div class="lfd-sec lfd-audio">' +
      '<div class="lfd-sec-head"><span class="lfd-sec-title">驱动音频</span><span class="lfd-sp"></span>' +
        '<span class="lfd-count">母带 ' + fmt1(dur) + 's</span></div>' +
      '<div class="lfd-audio-row"><span class="lfd-audio-ico">♪</span>' +
        '<span class="lfd-audio-name" title="' + esc(info.url || '') + '">' +
          esc(info.name || '（未接音频：在「公共素材」里选音频节点引用或上传整曲母带）') + '</span></div>' +
      '<div class="lfd-tok-hint">整曲母带按切点自动切成每段驱动音；口型贴轨逐字对上。</div>' +
      '</div>';
  }

  function aiBarModelSelectHtml(n) {
    var list = Array.isArray(aiModelsCache) ? aiModelsCache : [];
    if (!list.length) return '';
    var cur = selectedAiModel(n);
    var curKey = cur.provider && cur.model ? (cur.provider + '/' + cur.model) : '';
    var opts = list.map(function (m) {
      var k = String(m.provider || '') + '/' + String(m.model || '');
      return '<option value="' + esc(k) + '"' + (k === curKey ? ' selected' : '') + '>' +
        esc(m.label || (m.provider + ' · ' + m.model)) + '</option>';
    }).join('');
    return '<select class="lfd-ai-model-sel" data-lfd-ai-model="1" title="AI 提示词改写与 AI 分镜共用此大模型">' + opts + '</select>';
  }

  function aiBarHtml(idxAttr, active, undoKey, n) {
    if (active) return '';
    var U = ux();
    var canUndo = !!(U && U.hasUndo && U.hasUndo(undoKey));
    return '<div class="lfd-ai-bar">' +
      '<span class="lfd-ai-tag">AI</span>' +
      '<button type="button" class="lfd-ai-btn" data-lfd-ai="expand" data-idx="' + esc(idxAttr) + '" title="把短想法扩成可生成的镜头提示词">扩写</button>' +
      '<button type="button" class="lfd-ai-btn" data-lfd-ai="adapt" data-idx="' + esc(idxAttr) + '" title="改写成 H3 六段式结构">H3 适配</button>' +
      '<button type="button" class="lfd-ai-btn" data-lfd-ai="translate" data-idx="' + esc(idxAttr) + '" title="中英互译（保留占位符）">翻译</button>' +
      '<button type="button" class="lfd-ai-btn" data-lfd-ai="polish" data-idx="' + esc(idxAttr) + '" title="理顺镜头与动词，不新增事实">润色</button>' +
      '<span class="lfd-ai-sep"></span>' +
      aiBarModelSelectHtml(n) +
      '<button type="button" class="lfd-ai-btn" data-lfd="tpl-prompt" data-idx="' + esc(idxAttr) + '" title="插入 H3 六段式模板">模板</button>' +
      '<button type="button" class="lfd-ai-btn lfd-ai-agent" data-lfd="ask-agent" data-idx="' + esc(idxAttr) + '" title="带着当前镜头与提示词上下文打开 AI 助手对话">💬 AI 助手</button>' +
      (canUndo ? '<button type="button" class="lfd-ai-btn undo" data-lfd="undo-prompt" data-idx="' + esc(idxAttr) + '" title="撤回上次 AI 改写">撤销</button>' : '') +
      '<span class="lfd-ai-tip">输入 @ 选参考图 · 点上方映射胶囊插入</span>' +
    '</div>';
  }


  /* 提示词框高度优化：长词默认只显 2 行（展开按钮看全文、聚焦编辑自动展开、
     失焦收回，显式展开后不收）；短词框高随内容收缩，不再固定 225px 占屏。 */
  function promptUnits(text) {
    var u = 0, t = String(text || '');
    for (var k = 0; k < t.length; k++) u += t.charCodeAt(k) > 255 ? 1 : 0.55;
    return u;
  }
  function promptIsLong(text) {
    var t = String(text || '');
    return promptUnits(t) > 110 || t.split('\n').length > 3;
  }
  function promptFoldBtn(key, text) {
    if (!promptIsLong(text)) return '';
    var open = !!(d.promptOpen && d.promptOpen[key]);
    return '<button type="button" class="lfd-link lfd-prompt-fold" data-lfd="prompt-fold" data-pkey="' +
      esc(key) + '" title="' + (open ? '收起提示词框' : '展开看完整提示词') + '">' +
      (open ? '收起 ▴' : '展开全文（' + String(text || '').length + ' 字）▾') + '</button>';
  }
  function promptWrapCls(key, text) {
    var open = !!(d.promptOpen && d.promptOpen[key]);
    return 'lfd-token-wrap' + (promptIsLong(text) && !open ? ' is-folded' : '') +
      (promptIsLong(text) && open ? ' is-open' : '');
  }
  function promptWrapStyle(key, text) {
    var open = !!(d.promptOpen && d.promptOpen[key]);
    var isGlobal = String(key || '').slice(-7) === ':global';
    var lines = Math.max(1, Math.ceil(promptUnits(text) / 48),
      String(text || '').split('\n').length);
    var baseMin = isGlobal ? 156 : 118;
    var h = open
      ? Math.min(420, Math.max(220, Math.round(lines * 20 + 28)))
      : Math.min(220, Math.max(baseMin, Math.round(lines * 20 + 24)));
    return ' style="min-height:' + h + 'px;height:' + h + 'px;flex:none"';
  }

  function promptSecHtml(n, seg, i, active) {
    var pool = segRefPool(n, seg);
    var refsCount = pool.images.length;
    var text = String(seg.prompt == null ? '' : seg.prompt);
    var gp = String(h3Prompt(n) || '').trim();
    var ph = '输入 @ 可选本组参考图（空 = 沿用公共统一提示词' +
      (gp ? '：' + gp.slice(0, 36) + (gp.length > 36 ? '…' : '') : '') + '）';
    var mx = maxPicRef(text);
    var missing = mx > refsCount ? mx : 0;
    var hint = '输入 @ 插入参考素材；本段可用参考图 ' +
      refsCount + ' 张（' + (isCustom(seg) ? '自定义/含本段' : '继承公共') + '）' +
      (missing ? '，但词里用到了 <Picture ' + missing + '>，请补图。' : '。');
    var U = ux();
    var rb = U ? U.refBarHtml(text, pool, String(i)) : '';
    var undoKey = String(n.id) + ':' + i;
    var wb = U && U.workbench, state = st() || {};
    return '<div class="lfd-sec lfd-prompts">' +
      (wb ? wb.bindingHtml(n, sharedImgs(n), segRefs(n, seg), state.nodes, state.connections, esc) : '') +
      '<div data-wb-review="' + i + '">' + (wb ? wb.reviewHtml(text, refsCount, esc) : '') + '</div>' +
      '<div class="lfd-sec-head"><span class="lfd-sec-title">本段提示词</span>' +
        '<span class="lfd-sec-meta">' +
          '<button type="button" class="lfd-mini-btn lfd-expand-btn" data-lfd="prompt-modal" data-idx="' + i + '">' +
            (active ? '放大查看' : '⛶ 放大编辑') + '</button>' +
          promptFoldBtn(String(n.id) + ':' + i, text) +
          '<span>字数 <b data-lfd-count="' + i + '">' + text.length + '</b></span>' +
          (active ? '' : '<button class="lfd-link" data-lfd="clear-prompt" data-idx="' + i +
            '" title="清空本段词（改用公共统一提示词）">清空用统一词</button>') +
        '</span></div>' +
      (U && U.speech ? U.speech.summaryHtml(seg.dialogue || text || h3Prompt(n), esc) : '') +
      aiBarHtml(String(i), active, undoKey, n) +
      refMapHtml(n, seg, text, String(i)) +
      '<div class="lfd-refbar" data-lfd-refbar="' + i + '" hidden>' + rb + '</div>' +
      '<div class="' + promptWrapCls(String(n.id) + ':' + i, text) + '" data-lfd-wrap="' + i + '"' +
        promptWrapStyle(String(n.id) + ':' + i, text) + '>' +
        '<div class="lfd-token-back" aria-hidden="true">' + tokenizedHtml(text, refsCount) + '</div>' +
        '<div class="lfd-ovl" aria-hidden="true" hidden></div>' +
        '<textarea class="lfd-token-in" data-lfd-prompt data-idx="' + i + '" placeholder="' + esc(ph) +
          '" spellcheck="false"' + (active ? ' disabled' : '') + '>' + esc(text) + '</textarea>' +
      '</div>' +
      '<div class="lfd-tok-hint' + (missing ? ' warn' : '') + '" title="' + esc(hint) + '">' + esc(hint) + '</div>' +
      '</div>';
  }

  function previewHtml(seg, main, n) {
    /* 连播试片（d.finalPlay）：整片合并成片是一条连续文件，别按段切 video 重新加载
       （那会在每个切点黑一下、停几百毫秒 = 播放不连贯）。主视频直接挂 finalUrl，
       由播放头从本段起点起播，播到末段终点为止。 */
    var fp = (main && d.finalPlay && (!n || String(d.finalPlay.nodeId) === String(n.id)))
      ? d.finalPlay : null;
    var vf = seg.videoFile ? outUrl(seg.videoFile) : '';
    var sv = String(seg.status || 'pending');
    var bits = [];
    if (seg.produced != null) bits.push('成片 ' + fmt2(seg.produced) + 's');
    if (segElapsed(seg) != null) bits.push('耗时 ' + fmtElapsed(segElapsed(seg)));
    if (seg.history && seg.history.length) bits.push('旧产物 ×' + seg.history.length);
    if (seg.taskId) bits.push('task ' + String(seg.taskId).replace(/^task_/, '').slice(0, 8));
    var meta = bits.length ? '<span class="lfd-prev-meta">' + esc(bits.join(' · ')) + '</span>' : '';
    if (fp && fp.url) {
      return '<div class="lfd-preview has-video"><video controls preload="auto"' +
        (main ? ' data-lfd-mainvideo="1"' : '') + ' data-lfd-final="1" poster="' +
        esc(vf ? thumb(vf, 1280) : '') + '" src="' + esc(fp.url) + '" playsinline></video>' + meta + '</div>';
    }
    if (vf) {
      return '<div class="lfd-preview has-video"><video controls preload="metadata"' +
        (main ? ' data-lfd-mainvideo="1"' : '') + ' poster="' +
        esc(thumb(vf, 1280)) + '" src="' + esc(vf) + '" playsinline></video>' + meta + '</div>';
    }
    var txt = sv === 'running' ? '生成中…' : (sv === 'failed' ? '生成失败' : '待生成 · 还没有本段成片');
    return '<div class="lfd-preview"><div class="lfd-prev-ph' + (sv === 'running' ? ' run' : '') + '">' +
      '<i></i><span>' + esc(txt) + '</span></div>' + meta + '</div>';
  }

  /* ---- 版本记录：当前成片 + history（重跑/改稿前的旧成片自动留档） ---- */
  function segVersionsOf(seg) {
    var out = [];
    if (seg && seg.videoFile) {
      out.push({ file: String(seg.videoFile), cur: true, produced: seg.produced,
        prompt: String(seg.prompt || ''), seed: seg.seed, ts: 0,
        gen_elapsed_s: seg.gen_elapsed_s, ai_qc: seg.ai_qc, quality: seg.quality });
    }
    var hist = Array.isArray(seg && seg.history) ? seg.history : [];
    for (var i = hist.length - 1; i >= 0; i--) {
      var h = hist[i];
      if (!h || !h.video_file) continue;
      out.push({ file: String(h.video_file), cur: false, produced: h.produced_seconds,
        prompt: String(h.prompt || ''), seed: h.seed, ts: Number(h.ts || 0),
        gen_elapsed_s: h.gen_elapsed_s, ai_qc: h.ai_qc, quality: h.quality });
    }
    return out;
  }
  function verListSig(seg) {
    var list = segVersionsOf(seg);
    return list.map(function (v) {
      return [v.file, v.produced == null ? '' : v.produced, String(v.prompt || '').length,
        v.seed == null ? '' : v.seed, v.ts || 0,
        segElapsed(v) == null ? '' : segElapsed(v), aiQcSig(v),
        qualityWarnings(v).length].join('~');
    }).join('|');
  }
  function verCheckMap(n, seg) {
    var k = String(n && n.id) + ':' + segIdOf(seg);
    if (!d.verChecks || typeof d.verChecks !== 'object') d.verChecks = {};
    if (!d.verChecks[k] || typeof d.verChecks[k] !== 'object') d.verChecks[k] = {};
    return d.verChecks[k];
  }
  function verChecksOf(n, seg) {
    var ck = verCheckMap(n, seg);
    return segVersionsOf(seg).filter(function (v) { return ck[outUrl(v.file)]; })
      .map(function (v) { return outUrl(v.file); });
  }
  function versionsHtml(n, seg, active) {
    var list = segVersionsOf(seg);
    if (list.length < 2) return '';
    var ck = verCheckMap(n, seg);
    var keep = {};
    list.forEach(function (v) { keep[outUrl(v.file)] = 1; });
    Object.keys(ck).forEach(function (u) { if (!keep[u]) delete ck[u]; });
    var total = list.length;
    var curUrl = outUrl(list[0].file);
    var fallbackP = String(h3Prompt(n) || '');
    var cards = list.map(function (v, k) {
      var url = outUrl(v.file);
      var lno = 'v' + (total - k);
      var on = url === curUrl;
      var chk = !!ck[url];
      var when = v.ts ? new Date(v.ts * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
      var bits = [];
      if (v.produced != null) bits.push(fmt2(v.produced) + 's');
      if (segElapsed(v) != null) bits.push('耗时 ' + fmtElapsed(segElapsed(v)));
      var vq = aiQcOf(v);
      if (vq && (aiQcScore(vq) != null || aiQcVerdict(vq))) {
        bits.push('AI质检 ' + (aiQcScore(vq) != null ? aiQcScore(vq) + '分' : '') +
          (aiQcVerdict(vq) ? ' ' + aiQcVerdictLabel(aiQcVerdict(vq)) : ''));
      }
      var vqw = qualityWarnings(v).length;
      if (vqw) bits.push('⚠ 质量警告 ' + vqw);
      if (when) bits.push(when);
      if (v.seed != null && v.seed !== '' && Number(v.seed) >= 0) bits.push('seed ' + v.seed);
      var pv = String(v.prompt || (on ? fallbackP : '')).replace(/\s+/g, ' ').trim();
      return '<div class="lfd-ver' + (on ? ' cur' : '') + (chk ? ' ck' : '') + '" data-lfd-ver="' + esc(url) + '">' +
        '<button type="button" class="lfd-ver-thumb" data-lfd="ver-peek" data-url="' + esc(url) +
          '" title="放大预览这一版"><img src="' + esc(thumb(url, 200)) + '" alt="" loading="lazy"></button>' +
        '<div class="lfd-ver-info">' +
          '<div class="lfd-ver-top"><b>' + esc(lno) + '</b>' +
            (on ? '<span class="lfd-badge ok">当前</span>' : '') +
            '<span class="lfd-ver-meta">' + esc(bits.join(' · ')) + '</span></div>' +
          '<div class="lfd-ver-prompt" title="' + esc(pv) + '">' + esc(pv || '（这一版没有记录提示词）') + '</div>' +
        '</div>' +
        '<div class="lfd-ver-acts">' +
          (on ? '' : '<button type="button" class="lfd-btn" data-lfd="use-ver" data-file="' + esc(v.file) +
            '"' + (active ? ' disabled' : '') + ' title="把本段当前成片换成这一版（不重烧；整片需重新合并）">选用</button>') +
          '<label class="lfd-ver-ck" title="勾选两版以上后点「对比所选」并排看"><input type="checkbox" data-lfd-ver-check="' +
            esc(url) + '"' + (chk ? ' checked' : '') + '>对比</label>' +
        '</div>' +
      '</div>';
    }).join('');
    var picked = verChecksOf(n, seg).length;
    var vopen = !!d.versOpen;
    /* 版本历史默认收起（2026-12-27 用户：不点就不要冒出来，这里的位置放时间轴）：
       只留一条「版本 ×N · 展开」的薄条；点开才渲染缩略图列表与「对比所选」。 */
    if (!vopen) {
      return '<div class="lfd-vers lfd-vers-fold" data-lfd-vers="' + esc(segIdOf(seg)) + '">' +
        '<button type="button" class="lfd-vers-toggle" data-lfd="toggle-vers" title="展开/收起本段版本历史（重跑前的旧成片自动留档）">' +
          '▸ 版本历史 <span class="lfd-ver-n">共 ' + total + ' 版</span></button>' +
        '</div>';
    }
    return '<div class="lfd-vers" data-lfd-vers="' + esc(segIdOf(seg)) + '">' +
      '<div class="lfd-vers-head"><button type="button" class="lfd-vers-toggle" data-lfd="toggle-vers" title="收起版本历史">▾ 版本记录</button>' +
        '<span class="lfd-ver-n">共 ' + total + ' 版</span>' +
        '<span class="lfd-vers-tip">重跑/改稿前的旧成片自动留档；「选用」只换本段成片，整片需点「只合并成片」重新合并</span>' +
        '<span class="lfd-sp"></span>' +
        '<button type="button" class="lfd-btn" data-lfd="ver-compare"' + (picked < 2 ? ' disabled' : '') +
          '>对比所选 (' + picked + ')</button>' +
      '</div>' +
      '<div class="lfd-vers-list">' + cards + '</div>' +
      '</div>';
  }

  /* 版本对比浮层：并排看 2–4 版（静音同放，可拖各条进度），下方带逐版提示词 */
  function closeVerCmp() {
    var el = document.getElementById('lfdVerCmp');
    if (!el || el.hidden) return;
    el.querySelectorAll('video').forEach(function (v) { try { v.pause(); } catch (e) { } });
    el.hidden = true;
    el.innerHTML = '';
  }
  function playVerCmp() {
    var el = document.getElementById('lfdVerCmp');
    if (!el || el.hidden) return;
    el.querySelectorAll('video').forEach(function (v) {
      try { v.currentTime = 0; } catch (e) { }
      var p = v.play();
      if (p && p.catch) p.catch(function () { });
    });
  }
  function openVerCmp(n, seg, urls) {
    var uniq = [], seen = {};
    (urls || []).forEach(function (u) {
      u = String(u || '');
      if (u && !seen[u]) { seen[u] = 1; uniq.push(u); }
    });
    uniq = uniq.slice(0, 4);
    if (!uniq.length) return;
    var all = segVersionsOf(seg);
    var total = all.length;
    var curUrl = all.length ? outUrl(all[0].file) : '';
    var el = document.getElementById('lfdVerCmp');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lfdVerCmp';
      el.setAttribute('data-lfd-root', '1');
      el.hidden = true;
      document.body.appendChild(el);
    }
    el.innerHTML = '<div class="lfd-vc-panel">' +
      '<div class="lfd-vc-head"><b>版本对比</b><span>' + esc(segLabelOf(seg, d.sel)) + ' · ' +
        uniq.length + ' / ' + total + ' 版' + (uniq.length < 2 ? '（再勾一版可并排）' : '') + '</span>' +
        '<span class="lfd-sp"></span>' +
        '<button type="button" class="lfd-btn" data-lfd="vercmp-play">▶ 同步重播</button>' +
        '<button type="button" class="lfd-btn" data-lfd="vercmp-close">关闭 (Esc)</button></div>' +
      '<div class="lfd-vc-grid">' + uniq.map(function (u) {
        var k = -1;
        for (var i = 0; i < all.length; i++) { if (outUrl(all[i].file) === u) { k = i; break; } }
        var v = k >= 0 ? all[k] : null;
        var lno = k >= 0 ? ('v' + (total - k)) : '';
        var bits = [];
        if (v && v.produced != null) bits.push(fmt2(v.produced) + 's');
        if (v && segElapsed(v) != null) bits.push('耗时 ' + fmtElapsed(segElapsed(v)));
        if (v && aiQcOf(v) && aiQcScore(aiQcOf(v)) != null) bits.push('AI质检 ' + aiQcScore(aiQcOf(v)) + '分');
        if (v && qualityWarnings(v).length) bits.push('⚠ 质量警告 ' + qualityWarnings(v).length);
        if (v && v.ts) bits.push(new Date(v.ts * 1000).toLocaleString('zh-CN', { hour12: false }));
        if (u === curUrl) bits.push('当前成片');
        var pv = v ? String(v.prompt || '').trim() : '';
        return '<div class="lfd-vc-item">' +
          '<video src="' + esc(u) + '" muted playsinline controls preload="metadata"></video>' +
          '<div class="lfd-vc-meta"><b>' + esc(lno) + '</b><span>' + esc(bits.join(' · ')) + '</span>' +
            (u === curUrl ? '' : '<button type="button" class="lfd-btn" data-lfd="use-ver" data-file="' +
              esc(v ? v.file : '') + '"' + (isActiveStatus(n && n.jobStatus) ? ' disabled' : '') + '>选用这版</button>') +
          '</div>' +
          '<div class="lfd-vc-prompt">' + esc(pv || '（这一版没有记录提示词）') + '</div>' +
        '</div>';
      }).join('') + '</div>';
    el.hidden = false;
    playVerCmp();
  }

  /* ---- 生成中实时预览：段任务号就是普通 gen 任务（与画布子视频节点共用
     lf.taskLiveOf 的报文：pct / phase_label / preview 帧）。只做 DOM 叠加，
     不重建分区，打字/滚动/焦点都不受影响；任务终态或换段即撤层。 ---- */
  function liveOfSeg(seg) {
    var l = lf();
    if (!seg) return null;
    var tid = String(seg.taskId || '');
    var data = tid && l && l.taskLiveOf ? l.taskLiveOf(tid) : null;
    if (data && ['queued', 'submitting', 'running'].indexOf(String(data.status || '')) >= 0) return data;
    if (seg.live && ['queued', 'submitting', 'running'].indexOf(String(seg.live.status || '')) >= 0) return seg.live;
    return null;
  }
  function livePctOf(data) {
    var pr = (data && data.progress) || {};
    var pct = Number(pr.pct) || 0;
    if (!pct && Number(pr.percent) > 0) pct = Math.min(99, Math.round(Number(pr.percent) * 100));
    return Math.max(0, Math.min(99, pct));
  }
  function liveTextOf(data) {
    var pr = (data && data.progress) || {};
    var st = String((data && data.status) || '');
    var pct = livePctOf(data);
    var phase = String(pr.phase_label || '');
    if (st === 'queued') return '排队中' + (pct ? ' ' + pct + '%' : '');
    return (phase || '生成中') + (pct > 0 ? ' ' + pct + '%' : '…');
  }
  function paintLiveHost(host, data, variant, i) {
    if (!host) return;
    var pr = (data && data.progress) || {};
    var pv = pr.preview || (data && data.preview) || null;
    var url = String((pv && pv.url) || '');
    var kind = String((pv && pv.kind) || '') === 'video' ? 'video' : 'image';
    var el = host.querySelector(':scope > .lfd-lv');
    if (!el) {
      el = document.createElement('div');
      el.className = 'lfd-lv lv-' + variant;
      el.setAttribute('data-lv-i', String(i));
      host.appendChild(el);
    }
    var mk = variant + '|' + kind + '|' + url;
    if (el.dataset.mk !== mk) {
      el.dataset.mk = mk;
      var media = '';
      if (url) {
        media = kind === 'video'
          ? '<video muted loop autoplay playsinline preload="auto" src="' + esc(url) + '"></video>'
          : '<img alt="" src="' + esc(url) + '">';
      }
      el.innerHTML = media + '<div class="lfd-lv-bar"><i></i><span></span></div>';
      el.classList.toggle('lv-bare', !url);
    }
    var bar = el.querySelector('.lfd-lv-bar');
    if (bar) {
      var lbl = liveTextOf(data);
      var sp = bar.querySelector('span');
      if (sp && sp.textContent !== lbl) sp.textContent = lbl;
      var fill = bar.querySelector('i');
      var pct = livePctOf(data);
      if (fill) fill.style.width = (pct > 0 ? pct : 6) + '%';
    }
  }
  function paintDirectorLive() {
    if (d.off) return;
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden) return;
    var n = d.openNode ? nodeById(d.openNode) : null;
    if (!n || !isLf(n)) return;
    var segs = segsOf(n);
    var lives = {};
    segs.forEach(function (seg, i) { var L = liveOfSeg(seg); if (L) lives[i] = L; });
    el.querySelectorAll('.lfd-lv').forEach(function (x) {
      var k = String(x.getAttribute('data-lv-i') || '');
      if (lives[k] === undefined) x.remove();
    });
    Object.keys(lives).forEach(function (k) {
      var i = Number(k), data = lives[i];
      paintLiveHost(el.querySelector('[data-lfd-stage="' + i + '"] .lfd-preview'), data, 'stage', i);
      paintLiveHost(el.querySelector('[data-lfd-card="' + i + '"] .lfd-preview'), data, 'card', i);
      paintLiveHost(el.querySelector('.lfd-clip[data-lfd-clip="' + i + '"]'), data, 'clip', i);
      paintLiveHost(el.querySelector('.lfd-li[data-lfd-row="' + i + '"] .lfd-li-thumb'), data, 'thumb', i);
    });
  }
  document.addEventListener('lf:live', function () {
    if (d.off) return;
    paintDirectorLive();
  });

  function cardHtml(n, seg, i, active) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var sv = String(seg.status || 'pending');
    var cls = ['lfd-card'];
    if (d.sel === i) cls.push('sel');
    cls.push('st-' + sv);
    if (seg.stale) cls.push('stale');
    var idx = Number(seg.index || i + 1);
    var locked = seg.editLocked === true;
    var seed = (seg.seed == null || seg.seed === '') ? -1 : Number(seg.seed);
    var dis = (active || locked) ? ' disabled' : '';
    var prog = n._lfdProgress || {};
    var runProg = (active && Number(prog.segment) === idx)
      ? '<span class="lfd-c-run">← 生成中（第 ' + (prog.segment || '?') + '/' + (prog.total || segs.length) + ' 段）</span>'
      : '';
    var footInfo = [];
    if (seg.produced != null) footInfo.push('成片 ' + fmt2(seg.produced) + 's');
    if (segElapsed(seg) != null) footInfo.push('本段耗时 ' + fmtElapsed(segElapsed(seg)));
    if (seg.history && seg.history.length) footInfo.push('旧产物 ×' + seg.history.length);
    if (seg.stale) footInfo.push('上段成片已变，本段仍用旧锚点');
    var masterChain = n.continuityEnabled !== false;
    var chained = i > 0 && masterChain && seg.anchor !== false;
    var chainHtml = (i > 0 && masterChain)
      ? '<label class="lfd-fc lfd-chain-ctl' + (chained ? ' on' : '') +
          '" title="开启：用上一段尾帧锚点衔接；关闭：独立硬切（换场景/换机位）">' +
          '<input type="checkbox" data-lfd-anchor data-idx="' + i + '"' + (chained ? ' checked' : '') + dis + '>' +
          '<span>' + (chained ? '衔接上段' : '独立硬切') + '</span></label>'
      : '';
    var moveHtml = (!active && segs.length > 1)
      ? '<span class="lfd-move-grp">' +
          '<button type="button" class="lfd-mini-btn" data-lfd="move-left" data-idx="' + i + '"' +
            (i <= 0 ? ' disabled' : '') + ' title="左移一位">←</button>' +
          '<button type="button" class="lfd-mini-btn" data-lfd="move-right" data-idx="' + i + '"' +
            (i >= segs.length - 1 ? ' disabled' : '') + ' title="右移一位">→</button>' +
        '</span>'
      : '';
    var actions;
    if (active) {
      actions = '<span class="lfd-lbl">任务进行中（第 ' + (prog.segment || '?') + '/' +
        (prog.total || segs.length) + ' 段）</span>' +
        '<button class="lfd-btn danger" data-lfd="cancel">取消任务</button>';
    } else if (locked) {
      actions = '<button class="lfd-btn" data-lfd="copy-shot" data-idx="' + i + '" title="仅复制创作材料为未锁新镜">复制为新镜</button>' +
        '<button class="lfd-btn" data-lfd="toggle-lock" data-idx="' + i + '">🔓 解锁本段</button>';
    } else {
      actions = '<button class="lfd-btn" data-lfd="save" data-idx="' + i + '">保存改动</button>' +
        '<button class="lfd-btn primary" data-lfd="rerun" data-idx="' + i + '">' +
          (sv === 'succeeded' ? '↻ 重烧本段' : '▶ 生成本段') + '</button>' +
        '<button class="lfd-btn" data-lfd="rerun-cascade" data-idx="' + i + '">重烧及之后</button>';
    }
    var lockBanner = locked
      ? '<div class="lfd-lock-banner" data-lfd-lock-banner>🔒 <b>已锁定</b>：可预览、复制，不可替换</div>'
      : '';
    return '<div class="' + cls.join(' ') + (locked ? ' is-locked' : '') + '" data-lfd-card="' + i + '">' +
      lockBanner +
      '<div class="lfd-c-head">' +
        '<b class="lfd-c-title">分镜 ' + esc(seg.shotLabel || idx) + '</b>' +
        '<span class="lfd-c-span">' + fmt2(seg.start) + '–' + fmt2(seg.end) + 's</span>' +
        '<span class="lfd-badge ' + statusCls(sv) + '">' + esc(statusText(sv)) + '</span>' +
        qualityBadgeHtml(seg) + overDurBadge(seg, n) + aiQcBadgeHtml(seg) +
        (seg.stale ? '<span class="lfd-badge warn" title="上段成片变了，本段仍用旧锚点">⛓ 锚点已变</span>' : '') +
        runProg +
        '<span class="lfd-sp"></span>' +
        moveHtml +
        chainHtml +
        '<label class="lfd-fc" title="调整本段时长（秒），会自动顺移切点">时长 <input type="number" class="lfd-dur-in" data-lfd-dur data-idx="' +
          i + '" value="' + fmt2(segDur(seg)) + '" min="1"' +
          (recMaxSeconds(n) > 0 ? (' max="' + esc(Math.max(Number(n.targetSeconds || 12), recMaxSeconds(n)) + 0.5) + '"') : '') +
          ' step="0.5"' + dis + '>s</label>' +
        '<label class="lfd-fc">种子 <input type="number" class="lfd-seed" data-lfd-seed data-idx="' + i +
          '" value="' + esc(seed) + '" title="-1 = 随机" step="1"' + dis + '></label>' +
      '</div>' +
      (qualityWarnings(seg).length
        ? '<div class="lfd-qwarn-list" data-lfd-qwarn-list>' +
          qualityWarnings(seg).map(function (w) {
            return '<span>⚠ ' + esc(w.text) + '</span>';
          }).join('') +
          '<span class="lfd-qwarn-tip">合并时会再确认：保留本段或重跑本段。</span></div>'
        : '') +
      '<div class="lfd-batch-body">' +
        '<div class="lfd-main">' + promptSecHtml(n, seg, i, active || locked) + '</div>' +
        '<div class="lfd-assets">' + refsSecHtml(n, seg, i, active || locked) + audioSecHtml(n, i) + videosSecHtml(n, i) + '</div>' +
      '</div>' +
      aiQcHtml(n, seg, i, active) +
      '<div class="lfd-c-foot">' +
        '<span class="lfd-foot-info">' + esc(footInfo.join(' · ')) + '</span>' +
        '<span class="lfd-sp"></span>' + actions +
      '</div>' +
      (seg.error ? '<div class="lfd-err">' + esc(seg.error) + '</div>' : '') +
      '</div>';
  }

  function globalRefsHtml(n, refs, active) {
    var cells = '';
    refs.forEach(function (v, k) {
      var u = refUrl(v);
      var miss = refMissing(v);
      cells += '<div class="lfd-gref' + (miss ? ' miss' : '') + '" data-zoom-src="' + esc(u) + '" data-zoom-code="P' + (k + 1) + '"' +
        (miss ? ' title="引用的画布节点已删除或已无素材：点 × 移除这条引用（不会删源节点）"' : '') + '>' +
        (miss ? '<span class="lfd-gref-miss">源已删</span>'
          : '<img src="' + esc(u ? thumb(u, 240) : '') + '" alt="" draggable="false">') +
        '<span class="cap">图片' + (k + 1) + (String(v).indexOf(NODE_REF) === 0 ? ' · 引用' : '') + '</span>' +
        '<span class="lfd-gref-ops">' +
          '<span class="ins" data-lfd="ins-ref" data-idx="global" data-k="' + k +
            '" title="把 &lt;Picture ' + (k + 1) + '&gt; 插入统一提示词光标处">+P' + (k + 1) + '</span>' +
          '<button type="button" data-lfd="g-move" data-k="' + k + '" data-dir="-1" title="前移"' +
            (k === 0 ? ' disabled' : '') + '>‹</button>' +
          '<button type="button" data-lfd="g-move" data-k="' + k + '" data-dir="1" title="后移"' +
            (k === refs.length - 1 ? ' disabled' : '') + '>›</button>' +
          '<button type="button" data-lfd="g-rm" data-k="' + k + '" class="del" title="移除这张公共图"' +
            (active ? ' disabled' : '') + '>×</button>' +
        '</span></div>';
    });
    if (refs.length < REF_SLOTS && !active && !d.gpick) {
      cells += '<button type="button" class="lfd-gref-add" data-lfd="g-pick-open" title="从画布图片节点挑图加入公共参考图">＋ 选图</button>';
    }
    var picker = '';
    if (d.gpick && !active) {
      var cands = candidateImages(n);
      var grid = cands.length ? '<div class="lfd-picker-grid">' + cands.map(function (c) {
        var at = refs.indexOf(NODE_REF + c.id);
        return '<div class="lfd-pick' + (at >= 0 ? ' on' : '') + '" data-lfd="g-pick" data-url="' + esc(c.url) +
          '" data-node-id="' + esc(c.id) +
          '" title="' + esc((c.name || '') + ' · ' + (at >= 0 ? ('已加入 图片' + (at + 1)) : '点击加入公共参考图')) + '">' +
          '<img src="' + esc(thumb(c.url, 220)) + '" alt="" draggable="false">' +
          '<span class="lfd-pick-n">' + (at >= 0 ? (at + 1) : '') + '</span></div>';
      }).join('') + '</div>' : '<div class="lfd-picker-empty">画布上没有其它图片节点；可点「上传」从本机选图。</div>';
      picker = '<div class="lfd-picker"><div class="lfd-picker-head">' +
        '<span class="lfd-picker-title">选画布图 → 公共参考图（人物 / 场景）</span><span class="lfd-sp"></span>' +
        '<label class="lfd-mini-btn">上传<input type="file" accept="image/*" multiple hidden data-lfd-gapload></label>' +
        '<button type="button" class="lfd-mini-btn" data-lfd="g-pick-open">关闭</button></div>' + grid + '</div>';
    }
    return (cells ? '<div class="lfd-grefs">' + cells + '</div>' : '') + picker;
  }

  /* 公共参考视频 / 音频区：选画布节点引用（node:<id>，改源自动跟随）/ 上传 / 换序 / 移除；
     移除只删引用不删源节点；跨段共享（每段默认吃同一份）。 */
  function sharedMediaHtml(n, kind, active) {
    var refs = sharedMediaRefs(n, kind);
    var custom = sharedMediaCustom(n, kind);
    var isV = kind === 'video';
    var label = isV ? '参考视频' : (needsAudio(n) ? '驱动音频（公共）' : '参考音频（音色）');
    var tag = isV ? 'V' : 'A';
    var accept = isV ? 'video/*' : 'audio/*';
    var rows = refs.map(function (v, k) {
      var miss = refMissing(v);
      var isRef = String(v).indexOf(NODE_REF) === 0;
      return '<div class="lfd-audio-row lfd-gmedia-row' + (miss ? ' miss' : '') + '" title="' +
        esc(miss ? '引用的画布节点已删除或已无素材：点 × 移除这条引用（不会删源节点）'
          : (isRef ? '引用画布节点「' + refName(v) + '」：源节点换版/重生成后自动跟随；移除只删引用'
            : refUrl(v))) + '">' +
        '<span class="lfd-audio-ico">' + (isV ? '▶' : '♪') + '</span>' +
        '<span class="lfd-audio-name">' + (isV ? '视频' : '音频') + (k + 1) + ' · ' + esc(refName(v)) +
          (miss ? '（源已删）' : '') + '</span>' +
        '<span class="lfd-src-tag' + (isRef ? ' custom' : '') + '">' + (isRef ? '引用节点' : '上传') + '</span>' +
        '<span class="lfd-gmedia-ops">' +
          (!isV && !miss && refUrl(v)
            ? '<button type="button" class="lfd-aud-play' + (d._audUrl === refUrl(v) ? ' on' : '') +
              '" data-lfd="aud-preview" data-url="' + esc(refUrl(v)) + '" title="试听这段参考音频">' +
              (d._audUrl === refUrl(v) ? '⏸' : '▶') + '</button>' : '') +
          '<span class="ins" data-lfd="ins-gmedia" data-kind="' + kind + '" data-k="' + k +
            '" title="把 &lt;' + (isV ? 'Video' : 'Audio') + ' ' + (k + 1) + '&gt; 插入统一提示词光标处">+' + tag + (k + 1) + '</span>' +
          '<button type="button" data-lfd="gm-move" data-kind="' + kind + '" data-k="' + k + '" data-dir="-1" title="前移"' +
            (k === 0 || active ? ' disabled' : '') + '>‹</button>' +
          '<button type="button" data-lfd="gm-move" data-kind="' + kind + '" data-k="' + k + '" data-dir="1" title="后移"' +
            (k === refs.length - 1 || active ? ' disabled' : '') + '>›</button>' +
          '<button type="button" data-lfd="gm-rm" data-kind="' + kind + '" data-k="' + k + '" class="del" title="移除这条引用（不删源节点）"' +
            (active ? ' disabled' : '') + '>×</button>' +
        '</span></div>';
    }).join('');
    var picker = '';
    if (d.gmpick === kind && !active) {
      var cands = candidateMedia(n, kind);
      var grid = cands.length ? '<div class="lfd-gmedia-pick">' + cands.map(function (c) {
        var at = refs.indexOf(NODE_REF + c.id);
        return '<button type="button" class="lfd-gmedia-cand' + (at >= 0 ? ' on' : '') +
          '" data-lfd="gm-pick" data-kind="' + kind + '" data-node-id="' + esc(c.id) +
          '" title="' + esc(c.name + ' · ' + (at >= 0 ? ('已引用为' + (isV ? '视频' : '音频') + (at + 1) + '，点击移除引用')
            : '点击引用这个画布节点（不复制素材，源节点改版自动跟随）')) + '">' +
          '<span>' + (isV ? '▶' : '♪') + ' ' + esc(c.name) + '</span>' +
          (at >= 0 ? '<b>' + tag + (at + 1) + '</b>' : '') + '</button>';
      }).join('') + '</div>'
        : '<div class="lfd-picker-empty">画布上没有' + (isV ? '视频' : '音频') + '素材节点；可点「上传」从本机选文件，或回画布把素材节点连到本节点上游。</div>';
      picker = '<div class="lfd-picker"><div class="lfd-picker-head">' +
        '<span class="lfd-picker-title">选画布' + (isV ? '视频' : '音频') + '节点 → 公共' + label + '（引用不复制）</span>' +
        '<span class="lfd-sp"></span>' +
        '<label class="lfd-mini-btn">上传<input type="file" accept="' + accept + '" multiple hidden data-lfd-gmupload data-kind="' + kind + '"></label>' +
        '<button type="button" class="lfd-mini-btn" data-lfd="gm-pick-open" data-kind="' + kind + '">关闭</button></div>' + grid + '</div>';
    }
    return '<div class="lfd-gmedia" data-lfd-gmedia="' + kind + '" data-lfd-drop="global-' + kind + '">' +
      '<div class="lfd-sec-head"><span class="lfd-sec-title">' + label + '</span><span class="lfd-sp"></span>' +
        '<span class="lfd-src-tag' + (custom ? ' custom' : '') + '" title="' +
          (custom ? '已改成导演台内自定义的公共素材；不再跟随画布连线' : '跟随画布上游连线的素材节点') + '">' +
          (custom ? '自定义' : '跟随画布连线') + '</span>' +
        '<span class="lfd-count">' + refs.length + '/' + MEDIA_SLOTS + '</span>' +
        (active ? '' : '<button type="button" class="lfd-mini-btn" data-lfd="gm-pick-open" data-kind="' + kind + '">＋ 选' + (isV ? '视频' : '音频') + '</button>') +
        (active ? '' : '<label class="lfd-mini-btn">上传<input type="file" accept="' + accept + '" multiple hidden data-lfd-gmupload data-kind="' + kind + '"></label>') +
        (custom && !active ? '<button type="button" class="lfd-mini-btn" data-lfd="gm-restore" data-kind="' + kind +
          '" title="丢掉自定义公共素材，改回跟随画布上游连线">恢复跟随连线</button>' : '') +
      '</div>' +
      uploadStateHtml(n, 'g' + kind) +
      (refs.length ? rows
        : '<div class="lfd-common-empty">还没有公共' + (isV ? '参考视频（动作/运镜参考，可选）'
            : (needsAudio(n) ? '驱动音频：点「＋ 选音频」引用画布音频节点，或「上传」整曲母带（第 1 条作驱动母带）'
              : '参考音频（音色条件，可选）')) + '。</div>') +
      picker + '</div>';
  }

  function commonHtml(n, active) {
    var pool = globalRefPool(n);
    var refs = sharedImgs(n);
    var custom = sharedCustom(n);
    var gp = h3Prompt(n);
    var dis = active ? ' disabled' : '';
    var U = ux();
    var rb = U ? U.refBarHtml(gp, pool, 'global') : '';
    return '<div class="lfd-panel lfd-common-panel">' +
      '<div class="lfd-panel-head"><b>公共素材 &amp; 统一提示词</b>' +
        '<span class="lfd-panel-sub">公共人物 / 场景图与统一提示词先在这里设置：各镜头默认继承，只有单独改成「自定义」的镜头才覆盖。</span></div>' +
      '<div class="lfd-prompt-layout">' +
        '<div class="lfd-panel-refs">' +
          '<div class="lfd-gimg-drop" data-lfd-drop="global-img">' +
          '<div class="lfd-sec-head"><span class="lfd-sec-title">参考图（人物 / 场景）</span><span class="lfd-sp"></span>' +
            '<span class="lfd-src-tag' + (custom ? ' custom' : '') + '" title="' +
              (custom ? '已改成导演台内自定义的公共图；不再跟随画布连线' : '跟随画布上游连线的图片节点') + '">' +
              (custom ? '自定义' : '跟随画布连线') + '</span>' +
            '<span class="lfd-count">' + refs.length + '/' + REF_SLOTS + '</span>' +
            (active ? '' : '<button type="button" class="lfd-mini-btn" data-lfd="g-pick-open">＋ 选图</button>') +
            (active ? '' : '<label class="lfd-mini-btn">上传<input type="file" accept="image/*" multiple hidden data-lfd-gapload></label>') +
            (custom && !active ? '<button type="button" class="lfd-mini-btn" data-lfd="g-restore" title="丢掉自定义公共图，改回跟随画布上游连线">恢复跟随连线</button>' : '') +
          '</div>' +
          uploadStateHtml(n, 'gimg') +
          (refs.length ? '' : '<div class="lfd-common-empty">还没有公共人物 / 场景图：点「＋ 选图」从画布挑，或「上传」/ 拖入本地图；也可以回画布把人物 / 场景图节点连到本节点上游。</div>') +
          globalRefsHtml(n, refs, active) +
          '</div>' +
          sharedMediaHtml(n, 'video', active) +
          sharedMediaHtml(n, 'audio', active) +
        '</div>' +
        '<div class="lfd-panel-prompt">' +
          '<div class="lfd-sec-head"><span class="lfd-sec-title">统一提示词</span><span class="lfd-sp"></span>' +
            '<span class="lfd-sec-meta">' +
              '<button type="button" class="lfd-mini-btn lfd-expand-btn" data-lfd="prompt-modal" data-idx="global" title="在宽屏弹窗里放大编辑统一提示词">⛶ 放大编辑</button>' +
              promptFoldBtn(String(n.id) + ':global', gp) +
              '字数 <b data-lfd-gcount>' + gp.length + '</b></span></div>' +
          (function () {
            var l = lf();
            var rid = String(n.recipeId || recOf(n).id || (isMulti(n) ? 'h3-multiref' : 'h3-song'));
            var tpls = l && typeof l.templatesFor === 'function' ? l.templatesFor(rid, sharedImgs(n).length) : [];
            if (!tpls.length) return '';
            var curTxt = String(gp || '').trim();
            var lbl = (l && typeof l.recipeGuide === 'function' ? l.recipeGuide(rid).title : typeLabel(n)) + '模板';
            return '<div class="lf-tpl-bar" style="margin:4px 0 6px"><span class="lf-tpl-lbl">' + esc(lbl) + '</span>' +
              tpls.map(function (t, ti) {
                var on = curTxt && String(t.prompt || '').trim() === curTxt;
                return '<button type="button" class="lf-tpl-chip' + (on ? ' on' : '') +
                  '" data-lfd="apply-tpl" data-tpl="' + ti + '" title="' + esc(t.desc || t.label) + '"' + dis + '>' +
                  esc(t.label) + '</button>';
              }).join('') + '</div>';
          })() +
          aiBarHtml('global', active, String(n.id) + ':global', n) +
          refMapHtml(n, null, gp, 'global') +
          '<div class="lfd-refbar" data-lfd-refbar="global" hidden>' + rb + '</div>' +
          '<div class="' + promptWrapCls(String(n.id) + ':global', gp) + '" data-lfd-wrap="global"' +
            promptWrapStyle(String(n.id) + ':global', gp) + '>' +
            '<div class="lfd-token-back" aria-hidden="true">' + tokenizedHtml(gp, refs.length) + '</div>' +
            '<div class="lfd-ovl" aria-hidden="true" hidden></div>' +
            '<textarea class="lfd-token-in" data-lfd-global-prompt placeholder="先写公共的人物 / 场景 / 风格 / 动作；各段提示词留空就沿用这里（输入 @ 选公共参考图）…" spellcheck="false"' +
              dis + '>' + esc(gp) + '</textarea></div>' +
          '<div class="lfd-tok-hint">人物、场景等所有镜头共用的内容写在统一提示词里；单个镜头要改，再在右栏「本段编辑」或段卡里覆盖。</div>' +
          '<div class="lfd-paste-bar">' +
            '<button type="button" class="lfd-mini-btn" data-lfd="paste-open"' + dis + '>' +
              (d.pasteOpen ? '收起粘贴分段' : '粘贴剧本自动分段') + '</button>' +
            '<span class="lfd-tok-hint">把整段剧本/分镜提示词粘进来，本地自动拆段（不依赖 AI）</span></div>' +
          (d.pasteOpen
            ? '<div class="lfd-paste-box">' +
              '<textarea class="lfd-paste-in" data-lfd-paste-text spellcheck="false" placeholder="粘贴剧本/提示词：认「镜头1：…」「00:00-00:05 …」「第1段 …」、编号列表、--- 分隔与空行分段；写了（5秒）按标注时长，没写按总时长均分…">' +
                esc(d.pasteText || '') + '</textarea>' +
              '<div class="lfd-paste-acts"><button type="button" class="lfd-btn primary" data-lfd="paste-apply"' + dis +
                '>解析并分段</button>' +
              '<span class="lfd-tok-hint">每段提示词自动填入对应镜头；公共素材各段共享继承</span></div></div>'
            : '') +
        '</div>' +
      '</div>' +
      '</div>';
  }

  function modelSelectHtml(n, active) {
    var l = lf();
    var recs = (l && Array.isArray(l.recipeList) && l.recipeList.length) ? l.recipeList : [];
    var curRec = String(n.recipeId || recOf(n).id || 'h3-multiref');
    var curVal = n.firstWorkflow ? ('wf:' + n.firstWorkflow) : ('rec:' + curRec);
    var opts = '<optgroup label="长视频标准模式（配方）">';
    if (recs.length) {
      recs.forEach(function (r) {
        var val = 'rec:' + r.id;
        var lbl = (r.menu_label || r.label || r.id) +
          (r.orchestration === 'whole' ? ' · 整曲' : (r.audio_required === false ? ' · 多参续写' : ' · 口型接续'));
        opts += '<option value="' + esc(val) + '"' + (curVal === val ? ' selected' : '') + '>' + esc(lbl) + '</option>';
      });
    } else {
      opts += '<option value="rec:h3-song"' + (curVal === 'rec:h3-song' ? ' selected' : '') + '>数字人对口型 · 口型接续</option>';
      opts += '<option value="rec:h3-multiref"' + (curVal === 'rec:h3-multiref' ? ' selected' : '') + '>多参生视频 · 多参续写</option>';
    }
    opts += '</optgroup>';
    var U = ux();
    var wfs = U && U.localVideoWorkflows ? U.localVideoWorkflows() : [];
    if (wfs.length) {
      opts += '<optgroup label="指定本地视频模型（单节点统一标准）">';
      wfs.forEach(function (m) {
        var v = 'wf:' + m.workflow;
        opts += '<option value="' + esc(v) + '"' + (curVal === v ? ' selected' : '') + '>' +
          esc(m.label + (m.group ? ' · ' + m.group : '')) + '</option>';
      });
      opts += '</optgroup>';
    }
    return '<select class="lfd-model-sel" data-lfd-model-std title="单节点统一模型标准：决定整条时间轴使用的生成模型与衔接模式"' +
      (active ? ' disabled' : '') + '>' + opts + '</select>';
  }

  function stdBarHtml(n, active) {
    var U = ux();
    var rec = recOf(n);
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var total = totalOf(n);
    var ar = n.aspectRatio || rec.aspect_ratio || '16:9 (Widescreen)';
    var mp = Number(n.megapixels || rec.megapixels || 0.7);
    var tgt = Number(n.targetSeconds || rec.target_seconds || 12);
    var chainOn = n.continuityEnabled !== false;
    var dis = active ? ' disabled' : '';
    var aspects = (U && U.ASPECTS) || [{ value: '16:9 (Widescreen)', label: '16:9 宽屏' }];
    var arFound = U ? U.findAspect(ar).value : ar;
    var arOpts = aspects.map(function (a) {
      return '<option value="' + esc(a.value) + '"' + (a.value === arFound ? ' selected' : '') + '>' + esc(a.label) + '</option>';
    }).join('');
    var res = U ? U.calcResolution(arFound, mp) : { width: 1152, height: 640, aspect: '16:9', mp: mp };
    var estFrames = segs.reduce(function (acc, s) {
      return acc + (U ? U.alignFrames(segDur(s), 24) : Math.round(segDur(s) * 24));
    }, 0);
    var infoTxt = '→ ' + res.width + '×' + res.height + ' · ' + res.aspect + ' · ' + res.mp.toFixed(1) + 'MP' +
      (total > 0 ? (' · ' + fmt1(total) + 's' + (estFrames ? (' (' + estFrames + 'f @ 24fps)') : '')) : '');
    var P = window.__loraPicker;
    var loraOn = !!(P && typeof P.canLora === 'function' && P.canLora(n));
    var loraN = loraRowsOf(n).length;
    return '<div class="lfd-stdbar">' +
      '<span class="lfd-std-badge">节点统一标准</span>' +
      '<label class="lfd-std-fld"><span>输出比例</span><select class="lfd-select" data-lfd-aspect' + dis + '>' + arOpts + '</select></label>' +
      '<label class="lfd-std-fld"><span>百万像素</span><input class="lfd-num" type="number" min="0.1" max="4" step="0.1" value="' +
        esc(mp.toFixed(1)) + '" data-lfd-mp' + dis + '></label>' +
      '<label class="lfd-std-fld"><span>目标段长</span><input class="lfd-num" type="number" min="2"' +
        (recMaxSeconds(n) > 0 ? (' max="' + esc(recMaxSeconds(n)) + '"') : '') + ' step="0.5" value="' +
        esc(tgt) + '" data-lfd-target' + dis + '><em>s</em></label>' +
      '<label class="lfd-std-chk" title="允许部分衔接、部分独立硬切：在镜头列表、舞台顶部或时间轴接缝处可逐段切换">' +
        '<input type="checkbox" data-lfd-continuity' + (chainOn ? ' checked' : '') + dis + '>' +
        '<span>段间衔接引导</span>' +
        (function () {
          var cs = chainStats(n);
          return cs.total ? ('<em class="lfd-chain-cnt">' + cs.chained + '/' + cs.total + ' 处衔接</em>') : '';
        })() + '</label>' +
      (rec.orchestration === 'whole' ? '' :
        '<label class="lfd-std-chk" title="生成每个衔接段前，向已配置的助手发送相邻分镜文字。支持看图时还会发送上段收尾两帧。每处最多调用一次，可能计费。硬切跳过，失败用本地规则。">' +
        '<input type="checkbox" data-lfd-ai-continuity' + (n.aiContinuity && chainOn ? ' checked' : '') +
        (active || !chainOn ? ' disabled' : '') + '><span>AI 自动衔接</span></label>') +
      '<span class="lfd-std-readout" data-lfd-readout>' + esc(infoTxt) + '</span>' +
      '<span class="lfd-sp"></span>' +
      (loraOn
        ? '<button type="button" class="lfd-btn lfd-lora-btn' + (d.loraOpen ? ' on' : '') +
          '" data-lfd="lora-toggle" title="额外 LoRA：作用于整条长视频的全部分段（含重烧段），改完重烧才生效">' +
          '额外 LoRA' + (loraN ? '（' + loraN + '）' : '') + '</button>'
        : '') +
      '<button class="lfd-btn" data-lfd="save"' + dis + '>保存导演稿</button>' +
    '</div>' + loraBoxHtml(n, active);
  }

  /* 额外 LoRA 区：默认折叠在「额外 LoRA」按钮下（放在底部标准栏里，管整条长视频）；
     复用画布 LoRA 选择器（同一份候选/自带清单/样式），选区写回 node.loras。
     运行中不摆可编辑控件（改稿会被后端拒绝），只读显示当前挂的权重。 */
  function loraBoxHtml(n, active) {
    var P = window.__loraPicker;
    if (!P || typeof P.canLora !== 'function' || !P.canLora(n)) return '';
    if (active) {
      var rows = loraRowsOf(n);
      return '<div class="lfd-lorawrap"><div class="lfd-lora-ro">任务运行中：当前 LoRA ' +
        (rows.length ? esc(rows.map(function (r) {
          return String(r.name || '').split(/[\\/]/).pop() + '（' + r.strength + '）';
        }).join('、')) : '未启用') + ' · 等结束再调整</div></div>';
    }
    return '<div class="lfd-lorawrap"' + (d.loraOpen ? '' : ' hidden') + ' data-lfd-lora-wrap>' +
      P.html(n) + '</div>';
  }

  /* LoRA 选择器是事件委托在容器上的（bind 幂等/每块新 DOM 绑一次），
     选区变化后同步按钮上的计数并标草稿已改。 */
  function bindLoraPicker(n, active) {
    var el = document.getElementById('lfdDirector');
    var P = window.__loraPicker;
    if (!el || !P || active || typeof P.bind !== 'function') return;
    var box = el.querySelector('[data-lfd-lora-wrap]');
    if (!box || (P.canLora && !P.canLora(n))) return;
    P.bind(box, n);
    if (typeof P.paint === 'function') P.paint(box);
    if (box.dataset.loraChangeBound === '1') return;
    box.dataset.loraChangeBound = '1';
    var onChange = function () {
      var rows = loraRowsOf(n);
      var btn = el.querySelector('[data-lfd="lora-toggle"]');
      if (btn) btn.textContent = '额外 LoRA' + (rows.length ? '（' + rows.length + '）' : '');
      n._draftCuts = true;
      draftChanged(n.id);
      saveSoon();
    };
    box.addEventListener('input', onChange);
    box.addEventListener('change', onChange);
    box.addEventListener('click', onChange);
  }

  /* ------------------------------------------------------------ 工作台双视图渲染 */

  function segIdOf(seg) {
    if (!seg) return '';
    if (!String(seg.segmentId || '').trim()) {
      var l = lf();
      seg.segmentId = (l && l.newSegId) ? l.newSegId() : ('seg_' + Math.random().toString(16).slice(2, 14));
    }
    return String(seg.segmentId);
  }
  function segsOf(n) { return Array.isArray(n && n.segments) ? n.segments : []; }
  /* AI 逐段配词进行中：期间段对象会被写入/重渲染，且服务端 poll 会重建 segments（旧引用失效），
     重烧/规划/执行都要先等配词收尾，避免任务用空提示词开烧或配词结果写进被丢弃的旧对象。 */
  function aiFillBusy(n) { return !!(d.aiFill && d.aiFill.nodeId === String(n && n.id)); }
  function segRefMissing(n, seg) {
    var mx = maxPicRef(String((seg && seg.prompt) || ''));
    return mx > segRefs(n, seg).length;
  }
  function statusLabelOf(n, seg, i, active) {
    var sv = String((seg && seg.status) || 'pending');
    var prog = n._lfdProgress || {};
    if (active && Number(prog.segment) === Number(seg && seg.index)) return '生成中';
    if (sv === 'succeeded') {
      if (seg.stale) return '需复核';
      if (segRefMissing(n, seg)) return '引用缺失';
      return '已完成';
    }
    if (sv === 'running') return '生成中';
    if (sv === 'failed') return '失败';
    if (sv === 'cancelled') return '已取消';
    if (n.jobStatus === 'queued') return '排队';
    if (n._draftCuts || n.jobStatus === 'staged') return '草稿待同步';
    return '待生成';
  }
  function statusClsOf(label) {
    if (label === '已完成') return 'ok';
    if (label === '生成中' || label === '排队') return 'run';
    if (label === '失败') return 'bad';
    if (label === '需复核' || label === '引用缺失' || label === '已取消' || label === '草稿待同步') return 'warn';
    return '';
  }
  function checkMap(n) {
    var key = String(n.id);
    if (!d.checked[key] || typeof d.checked[key] !== 'object') d.checked[key] = {};
    return d.checked[key];
  }
  function checkedIdxs(n) {
    var m = checkMap(n), segs = segsOf(n), out = [];
    segs.forEach(function (s, i) {
      var sid = segIdOf(s);
      if (m[sid] && s.editLocked !== true) out.push(i);
    });
    return out;
  }
  function pendingIdxs(n) {
    return segsOf(n).reduce(function (acc, s, i) { if (s && !s.editLocked && String(s.status || 'pending') !== 'succeeded') acc.push(i); return acc; }, []);
  }
  function failedIdxs(n) {
    return segsOf(n).reduce(function (acc, s, i) {
      var sv = String((s && s.status) || '');
      if (s && !s.editLocked && (sv === 'failed' || sv === 'cancelled')) acc.push(i);
      return acc;
    }, []);
  }
  function segLabelOf(seg, i) {
    var label = String((seg && (seg.shotLabel || seg.index)) || (i + 1));
    return /^镜/.test(label) ? label : '镜' + label;
  }
  function scopeText(n, sc) {
    var segs = segsOf(n), ids = (sc && sc.segment_ids) || [], parts = [];
    ids.forEach(function (sid) {
      var i = segs.findIndex(function (s) { return segIdOf(s) === String(sid); });
      if (i >= 0) parts.push(segLabelOf(segs[i], i) + '（' + fmt2(segs[i].start) + '–' + fmt2(segs[i].end) + 's）');
    });
    if (sc && sc.mode === 'pending') return '补齐未完成 ' + ids.length + ' 段：' + (parts.join('、') || '无');
    return parts.length ? (parts.length + ' 段：' + parts.join('、')) : '未选段';
  }
  function parentNodes() {
    var s = st();
    if (!s || !Array.isArray(s.nodes)) return [];
    var l = lf();
    return s.nodes.filter(function (x) { return isLf(x) && !(l && l.isChild && l.isChild(x)); });
  }
  function queueInfo() {
    var list = parentNodes();
    var running = 0, queued = 0, failed = 0, paused = 0;
    list.forEach(function (x) {
      var sv = String(x.jobStatus || '');
      if (sv === 'queued') queued += 1;
      else if (sv === 'paused') paused += 1;
      else if (isActiveStatus(sv)) running += 1;
      else if (sv === 'failed') failed += 1;
    });
    return { running: running, queued: queued, failed: failed, paused: paused };
  }
  function filterCounts(n) {
    var segs = segsOf(n);
    var c = { all: segs.length, pending: 0, running: 0, failed: 0, stale: 0 };
    segs.forEach(function (s, i) {
      var sv = String((s && s.status) || 'pending');
      var lb = statusLabelOf(n, s, i, isActiveStatus(n.jobStatus));
      if (lb === '待生成' || lb === '草稿待同步') c.pending += 1;
      if (lb === '生成中' || lb === '排队') c.running += 1;
      if (lb === '失败' || lb === '已取消') c.failed += 1;
      if (lb === '需复核' || lb === '引用缺失') c.stale += 1;
      if (sv === 'succeeded' && lb === '已完成') { /* counted in all */ }
    });
    return c;
  }
  function listHtml(n, active) {
    var segs = segsOf(n);
    var ck = checkMap(n);
    var counts = filterCounts(n);
    var q = String(d.search || '').trim().toLowerCase();
    var filters = [['all', '全部'], ['pending', '待生成'], ['running', '运行中'], ['failed', '失败'], ['stale', '需复核']];
    var chips = filters.map(function (f) {
      return '<button type="button" class="lfd-chip' + (d.filter === f[0] ? ' on' : '') +
        '" data-lfd="filter" data-filter="' + f[0] + '">' + f[1] + ' <i>' + (counts[f[0]] || 0) + '</i></button>';
    }).join('');
    var rows = [];
    segs.forEach(function (seg, i) {
      var lb = statusLabelOf(n, seg, i, active);
      if (d.filter === 'pending' && !(lb === '待生成' || lb === '草稿待同步')) return;
      if (d.filter === 'running' && !(lb === '生成中' || lb === '排队')) return;
      if (d.filter === 'failed' && !(lb === '失败' || lb === '已取消')) return;
      if (d.filter === 'stale' && !(lb === '需复核' || lb === '引用缺失')) return;
      if (q) {
        var hay = (segLabelOf(seg, i) + ' ' + String(seg.shotLabel || '') + ' ' + String(seg.prompt || '') +
          ' ' + lb + ' ' + fmt2(seg.start) + ' ' + fmt2(seg.end)).toLowerCase();
        if (hay.indexOf(q) < 0) return;
      }
      var sid = segIdOf(seg);
      var checked = !seg.editLocked && !!ck[sid];
      var vf = seg.videoFile ? outUrl(seg.videoFile) : '';
      var thumbHtml = vf ? '<img src="' + esc(thumb(vf, 240)) + '" alt="">'
        : '<i>' + esc(String(seg.shotLabel || seg.index || i + 1)) + '</i>';
      var chainedRow = i > 0 && n.continuityEnabled !== false && seg.anchor !== false;
      var lockedRow = seg.editLocked === true;
      var lockBusy = !!(d.lockPending && d.lockPending[sid]);
      rows.push('<div class="lfd-li' + (d.sel === i ? ' sel' : '') + (checked ? ' checked' : '') + (lockedRow ? ' is-locked' : '') +
        '" data-lfd-row="' + i + '" data-lfd-clip="' + i + '">' +
        '<input type="checkbox" class="lfd-li-ck" data-lfd-check="' + i + '"' + (checked ? ' checked' : '') +
          (lockedRow ? ' disabled' : '') + ' aria-label="勾选分镜 ' + (i + 1) + '" title="勾选加入执行范围（不会直接开跑）">' +
        '<span class="lfd-li-thumb">' + thumbHtml + '</span>' +
        '<span class="lfd-li-main">' +
          '<span class="lfd-li-top"><b>镜' + esc(seg.shotLabel || seg.index || (i + 1)) + '</b>' +
            '<button type="button" class="lfd-lock-btn' + (lockedRow ? ' on' : '') + '" data-lfd="toggle-lock" data-idx="' + i + '"' +
              (active || lockBusy ? ' disabled' : '') + ' title="' +
              (lockedRow ? '已锁定：可预览、复制，不可替换（点击解锁）' : '点击锁定本镜，防止误改或误重跑') + '">' +
              '<svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">' +
              '<rect x="4" y="9" width="12" height="9" rx="2"/><path d="M6 9V6a4 4 0 0 1 8 0' + (lockedRow ? 'v3' : '') + 'M10 12v3"/></svg>' + '</button>' +
            '<span class="lfd-badge ' + statusClsOf(lb) + '">' + esc(lb) + '</span>' +
            (i > 0 ? '<button type="button" class="lfd-seam-pill' + (chainedRow ? ' on' : '') +
              '" data-lfd-joint="' + i + '"' + (active || lockedRow ? ' disabled' : '') +
              ' title="' + (lockedRow ? '已锁定，先解锁再改衔接方式' : (chainedRow ? '已衔接上段（点击切换为独立硬切）' : '独立硬切（点击开启本段衔接上段）')) + '">' +
              (chainedRow ? '衔接' : '硬切') + '</button>' : '') +
            qualityBadgeHtml(seg) + overDurBadge(seg, n) + aiQcBadgeHtml(seg) + '</span>' +
          '<span class="lfd-li-sub">' + fmt2(seg.start) + '–' + fmt2(seg.end) + 's · ' + fmt1(segDur(seg)) + 's' +
            (segElapsed(seg) != null ? ' · 耗时 ' + fmtElapsed(segElapsed(seg)) : '') + '</span>' +
          '<span class="lfd-li-pv">' + esc(promptPreview(n, seg).slice(0, 42)) + '</span>' +
        '</span></div>');
    });
    var picked = checkedIdxs(n);
    return '<div class="lfd-left-head">' +
        '<div class="lfd-left-top">' +
          '<button type="button" class="lfd-btn wb-close-left" data-lfd="toggle-left" aria-label="关闭列表">×</button>' +
          '<input type="search" class="lfd-search" data-lfd-search value="' + esc(d.search || '') +
            '" placeholder="搜索镜号 / 提示词 / 状态">' +
          '<button type="button" class="lfd-btn primary sm lfd-add-shot-btn" data-lfd="append-shot"' +
            (active ? ' disabled' : '') + ' title="手动添加一个新镜头（5 秒）">＋ 镜头</button>' +
        '</div>' +
        '<div class="lfd-chips">' + chips + '</div>' +
      '</div>' +
      '<div class="lfd-list" data-lfd-list>' +
        (rows.length ? rows.join('') : '<div class="lfd-empty-list">没有符合筛选的分镜</div>') +
      '</div>' +
      '<div class="lfd-left-foot">' +
        '<span class="lfd-picked">已选 <b>' + picked.length + '</b> 段' +
          (picked.length ? ' · 范围在提交前确认' : ' · 勾选不开跑') + '</span>' +
        '<span class="lfd-sp"></span>' +
        (picked.length ? '<button type="button" class="lfd-btn sm" data-lfd="lock-selected"' + (active ? ' disabled' : '') + ' title="批量锁定已勾选的分镜">🔒 锁所选</button>' : '') +
        '<button type="button" class="lfd-btn sm" data-lfd="fill-empty-video"' + (active ? ' disabled' : '') + ' title="只选未锁定的待生成空片（不合片，先确认）">补空片</button>' +
        '<button type="button" class="lfd-btn sm" data-lfd="fill-gap-next"' + (active ? ' disabled' : '') + ' title="从当前未完成段向后连续补到下一成片或锁段即停（不合片）">补到下片</button>' +
        (picked.length ? '<button type="button" class="lfd-btn" data-lfd="clear-checks">清空</button>' : '') +
        '<button type="button" class="lfd-btn primary" data-lfd="run-selected"' +
          (active || !picked.length ? ' disabled' : '') + '>' +
          (picked.length ? ('▶ 生成所选 ' + picked.length + ' 段') : '▶ 生成所选') + '</button>' +
      '</div>';
  }
  /* 连播试片专用时间轴（挂在播放器正下方）：
     直观展示当前播放到第几段、每段是否有成片、每个衔接点（🔗 衔接 / ✂ 硬切），
     播放头由 timeupdate 直接改 left 样式，不重建 DOM，绝不打断播放。 */
  function playbarHtml(n, segs, curIdx) {
    if (!segs || segs.length < 2) return '';
    var hasAny = segs.some(function (s) { return !!(s && s.videoFile); });
    if (!hasAny && !d.continuing && !d.finalPlay) return '';
    var total = Math.max(0.1, lastEnd(n) || segs.reduce(function (a, s) { return a + segDur(s); }, 0));
    var master = n.continuityEnabled !== false;
    var cur = segs[curIdx] || segs[0];
    var curStart = Number(cur && cur.start || 0);
    var headPct = Math.max(0, Math.min(100, (curStart / total) * 100));
    var segEls = '', seamEls = '';
    segs.forEach(function (s, k) {
      var st0 = Number(s.start) || 0, dur = segDur(s);
      var lp = (st0 / total) * 100, wp = Math.max(1.2, (dur / total) * 100);
      var hasV = !!s.videoFile;
      segEls += '<button type="button" class="lfd-pb-seg' + (k === curIdx ? ' active' : '') +
        (hasV ? ' has-v' : ' no-v') + '" data-lfd="pb-jump" data-idx="' + k +
        '" style="left:' + lp.toFixed(3) + '%;width:' + wp.toFixed(3) + '%" title="' +
        esc('镜' + (s.shotLabel || s.index || (k + 1)) + ' · ' + fmt1(dur) + 's · ' + (hasV ? '已成片（点击跳转播放）' : '待生成')) + '">' +
        '<span>S' + (k + 1) + '</span></button>';
      if (k > 0) {
        var chained = master && s.anchor !== false;
        seamEls += '<span class="lfd-pb-seam ' + (chained ? 'is-chain' : 'is-cut') +
          '" style="left:' + lp.toFixed(3) + '%" title="' +
          esc('S' + k + (chained ? ' ↔ S' + (k + 1) + ' · 衔接上段' : ' ✂ S' + (k + 1) + ' · 独立硬切')) + '">' +
          '<i>' + (chained ? '🔗' : '✂') + '</i></span>';
      }
    });
    var isCont = !!(d.continuing || d.finalPlay);
    return '<div class="lfd-playbar' + (isCont ? ' is-cont' : '') + '" data-lfd-playbar="1">' +
      '<div class="lfd-pb-head">' +
        '<span class="lfd-pb-mode">' + (isCont ? '▶ 连播试片中' : '试片时间轴') + '</span>' +
        '<b class="lfd-pb-cur" data-lfd-pb-cur>第 ' + (curIdx + 1) + '/' + segs.length + ' 段 · ' + esc(segLabelOf(cur, curIdx)) + '</b>' +
        '<span class="lfd-pb-tc" data-lfd-pb-tc>' + fmt2(curStart) + 's / ' + fmt2(total) + 's</span>' +
        '<span class="lfd-pb-legend"><i class="dot-chain"></i>衔接 <i class="dot-cut"></i>硬切</span>' +
        '<span class="lfd-sp"></span>' +
        (isCont ? '<button type="button" class="lfd-mini-btn' + (d.pbLoop ? ' on' : '') + '" data-lfd="pb-loop" title="播完最后一段后从头循环">🔁 循环</button>' : '') +
        (isCont ? '<button type="button" class="lfd-mini-btn" data-lfd="pb-stop" title="退出连播模式">退出连播</button>' : '') +
      '</div>' +
      '<div class="lfd-pb-track" data-total="' + total.toFixed(4) + '">' +
        segEls + seamEls +
        '<div class="lfd-pb-headmark" data-lfd-pb-head style="left:' + headPct.toFixed(3) + '%"></div>' +
      '</div>' +
    '</div>';
  }

  function stageHtml(n, active) {
    var segs = segsOf(n);
    if (!segs.length) {
      return '<div class="lfd-stage-empty" data-lfd-drop="global-any"><div class="lfd-empty-title">先设置公共素材和提示词</div>' +
        '<div class="lfd-guide-steps">' +
          '<div><b>① 公共素材</b>：在右栏「公共素材 &amp; 提示词」里选画布节点引用或上传公共参考图 / 参考视频 / 参考音频（引用不复制，改源节点自动跟随；每个镜头默认继承）。</div>' +
          '<div><b>② 统一提示词 / 剧本</b>：在同一处写公共人物、场景、风格、动作；或点「粘贴剧本自动分段」把整段剧本粘进来自动拆镜头。</div>' +
          '<div><b>③ 排镜头</b>：点下面「规划分镜」按' +
            (isMulti(n) ? '提示词镜头时间码 / 总时长' : '音频气口') + '自动排段，或点「＋ 添加镜头」手动加一段 5 秒镜头。</div>' +
        '</div>' +
        '<div class="lfd-empty-acts">' +
          '<button class="lfd-btn wb-open-materials" data-lfd="toggle-right">公共素材与统一词</button>' +
          '<button class="lfd-btn primary" data-lfd="paste-open"' + (active ? ' disabled' : '') + '>粘贴剧本自动分段</button>' +
          '<button class="lfd-btn" data-lfd="plan"' + (active ? ' disabled' : '') + '>规划分镜</button>' +
          '<button class="lfd-btn" data-lfd="append-shot"' + (active ? ' disabled' : '') + '>＋ 添加镜头</button>' +
        '</div>' +
        '<div class="lfd-empty-acts lfd-empty-import"><span class="lfd-empty-import-lbl">直接导入公共素材：</span>' +
          '<label class="lfd-btn' + (active ? ' disabled' : '') + '">上传图片<input type="file" accept="image/*" multiple hidden data-lfd-gapload' + (active ? ' disabled' : '') + '></label>' +
          '<label class="lfd-btn' + (active ? ' disabled' : '') + '">上传视频<input type="file" accept="video/*" multiple hidden data-lfd-gmupload data-kind="video"' + (active ? ' disabled' : '') + '></label>' +
          '<label class="lfd-btn' + (active ? ' disabled' : '') + '">上传音频<input type="file" accept="audio/*" multiple hidden data-lfd-gmupload data-kind="audio"' + (active ? ' disabled' : '') + '></label>' +
        '</div></div>';
    }
    var i = (d.sel >= 0 && d.sel < segs.length) ? d.sel : 0;
    var seg = segs[i];
    var lb = statusLabelOf(n, seg, i, active);
    var hasPrev = i > 0, hasNext = i < segs.length - 1;
    var hist = Array.isArray(seg.history) ? seg.history.length : 0;
    var hasV = !!seg.videoFile;
    var chainedCur = i > 0 && n.continuityEnabled !== false && seg.anchor !== false;
    return '<div class="lfd-stage-head">' +
        '<span class="lfd-stage-idx">第 ' + (i + 1) + ' / ' + segs.length + ' 段</span>' +
        '<b class="lfd-stage-name">' + esc(segLabelOf(seg, i)) + '</b>' +
        '<span class="lfd-stage-time">' + fmt2(seg.start) + '–' + fmt2(seg.end) + 's · ' + fmt1(segDur(seg)) + 's</span>' +
        '<span class="lfd-badge ' + statusClsOf(lb) + '">' + esc(lb) + '</span>' +
        (i > 0 ? '<button type="button" class="lfd-seam-pill' + (chainedCur ? ' on' : '') +
          '" data-lfd-joint="' + i + '"' + (active || seg.editLocked ? ' disabled' : '') +
          ' title="' + (chainedCur ? '本段衔接上段画面，点击切为独立硬切' : '本段为独立硬切，点击开启衔接上段') + '">' +
          (chainedCur ? '🔗 衔接上段' : '✂ 独立硬切') + '</button>' : '') +
        qualityBadgeHtml(seg) + overDurBadge(seg, n) + aiQcBadgeHtml(seg) +
        (segElapsed(seg) != null
          ? '<span class="lfd-badge lfd-elapsed" title="本段生成耗时">耗时 ' + esc(fmtElapsed(segElapsed(seg))) + '</span>' : '') +
        (hist ? '<span class="lfd-badge" title="' + (hasV ? '旧产物已归档，可回看' : '当前段未成片，以下历史留档可供回退选用') + '">' +
          (hasV ? ('旧版本 ×' + hist) : ('历史留档 ×' + hist + '（当前未成片）')) + '</span>' : '') +
      '</div>' +
      ((String(seg.status || '') === 'failed' || String(seg.status || '') === 'cancelled') && seg.error
        ? '<div class="lfd-stage-err" role="alert"><span class="lfd-stage-err-txt" title="' + esc(seg.error) + '">' + esc(seg.error) + '</span>' +
          '<button type="button" class="lfd-btn" data-lfd="copy-seg-err" title="复制完整报错">复制报错</button></div>' : '') +
      '<div class="lfd-seam-loop" data-lfd-seam-loop>' +
      '<div class="lfd-stage-player" data-lfd-stage="' + i + '">' + previewHtml(seg, true, n) +
        '<div class="lfd-seam-host" data-lfd-seam-host></div></div>' +
      ((d.continuing || d.finalPlay) ? playbarHtml(n, segs, i) : '') +
      '<div class="lfd-stage-bar">' +
        '<button type="button" class="lfd-btn" data-lfd="toggle-left" title="收起/展开分镜列表（给视频和时间轴腾空间）">☰ 列表</button>' +
        '<button type="button" class="lfd-btn" data-lfd="toggle-right" title="收起/展开本段编辑栏">✎ 编辑</button>' +
        '<span class="lfd-sp"></span>' +
        '<button type="button" class="lfd-btn" data-lfd="prev-seg"' + (hasPrev ? '' : ' disabled') + '>‹ 上镜</button>' +
        '<button type="button" class="lfd-btn" data-lfd="frame-back" title="上一帧（←，按 24 fps）"' + (hasV ? '' : ' disabled') + '>−1 帧</button>' +
        '<button type="button" class="lfd-btn primary" data-lfd="play-seg" title="从头播放本段">▶ 本段</button>' +
        '<button type="button" class="lfd-btn" data-lfd="frame-next" title="下一帧（→，按 24 fps）"' + (hasV ? '' : ' disabled') + '>+1 帧</button>' +
        '<button type="button" class="lfd-btn' + ((d.continuing || d.finalPlay) ? ' on' : '') + '" data-lfd="play-all" title="从本段起连续播放，带下方片段与衔接点时间轴">连播试片</button>' +
        '<button type="button" class="lfd-btn" data-lfd="next-seg"' + (hasNext ? '' : ' disabled') + '>下镜 ›</button>' +
        ((String(seg.status || '') === 'failed' || String(seg.status || '') === 'cancelled')
          ? '<button type="button" class="lfd-btn primary" data-lfd="rerun" data-idx="' + i + '"' +
            (active || isPaused(n) ? ' disabled' : '') + '>↻ 重试本段</button>' : '') +
        '<span class="lfd-sp"></span>' +
        '<button type="button" class="lfd-btn" data-lfd="toggle-focus" title="专注预览（快捷键 F）：隐藏侧栏与顶栏，不中断播放">专注</button>' +
        '<button type="button" class="lfd-btn" data-lfd="fullscreen"' + (hasV ? '' : ' disabled') + '>全屏</button>' +
      '</div>' +
      seamLoopHtml(n, i) + '</div>' +
      stageMoreHtml(n, seg, i, active) +
      versionsHtml(n, seg, active);
  }
  function cutRowHtml(n, active) {
    var segs = segsOf(n);
    var multi = isMulti(n);
    var mode = n.cutMode === 'cuts' ? 'cuts' : ((n.cutMode === 'script' && multi) ? 'script' : 'auto');
    var cuts = (Array.isArray(n.cutPoints) && n.cutPoints.length)
      ? n.cutPoints : (lf() && lf().draftCuts ? lf().draftCuts(n) : []);
    var cutsVal = mode === 'script' ? ''
      : cuts.map(function (x) { return fmt2(x).replace(/0+$/, '').replace(/\.$/, ''); }).join(', ');
    var totalVal = Number(n.totalSeconds || recOf(n).total_seconds || 15);
    var cutsHint = mode === 'script'
      ? '按统一提示词里的镜头时间码/镜头条目排（没有镜头就 AI 拆）'
      : (multi ? '如 8, 16（段边界秒）' : '如 6.44, 16.46');
    return '<div class="lfd-cutrow">' +
      (multi ? '<span class="lfd-lbl">总时长</span>' +
        '<input class="lfd-cuts lfd-total" data-lfd-total type="number" min="' +
          esc(Number(recOf(n).total_seconds_min || 2)) + '" max="' + esc(Number(recOf(n).total_seconds_max || 120)) +
          '" step="1" value="' + esc(totalVal) + '"' + (active ? ' disabled' : '') + '>' +
        '<span class="lfd-lbl">s</span>' : '') +
      '<span class="lfd-lbl">切点</span>' +
      '<select class="lfd-select" data-lfd-cutmode' + (active ? ' disabled' : '') + '>' +
        '<option value="auto"' + (mode === 'auto' ? ' selected' : '') + '>' +
          (multi ? '自动（有剧本按剧本，否则按总时长）' : '自动（闭口 / 气口）') + '</option>' +
        (multi ? '<option value="script"' + (mode === 'script' ? ' selected' : '') +
          '>按提示词/剧本分镜</option>' : '') +
        '<option value="cuts"' + (mode === 'cuts' ? ' selected' : '') + '>手动切点</option>' +
      '</select>' +
      '<input class="lfd-cuts" data-lfd-cuts type="text" placeholder="' +
        esc(cutsHint) + '" value="' +
        esc(cutsVal) + '"' + (mode !== 'cuts' || active ? ' disabled' : '') + '>' +
      '<button class="lfd-btn" data-lfd="apply-cuts"' + ((mode === 'cuts' || mode === 'script') && !active ? '' : ' disabled') +
        '>' + (mode === 'script' ? '按剧本重排' : '按切点重排') + '</button>' +
      '<span class="lfd-lbl">目标 ' + fmt1(n.targetSeconds || 12) + 's/段</span>' +
      '<label class="lfd-aiplan' + (aiPlanOn() ? ' on' : '') +
        '" title="规划分镜后，自动用 AI 给空提示词的段逐段配词（结合相邻分镜、硬切设置与音频用途）">' +
        '<input type="checkbox" data-lfd-aiplan' + (aiPlanOn() ? ' checked' : '') +
        (active ? ' disabled' : '') + '>规划后 AI 配词</label>' +
      '<span class="lfd-sp"></span>' +
      (!multi && Number(n._audioDuration || 0) > 0 && segs.length &&
        Math.abs(lastEnd(n) - Number(n._audioDuration)) > 0.55
        ? '<span class="lfd-total-warn" data-lfd-total-warn>⚠ 分镜总长 ' + fmt1(lastEnd(n)) +
          's ≠ 母带 ' + fmt1(n._audioDuration) + 's</span>' : '') +
      (segs.some(function (s) { return overDur(s, n); })
        ? '<span class="lfd-total-warn" data-lfd-overdur-warn>⚠ 有段超 ' + fmt1(recMaxSeconds(n)) + 's，建议拆段</span>' : '') +
      '<span class="lfd-sync-txt">' + esc(n._draftCuts ? '草稿待同步：点保存/生成时同步' : '草稿已同步') + '</span>' +
      '</div>';
  }
  function bottomHtml(n, active) {
    var segs = segsOf(n);
    var tools = '<div class="lfd-grouptools">' +
      '<button class="lfd-btn" data-lfd="append-shot"' + (active ? ' disabled' : '') +
        ' title="在末尾添加一个新镜头（5 秒），不动已有镜头；之后可改时长/提示词/素材">＋ 添加镜头</button>' +
      '<button class="lfd-btn" data-lfd="add-group"' + (active ? ' disabled' : '') +
        ' title="' + (segs.length ? '拆分当前段：从中间拆成两段（镜头 +1，只改分镜不改总时长）'
          : '手动添加第一个镜头（5 秒）') + '">✂ 拆分本段</button>' +
      '<button class="lfd-btn" data-lfd="dup-group"' + (active || !segs.length ? ' disabled' : '') +
        ' title="拆分当前段并复制提示词/参考图/种子（镜头 +1）">复制本段</button>' +
      '<button class="lfd-btn danger" data-lfd="del-group"' + (active || segs.length <= 1 ? ' disabled' : '') +
        ' title="删除当前分组（时长并入相邻段）">删除本段</button>' +
      '<span class="lfd-sp"></span>' +
      '<button class="lfd-btn sm" data-lfd="prev-group" hidden>上一段</button>' +
      '<button class="lfd-btn sm" data-lfd="next-group" hidden>下一段</button>' +
      '<button class="lfd-btn sm' + (d.single ? ' on' : '') + '" data-lfd="single-mode" hidden>单显</button>' +
      '<button class="lfd-btn sm' + (commonOpen(n) ? ' on' : '') + '" data-lfd="common-toggle" hidden>公共素材</button>' +
    '</div>';
    if (!segs.length) return tools + cutRowHtml(n, active);
    return '<div class="lfd-stage-tl"><div class="wb-timeline-head">' + tools +
      '<button type="button" class="lfd-btn" data-lfd="toggle-cuts" aria-expanded="' + !!d.cutsOpen + '">切点设置</button>' +
      tlBarHtml(n, active) + '</div>' +
      '<div class="wb-cut-panel"' + (d.cutsOpen ? '' : ' hidden') + '>' + cutRowHtml(n, active) + '</div>' +
      '<div class="lfd-tlrow"><div class="lfd-tl"><div class="lfd-tl-inner' +
      (d.trackFit ? ' wb-fit' : d.zoomMode === 'detail' ? ' detail' : '') + '" style="--wb-clips:' +
      segs.length + '">' + timelineHtml(n) + '</div></div></div></div>';
  }
  /* 范围确认 / 依赖 / 合并质量 / AI 重新分镜：统一做成居中弹窗卡片（#lfdModal）；
     原来内联在顶栏下方，会把整个工作台挤下去，画布点生成时导演台没开更是什么都看不到 */
  function noticeModalCards(n) {
    var segs = segsOf(n);
    var cards = [];
    if (d.scopeConfirm && d.scopeConfirm.nodeId === String(n.id)) {
      var pendingPlan = d.scopeConfirm;
      var result = pendingPlan.result;
      var canAdd = result && !result.can_run && (result.missing_dependencies || []).length && !pendingPlan.scope.include_dependencies;
      var labels = new Map(segs.map(function (s, i) { return [segIdOf(s), segLabelOf(s, i)]; }));
      var wb = ux() && ux().workbench;
      var plan = wb ? wb.planHtml(pendingPlan, function (id) { return labels.get(id) || '未知分镜'; }, esc) : '';
      cards.push('<div class="lfd-notice lfd-modal-card" data-lfd-notice="scope">' +
        '<div class="lfd-modal-head"><b>提交前确认范围</b><span class="lfd-sp"></span>' +
          '<button type="button" class="lfd-x" data-lfd="cancel-scope" title="取消 (Esc)">×</button></div>' +
        '<div class="lfd-modal-body">' +
          '<div class="lfd-modal-lead">原选范围：' + esc(scopeText(n, d.scopeConfirm.scope)) + '</div>' +
          plan +
        '</div>' +
        '<div class="lfd-modal-foot">' +
          '<button type="button" class="lfd-btn" data-lfd="cancel-scope">取消</button>' +
          (canAdd || pendingPlan.error
            ? '<button type="button" class="lfd-btn primary" data-lfd="review-scope">' +
              (canAdd ? '加入前置并重新预览' : '重新预览') + '</button>'
            : '<button type="button" class="lfd-btn primary" data-lfd="confirm-scope"' +
              (isActiveStatus(n.jobStatus) || !result || !result.can_run ? ' disabled' : '') + '>确认执行</button>') +
        '</div></div>');
    }
    if (d.depConfirm && d.depConfirm.nodeId === String(n.id)) {
      var miss = (d.depConfirm.missing || []).map(function (sid) {
        var i = segs.findIndex(function (s) { return segIdOf(s) === String(sid); });
        return i >= 0 ? segLabelOf(segs[i], i) : String(sid);
      }).join('、');
      cards.push('<div class="lfd-notice warn lfd-modal-card" data-lfd-notice="deps">' +
        '<div class="lfd-modal-head"><b>锚点接续缺前置段</b><span class="lfd-sp"></span>' +
          '<button type="button" class="lfd-x" data-lfd="cancel-scope" title="取消 (Esc)">×</button></div>' +
        '<div class="lfd-modal-body">' +
          '<div class="lfd-modal-lead">缺少：' + esc(miss || '前置段') + '</div>' +
          '<div class="lfd-notice-sub">衔接上段的段需要上一段成片当锚点；可明确加入依赖段一起执行，或取消后关闭该段衔接</div>' +
        '</div>' +
        '<div class="lfd-modal-foot">' +
          '<button type="button" class="lfd-btn" data-lfd="cancel-scope">取消</button>' +
          '<button type="button" class="lfd-btn primary" data-lfd="confirm-deps">查看含前置的计划</button>' +
        '</div></div>');
    }
    if (d.mergeConfirm && d.mergeConfirm.nodeId === String(n.id)) {
      var badIdxs = (d.mergeConfirm.idxs || []).filter(function (i) {
        return segs[i] && (qualityWarnings(segs[i]).length || segs[i].stale);
      });
      if (badIdxs.length) {
        cards.push('<div class="lfd-notice warn lfd-merge-q lfd-modal-card" data-lfd-notice="merge-quality">' +
          '<div class="lfd-modal-head"><b>合并前确认</b><span class="lfd-sp"></span>' +
            '<button type="button" class="lfd-x" data-lfd="merge-cancel" title="取消 (Esc)">×</button></div>' +
          '<div class="lfd-modal-body">' +
            '<div class="lfd-modal-lead">' + badIdxs.length +
              ' 段需复核（质量警告 / ⛓锚点已变），保留会原样合进成片；重跑该段后需重新合并。</div>' +
            badIdxs.map(function (i) {
              var why = qualityWarnings(segs[i]).map(function (w) { return w.text; });
              if (segs[i].stale) why.unshift('⛓ 锚点已变（上段成片变了，本段仍用旧锚点）');
              return '<div class="lfd-merge-q-seg">' + esc(segLabelOf(segs[i], i)) + '：' +
                esc(why.join('；')) +
                ' <button type="button" class="lfd-btn sm" data-lfd="merge-rerun" data-idx="' + i +
                '">重跑该段</button></div>';
            }).join('') +
          '</div>' +
          '<div class="lfd-modal-foot">' +
            '<button type="button" class="lfd-btn" data-lfd="merge-cancel">取消</button>' +
            '<button type="button" class="lfd-btn primary" data-lfd="merge-keep">保留并合并</button>' +
          '</div></div>');
      }
    }
    if (d.restory && !d.restory.busy && d.restory.nodeId === String(n.id) &&
        Array.isArray(d.restory.segments)) {
      var fid = d.restory.fidelity || {};
      cards.push('<div class="lfd-notice lfd-restory lfd-modal-card" data-lfd-notice="restory">' +
        '<div class="lfd-modal-head"><b>AI 重新分镜预览</b>' +
          '<span class="lfd-pf-dim">确认后应用，原提示词保留可回滚</span>' +
          '<span class="lfd-sp"></span>' +
          '<button type="button" class="lfd-x" data-lfd="restory-cancel" title="取消 (Esc)">×</button></div>' +
        '<div class="lfd-modal-body">' +
          '<div class="lfd-modal-lead">保真校验：对白 ' + esc(fid.dialogue_kept) + '/' + esc(fid.dialogue_total) +
            ' 逐字保留 · 动作/表情词 ' + esc(fid.keywords_kept) + '/' + esc(fid.keywords_total) + ' 覆盖</div>' +
          d.restory.segments.map(function (sg, i2) {
            return '<div class="lfd-restory-seg"><span>' + esc(sg.shotLabel || ('镜头' + (i2 + 1))) +
              ' · ' + fmt1(sg.duration) + 's · 衔接 ' + esc(sg.seam || '') +
              (sg.seam_note ? '（' + esc(sg.seam_note) + '）' : '') +
              ' · 参考图 ' + ((sg.images || []).length) + ' 张</span>' +
              '<textarea data-lfd-restory-prompt="' + i2 + '" rows="2">' + esc(sg.prompt || '') + '</textarea></div>';
          }).join('') +
        '</div>' +
        '<div class="lfd-modal-foot">' +
          '<button type="button" class="lfd-btn" data-lfd="restory-cancel">取消</button>' +
          '<button type="button" class="lfd-btn primary" data-lfd="restory-apply">确认应用分镜</button>' +
        '</div></div>');
    }
    return cards.join('');
  }
  function topHtml(n) {
    var segs = segsOf(n);
    var active = isActiveStatus(n.jobStatus);
    var total = totalOf(n);
    var picked = checkedIdxs(n);
    var pend = pendingIdxs(n);
    var multi = isMulti(n);
    var prog = n._lfdProgress || {};
    var paused = isPaused(n);
    var busy = active || paused;
    var progTxt = active ? ('第 ' + (prog.segment || '?') + '/' + (prog.total || segs.length) + ' 段' +
      (prog.stage ? ' · ' + prog.stage : '')) : '';
    var doneTxt = segs.length ? ('已完成 ' + doneCount(n) + '/' + segs.length + ' 段') : '';
    var pf = pfOf(n);
    var pfBad = pfBlockers(n).length;
    var jobCls = active ? 'run' : (n.jobStatus === 'failed' ? 'bad' : (n.jobStatus === 'done' ? 'ok'
      : ((n.jobStatus === 'staged' || paused) ? 'warn' : '')));
    var runTxt = picked.length ? ('▶ 生成所选 ' + picked.length + ' 段')
      : (!n.jobId ? '▶ 生成' : (pend.length ? ('▶ 补齐未完成 ' + pend.length + ' 段') : '▶ 重新生成'));
    var q = queueInfo();
    var parents = parentNodes();
    var opts = parents.map(function (x) {
      return '<option value="' + esc(x.id) + '"' + (String(x.id) === String(n.id) ? ' selected' : '') + '>' +
        esc((x.name || '长视频').slice(0, 16)) + '</option>';
    }).join('');
    var moreBad = pfBad;
    return '<div class="lfd-top lfd-wb-topbar">' +
        '<button type="button" class="lfd-btn lfd-back" data-lfd="close-director" title="Esc">← 返回画布</button>' +
        '<span class="lfd-vtabs"><button type="button" class="lfd-vtab" data-lfd="close-director">画布</button>' +
          '<button type="button" class="lfd-vtab on">导演台</button></span>' +
        '<b class="lfd-top-title">导演台</b>' +
        '<label class="lfd-node-pick" title="切换当前集 / 长视频"><select data-lfd-pick-node>' + opts + '</select></label>' +
        modelSelectHtml(n, active) +
        '<span class="lfd-top-stat">' + esc(segs.length ? (segs.length + ' 段 · ' + fmt1(total) + 's') : (typeLabel(n) + ' · 待排分镜')) + '</span>' +
        '<span class="lfd-badge ' + jobCls + '">' + esc(jobText(n.jobStatus)) + '</span>' +
        (doneTxt ? '<span class="lfd-top-prog">' + esc(doneTxt) + '</span>' : '') +
        (timingText(n) ? '<span class="lfd-top-prog lfd-top-timing" data-lfd-timing title="生成耗时（job.timing / 各段耗时汇总）">' +
          esc(timingText(n)) + '</span>' : '') +
        (progTxt ? '<span class="lfd-top-prog">' + esc(progTxt) + '</span>' : '') +
        '<span class="lfd-save-state' + (n._draftCuts ? ' dirty' : '') + '">' +
          (n._draftCuts ? '● 草稿待同步' : '✓ 已同步') + '</span>' +
        '<span class="lfd-queue" title="整张画布的任务队列统计（不限于当前长视频节点）">画布队列：运行 ' + q.running + ' · 排队 ' + q.queued +
          (q.paused ? ' · 暂停 ' + q.paused : '') + '</span>' +
        '<span class="lfd-sp"></span>' +
        '<button class="lfd-btn" data-lfd="plan"' + (busy ? ' disabled' : '') +
          ' title="按当前提示词/切点重排分镜">规划分镜</button>' +
        '<button class="lfd-btn primary" data-lfd="run"' + (busy ? ' disabled' : '') + '>' + esc(runTxt) + '</button>' +
        '<button class="lfd-btn" data-lfd="merge"' +
          (busy || !n.jobId || !segs.length || doneCount(n) < segs.length ? ' disabled' : '') +
          ' title="' + esc(!segs.length ? '先规划并生成分镜后再合并'
            : (doneCount(n) < segs.length
              ? ('还有 ' + (segs.length - doneCount(n)) + ' 段未成片，全部完成后可合并')
              : '合并全部已成片段落')) + '">' +
          esc(mergeLabel(n)) + '</button>' +
        (active ? '<button class="lfd-btn" data-lfd="pause" title="暂停队列：当前段跑完后停下，可继续">⏸ 暂停</button>' : '') +
        (paused ? '<button class="lfd-btn primary" data-lfd="resume">▶ 继续</button>' : '') +
        (busy ? '<button class="lfd-btn danger" data-lfd="cancel">取消任务</button>' : '') +
        /* 低频操作收进「更多」下拉：AI 重新分镜 / AI 配词 / 生成前清单 / 全部重烧 / 重试失败项 */
        '<span class="lfd-top-more">' +
          '<button type="button" class="lfd-btn" data-lfd="top-more" title="更多：AI 重新分镜 / AI 配词 / 生成前清单 / 全部重烧">' +
            '更多 ' + (d.topMoreOpen ? '▴' : '▾') +
            (moreBad ? ' <b class="lfd-pf-bad">⛔' + moreBad + '</b>' : '') + '</button>' +
          (d.topMoreOpen ? '<div class="lfd-more-menu">' +
            '<button type="button" class="lfd-btn" data-lfd="preflight"' + (pf && pf.busy ? ' disabled' : '') +
              ' title="生成前校验段数/素材/对白与预计耗时（弹窗查看，有拦截项不提交）">' +
              (pf && pf.busy ? '清单校验中…' : '生成前清单') +
              (pfBad ? ' <b class="lfd-pf-bad">⛔' + pfBad + '</b>' : '') + '</button>' +
            moreAiModelHtml(n) +
            '<button type="button" class="lfd-btn" data-lfd="ai-prompts"' + (busy || !segs.length ? ' disabled' : '') +
              ' title="用公共统一提示词 + 段上下文，给空提示词的段逐段生成提示词（接续段不再重新起唱）">' +
              (d.aiFill && d.aiFill.nodeId === String(n.id)
                ? 'AI 配词中 ' + d.aiFill.done + '/' + d.aiFill.total : 'AI 配词') + '</button>' +
            '<button type="button" class="lfd-btn" data-lfd="restory"' + (busy ? ' disabled' : '') +
              ' title="AI 按原提示词+参考图/视频/音频重新分段衔接；核心剧情/对白/动作/表情保真校验，不改原文">' +
              (d.restory && d.restory.busy && d.restory.nodeId === String(n.id) ? 'AI 重新分镜中…' : 'AI 重新分镜') + '</button>' +
            (n._restoryBackup ? '<button type="button" class="lfd-btn" data-lfd="restory-rollback" title="恢复 AI 重新分镜前的原分镜">回滚原分镜</button>' : '') +
            (failedIdxs(n).length ? '<button type="button" class="lfd-btn" data-lfd="retry-failed"' + (busy ? ' disabled' : '') +
              '>重试失败项 ' + failedIdxs(n).length + '</button>' : '') +
            '<button type="button" class="lfd-btn" data-lfd="rerun-all"' + (busy ? ' disabled' : '') +
              ' title="按当前分镜重烧全部段（先弹窗确认范围）">全部重烧</button>' +
          '</div>' : '') +
        '</span>' +
        (ux() && ux().recorder ? ux().recorder.triggerHtml() : '') +
        (window.__lfdSimple && window.__lfdSimple.toggleHtml ? window.__lfdSimple.toggleHtml() : '') +
        '<button class="lfd-x" data-lfd="close-director" title="关闭 (Esc)">×</button>' +
      '</div>';
  }
  /* 空项目先准备公共素材；已有分镜默认直接编辑，保留用户主动选择的标签。 */
  function commonOpen(n) { return !!n && (!segsOf(n).length || d.common[String(n.id)] === true); }
  function toggleCommon(n) {
    var open = !commonOpen(n);
    d.common[String(n.id)] = open;
    if (open) {
      /* 窄屏右栏是抽屉：展开公共素材时顺手把右栏打开 */
      var pR = document.querySelector('#lfdDirector .lfd-panel');
      if (pR) pR.classList.add('show-right');
    }
    forceRender();
  }
  function commonBoxHtml(n, active) {
    var open = commonOpen(n);
    return '<div class="lfd-common-box">' +
      '<div class="lfd-common-bar"><b>公共素材 &amp; 提示词</b>' +
        '<span class="lfd-common-tag">人物 / 场景优先在这里设，所有镜头默认继承</span>' +
        '<span class="lfd-sp"></span>' +
        '<button type="button" class="lfd-mini-btn" data-lfd="toggle-common" title="' +
          (open ? '收起公共素材与提示词' : '展开公共素材与提示词') + '">' + (open ? '收起' : '展开') + '</button>' +
      '</div>' + (open ? commonHtml(n, active) : '') + '</div>';
  }
  function rightHtml(n, active) {
    var segs = segsOf(n);
    var showCommon = !segs.length || commonOpen(n);
    var imgN = sharedImgs(n).length;
    var audN = sharedMediaRefs(n, 'audio').length;
    var i = (d.sel >= 0 && d.sel < segs.length) ? d.sel : 0;
    var tabs = '<div class="lfd-right-tabs">' +
      '<button type="button" class="lfd-btn wb-close-right" data-lfd="toggle-right" aria-label="关闭编辑">×</button>' +
      '<button type="button" class="lfd-rtab' + (!showCommon ? ' on' : '') + '" data-lfd="rtab" data-tab="seg"' +
        (!segs.length ? ' disabled' : '') + '>分镜编辑</button>' +
      (segs.length ? '<button type="button" class="lfd-rtab wb-bridge" data-lfd="shot-bridge" data-idx="' + i +
        '"' + (active || segs[i].editLocked ? ' disabled' : '') + '>AI 补镜</button>' : '') +
      '<button type="button" class="lfd-rtab' + (showCommon ? ' on' : '') + '" data-lfd="rtab" data-tab="common">' +
        '公共素材<i title="统一提示词与参考素材">' + imgN + '图' + (audN ? ('/' + audN + '音') : '') + '</i></button>' +
    '</div>';
    if (showCommon) {
      return tabs + '<div class="lfd-right-body">' + commonHtml(n, active) + audioPostHtml(n, active) + '</div>';
    }
    return tabs + '<div class="lfd-right-body"><div class="lfd-cards single">' +
      cardHtml(n, segs[i], i, active) + '</div>' + audioPostHtml(n, active) + '</div>';
  }

  /* ------------------------------------------------ 生成前清单 / 接缝 / 音频与后期 */

  function isPaused(n) { return String((n && n.jobStatus) || '') === 'paused'; }
  function doneCount(n) {
    return segsOf(n).filter(function (s) { return String((s && s.status) || '') === 'succeeded'; }).length;
  }
  /* 段对白音频绑定地址：seg.audio_ref 可能是字符串或 {url/file}；裸文件名补输出目录 */
  function segAudioUrl(seg) {
    var a = seg && (seg.audio_ref || seg.audioRef);
    if (!a) return '';
    var u = (typeof a === 'string') ? a : String(a.url || a.file || '');
    u = refUrl(u);
    if (!u) return '';
    if (u.charAt(0) !== '/' && !/^(https?:)?\/\//.test(u) && u.indexOf('/') < 0) return outUrl(u);
    return u;
  }
  function pfOf(n) {
    return (d.pf && String(d.pf.nodeId) === String(n && n.id)) ? d.pf : null;
  }
  function pfBlockers(n) {
    var pf = pfOf(n);
    var list = pf && pf.data && Array.isArray(pf.data.blockers) ? pf.data.blockers : [];
    return list;
  }
  /* 清单指纹：稿改了就提示清单已过期（只取长度/计数，不把全文塞进签名） */
  function preflightFp(n) {
    return JSON.stringify([
      segsOf(n).map(function (s) {
        return [s.start, s.end, String(s.prompt || '').length, String(s.dialogue || '').length,
          Array.isArray(s.images) ? s.images.length : -1, s.anchor === false ? 0 : 1,
          segAudioUrl(s) ? 1 : 0];
      }),
      String(h3Prompt(n) || '').length, totalOf(n), Number(n.megapixels || 0),
      upstreamImgs(n).length, upstreamVideos(n).length, upstreamAudios(n).length,
      upstreamAudio(n) ? 1 : 0, postOf(n), n.jobId || '',
      n.recipeId || '', n.firstWorkflow || ''
    ]);
  }
  function preflightBody(n) {
    var rec = recOf(n);
    /* 带 job_id 让后端用本任务历史耗时校准预估（无 job 时不带，字段容忍缺失） */
    var drive = needsAudio(n);
    var audios = upstreamAudios(n).slice();
    var master = upstreamAudio(n);
    if (drive && master && audios.indexOf(master) < 0) audios.unshift(master);
    var body = {
      segments: segsOf(n).map(function (s, i) {
        return {
          index: Number(s.index || i + 1),
          segmentId: segIdOf(s),
          start: Number(s.start), end: Number(s.end), duration: segDur(s),
          prompt: String(s.prompt || ''),
          dialogue: String(s.dialogue || ''),
          audio_ref: segAudioUrl(s),
          images: segRefs(n, s).map(refUrl),
          ref_videos: Array.isArray(s.refVideos) ? s.refVideos.slice()
            : (Array.isArray(s.ref_videos) ? s.ref_videos.slice() : []),
          ref_audios: Array.isArray(s.refAudios) ? s.refAudios.slice()
            : (Array.isArray(s.ref_audios) ? s.ref_audios.slice() : []),
          anchor: i === 0 ? false : (s.anchor !== false),
          seed: (s.seed == null || s.seed === '') ? -1 : Number(s.seed),
          status: String(s.status || 'pending')
        };
      }),
      prompt: String(h3Prompt(n) || ''),
      total_seconds: totalOf(n),
      megapixels: Number(n.megapixels || rec.megapixels || 0.7),
      recipe_id: String(n.recipeId || rec.id || ''),
      recipe_changed: !!n._recipeTouched,
      audio_mode: String(rec.audio_mode || (drive ? 'drive' : 'condition')),
      post: postOf(n),
      refs: {
        images: upstreamImgs(n).map(refUrl),
        videos: upstreamVideos(n),
        audios: audios
      }
    };
    if (n.jobId) body.job_id = String(n.jobId);
    return body;
  }
  /* 预估来源文案：history* = 历史校准（带样本数），tier/default/rough = 档位粗估 */
  function pfEstimateSourceText(stats) {
    var src = String((stats && stats.estimate_source) || '').trim();
    var samples = stats && stats.history_samples != null ? Number(stats.history_samples) : NaN;
    var hasSamples = isFinite(samples) && samples > 0;
    if (!src && !hasSamples) return '';
    if (/hist/i.test(src) || (!src && hasSamples)) {
      return '历史校准' + (hasSamples ? '（' + samples + ' 个样本）' : '');
    }
    if (/tier|default|rough|档|粗/i.test(src)) return '档位粗估';
    return src + (hasSamples ? '（' + samples + ' 个样本）' : '');
  }
  function pfIssueText(x) {
    if (x == null) return '';
    if (typeof x === 'string') return x;
    return String(x.message || x.text || x.detail || x.code || JSON.stringify(x));
  }
  function pfRefsText(v) {
    if (v == null) return '—';
    if (typeof v === 'number') return v + ' 份';
    if (Array.isArray(v)) return v.length + ' 份';
    if (typeof v === 'object') {
      var parts = [];
      [['images', '图'], ['videos', '视频'], ['audios', '音频']].forEach(function (kv) {
        var x = v[kv[0]];
        if (x == null) return;
        parts.push(kv[1] + (Array.isArray(x) ? x.length : x));
      });
      return parts.length ? parts.join(' · ') : '—';
    }
    return String(v);
  }
  function preflightHtml(n) {
    var pf = pfOf(n);
    if (!pf || !pf.open) return '';
    var head = '<div class="lfd-pf-head lfd-modal-head"><b>生成前清单</b>' +
      (pf.busy ? '<span class="lfd-pf-dim">校验中…</span>' : '') +
      (!pf.busy && pf.data && pf.fp !== preflightFp(n)
        ? '<span class="lfd-pf-warn">稿已改动，清单可能过期，建议重新校验</span>' : '') +
      '<span class="lfd-sp"></span>' +
      '<button type="button" class="lfd-btn sm" data-lfd="preflight"' + (pf.busy ? ' disabled' : '') + '>重新校验</button>' +
      '<button type="button" class="lfd-btn sm" data-lfd="preflight-close">关闭</button></div>';
    if (pf.busy && !pf.data) {
      return '<div class="lfd-notice lfd-pf lfd-modal-card" data-lfd-notice="preflight">' + head +
        '<div class="lfd-modal-body"><div class="lfd-pf-dim">正在校验段数 / 素材 / 对白…</div></div></div>';
    }
    if (pf.error && !pf.data) {
      return '<div class="lfd-notice lfd-pf warn lfd-modal-card" data-lfd-notice="preflight">' + head +
        '<div class="lfd-modal-body"><div class="lfd-pf-warn">清单校验失败：' + esc(pf.error) +
        '（接口未就绪时不拦截生成，点生成会直接提交）</div></div></div>';
    }
    var data = pf.data || {};
    var stats = data.stats || {};
    var blockers = Array.isArray(data.blockers) ? data.blockers : [];
    var warnings = (Array.isArray(data.warnings) ? data.warnings : []).slice();
    /* 本地补检（后端未报时也不漏）：显式上限超长 / stale锚点 / 总长与母带不一致 */
    var capWarn = recMaxSeconds(n);
    segsOf(n).forEach(function (s, i) {
      if (overDur(s, n)) warnings.push(segLabelOf(s, i) + ' 单段 ' + fmt1(segDur(s)) + 's 超过 ' + fmt1(capWarn) + 's 上限，建议拆段衔接');
      if (s && s.stale) warnings.push(segLabelOf(s, i) + ' ⛓锚点已变（上段成片变了），合并前需确认或重跑');
    });
    var masterDur = Number(n._audioDuration || 0);
    if (needsAudio(n) && masterDur > 0 && segsOf(n).length &&
        Math.abs(lastEnd(n) - masterDur) > 0.55) {
      warnings.push('分镜总长 ' + fmt1(lastEnd(n)) + 's 与驱动母带 ' + fmt1(masterDur) + 's 不一致，口型/切点会对不上');
    }
    var rows = Array.isArray(data.rows) ? data.rows : [];
    var est = Array.isArray(stats.est_minutes) ? stats.est_minutes : [];
    var statLine = '<div class="lfd-pf-stats">' +
      '<span>段数 <b>' + esc(stats.segments != null ? stats.segments : segsOf(n).length) + '</b></span>' +
      '<span>总时长 <b>' + fmt1(stats.total_s != null ? stats.total_s : totalOf(n)) + 's</b></span>' +
      '<span>预计耗时 <b>' + (est.length >= 2 ? (fmt1(est[0]) + '–' + fmt1(est[1]) + ' 分钟') : '—') + '</b></span>' +
      '<span>成本档位 <b>' + esc(stats.cost_tier != null ? stats.cost_tier : '—') + '</b></span>' +
      (pfEstimateSourceText(stats)
        ? '<span>预估来源 <b>' + esc(pfEstimateSourceText(stats)) + '</b></span>' : '') +
      (timingText(n) ? '<span data-lfd-timing>' + esc(timingText(n)) + '</span>' : '') +
      (data.ok && !blockers.length
        ? '<span class="lfd-pf-ok">✓ 可以生成</span>'
        : '<span class="lfd-pf-bad">✕ 有拦截项，先处理再生成</span>') +
      '</div>';
    var lists = '';
    if (blockers.length) {
      lists += '<ul class="lfd-pf-list bad">' + blockers.map(function (x) {
        return '<li>⛔ ' + esc(pfIssueText(x)) + '</li>';
      }).join('') + '</ul>';
    }
    if (warnings.length) {
      lists += '<ul class="lfd-pf-list warn">' + warnings.map(function (x) {
        return '<li>⚠ ' + esc(pfIssueText(x)) + '</li>';
      }).join('') + '</ul>';
    }
    var table = '';
    if (rows.length) {
      table = '<div class="lfd-pf-tablewrap"><table class="lfd-pf-table"><thead><tr><th>段</th><th>时长</th><th>素材</th>' +
        '<th>对白</th><th>问题</th></tr></thead><tbody>' +
        rows.map(function (r, i) {
          var issues = (Array.isArray(r && r.issues) ? r.issues : []).slice();
          var segRow = segsOf(n)[i];
          if (segRow && overDur(segRow, n)) issues.push('⚠ 超' + fmt1(capWarn) + 's');
          if (segRow && segRow.stale) issues.push('⛓ 锚点已变');
          return '<tr' + (issues.length ? ' class="has-issue"' : '') + '>' +
            '<td>' + esc(r && r.index != null ? r.index : i + 1) + '</td>' +
            '<td>' + fmt1(r && r.duration) + 's</td>' +
            '<td>' + esc(pfRefsText(r && r.refs)) + '</td>' +
            '<td>' + (r && r.dialogue_s != null ? fmt1(r.dialogue_s) + 's' : '—') + '</td>' +
            '<td>' + (issues.length
              ? issues.map(function (x) { return esc(pfIssueText(x)); }).join('；')
              : '<span class="lfd-pf-ok">✓</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    return '<div class="lfd-notice lfd-pf lfd-modal-card' + (blockers.length ? ' bad' : (warnings.length ? ' warn' : '')) +
      '" data-lfd-notice="preflight">' + head +
      '<div class="lfd-modal-body">' + statLine + lists + table + '</div>' +
      (blockers.length ? '<div class="lfd-modal-foot"><span class="lfd-pf-bad">先处理拦截项后再生成</span></div>' : '') +
      '</div>';
  }
  /* 接缝预览：上段尾帧 vs 本段首帧并排（video seek 到尾/首，无成片占位说明） */
  function seamFrameHtml(seg, atEnd, label, emptyText) {
    var vf = seg && seg.videoFile ? outUrl(seg.videoFile) : '';
    if (!vf) {
      return '<figure class="lfd-seam-cell"><div class="lfd-seam-ph">' + esc(emptyText) + '</div>' +
        '<figcaption>' + esc(label) + '</figcaption></figure>';
    }
    var dur = Number(seg.produced || segDur(seg));
    if (segDur(seg) > 0) dur = Math.min(dur, segDur(seg));
    var t = atEnd ? Math.max(0, (isFinite(dur) && dur > 0 ? dur : 1) - 0.08) : 0.05;
    return '<figure class="lfd-seam-cell"><video muted playsinline preload="metadata" poster="' +
      esc(thumb(vf, 480)) + '" src="' + esc(vf) + '#t=' + t.toFixed(2) + '"></video>' +
      '<figcaption>' + esc(label) + '</figcaption></figure>';
  }
  function continuityLabel(info) {
    if (!info) return '';
    if (info.source === 'vision') return 'AI 看图衔接';
    if (info.source === 'text') return 'AI 分镜衔接';
    return info.fallback ? '已回退本地衔接' : '本地规则衔接';
  }
  function seamApi() { return window.__lfdSeamPlayer || null; }
  function seamCtxOf(n, i) {
    var s = st();
    var cid = String((s && s.canvas && (s.canvas.id || s.canvas.canvas_id)) || '');
    return {
      canvasId: cid,
      nodeId: String(n ? n.id : ''),
      segs: segsOf(n),
      index: i,
      urlOf: function (f) { return outUrl(f); }
    };
  }
  var _seamCfgDone = false;
  function ensureSeamConfigured() {
    var sp = seamApi();
    if (!sp || _seamCfgDone) return sp;
    _seamCfgDone = true;
    sp.configure({
      pauseMain: function () {
        var mv = mainVideo();
        var snap = mv ? {
          nodeId: String(d.openNode || ''),
          sel: d.sel,
          time: Number(mv.currentTime) || 0
        } : null;
        if (mv) { try { mv.pause(); } catch (e) { } }
        d.continuing = false;
        d.finalPlay = null;
        if (ux() && ux().audioStop) ux().audioStop();
        if (_refAud) { try { _refAud.pause(); } catch (e2) { } d._audUrl = ''; }
        return snap;
      },
      restoreMain: function (snap) {
        if (!snap) return;
        if (String(d.openNode || '') !== snap.nodeId || d.sel !== snap.sel) return;
        var mv = mainVideo();
        if (mv && Number.isFinite(snap.time)) {
          try { mv.currentTime = snap.time; } catch (e) { }
        }
      }
    });
    return sp;
  }
  function stopSeamPreview() {
    var sp = seamApi();
    if (sp && sp.stopSession) sp.stopSession();
  }
  function syncSeamMount(el, n) {
    var sp = ensureSeamConfigured();
    if (!sp || !el || !n) return;
    var segs = segsOf(n);
    var i = (d.sel >= 0 && d.sel < segs.length) ? d.sel : 0;
    var ctx = seamCtxOf(n, i);
    if (sp.isSessionActive && sp.isSessionActive()) {
      sp.reconcileSession(ctx);
    }
    var host = el.querySelector('[data-lfd-seam-host]');
    if (host && sp.attachToHost) {
      sp.attachToHost(host);
    } else if (!host && sp.isSessionActive && sp.isSessionActive()) {
      sp.stopSession();
    }
  }
  function seamLoopHtml(n, i) {
    var sp = ensureSeamConfigured();
    if (!sp) return '';
    var ctx = seamCtxOf(n, i);
    var avail = sp.availabilityOf(ctx.segs, i, { urlOf: ctx.urlOf });
    var stSp = sp.getSessionState ? sp.getSessionState() : { active: false, mode: '', windowSec: 2, error: '' };
    var win = sp.getWindowSec ? sp.getWindowSec() : 2;
    var active = !!stSp.active;
    var btn = function (mode, label) {
      var info = avail[mode] || { enabled: false, reason: '不可用' };
      var dis = info.enabled ? '' : ' disabled';
      var on = (active && stSp.mode === mode) ? ' on' : '';
      var tip = info.enabled ? ('循环预览：' + label + '（窗口 ' + win + 's，默认静音）') : info.reason;
      return '<button type="button" class="lfd-btn sm' + on + '" data-lfd="seam-play" data-mode="' + mode +
        '" title="' + esc(tip) + '"' + dis + '>' + esc(label) + '</button>';
    };
    var wins = (sp.VALID_WINDOWS || [0.5, 1, 2]).map(function (w) {
      var on = Number(win) === Number(w) ? ' class="on"' : '';
      return '<button type="button"' + on + ' data-lfd="seam-win" data-win="' + w + '" title="接缝窗口 ' + w + ' 秒">' + w + 's</button>';
    }).join('');
    var defaultParts = [];
    if (avail.entry.enabled) {
      var pE = sp.buildPlan(ctx.segs, i, 'entry', win, { urlOf: ctx.urlOf });
      if (pE.ok) defaultParts.push('入点 ' + sp.planSummary(pE.clips));
    } else if (avail.entry.reason) {
      defaultParts.push('入点不可用：' + avail.entry.reason);
    }
    if (avail.exit.enabled) {
      var pX = sp.buildPlan(ctx.segs, i, 'exit', win, { urlOf: ctx.urlOf });
      if (pX.ok) defaultParts.push('出点 ' + sp.planSummary(pX.clips));
    } else if (avail.exit.reason) {
      defaultParts.push('出点不可用：' + avail.exit.reason);
    }
    var defaultMsg = defaultParts.join(' ｜ ') || '点上方按钮循环预览左右接缝（默认静音，不提交生成）';
    var curMsg = stSp.error || (active ? (stSp.summaryText + (stSp.statusText ? ' ｜ ' + stSp.statusText : '')) : defaultMsg);
    return '<div class="lfd-seam-loopbar"><b>接缝循环</b>' +
        btn('entry', '入点') + btn('exit', '出点') + btn('triple', '三镜') +
        '<button type="button" class="lfd-btn sm" data-lfd="seam-stop"' + (active ? '' : ' disabled') + ' title="停止接缝循环预览（Esc）">停止</button>' +
        '<span class="lfd-seam-wins"><span class="lfd-seam-winlabel">窗口</span>' + wins + '</span>' +
      '</div>' +
      '<div class="lfd-seam-msg' + (stSp.error ? ' is-err' : '') + '" data-lfd-seam-msg data-default="' + esc(defaultMsg) + '">' + esc(curMsg) + '</div>';
  }
  function seamHtml(n, i) {
    var segs = segsOf(n);
    var seg = segs[i];
    if (!seg) return '';
    var prev = i > 0 ? segs[i - 1] : null;
    var chained = i > 0 && n.continuityEnabled !== false && seg.anchor !== false;
    var mode = i === 0 ? '首段（无上段接缝）' : (chained ? '衔接上段（尾帧锚点）' : '独立硬切');
    var note = String(seg.seamNote || seg.seam_note || '');
    var info = chained && seg.continuity;
    var detail = info ? [continuityLabel(info), info.model, info.fallback, info.note].filter(Boolean).join(' · ') : '';
    return '<div class="lfd-seambox">' +
      '<div class="lfd-seam-head"><b>接缝预览</b><span class="lfd-badge' + (chained ? ' ok' : '') + '">' +
        esc(mode) + '</span>' +
        (note ? '<span class="lfd-seam-note">' + esc(note) + '</span>' : '') +
        '<span class="lfd-sp"></span><span class="lfd-seam-tip">对照两帧看人物 / 构图 / 光线是否跳变</span></div>' +
      (detail ? '<div class="lfd-seam-note">' + esc(detail) + '</div>' : '') +
      '<div class="lfd-seam-pair">' +
        (prev
          ? seamFrameHtml(prev, true, '上段尾帧 · ' + segLabelOf(prev, i - 1),
              '上段还没有成片，生成后这里显示尾帧')
          : '<figure class="lfd-seam-cell"><div class="lfd-seam-ph">首段没有上段</div>' +
            '<figcaption>上段尾帧</figcaption></figure>') +
        '<span class="lfd-seam-arrow">→</span>' +
        seamFrameHtml(seg, false, '本段首帧 · ' + segLabelOf(seg, i),
          '本段还没有成片，生成后这里显示首帧') +
      '</div></div>';
  }
  /* 舞台下方「AI质检 + 接缝预览」：默认收起，只留一行摘要 + 展开按钮；点开才渲染整块 */
  function stageMoreOpen() { return !!d.moreOpen; }
  function stageMoreHtml(n, seg, i, active) {
    var open = stageMoreOpen();
    var bits = [];
    if (seg && seg.videoFile) {
      var q = aiQcOf(seg);
      if (q && (aiQcScore(q) != null || aiQcVerdict(q))) {
        bits.push('AI质检 ' + (aiQcScore(q) != null ? aiQcScore(q) + '分' : '') +
          (aiQcVerdict(q) ? ' ' + aiQcVerdictLabel(aiQcVerdict(q)) : ''));
      } else {
        bits.push('AI质检 未做');
      }
    }
    bits.push(i > 0 ? (n.continuityEnabled !== false && seg.anchor !== false
      ? (continuityLabel(seg.continuity) || '衔接上段') : '独立硬切')
      : '首段');
    return '<div class="lfd-morebar" data-lfd-more="' + i + '">' +
      '<button type="button" class="lfd-btn sm" data-lfd="toggle-more" title="展开/收起 AI质检详情与接缝预览（默认收起）">' +
        (open ? '▾ 收起质检与接缝' : '▸ AI质检与接缝预览') + '</button>' +
      '<span class="lfd-morebar-sum">' + esc(bits.join(' · ')) + '</span>' +
      '</div>' +
      (open ? aiQcHtml(n, seg, i, active) + seamHtml(n, i) : '');
  }
  /* 音频与后期：逐段对白音频绑定 + BGM/字幕/原声策略内嵌表单（node.post）+ 导出组 */
  function audioPostHtml(n, active) {
    var segs = segsOf(n);
    var drive = needsAudio(n);
    var rows = segs.map(function (seg, i) {
      var au = segAudioUrl(seg);
      var dlg = String(seg.dialogue || '').trim();
      var lb = statusLabelOf(n, seg, i, active);
      var bind;
      if (au) {
        bind = '<span class="lfd-post-ok">✓ 已绑对白音频</span>' +
          '<audio controls preload="none" src="' + esc(au) + '"></audio>';
      } else if (dlg) {
        bind = '<span class="lfd-post-warn">⚠ 有对白未绑音频</span>';
      } else if (drive) {
        bind = '<span class="lfd-post-ok">驱动音频按镜头切点自动分配，无需逐镜绑定对白</span>';
      } else {
        bind = '<span class="lfd-post-dim">无对白（模型自带音轨）</span>';
      }
      return '<div class="lfd-post-row' + (d.sel === i ? ' sel' : '') + '">' +
        '<div class="lfd-post-rowtop"><b>' + esc(segLabelOf(seg, i)) + '</b>' +
          '<span class="lfd-badge ' + statusClsOf(lb) + '">' + esc(lb) + '</span>' +
          '<span class="lfd-post-time">' + fmt2(seg.start) + '–' + fmt2(seg.end) + 's</span>' +
          '<span class="lfd-sp"></span>' +
          '<button type="button" class="lfd-btn sm" data-lfd="goto-seg" data-idx="' + i + '">定位</button></div>' +
        (dlg ? '<div class="lfd-post-dlg">对白：' + esc(dlg.slice(0, 120)) + (dlg.length > 120 ? '…' : '') + '</div>' : '') +
        '<div class="lfd-post-bind">' + bind + '</div></div>';
    }).join('');
    var noJob = !n.jobId;
    var expDis = noJob ? ' disabled' : '';
    var post = postOf(n);
    var bgm = post.bgm;
    var bgmDis = bgm ? '' : ' disabled';
    var vol = bgm ? bgm.volume : 0.3;
    var upItems = upstreamAudioItems(n);
    var upOpts = '<option value="">选上游音频…</option>' + upItems.map(function (it) {
      return '<option value="' + esc(it.url) + '"' +
        (bgm && bgm.file === it.url ? ' selected' : '') + '>' + esc(it.name) + '</option>';
    }).join('');
    var sub = post.subtitle;
    function opt(v, label, cur) {
      return '<option value="' + v + '"' + (cur === v ? ' selected' : '') + '>' + label + '</option>';
    }
    var polHint = post.audio_policy === 'duck' ? '有 BGM 时压低原声'
      : (post.audio_policy === 'mute' ? '成片只留 BGM（无 BGM 则无声）' : '原声与 BGM 直接混音');
    return '<div class="lfd-post">' +
      '<div class="lfd-post-head"><b>音频与后期</b>' +
        '<span class="lfd-post-dim">' + (segs.length
          ? ('已完成 ' + doneCount(n) + '/' + segs.length + ' 段')
          : '排好分镜后逐段核对对白音频') + '</span></div>' +
      (rows || '<div class="lfd-post-dim">还没有分镜段。</div>') +
      /* BGM 内嵌表单：上传 / 上游选资产 / 音量循环淡入淡出 / 试听，改动即存节点 post */
      '<div class="lfd-post-sec" data-lfd-post-bgm>' +
        '<div class="lfd-post-sechead"><b>BGM 配乐</b>' +
          '<span class="lfd-post-dim">' + (bgm ? '合并时混入成片' : '未选，合并时不加配乐') + '</span></div>' +
        '<div class="lfd-post-acts">' +
          '<label class="lfd-btn lfd-post-upload" data-lfd-post-upload>上传 BGM' +
            '<input type="file" accept="audio/*" data-lfd-post-bgm-file hidden></label>' +
          '<select class="lfd-post-sel" data-lfd-post-bgm-upstream' +
            (upItems.length ? '' : ' disabled') + ' title="从上游音频资产里选一条作 BGM">' +
            upOpts + '</select>' +
          (bgm ? '<button type="button" class="lfd-btn" data-lfd="post-bgm-clear" ' +
            'data-lfd-post-clear>清除</button>' : '') +
        '</div>' + uploadStateHtml(n, 'bgm') +
        (bgm
          ? '<div class="lfd-post-path" data-lfd-post-bgm-path title="' + esc(bgm.file) + '">' +
              esc(bgm.file) + '</div>' +
            '<audio class="lfd-post-preview" controls preload="none" data-lfd-post-preview ' +
              'src="' + esc(refUrl(bgm.file)) + '"></audio>'
          : '<div class="lfd-post-dim">上传一首，或从上游音频里选一条。</div>') +
        '<div class="lfd-post-grid">' +
          '<label class="lfd-post-fld lfd-post-vol"><span>音量 <b data-lfd-post-volume-val>' +
            Math.round(vol * 100) + '%</b></span>' +
            '<input type="range" min="0" max="1" step="0.01" value="' + vol + '"' +
              ' data-lfd-post-volume' + bgmDis + '></label>' +
          '<label class="lfd-post-fld lfd-post-check"><input type="checkbox" data-lfd-post-loop' +
            (bgm && bgm.loop ? ' checked' : '') + bgmDis + '>循环铺满</label>' +
          '<label class="lfd-post-fld"><span>淡入（秒）</span>' +
            '<input type="number" min="0" max="10" step="0.5" value="' + (bgm ? bgm.fade_in : 1) +
              '" data-lfd-post-fade-in' + bgmDis + '></label>' +
          '<label class="lfd-post-fld"><span>淡出（秒）</span>' +
            '<input type="number" min="0" max="10" step="0.5" value="' + (bgm ? bgm.fade_out : 2) +
              '" data-lfd-post-fade-out' + bgmDis + '></label>' +
        '</div>' +
      '</div>' +
      /* 字幕内嵌表单：烧入开关 / 样式预设 / 说话人前缀 / SRT·ASS 导出 */
      '<div class="lfd-post-sec" data-lfd-post-subtitle>' +
        '<div class="lfd-post-sechead"><b>字幕</b>' +
          '<span class="lfd-post-dim">' + (sub.burn ? '合并时烧入画面' : '未烧入，可导出字幕文件') +
          '</span></div>' +
        '<div class="lfd-post-grid">' +
          '<label class="lfd-post-fld lfd-post-check"><input type="checkbox" data-lfd-post-sub-burn' +
            (sub.burn ? ' checked' : '') + '>烧入成片</label>' +
          '<label class="lfd-post-fld"><span>样式预设</span>' +
            '<select class="lfd-post-sel" data-lfd-post-sub-style>' +
              opt('vertical', '竖屏', sub.style) +
              opt('vertical-large', '竖屏大字', sub.style) +
              opt('horizontal', '横屏', sub.style) +
            '</select></label>' +
          '<label class="lfd-post-fld lfd-post-check"><input type="checkbox" ' +
            'data-lfd-post-sub-speaker' + (sub.speaker_prefix ? ' checked' : '') +
            '>说话人前缀</label>' +
        '</div>' +
        '<div class="lfd-post-acts">' +
          '<button type="button" class="lfd-btn" data-lfd="export" data-fmt="srt" ' +
            'data-lfd-post-export-srt' + expDis + '>导出 SRT</button>' +
          '<button type="button" class="lfd-btn" data-lfd="export" data-fmt="ass" ' +
            'data-lfd-post-export-ass' + expDis + '>导出 ASS</button>' +
        '</div>' +
      '</div>' +
      '<div class="lfd-post-sec" data-lfd-post-audio>' +
        '<div class="lfd-post-grid">' +
          '<label class="lfd-post-fld"><span>原声策略</span>' +
            '<select class="lfd-post-sel" data-lfd-post-audio-policy>' +
              opt('keep', '保留', post.audio_policy) +
              opt('duck', '压低', post.audio_policy) +
              opt('mute', '静音', post.audio_policy) +
            '</select></label>' +
          '<span class="lfd-post-dim lfd-post-polhint">' + esc(polHint) + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="lfd-post-acts">' +
        '<button type="button" class="lfd-btn primary" data-lfd="merge" data-lfd-post-merge' +
          (active || isPaused(n) || noJob ? ' disabled' : '') + '>' + esc(mergeLabel(n)) + '</button>' +
        '<button type="button" class="lfd-btn" data-lfd="export" data-fmt="md"' + expDis + '>导出分镜 MD</button>' +
        '<button type="button" class="lfd-btn" data-lfd="export" data-fmt="json"' + expDis + '>导出分镜 JSON</button>' +
      '</div>' +
      (noJob ? '<div class="lfd-post-dim">还没有任务：后期设置先存节点，点「生成」时随任务提交；' +
        '生成后可合并与导出字幕/分镜表。</div>' : '') +
      '</div>';
  }

  function directorHtml(n) {
    var active = isActiveStatus(n.jobStatus);
    return '<div class="lfd-panel lfd-wb" data-lfd-root="1">' +
      '<div class="lfd-wb-top">' + topHtml(n) + '</div>' +
      '<div class="lfd-wb-main">' +
        '<aside class="lfd-wb-left">' + listHtml(n, active) + '</aside>' +
        '<section class="lfd-wb-center">' + stageHtml(n, active) + '</section>' +
        '<aside class="lfd-wb-right">' + rightHtml(n, active) + '</aside>' +
      '</div>' +
      '<div class="lfd-wb-bottom">' + bottomHtml(n, active) + '</div>' +
      '<div class="lfd-wb-std">' + stdBarHtml(n, active) + '</div>' +
      '</div>';
  }
  function wbShellHtml() {
    return '<div class="lfd-panel lfd-wb" data-lfd-root="1">' +
      '<div class="lfd-wb-top" data-lfd-region="top"></div>' +
      '<div class="lfd-wb-main">' +
        '<aside class="lfd-wb-left" data-lfd-region="left"></aside>' +
        '<section class="lfd-wb-center" data-lfd-region="stage"></section>' +
        '<aside class="lfd-wb-right" data-lfd-region="right"></aside>' +
      '</div>' +
      '<div class="lfd-wb-bottom" data-lfd-region="bottom"></div>' +
      '<div class="lfd-wb-std" data-lfd-region="std"></div>' +
      '</div>';
  }

  /* 分区签名：只在该区结构/内容真变了才重建 → 打字不重建编辑器、轮询不重载预览 */
  function uploadSig(n) {
    var pre = String(n.id) + ':';
    return Object.keys(d.uploads).filter(function (k) { return k.indexOf(pre) === 0; })
      .sort().map(function (k) {
        var u = d.uploads[k];
        return [k, u.busy ? 1 : 0, u.done, u.total, u.pct, u.current || '',
          (u.failed || []).map(function (f) { return f.name + ':' + f.error; }).join('~')].join('|');
      }).join(';');
  }
  function topSig(n) {
    var segs = segsOf(n);
    var parents = parentNodes();
    return JSON.stringify([
      n.id, n.name || '', n.recipeId || '', n.jobId || '', n.jobStatus || '', n.jobError || '',
      n._draftCuts ? 1 : 0, n.expanded ? 1 : 0, d.sel, d.filter, d.topMoreOpen ? 1 : 0,
      checkedIdxs(n), d.scopeConfirm && d.scopeConfirm.nodeId === String(n.id) ? d.scopeConfirm.scope : null,
      d.depConfirm && d.depConfirm.nodeId === String(n.id) ? d.depConfirm.missing : null,
      d.mergeConfirm && d.mergeConfirm.nodeId === String(n.id) ? d.mergeConfirm.idxs : null,
      queueInfo(), parents.map(function (x) { return [x.id, x.name || '', x.jobStatus || '']; }),
      (n._lfdProgress || {}).segment || 0, (n._lfdProgress || {}).total || 0, (n._lfdProgress || {}).stage || '',
      segs.map(function (s, i) { return [segIdOf(s), s.shotLabel || '', s.start, s.end, s.status || '', s.stale ? 1 : 0, qualitySig(s)]; }),
      timingSig(n),
      n.totalSeconds || 0, n.aspectRatio || '', n.megapixels || 0, n.continuityEnabled !== false ? 1 : 0,
      Number(n.targetSeconds || 0), n.cutMode || 'auto', n.cutPoints || [], n.firstWorkflow || '',
      n.continuationWorkflow || '', segs.length,
      d.aiFill && d.aiFill.nodeId === String(n.id) ? [d.aiFill.done, d.aiFill.total] : null,
      /* 生成前清单面板 + 过期指纹 + 已完成计数（段 status 已在上面，done 由它导出） */
      pfOf(n) ? [pfOf(n).busy ? 1 : 0, pfOf(n).open ? 1 : 0, pfOf(n).error || '',
        pfOf(n).data ? JSON.stringify(pfOf(n).data) : '', pfOf(n).fp || ''] : null,
      preflightFp(n), postOf(n)
    ]);
  }
  function leftSig(n) {
    var segs = segsOf(n);
    return JSON.stringify([
      n.id, d.sel, d.filter, d.search || '', checkedIdxs(n), n.jobStatus || '', n._draftCuts ? 1 : 0,
      isActiveStatus(n.jobStatus) ? 1 : 0, (n._lfdProgress || {}).segment || 0,
      n.continuityEnabled !== false ? 1 : 0,
      segs.map(function (s, i) {
        return [segIdOf(s), s.shotLabel || '', s.start, s.end, s.status || '', s.stale ? 1 : 0,
          s.editLocked === true ? 1 : 0,
          s.anchor === false ? 0 : 1,
          s.videoFile || '', segRefMissing(n, s) ? 1 : 0, qualitySig(s),
          aiQcSig(s), segElapsed(s)];
      })
    ]);
  }
  function stageSig(n) {
    var segs = segsOf(n);
    var i = (d.sel >= 0 && d.sel < segs.length) ? d.sel : 0;
    var s = segs[i] || {};
    return JSON.stringify([
      n.id, i, segs.length, segIdOf(s), !!s.editLocked, s.status || '', s.stale ? 1 : 0, s.videoFile || '',
      s.start, s.end, s.duration, String(s.prompt || '').length,
      s.produced, s.taskId || '', s.error || '', (s.history || []).length, s.refMode || '',
      commonOpen(n) ? 1 : 0, d.gpick ? 1 : 0, isActiveStatus(n.jobStatus) ? 1 : 0, d.continuing ? 1 : 0,
      d.moreOpen ? 1 : 0,
      d.versOpen ? 1 : 0,
      (d.finalPlay && String(d.finalPlay.nodeId) === String(n.id)) ? d.finalPlay.token : '',
      (n._lfdProgress || {}).segment || 0, segs.map(function (x) { return String((x && x.shotLabel) || ''); }),
      verListSig(s), verChecksOf(n, s),
      /* 接缝预览：上下段尾/首帧 + 窗口时长 + 本段衔接方式/说明 + 失败重试按钮可见性 */
      i > 0 && segs[i - 1] ? [segs[i - 1].videoFile || '', segs[i - 1].produced,
        segs[i - 1].status || '', segs[i - 1].shotLabel || '', segs[i - 1].duration || 0] : null,
      i + 1 < segs.length && segs[i + 1] ? [segs[i + 1].videoFile || '', segs[i + 1].produced,
        segs[i + 1].status || '', segs[i + 1].shotLabel || '', segs[i + 1].duration || 0] : null,
      seamApi() && seamApi().getWindowSec ? seamApi().getWindowSec() : 2,
      s.anchor === false ? 0 : 1, n.continuityEnabled !== false ? 1 : 0, d.pbLoop ? 1 : 0,
      segs.map(function (x) { return x && x.anchor === false ? 0 : 1; }),
      s.continuity, String(s.seamNote || s.seam_note || ''), isPaused(n) ? 1 : 0, qualitySig(s),
      aiQcSig(s), segElapsed(s), aiQcBusy(n, s) ? 1 : 0, n.jobId || ''
    ]);
  }
  function rightSig(n) {
    var segs = segsOf(n);
    var i = (d.sel >= 0 && d.sel < segs.length) ? d.sel : 0;
    var s = segs[i] || {};
    return JSON.stringify([
      n.id, i, d.sel, segs.length, segIdOf(s), segLabelOf(s, i), s.start, s.end, s.duration, s.seed,
      !!(ux() && ux().hasUndo && ux().hasUndo(String(n.id) + ':' + i)),
      s.anchor === false ? 0 : 1, s.editLocked === true ? 1 : 0, s.images, s._custom ? 1 : 0, s.refMode || '', s.status || '',
      s.stale ? 1 : 0, isActiveStatus(n.jobStatus) ? 1 : 0, n.jobStatus || '', n.jobId || '',
      (s.history || []).length,
      upstreamImgs(n).map(refUrl).join(','), upstreamVideos(n).join(','), upstreamAudios(n).join(','),
      sharedMediaRefs(n, 'video').join(','), sharedMediaRefs(n, 'audio').join(','),
      sharedCustom(n) ? 1 : 0, commonOpen(n) ? 1 : 0, d.gpick ? 1 : 0, d.gmpick || '',
      d.pasteOpen ? 1 : 0,
      candidateImages(n).length, candidateMedia(n, 'video').length, candidateMedia(n, 'audio').length,
      d.picker, d.pickSlot, JSON.stringify(d.picksVisible), n.continuityEnabled !== false ? 1 : 0,
      n.targetSeconds || 0, Number(n.totalSeconds || 0),
      /* 音频与后期区：逐段对白/绑定/状态 + 入口提示 + 导出可用性 */
      segs.map(function (x) {
        return [x.status || '', String(x.dialogue || ''), segAudioUrl(x), x.shotLabel || ''];
      }),
      postOf(n), upstreamAudioItems(n).map(function (x) { return x.url; }).join(','),
      n.finalUrl || '', isPaused(n) ? 1 : 0, needsAudio(n) ? 1 : 0, d._audUrl || '',
      qualitySig(s), uploadSig(n), aiQcSig(s), segElapsed(s), aiQcBusy(n, s) ? 1 : 0
    ]);
  }
  function bottomSig(n) {
    var segs = segsOf(n);
    return JSON.stringify([
      n.id, d.sel, d.zoom, d.zoomMode, !!d.trackFit, !!d.cutsOpen, n.continuityEnabled, n.aiContinuity, upstreamAudio(n), isActiveStatus(n.jobStatus) ? 1 : 0, n.jobStatus || '',
      n._draftCuts ? 1 : 0, n.cutMode || 'auto', n.cutPoints || [], n.targetSeconds || 0, n.totalSeconds || 0,
      Number(n._audioDuration || 0), needsAudio(n) ? 1 : 0,
      segs.map(function (s) {
        return [segIdOf(s), s.index, s.shotLabel || '', s.start, s.end, s.duration, s.status || '',
          s.stale ? 1 : 0, s.editLocked === true ? 1 : 0, s.anchor === false ? 0 : 1, s.videoFile || '', (s.history || []).length];
      })
    ]);
  }
  function stdSig(n) {
    var cs = chainStats(n);
    return JSON.stringify([
      n.id, n.aspectRatio || '', n.megapixels || 0, n.continuityEnabled !== false ? 1 : 0,
      n.aiContinuity, cs.chained, cs.total,
      Number(n.targetSeconds || 0), totalOf(n), Number(n._audioDuration || 0),
      segsOf(n).map(function (s) { return segDur(s); }),
      n.jobStatus || '', isActiveStatus(n.jobStatus) ? 1 : 0,
      n.firstWorkflow || '', n.continuationWorkflow || '', n.recipeId || '',
      d.loraOpen ? 1 : 0,
      loraRowsOf(n).map(function (r) { return [r.name, r.strength, r.node || '']; })
    ]);
  }

  function directorSig(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var prog = n._lfdProgress || {};
    var U = ux();
    var wfCnt = U && U.localVideoWorkflows ? U.localVideoWorkflows().length : 0;
    return JSON.stringify([
      n.id, n.name || '', n.recipeId || '', n.firstWorkflow || '', n.continuationWorkflow || '',
      n.aspectRatio || '', Number(n.megapixels || 0), n.continuityEnabled !== false ? 1 : 0,
      n.aiContinuity, Number(n.totalSeconds || 0), wfCnt,
      n.jobId || '', n.jobStatus || '', n.jobError || '',
      /* 服务端回填的成片地址 / 版本池条数 / 逐段 taskId 也算进签名：变了才重画，
         不靠「每来一次 job 事件就强制重建」（那正是闪烁的来源）。 */
      n.finalUrl || '', (n.jobResult && n.jobResult.url) || '',
      Array.isArray(n.images) ? n.images.length : 0,
      isActiveStatus(n.jobStatus) ? 1 : 0, prog.segment || 0, prog.total || 0, prog.stage || '',
      n.cutMode || 'auto', Array.isArray(n.cutPoints) ? n.cutPoints.join(',') : '',
      Number(n.targetSeconds || 0), n._draftCuts ? 1 : 0, n._audioDuration || 0,
      d.sel, d.picker, d.pickSlot, commonOpen(n) ? 1 : 0, d.gpick ? 1 : 0, d.single ? 1 : 0,
      JSON.stringify(d.picksVisible),
      upstreamImgs(n).map(refUrl).join(','), upstreamVideos(n).join(','), upstreamAudios(n).join(','),
      segs.map(function (s, i) {
        return [i, s.index, s.start, s.end, s.duration, s.status, s.stale ? 1 : 0, s.error || '',
          s.produced, s.videoFile || '', s.taskId || '', JSON.stringify(s.continuity),
          Array.isArray(s.images) ? s.images.map(refUrl).join(',') : 'u',
          s.history ? s.history.length : 0, s.seed, s._custom ? 1 : 0,
          s.anchor === false ? 0 : 1, !!s.editLocked, verListSig(s), qualitySig(s),
          aiQcSig(s), segElapsed(s)].join('~');
      }).join('|'),
      timingSig(n),
      pfOf(n) ? [pfOf(n).busy ? 1 : 0, pfOf(n).open ? 1 : 0, pfBlockers(n).length] : null,
      uploadSig(n),
      d.mergeConfirm && d.mergeConfirm.nodeId === String(n.id) ? d.mergeConfirm.idxs : null,
      postOf(n)
    ]);
  }

  function syncPromptOverlays(n) {
    var U = ux();
    if (!U || !U.syncPromptChips) return;
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden || !n) return;
    el.querySelectorAll('[data-lfd-wrap]').forEach(function (wrap) {
      var key = wrap.getAttribute('data-lfd-wrap');
      var pool = key === 'global' ? globalRefPool(n) : segRefPool(n, segAt(n, Number(key)));
      U.syncPromptChips(wrap, pool);
    });
  }

  function setRegion(el, name, html, sig, onStage) {
    var r = el.querySelector('[data-lfd-region="' + name + '"]');
    if (!r) return false;
    if (r.dataset.sig === sig && !d._force) return false;
    var ae = document.activeElement;
    var focusSel = '', selStart = null, selEnd = null;
    if (ae && r.contains(ae) && ae.getAttribute) {
      var di = ae.getAttribute('data-idx');
      if (ae.hasAttribute('data-lfd-prompt')) focusSel = '[data-lfd-prompt][data-idx="' + di + '"]';
      else if (ae.hasAttribute('data-lfd-global-prompt')) focusSel = '[data-lfd-global-prompt]';
      else if (ae.hasAttribute('data-lfd-seed')) focusSel = '[data-lfd-seed][data-idx="' + di + '"]';
      else if (ae.hasAttribute('data-lfd-dur')) focusSel = '[data-lfd-dur][data-idx="' + di + '"]';
      else if (ae.hasAttribute('data-lfd-cuts')) focusSel = '[data-lfd-cuts]';
      else if (ae.hasAttribute('data-lfd-total')) focusSel = '[data-lfd-total]';
      else if (ae.hasAttribute('data-lfd-search')) focusSel = '[data-lfd-search]';
      else if (ae.attributes) {
        for (var ai = 0; ai < ae.attributes.length; ai++) {
          var anm = ae.attributes[ai].name;
          if (anm.indexOf('data-lfd-post-') === 0 && anm !== 'data-lfd-post-bgm-file') {
            focusSel = '[' + anm + ']'; break;
          }
        }
      }
      try { selStart = ae.selectionStart; selEnd = ae.selectionEnd; } catch (e2) { /* number 无选区 */ }
    }
    var track = name === 'bottom' && r.querySelector('.lfd-tl');
    var trackX = track ? track.scrollLeft : 0;
    var oldScroll = {};
    r.querySelectorAll('[data-lfd-scroll]').forEach(function (x) {
      oldScroll[x.getAttribute('data-lfd-scroll')] = x.scrollTop;
    });
    var liveSeam = name === 'stage' ? r.querySelector('[data-lfd-seam-stage]') : null;
    if (liveSeam && liveSeam.parentNode) liveSeam.parentNode.removeChild(liveSeam);
    r.innerHTML = html;
    r.dataset.sig = sig;
    if (trackX) {
      var nextTrack = r.querySelector('.lfd-tl');
      if (nextTrack) nextTrack.scrollLeft = trackX;
    }
    if (name === 'stage' && d.openNode) {
      var curNode = nodeById(d.openNode);
      if (curNode) syncSeamMount(el, curNode);
    }
    r.querySelectorAll('[data-lfd-scroll]').forEach(function (x) {
      var k = x.getAttribute('data-lfd-scroll');
      if (oldScroll[k]) x.scrollTop = oldScroll[k];
    });
    if (focusSel) {
      var again = r.querySelector(focusSel);
      if (again && again.focus) {
        again.focus();
        if (selStart != null) { try { again.setSelectionRange(selStart, selEnd); } catch (e3) { } }
      }
    }
    return true;
  }

  function renderDirector() {
    if (d.off) return;
    var el = ensureDirector();
    var modalOn = renderModal();
    var n = d.openNode ? nodeById(d.openNode) : null;
    if (!n || !isLf(n) || (lf() && lf().isChild && lf().isChild(n))) {
      stopSeamPreview();
      d.openNode = ''; d.sel = -1; d.picker = -1; d.pickSlot = -1; d.gpick = false;
      if (d.continuing) { d.continuing = false; }
      if (ux() && ux().audioStop) ux().audioStop();
      if (ux() && ux().closeMention) ux().closeMention();
      if (ux() && ux().hideZoom) ux().hideZoom();
      /* 画布点生成触发弹窗时导演台没开：只显示弹窗层，隐藏工作台面板 */
      el.classList.toggle('lfd-only-modal', !!modalOn);
      el.hidden = !modalOn; el.dataset.sig = '';
      return;
    }
    el.classList.remove('lfd-only-modal');
    var segs = segsOf(n);
    if (d.sel >= segs.length) d.sel = segs.length - 1;
    if (d.sel < 0 && segs.length) d.sel = 0;
    if (window.__lfdSimple && window.__lfdSimple.isSimple()) {
      el.classList.add('lfd-is-simple');
      el.hidden = false;
      window.__lfdSimple.render(el, n, isActiveStatus(n.jobStatus));
      renderModal();
      d._jobFp = jobFp(n);
      el.dataset.sig = directorSig(n);
      paintDirectorLive();
      requestAnimationFrame(paintDirectorLive);
      return;
    }
    el.classList.remove('lfd-is-simple');
    if (!el.querySelector || !el.querySelector('[data-lfd-region="stage"]')) {
      el.innerHTML = wbShellHtml();
      d._force = true;
    }
    el.hidden = false;
    var active = isActiveStatus(n.jobStatus);
    var force = !!d._force;
    d._force = false;
    var changedStage = setRegion(el, 'top', topHtml(n), topSig(n));
    setRegion(el, 'left', listHtml(n, active), leftSig(n));
    changedStage = setRegion(el, 'stage', stageHtml(n, active), stageSig(n)) || changedStage;
    setRegion(el, 'right', rightHtml(n, active), rightSig(n));
    setRegion(el, 'bottom', bottomHtml(n, active), bottomSig(n));
    setRegion(el, 'std', stdBarHtml(n, active), stdSig(n));
    bindLoraPicker(n, active);
    renderModal();
    if (force) {
      /* 强制重画（如切换节点）：各分区 sig 已生效，这里只更新外壳签名 */
      el.dataset.sig = directorSig(n);
    }
    d._jobFp = jobFp(n);
    el.dataset.sig = directorSig(n);
    paintDirectorLive();
    syncSeamMount(el, n);
    requestAnimationFrame(function () {
      syncPromptOverlays(n);
      paintDirectorLive();
      if (d._autoPlayNext) {
        d._autoPlayNext = false;
        var mv = mainVideo();
        if (mv) { try { mv.play(); } catch (e4) { } }
      }
      startFinalPlay();
    });
  }

  /* 连播用的整片视频：stage 重建后把 new <video> 定位到本段起点并起播（同一 token 只做一次） */
  function startFinalPlay() {
    var fp = d.finalPlay;
    if (!fp) return;
    var v = mainVideo();
    if (!v || !v.hasAttribute || !v.hasAttribute('data-lfd-final')) return;
    if (v.__lfFinalTok === fp.token) return;
    v.__lfFinalTok = fp.token;
    var go = function () {
      if (!d.finalPlay || d.finalPlay.token !== fp.token) return;
      try { if (v.currentTime < fp.from - 0.25 || v.currentTime > fp.from + 0.6) v.currentTime = fp.from; } catch (e) { }
      try { var p = v.play(); if (p && p.catch) p.catch(function () { }); } catch (e2) { }
    };
    if (v.readyState >= 1) go();
    else v.addEventListener('loadedmetadata', go, { once: true });
  }

  /* 服务端回填里「签名覆盖不到、但界面上要显示」的那几样：逐段 taskId、被服务端
     回填的段提示词、节点成片地址与版本池条数。job 事件每 2 秒来一次，只有这份
     指纹真变了才值得整块重画；没变就什么都不做（原来无条件重画 = 一直闪）。 */
  function jobFp(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    return JSON.stringify([
      n.finalUrl || '', (n.jobResult && n.jobResult.url) || '',
      Array.isArray(n.images) ? n.images.length : 0,
      n._draftCuts ? 1 : 0,
      timingSig(n),
      segs.map(function (s) {
        return [s.taskId || '', String(s.prompt || '').length, String(s.prompt || '').slice(0, 32),
          aiQcSig(s), segElapsed(s), qualitySig(s), verListSig(s)];
      })
    ]);
  }

  /* 零闪烁切换选中段：左侧行高亮 + 只重建预览与编辑器两个分区，不重建列表/时间线 */
  function applySelectionFast(n) {
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden || !n) return false;
    var segs = segsOf(n);
    if (d.sel < 0 || d.sel >= segs.length) return false;
    el.querySelectorAll('[data-lfd-row]').forEach(function (c) {
      c.classList.toggle('sel', Number(c.getAttribute('data-lfd-row')) === d.sel);
    });
    var active = isActiveStatus(n.jobStatus);
    var rStage = el.querySelector('[data-lfd-region="stage"]');
    if (rStage) { rStage.dataset.sig = ''; }
    var rRight = el.querySelector('[data-lfd-region="right"]');
    if (rRight) { rRight.dataset.sig = ''; }
    setRegion(el, 'stage', stageHtml(n, active), stageSig(n));
    setRegion(el, 'right', rightHtml(n, active), rightSig(n));
    setRegion(el, 'bottom', bottomHtml(n, active), bottomSig(n));
    el.dataset.sig = directorSig(n);
    requestAnimationFrame(function () { syncPromptOverlays(n); });
    return true;
  }

  function scrollSelIntoView(n) {
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden || !n) return;
    var segs = segsOf(n);
    if (d.sel < 0 || d.sel >= segs.length) return;
    var row = el.querySelector('[data-lfd-row="' + d.sel + '"]');
    if (row && row.scrollIntoView) { try { row.scrollIntoView({ block: 'nearest' }); } catch (e) { } }
    var clip = el.querySelector('.lfd-clip[data-lfd-clip="' + d.sel + '"]');
    if (clip && clip.scrollIntoView) { try { clip.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e2) { } }
  }

  /* ---- 导演台视图状态跨刷新保持（同一标签页 sessionStorage，按画布隔离） ----
     用户切到导演台后一刷新就掉回画布：openNode/sel 只在内存里，这里持久化。 */
  function directorStoreKey() {
    var s = st();
    var cid = String((s && s.canvas && (s.canvas.id || s.canvas.canvas_id)) || '');
    return cid ? ('lfd.view.' + cid) : '';
  }
  function persistDirectorState() {
    var key = directorStoreKey();
    if (!key) return;
    try {
      if (d.openNode) {
        sessionStorage.setItem(key, JSON.stringify({
          openNode: String(d.openNode), sel: Number(d.sel) || 0 }));
      } else {
        sessionStorage.removeItem(key);
      }
    } catch (e) { /* 隐私模式 / 存储被禁：退化为不恢复 */ }
  }
  function restoreDirectorState() {
    if (d.openNode) return;
    var key = directorStoreKey();
    if (!key) return;
    try {
      var raw = sessionStorage.getItem(key);
      if (!raw) return;
      var o = JSON.parse(raw);
      if (!o || !o.openNode) return;
      var n = nodeById(o.openNode);
      if (!n || !isLf(n) || (lf() && lf().isChild && lf().isChild(n))) {
        sessionStorage.removeItem(key);
        return;
      }
      var segs = Array.isArray(n.segments) ? n.segments : [];
      var sel = Number(o.sel);
      d.openNode = String(o.openNode);
      d.sel = (isFinite(sel) && sel >= 0 && sel < segs.length) ? sel : (segs.length ? 0 : -1);
    } catch (e2) { /* 坏数据当没存过 */ }
  }

  d.openDirector = function (nodeId, idx) { return openDirector(nodeId, idx); };
  function openDirector(nodeId, idx) {
    var n = nodeById(nodeId);
    if (!isLf(n)) return;
    /* 导演台、时间轴、子节点、排版模板同一口径：先按镜头号校正段数组（旧数据乱序也归位） */
    if (lf() && lf().ensureSegIds && lf().ensureSegIds(n)) { saveSoon(); draftChanged(n.id); }
    var segs = Array.isArray(n.segments) ? n.segments : [];
    if (d.openNode !== String(nodeId)) {
      stopSeamPreview();
      d.cutsOpen = false;
      d.trackFit = false;
    }
    d.openNode = String(nodeId);
    if (idx != null && Number(idx) >= 0 && Number(idx) < segs.length) {
      d.sel = Number(idx);
      d.common[d.openNode] = false;
    }
    if (d.sel >= segs.length) d.sel = segs.length - 1;
    if (d.sel < 0 && segs.length) d.sel = 0;
    d.playhead = Number(segs[d.sel] && segs[d.sel].start) || 0;
    d.lastOpen = d.lastOpen || {}; d.lastOpen[d.openNode] = d.sel;
    persistDirectorState();
    if (ux() && ux().loadVideoPresets) ux().loadVideoPresets();
    ensureAiModels().then(function () { if (d.openNode) forceRender(); }).catch(function () {});
    var el = ensureDirector();
    el.dataset.sig = '';
    renderDirector();
    if (idx != null && Number(idx) >= 0 && window.innerWidth <= 1020) {
      var pOpen = el.querySelector('.lfd-panel');
      if (pOpen) pOpen.classList.add('show-right');
    }
    scrollSelIntoView(n);
    schedule();
    if (lf() && lf().syncJobMeta) lf().syncJobMeta(n);
    if (lf() && lf().ensureLiveTick) lf().ensureLiveTick();
  }
  function closeDirector() {
    stopSeamPreview();
    closeVerCmp();
    d.openNode = ''; d.sel = -1; d.picker = -1; d.pickSlot = -1; d.gpick = false; d._drag = null;
    d.finalPlay = null; d.continuing = false; d.topMoreOpen = false;
    d.scopeConfirm = null; d.depConfirm = null;
    persistDirectorState();
    if (ux() && ux().audioStop) ux().audioStop();
    if (ux() && ux().closeMention) ux().closeMention();
    if (ux() && ux().hideZoom) ux().hideZoom();
    var el = document.getElementById('lfdDirector');
    if (el) { el.hidden = true; el.dataset.sig = ''; }
    schedule();
  }
  function selectSegment(nodeId, i) {
    var n = nodeById(nodeId);
    if (!isLf(n)) return;
    var segs = Array.isArray(n.segments) ? n.segments : [];
    i = Number(i);
    if (!(i >= 0 && i < segs.length)) return;
    d.finalPlay = null;
    var alreadyOpen = (d.openNode === String(nodeId));
    if (d.sel !== i || !alreadyOpen) {
      stopSeamPreview();
      d.playhead = Number(segs[i].start) || 0;
      var right = document.querySelector('#lfdDirector .lfd-wb-right');
      if (right) right.scrollTop = 0;
    }
    if (d.sel !== i) d.versOpen = false;   /* 切段复位版本历史折叠 */
    d.openNode = String(nodeId);
    d.sel = i; d.picker = -1; d.pickSlot = -1; d.gpick = false;
    d.lastOpen = d.lastOpen || {}; d.lastOpen[d.openNode] = i;
    persistDirectorState();
    var el = ensureDirector();
    if (alreadyOpen && !el.hidden && applySelectionFast(n)) {
      scrollSelIntoView(n);
      syncCards();      return;
    }
    el.dataset.sig = '';
    renderDirector();
    scrollSelIntoView(n);
    schedule();
  }
  function forceRender() { d._force = true; schedule(); }

  /* ------------------------------------------------------------ 调度 */

  /* 只重建左列表 + 顶栏（勾选/筛选/搜索/清空），保留搜索框焦点与输入法组合态 */
  function refreshLeft() {
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden) return;
    var n = d.openNode ? nodeById(d.openNode) : null;
    if (!isLf(n)) return;
    var lr = el.querySelector('[data-lfd-region="left"]');
    if (lr) lr.dataset.sig = '';
    setRegion(el, 'left', listHtml(n, isActiveStatus(n.jobStatus)), leftSig(n));
    var tr = el.querySelector('[data-lfd-region="top"]');
    if (tr) tr.dataset.sig = '';
    setRegion(el, 'top', topHtml(n), topSig(n));
  }
  lf && null;

  /* 会话态按画布隔离：切画布清空勾选/筛选/确认条，不串稿 */
  function resetSessionIfCanvasChanged() {
    var s = st();
    var cid = (s && s.canvas && (s.canvas.id || s.canvas.canvas_id)) || '';
    if (d._sessionCanvas === cid) return;
    stopSeamPreview();
    d._sessionCanvas = cid;
    d.checked = {}; d.filter = 'all'; d.search = ''; d.scopeConfirm = null; d.depConfirm = null;
    d.lockPending = {};
    d.continuing = false; d.common = {}; d.gpick = false; d.picksVisible = {}; d.lastOpen = {};
    d.verChecks = {}; d.openNode = ''; d.sel = -1;
  }
  /* 底部画布↔导演台切换条：默认隐藏，只有选中（点击）长视频父节点时才显示
     （2026-12-20 用户口径；子视频节点/其他节点/空白处都不显示）。 */
  function ensureViewBar() {
    var ex = document.getElementById('lfViewBar');
    if (ex) return;
    if (!st()) return;
    var bar = document.createElement('div');
    bar.id = 'lfViewBar';
    bar.className = 'lf-viewbar';
    bar.setAttribute('data-lfd-root', '1');
    bar.hidden = true;
    bar.innerHTML = '<button type="button" class="on" data-lfd="close-director" title="画布视图">画布</button>' +
      '<button type="button" data-lfd="open-director" title="打开导演台（占满内容区）">导演台</button>' +
      '<span class="lf-viewbar-node"></span>';
    document.body.appendChild(bar);
  }
  function syncViewBarLabel() {
    var bar = document.getElementById('lfViewBar');
    if (!bar) return;
    var lab = bar.querySelector('.lf-viewbar-node');
    var s = st();
    var sel = s && s.selId ? nodeById(s.selId) : null;
    var tn = sel && isLf(sel) && !(lf() && lf().isChild && lf().isChild(sel)) ? sel : null;
    if (!tn) { bar.hidden = true; return; }
    bar.hidden = false;
    if (lab) lab.textContent = String(tn.name || '长视频').slice(0, 18);
  }

  var scheduled = false;
  function syncAll() {
    if (d.off) return;
    resetSessionIfCanvasChanged();
    restoreDirectorState();
    handleMenuNew();
    syncCards();
    renderDirector();
    injectMenu();
    ensureViewBar();
    syncViewBarLabel();
    if (lf() && lf().applyChildVisibility) lf().applyChildVisibility();
  }
  function schedule() {
    if (scheduled || d.off) return;
    scheduled = true;
    if (window.requestAnimationFrame) window.requestAnimationFrame(function () {
      scheduled = false; syncAll();
    });
    else setTimeout(function () { scheduled = false; syncAll(); }, 16);
  }
  d.syncAll = syncAll;

  /* 选区变化（点节点 / 点空白）只改 class 不改 childList，观察器看不到：
     捕获一次点击后补一拍 syncAll，让底部切换条按「是否选中长视频节点」显隐。 */
  document.addEventListener('click', function () {
    if (d.off) return;
    setTimeout(function () { if (!d.off) schedule(); }, 30);
  }, true);

  /* ------------------------------------------------------------ 菜单补丁 */

  var FILM_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">' +
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>';
  function recipeMenuItems() {
    var l = lf();
    var list = l && Array.isArray(l.recipeList) ? l.recipeList : [];
    var out = [];
    list.forEach(function (r) { if (r && r.id && r.menu_label) out.push(r); });
    return out;
  }
  /* 新建节点可选类型：菜单项来自配方清单的 menu_label（数字人对口型 / 多参生视频…）。
     按钮带 data-lf-recipe；点击冒泡给基线 addLongformNodeAt 建节点，下一帧
     handleMenuNew 把 recipeId/默认名/默认段长/总时长/默认提示词写到新节点上。 */
  function injectMenu() {
    var m = document.querySelector('.h3-createmenu');
    if (!m) return;
    var items = recipeMenuItems();
    var sig = items.map(function (r) {
      return r.id + ':' + (r.menu_label || '') + ':' + (r.menu_hint || '');
    }).join('|');
    if (m.dataset.lfdMenuSig === sig && m.querySelector('[data-lf-recipe]')) return;
    m.querySelectorAll('[data-new="longform"]').forEach(function (b) { b.remove(); });
    items.forEach(function (r) {
      var b = document.createElement('button');
      b.setAttribute('data-new', 'longform');
      b.setAttribute('data-lf-recipe', r.id);
      b.title = String(r.hint || r.note || r.menu_hint || '');
      b.innerHTML = FILM_SVG + '<span class="lfd-menu-txt"><b>' + esc(r.menu_label) +
        '</b><small>' + esc(r.menu_hint || r.note || '') + '</small></span>';
      m.appendChild(b);
    });
    m.dataset.lfdMenuSig = sig;
  }
  function handleMenuNew() {
    if (!d._menuNew) return;
    var s = st();
    if (!s || !Array.isArray(s.nodes)) return;
    var sel = s.selId ? nodeById(s.selId) : null;
    if (sel && isLf(sel) && !sel.jobId && !(sel.segments || []).length) {
      var rid = d._menuNewRecipe || 'h3-multiref';
      var rec = (lf() && lf().recipeOf) ? lf().recipeOf(rid) : {};
      sel.recipeId = rid;
      sel.name = sel.name || ('长视频 · ' + (rec.menu_label || rec.label || rid));
      sel.targetSeconds = Number(rec.target_seconds || sel.targetSeconds || 12);
      if (rec.audio_required === false) sel.totalSeconds = Number(sel.totalSeconds || rec.total_seconds || 15);
      if (rec.default_prompt) sel.prompt = String(rec.default_prompt);
      sel.expanded = true;
      d.openNode = sel.id; d.sel = -1;
      d._menuNew = false; d._menuNewRecipe = '';
      saveSoon();
      var el = ensureDirector();
      el.dataset.sig = '';
      scrollSelIntoView(sel);
      schedule();
    }
  }

  /* ------------------------------------------------------------ 动作 */

  function draftBody(n) {
    var l = lf() || {};
    var recipe = l.recipeOf ? l.recipeOf(n.recipeId, n) || {} : {};
    var body = {
      recipe_id: String(n.recipeId || recipe.id || ''),
      prompt: String(h3Prompt(n) || ''),
      cut_points: l.draftCuts ? l.draftCuts(n) : [],
      segment_overrides: l.draftOverrides ? l.draftOverrides(n) : []
    };
    /* 额外 LoRA：整条长视频共用，随导演稿一起 PATCH（服务端写 job.loras）；
       不依赖外部 helper，探针切片也能直接跑 */
    var P = (typeof window !== 'undefined') ? window.__loraPicker : null;
    body.loras = (P && typeof P.lorasOf === 'function') ? P.lorasOf(n)
      : (Array.isArray(n.loras) ? n.loras : []);
    /* 多参生视频的总时长跟着补丁走（apply_edit 先改 total_seconds 再按 cut_points 重排） */
    if (isMulti(n) && Number(n.totalSeconds) > 0) body.total_seconds = Number(n.totalSeconds);
    if (n.aspectRatio) body.aspect_ratio = String(n.aspectRatio);
    if (Number(n.megapixels) > 0) body.megapixels = Number(n.megapixels);
    var capTarget = (recipe.target_seconds_max != null && recipe.target_seconds_max !== '' && Number(recipe.target_seconds_max) > 0)
      ? Number(recipe.target_seconds_max) : 0;
    if (Number(n.targetSeconds) >= 2 && (!capTarget || Number(n.targetSeconds) <= capTarget)) {
      body.target_seconds = Number(n.targetSeconds);
    }
    body.ai_continuity = n.aiContinuity === true;
    if (typeof n.continuityEnabled === 'boolean') body.continuity_enabled = n.continuityEnabled;
    body.first_workflow = String(n.firstWorkflow || recipe.first_workflow || '');
    body.continuation_workflows = n.firstWorkflow
      ? (n.continuationWorkflow ? [String(n.continuationWorkflow)] : [])
      : (recipe.continuation_workflows || []).slice();
    /* 公共素材随导演稿同步：已有 job 改公共图/视频/音频引用后重烧要吃新引用
       （条目是 node:<id> 或上传 URL；源节点本身改版由后端解析时跟随） */
    if (typeof upstreamImgs === 'function') {
      body.images = upstreamImgs(n).map(function (u) { return { url: u }; });
      body.videos = isMulti(n)
        ? sharedMediaRefs(n, 'video').map(function (u) { return { url: u }; }) : [];
      body.audios = isMulti(n)
        ? sharedMediaRefs(n, 'audio').map(function (u) { return { url: u }; }) : [];
      if (!isMulti(n)) {
        var driveRef = sharedMediaRefs(n, 'audio')[0] || '';
        if (driveRef) body.audio = { url: driveRef };
      }
    }
    return body;
  }

  function syncDraft(n, scope) {
    if (!n.jobId) return Promise.resolve(null);
    var lf0 = lf();
    /* 先把所有段补齐稳定 ID：范围外段只发身份给服务端对齐老任务 ID，缺 ID 的段
       发不出身份 → 服务端会随手发新 ID → 画布子节点绑定和 run_scope 全失配。 */
    if (lf0 && typeof lf0.ensureSegIds === 'function') lf0.ensureSegIds(n);
    var body = draftBody(n);
    /* 按范围执行时范围外段只发身份（index + segmentId），不带内容字段：
       1) 服务端 PATCH 会把「内容有变化」的段存档并打回待生成，整份草稿全发会把
          范围外已成功的段也拉回 pending（2026-12-21 实测：只重烧段 2/3 连带段 1 成片
          归档成 pending，/run 又报锚点缺前置）；
       2) 老任务分段还没有 segmentId，PATCH 时会按 override 里的 segmentId 对齐同序段，
          全量身份都带上才能让服务端和画布子节点绑定用同一套稳定 ID（只发范围内那一个
          会让其余老段被服务端随手发新 ID，子节点全部变「段已不在」）。 */
    var ids = scope && Array.isArray(scope.segment_ids) ? scope.segment_ids : null;
    var mode = String((scope && scope.mode) || '');
    if (Array.isArray(body.segment_overrides)) {
      if (ids && ids.length) {
        var want = {};
        ids.forEach(function (x) { want[String(x)] = true; });
        body.segment_overrides = body.segment_overrides.map(function (o) {
          if (!o) return null;
          if (want[String(o.segmentId || '')]) return o;
          return { index: o.index, segmentId: o.segmentId };
        }).filter(Boolean);
      } else if (mode === 'pending' || mode === 'missing') {
        /* 补齐未完成：已成片的段只发身份不发内容，防止服务端 PATCH 因细微字段差异
           把刚生成好的段打回 pending 重新烧一遍（2026-12-26 用户反馈） */
        var doneIds = {};
        (n.segments || []).forEach(function (sg) {
          if (sg && sg.status === 'succeeded' && sg.segmentId) doneIds[String(sg.segmentId)] = true;
        });
        body.segment_overrides = body.segment_overrides.map(function (o) {
          if (!o) return null;
          if (doneIds[String(o.segmentId || '')]) return { index: o.index, segmentId: o.segmentId };
          return o;
        }).filter(Boolean);
      }
    }
    return api('/api/longform/jobs/' + n.jobId, body, 'PATCH').then(function (out) {
      var job = (out && out.job) || {};
      if (body.recipe_id && job.recipe_id && String(job.recipe_id) !== body.recipe_id) {
        throw new Error('当前后端尚未同步所选生成模式，已阻止继续生成或合片。请重启本地服务后重试，旧成片与母带均保留。');
      }
      var l = lf();
      if (l && l.applyJob) l.applyJob(n, job);
      saveSoon();
      forceRender();
      /* 后期有未同步改动时顺带 flush（按范围执行自动合并要用最新 job.post）；
         同步失败不挡导演稿本身，merge 请求还会再带 post。 */
      return flushPostSync(n).catch(function () { return null; }).then(function () { return job; });
    });
  }

  function applyJobLocal(n, job) {
    var l = lf();
    if (l && l.applyJob) l.applyJob(n, job);
    saveSoon();
    forceRender();
    draftChanged(n.id);
  }

  function pollNode(n) {
    var l = lf();
    if (l && l.poll) l.poll(n.id);
  }

  function applyPlan(n, data) {
    var segs = Array.isArray(data && data.segments) ? data.segments : [];
    n.segments = planMergeSegments(n.segments, segs);
    if (data && data.duration != null) {
      n._audioDuration = Number(data.duration);
      if (isMulti(n)) n.totalSeconds = Number(data.duration);
    }
    if (n.jobId) n._draftCuts = true;
    if (d.sel >= n.segments.length) d.sel = n.segments.length ? n.segments.length - 1 : -1;
    if (d.picker >= n.segments.length) { d.picker = -1; d.pickSlot = -1; }
    saveSoon();
    forceRender();
    schedule();
    draftChanged(n.id);
    return n.segments.length;
  }
  function planCutsFromUI(n) {
    var el = document.getElementById('lfdDirector');
    var inp = el && !el.hidden ? el.querySelector('[data-lfd-cuts]') : null;
    if (inp && !inp.disabled) return parseCuts(inp.value);
    return parseCuts((n.cutPoints || []).join(','));
  }

  /* 提示词里是否有像样的镜头表（时间码镜头 / 镜头条目）：有就按剧本分镜，不再均分 */
  function scriptHasShots(text) {
    var s = String(text || '');
    var tc = s.match(/\d{1,2}:\d{1,2}(?::\d{1,2})?\s*[-–—~～至到]\s*\d{1,2}:\d{1,2}/g) || [];
    if (tc.length >= 2) return true;
    var marks = s.match(/(?:镜头|分镜|Shot)\s*\d{1,2}\s*[:：]/g) || [];
    return marks.length >= 2;
  }
  /* 粘贴剧本/提示词本地自动分段（不依赖 AI 配置）：认时间码段、镜头/分镜/Shot 条目、
     第N段/场、编号列表、--- 分隔、空行分段；时长取时间码或「（5秒）」标注，
     没有就按总时长均分（没定总时长按 5s/段）。返回 [{prompt,start,end,duration}]。 */
  function parsePastedScript(text, opts) {
    opts = opts || {};
    var raw = String(text || '').replace(/\r\n?/g, '\n').trim();
    if (!raw) return [];
    function tcSec(t) {
      var parts = String(t).split(':').map(Number);
      if (parts.some(function (x) { return !isFinite(x); })) return NaN;
      return parts.reduce(function (a, x) { return a * 60 + x; }, 0);
    }
    var headRe = /^\s*(?:#{1,4}\s*)?(?:【|\[)?\s*(?:(\d{1,2}:\d{1,2}(?::\d{1,2})?)\s*[-–—~～至到]\s*(\d{1,2}:\d{1,2}(?::\d{1,2})?)|(\d+(?:\.\d+)?)\s*[-–—~～至到]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)|(?:镜头|分镜|场景|段落|Shot|Scene)\s*\d{0,3}|第\s*\d{1,3}\s*(?:段|镜头|场|幕))\s*(?:】|\])?\s*[:：、.．\-—]?\s*/i;
    var lines = raw.split('\n');
    var blocks = [], cur = null, sawHead = false;
    lines.forEach(function (line) {
      if (/^\s*-{3,}\s*$/.test(line)) { cur = null; sawHead = true; return; }
      var m = line.match(headRe);
      var isHead = !!m && (m[1] || m[3] || /镜头|分镜|场景|段落|Shot|Scene|第/.test(line));
      if (isHead) {
        sawHead = true;
        cur = { lines: [], dur: 0 };
        if (m[1]) cur.dur = tcSec(m[2]) - tcSec(m[1]);
        else if (m[3]) cur.dur = Number(m[4]) - Number(m[3]);
        var rest = line.slice(m[0].length).trim();
        if (rest) cur.lines.push(rest);
        blocks.push(cur);
        return;
      }
      if (!cur) { cur = { lines: [], dur: 0 }; blocks.push(cur); }
      cur.lines.push(line);
    });
    if (!sawHead) {
      var paras = raw.split(/\n\s*\n+/).map(function (x) { return x.trim(); }).filter(Boolean);
      if (paras.length < 2) {
        var numbered = raw.split(/\n(?=\s*\d{1,3}\s*[.、)）]\s*\S)/)
          .map(function (x) { return x.replace(/^\s*\d{1,3}\s*[.、)）]\s*/, '').trim(); })
          .filter(Boolean);
        paras = numbered.length >= 2 ? numbered : paras;
      }
      blocks = paras.map(function (x) { return { lines: [x], dur: 0 }; });
    }
    blocks = blocks.map(function (b) {
      var body = b.lines.join('\n').trim();
      var dur = Number(b.dur) || 0;
      if (!dur) {
        var dm = body.match(/[（(]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)\s*[)）]/);
        if (dm) dur = Number(dm[1]);
      }
      /* 时长标注已取走，别再留在提示词里喂给模型（「（5秒）：…」） */
      body = body.replace(/^[（(]\s*\d+(?:\.\d+)?\s*(?:s|秒)\s*[)）]\s*[:：、.．\-—]?\s*/, '');
      return { prompt: body, dur: dur };
    }).filter(function (b) { return b.prompt; });
    if (!blocks.length) return [];
    var total = Number(opts.total) || 0;
    var fixed = blocks.reduce(function (a, b) { return a + (b.dur > 0 ? b.dur : 0); }, 0);
    var free = blocks.filter(function (b) { return !(b.dur > 0); }).length;
    var each = 5;
    if (free && total > fixed) each = (total - fixed) / free;
    if (each < 4) each = 5;   /* 均分太碎（默认总时长挤多镜头）→ 按 5s/段扩总时长 */
    else if (!free && total > 0 && fixed > 0 && Math.abs(fixed - total) > 0.5 && opts.fitTotal) {
      blocks.forEach(function (b) { b.dur = b.dur * total / fixed; });
    }
    var t = 0;
    return blocks.map(function (b) {
      var dur = b.dur > 0 ? b.dur : each;
      dur = Math.max(1, Math.round(dur * 1000) / 1000);
      var seg = { prompt: b.prompt, start: r3(t), end: r3(t + dur), duration: dur };
      t += dur;
      return seg;
    });
  }
  function applyPastedScript(n) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改分镜', true); return; }
    var ta = document.querySelector('#lfdDirector [data-lfd-paste-text]');
    var text = ta ? ta.value : (d.pasteText || '');
    var rows = parsePastedScript(text, { total: Number(n.totalSeconds) || 0 });
    if (!rows.length) { toast('先把提示词/剧本粘进来（镜头条目、时间码、空行分段都认）', true); return; }
    var old = segsOf(n);
    var hasWork = old.some(function (sg) {
      return sg && (String(sg.prompt || '').trim() || sg.videoFile || sg.status === 'succeeded');
    });
    function go() {
      n._restoryBackup = {
        segments: JSON.parse(JSON.stringify(n.segments || [])),
        totalSeconds: n.totalSeconds, cutPoints: (n.cutPoints || []).slice()
      };
      var segs = rows.map(function (r, i) { return newSeg(i, r); });
      n.segments = segs;
      n.segmentPrompts = segs.map(function (sg) { return sg.prompt; });
      n.totalSeconds = segs[segs.length - 1].end;
      n.cutPoints = segs.slice(0, -1).map(function (sg) { return sg.end; });
      if (n.jobId) n._draftCuts = true;
      d.pasteOpen = false; d.pasteText = ''; d.sel = 0;
      saveSoon(); forceRender(); schedule(); draftChanged(n.id);
      toast('已按粘贴内容分成 ' + segs.length + ' 段（总 ' + fmt1(n.totalSeconds) +
        's；原分镜可点「回滚原分镜」恢复）');
    }
    if (hasWork && window.__dlg && window.__dlg.confirm) {
      window.__dlg.confirm({ title: '粘贴剧本自动分段',
        message: '将用粘贴内容重新分成 ' + rows.length + ' 段，替换现有 ' + old.length +
          ' 段分镜（原分镜可回滚）。确认？', confirmText: '分段' })
        .then(function (ok) { if (ok) go(); });
    } else if (hasWork && !window.confirm('将重新分成 ' + rows.length + ' 段并替换现有分镜（可回滚），确认？')) {
      return;
    } else go();
  }
  /* 剧本分镜给 AI 看的公共参考图（上游图片，扁平 [{kind,url}]，与 prompt-tasks 同口径） */
  function scriptRefsForAi(n) {
    var U = ux();
    if (!U || typeof U.refsToRows !== 'function') return [];
    var pool = globalRefPool(n);
    return U.refsToRows({ images: (pool && pool.images) || [] });
  }

  /* AI 大模型选择（创建弹窗 / 导演台共用 cpa.model 偏好与节点 aiProvider/aiModel） */
  var aiModelsCache = null;
  function ensureAiModels(force) {
    var U = ux();
    if (U && typeof U.loadAiAgents === 'function') {
      return U.loadAiAgents(!!force).then(function (list) {
        aiModelsCache = Array.isArray(list) ? list : [];
        return aiModelsCache;
      });
    }
    return Promise.resolve(aiModelsCache || []);
  }
  function selectedAiModel(n, opts) {
    if (opts && opts.provider && opts.model) {
      return { provider: String(opts.provider), model: String(opts.model) };
    }
    var U = ux();
    if (Array.isArray(aiModelsCache) && aiModelsCache.length && U && typeof U.preferredAiModel === 'function') {
      var hit = U.preferredAiModel(aiModelsCache, n);
      if (hit) return { provider: hit.provider, model: hit.model };
    }
    if (n && n.aiProvider && n.aiModel) {
      return { provider: String(n.aiProvider), model: String(n.aiModel) };
    }
    var saved = '';
    try { saved = localStorage.getItem('cpa.model') || ''; } catch (e) { }
    var idx = saved.indexOf('/');
    if (idx > 0) return { provider: saved.slice(0, idx), model: saved.slice(idx + 1) };
    return { provider: '', model: '' };
  }
  function moreAiModelHtml(n, disabled) {
    var list = Array.isArray(aiModelsCache) ? aiModelsCache : [];
    if (!list.length) return '';
    var cur = selectedAiModel(n);
    var curKey = cur.provider && cur.model ? (cur.provider + '/' + cur.model) : '';
    var opts = list.map(function (m) {
      var k = String(m.provider || '') + '/' + String(m.model || '');
      return '<option value="' + esc(k) + '"' + (k === curKey ? ' selected' : '') + '>' +
        esc(m.label || (m.provider + ' · ' + m.model)) + '</option>';
    }).join('');
    return '<label class="lfd-more-model" title="选择用于 AI 重新分镜与 AI 配词的大模型">' +
      '<span>AI 模型</span><select data-lfd-ai-model="1"' + (disabled ? ' disabled' : '') + '>' + opts + '</select></label>';
  }

  /* AI 重新分镜：原提示词 + 已连参考图/视频/音频 → 后端保真分段预览。
     核心剧情/对白/动作/表情由后端硬校验；预览可编辑，确认才应用，原稿可回滚。 */
  d.restoryNode = function (n) { return doRestory(n); };
  function doRestory(n) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再重新分镜', true); return; }
    var script = String(h3Prompt(n) || '').trim();
    if (!script) { toast('先在公共参数写原分镜提示词，再 AI 重新分镜', true); return; }
    var statusP = window.TingyinAPI && window.TingyinAPI.getNoStore
      ? window.TingyinAPI.getNoStore('/api/longform/ai-status') : Promise.resolve({ configured: true });
    return statusP.then(function (st2) {
      if (st2 && st2.configured === false) {
        toast('还没有配置 AI 助手，已打开快速配置；配完回来点「AI 重新分镜」', true);
        if (window.__settingsModal && window.__settingsModal.open) window.__settingsModal.open('pipelines');
        return null;
      }
      var pool = globalRefPool(n);
      var refs = [];
      (pool.images || []).forEach(function (u) { refs.push({ kind: 'picture', url: u }); });
      (pool.videos || []).forEach(function (u) { refs.push({ kind: 'video', url: u }); });
      (pool.audios || []).forEach(function (u) { refs.push({ kind: 'audio', url: u }); });
      var audioText = segsOf(n).map(function (sg) { return sg.dialogue || ''; })
        .filter(Boolean).join('\n');
      var aiPick = selectedAiModel(n);
      d.restory = { nodeId: String(n.id), busy: true };
      forceRender();
      var req = {
        prompt: script,
        total_seconds: Number(totalOf(n) > 0 ? totalOf(n) : 15),
        max_segment_seconds: Math.max(15, Number(n.targetSeconds || 12) + 0.5),
        audio_mode: isMulti(n) ? 'condition' : 'drive',
        refs: refs, audio_text: audioText
      };
      if (aiPick.provider) req.provider = aiPick.provider;
      if (aiPick.model) req.model = aiPick.model;
      return api('/api/longform/restoryboard', req).then(function (out) {
        d.restory = { nodeId: String(n.id), busy: false,
          segments: (out && out.segments) || [],
          fidelity: (out && out.fidelity) || {}, notes: (out && out.notes) || [] };
        toast('AI 重新分镜完成：' + d.restory.segments.length +
          ' 段，保真校验通过，预览确认后应用');
        forceRender();
      });
    }).catch(function (e) {
      d.restory = null;
      toast('AI 重新分镜失败：' + errMsg(e), true);
      forceRender();
    });
  }
  function hasLockedSeg(n) {
    return segsOf(n).some(function (s) { return s && s.editLocked === true; });
  }
  function runLockToggle(n, segIds, locked) {
    var lv = lf();
    if (!lv || typeof lv.setSegmentLocks !== 'function') {
      toast('锁定组件未就绪，请刷新页面', true);
      return;
    }
    d.lockPending = d.lockPending || {};
    var todo = segIds.filter(function (id) { return id && !d.lockPending[id]; });
    if (!todo.length) return;
    todo.forEach(function (id) { d.lockPending[id] = true; });
    forceRender();
    lv.setSegmentLocks(n, todo, locked).then(function () {
      todo.forEach(function (id) { delete d.lockPending[id]; });
      forceRender();
      schedule();
      toast(locked ? ('已锁定 ' + todo.length + ' 段') : ('已解锁 ' + todo.length + ' 段'));
    }).catch(function () {
      todo.forEach(function (id) { delete d.lockPending[id]; });
      forceRender();
    });
  }
  function applyRestory(n) {
    if (hasLockedSeg(n)) { toast('存在已锁定分镜，不能应用重新分镜（请先解锁冲突段）', true); return; }
    var r = d.restory;
    if (!r || r.nodeId !== String(n.id) || !Array.isArray(r.segments)) return;
    var root = document.getElementById('lfdDirector');
    var segs = r.segments.map(function (sg, i) {
      var ta = root ? root.querySelector('[data-lfd-restory-prompt="' + i + '"]') : null;
      var copy = Object.assign({}, sg);
      if (ta && ta.value.trim()) copy.prompt = ta.value.trim();
      return newSeg(i, copy);
    });
    n._restoryBackup = {
      segments: JSON.parse(JSON.stringify(n.segments || [])),
      totalSeconds: n.totalSeconds, cutPoints: (n.cutPoints || []).slice()
    };
    n.segments = segs;
    n.segmentPrompts = segs.map(function (sg) { return sg.prompt; });
    n.totalSeconds = segs.length ? segs[segs.length - 1].end : n.totalSeconds;
    n.cutPoints = segs.slice(0, -1).map(function (sg) { return sg.end; });
    if (n.jobId) n._draftCuts = true;
    d.restory = null; d.sel = 0;
    document.dispatchEvent(new CustomEvent('lfd:restory-applied'));
    saveSoon(); forceRender(); schedule(); draftChanged(n.id);
    toast('已应用 AI 分镜：' + segs.length + ' 段（原分镜可回滚）');
  }
  function rollbackRestory(n) {
    if (hasLockedSeg(n)) { toast('存在已锁定分镜，不能回滚原分镜', true); return; }
    var b = n._restoryBackup;
    if (!b) return;
    n.segments = b.segments || [];
    if (Object.prototype.hasOwnProperty.call(b, 'continuityEnabled')) n.continuityEnabled = b.continuityEnabled;
    n.totalSeconds = b.totalSeconds;
    n.cutPoints = b.cutPoints || [];
    n.segmentPrompts = n.segments.map(function (sg) { return sg.prompt || ''; });
    delete n._restoryBackup;
    if (n.jobId) n._draftCuts = true;
    saveSoon(); forceRender(); schedule(); draftChanged(n.id);
    toast('已回滚到 AI 重新分镜前的原分镜');
  }

  /* 建节点后的后台 AI 分段：不开导演台、不弹预览墙。
     成功直接写节点（_restoryBackup 留底，可「回滚原分镜」）；失败只 toast，
     节点保留创建时的均分段，用户进导演台可手动「AI 重新分镜」重试。 */
  function restoryInPlace(n, opts) {
    if (!n || isActiveStatus(n.jobStatus)) return Promise.resolve(false);
    var script = String(h3Prompt(n) || '').trim();
    if (!script) return Promise.resolve(false);
    var pool = globalRefPool(n);
    var refs = [];
    (pool.images || []).forEach(function (u) { refs.push({ kind: 'picture', url: u }); });
    (pool.videos || []).forEach(function (u) { refs.push({ kind: 'video', url: u }); });
    (pool.audios || []).forEach(function (u) { refs.push({ kind: 'audio', url: u }); });
    var aiPick = selectedAiModel(n, opts);
    var req = {
      prompt: script,
      total_seconds: Number(totalOf(n) > 0 ? totalOf(n) : 15),
      max_segment_seconds: Math.max(15, Number(n.targetSeconds || 12) + 0.5),
      audio_mode: isMulti(n) ? 'condition' : 'drive',
      refs: refs, audio_text: ''
    };
    if (opts && Number(opts.targetSegments) > 0) req.target_segments = Number(opts.targetSegments);
    if (aiPick.provider) req.provider = aiPick.provider;
    if (aiPick.model) req.model = aiPick.model;
    return api('/api/longform/restoryboard', req).then(function (out) {
      var rows = (out && out.segments) || [];
      if (!rows.length) return false;
      var segs = rows.map(function (sg, i) { return newSeg(i, sg); });
      n._restoryBackup = {
        segments: JSON.parse(JSON.stringify(n.segments || [])),
        totalSeconds: n.totalSeconds, cutPoints: (n.cutPoints || []).slice()
      };
      n.segments = segs;
      n.segmentPrompts = segs.map(function (sg) { return sg.prompt; });
      n.totalSeconds = segs.length ? segs[segs.length - 1].end : n.totalSeconds;
      n.cutPoints = segs.slice(0, -1).map(function (sg) { return sg.end; });
      if (n.jobId) n._draftCuts = true;
      saveSoon();
      var l = lf();
      if (l && typeof l.decorate === 'function') l.decorate();
      draftChanged(n.id);
      var x = h3();
      if (x && typeof x.render === 'function') x.render();
      toast('AI 已自动分成 ' + segs.length + ' 段（打开导演台可微调，或点「回滚原分镜」）');
      return true;
    }).catch(function (e) {
      toast('AI 自动分段失败：' + errMsg(e) + '（已按总时长均分，打开导演台可重试）', true);
      return false;
    });
  }
  d.restoryInPlace = restoryInPlace;
  d.planInPlace = function (n, opts) { return doPlan(n, opts); };
  d.parsePastedScript = parsePastedScript;
  d.sharedMediaRefs = sharedMediaRefs;
  d.candidateMedia = candidateMedia;
  d.refMissing = refMissing;

  function doPlan(n, opts) {
    if (hasLockedSeg(n)) { toast('存在已锁定分镜，不能重新规划分镜（请先解锁）', true); return; }
    opts = opts || {};
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再排分镜', true); return; }
    if (aiFillBusy(n)) { toast('AI 配词进行中，等配完再排分镜', true); return; }
    var rec = recOf(n);
    var mode = n.cutMode === 'cuts' ? 'cuts' : ((n.cutMode === 'script' && isMulti(n)) ? 'script' : 'auto');
    var body = { recipe_id: n.recipeId || '', target_seconds: Number(n.targetSeconds || rec.target_seconds || 12) };
    var script = String(h3Prompt(n) || '').trim();
    var aiPick = selectedAiModel(n, opts);
    /* 剧本分镜：选「按提示词/剧本分镜」一定走；自动模式检测到镜头时间码/条目也自动走（不再傻瓜均分） */
    var useScript = isMulti(n) && !!script &&
      (mode === 'script' || (mode === 'auto' && scriptHasShots(script)));
    if (mode === 'script' && !useScript) {
      toast('先在公共参数写提示词/剧本（带镜头时间码/镜头条目，或写一段剧情让 AI 拆镜头）', true);
      return;
    }
    if (isMulti(n)) {
      /* 总时长兜底 15s（totalOf）：没填过总时长的节点也能直接排分镜 */
      var total = totalOf(n);
      n.totalSeconds = total; body.total_seconds = total;
    } else {
      /* 驱动母带发引用本身（node:<id> 时后端按源节点当前素材解析）+ 画布 id */
      body.audio = { url: sharedMediaRefs(n, 'audio')[0] || upstreamAudio(n) };
      var stc = st();
      body.canvas_id = (stc && stc.canvas && (stc.canvas.id || stc.canvas.canvas_id)) || '';
      if (!body.audio.url) { toast('先在「公共素材」里选音频节点引用或上传整曲母带', true); return; }
    }
    if (mode === 'cuts') {
      var cuts = planCutsFromUI(n);
      if (!cuts.length) {
        toast('手动模式先在输入框填切点（秒，逗号分隔' +
          (isMulti(n) ? '；总时长 ' + fmt1(n.totalSeconds) + 's' : '') + '）', true);
        return;
      }
      n.cutPoints = cuts;
      body.cut_points = cuts;
    } else if (useScript) {
      body.script = script;
      body.ai = 1;             /* 规则抽不到镜头表时允许后端调 AI 拆分镜 */
      if (aiPick.provider) body.provider = aiPick.provider;
      if (aiPick.model) body.model = aiPick.model;
      var aiRefs = scriptRefsForAi(n);
      if (aiRefs.length) body.refs = aiRefs;
    }
    return api('/api/longform/plan', body).then(function (out) {
      var cnt = applyPlan(n, out || {});
      var notes = (out && out.notes) || [];
      toast('分镜已排：' + cnt + ' 段' + (notes.length ? '（' + notes[notes.length - 1] + '）' : ''));
      var fresh = (out && Array.isArray(out.segments)) ? out.segments : [];
      var hasEmpty = fresh.some(function (s) { return s && !String(s.prompt || '').trim(); });
      var wantFill = (opts.aiFill != null) ? !!opts.aiFill : aiPlanOn();
      if (wantFill && hasEmpty) {
        return aiFillSegs(n, { onlyEmpty: true, provider: aiPick.provider, model: aiPick.model });
      }
    }).catch(function (e) { toast('排分镜失败：' + errMsg(e), true); });
  }

  /* 「规划分镜后自动 AI 配词」开关（localStorage 记忆，默认开）。 */
  function aiPlanOn() {
    try { return localStorage.getItem('lfd.aiPlan') !== '0'; } catch (e) { return true; }
  }
  function setAiPlan(on) {
    try { localStorage.setItem('lfd.aiPlan', on ? '1' : '0'); } catch (e) { }
  }

  /* 逐段 AI 配词（规划分镜后自动跑 / 顶栏「AI 配词」按钮手动跑）：
     段提示词留空 = 沿用公共统一提示词——首段从起唱能对上，第 2 段起是锚点接续、中途起唱，
     公共词里「听到歌声立即开口」这类口径会让模型重新起唱、口型对不上。这里对每个空词段
     用公共词 + 段上下文（段号/起止/时长/是否接续）调 /api/prompt-tasks，结果写回段 prompt。 */
  function fillContext(n, segs, i, multi) {
    var seg = segs[i], prev = segs[i - 1], next = segs[i + 1];
    var chain = n.continuityEnabled !== false;
    var lines = [multi
      ? '多参生视频：参考音频只定音色，保持人物与音色对应；保留本段原有声音及类型：对白为角色开口，自白为不张嘴的内心声，旁白为画外叙述，三者不得互换。未标注声音内容不加人声。'
      : '数字人对口型：按照本段驱动音逐字同步，气口自然收口，有声立即接音。'];
    if (prev && chain && seg.anchor !== false) {
      lines.push('本段承接上一段尾帧继续，保持站位、运镜方向、光线和动作进度，不复演上段。');
      if (!multi) lines.push('沿用收尾时的嘴形和头部姿态，不要重新起唱。');
      if (prev.prompt) lines.push('上段收尾参考（不要复述）' + String(prev.prompt).slice(-800));
      if (seg.seamNote) lines.push('接缝要求 ' + seg.seamNote);
    } else {
      lines.push(i ? '本段独立硬切，按本段设定重新构图。' : '首段按参考素材建立人物与场景。');
    }
    if (seg.dialogue) lines.push('本段声音（对白/自白/旁白）保持逐字与类型一致 ' + seg.dialogue);
    if (next && chain && next.anchor !== false) {
      lines.push('段尾保持动作可接续，避免淡出或定格。');
      if (next.prompt) lines.push('下段参考（仅为衔接，勿提前演出）' + String(next.prompt).slice(0, 500));
    }
    return lines.join('\n');
  }
  function fillRequestSig(n, i) {
    var s = segsOf(n)[i];
    if (!s) return '';
    return JSON.stringify([
      segIdOf(s), s.prompt, !!s._promptTouched, s.start, s.end, s.duration,
      fillContext(n, segsOf(n), i, isMulti(n)), segRefPool(n, s),
      String(h3Prompt(n) || ''), n.recipeId, n.firstWorkflow, n.continuationWorkflow,
      n.aspectRatio, totalOf(n)
    ]);
  }
  function aiFillSegs(n, opts) {
    opts = opts || {};
    var U = ux();
    if (!isLf(n) || !U || typeof U.aiRewrite !== 'function') {
      toast('AI 改写模块未加载，刷新页面再试', true);
      return Promise.resolve(0);
    }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再配词', true); return Promise.resolve(0); }
    if (d.aiFill && d.aiFill.nodeId === String(n.id)) { toast('AI 配词进行中…'); return Promise.resolve(0); }
    var segs = segsOf(n);
    if (!segs.length) { toast('还没有分镜：先点「规划分镜」', true); return Promise.resolve(0); }
    if (!String(h3Prompt(n) || '').trim()) { toast('先在「公共参数」写统一提示词，再让 AI 逐段配词', true); return Promise.resolve(0); }
    var onlyEmpty = opts.onlyEmpty !== false;
    var targets = segs.filter(function (s) { return s && !s.editLocked && (!onlyEmpty || !String(s.prompt || '').trim()); });
    if (!targets.length) { toast('没有可配词的未锁定分镜'); return Promise.resolve(0); }
    var done = 0, skipped = 0;
    d.aiFill = { nodeId: String(n.id), done: 0, total: targets.length };
    forceRender();
    function step(k) {
      if (k >= targets.length) {
        d.aiFill = null;
        saveSoon(); forceRender(); draftChanged(n.id);
        toast('AI 配词完成：' + done + '/' + targets.length + ' 段' +
          (skipped ? '，已跳过 ' + skipped + ' 段改动中的分镜' : ''));
        return Promise.resolve(done);
      }
      var seg = targets[k];
      var si = segs.indexOf(seg);
      var sid = segIdOf(seg);
      var current = segsOf(n)[si];
      if (!current || current.editLocked || segIdOf(current) !== sid || (onlyEmpty && String(current.prompt || '').trim())) {
        skipped += 1;
        return step(k + 1);
      }
      var before = fillRequestSig(n, si);
      seg = current;
      var base = String(h3Prompt(n) || '').trim(), total = totalOf(n);
      var task = /(?:^|\n)\s*subject_definitions\s*:/.test(base) ? 'adapt' : 'expand';
      var label = Number(seg.index) || (si + 1);
      var dur = Math.max(1, Math.round(segDur(seg) || 5));
      var extra = [
        '这是同一段长视频的第 ' + label + '/' + segs.length + ' 段：' +
          fmt2(seg.start) + '–' + fmt2(seg.end) + ' 秒，本段时长 ' + fmt2(segDur(seg)) + ' 秒' +
          (total > 0 ? '，全片 ' + fmt2(total) + ' 秒' : '') + '。',
        fillContext(n, segsOf(n), si, isMulti(n)),
        '只写这一段的镜头、表演、画面与声音；保持公共统一提示词里的设定与参考图指向（<Picture N>/<Audio N> 等标记不要改号），不新增人物、服装、道具或场景。',
        '只输出 H3 六段式提示词本身（subject_definitions / summary / retention_analysis / detailed_description / overall_soundscape / non_diegetic_music），不要解释、不要代码块。'
      ].join('\n');
      var aiPick = selectedAiModel(n, opts);
      d.aiFill.done = k;
      toast('AI 配词中（第 ' + label + '/' + segs.length + ' 段）…');
      return U.aiRewrite({
        text: base, extra: extra, task: task,
        provider: aiPick.provider || '', model: aiPick.model || '',
        refs: segRefPool(n, seg), seconds: dur, aspect: n.aspectRatio || '16:9'
      }).then(function (out) {
        /* 配词期间服务端 poll/同步会重建 segments 数组（闭包里的旧 seg 引用失效）→
           按稳定 segmentId 写回当前在册的段对象，保证配词结果不丢。 */
        var cur = segsOf(n);
        var live = null;
        for (var q = 0; q < cur.length; q++) if (segIdOf(cur[q]) === sid) { live = cur[q]; break; }
        if (!live || live.editLocked || q !== si || fillRequestSig(n, si) !== before) {
          skipped += 1;
          return step(k + 1);
        }
        live.prompt = out;
        live._promptTouched = true;
        done += 1;
        d.aiFill.done = k + 1;
        saveSoon(); draftChanged(n.id); forceRender();
        return step(k + 1);
      }).catch(function (e) {
        d.aiFill = null;
        saveSoon(); forceRender();
        toast('第 ' + label + ' 段 AI 配词失败：' + errMsg(e), true);
        return done;
      });
    }
    return step(0);
  }

  function doSubmit(n) {
    var l = lf();
    if (!l || !l.submitJob) return Promise.resolve();
    return l.submitJob(n).then(function () {
      n.expanded = true;
      saveSoon();
      forceRender();
      return pollNode(n);
    }).catch(function () { /* submitJob 已 toast */ });
  }

  function doMerge(n, force) {
    if (!n.jobId) { toast('还没有任务：先点生成', true); return; }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，等结束再合并', true); return; }
    /* 质量门控：有段带 quality warnings 时先弹确认（保留并合并 / 重跑该段），
       不闷头把问题段合进成片；force=true 是用户已点「保留并合并」。 */
    if (!force) {
      var badSet = {};
      qualityIdxs(n).concat(staleIdxs(n)).forEach(function (i) { badSet[i] = 1; });
      var bad = Object.keys(badSet).map(Number).sort(function (a, b) { return a - b; });
      if (bad.length) {
        d.mergeConfirm = { nodeId: String(n.id), idxs: bad };
        if (String(d.openNode || '') !== String(n.id)) {
          openDirector(n.id, bad[0]);
        }
        forceRender();
        toast('有 ' + bad.length + ' 段需复核（质量警告/锚点已变），确认保留还是重跑后再合并', true);
        return;
      }
    }
    d.mergeConfirm = null;
    var post = postOf(n);
    clearPostSync(n);   /* merge body 直接带最新 post，防抖的 /post 不用再发 */
    /* force=用户已在确认条点「保留并合并」：必须带 confirm_quality 放行后端质量门，
       否则 409 循环卡死；用 jsonOpts 拿结构化 detail，409 时把警告段摆回确认条。 */
    var body = { post: post };
    if (force) { body.confirm_quality = true; body.confirm_stale = true; }
    var req = syncDraft(n).then(function () { return (window.TingyinAPI && window.TingyinAPI.jsonOpts)
      ? window.TingyinAPI.jsonOpts('/api/longform/jobs/' + encodeURIComponent(n.jobId) + '/merge',
          { method: 'POST', body: body })
      : api('/api/longform/jobs/' + encodeURIComponent(n.jobId) + '/merge', body); });
    return req.then(function (out) {
      applyJobLocal(n, (out && out.job) || {});
      pollNode(n);
      toast('已提交：' + mergeLabel(n));
    }).catch(function (e) {
      var det = e && e.detail;
      var warns = det && Array.isArray(det.quality_warnings) ? det.quality_warnings : null;
      if (e && e.status === 409 && warns && warns.length) {
        var idxs = [];
        warns.forEach(function (w) {
          var i = Number(w && w.index) - 1;
          if (i >= 0 && idxs.indexOf(i) < 0) idxs.push(i);
        });
        staleIdxs(n).forEach(function (i) { if (idxs.indexOf(i) < 0) idxs.push(i); });
        d.mergeConfirm = { nodeId: String(n.id), idxs: idxs.sort(function (a, b) { return a - b; }) };
        if (String(d.openNode || '') !== String(n.id)) openDirector(n.id, idxs[0] || 0);
        forceRender();
        toast('合并被质量门拦截：确认保留还是重跑后再合并', true);
        return;
      }
      toast('合并失败：' + errMsg(e), true);
    });
  }

  /* ---- 按范围执行（run_scope）：先在界面列出完整范围，确认后才提交 ---- */
  function newReqId() {
    return 'rq_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }
  function scopeOf(n, idxs, opts) {
    opts = opts || {};
    var segs = segsOf(n);
    var ids = idxs.filter(function (i) { return i >= 0 && i < segs.length; })
      .map(function (i) { return segIdOf(segs[i]); });
    return {
      mode: 'selected', segment_ids: ids,
      include_dependencies: !!opts.include_dependencies,
      merge_when_ready: opts.merge !== false,
      request_id: opts.request_id || newReqId()
    };
  }
  function askScope(n, idxs, opts) {
    if (aiFillBusy(n)) { toast('AI 配词进行中，等配完再执行', true); return; }
    var sc = scopeOf(n, idxs, opts);
    if (!sc.segment_ids.length) { toast('没有可执行的段', true); return; }
    if (isPaused(n)) { toast('任务已暂停：先点顶栏「继续」或取消任务', true); return; }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中：先取消或等完成', true); return; }
    return reviewScope(n, sc);
  }
  function reviewScope(n, sc) {
    var wb = ux() && ux().workbench;
    if (!wb) { toast('生成计划组件未加载，请刷新后重试', true); return; }
    var state = { nodeId: String(n.id), scope: sc };
    d.scopeConfirm = state;
    d.depConfirm = null;
    var task = wb.preview(api, n, recOf(n), state, function (finished) {
      if (finished === d.scopeConfirm) renderModal();
    });
    forceRender();
    return task;
  }
  function execScope(n, scope, _again) {
    var l = lf();
    if (isPaused(n)) { toast('任务已暂停：先点顶栏「继续」或取消任务', true); return Promise.resolve(); }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中：先取消或等完成', true); return Promise.resolve(); }
    if (aiFillBusy(n)) { toast('AI 配词进行中，等配完再执行', true); return Promise.resolve(); }
    if (!l || !l.runScope) {
      /* 旧服务端兜底：单段且已有 job 时走旧版按序重烧接口 */
      if (n.jobId && scope.segment_ids && scope.segment_ids.length === 1) {
        var segsL = segsOf(n);
        var kk = segsL.findIndex(function (x) { return segIdOf(x) === String(scope.segment_ids[0]); });
        if (kk < 0) return Promise.resolve();
        var k = kk + 1;
        return api('/api/longform/jobs/' + n.jobId + '/segments/' + k + '/rerun', { cascade: false })
          .then(function (out) {
            applyJobLocal(n, (out && out.job) || {});
            pollNode(n);
            toast('已提交：重烧素材组 ' + k);
          }).catch(function (e) { toast('重烧失败：' + errMsg(e), true); });
      }
      toast('缺少按范围执行入口', true);
      return Promise.resolve();
    }
    var sc = Object.assign({}, scope, { request_id: scope.request_id || newReqId() });
    /* 先把导演稿（逐段提示词 / 参考图 / 种子 / 切点 / 公共词）PATCH 到服务端 job，再按范围执行。
       /run 只带 run_scope，不经过 PATCH 的话 job.segments 里段 prompt 还是旧的（空）——
       run_job 取不到 own_prompt 会退回公共统一词，AI 配好的段词等于白配
       （2026-12-21 实测：AI 配词后点「重烧本段/重烧及之后」，提交出的任务还是 118 字公共词）。 */
    var synced = n.jobId ? syncDraft(n, sc) : Promise.resolve(null);
    return synced.then(function () { return l.runScope(n, sc); }).then(function (job) {
      saveSoon();
      d.scopeConfirm = null; d.depConfirm = null;
      forceRender();
      pollNode(n);
      toast('已提交：' + scopeText(n, sc) + (sc.merge_when_ready ? '（全部成片后自动合并）' : '（仅执行，不合并）'));
      return job;
    }).catch(function (e) {
      if (e && e.status === 409 && Array.isArray(e.missingDependencies) && e.missingDependencies.length) {
        var segs = segsOf(n);
        var firstId = String(e.missingDependencies[0] || '');
        var openIdx = segs.findIndex(function (x) { return segIdOf(x) === firstId; });
        d.scopeConfirm = null;
        d.depConfirm = { nodeId: String(n.id), scope: sc, missing: e.missingDependencies.slice() };
        forceRender();
        if (d.openNode !== String(n.id)) openDirector(n.id, openIdx >= 0 ? openIdx : 0);
        toast('锚点接续缺前置成片：确认是否把依赖段一起加入执行', true);
        return;
      }
      /* 原 job 不在本机（画布从别处导入 / 任务文件被清）：PATCH 或 /run 报「找不到长视频任务」。
         摘掉死绑定，按节点上的导演稿新建任务再执行同一范围（只重试一次，带完整段表保留稳定段 ID）。 */
      var L = lf();
      if (!_again && L && typeof L.isMissingJobError === 'function' && L.isMissingJobError(e)) {
        if (typeof L.forgetJob === 'function') L.forgetJob(n);
        forceRender();
        return execScope(n, scope, true);
      }
      toast('提交失败：' + errMsg(e), true);
    });
  }
  function confirmScopeNow(n) {
    var sc = d.scopeConfirm && d.scopeConfirm.nodeId === String(n.id) ? d.scopeConfirm : null;
    var wb = ux() && ux().workbench;
    if (!wb || !sc || sc.pending || sc.error || !sc.result || !sc.result.can_run) return;
    if (!segsOf(n).length) { d.scopeConfirm = null; renderModal(); return; }
    if (sc.signature !== wb.signature(n, wb.draftOf(n, recOf(n)))) {
      toast('导演稿已变化，请重新核对生成计划', true);
      reviewScope(n, sc.scope);
      return;
    }
    d.scopeConfirm = null;
    renderModal();
    // 明确列举确认过的前置镜头；服务端即使发现新依赖也不能静默扩大范围。
    execScope(n, Object.assign({}, sc.scope, { segment_ids: sc.result.targets.slice(), include_dependencies: false }));
  }
  function confirmDepsNow(n) {
    var dc = d.depConfirm && d.depConfirm.nodeId === String(n.id) ? d.depConfirm : null;
    if (!dc) return;
    d.depConfirm = null;
    reviewScope(n, Object.assign({}, dc.scope, { include_dependencies: true, request_id: newReqId() }));
  }
  /* run-selected / rerun-all 先跑 preflight：有 blocker 弹清单不提交
     （与主「生成」同一门控 gateRun；opts.gated=主生成路径已校验过，不重复跑） */
  function doRunSelected(n, opts) {
    if (isWhole(n)) {
      if (opts && opts.gated) { doSubmit(n); return; }
      gateRun(n, function () { doSubmit(n); });
      return;
    }
    var idxs = checkedIdxs(n);
    if (!idxs.length) { toast('先在左侧勾选要生成的段（勾选不会直接开跑）', true); return; }
    if (opts && opts.gated) { askScope(n, idxs, {}); return; }
    gateRun(n, function () { askScope(n, idxs, {}); });
  }
  function doRerun(n, pos, cascade) {
    var segsR = segsOf(n);
    var targetsR = cascade ? segsR.slice(pos) : (segsR[pos] ? [segsR[pos]] : []);
    if (targetsR.some(function (s) { return s && s.editLocked === true; })) {
      toast('包含已锁定分镜，不能重烧（可预览、复制，不可替换）', true);
      return;
    }
    if (isWhole(n)) {
      toast('当前为整曲模式（模型内一次接续），不支持单段重烧；请点顶栏「整曲生成」整曲提交', true);
      return;
    }
    if (isPaused(n)) { toast('任务已暂停：先点顶栏「继续」或取消任务', true); return; }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再重烧', true); return; }
    if (aiFillBusy(n)) { toast('AI 配词进行中，等配完再重烧', true); return; }
    var segs = segsOf(n);
    /* pos 是段在 segments 数组里的 0 基下标（data-idx / d.sel），scopeOf 也按 0 基取段；
       不能用 segIndexAt（返回 1 基的 seg.index）——点段 2 的「重烧本段」会打到段 3（下一段），
       点末段直接越界成空目标。 */
    var k = pos;
    if (!(k >= 0 && k < segs.length)) return;
    if (cascade && k < segs.length - 1) {
      var idxs = [];
      for (var i = k; i < segs.length; i++) idxs.push(i);
      askScope(n, idxs, {});
      return;
    }
    /* 单段也先列出旧成片替换与前置依赖，不在点击重烧时直接提交。 */
    return reviewScope(n, scopeOf(n, [k], { merge: true }));
  }

  function doRerunAll(n, opts) {
    if (hasLockedSeg(n)) { toast('包含已锁定分镜，不能全部重烧（请解锁或使用局部执行）', true); return; }
    if (isPaused(n)) { toast('任务已暂停：先点顶栏「继续」或取消任务', true); return; }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再重烧', true); return; }
    if (isWhole(n)) {
      if (opts && opts.gated) { doSubmit(n); return; }
      gateRun(n, function () { doSubmit(n); });
      return;
    }
    var segs = segsOf(n);
    if (!segs.length) { toast('还没有分镜：先「规划分镜」', true); return; }
    var go = function () {
      askScope(n, segs.map(function (_, i) { return i; }), { include_dependencies: true });
    };
    if (opts && opts.gated) { go(); return; }
    gateRun(n, go);
  }

  function doRunFailed(n) {
    var idxs = failedIdxs(n);
    if (!idxs.length) { toast('没有失败/已取消的段'); return; }
    askScope(n, idxs, { merge: true });
  }

  function doCancel(n) {
    if (!n.jobId) return;
    return api('/api/longform/jobs/' + n.jobId + '/cancel', {}).then(function (out) {
      var job = (out && out.job) || {};
      applyJobLocal(n, job);
      pollNode(n);
      toast('已请求取消');
    }).catch(function (e) { toast('取消失败：' + errMsg(e), true); });
  }

  /* ---- AI质检（POST /api/longform/jobs/{jobId}/segments/{segRef}/ai-qc）----
     segRef 用稳定 segmentId（与 version 接口同口径）；返回 {job} 走 applyJob 回填。
     调用中禁用按钮防重复；失败只 toast，不动提示词/成片。 */
  function doAiQc(n, i) {
    var seg = segAt(n, i);
    if (!seg) return Promise.resolve();
    if (!seg.videoFile) { toast('本段还没有成片，先生成再质检', true); return Promise.resolve(); }
    if (!n.jobId) { toast('还没有任务：先点生成，生成后才能质检', true); return Promise.resolve(); }
    var key = aiQcBusyKey(n, seg);
    if (d.aiQcBusy[key]) return Promise.resolve();   /* 防重复点击 */
    d.aiQcBusy[key] = true;
    forceRender();
    var segRef = segIdOf(seg) || String(seg.index || i + 1);
    return api('/api/longform/jobs/' + encodeURIComponent(n.jobId) + '/segments/' +
      encodeURIComponent(segRef) + '/ai-qc', {}).then(function (out) {
      var job = out && out.job;
      if (job) {
        applyJobLocal(n, job);
      } else if (out && (out.ai_qc || out.aiQc)) {
        /* 后端只回质检结果时就地写回当前在册段对象 */
        var cur = segAt(n, i);
        if (cur) cur.ai_qc = out.ai_qc || out.aiQc;
        saveSoon();
      }
      var q = aiQcOf(segAt(n, i) || seg);
      toast('AI质检完成' + (q && aiQcScore(q) != null ? '：' + aiQcScore(q) + '分' : '') +
        (q && aiQcVerdict(q) ? '（' + aiQcVerdictLabel(aiQcVerdict(q)) + '）' : ''));
    }).catch(function (e) {
      toast('AI质检失败：' + errMsg(e), true);
    }).then(function () {
      delete d.aiQcBusy[key];
      forceRender();
    });
  }
  /* 复制质检建议：只进剪贴板，绝不自动改提示词 */
  function copyAiQcSuggestion(n, i) {
    var seg = segAt(n, i);
    var q = aiQcOf(seg);
    var text = String((q && q.suggestion) || '').trim();
    if (!text) { toast('没有可复制的建议', true); return; }
    function done() { toast('已复制建议（未自动改提示词，粘贴前请自行取舍）'); }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      if (ok) done(); else toast('复制失败，请手动选中建议文本复制', true);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
  }

  /* ---- 生成前清单（POST /api/longform/preflight）+ 主生成门控 ---- */
  function doPreflight(n, showModal) {
    var cur = pfOf(n);
    if (cur && cur.busy && cur.promise) return cur.promise;
    /* showModal=true：用户手动点「生成前清单」，立刻弹窗展示（含校验中）；
       自动门控（生成前）传 false：无拦截项时静默放行，不拿弹窗打断，有拦截项才弹 */
    var pf = { nodeId: String(n.id), busy: true, open: !!showModal,
      data: cur ? cur.data : null, error: '', fp: preflightFp(n), ts: Date.now(), promise: null };
    d.pf = pf;
    forceRender();
    pf.promise = api('/api/longform/preflight', preflightBody(n)).then(function (out) {
      pf.busy = false;
      pf.data = (out && typeof out === 'object') ? out : {};
      pf.error = '';
      pf.fp = preflightFp(n);
      if (Array.isArray(pf.data.blockers) && pf.data.blockers.length) pf.open = true;
      forceRender();
      return pf.data;
    }).catch(function (e) {
      pf.busy = false;
      pf.error = errMsg(e);
      if (showModal) pf.open = true;
      forceRender();
      return null;
    });
    return pf.promise;
  }
  /* 主「生成」先过清单：有 blocker 弹清单不提交；校验接口失败不拦截（后端未就绪时
     不能把原有生成路径堵死），只提示放行。无分镜时服务端规划+提交，不校验。 */
  function gateRun(n, go) {
    if (!segsOf(n).length) { go(); return; }
    doPreflight(n, false).then(function (data) {
      if (data && Array.isArray(data.blockers) && data.blockers.length) {
        /* 有拦截项：清单弹窗由 #lfdModal 显示（画布上也能看到，不必先进导演台） */
        forceRender();
        toast('生成前清单有 ' + data.blockers.length + ' 个拦截项，处理后再生成', true);
        return;
      }
      if (!data) toast('清单校验失败（接口未就绪？），已放行生成', true);
      go();
    });
  }
  function doPause(n) {
    if (!n.jobId || !isActiveStatus(n.jobStatus)) { toast('当前没有进行中的任务可暂停', true); return; }
    return api('/api/longform/jobs/' + encodeURIComponent(n.jobId) + '/pause', {}).then(function (out) {
      applyJobLocal(n, (out && out.job) || {});
      pollNode(n);
      toast('已请求暂停：当前段跑完后停下，点「继续」恢复');
    }).catch(function (e) { toast('暂停失败：' + errMsg(e), true); });
  }
  function doResume(n) {
    if (!n.jobId) { toast('还没有任务', true); return; }
    return syncDraft(n).then(function () { return api('/api/longform/jobs/' + encodeURIComponent(n.jobId) + '/resume', {}); }).then(function (out) {
      applyJobLocal(n, (out && out.job) || {});
      pollNode(n);
      toast('已继续生成');
    }).catch(function (e) { toast('继续失败：' + errMsg(e), true); });
  }
  /* 导出 SRT / ASS / 分镜 MD / JSON：GET 文件下载（fetch 拿 blob，失败能报出服务端错误）；
     ASS 带当前字幕样式与说话人前缀，和烧入成片同一口径。 */
  function doExport(n, fmt) {
    fmt = ['srt', 'ass', 'md', 'json'].indexOf(String(fmt || '')) >= 0 ? String(fmt) : 'srt';
    if (!n.jobId) { toast('还没有任务：先点生成再导出', true); return; }
    var url = '/api/longform/jobs/' + encodeURIComponent(n.jobId) + '/export?format=' + fmt;
    if (fmt === 'ass') {
      var sub = postOf(n).subtitle;
      url += '&style=' + encodeURIComponent(sub.style) +
        '&speaker_prefix=' + (sub.speaker_prefix ? '1' : '0');
    }
    fetch(url).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (t) {
          var msg = t;
          try { msg = (JSON.parse(t) || {}).detail || t; } catch (e2) { /* 非 JSON 原样 */ }
          throw new Error('HTTP ' + r.status + (msg ? '：' + String(msg).slice(0, 120) : ''));
        });
      }
      var cd = r.headers.get('Content-Disposition') || '';
      var m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
      var name = m ? decodeURIComponent(m[1]) : ('longform-' + n.jobId + '.' + fmt);
      return r.blob().then(function (blob) { return { blob: blob, name: name }; });
    }).then(function (out) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(out.blob);
      a.download = out.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      toast('已导出 ' + out.name);
    }).catch(function (e) { toast('导出失败：' + errMsg(e), true); });
  }

  function doSave(n) {
    if (!n.jobId) { saveSoon(); toast('导演稿已存到节点；点「生成」时按稿执行'); return Promise.resolve(); }
    return syncDraft(n).then(function (job) {
      var stt = String(job && job.status || '');
      if (stt === 'staged') toast('导演稿已同步：待生成段已排好，点「生成」开烧');
      else toast('导演稿与任务一致，没有待重烧段');
    }).catch(function (e) {
      var L = lf();
      if (L && typeof L.isMissingJobError === 'function' && L.isMissingJobError(e)) {
        if (typeof L.forgetJob === 'function') L.forgetJob(n);
        forceRender();
        toast('这个任务不在这台机器上（画布来自别处）：导演稿已存到节点，点「生成」会按稿新建任务');
        return;
      }
      toast('保存失败：' + errMsg(e), true);
    });
  }

  function syncAndRun(n) {
    if (!n || !isLf(n)) return Promise.resolve();
    if (!n.jobId) return doSubmit(n);
    if (isPaused(n)) return doResume(n);
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中：可点「取消任务」或等完成', false); pollNode(n); return Promise.resolve(); }
    return syncDraft(n).then(function (job) {
      var stt = job ? String(job.status || '') : '';
      if (stt === 'staged' || stt === 'failed' || stt === 'cancelled') {
        return api('/api/longform/jobs/' + n.jobId + '/resume', {}).then(function (out) {
          applyJobLocal(n, (out && out.job) || {});
          pollNode(n);
          toast('已按导演稿续跑');
          return out && out.job;
        });
      }
      if (stt === 'done') {
        toast('没有待生成段；要重烧点「全部重烧」或单段 ↻');
        return job;
      }
      pollNode(n);
      return job;
    }).catch(function (e) {
      var L = lf();
      if (L && typeof L.isMissingJobError === 'function' && L.isMissingJobError(e)) {
        /* 原 job 不在本机（导入画布 / 任务文件被清）：摘掉死绑定，按当前导演稿重走生成入口 */
        if (typeof L.forgetJob === 'function') L.forgetJob(n);
        forceRender();
        runPrimary(n);
        return;
      }
      toast('续跑失败：' + errMsg(e), true);
    });
  }
  d.syncAndRun = syncAndRun;

  function runPrimary(n) {
    if (isPaused(n)) { toast('任务已暂停：点顶栏「继续」恢复，或取消任务后重新生成', true); return; }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中…'); pollNode(n); return; }
    /* 主生成路径先过生成前清单（有 blocker 弹清单不提交） */
    gateRun(n, function () { runPrimaryGo(n); });
  }
  function runPrimaryGo(n) {
    /* 整曲模式（orchestration=whole，如 Continuum）：不走分段执行范围（run_scope），直接整曲提交 */
    if (isWhole(n)) { doSubmit(n); return; }
    var picked = checkedIdxs(n);
    if (picked.length) { doRunSelected(n, { gated: true }); return; }
    var segs = segsOf(n);
    if (!segs.length) { doSubmit(n); return; }
    var pend = pendingIdxs(n);
    if (!pend.length && hasLockedSeg(n)) {
      toast('没有可补的未锁定分镜，请勾选需要重跑的分镜', true);
      return;
    }
    if (!n.jobId || pend.length) {
      var idxs = pend.length ? pend : segs.map(function (_, i) { return i; });
      askScope(n, idxs, { merge: true });
      return;
    }
    doRerunAll(n, { gated: true });
  }

  /* 子节点普通生成 / 单段入口：只跑该稳定段（缺锚点依赖时由 409 弹出确认条） */
  d.runSegmentById = function (parentId, segmentId) {
    var n = nodeById(parentId);
    if (!isLf(n) || (lf() && lf().isChild && lf().isChild(n))) return;
    if (isWhole(n)) {
      toast('当前为整曲模式（模型内一次接续），不支持单段执行；请直接点长视频节点整曲生成', true);
      return;
    }
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中：先取消或等完成', true); return; }
    var segs = segsOf(n);
    var i = segs.findIndex(function (x) { return segIdOf(x) === String(segmentId); });
    if (i < 0) { toast('该分镜段已不在（缺失占位）', true); return; }
    var sc = scopeOf(n, [i], { include_dependencies: true, merge: true });
    return execScope(n, sc);
  };

  /* ---- 预览播放：本段播到切点停；连播遇缺片停下提示 ---- */
  function exitWorkbenchView(dir) {
    var panel = dir.querySelector('.lfd-panel');
    if (!panel) return false;
    if (panel.matches('.show-left,.show-right')) {
      panel.classList.remove('show-left', 'show-right');
      return true;
    }
    if (!panel.classList.contains('is-focus')) return false;
    panel.classList.remove('is-focus');
    return true;
  }
  function loopRunning() {
    var sp = seamApi();
    return !!(sp && sp.isSessionActive && sp.isSessionActive());
  }
  function jogFrame(direction) {
    if (loopRunning()) stopSeamPreview();
    var v = mainVideo();
    if (!v || !Number.isFinite(v.duration)) return;
    v.pause();
    v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + direction / 24));
  }
  function mainVideo() {
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden) return null;
    return el.querySelector('video[data-lfd-mainvideo]');
  }
  /* 能拿整片合并成片连播就返回它的 URL（job 已 done、分段没改过、各段都有成片）。
     按段切 video 连播会在每个接缝重新 load + 黑一帧 + 断音几百毫秒（2026-12-21 实测），
     整片是一条连续文件，从本段起点一播到底才真连贯。 */
  function finalPlayUrlOf(n) {
    if (!n || isActiveStatus(n.jobStatus)) return '';
    if (String(n.jobStatus || '') !== 'done' || n._draftCuts) return '';
    var u = String(n.finalUrl || '');
    if (!u) return '';
    var ru = String((n.jobResult && n.jobResult.url) || '');
    if (ru && ru !== u) return '';
    var segs = segsOf(n);
    if (!segs.length || segs.some(function (s) { return !s || !s.videoFile; })) return '';
    return u;
  }
  function playCurrent(n, all) {
    stopSeamPreview();
    var segs = segsOf(n);
    if (!segs.length) return;
    var i = (d.sel >= 0 && d.sel < segs.length) ? d.sel : 0;
    d.finalPlay = null;
    d.continuing = !!all;
    if (all) {
      var fu = finalPlayUrlOf(n);
      var last = segs[segs.length - 1];
      var from = Math.max(0, Number(segs[i].start) || 0);
      var to = Number(last && last.end) || 0;
      if (fu && to > from + 0.05) {
        d.finalPlay = {
          nodeId: String(n.id), url: fu, from: from, to: to,
          token: String(Date.now()) + ':' + i + ':' + from
        };
        forceRender();
        return;
      }
    }
    var v = mainVideo();
    if (!v) { toast('第 ' + (i + 1) + ' 段（' + segLabelOf(segs[i], i) + '）还没有成片，先点「生成本段」', true); return; }
    try { v.currentTime = 0; var p = v.play(); if (p && p.catch) p.catch(function () { }); } catch (e) { }
    d._autoPlayNext = true;   /* stage 若因 continuing 变化被重建，rAF 里对新 video 补一次 play */
    forceRender();
  }
  function nextPlay(n) {
    stopSeamPreview();
    var segs = segsOf(n);
    if (d.sel >= segs.length - 1) {
      if (d.pbLoop) {
        var first = segs.findIndex(function (s) { return !!(s && s.videoFile); });
        if (first >= 0) { d._autoPlayNext = true; selectSegment(n.id, first); return; }
      }
      d.continuing = false;
      toast('已连播到最后一段');
      forceRender();
      return;
    }
    var nx = segs[d.sel + 1];
    if (!nx.videoFile) {
      d.continuing = false;
      toast('第 ' + (d.sel + 2) + ' 段（' + segLabelOf(nx, d.sel + 1) + '）还没有成片，连播停下', true);
      forceRender();
      return;
    }
    d._autoPlayNext = true;
    selectSegment(n.id, d.sel + 1);
  }

  /* ---- 素材组增删/拆分（映射到切点：不破坏音频总长） ---- */

  function renumber(n) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    segs.forEach(function (s, k) { s.index = k + 1; });
    n.cutPoints = segs.slice(0, -1).map(function (s) { return r3(s.end); });
    n.cutMode = 'cuts';
    n._draftCuts = true;
    /* 段顺序/编号变了：通知画布把子视频节点按新镜头序重排并跟上标题 */
    draftChanged(n.id);
  }

  function doAppendShot(n) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改分镜', true); return; }
    var segs = Array.isArray(n.segments) ? n.segments.slice() : [];
    var start = segs.length ? Number(segs[segs.length - 1].end) || 0 : 0;
    segs.push(newSeg(segs.length, { start: start, end: start + 5, duration: 5, prompt: '',
      seam: segs.length ? 'tail-frame' : 'hard-cut' }));
    n.segments = segs; renumber(n);
    n.totalSeconds = start + 5;
    n.cutPoints = segs.slice(0, -1).map(function (sg) { return sg.end; });
    if (n.jobId) n._draftCuts = true;
    d.sel = segs.length - 1; d.picker = -1; d.pickSlot = -1;
    saveSoon(); forceRender(); schedule();
    toast('已添加镜头 ' + segs.length + '（5 秒）：在右侧改时长/提示词/参考素材');
  }
  function doSplitGroup(n, i, copy) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改分镜', true); return; }
    var segs = Array.isArray(n.segments) ? n.segments.slice() : [];
    var seg = segs[i];
    if (!seg) return;
    if (seg.editLocked === true) { toast('该分镜已锁定，不能拆分', true); return; }
    var dur = segDur(seg);
    if (dur < 1.2) { toast('素材组 ' + (i + 1) + ' 只有 ' + fmt2(dur) + 's，太短切不开', true); return; }
    var st0 = Number(seg.start), en = Number(seg.end);
    var mid = r3((st0 + en) / 2);
    if (mid - st0 < 0.5 || en - mid < 0.5) { toast('素材组 ' + (i + 1) + ' 太短切不开', true); return; }
    var left = Object.assign({}, seg, {
      end: mid, duration: r3(mid - st0),
      status: 'pending', stale: false, produced: null, videoFile: '', taskId: '', error: '', history: []
    });
    var right = Object.assign({}, seg, {
      segmentId: '', shotLabel: '',
      start: mid, end: en, duration: r3(en - mid),
      status: 'pending', stale: false, produced: null, videoFile: '', taskId: '', error: '', history: []
    });
    if (!copy) {
      right.prompt = ''; right.images = null; right.seed = -1;
      delete right._promptTouched; delete right._custom;
    }
    segs.splice(i, 1, left, right);
    n.segments = segs;
    renumber(n);
    d.sel = i + 1; d.picker = -1; d.pickSlot = -1;
    saveSoon(); forceRender(); schedule();
    toast(copy ? ('已复制第 ' + (i + 1) + ' 段：拆成两段（镜头 +1），词/图/种子已复制')
               : ('已拆分第 ' + (i + 1) + ' 段为两段（镜头 +1），右半为空白新镜头'));
  }

  function doDeleteGroup(n, i) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改分镜', true); return; }
    var segs = Array.isArray(n.segments) ? n.segments.slice() : [];
    if (segs.length <= 1) { toast('至少保留 1 段；要重排整条分镜请用「规划分镜 / 切点」', true); return; }
    var drop = segs[i];
    if (!drop) return;
    if (drop.editLocked === true) { toast('该分镜已锁定，不能删除（先解锁再操作）', true); return; }
    /* 多参模式（无固定驱动母带）：删除镜头直接扣减总时长，保留其余各段的时长与已有成片 */
    if (!needsAudio(n) || !upstreamAudio(n)) {
      var cursor = 0;
      var kept = [];
      for (var m = 0; m < segs.length; m++) {
        if (m === i) continue;
        var orig = segs[m];
        var dur = segDur(orig);
        var copy = Object.assign({}, orig, { start: r3(cursor), end: r3(cursor + dur), duration: r3(dur) });
        if (kept.length === 0) copy.anchor = false;
        else if (m === i + 1 && copy.anchor !== false && copy.videoFile) copy.stale = true;
        kept.push(copy);
        cursor = r3(cursor + dur);
      }
      n.segments = kept;
      n.totalSeconds = r3(cursor);
      renumber(n);
      d.sel = Math.max(0, Math.min(i < kept.length ? i : kept.length - 1, kept.length - 1));
      d.picker = -1; d.pickSlot = -1;
      saveSoon(); forceRender(); schedule();
      toast('已删除第 ' + (i + 1) + ' 段（总时长缩至 ' + fmt1(cursor) + 's，其余段保留不动）');
      return;
    }
    var recMax = recMaxSeconds(n);
    var limit = recMax > 0 ? (Math.max(Number(n.targetSeconds || 12), recMax) + 0.5) : 0;
    var total = Number(segs[segs.length - 1].end);
    var rest = segs.filter(function (_, k) { return k !== i; });
    var merged;
    if (i < segs.length - 1) {
      var nxt = segs[i + 1];
      merged = rest.map(function (s) {
        if (s !== nxt) return s;
        return Object.assign({}, s, {
          start: Number(drop.start), end: Number(s.end),
          duration: r3(Number(s.end) - Number(drop.start)),
          status: 'pending', stale: false, produced: null, videoFile: '', taskId: '', error: '', history: []
        });
      });
    } else {
      var prev = segs[i - 1];
      merged = rest.map(function (s) {
        if (s !== prev) return s;
        return Object.assign({}, s, {
          end: Number(drop.end), duration: r3(Number(drop.end) - Number(s.start)),
          status: 'pending', stale: false, produced: null, videoFile: '', taskId: '', error: '', history: []
        });
      });
    }
    var maxDur = merged.reduce(function (m, s) { return Math.max(m, segDur(s)); }, 0);
    if (limit > 0 && maxDur > limit + 1e-6) {
      /* 并入相邻段会超单段上限：改为整条均分成 N-1 段（旧段稿按重叠继承） */
      var cnt = merged.length;
      var each = total / cnt;
      if (each > limit + 1e-6) {
        toast('删除后只剩 ' + cnt + ' 段，单段 ' + fmt2(each) + 's 超过上限 ' + fmt1(limit) +
          's；请先缩短目标或改切点重排', true);
        return;
      }
      var even = [];
      for (var k = 0; k < cnt; k++) {
        var a = r3(k * each), b = k === cnt - 1 ? r3(total) : r3((k + 1) * each);
        even.push({ start: a, end: b, duration: r3(b - a) });
      }
      merged = planMergeSegments(merged, even);
      toast('已删除素材组 ' + (i + 1) + '，并把母带均分成 ' + cnt + ' 段');
    } else {
      toast('已删除素材组 ' + (i + 1) + '（时长并入相邻段）');
    }
    n.segments = merged;
    renumber(n);
    d.sel = Math.max(0, Math.min(i < merged.length ? i : merged.length - 1, merged.length - 1));
    d.picker = -1; d.pickSlot = -1;
    saveSoon(); forceRender(); schedule();
  }

  /* ---- 参考图 ---- */

  function ensureCustom(n, seg) {
    if (!isCustom(seg)) {
      var upAll = upstreamImgs(n);
      if (upAll.length > REF_SLOTS) {
        toast('上游有 ' + upAll.length + ' 张公共图，超过 ' + REF_SLOTS + ' 个参考图槽；先取前 ' + REF_SLOTS +
          ' 张，多余的请在上游整理（不静默丢，槽位上限会写进执行记录）', true);
      }
      seg.images = upAll.slice(0, REF_SLOTS);
      seg._custom = true;
      seg.refMode = 'custom';
    } else if (!Array.isArray(seg.images)) {
      seg.images = [];
      seg.refMode = seg.refMode || 'custom';
    }
    return seg.images;
  }

  function openPicker(n, i, slot) {
    var seg = segAt(n, i);
    if (!seg) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    d.picker = i;
    d.pickSlot = (slot == null || slot === '' || Number(slot) < 0) ? -1 : Number(slot);
    forceRender();
  }

  /* 关联画布节点 → 幂等自动补一条上游连线（防自连、防成环、不误连子节点） */
  function wouldCycle(fromId, toId) {
    var s = st();
    var conns = (s && Array.isArray(s.connections)) ? s.connections : [];
    var seen = {}, queue = [toId];
    while (queue.length) {
      var cur = queue.shift();
      if (cur === fromId) return true;
      if (seen[cur]) continue;
      seen[cur] = 1;
      for (var i = 0; i < conns.length; i++) {
        var c = conns[i];
        if (c && String(c.from) === cur && c.to) queue.push(String(c.to));
      }
    }
    return false;
  }
  function ensureCanvasLink(fromId, toId) {
    var s = st(), x = h3();
    fromId = String(fromId || '');
    toId = String(toId || '');
    if (!s || !fromId || !toId || fromId === toId) return false;
    var src = nodeById(fromId), dst = nodeById(toId);
    if (!src || !dst) return false;
    if (src.longformRef && String(src.longformRef.node_id || '') === toId) return false;
    if (!Array.isArray(s.connections)) s.connections = [];
    var exists = s.connections.some(function (c) {
      return c && String(c.from) === fromId && String(c.to) === toId;
    });
    if (exists || wouldCycle(fromId, toId)) return false;
    var cid = (window.crypto && typeof window.crypto.randomUUID === 'function')
      ? ('c_' + window.crypto.randomUUID().replace(/-/g, '').slice(0, 12))
      : ('c_lf_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8));
    s.connections.push({ id: cid, from: fromId, to: toId });
    if (x && typeof x.renderWires === 'function') {
      try { x.renderWires(); } catch (e) { }
    }
    return true;
  }
  function revealUploadState(n, idx) {
    setTimeout(function () {
      var el = document.querySelector('[data-lfd-upload-state="' + uploadKey(n, idx) + '"]');
      if (el && el.scrollIntoView) {
        try { el.scrollIntoView({ block: 'nearest' }); } catch (e) { }
      }
    }, 30);
  }

  function onPickImg(n, i, url, nodeId) {
    var seg = segAt(n, i);
    if (!seg || !url) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    /* 选画布图 = 存节点身份 `node:<id>`（从当前素材库引用），不存此刻的快照地址；
       picker 带了确切节点 id 就用它（同素材多节点时不引错） */
    var ref = nodeId ? NODE_REF + nodeId : nodeRefOfUrl(url);
    var arr = ensureCustom(n, seg);
    var slot = Number(d.pickSlot);
    var linkedNow = false;
    if (slot >= 0 && slot < arr.length) {
      if (arr[slot] === ref) arr.splice(slot, 1);
      else { arr[slot] = ref; linkedNow = true; }
    } else if (slot >= 0 && slot === arr.length && arr.length < REF_SLOTS) {
      arr.push(ref); linkedNow = true;
    } else {
      var at = arr.indexOf(ref);
      if (at >= 0) arr.splice(at, 1);
      else if (arr.length < REF_SLOTS) { arr.push(ref); linkedNow = true; }
      else { toast('参考图已满 ' + REF_SLOTS + ' 张，先移除一张', true); return; }
    }
    if (linkedNow && ref.indexOf(NODE_REF) === 0 && ensureCanvasLink(ref.slice(NODE_REF.length), n.id)) {
      toast('已关联并自动连线到画布');
    }
    seg._custom = true;
    seg.refMode = 'custom';
    d.picker = -1; d.pickSlot = -1;
    saveSoon(); forceRender(); schedule();
  }

  function rmRef(n, i, k) {
    var seg = segAt(n, i);
    if (!seg || !Array.isArray(seg.images)) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    if (k >= 0 && k < seg.images.length) seg.images.splice(k, 1);
    seg._custom = true;
    if (seg.refMode !== 'none') seg.refMode = 'custom';
    if (d.picker === i && d.pickSlot >= seg.images.length) { d.pickSlot = -1; }
    saveSoon(); forceRender(); schedule();
  }

  function toCustom(n, i) {
    var seg = segAt(n, i);
    if (!seg) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    ensureCustom(n, seg);
    if (seg.refMode !== 'custom') seg.refMode = 'custom';
    saveSoon(); forceRender(); schedule();
  }

  function restoreFollow(n, i) {
    var seg = segAt(n, i);
    if (!seg) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    seg.images = null;
    seg.refMode = 'inherit';
    delete seg._custom;
    if (d.picker === i) { d.picker = -1; d.pickSlot = -1; }
    saveSoon(); forceRender(); schedule();
    toast('第 ' + (i + 1) + ' 段：已恢复跟随公共参考图');
  }

  function toNoRef(n, i) {
    var seg = segAt(n, i);
    if (!seg) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    seg.images = [];
    seg._custom = true;
    seg.refMode = 'none';
    if (d.picker === i) { d.picker = -1; d.pickSlot = -1; }
    saveSoon(); forceRender(); schedule();
    toast('第 ' + (i + 1) + ' 段：已设为无参考（不继承公共图）');
  }

  function toggleSlots(n, i) {
    var seg = segAt(n, i);
    if (!seg) return;
    var cur = visibleSlots(n, seg, i);
    d.picksVisible[refsVisibleKey(n, i)] = cur < REF_SLOTS ? Math.min(REF_SLOTS, cur + REF_STEP) : REF_STEP;
    forceRender();
  }

  /* ---- 公共参考图（人物 / 场景）在导演台内直接调整：选画布图 / 上传 / 移除 / 换序 / 恢复跟随连线 ---- */
  function onGlobalPick(n, url, nodeId) {
    if (!url) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    var ref = nodeId ? NODE_REF + nodeId : nodeRefOfUrl(url);
    var arr = ensureSharedArr(n);
    var at = arr.indexOf(ref);
    if (at >= 0) arr.splice(at, 1);
    else if (arr.length < REF_SLOTS) {
      arr.push(ref);
      if (ref.indexOf(NODE_REF) === 0 && ensureCanvasLink(ref.slice(NODE_REF.length), n.id)) {
        toast('已关联并自动连线到画布');
      }
    } else { toast('公共参考图已满 ' + REF_SLOTS + ' 张，先移除一张', true); return; }
    saveSoon(); forceRender(); schedule();
  }
  function rmGlobalRef(n, k) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    var arr = ensureSharedArr(n);
    if (k >= 0 && k < arr.length) arr.splice(k, 1);
    saveSoon(); forceRender(); schedule();
  }
  function moveGlobalRef(n, k, dir) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
    var arr = ensureSharedArr(n);
    var j = k + (dir < 0 ? -1 : 1);
    if (k < 0 || k >= arr.length || j < 0 || j >= arr.length) return;
    var tmp = arr[k]; arr[k] = arr[j]; arr[j] = tmp;
    saveSoon(); forceRender(); schedule();
  }
  function uploadGlobalRefs(n, files) {
    files = Array.prototype.slice.call(files || []);
    if (!files.length) return Promise.resolve();
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return Promise.resolve(); }
    var arr = ensureSharedArr(n);
    if (arr.length >= REF_SLOTS) { toast('公共参考图已满 ' + REF_SLOTS + ' 张，先移除一张再传', true); return Promise.resolve(); }
    var idx = 'gimg';
    var bytesTotal = files.reduce(function (sum, f) {
      return sum + Math.max(1, Number(f && f.size) || 1);
    }, 0);
    var bytesDone = 0;
    var u = { nodeId: String(n.id), idx: idx, total: files.length, done: 0, pct: 0,
      current: '', busy: true, failed: [] };
    d.uploads[uploadKey(n, idx)] = u;
    forceRender();
    revealUploadState(n, idx);
    var added = 0;
    var chain = Promise.resolve();
    files.forEach(function (f) {
      chain = chain.then(function () {
        u.current = (f && f.name) || 'image.png';
        paintUpload(n, idx);
        var base = bytesDone;
        if (arr.length >= REF_SLOTS) {
          u.failed.push({ name: u.current, error: '公共参考图已满 ' + REF_SLOTS + ' 张', file: f, slot: -1 });
          bytesDone += Math.max(1, Number(f && f.size) || 1);
          u.done += 1;
          u.pct = Math.round(bytesDone / bytesTotal * 100);
          paintUpload(n, idx);
          return;
        }
        return postUploadFile(f, function (loaded, total) {
          var frac = total > 0 ? loaded / total : 0;
          u.pct = Math.min(99, Math.round(
            (base + frac * Math.max(1, Number(f && f.size) || 1)) / bytesTotal * 100));
          paintUpload(n, idx);
        }).then(function (file) {
          if (file.kind && file.kind !== 'image') throw new Error('素材类型不匹配：公共参考图只收图片');
          arr.push(String(file.url || ''));
          added += 1;
          saveSoon();
        }).catch(function (e) {
          u.failed.push({ name: (f && f.name) || 'image.png', error: errMsg(e), file: f, slot: -1 });
        }).then(function () {
          bytesDone += Math.max(1, Number(f && f.size) || 1);
          u.done += 1;
          u.pct = Math.round(bytesDone / bytesTotal * 100);
          paintUpload(n, idx);
        });
      });
    });
    return chain.then(function () {
      u.busy = false; u.current = ''; u.pct = 100;
      if (!u.failed.length) delete d.uploads[uploadKey(n, idx)];
      if (added) {
        saveSoon(); schedule();
        toast('已加入 ' + added + ' 张公共参考图' + (u.failed.length ? ('；' + u.failed.length + ' 张失败，可点重试') : ''), !!u.failed.length);
      } else if (u.failed.length) {
        toast('公共参考图上传失败：' + u.failed[0].error, true);
      }
      forceRender();
      if (u.failed.length) revealUploadState(n, idx);
    });
  }

  /* ---- 公共参考视频 / 音频：选画布节点引用 / 上传 / 移除 / 换序 / 恢复跟随连线 ---- */
  function gmLabel(kind) { return kind === 'video' ? '公共参考视频' : '公共参考音频'; }
  function onGlobalMediaPick(n, kind, nodeId) {
    if (!nodeId) return;
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改公共素材', true); return; }
    var ref = NODE_REF + nodeId;
    var arr = ensureSharedMediaArr(n, kind);
    var f = sharedMediaField(kind);
    var at = arr.indexOf(ref);
    if (at >= 0) {
      arr.splice(at, 1);
      if (!arr.length) n['_empty_' + f] = true;
    } else if (arr.length < MEDIA_SLOTS) {
      arr.push(ref);
      delete n['_empty_' + f];
      if (ensureCanvasLink(nodeId, n.id)) {
        toast('已关联并自动连线到画布');
      }
    } else { toast(gmLabel(kind) + '已满 ' + MEDIA_SLOTS + ' 条，先移除一条', true); return; }
    saveSoon(); forceRender(); schedule();
  }
  function rmGlobalMedia(n, kind, k) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改公共素材', true); return; }
    var arr = ensureSharedMediaArr(n, kind);
    var f = sharedMediaField(kind);
    if (k >= 0 && k < arr.length) arr.splice(k, 1);   /* 只删引用，不删源节点/源文件 */
    if (!arr.length) n['_empty_' + f] = true;
    saveSoon(); forceRender(); schedule();
  }
  function moveGlobalMedia(n, kind, k, dir) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改公共素材', true); return; }
    var arr = ensureSharedMediaArr(n, kind);
    var j = k + (dir < 0 ? -1 : 1);
    if (k < 0 || k >= arr.length || j < 0 || j >= arr.length) return;
    var tmp = arr[k]; arr[k] = arr[j]; arr[j] = tmp;
    saveSoon(); forceRender(); schedule();
  }
  function uploadGlobalMedia(n, kind, files) {
    files = Array.prototype.slice.call(files || []);
    if (!files.length) return Promise.resolve();
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改公共素材', true); return Promise.resolve(); }
    var arr = ensureSharedMediaArr(n, kind);
    if (arr.length >= MEDIA_SLOTS) { toast(gmLabel(kind) + '已满 ' + MEDIA_SLOTS + ' 条，先移除一条再传', true); return Promise.resolve(); }
    var idx = 'g' + kind;
    var bytesTotal = files.reduce(function (sum, f) {
      return sum + Math.max(1, Number(f && f.size) || 1);
    }, 0);
    var bytesDone = 0;
    var u = { nodeId: String(n.id), idx: idx, total: files.length, done: 0, pct: 0,
      current: '', busy: true, failed: [] };
    d.uploads[uploadKey(n, idx)] = u;
    forceRender();
    revealUploadState(n, idx);
    var added = 0;
    var chain = Promise.resolve();
    files.forEach(function (f) {
      chain = chain.then(function () {
        u.current = (f && f.name) || (kind === 'video' ? 'video.mp4' : 'audio.mp3');
        paintUpload(n, idx);
        var base = bytesDone;
        if (arr.length >= MEDIA_SLOTS) {
          u.failed.push({ name: u.current, error: gmLabel(kind) + '已满 ' + MEDIA_SLOTS + ' 条', file: f, slot: -1 });
          bytesDone += Math.max(1, Number(f && f.size) || 1);
          u.done += 1;
          u.pct = Math.round(bytesDone / bytesTotal * 100);
          paintUpload(n, idx);
          return;
        }
        return postUploadFile(f, function (loaded, total) {
          var frac = total > 0 ? loaded / total : 0;
          u.pct = Math.min(99, Math.round(
            (base + frac * Math.max(1, Number(f && f.size) || 1)) / bytesTotal * 100));
          paintUpload(n, idx);
        }).then(function (file) {
          if (file.kind && file.kind !== kind) {
            throw new Error('素材类型不匹配：' + gmLabel(kind) + '只收' + (kind === 'video' ? '视频' : '音频'));
          }
          arr.push(String(file.url || ''));   /* 上传存 URL 本身，不误转节点引用 */
          added += 1;
          saveSoon();
        }).catch(function (e) {
          u.failed.push({ name: (f && f.name) || (kind === 'video' ? 'video.mp4' : 'audio.mp3'),
            error: errMsg(e), file: f, slot: -1 });
        }).then(function () {
          bytesDone += Math.max(1, Number(f && f.size) || 1);
          u.done += 1;
          u.pct = Math.round(bytesDone / bytesTotal * 100);
          paintUpload(n, idx);
        });
      });
    });
    return chain.then(function () {
      u.busy = false; u.current = ''; u.pct = 100;
      if (!u.failed.length) delete d.uploads[uploadKey(n, idx)];
      if (added) {
        saveSoon(); schedule();
        toast('已加入 ' + added + ' 条' + gmLabel(kind) + (u.failed.length ? ('；' + u.failed.length + ' 条失败，可点重试') : ''), !!u.failed.length);
      } else if (u.failed.length) {
        toast(gmLabel(kind) + '上传失败：' + u.failed[0].error, true);
      }
      forceRender();
      if (u.failed.length) revealUploadState(n, idx);
    });
  }

  /* 参考图上传：逐个串行（槽位顺序稳定），段卡上显示进度/状态；
     失败的留 File + 目标槽，点「重试失败项」原样重传，不用重新选文件。 */
  function uploadRefs(n, i, files, slot) {
    files = Array.prototype.slice.call(files || []);
    var targetSlot = (slot == null || slot === '' || Number(slot) < 0) ? -1 : Number(slot);
    var items = files.map(function (f, k) {
      return { file: f, slot: k === 0 ? targetSlot : -1 };
    });
    return runUploadRefs(n, i, items);
  }
  function runUploadRefs(n, i, items) {
    var seg = segAt(n, i);
    if (!items.length || !seg) return Promise.resolve();
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return Promise.resolve(); }
    var arr = ensureCustom(n, seg);
    var bytesTotal = items.reduce(function (sum, it) {
      return sum + Math.max(1, Number(it.file && it.file.size) || 1);
    }, 0);
    var bytesDone = 0;
    var u = { nodeId: String(n.id), idx: i, total: items.length, done: 0, pct: 0,
      current: '', busy: true, failed: [] };
    d.uploads[uploadKey(n, i)] = u;
    forceRender();
    revealUploadState(n, i);
    var added = 0, reused = 0;
    var chain = Promise.resolve();
    items.forEach(function (it) {
      chain = chain.then(function () {
        var f = it.file;
        u.current = f.name || 'image.png';
        paintUpload(n, i);
        var base = bytesDone;
        return postUploadFile(f, function (loaded, total) {
          var frac = total > 0 ? loaded / total : 0;
          u.pct = Math.min(99, Math.round(
            (base + frac * Math.max(1, Number(f.size) || 1)) / bytesTotal * 100));
          paintUpload(n, i);
        }).then(function (file) {
          if (file.kind && file.kind !== 'image') throw new Error('素材类型不匹配：参考图槽只收图片');
          /* 本地上传的图不是画布节点 → 存上传 URL 本身，不因同素材对上某节点就变成引用 */
          var url = String(file.url || '');
          var slot = it.slot;
          if (slot >= 0 && slot < arr.length) {
            arr[slot] = url;
          } else if (arr.length < REF_SLOTS) {
            arr.push(url);
          } else {
            throw new Error('参考图已满 ' + REF_SLOTS + ' 张，先移除一张再传（不自动截断）');
          }
          added += 1;
          if (file.reused) reused += 1;
        }).catch(function (e) {
          u.failed.push({ name: f.name || 'image.png', error: errMsg(e),
            file: f, slot: it.slot });
        }).then(function () {
          bytesDone += Math.max(1, Number(f.size) || 1);
          u.done += 1;
          u.pct = Math.round(bytesDone / bytesTotal * 100);
          paintUpload(n, i);
        });
      });
    });
    return chain.then(function () {
      u.busy = false; u.current = ''; u.pct = 100;
      if (!u.failed.length) delete d.uploads[uploadKey(n, i)];
      if (added) {
        seg._custom = true;
        seg.refMode = 'custom';
        d.picker = -1; d.pickSlot = -1;
        saveSoon(); schedule();
        toast('已加入 ' + added + ' 张参考图' +
          (reused ? ('（其中 ' + reused + ' 张同内容素材已复用已有文件）') : '') +
          (u.failed.length ? ('；' + u.failed.length + ' 个失败，可在段卡点重试') : ''),
          !!u.failed.length);
      } else if (u.failed.length) {
        toast('上传失败：' + u.failed[0].error + '（可在段卡点重试）', true);
      }
      forceRender();
      if (u.failed.length) revealUploadState(n, i);
    });
  }
  /* 失败重试/忽略（参考图段卡、公共素材与 BGM 区共用入口） */
  function retryUpload(n, upIdx) {
    var u = uploadEntry(n, upIdx);
    if (!u || u.busy || !u.failed.length) return;
    var failed = u.failed.slice();
    delete d.uploads[uploadKey(n, upIdx)];
    var key = String(upIdx);
    if (key === 'bgm') { uploadBgm(n, failed[0].file); return; }
    if (key === 'gimg') { uploadGlobalRefs(n, failed.map(function (f) { return f.file; })); return; }
    if (key === 'gvideo') { uploadGlobalMedia(n, 'video', failed.map(function (f) { return f.file; })); return; }
    if (key === 'gaudio') { uploadGlobalMedia(n, 'audio', failed.map(function (f) { return f.file; })); return; }
    runUploadRefs(n, Number(upIdx), failed.map(function (f) {
      return { file: f.file, slot: f.slot };
    }));
  }
  function dismissUpload(n, upIdx) {
    delete d.uploads[uploadKey(n, upIdx)];
    forceRender();
  }

  /* ---- 时间轴直接操控：衔接切换 / 拖拽调切点 / 拖拽换序 / 播放头切分 / 时长直改 ---- */

  function resetSegRuntime(s) {
    s.status = 'pending'; s.stale = false; s.produced = null;
    s.videoFile = ''; s.taskId = ''; s.error = ''; s.history = [];
    s.ai_qc = undefined; s.gen_elapsed_s = undefined;
    return s;
  }

  function toggleAnchor(n, i) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改衔接', true); return; }
    var seg = segAt(n, i);
    if (!seg || i <= 0 || seg.editLocked) return;
    /* 支持「部分衔接 / 部分不衔接」：原本总开关关着时点某处衔接，自动打开总开关并只
       开启这一处（其余段保持独立硬切），不用被迫全片都衔接。 */
    if (n.continuityEnabled === false) {
      n.continuityEnabled = true;
      segsOf(n).forEach(function (s, k) { if (k > 0 && s && !s.editLocked) s.anchor = (k === i); });
    } else {
      seg.anchor = seg.anchor === false ? true : false;
    }
    n._draftCuts = true;
    saveSoon(); forceRender(); schedule();
    toast('镜' + (seg.shotLabel || (i + 1)) + '：' + (seg.anchor ? '已设为衔接上段（部分衔接生效）' : '已设为独立硬切（不衔接上段）'));
  }

  /* ---- 放大编辑提示词弹窗（可编辑 + 实时引用映射 + AI 工具条） ---- */
  function openPromptModal(n, idxAttr) {
    var isG = String(idxAttr) === 'global';
    var seg = isG ? null : segAt(n, Number(idxAttr));
    if (!isG && !seg) return;
    var active = isActiveStatus(n.jobStatus) || !!(seg && seg.editLocked);
    function writable() {
      return !active && !isActiveStatus(n.jobStatus) && (isG ||
        (segAt(n, Number(idxAttr)) === seg && !seg.editLocked));
    }
    var curText = isG ? String(h3Prompt(n) || '') : String(seg.prompt == null ? '' : seg.prompt);
    var old = document.getElementById('lfdPromptModal');
    if (old) old.remove();
    var mask = document.createElement('div');
    mask.id = 'lfdPromptModal';
    mask.className = 'lfd-pmodal-mask';
    var title = isG ? (String(n.name || '长视频') + ' · 统一提示词（放大编辑）')
      : ('镜' + esc(seg.shotLabel || seg.index || (Number(idxAttr) + 1)) + ' · 本段提示词（放大编辑）');
    mask.innerHTML =
      '<div class="lfd-pmodal-card">' +
        '<div class="lfd-pmodal-head">' +
          '<b>' + esc(title) + '</b>' +
          '<span class="lfd-pmodal-cnt" data-pm-cnt>' + curText.length + ' 字</span>' +
          '<span class="lfd-sp"></span>' +
          '<button type="button" class="lfd-mini-btn lfd-ai-agent" data-pm-agent>💬 问 AI 助手</button>' +
          '<button type="button" class="lfd-x" data-pm-close title="关闭 (Esc)">×</button>' +
        '</div>' +
        '<div class="lfd-pmodal-refs" data-pm-refs>' + refMapHtml(n, seg, curText, String(idxAttr)) + '</div>' +
        '<textarea class="lfd-pmodal-ta" data-pm-ta spellcheck="false" placeholder="输入提示词，点击上方引用胶囊可插入 <Picture N> / <Video N> / <Audio N>…"' +
          (active ? ' readonly' : '') + '>' + esc(curText) + '</textarea>' +
        '<div class="lfd-pmodal-foot">' +
          '<span class="lfd-tok-hint">点击上方「公共 / 本段」引用胶囊可直接插入标签 · Ctrl+Enter 保存关闭</span>' +
          '<span class="lfd-sp"></span>' +
          '<button type="button" class="lfd-btn" data-pm-close>取消</button>' +
          '<button type="button" class="lfd-btn primary" data-pm-apply' + (active ? ' disabled' : '') + '>应用并关闭</button>' +
        '</div>' +
      '</div>';
    var host = document.getElementById('lfdDirector') || document.body;
    host.appendChild(mask);
    var ta = mask.querySelector('[data-pm-ta]');
    var cntEl = mask.querySelector('[data-pm-cnt]');
    var refsEl = mask.querySelector('[data-pm-refs]');
    var syncMeta = function () {
      var val = ta ? ta.value : '';
      if (cntEl) cntEl.textContent = val.length + ' 字';
      if (refsEl) refsEl.innerHTML = refMapHtml(n, seg, val, String(idxAttr));
    };
    var applyAndClose = function () {
      if (!writable()) { toast('分镜状态已变化，未覆盖当前稿，请重新打开编辑', true); return; }
      if (ta) {
        var val = ta.value;
        if (isG) {
          n.prompt = val;
        } else {
          seg.prompt = val;
          seg._promptTouched = true;
          n._draftCuts = true;
        }
        saveSoon(); draftChanged(n.id); forceRender(); schedule();
      }
      mask.remove();
    };
    if (ta) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.addEventListener('input', syncMeta);
      ta.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); mask.remove(); }
        else if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); applyAndClose(); }
      });
    }
    mask.addEventListener('click', function (ev) {
      if (ev.target === mask) { mask.remove(); return; }
      if (ev.target.closest('[data-pm-close]')) { mask.remove(); return; }
      if (ev.target.closest('[data-pm-apply]')) { applyAndClose(); return; }
      if (ev.target.closest('[data-pm-agent]')) {
        if (writable() && ta) {
          if (isG) n.prompt = ta.value;
          else { seg.prompt = ta.value; seg._promptTouched = true; }
        }
        mask.remove();
        askCanvasAgent(n, idxAttr);
        return;
      }
      var chip = ev.target.closest('[data-lfd-ux="refhit"]');
      if (chip && ta && !active) {
        ev.stopPropagation();
        var knd = chip.getAttribute('data-kind') || 'picture';
        var num = Number(chip.getAttribute('data-num'));
        var tag = knd === 'audio' ? '<Audio ' + num + '>' : (knd === 'video' ? '<Video ' + num + '>' : '<Picture ' + num + '>');
        var s0 = ta.selectionStart || 0, e0 = ta.selectionEnd || 0;
        ta.value = ta.value.slice(0, s0) + tag + ta.value.slice(e0);
        ta.selectionStart = ta.selectionEnd = s0 + tag.length;
        ta.focus();
        syncMeta();
      }
    });
  }

  /* ---- 与画布全局 AI 助手联动（带着本段/统一词与实际引用关系） ---- */
  /* 补镜仅回填一个镜头的文字。轮询可替换段对象，采用前重新核对版本与选中段。 */
  function openShotBridge(n, i) {
    var U = ux(), segs = segsOf(n), seg = segs[i];
    if (!seg || !U || !U.openShotBridge) { toast('补镜组件未就绪，请刷新页面', true); return; }
    if (seg.editLocked === true) { toast('该分镜已锁定：可预览、复制，不可替换提示词', true); return; }
    var id = n.id, sid = segIdOf(seg), canvas = directorStoreKey();
    function stamp(node) {
      return JSON.stringify([fillRequestSig(node, i), [i - 1, i, i + 1].map(function (j) {
        var s = segAt(node, j);
        return s && [s.segmentId, s.start, s.end, s.prompt, s.dialogue, s.videoFile, s.anchor];
      })]);
    }
    var version = stamp(n);
    function fresh() {
      var live = nodeById(id);
      return live && canvas === directorStoreKey() && String(d.openNode) === String(id) &&
        d.sel === i && !isActiveStatus(live.jobStatus) && !aiFillBusy(live) &&
        segIdOf(segAt(live, i)) === sid && !segAt(live, i).editLocked && stamp(live) === version;
    }
    function edge(s) {
      return s && { text: String(s.prompt || ''), url: outUrl(s.videoFile),
        hard: n.continuityEnabled === false || s.anchor === false };
    }
    U.openShotBridge({
      index: i, seconds: segDur(seg), aspect: n.aspectRatio || '16:9', pick: selectedAiModel(n),
      prev: edge(segs[i - 1]), next: edge(segs[i + 1]), now: String(seg.prompt || ''),
      touched: !!seg._promptTouched,
      common: String(h3Prompt(n) || ''), dialogue: String(seg.dialogue || ''),
      hard: n.continuityEnabled === false || seg.anchor === false, multi: isMulti(n), fresh: fresh,
      apply: function (text) {
        var ta = targetTextarea(String(i));
        if (!ta || !fresh()) return false;
        U.pushUndo(String(id) + ':' + i, { bridgeId: sid, text: ta.value, touched: !!seg._promptTouched });
        ta.value = text;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        forceRender();
        toast('已更新本段提示词，可点撤销。未提交视频生成。');
        return true;
      }
    });
  }

  function askCanvasAgent(n, idxAttr) {
    var isG = String(idxAttr) === 'global';
    var seg = isG ? null : segAt(n, Number(idxAttr));
    var curText = isG ? String(h3Prompt(n) || '') : String((seg && seg.prompt) || '');
    var entries = refMapEntries(n, seg);
    var refSummary = entries.map(function (e) { return e.token + '=' + e.name + '(' + e.source + ')'; }).join('，');
    var promptMsg = (isG ? '帮我优化长视频「' + (n.name || '长视频') + '」的统一提示词'
      : '帮我优化长视频「' + (n.name || '长视频') + '」第 ' + ((seg && seg.index) || (Number(idxAttr) + 1)) + ' 段的提示词') +
      (refSummary ? '\n可用素材引用：' + refSummary : '') +
      (curText ? '\n当前提示词：' + curText : '\n当前提示词为空，请帮我写一段适合视频生成的镜头提示词。');
    var panel = document.getElementById('caPanel') || document.querySelector('.ca-panel');
    var fab = document.getElementById('caFab') || document.querySelector('.ca-fab');
    if (panel && panel.hidden && fab) { try { fab.click(); } catch (e) { } }
    else if (!panel && fab) { try { fab.click(); } catch (e) { } }
    setTimeout(function () {
      var p2 = document.getElementById('caPanel') || document.querySelector('.ca-panel');
      if (p2) {
        p2.hidden = false;
        p2.style.zIndex = '580';
        var inp = p2.querySelector('textarea, input[type="text"]');
        if (inp) {
          inp.value = promptMsg;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.focus();
          toast('已带入当前镜头与引用关系到 AI 助手');
          return;
        }
      }
      toast('请先在画布右下角打开 AI 助手面板', true);
    }, 80);
  }

  /* ---- 公共参考音频快捷试听 ---- */
  var _refAud = null;
  function toggleRefAudio(url) {
    if (!url) return;
    if (_refAud && d._audUrl === url && !_refAud.paused) {
      try { _refAud.pause(); } catch (e) { }
      d._audUrl = '';
      forceRender();
      return;
    }
    if (_refAud) { try { _refAud.pause(); } catch (e) { } }
    _refAud = new Audio(url);
    d._audUrl = url;
    _refAud.addEventListener('ended', function () { d._audUrl = ''; forceRender(); });
    _refAud.addEventListener('error', function () { d._audUrl = ''; toast('音频试听失败', true); forceRender(); });
    var p = _refAud.play();
    if (p && p.catch) p.catch(function () { d._audUrl = ''; forceRender(); });
    forceRender();
  }

  /* ---- 连播时间轴播放头轻量同步（不重建 DOM，零卡顿） ---- */
  function syncPlaybarHead(n, absSec, activeIdx) {
    if (!d._drag && !(ux() && ux().audioPlaying && ux().audioPlaying())) setPlayhead(n, absSec, false);
    var pb = document.querySelector('#lfdDirector [data-lfd-playbar]');
    if (!pb) return;
    var track = pb.querySelector('.lfd-pb-track');
    var total = track ? Number(track.getAttribute('data-total')) : 0;
    if (!(total > 0)) return;
    var pct = Math.max(0, Math.min(100, (absSec / total) * 100));
    var head = pb.querySelector('[data-lfd-pb-head]');
    if (head) head.style.left = pct.toFixed(3) + '%';
    var tc = pb.querySelector('[data-lfd-pb-tc]');
    if (tc) tc.textContent = fmt2(absSec) + 's / ' + fmt2(total) + 's';
    if (activeIdx >= 0) {
      var segs = segsOf(n);
      var curEl = pb.querySelector('[data-lfd-pb-cur]');
      if (curEl && segs[activeIdx]) {
        curEl.textContent = '第 ' + (activeIdx + 1) + '/' + segs.length + ' 段 · ' + segLabelOf(segs[activeIdx], activeIdx);
      }
      pb.querySelectorAll('.lfd-pb-seg').forEach(function (el) {
        var on = Number(el.getAttribute('data-idx')) === activeIdx;
        if (el.classList.contains('active') !== on) el.classList.toggle('active', on);
      });
    }
  }

  function reorderSegment(n, fromIdx, toIdx) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再调顺序', true); return; }
    var segs = Array.isArray(n.segments) ? n.segments.slice() : [];
    if (fromIdx < 0 || toIdx < 0 || fromIdx >= segs.length || toIdx >= segs.length || fromIdx === toIdx) return;
    var lo = Math.min(fromIdx, toIdx), hi = Math.max(fromIdx, toIdx);
    for (var ck = lo; ck <= hi; ck++) {
      if (segs[ck] && segs[ck].editLocked === true) {
        toast('不能跨越或移动已锁定的分镜（' + segLabelOf(segs[ck], ck) + '），先解锁再重排', true);
        return;
      }
    }
    var oldBounds = segs.map(function (s) { return [Number(s.start), Number(s.end)]; });
    var moved = segs.splice(fromIdx, 1)[0];
    segs.splice(toIdx, 0, moved);
    var cur = 0;
    segs.forEach(function (s, k) {
      var dur = Math.max(0.5, segDur(s));
      var a = r3(cur), b = r3(cur + dur);
      cur = b;
      var same = oldBounds[k] && Math.abs(oldBounds[k][0] - a) < 1e-3 && Math.abs(oldBounds[k][1] - b) < 1e-3 && k === segs.indexOf(s);
      s.start = a; s.end = b; s.duration = r3(b - a);
      if (k === 0) s.anchor = false;
      else if (typeof s.anchor !== 'boolean') s.anchor = true;
      if (!same) resetSegRuntime(s);
    });
    n.segments = segs;
    renumber(n);
    d.sel = toIdx; d.picker = -1; d.pickSlot = -1;
    saveSoon(); forceRender(); schedule();
    toast('已调整位置：素材组 ' + (fromIdx + 1) + ' → 第 ' + (toIdx + 1) + ' 位');
  }

  function commitSeamDrag(n, leftIdx, newCut) {
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var L = segs[leftIdx], R = segs[leftIdx + 1];
    if (!L || !R) return;
    if (L.editLocked === true || R.editLocked === true) {
      toast('相邻分镜已锁定，不能拖动该切点', true);
      forceRender();
      return;
    }
    var cut = r3(newCut);
    if (Math.abs(cut - Number(L.end)) < 1e-3) return;
    L.end = cut; L.duration = r3(cut - Number(L.start));
    R.start = cut; R.duration = r3(Number(R.end) - cut);
    resetSegRuntime(L); resetSegRuntime(R);
    renumber(n);
    saveSoon(); forceRender(); schedule();
    toast('切点已调至 ' + fmt2(cut) + 's（左 ' + fmt2(L.duration) + 's · 右 ' + fmt2(R.duration) + 's）');
  }

  function setSegmentDuration(n, idx, rawSec) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，不能改时长', true); return; }
    var segs = Array.isArray(n.segments) ? n.segments : [];
    var seg = segs[idx];
    if (!seg) return;
    if (seg.editLocked === true) { toast('该分镜已锁定，不能修改时长', true); forceRender(); return; }
    if (isMulti(n) && segs.slice(idx + 1).some(function (s) { return s && s.editLocked === true; })) {
      toast('后续存在已锁定分镜，调整本段时长会改变其边界，已阻止', true);
      forceRender();
      return;
    }
    var recMax = recMaxSeconds(n);
    var maxSeg = recMax > 0 ? (Math.max(Number(n.targetSeconds || 12), recMax) + 0.5) : Infinity;
    if (Number.isFinite(maxSeg) && Number(rawSec) > maxSeg) {
      toast('单段上限 ' + fmt1(maxSeg) + 's：已按上限收，超出的部分请拆成下一段衔接', true);
    }
    var want = r3(Math.max(1.0, Math.min(maxSeg, Number(rawSec) || segDur(seg))));
    var curDur = segDur(seg);
    if (Math.abs(want - curDur) < 0.02) return;
    if (isMulti(n)) {
      /* 多参模式：调整本段时长后，后续段整体顺移（更新总时长），体验与导演台一致 */
      var delta = r3(want - curDur);
      seg.end = r3(Number(seg.start) + want);
      seg.duration = want;
      resetSegRuntime(seg);
      for (var k = idx + 1; k < segs.length; k++) {
        segs[k].start = r3(Number(segs[k].start) + delta);
        segs[k].end = r3(Number(segs[k].end) + delta);
        resetSegRuntime(segs[k]);
      }
      n.totalSeconds = r3(lastEnd(n));
      renumber(n);
      saveSoon(); forceRender(); schedule();
      toast('素材组 ' + (idx + 1) + ' 时长已改为 ' + fmt2(want) + 's（总长 ' + fmt1(n.totalSeconds) + 's）');
      return;
    }
    /* 口型模式（总长锁定音频母带）：向右侧相邻段借还，末段则向左侧借还 */
    if (idx < segs.length - 1) {
      var nxt = segs[idx + 1];
      var newCut = r3(Number(seg.start) + want);
      var nxtDur = r3(Number(nxt.end) - newCut);
      if (nxtDur < 1.0 || (Number.isFinite(maxSeg) && nxtDur > maxSeg)) {
        toast(Number.isFinite(maxSeg)
          ? ('相邻段时长会超出 1.0–' + fmt1(maxSeg) + 's 范围，请直接拖动时间轴黄条微调')
          : '相邻段时长不能小于 1.0s，请直接拖动时间轴黄条微调', true);
        forceRender();
        return;
      }
      commitSeamDrag(n, idx, newCut);
    } else if (idx > 0) {
      var prev = segs[idx - 1];
      var newCutL = r3(Number(seg.end) - want);
      var prevDur = r3(newCutL - Number(prev.start));
      if (prevDur < 1.0 || (Number.isFinite(maxSeg) && prevDur > maxSeg)) {
        toast(Number.isFinite(maxSeg)
          ? ('相邻段时长会超出 1.0–' + fmt1(maxSeg) + 's 范围，请直接拖动时间轴黄条微调')
          : '相邻段时长不能小于 1.0s，请直接拖动时间轴黄条微调', true);
        forceRender();
        return;
      }
      commitSeamDrag(n, idx - 1, newCutL);
    }
  }

  function splitAtPlayhead(n) {
    if (isActiveStatus(n.jobStatus)) { toast('任务进行中，不能切分', true); return; }
    var segs = Array.isArray(n.segments) ? n.segments.slice() : [];
    if (!segs.length) return;
    var ph = r3(Number(d.playhead) || 0);
    var hit = -1;
    for (var i = 0; i < segs.length; i++) {
      if (ph > Number(segs[i].start) + 0.6 && ph < Number(segs[i].end) - 0.6) { hit = i; break; }
    }
    if (hit < 0) {
      doSplitGroup(n, d.sel >= 0 ? d.sel : 0, false);
      return;
    }
    var seg = segs[hit];
    if (seg && seg.editLocked === true) { toast('该分镜已锁定，不能拆分', true); return; }
    var left = Object.assign({}, seg, { end: ph, duration: r3(ph - Number(seg.start)) });
    var right = Object.assign({}, seg, { segmentId: '', shotLabel: '', start: ph, end: Number(seg.end), duration: r3(Number(seg.end) - ph),
      prompt: '', images: null, seed: -1, anchor: true });
    delete right._promptTouched; delete right._custom;
    resetSegRuntime(left); resetSegRuntime(right);
    segs.splice(hit, 1, left, right);
    n.segments = segs;
    renumber(n);
    d.sel = hit + 1; d.picker = -1; d.pickSlot = -1;
    saveSoon(); forceRender(); schedule();
    toast('已在播放头 ' + fmt2(ph) + 's 处切分为两段');
  }

  function moveRefSlot(n, segIdx, fromSlot, toSlot) {
    var seg = segAt(n, segIdx);
    if (!seg || !Array.isArray(seg.images) || isActiveStatus(n.jobStatus)) return;
    if (fromSlot === toSlot || fromSlot < 0 || fromSlot >= seg.images.length) return;
    var target = Math.max(0, Math.min(seg.images.length - 1, toSlot));
    var item = seg.images.splice(fromSlot, 1)[0];
    seg.images.splice(target, 0, item);
    seg._custom = true;
    saveSoon(); forceRender(); schedule();
    toast('参考图顺序已调整：图片' + (fromSlot + 1) + ' → 图片' + (target + 1));
  }

  function targetTextarea(idxAttr) {
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden) return null;
    return idxAttr === 'global'
      ? el.querySelector('[data-lfd-global-prompt]')
      : el.querySelector('[data-lfd-prompt][data-idx="' + idxAttr + '"]');
  }

  function insertRefIntoPrompt(n, idxAttr, num, kind) {
    var U = ux();
    var ta = targetTextarea(idxAttr);
    if (!ta || !U) return;
    var tag = kind === 'audio' ? '<Audio ' : (kind === 'video' ? '<Video ' : '<Picture ');
    U.insertTextAt(ta, tag + num + '>');
  }

  function setPlayhead(n, sec, seekAudio) {
    var total = Math.max(0.01, lastEnd(n) || totalOf(n) || 0.01);
    d.playhead = Math.max(0, Math.min(total, r3(sec)));
    var el = document.getElementById('lfdDirector');
    if (el && !el.hidden) {
      var ph = el.querySelector('[data-lfd-playhead]');
      if (ph) ph.style.left = ((d.playhead / total) * 100).toFixed(4) + '%';
      var tc = el.querySelector('[data-lfd-tc]');
      if (tc && ux()) tc.textContent = ux().fmtTimecode(d.playhead) + ' / ' + ux().fmtTimecode(total);
    }
    if (seekAudio && ux() && ux().audioSeek) {
      var au = upstreamAudio(n);
      if (au) ux().audioSeek(au, d.playhead);
    }
  }

  // 松开标尺后再换片，滑动期间不重建播放器或反复加载媒体。
  function seekPreviewAt(n, sec) {
    var segs = segsOf(n);
    var i = segs.findIndex(function (seg) { return sec >= seg.start && sec < seg.end; });
    if (i < 0 && segs.length && sec >= lastEnd(n)) i = segs.length - 1;
    if (i < 0) return;
    stopSeamPreview();
    d._autoPlayNext = false;
    d.continuing = false;
    if (i !== d.sel || d.finalPlay) selectSegment(n.id, i);
    setPlayhead(n, sec, false);
    var video = mainVideo();
    if (!video) return;
    video.pause();
    var seek = function () {
      if (mainVideo() !== video || d.sel !== i || Math.abs(d.playhead - sec) > .01) return;
      video.currentTime = Math.min(video.duration || Infinity, Math.max(0, sec - Number(segs[i].start)));
    };
    if (video.readyState) seek();
    else video.addEventListener('loadedmetadata', seek, { once: true });
  }

  function applyZoomFast(n, z, fit) {
    d.zoom = Math.max(1, Math.min(6, Math.round(Number(z || 1) * 10) / 10));
    var el = document.getElementById('lfdDirector');
    if (!el || el.hidden) return;
    var stage = el.querySelector('.lfd-tl-stage');
    d.trackFit = !!fit;
    if (stage) stage.parentElement.classList.toggle('wb-fit', d.trackFit);
    var fitBtn = el.querySelector('[data-lfd="zoom-fit"]');
    if (fitBtn) fitBtn.setAttribute('aria-pressed', String(d.trackFit));
    var ruler = el.querySelector('.lfd-ruler');
    var zIn = el.querySelector('[data-lfd-zoom]');
    var zVal = el.querySelector('[data-lfd-zoom-val]');
    if (zIn) zIn.value = d.zoom.toFixed(1);
    if (zVal) zVal.textContent = d.zoom.toFixed(1) + '×';
    if (stage) {
      stage.style.width = (d.zoom * 100).toFixed(1) + '%';
      if (ruler) ruler.innerHTML = rulerHtml(Number(stage.dataset.total || totalOf(n) || 1), stage.clientWidth || (1220 * d.zoom));
    }
  }

  function applyTemplatePrompt(n, idxAttr) {
    var U = ux();
    var ta = targetTextarea(idxAttr);
    if (!ta || !U) return;
    var cur = String(ta.value || '').trim();
    var write = function () {
      U.pushUndo(String(n.id) + ':' + idxAttr, ta.value || '');
      ta.value = U.SIX_SECTION;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      forceRender();
      toast('已插入 H3 六段式模板（可点「撤销」回退）');
    };
    if (!cur) { write(); return; }
    if (window.__dlg && window.__dlg.confirm) {
      window.__dlg.confirm({ title: '替换为六段式模板', message: '当前提示词已有内容，确认替换为六段式骨架？（可撤销）', confirmText: '替换' })
        .then(function (ok) { if (ok) write(); });
    } else if (window.confirm('当前提示词已有内容，确认替换为六段式骨架？')) {
      write();
    }
  }

  function syncPromptLive(n, ta, idxAttr) {
    var U = ux();
    var wrap = ta && ta.closest ? ta.closest('.lfd-token-wrap') : null;
    var pool = idxAttr === 'global' ? globalRefPool(n) : segRefPool(n, segAt(n, Number(idxAttr)));
    var back = wrap && wrap.querySelector('.lfd-token-back');
    if (back) {
      back.innerHTML = tokenizedHtml(ta.value, pool.images.length);
      back.scrollTop = ta.scrollTop;
    }
    var rb = document.querySelector('#lfdDirector [data-lfd-refbar="' + idxAttr + '"]');
    if (rb && U) {
      var html = U.refBarHtml(ta.value, pool, idxAttr);
      rb.innerHTML = html;
      rb.hidden = !html;
    }
    if (U && wrap) {
      requestAnimationFrame(function () { U.syncPromptChips(wrap, pool); });
      U.syncMention(ta, pool);
    }
    if (idxAttr !== 'global') {
      var wb = U && U.workbench;
      var review = document.querySelector('#lfdDirector [data-wb-review="' + idxAttr + '"]');
      if (wb && review) review.innerHTML = wb.reviewHtml(ta.value, pool.images.length, esc);
      var clipName = document.querySelector('#lfdDirector [data-lfd-clip="' + idxAttr + '"] .lfd-clip-name');
      if (clipName) {
        var snip = String(ta.value || '').trim().replace(/\s+/g, ' ');
        clipName.textContent = snip ? snip.slice(0, 32) : ('素材组 ' + (Number(idxAttr) + 1));
      }
    }
  }

  /* ---- 交互：事件里接住段块/按钮 ---- */

  function toggleThumbPlay(th) {
    var v = th.querySelector('video');
    if (v) { try { v.pause(); } catch (e) { } v.remove(); return; }
    var src = th.getAttribute('data-lfd-play');
    if (!src) return;
    document.querySelectorAll('.lfd-thumb video').forEach(function (o) { try { o.pause(); } catch (e) { } });
    var el = document.createElement('video');
    el.src = src; el.playsInline = true;
    th.appendChild(el);
    var p = el.play();
    if (p && p.catch) p.catch(function () { });
  }

  function handleAct(actEl, ev, n) {
    var act = actEl.getAttribute('data-lfd');
    var idx = idxFromEl(actEl);
    var pos = idx >= 0 ? idx : d.sel;
    if (!n) return;
    if (act === 'toggle') {
      if (lf() && lf().setExpanded) { lf().setExpanded(n, !n.expanded); return; }
      n.expanded = !n.expanded;
      saveSoon(); schedule();
      return;
    }
    if (act === 'collapse') {
      if (lf() && lf().setExpanded) { lf().setExpanded(n, false); return; }
      n.expanded = false; saveSoon(); schedule(); return;
    }
    if (act === 'toggle-lock') {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      var lSeg = segAt(n, pos);
      if (!lSeg || isActiveStatus(n.jobStatus)) return;
      var lSid = segIdOf(lSeg);
      var nextLocked = !(lSeg.editLocked === true);
      if (!nextLocked) {
        var ask = (window.__dialog && window.__dialog.confirm)
          ? window.__dialog.confirm('解锁分镜', '确定解锁 ' + segLabelOf(lSeg, pos) + '？解锁后可修改提示词或重新生成。')
          : Promise.resolve(window.confirm('确定解锁 ' + segLabelOf(lSeg, pos) + '？'));
        ask.then(function (ok) { if (ok) runLockToggle(n, [lSid], false); });
      } else {
        runLockToggle(n, [lSid], true);
      }
      return;
    }
    if (act === 'lock-selected') {
      var pickIds = checkedIdxs(n).map(function (k) { return segIdOf(segAt(n, k)); }).filter(Boolean);
      if (pickIds.length) runLockToggle(n, pickIds, true);
      return;
    }
    if (act === 'fill-empty-video' || act === 'fill-gap-next') {
      var rg = window.__lfdRange;
      if (!rg || !rg.selectIntentIdxs) return;
      var intent = act === 'fill-empty-video' ? 'empty_video' : 'gap_to_next';
      var idxs = rg.selectIntentIdxs(segsOf(n), intent, d.sel);
      if (!idxs.length) {
        toast(intent === 'empty_video' ? '当前没有未锁定的待生成空片' : '当前选中段不是可补空片，未扩大范围', true);
        return;
      }
      askScope(n, idxs, { merge: false });
      return;
    }
    if (act === 'copy-shot') {
      var srcSeg = segAt(n, pos);
      if (!srcSeg || isActiveStatus(n.jobStatus)) return;
      var listC = segsOf(n).slice();
      var startC = listC.length ? Number(listC[listC.length - 1].end) || 0 : 0;
      var durC = segDur(srcSeg);
      listC.push({
        index: listC.length + 1,
        segmentId: (lf() && lf().newSegId) ? lf().newSegId() : ('seg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
        shotLabel: String(listC.length + 1),
        start: r3(startC), end: r3(startC + durC), duration: r3(durC),
        prompt: String(srcSeg.prompt || ''),
        dialogue: srcSeg.dialogue || '',
        images: Array.isArray(srcSeg.images) ? srcSeg.images.slice() : null,
        seed: srcSeg.seed != null ? srcSeg.seed : -1,
        refMode: srcSeg.refMode || 'inherit',
        seamNote: srcSeg.seamNote || '',
        anchor: listC.length > 0,
        editLocked: false,
        status: 'pending', stale: false, produced: null, videoFile: '', taskId: '', error: '', history: []
      });
      n.segments = listC;
      n.totalSeconds = r3(startC + durC);
      renumber(n);
      d.sel = listC.length - 1;
      saveSoon(); forceRender(); schedule();
      toast('已复制创作材料为新镜（未锁定，不含原成片与历史）');
      return;
    }
    if (act === 'run-selected') { doRunSelected(n); return; }
    if (act === 'review-scope') {
      var curPlan = d.scopeConfirm;
      if (curPlan && curPlan.nodeId === String(n.id) && !curPlan.pending) {
        var addDeps = curPlan.result && (curPlan.result.missing_dependencies || []).length;
        reviewScope(n, Object.assign({}, curPlan.scope, { include_dependencies: !!addDeps || curPlan.scope.include_dependencies }));
      }
      return;
    }
    if (act === 'confirm-scope') { confirmScopeNow(n); return; }
    if (act === 'cancel-scope') { d.scopeConfirm = null; d.depConfirm = null; forceRender(); return; }
    if (act === 'confirm-deps') { confirmDepsNow(n); return; }
    if (act === 'retry-failed') { doRunFailed(n); return; }
    if (act === 'filter') {
      d.filter = String(actEl.getAttribute('data-filter') || 'all');
      refreshLeft();
      return;
    }
    if (act === 'clear-checks') { d.checked[String(n.id)] = {}; refreshLeft(); return; }
    if (act === 'noref-refs') { toNoRef(n, pos); return; }
    if (act === 'toggle-common') { toggleCommon(n); return; }
    if (act === 'rtab') {
      var tab = actEl.getAttribute('data-tab');
      d.common[String(n.id)] = (tab === 'common');
      var tabPanel = actEl.closest('.lfd-wb-right');
      if (tabPanel) tabPanel.scrollTop = 0;
      forceRender();
      return;
    }
    if (act === 'prompt-modal') {
      openPromptModal(n, actEl.getAttribute('data-idx') || 'global');
      return;
    }
    if (act === 'shot-bridge') {
      if (commonOpen(n)) {
        d.common[String(n.id)] = false;
        renderDirector();
        var inspector = actEl.closest('.lfd-wb-right') || document.querySelector('#lfdDirector .lfd-wb-right');
        if (inspector) inspector.scrollTop = 0;
      }
      openShotBridge(n, pos);
      return;
    }
    if (act === 'ask-agent') {
      askCanvasAgent(n, actEl.getAttribute('data-idx') || 'global');
      return;
    }
    if (act === 'aud-preview') {
      toggleRefAudio(actEl.getAttribute('data-url') || '');
      return;
    }
    if (act === 'pb-loop') { d.pbLoop = !d.pbLoop; forceRender(); return; }
    if (act === 'pb-stop') {
      d.continuing = false; d.finalPlay = null;
      var mv = mainVideo();
      if (mv) { try { mv.pause(); } catch (e) { } }
      forceRender();
      return;
    }
    if (act === 'pb-jump') {
      var jIdx = Number(actEl.getAttribute('data-idx'));
      var segsJ = segsOf(n);
      if (jIdx < 0 || jIdx >= segsJ.length) return;
      if (d.finalPlay && String(d.finalPlay.nodeId) === String(n.id)) {
        var mv2 = mainVideo();
        if (mv2) {
          try { mv2.currentTime = Math.max(0, Number(segsJ[jIdx].start) || 0); mv2.play(); } catch (e) { }
          syncPlaybarHead(n, Number(segsJ[jIdx].start) || 0, jIdx);
        }
        return;
      }
      if (!segsJ[jIdx].videoFile) { toast('第 ' + (jIdx + 1) + ' 段还没有成片', true); return; }
      d.continuing = true;
      d._autoPlayNext = true;
      selectSegment(n.id, jIdx);
      return;
    }
    if (act === 'toggle-more') {
      d.moreOpen = !d.moreOpen;
      if (!d.moreOpen) stopSeamPreview();
      forceRender();
      return;
    }
    if (act === 'seam-play') {
      var spP = ensureSeamConfigured();
      if (!spP) return;
      var sMode = String(actEl.getAttribute('data-mode') || '');
      var sIdx = (d.sel >= 0 && d.sel < segsOf(n).length) ? d.sel : 0;
      var hostEl = document.querySelector('#lfdDirector [data-lfd-seam-host]');
      if (hostEl && spP.attachToHost) spP.attachToHost(hostEl);
      spP.startSession(seamCtxOf(n, sIdx), sMode, spP.getWindowSec());
      return;
    }
    if (act === 'seam-stop') {
      stopSeamPreview();
      return;
    }
    if (act === 'seam-win') {
      var spW = ensureSeamConfigured();
      if (!spW) return;
      var wVal = Number(actEl.getAttribute('data-win') || 2);
      var wasOn = spW.isSessionActive && spW.isSessionActive();
      var prevMode = wasOn ? spW.getSessionState().mode : '';
      spW.setWindowSec(wVal);
      var loopBox = actEl.closest ? actEl.closest('[data-lfd-seam-loop]') : null;
      if (loopBox) {
        loopBox.querySelectorAll('[data-lfd="seam-win"]').forEach(function (b) {
          b.classList.toggle('on', Number(b.getAttribute('data-win')) === wVal);
        });
      }
      if (wasOn && prevMode) {
        var wIdx = (d.sel >= 0 && d.sel < segsOf(n).length) ? d.sel : 0;
        spW.startSession(seamCtxOf(n, wIdx), prevMode, wVal);
      } else if (loopBox) {
        var wIdx2 = (d.sel >= 0 && d.sel < segsOf(n).length) ? d.sel : 0;
        var wCtx = seamCtxOf(n, wIdx2);
        var wAvail = spW.availabilityOf(wCtx.segs, wIdx2, { urlOf: wCtx.urlOf });
        var parts = [];
        if (wAvail.entry.enabled) {
          var pe = spW.buildPlan(wCtx.segs, wIdx2, 'entry', wVal, { urlOf: wCtx.urlOf });
          if (pe.ok) parts.push('入点 ' + spW.planSummary(pe.clips));
        }
        if (wAvail.exit.enabled) {
          var px = spW.buildPlan(wCtx.segs, wIdx2, 'exit', wVal, { urlOf: wCtx.urlOf });
          if (px.ok) parts.push('出点 ' + spW.planSummary(px.clips));
        }
        var msgEl = loopBox.querySelector('[data-lfd-seam-msg]');
        if (msgEl && parts.length) {
          var txt = parts.join(' ｜ ');
          msgEl.setAttribute('data-default', txt);
          msgEl.textContent = txt;
        }
      }
      return;
    }
    if (act === 'toggle-vers') { d.versOpen = !d.versOpen; forceRender(); return; }
    if (act === 'toggle-left') {
      var pL = document.querySelector('#lfdDirector .lfd-panel');
      if (!pL) return;
      if (window.innerWidth <= 760) {
        var openL = !pL.classList.contains('show-left');
        pL.classList.toggle('show-left', openL);
        if (openL) pL.classList.remove('show-right');
        return;
      }
      pL.classList.toggle('left-collapsed');
      return;
    }
    if (act === 'toggle-focus') {
      var pF = document.querySelector('#lfdDirector .lfd-panel');
      if (pF) {
        var onF = pF.classList.toggle('is-focus');
        pF.classList.remove('show-left', 'show-right');
        actEl.classList.toggle('on', onF);
      }
      return;
    }
    if (act === 'copy-seg-err') {
      var curSeg = segsOf(n)[d.sel >= 0 ? d.sel : 0];
      var errTxt = curSeg && curSeg.error ? String(curSeg.error) : '';
      if (errTxt && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(errTxt).then(function () { toast('已复制完整报错'); }).catch(function () {});
      }
      return;
    }
    if (act === 'toggle-right') {
      var pR = document.querySelector('#lfdDirector .lfd-panel');
      if (!pR) return;
      if (window.innerWidth > 1050) {
        /* 宽屏：右栏直接收起/展开（不碰 common / show-right，不销毁主视频） */
        pR.classList.toggle('right-collapsed');
        return;
      }
      var willShow = !pR.classList.contains('show-right');
      pR.classList.toggle('show-right', willShow);
      if (willShow) pR.classList.remove('show-left');
      return;
    }
    if (act === 'toggle-cuts') {
      d.cutsOpen = !d.cutsOpen;
      var box = actEl.closest('.lfd-stage-tl').querySelector('.wb-cut-panel');
      box.hidden = !d.cutsOpen;
      actEl.setAttribute('aria-expanded', String(d.cutsOpen));
      return;
    }
    if (act === 'frame-back' || act === 'frame-next') { jogFrame(act === 'frame-back' ? -1 : 1); return; }
    if (act === 'play-seg') { playCurrent(n, false); return; }
    if (act === 'play-all') { playCurrent(n, true); return; }
    if (act === 'prev-seg') { selectSegment(n.id, Math.max(0, d.sel - 1)); return; }
    if (act === 'next-seg') { selectSegment(n.id, Math.min(segsOf(n).length - 1, d.sel + 1)); return; }
    if (act === 'fullscreen') {
      var fbox = document.querySelector('#lfdDirector .lfd-preview') || mainVideo();
      if (fbox && fbox.requestFullscreen) { try { fbox.requestFullscreen(); } catch (e5) { } }
      else toast('当前环境不支持全屏', true);
      return;
    }
    if (act === 'director' || act === 'drawer') {
      openDirector(n.id, d.sel >= 0 ? d.sel : 0);
      return;
    }
    if (act === 'close-director' || act === 'close-drawer') { closeDirector(); return; }
    if (act === 'prompt-fold') {
      var pk = actEl.getAttribute('data-pkey') || '';
      if (!d.promptOpen) d.promptOpen = {};
      if (d.promptOpen[pk]) delete d.promptOpen[pk]; else d.promptOpen[pk] = true;
      forceRender();
      return;
    }
    if (act === 'apply-tpl') {
      if (isActiveStatus(n.jobStatus)) return;
      var l0 = lf();
      var rid0 = String(n.recipeId || recOf(n).id || (isMulti(n) ? 'h3-multiref' : 'h3-song'));
      var tpls0 = l0 && typeof l0.templatesFor === 'function' ? l0.templatesFor(rid0, sharedImgs(n).length) : [];
      var hit0 = tpls0[Number(actEl.getAttribute('data-tpl'))];
      if (!hit0 || !hit0.prompt) return;
      var hx = h3();
      if (hx && hx.setPromptOf) hx.setPromptOf(n, hit0.prompt); else n.prompt = hit0.prompt;
      saveSoon(); forceRender();
      toast('已套用「' + hit0.label + '」提示词模板');
      return;
    }
    if (act === 'paste-open') {
      d.pasteOpen = !d.pasteOpen;
      if (d.pasteOpen && !commonOpen(n)) toggleCommon(n);
      forceRender();
      return;
    }
    if (act === 'paste-apply') { applyPastedScript(n); return; }
    if (act === 'plan') { doPlan(n); return; }
    if (act === 'restory') { doRestory(n); return; }
    if (act === 'restory-apply') {
      try {
        if (ux() && ux().compose) ux().compose.apply(n, d);
        else applyRestory(n);
      } catch (e) { toast(errMsg(e), true); }
      return;
    }
    if (act === 'restory-cancel') { d.restory = null; renderModal(); forceRender(); return; }
    if (act === 'restory-rollback') { rollbackRestory(n); return; }
    if (act === 'lora-toggle') {
      d.loraOpen = !d.loraOpen;
      forceRender();
      return;
    }
    if (act === 'ai-prompts') { aiFillSegs(n, { onlyEmpty: true }); return; }
    if (act === 'apply-cuts') { doPlan(n); return; }
    if (act === 'merge') { doMerge(n); return; }
    if (act === 'merge-keep') { d.mergeConfirm = null; doMerge(n, true); return; }
    if (act === 'merge-rerun') { d.mergeConfirm = null; doRerun(n, pos, false); return; }
    if (act === 'merge-cancel') { d.mergeConfirm = null; forceRender(); return; }
    if (act === 'upload-retry') { retryUpload(n, actEl.getAttribute('data-up-idx')); return; }
    if (act === 'upload-dismiss') { dismissUpload(n, actEl.getAttribute('data-up-idx')); return; }
    if (act === 'ai-qc') { doAiQc(n, pos); return; }
    if (act === 'ai-qc-copy') { copyAiQcSuggestion(n, pos); return; }
    if (act === 'top-more') {
      d.topMoreOpen = !d.topMoreOpen;
      if (d.topMoreOpen) ensureAiModels().then(function () { if (d.topMoreOpen) forceRender(); });
      forceRender();
      return;
    }
    if (act === 'preflight') { doPreflight(n, true); return; }
    if (act === 'preflight-close') { if (d.pf) d.pf.open = false; forceRender(); return; }
    if (act === 'pause') { doPause(n); return; }
    if (act === 'resume') { doResume(n); return; }
    if (act === 'export') { doExport(n, actEl.getAttribute('data-fmt')); return; }
    if (act === 'goto-seg') { selectSegment(n.id, pos); return; }
    if (act === 'post-bgm-clear') {
      updatePost(n, function (post) { post.bgm = null; });
      toast('BGM 已清除（合并时不加配乐）');
      return;
    }
    if (act === 'run') { runPrimary(n); return; }
    if (act === 'rerun-all') { doRerunAll(n); return; }
    if (act === 'cancel') { doCancel(n); return; }
    if (act === 'save') { doSave(n); return; }
    if (act === 'seg-run' || act === 'rerun') { doRerun(n, pos, false); return; }
    if (act === 'rerun-cascade') { doRerun(n, pos, true); return; }
    if (act === 'use-ver') {
      var segV = segAt(n, pos);
      var fileV = actEl.getAttribute('data-file') || '';
      var lv = lf();
      if (!segV || !fileV || isActiveStatus(n.jobStatus)) return;
      if (lv && typeof lv.switchSegVersion === 'function') {
        lv.switchSegVersion(n, segV, fileV).then(function (changed) {
          closeVerCmp();
          if (changed) {
            stopSeamPreview();
            toast('已选用这一版：本段成片已切换，整片请点「只合并成片」重新合并');
          }
          forceRender();
        }).catch(function () { /* 错误已弹提示 */ });
      }
      return;
    }
    if (act === 'ver-peek') { openVerCmp(n, segAt(n, pos), [actEl.getAttribute('data-url') || '']); return; }
    if (act === 'ver-compare') {
      var segC = segAt(n, pos);
      if (segC) openVerCmp(n, segC, verChecksOf(n, segC));
      return;
    }
    if (act === 'vercmp-play') { playVerCmp(); return; }
    if (act === 'vercmp-close') { closeVerCmp(); return; }
    if (act === 'single-mode') { d.single = !d.single; forceRender(); return; }
    if (act === 'common-toggle') { toggleCommon(n); return; }
    if (act === 'g-pick-open') { d.gpick = !d.gpick; forceRender(); return; }
    if (act === 'g-pick') { onGlobalPick(n, actEl.getAttribute('data-url') || '', actEl.getAttribute('data-node-id') || ''); return; }
    if (act === 'g-rm') { rmGlobalRef(n, Number(actEl.getAttribute('data-k'))); return; }
    if (act === 'g-move') {
      moveGlobalRef(n, Number(actEl.getAttribute('data-k')), Number(actEl.getAttribute('data-dir')));
      return;
    }
    if (act === 'g-restore') {
      if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改参考图', true); return; }
      delete n.sharedImages;
      d.gpick = false;
      saveSoon(); forceRender(); schedule();
      toast('公共参考图已恢复跟随画布连线');
      return;
    }
    if (act === 'gm-pick-open') {
      var gk = actEl.getAttribute('data-kind') || '';
      d.gmpick = d.gmpick === gk ? '' : gk;
      forceRender(); return;
    }
    if (act === 'gm-pick') {
      onGlobalMediaPick(n, actEl.getAttribute('data-kind') || '', actEl.getAttribute('data-node-id') || '');
      return;
    }
    if (act === 'gm-rm') {
      rmGlobalMedia(n, actEl.getAttribute('data-kind') || '', Number(actEl.getAttribute('data-k')));
      return;
    }
    if (act === 'gm-move') {
      moveGlobalMedia(n, actEl.getAttribute('data-kind') || '',
        Number(actEl.getAttribute('data-k')), Number(actEl.getAttribute('data-dir')));
      return;
    }
    if (act === 'gm-restore') {
      if (isActiveStatus(n.jobStatus)) { toast('任务进行中，先取消或等完成再改公共素材', true); return; }
      var rk = actEl.getAttribute('data-kind') || '';
      var rf = sharedMediaField(rk);
      delete n[rf];
      delete n['_empty_' + rf];
      d.gmpick = '';
      saveSoon(); forceRender(); schedule();
      toast(gmLabel(rk) + '已恢复跟随画布连线');
      return;
    }
    if (act === 'ins-gmedia') {
      insertRefIntoPrompt(n, 'global', Number(actEl.getAttribute('data-k')) + 1,
        actEl.getAttribute('data-kind') || 'video');
      return;
    }
    if (act === 'ins-gmedia-seg') {
      insertRefIntoPrompt(n, String(pos), Number(actEl.getAttribute('data-k')) + 1,
        actEl.getAttribute('data-kind') || 'video');
      return;
    }
    if (act === 'prev-group') { selectSegment(n.id, Math.max(0, d.sel - 1)); return; }
    if (act === 'next-group') { selectSegment(n.id, Math.min((n.segments || []).length - 1, d.sel + 1)); return; }
    if (act === 'add-group') { if (!segsOf(n).length) doAppendShot(n); else doSplitGroup(n, pos, false); return; }
    if (act === 'append-shot') { doAppendShot(n); return; }
    if (act === 'dup-group') { doSplitGroup(n, pos, true); return; }
    if (act === 'del-group') { doDeleteGroup(n, pos); return; }
    if (act === 'move-left') { reorderSegment(n, pos, pos - 1); return; }
    if (act === 'move-right') { reorderSegment(n, pos, pos + 1); return; }
    if (act === 'split-playhead') { splitAtPlayhead(n); return; }
    if (act === 'zoom-fit') { applyZoomFast(n, 1, !d.trackFit); scrollSelIntoView(n); return; }
    if (act === 'audio-toggle') {
      var U = ux();
      var au = upstreamAudio(n);
      if (!U || !au) return;
      var on = U.audioToggle(au, d.playhead,
        function (cur) { setPlayhead(n, cur, false); },
        function () { actEl.textContent = '▶ 试听'; actEl.classList.remove('on'); });
      actEl.textContent = on ? '⏸ 暂停' : '▶ 试听';
      actEl.classList.toggle('on', on);
      return;
    }
    if (act === 'ins-ref') {
      var idxAttr = actEl.getAttribute('data-idx');
      var k = Number(actEl.getAttribute('data-k'));
      insertRefIntoPrompt(n, idxAttr, k + 1, 'picture');
      return;
    }
    if (act === 'tpl-prompt') { applyTemplatePrompt(n, actEl.getAttribute('data-idx')); return; }
    if (act === 'undo-prompt') {
      var idxA = actEl.getAttribute('data-idx');
      var prev = ux() && ux().popUndo(String(n.id) + ':' + idxA);
      var ta = targetTextarea(idxA);
      if (prev != null && ta) {
        var old = prev.bridgeId ? segAt(n, Number(idxA)) : null;
        if (prev.bridgeId && segIdOf(old) !== prev.bridgeId) { toast('镜头已换位，未覆盖当前段', true); return; }
        ta.value = old ? prev.text : prev;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        if (old) old._promptTouched = prev.touched;
        forceRender();
        toast('已撤销上次改写');
      }
      return;
    }
    if (act === 'pick-start') { openPicker(n, pos, -1); return; }
    if (act === 'slot-pick') {
      if (ev && ev.shiftKey && actEl.classList.contains('has-img')) {
        insertRefIntoPrompt(n, String(pos), Number(actEl.getAttribute('data-slot')) + 1, 'picture');
        return;
      }
      openPicker(n, pos, actEl.getAttribute('data-slot'));
      return;
    }
    if (act === 'close-picker') { d.picker = -1; d.pickSlot = -1; forceRender(); return; }
    if (act === 'pick-img') { onPickImg(n, pos, actEl.getAttribute('data-url') || '', actEl.getAttribute('data-node-id') || ''); return; }
    if (act === 'more-slots') { toggleSlots(n, pos); return; }
    if (act === 'rm-ref') { rmRef(n, pos, Number(actEl.getAttribute('data-k'))); return; }
    if (act === 'custom-refs') { toCustom(n, pos); return; }
    if (act === 'up-refs') { restoreFollow(n, pos); return; }
    if (act === 'clear-prompt') {
      var seg = segAt(n, pos);
      if (!seg || isActiveStatus(n.jobStatus)) return;
      if (ux()) ux().pushUndo(String(n.id) + ':' + pos, seg.prompt || '');
      seg.prompt = '';
      seg._promptTouched = true;
      saveSoon(); forceRender();
      draftChanged(n.id);
      return;
    }
  }

  /* ------------------------------------------------------------ 时间轴 60fps 指针拖拽 */

  function stageSecAt(stage, clientX) {
    var r = stage.getBoundingClientRect();
    var total = Math.max(0.01, Number(stage.dataset.total || 0.01));
    var ratio = Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
    return ratio * total;
  }

  function showDragHud(stage, pct, text) {
    var hud = stage && stage.querySelector('.lfd-drag-hud');
    if (!hud) return;
    hud.textContent = text;
    hud.style.left = Math.max(6, Math.min(94, pct)).toFixed(2) + '%';
    hud.hidden = false;
  }
  function hideDragHud(stage) {
    var hud = stage && stage.querySelector('.lfd-drag-hud');
    if (hud) hud.hidden = true;
  }

  function startTimelineDrag(ev) {
    var t = ev.target;
    if (!t || !t.closest || ev.button !== 0) return;
    var stage = t.closest('.lfd-tl-stage');
    if (!stage) return;
    var n = d.openNode ? nodeById(d.openNode) : null;
    if (!isLf(n) || !(n.segments && n.segments.length)) return;
    if (t.closest('[data-lfd-joint]')) return;
    var active = isActiveStatus(n.jobStatus);

    var ruler = t.closest('[data-lfd-ruler], [data-lfd-playhead]');
    if (ruler) {
      ev.preventDefault();
      d._drag = { kind: 'playhead', stage: stage, nodeId: n.id, pointerId: ev.pointerId };
      setPlayhead(n, stageSecAt(stage, ev.clientX), true);
      return;
    }
    var seam = t.closest('[data-lfd-seam]');
    if (seam && !active) {
      ev.preventDefault();
      var li = Number(seam.getAttribute('data-lfd-seam'));
      var segs = n.segments;
      var L = segs[li], R = segs[li + 1];
      if (!L || !R) return;
      var recMaxS = recMaxSeconds(n);
      var maxSeg = recMaxS > 0 ? (Math.max(Number(n.targetSeconds || 12), recMaxS) + 0.5) : Infinity;
      var minCut = Number.isFinite(maxSeg) ? Math.max(Number(L.start) + 1.0, Number(R.end) - maxSeg) : (Number(L.start) + 1.0);
      var maxCut = Number.isFinite(maxSeg) ? Math.min(Number(R.end) - 1.0, Number(L.start) + maxSeg) : (Number(R.end) - 1.0);
      if (minCut >= maxCut) {
        toast(Number.isFinite(maxSeg) ? '相邻两段已达单段上限，先拆段或提高单段上限再拖' : '相邻两段可调空间不足（每段至少 1.0s）', true);
        return;
      }
      d._drag = {
        kind: 'seam', stage: stage, nodeId: n.id, leftIdx: li,
        minCut: minCut, maxCut: maxCut, curCut: Number(L.end),
        seamEl: seam,
        jointEl: stage.querySelector('[data-lfd-joint="' + (li + 1) + '"]'),
        leftClip: stage.querySelector('[data-lfd-clip="' + li + '"]'),
        rightClip: stage.querySelector('[data-lfd-clip="' + (li + 1) + '"]'),
        leftRange: stage.querySelector('[data-lfd-range="' + li + '"]'),
        rightRange: stage.querySelector('[data-lfd-range="' + (li + 1) + '"]')
      };
      seam.classList.add('dragging');
      document.body.classList.add('lfd-dragging-seam');
      return;
    }
    var clip = t.closest('[data-lfd-clip]');
    if (clip && ev.pointerType !== 'touch' && !active && n.segments.length >= 2) {
      d._drag = {
        kind: 'clip-pending', stage: stage, nodeId: n.id,
        fromIdx: Number(clip.getAttribute('data-lfd-clip')),
        toIdx: Number(clip.getAttribute('data-lfd-clip')),
        x0: ev.clientX, y0: ev.clientY, clipEl: clip
      };
    }
  }

  document.addEventListener('pointermove', function (ev) {
    if (d.off || !d._drag) return;
    var dr = d._drag;
    var n = nodeById(dr.nodeId);
    if (!isLf(n)) { d._drag = null; return; }
    var stage = dr.stage;
    var total = Math.max(0.01, Number(stage.dataset.total || 0.01));

    if (dr.kind === 'playhead') {
      setPlayhead(n, stageSecAt(stage, ev.clientX), true);
      return;
    }
    if (dr.kind === 'seam') {
      var raw = stageSecAt(stage, ev.clientX);
      var step = ev.shiftKey ? 0.01 : 0.05;
      var cut = r3(Math.max(dr.minCut, Math.min(dr.maxCut, Math.round(raw / step) * step)));
      dr.curCut = cut;
      var L = n.segments[dr.leftIdx], R = n.segments[dr.leftIdx + 1];
      var pct = (cut / total) * 100;
      var lStartPct = (Number(L.start) / total) * 100;
      var lW = ((cut - Number(L.start)) / total) * 100;
      var rW = ((Number(R.end) - cut) / total) * 100;
      if (dr.seamEl) dr.seamEl.style.left = pct.toFixed(4) + '%';
      if (dr.jointEl) dr.jointEl.style.left = pct.toFixed(4) + '%';
      if (dr.leftClip) { dr.leftClip.style.left = lStartPct.toFixed(4) + '%'; dr.leftClip.style.width = lW.toFixed(4) + '%'; }
      if (dr.rightClip) { dr.rightClip.style.left = pct.toFixed(4) + '%'; dr.rightClip.style.width = rW.toFixed(4) + '%'; }
      if (dr.leftRange) {
        dr.leftRange.style.left = lStartPct.toFixed(4) + '%'; dr.leftRange.style.width = lW.toFixed(4) + '%';
        var ls = dr.leftRange.querySelector('span'); if (ls) ls.textContent = fmt1(L.start) + '–' + fmt1(cut) + 's';
      }
      if (dr.rightRange) {
        dr.rightRange.style.left = pct.toFixed(4) + '%'; dr.rightRange.style.width = rW.toFixed(4) + '%';
        var rs = dr.rightRange.querySelector('span'); if (rs) rs.textContent = fmt1(cut) + '–' + fmt1(R.end) + 's';
      }
      showDragHud(stage, pct, '切点 ' + fmt2(cut) + 's · 左 ' + fmt2(cut - L.start) + 's | 右 ' + fmt2(R.end - cut) + 's');
      return;
    }
    if (dr.kind === 'clip-pending') {
      if (Math.hypot(ev.clientX - dr.x0, ev.clientY - dr.y0) > 6) {
        dr.kind = 'reorder';
        dr.clipEl.classList.add('is-dragging');
        document.body.classList.add('lfd-dragging-reorder');
      } else {
        return;
      }
    }
    if (dr.kind === 'reorder') {
      var sec = stageSecAt(stage, ev.clientX);
      var target = dr.fromIdx;
      for (var i = 0; i < n.segments.length; i++) {
        var s = n.segments[i];
        if (sec >= Number(s.start) && sec <= Number(s.end)) { target = i; break; }
      }
      dr.toIdx = target;
      stage.querySelectorAll('[data-lfd-clip]').forEach(function (c) {
        var ci = Number(c.getAttribute('data-lfd-clip'));
        c.classList.toggle('is-drop-target', ci === target && ci !== dr.fromIdx);
      });
      var pct2 = (sec / total) * 100;
      showDragHud(stage, pct2, target === dr.fromIdx
        ? ('拖动素材组 ' + (dr.fromIdx + 1) + ' 到目标位置')
        : ('移到第 ' + (target + 1) + ' 位（素材组 ' + (dr.fromIdx + 1) + ' → ' + (target + 1) + '）'));
    }
  });

  document.addEventListener('pointerup', function () {
    if (!d._drag) return;
    var dr = d._drag;
    d._drag = null;
    document.body.classList.remove('lfd-dragging-seam', 'lfd-dragging-reorder');
    hideDragHud(dr.stage);
    var n = nodeById(dr.nodeId);
    if (dr.kind === 'playhead' && isLf(n)) {
      seekPreviewAt(n, d.playhead);
      return;
    }
    if (dr.kind === 'seam') {
      if (dr.seamEl) dr.seamEl.classList.remove('dragging');
      if (isLf(n)) commitSeamDrag(n, dr.leftIdx, dr.curCut);
      return;
    }
    if (dr.kind === 'reorder') {
      if (dr.clipEl) dr.clipEl.classList.remove('is-dragging');
      if (dr.stage) dr.stage.querySelectorAll('.is-drop-target').forEach(function (c) { c.classList.remove('is-drop-target'); });
      d._suppressClipClick = Date.now();
      if (isLf(n) && dr.toIdx !== dr.fromIdx) reorderSegment(n, dr.fromIdx, dr.toIdx);
    }
  });

  /* ------------------------------------------------------------ 事件 */

  document.addEventListener('pointerdown', function (ev) {
    if (d.off) return;
    if (ev.target && ev.target.closest && ev.target.closest('[data-lfd-root]')) {
      ev.stopPropagation();
      startTimelineDrag(ev);
    }
  }, true);
  document.addEventListener('dblclick', function (ev) {
    if (d.off) return;
    if (ev.target && ev.target.closest && ev.target.closest('[data-lfd-root]')) ev.stopPropagation();
  }, true);
  document.addEventListener('wheel', function (ev) {
    if (d.off) return;
    if (ev.target && ev.target.closest && ev.target.closest('[data-lfd-root]')) ev.stopPropagation();
  }, true);
  document.addEventListener('keydown', function (ev) {
    if (d.off || document.querySelector('#lfdBridge[open]')) return;
    var t = ev.target;
    var dir = document.getElementById('lfdDirector');
    var open = !!(dir && !dir.hidden);
    var inDir = !!(t && t.closest && t.closest('#lfdDirector'));
    var promptModal = open && dir.querySelector('#lfdPromptModal');
    if (promptModal) {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); promptModal.remove(); }
      return;
    }
    if (inDir || open) ev.stopPropagation();   /* 别让画布快捷键（Delete/撤销/Esc 关面板）动到后面 */
    if (open && ux() && ux().handleMentionKey && ux().handleMentionKey(ev)) return;
    var inForm = !!(t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]'));
    var obscured = document.querySelector('#lfdModal:not([hidden]), #lfdVerCmp:not([hidden]), dialog[open]');
    if (open && !obscured && !ev.isComposing && !inForm && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      if (ev.key === 'f' || ev.key === 'F') {
        ev.preventDefault();
        var pF2 = document.querySelector('#lfdDirector .lfd-panel');
        if (pF2) { pF2.classList.toggle('is-focus'); pF2.classList.remove('show-left', 'show-right'); }
        return;
      }
      if (ev.key === ' ' || ev.code === 'Space') {
        if (t && t.closest && t.closest('button')) return;
        if (loopRunning()) { ev.preventDefault(); stopSeamPreview(); return; }
        var mvSp = mainVideo();
        if (mvSp) {
          ev.preventDefault();
          try { if (mvSp.paused) mvSp.play(); else mvSp.pause(); } catch (eSp) { }
          return;
        }
      }
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        if (mainVideo()) {
          ev.preventDefault();
          jogFrame(ev.key === 'ArrowRight' ? 1 : -1);
          return;
        }
      }
    }
    if (open && ev.key === 'Escape') {
      ev.preventDefault();
      var vcmp = document.getElementById('lfdVerCmp');
      if (vcmp && !vcmp.hidden) { closeVerCmp(); return; }
      var mdl = document.getElementById('lfdModal');
      if (mdl && !mdl.hidden) { closeModalCard(); forceRender(); return; }
      if (d.scopeConfirm || d.depConfirm) {
        d.scopeConfirm = null; d.depConfirm = null; forceRender(); return;
      }
      if (d.picker >= 0) { d.picker = -1; d.pickSlot = -1; forceRender(); return; }
      if (loopRunning()) { stopSeamPreview(); return; }
      if (window.__lfdSimple && window.__lfdSimple.back && window.__lfdSimple.back()) { forceRender(); return; }
      if (exitWorkbenchView(dir)) return;
      closeDirector();
    }
  }, true);

  /* 悬停放大：正文内 P1 胶囊 + 参考图槽 + 引用条 */
  document.addEventListener('mousemove', function (ev) {
    if (d.off || d._drag) return;
    var U = ux();
    if (!U) return;
    var dir = document.getElementById('lfdDirector');
    if (!dir || dir.hidden) return;
    var t = ev.target;
    if (!t || !dir.contains(t)) {
      if (!t || !t.closest || !t.closest('.lfd-mention')) U.hideZoom();
      return;
    }
    if (t.matches && t.matches('[data-lfd-prompt], [data-lfd-global-prompt]')) {
      var hit = U.chipAt(t, ev.clientX, ev.clientY);
      if (hit && hit.kind === 'picture' && hit.url) U.showZoom(hit.url, hit.code, ev.clientX, ev.clientY);
      else U.hideZoom();
      return;
    }
    var zEl = t.closest ? t.closest('[data-zoom-src]') : null;
    if (zEl) {
      U.showZoom(refUrl(zEl.getAttribute('data-zoom-src')), zEl.getAttribute('data-zoom-code') || '', ev.clientX, ev.clientY);
    } else {
      U.hideZoom();
    }
  });

  /* 捕获阶段：基线 nodeLayer 的 click 会 stopPropagation（并且会自行 openPanel），
     分镜条/导演台里的点击必须先在这里接住并截停，否则冒泡到不了 document。 */
  document.addEventListener('click', function (ev) {
    if (d.off) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    /* 新建菜单的长视频类型入口：不截停（让基线 click 分支 addLongformNodeAt 建节点），
       只记下选的是哪种类型，节点出来后 handleMenuNew 打类型标记 + 打开导演台 */
    if (t.closest('.h3-createmenu [data-new="longform"]')) {
      var mb = t.closest('[data-lf-recipe]');
      d._menuNew = true;
      d._menuNewRecipe = mb ? String(mb.getAttribute('data-lf-recipe') || '') : '';
      setTimeout(function () { if (d._menuNew) { d._menuNew = false; d._menuNewRecipe = ''; } }, 800);
      return;
    }
    /* 顶栏「更多」下拉：点外面先收起 */
    if (d.topMoreOpen && !(t.closest && t.closest('.lfd-top-more'))) {
      d.topMoreOpen = false;
      forceRender();
    }
    /* 弹窗遮罩点击 = 关闭当前弹窗（不关导演台） */
    if (t.id === 'lfdModal') { ev.stopPropagation(); closeModalCard(); forceRender(); return; }
    /* 点击遮罩（浮层本体）关闭 */
    if (t.id === 'lfdDirector') { ev.stopPropagation(); closeDirector(); return; }
    var play = t.closest('[data-lfd-play]');
    if (play) { ev.stopPropagation(); toggleThumbPlay(play); return; }

    /* 段间衔接开关（时间轴 S1↔S2） */
    var joint = t.closest('[data-lfd-joint]');
    if (joint) {
      ev.stopPropagation();
      var jn = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(jn)) toggleAnchor(jn, Number(joint.getAttribute('data-lfd-joint')));
      return;
    }

    /* 引用统计条 chip：点击插入，Shift+点击定位 */
    var refHit = t.closest('[data-lfd-ux="refhit"]');
    if (refHit) {
      ev.stopPropagation();
      var rn = d.openNode ? nodeById(d.openNode) : null;
      var rIdx = refHit.getAttribute('data-idx');
      var rKind = refHit.getAttribute('data-kind');
      var rNum = Number(refHit.getAttribute('data-num'));
      if (isLf(rn) && rNum) {
        if (ev.shiftKey && ux()) {
          if (!ux().focusRefInTextarea(targetTextarea(rIdx), rKind, rNum)) toast('正文里找不到这条引用');
        } else {
          insertRefIntoPrompt(rn, rIdx, rNum, rKind);
        }
      }
      return;
    }

    /* AI 提示词动作（扩写 / H3 适配 / 翻译 / 润色） */
    var aiBtn = t.closest('[data-lfd-ai]');
    if (aiBtn) {
      ev.stopPropagation();
      var an = d.openNode ? nodeById(d.openNode) : null;
      var aAct = aiBtn.getAttribute('data-lfd-ai');
      var aIdx = aiBtn.getAttribute('data-idx');
      var ta = targetTextarea(aIdx);
      if (!isLf(an) || !ta || !ux() || aiBtn.disabled) return;
      var aSeg = aIdx === 'global' ? null : segAt(an, Number(aIdx));
      var pool = aIdx === 'global' ? globalRefPool(an) : segRefPool(an, aSeg);
      var aiPick = selectedAiModel(an);
      var origLabel = aiBtn.textContent;
      aiBtn.disabled = true; aiBtn.textContent = '…';
      ux().runAiPrompt({ ta: ta, act: aAct, undoKey: String(an.id) + ':' + aIdx, refs: pool,
        seconds: Math.max(1, Math.round(aSeg && aSeg.duration != null ? aSeg.duration : (an.targetSeconds || 5))),
        aspect: an.aspectRatio || '16:9',
        provider: aiPick.provider || '',
        model: aiPick.model || '',
        fallbackText: aIdx === 'global' ? '' : String(h3Prompt(an) || '') })
        .then(function () { forceRender(); })
        .catch(function (e) { toast('AI 改写失败：' + errMsg(e), true); })
        .then(function () { aiBtn.disabled = false; aiBtn.textContent = origLabel; });
      return;
    }

    if (t.matches && t.matches('[data-lfd-check]')) return;   /* 勾选交给 change，不触发行选中 */
    var actEl = t.closest('[data-lfd]');
    if (actEl && actEl.closest('#lfViewBar')) {
      ev.stopPropagation();
      if (actEl.getAttribute('data-lfd') === 'open-director') {
        var ps0 = parentNodes();
        var target0 = d.openNode || (st() && st().panelId) || '';
        var tn0 = target0 ? nodeById(target0) : null;
        if (!tn0 || !isLf(tn0) || (lf() && lf().isChild && lf().isChild(tn0))) tn0 = ps0[0] || null;
        if (!tn0) { toast('先新建一个长视频节点', true); return; }
        var li0 = d.lastOpen && d.lastOpen[tn0.id] != null ? d.lastOpen[tn0.id] : 0;
        openDirector(tn0.id, li0);
      } else {
        closeDirector();
      }
      return;
    }
    if (actEl) {
      var act = actEl.getAttribute('data-lfd');
      var nodeEl = actEl.closest('.h3-node');
      var s = st();
      var n = nodeEl ? nodeById(nodeEl.dataset.id)
        : (d.openNode ? nodeById(d.openNode) : (s && s.panelId ? nodeById(s.panelId) : null));
      if ((!n || !isLf(n)) && actEl.closest('#lfdModal')) {
        var midN = modalNodeId();
        if (midN) n = nodeById(midN);
      }
      if (!isLf(n)) return;
      if (actEl.closest('[data-lfd-root]')) ev.stopPropagation();
      if (act === 'toggle' || act === 'collapse' || act === 'plan' || act === 'merge' ||
          act === 'run' || act === 'director') {
        ev.preventDefault();
      }
      var fromMore = !!(actEl.closest && actEl.closest('.lfd-more-menu'));
      if (fromMore) d.topMoreOpen = false;
      handleAct(actEl, ev, n);
      if (fromMore) forceRender();
      return;
    }
    var clip = t.closest('[data-lfd-clip]');
    if (clip) {
      ev.stopPropagation();
      if (d._suppressClipClick && Date.now() - d._suppressClipClick < 250) return;
      var cn = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(cn)) {
        selectSegment(cn.id, Number(clip.getAttribute('data-lfd-clip')));
        if (clip.hasAttribute('data-lfd-row') && window.innerWidth <= 760) {
          var listPanel = clip.closest('.lfd-panel');
          if (listPanel) listPanel.classList.remove('show-left');
        }
      }
      return;
    }
    var sb = t.closest('[data-lfd-seg]');
    if (sb) {
      ev.stopPropagation();
      var host = sb.closest('.h3-node');
      if (host) selectSegment(host.dataset.id, Number(sb.getAttribute('data-lfd-seg')));
      return;
    }
    var card = t.closest('[data-lfd-card]');
    if (card && !t.closest('button, textarea, input, select, label, video, a, .lfd-ref, .lfd-pick, .lfd-refs-toggle, .lfd-rb')) {
      var dn = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(dn)) {
        var ci = Number(card.getAttribute('data-lfd-card'));
        if (ci !== d.sel) {
          selectSegment(dn.id, ci);
        }
      }
    }
  }, true);

  document.addEventListener('input', function (ev) {
    if (d.off) return;
    var t = ev.target;
    if (!t || !t.matches) return;
    if (t.matches('[data-lfd-search]')) {
      var sn = d.openNode ? nodeById(d.openNode) : null;
      if (!isLf(sn)) return;
      d.search = String(t.value || '');
      refreshLeft();
      return;
    }
    if (t.matches('[data-lfd-zoom]')) {
      var nz = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(nz)) applyZoomFast(nz, t.value);
      return;
    }
    if (t.matches('[data-lfd-paste-text]')) { d.pasteText = String(t.value || ''); return; }
    if (t.matches('[data-lfd-global-prompt]')) {
      var n = d.openNode ? nodeById(d.openNode) : (st() && st().panelId ? nodeById(st().panelId) : null);
      if (!isLf(n)) return;
      n.prompt = t.value;
      var gc = document.querySelector('#lfdDirector [data-lfd-gcount]');
      if (gc) gc.textContent = String(t.value.length);
      syncPromptLive(n, t, 'global');
      saveSoon();
      schedule();
      draftChanged(n.id);
      return;
    }
    if (t.matches('[data-lfd-prompt]')) {
      var n2 = d.openNode ? nodeById(d.openNode) : null;
      var idx = idxFromEl(t);
      var seg = n2 && isLf(n2) ? segAt(n2, idx) : null;
      if (!seg) return;
      if (seg.editLocked) { t.value = String(seg.prompt || ''); return; }
      seg.prompt = t.value;
      seg._promptTouched = true;
      var cc = document.querySelector('#lfdDirector [data-lfd-count="' + t.getAttribute('data-idx') + '"]');
      if (cc) cc.textContent = String(t.value.length);
      syncPromptLive(n2, t, String(idx));
      saveSoon();
      schedule();
      draftChanged(n2.id);
      return;
    }
    if (t.matches('[data-lfd-post-volume], [data-lfd-post-fade-in], [data-lfd-post-fade-out]')) {
      var np = d.openNode ? nodeById(d.openNode) : null;
      if (!isLf(np) || !postOf(np).bgm) return;
      var pv = Number(t.value);
      if (!isFinite(pv)) return;
      updatePost(np, function (post) {
        if (!post.bgm) return;
        if (t.hasAttribute('data-lfd-post-volume')) post.bgm.volume = pv;
        else if (t.hasAttribute('data-lfd-post-fade-in')) post.bgm.fade_in = pv;
        else post.bgm.fade_out = pv;
      }, false);
      if (t.hasAttribute('data-lfd-post-volume')) {
        var vv = document.querySelector('#lfdDirector [data-lfd-post-volume-val]');
        if (vv) vv.textContent = Math.round(postOf(np).bgm.volume * 100) + '%';
        var prev = document.querySelector('#lfdDirector [data-lfd-post-preview]');
        if (prev) prev.volume = postOf(np).bgm.volume;
      }
      return;
    }
    if (t.matches('[data-lfd-seed]')) {
      var n3 = d.openNode ? nodeById(d.openNode) : null;
      var seg2 = n3 && isLf(n3) ? segAt(n3, idxFromEl(t)) : null;
      if (!seg2) return;
      var raw = String(t.value || '').trim();
      var num = raw === '' ? -1 : Math.round(Number(raw));
      seg2.seed = isFinite(num) && num >= -1 ? num : -1;
      saveSoon();
    }
  });

  /* 底衬 + 缩略图胶囊跟随 textarea 滚动 */
  document.addEventListener('scroll', function (ev) {
    if (d.off) return;
    var t = ev.target;
    if (!t || !t.matches) return;
    if (t.matches('#lfdDirector [data-lfd-prompt], #lfdDirector [data-lfd-global-prompt]')) {
      var wrap = t.closest('.lfd-token-wrap');
      var back = wrap && wrap.querySelector('.lfd-token-back');
      if (back) back.scrollTop = t.scrollTop;
      var n = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(n) && ux() && wrap) {
        var key = wrap.getAttribute('data-lfd-wrap');
        var pool = key === 'global' ? globalRefPool(n) : segRefPool(n, segAt(n, Number(key)));
        ux().syncPromptChips(wrap, pool);
      }
    }
  }, true);

  document.addEventListener('change', function (ev) {
    if (d.off) return;
    var t = ev.target;
    if (!t || !t.matches) return;
    var cur = d.openNode ? nodeById(d.openNode) : (st() && st().panelId ? nodeById(st().panelId) : null);
    if (t.matches('[data-lfd-ai-model]')) {
      ev.stopPropagation();
      var val = String(t.value || '');
      var sep = val.indexOf('/');
      if (sep > 0) {
        var pv = val.slice(0, sep), md = val.slice(sep + 1);
        if (isLf(cur)) { cur.aiProvider = pv; cur.aiModel = md; saveSoon(); }
        var U2 = ux();
        if (U2 && typeof U2.saveAiModel === 'function') U2.saveAiModel(pv, md);
        var optTxt = t.options && t.selectedIndex >= 0 ? t.options[t.selectedIndex].textContent : md;
        toast('已切换 AI 大模型：' + optTxt);
        forceRender();
      }
      return;
    }
    if (t.matches('[data-lfd-ver-check]')) {
      ev.stopPropagation();
      var cnv = d.openNode ? nodeById(d.openNode) : null;
      if (!isLf(cnv)) return;
      var segv = segAt(cnv, d.sel);
      if (!segv) return;
      var ckv = verCheckMap(cnv, segv);
      var vu = t.getAttribute('data-lfd-ver-check') || '';
      if (t.checked) ckv[vu] = 1; else delete ckv[vu];
      var vrow = t.closest ? t.closest('.lfd-ver') : null;
      if (vrow) vrow.classList.toggle('ck', !!t.checked);
      var vbtn = document.querySelector('#lfdDirector [data-lfd="ver-compare"]');
      var vcnt = verChecksOf(cnv, segv).length;
      if (vbtn) { vbtn.disabled = vcnt < 2; vbtn.textContent = '对比所选 (' + vcnt + ')'; }
      return;
    }
    if (t.matches('[data-lfd-check]')) {
      ev.stopPropagation();
      var cnb = d.openNode ? nodeById(d.openNode) : null;
      if (!isLf(cnb)) return;
      var ci = Number(t.getAttribute('data-lfd-check'));
      var seg0 = segsOf(cnb)[ci];
      if (!seg0) return;
      var sid0 = segIdOf(seg0);
      var cm = checkMap(cnb);
      if (t.checked) cm[sid0] = true; else delete cm[sid0];
      refreshLeft();
      return;
    }
    if (t.matches('[data-lfd-pick-node]')) {
      var pv = String(t.value || '');
      if (pv && pv !== d.openNode) openDirector(pv, 0);
      return;
    }
    if (t.matches('[data-lfd-model-std]')) {
      if (!isLf(cur) || isActiveStatus(cur.jobStatus)) return;
      var val = String(t.value || '');
      if (val.indexOf('rec:') === 0) {
        var rid = val.slice(4);
        var lMod = lf();
        var rec = lMod && lMod.recipeOf ? lMod.recipeOf(rid) : {};
        cur.recipeId = rid;
        delete cur.firstWorkflow; delete cur.continuationWorkflow;
        if (rec.target_seconds && !cur.targetSeconds) cur.targetSeconds = Number(rec.target_seconds);
        if (rec.audio_required === false && !cur.totalSeconds) cur.totalSeconds = Number(rec.total_seconds || 20);
        var swappedTpl = false;
        if (lMod && typeof lMod.isBuiltinPrompt === 'function' && lMod.isBuiltinPrompt(h3Prompt(cur))) {
          var tplsMod = typeof lMod.templatesFor === 'function' ? lMod.templatesFor(rid, sharedImgs(cur).length) : [];
          var nextP = (tplsMod[0] && tplsMod[0].prompt) || String(rec.default_prompt || '').trim();
          if (nextP) {
            var hxMod = h3();
            if (hxMod && hxMod.setPromptOf) hxMod.setPromptOf(cur, nextP); else cur.prompt = nextP;
            swappedTpl = true;
          }
        }
        toast('已切换为「' + (rec.menu_label || rec.label || rid) + '」' + (swappedTpl ? '，并同步对应提示词模板' : ''));
      } else if (val.indexOf('wf:') === 0) {
        var wf = val.slice(3);
        cur.firstWorkflow = wf;
        /* 若选中的是 H3 无损或口型主模板，自动匹配对应锚点续写模板，否则按独立段生成 */
        if (wf.indexOf('WF-14') >= 0) cur.continuationWorkflow = 'canvas/WF-16-h3-lipsync-anchor.json'; // hardcode-ok: 配方续写工作流回退映射（服务端 /api/longform/recipes 仍下发完整配方）
        else if (wf.indexOf('WF-13') >= 0) cur.continuationWorkflow = 'canvas/WF-15-h3-anchor-continuation.json'; // hardcode-ok: 配方续写工作流回退映射（同上）
        else if (wf.indexOf('WF-15') >= 0 || wf.indexOf('WF-16') >= 0) cur.continuationWorkflow = wf;
        else cur.continuationWorkflow = '';
        toast('节点统一模型已切换：' + (t.options[t.selectedIndex] ? t.options[t.selectedIndex].text : wf));
      }
      /* 换模型 = 换一套权重：旧 LoRA 不属于新模板，留着会被静默挂上去（与画布节点同口径） */
      if (Array.isArray(cur.loras) && cur.loras.length) {
        delete cur.loras; delete cur.loraName; delete cur.loraStrength;
        toast('模型已切换，已清空额外 LoRA（需要就重新选）');
      }
      cur._recipeTouched = true;
      cur._draftCuts = true;
      saveSoon(); forceRender();
      return;
    }
    if (t.matches('[data-lfd-aspect]')) {
      if (!isLf(cur)) return;
      cur.aspectRatio = String(t.value || '');
      cur._draftCuts = true;
      saveSoon(); forceRender();
      return;
    }
    if (t.matches('[data-lfd-mp]')) {
      if (!isLf(cur)) return;
      var mp = Math.max(0.1, Math.min(4.0, Number(t.value) || 0.7));
      cur.megapixels = Math.round(mp * 10) / 10;
      cur._draftCuts = true;
      saveSoon(); forceRender();
      return;
    }
    if (t.matches('[data-lfd-target]')) {
      if (!isLf(cur)) return;
      var capT = recMaxSeconds(cur);
      var rawT = Number(t.value) || 12;
      var tgt = Math.max(2, capT > 0 ? Math.min(capT, rawT) : rawT);
      cur.targetSeconds = Math.round(tgt * 10) / 10;
      cur._draftCuts = true;
      saveSoon(); forceRender();
      return;
    }
    if (t.matches('[data-lfd-ai-continuity]')) {
      if (!isLf(cur) || isActiveStatus(cur.jobStatus) || cur.continuityEnabled === false) return;
      cur.aiContinuity = !!t.checked;
      saveSoon(); forceRender(); draftChanged(cur.id);
      toast(cur.aiContinuity ? '生成时助手将读取相邻分镜，支持看图时读取上段收尾两帧。每处至多调用一次，可能计费。' : '已切换为本地规则衔接');
      return;
    }
    if (t.matches('[data-lfd-continuity]')) {
      if (!isLf(cur)) return;
      cur.continuityEnabled = !!t.checked;
      cur._draftCuts = true;
      saveSoon(); forceRender();
      toast(cur.continuityEnabled ? '已开启段间衔接引导（可在时间轴接缝逐段确认）' : '已关闭段间衔接（全部分镜将独立生成）');
      return;
    }
    if (t.matches('[data-lfd-aiplan]')) {
      setAiPlan(!!t.checked);
      toast(t.checked ? '已开启：规划分镜后自动 AI 配词' : '已关闭：规划分镜后不自动配词（可随时点「AI 配词」）');
      forceRender();
      return;
    }
    if (t.matches('[data-lfd-anchor]')) {
      if (!isLf(cur)) return;
      toggleAnchor(cur, idxFromEl(t));
      return;
    }
    if (t.matches('[data-lfd-dur]')) {
      if (!isLf(cur)) return;
      setSegmentDuration(cur, idxFromEl(t), t.value);
      return;
    }
    if (t.matches('[data-lfd-cutmode]')) {
      if (!isLf(cur)) return;
      cur.cutMode = (t.value === 'cuts' || t.value === 'script') ? t.value : 'auto';
      if (cur.cutMode === 'cuts' && (!Array.isArray(cur.cutPoints) || !cur.cutPoints.length)) {
        cur.cutPoints = lf() && lf().draftCuts ? lf().draftCuts(cur) : [];
      }
      saveSoon(); forceRender();
      return;
    }
    if (t.matches('[data-lfd-total]')) {
      var nt = d.openNode ? nodeById(d.openNode) : null;
      if (!isLf(nt) || !isMulti(nt)) return;
      var rmax = Number(recOf(nt).total_seconds_max || 120);
      var rmin = Number(recOf(nt).total_seconds_min || 2);
      var tv = Number(t.value);
      if (!isFinite(tv) || tv < rmin || tv > rmax) {
        toast('总时长要在 ' + rmin + '-' + rmax + 's 之间', true);
        forceRender();
        return;
      }
      if (tv === Number(nt.totalSeconds || 0)) return;
      nt.totalSeconds = tv;
      saveSoon();
      if (isActiveStatus(nt.jobStatus)) { forceRender(); return; }
      doPlan(nt);   /* 改总时长后自动按新总时长重排分镜（不烧卡） */
      return;
    }
    if (t.matches('[data-lfd-post-bgm-file]')) {
      var nb = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(nb) && t.files && t.files[0]) uploadBgm(nb, t.files[0]);
      try { t.value = ''; } catch (e) { }
      return;
    }
    if (t.matches('[data-lfd-post-bgm-upstream]')) {
      if (!isLf(cur) || !t.value) return;
      var upUrl = String(t.value);
      updatePost(cur, function (post) {
        var keep = post.bgm || defaultBgm('');
        post.bgm = { file: upUrl, volume: keep.volume, loop: keep.loop,
          fade_in: keep.fade_in, fade_out: keep.fade_out };
      });
      toast('BGM 已选上游音频');
      return;
    }
    if (t.matches('[data-lfd-post-loop]')) {
      if (!isLf(cur) || !postOf(cur).bgm) return;
      var loopOn = !!t.checked;
      updatePost(cur, function (post) { if (post.bgm) post.bgm.loop = loopOn; });
      return;
    }
    if (t.matches('[data-lfd-post-sub-burn]')) {
      if (!isLf(cur)) return;
      var burnOn = !!t.checked;
      updatePost(cur, function (post) { post.subtitle.burn = burnOn; });
      return;
    }
    if (t.matches('[data-lfd-post-sub-style]')) {
      if (!isLf(cur)) return;
      var sty = String(t.value || 'vertical');
      updatePost(cur, function (post) { post.subtitle.style = sty; });
      return;
    }
    if (t.matches('[data-lfd-post-sub-speaker]')) {
      if (!isLf(cur)) return;
      var spkOn = !!t.checked;
      updatePost(cur, function (post) { post.subtitle.speaker_prefix = spkOn; });
      return;
    }
    if (t.matches('[data-lfd-post-audio-policy]')) {
      if (!isLf(cur)) return;
      var pol = String(t.value || 'keep');
      updatePost(cur, function (post) { post.audio_policy = pol; });
      return;
    }
    if (t.matches('[data-lfd-upload]')) {
      var n2 = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(n2)) uploadRefs(n2, idxFromEl(t), t.files, t.getAttribute('data-slot'));
      try { t.value = ''; } catch (e) { }
    }
    if (t.matches('[data-lfd-gapload]')) {
      var ng = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(ng)) uploadGlobalRefs(ng, t.files);
      try { t.value = ''; } catch (e) { }
    }
    if (t.matches('[data-lfd-gmupload]')) {
      var nm = d.openNode ? nodeById(d.openNode) : null;
      if (isLf(nm)) uploadGlobalMedia(nm, t.getAttribute('data-kind') || 'video', t.files);
      try { t.value = ''; } catch (e) { }
    }
  });

  /* 参考图槽拖拽换序 + 拖文件到参考图网格 */
  document.addEventListener('dragstart', function (ev) {
    if (d.off) return;
    var el = ev.target && ev.target.closest ? ev.target.closest('[data-ref-drag]') : null;
    if (!el || !el.classList.contains('has-img')) return;
    var parts = String(el.getAttribute('data-ref-drag') || '').split(':');
    d._dragRef = { segIdx: Number(parts[0]), slot: Number(parts[1]) };
    el.classList.add('lfd-ref-dragging');
    try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', 'lfd-ref'); } catch (e) { }
  }, true);
  document.addEventListener('dragend', function () {
    d._dragRef = null;
    document.querySelectorAll('.lfd-ref-dragging,.lfd-ref-over').forEach(function (x) {
      x.classList.remove('lfd-ref-dragging', 'lfd-ref-over');
    });
  }, true);
  document.addEventListener('dragover', function (ev) {
    if (d.off) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('#lfdDirector')) ev.stopPropagation();
    if (d._dragRef) {
      var refEl = t.closest('[data-ref-drag]');
      if (refEl) {
        ev.preventDefault();
        refEl.classList.add('lfd-ref-over');
      }
      return;
    }
    var zone = t.closest('[data-lfd-drop]');
    if (zone) { ev.preventDefault(); zone.classList.add('lfd-drag'); }
  }, true);
  document.addEventListener('dragleave', function (ev) {
    if (d.off) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    var refEl = t.closest('[data-ref-drag]');
    if (refEl && !refEl.contains(ev.relatedTarget)) refEl.classList.remove('lfd-ref-over');
    var zone = t.closest('[data-lfd-drop]');
    if (zone && !zone.contains(ev.relatedTarget)) zone.classList.remove('lfd-drag');
  }, true);
  document.addEventListener('drop', function (ev) {
    if (d.off) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('#lfdDirector')) ev.stopPropagation();
    var n = d.openNode ? nodeById(d.openNode) : null;
    if (d._dragRef) {
      var refEl = t.closest('[data-ref-drag]');
      var src = d._dragRef;
      d._dragRef = null;
      document.querySelectorAll('.lfd-ref-dragging,.lfd-ref-over').forEach(function (x) {
        x.classList.remove('lfd-ref-dragging', 'lfd-ref-over');
      });
      if (refEl && isLf(n)) {
        ev.preventDefault();
        var parts = String(refEl.getAttribute('data-ref-drag') || '').split(':');
        if (Number(parts[0]) === src.segIdx) moveRefSlot(n, src.segIdx, src.slot, Number(parts[1]));
      }
      return;
    }
    var zone = t.closest('[data-lfd-drop]');
    if (!zone) return;
    ev.preventDefault(); zone.classList.remove('lfd-drag');
    var files = ev.dataTransfer && ev.dataTransfer.files;
    if (!isLf(n) || !files || !files.length) return;
    var dropKind = zone.getAttribute('data-lfd-drop') || '';
    if (dropKind === 'global-img') { uploadGlobalRefs(n, files); return; }
    if (dropKind === 'global-video') { uploadGlobalMedia(n, 'video', files); return; }
    if (dropKind === 'global-audio') { uploadGlobalMedia(n, 'audio', files); return; }
    if (dropKind === 'global-any') {
      var imgs = [], vids = [], auds = [];
      Array.prototype.slice.call(files).forEach(function (f) {
        var tp = String((f && f.type) || '').toLowerCase();
        var nm = String((f && f.name) || '').toLowerCase();
        if (tp.indexOf('video/') === 0 || /\.(mp4|webm|mov|m4v|mkv)$/.test(nm)) vids.push(f);
        else if (tp.indexOf('audio/') === 0 || /\.(mp3|wav|m4a|aac|ogg|flac)$/.test(nm)) auds.push(f);
        else if (tp.indexOf('image/') === 0 || /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(nm)) imgs.push(f);
      });
      if (imgs.length) uploadGlobalRefs(n, imgs);
      if (vids.length) uploadGlobalMedia(n, 'video', vids);
      if (auds.length) uploadGlobalMedia(n, 'audio', auds);
      if (!imgs.length && !vids.length && !auds.length) toast('只支持拖入图片、视频或音频文件', true);
      return;
    }
    var i = Number(zone.getAttribute('data-idx'));
    var slot = Number(zone.getAttribute('data-slot'));
    uploadRefs(n, i, files, isFinite(slot) ? slot : -1);
  }, true);

  /* ---- 普通节点右键菜单 → 一键生成长视频导演节点并自动连线（不改基线，AGENTS §7.2）----
   * h3.html 中本文件排在 canvas-img-context.js 之后，capture 阶段可覆盖图片卡菜单；
   * 视频/音频/提示词卡由基线在冒泡阶段铺菜单，所以同步 + setTimeout(0) 双保险幂等追加。 */
  function fileKindOfNode(m) {
    if (!m || isLf(m)) return '';
    if (m.longformRef && m.longformRef.node_id) return '';
    var t = String(m.type || '').toLowerCase();
    if (t === 'prompt') return 'prompt';
    var url = nodeMediaUrl(m);
    if (url) return kindOfUrl(url);
    if (t === 'voice' || t === 'audio') return 'audio';
    if (t === 'minimax' || t === 'video') return 'video';
    if (t === 'image') return 'image';
    return '';
  }

  function createLongformFromNodes(ids, opts) {
    var cfg = opts || {};
    var x = h3();
    if (!x || typeof x.addLongformNodeAt !== 'function') {
      toast('当前画布不支持新建长视频节点', true); return null;
    }
    var srcNodes = [];
    var seen = {};
    (ids || []).forEach(function (id) {
      id = String(id || '');
      if (!id || seen[id]) return;
      var m = nodeById(id);
      if (!m || !fileKindOfNode(m)) return;
      seen[id] = 1;
      srcNodes.push(m);
    });
    if (!srcNodes.length) { toast('没有可用于长视频的素材节点', true); return null; }

    var imgs = [], vids = [], auds = [], prompts = [];
    srcNodes.forEach(function (m) {
      var k = fileKindOfNode(m);
      if (k === 'image' && nodeMediaUrl(m)) imgs.push(NODE_REF + m.id);
      else if (k === 'video' && nodeMediaUrl(m)) vids.push(NODE_REF + m.id);
      else if (k === 'audio' && nodeMediaUrl(m)) auds.push(NODE_REF + m.id);
      else if (k === 'prompt') {
        var pt = h3Prompt(m).trim();
        if (pt) prompts.push(pt);
      }
    });
    var hasMedia = imgs.length + vids.length + auds.length > 0;
    if (!hasMedia && !prompts.length && !cfg.allowEmpty) {
      toast('所选节点还没有可用素材或提示词，先生成/上传后再转长视频', true);
      return null;
    }

    var anchor = srcNodes[0];
    var baseX = (cfg.at && isFinite(cfg.at.x))
      ? Number(cfg.at.x)
      : ((Number(anchor.x) || 0) + (Number(anchor.cardW || anchor.w) || 332) + 90);
    var baseY = (cfg.at && isFinite(cfg.at.y)) ? Number(cfg.at.y) : (Number(anchor.y) || 0);
    var spot = typeof x.freeSpotAt === 'function'
      ? x.freeSpotAt(baseX, baseY, 332, 320) : { x: baseX, y: baseY };
    var lfNode = x.addLongformNodeAt(spot.x, spot.y);
    if (!lfNode) return null;

    var hasAudioNode = auds.length > 0 || srcNodes.some(function (m) { return fileKindOfNode(m) === 'audio'; });
    var rid = hasAudioNode ? 'h3-lipsync' : 'h3-multiref';
    var rec = (lf() && lf().recipeOf) ? (lf().recipeOf(rid) || {}) : {};
    lfNode.recipeId = rid;
    lfNode.name = lfNode.name || ('长视频 · ' + (rec.menu_label || (hasAudioNode ? '数字人对口型' : '多参生视频')));
    lfNode.targetSeconds = Number(rec.target_seconds || lfNode.targetSeconds || 12);
    if (rec.audio_required === false) lfNode.totalSeconds = Number(lfNode.totalSeconds || rec.total_seconds || 15);
    if (imgs.length) lfNode.sharedImages = imgs.slice(0, REF_SLOTS);
    if (vids.length) lfNode.sharedVideos = vids.slice(0, MEDIA_SLOTS);
    if (auds.length) lfNode.sharedAudios = auds.slice(0, MEDIA_SLOTS);
    if (prompts.length) {
      var joined = prompts.join('\n\n');
      if (x.setPromptOf) x.setPromptOf(lfNode, joined);
      else lfNode.prompt = joined;
    }
    var linked = 0;
    srcNodes.forEach(function (m) {
      if (ensureCanvasLink(m.id, lfNode.id)) linked += 1;
    });
    if (typeof x.render === 'function') x.render();
    if (typeof x.renderWires === 'function') x.renderWires();
    saveSoon();
    openDirector(lfNode.id, 0);
    toast('已新建「' + (hasAudioNode ? '数字人对口型' : '多参生视频') + '」节点' +
      (linked ? ('，已自动连线 ' + linked + ' 条') : ''));
    return lfNode;
  }

  function appendNodeCtxToLongform(nodeEl) {
    if (!nodeEl || !nodeEl.getAttribute) return;
    var ctx = document.querySelector('.h3-ctx:not(.nd-img-sub):not([hidden])');
    if (!ctx || ctx.querySelector('[data-lfd-ctx]')) return;
    var id = nodeEl.getAttribute('data-id') || '';
    var m = id ? nodeById(id) : null;
    if (!fileKindOfNode(m)) return;

    var msel = (window.__msel && typeof window.__msel.selection === 'function')
      ? (window.__msel.selection() || []) : [];
    var group = (msel.length > 1 && msel.indexOf(id) >= 0)
      ? msel.filter(function (xid) { return !!fileKindOfNode(nodeById(xid)); })
      : [id];
    if (!group.length) return;

    var danger = ctx.querySelector('.h3-ctx-item.danger');
    var anchor = danger
      ? (danger.previousElementSibling && danger.previousElementSibling.classList.contains('h3-ctx-sep')
        ? danger.previousElementSibling : danger)
      : null;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'h3-ctx-item';
    b.setAttribute('data-lfd-ctx', '1');
    var label = group.length > 1
      ? ('用所选 ' + group.length + ' 个节点生成长视频…')
      : '用此节点生成长视频…';
    b.title = '新建长视频导演节点，自动关联并连线（音频→数字人对口型，图片/视频→多参生视频）';
    b.innerHTML = '<span>' + esc(label) + '</span>';
    b.addEventListener('click', function () {
      ctx.hidden = true;
      if (window.__nicx && typeof window.__nicx.close === 'function') window.__nicx.close();
      createLongformFromNodes(group);
    });
    if (anchor && anchor.parentNode === ctx) ctx.insertBefore(b, anchor);
    else ctx.appendChild(b);
    if (window.__nicx && typeof window.__nicx.fitMenu === 'function') window.__nicx.fitMenu(ctx);
  }

  document.addEventListener('contextmenu', function (ev) {
    if (d.off) return;
    var t = ev.target;
    var nodeEl = t && t.closest ? t.closest('.h3-node') : null;
    if (!nodeEl || nodeEl.closest('#lfdDirector')) return;
    appendNodeCtxToLongform(nodeEl);
    setTimeout(function () { appendNodeCtxToLongform(nodeEl); }, 0);
  }, true);

  document.addEventListener('lfd:job', function (ev) {
    if (d.off) return;
    var det = ev && ev.detail || {};
    var n = nodeById(det.nodeId);
    if (n && isLf(n)) {
      n._lfdProgress = (det.job && det.job.progress) || null;
      /* 原来这里无条件 d._force = true：轮询每 2 秒一次，导演台整块 innerHTML 就每
         2 秒重建一次 —— 画面闪、滚动条跳、输入框丢焦点、动画全部重启（2026-12-20
         用户：「页面一直闪烁」）。现在只有回填指纹真变了才强制重画。 */
      if (String(n.id) === String(d.openNode)) {
        var fp = jobFp(n);
        if (fp !== d._jobFp) { d._jobFp = fp; d._force = true; }
      }
    }
    schedule();
  });

  /* 配方清单或视频模型目录拉回来了：菜单重建 + 导演台重画 */
  document.addEventListener('lf:recipes', function () {
    if (d.off) return;
    var m = document.querySelector('.h3-createmenu');
    if (m) m.dataset.lfdMenuSig = '';
    var el = document.getElementById('lfdDirector');
    if (el) el.dataset.sig = '';
    schedule();
  });
  document.addEventListener('lfd:models', function () {
    if (d.off) return;
    var el = document.getElementById('lfdDirector');
    if (el && !el.hidden) { el.dataset.sig = ''; schedule(); }
  });

  /* 本段预览播到切点即停；连播模式自动切下一段，缺片停下提示（不跳空段） */
  document.addEventListener('timeupdate', function (ev) {
    if (d.off) return;
    var v = ev.target;
    if (!v || !v.matches || !v.matches('#lfdDirector video[data-lfd-mainvideo]')) return;
    var n = d.openNode ? nodeById(d.openNode) : null;
    if (!isLf(n)) return;
    /* 连播走整片（data-lfd-final）：同一条视频一路播到最后一段终点，不在切点暂停/换元素 */
    if (v.hasAttribute && v.hasAttribute('data-lfd-final')) {
      var fp = d.finalPlay;
      if (!fp || String(fp.nodeId) !== String(n.id)) return;
      var segsF = segsOf(n);
      var fIdx = segsF.findIndex(function (s) { return v.currentTime >= Number(s.start) - 0.05 && v.currentTime < Number(s.end) + 0.05; });
      syncPlaybarHead(n, v.currentTime, fIdx >= 0 ? fIdx : d.sel);
      if (v.currentTime < fp.to - 0.03) return;
      if (d.pbLoop) {
        try { v.currentTime = fp.from; v.play(); } catch (e) { }
        return;
      }
      try { v.pause(); } catch (e) { }
      d.finalPlay = null;
      d.continuing = false;
      toast('已连播到最后一段');
      forceRender();
      return;
    }
    var segs = segsOf(n);
    if (d.sel < 0 || d.sel >= segs.length) return;
    var dur = segDur(segs[d.sel]);
    syncPlaybarHead(n, (Number(segs[d.sel].start) || 0) + Math.min(dur, v.currentTime), d.sel);
    if (!(dur > 0.05) || v.currentTime < dur - 0.03) return;
    try { v.pause(); } catch (e) { }
    if (d.continuing) nextPlay(n);
  }, true);

  /* 引用 / 素材缺失提示：点开当前段定位到编辑器对应区 */
  document.addEventListener('lfd:job', function (ev) {
    if (d.off) return;
    var dn = ev && ev.detail && ev.detail.nodeId;
    if (!d.openNode || String(dn) !== String(d.openNode)) return;
    schedule();
  });

  /* ------------------------------------------------------------ 启动 */

  function boot() {
    if (!window.TingyinDOM || !window.TingyinAPI) return;
    injectMenu();
    var layer = document.getElementById('nodeLayer');
    if (layer) {
      new MutationObserver(function () { schedule(); })
        .observe(layer, { childList: true, subtree: true });
    }
    new MutationObserver(function () { injectMenu(); })
      .observe(document.body, { childList: true });
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (d.off || st()) { clearInterval(timer); syncAll(); }
      else if (tries > 60) clearInterval(timer);
    }, 250);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 探针可读的纯函数 / 入口 */
  d.REF_SLOTS = REF_SLOTS;
  d.parseCuts = parseCuts;
  d.mergeSegments = mergeSegments;
  d.planMergeSegments = planMergeSegments;
  d.outUrl = outUrl;
  d.draftBody = draftBody;
  d.directorSig = directorSig;
  d.promptPreview = promptPreview;
  d.runLabel = runLabel;
  d.tokenizedHtml = tokenizedHtml;
  d.selectSegment = selectSegment;
  d.openDirector = openDirector;
  d.closeDirector = closeDirector;
  d.applyPlan = applyPlan;
  d.segRefs = segRefs;
  d.refUrl = refUrl;
  d.nodeRefOfUrl = nodeRefOfUrl;
  d.runSelected = doRunSelected;
  d.confirmScopeNow = confirmScopeNow;
  d.confirmDepsNow = confirmDepsNow;
  d.listHtml = listHtml;
  d.topHtml = topHtml;
  d.stageHtml = stageHtml;
  d.qualityWarnings = qualityWarnings;
  d.aiQcHtml = aiQcHtml;
  d.aiQcSig = aiQcSig;
  d.fmtElapsed = fmtElapsed;
  d.timingText = timingText;
  d.doAiQc = doAiQc;
  d.pfEstimateSourceText = pfEstimateSourceText;
  d.qualityIdxs = qualityIdxs;
  d.totalOf = totalOf;
  d.gateRun = gateRun;
  d.uploadRefs = uploadRefs;
  d.retryUpload = retryUpload;
  d.rightHtml = rightHtml;
  d.doPreflight = doPreflight;
  d.preflightBody = preflightBody;
  d.preflightHtml = preflightHtml;
  d.seamHtml = seamHtml;
  d.audioPostHtml = audioPostHtml;
  d.normalizePost = normalizePost;
  d.postOf = postOf;
  d.mergeLabel = mergeLabel;
  d.updatePost = updatePost;
  d.doMerge = doMerge;
  d.doPause = doPause;
  d.doResume = doResume;
  d.doExport = doExport;
  d.runPrimary = runPrimary;
  d.openViewBar = ensureViewBar;
  d.refreshLeft = refreshLeft;
  d.isLf = isLf;
  d.isMulti = isMulti;
  d.needsAudio = needsAudio;
  d.typeLabel = typeLabel;
  d.h3Prompt = h3Prompt;
  d.modelSelectHtml = modelSelectHtml;
  d.thumb = thumb;
  d.refName = refName;
  d.refMissing = refMissing;
  d.sharedImgs = sharedImgs;
  d.sharedMediaRefs = sharedMediaRefs;
  d.sharedCustom = sharedCustom;
  d.sharedMediaCustom = sharedMediaCustom;
  d.candidateImages = candidateImages;
  d.candidateMedia = candidateMedia;
  d.onGlobalPick = onGlobalPick;
  d.onGlobalMediaPick = onGlobalMediaPick;
  d.uploadGlobalRefs = uploadGlobalRefs;
  d.uploadGlobalMedia = uploadGlobalMedia;
  d.uploadStateHtml = uploadStateHtml;
  d.ensureCanvasLink = ensureCanvasLink;
  d.segLabelOf = segLabelOf;
  d.segDur = segDur;
  d.statusLabelOf = statusLabelOf;
  d.statusClsOf = statusClsOf;
  d.doneCount = doneCount;
  d.isActiveStatus = isActiveStatus;
  d.isPaused = isPaused;
  d.doPlan = doPlan;
  d.applyRestory = applyRestory;
  d.reorderSegment = reorderSegment;
  d.refsSecHtml = refsSecHtml;
  d.stdBarHtml = stdBarHtml;
  d.moreAiModelHtml = moreAiModelHtml;
  d.ensureAiModels = ensureAiModels;
  d.selectedAiModel = selectedAiModel;
  d.doRerun = doRerun;
  d.saveSoon = saveSoon;
  d.forceRender = forceRender;
  d.schedule = schedule;
  d.paintDirectorLive = paintDirectorLive;
  d.createFromNodes = createLongformFromNodes;
  d.aiFillSegs = aiFillSegs;
  d.openPaste = function (n) {
    if (!n) return;
    d.pasteOpen = true;
    d.common[String(n.id)] = true;
    d._force = true;
    forceRender();
  };
})();
