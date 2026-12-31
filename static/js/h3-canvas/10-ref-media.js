/* ---------------------------- 参考素材增删改 ------------------------------ */
/* 移除一条参考：素材节点里只有这一张就断连线；一个节点挂多张时只摘这一张。
   删完把后面顺位的 <Picture n> 一起前移，提示词不会指错 */
function removeRefByUrl(genId, url) {
  const n = nodeById(genId);
  const before = upstreamRefList(genId);
  const hit = before.find(r => r.url === url);
  if (!hit) { toast('这条参考不是连线来的，无法移除', true); return; }
  const src = nodeById(hit.srcId);
  let done = false;
  // 版本化节点（有最终版）下游只出一条参考，移除就是断开连线，不能删掉它的某一版
  if (src && !src.finalUrl && Array.isArray(src.images) && src.images.length > 1) {
    const k = src.images.findIndex(i => mediaUrl(i) === url);
    if (k >= 0) { src.images.splice(k, 1); done = true; }
  }
  if (!done) {
    state.connections = state.connections.filter(c => c.id !== hit.connId);
    state.wireSel = '';
  }

  const kindOrder = before.filter(r => r.kind === hit.kind);
  const afterOrder = upstreamRefList(genId).filter(r => r.kind === hit.kind).map(r => r.url);
  const newNum = new Map(afterOrder.map((u, i) => [u, i + 1]));
  const map = {};
  kindOrder.forEach((r, i) => { map[i + 1] = newNum.get(r.url) || 0; });
  const { lost } = n ? remapRefTags(n, hit.kind, map) : { lost: [] };

  render();
  scheduleSave();
  if (lost.length) {
    const tag = hit.kind === 'image' ? 'Picture' : hit.kind === 'video' ? 'Video' : 'Audio';
    toast(`已移除；提示词里有 ${lost.length} 处 <${tag} n> 原来指着它，已标成 <${tag} 99> 提醒你改（生成前会拦下）`, true);
  } else {
    toast(done ? `已从「${nodeTitle(src)}」里摘掉这张图` : '已移除这条参考');
  }
}

/* 提示词里的 <Picture n> / <Video n> / <Audio n> 按 oldNum -> newNum 改写，
   拖换顺序或删掉一张之后，标签仍然指着原来那张素材。
   map[n] === 0 表示这张素材已经被删：改成一个明显越界的编号（99），
   生成前的引用检查会直接拦下来，而不是悄悄指到别人身上 */
function remapRefTags(n, kind, map) {
  const tag = kind === 'image' ? 'Picture' : kind === 'video' ? 'Video' : 'Audio';
  const text = promptOf(n);
  if (!text) return { changed: false, lost: [] };
  const re = new RegExp('<' + tag + '\\s*(\\d+)>', 'gi');
  const lost = [];
  let changed = false;
  const out = text.replace(re, (m, num) => {
    const from = Number(num);
    const to = map[from];
    if (to === undefined) return m;
    if (to === 0) {
      if (!lost.includes(from)) lost.push(from);
      changed = true;
      return `<${tag} 99>`;
    }
    if (to === from) return m;
    changed = true;
    return `<${tag} ${to}>`;
  });
  if (changed) {
    setPromptOf(n, out);
    // 面板正开着就别让用户看到旧编号：直接把输入框一起换掉
    if (state.panelId === n.id) {
      const box = $('#promptBox');
      if (box && promptTextOf(box) !== out) {
        setPromptText(n, out);
        updatePromptFoot();
      }
    }
  }
  return { changed, lost };
}

/* 把某个生成单元的「入边」按给定顺序重排；没素材的连线（比如文本提示词）保持在最后，
   其它节点的连线位置一概不动 */
function applyConnOrder(genId, orderedIds) {
  const slots = [];
  state.connections.forEach((c, i) => { if (c.to === genId) slots.push(i); });
  const cur = slots.map(i => state.connections[i]);
  const pool = new Map(cur.map(c => [c.id, c]));
  const next = [];
  orderedIds.forEach(id => { const c = pool.get(id); if (c) { next.push(c); pool.delete(id); } });
  pool.forEach(c => next.push(c));
  if (next.length !== slots.length) return;
  slots.forEach((ci, k) => { state.connections[ci] = next[k]; });
}

