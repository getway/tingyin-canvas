/* 画布管理（分镜台专用） */
(() => {
'use strict';

const $ = s => document.querySelector(s);
const esc = s => window.TingyinDOM.esc(s);
const KIND = 'h3';
/* 「未分组」在 activeProject 里的哨兵值：它不是真实项目名，只用来把缺省分组
   当成一个文件夹入口（顶层给它一张卡，点进去看里面画布）。 */
const UNGROUPED_KEY = '__ungrouped__';

const state = {
  canvases: [],
  /* 读不出 JSON 的画布文件（后端 /api/canvases 的 corrupt 字段）：列表里看不到它们，
     但文件还在 data/canvases 里，界面上要说明并给一条「从备份修复」的入口。 */
  corrupt: [],
  activeProject: '',
  search: '',
  trash: [],
  customProjects: [],
  /* 卡片库视图口径：view=all/canvas/folder（文件夹=按项目分组），
     sort=排序字段，layout=grid/list。纯展示偏好，不写进画布数据。 */
  view: 'all',
  sort: 'updated',
  layout: 'grid',
  /* 三态：loaded=false 是「还在读」（不许先画「还没有画布」/0 台），
     loadError 非空是「读失败」（错误态 + 重试，不许装空）。
     只有 loaded 且无错且列表真空，才是真空状态。 */
  loaded: false,
  loadError: '',
};

/* 文件夹管理键（重命名 / 删除）的小图标：项目即文件夹，入口现在挂在文件夹标题上。 */
const ICON_EDIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/></svg>';
const ICON_DEL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>';

/* 画布卡操作条改成图标键（2026-12-26）：6 枚文字键合计 286px，列宽最小 262px 的网格里
   会超出卡片左缘，被 .card 的 overflow:hidden 裁掉「打开」；置顶态「取消置顶」更宽。
   图标键定宽 28px 与文件夹卡的管理键同一口径，文案只留给移动端底栏与 title / aria-label。 */
const ICON_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M13 5h6v6"/><path d="M19 5l-8 8"/><path d="M17 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h4"/></svg>';
const ICON_COVER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="14" rx="2.4"/><circle cx="8.5" cy="10" r="1.3"/><path d="M3.5 16.5l4.5-4 3.5 2.6 3.5-3.8 5.5 5.2"/></svg>';
const ICON_MOVE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const ICON_PIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 4h6l-1 5 3 3H7l3-3z"/><path d="M12 12v8"/></svg>';
const ICON_COPY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';

/* 渐变封面调色板：无缩略图时按画布 id 稳定取一套，仿参考作品库的彩色封面。
   纯装饰配色，不参与任何业务判定；深浅主题都可读。 */
const GRADIENTS = [
  'linear-gradient(135deg,#7c5cff,#ff8a5c)',
  'linear-gradient(135deg,#a855f7,#ec4899)',
  'linear-gradient(135deg,#3b82f6,#06b6d4)',
  'linear-gradient(135deg,#f59e0b,#ef4444)',
  'linear-gradient(135deg,#10b981,#3b82f6)',
  'linear-gradient(135deg,#8b5cf6,#22d3ee)',
];
function gradientFor(id) {
  const s = String(id || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return GRADIENTS[Math.abs(h) % GRADIENTS.length];
}
/* 卡片描述：画布数据没有 description 字段，用真实统计拼一句，不编造内容。 */
function describeCanvas(c) {
  const shots = Number(c.shots || 0);
  const nodes = Number(c.node_count || 0);
  if (!shots && !nodes) return '空白画布 · 双击进入分镜台';
  return `${shots} 段镜头 · ${nodes} 个节点${c.project ? ' · ' + projectLabel(c.project) : ''}`;
}

/* 轻提示只有一份实现（lib/dom.js 队列叠加 + aria-live），这里一行转发 */
function toast(msg, bad, opts) { return window.TingyinDOM.toast(msg, bad, opts); }

async function api(url, opt = {}) { return window.TingyinAPI.getDetail(url, opt); }

function timeAgo(ms) {
  const diff = Date.now() - Number(ms || 0);
  if (!ms) return '—';
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
  if (diff < 30 * 86400e3) return Math.floor(diff / 86400e3) + ' 天前';
  return new Date(Number(ms)).toLocaleDateString('zh-CN');
}

function thumb(url, w = 480) {
  if (!url) return '';
  if (/^\/assets\//.test(url)) return `/api/media-preview?url=${encodeURIComponent(url)}&w=${w}`;
  return url;
}

function loadCustomProjects() {
  try { state.customProjects = JSON.parse(localStorage.getItem('storyboard.projects') || '[]'); }
  catch (e) { state.customProjects = []; }
}

function saveCustomProjects() {
  try { localStorage.setItem('storyboard.projects', JSON.stringify(state.customProjects)); } catch (e) { }
}

/* 项目改名：localStorage 里的项目名 + 该项目每台画布的 project 字段一起改。
   项目没有独立存储，名字就活在这两处，只改一处会「侧栏改名了、卡片还是旧名」。 */
async function renameProject(oldName) {
  const cleanOld = String(oldName || '').trim();
  if (!cleanOld) return;
  const newName = window.sitePrompt
    ? await window.sitePrompt({
      title: '重命名文件夹', label: '新文件夹名称', value: projectLabel(cleanOld),
      note: '该文件夹下的画布会一起改到新名字。', okText: '保存'
    })
    : prompt('新文件夹名称', cleanOld);
  if (newName === null) return;
  if (!String(newName || '').trim()) {
    toast(`文件夹名称不能为空，已保留原名「${projectLabel(cleanOld)}」`, true); return;
  }
  const cleanNew = String(newName).trim();
  if (cleanNew === cleanOld) return;
  if (state.customProjects.includes(cleanNew)) {
    toast('已存在同名文件夹，换个名字', true); return;
  }
  const targets = state.canvases.filter(c => (c.project || '') === cleanOld);
  try {
    for (const c of targets) {
      await api(`/api/canvases/${encodeURIComponent(c.id)}/meta`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: cleanNew }),
      });
    }
    const idx = state.customProjects.indexOf(cleanOld);
    if (idx >= 0) state.customProjects[idx] = cleanNew;
    else if (!state.customProjects.includes(cleanNew)) state.customProjects.push(cleanNew);
    saveCustomProjects();
    if (state.activeProject === cleanOld) state.activeProject = cleanNew;
    toast(`已重命名「${projectLabel(cleanOld)}」→「${projectLabel(cleanNew)}」，${targets.length} 台画布已更新`);
    await load();
  } catch (err) { toast('重命名失败：' + err.message, true); }
}

/* 删除项目：不删画布——把它们移回「未分组」，localStorage 里移除该项目名。 */
async function deleteProject(name) {
  const clean = String(name || '').trim();
  if (!clean) return;
  const targets = state.canvases.filter(c => (c.project || '') === clean);
  const ok = window.siteConfirm
    ? await window.siteConfirm({
      title: '删除文件夹',
      message: `删除文件夹「${projectLabel(clean)}」？`,
      note: `文件夹里 ${targets.length} 台画布不会被删除，只会移回「未分组」。`,
      okText: '删除文件夹', danger: true
    })
    : confirm(`删除文件夹「${clean}」？画布会移回未分组，不会被删除。`);
  if (!ok) return;
  try {
    for (const c of targets) {
      await api(`/api/canvases/${encodeURIComponent(c.id)}/meta`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: '' }),
      });
    }
    state.customProjects = state.customProjects.filter(p => p !== clean);
    saveCustomProjects();
    if (state.activeProject === clean) state.activeProject = '';
    toast(`已删除文件夹「${projectLabel(clean)}」，${targets.length} 台画布移回未分组`);
    await load();
  } catch (err) { toast('删除失败：' + err.message, true); }
}

/* 把单台画布改到另一个项目（或「未分组」）：siteChoose 列出现有项目，
   末尾补一条「未分组」和一条「＋ 新建项目」。 */
