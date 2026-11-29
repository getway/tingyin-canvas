/* 补丁层 新增组件：画布节点自带工作流（内嵌工作流提交）
 *
 * 背景：画布的视频节点平时只存一个模板名（`n.workflow` 是个字符串），
 * 提交时把这个字符串发给 `/api/canvas-comfy-tasks`，由后端去读磁盘上的模板。
 * 「复刻画布」希望一张画布导出后自带工作流，不依赖 `workflows/canvas/` 里还有那份文件，
 * 于是把整份 API 图存在节点的 `workflowInline` 上。
 *
 * 做法：包一层 window.fetch，只拦 `/api/canvas-comfy-tasks` 的 POST：
 * 请求体里 `snapshot.node_id` 指向的节点如果有 `workflowInline`（对象），
 * 就把 `workflow_json` 从「模板名」换成「整份工作流」。
 * 后端 `app/workflows.py::build_workflow` 本来就支持 `workflow_json` 是 dict（inline），
 * 所以这里不动任何后端代码，也不动 h3-canvas.js 一行。
 *
 * 冲突处理：`h3-anchor-source.js` 也包了 fetch，两层是链式的，互不覆盖。
 * 关掉的办法：节点上删掉 `workflowInline`，或把 `window.__ggInlineWorkflow.off = true`。
 *
 * 内嵌图属于「它跟着存进来的那个模型」：换模板那一刻由 `rebind()` 把它寄存在
 * `workflowInlineByWorkflow[旧模板名]` 下，换回同一个模板再取回来。所以
 * **换工作流只换工作流**，素材（连线、提示词、种子）一律不动；节点上永远不会
 * 同时躺着两份对不上的图。老数据（没进过菜单的节点）没有寄存记录，靠提交时那道
 * 体检兜底（见 staleTargets）。
 */
