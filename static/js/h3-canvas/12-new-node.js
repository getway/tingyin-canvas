/* -------------------------------- 新建节点 ------------------------------- */
/* 落点避让：想要的位置（左上角 x/y、尺寸 w/h）若压住已有节点，在附近找最近的
   空位；不重叠就原样返回（双击哪建哪、拖线松手哪建哪，不无故漂移）。
   候选点取已有节点四边的外侧（贴边 + GAP），按离目标的距离排序逐个验；
   只拿目标附近的节点生成候选，500 节点画布也不会在点击时卡一帧。
   补丁层经 __h3.freeSpotAt 复用同一份（拖入文件落点，canvas-node-ux.js）。 */
function freeSpotAt(x, y, w, h) {
  const GAP = 24;
  const rects = state.nodes.map(rectOf);
  const hit = (px, py) => rects.some(r =>
    px < r.x + r.w + GAP && px + w + GAP > r.x && py < r.y + r.h + GAP && py + h + GAP > r.y);
  if (!hit(x, y)) return { x, y };
  const near = rects.filter(r =>
    Math.abs(r.x + r.w / 2 - (x + w / 2)) < 2600 && Math.abs(r.y + r.h / 2 - (y + h / 2)) < 2600);
  const xs = [...new Set([x, ...near.flatMap(r => [r.x + r.w + GAP, r.x - w - GAP])])]
    .sort((a, b) => Math.abs(a - x) - Math.abs(b - x)).slice(0, 48);
  const ys = [...new Set([y, ...near.flatMap(r => [r.y + r.h + GAP, r.y - h - GAP])])]
    .sort((a, b) => Math.abs(a - y) - Math.abs(b - y)).slice(0, 48);
  const cand = [];
  xs.forEach(px => ys.forEach(py => cand.push([px, py])));
  cand.sort((a, b) => ((a[0] - x) ** 2 + (a[1] - y) ** 2) - ((b[0] - x) ** 2 + (b[1] - y) ** 2));
  for (const [px, py] of cand) if (!hit(px, py)) return { x: Math.round(px), y: Math.round(py) };
  /* 附近全满（极端密集）：往右一格格挪，总能找到 */
  let px = x;
  for (let i = 0; i < 64 && hit(px, y); i++) px += w + GAP;
  return { x: Math.round(px), y };
}

function boardCenter() {
  const b = boardRect();
  return screenToWorld(b.left + b.width / 2, b.top + b.height / 2);
}

function nextClipNo() {
  let max = 0;
  state.nodes.forEach(n => {
    const m = String(n.id || '').match(/C(\d{1,2})/i);
    if (m) max = Math.max(max, Number(m[1]));
  });
  return String(max + 1).padStart(2, '0');
}