async function moveCanvas(canvas) {
  const names = projectNames();
  const items = names.map(n => ({ label: projectLabel(n), meta: n === (canvas.project || '') ? '当前' : '' }));
  items.push({ label: '未分组', meta: '移出所有文件夹' });
  items.push({ label: '＋ 新建文件夹…', meta: '输入一个新文件夹名并移入' });
  const picked = window.siteChoose
    ? await window.siteChoose({ title: '移到文件夹', message: `「${canvas.title || '未命名画布'}」移到哪个文件夹？`, items })
    : null;
  if (picked === null) return;
  let target;
  if (picked === names.length) {
    const typed = window.sitePrompt
      ? await window.sitePrompt({ title: '新建文件夹', label: '文件夹名称', placeholder: '例如：普法剧第二季', okText: '创建并移入' })
      : prompt('新文件夹名称');
    if (typed === null || !String(typed || '').trim()) return;
    target = String(typed).trim();
    if (!state.customProjects.includes(target)) { state.customProjects.push(target); saveCustomProjects(); }
  } else if (picked === names.length + 1) {
    target = '';
  } else {
    target = names[picked];
  }
  if (target === (canvas.project || '')) return;
  try {
    await api(`/api/canvases/${encodeURIComponent(canvas.id)}/meta`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: target }),
    });
    toast(target ? `已移到「${projectLabel(target)}」` : '已移回未分组');
    await load();
  } catch (err) { toast('移动失败：' + err.message, true); }
}

/* 加载三态：失败不抛给调用方（各动作的 catch 会重复弹 toast），
   而是落进 state.loadError 由 renderGrid 画错误态 + 重试；
   已有旧数据时保留旧列表只挂错误条，不把好数据洗成空。
   序号防竞态：慢的旧请求回来不许覆盖新一轮结果。 */
let loadSeq = 0;
async function load() {
  const seq = ++loadSeq;
  try {
    const data = await api(`/api/canvases?kind=${KIND}`);
    if (seq !== loadSeq) return false;
    state.canvases = Array.isArray(data.canvases) ? data.canvases : [];
    state.corrupt = Array.isArray(data.corrupt) ? data.corrupt : [];
    state.loaded = true;
    state.loadError = '';
  } catch (err) {
    if (seq !== loadSeq) return false;
    state.loaded = true;
    state.loadError = err.message || '读取失败';
    if (state.canvases.length || state.customProjects.length) {
      toast('画布列表刷新失败：' + state.loadError, true);
    }
    renderSide();
    renderGrid();
    renderLoadError();
    return false;
  }
  try {
    const trash = await api(`/api/canvases/trash?kind=${KIND}`);
    if (seq !== loadSeq) return false;
    state.trash = Array.isArray(trash.canvases) ? trash.canvases : [];
    $('#trashCount').textContent = state.trash.length;
  } catch (err) {
    /* 回收站读不到只影响它自己的计数：显「—」，不冒充 0 */
    if (seq === loadSeq) $('#trashCount').textContent = '—';
  }
  renderSide();
  renderGrid();
  renderCorrupt();
  renderLoadError();
  return true;
}

/* 错误条：有旧数据时列表照常看，条上说明这次刷新没读到 + 重试；
   没数据时 renderGrid 的空状态区本身就是错误态，这里不重复挂。 */
function renderLoadError() {
  let bar = $('#loadErrorBar');
  const show = !!state.loadError && state.canvases.length > 0;
  if (!show) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'loadErrorBar';
    bar.className = 'ux-error-bar';
    bar.setAttribute('role', 'alert');
    const content = $('.content');
    content.insertBefore(bar, content.firstChild);
  }
  bar.innerHTML = `<span>画布列表刷新失败（${esc(state.loadError)}），下面是上次读到的数据。</span>`
    + '<button class="btn ghost" data-load-retry>重试</button>';
  bar.querySelector('[data-load-retry]').onclick = () => { load(); };
}

/* 坏掉的画布文件：说明一句 + 每台一个「从备份修复」。修复走
   POST /api/canvases/<id>/repair（只对读不出 JSON 的文件动手，好的画布后端会 409）。 */
function renderCorrupt() {
  let bar = $('#corruptBar');
  if (!state.corrupt.length) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'corruptBar';
    bar.className = 'corrupt-bar';
    const content = $('.content');
    content.insertBefore(bar, content.firstChild);
  }
  const tip = `有 ${state.corrupt.length} 台画布的文件已损坏，列表里看不到它们`
    + '（文件还在 data/canvases，修复前不会动它）。';
  bar.innerHTML = `<span>${esc(tip)}</span>` + state.corrupt.map(row =>
    `<button class="btn ghost" data-repair="${esc(row.id)}">从备份修复 ${esc(String(row.id).slice(0, 8))}</button>`
  ).join('');
  bar.querySelectorAll('[data-repair]').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/api/canvases/${encodeURIComponent(btn.dataset.repair)}/repair`, { method: 'POST' });
        toast('已从备份恢复');
        await load();
      } catch (err) {
        toast('修复失败：' + err.message, true);
        btn.disabled = false;
      }
    };
  });
}

/* 坏掉的画布文件：说明一句 + 每台一个「从备份修复」。修复走
   POST /api/canvases/<id>/repair（只对读不出 JSON 的文件动手，好的画布后端会 409）。 */
function renderCorrupt() {
  let bar = $('#corruptBar');
  if (!state.corrupt.length) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'corruptBar';
    bar.className = 'corrupt-bar';
    const content = $('.content');
    content.insertBefore(bar, content.firstChild);
  }
  const tip = `有 ${state.corrupt.length} 台画布的文件已损坏，列表里看不到它们`
    + '（文件还在 data/canvases，修复前不会动它）。';
  bar.innerHTML = `<span>${esc(tip)}</span>` + state.corrupt.map(row =>
    `<button class="btn ghost" data-repair="${esc(row.id)}">从备份修复 ${esc(String(row.id).slice(0, 8))}</button>`
  ).join('');
  bar.querySelectorAll('[data-repair]').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/api/canvases/${encodeURIComponent(btn.dataset.repair)}/repair`, { method: 'POST' });
        toast('已从备份恢复');
        await load();
      } catch (err) {
        toast('修复失败：' + err.message, true);
        btn.disabled = false;
      }
    };
  });
}

