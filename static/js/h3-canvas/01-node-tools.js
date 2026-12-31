/* ------------------------------- 节点工具函数 ------------------------------ */
function nodeImages(n) {
  if (!n) return [];
  const out = [];
  if (Array.isArray(n.images)) n.images.forEach(i => { const u = mediaUrl(i); if (u) out.push({ ...i, url: u }); });
  if (n.url && !out.length) out.push({ url: n.url, kind: guessKind(n.url), name: n.name || '' });
  return out;
}
function mediaUrl(it) {
  if (!it) return '';
  if (typeof it === 'string') return it;
  return it.url || it.path || it.src || '';
}
function guessKind(url) {
  const u = String(url || '').split('?')[0].toLowerCase();
  if (/\.(mp4|webm|mov|m4v)$/.test(u)) return 'video';
  if (/\.(mp3|wav|m4a|aac|ogg|flac)$/.test(u)) return 'audio';
  return 'image';
}
function fileKindOf(file) {
  if (!file) return '';
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '').toLowerCase();
  if (type.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/.test(name)) return 'video';
  if (type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|flac)$/.test(name)) return 'audio';
  if (type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(name)) return 'image';
  return '';
}
/* ---- 图片节点版本池 ----
   n.images 是唯一真相：第 1 张通常是导入的「最初版本」，之后每次生成/编辑往后追加，
   旧版不删。n.finalUrl 记「最终版」：卡片显示、下游连线只认它。
  旧画布的 n.history 由 migrateImageVersions() 一次性并进来（并完打标记，不会把删掉的图拉回来）。 */
function versionOrigin(m, i) {
  if (m && m.origin) return m.origin;
  return (i === 0 && !(m && m.ts)) ? 'import' : 'gen';
}
function imageVersions(n) {
  if (!n) return [];
  const seen = new Set();
  const list = [];
  nodeImages(n).forEach((m, i) => {
    const u = mediaUrl(m);
    if (!u || seen.has(u)) return;
    seen.add(u);
    list.push({ ...m, url: u, origin: versionOrigin(m, i) });
  });
  return list;
}
/* 没手动指定过最终版时，认最新一版（和「刚生成完看到的那张」一致） */
function finalImageUrl(n) {
  const list = imageVersions(n);
  if (!list.length) return '';
  if (n.finalUrl) {
    const hit = list.find(v => v.url === n.finalUrl);
    if (hit) return hit.url;
  }
  return list[list.length - 1].url;
}
function versionLabel(v, i) {
  return 'v' + (i + 1);
}
function setFinalImage(n, url) {
  if (!n || !url) return;
  if (!imageVersions(n).some(v => v.url === url)) return;
  n.finalUrl = url;
  /* 手动选定只管「此刻显示哪一版」：下一次生成出新版本，最终版自动改指最新
     （2026-12-10 用户：采纳过也要跟新版本换，否则采纳一次之后新出的图都不上卡）。
     finalPicked 只留作「这张是手动选的」标记，不再阻止更新。 */
  n.finalPicked = true;
  render();
  if (state.panelId === n.id) renderPanel();
  scheduleSave();
  toast('已设为最终版：画布显示与下游连线都用这一张');
}
/* 导入画布里可能把 segments[].result / results[] 写成裸 URL 字符串（不是 {url,kind}）。
   统一成对象，列表封面、合成、版本池才都认；返回是否改过，改过就存盘。 */
function migrateSegmentResults(n) {
  if (!n || !Array.isArray(n.segments)) return false;
  let changed = false;
  n.segments.forEach(s => {
    if (!s || typeof s !== 'object') return;
    if (typeof s.result === 'string') {
      const url = s.result;
      s.result = { url, kind: guessKind(url) || 'video', name: '' };
      changed = true;
    }
    if (Array.isArray(s.results)) {
      let hit = false;
      const fixed = s.results.map(r => {
        if (typeof r !== 'string') return r;
        hit = true;
        return { url: r, kind: guessKind(r) || 'video', name: '', prompt: s.prompt || '' };
      });
      if (hit) { s.results = fixed; changed = true; }
    }
  });
  return changed;
}

/* 节点/素材区分（2026-11-08）：老画布按 nodeKindOf 的启发式补写 n.nodeKind 落盘，
   新数据在创建时就带这个字段。显式字段优先，启发式只补空，天然幂等。 */
function migrateNodeKinds(n) {
  if (!n || !n.id) return false;
  const k = nodeKindOf(n);
  if (n.nodeKind === k) return false;
  n.nodeKind = k;
  return true;
}

