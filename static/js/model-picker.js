/* 选模型弹窗（应用页与画布节点共用一份实现）
 *
 * 为什么要有它：节点上的模型菜单是「贴着节点」的小面板，能搜索、能按产物收窄，
 * 但一屏只看得下六七条，也没有厂商维度的入口；应用页则连切换模型的入口都没有。
 * 这里提供一张大一点的卡片面板：搜索 + 推荐/热门/最新/全部 + 厂商胶囊 + 双列卡片，
 * 名称、厂商、能力描述、近 7 天调用次数一眼可见。
 *
 * 数据只来自两个现有接口，不新增后端契约：
 *   GET /api/gen/models        目录（与节点菜单、应用库同一份）
 *   GET /api/gen/models/stats  近 N 天调用次数；拿不到就按目录顺序，不编造数字
 *
 * 用法：
 *   ModelPicker.open({ kind: 'image', currentId: 'xxx', onPick: function (model) {} })
 *   onPick 拿到的是目录里的整条模型记录，调用方决定「换页」还是「套到节点」。
 *
 * 可选能力（首页综合台接入时加的，老调用方不传就维持原口径）：
 *   opts.filter  function(row) -> boolean：逐行谓词，调用方自定义收窄（如音乐
 *                标签按关键词挑音频模型）。传了它就拉目录全量、跳过内置 kind
 *                过滤，由谓词裁决——注意是谓词不是「返回收窄后数组」，后者
 *                逐元素调用恒真、等于没过滤（2026-12-23 主页音频串类 P0）。
 *   opts.auto    true 时面板顶部加一张「自动（推荐）」卡，选中回调 onPick(null)，
 *                语义是「清掉锁定、回到调用方的自动选型」。
 *   opts.title   标题里的类别名（如「音乐」）；不传按 kind 推。
 */