function projectNames() {
  const names = new Set(state.customProjects);
  state.canvases.forEach(c => { if (c.project) names.add(c.project); });
  return [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

/* 旧工程用 24~32 位十六进制串当项目 id：显示成短名，避免侧边栏被撑爆 */
function projectLabel(name) {
  if (/^[0-9a-f]{24,}$/i.test(name)) return '文件夹 ' + name.slice(0, 8);
  return name;
}

function renderSide() {
  /* 项目即文件夹：侧栏不再渲染项目树，只更新标题并把「文件夹」筛选状态同步到主区工具条。
     导出组件仍靠这个事件重新注入按钮，事件必须照旧派发。 */
  const tools = $('#folderTools');
  if (tools) tools.hidden = state.view !== 'folder';
  const clear = $('#clearFolderBtn');
  if (clear) clear.hidden = !state.activeProject;
  $('#boardTitle').textContent = state.activeProject === UNGROUPED_KEY
    ? '未分组'
    : state.activeProject
      ? projectLabel(state.activeProject)
      : (state.view === 'folder' ? '全部文件夹' : '全部画布');
  document.dispatchEvent(new CustomEvent('canvaslist:render'));
}

/* 让三个 tab 的高亮跟着 state.view 走（点文件夹标题进筛选时也会切到 folder 视图）。 */
function syncViewTabs() {
  const tabs = $('#libTabs');
  if (!tabs) return;
  tabs.querySelectorAll('[data-view]').forEach(b => {
    const on = b.dataset.view === state.view;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

/* 排序：置顶恒定在最前；其余按所选字段。纯展示，不改 state.canvases 本身。 */
function sortCanvases(list) {
  const key = state.sort;
  return list.slice().sort((a, b) => {
    if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
    if (key === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN');
    if (key === 'nodes') return (Number(b.node_count) || 0) - (Number(a.node_count) || 0);
    if (key === 'created') return (Number(b.created_at) || 0) - (Number(a.created_at) || 0);
    return (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0);
  });
}

function visibleCanvases() {
  const q = state.search.trim().toLowerCase();
  const list = state.canvases.filter(c => {
    /* 未分组哨兵：只留 project 为空的画布；真实文件夹按名字精确匹配 */
    if (state.activeProject === UNGROUPED_KEY) {
      if (c.project) return false;
    } else if (state.activeProject && (c.project || '') !== state.activeProject) return false;
    if (q && !String(c.title || '').toLowerCase().includes(q)) return false;
    return true;
  });
  return sortCanvases(list);
}

/* 分组视图：按项目把画布归堆（参考图「文件夹」卡片）。未分组单列一组。
   返回 [{name, canvases}]，顺序沿用排序后的画布列表。 */
function groupedCanvases(list) {
  const groups = new Map();
  list.forEach(c => {
    const name = c.project || '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(c);
  });
  return [...groups.entries()].map(([name, canvases]) => ({ name, canvases }));
}

/* 文件夹视图顶层用的分组：比 groupedCanvases 多两件事——
   ① 新建了还没放画布的空文件夹（只活在 localStorage customProjects 里）也要出卡；
   ② 搜索同时认文件夹名：命中文件夹名就保留整夹，否则只留有画布标题命中的夹。
   未分组恒排最后，且空着就不摆（它不是用户建的文件夹）。 */
function folderGroupsForHome() {
  const q = state.search.trim().toLowerCase();
  const byName = new Map();
  sortCanvases(state.canvases).forEach(c => {
    const name = c.project || '';
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(c);
  });
  state.customProjects.forEach(name => {
    if (name && !byName.has(name)) byName.set(name, []);
  });
  let groups = [...byName.entries()].map(([name, canvases]) => ({ name, canvases }));
  if (q) {
    groups = groups.filter(g => {
      if (projectLabel(g.name).toLowerCase().includes(q)) return true;
      if (!g.name && '未分组'.includes(q)) return true;
      return g.canvases.some(c => String(c.title || '').toLowerCase().includes(q));
    });
  }
  groups = groups.filter(g => g.name || g.canvases.length);
  /* 未分组排最后（现代 sort 稳定，其余保持画布排序顺序） */
  groups.sort((a, b) => (a.name ? 0 : 1) - (b.name ? 0 : 1));
  return groups;
}

/* 单张卡片：保留 transfer 脚本依赖的 .card[data-id]/.card-cover/.card-title 与
   全部 data-* 动作钩子，只重做视觉——彩色封面占位 + 描述行 + 编辑时间。 */
function cardHtml(c) {
  const cover = thumb(c.cover, 520);
  const pos = coverPositionStyle(c.cover_position);
  const grad = gradientFor(c.id);
  const coverInner = cover
    ? `<img src="${esc(cover)}" alt="" loading="lazy" style="${pos}" onerror="this.remove()">`
    : `<div class="card-grad" style="background:${grad}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="5" width="18" height="14" rx="2.4"/><path d="M3 15l5-4 4 3 4-5 5 4"/></svg></div>`;
  return `<article class="card" data-id="${esc(c.id)}">
    <div class="card-cover" data-open="${esc(c.id)}">
      ${coverInner}
      <div class="cover-badge">${c.shots || 0} 段 · ${c.node_count || 0} 节点</div>
    </div>
    <div class="card-body">
      <div class="card-title" data-rename="${esc(c.id)}" title="双击重命名">${c.pinned ? '<span class="pin">★ </span>' : ''}${esc(c.title || '未命名画布')}</div>
      <div class="card-desc">${esc(describeCanvas(c))}</div>
      <div class="card-meta">
        <span>编辑于 ${timeAgo(c.updated_at)}</span>
        <div class="spacer" style="flex:1"></div>
        <div class="card-actions">
          <button class="btn" data-open="${esc(c.id)}" title="打开" aria-label="打开">${ICON_OPEN}<span class="act-t">打开</span></button>
          <button class="btn" data-setcover="${esc(c.id)}" title="自选封面图" aria-label="自选封面图">${ICON_COVER}<span class="act-t">封面</span></button>
          <button class="btn" data-move="${esc(c.id)}" title="移到文件夹" aria-label="移到文件夹">${ICON_MOVE}<span class="act-t">移动</span></button>
          <button class="btn${c.pinned ? ' on' : ''}" data-pin="${esc(c.id)}" title="${c.pinned ? '取消置顶' : '置顶'}" aria-label="${c.pinned ? '取消置顶' : '置顶'}">${ICON_PIN}<span class="act-t">${c.pinned ? '取消置顶' : '置顶'}</span></button>
          <button class="btn" data-dup="${esc(c.id)}" title="复制画布" aria-label="复制画布">${ICON_COPY}<span class="act-t">复制</span></button>
          <button class="btn danger" data-del="${esc(c.id)}" title="删除画布" aria-label="删除画布">${ICON_DEL}<span class="act-t">删除</span></button>
        </div>
      </div>
    </div>
  </article>`;
}

function newCardHtml() {
  return `<button class="card card-new" id="gridCreate" title="新建一块画布">
    <span class="card-new-plus"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 5v14M5 12h14"/></svg></span>
    <span>新建画布</span>
  </button>`;
}

/* 文件夹卡片：顶层只列文件夹本身，一张卡=一个文件夹。
   封面取该文件夹里第一台有封面的画布，没有就用文件夹图标。
   重命名 / 删除键常驻（不靠 hover），点卡片本体进入筛选、点管理键不误触发。 */
function folderCardHtml(g) {
  const ungrouped = !g.name;
  const label = ungrouped ? '未分组' : projectLabel(g.name);
  const openKey = ungrouped ? UNGROUPED_KEY : g.name;
  const withCover = g.canvases.find(c => c.cover);
  const cover = withCover ? thumb(withCover.cover, 520) : '';
  const coverInner = cover
    ? `<img src="${esc(cover)}" alt="" loading="lazy" onerror="this.remove()">`
    : `<div class="folder-card-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg></div>`;
  const mgmt = ungrouped ? '' : `<span class="folder-mgmt">
    <button class="folder-mgmt-btn" data-folder-rename="${esc(g.name)}" title="重命名文件夹" aria-label="重命名文件夹「${esc(label)}」">${ICON_EDIT}</button>
    <button class="folder-mgmt-btn" data-folder-del="${esc(g.name)}" title="删除文件夹（画布移回未分组）" aria-label="删除文件夹「${esc(label)}」（画布移回未分组）">${ICON_DEL}</button>
  </span>`;
  const latest = g.canvases.reduce((m, c) => Math.max(m, Number(c.updated_at) || 0), 0);
  const meta = !g.canvases.length ? '空文件夹 · 点击进入' : `${g.canvases.length} 台画布 · 编辑于 ${timeAgo(latest)}`;
  return `<article class="folder-card" data-folder-open="${esc(openKey)}" title="进入「${esc(label)}」">
    <div class="folder-card-cover">${coverInner}<span class="folder-card-count">${g.canvases.length} 台</span></div>
    <div class="folder-card-body">
      <div class="folder-card-name"><b>${esc(label)}</b>${mgmt}</div>
      <div class="folder-card-meta">${esc(meta)}</div>
    </div>
  </article>`;
}

function renderGrid() {
  /* state.search 是唯一真相：框里出现的任何不是它写进去的字（浏览器还原、宿主壳
     补写、输入法残留）都在这里被抹掉，不至于「默认就在搜上一次的词」。 */
  const q = $('#searchInput');
  if (q && q.value !== state.search) q.value = state.search;
  const list = visibleCanvases();
  /* 文件夹视图分两层：
     顶层（未选中文件夹）只列文件夹本身——一张卡=一个文件夹，不铺里面的画布、
     也不摆「新建画布」卡（用户 2026-12-11「只显示文件夹，不要显示多余的」）；
     点进某个文件夹后才显示该文件夹的画布卡。 */
  const atFolderHome = state.view === 'folder' && !state.activeProject;
  const folders = atFolderHome ? folderGroupsForHome() : [];
  const grid = $('#grid');
  /* 文件夹卡的列表形态由 .as-folder.as-list 自己接管，所以 as-list 两种视图都生效。 */
  grid.className = 'grid' + (state.layout === 'list' ? ' as-list' : '') + (atFolderHome ? ' as-folder' : '');
  const empty = $('#emptyState');
  const emptyBtn = $('#emptyCreate');

  /* 还在读：计数与空状态都不许抢跑成「0 台 / 还没有画布」 */
  if (!state.loaded) {
    $('#boardCount').textContent = '正在读取…';
    empty.hidden = true;
    grid.innerHTML = '<div class="ux-loading" role="status">正在读取画布…</div>';
    return;
  }

  const shown = atFolderHome ? folders.length : list.length;
  /* 读失败且手里没数据：计数显「—」，空状态区变错误态带重试，
     不许装成真空（用户会以为画布全没了）。有旧数据走错误条。 */
  const failedEmpty = !!state.loadError && shown === 0;
  $('#boardCount').textContent = failedEmpty ? '—'
    : atFolderHome ? `${folders.length} 个文件夹` : `${list.length} 台`;

  /* 搜索无结果 ≠ 还没有画布：带上搜索词 + 清除按钮，
     否则用户搜错字会被告知「还没有画布」以为数据丢了。 */
  const query = state.search.trim();
  const searching = !!query && shown === 0 && !failedEmpty;

  empty.hidden = shown > 0;
  if (failedEmpty) {
    empty.querySelector('b').textContent = '画布列表没读出来';
    empty.querySelector('small').textContent = state.loadError + '。画布数据还在，先重试一次。';
    emptyBtn.textContent = '重试';
    emptyBtn.onclick = () => { load(); };
  } else if (searching) {
    empty.querySelector('b').textContent = `没有找到「${query}」`;
    empty.querySelector('small').textContent = atFolderHome
      ? '没有文件夹或画布标题匹配这个词，换个词或清除搜索'
      : '没有画布标题匹配这个词，换个词或清除搜索';
    emptyBtn.textContent = '清除搜索';
    emptyBtn.onclick = () => {
      state.search = '';
      const input = $('#searchInput');
      if (input) { input.value = ''; input.focus(); }
      renderGrid();
    };
  } else {
    /* 空状态口径跟着视图：文件夹顶层空的是「文件夹」，说「还没有画布」会误导。 */
    empty.querySelector('b').textContent = atFolderHome ? '还没有文件夹' : '还没有画布';
    empty.querySelector('small').textContent = atFolderHome
      ? '点上方「新建文件夹」，把画布分组'
      : '新建一块画布，或从旧工程导入';
    emptyBtn.textContent = atFolderHome ? '新建文件夹' : '新建画布';
    emptyBtn.onclick = atFolderHome ? () => $('#newFolderBtn').click() : createCanvas;
  }

  let html = '';
  if (atFolderHome) {
    html = folders.map(folderCardHtml).join('');
  } else if (shown > 0) {
    html = newCardHtml() + list.map(cardHtml).join('');
  }
  /* shown===0 时空状态区已经给了唯一入口，不再叠一张「新建画布」卡 */
  grid.innerHTML = html;

  const create = $('#gridCreate');
  if (create) create.onclick = createCanvas;
  grid.querySelectorAll('.folder-card[data-folder-open]').forEach(el => {
    el.onclick = e => {
      /* 管理键自己处理，别让点重命名 / 删除也触发筛选 */
      if (e.target.closest('.folder-mgmt')) return;
      state.activeProject = el.dataset.folderOpen;
      if (state.view !== 'folder') state.view = 'folder';
      syncViewTabs();
      renderSide(); renderGrid();
    };
  });
  grid.querySelectorAll('[data-folder-rename]').forEach(btn => {
    btn.onclick = e => { e.stopPropagation(); renameProject(btn.dataset.folderRename); };
  });
  grid.querySelectorAll('[data-folder-del]').forEach(btn => {
    btn.onclick = e => { e.stopPropagation(); deleteProject(btn.dataset.folderDel); };
  });
  grid.querySelectorAll('[data-open]').forEach(el => {
    el.onclick = () => { location.href = `/h3/${encodeURIComponent(el.dataset.open)}`; };
  });
  grid.querySelectorAll('[data-setcover]').forEach(el => {
    el.onclick = e => {
      e.stopPropagation();
      const canvas = state.canvases.find(item => item.id === el.dataset.setcover);
      if (canvas) openCoverDialog(canvas);
    };
  });
  grid.querySelectorAll('[data-move]').forEach(el => {
    el.onclick = e => {
      e.stopPropagation();
      const canvas = state.canvases.find(item => item.id === el.dataset.move);
      if (canvas) moveCanvas(canvas);
    };
  });
  grid.querySelectorAll('[data-dup]').forEach(el => {
    el.onclick = async () => {
      try {
        const data = await api(`/api/canvases/${encodeURIComponent(el.dataset.dup)}/duplicate`, { method: 'POST' });
        toast('已复制画布');
        await load();
        if (data.canvas) location.href = `/h3/${data.canvas.id}`;
      } catch (err) { toast('复制失败：' + err.message, true); }
    };
  });
  grid.querySelectorAll('[data-del]').forEach(el => {
    el.onclick = async () => {
      const canvas = state.canvases.find(item => item.id === el.dataset.del);
      const name = (canvas && canvas.title) || '未命名画布';
      const ok = window.siteConfirm
        ? await window.siteConfirm({
          title: '移入回收站',
          message: `把画布「${name}」移入回收站？`,
          note: '画布里的素材不会被删除，之后能在回收站恢复。',
          okText: '移入回收站'
        })
        : confirm(`把画布「${name}」移入回收站？画布里的素材不会被删除。`);
      if (!ok) return;
      try {
        await api(`/api/canvases/${encodeURIComponent(el.dataset.del)}`, { method: 'DELETE' });
        toast(`已把「${name}」移入回收站`, false, {
          action: {
            label: '撤销',
            onClick: async () => {
              try {
                await api(`/api/canvases/${encodeURIComponent(el.dataset.del)}/restore`,
                  { method: 'POST' });
                toast(`已恢复「${name}」`);
                await load();
              } catch (err) { toast('恢复失败：' + err.message, true); }
            },
          },
        });
        await load();
      } catch (err) { toast('删除失败：' + err.message, true); }
    };
  });
  grid.querySelectorAll('[data-pin]').forEach(el => {
    el.onclick = async () => {
      const canvas = state.canvases.find(item => item.id === el.dataset.pin);
      if (!canvas) return;
      try {
        await api(`/api/canvases/${encodeURIComponent(canvas.id)}/meta`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: !canvas.pinned }),
        });
        await load();
      } catch (err) { toast('操作失败：' + err.message, true); }
    };
  });
  grid.querySelectorAll('[data-rename]').forEach(el => {
    el.ondblclick = () => startRename(el);
  });
}

function startRename(el) {
  const id = el.dataset.rename;
  const old = el.textContent.replace('★ ', '').trim();
  const input = document.createElement('input');
  input.className = 'card-title-input';
  input.value = old;
  el.replaceWith(input);
  input.focus(); input.select();
  const commit = async () => {
    const value = input.value.trim();
    /* 空名/没改不许静默保留还报「已重命名」（2026-12-18 QA）：如实说。 */
    if (!value) { toast(`名称不能为空，已保留原名「${old}」`, true); renderGrid(); return; }
    if (value === old) { renderGrid(); return; }
    try {
      await api(`/api/canvases/${encodeURIComponent(id)}/meta`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: value }),
      });
      toast(`已重命名为「${value}」`);
    } catch (err) { toast('重命名失败：' + err.message, true); }
    await load();
  };
  input.onblur = commit;
  input.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.onblur = null; renderGrid(); }
  };
}

