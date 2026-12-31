/* ---------------- 旧画布 {{Mixed N}} 的编号口径 ----------------
 * 旧画布的 Mixed 编的是「本节点全部素材」的序号（图在前、音频/视频在后），
 * 不是「第 N 张图」。2026-12-07 用户截图反馈「P5/P6 缺 2 份」就是这条：
 * 一个 4 图 + 2 音频的节点，{{Mixed 5}} / {{Mixed 6}} 被当成第 5/6 张图，
 * 而它们其实是两条音频（来源画布自己显示 A1 / A2）。
 *
 * 判据不写死任何一个值：导入时每个节点都带了来源素材表（`n.libtv.refTokens`：
 * token 原文 → mediaType + nodeId），有这份数据就按它定类型，
 * 再按 nodeId 落到本地连线上的同类型序号（用户后来改过连线也跟得上）；
 * 没有数据（手写的老画布）才退回「Mixed = Picture」的老口径，行为与以前一致。 */
const MEDIA_KIND_OF = {
  image: 'picture', picture: 'picture', img: 'picture',
  audio: 'audio', voice: 'audio', video: 'video'
};
function legacyMixedEntry(n, idx) {
  const book = n && n.libtv && n.libtv.refTokens;
  if (!book) return null;
  const want = '{{mixed' + idx + '}}';
  const keys = Object.keys(book);
  for (let i = 0; i < keys.length; i++) {
    // 数据是导入来的，空白/大小写不受我们控制：去空白再比；命中取值仍用原 key
    if (String(keys[i]).replace(/\s+/g, '').toLowerCase() === want) return book[keys[i]] || null;
  }
  return null;
}
function mediaKindOf(entry) {
  const raw = String((entry && (entry.mediaType || entry.kind)) || '').toLowerCase();
  return MEDIA_KIND_OF[raw] || '';
}
function localRefIndex(n, kind, nodeId) {
  if (!n || !nodeId) return 0;
  try {
    const hit = kind === 'video' || kind === 'audio'
      ? (r => r.kind === kind)
      : (r => r.kind !== 'video' && r.kind !== 'audio');
    const at = upstreamRefList(n.id).filter(hit).findIndex(r => r.srcId === nodeId);
    return at >= 0 ? at + 1 : 0;
  } catch (e) {
    return 0;
  }
}
/* 返回 { kind, idx }：kind 是本地口径（picture/video/audio），idx 是同类型序号 */
function legacyRefTarget(n, tagName, idx) {
  const name = String(tagName || '').toLowerCase();
  const base = { kind: (PROMPT_REF_ALIAS[name] || 'Picture').toLowerCase(), idx };
  if (name !== 'mixed') return base;
  const entry = legacyMixedEntry(n, idx);
  const kind = mediaKindOf(entry);
  if (!kind) return base;
  return { kind, idx: localRefIndex(n, kind, entry.nodeId) || base.idx };
}
/* 这段提示词里有几处引用是「悬空」的：编号超过节点实际接到的素材数。
 * 只数旧画布写法（{{Mixed N}} / (Mixed N)）—— <Picture 9> 是引擎原生语法，
 * 用户可能就想先写编号、稍后再接图，那种不该在这里被判成缺。 */
function refLackCount(n, text) {
  if (!n || typeof text !== 'string' || !text) return 0;
  const urls = {
    picture: promptRefUrls(n, 'picture'),
    video: promptRefUrls(n, 'video'),
    audio: promptRefUrls(n, 'audio')
  };
  let lack = 0;
  promptTokens(text, n).forEach(tk => {
    if (tk.text == null && tk.src && !(urls[tk.ref] || [])[tk.idx - 1]) lack++;
  });
  return lack;
}
/* 走服务端 webp 预览（带磁盘缓存）的两类地址：
   /assets/...  本地素材库
   /api/view     ComfyUI 导入的图 —— 服务端会先在本地资源库/ComfyUI 安装目录里找同名文件，
                 找到就直接缩，找不到才回源下载；这里不做额外判断，回源那种情况由
                 卡片上的 data-src 兜底换回原图。
   外部 http 图一律原样返回。 */
