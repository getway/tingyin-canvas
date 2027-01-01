/* canvas-layout-tidy.js —— 排版模板面板追加「整理派生排列」+ 模板后自动整理
 *
 * 2026-11-12 用户口径「整理派生默认放到排版模板里面 和之前的一起的，自动整理这种，
 * 不放到图片里面」「派生排列默认在排版模板里面的其他都默认支持下，让排版好看点，
 * 避免一换模板，就又乱了」：
 *   · 面板里与分类总览 / 分镜网格 / 逐镜检查并列一个「整理派生排列」，
 *     一键把全画布各派生链排齐；
 *   · 其余模板**默认支持**：应用任何模板（现在与将来新增的都算）之后自动跑一次
 *     派生整理，基线排版器先把节点摆到位，派生链再收拢成整齐一列，不会一换模板
 *     又乱掉。
 *
 * R3：基线 openLayoutMenu / LAYOUT_PRESETS / applyLayout 一行不动——这里观察基线
 * 上下文菜单（.h3-ctx）打开内容，识别出排版模板面板后：包装既有模板项的 onClick
 * （原排版先跑，派生整理随后），再往 _items 里追加整理项；点击分发、关闭菜单都
 * 复用基线自己的委托机制。执行体在 canvas-media-tools.js 的 tidyAllDerived()。
 *
 * 2026-11-12 追加（用户口径「分类排列离的也太远了」）：基线 layoutCategory 的
 * 组间空隙摆得很大——道具兜底 IMG.w+400、场景→道具 +200、音频→道具 +120、
 * 素材→分镜 +80，中等的画布点完「分类总览」就一大片空白。仍在 R3 内解决：
 * 菜单点击先走基线把大架摆完，compactCategory() 随后按紧凑间距把同一批节点
 * 重新摆一遍覆盖坐标（分组口径与基线一致，空隙收到 +120/+48，列距 30→18）。
 *
 * 2026-11-12 追加（用户口径「整理按钮增加一个还原，万一不满意可以还原回去」）：
 * 点面板任何整理项（三个模板 / 整理派生排列）之前，自动给全画布节点的坐标留
 * 一份快照——内存一份供本页立即还原，画布 settings 里再放一份随存盘落盘，
 * 刷新之后照样能还原；面板并列一个「还原排版」，一键摆回最近一次整理前，
 * 可以反复用，下一次整理会覆盖旧快照。
 *
 * 2026-11-12 追加（用户口径「libtv整理完，让选是保留还是还原…它这个整理的网络
 * 挺好看的，我们也支持下」）：
 *   · 面板再并列一个「网络排版」：按连线关系分列——素材/源在左，派生与中间
 *     节点按深度居中，成片在右，孤立节点收尾；列内按名称聚拢（同名素材挨着），
 *     只动 x/y 不动卡片尺寸，排完自动适配视图。
 *   · 任何整理（三个模板 / 网络排版 / 整理派生排列）跑完，工具栏正下方非模态弹
 *     「是否保留此次整理结果？」——「还原」走既有快照恢复，「保留」只是收条；
 *     下一次整理会顶掉上一条还没答的。
 *
 * 2026-11-12 追加（用户口径「排版模版里面的 整理派生排列和还原排版的选项可以
 * 不要了，已经有了」「空节点排在最左侧，不要混进里面」「还原和保存应该在上面
 * 显示，现在在下面不是很能体现」）：
 *   · 菜单只追加「网络排版」——派生整理已在每个模板后自动跑，还原由弹条承担；
 *   · 询问条从左下角挪到工具栏正下方居中；
 *   · 网络排版里无连线的孤立/空节点列改排最左，不再混在成片右边。
 *
 * 2026-11-15 追加（用户口径「裁剪的没有按照之前排版的模板来，搞到最底下了，
 * 需要遵循一样的规范」）：模板应用抽出唯一实现 runPreset()，菜单点击与
 * 「新派生节点归位」共用同一段动作（基线模板 → 分类收紧 → 派生整理），
 * 由 __mt.derive() 在生成后调用 __ltidy.placeDerived()：
 *   · 记着模板的画布（category/grid/review/zones/network）→ 按当前模板重排一次；
 *   · 没记模板的自由画布 → 至少把本条派生链收拢成整齐一列；
 *   · 归位动作不弹「保留/还原」询问条、不覆盖快照（那是整理动作才有的）。
 * 网络排版此前只改坐标不记 settings，本轮补记 layout='network'，刷新后仍认得。
 */
