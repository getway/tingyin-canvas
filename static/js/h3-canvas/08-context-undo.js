/* ------------------------------- 右键菜单 -------------------------------- */
let ctxEl = null;
let nodeClipboard = null;
let lastWorld = null;   // 鼠标最后一次的世界坐标；没动过鼠标时粘贴落到画布中心
let pendingConnectFrom = '';

function closeContextMenu() { if (ctxEl) ctxEl.hidden = true; }

function openContextMenu(cx, cy, items) {
  if (!items || !items.length) return;
  if (!ctxEl) {
    ctxEl = document.createElement('div');
    ctxEl.className = 'h3-ctx';
    ctxEl.hidden = true;
    document.body.appendChild(ctxEl);
    ctxEl.addEventListener('mousedown', e => e.stopPropagation());
    ctxEl.addEventListener('click', e => {
      const b = e.target.closest('[data-ctx-i]');
      if (!b) return;
      const item = (ctxEl._items || [])[Number(b.dataset.ctxI)];
      closeContextMenu();
      if (item && item.onClick) item.onClick();
    });
  }
  ctxEl._items = items;
  ctxEl.innerHTML = items.map((it, i) => it.sep
    ? '<div class="h3-ctx-sep"></div>'
    : `<button class="h3-ctx-item${it.danger ? ' danger' : ''}" data-ctx-i="${i}" title="${esc(it.title || it.label)}" ${it.disabled ? 'disabled' : ''}><span>${esc(it.label)}</span>${it.kbd ? `<em>${esc(it.kbd)}</em>` : ''}</button>`
  ).join('');
  ctxEl.hidden = false;
  ctxEl._openedAt = Date.now();
  const w = ctxEl.offsetWidth, h = ctxEl.offsetHeight;
  ctxEl.style.left = clamp(cx, 8, innerWidth - w - 8) + 'px';
  ctxEl.style.top = clamp(cy, 8, innerHeight - h - 8) + 'px';
}

function boardContextMenu(cx, cy) {
  const p = screenToWorld(cx, cy);
  /* 顶部工具条：上传 / 保存到我的资产 / 添加节点 /
     撤销 Ctrl+Z / 重做 Shift+Ctrl+Z / 粘贴 Ctrl+V。画布特有项收进「添加节点」分组。 */
  openContextMenu(cx, cy, [
    { label: '上传', title: '上传图片/音频/视频素材（走文件选择器，按类型落素材卡）', onClick: () => { pendingUploadPos = p; addImageNode(); } },
    { label: '保存到我的资产', title: '把选中节点的最终媒体入资产库（按内容去重）', onClick: () => saveNodeToAssets() },
    { sep: true },
    { label: '添加节点', title: '新建各类节点', onClick: () => openCreateMenu(cx, cy) },
    { sep: true },
    { label: '撤销', kbd: 'Ctrl Z', disabled: undoStack.length < 2, onClick: () => canvasUndo() },
    { label: '重做', kbd: 'Shift+Ctrl Z', disabled: !redoStack.length, onClick: () => canvasRedo() },
    { label: '粘贴', kbd: 'Ctrl V', disabled: !hasClipNode(), onClick: () => pasteNodeAt(p) },
    { sep: true },
    { label: '整理布局', onClick: () => tidyLayout() },
    { label: '适配视图', kbd: '0', onClick: () => fitView() },
    { label: '保存', kbd: 'Ctrl S', onClick: () => saveNow() }
  ]);
}