(function () {
  'use strict';

  /* '' 必须是空串：标题是「选择」+ 类别 +「模型」，给 '模型' 会叠成「选择模型模型」。 */
  var KIND_LABEL = { image: '图片', video: '视频', audio: '音频', text: '文本', '': '' };
  // 页签是渲染形态，不是「加一条模型就要跟着改」的清单。
  // hardcode-ok: 四个页签只决定这面板怎么排，与目录里有哪些模型无关
  var TABS = [
    { key: 'rec', label: '推荐' },
    { key: 'hot', label: '热门' },
    { key: 'new', label: '最新' },
    { key: 'all', label: '全部' }
  ];

  /* models 按 kind 分键缓存：单槽缓存会让先开的图片目录被视频复用、
     再按 capability 过滤成 0 个（2026-12-23 主页 P1-1）。'' = 全量目录。 */
  var cache = { modelsByKind: {}, stats: null, statsAt: 0, vendors: null, vendorsAt: 0 };
  var CACHE_MS = 60000;

  var state = { open: false, kind: '', tab: 'rec', vendor: '', q: '', canvas: false,
    currentId: '', rows: [], stats: {}, onPick: null, auto: false,
    task: '', ctx: null, rowTasks: {}, availTasks: [] };

  function esc(s) { return window.TingyinDOM.esc(s); }

  /* ------------------------- 任务类型筛选 -------------------------
     文生图 / 图生图（编辑）/ 局部重绘 / 扩图 … 来源只有两处：目录的 ops
     （image.t2i / image.edit / video.flf2v …）与后端 ui-modes 的任务模式
     （TingyinUI2.asset）。这里不按模型名写特例，只做展示顺序与归类；
     不认识的模型落回 ops 或素材槽。默认选中哪一档由「用户当前素材」推：
     没附图 → 文生图；附 1 张 → 图生图；多张 → 多图编辑 / 首尾帧 / 参考生视频；
     带视频 → 视频编辑/接续。允许用户点别的档或「全部」自行查看。 */
  var TASK_ORDER = {
    image: ['image.t2i', 'image.edit', 'image.multi_edit', 'image.inpaint',
            'image.outpaint', 'image.upscale'],
    video: ['video.t2v', 'video.i2v', 'video.flf2v', 'video.r2v',
            'video.vedit', 'video.audio', 'video.upscale'],
    audio: ['audio.design', 'audio.clone', 'audio.tts', 'audio.ttm']
  };
  var TASK_NAMES = {
    'image.upscale': '超分 / 高清修复', 'video.vedit': '视频复刻 / 接续',
    'video.audio': '音频 / 口型驱动', 'video.upscale': '视频超分 / 修复',
    'audio.design': '音色设计', 'audio.clone': '音色克隆',
    'audio.tts': '语音 / 配音 / 音效', 'audio.ttm': '音乐 / 配乐'
  };

  function facetKindOf(row) {
    if (state.kind === 'image' || state.kind === 'video' || state.kind === 'audio') return state.kind;
    var k = String((row && (row.capability || row.output_kind || row.kind || row.mode)) || '').toLowerCase();
    if (k.indexOf('video') === 0) return 'video';
    if (k.indexOf('audio') === 0) return 'audio';
    return 'image';
  }

  function tasksOf(row) {
    if (!row) return [];
    var kind = facetKindOf(row);
    var ops = [];
    var caps = row.capabilities || {};
    [row.ops, caps.ops].forEach(function (src) {
      if (!Array.isArray(src)) return;
      src.forEach(function (op) {
        op = String(op || '').toLowerCase();
        if (op && ops.indexOf(op) < 0) ops.push(op);
      });
    });
    var meta = null;
    try { meta = (window.TingyinUI2 && window.TingyinUI2.asset) ? window.TingyinUI2.asset(row.id) : null; } catch (e) {}
    var uiMode = String((meta && meta.mode) || '');
    var inputs = row.inputs || {};
    var maxOf = function (key) {
      var d = inputs[key] || {};
      return Number(d.max || (d.slots && d.slots.length) || 0) || 0;
    };
    var hasImg = maxOf('images') > 0, hasVid = maxOf('videos') > 0, hasAud = maxOf('audios') > 0;
    /* 只看标题/标签这类短文本，不扫 description：资产流描述里常提到
       「末段 SeedVR2 高清修复」，拿它判 upscale 会把文生图资产流误归超分。 */
    var brief = [row.id, row.label, row.name, (row.tags || []).join(' ')].join(' ').toLowerCase();
    var nameText = brief + ' ' + String(row.description || '') + ' ' + String(row.note || '');
    var out = [];
    var add = function (id) { if (id && out.indexOf(id) < 0) out.push(id); };
    var upscale = String(row.kind || '').toLowerCase() === 'upscale' ||
      /upscale|超分|放大|高清修复|imagesr|seedvr|vosr|sr2/.test(brief);
    if (kind === 'image') {
      if (upscale) { add('image.upscale'); return out; }
      var inpaint = uiMode === 'image.inpaint' ||
        /inpaint|局部重绘|重绘|涂抹|移除|蒙版|去除|erase|remove/.test(brief);
      var outpaint = uiMode === 'image.outpaint' ||
        /outpaint|扩图|外扩|扩展画布|expand/.test(brief);
      var multi = uiMode === 'image.multi_edit' ||
        /多图编辑|多图融合|multi[-_ ]?image|multi[-_ ]?edit/.test(brief);
      /* 目录对没有显式 ops 的导入条目会按「有图槽」推一个 image.t2i；
         局部重绘/移除/扩图/图片编辑这种必须带底图或蒙版的，不能再摆进「文生图」
         （否则零素材也推荐它，点进去才报缺图）。 */
      var opsDerived = row.ops_declared === false || row.ops_source === 'derived' ||
        (caps.ops_source === 'derived');
      var reqImg = !!(inputs.images && inputs.images.required);
      var editNamed = /编辑|重绘|移除|扩图|蒙版|inpaint|outpaint|erase|remove|edit/i.test(brief) &&
        !/图片生成|生图|文生|text[-_ ]?to[-_ ]?image|t2i/i.test(brief);
      var editOnly = opsDerived && (reqImg || uiMode === 'image.inpaint' ||
        uiMode === 'image.outpaint' || (multi && editNamed) || editNamed);
      if (ops.indexOf('image.t2i') >= 0 && !editOnly) add('image.t2i');
      var edit = ops.indexOf('image.edit') >= 0 || ops.indexOf('image.r2i') >= 0 ||
        inpaint || outpaint || multi || /^image\.(edit|multi_edit|inpaint|outpaint)$/.test(uiMode);
      if (edit) add('image.edit');
      if (multi && (ops.indexOf('image.edit') >= 0 || uiMode === 'image.multi_edit')) add('image.multi_edit');
      if (inpaint) add('image.inpaint');
      if (outpaint) add('image.outpaint');
      if (!out.length) add(editOnly || (hasImg && reqImg) ? 'image.edit' : 'image.t2i');
    } else if (kind === 'video') {
      if (upscale) { add('video.upscale'); return out; }
      if (ops.indexOf('video.t2v') >= 0) add('video.t2v');
      if (ops.indexOf('video.i2v') >= 0) add('video.i2v');
      if (ops.indexOf('video.flf2v') >= 0) add('video.flf2v');
      if (ops.indexOf('video.r2v') >= 0) add('video.r2v');
      /* 有图槽的生成模型（H3 各模板）也能吃参考图：按「图生/参考」单选时别漏掉它 */
      if (hasImg && (ops.indexOf('video.t2v') >= 0 || ops.indexOf('video.r2v') >= 0 ||
          ops.indexOf('video.i2v') >= 0 || ops.indexOf('video.flf2v') >= 0)) add('video.i2v');
      if (hasVid || uiMode === 'video.vedit' ||
          /复刻|接续|编辑|口型|音轨|驱动|lipsync|anchor|extend|sync/.test(brief)) add('video.vedit');
      /* 有音频槽的生成模型（H3 声音处理 / 口型贴轨 / 音轨驱动）都归「音频/口型」，
         附了音频时默认筛它，不会把默认模型 h3-lossless 这类漏在外面 */
      if (hasAud) add('video.audio');
      if (!out.length) add(uiMode && uiMode.indexOf('video.') === 0 ? uiMode : 'video.t2v');
    } else {
      /* 音频细分：音乐 / 音色设计（描述造声，不吃参考音）/ 音色克隆（必须参考音）/ 语音配音音效。
         只扫短文本 brief（id / label / tags），绝不扫 note / description——
         音色设计 note 里写「不吃参考音频」，扫全文会被「参考音频」误判成音色克隆。 */
      var isMusic = ops.indexOf('audio.ttm') >= 0 ||
        /music|bgm|song|suno|ace[-_ ]?step|stable[-_ ]?audio|lyria|音乐|配乐|作曲|歌曲|(^|[^a-z])udio([^a-z]|$)/.test(brief);
      var isDesign = /voicedesign|voice[-_ ]?design|音色设计|描述.*音色|造音色/.test(brief);
      var isClone = !isDesign && (
        /voiceclone|voice[-_ ]?clone|clone|克隆|参考音色|参考.*念台词/.test(brief) ||
        !!(row.request && row.request.params && row.request.params.source) ||
        !!(inputs.audios && (inputs.audios.slots || []).indexOf('source_audio') >= 0) ||
        !!(inputs.audios && inputs.audios.required)
      );
      if (isMusic) add('audio.ttm');
      else if (isDesign) add('audio.design');
      else if (isClone) add('audio.clone');
      else add('audio.tts');
    }
    var order = TASK_ORDER[kind] || [];
    return order.filter(function (id) { return out.indexOf(id) >= 0; });
  }

  function taskLabel(id) {
    if (TASK_NAMES[id]) return TASK_NAMES[id];
    var label = '';
    try { label = (window.TingyinUI2 && window.TingyinUI2.labelOf) ? window.TingyinUI2.labelOf(id) : ''; } catch (e) {}
    return label || id;
  }

  /* 用户当前情况（素材数）→ 默认任务档；没有素材时保底走文生。 */
  function defaultTaskFor(kind, ctx) {
    var c = ctx || {};
    var n = function (v) { v = Number(v); return isFinite(v) && v > 0 ? v : 0; };
    var imgs = n(c.images), vids = n(c.videos), auds = n(c.audios);
    if (kind === 'image') {
      if (imgs >= 2) return 'image.multi_edit';
      if (imgs === 1) return 'image.edit';
      return 'image.t2i';
    }
    if (kind === 'video') {
      if (vids > 0) return 'video.vedit';
      /* 带图就按「图生视频」筛（含参考图 / 首尾帧 / H3 各模板），
         首尾帧与参考生视频另有更细的档可按需切 */
      if (imgs > 0) return 'video.i2v';
      if (auds > 0) return 'video.audio';
      return 'video.t2v';
    }
    if (kind === 'audio') return auds > 0 ? 'audio.clone' : '';
    return '';
  }

  function ctxText(ctx) {
    var c = ctx || {};
    var parts = [];
    var n = function (v) { v = Number(v); return isFinite(v) && v > 0 ? Math.floor(v) : 0; };
    if (n(c.images)) parts.push('已附 ' + n(c.images) + ' 张参考图');
    if (n(c.videos)) parts.push('已附 ' + n(c.videos) + ' 段参考视频');
    if (n(c.audios)) parts.push('已附 ' + n(c.audios) + ' 段参考音频');
    return parts.length ? parts.join('、') : '未附参考素材';
  }

  /* 「自动（推荐）」卡的排序参照：调用方传 currentId 就跟着它，没传就取目录第一条。 */
  /* 按产物默认模型（接入页设置，localStorage 同 key）：自动卡与推荐排序优先。 */
  function defaultId() {
    try {
      var all = JSON.parse(localStorage.getItem('tingyin.defaultModels.v1') || '{}');
      return String(all[state.kind] || '');
    } catch (e) { return ''; }
  }
  function autoCardHtml(rows) {
    var hit = null, pinned = defaultId();
    if (pinned) rows.some(function (m) {
      if (String(m.id) === pinned) { hit = m; return true; } return false; });
    if (!hit) rows.some(function (m) { if (m.id === state.currentId) { hit = m; return true; } return false; });
    if (!hit) hit = rows[0] || null;
    var sub = hit ? ((pinned && String(hit.id) === pinned ? '已设为默认：' : '默认：')
      + (hit.label || hit.id)) : '这一类暂无已启用模型';
    var on = state.autoOn === true;
    return '<button type="button" class="mp-card mp-card-auto' + (on ? ' on' : '') +
      '" data-id="" role="option"' + (on ? ' aria-selected="true"' : '') + '>' +
      '<span class="mp-ico mp-ico-auto">✦</span>' +
      '<span class="mp-main"><b>自动（推荐）</b><em>' + esc(sub) + '</em></span></button>';
  }

  function modelKind(m) {
    var cap = String((m && m.capability) || '');
    if (cap) return cap;
    var kinds = (m && m.kinds) || [];
    return kinds.length ? String(kinds[0]) : '';
  }

  /* 厂商显示名：目录行里的 provider_label 就是 id（zzai / a2afans），
     连接表里才有「ZZ AI」「A2A Fans」这种给人看的名字。拿不到就退回 id。 */
  function modelVendor(m) {
    var pid = String((m && m.provider) || '');
    var named = cache.vendors && pid ? cache.vendors[pid] : '';
    return String(named || (m && (m.provider_label || m.vendor_label)) || pid || '未标注厂商');
  }

  function callsOf(m) {
    var hit = state.stats[m.id] || {};
    return Number(hit.calls) || 0;
  }

  function lastOf(m) {
    var hit = state.stats[m.id] || {};
    return Number(hit.last) || 0;
  }

  /* 一次（或 5 秒）要花多少：只读目录里的估价声明，算不出来就 null，不猜。
     视频规则里同时有「按秒」和「按 5 秒估算」两档，后者才是单次总价，优先取它。 */
  function priceInfo(m) {
    var est = m && m.cost_estimate;
    var out = { free: m && m.billing === 'free', once: null, perSec: null, unit: (est && est.unit) || '次' };
    if (!est) return out;
    var flat = Number(est.amount);
    if (isFinite(flat) && flat > 0) { out.once = flat; return out; }
    var once = [], perSec = [];
    (est.rules || []).forEach(function (r) {
      var v = Number(r.amount);
      if (!isFinite(v) || v <= 0) return;
      if (String(r.per || '') === 'duration') perSec.push(v); else once.push(v);
    });
    if (once.length) out.once = Math.min.apply(null, once);
    if (perSec.length) out.perSec = Math.min.apply(null, perSec);
    return out;
  }

  function priceOf(m) {
    var p = priceInfo(m);
    if (p.free) return 0;
    if (p.once != null) return p.once;
    if (p.perSec != null) return p.perSec * 5;
    return null;
  }

  function priceTag(m) {
    var p = priceInfo(m);
    if (p.free) return '本地免费';
    if (p.once != null) return '≈¥' + p.once + '/' + p.unit;
    if (p.perSec != null) return '≈¥' + (Math.round(p.perSec * 5 * 1000) / 1000) + '/5 秒';
    return '';
  }

  /* 推荐：先看「跑起来要不要钱」，再看报不报得出价，最后才是用得多不多。
     本地免费（billing=free）直接排最前；云端按单次价分档加分，贵的扣分——
     以前拿贵模型做过验证，使用量一高就把它们顶到推荐首位，那是烧钱的排序，
     不能留（2026-12-10 用户口径：测试不许用贵的）。使用量只留 25 分做微调。 */
  function recScore(m) {
    var score = 0;
    var price = priceOf(m);
    if (m.billing === 'free' || price === 0) {
      score += 60;
    } else if (price != null) {
      score += 30;
      if (price <= 0.1) score += 45;
      else if (price <= 0.3) score += 35;
      else if (price <= 1) score += 22;
      else if (price <= 3) score += 8;
      else score -= 15;
    }
    score += Math.min(25, callsOf(m));
    if (String(m.id) === state.currentId) score += 20;
    if (defaultId() && String(m.id) === defaultId()) score += 1000;
    return score;
  }

  function sortRows(rows) {
    var base = rows.slice();
    var order = {};
    base.forEach(function (m, i) { order[m.id] = i; });
    if (state.tab === 'hot') {
      base.sort(function (a, b) { return (callsOf(b) - callsOf(a)) || (order[a.id] - order[b.id]); });
    } else if (state.tab === 'new') {
      base.sort(function (a, b) { return (lastOf(b) - lastOf(a)) || (order[a.id] - order[b.id]); });
    } else if (state.tab === 'rec') {
      base.sort(function (a, b) { return (recScore(b) - recScore(a)) || (order[a.id] - order[b.id]); });
    }
    return base;
  }

  function visibleRows() {
    var q = state.q.trim().toLowerCase();
    return state.rows.filter(function (m) {
      if (state.task) {
        var tks = state.rowTasks[m.id] || tasksOf(m);
        if (tks.indexOf(state.task) < 0) return false;
      }
      if (state.vendor && modelVendor(m) !== state.vendor) return false;
      if (!q) return true;
      var hay = [m.label, m.id, m.provider_label, m.provider, m.description,
        (m.tags || []).join(' ')].join(' ').toLowerCase();
      return q.split(/\s+/).filter(Boolean).every(function (w) { return hay.indexOf(w) >= 0; });
    });
  }

  function vendorsOf(rows) {
    var seen = {};
    var out = [];
    rows.forEach(function (m) {
      var v = modelVendor(m);
      if (seen[v]) return;
      seen[v] = 1;
      out.push(v);
    });
    return out.sort(function (a, b) { return a.localeCompare(b, 'zh'); });
  }

  function iconOf(m) {
    var name = String((m && (m.label || m.id)) || '?').trim();
    var ch = name.slice(0, 1).toUpperCase();
    var hue = 0;
    for (var i = 0; i < name.length; i++) hue = (hue * 31 + name.charCodeAt(i)) % 360;
    return '<span class="mp-ico" style="--h:' + hue + '">' + esc(ch) + '</span>';
  }

  function cardHtml(m) {
    var calls = callsOf(m);
    var note = calls ? ('近 7 天调用 ' + calls + ' 次') : '近 7 天还没用过';
    var bill = priceTag(m);
    return '<button type="button" class="mp-card' + (m.id === state.currentId ? ' on' : '') +
      '" data-id="' + esc(m.id) + '" role="option"' +
      (m.id === state.currentId ? ' aria-selected="true"' : '') + '>' +
      iconOf(m) +
      '<span class="mp-main"><b>' + esc(m.label || m.id) + '</b>' +
        '<em>' + esc(modelVendor(m)) + '</em>' +
        (function () {
          var tks = state.rowTasks[m.id] || tasksOf(m);
          return tks.length ? '<span class="mp-mtags">' + tks.slice(0, 3).map(function (id) {
            return '<i>' + esc(taskLabel(id)) + '</i>';
          }).join('') + '</span>' : '';
        })() +
        (m.description ? '<span class="mp-desc">' + esc(m.description) + '</span>' : '') +
        '<span class="mp-note">' + esc(note) + (bill ? ' · ' + esc(bill) : '')
          + (m.context_window ? ' · 上下文 ' + (m.context_window >= 1000
              ? Math.round(m.context_window / 1000) + 'K' : m.context_window) : '')
          + (defaultId() && String(m.id) === defaultId() ? ' · ★ 默认' : '')
          + '</span>' +
      '</span></button>';
  }

  function render() {
    var body = document.getElementById('mpBody');
    var tabs = document.getElementById('mpTabs');
    var vend = document.getElementById('mpVendors');
    if (!body || !tabs || !vend) return;
    var taskBox = document.getElementById('mpTasks');
    var taskWrap = document.getElementById('mpTaskWrap');
    var taskHint = document.getElementById('mpTaskHint');
    if (taskBox && taskWrap) {
      var tasks = state.availTasks || [];
      taskWrap.hidden = tasks.length === 0;
      if (tasks.length) {
        var counts = {};
        state.rows.forEach(function (m) {
          (state.rowTasks[m.id] || []).forEach(function (id) { counts[id] = (counts[id] || 0) + 1; });
        });
        taskBox.innerHTML =
          '<button type="button" class="mp-tchip' + (!state.task ? ' on' : '') +
          '" data-mp-task="">全部 ' + state.rows.length + '</button>' +
          tasks.map(function (id) {
            return '<button type="button" class="mp-tchip' + (state.task === id ? ' on' : '') +
              '" data-mp-task="' + esc(id) + '">' + esc(taskLabel(id)) +
              '<em>' + (counts[id] || 0) + '</em></button>';
          }).join('');
        if (taskHint) {
          taskHint.textContent = (state.ctx ? ctxText(state.ctx) + ' · ' : '') +
            (state.task ? '已按「' + taskLabel(state.task) + '」筛选' : '显示全部任务');
        }
      }
    }
    tabs.innerHTML = TABS.map(function (t) {
      return '<button type="button" class="mp-tab' + (t.key === state.tab ? ' on' : '') +
        '" data-mp-tab="' + t.key + '">' + t.label + '</button>';
    }).join('');
    var vs = vendorsOf(state.rows);
    vend.innerHTML = ['<button type="button" class="mp-chip' + (state.vendor ? '' : ' on') +
      '" data-mp-vendor="">全部厂商</button>'].concat(vs.map(function (v) {
        return '<button type="button" class="mp-chip' + (state.vendor === v ? ' on' : '') +
          '" data-mp-vendor="' + esc(v) + '">' + esc(v) + '</button>';
      })).join('');
    var rows = sortRows(visibleRows());
    var count = document.getElementById('mpCount');
    if (count) count.textContent = rows.length + ' 个';
    if (!rows.length && !state.auto) {
      body.innerHTML = '<div class="mp-empty">' +
        (state.q ? '没有匹配「' + esc(state.q) + '」的模型' : '这一类还没有登记模型') +
        '<small>换个关键词，或去「模型接入」加一个</small></div>';
      return;
    }
    var taskRows = state.rows.filter(function (m) {
      if (!state.task) return true;
      var tks = state.rowTasks[m.id] || tasksOf(m);
      return tks.indexOf(state.task) >= 0;
    });
    var html = state.auto ? autoCardHtml(sortRows(taskRows.length ? taskRows : state.rows)) : '';
    /* 搜索/厂商筛选无结果时不能只剩一张自动卡装没事：明说没匹配，
       否则用户以为目录里就这一个（2026-12-24 全功能测试）。 */
    if (!rows.length && (state.q || state.vendor)) {
      html += '<div class="mp-empty">' +
        (state.q ? '没有匹配「' + esc(state.q) + '」的模型' : '该厂商下暂无模型') +
        '<small>换个关键词，或去「模型接入」加一个</small></div>';
    }
    body.innerHTML = html + rows.map(cardHtml).join('');
    var on = body.querySelector('.mp-card.on');
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
  }

  function ensureDom() {
    var box = document.getElementById('mpOverlay');
    if (box) return box;
    box = document.createElement('div');
    box.id = 'mpOverlay';
    box.className = 'mp-overlay';
    box.hidden = true;
    box.innerHTML =
      '<div class="mp-card-wrap" role="dialog" aria-modal="true" aria-label="选择模型">' +
        '<div class="mp-head"><div><b id="mpTitle">选择模型</b>' +
          '<small id="mpSub">可从推荐开始，也可按厂商浏览</small></div>' +
          '<span class="mp-count" id="mpCount"></span>' +
          '<button type="button" class="mp-close" id="mpClose" title="关闭">×</button></div>' +
        '<label class="mp-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
          'stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
          '<input id="mpInput" type="text" placeholder="搜索模型名 / 厂商 / 能力" ' +
          'autocomplete="off" spellcheck="false"></label>' +
        '<div class="mp-taskwrap" id="mpTaskWrap" hidden>' +
          '<div class="mp-taskrow" id="mpTasks" role="group" aria-label="任务类型"></div>' +
          '<div class="mp-taskhint" id="mpTaskHint"></div>' +
        '</div>' +
        '<div class="mp-tabs" id="mpTabs"></div>' +
        '<div class="mp-chips" id="mpVendors"></div>' +
        '<div class="mp-body" id="mpBody" role="listbox"></div>' +
      '</div>';
    document.body.appendChild(box);

    box.addEventListener('click', function (ev) {
      if (ev.target === box || ev.target.closest('.mp-close')) { close(); return; }
      var tab = ev.target.closest('[data-mp-tab]');
      if (tab) { state.tab = tab.getAttribute('data-mp-tab'); render(); return; }
      var task = ev.target.closest('[data-mp-task]');
      if (task) { state.task = task.getAttribute('data-mp-task') || ''; render(); return; }
      var chip = ev.target.closest('[data-mp-vendor]');
      if (chip) { state.vendor = chip.getAttribute('data-mp-vendor'); render(); return; }
      var card = ev.target.closest('.mp-card');
      if (card) pick(card.getAttribute('data-id'));
    });
    box.querySelector('#mpInput').addEventListener('input', function () {
      state.q = this.value || '';
      render();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && state.open) close();
    });
    return box;
  }

  function pick(id) {
    /* auto 卡 data-id 为空串：只在显式开启 auto 时命中，回调拿 null 表示「回到自动」。 */
    if (state.auto && String(id) === '') {
      state.autoOn = true;
      close();
      if (typeof state.onPick === 'function') state.onPick(null);
      return;
    }
    var row = state.rows.filter(function (m) { return String(m.id) === String(id); })[0];
    if (!row) return;
    state.currentId = row.id;
    state.autoOn = false;
    close();
    if (typeof state.onPick === 'function') state.onPick(row);
  }

  function close() {
    var box = document.getElementById('mpOverlay');
    if (box) box.hidden = true;
    state.open = false;
  }

  function fetchUiMeta() {
    if (!(window.TingyinUI2 && typeof window.TingyinUI2.load === 'function')) {
      return Promise.resolve(null);
    }
    return window.TingyinUI2.load(false).catch(function () { return null; });
  }

  /* 行数据就绪后算每个模型的任务标签与可用筛选档；默认档来自调用方上下文。 */
  function prepareTaskState(cfg) {
    state.rowTasks = {};
    var counts = {};
    state.rows.forEach(function (m) {
      var tks = tasksOf(m);
      state.rowTasks[m.id] = tks;
      tks.forEach(function (id) { counts[id] = (counts[id] || 0) + 1; });
    });
    var kind = facetKindOf((state.rows || [])[0] || {});
    state.availTasks = (TASK_ORDER[kind] || []).filter(function (id) { return counts[id] > 0; });
    var wanted = null;
    if (cfg && typeof cfg.task === 'string') {
      wanted = cfg.task === '__all' ? '' : cfg.task;
    }
    if (wanted === null) wanted = defaultTaskFor(kind, state.ctx);
    state.task = (wanted && counts[wanted]) ? wanted : '';
  }

  function fetchModels(kind) {
    var key = String(kind || '');
    var hit = cache.modelsByKind[key];
    if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.rows);
    return fetch('/api/gen/models' + (key ? '?kind=' + encodeURIComponent(key) : ''))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var rows = (d && d.models) || [];
        cache.modelsByKind[key] = { rows: rows, at: Date.now() };
        return rows;
      });
  }

  function fetchStats() {
    var fresh = cache.stats && Date.now() - cache.statsAt < CACHE_MS;
    if (fresh) return Promise.resolve(cache.stats);
    return fetch('/api/gen/models/stats?days=7')
      .then(function (r) { return r.json(); })
      .then(function (d) { cache.stats = (d && d.models) || {}; cache.statsAt = Date.now(); return cache.stats; })
      .catch(function () { cache.stats = cache.stats || {}; cache.statsAt = Date.now(); return cache.stats; });
  }

  function fetchVendors() {
    var fresh = cache.vendors && Date.now() - cache.vendorsAt < CACHE_MS;
    if (fresh) return Promise.resolve(cache.vendors);
    return fetch('/api/model-providers')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var map = {};
        (d && d.providers || []).forEach(function (p) {
          if (p && p.id) map[String(p.id)] = String(p.label || p.id);
        });
        cache.vendors = map; cache.vendorsAt = Date.now();
        return map;
      })
      .catch(function () { cache.vendors = cache.vendors || {}; cache.vendorsAt = Date.now(); return cache.vendors; });
  }

  function open(opts) {
    var cfg = opts || {};
    var box = ensureDom();
    state.kind = String(cfg.kind || '');
    state.currentId = String(cfg.currentId || '');
    state.tab = cfg.tab || 'rec';
    state.vendor = '';
    state.q = '';
    state.onPick = cfg.onPick || null;
    /* canvas=true：画布节点选模型，应用里关了「上画布节点」的条目在这里不列 */
    state.canvas = !!cfg.canvas;
    state.ctx = cfg.context && typeof cfg.context === 'object' ? cfg.context : null;
    state.task = '';
    state.rowTasks = {};
    state.availTasks = [];
    /* filter：调用方自定义收窄（如首页音乐标签），传了就跳过内置 kind 过滤 */
    var customFilter = typeof cfg.filter === 'function' ? cfg.filter : null;
    state.auto = !!cfg.auto && !!(customFilter || state.kind);
    state.autoOn = !state.currentId;
    state.open = true;
    var seq = (state.seq = (state.seq || 0) + 1);
    var titleKind = cfg.title != null ? String(cfg.title) : (KIND_LABEL[state.kind] || '');
    document.getElementById('mpTitle').textContent = '选择' + titleKind + '模型';
    document.getElementById('mpInput').value = '';
    box.hidden = false;
    document.getElementById('mpBody').innerHTML = '<div class="mp-loading">读取模型目录…</div>';
    var input = document.getElementById('mpInput');
    if (input) setTimeout(function () { input.focus(); }, 30);

    /* 传了谓词就拉全量：谓词的候选集来自调用方自己的全量目录（如主页
       modelsForTab 按 capability 挑），服务端 kind 精确过滤会先把
       capability 对、kind 写法不同的云端条目筛掉，谓词再准也找不回来。 */
    Promise.all([fetchModels(customFilter ? '' : state.kind), fetchStats(), fetchVendors(),
                 fetchUiMeta()]).then(function (res) {
      if (!state.open || state.seq !== seq) return;
      state.stats = res[1] || {};
      var rows = res[0] || [];
      if (state.canvas) {
        rows = rows.filter(function (m) { return !(m && m.on_canvas === false); });
      }
      /* 目录按 kind 在服务端收窄过；再挡一道，免得把文本模型摆进图片弹窗 */
      state.rows = customFilter
        ? rows.filter(customFilter)
        : rows.filter(function (m) { return !state.kind || modelKind(m) === state.kind; });
      prepareTaskState(cfg);
      render();
    }).catch(function () {
      if (state.seq !== seq) return;
      var body = document.getElementById('mpBody');
      if (body) body.innerHTML = '<div class="mp-empty">模型目录读不到<small>稍后再试，或去「模型接入」看看</small></div>';
    });
  }

  /* priceTag 也对外：画布执行渠道弹层的模型卡要摆同一个价格口径，
     不能让那边再抄一份「按秒 ×5 / 取最低档」的算法。 */
  window.ModelPicker = { open: open, close: close, priceTag: priceTag,
    tasksOf: tasksOf, defaultTaskFor: defaultTaskFor, taskLabel: taskLabel };
})();