function thumbUrlFor(url, w) {
  if (!url) return '';
  return /^\/assets\//.test(url) || /^\/api\/view(\b|$)/.test(url)
    ? `/api/media-preview?url=${encodeURIComponent(url)}&w=${w}`
    : url;
}
/* 卡片缩略图的档位 = 「卡片在屏幕上的实际像素宽 × DPR」吸附到固定档。
 *
 * 2026-12-07 之前是「远景固定 96 / 近景固定 640」，再由 canvas-img-quality 的
 * auto 档换成源图长边：332px 的卡片放到 4K 源上会要 4096 档，单张 396KB ——
 * 而它 2 倍屏只需要 664 物理像素，800 档（49KB）就够，差 8 倍。
 * 不预生成固定档位的缩略图，改为按需现取，于是改成
 * 「按屏幕实际像素吸附档位」：远景 40px 卡自然落到 96 档，近景 332px 卡落到
 * 800 档，中间的半景自己落到 200/400 —— 不需要再看缩放阈值硬分两档。
 * 多留一档 96 是给整幅概览的：那时卡只有 40px，96 档 1~2KB 够看且最省。
 */
// hardcode-ok: 缩略图宽度档表（产品参数）。改档位只改这一行，前端全部从这里取。
const THUMB_TIERS = [96, 200, 400, 800, 1600];
/* DPR 上限 2：3 倍屏按 3 倍要图，单张再翻一倍体积，肉眼几乎看不出差别。 */
const THUMB_DPR_MAX = 2;
function thumbDpr() {
  const d = Number(window.devicePixelRatio) || 1;
  return Math.min(d, THUMB_DPR_MAX);
}
/* 屏幕像素 → 档位：取「不小于需求的最小档」，超上限取最大档。 */
function thumbTierFor(px) {
  const need = Math.max(1, Number(px) || 0) * thumbDpr();
  for (let i = 0; i < THUMB_TIERS.length; i += 1) {
    if (THUMB_TIERS[i] >= need) return THUMB_TIERS[i];
  }
  return THUMB_TIERS[THUMB_TIERS.length - 1];
}
/* 卡片档位：cssW / cssH 是卡片 CSS 宽高（cssH 可省，按方卡算），s 是画布缩放。
   w 档位限的是缩略图**长边**（app/media.py preview_width → PIL thumbnail），
   不是宽度：竖卡 9:16 若按宽要档，96 档只拿到 54×96 的位图铺 91px 宽就糊。
   所以按卡片屏上的较长边 × 缩放要长边像素；横卡 max=宽，与旧口径一致。
   远景 96 / 近景 800 是这条公式的自然结果，不是特例分支。 */
function thumbTierForCard(cssW, s, cssH) {
  const z = s == null ? ((state.view && state.view.s) || 1) : s;
  const long = Math.max(Number(cssW) || 0, Number(cssH) || 0);
  return thumbTierFor(long * z);
}
/* 唯一的真值出口：canvas-far-media.js 的远景阈值与最省档都从这里读，
   否则会出现「基线按 96 生成、补丁层还按 640 去降」的错位。 */
const FAR_THUMB_S = 0.26;
const FAR_THUMB_W = THUMB_TIERS[0];
window.__h3ThumbTier = { s: FAR_THUMB_S, w: FAR_THUMB_W };
window.__h3ThumbFit = {
  tiers: THUMB_TIERS, dpr: thumbDpr,
  forPx: thumbTierFor, forCard: thumbTierForCard,
};
/* src 是这枚 chip 在用户原文里的写法（旧画布的 `{{Mixed 1}}`）。带上它以后，
 * 序列化时原样写回去 —— 转换只是「显示 + 提交」两件事，不该顺手改掉画布上的原文。 */