async function createCanvas() {
  // 站内输入弹窗（原生 prompt 是浏览器顶部一条白条，和深色界面两个世界）
  const title = window.sitePrompt
    ? await window.sitePrompt({
      title: '新建画布', label: '画布名称', value: '画布',
      note: '建好后直接进分镜台，名字随时能改。', okText: '创建'
    })
    : prompt('画布名称', '画布');
  if (title === null) return;
  try {
    const data = await api('/api/canvases', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title.trim() || '画布', kind: KIND, icon: '🎬', project: state.activeProject || undefined }),
    });
    if (data.canvas) location.href = `/h3/${data.canvas.id}`;
  } catch (err) { toast('新建失败：' + err.message, true); }
}

function renderTrash() {
  const box = $('#trashList');
  /* 一键清理跟着回收站的实际条数显示：空站时按钮没意义，藏起来比置灰更少干扰 */
  const emptyBtn = $('#trashEmpty');
  if (emptyBtn) emptyBtn.hidden = !state.trash.length;
  if (!state.trash.length) {
    box.innerHTML = '<div class="empty" style="padding:40px 0"><b>回收站是空的</b><small>删除的画布会在这里保留 30 天</small></div>';
    return;
  }
  box.innerHTML = state.trash.map(c => `<div class="trash-row">
    <span>${esc(c.title || '未命名画布')}</span>
    <small>${timeAgo(c.deleted_at)}删除 · ${c.node_count} 节点</small>
    <button class="btn" data-restore="${esc(c.id)}">恢复</button>
    <button class="btn danger" data-purge="${esc(c.id)}">彻底删除</button>
  </div>`).join('');
  box.querySelectorAll('[data-restore]').forEach(el => {
    el.onclick = async () => {
      try {
        await api(`/api/canvases/${encodeURIComponent(el.dataset.restore)}/restore`, { method: 'POST' });
        toast('已恢复');
        await load(); renderTrash();
      } catch (err) { toast('恢复失败：' + err.message, true); }
    };
  });
  box.querySelectorAll('[data-purge]').forEach(el => {
    el.onclick = async () => {
      const canvas = state.trash.find(item => item.id === el.dataset.purge);
      const name = (canvas && canvas.title) || '未命名画布';
      const ok = window.siteConfirm
        ? await window.siteConfirm({
          title: '彻底删除画布',
          message: `画布「${name}」和它的节点会从磁盘移除，无法恢复。`,
          okText: '彻底删除', danger: true
        })
        : confirm(`彻底删除画布「${name}」后不可恢复，确定？`);
      if (!ok) return;
      try {
        await api(`/api/canvases/${encodeURIComponent(el.dataset.purge)}/purge`, { method: 'DELETE' });
        toast('已彻底删除');
        await load(); renderTrash();
      } catch (err) { toast('删除失败：' + err.message, true); }
    };
  });
}

