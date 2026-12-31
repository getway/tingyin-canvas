/* 长视频导演台交互增强模块（补丁层，不改基线 h3-canvas.js / h3-canvas.css）。
 *
 * 与画布节点提示词坞（canvas-node-dock.js / canvas-prompt-ai.js）保持一致体验：
 *   1. 正文引用胶囊覆盖层（<Picture N> / {{Mixed N}} → 缩略图 + P1）+ 悬停原图放大；
 *   2. @ 唤起参考素材选择器（图片/视频/音频，↑↓/Enter/Esc + 缩略图悬停放大）；
 *   3. 引用统计条（点击插入光标处，Shift+点击定位高亮）；
 *   4. AI 提示词工具条（AI 扩写 / H3 适配 / 翻译 / 润色 + 模板 + 撤销）；
 *   5. 时间轴标尺刻度算法、17k+5 帧数与分辨率实时换算、母带音频跟听播放器、
 *      本地视频模型目录拉取。
 */
(function () {
  'use strict';

  var ux = {};
  window.__lfdUx = ux;

  function esc(v) {
    if (window.TingyinDOM && window.TingyinDOM.esc) return window.TingyinDOM.esc(v == null ? '' : v);
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function thumb(url, w) {
    if (!url) return '';
    return '/api/media-preview?url=' + encodeURIComponent(url) + '&w=' + (w || 96);
  }
  function toast(msg, bad) {
    var h = window.__h3;
    if (h && h.toast) h.toast(msg, !!bad);
  }

  /* ------------------------------------------------------------ 规格 / 标尺纯函数 */

  /* hardcode-ok: 画幅选项是界面标尺与像素换算的摆法（UI 表单形态），不是模型或模板清单 */
  var ASPECTS = [
    { value: '16:9 (Widescreen)', label: '16:9 宽屏', w: 16, h: 9 },
    { value: '9:16 (Portrait Widescreen)', label: '9:16 竖屏', w: 9, h: 16 },
    { value: '1:1 (Square)', label: '1:1 方形', w: 1, h: 1 },
    { value: '4:3 (Standard)', label: '4:3 标准', w: 4, h: 3 },
    { value: '3:4 (Portrait Standard)', label: '3:4 竖版', w: 3, h: 4 },
    { value: '3:2 (Photo)', label: '3:2 横版照片', w: 3, h: 2 },
    { value: '2:3 (Portrait Photo)', label: '2:3 竖版照片', w: 2, h: 3 },
    { value: '21:9 (Ultrawide)', label: '21:9 超宽', w: 21, h: 9 }
  ];
  ux.ASPECTS = ASPECTS;

  function findAspect(val) {
    var s = String(val || '').trim();
    for (var i = 0; i < ASPECTS.length; i++) {
      if (ASPECTS[i].value === s) return ASPECTS[i];
    }
    var prefix = s.split(' ')[0];
    for (var j = 0; j < ASPECTS.length; j++) {
      if (ASPECTS[j].value.indexOf(prefix) === 0) return ASPECTS[j];
    }
    return ASPECTS[0];
  }
  ux.findAspect = findAspect;

  function calcResolution(aspectVal, megapixels) {
    var a = findAspect(aspectVal);
    var mp = Math.max(0.1, Math.min(4.0, Number(megapixels) || 0.7));
    var mult = 32;
    var totalPx = mp * 1024 * 1024;
    var scale = Math.sqrt(totalPx / (a.w * a.h));
    var width = Math.max(mult, Math.round((a.w * scale) / mult) * mult);
    var height = Math.max(mult, Math.round((a.h * scale) / mult) * mult);
    return { width: width, height: height, aspect: a.label.split(' ')[0], mp: mp };
  }
  ux.calcResolution = calcResolution;

  function alignFrames(seconds, fps) {
    fps = Math.max(1, Number(fps) || 24);
    var n = Math.max(5, Math.round(Math.max(0.1, Number(seconds) || 0.1) * fps));
    var rem = ((5 - (n % 17)) % 17 + 17) % 17;
    return n + rem;
  }
  ux.alignFrames = alignFrames;

  var RULER_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300];
  function pickRulerStep(pxPerSec) {
    var major = RULER_STEPS[RULER_STEPS.length - 1];
    for (var i = 0; i < RULER_STEPS.length; i++) {
      if (RULER_STEPS[i] * pxPerSec >= 60) { major = RULER_STEPS[i]; break; }
    }
    var subs = major >= 60 ? [10, 15, 30] : major >= 10 ? [1, 2, 5] : [0.5, 1];
    var minor = major;
    for (var j = 0; j < subs.length; j++) {
      if (subs[j] * pxPerSec >= 8 && major % subs[j] === 0) { minor = subs[j]; break; }
    }
    return { major: major, minor: minor };
  }
  ux.pickRulerStep = pickRulerStep;

  function fmtRuler(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    if (sec < 60) return sec === 0 ? '0' : (sec + 's');
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' + s : String(s));
  }
  ux.fmtRuler = fmtRuler;

  function fmtTimecode(sec) {
    sec = Math.max(0, Number(sec) || 0);
    var m = Math.floor(sec / 60);
    var s = sec - m * 60;
    var sStr = (s < 10 ? '0' : '') + s.toFixed(1);
    return (m < 10 ? '0' : '') + m + ':' + sStr;
  }
  ux.fmtTimecode = fmtTimecode;

  /* ------------------------------------------------------------ 六段式模板 */

  var SIX_SECTION = [
    'subject_definitions:',
    '<Subject 1>（角色名，参考 <Picture 1>）：外貌、年龄、发型、服装、体态与标志物。',
    '',
    'summary:',
    '一句话：本段核心动作 + 主体锁定 + 镜头运动。',
    '',
    'retention_analysis:',
    '<Subject 1>：完全保留 <Picture 1> 的人物外貌、服装与风格特征，跨镜一致。',
    '',
    'detailed_description:',
    '镜头 1（0.0–4.0s）：景别、机位、人物动作、表情细节、场景与光线。',
    '镜头 2（4.0–8.0s）：运镜衔接、情绪推进与环境互动。',
    '',
    'overall_soundscape:',
    '环境声、动作音效、对白或演唱口型细节。',
    '',
    'non_diegetic_music:',
    '无配乐，或写明节奏、乐器与情绪。'
  ].join('\n');
  ux.SIX_SECTION = SIX_SECTION;

  /* ------------------------------------------------------------ 引用解析 & 引用条 */

  var REF_TOKEN_RE = /<(Picture|Video|Audio)\s+(\d+)\s*>|\{\{\s*(mixed|image|img|picture|ref|video|audio|voice)\s*(\d{1,3})\s*\}\}|[（(]\s*(mixed|image|img|picture|ref|video|audio|voice)\s*(\d{1,3})\s*[)）]/gi;

  function parseRefTokens(text) {
    text = String(text == null ? '' : text);
    var out = [], last = 0, m;
    REF_TOKEN_RE.lastIndex = 0;
    while ((m = REF_TOKEN_RE.exec(text))) {
      if (m.index > last) out.push({ text: text.slice(last, m.index) });
      var rawKind = String(m[1] || m[3] || m[5] || '').toLowerCase();
      var idx = Number(m[2] || m[4] || m[6] || 0);
      var kind = (rawKind === 'audio' || rawKind === 'voice') ? 'audio'
        : (rawKind === 'video' ? 'video' : 'picture');
      out.push({ ref: kind, idx: idx, raw: m[0], start: m.index, end: m.index + m[0].length });
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ text: text.slice(last) });
    return out;
  }
  ux.parseRefTokens = parseRefTokens;

  function refPoolUrl(refs, kind, idx) {
    if (!refs || !(idx >= 1)) return '';
    var arr = kind === 'audio' ? refs.audios : (kind === 'video' ? refs.videos : refs.images);
    return (Array.isArray(arr) && arr[idx - 1]) ? String(arr[idx - 1]) : '';
  }

  function refUsage(text, refs) {
    var toks = parseRefTokens(text);
    var map = {}, order = [];
    toks.forEach(function (tk) {
      if (!tk || tk.text != null) return;
      var key = tk.ref + ':' + tk.idx;
      if (!map[key]) {
        var code = (tk.ref === 'audio' ? 'A' : tk.ref === 'video' ? 'V' : 'P') + tk.idx;
        map[key] = { kind: tk.ref, idx: tk.idx, code: code, url: refPoolUrl(refs, tk.ref, tk.idx), n: 0 };
        order.push(map[key]);
      }
      map[key].n += 1;
    });
    var lack = order.filter(function (x) { return !x.url; }).length;
    return { list: order, lack: lack };
  }
  ux.refUsage = refUsage;

  function refBarHtml(text, refs, idxAttr) {
    var u = refUsage(text, refs);
    if (!u.list.length) return '';
    var chips = u.list.map(function (x) {
      var miss = !x.url;
      var tip = miss
        ? (x.code + ' 缺少素材：正文引用了第 ' + x.idx + ' 份素材，请先补齐')
        : ('点击插入 ' + (x.kind === 'audio' ? '<Audio ' : x.kind === 'video' ? '<Video ' : '<Picture ') +
            x.idx + '> · Shift+点击定位（共 ' + x.n + ' 处）');
      var inner;
      if (miss) inner = '<span class="lfd-rb-ico">?</span>';
      else if (x.kind === 'picture') {
        inner = '<img src="' + esc(thumb(x.url, 64)) + '" data-zoom-src="' + esc(x.url) + '" data-zoom-code="' +
          esc(x.code) + '" alt="" draggable="false">';
      } else {
        inner = '<span class="lfd-rb-ico">' + (x.kind === 'audio' ? '♪' : '▶') + '</span>';
      }
      return '<span class="lfd-rb' + (miss ? ' is-missing' : '') + '" data-lfd-ux="refhit" data-idx="' +
        esc(idxAttr) + '" data-kind="' + x.kind + '" data-num="' + x.idx + '" title="' + esc(tip) + '">' +
        inner + '<em>' + x.code + '</em><b>×' + x.n + '</b></span>';
    }).join('');
    return '<span class="lfd-rb-label">引用</span>' + chips +
      (u.lack ? '<span class="lfd-rb-warn">缺 ' + u.lack + ' 份</span>' : '');
  }
  ux.refBarHtml = refBarHtml;

  /* ------------------------------------------------------------ 悬停放大预览 */

  var zoom = { el: null, url: '', x: 0, y: 0 };
  function ensureZoom() {
    if (zoom.el) return zoom.el;
    var el = document.createElement('div');
    el.className = 'lfd-zoom';
    el.hidden = true;
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<img alt="" draggable="false"><span class="lfd-zoom-tag"></span>';
    document.body.appendChild(el);
    zoom.el = el;
    return el;
  }
  function placeZoom() {
    var el = zoom.el;
    if (!el || el.hidden) return;
    var W = el.offsetWidth || 240, H = el.offsetHeight || 240;
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var px = zoom.x + 18, py = zoom.y + 18;
    if (px + W > vw - 8) px = Math.max(8, zoom.x - W - 18);
    if (py + H > vh - 8) py = Math.max(8, vh - H - 8);
    el.style.left = Math.round(px) + 'px';
    el.style.top = Math.round(py) + 'px';
  }
  function showZoom(url, code, x, y) {
    if (!url) { hideZoom(); return; }
    var el = ensureZoom();
    var img = el.querySelector('img');
    var tag = el.querySelector('.lfd-zoom-tag');
    var fresh = el.hidden || zoom.url !== url;
    zoom.x = x; zoom.y = y;
    if (zoom.url !== url) {
      zoom.url = url;
      img.src = url;
      img.onload = function () { if (!el.hidden && zoom.url === url) placeZoom(); };
    }
    tag.textContent = (code ? code + ' · ' : '') + '参考图预览';
    el.hidden = false;
    if (fresh) placeZoom();
  }
  function hideZoom() {
    if (zoom.el && !zoom.el.hidden) zoom.el.hidden = true;
    zoom.url = '';
  }
  ux.showZoom = showZoom;
  ux.hideZoom = hideZoom;

  /* ------------------------------------------------------------ 正文缩略图胶囊覆盖层 */

  var mirror = null;
  var chipMap = typeof WeakMap === 'function' ? new WeakMap() : null;

  function syncPromptChips(wrap, refs) {
    if (!wrap) return;
    var ta = wrap.querySelector('textarea');
    var layer = wrap.querySelector('.lfd-ovl');
    if (!ta || !layer) return;
    var text = ta.value || '';
    var toks = parseRefTokens(text);
    var back = wrap.querySelector('.lfd-token-back');
    if (back) back.style.width = ta.clientWidth + 'px';
    if (!toks.some(function (t) { return t && t.text == null; })) {
      layer.hidden = true;
      if (layer.innerHTML) layer.innerHTML = '';
      if (chipMap) chipMap.set(ta, []);
      return;
    }
    if (!mirror) {
      mirror = document.createElement('div');
      mirror.className = 'lfd-ovl-mirror';
      document.body.appendChild(mirror);
    }
    var cs = getComputedStyle(ta);
    ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight',
      'letterSpacing', 'wordSpacing', 'textIndent', 'tabSize', 'textTransform']
      .forEach(function (k) { mirror.style[k] = cs[k]; });
    mirror.style.padding = cs.padding;
    mirror.style.width = ta.clientWidth + 'px';
    if (ta.clientWidth < 20) return;
    mirror.innerHTML = toks.map(function (t) {
      return t.text != null ? esc(t.text) : '<span class="lfd-m-tk">' + esc(t.raw) + '</span>';
    }).join('');
    var mr = mirror.getBoundingClientRect();
    var sb = ta.scrollTop || 0;
    var viewH = ta.clientHeight;
    var bleed = Math.max(1, Math.round((parseFloat(cs.fontSize) || 12) * 0.16));
    var spans = mirror.querySelectorAll('.lfd-m-tk');
    var k = 0, html = '', hits = [];
    toks.forEach(function (t) {
      if (t.text != null) return;
      var sp = spans[k++];
      if (!sp) return;
      var rects = sp.getClientRects();
      if (!rects.length) return;
      var url = refPoolUrl(refs, t.ref, t.idx);
      var code = (t.ref === 'audio' ? 'A' : t.ref === 'video' ? 'V' : 'P') + t.idx;
      var miss = !url;
      var inner = miss ? '<i>?</i>'
        : (t.ref === 'picture'
          ? '<img src="' + esc(thumb(url, 48)) + '" alt="" draggable="false">'
          : '<i>' + (t.ref === 'audio' ? '♪' : '▶') + '</i>');
      for (var ri = 0; ri < rects.length; ri++) {
        var r = rects[ri];
        var left = r.left - mr.left - bleed;
        var w = r.width + bleed * 2;
        var top = r.top - mr.top - sb;
        if (left + w < 0 || left > ta.clientWidth || top + r.height < 0 || top > viewH) continue;
        hits.push({ left: left, top: top, w: w, h: r.height, url: url, code: code, kind: t.ref });
        var face = ri ? '' : (inner + '<b>' + code + '</b>');
        html += '<span class="lfd-oc' + (miss ? ' is-missing' : '') + ' kind-' + t.ref +
          '" style="left:' + left.toFixed(1) + 'px;top:' + top.toFixed(1) + 'px;width:' +
          w.toFixed(1) + 'px;height:' + r.height.toFixed(1) + 'px">' + face + '</span>';
      }
    });
    if (chipMap) chipMap.set(ta, hits);
    layer.style.width = ta.clientWidth + 'px';
    layer.style.height = viewH + 'px';
    layer.hidden = !html;
    layer.innerHTML = html;
  }
  ux.syncPromptChips = syncPromptChips;

  function chipAt(ta, clientX, clientY) {
    if (!ta || !chipMap) return null;
    var hits = chipMap.get(ta) || [];
    if (!hits.length) return null;
    var tr = ta.getBoundingClientRect();
    var lx = clientX - tr.left - (ta.clientLeft || 0);
    var ly = clientY - tr.top - (ta.clientTop || 0);
    if (lx < 0 || ly < 0 || lx > ta.clientWidth || ly > ta.clientHeight) return null;
    for (var i = 0; i < hits.length; i++) {
      var h = hits[i];
      if (lx >= h.left - 2 && lx <= h.left + h.w + 2 && ly >= h.top - 1 && ly <= h.top + h.h + 1) return h;
    }
    return null;
  }
  ux.chipAt = chipAt;

  /* ------------------------------------------------------------ 插入文本（保留 Ctrl+Z） */

  function insertTextAt(ta, token, replaceStart, replaceEnd) {
    if (!ta) return;
    var wasFocused = document.activeElement === ta;
    ta.focus();
    var val = ta.value || '';
    /* 没聚焦过就点 +P/+V/+A：光标在 0 会把引用插到提示词最前面，改追加到末尾 */
    var s = replaceStart != null ? replaceStart
      : (!wasFocused ? val.length
        : (ta.selectionStart == null ? val.length : ta.selectionStart));
    var e = replaceEnd != null ? replaceEnd : (!wasFocused ? s
      : (ta.selectionEnd == null ? s : ta.selectionEnd));
    var prev = s > 0 ? val.charAt(s - 1) : '';
    var next = e < val.length ? val.charAt(e) : '';
    var padL = (prev && !/\s/.test(prev)) ? ' ' : '';
    var padR = (next && !/\s/.test(next)) ? ' ' : ' ';
    var piece = padL + token + padR;
    try {
      ta.setSelectionRange(s, e);
      if (document.execCommand && document.execCommand('insertText', false, piece)) {
        /* execCommand 不发 input：不补发的话导演台同步不到节点稿，重画就把插入吞掉 */
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
    } catch (err) { /* fallback */ }
    ta.value = val.slice(0, s) + piece + val.slice(e);
    var pos = s + piece.length;
    try { ta.setSelectionRange(pos, pos); } catch (err2) { }
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ux.insertTextAt = insertTextAt;

  function focusRefInTextarea(ta, kind, num) {
    if (!ta || !num) return false;
    var tag = kind === 'audio' ? 'Audio' : (kind === 'video' ? 'Video' : 'Picture');
    var pats = [
      new RegExp('<' + tag + '\\s+' + num + '\\s*>', 'i'),
      new RegExp('\\{\\{\\s*(?:mixed|image|img|picture|ref|video|audio|voice)\\s*' + num + '\\s*\\}\\}', 'i'),
      new RegExp('[（(]\\s*(?:mixed|image|img|picture|ref|video|audio|voice)\\s*' + num + '\\s*[)）]', 'i')
    ];
    for (var i = 0; i < pats.length; i++) {
      var m = pats[i].exec(ta.value || '');
      if (m) {
        ta.focus();
        try { ta.setSelectionRange(m.index, m.index + m[0].length); } catch (e) { }
        return true;
      }
    }
    return false;
  }
  ux.focusRefInTextarea = focusRefInTextarea;

  /* ------------------------------------------------------------ @ 唤起参考素材选择器 */

  var mention = { open: false, ta: null, start: -1, query: '', items: [], sel: 0, dismissed: -1 };
  var mentionEl = null;

  function ensureMention() {
    if (mentionEl) return mentionEl;
    mentionEl = document.createElement('div');
    mentionEl.className = 'lfd-mention';
    mentionEl.hidden = true;
    mentionEl.setAttribute('data-lfd-root', '1');
    mentionEl.addEventListener('pointerdown', function (e) { e.stopPropagation(); e.preventDefault(); });
    mentionEl.addEventListener('mousemove', function (e) {
      var row = e.target && e.target.closest ? e.target.closest('.lfd-mi') : null;
      var img = row && row.querySelector('img[data-zoom-src]');
      if (!img) { hideZoom(); return; }
      showZoom(img.getAttribute('data-zoom-src'), img.getAttribute('data-zoom-code'), e.clientX, e.clientY);
    });
    mentionEl.addEventListener('mouseleave', hideZoom);
    mentionEl.addEventListener('click', function (e) {
      e.stopPropagation();
      var row = e.target && e.target.closest ? e.target.closest('.lfd-mi') : null;
      if (!row) return;
      mention.sel = Number(row.getAttribute('data-mi')) || 0;
      pickMention();
    });
    document.body.appendChild(mentionEl);
    return mentionEl;
  }

  function buildMentionItems(refs) {
    var out = [];
    (refs && refs.images || []).forEach(function (u, i) {
      out.push({ kind: 'picture', idx: i + 1, code: 'P' + (i + 1), name: '参考图 ' + (i + 1),
        token: '<Picture ' + (i + 1) + '>', url: u });
    });
    (refs && refs.videos || []).forEach(function (u, i) {
      out.push({ kind: 'video', idx: i + 1, code: 'V' + (i + 1), name: '参考视频 ' + (i + 1),
        token: '<Video ' + (i + 1) + '>', url: u });
    });
    (refs && refs.audios || []).forEach(function (u, i) {
      out.push({ kind: 'audio', idx: i + 1, code: 'A' + (i + 1), name: '参考音频 ' + (i + 1),
        token: '<Audio ' + (i + 1) + '>', url: u });
    });
    return out;
  }

  function renderMentionBox() {
    var box = ensureMention();
    var items = mention.items;
    var q = mention.query;
    var head = '<div class="lfd-mh">插入参考素材' + (q ? (' · 匹配「' + esc(q) + '」') : '') +
      '<span>' + items.length + ' 份</span></div>';
    var body = items.length ? '<div class="lfd-ml">' + items.map(function (it, i) {
      var th = it.kind === 'picture'
        ? '<img src="' + esc(thumb(it.url, 72)) + '" data-zoom-src="' + esc(it.url) + '" data-zoom-code="' +
            esc(it.code) + '" alt="" draggable="false">'
        : '<span class="lfd-mi-ico">' + (it.kind === 'audio' ? '♪' : '▶') + '</span>';
      return '<div class="lfd-mi' + (i === mention.sel ? ' sel' : '') + '" data-mi="' + i + '">' +
        '<span class="lfd-mi-th">' + th + '</span>' +
        '<b class="lfd-mi-code">' + it.code + '</b>' +
        '<span class="lfd-mi-name">' + esc(it.name) + '</span>' +
        '<code class="lfd-mi-tok">' + esc(it.token) + '</code></div>';
    }).join('') + '</div>'
      : '<div class="lfd-me">当前素材组没有可引用的参考素材；先在左侧添加参考图。</div>';
    box.innerHTML = head + body + '<div class="lfd-mf"><span>↑↓ 选择 · Enter 插入 · Esc 关闭</span></div>';
    box.hidden = false;
    var ta = mention.ta;
    if (!ta) return;
    var r = ta.getBoundingClientRect();
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var w = Math.min(Math.max(280, Math.round(r.width * 0.56)), 380);
    box.style.width = w + 'px';
    var h = Math.min(box.offsetHeight || 210, 260);
    var left = Math.min(Math.max(8, r.left + 12), Math.max(8, vw - w - 8));
    var anchorTop = Math.max(8, Math.min(vh - 8, r.top));
    var anchorBot = Math.max(8, Math.min(vh - 8, r.bottom));
    var top = anchorTop - h - 6;
    if (top < 8) top = anchorBot + 6;
    if (top + h > vh - 8) top = Math.max(8, vh - h - 10);
    box.style.left = Math.round(left) + 'px';
    box.style.top = Math.round(top) + 'px';
  }

  function closeMention(dismissAt) {
    mention.open = false;
    mention.items = [];
    mention.sel = 0;
    if (typeof dismissAt === 'number') mention.dismissed = dismissAt;
    if (mentionEl) { mentionEl.hidden = true; mentionEl.innerHTML = ''; }
    hideZoom();
  }
  ux.closeMention = closeMention;

  function pickMention() {
    var it = mention.items[mention.sel];
    var ta = mention.ta;
    if (!it || !ta) return;
    var caret = ta.selectionEnd == null ? (ta.value || '').length : ta.selectionEnd;
    var start = mention.start >= 0 ? mention.start : caret;
    closeMention();
    insertTextAt(ta, it.token, start, caret);
  }

  function syncMention(ta, refs) {
    if (!ta) { closeMention(); return; }
    var text = ta.value || '';
    var caret = ta.selectionStart == null ? text.length : ta.selectionStart;
    if (caret !== (ta.selectionEnd == null ? caret : ta.selectionEnd)) { closeMention(); return; }
    var i = caret - 1, q = '', found = -1;
    while (i >= 0 && caret - i <= 20) {
      var ch = text.charAt(i);
      if (ch === '@' || ch === '＠') { found = i; break; }
      if (/[\s\u3000]/.test(ch)) break;
      q = ch + q;
      i--;
    }
    if (found < 0) {
      mention.dismissed = -1;
      closeMention();
      return;
    }
    if (mention.dismissed === found) return;
    var all = buildMentionItems(refs);
    var ql = q.toLowerCase();
    var items = all.filter(function (it) {
      return !ql || (it.code + ' ' + it.idx + ' ' + it.name + ' ' + it.token).toLowerCase().indexOf(ql) >= 0;
    });
    mention.open = true;
    mention.ta = ta;
    mention.start = found;
    mention.query = q;
    mention.items = items;
    if (mention.sel >= items.length) mention.sel = 0;
    renderMentionBox();
  }
  ux.syncMention = syncMention;

  function handleMentionKey(ev) {
    if (!mention.open) return false;
    if (ev.key === 'ArrowDown' && mention.items.length) {
      ev.preventDefault();
      mention.sel = (mention.sel + 1) % mention.items.length;
      renderMentionBox();
      return true;
    }
    if (ev.key === 'ArrowUp' && mention.items.length) {
      ev.preventDefault();
      mention.sel = (mention.sel - 1 + mention.items.length) % mention.items.length;
      renderMentionBox();
      return true;
    }
    if ((ev.key === 'Enter' || ev.key === 'Tab') && mention.items.length) {
      ev.preventDefault();
      pickMention();
      return true;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeMention(mention.start);
      return true;
    }
    return false;
  }
  ux.handleMentionKey = handleMentionKey;

  /* ------------------------------------------------------------ AI 提示词动作 + 撤销 */

  var aiUndo = {};   /* key -> [prevText...] */
  var aiAgentsCache = null;

  function loadAiAgents(force) {
    var now = Date.now();
    if (!force && aiAgentsCache && now - aiAgentsCache.at < 60000) return Promise.resolve(aiAgentsCache.list);
    return fetch('/api/prompt-models', { cache: 'no-store' }).then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (box) {
      var rows = box && Array.isArray(box.models) ? box.models : null;
      if (rows) {
        var list = rows.filter(function (m) { return m && m.provider && m.model; }).map(function (m) {
          return {
            provider: String(m.provider),
            model: String(m.model),
            label: String(m.label || (m.provider + ' · ' + m.model)),
            prompt_only: !!m.prompt_only
          };
        });
        aiAgentsCache = { at: now, list: list };
        return list;
      }
      return fetch('/api/agents').then(function (r) { return r.ok ? r.json() : {}; }).then(function (b2) {
        var list2 = [];
        ((b2 && b2.agents) || []).forEach(function (a) {
          if (!a || !a.id || a.enabled === false || a.supported === false) return;
          (a.models || []).slice(0, 3).forEach(function (m) {
            list2.push({ provider: a.id, model: String(m), label: String(a.name || a.id) + ' · ' + m });
          });
        });
        aiAgentsCache = { at: now, list: list2 };
        return list2;
      });
    }).catch(function () { return []; });
  }

  function preferredAiModel(list, node) {
    var rows = Array.isArray(list) ? list : [];
    var np = node && node.aiProvider ? String(node.aiProvider) : '';
    var nm = node && node.aiModel ? String(node.aiModel) : '';
    if (np && nm) {
      for (var j = 0; j < rows.length; j++) {
        if (rows[j].provider === np && rows[j].model === nm) return rows[j];
      }
    }
    var saved = '';
    try { saved = localStorage.getItem('cpa.model') || ''; } catch (e) { }
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].provider + '/' + rows[i].model === saved) return rows[i];
    }
    return rows[0] || null;
  }

  function saveAiModel(provider, model) {
    if (!provider || !model) return;
    try { localStorage.setItem('cpa.model', String(provider) + '/' + String(model)); } catch (e) { }
  }
  ux.loadAiAgents = loadAiAgents;
  ux.preferredAiModel = preferredAiModel;
  ux.saveAiModel = saveAiModel;

  function pushUndo(key, text) {
    if (!key) return;
    if (!aiUndo[key]) aiUndo[key] = [];
    var arr = aiUndo[key];
    if (!arr.length || arr[arr.length - 1] !== text) arr.push(text);
    if (arr.length > 10) arr.shift();
  }
  function popUndo(key) {
    var arr = aiUndo[key];
    return arr && arr.length ? arr.pop() : null;
  }
  function hasUndo(key) { return !!(aiUndo[key] && aiUndo[key].length); }
  ux.pushUndo = pushUndo;
  ux.popUndo = popUndo;
  ux.hasUndo = hasUndo;

  /* 素材池 {images,videos,audios} → /api/prompt-tasks 契约的扁平数组 [{kind,url}]：
     后端 prompt_materials.collect 只认 list（对象形状会被当成空清单，参考图送不到模型眼前）。 */
  function refsToRows(refs) {
    var rows = [];
    refs = refs || {};
    (refs.images || []).forEach(function (u) { if (u) rows.push({ kind: 'picture', url: String(u) }); });
    (refs.videos || []).forEach(function (u) { if (u) rows.push({ kind: 'video', url: String(u) }); });
    (refs.audios || []).forEach(function (u) { if (u) rows.push({ kind: 'audio', url: String(u) }); });
    return rows;
  }
  ux.refsToRows = refsToRows;

  /* 通用单次提示词改写（/api/prompt-tasks 契约，与基线 h3-canvas.js 同口径）：
     正文字段叫 prompt（旧版发 text 后端读不到 → 400「提示词是空的」）。返回改写后的文本，
     不碰任何 textarea —— 导演台逐段 AI 配词与单段 AI 按钮共用这一份。 */
  function aiRewrite(opts) {
    var o = opts || {};
    var pickP = (o.provider && o.model)
      ? Promise.resolve({ provider: String(o.provider), model: String(o.model) })
      : loadAiAgents().then(function (list) { return preferredAiModel(list); });
    return pickP.then(function (pick) {
      if (!pick) throw new Error('还没配置 AI 助手大模型（先在设置 → AI 助手里配一个）');
      var body = {
        task: o.task || 'expand',
        target: 'h3',
        prompt: String(o.text || ''),
        lang: o.lang || 'auto',
        provider: pick.provider,
        model: pick.model,
        refs: refsToRows(o.refs)
      };
      if (o.seconds) body.seconds = o.seconds;
      if (o.aspect) body.aspect = o.aspect;
      if (o.extra) body.extra = String(o.extra);
      if (o.source) body.source = String(o.source);
      return window.TingyinAPI.postJson('/api/prompt-tasks', body);
    }).then(function (res) {
      var out = String((res && (res.text || res.result)) || '').trim();
      if (!out) throw new Error('模型没有返回改写结果');
      return out;
    });
  }
  ux.aiRewrite = aiRewrite;

  function runAiPrompt(opts) {
    var ta = opts.ta;
    var act = opts.act;
    var undoKey = opts.undoKey;
    var refs = opts.refs || {};
    var full = String(ta && ta.value || '');
    var s0 = ta && ta.selectionStart != null ? ta.selectionStart : 0;
    var s1 = ta && ta.selectionEnd != null ? ta.selectionEnd : 0;
    var hasSel = s1 > s0;
    var chunk = hasSel ? full.slice(s0, s1) : full;
    /* 段提示词为空 = 沿用公共统一提示词（导演台默认态）。后端 /api/prompt-tasks 不接受空
       prompt（400「提示词是空的」），空段时用公共词作文本源，AI 改写完落到本段覆盖。 */
    if (!chunk.trim() && opts.fallbackText) chunk = String(opts.fallbackText);
    if (!chunk.trim()) {
      toast('先写点描述或挂上参考图再用 AI 改写', true);
      return Promise.resolve(null);
    }
    return aiRewrite({
      text: chunk, task: act, refs: refs,
      seconds: opts.seconds, aspect: opts.aspect,
      provider: opts.provider, model: opts.model,
      extra: opts.extra, lang: opts.lang
    })
      .then(function (out) {
        pushUndo(undoKey, full);
        var nextVal = hasSel ? (full.slice(0, s0) + out + full.slice(s1)) : out;
        if (ta) {
          ta.value = nextVal;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        toast('AI 改写完成（可点「撤销」回退）');
        return nextVal;
      });
  }
  ux.runAiPrompt = runAiPrompt;

  /* ------------------------------------------------------------ 视频模型预设缓存 */

  var videoPresets = null;
  var videoPresetsLoading = false;
  function loadVideoPresets(cb) {
    if (videoPresets) { if (cb) cb(videoPresets); return; }
    if (videoPresetsLoading) return;
    videoPresetsLoading = true;
    fetch('/api/gen/models/presets', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        videoPresetsLoading = false;
        if (data && Array.isArray(data.groups)) {
          videoPresets = data;
          if (cb) cb(data);
          try { document.dispatchEvent(new CustomEvent('lfd:models')); } catch (e) { }
        }
      })
      .catch(function () { videoPresetsLoading = false; });
  }
  function localVideoWorkflows() {
    if (!videoPresets || !Array.isArray(videoPresets.groups)) return [];
    var seen = {}, out = [];
    videoPresets.groups.forEach(function (g) {
      (g.models || []).forEach(function (m) {
        if (!m || !m.local || !m.workflow || seen[m.workflow]) return;
        seen[m.workflow] = 1;
        out.push({ id: m.id, label: m.label, workflow: m.workflow, purpose: g.id || '', group: g.name || '' });
      });
    });
    return out;
  }
  ux.loadVideoPresets = loadVideoPresets;
  ux.localVideoWorkflows = localVideoWorkflows;

  /* ------------------------------------------------------------ 母带音频跟听播放器 */

  var aud = { el: null, url: '', raf: 0, onTick: null, onEnd: null };
  function ensureAudio(url) {
    if (!url) return null;
    if (!aud.el) {
      aud.el = document.createElement('audio');
      aud.el.preload = 'metadata';
      aud.el.addEventListener('ended', function () {
        stopAudioLoop();
        if (aud.onEnd) aud.onEnd();
      });
    }
    if (aud.url !== url) {
      aud.url = url;
      aud.el.src = url;
    }
    return aud.el;
  }
  function stopAudioLoop() {
    if (aud.raf) { cancelAnimationFrame(aud.raf); aud.raf = 0; }
  }
  function startAudioLoop() {
    stopAudioLoop();
    var step = function () {
      if (!aud.el || aud.el.paused) { aud.raf = 0; return; }
      if (aud.onTick) aud.onTick(aud.el.currentTime || 0);
      aud.raf = requestAnimationFrame(step);
    };
    aud.raf = requestAnimationFrame(step);
  }
  ux.audioToggle = function (url, startSec, onTick, onEnd) {
    var el = ensureAudio(url);
    if (!el) return false;
    aud.onTick = onTick; aud.onEnd = onEnd;
    if (!el.paused) { el.pause(); stopAudioLoop(); return false; }
    try { el.currentTime = Math.max(0, Number(startSec) || 0); } catch (e) { }
    var p = el.play();
    if (p && p.catch) p.catch(function () { toast('音频无法播放', true); });
    startAudioLoop();
    return true;
  };
  ux.audioSeek = function (url, sec) {
    if (!aud.el || aud.url !== url) return;
    try { aud.el.currentTime = Math.max(0, Number(sec) || 0); } catch (e) { }
  };
  ux.audioStop = function () {
    stopAudioLoop();
    if (aud.el && !aud.el.paused) { try { aud.el.pause(); } catch (e) { } }
  };
  ux.audioPlaying = function () { return !!(aud.el && !aud.el.paused); };
})();
