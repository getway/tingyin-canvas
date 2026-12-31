/* ------------------------------- 排版模板 -------------------------------- */
/* 布局预设：条目在 workflows/_spec/canvas_ui.json，动作仍按 key 分派 */
let LAYOUT_PRESETS = [];

function openLayoutMenu(cx, cy) {
  openContextMenu(cx, cy, LAYOUT_PRESETS.map(t => ({
    label: t.name,
    title: t.tip,
    onClick: () => applyLayout(t.key)
  })));
}

function applyLayout(key) {
  if (key === 'category') layoutCategory();
  else if (key === 'grid') layoutShotGrid();
  else if (key === 'review') layoutShotReview();
  else return;
  state.canvas.settings = { ...(state.canvas.settings || {}), layout: key };
  render();
  fitView({ quiet: true });   // 紧跟一条「已应用 XXX」，两条 toast 叠在一起只会看见后一条
  scheduleSave();
  const preset = LAYOUT_PRESETS.find(t => t.key === key);
  toast('已应用「' + (preset ? preset.name : key) + '」');
}

function shotOrder(a, b) {
  return (episodeRank(a) - episodeRank(b)) || (clipIndexOf(a) - clipIndexOf(b));
}

function groupedShots() {
  const map = new Map();
  state.nodes.filter(isVideoGen).forEach(n => {
    const ep = episodeRank(n);
    if (!map.has(ep)) map.set(ep, []);
    map.get(ep).push(n);
  });
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([ep, list]) => [ep, list.sort(shotOrder)]);
}

const isEpisodeTitle = n => !!n && n.type === 'prompt'
  && /第\s*\d+\s*集/.test(String(n.name || '') + ' ' + String(n.text || ''));

function findEpisodeTitle(ep) {
  if (!(ep > 0) || ep === NO_EPISODE) return null;
  return state.nodes.find(n => isEpisodeTitle(n) && new RegExp('第\\s*' + ep + '\\s*集').test(String(n.name || '') + ' ' + String(n.text || ''))) || null;
}

/* 排版基准不能用「所有节点的最远边」：一个被拖到远空的游离节点就能把分镜网格
   挤到 38000px 之外（实测 64 个镜头的线长中位数因此从 4.2k 涨到 48.5k）。
   先用中位数 + 6×MAD 去掉离群边，再取剩余最大值。 */
function robustMax(values) {
  if (!values.length) return 0;
  const v = values.slice().sort((a, b) => a - b);
  const med = quantileOf(v, 0.5);
  const mad = quantileOf(v.map(x => Math.abs(x - med)), 0.5) || 1;
  const keep = v.filter(x => x <= med + 6 * mad);
  return keep.length ? keep[keep.length - 1] : v[v.length - 1];
}
function layoutContentBounds(exclude) {
  const xs = [], ys = [];
  state.nodes.forEach(n => {
    if (exclude && exclude(n)) return;
    const r = rectOf(n);
    xs.push(r.x + r.w);
    ys.push(r.y + r.h);
  });
  return { x1: robustMax(xs), y1: robustMax(ys) };
}

/* 一个分镜引用素材的横向重心（取中位数，避免单张远端素材带偏） */
function shotRefCenterX(n) {
  const xs = connTo(n.id).map(c => nodeById(c.from)).filter(Boolean).map(o => {
    const r = rectOf(o);
    return r.x + r.w / 2;
  });
  return xs.length ? quantileOf(xs, 0.5) : 0;
}