/* 一键清理：一次请求清掉回收站里全部画布（后端逐台删，连自动备份一起清，
   部分失败会回报 id）。不可恢复，所以必须过确认；素材不在这里删。 */
function fmtBytes(n) {
  if (!n) return '0 B';
  if (n < 1048576) return Math.round(n / 1024) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

async function emptyTrash() {
  const count = state.trash.length;
  if (!count) return;
  const ok = window.siteConfirm
    ? await window.siteConfirm({
      title: '一键清理回收站',
      message: `这 ${count} 台画布和它们的节点会从磁盘移除，无法恢复。`,
      note: '连同它们的自动备份与命名版本一起删；画布用过的素材仍在素材库。',
      okText: `清理 ${count} 台`, danger: true
    })
    : confirm(`清空回收站？${count} 台画布会被彻底删除，无法恢复。`);
  if (!ok) return;
  try {
    const data = await api(`/api/canvases/trash?kind=${encodeURIComponent(KIND)}`, { method: 'DELETE' });
    const failed = ((data && data.failed) || []).length;
    const size = data && data.freed ? `，释放 ${fmtBytes(data.freed)}` : '';
    toast(failed
      ? `已清理 ${data.purged} 台${size}；${failed} 台没删掉（文件被占用？）`
      : `已清理 ${data.purged} 台${size}`);
    await load(); renderTrash();
  } catch (err) { toast('清理失败：' + err.message, true); }
}

/* 搜索框只认「用户当场敲的字」：浏览器的表单状态还原（刷新 / 后退 / 宿主壳恢复
   标签页）会把上次的值直接写回 input，而且**不派发 input 事件** —— oninput 读不到、
   state.search 也就没动，屏幕上于是变成「默认就在搜『新助手』」。
   autocomplete="off" 只挡后退导航，刷新照样还原（Chromium 长期行为）。
   下面在「脚本启动 / DOMContentLoaded / load / bfcache 恢复」四个点各扫一次：
   只要用户没在本次页面里敲过字，就把框里冒出来的值清掉并重绘。 */
let searchTouched = false;
function resetRestoredSearch() {
  const q = $('#searchInput');
  if (!q || searchTouched || !q.value) return false;
  q.value = '';
  state.search = '';
  renderGrid();
  return true;
}

function bind() {
  $('#createBtn').onclick = createCanvas;
  $('#emptyCreate').onclick = createCanvas;
  /* 卡片库筛选栏：切换分组视图 / 排序 / 布局。都是展示偏好，只改 state 后重绘。 */
  const tabs = $('#libTabs');
  if (tabs) tabs.querySelectorAll('[data-view]').forEach(btn => {
    btn.onclick = () => {
      state.view = btn.dataset.view;
      /* 「全部 / 画布」是全库口径：切回来时清掉侧栏残留的项目筛选，
         否则搜「MV」会被上一个点过的项目挡成 0 台。 */
      if (state.view !== 'folder') state.activeProject = '';
      renderSide();
      syncViewTabs();
      renderGrid();
    };
  });
  const sort = $('#sortSelect');
  if (sort) sort.onchange = () => { state.sort = sort.value; renderGrid(); };
  const viewBtns = $('#libView');
  if (viewBtns) viewBtns.querySelectorAll('[data-layout]').forEach(btn => {
    btn.onclick = () => {
      state.layout = btn.dataset.layout;
      viewBtns.querySelectorAll('[data-layout]').forEach(b => b.classList.toggle('on', b === btn));
      renderGrid();
    };
  });
  $('#searchInput').oninput = e => {
    searchTouched = true;
    state.search = e.target.value;
    renderGrid();
  };
  /* 项目即文件夹：新建 / 退出筛选都在主区工具条，侧栏不再有项目树。 */
  const clearFolder = $('#clearFolderBtn');
  if (clearFolder) clearFolder.onclick = () => {
    state.activeProject = '';
    renderSide(); renderGrid();
  };
  const newFolder = $('#newFolderBtn');
  if (newFolder) newFolder.onclick = async () => {
    const name = window.sitePrompt
      ? await window.sitePrompt({
        title: '新建文件夹', label: '文件夹名称', placeholder: '例如：普法剧第二季',
        note: '文件夹只是画布的分组，随时能重命名。', okText: '创建'
      })
      : prompt('新文件夹名称');
    if (!name || !name.trim()) return;
    const clean = name.trim();
    if (!state.customProjects.includes(clean)) {
      state.customProjects.push(clean);
      saveCustomProjects();
    }
    /* 建完直接落在文件夹视图的该分组里，不必再手动切 tab。 */
    state.view = 'folder';
    state.activeProject = clean;
    syncViewTabs();
    renderSide(); renderGrid();
  };
  $('#trashEntry').onclick = () => { renderTrash(); $('#trashPanel').hidden = false; };
  $('#trashEmpty').onclick = emptyTrash;
  $('#trashClose').onclick = () => { $('#trashPanel').hidden = true; };
  /* 导入的默认口径是 .zip 包（画布 + 素材一起）：主按钮直接开 zip 选择器，
     JSON 降级成「更多」里的高级项，别让用户默认挑到一个不带素材的格式。 */
  $('#importBtn').onclick = () => $('#importZip').click();
  $('#importMoreBtn').onclick = e => {
    e.stopPropagation();
    const menu = $('#importMenu');
    menu.hidden = !menu.hidden;
    e.currentTarget.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
  };
  document.addEventListener('click', e => {
    if (!e.target.closest('.menu-wrap')) {
      $('#importMenu').hidden = true;
      const caret = $('#importMoreBtn');
      if (caret) caret.setAttribute('aria-expanded', 'false');
      $('#exportMenu').hidden = true;
      const exCaret = $('#exportMoreBtn');
      if (exCaret) exCaret.setAttribute('aria-expanded', 'false');
    }
  });
  document.querySelectorAll('[data-import]').forEach(el => {
    el.onclick = () => {
      $('#importMenu').hidden = true;
      const action = el.dataset.import;
      if (action === 'zip') $('#importZip').click();
      else if (action === 'history') openHistory();
      else $('#importFile').click();
    };
  });

  $('#importFile').onchange = async e => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    await submitImport(files);
  };

  $('#importZip').onchange = async e => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    await submitImport([file]);
  };

  /* 右上角统一导出菜单：主按钮按「默认口径」走（选了项目导本项目，否则导全部），
     小箭头展开换范围。真正的导出动作由 canvas-project-transfer 组件提供（它掌握
     能力探测与项目/单画布包口径）；组件缺席时退回这里的全量导出兜底。 */
  const exportDefault = () => {
    const t = window.__canvasTransfer;
    const proj = state.activeProject;
    if (t && proj) { t.exportProject(proj); return; }
    if (t) { t.exportAll(); return; }
    exportAllNow();
  };
  $('#exportBtn').onclick = exportDefault;
  $('#exportMoreBtn').onclick = e => {
    e.stopPropagation();
    const menu = $('#exportMenu');
    menu.hidden = !menu.hidden;
    e.currentTarget.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
  };
  document.querySelectorAll('#exportMenu [data-export]').forEach(el => {
    el.onclick = () => {
      if (el.disabled) return;
      $('#exportMenu').hidden = true;
      $('#exportMoreBtn').setAttribute('aria-expanded', 'false');
      const scope = el.dataset.export;
      if (scope === 'history') { openHistory(); return; }
      const t = window.__canvasTransfer;
      if (scope === 'project') {
        if (t && state.activeProject) t.exportProject(state.activeProject);
        return;
      }
      if (scope === 'canvas') {
        if (t && t.pickCanvas) t.pickCanvas();
        return;
      }
      // all
      if (t) t.exportAll();
      else exportAllNow();
    };
  });

  /* 进度卡的关闭 / 取消 / 记录三个动作都由 job-dock.js 自己接管：
     DOM 是它画的，事件就该它绑——页面这边别再绑一遍，否则重画一次就丢一个。 */

  // 换封面弹窗
  $('#cmClose').onclick = closeCoverDialog;
  $('#cmCancel').onclick = closeCoverDialog;
  $('#cmSave').onclick = saveCover;
  $('#cmAuto').onclick = resetCover;
  bindCoverCrop();
  $('#cmFile').onchange = function () {
    const file = this.files && this.files[0];
    this.value = '';
    if (file) uploadCoverFile(file);
  };
  $('#coverModal').addEventListener('mousedown', e => {
    if (e.target.id === 'coverModal') closeCoverDialog();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!$('#coverModal').hidden) { closeCoverDialog(); return; }
    /* 导入/导出下拉 Esc 关得掉，焦点还给展开它的箭头 */
    for (const [menu, caret] of [['#importMenu', '#importMoreBtn'], ['#exportMenu', '#exportMoreBtn']]) {
      if (!$(menu).hidden) {
        $(menu).hidden = true;
        $(caret).setAttribute('aria-expanded', 'false');
        $(caret).focus();
        return;
      }
    }
  });
  $('#historyClose').onclick = () => { $('#historyPanel').hidden = true; };
}

