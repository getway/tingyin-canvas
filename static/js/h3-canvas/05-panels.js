/* -------------------------------- 面板渲染 -------------------------------- */
let panelOpenTimer = null;
let panelH = 0;   // 面板高度缓存，避免每帧 offsetHeight 强制布局

function openPanel(nodeId) {
  const n = nodeById(nodeId);
  if (!n) return;
  state.panelId = nodeId;
  state.selId = nodeId;
  state.segId = '';
  panelH = 0;
  $('#panel').hidden = false;
  applyPanelSizing();
  renderPanel();
  paintSelection();
  placePanel();
}
function closePanel() {
  state.panelId = '';
  $('#panel').hidden = true;
  $('#popover').hidden = true;
  const vxPop = document.getElementById('voiceExPop');
  if (vxPop) vxPop.hidden = true;
  paintSelection();
}

function renderPanel() {
  const n = nodeById(state.panelId);
  if (!n) return;
  const kind = cardKind(n);
  const prompt = promptOf(n);

  /* 工具栏 */
  const tools = [];
  if (kind === 'video') {
    tools.push(toolBtn('upload', ICON.video, '上传参考'));
    tools.push(toolBtn('pick', ICON.image, '画布参考'));
    tools.push(toolBtn('audio', ICON.audio, '参考音频'));
    tools.push(toolBtn('template', ICON.text, '六段式'));
    tools.push(promptSourceSelect());
    tools.push(toolBtn('expand', ICON.sparkle, '扩写'));
    tools.push(toolBtn('adapt', ICON.sparkle, 'H3 适配'));
    tools.push(toolBtn('camera', ICON.camera, '运镜'));
  } else if (kind === 'image') {
    tools.push(toolBtn('upload', ICON.image, '上传'));
    tools.push(toolBtn('pick', ICON.image, '画布参考'));
    tools.push(toolBtn('template', ICON.text, '提示词模板'));
    tools.push(toolBtn('expand', ICON.sparkle, '扩写'));
    tools.push(toolBtn('style', ICON.camera, '风格'));
  } else if (isVoiceGen(n)) {
    tools.push(toolBtn('audio', ICON.audio, '上传音色'));
    tools.push(toolBtn('pick', ICON.image, '画布参考'));
    /* 音色示例（音色设计类工具的 examples.prompts）：点开小菜单，填入或复制。
       按钮是否出现由菜单渲染时按目录条目动态判断（没有示例的工具点了也白点，
       干脆不摆）。 */
    tools.push(toolBtn('voiceex', ICON.sparkle, '音色示例'));
  } else {
    tools.push(toolBtn('template', ICON.text, '六段式'));
  }
  $('#panelTools').innerHTML = tools.join('');
  const busy = promptTaskRunning.get(n.id);
  if (busy) {
    const busyBtn = $('#panelTools [data-tool="' + busy.act + '"]');
    if (busyBtn) {
      busyBtn.disabled = true;
      const label = busyBtn.querySelector('span');
      if (label) label.textContent = busy.label;
    }
  }
  const panelLabel = isAssetNode(n) ? '素材 · ' : '';
  $('#panelTitle').textContent = panelLabel + nodeTitle(n);
  $('#panelTitle').title = $('#panelTitle').textContent;

  /* 参考缩略图 */
  const up = upstreamMedia(n.id);
  renderRefStrip(n, true);

  /* 生成历史（视频镜头才有） */
  renderHistory(n, kind);

  /* 上一次失败原因：留一条可点击复制的记录 */
  const errBox = $('#panelError');
  if (errBox) {
    if (n.runError) {
      errBox.hidden = false;
      errBox.textContent = '生成失败：' + n.runError;
      errBox.title = '点击复制错误信息';
    } else {
      errBox.hidden = true;
      errBox.textContent = '';
      errBox.title = '';
    }
  }

  /* 提示词（<Picture N> / <Video N> / <Audio N> 在框内渲染成 chip） */
  const box = $('#promptBox');
  const sig = ['picture', 'video', 'audio'].map(k => promptRefUrls(n, k).join('|')).join('#');
  const sigChanged = promptRefSig.has(n.id) && promptRefSig.get(n.id) !== sig;
  promptRefSig.set(n.id, sig);
  if (promptTextOf(box) !== prompt || sigChanged) setPromptText(n, prompt);
  const undoBtn = $('#undoAdapt');
  if (undoBtn) {
    undoBtn.hidden = !(n._promptBeforeAdapt && n._promptBeforeAdapt !== prompt);
    /* 同一个按钮兜住扩写和适配，文案跟着最后一次任务走 */
    undoBtn.textContent = n._promptBeforeTask === 'expand' ? '撤销扩写' : '撤销适配';
  }
  if ($('#panel').classList.contains('sized')) {
    // 面板被手动缩放后，输入框撑满剩余空间（内部滚动）
    box.style.height = '';
  } else {
    box.style.height = 'auto';
    box.style.height = Math.min(Math.max(box.scrollHeight + 4, 118), innerHeight * 0.36) + 'px';
  }
  updatePromptFoot();

  /* 底部胶囊 */
  const modelPill = $('#modelPill');
  const paramPill = $('#paramPill');
  if (n.type === 'longform') {
    modelPill.innerHTML = `<b>长视频 · 整曲</b><span style="opacity:.55">分段编排 · 本地</span><span class="h3-caret">▾</span>`;
    modelPill.title = '按段长自动切分整曲，逐段 H3 生成后对齐拼接（配方在服务端 longform_recipes）';
    paramPill.textContent = `段长 ${Number(n.targetSeconds || 12)}s · ${aspectOf(n)}`;
    renderRefPill(n, up);
  } else if (kind === 'video') {
    const wfMeta = H3_VIDEO_WORKFLOWS.find(w => w.name === (n.workflow || VIDEO_TPL));
    const wfShort = wfMeta ? wfMeta.short : String(n.workflow || VIDEO_TPL).replace(/^canvas\//, '').replace(/\.json$/, '');
    modelPill.innerHTML = `<b>MiniMax H3</b><span style="opacity:.55">${esc(wfShort)} · 本地</span><span class="h3-caret">▾</span>`;
    modelPill.title = `本地 H3 工作流：${n.workflow || VIDEO_TPL}`;
    paramPill.textContent = `${aspectOf(n)} · ${h3Pixels(mpOf(n))} · ${durationOf(n)}s`;
    renderRefPill(n, up);
  } else if (isVoiceGen(n)) {
    /* 音频节点不止音色克隆：音乐生成（text-to-music）空手就能跑、只有时长/歌词参数。
       胶囊文案按目录条目与契约 declaration 走，不按工具名写死某一类。 */
    const row = voiceModelRow(n);
    const needRef = voiceNeedsRef(n, row);
    const toolName = voiceToolLabel(n, row);
    modelPill.innerHTML = `<b>${esc(toolName)}</b><span style="opacity:.55">本地 · ${needRef ? '参考音色' : '音乐生成'}</span>`;
    modelPill.title = (row && row.label) || VOICE_TOOL.label || (n.workflow || VOICE_TPL);
    const durSecs = voiceDurationOf(n, row);
    paramPill.textContent = needRef
      ? (up.audios.length ? `参考音色 ${up.audios.length} 条` : '未接参考音色')
      : (durSecs ? `时长 ${durSecs}s` : '音乐生成');
    renderRefPill(n, up);
  } else if (kind === 'image') {
    const im = imageModelOf(n);
    const editing = isEditModel(im);
    modelPill.innerHTML = `<b>${esc(im.label)}</b><span class="h3-caret">▾</span>`;
    modelPill.title = `${im.workflow} · ${editing ? '图生图（需要一张底图）' : '文生图'} · ComfyUI 工作流（执行端在提交时选，可能是本机或云端）`;
    const ar = aspectOf(n);
    const longNow = imgLongOf(n);
    const d = imgDims(ar, longNow);
    paramPill.textContent = `${ar} · ${d.w}×${d.h}`;
    if (editing && (ar === '原图' || !longNow)) {
      /* 「保持原图比例」/「清晰度原图」的 d 要量底图真实像素才算得出（见 runImage），
         这里先把 pill 标成「随底图」，异步量到后回填真实换算尺寸——不能显示
         imgDims 的兜底 1024×1024，否则用户以为原图档没生效（2026-11-28 用户截图）。 */
      const target = paramPill;
      target.textContent = ar === '原图'
        ? (longNow > 0 ? `原图 · 长边 ${longNow}` : '原图 · 随底图')
        : `${ar} · 随底图`;
      const upSrc = upstreamMedia(n.id);
      const src = (upSrc.images[0] && upSrc.images[0].url) || finalImageUrl(n) || '';
      fetchImageSize(src).then(size => {
        if (!size || !size.w || !size.h || !target.isConnected) return;
        // 用户可能已经又改了比例/清晰度，别拿旧值覆盖
        if (aspectOf(n) !== ar || imgLongOf(n) !== longNow) return;
        let r = size.w / size.h;
        if (ar !== '原图') {
          const [rw, rh] = String(ar).split(':').map(Number);
          if (rw && rh) r = rw / rh;
        }
        const L = longNow > 0 ? longNow : Math.min(Math.max(size.w, size.h), 4096);
        const real = fitDims(r, L);
        if (real) target.textContent = `${ar} · ${real.w}×${real.h}`;
      });
    }
    renderRefPill(n, up);
  } else {
    modelPill.innerHTML = `<b>提示词节点</b>`;
    paramPill.textContent = '纯文本';
    const refPill = $('#refPill');
    if (refPill) {
      refPill.style.color = '';
      refPill.title = '';
      refPill.style.display = 'none';
    }
  }
  $('#runBtn').disabled = kind === 'text' || (isVoiceGen(n) && voiceNeedsRef(n) && !up.audios.length);
  $('#runBtn').classList.toggle('busy', !!(state.running[n.id]));
  paintPanelRun(n.id);
  panelH = 0;
  placePanel();
  /* 画面风格一行归 canvas-style.js 管（弹窗、词表都在那边）；这里只喊一声，
     让它自己决定显示/隐藏与当前生效值。组件没加载是正常情况（测试页没有它）。 */
  try { if (window.__styleKit) window.__styleKit.syncPanel(n, kind); } catch (e) { /* 组件缺失 */ }
}

/* 参考计数胶囊：增删参考后要跟着变，抽出来给 renderRefStrip 复用 */
function renderRefPill(n, up) {
  const pill = $('#refPill');
  if (!pill || !n) return;
  const kind = cardKind(n);
  if (kind === 'video') {
    const parts = [];
    if (up.images.length) parts.push(`${up.images.length}图`);
    if (up.videos.length) parts.push(`${up.videos.length}视`);
    if (up.audios.length) parts.push(`${up.audios.length}音`);
    const over = overRefLimit(up);
    pill.textContent = over.length
      ? `参考超限 ${over.join(' ')}`
      : `参考 ${up.total}${parts.length ? ' · ' + parts.join('/') : ''}`;
    // 纯红 #ff5c5c 在暗底小字号上刺眼得厉害，换柔和的珊瑚色，语义还是"超限"
    pill.style.color = over.length ? 'var(--h3-warn)' : '';
    pill.title = over.length ? 'H3 上限：图 9 / 视频 3 / 音频 3，合计 15' : '';
    pill.style.display = '';
    return;
  }
  if (isVoiceGen(n)) {
    /* 音乐生成（audio.ttm）不吃参考素材：参考计数整颗收起来，不把「缺失」挂成红灯 */
    if (!voiceNeedsRef(n)) {
      pill.style.color = '';
      pill.title = '';
      pill.style.display = 'none';
      return;
    }
    const ok = up.audios.length > 0;
    pill.style.color = ok ? '' : 'var(--h3-warn)';
    pill.title = '音色克隆需要一条参考音频（3-15 秒；本节点只用第一条）';
    pill.textContent = ok ? `参考音色 · ${up.audios.length} 条` : '参考音色 · 缺失';
    pill.style.display = '';
    return;
  }
  if (kind === 'image') {
    const editing = isEditModel(imageModelOf(n));
    pill.style.color = '';
    pill.title = '';
    if (!editing) { pill.style.display = 'none'; return; }
    const hasUp = up.images.length > 0;
    const hasOwn = nodeImages(n).length > 0;
    pill.textContent = hasUp ? '底图 · 已连线' : hasOwn ? '底图 · 本节点图片' : '底图 · 缺失';
    pill.style.color = (hasUp || hasOwn) ? '' : 'var(--h3-danger)';
    pill.title = '图片编辑需要一张底图：连线一张图片，或先上传';
    pill.style.display = '';
    return;
  }
  pill.style.display = 'none';
}

/* 参考缩略图条：新增 / 删除 / 拖动换序后立刻重画，不用关掉面板再打开。
   内容没变就跳过重建（面板打开时每帧都会调到，避免白折腾 DOM、打断拖拽） */
let lastRefSig = '';
function renderRefStrip(n, force) {
  const el = $('#panelRefs');
  if (!el) return;
  if (!n) { el.innerHTML = ''; lastRefSig = ''; return; }
  const up = upstreamMedia(n.id);
  const sig = n.id + '|' + upstreamRefList(n.id).map(r => `${r.kind}:${r.url}:${r.name}`).join('|');
  renderRefPill(n, up);
  if (!force && sig === lastRefSig) return;
  lastRefSig = sig;
  const chips = [];
  up.images.forEach((m, i) => chips.push(refChip(m, i + 1, 'image')));
  up.videos.forEach((m, i) => chips.push(refChip(m, i + 1, 'video')));
  up.audios.forEach((m, i) => chips.push(refChip(m, i + 1, 'audio')));
  chips.push(`<button class="h3-ref h3-ref-add" data-act="add-ref" title="添加参考（也能直接把图片拖到这个面板里）">${ICON.plus}</button>`);
  el.innerHTML = chips.join('');
}

/* ------------------------- 生成历史 / 多版本对比 -------------------------- */
let cmpNodeId = '';

function renderHistory(n, kind) {
  const box = $('#panelHistory');
  if (!box) return;
  if (isVoiceGen(n)) {
    const list = Array.isArray(n.history) ? n.history : [];
    if (!list.length) { box.hidden = true; box.innerHTML = ''; return; }
    const cur = (nodeImages(n)[0] || {}).url || '';
    box.hidden = false;
    box.innerHTML = `
      <div class="h3-hist-head"><b>生成历史</b><em>${list.length} 条音频 · 选中一条设为当前</em></div>
      <div class="h3-voice-list">
        ${list.slice().reverse().map(h => `<div class="h3-voice-item${h.url === cur ? ' on' : ''}">
          <div class="h3-voice-top"><b>${esc(h.name || '音频')}</b><span>${h.ts ? new Date(h.ts).toLocaleString('zh-CN', { hour12: false }) : ''}</span></div>
          <audio src="${esc(h.url)}" controls preload="none"></audio>
          <div class="h3-voice-foot">
            <em title="${esc(h.prompt || '')}">${esc(String(h.prompt || '').slice(0, 70))}</em>
            <button data-voice-rerun="${esc(h.url)}" title="用这条的提示词/台词再生成一版">重新生成</button>
            <button data-voice-use="${esc(h.url)}"${h.url === cur ? ' disabled' : ''}>${h.url === cur ? '当前' : '设为当前'}</button>
          </div>
        </div>`).join('')}
      </div>`;
    return;
  }
  if (kind === 'image') {
    const vers = imageVersions(n);
    // 只有一版（没生成过）就不用摆历史，等出第二张再显示
    if (vers.length < 2) { box.hidden = true; box.innerHTML = ''; return; }
    const fin = finalImageUrl(n);
    const finIdx = vers.findIndex(v => v.url === fin);
    const order = vers.map((v, i) => ({ v, i })).reverse();   // 最新排前面，v 编号仍按生成顺序
    box.hidden = false;
    box.innerHTML = `
      <div class="h3-hist-head">
        <b>生成历史</b><em>共 ${vers.length} 版${finIdx >= 0 ? ' · 最终 ' + versionLabel(vers[finIdx], finIdx) : ''} · ★ 换最终版</em>
        <button class="h3-hist-cmp" data-img-compare disabled>对比</button>
      </div>
      <div class="h3-hist-list wrap">
        ${order.map(({ v, i }) => {
      const on = v.url === fin;
      const meta = [
        versionLabel(v, i) + (v.origin === 'import' ? '（最初版本，导入自原始项目）' : ''),
        v.model || '',
        v.seed !== '' && v.seed != null ? `seed ${v.seed}` : '',
        v.ts ? new Date(v.ts).toLocaleString('zh-CN', { hour12: false }) : '',
        String(v.prompt || '').slice(0, 160)
      ].filter(Boolean).join(' · ');
      // 缩略图走服务端 webp 预览（原图动辄 10MB+，直接塞 <img> 会白半天）
      const thumb = thumbUrlFor(v.url, 256);
      return `<div class="h3-hist-item${on ? ' on final' : ''}" data-img-hist="${esc(v.url)}" title="${esc(meta)}">
          <img src="${esc(thumb)}" data-src="${esc(v.url)}" loading="lazy" alt="">
          <span class="h3-hist-no">${esc(v.origin === 'import' ? 'v1 原图' : 'v' + (i + 1))}</span>
          <span class="h3-hist-px" data-size-for="${esc(v.url)}" title="分辨率"></span>
          ${on ? '<span class="h3-hist-final">最终</span>'
        : `<button class="h3-hist-star" data-img-set="${esc(v.url)}" title="设为最终版：画布显示与下游连线都用这张">★</button>`}
          <button class="h3-hist-ask" data-img-hist-prompt="${esc(v.url)}" title="查看/套用这版提示词">文</button>
          <label class="h3-hist-check" title="勾选用于对比"><input type="checkbox" data-img-check="${esc(v.url)}"></label>
        </div>`;
    }).join('')}
      </div>`;
    syncCompareBtn();
    stampSizes(box);
    return;
  }
  if (kind !== 'video') { box.hidden = true; box.innerHTML = ''; return; }
  const list = segVersions(n);
  if (!list.length) { box.hidden = true; box.innerHTML = ''; return; }
  const fin = finalVideoUrl(n);
  box.hidden = false;
  box.innerHTML = `
    <div class="h3-hist-head">
      <b>生成历史</b><em>${list.length} 个版本 · 勾 2 条以上可对比</em>
      <button class="h3-hist-cmp" data-hist-compare disabled>对比播放</button>
    </div>
    <div class="h3-hist-list">
      ${list.map((r, i) => {
        const u = mediaUrl(r);
        const on = !!u && u === fin;
        const meta = [
          r.name || versionName(n, i),
          r.createdAt ? new Date(r.createdAt).toLocaleString('zh-CN', { hour12: false }) : '',
          r.seed !== '' && r.seed != null ? `seed ${r.seed}` : ''
        ].filter(Boolean).join(' · ');
        return `<div class="h3-hist-item${on ? ' on' : ''}" data-ver-url="${esc(u)}" title="${esc(meta)}">
          <video src="${esc(u)}" muted loop playsinline preload="metadata"></video>
          <span class="h3-hist-no">${esc(versionName(n, i))}</span>
          ${on ? '<span class="h3-hist-final">最终</span>'
            : `<button class="h3-hist-star" data-ver-set="${esc(u)}" title="设为最终输出">★</button>`}
          <button class="h3-hist-ask" data-ver-prompt="${esc(u)}" title="查看这版提示词">文</button>
          <label class="h3-hist-check" title="勾选用于对比"><input type="checkbox" data-ver-check="${esc(u)}"></label>
        </div>`;
      }).join('')}
    </div>`;
  syncCompareBtn();
}

function selectedVersionUrls() {
  const box = $('#panelHistory');
  if (!box) return [];
  return [...box.querySelectorAll('[data-ver-check]')]
    .filter(x => x.checked)
    .map(x => x.dataset.verCheck);
}

function selectedImageUrls() {
  const box = $('#panelHistory');
  if (!box) return [];
  return [...box.querySelectorAll('[data-img-check]')]
    .filter(x => x.checked)
    .map(x => x.dataset.imgCheck);
}

function syncCompareBtn() {
  const imgBtn = $('#panelHistory [data-img-compare]');
  if (imgBtn) {
    const cnt = selectedImageUrls().length;
    imgBtn.disabled = cnt < 2;
    imgBtn.textContent = cnt >= 2 ? `对比 (${cnt})` : '对比';
  }
  const btn = $('#panelHistory [data-hist-compare]');
  if (!btn) return;
  const cnt = selectedVersionUrls().length;
  btn.disabled = cnt < 2;
  btn.textContent = cnt >= 2 ? `对比播放 (${cnt})` : '对比播放';
}

/* 图片历史：把某版提示词载回输入框（图片没有 seg.results 结构，统一走版本池） */
function loadImageHistoryPrompt(n, url) {
  const h = imageVersions(n).find(x => x.url === url);
  if (!h) return false;
  setPromptText(n, h.prompt || '');
  setPromptOf(n, h.prompt || '');
  updatePromptFoot();
  scheduleSave();
  return true;
}

/* 图片多版本对比：并排看构图/细节，点图放大 */
function openImageCompare(n, urls) {
  if (!n) return;
  const all = imageVersions(n);
  let pick = Array.isArray(urls) && urls.length ? all.filter(h => urls.includes(h.url)) : all;
  if (pick.length < 2) { toast('至少选 2 张图片才能对比', true); return; }
  const at = h => all.findIndex(v => v.url === h.url);
  // 和面板里的版本条同序：最新的排前面
  pick = pick.slice().sort((a, b) => at(b) - at(a)).slice(0, 6);
  cmpNodeId = n.id;
  cmpMode = 'image';
  const cur = finalImageUrl(n);
  const more = all.length > pick.length ? `（共 ${all.length} 版，显示 ${pick.length} 版）` : '';
  $('#compareTitle').textContent = `${nodeTitle(n)} · ${pick.length} 版图片对比${more}`;
  $('#compareModal').classList.add('img-mode');
  $('#compareGrid').innerHTML = pick.map(h => {
    const idx = all.findIndex(v => v.url === h.url);
    const meta = [
      versionLabel(h, idx),
      h.model || '图片',
      h.seed !== '' && h.seed != null ? `seed ${h.seed}` : '',
      h.ts ? new Date(h.ts).toLocaleString('zh-CN', { hour12: false }) : ''
    ].filter(Boolean).join(' · ');
    return `<div class="h3-cmp-item">
      <img src="${esc(thumbUrlFor(h.url, 1280))}" data-src="${esc(h.url)}" alt="" data-cmp-img="${esc(h.url)}" title="点击放大">
      <div class="h3-cmp-foot">
        <span title="${esc(meta)}">${esc(meta)}</span>
        <span class="h3-cmp-px" data-size-for="${esc(h.url)}"></span>
        <span class="h3-cmp-btns">
          ${h.url === cur ? '<b>最终</b>' : `<button data-cmp-img-set="${esc(h.url)}">设为最终</button>`}
          <button data-cmp-img-prompt="${esc(h.url)}">提示词</button>
        </span>
      </div>
    </div>`;
  }).join('');
  $('#compareModal').hidden = false;
  stampSizes($('#compareGrid'));
}

function openCompare(n, urls) {
  if (!n) return;
  const list = segVersions(n);
  let pick = Array.isArray(urls) && urls.length ? list.filter(r => urls.includes(mediaUrl(r))) : list;
  if (pick.length < 2) { toast('至少要有 2 个版本才能对比', true); return; }
  pick = pick.slice(0, 6);
  cmpNodeId = n.id;
  cmpMode = 'video';          // 图片对比 openImageCompare 里会设 'image'
  const fin = finalVideoUrl(n);
  const more = list.length > pick.length ? `（共 ${list.length} 版，显示最新 ${pick.length} 版）` : '';
  $('#compareTitle').textContent = `${nodeTitle(n)} · ${pick.length} 个版本对比${more}`;
  $('#compareModal').classList.remove('img-mode');
  cmpSound = 'mute';          // 每次打开重置为静音，避免上一轮的全局出声吓到人
  $('#compareGrid').innerHTML = pick.map(r => {
    const u = mediaUrl(r);
    const idx = list.indexOf(r);
    const dur = Number(r.duration || 0);
    return `<div class="h3-cmp-item" data-cmp-item="${esc(u)}">
      <video src="${esc(u)}" muted playsinline preload="metadata" data-cmp-vid="${esc(u)}"></video>
      <div class="h3-cmp-foot">
        <span>${esc(versionName(n, idx))} · ${dur ? dur.toFixed(1) + 's' : '—'}</span>
        <span class="h3-cmp-btns">
          <button class="h3-cmp-solo" data-cmp-solo="${esc(u)}" title="只听这一版的声音">🔊</button>
          ${u === fin ? '<b>最终输出</b>' : `<button data-cmp-set="${esc(u)}">设为最终</button>`}
          <button data-cmp-prompt="${esc(u)}">提示词</button>
        </span>
      </div>
    </div>`;
  }).join('');
  paintSoundBtn();
  $('#comparePrompts').hidden = false;   // 视频版有逐版 prompt 记录，给逐行对比
  $('#comparePrompts').textContent = '提示词对比';
  $('#comparePrompts').classList.remove('on');
  $('#compareNote').textContent = '默认静音同步播放。点「声音：静音」循环切换：全部出声 → 只听某一条 → 回到静音；或点某一条的 🔊 直接单听。点「提示词对比」逐行比对各版提示词，相同行淡化、改动行标色。';
  $('#compareModal').hidden = false;
  setTimeout(playAllCompare, 80);
}

/* ---- 声音选项：mute=全静音（默认）/ all=各版同时出声 / 单选某条=只听它 ---- */
let cmpSound = 'mute';
let cmpMode = 'video';   // 'video' | 'image'（提示词对比/声音按钮只对视频版有意义）

function cmpVideos() { return [...$('#compareGrid').querySelectorAll('video')]; }

function applyCmpSound() {
  const modal = $('#compareModal');
  const soloing = cmpSound !== 'mute' && cmpSound !== 'all';
  cmpVideos().forEach(v => {
    const u = v.dataset.cmpVid || v.getAttribute('src') || '';
    const solo = soloing && u === cmpSound;
    v.muted = cmpSound === 'mute' || (soloing && !solo);
    v.volume = 1;
    const item = v.closest('.h3-cmp-item');
    if (item) item.classList.toggle('soloing', solo);
  });
  if (modal) modal.classList.toggle('soloing', soloing);
  paintSoundBtn();
}

function paintSoundBtn() {
  const btn = $('#compareSound');
  if (!btn) return;
  if (cmpMode !== 'video') { btn.hidden = true; return; }
  btn.hidden = false;
  if (cmpSound === 'mute') btn.textContent = '声音：静音';
  else if (cmpSound === 'all') btn.textContent = '声音：全部出声';
  else {
    // 单选态显示版本号
    const n = nodeById(cmpNodeId);
    const list = n ? segVersions(n) : [];
    const idx = list.findIndex(r => mediaUrl(r) === cmpSound);
    btn.textContent = '声音：只听 ' + (idx >= 0 ? versionName(n, idx) : '该版');
  }
}

function cycleCmpSound() {
  const vids = cmpVideos();
  if (!vids.length) return;
  const urls = vids.map(v => v.dataset.cmpVid || '');
  if (cmpSound === 'mute') cmpSound = 'all';
  else if (cmpSound === 'all') cmpSound = urls[0] || 'mute';
  else {
    const i = urls.indexOf(cmpSound);
    if (i >= 0 && i < urls.length - 1) cmpSound = urls[i + 1];
    else cmpSound = 'mute';
  }
  applyCmpSound();
  // 切到出声时把没播的都播起来，听感连贯
  if (cmpSound !== 'mute') playAllCompare();
}

function playAllCompare() {
  const vids = cmpVideos();
  vids.forEach(v => { try { v.currentTime = 0; } catch (e) { } });
  vids.forEach(v => { const p = v.play(); if (p && p.catch) p.catch(() => { }); });
  if (cmpMode === 'video') applyCmpSound();   // 重播后音量态可能被浏览器重置，重新贴
}
function pauseAllCompare() {
  cmpVideos().forEach(v => v.pause());
}
function closeCompare() {
  pauseAllCompare();
  $('#compareModal').classList.remove('img-mode');
  $('#compareModal').hidden = true;
  $('#compareGrid').innerHTML = '';
  $('#comparePrompts').hidden = true;
  cmpNodeId = '';
  cmpSound = 'mute';
  cmpMode = 'video';
}

/* ---- 提示词逐行对比：相同行淡化，独有行高亮 ----
   算法：以「其他版都有的行」做公共行集合——某版里与公共行相同的行降透明度，
   只在某版出现的行整行标色（绿=这版新增，红点=其余版没有）。 */
function cmpPromptsOf(n, grid) {
  return [...grid.querySelectorAll('.h3-cmp-item')].map(item => {
    const u = item.dataset.cmpItem || '';
    const list = segVersions(n);
    const r = list.find(x => mediaUrl(x) === u);
    return { url: u, item, lines: String((r && r.prompt) || '').split('\n') };
  });
}

function openComparePrompts() {
  const n = nodeById(cmpNodeId);
  const grid = $('#compareGrid');
  if (!n || !grid) return;
  const entries = cmpPromptsOf(n, grid).filter(e => e.lines.some(l => l.trim()));
  if (entries.length < 2) { toast('这些版本没有可对比的提示词记录', true); return; }
  // 公共行：所有版都出现的「非空行原文」
  const lineSets = entries.map(e => new Set(e.lines.map(l => l.trim()).filter(Boolean)));
  const common = new Set();
  const first = lineSets[0];
  first.forEach(l => { if (lineSets.every(s => s.has(l))) common.add(l); });
  const body = entries.map((e, ei) => {
    const rows = e.lines.map(l => {
      const t = l.trim();
      if (!t) return '<div class="h3-pd-row empty">&nbsp;</div>';
      if (common.has(t)) return `<div class="h3-pd-row same">${esc(l)}</div>`;
      return `<div class="h3-pd-row diff" data-pd-ver="${ei}">${esc(l)}</div>`;
    }).join('');
    const list = segVersions(n);
    const idx = list.findIndex(x => mediaUrl(x) === e.url);
    return `<div class="h3-pd-col" data-pd-col="${ei}">
      <div class="h3-pd-head">${esc(versionName(n, idx))}</div>
      <div class="h3-pd-body">${rows || '<div class="h3-pd-row empty">（无提示词记录）</div>'}</div>
    </div>`;
  }).join('');
  grid.innerHTML = `<div class="h3-pd-wrap">${body}</div>`;
  pauseAllCompare();
  $('#comparePrompts').textContent = '返回画面对比';
  $('#comparePrompts').classList.add('on');
  $('#compareNote').textContent = '逐行对比：淡色 = 各版相同的行；高亮 = 只有该版改动的行。点「返回画面对比」回到视频。';
}

function closeComparePrompts() {
  // 重建画面对比视图（直接重开，声音态由 openCompare 重置为静音）
  const n = nodeById(cmpNodeId);
  if (!n) return;
  openCompare(n);   // 不带 urls = 全部版本
}

/* ------------------------------ 操作日志 -------------------------------- */
/* 与 static/js/canvas.js 的 addGenerationLog 同结构。差异点：这里连
   「脚本 / 接口提交」的记录也一起读——run_v73_units.py 提交时会往 canvas.logs
   写一条 running、完成时改成 success/failed，提示词全文都在里面。 */
const LOG_STATUS_TEXT = { running: '运行中', success: '完成', failed: '失败', done: '完成' };

function openOpLog() {
  renderOpLog();
  $('#opLogModal').hidden = false;
}
function closeOpLog() { $('#opLogModal').hidden = true; }

function renderOpLog() {
  const box = $('#opLogList');
  if (!box) return;
  const logs = (state.canvas && Array.isArray(state.canvas.logs)) ? state.canvas.logs : [];
  $('#opLogTitle').textContent = `画布操作日志 · ${logs.length} 条`;
  if (!logs.length) {
    box.innerHTML = `<div class="h3-oplog-empty">还没有记录。画布上点「生成」或脚本接口提交后，这里会留下时间、模型、seed 与该次提交的完整提示词。</div>`;
    return;
  }
  box.innerHTML = logs.map((l, i) => {
    const st = String(l.status || 'success');
    const cls = ['running', 'success', 'failed', 'done'].includes(st)
      ? (st === 'done' ? 'success' : st) : 'success';
    const t = l.createdAt ? new Date(l.createdAt).toLocaleString('zh-CN', { hour12: false }) : '';
    const req = l.request || {};
    const seed = req.seed ?? l.seed ?? '';
    const taskId = req.task_id || req.taskId || req.prompt_id || '';
    const out = (l.outputs || []).map(o => (typeof o === 'string' ? o : o.url || o.value || '')).filter(Boolean)[0] || '';
    const refs = Array.isArray(l.refs) ? l.refs.filter(r => typeof r === 'string') : [];
    const unit = l.unit || (l.nodeType || '').replace('H3-', '') || '—';
    const ms = Number(l.runMs || 0);
    const meta = [l.model || l.platform || '', seed !== '' ? `seed ${seed}` : '', taskId ? 'task ' + String(taskId).slice(0, 8) : '']
      .filter(Boolean).join(' · ');
    return `<div class="h3-oplog-item" data-open="0" data-idx="${i}">
      <div class="h3-oplog-row" data-oplog-toggle>
        <span class="h3-oplog-dot s-${cls}"></span>
        <span class="h3-oplog-unit">${esc(unit)}</span>
        <span class="h3-oplog-meta">${esc(LOG_STATUS_TEXT[st] || st)} · ${esc(meta)}</span>
        <span class="h3-oplog-time">${esc(t)}</span>
      </div>
      <div class="h3-oplog-body">
        <div class="h3-oplog-kv">
          <span><b>用时</b> ${ms ? (ms / 1000).toFixed(1) + 's' : '—'}</span>
          <span><b>参考图</b> ${refs.length ? esc(refs.join(' / ')) : '—'}</span>
          <span><b>提示词</b> ${(l.prompt || '').length} 字</span>
        </div>
        ${l.error ? `<div class="h3-oplog-kv" style="color:var(--h3-danger)"><span>${esc(String(l.error).slice(0, 400))}</span></div>` : ''}
        <pre class="h3-oplog-prompt">${esc(l.prompt || '(无提示词)')}</pre>
        <div class="h3-oplog-acts">
          <button data-oplog-copy="${i}">复制提示词</button>
          ${out ? `<button data-oplog-pick="${i}">载入到提示词框</button>` : ''}
          ${out ? `<button data-oplog-open="${esc(out)}">播放输出</button>` : ''}
        </div>
      </div>
    </div>`;
  }).join('');
}

function opLogIndexFromEvent(e) {
  const el = e.target.closest('[data-idx]');
  return el ? Number(el.dataset.idx) : -1;
}