/* 拖动换顺序：把 dragUrl 挪到 targetUrl 的前面/后面。
   顺序落在两处：素材节点内部的 images 顺序（一个节点挂多张时）+ 该类素材所在连线的先后 */
function moveRefOrder(genId, dragUrl, targetUrl, after) {
  const n = nodeById(genId);
  if (!n || !dragUrl || !targetUrl || dragUrl === targetUrl) return false;
  const all = upstreamRefList(genId);
  const drag = all.find(r => r.url === dragUrl);
  const tgt = all.find(r => r.url === targetUrl);
  if (!drag || !tgt) return false;
  if (drag.kind !== tgt.kind) {
    toast('图片、视频、音频各自排序，不能混着拖', true);
    return false;
  }
  const items = all.filter(r => r.kind === drag.kind);
  const beforeOrder = items.map(r => r.url);       // 拖动前：url -> 原编号
  const from = items.findIndex(r => r.url === drag.url);
  if (from < 0) return false;
  const [moved] = items.splice(from, 1);
  let to = items.findIndex(r => r.url === tgt.url);
  if (to < 0) to = items.length - 1;
  items.splice(after ? to + 1 : to, 0, moved);

  /* 1) 同一素材节点内的多张图：按新顺序重排 images（面板里的 P 编号才跟着动） */
  const byNode = new Map();
  items.forEach(r => {
    if (!byNode.has(r.srcId)) byNode.set(r.srcId, []);
    byNode.get(r.srcId).push(r.url);
  });
  byNode.forEach((urls, srcId) => {
    const src = nodeById(srcId);
    if (!src || !Array.isArray(src.images) || src.images.length < 2) return;
    const cur = src.images.slice();
    const next = [];
    urls.forEach(u => {
      const k = cur.findIndex(i => !next.includes(i) && mediaUrl(i) === u);
      if (k >= 0) next.push(cur[k]);
    });
    cur.forEach(i => { if (!next.includes(i)) next.push(i); });
    src.images = next;
  });

  /* 2) 连线顺序：按该节点在本类素材里第一次出现的位置排 */
  const seq = [];
  items.forEach(r => { if (!seq.includes(r.connId)) seq.push(r.connId); });
  const rest = connTo(genId).map(c => c.id).filter(id => !seq.includes(id));
  applyConnOrder(genId, seq.concat(rest));

  /* 3) 提示词里的 <Picture n> 跟着改写：编号变了，但每个标签仍指着原来那张素材 */
  const oldNum = new Map(beforeOrder.map((u, i) => [u, i + 1]));
  const newNum = new Map(items.map((r, i) => [r.url, i + 1]));
  const map = {};
  oldNum.forEach((num, url) => { map[num] = newNum.get(url) || num; });
  remapRefTags(n, drag.kind, map);
  return true;
}

