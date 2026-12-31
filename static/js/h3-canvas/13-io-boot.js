/* ---------------------- 画布导入导出（标准格式 v1） ---------------------- */
/* 导出文件是一个自描述文档：format/version 固定，canvas 只放元信息，
   nodes / connections 为规范化后的画布数据，assets 汇总所有引用的素材地址。
   导入时同样走一遍规范化，旧版裸画布 JSON 也能读。 */
const CANVAS_DOC_FORMAT = 'infinite-canvas';
const CANVAS_DOC_VERSION = 1;
const CANVAS_DOC_MAX_NODES = 5000;
const CANVAS_DOC_MAX_BYTES = 32 * 1024 * 1024;

const asNum = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const asStr = (v, d = '') => (typeof v === 'string' ? v : (v == null ? d : String(v)));

function normalizeCanvasNode(raw, usedIds) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const node = { ...raw };
  let base = asStr(node.id).trim() || uid('node');
  let id = base, i = 2;
  while (usedIds.has(id)) id = base + '-' + i++;
  usedIds.add(id);
  node.id = id;
  if (typeof node.type !== 'string' || !node.type.trim()) node.type = 'image';
  node.x = asNum(node.x, 0);
  node.y = asNum(node.y, 0);
  node.w = Math.max(60, asNum(node.w, 332));
  node.h = Math.max(50, asNum(node.h, 244));
  if (!Array.isArray(node.images)) node.images = [];
  if (Array.isArray(node.history)) node.history = node.history.filter(h => h && typeof h === 'object');
  if (Array.isArray(node.segments)) {
    node.segments = node.segments.filter(s => s && typeof s === 'object');
    node.segments.forEach(s => { if (!Array.isArray(s.results)) s.results = []; });
  }
  return node;
}

function normalizeCanvasConnections(raw, ids) {
  const out = [];
  const seen = new Set();
  const usedIds = new Set();
  (Array.isArray(raw) ? raw : []).forEach((c, i) => {
    if (!c || typeof c !== 'object') return;
    const from = asStr(c.from), to = asStr(c.to);
    if (!ids.has(from) || !ids.has(to) || from === to) return;
    const key = from + '>' + to;
    if (seen.has(key)) return;
    let id = asStr(c.id).trim();
    if (!id || usedIds.has(id)) id = 'conn_' + (i + 1);
    while (usedIds.has(id)) id += '_';
    usedIds.add(id);
    seen.add(key);
    out.push({ ...c, id, from, to });
  });
  return out;
}

/* 存档里的视图：夹取范围与滚轮/适配视图同一份（VIEW_MIN_S / VIEW_MAX_S 在 06 片）。
   适配到 2.8% 的大画布存下来，恢复时不能被夹回旧下限，否则「刚适配好又变回去」。 */
function normalizeCanvasViewport(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return { x: asNum(v.x, 90), y: asNum(v.y, 90), s: clamp(asNum(v.s, 1), VIEW_MIN_S, VIEW_MAX_S) };
}

/* 汇总节点里引用的素材地址，导出后能一眼看出这份文档依赖哪些文件 */
function collectCanvasAssets(nodes) {
  const map = new Map();
  const add = (url, kind, name) => {
    const u = String(url || '').trim();
    if (!u || /^data:/i.test(u)) return;
    if (!map.has(u)) map.set(u, { url: u, kind: kind || guessKind(u), name: String(name || '') });
  };
  (nodes || []).forEach(n => {
    (n.images || []).forEach(m => { if (m && typeof m === 'object') add(mediaUrl(m), m.kind, m.name); });
    (n.history || []).forEach(m => { if (m && typeof m === 'object') add(m.url, m.kind, m.name); });
    (n.segments || []).forEach(s => {
      const list = Array.isArray(s.results) ? s.results.slice() : [];
      if (s.result) list.unshift(s.result);
      list.forEach(r => { if (r && typeof r === 'object') add(r.url || r.path, r.kind, r.name); });
    });
  });
  return [...map.values()];
}

