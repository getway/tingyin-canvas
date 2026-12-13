/* ---------------------------- 画布命名版本 ------------------------------ */
/* 与 _backups 的区别：那套是「每次保存前自动留一份，只留 30 份」用来撤销手滑；
   这里是手动打点、永久保留，用来「三个月后回到这一版」。版本里存了每段提示词
   的指纹，因此能看出恢复后到底哪几段变了。 */

function openVerHist() {
  $('#verHistModal').hidden = false;
  renderVerHist();
}

function closeVerHist() { $('#verHistModal').hidden = true; }

async function renderVerHist() {
  const box = $('#verHistList');
  if (!box) return;
  box.innerHTML = '<div class="h3-oplog-empty">读取中…</div>';
  let rows = [];
  try {
    const data = await jsonFetch(`/api/canvases/${encodeURIComponent(CANVAS_ID)}/versions`);
    rows = data.versions || [];
  } catch (err) {
    box.innerHTML = `<div class="h3-oplog-empty">读取失败：${esc(err.message)}</div>`;
    return;
  }
  $('#verHistTitle').textContent = `画布版本 · ${rows.length} 个`;
  if (!rows.length) {
    box.innerHTML = '<div class="h3-oplog-empty">还没打过版本。点右上「打一个版本」，把当前提示词、参考图与连线完整固化下来。</div>';
    return;
  }
  box.innerHTML = rows.map(v => {
    const t = v.created_at ? new Date(v.created_at).toLocaleString('zh-CN', { hour12: false }) : '';
    return `<div class="h3-oplog-item">
      <div class="h3-oplog-row">
        <span class="h3-oplog-dot s-success"></span>
        <span class="h3-oplog-unit">${esc(v.label || '未命名')}</span>
        <span class="h3-oplog-meta">${v.node_count || 0} 节点 · ${v.unit_count || 0} 单元 · ${esc(v.prompt_sha256 || '')}</span>
        <span class="h3-oplog-time">${esc(t)}</span>
      </div>
      <div class="h3-oplog-body" style="display:block">
        ${v.note ? `<div class="h3-oplog-kv"><span>${esc(v.note)}</span></div>` : ''}
        <div class="h3-oplog-acts">
          <button data-ver-restore="${esc(v.version_id)}">恢复到这一版</button>
        </div>
      </div>
    </div>`;
  }).join('');
}