function openNodeMetaDialog(nodeId) {
  const n = nodeById(nodeId);
  if (!n) return;
  const prev = document.getElementById('h3MetaDlg');
  if (prev) prev.remove();

  const btnCss = 'padding:6px 12px;border-radius:9px;border:1px solid #2a2f37;background:#0f1216;color:#c9ced6;cursor:pointer;font:12px system-ui';
  const dlg = document.createElement('div');
  dlg.id = 'h3MetaDlg';
  dlg.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.45);display:grid;place-items:center';
  dlg.innerHTML = `<div style="width:380px;background:#15181d;border:1px solid #2a2f37;border-radius:14px;padding:18px;color:#e8eaed;font:13px/1.6 system-ui">
    <div style="font-weight:600;margin-bottom:12px">重命名 / 分类</div>
    <input id="h3MetaName" maxlength="24" value="${esc(String(n.title || ''))}" placeholder="节点名称（留空用默认名）"
      style="width:100%;box-sizing:border-box;background:#0f1216;border:1px solid #2a2f37;border-radius:9px;color:#e8eaed;padding:9px 11px;outline:none">
    <div style="margin:14px 0 8px;opacity:.65">分类（用于「分类总览」排版）</div>
    <div id="h3MetaCats" style="display:flex;gap:8px;flex-wrap:wrap">
      <button data-cat="" style="${btnCss}">无</button>
      ${NODE_CATEGORIES.map(c => `<button data-cat="${c.key}" style="${btnCss}">${c.label}</button>`).join('')}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px">
      <button id="h3MetaCancel" style="${btnCss}">取消</button>
      <button id="h3MetaOk" style="${btnCss};border-color:#4a7dff;background:#24406e;color:#dce6ff">保存</button>
    </div>
  </div>`;

  const paint = () => {
    dlg.querySelectorAll('[data-cat]').forEach(b => {
      const on = (b.dataset.cat || '') === (n._metaCat || '');
      b.style.borderColor = on ? '#4a7dff' : '#2a2f37';
      b.style.background = on ? '#24406e' : '#0f1216';
      b.style.color = on ? '#dce6ff' : '#c9ced6';
    });
  };
  n._metaCat = n.category || '';
  paint();

  dlg.querySelectorAll('[data-cat]').forEach(b => {
    b.onclick = () => { n._metaCat = b.dataset.cat || ''; paint(); };
  });
  dlg.querySelector('#h3MetaCancel').onclick = () => { delete n._metaCat; dlg.remove(); };
  dlg.querySelector('#h3MetaOk').onclick = () => {
    const name = dlg.querySelector('#h3MetaName').value.trim();
    if (name) n.title = name.slice(0, 24); else delete n.title;
    if (n._metaCat) n.category = n._metaCat; else delete n.category;
    delete n._metaCat;
    dlg.remove();
    render();
    scheduleSave();
    toast('已更新节点信息');
  };
  dlg.addEventListener('mousedown', e => { if (e.target === dlg) { delete n._metaCat; dlg.remove(); } });
  document.body.appendChild(dlg);
  const input = dlg.querySelector('#h3MetaName');
  input.focus();
  input.select();
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') dlg.querySelector('#h3MetaOk').click();
    if (e.key === 'Escape') dlg.querySelector('#h3MetaCancel').click();
  });
}

/* VOSR2 放大拆成「提交」与「收尾」两段：
   - runVosr2：菜单入口，两段连跑，行为与以前完全一致；
   - submitVosr2：上传 → compose 组装 → 提交任务 → 记 pending，返回 {taskId,...}；
   - finishVosr2：等任务 → 落新节点 → 清 pending → 重绘存盘。
   agent 通道（canvas-agent.js 的 media.upscale）用后两个：提交立刻回 task_id，
   收尾放页面后台跑（localStorage pending 兜底，刷新也能接回）。

   2026-11-25 目录重整：旧工具 id（up/ 前缀那三个，随 608d9ab 模板占位化删除）
   已全部失效，现行目录唯一的放大条目是
   builtin/upscale-vosr2-seedvr2 —— 只吃图片，唯一的旋钮是输出长边 c_long_side
   （1024–8192，step 64），放大倍数由模板里的数学节点按「长边 ÷ 原图长边」现算。
   所以提交前先量原图，把 scale 换算成目标长边；视频没有放大条目，如实报错。 */

/* scale → 目标长边：原图长边 × 倍数，按 64 步长取整后夹进目录允许的区间 */
function upscaleLongSide(w, h, scale) {
  const base = Math.max(Number(w) || 0, Number(h) || 0);
  if (!base) return 4096;                       // 量不到尺寸吃模板默认（4K）
  const step = 64;
  const target = Math.round(base * Number(scale) / step) * step;
  return Math.min(8192, Math.max(1024, target));
}

/* 量原图 → 组装放大请求体（右键「放大图片…」与画布工具 media.upscale 共用一份）
   `n` 只是用来取节点上选的渠道：放大是新任务，得跟原节点打同一台机器。

   2026-12-09 用户「图片和视频放大默认用 kandinsky」：应用与档位不再写死，
   从「设置 → 画布工具」的绑定读（image.upscale / video.upscale）。倍数档按
   scale 在绑定声明的档位清单里挑数值最接近的一档，长边档仍按原图长边 × 倍数
   算像素 —— 换绑一条工作流不必改这里一行代码。 */
async function composeUpscaleBody(url, scale, n, kind) {
  const comfyName = await uploadToComfy(url, n);
  const isVideo = kind === 'video';
  const slotId = isVideo ? 'video.upscale' : 'image.upscale';
  const links = window.__toolLinks;
  const binding = links && typeof links.sync === 'function' ? links.sync(slotId) : null;
  const appId = (binding && binding.app && binding.app.id) || '';
  if (!appId) throw new Error(isVideo ? '视频放大还没绑应用（设置 → 画布工具）'
                                       : '图片放大还没绑应用（设置 → 画布工具）');
  const values = { source: comfyName };
  const tierParam = (binding && binding.tiers_param) || '';
  const tiersKind = (binding && binding.tiers_kind) || 'long_side';
  const tiers = (binding && binding.tiers) || [];
  if (tierParam) {
    if (tiersKind === 'factor') {
      /* 倍数枚举：倍数档的值长什么样由绑定自己声明（'x2' / '2' 都有），
         从 tiers 里挑一个「数值最接近想要的倍数」的档，原样传，不转数字。
         硬编码 'x'+factor 会把纯数字档（视频超分 c_scale_factor）配成非法值。 */
      const factor = Number(scale) === 3 ? 4 : 2;
      const pick = (tiers || []).map(function (v) {
        return { v: v, n: Number(String(v).replace(/^x/i, '')) || 0 };
      }).sort(function (a, b) {
        return Math.abs(a.n - factor) - Math.abs(b.n - factor);
      })[0];
      values[tierParam] = pick ? pick.v : (tiers[0] || '');
    } else {
      let size = null;
      try { size = await fetchImageSize(url); } catch (e) { /* 量不到吃默认长边 */ }
      values[tierParam] = upscaleLongSide(size && size.w, size && size.h, scale);
    }
  }
  const plan = await jsonFetch('/api/canvas/resources/compose', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      class: isVideo ? 'video' : 'image', tool: appId, values: values
    })
  });
  if (!plan || !plan.body) throw new Error('放大工具没有组装出请求');
  if (plan.body) plan.body.channel_id = channelOf(n);
  return plan;
}

