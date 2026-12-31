/* canvas-upscale-dialog.js —— 统一超分放大面板（单弹窗选模型 + 倍率/自定义 + 参数 + 分辨率预览 + 批量）
 *
 * 解决旧两级弹窗（siteChoose 弹两次）的 6 个痛点：
 *   1. 单弹窗一站式配置：选模型 / 选倍率 / 调参数同屏切换，不用取消重来；
 *   2. 实时输出分辨率预览（原像素 → 预计输出像素 + >4K 显存提醒）；
 *   3. 连续长边模型（如 VOSR2 + SeedVR2）支持自定义倍数或目标长边（自动 64 对齐）；
 *      带可调旋钮的模型（如 Kandinsky ImageSR 的创意强度）自动露出滑块；
 *   4. 同族按倍率拆分的工作流（如 RelayVSR 2x + RelayVSR 4x）自动合并为一张模型卡 + 2×/4× 切换；
 *   5. 按图片/视频分组记住上次配置，支持右键「快速放大（上次：…）」一键复用；
 *   6. 支持单节点与多选批量放大（nodeIds 数组）。
 */
(function () {
  'use strict';

  var STORAGE_PREFIX = 'tingyin.upscale.last.';
  var mask = null;
  var cur = null;

  function esc(s) {
    if (window.TingyinDOM && typeof window.TingyinDOM.esc === 'function') {
      return window.TingyinDOM.esc(s);
    }
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function toast(msg, bad) {
    if (window.__h3 && typeof window.__h3.toast === 'function') {
      window.__h3.toast(msg, !!bad);
    }
  }

  function linksApi() { return window.__toolLinks || null; }

  /* -------------------------- 记住上次配置 -------------------------- */
  function loadLast(group) {
    try {
      var raw = localStorage.getItem(STORAGE_PREFIX + group);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function saveLast(group, data) {
    try {
      localStorage.setItem(STORAGE_PREFIX + group, JSON.stringify(data));
    } catch (e) { }
  }

  /* -------------------------- 同族工作流合并 -------------------------- */
  /* 把按倍率拆成两条的同族工作流（如 builtin/vsr-relayvsr-x2 + builtin/vsr-relayvsr-x4）
     归成一张模型卡，用户切 2× / 4× 时自动路由到对应模板。 */
  function splitScaleSuffix(id) {
    var m = String(id || '').match(/^(.*)[-_]x(\d+)$/i);
    if (m) return { base: m[1], factor: Number(m[2]) };
    m = String(id || '').match(/^(.*)[-_](\d+)x$/i);
    if (m) return { base: m[1], factor: Number(m[2]) };
    return null;
  }

  function familyLabelOf(view, isSplit) {
    var api = linksApi();
    var name = api && api.appName ? api.appName(view) : String(view.label || view.id || '');
    name = name.replace(/[（(][^）)]*[倍x×][^）)]*[）)]\s*$/i, '').trim();
    if (isSplit) {
      name = name.replace(/\s*\d+\s*[x×]\s*$/i, '').replace(/\s*[x×]\s*\d+\s*$/i, '').trim();
    }
    return name || String(view.label || view.id || '');
  }

  function tagOf(view, bound) {
    var text = String((view && (view.label + ' ' + view.note)) || '');
    if (bound) return { text: '默认', cls: 'def' };
    if (/快档|极速|Flash/i.test(text)) return { text: '最快', cls: '' };
    if (/均衡|Relay/i.test(text)) return { text: '均衡', cls: '' };
    if (/细节|SeedVR|重建/i.test(text)) return { text: '重细节', cls: '' };
    return null;
  }

  function buildFamilies(views) {
    var groups = Object.create(null);
    var order = [];
    (views || []).forEach(function (v) {
      var split = !(v.tiers && v.tiers.length) ? splitScaleSuffix(v.id) : null;
      var key = split ? ('fam:' + split.base) : ('id:' + v.id);
      if (!groups[key]) {
        groups[key] = { key: key, members: [], split: !!split };
        order.push(key);
      }
      groups[key].members.push({ view: v, factor: split ? split.factor : 0 });
    });
    return order.map(function (key) {
      var g = groups[key];
      if (g.split && g.members.length > 1) {
        g.members.sort(function (a, b) { return a.factor - b.factor; });
        var primary = g.members.filter(function (m) { return m.view.bound; })[0] || g.members[0];
        var anyBound = g.members.some(function (m) { return m.view.bound; });
        return {
          key: key,
          label: familyLabelOf(primary.view, true),
          note: primary.view.note || primary.view.tip || '',
          bound: anyBound,
          tag: tagOf(primary.view, anyBound),
          merged: true,
          subTiers: g.members.map(function (m) {
            return {
              value: String(m.factor),
              label: m.factor + ' 倍',
              factor: m.factor,
              view: m.view
            };
          }),
          view: primary.view
        };
      }
      var v = g.members[0].view;
      return {
        key: 'id:' + v.id,
        label: familyLabelOf(v, false),
        note: v.note || v.tip || '',
        bound: !!v.bound,
        tag: tagOf(v, !!v.bound),
        merged: false,
        subTiers: null,
        view: v
      };
    });
  }

  /* -------------------------- 源尺寸探测 & 预览计算 -------------------------- */
  function firstNodeUrl(nodeIds) {
    var mt = window.__mt;
    if (!mt || typeof mt.finalUrl !== 'function') return '';
    for (var i = 0; i < (nodeIds || []).length; i++) {
      var u = mt.finalUrl(nodeIds[i]);
      if (u) return u;
    }
    return '';
  }

  function probeSize(url) {
    if (!url) return Promise.resolve(null);
    return fetch('/api/media-size?url=' + encodeURIComponent(url))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { return (d && d.width > 0 && d.height > 0) ? { w: d.width, h: d.height } : null; })
      .catch(function () { return null; });
  }

  function snapStep(val, range) {
    var lo = Number(range.min) || 512;
    var hi = Number(range.max) || 8192;
    var step = Number(range.step) || 64;
    var n = Math.round(Number(val) / step) * step;
    return Math.max(lo, Math.min(hi, n));
  }

  function activeChoice(st) {
    var fam = st.families[st.famIdx] || st.families[0];
    if (!fam) return null;
    if (fam.merged && fam.subTiers) {
      var sub = fam.subTiers[st.tierIdx] || fam.subTiers[0];
      return {
        fam: fam, view: sub.view, tier: '', factor: sub.factor,
        longSide: 0, tierLabel: sub.label, isCustom: false
      };
    }
    var view = fam.view;
    var tiers = view.tiers || [];
    if (st.useCustom && view.tier_range) {
      var px = snapStep(st.customPx || view.tier_range.default || 4096, view.tier_range);
      return {
        fam: fam, view: view, tier: px, factor: 0,
        longSide: px, tierLabel: '自定义 ' + px + 'px', isCustom: true
      };
    }
    if (!tiers.length) {
      return { fam: fam, view: view, tier: '', factor: 0, longSide: 0, tierLabel: '固定档', isCustom: false };
    }
    var val = tiers[st.tierIdx] !== undefined ? tiers[st.tierIdx] : tiers[0];
    var api = linksApi();
    var tLabel = api && api.tierLabel ? api.tierLabel(val, view.tiers_kind, view.tier_labels) : String(val);
    if (view.tiers_kind === 'long_side') {
      return {
        fam: fam, view: view, tier: val, factor: 0,
        longSide: Number(val) || 0, tierLabel: tLabel, isCustom: false
      };
    }
    var num = Number(String(val).replace(/^x/i, '')) || 0;
    return {
      fam: fam, view: view, tier: val, factor: num,
      longSide: 0, tierLabel: tLabel, isCustom: false
    };
  }

  function predictSize(src, ch) {
    if (!src || !ch) return null;
    var w = src.w, h = src.h;
    if (ch.longSide > 0) {
      var longest = Math.max(w, h);
      if (!longest) return null;
      var k = ch.longSide / longest;
      return { w: Math.round(w * k), h: Math.round(h * k) };
    }
    if (ch.factor > 0) {
      return { w: Math.round(w * ch.factor), h: Math.round(h * ch.factor) };
    }
    return null;
  }

  function kTag(w, h) {
    var m = Math.max(w || 0, h || 0);
    if (!m) return '';
    if (m >= 7000) return '约 8K';
    if (m >= 5600) return '约 6K';
    if (m >= 3600) return '约 4K';
    if (m >= 2400) return '约 2.5K';
    if (m >= 1800) return '约 2K / 1080p';
    return m + 'px';
  }

  /* -------------------------- 弹窗 DOM & 渲染 -------------------------- */
  function ensureDom() {
    if (mask) return;
    mask = document.createElement('div');
    mask.className = 'up-mask';
    mask.hidden = true;
    mask.innerHTML = '<div class="up-card" role="dialog" aria-modal="true">'
      + '<div class="up-head"><b data-up-title></b><span class="up-badge" data-up-badge hidden></span>'
      + '<span class="up-grow"></span><button type="button" class="up-x" data-up-close aria-label="关闭">✕</button></div>'
      + '<div class="up-body" data-up-body></div>'
      + '<div class="up-foot">'
      + '<button type="button" class="up-btn" data-up-close>取消</button>'
      + '<button type="button" class="up-btn primary" data-up-go>开始放大</button>'
      + '</div></div>';
    document.body.appendChild(mask);
    mask.addEventListener('click', onClick);
    mask.addEventListener('input', onInput);
    document.addEventListener('keydown', onKey, true);
  }

  function initKnobs(st) {
    var ch = activeChoice(st);
    var knobs = (ch && ch.view && ch.view.knobs) || [];
    knobs.forEach(function (k) {
      if (st.knobVals[k.key] === undefined) st.knobVals[k.key] = k.default;
    });
  }

  function paint() {
    if (!mask || !cur) return;
    var st = cur;
    initKnobs(st);
    var ch = activeChoice(st);
    var title = st.title || (st.isVideo ? '视频高清放大' : '图片高清放大');
    mask.querySelector('[data-up-title]').textContent = title;
    var badge = mask.querySelector('[data-up-badge]');
    if (st.nodeIds.length > 1) {
      badge.hidden = false;
      badge.textContent = '批量 ' + st.nodeIds.length + ' 个节点';
    } else {
      badge.hidden = true;
    }

    var modelsHtml = st.families.map(function (f, i) {
      var tag = f.tag ? '<i class="up-tag ' + f.tag.cls + '">' + esc(f.tag.text) + '</i>' : '';
      return '<button type="button" class="up-model' + (i === st.famIdx ? ' on' : '') + '" data-up-fam="' + i + '">'
        + '<span class="up-model-top"><b>' + esc(f.label) + '</b>' + tag + '</span>'
        + '<small>' + esc(f.note || '点击选择该工作流') + '</small>'
        + '</button>';
    }).join('');

    /* 倍率 / 目标长边区 */
    var fam = ch.fam;
    var view = ch.view;
    var api = linksApi();
    var tierSection = '';
    if (fam.merged && fam.subTiers) {
      var pills = fam.subTiers.map(function (sub, idx) {
        return '<button type="button" class="up-pill' + (idx === st.tierIdx ? ' on' : '') + '"'
          + ' data-up-tier="' + idx + '">' + esc(sub.label) + '</button>';
      }).join('');
      tierSection = '<div class="up-sec"><div class="up-sec-label"><span>放大倍数</span>'
        + '<span class="up-sec-sub">自动切换对应倍率权重</span></div>'
        + '<div class="up-pills">' + pills + '</div></div>';
    } else if ((view.tiers || []).length || view.tier_range) {
      var isLong = view.tiers_kind === 'long_side';
      var pills2 = (view.tiers || []).map(function (val, idx) {
        var lbl = api && api.tierLabel ? api.tierLabel(val, view.tiers_kind, view.tier_labels) : String(val);
        var on = !st.useCustom && idx === st.tierIdx;
        return '<button type="button" class="up-pill' + (on ? ' on' : '') + '"'
          + ' data-up-tier="' + idx + '">' + esc(lbl) + '</button>';
      }).join('');
      var customBlock = '';
      if (view.tier_range) {
        var r = view.tier_range;
        pills2 += '<button type="button" class="up-pill' + (st.useCustom ? ' on' : '') + '"'
          + ' data-up-custom="1">自定义</button>';
        var curPx = snapStep(st.customPx || r.default || 4096, r);
        var srcLong = st.srcSize ? Math.max(st.srcSize.w, st.srcSize.h) : 0;
        var curMult = srcLong ? (Math.round((curPx / srcLong) * 10) / 10) : 2;
        customBlock = '<div class="up-custom"' + (st.useCustom ? '' : ' hidden') + '>'
          + '<label>目标长边 <input type="number" data-up-px min="' + r.min + '" max="' + r.max
          + '" step="' + r.step + '" value="' + curPx + '"> px</label>'
          + (srcLong ? ('<label>或按倍数 <input type="number" data-up-mult min="1" max="8" step="0.5" value="'
            + curMult + '"> ×</label>') : '')
          + '<span class="up-custom-hint">范围 ' + r.min + '–' + r.max + '（步长 ' + r.step + '）</span>'
          + '</div>';
      }
      tierSection = '<div class="up-sec"><div class="up-sec-label"><span>'
        + (isLong ? '目标长边 / 倍数' : '放大倍数') + '</span>'
        + '<span class="up-sec-sub">' + (view.tier_range ? '支持预设或自定义数值' : '该模型原生倍率档位') + '</span></div>'
        + '<div class="up-pills">' + pills2 + '</div>' + customBlock + '</div>';
    }

    /* 额外旋钮区（如 Kandinsky 的创意强度 c_creativity） */
    var knobsHtml = '';
    var knobs = view.knobs || [];
    if (knobs.length) {
      knobsHtml = '<div class="up-sec"><div class="up-sec-label"><span>细节参数</span>'
        + '<span class="up-sec-sub">可选微调</span></div><div class="up-knobs">'
        + knobs.map(function (k) {
          var v = st.knobVals[k.key] !== undefined ? st.knobVals[k.key] : k.default;
          return '<div class="up-knob"><span>' + esc(k.label) + '</span>'
            + '<input type="range" data-up-knob="' + esc(k.key) + '" min="' + k.min + '" max="' + k.max
            + '" step="' + k.step + '" value="' + v + '">'
            + '<em data-up-kval="' + esc(k.key) + '">' + v + '</em></div>';
        }).join('') + '</div></div>';
    }

    /* 实时输出分辨率预览 */
    var previewHtml = previewInner(st, ch);

    mask.querySelector('[data-up-body]').innerHTML = ''
      + '<div class="up-sec"><div class="up-sec-label"><span>选择超分模型</span>'
      + '<span class="up-sec-sub">共 ' + st.families.length + ' 款可用</span></div>'
      + '<div class="up-models">' + modelsHtml + '</div></div>'
      + tierSection + knobsHtml
      + '<div class="up-preview" data-up-preview>' + previewHtml + '</div>';

    var goBtn = mask.querySelector('[data-up-go]');
    goBtn.textContent = st.nodeIds.length > 1
      ? ('批量放大 ' + st.nodeIds.length + ' 个节点')
      : '开始放大';
  }

  function previewInner(st, ch) {
    var prefix = st.nodeIds.length > 1 ? ('共 ' + st.nodeIds.length + ' 个节点 · 首个 ') : '原素材 ';
    if (!st.srcSize) {
      return '<span>' + (st.probing ? '正在读取源分辨率…' : ('已选：<b>' + esc(ch.fam.label) + ' · ' + esc(ch.tierLabel) + '</b>')) + '</span>';
    }
    var out = predictSize(st.srcSize, ch);
    if (!out) {
      return '<span>' + prefix + '<b>' + st.srcSize.w + ' × ' + st.srcSize.h + '</b> · ' + esc(ch.fam.label) + '</span>';
    }
    var warn = Math.max(out.w, out.h) > 4096
      ? '<span class="up-warn">超过 4K · 显存与耗时较高</span>' : '';
    return '<span>' + prefix + '<b>' + st.srcSize.w + ' × ' + st.srcSize.h + '</b> → 预计输出 <b>'
      + out.w + ' × ' + out.h + '</b>（' + esc(kTag(out.w, out.h)) + '）</span>' + warn;
  }

  function updatePreviewOnly() {
    if (!mask || !cur) return;
    var box = mask.querySelector('[data-up-preview]');
    if (box) box.innerHTML = previewInner(cur, activeChoice(cur));
  }

  /* -------------------------- 提交执行 -------------------------- */
  function submitCurrent() {
    if (!cur) return Promise.resolve(null);
    var st = cur;
    var ch = activeChoice(st);
    if (!ch) return Promise.resolve(null);
    var api = linksApi();
    if (!api || typeof api.run !== 'function') return Promise.resolve(null);

    var extra = {};
    (ch.view.knobs || []).forEach(function (k) {
      if (st.knobVals[k.key] !== undefined) extra[k.key] = Number(st.knobVals[k.key]);
    });
    var summary = ch.fam.label + (ch.tierLabel ? (' · ' + ch.tierLabel) : '');
    saveLast(st.group, {
      familyKey: ch.fam.key,
      viewId: ch.view.id,
      tier: ch.tier,
      useCustom: ch.isCustom,
      customPx: ch.longSide || 0,
      knobVals: extra,
      summary: summary
    });

    var ids = st.nodeIds.slice();
    var resLabel = api.resultLabelOf
      ? api.resultLabelOf(ch.view, ch.tier, '')
      : (ch.fam.label + (ch.tierLabel ? (' · ' + ch.tierLabel) : ''));
    var group = st.group;
    var resolve = st.resolve;
    close(null);

    var jobs = ids.map(function (nid) {
      return api.run(ch.view.slot, nid, {
        app: ch.view,
        tier: ch.tier,
        params: extra,
        resultLabel: resLabel
      }).catch(function (err) {
        toast((err && err.message) || '放大提交失败', true);
        return null;
      });
    });
    if (ids.length > 1) {
      toast('已提交 ' + ids.length + ' 个高清放大任务（' + summary + '）');
    }
    var p = Promise.all(jobs).then(function (arr) {
      return ids.length === 1 ? arr[0] : arr;
    });
    if (resolve) resolve({ group: group, summary: summary, jobs: p });
    return p;
  }

  /* -------------------------- 事件处理 -------------------------- */
  function onClick(e) {
    if (!cur || !mask || mask.hidden) return;
    var t = e.target;
    if (t === mask || (t.closest && t.closest('[data-up-close]'))) {
      close(null);
      return;
    }
    if (t.closest && t.closest('[data-up-go]')) {
      submitCurrent();
      return;
    }
    var famBtn = t.closest && t.closest('[data-up-fam]');
    if (famBtn) {
      cur.famIdx = Number(famBtn.getAttribute('data-up-fam')) || 0;
      cur.tierIdx = 0;
      cur.useCustom = false;
      paint();
      return;
    }
    var tierBtn = t.closest && t.closest('[data-up-tier]');
    if (tierBtn) {
      cur.tierIdx = Number(tierBtn.getAttribute('data-up-tier')) || 0;
      cur.useCustom = false;
      paint();
      return;
    }
    if (t.closest && t.closest('[data-up-custom]')) {
      cur.useCustom = true;
      var ch = activeChoice(cur);
      if (ch && ch.view.tier_range && !cur.customPx) {
        cur.customPx = ch.view.tier_range.default || 4096;
      }
      paint();
    }
  }

  function onInput(e) {
    if (!cur || !mask || mask.hidden) return;
    var t = e.target;
    if (!t || !t.getAttribute) return;
    var ch = activeChoice(cur);
    if (t.hasAttribute('data-up-px') && ch && ch.view.tier_range) {
      cur.customPx = Number(t.value) || ch.view.tier_range.default || 4096;
      var multEl = mask.querySelector('[data-up-mult]');
      if (multEl && cur.srcSize) {
        var sl = Math.max(cur.srcSize.w, cur.srcSize.h);
        if (sl) multEl.value = String(Math.round((cur.customPx / sl) * 10) / 10);
      }
      updatePreviewOnly();
      return;
    }
    if (t.hasAttribute('data-up-mult') && ch && ch.view.tier_range && cur.srcSize) {
      var m = Math.max(0.5, Math.min(8, Number(t.value) || 2));
      var sl2 = Math.max(cur.srcSize.w, cur.srcSize.h);
      cur.customPx = snapStep(sl2 * m, ch.view.tier_range);
      var pxEl = mask.querySelector('[data-up-px]');
      if (pxEl) pxEl.value = String(cur.customPx);
      updatePreviewOnly();
      return;
    }
    var kKey = t.getAttribute('data-up-knob');
    if (kKey) {
      cur.knobVals[kKey] = Number(t.value);
      var outEl = mask.querySelector('[data-up-kval="' + kKey + '"]');
      if (outEl) outEl.textContent = String(t.value);
    }
  }

  function onKey(e) {
    if (!mask || mask.hidden || !cur) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(null);
      return;
    }
    if (e.key === 'Enter' && e.target && e.target.tagName !== 'BUTTON') {
      e.preventDefault();
      e.stopPropagation();
      submitCurrent();
    }
  }

  function close(result) {
    if (!mask) return;
    mask.hidden = true;
    var res = cur && cur.resolve;
    cur = null;
    if (res && result === null) res(null);
  }

  /* -------------------------- 对外 API -------------------------- */
  function open(group, nodeIds, opts) {
    opts = opts || {};
    var ids = Array.isArray(nodeIds) ? nodeIds.filter(Boolean) : (nodeIds ? [nodeIds] : []);
    if (!ids.length) return Promise.resolve(null);
    var api = linksApi();
    if (!api || typeof api.load !== 'function' || typeof api.viewsOf !== 'function') {
      toast('工具配置还没加载，刷新后再试', true);
      return Promise.resolve(null);
    }
    return api.load().then(function () {
      var views = api.viewsOf(group);
      if (!views.length) {
        throw new Error(opts.empty || '还没有可用的超分工作流：去「设置 → 画布工具」配置');
      }
      var families = buildFamilies(views);
      var saved = loadLast(group);
      var famIdx = 0, tierIdx = 0, useCustom = false, customPx = 0, knobVals = {};
      if (saved) {
        var hit = families.findIndex(function (f) { return f.key === saved.familyKey; });
        if (hit >= 0) {
          famIdx = hit;
          var fam = families[hit];
          if (fam.merged && fam.subTiers) {
            var si = fam.subTiers.findIndex(function (s) { return s.view.id === saved.viewId; });
            if (si >= 0) tierIdx = si;
          } else if (saved.useCustom && fam.view.tier_range) {
            useCustom = true;
            customPx = saved.customPx || fam.view.tier_range.default || 4096;
          } else if (saved.tier !== undefined && saved.tier !== '') {
            var ti = (fam.view.tiers || []).findIndex(function (x) { return String(x) === String(saved.tier); });
            if (ti >= 0) tierIdx = ti;
          }
          if (saved.knobVals && typeof saved.knobVals === 'object') {
            knobVals = Object.assign({}, saved.knobVals);
          }
        }
      }
      ensureDom();
      return new Promise(function (resolve) {
        cur = {
          group: group,
          isVideo: group === 'video.tools',
          title: opts.title || '',
          nodeIds: ids,
          families: families,
          famIdx: famIdx,
          tierIdx: tierIdx,
          useCustom: useCustom,
          customPx: customPx,
          knobVals: knobVals,
          srcSize: null,
          probing: true,
          resolve: resolve
        };
        mask.hidden = false;
        paint();
        var u = firstNodeUrl(ids);
        probeSize(u).then(function (sz) {
          if (!cur || cur.nodeIds[0] !== ids[0]) return;
          cur.srcSize = sz;
          cur.probing = false;
          paint();
        });
      });
    });
  }

  function lastSummary(group) {
    var saved = loadLast(group);
    return (saved && saved.summary) ? String(saved.summary) : '';
  }

  function quickRun(group, nodeIds) {
    var ids = Array.isArray(nodeIds) ? nodeIds.filter(Boolean) : (nodeIds ? [nodeIds] : []);
    var saved = loadLast(group);
    var api = linksApi();
    if (!ids.length || !saved || !api || typeof api.load !== 'function') {
      return open(group, ids);
    }
    return api.load().then(function () {
      var views = api.viewsOf(group);
      var view = views.filter(function (v) { return v.id === saved.viewId; })[0];
      if (!view) return open(group, ids);
      var tier = saved.useCustom ? saved.customPx : saved.tier;
      var resLabel = api.resultLabelOf ? api.resultLabelOf(view, tier, '') : saved.summary;
      var jobs = ids.map(function (nid) {
        return api.run(view.slot, nid, {
          app: view, tier: tier, params: saved.knobVals || {}, resultLabel: resLabel
        }).catch(function (err) {
          toast((err && err.message) || '放大提交失败', true);
          return null;
        });
      });
      if (ids.length > 1) toast('已提交 ' + ids.length + ' 个放大任务（' + saved.summary + '）');
      return Promise.all(jobs);
    });
  }

  window.__upscaleDlg = {
    open: open,
    quickRun: quickRun,
    lastSummary: lastSummary,
    buildFamilies: buildFamilies,
    predictSize: predictSize
  };
})();