function buildCanvasDocument() {
  const usedIds = new Set();
  const nodes = [];
  (Array.isArray(state.nodes) ? state.nodes : []).forEach(n => {
    const item = normalizeCanvasNode(n, usedIds);
    if (item) nodes.push(item);
  });
  const ids = new Set(nodes.map(n => n.id));
  const canvas = state.canvas || {};
  return {
    format: CANVAS_DOC_FORMAT,
    version: CANVAS_DOC_VERSION,
    kind: 'h3',
    exported_at: new Date().toISOString(),
    generator: { app: 'tingyin-canvas', surface: 'h3' },
    canvas: {
      title: String(state.title || canvas.title || '未命名画布').trim() || '未命名画布',
      icon: String(canvas.icon || '🎬'),
      viewport: normalizeCanvasViewport(state.view),
      settings: (canvas.settings && typeof canvas.settings === 'object') ? canvas.settings : {}
    },
    nodes,
    connections: normalizeCanvasConnections(state.connections, ids),
    assets: collectCanvasAssets(nodes)
  };
}

function canvasExportName(title) {
  const base = String(title || 'canvas').trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'canvas';
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${base}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.canvas.json`;
}

function exportCanvasFile() {
  try {
    const doc = buildCanvasDocument();
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = canvasExportName(doc.canvas.title);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast(`已导出 ${doc.nodes.length} 个节点 · ${doc.connections.length} 条连线`);
  } catch (err) {
    toast('导出失败：' + err.message, true);
  }
}

/* 读取并规范化导入文件；不依赖导入文件里可能被改坏的坐标/连线 */
function parseCanvasDocument(raw) {
  let src = raw;
  // 兼容后端原始画布：{ canvas: { nodes, connections, ... } }
  if (src && typeof src === 'object' && !Array.isArray(src)
    && src.canvas && typeof src.canvas === 'object' && Array.isArray(src.canvas.nodes)) {
    src = src.canvas;
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) throw new Error('不是有效的画布 JSON');
  if (src.format && src.format !== CANVAS_DOC_FORMAT) throw new Error(`不支持的格式：${src.format}`);
  if (src.format && asNum(src.version, 0) > CANVAS_DOC_VERSION) {
    throw new Error(`文件版本 ${src.version} 高于当前支持的 v${CANVAS_DOC_VERSION}`);
  }
  const rawNodes = Array.isArray(src.nodes) ? src.nodes : null;
  if (!rawNodes) throw new Error('缺少 nodes 数组');
  if (rawNodes.length > CANVAS_DOC_MAX_NODES) throw new Error(`节点过多（${rawNodes.length} > ${CANVAS_DOC_MAX_NODES}）`);

  const usedIds = new Set();
  const nodes = rawNodes.map(n => normalizeCanvasNode(n, usedIds)).filter(Boolean);
  if (!nodes.length) throw new Error('文件里没有可导入的节点');

  const ids = new Set(nodes.map(n => n.id));
  const meta = (src.canvas && typeof src.canvas === 'object') ? src.canvas : {};
  const title = String(meta.title || src.title || '导入的画布').trim() || '导入的画布';
  const icon = String(meta.icon || src.icon || '🎬');
  return {
    title: title.slice(0, 60),
    icon,
    viewport: normalizeCanvasViewport(meta.viewport || src.viewport),
    settings: (meta.settings && typeof meta.settings === 'object') ? meta.settings : {},
    nodes,
    connections: normalizeCanvasConnections(src.connections, ids)
  };
}

async function importCanvasFile(file) {
  if (!file) return;
  if (file.size > CANVAS_DOC_MAX_BYTES) return toast('文件太大（>32MB），不像画布 JSON', true);
  let doc;
  try {
    const text = await file.text();
    doc = parseCanvasDocument(JSON.parse(text));
  } catch (err) {
    toast('导入失败：' + (err instanceof SyntaxError ? 'JSON 解析失败，文件可能损坏' : err.message), true);
    return;
  }
  /* 站内确认框（基线偏移 #4）：导入是「新建一块画布」的不可逆动作，说明里把节点数与
     连线数讲清楚；补丁层未加载时退回原生 confirm。 */
  const okImport = window.siteConfirm
    ? await window.siteConfirm({
      title: '导入画布',
      message: `导入「${doc.title}」？`,
      note: `将新建一块画布（${doc.nodes.length} 个节点 · ${doc.connections.length} 条连线），不会覆盖当前画布。`,
      okText: '导入'
    })
    : confirm(`导入「${doc.title}」？\n将新建一块画布（${doc.nodes.length} 个节点 · ${doc.connections.length} 条连线），不会覆盖当前画布。`);
  if (!okImport) return;
  const project = (state.canvas && state.canvas.project) || queryValue('project') || undefined;
  try {
    const created = await jsonFetch('/api/canvases', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: doc.title, icon: doc.icon, kind: 'h3', project })
    });
    const nc = created && created.canvas;
    if (!nc || !nc.id) throw new Error('创建画布失败');
    await jsonFetch('/api/canvases/' + encodeURIComponent(nc.id), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: doc.title,
        icon: doc.icon,
        nodes: doc.nodes,
        connections: doc.connections,
        viewport: doc.viewport,
        logs: [],
        settings: doc.settings,
        client_id: CLIENT_ID,
        base_updated_at: 0
      })
    });
    try { localStorage.setItem('h3.lastCanvas', nc.id); } catch (e) { }
    toast(`已导入 ${doc.nodes.length} 个节点，正在打开…`);
    setTimeout(() => { location.href = canvasUrl(nc.id, nc.project || project || ''); }, 500);
  } catch (err) {
    toast('导入失败：' + err.message, true);
  }
}
function syncRoute() {
  const id = CANVAS_ID || '';
  const hash = '#h3' + (id ? '/' + encodeURIComponent(id) : '');
  try {
    const top = window.top;
    if (top && top !== window && top.location.origin === location.origin) {
      top.history.replaceState(null, '', '/' + hash);
      return;
    }
  } catch (e) { }
  try { history.replaceState(null, '', '/h3/' + encodeURIComponent(id)); } catch (e) { }
}
/* 回到画布管理时把外壳地址退回 #h3（不再指向某一台画布） */
function clearRouteHash() {
  try {
    const top = window.top;
    if (top && top !== window && top.location.origin === location.origin) {
      top.history.replaceState(null, '', '/#h3');
    }
  } catch (e) { }
}

/* --------------------------------- 启动 ---------------------------------- */
async function boot() {
  bindBoard();
  bindPanel();
  refreshClipPresence();   // 别的窗口刚复制过：菜单里的「粘贴节点」要能点

  /* 导入画布：选 JSON 后新建一块画布，不动当前画布 */
  const importInput = $('#importCanvasFile');
  if (importInput) {
    importInput.addEventListener('change', e => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      importCanvasFile(file);
    });
  }

  /* 左侧菜单：折叠状态记忆 */
  const SIDE_KEY = 'h3.sideMin';
  try { if (localStorage.getItem(SIDE_KEY) === '1') $('#h3app').classList.add('side-min'); } catch (e) {}
  $('#sideToggle').onclick = () => {
    const app = $('#h3app');
    app.classList.toggle('side-min');
    try { localStorage.setItem(SIDE_KEY, app.classList.contains('side-min') ? '1' : '0'); } catch (e) {}
    setTimeout(() => { invalidateBoardRect(); placePanel(); }, 210);
  };

  $('#btnBack').onclick = () => location.href = h3ListUrl();
  $('#btnZoomIn').onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, 1.15);
  $('#btnZoomOut').onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, 0.87);
  $('#btnHelp').onclick = () => $('#helpModal').hidden = false;
  $('#helpClose').onclick = () => $('#helpModal').hidden = true;
  $('#helpModal').addEventListener('click', e => { if (e.target.id === 'helpModal') $('#helpModal').hidden = true; });
  $('#lightbox').addEventListener('click', closeLightbox);

  $('#canvasTitle').addEventListener('input', e => { state.title = e.target.value; scheduleSave(); });

  $('#moreMenu').parentElement.querySelector('[data-act="more"]').onclick = () => $('#moreMenu').classList.toggle('open');
  document.addEventListener('click', e => {
    // 拖线松手会紧跟着触发一次 click，别把刚弹出的新建菜单立刻关掉
    const justOpened = ctxEl && Date.now() - (ctxEl._openedAt || 0) < 350;
    if (!justOpened && !e.target.closest('.h3-ctx')) closeContextMenu();
    /* 点右键菜单里的「添加节点」时，click 会从 ctx 按钮冒泡到这里，而 createmenu
       刚在 ctx 的 handler 里被 openCreateMenu 弹出——不加 .h3-ctx 排除的话，
       弹出的同一瞬间就被这里关掉（实测：cmHidden 同步读即 true）。 */
    if (!e.target.closest('.h3-createmenu') && !e.target.closest('.h3-ctx') && !e.target.closest('#board')) closeCreateMenu();
    if (!e.target.closest('.h3-more')) $('#moreMenu').classList.remove('open');
    if (!e.target.closest('.h3-fab')) $('#fabMenu').classList.remove('open');
    if (!e.target.closest('#popover') && !e.target.closest('#paramPill')) $('#popover').hidden = true;
  });

  document.addEventListener('click', e => {
    const clip = e.target.closest('[data-clip]');
    if (clip) { selectClip(clip.dataset.clip); return; }
  });

  document.addEventListener('click', e => {
    const chip = e.target.closest('[data-side]');
    if (chip) { setSideFilter(chip.dataset.side); return; }
  });

  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'add-image') addImageNode();
    if (act === 'add-audio') addAudioNode();
    if (act === 'add-video') addVideoNode();
    if (act === 'add-longform') addLongformNode();
    if (act === 'add-prompt') addPromptNode();
    if (act === 'add-imagegen') addImageGenNode();
    if (act === 'add-imageedit') addImageEditNode();
    if (act === 'add-voice' || act === 'nav-voice') addVoiceNode();
    if (act === 'export-canvas') exportCanvasFile();
    if (act === 'import-canvas') { const el = $('#importCanvasFile'); if (el) el.click(); }
    if (act === 'tidy') {
      const r = btn.getBoundingClientRect();
      openLayoutMenu(r.left, r.bottom + 8);
    }
    if (act === 'fit') fitView();
    if (act === 'save') {
      const box = $('#saveState');
      if (box) { box.textContent = '保存中…'; box.className = 'dirty'; }
      saveNow().then(ok => { if (ok) toast('已保存'); });
    }
    if (act === 'nav-here') {
      const app = $('#h3app');
      app.classList.remove('side-min');
      try { localStorage.setItem('h3.sideMin', '0'); } catch (e) {}
      setTimeout(() => { invalidateBoardRect(); placePanel(); }, 210);
    }
    if (act === 'nav-list') { clearRouteHash(); location.href = h3ListUrl(); }
    if (act === 'nav-image') addImageGenNode();
    if (act === 'nav-edit') addImageEditNode();
    if (act === 'nav-assets') location.href = '/assets-library';
    if (act === 'nav-prompts') location.href = '/assets-library?tab=prompts';
    if (act === 'open-classic') toast('本地版只保留分镜台');
    if (act === 'template') { const n = nodeById(state.panelId); if (n) insertTemplate(n); }
    if (act === 'expand') { runPromptTask(nodeById(state.panelId), 'expand'); }
    if (act === 'adapt') { runPromptTask(nodeById(state.panelId), 'adapt'); }
    if (act === 'duplicate') duplicateCanvas();
    if (act === 'save-version') createCanvasVersion();
    if (act === 'versions') openVerHist();
    if (act === 'reload') location.reload();
    if (act === 'help') $('#helpModal').hidden = false;
    // 「更多」按钮自己也是 data-act，别在它的点击里把刚打开的菜单又关掉
    if (act !== 'more') $('#moreMenu').classList.remove('open');
    $('#fabMenu').classList.remove('open');
  });

  $('#modelPill').onclick = async e => {
    const n = nodeById(state.panelId);
    if (!n) return;
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    // 视频节点：只给通用 H3 工作流（旧 FXN-C01..C18 标段不再上菜单）
    if (isVideoGen(n)) {
      const list = await h3WorkflowList();
      const cur = n.workflow || VIDEO_TPL;
      const items = list.map(w => ({
        label: (w.name === cur ? '✓ ' : '') + w.label,
        title: (w.title ? w.title + ' · ' : '') + w.name,
        onClick: () => {
          n.workflow = w.name;
          renderPanel();
          scheduleSave();
          // 模板之间的差别由目录的 note 说明，不在这里按文件名分支
          toast('视频工作流：' + w.label);
        }
      }));
      if (!list.some(w => w.name === cur)) {
        items.unshift({
          label: '✓ 当前 · ' + shortWorkflowLabel({ name: cur }),
          title: cur + '（旧单元工作流，建议切到通用）',
          onClick: () => { }
        }, { sep: true });
      }
      openContextMenu(r.left, r.bottom + 6, items);
      return;
    }
    if (cardKind(n) !== 'image') return;
    /* 当前模型：目录里没有时 cur 保留节点上存的原 id（不换成清单首项），清单里没有
       一条会带 ✓，所以下面单独补一行把「目录里没有」说出来，别让人以为已经选中了谁。 */
    const pickedCur = pickImageModel(n.imageModel);
    const cur = pickedCur.key || '';
    const head = pickedCur.missing
      ? [{ label: `⚠ 当前 · ${cur}（目录里没有，选一个替换）`, onClick: () => { } }, { sep: true }]
      : [];
    /* 清单来自目录（syncImageTools），这里只标「当前 / 要不要底图 / 能不能跑」，
       不再自己判断模型能力 —— 判断散在两边迟早对不上。 */
    openContextMenu(r.left, r.bottom + 6, head.concat(IMAGE_MODELS.map(m => ({
      label: (m.key === cur ? '✓ ' : '') + m.label
        + (needsSourceOf(m) ? ' · 需底图' : ''),
      title: `${m.workflow} · ${needsSourceOf(m) ? '图生图（需要一张底图）' : '文生图'} · ComfyUI 工作流（执行端在提交时选）`,
      onClick: () => {
        if (n.imageModel !== m.key) {
          // 换模型族后旧的基座 / LoRA 可能不属于新工作流，直接清掉
          delete n.baseModel; delete n.loraName; delete n.loraStrength;
          /* 画幅 + 清晰度都跟着模型族走：编辑默认保持底图比例与原图分辨率，
             文生图默认 16:9 / 1024（2026-11-28 用户口径）。同族内切换不动用户已选的。 */
          const fromEdit = isEditModel(IMAGE_MODELS.find(x => x.key === n.imageModel));
          const toEdit = isEditModel(m);
          if (fromEdit !== toEdit) {
            n.aspectRatio = toEdit ? '原图' : '16:9';
            n.imgLong = toEdit ? 0 : 1024;
          }
        }
        n.imageModel = m.key;
        renderPanel();
        scheduleSave();
        toast((needsSourceOf(m) ? '图片编辑：' : '图片生成：') + m.label);
      }
    }))));
  };

  $('#fabBtn').onclick = e => { e.stopPropagation(); $('#fabMenu').classList.toggle('open'); };

  if (!CANVAS_ID) {
    // 分镜台有独立的画布空间：只挑 kind=h3；一块都没有就自动建一块
    const project = queryValue('project') || '';
    try {
      const remembered = localStorage.getItem('h3.lastCanvas') || '';
      const data = await jsonFetch('/api/canvases?kind=h3');
      const list = Array.isArray(data.canvases) ? data.canvases : (Array.isArray(data) ? data : []);
      const pick = list.find(c => c && c.id === remembered)
        || list.slice().sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))[0];
      if (pick && pick.id) {
        location.replace(canvasUrl(pick.id, project));
        return;
      }
      const created = await jsonFetch('/api/canvases', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '画布', icon: 'clapperboard', kind: 'h3', project: project || undefined })
      });
      const nc = created && created.canvas;
      if (nc && nc.id) {
        location.replace(canvasUrl(nc.id, project));
        return;
      }
    } catch (e) { }
    $('#canvasTitle').value = '缺少画布参数';
    toast('请从画布管理页选择一个画布（?id=）', true);
    return;
  }
  try { localStorage.setItem('h3.lastCanvas', CANVAS_ID); } catch (e) { }

  /* 首帧之前把这些数据准备好：面板档位、默认模板、参考槽上限、图片工具清单。
   * 它们没有本地副本可退，拉不到就明确报错（而不是画出一个空下拉让人以为没模型）。
   *
   * 三个接口互不依赖（loadUiSpec 灌 ASPECTS/MAX_REF，syncImageTools 只填
   * IMAGE_MODELS，loadVideoTools 只填 H3_VIDEO_WORKFLOWS），所以并发发出：
   * 串行时用户要等前一个往返完全结束才开始下一个，实测这一串是打开画布时
   * 除画布 JSON 之外的全部等待。任一失败仍各自 toast，不因为并行而吞掉提示。 */
  await Promise.all([
    loadUiSpec().catch(e => toast('画布规格接口不可用：' + e.message, true)),
    syncImageTools()
      .then(ok => { if (!ok) toast('图片工具清单是空的：看 /api/canvas/resources/tools 的报错', true); })
      .catch(e => toast('取图片工具清单失败：' + e.message, true)),
    loadVideoTools()
  ]);

  try {
    const data = await jsonFetch('/api/canvases/' + encodeURIComponent(CANVAS_ID));
    const c = data.canvas || {};
    state.canvas = c;
    const deduped = dedupeNodeIds(Array.isArray(c.nodes) ? c.nodes : []);
    state.nodes = deduped.nodes;
    state.connections = Array.isArray(c.connections) ? c.connections : [];
    //旧画布：把 n.history 并进版本池、补最终版指针（只跑一次，随画布存盘）
    let migrated = deduped.dropped;   // 重复 ID 合并也要落盘，否则下次打开又冒出来
    if (deduped.dropped) toast(`画布里有 ${deduped.dropped} 个重复节点 ID，已合并`);
    state.nodes.forEach(n => {
      if (migrateNodeKinds(n)) migrated++;
      if (migrateImageVersions(n)) migrated++;
      if (migrateSegmentResults(n)) migrated++;
    });
    if (migrated) scheduleSave();   // 升级结果落盘，避免每次打开都重算
    /* 撤销栈种一份载入态基线：快照平时只在 scheduleSave 防抖后记「变更后」，
       不种基线的话打开画布后的第一个动作（删节点/删连线）没有前态可退，
       Ctrl+Z 只会说「已经退到最早一步」。 */
    undoStack.length = 0;
    redoStack.length = 0;
    undoPush();
    state.title = c.title || '未命名画布';
    state.baseUpdatedAt = Number(c.updated_at || 0);
    // 从旧版链接打开的画布，自动归入 分镜台（独立画布列表）
    if ((c.kind || 'classic') !== 'h3') {
      jsonFetch('/api/canvases/' + encodeURIComponent(CANVAS_ID) + '/meta', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'h3' })
      }).catch(() => { });
    }
    $('#canvasTitle').value = state.title;
    document.title = state.title || '分镜台';
    syncRoute();

    // 首次打开自动整理成紧凑布局
    const tidy = c.settings?.h3Tidy;
    /* 先定位再渲染：卡片缩略图的档位由 thumbTier() 按当前缩放决定，
       render 排在 fitView 后面，首屏那张 475 素材的画布才会直接发 96 档，
       而不是先按 s=1 生成 640/420 再让补丁层去改（改属性赶不上已发出的请求）。 */
    if (!tidy && state.nodes.length) { tidyLayout({ quiet: true }); }
    else { fitView({ quiet: true }); render(); }
    resumePendingTasks();
    resumeVosr2Pending();
    landFromAppPage();
  } catch (err) {
    /* 画布 JSON 没拿到：顶栏必须给结论，不能留在「载入中…」让人以为还在转。
     * 这里的 err 现在包含超时（见 jsonFetch），所以「服务半死」也有机会走到这。 */
    showBootFailure(err);
  }
}

/* 载入失败的可见态：顶栏写结果 + 点击整页重试。
 * 不做自动重试——服务半死时自动重试只会刷一串失败，用户反而看不出该修什么。 */
function showBootFailure(err) {
  const meta = $('#canvasMeta');
  const title = $('#canvasTitle');
  const save = $('#saveState');
  const msg = (err && err.message) ? String(err.message) : String(err || '未知错误');
  if (title) title.value = '画布载入失败';
  if (save) save.textContent = '';
  if (meta) {
    meta.textContent = '载入失败 · 点击重试';
    meta.style.cursor = 'pointer';
    meta.title = msg;
    meta.onclick = () => location.reload();
  }
  toast('画布载入失败：' + msg, true);
}

/* 应用页「去画布使用」深链（/h3/<id>?model=<model_id>）的落点引导：
   具体的「新建节点并绑定 / 选中已有节点」逻辑在 canvas-model-menu.js（它持有
   模型目录缓存）；这里只在画布数据就绪后调一次入口，时序稳、不发第二个请求。 */
function landFromAppPage() {
  const modelId = queryValue('model');
  if (!modelId) return;
  try { history.replaceState(null, '', location.pathname); } catch (e) { }
  /* 落点引导是异步链（模型目录 → 新建节点），出问题只会静默不落点；
     留一条最小轨迹，排障时 __landTrace 一看就知道卡在哪步 */
  window.__landTrace = ['canvas:' + modelId, '__cmmLand=' + (typeof window.__cmmLand)];
  try {
    if (window.__cmmLand) window.__cmmLand(String(modelId));
    else {
      /* 补丁层是 defer 脚本，画布 boot 的 await 可能先恢复：先挂起，
         等它的 boot 来取（谁先就绪都不漏落点） */
      window.__pendingLand = String(modelId);
      window.__landTrace.push('pending');
    }
  } catch (err) {
    window.__landTrace.push('threw:' + (err && err.message || err));
    toast('落点引导失败：' + (err && err.message || err), true);
  }
}

window.addEventListener('resize', () => { invalidateBoardRect(); placePanel(); });
window.addEventListener('beforeunload', () => { if (state.dirty) saveNow(); });

/* 排障 / 自动化测试钩子 */
window.__h3 = {
  state, nodeById, promptOf, promptTextOf, setPromptText, setPromptOf,
  /* 时长记忆（唯一一份键在 00-core）：补丁层 / 模型菜单读写同一份 */
  lastDuration: rememberedDuration, rememberDuration,
  /* 渠道口径只此一份：canvas-exec-source 的 fetch 注入要用同一个函数，
     否则「节点 any + 画布选了渠道」在生成链和工具链会各走各的 */
  channelOf,
  updatePromptFoot, scheduleSave, promptImageThumbs, serializePromptNode,
  // 节点 vs 素材：追加组件（dock/agent/资产桥）用统一判定，别各猜各的
  nodeKindOf, isAssetNode,
  // 图片版本池：排障/自动化测试要看「哪几版、哪一版是最终版」
  imageVersions, finalImageUrl, setFinalImage,
  // 素材派生任务：dock「派生任务」调 VOSR2 放大（结果落新节点 + 自动连线）。
  // submit/finish 拆给 agent 通道（media.upscale）：提交回 task_id，收尾在页面后台。
  runVosr2, submitVosr2, finishVosr2,
  // 手动入库：补丁层（图片右键菜单 / dock「存资产」）复用同一条 capture 通道
  saveNodeToAssets,
  // 重命名 / 分类：图片节点的右键菜单被补丁层接管，那条入口要能回到同一个弹窗
  openNodeMetaDialog,
  // 复制节点：图片节点右键菜单被补丁层接管，上游 Ctrl+C /「复制节点」到不了那儿；
  // 菜单里补的那条复用这同一份实现（含上游素材、写 localStorage + 服务端）
  copyNode,
  // 视图/连线：自动化验收要把镜头对准某个节点看流光
  fitTo, focusNode, applyView, renderWires,
  /* 缩放边界（唯一一份）：小地图等补丁层要按同一范围夹取，不再各自抄 0.1/2.4 ——
     抄一份就会出现「适配视图能缩到 2.8%，小地图双击全览却只到 10%」 */
  viewLimits: () => ({ min: VIEW_MIN_S, max: VIEW_MAX_S }),
  // 应用页「去画布使用」落点引导：无生成节点时一键新建并绑定模型
  //（绑定后要立刻重绘，否则卡片上的模型徽标要等下一次 render 才出现）
  addImageGenNodeAt, addVideoNodeAt, addVoiceNodeAt, boardCenter, render,
  // 长视频节点：补丁层与 UI 冒烟要用（建节点走这一份，不自己拼对象）
  addLongformNodeAt,
  /* 「不给模型键」的两条建节点入口也导出去：工具栏 / 双击菜单走的就是它们，
     验收要断言「建出来的节点落在目录默认上」，而不是按 key 建一个再回头查。
     （2026-12-01：这两条路以前写死 krea2，测试只覆盖了带 key 的 addImageGenNodeAt） */
  addImageGenNode, addImageEditNode,
  // 新节点落点避让（唯一一份）：补丁层自己建节点（拖入文件）也走它，别再抄碰撞逻辑
  freeSpotAt,
  // 图片工具：清单以目录为准（imageModels 就是被替换过的那一份），
  // 执行靠服务端 compose 组装 —— 补丁层/测试要能直接看当前清单。
  // pickImageModel 也导出去：排障时要能直接验证「未知 id 返回 missing 而不是换一个」
  imageModels: IMAGE_MODELS, imageModelOf, pickImageModel, needsSourceOf,
  defaultImageModel, defaultEditImageModel,
  syncImageTools, applyImageTools, buildImageBody,
  // 卡片空态文案读服务端算出的模式/冲突（__nodeStd），不按模型再猜一遍
  resolvedOf, imageEmptyHint,
  // 面板形态数据与默认工具：dock / 资产桥 / 补丁层都读这一份，不再各存一份模板名
  uiSpec: () => UI_SPEC, loadUiSpec, applyUiSpec,
  defaults: () => ({ video: VIDEO_TPL, audio: VOICE_TPL }),
  noteDefault,
  limits: () => ({ fps: H3_FPS, duration: DURATION_UI,
                   refs: { images: MAX_REF_IMAGE, videos: MAX_REF_VIDEO, audios: MAX_REF_AUDIO },
                   seedMax: { video: VIDEO_SEED_MAX, audio: VOICE_SEED_MAX } }),
  videoTools: () => H3_VIDEO_WORKFLOWS, loadVideoTools,
  aspects: () => ({ list: ASPECTS, image: IMAGE_ASPECTS, label: ASPECT_LABEL, icon: ASPECT_ICON,
                    megapixels: MP_OPTIONS, longEdges: IMG_OPTIONS, counts: IMG_COUNTS }),
  // dock 要给超档的清晰度角标算真实 WxH，尺寸换算只留这一份
  imgDims,
  // 自定义节点运行时（canvas-custom-node.js）复用同一条提交/回写通道：
  // 拿上游素材、传 ComfyUI、等任务、取产物、写运行态，都只有一份实现
  waitTask, pickOutputs, uploadToComfy, setRunning, upstreamMedia, nodeTitle,
  openPanel, closePanel, renderPanel,
  /* 生成入口：补丁层「用这一版的种子重跑」把 panelId 指到节点后调它 */
  runCurrent,
  // 引用计数：dock 的字数后面要跟着「· 引用 N 处」，别再各写一份正则
  refCount: mixedRefCount,
  // dock 的提示词是 textarea（塞不进 chip）：它要自己画「引用预览条」，
  // 分词 / 开关状态都从这里取，别在 canvas-node-dock.js 里再抄一份正则
  promptTokens, refConvertOn, setRefConvert, promptRefUrls,
  // 提交前的旧引用改写也要能单独验：类型判断与界面同一份（Mixed → Picture/Audio）
  promptRefNormalize, promptForEngine,
  // 补丁层（独立 IIFE）拿不到这里的 toast，统一从这里转
  toast,
  /* 刚提交的任务号（节点 → taskId，存在 localStorage 的那一份）：
     实时桥的 node_generate 把 task_id 回给 MCP，外部 agent 才能用
     generation_status{task_id} 精确跟这一条，而不是翻全量任务猜。 */
  pendingTaskOf: (nodeId) => {
    const p = loadPending();
    return String((p && p[String(nodeId)] && p[String(nodeId)].taskId) || '');
  },
  /* 复制粘贴接续运行中任务（canvas-clip-deps.js；AGENTS §7.1 第 16 处）：
     读原节点的待接记录 / 把任务号写到副本名下 / 只接回指定的那一条。 */
  pendingOf: (nodeId) => {
    const p = loadPending();
    return (p && p[String(nodeId)]) || null;
  },
  addPending, clearPending, resumePendingTasks
};

/* 清单在 boot() 里加载（首帧之前），这里不再抢跑一份：两处并发拉同一份清单
 * 只会让「谁先到谁生效」变得不可预测。 */
boot();
})();