/* 参考条拖拽：HTML5 DnD，同类素材内换位置；顺带支持把本地文件直接拖进来 */
function bindRefDrag(el) {
  if (!el || el._refDragBound) return;
  el._refDragBound = true;
  let dragUrl = '';
  let dragKind = '';
  const clearMarks = () => {
    el.querySelectorAll('.h3-ref').forEach(c => c.classList.remove('dragging', 'drop-before', 'drop-after'));
  };
  const clearSide = () => {
    el.querySelectorAll('.h3-ref').forEach(c => c.classList.remove('drop-before', 'drop-after'));
  };
  const mark = (chip, after) => {
    clearSide();
    chip.classList.add(after ? 'drop-after' : 'drop-before');
  };
  /* 缩略图条是横向排列，按横向中线判前后 */
  const sideOf = (chip, e) => {
    const r = chip.getBoundingClientRect();
    return e.clientX >= r.left + r.width / 2;
  };
  const isFileDrag = e => !!(e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files'));

  el.addEventListener('dragstart', e => {
    const chip = e.target.closest('.h3-ref[data-ref]');
    if (!chip) return;
    dragUrl = chip.dataset.ref;
    dragKind = chip.dataset.kind;
    clearMarks();
    chip.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragUrl); } catch (_) { }
    }
  });

  el.addEventListener('dragover', e => {
    if (!dragUrl) {
      if (isFileDrag(e)) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        el.classList.add('drop-file');
      }
      return;
    }
    const chip = e.target.closest('.h3-ref[data-ref]');
    if (!chip) {
      // 空白处 / 「+」上 = 放到该类素材最后
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearSide();
      const last = [...el.querySelectorAll('.h3-ref[data-ref]')]
        .filter(c => c.dataset.kind === dragKind).pop();
      if (last && last.dataset.ref !== dragUrl) mark(last, true);
      return;
    }
    if (chip.dataset.kind !== dragKind || chip.dataset.ref === dragUrl) {
      clearSide();
      if (chip) e.preventDefault();
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    mark(chip, sideOf(chip, e));
  });

  el.addEventListener('dragleave', e => {
    if (!el.contains(e.relatedTarget)) { clearMarks(); el.classList.remove('drop-file'); }
  });

  el.addEventListener('drop', async e => {
    el.classList.remove('drop-file');
    const files = e.dataTransfer && e.dataTransfer.files ? [...e.dataTransfer.files] : [];
    if (files.length) {
      e.preventDefault();
      clearMarks();
      if (!state.panelId) { toast('先选中一个视频或图片节点，再把文件拖进来', true); return; }
      await uploadFiles(files, '');
      return;
    }
    const chip = e.target.closest('.h3-ref[data-ref]');
    const from = dragUrl;
    const fromKind = dragKind;
    dragUrl = '';
    dragKind = '';
    clearMarks();
    if (!from || !state.panelId) return;
    e.preventDefault();
    // 拖到空白处 / 「+」上 = 挪到该类素材的最后
    const target = chip || [...el.querySelectorAll('.h3-ref[data-ref]')]
      .filter(c => c.dataset.kind === fromKind).pop();
    if (!target) return;
    if (target.dataset.ref === from) return;
    if (moveRefOrder(state.panelId, from, target.dataset.ref, chip ? sideOf(chip, e) : true)) {
      render();
      scheduleSave();
      toast('参考顺序已更新：P 编号按新顺序重排，提示词里的 <Picture n> 已自动跟着改写');
    }
  });

  el.addEventListener('dragend', () => {
    dragUrl = '';
    dragKind = '';
    clearMarks();
    el.classList.remove('drop-file');
  });
}

function openPicker(n) {
  if (!n) return;
  const others = displayNodes().filter(x => x.id !== n.id && nodeImages(x).length);
  const exist = new Set(connTo(n.id).map(c => c.from));
  const html = others.length
    ? `<div class="h3-picker-grid">${others.map(x => {
      const m = primaryMedia(x);
      const kind = (m.kind || guessKind(m.url));
      const disabled = exist.has(x.id);
      return `<button class="h3-picker-item" data-pick="${x.id}" ${disabled ? 'disabled style="opacity:.35"' : ''}>
          ${kind === 'audio' ? `<div style="display:grid;place-items:center;height:100%">${ICON.audio}</div>` : `<img src="${esc(thumbUrlFor(m.url, 260))}" data-src="${esc(m.url)}" alt="" loading="lazy" decoding="async">`}
          <span>${esc(nodeTitle(x))}</span></button>`;
    }).join('')}</div>`
    : `<div class="h3-ref-empty">画布上还没有其它素材，先上传一张吧。</div>`;
  const el = document.createElement('div');
  el.className = 'h3-picker';
  el.innerHTML = `<h4>从画布选参考</h4>${html}
    <div style="display:flex;gap:8px;margin-top:12px">
      <button class="h3-primary" data-up>本地上传</button>
      <button class="h3-ghost" data-close>关闭</button>
    </div>`;
  document.body.appendChild(el);
  const r = $('#panel').getBoundingClientRect();
  el.style.left = clamp(r.left, 16, innerWidth - 540) + 'px';
  el.style.top = clamp(r.top + 40, 70, innerHeight - 320) + 'px';

  const close = () => el.remove();
  el.addEventListener('click', e => {
    if (e.target.closest('[data-close]')) { close(); return; }
    if (e.target.closest('[data-up]')) { close(); $('#fileImage').click(); return; }
    const b = e.target.closest('[data-pick]');
    if (b) { connect(b.dataset.pick, n.id); close(); }
  });
  setTimeout(() => document.addEventListener('mousedown', function h(ev) {
    if (!el.contains(ev.target)) { close(); document.removeEventListener('mousedown', h); }
  }), 0);
}