function upscaleBindingLabel(isVideo, factor) {
  const slotId = isVideo ? 'video.upscale' : 'image.upscale';
  const links = window.__toolLinks;
  const binding = links && typeof links.sync === 'function' ? links.sync(slotId) : null;
  const raw = String((binding && binding.app && (binding.app.label || binding.app.name)) || '').trim();
  if (!raw) return `放大 ×${factor}`;
  return /×\d|\b\d+x\b/i.test(raw) ? raw : `${raw} ×${factor}`;
}

async function submitVosr2(nodeId, scale, url) {
  const n = nodeById(nodeId);
  if (!n || !url) throw new Error('这个节点还没有可放大的素材');
  const kind = guessKind(url);
  if (kind === 'audio') throw new Error('音频不支持分辨率放大');
  const isVideo = kind === 'video';
  // 放大只认 ×2 / ×3：菜单与 agent 同口径，越界落 2
  const factor = Number(scale) === 3 ? 3 : 2;
  const label = upscaleBindingLabel(isVideo, factor);
  /* 先落占位卡，再去上传底图 + 组装请求（这两步本身就要几秒）：
     只在新生成的占位卡上显示「生成中」，绝不把原节点也标成生成中。 */
  const out = addUpscalePlaceholder(n, factor, isVideo, label);
  setRunning(out.id, true);
  render();
  scheduleSave();
  try {
    const plan = await composeUpscaleBody(url, factor, n, kind);
    plan.body.client_id = CLIENT_ID;
    const task = await jsonFetch('/api/canvas-comfy-tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(plan.body)
    });
    addVosr2Pending({
      taskId: task.task_id, nodeId: n.id, outId: out.id, scale: factor,
      kind: kind, label: label, startedAt: Date.now()
    });
    return { taskId: task.task_id, nodeId: n.id, outId: out.id, scale: factor,
             kind: kind, label: label, done: !!task.done };
  } catch (err) {
    /* 提交都没成，占位卡不能留在画布上冒充「在跑」 */
    dropUpscalePlaceholder(out.id);
    throw err;
  }
}

async function finishVosr2(taskId, onDone) {
  const list = loadVosr2Pending();
  const info = list.find(x => x.taskId === taskId);
  const nodeId = info ? info.nodeId : '';
  const factor = info ? info.scale : 2;
  const isVideo = info ? (info.kind === 'video') : false;
  const outId = info && info.outId ? info.outId : '';
  const label = (info && info.label) || upscaleBindingLabel(isVideo, factor);
  const n = info ? nodeById(info.nodeId) : null;
  /* 有新占位卡时只在新卡上显示生成中，不再把原节点也标成生成中 */
  const showRun = !outId && n && isVideoGen(n);
  if (showRun) setRunning(n.id, true);
  if (outId) setRunning(outId, true);
  try {
    const st = await jsonFetch('/api/canvas-comfy-tasks/' + encodeURIComponent(taskId));
    if (st.status === 'failed') throw new Error(st.error || '放大失败');
    const result = st.status === 'succeeded' ? (st.result || {}) : await waitTask(taskId, runProgressHook(outId));
    if (!n) throw new Error('放大任务的原节点已经不在画布上');
    placeVosr2Result(n, result, factor, isVideo, outId, label);
    if (typeof onDone === 'function') { try { onDone(n.id); } catch (e) { } }
    toast(`${label} 完成`);
  } catch (err) {
    dropUpscalePlaceholder(outId);
    throw err;
  } finally {
    clearVosr2Pending(taskId);
    if (showRun) setRunning(n.id, false);
    if (outId) setRunning(outId, false);
    render();
    scheduleSave();
  }
}

async function runVosr2(nodeId, scale, url) {
  const n = nodeById(nodeId);
  if (!n || !url) return toast('这个节点还没有可放大的素材', true);
  const kind = guessKind(url);
  if (kind === 'audio') return toast('音频不支持分辨率放大', true);
  const factor = Number(scale) === 3 ? 3 : 2;
  const isVideo = kind === 'video';
  const label = upscaleBindingLabel(isVideo, factor);
  toast(`${label}（已创建新节点）…`);
  let taskId = '';
  let outId = '';
  try {
    const submitted = await submitVosr2(nodeId, scale, url);
    taskId = submitted.taskId;
    outId = submitted.outId || '';
    const result = await waitTask(taskId, runProgressHook(outId));
    placeVosr2Result(n, result, factor, isVideo, outId, submitted.label || label);
    clearVosr2Pending(taskId);
    render();
    scheduleSave();
    toast(`${submitted.label || label} 完成`);
  } catch (err) {
    if (taskId) clearVosr2Pending(taskId);
    dropUpscalePlaceholder(outId);
    toast('放大失败：' + err.message, true);
  } finally {
    if (outId) setRunning(outId, false);
  }
}

