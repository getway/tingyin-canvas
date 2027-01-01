/* ------------------------------ 面板行为 --------------------------------- */
function bindPanel() {
  const box = $('#promptBox');
  box.addEventListener('input', () => {
    const n = nodeById(state.panelId);
    if (!n) return;
    setPromptOf(n, promptTextOf(box));
    togglePromptEmpty(box);
    updatePromptFoot();
    if (cardKind(n) === 'text') renderNodes();
    maybeOpenMention(n);
    scheduleSave();
  });
  // 粘贴一律按纯文本进（避免把网页样式带进提示词），但 <Picture n> 要还原成缩略图 chip：
  // 从别的画布/节点复制提示词时，浏览器只会把 chip 复制成 P1 文本，直接插就是坏的。
  box.addEventListener('paste', e => {
    if ('value' in box) return;
    const cd = e.clipboardData || window.clipboardData || {};
    const text = cd.getData ? cd.getData('text/plain') : '';
    if (text == null) return;
    const n = nodeById(state.panelId);
    if (!n) return;
    e.preventDefault();
    const nodes = promptTextNodes(n, text);
    if (nodes.length) insertNodesAtCaret(nodes);
    togglePromptEmpty(box);
    if (nodes.length) {
      setPromptOf(n, promptTextOf(box));
      updatePromptFoot();
      scheduleSave();
    }
    closeMention();
  });
  // 复制/剪切：把 chip 序列化回 <Picture n>，别让浏览器只复制出 P1
  box.addEventListener('copy', e => {
    if ('value' in box || !e.clipboardData) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    const text = serializePromptNode(sel.getRangeAt(0).cloneContents());
    if (!text) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
  });
  box.addEventListener('cut', e => {
    if ('value' in box || !e.clipboardData) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    const text = serializePromptNode(sel.getRangeAt(0).cloneContents());
    if (!text) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
    sel.deleteFromDocument();
    const n = nodeById(state.panelId);
    if (n) {
      togglePromptEmpty(box);
      setPromptOf(n, promptTextOf(box));
      updatePromptFoot();
      scheduleSave();
    }
  });
  // @ 选图 / Ctrl+Enter 开跑
  box.addEventListener('keydown', e => {
    if (mentionOpen()) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveMention(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveMention(-1); return; }
      if (e.key === 'Enter') { e.preventDefault(); insertMentionRef(mentionItems[mentionIndex].index); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeMention(); return; }
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runCurrent(); }
  });
  // chip 悬停看大图
  box.addEventListener('mousemove', e => {
    const chip = e.target.closest && e.target.closest('.h3-pchip');
    if (!chip) { hideRefPeek(); return; }
    clearTimeout(refPeekTimer);
    refPeekTimer = setTimeout(() => showRefPeek(chip, e.clientX, e.clientY), 180);
  });
  // 点一下虚线 chip：把「缺几份、怎么补」说清楚，别让人对着一个灰框猜
  box.addEventListener('click', e => {
    const chip = e.target.closest && e.target.closest('.h3-pchip[data-ref-missing]');
    if (!chip) return;
    const n = nodeById(state.panelId);
    if (!n) return;
    const k = chip.dataset.refKind;
    const label = k === 'audio' ? '参考音频' : k === 'video' ? '参考视频' : '参考图';
    const own = promptRefUrls(n, k).length;
    toast(`${chip.dataset.ref} 号${label}不存在：这个节点只接了 ${own} 份，接够素材或把编号改小`, true);
  });
  box.addEventListener('mouseleave', hideRefPeek);
  box.addEventListener('scroll', hideRefPeek);
  box.addEventListener('blur', () => setTimeout(closeMention, 120));

  $('#panelClose').addEventListener('click', closePanel);
  /* 脚注上的「引用转换」开关：一次绑定，不随 updatePromptFoot 反复挂钩 */
  const refConvBtn = $('#refConvBtn');
  if (refConvBtn) refConvBtn.addEventListener('click', e => { e.preventDefault(); toggleRefConvert(); });

  $('#panelTools').addEventListener('click', e => {
    const btn = e.target.closest('[data-tool]');
    if (!btn) return;
    const act = btn.dataset.tool;
    const n = nodeById(state.panelId); if (!n) return;
    if (act === 'upload') $('#fileImage').click();
    if (act === 'audio') $('#fileAudio').click();
    if (act === 'template') insertTemplate(n);
    if (act === 'expand') { runPromptTask(n, 'expand'); return; }
    if (act === 'adapt') { runPromptTask(n, 'adapt'); return; }
    if (act === 'pick') openPicker(n);
    if (act === 'voiceex') { toggleVoiceExMenu(); return; }
    if (act === 'camera') insertText(n, '镜头运动：缓慢推近（dolly in），35mm 手持轻微呼吸感，浅景深，人物锁定在画面中央偏左。');
    if (act === 'style') {
      /* 有风格组件就开选择器（项目/单节点两档），没有就退回旧行为：
         往提示词里插一段固定质感词——老页面、离线包都还是这个语义。 */
      if (window.__styleKit && window.__styleKit.openNode) { window.__styleKit.openNode(n); return; }
      insertText(n, '质感：35mm 胶片颗粒，柔和电影级布光，低饱和，浅景深。');
    }
  });
  $('#panelTools').addEventListener('change', e => {
    if (!e.target || e.target.id !== 'promptSource') return;
    try { localStorage.setItem(PROMPT_SOURCE_KEY, e.target.value); } catch (err) { }
    e.target.blur();
  });

  $('#panelRefs').addEventListener('click', e => {
    const del = e.target.closest('[data-ref-del]');
    if (del) { e.stopPropagation(); removeRefByUrl(state.panelId, del.dataset.refDel); return; }
    if (e.target.closest('[data-act="add-ref"]')) { openPicker(nodeById(state.panelId)); return; }
    const chip = e.target.closest('.h3-ref[data-ref]');
    if (!chip) return;
    if (e.shiftKey) { openLightbox(chip.dataset.ref, chip.dataset.kind === 'audio' ? 'audio' : 'image'); return; }
    insertRefTag(nodeById(state.panelId), chip.dataset.kind, Number(chip.dataset.refIndex));
  });

  /* 参考缩略图：拖动换顺序 + 直接把文件拖进来当参考 */
  bindRefDrag($('#panelRefs'));

  /* 失败原因点击复制 */
  $('#panelError').addEventListener('click', async () => {
    const text = $('#panelError').textContent || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast('错误信息已复制');
    } catch (e) {
      toast('复制失败，请手动选中', true);
    }
  });

  /* 生成历史：预览 / 设为最终 / 勾选对比 */
  $('#panelHistory').addEventListener('click', e => {
    const n = nodeById(state.panelId);
    if (!n) return;
    const setBtn = e.target.closest('[data-ver-set]');
    if (setBtn) { e.stopPropagation(); setFinalVersion(n, setBtn.dataset.verSet); return; }
    const askBtn = e.target.closest('[data-ver-prompt]');
    if (askBtn) { e.stopPropagation(); openVersionPrompt(n, askBtn.dataset.verPrompt); return; }
    // 语音历史：用这一版的台词重跑
    const voiceRerun = e.target.closest('[data-voice-rerun]');
    if (voiceRerun) {
      e.stopPropagation();
      const hit = (n.history || []).find(x => x.url === voiceRerun.dataset.voiceRerun);
      if (!hit) return;
      setPromptOf(n, hit.prompt || '');
      renderPanel(); scheduleSave();
      runVoice(n);
      return;
    }
    // 语音历史：切换当前版本
    const voiceUse = e.target.closest('[data-voice-use]');
    if (voiceUse) {
      e.stopPropagation();
      const hit = (n.history || []).find(x => x.url === voiceUse.dataset.voiceUse);
      if (hit) {
        n.images = [{ url: hit.url, kind: 'audio', name: hit.name || '语音' }];
        render(); scheduleSave(); renderPanel();
        toast('已切到这一版语音');
      }
      return;
    }
    // 图片历史：★ 设最终版 / 勾选对比 / 点图预览 / 「文」载入提示词
    const imgSet = e.target.closest('[data-img-set]');
    if (imgSet) { e.stopPropagation(); setFinalImage(n, imgSet.dataset.imgSet); return; }
    if (e.target.closest('[data-img-compare]')) { openImageCompare(n, selectedImageUrls()); return; }
    if (e.target.closest('.h3-hist-check')) return;
    const imgAsk = e.target.closest('[data-img-hist-prompt]');
    if (imgAsk) {
      e.stopPropagation();
      const url = imgAsk.dataset.imgHistPrompt;
      if (loadImageHistoryPrompt(n, url)) {
        openLightbox(url, 'image');
        toast('已载入该版提示词');
      }
      return;
    }
    const imgItem = e.target.closest('[data-img-hist]');
    if (imgItem) { e.stopPropagation(); openLightbox(imgItem.dataset.imgHist, 'image'); return; }
    if (e.target.closest('[data-hist-compare]')) {
      openCompare(n, selectedVersionUrls());
      return;
    }
    if (e.target.closest('.h3-hist-check')) return;
    const item = e.target.closest('[data-ver-url]');
    if (item) openLightbox(item.dataset.verUrl, 'video');
  });
  $('#panelHistory').addEventListener('change', syncCompareBtn);
  // 历史缩略图悬停即播，扫一眼比点开快
  $('#panelHistory').addEventListener('mouseover', e => {
    const v = e.target.closest('.h3-hist-item')?.querySelector('video');
    if (v && v.paused) { const p = v.play(); if (p && p.catch) p.catch(() => { }); }
  });
  $('#panelHistory').addEventListener('mouseout', e => {
    const v = e.target.closest('.h3-hist-item')?.querySelector('video');
    if (v) { v.pause(); try { v.currentTime = 0; } catch (err) { } }
  });

  /* 预览图失败（外部链接 / 非本地输出）时回退到原图 */
  document.addEventListener('error', e => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.dataset || !img.dataset.src || img.dataset.fallback) return;
    img.dataset.fallback = '1';
    img.src = img.dataset.src;
  }, true);

  /* 对比弹窗 */
  $('#comparePlay').addEventListener('click', playAllCompare);
  $('#comparePause').addEventListener('click', pauseAllCompare);
  $('#compareClose').addEventListener('click', closeCompare);
  const cmpSoundBtn = $('#compareSound');
  if (cmpSoundBtn) cmpSoundBtn.addEventListener('click', cycleCmpSound);
  const cmpPromptBtn = $('#comparePrompts');
  if (cmpPromptBtn) cmpPromptBtn.addEventListener('click', () => {
    // 两种态互切：当前是逐行对比 → 返回画面；否则进逐行对比
    if (cmpPromptBtn.classList.contains('on')) closeComparePrompts();
    else openComparePrompts();
  });
  $('#compareModal').addEventListener('click', e => { if (e.target === $('#compareModal')) closeCompare(); });
  $('#compareGrid').addEventListener('click', e => {
    const n = nodeById(cmpNodeId);
    if (!n) return;
    const solo = e.target.closest('[data-cmp-solo]');
    if (solo) { cmpSound = (cmpSound === solo.dataset.cmpSolo) ? 'mute' : solo.dataset.cmpSolo; applyCmpSound(); return; }
    const ask = e.target.closest('[data-cmp-prompt]');
    if (ask) { closeCompare(); openVersionPrompt(n, ask.dataset.cmpPrompt); return; }
    const imgSet = e.target.closest('[data-cmp-img-set]');
    if (imgSet) { setFinalImage(n, imgSet.dataset.cmpImgSet); closeCompare(); return; }
    const img = e.target.closest('[data-cmp-img]');
    if (img) { openLightbox(img.dataset.cmpImg, 'image'); return; }
    const imgAsk = e.target.closest('[data-cmp-img-prompt]');
    if (imgAsk) { closeCompare(); loadImageHistoryPrompt(n, imgAsk.dataset.cmpImgPrompt); toast('已载入该版提示词'); return; }
    const btn = e.target.closest('[data-cmp-set]');
    if (!btn) return;
    setFinalVersion(n, btn.dataset.cmpSet);
    closeCompare();
  });

  /* 操作日志弹窗 */
  const opLogBtn = $('#btnOpLog');
  if (opLogBtn) opLogBtn.addEventListener('click', openOpLog);
  const opLogClose = $('#opLogClose');
  if (opLogClose) opLogClose.addEventListener('click', closeOpLog);
  const verHistClose = $('#verHistClose');
  if (verHistClose) verHistClose.addEventListener('click', closeVerHist);
  const verHistCreate = $('#verHistCreate');
  if (verHistCreate) verHistCreate.addEventListener('click', createCanvasVersion);
  const verHistList = $('#verHistList');
  if (verHistList) {
    verHistList.addEventListener('click', e => {
      const btn = e.target.closest('[data-ver-restore]');
      if (btn) restoreCanvasVersion(btn.dataset.verRestore);
    });
  }
  const opLogModal = $('#opLogModal');
  if (opLogModal) opLogModal.addEventListener('click', e => { if (e.target === opLogModal) closeOpLog(); });
  const opLogList = $('#opLogList');
  if (opLogList) opLogList.addEventListener('click', e => {
    const logs = (state.canvas && Array.isArray(state.canvas.logs)) ? state.canvas.logs : [];
    const copyBtn = e.target.closest('[data-oplog-copy]');
    if (copyBtn) {
      const l = logs[Number(copyBtn.dataset.oplogCopy)];
      const txt = (l && l.prompt) || '';
      if (txt && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(txt).then(() => toast('提示词已复制'), () => toast('复制失败', true));
      }
      return;
    }
    const pickBtn = e.target.closest('[data-oplog-pick]');
    if (pickBtn) {
      const l = logs[Number(pickBtn.dataset.oplogPick)];
      const n = l && nodeById(l.nodeType);
      if (!n) { toast('找不到对应节点', true); return; }
      closeOpLog();
      openPanel(n.id);
      const box = $('#promptBox');
      if (box) {
        n._promptBeforeAdapt = (n.segments?.[0]?.prompt) || '';
        setPromptText(n, l.prompt || '');
        setPromptOf(n, l.prompt || '');
        updatePromptFoot();
        box.focus();
        toast(`已载入 ${l.unit || n.id} 的提示词，记得点「适配」或「运行」`);
      }
      return;
    }
    const openBtn = e.target.closest('[data-oplog-open]');
    if (openBtn) { openLightbox(openBtn.dataset.oplogOpen); return; }
    const row = e.target.closest('[data-oplog-toggle]');
    if (!row) return;
    const item = row.parentElement;
    item.dataset.open = item.dataset.open === '1' ? '0' : '1';
  });

  /* 单版提示词弹窗 */
  $('#verApply').addEventListener('click', applyVersionPrompt);  $('#verClose').addEventListener('click', closeVersionPrompt);
  $('#verModal').addEventListener('click', e => { if (e.target === $('#verModal')) closeVersionPrompt(); });

  $('#paramPill').addEventListener('click', togglePopover);
  $('#refPill').addEventListener('click', () => openPicker(nodeById(state.panelId)));
  $('#runBtn').addEventListener('click', () => runCurrent());

  bindPanelDrag();
  bindPanelResize();

  /* 音色示例菜单：行内委托（填入/复制），点外关闭 */
  const vxPop = document.getElementById('voiceExPop');
  if (vxPop) {
    vxPop.addEventListener('click', e => {
      const cp = e.target.closest('[data-vx-copy]');
      if (cp) { e.stopPropagation(); copyVoiceExample(parseInt(cp.dataset.vxCopy, 10)); return; }
      const fill = e.target.closest('[data-vx-fill]');
      if (fill) { e.stopPropagation(); fillVoiceExample(parseInt(fill.dataset.vxFill, 10)); }
    });
    document.addEventListener('click', e => {
      if (vxPop.hidden) return;
      if (e.target.closest('#voiceExPop') || e.target.closest('[data-tool="voiceex"]')) return;
      vxPop.hidden = true;
    });
  }

  $('#fileImage').addEventListener('change', e => onFilesPicked(e, 'image'));
  $('#fileAudio').addEventListener('change', e => onFilesPicked(e, 'audio'));
}