function promptChipHtml(kind, index, url, src, missing) {
  const k = kind === 'audio' || kind === 'video' ? kind : 'picture';
  const keep = src ? ` data-ref-src="${esc(src)}"` : '';
  /* 缺素材分支：这段提示词引用了第 N 份素材，节点上却没有第 N 份（少连线 / 编号写大了）。
   * 原来这种情况退回纯文本 {{Mixed 3}}，混在一排缩略图 chip 中间根本看不出谁缺；
   * 给一枚虚线 chip，缺几处一眼能数出来。原文照样靠 data-ref-src 原样写回。 */
  if (missing) {
    const lack = k === 'audio' ? '缺音' : k === 'video' ? '缺片' : '缺图';
    return `<span class="h3-pchip is-missing" contenteditable="false" data-ref="${index}"`
      + ` data-ref-kind="${k}" data-ref-url="" data-ref-missing="1"${keep}`
      + ` title="第 ${index} 份${k === 'audio' ? '参考音频' : k === 'video' ? '参考视频' : '参考图'}不存在：这个节点接的素材不够 ${index} 份">`
      + `<em>P${index}</em><u>${lack}</u></span>`;
  }
  if (k === 'picture') {
    const thumb = thumbUrlFor(url, 96);
    return `<span class="h3-pchip" contenteditable="false" data-ref="${index}" data-ref-kind="picture" data-ref-url="${esc(url)}"${keep}>`
      + `<img src="${esc(thumb)}" data-src="${esc(url)}" alt=""><em>P${index}</em></span>`;
  }
  const ico = k === 'audio' ? ICON.audio : ICON.video;
  return `<span class="h3-pchip ${k === 'audio' ? 'h3-achip' : 'h3-vchip'}" contenteditable="false"`
    + ` data-ref="${index}" data-ref-kind="${k}" data-ref-url="${esc(url)}"${keep}>`
    + `<i class="h3-pchip-ico">${ico}</i><em>${k === 'audio' ? 'A' : 'V'}${index}</em></span>`;
}
/* 一次扫完两种写法：H3 的 <Picture 1>，以及旧画布的 {{Mixed 1}}（开关关掉时只认前者）。
   返回 [{text}] 与 [{ref, idx, src, raw}] 混排的数组，两个渲染入口共用，
   免得「正则扫一遍」这件事在编辑器/粘贴两条路上各写一份、慢慢走样。
   第二个参数是节点：旧写法的 Mixed 编号要按导入时的素材表定类型（见 legacyRefTarget），
   不给节点就退回「Mixed = Picture」的老口径。 */
const PROMPT_TOKEN_RE = /<(Picture|Video|Audio)\s+(\d{1,3})>|\{\{\s*(Mixed|Image|Img|Picture|Ref|Video|Audio|Voice)\s*(\d{1,3})\s*\}\}|[（(]\s*(Mixed|Image|Img|Picture|Ref|Video|Audio|Voice)\s*(\d{1,3})\s*[)）]/gi;
function promptTokens(text, n) {
  const src = typeof text === 'string' ? text : '';
  const conv = refConvertOn();
  const re = new RegExp(PROMPT_TOKEN_RE.source, 'gi');
  const out = [];
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ text: src.slice(last, m.index) });
    const raw = m[0];
    if (m[1]) {
      out.push({ ref: m[1].toLowerCase(), idx: Number(m[2]), src: '', raw });
    } else {
      /* 两种旧写法共用一套处理：{{Mixed 1}} 在第 3/4 组，(Mixed 1) 在第 5/6 组 */
      const tagName = m[3] || m[5];
      const idx = Number(m[4] || m[6]);
      if (conv && tagName && idx >= 1 && idx <= 32) {
        const target = legacyRefTarget(n, tagName, idx);
        out.push({ ref: target.kind, idx: target.idx, src: raw, raw });
      } else {
        out.push({ text: raw });      // 开关关掉 / 编号越界：原样留着
      }
    }
    last = m.index + raw.length;
  }
  if (last < src.length) out.push({ text: src.slice(last) });
  return out;
}

function serializePromptNode(root) {
  let out = '';
  [...root.childNodes].forEach((ch, i) => {
    if (ch.nodeType === 3) out += ch.textContent;
    else if (ch.nodeType !== 1) return;
    else if (ch.classList && ch.classList.contains('h3-pchip')) {
      // 有原文就写原文：用户写的 {{Mixed 1}} 不该因为「显示成缩略图」就被改掉
      if (ch.dataset.refSrc) { out += ch.dataset.refSrc; return; }
      const k = ch.dataset.refKind;
      const tag = k === 'audio' ? 'Audio' : k === 'video' ? 'Video' : 'Picture';
      out += `<${tag} ${ch.dataset.ref}>`;
    }
    else if (ch.tagName === 'BR') out += '\n';
    else {
      if (i > 0 && out && !out.endsWith('\n')) out += '\n';
      const inner = serializePromptNode(ch);
      // 回车产生的空块（<div><br></div>）只算一个换行，别叠成两个
      if (!(i > 0 && !inner.replace(/\n/g, ''))) out += inner;
    }
  });
  return out;
}
function promptTextOf(box) {
  if (!box) return '';
  if ('value' in box) return box.value;
  return serializePromptNode(box);
}

