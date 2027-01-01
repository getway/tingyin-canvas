/* 节点正下方的轻提示词条 + 视频 hover 自动播放（补丁层 追加，不改基线一行）
 *
 * 选中态布局（用户 2026-11-07 截图）：点开节点提示词在正下方，
 * 带「上传 / 画布参考 / 风格」按钮、右下角放大；视频节点鼠标悬停自动播放、
 * 生成有管控（进度 + 取消）。
 *
 * 2026-11-08 第九轮（用户：放大版和缩小版内容基本相同，只改大小框就好）：
 *   ⤢ / ⤡ 不再打开上游完整面板，只是在**同一个 dock DOM** 上切 .nd-large，
 *   大小两态的 DOM、按钮、事件、数据源完全相同，只由 CSS 改宽高/缩略图尺寸。
 *
 * 2026-11-10（用户：提示词框简单模式和高级模式交互合并，只不过可以放大缩小而已）：
 *   工具行不再有「高级面板」——画布上只有这一个提示词框，⤢ 只改大小。
 *   原先只在完整面板里的两件提示词事搬进本框（两态同源，不随大小出现/消失）：
 *   · 「模板」= 六段式骨架（原来面板的 六段式 / 提示词模板）；
 *   · 「版本」= 自建生成历史浮层（缩略图 / 换最终版 / 「文」看这一版提示词），
 *     不再借道 #panel；面板的「文」仍由 canvas-version-prompt.js 接管。
 *   完整面板只剩「参数 N」这一个入口（点开带 nd-params-only，只显示模型参数，
 *   提示词/历史/工具/生成条全部收起），从视觉上不再算「第二种提示词模式」。
 *
 * 交互统一（用户：点击缩略图默认放大，shift+点击默认加到框里）：
 *   - dock 参考条：点击 → 自建大图预览浮层；Shift+点击 → 把 <Picture N> /
 *     <Video N> / <Audio N> 插进 textarea 光标处（"加到框里"）。
 *   - 上游完整面板 #panelRefs 的 .h3-ref 由 canvas-ref-click.js 反转点击语义，
 *     口徑与 dock 一致；两处的缩略图都不再被 flex 压成扁条。
 *
 * 2026-11-12（用户：dock「模板」的替换确认别弹系统框）：
 *   「模板」在提示词已有内容时先确认再整体替换，原来调 window.confirm——浅色系统框
 *   压在深色画布上很割裂。改走 canvas-dialog.js 的 window.__dlg.confirm（站内深色
 *   弹层），弹层没加载时回退原生 confirm，不会「点了没反应」。函数变 async，回来
 *   再校验提示词没被别人改过，避免把骨架盖到换过的节点上。
 *
 * 2026-11-12（用户：版本不再放到节点的框里面，而是弹窗的部分）：
 *   参考条原来在末尾挂一排版本缩略图（最新/次新/最终 + 「终」角标），生成节点和
 *   素材卡都靠它在框内切换。现在条里只放参考素材；版本统一走「版本」按钮的弹窗
 *   ——图片/视频开生成历史大弹窗（canvas-gen-history），音色开框旁历史浮层。
 *   素材卡不再藏「版本」按钮：≥2 版才出现，点了同样开弹窗换最终版；
 *   只有一版按钮不出，素材卡保持「替换 / 工具」。取版本缩略图的函数与对应的
 *   角标样式一并移除（不膨胀，R11）。
 *   同日稍后（素材卡右上角是替换和版本）：素材的替换/版本入口
 *   最终落在卡片右上角圆钮（canvas-asset-bridge.js 的 ab-card-tools），dock 的
 *   「版本」按钮对素材卡重新藏起，素材卡还是「替换 / 工具」两个 dock 入口。
 *
 * 2026-11-15（用户：「这个素材的底下工具和替换完全没必要，图片中已经有替换」）：
 *   素材卡不再出浮框（hostOf 直接返回空）。浮框里本来没有提示词——素材卡只剩
 *   「替换 / 工具」两颗按钮和一行文件名，而替换已经在卡片右上角的 ⇄ 圆钮上、
 *   裁剪/旋转/翻转在右键菜单里（canvas-img-context）、视频截帧也补进了右键，
 *   一个入口都不少。生成节点（图片/视频/音色）的浮框行为完全不变。
 *
 * 与上游面板的分工（R3：不改 openPanel——单击节点弹完整面板是上游固定行为）：
 *   - 完整面板（h3-panel）开着时，dock 隐藏；用户关掉面板后节点仍选中，dock 在
 *     节点正下方接管轻量编辑。参数面板（nd-params-only）同理：只借它的参数表单。
 *   - 提示词：dock 用纯文本 textarea，写回 __h3.setPromptOf（视频节点写当前段的
 *     prompt，与面板同数据源，不会分叉）；富文本 <Picture n> chip 的渲染仍只在
 *     完整面板里，token 本身两边等价（textarea 里直接写 <Picture 1> 也能生成）。
 *   - 生成：state.panelId = selId 后触发 #runBtn 的 click——runCurrent 是上游
 *     面板按钮的既有监听（h3-canvas.js:3967），我们只借用入口不复制逻辑；
 *     进度读 state.running[id]（waitTask 的 onProgress 账本），取消读上游自己写的
 *     localStorage: h3.pending.<canvasId>（与 task-cancel.js 同一份账，不另记）。
 *   - 上次失败原因（n.runError）在框下留一行可点击复制的记录（原来只在面板里）。
 *   - 上传/替换：媒体节点（image / minimax）走资产桥的版本池替换（__ab.replaceImage
 *     / replaceVideo）；音色/提示词/待生成节点走「上传为参考并连线」（__ab.addAssetNode
 *     + connectBridge），选中态保持不变。
 *   - 视频 hover 自动播放：事件委托，muted 预览播放；用户点过播放键（上游 playInline）
 *     之后交还控制权（有声，hover 不再抢暂停）。
 */
(() => {
  'use strict';

  /* ----------------------------- 基础工具 ----------------------------- */

  const st = () => (window.__h3 && window.__h3.state) || null;

  /* 拿画布状态里**最新的**那份节点。
     别用 nodeById：那是各模块自己 IIFE 里的内部函数，跨模块根本拿不到——参数条
     回调里调它一次抛一次 ReferenceError，pill 与弹层就停在旧值上（实测 2026-11-28，
     控制台 `nodeById is not defined`）。 */
  function liveNode(n) {
    const rows = (st() || {}).nodes || [];
    return rows.find(x => x.id === (n && n.id)) || n;
  }

  function toast(msg, isErr) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), isErr ? 4200 : 2200);
  }

  const esc = s => String(s ?? '').replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const pickEl = id => document.getElementById('n_' + id);

  /* 字数后面跟一句「· 引用 N 处」：这张卡是用户真正打字的地方，
     光在右侧面板报数不够 —— 用户看不到「这几处会被改写成 <Picture N>」，
     就会以为 {{Mixed 1}} 是白写的。计数走 __h3.promptTokens（与面板同一份分词）。 */
  function countLabel(text, n) {
    const s = typeof text === 'string' ? text : '';
    const u = refUsage(n, s);
    const refs = u.list.reduce((a, x) => a + x.n, 0);
    return s.length + ' 字'
      + (refs ? ` · 引用 ${refs} 处` : '')
      + (u.lack ? ` · 缺 ${u.lack} 份` : '');
  }

  /* 旧画布的两种写法（{{Mixed 1}} / (Mixed 1)）：不管开关关没关都要能数出来，
     否则「关掉转换」时引用条整个消失，用户连开关都点不回来了。 */
  const LIBTV_REF_RE = /\{\{\s*(?:mixed|image|img|picture|ref|video|audio|voice)\s*\d{1,3}\s*\}\}|[（(]\s*(?:mixed|image|img|picture|ref|video|audio|voice)\s*\d{1,3}\s*[)）]/gi;
  function libtvCount(text) {
    const s = typeof text === 'string' ? text : '';
    return (s.match(LIBTV_REF_RE) || []).length;
  }

  /* 正文里到底引用了哪几份素材 —— textarea 塞不进 chip，这是「体现」的唯一位置。
     逐条对上本节点实际接到的素材：有 = 缩略图 + 次数；没有 = 虚线「缺」。
     编号口径与提交时同一份（__h3.promptRefUrls 的 P1..Pn 顺序）。 */
  function refUsage(n, text) {
    const s = typeof text === 'string' ? text : '';
    const out = { list: [], lack: 0 };
    const H = window.__h3 || {};
    if (!H.promptTokens) return out;
    const pool = { picture: [], video: [], audio: [] };
    if (n) {
      try {
        pool.picture = (H.promptRefUrls ? H.promptRefUrls(n, 'picture') : []) || [];
        pool.video = (H.promptRefUrls ? H.promptRefUrls(n, 'video') : []) || [];
        pool.audio = (H.promptRefUrls ? H.promptRefUrls(n, 'audio') : []) || [];
      } catch (e) { }
    }
    const map = new Map();
    let toks = [];
    try { toks = H.promptTokens(s, n) || []; } catch (e) { toks = []; }
    toks.forEach(tk => {
      if (!tk || tk.text != null) return;
      const key = tk.ref + ':' + tk.idx;
      let hit = map.get(key);
      if (!hit) {
        const url = (pool[tk.ref] || [])[tk.idx - 1] || '';
        hit = {
          kind: tk.ref, idx: tk.idx, url,
          code: (tk.ref === 'audio' ? 'A' : tk.ref === 'video' ? 'V' : 'P') + tk.idx,
          n: 0
        };
        map.set(key, hit);
      }
      hit.n++;
    });
    out.list = [...map.values()];
    out.lack = out.list.filter(x => !x.url).length;
    return out;
  }

  /* 引用预览条：`引用 [P1 ×4] [A1 ×8] [缺 1 份]            libtv 转换 开`
     点 chip → 在正文里选中那处引用；虚线 chip 说明编号超过实际素材数。 */
  let lastBarSig = null;
  function paintRefBar(n, text) {
    const bar = dock.querySelector('.nd-refbar');
    if (!bar) return;
    const s = typeof text === 'string' ? text
      : ((dock.querySelector('.nd-prompt') || {}).value || '');
    const H = window.__h3 || {};
    const on = !!(H.refConvertOn && H.refConvertOn());
    const raw = libtvCount(s);
    const u = refUsage(n, s);
    const sig = (n ? n.id : '') + '|' + (on ? 1 : 0) + '|' + raw + '|'
      + u.list.map(x => x.code + 'x' + x.n + (x.url ? '' : '!')).join(',');
    const show = u.list.length > 0 || raw > 0;
    if (sig === lastBarSig) { setHidden(bar, !show); return; }
    lastBarSig = sig;
    setHidden(bar, !show);
    if (!show) { bar.innerHTML = ''; return; }
    const chips = u.list.map(x => {
      const missing = !x.url;
      const kindName = x.kind === 'audio' ? '参考音频' : x.kind === 'video' ? '参考视频' : '参考图';
      const title = missing
        ? `${x.code} 缺${kindName.slice(-1)}：正文引用了第 ${x.idx} 份${kindName}，这个节点没接够`
        : `点击插入到光标处 · Shift+点击在正文里定位（共 ${x.n} 处）`;
      let inner;
      if (missing) inner = '<span class="nd-rb-ico">?</span>';
      else if (x.kind === 'picture') {
        inner = `<img src="${esc(thumbUrl(x.url, 96))}" data-src="${esc(x.url)}" alt="" draggable="false"`
          + ` onerror="this.onerror=null;this.src=this.dataset.src">`;
      } else {
        inner = `<span class="nd-rb-ico">${x.kind === 'audio' ? '♪' : '▶'}</span>`;
      }
      return `<span class="nd-rb${missing ? ' is-missing' : ''}" data-nd="refhit"`
        + ` data-kind="${x.kind}" data-idx="${x.idx}" data-code="${x.code}"`
        + ` title="${esc(title)}">${inner}<em>${x.code}</em><b>×${x.n}</b></span>`;
    }).join('');
    bar.innerHTML = '<span class="nd-rb-label">引用</span>' + chips
      + (u.lack ? `<span class="nd-rb-warn">缺 ${u.lack} 份</span>` : '')
      + `<button class="nd-rb-conv${on ? ' on' : ''}" data-nd="refconv"`
      + ` title="开：{{Mixed 1}} / (Mixed 1) 当作 <Picture 1>，提交前自动改写；关：原文一个字不动">`
      + `libtv 转换 ${on ? '开' : '关'}</button>`;
  }

  /* 点引用 chip：把正文里对应那处选中（textarea 会自动滚过去）。
     旧写法两种都要认，否则「开关开着、chip 是 P2、正文写着 (Mixed 2)」时定位不到。 */
  function focusRefInPrompt(n, kind, idx) {
    const ta = dock.querySelector('.nd-prompt');
    if (!ta || !idx) return;
    const tag = kind === 'audio' ? 'Audio' : kind === 'video' ? 'Video' : 'Picture';
    const nums = String(idx);
    const pats = [
      new RegExp(`<${tag}\\s+${nums}>`, 'i'),
      new RegExp(`\\{\\{\\s*(?:mixed|image|img|picture|ref|video|audio|voice)\\s*${nums}\\s*\\}\\}`, 'i'),
      new RegExp(`[（(]\\s*(?:mixed|image|img|picture|ref|video|audio|voice)\\s*${nums}\\s*[)）]`, 'i')
    ];
    for (const re of pats) {
      const m = re.exec(ta.value || '');
      if (!m) continue;
      ta.focus();
      if (ta.setSelectionRange) ta.setSelectionRange(m.index, m.index + m[0].length);
      return;
    }
    toast('正文里找不到这条引用');
  }

  /* 长提示词折叠：估算折行数 >2 才折（CJK 按 1 字宽、其余 0.55 估）。
     折叠只改框高，不动正文/生成逻辑；聚焦编辑自动展开、失焦收回，
     点「展开提示词」显式展开后失焦不收，再点「收起」才收。 */
  function promptIsLong(ta, s) {
    const w = (ta && ta.clientWidth) || 0;
    if (!w) return s.length > 90;
    const fs = parseFloat(getComputedStyle(ta).fontSize) || 12.5;
    const perLine = Math.max(8, (w - 24) / fs);
    let lines = 0;
    for (const seg of s.split('\n')) {
      let units = 0;
      for (const ch of seg) units += ch.charCodeAt(0) > 255 ? 1 : 0.55;
      lines += Math.max(1, Math.ceil(units / perLine));
      if (lines > 2) return true;
    }
    return false;
  }
  function paintPromptFold(text) {
    const ta = dock.querySelector('.nd-prompt');
    const btn = dock.querySelector('.nd-prompt-fold');
    if (!ta || !btn) return;
    const s = typeof text === 'string' ? text : (ta.value || '');
    const long = promptIsLong(ta, s);
    const open = ndState.large || ndState.promptEditing || ndState.promptOpen;
    const folded = long && !open;
    const was = dock.classList.contains('nd-prompt-folded');
    dock.classList.toggle('nd-prompt-folded', folded);
    btn.hidden = !long || ndState.large;
    const label = (folded || (!open && long)) ? '展开提示词 ▾' : '收起提示词 ▴';
    if (btn.textContent !== label) btn.textContent = label;
    if (was !== folded) { schedulePromptChips(); if (window.__ndWake) window.__ndWake(2); }
  }

  /* 字数 + 引用计数一起刷（缺图时数字转琥珀色） */
  function paintCount(n, text) {
    paintPromptFold(text);
    const cnt = dock.querySelector('.nd-count');
    const s = typeof text === 'string' ? text : '';
    if (cnt) {
      const label = countLabel(s, n);
      if (cnt.textContent !== label) cnt.textContent = label;
      cnt.classList.toggle('warn', / 缺 \d+ 份/.test(label));
    }
    paintRefBar(n, s);
    schedulePromptChips(n, s);
  }

  /* ---------------- 正文里的引用缩略图（覆盖层） ----------------
     textarea 里塞不进带图的 chip：正文写了 {{Mixed 3}} 就只能是这七个字，
     用户看不出它指哪一张（2026-11-15 截图反馈「增加了没有缩略图」）。
     做法：正文一个字都不改，在框上面盖一层只读覆盖层 ——
       1) 用一份与 textarea 同宽、同字体、同内边距的「镜像」量出每处引用
          在文本流里的确切矩形（同一处折行，量出来的位置才对得上）；
       2) 把胶囊（缩略图 + P3）画在那个矩形上，**完全遮住**原来那串文字。
     2026-11-29 用户改口径：「有缩略图了 picture 文字就不用显示，其他同类属性一样」。
     因此胶囊按文字矩形两侧各多盖一点（镜像与 textarea 的字体渲染差半个字），
     跨行引用按每一段各画一枚而不是跳过 —— 只要引用画出来了，原文就不许露出来。
     编辑、输入法、Ctrl+Z 仍然全部走原生 textarea，不碰选中与撤销栈。 */
  let ovlMirror = null;
  let ovlTimer = 0;
  /* 每颗胶囊在 textarea「内容盒」里的位置，供 hover 放大做命中测试：
     覆盖层是 pointer-events:none（点击/输入必须落到 textarea），
     覆盖层里的 <img> 收不到 :hover，只能按坐标自己算。 */
  let ndChipHits = [];
  /* 悬停放大浮层状态（提前声明：paintPromptChips 的 clear 分支会调 hideZoom） */
  const zoom = { el: null, url: '', x: 0, y: 0 };

  function paintPromptChips(n, text) {
    const ta = dock.querySelector('.nd-prompt');
    const layer = dock.querySelector('.nd-ovl');
    if (!ta || !layer) return;
    const H = window.__h3 || {};
    const s = typeof text === 'string' ? text : (ta.value || '');
    const clear = () => {
      layer.hidden = true;
      if (layer.innerHTML) layer.innerHTML = '';
      ndChipHits = [];
      hideZoom();
    };
    if (!H.promptTokens) return clear();
    let toks = [];
    try { toks = H.promptTokens(s, n) || []; } catch (e) { return clear(); }
    if (!toks.some(t => t && t.text == null)) return clear();

    if (!ovlMirror) {
      ovlMirror = document.createElement('div');
      ovlMirror.className = 'nd-ovl-mirror';
      document.body.appendChild(ovlMirror);
    }
    /* 字体/内边距/宽度全部从 textarea 现场抄过来：改过 dock 样式也不会量偏 */
    const cs = getComputedStyle(ta);
    ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight',
      'letterSpacing', 'wordSpacing', 'textIndent', 'tabSize', 'textTransform']
      .forEach(k => { ovlMirror.style[k] = cs[k]; });
    ovlMirror.style.padding = cs.padding;
    ovlMirror.style.width = ta.clientWidth + 'px';
    ovlMirror.innerHTML = toks.map(t => (t.text != null ? esc(t.text) : `<span class="pm-tk">${esc(t.raw)}</span>`)).join('');

    const mr = ovlMirror.getBoundingClientRect();
    const sb = ta.scrollTop || 0;
    const viewH = ta.clientHeight;
    /* 镜像无边框、textarea 有；文字坐标要补回这条边框，否则胶囊整体左/上偏 1px。
       余量按字号取，不写死像素：镜像与 textarea 的字体渲染差半个字时也不会露出原文。 */
    const borderX = parseFloat(cs.borderLeftWidth) || 0;
    const borderY = parseFloat(cs.borderTopWidth) || 0;
    const bleed = Math.max(1, Math.round((parseFloat(cs.fontSize) || 12) * 0.18));
    const spans = ovlMirror.querySelectorAll('.pm-tk');
    let k = 0;
    let html = '';
    const hits = [];
    toks.forEach(t => {
      if (t.text != null) return;
      const sp = spans[k++];
      if (!sp) return;
      const rects = sp.getClientRects();
      if (!rects.length) return;
      const url = (t.ref && H.promptRefUrls ? (H.promptRefUrls(n, t.ref) || [])[t.idx - 1] : '') || '';
      const code = (t.ref === 'audio' ? 'A' : t.ref === 'video' ? 'V' : 'P') + t.idx;
      const missing = !url;
      let inner;
      if (missing) inner = '<i>?</i>';
      else if (t.ref === 'picture') {
        inner = `<img src="${esc(thumbUrl(url, 48))}" data-src="${esc(url)}" alt="" draggable="false"`
          + ` onerror="this.onerror=null;this.src=this.dataset.src">`;
      } else inner = `<i>${t.ref === 'audio' ? '♪' : '▶'}</i>`;
      /* 一处引用跨行时逐段画：原来「rects.length !== 1 就跳过」会让那处
         只剩文字、没有缩略图。编号只在首段出现，续段不重复贴同一个 P3。 */
      [...rects].forEach((r, seg) => {
        const left = r.left - mr.left + borderX - bleed;
        const w = r.width + bleed * 2;
        const top = r.top - mr.top - sb + borderY;
        if (left + w < 0 || left > ta.clientWidth || top + r.height < 0 || top > viewH) return;
        const hi = hits.length;
        hits.push({ left, top, w, h: r.height, url, code, kind: t.ref });
        /* 续段常常只剩一两个字符（跨行尾巴），塞缩略图会被裁成一条花边；
           首段已经有图有编号了，续段只留不透明底色把那几个字盖掉即可。 */
        const face = seg ? '' : inner + `<b>${code}</b>`;
        html += `<span class="nd-oc${missing ? ' is-missing' : ''}" data-i="${hi}"`
          + ` style="left:${left.toFixed(1)}px;top:${top.toFixed(1)}px;`
          + `width:${w.toFixed(1)}px;height:${r.height.toFixed(1)}px">${face}</span>`;
      });
    });
    ndChipHits = hits;
    hideZoom();                        // 胶囊整批重建，旧的悬停高亮/浮层都失效了
    layer.style.left = ta.offsetLeft + 'px';
    layer.style.top = ta.offsetTop + 'px';
    layer.style.width = ta.clientWidth + 'px';
    layer.style.height = viewH + 'px';
    layer.hidden = false;
    layer.innerHTML = html;
    if (!html) layer.hidden = true;
  }

  /* 一次输入只要一帧：镜像测量要触发布局，逐键同步量会把长提示词拖卡 */
  function schedulePromptChips(n, text) {
    const id = n ? n.id : ndState.host;
    clearTimeout(ovlTimer);
    ovlTimer = setTimeout(() => {
      const s = st();
      const host = s && (s.nodes || []).find(x => x.id === (id || ndState.host));
      paintPromptChips(host, typeof text === 'string' ? text : undefined);
    }, 0);
  }


  /* --------------------------- 悬停放大参考图 ---------------------------
     用户口径（2026-11-15）：「鼠标放到图片的时候有放大效果」。
     三处缩略图统一走同一个浮层：
       · 正文胶囊 .nd-oc（13px）—— 覆盖层 pointer-events:none，收不到 :hover，
         改成在 textarea 上做命中测试（ndChipHits 是 paintPromptChips 量的矩形）；
       · 引用条 .nd-rb（14px）与参考素材条 .nd-ref —— 真实 DOM，事件委托；
       · @ 候选行 .nd-mi —— 同上，选之前先看清是哪一张。
     浮层 fixed + pointer-events:none：不吃点击、不挡光标，跟手一次定位后不再
     跟着鼠标抖（原图尺寸差异大，跟随会让浮层在贴边时来回跳）。 */
  function zoomEnsure() {
    if (zoom.el) return zoom.el;
    const el = document.createElement('div');
    el.className = 'nd-zoom';
    el.hidden = true;
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<img alt="" draggable="false"><span class="nd-zoom-tag"></span>';
    document.body.appendChild(el);
    zoom.el = el;
    return el;
  }

  function placeZoom() {
    const el = zoom.el;
    if (!el || el.hidden) return;
    const W = el.offsetWidth || 0;
    const H = el.offsetHeight || 0;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    let px = zoom.x + 18;
    let py = zoom.y + 18;
    if (px + W > vw - 8) px = Math.max(8, zoom.x - W - 18);
    if (py + H > vh - 8) py = Math.max(8, vh - H - 8);
    el.style.left = Math.round(px) + 'px';
    el.style.top = Math.round(py) + 'px';
  }

  function hideZoom() {
    const el = zoom.el;
    const wasOpen = !!el && !el.hidden;
    zoom.url = '';
    if (!wasOpen) return;              // 没开着就什么都不动（syncHost 每帧都会喊一次）
    el.hidden = true;
    if (!dock) return;
    const hov = dock.querySelector('.nd-oc.is-hover');
    if (hov) hov.classList.remove('is-hover');
  }

  function showZoom(url, code, kind, x, y, hoverEl) {
    if (!url || (kind && kind !== 'image' && kind !== 'picture')) return hideZoom();
    const el = zoomEnsure();
    const img = el.querySelector('img');
    const tag = el.querySelector('.nd-zoom-tag');
    const fresh = el.hidden || zoom.url !== url;
    zoom.x = x;
    zoom.y = y;
    if (zoom.url !== url) {
      zoom.url = url;
      img.src = url;                    // 用原图，不用 48px 的预览图
      img.onload = () => { if (!el.hidden && zoom.url === url) placeZoom(); };
    }
    const label = (code ? code + ' · ' : '') + '参考图';
    if (tag.textContent !== label) tag.textContent = label;
    el.hidden = false;
    if (fresh) placeZoom();             // 首次出现贴着鼠标；之后只更新内容不挪位
    if (dock) {
      dock.querySelectorAll('.nd-oc.is-hover').forEach(x2 => { if (x2 !== hoverEl) x2.classList.remove('is-hover'); });
      if (hoverEl) hoverEl.classList.add('is-hover');
    }
  }

  /* 正文胶囊命中测试：坐标换算到 textarea 内容盒，每次实时取 rect，
     dock 被拖动 / 画布缩放后也不用重新量。 */
  function chipAt(x, y) {
    const ta = dock && dock.querySelector('.nd-prompt');
    if (!ta || !ndChipHits.length) return null;
    const tr = ta.getBoundingClientRect();
    const lx = x - tr.left - (ta.clientLeft || 0);
    const ly = y - tr.top - (ta.clientTop || 0);
    if (lx < 0 || ly < 0 || lx > ta.clientWidth || ly > ta.clientHeight) return null;
    for (let i = 0; i < ndChipHits.length; i++) {
      const h = ndChipHits[i];
      if (lx >= h.left - 2 && lx <= h.left + h.w + 2 && ly >= h.top - 1 && ly <= h.top + h.h + 1) return h;
    }
    return null;
  }


  /* ------------------------- @ 选素材（提示词内插引用 + 直连画布/资产库） -------------------------
     用户口径（2026-11-15 / 2026-12-31）：
       · 「@ 会自动可选资源，并且里面有预览图」；
       · 大画布拉线麻烦：除「已引用」的上游素材外，支持在 @ 菜单里按「素材引用
         （图片 / 视频 / 音频 / 文本）」和「资产（资产库）」直接挑选，选中即自动
         连线（资产库条目自动落到宿主左侧并连线）并按新编号插入引用标签。
     编号口径与提交完全同一份（refListOf：图片 9 / 视频 3 / 音频 3，组内从 1 编号）。
     插入写法跟「libtv 转换」开关一致：开 → {{Mixed 2}}；关 → <Picture 2>。 */
  const mention = {
    open: false, start: -1, caret: -1, query: '', boxQuery: '', view: '',
    items: [], sel: 0, dismissed: -1,
    assets: [], assetLoading: false, assetErr: '', assetSeq: 0, assetTimer: null, assetLastQ: null
  };
  let mentionEl = null;

  const MENTION_CN = { image: '参考图', video: '参考视频', audio: '参考音频', text: '文本' };
  const MENTION_SHORT = { image: '图', video: '视频', audio: '音频', text: '文本' };
  const MENTION_CAP = { image: 9, video: 3, audio: 3 };
  const MENTION_ICO = {
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/></svg>',
    audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
    text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h8M8 17h5"/></svg>',
    asset: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M9 14h6"/></svg>'
  };

  function refTokenOf(kind, idx) {
    const on = !!(window.__h3 && window.__h3.refConvertOn && window.__h3.refConvertOn());
    const tag = kind === 'audio' ? 'Audio' : kind === 'video' ? 'Video' : 'Picture';
    if (!on) return `<${tag} ${idx}>`;
    /* 图片走 libtv 的 Mixed 写法（用户手写的也是这个）；refListOf 的 kind 是 image */
    return (kind === 'image' || kind === 'picture') ? `{{Mixed ${idx}}}` : `{{${tag} ${idx}}}`;
  }

  function guessMediaKindByUrl(url, explicitKind) {
    const k = String(explicitKind || '').toLowerCase();
    if (k === 'video' || k === 'audio' || k === 'image') return k;
    return /\.(mp4|webm|mov|m4v|avi|mkv)(\?|$)/i.test(String(url || '')) ? 'video'
      : /\.(mp3|wav|m4a|aac|flac|ogg|opus)(\?|$)/i.test(String(url || '')) ? 'audio' : 'image';
  }

  /* 从画布节点提取可作为上游参考的媒体（与 refListOf / upstreamRefList 同口径：
     只认 node.images，版本化节点取 finalUrl 那一张） */
  function nodeMediaItems(nd) {
    if (!nd || !Array.isArray(nd.images) || !nd.images.length) return [];
    const urlOf = it => (typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '');
    const picked = nd.finalUrl ? nd.images.filter(m => urlOf(m) === nd.finalUrl) : [];
    const list = picked.length ? picked : nd.images;
    const out = [];
    list.forEach(m => {
      const url = urlOf(m);
      if (!url) return;
      out.push({
        url,
        kind: guessMediaKindByUrl(url, m && m.kind),
        name: String((m && (m.name || m.label)) || nd.name || nd.title || nd.id || '')
      });
    });
    return out;
  }

  function nodeDisplayName(nd, fallbackUrl) {
    if (!nd) return '';
    const raw = String(nd.name || nd.title || '').trim();
    if (raw) return raw;
    const items = nodeMediaItems(nd);
    if (items[0] && items[0].name) return items[0].name;
    if (nd.type === 'prompt') {
      const t = String(nd.text || nd.prompt || '').trim().replace(/\s+/g, ' ');
      if (t) return t.slice(0, 24) + (t.length > 24 ? '…' : '');
    }
    if (fallbackUrl) {
      const seg = String(fallbackUrl).split('?')[0].split('/').pop();
      if (seg) return decodeURIComponent(seg);
    }
    return String(nd.id || '');
  }

  function mentionPool(n) {
    if (!n) return [];
    return refListOf(n.id).map(r => ({
      ...r, itemType: 'ref', token: refTokenOf(r.kind, r.index)
    }));
  }

  /* 画布上可直接连线引用的候选节点（按 image / video / audio / text 分桶） */
  function canvasMentionCandidates(hostId) {
    const out = { image: [], video: [], audio: [], text: [] };
    const s = st();
    if (!s || !hostId) return out;
    const ab = window.__ab;
    const linked = new Set((s.connections || []).filter(c => c.to === hostId).map(c => c.from));
    const connectedMap = new Map();
    refListOf(hostId).forEach(r => { if (r.srcId && !connectedMap.has(r.srcId)) connectedMap.set(r.srcId, r); });
    (s.nodes || []).forEach(nd => {
      if (!nd || nd.id === hostId) return;
      if (window.__longform && window.__longform.isLongform && window.__longform.isLongform(nd)) return;
      if (ab && ab.wouldCycle && ab.wouldCycle(s, nd.id, hostId)) return;
      if (nd.type === 'prompt') {
        const text = String(nd.text || nd.prompt || '').trim();
        out.text.push({
          itemType: 'canvas-text', kind: 'text', nodeId: nd.id,
          name: nodeDisplayName(nd), snippet: text.replace(/\s+/g, ' ').slice(0, 42),
          linked: linked.has(nd.id)
        });
        return;
      }
      const items = nodeMediaItems(nd);
      if (!items.length) return;
      const first = items[0];
      if (!out[first.kind]) return;
      const connRef = connectedMap.get(nd.id);
      out[first.kind].push({
        itemType: 'canvas-media', kind: first.kind, nodeId: nd.id,
        url: first.url, name: nodeDisplayName(nd, first.url),
        linkedCode: connRef ? connRef.code : '',
        linkedIndex: connRef ? connRef.index : 0
      });
    });
    return out;
  }

  function mentionEffectiveQuery() {
    const bq = String(mention.boxQuery || '').trim();
    return bq || String(mention.query || '').trim();
  }

  function mentionMatch(it, q) {
    if (!q) return true;
    const s = q.toLowerCase();
    return [
      it.code || '', String(it.index || ''), it.name || '', it.nodeId || '',
      it.snippet || '', it.assetId || '',
      MENTION_CN[it.kind] || '', MENTION_SHORT[it.kind] || ''
    ].join(' ').toLowerCase().indexOf(s) >= 0;
  }

  function fetchMentionAssets(q) {
    const query = String(q || '').trim();
    if (mention.assetLastQ === query && !mention.assetLoading && !mention.assetErr) return;
    const seq = ++mention.assetSeq;
    mention.assetLoading = true;
    mention.assetErr = '';
    mention.assetLastQ = query;
    const params = new URLSearchParams();
    params.set('limit', '24');
    params.set('sort', 'updated');
    if (query) params.set('q', query);
    fetch('/api/assets?' + params.toString())
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(data => {
        if (seq !== mention.assetSeq) return;
        const rows = Array.isArray(data && data.assets) ? data.assets : [];
        mention.assets = rows.filter(a => a && a.url).map(a => {
          const kind = guessMediaKindByUrl(a.url, a.kind);
          return {
            itemType: 'library-asset', kind, assetId: String(a.id || ''),
            url: String(a.url || ''), thumb: String(a.thumb || a.url || ''),
            name: String(a.name || a.filename || a.id || '资产'),
            raw: a
          };
        });
        mention.assetLoading = false;
        if (mention.open) renderMentionBody();
      })
      .catch(err => {
        if (seq !== mention.assetSeq) return;
        mention.assetLoading = false;
        mention.assetErr = (err && err.message) || '资产库加载失败';
        if (mention.open) renderMentionBody();
      });
  }

  function scheduleMentionAssetSearch(q) {
    clearTimeout(mention.assetTimer);
    mention.assetTimer = setTimeout(() => {
      if (mention.open) fetchMentionAssets(q);
    }, 160);
  }

  function mentionRowThumbHtml(it) {
    if (it.kind === 'image' && it.url) {
      return `<img src="${esc(thumbUrl(it.thumb || it.url, 96))}" data-src="${esc(it.url)}" alt="" draggable="false"`
        + ` onerror="this.onerror=null;this.src=this.dataset.src">`;
    }
    if (it.kind === 'video' && it.url) {
      return `<img src="${esc(thumbUrl(it.thumb || it.url, 96))}" alt="" draggable="false"`
        + ` onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
        + `<span class="nd-mi-ico" style="display:none">▶</span>`;
    }
    if (it.kind === 'audio') return '<span class="nd-mi-ico">♪</span>';
    if (it.kind === 'text') return '<span class="nd-mi-ico">T</span>';
    return '<span class="nd-mi-ico">◈</span>';
  }

  function mentionItemRowHtml(it, idx, sel) {
    if (it.itemType === 'cat') {
      const cnt = it.count != null ? `<span class="nd-mi-cnt">${it.count}</span>` : '';
      return `<div class="nd-mi nd-mi-cat${idx === sel ? ' sel' : ''}" data-mention-idx="${idx}">`
        + `<span class="nd-mi-cat-ico">${MENTION_ICO[it.cat] || ''}</span>`
        + `<span class="nd-mi-name">${esc(it.label)}</span>`
        + cnt + `<span class="nd-mi-arr">›</span></div>`;
    }
    const kindCls = it.kind === 'video' ? ' is-v' : it.kind === 'audio' ? ' is-a' : it.kind === 'text' ? ' is-t' : '';
    let badge = '';
    let right = '';
    if (it.itemType === 'ref') {
      badge = `<b class="nd-mi-code">${esc(it.code)}</b>`;
      right = `<code class="nd-mi-tok">${esc(it.token)}</code>`;
    } else if (it.itemType === 'canvas-media') {
      badge = it.linkedCode
        ? `<b class="nd-mi-code">${esc(it.linkedCode)}</b>`
        : `<span class="nd-mi-tag">${esc(MENTION_SHORT[it.kind] || '')}</span>`;
      right = it.linkedCode
        ? `<span class="nd-mi-act">已连线</span>`
        : `<span class="nd-mi-act is-link">连线+引用</span>`;
    } else if (it.itemType === 'canvas-text') {
      badge = `<span class="nd-mi-tag">文本</span>`;
      right = `<span class="nd-mi-act is-link">${it.linked ? '插入文本' : '连线+插入'}</span>`;
    } else if (it.itemType === 'library-asset') {
      badge = `<span class="nd-mi-tag">${esc(MENTION_SHORT[it.kind] || '资产')}</span>`;
      right = `<span class="nd-mi-act is-link">上画布+连线</span>`;
    }
    const sub = it.snippet ? `<span class="nd-mi-sub">${esc(it.snippet)}</span>` : '';
    return `<div class="nd-mi${idx === sel ? ' sel' : ''}${kindCls}" data-mention-idx="${idx}"`
      + ` title="${esc(it.name || MENTION_CN[it.kind] || '')}">`
      + `<span class="nd-mi-th">${mentionRowThumbHtml(it)}</span>`
      + badge
      + `<span class="nd-mi-main"><span class="nd-mi-name">${esc(it.name || MENTION_CN[it.kind])}</span>${sub}</span>`
      + right + `</div>`;
  }

  function renderMentionBody() {
    if (!mention.open || !mentionEl) return;
    const s = st();
    const n = s && (s.nodes || []).find(x => x.id === ndState.host);
    if (!n) { closeMention(); return; }
    const refs = mentionPool(n);
    const cands = canvasMentionCandidates(n.id);
    const q = mentionEffectiveQuery();
    const bodyEl = mentionEl.querySelector('.nd-mb');
    if (!bodyEl) return;

    const items = [];
    let html = '';

    if (q) {
      const mRefs = refs.filter(it => mentionMatch(it, q));
      const allCanvas = [...cands.image, ...cands.video, ...cands.audio, ...cands.text]
        .filter(it => !it.linkedCode && mentionMatch(it, q));
      const mAssets = mention.assets.filter(it => mentionMatch(it, q));

      if (mRefs.length) {
        html += '<div class="nd-mgrp">已引用</div>';
        mRefs.forEach(it => { html += mentionItemRowHtml(it, items.length, -1); items.push(it); });
      }
      if (allCanvas.length) {
        html += '<div class="nd-mgrp">画布素材 · 选中自动连线</div>';
        allCanvas.slice(0, 16).forEach(it => { html += mentionItemRowHtml(it, items.length, -1); items.push(it); });
      }
      if (mAssets.length || mention.assetLoading) {
        html += '<div class="nd-mgrp">资产库 · 选中上画布并连线</div>';
        if (mention.assetLoading && !mAssets.length) {
          html += '<div class="nd-me nd-me-sm">正在搜索资产库…</div>';
        } else {
          mAssets.slice(0, 12).forEach(it => { html += mentionItemRowHtml(it, items.length, -1); items.push(it); });
        }
      }
      if (!items.length && !mention.assetLoading) {
        html = `<div class="nd-me">没有匹配「${esc(q)}」的素材或资产，换个关键词或直接上传</div>`;
      }
    } else if (mention.view) {
      const titleMap = { image: '画布图片', video: '画布视频', audio: '画布音频', text: '画布文本', asset: '资产库' };
      const list = mention.view === 'asset' ? mention.assets : (cands[mention.view] || []);
      html += `<div class="nd-msub-head">`
        + `<button type="button" class="nd-mback" data-mention-back="1">‹ 返回</button>`
        + `<b>${esc(titleMap[mention.view] || '')}</b>`
        + `<span>${mention.view === 'asset' && mention.assetLoading ? '加载中…' : list.length + ' 项'}</span></div>`;
      if (mention.view === 'asset' && mention.assetLoading && !list.length) {
        html += '<div class="nd-me">正在读取资产库…</div>';
      } else if (mention.view === 'asset' && mention.assetErr && !list.length) {
        html += `<div class="nd-me">资产库加载失败：${esc(mention.assetErr)}</div>`;
      } else if (!list.length) {
        html += `<div class="nd-me">${mention.view === 'asset'
          ? '资产库里还没有素材；在「资产管理」收录或在节点点「保存到我的资产」后即可直接 @ 引用'
          : '当前画布上没有可连线的' + esc(MENTION_SHORT[mention.view] || '') + '节点'}</div>`;
      } else {
        list.forEach(it => { html += mentionItemRowHtml(it, items.length, -1); items.push(it); });
      }
    } else {
      if (refs.length) {
        html += '<div class="nd-mgrp">已引用</div>';
        refs.forEach(it => { html += mentionItemRowHtml(it, items.length, -1); items.push(it); });
      }
      html += '<div class="nd-mgrp">素材引用</div>';
      [
        { itemType: 'cat', cat: 'image', label: '图片', count: cands.image.length },
        { itemType: 'cat', cat: 'video', label: '视频', count: cands.video.length },
        { itemType: 'cat', cat: 'audio', label: '音频', count: cands.audio.length },
        { itemType: 'cat', cat: 'text', label: '文本', count: cands.text.length }
      ].forEach(it => { html += mentionItemRowHtml(it, items.length, -1); items.push(it); });
      html += '<div class="nd-msep"></div>';
      const assetCat = { itemType: 'cat', cat: 'asset', label: '资产', count: null };
      html += mentionItemRowHtml(assetCat, items.length, -1);
      items.push(assetCat);
    }

    mention.items = items;
    if (mention.sel >= items.length) mention.sel = Math.max(0, items.length - 1);
    bodyEl.innerHTML = `<div class="nd-ml">${html}</div>`;
    const rows = bodyEl.querySelectorAll('.nd-mi');
    rows.forEach((r, i) => r.classList.toggle('sel', i === mention.sel));
    placeMention();
  }

  function handleMentionKey(e, n) {
    if (!mention.open) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      const len = mention.items.length;
      if (len) {
        mention.sel = (mention.sel + (e.key === 'ArrowDown' ? 1 : len - 1)) % len;
        const rows = mentionEnsure().querySelectorAll('.nd-mi');
        rows.forEach((r, i) => r.classList.toggle('sel', i === mention.sel));
        const cur = rows[mention.sel];
        if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
      }
      return true;
    }
    if (e.key === 'ArrowRight') {
      const it = mention.items[mention.sel];
      if (it && it.itemType === 'cat') {
        e.preventDefault(); e.stopPropagation();
        enterMentionView(it.cat);
        return true;
      }
    }
    if (e.key === 'ArrowLeft' && mention.view && !mentionEffectiveQuery()) {
      e.preventDefault(); e.stopPropagation();
      mention.view = '';
      mention.sel = 0;
      renderMentionBody();
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && mention.items.length) {
      e.preventDefault(); e.stopPropagation();
      if (n) pickMention(n);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      closeMention(mention.start);
      const ta = dock.querySelector('.nd-prompt');
      if (ta) ta.focus();
      return true;
    }
    return false;
  }

  function enterMentionView(cat) {
    mention.view = cat;
    mention.sel = 0;
    if (cat === 'asset') fetchMentionAssets(mentionEffectiveQuery());
    renderMentionBody();
  }

  function mentionEnsure() {
    if (mentionEl) return mentionEl;
    mentionEl = document.createElement('div');
    mentionEl.className = 'nd-mention';
    mentionEl.hidden = true;
    /* 点非输入框区域时别让 textarea 失焦；点搜索框时允许正常聚焦输入 */
    mentionEl.addEventListener('pointerdown', e => {
      e.stopPropagation();
      if (!e.target || !e.target.closest || !e.target.closest('.nd-ms-in')) {
        e.preventDefault();
      }
    });
    mentionEl.addEventListener('mousemove', e => {
      const row = e.target && e.target.closest ? e.target.closest('.nd-mi') : null;
      const img = row && row.querySelector('img[data-src]');
      if (!img) return hideZoom();
      const code = ((row.querySelector('.nd-mi-code, .nd-mi-name') || {}).textContent || '').trim();
      showZoom(img.getAttribute('data-src') || img.getAttribute('src'), code, 'image', e.clientX, e.clientY);
    });
    mentionEl.addEventListener('mouseleave', () => hideZoom());
    mentionEl.addEventListener('click', e => {
      e.stopPropagation();
      if (e.target.closest && e.target.closest('[data-mention-back]')) {
        mention.view = '';
        mention.sel = 0;
        renderMentionBody();
        return;
      }
      const pick = e.target.closest && e.target.closest('[data-mention-idx]');
      if (pick) {
        const s = st();
        const n = s && (s.nodes || []).find(x => x.id === ndState.host);
        mention.sel = Number(pick.dataset.mentionIdx) || 0;
        if (n) pickMention(n);
        return;
      }
      if (e.target.closest && e.target.closest('[data-mention-upload]')) {
        const s = st();
        const n = s && (s.nodes || []).find(x => x.id === ndState.host);
        closeMention();
        if (n) { pickRefFile(n); toast('上传后会自动连成这个节点的参考，再输入 @ 就能选到'); }
      }
    });
    mentionEl.addEventListener('input', e => {
      if (!e.target || !e.target.classList || !e.target.classList.contains('nd-ms-in')) return;
      mention.boxQuery = e.target.value || '';
      mention.sel = 0;
      const q = mentionEffectiveQuery();
      if (q || mention.view === 'asset') scheduleMentionAssetSearch(q);
      renderMentionBody();
    });
    mentionEl.addEventListener('keydown', e => {
      if (!e.target || !e.target.classList || !e.target.classList.contains('nd-ms-in')) return;
      const s = st();
      const n = s && (s.nodes || []).find(x => x.id === ndState.host);
      handleMentionKey(e, n);
      e.stopPropagation();
    });
    mentionEl.addEventListener('wheel', e => e.stopPropagation());
    document.body.appendChild(mentionEl);
    return mentionEl;
  }

  function placeMention() {
    const box = mentionEnsure();
    const ta = dock.querySelector('.nd-prompt');
    if (!ta || box.hidden) return;
    const r = ta.getBoundingClientRect();
    const w = Math.min(Math.max(280, Math.round(r.width * 0.56)), 356);
    box.style.width = w + 'px';
    const h = box.offsetHeight || 280;
    const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - w - 8));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) {
      const above = r.top - h - 8;
      top = above >= 8 ? above : Math.max(8, window.innerHeight - h - 8);
    }
    box.style.left = Math.round(left) + 'px';
    box.style.top = Math.round(Math.max(8, top)) + 'px';
  }

  function openMention(n, start, query) {
    const box = mentionEnsure();
    const ta = dock.querySelector('.nd-prompt');
    const wasOpen = mention.open && mention.start === start;
    mention.open = true;
    mention.start = start;
    mention.caret = ta && ta.selectionEnd != null ? ta.selectionEnd : start + 1 + String(query || '').length;
    mention.query = query;
    if (!wasOpen) {
      mention.boxQuery = '';
      mention.view = '';
      mention.sel = 0;
      box.innerHTML = `<div class="nd-ms">`
        + `<svg class="nd-ms-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>`
        + `<input type="text" class="nd-ms-in" placeholder="搜索" autocomplete="off" spellcheck="false">`
        + `</div>`
        + `<div class="nd-mb"></div>`
        + `<div class="nd-mf"><span>↑↓ 选择 · Enter 确认 · Esc 关闭</span>`
        + `<button type="button" data-mention-upload="1">＋ 上传素材</button></div>`;
    }
    box.hidden = false;
    const q = mentionEffectiveQuery();
    if (q) scheduleMentionAssetSearch(q);
    renderMentionBody();
  }

  function closeMention(dismissAt) {
    clearTimeout(mention.assetTimer);
    mention.open = false;
    mention.items = [];
    mention.sel = 0;
    mention.view = '';
    mention.boxQuery = '';
    if (typeof dismissAt === 'number') mention.dismissed = dismissAt;
    if (mentionEl) { mentionEl.hidden = true; mentionEl.innerHTML = ''; }
    hideZoom();
  }

  /* 光标前是不是一个 `@词`：只在同一「词」内找 @，遇到空白就断了
     （正文里写邮箱、写「@某人」都不会误弹）。Esc 关掉的同一处不再弹回来。 */
  function mentionSync(n) {
    const ta = dock.querySelector('.nd-prompt');
    if (!ta) return;
    const text = ta.value || '';
    const caret = ta.selectionStart == null ? text.length : ta.selectionStart;
    if (caret !== (ta.selectionEnd == null ? caret : ta.selectionEnd)) { closeMention(); return; }
    let i = caret - 1;
    let q = '';
    let found = -1;
    while (i >= 0 && caret - i <= 24) {
      const ch = text[i];
      if (ch === '@' || ch === '＠') { found = i; break; }
      if (/[\s\u3000]/.test(ch)) break;
      q = ch + q;
      i--;
    }
    if (found < 0) {
      if (mention.dismissed !== -1) mention.dismissed = -1;
      closeMention();
      return;
    }
    if (mention.dismissed === found) return;
    if (mention.open && mention.start === found && mention.query === q) {
      mention.caret = caret;
      return;
    }
    openMention(n, found, q);
  }

  function linkCanvasNodeAndInsert(n, srcId, mediaKind, displayName, start, end) {
    const s = st();
    const ta = dock.querySelector('.nd-prompt');
    const ab = window.__ab;
    if (!s || !n || !ta) return;
    const existing = refListOf(n.id).find(r => r.srcId === srcId && r.kind === mediaKind);
    if (existing) {
      if (ta.setSelectionRange) ta.setSelectionRange(start, end);
      insertAtCaret(ta, n, refTokenOf(existing.kind, existing.index), existing.code);
      return;
    }
    const curOfKind = refListOf(n.id).filter(r => r.kind === mediaKind).length;
    const cap = MENTION_CAP[mediaKind] || 9;
    if (curOfKind >= cap) {
      toast(`${MENTION_CN[mediaKind] || '素材'}已达上限（${cap} 份），请先删除或替换现有参考`, true);
      return;
    }
    const reason = ab && ab.linkNodes ? ab.linkNodes(s, srcId, n.id) : '';
    if (reason && reason !== '这两个节点已经连过') {
      toast(reason, true);
      return;
    }
    if (!ab || !ab.linkNodes) {
      s.connections = s.connections || [];
      if (!s.connections.some(c => c.from === srcId && c.to === n.id)) {
        s.connections.push({ id: 'conn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6), from: srcId, to: n.id });
      }
    }
    if (ab && ab.adaptImageNode && !n.modelPinned) {
      try { ab.adaptImageNode(n); } catch (_) { }
    }
    lastRefSig = null;
    lastBarSig = null;
    paintRefStrip();
    paintRefConflict(n);
    paintParams(n);
    try { window.__h3 && window.__h3.render && window.__h3.render(); } catch (_) { }
    scheduleSaveSafe();
    const hit = refListOf(n.id).find(r => r.srcId === srcId && r.kind === mediaKind)
      || refListOf(n.id).find(r => r.srcId === srcId);
    if (!hit) { toast('已连线，但未能识别参考编号', true); return; }
    if (ta.setSelectionRange) ta.setSelectionRange(start, end);
    insertAtCaret(ta, n, refTokenOf(hit.kind, hit.index), hit.code);
    toast(`已自动连线「${displayName}」并插入 ${hit.code}`);
  }

  function spawnAssetForHost(s, host, asset) {
    const ab = window.__ab;
    if (!ab || !ab.addAssetNode) return null;
    const hw = Number(host.w || 332), hh = Number(host.h || 244);
    const mw = 332, mh = 244;
    let tx = Math.round(Number(host.x || 0) - 72 - mw);
    let ty = Math.round(Number(host.y || 0) + hh / 2 - mh / 2);
    if (window.__h3 && typeof window.__h3.freeSpotAt === 'function') {
      const spot = window.__h3.freeSpotAt(tx, ty, mw, mh);
      if (spot && isFinite(spot.x) && isFinite(spot.y)) {
        tx = Math.round(spot.x);
        ty = Math.round(spot.y);
      }
    }
    const created = ab.addAssetNode(s, asset, { x: tx + Math.round(mw / 2), y: ty + Math.round(mh / 2) });
    if (created) { created.x = tx; created.y = ty; }
    return created;
  }

  function linkLibraryAssetAndInsert(n, it, start, end) {
    const s = st();
    const ta = dock.querySelector('.nd-prompt');
    const ab = window.__ab;
    if (!s || !n || !ta || !ab || !ab.addAssetNode) {
      toast('资产桥组件未加载，无法从资产库直连', true);
      return;
    }
    const mediaKind = it.kind || 'image';
    const curOfKind = refListOf(n.id).filter(r => r.kind === mediaKind).length;
    const cap = MENTION_CAP[mediaKind] || 9;
    if (curOfKind >= cap) {
      toast(`${MENTION_CN[mediaKind] || '素材'}已达上限（${cap} 份），请先删除或替换现有参考`, true);
      return;
    }
    const created = spawnAssetForHost(s, n, { url: it.url, kind: mediaKind, name: it.name });
    if (!created) return;
    /* 保持宿主选中态，不切走当前 dock */
    s.selId = n.id;
    linkCanvasNodeAndInsert(n, created.id, mediaKind, it.name, start, end);
  }

  function pickMention(n) {
    const it = mention.items[mention.sel];
    const ta = dock.querySelector('.nd-prompt');
    if (!it || !ta) return;
    if (it.itemType === 'cat') {
      enterMentionView(it.cat);
      return;
    }
    const text = ta.value || '';
    const start = mention.start >= 0 ? mention.start : (ta.selectionEnd == null ? text.length : ta.selectionEnd);
    const end = mention.caret >= start ? Math.min(mention.caret, text.length)
      : (ta.selectionEnd == null ? text.length : ta.selectionEnd);
    closeMention();

    if (it.itemType === 'ref') {
      if (ta.setSelectionRange) ta.setSelectionRange(start, end);
      insertAtCaret(ta, n, it.token, it.code);
      return;
    }
    if (it.itemType === 'canvas-media') {
      linkCanvasNodeAndInsert(n, it.nodeId, it.kind, it.name, start, end);
      return;
    }
    if (it.itemType === 'canvas-text') {
      const s = st();
      const src = s && (s.nodes || []).find(x => x.id === it.nodeId);
      const ab = window.__ab;
      if (s && src) {
        if (ab && ab.linkNodes) {
          const reason = ab.linkNodes(s, src.id, n.id);
          if (reason && reason !== '这两个节点已经连过') { toast(reason, true); return; }
        }
        try { window.__h3 && window.__h3.renderWires && window.__h3.renderWires(); } catch (_) { }
        const body = String(src.text || src.prompt || '').trim();
        if (ta.setSelectionRange) ta.setSelectionRange(start, end);
        if (body) {
          insertAtCaret(ta, n, body, it.name);
          toast(`已连线文本卡「${it.name}」并插入内容`);
        } else {
          /* 空文本卡只清掉 @ 词，保留连线 */
          const next = text.slice(0, start) + text.slice(end);
          ta.value = next;
          ta.dataset.sig = next;
          if (ta.setSelectionRange) ta.setSelectionRange(start, start);
          try { window.__h3.setPromptOf(n, next); } catch (_) { }
          paintCount(n, next);
          scheduleSaveSafe();
          toast(`已连线文本卡「${it.name}」（卡片内容为空）`);
        }
      }
      return;
    }
    if (it.itemType === 'library-asset') {
      linkLibraryAssetAndInsert(n, it, start, end);
    }
  }

  /* 站内深色确认框：走 canvas-dialog.js 的 __dlg（弹层没加载时回退原生 confirm，
     保证任何情况下都不会「点了没反应」）。dock 里的替换确认原先直接弹原生
     confirm——浅色系统框压在深色画布上，与整站的浮层观感割裂。 */
  function dlgConfirm(opts) {
    if (window.__dlg && window.__dlg.confirm) return window.__dlg.confirm(opts);
    return Promise.resolve(window.confirm(String(opts && opts.message || '')));
  }

  /* 六段式骨架：与上游 SIX_SECTION（h3-canvas.js:160）逐字一致。
     上游工具行「六段式 / 提示词模板」插的就是这一份，搬进 dock 后两处输出相同。 */
  const SIX_SECTION = `subject_definitions:
<Subject 1>（角色名）：外貌、年龄、发型、服装、体态与标志物。
<Subject 2>（角色名）：同上；没有第二主体就删掉这一行。

summary:
一句话：任务类型 + 主体锁定 + 镜头流。

retention_analysis:
<Subject 1>（出现在 [镜头 1]、[镜头 2]）：完全保留 - 哪些特征必须跨镜一致。
<Subject 2>（出现在 [镜头 2]）：完全保留 - ...

detailed_description:
镜头 1（0.0–2.5s）：景别、机位、人物动作、场景细节、光线。
镜头 2（2.5–5.0s）：...

overall_soundscape:
环境声、动作音效、对白与语气，按时间顺序写。

non_diegetic_music:
无配乐，或写明乐器、节奏、情绪与进出点。`;

  /* 图片提示词骨架：图片是静态单画面，没有时长、台词、音轨与分镜，
     不能拿上面的六段式（那是 H3 视频口径，见 routes_prompt_ai 的 target 分流）。
     段落按画面要素分，不给时间码；「不要出现」是反向描述，模型能直接读。 */
  const IMAGE_TEMPLATE = `主体与动作：
（谁 / 什么：外貌、年龄、发型、服装、材质、标志物；正在做什么、看向哪里、什么情绪）

场景：
（地点、时间、天气、周围物件、氛围）

构图与视角：
（景别、机位、主体位置、留白、画幅比例）

光影与色彩：
（光源方向、明暗对比、色温、主色调）

风格与质感：
（摄影 / 插画 / 胶片 / 3D，材质与清晰度）

不要出现：
（多余人物、文字、水印、畸变、糊、过度锐化）`;

  const KIND_LABEL = { video: '视频节点', image: '图片节点', audio: '音频生成', text: '提示词' };
  /* 与上游 cardKind（h3-canvas.js:811）同口径：素材节点按内容判断——
     type:'image' 但装着视频/音频的素材卡（如导入的 mp4），要标成视频/音频，
     否则 dock 右下角会出现「卡片在放视频、标签写图片节点」的错位 */
  function guessKindUrl(url) {
    /* 扩展名可能在查询串里（/api/view?filename=xx.mp4&type=input），别先 split('?') */
    const u = String(url || '').toLowerCase();
    if (/\.(mp4|webm|mov|m4v)(?:[?&#]|$)/.test(u)) return 'video';
    if (/\.(mp3|wav|m4a|aac|ogg|flac)(?:[?&#]|$)/.test(u)) return 'audio';
    return 'image';
  }
  function kindOf(n) {
    if (!n) return 'image';
    if (n.type === 'minimax') return 'video';
    if (n.type === 'longform') return 'video';   // 整曲长视频：卡与底栏都按视频说话
    if (n.type === 'voice') return 'audio';
    if (n.type === 'prompt') return 'text';
    const pool = Array.isArray(n.images) ? n.images : [];
    const it = pool[0];
    const url = typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '';
    const k = it && typeof it === 'object' && it.kind ? String(it.kind).toLowerCase() : '';
    if (k === 'video' || (!k && guessKindUrl(url) === 'video')) return 'video';
    if (k === 'audio' || (!k && guessKindUrl(url) === 'audio')) return 'audio';
    return 'image';
  }
  /* 「模板」插哪一份骨架跟节点走：图片是静态画面，给图片骨架；
     视频与提示词草稿要的是 H3 六段式。素材卡不出坞，不会走到这里。 */
  function templateOf(n) {
    return kindOf(n) === 'image' ? IMAGE_TEMPLATE : SIX_SECTION;
  }
  /* 纯素材卡：type:'image' 只装上传/导入的媒体（无提示词生成语义）。
     用户口径（2026-11-08）：上传的图片/音乐/视频都是素材，提示词生成的才是节点。
     优先用上游统一的 nodeKindOf（n.nodeKind 字段 + 启发式，随画布迁移落盘）；
     钩子缺失时退回本地同口径推断。dock 对素材卡不显示「生成」按钮、
     标签写「素材·图片/视频/音频」，标题写文件名而不是裸 id。 */
  /* 纯展示的扩展节点（笔记卡 / 参数表之类）：坞是它唯一的正文编辑入口，
     按素材卡藏起来就等于这个节点没法编辑了（2026-11-15 实测：md 卡 nodeKind 标成
     asset 后坞不出现、面板又被 syncPanelTakeover 自动关掉，正文无处可写）。
     判据来自补丁层 canvas-ext-nodes.js：无 runtime.driver 且 caps 不含 generate。 */
  function isPlainExtNode(n) {
    try {
      var ext = window.__extNodes;
      return !!(n && ext && ext.isPlain && ext.isPlain(n.type));
    } catch (e) { return false; }
  }

  /* 工具型自定义节点（合成台这类：有 driver、没有提示词语义）。
     坞对它们只留「参数区 + 运行」：以前底下一律按图片节点兜底画，
     于是合成台下方顶着「这一镜要发生什么…」和 Krea2 / 16:9 / 1K / 1×。 */
  function isToolNode(n) {
    try {
      var ext = window.__extNodes;
      return !!(n && ext && ext.isTool && ext.isTool(n.type));
    } catch (e) { return false; }
  }

  function isAssetCard(n) {
    if (!n) return false;
    if (n.type === 'minimax' || n.type === 'voice' || n.type === 'prompt') return false;
    if (isPlainExtNode(n)) return false;
    try { if (window.__h3 && window.__h3.isAssetNode) return window.__h3.isAssetNode(n); } catch (e) { }
    if (n.nodeKind === 'asset') return true;
    if (n.nodeKind === 'gen') return false;
    if (n.imageModel) return false;      // 图片生成/编辑节点有模型，是生成节点
    if (String(n.prompt || n.text || '').trim()) return false;   // 带正文的算生成节点
    return Array.isArray(n.images) && n.images.length > 0;
  }
  function nodeTitle(n) {
    if (!n) return '节点';
    const custom = String(n.title || '').trim();
    if (custom) return custom.slice(0, 24);
    /* 素材卡：显示文件名而不是裸 id（vid_mw756e… 这种 id 对用户没意义） */
    if (isAssetCard(n)) {
      const pool = Array.isArray(n.images) ? n.images : [];
      const it = pool[0];
      const name = String((it && (typeof it === 'object' ? it.name : '')) || n.name || '').trim();
      if (name) return name.slice(0, 24);
    }
    /* 生成节点：读上游节点头上那行（「图片节点 3」）。此前回退到裸 id，
       dock 底部就写着 img_mw8hfc6ksujq，和画布上看到的标题对不上。 */
    try {
      const el = pickEl(n.id);
      const head = el && el.querySelector('.h3-node-head > b');
      const text = head ? head.textContent.trim() : '';
      if (text) return text.slice(0, 24);
    } catch (e) { /* 节点还没渲染：退回 id */ }
    return String(n.id || '');
  }

  const canvasId = (() => {
    const q = new URLSearchParams(location.search).get('id');
    if (q) return q;
    const m = location.pathname.match(/^\/h3\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  })();

  /* 上游提交时写的任务号账本（与 task-cancel.js 同一份） */
  function taskIdOf(nodeId) {
    try {
      const raw = localStorage.getItem('h3.pending.' + (canvasId || 'none'));
      const map = raw ? JSON.parse(raw) : {};
      const hit = map && map[nodeId];
      return (hit && hit.taskId) || '';
    } catch (e) {
      return '';
    }
  }

  function scheduleSaveSafe() {
    try { window.__h3.scheduleSave && window.__h3.scheduleSave(); } catch (e) { }
  }

  /* --------------------------- dock DOM --------------------------- */

  const dock = document.createElement('div');
  dock.className = 'nd-dock';
  dock.hidden = true;
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*,video/*,audio/*';
  fileInput.hidden = true;

  const ndState = { host: '', progTimer: 0, saveTimer: 0, large: false, addRefOnly: false,
                    farNear: undefined, taTouched: false,
                    promptEditing: false, promptOpen: false };

  /* 缩略图大图预览：自建浮层，不借上游 #lightbox
     （hostOf() 在 lightbox 开着时会把 dock 藏掉，点一下图框就没了；自建浮层
      还能保证大小两态、dock 与完整面板的预览行为完全一致） */
  const preview = document.createElement('div');
  preview.className = 'nd-preview';
  preview.hidden = true;

  function build() {
    dock.innerHTML = `
      <button class="nd-expand" data-nd="size" title="放大提示词框（内容与交互不变）">
        <svg class="nd-ico-max" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>
        <svg class="nd-ico-min" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>
      </button>
      <div class="nd-tools">
        <button data-nd="upload" title="从电脑上传；同类媒体会替换当前内容，新增参考也可点击「画布素材」">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M4.5 19.5h15"/></svg>
          <span>本地上传</span>
        </button>
        <button data-nd="pickref" title="从画布选择现有素材，添加为参考并自动连线">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 4-6 5 7"/></svg>
          <span>画布素材</span>
        </button>
        <button data-nd="save" title="把当前最终版存进资产库（带这一版的提示词与生成参数）"
          hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 16v4h16v-4"/><path d="M12 4v10m0 0l-4-4m4 4l4-4"/></svg>
          <span>存资产</span>
        </button>
        <button data-nd="template" title="插入提示词模板（图片给画面骨架，视频给六段式），两种大小都有">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M6 3.5h8.5L19 8v12.5H6z"/><path d="M14.5 3.5V8H19M9 12h7M9 15.5h7M9 8.5h3"/></svg>
          <span>模板</span>
        </button>
        <button data-nd="media" title="图片：裁剪 / 旋转 / 翻转&#10;视频：截帧工作室（时间轴选帧）/ 首尾帧&#10;产物都是新节点 + 连线，不动原素材">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="6" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><path d="M7.8 7.2L20 18M7.8 16.8L20 6"/></svg>
          <span>工具</span>
        </button>
        <span class="nd-prog" hidden>
          <span class="nd-prog-track"><i></i></span>
          <em class="nd-prog-text"></em>
          <button data-nd="cancel" title="取消这次生成">×</button>
        </span>
        <!-- 节点标题：用户 2026-11-15「最下面的文字占用了参数的位置，放到第一行工具那里」
             原来在底栏，会把「参数 (6)」挤到左边、自己占掉右半行；挪到工具行靠右，
             底栏只剩「生成 / 版本 / 参数 / 类型」，位置不再被标题吃掉。 -->
        <span class="nd-title"></span>
      </div>
      <div class="nd-prompt-wrap">
        <div class="nd-refstrip" hidden></div>
        <textarea class="nd-prompt" placeholder="这一镜要发生什么：人物、动作、情绪、镜头运动、光影与声音…（输入 @ 选参考素材）"></textarea>
        <button type="button" class="nd-prompt-fold" data-nd="prompt-fold" hidden>展开提示词 ▾</button>
        <div class="nd-ovl" hidden aria-hidden="true"></div>
        <span class="nd-count"></span>
      </div>
      <!-- 一次出了多张（豆包固定 4 张）：在提示词框下面全部摊开，点一张设为主图，
           选完自动收起。不占画布也不改节点尺寸（2026-12-03 用户）。 -->
      <div class="nd-cands" hidden></div>
      <div class="nd-refbar" hidden></div>
      <!-- 参考图×模型冲突常驻条（P0-3）：显式选过的模型吃不下参考图时不自动切，
           在这里常驻说明 + 一键切换；样式内联（补丁层不另开 CSS 文件） -->
      <div class="nd-refconflict" hidden></div>
      <div class="nd-error" hidden>
        <span class="nd-error-text"></span>
        <button type="button" data-nd="diag" title="让 AI 助手看这段错误和这次提交的参数，给出原因与改法">AI 诊断</button>
        <button type="button" title="复制错误信息">复制</button>
      </div>
      <div class="nd-foot">
        <button data-nd="run" title="生成（Ctrl+Enter）">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 19V5M6 11l6-6 6 6"/></svg>
          <span>生成</span>
        </button>
        <button data-nd="hist" title="版本记录（生成历史 / 换最终版）" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>
          <span class="nd-hist-label">版本</span>
        </button>
        <button data-nd="slidecmp" title="滑动对比当前节点的多个版本（拖动分割线同步看细节）" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 3v18M8 12H6m12 0h-2"/></svg>
          <span>滑动对比</span>
        </button>
        <span class="nd-params"></span>
        <span class="nd-spacer"></span>
        <span class="nd-kind"></span>
      </div>`;
    /* 挂进 #h3app（与顶栏 75 / 左下新建菜单 70 / 侧栏 66 同一个 stacking context），
       避免 Chromium 中 #h3app(position:fixed) 形成独立层叠上下文导致 body>.nd-dock 压住菜单。 */
    (document.getElementById('h3app') || document.body).appendChild(dock);
    document.body.appendChild(fileInput);
    document.body.appendChild(preview);
    document.body.appendChild(paramPop);
    preview.addEventListener('click', () => closePreview());

    /* 事件不穿透到画布（防拖动节点/取消选中） */
    dock.addEventListener('pointerdown', e => e.stopPropagation());
    dock.addEventListener('click', e => e.stopPropagation());
    /* 2026-11-15：dock 挂在 body 上（不是 #board 的子节点），滚轮落在它上面时
       board 的 wheel 监听根本收不到 —— 用户点完节点想「放大缩小」会毫无反应
       （真浏览器实测 view.s 一动不动）。这里把非滚动区域的滚轮原样转派给 board，
       缩放锚点仍是鼠标位置；文本域 / 可滚动列表自己滚，不抢。 */
    dock.addEventListener('wheel', e => {
      if (e.target && e.target.closest && e.target.closest(
        'textarea, .nd-prompt, .ndpp-list, [data-nd-scroll]')) return;
      const board = document.getElementById('board');
      if (!board || typeof WheelEvent === 'undefined') return;
      e.preventDefault();
      try {
        board.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true,
          clientX: e.clientX, clientY: e.clientY,
          deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode,
          ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey
        }));
      } catch (err) { }
    }, { passive: false });
    /* 失败行整行可点：与 title「点击复制错误信息」一致（复制按钮是给鼠标明确落点） */
    const errRow = dock.querySelector('.nd-error');
    if (errRow) {
      errRow.addEventListener('click', () => {
        const s = st();
        const n = s && (s.nodes || []).find(x => x.id === ndState.host);
        if (n) copyRunError(n);
      });
    }
    /* AI 诊断：错误 + 这次提交的参数一起交给画布助手（卡片红条上那个按钮同一份实现，
       不在这里另拼一段提示词）。助手不可用时退回工作流体检 —— 体检只查缺不缺件，
       够不上「参数与模板对不上」这类错，所以只是兜底。
       整行点击是「复制错误」，这里必须拦一下，否则点一次干两件事。 */
    const diagBtn = dock.querySelector('[data-nd="diag"]');
    if (diagBtn) {
      diagBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const s = st();
        const n = s && (s.nodes || []).find(x => x.id === ndState.host);
        if (!n) return;
        const cgp = window.__cgp;
        if (cgp && typeof cgp.diagnose === 'function') {
          try { cgp.diagnose(n.id); return; } catch (err) { /* 落到体检 */ }
        }
        const mid = nodeModelId(n);
        if (!mid || !window.__wfHealth) {
          toast('这条节点没有绑定工作流模型，先在参数条里选一个再排查', true);
          return;
        }
        window.__wfHealth.open(mid, {
          label: (n.customModel && (n.customModel.label || n.customModel.id)) || mid,
          error: String(n.runError || ''),
          fromCanvas: true
        });
      });
    }
    paramPop.addEventListener('pointerdown', e => e.stopPropagation());
    paramPop.addEventListener('click', e => e.stopPropagation());
    /* 档位摊开/收起（2026-12-10）：在这里统一委托一次 —— 参数卡每次换格都是整块
       innerHTML 重画，逐块绑会漏掉重画后的新节点。同时只开一个；选完任一档位
       立刻收起（用户口径「选完就自动缩回去了」）。
       横行选项卡（带 data-dd-for）的选项列在卡级，纵向折叠框（data-dd-toggle 无值）
       的列在它父元素里，两种都从同一个入口收起。
       必须走 capture：各选项自己的 onclick 第一句就是 stopPropagation，
       冒泡阶段的委托根本收不到（展开后点一格不收起就是这个原因）。
       这里只收起、不 stopPropagation —— 传下去让选项自己的 onclick 照旧执行。 */
    paramPop.addEventListener('click', e => {
      const tog = e.target.closest && e.target.closest('[data-dd-toggle]');
      if (tog) {
        const key = tog.dataset.ddFor || '';
        const pop = key
          ? paramPop.querySelector('.ndpp-tabpop[data-pop="' + key.replace(/"/g, '\\"') + '"]')
          : (tog.parentElement && tog.parentElement.querySelector('.ndpp-dd-pop'));
        if (!pop) return;
        const open = pop.hidden;
        ndDdCloseAll();
        pop.hidden = !open;
        tog.classList.toggle('open', open);
        ndDdReframe();
        return;
      }
      if (e.target.closest && e.target.closest('.ndpp-dd-item')) {
        /* 「自定义…」不是选值，是就地展开输入行：它自己会重开本列，
           这里什么都不做 —— 走下面那套会把卡整张收掉，输入行刚出现就没了。 */
        if (e.target.closest('[data-vcustom]')) return;
        /* 单层下拉（pill 直接摊开、没有当前值框）：选完把整张卡收回 ——
           没有那个框就只剩选项列，留着会是一张空卡。其它形态（tabs 等）
           仍按「只收选项列」的老行为。延时放到目标回调之后执行，别打断
           选项自己的写值/重画；单层收回时不提前把列 hidden 掉，免得回调里的
           popFrameAll 按缩矮后的卡重算坐标、在关闭前闪跳一下。 */
        const dd = e.target.closest('.ndpp-dd');
        const cur = dd && dd.querySelector('.ndpp-dd-cur');
        const singleLayer = !!(cur && cur.hidden);
        if (singleLayer) {
          paramPop.dataset.closing = '1';
          setTimeout(closeParamPop, 0);
          return;
        }
        ndDdCloseAll();
        ndDdReframe();
      }
    }, true);
    /* 卡内滚轮不该把画布一起缩放：下拉列表与选模型卡片区常驻滚动 */
    paramPop.addEventListener('wheel', e => {
      if (e.target.closest && e.target.closest('.ndpp-dd-pop, .ndch-mix, .ndch-cards')) e.stopPropagation();
    }, { passive: true });

    /* 参数弹层：点外面 / Esc 关（capture 截住 Esc，别漏给画布快捷键） */
    document.addEventListener('click', e => {
      if (paramPop.hidden) return;
      if (e.target.closest('.nd-param-pop') || e.target.closest('.nd-nd[data-act]')) return;
      closeParamPop();
    });
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && !paramPop.hidden) {
        closeParamPop();
        ev.stopPropagation();
      }
    }, true);

    dock.addEventListener('click', async e => {
      /* 候选图：点一张设主图 / 点「收起」。要在参数 pill 之前拦，
         否则按钮里的 data-* 会被别的分支先认走。 */
      const cand = e.target.closest('[data-cand-url], [data-cand-close]');
      if (cand) {
        e.stopPropagation();
        e.preventDefault();
        const s2 = st();
        const hn = s2 && (s2.nodes || []).find(x => x.id === ndState.host);
        if (hn) {
          if (cand.dataset.candClose) closeCandidates(hn);
          else pickCandidate(hn, cand.dataset.candUrl, cand.dataset.candTs);
        }
        return;
      }
      const vseg = e.target.closest('[data-vmode]');
      if (vseg) {
        e.stopPropagation();
        const s2 = st();
        const n2 = s2 && (s2.nodes || []).find(x => x.id === ndState.host);
        if (n2) switchVoiceMode(n2, vseg.dataset.vmode);
        return;
      }
      /* 参数 pill：点开对应弹层（pill 不带 data-nd，走 data-act） */
      const pill = e.target.closest('.nd-nd[data-act]');
      if (pill) {
        e.stopPropagation();
        const s2 = st();
        const n2 = s2 && (s2.nodes || []).find(x => x.id === ndState.host);
        if (!n2) return;
        const act2 = pill.dataset.act;
        /* 模型只有一个入口：pill「模型 / 工作流」开统一菜单（内置模板与已接入模型
           同一列表），不再另开只列内置几项的小弹层；「参数」开模型参数面板。 */
        if (act2 === 'style') {
          closeParamPop();
          if (window.__styleKit && window.__styleKit.openNode) window.__styleKit.openNode(n2);
          return;
        }
        if (act2 === 'model' || act2 === 'wf') {
          closeParamPop();
          if (!openModelMenu(pill)) {
            paramPop.dataset.act = act2;
            openParamPop(pill, n2, act2);
          }
          return;
        }
        /* 「参数」不再是独立入口：它和比例/清晰度一样走下面的 all 通道，
           在同一张卡里摊开参数段（2026-12-10 用户「不在一个频道上」）。
           保留这条只为兼容外面还按 data-act="params" 写的老页面/旧脚本。 */
        if (act2 === 'params') {
          const grp0 = 'params';
          const same0 = !paramPop.hidden && paramPop.dataset.act === 'all'
            && (paramPop.dataset.grp || '') === grp0;
          if (same0) { closeParamPop(); return; }
          openAllParamPop(pill, n2, grp0);
          return;
        }
        /* 浏览器渠道（豆包）：点一下就在画布上开渠道/模型弹层 —— 可以换豆包模型，
           也能切到 ComfyUI / 外部 API 那一栏。以前直接 window.open 到账号页，
           用户只是想在画布上换个模型却被带走（2026-12-03 用户：「点击豆包这个
           不要跳转」）。开窗口 / 换号仍留在弹层底部那条小链接里。 */
        if (act2 === 'browser') {
          if (paramPop.hidden || paramPop.dataset.act !== 'channel') openChannelPop(pill, n2);
          else closeParamPop();
          return;
        }
        /* 静音出片：单开关，点击直接翻转（不开弹层），状态刷回 pill */
        if (act2 === 'mute') {
          closeParamPop();
          openParamPop(pill, n2, act2);
          return;
        }
        /* 参数条：比例/分辨率/时长 与 「参数 (N)」各自按需显示 ——
           合并形态（grid/seg）下点比例/分辨率/时长任意一颗都开同一张档位卡，再点收起；
           「参数 (N)」只显示模板参数 + LoRA，和档位卡互切而不误关；
           拆分/选项卡形态下每颗 pill 各自独立开关。 */
        if (act2 === 'all') {
          const grp = pill.dataset.ndgrp || '';
          const prevGrp = paramPop.dataset.grp || '';
          const same = !paramPop.hidden && paramPop.dataset.act === 'all'
            && (prevGrp === grp
                || (ndIsMergedGroup(grp) && ndIsMergedGroup(prevGrp)));
          if (same) { closeParamPop(); return; }
          openAllParamPop(pill, n2, grp);
          return;
        }
        /* 种子：固定 / 随机切换 + 复用上一版（同颗再点一次收起） */
        if (act2 === 'seed') {
          if (paramPop.hidden || paramPop.dataset.act !== 'seed') openSeedPop(pill, n2);
          else closeParamPop();
          return;
        }
        if (paramPop.hidden || paramPop.dataset.act !== act2) {
          paramPop.dataset.act = act2;
          openParamPop(pill, n2, act2);
        } else closeParamPop();
        return;
      }
      const b = e.target.closest('[data-nd]');
      if (!b) return;
      const act = b.dataset.nd;
      /* 尺寸切换不依赖宿主节点，也不该碰画布状态 */
      if (act === 'size') { setLarge(!ndState.large); return; }
      if (act === 'prompt-fold') {
        if (dock.classList.contains('nd-prompt-folded')) {
          ndState.promptOpen = true;
        } else {
          ndState.promptOpen = false;
          ndState.promptEditing = false;
          const ta0 = dock.querySelector('.nd-prompt');
          if (ta0 && document.activeElement === ta0) ta0.blur();
        }
        paintPromptFold();
        place();
        return;
      }
      const s = st();
      const n = s && (s.nodes || []).find(x => x.id === ndState.host);
      if (!n) return;
      if (act === 'refdel') {
        removeDockRef(n.id, b.dataset.url);
      }
      else if (act === 'refrep') {
        const hit = refListOf(n.id).find(r => r.url === b.dataset.url && r.code === b.dataset.code)
          || refListOf(n.id).find(r => r.url === b.dataset.url);
        if (hit) openRefReplace(b.closest('.nd-ref') || b, n, hit);
      }
      else if (act === 'ref') {
        /* 统一口径：点击 = 放大预览；Shift+点击 = 加到提示词框 */
        if (e.shiftKey) insertRefToPrompt(n, b.dataset.kind, Number(b.dataset.idx), b.dataset.code);
        else previewRef(b.dataset.url, b.dataset.kind);
      }
      else if (act === 'addref') { pickRefFile(n); }
      /* 引用条 chip：点击 = 把这条引用插到光标处（用户 2026-11-15：
         「点击这个引用图片的时候没有快速引用到框里」）；
         Shift+点击 = 在正文里选中那处引用（原来的定位入口，留着）。 */
      else if (act === 'refhit') {
        /* 缺素材的那颗（虚线）：插进正文也没图可用，点了就带用户去看是哪一处 */
        if (!e.shiftKey && !b.classList.contains('is-missing')) {
          insertRefToPrompt(n, b.dataset.kind, Number(b.dataset.idx), b.dataset.code);
        } else {
          focusRefInPrompt(n, b.dataset.kind, Number(b.dataset.idx));
        }
      }
      /* libtv 转换开关：与右侧面板共用同一个 localStorage 键，
         关掉 = 提交时 {{Mixed 1}} / (Mixed 1) 原样送进工作流 */
      else if (act === 'refconv') {
        const H = window.__h3 || {};
        const on = !(H.refConvertOn && H.refConvertOn());
        if (H.setRefConvert) H.setRefConvert(on);
        lastBarSig = null;
        paintCount(n, (dock.querySelector('.nd-prompt') || {}).value || '');
        toast(on ? 'libtv 引用转换 开：提交时 {{Mixed 1}} → <Picture 1>'
          : 'libtv 引用转换 关：提示词原文一字不改地提交');
      }
      else if (act === 'refadapt') {
        /* 一键切换 = 用户显式同意换模型：先解锁定再走资产桥同一份适配，
           切完保持未锁定，后续再超张数还能继续自动适配。 */
        n.modelPinned = false;
        const ab = window.__ab;
        if (ab && ab.adaptImageNode) ab.adaptImageNode(n);
        paintRefConflict(n);
        paintParams(n);
      }
      else if (act === 'upload') { pickFile(n); }
      else if (act === 'pickref') { openRefReplace(b, n, null); }
      else if (act === 'run') { runHost(n); }
      else if (act === 'cancel') { cancelHost(n, b); }
      else if (act === 'template') { await insertTemplate(n); }
      else if (act === 'media') {
        if (window.__mt) window.__mt.openMenu(b, n);
        else toast('媒体工具还没加载，刷新后再试', true);
      }
      else if (act === 'save') { saveHost(n); }
      else if (act === 'hist') { openHistPop(b, n); }
      else if (act === 'slidecmp') {
        closeParamPop();
        if (window.__cmp2 && typeof window.__cmp2.compareVersions === 'function') {
          window.__cmp2.compareVersions(n.id);
        } else {
          toast('滑动对比组件还没加载，刷新后再试', true);
        }
      }
    });

    /* 提示词编辑：写回节点数据（与面板同源），防抖存盘；Ctrl+Enter 直接生成 */
    const ta = dock.querySelector('.nd-prompt');
    ta.addEventListener('focus', () => {
      ndState.taTouched = true;
      ndState.promptEditing = true;   // 编辑即展开全文，失焦再收（显式展开过的不收）
      paintPromptFold();
    });
    ta.addEventListener('input', () => {
      const s = st();
      const n = s && (s.nodes || []).find(x => x.id === ndState.host);
      if (!n) return;
      const text = ta.value;
      try { window.__h3.setPromptOf(n, text); } catch (e) { }
      ta.dataset.sig = text;   // 自己编辑的值就是最新签名，rAF 不会再打回
      paintCount(n, text);
      mentionSync(n);          // 输入 @（或继续打过滤词）时挂出素材弹层
      clearTimeout(ndState.saveTimer);
      ndState.saveTimer = setTimeout(scheduleSaveSafe, 650);
    });
    ta.addEventListener('keydown', e => {
      /* 弹层开着时先把方向键 / Enter / Esc 吃掉：Enter 不能变成换行，
         Esc 更不能漏给画布（画布 Esc 会把整个 dock 关掉）。 */
      if (mention.open) {
        const s = st();
        const n = s && (s.nodes || []).find(x => x.id === ndState.host);
        if (handleMentionKey(e, n)) return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        const s = st();
        const n = s && (s.nodes || []).find(x => x.id === ndState.host);
        if (n) runHost(n);
      }
      e.stopPropagation();   // Delete/输入别漏给上游的画布快捷键
    });
    /* 点到别处就收：点击 @ 弹层内的搜索框时不收（焦点转进了 mentionEl）；
       画布 / 页面其它地方一点就关，免得弹层悬在半空。 */
    ta.addEventListener('blur', () => {
      setTimeout(() => {
        if (mention.open && (!mentionEl || !mentionEl.contains(document.activeElement))) {
          closeMention();
        }
      }, 0);
      ndState.promptEditing = false;
      paintPromptFold();
    });
    /* 正文滚动 / 窗口缩放：覆盖层的胶囊是按行位置画死的，滚了就要重画 */
    ta.addEventListener('scroll', () => { hideZoom(); schedulePromptChips(); });
    /* 悬停正文胶囊 → 描边高亮 + 旁边浮出大图（覆盖层不可点，只能按坐标判定） */
    ta.addEventListener('mousemove', e => {
      const hit = chipAt(e.clientX, e.clientY);
      if (!hit) return hideZoom();
      const oc = dock.querySelector(`.nd-oc[data-i="${ndChipHits.indexOf(hit)}"]`);
      showZoom(hit.url, hit.code, hit.kind, e.clientX, e.clientY, oc);
    });
    ta.addEventListener('mouseleave', () => hideZoom());
    /* 引用条 / 参考素材条 / @ 候选行的缩略图：真实 DOM，委托一次就够。
       capture 是因为 textarea 自己的 mousemove 要先生效，这里遇到 ta 直接让开。 */
    dock.addEventListener('mousemove', e => {
      if (e.target === ta) return;
      if (e.target && e.target.closest && e.target.closest('.nd-ref-act')) return hideZoom();
      const chip = e.target && e.target.closest ? e.target.closest('.nd-rb, .nd-mi, .nd-ref') : null;
      if (!chip) return hideZoom();
      const img = chip.querySelector('img[data-src]');
      if (!img) return hideZoom();
      const code = chip.getAttribute('data-code')
        || ((chip.querySelector('em, .nd-mi-code') || {}).textContent || '').trim();
      showZoom(img.getAttribute('data-src') || img.getAttribute('src'), code, 'image', e.clientX, e.clientY);
    }, true);
    dock.addEventListener('mouseleave', () => hideZoom());

    /* 参考条拖拽排序：委托到 .nd-refstrip（静态 DOM，chip 由 paintRefStrip 重建）。
       与完整面板同交互：同类素材内换位置，拖到空白 /「+」= 挪到该类最后。
       文件拖进来不接管（那是基线 #panelRefs 的能力，dock 仍走「上传」按钮）。 */
    const refStrip = dock.querySelector('.nd-refstrip');
    if (refStrip && !refStrip._dockSortBound) {
      refStrip._dockSortBound = true;
      let dragUrl = '', dragKind = '';
      const clearMarks = () => refStrip.querySelectorAll('.nd-ref').forEach(c =>
        c.classList.remove('nd-dragging', 'nd-drop-before', 'nd-drop-after'));
      const mark = (chip, e) => {
        clearMarks();
        const r = chip.getBoundingClientRect();
        chip.classList.add(e.clientX >= r.left + r.width / 2 ? 'nd-drop-after' : 'nd-drop-before');
      };
      refStrip.addEventListener('dragstart', e => {
        if (e.target && e.target.closest && e.target.closest('.nd-ref-act')) {
          e.preventDefault();
          return;
        }
        const chip = e.target.closest ? e.target.closest('.nd-ref[data-url]') : null;
        if (!chip) return;
        dragUrl = chip.dataset.url;
        dragKind = chip.dataset.kind || 'image';
        clearMarks();
        chip.classList.add('nd-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', dragUrl); } catch (_) { }
        }
      });
      refStrip.addEventListener('dragover', e => {
        if (!dragUrl) return;
        const chip = e.target.closest ? e.target.closest('.nd-ref[data-url]') : null;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (!chip || chip.dataset.kind !== dragKind || chip.dataset.url === dragUrl) {
          clearMarks();
          return;
        }
        mark(chip, e);
      });
      refStrip.addEventListener('drop', e => {
        const from = dragUrl, kind = dragKind;
        dragUrl = ''; dragKind = '';
        clearMarks();
        if (!from || !ndState.host) return;
        e.preventDefault();
        const chip = e.target.closest ? e.target.closest('.nd-ref[data-url]') : null;
        const target = chip ? chip.dataset.url
          : (refListOf(ndState.host).filter(r => r.kind === kind).pop() || {}).url;
        if (!target) return;
        if (moveDockRefOrder(ndState.host, from, target, chip ? (() => {
          const r = chip.getBoundingClientRect();
          return e.clientX >= r.left + r.width / 2;
        })() : true)) {
          lastRefSig = null;                 // 强制重画：顺序变了但素材签名没变
          paintRefStrip();
          try { window.__h3.render && window.__h3.render(); } catch (_) { }
          try { window.__h3.scheduleSave && window.__h3.scheduleSave(); } catch (_) { }
          toast('参考顺序已更新：P 编号按新顺序重排，提示词里的 <Picture n> 已跟着改写');
        }
      });
      refStrip.addEventListener('dragend', () => { dragUrl = ''; dragKind = ''; clearMarks(); });
    }

    document.addEventListener('pointerdown', e => {
      if (mention.open) {
        if (!(mentionEl && mentionEl.contains(e.target)) && !dock.contains(e.target)) {
          closeMention();
        }
      }
      if (refRep.open) {
        if (!(refRepEl && refRepEl.contains(e.target)) && !(refRep.anchor && refRep.anchor.contains(e.target))) {
          closeRefReplace();
        }
      }
    }, true);
    window.addEventListener('resize', () => {
      if (mention.open) placeMention();
      if (refRep.open) placeRefReplace();
      schedulePromptChips();
    });

    fileInput.addEventListener('change', async () => {
      const files = [...(fileInput.files || [])];
      fileInput.value = '';
      const s = st();
      const n = s && (s.nodes || []).find(x => x.id === (ndState.uploadHost || ndState.host));
      const forceRef = ndState.addRefOnly;
      const repTarget = ndState.replaceRefTarget;
      ndState.uploadHost = '';
      ndState.addRefOnly = false;
      ndState.replaceRefTarget = null;
      if (!files.length || !n) return;
      if (repTarget) {
        await uploadAndReplaceRef(n, repTarget, files[0]);
        return;
      }
      await ingestFor(n, files[0], { forceRef });
    });
    fileInput.addEventListener('cancel', () => {
      ndState.uploadHost = '';
      ndState.addRefOnly = false;
      ndState.replaceRefTarget = null;
    });

    /* 预览 / 替换浮层：Esc 关闭（capture 截住，别把 Esc 漏给画布快捷键） */
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && refRep.open) {
        closeRefReplace();
        ev.stopPropagation();
        return;
      }
      if (ev.key === 'Escape' && !preview.hidden) {
        closePreview();
        ev.stopPropagation();
      }
    }, true);
  }

  /* --------------------------- 上传 / 替换 --------------------------- */

  /* 媒体节点（图片/素材、视频）→ 版本池替换；其它 → 上传为参考并连线 */
  function pickFile(n) {
    ndState.uploadHost = n.id;
    ndState.addRefOnly = false;
    ndState.replaceRefTarget = null;
    const canReplace = n.type === 'image' || n.type === 'minimax';
    if (canReplace && window.__ab && window.__ab.replaceTarget) {
      fileInput.click();
      return;
    }
    /* 音色/提示词/生成节点：上传的文件作为参考素材连到本节点 */
    if (window.__ab && window.__ab.uploadOne) {
      fileInput.click();
      return;
    }
    toast('资产桥组件未加载，无法上传', true);
  }

  async function ingestFor(n, f, opts) {
    const s = st();
    if (!s) return;
    const fk = (f.type || '').split('/')[0] || 'image';
    /* forceRef：参考条末尾「+」传进来的文件一律新建素材节点并连线，
       即使宿主是图片节点也不走「替换自身内容」 */
    const canReplace = !(opts && opts.forceRef)
      && ((n.type === 'image' && fk === 'image') || (n.type === 'minimax' && fk === 'video'));
    try {
      if (canReplace && window.__ab) {
        /* 替换：版本池追加 + 设为最终版（__ab 内部会 render + 存盘 + toast） */
        if (n.type === 'image') await window.__ab.replaceImage(n, f);
        else await window.__ab.replaceVideo(n, f);
        return;
      }
      /* 参考连线：上传 → 建素材节点 → 连到本节点输入端（选中态保持在本节点） */
      if (!window.__ab || !window.__ab.uploadOne) throw new Error('资产桥组件未加载');
      const up = await window.__ab.uploadOne(f);
      const live = (s.nodes || []).find(x => x.id === n.id);
      if (!live) return;
      const asset = { url: up.url, kind: fk === 'audio' ? 'audio' : fk === 'video' ? 'video' : 'image', name: f.name };
      const node = window.__ab.addAssetNode(s, asset, { x: Number(live.x || 0) + 60, y: Number(live.y || 0) - 300 });
      window.__ab.connectBridge(s, node.id, live.id);
      /* 宿主卡片与连线一起重画：只重绘新素材卡的话，宿主卡还停在「需一张底图」，
         dock 参考条已经有了 P1 —— 同一件事两个说法。render() 内部按 _html 比对，
         没变的卡不写 DOM，代价只有一次遍历。 */
      if (window.__h3 && typeof window.__h3.render === 'function') window.__h3.render();
      else if (window.__ab.renderBridge) window.__ab.renderBridge();
      scheduleSaveSafe();
      if (window.__ndWake) window.__ndWake(3);
      toast(`已上传并连线为参考：${f.name}`);
    } catch (err) {
      toast('上传失败：' + (err && err.message ? err.message : err), true);
    }
  }

  /* 模板：与上游 insertTemplate（h3-canvas.js:4291）同语义——空了直接填，
     有内容先确认再整体替换，不做「追加」，免得骨架混在旧文案里。
     插哪一份由 templateOf() 按节点类型决定（图片 ≠ 视频六段式）。
     确认框走站内弹层（异步）；弹层期间 dock 可能被切走，await 回来要再校验一次
     ta 还在、内容没被用户改过，避免把骨架盖到别的节点上。 */
  async function insertTemplate(n) {
    const ta = dock.querySelector('.nd-prompt');
    if (!ta) return;
    const tpl = templateOf(n);
    const name = tpl === IMAGE_TEMPLATE ? '图片提示词骨架' : '六段式骨架';
    const before = ta.value;
    if (before.trim()) {
      const ok = await dlgConfirm({
        title: '替换提示词',
        message: `提示词框里已有内容，用${name}替换吗？\n原本文案不会保留，替换前想留就自己先复制出去。`,
        okText: '替换',
        cancelText: '保留原文',
        danger: true
      });
      if (!ok) return;
      if (!ta.isConnected || ta.value !== before) return;
    }
    ta.value = tpl;
    ta.dataset.sig = tpl;
    try { window.__h3.setPromptOf(n, tpl); } catch (e) { }
    paintCount(n, tpl);
    scheduleSaveSafe();
    ta.focus();
    try { ta.setSelectionRange(0, 0); ta.scrollTop = 0; } catch (e) { }
    toast(tpl === IMAGE_TEMPLATE
      ? '已插入图片提示词骨架（按画面删改，别写时长与台词）'
      : '已插入六段式骨架（没用的段落直接删）');
  }

  /* 上次失败原因：原来只在完整面板里能看到，合并后挪到提示词框下面一行 */
  /* 节点现在的模型 id：customModel 是显式绑定；没绑时按模板名反查目录行
     （`__cmm.spec` 既认 model id 也认 workflow 名），拿不到就返回空 —— 
     找不到模型时不硬编一个 id，否则体检会报「没有这个应用」。 */
  function nodeModelId(n) {
    const cm = n && n.customModel && n.customModel.id;
    if (cm) return String(cm);
    const wf = String((n && n.workflow) || '');
    const spec = wf && window.__cmm && window.__cmm.spec;
    const row = spec ? window.__cmm.spec(wf) : null;
    return row ? String(row.id || '') : '';
  }

  function copyRunError(n) {
    const text = String((n && n.runError) || '');
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast('错误信息已复制'),
        () => toast('复制失败，请手动选中', true));
    } else toast('复制失败，请手动选中', true);
  }

  /* --------------------------- 生成 / 进度 / 取消 --------------------------- */

  /* 存资产：复用上游同一条 capture 通道（提示词 + 生成参数一起入库） */
  function saveHost(n) {
    var fn = window.__h3 && window.__h3.saveNodeToAssets;
    if (typeof fn !== 'function') { toast('保存入口还没加载，刷新后再试', true); return; }
    fn(n.id);
  }

  /* 借上游面板的 run 按钮触发 runCurrent（runCurrent 未暴露，监听在 #runBtn 上） */
  /* 上游提示词草稿卡 → 生成节点的「自动带入」。
     项目约定（canvas-agent.js:1143）：草稿卡只是文本、不参与生成，连线只传素材。
     所以用户把词写在草稿卡、连到图片节点后点生成，节点自己的提示词框还是空的，
     生成出来自然「没体现」。这里在提交前兜一层：生成节点自己有词就尊重原样；
     自己为空、且上游连着草稿卡时，把草稿卡的词拷进来再生成。
     只写节点数据 + dock 文本域（完整面板打开时 hostOf() 为 ''，dock 不显示，
     那条路走面板自己的 promptBox，这里无需也不该碰）。 */
  function autofillFromPromptCard(n) {
    const s = st();
    if (!s || !n || isAssetCard(n) || isToolNode(n)) return false;
    /* 已有词就不动：用户可能特意在这里写了与草稿不同的短提示词 */
    const own = String(promptSig(n) || '').trim();
    if (own) return false;
    const cards = (s.connections || []).reduce((acc, c) => {
      if (c.to !== n.id) return acc;
      const src = (s.nodes || []).find(x => x.id === c.from);
      if (src && src.type === 'prompt' && String(src.text || src.prompt || '').trim()) acc.push(src);
      return acc;
    }, []);
    if (!cards.length) return false;
    const text = String(cards[0].text || cards[0].prompt || '').trim();
    try {
      if (window.__h3 && window.__h3.setPromptOf) window.__h3.setPromptOf(n, text);
      else if (n.type === 'prompt') n.text = text;
      else n.prompt = text;
      scheduleSaveSafe();
      const ta = dock.querySelector('.nd-prompt');
      if (ta && ndState.host === n.id) {
        ta.value = text;
        ta.dataset.sig = text;
        paintCount(n, text);
      }
      toast('已带入上游草稿卡的提示词（' + text.length + ' 字）');
      return true;
    } catch (e) {
      return false;
    }
  }

  /* 参考图×模型冲突（P0-3）：判定只有资产桥一份（__ab.imageRefConflict），
     dock 只负责常驻提示与生成前拦截。未锁定的冲突本应已被观察器自动切掉，
     还留在这里的要么是用户显式选的模型，要么是老画布载入的存量冲突。 */
  let lastConflictSig = '';
  function paintRefConflict(n) {
    const bar = dock.querySelector('.nd-refconflict');
    if (!bar) return;
    const ab = window.__ab;
    const c = (n && ab && ab.imageRefConflict) ? ab.imageRefConflict(n) : null;
    const sig = c ? [n.id, c.count, c.cap, c.model.key, c.reason].join('|') : '';
    if (sig === lastConflictSig) {
      setHidden(bar, !c);
      bar.style.display = c ? 'flex' : 'none';   // inline display 会盖过 [hidden]
      return;
    }
    lastConflictSig = sig;
    setHidden(bar, !c);
    if (!c) { bar.innerHTML = ''; bar.style.display = 'none'; return; }
    const label = c.model.label || c.model.key;
    const why = c.reason === 'cap'
      ? `已连 ${c.count} 张参考图，「${label}」最多吃 ${c.cap} 张，多出来的不会进请求`
      : `已连 ${c.count} 张参考图，但「${label}」是文生图模型，参考图不会进请求`;
    const next = (ab.pickEditModelFor && ab.pickEditModelFor(c.count)) || null;
    bar.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:6px;'
      + 'padding:6px 8px;border-radius:8px;font-size:11px;line-height:1.45;'
      + 'color:var(--h3-text,#eee);border:1px solid color-mix(in srgb,var(--tone-warn,#e79a3c) 55%,transparent);'
      + 'background:color-mix(in srgb,var(--tone-warn,#e79a3c) 14%,transparent)';
    bar.innerHTML = '<span style="flex:1">' + esc(why) + '</span>'
      + (next
        ? '<button type="button" data-nd="refadapt" style="flex:none;cursor:pointer;'
          + 'border:1px solid var(--h3-line,rgba(120,120,130,.4));border-radius:6px;'
          + 'background:var(--h3-panel,#222);color:var(--h3-text,#eee);padding:3px 8px;font-size:11px">'
          + '切换到「' + esc(next.label || next.key) + '」</button>'
        : '<span style="flex:none">目录里没有能吃下这么多张的编辑模型</span>');
  }

  /* 生成前最后一道闸：仍冲突就弹确认明说参考图将被忽略，绝不静默提交。 */
  async function confirmRefConflict(n) {
    const ab = window.__ab;
    const c = (n && ab && ab.imageRefConflict) ? ab.imageRefConflict(n) : null;
    if (!c) return true;
    const label = c.model.label || c.model.key;
    const message = c.reason === 'cap'
      ? `已连 ${c.count} 张参考图，「${label}」最多吃 ${c.cap} 张，多出来的 ${c.count - c.cap} 张将被忽略。仍要生成？`
      : `已连 ${c.count} 张参考图，但「${label}」吃不下参考图，它们将被忽略。仍要生成？`;
    if (window.siteConfirm) {
      return window.siteConfirm({
        title: '参考图将被忽略', message,
        note: '想让参考图生效，先在提示词框的冲突条里一键切换到编辑模型。',
        okText: '仍要生成', cancelText: '先不生成', danger: true
      });
    }
    return window.confirm(message);
  }
  let refGuardBypass = false;
  function clickRunBtn() {
    const btn = document.getElementById('runBtn');
    if (!btn) return false;
    refGuardBypass = true;
    try { btn.click(); } finally { refGuardBypass = false; }
    return true;
  }

  async function runHost(n) {
    const s = st();
    if (!s) return;
    /* 提示词草稿卡没有生成链路：按钮已隐藏，但 Ctrl+Enter 还能走到这里，
       给一句明确指引，别让快捷键又变成「按了没反应」。 */
    if (n.type === 'prompt') { toast('这是提示词草稿卡，不直接生成；把词填到下游图片/视频节点再生成', false); return; }
    /* 素材卡没有生成链路（用户口径：上传的都是资产，不是生成节点） */
    if (isAssetCard(n)) { toast('这是素材资产，没有生成入口；连线到视频/图片节点即可当参考', false); return; }
    if (s.running && s.running[n.id]) { toast('这一条已经在跑了'); return; }
    autofillFromPromptCard(n);   // 自己空 + 上游有草稿卡 → 先带词，再生成
    if (!(await confirmRefConflict(n))) return;   // P0-3：参考图将被忽略必须明说
    s.panelId = n.id;          // runCurrent 读 panelId
    if (!clickRunBtn()) { toast('找不到生成入口', true); return; }
  }

  async function cancelHost(n, btn) {
    const taskId = taskIdOf(n.id);
    if (!taskId) { toast('这一条没有任务号（可能刷新前提交的），去 ComfyUI 队列清', true); return; }
    btn.disabled = true;
    try {
      const res = await fetch('/api/canvas-comfy-tasks/' + encodeURIComponent(taskId) + '/cancel', { method: 'POST' });
      if (!res.ok) {
        let detail = 'HTTP ' + res.status;
        try { detail = (await res.json()).detail || detail; } catch (e) { }
        toast('取消失败：' + detail, true);
      } else {
        toast('已取消');
      }
    } catch (err) {
      toast('取消失败：' + (err && err.message ? err.message : err), true);
    } finally {
      setTimeout(() => { btn.disabled = false; }, 1500);
    }
  }

  function fmtClock(sec) {
    const v = Math.max(0, Math.round(Number(sec) || 0));
    return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0');
  }

  /* 进度文案：与上游 paintPanelRun 同一份数据源（state.running[id].progress） */
  function progText(id) {
    const s = st();
    const r = s && s.running && s.running[id];
    if (!r) return null;
    const wall = (Date.now() - r.startedAt) / 1000;
    const p = r.progress || null;
    if (p && p.state === 'queued') {
      return { w: 6, t: p.queue_position > 0 ? `排队中 · 前面 ${Math.max(0, p.queue_position - 1)} 个` : '排队中' };
    }
    if (p && p.state === 'running') {
      const used = Number(p.elapsed) || 0;
      const est = lastEstOf(id);
      return { w: est > 0 ? Math.min(98, (used / est) * 100) : 48, t: `${fmtClock(used)}${est > 0 ? ' / ' + fmtClock(est) : ''}` };
    }
    if (p && p.state === 'finished') return { w: 100, t: '收尾中…' };
    return { w: 32, t: `已提交 · ${fmtClock(wall)}` };
  }

  /* 上次耗时估算：节点段上的 lastRunSecs（上游 paintPanelRun 同款） */
  function lastEstOf(id) {
    const s = st();
    const n = s && (s.nodes || []).find(x => x.id === id);
    const seg = n && Array.isArray(n.segments) && n.segments.length
      ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
    return Number(seg && seg.lastRunSecs || 0);
  }

  let lastProgTxt = '';
  let lastProgState = '';
  /* 布尔型反射属性（hidden）即使赋同值也会产生 attribute mutation；
     rAF 每帧写一次就是每秒 60 条噪声，还会喂给画布上的 MutationObserver。 */
  function setHidden(el, v) {
    if (el && el.hidden !== v) el.hidden = v;
  }
  function paintProgress() {
    const id = ndState.host;
    if (!id) return;
    const s = st();
    const n = s && (s.nodes || []).find(x => x.id === id);
    const running = n && s.running && s.running[id];
    const runBtn = dock.querySelector('[data-nd="run"]');
    const prog = dock.querySelector('.nd-prog');
    if (!runBtn || !prog) return;
    if (running) {
      if (lastProgState !== 'run') {
        lastProgState = 'run';
        setHidden(runBtn, true);
        setHidden(prog, false);
      }
      const p = progText(id) || { w: 10, t: '…' };
      /* 文案没变就不写 DOM（每帧写 textContent 会喂 observer，拖动时开销叠加） */
      if (p.t !== lastProgTxt) {
        lastProgTxt = p.t;
        const bar = prog.querySelector('.nd-prog-track i');
        const txt = prog.querySelector('.nd-prog-text');
        if (bar) bar.style.width = p.w + '%';
        if (txt) txt.textContent = p.t;
      }
    } else if (lastProgState !== 'idle') {
      lastProgState = 'idle';
      lastProgTxt = '';
      /* 跑完：进度条收起、「生成」按钮回来（浮框里只会是生成节点，素材卡不出框）。
         提示词草稿卡例外：它没有生成能力，按钮由 paintToolChrome 常隐，这里别又放出来。 */
      setHidden(runBtn, !!(n && n.type === 'prompt'));
      setHidden(prog, true);
    }
  }

  /* ------------------- 双尺寸态：只改大小，内容与交互完全同源 ------------------- */

  function setLarge(v) {
    const next = !!v;
    if (ndState.large === next) return;
    ndState.large = next;
    dock.classList.toggle('nd-large', next);
    const btn = dock.querySelector('[data-nd="size"]');
    if (btn) btn.title = next ? '缩回小框（内容与交互不变）' : '放大提示词框（内容与交互不变）';
    if (window.__ndWake) window.__ndWake(3);
    paintPromptFold();
    place();                 // 宽度变了，left/top 要按新宽度重算一次
    schedulePromptChips();   // 宽度变了，正文的折行也变了，覆盖层要重新量
  }

  /* ------------------ 参考缩略图：点击放大 / Shift 加到框里 ------------------ */

  /* 与上游 thumbUrlFor 同口径：只有本地素材 / ComfyUI 图走 webp 预览，
     外部 http 图原样返回（一律塞进 media-preview 会让部分外链缩略图裂开）。 */
  function thumbUrl(url, w) {
    if (!url) return '';
    return /^\/assets\//.test(url) || /^\/api\/view(\b|$)/.test(url)
      ? `/api/media-preview?url=${encodeURIComponent(url)}&w=${w}` : url;
  }

  function closePreview() {
    if (preview.hidden) return;
    setHidden(preview, true);
    preview.innerHTML = '';      // 立刻停掉预览里的视频/音频
  }

  /* 自建大图预览：不用上游 #lightbox——它一开 hostOf() 就把 dock 藏了，
     点缩略图会「框突然没了」；自建浮层两态一致，也不影响画布选中态。 */
  function previewRef(url, kind) {
    if (!url) { toast('这张参考没有可预览的地址', true); return; }
    const k = kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'image';
    const body = k === 'video'
      ? `<video src="${esc(url)}" controls autoplay loop playsinline></video>`
      : k === 'audio'
        ? `<audio src="${esc(url)}" controls autoplay></audio>`
        : `<img src="${esc(url)}" alt="">`;
    preview.innerHTML = body + '<span class="nd-preview-hint">点击空白或按 Esc 关闭</span>';
    setHidden(preview, false);
  }

  /* 参考条末尾「+」与工具栏共用画布选择器，本地上传始终作为新增参考。 */
  function pickRefFile() {
    const n = ((st() || {}).nodes || []).find(x => x.id === ndState.host);
    openRefReplace(dock.querySelector('[data-nd="addref"]'), n, null);
  }

  /* 「存资产」只在真有产物时出现：空节点点了也只会报「还没有可保存的媒体」。
     素材卡根本不出浮框（hostOf），入库走它的右键菜单。 */
  function paintSaveBtn(n) {
    const btn = dock.querySelector('[data-nd="save"]');
    if (!btn) return;
    setHidden(btn, versionCountOf(n) < 1);
  }

  /* 本地媒体工具（裁剪 / 旋转 / 翻转；视频截帧）：图片、视频节点都出现。
     只按「有没有可处理的最终媒体」判断，不看 nodeKind。
     2026-11-15：素材卡不再进浮框，所以这里也只剩生成节点会走到。 */
  function paintMediaBtn(n) {
    const btn = dock.querySelector('[data-nd="media"]');
    if (!btn) return;
    const kind = kindOf(n);
    const url = window.__ab && window.__ab.nodeFinalUrl ? window.__ab.nodeFinalUrl(n) : '';
    setHidden(btn, !(url && (kind === 'image' || kind === 'video')));
  }

  /* 在光标处插一段 token —— 引用条点击 / @ 选中 / 素材条 Shift+点击 共用一条通道。
     优先 execCommand('insertText')：它走浏览器的输入管道，Ctrl+Z 能一步撤回，
     input 事件也会自己把 value 写回节点并重画胶囊；失败再退回直接改 value。
     ins 的写法由调用方给（引用要跟「libtv 转换」开关，见 refTokenOf）。 */
  function insertAtCaret(ta, n, ins, code) {
    if (!ta || !ins) return;
    const text = ta.value || '';
    const start = ta.selectionStart == null ? text.length : ta.selectionStart;
    const end = ta.selectionEnd == null ? start : ta.selectionEnd;
    const before = text.slice(0, start);
    const pad = before && !/[\s\u3000]$/.test(before) ? ' ' : '';
    const payload = pad + ins;
    ta.focus();
    let done = false;
    if (ta.setSelectionRange && typeof document.execCommand === 'function') {
      try {
        ta.setSelectionRange(start, end);
        done = document.execCommand('insertText', false, payload);
      } catch (e) { done = false; }
    }
    if (!done || ta.value === text) {
      const next = text.slice(0, start) + payload + text.slice(end);
      const pos = start + payload.length;
      ta.value = next;
      if (ta.setSelectionRange) ta.setSelectionRange(pos, pos);
      ta.dataset.sig = next;     // 自己写的值就是最新签名，syncHost 不打回
      try { window.__h3.setPromptOf(n, next); } catch (e) { }
      paintCount(n, next);
      scheduleSaveSafe();
    }
    toast(`已插入 ${code ? code + ' → ' : ''}${ins}`);
  }

  /* 引用条 chip / 参考素材条 Shift+点击：把这条引用插到光标处。
     写法跟 @ 选素材、跟「libtv 转换」开关同一份（refTokenOf）：
     开 → {{Mixed 2}}（提交前改写），关 → <Picture 2>（原文即最终文本）。 */
  function insertRefToPrompt(n, kind, idx, code) {
    if (!idx) return;
    const ta = dock.querySelector('.nd-prompt');
    if (!ta) return;
    /* 从没在框里点过光标（selectionStart 默认在 0）：接在末尾。
       否则用户「点一下引用条」会把引用插到正文第一句前面，看着像没插进去。 */
    if (!ndState.taTouched && ta.setSelectionRange) {
      const len = (ta.value || '').length;
      ta.setSelectionRange(len, len);
    }
    const k = kind === 'picture' ? 'image' : kind;
    insertAtCaret(ta, n, refTokenOf(k, idx), code);
  }

  /* ----------------- 完整面板：只剩「模型参数」一个用途 ----------------- */

  /* 参数面板（不再是「高级模式」）：openPanel 未暴露，打开 = 对节点元素派发 click
     （上游 nodeLayer click 委托 → openPanel，h3-canvas.js:3150）。
     面板加 nd-params-only（见 canvas-node-dock.css）：提示词 / 工具 / 历史 / 失败行 /
     生成条全部收起，只留模型参数表单——画布上永远只有一个提示词框。
     自动弹出的面板由 closePanelBridge 直接收起，不走上游 closePanel。 */
  function openFullPanel(n) {
    const el = pickEl(n.id);
    if (!el) return;
    const panel = document.getElementById('panel');
    if (panel) panel.classList.add('nd-params-only');
    keepPanelOnce = true;                 // 用户主动要参数：不被自动收回
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  }

  /* ------------------------- 生成历史（dock 自带） ------------------------- */
  /* 用户 2026-11-10：简单/高级两种模式交互合并，只在「放大缩小」上有差别。
     原先图片节点的「版本」要借道完整面板看历史；现在浮层就长在提示词框上：
     缩略图预览 / ★ 换最终版 / 「文」看这一版提示词（复用 canvas-version-prompt）。
     视频换最终版仍走上游对比弹窗（那套逻辑会连下游输出一起重画）。 */

  function mediaUrlOf(it) {
    if (typeof it === 'string') return it;
    return (it && (it.url || it.path || it.src)) || '';
  }

  function timeText(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
  }

  /* 历史条目：新的在前；vN 与上游 versionName / versionLabel 同口径 */
  function histItemsOf(n) {
    if (!n) return [];
    if (n.type === 'minimax') {
      const seg = Array.isArray(n.segments) && n.segments.length
        ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
      const raw = seg && Array.isArray(seg.results) ? seg.results.filter(r => r && mediaUrlOf(r)) : [];
      const list = raw.length ? raw : (seg && mediaUrlOf(seg.result) ? [seg.result] : []);
      const fin = seg ? mediaUrlOf(seg.result) : '';
      return list.map((r, i) => ({
        kind: 'video', url: mediaUrlOf(r), prompt: String(r.prompt || ''),
        label: 'v' + (list.length - i),
        meta: [Number(r.duration) ? Number(r.duration).toFixed(1) + 's' : '',
          r.seed !== undefined && r.seed !== '' ? 'seed ' + r.seed : '',
          timeText(r.createdAt || r.ts)].filter(Boolean).join(' · '),
        final: !!fin && mediaUrlOf(r) === fin
      }));
    }
    if (n.type === 'voice') {
      const list = (Array.isArray(n.history) ? n.history : []).filter(h => h && mediaUrlOf(h));
      const cur = mediaUrlOf((Array.isArray(n.images) ? n.images : [])[0] || '');
      /* 上游 applyVoiceResult 是 push：history 老 → 新。先按原序编 vN 再倒序展示，
         不依赖「数组一定是从旧到新」以外的假设（与图片池 / 视频 results 同口径）。 */
      return list.map((h, i) => ({
        kind: 'audio', url: mediaUrlOf(h), prompt: String(h.prompt || ''),
        name: h.name || '语音',
        label: 'v' + (i + 1),
        meta: [h.name || '语音', timeText(h.ts)].filter(Boolean).join(' · '),
        final: mediaUrlOf(h) === cur
      })).reverse();
    }
    const hv = (window.__h3 && window.__h3.imageVersions) ? (window.__h3.imageVersions(n) || []) : [];
    const fin = (window.__h3 && window.__h3.finalImageUrl) ? window.__h3.finalImageUrl(n) : (n.finalUrl || '');
    return hv.slice().reverse().map((v, i) => ({
      kind: 'image', url: v.url, prompt: String(v.prompt || ''),
      label: 'v' + (hv.length - i),
      meta: [v.model, v.seed !== '' && v.seed != null ? 'seed ' + v.seed : '', timeText(v.ts)]
        .filter(Boolean).join(' · '),
      final: v.url === fin
    }));
  }

  function histRowHtml(it, i) {
    const ico = it.kind === 'video' ? '▶' : it.kind === 'audio' ? '♪' : '';
    const thumb = it.kind === 'image'
      ? '<img src="' + esc(thumbUrl(it.url, 240)) + '" alt="">'
      : '<span class="ndpp-hico">' + ico + '</span>';
    const finalBtn = it.final || it.kind === 'video' ? ''
      : '<button class="ndpp-hbtn" data-hist-final="' + i + '" title="'
        + (it.kind === 'audio' ? '切到这一版语音' : '画布显示与下游连线都换成这一版') + '">'
        + (it.kind === 'audio' ? '设为当前' : '设为最终') + '</button>';
    const wenBtn = it.prompt
      ? '<button class="ndpp-hbtn wen" data-hist-wen="' + i + '" title="看这一版提示词（可复制 / 复用）">文</button>'
      : '';
    return '<div class="ndpp-hrow' + (it.final ? ' on' : '') + '">'
      + '<button class="ndpp-hthumb" data-hist-thumb="' + i + '" title="看大图 / 播放">' + thumb + '</button>'
      + '<div class="ndpp-hmain"><b>' + esc(it.label)
      + (it.final ? ' <i class="ndpp-final">最终</i>' : '') + '</b>'
      + '<span>' + esc(it.meta || '') + '</span></div>'
      + '<span class="ndpp-hacts">' + finalBtn + wenBtn + '</span></div>';
  }

  function openHistPop(anchorEl, n) {
    const items = histItemsOf(n);
    if (!items.length) { toast('这个节点还没有生成结果'); return; }
    const video = n.type === 'minimax' && items.length > 1;
    const canSlide = (n.type === 'minimax' || kindOf(n) === 'image') && items.length > 1;
    paramPop.dataset.act = 'hist';
    paramPop.innerHTML = '<div class="ndpp-sec"><label>生成历史 · 共 ' + items.length + ' 版'
      + (n.type === 'voice' ? '（选一条设为当前）' : '') + '</label>'
      + '<div class="ndpp-hist">' + items.map(histRowHtml).join('') + '</div>'
      + (canSlide ? '<button class="ndpp-hbtn wide" data-hist-slide title="两版叠放，拖动中间分割线同步播放对比细节">'
        + '滑动对比（卷帘同步）</button>' : '')
      + (video ? '<button class="ndpp-hbtn wide" data-hist-cmp title="并排播放，顺便换最终版">'
        + '并排对比 / 换最终版</button>' : '')
      + '<div class="ndpp-note">点缩略图看大图；「文」= 这一版的提示词（可复制 / 复用），'
      + '打开只读，不改输入框。</div></div>';
    popFrame(anchorEl);
    bindHistPop(n, items);
  }

  function bindHistPop(n, items) {
    paramPop.querySelectorAll('[data-hist-thumb]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        const it = items[+b.dataset.histThumb];
        if (it) previewRef(it.url, it.kind);
      };
    });
    paramPop.querySelectorAll('[data-hist-wen]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        const it = items[+b.dataset.histWen];
        if (!it) return;
        closeParamPop();
        const api = window.__cvp;
        if (api && api.openVersion) api.openVersion(n.id, it.url, it.kind);
        else toast('版本提示词弹窗还没加载，刷新后再试', true);
      };
    });
    paramPop.querySelectorAll('[data-hist-final]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        const it = items[+b.dataset.histFinal];
        if (!it) return;
        closeParamPop();
        if (it.kind === 'image') { window.__h3.setFinalImage(n, it.url); return; }
        n.images = [{ url: it.url, kind: 'audio', name: it.name || '语音' }];
        refreshNodeView(n.id);
        toast('已切到这一版语音');
      };
    });
    const slide = paramPop.querySelector('[data-hist-slide]');
    if (slide) slide.onclick = e => {
      e.stopPropagation();
      closeParamPop();
      if (window.__cmp2 && typeof window.__cmp2.compareVersions === 'function') {
        window.__cmp2.compareVersions(n.id);
      } else {
        toast('滑动对比组件还没加载，刷新后再试', true);
      }
    };
    const cmp = paramPop.querySelector('[data-hist-cmp]');
    if (cmp) cmp.onclick = e => {
      e.stopPropagation();
      closeParamPop();
      const el = pickEl(n.id);
      const badge = el && el.querySelector('[data-hist]');
      if (badge) badge.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    };
  }

  function openVersions(n) {
    openHistPop(dock.querySelector('[data-nd="hist"]') || dock, n);
  }

  /* 改了 state 但没有 render 可用（render 未挂 __h3）：派发一次节点 click，
     上游会 render() 再 openPanel，面板由 syncPanelTakeover 立刻收回。 */
  function refreshNodeView(id) {
    const el = pickEl(id);
    if (!el) return;
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    scheduleSaveSafe();
  }

  /* 版本数：视频 = 段池（segVersions 同口径 h3-canvas.js:855），
     图片/音色 = images 池 / history；0 或 1 版时按钮隐藏 */
  function versionCountOf(n) {
    if (!n) return 0;
    if (n.type === 'minimax') {
      const seg = Array.isArray(n.segments) && n.segments.length
        ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
      if (!seg) return 0;
      const list = Array.isArray(seg.results) ? seg.results.filter(r => r && (r.url || r.path)) : [];
      if (!list.length && seg.result && (seg.result.url || seg.result.path)) return 1;
      return list.length;
    }
    if (n.type === 'voice') return Array.isArray(n.history) ? n.history.length : 0;
    return Array.isArray(n.images) ? n.images.filter(i => i && (typeof i === 'string' || i.url)).length : 0;
  }

  function closePanelBridge() {
    const panel = document.getElementById('panel');
    if (!panel) return;
    panel.classList.remove('nd-params-only');
    if (panel.hidden) return;
    /* 不再借 #panelClose.click() 走上游 closePanel：它会 paintSelection()→renderWires()，
       选中态一变就把 356 条连线的 lit/dim 全量重算一遍（实测一次点击 347 条 path
       同时改 class），视觉上就是「我只点了一个节点，整张画布跟着闪」。
       追加组件只收起浮层 + 清 panelId，连线和其它节点一行不动。 */
    panel.hidden = true;
    const pop = document.getElementById('popover');
    if (pop) pop.hidden = true;
    const s = st();
    if (s) s.panelId = '';
  }

  /* 面板分工（选中节点默认是正下方固定提示框，大小由 ⤢ 在本框内切换）：
     上游单击节点会自动 openPanel——dock 检测到面板自动弹出就立即关掉、自己接管；
     只有「模型参数」入口（keepPanelOnce，带 nd-params-only）才让面板留住。 */
  let keepPanelOnce = false;
  let panelWasOpen = false;

  function syncPanelTakeover() {
    const panel = document.getElementById('panel');
    if (!panel) return;
    const open = !panel.hidden;
    /* 素材卡（上传/导入的图·视频·音频）：面板里没有一个能写的东西——提示词、
       模型、生成按钮全无意义。上游 openPanel 对所有节点一视同仁，只要面板已经
       开着（比如刚用过「参数」入口，panelWasOpen=true），点素材卡就只是把面板
       重渲染成它，下面那套「刚弹开才收」的判定永远不会触发，于是「音频素材带
       一个提示词框」就露出来了（2026-11-20 用户实测反馈）。
       所以素材卡这条判据不看 panelWasOpen，见到就收。 */
    if (open) {
      const s0 = st();
      const cur = s0 && (s0.nodes || []).find(x => x.id === s0.panelId);
      if (cur && isAssetCard(cur)) {
        closePanelBridge();
        panelWasOpen = false;
        return;
      }
      /* 不吃提示词的产物（超分结果）：面板里的提示词框、参考条、生成条对它都没意义，
         但它可能有参数要看 —— 收成「只显示参数」那一档，别再取消整块
         （2026-12-13 用户：「通过超分的节点就不用提示词框了」）。 */
      if (cur && promptlessNode(cur) && !panel.classList.contains('nd-params-only')) {
        panel.classList.add('nd-params-only');
      }
    }
    if (open && !panelWasOpen) {
      /* 刚弹开：参数入口主动打开的留给用户；上游自动弹的收回去，dock 接管。
         判定用 state.selId 而不是 ndState.host——hostOf() 在面板开着时返回空、
         syncHost 会先把 host 清掉，等不到这一帧（真浏览器「没生效」的根因）。 */
      const s = st();
      if (keepPanelOnce) {
        keepPanelOnce = false;
      } else if (s && s.selId) {
        closePanelBridge();
      }
    }
    /* 面板被 #panelClose / Esc 关掉时把参数模式摘掉，下次打开还是完整面板 */
    if (!open && panel.classList.contains('nd-params-only')) panel.classList.remove('nd-params-only');
    panelWasOpen = open;
  }

  /* --------------------------- 显隐与定位 --------------------------- */

  function hostOf() {
    const s = st();
    if (!s || !s.selId) return '';
    /* 完整面板 / 灯箱（双击节点的大图预览）开着时 dock 藏（避免压住预览） */
    const panel = document.getElementById('panel');
    if (panel && !panel.hidden) return '';
    const lb = document.getElementById('lightbox');
    if (lb && !lb.hidden) return '';
    const n = (s.nodes || []).find(x => x.id === s.selId);
    if (!n) return '';
    /* 长视频节点不出这个坞（2026-12-13 实测：kindOf 不认 longform 落 image，
       坞按图片骨架摆出「上传/模版」+ 底栏写「图片节点」，和卡头「视频节点 8」
       自相矛盾）。它有自己的完整面板（段长/比例 pill + lf-panel-block），
       run 走 __longform.run 的 job 通道，与图片生成坞无关。 */
    if (String(n.type) === 'longform') return '';
    /* 素材卡不出浮框（2026-11-15 用户：底下的「替换 / 工具」完全没必要）：
       卡上没有提示词，框里只剩这两颗重复入口 + 一行文件名。替换在卡片右上角
       ⇄ 圆钮（canvas-asset-bridge 的 ab-card-tools），裁剪/旋转/翻转与视频截帧
       都在右键菜单（canvas-img-context.js）。 */
    if (isAssetCard(n)) return '';
    return n.id;
  }

  /* 提示词签名：面板里改完、或 runImage 适配后，dock 要跟上（host 不变也要刷新）。
     上游 __h3 没暴露 promptOf（视频节点提示词存在 segments[].prompt 上，h3-canvas.js:401），
     本地按同口径复刻：视频读当前段 → n.prompt → n.text。 */
  function promptSig(n) {
    if (!n) return '';
    if (n.type === 'minimax') {
      const seg = Array.isArray(n.segments) && n.segments.length
        ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
      return String((seg && seg.prompt) || n.prompt || '');
    }
    return String(n.prompt || n.text || '');
  }

  /* 参考素材列表（与上游 upstreamRefList / renderRefStrip 同口径，h3-canvas.js:887/1789：
     连线 to=本节点、源节点取最终版只有一张、否则全池；按 图片→视频→音频 分桶、
     组内从 1 编号，P1/V1/A1 才和提示词里的 <Picture 1> 指到同一张图。
     截断与上游上限同语义（9图/3视频/3音频）：早先「全局 slice(0,12)」会在图片多时
     把音频静默挤掉——视频节点明明连了驱动音频，参考条上却看不到（第十五轮实测）。 */
  function refListOf(nodeId) {
    const s = st();
    if (!s) return [];
    /* 长视频展开后的子视频节点：参考素材挂在父段上（共享上游图 / 段专用图 / 参考音），
       不在本节点自己的连线上 —— 由 canvas-longform.childRefsOf 统一算（同一份给参考条、
       @ 候选、提交口径用）。非子节点返回 null，继续走连线口径。 */
    if (window.__longform && window.__longform.childRefsOf) {
      const lfRefs = window.__longform.childRefsOf(nodeId);
      if (lfRefs) return lfRefs;
    }
    const raw = [];
    const urlOf = it => (typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '');
    (s.connections || []).forEach(c => {
      if (c.to !== nodeId) return;
      const src = (s.nodes || []).find(x => x.id === c.from);
      if (!src) return;
      const pool = Array.isArray(src.images) ? src.images : [];
      if (!pool.length) return;
      const picked = src.finalUrl ? pool.filter(m => urlOf(m) === src.finalUrl) : [];
      (picked.length ? picked : pool).forEach(m => {
        const url = urlOf(m);
        if (!url) return;
        let kind = String((m && m.kind) || '').toLowerCase();
        if (kind !== 'video' && kind !== 'audio') {
          /* 上游 guessKind 的扩展名兜底：老画布素材常缺 kind */
          kind = /\.(mp4|webm|mov|m4v|avi)(\?|$)/i.test(url) ? 'video'
            : /\.(mp3|wav|m4a|aac|flac|ogg)(\?|$)/i.test(url) ? 'audio' : 'image';
        }
        /* connId / srcId 给参考条拖拽排序用：换顺序就是改这两层（连线先后 + 源节点内 images）。
           两个字段只是顺带带出，现有消费者（@ 候选、时长角标）只读 url/kind/index/code。 */
        raw.push({ url, kind, name: (m && (m.name || m.label)) || '',
                   connId: c.id, srcId: src.id });
      });
    });
    const CAP = { image: 9, video: 3, audio: 3 };
    const out = [];
    ['image', 'video', 'audio'].forEach(k => {
      raw.filter(r => r.kind === k).slice(0, CAP[k]).forEach((r, i) => {
        const code = (k === 'image' ? 'P' : k === 'video' ? 'V' : 'A') + (i + 1);
        out.push({ url: r.url, kind: k, index: i + 1, code, name: r.name,
                   connId: r.connId, srcId: r.srcId });
      });
    });
    return out;
  }

  /* 音频/视频时长探测（与上游 audioDurationOf 同语义，h3-canvas.js:4786）：
     Promise 全局缓存，同一 url 只探一次；8s 超时 / 加载失败按 0 处理（不显示角标）。
     只服务参考条角标——音频槽的角标写成「♪ 音频4 · 7.2s」，时长一眼可见。 */
  const durCache = new Map();
  function mediaDuration(url, kind) {
    if (!url) return Promise.resolve(0);
    let p = durCache.get(url);
    if (p) return p;
    p = new Promise(resolve => {
      const el = document.createElement(kind === 'video' ? 'video' : 'audio');
      let done = false;
      const finish = v => { if (!done) { done = true; resolve(Number(v) || 0); } };
      el.preload = 'metadata';
      el.onloadedmetadata = () => finish(el.duration);
      el.onerror = () => finish(0);
      setTimeout(() => finish(0), 8000);
      el.src = url;
    });
    durCache.set(url, p);
    return p;
  }
  function fmtDur(sec) {
    if (!sec || sec <= 0) return '';
    return (Number.isInteger(sec) ? sec : sec.toFixed(1)) + 's';
  }
  /* UI2 时长清洁口径：生成参数里的时长只展示干净整数秒（真半秒档保留 .5，
     帧数换算出来的 5.166667 这类显示成 5s）；提交值本身不受影响。
     实现统一在 lib/footer-bar.js（TingyinFooter.cleanSec），这里只做转调与兜底。 */
  function ndCleanSec(v) {
    if (window.TingyinFooter && window.TingyinFooter.cleanSec) {
      return window.TingyinFooter.cleanSec(v);
    }
    const n = Number(v);
    if (!isFinite(n)) return v;
    const r = Math.round(n);
    if (Math.abs(n - r) < 0.2) return r;
    const half = Math.round(n * 2) / 2;
    if (Math.abs(n - half) < 0.05) return half;
    return Math.round(n * 10) / 10;
  }
  function ndSecText(v) {
    return ndCleanSec(v) + 's';
  }

  /* 回填时长角标：rAF 里跑（不在渲染路径上），探测完成只写角标文本（值比对），
     不重建参考条 DOM。同一批 url 只排一帧。 */
  let lastDurSig = '';
  function scheduleDurFill() {
    const id = ndState.host;
    const refs = id ? refListOf(id) : [];
    const avs = refs.filter(r => r.kind === 'audio' || r.kind === 'video');
    const sig = avs.map(r => r.kind + ':' + r.url).join('|');
    if (!avs.length || sig === lastDurSig) return;
    lastDurSig = sig;
    (window.requestAnimationFrame || function (f) { setTimeout(f, 16); })(fillDurBadges);
  }
  function fillDurBadges() {
    const strip = dock.querySelector('.nd-refstrip');
    if (!strip || strip.hidden) return;
    strip.querySelectorAll('[data-nd="ref"][data-kind="audio"],[data-nd="ref"][data-kind="video"]').forEach(chip => {
      const url = chip.dataset.url;
      if (!url || chip.dataset.durDone === '1') return;
      chip.dataset.durDone = '1';
      mediaDuration(url, chip.dataset.kind).then(sec => {
        const t = fmtDur(sec);
        if (!t) return;
        /* strip 可能已被重建（换宿主/连线变化）：按 url 重找，找不到就放弃 */
        const cur = strip.querySelector('[data-nd="ref"][data-url="' + url.replace(/"/g, '\\"') + '"] .nd-ref-dur');
        if (cur && cur.textContent !== t) cur.textContent = t;
      });
    });
  }

  /* --------------------------------------------------- 参考条拖拽排序（补丁层）
     完整面板 #panelRefs 有基线 bindRefDrag/moveRefOrder（h3-canvas.js:5414），
     dock 这条参考条没有。按 R3 不改基线，这里用 __h3 已导出的原语（state / nodeById /
     promptOf / setPromptOf / scheduleSave / render）实现同一口径：
       1) 同一素材节点内的多张图 → 重排 src.images；
       2) 不同连线来的素材 → 重排到本节点的入边顺序；
       3) 提示词里的 <Picture n> 按「编号变了、仍指同一张图」改写。
     顺序只认 refListOf 一份（与 @ 候选、提交槽位同口径），不在排序里另算。 */

  function applyDockConnOrder(host, orderedIds) {
    const s = st();
    if (!s) return;
    const slots = [];
    s.connections.forEach((c, i) => { if (c.to === host) slots.push(i); });
    const cur = slots.map(i => s.connections[i]);
    const pool = new Map(cur.map(c => [c.id, c]));
    const next = [];
    orderedIds.forEach(id => { const c = pool.get(id); if (c) { next.push(c); pool.delete(id); } });
    pool.forEach(c => next.push(c));   // 没素材的入边（如文本）保持最后
    if (next.length !== slots.length) return;
    slots.forEach((ci, k) => { s.connections[ci] = next[k]; });
  }

  function remapDockRefTagsMap(n, kind, map) {
    const H = window.__h3 || {};
    const tag = kind === 'image' ? 'Picture' : kind === 'video' ? 'Video' : 'Audio';
    const text = H.promptOf ? H.promptOf(n) : (n.prompt || n.text || '');
    if (!text) return { changed: false, lost: [] };
    let changed = false;
    const lost = [];
    const applyNum = (rawNum, fmt) => {
      const from = Number(rawNum);
      const to = map[from];
      if (to === undefined) return null;
      if (to === 0) {
        if (!lost.includes(from)) lost.push(from);
        changed = true;
        return fmt(99);
      }
      if (to === from) return null;
      changed = true;
      return fmt(to);
    };
    let out = text.replace(new RegExp('<' + tag + '\\s*(\\d+)>', 'gi'), (m, num) => {
      const rep = applyNum(num, v => `<${tag} ${v}>`);
      return rep == null ? m : rep;
    });
    /* 同步改写 libtv 写法（{{Mixed n}} / (Mixed n) / （Mixed n）等） */
    const kw = kind === 'image' ? '(?:mixed|image|img|picture|ref)'
      : kind === 'video' ? 'video' : '(?:audio|voice)';
    out = out.replace(new RegExp('(\\{\\{\\s*' + kw + '\\s*)(\\d{1,3})(\\s*\\}\\})', 'gi'),
      (m, pre, num, suf) => {
        const rep = applyNum(num, v => pre + v + suf);
        return rep == null ? m : rep;
      });
    out = out.replace(new RegExp('([（(]\\s*' + kw + '\\s*)(\\d{1,3})(\\s*[)）])', 'gi'),
      (m, pre, num, suf) => {
        const rep = applyNum(num, v => pre + v + suf);
        return rep == null ? m : rep;
      });
    if (!changed) return { changed: false, lost };
    if (H.setPromptOf) H.setPromptOf(n, out);
    else if (n.type === 'prompt') n.text = out;
    else n.prompt = out;
    /* dock 是纯 textarea：直接把框里的编号一起换掉，别等下一次 rAF 从节点读回 */
    const ta = dock.querySelector('.nd-prompt');
    if (ta && ndState.host === n.id) {
      ta.value = out;
      ta.dataset.sig = out;
      paintCount(n, out);
    }
    return { changed: true, lost };
  }

  function remapDockRefTags(n, kind, before, after) {
    const oldNum = new Map(before.map((u, i) => [u, i + 1]));
    const newNum = new Map(after.map((u, i) => [u, i + 1]));
    const map = {};
    oldNum.forEach((num, url) => { map[num] = newNum.get(url) || num; });
    return remapDockRefTagsMap(n, kind, map);
  }

  /* 移除单条参考：保留画布上的旧素材卡，只断连线（多图无 finalUrl 节点只摘当前张），
     并把后续顺位的 <Picture n> / {{Mixed n}} 同步前移。 */
  function removeDockRef(hostId, url) {
    const s = st();
    const n = s && (s.nodes || []).find(x => x.id === hostId);
    if (!s || !n || !url) return false;
    if (window.__longform && window.__longform.isChild && window.__longform.isChild(n)) {
      toast('分镜段的参考增删在导演台里改', true);
      return false;
    }
    const before = refListOf(hostId);
    const hit = before.find(r => r.url === url);
    if (!hit) { toast('这条参考无法移除', true); return false; }
    const src = (s.nodes || []).find(x => x.id === hit.srcId);
    const urlOf = it => (typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '');
    let spliced = false;
    if (src && !src.finalUrl && Array.isArray(src.images) && src.images.length > 1) {
      const k = src.images.findIndex(i => urlOf(i) === url);
      if (k >= 0) { src.images.splice(k, 1); spliced = true; }
    }
    if (!spliced) {
      s.connections = (s.connections || []).filter(c => c.id !== hit.connId);
      if (s.wireSel === hit.connId) s.wireSel = '';
    }
    const kindBefore = before.filter(r => r.kind === hit.kind);
    const kindAfter = refListOf(hostId).filter(r => r.kind === hit.kind).map(r => r.url);
    const newNum = new Map(kindAfter.map((u, i) => [u, i + 1]));
    const map = {};
    kindBefore.forEach((r, i) => { map[i + 1] = newNum.get(r.url) || 0; });
    const { lost } = remapDockRefTagsMap(n, hit.kind, map);

    closeRefReplace();
    lastRefSig = null;
    lastBarSig = null;
    paintRefStrip();
    paintCount(n, (dock.querySelector('.nd-prompt') || {}).value || promptSig(n));
    paintRefConflict(n);
    try { window.__h3 && window.__h3.render && window.__h3.render(); } catch (_) { }
    scheduleSaveSafe();
    if (lost.length) {
      const tag = hit.kind === 'image' ? 'Picture' : hit.kind === 'video' ? 'Video' : 'Audio';
      toast(`已移除 ${hit.code}；提示词里有 ${lost.length} 处引用原指着它，已标成 <${tag} 99> 提醒修改`, true);
    } else {
      toast(spliced ? `已摘除 ${hit.code}（原卡其它图片保留）` : `已断开 ${hit.code} 参考连线（旧素材卡保留在画布上）`);
    }
    return true;
  }

  /* 原地替换参考：把入边数组同一位置的 from 换成新素材卡，保证 P5 编号与提示词引用不变 */
  function replaceDockRef(hostId, targetRef, newSrcId) {
    const s = st();
    const n = s && (s.nodes || []).find(x => x.id === hostId);
    const newSrc = s && (s.nodes || []).find(x => x.id === newSrcId);
    if (!s || !n || !targetRef || !newSrc) return false;
    if (window.__longform && window.__longform.isChild && window.__longform.isChild(n)) {
      toast('分镜段的参考替换在导演台里改', true);
      return false;
    }
    if (newSrc.id === hostId) { toast('不能连到自己', true); return false; }
    const ab = window.__ab;
    if (ab && ab.wouldCycle && ab.wouldCycle(s, newSrc.id, hostId)) {
      toast('这条连线会造成循环', true);
      return false;
    }
    if (newSrc.id === targetRef.srcId) { closeRefReplace(); return false; }
    const dup = (s.connections || []).find(c => c.to === hostId && c.from === newSrc.id && c.id !== targetRef.connId);
    if (dup) {
      toast('这张素材卡已经连到本节点了，无需重复连线', true);
      return false;
    }
    const ci = (s.connections || []).findIndex(c => c.id === targetRef.connId);
    if (ci < 0) { toast('原连线不存在，无法替换', true); return false; }

    const oldSrc = (s.nodes || []).find(x => x.id === targetRef.srcId);
    const urlOf = it => (typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '');
    const oldMulti = oldSrc && !oldSrc.finalUrl && Array.isArray(oldSrc.images)
      && oldSrc.images.filter(m => guessMediaKindByUrl(urlOf(m), m && m.kind) === targetRef.kind).length > 1;
    if (oldMulti) {
      const k = oldSrc.images.findIndex(i => urlOf(i) === targetRef.url);
      if (k >= 0) oldSrc.images.splice(k, 1);
      s.connections.splice(ci, 0, {
        id: 'conn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        from: newSrc.id, to: hostId
      });
    } else {
      /* 原地替换 from：连线位置不变 → 槽位号 P_n 与提示词里的 <Picture n> 严格不变 */
      s.connections[ci] = { ...s.connections[ci], from: newSrc.id };
    }

    closeRefReplace();
    lastRefSig = null;
    lastBarSig = null;
    paintRefStrip();
    paintCount(n, (dock.querySelector('.nd-prompt') || {}).value || promptSig(n));
    paintRefConflict(n);
    try { window.__h3 && window.__h3.render && window.__h3.render(); } catch (_) { }
    scheduleSaveSafe();
    const nm = nodeDisplayName(newSrc);
    toast(`已将 ${targetRef.code} 替换为「${nm}」（编号与提示词引用不变）`);
    return true;
  }

  async function uploadAndReplaceRef(n, targetRef, file) {
    const s = st();
    const ab = window.__ab;
    if (!s || !n || !targetRef || !file || !ab || !ab.uploadOne) {
      toast('资产桥组件未加载，无法上传替换', true);
      return;
    }
    try {
      const up = await ab.uploadOne(file);
      const live = (s.nodes || []).find(x => x.id === n.id);
      if (!live) return;
      const fk = guessMediaKindByUrl(up.url, (file.type || '').split('/')[0]);
      if (fk !== targetRef.kind) {
        toast(`需要上传${MENTION_SHORT[targetRef.kind] || '同类'}文件来替换 ${targetRef.code}`, true);
        return;
      }
      const created = spawnAssetForHost(s, live, { url: up.url, kind: fk, name: file.name });
      if (!created) return;
      s.selId = live.id;
      replaceDockRef(live.id, targetRef, created.id);
    } catch (err) {
      toast('上传替换失败：' + (err && err.message ? err.message : err), true);
    }
  }

  /* ------------------------- 参考条「替换 ⇄」浮层 ------------------------- */
  const refRep = { open: false, hostId: '', target: null, anchor: null, query: '' };
  let refRepEl = null;

  function refRepEnsure() {
    if (refRepEl) return refRepEl;
    refRepEl = document.createElement('div');
    refRepEl.className = 'nd-refrep';
    refRepEl.hidden = true;
    refRepEl.addEventListener('pointerdown', e => e.stopPropagation());
    refRepEl.addEventListener('wheel', e => e.stopPropagation());
    refRepEl.addEventListener('mousemove', e => {
      const row = e.target && e.target.closest ? e.target.closest('.nd-rr-item') : null;
      const img = row && row.querySelector('img[data-src]');
      if (!img) return hideZoom();
      const name = ((row.querySelector('.nd-rr-name') || {}).textContent || '').trim();
      showZoom(img.getAttribute('data-src') || img.getAttribute('src'), name, 'image', e.clientX, e.clientY);
    });
    refRepEl.addEventListener('mouseleave', () => hideZoom());
    refRepEl.addEventListener('input', e => {
      if (!e.target || !e.target.classList || !e.target.classList.contains('nd-rr-q')) return;
      refRep.query = e.target.value || '';
      renderRefReplaceList();
    });
    refRepEl.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeRefReplace(); }
      e.stopPropagation();
    });
    refRepEl.addEventListener('click', e => {
      e.stopPropagation();
      if (e.target.closest && e.target.closest('[data-rr-close]')) { closeRefReplace(); return; }
      if (e.target.closest && e.target.closest('[data-rr-upload]')) {
        if (!window.__ab || !window.__ab.uploadOne) { toast('资产桥组件未加载', true); return; }
        ndState.replaceRefTarget = refRep.target;
        ndState.addRefOnly = !refRep.target;
        ndState.uploadHost = refRep.hostId;
        closeRefReplace();
        fileInput.click();
        return;
      }
      const btn = e.target.closest && e.target.closest('[data-rr-pick]');
      if (btn && !btn.disabled && refRep.hostId) {
        if (refRep.target) replaceDockRef(refRep.hostId, refRep.target, btn.dataset.rrPick);
        else addDockRef(refRep.hostId, btn.dataset.rrPick);
      }
    });
    document.body.appendChild(refRepEl);
    return refRepEl;
  }

  function refReplaceCandidates(hostId, targetRef, query) {
    const s = st();
    if (!s || !hostId) return [];
    const ab = window.__ab;
    const refsNow = refListOf(hostId);
    const linkedCodeBySrc = new Map();
    refsNow.forEach(r => { if (r.srcId) linkedCodeBySrc.set(r.srcId, r.code); });
    const q = String(query || '').trim().toLowerCase();
    const out = [];
    (s.nodes || []).forEach(nd => {
      if (!nd || nd.id === hostId) return;
      if (window.__longform && window.__longform.isLongform && window.__longform.isLongform(nd)) return;
      if (ab && ab.wouldCycle && ab.wouldCycle(s, nd.id, hostId)) return;
      let media = nodeMediaItems(nd);
      if (!media.length && ab && ab.nodeFinalUrl) {
        const url = ab.nodeFinalUrl(nd);
        if (url) media = [{ url, kind: guessMediaKindByUrl(url, kindOf(nd)) }];
      }
      const items = media.filter(m => !targetRef || m.kind === targetRef.kind);
      if (!items.length) return;
      const first = items[0];
      const name = nodeDisplayName(nd, first.url);
      if (q && (name + ' ' + nd.id).toLowerCase().indexOf(q) < 0) return;
      const isCurrent = !!targetRef && nd.id === targetRef.srcId;
      const linked = refsNow.find(r => r.url === first.url);
      const otherCode = !isCurrent ? (linkedCodeBySrc.get(nd.id) || (linked && linked.code) || '') : '';
      out.push({ id: nd.id, name, url: first.url, kind: first.kind, isCurrent, otherCode });
    });
    return out;
  }

  function renderRefReplaceList() {
    if (!refRep.open || !refRepEl) return;
    const listEl = refRepEl.querySelector('.nd-rr-list');
    if (!listEl) return;
    const cands = refReplaceCandidates(refRep.hostId, refRep.target, refRep.query);
    if (!cands.length) {
      const kn = MENTION_SHORT[(refRep.target || {}).kind] || '素材';
      listEl.innerHTML = `<div class="nd-rr-empty">${refRep.query
        ? `没有匹配「${esc(refRep.query)}」的${kn}素材卡`
        : `画布里暂时没有可选的${kn}，可点击下方按钮从电脑上传`}</div>`;
      placeRefReplace();
      return;
    }
    listEl.innerHTML = cands.map(c => {
      const th = c.kind === 'image'
        ? `<img src="${esc(thumbUrl(c.url, 96))}" data-src="${esc(c.url)}" alt="" draggable="false" onerror="this.onerror=null;this.src=this.dataset.src">`
        : c.kind === 'video'
          ? `<img src="${esc(thumbUrl(c.url, 96))}" alt="" draggable="false" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><span class="nd-mi-ico" style="display:none">▶</span>`
          : '<span class="nd-mi-ico">♪</span>';
      let actHtml;
      if (c.isCurrent) actHtml = '<span class="nd-rr-badge">当前</span>';
      else if (c.otherCode) actHtml = `<span class="nd-rr-badge">已连 ${esc(c.otherCode)}</span>`;
      else actHtml = `<button type="button" class="nd-rr-go" data-rr-pick="${esc(c.id)}">${refRep.target ? '替换 + 连线' : '添加参考'}</button>`;
      return `<div class="nd-rr-item${c.isCurrent || c.otherCode ? ' is-dim' : ''}">`
        + `<span class="nd-rr-th">${th}</span>`
        + `<span class="nd-rr-meta"><b class="nd-rr-name" title="${esc(c.name)}">${esc(c.name)}</b>`
        + `<small class="nd-rr-id">${esc(c.id)}</small></span>`
        + actHtml + `</div>`;
    }).join('');
    placeRefReplace();
  }

  function placeRefReplace() {
    if (!refRep.open || !refRepEl) return;
    const anchor = refRep.anchor && refRep.anchor.isConnected ? refRep.anchor : dock.querySelector('.nd-refstrip');
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const w = 316;
    refRepEl.style.width = w + 'px';
    const h = refRepEl.offsetHeight || 360;
    const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - w - 8));
    let top = r.bottom + 8;
    if (top + h > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - h - 8);
    }
    refRepEl.style.left = Math.round(left) + 'px';
    refRepEl.style.top = Math.round(top) + 'px';
  }

  function openRefReplace(anchorEl, hostNode, targetRef) {
    if (!hostNode) return;
    if (window.__longform && window.__longform.isChild && window.__longform.isChild(hostNode)) {
      toast('分镜段的参考素材在导演台里改', true); return;
    }
    closeMention();
    closeParamPop();
    const box = refRepEnsure();
    refRep.open = true;
    refRep.hostId = hostNode.id;
    refRep.target = targetRef;
    refRep.anchor = anchorEl || null;
    refRep.query = '';
    const adding = !targetRef;
    targetRef = targetRef || {};
    const kn = MENTION_SHORT[targetRef.kind] || '素材';
    const tag = targetRef.kind === 'video' ? 'Video' : targetRef.kind === 'audio' ? 'Audio' : 'Picture';
    const th = adding ? '<span class="nd-mi-ico">＋</span>' : targetRef.kind === 'image'
      ? `<img src="${esc(thumbUrl(targetRef.url, 96))}" alt="" draggable="false" onerror="this.onerror=null;this.src='${esc(targetRef.url)}'">`
      : targetRef.kind === 'video'
        ? `<img src="${esc(thumbUrl(targetRef.url, 96))}" alt="" draggable="false" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><span class="nd-mi-ico" style="display:none">▶</span>`
        : '<span class="nd-mi-ico">♪</span>';
    box.innerHTML =
      `<div class="nd-rr-head">`
      + `<span class="nd-rr-cur">${th}<em>${esc(targetRef.code)}</em></span>`
      + `<div class="nd-rr-hinfo"><b>${adding ? '从画布添加参考素材' : `替换 ${esc(targetRef.code)} 参考`}</b>`
      + `<p>${adding ? '选择已有素材后自动连线，可继续添加多张；也可从电脑上传' : `选画布里的${kn}素材卡，替换后自动连线；${esc(targetRef.code)} 编号与提示词引用不变`}</p></div>`
      + `<button type="button" class="nd-rr-x" data-rr-close="1" title="关闭">×</button>`
      + `</div>`
      + `<div class="nd-rr-search"><input type="text" class="nd-rr-q" placeholder="搜索素材名 / 卡片 ID" autocomplete="off" spellcheck="false"></div>`
      + `<div class="nd-rr-list"></div>`
      + `<div class="nd-rr-foot">`
      + `<span>${adding ? '复用原素材卡，不重复创建；已连接的素材会显示编号' : `旧素材卡保留在画布上，只断开它与当前节点的连线；提示词里的 &lt;${tag} n&gt; 不改写`}</span>`
      + `<button type="button" class="nd-rr-up" data-rr-upload="1">${adding ? '从电脑上传' : '＋ 上传替换'}</button>`
      + `</div>`;
    box.hidden = false;
    renderRefReplaceList();
    const qInput = box.querySelector('.nd-rr-q');
    if (qInput) qInput.focus();
  }

  function addDockRef(hostId, sourceId) {
    const s = st(), ab = window.__ab;
    const host = s && (s.nodes || []).find(n => n.id === hostId);
    if (!host || !ab || !ab.linkNodes) return false;
    if (window.__longform && window.__longform.isChild && window.__longform.isChild(host)) return false;
    const candidate = refReplaceCandidates(hostId, null, '').find(c => c.id === sourceId);
    if (!candidate || candidate.otherCode) {
      toast('该素材已连接或当前不可用，请选择其它素材', true); return false;
    }
    const reason = ab.linkNodes(s, sourceId, hostId);
    if (reason) { toast(reason, true); return false; }
    lastRefSig = null;
    lastBarSig = null;
    paintRefStrip();
    paintRefConflict(host);
    if (window.__h3 && window.__h3.render) window.__h3.render();
    scheduleSaveSafe();
    renderRefReplaceList();
    toast(`已添加参考：${candidate.name}`);
    return true;
  }

  function closeRefReplace() {
    refRep.open = false;
    refRep.hostId = '';
    refRep.target = null;
    refRep.anchor = null;
    refRep.query = '';
    if (refRepEl) { refRepEl.hidden = true; refRepEl.innerHTML = ''; }
    hideZoom();
  }

  function moveDockRefOrder(host, dragUrl, targetUrl, after) {
    const s = st();
    const H = window.__h3 || {};
    const n = H.nodeById ? H.nodeById(host) : null;
    if (!s || !n || !dragUrl || !targetUrl || dragUrl === targetUrl) return false;
    /* 长视频子节点的参考挂在父段上：拖排序要改的是段参考图，去导演台改 */
    if (window.__longform && window.__longform.isChild && window.__longform.isChild(n)) {
      toast('分镜段的参考顺序在导演台里改', true);
      return false;
    }
    const all = refListOf(host);
    const drag = all.find(r => r.url === dragUrl), tgt = all.find(r => r.url === targetUrl);
    if (!drag || !tgt) return false;
    if (drag.kind !== tgt.kind) { toast('图片、视频、音频各自排序，不能混着拖', true); return false; }
    const items = all.filter(r => r.kind === drag.kind);
    const before = items.map(r => r.url);
    const from = items.findIndex(r => r.url === drag.url);
    if (from < 0) return false;
    const [moved] = items.splice(from, 1);
    let to = items.findIndex(r => r.url === tgt.url);
    if (to < 0) to = items.length - 1;
    items.splice(after ? to + 1 : to, 0, moved);

    /* 1) 同一素材节点内的多张图：按新顺序重排 images（与基线 moveRefOrder 同口径） */
    const byNode = new Map();
    items.forEach(r => {
      if (!byNode.has(r.srcId)) byNode.set(r.srcId, []);
      byNode.get(r.srcId).push(r.url);
    });
    byNode.forEach((urls, srcId) => {
      const src = (s.nodes || []).find(x => x.id === srcId);
      if (!src || !Array.isArray(src.images) || src.images.length < 2) return;
      const urlOf = it => (typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '');
      const cur = src.images.slice(), next = [];
      urls.forEach(u => {
        const k = cur.findIndex(i => !next.includes(i) && urlOf(i) === u);
        if (k >= 0) next.push(cur[k]);
      });
      cur.forEach(i => { if (!next.includes(i)) next.push(i); });
      src.images = next;
    });

    /* 2) 入边顺序：按该素材在本类里第一次出现的位置排，没素材的入边保持最后 */
    const seq = [];
    items.forEach(r => { if (r.connId && !seq.includes(r.connId)) seq.push(r.connId); });
    const rest = s.connections.filter(c => c.to === host).map(c => c.id)
      .filter(id => !seq.includes(id));
    applyDockConnOrder(host, seq.concat(rest));

    /* 3) 提示词编号跟着换：P 编号按新顺序重排，标签仍指原来那张图 */
    remapDockRefTags(n, drag.kind, before, items.map(r => r.url));
    return true;
  }

  /* null = 还没画过。用 '' 当哨兵会漏掉「新宿主也没有参考」这一种：
     换节点时哨兵重置成 ''，而空参考列表的签名也是 ''，`sig === lastRefSig` 直接
     提前返回 —— 上一个节点的 P1 缩略图就留在条上，看起来像「这个节点缓存了别人的图」
     （用户 2026-11-14 实测：从连着素材的节点切到无参考节点，猫一直挂着）。 */
  let lastRefSig = null;
  function paintRefStrip() {
    const strip = dock.querySelector('.nd-refstrip');
    if (!strip) return;
    const id = ndState.host;
    const refs = id ? refListOf(id) : [];
    /* 长视频子节点：参考来自父段，顺序/增删归导演台管，这里只读展示（不可拖排序、不给 +） */
    const lfChild = !!(window.__longform && window.__longform.isChild && window.__longform.isChild(
      id ? ((st() || {}).nodes || []).find(x => x.id === id) : null));
    /* 这个条只放参考素材。版本缩略图不再进节点框（用户 2026-11-12：版本不摆进
       框里，看弹窗）——统一走「版本」按钮：图片/视频开生成历史大弹窗，音色开
       框旁的历史浮层。素材卡也走同一条路（按钮随版本数出现）。 */
    const sig = (lfChild ? 'c|' : '') + refs.map(r => r.code + ':' + r.url).join('|');
    if (sig === lastRefSig) return;
    lastRefSig = sig;
    if (!refs.length) { setHidden(strip, true); strip.innerHTML = ''; return; }
    setHidden(strip, false);
    strip.innerHTML = refs.map(r => {
      /* 图片/视频出缩略图（视频走 media-preview 的首帧 poster，与上游面板同源）；
         音频没有画面，保持 ♪ 图标。视频加载失败退回图标。 */
      let inner;
      if (r.kind === 'image') {
        inner = `<img src="${esc(thumbUrl(r.url, 192))}" data-src="${esc(r.url)}" alt="" draggable="false" onerror="this.onerror=null;this.src=this.dataset.src">`;
      } else if (r.kind === 'video') {
        inner = `<img src="${esc(thumbUrl(r.url, 192))}" alt="" draggable="false"`
          + ` onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
          + `<span class="nd-ref-ico" style="display:none">▶</span>`;
      } else {
        inner = `<span class="nd-ref-ico">♪</span>`;
      }
      const title = `点击放大预览 · Shift+点击加进提示词框（${r.code}）`
        + (lfChild ? ' · 分镜段参考（顺序/增删在导演台改）' : ' · 拖动能换顺序')
        + `${r.name ? ' · ' + r.name : ''}`;
      const dur = (r.kind === 'audio' || r.kind === 'video') ? '<i class="nd-ref-dur"></i>' : '';
      const acts = lfChild ? '' : (
        `<button type="button" class="nd-ref-act nd-ref-del" draggable="false" data-nd="refdel"`
        + ` data-url="${esc(r.url)}" data-kind="${r.kind}" data-code="${r.code}"`
        + ` title="移除 ${r.code} 参考（旧素材卡保留在画布上）">×</button>`
        + `<button type="button" class="nd-ref-act nd-ref-rep" draggable="false" data-nd="refrep"`
        + ` data-url="${esc(r.url)}" data-kind="${r.kind}" data-idx="${r.index}" data-code="${r.code}"`
        + ` title="替换 ${r.code} 参考（原地换线，编号与提示词不变）">⇄</button>`
      );
      return `<span class="nd-ref nd-ref-${r.kind}" draggable="${lfChild ? 'false' : 'true'}" data-nd="ref" data-url="${esc(r.url)}" data-kind="${r.kind}"`
        + ` data-idx="${r.index}" data-code="${r.code}" title="${esc(title)}">${inner}<em>${r.code}</em>${dur}${acts}</span>`;
    }).join('')
      + (lfChild ? '' : '<button class="nd-ref-add" data-nd="addref" title="添加参考：从画布选择或从电脑上传">+</button>');
    scheduleDurFill();
  }

  /* 版本按钮显隐 + 计数（变了才写，避免每帧 DOM 写入）。
     只有一版时没有可换的，不开版本弹窗（用户 2026-11-12）：按钮 <2 版直接不出。
     素材卡不出浮框（hostOf 挡掉），它的版本入口在卡片右上角的圆钮。 */
  let lastHistSig = '';
  function paintHistBtn(n) {
    const btn = dock.querySelector('[data-nd="hist"]');
    const slideBtn = dock.querySelector('[data-nd="slidecmp"]');
    if (!btn) return;
    const cnt = versionCountOf(n);
    const canSlide = cnt >= 2 && n && (n.type === 'minimax' || kindOf(n) === 'image');
    const sig = cnt + ':' + (canSlide ? '1' : '0');
    if (sig === lastHistSig) return;
    lastHistSig = sig;
    btn.hidden = cnt < 2;
    if (slideBtn) slideBtn.hidden = !canSlide;
    const label = btn.querySelector('.nd-hist-label');
    if (label) label.textContent = cnt + ' 版';
    btn.title = cnt + ' 个版本 · 点开生成历史可换最终版';
  }

  /* 上次失败原因：原来只在完整面板里可见（paintPanelError），合并后补到本框下 */
  let lastErrSig = '';
  function paintError(n) {
    const box = dock.querySelector('.nd-error');
    if (!box) return;
    const text = String((n && n.runError) || '');
    const sig = text ? '1|' + text : '0';
    if (sig === lastErrSig) return;
    lastErrSig = sig;
    setHidden(box, !text);
    const span = box.querySelector('.nd-error-text');
    if (span) {
      let msg = text ? '生成失败：' + text : '';
      if (text && /context_video|接续源视频/.test(text) && !/选接续源/.test(text)) {
        msg += '（请点下方「⇥ 选接续源」指定上一段视频，或切回普通图生视频模型）';
      }
      span.textContent = msg;
    }
    box.title = text ? '点击复制错误信息' : '';
  }

  /* ------------------- 生成参数栏（用户 2026-11-08：基本的东西必须包含） -------------------
     视频节点：工作流 / 比例 / 分辨率 / 时长 / 接续源 五个 pill，点开弹层改。
     图片节点：模型 / 比例 / 分辨率。素材卡与提示词节点不显示（没有生成参数）。 */

  /* 生成参数栏的候选全部来自 __h3（目录 + workflows/_spec/canvas_ui.json）。
     dock 是独立 IIFE，以前把 H3 模板、图片模型、画幅档位各抄了一份；抄本一旦和
     上游不一致，用户就会遇到「dock 里有的模型画布跑不了」。 */
  function ndSpec() {
    const h = window.__h3 || {};
    const a = (h.aspects && h.aspects()) || {};
    return {
      aspects: a.list || [], imageAspects: a.image || [], aspectLabel: a.label || {},
      aspectIcon: a.icon || {},       mp: a.megapixels || [], longEdges: a.longEdges || [],
      counts: a.counts || [1],
      // 标准生视频档位表：来自 /api/canvas/resources/ui，与 H3 面板同一份数据
      videoTiers: ((h.uiSpec && h.uiSpec()) || {}).video_standard_tiers || [],
      defaults: (h.defaults && h.defaults()) || {},
      videoTools: (h.videoTools && h.videoTools()) || [],
      limits: (h.limits && h.limits()) || {},
      imageModels: (h.imageModels && h.imageModels.length) ? h.imageModels : []
    };
  }
  function ndVideoTpl() { return ndSpec().defaults.video || ''; }  function ndAnchorTpl() {
    const hit = ndSpec().videoTools.find(w => w.purpose === 'anchor');
    return (hit && hit.name) || '';
  }
  function ndImageModels() { return ndSpec().imageModels; }
  /* 声明式参数（没有工作流落点的模型，例如跑在本机浏览器里的豆包）：比例 / 时长 /
     画质由目录声明直接给出，dock 照它摆，不再套 H3 的档位表与边界。判定与读写都在
     canvas-model-menu（它才是 customParams 的唯一写入口），这里只取一份视图。 */
  function ndDecl(n) {
    try {
      return (window.__cmm && window.__cmm.decl) ? window.__cmm.decl(n) : null;
    } catch (e) { return null; }
  }
  function ndDeclRatio(value) {
    /* 比例图标按数字现算：声明里的「自动 / 2:3 / 3:2」在 uiSpec 里没有图标，
       一律退成横条就分不出画幅差别了。 */
    if (!value || value === '自动') return null;
    const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(value).split(' ')[0]);
    if (!m) return null;
    const rw = Number(m[1]) || 1;
    const rh = Number(m[2]) || 1;
    const k = Math.min(18 / rw, 18 / rh, 1);
    return [Math.max(6, rw * k), Math.max(6, rh * k)];
  }
  /* 画幅的显示名：目录里存的是契约枚举全文（`16:9 (Widescreen)`，画布画幅清单
     与模板都认它），格子和小胶囊上只该出现短名。 */
  function ndRatioText(value) {
    return String(value || '').split(' ')[0];
  }
  /* 声明式模型的分辨率档（megapixels）显示名：目录里既有 `0.98` 这种纯数字，也有
     图像模型写死的 `4mp` 档位词，统一成「0.98MP / 4MP」——与本地模板的 MP 档同一种读数。 */
  function ndSizeText(value) {
    const s = String(value === null || value === undefined ? '' : value).trim();
    if (!s) return '—';
    if (/mp$/i.test(s)) return s.replace(/mp$/i, '') + 'MP';
    return /^\d+(\.\d+)?$/.test(s) ? s + 'MP' : s;
  }
  function ndAspectIcon(a) { return ndSpec().aspectIcon[a] || [28, 16]; }
  function ndFramePlan(sec) {
    const fps = Number(ndSpec().limits.fps || 24);
    /* 与后端 h3_engine/timing.frames_for 同一公式：向上对齐最近的 17k+5；
       共享实现在 lib/footer-bar.js（framePlan），这里转调避免两处公式漂移 */
    if (window.TingyinFooter && window.TingyinFooter.framePlan) {
      return window.TingyinFooter.framePlan(sec, { fps });
    }
    const want = Math.max(5, Math.round((Number(sec) || 5) * fps));
    const frames = want + (5 - (want % 17)) % 17;
    return { frames, seconds: Math.round(frames / fps * 10) / 10 };
  }

  /* 上游 h3WorkflowList 只在闭包里：这里再查一次 /api/workflows，把不存在本机的模板置灰 */
  let ndWfAvailable = null;   // null=未探测，Set=可用名单
  async function ndWorkflowAvailable() {
    if (ndWfAvailable) return ndWfAvailable;
    try {
      const r = await fetch('/api/workflows');
      const d = await r.json();
      const names = ((d && d.workflows) || []).map(w => String(w.name || ''));
      ndWfAvailable = names.length ? new Set(names) : null;
    } catch (e) { ndWfAvailable = null; }
    return ndWfAvailable;
  }

  function videoParamsOf(n) {
    const seg = Array.isArray(n.segments) && n.segments.length
      ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
    /* 声明式模型（豆包这类）的值只认 customParams 与声明默认：节点的
       aspectRatio/duration 是 H3 语义（有「原图」、有 (Widescreen) 长名），
       混着读会出现「卡片写自动、发出去 16:9」。 */
    const decl = ndDecl(n);
    const ownDur = (tplDurDecl(n) || {}).def;
    return {
      workflow: n.workflow || ndVideoTpl(),
      aspect: (decl && decl.ratio) || (seg && seg.aspectRatio) || n.aspectRatio || '16:9',
      mp: Number((seg && seg.megapixels) || n.megapixels || 0.7) || 0.7,
      /* 节点没存过时长就落到模板声明的默认（8 / 5 / 3 各有各的），再不行才 5 */
      dur: (decl && decl.duration) ? Number(decl.duration.value)
        : (Number((seg && seg.duration) || n.duration) || ownDur || 5),
      anchor: (n.anchor && n.anchor.url) ? n.anchor : null,
      anchorBuiltin: !!n.anchorBuiltin
    };
  }
  /* 节点没存 imageModel 时参数条该显示谁：问画布要目录默认，别自己编一个 id。
     以前这里把 krea2 当成「没值时的默认」：74/95 个老节点都没存这个字段，
     参数条于是一律显示 krea2 —— 而 krea2 早在 11-15 就退役了，用户看到的就是
     「默认模型是 krea2」「点生成报目录里没有」。默认值只在 __h3 里算一次。 */
  function ndDefaultImageKey() {
    const h = window.__h3 || {};
    try {
      if (typeof h.defaultImageModel === 'function') {
        const m = h.defaultImageModel() || {};
        if (m.key) return String(m.key);
      }
    } catch (e) { /* 清单还没到：下面按拿到的行再兜一次 */ }
    const list = ndImageModels() || [];
    const hit = list.find(x => x.default) || list.find(x => !x.needsSource && x.mode !== 'edit') || list[0];
    return (hit && hit.key) || '';
  }
  function imageParamsOf(n) {
    const decl = ndDecl(n);
    return {
      /* hardcode-ok: 节点上没有 imageModel 表示「没单独指定」，走画布默认工具 */
      model: n.imageModel || ndDefaultImageKey(),
      aspect: (decl && decl.ratio) || n.aspectRatio || '16:9',
      /* 0 = 清晰度也跟随底图（原图档）；不能用 `|| 1024`，0 会被吞成 1024 */
      long: (n.imgLong === 0 || n.imgLong === '0') ? 0 : Number(n.imgLong || 1024),
      count: Number(n.imgCount || 1)
    };
  }
  /* 换工作流 = 只换工作流：节点上带的内嵌图寄存在它当初那个模板名下、换回时取回，
     素材入参（连线、提示词、种子）一律不动。实现见 gg-inline-workflow.js::rebind。 */
  function ndParkInline(n, next) {
    try {
      const hook = window.__ggInlineWorkflow;
      if (hook && typeof hook.rebind === 'function') hook.rebind(n, next);
    } catch (err) { /* 补丁没装（老页面）时无事可做 */ }
  }
  function ndSetVideo(n, patch) {
    const seg = Array.isArray(n.segments) && n.segments.length
      ? (n.segments.find(x => x.id === n.selectedSegmentId) || n.segments[0]) : null;
    if (patch.workflow !== undefined) {
      /* 换模板先把上一条模板独有的自定义参数清掉：参数条按新模板的能力重画，
         参数区却还挂着旧模板的「已填」，用户会以为它在生效。 */
      dropForeignParams(n, patch.workflow);
      ndParkInline(n, patch.workflow);
      n.workflow = patch.workflow;
    }
    if (patch.aspect !== undefined) {
      n.aspectRatio = patch.aspect;
      if (seg) seg.aspectRatio = patch.aspect;
      const el = pickEl(n.id);
      const tag = el && el.querySelector('.h3-tag.tl');
      if (tag) tag.textContent = String(patch.aspect || '16:9');
      try { if (window.__mf && window.__mf.rescan) window.__mf.rescan(); } catch (e) { }
    }
    if (patch.mp !== undefined) { n.megapixels = patch.mp; if (seg) seg.megapixels = patch.mp; }
    if (patch.dur !== undefined) { n.duration = patch.dur; if (seg) { seg.duration = patch.dur; seg.trimOut = patch.dur; } }
    /* 换工作流（参数条上那颗「工作流」）也要把时长夹进新模板声明的区间：
       老模板能拖到 30s、新模板只到 15s，留着 30 就是「显示一个提交时会被
       夹掉的值」。值本身不重置 —— 用户设的秒数在新模板里也有效就原样留着。 */
    if (patch.workflow !== undefined) {
      const own = tplDurDecl(n);
      const cur = Number(n.duration);
      if (own && isFinite(cur) && (cur < own.lo || cur > own.hi)) {
        const v = Math.max(own.lo, Math.min(own.hi, cur));
        n.duration = v;
        if (seg) { seg.duration = v; seg.trimOut = v; }
      }
    }
    scheduleSaveSafe();
  }

  /* ---------------- 模板能力面：哪些参数真的能写进去 ----------------
     画布原来按「节点类型」写死参数条：视频永远是比例·清晰度·时长三颗。
     可工作流各有各的变量：VREV 竖屏把比例写死在模板里、大闹天宫没有时长变量，
     这两类模板上那颗 pill 改了不生效 —— 比不显示更糟。
     能力面来自目录条目的 `writes`（= request.params 的键名，真落了点的才算），
     后端 gen_api._attach_writes 算好，前端只照着渲染。 */
  function tplRowOf(n) {
    if (!window.__cmm || !window.__cmm.spec) return null;
    const cm = n && n.customModel && n.customModel.id;
    if (cm) { const row = window.__cmm.spec(cm); if (row) return row; }
    const wf = String((n && n.workflow) || '');
    return wf ? window.__cmm.spec(wf) : null;
  }
  /* 没有能力面（老接口 / 云端条目）就当全支持：宁可多留一颗能用的控件，
     也不要把功能藏起来。 */
  function tplHasWriter(row) {
    const writes = row && Array.isArray(row.writes) && row.writes.length ? row.writes : null;
    return key => !writes || writes.indexOf(key) >= 0;
  }
  function tplExtras(n) {
    try {
      const list = (window.__cmm && window.__cmm.extras) ? window.__cmm.extras(n) : [];
      /* 底栏已有独立「🎲 随机 / 🎯 固定」种子 pill，不再把 seed 重复算进「参数 (N)」 */
      return ndSeedPill(n) ? list.filter(k => String(k) !== 'seed') : list;
    } catch (e) { return []; }
  }
  /* 参数条/参数卡摆哪几颗（能力面）：补丁没加载时返回 null，调用方按「全摆」兜底。 */
  function tplPills(n) {
    try {
      const info = (window.__cmm && window.__cmm.info) ? window.__cmm.info(n) : null;
      return (info && info.pills) || null;
    } catch (e) { return null; }
  }
  function dropForeignParams(n, workflow) {
    if (!n || !n.customParams || !window.__cmm || !window.__cmm.spec) return;
    const row = window.__cmm.spec(workflow);
    if (!row) return;
    const decls = row.params || {};
    const writes = Array.isArray(row.writes) && row.writes.length ? row.writes : null;
    Object.keys(n.customParams).forEach(key => {
      const valueName = (key === 'duration_seconds') ? 'duration' : key;
      const known = Object.prototype.hasOwnProperty.call(decls, key)
        && (!writes || writes.indexOf(valueName) >= 0);
      if (!known) delete n.customParams[key];
    });
  }
  function ndSetImage(n, patch) {
    if (patch.model !== undefined) {
      if (n.imageModel !== patch.model) {
        delete n.baseModel; delete n.loraName; delete n.loraStrength; delete n.loras;
        alignAspectToModelFamily(n, patch.model);
      }
      n.imageModel = patch.model;
      /* 参数条选模型 = 用户显式锁定（P0-3）：之后连入参考图不自动切模型，
         改出冲突条 + 生成前确认。没选过的节点没有这个字段，自动适配。 */
      n.modelPinned = true;
      /* 这一列只有画布工具（IMAGE_MODELS）：选了它就代表「这个节点用这套模板跑」。
         留着旧的 customModel 会让补丁层继续把请求改写成接入模型，参数按另一套
         契约翻译，两边对不上的那部分被静默丢掉（2026-11-22：提示词、宽高全丢）。 */
      delete n.customModel;
      delete n.workflow;
    }
    if (patch.aspect !== undefined) n.aspectRatio = patch.aspect;
    if (patch.long !== undefined) n.imgLong = patch.long;
    if (patch.count !== undefined) n.imgCount = patch.count;
    /* 画幅变了要让卡片当场跟着换框：媒体框的扫描只在 DOM 变更/图片加载时触发，
       只改节点字段不会自己重跑（2026-12-11「选了比例这个节点也要随着变」）。 */
    try { if (window.__mf && window.__mf.rescan) window.__mf.rescan(); } catch (e) { }
    scheduleSaveSafe();
  }
  /* 切模型族时把画幅/清晰度重置成该族默认：编辑保持底图比例 + 原图分辨率，
     文生图回到 16:9 / 1024。同族内切换不动用户已选的
     （2026-11-28 用户：「比例和清晰度默认都是原图」）。 */
  function alignAspectToModelFamily(n, toKey) {
    const h = window.__h3 || {};
    const list = h.imageModels || [];
    const ns = typeof h.needsSourceOf === 'function' ? h.needsSourceOf : null;
    if (!ns) return;
    const fromEdit = !!ns(list.find(x => x.key === n.imageModel));
    const toEdit = !!ns(list.find(x => x.key === toKey));
    if (fromEdit === toEdit) return;
    n.aspectRatio = toEdit ? '原图' : '16:9';
    n.imgLong = toEdit ? 0 : 1024;
  }

  /* ---------------- 参数：一张卡里连着调（2026-11-15） ----------------
     用户要求参数优先用「一张卡全铺开」的交互（截图：比例 / 清晰度 / 时长 / 数量 竖排）。
     旧交互是一个 pill 一个弹层、选完就关，改三样要点开三次；现在 pill 只当入口：
     点开把全部档位铺在同一张卡里，选完不关、就地刷新选中态与底部 pill。 */
  function ndMpLabel(mp) {
    const spec = ndSpec();
    const hit = spec.mp.find(o => Math.abs(Number(o.v) - Number(mp)) < 0.001);
    if (hit && hit.t) return hit.t;
    const tier = spec.videoTiers.find(o => Math.abs(Number(o.mp) - Number(mp)) < 0.001);
    return (tier && tier.label) || Math.round(Number(mp) * 1000) + 'P';
  }
  function ndLongLabel(v) {
    /* 0 是「清晰度原图」：出图时按底图真实长边现算，不是固定档位 */
    if (Number(v) === 0) return '原图';
    const hit = ndSpec().longEdges.find(o => Math.abs(Number(o.v) - Number(v)) < 1);
    if (hit) return hit.t;
    const n = Number(v) || 1024;
    return n >= 1000 ? (n / 1024).toFixed(1).replace('.0', '') + 'K' : String(n);
  }
  /* 参数条里最后点开的那颗 pill。三颗 pill 各有各的横坐标，卡展开/收起后重贴
     必须贴回「刚点的这颗」，不然会跳到左边第一颗上去（2026-12-10 拆分后）。 */
  let ndAllAnchor = null;
  function ndAllPillEl() {
    if (ndAllAnchor && document.contains(ndAllAnchor)) return ndAllAnchor;
    /* paintParams 重建整排 pill 会把旧锚点 DOM 换掉：按当前打开的分组找回新 pill，
       不能退回第一颗（否则拖时长滑块会把整张卡跳到最左边的「比例」pill 上方）。 */
    const grp = paramPop && paramPop.dataset ? String(paramPop.dataset.grp || '') : '';
    if (grp) {
      const byGrp = dock.querySelector('.nd-nd[data-act="all"][data-ndgrp="' + grp.replace(/"/g, '\\"') + '"]');
      if (byGrp) { ndAllAnchor = byGrp; return byGrp; }
    }
    return dock.querySelector('.nd-nd[data-act="all"]');
  }
  function ndSecKey(sec) {
    if (!sec) return '';
    if (sec.dataset && sec.dataset.ndsecKey) return String(sec.dataset.ndsecKey);
    const inner = sec.querySelector('[data-dd],[data-pop]');
    return inner ? String(inner.dataset.dd || inner.dataset.pop || '') : '';
  }
  function ndIsMergedGroup(grp) {
    if (!grp || grp === 'params') return false;
    const form = ndFormOf(grp);
    return form === 'grid' || form === 'seg' || (!form && ND_FORM_DEFAULT === 'grid');
  }
  /* 参数卡里只摆「当前入口需要的部分」：
     - 点「参数 (N)」（grp === 'params'）：只显示模板参数 + LoRA（data-cpblock），
       把比例 / 分辨率 / 时长 / 数量 / 外层恢复默认 / 选项卡全部藏掉，不把基础档位摞进来；
     - 点基础档位 pill：藏掉 data-cpblock，按用户配置形态展示（grid / seg 合并摊开全部档位，
       dd / tabs 只留刚点的那一组）。 */
  function ndSoloGroup(grp) {
    if (!grp) return;
    paramPop.dataset.grp = grp;
    const wantParams = grp === 'params';
    paramPop.querySelectorAll('.ndpp-all > .ndpp-sec').forEach(sec => {
      if (sec.hasAttribute('data-cpblock')) { setHidden(sec, !wantParams); return; }
      if (wantParams) { setHidden(sec, true); return; }
      if (sec.hasAttribute('data-ndsec-reset')) { setHidden(sec, false); return; }
      const key = ndSecKey(sec);
      if (!key) return;
      const form = ndFormOf(key);
      if (form === 'grid' || form === 'seg') { setHidden(sec, false); return; }
      setHidden(sec, ndFormGroup(key) !== grp);
    });
    paramPop.querySelectorAll('.ndpp-tabs .ndpp-tab').forEach(b => {
      setHidden(b, wantParams || ndFormGroup(b.dataset.ddFor) !== grp);
    });
    /* 整条选项卡都空了就一起藏，免得多一条 6px gap 的空行 */
    paramPop.querySelectorAll('.ndpp-all > .ndpp-tabs').forEach(bar => {
      setHidden(bar, wantParams || ![...bar.querySelectorAll('.ndpp-tab')].some(b => !b.hidden));
    });
    paramPop.querySelectorAll('.ndpp-all > .ndpp-tabpop').forEach(p => {
      if (wantParams || ndFormGroup(p.dataset.pop) !== grp) setHidden(p, true);
    });
  }
  /* 点哪颗 pill 就直接摊开卡里对应那一组（比例 / 清晰度 / 数量 / 时长 / 参数）。
     所有形态都先走 ndSoloGroup(grp) 做按需过滤，再对 dd / tabs 做单层自动摊开；
     合并形态（grid / seg）下档位区已常驻铺开，参数段只在点「参数 (N)」时独显。 */
  function ndOpenGroup(grp) {
    if (!grp) return;
    ndSoloGroup(grp);
    if (grp === 'params') return;
    const same = el => el && ndFormGroup(el.dataset.dd || el.dataset.pop) === grp;
    /* 同一分组可能落在多块 dd 上（「其它选项」一格管多个 select），逐块处理 */
    const dds = [...paramPop.querySelectorAll('.ndpp-dd')].filter(same);
    if (dds.length) {
      ndDdCloseAll();
      dds.forEach(dd => {
        const cur = dd.querySelector('.ndpp-dd-cur');
        if (cur) setHidden(cur, true);
        const pop = dd.querySelector('.ndpp-dd-pop');
        if (pop) pop.hidden = false;
      });
      ndDdReframe();
      return;
    }
    const tab = [...paramPop.querySelectorAll('.ndpp-tabpop')].find(same);
    if (tab) {
      const bar = paramPop.querySelector('.ndpp-tab[data-dd-for="' + tab.dataset.pop + '"]');
      ndDdCloseAll();
      tab.hidden = false;
      if (bar) bar.classList.add('open');
      ndDdReframe();
    }
  }
  /* 整卡重画后恢复「刚点的那一组」：任何形态下都必须重新过一遍 ndOpenGroup，
     否则重画把 data-cpblock 重新插进 DOM 后会漏出来，拆分/选项卡形态也丢展开态。 */
  function ndReopenGroup() {
    const grp = paramPop.dataset.grp;
    if (!grp) return;
    ndOpenGroup(grp);
  }
  /* 参数条：每类档位各一颗 pill（2026-12-10 用户「切成三个独立的下拉」）。
     以前是一段话把三样值用 · 连起来、整段只算一个点击目标，点开才是合并卡；
     现在三颗各自独立，点开直接把卡里对应那一组的选项摊开，选完就收。
     `p[2]` 是分组（aspect / size / count / dur），与外观里的形态配置同一套 key。 */
  function ndAllPill(parts, tip) {
    const own = {
      aspect: '比例：点开选画幅',
      size: '清晰度：点开选档位',
      count: '生成数量：点开选张数',
      dur: '视频时长：点开选秒数',
      quality: '画质：点开选档位'
    };
    return parts.map(p => {
      const grp = String(p[2] || '');
      const title = own[grp] || tip || '';
      return '<span class="nd-nd nd-main" data-act="all"' + (grp ? ' data-ndgrp="' + esc(grp) + '"' : '')
        + ' title="' + esc(title) + '">' + p[0] + ' ' + esc(p[1]) + '</span>';
    }).join('');
  }
  /* 老的四列比例网格。参数卡已改成折叠下拉（见 ndDdSec），渲染不再走这里；
     保留是因为 e2e c252/c253 拿它当锚点断言「原图档存在」「图标按比例不压成方形」。
     真要清理，先把那两条断言改成行为口径再删。 */
  function ndAspectGrid(cur) {
    /* 「保持原图比例」是前端专用档，不进服务端的数值画幅白名单：出图时量底图
       真实宽高按清晰度档等比换算，仍走 445 latent。图标用虚线框示意「同上」。 */
    const sourceOpt = '<button class="ndpp-opt' + (cur === '原图' ? ' on' : '')
      + '" data-aspect="原图" title="保持底图宽高比，只改长边不裁切">'
      + '<i style="width:16px;height:13px;border:1px dashed currentColor;background:none"></i>'
      + '<span>原图</span></button>';
    return '<div class="ndpp-grid g4">' + sourceOpt + ndSpec().aspects.map(a => {
      /* 按比例缩到 18×18 的框里：9:16 得是竖条、21:9 得是扁条，
         一律压成正方形就看不出画幅差别了 */
      const ic = ndAspectIcon(a);
      const iw = Math.max(6, Number(ic[0]) || 28);
      const ih = Math.max(6, Number(ic[1]) || 16);
      const k = Math.min(18 / iw, 18 / ih, 1);
      return '<button class="ndpp-opt' + (a === cur ? ' on' : '') + '" data-aspect="' + esc(a) + '">'
        + '<i style="width:' + (iw * k).toFixed(1) + 'px;height:' + (ih * k).toFixed(1) + 'px"></i>'
        + '<span>' + esc(a) + '</span></button>';
    }).join('') + '</div>';
  }
  /* 比例图标：优先用目录里的 icon 表，查不到再按「宽:高」现算 —— 21:9 / 3:2
     这类外部 API 的档位在内置表里没有，一律退成横条就看不出画幅差别。
     传 dashed 画「原图 / 自动」那种虚线框（它不是某个比例，是「不改」）。 */
  /* 比例图标：长边固定 20、短边按真实比例算（16:9→20×11、4:3→20×15、3:4→15×20、
     9:16→11×20、21:9→20×8.5）；<1px 也保留 0.5px 步进。以前 18 方框太挤，4:3 的
     18×13.5 和 3:4 的 13.5×18 在 1px 描边下几乎同形，用户反馈「看着都一样」。 */
  function ndRatioIcon(value, dashed) {
    if (dashed) return '<i style="width:16px;height:13px;border:1px dashed currentColor;background:none"></i>';
    let rw = 16, rh = 9;
    const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(value || '').split(' ')[0]);
    if (m) { rw = Number(m[1]) || 16; rh = Number(m[2]) || 9; }
    else { const ic = ndAspectIcon(value); rw = Number(ic[0]) || 28; rh = Number(ic[1]) || 16; }
    const r = Math.min(rw, rh) / Math.max(rw, rh, 0.001);
    const short = Math.max(5, Math.round(20 * r * 2) / 2);
    if (rw >= rh) return '<i style="width:20px;height:' + short + 'px"></i>';
    return '<i style="width:' + short + 'px;height:20px"></i>';
  }

  /* 参数档位怎么摊开（2026-12-10 三轮口径）：
     ① 「每个选项都搞成独立的框，选完就自动缩回去了」——选项是一列独立方框；
     ② 「比例、分辨率、生成数量，是三个独立的选项卡，不是放到一起」——三类各占一格，
        不能挤在同一块展开区里；
     ③ 「切成三个独立的下拉」——最终定为 dd：每类自己一个「当前值框 + 点开一列」，
        各开各的、互不牵连，选完立刻收回。
     形态按「参数类型」可配（设置 → 外观 → 参数卡档位）：dd 独立下拉（默认）/
     tabs 横排选项卡 / grid 常驻网格。参数集合是固定的，能变的只是摊开的样子。 */
  /* v2：默认形态由 tabs 改成 dd（用户 2026-12-10 第三次口径「切成三个独立的下拉」）。
     换 key 而不复用 v1：v1 里躺着的多是我探针脚本写回的「全 tabs」，跟用户没设过一样，
     不能拿它当「用户选过横排」继续压着新默认。迁移只继承 v1 里显式选成别形态的分组。 */
  const ND_FORM_KEY = 'libtvs.paramForm.v4';
  const ND_FORM_LEGACY = 'libtvs.paramForm.v3';
  const ND_FORM_LEGACY2 = 'libtvs.paramForm.v2';
  const ND_FORM_LEGACY1 = 'libtvs.paramForm.v1';
  /* 2026-12-28 用户「默认就合起来」：默认形态 = 合并（全常驻网格，一张卡全部摊开，
     参数直接铺在卡片里、点哪颗 pill 都看见全部档位）。连体分段（seg，参考图 480P|768P|1080P）、
     拆分（dd）、横排选项卡仍可在设置里切换。 */
  const ND_FORM_DEFAULT = 'grid';
  // hardcode-ok: 分组是界面渲染细节（同「ui-form」那一档），不是模型/档位数据
  const ND_FORM_GROUPS = [
    { key: 'aspect', label: '比例' },
    { key: 'size', label: '清晰度 / 分辨率' },
    { key: 'count', label: '生成数量' },
    { key: 'dur', label: '视频时长' },
    { key: 'quality', label: '画质' },
    { key: 'select', label: '其它选项' }
  ];
  // hardcode-ok: 三种摊法也是渲染细节，改它只换样子、不动参数本身
  const ND_FORMS = [
    { v: 'seg', t: '连体分段' },
    { v: 'dd', t: '独立下拉' },
    { v: 'tabs', t: '横排选项卡' },
    { v: 'grid', t: '常驻网格' }
  ];
  /* 整体样式预设（2026-12-28 用户：「样式支持多种模式选择，可拆可合」「默认就合起来」）：
     把「每类各选一种形态」的 6 组配置收拢成一键切换的整体模式。
     merge=合（全 grid，一张卡全部摊开，默认）/ split=拆（全 dd，各自独立下拉）/
     seg=连体（全 seg，同组选项连成一条分段）/ tabs=横排选项卡；
     都不匹配就是 custom（沿用下方按类型微调的结果）。 */
  // hardcode-ok: 预设只是把 ND_FORMS 组合起来，仍是渲染细节
  const ND_PRESETS = [
    { v: 'merge', t: '合并', meta: '一张卡全部摊开（默认）', form: 'grid' },
    { v: 'split', t: '拆分', meta: '每类各自独立下拉', form: 'dd' },
    { v: 'seg', t: '连体', meta: '同组选项连成一条分段', form: 'seg' },
    { v: 'tabs', t: '横排选项卡', meta: '顶部一条切换', form: 'tabs' }
  ];
  function ndFormPresetOf(all) {
    const hit = ND_PRESETS.find(p => ND_FORM_GROUPS.every(g => (all || {})[g.key] === p.form));
    return hit ? hit.v : 'custom';
  }
  /* 参数名 → 分组。key 是各分支自带的名字（aspect / long / mp / tier / count / dur /
     quality / sel:<name>），分组只是把「同一类语义」归到一格配置上。 */
  function ndFormGroup(key) {
    const k = String(key || '');
    if (/^(aspect|ratio|vaspect)/.test(k)) return 'aspect';
    if (/^(long|mp|tier|size)/.test(k)) return 'size';
    if (/^count/.test(k)) return 'count';
    if (/^dur/.test(k)) return 'dur';
    if (/^quality/.test(k)) return 'quality';
    return 'select';
  }
  let ndFormCache = null;
  function ndFormAll() {
    if (ndFormCache) return ndFormCache;
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(ND_FORM_KEY) || 'null'); } catch (e) { raw = null; }
    if (!raw || typeof raw !== 'object') {
      /* 迁一次：只继承「非旧默认」的值（v3 默认 seg、v2 默认 dd、v1 默认 tabs），
         没动过的组落新默认 grid（合并）。v3 里没改过的组会被当成默认 seg 继承进来，
         所以 v3 迁移放在最后、且只接显式改过的组 —— 实际上 v3 的默认就是 seg，
         用户没切过视图时应直接吃新默认，因此 v3 不再继承，只在 v4 里显式落 grid。 */
      raw = {};
      const inherit = (key, oldDefaults) => {
        let old = null;
        try { old = JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { old = null; }
        if (!old || typeof old !== 'object') return;
        ND_FORM_GROUPS.forEach(g => {
          const v = String(old[g.key] || '');
          if (v && oldDefaults.indexOf(v) < 0 && ND_FORMS.some(f => f.v === v) && !raw[g.key]) raw[g.key] = v;
        });
      };
      /* 旧版默认：v3=seg（全连体，没动过的组不继承）；v2=dd；v1=tabs */
      inherit(ND_FORM_LEGACY, ['seg']);
      inherit(ND_FORM_LEGACY2, ['dd']);
      inherit(ND_FORM_LEGACY1, ['tabs']);
    }
    const out = {};
    ND_FORM_GROUPS.forEach(g => {
      const v = String(raw[g.key] || '');
      out[g.key] = ND_FORMS.some(f => f.v === v) ? v : ND_FORM_DEFAULT;
    });
    ndFormCache = out;
    return out;
  }
  function ndFormOf(key) {
    const all = ndFormAll();
    return all[ndFormGroup(key)] || ND_FORM_DEFAULT;
  }
  /* 设置弹窗（外观）读写同一份偏好：清单只在这里定义一次，那边通过 __ndForm 取，
     不抄第二份分组表。改完发 ndform:change，本页参数卡下次重画就换形态。 */
  function ndFormWrite(next) {
    /* 基底用解析后的全量（含默认与 v1 迁移），否则第一次只点一格会把别组写成空 */
    const raw = Object.assign({}, ndFormAll());
    ND_FORM_GROUPS.forEach(g => {
      if (next && next[g.key]) raw[g.key] = next[g.key];
    });
    try { localStorage.setItem(ND_FORM_KEY, JSON.stringify(raw)); } catch (e) { /* 隐私模式：只本次生效 */ }
    ndFormCache = null;
    document.dispatchEvent(new CustomEvent('ndform:change'));
  }
  window.__ndForm = {
    KEY: ND_FORM_KEY, GROUPS: ND_FORM_GROUPS, FORMS: ND_FORMS, PRESETS: ND_PRESETS,
    read: () => Object.assign({}, ndFormAll()),
    preset: () => ndFormPresetOf(ndFormAll()),
    write: ndFormWrite,
    /* 一键套整组预设：拆/合/选项卡各自对应一种形态，全部组一起改 */
    applyPreset: (v) => {
      const p = ND_PRESETS.find(x => x.v === v);
      if (!p) return false;
      const next = {};
      ND_FORM_GROUPS.forEach(g => { next[g.key] = p.form; });
      ndFormWrite(next);
      return true;
    }
  };
  /* 多标签页同步：别处改了形态就清缓存。沙箱（node/vm 里跑这份文件的用例）不给
     addEventListener，先判一下 —— 少这一行会让整个 dock 在建上下文时就抛。 */
  if (window.addEventListener) {
    window.addEventListener('storage', e => { if (e.key === ND_FORM_KEY) ndFormCache = null; });
  }

  /* 选项按钮：三种形态共用一份「独立框 + 勾选」，「横排/纵向」只换外层容器。
     `attr` 沿用各分支原有的 data-* 名（data-aspect / data-vtier / data-count …），
     绑定逻辑一行都不用改；`it.attrs` 给需要多个属性（声明式 select 的 name+value）。 */
  function ndOptItems(o, cls, withCheck) {
    return (o.items || []).map(it => {
      const attrs = it.attrs || (o.attr ? ' ' + o.attr + '="' + esc(it.value) + '"' : '');
      return '<button type="button" class="' + cls + (it.on ? ' on' : '') + (it.over ? ' is-overcap' : '') + '"'
        + attrs + (it.tip ? ' title="' + esc(it.tip) + '"' : '') + '>'
        + (it.icon || '') + '<span>' + esc(it.text) + '</span>'
        + (withCheck ? '<em aria-hidden="true">✓</em>' : '') + '</button>';
    }).join('');
  }
  /* 纵向折叠框（形态 dd）：一格当前值 + 点开一列独立选项 */
  function ndDdSec(o) {
    return '<div class="ndpp-dd" data-dd="' + esc(o.key || '') + '">'
      + '<button type="button" class="ndpp-dd-cur" data-dd-toggle>'
      + '<span class="ndpp-dd-k">' + esc(o.label) + '</span>'
      + '<span class="ndpp-dd-v">' + esc(o.cur) + '</span>'
      + '<i class="ndpp-dd-c">▾</i></button>'
      + '<div class="ndpp-dd-pop" hidden>' + ndOptItems(o, 'ndpp-dd-item', true) + '</div></div>';
  }
  /* 一张卡的全部档位 → HTML。横排选项卡合成顶部一条（各格一个当前值），
     每格的点开内容跟在下面（hidden，点开才摊）；别的形态按各自样子纵向铺。
     `o.extra` 是档位之外要常驻的东西（视频时长滑块）：它不属于某一列的选项，
     所以不进 tabpop —— 进了就会被 hidden 一起收掉，滑块就没有了。 */
  function ndLayout(secs, tail, mid) {
    const tabs = secs.filter(o => ndFormOf(o.key) === 'tabs');
    const rest = secs.filter(o => ndFormOf(o.key) !== 'tabs');
    let out = '';
    if (tabs.length) {
      out += '<div class="ndpp-tabs">' + tabs.map(o =>
        '<button type="button" class="ndpp-tab" data-dd-toggle data-dd-for="' + esc(o.key) + '"'
        + (o.tip ? ' title="' + esc(o.tip) + '"' : '') + '>'
        + '<span class="ndpp-tab-k">' + esc(o.label) + '</span>'
        + '<b class="ndpp-tab-v">' + esc(o.cur) + '</b>'
        + '<i class="ndpp-tab-c">▾</i></button>').join('') + '</div>'
        + tabs.map(o => '<div class="ndpp-tabpop" data-pop="' + esc(o.key) + '" hidden>'
          + ndOptItems(o, 'ndpp-dd-item', true) + '</div>').join('')
        + tabs.map(o => o.extra
          ? '<div class="ndpp-sec ndpp-tabextra" data-ndsec-key="' + esc(o.key || '')
            + '" data-ndsec-form="tabs">' + o.extra + '</div>'
          : '').join('');
    }
    out += (mid || '');
    out += rest.map(o => {
      const form = ndFormOf(o.key);
      const secAttrs = ' data-ndsec-key="' + esc(o.key || '') + '" data-ndsec-form="' + esc(form) + '"';
      if (form === 'grid') {
        return '<div class="ndpp-sec"' + secAttrs + '><div class="ndpp-h">' + esc(o.label) + '</div>'
          + '<div class="ndpp-grid g4">' + ndOptItems(o, 'ndpp-opt', false) + '</div>'
          + (o.extra || '') + '</div>';
      }
      if (form === 'seg') {
        /* 连体分段（参考图「清晰度 480P|768P|1080P」那条）：一组选项一个圆角槽，
           段与段之间没有空隙；放不下自动换行仍同槽，别退回成散颗按钮。 */
        return '<div class="ndpp-sec"' + secAttrs + '><div class="ndpp-h">' + esc(o.label) + '</div>'
          + '<div class="ndpp-seg" role="group" aria-label="' + esc(o.label) + '">'
          + ndOptItems(o, 'ndpp-seg-i', false) + '</div>'
          + (o.extra || '') + '</div>';
      }
      return '<div class="ndpp-sec"' + secAttrs + '>' + ndDdSec(o) + (o.extra || '') + '</div>';
    }).join('');
    return '<div class="ndpp-all">' + out + (tail || '') + '</div>';
  }
  /* 所有节点都能挂 LoRA（2026-12-22）：判定唯一口径仍是 canvas-model-menu 的
     loraAllowed，经 loraPicker.canLora 转一道（类型不限、只有厂商通道被挡），
     dock 不抄第二份。判不到按不允许处理（无 picker 时没有入口可点）。 */
  function loraOk(n) {
    if (!window.__loraPicker || !n || typeof window.__loraPicker.canLora !== 'function') return false;
    try {
      return !!window.__loraPicker.canLora(n);
    } catch (err) { return false; }
  }
  /* 「参数」入口：与「比例 / 清晰度 / 数量」同一张卡、同一套观感。
     2026-12-10 用户：「参数点出来是独立的东西，和原来的其他框怎么不在一个频道上」
     —— 以前这颗 pill 走 __cmm.openParams() 打开整个右侧面板，位置、宽度、样式
     全跟其他 pill 的卡不是一套。现在走 all 通道，点开就在卡里摊开参数段
     （HTML 仍由 canvas-model-menu 生成，见 paramsSection）。
     有通用参数才带个数；没有通用参数但有 LoRA 时也摆一颗（不带数）。 */
  function paramPill(n, count) {
    const total = Number(count) || 0;
    if (!total && !loraOk(n)) return '';
    return '<span class="nd-nd" data-act="all" data-ndgrp="params" title="'
      + (total ? '模型参数（通用 + 自定义），点开在同一张卡里调'
               : '模型参数：LoRA 等进阶项在这一张卡里调') + '">参数'
      + (total ? ' (' + total + ')' : '') + '</span>';
  }
  /* 参数段：整块表单由 canvas-model-menu 生成（唯一实现，见 __cmm.paramsHtml），
     这里只负责把它挂进卡尾。挂卡尾而不是常驻：单组模式会按 grp 把它藏掉
     （见 ndSoloGroup 的 data-cpblock 分支），点比例时不会拖着一段参数。 */
  function paramsSection(n) {
    if (!n || !window.__cmm || typeof window.__cmm.paramsHtml !== 'function') return '';
    var html = '';
    try { html = window.__cmm.paramsHtml(n) || ''; } catch (err) { html = ''; }
    if (!html) return '';
    const seedAttr = ndSeedPill(n) ? ' data-has-seed-pill="1"' : '';
    return '<div class="ndpp-sec ndpp-cp cmm-params" data-cpblock' + seedAttr + '>' + html + '</div>';
  }

  /* 摊开只允许一个：几列同时展开会把卡撑成两屏，也失去「选完缩回」的意义 */
  function ndDdCloseAll() {
    paramPop.querySelectorAll('.ndpp-dd-pop').forEach(p => { p.hidden = true; });
    paramPop.querySelectorAll('.ndpp-tabpop').forEach(p => { p.hidden = true; });
    paramPop.querySelectorAll('.ndpp-dd-cur.open').forEach(b => b.classList.remove('open'));
    paramPop.querySelectorAll('.ndpp-tab.open').forEach(b => b.classList.remove('open'));
  }
  function ndDdSetCur(key, text) {
    const el = paramPop.querySelector('.ndpp-dd[data-dd="' + key + '"] .ndpp-dd-v');
    if (el) el.textContent = text;
    const tab = paramPop.querySelector('.ndpp-tab[data-dd-for="' + key + '"] .ndpp-tab-v');
    if (tab) tab.textContent = text;
  }
  /* 展开/收起要重贴 pop：卡高变了，停在旧坐标会盖住 pill 或出屏 */
  function ndDdReframe() {
    const anchor = ndAllPillEl();
    if (anchor && !paramPop.hidden) popFrameAll(anchor);
  }

  /* 模板自己声明的时长区间（目录 `params.duration_seconds`）。
     本地 ComfyUI 模板各写各的（文生视频 1–15 step 0.5、Continuum 1–16 step 1），
     拿画布全局的 1–30 当滑轨会让用户拖到模板根本不接受的秒数，提交时又被夹回去 ——
     「看着拖了 22s、跑的是 15s」（2026-12-11 用户：「那个时间选择交互有点问题」）。
     判据只认目录声明，不认模板名；没声明的（老条目 / 纯图片工具）才落回全局口径。 */
  function ndDurHasHi(b) {
    return b && b.hi !== null && b.hi !== undefined && Number.isFinite(Number(b.hi));
  }
  function ndDurSliderMax(b, cur) {
    const cfg = ((ndSpec().limits || {}).duration) || {};
    if (window.TingyinFooter && window.TingyinFooter.sliderMax) {
      return window.TingyinFooter.sliderMax(b, cur, Number(cfg.max) || 30);
    }
    if (ndDurHasHi(b)) return Math.max(Number(b.hi), Number(cur) || 0);
    const base = Number(cfg.max) || 30;
    return Math.max(base, Math.ceil((Number(cur) || 0) / 10) * 10);
  }
  function ndDurRangeText(b) {
    return ndDurHasHi(b) ? (b.lo + '–' + b.hi + 's') : ('≥' + b.lo + 's（不设上限）');
  }
  function rememberDur(v) {
    try {
      if (window.__h3 && typeof window.__h3.rememberDuration === 'function') {
        window.__h3.rememberDuration(v);
      }
    } catch (e) { /* 记忆失败不影响写值 */ }
  }
  function tplDurDecl(n) {
    const row = tplRowOf(n);
    const params = (row && row.params) || {};
    const d = params.duration_seconds || params.duration;
    if (!d || typeof d !== 'object') return null;
    const lo = Number(d.min);
    const hi = (d.max === null || d.max === undefined || !Number.isFinite(Number(d.max)))
      ? null : Number(d.max);
    if (!Number.isFinite(lo) || (hi !== null && hi <= lo)) return null;
    const def = Number(d.default);
    /* 分块语义（Continuum 落点 chunks）：值是块数不是秒数，档位/文案按块走，
       否则点「15s」实际下发 15 块 = 75 秒。判据认目录 unit，旧缓存认文案。 */
    const chunks = d.unit === 'chunks' ||
      /分块/.test(String(d.label || '') + String(d.hint || ''));
    const chunkSec = Number(d.chunk_seconds) > 0 ? Number(d.chunk_seconds) : 5;
    return {
      lo, hi, chunks, chunkSec,
      step: Number(d.step) > 0 ? Number(d.step) : 1,
      def: Number.isFinite(def) ? def : lo,
      options: (Array.isArray(d.options) ? d.options : []).map(Number)
        .filter(v => Number.isFinite(v) && v >= lo && (hi === null || v <= hi))
    };
  }
  function ndDurText(n, v) {
    const own = tplDurDecl(n);
    if (own && own.chunks) {
      const secs = Number(v) * own.chunkSec;
      return v + '块≈' + (Number.isInteger(secs) ? secs : secs.toFixed(1)) + 's';
    }
    return ndSecText(v);
  }
  function ndDurBounds(n) {
    /* 声明式模型自己声明边界（max 为 null 表示不设上限）。 */
    const decl = ndDecl(n);
    if (decl && decl.duration) {
      const hi = (decl.duration.max === null || decl.duration.max === undefined
        || !Number.isFinite(Number(decl.duration.max))) ? null : Number(decl.duration.max);
      return { lo: Number(decl.duration.min) || 1, hi,
               step: Number(decl.duration.step) || 1 };
    }
    /* 本地模板同理：区间与步长都是模板声明的一部分（0.5 秒一档的模板拖不出 8.5） */
    const own = tplDurDecl(n);
    if (own) return { lo: own.lo, hi: own.hi, step: own.step };
    const d = ((ndSpec().limits || {}).duration) || {};
    const lo = Number.isFinite(Number(d.min)) ? Number(d.min) : 1;
    const clamp = Array.isArray(d.clamp) ? d.clamp : null;
    const cap = clamp
      ? ((clamp[1] === null || clamp[1] === undefined || !Number.isFinite(Number(clamp[1])))
          ? null : Number(clamp[1]))
      : null;
    return { lo, hi: cap, step: Number(d.step) || 1 };
  }
  /* 值按声明的步长吸附：step 0.5 的模板要能落 8.5 秒；无上限时只保下限不截短。 */
  function ndDurSnap(raw, b) {
    if (window.TingyinFooter && window.TingyinFooter.snap) {
      return window.TingyinFooter.snap(raw, b);
    }
    const lo = Number(b.lo) || 1;
    const hasHi = ndDurHasHi(b);
    const hi = hasHi ? Number(b.hi) : null;
    const step = Number(b.step) > 0 ? Number(b.step) : 1;
    const num = Number(raw);
    const v = Math.max(lo, hasHi ? Math.min(hi, Number.isFinite(num) ? num : lo) : (Number.isFinite(num) ? num : lo));
    const snapped = lo + Math.round((v - lo) / step) * step;
    const clamped = Math.max(lo, hasHi ? Math.min(hi, snapped) : snapped);
    return Math.round(clamped * 1000) / 1000;
  }
  /* 标准时长档 5s / 10s / 15s 来自数据层；滑块与数字框负责区间内的自定义值，
     H3 按帧对齐后实际秒数可能略短（17k+5 网格），帧数写在下面那行注里。
     模板自己登记了档位就用它的，并把它声明的默认值补成一颗快捷档 ——
     「模板默认 8s」在 5/10/15 里根本点不到，用户想回到模板值只能自己拖。 */
  function ndDurationOptions(n) {
    const own0 = tplDurDecl(n);
    if (own0 && own0.chunks) {
      const picks = [1, 3, 6].filter(v => v >= own0.lo &&
        (own0.hi === null || v <= own0.hi));
      if (own0.def >= own0.lo && (own0.hi === null || own0.def <= own0.hi) &&
          picks.indexOf(own0.def) < 0) picks.push(own0.def);
      return picks.sort((a, b) => a - b);
    }
    const spec = ((window.__h3 && window.__h3.uiSpec && window.__h3.uiSpec()) || {});
    const rows = ((spec.video || {}).duration || {}).options || [5, 10, 15];
    const own = tplDurDecl(n);
    const b = ndDurBounds(n);
    const hasHi = ndDurHasHi(b);
    const list = (own && own.options.length ? own.options : rows.map(Number))
      .filter(v => Number.isFinite(v) && v >= b.lo && (b.hi === null || b.hi === undefined || v <= b.hi));
    if (own && own.def >= b.lo && (b.hi === null || b.hi === undefined || own.def <= b.hi)
        && list.indexOf(own.def) < 0) list.push(own.def);
    /* 档位只出干净秒数：帧数换算来的 5.166667 并成 5s，重复档去重 */
    if (window.TingyinFooter && window.TingyinFooter.intPresets) {
      return window.TingyinFooter.intPresets(list);
    }
    const clean = [];
    list.map(ndCleanSec).sort((a, b2) => a - b2).forEach(v => {
      if (clean.indexOf(v) < 0) clean.push(v);
    });
    return clean;
  }
  /* 执行端是不是本地 H3：外部模型（vendor='external'）自己声明时长档，
     超 15s 不能按 H3 的边界去提示 */
  function ndIsLocalH3(n) {
    if (n && String(n.vendor || '') === 'external') return false;
    const wf = String((n && n.workflow) || ndVideoTpl() || '');
    return /h3/i.test(wf);
  }
  /* 时长区的唯一读数值文案，三处（档位/滑块/数字框）共用一份，别各写一套。
     不设上限时写「1s 以上」；本地 H3 仍附实际帧数，但不再有 15s 超限警告。 */
  function ndDurNote(sec, n) {
    const own = tplDurDecl(n);
    if (own && own.chunks) {
      return '自定义 ' + own.lo + '–' + (own.hi === null ? '∞' : own.hi) +
        ' 块 · 每块 ' + own.chunkSec + ' 秒 · 共约 ' +
        (Number(sec) * own.chunkSec) + ' 秒';
    }
    const b = ndDurBounds(n);
    let text = '自定义 ' + ndDurRangeText(b);
    /* 帧数只有 H3 这种「按 17k+5 网格换算」的模板才有意义：Pika / 超分这类
       模板写「H3 实际 260 帧」是假信息，宁可只说区间 */
    if (ndIsLocalH3(n)) {
      const plan = ndFramePlan(sec);
      /* 实际对齐秒数最多保留 1 位小数（362 帧=15.08s→15.1s）：不能走 ndSecText，
         那里把 15.1 当「接近整数」圆成 15，帧数提示就说不清真实时长了 */
      const exact = Number(plan.seconds).toFixed(1).replace(/\.0$/, '');
      text += ' · H3 实际 ' + plan.frames + ' 帧 · ' + exact + 's';
    }
    return text;
  }
  /* 外部 API 的那张卡：比例 / 清晰度 / 画质 / 张数。四块都写 customParams
     （resolution 仍然是 "1024x1024" 这种上游要的值），所以卡上给的是人话，
     存下去的仍是契约字段。档位清单全部来自模型声明，不另存一份白名单 ——
     Image 2 只有 high/max，摆出 auto 就是假档。 */
  function virtualAllPopHtml(n, vs) {
    const cur = vs.groups.find(g => g.value === vs.aspect) || vs.groups[0];
    const tiers = (cur && cur.tiers) || [];
    const secs = [];
    if (vs.groups.length) {
      secs.push({
        key: 'aspect', label: '比例', cur: String(vs.aspect ||
          (vs.groups[0] && vs.groups[0].value) || '—'), attr: 'data-vaspect',
        items: vs.groups.map(g => ({
          /* 图标按数字现算：uiSpec.aspectIcon 只有内置模板那几种比例，
             外部 API 还有 21:9 / 3:2，查不到会一律退成横条，看不出差别 */
          value: g.value, text: g.value, on: g.value === vs.aspect,
          icon: ndRatioIcon(g.value), tip: g.label
        })).concat([{
          /* 上游对比例/像素都是白名单（zzai 实测），所以「自定义」不是自由填，
             而是「填个目标 → 落到最近的合法档」。挂 data-vcustom 走单独绑定，
             不能带 data-vaspect，否则会被当成一个叫 __custom 的比例写进节点。 */
          value: '__custom', text: '自定义…', on: false, attrs: ' data-vcustom="1"',
          tip: '填 16:9 或 1920x1080；会归到上游支持的最近档位'
        }])
      });
    }
    if (tiers.length) {
      secs.push({
        key: 'tier', label: '清晰度', cur: String(vs.tier || vs.pixels || '—'),
        attr: 'data-vtier',
        items: tiers.map(t => ({
          value: t.tier || t.value,
          text: (t.tier || t.pixels) + (t.pixels && t.tier ? ' · ' + t.pixels : ''),
          on: t.value === vs.value,
          tip: (t.mp_label ? t.mp_label + ' · ' : '') + t.pixels
        }))
      });
    }
    if (vs.qualityOptions.length) {
      secs.push({
        key: 'quality', label: vs.qualityLabel, cur: String(vs.quality || '—'),
        attr: 'data-vquality',
        items: vs.qualityOptions.map(q => ({
          value: q, text: String(q), on: String(q) === vs.quality
        }))
      });
    }
    if (vs.countOptions.length) {
      secs.push({
        key: 'count', label: '生成数量', cur: String(vs.count) + ' 张',
        attr: 'data-vcount',
        items: vs.countOptions.map(c => ({
          value: c, text: String(c) + ' 张', on: Number(c) === Number(vs.count),
          tip: '按张数计费'
        }))
      });
    }
    /* 参数区被这几件占满之后，「恢复默认」不能没有落点：清掉显式值，
       回到契约声明的默认档（不是把默认值写进节点，那样再也分不出改没改过）。
       参数段同样挂在这条 tail 上：外部 API 节点的「参数 (N)」pill 也要在卡里
       落到东西，不然点开只剩一张空卡（2026-12-10 实测 zzai 节点就是空卡）。 */
    return ndLayout(secs, paramsSection(n)
      + '<div class="ndpp-sec" data-ndsec-reset="1"><button class="ndpp-opt wide" data-vreset="1"'
      + ' title="清掉显式值，比例/清晰度/画质/张数都回到模型声明默认">恢复默认</button></div>');
  }

  function allPopHtml(n) {
    /* 声明式模型（豆包这类跑在本机浏览器里的渠道）优先：它的参数条按目录声明铺，
       画布 H3 的档位表（1–30s、5/10/15、2:3/3:2、H3 帧数注）一个都不适用。 */
    const decl = ndDecl(n);
    if (decl) return declaredPopHtml(n, decl);
    /* 外部 API 模型（声明了虚拟 resolution）：一张卡管四件，参数区不再重复摆。
       视频节点不走这张卡 —— 它那几颗档位由 H3 模板的 writes 决定（时长/分辨率
       不是同一套语义），混进来会把视频参数按图片的口径写。 */
    const vsize = (n.type === 'minimax' || !window.__cmm || !window.__cmm.size)
      ? null : window.__cmm.size(n);
    if (vsize) return virtualAllPopHtml(n, vsize);
    /* 语音 / 提示词 / 文本 / 自定义工具 / 素材等节点没有比例·清晰度·时长档位：
       卡里只摆参数段（额外 LoRA 等）。以前会掉进下面的图片兜底分支铺一排假档位。 */
    if (n.type !== 'image' && n.type !== 'minimax') {
      return ndLayout([], paramsSection(n));
    }
    if (n.type === 'minimax') {
      const p = videoParamsOf(n);
      /* 视频也走同一份能力面（参数条摆哪颗，卡里就铺哪个区）：接了云端视频模型时
         tplRowOf 拿到的是该模型的条目，writes 为空会「全支持」，卡里就铺出三颗假档位 */
      const vis = tplPills(n) || { aspect: true, size: true, duration: true };
      const b = ndDurBounds(n);
      const secs = [];
      if (vis.aspect) {
        secs.push({
          key: 'aspect', label: '比例', cur: String(p.aspect || '—'), attr: 'data-aspect',
          items: ndSpec().aspects.map(a => ({
            value: a, text: a, on: a === p.aspect, icon: ndRatioIcon(a)
          }))
        });
      }
      if (vis.size) {
        const mpTiers = ndSpec().videoTiers;
        secs.push({
          key: 'mp', label: '分辨率', cur: String(p.mp) + ' MP', attr: 'data-mp',
          items: ndSpec().mp.map(o => {
            /* 档名按分辨率参照表的真实短边（640P/768P/928P），悬停补 16:9 实际像素 */
            const vt = mpTiers.find(x => Math.abs(Number(x.mp) - o.v) < 0.001);
            return {
              value: o.v, text: o.t, on: Math.abs(o.v - p.mp) < 0.001,
              tip: vt && vt.pixels ? ('16:9 输出 ' + vt.pixels) : ''
            };
          })
        });
      }
      if (vis.duration) {
        const smax = ndDurSliderMax(b, p.dur);
        const hiAttr = ndDurHasHi(b) ? ' max="' + b.hi + '"' : '';
        const durOpts = ndDurationOptions(n);
        const isCustomDur = !durOpts.some(v => Math.abs(v - p.dur) < 0.001);
        /* 快捷档位与自定义滑块/数字框分区排布：上面横排快捷档，下面清晰分隔出
           「自定义时长」，非预设值时高亮自定义区并标出「自定义」，与上面预设互斥。 */
        secs.push({
          key: 'dur', label: '视频时长', cur: ndDurText(n, p.dur), attr: 'data-dur-preset',
          items: durOpts.map(v => ({
            value: v, text: ndDurText(n, v), on: Math.abs(v - p.dur) < 0.001
          })),
          extra: '<div class="ndpp-dur-custom' + (isCustomDur ? ' is-custom' : '') + '" data-dur-custom>'
            + '<div class="ndpp-dur-head"><span>自定义时长</span>'
            + '<em data-dur-mode>' + (isCustomDur ? '自定义' : '已选预设') + '</em></div>'
            + '<div class="ndpp-dur-row">'
            + '<input class="ndpp-slider" type="range" min="' + b.lo + '" max="' + smax + '" step="' + b.step
            + '" value="' + p.dur + '" data-dur>'
            + '<input class="ndpp-dur-num" type="number" min="' + b.lo + '"' + hiAttr + ' step="' + b.step
            + '" value="' + p.dur + '" data-dur-num title="自定义 ' + ndDurRangeText(b) + '，回车或失焦生效">'
            + '<span class="ndpp-dur-unit">' +
            ((tplDurDecl(n) || {}).chunks ? '块' : 's') + '</span></div>'
            + '<div class="ndpp-note" data-frame-note>' + ndDurNote(p.dur, n) + '</div></div>'
        });
      }
      /* 参数段（模板参数 + 额外 LoRA）挂在卡尾：与「参数」pill 同一个入口，
         同一张卡，不再另开右侧面板 */
      return ndLayout(secs, paramsSection(n));
    }
    const p = imageParamsOf(n);
    /* 4K 超档提示：与画布弹层同一份 over_cap 表，按当前比例换算真实 WxH 后查 */
    const cap = ((ndImageModels().find(m => m.key === p.model) || {}).sizeOverCap) || {};
    const longOver = v => {
      const h = window.__h3 || {};
      const d = typeof h.imgDims === 'function'
        ? h.imgDims(p.aspect, Number(v)) : { w: Number(v), h: Number(v) };
      return !!cap[d.w + 'x' + d.h];
    };
    /* 与参数条同一份能力面：模板没写死的档位才铺，铺了改它不生效更糟 */
    const vis = tplPills(n) || { aspect: true, size: true, count: true };
    /* 「原图」两个特殊档写成显式属性：它们的值不是普通档位（0 = 跟随底图、"原图" =
       不改画幅），而且 e2e 按 `data-long="0"` / `data-aspect="原图"` 这两个字面量锚定。 */
    const longItems = [{
      value: '0', text: '原图', on: Number(p.long) === 0,
      attrs: ' data-long="0"',
      icon: ndRatioIcon('', true), tip: '按底图原始分辨率出图（长边跟随底图，最多 4096）'
    }].concat(ndSpec().longEdges.map(o => {
      const over = longOver(o.v);
      return {
        value: o.v, text: o.t, on: Math.abs(Number(o.v) - p.long) < 1, over,
        tip: over ? '超出这个模型声明的档位：更吃显存，可能失败或画质下降' : ''
      };
    }));
    const longCur = Number(p.long) === 0 ? '原图'
      : (ndLongLabel(p.long) + (Number(p.long) >= 4096 ? ' · 4K 耗时明显增加' : ''));
    const secs = [];
    if (vis.aspect) {
      secs.push({
        key: 'aspect', label: '比例', cur: String(p.aspect || '—'), attr: 'data-aspect',
        items: [{
          value: '原图', text: '原图', on: p.aspect === '原图',
          attrs: ' data-aspect="原图"',
          icon: ndRatioIcon('', true), tip: '保持底图宽高比，只改长边不裁切'
        }].concat(ndSpec().aspects.map(a => ({
          value: a, text: a, on: a === p.aspect, icon: ndRatioIcon(a)
        })))
      });
    }
    if (vis.size) {
      secs.push({
        key: 'long', label: '清晰度', cur: longCur, attr: 'data-long', items: longItems
      });
    }
    if (vis.count) {
      secs.push({
        key: 'count', label: '生成数量', cur: String(p.count) + ' 张', attr: 'data-count',
        items: ndSpec().counts.map(c => ({
          value: c, text: c + ' 张', on: Number(c) === p.count
        }))
      });
    }
    return ndLayout(secs, paramsSection(n));
  }
  /* 合并参数卡的位置：横向对齐 pill 中线，纵向贴着刚点的那颗 pill 往上长
     （2026-12-10 用户口径「贴着 pill 向上展开」）。以前是「优先整块浮到 dock 之上」，
     目的是不压住正在写的提示词；但一卡一组 + 自动摊开列表后卡高≈290，视口 720 时
     被顶到画布中间、和 pill 之间空出 280px，看着像从画布上飘出来的，反而找不到入口。
     所以现在把「贴着控件」排第一：卡的底边落在 pill 上沿 8px，盖住提示词框算预期
     （下拉本来就该从控件长出来，选完即收）；只有卡比 pill 上方空间还高时才退到
     dock 上方，最后才考虑向下。 */
  function popFrameAll(anchorEl, opts) {
    if (paramPop.dataset.closing === '1') return;
    setHidden(paramPop, false);
    const r = anchorEl.getBoundingClientRect();
    const w = paramPop.offsetWidth;
    const h = paramPop.offsetHeight;
    const keepX = !!(opts && opts.keepX);
    const prevLeft = parseFloat(paramPop.style.left);
    const left = (keepX && Number.isFinite(prevLeft))
      ? clampNum(prevLeft, 8, Math.max(8, innerWidth - w - 8))
      : clampNum(r.left + r.width / 2 - w / 2, 8, Math.max(8, innerWidth - w - 8));
    const dockTop = dock ? dock.getBoundingClientRect().top : r.top;
    let top;
    if (r.top - h - 8 >= 8) top = r.top - h - 8;                        // 贴着 pill 往上长
    else if (dockTop - h - 8 >= 8) top = dockTop - h - 8;                // 卡太高才整块浮到框上方
    else if (r.bottom + 8 + h <= innerHeight) top = r.bottom + 8;        // 再不行往下
    else top = clampNum(r.top - h - 8, 8, Math.max(8, innerHeight - h - 8));
    paramPop.style.left = Math.round(left) + 'px';
    paramPop.style.top = Math.round(top) + 'px';
  }
  /* 合并形态下点参数里任意一颗 pill 都开整张卡；激活态标在 pill 上（.nd-nd.act），
     关卡时由 closeParamPop 统一清掉，视觉上「点的是哪颗」与卡开着一致。 */
  function ndMarkPillAct() {
    dock.querySelectorAll('.nd-nd.act').forEach(el => el.classList.remove('act'));
    if (paramPop && !paramPop.hidden) {
      const g = String(paramPop.dataset.grp || '');
      dock.querySelectorAll('.nd-nd[data-act="all"][data-ndgrp="' + g.replace(/"/g, '\\"') + '"]')
        .forEach(el => el.classList.add('act'));
    }
  }
  function openAllParamPop(anchorEl, n, grp) {
    ndAllAnchor = anchorEl || null;
    paramPop.classList.add('nd-pop-all');
    paramPop.dataset.act = 'all';
    paramPop.dataset.grp = grp || '';
    /* 合并形态（ND_FORM_DEFAULT=grid）下「整张卡」本身就是最终态：
       不按 grp 过滤（allPopHtml(n) 带 grp 会把别组藏掉），三颗 pill 任意一颗都摊开全卡 */
    paramPop.innerHTML = withQuote(allPopHtml(n), grp);
    popFrameAll(anchorEl);
    bindAllPop(n);
    /* 参数段的事件与 LoRA 绑定交给 canvas-model-menu（与右侧面板同一份实现）：
       dock 只提供容器和位置，不再抄一套参数控件。 */
    bindParamsSec(n);
    paintQuote(n);
    /* 点哪颗 pill 就把对应那一组直接摊开：三颗各自是「独立的下拉」，
       点开还要再点一次组头才算能选，等于多一步（2026-12-10 用户口径） */
    ndOpenGroup(grp);
    ndMarkPillAct();
    /* 单组模式收起其余段后卡会变矮，必须按新高度再贴一次：popFrameAll 上面那次
       量的是「全段展开」的高度，卡被判定成太高就浮到框上方，收起后不复位会留在
       原处，和点的那颗 pill 之间空出一大截（看着像参数卡没打开）。 */
    if (anchorEl) popFrameAll(anchorEl);
  }
  /* 参数段的事件绑定：开卡与卡内整块重画（换档位/换模型）之后都要重挂一次。
     实现在 canvas-model-menu（两处落点同一份），dock 只转调。 */
  function bindParamsSec(n) {
    const cpSec = paramPop.querySelector('[data-cpblock]');
    if (!cpSec || !window.__cmm || !window.__cmm.bindParamsBox) return;
    try {
      const live = liveNode(n) || n;
      window.__cmm.bindParamsBox(cpSec, live);
      wireParamsRepaint(cpSec, live);
    } catch (err) { /* 绑定失败不该挡住整张卡 */ }
  }
  /* 参数段里改了值要跟着刷参数条：参数可以影响 pill 上的文案（比例/清晰度走
     它们自己的控件，不在这里），这里主要刷「参数 (N)」之外的选中态与报价。
     监听挂在容器上、只注册一次（容器每次开卡都会重建，所以用 dataset 标记）。 */
  function wireParamsRepaint(sec, n) {
    if (!sec || sec.dataset.cpSync) return;
    sec.dataset.cpSync = '1';
    const sync = () => {
      const live = liveNode(n);
      if (live) { paintParams(live); paintQuote(live); }
    };
    sec.addEventListener('change', sync);
    sec.addEventListener('input', sync);
  }
  function bindVirtualPop(n) {
    /* 换比例会改三档各自的真实像素（1K 在 1:1 是 1024²、在 16:9 是 1536×864），
       所以每次改完整张重画，比逐个改文案可靠；重画后重新绑一次。 */
    const apply = patch => {
      if (!window.__cmm || !window.__cmm.setSize) return;
      window.__cmm.setSize(n, patch);
      paramPop.innerHTML = withQuote(allPopHtml(n), paramPop.dataset.grp);
      bindVirtualPop(n);
      bindParamsSec(n);
      /* 整卡重画会把刚才藏掉的别组又摆回来：重画后按记录的分组再切一次。
         走 ndOpenGroup 而不是 ndSoloGroup —— 单层口径下重画后要直接把选项列
         摊开（否则只剩一个被藏起来的当前值框，卡会看起来是空的）。 */
      ndReopenGroup();
      paintParams(liveNode(n));
      paintQuote(liveNode(n));
      const anchor = ndAllPillEl();
      if (anchor && !paramPop.hidden) popFrameAll(anchor);
    };
    /* 「恢复默认」一次清掉比例/清晰度/画质/张数四个显式值。确认不走弹窗——
       居中框抢焦点，点框还会把参数卡一起关掉，确认完得重开（2026-12-01 用户：
       框确认交互不太好）。卡内两段式：第一下只是「上膛」（变红改文案），3 秒内
       再点一下才真清；点别的档位会整卡重绘、关卡即销毁，上膛态自然解除。 */
    let resetArmed = false;
    let resetTimer = 0;
    const resetBtn = paramPop.querySelector('[data-vreset]');
    const disarmReset = () => {
      resetArmed = false;
      if (resetTimer) { clearTimeout(resetTimer); resetTimer = 0; }
      resetBtn.classList.remove('is-arm');
      resetBtn.textContent = '恢复默认';
    };
    if (resetBtn) resetBtn.onclick = e => {
      e.stopPropagation();
      if (!resetArmed) {
        resetArmed = true;
        resetBtn.classList.add('is-arm');
        resetBtn.textContent = '再点一次确认';
        resetTimer = setTimeout(disarmReset, 3000);   // 迟疑即解除，不停在危险态
        return;
      }
      disarmReset();
      apply({ reset: true });
    };
    /* 「自定义…」：在比例那一列展开区底部插一行输入，填完回车/点应用归位。
       上游比例与像素都是白名单（zzai 实测 400），所以这里只做「就近落到合法档」，
       落不进去就把原因写在输入框下面 —— 不提交一个注定被拒的请求。 */
    const ndCustomSizeOpen = () => {
      /* .ndpp-dd-pop 自身没有 data-dd（分组写在父级 .ndpp-dd 上），
         所以这里按父级定位；退回第一个 dd-pop 只作兜底。 */
      const dd = paramPop.querySelector('.ndpp-dd[data-dd="aspect"]');
      const host = (dd && dd.querySelector('.ndpp-dd-pop'))
        || paramPop.querySelector('.ndpp-dd-pop');
      if (!host) return;
      /* 「自定义…」本身也是一个 .ndpp-dd-item：卡级的 capture 委托会先把所有下拉
         收起来再放行到 onclick，所以这里必须把本组的列重新摊开，否则输入行
         会被插进一个 hidden 的列表里，用户什么都看不到。 */
      if (host.hidden) {
        ndDdCloseAll();
        host.hidden = false;
        const cur = dd && dd.querySelector('.ndpp-dd-cur');
        if (cur) cur.classList.add('open');
        ndDdReframe();
      }
      let row = host.querySelector('.ndpp-custom');
      if (row) {
        row.hidden = false;
        const old = row.querySelector('input');
        if (old) { old.focus(); old.select(); }
        return;
      }
      row = document.createElement('div');
      row.className = 'ndpp-custom';
      row.innerHTML = '<input class="ndpp-custom-in" type="text"'
        + ' placeholder="16:9 或 1920x1080" aria-label="自定义画面比例或像素">'
        + '<button type="button" class="ndpp-custom-go">应用</button>'
        + '<div class="ndpp-custom-note" data-cnote></div>';
      host.appendChild(row);
      /* 列表本身限高 236 且可滚：9 个比例 + 输入行 + 说明行会超出去，
         不滚到底的话提示文字（尤其红字的拒绝原因）正好被裁在可视区外。 */
      const scrollDown = () => {
        host.scrollTop = host.scrollHeight;
        if (row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
      };
      scrollDown();
      const input = row.querySelector('.ndpp-custom-in');
      const note = row.querySelector('[data-cnote]');
      const go = () => {
        const hit = (window.__cmm && window.__cmm.matchSize)
          ? window.__cmm.matchSize(n, input.value) : null;
        if (!hit) { note.textContent = '这一版没有尺寸归位接口'; return; }
        if (!hit.ok) {
          note.className = 'ndpp-custom-note is-bad';
          note.textContent = hit.reason;
          scrollDown();
          return;
        }
        /* 归位后卡会整张重画，输入行跟着消失 —— 结果得用 toast 说一遍，
           否则用户不知道「1920x1080」最后出了多大。 */
        const said = hit.tier
          ? hit.aspect + ' · ' + hit.tier + '（' + (hit.pixels || hit.value) + '）'
          : hit.aspect + '（这个比例没有档位，像素由上游按比例定）';
        if (hit.adjusted) toast('上游没有这个尺寸，已就近归到 ' + said);
        else toast('已按 ' + said);
        apply({ aspect: hit.aspect, value: hit.value, tier: hit.tier });
      };
      row.querySelector('.ndpp-custom-go').onclick = e => { e.stopPropagation(); go(); };
      input.onclick = e => e.stopPropagation();
      input.onkeydown = e => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); go(); }
        if (e.key === 'Escape') { e.stopPropagation(); row.hidden = true; }
      };
      input.focus();
    };
    paramPop.querySelectorAll('[data-vcustom]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); ndCustomSizeOpen(); };
    });
    paramPop.querySelectorAll('[data-vaspect]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); apply({ aspect: b.dataset.vaspect }); };
    });
    paramPop.querySelectorAll('[data-vtier]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); apply({ tier: b.dataset.vtier }); };
    });
    paramPop.querySelectorAll('[data-vquality]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); apply({ quality: b.dataset.vquality }); };
    });
    paramPop.querySelectorAll('[data-vcount]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); apply({ n: Number(b.dataset.vcount) }); };
    });
  }

  /* 声明式参数卡：比例 / 时长 / 画质，档位全部来自模型声明（见 __cmm.decl）。
     比例里的「自动」用虚线框图标 —— 和画布「原图」同一套视觉语言：它不是某个比例，
     是「不改网页设置」。时长只给滑轨 + 数字框，不铺 5/10/15：豆包网页没有档位概念。 */
  function declaredPopHtml(n, d) {
    const secs = [];
    if (d.ratios.length) {
      secs.push({
        key: 'ratio', label: '比例', cur: ndRatioText(d.ratio) || '自动', attr: 'data-daspect',
        items: d.ratios.map(r => ({
          value: r, text: ndRatioText(r), on: r === d.ratio,
          icon: ndDeclRatio(r) ? ndRatioIcon(r) : ndRatioIcon('', true),
          tip: r === '自动' ? '不改网页比例，由网页自己决定' : r
        }))
      });
    }
    /* 分辨率档（megapixels）：和本地模板的「分辨率」那颗 pill 同一个位置、同一种卡
       （折叠下拉 + 勾选），不再当通用 select 混进别的选项堆里。 */
    if (d.size) {
      secs.push({
        key: 'mp', label: d.size.label || '分辨率', cur: ndSizeText(d.size.value),
        attr: 'data-dsize',
        items: d.size.options.map(o => ({
          value: o, text: ndSizeText(o), on: String(o) === String(d.size.value)
        }))
      });
    }
    /* 时长：与本地模板的时长卡同一套结构 —— 常用档位（5s / 10s / 15s…，取画布档位表
       里落在声明区间内的）+ 滑轨 + 数字框 + 一行注。声明式模型以前只给滑轨，且没有
       档位可选，和之前的模型看着是两张卡。 */
    if (d.duration) {
      const v = Number(d.duration.value);
      const db = { lo: Number(d.duration.min) || 1,
                   hi: (d.duration.max === null || d.duration.max === undefined
                        || !isFinite(Number(d.duration.max))) ? null : Number(d.duration.max),
                   step: Number(d.duration.step) || 1 };
      const dmax = ndDurSliderMax(db, v);
      const hiAttr = ndDurHasHi(db) ? ' max="' + db.hi + '"' : '';
      const base = (((ndSpec().video || {}).duration || {}).options) || [5, 10, 15];
      const presets = [];
      base.map(Number).map(ndCleanSec)
        .filter(x => isFinite(x) && x >= db.lo && (db.hi === null || x <= db.hi))
        .forEach(x => { if (presets.indexOf(x) < 0) presets.push(x); });
      const cleanDef = ndCleanSec(d.duration.def);
      if (cleanDef >= db.lo && (db.hi === null || cleanDef <= db.hi)
          && presets.indexOf(cleanDef) < 0) presets.push(cleanDef);
      presets.sort((a, b) => a - b);
      secs.push({
        key: 'dur', label: d.duration.label || '时长', cur: ndSecText(v), attr: 'data-dur-preset',
        items: presets.map(x => ({ value: x, text: ndSecText(x), on: Math.abs(x - v) < 0.001 })),
        extra: '<div class="ndpp-dur-row">'
          + '<input class="ndpp-slider" type="range" min="' + db.lo + '" max="' + dmax
          + '" step="' + db.step + '" value="' + v + '" data-dur>'
          + '<input class="ndpp-dur-num" type="number" min="' + db.lo + '"' + hiAttr
          + ' step="' + db.step + '" value="' + v + '" data-dur-num title="'
          + esc('自定义 ' + ndDurRangeText(db) + '，回车或失焦生效') + '">'
          + '<span class="ndpp-dur-unit">s</span></div>'
          + '<div class="ndpp-note" data-frame-note>'
          + esc(d.duration.hint || ('自定义 ' + ndDurRangeText(db))) + '</div>'
      });
    }
    /* 张数只有模型声明了才摆。豆包网页一次固定出 4 张，画布按 imgCount 循环
       并不会改变它 —— 那颗「× 1」是假旋钮（2026-12-03 用户实测）。 */
    if (d.kind === 'image' && d.count) {
      const cur = imageParamsOf(n).count;
      secs.push({
        key: 'count', label: '生成数量', cur: String(cur) + ' 张', attr: 'data-dcount',
        items: ndSpec().counts.map(c2 => ({
          value: String(c2), text: c2 + ' 张', on: Number(c2) === Number(cur),
          tip: '画布按张数逐次生成'
        }))
      });
    }
    return ndLayout(secs, paramsSection(n)
      + '<div class="ndpp-sec" data-ndsec-reset="1"><button class="ndpp-opt wide" data-dreset="1"'
      + ' title="清掉显式值，比例/时长/画质都回到模型声明默认">恢复默认</button></div>');
  }

  function bindDeclaredPop(n, d) {
    const reframe = (opts) => {
      const anchor = ndAllPillEl();
      if (anchor && !paramPop.hidden) popFrameAll(anchor, opts);
    };
    /* 换格整卡重画（档位文案与选中态都跟着声明走），拖动滑轨则只更新读数 */
    const redraw = () => {
      paramPop.innerHTML = withQuote(allPopHtml(n), paramPop.dataset.grp);
      bindAllPop(n);
      bindParamsSec(n);
      /* 同 bindVirtualPop：重画后只留回刚点开的那一组，且是单层（选项列直出） */
      ndReopenGroup();
      paintParams(liveNode(n));
      paintQuote(liveNode(n));
      reframe();
    };
    let resetArmed = false;
    let resetTimer = 0;
    const resetBtn = paramPop.querySelector('[data-dreset]');
    const disarmReset = () => {
      resetArmed = false;
      if (resetTimer) { clearTimeout(resetTimer); resetTimer = 0; }
      if (resetBtn) { resetBtn.classList.remove('is-arm'); resetBtn.textContent = '恢复默认'; }
    };
    if (resetBtn) resetBtn.onclick = e => {
      e.stopPropagation();
      if (!resetArmed) {
        resetArmed = true;
        resetBtn.classList.add('is-arm');
        resetBtn.textContent = '再点一次确认';
        resetTimer = setTimeout(disarmReset, 3000);
        return;
      }
      disarmReset();
      window.__cmm.setDecl(n, { reset: true });
      redraw();
    };
    paramPop.querySelectorAll('[data-daspect]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        window.__cmm.setDecl(n, { ratio: b.dataset.daspect });
        redraw();
      };
    });
    paramPop.querySelectorAll('[data-dsize]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        window.__cmm.setDecl(n, { size: b.dataset.dsize });
        redraw();
      };
    });
    paramPop.querySelectorAll('[data-dopt]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        window.__cmm.setDecl(n, { select: { name: b.dataset.dopt, value: b.dataset.dval } });
        redraw();
      };
    });
    paramPop.querySelectorAll('[data-dcount]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        ndSetImage(n, { count: Number(b.dataset.dcount) });
        redraw();
      };
    });
    if (!d.duration) return;
    const durNow = () => ((ndDecl(n) || {}).duration) || d.duration;
    const paintDur = v => {
      const val = paramPop.querySelector('[data-dur-val]');
      if (val) val.textContent = ndSecText(v);
      const sl = paramPop.querySelector('[data-dur]');
      if (sl && Number(sl.value) !== Number(v)) sl.value = v;
      const num = paramPop.querySelector('[data-dur-num]');
      if (num && Number(num.value) !== Number(v)) num.value = v;
      paramPop.querySelectorAll('[data-dur-preset]').forEach(b =>
        b.classList.toggle('on', Math.abs(Number(b.dataset.durPreset) - Number(v)) < 0.001));
      ndDdSetCur('dur', ndSecText(v));
    };
    /* live=false 用在数字框正在输入的场合：只改读数不重画，别把光标打断 */
    const commitDur = (raw, live, fromSlider) => {
      const dd = durNow();
      const db = { lo: dd.min, hi: dd.max, step: dd.step };
      const v = ndDurSnap(raw, db);
      window.__cmm.setDecl(n, { duration: v });
      rememberDur(v);
      const sl = paramPop.querySelector('[data-dur]');
      if (sl) {
        const wantMax = ndDurSliderMax(db, v);
        if (!fromSlider || wantMax > Number(sl.max)) sl.max = String(wantMax);
      }
      paintDur(v);
      if (live === false) return;
      paintParams(liveNode(n));
      reframe({ keepX: true });
    };
    const sl = paramPop.querySelector('[data-dur]');
    if (sl) {
      sl.addEventListener('input', () => { commitDur(sl.value, true, true); });
      sl.addEventListener('change', () => { commitDur(sl.value, true, false); });
    }
    paramPop.querySelectorAll('[data-dur-preset]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        commitDur(Number(b.dataset.durPreset));
      };
    });
    const num = paramPop.querySelector('[data-dur-num]');
    if (num) {
      const commit = () => {
        const dd = durNow();
        const raw = num.value === '' ? dd.value : num.value;
        num.value = ndDurSnap(raw, { lo: dd.min, hi: dd.max, step: dd.step });
        commitDur(num.value);
      };
      num.addEventListener('input', () => {
        const v = Number(num.value);
        if (Number.isFinite(v) && v > 0 && sl) {
          const dd = durNow();
          const wantMax = ndDurSliderMax({ lo: dd.min, hi: dd.max, step: dd.step }, v);
          if (wantMax > Number(sl.max)) sl.max = String(wantMax);
          sl.value = v;
        }
      });
      num.addEventListener('change', commit);
      num.addEventListener('blur', e => {
        if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('[data-dur-preset]')) return;
        commit();
      });
      num.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); num.blur(); }
        e.stopPropagation();
      });
    }
  }

  /* 选完不关面板：就地刷新选中态 / 滑块读数 / 底部 pill，再按新 pill 校一次位置 */
  function bindAllPop(n) {
    const decl = ndDecl(n);
    if (decl) { bindDeclaredPop(n, decl); return; }
    const vsize = (n.type === 'minimax' || !window.__cmm || !window.__cmm.size)
      ? null : window.__cmm.size(n);
    if (vsize) { bindVirtualPop(n); return; }
    const isVideo = n.type === 'minimax';
    /* 时长只有一个存值点（节点/段的 duration）：档位、滑块、数字框都调它，
       谁也别自己算夹取范围 —— 三处各写一套就会出现「滑块 30 数字框 15」。 */
    const applyDur = (raw, live, fromSlider) => {
      const b2 = ndDurBounds(n);
      const v = ndDurSnap(raw, b2);
      ndSetVideo(n, { dur: v });
      rememberDur(v);
      const val = paramPop.querySelector('[data-dur-val]');
      if (val) val.textContent = ndDurText(n, v);
      const sl2 = paramPop.querySelector('[data-dur]');
      if (sl2) {
        const wantMax = ndDurSliderMax(b2, v);
        /* 拖动滑块途中不缩小 max（防止从 40s 往回拖时滑轨刻度突缩、滑块跳手） */
        if (!fromSlider || wantMax > Number(sl2.max)) sl2.max = String(wantMax);
        if (Number(sl2.value) !== v) sl2.value = v;
      }
      const num2 = paramPop.querySelector('[data-dur-num]');
      if (num2 && Number(num2.value) !== v) num2.value = v;
      const note = paramPop.querySelector('[data-frame-note]');
      if (note) note.textContent = ndDurNote(v, n);
      let matchedPreset = false;
      paramPop.querySelectorAll('[data-dur-preset]').forEach(b => {
        const on = Math.abs(Number(b.dataset.durPreset) - v) < 0.001;
        if (on) matchedPreset = true;
        b.classList.toggle('on', on);
      });
      const customBox = paramPop.querySelector('[data-dur-custom]');
      if (customBox) customBox.classList.toggle('is-custom', !matchedPreset);
      const modeTag = paramPop.querySelector('[data-dur-mode]');
      if (modeTag) modeTag.textContent = matchedPreset ? '已选预设' : '自定义';
      ndDdSetCur('dur', ndDurText(n, v));
      /* live=false 用在数字框正在输入的场合：只改读数不重画 pill，
         否则 paintParams 换掉底部那颗按钮，用户的光标会被打断 */
      if (live !== false) {
        paintParams(liveNode(n));
        /* 锁定水平位置（keepX）：秒数位数变化（8s→10s）微调 pill 宽度时不让整张卡
           左右抖动，拖滑块更跟手；ndAllPillEl 会按 grp 找回被重建的 dur pill。 */
        const anchor = ndAllPillEl();
        if (anchor && !paramPop.hidden) popFrameAll(anchor, { keepX: true });
      }
      return v;
    };
    const sync = () => {
      const p = isVideo ? videoParamsOf(n) : imageParamsOf(n);
      paramPop.querySelectorAll('[data-aspect]').forEach(b => b.classList.toggle('on', b.dataset.aspect === p.aspect));
      if (isVideo) {
        paramPop.querySelectorAll('[data-mp]').forEach(b => b.classList.toggle('on', Math.abs(Number(b.dataset.mp) - p.mp) < 0.001));
        const val = paramPop.querySelector('[data-dur-val]');
        if (val) val.textContent = ndDurText(n, p.dur);
        const sl = paramPop.querySelector('[data-dur]');
        if (sl && Number(sl.value) !== Number(p.dur)) sl.value = p.dur;
        const num = paramPop.querySelector('[data-dur-num]');
        if (num && Number(num.value) !== Number(p.dur)) num.value = p.dur;
        const note = paramPop.querySelector('[data-frame-note]');
        if (note) note.textContent = ndDurNote(p.dur, n);
        paramPop.querySelectorAll('[data-dur-preset]').forEach(b =>
          b.classList.toggle('on', Math.abs(Number(b.dataset.durPreset) - p.dur) < 0.001));
      } else {
        paramPop.querySelectorAll('[data-long]').forEach(b => b.classList.toggle('on', Math.abs(Number(b.dataset.long) - p.long) < 1));
        paramPop.querySelectorAll('[data-count]').forEach(b => b.classList.toggle('on', Number(b.dataset.count) === p.count));
      }
      /* 折叠档位的「当前值」框跟着改：这一步只换文案不重画，光标与滚动位置都还在 */
      ndDdSetCur('aspect', String(p.aspect || '—'));
      if (isVideo) {
        ndDdSetCur('mp', String(p.mp) + ' MP');
        ndDdSetCur('dur', ndDurText(n, p.dur));
      } else {
        ndDdSetCur('long', Number(p.long) === 0 ? '原图'
          : (ndLongLabel(p.long) + (Number(p.long) >= 4096 ? ' · 4K 耗时明显增加' : '')));
        ndDdSetCur('count', String(p.count) + ' 张');
      }
      paintParams(liveNode(n));
      /* paintParams 会重画 pill（元素被换掉），拿新的那颗再校位置，别停在旧坐标上 */
      const anchor = ndAllPillEl();
      if (anchor && !paramPop.hidden) popFrameAll(anchor);
    };
    paramPop.querySelectorAll('[data-aspect]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        if (isVideo) ndSetVideo(n, { aspect: b.dataset.aspect });
        else ndSetImage(n, { aspect: b.dataset.aspect });
        sync();
      };
    });
    paramPop.querySelectorAll('[data-mp]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); ndSetVideo(n, { mp: Number(b.dataset.mp) }); sync(); };
    });
    paramPop.querySelectorAll('[data-dur-preset]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); applyDur(Number(b.dataset.durPreset)); };
    });
    paramPop.querySelectorAll('[data-long]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); ndSetImage(n, { long: Number(b.dataset.long) }); sync(); };
    });
    paramPop.querySelectorAll('[data-count]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); ndSetImage(n, { count: Number(b.dataset.count) }); sync(); };
    });
    const sl = paramPop.querySelector('[data-dur]');
    if (sl) {
      sl.addEventListener('input', () => { applyDur(sl.value, true, true); });
      sl.addEventListener('change', () => { applyDur(sl.value, true, false); });
    }
    /* 数字框：输入中途只跟着动滑块（不夹取、不写节点，免得输 "1" 想打 "15" 时被改成 1），
       回车 / 失焦才落值。blur 里跳过「正在点上方预设按钮」的情况，免得失焦抢先提交
       把点预设那一下顶掉；type=number 也允许滚轮与粘贴越界值，commit 里再夹一次。 */
    const num = paramPop.querySelector('[data-dur-num]');
    if (num) {
      const commit = () => {
        const b3 = ndDurBounds(n);
        const raw = num.value === '' ? videoParamsOf(n).dur : num.value;
        num.value = ndDurSnap(raw, b3);
        applyDur(num.value);
      };
      num.addEventListener('input', () => {
        const v = Number(num.value);
        if (Number.isFinite(v) && v > 0 && sl) {
          const b3 = ndDurBounds(n);
          const wantMax = ndDurSliderMax(b3, v);
          if (wantMax > Number(sl.max)) sl.max = String(wantMax);
          sl.value = v;
        }
      });
      num.addEventListener('change', commit);
      num.addEventListener('blur', e => {
        if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('[data-dur-preset]')) return;
        commit();
      });
      num.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); num.blur(); }
        e.stopPropagation();   // 别让画布的快捷键（Delete 删节点等）吃掉输入
      });
    }
  }

  /* 参数 pill 行：值变了才重建（换宿主 / 弹层里改完都走这里） */
  let lastParamSig = '';
  /* 目录里查不到模型时补拉的节流表：model id → 上次尝试时间。
     豆包这类声明式模型的参数条全靠目录条目，查不到就整排消失；
     但模型真的不存在时不能每次重画都打一次接口。 */
  const declRetry = {};
  /* 工具节点的坞外壳：提示词框、参考条、上传/模板、生图档位、放大钮都不是给它的。
     每次同步都刷一遍（幂等）：坞是复用同一个 DOM，换回生成节点时按钮文字要还原。

     2026-12-13 用户「通过超分的节点就不用提示词框了」：工具产物里**不吃提示词**的
     那类（超分 / 放大，由 tool-links 按应用声明判定后写在 node.promptless 上）跟
     工具节点共用同一套「没有提示词语义」的外壳 —— 别再单独写一套判断。 */
  function promptlessNode(n) {
    return isToolNode(n) || !!(n && n.promptless);
  }
  function paintToolChrome(n) {
    const promptless = promptlessNode(n);
    const tool = isToolNode(n);
    const wrap = dock.querySelector('.nd-prompt-wrap');
    const refbar = dock.querySelector('.nd-refbar');
    const upload = dock.querySelector('[data-nd="upload"]');
    const pickref = dock.querySelector('[data-nd="pickref"]');
    const tpl = dock.querySelector('[data-nd="template"]');
    const size = dock.querySelector('[data-nd="size"]');
    const run = dock.querySelector('[data-nd="run"]');
    if (wrap) setHidden(wrap, promptless);
    if (promptless && refbar) setHidden(refbar, true);
    if (upload) setHidden(upload, promptless);
    if (pickref) setHidden(pickref, promptless || !!(window.__longform && window.__longform.isChild && window.__longform.isChild(n)));
    if (tpl) {
      setHidden(tpl, promptless);
      /* 按钮文字都叫「模板」，插什么得跟节点走：图片是静态画面（无时长/台词/
         音轨），给图片骨架；视频与提示词草稿才给 H3 六段式。 */
      const tip = (n && kindOf(n) === 'image')
        ? '插入图片提示词骨架（主体 / 场景 / 构图 / 光影 / 风格 / 不要出现）'
        : '插入六段式骨架（主题 / 摘要 / 一致性 / 分镜 / 声音 / 配乐）';
      if (tpl.title !== tip) tpl.title = tip;
    }
    if (size) setHidden(size, promptless);
    if (run) {
      /* 提示词草稿卡（type='prompt'）只是文本：上游 runCurrent() 对 text 直接 return，
         完整面板的 runBtn 也是 disabled。这里再摆一个点了没反应的「生成」，
         用户只能反复试了才知道没用 —— 跟完整面板对齐，草稿卡不给生成入口。
         不吃提示词的工具产物（超分结果）同理：那一步已经跑完了，坞里再放一颗
         「生成」只会让人以为能重跑，点了却因为没有提示词/模型而失败。 */
      const noGen = (!!n && n.type === 'prompt') || (promptless && !tool);
      setHidden(run, noGen);
      const lab = run.querySelector('span');
      const text = tool ? '运行' : '生成';
      if (lab && lab.textContent !== text) lab.textContent = text;
      const tip = tool ? '重新运行这一步（参数改完本来就会自动跑，这里只用于强制重来）'
        : '生成（Ctrl+Enter）';
      if (run.title !== tip) run.title = tip;
    }
    if (dock.classList.contains('nd-is-tool') !== tool) dock.classList.toggle('nd-is-tool', tool);
    /* 大版是为「长提示词」准备的；没有提示词框的坞停在大版只会挡住画布 */
    if (promptless && ndState.large) setLarge(false);
    return tool;
  }

  /* --------------------------- 执行渠道（节点级） ---------------------------
     以前渠道只在「应用页 / 渠道页」上选，画布节点只能跟随全局。云端和本机
     混着用时（同一张图想打仙云宫、下一镜想用 5070Ti），节点上没有入口，只能
     去改全局默认再把别的节点带歪。这里补一颗 pill：写 node.channelId，
     空 = 跟随全局默认渠道（与后端 app_exec.channel_keys 同一口径）。
     渠道清单走 /api/exec-channels（渠道页那份），异步拉一次就缓存。 */
  const chState = { rows: null, ext: [], extChannels: [], vendors: null, defaultName: '', any: null,
    /* 浏览器渠道（豆包）：执行端是浏览器里的账号，不是机器，所以单独存一份，
       既不进「随机可用」的池，也不出现在渠道单选里。 */
    browsers: [],
    /* 动作词表（/vocab 的 ops）：模型卡底部那几个标签要用它译成中文。
       词表只有后端 `ops.py` 一份，前端不另抄——抄一份就会有「新动作在卡上看不到」。 */
    ops: null,
    loading: false, failed: false, waiters: [] };

  /* ------------------- 新节点默认执行渠道 = 随机可用 -------------------
     用户 2026-11-28：画布上新建的节点默认走「随机可用」，全局默认那台离线时
     也能跑；老画布里没 channelId 字段的节点仍是「跟随全局」，用户手动改回的
     节点也不回填。基线 h3-canvas.js 的四个 addXxxNodeAt 不碰（R3），这里用
     #nodeLayer 的 childList 认「本次会话新建的卡片」：画布首次加载的那一批
     先从 state.nodes 全量记进 known，之后新出现的 id 才写 any。
     seed 走 state.nodes 而非 addedNodes——空画布首个新节点来之前就先记基线，
     否则第一个新节点会被当成「老节点」漏掉。 */
  const chKnown = new Set();
  let chSeeded = false;
  /* 策略的真源在设置弹窗「常规」栏（2026-11-28 用户口径：随机 / 指定全局配）。
     这里按同一把 key 直接读 localStorage，弹窗没打开也能生效；值坏了一律退回
     随机可用，不让一条坏配置把画布上所有新节点钉死。 */
  const NCP_KEY = 'libtvs.canvasNewNodeChannel.v1';
  function readNewChannelPolicy() {
    try {
      const raw = window.localStorage && window.localStorage.getItem(NCP_KEY);
      if (!raw) return { mode: 'random', channel: '' };
      const v = JSON.parse(raw);
      return {
        mode: v && v.mode === 'fixed' ? 'fixed' : 'random',
        channel: v && typeof v.channel === 'string' ? v.channel : ''
      };
    } catch (e) {
      return { mode: 'random', channel: '' };
    }
  }
  function seedChannelKnown() {
    if (chSeeded) return;
    (((st() || {}).nodes) || []).forEach(n => { if (n && n.id) chKnown.add(n.id); });
    chSeeded = true;
  }
  function defaultChannelOnNew(n) {
    if (!n || !n.id || ('channelId' in n)) return false;
    const pol = readNewChannelPolicy();
    n.channelId = (pol.mode === 'fixed' && pol.channel) ? pol.channel : 'any';
    return true;
  }
  /* 新节点默认模型跟随画布有效执行源（2026-12-03 用户口径）。
     只有浏览器渠道（豆包这类）在这里给默认项：模型 id 从渠道行按 capability 取，
     不在前端另存一份；ComfyUI 渠道继续用基线目录默认。
     写入只走 __cmm.pick（与用户手动换模型同一条链：customModel / vendor / 参数
     全由它一次落），这里不直接拼节点字段。老节点、已绑定节点一律不回填。 */
  function defaultModelOnNew(n) {
    if (!n || !n.id || (n.customModel && n.customModel.id)) return false;
    const h = window.__h3 || {};
    try { if (h.isAssetNode && h.isAssetNode(n)) return false; } catch (e) { return false; }
    try { if (h.nodeKindOf && h.nodeKindOf(n) !== 'gen') return false; } catch (e) { return false; }
    const kind = n.type === 'minimax' ? 'video' : n.type === 'image' ? 'image' : '';
    if (!kind) return false;
    const es = window.__execSrc, cmm = window.__cmm;
    if (!es || typeof es.defaultModelFor !== 'function' || !cmm || typeof cmm.pick !== 'function') return false;
    const model = es.defaultModelFor(kind);
    if (!model) return false;
    return !!cmm.pick(model.id, n);
  }
  function watchNewNodes() {
    const layer = document.getElementById('nodeLayer');
    if (!layer || typeof MutationObserver === 'undefined') return;
    const apply = added => Array.from(added || []).forEach(el => {
      const id = el && el.dataset && el.dataset.id;
      if (!id) return;
      if (!chSeeded) seedChannelKnown();
      if (chKnown.has(id)) return;
      chKnown.add(id);
      const node = ((((st() || {}).nodes) || []).find(x => x.id === id));
      let touched = false;
      if (node && defaultChannelOnNew(node)) touched = true;
      /* 默认模型要等该节点的基线 render 完成再绑：pick 会重画参数条与 pill，
         早于基线把它插进 state.nodes 时会作用在还不存在的节点上。 */
      if (node) {
        try { if (defaultModelOnNew(node)) touched = true; } catch (e) { /* 目录没到就不绑，下次重画再试 */ }
      }
      if (touched) {
        try { if (window.__h3) window.__h3.scheduleSave(); } catch (e) { }
      }
    });
    new MutationObserver(muts => muts.forEach(m => {
      if (m.addedNodes && m.addedNodes.length) apply(m.addedNodes);
    })).observe(layer, { childList: true });
  }

  /* 拉渠道名单。waiters 是「等名单回来再重画」的回调队列 —— 弹层首帧点开时
     名单往往还没到（异步），早先只重画参数条 pill，已经打开的那份弹层就永远
     空着，界面上等于「执行渠道」下面只有「跟随全局」一项，看着像没有渠道。
     2026-11-28 起同时拉「模型接入」的厂商（/api/model-providers）：A2A Fans
     这类厂商是 providers.json 里的连接，不在 exec-channels 的 external 投影里
     （那份是旧 external_api 的），用户新接的厂商两边都可能在，按 base 去重。 */
  function vendorRows(d) {
    const provs = (d && d.providers) || [];
    const models = (d && d.models) || [];
    return provs.filter(p => p && p.enabled !== false).map(p => {
      const pid = String(p.id || '');
      const own = models.filter(m => m && String(m.provider || '') === pid && m.enabled !== false)
        /* 卡片要摆的字段都在模型行自己身上（能力 / 价格 / 上下文窗口）。
           这里只搬运，不在这里推导「多少钱、算不算长窗口」——那两件事各有唯一实现。 */
        .map(m => ({ id: m.id, label: m.label || m.name || m.id,
          capability: m.capability || (Array.isArray(m.kinds) ? m.kinds[0] : '') || '',
          kinds: Array.isArray(m.kinds) ? m.kinds.slice() : [],
          /* 动作清单（文生图 / 图生图 …）：卡片底部那几个标签的原文，
             译名在 chState.ops（后端词表），这里只搬 id */
          ops: (m.capabilities && Array.isArray(m.capabilities.ops))
            ? m.capabilities.ops.slice(0, 4) : [],
          billing: String(m.billing || ''),
          cost_estimate: m.cost_estimate || null,
          context_window: Number(m.context_window) || 0,
          credit_hint: String(m.credit_hint || ''),
          description: String(m.description || '') }));
      return { id: 'pv:' + pid, provider: pid, name: String(p.label || pid),
        base: String(p.base || ''), configured: !!p.has_key,
        models: own, model_count: own.length };
    });
  }
  function mergeVendors() {
    const ext = chState.extChannels || [];
    const vp = chState.vendors || [];
    /* 同一家可能既在旧 external_api 投影里、又在模型接入里：按 base 认人，
       都认不出 base 时按名字。留下的那行优先用模型接入的（模型清单更全）。 */
    const key = x => (x.base || '').replace(/\/+$/, '').toLowerCase() || ('name:' + x.name);
    const taken = new Set(vp.map(key));
    chState.ext = vp.concat(ext.filter(x => !taken.has(key(x))));
  }

  function channelRefresh() {
    if (chState.loading) return;
    chState.loading = true;
    const json = (url) => fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(r => r.json());
    Promise.all([
      json('/api/exec-channels?probe=1')
        .then(d => {
          const all = ((d && d.channels) || []).filter(c => c && c.enabled !== false);
          /* 外部 API 厂商（protocol='external'）不是 ComfyUI 执行端，单独存一份：
             弹层要把它当「厂商」列出来，但绝不能混进渠道排序与「随机可用」的口径。 */
          chState.rows = all.filter(c => c.protocol === 'comfyui');
          chState.extChannels = all.filter(c => c.protocol === 'external');
          chState.browsers = all.filter(c => c.protocol === 'browser');
          chState.defaultName = String((d && d.default_name) || '');
          /* 「随机可用」的全池汇总：同一次探测里算好（后端 listing 一并返回），
             这里只负责显示「现在能不能用、会落到哪台」。 */
          chState.any = (d && d.any) || null;
          chState.failed = false;
        })
        .catch(() => {
          chState.rows = []; chState.extChannels = []; chState.browsers = []; chState.any = null;
          chState.failed = true;
        }),
      /* 模型接入挂了不该把渠道一起拖下水：那一半失败就当没有厂商。 */
      json('/api/model-providers').then(d => { chState.vendors = vendorRows(d); })
        .catch(() => { /* 保留上一次的结果 */ }),
      /* 动作词表：卡片底部的「文生图 / 图生图」标签要用它翻译。
         拿不到就留空 —— 卡片退回显示能力名，不至于空着。 */
      json('/api/model-providers/vocab').then(d => {
        const map = {};
        ((d && d.ops) || []).forEach(row => {
          if (row && row.op) map[String(row.op)] = String(row.label || row.op);
        });
        chState.ops = map;
      }).catch(() => { /* 保留上一次的结果 */ })
    ]).then(() => {
      mergeVendors();
      chState.loading = false;
      /* 名单回来了重画一次参数条：首帧可能只写着裸 id（或「跟随」） */
      const s = st();
      const n = s && (s.nodes || []).find(x => x.id === ndState.host);
      if (n) paintParams(n);
      chState.waiters.splice(0).forEach(fn => {
        try { fn(); } catch (err) { /* 重画失败不影响主流程 */ }
      });
    });
  }

  function channelRows() {
    if (!chState.rows && !chState.loading) channelRefresh();
    return chState.rows || [];
  }


  /* 「随机可用」这一档此刻的状态：后端把全池合一份 `any`（online/idle/queue/pick）。
     它不属于任何渠道，所以不能拿渠道的 health 去显示；没有探测结果时返回空串，
     界面上就是「不知道」，而不是编一句「可用」。 */
  /* 「会落到哪台」由后端算好（pick 优先给渠道名，端点没挂渠道才给地址），
     这里不自己反查——反查要 key，而后端给的是给人看的名字。 */
  function anyText() {
    const h = chState.any;
    if (!h) return '';
    if (!h.online) return '当前没有在线执行端';
    const busy = (Number(h.queue) || 0) + (Number(h.local) || 0);
    const tag = (Number(h.nodes) || 0) > 1
      ? '（在线 ' + h.online_nodes + '/' + h.nodes + '）' : '';
    return busy
      ? '都在排队 · 共 ' + busy + ' 条' + tag
      : '当前 ' + (h.pick || '最闲那台') + ' 闲置' + tag;
  }

  /* 「随机可用」命中的在线节点清单：把「会在这几台里挑」摆出来。
     摘前三个名字，再多折成「等 N 台」，别把十几台全塞一行把弹层撑破。 */
  function anyNodesText() {
    const h = chState.any;
    const avail = (h && Array.isArray(h.available)) ? h.available : [];
    const names = avail.map(r => r && r.name).filter(Boolean);
    if (!names.length) return '';
    return '会在这 ' + names.length + ' 台里挑：' + names.slice(0, 3).join('、')
      + (names.length > 3 ? ' 等' : '');
  }

  /* 外部 API 厂商（2026-11-28 用户：「还有刚刚新增的 a2a 厂商呢」）。
     A2A Fans 这类厂商在 /api/exec-channels 里是 protocol='external' 的行：没有
     ComfyUI 节点，执行走 tasks_external，所以它**不是**「把 ComfyUI 任务发给哪台
     机器」的选项。但它确实是「渠道厂商」，用户接完就该在这份清单里看见自己刚接的
     那家；节点用的正是这一家的模型时（n.customModel.id 落在那家的 models 里），
     执行厂商由模型决定，pill 更不能还写着「本机 ComfyUI」。 */
  function extRows() {
    channelRows();
    return chState.ext || [];
  }
  function extVendorOf(n) {
    const cm = n && n.customModel;
    const mid = String((cm && (cm.id || cm.label)) || '');
    if (!mid) return null;
    return extRows().find(c => (c.models || []).some(m => m && m.id === mid)) || null;
  }

  /* 浏览器渠道（豆包这类）：模型跑在用户自己电脑的浏览器里，执行端是「账号」
     不是机器。命中只看渠道行自带的 models，不认具体哪一家；状态与入口也从行上
     取（status_api / manage_url）——以后接第二家浏览器渠道不用改这里。 */
  function browserOf(n) {
    const cm = n && n.customModel;
    const mid = String((cm && (cm.id || cm.label)) || '');
    if (!mid) return null;
    channelRows();
    return (chState.browsers || []).find(
      c => (c.models || []).some(m => m && m.id === mid)) || null;
  }

  /* 状态直接读渠道行自带的轻量摘要（connected / ready / accounts）：渠道清单
     本来就每 2.5 秒刷一次，够新鲜。不再单独打账号接口 —— 少一次往返，也不会
     出现「pill 先画出来、状态过一会儿才补」的中间态。 */
  function browserText(row) {
    const st = (row && row.status) || null;
    if (!st) return { ok: null, text: '状态未知' };
    const ready = Number(st.ready || 0);
    /* 「就绪」不等于「接得了活」：额度用尽的号也登录着。只说就绪，用户提交完
       才发现所有号都没额度 —— 所以这里把「几个能接活」摆在前面。 */
    const out = Number(st.quota_out || 0);
    if (st.connected && ready > 0) {
      if (out >= ready) return { ok: false, text: '额度都用尽了' };
      return { ok: true, text: (ready - out) + ' 个号可接活' + (out ? '（' + out + ' 个用尽）' : '') };
    }
    if (st.connected) return { ok: false, text: '没有可用账号' };
    if (Number(st.accounts || 0) > 0) return { ok: false, text: '未连接' };
    return { ok: false, text: '还没有账号' };
  }
  const CAP_NAME = { image: '图片', video: '视频', audio: '音频', text: '文本' };

  /* 第一级决策：执行厂商只有三类 —— ComfyUI（本机/云端执行端，跑画布模板）、
     外部 API（走 tasks_provider，模型自带厂商）、浏览器（跑在用户自己电脑上已
     登录的浏览器里，执行端是账号）。
     老画布没有 vendor 字段：用着外部模型就按外部算，其余一律 ComfyUI
     （2026-11-28 用户：「执行厂商：comfyui 或 外部 API」）。
     **browser 优先于 vendor 字段**：字段是选模型时写的，旧版本会把浏览器模型
     写成 comfyui（2026-12-01 修），只信字段就会把豆包节点算成 ComfyUI。 */
  function vendorOf(n) {
    if (browserOf(n)) return 'browser';
    const v = String((n && n.vendor) || '');
    if (v === 'external' || v === 'comfyui') return v;
    return extVendorOf(n) ? 'external' : 'comfyui';
  }

  /* 画布执行源选定的渠道（顶栏 chip 同一份设置）。节点自己没单独钉渠道、只写着
     「随机可用 any」时，任务实际会被 channelOf 收窄到这个渠道里（h3-canvas.js
     channelOf ②）——pill 得说清「限这个画布渠道」，否则画布明明选了本机 ComfyUI，
     新节点却还挂着「随机可用」，看着像没生效。 */
  function canvasScope() {
    let id = '';
    try {
      const s = (st() && st().canvas && st().canvas.settings) || {};
      id = String(s.execChannel || '').trim();
    } catch (e) { id = ''; }
    if (!id) return null;
    const hit = (chState.rows || []).concat(chState.extChannels || [], chState.browsers || [])
      .find(c => c && String(c.id) === id);
    if (hit) {
      const live = Array.isArray(hit.live_nodes) ? hit.live_nodes.length : -1;
      return { id, name: String(hit.name || id), dead: hit.protocol === 'comfyui' && live === 0 };
    }
    try {
      const es = window.__execSrc;
      const r = es && typeof es.resolve === 'function' ? es.resolve(null) : null;
      if (r && r.scope === 'canvas' && String(r.show || '') === id) {
        return { id, name: String(r.name || id), dead: !!r.dead };
      }
    } catch (e) { /* 执行源脚本还没装载：先按 id 兜底 */ }
    return { id, name: id, dead: false };
  }

  function channelLabel(n) {
    if (n && n.channelId === '__local_media__') return String(n.customModel?.id || '').startsWith('native/remote/') ? '远程独立推理' : '本机独立推理';
    const ext = extVendorOf(n);
    if (ext) return ext.name;
    /* 厂商已经切到外部 API、但还没挑模型：如实写「外部 API」，别回落到渠道名——
       渠道 id 在这条链上不生效，写着「本机 ComfyUI」等于骗人。 */
    if (vendorOf(n) === 'external') return '外部 API';
    const cid = String((n && n.channelId) || '');
    if (!cid) return '跟随';
    if (cid === 'any') {
      const sc = canvasScope();
      return sc ? '画布 · ' + sc.name + (sc.dead ? '（已停用）' : '') : '随机可用';
    }
    const hit = channelRows().find(c => c.id === cid);
    if (!hit) return cid;
    /* 节点全被停用的渠道，后端 expand() 会回落本机——任务照样能跑，但跑的不是
       这个渠道。名字后面必须挂出来，否则「选了仙云宫、实际在本机」看不出来。 */
    const live = Array.isArray(hit.live_nodes) ? hit.live_nodes.length : -1;
    return hit.name + (live === 0 ? '（已停用）' : '');
  }

  /* 渠道 pill 上「跑什么」的部分：2026-12-11 用户「选择完显示渠道和具体模型就行」。
     名字走目录的 `short`（取不到退 label），不再在 dock 里拼模板文件名 ——
     换模板只改目录，这里不动。 */
  /* UI2：展示名把「任务｜采样策略」里的策略段拆掉（策略进「参数(n)」卡里说明），
     原始 label 仍用于提交 / 反查目录，这里只影响显示。 */
  function ndShowName(raw) {
    const ui2 = window.TingyinUI2;
    if (ui2 && ui2.splitStrategy) {
      try { const sp = ui2.splitStrategy(raw); if (sp && sp.name) return String(sp.name); } catch (e) { /* 兜底 */ }
    }
    return String(raw || '');
  }

  function ndToolShort(n) {
    try {
      const rows = (window.__cmm && window.__cmm.catalog) ? (window.__cmm.catalog() || []) : [];
      if (!rows.length) return '';
      const cm = String((n.customModel && n.customModel.id) || '');
      let hit = cm ? rows.find(m => String(m.id) === cm) : null;
      if (!hit && n.type === 'image' && n.imageModel) {
        const im = ndImageModels().find(m => String(m.key) === String(n.imageModel));
        const cid = im ? String(im.catalogId || '') : '';
        hit = cid ? rows.find(m => String(m.id) === cid) : null;
      }
      if (!hit && n.workflow) {
        hit = rows.find(m => String(m.workflow || '') === String(n.workflow));
      }
      if (!hit) return '';
      return ndShowName(hit.short || hit.label || '');
    } catch (e) { return ''; }
  }

  /* 合并 pill 上「跑什么」的名字（2026-12-11 用户「合二为一」）。
     12-11 的渠道弹层已经是「厂商/执行端胶囊 + 模型卡网格」，点一张卡就把
     channelId + vendor + 模型一次写齐；参数条再单独摆一颗「⚒ 模型」只会把
     同一个名字写两遍（截图里两颗都是「图片编辑｜单图 + 指令」）。所以模型名
     并进渠道 pill，这里给它一个统一口径的名字：
       · 接了模型 → 目录 label（最完整，含「单图 + 指令」这类能力提示）；
       · 图片节点 → 目录 label；**目录里没有就返回空** —— 那种节点仍由生成分支
         自己摆红色「目录里没有」告警 pill，合并不能把警告吞掉；
       · 视频/音频 → 目录 short，按 workflow 反查；目录还没到时退回文件名，
         与原来那颗 pill 的兜底一致。 */
  function ndModelName(n) {
    return ndShowName(ndModelNameRaw(n));
  }

  function ndModelNameRaw(n) {
    try {
      const cm = (n && n.customModel && n.customModel.id) ? n.customModel : null;
      if (cm) {
        const spec = (window.__cmm && window.__cmm.spec) ? window.__cmm.spec(cm.id) : null;
        if (n.type === 'voice' && spec && spec.short) return String(spec.short);
        const info = (window.__cmm && window.__cmm.info) ? window.__cmm.info(n) : null;
        return ndShowName(String((info && info.label) || cm.label || cm.id || ''));
      }
      if (n && n.type === 'image') {
        const p = imageParamsOf(n);
        const hit = ndImageModels().find(m => String(m.key) === String(p.model));
        return hit ? String(hit.label || hit.key || '') : '';
      }
      /* 视频/音频跟各自分支同一份口径（目录 row / spec → 短名，再退文件名），
         免得合并后 pill 与执行链说的不是同一个模板。 */
      const specs = ndSpec() || {};
      if (n && n.type === 'voice') {
        const wf = String(n.workflow || (specs.defaults || {}).audio || '');
        const row = (window.__cmm && window.__cmm.spec && wf) ? window.__cmm.spec(wf) : null;
        const name = row && (row.short || row.label);
        if (name) return String(name);
        return wf ? wf.replace(/^canvas\//, '').replace(/\.json$/, '') : '';
      }
      if (n && n.type === 'minimax') {
        const wf = String(videoParamsOf(n).workflow || '');
        const row = tplRowOf(n);
        const name = (row && row.short)
          || ((specs.videoTools || []).find(w => w.name === wf) || {}).short
          /* 隐藏模板（长视频续段 WF-16 口播接续等）不在画布目录里：走 longform 带的
             include_hidden 映射，别把裸文件名「WF-16-…」当模型名显示 */
          || ((window.__longform && window.__longform.wfLabelOf) ? window.__longform.wfLabelOf(wf) : '');
        if (name) return String(name);
        return wf ? wf.replace(/^canvas\//, '').replace(/\.json$/, '') : '';
      }
      const name = ndToolShort(n);
      if (name) return name;
      const wf = String((n && n.workflow) || '');
      return wf ? wf.replace(/^canvas\//, '').replace(/\.json$/, '') : '';
    } catch (e) { return ''; }
  }

  /* 参数条只有这一颗「渠道 + 模型」pill（2026-12-11 用户「合二为一」）。
     12-11 渠道弹层已经把「在哪跑」和「跑什么」并成同一次选择：点开是厂商/
     执行端胶囊 + 模型卡网格，点一张卡就写 channelId + vendor + 模型。原来再
     单独摆一颗「⚒ 模型」只会把同一个名字写两遍，所以这里把模型名并进渠道
     pill —— 一颗 pill 就是一个入口。modelArg 为空（目录没到 / 图片绑定已下架）
     时只写渠道，那类节点由调用方保留自己的告警 pill。 */
  function channelPill(n, modelArg, note) {
    /* 画 pill 时就预拉名单。别指望 channelLabel() 顺带触发：节点没钉渠道时它
       直接返回「跟随」，压根不查表——结果页面加载后一次都没拉过，
       第一次点开弹层才发请求，正好撞在「名单还没回来」上，弹层是空的。 */
    channelRows();
    const model = String(modelArg == null ? ndToolShort(n) : (modelArg || '')).trim();
    const mTail = model ? ' · ' + esc(model) : '';
    const mTip = model ? ' · 模型：' + model : '';
    const mNote = note ? ' · ' + note : '';
    /* 浏览器渠道优先：它既不是 ComfyUI 渠道，也不该被认成外部 API —— 出片跑在
       用户自己电脑的浏览器里，pill 得写「豆包」并带上「现在能不能跑」，点一下
       去账号页开窗口 / 换号（画布上没有第二个地方能开它）。 */
    const brw = browserOf(n);
    if (brw) {
      const bst = browserText(brw);
      const tail = bst.ok === false ? '（' + bst.text + '）' : '';
      return '<span class="nd-nd nd-channel' + (bst.ok === false ? ' warn' : ' on')
        + '" data-act="browser" data-manage="' + esc(brw.manage_url || '') + '" title="' + esc(
          '执行渠道：' + (brw.name || '本机浏览器') + '（本机浏览器）'
          + (bst.ok === null ? '' : ' · ' + bst.text) + mTip + mNote
          + ' —— 点开可换模型，也能切到 ComfyUI / 外部 API（开窗口与换号在弹层里）')
        + '">⇄ ' + esc(brw.name || '本机浏览器') + esc(tail) + mTail + '</span>';
    }
    const ext = extVendorOf(n);
    if (ext) {
      /* 外部模型：执行厂商是模型自己带的，渠道 id 在这条链上根本没用。pill 照实
         写那一家的名字（以前这里固定显示节点 channelId，外部模型的节点会一直挂着
         「本机 ComfyUI」，看着像要跑本地）。 */
      return '<span class="nd-nd nd-channel on" data-act="channel" title="' + esc(
        '执行厂商：' + ext.name + ' —— 厂商由模型决定，不是画的渠道' + mTip + mNote
        + '；点开可看这一家的地址与模型')
        + '">⇄ ' + esc(ext.name) + mTail + '</span>';
    }
    const cid = String((n && n.channelId) || '');
    const name = channelLabel(n);
    /* 厂商=外部 API 还没选模型：pill 得写成「外部 API」，不然会挂在渠道 id 上 */
    if (vendorOf(n) === 'external') {
      return '<span class="nd-nd nd-channel warn" data-act="channel" title="' + esc(
        '执行厂商：外部 API —— 还没选模型。点开挑一家的模型；换回 ComfyUI 也在同一个弹层里')
        + '">⇄ ' + esc(name) + '</span>';
    }
    const dead = /（已停用）$/.test(name);
    const anyMode = cid === 'any';
    const scope = anyMode ? canvasScope() : null;
    const title = anyMode
      ? (scope
        ? '执行渠道：跟随画布执行源「' + scope.name + '」—— 节点没单独钉渠道，只在这个渠道里挑最闲的一台'
          + (scope.dead ? '（当前不可用，任务可能回落到本机）' : '')
          + '，点开可单独改'
        : '执行渠道：随机可用 —— 池里哪台闲就用哪台'
          + (anyText() ? '（' + anyText() + '）' : ''))
      : cid
        ? (dead
          ? '执行渠道：' + name.replace('（已停用）', '')
            + ' 的节点已全部停用，任务会回落到本机——去渠道页启用节点，或改回跟随全局'
          : '执行渠道：钉在「' + name + '」（点开可改回跟随全局）')
        : '执行渠道：跟随全局默认渠道'
          + (chState.defaultName ? '（' + chState.defaultName + '）' : '') + '，点开可指定';
    /* 渠道名 + 模型名：同一个弹层里点完就同时定了「在哪跑」和「跑什么」，
       所以这两件事写在同一颗 pill 上（点开也还是同一个弹层）。名字写全，
       不截 12 个字：截断后「图片编辑｜单图 + 指令」会丢尾巴，两颗变一颗反而
       少信息；真正超长的名字由 title 兜住全称。 */
    return '<span class="nd-nd nd-channel' + (cid ? ' on' : '') + (dead ? ' warn' : '')
      + '" data-act="channel" title="' + esc(title + mTip + mNote) + '">⇄ '
      + esc(name) + mTail + '</span>';
  }

  function openChannelPop(anchorEl, n) {
    const cur = String(n.channelId || '');
    /* 渠道与模型是同一件事的两面：选外部厂商就等于「用这一家的模型」，选 ComfyUI
       渠道就等于「换回本地模板并钉这台」。这一层判定决定右栏摆什么、底部那颗按钮
       点下去做什么（2026-11-28 用户：「执行渠道和模型要有联动」）。 */
    const nodeKind = n.type === 'minimax' ? 'video' : (n.type === 'voice' ? 'audio' : 'image');
    const kindWord = CAP_NAME[nodeKind] || '';
    /* 产物兼容判定复用模型菜单那一份（视频节点不能选图片模型），不在这里另写一套 */
    const fitsNode = (m) => {
      try { return (window.__cmm && window.__cmm.fits) ? !!window.__cmm.fits(m, nodeKind) : true; }
      catch (err) { return true; }
    };
    /* 从渠道挑模型 / 换回本地模板都走模型菜单那个唯一写入口（customModel、
       workflow、customParams 的连带规则只在 pickModel 里有一份）。 */
    const applyModel = (mid, vendorName, kind) => {
      const target = liveNode(n);
      if (!window.__cmm || !window.__cmm.pick) { toast('模型菜单还没就绪，稍后再试', true); return; }
      const ok = window.__cmm.pick(mid, target);
      scheduleSaveSafe();
      paintParams(target);
      try { if (window.TingyinUI2 && window.TingyinUI2.syncIntent) window.TingyinUI2.syncIntent(target, true); } catch (e) { /* 忽略 */ }
      closeParamPop();
      /* false = 目录还没到（pick 会补拉后自己重试）或确实查不到（pick 已提示）；
         两种情况都不该再报一句「已选」把用户带偏。 */
      if (ok === false) return;
      if (vendorName) {
        toast(kind === 'browser'
          ? '执行厂商：本机浏览器 · ' + vendorName + ' —— 出片跑在你电脑的浏览器里'
          : '执行厂商：外部 API · ' + vendorName + ' —— 模型自带厂商');
      }
    };
    /* health 是后端探活结果：online 是否连得上、idle 是否队列空。
       形状见 channels._health_of；没带 probe 时为 undefined，按「不知道」处理。 */
    const stateOf = (c) => {
      const h = c && c.health;
      if (!h) return { rank: 2, txt: '', cls: '', ok: null };
      if (!h.online) {
        return { rank: 3, txt: h.nodes ? '离线' : '无可用节点', cls: 'st-off', ok: false };
      }
      const busy = (Number(h.queue) || 0) + (Number(h.local) || 0);
      if (!busy) return { rank: 0, txt: '闲置', cls: 'st-idle', ok: true };
      return { rank: 1, txt: '排队 ' + busy, cls: 'st-busy', ok: true };
    };
    /* 左栏 = 渠道厂商（外加「跟随全局 / 随机可用」两档），右栏 = 选中那一家下面的
       机器范围（2026-11-28 用户：「左侧还是做成相当于渠道厂商，选择后右边的范围变小」）。
       原来是一条长列表，选谁都得上下翻，而且「这一家有几台机器、哪台在线」没地方看。
       点左栏只切右栏，不落盘；右栏底部那颗按钮才写 node.channelId —— 换执行端是
       整条链路的事，不该点错一下就改掉。 */
    /* 这个节点当前的模型若来自外部 API 厂商，执行厂商就已经定死了（由模型决定），
       弹层里所有 ComfyUI 项都只能看不能钉 —— 否则点完 pill 还是写着厂商名，
       用户会以为没生效。
       注意：厂商清单是异步拉的，`mine` 不能在开放时算一次就存着 —— 首帧拉不到
       就等于「这个节点没有外部厂商」，之后名单回来了也不会纠正。所以每次 draw
       都重算（2026-11-28 实测踩过：弹层里已经有 A2A Fans，右栏却说「不是这一家」）。 */
    let mine = null;
    /* 浏览器渠道（豆包这类）是第三档厂商：节点用的模型若登记在 protocol='browser'
       的渠道行上，这里就有值。它跟外部厂商一样由模型决定，但既没有地址也没有
       密钥 —— 所以右栏要说的是「账号现在能不能跑」，不是「连的哪台机器」。 */
    let mineBrw = null;
    let mineLabel = '';
    const syncMine = () => {
      mine = extVendorOf(n);
      mineBrw = mine ? null : browserOf(n);
      mineLabel = (mine || mineBrw)
        ? String((n.customModel && (n.customModel.label || n.customModel.id)) || '') : '';
    };
    syncMine();
    /* 外部模型的节点一打开就停在那一家的详情上：这时候「跟随全局 / 随机可用」都不是答案。
       用户手动点过左栏之后就不再自动跳。 */
    /* 第一级＝执行厂商（ComfyUI / 外部 API / 本机浏览器），第二级才是 ComfyUI 下的
       「跟随全局 / 随机可用 / 指定渠道」，或外部 API / 浏览器下的「哪一家」。
       打开时停在节点现在用的那一类上；用户自己点过就不再自动跳。 */
    let vendorTab = vendorOf(n);
    let picked = false;
    let selId = (mine && mine.id) || (mineBrw && mineBrw.id) || cur;
    let placed = false;
    let lastW = 0;
    /* 两档特殊项 + 真渠道，统一成 {id, kind, name, dot, short, st, row}：
       右栏只按 kind 决定「详情从哪儿取」，不用写两套渲染。
       外部厂商属于另一个「执行厂商」，不混进这份 ComfyUI 清单。 */
    const entriesOf = () => {
      const rows = channelRows();
      const defRow = rows.find(c => c.is_default) || null;
      const defSt = defRow ? stateOf(defRow) : null;
      const anySt = stateOf({ health: chState.any });
      const busy = chState.any
        ? (Number(chState.any.queue) || 0) + (Number(chState.any.local) || 0) : 0;
      const out = [
        { id: '', kind: 'follow', name: '跟随全局', dot: (defSt && defSt.cls) || '',
          short: chState.defaultName || '全局默认', st: defSt, row: defRow },
        { id: 'any', kind: 'any', name: '随机可用', dot: anySt.cls,
          short: chState.any
            ? (chState.any.online ? (busy ? '排队 ' + busy : '闲置') : '离线') : '',
          st: anySt, row: null }
      ];
      /* 闲置的排前面：点开就是为了挑一台不排队的，让它在第一屏。
         同档按队列短的在前，离线沉底（仍可选——云实例可能刚在启动）。 */
      rows.slice().sort((a, b) => {
        const ra = stateOf(a), rb = stateOf(b);
        if (ra.rank !== rb.rank) return ra.rank - rb.rank;
        return ((a.health && a.health.queue) || 0) - ((b.health && b.health.queue) || 0);
      }).forEach(c => {
        const st = stateOf(c);
        const cnt = Number(c.node_count) || 0;
        /* 全失效的渠道仍可点开看原因，但「用」按钮置灰：后端 expand() 会回落本机，
           选中后任务静默跑在另一台机器上，界面上没有任何迹象。 */
        const dead = Array.isArray(c.live_nodes) && c.live_nodes.length === 0;
        out.push({ id: c.id, kind: 'ch', name: c.name, dot: st.cls, st, row: c, dead,
          short: dead ? '已停用' : (cnt ? cnt + ' 台' : '') });
      });
      return out;
    };

    /* 端点配置收进胶囊悬停：两栏退休后，地址 / 并发 / 要不要 Token 只剩这一个
       落脚点（2026-11-28 用户：「明确 comfyui 配置」——云端那台连的哪个域名，
       光看渠道名分不出来）。每台最多摆 3 条，再多要悬停整条渠道不现实。 */
    const epHint = (e) => {
      const name = String(e.name || '');
      /* 「随机可用」不属于任何一家渠道，它的清单在后端 any 汇总的 `available` 里
         （2026-11-28 用户：「会在这几台里挑」要看得出来）；其余档读这家自己的节点。 */
      const live = (e.id === 'any')
        ? ((chState.any && Array.isArray(chState.any.available)) ? chState.any.available : [])
        : ((e.row && Array.isArray(e.row.live_nodes)) ? e.row.live_nodes : []);
      if (!live.length) return name;
      return name + ' · ' + live.slice(0, 3).map(it => {
        const url = String(it.url || '').replace(/^https?:\/\//, '');
        const bits = url ? [url] : [];
        if (Number(it.concurrency) > 0) bits.push('并发 ' + it.concurrency);
        if (it.has_token === true) bits.push('需 Token');
        else if (it.has_token === false) bits.push('免 Token');
        return bits.join(' ');
      }).join(' · ');
    };

    /* 外部 API 厂商：没有 ComfyUI 节点，所以没有色点与台数。
       用户自己接的那家（A2A Fans）就在这儿，不再从清单里消失。
       这一档是**单列**（见 `mixHtml`）：模型与渠道同一层，所以这里只带
       「这家是谁、点它的模型该报哪家的名」两件事，详情不再另开一栏。 */
    const extEntries = () => extRows().map(c => ({
      id: c.id, kind: 'ext', name: c.name, row: c,
      mine: !!(mine && mine.id === c.id),
    }));

    /* 浏览器渠道：执行端是「账号」，不是机器。可用的排前面（打开弹层问的就是
       「豆包怎么不在这一档 / 现在能不能跑」）。 */
    const browserEntries = () => (chState.browsers || []).map(c => ({
      id: c.id, kind: 'brw', name: c.name, row: c,
      mine: !!(mineBrw && mineBrw.id === c.id),
    })).sort((a, b) => (b.row.status && b.row.status.connected ? 1 : 0)
      - (a.row.status && a.row.status.connected ? 1 : 0));

    /* 外部 API / 本机浏览器：**厂商胶囊 + 双列模型卡**（2026-12-11 用户给了一份参考
       设计：卡片里一次看清「哪个模型 · 哪一家 · 能不能用 · 多少钱」，顶部按厂商收窄）。
       上一版是「一家一组、组内一行一个模型」：只有名字和档位，一家 23 个模型摊开
       一屏，挑的时候还得上下翻，而「渠道和模型放在一起」要的是同一层就能比。
       现在一张卡 = 一个模型：图标 + 名字 + 厂商/状态 + 价格与能力标签，点卡即换模型。 */
    /* 网格默认露几行：按容器上限**量**出来，不写死条数。
       卡片高度随内容变（视频卡一行说明 ≈92，图片卡两行 ≈141），写死 8 条时
       矮卡只占 3 行、高卡溢出半行 —— 半张卡被脚下那行注压住，看着像坏了。 */
    const previewRows = (box, cards) => {
      if (!cards.length) return 0;
      const gap = parseFloat(getComputedStyle(box).columnGap) || 6;
      const cap = box.clientHeight;                       /* 内容超上限时 = 上限 */
      const rowH = cards[0].getBoundingClientRect().height || 1;
      const rows = Math.max(1, Math.floor((cap + gap) / (rowH + gap)));
      return Math.min(cards.length, rows * 2);            /* 两列 */
    };
    /* 本地模板清单：目录里 provider=comfy-local、产物类型与这个节点对得上的条目。
       不按厂商/型号写死：换模板、加模板只改目录，这里不动。
       kind 是契约枚举（后端 ops/kind 那一层），所以按它筛不是「按名字猜」。 */
    const KIND_OF = { image: ['image'], video: ['video-h3', 'video-generic'], audio: ['audio'] };
    const localRows = () => {
      let rows = [];
      try {
        rows = (window.__cmm && window.__cmm.catalog) ? (window.__cmm.catalog() || []) : [];
      } catch (e) { rows = []; }
      const want = KIND_OF[nodeKind] || [];
      return rows.filter(m => m && String(m.provider || '') === 'comfy-local'
        && want.indexOf(String(m.kind || '')) >= 0);
    };
    /* 节点此刻用的本地模板（目录 id）。图片节点存的是画布工具的短 key
       （`imageModel`），视频/语音存的是模板工作流：三条路都折回目录 id，
       卡片只认这一个值，不各自猜字段。 */
    const curLocalId = () => {
      try {
        const cm = String((n.customModel && n.customModel.id) || '');
        if (cm) return cm;
        if (n.type === 'image') {
          const key = String(n.imageModel || '');
          if (!key) return '';
          const hit = ndImageModels().find(m => String(m.key) === key);
          const cid = (hit && String(hit.catalogId || '')) || '';
          if (cid) return cid;
          /* 清单还没到 / 这版目录没有它：用 workflow 反查，仍是同一条折回 */
          const wf = String((hit && hit.workflow) || n.workflow || '');
          if (!wf) return '';
          const row = (localRows() || []).find(m => String(m.workflow || '') === wf);
          return row ? String(row.id) : key;
        }
        const wf = String(n.workflow || '');
        if (!wf) return '';
        const row = (localRows() || []).find(m => String(m.workflow || '') === wf);
        return row ? String(row.id) : wf;
      } catch (e) { return ''; }
    };
    let cardVendor = '';      /* '' = 全部厂商；否则是某一家的 entry.id */
    let cardQ = '';           /* 搜索词：只做本地过滤，不发请求、不重画 */
    /* 默认全摊（2026-12-11 用户：「默认不要收缩，要显示所有」）。
       以前默认只露按容器量出来的两三行，12 个模板里 6 个藏在「展开剩下 N 个」
       后面 —— 用户要找的那条经常正好被折掉，还得先点开一次。现在全在，
       网格自己滚；真的溢出时才给一颗「收起 ▴」当退路。 */
    let cardOpen = true;

    /* 图标：名字首字 + 按名字取一个固定色相。不引外部 logo（离线可跑、不加依赖），
       同一个名字永远同色，扫一眼能认出「这是哪一行」。 */
    const hueOf = (s) => {
      const t = String(s || '?');
      let h = 0;
      for (let i = 0; i < t.length; i += 1) h = (h * 31 + t.charCodeAt(i)) % 360;
      return h;
    };
    /* 价格文案的唯一 JS 实现在 model-picker（同一份 cost_estimate 口径），这里转调，
       不在 dock 里再抄一份「按秒 ×5 / 取最低档」的算法。 */
    const priceOf = (m) => {
      try {
        return (window.ModelPicker && window.ModelPicker.priceTag)
          ? String(window.ModelPicker.priceTag(m) || '') : '';
      } catch (err) { return ''; }
    };
    const windowTag = (cw) => {
      const n = Number(cw) || 0;
      if (!n) return '';
      if (n >= 1048576) return '窗口 ' + Math.round(n / 104857.6) / 10 + 'M';
      return '窗口 ' + Math.round(n / 1024) + 'K';
    };
    /* 来源文案的唯一出口在 `canvas-model-menu.js::sourceText`（内置 / 已接入 /
       插件应用 / 云端 …）。这里只做转调；菜单还没加载时按目录字段兜一层，
       但仍用同一套词，不在 dock 里长出第二种叫法。 */
    const srcLabel = (m) => {
      try {
        if (window.__cmm && window.__cmm.srcText) {
          return String(window.__cmm.srcText(m) || '');
        }
      } catch (e) { /* 落到下面按字段兜底 */ }
      const sk = String((m || {}).source_kind || '');
      if (sk === 'builtin') return '内置';
      if (sk === 'imported') return '已接入';
      return '';
    };
    /* 卡片底部那排标签：动作（文生图 / 图生图 …）/ 价格 / 上下文窗口 ——
       全部读模型自己声明的东西，没有就不摆。宁可少一个标签，也不编一句「描述」。
       动作译名来自 `/vocab` 的 ops（后端 `ops.py` 唯一词表）。 */
    const cardTags = (m) => {
      const out = [];
      (m.ops || []).forEach(op => {
        const label = (chState.ops || {})[op];
        if (label && out.indexOf(label) < 0) out.push(label);
      });
      if (!out.length) {
        const cap = CAP_NAME[String(m.capability || '')] || '';
        if (cap) out.push(cap);
      }
      const price = priceOf(m);
      if (price && out.indexOf(price) < 0) out.push(price);
      const w = windowTag(m.context_window);
      if (w) out.push(w);
      return out.slice(0, 3);
    };
    const cardHay = (m, vendorName, tags) => [m.label, m.id, vendorName,
      m.description, m.credit_hint, tags.join(' ')].join(' ').toLowerCase();

    /* 一张卡 = 一个能跑的模型。`mineId` 是「这个节点此刻用的那个模型 id」：
       外部/浏览器档从 `customModel` 来，ComfyUI 档从 `imageModel` / `workflow` 反查，
       两边都只传一个 id 进来 —— 卡片自己不去猜「这一档的当前值存在哪个字段」。 */
    const cardHtml = (m, ent, tag, stText, mineId) => {
      const on = !!mineId && String(mineId) === String(m.id);
      const vendorName = String(ent.name || '');
      const tags = cardTags(m);
      const note = String(m.description || m.credit_hint || '');
      const rawLabel = String(m.label || m.id || '');
      const label = ndShowName(rawLabel);
      const proOn = !!(window.TingyinUI2 && window.TingyinUI2.proMode && window.TingyinUI2.proMode());
      /* 这张卡是谁给的：内置（随安装包分发）/ 已接入（用户自己导入）/ 插件应用。
         文案走 `__cmm.srcText` 那一份映射，不在这里再写一套「内置/自建」，
         否则同一个模板在应用库叫法一个样、在画布卡片上又是另一个样。
         内置的模板是「删不掉的基线」，混在自建里挑模板时这条差别最要紧。
         只标本地这一档：外部 / 浏览器档整栏都是同一类，再挂一颗「外部 API」
         只是每张卡重复一遍标签栏。 */
      const src = tag === 'loc' ? srcLabel(m) : '';
      return '<button type="button" class="ndch-card' + (on ? ' on' : '') + '"'
        + ' data-extmodel="' + esc(m.id) + '"'
        + ' data-extname="' + esc(vendorName) + '" data-extkind="' + tag + '"'
        + ' data-vid="' + esc(ent.id) + '"'
        + ' data-hay="' + esc(cardHay(m, vendorName, tags) + ' ' + src) + '"'
        + ' data-u2-id="' + esc(m.id || '') + '"'
        + ' title="' + esc(on ? '这个节点正在用它'
          : '换成「' + label + '」· ' + vendorName) + '">'
        + '<span class="ndch-cv" style="--h:' + hueOf(label) + '">'
        + esc(label.slice(0, 1).toUpperCase()) + '</span>'
        + '<span class="ndch-cb">'
        + '<span class="ndch-cb-h"><b>' + esc(label) + '</b>'
        + (on ? '<i class="ndch-on">使用中</i>' : '')
        + (src ? '<i class="ndch-src' + (m.source_kind === 'builtin' ? ' builtin' : '')
          + '">' + esc(src) + '</i>' : '') + '</span>'
        + '<em>' + esc(vendorName) + (stText ? ' · ' + esc(stText) : '') + '</em>'
        + (proOn && rawLabel && rawLabel !== label
          ? '<span class="ndch-cd ndch-orig" title="专业模式显示：模型目录原名">原名 ' + esc(rawLabel) + '</span>' : '')
        + (note ? '<span class="ndch-cd">' + esc(note) + '</span>' : '')
        + (tags.length ? '<span class="ndch-ct">'
          + tags.map(t => '<i>' + esc(t) + '</i>').join('') + '</span>' : '')
        + '</span></button>';
    };

    /* 网格外壳：搜索 / 胶囊 / 卡片 / 脚下注 / 展开。三档共用这一份结构，
       调用方只拼「胶囊里写什么、卡里写什么」—— 上一版外部档与 ComfyUI 档各写一套
       外壳，两边的搜索与折叠行为立刻分叉（12-11 用户要求统一在一起选）。 */
    const cardsShell = (opt) => (opt.top || '') + '<label class="ndch-search">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">'
      + '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>'
      + '<input type="text" data-card-q placeholder="搜索模型"'
      + ' autocomplete="off" spellcheck="false"></label>'
      + '<div class="ndch-vchips">' + opt.chips + '</div>'
      + '<div class="ndch-cards">' + opt.cards
      + (opt.none ? '<div class="ndch-card ndch-card-none">' + opt.none + '</div>' : '')
      + '<div class="ndch-card ndch-card-none" data-card-nomatch hidden>'
      + '<b>没有匹配的模型</b><span>换个关键词试试</span></div>'
      + '</div>'
      + (opt.after || '')
      + '<div class="ndch-cards-foot"><span data-card-note></span>'
      + '<button type="button" class="ndch-more" data-card-more hidden></button></div>'
      + (opt.manage || '');

    /* 一家「按模型出片」的厂商登记了哪些模型：外部 API 与浏览器渠道共用这一份，
       区别只在卡上那行状态（已配置 / 没配 Key / 账号在不在线）。 */
    const mixHtml = (list, tag) => {
      if (!list.length) {
        return '<div class="ndch-empty">' + (tag === 'brw'
          ? '<b>还没有浏览器渠道</b><em>去「设置 → 本机浏览器」看看</em>'
          : '<b>还没有接入外部 API</b><em>去「模型接入」加一家</em>') + '</div>';
      }
      const groups = list.map(entry => {
        /* `entry` 是 `extEntries()` / `browserEntries()` 的那一层（多了 mine / name），
           模型清单与配置状态在它包着的原始行上。 */
        const p = entry.row || entry;
        const models = Array.isArray(p.models) ? p.models : [];
        const okModels = models.filter(fitsNode);
        const mineGrp = !!entry.mine;
        const brwSt = tag === 'brw' ? browserText(p) : null;
        const stText = tag === 'brw' ? brwSt.text
          : (p.configured
            ? (models.length ? '已配置' : '已配置 · 还没登记模型')
            : '还没配 Key');
        const warn = tag === 'brw' ? brwSt.ok === false : !p.configured;
        const cnt = Number(p.model_count) || models.length;
        const name = String(entry.name || p.name || '');
        const rest = Math.max(0, cnt - okModels.length);
        return {
          mineGrp, okCount: okModels.length, cnt, warn,
          id: String(entry.id || ''), name,
          /* 状态只在「有事」时才上卡片（没配 Key / 账号没连）：正常那一档
             由胶囊上的绿点表示，卡片上再写一遍「已配置」只是噪音。 */
          cards: okModels.map(m => cardHtml(m, entry, tag, warn ? stText : '',
            (entry.mine && n.customModel && String(n.customModel.id)) || '')).join(''),
          /* 胶囊上那句话：收窄到某一家时，告诉你这一家有几个能用、几个收着不摆 */
          note: okModels.length
            ? (rest ? '这家 ' + cnt + ' 个 · 另有 ' + rest + ' 个不能用于' + kindWord
              : '这家 ' + cnt + ' 个都能用于' + kindWord)
            : '这家 ' + (cnt ? cnt + ' 个都不是' + kindWord + '模型' : '还没登记模型'),
          manage: tag === 'brw' ? String(p.manage_url || '') : '',
        };
      });
      /* 当前用的那家排最前（打开弹层就是为了看它或换它），其次是有可用模型的，
         其余沉底 —— 一家都没有可用模型时也不隐藏：那是「缺密钥 / 没登记」的线索。 */
      groups.sort((a, b) => (b.mineGrp - a.mineGrp) || ((b.okCount > 0) - (a.okCount > 0)));
      const usable = groups.reduce((a, g) => a + g.okCount, 0);
      const all = groups.reduce((a, g) => a + g.cnt, 0);
      const chips = '<button type="button" class="ndch-vchip on" data-card-vendor=""'
        + ' data-note="共 ' + all + ' 个模型 · ' + usable + ' 个能用于' + esc(kindWord) + '">'
        + '全部厂商<em>' + usable + '</em></button>'
        + groups.map(g => '<button type="button" class="ndch-vchip"'
          + ' data-card-vendor="' + esc(g.id) + '"'
          + ' data-note="' + esc(g.note) + '"'
          + (g.mineGrp ? ' data-mine="1"' : '') + '>'
          + '<i class="ndch-vdot' + (g.warn ? ' warn' : '') + '"></i>'
          + esc(g.name) + '<em>' + g.okCount + '</em></button>').join('');
      const manage = groups.filter(g => g.manage).map(g => '<a class="ndch-manage" href="'
        + esc(g.manage) + '" target="_blank" rel="noopener">开窗口 / 换号 · 管理账号</a>').join('');
      return cardsShell({
        chips: chips,
        cards: groups.map(g => g.cards).join(''),
        none: usable ? '' : '<b>没有能用于'
          + esc(kindWord) + '的模型</b><span>'
          + esc(all ? '这几家一共 ' + all + ' 个模型，都不是' + kindWord + '模型'
            : '这几家还没登记模型') + '</span>',
        manage: manage,
      });
    };

    /* ComfyUI 档：**同一种卡片网格**，只是「胶囊」是执行端、「卡」是本地模板。
       2026-12-11 用户：「comfyui 也需要有胶囊效果，具体的模型的单独选择就不要了，
       统一在一起选择，选择完显示渠道和具体模型就行」。上一版这一档是左右两栏
       （左列渠道、右列那台机器的节点清单 + 底部一颗「用这家」），模型还得回参数条
       再选一次 —— 同一件事拆成两个地方。现在点一张卡就把「渠道 + 模板」一起定下来。 */
    const localMix = () => {
      const curId = curLocalId();
      /* 当前这张永远排第一：默认全摊后仍然有意义 —— 12 张卡里第一眼要看到
         「现在跑的是什么」，不必顺着目录顺序找那一行绿标（展开与否都置顶；
         2026-12-11 用户：「多图编辑怎么没有了」就是从这条来的）。 */
      const rows = localRows().slice().sort(function (a, b) {
        return (String(b.id) === curId ? 1 : 0) - (String(a.id) === curId ? 1 : 0);
      });
      const mineId = vendorOf(n) === 'comfyui' ? curId : '';
      /* 胶囊 = 执行端（跟随全局 / 随机可用 / 某台机器）：它决定「在哪跑」，
         不决定「跑什么」，所以切换胶囊不过滤卡片，只记下点卡时要钉的渠道。 */
      const list = entriesOf();
      const cnt = rows.length;
      /* 内置 / 自建各几个：卡片上每张都有来源小标，胶囊脚下再报一次总数 ——
         「哪些是内置的」不用一张张看（2026-12-11 用户问的就是这个）。 */
      const nBuiltin = rows.filter(m => String(m.source_kind || '') === 'builtin').length;
      const srcNote = nBuiltin ? ' · 内置 ' + nBuiltin + ' / 自建 ' + (cnt - nBuiltin) : '';
      const chips = list.map(e => '<button type="button" class="ndch-vchip'
          + (e.id === selId ? ' on' : '') + '"'
          + ' data-card-vendor="' + esc(e.id) + '"'
          + ' data-note="' + esc(cnt + ' 个本地模板' + srcNote + ' · 执行端：' + e.name
            + (e.st && e.st.txt ? ' · ' + e.st.txt : '')) + '"'
          + ' title="' + esc(epHint(e)) + '"'
          + ' data-chip="ch">'
          + (e.dot ? '<i class="ndch-vdot' + (e.dead || (e.st && e.st.ok === false) ? ' warn' : '')
            + '"></i>' : '')
          + esc(e.name) + (e.short ? '<em>' + esc(e.short) + '</em>' : '') + '</button>').join('')
        /* 渠道表没读回来时给一颗说明，不然胶囊只剩「跟随全局」像坏了 */
        + (channelRows().length ? '' : '<button type="button" class="ndch-vchip" disabled>'
          + (chState.failed ? '渠道读取失败' : (chState.loading ? '正在读取渠道…' : '没有可用的执行端'))
          + '</button>');
      /* ---- UI2：意图路由 / 小白推荐 / 不兼容折叠 / 专业模式 ---- */
      const u2 = window.TingyinUI2 || null;
      let intent = null;
      try { intent = (u2 && u2.intentOf) ? u2.intentOf(liveNode(n) || n) : null; } catch (e) { intent = null; }
      const compatOf = (m) => {
        try { return !intent || !u2 || !u2.modelCompat ? true : !!u2.modelCompat(m, intent); }
        catch (e) { return true; }
      };
      const okAll = rows.filter(compatOf);
      /* 兜底：模式分类太粗把整屏模板都判成不兼容时，不空着网格 —— 全部按可用摆，
         顶部任务模式条仍在，用户能自己看见当前模式并锁定/恢复 */
      const okRows = okAll.length || !rows.length ? okAll : rows;
      const badRows = okRows === rows ? [] : rows.filter(m => !compatOf(m));
      const cardOf = (m) => cardHtml(m, { id: '', name: String(m.provider_label || 'ComfyUI') }, 'loc', '', mineId);
      /* 小白推荐区：优先当前模式对得上的模板，不足 3 个用兼容列表补齐；
         可选模板太少（≤3）时不摆，免得和下面的网格重复。 */
      let recRows = [];
      if (intent && okRows.length > 3) {
        okRows.forEach(m => {
          const meta = (u2 && u2.asset) ? u2.asset(m.id) : null;
          if (meta && meta.mode === intent.mode) recRows.push(m);
        });
        if (recRows.length < 2) okRows.forEach(m => { if (recRows.indexOf(m) < 0) recRows.push(m); });
        recRows = recRows.slice(0, 3);
      }
      const recHtml = recRows.length
        ? '<div class="ndch-u2rec" data-u2-rec><span class="ndch-u2rec-t">小白推荐'
          + '<em>按当前模式与素材挑的，先看这三张</em></span>'
          + recRows.map(cardOf).join('') + '</div>'
        : '';
      const barHtml = intent
        ? '<div class="ndch-u2bar' + (intent.locked ? ' locked' : '') + '" data-u2-bar>'
          + '<span class="ndch-u2bar-t"><b>任务模式 · ' + esc(intent.label) + '</b>'
          + (intent.locked
            ? '<i>已锁定（素材变化不再自动切换）</i>'
            : '<i>自动识别 · ' + esc(intent.reason) + '</i>') + '</span>'
          + '<button type="button" class="ndch-u2btn' + (intent.locked ? ' on' : '') + '" data-u2-lock="'
          + (intent.locked ? '0' : '1') + '" title="'
          + esc(intent.locked ? '解除锁定，跟随素材自动切换' : '锁定当前模式，增删素材时不被自动改掉')
          + '">' + (intent.locked ? '恢复自动' : '锁定此模式') + '</button>'
          + '<button type="button" class="ndch-u2btn' + ((u2.proMode && u2.proMode()) ? ' on' : '')
          + '" data-u2-pro="1" title="专业模式：显示底层原名等技术指标">专业模式</button>'
          + '</div>'
        : '';
      const badHtml = badRows.length
        ? '<details class="ndch-u2bad" data-u2-bad><summary>不兼容当前模式（' + badRows.length
          + '）· 展开看原因与一键适配</summary>'
          + badRows.map(m => {
            const meta = (u2 && u2.asset) ? u2.asset(m.id) : null;
            const why = (u2 && u2.incompatReason) ? u2.incompatReason(m, intent)
              : ('它用于「' + ((meta && (meta.mode_label || meta.mode)) || '其它模式') + '」');
            return '<div class="ndch-u2bad-row">'
              + '<span class="ndch-u2bad-n"><b>' + esc(ndShowName(m.label || m.id)) + '</b>'
              + '<em>' + esc(why) + '</em></span>'
              + '<button type="button" class="ndch-u2btn" data-u2-adapt="' + esc(m.id)
              + '" title="把任务模式切成这个模型擅长的模式并选中它">一键适配</button></div>';
          }).join('') + '</details>'
        : '';
      const emptyOk = rows.length && !okRows.length
        ? '<div class="ndch-card ndch-card-none"><b>当前模式下没有直接兼容的模板</b>'
          + '<span>下方「不兼容当前模式」里可一键适配</span></div>'
        : '';
      return cardsShell({
        top: barHtml + recHtml,
        chips: chips,
        cards: okRows.map(cardOf).join('') + emptyOk,
        after: badHtml,
        none: rows.length ? '' : '<b>没有能用于' + esc(kindWord) + '的本地模板</b>'
          + '<span>去「AI 应用 / 插件管理」装一套，或在画布上导入工作流</span>',
        manage: '',
      });
    };

    /* 点一张本地卡 = 「换模板 + 钉渠道」一步到位：这正是 2026-12-11 用户要的
       「统一在一起选择，选择完显示渠道和具体模型」。胶囊决定在哪跑，卡决定跑什么，
       两者一起写进节点。 */
    const applyLocal = (mid) => {
      const target = liveNode(n);
      if (!window.__cmm || !window.__cmm.pick) { toast('模型菜单还没就绪，稍后再试', true); return; }
      const ok = window.__cmm.pick(mid, target);
      target.vendor = 'comfyui';
      if (selId) target.channelId = selId; else delete target.channelId;
      /* 换模板可能连带重置画幅（比例/清晰度按新模板族归位）：卡片尺寸跟着重扫 */
      try { if (window.__mf && window.__mf.rescan) window.__mf.rescan(); } catch (e) { }
      scheduleSaveSafe();
      paintParams(target);
      try { if (window.TingyinUI2 && window.TingyinUI2.syncIntent) window.TingyinUI2.syncIntent(target, true); } catch (e) { /* 忽略 */ }
      closeParamPop();
      if (ok === false) return;
      const row = localRows().find(m => String(m.id) === String(mid)) || {};
      /* 渠道名本身已经写着「本机 ComfyUI / 仙宫云」，前面再挂一遍厂商名就成了
         「ComfyUI · 本机 ComfyUI」；这里只报「在哪跑 · 跑什么」。 */
      const rowName = row.short || row.label ? ndShowName(row.short || row.label) : '';
      toast('执行厂商：' + channelLabel(target) + (rowName ? ' · ' + rowName : ''));
    };

    const draw = () => {
      paramPop.dataset.act = 'channel';
      syncMine();
      /* 节点用着某家的模型时，首帧就停在那一档（外部 API / 本机浏览器），
         名单异步回来也能纠正。 */
      if (!picked && mine) { vendorTab = 'external'; selId = mine.id; }
      else if (!picked && mineBrw) { vendorTab = 'browser'; selId = mineBrw.id; }
      const local = vendorTab === 'comfyui';
      /* 三档统一成「胶囊 + 双列卡片」，宽度跟着统一 620：ComfyUI 这一档也从
         「左列渠道 / 右列机器」收成一张网格（12-11 用户：「具体的模型的单独选择就
         不要了，统一在一起选择」）。渠道列表在那颗胶囊里，模型在这张网格里。 */
      paramPop.classList.add('ndch-wide');
      if (local) {
        /* '' = 跟随全局，是合法选中项，不能因为清单里找不到就清成别的 */
        const ents = entriesOf();
        if (!ents.some(x => x.id === selId)) selId = '';
      }
      const body = local ? localMix()
        : mixHtml(vendorTab === 'browser' ? browserEntries() : extEntries(),
          vendorTab === 'browser' ? 'brw' : 'ext');
      paramPop.innerHTML = '<div class="ndch ndch-one">'
        + '<div class="ndch-vendor"><span>执行厂商</span>'
        + '<button data-vendor="comfyui"' + (local ? ' class="on"' : '')
        + '><b>ComfyUI</b><em>跑画布模板</em></button>'
        + '<button data-vendor="external"' + (vendorTab === 'external' ? ' class="on"' : '')
        + '><b>外部 API</b><em>模型自带厂商</em></button>'
        + '<button data-vendor="browser"' + (vendorTab === 'browser' ? ' class="on"' : '')
        + '><b>本机浏览器</b><em>豆包这类</em></button>'
        + '</div>'
        + '<div class="ndch-mix" data-mix="' + (local ? 'local' : 'ext') + '">'
        + body + '</div></div>';
      /* UI2 悬停引导卡挂在 body 上，重画/关闭前先清掉，避免残影 */
      document.querySelectorAll('.ndch-guide').forEach(g => g.remove());
      /* 先显示让 applyCardFilter 能正确量出卡片高度，再按最终真实高度贴回锚点：
         以前在 applyCardFilter 之前调 popFrame，脚下注与「收起 ▴」当时还 hidden，
         过滤后脚下撑开 ~36px 直接向下盖住底栏的选择点（2026-12-19 截图）。 */
      setHidden(paramPop, false);
      const placeChannelPop = (keepX) => {
        const a = (anchorEl && document.contains(anchorEl))
          ? anchorEl
          : (dock.querySelector('.nd-nd[data-act="channel"], .nd-nd[data-act="browser"]') || anchorEl);
        if (!a) return;
        setHidden(paramPop, false);
        const r = a.getBoundingClientRect();
        const topEl = document.querySelector('.h3-top');
        const topBar = topEl ? Math.ceil(topEl.getBoundingClientRect().bottom) : 0;
        const gap = 8;
        const topSafe = (topBar > 0 && r.top - topBar - gap * 2 >= 260) ? (topBar + gap) : 8;
        const rawAbove = Math.floor(r.top - topSafe - gap);
        const rawBelow = Math.floor(innerHeight - r.bottom - gap - 8);
        paramPop.style.maxHeight = '';
        const natH = paramPop.offsetHeight;
        const openBelow = (natH <= rawBelow) || (natH > rawAbove && rawBelow > rawAbove);
        const avail = openBelow ? rawBelow : rawAbove;
        /* 按锚点上下真实剩余空间限高，让内部卡片网格自己滚，底边绝不压住锚点按钮 */
        paramPop.style.maxHeight = Math.max(160, Math.min(820, avail)) + 'px';
        const h = paramPop.offsetHeight;
        const w = paramPop.offsetWidth;
        const prevLeft = parseFloat(paramPop.style.left);
        const left = (keepX && Number.isFinite(prevLeft))
          ? clampNum(prevLeft, 8, Math.max(8, innerWidth - w - 8))
          : clampNum(r.left, 8, Math.max(8, innerWidth - w - 8));
        const top = openBelow
          ? Math.min(Math.max(8, innerHeight - h - 8), Math.round(r.bottom + gap))
          : Math.max(topSafe, Math.round(r.top - h - gap));
        paramPop.style.left = Math.round(left) + 'px';
        paramPop.style.top = Math.round(top) + 'px';
      };
      /* 厂商切换只换栏，不落盘：写入落在「点卡」那一下。
         切到 ComfyUI 时把选中项放回节点现在钉的渠道（'' 就是跟随全局）。 */
      paramPop.querySelectorAll('[data-vendor]').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          const v = b.dataset.vendor;
          if (v === vendorTab) return;
          vendorTab = v;
          picked = true;
          /* 胶囊的收窄条件属于「外部 / 浏览器」这一档，换档就作废：
             两档的厂商 id 不通用，留着会让新一档第一屏空白。 */
          cardVendor = '';
          cardQ = '';
          cardOpen = true;
          if (v === 'comfyui') {
            selId = cur;
          } else if (v === 'browser') {
            const list = browserEntries();
            selId = (mineBrw && list.some(x => x.id === mineBrw.id)) ? mineBrw.id
              : (list.length ? list[0].id : '');
          } else {
            const list = extEntries();
            selId = (mine && list.some(x => x.id === mine.id)) ? mine.id
              : (list.length ? list[0].id : '');
          }
          draw();
        };
      });
      /* 网格的本地收窄：搜索只改可见性，胶囊（外部档=厂商）也只改可见性，
         **不重画** —— 重画会把输入框清空、焦点丢掉，用户正在打的那个字就没了。
         折叠也在这里算：过滤后只剩几条时不该还摆一颗「展开剩下 N 个」。 */
      /* `data-mix` 挂在 `.ndch-mix` 上（paramPop 是所有弹层共用的那个容器），
         读 paramPop.dataset.mix 永远是 undefined —— 那样本地档会被当成外部档，
         点一下胶囊就把 12 张卡全按厂商 id 过滤成 0 张（探针踩过）。 */
      const isLocalMix = () => {
        const mixEl = paramPop.querySelector('.ndch-mix');
        return !!mixEl && mixEl.dataset.mix === 'local';
      };
      const applyCardFilter = () => {
        const box = paramPop.querySelector('.ndch-cards');
        if (!box) return;
        /* 折叠态要把网格上限收回来（`is-folded` 的 CSS）：全摊档的 640 让
           `previewRows` 量出六行，「收起」就只藏掉最后两张，等于没收起。 */
        box.classList.toggle('is-folded', !cardOpen);
        /* UI2 推荐区是独立一栏，搜索时跟着收掉，不干扰过滤结果 */
        const recBox = paramPop.querySelector('[data-u2-rec]');
        if (recBox) recBox.hidden = !!cardQ;
        /* ComfyUI 档的胶囊是执行端，不是模型分组：它不参与筛卡，
           只决定「点下一张卡时钉哪条渠道」。 */
        const byVendor = !isLocalMix();
        const cards = box.querySelectorAll('.ndch-card[data-vid]');
        const hit = [];
        cards.forEach(c => {
          const ok = (!byVendor || !cardVendor || c.dataset.vid === cardVendor)
            && (!cardQ || String(c.dataset.hay || '').indexOf(cardQ) >= 0);
          if (!ok) { c.hidden = true; return; }
          hit.push(c);
        });
        const seen = hit.length;
        if (cardOpen) {
          hit.forEach(c => { c.hidden = false; });
        } else if (seen) {
          /* 先全摊开量一次（此时 clientHeight 就是上限或全部内容），再按整行收。
             弹层还没上屏（display:none）时量不到高度 —— 先全摊开，等下一次过滤再说。 */
          hit.forEach(c => { c.hidden = false; });
          if (box.clientHeight) {
            let shown = previewRows(box, hit);
            hit.forEach((c, i) => { c.hidden = i >= shown; });
            /* 同行里有更高的卡（标题折两行）时再收一行，别让最后一行只剩半张 */
            while (shown > 2 && box.scrollHeight > box.clientHeight + 1) {
              shown -= 2;
              hit.forEach((c, i) => { c.hidden = i >= shown; });
            }
            if (!shown) hit.forEach(c => { c.hidden = false; });
          }
        }
        const more = paramPop.querySelector('[data-card-more]');
        if (more) {
          const rest = Math.max(0, seen - hit.filter(c => !c.hidden).length);
          /* 摊开时给一颗「收起」当退路（要让开画布 / 只想看前几张），真有折叠
             意义才摆：≤3 张时收起也收不出东西。收起后按量出来的行数折叠。 */
          const foldable = seen > 3;
          more.hidden = cardOpen ? !foldable : !rest;
          more.textContent = cardOpen ? '收起 ▴' : '展开剩下 ' + rest + ' 个 ▾';
        }
        const nomatch = paramPop.querySelector('[data-card-nomatch]');
        if (nomatch) nomatch.hidden = !!(seen || !cards.length);
        const note = paramPop.querySelector('[data-card-note]');
        if (note) {
          const chip = paramPop.querySelector('[data-card-vendor].on');
          const base = (chip && chip.dataset.note) || '';
          note.textContent = (cardQ ? '匹配 ' + seen + ' 个 · ' : '') + base;
        }
      };
      paramPop.querySelectorAll('[data-card-vendor]').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          const id = b.dataset.cardVendor || '';
          paramPop.querySelectorAll('[data-card-vendor]').forEach(x => {
            x.classList.toggle('on', x === b);
          });
          /* 收窄只改可见性：不把全摊状态打回折叠 —— 用户刚收起才该是收起的。
             本地档：胶囊只记「待会儿点卡钉哪条渠道」，卡片本身不变 */
          if (isLocalMix()) selId = id;
          else cardVendor = id;
          applyCardFilter();
          placeChannelPop(true);
        };
      });
      const cardInput = paramPop.querySelector('[data-card-q]');
      if (cardInput) {
        cardInput.oninput = () => {
          cardQ = String(cardInput.value || '').trim().toLowerCase();
          applyCardFilter();
          placeChannelPop(true);
        };
      }
      const cardMore = paramPop.querySelector('[data-card-more]');
      if (cardMore) {
        cardMore.onclick = e => {
          e.stopPropagation();
          cardOpen = !cardOpen;
          applyCardFilter();
          placeChannelPop(true);
        };
      }
      applyCardFilter();
      const badDetails = paramPop.querySelector('[data-u2-bad]');
      if (badDetails) {
        badDetails.addEventListener('toggle', () => placeChannelPop(true));
      }
      if (!placed || lastW !== paramPop.offsetWidth) {
        placeChannelPop(false);
        placed = true;
        lastW = paramPop.offsetWidth;
      } else {
        placeChannelPop(true);
      }
      /* 一张卡 = 一个模型：点卡就生效（本地档连渠道一起钉）。
         卡上写着是哪一家 / 哪一档（`data-extname` / `data-extkind`），
         不再需要「先选左边、再选右边」两步。 */
      paramPop.querySelectorAll('[data-extmodel]').forEach(b => {
        if (b.disabled) return;
        b.onclick = e => {
          e.stopPropagation();
          const tag = b.dataset.extkind;
          if (tag === 'loc') { applyLocal(b.dataset.extmodel); return; }
          let name = b.dataset.extname || '';
          let kind = tag === 'brw' ? 'browser' : 'external';
          if (!name) {
            /* 兜底：卡上没写名字时按当前选中那一家报——外部档的 selId 就是厂商 id */
            const ent = (vendorTab === 'browser' ? browserEntries() : extEntries())
              .find(x => x.id === selId);
            name = ent ? ent.name : '';
            kind = ent && ent.kind === 'brw' ? 'browser' : 'external';
          }
          applyModel(b.dataset.extmodel, name, kind);
        };
      });
      /* UI2：任务模式锁定 / 专业模式 / 不兼容一键适配 / 悬停小白引导卡 */
      paramPop.querySelectorAll('[data-u2-lock]').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          const u2 = window.TingyinUI2;
          if (!u2) return;
          const live = liveNode(n) || n;
          const cur = u2.intentOf(live);
          const next = b.dataset.u2Lock === '1' ? cur.auto : '';
          u2.setIntentLock(live, next);
          toast(next ? '已锁定任务模式：' + u2.labelOf(next) : '已恢复自动模式（按素材自动切换）');
          draw();
        };
      });
      paramPop.querySelectorAll('[data-u2-pro]').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          const u2 = window.TingyinUI2;
          if (u2 && u2.setProMode) { u2.setProMode(!u2.proMode()); draw(); }
        };
      });
      paramPop.querySelectorAll('[data-u2-adapt]').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          const u2 = window.TingyinUI2;
          const id = b.dataset.u2Adapt || '';
          const meta = (u2 && u2.asset) ? u2.asset(id) : null;
          const live = liveNode(n) || n;
          if (u2 && u2.setIntentLock && meta && meta.mode) {
            u2.setIntentLock(live, meta.mode);
            toast('已适配为「' + (meta.mode_label || meta.mode) + '」并选中该模型');
          }
          applyLocal(id);
        };
      });
      const killGuide = () => { document.querySelectorAll('.ndch-guide').forEach(g => g.remove()); };
      const showGuide = (card) => {
        killGuide();
        const u2 = window.TingyinUI2 || null;
        const id = card.dataset.u2Id || '';
        const m = localRows().find(x => String(x.id) === id);
        if (!u2 || !m) return;
        const meta = u2.asset ? u2.asset(id) : null;
        const shown = u2.displayName ? u2.displayName(m) : ndShowName(m.label || m.id);
        const acc = (window.__cmm && window.__cmm.accepts) ? (window.__cmm.accepts(m) || []) : [];
        const need = (window.__cmm && window.__cmm.needsRef && window.__cmm.needsRef(m))
          ? '必须带参考素材'
          : (acc.length ? '可不带素材（也能带 ' + acc.map(r => r.kind === 'image' ? '图片' : r.kind === 'video' ? '视频' : '音频').join(' / ') + '）' : '纯文本');
        const tags = (m.tags || []).slice(0, 4).map(t => '#' + t).join(' ');
        const one = (meta && meta.short_desc) || m.description || '';
        const g = document.createElement('div');
        g.className = 'ndch-guide';
        g.innerHTML = '<b>' + esc(shown) + '</b>'
          + (meta && meta.mode_label ? '<i class="ndch-guide-mode">' + esc(meta.mode_label) + '</i>' : '')
          + (one ? '<p>' + esc(one) + '</p>' : '')
          + '<dl><dt>素材要求</dt><dd>' + esc(need) + '</dd>'
          + (tags ? '<dt>擅长</dt><dd>' + esc(tags) + '</dd>' : '')
          + '<dt>底层原名</dt><dd>' + esc(String(m.label || m.id || '')) + '</dd></dl>';
        document.body.appendChild(g);
        const r = card.getBoundingClientRect();
        const gw = 236;
        const left = r.right + 8 + gw <= window.innerWidth ? r.right + 8 : Math.max(8, r.left - gw - 8);
        g.style.left = Math.round(left) + 'px';
        g.style.top = Math.round(Math.max(8, Math.min(r.top, window.innerHeight - 210))) + 'px';
      };
      paramPop.querySelectorAll('.ndch-card[data-u2-id]').forEach(card => {
        card.addEventListener('mouseenter', () => showGuide(card));
        card.addEventListener('mouseleave', killGuide);
        card.addEventListener('click', killGuide);
      });
      const retry = paramPop.querySelector('[data-retry]');
      if (retry) retry.onclick = e => { e.stopPropagation(); kick(); };
    };
    /* 每开一次都重探一轮（服务端 5 秒缓存兜底）：队列是实时量，缓存久了没意义。
       回调登记在 waiters 上——回来时弹层还开着（没被别的 pill 顶掉）就重画。 */
    const kick = () => {
      chState.waiters.push(() => {
        if (!paramPop.hidden && paramPop.dataset.act === 'channel') draw();
      });
      channelRefresh();
    };
    draw();      /* 先拿缓存画一版，不闪空 */
    kick();
  }

  /* ---------- 一次多张的候选组（豆包固定出 4 张） ----------
     以前一次生成 4 张只把最后一张画在卡片上，另外 3 张要翻「版本」才看得到，
     用户以为「只出了一张」。这里把**这一批**全部摊在提示词框下面：点一张设为
     主图，其余自动收进版本池；点「收起」也保留全部版本。
     判据只看数据：同一 ts 的 gen 版本 > 1 张 = 一次多张；处理过的批次记在
     节点的 candDismissedTs 上，存盘后重开不再弹。 */
  function latestBatch(n) {
    const h = window.__h3;
    if (!h || typeof h.imageVersions !== 'function') return null;
    let vers = [];
    try { vers = h.imageVersions(n) || []; } catch (e) { return null; }
    const gen = vers.filter(v => Number(v.ts) > 0 && String(v.origin || '') === 'gen');
    if (gen.length < 2) return null;
    const ts = gen.reduce((m, v) => Math.max(m, Number(v.ts) || 0), 0);
    const items = gen.filter(v => Number(v.ts) === ts);
    return items.length > 1 ? { ts, items } : null;
  }

  function paintCandidates(n) {
    const box = dock.querySelector('.nd-cands');
    if (!box) return;
    if (!n || isAssetCard(n) || n.type !== 'image' || isToolNode(n)) {
      setHidden(box, true); box.dataset.sig = ''; return;
    }
    const batch = latestBatch(n);
    if (!batch || Number(n.candDismissedTs || 0) === batch.ts) {
      setHidden(box, true); box.dataset.sig = ''; return;
    }
    const fin = (window.__h3.finalImageUrl && window.__h3.finalImageUrl(n)) || '';
    const sig = batch.ts + ':' + batch.items.map(v => v.url).join('|') + ':' + fin;
    if (box.dataset.sig === sig && !box.hidden) return;
    box.dataset.sig = sig;
    box.innerHTML = '<div class="nd-cands-head"><b>本次出图 · ' + batch.items.length + ' 张</b>'
      + '<span class="nd-cands-hint">点一张设为主图，其余自动收进「版本」</span>'
      + '<button type="button" data-cand-close="1" title="收起（全部保留在版本里）">收起</button></div>'
      + '<div class="nd-cands-grid">' + batch.items.map((v, i) => {
        const on = v.url === fin;
        return '<button type="button" class="nd-cand' + (on ? ' on' : '') + '"'
          + ' data-cand-url="' + esc(v.url) + '" data-cand-ts="' + batch.ts + '"'
          + ' title="' + esc(on ? '当前主图（点其他张可更换）' : '设为主图') + '">'
          + '<img src="' + esc(thumbUrl(v.url, 320)) + '" alt="" loading="lazy">'
          + '<b>' + (on ? '主图' : 'v' + (i + 1)) + '</b></button>';
      }).join('') + '</div>';
    setHidden(box, false);
  }

  function pickCandidate(n, url, ts) {
    if (!n || !url) return;
    /* 上游 setFinalImage 会 render + 存盘 + toast；这里只补「这一批已处理」，
       下一批（新的 ts）出图时照常自动摊开。 */
    try {
      if (window.__h3 && window.__h3.setFinalImage) window.__h3.setFinalImage(liveNode(n), url);
    } catch (e) { /* 上游钩子缺失时至少把主图写回，别让点击落空 */ }
    const fresh = liveNode(n);
    if (fresh) {
      fresh.finalUrl = url;
      fresh.finalPicked = true;
      fresh.candDismissedTs = Number(ts) || 0;
      paintCandidates(fresh);
      scheduleSaveSafe();
    }
  }

  function closeCandidates(n) {
    const fresh = liveNode(n);
    if (!fresh) return;
    fresh.candDismissedTs = Number((latestBatch(fresh) || {}).ts) || 0;
    paintCandidates(fresh);
    scheduleSaveSafe();
  }

  /* 本次预估：向厂商的报价接口问一次价（免费、不建任务、不预扣）。
     - 只对「接了外部模型」的节点出现：内置模板永远是本机跑，没有价；
     - 拖滑轨会连发很多次「参数变了」，所以前端防抖 500ms + 按「型号+参数」
       缓存 60 秒（后端另有 20 秒缓存），拖动过程只打最后那一次；
     - 问价失败 / 厂商不报价都不算错误：如实写「—」「完成后结算」，绝不拦生成。 */
  const quoteCache = new Map();
  let quoteSeq = 0;
  let quoteTimer = 0;
  function quoteHosts() {
    const out = Array.from(dock.querySelectorAll('[data-quote]'));
    /* paramPop 在这个 IIFE 里是 `const`（在后面才初始化）。首帧重画若抢在它之前，
       直接读会踩 TDZ 抛 ReferenceError —— 兜住即可，弹层这时本来也没开。 */
    try {
      out.push(...Array.from(paramPop.querySelectorAll('[data-quote]')));
    } catch (err) { /* paramPop 还没建，忽略 */ }
    return out;
  }
  function paintQuoteText(text, na, title) {
    quoteHosts().forEach(el => {
      el.hidden = false;
      el.textContent = text;
      el.classList.toggle('is-na', !!na);
      if (title !== undefined) el.title = title;
    });
  }
  function paintQuote(n) {
    const q = (window.__cmm && window.__cmm.quote) ? window.__cmm.quote(n) : null;
    if (!q) {
      quoteHosts().forEach(el => { el.hidden = true; });
      return;
    }
    const key = q.model_id + '|' + JSON.stringify(q.params || {});
    const hit = quoteCache.get(key);
    if (hit && Date.now() - hit.at < 60000) {
      paintQuoteText(hit.text, hit.na, hit.title);
      return;
    }
    paintQuoteText('…', false, '正在向厂商问价（免费接口，不建任务）');
    const seq = ++quoteSeq;
    if (quoteTimer) clearTimeout(quoteTimer);
    quoteTimer = setTimeout(() => {
      fetch('/api/gen/estimate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(q)
      }).then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
        .then(res => {
          if (seq !== quoteSeq) return;
          const est = res.estimate || {};
          const na = !res.available;
          const text = res.text || '—';
          const title = (est.note || res.reason || '') + ' · 不建任务、不扣费';
          if (quoteCache.size > 80) quoteCache.clear();
          quoteCache.set(key, { text, na, title, at: Date.now() });
          paintQuoteText(text, na, title);
        })
        .catch(() => {
          if (seq !== quoteSeq) return;
          paintQuoteText('—', true, '问价失败（不影响生成）');
        });
    }, 500);
  }

  /* 参数卡里那一行：插在卡片最上面（档位都在下面，先看到价再决定怎么调）。 */
  function withQuote(html, grp) {
    /* 按颗点开时要的是「这个档位的下拉」，不是一张带报价的合并卡：报价还挂在底栏
       那颗 `…` 上（同一份 quoteHosts），别把「本次预估」塞进比例/清晰度的选项里
       （2026-12-10 用户：内容也要切分，不要放一起）。 */
    if (grp) return html;
    const sec = '<div class="ndpp-sec"><div class="ndpp-h">本次预估'
      + ' <small>厂商报价 · 免费问价</small></div>'
      + '<div class="ndpp-note" data-quote hidden>—</div></div>';
    const open = '<div class="ndpp-all">';
    return html.indexOf(open) >= 0 ? html.replace(open, open + sec) : sec + html;
  }

  /* --------------------------- 种子（固定 / 随机） ---------------------------
     与基线 11-gen.js 的 pickSeed 同一口径：>0 固定、0 / 空 / 负数随机。
     落点：视频节点写当前段 seg.seed（没建段时写 n.seed），图片 / 语音写 n.seed。
     固定种子解决的就是「满意这一版但想提高画质重跑」——同一颗种子下改清晰度
     再生成，构图/动作更接近原版（分辨率变了仍可能有细微差异）。 */
  function ndSeedSeg(n) {
    if (!n || n.type !== 'minimax') return null;
    const list = Array.isArray(n.segments) ? n.segments.filter(x => x && typeof x === 'object') : [];
    if (!list.length) return null;
    return list.find(s => s.id === n.selectedSegmentId) || list[0];
  }
  function ndSeedOf(n) {
    const seg = ndSeedSeg(n);
    const raw = seg && seg.seed != null && seg.seed !== '' ? seg.seed
      : (n && n.seed != null && n.seed !== '' ? n.seed : 0);
    const v = Number(raw);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  }
  function ndLastSeed(n) {
    const seg = ndSeedSeg(n);
    const raw = seg && seg.lastSeed != null && seg.lastSeed !== '' ? seg.lastSeed : (n && n.lastSeed);
    const v = Number(raw);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  }
  function ndSeedMax(n) {
    let lim = {};
    try { lim = (window.__h3 && window.__h3.limits) ? (window.__h3.limits().seedMax || {}) : {}; } catch (e) { }
    return (n && n.type === 'voice') ? (Number(lim.audio) || 2147483647) : (Number(lim.video) || 4294967295);
  }
  /* 抽一颗新种子时的上限：目录允许 2^53-1，但 16 位数字塞在底栏 pill 里太长，
   * 随机抽值收到 32 位（仍是合法固定种子；手工输入 / 粘贴不受限，夹到 ndSeedMax）。 */
  function ndSeedRollMax(n) {
    return Math.min(ndSeedMax(n), 4294967295);
  }
  function ndSetSeed(n, value) {
    if (!n) return;
    const max = ndSeedMax(n);
    const v = Math.floor(Number(value) || 0);
    const fixed = v > 0 ? Math.min(Math.max(1, v), max) : 0;
    const seg = ndSeedSeg(n);
    if (seg) seg.seed = fixed;
    else n.seed = fixed;
    scheduleSaveSafe();
  }
  function ndSeedPill(n) {
    if (!n || !['minimax', 'voice', 'image'].includes(n.type)) return '';
    if (isAssetCard(n)) return '';
    const fixed = ndSeedOf(n);
    const tip = fixed > 0
      ? '固定种子 ' + fixed + '：再次生成复用这颗种子，只改清晰度/画质时画面更接近原版'
      : '随机种子：每次生成抽新种子（点开可固定，或复用上一版种子）';
    return '<span class="nd-nd nd-seed' + (fixed > 0 ? ' on' : '') + '" data-act="seed" title="'
      + esc(tip) + '">' + (fixed > 0 ? '🎯 ' + fixed : '🎲 随机') + '</span>';
  }
  function ndSeedPopHtml(n) {
    const fixed = ndSeedOf(n);
    const last = ndLastSeed(n);
    const max = ndSeedMax(n);
    return '<div class="ndpp-sec nd-seed-pop"><label>种子</label>'
      + '<div class="nd-seed-mode">'
      + '<button type="button" class="ndpp-item' + (!fixed ? ' on' : '') + '" data-seed-mode="random">'
      + '<b>🎲 随机</b><span>每次生成抽一颗新种子（每一版都会记下实际种子）</span></button>'
      + '<button type="button" class="ndpp-item' + (fixed ? ' on' : '') + '" data-seed-mode="fixed">'
      + '<b>🎯 固定</b><span>每次都用下面这颗种子：改画质重跑时画面更接近</span></button>'
      + '</div>'
      + '<div class="nd-seed-row">'
      + '<input class="nd-seed-in" type="number" min="1" max="' + max + '" step="1" data-seed-input'
      + ' value="' + (fixed || last || '') + '" placeholder="输入固定种子" aria-label="固定种子">'
      + '<button type="button" class="nd-seed-dice" data-seed-roll title="随机换一颗固定种子">🎲</button>'
      + '</div>'
      + (last ? '<div class="nd-seed-last">上一版种子 <b>' + last + '</b>'
        + '<button type="button" data-seed-use-last="' + last + '">固定为它</button></div>' : '')
      + '<div class="ndpp-note">先固定种子，再改清晰度 / 画质后点生成：同一颗种子下构图与动作更接近原版（分辨率变了仍可能有细微差异）。</div>'
      + '</div>';
  }
  function bindSeedPop(n, repaint) {
    const setFixed = val => { ndSetSeed(n, val); repaint(); };
    paramPop.querySelectorAll('[data-seed-mode]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        if (b.dataset.seedMode === 'random') { ndSetSeed(n, 0); repaint(); return; }
        if (ndSeedOf(n) > 0) return;
        const max = ndSeedRollMax(n);
        setFixed(ndLastSeed(n) || (Math.floor(Math.random() * (max - 1)) + 1));
      };
    });
    const input = paramPop.querySelector('[data-seed-input]');
    if (input) {
      input.onclick = e => e.stopPropagation();
      input.onkeydown = e => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setFixed(input.value); }
        if (e.key === 'Escape') { e.stopPropagation(); closeParamPop(); }
      };
      input.onchange = () => setFixed(input.value);
    }
    const roll = paramPop.querySelector('[data-seed-roll]');
    if (roll) roll.onclick = e => {
      e.stopPropagation();
      const max = ndSeedRollMax(n);
      setFixed(Math.floor(Math.random() * (max - 1)) + 1);
    };
    const useLast = paramPop.querySelector('[data-seed-use-last]');
    if (useLast) useLast.onclick = e => { e.stopPropagation(); setFixed(useLast.dataset.seedUseLast); };
  }
  function openSeedPop(anchorEl, n) {
    const live = () => {
      const s = st();
      return (s && (s.nodes || []).find(x => x.id === ndState.host)) || n;
    };
    const repaint = () => {
      const cur = live();
      paintParams(cur);
      if (paramPop.hidden || paramPop.dataset.act !== 'seed') return;
      paramPop.innerHTML = ndSeedPopHtml(cur);
      popFrame(anchorEl);
      bindSeedPop(cur, repaint);
    };
    paramPop.classList.remove('nd-pop-all');
    paramPop.dataset.act = 'seed';
    paramPop.innerHTML = ndSeedPopHtml(live());
    popFrame(anchorEl);
    bindSeedPop(live(), repaint);
  }

  function paintParams(n) {
    const holder = dock.querySelector('.nd-params');
    if (!holder) return;
    /* 豆包 / 工具 / 不吃提示词的产物（超分 · 放大）以及非图片·视频·语音节点：
       一律不生图档位。2026-12-22 起所有节点都能挂 LoRA：这些没有档位的节点
       仍摆一颗「参数」pill 作为 LoRA 入口（点开只有参数段），其余 pill 照旧不画。 */
    if (!n) { setHidden(holder, true); lastParamSig = ''; return; }
    const bare = isAssetCard(n) || n.type === 'prompt' || promptlessNode(n)
      || (n.type !== 'image' && n.type !== 'minimax' && n.type !== 'voice');
    if (bare) {
      const pill = loraOk(n) ? paramPill(n, 0) : '';
      const bareSig = 'bare|' + String(n.id || '') + '|' + (pill ? '1' : '0');
      if (!pill) {
        setHidden(holder, true); lastParamSig = '';
        holder.dataset.sig = ''; holder.innerHTML = '';
        return;
      }
      setHidden(holder, false);
      lastParamSig = bareSig;
      if (holder.dataset.sig === bareSig && holder.innerHTML) return;
      holder.dataset.sig = bareSig;
      holder.innerHTML = pill;
      return;
    }
    setHidden(holder, false);
    let sig, html;
    /* 模型名与渠道名写在同一颗 pill 上（2026-12-11「合二为一」）。modelName 有值
       就说明渠道 pill 已经把「跑什么」写在脸上了，各分支不再单独摆模型/工作流
       那颗 —— 同一个名字出现两遍正是这次要消掉的东西。
       例外：图片节点绑着目录里没有的模型时 ndModelName 返回空，那个分支仍摆
       红色「目录里没有」告警 pill（警告不能被合并吞掉）。 */
    const modelName = ndModelName(n);
    const merged = !!modelName;
    let modelNote = '';
    const cm = (n.customModel && n.customModel.id) ? n.customModel : null;
    if (cm) {
      /* 接了模型同样是「模型 + 档位 + 参数」三件套：摆哪几颗由契约能力面决定 ——
         图片「比例 · 清晰度 · 数量」，视频「比例 · 分辨率 · 时长」。
         早先这里只在 /^builtin\// 的图片模板上特判摆三颗，换成 custom/* 的图片
         模板（krea2、moss 云端版）尺寸 pill 就整排消失了，只剩一个「参数」入口；
         而内置模板又反过来只有 pill、没有参数入口（moss 的 steps/种子调不到）——
         都是「按 id 前缀猜」而不是「按能力面判」留下的坑。 */
      const info = (window.__cmm && window.__cmm.info) ? window.__cmm.info(n) : null;
      /* 目录没到 / 被清空时 __cmm.info 查不到条目：豆包这类**声明式参数**模型的
         比例、时长整排消失，胶囊退回裸 id（2026-12-03 用户截图「怎么没有参数，
         模型也不对」）。这里补拉一次目录再重画；同一个 id 30 秒内只试一次 ——
         模型真的不存在时不该每次重画都打接口。 */
      if (!info && window.__cmm && window.__cmm.reload) {
        const mid = String(cm.id);
        if (Date.now() - (declRetry[mid] || 0) > 30000) {
          declRetry[mid] = Date.now();
          Promise.resolve()
            .then(() => window.__cmm.reload())
            .then(() => { const fresh = liveNode(n); if (fresh) paintParams(fresh); })
            .catch(() => { /* 目录读不到：保持现状，等下一次重画再试 */ });
        }
      } else if (info && cm.label !== info.label) {
        /* 老绑定可能把 label 写成裸 id（目录没加载时从渠道弹层选过模型）：
           用目录里的正式名回填，生成历史 / 导出里不再出现 doubao/image。 */
        cm.label = info.label;
        scheduleSaveSafe();
      }
      const label = (info && info.label) || cm.label || cm.id;
      const hasSeedExtra = !!(ndSeedPill(n) && window.__cmm && window.__cmm.extras
        && (window.__cmm.extras(n) || []).indexOf('seed') >= 0);
      const count = Math.max(0, (info ? info.params : 0) - (hasSeedExtra ? 1 : 0));
      const vis = (info && info.pills) || null;
      const isVideo = n.type === 'minimax';
      const vp = isVideo ? videoParamsOf(n) : imageParamsOf(n);
      /* 外部 API 的尺寸是一个值（resolution）装「比例 + 清晰度」，画质与张数也是
         契约里的独立字段 —— 这三件都摆在参数条上，不再塞进「参数 (N)」点开才调。
         值必须从 customParams 读（提交链路只认它）：早先这里读的是画布的
         imgLong/imgCount，接外部模型时那颗 ×N 改了根本不发出去（假旋钮）。 */
      const vs = !isVideo && info && info.size ? info.size : null;
      /* 声明式模型（豆包这类）：参数条只摆声明里真有的 —— 比例 / 时长 / 画质。
         它的值在 customParams 里，不在 n.aspectRatio / n.duration 上。 */
      const decl = ndDecl(n);
      const parts = [];
      if (decl) {
        if (decl.ratios.length) parts.push(['▭', ndRatioText(decl.ratio), 'aspect']);
        if (decl.size) parts.push(['▣', ndSizeText(decl.size.value), 'size']);
        if (decl.duration) parts.push(['⏱', ndSecText(decl.duration.value), 'dur']);
        /* 张数只有模型声明了才摆（豆包固定出 4 张，画布这颗 ×N 是假旋钮） */
        if (!isVideo && decl.count) parts.push(['×', String(vp.count), 'count']);
      } else if (vs) {
        if (vs.aspect) parts.push(['▭', vs.aspect, 'aspect']);
        if (vs.tier) parts.push(['▣', vs.tier + (vs.quality ? ' · ' + vs.quality : ''), 'size']);
        parts.push(['×', String(vs.count), 'count']);
      } else if (vis) {
        if (vis.aspect) parts.push(['▭', vp.aspect, 'aspect']);
        if (vis.size) parts.push(['▣', isVideo ? ndMpLabel(vp.mp) : ndLongLabel(vp.long), 'size']);
        if (isVideo) {
          if (vis.duration) parts.push(['⏱', ndDurText(n, vp.dur), 'dur']);
        } else if (vis.count) {
          parts.push(['×', String(vp.count), 'count']);
        }
      }
      /* 少了哪颗要说清楚：模板把画幅/清晰度/时长写死在图里，不是画布漏画了控件。
         声明式模型不适用这套说辞 —— 它的档位就是网页那几个，没有「模板」可固定。
         音频节点（voice 接了 customModel 的，如内置音色克隆）没有画幅/清晰度，
         时长也跟台词走而不是模板定死：这三句「由模板固定」都不适用，
         整条留空（2026-12-07 巡检发现，文案是图片语义漏进来的）。 */
      const isAudio = kindOf(n) === 'audio';
      const fixedNote = decl ? ''
        : vs ? ''
          : isAudio ? ''
            : vis
              ? ((vis.aspect ? '' : ' · 画幅由模板固定')
                + (vis.size ? '' : (isVideo ? ' · 分辨率由模板固定' : ' · 清晰度由模板固定'))
                + (isVideo && !vis.duration ? ' · 时长由模板固定' : ''))
              : '';
      sig = ['cm', cm.id, count, isVideo ? 'v' : 'i',
             parts.map(x => x[1]).join(','), fixedNote].join('|');
      const pillTip = decl
        ? '比例 · 时长' + (decl.selects.length ? ' · ' + decl.selects.map(s => s.label).join(' · ') : '')
          + '：档位与范围都以网页参数面板为准'
        : vs
          ? '比例 · 清晰度 · 画质 · 张数：点开一张卡里连着调（档位以模型声明为准）'
          : '比例 · 清晰度 · ' + (isVideo ? '时长' : '数量')
            + '：点开一张卡里连着调（模板没有的档位不摆）';
      /* 模板把档位写死时（fixedNote）原来那句话挂在模型 pill 的 title 上；合并后
         模型 pill 没了，这句说明并进渠道 pill 的悬停，不然「怎么没有画幅」又没人答。 */
      if (fixedNote) modelNote = fixedNote.replace(/^\s*·\s*/, '');
      html = (merged ? ''
          : '<span class="nd-nd on" data-act="model" title="模型（内置模板与已接入模型同一个列表，点开切换）'
            + esc(fixedNote) + '">⚒ ' + esc(label) + '</span>')
        + (parts.length ? ndAllPill(parts, pillTip) : '')
        /* 本次预估：只有接了外部模型才有价。文字由 paintQuote 异步填（问价是网络
           调用），所以这里先 hidden，别让一排 pill 中间挂个空壳。 */
        + '<span class="nd-nd nd-quote" data-quote hidden title="本次预估"></span>'
        + paramPill(n, count);
    } else if (n.type === 'voice') {
      /* 音频生成节点自己的分支：以前掉进下面的 else 被当图片节点渲染，模型
         pill 显示的是「目录默认生图模型」（截图里那颗「| 生图 × 1」）——
         看着像音频默认跑了生图。实际执行走 runVoice 的 n.workflow || 画布
         默认音频模板，跟生图模型毫无关系，纯显示错位。
         工具名按目录反查（与统一菜单同一份事实），查不到如实显示工作流名；
         没有比例/清晰度/数量这类图片档位，一颗模型 pill 即可（2026-12-07）。 */
      const wf = String(n.workflow || ndSpec().defaults.audio || '');
      const row = (window.__cmm && window.__cmm.spec) ? window.__cmm.spec(wf) : null;
      const toolT = (row && (row.short || row.label)) || wf.replace(/^canvas\//, '').replace(/\.json$/, '');
      sig = ['voice', wf, row ? (row.id || '') : (wf ? 'stale' : 'empty')].join('|');
      /* 工具名已经在渠道 pill 上（ndModelName 同一份目录反查）；只有目录还没到 /
         查不到时才留这颗，别让节点变成「什么都没有」。 */
      html = (merged ? ''
        : '<span class="nd-nd" data-act="model" title="音频工具（点开切换）'
          + (row ? '' : ' · 目录里没有这条工作流，点开换一个')
          + '">⚒ ' + esc(toolT) + '</span>')
        + paramPill(n, 0);
    } else if (n.type === 'minimax') {
      const p = videoParamsOf(n);
      const row = tplRowOf(n);
      const can = tplHasWriter(row);
      /* 短名优先取目录条目：videoTools 是异步拉的，先到的那一帧若只有文件名，
         参数条会一直显示 `WF-13-h3-lossless-canvas`（用户截图里的「怪参数」）。 */
      const wfShort = (row && row.short)
        || (ndSpec().videoTools.find(w => w.name === p.workflow) || {}).short
        || String(p.workflow).replace(/^canvas\//, '').replace(/\.json$/, '');
      const mpT = ndMpLabel(p.mp);
      const anchorOn = !!(p.anchor || p.anchorBuiltin);
      const anchorTplName = ndAnchorTpl();
      const needsAnchor = !!(anchorTplName && p.workflow === anchorTplName)
        || !!n.anchorBuiltin
        || !!(row && row.inputs && (row.inputs.context_video || row.inputs.context));
      /* 只摆模板真能写的档位：VREV 竖屏没有画幅变量、大闹天宫没有时长变量，
         这三颗里对应的那颗改了也不生效 */
      const parts = [];
      if (can('aspect_ratio')) parts.push(['▭', p.aspect, 'aspect']);
      if (can('megapixels')) parts.push(['▣', mpT, 'size']);
      if (can('duration')) parts.push(['⏱', ndDurText(n, p.dur), 'dur']);
      const extra = tplExtras(n);
      /* 少了哪颗要说清楚：模板把画幅/时长写死在图里，不是画布漏画了控件 */
      const fixedNote = (can('aspect_ratio') ? '' : ' · 画幅由模板固定')
        + (can('duration') ? '' : ' · 时长由模板固定');
      sig = ['minimax', p.workflow, p.aspect, p.mp, p.dur, anchorOn, needsAnchor ? (p.anchor ? p.anchor.name || '1' : 'miss') : 'no', !!n.muteAudio,
             row ? (row.writes || []).join(',') : '-', extra.length].join('|');
      if (fixedNote) modelNote = fixedNote.replace(/^\s*·\s*/, '');
      const anchorPill = needsAnchor
        ? (p.anchor
            ? '<span class="nd-nd" data-act="anchor" title="已指定接续源视频：'
              + esc(p.anchor.name || '已选片段') + '（点开更换或清除）">⇥ 接续：'
              + esc((p.anchor.name || '已选片段').slice(0, 12)) + '</span>'
            : '<span class="nd-nd nd-stale" data-act="anchor" title="当前「段间锚点接续」模板必须指定一条上一段视频；点此选取，或点前面渠道/模型切回普通图生视频">⇥ 选接续源（必填）</span>')
        : '';
      html = (merged ? ''
          : '<span class="nd-nd" data-nd="wf" data-act="wf" title="视频工作流（点开切换）'
            + esc(fixedNote) + '">⚒ ' + esc(wfShort) + '</span>')
        + (parts.length ? ndAllPill(parts, '比例 · 分辨率 · 时长：点开一张卡里连着调（模板没有的档位不摆）') : '')
        + anchorPill
        + (extra.length
            ? '<span class="nd-nd" data-act="all" data-ndgrp="params" title="模板参数：'
              + esc(extra.join('、')) + '——点开在同一张卡里调">参数 (' + extra.length + ')</span>'
            : paramPill(n, 0));
      /* 2026-12-10 用户两轮口径叠起来：先撤「⇥ 衔接」「♪̸ 静音」两颗 pill
         （功能没删：节点字段 anchor/anchorBuiltin/muteAudio、openVideoParamPop 的
         act='anchor'/'mute' 分支、sig 里的状态都还在，贴回 span 即恢复），
         再撤 LoRA 那颗 —— LoRA 归「参数」面板，不占参数条。 */
    } else {
      const p = imageParamsOf(n);
      const row = tplRowOf(n);
      const can = tplHasWriter(row);
      /* 节点上存的 imageModel 目录里没有（下架/老画布）时，pill 要照实说
         「krea2（目录里没有）」，不能只写裸 id —— 那看起来就像「这个版本默认
         还是 krea2」（2026-12-01 用户在 0.2.42-dev.1 上再次截图问的就是这个）。
         数据没动（不偷偷换成别的模型），只是把「执行会报错」提前写在脸上；
         点开菜单第一行就是「⚠ 当前 · krea2（目录里没有）」，与菜单同一口径。 */
      const hit = ndImageModels().find(m => m.key === p.model);
      const stale = !hit && p.model;
      const modelT = stale
        ? p.model + '（目录里没有）'
        : (hit || {}).label || p.model;
      sig = ['image', p.model, p.aspect, p.long, p.count,
             row ? (row.writes || []).join(',') : '-', stale ? 'stale' : 'ok'].join('|');
      /* 尺寸写的是 width/height，或由服务端展开成 aspect_ratio + megapixels：
         两种落点都算「画布能调」，只认其中一种会让另一类模板少一颗能用的 pill */
      const parts = [];
      if (can('aspect_ratio') || can('width')) parts.push(['▭', p.aspect, 'aspect']);
      if (can('megapixels') || can('height')) parts.push(['▣', ndLongLabel(p.long), 'size']);
      parts.push(['×', String(p.count), 'count']);
      /* 目录命中的模型名已经并进渠道 pill；只有「目录里没有」这种告警还单独
         留一颗红的 —— 合并不能把「点了会报错」这条警告一起吞掉。 */
      html = (merged ? ''
          : '<span class="nd-nd' + (stale ? ' nd-stale' : '') + '" data-act="model" title="'
            + (stale
                ? '这个模型已下架，点生成会报「目录里没有」——点开换一个模型'
                : '图片模型（点开切换）')
            + '">⚒ ' + esc(modelT) + '</span>')
        + ndAllPill(parts, '比例 · 清晰度 · 数量：点开一张卡里连着调')
        /* 图片模板通常没有通用参数（比例/清晰度/张数都在上面三颗里）；只有要调
           LoRA 时才补一颗「参数」，否则这个节点的 LoRA 没有任何入口 */
        + paramPill(n, 0);
    }
    /* 画面风格 pill：和「模型 / 参数」并排。词表与作用域都在 canvas-style.js，
       这里只借它的 HTML；组件没加载（离线包 / 老页面）就少这一颗，不报错。 */
    if (window.__styleKit && window.__styleKit.pillHtml) {
      const sp = window.__styleKit.pillHtml(n);
      if (sp) { html += sp; sig += '|st:' + window.__styleKit.pillSig(n); }
    }
    /* 执行渠道 pill：三个分支共用一处，不各写一份（图片 / 视频 / 接入模型）。
       **排在最前**（用户 2026-11-28：渠道要放前面）——dock 固定 640px，
       拼在末尾时一排 pill 塞不下，「⇄ 跟随」会被挤到面板右边缘甚至看不见。
       渠道是「在哪儿跑」，比比例/时长更上游，靠左也更符合阅读顺序。
       sig 必须用 **pill 的纯文本**，不能用 channelLabel：
       · 用 id → 渠道名是异步拉的，首帧写完就再也不刷，pill 停在裸 id 上；
       · 用 channelLabel → 浏览器渠道根本不在它的话术里（它只会说「跟随」），
         名单回来前后都是「跟随」，`dataset.sig` 一样、重画被 return 挡掉，
         pill 就永远停在「跟随」——2026-12-01 真机复现：绑了豆包 Fast 等 8 秒
         仍是「⇄ 跟随」，手清 sig 强制重画才变「⇄ 豆包」。
       pill 自己就带着「几个号可接活」，它是渠道口径的唯一真话来源。 */
    const chPill = channelPill(n, modelName, modelNote);
    const vModePill = (n && n.type === 'voice') ? voiceModePill(n) : '';
    html = chPill + vModePill + html;
    /* 种子 pill：固定 / 随机（所有会抽种子的生成节点都有：图片 / 视频 / 语音） */
    const seedPill = ndSeedPill(n);
    if (seedPill) { html += seedPill; sig += '|sd:' + ndSeedOf(n); }
    /* LoRA 只决定「参数」那颗 pill 摆不摆（它自己不做入口）：picker 晚于 dock
       装载时首帧判不到，靠这一位进签名，装载完下一帧才会补上「参数」 */
    sig = 'ch:' + chPill.replace(/<[^>]*>/g, '') + '|vm:' + (vModePill ? voiceModeOf(n) : '') + '|' + sig + '|lora:' + (loraOk(n) ? 1 : 0);
    /* 估价值是异步来的，**不进 sig**：进了的话每个问价回包都要整条重画一次，
       用户刚改的档位还会被覆盖。这里只在重画之后补填（或沿用缓存）。 */
    if (holder.dataset.sig === sig && holder.innerHTML) { paintQuote(n); return; }
    holder.dataset.sig = sig;
    holder.innerHTML = html;
    paintQuote(n);
    if (paramPop && !paramPop.hidden && paramPop.dataset.act === 'all') ndMarkPillAct();
  }

  /* 音频节点快捷模式切换（音色克隆 ↔ 音色设计）：不进渠道弹层也能一键直切，
     同时保留渠道/模型胶囊点开选具体引擎（H3 / Qwen3-TTS / IndexTTS / 音乐）。 */
  function voiceCatalogModels() {
    try {
      const list = (window.__cmm && typeof window.__cmm.catalog === 'function') ? window.__cmm.catalog() : [];
      return (list || []).filter(m => m && (String(m.kind || '') === 'audio'
        || String(m.capability || '') === 'audio' || String(m.output_kind || '') === 'audio'));
    } catch (e) { return []; }
  }
  function voiceTargetModel(mode) {
    const audio = voiceCatalogModels();
    if (mode === 'design') {
      const design = audio.filter(m => /voicedesign|voice[-_ ]?design|音色设计/i.test([m.id, m.label, m.short].join(' ')));
      return design.find(m => /h3/i.test(String(m.id || m.label || ''))) || design[0] || null;
    }
    const defWf = String((ndSpec().defaults || {}).audio || '');
    const clones = audio.filter(m => /voiceclone|voice[-_ ]?clone|克隆/i.test([m.id, m.label, m.short].join(' ')));
    return clones.find(m => defWf && m.workflow === defWf) || clones[0] || null;
  }
  function voiceModeOf(n) {
    if (!n || n.type !== 'voice') return '';
    const cmId = String((n.customModel && n.customModel.id) || '');
    const cmLabel = String((n.customModel && n.customModel.label) || '');
    const wf = String(n.workflow || (ndSpec().defaults || {}).audio || '');
    const brief = [cmId, cmLabel, wf].join(' ');
    if (/voicedesign|voice[-_ ]?design|音色设计/i.test(brief)) return 'design';
    if (/voiceclone|voice[-_ ]?clone|克隆/i.test(brief)) return 'clone';
    if (/music|ttm|音乐/i.test(brief)) return 'music';
    return 'clone';
  }
  function voiceModePill(n) {
    if (!voiceTargetModel('design') || !voiceTargetModel('clone')) return '';
    const mode = voiceModeOf(n);
    return '<span class="nd-nd nd-voice-seg" role="group" aria-label="音频生成模式">'
      + '<span class="nd-vseg-btn' + (mode === 'clone' ? ' is-on' : '')
      + '" role="button" tabindex="0" data-vmode="clone" title="音色克隆：挂参考音频念台词">克隆</span>'
      + '<span class="nd-vseg-btn' + (mode === 'design' ? ' is-on' : '')
      + '" role="button" tabindex="0" data-vmode="design" title="音色设计：写音色描述直接造音色（无需参考音频）">音色设计</span>'
      + '</span>';
  }
  function switchVoiceMode(n, mode) {
    if (!n || n.type !== 'voice') return;
    if (voiceModeOf(n) === mode) return;
    const model = voiceTargetModel(mode);
    if (!model) { toast('目录里暂无对应音频模型', true); return; }
    closeParamPop();
    if (model.workflow) n.workflow = String(model.workflow);
    n.customModel = { id: String(model.id || ''), label: String(model.label || model.id || ''), kind: 'audio' };
    n.customParams = {};
    n.vendor = String(model.source_kind || '') === 'external' ? 'external' : 'comfyui';
    scheduleSaveSafe();
    try { if (window.__h3 && window.__h3.render) window.__h3.render(); } catch (e) { }
    try { if (window.__h3 && window.__h3.renderPanel) window.__h3.renderPanel(); } catch (e) { }
    paintParams(liveNode(n));
    toast(mode === 'design' ? '已切到音色设计（写音色描述即可，无需参考音频）' : '已切到音色克隆（请连入参考音频）');
  }

  /* 参数弹层：固定一个浮层元素，点 pill 填内容，点外面 / Esc 关 */
  const paramPop = document.createElement('div');
  paramPop.className = 'nd-param-pop';  paramPop.hidden = true;
  function closeParamPop() {
    setHidden(paramPop, true);
    paramPop.innerHTML = '';
    document.querySelectorAll('.ndch-guide').forEach(g => g.remove());
    paramPop.classList.remove('nd-pop-all');
    paramPop.style.maxHeight = '';
    dock.querySelectorAll('.nd-nd.act').forEach(el => el.classList.remove('act'));
    delete paramPop.dataset.act;
    delete paramPop.dataset.grp;
    delete paramPop.dataset.closing;
    ndAllAnchor = null;
  }

  /* 统一模型菜单（canvas-model-menu 的 catalog 菜单：内置模板 + 已接入模型同一列表）。
     补丁没加载时返回 false，调用方退回内置弹层，别让「点不动」变成死路。 */
  function openModelMenu(anchorEl) {
    try {
      if (window.__cmm && window.__cmm.open) { window.__cmm.open(anchorEl); return true; }
    } catch (e) { /* 落到内置弹层 */ }
    return false;
  }
  function openParamPop(anchorEl, n, act) {
    /* 渠道是节点级的独立选择，与模型/参数无关，先按它分流 */
    if (act === 'channel') return openChannelPop(anchorEl, n);
    /* 音频节点没有比例/清晰度/时长这类档位弹层：模型 pill 点开进统一菜单
       （上面 act2==='model' 的 openModelMenu），补丁不在时这里如实说一句，
       不能掉进 openImageParamPop 弹出图片模型列表（2026-12-07 音频截图）。 */
    if (n.type === 'voice') return;
    if (n.type === 'minimax') openVideoParamPop(anchorEl, n, act);
    else openImageParamPop(anchorEl, n);
  }

  function popFrame(anchorEl) {
    /* 先显示再量：offsetHeight/Width 在 display:none 时恒为 0，
       弹层靠底栏时永远算不出「下方放不下」，会直接开在视口外（历史浮层实测 874 > 720）。 */
    setHidden(paramPop, false);
    const r = anchorEl.getBoundingClientRect();
    const h = paramPop.offsetHeight;
    const top = (r.bottom + 8 + h > innerHeight)
      ? Math.max(8, r.top - h - 8) : r.bottom + 8;
    paramPop.style.left = Math.round(clampNum(r.left, 8, Math.max(8, innerWidth - paramPop.offsetWidth - 8))) + 'px';
    paramPop.style.top = Math.round(top) + 'px';
  }

  /* 这里只剩两个单项弹层：工作流（选工具，不是参数档位）和衔接帧（要挑素材）。
     比例 / 清晰度 / 时长 全在合并卡（openAllParamPop）里，不再各开一个弹层。 */
  function openVideoParamPop(anchorEl, n, act) {
    const p = videoParamsOf(n);
    let html = '';
    if (act === 'wf') {
      html = '<div class="ndpp-sec"><label>视频工作流</label>'
        + ndSpec().videoTools.map(w => '<button class="ndpp-item' + (w.name === p.workflow ? ' on' : '')
          + '" data-wf="' + esc(w.name) + '"><b>' + esc(w.short) + '</b><span>' + esc(w.label) + '</span></button>').join('')
        + '</div>';
    } else if (act === 'mute') {
      /* 静音出片是单开关：没有可挑的候选，点了直接翻转并收层，不值得开弹层 */
      n.muteAudio = !n.muteAudio;
      scheduleSaveSafe();
      paintParams(n);
      closeParamPop();
      toast(n.muteAudio ? '静音出片已开启：这次生成出无声视频'
                        : '静音出片已关闭：恢复模型自动配的音轨');
      return;
    } else {
      html = anchorPopHtml(n, p);
    }
    paramPop.innerHTML = html;
    popFrame(anchorEl);
    bindVideoPop(n, act);
  }

  /* 衔接帧弹层：候选 = 画布上有成片的视频节点（__anc.pickCandidates 同口径的本地简化版）。
     同一镜头多个版本各自成候选：带 verLabel（vN）+ isFinal（该镜头的最终输出），方便区分。 */
  function anchorCandidates() {
    const s = st();
    if (!s) return [];
    const out = [];
    const seen = new Set();
    const urlOf = it => (typeof it === 'string' ? it : (it && (it.url || it.path || it.src)) || '');
    (s.nodes || []).forEach(src => {
      if (src.type === 'minimax') {
        (src.segments || []).forEach(seg => {
          const list = (seg && Array.isArray(seg.results) ? seg.results : []).slice();
          if (seg && seg.result) list.push(seg.result);
          const finUrl = seg && seg.result ? urlOf(seg.result) : '';
          const total = list.filter(r => urlOf(r)).length;
          list.forEach(r => {
            const u = urlOf(r);
            if (!u || seen.has(u)) return;
            seen.add(u);
            /* 版本号与 h3-canvas.js versionName 同口径：vN 按生成顺序倒着数（最新=最大号） */
            const verNo = list.filter(x => urlOf(x)).indexOf(r) + 1;
            out.push({ url: u, nodeId: src.id, name: nodeTitle(src),
              verLabel: total > 1 ? 'v' + (total - verNo + 1) : '',
              isFinal: !!finUrl && u === finUrl });
          });
        });
      } else {
        (src.images || []).forEach(m => {
          const u = urlOf(m);
          if (!u || seen.has(u)) return;
          if (guessKindUrl(u) !== 'video') return;
          seen.add(u);
          out.push({ url: u, nodeId: src.id, name: nodeTitle(src), verLabel: '', isFinal: false });
        });
      }
    });
    return out;
  }
  function anchorPopHtml(n, p) {
    const cands = anchorCandidates().filter(c => c.nodeId !== n.id);
    const multi = cands.some(c => c.verLabel);   // 有镜头出多版时才需要教用户认版本
    let html = '<div class="ndpp-sec"><label>衔接帧（接上一段尾 22 帧钉 latent，接缝不跳）</label>';
    if (p.anchor) {
      html += '<div class="ndpp-note on">已接续 ← ' + esc(p.anchor.name || '已选片段')
        + ' <button class="ndpp-x" data-anchor-clear>✕ 清除</button></div>';
    } else if (p.anchorBuiltin) {
      html += '<div class="ndpp-note on">当前模板自带接续链（anchorBuiltin），在下方选一条源即可</div>';
    }
    if (!cands.length) {
      html += '<div class="ndpp-note">画布上还没有别的出片节点。先让上一段出片，再回来给它接。</div>';
    } else {
      if (multi) html += '<div class="ndpp-note"><b>同一镜头有多个版本</b>：vN 是版本号（大号更新），绿标「最终」=该镜头当前最终输出。</div>';
      html += '<div class="ndpp-list">' + cands.map(c =>
        '<button class="ndpp-item' + (p.anchor && p.anchor.url === c.url ? ' on' : '') + '" data-anchor="' + esc(c.url)
        + '" data-anchor-node="' + esc(c.nodeId) + '" data-anchor-name="' + esc(c.name) + '"><b>' + esc(c.name)
        + (c.verLabel ? ' <i class="ndpp-ver">' + esc(c.verLabel) + '</i>' : '')
        + (c.isFinal ? ' <i class="ndpp-final">最终</i>' : '')
        + '</b><span>' + esc(c.url.slice(0, 64)) + '</span></button>').join('') + '</div>';
    }
    html += '<div class="ndpp-note">选用后自动切到接续帧工作流（已自动勾选）；换回其它工作流即取消衔接。</div></div>';
    return html;
  }

  async function bindVideoPop(n, act) {
    if (act === 'wf') {
      /* 可用工作流置灰：模板不在 /api/workflows 名单里的点不动 */
      const avail = await ndWorkflowAvailable();
      if (avail) {
        paramPop.querySelectorAll('[data-wf]').forEach(b => {
          if (!avail.has(b.dataset.wf)) { b.disabled = true; b.title = '本机没有这个工作流模板'; }
        });
      }
      paramPop.querySelectorAll('[data-wf]').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          ndSetVideo(n, { workflow: b.dataset.wf });
          /* 切到非接续模板时清掉接续源（与 h3-anchor-source 的 setAnchor 语义一致） */
          if (b.dataset.wf !== ndAnchorTpl() && n.anchor && !n.anchorBuiltin) delete n.anchor;
          paintParams(liveNode(n));
          closeParamPop();
          toast('视频工作流：' + ((ndSpec().videoTools.find(w => w.name === b.dataset.wf) || {}).label || b.dataset.wf));
        };
      });
    }
    if (act === 'anchor') {
      /* 自动勾选可用工作流：候选一点，setAnchor 语义（存 anchor + 切 WF-15）本地同构实现 */
      paramPop.querySelectorAll('[data-anchor]').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          n.anchorPrevWorkflow = n.workflow || '';
          ndParkInline(n, ndAnchorTpl());
          n.workflow = ndAnchorTpl();
          n.anchor = { url: b.dataset.anchor, nodeId: b.dataset.anchorNode || '', name: b.dataset.anchorName || '' };
          scheduleSaveSafe();
          paintParams(n);
          closeParamPop();
          toast('衔接帧已开启：接「' + (b.dataset.anchorName || '上一段') + '」· 已自动切到接续帧工作流');
        };
      });
      const clear = paramPop.querySelector('[data-anchor-clear]');
      if (clear) clear.onclick = e => {
        e.stopPropagation();
        delete n.anchor;
        if (!n.anchorBuiltin) {
          if (n.anchorPrevWorkflow) { ndParkInline(n, n.anchorPrevWorkflow); n.workflow = n.anchorPrevWorkflow; delete n.anchorPrevWorkflow; }
          else if (n.workflow === ndAnchorTpl()) { ndParkInline(n, ndVideoTpl()); n.workflow = ndVideoTpl(); }
        }
        scheduleSaveSafe();
        paintParams(n);
        closeParamPop();
        toast('已清除衔接帧（恢复原工作流）');
      };
    }
  }

  /* 图片节点只剩「模型」单项弹层：比例 / 清晰度 / 数量都在合并卡里 */
  function openImageParamPop(anchorEl, n) {
    const p = imageParamsOf(n);
    paramPop.innerHTML = '<div class="ndpp-sec"><label>图片模型</label>'
      + ndImageModels().map(m => '<button class="ndpp-item' + (m.key === p.model ? ' on' : '')
        + '" data-model="' + m.key + '"><b>' + esc(m.label) + '</b></button>').join('') + '</div>';
    popFrame(anchorEl);
    paramPop.querySelectorAll('[data-model]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); ndSetImage(n, { model: b.dataset.model }); paintParams(n); closeParamPop(); };
    });
  }

  function syncHost() {
    const id = hostOf();
    const s = st();
    if (dock.hidden) hideZoom();       // 框收起了，放大的那张也别留在屏幕上
    if (id && id === ndState.host) {
      /* 同一宿主：只追提示词与进度（正在编辑时不打断） */
      const n = (s.nodes || []).find(x => x.id === id);
      if (!n) { setHidden(dock, true); ndState.host = ''; return; }
      const ta = dock.querySelector('.nd-prompt');
      const sig = promptSig(n);
      if (ta && ta.dataset.sig !== sig && document.activeElement !== ta) {
        ta.value = sig;
        ta.dataset.sig = sig;
        paintCount(n, sig);
      }
      paintProgress();
      paintRefStrip();
      paintRefBar(n, (ta && ta.value) || promptSig(n));
      paintRefConflict(n);
      paintHistBtn(n);
      paintError(n);
      paintToolChrome(n);
      paintParams(n);
      try { if (window.TingyinUI2 && window.TingyinUI2.syncIntent) window.TingyinUI2.syncIntent(n); } catch (e) { /* 意图提示失败不影响 dock */ }
      paintCandidates(n);
      paintSaveBtn(n);
      paintMediaBtn(n);
      /* dock 是 fixed 定位、跟着节点走：拖动/缩放时弹层要跟着重算，否则会飘在半空 */
      if (mention.open) placeMention();
      if (refRep.open) placeRefReplace();
      return;
    }
    /* 只在「从一个真宿主切到另一个」时收预览。
       完整面板开着时 hostOf() 恒为 ''，若这里无条件 closePreview()，
       面板里点参考图刚打开的预览会在下一帧被同步逻辑立刻关掉
       （真浏览器实测：previewOpen=false）。 */
    if (ndState.host && id !== ndState.host) closePreview();
    if (id !== ndState.host) { closeMention(); closeRefReplace(); }   // 换节点：上一个节点的弹层不能留在屏幕上
    ndState.host = id;
    lastProgState = '';    // 换宿主：进度区显隐强制校准一次
    if (!id) { setHidden(dock, true); closeParamPop(); return; }
    const n = (s.nodes || []).find(x => x.id === id);
    if (!n) { setHidden(dock, true); closeParamPop(); return; }
    setHidden(dock, false);
    lastHistSig = '';      // 换宿主：哨兵重置，版本按钮/参考条强制刷新一次
    ndState.taTouched = false;   // 换节点：光标位置重新算，别拿上一个框的
    ndState.promptOpen = false;  // 换节点：长提示词重新默认折叠
    ndState.promptEditing = false;
    lastRefSig = null;     // null：保证「新节点没有参考」也会把上一条清掉
    lastBarSig = null;     // 引用条同理（'' 当哨兵会漏掉「两个节点都没引用」）
    lastParamSig = '';
    closeParamPop();
    const titleText = nodeTitle(n);
    const titleEl = dock.querySelector('.nd-title');
    titleEl.textContent = titleText;
    /* 远景态工具行只有 ~100px 给标题，会被截成省略号：悬停给全文，
       别让人猜这是哪一镜（节点卡上也有标题，这里只是随框走的提示）。 */
    titleEl.title = titleText;
    const kind = kindOf(n);
    /* hostOf 已经挡掉素材卡：走到这里的都是生成节点，底栏标签就是类型词 */
    const kindText = KIND_LABEL[kind] || kind;
    const kindEl = dock.querySelector('.nd-kind');
    kindEl.textContent = kindText;
    /* 生成节点的标题本身带类型词（图片节点 3 / 视频节点 C01），底栏再写一遍
       「图片节点」是重复信息，标题已经包含时就不写。 */
    setHidden(kindEl, titleText.indexOf(kindText) === 0);
    const ta = dock.querySelector('.nd-prompt');
    const sig = promptSig(n);
    if (ta) {
      ta.value = sig;
      ta.dataset.sig = sig;
    }
    paintCount(n, sig);
    lastConflictSig = '';
    paintRefConflict(n);
    paintProgress();
    paintRefStrip();
    paintHistBtn(n);
    paintError(n);
    paintToolChrome(n);
    paintParams(n);
    paintCandidates(n);
    paintSaveBtn(n);
  }

  /* 固定尺寸（用户要求）：宽 640 不随节点变，默认严格贴节点正下方、水平居中。
     下方放不下时按「下→上→右→左」避让宿主节点（2026-11-15：旧的一刀切
     上移会把框压在节点自己身上，见下面 place() 的实测记录）；大版仍按原口径。 */
  const DOCK_W = 640;
  const DOCK_W_LARGE = 1080;

  function place() {
    if (dock.hidden) return;
    const id = ndState.host;
    const el = id && pickEl(id);
    if (!el) { setHidden(dock, true); ndState.host = ''; return; }
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    /* 大小两态共用同一套定位公式，只有宽度/高度不同（"只改大小框"） */
    const w = ndState.large ? Math.min(DOCK_W_LARGE, innerWidth - 32) : DOCK_W;
    const h = dock.offsetHeight || (ndState.large ? 560 : 214);
    /* 第十六轮：远景态「框跟节点走」。
       第十轮把远景 dock 用 !important 钉在屏幕底部——但用户选中视口内的节点后，
       提示词框出现在半个屏幕外（截图实证：节点在左上、框在底部中央），够不着。
       现在按「节点 bbox 是否与视口相交」分流：
         · 相交（看得见）→ 贴节点正下方正常定位 + .nd-far-near（far-mode CSS 只压尺寸）；
         · 不相交（左侧列表跳转等瞬间）→ .nd-far-dock 交回 far-mode 底部停靠兜底。
       每帧只读一次 classList（布尔），写 class 带值比对，不进渲染热路径。 */
    const far = (document.getElementById('board') || {}).classList;
    const isFar = !!(far && far.contains && far.contains('h3-far'));
    if (isFar) {
      const visible = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      if (visible !== ndState.farNear) {
        ndState.farNear = visible;
        dock.classList.toggle('nd-far-near', visible);
        dock.classList.toggle('nd-far-dock', !visible);
      }
      if (!visible) return;   // 底部停靠：位置交给 far-mode CSS，inline 不写
    } else if (ndState.farNear !== undefined) {
      ndState.farNear = undefined;
      dock.classList.remove('nd-far-near', 'nd-far-dock');
    }
    const sideEl = document.querySelector('.h3-side');
    const topEl = document.querySelector('.h3-top');
    const minL = Math.max(8, sideEl ? Math.ceil(sideEl.getBoundingClientRect().right) + 8 : 8);
    const minT = Math.max(8, topEl ? Math.ceil(topEl.getBoundingClientRect().bottom) + 8 : 8);
    /* 大版（用户主动点 ⤢）：保持原来的「贴节点正下方、放不下整框上移」口径，但避开左侧栏与顶栏。 */
    if (ndState.large) {
      const bigL = Math.round(clampNum(r.left + r.width / 2 - w / 2, minL, Math.max(minL, innerWidth - w - 8)));
      const bigT = Math.round(clampNum(Math.min(r.bottom + 10, Math.max(minT, innerHeight - h - 8)), minT, Math.max(minT, innerHeight - h - 8)));
      const bls = bigL + 'px', bts = bigT + 'px';
      if (dock.style.left !== bls) dock.style.left = bls;
      if (dock.style.top !== bts) dock.style.top = bts;
      return;
    }

    /* 2026-11-15「点某个节点 → 放大缩小 → 该节点竟然消失了」真浏览器实测：
       旧公式 top = min(r.bottom+10, innerHeight-h-8) 在节点靠下 / 近景大卡时，
       会把整个 dock 抬到宿主节点身上（130% 缩放：节点 560×347 @ y565..912，
       dock 640×290 @ y602..892，节点中心命中 TEXTAREA.nd-prompt），而且 dock
       挂在 body 上，被压住的那片区域连滚轮缩放都收不到。
       现在按「绝不压宿主节点、不压左侧栏与顶栏」挑位：下 → 上 → 右 → 左，整框留在视口内；
       都放不下（节点比视口还大）时取遮挡面积最小、且不盖住节点中心的一档。 */
    const dr = dock.getBoundingClientRect();      // 远景态有 scale:.88，量真实渲染尺寸
    const dw = dr.width || DOCK_W;
    const dh = dr.height || dock.offsetHeight || 214;
    const M = 8, G = 10;
    const maxL = Math.max(minL, innerWidth - dw - M);
    const maxT = Math.max(minT, innerHeight - dh - M);
    const centerL = clampNum(r.left + r.width / 2 - dw / 2, minL, maxL);
    const sideT = clampNum(r.top, minT, maxT);
    const spots = [
      ['below', centerL, r.bottom + G],
      ['above', centerL, r.top - dh - G],
      ['right', r.right + 20, sideT],
      ['left', r.left - dw - 20, sideT]
    ];
    const inView = (l, t) => {
      const loL = typeof minL === 'number' ? minL : M;
      const loT = typeof minT === 'number' ? minT : M;
      return l >= loL && l <= maxL && t >= loT && t <= maxT;
    };
    /* 宿主矩形外扩 6px 容差：选中 / 重绘那一瞬卡片会有几像素漂移，贴太紧会
       在下一帧又压回角上（1280×720 实测踩过）。按「下→上→右→左」确定性
       挑位，框始终尽量贴着节点，缩放时不会在四个方位之间来回跳。 */
    const clearOfHost = (l, t) =>
      !(l + dw > r.left - 6 && l < r.right + 6 && t + dh > r.top - 6 && t < r.bottom + 6);
    let best = spots.find(([, l, t]) => inView(l, t) && clearOfHost(l, t));
    if (!best) {
      /* 四种都放不下（节点比视口还大）：取压住宿主最少、且不盖住节点中心的一档 */
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const loL = typeof minL === 'number' ? minL : M;
      const loT = typeof minT === 'number' ? minT : M;
      best = spots.map(([side, l, t]) => {
        const cl = clampNum(l, loL, maxL), ct = clampNum(t, loT, maxT);
        const ox = Math.max(0, Math.min(cl + dw, r.right) - Math.max(cl, r.left));
        const oy = Math.max(0, Math.min(ct + dh, r.bottom) - Math.max(ct, r.top));
        const centerCovered = cx >= cl && cx <= cl + dw && cy >= ct && cy <= ct + dh;
        return [side, cl, ct, ox * oy + (centerCovered ? dw * dh : 0)];
      }).sort((a, b) => a[3] - b[3])[0];
    }
    /* 变了才写：每帧无条件写 style 会喂给画布上的 observer，拖动时开销叠加；坐标取整避免浮层亚像素发糊 */
    const ls = Math.round(best[1]) + 'px', ts = Math.round(best[2]) + 'px';
    if (dock.style.left !== ls) dock.style.left = ls;
    if (dock.style.top !== ts) dock.style.top = ts;
  }

  function clampNum(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

  /* --------------------- 视频 hover 自动播放 --------------------- */

  /* 只控制节点内的预览。显式选择留在卡片 DOM 上，视频移出视口再恢复时仍然有效。 */
  function syncPreviewSound(video, button) {
    const muted = video.muted || video.volume === 0;
    const label = muted ? '开启声音' : '静音';
    if (button.title === label) return;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.classList.toggle('is-muted', muted);
  }

  function mountPreviewSound(node) {
    const video = node.querySelector('.h3-media > video');
    const bar = video && video.parentElement.querySelector('.h3-playbar');
    if (!bar) return;
    let button = bar.querySelector('[data-preview-sound]');
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.dataset.previewSound = '';
      button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
        + '<path d="M3 9h4l5-4v14l-5-4H3z"/>'
        + '<path class="nd-waves" d="M15.5 8.5a5 5 0 0 1 0 7M18 5.5a9 9 0 0 1 0 13"/>'
        + '<path class="nd-cross" d="m16 10 5 5m0-5-5 5"/></svg>';
      bar.insertBefore(button, bar.querySelector('[data-expand]'));
    }
    if (node.dataset.ndMuted !== undefined) {
      video.muted = node.dataset.ndMuted === '1';
      video.dataset.userPlayed = '1';
    }
    syncPreviewSound(video, button);
  }

  function bindPreviewPlayback(layer) {
    // 从封面恢复的 video 尚未绑定基线播放事件，悬停开声后也要显示暂停和进度。
    function syncPlaying(e) {
      const v = e.target;
      if (v.onplay || !v.matches('.h3-media > video')) return;
      v.closest('.h3-node')?.classList.toggle('playing', !v.paused);
    }
    layer.addEventListener('play', syncPlaying, true);
    layer.addEventListener('pause', syncPlaying, true);
    layer.addEventListener('timeupdate', e => {
      const v = e.target;
      if (v.ontimeupdate || !v.duration || !v.matches('.h3-media > video')) return;
      const bar = v.parentElement.querySelector('.h3-playbar');
      if (!bar) return;
      const pct = v.currentTime / v.duration * 100 + '%';
      bar.querySelector('.h3-scrub i').style.width = pct;
      bar.querySelector('.h3-scrub b').style.left = pct;
      bar.querySelector('[data-time]').textContent = v.currentTime.toFixed(1) + 's';
    }, true);
    // 基线在同一层先打开大图，显式静音的卡片放大时也保持安静。
    function muteExpanded(e) {
      if (e.type === 'click' && !e.target.closest('[data-expand]')) return;
      const node = e.target.closest('.h3-node');
      if (node?.dataset.ndMuted !== '1') return;
      const video = document.querySelector('#lightbox:not([hidden]) video');
      if (video && video.src === node.querySelector('.h3-media > video')?.src) video.muted = true;
    }
    layer.addEventListener('click', muteExpanded);
    layer.addEventListener('dblclick', muteExpanded);
  }

  function watchPreviewSound() {
    const layer = document.getElementById('nodeLayer');
    if (!layer) return;
    bindPreviewPlayback(layer);
    layer.querySelectorAll('.h3-node').forEach(mountPreviewSound);
    // 仅处理新卡片、重画的卡片和从封面恢复的视频。播放进度、缩放都不扫描节点列表。
    new MutationObserver(records => {
      const changed = new Set();
      for (const { target, addedNodes } of records) {
        if (!addedNodes.length) continue;
        if (target === layer) {
          for (const el of addedNodes) if (el.classList?.contains('h3-node')) changed.add(el);
        } else if (target.parentNode === layer) changed.add(target);
        else if (target.classList.contains('h3-media') && addedNodes[0].tagName === 'VIDEO') {
          changed.add(target.closest('.h3-node'));
        }
      }
      for (const node of changed) if (node?.isConnected) mountPreviewSound(node);
    }).observe(layer, { childList: true, subtree: true });
    layer.addEventListener('volumechange', e => {
      const video = e.target;
      if (!video.matches('.h3-media > video')) return;
      const button = video.parentElement.querySelector('[data-preview-sound]');
      if (button) syncPreviewSound(video, button);
    }, true);
    for (const type of ['mousedown', 'dblclick', 'click']) layer.addEventListener(type, e => {
      const button = e.target.closest('[data-preview-sound]');
      if (!button) return;
      e.stopPropagation();
      if (type !== 'click') return;
      const node = button.closest('.h3-node');
      const video = node.querySelector('.h3-media > video');
      if (!video) return;
      video.dataset.userPlayed = '1';
      if (!video.volume) { video.volume = 1; video.muted = false; }
      else video.muted = !video.muted;
      node.dataset.ndMuted = video.muted ? '1' : '0';
      syncPreviewSound(video, button);
    }, true);
  }

  /* 在同一张卡片内移向播放条时保持预览，避免刚要点声音就暂停。 */
  function hoverVideoOf(e) {
    const nodeEl = e.target.closest && e.target.closest('.h3-node');
    if (!nodeEl || (e.relatedTarget instanceof Node && nodeEl.contains(e.relatedTarget))) return null;
    return nodeEl.querySelector('video');
  }
  /* 2026-11-15：hover 播放不能有「即时」语义。实测远景态下这里发起 play()，
     canvas-far-mode 下一帧就 pause() 撤回（相隔 1–2ms），鼠标划过一排视频
     就变成整排卡片 play/pause 抖动；快速掠过也不该去解码 50MB 级 MP4。
       · 远景态（缩放 <34%，#board.h3-far）直接不播放：那里 + 号/工具条都收起、
         节点只有几十像素，预览没有意义，far-mode 本来也会撤回；
       · 近景态停留 260ms 才静音播放，pointerout 立刻取消未触发的定时器。
     用户点过播放键（data-user-played）依旧完全交还控制权。 */
  const HOVER_PLAY_DELAY = 260;
  function isFarView() {
    const board = document.getElementById('board');
    return !!(board && board.classList && board.classList.contains('h3-far'));
  }
  document.addEventListener('pointerover', e => {
    const v = hoverVideoOf(e);
    /* lbHold：被放大预览按停的卡片，指针没离开就不要再自己播起来 */
    if (!v || v.dataset.userPlayed || v.dataset.ndHover || v.dataset.lbHold || isFarView()) return;
    v.dataset.ndHover = '1';
    if (v._ndHoverTimer) clearTimeout(v._ndHoverTimer);
    v._ndHoverTimer = setTimeout(() => {
      v._ndHoverTimer = 0;
      if (!v.dataset.ndHover || v.dataset.userPlayed || !v.isConnected || isFarView()) return;
      v.muted = true;
      const p = v.play();
      if (p && p.catch) p.catch(() => { });
    }, HOVER_PLAY_DELAY);
  }, true);
  document.addEventListener('pointerout', e => {
    const v = hoverVideoOf(e);
    if (!v) return;
    /* 放大预览是盖在画布上的整层，开灯箱那一下卡片也会收到 pointerout（指针被遮住，
       不是用户真的离开）。这时的 pointerout 不能解除 lbHold，否则关灯箱又自己播起来。 */
    const lb = document.getElementById('lightbox');
    if (!(lb && !lb.hidden)) delete v.dataset.lbHold;
    if (!v.dataset.ndHover) return;
    delete v.dataset.ndHover;
    if (v._ndHoverTimer) { clearTimeout(v._ndHoverTimer); v._ndHoverTimer = 0; }
    if (v.dataset.userPlayed) return;   // 用户接管后 hover 离开不暂停
    try { v.pause(); } catch (err) { }
  }, true);
  /* 手动播放解除悬停静音，保留用户明确选择的静音。 */
  document.addEventListener('click', e => {
    if (!e.target.closest || !e.target.closest('[data-play]')) return;
    const nodeEl = e.target.closest('.h3-node');
    const v = nodeEl && nodeEl.querySelector('video');
    if (!v) return;
    delete v.dataset.lbHold;
    v.dataset.userPlayed = '1';
    v.muted = nodeEl.dataset.ndMuted === '1';
  }, true);

  /* --------------------------- 启动 --------------------------- */

  function boot() {
    if (document.querySelector('link[data-nd-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/css/canvas-node-dock.css?v=' + (window.__ASSET_V__ || '');
    link.dataset.ndCss = '1';
    document.head.appendChild(link);
    build();
    /* 新节点默认渠道：先挂 childList 监听（此刻 nodeLayer 已在 DOM），
       等画布 JSON 加载完 state.nodes 第一次非空时再 seed 基线——顺序反过来会漏
       加载窗口期内新建的节点。 */
    watchNewNodes();
    watchPreviewSound();

    /* 完整面板的生成按钮走 h3-canvas.js 原生 #runBtn（不经过 dock 的 runHost），
       这里用 capture 前置钩子补上「上游草稿卡自动带入」——不碰 R3 基线，
       只在原生 click 处理之前把词写进节点数据，原生 runCurrent 自然读到。 */
    const fullRun = document.getElementById('runBtn');
    if (fullRun) {
      new MutationObserver(() => {
        const s = st(), n = s?.nodes?.find(x => x.id === s.panelId);
        if (fullRun.disabled && n?.type === 'voice' && String(n.customModel?.id || '').startsWith('native/')) {
          fullRun.disabled = false;
        }
      }).observe(fullRun, {attributes: true, attributeFilter: ['disabled']});
      fullRun.addEventListener('click', e => {
        const s = st();
        const n = s && s.panelId ? (s.nodes || []).find(x => x.id === s.panelId) : null;
        if (n) autofillFromPromptCard(n);
        /* nativeAudioClick 从未定义（合并时丢了实现）：无守卫调用让每次点
           完整面板 #runBtn 都抛 ReferenceError。定义回来前先守卫，
           原生 runCurrent 照常走 runVoice/runImage/runVideo。 */
        if (typeof nativeAudioClick === 'function') nativeAudioClick(n, e);
      }, true);
    }
    /* P0-3 生成前闸（完整面板/整组执行等一切点 #runBtn 的路径）：document
       capture 先于按钮自己的监听，冲突时拦下弹确认，确认后带 bypass 重点。
       dock 自己的 runHost 已确认过，走 clickRunBtn 的 bypass 不重复弹。 */
    document.addEventListener('click', e => {
      if (refGuardBypass) return;
      if (!e.target.closest || !e.target.closest('#runBtn')) return;
      const s = st();
      const n = s && s.panelId ? (s.nodes || []).find(x => x.id === s.panelId) : null;
      const ab = window.__ab;
      if (!n || !ab || !ab.imageRefConflict || !ab.imageRefConflict(n)) return;
      e.preventDefault();
      e.stopPropagation();
      confirmRefConflict(n).then(ok => { if (ok) clickRunBtn(); });
    }, true);
    /* 面板里 Ctrl+Enter 直接绑在 #promptBox 上走 runCurrent()，不经过按钮，
       同样补一个 capture 前置钩子（面板打开时 dock 隐藏，这里只看 state.panelId）。
       有冲突时拦下确认，确认后改走 #runBtn（同一条 runCurrent 入口）。 */
    const fullBox = document.getElementById('promptBox');
    if (fullBox) {
      fullBox.addEventListener('keydown', e => {
        if (!((e.ctrlKey || e.metaKey) && e.key === 'Enter')) return;
        const s = st();
        const n = s && s.panelId ? (s.nodes || []).find(x => x.id === s.panelId) : null;
        if (n) autofillFromPromptCard(n);
        const ab = window.__ab;
        if (!n || !ab || !ab.imageRefConflict || !ab.imageRefConflict(n)) return;
        e.preventDefault();
        e.stopPropagation();
        confirmRefConflict(n).then(ok => { if (ok) clickRunBtn(); });
      }, true);
    }

    /* 事件驱动跟随（2026-11-08 性能实测）：
       原先 rAF 每帧都做 syncPanelTakeover + syncHost + place，即便鼠标静止、没有选中、
       没有面板变化，也要读 state / getElementById / getBoundingClientRect（强制布局）。
       三个追加组件叠起来每帧 3 次强制布局；156 节点 / 356 连线的画布上明显掉帧。
       现在只在有交互或状态变化的帧同步，空闲帧零 DOM 读写。 */
    let wakeFrames = 2;               // 首帧必须同步一次
    function wake(n) { if (wakeFrames < (n || 2)) wakeFrames = n || 2; }
    window.__ndWake = wake;           // 测试钩子 / 其它组件可主动唤醒
    const WAKE_EVENTS = ['pointerover', 'pointerout', 'pointermove', 'pointerdown',
      'pointerup', 'mousemove', 'wheel', 'click', 'keydown', 'scroll', 'blur', 'focus'];
    WAKE_EVENTS.forEach(t => document.addEventListener(t, () => wake(2), { capture: true, passive: true }));
    window.addEventListener('resize', () => { wake(3); });
    /* 上游异步开关完整面板 / 灯箱时没有指针事件，单独盯这两个元素的 hidden */
    if (typeof MutationObserver !== 'undefined') {
      const ov = new MutationObserver(() => wake(3));
      ['panel', 'lightbox'].forEach(id => {
        const el = document.getElementById(id);
        if (el) ov.observe(el, { attributes: true, attributeFilter: ['hidden'] });
      });
    }
    (function loop() {
      /* 画布 JSON 到位、节点第一次铺进 DOM 时记基线：这之前 state.nodes 是空的，
         seed 会把空集合记为已存在——那样首批加载的节点反被当成「新建」写 any。 */
      if (!chSeeded && ((st() || {}).nodes || []).length) seedChannelKnown();
      if (wakeFrames > 0) {
        wakeFrames -= 1;
        try { syncPanelTakeover(); syncHost(); place(); } catch (e) { }
      }
      requestAnimationFrame(loop);
    })();
    setInterval(() => { try { paintProgress(); } catch (e) { } }, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  /* 测试钩子 */
  window.__nd = {
    dock, preview, syncHost, place, hostOf, runHost, cancelHost, openFullPanel,
    openVersions, openHistPop, histItemsOf, insertTemplate, versionCountOf, promptSig,
    ingestFor, progText, taskIdOf, paintProgress, syncPanelTakeover,
    /* 参数条单独重画：验收要逐个模型看「摆了哪几颗 pill」，不必真把 dock 拉出来 */
    paintParams,
    setLarge, isLarge: () => ndState.large,
    refListOf, paintRefStrip, previewRef, closePreview, insertRefToPrompt, thumbUrl,
    removeDockRef, replaceDockRef, addDockRef, refReplaceCandidates, openRefReplace, closeRefReplace,
    openMention, closeMention, mentionState: () => mention,
    paintRefConflict, confirmRefConflict,
    host: () => ndState.host,
    promptTa: () => dock.querySelector('.nd-prompt'),
    /* 新节点默认渠道 / 随机可用清单：验收直接喂假节点与假探测结果，不真建画布 */
    seedChannelKnown, defaultChannelOnNew, defaultModelOnNew, anyNodesText, anyText,
    readNewChannelPolicy, ncpKey: () => NCP_KEY,
    chKnown: () => Array.from(chKnown),
    setAnyForTest: (data) => { chState.any = data; },
    fileInput
  };
})();