/* ------------------------------ 导入任务 ------------------------------ */

/* 进度卡只有一份实现（`static/js/job-dock.js`）：上传进度、字节分母、取消、刷新后
 * 恢复都由它管，页面这边只负责「把文件交出去」和「结束后刷新列表」。
 * 上传走 XHR（fetch 拿不到上传进度），并带 `X-Job-Id`——服务端在收第一块字节前
 * 就把任务建好，因此刷新页面还能看到「正在上传 43%」。 */
async function submitImport(files, scope) {
  const mode = (scope && scope.mode) || 'keep';
  const project = (scope && scope.project) || '';
  const form = new FormData();
  files.forEach(file => form.append('files', file, file.name));
  if (mode !== 'keep') {
    form.append('project', project);
    form.append('project_mode', mode);
  }
  const size = files.reduce((sum, file) => sum + (file.size || 0), 0);
  try {
    await JobDock.submit('/api/imports', form, {
      sources: files.map(file => file.name),
      size,
      onHistory: () => openHistory(),
      onDone: () => { load(); }
    });
  } catch (err) {
    // 失败详情已经在进度卡上留着了（不自动收），这里不再弹第二个红条
  }
}

/* 刷新后恢复：服务端把「正在上传 / 正在解包」的任务记在 data/imports 下，
 * 用与业务无关的 /api/jobs/active 捡回来（迁移任务以后也走这一条）。 */
async function resumeActiveImports() {
  try {
    const data = await api('/api/jobs/active');
    const job = (data.jobs || []).filter(item => item.kind === 'import')[0];
    if (!job) return;
    toast('发现未完成的导入任务，已恢复进度显示');
    JobDock.watch(job.id, {
      seed: job,
      onHistory: () => openHistory(),
      onDone: () => { load(); }
    });
  } catch (err) { }
}

async function openHistory() {
  try {
    const data = await api('/api/jobs?limit=100&items=true');
    renderHistory((data.jobs || []).filter(j => j.kind === 'import' || j.kind === 'export'));
    $('#historyPanel').hidden = false;
  } catch (err) {
    toast('读取导入导出记录失败：' + err.message, true);
  }
}

/* 全量导出：交给长任务层（`POST /api/exports` → job-dock.js 出进度，打完自动下载）。
   旧进程没有这个接口时由 exportPackage 的 fallback 跳回直链，功能不因没重启而消失。
   顶层声明：`bind()` 里的导出按钮与 `window.__canvasList.exportAll` 都要用同一个。 */
function exportAllNow() {
  if (window.JobDock && typeof window.JobDock.exportPackage === 'function') {
    window.JobDock.exportPackage({
      kind: KIND,
      fallback: '/api/export/all?kind=' + KIND
    }).catch(() => { });
    return;
  }
  toast('正在打包全部画布与素材，文件较大时请稍候…');
  location.href = '/api/export/all?kind=' + KIND;
}

