/* 画布工具联动客户端（AGENTS §18.4）
 *
 * 「放大图片…」「局部重绘…」「视频高清…」这些入口背后跑哪个应用 / 工作流，由
 * `workflows/_spec/tool_links.json` 声明、用户在「设置 → 画布工具」里换。
 * 这里只做三件事：
 *   1. 取一次绑定（`/api/tool-links`），给菜单 / 弹层问「这条入口现在指向谁」；
 *   2. 按绑定提交任务（model_id + refs，与蒙版工作室同一条 /api/gen/tasks 通道，
 *      不为「工具」另写一条执行链）；
 *   3. 产物落新节点（借 __mt.derive，裁剪 / 放大 / 视频高清共用同一套落点）。
 *
 * 三条不做的事：
 *   · 不在前端写死任何应用 id：换工作流只改配置，代码不动；
 *   · 不静默回退到别的应用：未绑定 / 应用没了就如实报错并指路去设置（回退等于
 *     背着他跑另一条链路）；
 *   · 不假设参数：槽位问「目标长边」时，只有应用真声明了那个参数才带进请求
 *     （执行器对未知参数是 400，不是忽略）。
 */
(function () {
  'use strict';

  if (window.__toolLinks) return;

  var CACHE = null;       // { list: [...], map: {id: slot} }
  var PENDING = null;
  var POLL_MS = 2500;
  var POLL_LIMIT = 1200;  // 约 50 分钟：视频高清本来就要跑一阵

  function h3() { return window.__h3 || null; }
  function mt() { return window.__mt || null; }
  /* snapshot 带画布号：任务账本按 canvas_id 查（canvas-task-recover 刷新回写、
     任务中心过滤），缺了这三类派生任务在账本里「无主」，刷新后产物回不到画布。
     基线没把 CANVAS_ID 出到 __h3，补丁层自己解析（同 canvas-task-recover.js）。 */
  function canvasId() {
    try {
      var q = new URLSearchParams(location.search).get('id');
      if (q) return q;
      var m = location.pathname.match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }
  function toast(text, bad) {
    var m = mt();
    if (m && typeof m.toast === 'function') { m.toast(text, bad); return; }
    if (bad) console.warn(text); else console.log(text);
  }

  function load(force) {
    if (CACHE && !force) return Promise.resolve(CACHE);
    if (PENDING && !force) return PENDING;
    PENDING = fetch('/api/tool-links')
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error((data && data.detail) || ('HTTP ' + res.status));
          return data;
        });
      })
      .then(function (data) {
        var rows = (data && data.slots) || [];
        var map = {};
        rows.forEach(function (row) { if (row && row.id) map[row.id] = row; });
        CACHE = { list: rows, map: map };
        PENDING = null;
        return CACHE;
      })
      .catch(function (err) { PENDING = null; throw err; });
    return PENDING;
  }

  function get(slotId) {
    if (!CACHE || !CACHE.map) return null;
    return CACHE.map[slotId] || null;
  }

  function nodeOf(ref) {
    var h = h3();
    if (!ref) return null;
    if (typeof ref === 'object') return ref;
    if (!h || typeof h.nodeById !== 'function') return null;
    try { return h.nodeById(ref) || null; } catch (e) { return null; }
  }

  function bindError(binding) {
    if (!binding) return '工具配置里没有这条入口，刷新后再试';
    if (!binding.bound) {
      return '「' + binding.label + '」还没有关联应用：去「设置 → 画布工具」选一个';
    }
    if (binding.missing) {
      return '「' + binding.label + '」关联的应用已经不在了：去「设置 → 画布工具」重选';
    }
    if (!binding.app || !binding.app.id) return '「' + binding.label + '」没有可用的关联应用';
    return '';
  }

  function outputsOf(result, kind) {
    var out = [];
    var items = (result && result.items) || [];
    items.forEach(function (it) {
      if (!it || !it.url) return;
      var k = it.kind || '';
      if (!k) k = /\.(mp4|mov|webm|mkv)(\?|$)/i.test(it.url) ? 'video'
        : /\.(mp3|wav|m4a|flac|ogg)(\?|$)/i.test(it.url) ? 'audio' : 'image';
      if (k === kind) out.push(it.url);
    });
    if (out.length) return out;
    var direct = (result && result[kind === 'video' ? 'videos' : kind === 'audio' ? 'audios' : 'images']) || [];
    return direct.filter(Boolean);
  }

  function poll(taskId) {
    var tries = 0;
    return new Promise(function (resolve, reject) {
      (function tick() {
        fetch('/api/gen/tasks/' + encodeURIComponent(taskId))
          .then(function (res) { return res.json(); })
          .then(function (row) {
            var status = row && row.status;
            if (status === 'succeeded') return resolve(row);
            if (status === 'failed' || status === 'cancelled') {
              return reject(new Error((row && row.error) || '任务失败'));
            }
            if (++tries > POLL_LIMIT) return reject(new Error('等太久了，去任务列表看看'));
            setTimeout(tick, POLL_MS);
          })
          .catch(function () {
            if (++tries > POLL_LIMIT) return reject(new Error('拿不到任务进度'));
            setTimeout(tick, POLL_MS * 2);
          });
      })();
    });
  }

  /* 提交一个「用这个应用处理这张素材」的任务。
     opts: { long_side, resultLabel, label, prompt, quiet } */
  function run(slotId, nodeRef, opts) {
    opts = opts || {};
    return load().then(function () {
      var binding = get(slotId);
      var bad = bindError(binding);
      if (bad) throw new Error(bad);
      /* 菜单一级可以选「绑着的那条之外的工作流」：这条候选自带 model_id /
         素材槽 / 档位参数，不再回读绑定里的那一份 —— 否则用户点的是 A，
         跑起来却是 B（绑定只是默认值，不是唯一能跑的那条）。 */
      var app = opts.app || null;
      var appId = (app && app.id) || (binding.app && binding.app.id) || '';
      var node = nodeOf(nodeRef);
      if (!node) throw new Error('找不到这个节点，刷新后再试');
      var m = mt();
      if (!m || typeof m.derive !== 'function') throw new Error('画布工具还没加载，刷新后再试');
      var url = m && typeof m.finalUrl === 'function' ? m.finalUrl(node) : '';
      if (!url) throw new Error('这个节点还没有可处理的素材');
      var accept = binding.accept === 'video' ? 'video' : 'image';
      var refSlot = String((app && app.ref_slot) || binding.ref_slot || '');
      if (!refSlot) throw new Error('「' + (appName(app) === '未命名应用'
        ? (binding.app.label || binding.app.id) : appName(app))
        + '」没有声明' + (accept === 'video' ? '视频' : '图片') + '输入槽');
      var tierParam = (app && app.tiers_param) || binding.tiers_param;
      var params = {};
      /* 档位值**原样**带进请求：长边档是像素整数，倍数档是 'x2' / 'x4' 这种字符串
         枚举（转成数字节点会直接报错）。opts.tier 优先，老调用方传的 long_side 照旧认。 */
      var tier = (opts.tier !== undefined && opts.tier !== null && opts.tier !== '')
        ? opts.tier : opts.long_side;
      if (tier !== undefined && tier !== null && tier !== '' && tierParam) {
        params[tierParam] = tier;
      }
      if (opts.params && typeof opts.params === 'object') {
        Object.keys(opts.params).forEach(function (k) { params[k] = opts.params[k]; });
      }
      var refs = {};
      refs[accept === 'video' ? 'videos' : 'images'] = [{ slot: refSlot, url: url }];
      var label = opts.label || binding.label;
      var resultLabel = opts.resultLabel || label;
      /* 这条工作流吃不吃提示词：后端按应用声明里有没有 prompt 参数判定（超分/放大一律不吃）。
         不吃的节点落下来不带提示词框 —— 空框只会让用户以为「这里还得写点什么」。 */
      var needsPrompt = (app && app.needs_prompt !== undefined)
        ? !!app.needs_prompt
        : (binding.needs_prompt !== undefined ? !!binding.needs_prompt : true);
      var cgp = window.__cgp;

      /* 先落占位卡，再去提交：上传底图 + 排队这一段画布上本来是空的，
         用户点完只看到一句 toast，几十秒后节点才「凭空」出现（2026-12-08 用户口径
         「点击放大其实可以立刻生成一个子节点，然后给进度就好」）。
         进度不用另写一套：提交时把 snapshot.node_id 指向这张卡，轮询响应里的排队位 /
         采样百分比由 __cgp 按同一个 node_id 画在它身上；__cgp.watch 先铺一层带计时的
         「排队中」，等第一次响应到达再换成真实状态。 */
      var holder = null;
      /* 这次提交的现场：失败卡上的「AI 诊断」与「复制」都靠它 —— 光有错误全文
         问不出所以然，得有「哪个应用、送了什么参数、任务号是多少」。 */
      var detail = {
        modelId: appId,
        label: (app && app.label) || binding.app.label || appId,
        workflow: String((app && app.workflow) || (binding.app && binding.app.workflow) || ''),
        params: params,
        refs: refSlot + ' ← ' + (url ? String(url).split('/').pop() : ''),
        taskId: ''
      };
      try {
        holder = m.derive(node, { url: '', kind: accept }, resultLabel, null,
          { pending: true, promptless: !needsPrompt }) || null;
      } catch (e) { holder = null; }
      if (holder && cgp && typeof cgp.watch === 'function') {
        try { cgp.watch(holder.id, resultLabel); } catch (e) { }
      }
      function dropHolder() {
        if (!holder) return;
        if (cgp && typeof cgp.done === 'function') { try { cgp.done(holder.id); } catch (e) { } }
        try { m.dropDerived(holder); } catch (e) { }
        holder = null;
      }

      var body = {
        model_id: appId,
        prompt: opts.prompt || '',
        params: params,
        refs: refs,
        channel_id: channelOf(binding, node),
        snapshot: {
          /* 有占位卡就把任务挂到它身上：预览帧与进度都落在卡上，完成时也是它收尾 */
          node_id: holder ? holder.id : node.id,
          canvas_id: canvasId(),
          label: label,
          seed: params.seed === undefined ? '' : params.seed
        }
      };
      /* 失败卡上的「重试」要能原样再提交：body 跟着占位卡落盘（__mt.resubmitDerived
         读取 pending.retry），刷新后仍然点得动；不重开工具弹窗、不新建第二张卡。 */
      var retrySpec = { url: '/api/gen/tasks', body: body, kind: accept,
                        label: resultLabel, detail: detail };
      if (holder) {
        holder.pending = holder.pending || {};
        holder.pending.retry = retrySpec;
      }
      return fetch('/api/gen/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error((data && data.detail) || ('HTTP ' + res.status));
          return data;
        });
      }).then(function (task) {
        if (!task || !task.task_id) throw new Error('提交没有返回任务号');
        detail.taskId = task.task_id;
        /* 任务号落到占位卡上：刷新 / 换标签页后 __mt.resumePending 靠它把卡接回来，
           否则那张「排队中」的卡会变成永远空着的壳 */
        if (holder) {
          holder.pending = { label: resultLabel, taskId: task.task_id, t0: Date.now(),
                             kind: accept, detail: detail, retry: retrySpec };
          var hh = h3();
          if (hh && hh.scheduleSave) { try { hh.scheduleSave(); } catch (e) { } }
        }
        /* 有占位卡时它自己会显示「排队中」，不再叠一条「已排队」的 toast */
        if (!opts.quiet && !holder) toast(label + '已排队，出片后会自动落成新节点');
        return poll(task.task_id).then(function (row) {
          var outs = outputsOf(row && row.result, accept);
          if (!outs.length) throw new Error('任务成功但没有返回' + (accept === 'video' ? '视频' : '图片'));
          var outUrl = outs[0];
          if (holder) {
            /* 占位卡已在画布上：把产物填进这张卡，节点不换位置、不闪第二张 */
            if (cgp && typeof cgp.done === 'function') { try { cgp.done(holder.id); } catch (e) { } }
            if (accept === 'video') {
              m.commitDerived(holder, outUrl, resultLabel, 'video');
              return holder;
            }
            return m.loadImage(outUrl).then(function (img) {
              var px = img ? { w: img.naturalWidth, h: img.naturalHeight } : null;
              m.commitDerived(holder, outUrl, resultLabel, 'image', px);
              return holder;
            });
          }
          if (accept === 'video') {
            var vnode = m && typeof m.derive === 'function'
              ? m.derive(node, { url: outUrl, kind: 'video' }, resultLabel, null,
                { promptless: !needsPrompt }) : null;
            if (vnode) toast(resultLabel + '完成，已落到新节点');
            return vnode;
          }
          return m.loadImage(outUrl).then(function (img) {
            var inode = m.derive(node, { url: outUrl, kind: 'image' }, resultLabel,
              { w: img.naturalWidth, h: img.naturalHeight }, { promptless: !needsPrompt });
            if (inode) toast(resultLabel + '完成，已落到新节点');
            return inode;
          });
        });
      }).catch(function (err) {
        /* 提交失败 / 任务失败：占位卡留在画布上标红（原因写清），不再静默撤卡 ——
           撤卡等于把「刚点的那次怎么了」从画面上抹掉，只剩三秒消失的 toast。
           现场（detail）跟着红条一起落盘：「AI 诊断」与「复制」都靠它。 */
        var m2 = window.__mt;
        if (holder && m2 && typeof m2.markFailed === 'function') {
          try {
            m2.markFailed(holder, resultLabel, err && err.message ? err.message : err,
                          detail, retrySpec);
          } catch (e) { dropHolder(); }
        } else {
          dropHolder();
        }
        throw err;
      });
    });
  }

  /* 这条工具跑在哪：槽位钉了渠道就听槽位的（'any' = 随机可用），没钉就跟随画布
     节点上钉的那台 —— 远程 GPU 也是渠道里的一个执行端，钉了渠道才轮得到它。 */
  function channelOf(binding, node) {
    var pinned = binding && binding.channel ? String(binding.channel) : '';
    if (pinned) return pinned;
    return String(node.channelId || '');
  }

  function appName(binding) {
    /* 两种入参同形不同源：槽位绑定把名字放在 app.label 里，菜单候选（目录来的
       工作流）直接放在 label 上。先认 app.label，再退到 label —— 别把槽位名
       （「图片高清修复」）当成应用名显示出来。 */
    var label = (binding && ((binding.app && binding.app.label) || binding.label)) || '';
    return label ? label.replace(/^.*[｜|]\s*/, '') : '未命名应用';
  }

  /* 档位显示名：应用声明里给了中文名就用它（"1 倍（只重建细节，不放大）"），
     没给才按形态拼：长边档写「4K · 4096」，倍数档写「×2」（'x2' → '×2'）。
     纯数字的倍数档（c_scale_factor = '2' / '4'）也要带 ×，
     不然菜单里「2 · 视频超分」像是个序号而不是倍数。 */
  function tierLabel(value, kind, labels) {
    var named = labels && labels[String(value)];
    if (named) return String(named);
    if (kind === 'factor') {
      var text = String(value);
      if (/^x/i.test(text)) return text.replace(/^x/i, '×');
      if (/^\d+$/.test(text)) return '×' + text;
      return text;
    }
    var n = Number(value) || 0;
    if (!n) return '按应用默认';
    return (Math.round(n / 1024) || 1) + 'K · ' + n;
  }

  /* 某个菜单分组里现在真能用的入口（绑了应用、且应用还在）。
     菜单按它渲染：加一条工具入口只改清单，不改前端。 */
  function byGroup(group) {
    if (!CACHE || !CACHE.list) return [];
    return CACHE.list.filter(function (row) {
      return row && row.group === group && row.bound && !row.missing
        && row.app && row.app.id;
    });
  }

  /* 一条「可跑的工作流」：绑定的那条，或者菜单里挑的另一条候选。
     两者字段同形，后面的问档位 / 提交都只看这一份 —— 不再出现「菜单按绑定渲染、
     提交也按绑定提交」那种「点 A 跑 B」的分叉。 */
  function viewOf(binding, cand) {
    cand = cand || {};
    var app = (binding && binding.app) || {};
    return {
      slot: binding.id,
      id: cand.id || app.id || '',
      label: cand.label || appName(binding),
      note: String(cand.note || app.note || ''),
      workflow: String(cand.workflow || app.workflow || ''),
      /* 产物类型与「吃不吃提示词」都跟着这一条工作流走：放大类不吃提示词，
         节点上就不该出现提示词框（2026-12-13 用户口径）。 */
      kind: String(cand.kind || app.kind || ''),
      needs_prompt: cand.needs_prompt !== undefined ? !!cand.needs_prompt
        : (binding.needs_prompt !== undefined ? !!binding.needs_prompt : true),
      ref_slot: String(cand.ref_slot || binding.ref_slot || ''),
      tiers: cand.tiers || binding.tiers || [],
      tiers_kind: cand.tiers_kind || binding.tiers_kind || '',
      tiers_param: cand.tiers_param || binding.tiers_param || '',
      tier_labels: cand.tier_labels || binding.tier_labels || {},
      tier_range: cand.tier_range || null,
      knobs: Array.isArray(cand.knobs) ? cand.knobs : [],
      tip: String(binding.tip || ''),
      /* 绑定那条 = 默认；候选里来的就是「还能选的工作流」 */
      bound: cand.bound === undefined ? true : !!cand.bound
    };
  }

  /* 一条槽位自带的候选（目录里能干这活的工作流），绑定那条排最前。
     绑定只是默认值，不是唯一能跑的那条：换绑不会把别的应用藏起来。 */
  function slotViews(binding) {
    var out = [], seen = {};
    var list = (binding && binding.candidates && binding.candidates.length)
      ? binding.candidates : [null];
    list.forEach(function (cand) {
      var view = viewOf(binding, cand);
      if (!view.id || seen[view.id]) return;
      seen[view.id] = view;
      out.push(view);
    });
    out.sort(function (a, b) { return (b.bound ? 1 : 0) - (a.bound ? 1 : 0); });
    return out;
  }

  /* 一个分组里**现在能跑**的全部工作流：各槽位带来的候选合并、按应用去重。
     绑定只决定顺序与「默认」标记，不决定「谁存在」 —— 用户把某条入口改绑到
     另一个应用时，被换下来的那条仍然在菜单里（2026-12-13 用户：「放大还有一个
     怎么没放进来」）。同一应用被两条槽位同时绑着时也只出现一次。 */
  function viewsOf(group) {
    var out = [], seen = {};
    byGroup(group).forEach(function (binding) {
      slotViews(binding).forEach(function (view) {
        var got = seen[view.id];
        if (got) {
          /* 同一应用同时出现在两条槽位的候选里时留哪一份：
             ① 优先留「这条槽位就绑着它」的那份 —— 渠道钉选、档位声明都是按那条配的；
             ② 都绑着或都没绑，就留档位更全的（一条不问档位的槽位会把另一条
                的「1/2/4 倍」合并成「固定一档」）；
             ③ 一样就留先出现的。 */
          var better = (view.bound && !got.bound)
            || (view.bound === got.bound
                && (view.tiers || []).length > (got.tiers || []).length);
          if (better) {
            out[out.indexOf(got)] = view;
            seen[view.id] = view;
          }
          return;
        }
        seen[view.id] = view;
        out.push(view);
      });
    });
    out.sort(function (a, b) { return (b.bound ? 1 : 0) - (a.bound ? 1 : 0); });
    return out;
  }

  /* 一句「这条工作流干什么」：菜单里先按工作流选，用户得看出它们差在哪。
     目录声明（note）优先，其次槽位的 tip；再加上这一条能选哪些档。 */
  function describe(view) {
    var note = String((view && (view.note || view.tip)) || '').trim();
    var tiers = ((view && view.tiers) || []).map(function (value) {
      return tierLabel(value, view.tiers_kind, view.tier_labels);
    });
    var scale = tiers.length ? '可选 ' + tiers.join(' / ') : '固定一档，不用挑';
    return note ? (scale + '：' + note) : scale;
  }

  /* 档位在节点标题里怎么写：
     · 倍数档 → `×2`（值可能写成 'x2' / '2' / '4'，符号由这里统一，别在标题里露 'x2'）
     · 长边档 → `到 4K`（像素长边对用户没意义，1024 的整数倍折成 K；不是整数倍就写像素）
     没挑档（应用只有一个固定倍率）就不写，交给应用名里自带的「4x」去说。 */
  function scaleText(view, value) {
    if (value === undefined || value === null || value === '') return '';
    var text = String(value).trim();
    if (view && view.tiers_kind === 'long_side') {
      var px = Number(text) || 0;
      if (px >= 1024 && px % 1024 === 0) return '到 ' + (px / 1024) + 'K';
      return px ? '到 ' + px : text;
    }
    var num = text.replace(/^(?:x|×)\s*/i, '').replace(/\s*倍$/, '');
    return '×' + num;
  }

  /* 应用名当「用的技术」：去掉尾部那句「（1/2/4 倍）」——它已经在标题前半段了，
     不去掉会写成「放大 ×2 · 图像超分 · 细节重建（1/2/4 倍）」。 */
  function techName(view) {
    return appName(view).replace(/[（(][^）)]*[倍x×][^）)]*[）)]\s*$/i, '').trim();
  }

  /* 节点标题的唯一拼法（放大 / 重绘两类都在这里）：
     放大 → 「放大 ×2 · 技术名」「放大到 4K · 技术名」（2026-12-13 用户：标题要体现
     放大、倍数、用的技术，三者缺一个用户就得点开才知道这是哪一档）；
     其它工具 → 「工作流名 · 档位中文名」。 */
  function resultLabelOf(view, value, baseOverride) {
    if (baseOverride) return baseOverride;
    var tech = techName(view);
    var has = !(value === undefined || value === null || value === '');
    if (view && view.kind === 'upscale') {
      /* 长边档读成「放大到 4K」（中文里没有「放大 到 4K」这种断法），
         倍数档读成「放大 ×2」；没挑档就只写「放大」。 */
      if (has && view.tiers_kind === 'long_side') return '放大' + scaleText(view, value) + ' · ' + tech;
      return (has ? '放大 ' + scaleText(view, value) : '放大') + ' · ' + tech;
    }
    if (!has) return tech;
    return tech + ' · ' + tierLabel(value, view.tiers_kind, view.tier_labels);
  }

  /* 选中一条之后：有档位就问一档（值来自应用声明，原样递给后端），没有就直接跑。
     档位选项写应用声明里的中文名，「1 倍（只重建细节，不放大）」这种话
     是应用作者定的，这里不另编一套。 */
  function askTier(view, nodeRef, opts) {
    var tiers = view.tiers || [];
    if (!tiers.length) {
      return run(view.slot, nodeRef, {
        app: view,
        resultLabel: resultLabelOf(view, '', opts.resultLabel),
        params: opts.params
      });
    }
    var items = tiers.map(function (value, i) {
      var label = tierLabel(value, view.tiers_kind, view.tier_labels);
      /* 副标题按档位给差别的信息（速度），别三条都写同一句槽位说明：
         一级已经交代过「这是哪条工作流」，这里只需要帮用户选大小。 */
      var speed = tiers.length > 1
        ? (i === 0 ? '最快' : (i === tiers.length - 1 ? '最慢、细节最多' : '细节与耗时平衡'))
        : '';
      return {
        label: label,
        /* 二级里不再重复工作流名（一级刚选过），只给「快 / 平衡 / 慢」这一档的判断依据 */
        meta: speed
      };
    });
    var ask = window.siteChoose
      ? window.siteChoose({
        /* 档位语义跟着应用走：倍数应用问「几倍」，长边应用问「多长边」，
           不给长边应用硬套「几倍」的标题（用户会以为要填 2/4） */
        title: opts.tierTitle || ((view.tiers_kind === 'long_side'
          ? '放大到多长边' : '放大到几倍') + ' · ' + appName(view)),
        message: opts.tierMessage || '越往后越慢；点下去就开始跑，不用再确认。',
        items: items
      })
      : Promise.resolve(0);
    return ask.then(function (idx) {
      if (idx === null || idx === undefined) return null;
      var value = tiers[idx] !== undefined ? tiers[idx] : tiers[0];
      return run(view.slot, nodeRef, {
        app: view,
        tier: value,
        params: opts.params,
        /* 节点名 = 放大/档位/技术（放大类）/ 工作流 + 档位（其它工具）：
           画布上一眼看得出这一张是哪条链、放了几倍、用的什么技术 */
        resultLabel: resultLabelOf(view, value, opts.resultLabel)
      });
    });
  }

  /* 通用入口（指定槽位）：菜单里点一条工具 → 有档位先问一档，没有就直接跑。 */
  function pickAndRun(slotId, nodeRef, opts) {
    opts = opts || {};
    return load().then(function () {
      var binding = get(slotId);
      var bad = bindError(binding);
      if (bad) throw new Error(bad);
      return askTier(viewOf(binding), nodeRef, opts);
    });
  }

  /* 分组入口（先选工作流，再选效果）：把这条分组里**目录中所有干得了这活的
     工作流**摊成一级，同一应用只出现一次；选中之后再问档位。
     用户口径（2026-12-13）：「用工作流名称区分，以及用工作流和放大效果区分」，
     紧接着：「放大还有一个怎么没放进来」 —— 所以一级的清单来自目录候选，
     不是「槽位 × 绑定」：换绑不会把别的应用从菜单里藏起来。 */
  function pickGroup(group, nodeRef, opts) {
    opts = opts || {};
    return load().then(function () {
      var views = viewsOf(group);
      if (!views.length) {
        throw new Error(opts.empty || '这个分组还没有可用的应用：去「设置 → 画布工具」选一个');
      }
      /* 只有一条：别多问一句「用哪条工作流」，直接进档位 */
      if (views.length === 1) return askTier(views[0], nodeRef, opts);
      var items = views.map(function (view) {
        /* 不标「默认」：一个分组可能有多条槽位，合并之后就没有唯一的默认；
           排最前的就是绑定那条，但写出来只会让人以为要挑「默认」。 */
        return { label: appName(view), meta: describe(view) };
      });
      var ask = window.siteChoose
        ? window.siteChoose({
          title: opts.title || '选一条工作流',
          message: opts.message || '每一条是目录里能干这活的一条工作流；效果（倍数或长边）在选完之后挑。',
          items: items
        })
        : Promise.resolve(0);
      return ask.then(function (idx) {
        if (idx === null || idx === undefined) return null;
        return askTier(views[idx] || views[0], nodeRef, opts);
      });
    });
  }

  /* 槽位级两级入口（视频高清放大）：先按这条槽位自己的候选选工作流，再问档位。
     与 pickGroup 的差别只在候选范围 —— 只看这一条槽位，不把同分组的其它工具混进来。
     只有一条候选时不弹窗，直接进档位 / 直接跑（与 pickAndRun 同一条路）。 */
  function pickSlot(slotId, nodeRef, opts) {
    opts = opts || {};
    return load().then(function () {
      var binding = get(slotId);
      var bad = bindError(binding);
      if (bad) throw new Error(bad);
      var views = slotViews(binding);
      if (!views.length) {
        throw new Error(opts.empty || ('「' + binding.label + '」还没有可用的工作流：去「设置 → 画布工具」选一个'));
      }
      if (views.length === 1) return askTier(views[0], nodeRef, opts);
      var items = views.map(function (view) {
        return { label: appName(view), meta: describe(view) };
      });
      var ask = window.siteChoose
        ? window.siteChoose({
          title: opts.title || ('选一条工作流 · ' + binding.label),
          message: opts.message || '每一条是目录里能干这活的一条工作流（默认那条排最前）；有倍数档的在选完后再挑。',
          items: items
        })
        : Promise.resolve(0);
      return ask.then(function (idx) {
        if (idx === null || idx === undefined) return null;
        return askTier(views[idx] || views[0], nodeRef, opts);
      });
    });
  }

  /* 不吃提示词的应用（**模型 id** → 产物 kind）：给存量节点补写 `promptless` 用。
     判据只认后端候选上的 `needs_prompt`（`tool_links_tiers._candidate()` 按「这条
     工作流的参数里有没有 prompt」算），前端不另立名单 —— 名单抄一份就会有「后端
     换了工作流、这边还按老的藏」这种走形。消费者见 `canvas-tool-flags.js`。
     候选上的应用号字段叫 `id`（`model_id` 是任务账本那边的叫法），两个都认。 */
  function promptlessIds() {
    return load().then(function (cache) {
      var out = {};
      ((cache && cache.list) || []).forEach(function (slot) {
        ((slot && slot.candidates) || []).forEach(function (c) {
          var mid = (c && (c.id || c.model_id)) || '';
          if (c && c.needs_prompt === false && mid) out[mid] = c.kind || '';
        });
      });
      return out;
    });
  }

  window.__toolLinks = {
    load: load,
    promptlessIds: promptlessIds,
    get: get,
    run: run,
    byGroup: byGroup,
    viewsOf: viewsOf,
    resultLabelOf: resultLabelOf,
    pickAndRun: pickAndRun,
    pickGroup: pickGroup,
    pickSlot: pickSlot,
    describe: describe,
    appName: appName,
    tierLabel: tierLabel,
    channelOf: channelOf,
    refresh: function () { return load(true); },
    /* 给菜单用：取到绑定就直接读，取不到返回 null（菜单按「没有这条入口」处理） */
    sync: function (slotId) { return get(slotId); }
  };
})();