let pendingUploadPos = null;   // 双击空白新建参考图时的落点

async function onFilesPicked(e, kind) {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  await uploadFiles(files, kind);
}

async function uploadFiles(files, kind) {
  if (!files.length) return;
  const genId = state.panelId;
  const linkTo = genId || pendingConnectFrom;
  pendingConnectFrom = '';
  let baseX = 0, baseY = -320;
  if (pendingUploadPos) {
    baseX = Math.round(pendingUploadPos.x - 166);
    baseY = Math.round(pendingUploadPos.y - 122);
    pendingUploadPos = null;
  } else if (linkTo) {
    const g = nodeById(linkTo);
    baseX = Number(g?.x || 0) + 60;
    baseY = Number(g?.y || 0) - 300;
  } else {
    const c = boardCenter();
    baseX = Math.round(c.x - 166);
    baseY = Math.round(c.y - 122);
  }
  const counts = linkTo
    ? (() => { const u = upstreamMedia(linkTo); return { image: u.images.length, video: u.videos.length, audio: u.audios.length }; })()
    : { image: 0, video: 0, audio: 0 };
  let lastId = '';
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const fk = fileKindOf(f) || (kind === 'audio' ? 'audio' : 'image');
    if (linkTo) {
      const cap = fk === 'video' ? MAX_REF_VIDEO : fk === 'audio' ? MAX_REF_AUDIO : MAX_REF_IMAGE;
      if (counts[fk] >= cap) {
        toast(`参考${fk === 'video' ? '视频' : fk === 'audio' ? '音频' : '图'}最多 ${cap} 个，已跳过 ${f.name}`, true);
        continue;
      }
      counts[fk]++;
    }
    try {
      const fd = new FormData();
      fd.append('files', f, f.name);
      const data = await jsonFetch('/api/upload', { method: 'POST', body: fd });
      const name = data.files?.[0]?.comfy_name;
      if (!name) throw new Error('上传失败');
      const url = `/api/view?filename=${encodeURIComponent(name)}&type=input`;
      /* 落点避让：基准位压住已有节点时挪到最近空位（逐个 push，后面的
         自动避开前面的）；基准位本身空着时原样落，不漂移 */
      const spot = freeSpotAt(baseX + i * 340, baseY, 332, 244);
      const node = {
        id: uid(fk === 'audio' ? 'aud' : fk === 'video' ? 'vid' : 'img'),
        type: 'image', x: spot.x, y: spot.y,
        w: 332, h: 244,
        nodeKind: 'asset',   // 上传的就是素材，不是生成节点（用户口径 2026-11-08）
        images: [{ url, kind: fk, name: f.name, origin: 'upload' }],
        name: f.name
      };
      state.nodes.push(node);
      lastId = node.id;
      if (linkTo) state.connections.push({ id: uid('conn'), from: node.id, to: linkTo });
      render(); scheduleSave();
    } catch (err) {
      toast('上传失败：' + err.message, true);
    }
  }
  // 没有正在编辑的节点时，上传完直接选中；图片可继续写提示词，音频只作为参考
  const last = lastId ? nodeById(lastId) : null;
  if (!linkTo && last) {
    state.selId = last.id;
    if (cardKind(last) === 'audio') render();
    else openPanel(last.id);
  }
}