function renderHistory(jobs) {
  const box = $('#historyList');
  if (!jobs.length) {
    box.innerHTML = '<div class="empty" style="padding:40px 0"><b>还没有导入导出记录</b><small>导入/导出后，这里保留时间、画布、素材、缺失与状态，可查看重试</small></div>';
    return;
  }
  box.innerHTML = jobs.map(job => {
    const items = job.items || [];
    const failedItems = items.filter(item => item.status === 'failed');
    return `<div class="history-row" data-job="${esc(job.id)}">
      <div class="history-top">
        <i class="status-dot ${esc(job.status)}"></i>
        <b>${esc(JobDock.kindText(job.kind))} · ${esc(JobDock.statusText(job.status))}</b>
        <span style="color:var(--text3);font-size:11px">${timeAgo(job.created_at)}</span>
        <div class="history-actions">
          <button class="btn" data-detail>详情</button>
          ${['partial','failed','cancelled'].includes(job.status) ? '<button class="btn" data-retry>重试</button>' : ''}
          ${job.kind === 'export' && ['succeeded','partial'].includes(job.status) ? '<button class="btn" data-download>下载包</button>' : ''}
          <button class="btn danger" data-del>删除记录</button>
        </div>
      </div>
      <div class="history-sub">
        <span>${esc((job.sources || []).join('、') || job.filename || '')}</span>
        <span>${new Date(job.created_at).toLocaleString()}</span>
        <span>画布 ${job.kind === 'export' ? (job.canvases || 0) : (job.imported || 0)}${job.failed ? ` / 失败 ${job.failed}` : ''}</span>
        ${job.assets ? `<span>素材 ${job.assets}</span>` : ''}
        ${job.missing ? `<span style="color:var(--danger)">缺失 ${job.missing}</span>` : ''}
        ${(job.failed_assets || []).length ? `<span style="color:var(--danger)">损坏跳过 ${job.failed_assets.length}</span>` : ''}
        ${(job.conflicts || []).length ? `<span>冲突 ${job.conflicts.length}</span>` : ''}
        ${job.package_path ? `<span>包 ${esc(job.filename || job.package_path)}</span>` : ''}
        ${job.project ? `<span>项目 ${esc(job.project)}</span>` : ''}
        ${job.source_project && job.source_project !== job.project ? `<span>包内项目 ${esc(job.source_project)}</span>` : ''}
        ${job.error ? `<span style="color:var(--danger)">${esc(job.error)}</span>` : ''}
      </div>
      <div class="history-items" hidden>
        ${items.length ? items.slice(0, 60).map(item => `<div>
          <em>${item.status === 'succeeded' ? '✓' : '✗'}</em>
          <span title="${esc(item.error || item.title || item.name)}">${esc(item.title || item.name)}${item.error ? ' · ' + esc(item.error) : ''}</span>
        </div>`).join('') : '<div><em>—</em><span>没有单项明细</span></div>'}
        ${failedItems.length > 60 ? `<div><em>…</em><span>另外 ${failedItems.length - 60} 条</span></div>` : ''}
        ${(job.missing_urls || job.missing_refs || []).map(u => `<div><em>缺</em><span>${esc(u)}</span></div>`).join('')}
        ${(job.failed_assets || []).map(a => `<div><em>坏</em><span>${esc(a.path)} · ${esc(a.error || '')}</span></div>`).join('')}
        ${(job.conflicts || []).map(a => `<div><em>冲</em><span>${esc(a.path)} · ${esc(a.action || '')}</span></div>`).join('')}
        ${(job.warnings || []).map(w => `<div><em>!</em><span>${esc(w)}</span></div>`).join('')}
        ${(job.skipped_entries || []).map(w => `<div><em>跳</em><span>${esc(w)}</span></div>`).join('')}
      </div>
    </div>`;
  }).join('');

  box.querySelectorAll('[data-job]').forEach(row => {
    const jobId = row.dataset.job;
    row.querySelector('[data-detail]').onclick = () => {
      const detail = row.querySelector('.history-items');
      detail.hidden = !detail.hidden;
    };
    const retryBtn = row.querySelector('[data-retry]');
    if (retryBtn) retryBtn.onclick = async () => {
      try {
        const base = jobs.find(j => j.id === jobId).kind === 'export' ? '/api/exports/' : '/api/imports/';
        const data = await api(base + encodeURIComponent(jobId) + '/retry', { method: 'POST' });
        toast('已提交重试');
        if (window.JobDock && data.job) JobDock.watch(data.job.id, { seed: data.job, onHistory: () => openHistory(), onDone: () => { load(); openHistory(); } });
        $('#historyPanel').hidden = true;
      } catch (err) { toast('重试失败：' + err.message, true); }
    };
    const dlBtn = row.querySelector('[data-download]');
    if (dlBtn) dlBtn.onclick = () => { location.href = '/api/exports/' + encodeURIComponent(jobId) + '/download'; };
    row.querySelector('[data-del]').onclick = async () => {
      const ok = window.siteConfirm
        ? await window.siteConfirm({
          title: '删除记录',
          message: '删除这条导入导出记录？',
          note: '只删记录，已经导入的画布与素材不受影响；导出包文件会一并删除。',
          okText: '删除记录', danger: true
        })
        : confirm('删除这条导入记录？只会删除记录，不影响已导入的画布与素材。');
      if (!ok) return;
      try {
        const kind = (jobs.find(j => j.id === jobId) || {}).kind;
        await api((kind === 'export' ? '/api/exports/' : '/api/imports/') + encodeURIComponent(jobId), { method: 'DELETE' });
        await openHistory();
      } catch (err) { toast('删除失败：' + err.message, true); }
    };
  });
}

/* 版本号以服务端为准（/api/status），HTML 里只放兜底文案：
   接口挂了页面也能看出是哪个版本。 */
async function loadAbout() {
  try {
    const info = await api('/api/status');
    const ver = $('#appVersion');
    if (ver && info.version) ver.textContent = 'v' + info.version;
  } catch (err) { }
}

/* ------------------------- 画布封面自选 -------------------------
   封面默认由后端从节点推导（canvas_cover）；这里允许用户上传一张图或从
   画布已有图片素材里挑一张，写到 canvas.cover。后端 record() 优先读它，
   传空串即清掉自选封面、回到自动推导。 */
const coverState = { id: '', picked: '', current: '', choices: [], position: { x: 50, y: 50 }, full: false };

// 取景位置存成 CSS object-position 的百分比（后端也按这个格式校验）。
function parseCoverPosition(value) {
  const m = /^\s*(\d{1,3}(?:\.\d+)?)\s*%\s+(\d{1,3}(?:\.\d+)?)\s*%\s*$/.exec(String(value || ''));
  if (!m) return { x: 50, y: 50 };
  const pct = v => Math.min(100, Math.max(0, Number(v)));
  return { x: pct(m[1]), y: pct(m[2]) };
}

function positionString() {
  return `${Math.round(coverState.position.x)}% ${Math.round(coverState.position.y)}%`;
}

function coverPositionStyle(value) {
  return value ? `object-position:${esc(value)}` : '';
}

function coverUrl(x) {
  if (typeof x === 'string') return x;
  if (x && typeof x === 'object') return String(x.url || x.path || x.src || '');
  return '';
}

function collectCoverSources(full) {
  const out = [];
  const seen = new Set();
  const push = (url, label) => {
    const u = String(url || '').trim();
    // 封面最终交给 <img>，视频 URL 在这里显示不出来，只列图片
    if (!u || !/\.(png|jpe?g|webp|gif|bmp|avif)(\?|$)/i.test(u.split('#')[0]) || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, label });
  };
  push(full && full.cover, '当前封面');
  for (const node of (full && full.nodes) || []) {
    if (!node || typeof node !== 'object') continue;
    for (const seg of (node.segments || [])) {
      if (!seg || typeof seg !== 'object') continue;
      push(coverUrl(seg.result), '生成结果');
      for (const it of (seg.results || [])) push(coverUrl(it), '生成结果');
    }
    for (const img of (node.images || [])) {
      if (img && (typeof img !== 'object' || img.kind !== 'audio')) push(coverUrl(img), '画布素材');
    }
  }
  return out;
}

function applyCoverPosition() {
  $('#cmCropImg').style.objectPosition = positionString();
}

function paintCoverPreview() {
  const url = coverState.picked || coverState.current;
  const box = $('#cmCrop');
  const img = $('#cmCropImg');
  img.onerror = () => { box.classList.add('empty'); img.removeAttribute('src'); };
  box.classList.toggle('empty', !url);
  if (url) img.src = thumb(url, 600);
  else img.removeAttribute('src');
  applyCoverPosition();
  $('#cmSave').disabled = !coverState.picked;
}