/* 分类总览：场景上 / 人物左 / 音频跟人物 / 道具右 / 分镜按集网格 */
function layoutCategory() {
  const G = 30;
  const IMG = { w: 332, h: 220 }, AUD = { w: 332, h: 168 };
  const assets = state.nodes.filter(n => !isVideoGen(n) && n.type !== 'prompt' && nodeImages(n).length);
  const prompts = state.nodes.filter(n => n.type === 'prompt');
  const kindOf = n => { const m = nodeImages(n)[0]; return m ? (m.kind || guessKind(m.url)) : 'image'; };
  const nameOf = n => String(n.name || (nodeImages(n)[0] || {}).name || '');

  const audio = assets.filter(n => kindOf(n) === 'audio');
  const imgs = assets.filter(n => kindOf(n) !== 'audio');
  // 显式分类优先，未标注的按文件名猜（兼容老画布）
  const autoName = n => /场景|环境|外景/.test(nameOf(n)) ? 'scene'
    : /四视图|人物|角色|主角/.test(nameOf(n)) ? 'character' : '';
  const catOf = n => n.category || autoName(n);
  const scenes = imgs.filter(n => catOf(n) === 'scene');
  const chars = imgs.filter(n => catOf(n) === 'character');
  const rest = imgs.filter(n => !scenes.includes(n) && !chars.includes(n));
  const hasRoles = scenes.length > 0 || chars.length > 0;
  const props = hasRoles ? rest.filter(n => catOf(n) !== 'other') : [];
  const loose = hasRoles ? rest.filter(n => catOf(n) === 'other') : rest;

  // 大资产库：每列最多 6 个，超出换列，避免拉成 7000px 长条
  const stack = (list, x0, y0, w, h, per) => {
    list.forEach((n, i) => {
      n.x = x0 + Math.floor(i / per) * (w + G);
      n.y = y0 + (i % per) * (h + G);
      n.w = w; n.h = h;
    });
    return list.length ? Math.ceil(list.length / per) * (w + G) - G : 0;
  };

  scenes.forEach((n, i) => { n.x = i * (IMG.w + G); n.y = 0; n.w = IMG.w; n.h = IMG.h; });
  const sceneW = scenes.length ? scenes.length * (IMG.w + G) - G : 0;
  const leftY = scenes.length ? IMG.h + 80 : 0;

  const charsW = stack(chars, 0, leftY, IMG.w, IMG.h, 6);
  const looseW = stack(loose, chars.length ? charsW + G : 0, leftY, IMG.w, IMG.h, 6);
  const audioX = (chars.length ? charsW + G : 0) + (loose.length ? looseW + G : 0);
  const audioW = stack(audio, audioX, leftY, AUD.w, AUD.h, 8);

  const propX = Math.max(sceneW ? sceneW + 200 : 0, audioX + (audio.length ? audioW + 120 : 0), IMG.w + 400);
  const propsW = stack(props, propX, 0, IMG.w, IMG.h, 6);

  const shotX = Math.max(sceneW, audioX + audioW, propX + propsW, IMG.w) + 80;
  const usedTitles = new Set();
  let cursorY = scenes.length ? IMG.h + 20 : 0;

  groupedShots().forEach(([ep, list]) => {
    const title = findEpisodeTitle(ep);
    if (title) {
      title.x = shotX; title.y = cursorY; title.w = 300; title.h = 110;
      usedTitles.add(title.id);
      cursorY += 110 + 24;
    }
    list.forEach((n, i) => {
      n.x = shotX + (i % 5) * 460;
      n.y = cursorY + Math.floor(i / 5) * 280;
      n.w = 430; n.h = 266;
    });
    cursorY += Math.ceil(list.length / 5) * 280 + 100;
  });

  let px = 0;
  prompts.filter(n => !usedTitles.has(n.id)).forEach(n => {
    n.x = px; n.y = cursorY; n.w = 300; n.h = 110;
    px += 330;
  });
}

/* 只排分镜：素材原位不动，分镜按集 5 列网格。
   分集块不再固定从 x=0 起往下堆，而是按「引用素材的横向重心」从左到右排成一排，
   排满一行再换下一行——镜头落在自己素材的下方，连线不再横穿整张画布。 */
function layoutShotGrid() {
  if (!state.nodes.some(isVideoGen)) return;
  const b = layoutContentBounds(n => isVideoGen(n) || isEpisodeTitle(n));
  const COLS = 5, COL = 460, ROW = 280, GAP_TITLE = 134, GAP_BLOCK = 60, GAP_ROW = 40;
  const blocks = groupedShots().map(([ep, list]) => {
    const title = findEpisodeTitle(ep);
    return {
      list, title,
      w: Math.min(list.length, COLS) * COL - (COL - 430),
      h: (title ? GAP_TITLE : 0) + Math.ceil(list.length / COLS) * ROW,
      cx: quantileOf(list.map(shotRefCenterX), 0.5)
    };
  }).sort((a, c) => (a.cx - c.cx));
  const limit = Math.max(b.x1, COLS * COL);
  let sx = 0, sy = b.y1 + 140, sh = 0;
  blocks.forEach(blk => {
    const want = clamp(blk.cx - blk.w / 2, 0, Math.max(0, limit - blk.w));
    let x = Math.max(sx, want);
    if (x + blk.w > limit && sx > 0) {
      sy += sh + GAP_ROW;
      sx = 0; sh = 0; x = 0;
    }
    if (blk.title) {
      blk.title.x = x; blk.title.y = sy; blk.title.w = 300; blk.title.h = 110;
    }
    const top = sy + (blk.title ? GAP_TITLE : 0);
    blk.list.forEach((n, i) => {
      n.x = x + (i % COLS) * COL;
      n.y = top + Math.floor(i / COLS) * ROW;
      n.w = 430; n.h = 266;
    });
    sx = x + blk.w + GAP_BLOCK;
    sh = Math.max(sh, blk.h);
  });
}