(function () {
  'use strict';

  var LABEL = '整理派生排列';
  var TITLE = '自动整理：把每张图派生出的节点排成它右侧的整齐一列（源图与无关节点不动）';
  var LABEL_RESTORE = '还原排版';
  var RESTORE_TITLE = '把画布还原到最近一次整理（排版模板 / 整理派生排列）之前的位置';
  /* 用户 2026-11-12「libtv整理完，让选是保留还是还原…它这个整理的网络挺好看的，
     我们也支持下」：并列一个「网络排版」——按连线关系分列（素材/源在左，派生与
     中间节点居中，成片在右，孤立的排最后），同名列内按名称聚拢；整理完左下角弹
     「是否保留此次整理结果？」（还原 / 保留），还原走既有的快照恢复。 */
  var LABEL_NET = '网络排版';
  var NET_TITLE = '按连线关系分列：素材在左、派生居中、成片在右，同名的素材聚在一起';
  /* 用户 2026-11-14「每种排列算法可以自定义排列区域，例如人物、场景、道具、视频等，
     用户可自定义画布区域方位，然后可以按照用户设置的习惯重排」 */
  var LABEL_ZONE = '区域排版…';
  var ZONE_TITLE = '自定义九宫格分区：人物 / 场景 / 道具 / 音频 / 视频 / 其他各占一格，按你的习惯重排';
  /* 用户 2026-12-12「排版需要优化…学习那张画布的排版，加一个类似的模板」：
     一族一排——源图在最左，派生依次向右，块与块等距对齐成阵列。 */
  var LABEL_ARR = '阵列排版';
  var ARR_TITLE = '源图与它的派生结果排成一块（源在左、派生向右、兄弟依次下叠），块与块对齐成阵列';
  var ARR_KEYS = {};
  ARR_KEYS[LABEL_ARR] = 1;
  /* 用户 2026-12-20「像这种有分组的要支持组合排版，避免重新排以后混乱」：
     分组排版 = 整组作块，组内紧凑对齐、块按依赖与阅读顺序组合排列。 */
  var LABEL_GROUP = '分组排版';
  var GROUP_TITLE = '按画布分组组合成块：整组不拆散，组内紧凑对齐，组与组按依赖和阅读顺序排成整齐阵列';

  function isLayoutMenu(el) {
    var items = el && el._items;
    return !!(items && items.length && items[0] && items[0].label === '分类总览');
  }

  /* —— 分类总览收紧 —— 基线整体包在 IIFE 里，闭包函数不外露：state / 渲染 /
     存盘走 window.__h3 / __ab 桥；分组要用的小工具（图片列表 / 类型猜测 /
     镜头序 / 分集标题）在本文件内按基线口径复刻，不碰基线。 */
  function h3s() { var h = window.__h3; return (h && h.state) || null; }

  /* 镜头顺序（2026-12-21 用户：导演台/长视频子节点/模板排序都以镜头顺序为准）：
     长视频展开后的子视频节点在所有排版模板里按父段下标排——同父按镜头序，
     不同父按父节点先后分块；普通节点不带镜头序，比较返回 0 落回各模板原排序。 */
  function shotOf(n) {
    var lf = window.__longform;
    if (!lf || typeof lf.shotOrderOf !== 'function' || !n) return null;
    try { return lf.shotOrderOf(n); } catch (e) { return null; }
  }
  function shotCmp(a, c) {
    var lf = window.__longform;
    if (!lf || typeof lf.cmpShot !== 'function') return 0;
    var oa = shotOf(a), oc = shotOf(c);
    if (!oa || !oc) return 0;
    try { return lf.cmpShot(a, c) || (oa.parentId < oc.parentId ? -1 : 1); } catch (e) { return 0; }
  }
  function blockShotNode(b) {
    var list = b && b.nodes;
    if (!list || !list.length) return null;
    for (var i = 0; i < list.length; i++) if (shotOf(list[i])) return list[i];
    return null;
  }
  function layerShotCmp(a, c) {
    var an = a && a.nodes ? blockShotNode(a) : a;
    var cn = c && c.nodes ? blockShotNode(c) : c;
    return shotCmp(an, cn);
  }
  function enforceShotLayers(layers) {
    (layers || []).forEach(function (L) {
      if (L && L.length > 1) L.sort(layerShotCmp);
    });
    return layers;
  }

  function kindGuess(url) {
    var u = String(url || '').split('?')[0].toLowerCase();
    if (/\.(mp4|webm|mov|m4v)$/.test(u)) return 'video';
    if (/\.(mp3|wav|m4a|aac|ogg|flac)$/.test(u)) return 'audio';
    return 'image';
  }

  function nodeImagesOf(n) {
    if (!n) return [];
    var out = [];
    (Array.isArray(n.images) ? n.images : []).forEach(function (i) {
      var u = typeof i === 'string' ? i : (i && (i.url || i.path || i.src)) || '';
      if (u) out.push({ url: u, kind: (i && i.kind) || kindGuess(u), name: (i && i.name) || '' });
    });
    if (n.url && !out.length) out.push({ url: n.url, kind: kindGuess(n.url), name: n.name || '' });
    return out;
  }

  /* 镜头序与基线 clipIndexOf 同口径：复刻/导入画布的 id 是随机 v-xxxx，
     镜号写在标题「#N」里；id 里的 H3-12 / C3 只在整段边界命中时才认，
     否则随机 id 里碰巧的 "C8" 会被当成第 8 镜，排到整集最前面。 */
  var NO_EPISODE = 1e6;
  function episodeRank(n) {
    var v = Number(n && n.episode);
    if (isFinite(v) && v > 0) return v;
    /* 长视频子节点跟随父节点的分集（父节点带 episode 时仍排进同一集按镜头序） */
    var o = (typeof shotOf === 'function') ? shotOf(n) : null;
    if (o) {
      var s = h3s(), nodes = (s && s.nodes) || [];
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i] && String(nodes[i].id) === o.parentId) {
          var pv = Number(nodes[i].episode);
          if (isFinite(pv) && pv > 0) return pv;
          break;
        }
      }
    }
    return NO_EPISODE;
  }
  function clipIdx(n) {
    if (!n) return 999;
    var label = String(n.title || n.name || '');
    var hash = label.match(/#\s*(\d{1,3})(?!\d)/);
    if (hash) return Number(hash[1]);
    /* 导演台分镜标题就是「镜N」（studio_run 同步），旧节点 studioRef 没带
       order 时靠它认段序，别让整排分镜都落到 999 按数组顺序混排。 */
    var shot = label.match(/镜\s*(\d{1,3})(?!\d)/);
    if (shot) return Number(shot[1]);
    var explicit = Number(n.clipIndex != null ? n.clipIndex : n.shotIndex);
    if (isFinite(explicit) && explicit > 0) return explicit;
    var id = String(n.id || '');
    var m = id.match(/(?:^|[-_])H3[-_]?(\d{1,3})(?=$|[-_])/i);
    if (!m) m = id.match(/(?:^|[-_])C(\d{1,2})(?=$|[-_])/i);
    if (m) return Number(m[1]);
    var seg = (Array.isArray(n.segments) ? n.segments : [])[0];
    var start = Number(seg && seg.start);
    return isFinite(start) && start > 0 ? start : 999;
  }

  /* —— 长视频分组（2026-12-22 用户「默认给长视频分节点分组，避免
     排序到其他长视频节点下」）——
     身份两条同口径：导演台同步节点认 studioRef.project_id（同步时
     写入，含 order 段序与 project_title）；手动创建的长视频节点
     （type=longform）以自己为一路（pid=manual:<节点id>），它的段
     节点带 longformRef.node_id 指回它、longformRef.order 记段序，
     增量段只进自己这组。排版的每条路都先按路分块/分段，组内按
     段序，不许两条长视频的段节点在同一列/同一网格里交替或串行。 */
  function studioPid(n) {
    var ref = n && n.studioRef;
    if (ref && ref.project_id) return String(ref.project_id);
    if (n && String(n.type) === 'longform' && n.id) return 'manual:' + n.id;
    var lf = n && n.longformRef;
    if (lf && lf.node_id) return 'manual:' + lf.node_id;
    return '';
  }
  function isManualPid(pid) { return String(pid || '').indexOf('manual:') === 0; }
  /* 手动长视频的组名标题：节点名优先，没有就取提示词首段；
     与导演台同口径拼「<标题> · 长视频」（ensureStudioGroups）。 */
  function manualTitle(n) {
    var t = String((n && (n.name || n.title)) || '').trim();
    if (!t) t = String((n && n.prompt) || '').replace(/\s+/g, ' ').trim();
    if (t.length > 20) t = t.slice(0, 20) + '…';
    return t;
  }
  function studioOrder(n) {
    var ref = (n && (n.studioRef || n.longformRef)) || {};
    var v = Number(ref.order);
    if (isFinite(v) && v >= 0) return v;
    v = Number(ref.no);
    if (isFinite(v) && v > 0) return v - 1;
    var c = clipIdx(n);
    return c >= 999 ? 999 : c - 1;
  }
  function studioStageRank(n) {
    /* 手动长视频本体当资产列的锚点，段节点进分镜网格 */
    if (n && String(n.type) === 'longform') return 0;
    var stage = String(((n && (n.studioRef || n.longformRef)) || {}).stage || '');
    if (stage === 'asset') return 0;
    if (stage === 'board') return 1;
    return (n && n.longformRef && n.type === 'minimax') ? 1 : 2;
  }
  /* 项目次序按当前锚点（左上角）排：重排后还是原来那一路，不跳序 */
  function studioProjects(s) {
    var map = new Map();
    (s.nodes || []).forEach(function (n) {
      var pid = n && studioPid(n);
      if (!pid || n.hidden) return;
      if (!map.has(pid)) {
        map.set(pid, {
          pid: pid, nodes: [], assets: [], board: [], other: [],
          title: String((n.studioRef || {}).project_title || ''),
          minX: Infinity, minY: Infinity
        });
      }
      var p = map.get(pid);
      p.nodes.push(n);
      if (!p.title) p.title = String((n.studioRef || {}).project_title || '');
      /* 手动路的标题认长视频本体（段节点先被扫到时别拿段名当组名） */
      if (String(n.type) === 'longform' && manualTitle(n)) {
        p.title = manualTitle(n);
      }
      var rank = studioStageRank(n);
      (rank === 0 ? p.assets : (rank === 1 ? p.board : p.other)).push(n);
      p.minX = Math.min(p.minX, Number(n.x) || 0);
      p.minY = Math.min(p.minY, Number(n.y) || 0);
    });
    var byOrder = function (a, b) {
      return studioOrder(a) - studioOrder(b)
        || (Number(a.y) || 0) - (Number(b.y) || 0)
        || String(a.id).localeCompare(String(b.id));
    };
    var out = Array.from(map.values());
    out.forEach(function (p) {
      p.assets.sort(byOrder); p.board.sort(byOrder); p.other.sort(byOrder);
    });
    out.sort(function (a, b) {
      return a.minY - b.minY || a.minX - b.minX
        || String(a.pid).localeCompare(String(b.pid));
    });
    out.forEach(function (p, i) { p.rank = i; });
    return out;
  }
  function studioRankMap(s) {
    var rank = {};
    studioProjects(s).forEach(function (p) { rank[p.pid] = p.rank; });
    return rank;
  }
  /* 任意节点清单按「项目块连续」排序：同项目挨在一起、组内段序；
     无项目节点保持相对顺序排在项目块之后（旧画布行为不变）。 */
  function sortStudioContiguous(list, rank) {
    return (list || []).map(function (n, i) { return { n: n, i: i }; })
      .sort(function (a, b) {
        var pa = studioPid(a.n), pb = studioPid(b.n);
        var ra = pa ? (rank[pa] != null ? rank[pa] : 500) : 900;
        var rb = pb ? (rank[pb] != null ? rank[pb] : 500) : 900;
        if (ra !== rb) return ra - rb;
        if (pa && pa === pb) {
          return studioStageRank(a.n) - studioStageRank(b.n)
            || studioOrder(a.n) - studioOrder(b.n) || a.i - b.i;
        }
        return a.i - b.i;
      }).map(function (x) { return x.n; });
  }
  /* 一列/一层内把同项目节点收成连续段（网络排版列内、区域桶内用）：
     段与段的先后按各段首个节点原来的位置，段内保持原相对序。 */
  function partitionStudio(list) {
    var segs = [], byPid = {};
    (list || []).forEach(function (n) {
      var pid = studioPid(n) || ('\0' + n.id);
      if (!byPid[pid]) { byPid[pid] = []; segs.push(byPid[pid]); }
      byPid[pid].push(n);
    });
    var out = [];
    segs.forEach(function (seg) { seg.forEach(function (n) { out.push(n); }); });
    return out;
  }

  /* 分镜按集+长视频项目分组：两个长视频各成一块网格，段序在块内排，
     不再共用一张网格把乙的段排到甲的段下面。无项目分镜保持旧口径。 */
  function shotGroups(s) {
    var rank = studioRankMap(s);
    var map = new Map();
    s.nodes.forEach(function (n) {
      if (!n || n.type !== 'minimax') return;
      var ep = episodeRank(n), pid = studioPid(n);
      var key = ep + '|' + pid;
      if (!map.has(key)) map.set(key, [ep, [], pid]);
      map.get(key)[1].push(n);
    });
    return Array.from(map.values()).sort(function (a, b) {
      var ra = a[2] ? (rank[a[2]] != null ? rank[a[2]] : 500) : 900;
      var rb = b[2] ? (rank[b[2]] != null ? rank[b[2]] : 500) : 900;
      return ra - rb || a[0] - b[0];
    }).map(function (pair) {
      pair[1].sort(function (a, b) {
        if (pair[2]) {
          return studioOrder(a) - studioOrder(b) || clipIdx(a) - clipIdx(b);
        }
        return shotCmp(a, b) || (clipIdx(a) - clipIdx(b));
      });
      return pair;
    });
  }

  function episodeTitleOf(s, ep) {
    if (!(ep > 0) || ep === NO_EPISODE) return null;
    var re = new RegExp('第\\s*' + ep + '\\s*集');
    return s.nodes.find(function (n) {
      if (!n || n.type !== 'prompt' ||
        !/第\s*\d+\s*集/.test(String(n.name || '') + ' ' + String(n.text || ''))) return false;
      return re.test(String(n.name || '') + ' ' + String(n.text || ''));
    }) || null;
  }

  /* 重绘 + 落盘：逐节点局部重绘（__ab），再重画连线并调度存盘（__h3） */
  function paintAll(touched) {
    var ab = window.__ab, h = window.__h3;
    (touched || []).forEach(function (n) {
      try { ab && ab.renderNodeLocal && ab.renderNodeLocal(n.id); } catch (e) { }
    });
    try { h && h.renderWires && h.renderWires(); } catch (e) { }
    try { h && h.scheduleSave && h.scheduleSave(); } catch (e) { }
  }

  /* 归位动作复用排版函数时屏蔽它们的完成提示，别让一次裁剪弹三条 toast */
  var quiet = false;
  function toastOf(msg, err) {
    if (quiet) return;
    var mt = window.__mt;
    if (mt && mt.toast) mt.toast(msg, err);
  }

  /* 被吞的成片壳不参与排版：output 无出边时上游不渲染它（absorbedOutputIds），
     排版把它收进来只会白搬坐标 + 触发 paintAll 给它挂出一张幽灵卡
     （2026-12-13 用户：截尾帧后自己多了一个视频节点）。唯一真源仍优先走
     __ab.absorbedIds，补丁层只留同口径兜底。分组排版与标签分类共用这一份。 */
  function absorbedIdSet(s) {
    if (window.__ab && window.__ab.absorbedIds) return window.__ab.absorbedIds(s) || {};
    var s2 = s || {};
    var hasDown = {};
    (s2.connections || []).forEach(function (c) { hasDown[c.from] = 1; });
    var out = {};
    (s2.connections || []).forEach(function (c) {
      var from = (s2.nodes || []).find(function (n) { return n && n.id === c.from; });
      var to = (s2.nodes || []).find(function (n) { return n && n.id === c.to; });
      var gen = from && (from.type === 'minimax' || from.type === 'voice');
      if (gen && to && to.type === 'output' && !hasDown[c.to]) out[c.to] = 1;
    });
    return out;
  }

  /* 分组口径与基线 layoutCategory 完全一致：
     场景顶排 / 人物左列 / 未标注随后 / 音频再后 / 道具右侧 / 分镜按集网格。 */
  function catGroups(s) {
    var kindOf = function (n) { var m = nodeImagesOf(n)[0]; return m ? (m.kind || kindGuess(m.url)) : 'image'; };
    var nameOf = function (n) { return String(n.name || (nodeImagesOf(n)[0] || {}).name || ''); };
    var autoName = function (n) {
      return /场景|环境|外景/.test(nameOf(n)) ? 'scene'
        : /四视图|人物|角色|主角/.test(nameOf(n)) ? 'character' : '';
    };
    var catOf = function (n) { return n.category || autoName(n); };
    /* 被吞的成片壳不参与排版（见 absorbedIdSet 注释）。 */
    var absorbed = absorbedIdSet(s);
    var assets = s.nodes.filter(function (n) {
      return !!n && !absorbed[n.id]
        && n.type !== 'minimax' && n.type !== 'prompt' && n.type !== 'output' && nodeImagesOf(n).length;
    });
    var imgs = assets.filter(function (n) { return kindOf(n) !== 'audio'; });
    var scenes = imgs.filter(function (n) { return catOf(n) === 'scene'; });
    var chars = imgs.filter(function (n) { return catOf(n) === 'character'; });
    var rest = imgs.filter(function (n) { return scenes.indexOf(n) < 0 && chars.indexOf(n) < 0; });
    var hasRoles = scenes.length > 0 || chars.length > 0;
    /* 长视频资产在各自分类列里也要按项目成段连续，不与另一个长视频交替 */
    var rank = studioRankMap(s);
    var contig = function (list) { return sortStudioContiguous(list, rank); };
    return {
      scenes: contig(scenes),
      chars: contig(chars),
      audio: contig(assets.filter(function (n) { return kindOf(n) === 'audio'; })),
      props: contig(hasRoles ? rest.filter(function (n) { return catOf(n) !== 'other'; }) : []),
      loose: contig(hasRoles ? rest.filter(function (n) { return catOf(n) === 'other'; }) : rest)
    };
  }

  /* 基线摆完大架后按紧凑间距重摆一遍：组间 +400/+200/+120/+80 → +120/+48，
     组内列距 30 → 18，分镜集间 100 → 56；坐标直接覆盖，随后重绘并落盘。 */
  /* 紧凑版式：六类各占一块，块内竖排。每张卡按自己的整框落位（packCols /
     packRows），块宽取块内最宽、块高取块内累计 —— 不再给所有图片统一写 332×220，
     否则竖版卡（249×356）会压住下一张 136px。 */
  function compactCategory() {
    var s = h3s();
    if (!s) { toastOf('画布还没准备好，稍后再试', true); return; }
    /* 有分组：按组块组合排版（不再按类别拆散同组节点） */
    if (hasGroupBlocks(s)) { groupLayout('category'); return; }
    /* 用户配过区域方位：分类总览直接按他的习惯落位（同一套 3×3 分区），
       没配过才走下面这套固定紧凑版式。 */
    if (s.canvas && s.canvas.settings && s.canvas.settings.layoutZones) {
      zoneLayout();
      return;
    }
    var g = catGroups(s);
    var G = 18, MIN_W = (window.__mf && window.__mf.spec && window.__mf.spec.w) || 332;
    var touched = [];
    var kept = function (list) {
      list.forEach(function (n) { touched.push(n); });
      return list;
    };

    /* 场景横排一行；人物 / 其他 / 音频各 6~8 张一列，自左向右接着排 */
    var sceneBox = packCols(kept(g.scenes), 0, 0, 1, G, true);
    var leftY = g.scenes.length ? sceneBox.h + 40 : 0;
    var charsBox = packCols(kept(g.chars), 0, leftY, 6, G, true);
    var looseX = g.chars.length ? charsBox.w + G : 0;
    var looseBox = packCols(kept(g.loose), looseX, leftY, 6, G, true);
    var audioX = looseX + (g.loose.length ? looseBox.w + G : 0);
    var audioBox = packCols(kept(g.audio), audioX, leftY, 8, G, true);

    var propX = Math.max(sceneBox.w ? sceneBox.w + 48 : 0,
      audioX + (g.audio.length ? audioBox.w + 48 : 0), MIN_W + 120);
    var propsBox = packCols(kept(g.props), propX, 0, 6, G, true);

    var shotX = Math.max(sceneBox.w, audioX + audioBox.w, propX + propsBox.w, MIN_W) + 48;
    var usedTitles = {}, cursorY = g.scenes.length ? sceneBox.h + 20 : 0;
    shotGroups(s).forEach(function (pair) {
      var list = pair[1], title = episodeTitleOf(s, pair[0]);
      if (title) {
        title.x = shotX; title.y = cursorY; title.w = 300; title.h = 110;
        usedTitles[title.id] = 1;
        touched.push(title);
        cursorY += 110 + 18;
      }
      var box = packRows(kept(list), shotX, cursorY, pair[2] ? 4 : 5, G, true);
      /* 长视频块之间留大空档，组框包得住、读得出是两条长视频 */
      cursorY += box.h + (pair[2] ? 110 : 56);
    });

    var pxv = 0;
    s.nodes.filter(function (n) { return n.type === 'prompt' && !usedTitles[n.id]; })
      .forEach(function (n) {
        var b = boxOf(n);
        n.x = pxv; n.y = cursorY; n.w = b.w; n.h = b.h;
        pxv += b.w + G;
        touched.push(n);
      });
    paintAll(touched);
    reflowShotPaint(s);
  }

  /* —— 还原排版 —— 整理会改节点 x/y/w/h 与派生卡的布局尺寸（cardW/cardH），全记进快照。 */
  function snapshotLayout() {
    var s = h3s();
    if (!s) return;
    var snap = (s.nodes || []).map(function (n) {
      return { id: n.id, x: n.x, y: n.y, w: n.w, h: n.h, cardW: n.cardW, cardH: n.cardH };
    });
    window.__ltidyBackup = snap;
    try {
      s.canvas.settings = s.canvas.settings || {};
      s.canvas.settings.layoutBackup = snap;
    } catch (e) { }
  }

  function backupOf() {
    var s = h3s();
    return window.__ltidyBackup
      || (s && s.canvas && s.canvas.settings && s.canvas.settings.layoutBackup) || null;
  }

  /* 按 id 摆回快照坐标；快照之后新加的节点不动，被删掉的节点自然跳过。
     还原不删快照——不满意还能再整理，整理会覆盖旧快照。 */
  function restoreLayout() {
    var s = h3s();
    if (!s) { toastOf('画布还没准备好，稍后再试', true); return; }
    var snap = backupOf();
    if (!snap || !snap.length) { toastOf('没有可还原的整理记录', true); return; }
    var byId = {};
    snap.forEach(function (r) { byId[r.id] = r; });
    var touched = [];
    (s.nodes || []).forEach(function (n) {
      var r = byId[n.id];
      if (!r) return;
      n.x = r.x; n.y = r.y; n.w = r.w; n.h = r.h;
      if ('cardW' in r) n.cardW = r.cardW;
      if ('cardH' in r) n.cardH = r.cardH;
      touched.push(n);
    });
    paintAll(touched);
    toastOf('已还原到最近一次整理前');
  }

  /* —— 网络排版 —— 按连线关系分列（学 libtv 的整理网络）：
     列号 = 从素材（无入线）出发的最长路径深度，用松弛法算（有环也收敛，轮数封顶）；
     完全孤立的节点单独排最后一列，不混进素材列。列内按名称聚拢（同名素材挨着），
     再按镜头序。只动 x/y，不动 w/h/cardW/cardH（自动适配的尺寸原样保留）。 */
  function nameOf(n) {
    return String((n && (n.name || n.title)) || (nodeImagesOf(n)[0] || {}).name || '');
  }

  /* —— 交叉最小化（用户 2026-11-14「重排的效果继续优化，尽量减少连线交叉」）——
     列由最长路径定死之后，列内顺序才是交叉数的来源：原先只按名称排序，父子在
     相邻列里的上下次序互不相干，线就只能交叉。这里按 Sugiyama 的中位数法做几轮
     上下扫：每个节点看相邻列里自己邻居的中位位置，按它重排；每轮都数一遍真实
     交叉数（相邻列边序列的逆序对），只保留最好的那一版。名字只作为初值/并列项，
     所以「同名素材挨着」在同样好的方案里仍然成立。 */
  function medOfIndices(list) {
    if (!list.length) return null;
    var v = list.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(v.length / 2);
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  /* 相邻两列之间的交叉数：边按上列位置排序，数下列位置的逆序对 */
  function crossingsBetween(upper, lower, pairs) {
    var posU = {}, posL = {};
    upper.forEach(function (n, i) { posU[n.id] = i; });
    lower.forEach(function (n, i) { posL[n.id] = i; });
    var seq = [];
    pairs.forEach(function (p) {
      if (posU[p[0]] == null || posL[p[1]] == null) return;
      seq.push({ u: posU[p[0]], l: posL[p[1]] });
    });
    seq.sort(function (a, b) { return a.u - b.u || a.l - b.l; });
    var cnt = 0;
    for (var i = 0; i < seq.length; i++) {
      for (var j = i + 1; j < seq.length; j++) if (seq[j].l < seq[i].l) cnt++;
    }
    return cnt;
  }

  function totalCrossings(layers, pairs) {
    var sum = 0;
    for (var i = 0; i + 1 < layers.length; i++) {
      sum += crossingsBetween(layers[i], layers[i + 1], pairs);
    }
    return sum;
  }

  /* 按「邻居在参考列里的中位位置」重排一列；没有邻居的保持原位（沉到该列末尾，
     否则它们会被塞进别人的父子之间，白白多出交叉） */
  function reorderByMedian(list, neighborsOf, refPos) {
    var slots = list.map(function (n, i) {
      var idx = (neighborsOf[n.id] || []).map(function (id) { return refPos[id]; })
        .filter(function (v) { return v != null; });
      return { n: n, i: i, m: medOfIndices(idx) };
    });
    slots.sort(function (a, b) {
      if (a.m == null && b.m == null) return a.i - b.i;
      if (a.m == null) return 1;
      if (b.m == null) return -1;
      return a.m - b.m || a.i - b.i;
    });
    return slots.map(function (s) { return s.n; });
  }

  function orderLayers(layers, pairs) {
    if (layers.length < 2) return enforceShotLayers(layers);
    var down = {}, up = {};
    pairs.forEach(function (p) {
      (down[p[0]] = down[p[0]] || []).push(p[1]);   // 我的下游
      (up[p[1]] = up[p[1]] || []).push(p[0]);       // 我的上游
    });
    var cur = layers.map(function (l) { return l.slice(); });
    var best = cur.map(function (l) { return l.slice(); });
    var bestScore = totalCrossings(cur, pairs);
    for (var round = 0; round < 6 && bestScore > 0; round++) {
      for (var i = 1; i < cur.length; i++) {
        var posUp = {};
        cur[i - 1].forEach(function (n, k) { posUp[n.id] = k; });
        cur[i] = reorderByMedian(cur[i], up, posUp);
      }
      for (var j = cur.length - 2; j >= 0; j--) {
        var posDn = {};
        cur[j + 1].forEach(function (n, k) { posDn[n.id] = k; });
        cur[j] = reorderByMedian(cur[j], down, posDn);
      }
      /* 相邻换位（转置）：中位数横扫只能整层重排，一两个卡位置错时会被整体
         平均值抹掉；逐对试着换、变差就换回来，能把「差一点」的那些修干净。
         12-12 加（用户「减少交叉以及节点回头」）：同一份优化也用在阵列排版上，
         网络排版这条以前只有横扫（实测本画布 22 对交叉，阵列 17 对）。 */
      for (var t = 0; t < cur.length; t++) {
        for (var k = 0; k + 1 < cur[t].length; k++) {
          var s0 = totalCrossings(cur, pairs);
          var swap = cur[t][k];
          cur[t][k] = cur[t][k + 1];
          cur[t][k + 1] = swap;
          if (totalCrossings(cur, pairs) >= s0) {
            swap = cur[t][k];
            cur[t][k] = cur[t][k + 1];
            cur[t][k + 1] = swap;
          }
        }
      }
      var score = totalCrossings(cur, pairs);
      if (score < bestScore) {
        bestScore = score;
        best = cur.map(function (l) { return l.slice(); });
      }
    }
    return enforceShotLayers(best);
  }

  function netColumns(s) {
    var col = {}, degIn = {}, degAll = {}, byIdN = {};
    (s.nodes || []).forEach(function (n) { if (n) byIdN[n.id] = n; });
    /* 同一长视频父节点的兄弟镜头段同列竖排：兄弟间衔接边不参与列深度计算 */
    var conns = (s.connections || []).filter(function (c) {
      if (!c) return false;
      var oa = shotOf(byIdN[c.from]), ob = shotOf(byIdN[c.to]);
      return !(oa && ob && oa.parentId === ob.parentId);
    });
    conns.forEach(function (c) {
      degIn[c.to] = (degIn[c.to] || 0) + 1;
      degAll[c.from] = (degAll[c.from] || 0) + 1;
      degAll[c.to] = (degAll[c.to] || 0) + 1;
    });
    (s.nodes || []).forEach(function (n) {
      col[n.id] = degIn[n.id] ? 1 : 0;
    });
    var changed = true, rounds = 0;
    while (changed && rounds < 200) {
      changed = false; rounds++;
      conns.forEach(function (c) {
        if (col[c.to] < col[c.from] + 1) { col[c.to] = col[c.from] + 1; changed = true; }
      });
    }
    var groups = {};
    (s.nodes || []).forEach(function (n) {
      var k = degAll[n.id] ? String(col[n.id] || 0) : 'iso';
      (groups[k] = groups[k] || []).push(n);
    });
    var rank = studioRankMap(s);
    var byName = function (a, b) {
      /* 长视频先按项目成段、段内段序，再按名称聚拢（同名素材挨着） */
      var pa = studioPid(a), pb = studioPid(b);
      var ra = pa ? (rank[pa] != null ? rank[pa] : 500) : 900;
      var rb = pb ? (rank[pb] != null ? rank[pb] : 500) : 900;
      if (ra !== rb) return ra - rb;
      if (pa && pa === pb) {
        var d = studioStageRank(a) - studioStageRank(b)
          || studioOrder(a) - studioOrder(b);
        if (d) return d;
      }
      var sc = shotCmp(a, b);
      if (sc) return sc;
      var na = nameOf(a), nb = nameOf(b);
      if (na !== nb) return na < nb ? -1 : 1;
      return clipIdx(a) - clipIdx(b);
    };
    var keys = Object.keys(groups).filter(function (k) {
      return k !== 'iso' && groups[k].length;
    }).sort(function (a, b) { return Number(a) - Number(b); });
    var layers = keys.map(function (k) { return groups[k].sort(byName); });
    var out = orderLayers(layers, conns.map(function (c) {
      return [c.from, c.to];
    }));
    /* 交叉优化会把两个长视频的段在同一列里交替排开——收尾按项目收成
       连续段（段内保持优化后的相对序），分组优先于少几对交叉。 */
    out = out.map(function (layer) { return partitionStudio(layer); });
    /* 用户 2026-11-12「空节点排在最左侧，不要混进里面」：无连线的孤立列排最前。
       它们没有边，不参与交叉计算，放哪都不影响线。 */
    if (groups.iso && groups.iso.length) out.unshift(groups.iso.sort(byName));
    return out;
  }

  function fitAllLike(s, boxFn) {
    var measure = boxFn || boxOf;
    var h = window.__h3;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
    (s.nodes || []).forEach(function (o) {
      if (typeof o.x !== 'number' || typeof o.y !== 'number') return;
      x0 = Math.min(x0, o.x); y0 = Math.min(y0, o.y);
      var b = measure(o);
      x1 = Math.max(x1, o.x + b.w);
      y1 = Math.max(y1, o.y + b.h);
      n++;
    });
    if (!n || !h || !h.applyView) return;
    var vw = Math.max(innerWidth, 640), vh = Math.max(innerHeight - 120, 360);
    var sc = Math.min(vw / (x1 - x0 + 160), vh / (y1 - y0 + 160), 1);
    sc = Math.max(sc, 0.1);
    h.state.view = {
      x: (vw - (x1 - x0) * sc) / 2 - x0 * sc,
      y: 60 + (vh - (y1 - y0) * sc) / 2 - y0 * sc,
      s: sc
    };
    try { h.applyView(); } catch (e) { }
  }

  /* —— 卡片整框（排版唯一口径）——
     基线绘制只认 cardW / cardH（h3-canvas.js 的 rectOf → cardSize），n.w/n.h 不参与
     绘制；但三个模板（紧凑 / 网络 / 分区）都在按 n.w/n.h 算行列，还把 332×220 写回
     所有图片节点。竖版卡实际是 249×356（3:4）或 187×356（9:16），却按 220 走行距，
     每张都压住下一张 136px —— 2026-12-10 用户「排版里面对竖版支持不太好」。
     尺寸算法只留一份：media-fit 的 __mf.cardBox；这里的兜底只在脚本尚未执行时用到。 */
  var HEAD_H = 24;
  function boxOf(n) {
    var mf = window.__mf;
    if (mf && mf.cardBox) return mf.cardBox(n);
    var w = Number(n.cardW) > 0 ? Number(n.cardW) : (Number(n.w) || 332);
    var h = Number(n.cardH) > 0 ? Number(n.cardH) : Math.max(100, (Number(n.h) || 220) - HEAD_H);
    return { w: w, h: h + HEAD_H };
  }

  /* 落位时顺手把 w/h 同步成整框：绘制虽然不读它们，但 settle() 与旧读法会读，
     两边同值，下一轮才不会又按旧尺寸互相推挤。 */
  function place(n, x, y) {
    var b = boxOf(n);
    n.x = x; n.y = y;
    n.w = b.w; n.h = b.h;
  }

  /* 竖排：每列 per 张，行距按每张卡自己的整框走，列宽取列内最宽。
     apply 为假时只量不写（分区排版要先用同一套算法算格子尺寸）。 */
  function packCols(list, x0, y0, per, G, apply) {
    var i = 0, x = x0, W = 0, H = 0;
    var step = Math.max(1, per);
    while (i < list.length) {
      var chunk = list.slice(i, i + step);
      var cw = 0, y = y0;
      chunk.forEach(function (n) {
        var b = boxOf(n);
        cw = Math.max(cw, b.w);
        if (apply) place(n, x, y);
        y += b.h + G;
      });
      H = Math.max(H, y - G - y0);
      W = x - x0 + cw;
      x += cw + G;
      i += step;
    }
    return { w: W, h: H };
  }

  /* 横排：每行 per 张，列宽在整块内按列对齐、行距按本行最高卡走。 */
  function packRows(list, x0, y0, per, G, apply) {
    var step = Math.max(1, per), colW = [], chunks = [], i = 0;
    while (i < list.length) { chunks.push(list.slice(i, i + step)); i += step; }
    chunks.forEach(function (chunk) {
      chunk.forEach(function (n, k) {
        colW[k] = Math.max(colW[k] || 0, boxOf(n).w);
      });
    });
    var y = y0, W = 0, H = 0;
    chunks.forEach(function (chunk) {
      var x = x0, rowH = 0;
      chunk.forEach(function (n, k) {
        var b = boxOf(n);
        if (apply) place(n, x, y);
        x += colW[k] + G;
        rowH = Math.max(rowH, b.h);
      });
      W = Math.max(W, x - G - x0);
      y += rowH + G;
      H = y - G - y0;
    });
    return { w: W, h: H };
  }

  function heightOf(n) { return boxOf(n).h; }

  /* —— 长视频分块落位（模板排版收尾）——
     分类/分镜网格/逐镜检查是按类型摆的，长视频资产与分镜会被拆到不同
     区域、两个项目的段还会共用一张网格。收尾把每个长视频收成自己一
     块：资产一列在左、分镜按段序网格在右，块与块纵向大空档分开；
     整摞避开非长视频节点（压上就落到它们下方），不搬别人的卡。
     只出坐标的 plan 与落位分开，探针可单测。 */
  var STUDIO_GAP = 140, STUDIO_COLS = 4;
  function studioBlockPlan(s) {
    var projects = studioProjects(s);
    if (!projects.length) return { at: [], blocks: [] };
    var G = 18, blocks = [], at = [];
    var originX = Math.min.apply(null, projects.map(function (p) { return p.minX; }));
    var originY = Math.min.apply(null, projects.map(function (p) { return p.minY; }));
    var cursorY = 0, totalW = 0;
    projects.forEach(function (p) {
      var local = [], assetBox = packCols(p.assets, 0, 0, 99, G, false);
      var boardX = p.assets.length ? assetBox.w + 96 : 0;
      var cols = Math.max(1, Math.min(STUDIO_COLS, p.board.length || 1));
      var boardBox = packRows(p.board, 0, 0, cols, G, false);
      var otherY = Math.max(assetBox.h, boardBox.h) + (p.other.length ? G : 0);
      var otherBox = packRows(p.other, 0, 0, cols, G, false);
      var w = Math.max(assetBox.w, boardX + boardBox.w, otherBox.w);
      var h = Math.max(assetBox.h, boardBox.h,
        p.other.length ? otherY + otherBox.h : 0);
      /* 先量后摆：packCols/packRows 只读模式量尺寸，落位坐标自己算，
         避免量一遍摆一遍时读到刚改过的坐标。 */
      var y = 0;
      p.assets.forEach(function (n) {
        local.push({ n: n, x: 0, y: y }); y += boxOf(n).h + G;
      });
      var colW = [], rows = [], i;
      for (i = 0; i < p.board.length; i += cols) rows.push(p.board.slice(i, i + cols));
      rows.forEach(function (row) {
        row.forEach(function (n, k) {
          colW[k] = Math.max(colW[k] || 0, boxOf(n).w);
        });
      });
      var by = 0;
      rows.forEach(function (row) {
        var bx = boardX, rowH = 0;
        row.forEach(function (n, k) {
          local.push({ n: n, x: bx, y: by });
          bx += colW[k] + G;
          rowH = Math.max(rowH, boxOf(n).h);
        });
        by += rowH + G;
      });
      var ox = 0;
      p.other.forEach(function (n) {
        local.push({ n: n, x: ox, y: otherY });
        ox += boxOf(n).w + G;
      });
      blocks.push({ pid: p.pid, title: p.title, x: 0, y: cursorY, w: w, h: h });
      local.forEach(function (it) {
        at.push({ n: it.n, x: it.x, y: cursorY + it.y });
      });
      totalW = Math.max(totalW, w);
      cursorY += h + STUDIO_GAP;
    });
    var totalH = cursorY - STUDIO_GAP;
    /* 整摞与非长视频节点撞了就落到它们下方（模板刚摆好的别家卡不动） */
    var others = (s.nodes || []).filter(function (n) {
      return n && !n.hidden && !studioPid(n);
    });
    var hits = others.some(function (n) {
      var b = boxOf(n), nx = Number(n.x) || 0, ny = Number(n.y) || 0;
      return originX < nx + b.w + 24 && nx < originX + totalW + 24
        && originY < ny + b.h + 24 && ny < originY + totalH + 24;
    });
    if (hits && others.length) {
      originY = Math.max.apply(null, others.map(function (n) {
        return (Number(n.y) || 0) + boxOf(n).h;
      })) + STUDIO_GAP;
    }
    at.forEach(function (it) { it.x += originX; it.y += originY; });
    blocks.forEach(function (b) { b.x += originX; b.y += originY; });
    return { at: at, blocks: blocks };
  }

  /* 自动建组：与后端 studio_canvas_layout.ensure_group 同一口径——
     确定性组 id、只认领无组节点、手动解组（dismissed）后不重建。
     老画布同步时没建组的，排版/打开画布时补上，位置一像素不动。 */
  var STUDIO_COLORS = ['#6f8dff', '#39b98a', '#e79a3c', '#b483ff', '#ef6b8a', '#3fb6d8'];
  function studioGroupId(pid) {
    /* 手动长视频组与导演台组分开命名空间，id 仍确定性（重复建组认同一组） */
    if (isManualPid(pid)) {
      return 'grp_longform_' + String(pid).slice(7)
        .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    }
    return 'grp_studio_' + String(pid).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  }
  function ensureStudioGroups(s) {
    if (!s || !s.canvas) return 0;
    var projects = studioProjects(s);
    if (!projects.length) return 0;
    var set = s.canvas.settings || (s.canvas.settings = {});
    var dismissed = set.studioGroupDismissed || {};
    var groups = Array.isArray(set.canvasGroups)
      ? set.canvasGroups : (set.canvasGroups = []);
    var changed = 0;
    projects.forEach(function (p) {
      if (dismissed[p.pid]) return;
      var gid = studioGroupId(p.pid);
      var mine = groups.find(function (g) {
        return g && (g.id === gid || g.studioProjectId === p.pid);
      }) || null;
      var elsewhere = {};
      groups.forEach(function (g) {
        if (g && g !== mine) {
          (g.nodeIds || []).forEach(function (id) { elsewhere[id] = 1; });
        }
      });
      var live = {};
      (s.nodes || []).forEach(function (n) { if (n && n.id) live[n.id] = 1; });
      var keep = mine ? (mine.nodeIds || []).filter(function (id) {
        return live[id];
      }) : [];
      p.nodes.forEach(function (n) {
        if (keep.indexOf(n.id) < 0 && !elsewhere[n.id]) keep.push(n.id);
      });
      if (!keep.length) return;
      var name = p.title ? p.title + ' · 长视频' : '长视频';
      if (!mine) {
        var used = {};
        groups.forEach(function (g) { if (g) used[g.color] = 1; });
        var color = STUDIO_COLORS.find(function (c) { return !used[c]; })
          || STUDIO_COLORS[groups.length % STUDIO_COLORS.length];
        var grp = {
          id: gid, name: name, color: color, nodeIds: keep,
          studioProjectId: p.pid, ts: Date.now()
        };
        if (isManualPid(p.pid)) grp.longformNodeId = String(p.pid).slice(7);
        groups.push(grp);
        changed += 1;
      } else if (mine.id !== gid || mine.studioProjectId !== p.pid
        || (mine.nodeIds || []).join() !== keep.join()
        || (!mine.name || mine.name === '长视频') && name !== '长视频') {
        mine.id = gid;
        mine.studioProjectId = p.pid;
        if (isManualPid(p.pid)) mine.longformNodeId = String(p.pid).slice(7);
        mine.nodeIds = keep;
        /* 用户改过的组名不覆盖；只有空名/占位名才补标题 */
        if (!mine.name || mine.name === '长视频') mine.name = name;
        changed += 1;
      }
    });
    if (changed) {
      try { window.__grp && window.__grp.sync && window.__grp.sync(); } catch (e) { }
      try { window.__h3 && window.__h3.scheduleSave && window.__h3.scheduleSave(); } catch (e) { }
    }
    return changed;
  }

  function layoutStudioBlocks() {
    var s = h3s();
    if (!s) return [];
    var plan = studioBlockPlan(s);
    if (!plan.at.length) return [];
    var touched = [];
    plan.at.forEach(function (it) {
      if ((Number(it.n.x) || 0) !== Math.round(it.x)
        || (Number(it.n.y) || 0) !== Math.round(it.y)) touched.push(it.n);
      place(it.n, Math.round(it.x), Math.round(it.y));
    });
    ensureStudioGroups(s);
    if (touched.length) paintAll(touched);
    return touched;
  }

  /* —— 多选对齐 / 等距分布（UX 18）——
     纯函数 plan 只吃 [{id,x,y,w,h}] 出 [{id,x,y}]，可单测；落位走既有
     place()（同步 w/h）+ paintAll()（局部重绘 + 连线 + 存盘），与其它
     排版同一条通道。对齐基准是选区包围盒；分布是「等间隙」口径
     （首尾两端不动，中间按各自尺寸匀分空隙），≥3 个才有意义。 */
  function alignPlan(items, mode) {
    if (!items || items.length < 2) return [];
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    items.forEach(function (it) {
      minX = Math.min(minX, it.x); minY = Math.min(minY, it.y);
      maxX = Math.max(maxX, it.x + it.w); maxY = Math.max(maxY, it.y + it.h);
    });
    return items.map(function (it) {
      var x = it.x, y = it.y;
      if (mode === 'left') x = minX;
      else if (mode === 'center') x = (minX + maxX) / 2 - it.w / 2;
      else if (mode === 'right') x = maxX - it.w;
      else if (mode === 'top') y = minY;
      else if (mode === 'middle') y = (minY + maxY) / 2 - it.h / 2;
      else if (mode === 'bottom') y = maxY - it.h;
      return { id: it.id, x: Math.round(x), y: Math.round(y) };
    });
  }
  function distributePlan(items, axis) {
    if (!items || items.length < 3) return [];
    var horiz = axis !== 'y';
    var sorted = items.slice().sort(function (a, b) {
      return horiz ? (a.x - b.x || a.y - b.y) : (a.y - b.y || a.x - b.x);
    });
    var startOf = function (it) { return horiz ? it.x : it.y; };
    var sizeOf = function (it) { return horiz ? it.w : it.h; };
    var first = sorted[0], last = sorted[sorted.length - 1];
    var span = (startOf(last) + sizeOf(last)) - startOf(first);
    var total = sorted.reduce(function (sum, it) { return sum + sizeOf(it); }, 0);
    var gap = (span - total) / (sorted.length - 1);
    var cursor = startOf(first);
    return sorted.map(function (it) {
      var pos = cursor;
      cursor += sizeOf(it) + gap;
      return {
        id: it.id,
        x: Math.round(horiz ? pos : it.x),
        y: Math.round(horiz ? it.y : pos)
      };
    });
  }
  function selectionItems(ids) {
    var s = h3s();
    if (!s) return [];
    var byId = {};
    (s.nodes || []).forEach(function (n) { if (n && n.id) byId[n.id] = n; });
    return (ids || []).map(function (id) { return byId[id]; }).filter(Boolean)
      .map(function (n) {
        var b = boxOf(n);
        return { id: n.id, node: n, x: Number(n.x) || 0, y: Number(n.y) || 0, w: b.w, h: b.h };
      });
  }
  function applyPlan(items, plan) {
    var byId = {};
    items.forEach(function (it) { byId[it.id] = it.node; });
    var touched = [];
    plan.forEach(function (p) {
      var n = byId[p.id];
      if (!n) return;
      if ((Number(n.x) || 0) !== p.x || (Number(n.y) || 0) !== p.y) touched.push(n);
      place(n, p.x, p.y);
    });
    if (touched.length) paintAll(touched);
    return touched.length;
  }
  var ALIGN_LABEL = {
    left: '左对齐', center: '水平居中', right: '右对齐',
    top: '顶对齐', middle: '垂直居中', bottom: '底对齐'
  };
  function alignSelection(ids, mode) {
    var items = selectionItems(ids);
    if (items.length < 2 || !ALIGN_LABEL[mode]) return 0;
    var moved = applyPlan(items, alignPlan(items, mode));
    toastOf(moved ? '已' + ALIGN_LABEL[mode] + ' ' + items.length + ' 个节点'
      : '已经是' + ALIGN_LABEL[mode] + '了');
    return moved;
  }
  function distributeSelection(ids, axis) {
    var items = selectionItems(ids);
    if (items.length < 3) {
      toastOf('等距分布要选中至少 3 个节点', true);
      return 0;
    }
    var moved = applyPlan(items, distributePlan(items, axis));
    toastOf(moved ? '已' + (axis === 'y' ? '垂直' : '水平') + '等距分布 '
      + items.length + ' 个节点' : '已经等距了');
    return moved;
  }

  function networkLayout() {
    var s = h3s();
    if (!s) { toastOf('画布还没准备好，稍后再试', true); return; }
    if (hasGroupBlocks(s)) { groupLayout('network'); return; }
    var cols = netColumns(s);
    if (!cols.length) return;
    /* 2026-11-15：网络排版以前只改坐标不记规范，刷新后新派生节点无从遵循。
       与区域排版一样把当前规范落进画布 settings，随画布存盘。 */
    s.canvas.settings = Object.assign({}, s.canvas.settings || {}, { layout: 'network' });
    var GX = 96, GY = 30, touched = [];
    /* 先量：每列宽 = 列内最宽卡（整框），列高 = 列内累计高；竖版卡按 356 记，不按 220 */
    var met = cols.map(function (list) {
      var w = 0, hh = 0;
      list.forEach(function (n) {
        var b = boxOf(n);
        w = Math.max(w, b.w);
        hh += b.h + GY;
      });
      return { w: w, h: hh - GY };
    });
    var xs = [], x = 0;
    met.forEach(function (m) { xs.push(x); x += m.w + GX; });
    var centers = {};
    /* 列内先按顺序贴紧排（高度不变、不重叠），再整列平移到「上游邻居中心的中位数」——
       交叉数由列内顺序决定（上一步已按中位数法压到最低），这一步只缩短连线长度，
       同时保留原来「一列一条”的紧凑观感，不会把卡片拉得七零八落。 */
    cols.forEach(function (list, ci) {
      var y = 0;
      list.forEach(function (n) {
        place(n, xs[ci], y);
        y += heightOf(n) + GY;
      });
      if (ci > 0) {
        var deltas = [];
        list.forEach(function (n) {
          var ps = (s.connections || []).filter(function (c) {
            return c.to === n.id && centers[c.from] != null;
          }).map(function (c) { return centers[c.from]; });
          if (!ps.length) return;
          deltas.push(medOfIndices(ps) - (n.y + heightOf(n) / 2));
        });
        if (deltas.length) {
          var minY = Math.min.apply(null, list.map(function (n) { return n.y; }));
          var dy = Math.max(medOfIndices(deltas), -minY);
          list.forEach(function (n) { n.y = Math.round(n.y + dy); });
        }
      }
      list.forEach(function (n) {
        centers[n.id] = n.y + heightOf(n) / 2;
        touched.push(n);
      });
    });
    paintAll(touched);
    reflowShotPaint(s);
    fitAllLike(s);
    ensureStudioGroups(s);
    toastOf('已按连线关系排成网络');
  }

  /* —— 阵列排版 ——
     用户 2026-12-12「排版需要优化，比如这个图片节点 15 怎么和原图离这么远，
     其他图片也都类似；学习 [另一张画布] 的排版，加一个类似的模板」。
     要学的是那张画布的观感：**成块的等距阵列**——同一族的卡片竖成几列、列与列
     等距、行贴着上游那张卡对齐，块与块之间留固定空隙，而不是一条被挤到画布
     底下的长蛇（实测本画布有 26/33 条连线的竖直落差 >200px，最远 2602px）。

     口径：
       · 只搬图片/输出节点（视频生成、音频、提示词有自己的模板，不掺和）；
       · 一族 = 一张没有图片上游的图 + 它的全部图片后代。族内按深度分列
         （源在左，派生依次向右），列宽取该列最宽的卡，兄弟按原来的上下顺序
         从上往下叠，每张卡的上缘贴住它父卡的上缘；
       · 族按原来的阅读顺序（上→下、左→右）打包成行，每行不超过 LIMIT 宽；
       · 整块落到原内容左上角，排完顺便适配视图（和网络排版一样）。
     区块尺寸先算后写（arrayPlan 只出坐标不落盘），所以「量」和「摆」不会
     因为兄弟排序读的是刚被改过的 y 而分叉。 */
  /* 列距 / 行距 / 块高。列宽不写死：每一档深度一列，列宽取这一列最宽的卡，
     所以竖版（187/249）与横版（332）混排时列与列仍然等距、等宽对齐。
     块高管「一屏装得下」：一族一族往里塞，塞满就换下一块——参考画布那种
     「几块并排、块内几列几行」的阵列就是这么来的，不是一条几米长的竖蛇。 */
  var ARR = { col: 72, row: 28, blockH: 2400, blockX: 160 };

  /* 多节点分组判定（分组排版的路由闸门）：画布 settings.canvasGroups 里存在
     至少 2 个可见成员的组 → 排版按「整组 = 一个块」走，不再逐节点拆散。
     自包含、不依赖后面的分组引擎：阵列探针只切到「区域排版」之前也能跑。 */
  function hasGroupBlocks(s) {
    var set = (s && s.canvas && s.canvas.settings) || {};
    var gs = Array.isArray(set.canvasGroups) ? set.canvasGroups : [];
    if (!gs.length) return false;
    var live = {};
    (s.nodes || []).forEach(function (n) { if (n && !n.hidden) live[n.id] = 1; });
    for (var i = 0; i < gs.length; i++) {
      var ids = gs[i] && Array.isArray(gs[i].nodeIds) ? gs[i].nodeIds : [];
      var c = 0;
      for (var k = 0; k < ids.length; k++) if (live[ids[k]]) c++;
      if (c >= 2) return true;
    }
    return false;
  }

  /* 一组 = **一个连通块**（按连线无向连通），不是「一张源图 + 它的后代」。
     12-12 第二次返工（用户截图「有些左侧的节点放右边，最好遵循左右节点关系」）：
     按「第一条上游」分族时，多上游的分镜节点（H3-C07 同时吃两张图）只归到其中
     一族，另一族那张图就被排到它右边 —— 连线反着走，看起来就是左侧的卡跑到右侧。
     连通块内所有连线都在块内，深度按**全部上游**算（depth = max(上游 depth) + 1），
     下游必定落在它每一个上游的右边，空间关系不会倒置。

     返回 { root, members, depth, ups }：members 按 (深度, 原 y, 原 x) 排好，
     父一定在子前面；ups 是 id → 全部上游 id 的映射，落位时读它对齐行。 */
  function arrayGroups(s) {
    var nodes = (s.nodes || []).filter(function (n) { return n && !n.hidden; });
    var byId = {}, adj = {}, ups = {}, downs = {}, edges = [];
    nodes.forEach(function (n) { byId[n.id] = n; });
    (s.connections || []).forEach(function (c) {
      if (!c || !byId[c.from] || !byId[c.to] || c.from === c.to) return;
      (adj[c.from] = adj[c.from] || []).push(c.to);
      (adj[c.to] = adj[c.to] || []).push(c.from);
      (ups[c.to] = ups[c.to] || []).push(c.from);
      (downs[c.from] = downs[c.from] || []).push(c.to);
      edges.push([c.from, c.to]);
    });
    /* 同一长视频的节点先并成一个连通块：没连线的段节点（资产没挂上、
       单独同步的段）也归自己项目，不许散成单卡被打包到别的长视频下。 */
    var byPid = {};
    nodes.forEach(function (n) {
      var pid = studioPid(n);
      if (!pid) return;
      if (byPid[pid]) {
        (adj[byPid[pid]] = adj[byPid[pid]] || []).push(n.id);
        (adj[n.id] = adj[n.id] || []).push(byPid[pid]);
      } else {
        byPid[pid] = n.id;
      }
    });
    var seen = {}, groups = [];
    nodes.forEach(function (n) {
      if (seen[n.id]) return;
      var members = [], q = [n.id];
      seen[n.id] = 1;
      while (q.length && members.length < 1000) {
        var id = q.shift();
        members.push(byId[id]);
        (adj[id] || []).forEach(function (k) {
          if (seen[k]) return;
          seen[k] = 1;
          q.push(k);
        });
      }
      groups.push({ root: n, members: members, ups: ups, downs: downs, edges: edges });
    });
    groups.forEach(function (g) {
      g.depth = depthsOf(g.members, ups);
      g.layers = arrayOrder(g);
      /* 长视频块内层内按段序：交叉优化排出的顺序让位给段序可读性 */
      var pid = studioPid(g.members[0]);
      g.studioPid = (pid && g.members.every(function (n) {
        return studioPid(n) === pid;
      })) ? pid : '';
      if (g.studioPid) {
        g.layers.forEach(function (L) {
          L.sort(function (a, b) {
            return studioStageRank(a) - studioStageRank(b)
              || studioOrder(a) - studioOrder(b);
          });
        });
      }
      g.members = [];
      g.layers.forEach(function (L) {
        L.forEach(function (n) { g.members.push(n); });
      });
      g.root = g.members[0] || g.root;
    });
    return groups;
  }

  /* —— 层内排序：交叉与「回头」一起压 ——
     12-12 第三次返工（用户「减少交叉以及节点回头」）。上一版按**原 y** 重心排一遍
     就算完，落位却用「父里最靠下那张」定行：排序依据和落位依据不是同一个量——
     排序说「这张在中间」，落位把它压到列尾，交叉自然治不掉（真实画布实测 31 对
     交叉、14 条连线斜穿别的卡）。现在排序和落位共用同一份坐标，按真实位置记分：

       · 记分 = 交叉对数 × 1e6 + 连线竖直总长（交叉是硬指标；长度是软指标，
         长连线会斜穿别的列，看着就像「节点回头」）；
       · 三个动作轮流做到收敛：**下扫**（层内按上游落位重心排）、**上扫**（按下游
         重心排：一张源图带几个派生时源图挪到派生中间）、**相邻换位**（逐对试着换，
         变好就留）；
       · 每轮记一次分，只留最好的那份 —— 局部搜索会某一轮反而变差，留最好兜住；
       · 落位仍走 arrayPlan（同一份），所以这里定的顺序就是线上看到的顺序。 */

  var ORDER_SWEEPS = 6;
  /* 进局部搜索的门槛：记分是 O(边²)，1500 条边一次记分就是百万次判交 —— 几百张卡的
     画布会把「点一下排版」卡死。超过就走「一趟重心排序」（不数交叉，只按上游重心排），
     宁可不最优，也不能让交互卡住。真实画布 32 边 / 36 张走得是全量优化。 */
  var ORDER_MAX_EDGES = 120;

  function arrayOrder(g) {
    var maxD = 0, layers = [], d, sweep, sc;
    g.members.forEach(function (n) { maxD = Math.max(maxD, g.depth[n.id] || 0); });
    if (g.edges.length > ORDER_MAX_EDGES) return enforceShotLayers(roughLayers(g, maxD, layers));
    for (d = 0; d <= maxD; d++) layers.push([]);
    g.members.forEach(function (n) { layers[g.depth[n.id] || 0].push(n); });
    layers.forEach(function (L) {
      L.sort(function (a, c) {
        return shotCmp(a, c) || (Number(a.y) || 0) - (Number(c.y) || 0)
          || (Number(a.x) || 0) - (Number(c.x) || 0) || (a.id < c.id ? -1 : 1);
      });
    });
    var best = layers.map(function (L) { return L.slice(); });
    var bestScore = arrayScore(layers, g).score;
    for (sweep = 0; sweep < ORDER_SWEEPS; sweep++) {
      for (d = 1; d <= maxD; d++) arraySweep(layers, d, g, g.ups);
      for (d = maxD - 1; d >= 0; d--) arraySweep(layers, d, g, g.downs);
      for (d = 0; d <= maxD; d++) arrayTranspose(layers, d, g);
      sc = arrayScore(layers, g).score;
      if (sc < bestScore) {
        bestScore = sc;
        best = layers.map(function (L) { return L.slice(); });
      }
    }
    return enforceShotLayers(best);
  }

  /* 大图的退路：一趟重心排序（按上游原始 y 的平均），不数交叉。
     只为「别卡住」，观感够用；小图走全量优化。 */
  function roughLayers(g, maxD, layers) {
    var d, i, byId = {}, key = {};
    g.members.forEach(function (n) { byId[n.id] = n; });
    for (d = 0; d <= maxD; d++) layers.push([]);
    g.members.forEach(function (n) {
      layers[g.depth[n.id] || 0].push(n);
      var ps = g.ups[n.id] || [], sum = 0, cnt = 0;
      for (i = 0; i < ps.length; i++) {
        if (!byId[ps[i]]) continue;
        sum += Number(byId[ps[i]].y) || 0;
        cnt += 1;
      }
      key[n.id] = cnt ? sum / cnt : (Number(n.y) || 0);
    });
    layers.forEach(function (L) {
      L.sort(function (a, c) {
        return shotCmp(a, c) || key[a.id] - key[c.id]
          || (Number(a.y) || 0) - (Number(c.y) || 0) || (a.id < c.id ? -1 : 1);
      });
    });
    return layers;
  }

  /* 一趟横扫：第 d 层按「对面那层」的落位重心重排；重排后记分变差就整层还原。 */
  function arraySweep(layers, d, g, nb) {
    var L = layers[d];
    if (!L || L.length < 2) return;
    var before = L.slice(), pos = arrayScore(layers, g).pos, s0 = arrayScore(layers, g).score;
    var key = {};
    L.forEach(function (n) {
      var ps = nb[n.id] || [], sum = 0, cnt = 0, i;
      for (i = 0; i < ps.length; i++) {
        if (!pos[ps[i]]) continue;
        sum += pos[ps[i]].y;
        cnt += 1;
      }
      key[n.id] = cnt ? sum / cnt : (pos[n.id] ? pos[n.id].y : 0);
    });
    L.sort(function (a, c) {
      return shotCmp(a, c) || key[a.id] - key[c.id]
        || (Number(a.y) || 0) - (Number(c.y) || 0) || (a.id < c.id ? -1 : 1);
    });
    if (arrayScore(layers, g).score > s0) {
      for (var i = 0; i < L.length; i++) L[i] = before[i];
    }
  }

  /* 相邻换位（转置）：逐对试着换，变好就留 —— 横扫只能整层重排，换位能修
     「一两个卡位置错」的局部问题（横扫会被整体重心平均掉）。 */
  function arrayTranspose(layers, d, g) {
    var L = layers[d], round = 0, improved = true, k, s0, t;
    if (!L || L.length < 2) return;
    while (improved && round < 6) {
      improved = false;
      round += 1;
      for (k = 0; k + 1 < L.length; k++) {
        /* 镜头序是硬约束：同父/跨父子视频节点不参与局部换位 */
        if (shotOf(L[k]) || shotOf(L[k + 1])) continue;
        s0 = arrayScore(layers, g).score;
        t = L[k]; L[k] = L[k + 1]; L[k + 1] = t;
        if (arrayScore(layers, g).score >= s0) {
          t = L[k]; L[k] = L[k + 1]; L[k + 1] = t;
        } else {
          improved = true;
        }
      }
    }
  }

  /* 记分：按 arrayOrder 给的层序真摆一遍（列位用等距假坐标，交叉的拓扑
     关系与真实列宽无关），再数交叉对、累加竖直落差。 */
  function arrayScore(layers, g) {
    var xs = {}, flat = [], d, i, j;
    for (d = 0; d < layers.length; d++) {
      xs[d] = d * 1000;
      layers[d].forEach(function (n) { flat.push(n); });
    }
    var plan = arrayPlan([{ members: flat, depth: g.depth, ups: g.ups }], xs, {});
    var pos = {}, len = 0;
    plan.at.forEach(function (it) {
      var b = boxOf(it.n);
      pos[it.n.id] = { x: xs[g.depth[it.n.id] || 0] + b.w / 2, y: it.y + b.h / 2 };
    });
    var cross = 0, n = g.edges.length;
    for (i = 0; i < n; i++) {
      var a1 = pos[g.edges[i][0]], b1 = pos[g.edges[i][1]];
      if (!a1 || !b1) continue;
      len += Math.abs(b1.y - a1.y);
      for (j = i + 1; j < n; j++) {
        var a2 = pos[g.edges[j][0]], b2 = pos[g.edges[j][1]];
        if (!a2 || !b2) continue;
        if (g.edges[i][0] === g.edges[j][0] || g.edges[i][1] === g.edges[j][1]) continue;
        if (wireCross(a1, b1, a2, b2)) cross += 1;
      }
    }
    return { cross: cross, score: cross * 1e6 + len, pos: pos };
  }

  /* 两段直线上是否真相交（按端点分居两侧判，共端点不算——共端点的线天然挨着） */
  function wireCross(p1, p2, p3, p4) {
    var d1 = wireSide(p3, p4, p1), d2 = wireSide(p3, p4, p2);
    var d3 = wireSide(p1, p2, p3), d4 = wireSide(p1, p2, p4);
    return d1 * d2 < 0 && d3 * d4 < 0;
  }

  function wireSide(a, c, p) {
    return (c.x - a.x) * (p.y - a.y) - (c.y - a.y) * (p.x - a.x);
  }

  /* 深度 = 到最近上游的距离（取全部上游里最深的那个 +1）。
     画布连线上不该有环；真出现环时靠 maxPass 兜住，深度最多涨到 maxPass-1。 */
  function depthsOf(members, ups) {
    var d = {}, pass, changed = true;
    members.forEach(function (n) { d[n.id] = 0; });
    for (pass = 0; pass < 64 && changed; pass++) {
      changed = false;
      members.forEach(function (n) {
        var ps = ups[n.id] || [], want = 0;
        for (var i = 0; i < ps.length; i++) {
          if (d[ps[i]] == null) continue;
          want = Math.max(want, d[ps[i]] + 1);
        }
        if (want > d[n.id]) { d[n.id] = want; changed = true; }
      });
    }
    return d;
  }

  /* 列位：每一档深度一列，列宽取这一组里该档最宽的卡。
     12-12 第二次返工后按**组**现算（调用方一组一组传）：组就是连通块，块内
     列等距才是观感；跨组对齐没意义——两组之间本来就没有连线。 */
  function arrayCols(groups) {
    var colW = {}, maxD = 0, i, j;
    for (i = 0; i < groups.length; i++) {
      var mem = groups[i].members, dpm = groups[i].depth;
      for (j = 0; j < mem.length; j++) {
        var d0 = dpm[mem[j].id] || 0;
        colW[d0] = Math.max(colW[d0] || 0, boxOf(mem[j]).w);
        maxD = Math.max(maxD, d0);
      }
    }
    var xs = {}, x = 0;
    for (i = 0; i <= maxD; i++) {
      xs[i] = x;
      x += (colW[i] || 0) + ARR.col;
    }
    return { xs: xs, colW: colW, width: Math.max(0, x - ARR.col), maxD: maxD };
  }

  /* 只出坐标（不落盘）：一列里一张卡尽量落在它父卡的那一行上，被前面的占住就
     往下顺延——父子上沿齐平是这套排版的签名（用户指的那张参考画布就是这个
     观感：同一行齐平、列与列等距）。
     `cursor` 是「每一列下一个能用的 y」，调用方给空对象就是从头排一块。 */
  function arrayPlan(groups, xs, cursor) {
    var placedY = {}, at = [], height = 0;
    groups.forEach(function (g) {
      g.members.forEach(function (n) {
        var d = g.depth[n.id] || 0;
        var b = boxOf(n);
        var ps = g.ups[n.id] || [], py = 0;
        for (var q = 0; q < ps.length; q++) {
          if (placedY[ps[q]] != null) py = Math.max(py, placedY[ps[q]]);
        }
        var y = Math.max(py, cursor[d] || 0);
        placedY[n.id] = y;
        cursor[d] = y + b.h + ARR.row;
        at.push({ n: n, x: xs[d], y: y });
        height = Math.max(height, y + b.h);
      });
    });
    return { at: at, height: height };
  }

  /* 阵列只搬图片/输出节点，视频、音频、提示词留在原地——那些卡要是正好落在
     阵列这块地里，整块阵就会压上去（12-12 实测：音频卡和视频节点被压在半透明
     卡下面）。按包围盒挪整块：先原位，压上就退到它们下方，再不行退到右侧。 */
  function arrayFreeSpot(s, at, w, h, x0, y0) {
    var moved = {};
    at.forEach(function (a) { moved[a.n.id] = 1; });
    var left = Infinity, right = -Infinity, bottom = -Infinity;
    (s.nodes || []).forEach(function (n) {
      if (!n || moved[n.id]) return;
      var b = boxOf(n), nx = Number(n.x) || 0, ny = Number(n.y) || 0;
      left = Math.min(left, nx);
      right = Math.max(right, nx + b.w);
      bottom = Math.max(bottom, ny + b.h);
    });
    var hits = function (px, py) {
      return (s.nodes || []).some(function (n) {
        if (!n || moved[n.id]) return false;
        var b = boxOf(n), nx = Number(n.x) || 0, ny = Number(n.y) || 0;
        return px < nx + b.w + 24 && nx < px + w + 24 &&
          py < ny + b.h + 24 && ny < py + h + 24;
      });
    };
    var tries = [{ x: x0, y: y0 }];
    if (isFinite(bottom)) tries.push({ x: x0, y: bottom + ARR.blockX });
    if (isFinite(right)) {
      tries.push({ x: right + ARR.blockX, y: y0 });
      tries.push({ x: right + ARR.blockX, y: isFinite(bottom) ? bottom + ARR.blockX : y0 });
    }
    for (var i = 0; i < tries.length; i++) {
      if (!hits(tries[i].x, tries[i].y)) return tries[i];
    }
    return tries[0];
  }

  function arrayLayout() {
    var s = h3s();
    if (!s) { toastOf('画布还没准备好，稍后再试', true); return; }
    /* 有分组：整组作为块组合排版，不把同组节点拆进不同连通块列 */
    if (hasGroupBlocks(s)) return groupLayout('array');
    var groups = arrayGroups(s);
    if (!groups.length) { toastOf('画布上没有图片节点', true); return; }
    var x0 = Infinity, y0 = Infinity;
    groups.forEach(function (g) {
      var sy = Infinity, sx = Infinity;
      g.members.forEach(function (n) {
        sy = Math.min(sy, Number(n.y) || 0);
        sx = Math.min(sx, Number(n.x) || 0);
      });
      g.sortY = sy;
      g.sortX = sx;
      x0 = Math.min(x0, sx);
      y0 = Math.min(y0, sy);
    });
    if (!isFinite(x0) || !isFinite(y0)) { x0 = 0; y0 = 0; }
    /* 阅读顺序：先上后下、再左后右；长视频子节点块按镜头序优先 */
    groups.sort(function (a, c) {
      return shotCmp(a.root, c.root) || a.sortY - c.sortY || a.sortX - c.sortX;
    });
    var cols = arrayCols(groups);
    /* 切块：一族一族往当前块里试，装不下就另起一块（先试后定，不写坐标）。
       装不下的是**这一族本身**，换块后必须重试它——用 for + continue 会把这一族
       直接丢掉（12-12 探针实测 18 张只排了 12 张，剩下那族留在原地，整块阵列
       还被 arrayFreeSpot 推下去 1604px）。 */
    var blocks = [], cur = [], cursor = {}, i = 0;
    while (i < groups.length) {
      var trial = {}, k;
      for (k in cursor) trial[k] = cursor[k];
      arrayPlan([groups[i]], cols.xs, trial);
      var h = 0;
      for (k in trial) h = Math.max(h, trial[k]);
      /* 长视频组独占一块：不与别的组同列上下拼（那正是「排到其他
         长视频节点下」），也不让别的组拼进它的块里。 */
      var ownBlock = groups[i].studioPid
        || cur.some(function (g) { return g.studioPid; });
      if (cur.length && (h > ARR.blockH || ownBlock)) {
        blocks.push(cur);
        cur = [];
        cursor = {};
        continue;                       /* 这一族在新块里从块顶重新试 */
      }
      cur.push(groups[i]);
      cursor = trial;
      i += 1;
    }
    if (cur.length) blocks.push(cur);
    /* 落位：块从左往右摆，每块内部从块顶往下排。
       列位**按块现算**（12-12 真实画布实测）：全局统一列宽时，一块里只要有一族
       深到 4 档，每块都得按 1206px 预留，1 张卡的块后面空出 1366px —— 页面上就是
       「一张卡孤零零在左、下一块隔了半屏」。块内等距这一条才是观感，跨块对齐不要了。 */
    var at = [], bx = 0, touched = [], usedCols = [];
    blocks.forEach(function (list) {
      var bcols = arrayCols(list);
      usedCols.push(bcols);
      var plan = arrayPlan(list, bcols.xs, {});
      plan.at.forEach(function (it) { at.push({ n: it.n, x: bx + it.x, y: it.y }); });
      bx += bcols.width + ARR.blockX;
    });
    var totalW = Math.max(0, bx - ARR.blockX), totalH = 0;
    at.forEach(function (a) { totalH = Math.max(totalH, a.y + boxOf(a.n).h); });
    var spot = arrayFreeSpot(s, at, totalW, totalH, x0, y0);
    at.forEach(function (a) {
      place(a.n, Math.round(spot.x + a.x), Math.round(spot.y + a.y));
      touched.push(a.n);
    });
    s.canvas.settings = Object.assign({}, s.canvas.settings || {}, { layout: 'array' });
    paintAll(touched);
    reflowShotPaint(s);
    fitAllLike(s);
    ensureStudioGroups(s);
    toastOf('已按原图-派生排成阵列 · ' + blocks.length + ' 块 / ' + touched.length + ' 张');
    /* 门禁要验「块内列等距、块间距固定」，把用过的列位带出去（只读，不改行为） */
    return { blocks: blocks, cols: usedCols, at: at, spot: spot };
  }

  /* —— 区域排版（用户 2026-11-14「每种排列算法可以自定义排列区域，例如人物、场景、
     道具、视频等，用户可自定义画布区域方位，然后可以按照用户设置的习惯重排」）——
     把画布切成 3×3 九宫格，六类节点（场景 / 人物 / 道具 / 音频 / 视频 / 其他）各占
     一个格子，格子方位由用户点选。落位规则：
       · 每个格子内部按「每列 5 张」竖排，列宽/行高取该格内最大的卡片，整格尺寸自算；
       · 三列宽、三行高分别取该列/行里最宽最高的格子——内容多只会把整行撑高，
         不会压到隔壁格子；
       · 配置存在画布 settings.layoutZones 里，随画布走；没配过就用默认方位
         （场景上、人物左、道具右、音频左下、其他下、视频右下）。
     「分类总览」在用户配过分区后也走这一套（见 compactCategory 开头）。 */
  /* 分类清单与默认方位都来自 workflows/_spec/canvas_ui.json 的 layout_zones
     （数据类清单不进前端代码：加一类、换默认格只改 JSON，代码不用动）。 */
  var ZONE_CACHE = null;
  function zoneSpec() {
    if (ZONE_CACHE) return ZONE_CACHE;
    var spec = (window.__h3 && window.__h3.uiSpec && window.__h3.uiSpec()) || {};
    var rows = Array.isArray(spec.layout_zones) ? spec.layout_zones : [];
    ZONE_CACHE = rows.map(function (r, i) {
      return {
        id: String((r && (r.key || r.id)) || ('z' + i)),
        label: String((r && (r.label || r.key)) || ''),
        cell: Number(r && r.cell)
      };
    }).filter(function (c) { return c.id && c.label; });
    return ZONE_CACHE;
  }

  function zoneDefaults() {
    var out = {};
    zoneSpec().forEach(function (c) {
      out[c.id] = (c.cell >= 0 && c.cell <= 8) ? c.cell : 7;
    });
    return out;
  }
  function zoneCfg(s) {
    var saved = (s && s.canvas && s.canvas.settings && s.canvas.settings.layoutZones) || {};
    var out = zoneDefaults();
    Object.keys(out).forEach(function (k) {
      var v = Number(saved[k]);
      if (v >= 0 && v <= 8) out[k] = v;
    });
    return out;
  }

  /* 六类分桶：与「分类总览」同一口径（场景/人物/道具/音频），视频单列，
     剩下没归类的（提示词、分集标题、空节点）进「其他」 */
  function zoneGroups(s) {
    var g = catGroups(s);
    var map = {
      scene: (g.scenes || []).slice(),
      character: (g.chars || []).slice(),
      prop: (g.props || []).slice(),
      audio: (g.audio || []).slice(),
      shot: (s.nodes || []).filter(function (n) { return n && n.type === 'minimax'; })
        .sort(function (a, c) { return shotCmp(a, c); }),
      loose: (g.loose || []).slice()
    };
    var used = {};
    Object.keys(map).forEach(function (k) {
      map[k].forEach(function (n) { used[n.id] = 1; });
    });
    (s.nodes || []).forEach(function (n) {
      if (!n || used[n.id] || n.type === 'minimax') return;
      map.loose.push(n);
      used[n.id] = 1;
    });
    /* 区域格内同样按长视频成段：视频格里两条长视频的段不交替 */
    var rank = studioRankMap(s);
    Object.keys(map).forEach(function (k) {
      map[k] = sortStudioContiguous(map[k], rank);
    });
    return map;
  }

  var ZONE_PER_COL = 5;
  /* 格子尺寸用与落位同一套算法量（packCols 的只读模式）：每列 5 张、列宽取列内
     最宽、列高按各卡自己的整框累计。以前是「格内取最大宽高再套给每张卡」，
     竖版卡被套进 332×220 的格位，画出来高 356 就压住了下一格。 */
  function zoneCellMetrics(list, G) {
    return packCols(list, 0, 0, ZONE_PER_COL, G, false);
  }

  function zoneLayout() {
    var s = h3s();
    if (!s) { toastOf('画布还没准备好，稍后再试', true); return; }
    /* 有分组：组块不拆，统一按分组组合排版（分区对跨类分组没有唯一格位） */
    if (hasGroupBlocks(s)) { groupLayout('zones'); return; }
    if (!zoneSpec().length) { toastOf('分区目录还没加载好，刷一下页面再试', true); return; }
    var cfg = zoneCfg(s);
    var groups = zoneGroups(s);
    var cells = [];
    for (var i = 0; i < 9; i++) cells.push(null);
    Object.keys(groups).forEach(function (cat) {
      var list = groups[cat];
      if (!list || !list.length) return;
      var ci = cfg[cat];
      if (!cells[ci]) cells[ci] = { nodes: [], cats: [] };
      cells[ci].nodes = cells[ci].nodes.concat(list);
      cells[ci].cats.push(cat);
    });
    var G = 22;
    var met = cells.map(function (cell, idx) {
      return cell ? zoneCellMetrics(cell.nodes, G) : { w: 0, h: 0 };
    });
    var colW = [0, 0, 0], rowH = [0, 0, 0];
    met.forEach(function (m, idx) {
      if (!m.w) return;
      var r = Math.floor(idx / 3), c = idx % 3;
      colW[c] = Math.max(colW[c], m.w);
      rowH[r] = Math.max(rowH[r], m.h);
    });
    var GAP = 56, xs = [0, 0, 0], ys = [0, 0, 0];
    for (var c = 1; c < 3; c++) {
      xs[c] = xs[c - 1] + (colW[c - 1] ? colW[c - 1] + GAP : 0);
    }
    for (var r = 1; r < 3; r++) {
      ys[r] = ys[r - 1] + (rowH[r - 1] ? rowH[r - 1] + GAP : 0);
    }
    var touched = [];
    cells.forEach(function (cell, idx) {
      if (!cell) return;
      var x0 = xs[idx % 3], y0 = ys[Math.floor(idx / 3)];
      packCols(cell.nodes, x0, y0, ZONE_PER_COL, G, true);
      cell.nodes.forEach(function (n) { touched.push(n); });
    });
    if (!touched.length) { toastOf('画布上还没有可排的节点', true); return; }
    s.canvas.settings = Object.assign({}, s.canvas.settings || {}, { layout: 'zones' });
    paintAll(touched);
    reflowShotPaint(s);
    fitAllLike(s);
    ensureStudioGroups(s);
    toastOf('已按你的分区习惯重排');
  }

  /* 区域编辑器：点一个分类，再点九宫格里的一格；目标格已有别的分类就互换。
     只改草稿，点「应用并重排」才落盘 + 重排，关掉不影响当前画布。 */
  var zoneEl = null, zoneDraft = null, zoneSel = 'scene';

  function ensureZoneStyle() {
    if (document.getElementById('ltidyZoneStyle')) return;
    var st = document.createElement('style');
    st.id = 'ltidyZoneStyle';
    st.textContent =
      '.ltz-mask{position:fixed;inset:0;z-index:2147483100;background:rgba(8,8,10,.6);' +
      'display:flex;align-items:center;justify-content:center;backdrop-filter:blur(4px)}' +
      '.ltz-mask[hidden]{display:none}' +
      '.ltz-card{width:min(560px,94vw);background:#17181d;border:1px solid rgba(120,120,130,.35);' +
      'border-radius:14px;padding:18px 18px 14px;color:#e6e6ea;font:13px/1.5 system-ui,sans-serif;' +
      'box-shadow:0 24px 60px rgba(0,0,0,.6)}' +
      '.ltz-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:4px}' +
      '.ltz-head b{font-size:14px;font-weight:600}' +
      '.ltz-head button{background:none;border:0;color:#9aa0ae;font-size:18px;cursor:pointer;line-height:1}' +
      '.ltz-tip{color:#8f94a3;font-size:12px;margin-bottom:12px}' +
      '.ltz-cats{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}' +
      '.ltz-cat{padding:4px 10px;border-radius:999px;border:1px solid rgba(255,255,255,.18);' +
      'background:transparent;color:#cfd3db;font:12px/1.4 system-ui,sans-serif;cursor:pointer}' +
      '.ltz-cat.on{background:#5b8cff;border-color:#5b8cff;color:#fff}' +
      '.ltz-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:6px}' +
      '.ltz-cell{min-height:74px;border:1px dashed rgba(255,255,255,.18);border-radius:10px;' +
      'background:rgba(255,255,255,.03);padding:6px;display:flex;flex-wrap:wrap;gap:4px;' +
      'align-content:flex-start;cursor:pointer}' +
      '.ltz-cell:hover{border-color:rgba(91,140,255,.7);background:rgba(91,140,255,.08)}' +
      '.ltz-cell em{font-style:normal;font-size:11.5px;padding:2px 8px;border-radius:999px;' +
      'background:rgba(91,140,255,.2);border:1px solid rgba(91,140,255,.45);color:#cfe0ff}' +
      '.ltz-foot{display:flex;justify-content:space-between;gap:10px;margin-top:12px}' +
      '.ltz-foot .right{display:flex;gap:8px}' +
      '.ltz-btn{padding:7px 16px;border-radius:8px;border:1px solid rgba(255,255,255,.24);' +
      'background:transparent;color:#e8e8ea;font:12.5px/1 system-ui,sans-serif;cursor:pointer}' +
      '.ltz-btn:hover{background:rgba(255,255,255,.08)}' +
      '.ltz-btn.primary{background:#5b8cff;border-color:#5b8cff;color:#fff}' +
      '.ltz-btn.primary:hover{background:#6e99ff}';
    document.head.appendChild(st);
  }

  function renderZoneEditor() {
    if (!zoneEl) return;
    var cats = zoneSpec();
    var byCell = {};
    cats.forEach(function (c) {
      var cell = zoneDraft[c.id];
      (byCell[cell] = byCell[cell] || []).push(c);
    });
    var chips = cats.map(function (c) {
      return '<button type="button" class="ltz-cat' + (zoneSel === c.id ? ' on' : '') +
        '" data-zone-cat="' + c.id + '">' + c.label + '</button>';
    }).join('');
    var cellsHtml = '';
    for (var i = 0; i < 9; i++) {
      var list = byCell[i] || [];
      cellsHtml += '<div class="ltz-cell" data-zone-cell="' + i + '">' +
        list.map(function (c) { return '<em>' + c.label + '</em>'; }).join('') + '</div>';
    }
    zoneEl.querySelector('.ltz-cats').innerHTML = chips;
    zoneEl.querySelector('.ltz-grid').innerHTML = cellsHtml;
  }

  function moveZone(cat, cell) {
    var from = zoneDraft[cat];
    if (from === cell) return;
    var other = Object.keys(zoneDraft).find(function (k) {
      return k !== cat && zoneDraft[k] === cell;
    });
    if (other) zoneDraft[other] = from;
    zoneDraft[cat] = cell;
    renderZoneEditor();
  }

  function openZoneEditor() {
    ensureZoneStyle();
    var s = h3s();
    if (!s) { toastOf('画布还没准备好，稍后再试', true); return; }
    if (!zoneSpec().length) { toastOf('分区目录还没加载好，刷一下页面再试', true); return; }
    if (!zoneEl) {
      zoneEl = document.createElement('div');
      zoneEl.className = 'ltz-mask';
      zoneEl.innerHTML =
        '<div class="ltz-card" role="dialog" aria-modal="true">' +
          '<div class="ltz-head"><b>区域排版</b><button type="button" data-zone-close="1" aria-label="关闭">×</button></div>' +
          '<div class="ltz-tip">点一个分类，再点九宫格里的一格；目标格已有别的分类会自动互换。' +
          '设置只对这块画布生效，跟着画布走。</div>' +
          '<div class="ltz-cats"></div>' +
          '<div class="ltz-grid"></div>' +
          '<div class="ltz-foot"><button type="button" class="ltz-btn" data-zone-act="default">恢复默认方位</button>' +
            '<span class="right"><button type="button" class="ltz-btn" data-zone-act="cancel">取消</button>' +
            '<button type="button" class="ltz-btn primary" data-zone-act="apply">应用并重排</button></span></div>' +
        '</div>';
      zoneEl.addEventListener('click', function (e) {
        if (e.target === zoneEl) { zoneEl.hidden = true; return; }
        var cat = e.target.closest('[data-zone-cat]');
        if (cat) { zoneSel = cat.getAttribute('data-zone-cat'); renderZoneEditor(); return; }
        var cell = e.target.closest('[data-zone-cell]');
        if (cell) { moveZone(zoneSel, Number(cell.getAttribute('data-zone-cell'))); return; }
        if (e.target.closest('[data-zone-close]')) { zoneEl.hidden = true; return; }
        var act = e.target.closest('[data-zone-act]');
        if (!act) return;
        var kind = act.getAttribute('data-zone-act');
        if (kind === 'cancel') { zoneEl.hidden = true; return; }
        if (kind === 'default') { zoneDraft = zoneDefaults(); renderZoneEditor(); return; }
        if (kind === 'apply') {
          var st = h3s();
          if (!st) return;
          try { snapshotLayout(); } catch (e2) { }
          st.canvas.settings = Object.assign({}, st.canvas.settings || {}, {
            layoutZones: Object.assign({}, zoneDraft),
            layout: 'zones'
          });
          zoneEl.hidden = true;
          zoneLayout();
          offerKeepOrRevert();
        }
      });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && zoneEl && !zoneEl.hidden) zoneEl.hidden = true;
      });
      document.body.appendChild(zoneEl);
    }
    zoneDraft = zoneCfg(s);
    zoneSel = 'scene';
    renderZoneEditor();
    zoneEl.hidden = false;
  }

  /* —— 保留 / 还原询问条 —— 学 libtv：整理完非模态地问一句（用户 2026-11-12
     要求放在顶部显眼处：工具栏正下方居中），看着结果选「保留」或「还原」；
     下一次整理会顶掉上一条还没答的。 */
  var askEl = null;
  function offerKeepOrRevert() {
    if (!document.getElementById('ltidyAskStyle')) {
      var st = document.createElement('style');
      st.id = 'ltidyAskStyle';
      st.textContent =
        '.ltidy-ask{position:fixed;top:64px;left:50%;transform:translateX(-50%);' +
        'z-index:2147483000;display:flex;align-items:center;gap:12px;padding:10px 14px;' +
        'background:rgba(26,26,30,.94);border:1px solid rgba(120,120,130,.35);' +
        'border-radius:10px;color:#d8d8dc;font:12.5px/1 system-ui,sans-serif;' +
        'box-shadow:0 8px 24px rgba(0,0,0,.45)}' +
        '.ltidy-ask button{padding:6px 16px;border-radius:7px;cursor:pointer;' +
        'font:12.5px/1 system-ui,sans-serif;border:1px solid rgba(255,255,255,.28);' +
        'background:transparent;color:#e8e8ea}' +
        '.ltidy-ask button:hover{background:rgba(255,255,255,.08)}' +
        '.ltidy-ask button[data-act="keep"]{background:#5b8cff;border-color:#5b8cff;color:#fff}' +
        '.ltidy-ask button[data-act="keep"]:hover{background:#6e99ff}' +
        '.ltidy-ask[hidden]{display:none}';
      document.head.appendChild(st);
    }
    if (!askEl) {
      askEl = document.createElement('div');
      askEl.className = 'ltidy-ask';
      askEl.innerHTML = '<span>是否保留此次整理结果？</span>'
        + '<button type="button" data-act="revert">还原</button>'
        + '<button type="button" data-act="keep">保留</button>';
      askEl.addEventListener('click', function (e) {
        var b = e.target.closest('button');
        if (!b) return;
        if (b.getAttribute('data-act') === 'revert') {
          try { restoreLayout(); } catch (e2) { }
        }
        askEl.hidden = true;
      });
      document.body.appendChild(askEl);
    }
    askEl.hidden = false;
  }

  /* 其余模板默认支持：排版先跑完，随后自动整理派生链（基线新增模板自动覆盖），
     完了左下角问保留还是还原。「还原排版」是追加项不是模板：包装它会把「当前
     坐标」覆盖成新快照再还原，还原就永远还原不回去——必须跳过，也不弹询问。

     2026-11-15：动作体抽成 runPreset，只此一份。菜单点击 ask=true（留快照 + 弹
     询问条）；新派生节点归位 ask=false（不弹、不覆盖快照，静默整理）。两者跑的
     是同一套规范，不会「点模板是齐的、一裁剪又掉到底下」。 */
  /* 2026-11-15 口径「右侧的线的节点要在右侧，左侧的节点在左侧」，
     2026-12-12 升级成硬规矩（用户截图「有些左侧的节点放右边，最好遵循左右节点关系，
     所有的排版模板都应该类似，如果有左右依赖关系，都需要留空间体现」）：

     **每一条连线，下游卡片的左缘必须在上游卡片右缘右侧 ≥ FLOW_GAP 处。**
     这就是「左右依赖关系」在画布上的唯一体现——上游在左、下游在右，中间留出
     一段只有连线的空档，箭头一眼能读出来。原来的「同侧中线」是这条规矩的弱代理：
     按全画布包围盒算中线，上游在左半张、下游也塞到左半张就算过，可下游仍可能
     落在上游左边（多上游、扇出多的画布上就是这么翻车的）。

     口径：
       · **只搬下游**，上游一个像素不动（源图是用户的锚，不许被排版挪走）；
       · 已经够右的不动（幂等），所以反复点模板不会越排越远；
       · 要挪时在最靠上游那一行找空位，撞了就往下顺一行，再不行往右换一列；
       · `onlyIds` 限定可搬范围：生成后归位只许摆刚出来的那张，不许漫游把
         另一批无关节点（音频、裁剪）也搬走；
       · 所有模板共用这一份（`runPreset` 收尾 + 自由画布归位），网络排版也走
         ——它的分档列本来就是越往右越靠下游，校正只会把漏网的补上。 */
  var FLOW_GAP = 72;

  /* 分组保护集：多节点组里的成员不许被左右依赖校正单独搬走（单搬一张会把
     组块扯歪）。整组位置由分组组合排版负责；只有成对移动的块才动。 */
  function protectedGrouped(s) {
    var set = (s && s.canvas && s.canvas.settings) || {};
    var raw = Array.isArray(set.canvasGroups) ? set.canvasGroups : [];
    var live = {};
    (s.nodes || []).forEach(function (n) { if (n && !n.hidden) live[n.id] = 1; });
    var out = {};
    raw.forEach(function (g) {
      if (!g || !Array.isArray(g.nodeIds)) return;
      var ids = [];
      g.nodeIds.forEach(function (id) {
        if (live[id] && !out[id] && ids.indexOf(id) < 0) ids.push(id);
      });
      if (ids.length >= 2) ids.forEach(function (id) { out[id] = 1; });
    });
    return out;
  }

  function keepLinksFlow(onlyIds) {
    var s = h3s();
    var nodes = s && s.nodes;
    if (!nodes || nodes.length < 2) return [];
    var allow = null;
    if (onlyIds && onlyIds.length) {
      allow = {};
      onlyIds.forEach(function (id) { allow[id] = 1; });
    }
    var protect = protectedGrouped(s);
    var byId = {};
    nodes.forEach(function (n) { if (n && !n.hidden) byId[n.id] = n; });
    var links = (s.connections || []).filter(function (c) {
      return c && byId[c.from] && byId[c.to] && c.from !== c.to;
    });
    if (!links.length) return [];
    /* 长视频块包围盒：校正落点不许塞进别的长视频块里（哪怕那块里
       正好有空位），非长视频节点也不许落进任何长视频组框范围。 */
    var studioBox = {};
    /* typeof 守卫：探针切片抽取 keepLinksFlow 时 studio* 不在切片内 */
    (typeof studioProjects === 'function' ? studioProjects(s) : []).forEach(function (p) {
      var x1 = -Infinity, y1 = -Infinity;
      p.nodes.forEach(function (n) {
        var b = boxOf(n);
        x1 = Math.max(x1, (Number(n.x) || 0) + b.w);
        y1 = Math.max(y1, (Number(n.y) || 0) + b.h);
      });
      studioBox[p.pid] = { x: p.minX, y: p.minY, x1: x1, y1: y1 };
    });
    var inOtherStudio = function (node, x, y, w, h) {
      var pid = (typeof studioPid === 'function') ? studioPid(node) : '';
      return Object.keys(studioBox).some(function (k) {
        if (k === pid) return false;
        var bb = studioBox[k];
        return x < bb.x1 + 24 && bb.x < x + w + 24
          && y < bb.y1 + 24 && bb.y < y + h + 24;
      });
    };
    var touched = [];
    /* 上游按 y 排：同一条链上「父先子后」，一趟就能把三层链收敛掉；
       再来两趟兜住同 x 的并排链。 */
    links.sort(function (a, c) {
      return (Number(byId[a.from].y) || 0) - (Number(byId[c.from].y) || 0);
    });
    for (var pass = 0; pass < 3; pass++) {
      var changed = false;
      links.forEach(function (c) {
        var a = byId[c.from], b = byId[c.to];
        if (allow && !allow[b.id]) return;
        if (protect[b.id]) return;   /* 组块成员不单搬，见 protectedGrouped */
        var bb = boxOf(b), w = bb.w, h = bb.h;
        var need = Math.round(Number(a.x || 0) + boxOf(a).w + FLOW_GAP);
        if (Number(b.x || 0) >= need) return;
        var y0 = Math.round(Number(b.y || 0));
        for (var col = 0; col < 6; col++) {
          var x = need + col * (w + FLOW_GAP);
          for (var row = 0; row < 12; row++) {
            var y = y0 + row * (h + 18);
            var hit = inOtherStudio(b, x, y, w, h) || nodes.some(function (o) {
              if (!o || o.hidden || o.id === b.id) return false;
              var ob = boxOf(o);
              var ox = Number(o.x || 0), oy = Number(o.y || 0);
              return x < ox + ob.w + 16 && ox < x + w + 16 &&
                y < oy + ob.h + 16 && oy < y + h + 16;
            });
            if (hit) continue;
            place(b, x, y);
            if (touched.indexOf(b) < 0) touched.push(b);
            changed = true;
            return;
          }
        }
      });
      if (!changed) break;
    }
    if (touched.length) paintAll(touched);
    return touched;
  }

  /* 基线三档（分镜网格 / 逐镜检查 / 分类总览）的镜头序只认 clipIndexOf（显式
     clipIndex → 标题 #N → id → 段 start）。长视频子视频节点没有这些镜号字段，
     基线会把它们全排成 999、按导入顺序乱排。这里在调用基线模板期间临时按
     「父节点先后 × 镜头序」给子节点填 clipIndex，排完立刻还原（不落盘）。 */
  function withShotClipIndex(fn) {
    var s = h3s(), nodes = (s && s.nodes) || [];
    var pRank = {}, pi = 0, saved = [], any = false;
    nodes.forEach(function (n) {
      var o = shotOf(n);
      if (!o || pRank[o.parentId] != null) return;
      pRank[o.parentId] = pi++;
    });
    nodes.forEach(function (n) {
      var o = shotOf(n);
      if (!o) return;
      any = true;
      saved.push({ n: n, had: Object.prototype.hasOwnProperty.call(n, 'clipIndex'), v: n.clipIndex });
      var pr = pRank[o.parentId];
      if (pr == null) pr = 999;
      n.clipIndex = 100000 + pr * 1000 + (o.idx + 1);
    });
    if (!any) { fn(); return; }
    try { fn(); } finally {
      saved.forEach(function (r) {
        if (r.had) r.n.clipIndex = r.v;
        else { try { delete r.n.clipIndex; } catch (e) { r.n.clipIndex = undefined; } }
      });
    }
  }

  function runPreset(it, opts) {
    var orig = it && (it._ltidyOrig || it.onClick);
    if (!orig) return false;
    var ask = !opts || opts.ask !== false;
    if (ask) { try { snapshotLayout(); } catch (e) { } }
    /* 有分组画布：基线三档（分类总览 / 分镜网格 / 逐镜检查）同样按「整组 = 块」
       组合排版，不调用基线逐节点模板（否则会先拆散分组再排回来时越排越乱） */
    var s = h3s();
    if (hasGroupBlocks(s)) {
      var ok = false;
      try { ok = !!groupLayout(); } catch (e) { }
      if (ask) offerKeepOrRevert();
      return ok;
    }
    /* 模板排序以镜头顺序为准：基线模板临时吃子节点镜头序（排完还原字段） */
    withShotClipIndex(function () { orig(); });
    if (it.label === '分类总览') { try { compactCategory(); } catch (e) { } }
    /* 基线分类总览 / 分镜网格会把长视频子节点当普通分镜单卡排；收尾统一按
       镜头顺序校正子节点在各自位置上的次序（不改其它节点） */
    try { compactShotChildren(s); } catch (e) { }
    var mt = window.__mt;
    if (mt && mt.tidyAllDerived) {
      try { mt.tidyAllDerived({ silent: !ask }); } catch (e) { }
    }
    /* 长视频收尾分块：模板按类型摆完后，每个项目收成自己一块并建组，
       段节点不留在别的长视频网格/列里。无长视频节点时零动作。 */
    try { layoutStudioBlocks(); } catch (e) { }
    /* 模板只管分镜落位；收尾把跨画布的连线两端收回同一侧 */
    try { keepLinksFlow(); } catch (e) { }
    /* 长视频子节点按镜头序归位（父卡可能刚被 keepLinksFlow 挪过） */
    try { reflowShotPaint(s); } catch (e) { }
    if (ask) offerKeepOrRevert();
    return true;
  }

  /* 基线模板落位后：同一父节点的子视频节点若坐标顺序与镜头序不一致，按镜头序
     交换它们已有的位置（保留基线给整块分镜网格的槽位与尺寸，不额外挪区）。 */
  function compactShotChildren(s) {
    if (!s || !Array.isArray(s.nodes)) return;
    var byParent = {};
    s.nodes.forEach(function (n) {
      var o = shotOf(n);
      if (!o) return;
      (byParent[o.parentId] = byParent[o.parentId] || []).push({ n: n, o: o });
    });
    Object.keys(byParent).forEach(function (pid) {
      var list = byParent[pid];
      if (list.length < 2) return;
      list.sort(function (a, c) { return a.o.idx - c.o.idx; });
      /* 按原位置的阅读序（上→下、左→右）取槽位，按镜头序依次填回 */
      var slots = list.map(function (it) {
        return { x: Number(it.n.x) || 0, y: Number(it.n.y) || 0, w: it.n.w, h: it.n.h,
          cardW: it.n.cardW, cardH: it.n.cardH };
      }).sort(function (a, c) { return a.y - c.y || a.x - c.x; });
      list.forEach(function (it, i) {
        var sl = slots[i], n = it.n;
        n.x = sl.x; n.y = sl.y;
        if (sl.w != null) n.w = sl.w;
        if (sl.h != null) n.h = sl.h;
        if (sl.cardW != null) n.cardW = sl.cardW;
        if (sl.cardH != null) n.cardH = sl.cardH;
      });
    });
  }

  /* 长视频子节点在任何模板（无分组路径）后都按镜头序归位到父卡右侧一列：
     子节点跟随父卡，模板只管其它节点；模板把子节点排进网格后 keepLinksFlow
     又会因父卡在左侧把它们推散，所以模板收尾统一再归位一次。
     2026-12-21：收起态父卡的子节点同样要归位——它们只是 DOM 隐藏（收起只隐藏
     子节点与内部连线，坐标仍是展开后的落点），旧版 `!n.expanded` 判断把它们漏掉，
     模板把子节点排进网格后散落在画布各处（实测画布 79d3740b：父在 y858、子散在
     y0/311/622，连线拉到画布底部）。syncChildren 本身只要求 isParent、不检查
     expanded，对收起态父卡调用安全；重排隐藏子节点不影响观感，展开时正好在父卡右侧。 */
  function reflowShotChildren(s) {
    var lf = window.__longform;
    if (!lf || typeof lf.syncChildren !== 'function' || typeof lf.isParent !== 'function') return [];
    var nodes = (s && s.nodes) || [];
    var touched = [];
    nodes.forEach(function (n) {
      if (!n || !lf.isParent(n)) return;
      var kids = nodes.filter(function (c) {
        return c && c.lfChild && String(c.lfChild.parentId) === String(n.id);
      });
      if (!kids.length) return;
      /* 清镜头序签名 → syncChildren 强制按当前镜头序重排成列 */
      n._lfChildOrderSig = '';
      try { lf.syncChildren(n); } catch (e) { return; }
      kids.forEach(function (c) { if (touched.indexOf(c) < 0) touched.push(c); });
    });
    return touched;
  }
  function reflowShotPaint(s) {
    var touched = reflowShotChildren(s);
    if (touched.length) paintAll(touched);
    return touched.length;
  }

  /* —— 分组排版（组合排版）——
     用户 2026-12-20「当前画布排版重新优化，支持分组排版 … 像这种有分组的要支持
     组合排版，避免重新排以后混乱」：画布 settings.canvasGroups 里已经画好的组
     是一个**不可拆的组合**。旧模板逐节点排（网络按单节点分层、阵列按连通块拆族、
     分类/分区按类别分桶），同组卡片会被分到不同列/格，组框拉成一大片压在别人身上。
     这里把每个分组夹成一个**块**：
       · 块内：组内有连线的按深度分列（下游永远在父右边、列距 = FLOW_GAP 72）；
         没连线的保持「宽横排 / 近方格」两种紧凑形态——原包围盒宽高比 ≥2.6（幕卡
         + 一排镜头、总览、场景行）继续排一行，否则按 √n 列折成网格；
       · 块之间：先按块连线建图，连通的一组块按深度排成列（同层按原阅读顺序，
         过一遍 orderLayers 压交叉），子块整列按上游中心中位数对齐；没有连线的
         孤立块（含解不开的零散卡）按「分组块在前、散卡在后」阅读顺序做搁架排版；
       · 有分组时所有模板（分类总览 / 分镜网格 / 逐镜检查 / 网络 / 区域 / 阵列）
         全部走这一份，`settings.layout = 'group'`；块间距 84 兜住组框 26px 留白
         + 组头 32px 高度，组框与组头不会再压到别的块。 */
  var GL = {
    gap: 84,
    innerX: 24,
    innerY: 22,
    innerFlow: 72,
    compGap: 120
  };

  /* 块内几何量真实渲染框：长视频卡展开态（n.expanded → CSS 780×656）在
     cardW/cardH 里仍是收起的 332×187，只读 boxOf 会把展开卡当成小卡，
     排完实际 DOM 互相压住（12-20 副本实测 lf_flk_demo12s / fl_story_1,2 /
     fl_preview_2022 三处重叠）。浏览器里直接读 offsetWidth/offsetHeight
     （不受 world 缩放影响）；探针 / 无 DOM 环境退回 boxOf。 */
  function layoutBoxOf(n) {
    if (typeof document !== 'undefined' && n && n.id) {
      var el = document.getElementById('n_' + n.id);
      if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
        return { w: Math.round(el.offsetWidth), h: Math.round(el.offsetHeight) };
      }
    }
    return boxOf(n);
  }

  function gNodeOrder(a, c) {
    return shotCmp(a, c) || ((Number(a.y) || 0) - (Number(c.y) || 0))
      || ((Number(a.x) || 0) - (Number(c.x) || 0))
      || String(a.id).localeCompare(String(c.id));
  }
  function gNodeOrderX(a, c) {
    return shotCmp(a, c) || ((Number(a.x) || 0) - (Number(c.x) || 0))
      || ((Number(a.y) || 0) - (Number(c.y) || 0))
      || String(a.id).localeCompare(String(c.id));
  }
  function blockReadOrder(a, c) {
    var sc = shotCmp(blockShotNode(a), blockShotNode(c));
    return sc || (a.origY - c.origY) || (a.origX - c.origX)
      || String(a.id).localeCompare(String(c.id));
  }

  /* 组块清单：先认 settings.canvasGroups（同 canvas-groups 口径：一个节点只归
     首个组），剩下的可见节点各成一个单卡块；被吞的成片壳、隐藏节点不参与。 */
  function groupBlocks(s) {
    var set = (s && s.canvas && s.canvas.settings) || {};
    var raw = Array.isArray(set.canvasGroups) ? set.canvasGroups : [];
    var abs = absorbedIdSet(s);
    var visible = (s.nodes || []).filter(function (n) { return n && !n.hidden && !abs[n.id]; });
    var live = {}, owner = {};
    visible.forEach(function (n) { live[n.id] = 1; });
    var blocks = [], byNode = {}, groupCount = 0;
    raw.forEach(function (g) {
      if (!g || !g.id) return;
      var members = [];
      (Array.isArray(g.nodeIds) ? g.nodeIds : []).forEach(function (id) {
        if (!live[id] || owner[id]) return;
        var n = visible.find(function (x) { return x.id === id; });
        if (!n) return;
        owner[id] = 1;
        members.push(n);
      });
      if (!members.length) return;
      var b = { id: 'g:' + g.id, gid: g.id, isGroup: true, name: String(g.name || ''),
        group: g, nodes: members, conns: [] };
      blocks.push(b);
      groupCount += 1;
      members.forEach(function (n) { byNode[n.id] = b; });
    });
    /* 长视频同父子镜头段（未入组的）合成一个「镜头网格块」：旧版每段一个单卡块，
       同一深度全挤在一列里，多个长视频的段叠成几十张高的竖排（2026-12-25 用户
       「排版模板全是竖排」）。整块按镜头序折成网格，口径与 syncChildren 同一份 childCols。 */
    var shotBuckets = {}, shotPids = [];
    visible.forEach(function (n) {
      if (owner[n.id]) return;
      var o = shotOf(n);
      if (!o || o.parentId == null) return;
      var pid = String(o.parentId);
      if (!shotBuckets[pid]) { shotBuckets[pid] = []; shotPids.push(pid); }
      shotBuckets[pid].push(n);
    });
    shotPids.forEach(function (pid) {
      var members = shotBuckets[pid];
      if (members.length < 2) return;
      var b = { id: 'lf:' + pid, gid: '', isGroup: false, shotGrid: true, name: '',
        group: null, nodes: members, conns: [] };
      members.forEach(function (n) { owner[n.id] = 1; byNode[n.id] = b; });
      blocks.push(b);
    });
    visible.forEach(function (n) {
      if (owner[n.id]) return;
      var b = { id: 'n:' + n.id, gid: '', isGroup: false,
        name: String(n.name || n.title || ''), group: null, nodes: [n], conns: [] };
      byNode[n.id] = b;
      blocks.push(b);
    });
    blocks.forEach(function (b) {
      b.origX = Infinity; b.origY = Infinity; b.outIds = []; b.inIds = [];
      b.nodes.forEach(function (n) {
        b.origX = Math.min(b.origX, Number(n.x) || 0);
        b.origY = Math.min(b.origY, Number(n.y) || 0);
      });
    });
    var edgeSeen = {}, byIdNode = {};
    visible.forEach(function (n) { byIdNode[n.id] = n; });
    (s.connections || []).forEach(function (c) {
      if (!c) return;
      var ba = byNode[c.from], bb = byNode[c.to];
      if (!ba || !bb) return;
      /* 同一长视频父节点的兄弟镜头段在块图里同列竖排：兄弟之间的衔接边
         不参与深度/列序（否则后段被顶到下一列，镜头序被打乱） */
      var oa = shotOf(byIdNode[c.from]), ob = shotOf(byIdNode[c.to]);
      if (oa && ob && oa.parentId === ob.parentId) return;
      if (ba === bb) { ba.conns.push(c); return; }
      var k = ba.id + '>' + bb.id;
      if (edgeSeen[k]) return;
      edgeSeen[k] = 1;
      ba.outIds.push(bb.id);
      bb.inIds.push(ba.id);
    });
    return { blocks: blocks, byNode: byNode, groupCount: groupCount };
  }

  /* 组内有向链：每档深度一列，列距 = FLOW_GAP（与 keepLinksFlow 同宽），
     列内按原上下顺序竖叠。 */
  function innerLayered(nodes, ups) {
    var items = [], dmap = depthsOf(nodes, ups), maxD = 0, cols = [];
    nodes.forEach(function (x) {
      var d = dmap[x.id] || 0;
      maxD = Math.max(maxD, d);
      (cols[d] = cols[d] || []).push(x);
    });
    var cx = 0;
    for (var d0 = 0; d0 <= maxD; d0++) {
      var list = (cols[d0] || []).slice().sort(gNodeOrder);
      var cw = 0, y = 0;
      list.forEach(function (x) {
        var bb = layoutBoxOf(x);
        cw = Math.max(cw, bb.w);
        items.push({ n: x, dx: cx, dy: y });
        y += bb.h + GL.innerY;
      });
      cx += cw + GL.innerFlow;
    }
    return items;
  }

  /* 组内无连线：原包围盒够宽（≥2.6）就保持一排，否则按 √n 列折成方正网格；
     列宽按该列最宽卡、行高按该行最高卡，竖版横版混排也不压卡。 */
  function innerGrid(nodes) {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    nodes.forEach(function (x) {
      var bb = layoutBoxOf(x), nx = Number(x.x) || 0, ny = Number(x.y) || 0;
      minX = Math.min(minX, nx); minY = Math.min(minY, ny);
      maxX = Math.max(maxX, nx + bb.w); maxY = Math.max(maxY, ny + bb.h);
    });
    var wide = nodes.length === 1
      || ((maxY - minY) > 0 && (maxX - minX) / (maxY - minY) >= 2.6);
    var order = nodes.slice().sort(wide ? gNodeOrderX : gNodeOrder);
    var nc = wide ? nodes.length : Math.ceil(Math.sqrt(nodes.length));
    var colW = [], colX = [], k, acc = 0, items = [];
    for (k = 0; k < nc; k++) colW[k] = 0;
    order.forEach(function (x, i) { colW[i % nc] = Math.max(colW[i % nc], layoutBoxOf(x).w); });
    for (k = 0; k < nc; k++) { colX[k] = acc; acc += colW[k] + GL.innerX; }
    var y = 0;
    for (var s0 = 0; s0 < order.length; s0 += nc) {
      var rh = 0;
      for (k = 0; k < nc && s0 + k < order.length; k++) {
        var x = order[s0 + k], bx = layoutBoxOf(x);
        items.push({ n: x, dx: colX[k], dy: y });
        rh = Math.max(rh, bx.h);
      }
      y += rh + GL.innerY;
    }
    return items;
  }

  /* 镜头网格块：按镜头序行优先折行，列数跟长视频子节点自己的 childCols 一致；
     长视频组件没载入时回退同口径（≤4 一行，否则 √(n×1.5)、最多 5 列）。 */
  function shotGridCols(total) {
    var lf = window.__longform;
    if (lf && typeof lf.childCols === 'function') {
      try { return Math.max(1, Number(lf.childCols(total)) || 1); } catch (e) { }
    }
    if (total <= 4) return Math.max(1, total);
    return Math.min(5, Math.ceil(Math.sqrt(total * 1.5)));
  }
  function innerShotGrid(nodes) {
    var order = nodes.slice().sort(gNodeOrder);
    var nc = shotGridCols(order.length), cw = 0, items = [], y = 0;
    order.forEach(function (x) { cw = Math.max(cw, layoutBoxOf(x).w); });
    for (var s0 = 0; s0 < order.length; s0 += nc) {
      var rh = 0;
      for (var k = 0; k < nc && s0 + k < order.length; k++) {
        var x = order[s0 + k];
        items.push({ n: x, dx: k * (cw + GL.innerX), dy: y });
        rh = Math.max(rh, layoutBoxOf(x).h);
      }
      y += rh + GL.innerY;
    }
    return items;
  }

  function innerBlock(b) {
    var nodes = b.nodes;
    b.items = []; b.w = 0; b.h = 0;
    if (!nodes || !nodes.length) return b;
    if (b.shotGrid) {
      b.items = innerShotGrid(nodes);
      b.items.forEach(function (it) {
        var sb = layoutBoxOf(it.n);
        b.w = Math.max(b.w, it.dx + sb.w);
        b.h = Math.max(b.h, it.dy + sb.h);
      });
      return b;
    }
    var byId = {}, ups = {}, hasEdge = false;
    nodes.forEach(function (x) { byId[x.id] = x; });
    (b.conns || []).forEach(function (c) {
      if (!byId[c.from] || !byId[c.to] || c.from === c.to) return;
      (ups[c.to] = ups[c.to] || []).push(c.from);
      hasEdge = true;
    });
    b.items = hasEdge ? innerLayered(nodes, ups) : innerGrid(nodes);
    b.items.forEach(function (it) {
      var bb = layoutBoxOf(it.n);
      b.w = Math.max(b.w, it.dx + bb.w);
      b.h = Math.max(b.h, it.dy + bb.h);
    });
    return b;
  }

  /* 块图连通分量：有连线的进树区（按块深度分列），无连线的进孤立区（搁架排） */
  function blockComponents(blocks) {
    var byId = {}, adj = {}, seen = {}, trees = [], isolated = [];
    blocks.forEach(function (b) { byId[b.id] = b; adj[b.id] = []; });
    blocks.forEach(function (b) {
      b.outIds.forEach(function (id) {
        if (!byId[id]) return;
        adj[b.id].push(id);
        adj[id].push(b.id);
      });
    });
    blocks.forEach(function (b) {
      if (seen[b.id]) return;
      var comp = [], q = [b.id], id, cur;
      seen[b.id] = 1;
      while (q.length) {
        id = q.shift();
        cur = byId[id];
        comp.push(cur);
        (adj[id] || []).forEach(function (k) { if (!seen[k]) { seen[k] = 1; q.push(k); } });
      }
      var linked = comp.some(function (x) { return x.outIds.length || x.inIds.length; });
      if (linked) trees.push(comp);
      else isolated.push(comp[0]);
    });
    return { trees: trees, isolated: isolated };
  }

  /* 一个块连通分量：深度定列（orderLayers 同层压交叉），列内竖叠；后列整列按
     上游中心中位数上下平移，把连线拉平、不越顶。坐标相对分量左上角 (0,0)。 */
  function rankTree(list) {
    var ups = {}, pairs = [];
    list.forEach(function (b) {
      ups[b.id] = b.inIds.slice();
      b.outIds.forEach(function (id) { pairs.push([b.id, id]); });
    });
    var dmap = depthsOf(list, ups), maxD = 0, layers = [];
    list.forEach(function (b) {
      var d = dmap[b.id] || 0;
      maxD = Math.max(maxD, d);
      (layers[d] = layers[d] || []).push(b);
    });
    for (var i = 0; i <= maxD; i++) layers[i] = (layers[i] || []).sort(blockReadOrder);
    layers = orderLayers(layers, pairs);
    var xs = [], x = 0;
    layers.forEach(function (L) {
      var mw = 0;
      L.forEach(function (b) { mw = Math.max(mw, b.w); });
      xs.push(x);
      x += mw + GL.gap;
    });
    var centers = {}, placed = [], height = 0;
    layers.forEach(function (L, r) {
      var y = 0, itemsL = [];
      L.forEach(function (b) {
        var it = { b: b, x: xs[r], y: y };
        itemsL.push(it);
        placed.push(it);
        y += b.h + GL.gap;
      });
      if (r > 0) {
        var deltas = [];
        itemsL.forEach(function (it) {
          var ps = it.b.inIds.map(function (id) { return centers[id]; })
            .filter(function (v) { return v != null; });
          if (!ps.length) return;
          deltas.push(medOfIndices(ps) - (it.y + it.b.h / 2));
        });
        if (deltas.length) {
          var minY = Math.min.apply(null, itemsL.map(function (it) { return it.y; }));
          var dy = Math.max(medOfIndices(deltas), -minY);
          itemsL.forEach(function (it) { it.y = Math.round(it.y + dy); });
        }
      }
      itemsL.forEach(function (it) {
        centers[it.b.id] = it.y + it.b.h / 2;
        height = Math.max(height, it.y + it.b.h);
      });
    });
    return { placed: placed, w: Math.max(0, x - GL.gap), h: height };
  }

  function packBlockRows(list, W, GX, GY) {
    var x = 0, y = 0, rowH = 0, placed = [], width = 0;
    list.forEach(function (b) {
      if (x > 0 && x + b.w > W) { x = 0; y += rowH + GY; rowH = 0; }
      placed.push({ b: b, x: x, y: y });
      width = Math.max(width, x + b.w);
      x += b.w + GX;
      rowH = Math.max(rowH, b.h);
    });
    return { placed: placed, w: width, h: placed.length ? y + rowH : 0 };
  }

  /* 唯一入口：分组组合排版（kind 只影响提示文案与调用来源，排法一套） */
  function groupLayout(kind) {
    var s = h3s();
    if (!s) { toastOf('画布还没准备好，稍后再试', true); return null; }
    var built = groupBlocks(s);
    var blocks = built.blocks;
    if (!blocks.length) { toastOf('画布上还没有可排的节点', true); return null; }
    blocks.forEach(innerBlock);
    var parts = blockComponents(blocks);
    var isolated = parts.isolated.slice().sort(blockReadOrder);
    /* 分组孤立块与未分组散卡分开：分组块在前、散卡收在最底部（不插进幕行/资产区中间） */
    var isoGrouped = isolated.filter(function (b) { return b.isGroup; });
    var isoLoose = isolated.filter(function (b) { return !b.isGroup; });
    var trees = parts.trees.map(function (list) {
      var t = rankTree(list), k = { y: Infinity, x: Infinity };
      list.forEach(function (b) {
        k.y = Math.min(k.y, b.origY);
        k.x = Math.min(k.x, b.origX);
      });
      t.keyY = k.y; t.keyX = k.x;
      return t;
    }).sort(function (a, c) { return (a.keyY - c.keyY) || (a.keyX - c.keyX); });
    var W = 1200;
    blocks.forEach(function (b) { W = Math.max(W, b.w); });
    trees.forEach(function (t) { W = Math.max(W, t.w); });
    var G = GL.gap;
    var iso = packBlockRows(isoGrouped, W, G, G);
    var placed = iso.placed.slice();
    var tx = 0, ty = iso.h ? iso.h + GL.compGap : 0, rowH = 0;
    trees.forEach(function (t) {
      if (tx > 0 && tx + t.w > W) { tx = 0; ty += rowH + GL.compGap; rowH = 0; }
      t.placed.forEach(function (p) { placed.push({ b: p.b, x: tx + p.x, y: ty + p.y }); });
      tx += t.w + GL.compGap;
      rowH = Math.max(rowH, t.h);
    });
    var bottom = trees.length ? ty + rowH : iso.h;
    var loose = packBlockRows(isoLoose, W, G, G);
    var looseY = loose.h ? (bottom ? bottom + GL.compGap : 0) : 0;
    loose.placed.forEach(function (p) {
      placed.push({ b: p.b, x: p.x, y: looseY + p.y });
    });
    var totalH = loose.h ? looseY + loose.h : bottom;
    var touched = [];
    placed.forEach(function (p) {
      p.b.items.forEach(function (it) {
        place(it.n, Math.round(p.x + it.dx), Math.round(p.y + it.dy));
        touched.push(it.n);
      });
    });
    s.canvas.settings = Object.assign({}, s.canvas.settings || {}, { layout: 'group' });
    paintAll(touched);
    fitAllLike(s, layoutBoxOf);
    var modeName = kind === 'network' ? '网络排版' : kind === 'array' ? '阵列排版'
      : (kind === 'category' || kind === 'zones') ? '分类排版' : '分组排版';
    toastOf('已按「' + modeName + '」组合 · ' + built.groupCount + ' 组 / '
      + blocks.length + ' 块 / ' + touched.length + ' 张');
    return { blocks: blocks, width: W, height: totalH, touched: touched.length };
  }

  /* 找菜单里某个模板项（带基线原始 onClick）。菜单没打开过时，主动点一次工具栏
     「排版模板」按钮让 .h3-ctx 建出来并同步包装，用完立刻收起，不改基线。 */
  function presetItem(label) {
    var el = document.querySelector('.h3-ctx');
    if (!el || !el._items || !el._items.length) {
      var btn = document.querySelector('[data-act="tidy"]');
      if (btn) btn.click();
      el = document.querySelector('.h3-ctx');
    }
    if (!el || !el._items) return null;
    if (!el._ltidyHooked) wrapPresets(el);
    var hit = el._items.find(function (it) { return it && it.label === label; }) || null;
    if (el.hidden === false) el.hidden = true;
    return hit;
  }

  /* 画布当前生效的排版规范：区域排版记 'zones'，三个基线模板记 key，
     网络排版本轮补记 'network'；没记过就是自由画布。 */
  function currentLayoutKey(s) {
    var set = (s && s.canvas && s.canvas.settings) || {};
    var key = String(set.layout || '');
    if (key) return key;
    return set.layoutZones ? 'zones' : '';
  }

  var PRESET_LABELS = {
    category: '分类总览', grid: '分镜网格', review: '逐镜检查'
  };

  /* 新派生节点归位：按当前排版模板的同一套动作重排一次。模板重排会顺带把新
     节点放进它的列 / 分区，tidyAllDerived 再把派生链收拢整齐；自由画布没有模板
     可循，只整理本条链（layoutDerivedTree 按「直接上游」分列，横向找空地，
     深度不会把新卡顶到链尾）。收尾统一走 keepLinksFlow：新卡必须在它上游右边
     ≥ FLOW_GAP 处，全量模板时顺带把漏网的旧连线也拉正。 */
  function placeDerived(ref) {
    var s = h3s();
    if (!s) return false;
    /* 有分组画布：新派生节点按块重排一次（不逐节点搬，组块不散） */
    if (hasGroupBlocks(s)) {
      quiet = true;
      var gok = false;
      try { gok = !!groupLayout('group'); } catch (e) { }
      quiet = false;
      try { window.__h3 && window.__h3.scheduleSave && window.__h3.scheduleSave(); } catch (e) { }
      return gok;
    }
    var key = currentLayoutKey(s);
    var done = false;
    if (PRESET_LABELS[key]) {
      var it = presetItem(PRESET_LABELS[key]);
      if (it) done = runPreset(it, { ask: false });
    }
    quiet = true;
    try {
      if (!done && key === 'zones') { zoneLayout(); done = true; }
      if (!done && key === 'network') { networkLayout(); done = true; }
      if (!done && key === 'array') { arrayLayout(); done = true; }
    } catch (e) { }
    quiet = false;
    if (!done) {
      var mt = window.__mt;
      if (mt && mt.tidyDerived) { try { mt.tidyDerived(ref, { silent: true }); } catch (e) { } }
    }
    /* 网络排版刻意把连线从最左铺到最右，只有它不走同侧校正。
       模板排版（done）已经由 runPreset 全量校正过，这里保留原行为；
       自由画布只摆新卡，所以校正范围也只许它自己。 */
    if (key !== 'network') {
      try { keepLinksFlow(done ? null : [ref]); } catch (e) { }
    }
    try { window.__h3 && window.__h3.scheduleSave && window.__h3.scheduleSave(); } catch (e) { }
    return done;
  }

  function wrapPresets(el) {
    el._items.forEach(function (it) {
      if (!it || it.label === LABEL || it.label === LABEL_RESTORE
        || it.label === LABEL_NET || it.label === LABEL_ZONE
        || it.label === LABEL_ARR || it.label === LABEL_GROUP
        || it._ltidyWrapped) return;
      it._ltidyWrapped = '1';
      it._ltidyOrig = it.onClick;
      it.onClick = function () { runPreset(it, { ask: true }); };
    });
  }

  /* 用户 2026-11-12「排版模版里面的 整理派生排列和还原排版的选项可以不要了，已经有了」：
     派生整理已在每个模板后自动跑，还原由整理后的「保留 / 还原」弹条承担——
     菜单只追加补丁层自己的几项（网络 / 区域 / 阵列）。 */
  function appendItem(el) {
    if (el._items.some(function (it) {
      return it && (it.label === LABEL || it.label === LABEL_RESTORE ||
        it.label === LABEL_NET || it.label === LABEL_ZONE || it.label === LABEL_ARR ||
        it.label === LABEL_GROUP);
    })) return;
    el._items.push({
      label: LABEL_GROUP,
      title: GROUP_TITLE,
      onClick: function () {
        try { snapshotLayout(); } catch (e) { }
        groupLayout('group');
        offerKeepOrRevert();
      }
    });
    el._items.push({
      label: LABEL_ARR,
      title: ARR_TITLE,
      onClick: function () {
        try { snapshotLayout(); } catch (e) { }
        arrayLayout();
        try { keepLinksFlow(); } catch (e) { }
        offerKeepOrRevert();
      }
    });
    el._items.push({
      label: LABEL_NET,
      title: NET_TITLE,
      onClick: function () {
        try { snapshotLayout(); } catch (e) { }
        networkLayout();
        try { keepLinksFlow(); } catch (e) { }
        offerKeepOrRevert();
      }
    });
    el._items.push({
      label: LABEL_ZONE,
      title: ZONE_TITLE,
      onClick: function () { openZoneEditor(); }
    });
    var sep = document.createElement('div');
    sep.className = 'h3-ctx-sep';
    el.appendChild(sep);
    var tail = [LABEL_GROUP, LABEL_ARR, LABEL_NET, LABEL_ZONE];
    tail.forEach(function (label, k) {
      var idx = el._items.length - tail.length + k;
      var btn = document.createElement('button');
      btn.className = 'h3-ctx-item';
      btn.setAttribute('data-ctx-i', String(idx));
      btn.title = label === LABEL_NET ? NET_TITLE
        : (label === LABEL_ARR ? ARR_TITLE
          : (label === LABEL_GROUP ? GROUP_TITLE : ZONE_TITLE));
      btn.innerHTML = '<span>' + label + '</span>';
      el.appendChild(btn);
    });
  }

  function watch(el) {
    if (el._ltidyHooked) return;
    el._ltidyHooked = '1';
    new MutationObserver(function () {
      if (el.hidden || !isLayoutMenu(el)) return;
      wrapPresets(el);
      appendItem(el);
    }).observe(el, { childList: true });
    /* 挂接时菜单可能已经渲染完（第一次打开就是这种顺序），立即补一次 */
    if (!el.hidden && isLayoutMenu(el)) {
      wrapPresets(el);
      appendItem(el);
    }
  }

  function boot() {
    if (window.__ltidy) return;
    /* 分区清单在 UI spec 里（/api/canvas/resources/ui）；先催一次加载，
       用户点开面板时就能直接读到。 */
    try { window.__h3 && window.__h3.loadUiSpec && window.__h3.loadUiSpec(); } catch (e) { }
    /* 老画布长视频节点默认补建组（只建组、不动坐标，手动解组过的不重建）：
       画布数据异步载入，轮询到有 studioRef 节点就补一次。 */
    var tries = 0;
    var bootTimer = setInterval(function () {
      tries += 1;
      var s = h3s();
      var has = s && (s.nodes || []).some(function (n) { return studioPid(n); });
      if (has) {
        clearInterval(bootTimer);
        try { ensureStudioGroups(s); } catch (e) { }
      } else if (tries > 25) {
        clearInterval(bootTimer);
      }
    }, 800);
    var el = document.querySelector('.h3-ctx');
    if (el) {
      watch(el);
    } else {
      var obs = new MutationObserver(function () {
        var found = document.querySelector('.h3-ctx');
        if (found) {
          obs.disconnect();
          watch(found);
        }
      });
      obs.observe(document.body, { childList: true });
    }
    window.__ltidy = {
      version: '18',
      /* UX 18：多选浮条 / 右键菜单的对齐与等距分布（plan 是纯函数，供单测） */
      alignPlan: alignPlan,
      distributePlan: distributePlan,
      alignSelection: alignSelection,
      distributeSelection: distributeSelection,
      keepLinksFlow: keepLinksFlow,
      FLOW_GAP: FLOW_GAP,
      compactCategory: compactCategory,
      snapshotLayout: snapshotLayout,
      restoreLayout: restoreLayout,
      networkLayout: networkLayout,
      arrayLayout: arrayLayout,
      arrayGroups: arrayGroups,
      arrayOrder: arrayOrder,
      shotCmp: shotCmp,
      withShotClipIndex: withShotClipIndex,
      compactShotChildren: compactShotChildren,
      depthsOf: depthsOf,
      arrayPlan: arrayPlan,
      /* 分组组合排版（整组作块，不拆组） */
      hasGroupBlocks: hasGroupBlocks,
      groupBlocks: groupBlocks,
      groupLayout: groupLayout,
      protectedGrouped: protectedGrouped,
      GL: GL,
      zoneLayout: zoneLayout,
      studioProjects: studioProjects,
      studioBlockPlan: studioBlockPlan,
      layoutStudioBlocks: layoutStudioBlocks,
      ensureStudioGroups: ensureStudioGroups,
      shotGroups: shotGroups,
      netColumns: netColumns,
      openZoneEditor: openZoneEditor,
      offerKeepOrRevert: offerKeepOrRevert,
      currentLayoutKey: currentLayoutKey,
      runPreset: runPreset,
      presetItem: presetItem,
      placeDerived: placeDerived
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