function nodeContextMenu(id, cx, cy) {
  const n = nodeById(id);
  if (!n) return;
  const items = [];
  const kind = cardKind(n);
  const media = nodeImages(n)[0];
  if (kind === 'video' || n.type === 'prompt') {
    items.push({ label: '打开编辑', onClick: () => openPanel(id) });
  } else if (media) {
    items.push({ label: '预览素材', onClick: () => openLightbox(media.url, media.kind || guessKind(media.url)) });
  }
  if (isVideoGen(n)) {
    items.push({
      label: '复制提示词',
      onClick: () => {
        const text = promptOf(n) || '';
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => toast('提示词已复制'), () => toast('复制失败', true));
        else toast('浏览器不允许写剪贴板', true);
      }
    });
  }
  if (media && !isVideoGen(n)) {
    items.push({
      label: '复制素材链接',
      onClick: () => {
        const url = location.origin + media.url;
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(() => toast('素材链接已复制'), () => toast('复制失败', true));
      }
    });
  }
  /* 2026-11-29 用户「生成节点以及素材增加下载或打开文件夹，方便快速找到资源」。
     生成节点的成片在 videoResultOf（视频）/ primaryMedia（图片），不在 nodeImages[0]；
     统一取一次，两处入口共用。下载走 TingyinSave（系统另存为），定位走 /api/reveal。 */
  const resultMedia = (kind === 'video' && isVideoGen(n)) ? videoResultOf(n) : (media || primaryMedia(n));
  if (resultMedia && resultMedia.url) {
    items.push({ sep: true });
    items.push({
      label: '下载素材',
      title: '把这条节点的结果存到本地（弹系统另存为）',
      onClick: () => {
        const ext = (resultMedia.kind || guessKind(resultMedia.url)) === 'video' ? '.mp4'
          : (resultMedia.kind || guessKind(resultMedia.url)) === 'audio' ? '.mp3' : '.png';
        const name = (nodeTitle(n) || 'media').replace(/[\\/:*?"<>|]/g, '_') + ext;
        if (window.TingyinSave) window.TingyinSave.url(resultMedia.url, name);
        else toast('下载能力未加载，请刷新页面', true);
      }
    });
    items.push({
      label: '打开文件夹',
      title: '在本机文件管理器里定位这个素材文件',
      onClick: () => {
        if (window.TingyinSave && window.TingyinSave.reveal) window.TingyinSave.reveal(resultMedia.url);
        else toast('打开文件夹能力未加载，请刷新页面', true);
      }
    });
  }
  /* 放大入口：图片与视频现在都能放大（2026-12-09 用户），背后应用由
     「设置 → 画布工具」的 image.upscale / video.upscale 绑定决定，默认 kandinsky。 */
  const upMedia = (kind === 'video' && isVideoGen(n)) ? videoResultOf(n) : (media || null);
  const upKind = upMedia && (upMedia.kind || guessKind(upMedia.url));
  if (upMedia && (upKind === 'image' || upKind === 'video')) {
    items.push({ sep: true });
    items.push({
      label: (upKind === 'video' ? '视频' : '图片') + '放大 ×2',
      onClick: () => runVosr2(id, 2, upMedia.url)
    });
    items.push({
      label: (upKind === 'video' ? '视频' : '图片') + '放大 ×3',
      onClick: () => runVosr2(id, 3, upMedia.url)
    });
  }
  items.push({ label: '重命名 / 分类…', onClick: () => openNodeMetaDialog(id) });
  items.push({ label: '复制节点', kbd: 'Ctrl C', onClick: () => copyNode(id) });
  items.push({ label: '粘贴到此处', kbd: 'Ctrl V', disabled: !hasClipNode(), onClick: () => pasteNodeAt(screenToWorld(cx, cy)) });
  items.push({ label: '保存到我的资产', title: '把这条节点的最终媒体入资产库（按内容去重）', disabled: !((cardKind(n) === 'video' ? videoResultOf(n) : primaryMedia(n))?.url), onClick: () => saveNodeToAssets(id) });
  items.push({ label: '单独适配', onClick: () => fitTo(n) });
  items.push({ sep: true });
  items.push({ label: '删除节点', danger: true, onClick: () => deleteNode(id) });
  openContextMenu(cx, cy, items);
}

function wireContextMenu(id, cx, cy) {
  const conn = state.connections.find(c => c.id === id);
  if (!conn) return;
  const a = nodeById(conn.from), b = nodeById(conn.to);
  openContextMenu(cx, cy, [
    { label: '选中这条连线', onClick: () => { state.wireSel = id; renderWires(); } },
    { label: '删除连线', danger: true, kbd: 'Del', onClick: () => removeConnection(id) },
    { sep: true },
    { label: a && b ? `${nodeTitle(a)} → ${nodeTitle(b)}` : '这条连线', disabled: true }
  ]);
}

function openWireDropMenu(cx, cy, wire) {
  const p = screenToWorld(cx, cy);
  /* 松手在空白 = 就地新建并自动连上：每一项都必须真连上。旧版反向「新建视频
     片段」与正向「新建提示词节点」只建不连，用户拖了线却得到一个孤节点。 */
  const spawn = (make) => () => {
    const n = make(p.x, p.y);
    if (!n) return;
    if (wire.reverse) connect(n.id, wire.from);
    else connect(wire.from, n.id);
  };
  openContextMenu(cx, cy, wire.reverse
    ? [
      {
        label: '上传参考图并连接', onClick: () => {
          pendingConnectFrom = wire.from;
          pendingUploadPos = p;
          $('#fileImage').click();
        }
      },
      { label: '新建提示词节点并连接', onClick: spawn(addPromptNodeAt) },
      { label: '新建视频片段并连接', onClick: spawn(addVideoNodeAt) }
    ]
    : [
      { label: '新建视频片段并连接', onClick: spawn(addVideoNodeAt) },
      { label: '新建图片生成并连接', onClick: spawn((x, y) => addImageGenNodeAt(x, y)) },
      { label: '新建提示词节点并连接', onClick: spawn(addPromptNodeAt) }
    ]);
}

const NODE_CLIP_KEY = 'h3.nodeClipboard';
const NODE_CLIP_API = '/api/clipboard';
let nodeClipAt = 0;       // 内存副本的时间戳，用来和 localStorage / 服务端比新旧
let serverClip = null;    // 最近一次从服务端读到的剪贴板（右键菜单可用性用）

/* ------------------------------ 撤销 / 重做 ------------------------------ */
/* 内存快照版：节点 + 连线 + 分组的深拷贝，右键菜单 / Ctrl+Z / Shift+Ctrl+Z 触发。
   覆盖建删节点、连线、拖动、改提示词等一切 state 变化；不入 _versions（那是
   手动永久留档），也不依赖 _backups（那是保存前自动留的服务端备份）。
   上限 40 步，够覆盖一次排版/整理的全部中间态。
   分组（settings.canvasGroups，补丁层 canvas-groups.js 的唯一真源）必须一起进
   快照：删掉组内节点后分组补丁会把成员摘掉、空组整组消失，只恢复 nodes 的话
   节点回来了却不在组里（2026-12-18 审查）。groups 为 null 表示当时还没有
   canvasGroups 这个键，恢复时要把键删掉，而不是留一份后来的分组。 */
const undoStack = [];
const redoStack = [];
const UNDO_LIMIT = 40;

function snapGroups() {
  const set = state.canvas && state.canvas.settings;
  return set && Array.isArray(set.canvasGroups) ? set.canvasGroups : null;
}
function snapState() {
  return JSON.stringify({ nodes: state.nodes, connections: state.connections, groups: snapGroups() });
}
function undoPush() {
  const snap = snapState();
  if (undoStack[undoStack.length - 1] === snap) return;
  undoStack.push(snap);
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  redoStack.length = 0;
}
function undoApply(snap) {
  const data = JSON.parse(snap);
  state.nodes = data.nodes;
  state.connections = data.connections;
  if ('groups' in data && state.canvas) {
    if (!state.canvas.settings || typeof state.canvas.settings !== 'object') state.canvas.settings = {};
    if (Array.isArray(data.groups)) state.canvas.settings.canvasGroups = data.groups;
    else delete state.canvas.settings.canvasGroups;
  }
  if (state.panelId && !nodeById(state.panelId)) { state.panelId = ''; $('#panel').hidden = true; }
  if (state.selId && !nodeById(state.selId)) state.selId = '';
  render(); scheduleSave();
}
function canvasUndo() {
  if (undoStack.length < 2) return toast(undoStack.length ? '已经退到最早一步' : '没有可撤销的操作', true);
  redoStack.push(undoStack.pop());              // 当前态进重做栈
  undoApply(undoStack[undoStack.length - 1]);   // 回到上一步
  toast('已撤销（Ctrl+Z 继续 / Shift+Ctrl+Z 重做）');
}
function canvasRedo() {
  if (!redoStack.length) return toast('没有可重做的操作', true);
  const snap = redoStack.pop();
  undoStack.push(snap);
  undoApply(snap);
  toast('已重做');
}

/* --------------------------- 保存到我的资产 ------------------------------ */
/* 生成参数快照：入库时随提示词一起带走，资产页能按模型/尺寸/种子回看这一版。
   只收标量（模型 / 尺寸 / 步数 / 种子 / 时长 / 工作流名）；整份 workflow JSON
   留在画布与跑片快照里，不往资产库塞。 */
function genParamsOf(n, media) {
  const gen = { kind: cardKind(n) };
  const seed = media && media.seed != null ? media.seed : '';
  if (isVideoGen(n)) {
    const seg = segOf(n, false) || {};
    Object.assign(gen, {
      model: 'H3 视频', engine: n.minimaxEngine || 'comfyui',
      workflow: n.workflow || VIDEO_TPL, seed,
      duration: Number(seg.duration || n.duration || 0) || 0,
      aspect_ratio: seg.aspectRatio || n.aspectRatio || '',
      megapixels: Number(seg.megapixels || n.megapixels || 0) || 0
    });
  } else if (isVoiceGen(n)) {
    const last = (Array.isArray(n.history) ? n.history[n.history.length - 1] : null) || {};
    Object.assign(gen, {
      model: last.model || voiceToolLabel(n),
      workflow: (n.customModel && n.customModel.id) || n.workflow || VOICE_TPL,
      seed: last.seed != null ? last.seed : seed
    });
  } else {
    const model = imageModelOf(n);
    const d = imgDims(aspectOf(n), imgLongOf(n));
    Object.assign(gen, {
      model: (media && media.model) || model.label,
      model_key: (media && media.modelKey) || model.key,
      workflow: model.workflow, steps: model.steps,
      width: d.w, height: d.h,
      aspect_ratio: aspectOf(n),
      count: clamp(Number(n.imgCount || 1), 1, 4),
      seed
    });
    /* 跑片快照里不再记放大倍数：出图链路已经没有这一步（2026-11-29 撤掉自动放大）。
       历史快照里留着的 upscale 字段不动，它记录的是当时真发生过的事。 */
  }
  Object.keys(gen).forEach(k => {
    const v = gen[k];
    if (v === '' || v === null || v === undefined) delete gen[k];
  });
  return gen;
}

/* 同一地址在版本池 / 历史里记着更完整的信息（这版的提示词、种子、模型），
   封面对象往往只有 url/kind/name；取富记录，别把「当前提示词」当成这一版的。 */
function richMediaOf(n, media) {
  const url = mediaUrl(media);
  if (!url) return media || {};
  const seg = segOf(n, false);
  const pool = []
    .concat(imageVersions(n))
    .concat(Array.isArray(n.history) ? n.history : [])
    .concat(seg && Array.isArray(seg.results) ? seg.results : []);
  const hit = pool.find(m => mediaUrl(m) === url && (m.prompt || m.seed != null || m.model));
  return hit ? { ...media, ...hit, url } : media;
}

/* 「保存到我的资产」：把选中节点（或面板正开着的节点）的最终媒体入资产库。
   走 /api/hooks/capture：服务端按 sha1 去重，重复保存不产生第二条记录。
   入库会带上这一版的提示词与生成参数（meta.gen），资产页可直接回看。
   url 用 /api/view 或 /assets 前缀，服务端 resolve_local_media 都能解析到磁盘文件。 */
async function saveNodeToAssets(nodeId) {
  const n = nodeById(nodeId || state.selId || state.panelId);
  if (!n) return toast('先选中一个节点，再保存到我的资产', true);
  const raw = cardKind(n) === 'video' ? videoResultOf(n) : primaryMedia(n);
  const url = mediaUrl(raw);
  if (!url) return toast(`「${nodeTitle(n)}」还没有可保存的媒体`, true);
  const media = richMediaOf(n, raw);
  const name = String(media.name || n.name || n.title || nodeTitle(n)) || '未命名素材';
  const prompt = String(media.prompt || promptOf(n) || '').trim();
  toast('正在保存到我的资产…');
  try {
    const data = await jsonFetch('/api/hooks/capture', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url, source: 'canvas', name,
        prompt,
        tags: ['画布'],
        gen: genParamsOf(n, media)
      })
    });
    const a = data.asset || {};
    toast(a.id ? `已入资产库「${a.name || name}」` : '已保存到我的资产');
  } catch (err) {
    toast('保存失败：' + err.message, true);
  }
}