/* 只排分镜：素材右侧一列，逐镜一行；分集标题跟着一起排，逐镜检查时知道在第几集 */
function layoutShotReview() {
  const shots = state.nodes.filter(isVideoGen).sort(shotOrder);
  if (!shots.length) return;
  const b = layoutContentBounds(n => isVideoGen(n) || isEpisodeTitle(n));
  const x = b.x1 ? b.x1 + 120 : 0;
  let y = 0, lastEp = null;
  shots.forEach(n => {
    const ep = Number(n.episode || 0);
    if (ep !== lastEp) {
      const title = findEpisodeTitle(ep);
      if (title) { title.x = x; title.y = y; title.w = 300; title.h = 110; y += 134; }
      lastEp = ep;
    }
    n.x = x; n.y = y; n.w = 430; n.h = 266;
    y += 292;
  });
}

/* -------------------------------- 交互 ----------------------------------- */
let drag = null;
let dragWire = null;
let cardResize = null;      // 右下角缩放柄的拖拽状态

/* 交互更新合并到帧末，避免一帧内多次 layout / SVG 重建 */
let frameQueued = false;
let pendView = false, pendWires = false, pendPanel = false;
function scheduleFrame(o) {
  if (!o) o = {};
  if (o.view) pendView = true;
  if (o.wires) pendWires = true;
  if (o.panel) pendPanel = true;
  if (frameQueued) return;
  frameQueued = true;
  requestAnimationFrame(() => {
    frameQueued = false;
    if (pendView) applyView();
    if (pendWires) renderWires();
    if (pendPanel) placePanel();
    pendView = pendWires = pendPanel = false;
  });
}

/* 节点拖动阈值（屏幕 px）：阈值内算点击，手抖 1px 也能打开面板（平移早有
   3px 阈值，节点拖动以前 mousemove 一动就 moved=true）。 */
const DRAG_THRESHOLD_PX = 4;
/* 拖动吸附：离其他节点边/中心线 6 屏幕 px 内吸住并画参考线，Alt 临时禁用。
   世界坐标容差按缩放反补、封顶 24：全景下节点只有几 px，容差不封顶会
   把节点吸到几百 px 外的线上去。 */
const SNAP_SCREEN_PX = 6;
let snapGuideEls = null;
function hideSnapGuides() {
  if (!snapGuideEls) return;
  snapGuideEls.v.style.display = 'none';
  snapGuideEls.h.style.display = 'none';
}
function paintSnapGuides(gx, gy) {
  if (!snapGuideEls) {
    const mk = () => {
      const d = document.createElement('div');
      d.style.cssText = 'position:absolute;pointer-events:none;z-index:6;'
        + 'background:rgba(110,168,255,.85);display:none';
      $('#board').appendChild(d);
      return d;
    };
    snapGuideEls = { v: mk(), h: mk() };
  }
  const s = state.view.s || 1;
  const v = snapGuideEls.v, h = snapGuideEls.h;
  if (gx != null) {
    v.style.display = 'block';
    v.style.left = (state.view.x + gx * s) + 'px';
    v.style.top = '0'; v.style.width = '1px'; v.style.height = '100%';
  } else v.style.display = 'none';
  if (gy != null) {
    h.style.display = 'block';
    h.style.top = (state.view.y + gy * s) + 'px';
    h.style.left = '0'; h.style.height = '1px'; h.style.width = '100%';
  } else h.style.display = 'none';
}
/* 吸附候选线在按下时算好（拖动中其他节点不动）：每节点的左/中/右、上/中/下 */
function snapLinesFor(id) {
  const xs = [], ys = [];
  state.nodes.forEach(o => {
    if (o.id === id) return;
    const r = rectOf(o);
    xs.push(r.x, r.x + r.w / 2, r.x + r.w);
    ys.push(r.y, r.y + r.h / 2, r.y + r.h);
  });
  return { xs, ys };
}
function snapDragPos(d, n, nx, ny) {
  const r = rectOf(n);
  const tol = Math.min(24, SNAP_SCREEN_PX / Math.max(state.view.s || 1, 0.01));
  let bx = null, by = null;
  for (const line of d.snapXs || []) {
    for (const off of [0, r.w / 2, r.w]) {
      const delta = line - (nx + off);
      if (Math.abs(delta) <= tol && (!bx || Math.abs(delta) < Math.abs(bx.delta))) bx = { delta, line };
    }
  }
  for (const line of d.snapYs || []) {
    for (const off of [0, r.h / 2, r.h]) {
      const delta = line - (ny + off);
      if (Math.abs(delta) <= tol && (!by || Math.abs(delta) < Math.abs(by.delta))) by = { delta, line };
    }
  }
  return {
    x: Math.round(nx + (bx ? bx.delta : 0)),
    y: Math.round(ny + (by ? by.delta : 0)),
    gx: bx ? bx.line : null,
    gy: by ? by.line : null
  };
}

