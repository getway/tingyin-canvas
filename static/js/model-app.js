/* hardcode-audit: ui-form —— 结果分组是界面形态；审计跳过，新增模型/模板清单不在此列 */
/* 模型应用详情页：像用 App 一样跑一个接入的模型。
 * 左边表单完全按目录里的声明渲染（params / inputs），右边是效果示例与运行结果。
 * 提交走 /api/gen/tasks（与画布、外部脚本同一条契约），不做任何节点号猜测。 */
(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };
  var KIND_LABEL = { video: '视频', image: '图片', audio: '音频' };
  var SLOT_LABEL = { images: '参考图', videos: '参考视频', audios: '参考音频' };
  /* 同一份 Qwen2.1 Turbo 九步工作流的五种玩法。切模式只是换模型 id，
     参数表/参考槽由各自目录条目渲染，不在这里复制第二套表单。 */
  var QWEN_TURBO_MODES = [
    ['t2i', '生图'], ['edit', '多图编辑'], ['inpaint', '局部重绘'],
    ['remove', '元素移除'], ['outpaint', '扩图']
  ];
  /* 批量桶的显示顺序（界面偏好，不是能力清单）。真正的桶清单从
     `model.inputs` 的键来：目录声明几个上传区就渲染几个，接续源这种单值通道
     （`context_video`）也在其中——写死三个桶的话它永远没有入口，而契约里它是必填。 */
  var BUCKET_ORDER = ['images', 'videos', 'audios'];
  var ACCEPT_TYPE = { image: 'image/*', video: 'video/*', audio: 'audio/*' };
  /* 产物格式不一样，必须分类渲染：视频/图片/音频各自有播放器，文本与其余文件给出处。 */
  var RESULT_GROUPS = [
    { key: 'videos', label: '视频' },
    { key: 'images', label: '图片' },
    { key: 'audios', label: '音频' },
    { key: 'texts', label: '文本' },
    { key: 'files', label: '其它文件' }
  ];
  var ITEM_KIND_GROUP = { image: 'images', video: 'videos', audio: 'audios',
    text: 'texts', file: 'files' };
  var MODE_TEXT = {
    image: { run: '生成图片', hint: '填好左边，点「生成图片」',
      prompt: '比如：时尚杂志海报，冷色调，专业布光' },
    video: { run: '生成视频', hint: '填好左边，点「生成视频」',
      prompt: '比如：镜头缓慢推近，女孩回头，海边逆光' },
    audio: { run: '生成音频', hint: '填好左边，点「生成音频」',
      prompt: '比如：温柔女声念白，慢速，带一点气声' }
  };

  /* lastRun：提交那一刻的提示词/参数快照。生成结果要「存到资产」时用它，
     不读当前表单（用户可能已经改了提示词，存进去的就对不上这张图）。
     taskId：本次提交的任务号，取消要认它（超时后页面不再等，任务还在后台跑，这时也得能停）。 */
  var state = { model: null, slots: {}, running: false, lastRun: null, runChannel: '',
    taskId: '', cancelBusy: false, recentTasks: [], estimateSeq: 0, estimateTimer: null,
    stageUrl: '' };

  /* LoRA 清单：服务端扫目录 + 与 ComfyUI 枚举对齐后的分组结果，只拉一次。
     `null` = 还没拉，`{items:[]}` = 拉过但本机一个都没有。 */
  var loraOptions = null;
  var loraLoading = null;
  var LORA_MAX = 3;

  function loadLoraOptions() {
    if (loraOptions) return Promise.resolve(loraOptions);
    if (loraLoading) return loraLoading;
    loraLoading = fetch('/api/lora/options').then(function (res) { return res.json(); })
      .then(function (data) {
        loraOptions = data && data.items ? data : { groups: [], items: [], total: 0 };
        return loraOptions;
      })
      .catch(function () {
        loraOptions = { groups: [], items: [], total: 0, error: '拿不到 LoRA 清单' };
        return loraOptions;
      })
      .finally(function () { loraLoading = null; });
    return loraLoading;
  }

  /* 本地 ComfyUI 跑的模型才挂得了 LoRA（云端 / 外部厂商那边没有本地权重）。
     目录里没声明 lora 参数的模板也给它一行：LoRA 是执行期的事，不该要求
     作者先把参数面板设计一遍。 */
  function supportsLora(model) {
    var provider = String((model && model.provider) || '');
    return provider.indexOf('comfy') >= 0 || provider === 'h3';
  }

  function toast(msg, isErr) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('show'); }, isErr ? 5200 : 2400);
  }

  async function api(url, opt) { return window.TingyinAPI.get(url, opt); }

  function esc(text) { return window.TingyinDOM.esc(text); }

  /* 槽位副标题：云端工作流的槽是「58.image」这种节点键，直接摆出来像报错，
     统一写成「节点 58」；其余契约名（start_image 之类）原样显示。 */
  function slotText(slot) {
    if (!slot) return '由后端按契约顺序接入';
    if (slot === 'input_image') return '底图 · 透明区=要改的区域';
    if (slot === 'ref_image_2') return '参考图 2（可选）';
    if (slot === 'ref_image_3') return '参考图 3（可选）';
    var matched = /^(\d+)(?:\.\w+)?$/.exec(String(slot));
    return matched ? '节点 ' + matched[1] : String(slot);
  }

  /* ----------------------------- 启动 ----------------------------- */

  var HANDOFF_KEY = 'tingyin.modelAppHandoff.v1';
  var REF_BUCKET = { image: 'images', video: 'videos', audio: 'audios',
                     images: 'images', videos: 'videos', audios: 'audios' };

  function readHandoff() {
    try {
      var raw = sessionStorage.getItem(HANDOFF_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : null;
    } catch (e) { return null; }
  }

  /* 参考素材统一收成三个桶：主页交接带的是 {images:[{url}]}，任务详情回的是
     [{kind,src}] 扁平列表；两边都归到这同一个形状，槽位填充只写一套。 */
  function refBuckets(raw) {
    var out = { images: [], videos: [], audios: [] };
    if (!raw) return out;
    if (Array.isArray(raw)) {
      raw.forEach(function (it) {
        if (!it) return;
        var url = typeof it === 'string' ? it : String(it.url || it.src || '');
        if (!url) return;
        var kind = (typeof it === 'object' && it.kind) || mediaKind(url);
        var bucket = REF_BUCKET[kind] || REF_BUCKET[mediaKind(url)] || 'images';
        out[bucket].push({ url: url, slot: (typeof it === 'object' && it.slot) || '' });
      });
      return out;
    }
    Object.keys(raw).forEach(function (key) {
      var bucket = REF_BUCKET[key] || '';
      if (!bucket) return;
      var list = raw[key];
      if (!Array.isArray(list)) list = list ? [list] : [];
      list.forEach(function (it) {
        if (!it) return;
        var url = typeof it === 'string' ? it : String(it.url || it.src || '');
        if (!url) return;
        out[bucket].push({ url: url, slot: (typeof it === 'object' && it.slot) || '' });
      });
    });
    return out;
  }

  function coerceDeclValue(decl, value) {
    var type = String((decl && decl.type) || '').toLowerCase();
    if (type === 'number' || type === 'int' || type === 'integer' || type === 'float') {
      var n = Number(value);
      return Number.isFinite(n) ? n : value;
    }
    if (type === 'switch') return value === true || value === 'true' || value === 1;
    return value;
  }

  /* 预填来源：
     - ?task=<id>：任务账本里的提示词/参数/参考素材（从任务抽屉、刷新都能还原）；
     - sessionStorage 交接：首页点「在 AI 应用打开」时当前这次任务（任务号还没回来也能带）；
     - prompt/negative/width/height：模板跳转既有入口，保持原样。 */
  async function prefillFor(model, qs) {
    var out = { prompt: '', params: {}, refs: { images: [], videos: [], audios: [] },
                source: '', taskId: '', count: 0 };
    var qprompt = qs.get('prompt') || '';
    if (qprompt) out.prompt = qprompt;
    if (qs.get('negative')) out.params.negative_prompt = qs.get('negative');
    ['width', 'height'].forEach(function (key) {
      var v = qs.get(key);
      if (v && Number.isFinite(Number(v))) out.params[key] = Number(v);
    });
    var tid = qs.get('task') || '';
    var hand = readHandoff();
    var handOk = !!(hand && String(hand.modelId || '') === String(model.id || '')
      && (!tid || !hand.taskId || String(hand.taskId) === tid));
    if (tid) {
      try {
        var data = await api('/api/task-center/tasks/' + encodeURIComponent(tid));
        var inArgs = (data && data.io && data.io.in) || {};
        out.prompt = String(inArgs.prompt || (handOk && hand.prompt) || '');
        out.params = Object.assign({}, out.params, inArgs.params || {});
        if (handOk && hand.params) out.params = Object.assign({}, out.params, hand.params);
        out.refs = refBuckets(handOk ? hand.refs : inArgs.refs);
        out.source = 'task';
        out.taskId = tid;
      } catch (e) { /* 详情读不到就退回本地交接，不挡应用页打开 */ }
    }
    if (!out.source && handOk) {
      out.prompt = String(hand.prompt != null ? hand.prompt : out.prompt);
      out.params = Object.assign({}, out.params, hand.params || {});
      out.refs = refBuckets(hand.refs);
      out.source = 'home';
      out.taskId = String(hand.taskId || tid || '');
    }
    return out;
  }

  function applyPrefill(model, prefill) {
    var decls = (model && model.params) || {};
    var count = 0;
    if (prefill.prompt && decls.prompt) {
      decls.prompt.default = String(prefill.prompt);
      count++;
    }
    Object.keys(prefill.params || {}).forEach(function (name) {
      var value = prefill.params[name];
      if (value === null || value === undefined || value === '') return;
      var decl = decls[name];
      if (!decl) return;
      decl.default = coerceDeclValue(decl, value);
      count++;
    });
    prefill.count = count;
    return count;
  }

  function cssEscape(v) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(v));
    return String(v).replace(/["\\]/g, '\\$&');
  }

  function ensureSelectOption(sel, value) {
    var text = String(value);
    for (var i = 0; i < sel.options.length; i += 1) {
      if (String(sel.options[i].value) === text) return true;
    }
    try {
      var opt = document.createElement('option');
      opt.value = text;
      opt.textContent = text;
      sel.appendChild(opt);
      return true;
    } catch (e) { return false; }
  }

  function setPrefillParam(name, value) {
    if (value === null || value === undefined || value === '') return;
    var els = document.querySelectorAll('[data-param="' + cssEscape(name) + '"]');
    Array.prototype.forEach.call(els, function (el) {
      if (!el || (el.dataset && el.dataset.paramFree === '1')) return;
      if (el.type === 'checkbox') {
        el.checked = value === true || value === 'true' || value === 1;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      var text = String(value);
      if (el.tagName === 'SELECT') {
        if (!ensureSelectOption(el, text)) return;
        el.value = text;
      } else {
        el.value = text;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      /* 尺寸派生项只写值不派发 change：它们 change 时会把手选分辨率清掉。 */
      if (el.tagName === 'SELECT' && SIZE_VARS.indexOf(name) < 0) {
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  }

  function applyPrefillDom(prefill) {
    var input = $('#promptInput');
    if (prefill.prompt && input) {
      input.value = String(prefill.prompt);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    var raw = prefill.params || {};
    if (raw.resolution !== undefined && raw.resolution !== '') {
      if (document.querySelector('select[data-param="resolution"]')) {
        setResolution(String(raw.resolution));
      } else {
        setPrefillParam('resolution', raw.resolution);
      }
    }
    Object.keys(raw).forEach(function (name) {
      if (name === 'resolution' || name === 'duration_seconds') return;
      setPrefillParam(name, raw[name]);
    });
    if (raw.duration_seconds !== undefined && raw.duration_seconds !== '') {
      var dur = document.querySelector('select[data-param="duration_seconds"]');
      if (dur) {
        ensureSelectOption(dur, raw.duration_seconds);
        dur.value = String(raw.duration_seconds);
        dur.dispatchEvent(new Event('change', { bubbles: true }));
      }
      paintCapsuleSummary();
    }
  }

  function fillPrefillSlot(zone, ref) {
    if (!zone || zone.classList.contains('has-file')) return false;
    var url = String((ref && ref.url) || '');
    if (!url) return false;
    var kind = zone.dataset.kind || 'image';
    zone.classList.add('has-file');
    state.slots[zone.dataset.key] = {
      url: url, bucket: zone.dataset.bucket, kind: kind,
      single: zone.dataset.single === '1', slot: zone.dataset.slot || ''
    };
    relabelSlotHead(zone);
    zone.innerHTML = '';
    if (kind === 'image') {
      var img = document.createElement('img');
      img.src = url;
      img.alt = '参考图预览';
      zone.appendChild(img);
    } else {
      var media = document.createElement(kind === 'video' ? 'video' : 'audio');
      media.src = url;
      media.controls = true;
      media.preload = 'metadata';
      if (kind === 'video') media.playsInline = true;
      media.addEventListener('click', function (ev) { ev.stopPropagation(); });
      zone.appendChild(media);
    }
    var base = url.split('?')[0].split('/').pop() || '参考素材';
    try { base = decodeURIComponent(base); } catch (e) { /* 保留原文件名 */ }
    zone.insertAdjacentHTML('beforeend', esc(base) + '<button class="link clear-slot">移除</button>');
    var clear = zone.querySelector('.clear-slot');
    if (clear) clear.addEventListener('click', function (ev) {
      ev.stopPropagation();
      delete state.slots[zone.dataset.key];
      zone.classList.remove('has-file');
      relabelSlotHead(zone);
      zone.innerHTML = esc(slotPlaceholder(zone.dataset.label, zone.dataset.single === '1',
        zone.dataset.req === '1'));
      paintRunMode();
    });
    return true;
  }

  function applyPrefillRefs(refs) {
    var zones = Array.prototype.slice.call(document.querySelectorAll('#slotBlocks .slot-up'));
    if (!zones.length) return 0;
    var used = {}, count = 0;
    ['images', 'videos', 'audios'].forEach(function (bucket) {
      var list = (refs && refs[bucket]) || [];
      list.forEach(function (ref) {
        if (!ref || !ref.url) return;
        var zone = null;
        if (ref.slot) {
          zone = zones.filter(function (z) {
            return !used[z] && z.dataset.bucket === bucket && z.dataset.slot === ref.slot;
          })[0];
        }
        if (!zone) {
          zone = zones.filter(function (z) { return !used[z] && z.dataset.bucket === bucket; })[0];
        }
        if (!zone) return;
        if (fillPrefillSlot(zone, ref)) { used[zone] = 1; count += 1; }
      });
    });
    if (count) paintRunMode();
    return count;
  }

  function showPrefillNote(prefill) {
    var box = $('#prefillNote');
    if (!box) return;
    var refCount = ['images', 'videos', 'audios'].reduce(function (n, key) {
      return n + ((prefill.refs && prefill.refs[key]) || []).length;
    }, 0);
    if (!prefill.source || (!prefill.count && !prefill.prompt && !refCount)) return;
    var text = prefill.source === 'task'
      ? '已按任务 ' + (prefill.taskId || '') + ' 预填提示词与参数，可直接运行或修改。'
      : '已按首页这次创作预填提示词与参数，可直接运行或修改。';
    box.hidden = false;
    box.innerHTML = '<b>已预填</b><span>' + esc(text) + '</span>'
      + (prefill.taskId ? '<a href="/tasks?task=' + encodeURIComponent(prefill.taskId)
        + '" target="_blank" rel="noopener">查看任务 ↗</a>' : '');
  }

  async function boot() {
    var qs = new URLSearchParams(location.search);
    var id = qs.get('id') || '';
    if (!id) return notFound();
    try {
      var data = await api('/api/gen/models');
      var model = (data.models || []).find(function (row) { return row.id === id; });
      if (!model) return notFound();
      var prefill = await prefillFor(model, qs);
      applyPrefill(model, prefill);
      state.model = model;
      renderModel();
      if (prefill.source) {
        applyPrefillDom(prefill);
        applyPrefillRefs(prefill.refs || {});
        showPrefillNote(prefill);
      }
      if (window.TingyinUI2 && window.TingyinUI2.load) {
        window.TingyinUI2.load(false).then(function () {
          if (state.model) paintMetaLabels(state.model);
        }, function () { /* 元数据读不到时保持原名展示 */ });
      }
      loadRunChannels();
      bindRecent();
      loadRecent();
    } catch (e) {
      toast(e.message, true);
      notFound();
    }
  }

  /* 调试运行的执行渠道只选本次：选项来自 /api/app-exec（和上一页同一份配置），
     选中值放 state.runChannel，提交时作为 channel_id 带过去，后端临时展开不落盘。
     刷新页面就回到应用自己的设置；要长期改去上一页保存。

     可执行状态（2026-11-29 用户：「应用的执行渠道也没有可执行状态」）：
     选项文字带上「· 离线 / · 闲置 / · 排队 2」，旁边再补一颗状态点。判定全部来自
     channel-health.js（与画布弹层同一口径），这里只负责排版。
     探测要逐台打执行端，不挡首屏：先出选项，`probe=1` 回来再补状态。 */
  var CH = window.ChannelHealth || {
    /* 兜底：脚本没加载（离线包 / 老缓存）时页面照样能选渠道，只是不显示状态 */
    of: function () { return { known: false, ok: null, cls: '', text: '' }; },
    suffix: function () { return ''; },
    row: function () { return null; },
    paint: function () {}
  };

  var runCh = { rows: [], name: '', effRow: null, probing: false, fixed: false, base: '' };

  function paintRunHint() {
    var hint = $('#runChannelHint');
    var stEl = $('#runChannelState');
    if (runCh.fixed) {
      /* 外部 API 模型没有 ComfyUI 节点可探，留着「状态未知」会被当成故障。
         也别再说「跟随应用设置」，否则用户会以为能换渠道。 */
      if (stEl) { stEl.className = 'chstat'; stEl.textContent = ''; }
      if (!hint) return;
      hint.textContent = '本次将用：' + runCh.name +
        (runCh.base ? '（' + runCh.base + '）' : '') +
        '，走外部 API 接口，不能换成 ComfyUI 渠道。';
      return;
    }
    var picked = state.runChannel ? CH.row(runCh.rows, state.runChannel) : null;
    var st = CH.of(picked || runCh.effRow);
    CH.paint(stEl, st);
    if (!hint) return;
    var name = picked ? picked.name + ' · ' + picked.node_count + ' 台' : runCh.name;
    /* 离线要写出后果（「提交会失败」），只说「不可用」用户还是会点运行 */
    var tail = st.known
      ? '（' + (st.ok ? '可用' : '不可用') + ' · ' + st.text + (st.ok ? '' : '，现在提交会失败') + '）'
      : (runCh.probing ? '（正在探测执行端…）' : '（状态没探到，提交时会现试）');
    hint.textContent = '本次将用：' + name + tail + '，只影响这一次运行。';
  }

  function paintRunChannels() {
    var sel = $('#runChannelSelect');
    if (!sel) return;
    if (runCh.fixed) {
      /* 外部 API 模型：只有一个固定渠道，下拉只做展示（disabled），
         别把本机 ComfyUI 渠道列出来让用户以为能切过去。 */
      sel.innerHTML = '<option value="">' + esc(runCh.name) + '（外部 API · 固定）</option>';
      sel.disabled = true;
      sel.onchange = null;
      paintRunHint();
      return;
    }
    var opts = ['<option value="">跟随应用设置（' + esc(runCh.name) + '）' +
      esc(CH.suffix(runCh.effRow)) + '</option>'];
    runCh.rows.forEach(function (c) {
      opts.push('<option value="' + esc(c.id) + '">' + esc(c.name) +
        ' · ' + esc(c.node_count) + ' 台' + esc(CH.suffix(c)) + '</option>');
    });
    sel.innerHTML = opts.join('');
    sel.value = state.runChannel || '';
    sel.disabled = false;
    sel.onchange = function () {
      state.runChannel = sel.value;
      paintRunHint();
    };
    paintRunHint();
  }

  function applyRunChannels(d) {
    runCh.rows = (d.channels || []).filter(function (c) {
      return c.protocol !== 'external';
    });
    /* 外部 API 模型由后端标 fixed：渠道是厂商本身，不属于本机渠道表 */
    runCh.fixed = !!(d.fixed || d.kind === 'external');
    runCh.base = d.channel_base || '';
    runCh.name = d.channel_name || d.effective_channel || '应用默认';
    runCh.effRow = CH.row(runCh.rows, d.effective_channel);
    var tip = $('#runChannelBlock .exec-save-tip');
    if (tip) tip.hidden = runCh.fixed;   // 外部模型没有「长期默认」可在这里改
    paintRunChannels();
  }

  async function loadRunChannels() {
    var sel = $('#runChannelSelect');
    if (!sel) return;
    var link = $('#execSaveLink');
    if (link && state.model) {
      link.href = '/apps?focus=' + encodeURIComponent(state.model.id);
    }
    state.runChannel = '';
    runCh.probing = true;      // 首帧还没探：先说「正在探测」而不是「没探到」
    var mid = state.model.id;
    try {
      var d = await api('/api/app-exec?model_id=' + encodeURIComponent(mid));
      if (!state.model || state.model.id !== mid) return;   // 期间换了应用
      applyRunChannels(d);
      probeRunChannels(mid);
    } catch (e) {
      runCh.probing = false;
      sel.innerHTML = '<option value="">跟随应用设置</option>';
      sel.disabled = true;
      var hint = $('#runChannelHint');
      if (hint) hint.textContent = '渠道信息读取失败：' + e.message + '；本次按应用默认执行。';
    }
  }

  /* 只补状态，不重选：用户已经挑好的渠道在探测回来时不能被冲掉 */
  async function probeRunChannels(mid) {
    try {
      var d = await api('/api/app-exec?model_id=' + encodeURIComponent(mid) + '&probe=1');
      if (!state.model || state.model.id !== mid) return;
      runCh.probing = false;
      applyRunChannels(d);
    } catch (e) {
      /* 探测失败就停在「状态没探到」，不影响提交 */
      if (state.model && state.model.id === mid) { runCh.probing = false; paintRunHint(); }
    }
  }

  /* ----------------------------- 最近任务（任务审计入口） ----------------------------- */

  var STATUS_TEXT = { queued: '排队中', submitting: '提交中', running: '运行中',
                      succeeded: '成功', failed: '失败', canceled: '已取消',
                      interrupted: '已中断' };
  var STATUS_CLS = { succeeded: 'ok', failed: 'bad', canceled: 'off', interrupted: 'warn' };

  /* 中断 ≠ 失败：任务是被服务重启/进程退出弄丢的，重提一次就好，
     别让用户去查模型、模板和 ComfyUI。 */
  function statusText(t) {
    if (t.interrupted) return STATUS_TEXT.interrupted;
    return STATUS_TEXT[t.status] || t.status || '';
  }
  function statusCls(t) {
    if (t.interrupted) return STATUS_CLS.interrupted;
    return STATUS_CLS[t.status] || '';
  }
  function endpointText(url) {
    /* 一屏里全是长 URL 没法读：本机显示「本机」，云端取 host 的前两段。
       完整地址留在 title / 展开详情里，排障时照样能抄。 */
    var s = String(url || '');
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(s)) return '本机';
    var m = s.match(/^https?:\/\/([^/?#]+)/i);
    if (!m) return s.slice(0, 24);
    var parts = m[1].split('.');
    return parts.length > 2 ? parts.slice(-2).join('.') : m[1];
  }

  async function loadRecent() {
    var block = $('#recentBlock'), list = $('#recentList');
    if (!block || !state.model) return;
    try {
      var d = await api('/api/gen/tasks?model_id=' + encodeURIComponent(state.model.id) + '&limit=10');
      var rows = d.tasks || [];
      state.recentTasks = rows;
      block.hidden = !rows.length;
      list.innerHTML = rows.map(recentRowHtml).join('');
    } catch (e) { block.hidden = true; }
  }

  function recentRowHtml(t) {
    var when = t.created_at ? new Date(t.created_at * 1000) : null;
    var time = when ? ('0' + when.getHours()).slice(-2) + ':' +
      ('0' + when.getMinutes()).slice(-2) : '';
    var dur = [];
    if (t.queued_s !== null && t.queued_s !== undefined) dur.push('排队 ' + t.queued_s + 's');
    if (t.run_s !== null && t.run_s !== undefined) dur.push('运行 ' + t.run_s + 's');
    var cls = statusCls(t);
    /* comfy-local 只是 provider 类别，同一条工作流可以落本机也可以落云端：
       真正跑在哪看 t.endpoint（执行池 lease 写进任务的）。没它就会把云端任务
       显示成「本地工作流」，用户拿错机器排查。 */
    var where = t.endpoint ? endpointText(t.endpoint) : '';
    /* 成功任务带结果产物时给整行挂「回放」入口：点一下把图送到右侧大图 + 结果区，
       和报文详情共存（详情仍靠点行展开）。序列化放 data 属性，别塞进可见文案。 */
    var rp = t.result_preview || {};
    var replay = statusCls(t) === 'ok' && (rp.images || rp.videos || rp.audios || rp.texts || rp.files || []).length
      ? ' data-replay="' + esc(JSON.stringify(rp)) + '"' : '';
    return '<div class="recent-row' + (replay ? ' has-replay' : '') + '" data-tid="' + esc(t.task_id) + '"' + replay + '>' +
      '<span class="recent-dot ' + cls + '"></span>' +
      '<span class="recent-status' + (t.interrupted ? ' interrupted' : '') + '">' + esc(statusText(t)) + '</span>' +
      '<span class="recent-time">' + time + '</span>' +
      '<span class="recent-dur">' + esc(dur.join(' · ')) + '</span>' +
      (where ? '<span class="recent-endpoint" title="' + esc(t.endpoint) + '">' + esc(where) + '</span>' : '') +
      '<span class="recent-prompt">' + esc(t.prompt || '') + '</span>' +
      '<div class="recent-detail" hidden>' +
        (t.error ? '<div class="recent-err">' + esc(t.error) + '</div>' : '') +
        (where ? '<div class="recent-where">执行端：' + esc(t.endpoint) + '</div>' : '') +
        (t.audit && t.audit.request
          ? '<pre>提交：' + esc(t.audit.request.endpoint || '') + '\n' + esc(t.audit.request.body || '') + '</pre>' : '') +
        (t.audit && t.audit.response ? '<pre>响应：' + esc(t.audit.response) + '</pre>' : '') +
        (!t.audit || (!t.audit.request && !t.audit.response)
          ? '<div class="recent-none">' + (t.snapshot_id
              ? '这条链路没有报文留痕：吃进引擎的那一份看「提交快照」 '
                + esc(t.snapshot_id) + '（工作流 + 参数 + 变量）。'
              : '这条链路没有报文留痕（ComfyUI 任务看「提交快照」）。') + '</div>' : '') +
      '</div></div>';
  }

  function bindRecent() {
    var list = $('#recentList');
    if (!list) return;
    list.addEventListener('click', function (ev) {
      var row = ev.target.closest('.recent-row');
      if (!row) return;
      var detail = row.querySelector('.recent-detail');
      if (detail) detail.hidden = !detail.hidden;
      /* 有产物的历史行：把生图结果送到右侧大图 + 结果区。
         data-replay 是后端 result_preview 的 JSON（分类 URL），失败/无产物行没这个属性。 */
      if (row.dataset.replay) {
        try {
          var result = JSON.parse(row.dataset.replay);
          var t = state.recentTasks.filter(function (x) {
            return String(x.task_id) === row.dataset.tid;
          })[0];
          var note = '历史任务结果' + (t && t.prompt ? ' · ' + t.prompt.slice(0, 40) : '');
          replayResult(result, note, { prompt: (t && t.prompt) || '', model: state.model, params: {} });
          list.querySelectorAll('.recent-row').forEach(function (r) { r.classList.remove('is-replaying'); });
          row.classList.add('is-replaying');
        } catch (e) { /* 数据坏了只影响回放，别把详情展开也带崩 */ }
      }
    });
  }

  function notFound() {
    $('#pageBody').hidden = true;
    $('#notFound').hidden = false;
    $('#modelName').textContent = '模型应用';
  }

  /* 侧栏底部的「版本号 + 网盘下载」由 side-dist.js 统一填（各页同一份实现，
     链接只从 /api/dist 取）。本页只留挂载点，不在这里再写一套。 */

  /* ----------------------------- 渲染 ----------------------------- */

  function renderQwenModes(model) {
    var box = $('#qwenModes');
    if (!box) return;
    var hit = /^builtin\/qwen21-turbo-([a-z]+)$/.exec(String(model.id || ''));
    box.hidden = !hit;
    if (!hit) { box.innerHTML = ''; return; }
    var active = hit[1];
    box.innerHTML = '<span class="qm-label">九步工作流 · 切换玩法</span>' +
      QWEN_TURBO_MODES.map(function (row) {
        var key = row[0], label = row[1];
        var href = '/model-app.html?id=' + encodeURIComponent('builtin/qwen21-turbo-' + key);
        return '<a href="' + href + '"' + (key === active ? ' class="is-on"' : '') + '>' +
          esc(label) + '</a>';
      }).join('');
  }

  /* 生效动作优先（顶层 `ops` 是过滤过词表的结果）：`capabilities.ops` 里可能留着
     词表外的写法（`image.i2i`），拿它标徽章会把一条实际只能文生图的型号说成能编辑。 */
  function opsOf(model) {
    var top = ((model || {}).ops) || [];
    var raw = (((model || {}).capabilities || {}).ops) || [];
    return (top.length ? top : raw).map(String);
  }

  /* 生成模式徽章：按目录声明的动作标注，不按名字猜——`-i2i` 只是上游命名习惯。
     文案直接用动作词表的中文名（文生图 / 图生图 / 参考生图），与接入页、画布
     说同一套词；「参考图编辑」这类自造词会变成第三种说法。 */
  function modeBadgeOf(model) {
    var ops = opsOf(model);
    var has = function (name) { return ops.indexOf(name) >= 0; };
    var canT2i = has('image.t2i');
    var canEdit = has('image.edit');
    var canR2i = has('image.r2i');
    if (canT2i || canEdit || canR2i) {
      var imageParts = [];
      if (canT2i) imageParts.push('文生图');
      if (canEdit) imageParts.push('图生图');
      if (canR2i) imageParts.push('参考生图');
      var one = imageParts.length === 1;
      return { text: imageParts.join(' · '),
               cls: one ? (canT2i ? 'mode-t2i' : 'mode-ref') : 'mode-both' };
    }
    /* 视频：把声明的动作连成一段「文生 / 图生 / 首尾帧 / 参考」 */
    var parts = [];
    if (has('video.t2v')) parts.push('文生');
    if (has('video.i2v')) parts.push('图生');
    if (has('video.flf2v')) parts.push('首尾帧');
    if (has('video.r2v')) parts.push('参考');
    if (parts.length) return { text: '视频 · ' + parts.join('·'), cls: parts.length > 1 ? 'mode-both' : 'mode-t2i' };
    return null;
  }

  /* 图片第一槽的角色：只有「没有文生图退路」的型号才改叫「待编辑原图 / 参考主体」。
     两栖型号（文生 + 编辑）第一槽仍叫参考图——没放图时它就是文生图，叫原图会让人
     以为必须给图；放图后由顶部那行说明「已转成图生图」。 */
  function imageSlotRole(model, index) {
    if (index !== 0) return '';
    var ops = opsOf(model);
    if (ops.indexOf('image.t2i') >= 0) return '';
    if (ops.indexOf('image.edit') >= 0) return 'source';
    if (ops.indexOf('image.r2i') >= 0) return 'subject';
    return '';
  }

  function roleLabelOf(model, role) {
    if (!role) return '';
    return (((model || {}).role_labels || {})[role]) || '';
  }

  /* 必填只在「没有文生图这条退路」时成立：纯编辑 / 纯参考生图，缺图根本提交不了。
     两栖型号（文生 + 编辑）不标——不放图就是文生图，标成必填反而骗人。 */
  function imageSlotRequired(model, role) {
    if (!role) return false;
    if (opsOf(model).indexOf('image.t2i') >= 0) return false;
    var spec = ((model || {}).role_specs || {})[role] || {};
    var op = role === 'source' ? 'image.edit' : 'image.r2i';
    return (spec.required_by || []).indexOf(op) >= 0;
  }

  function imageSlotCount() {
    return Object.keys(state.slots).filter(function (key) {
      return state.slots[key] && state.slots[key].kind === 'image';
    }).length;
  }

  /* 两栖型号放图前后，第一槽的名字跟着场景走：没图是「参考图」，放了图就是这次要改的
     「待编辑原图」。只改标题文字，不重渲染槽位——重渲染会把已传的预览丢掉。
     纯编辑型号两边同名，这里什么也不做。 */
  function relabelSlotHead(zone) {
    var block = zone.closest ? zone.closest('.form-block') : null;
    var head = block && block.querySelector('.fb-head strong');
    var base = zone.dataset.label || '';
    if (!head || !base) return;
    var key = String(zone.dataset.key || '');
    var index = key.indexOf('#') >= 0 ? Number(key.slice(key.indexOf('#') + 1)) - 1 : 0;
    /* 放图之后这一槽扮演什么：两栖型号第一槽没图时是「参考图」，放了图就是这次要改的
       「待编辑原图」。只用于改标题，不参与必填判定（两栖永远不必填）。 */
    var role = zone.dataset.bucket === 'images' ? imageFileRole(state.model, index) : '';
    var label = zone.classList.contains('has-file') && role
      ? (roleLabelOf(state.model, role) || base) : base;
    var seq = key.indexOf('#') >= 0 ? key.slice(key.indexOf('#') + 1) : '';
    head.textContent = label + (zone.dataset.single === '1' || !seq ? '' : ' ' + seq);
  }

  /* 图上这一槽的角色（放图后）：声明了编辑就是原图，只有参考生图就是参考主体。 */
  function imageFileRole(model, index) {
    if (index !== 0) return '';
    var ops = opsOf(model);
    if (ops.indexOf('image.edit') >= 0) return 'source';
    if (ops.indexOf('image.r2i') >= 0) return 'subject';
    return '';
  }

  /* 「这一次在做什么」：模型声明 + 此刻放了几张图。徽章说能力，这行说当下，
     两栖型号才能说清「放图 = 转成编辑」，而不是让用户自己猜。 */
  function paintRunMode() {
    var el = $('#modelRunMode');
    if (!el) return;
    var ops = opsOf(state.model);
    var images = imageSlotCount();
    var canT2i = ops.indexOf('image.t2i') >= 0;
    var canEdit = ops.indexOf('image.edit') >= 0;
    var canRef = ops.indexOf('image.r2i') >= 0;
    var text = '';
    if (canEdit && (images || !canT2i)) {
      text = images ? '图生图 · 已放 ' + images + ' 张原图' : '图生图 · 需要待编辑原图';
    } else if (canRef && (images || !canT2i)) {
      text = images ? '参考生图 · 已放 ' + images + ' 张参考' : '参考生图 · 需要参考主体';
    } else if (canT2i) {
      text = (canEdit || canRef) ? '文生图 · 放图后转编辑' : '文生图';
    }
    el.hidden = !text;
    el.textContent = text ? '当前：' + text : '';
  }

  /* UI2：应用页标题 / 提示词 placeholder 跟随展示别名与一句话简介（不覆盖原名逻辑） */
  function metaOfAsset(id) {
    try { return window.TingyinUI2 ? window.TingyinUI2.asset(id) : null; } catch (e) { return null; }
  }

  function paintMetaLabels(model) {
    if (!model) return;
    var meta = metaOfAsset(model.id);
    var shown = (meta && meta.display_name) || model.label || model.id;
    if (window.TingyinUI2 && window.TingyinUI2.displayName) {
      try { shown = window.TingyinUI2.displayName(model); } catch (e) { /* 兜底原逻辑 */ }
    }
    var nameEl = $('#modelName');
    if (nameEl) nameEl.textContent = shown;
    document.title = shown + ' · 模型应用';
    var kind = model.output_kind || model.mode || 'image';
    var text = MODE_TEXT[kind] || MODE_TEXT.image;
    var input = $('#promptInput');
    if (input) {
      input.placeholder = (meta && meta.short_desc ? meta.short_desc + '。' : '') + text.prompt;
    }
  }

  function renderModel() {
    var model = state.model;
    var kind = model.output_kind || model.mode || 'image';
    var text = MODE_TEXT[kind] || MODE_TEXT.image;
    $('#modelName').textContent = model.label || model.id;
    var badge = $('#modelKind');
    badge.hidden = false;
    badge.className = 'kind-badge ' + kind;
    badge.textContent = KIND_LABEL[kind] || kind;
    /* 模式徽章：紧跟在类型徽章后面，点不到、只说明这个模型能怎么用 */
    var modeBadge = $('#modelMode');
    if (modeBadge) {
      var mode = modeBadgeOf(model);
      modeBadge.hidden = !mode;
      if (mode) {
        modeBadge.className = 'kind-badge mode-badge ' + mode.cls;
        modeBadge.textContent = mode.text;
        modeBadge.title = '按模型声明的生成动作标注';
      }
    }
    paintMetaLabels(model);
    $('#runHint').textContent = text.hint;
    var btn = $('#runBtn');
    if (btn.lastChild && btn.lastChild.nodeType === 3) btn.lastChild.textContent = text.run;

    renderQwenModes(model);
    renderSlots(model.inputs || {});
    paintRunMode();
    renderPrompt(model.params || {});
    renderParams(model.params || {});
    loadPresets();
    renderShow(model);
    paintModelChip(model);
    $('#pageBody').hidden = false;
    refreshEstimate();
  }

  /* 顶部「换模型」胶囊：这一页管一个模型，换模型 = 换一页，所以只负责打开选择弹窗，
     选中后按 id 跳转。参数（prompt/宽高）不跟过去——不同模型的参数面不一样，
     硬塞过去往往是错的；真要带，走模板跳转那条既有的 query 预填路径。 */
  function paintModelChip(model) {
    var chip = $('#modelChip');
    if (!chip || !model) return;
    chip.hidden = false;
    var kind = String(model.capability || model.output_kind || model.mode || 'image');
    var text = $('#modelChipText');
    if (text) text.textContent = '换' + (KIND_LABEL[kind] || '') + '模型';
    chip.onclick = function () {
      if (!window.ModelPicker) { toast('选择弹窗没有加载，刷新页面再试', true); return; }
      var mode = '';
      try {
        var meta = (window.TingyinUI2 && window.TingyinUI2.asset)
          ? window.TingyinUI2.asset(model.id) : null;
        mode = (meta && meta.mode) || '';
      } catch (err) { mode = ''; }
      window.ModelPicker.open({
        kind: kind === 'text' || kind === 'multimodal' ? '' : kind,
        currentId: model.id,
        /* 换模型默认停在同一任务类型（文生图 / 编辑 / 首尾帧…），
           别把编辑页一换就换到文生模型；弹层里仍可切别的档。 */
        task: mode || '',
        onPick: function (row) {
          if (!row || row.id === model.id) return;
          location.href = '/model-app?id=' + encodeURIComponent(row.id);
        }
      });
    };
  }

  /* 大图放大：舞台上的效果示例与生成结果共用同一个灯箱（openLightbox）。
     点图与右上角 ⤢ 都走这里，视频也能看大图；没有可放的媒体就把按钮收起来。 */
  function setStageZoom(url, kind) {
    var btn = $('#stageZoom');
    var img = $('#coverImg');
    var can = !!url && (kind === 'image' || kind === 'video');
    state.stageUrl = can ? url : '';
    if (btn) btn.hidden = !can;
    if (img) img.classList.toggle('can-zoom', can && kind === 'image');
  }

  /* 右侧「本次提示词」卡：只认提交那一刻的快照（state.lastRun）或历史任务带回的
     prompt，不读当前输入框——用户改了提示词之后，右边这张图对的是旧那段话。
     长提示词默认折三行，给「展开 / 收起」；字数按去空白后的字符数算，和上游计费
     口径里的「字数」不是一回事，这里只是让人知道这段话多长。 */
  function renderPromptCard(run) {
    var box = $('#showPrompt');
    if (!box) return;
    var text = String((run && run.prompt) || '').trim();
    if (!text) { box.hidden = true; return; }
    box.hidden = false;
    var body = $('#spText');
    body.textContent = text;
    body.classList.remove('open');
    $('#spCount').textContent = text.replace(/\s/g, '').length + ' 字';
    var chips = [];
    var model = (run && run.model) || state.model || {};
    var chipName = (window.TingyinUI2 && window.TingyinUI2.displayName)
      ? window.TingyinUI2.displayName(model) : (model.label || model.id);
    if (chipName) chips.push(['模型', chipName]);
    var p = (run && run.params) || {};
    if (p.aspect_ratio) chips.push(['比例', p.aspect_ratio]);
    if (p.resolution) chips.push(['档位', p.resolution]);
    if (p.width && p.height) chips.push(['尺寸', p.width + '×' + p.height]);
    var count = p.count || p.n || p.max_images;
    if (count) chips.push(['张数', count]);
    if (p.seconds) chips.push(['时长', cleanSecLabel(p.seconds)]);
    $('#spChips').innerHTML = chips.map(function (row) {
      return '<span class="sp-chip"><i>' + esc(row[0]) + '</i>' + esc(row[1]) + '</span>';
    }).join('');
    /* 折行判定要等排版完成：同步读 scrollHeight 在 display:none 刚转显示时会拿到 0 */
    requestAnimationFrame(function () {
      var fold = $('#spFold');
      if (!fold) return;
      var over = body.scrollHeight - body.clientHeight > 4;
      fold.hidden = !over;
      fold.textContent = '展开';
      body.classList.remove('open');
    });
  }

  function bindShowTools() {
    var zoom = $('#stageZoom');
    var img = $('#coverImg');
    /* 示例提示词入口两处（提示词下方标签 + 右栏示例卡片）：各自委托，
       点一下把 prompt（及示例带的参数）填进左侧表单；点「复制」只复制文本。 */
    ['#promptExamples', '#showExamples'].forEach(function (selector) {
      var box = $(selector);
      if (!box || !box.addEventListener) return;
      box.addEventListener('click', function (ev) {
        var cp = ev.target && ev.target.closest ? ev.target.closest('[data-example-copy]') : null;
        if (cp) {
          var item = examplePromptsOf(state.model)[parseInt(cp.getAttribute('data-example-copy'), 10)];
          if (!item) return;
          ev.stopPropagation();
          var text = String(item.prompt || '');
          function done() {
            cp.textContent = '已复制';
            setTimeout(function () { cp.textContent = '复制'; }, 1200);
          }
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text, done); });
          } else {
            fallbackCopy(text, done);
          }
          return;
        }
        var hit = ev.target && ev.target.closest ? ev.target.closest('[data-example]') : null;
        if (hit) applyExample(parseInt(hit.getAttribute('data-example'), 10));
      });
    });
    function openStage(ev) {
      if (ev) ev.stopPropagation();
      if (state.stageUrl) openLightbox(state.stageUrl);
    }
    if (zoom) zoom.addEventListener('click', openStage);
    if (img) img.addEventListener('click', function () {
      if (state.stageUrl && mediaKind(state.stageUrl) === 'image') openStage();
    });
    var fold = $('#spFold');
    var body = $('#spText');
    if (fold && body) {
      fold.addEventListener('click', function () {
        var open = body.classList.toggle('open');
        fold.textContent = open ? '收起' : '展开';
      });
    }
    var copy = $('#spCopy');
    if (copy && body) {
      copy.addEventListener('click', function () {
        var text = body.textContent || '';
        function done() {
          copy.textContent = '已复制';
          setTimeout(function () { copy.textContent = '复制'; }, 1200);
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text, done); });
        } else {
          fallbackCopy(text, done);
        }
      });
    }
  }

  /* 剪贴板兜底：http 下（非 localhost）navigator.clipboard 不可用，老办法还能用 */
  function fallbackCopy(text, done) {
    var area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选中文案', true); }
    area.remove();
  }

  /* 目录声明的上传区顺序：三个批量桶在前（用户熟悉的位置），其余按声明顺序跟在后面。
     除了这层排序，这里不认识任何具体桶名。 */
  function slotBuckets(inputs) {
    var keys = Object.keys(inputs || {}).filter(function (key) {
      return inputs[key] && typeof inputs[key] === 'object';
    });
    var head = BUCKET_ORDER.filter(function (key) { return keys.indexOf(key) >= 0; });
    return head.concat(keys.filter(function (key) { return head.indexOf(key) < 0; }));
  }

  /* 一个上传区收什么：目录显式写的 accept 优先，缺省按批量桶名推单个类型。 */
  function acceptOf(bucket, decl) {
    var accept = (decl && decl.accept) || '';
    if (ACCEPT_TYPE[accept]) return accept;
    if (ACCEPT_TYPE[bucket]) return bucket.slice(0, -1);
    return 'image';
  }

  function renderSlots(inputs) {
    var box = $('#slotBlocks');
    var html = '';
    var notes = [];
    slotBuckets(inputs).forEach(function (bucket) {
      var decl = inputs[bucket];
      /* 单值通道（接续源这类）只有一份文件，`single` 由目录声明：
         提交时走顶层同名键（refs.context_video = {url}），不是数组。 */
      var single = !!decl.single;
      var kind = acceptOf(bucket, decl);
      /* 目录带 slots 就用真实槽名；空数组只有配「云端也没参考图通道」时才拦：
         云端契约（protocol_v2）的 body 里有 {{refs.images}} 这类键，上传的文件
         执行端会按契约顺序塞进去，slots 只是本地工作流的概念——按 slots=[]
         拦掉云端型号，用户就永远看不到上传入口（zzai 编辑系实测）。
         判据：本模型走云端契约（external/cloud）时，空 slots 等价「按 max 渲染」。 */
      var cloud = isCloudModel();
      var declared = Array.isArray(decl.slots) && decl.slots.length ? decl.slots : null;
      if (declared === null && Array.isArray(decl.slots) && !decl.slots.length && !cloud) {
        notes.push((decl.label || SLOT_LABEL[bucket] || bucket) +
          '：模板未声明素材槽，上传不会生效，请到「模型接入」补契约');
        return;
      }
      /* 旁路节点（云端标了 bypassed）的槽位照旧渲染：工作流里本来就占位，
         只是本次运行不生效，标出来让用户知道别白传。 */
      var off = Array.isArray(decl.bypassed) ? decl.bypassed.map(String) : [];
      var list = declared
        ? declared.map(function (name) { return { slot: name, off: off.indexOf(String(name)) >= 0 }; })
        : implicitSlots(bucket, decl, single);
      var label = decl.label || SLOT_LABEL[bucket] || bucket;
      list.forEach(function (item, index) {
        var key = bucket + '#' + (index + 1);
        /* 图片第一槽按声明换成角色名：「待编辑原图 / 参考主体」。显式写了 label 的条目优先，
           那是模板作者自己起的名字，比我们推的更准。 */
        var role = bucket === 'images' ? imageSlotRole(state.model, index) : '';
        var slotLabel = decl.label || roleLabelOf(state.model, role) || label;
        var required = bucket === 'images' && imageSlotRequired(state.model, role);
        html += '<div class="form-block' + (item.off ? ' is-bypassed' : '') + '"><div class="fb-head">' +
          '<strong>' + esc(slotLabel) + (single ? '' : ' ' + (index + 1)) + '</strong>' +
          '<small>' + esc(slotText(item.slot)) +
          (item.off ? '（离线节点，本次不生效）' : '') +
          (required ? '<span class="slot-req">必填</span>' : '') + '</small></div>' +
          '<div class="slot-row"><div class="slot-up" data-key="' + esc(key) + '"' +
          ' data-slot="' + esc(item.slot) + '" data-bucket="' + esc(bucket) + '"' +
          ' data-label="' + esc(slotLabel) + '"' + ' data-kind="' + esc(kind) + '"' +
          ' data-req="' + (required ? '1' : '0') + '"' +
          ' data-single="' + (single ? '1' : '0') + '">' +
          esc(slotPlaceholder(slotLabel, single, required)) + '</div></div></div>';
      });
    });
    if (notes.length) {
      html += '<div class="slot-note">' + notes.map(esc).join('<br>') + '</div>';
    }
    box.innerHTML = html;
    box.hidden = !html.length;
    wireSlots(box);
  }

  /* 槽位占位文案：首次渲染 / 移除后 / 上传失败回退三处共用，
     否则失败一次就退成「点击或拖入素材」，参考图/参考视频的字样丢了。
     required 只在模型没有文生图退路时给（见 imageSlotRequired）。 */
  function slotPlaceholder(label, single, required) {
    return '点击或拖入' + (label || '素材') +
      (required ? '（必填）' : (single ? '' : '（可选）'));
  }

  function implicitSlots(bucket, decl, single) {
    var count = single ? 1 : Math.max(1, Math.min(Number(decl.max || 1), 9));
    var out = [];
    for (var i = 1; i <= count; i++) out.push({ slot: '' });
    return out;
  }

  function wireSlots(box) {
    box.querySelectorAll('.slot-up').forEach(function (zone) {
      var input = document.createElement('input');
      input.type = 'file';
      input.hidden = true;
      input.accept = ACCEPT_TYPE[zone.dataset.kind] || 'image/*';
      zone.parentNode.appendChild(input);
      zone.addEventListener('click', function () { input.click(); });
      input.addEventListener('change', function () {
        if (input.files && input.files[0]) uploadSlot(zone, input.files[0]);
      });
      ['dragover', 'dragenter'].forEach(function (name) {
        zone.addEventListener(name, function (ev) { ev.preventDefault(); zone.classList.add('is-drag'); });
      });
      zone.addEventListener('drop', function (ev) {
        ev.preventDefault();
        zone.classList.remove('is-drag');
        var file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
        if (file) uploadSlot(zone, file);
      });
    });
  }

  async function uploadSlot(zone, file) {
    zone.textContent = '上传中…';
    var form = new FormData();
    form.append('files', file, file.name);
    try {
      var out = await api('/api/upload', { method: 'POST', body: form });
      /* 后端 /api/upload 返回 {files:[...]}（与 apps.js / 画布各处的解析一致）。
         这里历史上一度读 results，字段对不上就恒抛「上传失败」——两个键都收，别再退回去。 */
      var item = (out.files || out.results || [])[0] || {};
      var url = item.url || '';
      if (!url) throw new Error(item.error || '上传失败');
      var kind = zone.dataset.kind || 'image';
      state.slots[zone.dataset.key] = {
        url: url, bucket: zone.dataset.bucket, kind: kind,
        single: zone.dataset.single === '1', slot: zone.dataset.slot || ''
      };
      zone.classList.add('has-file');
      relabelSlotHead(zone);
      paintRunMode();
      zone.innerHTML = '';
      /* 参考素材传完就能确认内容：图片缩略，音/视频直接给播放器（别只显示文件名，
         用户得再去猜传的是哪一段）。控件点击不冒泡到槽位，否则点播放会把选文件弹窗带出来。 */
      if (kind === 'image') {
        var img = document.createElement('img');
        img.src = url;
        img.alt = '参考图预览';
        zone.appendChild(img);
      } else {
        var media = document.createElement(kind === 'video' ? 'video' : 'audio');
        media.src = url;
        media.controls = true;
        media.preload = 'metadata';
        if (kind === 'video') media.playsInline = true;
        media.addEventListener('click', function (ev) { ev.stopPropagation(); });
        zone.appendChild(media);
      }
      zone.insertAdjacentHTML('beforeend',
        esc(file.name) + '<button class="link clear-slot">移除</button>');
      zone.querySelector('.clear-slot').addEventListener('click', function (ev) {
        ev.stopPropagation();
        delete state.slots[zone.dataset.key];
        zone.classList.remove('has-file');
        relabelSlotHead(zone);
        zone.innerHTML = esc(slotPlaceholder(zone.dataset.label, zone.dataset.single === '1',
          zone.dataset.req === '1'));
        paintRunMode();
      });
    } catch (e) {
      zone.classList.remove('has-file');
      zone.textContent = slotPlaceholder(zone.dataset.label, zone.dataset.single === '1',
        zone.dataset.req === '1');
      toast(e.message, true);
    }
  }

  /* 出厂示例（清单行里的 examples / cover）：封面是用户自设或图片类默认图，
     media 是音频/视频类样例；两者都没有时右栏用示例提示词卡片兜底。 */
  function examplePromptsOf(model) {
    var ex = (model && model.examples) || {};
    return Array.isArray(ex.prompts) ? ex.prompts.filter(function (it) {
      return it && String(it.prompt || '').trim();
    }) : [];
  }

  function showMediaOf(model) {
    if (!model) return '';
    if (model.cover) return String(model.cover);
    return String((model.examples || {}).media || '');
  }

  function examplesStageHtml(list) {
    return '<div class="sx-head"><b>示例提示词</b><small>点一条自动填入左侧表单，点复制图标只复制文本</small></div>'
      + '<div class="sx-list">' + list.map(function (it, i) {
        return '<div class="sx-row">'
          + '<button type="button" class="sx-card" data-example="' + i + '" title="' + esc(it.prompt) + '">'
          + '<b>' + esc(it.title || ('示例 ' + (i + 1))) + '</b>'
          + '<span>' + esc(String(it.prompt).slice(0, 120)) + '</span></button>'
          + '<button type="button" class="sx-copy" data-example-copy="' + i + '" title="复制这条示例提示词">复制</button>'
          + '</div>';
      }).join('') + '</div>';
  }

  function renderPrompt(params) {
    var block = $('#promptBlock');
    if (!params.prompt) { block.hidden = true; return; }
    block.hidden = false;
    $('#promptInput').value = params.prompt.default || '';
    var box = $('#promptExamples');
    if (box) {
      var ex = examplePromptsOf(state.model);
      box.hidden = !ex.length;
      box.innerHTML = ex.length ? '<span class="pe-label">示例</span>' + ex.map(function (it, i) {
        return '<button type="button" class="pe-chip" data-example="' + i + '" title="' +
          esc(it.prompt) + '">' + esc(it.title || ('示例 ' + (i + 1))) + '</button>';
      }).join('') : '';
    }
  }

  /* 点示例：填提示词 + 该示例自带的参数（如音乐的速度/歌词/调式）。
     只写表单里真实存在的控件，按输入类型派发 input/change，页面其余联动照常跑。 */
  function applyExample(index) {
    var list = examplePromptsOf(state.model);
    var ex = list[index];
    if (!ex) return;
    var input = $('#promptInput');
    if (input) {
      input.value = String(ex.prompt || '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    var params = (ex.params && typeof ex.params === 'object') ? ex.params : {};
    Object.keys(params).forEach(function (name) {
      var safe = String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      var els = document.querySelectorAll('[data-param="' + safe + '"]');
      Array.prototype.forEach.call(els, function (el) {
        var value = params[name];
        if (el.type === 'checkbox') {
          el.checked = !!value;
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
        if (el.dataset && el.dataset.paramFree === '1') return;
        if (el.tagName === 'SELECT') {
          var hit = false;
          Array.prototype.forEach.call(el.options || [], function (opt) {
            if (String(opt.value) === String(value)) hit = true;
          });
          if (!hit) return;
        }
        el.value = value === null || value === undefined ? '' : String(value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
    toast('已填入示例「' + String(ex.title || '示例') + '」');
  }

  /* 下拉选项两种写法都收：目录里的旧声明是 ["2","4"]，新声明（分辨率预设）
   * 是 [{value:"1344x768", label:"1344×768 · 横屏 16:9 · 1.0MP"}]。
   * 标签含中文与乘号，绝不能拿标签文本当提交值。 */
  function paramOptions(decl) {
    return (decl.options || []).map(function (opt) {
      if (opt && typeof opt === 'object') {
        var value = opt.value !== undefined ? opt.value : opt.label;
        return { value: String(value), label: String(opt.label !== undefined ? opt.label : value) };
      }
      return { value: String(opt), label: String(opt) };
    });
  }

  /* 数量档：标准口径 1 / 2 / 4。本地工作流常把 batch_size 声明成 number
     （只有 min/max/step，没有 options），直接走 paramOptions 会得到空数组——
     胶囊和内核 select 一起空掉，提交时数量字段也跟着丢。这里按区间挑标准档，
     既不臆造模型跑不动的值，也不让数量旋钮凭空消失。 */
  function countOptionsOf(decl) {
    var opts = paramOptions(decl);
    if (opts.length) return opts;
    var min = decl && decl.min !== undefined ? Number(decl.min) : 1;
    var max = decl && decl.max !== undefined ? Number(decl.max) : 4;
    if (!Number.isFinite(min)) min = 1;
    if (!Number.isFinite(max)) max = 4;
    var picked = ['1', '2', '4'].filter(function (v) {
      return Number(v) >= min && Number(v) <= max;
    });
    return (picked.length ? picked : [String(min)]).map(function (v) {
      return { value: v, label: v };
    });
  }

  /* 时长档：标准口径 5 / 10 / 15 秒。H3 这类 number 声明没有 options，
     按 min/max 挑标准档；只列模板跑得到的秒数，避免胶囊点了提交被拒。
     max 为 null / 缺省 = 不设上限（2026-12-12 取消时长上限），只按 min 过滤。 */
  /* UI2：时长只展示干净秒数（5.166667 → 5s，真半秒档保留 2.5s）；提交值不变 */
  function cleanSecLabel(v) {
    var u = window.TingyinUI2;
    var n = Number(v);
    if (u && u.cleanSeconds && Number.isFinite(n)) return u.cleanSeconds(n) + 's';
    return (Number.isFinite(n) && !Number.isInteger(n) ? n.toFixed(1) : String(v)) + 's';
  }

  /* 分块语义：duration_seconds 落点是 chunks（目录 unit='chunks'，旧缓存
     靠声明文案认）。这类模板值是块数不是秒数：按秒摆 5/10/15 胶囊，
     点「15s」实际下发 15 块 = 75 秒（h3-continuum，2026-12-23 实测）。 */
  function durIsChunks(decl) {
    if (!decl) return false;
    if (decl.unit === 'chunks') return true;
    return /分块/.test(String(decl.label || '') + String(decl.hint || ''));
  }
  function durChunkSeconds(decl) {
    var n = Number(decl && decl.chunk_seconds);
    if (n > 0) return n;
    var m = String((decl && decl.label) || '').match(/每块\s*(\d+(?:\.\d+)?)\s*秒/);
    return m ? Number(m[1]) : 5;
  }
  function durLabelOf(decl, v) {
    if (durIsChunks(decl)) {
      var secs = Number(v) * durChunkSeconds(decl);
      return v + '块≈' + (Number.isInteger(secs) ? secs : secs.toFixed(1)) + 's';
    }
    return cleanSecLabel(v);
  }
  function durDeclOf() {
    return (((state.model || {}).params) || {}).duration_seconds || {};
  }

  function durationOptionsOf(decl) {
    if (durIsChunks(decl)) {
      var cmin = decl.min !== undefined && decl.min !== null ? Number(decl.min) : 1;
      var cmax = decl.max !== undefined && decl.max !== null ? Number(decl.max) : Infinity;
      var picks = [1, 3, 6].filter(function (v) { return v >= cmin && v <= cmax; });
      var cdef = Number(decl.default);
      if (Number.isFinite(cdef) && cdef >= cmin && cdef <= cmax &&
          picks.indexOf(cdef) < 0) picks.push(cdef);
      return picks.sort(function (a, b) { return a - b; }).map(function (v) {
        return { value: String(v), label: durLabelOf(decl, v) };
      });
    }
    var opts = paramOptions(decl);
    if (opts.length) {
      /* 清洁显示 + 去重：帧数换算来的 5.166667 与 5 显示成同一颗 5s，只留一颗；
         提交 value 仍是声明原值，不碰协议。 */
      var seen = {};
      return opts.map(function (o) {
        return { value: String(o.value), label: cleanSecLabel(o.value) };
      }).filter(function (o) {
        if (seen[o.label]) return false;
        seen[o.label] = true;
        return true;
      });
    }
    var min = decl && decl.min !== undefined && decl.min !== null ? Number(decl.min) : 1;
    if (!Number.isFinite(min)) min = 1;
    var hasMax = decl && decl.max !== undefined && decl.max !== null;
    var max = hasMax ? Number(decl.max) : Infinity;
    if (hasMax && !Number.isFinite(max)) max = Infinity;
    return [5, 10, 15].filter(function (v) { return v >= min && v <= max; })
      .map(function (v) { return { value: String(v), label: v + 's' }; });
  }

  /* 时长滑轨口径（UI2）：整数秒步进，只保下限、不设上限（2026-12-12 取消时长上限）；
     模型自己声明了上限才跟声明走。实现复用 lib/footer-bar.js（bounds），
     与画布 dock 的区间/夹取同一份。 */
  function durUiBounds(decl) {
    var d = decl || {};
    if (durIsChunks(d)) {
      /* 滑轨按块数走：上限是声明的块数上限（16 块），不是秒数上限 15 */
      return { lo: Number(d.min) || 1,
               hi: (d.max === null || d.max === undefined) ? 16 : Number(d.max),
               step: 1, def: Number(d.default) || 3 };
    }
    var fb = window.TingyinFooter || null;
    if (fb && fb.bounds) {
      return fb.bounds({ min: d.min, max: d.max, step: d.step, default: d.default },
        { lo: 1, hi: null, step: 1 });
    }
    return { lo: 1, hi: null, step: 1, def: 5 };
  }

  /* 本地 H3 这类按 17k+5 帧网格换算的模型才显示帧对齐注（外部 API 不写假帧数） */
  function durAlignOf(model) {
    var m = model || {};
    var sig = String(m.kind || '') + ' ' + String(m.id || '') + ' ' + String(m.workflow || '');
    if (!/h3/i.test(sig)) return null;
    var fps = 24;
    var fpsDecl = (m.params || {}).fps;
    if (fpsDecl && Number(fpsDecl.default) > 0) fps = Number(fpsDecl.default);
    return { fps: fps };
  }

  function durHintText(sec, model) {
    var decl = (((model || {}).params) || {}).duration_seconds || {};
    if (durIsChunks(decl)) {
      return sec + ' 块 · 每块 ' + durChunkSeconds(decl) + ' 秒 · 共约 ' +
        (Number(sec) * durChunkSeconds(decl)) + ' 秒';
    }
    var fb = window.TingyinFooter || null;
    var align = durAlignOf(model);
    if (!fb || !fb.durHint || !align) return '';
    return fb.durHint(sec, align);
  }

  function paramLabel(name, decl) {
    /* UI2：中文名与问号提示统一走 lib/footer-bar.js 的词表（与画布参数卡同一份） */
    var fb = window.TingyinFooter || null;
    var text = (fb && fb.labelOf) ? fb.labelOf(name, decl.label) : (decl.label || name);
    var tip = (fb && fb.tipOf) ? fb.tipOf(name, decl.hint) : (decl.hint || '');
    var title = String(name) + (tip ? ' · ' + tip : '');
    return '<label title="' + esc(title) + '">' + esc(text) +
      ((fb && fb.q) ? fb.q(tip) : '') + '</label>';
  }

  /* ------------------ 比例 / 清晰度：同一份档位表的两个维度 ------------------
     后端 `decl.groups` 已经按「比例 → 该比例的清晰度档」归好组。旧缓存或第三方
     声明没有 groups 时按档位自带的 aspect_value 现归一次，两处口径必须一致。 */
  /* 比例的可比形态：`16:9` / `横屏 16:9` / `16 / 9` / `16∶9`（全角冒号）都归一成
     `16:9`。只做「能被认出来的比例」，认不出就原样返回，交给精确比较。 */
  function ratioKey(value) {
    var text = String(value === undefined || value === null ? '' : value).trim();
    var hit = text.match(/(\d{1,2})\s*[:：∶/]\s*(\d{1,2})/);
    if (!hit) return text;
    return Number(hit[1]) + ':' + Number(hit[2]);
  }

  function ratioValue(value) {
    var key = ratioKey(value);
    var parts = key.split(':');
    var a = Number(parts[0]), b = Number(parts[1]);
    return a > 0 && b > 0 ? a / b : 0;
  }

  /* 后端的 groups 是「比例 → 该比例的档位」，理论上与 options 同源。但缓存里的旧
     声明、第三方契约、以及改版前的页面都可能出现两种错位：value 写成标签文案
     （`横屏 16:9`）、或某个分组 tiers 是空的。这里统一收口：按归一化后的比例合并
     分组，空分组用 options 里同比例的档补回来。否则前端按 value 精确比较会认不出
     用户刚选的那一项，只能静默退回「按模板尺寸」——用户看到的就是「比例选了，宽高
     没动」。 */
  function normalizeGroups(raw, options) {
    var order = [];
    var map = {};
    (raw || []).forEach(function (group) {
      if (!group) return;
      var key = ratioKey(group.value || group.label || '');
      if (!key) return;
      if (!map[key]) {
        map[key] = { value: String(group.value || key), label: String(group.label || key),
                     tiers: [] , key: key };
        order.push(map[key]);
      }
      (group.tiers || []).forEach(function (tier) { map[key].tiers.push(tier); });
    });
    /* 空分组兜底：按 options 自带的 aspect_value 归组，规则与 sizeGroupsOf 的降级
       分支完全一致（同一个比例键），不引入第二套归组口径。 */
    (options || []).forEach(function (opt) {
      if (!opt || typeof opt !== 'object' || !opt.aspect_value) return;
      var key = ratioKey(opt.aspect_value);
      var group = map[key];
      if (!group) {
        group = { value: String(opt.aspect_value || key),
                  label: String(opt.aspect_label || key), tiers: [], key: key };
        map[key] = group;
        order.push(group);
      }
      var has = group.tiers.some(function (tier) {
        return String(tier.value) === String(opt.value);
      });
      if (!has) {
        group.tiers.push({ value: String(opt.value), mp: Number(opt.mp) || 0,
                           mp_label: String(opt.mp_label || ''),
                           pixels: String(opt.pixels || ''), tier: String(opt.tier || ''),
                           tier_label: String(opt.tier_label || ''),
                           over_cap: !!opt.over_cap });
      }
    });
    return order.filter(function (group) { return (group.tiers || []).length; });
  }

  function sizeGroupsOf(decl) {
    if (!decl) return [];
    if (decl.groups && decl.groups.length) {
      var merged = normalizeGroups(decl.groups, decl.options);
      if (merged.length) return merged;
    }
    return normalizeGroups([], decl.options);
  }

  function sizeRowHtml(name, decl) {
    var groups = sizeGroupsOf(decl);
    var ratios = groups.map(function (group) {
      return '<option value="' + esc(group.value) + '">' +
        esc(group.label || group.value) + '</option>';
    }).join('');
    /* 隐藏的原下拉保留全部档位：提交、selectedResolutionVars、collectPayload 都还在
       按 data-param="resolution" 取值。拆的只是 UI，协议一个字没动。
       本地模板没有 default，第一项留空——否则浏览器默认选第一档，等于每次打开就
       悄悄改了模板尺寸。外部模型（如 A2A Fans）明确声明了 default，就按它预填，
       否则页面显示「按模板尺寸」，用户以为根本没有分辨率旋钮。 */
    var currentRes = (decl.default !== undefined && decl.default !== null)
      ? String(decl.default) : '';
    var flat = '<option value=""' + (currentRes ? '' : ' selected') + '>按模板默认（不改尺寸）</option>' +
      paramOptions(decl).map(function (opt) {
        return '<option value="' + esc(opt.value) + '"' +
          (currentRes && String(opt.value) === currentRes ? ' selected' : '') + '>' +
          esc(opt.label) + '</option>';
      }).join('');
    /* 标准生图模式（image-gen-standard/v1）：比例 / 分辨率 / 数量三组胶囊 + 汇总行。
       画质本地固定标准档，不显示。可见的是胶囊，底下三个 data-size-* / data-param
       内核下拉照旧存在并参与所有联动与提交——胶囊只派发 change，不改协议。 */
    if (isStandardImageMode()) {
      return standardSizeHtml(name, decl, groups, currentRes, flat);
    }
    if (isStandardVideoMode()) {
      return standardVideoSizeHtml(name, decl, groups, currentRes, flat);
    }
    /* 其它产物维持原来的两组下拉，不动。 */
    return '<div class="param-row">' +
      '<label title="画面宽高比，决定形状">比例</label>' +
      '<select data-size-aspect="1"><option value="">按模板尺寸</option>' + ratios +
      '</select></div>' +
      '<div class="param-row">' +
      '<label title="按 1K / 2K / 4K 分组（长边 1024 / 2048 / 4096）；图片默认全部列出，也可自定义宽高">清晰度</label>' +
      '<select data-size-tier="1" disabled><option value="">先选比例</option></select></div>' +
      '<div class="param-hint" data-size-preview="1">按模板尺寸（不改动）</div>' +
      '<select data-param="' + esc(name) + '" hidden>' + flat + '</select>';
  }

  /* 自定义宽高：档位之外的口子。用户填多少就提交多少（WxH 走后端展开，
     不再被目录 max 静默夹小），64–4096 由后端 parse_size 校验。
     输入不挂 data-param，避免触发 SIZE_VARS 的 clearResolution 反向联动。 */
  function customSizeHtml() {
    return '<div class="gp-custom-size">' +
      '<button type="button" class="gp-pill gp-custom-toggle" data-gp-custom="1"' +
      ' title="档位之外自己填宽高，原样出图">' + '自定义' + '</button>' +
      '<div class="gp-custom-box" data-gp-custom-box hidden>' +
      '<input type="number" min="64" max="4096" step="8" data-cw placeholder="宽">' +
      '<span>×</span>' +
      '<input type="number" min="64" max="4096" step="8" data-ch placeholder="高">' +
      '<button type="button" class="gp-custom-apply" data-gp-custom-apply>应用</button>' +
      '<small>64–4096，原样出图不放大</small>' +
      '</div></div>';
  }

  /* 标准生图模式的三组胶囊皮肤。内核下拉仍在，只是收进 .std-gen-kernel 不显示。 */
  function standardSizeHtml(name, decl, groups, currentRes, flat) {
    var params = ((state.model || {}).params) || {};
    var countName = standardCountName();
    var countOpts = countName ? countOptionsOf(params[countName] || {}) : [];
    /* 只取 1 / 2 / 4 三档做胶囊（标准模式口径）；模型若只声明了别的档，照实列出 */
    var wanted = ['1', '2', '4'];
    var shown = wanted.filter(function (w) {
      return countOpts.some(function (o) { return o.value === w; });
    });
    if (!shown.length) shown = countOpts.slice(0, 4).map(function (o) { return o.value; });
    var countPills = shown.map(function (value) {
      return '<button type="button" class="gp-pill" data-gpill="count" data-value="' + esc(value) + '">' +
        '<span class="gp-num">' + esc(value) + '</span> 张</button>';
    }).join('');

    var ratioPills = groups.map(function (g) {
      var wh = String(g.value || '').match(/(\d+)\s*[:：∶/]\s*(\d+)/);
      var icon = aspectIconStyle(wh ? Number(wh[1]) / Number(wh[2]) : 1);
      return '<button type="button" class="gp-pill" data-gpill="ratio" data-value="' + esc(g.value) +
        '" title="' + esc(g.label || g.value) + '"><i class="gp-aspect" style="' + icon + '"></i>' +
        esc(ratioKey(g.value)) + '</button>';
    }).join('');

    var countDecl = countName ? (params[countName] || {}) : {};
    var countDefault = countDecl.default !== undefined && countDecl.default !== null
      ? String(countDecl.default) : '1';
    var ratios = groups.map(function (g) {
      return '<option value="' + esc(g.value) + '">' + esc(g.label || g.value) + '</option>';
    }).join('');
    var countKernel = countName
      ? '<div class="std-gen-kernel"><select data-param="' + esc(countName) + '">' +
        countOpts.map(function (o) {
          return '<option value="' + esc(o.value) + '"' +
            (o.value === countDefault ? ' selected' : '') + '>' + esc(o.label) + '</option>';
        }).join('') + '</select></div>'
      : '';

    return '<div class="gp-wrap std-gen-block" data-std-kind="image">' +
      '<div class="gp-group"><div class="gp-label">比例 <small>决定画面形状</small></div>' +
        '<div class="gp-pills" data-gp-ratios>' + ratioPills + '</div></div>' +
      '<div class="gp-group"><div class="gp-label">分辨率 <small>1K / 2K / 4K · 支持自定义宽高</small></div>' +
        '<div class="gp-pills" data-gp-tiers></div>' +
        customSizeHtml() + '</div>' +
      (countPills
        ? '<div class="gp-group"><div class="gp-label">生成数量 <small>多图结果网格展示</small></div>' +
          '<div class="gp-pills">' + countPills + '</div></div>'
        : '') +
      '<div class="std-gen-summary-row"><span class="gp-summary" data-gp-summary>' +
        gpSummarySvg() + '<span>按模板尺寸 · 1张</span></span></div>' +
      '<div class="std-gen-kernel">' +
        '<select data-size-aspect="1"><option value="">按模板尺寸</option>' + ratios + '</select>' +
        '<select data-size-tier="1" disabled><option value="">先选比例</option></select>' +
        '<select data-param="' + esc(name) + '">' + flat + '</select>' +
      '</div>' + countKernel +
      '</div>';
  }

  /* 标准生视频模式：比例 / 分辨率 / 时长（+ 可选数量）胶囊。
     内核仍是原来的 resolution / duration_seconds / batch_size 控件，
     胶囊只写回内核并派发 change，提交协议一个字没动。 */
  function standardVideoSizeHtml(name, decl, groups, currentRes, flat) {
    var params = ((state.model || {}).params) || {};
    var countName = standardCountName();
    var durDecl = params.duration_seconds || {};
    var durOpts = durationOptionsOf(durDecl);
    var durDefault = durDecl.default !== undefined && durDecl.default !== null
      ? String(durDecl.default) : '5';
    var durPills = durOpts.map(function (o) {
      return '<button type="button" class="gp-pill" data-gpill="duration" data-value="' +
        esc(o.value) + '"><span class="gp-num">' + esc(o.label) + '</span></button>';
    }).join('');

    /* UI2 统一 6 槽位里的「时长」槽：快捷档只出干净整数秒，不设上限（滑块到 30s、
       当前值更大自动抬高；旁边数字框可直接填任意秒数）。帧对齐注只给按 17k+5
       网格换算的本地 H3 显示（最多 1 位小数）。 */
    var durUi = '';
    if (durPills) {
      var db = durUiBounds(durDecl);
      var nowDur = Math.round(Number(durDefault) || db.def || 5);
      var fbDur = window.TingyinFooter || null;
      var dmax = (fbDur && typeof fbDur.sliderMax === 'function')
        ? fbDur.sliderMax(db, nowDur, 30)
        : Math.max(db.hi !== null && db.hi !== undefined ? db.hi : 30, nowDur);
      var dhint = durHintText(nowDur, state.model);
      durUi = '<div class="fp-dur" data-gp-dur-box>' +
        '<input type="range" class="fp-dur-range" data-gp-dur min="' + db.lo +
        '" max="' + dmax + '" step="1" value="' + esc(nowDur) +
        '" aria-label="视频时长（秒）">' +
        '<input type="number" class="fp-dur-num" data-gp-dur-num min="' + db.lo +
        '"' + (db.hi !== null && db.hi !== undefined ? ' max="' + db.hi + '"' : '') +
        ' step="1" value="' + esc(nowDur) + '" aria-label="视频时长（秒）">' +
        '<span class="fp-dur-unit">' + (durIsChunks(durDecl) ? '块' : '秒') + '</span>' +
        '</div>' + '<div class="fp-note" data-gp-dur-hint>' + esc(dhint) + '</div>';
    }

    var countOpts = countName ? countOptionsOf(params[countName] || {}) : [];
    var shown = ['1', '2', '4'].filter(function (w) {
      return countOpts.some(function (o) { return o.value === w; });
    });
    if (!shown.length) shown = countOpts.slice(0, 4).map(function (o) { return o.value; });
    var countPills = shown.map(function (value) {
      return '<button type="button" class="gp-pill" data-gpill="count" data-value="' +
        esc(value) + '"><span class="gp-num">' + esc(value) + '</span> 条</button>';
    }).join('');

    var ratioPills = groups.map(function (g) {
      var wh = String(g.value || '').match(/(\d+)\s*[:：∶/]\s*(\d+)/);
      var icon = aspectIconStyle(wh ? Number(wh[1]) / Number(wh[2]) : 1);
      return '<button type="button" class="gp-pill" data-gpill="ratio" data-value="' + esc(g.value) +
        '" title="' + esc(g.label || g.value) + '"><i class="gp-aspect" style="' + icon + '"></i>' +
        esc(ratioKey(g.value)) + '</button>';
    }).join('');

    var ratioOptions = groups.map(function (g) {
      return '<option value="' + esc(g.value) + '">' + esc(g.label || g.value) + '</option>';
    }).join('');
    var countDecl = countName ? (params[countName] || {}) : {};
    var countDefault = countDecl.default !== undefined && countDecl.default !== null
      ? String(countDecl.default) : '1';
    var countKernel = countName
      ? '<div class="std-gen-kernel"><select data-param="' + esc(countName) + '">' +
        countOpts.map(function (o) {
          return '<option value="' + esc(o.value) + '"' +
            (o.value === countDefault ? ' selected' : '') + '>' + esc(o.label) + '</option>';
        }).join('') + '</select></div>'
      : '';

    return '<div class="gp-wrap std-gen-block" data-std-kind="video">' +
      '<div class="gp-group"><div class="gp-label">比例 <small>决定画面形状</small></div>' +
        '<div class="gp-pills" data-gp-ratios>' + ratioPills + '</div></div>' +
      '<div class="gp-group"><div class="gp-label">分辨率 <small>480P / 640P / 768P / 928P / 1024P / 1088P · 按 16:9 真实短边</small></div>' +
        '<div class="gp-pills" data-gp-tiers></div></div>' +
      (durPills
        ? '<div class="gp-group"><div class="gp-label">视频时长 <small>' +
          (durIsChunks(durDecl) ? '分块 · 每块 ' + durChunkSeconds(durDecl) + ' 秒'
                                : '秒 · H3 按帧对齐') + '</small></div>' +
          '<div class="gp-pills">' + durPills + '</div>' + durUi + '</div>'
        : '') +
      (countPills
        ? '<div class="gp-group"><div class="gp-label">生成数量 <small>多视频结果网格展示</small></div>' +
          '<div class="gp-pills">' + countPills + '</div></div>'
        : '') +
      '<div class="std-gen-summary-row"><span class="gp-summary" data-gp-summary>' +
        gpSummarySvg() + '<span>按模板尺寸 · 5s</span></span></div>' +
      '<div class="std-gen-kernel">' +
        '<select data-size-aspect="1"><option value="">按模板尺寸</option>' + ratioOptions + '</select>' +
        '<select data-size-tier="1" disabled><option value="">先选比例</option></select>' +
        '<select data-param="' + esc(name) + '">' + flat + '</select>' +
      '</div>' +
      '<div class="std-gen-kernel"><select data-param="duration_seconds">' +
        durOpts.map(function (o) {
          return '<option value="' + esc(o.value) + '"' +
            (o.value === durDefault ? ' selected' : '') + '>' + esc(o.label) + '</option>';
        }).join('') + '</select></div>' + countKernel +
      '</div>';
  }

  /* 云端型号（外部 API / 厂商）：素材走契约的 refs 通道，没有「工作流槽位」概念。
     空 slots 对这类模型不是「没声明」，而是「由执行端按契约接入」。 */
  function isCloudModel() {
    var m = state.model || {};
    var src = String(m.source_kind || '');
    return src === 'external' || src === 'cloud';
  }

  /* 标准生图模式判定：显式契约，或「图片产物 + 有分组档位」自动适配。 */
  function isStandardImageMode() {
    var m = state.model || {};
    if (m.standard_mode && String(m.standard_mode.schema || '').indexOf('image-gen-standard') === 0) return true;
    var res = ((m.params || {}).resolution) || {};
    var kind = String(m.kind || m.output_kind || m.type || '').toLowerCase();
    return kind === 'image' && sizeGroupsOf(res).length > 0;
  }

  /* 标准生视频判定：显式契约，或「视频产物 + 有分组档位」自动适配。
     H3 的 kind 是 video-h3，output_kind 才是 video，两边都要认。 */
  function isStandardVideoMode() {
    var m = state.model || {};
    if (m.standard_mode && String(m.standard_mode.schema || '').indexOf('video-gen-standard') === 0) return true;
    var res = ((m.params || {}).resolution) || {};
    var kind = String(m.output_kind || m.kind || m.type || '').toLowerCase();
    return kind.indexOf('video') >= 0 && sizeGroupsOf(res).length > 0;
  }

  function isStandardMode() { return isStandardImageMode() || isStandardVideoMode(); }

  function standardCountName() {
    var params = ((state.model || {}).params) || {};
    if (params.batch_size) return 'batch_size';
    if (params.n) return 'n';
    return '';
  }

  function aspectIconStyle(ratio) {
    /* 与画布参数卡同一口径：长边 20、短边按真实比例（4:3→20×15、3:4→15×20），
       半像素步进，横竖一眼分得清（此前 Math.round 把 9:16 的 11.25 取成 11，
       4:3 的 15 也对，但 3:4 用 20*0.75=15 与 4:3 的 20/1.333=15 同宽；靠长边 20 区分，
       统一成同一函数免得两处公式漂移）。 */
    var r = Number(ratio) > 0 ? Number(ratio) : 1;
    var short = Math.max(5, Math.round(20 * (r >= 1 ? 1 / r : r) * 2) / 2);
    return r >= 1 ? ('width:20px;height:' + short + 'px;')
                  : ('width:' + short + 'px;height:20px;');
  }

  function gpSummarySvg() {
    return '<svg class="gp-sum-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
      '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/></svg>';
  }

  /* 胶囊皮肤全部从内核下拉读当前值：内核是唯一真相，胶囊只反映它。
     这样刷新回填 / 手改宽高 / 脚本预填一律自动同步，不会出现两处打架。 */
  function paintCapsuleSummary() {
    if (!isStandardMode()) return;
    var wrap = document.querySelector('.std-gen-block');
    if (!wrap || typeof wrap.querySelector !== 'function') return;
    var aspectSel = wrap.querySelector('select[data-size-aspect]');
    var tierSel = wrap.querySelector('select[data-size-tier]');
    var ratio = aspectSel ? String(aspectSel.value || '') : '';
    var tier = tierSel ? String(tierSel.value || '') : '';

    /* 比例胶囊高亮 */
    wrap.querySelectorAll('[data-gpill="ratio"]').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-value') === ratio);
    });

    /* 分辨率胶囊：直接读数据层 groups（已按能力裁剪），与内核下拉同源。
       不解析 select 的 HTML 字符串——那会让档位列表多一份靠不住的格式假设。 */
    var tierBox = wrap.querySelector('[data-gp-tiers]');
    if (tierBox) {
      var group = sizeGroupByAspect(ratio);
      /* 未选比例时也列一档（默认第一组）当预览：标准模式要开箱就能看见
         比例/分辨率/数量三组；点分辨率时会自动补选这个比例再写内核。 */
      if (!group) {
        var allGroups = sizeGroupsOf((((state.model || {}).params) || {}).resolution);
        group = allGroups.length ? allGroups[0] : null;
      }
      var tiers = (group && group.tiers) || [];
      tierBox.innerHTML = tiers.map(function (t) {
        var value = String(t.value);
        /* 显示名用 tier_label（参照表真实短边：480P/640P/768P/928P），tier 是稳定 id 不直接上屏 */
        var label = t.tier_label || (t.tier ? String(t.tier) : tierLabelOf(value));
        /* over_cap = 超出这个模型声明的档位。不再隐藏（用户口径：1K/2K/4K 全部列出），
           只加角标 + title 说明代价，避免「点了必有」的错觉。 */
        var over = t.over_cap ? ' is-overcap' : '';
        var tip = t.over_cap
          ? ' title="超出该模型声明的档位：更吃显存，可能失败或画质下降"'
          : '';
        return '<button type="button" class="gp-pill' + over + (value === tier ? ' on' : '') +
          '" data-gpill="tier" data-value="' + esc(value) + '"' + tip + '>' +
          esc(label) + '</button>';
      }).join('');
    }

    /* 数量胶囊高亮 */
    var countName = standardCountName();
    var countSel = countName ? document.querySelector('[data-param="' + countName + '"]') : null;
    var count = countSel ? String(countSel.value || '1') : '1';
    wrap.querySelectorAll('[data-gpill="count"]').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-value') === count);
    });

    var isVideo = wrap.getAttribute('data-std-kind') === 'video';
    var duration = '';
    if (isVideo) {
      var durSel = wrap.querySelector('[data-param="duration_seconds"]');
      duration = durSel ? String(durSel.value || '5') : '5';
      wrap.querySelectorAll('[data-gpill="duration"]').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-value') === duration);
      });
      /* 滑块 / 数字框 / 帧对齐注跟着内核值走（点快捷档、回填、脚本预填都同步） */
      var rangeEl = wrap.querySelector('[data-gp-dur]');
      var durInt = String(Math.round(Number(duration) || 5));
      if (rangeEl) {
        if (Number(durInt) > Number(rangeEl.max || 0)) rangeEl.max = durInt;
        if (String(rangeEl.value) !== durInt) rangeEl.value = durInt;
      }
      var durNumEl = wrap.querySelector('[data-gp-dur-num]');
      if (durNumEl && String(durNumEl.value) !== durInt) durNumEl.value = durInt;
      var durHintEl = wrap.querySelector('[data-gp-dur-hint]');
      if (durHintEl) durHintEl.textContent = durHintText(duration, state.model);
    }

    /* 底部汇总：图片=比例·分辨率·数量；视频=比例·分辨率·时长[·数量]。
       自定义 WxH 不在档位分组里，直接读隐藏 resolution 的原文显示，别误导成模板尺寸。 */
    var sum = wrap.querySelector('[data-gp-summary]');
    if (sum) {
      var resSel = wrap.querySelector('select[data-param="resolution"]');
      var rawRes = resSel ? String(resSel.value || '') : '';
      /* 档位的 value 本身就是像素（如 4096x2304）：先在声明档位里认一下，
         认得出是档位就按「比例 · 清晰度」展示；认不出（用户手填宽高）才判自定义。 */
      var declResOpts = paramOptions((((state.model || {}).params) || {}).resolution || {});
      var isDeclaredSize = declResOpts.some(function (o) {
        return String(o.value) === rawRes;
      });
      var customHit = isDeclaredSize ? null : /^(\d{2,5})[x×](\d{2,5})$/i.exec(rawRes);
      if (customHit) {
        sum.innerHTML = gpSummarySvg() + '<b>自定义</b><span>·</span><b>' +
          esc(customHit[1] + '×' + customHit[2]) + '</b>';
        return;
      }
      var ratioText = ratio ? ratioKey(ratio) : '模板比例';
      var tierText = tier ? tierLabelOf(tier) : '模板尺寸';
      var html = gpSummarySvg() + '<b>' + esc(ratioText) + '</b><span>·</span>' +
        '<b>' + esc(tierText) + '</b><span>·</span>';
      if (isVideo) {
        html += '<b>' + esc(durLabelOf(durDeclOf(), duration)) + '</b>';
        if (countName) html += '<span>·</span><b>' + esc(count) + '条</b>';
      } else {
        html += '<b>' + esc(count) + '张</b>';
      }
      sum.innerHTML = html;
    }
  }

  /* 从档位 value（如 2048x1152 / 1.0MP 描述）取简短档位名（1K / 2K / 4K） */
  function tierLabelOf(value) {
    var all = resolutionOptions();
    var hit = all.filter(function (o) { return String(o.value) === String(value); })[0];
    if (hit && hit.tier_label) return String(hit.tier_label);
    if (hit && hit.tier) return String(hit.tier);
    var text = String(value || '');
    if (/4096|4K/i.test(text)) return '4K';
    if (/2048|2K/i.test(text)) return '2K';
    if (/1024|1K/i.test(text)) return '1K';
    return text || '模板';
  }

  /* 选中项 → 分组：先精确比，再比归一化比例（`横屏 16:9` / `16∶9` 都算 16:9），
     最后按比例数值就近（容差 3%）。三级匹配是因为 select 的 value 既可能来自后端
     groups，也可能来自旧声明里把标签文案当 value 的那一份 —— 只做 `===` 时，用户
     每选一次比例都会静默失败，宽高停在上一次的值。 */
  function sizeGroupByAspect(value) {
    var groups = sizeGroupsOf((((state.model || {}).params) || {}).resolution);
    var raw = String(value === undefined || value === null ? '' : value);
    if (!raw) return null;
    var i;
    for (i = 0; i < groups.length; i++) {
      if (String(groups[i].value) === raw) return groups[i];
    }
    var key = ratioKey(raw);
    for (i = 0; i < groups.length; i++) {
      if (ratioKey(groups[i].value) === key || ratioKey(groups[i].label) === key) return groups[i];
    }
    var want = ratioValue(raw);
    if (!want) return null;
    var best = null;
    var bestGap = 0.03;
    for (i = 0; i < groups.length; i++) {
      var got = ratioValue(groups[i].value);
      if (!got) continue;
      var gap = Math.abs(got - want) / want;
      if (gap < bestGap) { bestGap = gap; best = groups[i]; }
    }
    return best;
  }

  function sizeGroupByTier(value) {
    var groups = sizeGroupsOf((((state.model || {}).params) || {}).resolution);
    for (var i = 0; i < groups.length; i++) {
      var tiers = groups[i].tiers || [];
      for (var j = 0; j < tiers.length; j++) {
        if (String(tiers[j].value) === String(value)) return groups[i];
      }
    }
    return null;
  }

  /* 清晰度按 1K / 2K / 4K 分组（用户口径：分辨率还是分为 1k、2k、4k）。
     后端给每档打了 tier（长边就近：1024/2048/4096），这里用 optgroup 分三组；
     细分档照旧列在组内，value 不变、提交协议不变。没有 tier 的旧缓存退回单组。 */
  var TIER_ORDER = ['1K', '2K', '4K'];
  function sizeTierOptions(group) {
    var tiers = (group && group.tiers) || [];
    var labelled = tiers.filter(function (t) { return TIER_ORDER.indexOf(t.tier) >= 0; });
    if (!labelled.length) {
      return tiers.map(function (tier) {
        var label = String(tier.mp_label || '') + (tier.pixels ? ' · ' + tier.pixels : '');
        return '<option value="' + esc(tier.value) + '">' + esc(label.trim()) + '</option>';
      }).join('');
    }
    return TIER_ORDER.map(function (tierName) {
      var rows = tiers.filter(function (t) { return t.tier === tierName; });
      if (!rows.length) return '';
      var opts = rows.map(function (tier) {
        var label = tier.pixels ? String(tier.pixels) : String(tier.mp_label || tier.value);
        return '<option value="' + esc(tier.value) + '">' + esc(label) + '</option>';
      }).join('');
      return '<optgroup label="' + esc(tierName) + '">' + opts + '</optgroup>';
    }).join('');
  }

  /* 推荐档 = 该比例下最接近 1MP 的那档（后端标 standard）。选比例但没选清晰度时
     直接落到推荐档，否则组合不出像素，用户选的比例会静默失效。 */
  function sizeRecommended(group) {
    var tiers = (group && group.tiers) || [];
    for (var i = 0; i < tiers.length; i++) if (tiers[i].standard) return tiers[i];
    return tiers[0] || null;
  }

  /* 唯一写入口：两个可见下拉都落到隐藏的 resolution 上，展开逻辑全部复用 */
  function setResolution(value) {
    var sel = document.querySelector('select[data-param="resolution"]');
    if (sel) sel.value = value || '';
    /* 档位变化时把「画面比例」参数跟着对齐（同一件事的两个面：像素档定形状，
       ratio 参数原样进 metadata.ratio）。只在模型声明了 ratio 参数时做，
       且用户手改 ratio 下拉后这里会再被覆盖——以最后一次操作为准，与画布参数卡同口径。 */
    syncRatioParam(value);
    syncFromResolution();
    paintSizePreview();
  }

  /* 把 resolution 像素档自带的 aspect_value 写进 ratio 参数（声明了才有）。
     自定义宽高不在档位表里时不动 ratio——自由比例本来就该由用户自己挑。 */
  function syncRatioParam(resolutionValue) {
    var ratioSel = document.querySelector('select[data-param="ratio"]');
    if (!ratioSel) return;
    var decl = ((state.model || {}).params || {}).resolution || {};
    var hit = (decl.options || []).filter(function (o) {
      return String(o.value) === String(resolutionValue);
    })[0];
    var aspect = hit && String(hit.aspect_value || '');
    if (aspect && Array.from(ratioSel.options).some(function (o) { return o.value === aspect; })) {
      ratioSel.value = aspect;
    }
  }

  /* 自定义宽高：写进隐藏 resolution，走和档位完全一样的展开/提交链路。
     填的值优于任何档位，所以直接 setResolution；摘要显示实际像素。 */
  function applyCustomSize() {
    var wrap = document.querySelector('.std-gen-block');
    if (!wrap) return;
    var wEl = wrap.querySelector('[data-cw]');
    var hEl = wrap.querySelector('[data-ch]');
    var w = Number(wEl && wEl.value), h = Number(hEl && hEl.value);
    if (!(w >= 64 && w <= 4096 && h >= 64 && h <= 4096)) {
      toast('宽高需在 64–4096 之间');
      return;
    }
    wEl.value = String(w); hEl.value = String(h);
    setResolution(w + 'x' + h);
    var preview = document.querySelector('[data-size-preview]');
    if (preview) preview.textContent = '自定义输出 ' + w + ' × ' + h + '（原样提交，不放大）';
    toast('已设为自定义尺寸 ' + w + ' × ' + h);
  }

  /* `custom` 只由「手改宽高」这条路径传 true：那时 resolution 是空的，但面板上
     明明写着一组具体的宽高，再显示「按模板尺寸」就是在骗人 —— 用户会以为自己的
     输入被忽略了，也就是他说的「比例和高宽没联动」。 */
  function paintSizePreview(custom) {
    paintCapsuleSummary();
    var box = document.querySelector('[data-size-preview]');
    if (!box) return;
    var sel = document.querySelector('select[data-param="resolution"]');
    var value = sel ? sel.value : '';
    if (!value) {
      if (custom) {
        var w = document.querySelector('[data-param="width"]');
        var h = document.querySelector('[data-param="height"]');
        var dw = w ? Number(w.value) : 0;
        var dh = h ? Number(h.value) : 0;
        if (dw > 0 && dh > 0) {
          box.textContent = '按宽高 ' + dw + ' × ' + dh + '（手填值，不锁比例）';
          return;
        }
      }
      box.textContent = '按模板尺寸（不改动）';
      return;
    }
    var hit = resolutionOptions().filter(function (opt) {
      return String(opt.value) === String(value);
    })[0];
    var pixels = hit && (hit.pixels || hit.value) ? String(hit.pixels || hit.value) : value;
    box.textContent = '实际输出 ' + pixels +
      (hit && hit.mp_label ? ' · ' + String(hit.mp_label) : '');
  }

  function onSizeAspect(sel) {
    var group = sizeGroupByAspect(sel.value);
    var tierSel = document.querySelector('select[data-size-tier]');
    if (!tierSel) return;
    if (!group) {
      /* 认不出这个比例时别再假装「按模板尺寸」—— 那会把用户刚选的形状静默丢掉，
         宽高停在上一次的值，看上去就是「比例和高宽没联动」。说清楚为什么。 */
      tierSel.disabled = true;
      tierSel.innerHTML = '<option value="">这个比例暂无档位</option>';
      setResolution('');
      var box = document.querySelector('[data-size-preview]');
      if (box) box.textContent = '这个比例没有可用档位，换一个比例或直接填宽高';
      return;
    }
    tierSel.disabled = false;
    tierSel.innerHTML = sizeTierOptions(group);
    var pick = sizeRecommended(group);
    tierSel.value = pick ? String(pick.value) : '';
    setResolution(tierSel.value);
  }

  /* 渲染后按 resolution 现值回填两个可见下拉：刷新页面时浏览器会恢复隐藏下拉的
     值却不派发 change，只靠事件联动会出现「下面写着 1344×768、上面写着按模板」。 */
  function paintSizeControls() {
    var aspectSel = document.querySelector('select[data-size-aspect]');
    var tierSel = document.querySelector('select[data-size-tier]');
    if (!aspectSel || !tierSel) return;
    var sel = document.querySelector('select[data-param="resolution"]');
    var value = sel ? String(sel.value || '') : '';
    var group = value ? sizeGroupByTier(value) : null;
    if (!group) {
      aspectSel.value = '';
      tierSel.disabled = true;
      tierSel.innerHTML = '<option value="">先选比例</option>';
      paintSizePreview();
      return;
    }
    aspectSel.value = group.value;
    tierSel.disabled = false;
    tierSel.innerHTML = sizeTierOptions(group);
    tierSel.value = value;
    paintSizePreview();
  }

  /* 「分辨率」展开后写的就是这些变量（画幅 / 清晰度 / 宽高）：给它们挂「随分辨率」
     标记，用户才知道这两个控件是一回事，而不是两套尺寸各填各的。 */
  /* 标准变量 = 通用参数；其余是模型自己开放的自定义参数（c_* 等）。
     两个前端同一份白名单，参数分区才不会一个页一个样。

     2026-12-10 起这份名单只是**兜底**：服务端 `param_panel`（统一参数封装层）对
     第三方型号给出字段、中文名与归段（`ratio` / `seconds` / `tier` 这类各家叫法都
     归到同一颗旋钮），面板认得的名字一律听面板的；面板没表态的（本地模板的
     `steps` / `megapixels` 之类）才落到这份表，免得把老模板熟悉的参数挤进自定义。 */
  var STANDARD_PARAMS = ['resolution', 'aspect_ratio', 'megapixels', 'width', 'height',
    'seed', 'steps', 'cfg', 'duration_seconds', 'total_frames', 'guidance_strength',
    'batch_size', 'negative_prompt', 'fps'];

  function paramSpec() {
    var spec = (state.model && state.model.param_panel) || null;
    return (spec && spec.schema) ? spec : null;
  }

  /* 名字 → 归段与顺序：{ group: 'standard'|'custom', order: 数字, role }
     归段取「面板说通用 或 老白名单说通用」——面板认得的是第三方型号的口径
     （ratio / seconds / tier），老白名单认得的是本地模板的（megapixels / steps）；
     两边都说不是，才进自定义。 */
  function paramRank(name) {
    var spec = paramSpec();
    var list = (spec && spec.fields) || [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].name) === String(name)) {
        var std = list[i].group === 'standard' || isStandardParamFallback(name);
        return { group: std ? 'standard' : 'custom', order: i,
                 role: String(list[i].role || '') };
      }
    }
    return { group: isStandardParamFallback(name) ? 'standard' : 'custom',
             order: 900 + STANDARD_PARAMS.indexOf(name), role: '' };
  }

  function isStandardParamFallback(name) {
    return STANDARD_PARAMS.indexOf(name) >= 0;
  }

  function isStandardParam(name) {
    return paramRank(name).group === 'standard';
  }

  function isResolutionTarget(name) {
    var info = (state.model && state.model.resolution) || {};
    return (info.targets || []).indexOf(name) >= 0;
  }

  function rowLabel(name, decl) {
    if (!isResolutionTarget(name)) return paramLabel(name, decl);
    /* label 列只有 96px，「随分辨率」四个字会被裁；用虚线下划线 + title 示意联动，
       说明写在分辨率那一行的 hint 里 */
    return '<label class="is-derived" title="' + esc(name) + '：由上面的分辨率联动' +
      (decl.hint ? ' · ' + esc(decl.hint) : '') + '">' + esc(decl.label || name) + '</label>';
  }

  function renderParams(params) {
    var box = $('#paramBlocks');
    /* 素材槽在 params 里是 text（值是文件名），但它归左边的上传区：
     * 契约的 inputs.*.slots 才是权威清单，别在参数表单里再摆一排空文本框。 */
    var slots = [];
    var inputs = (state.model && state.model.inputs) || {};
    Object.keys(inputs).forEach(function (bucket) {
      ((inputs[bucket] || {}).slots || []).forEach(function (name) { slots.push(String(name)); });
    });
    /* 派生尺寸（画幅 / 清晰度 / 宽 / 高）不单独出控件：选「画面尺寸 / 分辨率」
       那一档时后端会把它们一起换算写回，面板上再摆一遍只会让两处值打架 */
    var hidden = ((state.model && state.model.panel && state.model.panel.hidden) || [])
      .map(String);
    var standardMode = isStandardMode();
    var stdVideo = standardMode && isStandardVideoMode();
    var countName = standardMode ? standardCountName() : '';
    var names = Object.keys(params).filter(function (name) {
      if (name === 'prompt') return false;
      if (hidden.indexOf(name) >= 0) return false;
      if (slots.indexOf(name) >= 0) return false;
      /* 标准模式：画质固定标准档不显示；数量已并入胶囊组，别再单画一行。
         视频的派生尺寸与帧数由 resolution / duration_seconds 统一展开，
         原本 H3 目录里裸着的 aspect_ratio / megapixels 输入框也一并收口。 */
      if (standardMode && name === 'quality') return false;
      if (stdVideo && ['aspect_ratio', 'megapixels', 'width', 'height',
        'total_frames', 'fps', 'duration_seconds'].indexOf(name) >= 0) return false;
      if (countName && name === countName) return false;
      /* 素材类参数归左边的上传区，别在参数表单里再渲染成一个文本框 */
      var type = String((params[name] || {}).type || '').toLowerCase();
      return ['image', 'audio', 'video', 'file', 'slot'].indexOf(type) < 0;
    });
    /* 本地 ComfyUI 模型：目录没声明 lora 也给它一行。LoRA 是执行期能力
       （挂哪条权重是用户临时决定的），要求模板作者先设计进面板等于默认没有。 */
    if (supportsLora(state.model) && names.indexOf('lora') < 0) names.push('lora');
    /* 顺序与中文名都听统一参数面板（服务端 `param_panel`）：通用参数在前、自定义在后，
       同一颗旋钮在应用页与画布节点卡排同一行、叫同一个名字。面板没表态的名字沿用旧
       口径（标准变量在前）。只有「一个值装比例×清晰度」的尺寸入口（role=size）才置顶
       —— 那一行是本页的比例/清晰度胶囊；`resolution` 只是清晰度档时（role=tier）
       跟着面板顺序走，否则画布与这里会一个「比例在前」一个「分辨率在前」。 */
    var rankOf = {};
    names.forEach(function (name, index) {
      rankOf[name] = { base: index, rank: paramRank(name) };
    });
    var resRole = rankOf.resolution ? rankOf.resolution.rank.role : '';
    var hoist = (resRole === 'size' || (!paramSpec() && rankOf.resolution))
      ? 'resolution' : '';
    names.sort(function (a, b) {
      if (a === b) return 0;
      if (hoist) {
        if (a === hoist) return -1;
        if (b === hoist) return 1;
      }
      var ra = rankOf[a].rank, rb = rankOf[b].rank;
      var ga = ra.group === 'standard' ? 0 : 1;
      var gb = rb.group === 'standard' ? 0 : 1;
      if (ga !== gb) return ga - gb;
      if (ra.order !== rb.order) return ra.order - rb.order;
      return rankOf[a].base - rankOf[b].base;
    });
    var spec = paramSpec();
    if (spec) {
      (spec.fields || []).forEach(function (field) {
        var name = String(field.name || '');
        if (!params[name] || !field.label || params[name].label === field.label) return;
        params[name] = Object.assign({}, params[name], { label: field.label });
      });
    }
    var resInfo = (state.model && state.model.resolution) || {};
    var resNote = (resInfo.mode === 'fixed' || resInfo.mode === 'none') && resInfo.note && resInfo.note.indexOf('非本地') !== 0
      ? '<div class="param-hint param-note">' + esc(resInfo.note) + '</div>' : '';
    if (!names.length && !resNote) { box.hidden = true; return; }
    box.hidden = false;
    var rows = {};
    names.forEach(function (name) { rows[name] = paramRowHtml(name, params[name] || {}); });
    /* 参数面板设计器给的 group：有就按分组渲染，没有就维持原来的平铺 */
    var panel = (state.model && state.model.panel) || null;
    var body;
    /* UI2 统一 6 槽位：标准模式的「比例 / 清晰度 / 时长（/ 数量）」由胶囊条承担，
       其余参数（采样策略 / 步数 / 种子 / LoRA…）收进最右侧的「参数 (n)」高级抽屉，
       每项带问号 Tooltip；非标准模式维持原来的分组平铺。 */
    if (standardMode) {
      var advNames = names.filter(function (name) { return name !== 'resolution'; });
      /* 采样策略从模型名里拆出来，收纳进「参数(n)」抽屉给一行只读说明 */
      var strat = (window.TingyinUI2 && window.TingyinUI2.strategyOf)
        ? window.TingyinUI2.strategyOf((state.model && state.model.label) || '') : '';
      var stratRow = strat
        ? '<div class="fp-strategy"><span>采样策略</span><b>' + esc(strat) + '</b>'
          + ((window.TingyinFooter && window.TingyinFooter.q)
            ? window.TingyinFooter.q('模型内置的采样策略：属实现细节，不随单次生成改动，调整会影响画质基线。')
            : '') + '</div>'
        : '';
      var advInner = stratRow + advNames.map(function (name) { return rows[name] || ''; }).join('') +
        builtinHtml();
      if (advNames.length || builtinLoras.length) {
        body = (rows.resolution || '') +
          '<section class="fp-adv" data-fp-adv>' +
          '<button type="button" class="fp-adv-head" data-fp-adv-toggle aria-expanded="false">' +
          '<span class="fp-adv-t">参数 (' + (advNames.length + builtinLoras.length) + ')</span>' +
          '<small>采样策略 / 步数 / 种子 / LoRA 等进阶项，不熟保持默认</small>' +
          '<i class="fp-adv-arrow" aria-hidden="true">▾</i></button>' +
          '<div class="fp-adv-body" hidden>' + advInner + '</div></section>';
      } else {
        body = rows.resolution || '';
      }
    } else if (panel && panel.groups && panel.groups.length) {
      var placed = {};
      body = panel.groups.map(function (group, index) {
        var listed = (group.names || []).map(String);
        var inner = listed.filter(function (name) {
          if (!rows[name]) return false;
          placed[name] = true;
          return true;
        }).map(function (name) { return rows[name]; }).join('');
        /* 尺寸入口必须置顶：设计器的分组里没有这个虚拟参数（它同时管着宽/高/
           画幅/清晰度），跟着「未分组」落到「其他」的话，用户要翻到最后才看到
           比例。第一组里没显式列过它就插到组首，列过就按设计器的位置来。 */
        if (index === 0 && rows.resolution && listed.indexOf('resolution') < 0) {
          inner = rows.resolution + inner;
          placed.resolution = true;
        }
        return inner ? '<div class="param-group"><h4>' + esc(group.label || group.id) +
          '</h4>' + inner + '</div>' : '';
      }).join('');
      var rest = names.filter(function (name) { return !placed[name]; })
        .map(function (name) { return rows[name]; }).join('');
      if (rest) body += '<div class="param-group"><h4>其他</h4>' + rest + '</div>';
    } else {
      /* 与画布参数区同一口径：先通用参数（标准变量），再自定义参数
         （模型自己开放的 c_* 等），不让两类字段混在一起。 */
      var stdNames = names.filter(function (name) { return isStandardParam(name); });
      var customNames = names.filter(function (name) { return !isStandardParam(name); });
      body = '';
      if (stdNames.length) {
        body += '<div class="param-group"><h4>通用参数</h4>' +
          stdNames.map(function (name) { return rows[name]; }).join('') + '</div>';
      }
      if (customNames.length) {
        body += '<div class="param-group"><h4>自定义参数</h4>' +
          customNames.map(function (name) { return rows[name]; }).join('') + '</div>';
      }
    }
    box.innerHTML = '<div class="fb-head"><strong>参数</strong><small>已按模板默认值预填，可修改</small>' +
      paramEditLink() + '</div>' + resNote + body + (standardMode ? '' : builtinHtml());
    /* 高级参数抽屉（参数(n)）的展开 / 收起 */
    if (window.TingyinFooter && window.TingyinFooter.bind) window.TingyinFooter.bind(box);
    /* 刷新页面时浏览器会恢复下拉的上次选中值，但不派发 change：只靠事件联动的话，
       会出现「分辨率写着 1:1、下面还是 16:9 / 0.7」，提交时旧默认值把档位盖掉。
       参数区重画完补一次同步（提交前 collectPayload 还有一道兜底）。 */
    syncFromResolution();
    paintSizeControls();
    paintLoraOptions();
    bindParamCombos();
    loadBuiltinLoras();
  }

  /* 「下拉 + 自定义…」：只有选中「自定义…」才露出那个文本框（见 paramRowHtml 的
     suggest 分支）。切回某个档位时把文本框清空并藏起来，免得提交时两个值同时上去。 */
  function bindParamCombos() {
    [...document.querySelectorAll('select[data-param-pick]')].forEach(function (sel) {
      if (sel.__comboBound) return;
      sel.__comboBound = true;
      var row = sel.closest('.param-row');
      var free = row && row.querySelector('input[data-param-free]');
      if (!free) return;
      var sync = function (focus) {
        var custom = sel.value === '__custom__';
        free.hidden = !custom;
        if (!custom) free.value = '';
        else if (focus) free.focus();
      };
      sel.addEventListener('change', function () { sync(true); });
      sync(false);
    });
  }

  /* 本地工作流的参数面板由设计器决定：给一个入口，别让人去翻文档才知道能改 */
  function paramEditLink() {
    var model = state.model || {};
    if (!model.workflow || String(model.provider || '').indexOf('comfy') < 0) return '';
    return '<a class="param-edit" href="/param-panel?source=' +
      encodeURIComponent('model|' + (model.id || '')) + '" title="决定哪些参数给用户调、哪些固定">调整面板</a>';
  }

  /* LoRA 多路：一行 = 下拉 + 强度。留空表示这一路不挂，最多 3 路。
     候选来自 /api/lora/options（按「动作 / 角色 / 风格 / 画质 / 编辑 / 加速」分组），
     不按模型族过滤 —— 想给这个模板挂哪个权重是用户的事，卡死只会让人去 ComfyUI 改图。 */
  function loraOptionHtml(selected) {
    var picked = String(selected || '');
    var parts = ['<option value="">不使用</option>'];
    var found = !picked;
    ((loraOptions && loraOptions.groups) || []).forEach(function (group) {
      var inner = [];
      (group.items || []).forEach(function (row) {
        var name = String(row.name || '');
        if (name === picked) found = true;
        inner.push('<option value="' + esc(name) + '"' + (name === picked ? ' selected' : '') +
          (row.loadable === false ? ' disabled' : '') + '>' +
          esc((row.label || name) + (row.loadable === false ? '（未加载）' : '')) + '</option>');
      });
      if (inner.length) {
        parts.push('<optgroup label="' + esc(group.label || '') + '">' + inner.join('') + '</optgroup>');
      }
    });
    if (!found) {
      parts.push('<optgroup label="已选（不在当前清单）"><option value="' + esc(picked) + '" selected>' +
        esc(picked.split(/[\\/]/).pop()) + '</option></optgroup>');
    }
    return parts.join('');
  }

  function loraRowHtml(name, decl, current) {
    var lines = [];
    for (var i = 0; i < LORA_MAX; i++) {
      var picked = i === 0 ? current : '';
      lines.push('<div class="param-lora-line' + (i ? ' is-extra' : '') + '">' +
        '<select data-lora-pick="' + i + '">' + loraOptionHtml(picked) + '</select>' +
        '<input data-lora-str="' + i + '" type="number" min="0" max="2" step="0.05"' +
        ' value="' + (picked ? 0.8 : '') + '" placeholder="强度" title="强度 0–2，常用 0.6–1">' +
        '</div>');
    }
    var note = (loraOptions && !loraOptions.total)
      ? '<div class="param-hint">' + ((loraOptions.comfy && loraOptions.comfy.remote) ? '当前渠道的机器上一个 LoRA 都没有（或连不上）' : '本机一个 LoRA 都没有：到「设置 → ComfyUI」配 LoRA 目录') + '</div>' : '';
    /* 标题不用目录里的 label（有的模板写的就是裸变量名 lora），也别只写「LoRA」：
       模板自带的那条权重强度（c_lora_strength）就在附近，两个「LoRA」挨着分不清
       哪个是模板预置、哪个是这次追加的。 */
    return '<div class="param-row param-row-lora">' +
      '<label title="' + esc(name) + '：这次执行额外叠上去的权重；模板自己预置的那条' +
      '由下面的「模板 LoRA 强度」控制">额外 LoRA</label>' +
      '<div class="param-lora">' + lines.join('') + note + '</div></div>' +
      '<div class="param-hint">最多 3 个串联；留空表示这一路不挂</div>';
  }

  /* 模板自带的 LoRA（`GET /api/lora/builtin?model=`）：模板作者预置的权重，
     连名字带当前强度摆出来。为什么单独一段：用户叠自己的风格 LoRA「没效果」，
     多半是模板里本来就有一条风格 LoRA 盖着它（KREA2 人物流的 220 风情万种 0.65）。
     先看见它、把它调低，自己的才显出来 —— 与画布节点面板同一段口径。
     强度改动走 payload.loras 里带 node 的行（不占额外 3 路限额）。 */
  var builtinLoras = [];        // [{node, name, strength}]
  var builtinTouched = {};      // node → 改后的强度（只记动过的）

  function builtinRowHtml(item) {
    var value = builtinTouched[item.node] !== undefined
      ? builtinTouched[item.node] : item.strength;
    var short = String(item.name).replace(/[\\/]/g, ' › ');
    return '<div class="param-lora-line is-builtin">' +
      '<span class="param-builtin-name" title="' + esc(item.name) + '">' + esc(short) + '</span>' +
      '<input data-builtin-str="' + esc(item.node) + '" type="number" min="0" max="2" step="0.05"' +
      ' value="' + value + '" title="模板自带 · 强度 0–2；调低它，你自己的 LoRA 才显出来">' +
      '<span class="param-builtin-tag">自带</span></div>';
  }

  function builtinHtml() {
    if (!builtinLoras.length) return '';
    return '<div class="param-row param-row-lora" data-builtin-block>' +
      '<label title="模板作者预置的权重，先于你追加的生效；嫌它抢风格就把强度调低">' +
      '模板自带 LoRA</label>' +
      '<div class="param-lora">' + builtinLoras.map(builtinRowHtml).join('') + '</div></div>' +
      '<div class="param-hint">调低自带的，你的额外 LoRA 才显得出来；没动过的按模板原值跑</div>';
  }

  function loadBuiltinLoras() {
    var model = state.model || {};
    if (!model.id || !supportsLora(model)) { builtinLoras = []; return; }
    fetch('/api/lora/builtin?model=' + encodeURIComponent(model.id))
      .then(function (res) { return res.ok ? res.json() : { items: [] }; })
      .then(function (data) {
        builtinLoras = data.items || [];
        var box = document.getElementById('paramBlocks');
        if (!box || box.hidden) return;
        var old = box.querySelector('[data-builtin-block]');
        if (old) old.closest('.param-row').remove();
        var fresh = builtinHtml();
        /* 标准模式自带 LoRA 归在「参数 (n)」抽屉里，补进来的块也挂进抽屉体 */
        var host = box.querySelector('.fp-adv-body') || box;
        if (fresh) host.insertAdjacentHTML('beforeend', fresh);
      })
      .catch(function () { /* 拉不到按没有处理，面板照常 */ });
  }

  /* 自带强度的改动收集进 payload.loras（带 node 的行）；没动过的不上报。 */
  function builtinLoraRows() {
    return builtinLoras
      .filter(function (item) { return builtinTouched[item.node] !== undefined; })
      .filter(function (item) {
        return Math.abs(Number(builtinTouched[item.node]) - Number(item.strength)) > 0.001;
      })
      .map(function (item) {
        return { name: item.name, strength: Number(builtinTouched[item.node]), node: item.node };
      });
  }

  /* 清单是异步拉的：先画空壳（上面 loraRowHtml 已经把旧值填好），拿到清单再补选项。
     补的时候要带上当前选中值，否则重填 innerHTML 会把用户刚选的清掉。 */
  function paintLoraOptions() {
    var selects = [].slice.call(document.querySelectorAll('[data-lora-pick]'));
    if (!selects.length) return;
    var fill = function () {
      selects.forEach(function (sel) {
        var picked = sel.value;
        sel.innerHTML = loraOptionHtml(picked);
      });
    };
    if (loraOptions) { fill(); return; }
    loadLoraOptions().then(fill);
  }

  function paramRowHtml(name, decl) {
    var current = (decl.default !== undefined && decl.default !== null) ? decl.default : '';
    var hasDefault = current !== '' && current !== null;
    var label = rowLabel(name, decl);
    /* 模板自己预置的那条权重强度（c_lora_strength / c_lora_strength_219）：目录里
       不少条目的 label 就是裸变量名，摆一行 `c_lora_strength` 没人知道它管什么；
       它和上面「额外 LoRA」也不是一回事——一个是模板写死名字的权重，一个是这次
       追加的。统一改口径，多个 LoRA 节点时把节点号带上区分。 */
    if (/lora_?strength/i.test(name)) {
      var loraNodeNo = (String(name).match(/_(\d+)$/) || [])[1] || '';
      label = '<label title="' + esc(name) + '：模板里预置那条权重的强度' +
        (loraNodeNo ? '（工作流节点 ' + esc(loraNodeNo) + '）' : '') +
        '；上面「额外 LoRA」是这次执行追加的，两者互不影响' +
        (decl.hint ? ' · ' + esc(decl.hint) : '') + '">模板 LoRA' +
        (loraNodeNo ? ' ·' + esc(loraNodeNo) : ' 强度') + '</label>';
    }
    var hint = name === 'resolution' && decl.hint
      ? '<div class="param-hint">' + esc(decl.hint) + '</div>' : '';
    /* LoRA 是「最多 3 路串联」，不是单选：目录里那条 params.lora 只是老应用留下的
       单选声明（选项还是写死的名字），一律改用统一的 LoRA 行。 */
    if (name === 'lora') return loraRowHtml(name, decl, current);
    /* 比例与清晰度分成两个下拉：原来一个「16:9 横屏 · 1376×768 · 1.0MP」把形状和
       像素量绑死，想换清晰度得在六种画幅的 18 条里翻。拆开后换比例不动清晰度、
       换清晰度不动比例，选出来的组合仍合成同一个 resolution 值交给后端展开。 */
    if (name === 'resolution' && sizeGroupsOf(decl).length) {
      return sizeRowHtml(name, decl) + hint;
    }
    /* 白名单值写成了自由文本（目录采纳那条路：`resolution: {type:"text",
       hint:"如 480p / 1080p"}`）：后端把 hint 里的值抠成 `suggest` 挂上来，这里摆成
       「下拉 + 自定义…」。纯文本框等于让用户猜上游收什么，填错就是 400；但也不能
       只给下拉——同一家中转站型号之间档位并不一样（H3 有 1440p），必须留手填口。
       选了「自定义…」才显示那个输入框，提交时以它为准（见 collectPayload）。 */
    var suggest = (decl.suggest || []).filter(function (v) { return String(v) !== ''; });
    if (decl.type === 'text' && suggest.length) {
      var pickedCustom = hasDefault && suggest.indexOf(String(current)) < 0;
      var sHead = '<option value=""' + (hasDefault ? '' : ' selected') + '>' +
        esc(decl.placeholder || '按模板默认') + '</option>';
      var sOpts = suggest.map(function (v) {
        return '<option value="' + esc(v) + '"' +
          (hasDefault && String(v) === String(current) ? ' selected' : '') + '>' +
          esc(v) + '</option>';
      }).join('');
      var freeVal = pickedCustom ? String(current) : '';
      return '<div class="param-row param-row-combo">' + label +
        '<select data-param="' + esc(name) + '" data-param-pick="1">' + sHead + sOpts +
        '<option value="__custom__"' + (pickedCustom ? ' selected' : '') + '>自定义…</option>' +
        '</select>' +
        '<input class="param-free" type="text" data-param="' + esc(name) + '" data-param-free="1"' +
        ' value="' + esc(freeVal) + '" placeholder="' + esc(suggest.join(' / ')) + '"' +
        (pickedCustom ? '' : ' hidden') + '>' +
        '</div>' + hint;
    }
    if (decl.type === 'select') {
      var head = '<option value=""' + (hasDefault ? '' : ' selected') + '>' +
        esc(decl.placeholder || '按模板默认') + '</option>';
      var options = paramOptions(decl).map(function (opt) {
        return '<option value="' + esc(opt.value) + '"' +
          (hasDefault && String(opt.value) === String(current) ? ' selected' : '') + '>' +
          esc(opt.label) + '</option>';
      }).join('');
      return '<div class="param-row">' + label +
        '<select data-param="' + esc(name) + '">' + head + options + '</select></div>' + hint;
    }
    if (decl.type === 'switch') {
      var on = hasDefault && (current === true || current === 'true');
      var known = hasDefault && (on || current === false || current === 'false');
      return '<div class="param-row">' + label +
        '<label class="param-switch"><input type="checkbox" data-param="' + esc(name) +
        '" data-switch="1" value="' + (known ? (on ? 'true' : 'false') : '') + '"' +
        (on ? ' checked' : '') + '><i></i><span>' +
        (known ? (on ? '开' : '关') : '按模板默认') + '</span></label></div>';
    }
    /* 种子预填模板值：目录里只写「-1 = 每次随机」，但模板本身往往是个好种子。
       预填它，点一下生成就是 ComfyUI 里那张；想换一张点旁边的「随机」。 */
    var shown = current;
    if (decl.type === 'number' && (shown === '' || Number(shown) < 0) &&
        typeof decl.template === 'number' && decl.template >= 0) {
      shown = decl.template;
    }
    var dice = name === 'seed'
      ? '<button type="button" class="param-dice" data-seed-random="1"' +
        ' title="改成 -1：每次生成换一个种子">随机</button>' : '';
    /* 多行文本参数（歌词这类 [Verse]/[Chorus] 分段长文本）：textarea，换行原样提交 */
    if (decl.multiline) {
      return '<div class="param-row">' + label +
        '<textarea data-param="' + esc(name) + '" rows="4" placeholder="按模板默认"'
        + ' style="width:100%;min-height:72px;resize:vertical">'
        + esc(shown) + '</textarea></div>' + hint;
    }
    var input = '<input data-param="' + esc(name) + '" type="' +
      (decl.type === 'number' ? 'number' : 'text') + '" value="' + esc(shown) + '"' +
      (decl.min !== undefined ? ' min="' + esc(decl.min) + '"' : '') +
      (decl.max !== undefined && Number(decl.max) < 1e6 ? ' max="' + esc(decl.max) + '"' : '') +
      (decl.step !== undefined ? ' step="' + esc(decl.step) + '"' : '') +
      ' placeholder="按模板默认">';
    var slider = '';
    if (decl.type === 'number' && name !== 'seed' &&
        decl.min !== undefined && decl.max !== undefined &&
        Number(decl.max) > Number(decl.min) &&
        Number(decl.max) - Number(decl.min) <= 10000) {
      slider = '<input type="range" class="param-range" data-param-range="' + esc(name) +
        '" min="' + esc(decl.min) + '" max="' + esc(decl.max) + '" step="' +
        esc(decl.step || 1) + '" value="' + esc(shown === '' ? decl.min : shown) +
        '" aria-label="' + esc(name) + ' 滑杆">';
    }
    return '<div class="param-row">' + label + slider + input + dice + '</div>';
  }

  function mediaKind(url) {
    var clean = String(url || '').toLowerCase().split('?')[0];
    if (/\.(mp4|webm|mov|m4v)$/.test(clean)) return 'video';
    if (/\.(mp3|wav|flac|ogg|m4a|aac)$/.test(clean)) return 'audio';
    return 'image';
  }

  /* 图片角标写文件真实像素，不写档位标称值：ResolutionSelector 按 32 倍数网格
     把 1.05MP 取整成 1056×1056，标 1024×1024 反而会被误读成「分辨率没生效」。
     同一张图换 src 只绑一次 load，避免重复渲染叠出一串监听器。 */
  function bindDimTag(img, tag) {
    if (!img || !tag) return;
    var paint = function () {
      var w = img.naturalWidth || img.videoWidth || 0;
      var h = img.naturalHeight || img.videoHeight || 0;
      tag.textContent = w && h ? (w + ' × ' + h) : '';
      tag.hidden = !(w && h);
    };
    if (!img.__dimBound) {
      img.__dimBound = true;
      img.addEventListener('load', paint);
      img.addEventListener('loadedmetadata', paint);
      img.addEventListener('error', function () { tag.hidden = true; });
    }
    paint();
  }

  function renderShow(model) {
    var stage = $('#showStage');
    stage.querySelectorAll('.cover-media').forEach(function (el) { el.remove(); });
    var media = showMediaOf(model);
    setStageZoom(media, mediaKind(media));
    /* 换模型 / 换效果示例时清掉上一次的生成状态，别让旧耗时挂在新模型上 */
    resetLive();
    /* 效果示例下载：用户封面是 /assets/ 地址、出厂样例在 /static/demo/，都是本站地址，
       同源 download 即可落盘。文件名从 URL 取，别写死 —— 换示例后文件名跟着变。 */
    var showDl = $('#showDownload');
    if (showDl) {
      showDl.hidden = !model.cover;
      if (media) showDl.hidden = false;   // 出厂样例（examples.media）同样可下载
      if (media) {
        showDl.href = media;
        showDl.setAttribute('download', fileNameOf(media));
      }
    }
    var exPrompts = examplePromptsOf(model);
    var exBox = $('#showExamples');
    if (media) {
      var kind = mediaKind(media);
      $('#coverImg').hidden = kind !== 'image';
      if (kind === 'image') {
        $('#coverImg').src = media;
        bindDimTag($('#coverImg'), $('#showDim'));
      } else {
        $('#showDim').hidden = true;
        /* 效果示例也可能是视频/音频，不能用 <img> 硬套 */
        var player = document.createElement(kind);
        player.className = 'cover-media';
        player.src = media;
        player.controls = true;
        player.preload = 'metadata';
        if (kind === 'video') player.playsInline = true;
        stage.insertBefore(player, stage.firstChild);
      }
      $('#showEmpty').hidden = true;
      /* 效果示例与提示词示例共存：音频/视频应用既有试音样例又有玩法提示词，
         两者不是二选一 —— media 渲染媒体，prompts 渲染示例卡，各占一段。 */
      if (exBox) {
        if (exPrompts.length) {
          exBox.hidden = false;
          exBox.innerHTML = examplesStageHtml(exPrompts);
        } else {
          exBox.hidden = true;
        }
      }
      $('#showSub').textContent = media === '/static/images/home-landscape.webp'
        ? '封面示意 · 上传素材并运行后，可在这里查看实际效果'
        : kind === 'image' ? '这张图就是它该出的效果'
        : (kind === 'video' ? '这段视频是它的效果示例'
          : (exPrompts.length ? '这段音频是它的效果示例 · 点示例提示词可直接填入表单'
            : '这段音频是它的效果示例'));
    } else {
      $('#coverImg').hidden = true;
      $('#showDim').hidden = true;
      if (exPrompts.length) {
        $('#showEmpty').hidden = true;
        if (exBox) { exBox.hidden = false; exBox.innerHTML = examplesStageHtml(exPrompts); }
        $('#showSub').textContent = '点一条示例提示词，自动填入左侧表单';
      } else {
        $('#showEmpty').hidden = false;
        if (exBox) exBox.hidden = true;
        $('#showSub').textContent = '上传或运行后会更新';
      }
    }
    var tags = (model.tags || []).map(function (tag) {
      return '<span class="tag tag-cat">' + esc(tag) + '</span>';
    }).join('');
    // 厂商口径与应用库一致：这里只回答「谁家的模型」，不再写「已接入 / 云端」。
    // 接入方式对用户没有决策价值，厂商名 + 计费才是点「运行」前要看的两件事。
    var vendor = model.vendor_label || model.provider_label || model.provider || '';
    var vendorKey = String(model.vendor || model.provider || '').toLowerCase();
    var cap = { image: '图片', video: '视频', text: '文本', audio: '音频', multimodal: '多模态' }[
      String(model.capability || '')] || '';
    var bill = model.billing === 'free' ? '免费'
      : model.billing === 'credits'
        ? ('需积分' + (model.credit_hint ? ' · ' + model.credit_hint : '')) : '';
    var metaBits = [];
    if (cap) metaBits.push('<span class="tag">' + esc(cap) + '</span>');
    if (vendor) metaBits.push('<span class="tag tag-cat" data-v="' + esc(vendorKey) + '">' +
      esc(vendor) + '</span>');
    if (bill) metaBits.push('<span class="tag tag-bill' +
      (model.billing === 'free' ? ' is-free' : '') + '">' + esc(bill) + '</span>');
    $('#showMeta').innerHTML = tags + metaBits.join('') +
      '<span class="mid" title="' + esc(model.id) + '">' + esc(model.id) + '</span>' +
      (model.description ? '<span class="tag">' + esc(model.description) + '</span>' : '');
    if (model.enabled === false) {
      $('#runBtn').disabled = true;
      $('#runHint').textContent = '这个模型已停用，去接入页开启后再运行';
    } else if (model.available === false) {
      /* 占位符无映射（需自备映射）：目录已标注，运行按钮直接禁用并说清缺什么，
         不再让用户点完等任务异步失败 */
      $('#runBtn').disabled = true;
      $('#runHint').textContent = model.unavailable_reason || '这个模型需自备模型映射后才能运行';
    }
  }

  /* ----------------------------- 运行 ----------------------------- */

  function collectPayload() {
    var params = {};
    /* 提示词走顶层 prompt，和画布补丁 / 外部脚本 / H3 引擎同一条契约。
     * 放进 params 会被无契约模板当成节点补丁名、被 H3 引擎直接忽略（点运行必 400）。 */
    var prompt = $('#promptInput').value.trim();
    [...document.querySelectorAll('[data-param]')].forEach(function (input) {
      var name = input.dataset.param;
      /* 「下拉 + 自定义…」两件套（见 paramRowHtml）：下拉停在「自定义…」时值由文本框给，
         选了具体档位时文本框里即使留着旧值也不能提交——两个都收会变成后者覆盖前者。 */
      if (input.dataset.paramPick === '1' && input.value === '__custom__') return;
      if (input.dataset.paramFree === '1') {
        var picker = document.querySelector('select[data-param-pick="1"][data-param="' + name + '"]');
        if (!picker || picker.value !== '__custom__') return;
      }
      var raw = input.value.trim();
      if (raw === '') return;
      var number = Number(raw);
      params[name] = Number.isFinite(number) && /^-?\d/.test(raw) ? number : raw;
    });
    /* 提交前归一化：分辨率档是用户这次明确选的尺寸，派生变量以它为准重写。
       只在 change 里联动是不够的（表单恢复 / 脚本回填 / 跨入口预填都不会派发
       change），后端 expand() 又是「显式同名参数优先」，只要下面还留着模板
       默认值，选的档位就会被静默丢弃：选 1024×1024 却照旧出 1136×640。
       手改下面时 clearResolution() 已清空下拉，这里自然不会覆盖手填值。 */
    var resVars = selectedResolutionVars();
    if (resVars) {
      Object.keys(resVars).forEach(function (name) { params[name] = resVars[name]; });
    }
    var refs = {};
    Object.keys(state.slots).forEach(function (key) {
      var item = state.slots[key];
      var bucket = item.bucket || '';
      if (!bucket) return;
      /* 有真实槽名就带 slot；引擎/云端模型不带，交给执行端按契约顺序接入 */
      var one = item.slot ? { slot: item.slot, url: item.url } : { url: item.url };
      if (item.single) {
        /* 单值通道（接续源 / 驱动音频）：顶层同名键递一份，后端按契约变量落点。
           塞进数组会被当成「第 N 条参考素材」，落点全错。 */
        refs[bucket] = one;
        return;
      }
      (refs[bucket] = refs[bucket] || []).push(one);
    });
    var payload = { model_id: state.model.id, params: params, snapshot: { label: '模型应用' } };
    /* LoRA 不放进 params：那里是「工作流契约变量 / 节点补丁」的地盘，塞一个 lora
       进去会被判「不支持参数 lora」。它是执行期的第二条通道，走 payload.loras。
       模板自带的强度改动也在这一份里（带 node 的行，排最前 —— 执行顺序：
       先调自带强度，再追加新的）；没动过的自带不上报，按模板原值跑。 */
    var loras = builtinLoraRows();
    [].slice.call(document.querySelectorAll('[data-lora-pick]')).forEach(function (sel) {
      if (!sel.value) return;
      var index = sel.getAttribute('data-lora-pick');
      var strength = document.querySelector('[data-lora-str="' + index + '"]');
      var value = strength && strength.value !== '' ? Number(strength.value) : 0.8;
      loras.push({ name: sel.value, strength: Number.isFinite(value) ? value : 0.8 });
    });
    if (loras.length) {
      payload.loras = loras.slice(0, LORA_MAX + builtinLoraRows().length);
      delete params.lora;
    }
    // 调试页选的渠道只作用于本次提交；后端临时展开，不写应用配置
    if (state.runChannel) payload.channel_id = state.runChannel;
    if (prompt) payload.prompt = prompt;
    if (Object.keys(refs).length) payload.refs = refs;
    return payload;
  }

  /* 成本预估：参数变化后防抖试算。后端要么向厂商问价（免费接口），要么按离线
     规则算，都不建任务、不扣费；结果只放在生成按钮旁。
     防抖放宽到 600ms：问价那条路是真的会打上游（他们限 120 次/分钟），
     拖滑轨不该每 260ms 打一次。 */
  function scheduleEstimate() {
    if (state.estimateTimer) clearTimeout(state.estimateTimer);
    state.estimateTimer = setTimeout(refreshEstimate, 600);
  }

  async function refreshEstimate() {
    var box = $('#runEstimate');
    if (!box || !state.model) return;
    var seq = ++state.estimateSeq;
    box.hidden = false;
    box.textContent = '预估中…';
    box.classList.remove('is-na');
    try {
      var payload = collectPayload();
      var res = await api('/api/gen/estimate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        /* prompt 一起带上：有的型号要求提示词长度 / 参考图才肯报数，
           不带就是「参数被拒」，看着像这家没有报价能力。 */
        body: JSON.stringify({ model_id: payload.model_id, params: payload.params,
                               prompt: payload.prompt || '' })
      });
      if (seq !== state.estimateSeq) return;
      var est = res.estimate || {};
      box.textContent = res.text || '厂商未提供预估';
      box.classList.toggle('is-na', !res.available);
      var note = est.note || res.reason || '';
      box.title = note ? (note + ' · 不建任务、不扣费') : '不建任务、不扣费';
    } catch (e) {
      if (seq === state.estimateSeq) {
        box.textContent = '预估不可用';
        box.classList.add('is-na');
        box.title = '试算失败，不影响生成：' + (e.message || '');
      }
    }
  }

  async function run() {
    if (state.running || !state.model) return;
    /* H3 引擎把空提示词判成硬错误，别等提交后才弹 400 */
    if (state.model.provider === 'h3' && !$('#promptInput').value.trim()) {
      $('#runError').textContent = 'H3 视频模型需要先写提示词';
      $('#runError').hidden = false;
      return;
    }
    state.running = true;
    $('#runBtn').disabled = true;
    $('#runError').hidden = true;
    $('#runProgress').hidden = false;
    /* 右侧同步开场：点下去就显示「已提交」，不用等 1.5s 后第一次轮询才有反馈 */
    var live = $('#showLive');
    if (live) { live.hidden = false; live.classList.remove('is-done', 'is-fail'); }
    paintProgress('已提交，正在排队…', undefined, '', '');
    var runStart = Date.now();
    var settled = false;          // 任务真收尾了吗（超时/提交失败都不算：任务可能还在后台跑）
    try {
      var payload = collectPayload();
      state.lastRun = { prompt: payload.prompt || '', params: payload.params || {},
        model: state.model };
      var task = await api('/api/gen/tasks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      state.taskId = task.task_id;
      showCancel(true);
      var done = await waitTask(task.task_id);
      settled = true;
      /* 自己点的取消不是「生成失败」：别弹一屏审计报文，一句话说清就行 */
      if (done.cancelled) {
        paintProgress('已取消 · 已停止等待', undefined, '', 'is-fail');
        toast('已取消这次生成');
        return;
      }
      if (done.status !== 'succeeded') {
        showRunFailure(done);
        return;
      }
      /* 生成成功：结果图直接顶到右侧大图区，不用再手动点缩略图设置。 */
      replayResult(done.result || {}, '本次生成 · ' + $('#modelName').textContent, state.lastRun);
      toast('完成 · 总用时 ' + fmtElapsed(Date.now() - runStart));
    } catch (e) {
      $('#runError').textContent = e.message;
      $('#runError').hidden = false;
      /* 提交就失败（没进轮询）也要在右侧留个红条，否则那边会永远停在「已提交」 */
      paintProgress('提交失败 · ' + e.message, undefined, '', 'is-fail');
    } finally {
      state.running = false;
      $('#runBtn').disabled = state.model &&
        (state.model.enabled === false || state.model.available === false);
      $('#runProgress').hidden = true;
      /* 只有真收尾才把任务号丢掉：超时那条任务可能还在后台跑，取消按钮得留着 */
      if (settled) { state.taskId = ''; showCancel(false); }
      /* 左侧进度条收起，右侧终态条继续留着（完成/失败 + 用时），看结果时能回顾 */
      loadRecent();
    }
  }

  /* 失败不只给一句 error：排队/运行耗时 + 提交报文 + 原始响应（后端已脱敏截断），
     排错时先看「到底发了什么、对方回了什么」，再怀疑自己的映射配置。 */
  function showRunFailure(task) {
    var audit = task.audit || {};
    var secs = function (from, to) {
      if (!from || !to || to < from) return '';
      return ' · 耗时 ' + Math.round(to - from) + 's';
    };
    var html = '<b>' + esc(task.error || '任务没有成功') + '</b>' +
      '<div class="run-audit-meta">' +
      (task.started_at && task.created_at
        ? '排队 ' + Math.max(0, Math.round(task.started_at - task.created_at)) + 's' : '') +
      secs(task.started_at, task.finished_at) +
      (audit.submit_ms !== undefined ? ' · 提交 ' + audit.submit_ms + 'ms' : '') +
      (audit.poll_ms !== undefined ? ' · 轮询全程 ' + Math.round(audit.poll_ms / 1000) + 's' : '') +
      '</div>';
    if (audit.request) {
      html += '<pre class="run-audit-pre">提交：' + esc(audit.request.endpoint || '') + '\n' +
        esc(audit.request.body || '') + '</pre>';
    }
    if (audit.response) {
      html += '<pre class="run-audit-pre">响应：' + esc(audit.response) + '</pre>';
    }
    if (audit.diagnosis && audit.diagnosis.kind === 'config') {
      /* 映射没配、节点没装这类错误停在提交之前，本来就没有 ComfyUI 报文。
         这时说「没有留痕」等于把人劝退：直接点明是配置问题、改完不用重试等报文。 */
      html += '<div class="run-audit-meta">这是配置问题：工作流没提交到 ComfyUI，'
        + '所以没有提交报文。按上面的提示改完配置、重启服务，再点一次生成。</div>';
    } else if (!audit.request && !audit.response) {
      html += '<div class="run-audit-meta">这条执行链路没有留痕报文（ComfyUI 任务看「提交快照」）。</div>';
    }
    /* 云端没跑成但预览里有片：任务照样判失败，兜底视频只当参考，别让人以为生成成功 */
    var res = task.result || {};
    if (res.degraded) {
      var fallback = (res.videos || [])[0] || '';
      html += '<div class="run-audit-meta">兜底产物：'
        + esc(res.note || '工作流预览里已有的成片，不是本次生成的')
        + (fallback ? ' · <a href="' + esc(fallback) + '" target="_blank" rel="noopener">打开视频</a>' : '')
        + '</div>';
    }
    var box = $('#runError');
    box.innerHTML = html;
    box.hidden = false;
  }

  /* 用时展示：秒级起步，超过一分钟换「x分x秒」，别刷成一长串数字 */
  function fmtElapsed(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    return s >= 60 ? Math.floor(s / 60) + '分' + (s % 60) + '秒' : s + 's';
  }

  /* 进度只算一次、左右两侧一起画。左侧表单下方的 run-progress 和右侧效果面板的
     show-live 是同一份数据：不能一边显示「生成中」另一边还停在「已提交」。
     pct 为 undefined（执行端没报百分比）时两条进度条都藏起来，只留状态与耗时，
     别画一条空条让人以为卡在 0%。 */
  function paintProgress(text, pct, elapsed, cls) {
    var pt = $('#progressText'), lt = $('#liveText'), le = $('#liveElapsed');
    if (pt) pt.textContent = text;
    if (lt) lt.textContent = text;
    if (le) {
      le.textContent = elapsed || '';
      le.hidden = !elapsed;
    }
    var show = pct !== undefined && pct !== null;
    var width = show ? Math.min(100, Math.max(0, pct)) + '%' : '0';
    [['#progressTrack', '#progressFill'], ['#liveTrack', '#liveFill']].forEach(function (pair) {
      var track = $(pair[0]), fill = $(pair[1]);
      if (!track || !fill) return;
      track.hidden = !show;
      fill.style.width = width;
    });
    var live = $('#showLive');
    if (live) {
      live.classList.remove('is-done', 'is-fail');
      if (cls) live.classList.add(cls);
    }
  }

  function resetLive() {
    var live = $('#showLive');
    if (live) { live.hidden = true; live.classList.remove('is-done', 'is-fail'); }
  }

  /* 取消按钮跟「有没有一条没收尾的任务」走，不跟 running 走：
     前端等得不耐烦停了轮询，后端可能还在跑，那会儿才是最需要能停下来的时刻。 */
  function showCancel(on) {
    var btn = $('#runCancel');
    if (!btn) return;
    btn.hidden = !on;
    if (on) return;
    btn.disabled = false;                       // 收尾了就把按钮复位，下次提交能再点
    btn.textContent = btn.dataset.idle || '取消这次生成';
  }

  /* 取消的语义要按渠道分开说：本地 ComfyUI 是真删队列项 / 打断执行；
     云端 / 外部 API 没有取消接口，停了只是本地不再等，平台侧照样跑完并计费。 */
  async function cancelRun() {
    var taskId = state.taskId;
    if (!taskId || state.cancelBusy) return;
    state.cancelBusy = true;
    var btn = $('#runCancel');
    if (btn) { btn.disabled = true; btn.textContent = '取消中…'; }
    try {
      /* 后端在 cancel_detail 里自己说了这次是「真停」（ComfyUI 删队列/打断）
         还是「只停本地等待」（云端没取消接口，平台侧照样跑完并计费），照抄它的口径 */
      var res = await api('/api/gen/tasks/' + encodeURIComponent(taskId) + '/cancel',
        { method: 'POST' });
      var remote = res && res.cancel_detail && res.cancel_detail.remote;
      toast(remote ? '已停止本地等待；云端仍会跑完并计费' : '已取消，已通知执行端停止');
      if (state.running) {
        paintProgress('已取消 · 正在收尾…', undefined, '', 'is-fail');
      } else {
        state.taskId = '';                      // 早就超时不再轮询了：没有后续回调，就地收尾
        showCancel(false);
      }
    } catch (e) {
      toast('取消失败：' + e.message, true);
    } finally {
      state.cancelBusy = false;
      if (btn && !btn.hidden) {
        btn.disabled = false;
        btn.textContent = btn.dataset.idle || '取消这次生成';
      }
    }
  }

  /* 轮询上限对齐后端，而不是自己拍一个数：本地 ComfyUI 的历史超时是 60 分钟
     （COMFY_HISTORY_TIMEOUT），云端 / 外部 API 按各自通道的超时（默认 30 分钟）。
     原来这里 400 次 × 1.5s = 10 分钟就判「等待超时」，可后端还在老老实实跑——
     红条一出，用户以为失败了又点一次生成，等于白烧一遍额度。
     真要提前收手，现在有「取消这次生成」，别再拿超时当取消用。 */
  var MAX_WAIT_TRIES = 2600;      /* 2600 × 1.5s ≈ 65 分钟 */
  var SLOW_WAIT_TRIES = 400;      /* 10 分钟：只加一句「还在跑」，不判失败 */

  function waitTask(taskId) {
    var startedAt = Date.now();
    return new Promise(function (resolve, reject) {
      var tries = 0;
      var timer = setInterval(async function () {
        tries += 1;
        try {
          var cur = await api('/api/gen/tasks/' + encodeURIComponent(taskId));
          var used = fmtElapsed(Date.now() - startedAt);
          var prog = cur.progress || {};
          /* pct 是后端算好的 0–99 整数（时间口径，100 留给终态）；没有就退回 percent
             的步进值换算。之前这里直接把 0–1 的小数当百分数用，进度条只走了 1%。 */
          var pct = prog.pct || (prog.percent ? Math.min(99, Math.round(prog.percent * 100)) : undefined);
          var phase = prog.phase_label || '生成中';
          if (cur.status === 'running') {
            paintProgress(phase + (pct !== undefined ? ' ' + pct + '%' : '') + ' · 已用时 ' + used +
              (tries > SLOW_WAIT_TRIES ? ' · 还在跑，要停就点「取消这次生成」' : ''),
              pct, '已用时 ' + used, '');
          } else if (['succeeded', 'failed', 'canceled'].indexOf(cur.status) >= 0) {
            /* 终态也在右侧留痕：成功绿、失败红，耗时停在最后一轮的值不再跳 */
            paintProgress((cur.status === 'succeeded' ? '完成 · 总用时 ' : '失败 · 用时 ') + used,
              cur.status === 'succeeded' ? 100 : pct, used,
              cur.status === 'succeeded' ? 'is-done' : 'is-fail');
          } else {
            paintProgress('已提交，正在排队… 已等待 ' + used, undefined, '已等待 ' + used, '');
          }
          if (['succeeded', 'failed', 'canceled'].indexOf(cur.status) >= 0) {
            clearInterval(timer);
            resolve(cur);
          }
        } catch (e) {
          clearInterval(timer);
          reject(e);
        }
        if (tries > MAX_WAIT_TRIES) {
          clearInterval(timer);
          reject(new Error('等待超时（超过 65 分钟）：后台可能仍在跑，'
            + '到「任务」页看状态或取消，别急着重新提交'));
        }
      }, 1500);
    });
  }

  function fileNameOf(url) {
    var name = String(url || '').split('?')[0].split('/').pop() || String(url || '');
    try { return decodeURIComponent(name); } catch (e) { return name; }
  }

  function guessGroup(url) {
    var clean = String(url || '').toLowerCase().split('?')[0];
    if (/\.(mp4|webm|mov|m4v|gif)$/.test(clean)) return 'videos';
    if (/\.(mp3|wav|flac|ogg|m4a|aac)$/.test(clean)) return 'audios';
    if (/\.(txt|json|srt|vtt|md|csv)$/.test(clean)) return 'texts';
    if (/\.(png|jpe?g|webp|bmp|svg)$/.test(clean)) return 'images';
    return 'files';
  }

  /** 产物分桶：items 里的 kind 优先，再补目录桶与 outputs，最后按扩展名兜底。 */
  function groupResult(result) {
    var groups = {};
    var seen = {};
    RESULT_GROUPS.forEach(function (g) { groups[g.key] = []; });
    function push(key, url) {
      if (!url || seen[url] || !groups[key]) return;
      seen[url] = 1;
      groups[key].push(url);
    }
    (result.items || []).forEach(function (item) {
      var url = typeof item === 'string' ? item : (item && item.url);
      var kind = (item && typeof item === 'object') ? item.kind : '';
      push(ITEM_KIND_GROUP[kind] || guessGroup(url), url);
    });
    RESULT_GROUPS.forEach(function (g) {
      (result[g.key] || []).forEach(function (url) { push(g.key, url); });
    });
    (result.outputs || []).forEach(function (url) { push(guessGroup(url), url); });
    return groups;
  }

  /* 下载链接：产物都在本站 assets/output（同源），<a download> 直接落盘。
     文件名取 URL 末段，和「文件」类那套一致；不写死中文名避免编码问题。 */
  function dlLink(url, cls, text) {
    return '<a class="' + cls + '" href="' + esc(url) + '" download="' +
      esc(fileNameOf(url)) + '" title="下载 ' + esc(fileNameOf(url)) + '">' + text + '</a>';
  }

  function resultGroupHtml(group, urls) {
    /* 图片/视频/音频给「存到资产」：生成产物默认只落 assets/output，进库由用户点 */
    var saveBtn = /^(images|videos|audios)$/.test(group.key)
      ? '<button type="button" class="btn ghost res-save" data-save="' + group.key +
        '" title="把这一组产物存进资产库（带提示词与生成参数）">存到资产</button>'
      : '';
    var head = '<div class="res-group"><div class="res-head"><strong>' + group.label +
      '</strong><small>' + urls.length + ' 个</small>' + saveBtn + '</div>';
    var body;
    if (group.key === 'videos') {
      /* 多视频友好展示：与多图同款网格 + 序号角标，单条保持原来的整行播放器 */
      if (urls.length > 1) {
        body = '<div class="res-grid video-grid">' + urls.map(function (url, i) {
          return '<div class="res-video-card">' +
            '<span class="res-index">' + (i + 1) + ' / ' + urls.length + '</span>' +
            '<video src="' + esc(url) + '" controls playsinline preload="metadata"></video>' +
            '<button type="button" class="res-zoom" data-zoom="' + esc(url) +
            '" title="放大查看">⤢</button>' +
            dlLink(url, 'res-dl', '↓') + '</div>';
        }).join('') + '</div><div class="res-url">' + esc(urls[0]) + '</div>';
      } else {
        body = urls.map(function (url) {
          return '<div class="res-video"><video src="' + esc(url) +
            '" controls playsinline preload="metadata"></video>' +
            '<div class="res-url">' + esc(url) + dlLink(url, 'res-dl-inline', '下载') + '</div></div>';
        }).join('');
      }
    } else if (group.key === 'images') {
      /* 多图友好展示：网格 + 序号角标（>1 张才编号）+ 真实像素角标 + 点图放大 */
      body = '<div class="res-grid img-grid">' + urls.map(function (url, i) {
        var index = urls.length > 1
          ? '<span class="res-index">' + (i + 1) + ' / ' + urls.length + '</span>' : '';
        /* 缩略图自带分辨率角标：本次跑完就能对上左边选的尺寸档 */
        return '<div class="res-thumb">' + index + '<img src="' + esc(url) +
          '" alt="结果 ' + (i + 1) + '" title="点击设为效果示例" data-cover="' + esc(url) +
          '"><span class="res-dim" hidden></span>' +
          '<button type="button" class="res-zoom" data-zoom="' + esc(url) +
          '" title="放大查看">⤢</button>' + dlLink(url, 'res-dl', '↓') + '</div>';
      }).join('') + '</div><div class="res-url">' + esc(urls[0]) + '</div>';
    } else if (group.key === 'audios') {
      body = urls.map(function (url) {
        return '<div class="res-audio"><div class="res-name">♪ ' + esc(fileNameOf(url)) +
          '</div><audio src="' + esc(url) + '" controls preload="metadata"></audio>' +
          '<div class="res-url">' + esc(url) + dlLink(url, 'res-dl-inline', '下载') + '</div></div>';
      }).join('');
    } else {
      body = urls.map(function (url) {
        return '<div class="res-file"><a href="' + esc(url) +
          '" target="_blank" rel="noopener" download>' + esc(fileNameOf(url)) +
          '</a><div class="res-url">' + esc(url) + '</div></div>';
      }).join('');
    }
    return head + body + '</div>';
  }

  /* 金额一行字：货币按 2 位小数（不足 0.01 才留 4 位），与后端 `_money_text` 同口径。
     上游的币种写法可能已是代码（CNY），也可能是符号（¥），两种都认。 */
  var MONEY_SYM = { CNY: '¥', USD: '$', EUR: '€' };
  function moneyText(amount, currency) {
    var num = Number(amount);
    if (!isFinite(num)) return String(amount);
    var code = String(currency || '').toUpperCase().trim();
    if (code === 'RMB' || code === '¥' || code === '￥') code = 'CNY';
    if (code === '$') code = 'USD';
    var sym = MONEY_SYM[code] || (code ? code + ' ' : '');
    var fixed = Math.abs(num) >= 0.01 ? num.toFixed(2) : num.toFixed(4);
    return sym + String(Number(fixed));
  }

  function showResult(result) {
    var box = $('#showResult');
    var body = $('#resultBody');
    var groups = groupResult(result);
    var filled = RESULT_GROUPS.filter(function (g) { return groups[g.key].length; });
    if (!filled.length) { box.hidden = true; return; }
    var total = filled.reduce(function (sum, g) { return sum + groups[g.key].length; }, 0);
    box.hidden = false;
    var credits = result && result.usage ? result.usage.credits : null;
    /* 消耗带币种才写钱（`usage.currency` 是上游给的，可能是 CNY 也可能是 ¥）；
       没有币种的老回包仍按「积分」——那时候的 credits 就是积分口径。 */
    var cur = result && result.usage ? result.usage.currency : '';
    var usageText = (credits !== null && credits !== undefined && credits !== '')
      ? ' · 本次消耗 ' + (cur ? moneyText(credits, cur) : credits + ' 积分') : '';
    $('#resultMeta').textContent = total + ' 个产物 · ' + filled.map(function (g) {
      return g.label + ' ' + groups[g.key].length;
    }).join(' · ') + ' · 已落 assets/output/' + usageText;
    body.innerHTML = filled.map(function (g) {
      return resultGroupHtml(g, groups[g.key]);
    }).join('');
    body.querySelectorAll('.res-thumb img').forEach(function (img) {
      var thumb = img.parentElement;
      bindDimTag(img, thumb && thumb.querySelector('.res-dim'));
    });
    body.querySelectorAll('img[data-cover]').forEach(function (img) {
      img.addEventListener('click', function () { setCover(img.dataset.cover); });
    });
    body.querySelectorAll('[data-zoom]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) { ev.stopPropagation(); openLightbox(btn.dataset.zoom); });
    });
    body.querySelectorAll('[data-save]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        saveResults(btn.dataset.save, groups[btn.dataset.save] || []);
      });
    });
    if (!state.model.cover && groups.images.length) {
      $('#showSub').textContent = '点运行结果里的图片即可设为效果示例';
    }
  }

  /* 把结果里的第一份媒体画到右侧大图区（效果示例位），本次生成与历史回放共用。
     只展示不改 state.model.cover —— 那是模型门面，要改得用户显式点「设为效果示例」。
     视频/音频用 <video>/<audio> 承载，先清掉上一次回放留下的节点。 */
  function showOnStage(result, note) {
    var stage = $('#showStage');
    if (!stage) return;
    stage.querySelectorAll('.cover-media').forEach(function (el) { el.remove(); });
    var groups = groupResult(result || {});
    var pick = ['images', 'videos', 'audios'].filter(function (k) {
      return groups[k] && groups[k].length;
    })[0];
    if (!pick) return;   /* 只有文本/文件时大图维持现状，别拿文件图标当效果示例 */
    var url = groups[pick][0];
    var kind = mediaKind(url);
    var img = $('#coverImg');
    var dim = $('#showDim');
    img.hidden = kind !== 'image';
    if (kind === 'image') {
      img.src = url;
      bindDimTag(img, dim);
    } else {
      dim.hidden = true;
      var player = document.createElement(kind);
      player.className = 'cover-media';
      player.src = url;
      player.controls = true;
      player.preload = 'metadata';
      if (kind === 'video') player.playsInline = true;
      stage.insertBefore(player, stage.firstChild);
    }
    $('#showEmpty').hidden = true;
    $('#showSub').textContent = note || '本次生成的结果';
    setStageZoom(url, kind);
    /* 下载入口跟着展示的媒体走，文件名取 URL 末段 */
    var dl = $('#showDownload');
    if (dl) {
      dl.hidden = false;
      dl.href = url;
      dl.setAttribute('download', fileNameOf(url));
    }
  }

  /* 一次结果的完整回放：下方分组结果 + 右侧大图 + 本次提示词。
     `run` 是提交快照（state.lastRun）或历史任务带回的 prompt；不给就沿用上一次的卡，
     免得换个模型点历史把提示词卡清空又填回来闪一下。 */
  function replayResult(result, note, run) {
    showResult(result || {});
    showOnStage(result, note);
    if (run) renderPromptCard(run);
  }

  /* 生成结果入库：来源 = 应用页，提示词与参数取提交那一刻的快照（state.lastRun）。
     同一组一次全部存；重复点不会翻倍（capture 按 URL/sha1 去重）。 */
  var GROUP_SAVE_KIND = { images: 'image', videos: 'video', audios: 'audio' };
  var GEN_PARAM_KEYS = ['width', 'height', 'aspect_ratio', 'megapixels',
    'steps', 'cfg', 'seed', 'fps'];

  function genSnapshot(kind) {
    var run = state.lastRun || {};
    var model = run.model || state.model || {};
    var gen = { kind: kind };
    if (model.label || model.title) gen.model = model.label || model.title;
    if (model.id) gen.model_key = model.id;
    if (model.provider) gen.engine = model.provider;
    var params = run.params || {};
    GEN_PARAM_KEYS.forEach(function (key) {
      if (params[key] !== undefined && params[key] !== '') gen[key] = params[key];
    });
    if (params.duration_seconds !== undefined && params.duration_seconds !== '') {
      gen.duration = params.duration_seconds;
    }
    return gen;
  }

  async function saveResults(groupKey, urls) {
    if (!urls || !urls.length) return;
    var run = state.lastRun || {};
    var gen = genSnapshot(GROUP_SAVE_KIND[groupKey] || mediaKind(urls[0]));
    var saved = 0;
    var failed = 0;
    for (var i = 0; i < urls.length; i++) {
      try {
        await api('/api/hooks/capture', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: urls[i], source: 'app', name: fileNameOf(urls[i]),
            prompt: run.prompt || '', tags: ['应用'], gen: gen
          })
        });
        saved += 1;
      } catch (e) { failed += 1; }
    }
    toast(saved
      ? ('已存 ' + saved + ' 个到资产库' + (failed ? '，' + failed + ' 个失败' : ''))
      : '存入资产库失败', !saved);
  }

  /* 多图结果放大查看：点缩略图仍是「设为效果示例」，⤢ 走这里看大图，互不抢事件。 */
  function openLightbox(url) {
    var box = document.getElementById('genLightbox');
    if (!box) {
      box = document.createElement('div');
      box.id = 'genLightbox';
      box.className = 'gen-lightbox';
      box.hidden = true;
      box.innerHTML = '<button type="button" class="gen-lb-close" title="关闭">×</button>' +
        '<img class="gen-lb-img" alt="放大预览">' +
        '<video class="gen-lb-video" controls playsinline preload="metadata"></video>' +
        '<a class="gen-lb-dl" download title="下载原文件">下载原文件</a>';
      document.body.appendChild(box);
      box.addEventListener('click', function (ev) {
        if (ev.target === box || ev.target.closest('.gen-lb-close')) box.hidden = true;
      });
      document.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape' && !box.hidden) box.hidden = true;
      });
    }
    var img = box.querySelector('.gen-lb-img');
    var video = box.querySelector('.gen-lb-video');
    var dl = box.querySelector('.gen-lb-dl');
    var isVideo = mediaKind(url) === 'video';
    img.hidden = isVideo;
    video.hidden = !isVideo;
    if (isVideo) { video.src = url; video.pause && video.pause(); }
    else img.src = url;
    dl.href = url;
    dl.setAttribute('download', fileNameOf(url));
    box.hidden = false;
  }

  async function setCover(url) {
    /* 效果示例用 <img> 承载，只收图片；视频/音频留在运行结果里用对应播放器看 */
    if (mediaKind(url) !== 'image') {
      toast('效果示例只收图片；视频/音频在运行结果里直接查看', true);
      return;
    }
    try {
      var updated = await api('/api/gen/models/' + encodeURIComponent(state.model.id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cover: url })
      });
      /* PATCH 只回门面字段，保留目录里的 output_kind / inputs 等声明 */
      state.model = Object.assign({}, state.model, updated);
      renderShow(state.model);
      toast('已把这张结果设为效果示例');
    } catch (e) {
      toast(e.message, true);
    }
  }

  /* 分辨率 ↔ 画幅 / 清晰度联动。
     这两个控件是同一尺寸的两种说法：各显示各的值时，提交的显式参数优先，用户选的
     那档会被静默覆盖（选 1024×1024 却仍按 16:9 / 0.7MP 出图）。三道防线：
     选档位 → 同步下面；手改下面 → 清空档位；提交前 → 按档位重写派生变量。
     最后一道不能省：浏览器刷新会恢复下拉值却不派发 change。 */
  var SIZE_VARS = ['aspect_ratio', 'megapixels', 'width', 'height'];

  function resolutionOptions() {
    var decl = (((state.model || {}).params) || {}).resolution || {};
    return (decl.options || []).filter(function (opt) { return opt && typeof opt === 'object'; });
  }

  /* 当前选中的档位展开成哪些契约变量；没选（按模板默认）返回 null。
     用 document 查询而不是 #paramBlocks.querySelector：参数区重画前/测试桩里
     也能安全返回 null，不会因为容器还没有子节点就抛错。 */
  function selectedResolutionVars() {
    var sel = document.querySelector('select[data-param="resolution"]');
    if (!sel || !sel.value) return null;
    var hit = resolutionOptions().filter(function (opt) {
      return String(opt.value) === String(sel.value);
    })[0];
    return (hit && hit.vars) || null;
  }

  function syncFromResolution() {
    var vars = selectedResolutionVars();
    if (!vars) return;      /* 空值 = 按模板默认，下面的值保持原样 */
    Object.keys(vars).forEach(function (name) {
      var input = document.querySelector('[data-param="' + name + '"]');
      if (!input) return;
      input.value = String(vars[name]);
      if (input.dispatchEvent) {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  }

  function clearResolution() {
    var sel = document.querySelector('select[data-param="resolution"]');
    if (sel && sel.value) sel.value = '';
    /* 拆开后的两个可见下拉要跟着回「按模板」：否则面板上还写着 16:9 / 1.0MP，
       实际提交的是手填的宽高，两处说的不是一回事。 */
    var aspectSel = document.querySelector('select[data-size-aspect]');
    var tierSel = document.querySelector('select[data-size-tier]');
    if (aspectSel && aspectSel.value) aspectSel.value = '';
    if (tierSel) {
      tierSel.disabled = true;
      tierSel.innerHTML = '<option value="">先选比例</option>';
    }
    paintSizePreview(true);
  }

  $('#paramBlocks').addEventListener('change', function (ev) {
    var el = ev.target;
    if (el && el.dataset) {
      if (el.dataset.sizeAspect !== undefined) { onSizeAspect(el); return; }
      if (el.dataset.sizeTier !== undefined) { setResolution(el.value); return; }
    }
    var name = el && el.dataset ? el.dataset.param : '';
    if (!name) return;
    if (name === 'resolution') { syncFromResolution(); return; }
    if (SIZE_VARS.indexOf(name) >= 0) clearResolution();
  });
  /* 成本预估跟参数走：change 覆盖下拉/档位，input 覆盖手填文本。 */
  $('#paramBlocks').addEventListener('change', scheduleEstimate);
  $('#paramBlocks').addEventListener('input', scheduleEstimate);
  /* 模板自带 LoRA 的强度滑杆：记下改过的值（node → 强度），提交时进 payload.loras。 */
  $('#paramBlocks').addEventListener('input', function (ev) {
    var t = ev.target;
    if (!t || !t.hasAttribute || !t.hasAttribute('data-builtin-str')) return;
    var nodeNo = t.getAttribute('data-builtin-str');
    var value = Number(t.value);
    if (!Number.isFinite(value)) return;
    builtinTouched[nodeNo] = value;
  });
  /* 时长滑块（UI2 统一 6 槽位）：整数秒 → 写回内核 duration_seconds 下拉。
     标准视频的时长声明允许 1s 以上任意整数（5/10/15 只是快捷档）：滑块落的值
     不在内核选项里时现补一个 option 再选中，提交链路（collectPayload）一字不动。 */
  $('#paramBlocks').addEventListener('input', function (ev) {
    var t = ev.target;
    if (!t || !t.hasAttribute || !t.hasAttribute('data-gp-dur')) return;
    var wrap = t.closest('.std-gen-block') || document;
    var kernel = wrap.querySelector('[data-param="duration_seconds"]');
    if (!kernel) return;
    var v = String(Math.round(Number(t.value) || 5));
    var numEl = wrap.querySelector('[data-gp-dur-num]');
    if (numEl && String(numEl.value) !== v) numEl.value = v;
    var has = false;
    for (var i = 0; i < kernel.options.length; i += 1) {
      if (String(kernel.options[i].value) === v) { has = true; break; }
    }
    if (!has) {
      var opt = document.createElement('option');
      opt.value = v;
      opt.textContent = durLabelOf(durDeclOf(), v);
      kernel.appendChild(opt);
    }
    if (String(kernel.value) !== v) {
      kernel.value = v;
      kernel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    paintCapsuleSummary();
  });
  /* 时长数字框：回车/失焦落值。只夹下限（声明了上限才夹上限），超过滑轨刻度就把
     滑轨抬高到当前值——「不要限制时长」时想填 20/30/60 秒都直接生效。 */
  $('#paramBlocks').addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.hasAttribute || !t.hasAttribute('data-gp-dur-num')) return;
    var wrap = t.closest('.std-gen-block') || document;
    var kernel = wrap.querySelector('[data-param="duration_seconds"]');
    if (!kernel) return;
    var decl = durDeclOf();
    var b = durUiBounds(decl);
    var raw = Number(t.value);
    if (!Number.isFinite(raw)) raw = b.def || 5;
    raw = Math.round(raw);
    raw = Math.max(b.lo, raw);
    if (b.hi !== null && b.hi !== undefined) raw = Math.min(Number(b.hi), raw);
    t.value = String(raw);
    var rangeEl = wrap.querySelector('[data-gp-dur]');
    if (rangeEl) {
      if (raw > Number(rangeEl.max || 0)) rangeEl.max = String(raw);
      rangeEl.value = String(raw);
    }
    var v = String(raw);
    var hasDur = false;
    for (var j = 0; j < kernel.options.length; j += 1) {
      if (String(kernel.options[j].value) === v) { hasDur = true; break; }
    }
    if (!hasDur) {
      var optDur = document.createElement('option');
      optDur.value = v;
      optDur.textContent = durLabelOf(decl, v);
      kernel.appendChild(optDur);
    }
    if (String(kernel.value) !== v) {
      kernel.value = v;
      kernel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    paintCapsuleSummary();
  });
  var promptEl = $('#promptInput');
  if (promptEl && typeof promptEl.addEventListener === 'function') {
    promptEl.addEventListener('input', scheduleEstimate);
  }

  $('#paramBlocks').addEventListener('input', function (ev) {
    var t = ev.target;
    if (!t || !t.dataset) return;
    if (t.dataset.paramRange) {
      var num = document.querySelector(
        'input[type="number"][data-param="' + t.dataset.paramRange + '"]');
      if (num) {
        num.value = t.value;
        num.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else if (t.dataset.param && t.type === 'number') {
      var range = document.querySelector(
        '[data-param-range="' + t.dataset.param + '"]');
      if (range) range.value = t.value;
    }
    if (t.dataset.switch) {
      t.value = t.checked ? 'true' : 'false';
      var span = t.closest('.param-switch') &&
        t.closest('.param-switch').querySelector('span');
      if (span) span.textContent = t.checked ? '开' : '关';
    }
  });

  /* ---------------- 参数预设：保存 / 套用 / 删除 ----------------
     只存提示词 + 标量参数（后端 param_presets 也只收标量），素材槽不进预设，
     免得套用时把上次的参考图一起带过来。 */
  var presetRows = [];

  async function loadPresets() {
    var block = $('#presetBlock');
    if (!block || !state.model) return;
    try {
      var out = await api('/api/gen/param-presets?model_id=' +
                          encodeURIComponent(state.model.id));
      presetRows = out.presets || [];
      var sel = $('#presetSelect');
      sel.innerHTML = '<option value="">选择预设…</option>' + presetRows.map(
        function (row) {
          return '<option value="' + esc(row.name) + '">' + esc(row.name) +
            '（' + Object.keys(row.params || {}).length + ' 项）</option>';
        }).join('');
      block.hidden = false;
    } catch (e) { block.hidden = true; }
  }

  function applyPreset(row) {
    var params = row.params || {};
    var applied = 0, skipped = [];
    Object.keys(params).forEach(function (name) {
      var value = params[name];
      if (name === 'prompt') {
        var promptEl = $('#promptInput');
        if (promptEl) { promptEl.value = String(value); applied++; }
        return;
      }
      var els = [...document.querySelectorAll('[data-param="' + name + '"]')];
      if (!els.length) { skipped.push(name); return; }
      els.forEach(function (el) {
        if (el.dataset.switch) {
          el.checked = value === true || value === 'true';
          el.value = el.checked ? 'true' : 'false';
          var span = el.closest('.param-switch') &&
            el.closest('.param-switch').querySelector('span');
          if (span) span.textContent = el.checked ? '开' : '关';
        } else if (el.dataset.paramPick === '1') {
          var has = [...el.options].some(function (o) {
            return o.value === String(value);
          });
          el.value = has ? String(value) : '__custom__';
          var free = document.querySelector(
            'input[data-param-free="1"][data-param="' + name + '"]');
          if (free) { free.hidden = has; if (!has) free.value = String(value); }
        } else if (el.dataset.paramFree === '1') {
          return;
        } else {
          el.value = String(value);
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      var range = document.querySelector('[data-param-range="' + name + '"]');
      if (range) range.value = String(value);
      applied++;
    });
    toast('已套用预设「' + row.name + '」：' + applied + ' 项' +
      (skipped.length ? '，跳过页面上没有的 ' + skipped.join('、') : ''));
  }

  function bindPresets() {
    var save = $('#presetSave'), apply = $('#presetApply'), del = $('#presetDelete');
    if (!save) return;
    save.addEventListener('click', async function () {
      var name = ($('#presetName').value || '').trim();
      if (!name) { toast('先给预设起个名字', true); return; }
      var params = Object.assign({}, collectPayload().params);
      var prompt = $('#promptInput').value.trim();
      if (prompt) params.prompt = prompt;
      if (!Object.keys(params).length) {
        toast('当前没有可保存的参数（都还是模板默认）', true);
        return;
      }
      try {
        await api('/api/gen/param-presets', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model_id: state.model.id, name: name,
                                 params: params })
        });
        toast('预设「' + name + '」已保存');
        await loadPresets();
        $('#presetSelect').value = name;
      } catch (e) { toast('保存预设失败：' + e.message, true); }
    });
    apply.addEventListener('click', function () {
      var name = $('#presetSelect').value;
      var row = presetRows.filter(function (r) { return r.name === name; })[0];
      if (!row) { toast('先选一个预设', true); return; }
      applyPreset(row);
    });
    del.addEventListener('click', async function () {
      var name = $('#presetSelect').value;
      if (!name) { toast('先选一个预设', true); return; }
      try {
        await api('/api/gen/param-presets', {
          method: 'DELETE', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model_id: state.model.id, name: name })
        });
        toast('预设「' + name + '」已删除');
        await loadPresets();
      } catch (e) { toast('删除预设失败：' + e.message, true); }
    });
  }
  bindPresets();
  $('#runBtn').addEventListener('click', run);
  $('#runCancel').addEventListener('click', cancelRun);
  /* 种子「随机」按钮：只改同行的输入框，不动别的参数 */
  $('#paramBlocks').addEventListener('click', function (ev) {
    /* 自定义宽高：切换输入框 / 应用写了就走隐藏 resolution 的同一条链路 */
    var customToggle = ev.target.closest('[data-gp-custom]');
    if (customToggle) {
      var box = customToggle.closest('.gp-custom-size').querySelector('[data-gp-custom-box]');
      if (box) box.hidden = !box.hidden;
      return;
    }
    if (ev.target.closest('[data-gp-custom-apply]')) { applyCustomSize(); return; }
    /* 标准生图胶囊：点选后写回内核下拉并派发 change，复用既有联动与提交链路 */
    var pill = ev.target.closest('[data-gpill]');
    if (pill) {
      var value = pill.getAttribute('data-value') || '';
      var kind = pill.getAttribute('data-gpill');
      var wrapEl = pill.closest('.std-gen-block') || document;
      var kernel;
      if (kind === 'ratio') kernel = document.querySelector('select[data-size-aspect]');
      else if (kind === 'tier') {
        /* 分辨率档位是按当前比例分组的；没选比例先自动补第一组，否则
           tier 内核下拉还是 disabled，写 value 也写不进去。 */
        var arSel = document.querySelector('select[data-size-aspect]');
        if (arSel && !arSel.value) {
          var groups = sizeGroupsOf((((state.model || {}).params) || {}).resolution);
          if (groups.length) {
            arSel.value = groups[0].value;
            arSel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        kernel = document.querySelector('select[data-size-tier]');
      } else if (kind === 'duration') kernel = wrapEl.querySelector('[data-param="duration_seconds"]');
      else if (kind === 'count') kernel = document.querySelector('[data-param="' + standardCountName() + '"]');
      if (kernel) {
        kernel.value = value;
        kernel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      paintCapsuleSummary();
      return;
    }
    var btn = ev.target.closest('[data-seed-random]');
    if (!btn) return;
    var row = btn.closest('.param-row');
    var input = row && row.querySelector('input[data-param]');
    if (!input) return;
    input.value = '-1';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    toast('本次将使用随机种子');
  });
  $('#editBtn').addEventListener('click', function () {
    // 编辑门面已并入「模型接入与互通」页尾的模型表（?edit= 会直接打开那张弹窗）
    location.href = '/workflow-exchange?edit=' +
      encodeURIComponent(state.model ? state.model.id : '') + '#models';
  });

  /* ------------------------- 提示词库快速入口（2026-12-02） -------------------------
     应用页内直接从灵感市集挑提示词：点「提示词库」拉 /api/inspirations（本地 12 条
     精选起底），点一条就把 prompt（有负面词一并）填进表单——不跳资产页、不离开
     当前应用。列表按当前应用的输出类型粗筛（视频应用优先带视频词条，没有就全给）。 */
  var PLIB = { loaded: false, items: [] };
  function plibPaint() {
    var list = $('#plibList');
    if (!list) return;
    if (!PLIB.items.length) { list.innerHTML = '<p class="plib-empty">市集里还没有条目</p>'; return; }
    var kind = (state.model && (state.model.output_kind || state.model.mode)) || 'image';
    var scored = PLIB.items.map(function (it) {
      var p = String(it.prompt || '');
      var videoHint = /镜头|运镜|画面|推近|拉远|秒|帧|视频/.test(p) || it.kind === 'video';
      return { it: it, score: (it.kind === kind ? 2 : 0) + (kind === 'video' && videoHint ? 1 : 0) };
    }).sort(function (a, b) { return b.score - a.score; });
    list.innerHTML = scored.slice(0, 30).map(function (row, i) {
      var it = row.it;
      return '<button type="button" class="plib-item" data-plib="' + i + '">'
        + '<img src="' + esc(thumbUrl(it.image_url || it.image || '')) + '" alt="" '
        + 'onerror="this.style.visibility=\'hidden\'">'
        + '<span class="pli-main"><b>' + esc(it.title || '未命名') + '</b>'
        + '<small>' + esc(String(it.prompt || '').slice(0, 60)) + '</small></span>'
        + '<span class="pli-use">填入 ›</span></button>';
    }).join('');
  }
  function plibUse(index) {
    var it = PLIB.items[index];
    if (!it) return;
    var input = $('#promptInput');
    if (input) {
      input.value = String(it.prompt || '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    var neg = it.negative ? document.querySelector('[data-param="negative_prompt"]') : null;
    if (neg && !neg.value) {
      neg.value = String(it.negative);
      neg.dispatchEvent(new Event('input', { bubbles: true }));
    }
    /* 尺寸带得动就带：参数名按目录声明走（resolution / width），不存在就跳过 */
    var dims = it.params || {};
    Object.keys(dims).forEach(function (k) {
      var el = document.querySelector('[data-param="' + k + '"]');
      if (el && !el.value) { el.value = String(dims[k]); el.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    var panel = $('#promptLibPanel');
    if (panel) panel.hidden = true;
    toast('已填入「' + (it.title || '提示词') + '」');
  }
  function thumbUrl(url, w) {
    if (!url) return '';
    return /^\/assets\//.test(url) || /^\/api\/view(\b|$)/.test(url)
      ? '/api/media-preview?url=' + encodeURIComponent(url) + '&w=' + (w || 120) : url;
  }
  var libBtn = $('#promptLibBtn');
  if (libBtn) {
    libBtn.addEventListener('click', function () {
      var panel = $('#promptLibPanel');
      if (!panel) return;
      panel.hidden = !panel.hidden;
      if (panel.hidden) return;
      if (PLIB.loaded) { plibPaint(); return; }
      fetch('/api/inspirations?limit=60').then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
        .then(function (d) {
          PLIB.items = d.items || [];
          PLIB.loaded = true;
          plibPaint();
        })
        .catch(function (e) {
          var list = $('#plibList');
          if (list) list.innerHTML = '<p class="plib-empty">读取失败：' + esc(e.message) + '</p>';
        });
    });
    var plibBox = $('#promptLibPanel');
    if (plibBox) {
      plibBox.addEventListener('click', function (ev) {
        var item = ev.target.closest('[data-plib]');
        if (item) plibUse(parseInt(item.getAttribute('data-plib'), 10));
      });
      var closeBtn = $('#plibClose');
      if (closeBtn) closeBtn.addEventListener('click', function () { plibBox.hidden = true; });
    }
  }

  bindShowTools();

  boot();
})();