function insertText(n, text) {
  const box = $('#promptBox');
  const cur = promptTextOf(box).trimEnd();
  const next = cur ? cur + '\n\n' + text : text;
  setPromptText(n, next);
  setPromptOf(n, next);
  updatePromptFoot();
  box.focus();
  scheduleSave();
}

/* ============ 音色示例（音色设计类工具的 examples.prompts） ============
   菜单挂在「音色示例」工具按钮下：每条示例一行，点行填入提示词、点「复制」只复制。
   示例清单只读目录条目（voiceModelRow），没有示例的工具打开菜单直接提示没有。 */
function voiceExamplesOf(n) {
  const row = voiceModelRow(n);
  const prompts = (row && row.examples && Array.isArray(row.examples.prompts))
    ? row.examples.prompts : [];
  return prompts.filter(it => it && String(it.prompt || '').trim());
}

function closeVoiceExMenu() {
  const pop = $('#voiceExPop');
  if (pop) pop.hidden = true;
}

function toggleVoiceExMenu() {
  const pop = $('#voiceExPop');
  if (!pop) return;
  if (!pop.hidden) { pop.hidden = true; return; }
  const n = nodeById(state.panelId);
  if (!n) return;
  const list = voiceExamplesOf(n);
  if (!list.length) {
    toast('当前音频工具没有示例提示词');
    return;
  }
  pop.innerHTML = '<div class="vx-head"><b>音色示例</b><span>点一条填入提示词 · 点「复制」只复制文本</span></div>'
    + list.map((it, i) => '<div class="vx-row">'
      + '<button type="button" class="vx-item" data-vx-fill="' + i + '" title="' + esc(String(it.prompt)) + '">'
      + '<b>' + esc(String(it.title || ('示例 ' + (i + 1)))) + '</b>'
      + '<span>' + esc(String(it.prompt).slice(0, 88)) + '</span></button>'
      + '<button type="button" class="vx-copy" data-vx-copy="' + i + '">复制</button>'
      + '</div>').join('');
  pop.hidden = false;
  /* 定位到「音色示例」按钮下方，右缘不出屏 */
  const btn = document.querySelector('#panelTools [data-tool="voiceex"]');
  if (btn) {
    const r = btn.getBoundingClientRect();
    const pw = pop.offsetWidth || 320;
    let left = clamp(r.left, 16, innerWidth - pw - 16);
    let top = r.bottom + 8;
    if (top + pop.offsetHeight > innerHeight - 16) top = Math.max(64, r.top - pop.offsetHeight - 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }
}

async function copyVoiceExample(index) {
  const n = nodeById(state.panelId);
  if (!n) return;
  const item = voiceExamplesOf(n)[index];
  if (!item) return;
  const text = String(item.prompt || '');
  try {
    await navigator.clipboard.writeText(text);
    toast('音色描述已复制');
  } catch (e) {
    toast('复制失败，请手动选中文本', true);
  }
}

function fillVoiceExample(index) {
  const n = nodeById(state.panelId);
  if (!n) return;
  const item = voiceExamplesOf(n)[index];
  if (!item) return;
  closeVoiceExMenu();
  setPromptText(n, String(item.prompt || ''));
  setPromptOf(n, String(item.prompt || ''));
  updatePromptFoot();
  $('#promptBox').focus();
  scheduleSave();
  toast('已填入「' + String(item.title || '示例') + '」');
}

async function insertTemplate(n) {
  const box = $('#promptBox');
  if (promptTextOf(box).trim()) {
    /* 站内确认框（基线偏移 #4）：同上，补丁层未加载时退回原生 confirm。 */
    const ok = window.siteConfirm
      ? await window.siteConfirm({
        title: '插入六段式骨架',
        message: '提示词里已经有内容了。',
        note: '插入会覆盖当前提示词；想留着可以先全选复制一份。',
        okText: '覆盖插入', danger: true
      })
      : confirm('提示词里已有内容，仍要插入六段式骨架吗？');
    if (!ok) return;
  }
  setPromptText(n, SIX_SECTION);
  setPromptOf(n, SIX_SECTION);
  updatePromptFoot();
  box.focus();
  scheduleSave();
}

/* ============ 提示词任务：扩写 / 多来源转 H3（提示词模板全在后端 prompt_tasks.py） ============ */
let h3ChatProviderCache = null;
/* 本页会话内已失败的模型：下次点击直接跳过，不再重复等它超时 */
const failedAdaptModels = new Set();

async function h3ChatProviders() {
  if (h3ChatProviderCache) return h3ChatProviderCache;
  try {
    const d = await jsonFetch('/api/providers');
    const list = Array.isArray(d.providers) ? d.providers : [];
    h3ChatProviderCache = list.filter(p => p && p.enabled !== false && (p.chat_models || []).length);
  } catch (e) {
    h3ChatProviderCache = [];
  }
  return h3ChatProviderCache;
}

/* 候选顺序：上次成功的 → GPT/codex → 其它对话模型；某个模型不可用时自动换下一个 */
async function adaptCandidates() {
  const list = await h3ChatProviders();
  if (!list.length) throw new Error('没有可用的对话模型，请先在「设置 → 模型」里配置');
  const savedProvider = localStorage.getItem('h3.adaptProvider') || '';
  const savedModel = localStorage.getItem('h3.adaptModel') || '';
  const ordered = [];
  const push = p => { if (p && !ordered.some(x => x.id === p.id)) ordered.push(p); };
  push(list.find(p => p.id === savedProvider));
  push(list.find(p => /codex|gpt/i.test(String(p.id) + ' ' + String(p.name || ''))));
  list.forEach(push);

  const picks = [];
  for (const p of ordered) {
    const models = (p.chat_models || []).filter(m => !/vision|vl\b|image/i.test(m));
    const chosen = (p.id === savedProvider && savedModel && models.includes(savedModel))
      ? [savedModel]
      : models.slice(0, 2);
    (chosen.length ? chosen : (p.chat_models || []).slice(0, 1))
      .forEach(m => picks.push({ provider: p.id, model: m }));
  }
  const fresh = picks.filter(c => !failedAdaptModels.has(c.provider + '/' + c.model));
  return (fresh.length ? fresh : picks).slice(0, 3);
}

/* 模型偶尔会带前言/代码块，这里只保留六段正文并把冒号统一成半角 */
function cleanAdaptedText(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  const first = text.search(/(^|\n)\s*subject_definitions\s*[:：]/i);
  if (first > 0) text = text.slice(first).trim();
  text = text.replace(/^\s*(subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)\s*[:：]/gim, (m, k) => k + ':');
  return text.trim();
}

/* 上游连线上的参考素材：编号交给后端按 kind 排，前端只报“这里有什么” */
function promptRefLabels(n, target) {
  const up = upstreamMedia(n.id);
  const refs = [];
  (up.images || []).forEach((m, i) => refs.push({ kind: 'picture', name: m.name || ('参考图 ' + (i + 1)) }));
  if (target === 'image') return refs.slice(0, 12);
  (up.videos || []).forEach((m, i) => refs.push({ kind: 'video', name: m.name || ('参考视频 ' + (i + 1)) }));
  (up.audios || []).forEach((m, i) => refs.push({ kind: 'audio', name: m.name || ('参考音频 ' + (i + 1)) }));
  return refs.slice(0, 12);
}

/* 提示词任务统一入口：task='expand' 扩写；task='adapt' 把来源提示词改写成 H3 六段式 */
async function runPromptTask(n, task) {
  if (!n || promptTaskRunning.has(n.id)) return;
  const box = $('#promptBox');
  if (!box) return;
  const isAdapt = task === 'adapt';
  const src = promptTextOf(box).trim();
  if (!src) { toast(isAdapt ? '先写一版提示词，再点「H3 适配」' : '先写一句想法，再点「扩写」', true); return; }
  /* 来源适配只产 H3；扩写在图片节点上产图片提示词 */
  const target = isAdapt ? 'h3' : (cardKind(n) === 'image' ? 'image' : 'h3');
  const source = isAdapt ? promptSourceValue() : 'auto';

  const t0 = Date.now();
  const dur = durationOf(n);
  const limit = target === 'image' ? 320 : Math.max(120, Math.round(dur * 40));
  const speechLimit = Math.max(10, Math.round(dur * 5));
  const act = isAdapt ? 'adapt' : 'expand';
  const title = isAdapt ? 'H3 适配' : '扩写';

  promptTaskRunning.set(n.id, { act, label: (isAdapt ? '适配中…' : '扩写中…') });
  renderPanel();

  const payload = {
    task,
    target,
    source,
    prompt: src,
    seconds: dur,
    aspect: aspectOf(n),
    refs: promptRefLabels(n, target)
  };

  let lastError = null;
  let used = null;
  try {
    const candidates = await adaptCandidates();
    toast(`${title}中 · ${candidates[0].model}${candidates.length > 1 ? '（失败会自动换模型）' : ''}`);
    for (const cand of candidates) {
      try {
        const res = await jsonFetch('/api/prompt-tasks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({}, payload, { model: cand.model }))
        });
        const text = target === 'h3'
          ? cleanAdaptedText(res && res.text)
          : String((res && res.text) || '').trim();
        if (target === 'h3') {
          const missing = SECTIONS.filter(k => !new RegExp('(^|\\n)\\s*' + k + '\\s*:', 'i').test(text));
          if (!text || missing.length) throw new Error(`返回缺少 ${missing.join(' / ') || '内容'}`);
        } else if (!text) {
          throw new Error('模型没有返回内容');
        }
        used = cand;
        /* 面板可能已经不属于这个节点：扩写/适配是异步任务，等待期间用户点别的节点
           会 openPanel(新节点)，#promptBox 就换主人了。数据照常写回任务节点，
           但输入框只有还停在本节点时才碰——否则就是把 A 的结果画在 B 的框里
           （实测：panelId=B、box 里是 A 的扩写内容，正是「没有提示词的节点显示
           上一个节点的提示词」的来源）。 */
        const stillOnPanel = state.panelId === n.id;
        n._promptBeforeAdapt = stillOnPanel ? promptTextOf(box) : promptOf(n);
        n._promptBeforeTask = act;
        setPromptOf(n, text);
        if (stillOnPanel) {
          setPromptText(n, text);
          updatePromptFoot();
          box.scrollTop = 0;
        }
        scheduleSave();
        try {
          localStorage.setItem('h3.adaptProvider', cand.provider);
          localStorage.setItem('h3.adaptModel', cand.model);
        } catch (e) { }
        break;
      } catch (err) {
        failedAdaptModels.add(cand.provider + '/' + cand.model);
        lastError = err;
        if (cand !== candidates[candidates.length - 1]) {
          toast(`${title} · ${cand.model} 不可用，换下一个模型重试…`);
        }
      }
    }
    if (!used) throw lastError || new Error('所有候选模型都不可用');
    const secs = Math.round((Date.now() - t0) / 1000);
    const outText = promptTextOf(box);
    const zh = (outText.match(/[\u4e00-\u9fa5]/g) || []).length;
    const spoken = (outText.match(/「[^」]*」/g) || []).join('');
    const speech = (spoken.match(/[\u4e00-\u9fa5]/g) || []).length;
    const over = (target === 'h3' && speech > speechLimit)
      ? ` · 台词 ${speech} 字超 ${speechLimit}`
      : (zh > limit ? ` · ${zh} 字偏长` : '');
    toast(`${title}完成 · ${secs}s · ${used.model}${over}`);
  } catch (err) {
    toast(`${title}失败：` + err.message, true);
  } finally {
    promptTaskRunning.delete(n.id);
    if (state.panelId === n.id) renderPanel();
  }
}