/* 拖线悬停提示：目标端口高亮（.h3-port.hot）+ 可连接性（兼容绿框 /
   不兼容红框 + 原因跟随光标）。以前悬停任何节点都只亮 drop-target，
   重复边/成环要松手才知道连不上。 */
let wireHintEl = null;
function clearWireHover() {
  document.querySelectorAll('.h3-node.h3-drop-target').forEach(el => el.classList.remove('h3-drop-target'));
  document.querySelectorAll('.h3-port.hot').forEach(el => el.classList.remove('hot'));
  document.querySelectorAll('.h3-node[data-wire-bad]').forEach(el => {
    el.style.outline = '';
    delete el.dataset.wireBad;
  });
  if (wireHintEl) wireHintEl.hidden = true;
}
function paintWireHover(hoverId, from, to, reverse, cx, cy) {
  clearWireHover();
  if (!wireHintEl) {
    wireHintEl = document.createElement('div');
    wireHintEl.style.cssText = 'position:fixed;z-index:90;pointer-events:none;'
      + 'background:rgba(28,28,33,.94);border:1px solid rgba(255,255,255,.22);'
      + 'color:#fff;font-size:12px;padding:4px 9px;border-radius:7px;white-space:nowrap';
    document.body.appendChild(wireHintEl);
  }
  let text = '松手在空白处新建并连接';
  let bad = false;
  if (hoverId) {
    const reason = connectReason(from, to);
    const el = document.getElementById('n_' + hoverId);
    if (reason) {
      bad = true;
      text = reason + '，松手不会连接';
      if (el) { el.dataset.wireBad = '1'; el.style.outline = '2px solid rgba(255,92,92,.85)'; }
    } else {
      text = '松手完成连线';
      if (el) {
        el.classList.add('h3-drop-target');
        const port = el.querySelector(reverse ? '.h3-port.out' : '.h3-port.in');
        if (port) port.classList.add('hot');
      }
    }
  }
  wireHintEl.textContent = text;
  wireHintEl.style.borderColor = bad ? 'rgba(255,92,92,.65)' : 'rgba(255,255,255,.22)';
  wireHintEl.style.left = (cx + 14) + 'px';
  wireHintEl.style.top = (cy + 16) + 'px';
  wireHintEl.hidden = false;
}