/* 复制一个节点时把它的一级上游素材一起带走：分镜节点的图片都挂在上游 output 上，
   只复制节点本身的话，粘到另一块画布就只剩提示词、图全丢。 */
function clipGraph(id) {
  const root = nodeById(id);
  if (!root) return null;
  const ids = new Set([id]);
  if (isGen(root)) {
    connTo(id).forEach(c => {
      const src = nodeById(c.from);
      if (src && !isGen(src)) ids.add(src.id);
    });
  }
  const nodes = state.nodes.filter(n => ids.has(n.id)).map(clipboardPayload);
  const connections = state.connections
    .filter(c => ids.has(c.from) && ids.has(c.to))
    .map(c => JSON.parse(JSON.stringify(c)));
  return { v: 2, at: Date.now(), from: CANVAS_ID, anchor: id, nodes, connections };
}

/* 复制要「完整」：提示词、图片/视频版本池、工作流与参数都跟着走；
   _pending / running / 进度这类运行期字段不带，粘过来是干净的待生成节点。 */
function clipboardPayload(n) {
  const copy = JSON.parse(JSON.stringify(n));
  /* _clipTask：补丁层复制运行中节点时附带的「任务认领」（见 canvas-clip-deps.js），
     粘出来的新节点必须干净，不带任何运行期痕迹。 */
  ['_pending', 'running', 'error', 'progress', 'taskId', '_clipTask'].forEach(k => { delete copy[k]; });
  return copy;
}