function undoAdapt(n) {
  if (!n || !n._promptBeforeAdapt) return;
  const prev = n._promptBeforeAdapt;
  const wasExpand = n._promptBeforeTask === 'expand';
  setPromptText(n, prev);
  setPromptOf(n, prev);
  delete n._promptBeforeAdapt;
  delete n._promptBeforeTask;
  updatePromptFoot();
  renderPanel();
  scheduleSave();
  toast(wasExpand ? '已还原到扩写前的提示词' : '已还原到适配前的提示词');
}

/* 参数弹层 */
function togglePopover() {
  const pop = $('#popover');
  if (!pop.hidden) { pop.hidden = true; return; }
  const n = nodeById(state.panelId); if (!n) return;
  renderPopover(n);
  pop.hidden = false;
  if (cardKind(n) === 'image' && supportsBaseLora(imageModelOf(n))) loadComfyImageOptions();
  const pill = $('#paramPill').getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = clamp(pill.left, 16, innerWidth - pw - 16);
  let top = pill.top - ph - 10;
  if (top < 64) top = pill.bottom + 10;
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}

/* 标准时长档（5 / 10 / 15 秒，来自 canvas_ui.json 的 video.duration.options）。
   面板上只摆真能选到的档：声明值越界就过滤掉，滑块与数字框负责自定义值。
   时长不设上限（2026-12-12 用户：「取消时长上限设置，有的需要大于15s」），
   这里的 max 只是滑轨的默认刻度。 */