async function createCanvasVersion() {
  /* 站内输入弹窗（基线偏移 #4）：原生 window.prompt 是浏览器顶部一条白条，压在深色
     画布上很割裂；补丁层 canvas-dialog.js 没加载时退回原生，语义一致（取消返回 null）。 */
  const label = window.sitePrompt
    ? await window.sitePrompt({
      title: '打一个版本', label: '版本名称',
      placeholder: '例如：v9 补脸后 / 全量跑完',
      note: '把当前提示词、参考图与连线完整固化一份，之后能一键恢复。',
      okText: '留档'
    })
    : window.prompt('给这一版起个名字（例如：v9 补脸后 / 全量跑完）');
  if (!label) return;
  try {
    const data = await jsonFetch(`/api/canvases/${encodeURIComponent(CANVAS_ID)}/versions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label })
    });
    const v = data.version || {};
    toast(`已留档「${v.label || label}」· ${v.node_count || 0} 节点`);
    if (!$('#verHistModal').hidden) renderVerHist();
  } catch (err) {
    toast('留档失败：' + err.message, true);
  }
}

async function restoreCanvasVersion(versionId) {
  if (!versionId) return;
  if (!window.confirm('恢复到这一版会覆盖当前画布。当前状态会先自动留一版，确认恢复？')) return;
  try {
    await jsonFetch(`/api/canvases/${encodeURIComponent(CANVAS_ID)}/versions/${encodeURIComponent(versionId)}/restore`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep_current: true })
    });
    toast('已恢复，正在重新载入…');
    setTimeout(() => location.reload(), 600);
  } catch (err) {
    toast('恢复失败：' + err.message, true);
  }
}

/* ------------------------------ 单版提示词 ------------------------------- */
let verCtx = { nodeId: '', url: '' };

function openVersionPrompt(n, url) {
  if (!n) return;
  const list = segVersions(n);
  const v = list.find(r => mediaUrl(r) === url);
  if (!v) return;
  verCtx = { nodeId: n.id, url };
  const idx = list.indexOf(v);
  const meta = [
    versionName(n, idx),
    v.createdAt ? new Date(v.createdAt).toLocaleString('zh-CN', { hour12: false }) : '',
    v.seed !== '' && v.seed != null ? `seed ${v.seed}` : '',
    Number(v.duration) ? `${Number(v.duration).toFixed(1)}s` : ''
  ].filter(Boolean).join(' · ');
  $('#verTitle').textContent = `${nodeTitle(n)} · ${versionName(n, idx)}`;
  $('#verMeta').textContent = meta;
  const prompt = String(v.prompt || '');
  const pre = $('#verPrompt');
  pre.textContent = prompt || '这版没有记录提示词（功能上线前的旧版本）';
  pre.classList.toggle('empty', !prompt);
  $('#verApply').disabled = !prompt;
  $('#verModal').hidden = false;
}
function closeVersionPrompt() {
  $('#verModal').hidden = true;
  verCtx = { nodeId: '', url: '' };
}
function applyVersionPrompt() {
  const n = nodeById(verCtx.nodeId);
  const v = n ? segVersions(n).find(r => mediaUrl(r) === verCtx.url) : null;
  if (!n || !v || !v.prompt) return;
  if (state.panelId !== n.id) openPanel(n.id);
  setPromptText(n, v.prompt);
  setPromptOf(n, v.prompt);
  updatePromptFoot();
  scheduleSave();
  closeVersionPrompt();
  toast('已套用这版提示词');
}

function toolBtn(act, icon, label) {
  return `<button class="h3-tool" data-tool="${act}">${icon}<span>${label}</span></button>`;
}
/* 「H3 转换」开关放在提示框脚注（#refConvBtn），不放工具栏。
   2026-11-15 实测：工具栏单行 nowrap，内容宽 736px、可视只有 424px，
   第 7 颗按钮（95px）被推到横向滚动区外（按钮左 1224 > 工具栏右 1219），
   用户打开面板根本看不见 —— 放到提示词框下面，永远可见，语义也更贴：
   它切的就是「这段提示词的引用怎么处理」。 */
function syncRefConvBtn() {
  const btn = $('#refConvBtn');
  if (!btn) return;
  const on = refConvertOn();
  const cnt = mixedRefCount(promptTextOf($('#promptBox')));
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.textContent = `引用转换 ${on ? '开' : '关'}`;
  btn.title = on
    ? (cnt ? `${cnt} 处 {{Mixed N}}：框里显示成 P1，提交时写成 <Picture N>。点一下关掉（原文原样提交）。`
           : '开：{{Mixed 1}} 这类引用显示成 P1 图，提交时写成 <Picture 1>。点一下关掉。')
    : '关：{{Mixed 1}} 这类引用不识别、不改写，原文原样提交。点一下打开。';
}

function toggleRefConvert() {
  /* 只动「这台机器上的显示与提交口径」，不碰提示词一个字：
     关掉后 {{Mixed 1}} 退回纯文本；再打开又变回缩略图。 */
  const on = !refConvertOn();
  setRefConvert(on);
  const n = nodeById(state.panelId);
  renderPanel();
  /* 开关只改「怎么显示」，提示词字符一个没变 —— renderPanel 里「文本没变就不重绘」
     会把编辑器留在旧状态（关掉后还挂着一排 chip）。这里显式重画一次。 */
  if (n) { setPromptText(n, promptOf(n)); syncRefConvBtn(); }
  const cnt = n ? mixedRefCount(promptOf(n)) : 0;
  toast(on
    ? (cnt ? `H3 转换已开 · 这 ${cnt} 处引用提交时写成 <Picture N>` : 'H3 转换已开')
    : 'H3 转换已关 · 提示词原样提交');
}
function refTagOf(kind, index) {
  const tag = kind === 'image' ? 'Picture' : kind === 'audio' ? 'Audio' : 'Video';
  return `<${tag} ${index}>`;
}

/* 点参考缩略图：把 <Picture N> 插到提示词光标处（图片直接变成行内小图） */
function insertRefTag(n, kind, index) {
  const box = $('#promptBox');
  if (!box || !n || !index) return;
  const text = refTagOf(kind, index);
  if ('value' in box) {
    const start = box.selectionStart ?? box.value.length;
    const end = box.selectionEnd ?? start;
    const before = box.value.slice(0, start);
    const after = box.value.slice(end);
    const pad = before && !/\s$/.test(before) ? ' ' : '';
    box.value = before + pad + text + after;
    const caret = start + pad.length + text.length;
    box.selectionStart = box.selectionEnd = caret;
    setPromptOf(n, box.value);
    updatePromptFoot();
    box.focus();
    scheduleSave();
    toast('已插入 ' + text);
    return;
  }
  const refKind = kind === 'image' ? 'picture' : kind === 'audio' ? 'audio' : 'video';
  const url = promptRefUrls(n, refKind)[index - 1] || '';
  const before = textBeforeRange(currentRange(), box);
  const pad = before && !/\s$/.test(before) ? ' ' : '';
  const nodes = [];
  if (pad) nodes.push(document.createTextNode(pad));
  if (url) {
    const tpl = document.createElement('template');
    tpl.innerHTML = promptChipHtml(refKind, index, url);
    nodes.push(tpl.content.firstChild);
  } else {
    nodes.push(document.createTextNode(text));
  }
  nodes.push(document.createTextNode(' '));
  box.focus();
  insertNodesAtCaret(nodes);
  togglePromptEmpty(box);
  setPromptOf(n, promptTextOf(box));
  updatePromptFoot();
  scheduleSave();
  toast('已插入 ' + text);
}

function refChip(m, i, kind) {
  const url = mediaUrl(m);
  const inner = kind === 'audio'
    ? `<div style="display:grid;place-items:center;height:100%">${ICON.audio}</div>`
    : `<img src="${esc(thumbUrlFor(url, 168))}" data-src="${esc(url)}" alt="" draggable="false">`;
  const label = m.name || m.label || `参考 ${i}`;
  const tag = refTagOf(kind, i);
  return `<div class="h3-ref" draggable="true" data-ref="${esc(url)}" data-kind="${kind}" data-ref-index="${i}"
    title="拖动能换顺序 · 点击插入 ${esc(tag)} · Shift+点击预览 · ${esc(label)}">
    ${inner}<i>${kind === 'image' ? 'P' : kind === 'audio' ? 'A' : 'V'}${i}</i>
    <button class="h3-ref-x" data-ref-del="${esc(url)}" title="移除这条参考">${ICON.x}</button>
  </div>`;
}

/* <Picture n> 等引用越界是硬错误；有参考但没引用只做轻提示 */
function h3RefIssue(n, text) {
  const up = upstreamMedia(n.id);
  const use = h3RefUsage(text, n);
  const overflow = (ids, count, label, tag) => {
    const bad = [...new Set(ids.filter(i => i < 1 || i > count))];
    return bad.length ? `<${tag} ${bad[0]}> 超出当前 ${count} 个${label}` : '';
  };
  const hard = [
    overflow(use.images, up.images.length, '参考图', 'Picture'),
    overflow(use.videos, up.videos.length, '参考视频', 'Video'),
    overflow(use.audios, up.audios.length, '参考音频', 'Audio')
  ].find(Boolean);
  if (hard) return { level: 'warn', text: hard, hard: true };
  const unused = [];
  if (up.images.length && !new Set(use.images).size) unused.push(`${up.images.length} 张图`);
  if (up.videos.length && !new Set(use.videos).size) unused.push(`${up.videos.length} 段视频`);
  if (up.audios.length && !new Set(use.audios).size) unused.push(`${up.audios.length} 段音频`);
  const samples = [];
  if (up.images.length) samples.push('<Picture 1>');
  if (up.videos.length) samples.push('<Video 1>');
  if (up.audios.length) samples.push('<Audio 1>');
  return unused.length ? { level: 'info', text: `还没引用 ${unused.join('、')}（用 ${samples.join(' / ')} 这类写法）` } : null;
}

function updatePromptFoot() {
  const n = nodeById(state.panelId);
  const val = promptTextOf($('#promptBox'));
  $('#undoAdapt').addEventListener('click', () => undoAdapt(nodeById(state.panelId)));
  /* 字数和旧画布引用一起报：转换开着的时候，用户得知道「这几处会变成 <Picture N>」 */
  const refs = refConvertOn() ? mixedRefCount(val) : 0;
  const lack = refs ? refLackCount(n, val) : 0;
  const count = $('#promptCount');
  count.textContent = `${val.length} 字` + (refs ? ` · 引用 ${refs} 处` : '') + (lack ? ` · 缺 ${lack} 处` : '');
  count.classList.toggle('warn', !!lack);
  count.title = lack
    ? `${lack} 处引用没有对应素材（这个节点接的素材不够）：框里虚线那几枚就是，接上素材或把编号改小`
    : refs
      ? `${refs} 处 {{Mixed N}} 这类引用：框里显示成 P1 / A1，提交时写成 <Picture N> / <Audio N>（脚注「引用转换」可关）`
      : '';
  syncRefConvBtn();
  const hint = $('#promptHint');
  if (!n) return;
  if (isVideoGen(n)) {
    if (val.trim() === SIX_SECTION.trim()) {
      hint.className = 'h3-hint';
      hint.textContent = '六段式骨架已插入，把占位内容换成中文描述';
      return;
    }
    const miss = SECTIONS.filter(k => !new RegExp('(^|\\n)\\s*' + k + '\\s*:', 'i').test(val));
    const dur = durationOf(n);
    // 只看「」里的台词口播速度，描述性文字不算
    const spoken = (val.match(/「[^」]*」/g) || []).join('');
    const zh = (spoken.match(/[\u4e00-\u9fa5]/g) || []).length;
    const ref = val ? h3RefIssue(n, val) : null;
    if (val && miss.length) {
      hint.className = 'h3-hint warn';
      hint.textContent = `缺 ${miss.length} 段`;
      hint.title = '缺少：' + miss.join(' / ') + '（点上方「六段式」补齐）';
    } else if (ref && ref.level === 'warn') {
      hint.className = 'h3-hint warn';
      hint.textContent = ref.text;
    } else if (val && zh > dur * 5) {
      hint.className = 'h3-hint warn';
      hint.textContent = `台词 ${zh} 字 / ${dur}s 偏快（上限约 ${dur * 5} 字）`;
    } else if (ref) {
      hint.className = 'h3-hint';
      hint.textContent = `六段式完整 · ${ref.text}`;
    } else if (val) {
      hint.className = 'h3-hint ok';
      hint.textContent = '六段式完整';
    } else {
      hint.className = 'h3-hint';
      hint.textContent = '';
    }
  } else {
    hint.className = 'h3-hint';
    hint.textContent = '';
  }
}
const SECTIONS = ['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music'];

/* 面板位置/大小记忆：拖动后固定在原位，双击标题栏复位 */
const PANEL_BOX_KEY = 'h3.panelBox';
const PANEL_POS_KEY = 'h3.panelPos';
const PANEL_MIN_W = 360, PANEL_MIN_H = 240;

function loadPanelJson(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
}
function savePanelJson(key, val) {
  try {
    if (val == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(val));
  } catch (e) { }
}
function panelBox() {
  const b = loadPanelJson(PANEL_BOX_KEY);
  return b && b.w > 0 && b.h > 0 ? b : null;
}
/* 把记住的尺寸套到面板上；必须在 renderPanel 之前调用，输入框才能正确撑满 */
function applyPanelSizing() {
  const p = $('#panel');
  if (!p) return;
  const box = panelBox();
  if (box) {
    p.style.width = clamp(box.w, PANEL_MIN_W, innerWidth - 16) + 'px';
    p.style.height = clamp(box.h, PANEL_MIN_H, innerHeight - 16) + 'px';
    p.classList.add('sized');
  } else {
    p.classList.remove('sized');
    p.style.height = '';
  }
}

/* 面板定位：用户拖过就固定在拖到的位置，否则贴在节点下方 */
function placePanel() {
  const p = $('#panel');
  if (!p || p.hidden) return;
  const n = nodeById(state.panelId);
  if (!n) return;
  const box = panelBox();
  const saved = loadPanelJson(PANEL_POS_KEY);
  const pw = clamp(box ? box.w : 640, PANEL_MIN_W, innerWidth - 16);
  const ph = clamp(box ? box.h : (panelH || (panelH = p.offsetHeight || 380)), PANEL_MIN_H, innerHeight - 16);

  applyPanelSizing();

  let left, top;
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    left = clamp(saved.x, 8, Math.max(8, innerWidth - pw - 8));
    top = clamp(saved.y, 56, Math.max(56, innerHeight - ph - 8));
  } else {
    const r = rectOf(n);
    const scale = state.view.s;
    const sx = state.view.x + r.x * scale;
    const sy = state.view.y + r.y * scale;
    const sw = r.w * scale, sh = r.h * scale;
    left = clamp(sx + sw / 2 - pw / 2, 16, Math.max(16, innerWidth - pw - 16));
    top = sy + sh + 14;
    if (top + ph > innerHeight - 16) {
      const above = sy - ph - 14;
      if (above >= 64) {
        top = above;
      } else {
        // 上下都放不下：挪到节点右侧/左侧，纵向对齐，尽量不压住节点
        const rightSide = sx + sw + 16;
        if (rightSide + pw <= innerWidth - 16) left = rightSide;
        else if (sx - pw - 16 >= 16) left = sx - pw - 16;
        else left = clamp(innerWidth - pw - 16, 16, innerWidth);
        top = clamp(sy + sh / 2 - ph / 2, 64, innerHeight - ph - 16);
      }
    }
  }
  p.style.left = left + 'px';
  p.style.top = top + 'px';
  p.style.width = pw + 'px';
}

/* 拖动面板：抓手是顶部标题栏，双击复位到自动位置 */
function bindPanelDrag() {
  const p = $('#panel');
  const head = p.querySelector('.h3-panel-head');
  let drag = null;

  head.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, textarea, .h3-panel-close')) return;
    const r = p.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    p.classList.add('dragging');
    try { head.setPointerCapture(e.pointerId); } catch (err) { }
    e.preventDefault();
  });

  head.addEventListener('pointermove', e => {
    if (!drag) return;
    const w = p.offsetWidth, h = p.offsetHeight;
    p.style.left = clamp(e.clientX - drag.dx, 8, Math.max(8, innerWidth - w - 8)) + 'px';
    p.style.top = clamp(e.clientY - drag.dy, 56, Math.max(56, innerHeight - h - 8)) + 'px';
  });

  const stopDrag = () => {
    if (!drag) return;
    drag = null;
    p.classList.remove('dragging');
    savePanelJson(PANEL_POS_KEY, { x: p.offsetLeft, y: p.offsetTop });
    panelH = 0;
  };
  head.addEventListener('pointerup', stopDrag);
  head.addEventListener('pointercancel', stopDrag);

  head.addEventListener('dblclick', e => {
    if (e.target.closest('button')) return;
    savePanelJson(PANEL_POS_KEY, null);
    savePanelJson(PANEL_BOX_KEY, null);
    p.classList.remove('sized');
    p.style.width = '';
    p.style.height = '';
    panelH = 0;
    renderPanel();
    placePanel();
    toast('面板位置和大小已复位');
  });
}

/* 缩放面板：右下角手柄 */
function bindPanelResize() {
  const p = $('#panel');
  const grip = $('#panelResize');
  let start = null;

  grip.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const r = p.getBoundingClientRect();
    start = { w: r.width, h: r.height, x: e.clientX, y: e.clientY };
    p.classList.add('resizing', 'sized');
    $('#promptBox').style.height = '';
    try { grip.setPointerCapture(e.pointerId); } catch (err) { }
    e.preventDefault();
    e.stopPropagation();
  });

  grip.addEventListener('pointermove', e => {
    if (!start) return;
    const w = clamp(start.w + (e.clientX - start.x), PANEL_MIN_W, innerWidth - 16);
    const h = clamp(start.h + (e.clientY - start.y), PANEL_MIN_H, innerHeight - 16);
    p.style.width = w + 'px';
    p.style.height = h + 'px';
    p.style.left = clamp(p.offsetLeft, 8, Math.max(8, innerWidth - w - 8)) + 'px';
    p.style.top = clamp(p.offsetTop, 56, Math.max(56, innerHeight - h - 8)) + 'px';
  });

  const stopResize = () => {
    if (!start) return;
    start = null;
    p.classList.remove('resizing');
    savePanelJson(PANEL_BOX_KEY, { w: p.offsetWidth, h: p.offsetHeight });
    if (!loadPanelJson(PANEL_POS_KEY)) savePanelJson(PANEL_POS_KEY, { x: p.offsetLeft, y: p.offsetTop });
    panelH = 0;
  };
  grip.addEventListener('pointerup', stopResize);
  grip.addEventListener('pointercancel', stopResize);
}

/* --------------------------------- 坐标 --------------------------------- */
function screenToWorld(cx, cy) {
  const b = boardRect();
  return {
    x: (cx - b.left - state.view.x) / state.view.s,
    y: (cy - b.top - state.view.y) / state.view.s
  };
}

/* --------------------------------- 存盘 --------------------------------- */
let saveTimer = null;
let saveQueued = false;
function scheduleSave() {
  state.dirty = true;
  $('#saveState').textContent = '未保存';
  $('#saveState').className = 'dirty';
  /* 撤销快照：防抖到与存盘同节奏，一次连续编辑（打一段提示词/拖一步）只记一步 */
  clearTimeout(undoPush._t);
  undoPush._t = setTimeout(undoPush, 500);
  saveTimer = setTimeout(saveNow, 650);
}
async function saveNow(retry) {
  if (!state.canvas || !CANVAS_ID) return false;
  // 正在保存时不要丢改动：排队并在当前这次结束后补存
  if (state.saving) {
    saveQueued = true;
    for (let i = 0; i < 60 && state.saving; i++) await sleep(100);
    if (state.saving) return false;
    if (!state.dirty) return true;
  }
  state.saving = true;
  clearTimeout(saveTimer);
  try {
    const body = {
      title: state.title || '未命名画布',
      icon: state.canvas.icon || '🎬',
      nodes: state.nodes,
      connections: state.connections,
      viewport: state.view,
      logs: Array.isArray(state.canvas.logs) ? state.canvas.logs : [],
      settings: state.canvas.settings || {},
      client_id: CLIENT_ID,
      base_updated_at: state.baseUpdatedAt || 0
    };
    const data = await jsonFetch('/api/canvases/' + encodeURIComponent(CANVAS_ID), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    state.baseUpdatedAt = Number(data.canvas?.updated_at || 0);
    state.canvas.updated_at = state.baseUpdatedAt;
    state.dirty = false;
    $('#saveState').textContent = '已同步';
    $('#saveState').className = 'saved';
    return true;
  } catch (err) {
    if (err.status === 409 && !retry) {
      state.baseUpdatedAt = 0;
      state.saving = false;
      return saveNow(true);
    }
    $('#saveState').textContent = '保存失败';
    $('#saveState').className = 'dirty';
    toast('保存失败：' + err.message, true);
    return false;
  } finally {
    state.saving = false;
    if (saveQueued) {
      saveQueued = false;
      if (state.dirty) setTimeout(() => saveNow(), 150);
    }
  }
}

/* 单个视频节点立即落盘：生成完/手动点保存都走这里 */
async function saveVideoNode(n) {
  if (!n) return;
  const ok = await saveNow();
  if (ok) toast(`已保存 · ${nodeTitle(n)}`);
  else if (state.saving) toast('保存进行中，稍后再试', true);
}

/* --------------------------------- 视图 --------------------------------- */
/* 画布缩放的三条边界，四个消费方共用这一份：适配视图、滚轮（zoomAt）、存档恢复
   （13-io-boot 的 normalizeCanvasViewport）、补丁层小地图（__h3.viewLimits）。
   下限按真实画布定：481 个节点、4 万像素宽的画布要缩到 2.8% 才装得进一屏。
   原先写死 0.1，装不下就退化成「以锚点居中」，点「适配视图」看到的是把某一块
   放大，而不是整幅（2026-12-08 用户口径）。下限放低后这几处必须同时放宽，
   否则适配完一滚轮就被夹回 0.1，画面跳三倍。 */
const VIEW_MIN_S = 0.02;
const VIEW_MAX_S = 2.4;
/* 适配视图的放大上限：两三个节点的小画布不该被顶到满屏，1.1 = 略放大一点。 */
const FIT_MAX_S = 1.1;
/* 适配视图的缩小下限（2026-12-12 用户口径：「适配默认不能小于 10%」）：
   整幅适配再小，节点就成了截图里的一小撮，读不了内容——宁可靠主体范围/锚点取景。
   滚轮与存档仍走 VIEW_MIN_S（2%）：大画布手动缩小看全幅的能力不受影响。 */
const FIT_MIN_S = 0.1;

function quantileOf(values, p) {
  const v = values.slice().sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.max(0, Math.floor((v.length - 1) * p)))];
}
/* 连主体范围都装不下时的取景锚点：优先连线最多的节点，全都没连线就取节点坐标中位数。
   一个被拖到远空的游离节点能把包围盒撑到几十屏，按包围盒居中会让首屏落进空白区。
   走到这里是「全幅 → 主体范围 → 锚点」的最后一级（见 fitView）。 */
function fitAnchor(list) {
  const deg = new Map();
  state.connections.forEach(c => {
    deg.set(c.from, (deg.get(c.from) || 0) + 1);
    deg.set(c.to, (deg.get(c.to) || 0) + 1);
  });
  let hub = null, best = 0;
  list.forEach(n => {
    const d = deg.get(n.id) || 0;
    if (d > best) { best = d; hub = n; }
  });
  if (hub) {
    const r = rectOf(hub);
    return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  }
  const cx = list.map(n => rectOf(n).x + rectOf(n).w / 2);
  const cy = list.map(n => rectOf(n).y + rectOf(n).h / 2);
  return { x: quantileOf(cx, 0.5), y: quantileOf(cy, 0.5) };
}
/* 适配的留白：四边各留 90px，卡片不会顶到栏边 */
const FIT_PAD = 90;
/* 主体范围：两端各裁 2% 的节点当游离。只在全幅装不下时启用 —— 它让「绝大多数
   节点」进得来，代价是裁掉的那几个在视野外（会 toast 说一声，不偷偷丢）。 */
const FIT_TRIM = 0.02;

function boundsOf(list) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  list.forEach(n => {
    const r = rectOf(n);
    x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
  });
  return { x0, y0, x1, y1 };
}
/* 节点太少时 2% 裁不出整数个，返回 null 走全幅；分位裁剪不需要知道谁远谁近，
   也不靠「连线最多的节点」这类特例判断 */
function coreBounds(list) {
  if (list.length < 20) return null;
  const rs = list.map(rectOf);
  const q = (get, p) => quantileOf(rs.map(get), p);
  return {
    x0: q(r => r.x, FIT_TRIM), y0: q(r => r.y, FIT_TRIM),
    x1: q(r => r.x + r.w, 1 - FIT_TRIM), y1: q(r => r.y + r.h, 1 - FIT_TRIM)
  };
}
function fitRatio(box, b) {
  return Math.min((b.width - FIT_PAD * 2) / (box.x1 - box.x0 || 1),
                  (b.height - FIT_PAD * 2) / (box.y1 - box.y0 || 1));
}
/* 落在 box 外的节点数：只用来如实报数，不参与取景 */
function outsideOf(list, box) {
  return list.filter(n => {
    const r = rectOf(n);
    return r.x + r.w <= box.x0 || r.x >= box.x1 || r.y + r.h <= box.y0 || r.y >= box.y1;
  }).length;
}
function fitView(opts) {
  const list = displayNodes();
  const b = boardRect();
  if (!list.length) { state.view = { x: 90, y: 90, s: 1 }; applyView(); return; }
  let box = boundsOf(list);
  let raw = fitRatio(box, b);
  let dropped = 0;
  /* 适配结果低于 FIT_MIN_S（10%）时逐级退让，每一级都比上一级更近：
     全幅 → 主体范围（两端各裁 2% 分位，游离节点出框但画面能读）→ 锚点居中。
     全幅小成「一小撮」多半是几个被拖到远空的游离节点把包围盒撑到几十屏
     （162 节点画布实测：全幅 8704×38251 要 1.7%，主体 5932×7830 要 8.5%）。
     下限从 2% 提到 10% 后这一级几乎总会在全幅适配时触发；裁掉的节点数用
     toast 报出来，不偷偷丢。连主体都装不下才用锚点兜底（此时 s = FIT_MIN_S）。 */
  if (raw < FIT_MIN_S) {
    const core = coreBounds(list);
    const coreRaw = core ? fitRatio(core, b) : 0;
    if (coreRaw > raw) { box = core; raw = coreRaw; dropped = outsideOf(list, core); }
  }
  const s = clamp(raw, FIT_MIN_S, FIT_MAX_S);
  if (raw < s) {
    const a = fitAnchor(list);
    state.view = { x: b.width / 2 - a.x * s, y: b.height / 2 - a.y * s, s };
  } else {
    state.view = {
      x: FIT_PAD + (b.width - FIT_PAD * 2 - (box.x1 - box.x0) * s) / 2 - box.x0 * s,
      y: FIT_PAD + (b.height - FIT_PAD * 2 - (box.y1 - box.y0) * s) / 2 - box.y0 * s,
      s
    };
  }
  applyView();
  placePanel();
  /* 裁掉了节点就说一声：不然用户会以为节点丢了。开机自动适配不弹（opts.quiet） */
  if (dropped && !(opts && opts.quiet)) toast(`已按主体范围适配 · ${dropped} 个远处节点在视野外`);
}
/* board 尺寸缓存：避免每次缩放/换算都强制 layout */
let boardRectCache = null;
function boardRect() {
  if (!boardRectCache) boardRectCache = $('#board').getBoundingClientRect();
  return boardRectCache;
}
function invalidateBoardRect() { boardRectCache = null; }

function zoomAt(cx, cy, factor) {
  const b = boardRect();
  const s0 = state.view.s;
  const s1 = clamp(s0 * factor, VIEW_MIN_S, VIEW_MAX_S);
  if (s1 === s0) return;
  const wx = (cx - b.left - state.view.x) / s0;
  const wy = (cy - b.top - state.view.y) / s0;
  state.view.x = cx - b.left - wx * s1;
  state.view.y = cy - b.top - wy * s1;
  state.view.s = s1;
  scheduleFrame({ view: true, panel: true });
}

/* ------------------------------- 布局整理 -------------------------------- */
/* opts.quiet 透给 fitView：开机自动整理不该弹「按主体范围适配」——那时用户还没动手 */
function tidyLayout(opts) {
  const gens = state.nodes.filter(isGen);
  const absorbed = absorbedOutputIds();
  const placed = new Set();
  let cursorY = 0;
  const ids = gens.map(g => g.id);
  ids.sort((a, b) => {
    const na = Number((String(a).match(/C(\d{1,2})/i) || [])[1] || 999);
    const nb = Number((String(b).match(/C(\d{1,2})/i) || [])[1] || 999);
    return na - nb;
  });
  ids.forEach(gid => {
    const g = nodeById(gid); if (!g) return;
    const refs = connTo(gid).map(c => nodeById(c.from)).filter(Boolean);
    const cols = Math.max(1, Math.min(refs.length, 4));
    refs.forEach((ref, i) => {
      ref.x = (i % cols) * 364;
      ref.y = cursorY + Math.floor(i / cols) * 272;
      ref.w = 332; ref.h = 244;
      placed.add(ref.id);
    });
    const rows = Math.max(1, Math.ceil(refs.length / cols));
    const rowW = refs.length ? cols * 364 - 32 : 0;
    const gy = cursorY + 26;
    // 生成节点放在参考区右侧，连线自然从左往右流
    g.x = rowW + 46; g.y = gy;
    g.w = 430; g.h = 266;
    placed.add(g.id);
    const out = downstreamOutput(gid);
    if (out) { out.x = g.x + 470; out.y = gy; out.w = 430; out.h = 266; placed.add(out.id); }
    cursorY = Math.max(gy + 266, cursorY + rows * 272) + 120;
  });
  // 剩余未被吸收的节点单独一行
  let ox = 0;
  state.nodes.forEach(n => {
    if (placed.has(n.id) || absorbed.has(n.id)) return;
    n.x = ox; n.y = cursorY; ox += 364;
    if (!n.w) n.w = 332;
    if (!n.h) n.h = 244;
  });
  // 被吸收的 output 放回生成节点右侧，保证旧画布打开也整齐
  absorbed.forEach(id => {
    const g = state.nodes.find(x => isGen(x) && connFrom(x.id).some(c => c.to === id));
    const out = nodeById(id);
    if (g && out) { out.x = Number(g.x || 0) + 470; out.y = Number(g.y || 0); out.w = 430; out.h = 266; }
  });
  state.canvas.settings = { ...(state.canvas.settings || {}), h3Tidy: true };
  /* 同 boot：先定位再渲染，缩略图档位才能一次选对（见 thumbTier） */
  fitView({ quiet: !!(opts && opts.quiet) });
  render();
  scheduleSave();
}