function clipNodeCount(box) {
  if (!box) return 0;
  if (Array.isArray(box.nodes)) return box.nodes.filter(n => n && n.type).length;
  return box.node && box.node.type ? 1 : 0;
}
function localClipBox() {
  try {
    const raw = localStorage.getItem(NODE_CLIP_KEY);
    if (!raw) return null;
    const box = JSON.parse(raw);
    return clipNodeCount(box) ? box : null;
  } catch (e) { return null; }
}
function memoryClipBox() {
  if (!nodeClipboard) return null;
  return {
    v: 2, at: nodeClipAt, from: CANVAS_ID, anchor: nodeClipboard.id,
    nodes: [nodeClipboard], connections: []
  };
}
function newestClip(list) {
  return list.filter(Boolean).sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))[0] || null;
}
function hasClipNode() {
  return !!(localClipBox() || memoryClipBox() || (serverClip && clipNodeCount(serverClip)));
}

/* 服务端副本：两个窗口分别用 127.0.0.1 / localhost、或一个在无痕窗口里时，
   localStorage 根本不同源，只有走服务端才拿得到对方刚复制的节点。 */
async function refreshClipPresence() {
  try {
    const res = await fetch(NODE_CLIP_API, { cache: 'no-store' });
    if (!res.ok) return;
    const box = (await res.json()).clipboard;
    serverClip = clipNodeCount(box) ? box : null;
  } catch (e) { }
}
async function readClipBox() {
  let best = newestClip([localClipBox(), memoryClipBox()]);
  try {
    const res = await fetch(NODE_CLIP_API, { cache: 'no-store' });
    if (res.ok) {
      const box = (await res.json()).clipboard;
      if (clipNodeCount(box)) {
        serverClip = box;
        if (!best || (Number(box.at) || 0) >= (Number(best.at) || 0)) best = box;
      }
    }
  } catch (e) { }
  return best;
}