function bindBoard() {
  const board = $('#board');

  /* 手势收尾只认 window 的 mouseup —— 但 mouseup 会丢：Alt+Tab / 点开别的窗口 /
     系统弹窗（选文件、确认框）/ 拖到窗口外松手。丢一次之后 drag 永远非空，
     接下来鼠标**不按键**也照样平移画布、拖节点，用户看到的就是「画布卡死/自己乱飘」，
     怎么点都不对（2026-11-29 用户：「画布经常卡死」；实测 blur 后 view 被一路拖走，
     #board 的 .panning 也一直挂着）。
     三个来源都要收：窗口失焦、页面切到后台、以及「mousemove 报 buttons=0 却还挂着拖拽」。 */
  function releaseGestures() {
    const wasMoved = !!(drag && drag.moved);
    if (dragWire) {
      dragWire = null;
      clearWireHover();
      renderWires();
    }
    hideSnapGuides();
    cardResize = null;
    drag = null;
    board.classList.remove('panning');
    if (wasMoved) scheduleSave();    // 已经拖到新位置了，别让它留在内存里
  }
  window.addEventListener('blur', releaseGestures);
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseGestures(); });

  board.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    const nodeEl = e.target.closest('.h3-node');
    const port = e.target.closest('.h3-port');
    const wireHit = e.target.closest('[data-wire]');

    if (wireHit) {
      state.wireSel = state.wireSel === wireHit.dataset.wire ? '' : wireHit.dataset.wire;
      renderWires();
      return;
    }
    if (port && nodeEl) {
      e.preventDefault();
      const n = nodeById(nodeEl.dataset.id);
      if (!n) return;
      dragWire = { from: n.id, reverse: port.dataset.port === 'in', d: '' };
      return;
    }
    if (e.target.closest('[data-resize]') && nodeEl) {
      e.preventDefault();
      const n = nodeById(nodeEl.dataset.id);
      if (!n) return;
      const size = cardSize(n);
      cardResize = { id: n.id, sx: e.clientX, sy: e.clientY, w: size.w, h: size.h, moved: false };
      return;
    }
    if (nodeEl) {
      const n = nodeById(nodeEl.dataset.id);
      if (!n) return;
      const p0 = screenToWorld(e.clientX, e.clientY);
      /* 多选批量拖动（多选补丁层）时被抓节点归这里、其余归补丁层
         按同一位移走：吸附只挪被抓的那个会把整组相对位置扯歪，故多选不吸附 */
      const msel = window.__msel && window.__msel.selection ? window.__msel.selection() : [];
      const multi = msel.length > 1 && msel.indexOf(n.id) >= 0;
      const lines = multi ? { xs: [], ys: [] } : snapLinesFor(n.id);
      drag = {
        id: n.id, dx: p0.x - n.x, dy: p0.y - n.y, moved: false,
        sx: e.clientX, sy: e.clientY, multi,
        snapXs: lines.xs, snapYs: lines.ys,
        isBtn: !!e.target.closest('button')
      };
      return;
    }
    if (e.target.closest('.h3-fab') || e.target.closest('.h3-empty-in')) return;
    state.wireSel = '';
    drag = { pan: true, sx: e.clientX, sy: e.clientY, ox: state.view.x, oy: state.view.y, moved: false };
    board.classList.add('panning');
  });

  window.addEventListener('mousemove', e => {
    /* 没有按键却还挂着拖拽 = 收尾那次 mouseup 丢了（见 releaseGestures 的注释）。
       真拖拽时 buttons 一定非 0，所以这里不会误伤正常拖动。 */
    if ((drag || dragWire || cardResize) && e.buttons === 0) releaseGestures();
    lastWorld = screenToWorld(e.clientX, e.clientY);
    if (dragWire) {
      const n = nodeById(dragWire.from);
      if (!n) { dragWire = null; return; }
      const anchor = portPoint(n, dragWire.reverse ? 'in' : 'out');
      const w = lastWorld;
      dragWire.d = dragWire.reverse ? wirePathD(w, anchor) : wirePathD(anchor, w);
      const hoverEl = e.target.closest('.h3-node');
      /* 源节点自身也算悬停：connectReason 给「不能连到自己」，比误报空白新建准 */
      const hoverId = hoverEl ? hoverEl.dataset.id : '';
      if (hoverId !== (dragWire.hover || '')) {
        dragWire.hover = hoverId;
        const from = dragWire.reverse ? hoverId : dragWire.from;
        const to = dragWire.reverse ? dragWire.from : hoverId;
        paintWireHover(hoverId, from, to, dragWire.reverse, e.clientX, e.clientY);
      } else if (wireHintEl && !wireHintEl.hidden) {
        wireHintEl.style.left = (e.clientX + 14) + 'px';
        wireHintEl.style.top = (e.clientY + 16) + 'px';
      }
      scheduleFrame({ wires: true });
      return;
    }
    if (cardResize) {
      const n = nodeById(cardResize.id);
      if (!n) { cardResize = null; return; }
      const s = state.view.s || 1;
      const w = clamp(cardResize.w + (e.clientX - cardResize.sx) / s, 160, 1600);
      const h = clamp(cardResize.h + (e.clientY - cardResize.sy) / s, 100, 1600);
      n.cardW = Math.round(w);
      n.cardH = Math.round(h);
      cardResize.moved = true;
      // 只改当前卡片的内联尺寸，够跟手；松手再整卡重绘（角标/播放条要重新定位）
      const el = document.getElementById('n_' + n.id);
      const media = el && el.querySelector('.h3-media');
      if (media) { media.style.width = n.cardW + 'px'; media.style.height = n.cardH + 'px'; }
      scheduleFrame({ wires: true, panel: true });
      return;
    }
    if (!drag) return;
    if (drag.pan) {
      drag.moved = drag.moved || Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) > 3;
      state.view.x = drag.ox + (e.clientX - drag.sx);
      state.view.y = drag.oy + (e.clientY - drag.sy);
      scheduleFrame({ view: true, panel: true });
      return;
    }
    const n = nodeById(drag.id);
    if (!n) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
    }
    const p = screenToWorld(e.clientX, e.clientY);
    let nx = Math.round(p.x - drag.dx);
    let ny = Math.round(p.y - drag.dy);
    if (e.altKey || drag.multi) {
      hideSnapGuides();
    } else {
      const snapped = snapDragPos(drag, n, nx, ny);
      nx = snapped.x; ny = snapped.y;
      paintSnapGuides(snapped.gx, snapped.gy);
    }
    n.x = nx;
    n.y = ny;
    const el = document.getElementById('n_' + n.id);
    if (el) el.style.transform = `translate3d(${n.x}px,${n.y}px,0)`;
    scheduleFrame({ wires: true, panel: true });
  });

  window.addEventListener('mouseup', e => {
    if (cardResize) {
      const moved = cardResize.moved;
      const n = nodeById(cardResize.id);
      cardResize = null;
      if (moved && n) {
        // n.w/n.h 是含标题栏的整框尺寸，排版器按它占位；同步一份避免再排版时错位
        n.w = n.cardW;
        n.h = n.cardH + 24;
        renderNodes();
        scheduleSave();
      }
      return;
    }
    if (dragWire) {
      const wire = dragWire;
      dragWire = null;
      clearWireHover();
      renderWires();
      const tgt = e.target.closest('.h3-node');
      if (tgt) {
        if (tgt.dataset.id !== wire.from) {
          if (wire.reverse) connect(tgt.dataset.id, wire.from);
          else connect(wire.from, tgt.dataset.id);
        }
        return;
      }
      // 松手在空白：就地新建并自动连上
      if (e.target.closest('.h3-panel, .h3-pop, .h3-ctx, .h3-createmenu, .h3-fab, .h3-top, .h3-side')) return;
      openWireDropMenu(e.clientX, e.clientY, wire);
      return;
    }
    if (!drag) return;
    const wasPan = drag.pan;
    const moved = drag.moved;
    const isBtn = !!drag.isBtn;
    const id = drag.id;
    drag = null;
    hideSnapGuides();
    $('#board').classList.remove('panning');
    if (wasPan) {
      if (!moved) { closePanel(); state.selId = ''; paintSelection(); }
      return;
    }
    if (!moved && id && !isBtn) { openPanel(id); }
    else if (moved) scheduleSave();
  });

  board.addEventListener('wheel', e => {
    if (e.target.closest('.h3-panel') || e.target.closest('.h3-pop')) return;
    e.preventDefault();
    // 连续缩放（对数步长），比固定 1.1/0.9 更跟手
    const dy = e.ctrlKey ? e.deltaY * 3 : e.deltaY;
    const k = clamp(Math.exp(-dy * 0.0012), 0.82, 1.22);
    zoomAt(e.clientX, e.clientY, k);
  }, { passive: false });

  board.addEventListener('dblclick', e => {
    const wireHit = e.target.closest('[data-wire]');
    if (wireHit) { removeConnection(wireHit.dataset.wire); return; }
    if (e.target.closest('.h3-node') || e.target.closest('.h3-panel')) return;
    if (e.target.closest('.h3-fab') || e.target.closest('.h3-empty-in')) return;
    openCreateMenu(e.clientX, e.clientY);
  });

  board.addEventListener('contextmenu', e => {
    if (e.target.closest('input, textarea, .h3-panel, .h3-pop')) return;
    e.preventDefault();
    closeCreateMenu();
    const wireHit = e.target.closest('[data-wire]');
    if (wireHit) { wireContextMenu(wireHit.dataset.wire, e.clientX, e.clientY); return; }
    const nodeEl = e.target.closest('.h3-node');
    if (nodeEl) { nodeContextMenu(nodeEl.dataset.id, e.clientX, e.clientY); return; }
    boardContextMenu(e.clientX, e.clientY);
  });

  // 节点内交互
  nodeLayer.addEventListener('click', e => {
    const el = e.target.closest('.h3-node'); if (!el) return;
    const n = nodeById(el.dataset.id); if (!n) return;
    e.stopPropagation();
    if (e.target.closest('[data-resize]')) return;
    if (e.target.closest('[data-prompt-fold]')) {
      if (promptOpenIds.has(n.id)) promptOpenIds.delete(n.id); else promptOpenIds.add(n.id);
      renderNodes();
      return;
    }
    if (e.target.closest('[data-del]')) { deleteNode(n.id); return; }
    if (e.target.closest('[data-fit]')) { state.selId = n.id; renderNodes(); fitTo(n); return; }
    if (e.target.closest('[data-expand]')) { const m = videoResultOf(n); if (m) openLightbox(m.url, 'video'); return; }
    if (e.target.closest('[data-hist]')) {
      // 图片节点：直接开面板的「生成历史」，在一排缩略图里换最终版
      if (cardKind(n) === 'image') {
        openPanel(n.id);
        setTimeout(() => {
          const box = $('#panelHistory');
          if (box && !box.hidden) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 80);
        return;
      }
      // 只有 1 个版本时没有可比对的，直接打开面板看生成历史
      if (segVersions(n).length > 1) openCompare(n, []);
      else { openPanel(n.id); toast('当前只有 1 个版本，再出片会保留成新版本'); }
      return;
    }
    if (e.target.closest('[data-save-node]')) { saveVideoNode(n); return; }
    if (e.target.closest('.h3-scrub')) { seekInline(el, e.clientX); return; }
    if (e.target.closest('[data-play]')) { playInline(el, n); return; }
    if (e.target.closest('[data-port]')) return;
    openPanel(n.id);
  });

  /* 播放条拖动定位：pointerdown 自己接手，别再让板层当成拖画布 */
  nodeLayer.addEventListener('pointerdown', e => {
    const scrub = e.target.closest('.h3-scrub');
    if (!scrub) return;
    const el = scrub.closest('.h3-node'); if (!el) return;
    const v = el.querySelector('video');
    if (!v || !isFinite(v.duration) || v.duration <= 0) return;
    e.stopPropagation();
    e.preventDefault();
    seekInline(el, e.clientX);
    const move = ev => seekInline(el, ev.clientX);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  nodeLayer.addEventListener('dblclick', e => {
    if (e.target.closest('[data-resize]')) return;
    const el = e.target.closest('.h3-node'); if (!el) return;
    const n = nodeById(el.dataset.id); if (!n) return;
    const m = cardKind(n) === 'video' ? videoResultOf(n) : primaryMedia(n);
    if (m) openLightbox(m.url, cardKind(n) === 'video' ? 'video' : 'image');
  });
}

/* 播放条状态同步：图标随 paused 切换 + 播放中控件常驻（不靠 hover 才看得见）。
   用户 2026-12-07：「这个播放没有暂停吗」——以前能切但图标死写三角，看不出可暂停。 */
function syncPlayUI(el, v) {
  const btn = el.querySelector('[data-play]');
  if (btn) {
    const want = v.paused ? 'play' : 'pause';
    // renderNodes 每次都会调到这里，同一图标不重复写 innerHTML（避免无谓重建 svg）
    if (btn.dataset.icon !== want) { btn.dataset.icon = want; btn.innerHTML = ICON[want]; }
  }
  el.classList.toggle('playing', !v.paused);
}

function playInline(el, n) {
  const v = el.querySelector('video');
  if (!v) return;
  if (v.paused) {
    const p = v.play();
    if (p && p.catch) p.catch(() => { });
  } else {
    v.pause();
  }
  // on* 赋值不会叠加监听；loop / 外部 play 也能把图标拉回正确状态
  v.onplay = () => syncPlayUI(el, v);
  v.onpause = () => syncPlayUI(el, v);
  v.ontimeupdate = () => {
    const bar = el.querySelector('.h3-scrub i'); const dot = el.querySelector('.h3-scrub b');
    const t = el.querySelector('[data-time]');
    const pct = (v.currentTime / (v.duration || 1)) * 100;
    if (bar) bar.style.width = pct + '%';
    if (dot) dot.style.left = pct + '%';
    if (t) t.textContent = v.currentTime.toFixed(1) + 's';
  };
  syncPlayUI(el, v);
}

/* 进度条定位：点击/拖动。画布是 CSS transform 缩放，getBoundingClientRect 与
   clientX 同在屏幕坐标系，比例可直接用。 */
function seekInline(el, clientX) {
  const v = el.querySelector('video');
  const scrub = el.querySelector('.h3-scrub');
  if (!v || !scrub || !isFinite(v.duration) || v.duration <= 0) return;
  const r = scrub.getBoundingClientRect();
  const pct = clamp((clientX - r.left) / Math.max(1, r.width), 0, 1);
  v.currentTime = pct * v.duration;
  const bar = scrub.querySelector('i'); const dot = scrub.querySelector('b');
  const t = el.querySelector('[data-time]');
  if (bar) bar.style.width = (pct * 100) + '%';
  if (dot) dot.style.left = (pct * 100) + '%';
  if (t) t.textContent = v.currentTime.toFixed(1) + 's';
}

function fitTo(n) {
  const b = boardRect();
  const r = rectOf(n);
  const s = clamp(Math.min((b.width - 160) / r.w, (b.height - 200) / r.h), 0.3, 1.6);
  state.view.s = s;
  state.view.x = b.width / 2 - (r.x + r.w / 2) * s;
  state.view.y = b.height / 2 - (r.y + r.h / 2) * s;
  applyView(); placePanel();
}

/* 连线校验口径（与补丁层 canvas-asset-bridge.js::linkReason 同一套理由文案）：
   返回 '' 表示可以连。基线以前只防重复边、允许成环——执行图成环会让上游
   参考素材自引用，资产桥早就拦了，拖线这条路却能绕过去。 */
function connectReason(from, to) {
  if (!from || !to) return '连线端点无效';
  if (from === to) return '不能连到自己';
  if (state.connections.some(c => c.from === from && c.to === to)) return '这条连线已存在';
  const adj = new Map();
  state.connections.forEach(c => {
    if (!adj.has(c.from)) adj.set(c.from, []);
    adj.get(c.from).push(c.to);
  });
  const seen = new Set([to]);
  const stack = [to];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === from) return '这条连线会造成循环';
    (adj.get(cur) || []).forEach(nx => { if (!seen.has(nx)) { seen.add(nx); stack.push(nx); } });
  }
  return '';
}
function connect(from, to) {
  const reason = connectReason(from, to);
  if (reason) { toast(reason, reason !== '这条连线已存在'); return false; }
  state.connections.push({ id: uid('conn'), from, to });
  render(); scheduleSave();
  toast('已连接');
  return true;
}
/* 带「撤销」按钮的 toast：#toast 本体 pointer-events:none，按钮自己开回来。
   普通 toast() 写 textContent 会把按钮一并清掉，不会残留。 */