/* 浏览器复制 chip 时只会留下可见文本（P1 / V2 / A1），而且常常被塞成单独一行。
   粘贴时把这些「裸引用」按目标节点的参考图还原成 <Picture n>；只有该编号确实
   指向一张图时才换，避免把正文里正常的 P1 吃掉。 */
function normalizePlainRefs(text, urls) {
  const tagOf = { P: 'Picture', V: 'Video', A: 'Audio' };
  const kindOf = { P: 'picture', V: 'video', A: 'audio' };
  return String(text).replace(/(^|\n)[ \t]*([PVA])(\d{1,2})[ \t]*(?=\n|$)/g,
    (all, lead, ch, num) => {
      const kind = kindOf[ch];
      const idx = Number(num);
      return (urls[kind] || [])[idx - 1] ? `${lead}<${tagOf[ch]} ${idx}>` : all;
    });
}

/* 纯文本 → 提示词节点树：<Picture 3> 这类引用要还原成行内 chip（缩略图），
   否则从别的画布/节点复制过来只会剩一串 P1。
   目标节点没有第 n 张参考图时保留字面量，别造一个点不开的空 chip。 */
function promptTextNodes(n, text) {
  const urls = {
    picture: promptRefUrls(n, 'picture'),
    video: promptRefUrls(n, 'video'),
    audio: promptRefUrls(n, 'audio')
  };
  text = normalizePlainRefs(text, urls);
  const nodes = [];
  const pushText = s => {
    if (!s) return;
    String(s).split(/\r?\n/).forEach((part, i) => {
      if (i) nodes.push(document.createElement('br'));
      if (part) nodes.push(document.createTextNode(part));
    });
  };
  promptTokens(text, n).forEach(tk => {
    if (tk.text != null) { pushText(tk.text); return; }
    const url = urls[tk.ref][tk.idx - 1];
    if (!url) { pushText(tk.raw); return; }
    const tpl = document.createElement('template');
    tpl.innerHTML = promptChipHtml(tk.ref, tk.idx, url, tk.src);
    nodes.push(tpl.content.firstChild);
  });
  return nodes;
}
function togglePromptEmpty(box) {
  if (!box) return;
  const empty = !serializePromptNode(box).trim() && !box.querySelector('.h3-pchip');
  box.classList.toggle('is-empty', empty);
}
function renderPromptEditor(n, text) {
  const box = $('#promptBox');
  if (!box) return;
  const src = String(text ?? '');
  if ('value' in box) { box.value = src; return; }
  const urls = {
    picture: promptRefUrls(n, 'picture'),
    video: promptRefUrls(n, 'video'),
    audio: promptRefUrls(n, 'audio')
  };
  let html = '';
  promptTokens(src, n).forEach(tk => {
    if (tk.text != null) { html += esc(tk.text); return; }
    const url = urls[tk.ref][tk.idx - 1];
    if (url) html += promptChipHtml(tk.ref, tk.idx, url, tk.src);
    else if (tk.src) html += promptChipHtml(tk.ref, tk.idx, '', tk.src, true);
    else html += esc(tk.raw);
  });
  box.innerHTML = html;
  togglePromptEmpty(box);
}
function setPromptText(n, text) {
  const box = $('#promptBox');
  if (!box) return;
  const val = String(text ?? '');
  if ('value' in box) box.value = val;
  else renderPromptEditor(n, val);
  togglePromptEmpty(box);
}
function currentRange() {
  const sel = window.getSelection();
  return sel && sel.rangeCount ? sel.getRangeAt(0) : null;
}
function textBeforeRange(range, root) {
  try {
    const pre = range.cloneRange();
    pre.selectNodeContents(root);
    pre.setEnd(range.startContainer, range.startOffset);
    return pre.toString();
  } catch (e) {
    return '';
  }
}
function insertNodesAtCaret(nodes) {
  const box = $('#promptBox');
  const sel = window.getSelection();
  if (!box || !sel) return;
  let range;
  if (!sel.rangeCount || !box.contains(sel.anchorNode)) {
    range = document.createRange();
    range.selectNodeContents(box);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  } else {
    range = sel.getRangeAt(0);
  }
  range.deleteContents();
  const frag = document.createDocumentFragment();
  nodes.forEach(nd => nd && frag.appendChild(nd));
  const lastNode = frag.lastChild;
  range.insertNode(frag);
  if (lastNode) {
    const after = document.createRange();
    after.setStartAfter(lastNode);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
  }
}

