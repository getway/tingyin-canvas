/* canvas-multi-plus.js —— 多选节点后一键「引用它们」新建下游节点（补丁层追加，不改基线一行）
 *
 * 背景（2026-12-06，用户截图）：多选几个节点后，选中包围盒右侧出一颗「+」，
 * 点开是一张「引用选中的 N 个图片节点」菜单（文本生成 / 图片生成 / 视频生成 / 音频…），
 * 选一项就在右侧新建一个节点，并把**每个选中的节点都连过去** —— 一次动作完成
 * 「建节点 + 接参考」，不用逐个拖线。
 *
 * 交互：
 *   · 选中 ≥2 个节点（Ctrl/⌘ 框选或点选，见 canvas-multi-select.js）才出「+」；
 *     单个节点有自己的左右 + 号（canvas-asset-bridge.js），这里不重复出。
 *   · 「+」贴在选中包围盒右缘中线；节点 hover 出来的右 + 号与它撞位时往下让 38px。
 *   · 菜单标题按选中节点的媒体口径写「引用选中的 N 个图片节点 / 视频节点 / 音频节点 /
 *     文本节点」，混着选就写「N 个节点」。
 *   · 「音频生成」要一条参考音频：选中里没有音频节点就置灰（title 写明原因）。
 *   · 建出来的节点落点：包围盒右缘 + 96px（世界坐标），垂直居中；连线顺序按
 *     从上到下、从左到右 —— 与基线 upstreamRefList 的连线顺序同口径，
 *     所以提示词里的 <Picture 1> 就是最上面那张。
 *   · 建完清空多选（选中集交给基线单选：新节点），避免「+」一直挂着旧选中。
 *   · 选中集外圈一道虚线圆角框（视觉上的「自动分组」，不改画布数据），框左上角
 *     标「已选 N 个 · W×H」（世界坐标尺寸，UX 22），每个选中节点
 *     再画一条汇聚到「+」的预览连线 —— 与用户截图同款。预览连线只画在本脚本的覆盖层，
 *     **绝不写 state.connections、也不调 renderWires**，否则会被当成真连线存盘。
 *
 * 与基线 / 其它补丁的分工（关键，别改成自己接管渲染）：
 *   · 选中集只读 window.__msel.selection()；state.selId 由 commit 写新节点，本脚本不碰；
 *   · 建节点 / 连线 / 环检测全走 window.__ab（资产桥已导出同一套：addXxxNode /
 *     connectBridge / linkReason / commit），不复制第二份实现；
 *     __ab 不在时退回基线 __h3.addXxxNodeAt（会顺手开完整面板）。
 *   · 扩展类型（自定义节点，如合成台）走 window.__extNodes.create，装了才列进菜单；
 *     长视频（内置 longform）不在扩展清单里，单独列一项，委托 __longform.createFromSelection
 *     （与多选浮条 / 右键菜单同一个入口：先开创建对话框，确认后建节点并挂素材）；
 *   · 「+」与菜单挂 body（不在 #board 子树里）：msel / groups 的 document 捕获 onDown
 *     对 board 外的 target 一律早退，所以点它不会清掉选中；
 *   · 全屏浮层（#panel / #lightbox / 对比浮层 .cmp-mask）开着时让位，远景态不出。
 *
 * 约束（AGENTS.md R3 / R10）：h3-canvas.js / h3-canvas.css 一行不改；原生 ES，
 * 无构建链、无 CDN。样式在 canvas-multi-plus.css（h3.html 里 <link>，不带版本串）。
 * 配色（2026-12-19 用户）：多选「+」/ 选区框 / 预览连线统一走 --mp-c 暖琥珀实心色，
 * 与单选节点的 --h3-accent 空心蓝圈区分，避免两颗「+」并排时认不出哪颗是组合版。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.23.1';
  var MIN = 2;              /* 至少两个才出 + */
  var GAP = 96;             /* 新节点离包围盒右缘的世界坐标间距 */
  var HOT_MS = 600;         /* 交互后保持逐帧刷新的时长 */
  var BTN = 28;             /* 圆钮直径（CSS 同值） */
  var FRAME_PAD = 12;       /* 虚线框相对选中包围盒外扩多少 */
  var EDGE = 44;            /* 圆钮中心到包围盒右缘的距离 = 框外扩 + 框外留白 */
  var AVOID = 38;           /* 与节点自己的右 + 号撞位时往下让多少 */

  var btn = null, menu = null;
  var decor = null, frame = null, wires = null, frameLabel = null;
  var ghost = null, connectHint = null;
  var decorSig = '', decorWires = 0;
  var menuOpen = false, dropAt = null, suppressClickUntil = 0;
  var rafOn = false, hotUntil = 0;
  var drag = {
    pending: false, dragging: false, listening: false, raf: 0,
    ids: [], downX: 0, downY: 0, startX: 0, startY: 0, lastX: 0, lastY: 0,
    hoverId: '', hoverBadId: ''
  };

  /* ------------------------------- 基础工具 ------------------------------- */
  function h3() { return window.__h3 || null; }
  function ab() { return window.__ab || null; }
  function st() {
    var h = h3();
    if (!h || !h.state) return null;
    return typeof h.state === 'function' ? h.state() : h.state;
  }
  function selection() {
    var m = window.__msel;
    if (!m || typeof m.selection !== 'function') return [];
    try { return m.selection().slice(); } catch (e) { return []; }
  }
  function nodeEl(id) { return document.getElementById('n_' + id); }
  function nodeById(id) {
    var list = (st() || {}).nodes || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && String(list[i].id) === String(id)) return list[i];
    }
    return null;
  }
  function toast(msg, isErr) {
    var h = h3();
    if (h && typeof h.toast === 'function') {
      try { h.toast(msg, !!isErr); return; } catch (e) { /* 落到 DOM 兜底 */ }
    }
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
  }
  function esc(s) { return window.TingyinDOM.escNoQuote(s); }
  /* UUIDv4：连线 ID 与基线 / 资产桥同一套规则（时间戳式在批量建边时会撞） */
  function uid(p) {
    var c = window.crypto || {};
    var head = p ? p + '_' : '';
    if (typeof c.randomUUID === 'function') return head + c.randomUUID().replace(/-/g, '');
    var b = new Uint8Array(16);
    if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (var i = 0; i < 16; i += 1) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return head + Array.from(b, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
  }

  /* ------------------------------- 媒体口径 ------------------------------- */
  function guessKind(url) {
    var u = String(url || '').split('?')[0].toLowerCase();
    if (/\.(mp4|webm|mov|m4v)$/.test(u)) return 'video';
    if (/\.(mp3|wav|m4a|aac|ogg|flac)$/.test(u)) return 'audio';
    return 'image';
  }
  /* 节点自己的媒体口径：先问资产桥的最终版（素材卡与生成节点统一），
     再退版本池；都没有就按 type 归类（还没出片的视频节点也算视频）。 */
  function kindOf(n) {
    if (!n) return '';
    var url = '', A = ab(), H = h3();
    if (A && typeof A.nodeFinalUrl === 'function') {
      try { url = A.nodeFinalUrl(n) || ''; } catch (e) { url = ''; }
    }
    if (!url && H && typeof H.finalImageUrl === 'function') {
      try { url = H.finalImageUrl(n) || ''; } catch (e) { url = ''; }
    }
    if (!url) {
      var imgs = Array.isArray(n.images) ? n.images : [];
      var last = imgs[imgs.length - 1];
      url = (last && (last.url || last.path || last.src)) || n.url || '';
    }
    if (url) return guessKind(url);
    if (n.type === 'minimax') return 'video';
    if (n.type === 'voice') return 'audio';
    if (n.type === 'prompt') return 'text';
    if (n.type === 'image') return 'image';
    return '';
  }

  var KIND_LABEL = { image: '图片', video: '视频', audio: '音频', text: '文本' };
  function titleOf(ids) {
    var n = ids.length, only = '';
    if (n) {
      var first = kindOf(nodeById(ids[0]));
      if (first && KIND_LABEL[first]) {
        only = first;
        for (var i = 1; i < n; i += 1) {
          if (kindOf(nodeById(ids[i])) !== first) { only = ''; break; }
        }
      }
    }
    return '引用选中的 ' + n + ' 个' + (only ? KIND_LABEL[only] : '') + '节点';
  }

  /* ------------------------------- 几何 ------------------------------- */
  /* 世界坐标包围盒：尺寸读 offsetWidth/offsetHeight（节点用 transform 定位，
     offsetLeft 拿不到位置；offsetWidth 不受 world 的 scale 影响）。 */
  function worldBox(ids) {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, any = false;
    ids.forEach(function (id) {
      var n = nodeById(id), el = nodeEl(id);
      if (!n || !el) return;
      var w = el.offsetWidth || Number(n.w) || Number(n.cardW) || 332;
      var h = el.offsetHeight || Number(n.h) || Number(n.cardH) || 244;
      var x = Number(n.x) || 0, y = Number(n.y) || 0;
      any = true;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + w > maxX) maxX = x + w;
      if (y + h > maxY) maxY = y + h;
    });
    if (!any) return null;
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY, right: maxX, cy: (minY + maxY) / 2 };
  }
  /* 屏幕矩形并集（节点 rect 已含 view 缩放） */
  function selRect(ids) {
    var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, any = false;
    ids.forEach(function (id) {
      var el = nodeEl(id);
      if (!el) return;
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      any = true;
      left = Math.min(left, r.left); top = Math.min(top, r.top);
      right = Math.max(right, r.right); bottom = Math.max(bottom, r.bottom);
    });
    return any ? { left: left, top: top, right: right, bottom: bottom } : null;
  }
  /* 画布可视区（+ 号与菜单都只在这个范围里出现，别压到侧栏 / 顶栏） */
  function boardRect() {
    var b = document.getElementById('board');
    if (b) {
      var r = b.getBoundingClientRect();
      if (r.width && r.height) return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    }
    return { left: 0, top: 0, right: window.innerWidth || 1500, bottom: window.innerHeight || 900 };
  }
  function shown(id) {
    var el = document.getElementById(id);
    return !!(el && !el.hidden);
  }
  function overlayOpen() {
    if (shown('panel') || shown('lightbox')) return true;
    var cmp = document.querySelector('.cmp-mask');
    return !!(cmp && !cmp.hidden);
  }
  function farView() {
    var b = document.getElementById('board');
    if (b && b.classList && b.classList.contains('h3-far')) return true;
    var root = document.documentElement;
    return !!(root && root.getAttribute && root.getAttribute('data-h3-far') === '1');
  }
  /* 屏幕坐标 → 世界坐标（与 canvas-asset-bridge.js 同公式） */
  function screenToWorld(cx, cy) {
    var s = st(), b = boardRect();
    var v = (s && s.view) || { x: 0, y: 0, s: 1 };
    var scale = Number(v.s) || 1;
    return { x: (cx - b.left - (Number(v.x) || 0)) / scale, y: (cy - b.top - (Number(v.y) || 0)) / scale };
  }
  function nodeTitle(n) {
    if (!n) return '目标节点';
    if (n.title) return String(n.title);
    if (n.label) return String(n.label);
    if (n.name) return String(n.name);
    if (n.type === 'minimax') return '视频节点';
    if (n.type === 'voice') return '音频节点';
    if (n.type === 'prompt') return '文本节点';
    return '图片节点';
  }
  /* 节点自己的右 + 号（hover 才有）与本按钮撞位就让开 */
  function plusRect() {
    var el = document.querySelector('.ab-plus-r');
    if (!el || el.hidden) return null;
    var r = el.getBoundingClientRect();
    return (r.width && r.left > -1000) ? r : null;
  }

  /* ------------------------------- 虚线框 + 预览连线 ------------------------------- */
  /* 视觉上的「自动分组」：只画在 body 上的覆盖层，pointer-events:none（不拦 msel 点空白
     清选中、不拦菜单的 outsideClose）；不写 state.connections、不调 renderWires ——
     预览连线一旦进了真连线表就会被存盘、被环检测当成真边。
     覆盖层自己贴着 #board 的可视矩形并 overflow:hidden：选中集伸到侧栏 / 顶栏下面时，
     虚线框与连线跟着被裁掉，不会画到侧栏上去。 */
  function ensureDecor() {
    if (decor) return;
    decor = document.createElement('div');
    decor.className = 'mp-decor';
    decor.hidden = true;
    document.body.appendChild(decor);
    frame = document.createElement('div');
    frame.className = 'mp-frame';
    decor.appendChild(frame);
    wires = document.createElement('div');
    wires.className = 'mp-wires';
    wires.setAttribute('aria-hidden', 'true');
    decor.appendChild(wires);
    /* 包围盒标签（UX 22）：数量 + 世界尺寸。样式在 canvas-multi-plus.css 的
       .mp-frame-label（多选琥珀色系）；JS 只管文字与 transform。decor pointer-events:none。 */
    frameLabel = document.createElement('div');
    frameLabel.className = 'mp-frame-label';
    decor.appendChild(frameLabel);
  }
  function setVar(el, k, v) {
    var s = v.toFixed(1) + 'px';
    if (el.style.getPropertyValue(k) !== s) el.style.setProperty(k, s);
  }
  function hideDecor() {
    if (decor && !decor.hidden) decor.hidden = true;
    decorSig = '';
    decorWires = 0;
  }
  function paintDecor(ids, r, cx, cy) {
    if (!decor || !frame || !wires) return;
    var b = boardRect();
    setVar(decor, '--mp-dx', b.left);
    setVar(decor, '--mp-dy', b.top);
    setVar(decor, '--mp-dw', b.right - b.left);
    setVar(decor, '--mp-dh', b.bottom - b.top);
    /* 框与连线都换成「相对覆盖层」的坐标：覆盖层裁剪后，画出去的那截自然没了 */
    setVar(frame, '--mp-fx', r.left - FRAME_PAD - b.left);
    setVar(frame, '--mp-fy', r.top - FRAME_PAD - b.top);
    setVar(frame, '--mp-fw', (r.right - r.left) + FRAME_PAD * 2);
    setVar(frame, '--mp-fh', (r.bottom - r.top) + FRAME_PAD * 2);
    var ex = cx - b.left, ey = cy - b.top;
    var parts = [];
    /* 2026-12-27：已经随父节点收起（隐藏）的子段/缺失段不再画预览线 —— 它们 DOM 上
       已经 display:none，rect 照样是旧位置，线会从画布空白处冒出来并拖到「+」。
       展开 = 子节点重新可见，线自动回来；父节点自己是「整组引用」的锚点，照画。
       标签里的「已选 N 个」只数选中的（框选本来就框不到隐藏节点）。 */
    ids.forEach(function (id) {
      var el = nodeEl(id);
      if (!el || (typeof el.getClientRects === 'function' && !el.getClientRects().length)) return;   /* 收起隐藏 → 不画线 */
      var nr = el.getBoundingClientRect();
      if (!nr.width || !nr.height) return;
      var sx = nr.right - b.left, sy = nr.top + nr.height / 2 - b.top;
      var k = Math.max(24, Math.abs(ex - sx) * 0.5);
      parts.push('<path d="M' + sx.toFixed(1) + ' ' + sy.toFixed(1)
        + ' C' + (sx + k).toFixed(1) + ' ' + sy.toFixed(1)
        + ' ' + (ex - k).toFixed(1) + ' ' + ey.toFixed(1)
        + ' ' + ex.toFixed(1) + ' ' + ey.toFixed(1) + '"/>');
    });
    /* 标签贴框左上角外侧；框顶贴近画布上缘时挪到框内，别被覆盖层裁掉 */
    if (frameLabel) {
      var wb = worldBox(ids);
      var text = '已选 ' + ids.length + ' 个'
        + (wb ? ' · ' + Math.round(wb.w) + '×' + Math.round(wb.h) : '');
      if (frameLabel.textContent !== text) frameLabel.textContent = text;
      var lx = Math.max(2, r.left - FRAME_PAD - b.left);
      var ly = r.top - FRAME_PAD - b.top - 26;
      if (ly < 2) ly = r.top - FRAME_PAD - b.top + 4;
      frameLabel.style.transform = 'translate3d(' + lx.toFixed(1) + 'px,' + ly.toFixed(1) + 'px,0)';
    }
    decorWires = parts.length;
    var sig = parts.join('');
    if (sig !== decorSig) {
      decorSig = sig;
      wires.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg">' + sig + '</svg>';
    }
    if (decor.hidden) decor.hidden = false;
  }

  /* ------------------------------- 拖线连到已有节点 / 拖到空白新建 ------------------------------- */
  function ensureDragUi() {
    if (!ghost) {
      ghost = document.createElement('div');
      ghost.className = 'mp-ghost';
      ghost.hidden = true;
      ghost.setAttribute('aria-hidden', 'true');
      document.body.appendChild(ghost);
    }
    if (!connectHint) {
      connectHint = document.createElement('div');
      connectHint.className = 'mp-connect-hint';
      connectHint.hidden = true;
      document.body.appendChild(connectHint);
    }
  }
  function paintGhost(x1, y1, x2, y2, stateCls) {
    ensureDragUi();
    var dx = Math.min(180, Math.max(40, Math.abs(x2 - x1) * 0.45));
    var d = 'M ' + x1.toFixed(1) + ' ' + y1.toFixed(1)
      + ' C ' + (x1 + dx).toFixed(1) + ' ' + y1.toFixed(1)
      + ', ' + (x2 - dx).toFixed(1) + ' ' + y2.toFixed(1)
      + ', ' + x2.toFixed(1) + ' ' + y2.toFixed(1);
    ghost.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg"><path class="mp-ghost-line'
      + (stateCls ? ' ' + stateCls : '') + '" d="' + d + '"/></svg>';
    if (ghost.hidden) ghost.hidden = false;
  }
  function hideGhost() {
    if (ghost && !ghost.hidden) { ghost.hidden = true; ghost.innerHTML = ''; }
  }
  function setDragHover(id, badId) {
    id = id || ''; badId = badId || '';
    if (drag.hoverId === id && drag.hoverBadId === badId) return;
    var prev = drag.hoverId && nodeEl(drag.hoverId);
    if (prev) prev.classList.remove('ab-connect-target');
    var prevBad = drag.hoverBadId && nodeEl(drag.hoverBadId);
    if (prevBad) prevBad.style.outline = '';
    var next = id && nodeEl(id);
    if (next) next.classList.add('ab-connect-target');
    var nextBad = badId && nodeEl(badId);
    if (nextBad) nextBad.style.outline = '2px solid rgba(255,92,92,.85)';
    drag.hoverId = id;
    drag.hoverBadId = badId;
  }
  /* 评估把选中集连到 targetId 的可行性：只要至少 1 条能连就允许放手批量连线 */
  function evalTarget(targetId, ids) {
    var s = st(), A = ab();
    if (!s) return { ok: false, id: '', okCount: 0, total: ids.length, reason: '画布未就绪' };
    if (!targetId || !nodeById(targetId)) return { ok: false, id: '', okCount: 0, total: ids.length, reason: '空白' };
    var idSet = {};
    ids.forEach(function (x) { idSet[String(x)] = true; });
    if (idSet[String(targetId)]) {
      return { ok: false, id: targetId, okCount: 0, total: ids.length, reason: '节点已在当前选区中' };
    }
    var okCount = 0, firstReason = '';
    ids.forEach(function (id) {
      var reason = '';
      if (A && typeof A.linkReason === 'function') {
        try { reason = A.linkReason(s, id, targetId) || ''; } catch (e) { reason = ''; }
      } else if (String(id) === String(targetId)) {
        reason = '不能连到自己';
      } else if ((s.connections || []).some(function (c) {
        return String(c.from) === String(id) && String(c.to) === String(targetId);
      })) {
        reason = '这两个节点已经连过';
      }
      if (!reason) okCount += 1;
      else if (!firstReason) firstReason = reason;
    });
    return {
      ok: okCount > 0, id: targetId, okCount: okCount, total: ids.length,
      reason: okCount > 0 ? '' : (firstReason || '不可连接')
    };
  }
  function resolveTargetAt(x, y, ids) {
    var hit = null;
    try { hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null; } catch (e) { }
    var id = '';
    var port = hit && hit.closest && hit.closest('.ab-plus, .ab-plus-zone');
    if (port && port.dataset && port.dataset.abId) id = port.dataset.abId;
    if (!id) {
      var node = hit && hit.closest && hit.closest('.h3-node');
      if (node && node.dataset && node.dataset.id) id = node.dataset.id;
    }
    return evalTarget(id, ids || drag.ids);
  }
  /* 批量把选中集连到已有节点：优先委托 canvas-groups.js 的 linkTo（含参考图上限校验），
     没装时用资产桥的 linkReason + connectBridge 就地完成，不依赖浮条脚本。 */
  function linkTo(targetId, customIds) {
    var s = st(), A = ab(), H = h3();
    var ids = sortIds(customIds && customIds.length ? customIds : selection());
    if (!s || !targetId) return { linked: 0, skipped: [] };
    if (ids.length < MIN) { toast('先选中至少 ' + MIN + ' 个节点（Ctrl/⌘ + 框选）', true); return { linked: 0, skipped: [] }; }
    var target = nodeById(targetId);
    if (!target) { toast('目标节点已经不在画布上', true); return { linked: 0, skipped: [] }; }
    if (!customIds && window.__grp && typeof window.__grp.linkTo === 'function') {
      try { return window.__grp.linkTo(targetId); } catch (e) { /* 落到内置兜底 */ }
    }
    var linked = 0, skipped = [];
    ids.forEach(function (id) {
      var reason = '';
      if (A && typeof A.linkReason === 'function') {
        try { reason = A.linkReason(s, id, targetId) || ''; } catch (e) { reason = ''; }
      } else if (String(id) === String(targetId)) {
        reason = '不能连到自己';
      } else if ((s.connections || []).some(function (c) {
        return String(c.from) === String(id) && String(c.to) === String(targetId);
      })) {
        reason = '这两个节点已经连过';
      }
      if (reason) { skipped.push(reason); return; }
      if (A && typeof A.connectBridge === 'function') A.connectBridge(s, id, targetId);
      else (s.connections || (s.connections = [])).push({ id: uid('conn'), from: id, to: targetId });
      linked += 1;
    });
    if (linked) {
      if (H && typeof H.renderWires === 'function') { try { H.renderWires(); } catch (e) { } }
      if (H && typeof H.scheduleSave === 'function') { try { H.scheduleSave(); } catch (e) { } }
    }
    var tally = {};
    skipped.forEach(function (r) { tally[r] = (tally[r] || 0) + 1; });
    var parts = Object.keys(tally).map(function (r) { return r + (tally[r] > 1 ? ' ×' + tally[r] : ''); });
    toast('已连 ' + linked + ' 条到「' + nodeTitle(target) + '」'
      + (skipped.length ? '，跳过 ' + skipped.length + ' 条（' + parts.join('；') + '）' : ''),
      linked === 0);
    pulse(300);
    return { linked: linked, skipped: skipped };
  }
  function dragFrame() {
    if (!drag.pending || !drag.dragging) return;
    var t = resolveTargetAt(drag.lastX, drag.lastY, drag.ids);
    var badId = (!t.ok && t.id && t.reason && t.reason !== '空白') ? t.id : '';
    setDragHover(t.ok ? t.id : '', badId);
    var hint = t.ok
      ? ('松手将 ' + (t.okCount === t.total ? t.total : (t.okCount + '/' + t.total))
        + ' 个节点连到「' + nodeTitle(nodeById(t.id)) + '」 · Esc 取消')
      : badId
        ? (t.reason + '，松手不会连接 · Esc 取消')
        : ('松手在空白处新建并连接 ' + drag.ids.length + ' 个节点 · Esc 取消');
    ensureDragUi();
    if (connectHint.textContent !== hint) connectHint.textContent = hint;
    paintGhost(drag.startX, drag.startY, drag.lastX, drag.lastY, t.ok ? 'is-valid' : (badId ? 'is-invalid' : ''));
  }
  function scheduleDragFrame() {
    if (drag.raf) return;
    if (typeof requestAnimationFrame !== 'function') { dragFrame(); return; }
    drag.raf = requestAnimationFrame(function () { drag.raf = 0; dragFrame(); });
  }
  function enterDragMode() {
    drag.dragging = true;
    ensureDragUi();
    document.body.classList.add('ab-connecting-mode');
    var layer = document.getElementById('nodeLayer');
    if (layer) layer.classList.add('ab-linking');
    if (btn) btn.classList.add('is-active');
    connectHint.hidden = false;
    scheduleDragFrame();
  }
  function cancelDrag(keepGhost) {
    if (drag.raf && typeof cancelAnimationFrame === 'function') {
      try { cancelAnimationFrame(drag.raf); } catch (e) { }
    }
    drag.raf = 0;
    if (drag.listening) unbindDrag();
    document.body.classList.remove('ab-connecting-mode');
    var layer = document.getElementById('nodeLayer');
    if (layer) layer.classList.remove('ab-linking');
    setDragHover('', '');
    if (btn) btn.classList.remove('is-active');
    if (connectHint) connectHint.hidden = true;
    if (!keepGhost) hideGhost();
    drag.pending = false;
    drag.dragging = false;
    drag.ids = [];
  }
  function onDragMove(e) {
    if (!drag.pending) return;
    if (drag.dragging && e.buttons === 0) { cancelDrag(); return; }
    drag.lastX = e.clientX || 0;
    drag.lastY = e.clientY || 0;
    if (!drag.dragging) {
      var dist = Math.abs(drag.lastX - drag.downX) + Math.abs(drag.lastY - drag.downY);
      if (dist < 4) return;
      enterDragMode();
    }
    scheduleDragFrame();
  }
  function onDragUp(e) {
    if (!drag.pending) return;
    var wasDragging = drag.dragging;
    var ids = drag.ids.slice();
    var sx = drag.startX, sy = drag.startY;
    var x = e.clientX || drag.lastX, y = e.clientY || drag.lastY;
    suppressClickUntil = Date.now() + 260;
    if (wasDragging) {
      var t = resolveTargetAt(x, y, ids);
      if (t.ok) {
        cancelDrag();
        linkTo(t.id);
      } else if (t.id && t.reason && t.reason !== '空白') {
        cancelDrag();
        toast(t.reason + '，未连接', true);
      } else {
        /* 拖到空白松手：保留从 + 到落点的虚线并在落点弹出新建菜单，与单选 + 同口径 */
        cancelDrag(true);
        paintGhost(sx, sy, x, y, '');
        openMenu({ sx: x, sy: y });
      }
      return;
    }
    cancelDrag();
    if (menuOpen) closeMenu(); else openMenu();
  }
  function onDragKey(e) {
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      e.stopPropagation();
      cancelDrag();
    }
  }
  function onDragCancel() { cancelDrag(); }
  var DRAG_EVENTS = [
    ['pointermove', onDragMove], ['pointerup', onDragUp],
    ['pointercancel', onDragCancel], ['blur', onDragCancel], ['keydown', onDragKey]
  ];
  function bindDrag() {
    if (drag.listening) return;
    drag.listening = true;
    DRAG_EVENTS.forEach(function (pair) { window.addEventListener(pair[0], pair[1], true); });
  }
  function unbindDrag() {
    if (!drag.listening) return;
    drag.listening = false;
    DRAG_EVENTS.forEach(function (pair) { window.removeEventListener(pair[0], pair[1], true); });
  }
  function startDrag(e) {
    if (e.button !== undefined && e.button !== 0) return;
    var ids = selection();
    if (ids.length < MIN) return;
    e.preventDefault();
    e.stopPropagation();
    var br = btn ? btn.getBoundingClientRect() : null;
    drag.pending = true;
    drag.dragging = false;
    drag.ids = ids;
    drag.downX = drag.lastX = e.clientX || 0;
    drag.downY = drag.lastY = e.clientY || 0;
    drag.startX = (br && br.width) ? (br.left + br.width / 2) : drag.downX;
    drag.startY = (br && br.height) ? (br.top + br.height / 2) : drag.downY;
    bindDrag();
  }

  /* ------------------------------- 按钮 ------------------------------- */
  function ensureBtn() {
    if (btn) return btn;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mp-plus';
    btn.hidden = true;
    btn.setAttribute('aria-label', '引用选中的节点，点击新建或拖线连到目标节点');
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">'
      + '<path d="M12 5v14M5 12h14"/></svg>';
    document.body.appendChild(btn);
    btn.addEventListener('pointerdown', startDrag);
    btn.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() < suppressClickUntil) return;
      if (menuOpen) closeMenu(); else openMenu();
    });
    return btn;
  }
  function hide() {
    if (btn && !btn.hidden) btn.hidden = true;
    hideDecor();
  }
  /* 定位走 transform 的 translate3d（与 ab-plus 同一条通道）：节点自己走 transform，
     圆钮再写 left/top 就慢一帧，拖动时肉眼就是一条拖尾。变了才写。 */
  function putAt(x, y) {
    var sx = x.toFixed(1) + 'px', sy = y.toFixed(1) + 'px';
    if (btn.style.getPropertyValue('--mp-x') !== sx) btn.style.setProperty('--mp-x', sx);
    if (btn.style.getPropertyValue('--mp-y') !== sy) btn.style.setProperty('--mp-y', sy);
  }
  function paint() {
    if (!btn || menuOpen || drag.dragging) return;  /* 菜单开着或拖线中按钮原地不动 */
    var ids = selection();
    if (ids.length < MIN || overlayOpen() || farView()) { hide(); return; }
    var r = selRect(ids);
    if (!r) { hide(); return; }
    if (r.right < -40 || r.left > window.innerWidth + 40
      || r.bottom < -40 || r.top > window.innerHeight + 40) { hide(); return; }
    var cx = r.right + EDGE, cy = r.top + (r.bottom - r.top) / 2;
    var pr = plusRect();
    if (pr && Math.abs(pr.left + pr.width / 2 - cx) < BTN
      && Math.abs(pr.top + pr.height / 2 - cy) < BTN) cy += AVOID;
    /* 圆钮必须落在画布可视区里：包围盒右缘出屏时（横向一排节点、缩放后超出视口）
       它会挂在屏幕外 —— 看着像「没出 +」，功能等于不可达。夹回可视区右缘，
       用户照样点得到；整块选中集都在屏外时才真的不出（上面那几条早退）。 */
    var b = boardRect(), PAD = 12;
    if (cx > b.right - BTN - PAD) cx = b.right - BTN - PAD;
    if (cx < b.left + BTN + PAD) cx = b.left + BTN + PAD;
    if (cy > b.bottom - BTN - PAD) cy = b.bottom - BTN - PAD;
    if (cy < b.top + BTN + PAD) cy = b.top + BTN + PAD;
    if (btn.hidden) btn.hidden = false;
    putAt(cx - BTN / 2, cy - BTN / 2);
    paintDecor(ids, r, cx, cy);
    var t = titleOf(ids) + ' · 点击新建或连线，拖到节点直接连线，拖到空白就地新建';
    if (btn.title !== t) btn.title = t;
  }

  /* ------------------------------- 菜单 ------------------------------- */
  var ICON = {
    text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 6h16M4 12h10M4 18h13"/></svg>',
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3.5" y="4.5" width="17" height="15" rx="2.4"/><path d="M4 16l4.6-4.4 3.6 3.4 3-2.8 4.8 4.6"/><circle cx="9" cy="9.4" r="1.5"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5.5" width="13" height="13" rx="2.4"/><path d="M16 10.5l5-2.8v8.6l-5-2.8z"/></svg>',
    audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 10v4M8 7v10M12 4.5v15M16 7.5v9M20 10.5v3"/></svg>',
    lf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="14" rx="2.2"/><path d="M7 5v14M17 5v14M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>',
    ext: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/><path d="M10.5 7h3a2 2 0 0 1 2 2v4.5"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 0 0-7.07-7.07L10.5 5.43"/><path d="M14 11a5 5 0 0 0-7.07 0L4.81 13.12a5 5 0 0 0 7.07 7.07L13.5 18.57"/></svg>'
  };

  /* 菜单项：内置四类 + 扩展类型（装了才列）。
     「图片编辑」要有底图、「音频生成」要一条参考音频 —— 选中里没有就置灰并写明原因。 */
  function itemsOf(ids) {
    var hasImage = false, hasAudio = false;
    ids.forEach(function (id) {
      var k = kindOf(nodeById(id));
      if (k === 'image') hasImage = true;
      if (k === 'audio') hasAudio = true;
    });
    var list = [
      { k: 'prompt', label: '文本生成', icon: ICON.text, on: true },
      { k: 'image', label: '图片生成', icon: ICON.image, on: true },
      { k: 'edit', label: '图片编辑', icon: ICON.image, on: hasImage, why: hasImage ? '' : '选中的节点里没有图片' },
      { k: 'video', label: '视频生成', icon: ICON.video, on: true },
      { k: 'longform', label: '长视频', icon: ICON.lf, on: true },
      { k: 'voice', label: '音频生成', icon: ICON.audio, on: hasAudio, why: hasAudio ? '' : '音频生成要一条参考音频，选中的节点里没有' }
    ];
    var en = window.__extNodes;
    if (en && typeof en.list === 'function') {
      try {
        en.list().forEach(function (d) {
          if (!d || !d.id) return;
          list.push({ k: 'ext:' + d.id, label: String(d.label || d.id), icon: ICON.ext, on: true });
        });
      } catch (e) { /* 类型目录没就绪：只列内置 */ }
    }
    return list;
  }

  function ensureMenu() {
    if (menu) return menu;
    menu = document.createElement('div');
    menu.className = 'mp-menu';
    menu.hidden = true;
    document.body.appendChild(menu);
    menu.addEventListener('click', function (e) {
      var lb = e.target.closest ? e.target.closest('[data-mp-link]') : null;
      if (lb && !lb.disabled) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        if (window.__grp && typeof window.__grp.startLink === 'function') {
          window.__grp.startLink();
        } else {
          toast('直接从「+」拖线到目标节点即可批量连线');
        }
        return;
      }
      var b = e.target.closest ? e.target.closest('[data-mp]') : null;
      if (!b || b.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      var k = b.getAttribute('data-mp');
      var atDrop = dropAt ? { x: dropAt.w.x, y: dropAt.w.y } : null;
      closeMenu();
      /* create 现在是 async（建编辑节点前要先问目录「哪个工具吃得下这几张」），
         失败别静默：菜单已关，用户只看到一个没动的画布。 */
      create(k, atDrop).catch(function (err) {
        try { toast('新建节点失败：' + ((err && err.message) || err), true); } catch (e) { }
      });
    });
    ['mousedown', 'pointerdown'].forEach(function (t) {
      menu.addEventListener(t, function (e) { e.stopPropagation(); });
    });
    return menu;
  }
  function placeMenu() {
    if (!menu || menu.hidden || !btn) return;
    var b = boardRect();
    var mw = menu.offsetWidth || 190, mh = menu.offsetHeight || 260;
    var M = 8;
    var left, top;
    if (dropAt) {
      /* 拖到空白松手：菜单落在松手位置，越界再夹回画布可视区 */
      left = Math.min(b.right - mw - M, Math.max(b.left + M, dropAt.sx + 8));
      top = Math.min(b.bottom - mh - M, Math.max(b.top + M, dropAt.sy - 12));
    } else {
      var r = btn.getBoundingClientRect();
      /* 先贴按钮右侧，放不下翻到左侧；两侧都不够就夹进画布可视区（宁可离按钮远一点，
         也不能被视口裁掉半截 —— 裁掉的菜单项点不到）。 */
      left = r.right + 10;
      if (left + mw > b.right - M) left = r.left - mw - 10;
      if (left < b.left + M) left = Math.min(b.right - mw - M, Math.max(b.left + M, r.right + 10));
      top = r.top - 8;
      if (top + mh > b.bottom - M) top = b.bottom - mh - M;
      if (top < b.top + M) top = b.top + M;
    }
    var ls = Math.round(left) + 'px', ts = Math.round(top) + 'px';
    if (menu.style.left !== ls) menu.style.left = ls;
    if (menu.style.top !== ts) menu.style.top = ts;
  }
  function openMenu(atPos) {
    var ids = selection();
    if (ids.length < MIN) return;
    if (btn && btn.hidden) { paint(); if (btn.hidden) return; }   /* 没出 + 就别开菜单 */
    dropAt = (atPos && typeof atPos.sx === 'number' && typeof atPos.sy === 'number')
      ? { sx: atPos.sx, sy: atPos.sy, w: screenToWorld(atPos.sx, atPos.sy) }
      : null;
    var m = ensureMenu();
    m.innerHTML = '<div class="mp-menu-title">' + esc(titleOf(ids)) + '</div>'
      + itemsOf(ids).map(function (it) {
        return '<button type="button" data-mp="' + esc(it.k) + '"'
          + (it.on ? '' : ' disabled')
          + (it.why ? ' title="' + esc(it.why) + '"' : '')
          + '>' + (it.icon || '') + '<span>' + esc(it.label) + '</span></button>';
      }).join('')
      + (dropAt ? ''
        : '<div class="mp-menu-sep"></div>'
          + '<button type="button" class="mp-menu-link" data-mp-link="1" title="点击画布上已有节点，把选中的节点批量连过去">'
          + ICON.link + '<span>连到已有节点…</span></button>'
          + '<div class="mp-menu-hint">也可从「+」直接拖线到节点或空白处</div>');
    m.hidden = false;
    menuOpen = true;
    if (btn) btn.classList.add('is-open');
    placeMenu();
    window.addEventListener('pointerdown', outsideClose, true);
  }
  function closeMenu() {
    if (menu) menu.hidden = true;
    dropAt = null;
    hideGhost();
    if (!menuOpen) return;
    menuOpen = false;
    if (btn) btn.classList.remove('is-open');
    window.removeEventListener('pointerdown', outsideClose, true);
    pulse();
  }
  function outsideClose(e) {
    if (!menuOpen) return;
    var t = e.target;
    if ((menu && menu.contains(t)) || (btn && btn.contains(t))) return;
    closeMenu();
  }
  /* Esc 只关菜单：挂在 window 捕获阶段（先于 document 上的 msel），
     否则「关菜单」会顺手把选中集也清掉。 */
  function onKey(e) {
    if (!menuOpen) return;
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    }
  }

  /* ------------------------------- 建节点 + 连线 ------------------------------- */
  /* 连线顺序 = 参考顺序（P1..Pn）：从上到下、从左到右，与截图里线的走向一致 */
  function sortIds(ids) {
    return ids.slice().sort(function (a, b) {
      var na = nodeById(a) || {}, nb = nodeById(b) || {};
      return ((Number(na.y) || 0) - (Number(nb.y) || 0)) || ((Number(na.x) || 0) - (Number(nb.x) || 0));
    });
  }

  async function create(kind, atWorld) {
    var s = st();
    var ids = sortIds(selection());
    if (!s || !s.canvas) { toast('画布未就绪', true); return null; }
    if (ids.length < MIN) { toast('先选中至少 ' + MIN + ' 个节点（Ctrl/⌘ + 框选）', true); return null; }
    var box = worldBox(ids);
    if (!box) { toast('选中的节点已经不在画布上', true); return null; }
    var hasDrop = !!(atWorld && Number.isFinite(Number(atWorld.x)) && Number.isFinite(Number(atWorld.y)));
    var anchorX = hasDrop ? Math.round(Number(atWorld.x)) : Math.round(box.right + GAP);
    var anchorY = hasDrop ? Math.round(Number(atWorld.y)) : Math.round(box.cy);
    var label = kind;
    itemsOf(ids).forEach(function (it) { if (it.k === kind) label = it.label; });

    /* 长视频要先在创建对话框里选配方 / 总时长 / 是否 AI 分段，确认后才建节点并挂素材，
       所以不在这儿就地建一个空 longform —— 委托 canvas-longform 同一个入口（多选浮条 /
       右键菜单也走它），避免两套创建逻辑。 */
    if (kind === 'longform') {
      var lfApi = window.__longform;
      if (!lfApi || typeof lfApi.createFromSelection !== 'function') {
        toast('长视频组件未加载', true);
        return null;
      }
      lfApi.createFromSelection(ids);
      return null;
    }

    var A = ab(), H = h3();
    var made = null, rendered = false;
    if (kind.indexOf('ext:') === 0) {
      var en = window.__extNodes;
      var typeId = kind.slice(4);
      var decl = en && en.types ? en.types[typeId] : null;
      if (!en || typeof en.create !== 'function' || !decl) {
        toast('这个节点类型没装上：' + typeId, true);
        return null;
      }
      var size = Array.isArray(decl['x-size']) ? decl['x-size'] : [];
      var ch = Number(size[1]) || 240;
      made = en.create(typeId, { x: anchorX, y: Math.round(anchorY - ch / 2) });
      rendered = true;                       /* 扩展类型自己整页重绘过 */
    } else if (A && typeof A.addImageGenNode === 'function') {
      /* 资产桥的建节点入口收「中心点」；先落中心，再按真实尺寸贴到包围盒右侧或拖放落点 */
      var at = { x: anchorX + 200, y: anchorY };
      if (kind === 'prompt') made = A.addPromptNode(s, at);
      else if (kind === 'image') made = A.addImageGenNode(s, at);
      else if (kind === 'edit') {
        /* 先问目录「哪个编辑工具吃得下这几张图」再建节点：目录里排第一的编辑工具
           可能只声明一个槽（单图 + 指令），多选两张建出来第二张根本进不了请求
           （2026-12-09 用户：选了两张图，怎么是单图编辑）。 */
        var want = ids.filter(function (id) { return kindOf(nodeById(id)) === 'image'; }).length;
        if (typeof A.ensureToolCaps === 'function') {
          try { await A.ensureToolCaps(); } catch (e) { }
        }
        made = A.addImageEditNode(s, at, want);
        var cap = (made && typeof A.maxRefsOf === 'function') ? A.maxRefsOf(made.imageModel) : 0;
        if (want > 1 && cap && cap < want) {
          toast('这个编辑工具最多吃 ' + cap + ' 张参考图，多出来的不会进请求；'
            + '参数栏的模型下拉里换一个多图编辑模型', false);
        }
      }
      else if (kind === 'video') made = A.addVideoNode(s, at);
      else if (kind === 'voice') made = A.addVoiceNode(s, at);
      if (made) {
        var mh = Number(made.h) || (made.type === 'prompt' ? 120 : 200);
        made.x = anchorX;
        made.y = Math.round(anchorY - mh / 2);
      }
    } else if (H && typeof H.addImageGenNodeAt === 'function') {
      /* 资产桥没加载：退回基线入口（会顺手开完整面板），提示词节点基线没导出就自己推 */
      var p = { x: anchorX + 166, y: anchorY };
      if (kind === 'prompt') {
        made = { id: uid('prompt'), type: 'prompt', x: anchorX,
                 y: Math.round(anchorY - 60), text: '', nodeKind: 'gen' };
        s.nodes.push(made);
        s.selId = made.id;
        if (H.render) H.render();
        if (H.scheduleSave) H.scheduleSave();
      } else if (kind === 'image' || kind === 'edit') {
        var key = kind === 'edit' && H.defaultEditImageModel ? H.defaultEditImageModel().key : undefined;
        made = H.addImageGenNodeAt(p.x, p.y, key);
      } else if (kind === 'video') made = H.addVideoNodeAt(p.x, p.y);
      else if (kind === 'voice') made = H.addVoiceNodeAt(p.x, p.y);
      rendered = true;
    }
    if (!made) { toast('这个节点类型现在建不出来：' + label, true); return null; }

    var linked = 0, skipped = 0;
    ids.forEach(function (id) {
      if (String(id) === String(made.id)) return;
      var reason = '';
      if (A && typeof A.linkReason === 'function') {
        try { reason = A.linkReason(s, id, made.id) || ''; } catch (e) { reason = ''; }
      }
      if (reason) { skipped += 1; return; }
      if (A && typeof A.connectBridge === 'function') A.connectBridge(s, id, made.id);
      else (s.connections || (s.connections = [])).push({ id: uid('conn'), from: id, to: made.id });
      linked += 1;
    });

    s.selId = made.id;
    /* 整页重绘：只画一张卡（__ab.commit）的话，左侧节点列表与「N 个节点」会停在旧值，
       用户看不见自己刚建的节点。建节点是低频动作，这里要一致性不要省这一帧。 */
    if (H && typeof H.render === 'function') {
      try { H.render(); } catch (e) { if (!rendered && A && typeof A.commit === 'function') A.commit(s, made, null); }
    } else if (!rendered && A && typeof A.commit === 'function') A.commit(s, made, null);
    if (H && typeof H.renderWires === 'function') { try { H.renderWires(); } catch (e) { } }
    reveal(made.id);
    if (H && typeof H.scheduleSave === 'function') { try { H.scheduleSave(); } catch (e) { } }
    /* 选中集交给基线单选（新节点），别让「+」继续挂着旧选中 */
    if (window.__msel && typeof window.__msel.clear === 'function') {
      try { window.__msel.clear(); } catch (e) { }
    }
    pulse();
    toast('已新建「' + label + '」并引用 ' + linked + ' 个节点'
      + (skipped ? '（' + skipped + ' 条连线跳过：已连过或会成环）' : ''));
    return made;
  }

  /* 新节点落在视野外就平移过去（只改 view.x/y，不动缩放 —— focusNode 会顺手把
     缩放改到 0.28~0.82，用户刚摆好的视角被重置）。 */
  function reveal(id) {
    var H = h3(), s = st();
    var el = nodeEl(id);
    if (!H || typeof H.applyView !== 'function' || !s || !s.view || !el) return;
    var r = el.getBoundingClientRect(), b = boardRect();
    if (!r.width) return;
    var M = 56, dx = 0, dy = 0;
    if (r.right > b.right - M) dx = b.right - M - r.right;
    else if (r.left < b.left + M) dx = b.left + M - r.left;
    if (r.bottom > b.bottom - M) dy = b.bottom - M - r.bottom;
    else if (r.top < b.top + M) dy = b.top + M - r.top;
    if (!dx && !dy) return;
    s.view.x = Math.round((Number(s.view.x) || 0) + dx);
    s.view.y = Math.round((Number(s.view.y) || 0) + dy);
    try { H.applyView(); } catch (e) { }
  }

  /* ------------------------------- 刷新调度 ------------------------------- */
  /* 只在「刚有交互」的窗口里逐帧刷新：静止时一次也不跑（读 getBoundingClientRect
     是强制布局，常驻 rAF 是纯浪费）。 */
  function pulse(ms) {
    hotUntil = Math.max(hotUntil, Date.now() + (ms || HOT_MS));
    if (typeof requestAnimationFrame !== 'function') { paint(); return; }
    if (rafOn) return;
    rafOn = true;
    var step = function () {
      paint();
      if (menuOpen) placeMenu();
      if (Date.now() < hotUntil) requestAnimationFrame(step);
      else rafOn = false;
    };
    requestAnimationFrame(step);
  }

  /* ------------------------------- 启动 ------------------------------- */
  function boot() {
    if (window.__mp) return;
    ensureBtn();
    ensureMenu();
    ensureDecor();
    window.addEventListener('msel:change', function () { pulse(260); });
    window.addEventListener('mousemove', function () { pulse(220); }, true);
    window.addEventListener('wheel', function () { pulse(320); }, { capture: true, passive: true });
    window.addEventListener('resize', function () { pulse(320); });
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', function () { cancelDrag(); closeMenu(); });
    var n = 0;
    var t = setInterval(function () {
      n += 1;
      var layer = document.getElementById('nodeLayer');
      if (layer && typeof MutationObserver !== 'undefined') {
        new MutationObserver(function () { pulse(260); })
          .observe(layer, { childList: true, subtree: false });
        clearInterval(t);
      } else if (n > 40) clearInterval(t);
    }, 120);
    pulse();
    window.__mp = {
      version: VERSION,
      sync: function () { paint(); },
      open: openMenu,
      close: closeMenu,
      create: create,
      linkTo: linkTo,
      evalTarget: function (targetId) { return evalTarget(targetId, selection()); },
      dragging: function () { return drag.dragging; },
      items: function () { return itemsOf(selection()); },
      title: function () { return titleOf(selection()); },
      visible: function () { return !!(btn && !btn.hidden); },
      decor: function () { return { frame: !!(decor && !decor.hidden), wires: decorWires,
        label: frameLabel ? frameLabel.textContent : '' }; },
      menuOpen: function () { return menuOpen; }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
