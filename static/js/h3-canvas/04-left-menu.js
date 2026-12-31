/* ------------------------------ 左侧菜单 · 镜头 ----------------------------- */
/* 无集 / 无镜号的节点统一沉到最后，不能抢在「第 1 集」前面 */
const NO_EPISODE = 1e6;
function episodeRank(n) {
  const v = Number(n && n.episode);
  return Number.isFinite(v) && v > 0 ? v : NO_EPISODE;
}
/* 分集标题常是两列排版（1-5 一列、6-10 一列），旧写法 y 优先会排成
   1、6、2、7……，跟视频片段的集序对不上；按「第 N 集」抽集号排。 */
function chapterRank(n) {
  const label = [n && n.name, n && n.title, n && n.text]
    .map(v => String(v || '')).join(' ');
  const m = label.match(/第\s*(\d{1,3})\s*集/);
  return m ? Number(m[1]) : NO_EPISODE;
}
function clipIndexOf(n) {
  /* 镜号优先级：显式字段 → 标题「#N」→ id 里的 H3-12 / C3 → 段落 start。
     复刻 / 导入画布的节点 id 是随机 v-xxxx，标题才带 #N；旧写法只认 id，
     整批返回 999，集内顺序退化成导入顺序（#16 排在 #1 前面）。
     id 匹配必须带边界，否则随机 id 里碰巧的 "C8" 会被当成第 8 镜。 */
  if (!n) return 999;
  const explicit = Number(n.clipIndex ?? n.shotIndex);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const label = String(n.title || n.name || '');
  const hash = label.match(/#\s*(\d{1,3})(?!\d)/);
  if (hash) return Number(hash[1]);
  const id = String(n.id || '');
  let m = id.match(/(?:^|[-_])H3[-_]?(\d{1,3})(?=$|[-_])/i);
  if (!m) m = id.match(/(?:^|[-_])C(\d{1,2})(?=$|[-_])/i);
  if (m) return Number(m[1]);
  const seg = (Array.isArray(n.segments) ? n.segments : [])[0];
  const start = Number(seg && seg.start);
  if (Number.isFinite(start) && start > 0) return start;
  return 999;
}
let sideHTML = '';
const SIDE_FILTERS = ['all', 'video', 'image', 'audio', 'text'];
const SIDE_KIND_RANK = { video: 0, image: 1, audio: 2, text: 3 };
const SIDE_CAT_ORDER = ['character', 'scene', 'prop', 'other'];
const SIDE_GROUP_TITLE = { video: '视频镜头', image: '图片', audio: '音频', text: '文本' };

function sideFilter() {
  const f = String(state.sideFilter || 'all');
  return SIDE_FILTERS.includes(f) ? f : 'all';
}
function sideKind(n) {
  if (!n) return 'image';
  if (n.type === 'prompt') return 'text';
  const k = cardKind(n);
  return SIDE_KIND_RANK[k] === undefined ? 'image' : k;
}
/* 复刻画布的排版辅助标头（素材区 / 分镜带）是纯排版用的，不进节点列表；章节标题保留 */
function isSideHelperText(n) {
  const st = ((n && n.libtv) || {}).sourceType;
  return st === 'zone_header' || st === 'band_header';
}
function sideNodes(f) {
  const want = f || sideFilter();
  return displayNodes().filter(n => {
    const k = sideKind(n);
    if (k === 'text' && isSideHelperText(n)) return false;
    return want === 'all' ? true : k === want;
  });
}
function sideSort(a, b) {
  const ka = sideKind(a), kb = sideKind(b);
  if (ka !== kb) return SIDE_KIND_RANK[ka] - SIDE_KIND_RANK[kb];
  if (ka === 'video') return shotOrder(a, b);
  if (ka === 'image') {
    const ia = SIDE_CAT_ORDER.indexOf(a.category), ib = SIDE_CAT_ORDER.indexOf(b.category);
    if (ia !== ib) return (ia < 0 ? 9 : ia) - (ib < 0 ? 9 : ib);
  }
  if (ka === 'text') {
    const ca = chapterRank(a), cb = chapterRank(b);
    if (ca !== cb) return ca - cb;
    return (Number(a.x || 0) - Number(b.x || 0)) || (Number(a.y || 0) - Number(b.y || 0));
  }
  return (Number(a.y || 0) - Number(b.y || 0)) || (Number(a.x || 0) - Number(b.x || 0));
}
function sideClipHTML(n) {
  const k = sideKind(n);
  const name = nodeTitle(n);
  const sel = state.selId === n.id ? ' sel' : '';
  const open = `<button class="h3-clip`;
  if (k === 'image') {
    const m = primaryMedia(n);
    const pic = m && m.url
      ? `<img class="h3-clip-thumb" src="${esc(thumbUrlFor(m.url, 88))}" alt="" loading="lazy" decoding="async">`
      : `<span class="h3-clip-ico">${ICON.image}</span>`;
    const cat = CATEGORY_MAP[n.category];
    const cnt = nodeImages(n).length;
    const tail = cat ? cat.label : (cnt > 1 ? cnt + ' 版' : '');
    return `${open}${sel}" data-clip="${esc(n.id)}" title="${esc(name)}${cat ? ' · ' + esc(cat.label) : ''}">`
      + `${pic}<b>${esc(name)}</b>${tail ? `<em>${esc(tail)}</em>` : ''}</button>`;
  }
  if (k === 'audio') {
    return `${open}${sel}" data-clip="${esc(n.id)}" title="${esc(name)}">`
      + `<span class="h3-clip-ico">${ICON.audio}</span><b>${esc(name)}</b><em>音轨</em></button>`;
  }
  if (k === 'text') {
    const len = (promptOf(n) || '').length;
    return `${open}${sel}" data-clip="${esc(n.id)}" title="${esc(name)}">`
      + `<span class="h3-clip-ico">${ICON.text}</span><b>${esc(name)}</b>${len ? `<em>${len} 字</em>` : ''}</button>`;
  }
  const seg = (n.segments || [])[0] || {};
  const has = !!((seg.result || {}).url || ((seg.results || [])[0] || {}).url);
  const cls = state.running[n.id] ? ' run' : has ? ' done' : '';
  const dur = Number(seg.duration || 0);
  const t = dur ? (Number.isInteger(dur) ? dur : dur.toFixed(1)) + 's' : '';
  return `${open}${cls}${sel}" data-clip="${esc(n.id)}" title="${esc(name)} · ${has ? '已出片' : '未生成'}">`
    + `<i></i><b>${esc(name)}</b>${t ? `<em>${t}</em>` : ''}</button>`;
}
function syncSideFilterUI(f) {
  const row = $('#sideFilter');
  if (!row) return;
  row.querySelectorAll('[data-side]').forEach(b => b.classList.toggle('on', b.dataset.side === f));
}
function setSideFilter(f) {
  const v = SIDE_FILTERS.includes(f) ? f : 'all';
  if (state.sideFilter === v) return;
  state.sideFilter = v;
  try { localStorage.setItem('h3.sideFilter', v); } catch (e) { }
  sideHTML = '';
  renderSide();
}
function renderSide() {
  const box = $('#sideClips');
  if (!box) return;
  const f = sideFilter();
  syncSideFilterUI(f);
  const list = sideNodes(f).sort(sideSort);
  const countEl = $('#sideCount');
  if (countEl) countEl.textContent = list.length ? String(list.length) : '';
  if (!list.length) {
    const tip = { video: '还没有视频镜头', image: '还没有图片节点', audio: '还没有音频节点', text: '还没有文本节点' }[f] || '这个画布还没有节点';
    const empty = `<div class="h3-clip muted" style="cursor:default"><i></i>${tip}</div>`;
    if (empty !== sideHTML) { box.innerHTML = empty; sideHTML = empty; }
    return;
  }
  const parts = [];
  let lastGroup = null;
  list.forEach(n => {
    let group = '';
    if (f === 'all') group = SIDE_GROUP_TITLE[sideKind(n)] || '';
    else if (f === 'video') { const ep = Number(n.episode || 0); group = ep > 0 ? `第 ${ep} 集` : '未分集'; }
    else if (f === 'image') group = (CATEGORY_MAP[n.category] || {}).label || '未分类';
    if (group && group !== lastGroup) {
      parts.push(`<div class="h3-clip-group">${esc(group)}</div>`);
      lastGroup = group;
    }
    parts.push(sideClipHTML(n));
  });
  const html = parts.join('');
  if (html !== sideHTML) { box.innerHTML = html; sideHTML = html; }
}
function selectClip(id) {
  const n = nodeById(id);
  if (!n) return;
  state.selId = id;
  render();
  focusNode(id);
  openPanel(id);
}
function focusNode(id) {
  const n = nodeById(id);
  if (!n) return;
  const r = rectOf(n);
  const b = boardRect();
  const s = clamp(Math.min((b.width - 200) / r.w, (b.height - 220) / r.h), 0.28, 0.82);
  state.view = {
    s,
    x: b.width / 2 - (r.x + r.w / 2) * s,
    y: b.height * 0.38 - (r.y + r.h / 2) * s
  };
  applyView();
  placePanel();
}

/* 被生成节点吞掉的 output 只限「成片」：它必须没有下游连线。
   图片/视频素材一旦还被别的镜头引用（有出边），就不是这一镜的结果，
   不能被隐藏——否则从生成节点连一条线到图片，图片会直接从画布上消失（2026-11-07 踩过）。 */
function absorbedOutputIds() {
  const hasDown = new Set(state.connections.map(c => c.from));
  const ids = new Set();
  state.connections.forEach(c => {
    const from = nodeById(c.from), to = nodeById(c.to);
    if (!from || !to) return;
    if (isGen(from) && to.type === 'output' && !hasDown.has(to.id)) ids.add(to.id);
  });
  return ids;
}
/* 参与显示：被生成节点吞掉的 output 节点不再单独成卡 */
function displayNodes() {
  const absorbed = absorbedOutputIds();
  return state.nodes.filter(n => !absorbed.has(n.id));
}
function videoNodes() {
  return state.nodes.filter(n => isVideoGen(n));
}

const KIND_LABEL = { video: '视频节点', image: '图片节点', audio: '音频', text: '提示词' };

/* 素材分类：条目在 workflows/_spec/canvas_ui.json，启动时由 loadUiSpec() 灌入。
 * 这里只留一个空容器 —— 分类是用户可见的业务分组，不该焊在 JS 里。 */
let NODE_CATEGORIES = [];
let CATEGORY_MAP = {};

function nodeTitle(n) {
  const custom = String(n.title || '').trim();
  if (custom) return custom.slice(0, 24);
  /* 占位卡（放大 / 插帧这类「先落卡再跑」的派生节点）：标题就是它在干的事，
     别退化成「图片节点」——空卡配一个通用名，用户分不清这是刚点的那条还是旧卡。 */
  const pend = n.pending && n.pending.label ? String(n.pending.label).trim() : '';
  if (pend) return pend.slice(0, 24);
  /* 素材卡：显示文件名而不是裸 id（img_mw75… 这种 id 对用户没意义），也不落「图片生成 N」 */
  if (isAssetNode(n)) {
    const pool = Array.isArray(n.images) ? n.images : [];
    const it = pool[0];
    const fname = String((it && typeof it === 'object' ? it.name : '') || n.name || '').trim();
    if (fname) return fname.slice(0, 24);
  }
  const kind = cardKind(n);
  let label = KIND_LABEL[kind];
  if (isVoiceGen(n)) label = '音频生成';
  if (isVideoGen(n)) {
    const id = String(n.id || '');
    const ep = Number(n.episode || 0);
    const h3 = id.match(/(?:^|[-_])H3[-_]?(\d{1,3})(?=$|[-_])/i);
    if (h3) {
      const tag = `H3-${h3[1].padStart(3, '0')}`;
      return ep > 0 ? `第${ep}集 · ${tag}` : `视频节点 · ${tag}`;
    }
    const m = id.match(/(?:^|[-_])C(\d{1,2})(?=$|[-_])/i) || (n.clip ? [null, n.clip] : null);
    if (m) {
      const tag = `C${String(m[1]).padStart(2, '0')}`;
      return ep > 0 ? `第${ep}集 · ${tag}` : `视频节点 · ${tag}`;
    }
    return ep > 0 ? `第${ep}集 · 视频` : '视频节点';
  }
  const raw = String(n.name || '').trim();
  if (raw && raw.length <= 24) return raw;
  // 未出图的图片节点：区分「生成」与「编辑」两种入口
  if (kind === 'image' && !nodeImages(n).length) {
    label = isEditModel(imageModelOf(n)) ? '图片编辑' : '图片生成';
  }
  const pid = String(n.id || '').match(/[pP](\d{1,2})$/);
  if (pid) return `${label} ${Number(pid[1])}`;
  return `${label} ${displayNodes().indexOf(n) + 1}`;
}

function renderNodes() {
  const keep = new Set();
  const list = displayNodes();
  list.forEach(n => {
    keep.add(n.id);
    let el = document.getElementById('n_' + n.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'h3-node';
      el.id = 'n_' + n.id;
      el.dataset.id = n.id;
      nodeLayer.appendChild(el);
    }
    el.style.transform = `translate3d(${Number(n.x || 0)}px,${Number(n.y || 0)}px,0)`;
    /* 刷新瞬间定宽：节点是 shrink-to-fit，底部提示词条 nowrap 长文本会把卡
       横向撑成长条，直到 media-fit 扫描（120ms 后）才写回 cardW。
       渲染当帧就按 cardSize 定宽，首帧即规范尺寸，不闪。 */
    const wantW = cardSize(n).w + 'px';
    if (el.style.width !== wantW) el.style.width = wantW;
    const html = nodeHTML(n);
    if (el._html !== html) { el.innerHTML = html; el._html = html; }
    el.classList.toggle('sel', state.selId === n.id);
    el.classList.toggle('running', !!state.running[n.id]);
  });
  [...nodeLayer.children].forEach(el => { if (!keep.has(el.dataset.id)) el.remove(); });
  nudgeVideoFrames();
  stampImageSizes();
  stampVideoMeta();
}

/* 只刷新选中态，不重建节点内容（点击/关面板时用） */
function paintSelection() {
  nodeLayer.querySelectorAll('.h3-node').forEach(el => {
    el.classList.toggle('sel', state.selId === el.dataset.id);
  });
  renderWires();   // 选中节点的连线流光跟着亮/灭
}

/* 图片原始尺寸：服务端只读文件头，按 url 缓存，避免每次渲染都问一遍 */
const imageSizeCache = new Map();     // url -> {w,h} | null
const imageSizePending = new Map();   // url -> Promise
function imageSizeText(v) {
  return v && v.w ? `${v.w} × ${v.h}` : '';
}
function probeImageElementSize(url) {
  return new Promise(resolve => {
    const im = new Image();
    im.onload = () => resolve(im.naturalWidth ? { w: im.naturalWidth, h: im.naturalHeight } : null);
    im.onerror = () => resolve(null);
    im.src = url;
  });
}
function fetchImageSize(url) {
  if (!url) return Promise.resolve(null);
  if (imageSizeCache.has(url)) return Promise.resolve(imageSizeCache.get(url));
  if (imageSizePending.has(url)) return imageSizePending.get(url);
  const task = fetch('/api/media-size?url=' + encodeURIComponent(url))
    .then(r => (r.ok ? r.json() : null))
    .then(d => (d && d.width ? { w: d.width, h: d.height } : null))
    .catch(() => null)
    // 外部图片 / 接口不可用时退回浏览器解码
    .then(v => v || probeImageElementSize(url))
    .then(v => { imageSizeCache.set(url, v || null); imageSizePending.delete(url); return v || null; })
    .catch(() => { imageSizePending.delete(url); return null; });
  imageSizePending.set(url, task);
  return task;
}
/* 节点框底下一行：比例 · 清晰度档名 · 时长（十六进制/短边/块数都按当前值说人话）。
   未出片的生成节点也摆上，出片后由媒体适配补丁按视频真实像素改比例那一栏。 */
function nodeMetaText(n) {
  if (!n) return '';
  const kind = cardKind(n);
  if (kind === 'video') {
    const isGen = isVideoGen(n);
    const parts = [aspectOf(n)];
    if (isGen) {
      parts.push(h3Pixels(mpOf(n)));
      parts.push(`${durationOf(n)}s`);
    }
    return parts.join(' · ');
  }
  if (kind === 'image' && (n.type === 'image')) {
    const parts = [];
    const ar = n.aspectRatio || '';
    if (ar && ar !== '原图') parts.push(ar);
    const lg = Number(n.imgLong || 0);
    if (lg > 0) parts.push(IMG_OPTIONS.find(o => Math.abs(Number(o.v) - lg) < 1)?.t || (lg + 'px'));
    if (Number(n.imgCount) > 1) parts.push(`${Number(n.imgCount)} 张`);
    return parts.join(' · ');
  }
  return '';
}
/* 给任意容器里带 data-size-for 的角标填分辨率 */
function stampSizes(root) {
  const scope = root || document;
  scope.querySelectorAll('[data-size-for]').forEach(el => {
    const url = el.dataset.sizeFor;
    if (!url) return;
    const known = imageSizeCache.get(url);
    if (known) { el.textContent = imageSizeText(known); return; }
    fetchImageSize(url).then(v => {
      if (v && el.isConnected) el.textContent = imageSizeText(v);
    });
  });
}

/* 图片与视频卡片右上角写真实像素（视频优先读 /api/media-size，无 ffprobe 时退回 videoWidth） */
function stampImageSizes() {
  nodeLayer.querySelectorAll('.h3-media img').forEach(img => {
    const tag = img.parentElement.querySelector('[data-size]');
    if (!tag) return;
    // 卡片里放的是缩略图，角标要写原图分辨率
    const url = img.dataset.full || img.getAttribute('src') || '';
    // naturalWidth 现在拿到的是缩略图边长，不能再拿来当原图分辨率
    if (url && !img.dataset.full) {
      const done = () => { if (img.naturalWidth) tag.textContent = `${img.naturalWidth} × ${img.naturalHeight}`; };
      if (img.complete && img.naturalWidth) done();
      else img.addEventListener('load', done, { once: true });
    }
    if (url) fetchImageSize(url).then(v => { if (v && tag.isConnected) tag.textContent = imageSizeText(v); });
  });
  nodeLayer.querySelectorAll('.h3-media video[src]').forEach(vid => {
    const tag = vid.parentElement && vid.parentElement.querySelector('[data-size]');
    if (!tag) return;
    const url = vid.getAttribute('src') || '';
    const fillMeta = () => {
      if (vid.videoWidth && vid.videoHeight && tag.isConnected) {
        const v = { w: vid.videoWidth, h: vid.videoHeight };
        imageSizeCache.set(url, v);
        tag.textContent = imageSizeText(v);
      }
    };
    if (vid.videoWidth && vid.videoHeight) fillMeta();
    else vid.addEventListener('loadedmetadata', fillMeta, { once: true });
    if (url) fetchImageSize(url).then(v => { if (v && tag.isConnected) tag.textContent = imageSizeText(v); });
  });
}

/* 视频素材卡的「比例徽标 + 分辨率」：素材不是生成节点，aspectOf(n) 只会落到默认
   16:9，852×640 的 4:3 原片也被标成 16:9、右上角只写 "—"（2026-12-16 用户现场）。
   改读 /api/media-size 的真实像素（视频走 ffprobe）；读不到时退用封面图比例。 */
const videoMetaCache = new Map();     // url -> {w,h,ar} | null
const videoMetaPending = new Map();   // url -> Promise
function fetchVideoMeta(url) {
  if (!url) return Promise.resolve(null);
  if (videoMetaCache.has(url)) return Promise.resolve(videoMetaCache.get(url));
  if (videoMetaPending.has(url)) return videoMetaPending.get(url);
  const probePoster = () => new Promise(resolve => {
    const im = new Image();
    im.onload = () => resolve(im.naturalWidth && im.naturalHeight
      ? { w: 0, h: 0, ar: im.naturalWidth / im.naturalHeight } : null);
    im.onerror = () => resolve(null);
    im.src = thumbUrlFor(url, 200);
  });
  const task = fetch('/api/media-size?url=' + encodeURIComponent(url))
    .then(r => (r.ok ? r.json() : null))
    .then(d => (d && d.width && d.height ? { w: d.width, h: d.height, ar: d.width / d.height } : null))
    .catch(() => null)
    .then(v => v || probePoster())
    .then(v => { videoMetaCache.set(url, v || null); videoMetaPending.delete(url); return v || null; })
    .catch(() => { videoMetaPending.delete(url); return null; });
  videoMetaPending.set(url, task);
  return task;
}
/* 像素宽高 → 习惯比例名；差 2.5% 以内吸附常见档，否则约分成 a:b */
function ratioLabelOfDims(w, h) {
  const sw = Number(w), sh = Number(h);
  if (!sw || !sh) return '';
  const r = sw / sh;
  const COMMON = [['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4],
    ['1:1', 1], ['3:2', 1.5], ['2:3', 2 / 3], ['21:9', 21 / 9]];
  let label = '', best = 0.025;
  for (const [name, cr] of COMMON) {
    const d = Math.abs(r - cr) / cr;
    if (d <= best) { best = d; label = name; }
  }
  if (label) return label;
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const z = gcd(Math.round(sw), Math.round(sh)) || 1;
  return `${Math.round(sw / z)}:${Math.round(sh / z)}`;
}
function stampVideoMeta() {
  nodeLayer.querySelectorAll('[data-vmeta-for]').forEach(tag => {
    const url = tag.dataset.vmetaFor;
    if (!url) return;
    const kind = tag.dataset.vmetaKind;
    const apply = v => {
      if (!tag.isConnected) return;
      if (kind === 'size') { if (v && v.w) tag.textContent = imageSizeText(v); return; }
      if (!v) { tag.textContent = '—'; return; }
      if (v.w) tag.textContent = ratioLabelOfDims(v.w, v.h);
      else if (v.ar) tag.textContent = ratioLabelOfDims(v.ar, 1);
    };
    const known = videoMetaCache.get(url);
    if (known !== undefined) { apply(known); return; }
    fetchVideoMeta(url).then(apply);
  });
}

/* 视频卡片停在首帧而不是黑屏 */
function nudgeVideoFrames() {
  requestAnimationFrame(() => {
    nodeLayer.querySelectorAll('video[data-nudge]').forEach(v => {
      /* 播放条图标要在「任何来源的播放」下都跟着变：hover 静音预览是
         canvas-node-dock 直接调 play() 的，不经过 playInline。这里挂一次
         事件同步，渲染新建的 video 各自绑一份，on* 赋值不会叠加。 */
      const card = v.closest('.h3-node');
      if (card) {
        v.onplay = () => syncPlayUI(card, v);
        v.onpause = () => syncPlayUI(card, v);
        syncPlayUI(card, v);
      }
      if (v.dataset.nudged) return;
      v.dataset.nudged = '1';
      if (v.getAttribute('poster')) return;   // 有封面就不必再拉视频头去取首帧
      const seek = () => { try { v.currentTime = Math.min(0.12, (v.duration || 1) / 8); } catch (_) { } };
      if (v.readyState >= 1) seek();
      else v.addEventListener('loadedmetadata', seek, { once: true });
    });
  });
}

/* 提示词预览展开态（仅内存，见 nodeHTML text 分支） */
const promptOpenIds = new Set();
function nodeHTML(n) {
  const kind = cardKind(n);
  const size = cardSize(n);
  const running = state.running[n.id];
  const media = kind === 'video' ? videoResultOf(n) : primaryMedia(n);

  let body = '';
  if (kind === 'text') {
    /* 长提示词默认折叠只显 2 行（CSS line-clamp），展开态记在内存 Set 里：
       重渲染不丢、不写进画布数据；短提示词不给按钮，卡面与原来一致。 */
    const ptxt = promptOf(n) || '';
    const pLong = ptxt.length > 48 || ptxt.split('\n').length > 2;
    const pOpen = pLong && promptOpenIds.has(n.id);
    body = `<div class="h3-card" style="width:${size.w}px"><div class="h3-node-text${pOpen ? ' open' : ''}"><span class="h3-node-text-in">${esc(ptxt || '空提示词')}</span></div>`
      + (pLong ? `<button class="h3-prompt-fold" data-prompt-fold title="${pOpen ? '收起提示词预览' : '展开看完整提示词'}">${pOpen ? '收起 ▴' : `展开全文（${ptxt.length} 字）▾`}</button>` : '')
      + `</div>`;
  } else if (kind === 'video') {
    const url = media?.url || '';
    const knownPx = url ? imageSizeCache.get(url) : null;
    /* 有成片时优先显示真实像素分辨率（与滑动对比一致，派生/放大视频也不再显示「—」）；
       未出片的生成节点仍显示预设档位（如 480p · 0.4MP）。 */
    const dims = knownPx ? imageSizeText(knownPx) : (isVideoGen(n) ? `${h3Pixels(mpOf(n))}` : '');
    const verCount = isVideoGen(n) ? segVersions(n).length : 0;
    /* 封面用 webp 预览图（几十 KB），视频本身 preload="none"：
       一张画布动辄上百个镜头节点，全量拉 metadata 时每个 video 都要发一次 range 请求，
       首屏能拖到三四秒；有了封面就不必先把所有视频的头部读一遍。
       档位同卡片图（见 thumbTierForCard）：近景按卡片屏幕像素吸附，远景 96，
       高清值留 data-poster-lg 给放大时恢复。 */
    const posterLg = url ? thumbUrlFor(url, thumbTierForCard(size.w, 1, size.h)) : '';
    const poster = url ? thumbUrlFor(url, thumbTierForCard(size.w, null, size.h)) : '';
    body = `<div class="h3-card">
      <div class="h3-media" style="width:${size.w}px;height:${size.h}px">
        ${url ? `<div class="h3-fit-bg" style="background-image:url(&quot;${esc(poster || url)}&quot;)"></div>` : ''}
        ${url ? `<video src="${esc(url)}"${poster && poster !== url ? ` poster="${esc(poster)}"${posterLg !== poster ? ` data-poster-lg="${esc(posterLg)}"` : ''}` : ''} loop playsinline preload="none" data-nudge></video>`
        : `<div class="h3-ph">${ICON.video}<span>待生成视频</span></div>`}
        <span class="h3-tag tl">${esc(aspectOf(n))}</span>
        <span class="h3-tag tr"${url ? ' data-size' : ''}>${esc(dims || '—')}</span>
        ${verCount > 0 ? `<button class="h3-tag br h3-ver-badge${verCount > 1 ? '' : ' single'}" data-hist="${esc(n.id)}" title="${verCount > 1 ? `查看 ${verCount} 个版本` : '当前 1 个版本，再出片会自动保留为新版本'}">${verCount} 版</button>` : ''}
        ${url ? `<div class="h3-playbar">
          <button data-play data-icon="play" title="播放 / 暂停">${ICON.play}</button>
          <div class="h3-scrub" title="点击或拖动定位"><i></i><b></b></div>
          <span data-time>0.0s</span>
          <button data-expand><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></button>
          <button data-save-node title="立即保存这个镜头">${ICON.save}</button>
        </div>` : ''}
      </div></div>`;
  } else if (kind === 'audio') {
    const url = media?.url || '';
    const voice = isVoiceGen(n);
    const needRef = voice ? voiceNeedsRef(n) : false;
    const toolTag = voice ? voiceToolLabel(n) : '音频';
    const verCount = voice && Array.isArray(n.history) ? n.history.length : 0;
    body = `<div class="h3-card">
      <div class="h3-media h3-audio" style="width:${size.w}px;height:${size.h}px">
        ${url
        ? `<div class="h3-audio-ico">${ICON.audio}</div><audio src="${esc(url)}" controls preload="metadata"></audio>`
        : `<div class="h3-ph">${ICON.audio}<span>${voice ? (needRef ? '待生成语音 · 先接一条参考音色' : '待生成音乐 · 写风格描述就能出歌') : '空音频节点'}</span></div>`}
        <span class="h3-tag tl">${esc(toolTag)}</span>
        ${verCount > 1 ? `<span class="h3-tag br">${verCount} 版</span>` : ''}
      </div></div>`;
  } else {
    const url = media?.url || '';
    const vers = imageVersions(n);
    const finIdx = vers.findIndex(v => v.url === url);
    // 卡片永远显示「最终版」；多版本时角标点开生成历史去换最终版
    /* 非清单比例落档后 contain 两侧露 #08080a 边（2026-11-29 用户反馈）。
       框尺寸仍走 __nodeSpec 常用比例清单（11-15 整齐口径不变）；清单里的比例
       已零留白，这层模糊底只兜清单外比例。用同一张缩略图放大模糊铺底，
       主体照旧完整 contain；缩略图 img 已经请求过，背景层零额外请求。
       档位同主图（thumbTierForCard）：远景 96 也够铺这层 blur(20px) 的底。 */
    const thumbLg = url ? thumbUrlFor(url, thumbTierForCard(size.w, 1, size.h)) : '';
    const thumb = url ? thumbUrlFor(url, thumbTierForCard(size.w, null, size.h)) : '';
    body = `<div class="h3-card">
      <div class="h3-media" style="width:${size.w}px;height:${size.h}px">
        ${url ? `<div class="h3-fit-bg" style="background-image:url(&quot;${esc(thumb)}&quot;)"></div>` : ''}
        ${url ? `<img src="${esc(thumb)}" data-full="${esc(url)}" data-src="${esc(url)}"${thumbLg !== thumb ? ` data-thumb-lg="${esc(thumbLg)}"` : ''} alt="" loading="lazy" decoding="async">` : `<div class="h3-ph">${ICON.image}<span>${esc(running ? '生成中…' : imageEmptyHint(n))}</span></div>`}
        ${url ? `<span class="h3-tag tr" data-size>—</span>` : ''}
        ${vers.length > 1 ? `<button class="h3-tag br h3-ver-badge" data-hist="${esc(n.id)}" title="${vers.length} 个版本 · 当前显示最终版 ${finIdx >= 0 ? versionLabel(vers[finIdx], finIdx) : ''}，点开可换">${vers.length} 版 ›</button>` : ''}
      </div></div>`;
  }

  const cat = CATEGORY_MAP[n.category];
  /* 素材 / 生成 角标（用户 2026-11-08：上传的是素材、提示词生成的才是节点，要一眼可分） */
  const isAsset = isAssetNode(n);
  const kindTag = isAsset
    ? `<span class="h3-cat h3-cat-asset" style="--cat:#4fc39b">素材</span>`
    : (kind === 'video' || kind === 'image' || kind === 'audio')
      ? `<span class="h3-cat" style="--cat:#6f9dff">生成</span>`
      : '';
  return `<div class="h3-node-head">
      <b>${esc(nodeTitle(n))}</b>
      ${kindTag}
      ${cat ? `<span class="h3-cat" style="--cat:${cat.color}">${cat.label}</span>` : ''}
      <span class="h3-info">${ICON.info}</span>
      <div class="h3-node-head-actions">
        <button class="h3-mini" data-fit title="适配视图">${ICON.fit}</button>
        <button class="h3-mini" data-del title="删除节点">${ICON.trash}</button>
      </div>
    </div>
    ${body}
    ${kind === 'text' ? '' : '<span class="h3-resize" data-resize title="拖动调整大小"></span>'}
    ${(() => { const meta = nodeMetaText(n); return meta ? `<div class="h3-node-meta" title="比例 · 清晰度 · 时长（出片后按真实像素刷新）">${esc(meta)}</div>` : ''; })()}
    <span class="h3-port in" data-port="in"></span>
    <span class="h3-port out" data-port="out"></span>
    ${running ? `<div class="h3-badge-run" style="border-radius:14px"><div class="h3-spin"></div><span>生成中 ${Math.round((Date.now() - running.startedAt) / 1000)}s</span></div>` : ''}`;
}

const ICON = {
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4 4 3 3-2 4 3"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5l5 2.5-5 2.5z"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.6"/><circle cx="16.5" cy="16" r="2.6"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 6h16M4 12h10M4 18h13"/></svg>',
  camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2.5" y="7" width="13" height="10" rx="2"/><path d="M15.5 11l6-3v8l-6-3z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 5v14M5 12h14"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.01"/></svg>',
  fit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>',
  sparkle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 3l1.8 4.9 4.9 1.8-4.9 1.8L12 16.4l-1.8-4.9L5.3 9.7l4.9-1.8z"/><path d="M18.4 15.4l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/></svg>',
  save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4M8 20v-6h8v6"/></svg>',
  /* 播放条按钮：play/pause 成对存在，播放中必须能看出「可以暂停」（用户 2026-12-07 反馈） */
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 4.8v14.4L19 12z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.8h3.5v14.4H7zM13.5 4.8H17v14.4h-3.5z"/></svg>',
  film: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>'
};

/* 连线 */
function portPoint(n, side) {
  const r = rectOf(n);
  return { x: side === 'out' ? r.x + r.w : r.x, y: r.y + r.h / 2 - 12 };
}
/* 连线增量渲染：每条连接复用固定 path，只改 d（避免每帧重建 SVG 导致掉帧） */
const SVGNS = 'http://www.w3.org/2000/svg';
const wireEls = new Map();
let wireGhost = null;
let wireDots = null;
let wireInited = false;
/* 流光是**一条**合并 path（所有 lit 线拼成一个 d，一次 dashoffset 动画）。
   早先是每条线挂一个流光线：15 条并联时 15 个动画元素同时重绘，且线宽比主线还粗，
   叠在一起就是一团刺眼的白毛线。合并后只有一个动画元素，重叠处也只是几颗光点。 */
let flowEl = null;
let flowD = null;
const FLOW_MAX = 8;      // 同屏最多几条线带流光；超过只保留最短的几条，避免"光墙"

function wirePathD(p1, p2) {
  const dx = Math.max(46, Math.abs(p2.x - p1.x) * 0.45);
  return `M${p1.x},${p1.y} C${p1.x + dx},${p1.y} ${p2.x - dx},${p2.y} ${p2.x},${p2.y}`;
}

function renderWires() {
  if (!wireInited) { wireLayer.innerHTML = ''; wireInited = true; flowEl = null; flowD = null; }
  const shown = new Set(displayNodes().map(n => n.id));
  const seen = new Set();
  /* 选中节点时它的连线走「流光」：亮起来 + 一道光沿连线流向对端，其余线压暗。
     选中的节点一条线都没有（孤立素材卡）时不做压暗，否则整屏突然变空。 */
  const focusId = state.selId || '';
  const litCount = focusId
    ? state.connections.reduce((k, c) => k + (c.from === focusId || c.to === focusId ? 1 : 0), 0)
    : 0;
  const focusOn = litCount > 0;
  // 枢纽节点（人物卡连几十条）不挂发光滤镜，只走虚线动画，省得拖画布掉帧
  const heavy = litCount > 12;
  const litD = [];
  state.connections.forEach(c => {
    if (!shown.has(c.from) || !shown.has(c.to)) return;
    const a = nodeById(c.from), b = nodeById(c.to);
    if (!a || !b) return;
    seen.add(c.id);
    const d = wirePathD(portPoint(a, 'out'), portPoint(b, 'in'));
    const sel = state.wireSel === c.id;
    const lit = focusOn && (c.from === focusId || c.to === focusId);
    const dim = focusOn && !lit;
    if (lit) litD.push(d);
    let pair = wireEls.get(c.id);
    if (!pair) {
      const line = document.createElementNS(SVGNS, 'path');
      line.setAttribute('class', 'h3-wire');
      const hit = document.createElementNS(SVGNS, 'path');
      hit.setAttribute('class', 'h3-wire-hit');
      /* 命中宽走 applyView 按缩放写的 --wf-hit-w（屏幕恒定约 12px），
         不再吃基线 CSS 写死的 14 逻辑宽（低缩放点不中） */
      hit.style.strokeWidth = 'var(--wf-hit-w, 14px)';
      hit.setAttribute('data-wire', c.id);
      hit.addEventListener('mouseenter', () => line.classList.add('hover'));
      hit.addEventListener('mouseleave', () => line.classList.remove('hover'));
      wireLayer.appendChild(line);
      wireLayer.appendChild(hit);
      pair = { line, hit, d: null, lit: false, dim: false, sel: false };
      wireEls.set(c.id, pair);
    }
    if (pair.d !== d) {
      pair.line.setAttribute('d', d);
      pair.hit.setAttribute('d', d);
      pair.d = d;
    }
    if (pair.sel !== sel) { pair.line.classList.toggle('active', sel); pair.sel = sel; }
    if (pair.dim !== dim) { pair.line.classList.toggle('dim', dim); pair.dim = dim; }
    if (pair.lit !== lit) { pair.line.classList.toggle('lit', lit); pair.lit = lit; }
  });
  /* 一群线往同一个方向走时，短的那几条才能看清"光在跑"，长的只会糊成一片 */
  if (litD.length > FLOW_MAX) {
    litD.sort((x, y) => x.length - y.length);
    litD.length = FLOW_MAX;
  }
  const nextFlowD = litD.length ? litD.join(' ') : '';
  if (nextFlowD !== flowD) {
    if (!nextFlowD) {
      if (flowEl) flowEl.setAttribute('display', 'none');
    } else {
      if (!flowEl) {
        flowEl = document.createElementNS(SVGNS, 'path');
        flowEl.setAttribute('class', 'h3-wire-flow');
        flowEl.setAttribute('pointer-events', 'none');
        wireLayer.appendChild(flowEl);
      }
      flowEl.setAttribute('d', nextFlowD);
      flowEl.removeAttribute('display');
      flowEl.classList.toggle('lite', heavy);
    }
    flowD = nextFlowD;
  }
  [...wireEls.entries()].forEach(([id, pair]) => {
    if (seen.has(id)) return;
    pair.line.remove(); pair.hit.remove();
    wireEls.delete(id);
  });

  /* 选中线端点圆点 */
  if (!wireDots) {
    wireDots = [0, 1].map(() => {
      const c = document.createElementNS(SVGNS, 'circle');
      c.setAttribute('class', 'h3-wire-dot');
      c.setAttribute('r', '3.4');
      wireLayer.appendChild(c);
      return c;
    });
  }
  const selPair = state.wireSel ? wireEls.get(state.wireSel) : null;
  if (selPair) {
    const conn = state.connections.find(c => c.id === state.wireSel);
    const a = conn && nodeById(conn.from), b = conn && nodeById(conn.to);
    if (a && b) {
      const p1 = portPoint(a, 'out'), p2 = portPoint(b, 'in');
      wireDots[0].setAttribute('cx', p1.x); wireDots[0].setAttribute('cy', p1.y);
      wireDots[1].setAttribute('cx', p2.x); wireDots[1].setAttribute('cy', p2.y);
    } else { wireDots.forEach(d => d.setAttribute('cx', -99)); }
  } else {
    wireDots.forEach(d => { d.setAttribute('cx', -99); d.setAttribute('cy', -99); });
  }

  /* 拖拽中的临时线 */
  if (dragWire) {
    if (!wireGhost) {
      wireGhost = document.createElementNS(SVGNS, 'path');
      wireGhost.setAttribute('class', 'h3-wire active');
      wireGhost.setAttribute('stroke-dasharray', '4 4');
      wireLayer.appendChild(wireGhost);
    }
    wireGhost.setAttribute('d', dragWire.d);
    wireGhost.removeAttribute('display');
  } else if (wireGhost) {
    wireGhost.setAttribute('display', 'none');
  }

  /* 流光层在创建时就 append 到末尾；之后新建的 ghost/dots 自然压在它上面，不用每帧挪节点 */
}

/* -------------------------- 提示词任务（扩写/适配） -------------------------- */
const PROMPT_SOURCE_KEY = 'h3.promptSource';
const PROMPT_SOURCE_OPTIONS = [
  ['auto', '来源 自动'],
  ['libtv', '来源 外部'],
  ['sd25', '来源 SD2.5'],
  ['sd2', '来源 SD2'],
  ['doubao', '来源 豆包'],
  ['generic', '来源 通用']
];
/* nodeId -> { act, label }：同一节点同时只跑一个提示词任务 */
const promptTaskRunning = new Map();

function promptSourceValue() {
  let saved = 'auto';
  try { saved = localStorage.getItem(PROMPT_SOURCE_KEY) || 'auto'; } catch (e) { }
  return PROMPT_SOURCE_OPTIONS.some(item => item[0] === saved) ? saved : 'auto';
}

/* 来源只影响“改写口径”，选完记在 localStorage，重开面板还在 */
function promptSourceSelect() {
  const cur = promptSourceValue();
  const opts = PROMPT_SOURCE_OPTIONS
    .map(item => `<option value="${item[0]}"${item[0] === cur ? ' selected' : ''}>${item[1]}</option>`)
    .join('');
  return `<select class="h3-tool h3-tool-select" id="promptSource" title="原始提示词来自哪个模型；自动识别不准时手动指定">${opts}</select>`;
}