/* @ 选择参考图（像 seedance / 即梦那样直接选图） */
let mentionEl = null;
let mentionItems = [];
let mentionIndex = 0;
let mentionLen = 0;

function closeMention() {
  if (mentionEl) mentionEl.hidden = true;
  mentionItems = [];
  mentionIndex = 0;
  mentionLen = 0;
}
function mentionOpen() {
  return !!(mentionEl && !mentionEl.hidden && mentionItems.length);
}
function ensureMentionEl() {
  if (mentionEl) return mentionEl;
  mentionEl = document.createElement('div');
  mentionEl.className = 'h3-mention';
  mentionEl.hidden = true;
  // mousedown 而不是 click：别让输入框先失焦，选区丢了就插不进去
  mentionEl.addEventListener('mousedown', e => {
    const it = e.target.closest('[data-mention-index]');
    if (!it) return;
    e.preventDefault();
    insertMentionRef(Number(it.dataset.mentionIndex));
  });
  document.body.appendChild(mentionEl);
  return mentionEl;
}
function mentionAtCaret() {
  const box = $('#promptBox');
  const sel = window.getSelection();
  if (!box || !sel || !sel.rangeCount || !box.contains(sel.anchorNode)) return null;
  const range = sel.getRangeAt(0);
  if (!range.collapsed) return null;
  const before = textBeforeRange(range, box);
  // 中文标点后面紧跟 @ 也要能弹（所以不要求 @ 前是空白）
  const m = /@([^\s@]{0,10})$/.exec(before);
  if (!m) return null;
  return { query: m[1] || '', len: 1 + (m[1] || '').length, range };
}
function maybeOpenMention(n) {
  const hit = mentionAtCaret();
  if (!hit) { closeMention(); return; }
  const thumbs = promptImageThumbs(n);
  if (!thumbs.length) { closeMention(); return; }
  const q = hit.query.trim();
  const items = thumbs.map((url, i) => ({ index: i + 1, url }))
    .filter(it => !/^\d+$/.test(q) || String(it.index).startsWith(q));
  if (!items.length) { closeMention(); return; }
  mentionItems = items;
  mentionIndex = 0;
  mentionLen = hit.len;
  const el = ensureMentionEl();
  el.innerHTML = `<div class="h3-mention-head">插入参考图 · ↑↓ 选择 / Enter 确认</div>`
    + items.map((it, i) => `<div class="h3-mention-item${i === 0 ? ' on' : ''}" data-mention-index="${it.index}">
        <img src="${esc(thumbUrlFor(it.url, 96))}" data-src="${esc(it.url)}" alt="">
        <b>Picture ${it.index}</b><small>P${it.index}</small>
      </div>`).join('');
  el.hidden = false;
  const boxRect = $('#promptBox').getBoundingClientRect();
  const caret = hit.range.getBoundingClientRect();
  // 光标滚出可视区时 rect 会跑到屏幕外，这时退回到输入框左下角锚定
  const inView = caret && caret.bottom > boxRect.top && caret.bottom <= boxRect.bottom + 1;
  const ax = inView ? caret.left : boxRect.left;
  const ay = inView ? caret.bottom : boxRect.bottom;
  const left = clamp(ax, 8, innerWidth - el.offsetWidth - 8);
  let top = ay + 6;
  if (top + el.offsetHeight > innerHeight - 8) top = Math.max(8, ay - el.offsetHeight - 10);
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}
function moveMention(delta) {
  if (!mentionItems.length) return;
  mentionIndex = (mentionIndex + delta + mentionItems.length) % mentionItems.length;
  mentionEl.querySelectorAll('.h3-mention-item').forEach((el, i) => el.classList.toggle('on', i === mentionIndex));
  const on = mentionEl.querySelector('.h3-mention-item.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}
/* 删掉光标前的 @query 这几个字符 */
function deleteBackChars(len) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return;
  const r = sel.getRangeAt(0);
  if (!r.collapsed) { r.deleteContents(); return; }
  const node = r.startContainer;
  if (node.nodeType === 3 && r.startOffset > 0) {
    const n = Math.min(len, r.startOffset);
    const del = document.createRange();
    del.setStart(node, r.startOffset - n);
    del.setEnd(node, r.startOffset);
    del.deleteContents();
    del.collapse(true);
    sel.removeAllRanges();
    sel.addRange(del);
  }
}
function insertMentionRef(index) {
  const n = nodeById(state.panelId);
  const box = $('#promptBox');
  if (!n || !box) { closeMention(); return; }
  const url = promptImageThumbs(n)[index - 1];
  if (!url) { closeMention(); return; }
  const len = mentionLen;
  closeMention();
  box.focus();
  deleteBackChars(len);
  const before = textBeforeRange(currentRange(), box);
  const pad = before && !/\s$/.test(before) ? ' ' : '';
  const tpl = document.createElement('template');
  tpl.innerHTML = promptChipHtml('picture', index, url);
  const nodes = [];
  if (pad) nodes.push(document.createTextNode(pad));
  nodes.push(tpl.content.firstChild, document.createTextNode(' '));
  insertNodesAtCaret(nodes);
  togglePromptEmpty(box);
  setPromptOf(n, promptTextOf(box));
  updatePromptFoot();
  scheduleSave();
  toast(`已插入 Picture ${index}`);
}

/* chip 悬停大图预览 */
let refPeekEl = null;
let refPeekTimer = null;
function ensurePeekEl() {
  if (refPeekEl) return refPeekEl;
  refPeekEl = document.createElement('div');
  refPeekEl.className = 'h3-ref-peek';
  refPeekEl.hidden = true;
  document.body.appendChild(refPeekEl);
  return refPeekEl;
}
function showRefPeek(chip, x, y) {
  const url = chip.dataset.refUrl || '';
  if (!url) return;
  const kind = chip.dataset.refKind === 'audio' || chip.dataset.refKind === 'video' ? chip.dataset.refKind : 'picture';
  const el = ensurePeekEl();
  if (kind === 'picture') {
    el.innerHTML = `<img src="${esc(thumbUrlFor(url, 720))}" data-src="${esc(url)}" alt="">`
      + `<span>Picture ${esc(chip.dataset.ref)} · 输入 @ 可换一张</span>`;
  } else {
    const tag = kind === 'audio' ? 'Audio' : 'Video';
    el.innerHTML = `<div class="h3-peek-ref">${kind === 'audio' ? ICON.audio : ICON.video}`
      + `<b>${tag} ${esc(chip.dataset.ref)}</b><span>参考${kind === 'audio' ? '音频' : '视频'}</span></div>`;
  }
  el.hidden = false;
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = clamp(x + 14, 8, innerWidth - w - 8) + 'px';
  el.style.top = clamp(y - h - 12, 8, innerHeight - h - 8) + 'px';
}
function hideRefPeek() {
  clearTimeout(refPeekTimer);
  if (refPeekEl) refPeekEl.hidden = true;
}
function aspectOf(n) {
  const s = isVideoGen(n) ? segOf(n, false) : null;
  return s?.aspectRatio || n.aspectRatio || '16:9';
}
function mpOf(n) {
  const s = isVideoGen(n) ? segOf(n, false) : null;
  return Number(s?.megapixels || n.megapixels || MP_DEFAULT) || MP_DEFAULT;
}
function durationOf(n) {
  const s = isVideoGen(n) ? segOf(n, false) : null;
  return Number(s?.duration || n.duration || 5) || 5;
}
function h3Pixels(mp) {
  const t = MP_OPTIONS.find(o => Math.abs(o.v - Number(mp)) < 0.001);
  return t ? t.t : Math.round(Number(mp) * 1000) + 'P';
}
/* 按比例 + 长边换算 latent 宽高（短边对齐 8 像素）。
   「保持原图比例」是个非 W:H 的特殊值：它不在这里算（要用底图真实尺寸），
   这里只兜底成方形，避免 NaN 顺着 width/height 传到 compose。真正的换算在
   runImage 里量到底图后走 sourceDims()。 */
function fitDims(r, L) {
  return r >= 1
    ? { w: L, h: Math.round(L / r / 8) * 8 }
    : { w: Math.round(L * r / 8) * 8, h: L };
}
function imgDims(ratio, longSide) {
  const L = Number(longSide) || 1024;
  const [rw, rh] = String(ratio).split(':').map(Number);
  if (!rw || !rh) return { w: L, h: L };
  return fitDims(rw / rh, L);
}
/* 保持原图比例：用底图真实像素宽高比 + 当前清晰度档（长边）算 latent 宽高。
   与 imgDims 同一套短边对齐规则，-only 比例来源不同（实测像素 vs 枚举字符串）。
   longSide 传 0 表示清晰度也是「原图」：直接用底图自己的长边（不缩放），
   只夹到目录声明的 4096 上限，避免 8K 原图把显存撑爆。 */
function sourceDims(w, h, longSide) {
  const sw = Number(w), sh = Number(h);
  if (!sw || !sh) return null;
  const L = Number(longSide) > 0 ? Number(longSide) : Math.max(sw, sh);
  return fitDims(sw / sh, Math.min(L, 4096));
}
function rectOf(n) {
  return { x: Number(n.x || 0), y: Number(n.y || 0), w: cardSize(n).w, h: cardSize(n).h + 24 };
}
function cardSize(n) {
  const kind = cardKind(n);
  if (kind === 'video') return sized(n, 430, 242);
  if (kind === 'text') return { w: 300, h: 110 };
  if (kind === 'audio') return sized(n, 332, 168);
  return sized(n, 332, 220);
}
/* 手动拖过右下角缩放柄就用节点自己的尺寸（cardW/cardH），否则用默认卡片尺寸。
   显式尺寸按实际值走：紧凑档竖卡宽可到 124（220×9/16），若仍按旧下限 160 算，
   端口点比真实卡边外飘 36px，连线线头脱离卡片（2026-12-23「画布主题断线」）。
   缺省尺寸的兜底下限只作用于没写 cardW/cardH 的节点。 */
function sized(n, w, h) {
  const cw = Number(n && n.cardW), ch = Number(n && n.cardH);
  return {
    w: Math.round(cw > 0 ? clamp(cw, 40, 1600) : clamp(w, 160, 1600)),
    h: Math.round(ch > 0 ? clamp(ch, 40, 1600) : clamp(h, 100, 1600))
  };
}
function cardKind(n) {
  if (!n) return 'image';
  if (isVideoGen(n)) return 'video';
  /* 长视频节点按视频卡画（成片/进度都在卡片上），run 走 job 编排通道 */
  if (n.type === 'longform') return 'video';
  if (isVoiceGen(n)) return 'audio';
  if (n.type === 'prompt') return 'text';
  const m = primaryMedia(n);
  if (m && (m.kind === 'video' || guessKind(m.url) === 'video')) return 'video';
  if (m && (m.kind === 'audio' || guessKind(m.url) === 'audio')) return 'audio';
  return 'image';
}

/* 视频节点的成片来源：优先自己 segment 的结果，其次下游 output 节点 */
function videoResultOf(n) {
  if (!n) return null;
  /* 长视频节点：job 成片（finalUrl / images 里 kind=video 的那条）就是卡片主视频 */
  if (n.type === 'longform') {
    if (n.finalUrl) return { url: n.finalUrl, kind: 'video', name: '长片' };
    const pool = Array.isArray(n.images) ? n.images : [];
    const m = pool.find(i => i && (i.kind === 'video' || guessKind(i.url) === 'video'));
    return m ? { url: m.url, kind: 'video', name: m.name || '长片' } : null;
  }
  if (isVideoGen(n)) {
    const s = segOf(n, false);
    const r = s?.result || (Array.isArray(s?.results) ? s.results[0] : null);
    if (r) { const u = mediaUrl(r); if (u) return { url: u, kind: 'video', name: r.name || '' }; }
    const out = downstreamOutput(n.id);
    // 共享汇总节点（多个生成节点都连同一个 output）不属于任何单个节点，
    // 否则一个单元出片后，所有还没出片的单元都会显示这条视频。
    if (out) {
      const fanIn = connTo(out.id).filter(c => { const f = nodeById(c.from); return f && isGen(f); }).length;
      const m = fanIn <= 1 ? nodeImages(out).find(i => (i.kind || guessKind(i.url)) === 'video') : null;
      if (m) return m;
    }
    return null;
  }
  const m = primaryMedia(n);
  return m;
}
/* 生成节点的「成片」下游：还被别的节点引用的 output 是素材，不能当成这一镜的结果。
   否则从生成节点误连到一张图片后，下一次出片会把生成的视频直接覆盖到那张素材上。 */
function downstreamOutput(genId) {
  const c = connFrom(genId).find(c => {
    const t = nodeById(c.to);
    if (!t || t.type !== 'output') return false;
    return !state.connections.some(x => x.from === t.id);
  });
  return c ? nodeById(c.to) : null;
}