function toastUndo(msg, onUndo) {
  const t = $('#toast');
  t.textContent = msg;
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = '撤销';
  b.style.cssText = 'pointer-events:auto;margin-left:10px;padding:2px 10px;'
    + 'border-radius:6px;border:1px solid rgba(255,255,255,.4);'
    + 'background:transparent;color:#fff;cursor:pointer;font:inherit';
  b.onclick = () => {
    clearTimeout(toast._t);
    t.classList.remove('show');
    onUndo();
  };
  t.appendChild(b);
  t.classList.remove('err');
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 6000);
}
/* 删连线（双击 / 右键菜单 / 选中后 Delete 都走这里）：删完给 6 秒撤销窗口，
   恢复的是原连线对象（id 与位置不变）；Ctrl+Z 撤销栈照旧可用。
   以前双击直接删、无任何提示，第一步操作时撤销栈还没有前态，等于不可恢复。 */
function removeConnection(id) {
  const idx = state.connections.findIndex(c => c.id === id);
  if (idx < 0) return;
  const conn = state.connections[idx];
  state.connections.splice(idx, 1);
  state.wireSel = '';
  render(); scheduleSave();
  toastUndo('已删除连线', () => {
    if (state.connections.some(c => c.id === conn.id
      || (c.from === conn.from && c.to === conn.to))) return;
    state.connections.splice(Math.min(idx, state.connections.length), 0, conn);
    render(); scheduleSave();
    toast('已恢复连线');
  });
}
function deleteNode(id) {
  const n = nodeById(id);
  if (!n) return;
  const title = nodeTitle(n);
  /* 站内确认框（补丁层 canvas-dialog.js 提供 siteConfirm）。原生 confirm 是浅色
     系统框，压在深色画布上很割裂；补丁层没加载时仍退回 confirm，不会点了没反应。 */
  const ask = window.siteConfirm
    ? window.siteConfirm({
      title: '删除节点',
      message: `删除节点「${title}」？相关连线会一起移除。`,
      note: '删除后可用 Ctrl+Z 撤销。',
      okText: '确定删除', danger: true
    })
    : Promise.resolve(confirm(`删除节点「${title}」？相关连线会一起移除。`));
  ask.then(ok => { if (ok) removeNodeAt(id); });
}
function removeNodeAt(id) {
  state.nodes = state.nodes.filter(x => x.id !== id);
  state.connections = state.connections.filter(c => c.from !== id && c.to !== id);
  if (state.panelId === id) closePanel();
  if (state.selId === id) state.selId = '';
  render(); scheduleSave();
}

