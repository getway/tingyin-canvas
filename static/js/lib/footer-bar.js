/* hardcode-audit: ui-form —— 六槽位定义与高级参数 Tooltip 词表是界面形态（摆法与解释文案），
 * 不是模型/模板清单；新增模型条目走目录，审计跳过此处。 */
/* 统一底部参数栏共享层（UI2）：static/js/lib/footer-bar.js
 *
 * 画布节点参数条（canvas-node-dock.js）与 AI 应用运行页（model-app.js）过去各写了一套
 * 「那些旋钮 - 怎么排 - 秒数怎么显示 - 档位怎么夹」，口径一分开就对不上。这里把
 * 六槽位结构与常用口径收成唯一实现：
 *
 *   ① 槽位：主操作 / 模型应用 / 画幅 / 清晰度 / 时长 / 更多参数（参数(n)）
 *      —— 配置驱动显隐：图片没有时长槽、音频没有画幅槽，不支持的槽位自动隐藏。
 *   ② 时长：预设只出干净整数秒；滑块整数步进；按 17k+5 网格换算实际帧数（1 位小数）。
 *   ③ 高级参数：哪些归「参数(n)」抽屉、每项的中文名与问号 Tooltip 说明。
 *   ④ 抽屉外壳：参数(n) 折叠块 + 「?」提示，供应用页与画布参数卡共用。
 *
 * 放在 static/js/lib/ 下：由 app/asset_version.py 在统一出口注入到每个页面，
 * 不计入 scripts/frontend_audit.py 的 window 全局额度。
 * 对外：window.TingyinFooter
 */