// 拖动取景：object-position 的 100% 正好对应「图片比 16:9 框多出来的那一段」，
// 所以拖动的像素位移可以直接换算成百分比；哪一边没被裁就锁住哪一边。
function bindCoverCrop() {
  const box = $('#cmCrop');
  const img = $('#cmCropImg');
  const clampPct = v => Math.min(100, Math.max(0, v));
  let drag = null;

  box.addEventListener('pointerdown', e => {
    if (box.classList.contains('empty') || box.classList.contains('full')) return;
    if (!img.naturalWidth) return;
    const w = box.clientWidth, h = box.clientHeight;
    const imageRatio = img.naturalWidth / img.naturalHeight;
    const boxRatio = w / h;
    const ox = imageRatio > boxRatio ? imageRatio / boxRatio - 1 : 0;
    const oy = imageRatio < boxRatio ? boxRatio / imageRatio - 1 : 0;
    if (ox <= 0 && oy <= 0) return;
    drag = { sx: e.clientX, sy: e.clientY, px: coverState.position.x, py: coverState.position.y,
             ox, oy, w, h };
    box.classList.add('dragging');
    box.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  box.addEventListener('pointermove', e => {
    if (!drag) return;
    if (drag.ox > 0) coverState.position.x = clampPct(drag.px - (e.clientX - drag.sx) / drag.w * 100 / drag.ox);
    if (drag.oy > 0) coverState.position.y = clampPct(drag.py - (e.clientY - drag.sy) / drag.h * 100 / drag.oy);
    applyCoverPosition();
  });

  const end = () => { drag = null; box.classList.remove('dragging'); };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  box.addEventListener('lostpointercapture', end);

  $('#cmFull').onclick = () => {
    coverState.full = !coverState.full;
    box.classList.toggle('full', coverState.full);
    $('#cmFull').classList.toggle('on', coverState.full);
    $('#cmFull').textContent = coverState.full ? '返回取景' : '查看整图';
  };
  $('#cmCenter').onclick = () => {
    coverState.position = { x: 50, y: 50 };
    coverState.full = false;
    box.classList.remove('full');
    $('#cmFull').classList.remove('on');
    $('#cmFull').textContent = '查看整图';
    applyCoverPosition();
  };
}

function renderCoverChoices() {
  const grid = $('#cmGrid');
  if (!coverState.choices.length) {
    grid.innerHTML = '<div class="cm-empty">这台画布还没有图片素材，可以直接上传一张。</div>';
    return;
  }
  grid.innerHTML = coverState.choices.map((it, i) => `
    <button class="cm-item ${coverState.picked === it.url ? 'on' : ''}" data-cm-i="${i}" title="${esc(it.label)}">
      <img src="${esc(thumb(it.url, 240))}" alt="" loading="lazy">
      <span>${esc(it.label)}</span>
    </button>`).join('');
  // 历史素材可能被清理过（旧合成封面等）：失效的直接禁用，别让用户选到坏封面
  grid.querySelectorAll('.cm-item img').forEach(img => {
    img.addEventListener('error', () => {
      const btn = img.parentElement;
      img.remove();
      btn.classList.add('broken');
      btn.disabled = true;
      btn.title = '图片文件已不存在，不能用作封面';
    });
  });
  grid.querySelectorAll('[data-cm-i]').forEach(btn => {
    btn.onclick = () => {
      coverState.picked = coverState.choices[Number(btn.dataset.cmI)].url;
      renderCoverChoices();
      paintCoverPreview();
    };
  });
}

async function openCoverDialog(canvas) {
  const modal = $('#coverModal');
  if (!modal) return;
  coverState.id = canvas.id;
  coverState.picked = '';
  coverState.current = canvas.cover || '';
  coverState.position = parseCoverPosition(canvas.cover_position);
  coverState.full = false;
  $('#cmCrop').classList.remove('full');
  $('#cmFull').classList.remove('on');
  $('#cmFull').textContent = '查看整图';
  coverState.choices = [];
  $('#cmSub').textContent = `「${canvas.title || '未命名画布'}」的封面`;
  $('#cmAuto').hidden = true;
  $('#cmGrid').innerHTML = '<div class="cm-empty">正在读取画布素材…</div>';
  paintCoverPreview();
  modal.hidden = false;
  try {
    const data = await api('/api/canvases/' + encodeURIComponent(canvas.id));
    const full = data.canvas || {};
    // 只有真的存过手动封面才显示「恢复自动」，避免对自动推导的封面误导
    $('#cmAuto').hidden = !String(full.cover || '').trim();
    coverState.choices = collectCoverSources(full);
    renderCoverChoices();
  } catch (err) {
    $('#cmGrid').innerHTML = '<div class="cm-empty">读取素材失败：' + esc(err.message) + '</div>';
  }
}

function closeCoverDialog() {
  const modal = $('#coverModal');
  if (modal) modal.hidden = true;
}

async function uploadCoverFile(file) {
  if (!file) return;
  if (!/^image\//.test(file.type)) { toast('请选择图片文件', true); return; }
  const btn = $('#cmUploadBtn');
  btn.disabled = true;
  try {
    const form = new FormData();
    form.append('file', file);
    const out = await api('/api/upload', { method: 'POST', body: form });
    const url = (out.files && out.files[0] && out.files[0].url) || '';
    if (!url) throw new Error('上传没返回图片地址');
    coverState.picked = url;
    if (!coverState.choices.some(x => x.url === url)) {
      coverState.choices.unshift({ url, label: '刚上传' });
    }
    renderCoverChoices();
    paintCoverPreview();
    toast('图片已上传，点「保存封面」生效');
  } catch (err) {
    toast('上传失败：' + err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function saveCover() {
  if (!coverState.picked) return;
  const btn = $('#cmSave');
  btn.disabled = true;
  try {
    await api(`/api/canvases/${encodeURIComponent(coverState.id)}/meta`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cover: coverState.picked, cover_position: positionString() }),
    });
    closeCoverDialog();
    await load();
    toast('封面已更新');
  } catch (err) {
    toast('保存失败：' + err.message, true);
    btn.disabled = false;
  }
}

async function resetCover() {
  const ok = window.siteConfirm
    ? await window.siteConfirm({
      title: '恢复自动封面',
      message: '不再使用自选封面？',
      note: '封面会重新按画布里第一个有结果的节点自动推导。',
      okText: '恢复自动',
    })
    : confirm('恢复自动封面？');
  if (!ok) return;
  try {
    await api(`/api/canvases/${encodeURIComponent(coverState.id)}/meta`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cover: '', cover_position: '' }),
    });
    closeCoverDialog();
    await load();
    toast('已恢复自动封面');
  } catch (err) { toast('操作失败：' + err.message, true); }
}

/* 项目级导入导出组件通过这里读当前项目 / 复用进度浮窗，本文件不引入第二套导入逻辑 */
window.__canvasList = {
  get activeProject() { return state.activeProject; },
  get canvases() { return state.canvases; },
  projectLabel, toast, load, submitImport,
  exportAll() {
    exportAllNow();
  },
  addProject(name) {
    const clean = String(name || '').trim();
    if (!clean || state.customProjects.includes(clean)) return;
    state.customProjects.push(clean);
    saveCustomProjects();
  },
  /* 给用例用：模拟浏览器把旧值写回框里（不派发 input），再验证会被清掉 */
  resetRestoredSearch,
};

loadCustomProjects();
bind();
resetRestoredSearch();
document.addEventListener('DOMContentLoaded', resetRestoredSearch);
window.addEventListener('load', () => {
  resetRestoredSearch();
  /* 有的壳把表单还原推迟到 load 之后的宏任务里，再兜一帧 */
  setTimeout(resetRestoredSearch, 0);
});
window.addEventListener('pageshow', e => { if (e.persisted) resetRestoredSearch(); });
/* 切回标签页时再兜一次：长驻的壳有时在页面重新可见时才补写表单状态 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') resetRestoredSearch();
});
loadAbout();
/* load() 自己落错误态不抛错；读成功才去捡未完成的导入任务 */
load().then(ok => { if (ok) resumeActiveImports(); });
})();
