/* 手动补镜。文字走现有提示词通道；九帧只在当前浏览器查看，不进入模型请求。 */
(function (root) {
  'use strict';
  const U = (typeof window !== 'undefined' && window.__lfdUx) || null;

  function privateText(s) {
    return /(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|users|assets|mnt|var|tmp)\/|https?:\/\/|bearer\s+\S+|\bsk-[\w-]{12,}|(?:api[_-]?key|access_token|password)\s*[:=]\s*\S+)/i.test(s);
  }

  function task(c, fields, rules) {
    const prompt = [
      '只改第 ' + (c.index + 1) + ' 段，' + c.seconds + ' 秒，' + c.aspect + '。' + fields.mode + '。',
      fields.common && '公共设定：' + fields.common,
      fields.before && '前镜（仅参考收尾）：' + fields.before,
      '本段：' + (fields.now || '根据所选上下文补足最少必要动作'),
      fields.after && '后镜（仅参考起势）：' + fields.after,
      '本段唯一允许的台词：' + (fields.lines || (c.multi ? '无，不加人声。' : '不写新词，口型和停顿只跟随原驱动音。'))
    ].filter(Boolean).join('\n');
    // 数字人原驱动音已授权同步；不把通用无声镜头的口型限制用于这一模式。
    const writing = c.multi ? rules : rules.replace('歌词、口型和字幕', '歌词和字幕');
    const extra = writing + '\n只要求视频提示词，按目标格式直接输出，不加围栏或解释。' +
      '仅按本段标明的精确秒数设计动作，优先于通用整数时长。' +
      '只保留本段已有的素材标签，勿挪用邻镜编号。以本段允许台词为准。' +
      '声音类型保持原标注：对白为角色开口，自白为不张嘴的内心声，旁白为画外叙述，不能互换。' +
      (c.multi ? '' : '本段为数字人口型，未写台词时仍按已有驱动音同步，不臆造原话。');
    return { prompt, extra };
  }

  function seek(video, time) {
    return new Promise((resolve, reject) => {
      const end = ok => {
        clearTimeout(timer);
        video.onseeked = video.onerror = null;
        ok ? resolve() : reject(new Error('取样超时'));
      };
      const timer = setTimeout(() => end(false), 6000);
      video.onerror = () => end(false);
      video.onseeked = () => end(true);
      video.currentTime = time;
    });
  }

  async function sample(video, canvas, tail, frames) {
    const seconds = video.duration;
    if (!(Number.isFinite(seconds) && seconds > 0 && video.videoWidth)) throw new Error('无法读取本地视频');
    const span = Math.min(seconds, frames / 24);
    const scale = 360 / Math.max(video.videoWidth, video.videoHeight);
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.width = w * 3;
    canvas.height = h * 3;
    const ctx = canvas.getContext('2d');
    for (let i = 0; i < 9; i++) {
      const t = (tail ? seconds - span : 0) + span * (i + 0.5) / 9;
      await seek(video, t);
      if (!canvas.isConnected) return;
      const x = i % 3 * w, y = Math.floor(i / 3) * h;
      ctx.drawImage(video, x, y, w, h);
      ctx.fillStyle = '#000b';
      ctx.fillRect(x, y, 64, 20);
      ctx.fillStyle = 'white';
      ctx.font = '12px sans-serif';
      ctx.fillText(t.toFixed(3) + 's', x + 3, y + 14);
    }
    canvas.hidden = false;
  }

  function contact(box, edge, tail) {
    if (!edge || !/^\/assets\/(?:input|output)\/[^\\?#]+$/i.test(edge.url)) return;
    const url = new URL(edge.url, location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/assets/')) return;
    box.innerHTML = '<select aria-label="取样窗口"><option value="5">静止 · 5 帧</option>' +
      '<option value="22" selected>常规 · 22 帧</option><option value="39">剧烈 · 39 帧</option></select>' +
      '<button type="button">看' + (tail ? '尾部' : '开头') + '九帧</button><canvas hidden></canvas><small></small>';
    const btn = box.querySelector('button'), sel = box.querySelector('select');
    const canvas = box.querySelector('canvas'), note = box.querySelector('small');
    sel.onchange = () => { canvas.hidden = true; note.textContent = ''; };
    btn.onclick = async () => {
      const video = document.createElement('video');
      video.muted = true;
      video.preload = 'auto';
      btn.disabled = sel.disabled = canvas.hidden = true;
      note.textContent = '取样中…';
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(reject, 8000);
          video.onloadeddata = () => { clearTimeout(timer); resolve(); };
          video.onerror = () => { clearTimeout(timer); reject(); };
          video.src = url.href;
        });
        await sample(video, canvas, tail, Number(sel.value));
        note.textContent = '按 24 fps 估算窗口，逐行近似取样，可能重帧。';
      } catch (_) { note.textContent = '本机不能读取该视频，可手填切口状态。'; }
      finally {
        video.removeAttribute('src'); video.load();
        btn.disabled = sel.disabled = false;
      }
    };
  }

  function describeOriginPrompt(raw, touched, common) {
    const s = String(raw == null ? '' : raw).trim();
    if (s) return { kind: 'custom', label: '本段独立提示词', text: s };
    if (touched) return { kind: 'explicit-empty', label: '显式清空（不继承公共词）', text: '' };
    const cm = String(common || '').trim();
    return {
      kind: 'inherit',
      label: cm ? '原稿为空 · 继承公共提示词' : '原稿为空（公共词也为空）',
      text: cm
    };
  }

  function createCandidateStore(limit) {
    const max = Math.max(1, Number(limit) || 3);
    const items = [];
    return {
      max,
      list: () => items.slice(),
      add(text, replaceIdx) {
        const entry = { text: String(text || ''), ts: Date.now() };
        if (replaceIdx != null && replaceIdx >= 0 && replaceIdx < items.length) {
          items[replaceIdx] = entry;
          return { ok: true, index: replaceIdx };
        }
        if (items.length >= max) return { ok: false, reason: 'full' };
        items.push(entry);
        return { ok: true, index: items.length - 1 };
      }
    };
  }

  function parseSections(text) {
    const lines = String(text || '').replace(/\r/g, '').split('\n');
    const out = [];
    let cur = null;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*(?:【([^】]+)】|#{2,3}\s+(.+?))\s*$/);
      if (m) {
        cur = { title: (m[1] || m[2] || '').trim(), rawHead: lines[i].trim(), body: [] };
        out.push(cur);
      } else if (cur) {
        cur.body.push(lines[i]);
      }
    }
    return out.map(s => ({ title: s.title, rawHead: s.rawHead, body: s.body.join('\n').trim() }));
  }

  function canMergeSections(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return false;
    return a.every((x, i) => x.title === b[i].title);
  }

  function mergeSection(originText, candText, title) {
    const a = parseSections(originText), b = parseSections(candText);
    if (!canMergeSections(a, b)) return null;
    return a.map((sec, i) => sec.rawHead + '\n' + (sec.title === title ? b[i].body : sec.body)).join('\n');
  }

  function diffParagraphs(originText, candText) {
    const a = String(originText || '').replace(/\r/g, '').split('\n');
    const b = String(candText || '').replace(/\r/g, '').split('\n');
    const len = Math.max(a.length, b.length);
    const rows = [];
    for (let i = 0; i < len; i++) {
      const left = a[i] != null ? a[i] : '';
      const right = b[i] != null ? b[i] : '';
      rows.push({ index: i, left, right, changed: left !== right });
    }
    return rows;
  }

  function extractTags(text) {
    const rx = /<(Picture|Video|Audio)\s+(\d+)>/gi;
    const out = [];
    let m;
    while ((m = rx.exec(String(text || ''))) !== null) {
      out.push({ kind: m[1].toLowerCase(), num: Number(m[2]), raw: '<' + m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() + ' ' + m[2] + '>' });
    }
    return out;
  }

  function checkCandidate(candText, opts) {
    const cfg = opts || {};
    const cand = String(candText || '').trim();
    const errors = [];
    const reviews = ['时长匹配与两侧切口动作连续性需人工复核'];
    if (!cand) return { blocked: true, errors: ['待审稿为空'], reviews };
    if (privateText(cand)) errors.push('待审稿包含疑似凭据、本地路径或外部链接');
    const allowedDlg = String(cfg.allowedDialogue || '').trim();
    if (!allowedDlg && cfg.multi !== false) {
      if (/[“"「『][^”"」』]{2,}[”"」』]/.test(cand)) {
        errors.push('本段不允许新增台词，但候选包含疑似引号对白，请先修订');
      }
    }
    const limits = cfg.refLimits || {};
    const candTags = extractTags(cand);
    const origTags = extractTags(cfg.origin || '');
    candTags.forEach(t => {
      const max = limits[t.kind];
      if (typeof max === 'number' && (t.num < 1 || t.num > max)) {
        errors.push('参考标签越界：' + t.raw + '（当前可用 ' + max + '）');
      }
    });
    const candSet = new Set(candTags.map(t => t.raw));
    origTags.forEach(t => {
      if (!candSet.has(t.raw)) errors.push('丢失本段原有必要引用：' + t.raw);
    });
    return { blocked: errors.length > 0, errors, reviews };
  }

  const pureApi = {
    describeOriginPrompt,
    createCandidateStore,
    parseSections,
    canMergeSections,
    mergeSection,
    diffParagraphs,
    checkCandidate
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = pureApi;
  if (root) root.__lfdBridgePure = pureApi;
  if (!U) return;

  function panel() {
    const dlg = document.createElement('dialog');
    dlg.id = 'lfdBridge';
    dlg.setAttribute('aria-labelledby', 'lfbTitle');
    dlg.innerHTML =
      '<header><b id="lfbTitle"></b><button data-b="close">关闭</button></header>' +
      '<p>只选需要的文字。九帧仅供本地观察，请把看到的动作写入对应框。不会发送视频或拼图。</p>' +
      '<div class="lfb-row"><section><label><input type="checkbox" data-b="prev"> 前镜 · 收尾</label>' +
      '<textarea aria-label="前镜收尾" data-b="before"></textarea><div data-b="left"></div></section>' +
      '<section><strong>本段 · 待补动作</strong><textarea aria-label="待补动作" data-b="now" placeholder="可留空推断"></textarea>' +
      '<select aria-label="补镜接法" data-b="mode"><option>动作接续</option><option>硬切</option><option>空镜过渡</option><option>遮挡转场</option></select></section>' +
      '<section><label><input type="checkbox" data-b="next"> 后镜 · 起势</label>' +
      '<textarea aria-label="后镜起势" data-b="after"></textarea><div data-b="right"></div></section></div>' +
      '<label><input type="checkbox" data-b="useCommon"> 加入公共提示词（默认不带入）</label>' +
      '<textarea hidden data-b="common" aria-label="公共提示词"></textarea>' +
      '<label>允许的原话 · 说话人和逐字台词<input type="text" data-b="lines"></label>' +
      '<details><summary>检查任务全文与脱敏内容</summary><textarea readonly data-b="full" aria-label="任务全文"></textarea></details>' +
      '<footer><button data-b="copy">复制给助手</button><button data-b="run">AI 出稿 · 可能计费</button><small data-b="model"></small></footer>' +
      '<div class="lfb-cands" data-b="cands"></div>' +
      '<div class="lfb-cmp"><div class="lfb-cmp-col"><label>原稿 <small data-b="origMeta"></small></label><textarea readonly data-b="orig"></textarea></div>' +
      '<div class="lfb-cmp-col"><label>候选 / 待审提示词</label><textarea data-b="draft" placeholder="先核对两处切口和台词。也可以粘贴手写稿。"></textarea></div></div>' +
      '<details data-b="changes" hidden><summary>逐字对比 · 删除 / 新增</summary><div class="wb-change"></div></details>' +
      '<div class="lfb-sec-merge" data-b="secMerge" hidden></div>' +
      '<div class="lfb-checks" data-b="checks"></div>' +
      '<footer><button data-b="apply">采用到本段</button><small>采用会保存导演稿，可撤销。不会生成视频或更改衔接开关。</small></footer>' +
      '<div role="status" data-b="msg"></div>';
    return dlg;
  }

  U.openShotBridge = async function (c) {
    if (document.getElementById('lfdBridge')) return;
    const dlg = panel(), q = key => dlg.querySelector('[data-b="' + key + '"]');
    const msg = text => { q('msg').textContent = text; };
    const val = key => q(key).value.trim();
    const candStore = createCandidateStore(3);
    let rules = '', busy = false, rev = 0, activeCand = -1;
    document.body.appendChild(dlg);
    dlg.querySelector('b').textContent = '补镜导演  /  S' + (c.index + 1) + '  ·  ' + c.seconds + ' 秒';
    q('mode').selectedIndex = c.hard && c.prev ? 1 : 0;
    q('prev').checked = !!c.prev && !c.hard;
    q('next').checked = !!c.next && !c.next.hard;
    q('prev').disabled = !c.prev;
    q('next').disabled = !c.next;
    q('before').value = c.prev ? c.prev.text : '';
    q('after').value = c.next ? c.next.text : '';
    q('now').value = c.now;
    q('common').value = c.common;
    q('lines').value = c.dialogue;
    q('lines').placeholder = c.multi ? '留空不加人声' : '留空仅按原驱动音同步';
    q('model').textContent = c.pick.model || '沿用导演台提示词模型';
    const origInfo = describeOriginPrompt(c.now, !!c.touched, c.common);
    q('origMeta').textContent = '（' + origInfo.label + '）';
    q('orig').value = origInfo.kind === 'custom' ? origInfo.text : (origInfo.kind === 'inherit' ? ('[继承公共词] ' + origInfo.text) : '[显式清空]');
    contact(q('left'), c.prev, true);
    contact(q('right'), c.next, false);

    function renderCands() {
      const box = q('cands');
      const list = candStore.list();
      box.textContent = '';
      if (!list.length) return;
      list.forEach((item, idx) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'lfb-cand-btn' + (idx === activeCand ? ' on' : '');
        b.textContent = '候选 ' + (idx + 1);
        b.onclick = () => { activeCand = idx; q('draft').value = item.text; renderCands(); refreshCheck(); };
        box.appendChild(b);
      });
    }

    function refreshCheck() {
      const draft = val('draft');
      const wb = window.__lfdUx && window.__lfdUx.workbench;
      if (wb) wb.compare(q('changes'), origInfo.text || '', draft);
      const ck = checkCandidate(draft, {
        origin: c.now,
        allowedDialogue: val('lines'),
        multi: c.multi,
        refLimits: c.refLimits
      });
      const ckBox = q('checks');
      ckBox.textContent = '';
      if (draft) {
        ck.errors.forEach(err => {
          const d = document.createElement('div');
          d.className = 'lfb-chk-err';
          d.textContent = '⛔ ' + err;
          ckBox.appendChild(d);
        });
        ck.reviews.forEach(rv => {
          const d = document.createElement('div');
          d.className = 'lfb-chk-rev';
          d.textContent = '⚠ ' + rv;
          ckBox.appendChild(d);
        });
      }
      const smBox = q('secMerge');
      smBox.textContent = '';
      const sOrig = parseSections(c.now), sCand = parseSections(draft);
      if (draft && canMergeSections(sOrig, sCand)) {
        smBox.hidden = false;
        const lbl = document.createElement('span');
        lbl.textContent = '局部采用同结构块：';
        smBox.appendChild(lbl);
        sCand.forEach(sec => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = '仅采【' + sec.title + '】';
          b.onclick = () => {
            const m = mergeSection(c.now, draft, sec.title);
            if (m != null) { q('draft').value = m; refreshCheck(); msg('已按【' + sec.title + '】局部合并到待审稿'); }
          };
          smBox.appendChild(b);
        });
      } else {
        smBox.hidden = true;
      }
      q('apply').disabled = busy || !draft || ck.blocked;
      return ck;
    }

    function build() {
      const fields = { mode: val('mode'), lines: val('lines'), now: val('now') };
      q('common').hidden = !q('useCommon').checked;
      q('before').disabled = !q('prev').checked;
      q('after').disabled = !q('next').checked;
      if (!q('common').hidden) fields.common = val('common');
      if (!q('before').disabled) fields.before = val('before');
      if (!q('after').disabled) fields.after = val('after');
      const data = task(c, fields, rules);
      q('full').value = data.prompt + '\n\n' + data.extra;
      const warning = privateText(data.prompt) ? '发现疑似凭据、网址或路径，请先移除。' :
        data.prompt.length > 12000 || data.extra.length > 2000 ? '任务过长，请先精简素材。' :
        !rules ? '正在读取本地规则…' : '';
      q('copy').disabled = !!warning;
      q('run').disabled = busy || !!warning;
      refreshCheck();
      msg(warning);
      return data;
    }

    dlg.oninput = e => {
      if (e.target === q('draft')) { refreshCheck(); return; }
      if (!e.target.dataset.b) return;
      rev++;
      build();
      if (val('draft') && !q('copy').disabled) msg('上下文已改，请重新核对待审稿。');
    };
    q('copy').onclick = async () => {
      try { await navigator.clipboard.writeText(val('full')); msg('已复制完整规则与任务，无需再次点名技能。'); }
      catch (_) { dlg.querySelector('details').open = true; q('full').select(); msg('已选中，请手动复制。'); }
    };
    const obsolete = '镜头、素材或任务状态已变化，请重新打开补镜导演。';
    q('run').onclick = async () => {
      if (!c.fresh()) return msg(obsolete);
      let replaceSlot = null;
      if (candStore.list().length >= candStore.max) {
        const ans = window.prompt('已满 3 份候选，请输入要替换的序号（1、2 或 3），取消则不请求：', '1');
        if (!ans) return;
        const nIdx = Number(ans) - 1;
        if (!(nIdx >= 0 && nIdx < candStore.max)) return msg('请输入 1–3 之间的候选编号');
        replaceSlot = nIdx;
      }
      if (!window.confirm('将发送任务预览中的文字给提示词模型，可能计费。继续吗？')) return;
      busy = true;
      const data = build(), stamp = rev;
      q('draft').readOnly = true;
      msg('正在出稿…');
      try {
        const out = await U.aiRewrite({ text: data.prompt, extra: data.extra, task: 'adapt',
          seconds: c.seconds, aspect: c.aspect, provider: c.pick.provider, model: c.pick.model });
        if (!dlg.isConnected || !c.fresh() || stamp !== rev) {
          if (dlg.isConnected) msg('上下文已变，过期结果仅供查看/复制，禁止自动写回。');
          return;
        }
        const added = candStore.add(out, replaceSlot);
        activeCand = added.index;
        q('draft').value = out;
        renderCands();
        refreshCheck();
        msg('已生成候选 ' + (activeCand + 1) + '，请核对原话、素材标签和动作落点，再手动采用。');
      } catch (e) { msg(e.message || '出稿失败，原稿未改。'); }
      finally {
        busy = q('draft').readOnly = false;
        q('run').disabled = q('copy').disabled;
        refreshCheck();
      }
    };
    q('apply').onclick = () => {
      if (!val('draft') || busy) return;
      if (refreshCheck().blocked) return msg('存在阻断检查项，请先修订待审稿再采用。');
      if (!c.apply(val('draft'))) return msg(obsolete);
      dlg.close();
    };
    q('close').onclick = () => {
      if ((busy || val('draft')) && !window.confirm('关闭将丢弃本次待审稿。已发出的请求不会取消。继续吗？')) return;
      dlg.close();
    };
    dlg.oncancel = e => { e.preventDefault(); q('close').click(); };
    dlg.onclose = () => dlg.remove();
    dlg.onkeydown = e => e.stopPropagation();
    build();
    dlg.showModal();
    try {
      const res = await fetch('/static/skills/ty-shot-bridge/SKILL.md', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const text = (await res.text()).replace(/\r/g, '');
      if (!text.startsWith('---\nname: ty-shot-bridge\n') || !text.includes('\n# 补镜导演\n')) throw new Error();
      rules = text.slice(text.indexOf('# 补镜导演')).trim();
      build();
    } catch (_) { msg('未能读取内置补镜规则，仍可手动填写待审稿。'); }
  };
})(typeof window !== 'undefined' ? window : globalThis);