(function () {
  'use strict';

  /* 六槽位定义（唯一来源）。label 给无障碍/标题用，短名给胶囊。 */
  var SLOTS = [
    { id: 'primary', label: '生成', short: '生成' },
    { id: 'model', label: '模型 / 应用', short: '模型' },
    { id: 'ratio', label: '画幅', short: '比例' },
    { id: 'size', label: '清晰度', short: '清晰度' },
    { id: 'duration', label: '时长', short: '时长' },
    { id: 'more', label: '高级参数', short: '参数' }
  ];

  /* 结构性槽位：占位在胶囊里由具体控件承担，不算「高级参数」抽屉里的内容 */
  var BASIC_NAMES = [
    'prompt', 'negative_prompt', 'resolution', 'duration_seconds', 'duration',
    'total_frames', 'fps', 'aspect_ratio', 'megapixels', 'width', 'height',
    'quality', 'batch_size', 'n', 'count', 'image', 'video', 'audio', 'file', 'slot'
  ];

  function esc(v) {
    try { return window.TingyinDOM.esc(v); } catch (err) {
      return String(v === null || v === undefined ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }
  }

  /* ------------------------------ 槽位显隐 ------------------------------ */

  /* cfg: { primary, model, ratios, tiers, durations, advanced }
     数量类字段传「可用档位数量」（>0 才显示）；primary/model 传 false 可隐藏。
     返回 6 项的完整计划，每项 {id, label, short, visible} —— 调用方只按 visible 渲染。 */
  function plan(cfg) {
    cfg = cfg || {};
    var flags = {
      primary: cfg.primary !== false,
      model: cfg.model !== false,
      ratio: Number(cfg.ratios || 0) > 0,
      size: Number(cfg.tiers || 0) > 0,
      duration: Number(cfg.durations || 0) > 0,
      more: cfg.more === true || Number(cfg.advanced || 0) > 0
    };
    return SLOTS.map(function (s) {
      return { id: s.id, label: s.label, short: s.short, visible: !!flags[s.id] };
    });
  }

  function visibleSlots(cfg) {
    return plan(cfg).filter(function (s) { return s.visible; });
  }

  /* ------------------------------ 时长口径 ------------------------------ */

  /* 显示清洁：5.166667 → 5，真半秒档保留 2.5，其余最多 1 位小数。
     与 lib/ui2.js 的 cleanSeconds 同一口径（那边是字符串版，这里返回数字）。 */
  function cleanSec(v) {
    var n = Number(v);
    if (!isFinite(n)) return v;
    var r = Math.round(n);
    if (Math.abs(n - r) < 0.2) return r;
    var half = Math.round(n * 2) / 2;
    if (Math.abs(n - half) < 0.05) return half;
    return Math.round(n * 10) / 10;
  }

  /* 预设档位：统一成干净秒数、去重、升序（5.166667 与 5 合成一颗 5s）。 */
  function intPresets(list) {
    var out = [];
    (list || []).forEach(function (raw) {
      var v = Number(raw);
      if (!isFinite(v) || v <= 0) return;
      var c = cleanSec(v);
      if (out.indexOf(c) < 0) out.push(c);
    });
    return out.sort(function (a, b) { return a - b; });
  }

  /* 时长边界：读声明（min / max / step）；max 为空 = 不设上限（与后端同一口径）。 */
  function bounds(decl, fallback) {
    decl = decl || {};
    var fb = fallback || {};
    var lo = Number(decl.min);
    if (!isFinite(lo) || lo <= 0) lo = Number(fb.lo) > 0 ? Number(fb.lo) : 1;
    var hi = (decl.max === null || decl.max === undefined || !isFinite(Number(decl.max)))
      ? (Number.isFinite(Number(fb.hi)) && fb.hi !== null && fb.hi !== undefined
        ? Number(fb.hi) : null)
      : Number(decl.max);
    if (hi !== null && hi <= lo) hi = null;
    var step = Number(decl.step) > 0 ? Number(decl.step) : (Number(fb.step) > 0 ? Number(fb.step) : 1);
    var def = Number(decl.default);
    if (!isFinite(def) || def < lo || (hi !== null && def > hi)) def = lo;
    return { lo: lo, hi: hi, step: step, def: def };
  }

  /* 滑块步进：UI 层统一整数步进（1 / 2 / 5…），半秒档不摆给用户看。 */
  function uiStep(b) {
    var s = Math.max(1, Math.round(Number(b && b.step) || 1));
    return s;
  }

  /* 滑轨刻度上限：声明了上限就跟它走；不设上限时用 cfgBase（默认 30）兜住，
     当前值更大就把刻度抬到当前值。 */
  function sliderMax(b, cur, cfgBase) {
    if (b && b.hi !== null && b.hi !== undefined && isFinite(Number(b.hi))) {
      return Math.max(Number(b.hi), Number(cur) || 0);
    }
    var base = Number(cfgBase) > 0 ? Number(cfgBase) : 30;
    return Math.max(base, Math.ceil((Number(cur) || 0) / 10) * 10);
  }

  /* 按步长吸附并夹进区间（半秒档的模板仍能落 8.5）。 */
  function snap(raw, b) {
    var lo = Number(b && b.lo) || 1;
    var hi = (b && b.hi !== null && b.hi !== undefined && isFinite(Number(b.hi))) ? Number(b.hi) : null;
    var step = Number(b && b.step) > 0 ? Number(b.step) : 1;
    var v = Number(raw);
    if (!isFinite(v) || v < lo) v = lo;
    if (hi !== null && v > hi) v = hi;
    var out = lo + Math.round((v - lo) / step) * step;
    out = Math.max(lo, out);
    if (hi !== null) out = Math.min(hi, out);
    return Math.round(out * 1000) / 1000;
  }

  /* 帧数对齐：与后端 app/h3_engine/timing.frames_for 同一公式（17k+5 向上对齐）。
     返回 { frames, seconds(1 位小数) }；fps 默认 24。 */
  function framePlan(sec, opts) {
    opts = opts || {};
    var fps = Number(opts.fps) > 0 ? Number(opts.fps) : 24;
    var grid = Number(opts.grid) > 0 ? Number(opts.grid) : 17;
    var off = Number.isFinite(Number(opts.offset)) ? Number(opts.offset) : 5;
    var want = Math.max(off, Math.round((Number(sec) || 5) * fps));
    var frames = want + ((off - (want % grid)) % grid + grid) % grid;
    return { frames: frames, seconds: Math.round(frames / fps * 10) / 10 };
  }

  /* 帧对齐提示（极轻一行）：只有声明了 fps/网格的模型（本地 H3）才有意义。 */
  function durHint(sec, opts) {
    opts = opts || {};
    if (!opts.fps && !opts.grid) return '';
    var p = framePlan(sec, opts);
    var tag = opts.alignLabel || 'H3';
    return tag + ' 实际 ' + p.frames + ' 帧 · ' + p.seconds + 's';
  }

  /* 区间文案：有上限写「1–15s」，无上限写「1s 以上」。 */
  function rangeText(b) {
    var lo = Number(b && b.lo) || 1;
    var hasHi = b && b.hi !== null && b.hi !== undefined && isFinite(Number(b.hi));
    return hasHi ? (lo + '–' + b.hi + 's') : (lo + 's 以上');
  }

  /* ------------------------------ 高级参数说明 ------------------------------ */
  /* 问号 Tooltip 的词表：先按参数名匹配，再按中文标签兜底。
     只给「看不懂就会乱填」的参数配提示，不熟的参数宁缺勿滥。 */
  var TIPS = [
    { rx: /sampler|采样器|采样策略|单采|二采|升格|融合/i,
      tip: '采样策略决定每一步怎么去噪：单采快、二采更细但更慢。不熟就保持模板默认。' },
    { rx: /scheduler|调度器/i,
      tip: '配合采样器决定每一步的噪声大小；一般跟随模板默认即可。' },
    { rx: /^steps$|步数/i,
      tip: '采样步数：越多细节越足、耗时越长；常用 20–40 步，超过 50 收益很小。' },
    { rx: /^cfg|cfg_?scale|guidance|引导/i,
      tip: '提示词约束强弱：越高越贴提示词，太高画面会发硬；常用 3–7。' },
    { rx: /^seed$|种子/i,
      tip: '随机种子：同一个种子 + 同样参数能复现同一结果；清空或 -1 = 每次随机。' },
    { rx: /lora/i,
      tip: '额外叠加的风格或角色权重；强度常用 0.6–1，过高会压住主体。' },
    { rx: /denoise|重绘幅度|strength|强度/i,
      tip: '与底图的偏离程度：越大改动越多；图生图常用 0.4–0.7。' },
    { rx: /negative|负向/i,
      tip: '不想出现的内容写在这里；多数模型对中文负向词不敏感，建议用短英文词。' },
    { rx: /mask|蒙版|feather|羽化/i,
      tip: '蒙版边缘羽化像素：越大过渡越柔和，越小边界越硬。' },
    { rx: /frames|帧数|^fps$|帧率/i,
      tip: '视频帧数/帧率通常由时长自动换算，一般不需要手改。' },
    { rx: /clip|文本|encoder|编码/i,
      tip: '文本编码器相关设置：影响提示词的理解方式，跟随模板默认最稳。' }
  ];

  /* 常见裸变量名的中文名（声明里 label 就是英文变量名时兜底） */
  var LABELS = {
    sampler: '采样器', sampler_name: '采样器', scheduler: '调度器', steps: '采样步数',
    cfg: '提示词引导', cfg_scale: '提示词引导', guidance_scale: '提示词引导',
    seed: '随机种子', denoise: '重绘幅度', strength: '强度', negative_prompt: '负向提示词',
    fps: '帧率', total_frames: '总帧数', duration_seconds: '时长', resolution: '清晰度',
    batch_size: '生成数量', lora: 'LoRA', quality: '画质'
  };

  function hasCjk(s) { return /[\u4e00-\u9fa5]/.test(String(s || '')); }

  function labelOf(name, declLabel) {
    var raw = String(declLabel || '').trim();
    if (raw && hasCjk(raw)) return raw;
    if (raw && raw !== name) return raw;
    return LABELS[String(name || '')] || String(declLabel || name || '');
  }

  function tipOf(name, declHint) {
    if (declHint && hasCjk(declHint)) return String(declHint);
    var key = String(name || '');
    for (var i = 0; i < TIPS.length; i += 1) {
      if (TIPS[i].rx.test(key)) return TIPS[i].tip;
    }
    return declHint ? String(declHint) : '';
  }

  /* 是否属于六槽位已承载的结构参数 / 素材槽（这些不进「参数(n)」抽屉）。 */
  function isBasic(name) {
    return BASIC_NAMES.indexOf(String(name || '')) >= 0;
  }

  /* 从一份 params 声明里挑出干雏：返回 [{name, label, tip, decl}] */
  function advRowsOf(params, opts) {
    opts = opts || {};
    var slots = opts.slots || [];
    var hidden = opts.hidden || [];
    var skip = opts.skip || [];
    var rows = [];
    Object.keys(params || {}).forEach(function (name) {
      if (isBasic(name)) return;
      if (slots.indexOf(name) >= 0) return;
      if (hidden.indexOf(name) >= 0) return;
      if (skip.indexOf(name) >= 0) return;
      var decl = params[name] || {};
      var type = String(decl.type || '').toLowerCase();
      if (['image', 'audio', 'video', 'file', 'slot'].indexOf(type) >= 0) return;
      rows.push({ name: name, label: labelOf(name, decl.label), tip: tipOf(name, decl.hint),
        decl: decl });
    });
    return rows;
  }

  /* 问号标记（「?」+ 悬停/长按看说明） */
  function q(tip) {
    if (!tip) return '';
    return '<span class="fp-q" role="img" aria-label="说明" title="' + esc(tip) + '">?</span>';
  }

  /* 「参数(n)」抽屉外壳：默认收起，点标题展开；行内容由调用方渲染。
     rows 每项 {name, label, tip, html}；html 是这一行的控件（可选）。 */
  function drawer(rows, opts) {
    rows = rows || [];
    if (!rows.length) return '';
    opts = opts || {};
    var inner = rows.map(function (row) {
      return '<div class="fp-adv-row" data-fp-adv-row="' + esc(row.name || '') + '">' +
        (row.html || '') + '</div>';
    }).join('');
    return '<section class="fp-adv" data-fp-adv' + (opts.open ? ' open' : '') + '>' +
      '<button type="button" class="fp-adv-head" data-fp-adv-toggle aria-expanded="' +
      (opts.open ? 'true' : 'false') + '">' +
      '<span class="fp-adv-t">参数' + (opts.labelCount ? ' (' + rows.length + ')' : '') + '</span>' +
      (opts.hint ? '<small>' + esc(opts.hint) + '</small>' : '') +
      '<i class="fp-adv-arrow" aria-hidden="true">▾</i></button>' +
      '<div class="fp-adv-body"' + (opts.open ? '' : ' hidden') + '>' + inner + '</div>' +
      '</section>';
  }

  /* 给容器里所有「参数(n)」抽屉挂展开/收起（可重复调用，已挂过会跳过）。 */
  function bind(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('[data-fp-adv]').forEach(function (sec) {
      if (sec.__fpBound) return;
      sec.__fpBound = true;
      var head = sec.querySelector('[data-fp-adv-toggle]');
      var body = sec.querySelector('.fp-adv-body');
      if (!head || !body) return;
      head.addEventListener('click', function (ev) {
        ev.preventDefault();
        var open = body.hidden;
        body.hidden = !open;
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
        sec.classList.toggle('open', open);
      });
    });
  }

  /* 统一的六槽位胶囊条（可选渲染）：只摆 visible 的槽位，每项来自调用方：
     {id, text, title, on, attrs}。返回 <span class="fp-bar">…</span>。 */
  function bar(items) {
    var planId = {};
    plan({}).forEach(function (s) { planId[s.id] = s; });
    var html = (items || []).map(function (it) {
      var meta = planId[it.id] || { id: it.id, label: it.id, short: it.id };
      var title = it.title || meta.label;
      return '<button type="button" class="fp-pill' + (it.on ? ' on' : '') +
        '" data-fp-slot="' + esc(it.id) + '" title="' + esc(title) + '"' +
        (it.attrs ? ' ' + it.attrs : '') + '>' +
        (it.icon ? '<i class="fp-pill-ico" aria-hidden="true">' + it.icon + '</i>' : '') +
        '<span>' + esc(it.text || '') + '</span></button>';
    }).join('');
    return '<span class="fp-bar" role="group" aria-label="生成参数">' + html + '</span>';
  }

  window.TingyinFooter = {
    SLOTS: SLOTS, BASIC_NAMES: BASIC_NAMES,
    plan: plan, visibleSlots: visibleSlots,
    cleanSec: cleanSec, intPresets: intPresets,
    bounds: bounds, uiStep: uiStep, sliderMax: sliderMax, snap: snap,
    framePlan: framePlan, durHint: durHint, rangeText: rangeText,
    labelOf: labelOf, tipOf: tipOf, advRowsOf: advRowsOf,
    q: q, drawer: drawer, bind: bind, bar: bar
  };
})();