/* 音频节点沿用 tts-NN 的编号：粘贴出来的节点也要能和新建的排在一起 */
function nextVoiceId() {
  let max = 0;
  state.nodes.forEach(n => {
    const m = String(n.id || '').match(/^tts-(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  });
  return 'tts-' + String(max + 1).padStart(2, '0');
}

/* 新分镜沿用画布已有集数；没有集数标识就保持原样 */
function currentEpisode() {
  const eps = state.nodes.map(n => Number(n.episode || 0)).filter(v => v > 0);
  return eps.length ? Math.max(...eps) : 0;
}

function nextVideoId() {
  /* 编号只认「本族 id」的两条硬约束：
     ① H3 分支锚定 ^H3-数字$ —— 裸扫会把 uuid hex 里的 H3 串当成编号；
     ② C 分支只认 ^H3-C数字$ 且位数放宽 —— \d{1,2} 只吃两位，'H3-C100' 会被
        当成 10，画布曾有 C99 时下一台算出 'H3-C100' 正好撞已有节点：同 id
        push 后卡片复用旧 DOM、连线连到旧卡，保存时 dedupe 再把新节点丢掉
        （2026-12-13 实锤「连到别人的视频节点」）。 */
  const h3max = state.nodes.reduce((m, n) => {
    const hit = String(n.id || '').match(/^H3-(\d{1,3})$/i);
    return hit ? Math.max(m, Number(hit[1])) : m;
  }, 0);
  if (h3max) return 'H3-' + String(h3max + 1).padStart(3, '0');
  const cmax = state.nodes.reduce((m, n) => {
    const hit = String(n.id || '').match(/^H3-C(\d+)$/i);
    return hit ? Math.max(m, Number(hit[1])) : m;
  }, 0);
  return 'H3-C' + String(cmax + 1).padStart(2, '0');
}

function addVideoNode() {
  const c = boardCenter();
  addVideoNodeAt(c.x, c.y);
}

function addLongformNode() {
  const c = boardCenter();
  addLongformNodeAt(c.x, c.y);
}

function addVideoNodeAt(wx, wy) {
  const ep = currentEpisode();
  const spot = freeSpotAt(Math.round(wx - 215), Math.round(wy - 133), 430, 266);
  /* 新节点沿用上一次选的时长（没选过才落默认 5s）：不再每次新建都从 5s 重来。 */
  const dur = rememberedDuration();
  const n = {
    id: nextVideoId(), type: 'minimax',
    x: spot.x, y: spot.y,
    w: 430, h: 266,
    nodeKind: 'gen',   // 由提示词驱动的生成节点
    minimaxEngine: 'comfyui',
    workflow: VIDEO_TPL,
    duration: dur, aspectRatio: '16:9', megapixels: 0.7,
    selectedSegmentId: '', playhead: 0,
    segments: [], materials: [], inputs: [], running: false,
    ...(ep > 0 ? { episode: ep } : {})
  };
  n.segments = [{
    id: uid('seg'), start: 0, duration: dur, prompt: '', aspectRatio: '16:9', megapixels: 0.7,
    refs: [], result: null, results: [], trimIn: 0, trimOut: dur
  }];
  n.selectedSegmentId = n.segments[0].id;
  state.nodes.push(n);
  state.selId = n.id;
  render(); scheduleSave(); openPanel(n.id);
  return n;
}

function addImageNode() { $('#fileImage').click(); }
function addAudioNode() { $('#fileAudio').click(); }

/* 长视频节点：整曲音频 + 参考图 → 服务端编排分段衔接（canvas-longform.js 管运行态）。
 * 卡片形态走基线 video 卡（有成片时直接播），运行进度由补丁层叠加。 */
function addLongformNodeAt(wx, wy) {
  const ep = currentEpisode();
  const spot = freeSpotAt(Math.round(wx - 215), Math.round(wy - 133), 430, 266);
  const n = {
    id: uid('lf'), type: 'longform',
    x: spot.x, y: spot.y,
    w: 430, h: 266,
    nodeKind: 'gen',
    prompt: '', name: '',
    targetSeconds: 12,
    audioUrl: '', imageUrls: [],
    jobId: '', jobStatus: '', jobResult: null,
    segments: [], running: false,
    ...(ep > 0 ? { episode: ep } : {})
  };
  state.nodes.push(n);
  state.selId = n.id;
  render(); scheduleSave(); openPanel(n.id);
  return n;
}

/* 图片生成 / 图片编辑节点：都是本地 ComfyUI 工作流，生成前不需要先上传素材 */
function addImageGenNodeAt(wx, wy, modelKey) {
  /* 传了 id 就按它建（目录里没有也照原样存，卡片会照实报缺），不传才用默认 */
  const model = pickImageModel(modelKey);
  const spot = freeSpotAt(Math.round(wx - 166), Math.round(wy - 122), 332, 244);
  const n = {
    id: uid(isEditModel(model) ? 'edit' : 'img'),
    type: 'image',
    x: spot.x, y: spot.y,
    w: 332, h: 244,
    nodeKind: 'gen',
    images: [], prompt: '',
    imageModel: model.key,
    /* 图片编辑默认「保持原图比例 + 原图分辨率」：编辑是按底图改，画幅和清晰度
       都跟着底图走才不裁切、不降质（2026-11-28 用户口径）。文生图没有底图，
       仍用 16:9 / 1024。用户显式选过的节点不受影响。 */
    aspectRatio: isEditModel(model) ? '原图' : '16:9',
    imgLong: isEditModel(model) ? 0 : 1024, imgCount: 1
  };
  state.nodes.push(n);
  state.selId = n.id;
  render(); scheduleSave(); openPanel(n.id);
  return n;
}
function addImageGenNode() {
  const c = boardCenter();
  /* 不传模型键 = 用目录默认（defaultImageModel）。以前写死 'krea2'，那套模板
     11-15 就退役了，新建节点一出生就绑着目录里没有的 id：底栏 pill 写 krea2、
     模型菜单说「跟随默认」、点生成报 tool_unknown。 */
  return addImageGenNodeAt(c.x, c.y);
}
function addImageEditNode() {
  const c = boardCenter();
  return addImageGenNodeAt(c.x, c.y, defaultEditImageModel().key);
}

/* 音频生成节点：参考一条音色 + 提示词（台词） */
function addVoiceNode() {
  const c = boardCenter();
  return addVoiceNodeAt(c.x, c.y);
}
function addVoiceNodeAt(wx, wy) {
  const spot = freeSpotAt(Math.round(wx - 166), Math.round(wy - 122), 332, 192);
  const node = {
    id: nextVoiceId(),
    type: 'voice',
    x: spot.x, y: spot.y,
    w: 332, h: 168,
    nodeKind: 'gen',
    prompt: '',
    workflow: VOICE_TPL,
    images: [],
    history: [],
    name: ''
  };
  state.nodes.push(node);
  state.selId = node.id;
  render(); scheduleSave(); openPanel(node.id);
  return node;
}

function addPromptNode() {
  const c = boardCenter();
  addPromptNodeAt(c.x, c.y);
}

function addPromptNodeAt(wx, wy) {
  const spot = freeSpotAt(Math.round(wx - 150), Math.round(wy - 60), 300, 134);
  const n = { id: uid('prompt'), type: 'prompt', x: spot.x, y: spot.y, text: '', nodeKind: 'gen' };
  state.nodes.push(n);
  state.selId = n.id;
  render(); scheduleSave(); openPanel(n.id);
  return n;
}

/* ----------------------------- 双击原地新建 ------------------------------ */
let createMenuEl = null;
let createAt = { x: 0, y: 0 };

function openCreateMenu(cx, cy) {
  if (!createMenuEl) {
    createMenuEl = document.createElement('div');
    createMenuEl.className = 'h3-createmenu';
    createMenuEl.hidden = true;
    createMenuEl.innerHTML = '<div class="h3-cm-hint">添加节点</div>'
      + `<button data-new="video">${ICON.video}<span>视频片段</span></button>`
      /* 长视频·整曲入口继续隐藏（2026-12-13 用户拍板）：addLongformNodeAt 与
         canvas-longform.js 运行态一直在，恢复只加回这行按钮。 */
      + `<button data-new="image-gen">${ICON.image}<span>图片生成</span></button>`
      + `<button data-new="image-edit">${ICON.image}<span>图片编辑</span></button>`
      + `<button data-new="prompt">${ICON.text}<span>提示词</span></button>`
      + `<button data-new="audio">${ICON.audio}<span>音频生成</span></button>`
      + `<button data-new="upload">${ICON.plus}<span>上传素材…</span></button>`;
    document.body.appendChild(createMenuEl);
    createMenuEl.addEventListener('click', e => {
      const b = e.target.closest('[data-new]');
      if (!b) return;
      const kind = b.dataset.new;
      const p = createAt;
      closeCreateMenu();
      if (kind === 'video') addVideoNodeAt(p.x, p.y);
      else if (kind === 'longform') addLongformNodeAt(p.x, p.y);
      else if (kind === 'image-gen') addImageGenNodeAt(p.x, p.y);
      else if (kind === 'image-edit') addImageGenNodeAt(p.x, p.y, defaultEditImageModel().key);
      else if (kind === 'prompt') addPromptNodeAt(p.x, p.y);
      else if (kind === 'audio') addVoiceNodeAt(p.x, p.y);
      else { pendingUploadPos = p; addImageNode(); }   // 上传素材：文件选择器，按类型落素材卡
    });
  }
  const w = createWorld(cx, cy);
  createAt = { x: w.x, y: w.y };
  const mw = 190, mh = 260;
  createMenuEl.style.left = clamp(cx, 8, innerWidth - mw - 8) + 'px';
  createMenuEl.style.top = clamp(cy, 8, innerHeight - mh - 8) + 'px';
  createMenuEl.hidden = false;
}
function closeCreateMenu() {
  if (createMenuEl) createMenuEl.hidden = true;
}
function createWorld(cx, cy) {
  return screenToWorld(cx, cy);
}

/* -------------------------------- 预览层 --------------------------------- */
/* 放大查看前先停掉画布卡片上的小视频：两路同一段音轨同时播放既吵又浪费解码
   （2026-12-07 用户：「双击视频放大，原小框就自动停止」）。
   pause() 会走 nudgeVideoFrames 挂的 onpause → syncPlayUI，图标和 .playing 自己回位。 */
function pauseCardVideos() {
  nodeLayer.querySelectorAll('video').forEach(v => {
    try { v.pause(); } catch (_) { }
    /* canvas-node-dock 的 hover 预览有 260ms 延迟：双击若落在延迟内，灯箱开了
       小框还会被那个定时器重新播起来。定时器句柄挂在元素上（_ndHoverTimer），
       这里一并撤掉；不设 userPlayed，回来后悬停预览照旧。 */
    if (v._ndHoverTimer) { clearTimeout(v._ndHoverTimer); v._ndHoverTimer = 0; }
    delete v.dataset.ndHover;
    /* 关灯箱时指针通常还停在卡片上，pointerover 会立刻把静音预览又拉起来——
       看起来像「没停」。挂 lbHold，指针离开卡片或点播放键才解除。 */
    v.dataset.lbHold = '1';
  });
}

function openLightbox(url, kind) {
  pauseCardVideos();
  const lb = $('#lightbox'), inner = $('#lbInner');
  inner.innerHTML = kind === 'video'
    ? `<video src="${esc(url)}" controls autoplay loop playsinline></video>`
    : kind === 'audio'
      ? `<audio src="${esc(url)}" controls autoplay></audio>`
      : `<img src="${esc(url)}" alt="">`;
  if (kind === 'image' || kind === undefined) {
    const name = decodeURIComponent(String(url || '').split('?')[0].split('/').pop() || '');
    inner.insertAdjacentHTML('beforeend',
      `<div class="h3-lb-meta"><span>${esc(name)}</span><b data-size-for="${esc(url)}"></b></div>`);
    stampSizes(inner);
  }
  lb.hidden = false;
}
function closeLightbox() {
  $('#lightbox').hidden = true;
  $('#lbInner').innerHTML = '';
}

/* 分镜台有独立的画布管理：只在 kind=h3 的列表里进出 */
function h3ListUrl() {
  const pj = (state.canvas && state.canvas.project) || queryValue('project') || '';
  return '/canvases?kind=h3' + (pj ? '&project=' + encodeURIComponent(pj) : '');
}

/* 每台分镜台一个 URL：独立页 /h3/<id>，套在外壳里则写成 /#h3/<id>，方便定位与分享 */
function canvasUrl(id, project) {
  return '/h3/' + encodeURIComponent(id) + (project ? '?project=' + encodeURIComponent(project) : '');
}
async function duplicateCanvas() {
  if (!CANVAS_ID) return;
  try {
    const data = await jsonFetch('/api/canvases/' + encodeURIComponent(CANVAS_ID) + '/duplicate', { method: 'POST' });
    const nc = data && data.canvas;
    if (!nc || !nc.id) throw new Error('返回数据异常');
    toast(`已复制为「${nc.title}」`);
    try { localStorage.setItem('h3.lastCanvas', nc.id); } catch (e) { }
    setTimeout(() => { location.href = canvasUrl(nc.id, nc.project); }, 500);
  } catch (err) {
    toast('复制失败：' + err.message, true);
  }
}