/*旧画布升级：history 里的生成记录并进 images、补来源标记、补最终版指针。
   只跑一次（n.versionsMigrated 落盘），之后手删的版本不会被历史拉回来。 */
function migrateImageVersions(n) {
  if (!n || n.versionsMigrated) return false;
  if (n.type !== 'output' && n.type !== 'image') return false;
  if (!Array.isArray(n.images)) n.images = [];
  const seen = new Set(n.images.map(m => mediaUrl(m)).filter(Boolean));
  const hist = Array.isArray(n.history) ? n.history.filter(h => h && h.url) : [];
  const byUrl = new Map(hist.map(h => [h.url, h]));
  n.images.forEach((m, i) => {
    const u = mediaUrl(m);
    if (!u || typeof m !== 'object') return;
    const h = byUrl.get(u);
    if (h) {
      if (!m.ts && h.ts) m.ts = h.ts;
      if (!m.prompt && h.prompt) m.prompt = h.prompt;
      if (!m.model && h.model) m.model = h.model;
      if (m.seed == null && h.seed != null) m.seed = h.seed;
      m.origin = 'gen';
    } else if (!m.origin) {
      m.origin = i === 0 ? 'import' : 'gen';
    }
  });
  hist.forEach(h => {
    const u = String(h.url);
    if (seen.has(u)) return;
    seen.add(u);
    n.images.push({
      url: u, kind: 'image', name: h.name || '', ts: h.ts || 0,
      prompt: h.prompt || '', model: h.model || '', seed: h.seed, origin: 'gen'
    });
  });
  // 之前没有最终版概念：一段时间的卡片显示的是最后一张，就沿用这个默认
  if (!n.finalUrl && n.images.length > 1) n.finalUrl = mediaUrl(n.images[n.images.length - 1]);
  n.versionsMigrated = true;
  return true;
}
function primaryMedia(n) {
  const list = nodeImages(n);
  if (!list.length) return null;
  if (n.finalUrl) {
    const fin = list.find(m => mediaUrl(m) === n.finalUrl);
    if (fin) return fin;
  }
  const idx = clamp(state.imgIndex[n.id] || 0, 0, list.length - 1);
  return list[idx];
}
function segOf(n, create) {
  if (!n) return null;
  if (!Array.isArray(n.segments) || !n.segments.length) {
    if (!create) return null;
    const defDur = Number(n.duration) > 0 ? Number(n.duration) : rememberedDuration();
    n.segments = [{
      id: 'seg_' + (n.id || uid('n')).slice(-8), start: 0,
      duration: defDur,
      prompt: '', aspectRatio: n.aspectRatio || '16:9',
      megapixels: Number(n.megapixels || MP_DEFAULT) || MP_DEFAULT,
      refs: [], result: null, results: [], trimIn: 0, trimOut: defDur
    }];
    n.selectedSegmentId = n.segments[0].id;
  }
  const id = state.segId && n.segments.some(s => s.id === state.segId) ? state.segId : '';
  return n.segments.find(s => s.id === (id || n.selectedSegmentId)) || n.segments[0];
}
function promptOf(n) {
  if (!n) return '';
  if (isVideoGen(n)) return segOf(n, false)?.prompt || n.prompt || '';
  return n.prompt || n.text || '';
}
function setPromptOf(n, text) {
  if (!n) return;
  if (isVideoGen(n)) { const s = segOf(n, true); s.prompt = text; }
  else if (n.type === 'prompt') n.text = text;
  else n.prompt = text;
}

/* ------------- 富文本提示框：<Picture N> / <Video N> / <Audio N> 行内 chip ------------- */
const REF_TOKEN_RE = /<(Picture|Video|Audio)\s+(\d+)>/gi;

/* 当前节点可用的参考素材：<Picture 1> = 第 1 张连线图片，<Audio 1> = 第 1 条参考音频 */
const promptRefSig = new Map();
function promptRefUrls(n, kind) {
  if (!n) return [];
  try {
    // 与 upstreamMedia() 同序：图片=非视频/非音频，其余按 kind 精确匹配
    const hit = kind === 'video' || kind === 'audio'
      ? (r => r.kind === kind)
      : (r => r.kind !== 'video' && r.kind !== 'audio');
    return upstreamRefList(n.id).filter(hit).map(r => r.url).filter(Boolean);
  } catch (e) {
    return [];
  }
}
function promptImageThumbs(n) { return promptRefUrls(n, 'picture'); }