function durPresets() {
  const rows = Array.isArray(DURATION_UI.options) && DURATION_UI.options.length
    ? DURATION_UI.options : [5, 10, 15];
  const lo = Number(DURATION_UI.min) || 1;
  const hiRaw = DURATION_UI.max;
  const hi = (hiRaw === null || hiRaw === undefined || !isFinite(Number(hiRaw)))
    ? Infinity : Number(hiRaw);
  return rows.map(Number).filter(v => Number.isFinite(v) && v >= lo && v <= hi);
}
/* 滑轨刻度上限：至少是配置值，当前值超过它时跟着抬高（不再有硬上限） */
function durSliderMax(dur) {
  const base = Number(DURATION_UI.max) || 30;
  const cur = Number(dur) || 0;
  return Math.max(base, Math.ceil(cur / 10) * 10);
}

function renderPopover(n) {
  const kind = cardKind(n);
  const pop = $('#popover');
  /* 长视频节点：段长（整曲按它切分）+ 比例，没有清晰度/数量那些单段概念。
     档位来自配方声明（target 的合法区间），不写死数值。 */
  if (n.type === 'longform') {
    const lf = window.__longform || {};
    const plan = (typeof lf.planFor === 'function' ? lf.planFor(n) : null) || {};
    const target = Number(n.targetSeconds || plan.target || 12);
    const lo = Number(plan.min || 2), hi = Number(plan.max || 12);
    pop.innerHTML = `
      <div class="h3-pop-sec"><label>段长（整曲按它切分）</label>
        <input class="h3-slider" type="range" min="${lo}" max="${hi}" step="1" value="${target}" data-lf-target>
        <div class="h3-slider-row"><span>${lo}s</span><b>${target}s</b><span>${hi}s</span></div>
      </div>
      <div class="h3-pop-sec"><label>比例</label>
        <div class="h3-pop-grid" style="grid-template-columns:repeat(4,1fr)">
          ${ASPECTS.map(a => {
      const [w, h] = ASPECT_ICON[a];
      return `<button class="h3-opt h3-ratio${a === aspectOf(n) ? ' on' : ''}" data-ar="${a}">
              <i style="width:${Math.min(w, 22)}px;height:${Math.min(h, 22)}px"></i><span>${a}</span></button>`;
    }).join('')}
        </div>
      </div>
      <div class="h3-pop-sec"><label>声音</label>
        <div class="h3-slider-row"><span style="color:var(--h3-text-2)">以原曲音轨为准（每段口型对齐，末尾硬接）</span><b style="color:var(--h3-ok)">原声</b></div>
      </div>`;
    const tSlider = pop.querySelector('[data-lf-target]');
    if (tSlider) tSlider.addEventListener('input', () => {
      const v = Number(tSlider.value);
      n.targetSeconds = v;
      tSlider.nextElementSibling.querySelector('b').textContent = v + 's';
      scheduleSave();
    });
    return;
  }
  if (kind === 'video') {
    const mp = mpOf(n), dur = durationOf(n), ar = aspectOf(n);
    const sliderMax = durSliderMax(dur);
    pop.innerHTML = `
      <div class="h3-pop-sec"><label>比例</label>
        <div class="h3-pop-grid" style="grid-template-columns:repeat(4,1fr)">
          ${ASPECTS.map(a => {
      const [w, h] = ASPECT_ICON[a];
      return `<button class="h3-opt h3-ratio${a === ar ? ' on' : ''}" data-ar="${a}">
              <i style="width:${Math.min(w, 22)}px;height:${Math.min(h, 22)}px"></i><span>${a}</span></button>`;
    }).join('')}
        </div>
      </div>
      <div class="h3-pop-sec"><label>清晰度</label>
        <div class="h3-pop-grid" style="grid-template-columns:repeat(4,1fr)">
          ${MP_OPTIONS.map(o => `<button class="h3-opt${Math.abs(o.v - mp) < 0.001 ? ' on' : ''}" data-mp="${o.v}">${o.t}</button>`).join('')}
        </div>
      </div>
      <div class="h3-pop-sec"><label>视频时长</label>
        <div class="h3-pop-grid" style="grid-template-columns:repeat(3,1fr)">
          ${durPresets().map(v => `<button class="h3-opt${Math.abs(v - dur) < 0.001 ? ' on' : ''}" data-dur-preset="${v}">${v}s</button>`).join('')}
        </div>
        <input class="h3-slider" type="range" min="${DURATION_UI.min}" max="${sliderMax}" step="${DURATION_UI.step || 1}" value="${dur}" data-dur>
        <div class="h3-slider-row"><span>${DURATION_UI.min}s</span><b>${dur}s</b><span>${sliderMax}s</span></div>
        <div class="h3-frame-note" data-frame-note>H3 实际 ${h3FramePlan(dur).frames} 帧 · ${h3FramePlan(dur).seconds}s（17k+5 网格）</div>
      </div>
      <div class="h3-pop-sec"><label>声音</label>
        <div class="h3-slider-row"><span style="color:var(--h3-text-2)">H3 原生音画（对白与环境同出）</span><b style="color:var(--h3-ok)">开启</b></div>
      </div>`;
  } else {
    const ar = aspectOf(n), long = imgLongOf(n);
    const im = imageModelOf(n);
    const cand = baseLoraCandidates(im);
    /* 4K 不是所有模型都能真出：只认 megapixels 的模板会被目录上限夹回去。
       用服务端按模型算好的 over_cap 表提示，按钮照旧可点（用户口径：全档列出）。 */
    const sizeOverCap = im.sizeOverCap || {};
    const longOver = v => {
      const d = imgDims(ar, Number(v));
      return !!sizeOverCap[d.w + 'x' + d.h];
    };
    /* 「保持原图比例」不是契约里的数值画幅（不进 IMAGE_ASPECTS / gen_presets），
       只在前端多摆一颗：出图时量底图真实宽高、按清晰度档等比换算，仍走 445 latent。
       ASPECT_ICON 里没有它，图标用等号示意「跟原图一样」。 */
    const sourceRatioOpt = `<button class="h3-opt h3-ratio${ar === '原图' ? ' on' : ''}" data-ar="原图"
      title="保持底图的宽高比（只改长边，不裁切）"><i style="width:18px;height:14px;border:1px dashed currentColor;background:none"></i><span>原图</span></button>`;
    /* 清晰度也有一档「原图」：按底图原始分辨率出图（长边跟随底图，夹 4096 上限）。
       同样不进契约白名单，值用 0 表示「跟随底图」，出图时量底图现算。 */
    const sourceLongOpt = `<button class="h3-opt${long === 0 ? ' on' : ''}" data-long="0"
      title="按底图原始分辨率出图（长边跟随底图，最多 4096）">原图</button>`;
    pop.innerHTML = `
      <div class="h3-pop-sec"><label>比例</label>
        <div class="h3-pop-grid" style="grid-template-columns:repeat(3,1fr)">
          ${sourceRatioOpt}
          ${IMAGE_ASPECTS.map(a => {
      const ic = ASPECT_ICON[a] || [28, 16];
      const w = ic[0], h = ic[1];
      return `<button class="h3-opt h3-ratio${a === ar ? ' on' : ''}" data-ar="${a}">
              <i style="width:${Math.min(w, 20)}px;height:${Math.min(h, 20)}px"></i><span>${a}</span></button>`;
    }).join('')}
        </div>
      </div>
      <div class="h3-pop-sec"><label>清晰度</label>
        <div class="h3-pop-grid" style="grid-template-columns:repeat(4,1fr)">
          ${sourceLongOpt}
          ${IMG_OPTIONS.map(o => {
      const over = longOver(o.v);
      return `<button class="h3-opt${String(long) === o.v ? ' on' : ''}${over ? ' h3-opt-over' : ''}" data-long="${o.v}"${over ? ' title="超出这个模型声明的档位：更吃显存，可能失败或画质下降"' : ''}>${o.t}</button>`;
    }).join('')}
        </div>
        ${long >= 4096 ? '<div class="h3-frame-note">4K 长边 4096（16:9 约 9MP），耗时和显存明显增加</div>' : ''}
      </div>
      <div class="h3-pop-sec"><label>生成数量</label>
        <div class="h3-pop-grid" style="grid-template-columns:repeat(3,1fr)">
          ${IMG_COUNTS.map(c => `<button class="h3-opt${Number(n.imgCount || 1) === c ? ' on' : ''}" data-count="${c}">${c} 张</button>`).join('')}
        </div>
      </div>
      ${supportsBaseLora(im) ? `
      <div class="h3-pop-sec"><label>基座模型（UNET）</label>
        <select class="h3-select" data-base title="留空则沿用工作流里的 ${esc(im.workflow)}">
          <option value="">工作流默认</option>
          ${cand.unet.map(v => `<option value="${esc(v)}" title="${esc(v)}"${n.baseModel === v ? ' selected' : ''}>${esc(shortModelName(v))}</option>`).join('')}
        </select>
      </div>
      <div class="h3-pop-sec"><label>LoRA（可留空）</label>
        <select class="h3-select" data-lora>
          <option value="">不使用 LoRA</option>
          ${cand.lora.map(v => `<option value="${esc(v)}" title="${esc(v)}"${n.loraName === v ? ' selected' : ''}>${esc(shortModelName(v))}</option>`).join('')}
        </select>
        <select class="h3-select" data-lora-strength${n.loraName ? '' : ' disabled'}>
          ${[0.5, 0.6, 0.8, 1].map(s => `<option value="${s}"${Number(n.loraStrength || 0.8) === s ? ' selected' : ''}>强度 ${s}</option>`).join('')}
        </select>
      </div>` : ''}`;
  }

  pop.onclick = e => {
    const btn = e.target.closest('.h3-opt');
    if (!btn) return;
    if (btn.dataset.durPreset) {
      /* 标准档只写秒数，帧数换算交给引擎（与滑块同一条落点） */
      const v = Number(btn.dataset.durPreset);
      if (Number.isFinite(v)) {
        const s = segOf(n, true);
        s.duration = v; s.trimOut = v; n.duration = v;
        rememberDuration(v);
      }
    }
    if (btn.dataset.ar) {
      const ar = btn.dataset.ar;
      if (isVideoGen(n)) { const s = segOf(n, true); s.aspectRatio = ar; }
      n.aspectRatio = ar;
    }
    /* 长视频节点没有 seg/清晰度/数量概念：比例落 n.aspectRatio 就够了，
       下面那些单段字段不该碰（碰了会在提交时把无关值带进工作流 values）。 */
    if (n.type === 'longform') {
      renderPopover(n); renderPanel(); renderNodes(); scheduleSave();
      return;
    }
    if (btn.dataset.mp) {
      const v = Number(btn.dataset.mp);
      if (isVideoGen(n)) { const s = segOf(n, true); s.megapixels = v; }
      n.megapixels = v;
    }
    if (btn.dataset.long) n.imgLong = Number(btn.dataset.long);
    if (btn.dataset.count) n.imgCount = Number(btn.dataset.count);
    renderPopover(n); renderPanel(); renderNodes(); scheduleSave();
  };
  const baseSel = pop.querySelector('[data-base]');
  if (baseSel) {
    baseSel.onclick = e => e.stopPropagation();
    baseSel.onchange = () => {
      n.baseModel = baseSel.value || '';
      scheduleSave();
      toast(n.baseModel ? `基座已切换：${shortModelName(n.baseModel)}` : '基座已恢复工作流默认');
    };
  }
  const loraSel = pop.querySelector('[data-lora]');
  if (loraSel) {
    loraSel.onclick = e => e.stopPropagation();
    loraSel.onchange = () => {
      n.loraName = loraSel.value || '';
      renderPopover(n);
      scheduleSave();
    };
  }
  const loraStrSel = pop.querySelector('[data-lora-strength]');
  if (loraStrSel) {
    loraStrSel.onclick = e => e.stopPropagation();
    loraStrSel.onchange = () => {
      n.loraStrength = Number(loraStrSel.value) || 0.8;
      scheduleSave();
    };
  }
  const slider = pop.querySelector('[data-dur]');
  if (slider) slider.addEventListener('input', () => {
    const v = Number(slider.value);
    const s = segOf(n, true);
    s.duration = v; s.trimOut = v; n.duration = v;
    rememberDuration(v);
    slider.nextElementSibling.querySelector('b').textContent = v + 's';
    const note = pop.querySelector('[data-frame-note]');
    if (note) {
      const plan = h3FramePlan(v);
      note.textContent = `H3 实际 ${plan.frames} 帧 · ${plan.seconds}s（17k+5 网格）`;
    }
    $('#paramPill').textContent = `${aspectOf(n)} · ${h3Pixels(mpOf(n))} · ${v}s`;
    updatePromptFoot();
    scheduleSave();
  });
}

/* 长边档位。0 / '原图' 是前端专用值：清晰度也跟随底图，出图时量底图真实长边
   （见 sourceDims），不是这里能算的数值——调用方要按 0 单独处理。 */
function imgLongOf(n) {
  const v = n.imgLong;
  if (v === 0 || v === '0' || v === '原图') return 0;
  return Number(v || 1024);
}