function copyNode(id) {
  /* 补丁层接管复制（canvas-clip-deps.js，基线偏移 AGENTS §7.1 第 16 处）：
     复制前让用户选「仅选中节点 / 连同全部上游依赖」，并把进行中的任务抄进剪贴板。
     补丁缺席（老页面）时照旧走下面这份「单节点 + 一级上游素材」。 */
  if (window.__clipDeps && typeof window.__clipDeps.copy === 'function'
    && window.__clipDeps.copy([id])) return;
  const box = clipGraph(id);
  if (!box) return;
  nodeClipboard = box.nodes[0];   // localStorage 写失败时的兜底
  nodeClipAt = box.at;
  try {
    localStorage.setItem(NODE_CLIP_KEY, JSON.stringify(box));
  } catch (e) { }
  // 双写服务端；失败不影响本地粘贴
  fetch(NODE_CLIP_API, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(box)
  }).catch(() => { });
  const root = box.nodes[0];
  const refs = box.nodes.length - 1;
  const media = box.nodes.reduce((sum, n) => sum + nodeImages(n).length, 0);
  const text = String(promptOf(root) || root.text || '').trim();
  const bits = [];
  if (refs) bits.push('带 ' + refs + ' 个上游素材');
  if (media) bits.push(media + ' 张素材');
  if (text) bits.push(text.length + ' 字提示词');
  toast('已复制' + (KIND_LABEL[cardKind(root)] || '节点')
    + (bits.length ? ' · ' + bits.join(' · ') : '') + '（可粘贴到其他窗口/画布）');
}