(function () {
  'use strict';

  const API = '/api/canvas-comfy-tasks';
  const api = { off: false, hits: 0, seedHits: 0, lastNode: '', lastSeedVia: '',
                staleSkipped: 0, lastStale: null, inlineNotes: 0 };
  const warned = new Set();
  window.__ggInlineWorkflow = api;

  function isWorkflowObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    if (!keys.length) return false;
    const first = value[keys[0]];
    return !!(first && typeof first === 'object' && first.class_type);
  }

  function nodeById(id) {
    try {
      return (window.__h3 && window.__h3.nodeById) ? window.__h3.nodeById(id) : null;
    } catch (err) {
      return null;
    }
  }

  /* 前端把参数按「写死的节点号」发出来（h3-canvas.js 里 params['129'] 之类），
   * 内嵌图不一定用同一套节点，这里做两处对齐：
   *   1. 种子：RandomNoise(129) 出 NOISE，采样器要 INT。优先搬到 261.seed；
   *      换一份图、没有 261 时，退化为「扫所有带字面量 seed 的节点」逐个搬
   *      （值必须是数字/数字字符串——连线形式 ["129",0] 不能碰，那是 NOISE）。
   *   2. 尺寸：前端每次都发 115（ResolutionSelector）的 aspect/megapixels，
   *      复刻图的宽高是写死的，丢掉这条补丁。
   */
  function literalSeedNodes(workflow) {
    const out = [];
    Object.keys(workflow || {}).forEach(function (id) {
      const node = workflow[id];
      if (!node || node.class_type === 'RandomNoise') return;
      const value = (node.inputs || {}).seed;
      if (typeof value === 'number') { out.push(id); return; }
      if (typeof value === 'string' && value !== '' && Number.isFinite(Number(value))) out.push(id);
    });
    return out;
  }

  function alignParams(params, workflow) {
    if (!params || typeof params !== 'object') return;
    const seedPatch = params['129'];
    if (seedPatch && Number.isFinite(Number(seedPatch.noise_seed))) {
      const seed = Number(seedPatch.noise_seed);
      const targets = workflow['261'] ? ['261'] : literalSeedNodes(workflow);
      targets.forEach(function (id) {
        params[id] = Object.assign({}, params[id], { seed: seed });
        api.seedHits += 1;
      });
      if (targets.length && !workflow['261']) api.lastSeedVia = targets.join(',');
    }
    if (!workflow['115']) delete params['115'];
  }

  /* 内嵌图跟节点**现在**选的模型对不上时，不能用。
   * 内嵌图是跟着「当时那个模型」存进节点的；之后在菜单里换一次模板，n.workflow 变了、
   * 内嵌图不会跟着变。提交体是后端按新模型的契约组装的，硬套到旧图上就是
   * 2026-11-28 那次：节点从通用参考换成口型锁源，params 里多了 136.drive_audio，
   * 旧图的 136 却是 MiniMaxH3ReferenceToVideo —— 连挂三次，每次都是 ComfyUI 的
   * `execute() got an unexpected keyword argument 'drive_audio'`。
   * 判据：补丁往图里**已有**的节点上写一个它没声明的输入（普通输入名 / autogrow 组
   * 都算），就是旧图。图里没有的节点号不算（后端本来就不写）；带 class_type 的
   * 整节点定义不算；值为 null 是摘输入，也不算。判出来就不走内嵌，原请求原样放行
   * （它带的是节点当前所选的模板名）。内嵌图本身不删：换回原模型时它还得能用。 */
  function staleTargets(params, workflow) {
    const out = [];
    Object.keys(params || {}).forEach(function (id) {
      const patch = params[id];
      if (!patch || typeof patch !== 'object' || patch.class_type) return;
      const node = workflow[id];
      if (!node || typeof node !== 'object') return;
      const inputs = node.inputs || {};
      const groups = {};
      Object.keys(inputs).forEach(function (key) {
        const dot = key.indexOf('.');
        if (dot > 0) groups[key.slice(0, dot)] = true;
      });
      Object.keys(patch).forEach(function (name) {
        if (patch[name] === null || patch[name] === undefined) return;
        const dot = name.indexOf('.');
        const group = dot > 0 ? name.slice(0, dot) : '';
        if (name in inputs || (group && groups[group])) return;
        out.push(id + '.' + name);
      });
    });
    return out;
  }

  /* 同一个节点一次打开页面只提醒一次：之后每次生成都跳过内嵌，不该每次都弹。 */
  function warnOnce(node, targets) {
    if (warned.has(node.id)) return;
    warned.add(node.id);
    const text = '「' + (node.title || node.id) + '」上带的内嵌工作流是换模型之前的旧模板（' +
      targets.slice(0, 2).join('、') + ' 对不上），已改按当前所选模板执行';
    console.warn('[gg-inline-workflow] ' + text);
    try {
      if (window.__h3 && window.__h3.toast) window.__h3.toast(text);
    } catch (err) { /* 提醒失败不影响提交 */ }
  }

  /* 换模板 = 只换工作流。节点上带着的内嵌图是「它当初那个模板」的图，换走时寄存，
     换回来时取回；素材入参（连线、提示词、种子）一个字节都不动。
     next 传空串表示「回到默认执行端」（节点上没有具体模板）。
     返回 true 表示节点上的内嵌图确实动过（调用方据此落盘）。 */
  function rebind(node, next) {
    if (!node || typeof node !== 'object') return false;
    const to = String(next || '');
    let bag = (node.workflowInlineByWorkflow && typeof node.workflowInlineByWorkflow === 'object')
      ? node.workflowInlineByWorkflow : null;
    let moved = false;
    if (isWorkflowObject(node.workflowInline)) {
      const from = String(node.workflow || '');
      if (from === to) return false;                 // 没换模板，图还是这张
      bag = bag || {};
      bag[from] = node.workflowInline;
      delete node.workflowInline;
      moved = true;
    }
    if (bag && isWorkflowObject(bag[to])) {
      node.workflowInline = bag[to];
      delete bag[to];
      moved = true;
    }
    if (bag) {
      if (Object.keys(bag).length) node.workflowInlineByWorkflow = bag;
      else delete node.workflowInlineByWorkflow;
    }
    return moved;
  }
  api.rebind = rebind;

  /* 只改这一种请求，别的一律原样放过 */
  function maybeRewrite(input, init) {
    if (api.off) return null;
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url || url.indexOf(API) < 0) return null;
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'POST') return null;
    const raw = init && init.body;
    if (typeof raw !== 'string') return null;

    let body;
    try {
      body = JSON.parse(raw);
    } catch (err) {
      return null;
    }
    if (!body || typeof body !== 'object') return null;

    const nodeId = ((body.snapshot || {}).node_id) || '';
    const node = nodeId ? nodeById(nodeId) : null;
    if (!node || !isWorkflowObject(node.workflowInline)) return null;
    if (typeof body.workflow_json !== 'string') return null;   // 已经是 inline，别重复处理

    const stale = staleTargets(body.params, node.workflowInline);
    if (stale.length) {
      api.staleSkipped += 1;
      api.lastStale = { node: nodeId, targets: stale.slice(0, 8) };
      warnOnce(node, stale);
      return null;
    }
    body.workflow_json = node.workflowInline;
    alignParams(body.params, node.workflowInline);
    api.hits += 1;
    api.lastNode = nodeId;
    console.info('[gg-inline-workflow] 用节点内嵌工作流提交：' + nodeId +
                 '（' + Object.keys(node.workflowInline).length + ' 个节点）');
    return JSON.stringify(body);
  }

  const original = window.fetch;
  if (typeof original !== 'function') return;

  /* 目录里没有这份模板、服务端按【图自己的连线】组装入参时（inline_compose），
     宽高/清晰度是图里写死的、素材槽可能没拿到素材。这些不提示，用户会以为菜单里
     选的比例生效了。只看响应、不改请求。 */
  const COMPOSE = '/api/canvas/resources/compose';

  function composeNodeId(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url || url.indexOf(COMPOSE) < 0) return '';
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'POST' || typeof (init && init.body) !== 'string') return '';
    let body;
    try {
      body = JSON.parse(init.body);
    } catch (err) {
      return '';
    }
    const node = (body && body.node) || {};
    return String((body && body.node_id) || node.id || '');
  }

  function noteCompose(nodeId, text) {
    if (!nodeId || warned.has('compose:' + nodeId)) return;
    warned.add('compose:' + nodeId);
    api.inlineNotes += 1;
    console.info('[gg-inline-workflow] ' + text);
    try {
      if (window.__h3 && window.__h3.toast) window.__h3.toast(text);
    } catch (err) { /* 提醒失败不影响提交 */ }
  }

  function reportCompose(nodeId, res) {
    if (!nodeId || !res || !res.ok || typeof res.clone !== 'function') return;
    let copy;
    try {
      copy = res.clone();
    } catch (err) {
      return;
    }
    copy.json().then(function (data) {
      if (!data || !data.inline) return;
      const bits = [];
      if (data.baked && data.baked.length) bits.push('比例／清晰度按图里写死的值出片');
      if (data.unfilled && data.unfilled.length) bits.push('有素材槽没给素材，仍用图里自带的那份');
      if (bits.length) noteCompose(nodeId, '这份模板带在节点上（目录里没有）：' + bits.join('；'));
    }).catch(function () { /* 不是 JSON 就跳过 */ });
  }

  window.fetch = function patchedFetch(input, init) {
    const rewritten = maybeRewrite(input, init);
    if (rewritten == null) {
      const watch = composeNodeId(input, init);
      const res = original.apply(this, arguments);
      if (!watch || !res || typeof res.then !== 'function') return res;
      return res.then(function (out) { reportCompose(watch, out); return out; });
    }
    const options = Object.assign({}, init, { body: rewritten });
    return original.call(this, input, options);
  };
})();
