/* hardcode-audit: ui-form —— 素材筛选的 KINDS/VIEWS 是界面分组；审计跳过，新增模型/模板清单不在此列 */
/* 画布 · 资产桥（补丁层追加，不改基线 h3-canvas.js 一行）
 *
 * 第二轮补齐资产与节点入口：
 *   1. 资产面板 —— 顶栏「资产」chip，列 /api/assets 的资产库（图片/视频/音频/文件），
 *      点卡片放大看，放大层里按「插入画布」才建节点（避免误点）；
 *      卡片角标「编辑」「视频」直接建对应生成节点并连线
 *      （素材库走 SQLite + /api/assets，节点工具条只做快捷入口）。
 *   2. 节点 hover 左右 + 号 —— 左 + = 快速插入素材（面板按类型过滤定位），
 *      右 + = 快速新建下游（视频片段/图片编辑/图片生成/提示词）并自动连线
 *      （已有端口拖线 + 线尾菜单，这里补的是「一键建好并连上」）。
 *   3. 选中媒体节点的拖/贴替换 —— 有选中媒体节点时，拖文件/粘贴不再新建节点，
 *      而是替换该节点内容：图片走版本池（images 追加 + finalUrl 指向新图），
 *      视频走段池（seg.results 追加 + seg.result 指向新片）。
 *      下游连线与参数天然保留（节点 id 不变），语义落在已有的版本池模型上。
 *
 * 渲染补丁（renderBridge）：上游 render() 不在 __h3 钩子里，追加组件 push 节点后
 * 上游不会重绘（scheduleSave 只存盘）。这里按 renderNodes 的增量口径自己铺 DOM
 * （h3-canvas.js:1233：无元素则建、transform 摆位、_html 变了才重建 innerHTML、
 * sel/running class 同步），铺完删除节点 _html 逼上游下一次 render 按真数据校正。
 * 连线层 renderWires 同理不可调，铺完 DOM 后派发一次 noop 的 style 变更触发
 * 既有 MutationObserver 兜底（P0 的 canvas-node-ux 已有 observer 循环跟随）。
 *
 * 2026-11-08 第六轮（+ 号交互重写）：
 *   A. 端口热区 + 拖线状态机 —— capture 起线、4px 阈值、ghost 线、三级落点、
 *      pointerup/pointercancel/blur/Esc 四重兜底；
 *   B. 左右双菜单 —— 短点击双菜单同开、两列图标网格、候选按侧别与节点类型过滤、
 *      拖到空白只开单菜单。
 *   另补：BFS 环检测、落空白保留新建入口、连线后调 `__h3.renderWires()` 立即重画。
 *
 * 2026-11-12（素材卡右上角是替换和版本）：素材卡右上角加两个
 *   圆钮（ab-card-tools）——⇄ 替换素材、🕐 版本（开 __vhist 生成历史弹窗）。
 *   observer 补挂对抗基线整卡重建；版本入口收敛到圆钮，素材卡上不再显示基线的
 *   「N 版 ›」角标；dock 对素材卡回到「替换 / 工具」两个入口。
 *
 * 约束（AGENTS.md R3 / docs/PLAN.md 1.3）：
 *   - 只读 window.__h3 暴露的 state / scheduleSave / imageVersions / finalImageUrl /
 *     setFinalImage；DOM 只追加（面板/菜单挂 body，+ 号是 fixed 浮层跟随 hover 节点）；
 *   - 不包装 window.fetch，不碰上游事件绑定的既有分支（+ 号挂 document capture，
 *     上游 board mousedown 对 .h3-port 的拖线照旧——我们自己的 + 不放在 .h3-port 里）。
 */