async function pasteNodeAt(p) {
  const box = await readClipBox();
  const list = box
    ? (Array.isArray(box.nodes) && box.nodes.length ? box.nodes : (box.node ? [box.node] : []))
    : [];
  if (!list.length) return toast('剪贴板里没有节点：先点中节点按 Ctrl+C', true);
  const at = p || boardCenter();
  const anchorId = box.anchor || list[0].id;
  const anchorOld = list.find(n => n.id === anchorId) || list[0];
  const ax = Number(anchorOld.x || 0), ay = Number(anchorOld.y || 0);
  const map = new Map();
  const added = [];
  let clipNo = Number(nextClipNo());
  let voiceNo = Number(nextVoiceId().slice(4));
  list.forEach(src => {
    const n = clipboardPayload(src);
    if (n.type === 'minimax') {
      n.id = 'H3-C' + String(clipNo++).padStart(2, '0');
      (n.segments || []).forEach(s => { s.id = uid('seg'); s.result = null; s.results = []; });
      if (n.segments?.length) n.selectedSegmentId = n.segments[0].id;
    } else if (n.type === 'prompt') {
      n.id = uid('prompt');
    } else if (n.type === 'voice') {
      n.id = 'tts-' + String(voiceNo++).padStart(2, '0');
    } else {
      n.id = uid('img');
    }
    n.x = Math.round(at.x + (Number(n.x || 0) - ax));
    n.y = Math.round(at.y + (Number(n.y || 0) - ay));
    if (!n.w) n.w = 332;
    if (!n.h) n.h = 244;
    map.set(src.id, n.id);
    added.push(n);
  });
  /* 整组一起避开已有节点（内部相对布局不动）：按整组包围盒找最近空位，
     反复粘贴同一份不会叠在原来的位置、也不会压住邻居半张卡。 */
  if (added.length) {
    const bx = Math.min(...added.map(n => n.x));
    const by = Math.min(...added.map(n => n.y));
    const bw = Math.max(...added.map(n => n.x + (Number(n.w) || 332))) - bx;
    const bh = Math.max(...added.map(n => n.y + (Number(n.h) || 244))) - by;
    const spot = freeSpotAt(bx, by, bw, bh);
    added.forEach(n => { n.x += spot.x - bx; n.y += spot.y - by; });
  }
  state.nodes.push(...added);
  (box.connections || []).forEach(c => {
    const from = map.get(c.from), to = map.get(c.to);
    if (!from || !to) return;
    state.connections.push({ ...c, id: uid('c'), from, to });
  });
  /* 补丁层：副本带着复制时仍在跑的任务（_clipTask）就接回同一条任务，
     进度与产物继续长在新节点上（canvas-clip-deps.js；§7.1 第 16 处）。 */
  try {
    if (window.__clipDeps && typeof window.__clipDeps.afterPaste === 'function') {
      window.__clipDeps.afterPaste(added, map, box);
    }
  } catch (e) { /* 补丁层出错不影响粘贴本身 */ }
  const rootNew = map.get(anchorId) || added[0].id;
  state.selId = rootNew;
  /* 多选集跟随新节点（2026-12-18 QA）：不跟的话粘贴完按 Delete/拖动
     还作用在旧选中集上。补丁层 __msel.set 只收活节点，基线偏移见 AGENTS §7.1。 */
  try {
    if (window.__msel && window.__msel.set) window.__msel.set(added.map(n => n.id));
  } catch (e) { /* 多选补丁没加载时单选照旧 */ }
  render(); scheduleSave(); openPanel(rootNew);
  const refs = added.length - 1;
  toast('已粘贴' + (KIND_LABEL[cardKind(nodeById(rootNew))] || '节点')
    + (refs ? ' 和 ' + refs + ' 个上游素材' : ''));
}

window.addEventListener('focus', () => { refreshClipPresence(); });

/* -------------------------------- 键盘 ----------------------------------- */
window.addEventListener('keydown', e => {
  // 正在输入时不抢快捷键：input/textarea、contenteditable（提示词框就是可编辑 div）
  // 以及它们的任何子节点都算「在输入框里」
  const ae = document.activeElement;
  const inField = !!ae && (
    /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName || '')
    || ae.isContentEditable
    || !!ae.closest?.('[contenteditable="true"], .h3-prompt-editor')
  );
  if (e.key === 'Escape') {
    if (ctxEl && !ctxEl.hidden) { closeContextMenu(); return; }
    if (dragWire) {
      dragWire = null;
      clearWireHover();
      renderWires();
      return;
    }
    if (!$('#verModal').hidden) { closeVersionPrompt(); return; }
    if (!$('#compareModal').hidden) { closeCompare(); return; }
    if (!$('#opLogModal').hidden) { closeOpLog(); return; }
    if (!$('#verHistModal').hidden) { closeVerHist(); return; }
    if (!$('#popover').hidden) { $('#popover').hidden = true; return; }
    if (!$('#lightbox').hidden) { closeLightbox(); return; }
    if (state.panelId) { closePanel(); return; }
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveNow(); return; }
  if (inField) return;
  // 撤销 / 重做（右键菜单也有这两项）
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    e.shiftKey ? canvasRedo() : canvasUndo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); canvasRedo(); return; }
  // 页面上有选中文字时让浏览器照常复制，别抢成「复制节点」
  const selectedText = String((window.getSelection && window.getSelection().toString()) || '');
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && state.selId && !selectedText) {
    e.preventDefault();
    copyNode(state.selId);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
    e.preventDefault();
    pasteNodeAt(lastWorld || boardCenter());
    return;
  }
  // 节点删除只走右键菜单 / 卡片按钮：键盘 Delete、Backspace 一律不删节点
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.wireSel) { removeConnection(state.wireSel); return; }
  if (e.key === '=' || e.key === '+') { zoomAt(innerWidth / 2, innerHeight / 2, 1.15); }
  if (e.key === '-') { zoomAt(innerWidth / 2, innerHeight / 2, 0.87); }
  if (e.key === '0') { fitView(); }
  const step = e.shiftKey ? 10 : 1;
  const cur = nodeById(state.selId);
  if (cur && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    if (e.key === 'ArrowLeft') cur.x -= step;
    if (e.key === 'ArrowRight') cur.x += step;
    if (e.key === 'ArrowUp') cur.y -= step;
    if (e.key === 'ArrowDown') cur.y += step;
    renderNodes(); renderWires(); placePanel(); scheduleSave();
  }
});