(() => {
  'use strict';

  /* ----------------------------- 基础工具 ----------------------------- */

  const st = () => (window.__h3 && window.__h3.state) || null;

  function toast(msg, isErr) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), isErr ? 4200 : 2200);
  }

  const esc = s => String(s ?? '').replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* UUIDv4：旧的时间戳+4 位随机在批量建节点时会撞（2026-11-22 画布断头线事故） */
  function uid(p) {
    const c = window.crypto || {};
    const head = p ? p + '_' : '';
    if (typeof c.randomUUID === 'function') return head + c.randomUUID().replace(/-/g, '');
    const b = new Uint8Array(16);
    if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return head + Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  }

  const pickEl = id => document.getElementById('n_' + id);

  function fileKindOf(file) {
    if (!file) return '';
    const type = String(file.type || '').toLowerCase();
    const name = String(file.name || '').toLowerCase();
    if (type.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/.test(name)) return 'video';
    if (type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|flac)$/.test(name)) return 'audio';
    if (type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(name)) return 'image';
    return '';
  }

  function guessKind(url) {
    const u = String(url || '').split('?')[0].toLowerCase();
    if (/\.(mp4|webm|mov|m4v)$/.test(u)) return 'video';
    if (/\.(mp3|wav|m4a|aac|ogg|flac)$/.test(u)) return 'audio';
    return 'image';
  }

  /* 口径与基线 thumbUrlFor 一致：只有本机 /assets/ 与 /api/view 走预览缩略图，
     外部 http / data: 原样返回（套上 media-preview 只会拿到一张裂图）。 */
  function thumbUrlFor(url, w) {
    if (!url) return '';
    return /^\/assets\//.test(url) || /^\/api\/view(\b|$)/.test(url)
      ? '/api/media-preview?url=' + encodeURIComponent(url) + '&w=' + (w || 360)
      : url;
  }

  /* 卡片缩略图档位：基线 h3-canvas.js 整份包在 IIFE 里，`thumbTierForCard`
     不是全局函数（只导出 `__h3ThumbFit` 一个出口）—— 这里写裸标识符会抛
     ReferenceError，蒙版工作室「重绘选区」落新节点时整条链就断在渲染上
     （2026-12-12 用户：「失败：thumbTierForCard is not defined」）。
     跟 canvas-img-quality.js 同一口径：出口在就有档位，没有就退回基线近景档。 */
  const FALLBACK_THUMB_W = 800;
  function thumbTierForCard(cssW, s, cssH) {
    const fit = window.__h3ThumbFit;
    if (!fit || typeof fit.forCard !== 'function') return FALLBACK_THUMB_W;
    try { return fit.forCard(cssW, s, cssH) || FALLBACK_THUMB_W; } catch (e) { return FALLBACK_THUMB_W; }
  }

  /* 屏幕坐标 → 世界坐标（同 canvas-node-ux.js 的反推实现） */
  function screenToWorld(cx, cy) {
    const s = st();
    const board = document.getElementById('board');
    if (!s || !board) return { x: 0, y: 0 };
    const b = board.getBoundingClientRect();
    const v = s.view || { x: 0, y: 0, s: 1 };
    return { x: (cx - b.left - v.x) / v.s, y: (cy - b.top - v.y) / v.s };
  }

  function boardCenter() {
    const board = document.getElementById('board');
    if (!board) return { x: 0, y: 0 };
    const b = board.getBoundingClientRect();
    return screenToWorld(b.left + b.width / 2, b.top + b.height / 2);
  }

  function scheduleSaveSafe() {
    try { window.__h3.scheduleSave && window.__h3.scheduleSave(); } catch (e) { }
  }

  /* 上游 nodeTitle 的近口径（KIND_LABEL + 自定义 title） */
  const KIND_LABEL = { video: '视频节点', image: '图片节点', audio: '音频', text: '提示词' };
  function nodeTitle(n) {
    if (!n) return '节点';
    const custom = String(n.title || '').trim();
    if (custom) return custom.slice(0, 24);
    /* 占位卡（先落卡再跑）的标题就是它在干的事；与 h3-canvas.js 的 nodeTitle 同一口径，
       这边漏了就会出现「卡头写着图片节点、底部进度条写着高清修复 · 2048」的分叉。 */
    const pend = n.pending && n.pending.label ? String(n.pending.label).trim() : '';
    if (pend) return pend.slice(0, 24);
    if (n.type === 'minimax') return String(n.id || '视频');
    if (n.type === 'longform') return '长视频 · 整曲';   // 与基线 KIND_LABEL 视频口径一致
    if (n.type === 'voice') return '音频生成';
    if (n.type === 'prompt') return String(n.id || '提示词');
    return KIND_LABEL[guessKind((n.images && n.images[0] && n.images[0].url) || '')] || String(n.id || '');
  }

  /* --------------------------- 渲染补丁 ---------------------------
   * 上游 render() 不在 __h3 里。按 renderNodes（h3-canvas.js:1233-1251）的
   * 增量口径自己铺：无元素则建、transform 摆位、_html 变了才重建 innerHTML。
   * 卡面 HTML 用「极简版」——标题 + 媒体占位/图片，样式类全部复用上游的
   * .h3-node/.h3-card/.h3-media/.h3-ph；铺完把 el._html 删掉，上游下一次
   * renderNodes 因 `_html !== html` 必然整块重建成本它的完整卡面（连线流光、
   * 版本角标、播放条都回来）。等价于「乐观展示 + 上游校正」，不会留脏 DOM。
   */
  function minimalNodeHTML(n) {
    const kind = n.type === 'minimax' ? 'video'
      : n.type === 'voice' ? 'audio'
        : n.type === 'prompt' ? 'text' : 'image';
    const title = esc(nodeTitle(n));
    let media = '';
    if (kind === 'text') {
      media = `<div class="h3-card"><div class="h3-node-text"><span class="h3-node-text-in">${esc(n.text || '空提示词')}</span></div></div>`;
    } else {
      const it = (n.images && n.images[0]) || null;
      const url = it ? (typeof it === 'string' ? it : (it.url || '')) : '';
      const k = it && it.kind ? it.kind : guessKind(url);
      /* 极简卡只是骨架，但宽高也得跟基线同一口径：cardW/cardH 优先（长视频/规范卡
         有这一对），缺省才退回 n.w/n.h（含标题栏 24）。旧写法直接吃 n.w，长视频节点
         带着创建时的 430 会把 430 宽的媒体框铺进 332 宽的卡里（2026-12-26 溢出）。 */
      const boxW = Number(n.cardW) || (n.type === 'longform' ? 332 : Number(n.w) || 0);
      const boxH = Number(n.cardH) || (n.h ? Number(n.h) - 24 : 0);
      if (url && !n._pending) {
        media = k === 'video'
          ? `<div class="h3-card"><div class="h3-media" style="width:${boxW || 430}px;height:${boxH || 242}px"><video src="${esc(url)}" playsinline preload="metadata"></video></div></div>`
          : k === 'audio'
            ? `<div class="h3-card"><div class="h3-media h3-audio" style="width:${boxW || 332}px;height:${boxH || 168}px"><div class="h3-audio-ico">♪</div><audio src="${esc(url)}" controls preload="metadata"></audio></div></div>`
            : (() => {
              /* 图卡片必须带基线的三件套（h3-canvas.js:1944-1949）：src = 当前档，
                 data-full / data-src = 原图地址，data-thumb-lg = 满宽档。
                 少写一件，远景层就把「96」当成恢复值记下来，放大后升不回去，
                 清晰度层也接不上（它只认 data-full / data-src）——
                 2026-12-12「图片重绘刚出来的节点怎么这么糊」就是少这三件。 */
              const bw = boxW || 332;
              const bh = boxH || 220;
              const lg = thumbUrlFor(url, thumbTierForCard(bw, 1, bh));
              const th = thumbUrlFor(url, thumbTierForCard(bw, null, bh));
              return `<div class="h3-card"><div class="h3-media" style="width:${bw}px;height:${bh}px"><img src="${esc(th)}" data-full="${esc(url)}" data-src="${esc(url)}"${lg !== th ? ` data-thumb-lg="${esc(lg)}"` : ''} alt="" loading="lazy" decoding="async"></div></div>`;
            })();
      } else {
        const ph = n._pending ? '导入中…' : (kind === 'video' ? '待生成视频' : kind === 'audio' ? '空音频节点' : '空图片节点');
        media = `<div class="h3-card"><div class="h3-media" style="width:${boxW || 332}px;height:${boxH || 220}px"><div class="h3-ph"><span>${esc(ph)}</span></div></div></div>`;
      }
    }
    return `<div class="h3-node-head"><b>${title}</b></div>${media}`;
  }

  /* 被生成节点吞掉、无下游连线的 output 不单独显示（上游 displayNodes 同款语义，
     h3-canvas.js:1172 absorbedOutputIds；铺 DOM 前先排除，避免双卡） */
  function absorbedIds(s) {
    const hasDown = new Set((s.connections || []).map(c => c.from));
    const out = new Set();
    (s.connections || []).forEach(c => {
      const from = (s.nodes || []).find(n => n.id === c.from);
      const to = (s.nodes || []).find(n => n.id === c.to);
      if (!from || !to) return;
      const gen = from.type === 'minimax' || from.type === 'voice';
      if (gen && to.type === 'output' && !hasDown.has(to.id)) out.add(to.id);
    });
    return out;
  }

  /* 单个节点铺骨架：只给「上游还没渲染过」的卡面铺一次极简版。
     ★ 渲染权铁律（2026-11-08）：上游 renderNodes 用 el._html 做增量缓存，
     追加组件绝不能再按自己的 minimalNodeHTML 去比对该字段 —— 两套渲染器会
     互相判对方过期，一次 commit 就能让整张画布来回重建、所有图片闪一遍。
     已有 _html 的元素一律不碰，内容归上游管。 */
  function renderNodeLocal(id) {
    const s = st();
    if (!s) return;
    const n = (s.nodes || []).find(x => x.id === id);
    const layer = document.getElementById('nodeLayer');
    if (!n || !layer) return;
    /* 被吞的成片壳（output 无出边）不许上画布：排版层 paintAll 会把「碰过的节点」
       全量重绘一遍，output 壳在 nodeImagesOf 里也有 mp4 产物、被 catGroups 收进排版，
       没有这道闸就会凭空挂出一张「视频节点」空卡（2026-12-13 用户：截尾帧后自己多了
       一个视频节点——就是尾帧派生触发的排版把 H3-C01 的成片壳画出来了）。 */
    if (absorbedIds(s).has(n.id)) {
      const stale = pickEl(id);
      if (stale) { stale.remove(); }
      return;
    }
    let el = pickEl(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'h3-node';
      el.id = 'n_' + id;
      el.dataset.id = id;
      layer.appendChild(el);
    }
    el.style.transform = `translate3d(${Number(n.x || 0)}px,${Number(n.y || 0)}px,0)`;
    if (!el._html) {
      const html = minimalNodeHTML(n);
      el.innerHTML = html;
      el._html = html;
    }
    el.classList.toggle('sel', s.selId === n.id);
  }

  /* 兼容导出：只补缺失/未渲染的 DOM，不重写任何已有节点的内容。
     清理仍保留（节点被删时要摘残留元素），但它只读 children、不写其它节点。 */
  function renderBridge() {
    const s = st();
    if (!s) return;
    const layer = document.getElementById('nodeLayer');
    if (!layer) return;
    const absorbed = absorbedIds(s);
    (s.nodes || []).forEach(n => {
      if (!n || absorbed.has(n.id)) return;
      const el = pickEl(n.id);
      if (el && el._html) return;      // 上游已接管：一行不碰
      renderNodeLocal(n.id);
    });
    [...layer.children].forEach(el => {
      const id = el.dataset && el.dataset.id;
      const live = id && (s.nodes || []).some(n => n.id === id);
      if (!live) el.remove();
    });
  }

  /* 节点自身的最终媒体地址（图片取版本池/最终版，视频取当前段成片） */
  function nodeFinalUrl(n) {
    if (!n) return '';
    if (n.type === 'minimax') {
      const seg = Array.isArray(n.segments) && n.segments.length
        ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
      const r = seg && (seg.result || (Array.isArray(seg.results) ? seg.results[0] : null));
      return (r && (r.url || r.path)) || '';
    }
    const pool = Array.isArray(n.images) ? n.images : [];
    const last = pool[pool.length - 1];
    /* 只有 n.url 的卡（老 output 节点 images 为空）也要能取到成片：上传视频 /
       素材卡 / 超分面板取源都走这里，漏了 n.url 会让这类节点取不到源。 */
    return n.finalUrl || (typeof last === 'string' ? last : (last && (last.url || last.path || last.src))) || n.url || '';
  }

  /* 只切指定几张卡的选中态（commit 后把选中交回底图节点时用），不扫全画布 */
  function markSel(ids, selId) {
    ids.forEach(id => {
      const el = pickEl(id);
      if (el) el.classList.toggle('sel', id === selId);
    });
  }

  /* 「只动这一个」的刷新：替换上传/换版本后只更新该节点，不遍历全画布。
     标一个上游看不懂的 _html 签名，让上游下次 renderNodes 仅用完整版重建这一张卡。 */
  function refreshOne(id) {
    const s = st();
    if (!s) return;
    const n = (s.nodes || []).find(x => x.id === id);
    if (!n) return;
    const el = pickEl(id);
    if (!el || !el._html) { renderNodeLocal(id); return; }
    const url = nodeFinalUrl(n);
    const img = el.querySelector && el.querySelector('.h3-media img');
    const video = el.querySelector && el.querySelector('.h3-media video');
    let patched = false;
    /* 换素材后重挂 src：档位跟基线同一个公式（按卡片屏幕像素吸附），
       别再写死 640 —— 4K 源上 640 会先被请求一次再被 fit 档替换，白跑一趟。
       data-* 三件套跟着一起换：只改 src 会让清晰度层拿着旧版本的 data-src
       把卡片又拉回上一版（换版本看不出变化）。 */
    if (url && img) {
      const box = el.querySelector('.h3-media');
      const cssW = (box && box.offsetWidth) || Number(n.w || 332);
      const cssH = (box && box.offsetHeight) || Number(n.h ? n.h - 24 : 220);
      const lg = thumbUrlFor(url, thumbTierForCard(cssW, 1, cssH));
      const th = thumbUrlFor(url, thumbTierForCard(cssW, null, cssH));
      img.setAttribute('src', th);
      img.setAttribute('data-full', url);
      img.setAttribute('data-src', url);
      if (lg !== th) img.setAttribute('data-thumb-lg', lg);
      else img.removeAttribute('data-thumb-lg');
      img.removeAttribute('data-iq-done');      /* 让清晰度层按新地址重算一次 */
      img.removeAttribute('data-fm-src');       /* 远景层留的旧值一起做废 */
      patched = true;
    }
    if (url && video) { video.setAttribute('src', url); patched = true; }
    if (!patched) {
      el.style.transform = `translate3d(${Number(n.x || 0)}px,${Number(n.y || 0)}px,0)`;
      el.innerHTML = minimalNodeHTML(n);
      el._html = 'ab:minimal:' + id;
      el.classList.toggle('sel', s.selId === n.id);
    } else {
      el._html = 'ab:patched:' + id;
      paintCardTools([el]);
    }
  }

  /* ----------------------------- 建节点 ----------------------------- */

  /* 新节点的默认值全部来自 __h3（目录 + canvas_ui 规格）：图片工具按 mode 选
   * 默认项，视频模板取目录的默认工作流。这里不再抄一份模型短名。
   *
   * 画幅/清晰度分两套：文生图吃目录第一档（16:9 / 1024），**图片编辑一律
   * 跟随底图**（比例 '原图'、长边 0）——编辑是按底图改，锁死画幅会裁切、
   * 压清晰度会降质（2026-11-28 用户口径）。'原图' 是前端专用档，不进
   * 服务端画幅白名单，出图时由 runImage 量底图现算（见 h3-canvas sourceDims）。 */
  /* 每个工具能吃几张素材（`max_refs`，0 = 不限）。画布侧只在这里缓存一份：
     建节点要按「这次挂几张」挑工具，参数栏也要能提前说清超限，别各自发一遍请求
     再读出不同的时间点。目录是唯一真源（app/resource_spec.py 的 tools_for）。 */
  let toolCaps = null;
  let toolCapsTask = null;
  function ensureToolCaps() {
    if (toolCaps) return Promise.resolve(toolCaps);
    if (toolCapsTask) return toolCapsTask;
    toolCapsTask = fetch('/api/canvas/resources/tools', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ class: 'image' })
    }).then(res => (res.ok ? res.json() : null))
      .then(data => {
        const map = {};
        ((data && data.tools) || []).forEach(t => { if (t && t.key) map[t.key] = t.max_refs || {}; });
        toolCaps = map;
        toolCapsTask = null;
        return map;
      })
      .catch(() => { toolCapsTask = null; return null; });
    return toolCapsTask;
  }
  /* 这个工具最多吃几张（0 / 拿不到 = 不限）。kind 缺省按图。 */
  function maxRefsOf(key, kind) {
    const row = (toolCaps && toolCaps[String(key || '')]) || null;
    if (!row) return 0;
    const n = Number(row[kind || 'images']) || 0;
    return n > 0 ? n : 0;
  }

  function bridgeDefaults(want) {
    const h = window.__h3 || {};
    const models = (h.imageModels && h.imageModels) || [];
    const a = (h.aspects && h.aspects()) || {};
    const first = (a.list && a.list[0]) || '';
    const longEdge = ((a.longEdges && a.longEdges[0]) || {}).v || '';
    const pick = list => (list.find(m => m.default) || list[0] || {});
    /* 要挂 N 张就挑一个吃得下 N 张的编辑工具（0=不限也算吃得下）；一个都没有
       才退回旧口径（默认项 → 第一个）。2026-12-09 用户：多选两张点「图片编辑」，
       建出来的节点绑着目录里第一个编辑工具（只声明一个槽），面板写着单图 + 指令，
       第二张图根本进不了请求。 */
    /* 双模模型（modes 同时有 t2i 与 edit）基线 mode 归 t2i，但它真能吃参考图，
       挑编辑工具时不能把它漏掉 —— 判据看 modes 全集，不只看 mode 单值。 */
    const edits = models.filter(m => modelEatsRefs(m));
    const wide = Number(want) > 1
      ? edits.filter(m => { const cap = maxRefsOf(m.key); return !cap || cap >= Number(want); })
      : [];
    /* 编辑类默认：注册表槽位默认（defaultEdit）优先，其次目录 default 标记 */
    const edit = wide.find(m => m.defaultEdit) || wide.find(m => m.default) || wide[0]
      || edits.find(m => m.defaultEdit) || edits.find(m => m.default) || edits[0] || {};
    return {
      /* 编辑类默认项：能接住 want 张的优先，其次目录默认项 */
      edit: edit.key || '',
      t2i: pick(models.filter(m => m.mode !== 'edit')).key || '',
      video: ((h.defaults && h.defaults()) || {}).video || '',
      /* 音频节点和视频节点一样，默认模板只从画布规格取（目录里的 audio 槽位默认），
         这里不抄文件名；新建时写实 node.workflow，菜单才知道当前是哪条模板。 */
      audio: ((h.defaults && h.defaults()) || {}).audio || '',
      aspect: first || '',
      long: Number(longEdge) || 0,
      editAspect: '原图',
      editLong: 0
    };
  }

  function nextVideoIdLocal(s) {
    const h3max = (s.nodes || []).reduce((m, n) => {
      const hit = String(n.id || '').match(/^H3-(\d{1,3})$/i);
      return hit ? Math.max(m, Number(hit[1])) : m;
    }, 0);
    if (h3max) return 'H3-' + String(h3max + 1).padStart(3, '0');
    /* C 编号只认「本族 id」：H3-C 开头的才是视频节点编号。裸 /C(\d+)/i 会把
       uuid hex 里的 c 开头串（img_005632**c8098645**1b… → 八位数）当成编号；
       而 \d{1,2} 又只吃两位 —— 'H3-C100' 被当成 10，画布曾有 C99 时下一台算出
       'H3-C100' 正好撞已有节点：push 的是同 id 新节点，卡片复用旧 DOM、连线
       视觉连到旧卡，保存时 dedupe 再把新节点丢掉（2026-12-13 用户：「连的是
       别人的视频节点，不是新增的节点」）。所以限定前缀 + 放宽位数，两头都要。 */
    const cmax = (s.nodes || []).reduce((m, n) => {
      const hit = String(n.id || '').match(/^H3-C(\d+)$/i);
      return hit ? Math.max(m, Number(hit[1])) : m;
    }, 0);
    return 'H3-C' + String(cmax + 1).padStart(2, '0');
  }

  /* 素材节点（type:'image' + images 单元素；上传类节点的上游同款形状 h3-canvas.js:4654） */
  function addAssetNode(s, asset, at) {
    const kind = asset.kind || guessKind(asset.url);
    const node = {
      id: uid(kind === 'video' ? 'vid' : kind === 'audio' ? 'aud' : 'img'),
      type: 'image',
      x: Math.round((at ? at.x : 0) - 166), y: Math.round((at ? at.y : 0) - 122),
      w: 332, h: 244,
      nodeKind: 'asset',   // 资产库上画布的是素材
      images: [{ url: asset.url, kind, name: asset.name || '', origin: 'upload' }],
      name: asset.name || ''
    };
    s.nodes.push(node);
    return node;
  }

  /* 图片编辑节点（mode edit，需要一张底图：把资产连线挂上）。
     want = 这次要挂几张参考图（多选建节点时传进来）：能接住这么多张的编辑工具优先，
     否则仍是目录默认项 —— 单图编辑工具只吃一张，多出来的提交会被 too_many_refs 拦。
     调用方要先 `await ensureToolCaps()`，否则拿不到上限、退回旧口径。 */
  function addImageEditNode(s, at, want) {
    const d = bridgeDefaults(want);
    const node = {
      id: uid('edit'), type: 'image',
      x: Math.round((at ? at.x : 0) - 166), y: Math.round((at ? at.y : 0) - 122),
      w: 332, h: 244, nodeKind: 'gen', images: [], prompt: '',
      imageModel: d.edit, aspectRatio: d.editAspect, imgLong: d.editLong, imgCount: 1
    };
    s.nodes.push(node);
    return node;
  }

  /* 文生图节点 */
  function addImageGenNode(s, at) {
    const d = bridgeDefaults();
    const node = {
      id: uid('img'), type: 'image',
      x: Math.round((at ? at.x : 0) - 166), y: Math.round((at ? at.y : 0) - 122),
      w: 332, h: 244, nodeKind: 'gen', images: [], prompt: '',
      imageModel: d.t2i, aspectRatio: d.aspect, imgLong: d.long, imgCount: 1
    };
    s.nodes.push(node);
    return node;
  }

  /* 视频节点（上游 addVideoNodeAt h3-canvas.js:5346 的形状） */
  function addVideoNode(s, at) {
    const d = bridgeDefaults();
    /* 沿用上一次选的时长，不在每次新建时退回写死的 5 秒 */
    const h = window.__h3 || {};
    const dur = Number(h.lastDuration ? h.lastDuration() : 5) || 5;
    const n = {
      id: nextVideoIdLocal(s), type: 'minimax',
      x: Math.round((at ? at.x : 0) - 215), y: Math.round((at ? at.y : 0) - 133),
      w: 430, h: 266,
      nodeKind: 'gen',
      minimaxEngine: 'comfyui',
      workflow: d.video,
      duration: dur, aspectRatio: '16:9', megapixels: 0.7,
      selectedSegmentId: '', playhead: 0,
      segments: [], materials: [], inputs: [], running: false
    };
    n.segments = [{
      id: uid('seg'), start: 0, duration: dur, prompt: '', aspectRatio: '16:9',
      megapixels: 0.7, refs: [], result: null, results: [], trimIn: 0, trimOut: dur
    }];
    n.selectedSegmentId = n.segments[0].id;
    s.nodes.push(n);
    return n;
  }

  function addPromptNode(s, at) {
    const n = {
      id: uid('prompt'), type: 'prompt',
      x: Math.round((at ? at.x : 0) - 150), y: Math.round((at ? at.y : 0) - 60),
      text: '', nodeKind: 'gen'
    };
    s.nodes.push(n);
    return n;
  }

  /* 音频生成节点（音色克隆）。workflow 与基线 addVoiceNodeAt 同口径：
     新建就落默认音频模板，不能只靠 runVoice 运行时回退——模型菜单按 workflow
     判「当前是哪条」，空值会让默认行一直高亮、换模板筛选也跟着错。 */
  function addVoiceNode(s, at) {
    const d = bridgeDefaults();
    const n = {
      id: uid('tts'), type: 'voice',
      x: Math.round((at ? at.x : 0) - 166), y: Math.round((at ? at.y : 0) - 122),
      w: 332, h: 168, nodeKind: 'gen', prompt: '', images: [], history: [], name: '',
      workflow: d.audio
    };
    s.nodes.push(n);
    return n;
  }

  function connectBridge(s, from, to) {
    if (!from || !to || from === to) return;
    if ((s.connections || []).some(c => c.from === from && c.to === to)) return;
    s.connections.push({ id: uid('conn'), from, to });
  }

  /* addConnection 只防自连 / 重复边，允许成环。
     本项目是「上游素材 → 生成节点」的执行图，成环会让上游参考素材自引用，
     所以这里自补一条 BFS：加 from→to 之前，看 to 是否能沿现有边走回 from。 */
  function wouldCycle(s, from, to) {
    if (!from || !to || from === to) return true;
    const adj = new Map();
    (s.connections || []).forEach(c => {
      if (!adj.has(c.from)) adj.set(c.from, []);
      adj.get(c.from).push(c.to);
    });
    const seen = new Set([to]);
    const q = [to];
    while (q.length) {
      const cur = q.shift();
      if (cur === from) return true;
      (adj.get(cur) || []).forEach(n => { if (!seen.has(n)) { seen.add(n); q.push(n); } });
    }
    return false;
  }

  /* 连线校验口径集中一处：返回 '' 表示可以连，否则是给用户看的拒绝理由 */
  function linkReason(s, from, to) {
    if (!from || !to) return '连线端点无效';
    if (from === to) return '不能连到自己';
    if ((s.connections || []).some(c => c.from === from && c.to === to)) return '这两个节点已经连过';
    if (wouldCycle(s, from, to)) return '这条连线会造成循环';
    return '';
  }

  /* 连线 + 立刻重画连线层 + 存盘。上游 __h3 有 renderWires 钩子（h3-canvas.js:5990），
     不调的话刚连上的线要等下一次上游 render 才出现。 */
  function linkNodes(s, from, to) {
    const reason = linkReason(s, from, to);
    if (reason) return reason;
    connectBridge(s, from, to);
    try { window.__h3.renderWires && window.__h3.renderWires(); } catch (e) { }
    scheduleSaveSafe();
    return '';
  }

  /* ---------------- 参考图 × 模型适配（P0-3，2026-12-18） ----------------
     病根：先建图片节点（默认文生图）再连入/上传参考图，没有任何一层把
     「连线变了」翻译成「模型还吃不吃得下」，参考图被送进无 source 槽的
     工作流静默丢掉、照常报成功。这里收口三件事：
       1) 冲突判定 imageRefConflict：有参考图但模型 modes 不含 edit/i2i，
          或张数超过目录 max_refs（cap>0 才算声明了上限；0 是「没声明/
          不限」，不能拿它当「一张都吃不下」——文生图靠 modes 判）。
       2) 自动适配 adaptImageNode：用户没显式选过模型（modelPinned 不为
          true）→ 切到目录里能吃当前张数的默认编辑模型 + toast 明说；
          显式选过 → 不动，冲突条（dock）+ 生成前确认兜底。
       3) 观察器 watchImageRefs：连线入口有七八处（基线拖线/资产桥/dock
          上传/多选/助手），逐个挂钩必漏；按签名轮询 state 一处收口。
          载入宽限期内只记基线不动作（老画布打开不许被擅自换模型），
          之后张数变化才适配；删最后一张不切回（只在张数增加/新节点
          带图出现时适配，减少时什么都不做）。
     modelPinned 的来源：dock 参数条选模型时显式写；其它入口（模型菜单/
     完整面板/助手）改 imageModel 被观察器发现「模型变了但不是我切的」
     时补记 —— 显式选择不该因为入口不同就被自动适配覆盖。老画布没有
     这个字段 = 未锁定，但载入基线保护它不被打开即改。 */
  function modelEatsRefs(m) {
    if (!m) return false;
    const modes = Array.isArray(m.modes) ? m.modes : [];
    if (modes.length) return modes.indexOf('edit') >= 0 || modes.indexOf('i2i') >= 0;
    return m.mode === 'edit';
  }
  function imageModelRow(key) {
    const list = (window.__h3 && window.__h3.imageModels) || [];
    return list.find(m => m && m.key === key) || null;
  }
  function isImageGenNode(n) {
    if (!n || n.type !== 'image' || n.customModel) return false;
    const h = window.__h3 || {};
    try {
      if (typeof h.nodeKindOf === 'function') return h.nodeKindOf(n) === 'gen';
    } catch (e) { }
    return n.nodeKind !== 'asset';
  }
  /* 入边参考图张数（与 dock refListOf 同口径：源节点取最终版一张，否则全池；
     只数图片桶）。 */
  function refImageCount(s, nodeId) {
    if (!s) return 0;
    let count = 0;
    (s.connections || []).forEach(c => {
      if (c.to !== nodeId) return;
      const src = (s.nodes || []).find(x => x.id === c.from);
      if (!src || !Array.isArray(src.images)) return;
      const urlOf = it => (typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '');
      const picked = src.finalUrl ? src.images.filter(m => urlOf(m) === src.finalUrl) : [];
      (picked.length ? picked : src.images).forEach(m => {
        const url = urlOf(m);
        if (!url) return;
        let kind = String((m && m.kind) || '').toLowerCase();
        if (kind !== 'video' && kind !== 'audio') kind = guessKind(url);
        if (kind === 'image') count += 1;
      });
    });
    return count;
  }
  /* 冲突 = {count, cap, model, reason:'mode'|'cap'}；无冲突/判不了返回 null。
     模型不在目录（missing）不判：提交前基线已有「目录里没有」拦截。 */
  function imageRefConflict(n) {
    const s = st();
    if (!s || !isImageGenNode(n)) return null;
    const count = refImageCount(s, n.id);
    if (!count) return null;
    const key = String(n.imageModel || '');
    const model = key ? imageModelRow(key)
      : ((window.__h3 && window.__h3.defaultImageModel)
        ? window.__h3.defaultImageModel() : null);
    if (!model || !model.key) return null;
    if (!modelEatsRefs(model)) return { count, cap: 0, model, reason: 'mode' };
    const cap = maxRefsOf(model.key);
    if (cap && count > cap) return { count, cap, model, reason: 'cap' };
    return null;
  }
  /* 目录里挑一个能吃 count 张的编辑模型（bridgeDefaults 同一份挑选逻辑，
     不写死 id，AGENTS 6.1）；挑到的仍吃不下就返回 null，不假装适配。 */
  function pickEditModelFor(count) {
    const key = bridgeDefaults(count).edit;
    const model = key ? imageModelRow(key) : null;
    if (!model || !modelEatsRefs(model)) return null;
    const cap = maxRefsOf(model.key);
    if (cap && count > cap) return null;
    return model;
  }
  function adaptImageNode(n, opts) {
    const conflict = imageRefConflict(n);
    if (!conflict) return false;
    if (n.modelPinned) return false;
    const next = pickEditModelFor(conflict.count);
    if (!next) {
      if (!opts || !opts.quiet) {
        toast('已连 ' + conflict.count + ' 张参考图，但目录里没有能吃下这么多张的编辑模型，'
          + '参考图不会进请求；换个模型或删掉多余的参考图', true);
      }
      return false;
    }
    const from = conflict.model;
    n.imageModel = next.key;
    /* 同步观察器签名：这是自动适配切的，不是用户显式选的，
       不许被 watchImageRefs 记成 modelPinned（冲突条一键切换同理）。 */
    try {
      const sig = refWatch.sig.get(n.id);
      if (sig) sig.model = String(next.key);
    } catch (e) { /* 观察器还没建签名时无事 */ }
    /* 切到编辑族：画幅/清晰度跟随底图（与 dock alignAspectToModelFamily 同口径） */
    if (!modelEatsRefs(from)) { n.aspectRatio = '原图'; n.imgLong = 0; }
    delete n.baseModel; delete n.loraName; delete n.loraStrength; delete n.loras;
    scheduleSaveSafe();
    try { if (window.__ndWake) window.__ndWake(3); } catch (e) { }
    toast('已连 ' + conflict.count + ' 张参考图，模型已自动从「'
      + (from.label || from.key) + '」切换为「' + (next.label || next.key)
      + '」（原模型吃不下参考图）');
    return true;
  }
  const refWatch = { sig: new Map(), seededAt: 0, timer: 0 };
  function watchImageRefs() {
    const s = st();
    if (!s || !Array.isArray(s.nodes)) return;
    if (!toolCaps) { ensureToolCaps(); }
    /* 画布 JSON 还没到位（state.canvas 为空）不记基线：宽限从载入完成算起，
       慢载入的老画布也不会被当成「新节点带图出现」擅自换模型。 */
    if (!s.canvas) return;
    const now = Date.now();
    if (!refWatch.seededAt) refWatch.seededAt = now;
    const graceUntil = refWatch.seededAt + 1500;
    const seen = new Set();
    (s.nodes || []).forEach(n => {
      if (!isImageGenNode(n)) return;
      seen.add(n.id);
      const count = refImageCount(s, n.id);
      const model = String(n.imageModel || '');
      const prev = refWatch.sig.get(n.id);
      if (!prev) {
        refWatch.sig.set(n.id, { count, model });
        if (now > graceUntil && count > 0) adaptImageNode(n);
        const cur = refWatch.sig.get(n.id);
        cur.model = String(n.imageModel || '');
        cur.count = count;
        return;
      }
      if (prev.model !== model) {
        /* 不是观察器切的模型变化 = 有人显式选过（模型菜单/面板/助手） */
        n.modelPinned = true;
        prev.model = model;
      }
      if (count > prev.count) {
        adaptImageNode(n);
        prev.model = String(n.imageModel || '');
      }
      prev.count = count;
    });
    Array.from(refWatch.sig.keys()).forEach(id => {
      if (!seen.has(id)) refWatch.sig.delete(id);
    });
  }
  function startRefWatch() {
    if (refWatch.timer) return;
    ensureToolCaps();
    refWatch.timer = setInterval(() => {
      try { watchImageRefs(); } catch (e) { }
    }, 700);
  }

  /* 派生节点落点：
     源节点右/左边缘 + 72px，端口中线 y 对齐，不按屏幕像素硬加 480。 */
  function alignDerived(made, host, side) {
    if (!made || !host) return;
    const hw = Number(host.w || 332), hh = Number(host.h || 244);
    const mw = Number(made.w || 332), mh = Number(made.h || 244);
    const gap = 72, hx = Number(host.x || 0), hy = Number(host.y || 0);
    made.x = Math.round(side === 'l' ? hx - gap - mw : hx + hw + gap);
    made.y = Math.round(hy + hh / 2 - mh / 2);
  }

  /* 统一出口：只补「新建的这一张卡」，其它节点一律不碰；连线局部重画 + 存盘。
     原实现调 renderBridge() 遍历全部节点，一个 + 号动作会让 156 张卡全部重写一遍。 */
  function commit(s, node, linkFrom) {
    if (linkFrom) linkNodes(s, linkFrom, node.id);
    s.selId = node.id;
    renderNodeLocal(node.id);
    syncCanvasMeta(s);
    scheduleSaveSafe();
  }

  /* 顶栏「N 个节点」和空态「这块画布还是空的」只有上游 render() 会更新，
     而这里走的是「只画这一张卡」的轻量路径。不补这一步，从资产库/市集插进来的
     节点看得见、页面却还写着空画布，统计也是 0。 */
  function syncCanvasMeta(s) {
    try {
      const empty = document.getElementById('emptyState');
      if (empty && !empty.hidden) {
        /* 之前是空画布：只有 0→1 这一下，整页重绘最省心也最准 */
        if (window.__h3 && window.__h3.render) window.__h3.render();
        return;
      }
      const meta = document.getElementById('canvasMeta');
      if (!meta) return;
      const nodes = s.nodes || [];
      const segs = nodes.filter(n => n.type === 'minimax').length;
      meta.textContent = `${nodes.length} 个节点 · ${segs} 段`;
    } catch (e) { /* 统计更新失败不该挡住插入 */ }
  }

  /* 左 + 插素材的方向是「新素材 → 宿主」，与 commit 的 linkFrom→node 相反 */
  function commitLink(s, node, from, to) {
    const reason = linkNodes(s, from, to);
    s.selId = node.id;
    renderNodeLocal(node.id);
    scheduleSaveSafe();
    return reason;
  }

  /* --------------------------- 资产面板 --------------------------- */

  /* 资产 → 画布：三条路径共用（放大层的按钮 / 卡片角标 / 左 + 的「插入素材」）。
     mode：'' 普通素材节点 · 'edit' 图片编辑节点 · 'video' 视频生成节点
     点卡片本身不再走到这里，必须先经过放大层确认（2026-11-19 用户：避免误点）。 */
  function insertAsset(asset, mode) {
    if (!asset) return;
    const s = st();
    if (!s || !s.canvas) { toast('画布未就绪', true); return; }
    const at = panelDropAt();
    const kind = asset.kind || guessKind(asset.url);
    /* 左 + 的待连线宿主：一次性消费。以前只在普通上画布分支清，
       走角标「编辑/视频」时宿主会留在 panelState 里，下一次插入悄悄连到旧节点。 */
    const forced = panelState.linkToNode || '';
    const linkSide = panelState.linkSide || '';
    panelState.linkToNode = '';
    panelState.linkSide = '';
    if (mode === 'edit' && kind === 'image') {
      /* 资产 → 图片编辑节点 + 连线（底图走连线）。
         选中落在**编辑节点**上：用户点「编辑」要的是能改提示词的编辑器，
         不是素材卡的提示词框（2026-11-08 用户反馈：生成角标选中素材卡会误导）。 */
      const src = addAssetNode(s, asset, { x: at.x - 380, y: at.y });
      const edit = addImageEditNode(s, at);
      commit(s, edit, src.id);
      s.selId = edit.id;
      markSel([src.id, edit.id], edit.id);
      toast('已建图片编辑节点，底图已连线（qwen21-edit 可在面板换）');
    } else if (mode === 'video' && (kind === 'image' || kind === 'video')) {
      /* 资产 → 视频生成节点 + 连线（作为参考图/参考视频）。
         选中同样落在**视频生成节点**上，dock 直接接管视频节点的提示词框。 */
      const src = addAssetNode(s, asset, { x: at.x - 380, y: at.y });
      const vid = addVideoNode(s, { x: at.x, y: at.y });
      commit(s, vid, src.id);
      s.selId = vid.id;
      markSel([src.id, vid.id], vid.id);
      toast('已建视频片段节点，资产已连线为参考');
    } else {
      /* 普通上画布：只建素材节点，**不连到「当前选中」的节点**。
         只有左 + 的「插入素材」把宿主记进 panelState.linkToNode 时才算显式意图，
         方向是 新素材 → 宿主（和 commit 的 linkFrom→node 相反），落点贴宿主左侧。
         2026-12-12 用户两次报「复制来的节点自己连上了本地节点」：原来这里回落到
         `s.selId`，于是「选着一个视频节点 → 连插 6 张素材」就长成 6 条长线扇进
         同一个输入口。选中是「我正在看谁」，不是「我要连给谁」。 */
      const forcedHost = forced && (s.nodes || []).find(x => x.id === forced);
      const node = addAssetNode(s, asset, at);
      if (forcedHost && linkSide === 'l') {
        alignDerived(node, forcedHost, 'l');
        commitLink(s, node, node.id, forcedHost.id);
        toast('已插入素材并连到「' + nodeTitle(forcedHost) + '」');
      } else {
        commit(s, node, '');
        toast('已插入画布');
      }
    }
  }

  /* 详情弹窗「加入画布」：有提示词就建一台生成节点，提示词与素材同一个节点、
     不自动连线；没提示词才是素材节点。
     图片用编辑形态（带参考图），视频用片段节点（segments[0].refs + materials），
     形状与 addImageEditNode / addVideoNode 一致，节点上的模型胶囊仍可换。 */
  function insertFromPrompt(asset, url, at) {
    const s = st();
    const prompt = String(asset.prompt || '').trim();
    const kind = asset.kind || guessKind(asset.url || url);
    let node;
    if (kind === 'video') {
      node = addVideoNode(s, at);
      const ref = { url: url, kind: 'video', name: asset.name || '' };
      node.segments[0].prompt = prompt;
      node.segments[0].refs = [ref];
      node.materials = [ref];
    } else {
      node = addImageEditNode(s, at);
      node.prompt = prompt;
      node.images = [{ url: url, kind: 'image', name: asset.name || '', origin: 'upload' }];
      if (asset.id) node.images[0].inspirationId = asset.id;
    }
    node.title = asset.name || '';
    commit(s, node, '');   // 不猜连线：提示词和参考图已经在同一台节点上了
    s.selId = node.id;
    markSel([node.id], node.id);
    toast('已放入画布：提示词与参考图在同一个生成节点');
    return node;
  }

  /* 市集条目 → 画布：有提示词走生成节点，没提示词只放参考图。 */
  async function insertMarket(asset) {
    if (!asset) return;
    const s = st();
    if (!s || !s.canvas) { toast('画布未就绪', true); return; }
    /* 节点里的地址必须是 /assets/...：画布会再套一层 media-preview，
       塞 /api/inspirations/... 进去只会得到一张破图。 */
    let url = '';
    try {
      const res = await fetch('/api/inspirations/' + encodeURIComponent(asset.id) + '/asset-url');
      if (res.ok) url = (await res.json()).url || '';
    } catch (e) { /* 下面统一提示 */ }
    if (!url) {
      toast('这张封面还没落到本地，先去资产页把封面下载下来', true);
      return;
    }
    const at = panelDropAt();
    if (String(asset.prompt || '').trim()) {
      insertFromPrompt(asset, url, at);
    } else {
      const img = addAssetNode(s, { url: url, name: asset.name, kind: 'image' }, at);
      if (img.images && img.images[0]) img.images[0].inspirationId = asset.id;
      commit(s, img, '');
      markSel([img.id], img.id);
      toast('已放入画布：参考图');
    }
  }

  /* 这张资产插入时会连给谁：只有「左 + 插入素材」指定过宿主才写出来。
     选中节点不再算宿主（2026-12-12 起），所以这里不能再说「连到选中的 X」——
     界面承诺的连线必须和 insertAsset 的真实行为一致。 */
  function insertTargetLabel() {
    const s = st();
    if (!s) return '';
    const forced = panelState.linkToNode || '';
    const forcedHost = forced && (s.nodes || []).find(x => x.id === forced);
    if (forcedHost) return '插入后连到「' + nodeTitle(forcedHost) + '」';
    return '插入落在面板左侧空白处，不连线';
  }

  const KINDS = [
    { key: '', label: '全部' },
    { key: 'image', label: '图片' },
    { key: 'video', label: '视频' },
    { key: 'audio', label: '音频' },
    { key: 'file', label: '文件' }
  ];
  const KIND_ICON = {
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4 4 3 3-2 4 3"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5l5 2.5-5 2.5z"/></svg>',
    audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.6"/><circle cx="16.5" cy="16" r="2.6"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/></svg>'
  };

  /* 两个正交维度：看哪些（全部/收藏）× 看什么类型（全部/图片/视频/音频/文件）。
     之前只有类型没有收藏，用户看到的是「收藏夹里那批」还以为没开关。 */
  const VIEWS = [
    { key: 'all', label: '全部' },
    { key: 'fav', label: '收藏' }
  ];

  /* 两个来源：自己攒的资产，和市集里别人的成片。
     一个面板看两处，省得为了「找张参考图」在两个页面之间来回跳。 */
  const MODES = [
    { key: 'assets', label: '资产库' },
    { key: 'market', label: '灵感市集' }
  ];

  const panelState = {
    open: false, mode: 'assets', view: 'all', kind: '', q: '', tag: '',
    items: [], loading: false, error: '', seq: 0,
    limit: 60, offset: 0, total: 0, more: false,
    tags: [], hoverTimer: 0, collapsed: false
  };

  let panelEl = null;

  function buildPanel() {
    if (panelEl) return panelEl;
    panelEl = document.createElement('aside');
    panelEl.className = 'ab-panel';
    panelEl.id = 'abPanel';
    panelEl.hidden = true;
    panelEl.addEventListener('click', e => e.stopPropagation());
    panelEl.addEventListener('pointerdown', e => e.stopPropagation());
    panelEl.addEventListener('keydown', e => e.stopPropagation());
    panelEl.innerHTML = `
      <div class="ab-head" id="abHead" title="拖动标题栏移动面板 · 双击复位">
        <b class="ab-title">资产库</b>
        <span class="ab-count" id="abCount"></span>
        <span class="ab-grow"></span>
        <button class="ab-ico" id="abCollapse" title="收起为标题条">−</button>
        <button class="ab-ico" id="abClose" title="关闭（Esc）">×</button>
      </div>
      <div class="ab-body" id="abBody">
        <div class="ab-modes" id="abModes">
          ${MODES.map(m => `<button data-ab-mode="${m.key}" class="${m.key === panelState.mode ? 'on' : ''}">${m.label}</button>`).join('')}
        </div>
        <div class="ab-views">
          ${VIEWS.map(v => `<button data-ab-view="${v.key}" class="${v.key === panelState.view ? 'on' : ''}">${v.label}</button>`).join('')}
          <span class="ab-grow"></span>
          <span class="ab-hint">点卡片看大图，再选插入</span>
        </div>
        <div class="ab-filters">
          ${KINDS.map(k => `<button data-ab-kind="${k.key}" class="${k.key === panelState.kind ? 'on' : ''}">${k.label}</button>`).join('')}
        </div>
        <div class="ab-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
          <input id="abQ" type="text" placeholder="搜名称 / 标签 / 提示词 / 模型（#标签 精确）" autocomplete="off">
          <button class="ab-clear" id="abClear" title="清空搜索" hidden>×</button>
        </div>
        <div class="ab-tags" id="abTags"></div>
        <div class="ab-scroll" id="abScroll">
          <div class="ab-grid" id="abGrid"></div>
          <button class="ab-more" id="abMore" hidden>加载更多</button>
        </div>
      </div>
      <div class="ab-resize" id="abResize" title="拖动调整面板宽度"></div>
      <div class="ab-preview" id="abPreview" hidden></div>`;
    document.body.appendChild(panelEl);

    panelEl.addEventListener('click', e => {
      if (e.target.closest('#abClose')) { togglePanel(false); return; }
      if (e.target.closest('#abCollapse')) { toggleCollapse(); return; }
      if (e.target.closest('#abMore')) { loadAssets(true); return; }
      if (e.target.closest('#abClear')) {
        const input = document.getElementById('abQ');
        if (input) input.value = '';
        panelState.q = '';
        syncClearBtn();
        loadAssets();
        return;
      }
      const mb = e.target.closest('[data-ab-mode]');
      if (mb) {
        const next = mb.dataset.abMode || 'assets';
        if (next !== panelState.mode) {
          panelState.mode = next;
          panelState.q = '';
          panelState.tag = '';
          panelState.kind = '';
          panelState.view = 'all';
          const input = document.getElementById('abQ');
          if (input) input.value = '';
          const panel = document.getElementById('abPanel');
          if (panel) panel.classList.toggle('is-market', next === 'market');
          const q0 = document.getElementById('abQ');
          if (q0) q0.placeholder = next === 'market'
            ? '搜提示词 / 标题 / 标签'
            : '搜名称 / 标签 / 提示词 / 模型（#标签 精确）';
          panelEl.querySelectorAll('[data-ab-mode]').forEach(b => b.classList.toggle('on', b === mb));
          const title = panelEl.querySelector('.ab-title');
          if (title) title.textContent = next === 'market' ? '灵感市集' : '资产库';
          syncClearBtn();
          loadAssets();
        }
        return;
      }
      const vb = e.target.closest('[data-ab-view]');
      if (vb) {
        panelState.view = vb.dataset.abView || 'all';
        panelEl.querySelectorAll('[data-ab-view]').forEach(b => b.classList.toggle('on', b === vb));
        loadAssets();
        return;
      }
      const kb = e.target.closest('[data-ab-kind]');
      if (kb) {
        panelState.kind = kb.dataset.abKind || '';
        panelEl.querySelectorAll('[data-ab-kind]').forEach(b => b.classList.toggle('on', b === kb));
        loadAssets();
        return;
      }
      const tb = e.target.closest('[data-ab-tag]');
      if (tb) {
        const tag = tb.dataset.abTag || '';
        panelState.tag = panelState.tag === tag ? '' : tag;
        renderTags();
        loadAssets();
        return;
      }
      const star = e.target.closest('[data-ab-star]');
      if (star) {
        e.stopPropagation();
        const favAsset = panelState.items.find(a => a.id === star.dataset.abStar);
        if (favAsset) toggleFavorite(favAsset, star);
        return;
      }
      const del = e.target.closest('[data-ab-del]');
      if (del) {
        e.stopPropagation();
        const trashAsset = panelState.items.find(a => a.id === del.dataset.abDel);
        if (trashAsset) moveAssetToTrash(trashAsset, del);
        return;
      }
      const card = e.target.closest('[data-ab-id]');
      if (!card) return;
      const asset = panelState.items.find(a => a.id === card.dataset.abId);
      if (!asset) return;
      const act = (e.target.closest('[data-ab-act]') || {}).dataset;
      if (act && act.abAct) {
        /* 角标「编辑」「视频」是明确下的指令，仍直接建节点（不是误点路径）；
           卡片本体点击一律先放大，插入由放大层里的按钮决定（2026-11-19 用户）。 */
        insertAsset(asset, act.abAct === 'video' ? 'video' : 'edit');
        return;
      }
      openAssetSheet(asset);
    });

    let qTimer = 0;
    panelEl.addEventListener('input', e => {
      if (e.target.id !== 'abQ') return;
      syncClearBtn();
      clearTimeout(qTimer);
      qTimer = setTimeout(() => applyQuery(e.target.value), 260);
    });
    panelEl.addEventListener('keydown', e => {
      if (e.target.id !== 'abQ') return;
      if (e.key === 'Enter') {
        clearTimeout(qTimer);
        applyQuery(e.target.value);
      } else if (e.key === 'Escape') {
        /* 输入框里的 Esc 只清搜索，不关面板（关面板见 bindGlobalKeys） */
        e.stopPropagation();
        e.target.value = '';
        applyQuery('');
      }
    });
    panelEl.addEventListener('pointerleave', () => hidePreview());
    const scrollEl = document.getElementById('abScroll');
    if (scrollEl) scrollEl.addEventListener('scroll', () => hidePreview(), { passive: true });

    bindHeadDrag();
    bindResize();
    restorePanelLayout();
    bindGlobalKeys();
    return panelEl;
  }

  /* ---------------------- 面板：搜索 / 计数 / 标签 / 拖动 ---------------------- */

  /* `#标签` 走精确标签筛选（后端 tag 参数），其余走全文搜索（名称/标签/提示词/模型） */
  function applyQuery(raw) {
    const text = String(raw || '').trim();
    if (text.startsWith('#')) {
      panelState.tag = text.slice(1).trim();
      panelState.q = '';
    } else {
      panelState.q = text;
    }
    renderTags();
    loadAssets();
  }

  function syncClearBtn() {
    const input = document.getElementById('abQ');
    const btn = document.getElementById('abClear');
    if (input && btn) btn.hidden = !input.value.trim();
  }

  function renderCount() {
    const el = document.getElementById('abCount');
    if (!el) return;
    const shown = panelState.items.length;
    const total = panelState.total;
    if (!total) { el.textContent = ''; return; }
    el.textContent = shown >= total ? `共 ${total}` : `${shown} / ${total}`;
  }

  function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (!n) return '';
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + 'G';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'M';
    return Math.max(1, Math.round(n / 1024)) + 'K';
  }

  function fmtDur(ms) {
    const total = Math.round(Number(ms || 0) / 1000);
    if (total <= 0) return '';
    const m = Math.floor(total / 60);
    return m ? `${m}:${String(total % 60).padStart(2, '0')}` : `${total}s`;
  }

  async function loadTags() {
    if (panelState.tags.length) { renderTags(); return; }
    try {
      const res = await fetch('/api/assets/facets');
      if (!res.ok) return;
      const data = await res.json();
      const flat = [];
      (data.tags || []).forEach(node => {
        if ((node.level || 1) === 1) flat.push({ tag: node.tag, label: node.label, count: node.count });
      });
      panelState.tags = flat.slice(0, 14);
      renderTags();
    } catch (err) {
      panelState.tags = [];
    }
  }

  function renderTags() {
    const box = document.getElementById('abTags');
    if (!box) return;
    if (!panelState.tags.length) { box.hidden = true; box.innerHTML = ''; return; }
    const active = panelState.tag;
    box.hidden = false;
    box.innerHTML = panelState.tags.map(item => {
      const on = item.tag === active ? ' on' : '';
      return `<button data-ab-tag="${esc(item.tag)}" class="${on.trim()}" title="${esc(item.tag)} · ${item.count}">
        ${esc(item.label)}<i>${item.count}</i></button>`;
    }).join('');
  }

  async function toggleFavorite(asset, btn) {
    btn.disabled = true;
    try {
      const res = await fetch('/api/assets/' + encodeURIComponent(asset.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: !asset.favorite })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      asset.favorite = !!(data.asset && data.asset.favorite);
      btn.classList.toggle('on', asset.favorite);
      btn.textContent = asset.favorite ? '★' : '☆';
      if (panelState.view === 'fav' && !asset.favorite) {
        panelState.items = panelState.items.filter(a => a.id !== asset.id);
        panelState.total = Math.max(0, panelState.total - 1);
        renderGrid();
        renderCount();
      }
    } catch (err) {
      toast('收藏失败：' + (err.message || err), true);
    } finally {
      btn.disabled = false;
    }
  }

  /* 面板里的删除只做软删：文件与画布引用都保留，素材页回收站还能恢复。
     这里不提供「彻底删除」——那是要看清引用关系后才能做的决定。 */
  async function moveAssetToTrash(asset, btn) {
    if (panelState.mode !== 'assets') return;
    const name = asset.name || '这个素材';
    const ok = window.siteConfirm
      ? await window.siteConfirm({
        title: '移入回收站',
        message: '把「' + name + '」移入回收站？',
        note: '文件与画布引用都保留，随时可以在资产页恢复。',
        okText: '移入回收站'
      })
      : confirm('把「' + name + '」移入回收站？文件与画布引用都保留，可在资产页恢复。');
    if (!ok) return;
    btn.disabled = true;
    try {
      const res = await fetch('/api/assets/' + encodeURIComponent(asset.id), {
        method: 'DELETE'
      });
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.json()).detail || ''; } catch (e) { }
        throw new Error(detail || ('HTTP ' + res.status));
      }
      hidePreview();
      await loadAssets();
      toast('已移入回收站');
    } catch (err) {
      toast('删除失败：' + (err.message || err), true);
    } finally {
      btn.disabled = false;
    }
  }

  function toggleCollapse() {
    const el = buildPanel();
    const next = !el.classList.contains('is-collapsed');
    el.classList.toggle('is-collapsed', next);
    panelState.collapsed = next;
    try { localStorage.setItem('abPanelCollapsed', next ? '1' : '0'); } catch (e) { }
    hidePreview();
    if (!next) loadAssets();
  }

  function restorePanelLayout() {
    try {
      const pos = JSON.parse(localStorage.getItem('abPanelPos') || 'null');
      if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
        /* 换显示器/改分辨率后旧坐标可能跑到视口外，恢复时夹一次 */
        const left = Math.min(Math.max(8, pos.left), Math.max(8, window.innerWidth - 320));
        const top = Math.min(Math.max(52, pos.top), Math.max(52, window.innerHeight - 120));
        panelEl.style.left = left + 'px';
        panelEl.style.top = top + 'px';
        panelEl.style.right = 'auto';
        panelEl.style.bottom = 'auto';
        panelEl.style.maxHeight = 'calc(100vh - ' + Math.max(52, pos.top) + 'px - 12px)';
      }
      const w = parseInt(localStorage.getItem('abPanelW') || '', 10);
      if (w >= 300) panelEl.style.width = w + 'px';
      if (localStorage.getItem('abPanelCollapsed') === '1') {
        panelEl.classList.add('is-collapsed');
        panelState.collapsed = true;
      }
    } catch (e) { }
  }

  function resetPanelLayout() {
    panelEl.style.left = '';
    panelEl.style.top = '';
    panelEl.style.right = '';
    panelEl.style.bottom = '';
    panelEl.style.maxHeight = '';
    panelEl.style.width = '';
    try {
      localStorage.removeItem('abPanelPos');
      localStorage.removeItem('abPanelW');
    } catch (e) { }
  }

  function bindHeadDrag() {
    const head = document.getElementById('abHead');
    if (!head) return;
    let drag = null;
    head.addEventListener('pointerdown', e => {
      if (e.target.closest('button')) return;
      const rect = panelEl.getBoundingClientRect();
      drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, moved: false };
      head.setPointerCapture(e.pointerId);
      head.classList.add('is-drag');
      e.preventDefault();
    });
    head.addEventListener('pointermove', e => {
      if (!drag) return;
      drag.moved = true;
      const w = panelEl.offsetWidth;
      const left = Math.min(Math.max(8, e.clientX - drag.dx), window.innerWidth - w - 8);
      const top = Math.min(Math.max(52, e.clientY - drag.dy), window.innerHeight - 80);
      panelEl.style.left = left + 'px';
      panelEl.style.top = top + 'px';
      panelEl.style.right = 'auto';
      panelEl.style.bottom = 'auto';
      panelEl.style.maxHeight = 'calc(100vh - ' + top + 'px - 12px)';
      hidePreview();
    });
    const finish = () => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      head.classList.remove('is-drag');
      if (moved) {
        try {
          localStorage.setItem('abPanelPos', JSON.stringify({
            left: Math.round(panelEl.getBoundingClientRect().left),
            top: Math.round(panelEl.getBoundingClientRect().top)
          }));
        } catch (e) { }
      }
    };
    head.addEventListener('pointerup', finish);
    head.addEventListener('pointercancel', finish);
    head.addEventListener('dblclick', resetPanelLayout);
  }

  function bindResize() {
    const grip = document.getElementById('abResize');
    if (!grip) return;
    let resizing = false;
    grip.addEventListener('pointerdown', e => {
      resizing = true;
      grip.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
    });
    grip.addEventListener('pointermove', e => {
      if (!resizing) return;
      const right = panelEl.getBoundingClientRect().right;
      const width = Math.min(Math.max(300, right - e.clientX), Math.min(760, window.innerWidth - 40));
      panelEl.style.width = width + 'px';
      hidePreview();
    });
    const stop = () => {
      if (!resizing) return;
      resizing = false;
      try { localStorage.setItem('abPanelW', String(Math.round(panelEl.offsetWidth))); } catch (e) { }
    };
    grip.addEventListener('pointerup', stop);
    grip.addEventListener('pointercancel', stop);
  }

  function showPreview(card, asset) {
    const box = document.getElementById('abPreview');
    if (!box) return;
    const kind = asset.kind || guessKind(asset.url);
    const media = kind === 'file'
      ? `<div class="ab-pv-icon">${KIND_ICON.file}</div>`
      : `<img src="${esc(kind === 'video'
        ? (asset.poster_url || thumbUrlFor(asset.url, 900))
        : thumbUrlFor(asset.url, 900))}" alt="">`;
    const dims = asset.width && asset.height ? `${asset.width}×${asset.height}` : '';
    const dur = fmtDur(asset.duration_ms);
    const size = fmtSize(asset.size);
    const tags = (asset.tags || []).slice(0, 6)
      .map(t => `<span>${esc(t)}</span>`).join('');
    const prompt = String(asset.prompt || '').trim();
    /* 元信息一次给全：尺寸/时长/体积/类目/模型。选素材时少一次点进详情 */
    const meta = [dims, dur, size, asset.category, asset.model].filter(Boolean);
    box.innerHTML = `${media}
      <div class="ab-pv-body">
        <b>${esc(asset.name || asset.url || '未命名')}</b>
        <div class="ab-pv-line">${meta.map(esc).join(' · ') || '—'}</div>
        ${tags ? `<div class="ab-pv-tags">${tags}</div>` : ''}
        ${prompt ? `<p>${esc(prompt.slice(0, 220))}${prompt.length > 220 ? '…' : ''}</p>` : ''}
      </div>`;
    box.hidden = false;
    const rect = card.getBoundingClientRect();
    const bw = box.offsetWidth || 320;
    const bh = box.offsetHeight || 240;
    let left = rect.left - bw - 14;
    if (left < 8) left = Math.min(window.innerWidth - bw - 8, rect.right + 14);
    const top = Math.max(56, Math.min(rect.top, window.innerHeight - bh - 8));
    box.style.left = Math.round(left) + 'px';
    box.style.top = Math.round(top) + 'px';
  }

  function hidePreview() {
    const box = document.getElementById('abPreview');
    if (box) box.hidden = true;
    clearTimeout(panelState.hoverTimer);
  }

  /* ------------------------- 资产放大层（点卡片 → 看大图 → 再决定插入） -------------------------
     2026-11-19 用户：「点击资产不要直接插入到画布，避免误点，点击默认是放大，
     放大后有按钮是否插入到画布」。所以卡片本体点击只开这一层，插入必须在这里按一次；
     卡片角标「编辑」「视频」是明确指令，仍直接建节点，不走这里。 */

  let sheetEl = null;
  let sheetAsset = null;

  const KIND_CN = { image: '图片', video: '视频', audio: '音频', file: '文件' };

  function buildSheet() {
    if (sheetEl) return sheetEl;
    const el = document.createElement('div');
    el.className = 'ab-sheet';
    el.id = 'abSheet';
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    /* 面板/画布的监听都在冒泡链上，这里一律截住，点大图不会选中节点或关面板 */
    el.addEventListener('pointerdown', e => e.stopPropagation());
    el.addEventListener('mousedown', e => e.stopPropagation());
    el.addEventListener('click', onSheetClick);
    el.addEventListener('keydown', onSheetKey);
    document.body.appendChild(el);
    sheetEl = el;
    return el;
  }

  function sheetMetaLine(a) {
    if (a.market) return [a.source_name || '灵感市集', a.author].filter(Boolean).join(' · ');
    const kind = a.kind || guessKind(a.url);
    const dims = a.width && a.height ? a.width + '×' + a.height : '';
    return [KIND_CN[kind] || '文件', dims, fmtDur(a.duration_ms), fmtSize(a.size),
      a.category, a.model].filter(Boolean).join(' · ');
  }

  function openAssetSheet(asset) {
    if (!asset) return;
    hidePreview();
    const el = buildSheet();
    sheetAsset = asset;
    const kind = asset.kind || guessKind(asset.url);
    const poster = asset.poster_url || thumbUrlFor(asset.url, 900);
    const media = kind === 'video'
      ? `<video src="${esc(asset.url)}" poster="${esc(poster)}" controls autoplay loop playsinline></video>`
      : kind === 'audio'
        ? `<div class="ab-sheet-audio"><span class="ab-sheet-icon">${KIND_ICON.audio}</span>
            <audio src="${esc(asset.url)}" controls autoplay></audio></div>`
        : kind === 'file'
          ? `<div class="ab-sheet-audio"><span class="ab-sheet-icon">${KIND_ICON.file}</span>
              <span class="ab-sheet-fname">${esc(asset.name || asset.url || '文件')}</span></div>`
          : `<img src="${esc(asset.url)}" alt="">`;
    const tags = (asset.tags || []).slice(0, 8).map(t => `<span>${esc(t)}</span>`).join('');
    const prompt = String(asset.prompt || '').trim();
    const editable = kind === 'image';
    const vidable = kind === 'image' || kind === 'video';
    el.innerHTML = `
      <div class="ab-sheet-card">
        <div class="ab-sheet-head">
          <b class="ab-sheet-title">${esc(asset.name || asset.url || '未命名')}</b>
          <span class="ab-grow"></span>
          <button class="ab-ico" data-sh-act="close" title="关闭（Esc）">×</button>
        </div>
        <div class="ab-sheet-stage">${media}</div>
        <div class="ab-sheet-info">
          <div class="ab-sheet-line">${esc(sheetMetaLine(asset))}</div>
          ${tags ? `<div class="ab-sheet-tags">${tags}</div>` : ''}
          ${prompt ? `<div class="ab-sheet-prompt" title="提示词">
            <b>提示词</b><p>${esc(prompt)}</p></div>` : ''}
        </div>
        <div class="ab-sheet-foot">
          <span class="ab-sheet-note">${esc(asset.market
            ? (asset.prompt ? '提示词与参考图放一个节点，不自动连线' : '这条没有提示词，只放素材节点')
            : insertTargetLabel())}</span>
          <span class="ab-grow"></span>
          ${asset.market
            ? '<button class="ab-sheet-btn ab-sheet-primary" data-sh-act="market" title="加入画布（Enter）">加入画布</button>'
            : `${vidable ? '<button class="ab-sheet-btn" data-sh-act="video" title="建视频片段节点并把这件资产连成参考">视频生成</button>' : ''}
              ${editable ? '<button class="ab-sheet-btn" data-sh-act="edit" title="建图片编辑节点并把这张图连成底图">图片编辑</button>' : ''}
              <button class="ab-sheet-btn ab-sheet-primary" data-sh-act="insert" title="插入画布（Enter）">插入画布</button>`}
        </div>
      </div>`;
    el.hidden = false;
    const primary = el.querySelector('[data-sh-act="market"]') || el.querySelector('[data-sh-act="insert"]');
    if (primary) primary.focus({ preventScroll: true });
  }

  function closeSheet() {
    if (!sheetEl || sheetEl.hidden) return;
    sheetEl.hidden = true;
    sheetEl.innerHTML = '';
    sheetAsset = null;
  }

  function sheetOpen() {
    return !!(sheetEl && !sheetEl.hidden);
  }

  function onSheetClick(e) {
    if (!sheetEl) return;
    /* 背板空白处点击即关（大图内部不关） */
    if (e.target === sheetEl) { closeSheet(); return; }
    const btn = e.target.closest('[data-sh-act]');
    if (!btn) return;
    e.stopPropagation();
    const act = btn.dataset.shAct;
    const asset = sheetAsset;
    if (act === 'close') { closeSheet(); return; }
    if (!asset) { closeSheet(); return; }
    closeSheet();
    if (act === 'market') insertMarket(asset);
    else if (act === 'insert') insertAsset(asset, '');
    else if (act === 'edit') insertAsset(asset, 'edit');
    else if (act === 'video') insertAsset(asset, 'video');
  }

  function onSheetKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSheet();
      return;
    }
    if (e.key === 'Enter') {
      /* 焦点在按钮上时交给按钮自己（避免回车触发两次） */
      if (e.target.closest && e.target.closest('button') && e.target.dataset.shAct !== 'insert') return;
      const asset = sheetAsset;
      if (!asset) return;
      e.preventDefault();
      e.stopPropagation();
      closeSheet();
      if (asset.market) insertMarket(asset);
      else insertAsset(asset, '');
    }
  }

  function bindGlobalKeys() {
    if (bindGlobalKeys.done) return;
    bindGlobalKeys.done = true;
    document.addEventListener('keydown', e => {
      if (!panelState.open || e.key !== 'Escape') return;
      if (sheetOpen()) return;                      // 放大层自己吃 Esc（先关它，面板留着）
      const target = e.target;
      if (target && target.id === 'abQ') return;   // 输入框自己处理
      togglePanel(false);
    });
  }

  /* 资产上画布的落点：落在「面板之外」的可视区中心。
     以前固定 -200px，面板宽/被拖动后仍会压住新节点，用户会以为「点了没反应」。 */
  function panelDropAt() {
    let right = window.innerWidth - 24;
    const el = document.getElementById('abPanel');
    if (el && !el.hidden && !el.classList.contains('is-collapsed')) {
      right = Math.min(right, el.getBoundingClientRect().left - 16);
    }
    const cx = Math.max(180, (16 + Math.max(16, right)) / 2);
    return screenToWorld(cx, window.innerHeight / 2);
  }

  async function loadAssets(append) {
    if (panelState.mode === 'market') return loadMarket(append);
    const seq = ++panelState.seq;
    if (!append) {
      panelState.offset = 0;
      panelState.items = [];
      panelState.loading = true;
      panelState.error = '';
      renderGrid();
    }
    try {
      const params = new URLSearchParams();
      if (panelState.kind) params.set('kind', panelState.kind);
      if (panelState.view === 'fav') params.set('favorite', 'true');
      if (panelState.q) params.set('q', panelState.q);
      if (panelState.tag) params.set('tag', panelState.tag);
      params.set('limit', String(panelState.limit));
      params.set('offset', String(append ? panelState.items.length : 0));
      params.set('sort', 'updated');
      const res = await fetch('/api/assets?' + params.toString());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (seq !== panelState.seq) return;   // 已有更新的请求在路上
      const list = data.assets || [];
      panelState.items = append ? panelState.items.concat(list) : list;
      panelState.total = Number(data.total || panelState.items.length);
      panelState.more = panelState.items.length < panelState.total;
      panelState.loading = false;
      panelState.error = '';
      renderGrid();
    } catch (err) {
      if (seq !== panelState.seq) return;
      panelState.loading = false;
      panelState.error = err.message || String(err);
      renderGrid();
    }
  }

  /* 灵感条目 → 画布面板里的「伪资产」：只要 id / 名称 / 封面 / 提示词。
     封面走 cover 接口（本地命中就是 4–20ms），插入画布时才换成原图。 */
  function marketAsAsset(item) {
    const coverUrl = item.cover
      ? '/api/inspirations/cover?url=' + encodeURIComponent(item.cover) + '&w=360'
      : '/api/inspirations/' + encodeURIComponent(item.id) + '/image';
    return {
      id: item.id, name: item.title || '未命名', kind: 'image',
      url: coverUrl, thumb: coverUrl, prompt: item.prompt || '',
      tags: item.tags || [], market: true,
      author: item.author || '', source_name: item.source_name || '精选',
    };
  }

  async function loadMarket(append) {
    const seq = ++panelState.seq;
    if (!append) {
      panelState.offset = 0;
      panelState.items = [];
      panelState.loading = true;
      panelState.error = '';
      renderGrid();
    }
    try {
      const params = new URLSearchParams();
      if (panelState.q) params.set('q', panelState.q);
      /* all = 精选 + 所有已启用来源：画布里找参考图要能搜到整个市集，
         只看精选那几十条等于没接。 */
      params.set('source', 'all');
      params.set('limit', String(panelState.limit));
      params.set('offset', String(append ? panelState.items.length : 0));
      const res = await fetch('/api/inspirations?' + params.toString());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (seq !== panelState.seq) return;
      const list = (data.items || []).map(marketAsAsset);
      panelState.items = append ? panelState.items.concat(list) : list;
      panelState.total = Number(data.total || panelState.items.length);
      panelState.more = panelState.items.length < panelState.total;
      panelState.loading = false;
      panelState.error = '';
      renderGrid();
    } catch (err) {
      if (seq !== panelState.seq) return;
      panelState.loading = false;
      panelState.error = err.message || String(err);
      renderGrid();
    }
  }

  /* 市集卡片：封面 + 标题 + 作者。没有「编辑/视频」角标——
     这条不是你的素材，能做的就是把它带进画布。 */
  function renderMarketGrid(grid) {
    grid.innerHTML = panelState.items.map(a => {
      const tags = (a.tags || []).slice(0, 2).map(t => '#' + t).join(' ');
      return `<div class="ab-card" data-ab-id="${esc(a.id)}"
        title="${esc(a.name + ' · 点开看大图，再加入画布')}">
        <div class="ab-thumb"><img src="${esc(a.thumb || a.url)}" loading="lazy" alt="">
          <span class="ab-badge">${esc(a.source_name || '市集')}</span>
        </div>
        <div class="ab-meta">
          <span class="ab-name">${esc(a.name)}</span>
          ${tags ? `<span class="ab-tagline">${esc(tags)}</span>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  function renderGrid() {
    const grid = document.getElementById('abGrid');
    if (!grid) return;
    hidePreview();
    if (panelState.loading) {
      grid.innerHTML = '<div class="ab-empty">加载中…</div>';
      syncMore();
      return;
    }
    if (panelState.error) {
      grid.innerHTML = `<div class="ab-empty">加载失败：${esc(panelState.error)}</div>`;
      syncMore();
      return;
    }
    if (panelState.mode === 'market') {
      if (!panelState.items.length) {
        grid.innerHTML = `<div class="ab-empty">${panelState.q
          ? '市集里没有匹配的条目：换个关键词试试'
          : '还没有启用的灵感来源：去资产页「灵感市集」加一个'}</div>`;
        syncMore();
        return;
      }
      renderMarketGrid(grid);
      syncMore();
      return;
    }
    if (!panelState.items.length) {
      const hint = panelState.q || panelState.tag
        ? '没有匹配的资产：换个关键词，或点「全部」清掉筛选'
        : (panelState.view === 'fav'
          ? '还没有收藏：把鼠标移到卡片上，点右上角 ☆'
          : '资产库是空的：先到「素材」页导入，或点卡片上没有的类型筛选');
      grid.innerHTML = `<div class="ab-empty">${hint}</div>`;
      syncMore();
      return;
    }
    grid.innerHTML = panelState.items.map(a => {
      const kind = a.kind || guessKind(a.url);
      const editable = kind === 'image';
      const vidable = kind === 'image' || kind === 'video';
      const poster = a.poster_url || thumbUrlFor(a.url, 480);
      const thumb = kind === 'image'
        ? `<img src="${esc(thumbUrlFor(a.url, 480))}" loading="lazy" alt="">`
        : kind === 'video'
          ? `<img src="${esc(poster)}" loading="lazy" alt="">`
          : `<span class="ab-file">${KIND_ICON[kind] || KIND_ICON.file}</span>`;
      const dur = fmtDur(a.duration_ms);
      const badge = dur ? `<span class="ab-badge">${dur}</span>`
        : (kind === 'audio' ? '<span class="ab-badge">音频</span>' : '');
      const dims = a.width && a.height ? `<span class="ab-dims">${a.width}×${a.height}</span>` : '';
      const star = `<button class="ab-star${a.favorite ? ' on' : ''}" data-ab-star="${esc(a.id)}"
        title="${a.favorite ? '取消收藏' : '收藏'}">${a.favorite ? '★' : '☆'}</button>`;
      const del = `<button class="ab-del" data-ab-del="${esc(a.id)}" title="移入回收站">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>
      </button>`;
      const tags = (a.tags || []).slice(0, 2).map(t => '#' + t).join(' ');
      return `<div class="ab-card" data-ab-id="${esc(a.id)}"
        title="${esc((a.name || a.url || '') + ' · 点开看大图，再选是否插入画布')}">
        <div class="ab-thumb">${thumb}${badge}${dims}${del}${star}
          <span class="ab-zoom" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="6.5"/>
            <path d="M16 16l4.5 4.5M11 8.5v5M8.5 11h5"/></svg></span>
          <div class="ab-actions">
            <button data-ab-act="edit" title="图片编辑：建图片编辑节点并连线" ${editable ? '' : 'hidden'}>编辑</button>
            <button data-ab-act="video" title="视频生成：建视频片段节点并连线为参考" ${vidable ? '' : 'hidden'}>视频</button>
          </div>
        </div>
        <div class="ab-meta">
          <span class="ab-name">${esc(a.name || '未命名')}</span>
          ${tags ? `<span class="ab-tagline">${esc(tags)}</span>` : ''}
        </div>
      </div>`;
    }).join('');
    syncMore();
    bindCardPreview();
  }

  function syncMore() {
    const btn = document.getElementById('abMore');
    if (btn) btn.hidden = !panelState.more || panelState.loading;
    renderCount();
  }

  /* 悬停 280ms 弹大图预览：卡片只有 140px 宽，选素材时看不清细节。
     事件委托挂在 grid 上——innerHTML 重建不会丢监听。 */
  function bindCardPreview() {
    const grid = document.getElementById('abGrid');
    if (!grid || grid.dataset.pvBound === '1') return;
    grid.dataset.pvBound = '1';
    grid.addEventListener('pointerover', e => {
      if (panelState.mode === 'market') return;
      const card = e.target.closest('[data-ab-id]');
      if (!card || e.target.closest('button')) return;
      clearTimeout(panelState.hoverTimer);
      const asset = panelState.items.find(a => a.id === card.dataset.abId);
      if (!asset) return;
      panelState.hoverTimer = setTimeout(() => showPreview(card, asset), 280);
    });
    grid.addEventListener('pointerout', e => {
      const from = e.target.closest && e.target.closest('[data-ab-id]');
      const to = e.relatedTarget && e.relatedTarget.closest
        ? e.relatedTarget.closest('[data-ab-id]') : null;
      if (from && from !== to) hidePreview();
    });
  }

  function togglePanel(force) {
    const el = buildPanel();
    const want = force === undefined ? !panelState.open : !!force;
    if (want && !panelState.open) {
      loadAssets();
      loadTags();
      syncClearBtn();
    }
    if (!want) {
      hidePreview();
      closeSheet();
      /* 关面板 = 放弃这次「选素材连到某节点」，别把宿主留到下次插入 */
      panelState.linkToNode = '';
      panelState.linkSide = '';
    }
    panelState.open = want;
    el.hidden = !want;
    const btn = document.getElementById('abOpenBtn');
    if (btn) btn.classList.toggle('is-on', want);
  }

  /* ---------------- 节点左右 + 号 / 端口拖线 ----------------
   * 交互约定：
   *   ① 每侧一个 22px 圆钮 + 一个更大的透明热区，hover / 选中 / 连线模式才显示；
   *   ② pointerdown 在 capture 阶段截走（stopPropagation + preventDefault），
   *      右侧 out 正向起线、左侧 in 反向起线，位移 >4px 才真正进入拖线，短点击不被吃掉；
   *   ③ elementFromPoint 三级匹配（端口 → 热区 → 整个节点）找落点，排除自连/重复；
   *   ④ body 连线模式 + 顶部提示条 + SVG ghost 线 + 目标高亮，rAF 合帧；
   *   ⑤ pointerup / pointercancel / blur / Esc 四重兜底全部收敛到 cancelConnect()，
   *      否则拖出窗口时连线模式会常驻（本项目之前就被「浮层残留」坑过一次）。
   * 本项目不动上游 DOM：端口是 body 上的 fixed 浮层，rAF 单点跟随宿主。
   * 短点击保留原有「一键新建并连线」菜单；拖到空白也在松手位置弹该菜单
   * （落空白在这里保留新建入口）。
   */
  const plusL = document.createElement('button');
  const plusR = document.createElement('button');
  const plusZoneL = document.createElement('div');
  const plusZoneR = document.createElement('div');
  const ghostSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const ghostPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  const connectHint = document.createElement('div');

  plusL.className = 'ab-plus ab-plus-l';
  plusR.className = 'ab-plus ab-plus-r';
  plusL.textContent = '+';
  plusR.textContent = '+';
  plusL.title = '插入素材（连到这个节点的输入）· 也可拖到目标节点连线';
  plusR.title = '新建下游并连线 · 也可拖到目标节点连线';
  plusL.dataset.abSide = 'l';
  plusR.dataset.abSide = 'r';
  plusZoneL.className = 'ab-plus-zone ab-plus-zone-l';
  plusZoneR.className = 'ab-plus-zone ab-plus-zone-r';
  plusZoneL.dataset.abSide = 'l';
  plusZoneR.dataset.abSide = 'r';
  [plusL, plusR, plusZoneL, plusZoneR].forEach(el => { el.hidden = true; el.draggable = false; });

  ghostSvg.setAttribute('class', 'ab-ghost');
  ghostSvg.hidden = true;
  ghostPath.setAttribute('class', 'ab-ghost-line');
  ghostSvg.appendChild(ghostPath);
  connectHint.className = 'ab-connect-hint';
  connectHint.textContent = '拖到目标节点完成连线 · Esc 取消';
  connectHint.hidden = true;

  let plusHost = '';        // 当前 + 号跟随的节点 id
  let plusHoverId = '';     // 鼠标所在节点
  const plusMenus = [];     // 打开中的菜单（左右各一个，统一由 closePlusMenu 收）
  let plusMenuHost = '';    // 菜单开着时锁定的宿主（鼠标移开不换）
  const connect = {
    pending: false, dragging: false, side: '', hostId: '',
    startX: 0, startY: 0, lastX: 0, lastY: 0, hoverId: '', hoverBadId: '', raf: 0, listening: false
  };

  /* 点节点 +
     是**左右两个菜单同时开**：左「添加输入」贴节点左侧、右「添加输出」贴节点右侧，
     两列图标网格，候选按 originKind 与节点类型过滤；拖线落空白才只开一侧
     （`openLinkCreateMenu` :3253）。这里照同一口径实现，候选映射到本项目节点类型。 */
  /* 终止节点判定：只有「没有产物的空汇总壳」才不许往下游接。
     libtv 导入的音频/图片素材沿用 type:'output' 这个老壳承载（见画布 JSON 的
     libtv.sourceType），但它们有产物，下游的视频/配音节点要吃这条线；
     过去只看 type 就把整类素材的输出菜单砍掉（2026-12-12 用户截图）。 */
  function isTerminalNode(n) {
    if (!n || n.type !== 'output') return false;
    var libKind = String((n.libtv && n.libtv.sourceType) || '');
    if (['image', 'video', 'audio'].indexOf(libKind) >= 0) return false;
    if (Array.isArray(n.images) && n.images.length) return false;
    if (Array.isArray(n.videos) && n.videos.length) return false;
    if (Array.isArray(n.audios) && n.audios.length) return false;
    return !(typeof n.url === 'string' && n.url.trim());
  }

  function portMenuOptions(n, side) {
    if (side === 'l') {
      return [
        { k: 'asset-image', label: '图片素材', icon: KIND_ICON.image },
        { k: 'asset-video', label: '视频素材', icon: KIND_ICON.video },
        { k: 'asset-audio', label: '音频素材', icon: KIND_ICON.audio },
        { k: 'new-prompt', label: '提示词', icon: KIND_ICON.file },
        { k: 'asset-pick', label: '资产库…', icon: KIND_ICON.file }
      ];
    }
    if (isTerminalNode(n)) return [];   // 空汇总壳不再往下游接；带产出的素材节点可以
    return [
      { k: 'new-video', label: '视频片段', icon: KIND_ICON.video },
      { k: 'new-longform', label: '长视频', icon: KIND_ICON.video },
      { k: 'new-edit', label: '图片编辑', icon: KIND_ICON.image },
      { k: 'new-image', label: '图片生成', icon: KIND_ICON.image },
      { k: 'new-voice', label: '音频生成', icon: KIND_ICON.audio },
      { k: 'new-prompt', label: '提示词', icon: KIND_ICON.file }
    ];
  }

  function closePlusMenu() {
    if (!plusMenus.length) return;
    plusMenus.forEach(m => m.remove());
    plusMenus.length = 0;
    plusMenuHost = '';
    /* 摘掉本菜单挂的全局监听（不摘会随开关次数叠加） */
    document.removeEventListener('pointerdown', menuOutsideClose, true);
    document.removeEventListener('keydown', menuEscClose, true);
  }

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

  function applyPortAction(k, side, nodeId, cx, cy) {
    const s2 = st();
    if (!s2 || !s2.canvas) { toast('画布未就绪', true); return; }
    const n = (s2.nodes || []).find(x => x.id === nodeId);
    if (!n) return;
    if (k === 'asset-pick' || k.startsWith('asset-')) {
      const want = k === 'asset-pick' ? '' : k.replace('asset-', '');
      panelState.kind = ['image', 'video', 'audio'].includes(want) ? want : '';
      panelState.linkToNode = nodeId;
      panelState.linkSide = side;
      togglePanel(true);
      loadAssets();
      if (want) toast(`选一个${want === 'audio' ? '条' : '张'}资产，会自动连到「${nodeTitle(n)}」`);
      return;
    }
    /* 落点：宿主边缘 +72px、端口中线对齐。
       左侧菜单建的是上游节点，方向 新→宿主；右侧菜单建下游，方向 宿主→新。 */
    const at2 = screenToWorld(cx, cy);
    if (k === 'new-longform') {
      const ids = connectSet(nodeId);
      const list = ids.length > 1 ? ids : [nodeId];
      if (window.__lfd && typeof window.__lfd.createFromNodes === 'function') {
        const madeLf = window.__lfd.createFromNodes(list, { at: at2, allowEmpty: true });
        if (madeLf && ids.length > 1 && window.__msel && typeof window.__msel.clear === 'function') {
          try { window.__msel.clear(); } catch (e) { }
        }
        return;
      }
      if (window.__longform && typeof window.__longform.createFromSelection === 'function') {
        window.__longform.createFromSelection(list);
        return;
      }
      toast('长视频组件未加载', true);
      return;
    }
    let made = null;
    if (k === 'new-video') made = addVideoNode(s2, at2);
    else if (k === 'new-edit') made = addImageEditNode(s2, at2);
    else if (k === 'new-image') made = addImageGenNode(s2, at2);
    else if (k === 'new-voice') made = addVoiceNode(s2, at2);
    else if (k === 'new-prompt') made = addPromptNode(s2, at2);
    if (!made) return;
    const set = connectSet(nodeId);
    if (set.length > 1) {
      /* 多选后落空白建节点：与整个选中集相连（左 + → 新节点在上游；右 + → 新节点在下游）。
         落点保留松手位置（不贴单个宿主），建完清空多选，与 canvas-multi-plus 同口径。 */
      let linked = 0;
      const why = [];
      set.forEach(id => {
        const r = side === 'l' ? linkNodes(s2, made.id, id) : linkNodes(s2, id, made.id);
        if (r) why.push(r); else linked += 1;
      });
      commit(s2, made, '');
      if (window.__msel && typeof window.__msel.clear === 'function') {
        try { window.__msel.clear(); } catch (e) { }
      }
      toast('已新建节点并连接 ' + linked + ' 个选中的节点'
        + (why.length ? '（' + why.length + ' 条跳过：' + why[0] + '）' : ''));
      return;
    }
    alignDerived(made, n, side);
    if (side === 'l') commitLink(s2, made, made.id, n.id);
    else commit(s2, made, n.id);
  }

  /* mode='both'（短点击）= 左右双菜单；mode='single'（拖到空白）= 只开落点那一侧 */
  function openPlusMenu(cx, cy, side, nodeId, mode) {
    closePlusMenu();
    const s = st();
    if (!s) return;
    const n = (s.nodes || []).find(x => x.id === nodeId);
    if (!n) return;
    plusMenuHost = nodeId;      /* 菜单开着时锁宿主，鼠标移开也不换节点 */
    const hostEl = pickEl(nodeId);
    const r = hostEl ? hostEl.getBoundingClientRect() : { left: cx, right: cx, top: cy };
    const mw = 168;
    const sides = mode === 'single' ? [side] : ['l', 'r'];
    const selCount = connectSet(nodeId).length;
    sides.forEach(sd => {
      const items = portMenuOptions(n, sd);
      if (!items.length) return;
      const menu = document.createElement('div');
      menu.className = 'ab-menu ab-port-menu' + (sd === side ? ' is-focus' : '');
      menu.dataset.abSide = sd;
      const head = (sd === 'l' ? '添加输入' : '添加输出')
        + (selCount > 1 ? `（连接选中的 ${selCount} 个节点）` : '');
      menu.innerHTML = `<div class="ab-menu-title">${head}</div>`
        + '<div class="ab-menu-grid">'
        + items.map(it => `<button data-abm="${it.k}" data-abside="${sd}" title="${esc(it.label)}">`
          + (it.icon || '') + `<span>${esc(it.label)}</span></button>`).join('')
        + '</div>';
      document.body.appendChild(menu);
      plusMenus.push(menu);
      const left = mode === 'single'
        ? clamp(cx, 8, innerWidth - mw - 8)
        : (sd === 'l' ? Math.max(8, r.left - mw - 10) : Math.min(innerWidth - mw - 8, r.right + 10));
      const top = mode === 'single'
        ? clamp(cy - 10, 8, innerHeight - 260)
        : clamp((r.top || cy) + 36, 8, innerHeight - 260);
      menu.style.left = Math.round(left) + 'px';
      menu.style.top = Math.round(top) + 'px';
      menu.addEventListener('click', e => {
        const b = e.target.closest && e.target.closest('[data-abm]');
        if (!b) return;
        const k = b.dataset.abm, itemSide = b.dataset.abside || sd;
        closePlusMenu();
        hidePlus();
        applyPortAction(k, itemSide, nodeId, cx, cy);
      });
      menu.addEventListener('pointerdown', e => e.stopPropagation());
    });
    if (!plusMenus.length) { plusMenuHost = ''; return; }
    /* 点外面 / Esc 关闭：不挂全局关闭的话，菜单悬在那里挡视线，
       鼠标移开一闪就没了但菜单还在——点哪都没反应，像卡死（2026-11-08 截图实证） */
    setTimeout(() => {
      document.addEventListener('pointerdown', menuOutsideClose, true);
      document.addEventListener('keydown', menuEscClose, true);
    }, 0);
  }

  function menuOutsideClose(e) {
    if (plusMenus.length && !plusMenus.some(m => m.contains(e.target))) { closePlusMenu(); hidePlus(); }
  }
  function menuEscClose(e) {
    if (e.key === 'Escape' && plusMenus.length) { closePlusMenu(); hidePlus(); }
  }

  /* hidden 是反射属性：赋同值照样产生 attribute mutation。rAF 每帧对 4 个浮层
     写一次 = 每秒 240 条噪声（实测 3.5s 内 792 条），必须值比对后再写。

     2026-11-15「鼠标移到视频/图片节点时画布很闪」实测：鼠标扫过 12 张卡，
     hidden 被切换 10 次——节点间隙一离开就 display:none，进下一张又硬闪出来，
     style 也被重写 34 次。隐藏统一走 200ms 宽限（与下面的 180ms hover 宽限
     同口径），显示立刻取消挂起；只有明确的主动收起才 immediate。 */
  let plusHideTimer = 0;
  function setPlusVisible(on, immediate) {
    const els = [plusL, plusR, plusZoneL, plusZoneR];
    if (on) {
      if (plusHideTimer) { clearTimeout(plusHideTimer); plusHideTimer = 0; }
      els.forEach(el => { if (el.hidden) el.hidden = false; });
      return;
    }
    if (plusHideTimer) { clearTimeout(plusHideTimer); plusHideTimer = 0; }
    if (immediate) {
      els.forEach(el => { if (!el.hidden) el.hidden = true; });
      return;
    }
    plusHideTimer = setTimeout(() => {
      plusHideTimer = 0;
      els.forEach(el => { if (!el.hidden) el.hidden = true; });
    }, 200);
  }

  /* 定位写 CSS 变量，由 .ab-plus / .ab-plus-zone 的 transform: translate3d() 落地：
     节点自己走 transform（合成层），+ 号若还写 left/top 就走布局重绘，拖动时
     两者不在同一帧上屏 —— 用户看到的「+ 不跟手、有残影」就是这个差（2026-12-03）。 */
  function putAt(el, x, y) {
    const sx = x.toFixed(1) + 'px', sy = y.toFixed(1) + 'px';
    if (el.style.getPropertyValue('--ab-x') !== sx) el.style.setProperty('--ab-x', sx);
    if (el.style.getPropertyValue('--ab-y') !== sy) el.style.setProperty('--ab-y', sy);
  }

  /* 2026-11-29 参考 liblib.tv 的端口交互：圆钮贴在节点边缘（像被吸住），
     命中热区仍留在外侧避开原生 .h3-port。两个值分开管，别为了贴边把端口拖线吃掉。 */
  const PLUS_SIZE = 24;        // 圆钮直径（CSS 同值）
  const PLUS_EDGE = 14;        // 圆钮中心到节点边缘的距离
  const MAGNET_RADIUS = 64;    // 鼠标多近开始被吸
  const MAGNET_PULL = 8;       // 最大吸附位移（px）
  let plusGeom = null;         // 圆钮中心，placePlus 里更新，磁吸只读不重排

  function setMagnet(btn, x, y) {
    const mx = x === 0 ? '0px' : x.toFixed(1) + 'px';
    const my = y === 0 ? '0px' : y.toFixed(1) + 'px';
    if (btn.style.getPropertyValue('--ab-mx') !== mx) btn.style.setProperty('--ab-mx', mx);
    if (btn.style.getPropertyValue('--ab-my') !== my) btn.style.setProperty('--ab-my', my);
  }

  /* 鼠标靠近端口时圆钮朝指针偏一点：视觉上有「被吸过去」的反馈，
     位移只进 CSS 变量、不动 left/top，rAF 定位与它互不打架。 */
  function applyMagnet(e) {
    if (!plusGeom || !plusHost || plusMenus.length || connect.pending) {
      setMagnet(plusL, 0, 0); setMagnet(plusR, 0, 0); return;
    }
    [['l', plusL, plusGeom.l], ['r', plusR, plusGeom.r]].forEach(row => {
      const btn = row[1], c = row[2];
      const dx = e.clientX - c.x, dy = e.clientY - c.y;
      const d = Math.hypot(dx, dy);
      if (d >= MAGNET_RADIUS || d < 0.5) { setMagnet(btn, 0, 0); return; }
      const pull = (1 - d / MAGNET_RADIUS) * MAGNET_PULL;
      setMagnet(btn, dx / d * pull, dy / d * pull);
    });
  }

  let lastLinkedSig = '';
  function placePlus() {
    const s = st();
    if (!s) return;
    const id = plusHost;
    if (!id) { setPlusVisible(false, true); return; }
    const el = pickEl(id);
    if (!el) { setPlusVisible(false, true); return; }
    if (el.classList.contains('running')) { setPlusVisible(false, true); return; }
    /* 完整面板 / 灯箱（双击预览）开着时 + 号让位（与 dock/工具条同一套遮挡判定） */
    const panel = document.getElementById('panel');
    const lb = document.getElementById('lightbox');
    if ((panel && !panel.hidden) || (lb && !lb.hidden)) { setPlusVisible(false, true); return; }
    const r = el.getBoundingClientRect();
    if (!r.width) { setPlusVisible(false, true); return; }
    /* 视口内才显示（远端节点 hover 不到，省一次定位） */
    if (r.right < -60 || r.left > innerWidth + 60 || r.bottom < -60 || r.top > innerHeight + 60) {
      setPlusVisible(false, true); return;
    }
    setPlusVisible(true);
    const cy = r.top + r.height / 2;
    /* 热区（命中）与圆钮（视觉）分开定位：
       热区仍以边缘外 32px 为中心、44px 见方，内缘留 10px 不截上游 .h3-port；
       圆钮贴到边缘外 14px，视觉上像吸在节点上（liblib.tv 同款手感）。
       圆钮中心落在热区内，点击照旧由热区接，拖动仍然从圆钮位置起线。 */
    const lx = r.left - 32, rx = r.right + 32;
    const btnL = r.left - PLUS_EDGE - PLUS_SIZE / 2;
    const btnR = r.right + PLUS_EDGE - PLUS_SIZE / 2;
    putAt(plusL, btnL, cy - PLUS_SIZE / 2);
    putAt(plusR, btnR, cy - PLUS_SIZE / 2);
    putAt(plusZoneL, lx - 22, cy - 22);
    putAt(plusZoneR, rx - 22, cy - 22);
    plusGeom = { l: { x: btnL + PLUS_SIZE / 2, y: cy }, r: { x: btnR + PLUS_SIZE / 2, y: cy } };
    /* dataset 赋值同样是无条件产生 attribute mutation，值没变就别写 */
    [plusL, plusR, plusZoneL, plusZoneR].forEach(x => {
      if (x.dataset.abId !== id) x.dataset.abId = id;
    });
    /* 已连边的端口点绿，变了才写 class（多选看整个选中集：全部有入边/出边才点绿） */
    const links = s.connections || [];
    const set = connectSet(id);
    const lLinked = set.every(x => links.some(c => c.to === x));
    const rLinked = set.every(x => links.some(c => c.from === x));
    const sig = set.join(',') + '|' + lLinked + '|' + rLinked;
    if (sig !== lastLinkedSig) {
      lastLinkedSig = sig;
      plusL.classList.toggle('is-linked', lLinked);
      plusR.classList.toggle('is-linked', rLinked);
      if (set.length > 1) {
        plusL.title = '把目标节点连到选中的 ' + set.length + ' 个节点 · 也可拖到目标节点';
        plusR.title = '把选中的 ' + set.length + ' 个节点连到目标节点 · 也可拖到目标节点';
      } else {
        plusL.title = '插入素材（连到这个节点的输入）· 也可拖到目标节点连线';
        plusR.title = '新建下游并连线 · 也可拖到目标节点连线';
      }
    }
  }

  function hidePlus() {
    plusHost = '';
    plusHoverId = '';
    plusGeom = null;
    setMagnet(plusL, 0, 0);
    setMagnet(plusR, 0, 0);
    setPlusVisible(false, true);
    closePlusMenu();
  }

  function selectedHostId() {
    const s = st();
    if (!s || !s.selId) return '';
    return (s.nodes || []).some(n => n.id === s.selId) ? s.selId : '';
  }

  /* 显示态：hover / 选中 / 连线模式都常显；
     菜单开着时锁定宿主，鼠标移开不会把 + 收掉导致点不到。
     热区不能盖住上游 .h3-port，所以与节点边缘之间留了 10px 空隙，
     这里给 180ms 宽限期，鼠标穿过空隙时 + 不会闪没。 */
  let hoverLostAt = 0;
  let plusHoverAt = 0;          /* 进入当前宿主的时间戳，快速划过不冒 + 号 */
  let plusShowTimer = 0;        /* 延迟显示到期时主动唤醒一次事件驱动循环 */
  const PLUS_SHOW_DELAY = 120;
  const lastPointer = { x: 0, y: 0 };
  function nearHost(id) {
    const el = pickEl(id);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return lastPointer.x >= r.left - 70 && lastPointer.x <= r.right + 70
      && lastPointer.y >= r.top - 40 && lastPointer.y <= r.bottom + 40;
  }
  /* 拖动节点时鼠标会「跑出」节点：节点比指针晚半帧到一帧，快速甩动时更远，
     hover 判定当场失效 → 宿主变空 → + 号停在原地、200ms 后才收。
     用户 2026-12-03 报的「拖节点框 + 不跟着走、有残影」就是这个。
     按住节点的那一下把宿主锁死到松手，跟不跟手不再取决于 hover 有没有命中。 */
  let pressHostId = '';
  let pressHoldUntil = 0;
  const PRESS_HOLD_MS = 8000;   /* 兜底：pointerup 丢了也不至于永远每帧重算 */
  document.addEventListener('pointerdown', e => {
    if (e.button) return;
    const nodeEl = e.target && e.target.closest && e.target.closest('.h3-node');
    if (!nodeEl || !nodeEl.dataset || !nodeEl.dataset.id) return;
    pressHostId = nodeEl.dataset.id;
    pressHoldUntil = Date.now() + PRESS_HOLD_MS;
  }, { capture: true, passive: true });
  ['pointerup', 'pointercancel', 'blur'].forEach(t =>
    window.addEventListener(t, () => { pressHostId = ''; pressHoldUntil = 0; }, true));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && pressHostId) { pressHostId = ''; pressHoldUntil = 0; }
  }, true);

  function desiredHost() {
    if (plusMenus.length) return plusMenuHost || plusHost;
    if (connect.pending) return connect.hostId;
    /* 按住节点（拖动）期间宿主只有一个答案，别让 hover 半路改主意 */
    if (pressHostId) return pickEl(pressHostId) ? pressHostId : '';
    /* 快速掠过一排节点不该逐个弹出 + 号：停留满 120ms 才认 hover 宿主。
       选中 / 连线 / 菜单这些明确意图不受延迟，照旧立刻显示。 */
    if (plusHoverId && Date.now() - plusHoverAt >= PLUS_SHOW_DELAY) return plusHoverId;
    const sel = selectedHostId();
    if (sel) return sel;
    return (plusHost && Date.now() - hoverLostAt < 180 && nearHost(plusHost)) ? plusHost : '';
  }

  /* hover 只更新「鼠标所在节点」，显隐交给 rAF 统一裁决 */
  document.addEventListener('pointerover', e => {
    const t = e.target;
    lastPointer.x = e.clientX || 0;
    lastPointer.y = e.clientY || 0;
    const z = t && t.closest && t.closest('.ab-plus-zone');
    plusL.classList.toggle('is-hover', !!z && z.dataset.abSide === 'l');
    plusR.classList.toggle('is-hover', !!z && z.dataset.abSide === 'r');
    /* 移到 + / 热区 / 菜单上不算离开节点，否则 + 会在鼠标到达前消失 */
    if (t && t.closest && t.closest('.ab-plus, .ab-plus-zone, .ab-menu')) return;
    const nodeEl = t && t.closest && t.closest('.h3-node');
    const id = nodeEl && nodeEl.dataset && nodeEl.dataset.id;
    const s = st();
    const next = id && s && (s.nodes || []).some(n => n.id === id) ? id : '';
    if (!next && plusHoverId) hoverLostAt = Date.now();
    if (next) hoverLostAt = 0;
    if (next !== plusHoverId) {
      plusHoverAt = Date.now();
      /* rAF 循环只在交互帧跑 2 帧就睡了；延迟到期的那一刻不会有新指针事件，
         必须自己唤醒一帧，否则停留满 120ms 也永远等不到 + 号出现。 */
      if (plusShowTimer) { clearTimeout(plusShowTimer); plusShowTimer = 0; }
      if (next) plusShowTimer = setTimeout(() => {
        plusShowTimer = 0;
        if (typeof wakePlus === 'function') wakePlus(2);
      }, PLUS_SHOW_DELAY + 20);
    }
    plusHoverId = next;
  }, true);

  /* --------------------------- 多选批量连线（2026-12-17） ---------------------------
   * 用户口径「多选后可以连接节点」：多选 2 个以上节点后，从任一选中节点的 + 拖到
   * 目标节点，一次把整个选中集连过去（右 + = 选中集 → 目标；左 + = 目标 → 选中集）；
   * 拖到空白建新节点时同理，新节点与整个选中集相连（与 canvas-multi-plus 的「引用
   * 选中节点」同口径，连线顺序按从上到下、从左到右）。
   * 选中集只在 msel 里（canvas-multi-select.js），这里只读不写；单节点时行为不变。
   * ---------------------------------------------------------------------------- */
  function liveMulti() {
    const m = window.__msel;
    if (!m || typeof m.selection !== 'function') return [];
    try {
      const ids = m.selection() || [];
      return ids.length >= 2 ? ids.slice() : [];
    } catch (e) { return []; }
  }

  /* 与 canvas-multi-plus 的 sortIds 同口径：从上到下、从左到右（参考图顺序 P1..Pn） */
  function sortPos(ids) {
    const s = st();
    const nodes = (s && s.nodes) || [];
    const pos = id => nodes.find(n => n.id === id) || {};
    return ids.slice().sort((a, b) => {
      const na = pos(a), nb = pos(b);
      return ((Number(na.y) || 0) - (Number(nb.y) || 0))
        || ((Number(na.x) || 0) - (Number(nb.x) || 0));
    });
  }

  /* hostId 在多选选中集内且集合 ≥2 → 返回整个选中集（过滤已不在画布的）；
     否则只返回 [hostId]（单节点旧行为）。 */
  function connectSet(hostId) {
    if (!hostId) return [];
    const multi = liveMulti();
    if (multi.length < 2 || multi.indexOf(hostId) < 0) return [hostId];
    const s = st();
    const live = multi.filter(id => (s && s.nodes || []).some(n => n.id === id));
    return live.length >= 2 && live.indexOf(hostId) >= 0 ? sortPos(live) : [hostId];
  }

  /* 计划一组连线：返回 { ids, plan:[[from,to]], reasons }。
     逐条用 linkReason 校验（含「成环」模拟：前一条成功才进临时连接表）；
     多选时目标落在选中集内一律拒绝，避免「选中的几个互相连」这种歧义。
     单节点时与旧实现完全等价（ids=[hostId]）。 */
  function batchLinks(s, hostId, side, targetId) {
    const ids = connectSet(hostId);
    const plan = [], reasons = [];
    if (ids.length > 1 && targetId && ids.indexOf(targetId) >= 0) {
      return { ids, plan, reasons: ['目标节点在选中集里，请拖到选中集之外的节点'] };
    }
    const tmp = { connections: (s && s.connections || []).slice() };
    ids.forEach(id => {
      const from = side === 'r' ? id : targetId;
      const to = side === 'r' ? targetId : id;
      const r = linkReason(tmp, from, to);
      if (r) { reasons.push(r); return; }
      tmp.connections.push({ from, to });
      plan.push([from, to]);
    });
    return { ids, plan, reasons };
  }

  /* --------------------------- 拖线状态机 --------------------------- */

  function connectFrame() {
    if (!connect.pending || !connect.dragging) return;
    const t = resolveTargetAt(connect.lastX, connect.lastY);
    /* 可连接性实时提示：兼容 = 目标高亮 + ghost 变绿；不兼容 = 红框 + 提示条
       写明原因（以前只有松手后一条 toast，拖的过程中看不出连不上）；空白 =
       提示松手新建。原因文案与 linkReason 同一份，不另编。 */
    const badId = (!t.ok && t.id && t.reason && t.reason !== '空白') ? t.id : '';
    setConnectHover(t.ok ? t.id : '', badId);
    const hint = t.ok ? '松手完成连线 · Esc 取消'
      : badId ? (t.reason + '，松手不会连接 · Esc 取消')
        : '松手在空白处新建并连接 · Esc 取消';
    if (connectHint.textContent !== hint) connectHint.textContent = hint;
    const x1 = connect.startX, y1 = connect.startY, x2 = connect.lastX, y2 = connect.lastY;
    const dx = Math.min(180, Math.max(40, Math.abs(x2 - x1) * 0.45));
    const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    if (ghostPath.getAttribute('d') !== d) ghostPath.setAttribute('d', d);
    ghostPath.classList.toggle('is-valid', t.ok);
  }

  function scheduleConnectFrame() {
    if (connect.raf) return;
    connect.raf = requestAnimationFrame(() => { connect.raf = 0; connectFrame(); });
  }

  /* elementFromPoint 三级匹配：
     ① 目标侧 + 圆钮 / ② 目标侧热区 / ③ 整个节点卡片。
     ghost 线与提示条都是 pointer-events:none，不会挡住命中。 */
  function resolveTargetAt(x, y) {
    const s = st();
    if (!s) return { ok: false, id: '', reason: '画布未就绪' };
    const wantSide = connect.side === 'r' ? 'l' : 'r';
    let hit = null;
    try { hit = document.elementFromPoint ? document.elementFromPoint(x, y) : null; } catch (e) { }
    let id = '';
    const port = hit && hit.closest && hit.closest('.ab-plus, .ab-plus-zone');
    if (port && port.dataset && port.dataset.abSide === wantSide) id = port.dataset.abId || '';
    if (!id) {
      const node = hit && hit.closest && hit.closest('.h3-node');
      if (node && node.dataset) id = node.dataset.id || '';
    }
    if (!id) return { ok: false, id: '', reason: '空白' };
    if (!(s.nodes || []).some(n => n.id === id)) return { ok: false, id, reason: '空白' };
    const b = batchLinks(s, connect.hostId, connect.side, id);
    if (!b.plan.length) return { ok: false, id, reason: b.reasons[0] || '空白' };
    return { ok: true, id, reason: '' };
  }

  function setConnectHover(id, badId) {
    id = id || ''; badId = badId || '';
    if (connect.hoverId === id && connect.hoverBadId === badId) return;
    const prev = connect.hoverId && pickEl(connect.hoverId);
    if (prev) prev.classList.remove('ab-connect-target');
    const prevBad = connect.hoverBadId && pickEl(connect.hoverBadId);
    if (prevBad) prevBad.style.outline = '';
    const next = id && pickEl(id);
    if (next) next.classList.add('ab-connect-target');
    const nextBad = badId && pickEl(badId);
    if (nextBad) nextBad.style.outline = '2px solid rgba(255,92,92,.85)';
    connect.hoverId = id;
    connect.hoverBadId = badId;
  }

  function enterDragMode() {
    connect.dragging = true;
    document.body.classList.add('ab-connecting-mode');
    const layer = document.getElementById('nodeLayer');
    if (layer) layer.classList.add('ab-linking');
    (connect.side === 'r' ? plusR : plusL).classList.add('is-active');
    const set = connectSet(connect.hostId);
    connectHint.textContent = set.length > 1
      ? (connect.side === 'r'
        ? `松手把选中的 ${set.length} 个节点连到目标节点 · Esc 取消`
        : `松手让目标节点连到选中的 ${set.length} 个节点 · Esc 取消`)
      : '拖到目标节点完成连线 · Esc 取消';
    connectHint.hidden = false;
    ghostSvg.hidden = false;
    scheduleConnectFrame();
  }

  /* 所有退出路径收敛到一处：不集中清就会残留 connecting-mode / 提示条，
     表现为「画布卡死」（本项目 11-08 已被浮层残留坑过一次）。 */
  function cancelConnect() {
    if (connect.raf && window.cancelAnimationFrame) { try { window.cancelAnimationFrame(connect.raf); } catch (e) { } }
    connect.raf = 0;
    if (connect.pending) unbindConnect();
    document.body.classList.remove('ab-connecting-mode');
    const layer = document.getElementById('nodeLayer');
    if (layer) layer.classList.remove('ab-linking');
    setConnectHover('', '');
    connectHint.textContent = '拖到目标节点完成连线 · Esc 取消';
    plusL.classList.remove('is-active');
    plusR.classList.remove('is-active');
    plusL.classList.remove('is-hover');
    plusR.classList.remove('is-hover');
    connectHint.hidden = true;
    ghostSvg.hidden = true;
    ghostPath.setAttribute('d', '');
    connect.pending = false;
    connect.dragging = false;
    connect.side = '';
    connect.hostId = '';
  }

  function onConnectMove(e) {
    if (!connect.pending) return;
    connect.lastX = e.clientX || 0;
    connect.lastY = e.clientY || 0;
    if (!connect.dragging) {
      const dist = Math.abs(connect.lastX - connect.startX) + Math.abs(connect.lastY - connect.startY);
      if (dist < 4) return;         /* 4px 阈值：短点击仍然弹菜单 */
      enterDragMode();
    }
    scheduleConnectFrame();
  }

  function onConnectUp(e) {
    if (!connect.pending) return;
    const side = connect.side, hostId = connect.hostId, dragging = connect.dragging;
    const x = e.clientX || connect.lastX, y = e.clientY || connect.lastY;
    if (dragging) {
      const t = resolveTargetAt(x, y);
      if (t.ok) {
        const s = st();
        const reason = side === 'r' ? linkNodes(s, hostId, t.id) : linkNodes(s, t.id, hostId);
        toast(reason || '已连线', !!reason);
      } else if (t.reason && t.reason !== '空白') {
        /* 松手在不兼容目标上：只说明原因，不再弹新建菜单
           （2026-12-18 QA：弹了易误建节点，还以为连上了）。 */
        toast(t.reason + '，未连接', true);
      } else {
        /* 落空白：只开落点那一侧菜单，
           菜单落在松手位置而不是端口旁 */
        openPlusMenu(x, y, side, hostId, 'single');
      }
    } else {
      /* 短点击：左右双菜单同时开，分别贴节点两侧 */
      const btn = side === 'l' ? plusL : plusR;
      const r = btn.getBoundingClientRect();
      const cx = (r.width || r.height) ? r.left : x;
      const cy = (r.width || r.height) ? r.top + 16 : y;
      openPlusMenu(cx, cy, side, hostId, 'both');
    }
    cancelConnect();
  }

  function onConnectKey(e) { if (e.key === 'Escape') cancelConnect(); }
  function onConnectCancel() { cancelConnect(); }

  const CONNECT_EVENTS = [
    ['pointermove', onConnectMove], ['pointerup', onConnectUp],
    ['pointercancel', onConnectCancel], ['blur', onConnectCancel], ['keydown', onConnectKey]
  ];
  function bindConnect() {
    if (connect.listening) return;
    connect.listening = true;
    CONNECT_EVENTS.forEach(([t, f]) => window.addEventListener(t, f, true));
  }
  function unbindConnect() {
    if (!connect.listening) return;
    connect.listening = false;
    CONNECT_EVENTS.forEach(([t, f]) => window.removeEventListener(t, f, true));
  }

  function startConnect(side, hostId, e) {
    if (!hostId) return;
    closePlusMenu();
    connect.pending = true;
    connect.dragging = false;
    connect.side = side;
    connect.hostId = hostId;
    connect.startX = connect.lastX = e.clientX || 0;
    connect.startY = connect.lastY = e.clientY || 0;
    bindConnect();
    if (e.preventDefault) e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
  }

  /* document capture 阶段截走：上游 board 的 mousedown 拖动 / 长按根本收不到，
     与节点拖动消歧 */
  document.addEventListener('pointerdown', e => {
    const z = e.target && e.target.closest && e.target.closest('.ab-plus-zone, .ab-plus');
    if (!z) return;
    startConnect(z.dataset.abSide === 'r' ? 'r' : 'l', z.dataset.abId || plusHost, e);
  }, true);
  document.addEventListener('mousedown', e => {
    const z = e.target && e.target.closest && e.target.closest('.ab-plus-zone, .ab-plus');
    if (!z) return;
    if (e.preventDefault) e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
  }, true);
  document.addEventListener('dragstart', e => {
    if (e.target && e.target.closest && e.target.closest('.ab-plus-zone, .ab-plus')) {
      if (e.preventDefault) e.preventDefault();
    }
  }, true);

  /* 跟随循环：平移/缩放/拖节点时 + 号贴着节点走；rAF 只读一次 rect，变了才写 DOM。
     事件驱动（2026-11-08）：无交互帧不读 rect、不碰 DOM。原先每帧 4 个浮层写
     dataset/hidden，实测 3.5 秒 792 条无意义 attribute mutation，全画布跟着重算样式。 */
  function syncPlus() {
    const want = desiredHost();
    if (want !== plusHost) { plusHost = want; lastLinkedSig = ''; }
    if (plusHost && !plusMenus.length) placePlus();
    /* 宿主没了就立刻收：200ms 宽限是给「鼠标穿过节点与热区之间的空隙」续命的，
       那条路由 desiredHost 的 hoverLostAt 负责。这里返回空只有一个意思 —— 节点
       被删 / 元素没了，再宽限 200ms 就是挂在原地的残影（2026-12-03 删除场景）。 */
    else if (!plusHost) setPlusVisible(false, true);
  }
  let plusWakeFrames = 2;
  function wakePlus(n) { if (plusWakeFrames < (n || 2)) plusWakeFrames = n || 2; }
  /* wheel 唤醒从 2 帧加到 16 帧：滚轮停下后浏览器还有一段惯性平移，
     只跟 2 帧的话 + 号会落在半路，看着像从节点上「掉下来」。 */
  ['pointerover', 'pointerout', 'pointermove', 'pointerdown', 'pointerup',
    'mousemove', 'wheel', 'click', 'keydown', 'scroll', 'blur'].forEach(t =>
    document.addEventListener(t, e => {
      wakePlus(t === 'wheel' ? 16 : 2);
      if (t === 'pointermove') applyMagnet(e);
    }, { capture: true, passive: true }));
  window.addEventListener('resize', () => { wakePlus(3); });
  /* 多选选中集变化（框选松手 / Ctrl+点选 / Esc / 清除）也要立刻重算 + 号宿主 */
  window.addEventListener('msel:change', () => { wakePlus(4); });
  (function plusLoop() {
    /* 按住节点期间不按「还有几帧」走，直接每帧跟：拖动里 pointermove 的节奏
       跟不上节点位移（上游按自己的 rAF 推 transform），靠事件唤醒会掉帧。 */
    const holding = pressHostId && Date.now() < pressHoldUntil;
    if (holding || plusWakeFrames > 0) {
      if (!holding) plusWakeFrames -= 1;
      try { syncPlus(); } catch (e) { }
    }
    requestAnimationFrame(plusLoop);
  })();

  /* --------------------- 选中媒体节点的拖/贴替换 --------------------- */

  /* 判定：当前选中节点是不是「可替换的媒体节点」——
     图片/素材节点（type image，有 images 池）与视频生成节点（minimax，段池）。
     prompt 节点没有媒体池，不参与。 */
  function replaceTarget() {
    const s = st();
    if (!s || !s.selId) return null;
    const n = (s.nodes || []).find(x => x.id === s.selId);
    if (!n) return null;
    if (n.type === 'image' && Array.isArray(n.images)) return { node: n, mode: 'image' };
    if (n.type === 'minimax') return { node: n, mode: 'video' };
    return null;
  }

  /* 上传一个文件，返回 {comfy_name, url}；失败抛错 */
  async function uploadOne(f) {
    const fd = new FormData();
    fd.append('files', f, f.name);
    const res = await fetch('/api/upload', { method: 'POST', body: fd });
    if (!res.ok) {
      let detail = 'HTTP ' + res.status;
      try { const d = await res.json(); detail = d.detail || detail; } catch (e) { }
      throw new Error(detail);
    }
    const data = await res.json();
    const name = data.files && data.files[0] && data.files[0].comfy_name;
    if (!name) throw new Error('上传失败');
    return { comfyName: name, url: `/api/view?filename=${encodeURIComponent(name)}&type=input` };
  }

  /* 图片替换：版本池追加（origin:'replace'）+ setFinalImage 指向新图。
     上游 setFinalImage 校验 url 在版本池内，所以先 push 再 set。 */
  async function replaceImage(node, f) {
    const up = await uploadOne(f);
    const live = (st().nodes || []).find(x => x.id === node.id);
    if (!live) throw new Error('节点已被删除');
    if (!Array.isArray(live.images)) live.images = [];
    live.images.push({ url: up.url, kind: 'image', name: f.name, origin: 'replace', ts: Date.now() });
    /* __h3.setFinalImage 会 render + 存盘 + toast；找不到（钩子缺失）就手动兜底 */
    if (window.__h3 && window.__h3.setFinalImage) {
      window.__h3.setFinalImage(live, up.url);
    } else {
      live.finalUrl = up.url;
      live.finalPicked = true;
      refreshOne(live.id);
      scheduleSaveSafe();
      toast('已替换为新图');
    }
  }

  /* 视频替换：当前段 results 追加 + seg.result 指向新片（对齐 setFinalVersion 的落点，
     h3-canvas.js:871——result 是段的最终输出，下游 output 由上游下一次 render 时
     经 setFinalVersion 逻辑同步；这里钩子没有 setFinalVersion，手动同构实现）。 */
  async function replaceVideo(node, f) {
    const up = await uploadOne(f);
    const live = (st().nodes || []).find(x => x.id === node.id);
    if (!live) throw new Error('节点已被删除');
    if (!Array.isArray(live.segments) || !live.segments.length) {
      live.segments = [{
        id: uid('seg'), start: 0, duration: Number(live.duration || 5) || 5,
        prompt: '', aspectRatio: live.aspectRatio || '16:9',
        megapixels: Number(live.megapixels || 0.7) || 0.7,
        refs: [], result: null, results: [], trimIn: 0, trimOut: Number(live.duration || 5) || 5
      }];
      live.selectedSegmentId = live.segments[0].id;
    }
    const seg = live.segments.find(x => x.id === live.selectedSegmentId) || live.segments[0];
    if (!Array.isArray(seg.results)) seg.results = [];
    seg.results.unshift({ url: up.url, kind: 'video', name: f.name, ts: Date.now() });
    seg.result = { url: up.url, kind: 'video', name: f.name };
    seg.finalPicked = true;
    refreshOne(live.id);
    scheduleSaveSafe();
    toast('已替换当前段的成片（旧版本保留在段版本池）');
  }

  /* 拖文件悬停在选中节点上：高亮提示「将替换」 */
  let dragTipShown = false;
  function dragHasFiles(e) {
    const dt = e.dataTransfer;
    return dt && [...(dt.types || [])].includes('Files');
  }

  document.addEventListener('dragover', e => {
    if (!dragHasFiles(e)) return;
    const s = st();
    if (!s) return;
    const t = replaceTarget();
    const overNode = e.target.closest && e.target.closest('.h3-node');
    if (t && overNode && overNode.dataset.id === t.node.id) {
      if (!dragTipShown) {
        dragTipShown = true;
        document.body.classList.add('ab-replace-arm');
        toast('松开替换「' + nodeTitle(t.node) + '」的内容（按住拖到空白=新建）');
      }
    } else if (dragTipShown) {
      dragTipShown = false;
      document.body.classList.remove('ab-replace-arm');
    }
  }, true);

  document.addEventListener('dragleave', () => {
    if (dragTipShown) { dragTipShown = false; document.body.classList.remove('ab-replace-arm'); }
  });

  /* drop / paste 的替换分支：canvas-node-ux.js 的事件里没有这个分支
     （它只管新建），这里挂在 document capture 先到——命中替换目标时拦截。 */
  async function handleIncoming(files, e) {
    if (!files || !files.length) return false;
    const t = replaceTarget();
    if (!t) return false;
    /* 只有单文件才替换；多文件保持 P0 行为（新建一批） */
    if (files.length !== 1) return false;
    const f = files[0];
    const fk = fileKindOf(f);
    if (t.mode === 'image' && fk !== 'image' && fk !== 'video' && fk !== 'audio') return false;
    if (t.mode === 'video' && fk !== 'video') return false;
    if (e && e.preventDefault) { e.preventDefault(); e.stopPropagation(); }
    try {
      if (t.mode === 'image') await replaceImage(t.node, f);
      else await replaceVideo(t.node, f);
    } catch (err) {
      toast('替换失败：' + (err && err.message ? err.message : err), true);
    }
    return true;
  }

  document.addEventListener('drop', e => {
    dragTipShown = false;
    document.body.classList.remove('ab-replace-arm');
    const cd = e.dataTransfer;
    if (!cd || ![...(cd.types || [])].includes('Files')) return;
    const files = [...(cd.files || [])].filter(f => fileKindOf(f));
    handleIncoming(files, e);
  }, true);

  document.addEventListener('paste', e => {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [...(cd.files || [])].filter(f => fileKindOf(f));
    if (!files.length) return;
    const ae = document.activeElement;
    const inField = !!ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName || '') || ae.isContentEditable);
    if (inField) return;
    /* 只拦「单文件 + 选中媒体节点」的组合；其余放行给 canvas-node-ux 的新建分支 */
    handleIncoming(files, e);
  }, true);

  /* ---------------- 媒体卡右上角的「替换 / 版本」圆钮 ----------------
     2026-11-12（素材卡右上角是替换和版本）：素材的操作直接摆在
     卡上——⇄ 替换素材（选文件换内容，旧版本留在版本池）、🕐 版本（开生成历史弹窗，
     可看大图 / 采纳任一版换最终版）。基线 renderNodes 会整卡重建 innerHTML，
     所以靠 nodeLayer 的 MutationObserver 补挂：observer 对自己的补挂也会回调，
     再进来时钮已在，一行不写就退出，不会循环。
     同日稍后（用户：节点也是类似，如果就一个版本，就不用打开版本弹窗了）：
     圆钮铺到生成/编辑图片节点与视频生成节点（minimax），时钟钮只在 >1 版时出现；
     dock 的「版本」按钮同步改成 <2 版不出。 */

  const AB_ICONS = {
    replace: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M17 3.5l3.5 3.5L17 10.5"/><path d="M20.5 7H8"/>'
      + '<path d="M7 13.5L3.5 17 7 20.5"/><path d="M3.5 17H16"/></svg>',
    vers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">'
      + '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>'
  };

  function buildToolsHtml(showVers) {
    return '<div class="ab-card-tools">'
      + '<button type="button" data-ab-act="replace" title="替换：选一个文件换掉当前内容（旧版本保留，可随时切回）">'
      + AB_ICONS.replace + '</button>'
      + (showVers
        ? '<button type="button" data-ab-act="vers" title="版本：开生成历史弹窗，看每一版 / 采纳换最终版">'
          + AB_ICONS.vers + '</button>'
        : '')
      + '</div>';
  }

  /* 版本数（dock 的 versionCountOf 同口径）：图片/素材走版本池（imageVersions 去重），
     视频走当前段 results，音色走 history。 */
  function abVersionCount(n) {
    if (!n) return 0;
    if (n.type === 'minimax') {
      const seg = Array.isArray(n.segments) && n.segments.length
        ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
      if (!seg) return 0;
      const list = Array.isArray(seg.results) ? seg.results.filter(r => r && (r.url || r.path)) : [];
      if (!list.length && seg.result && (seg.result.url || seg.result.path)) return 1;
      return list.length;
    }
    if (n.type === 'voice') return Array.isArray(n.history) ? n.history.length : 0;
    try { if (window.__h3 && window.__h3.imageVersions) return window.__h3.imageVersions(n).length; } catch (e) { }
    return Array.isArray(n.images) ? n.images.filter(i => i && (typeof i === 'string' || i.url || i.path)).length : 0;
  }

  /* 哪些卡吃这套圆钮（用户 2026-11-12：节点也是类似）：素材卡 + 生成/编辑图片节点
     + 视频生成节点，前提是已有产物（待生成的空卡没有「替换」可言）；
     音色 / 提示词节点不参与。时钟钮只在 >1 版时出现——只有一版没必要开弹窗。 */
  function cardToolsState(n) {
    if (!n) return null;
    let hasMedia = false;
    if (n.type === 'minimax') {
      const seg = Array.isArray(n.segments) && n.segments.length
        ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
      hasMedia = !!(seg && (seg.result || (Array.isArray(seg.results) && seg.results.length)));
    } else if (n.type === 'voice' || n.type === 'prompt') {
      return null;
    } else {
      hasMedia = Array.isArray(n.images)
        && n.images.some(i => i && (typeof i === 'string' || i.url || i.path));
    }
    if (!hasMedia) return null;
    return { replace: true, vers: abVersionCount(n) > 1 };
  }

  function paintCardTools(cards) {
    const layer = document.getElementById('nodeLayer');
    const s = st();
    if (!layer || !s) return;
    const byId = new Map();
    (s.nodes || []).forEach(n => { if (n) byId.set(String(n.id), n); });
    (cards || Array.from(layer.children)).forEach(el => {
      const n = byId.get(el.dataset.id);
      if (!n) return;
      const want = cardToolsState(n);
      const media = el.querySelector('.h3-media');
      if (!media) return;
      /* 版本入口收敛到右上角时钟钮：有圆钮的卡不再显示基线的「N 版 ›」角标 */
      const badge = media.querySelector('.h3-ver-badge');
      if (want && badge && badge.style.display !== 'none') badge.style.display = 'none';
      let tools = media.querySelector('.ab-card-tools');
      if (!want) {
        if (tools) tools.remove();
        return;
      }
      if (!tools) {
        media.insertAdjacentHTML('beforeend', buildToolsHtml(want.vers));
        return;
      }
      /* 版本数过了 1 之后第二颗钮才长出来（只有一版不开版本弹窗） */
      const hasVers = !!tools.querySelector('[data-ab-act="vers"]');
      if (hasVers !== want.vers) {
        tools.remove();
        media.insertAdjacentHTML('beforeend', buildToolsHtml(want.vers));
      }
    });
  }

  /* 替换走独立 input：type image 的素材/生成节点图片/视频/音频都进版本池再设
     最终版；minimax 视频生成节点走上游 replaceVideo（换当前段结果）。 */
  let abReplaceInput = null;
  function ensureReplaceInput() {
    if (abReplaceInput) return abReplaceInput;
    abReplaceInput = document.createElement('input');
    abReplaceInput.type = 'file';
    abReplaceInput.accept = 'image/*,video/*,audio/*';
    abReplaceInput.hidden = true;
    abReplaceInput.id = 'abReplaceFile';
    abReplaceInput.addEventListener('change', async () => {
      const targetId = abReplaceInput.dataset.target || '';
      const f = abReplaceInput.files && abReplaceInput.files[0];
      abReplaceInput.value = '';
      const s = st();
      const n = s && (s.nodes || []).find(x => x.id === targetId);
      if (!n || !f) return;
      try {
        if (n.type === 'minimax') { await replaceVideo(n, f); return; }
        const up = await uploadOne(f);
        const live = (st().nodes || []).find(x => x.id === n.id);
        if (!live) throw new Error('节点已被删除');
        if (!Array.isArray(live.images)) live.images = [];
        live.images.push({
          url: up.url, kind: fileKindOf(f) || 'image',
          name: f.name, origin: 'replace', ts: Date.now()
        });
        if (window.__h3 && window.__h3.setFinalImage) window.__h3.setFinalImage(live, up.url);
        else {
          live.finalUrl = up.url;
          live.finalPicked = true;
          refreshOne(live.id);
          scheduleSaveSafe();
          toast('已替换为新素材');
        }
      } catch (err) {
        toast('替换失败：' + (err && err.message ? err.message : err), true);
      }
    });
    document.body.appendChild(abReplaceInput);
    return abReplaceInput;
  }

  /* 圆钮点击不吃掉画布事件：capture 阶段截住，节点不选中、面板不弹、拖拽不起 */
  document.addEventListener('mousedown', e => {
    if (e.target.closest && e.target.closest('.ab-card-tools')) e.stopPropagation();
  }, true);
  document.addEventListener('dblclick', e => {
    if (e.target.closest && e.target.closest('.ab-card-tools')) e.stopPropagation();
  }, true);
  document.addEventListener('click', e => {
    const btn = e.target.closest && e.target.closest('.ab-card-tools [data-ab-act]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const card = btn.closest('.h3-node');
    const s = st();
    const n = s && (s.nodes || []).find(x => x.id === (card && card.dataset.id));
    if (!n) return;
    if (btn.dataset.abAct === 'replace') {
      const inp = ensureReplaceInput();
      inp.dataset.target = n.id;
      inp.click();
      return;
    }
    if (btn.dataset.abAct === 'vers') {
      if (window.__vhist && window.__vhist.open) window.__vhist.open(n.id);
      else toast('生成历史还没加载，刷新后再试', true);
    }
  }, true);

  /* --------------------------- 顶栏入口 --------------------------- */

  function mount() {
    if (!st()) return;
    if (!document.querySelector('.h3-top-right')) return;
    if (document.getElementById('abOpenBtn')) return;
    if (document.querySelector('link[data-ab-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/css/canvas-asset-bridge.css?v=' + (window.__ASSET_V__ || '');
    link.dataset.abCss = '1';
    document.head.appendChild(link);

    const right = document.querySelector('.h3-top-right');
    const btn = document.createElement('button');
    btn.className = 'h3-chip';
    btn.id = 'abOpenBtn';
    btn.title = '资产库：图片 / 视频 / 音频 / 文件，点卡片放大看，再选插入画布';
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">'
      + '<path d="M4 5h16v14H4z"/><path d="M4 10h16M10 5v14"/></svg><span>资产</span>';
    btn.addEventListener('click', e => { e.stopPropagation(); togglePanel(); });
    /* 资产按钮排顶栏最左（第一个插入顶栏的补丁按钮） */
    right.insertBefore(btn, right.firstChild);

    /* 顺序即层级：ghost 线在最底（CSS 里仍 pointer-events:none），热区在圆钮下 */
    const plusHost = document.getElementById('h3app') || document.body;
    [ghostSvg, connectHint, plusL, plusR, plusZoneL, plusZoneR]
      .forEach(el => plusHost.appendChild(el));
  }

  /* 卡片圆钮独立挂：nodeLayer 是静态标记，DOMContentLoaded 后一定在；
     顶栏按钮没挂出来也不影响素材卡的工具钮。 */
  function bootCards() {
    const layer = document.getElementById('nodeLayer');
    if (!layer) return false;
    paintCardTools();
    // 只补新增 / 重建的卡；分辨率、播放时间的文字更新和圆钮自身不参与。
    new MutationObserver(records => {
      const changed = new Set();
      records.forEach(m => {
        if (m.target === layer) {
          m.addedNodes.forEach(el => {
            if (el.nodeType === 1 && el.parentNode === layer) changed.add(el);
          });
        } else if (m.target.matches('.h3-node, .h3-card, .h3-media')) {
          if (m.addedNodes.length && [...m.addedNodes].every(el =>
            el.nodeType === 1 && el.matches('.ab-card-tools'))) return;
          const card = m.target.closest('.h3-node');
          if (card && card.parentNode === layer) changed.add(card);
        }
      });
      if (changed.size) paintCardTools(changed);
    }).observe(layer, { childList: true, subtree: true });
    return true;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { mount(); bootCards(); startRefWatch(); }, { once: true });
  } else { mount(); bootCards(); startRefWatch(); }

  /* 测试钩子 */
  window.__ab = {
    renderBridge, renderNodeLocal, refreshOne, nodeFinalUrl, markSel,
    addAssetNode, addImageEditNode, addImageGenNode, addVideoNode,
    addPromptNode, addVoiceNode, connectBridge, commit, commitLink,
    linkReason, linkNodes, wouldCycle, alignDerived,
    replaceTarget, replaceImage, replaceVideo, uploadOne, paintCardTools,
    panelState, togglePanel, loadAssets, renderGrid, buildPanel,
    insertAsset, openAssetSheet, closeSheet, sheetOpen, insertTargetLabel,
    openPlusMenu, closePlusMenu, hidePlus, placePlus, syncPlus,
    /* 拖线状态机的手动驱动入口（沙箱里 rAF 不跑，测试直接派发一帧） */
    startConnect, cancelConnect, connectTick: connectFrame, resolveTargetAt,
    connectState: () => connect,
    plusHost: () => plusHost,
    plusEls: () => ({ l: plusL, r: plusR, zl: plusZoneL, zr: plusZoneR, ghost: ghostSvg, path: ghostPath, hint: connectHint }),
    handleIncoming, minimalNodeHTML, state: () => st(),
    /* 工具上限：建节点按张数挑工具、参数栏提前报超限，都读这一份缓存 */
    ensureToolCaps, maxRefsOf,
    /* 参考图×模型适配（P0-3）：dock 冲突条/生成前确认共用这一份判定 */
    imageRefConflict, adaptImageNode, pickEditModelFor, refImageCount,
    modelEatsRefs, watchImageRefs,
    /* 成片壳吸收判定：排版层（layout-tidy）与补丁层的重绘闸门共用这一份实现，不许各自再写 */
    absorbedIds
  };
})();
