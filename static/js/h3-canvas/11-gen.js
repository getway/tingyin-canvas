/* ------------------------------- 生成链路 -------------------------------- */
async function runCurrent() {
  const n = nodeById(state.panelId);
  if (!n) return;
  /* 长视频节点：交给 canvas-longform.js（服务端 job 编排），不走本地逐段链 */
  if (n.type === 'longform') {
    if (window.__longform && window.__longform.run) return window.__longform.run(n);
    return toast('长视频组件未加载', true);
  }
  if (isVoiceGen(n)) return runVoice(n);
  if (cardKind(n) === 'video') return runVideo(n);
  if (cardKind(n) === 'text') return;
  return runImage(n);
}

/* 失败留痕（2026-12-13 用户：「节点上也要体现上一次报错」）：
 * runImage / runVideo / runVoice 三条链的 catch 只 toast 一句，三秒就没了，
 * 节点上什么都没留 —— 用户看到的就是「点了没反应」。这里统一做两件事：
 *   ① n.runError = 原因 → 面板 panelError 与 dock 的 .nd-error 行照常显示
 *     （这两处本来就渲染 runError，只是「提交前就 return 的拦截」没写它）；
 *   ② __cgp.error 把失败钉在卡上（已有产物 = 右上角角标；空卡 = 红条），
 *     与 canvas-model-menu watchPoll、__mt.markFailed 同一个落点。
 * 调用方负责先写 n.runError 再喊这个，还是直接把这个当唯一出口都行。 */
function markRunFailed(n, message, opts) {
  const msg = String(message == null ? '' : message).replace(/\s+/g, ' ').trim() || '生成失败';
  if (n) n.runError = msg;
  const cgp = window.__cgp;
  if (n && cgp && typeof cgp.error === 'function') {
    try { cgp.error(n.id, msg, { badge: !!(opts && opts.badge) }); } catch (e) { /* 装饰层出错不影响主流程 */ }
  }
}

/* 成功要收掉上一轮的失败角标/红条：__cgp.finish（= fail 同名入口）就是干这个的。
 * applyImageResult / applyVideoResult / 语音成功路径各喊一声，不留过期红标。 */
function clearRunFailed(n) {
  const cgp = window.__cgp;
  if (n && cgp && typeof cgp.clearError === 'function') {
    try { cgp.clearError(n.id); } catch (e) { /* 同上 */ }
  }
}

function setRunning(id, on) {
  /* 定时器按节点分：一个 setRunning._t 会让「第二个任务开始」把第一个的秒表掐掉，
     角标停在「生成中 0s」像卡死（放大与生成可能同时在跑，2026-12-08）。 */
  const timers = setRunning._t || (setRunning._t = {});
  if (on) state.running[id] = { startedAt: Date.now() };
  else delete state.running[id];
  renderNodes();
  const rb = $('#runBtn');
  if (rb) rb.classList.toggle('busy', !!on);
  paintPanelRun(id);
  clearInterval(timers[id]);
  delete timers[id];
  if (!on) return;
  timers[id] = setInterval(() => {
    if (!state.running[id]) { clearInterval(timers[id]); delete timers[id]; return; }
    updateRunBadge(id);
    paintPanelRun(id);
  }, 1000);
}

function fmtClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/* 节点上的角标文案：排队 / 执行中 */
function runStatusText(id) {
  const r = state.running[id];
  if (!r) return '';
  const p = r.progress;
  /* 第三方（外部 API / 云端）没有本机队列：同一句「排队中」会让用户去查
     ComfyUI 队列，那里根本没有这条任务。这里分开说。 */
  if (p && p.remote) {
    if (p.state === 'queued') return '等第三方受理';
    return `第三方生成中 ${Math.round(((p.elapsed > 0) ? p.elapsed : (Date.now() - r.startedAt) / 1000))}s`;
  }
  if (p && p.state === 'queued') {
    return p.queue_position > 0 ? `排队第 ${p.queue_position} 位` : '排队中';
  }
  const secs = (p && p.elapsed > 0) ? p.elapsed : (Date.now() - r.startedAt) / 1000;
  return `生成中 ${Math.round(secs)}s`;
}
function updateRunBadge(id) {
  const b = document.querySelector(`#n_${CSS.escape(id)} .h3-badge-run span`);
  if (b) b.textContent = runStatusText(id);
}

/* 面板里的生成进度：以 ComfyUI 队列的真实状态与执行耗时为数据源 */
function paintPanelRun(id) {
  const row = $('#panelRun');
  if (!row) return;
  const r = state.running[id];
  if (!r || state.panelId !== id) { row.hidden = true; return; }
  const n = nodeById(id);
  const seg = n ? segOf(n, false) : null;
  const est = Number(seg && seg.lastRunSecs || 0);
  const p = r.progress || null;
  const wall = (Date.now() - r.startedAt) / 1000;

  let width = '32%';
  let text = `已提交 · ${fmtClock(wall)}`;

  if (p && p.remote) {
    /* 第三方渠道：没有百分比也没有队列位，能给的只有「等了多久」。
       超过 3 分钟就把「慢」说出来，否则用户会把「对方在跑」当成「这边卡死」。 */
    width = '40%';
    text = (p.state === 'queued')
      ? '已提交，等第三方受理 · ' + fmtClock(wall)
      : ((p.text || (p.remote_label || '第三方') + '生成中') +
         (p.elapsed > 0 ? ' · 已等待 ' + fmtClock(p.elapsed) : ''));
    if (p.remote === 'external' && wall > 180 && text.indexOf('缓慢') < 0) {
      text += ' · 外部服务响应缓慢，仍在等待';
    }
  } else if (p && p.state === 'queued') {
    width = '6%';
    text = p.queue_position > 0 ? `排队中 · 前面还有 ${Math.max(0, p.queue_position - 1)} 个` : '排队中';
    if (p.queue_total > 1) text += ` · 队列 ${p.queue_total}`;
  } else if (p && p.state === 'running') {
    const used = Number(p.elapsed) || 0;
    width = est > 0 ? Math.min(98, (used / est) * 100) + '%' : '48%';
    text = est > 0 ? `${fmtClock(used)} / 上次 ${fmtClock(est)}` : `已执行 ${fmtClock(used)}`;
    if (p.queue_total > 1) text += ` · 队列 ${p.queue_total}`;
  } else if (p && p.state === 'finished') {
    width = '100%';
    text = '已完成';
  } else if (p && p.offline) {
    text = `已提交 · ${fmtClock(wall)}（ComfyUI 无响应）`;
  }

  row.hidden = false;
  $('#runTrack').style.width = width;
  const label = $('#runText');
  label.textContent = text;
  label.title = p && p.prompt_id ? `ComfyUI prompt: ${p.prompt_id}` : '';
}

async function waitTask(taskId, onProgress) {
  /* 服务重启 / 网络抖动时不要立刻判失败：任务还在 ComfyUI 队列里跑，后端下次被
     问到时会把结果补收尾（tasks.get 有这条逻辑）。连续 60 秒都连不上才放弃——
     否则用户看到的是「生成失败」，其实成片已经出来了。 */
  let offline = 0;
  for (let i = 0; i < 4000; i++) {
    let r;
    try {
      r = await jsonFetch('/api/canvas-comfy-tasks/' + encodeURIComponent(taskId));
      offline = 0;
    } catch (err) {
      if (++offline > 60) throw err;
      await sleep(1000);
      continue;
    }
    // progress 来自 ComfyUI 队列：排队位置 / 是否在执行 / 真实执行耗时
    if (typeof onProgress === 'function') {
      try { onProgress(r.progress || null, r); } catch (e) { }
    }
    if (r.status === 'succeeded') return r.result || {};
    if (r.status === 'failed') throw new Error(r.error || '生成失败');
    await sleep(1000);
  }
  throw new Error('生成超时');
}

function pickOutputs(result, kind) {
  const items = Array.isArray(result.items) ? result.items : [];
  const fromItems = items.filter(it => (it.kind || guessKind(it.url)) === kind).map(it => it.url).filter(Boolean);
  if (fromItems.length) return fromItems;
  const direct = kind === 'video' ? result.videos : kind === 'audio' ? result.audios : result.images;
  return Array.isArray(direct) ? direct.filter(Boolean) : [];
}

function audioDurationOf(url) {
  return new Promise(resolve => {
    if (!url) return resolve(0);
    const a = new Audio();
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(Number(a.duration) || 0);
    a.onerror = () => finish(0);
    setTimeout(() => finish(0), 8000);
    a.src = url;
  });
}

/* 音色工具的名字：面板胶囊、运行日志、历史条目都从这里取一份，
 * 不在各处写死某个具体模型的型号（换工具时整片文案要跟着变）。 */
function voiceToolName() {
  return VOICE_TOOL.short || VOICE_TOOL.label || '音色克隆';
}

/* 语音结果落节点：当前版本 + 历史列表 + 运行日志（首次生成与刷新恢复共用） */
function applyVoiceResult(n, result, started, seed, prompt, refUrl) {
  const outs = pickOutputs(result, 'audio');
  if (!outs.length) throw new Error('工作流没有返回音频');
  const url = outs[0];
  const runMs = Math.max(0, Date.now() - (started || Date.now()));
  const secs = Math.round(runMs / 1000);
  const ref = refUrl || (upstreamMedia(n.id).audios[0] || {}).url || '';
  n.images = [{ url, kind: 'audio', name: `音色克隆 · ${secs}s` }];
  n.history = Array.isArray(n.history) ? n.history : [];
  n.history.push({
    url, prompt: prompt || '', seed, ts: Date.now(),
    name: `语音 v${n.history.length + 1}`,
    model: voiceToolName(), ref, runMs
  });
  n.runStatus = 'succeeded';
  n.lastRunSecs = secs;

  if (!Array.isArray(state.canvas.logs)) state.canvas.logs = [];
  state.canvas.logs.unshift({
    status: 'success', createdAt: Date.now(), prompt: prompt || '',
    model: voiceToolName(), seed, outputs: [url],
    refs: ref ? [ref] : [], runMs,
    nodeType: 'voice', unit: nodeTitle(n)
  });
  state.canvas.logs = state.canvas.logs.slice(0, 500);
  return { url, secs };
}

async function runVoice(n) {
  if (state.running[n.id]) return toast('这条语音正在生成中');
  const prompt = String(promptOf(n) || '').trim();
  if (!prompt) return toast('先写要念的台词', true);
  const up = upstreamMedia(n.id);
  const ref = up.audios[0];
  if (!ref) {
    markRunFailed(n, '先把一条参考音色（3-15 秒）连到这个节点');
    return toast('先把一条参考音色（3-15 秒）连到这个节点', true);
  }

  n.runError = '';
  n.runStatus = 'running';
  setRunning(n.id, true);
  const startedAt = Date.now();
  try {
    const comfyName = await uploadToComfy(ref.url, n);
    const dur = await audioDurationOf(ref.url);
    const end = dur > 0.5 ? fmtClock(Math.min(6, Math.max(1, Math.round(dur)))) : '0:06';
    // seed 上限跟着工具走（音色克隆是 int32，超了 ComfyUI 直接 400）
    const seed = Math.floor(Math.random() * (VOICE_SEED_MAX || 2147483647));
    /* 节点号与固定参数都在目录的 request 里（1.audio / 2.end_time / 4.seed …），
       前端只递「参考音色的文件名 + 要念的台词 + 种子 + 裁剪终点」。
       裁剪长度用契约声明的参数名递（c_ref_seconds → 2.end_time）；
       不递裸 end_time，那个名字没有落点，算出来也会被静默丢掉。 */
    const plan = await jsonFetch('/api/canvas/resources/compose', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        class: 'audio', tool: n.workflow || VOICE_TPL, node: n,
        /* ref_convert：H3 转换开关（工具栏）。开着服务端把 {{Mixed 1}} 写成 <Picture 1>，关着原文不动。
           值这里先自己改一遍：服务端不认节点上的来源素材表，{{Mixed 5}} 指向音频时
           它只会写成 <Picture 5>（见 promptForEngine 的口径），落进工作流的就错了。 */
        ref_convert: refConvertOn(),
        values: { source: comfyName, c_ref_seconds: end, prompt: promptForEngine(prompt, n), seed }
      })
    });
    const res = plan || {};
    if (res.missing && res.missing.length) {
      throw new Error('缺少参数：' + res.missing.join('、'));
    }
    if (!res.body) throw new Error('没有组装出请求（工具声明可能不完整）');
    const body = res.body;
    body.client_id = CLIENT_ID;
    body.prompt = promptForEngine(prompt, n);
    /* 语义名回执：补丁层改写请求时优先用它，不按节点号猜（口径同 buildImageBody） */
    body.filled = res.filled || {};
    /* 与视频/图片同口径：带节点号，补丁层才能把这条请求换成接入的音频模型 */
    body.snapshot = { canvas_id: CANVAS_ID, node_id: n.id, label: nodeTitle(n), seed };
    body.channel_id = channelOf(n);
    const task = await jsonFetch('/api/canvas-comfy-tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    addPending(n.id, task.task_id, { prompt, seed });
    const result = await waitTask(task.task_id, p => {
      const st = state.running[n.id];
      if (st) { st.progress = p; paintPanelRun(n.id); updateRunBadge(n.id); }
    });
    const { secs } = applyVoiceResult(n, result, startedAt, seed, prompt, ref.url);
    clearRunFailed(n);   // 成了就收掉上一轮的失败角标/红条
    toast(`语音生成完成 · ${secs}s`);
  } catch (err) {
    n.runStatus = 'failed';
    markRunFailed(n, err.message);
    toast('语音生成失败：' + err.message, true);
  } finally {
    clearPending(n.id);
    setRunning(n.id, false);
    render(); scheduleSave();
    if (state.panelId === n.id) renderPanel();
  }
}

async function runVideo(n) {
  if (state.running[n.id]) return toast('这一段正在生成中');
  const seg = segOf(n, true);
  const prompt = String(seg.prompt || '').trim();
  if (!prompt) return toast('提示词是空的，先写这一镜要发生什么', true);

  const up = upstreamMedia(n.id);
  const over = overRefLimit(up);
  if (over.length) {
    markRunFailed(n, `参考素材超出 H3 上限：${over.join('，')}`);
    return toast(`参考素材超出 H3 上限：${over.join('，')}`, true);
  }
  // 删过参考之后提示词里可能留着 <Picture 99> 这类悬空编号，先拦住别白跑一次
  const refIssue = h3RefIssue(n, prompt);
  if (refIssue && refIssue.hard) {
    const el = $('#promptBox');
    if (el) { el.focus(); el.classList.add('h3-flash'); setTimeout(() => el.classList.remove('h3-flash'), 900); }
    markRunFailed(n, `提示词里的 ${refIssue.text}，改完再跑`);
    return toast(`提示词里的 ${refIssue.text}，改完再跑`, true);
  }

  const wf = n.workflow || VIDEO_TPL;
  const aspect = ASPECT_LABEL[aspectOf(n)] || ASPECT_LABEL[ASPECTS[0]] || '';
  const bounds = Array.isArray(DURATION_UI.clamp) ? DURATION_UI.clamp : [1, 60];
  const duration = clamp(Number(seg.duration || n.duration || DURATION_UI.default || 5), bounds[0], bounds[1]);
  const megapixels = Number(seg.megapixels || n.megapixels || MP_DEFAULT) || MP_DEFAULT;

  n.runError = '';
  setRunning(n.id, true);
  const started = Date.now();
  try {
    const seed = Math.floor(Math.random() * (VIDEO_SEED_MAX || 4294967295));
    /* 参考素材先传进 ComfyUI 换成文件名，再交给服务端按目录声明组装：
     * 哪张图进 136 的哪个槽、第一条音频是不是当 drive_audio、拆帧节点用几号，
     * 全在 gen_catalog 的 request 里。这里不再出现 136 / 9000 / 9040 这些节点号。 */
    const refs = { images: [], videos: [], audios: [] };
    for (const item of up.images) refs.images.push(await uploadToComfy(item.url, n));
    for (const item of up.videos) refs.videos.push(await uploadToComfy(item.url, n));
    for (const item of up.audios) refs.audios.push(await uploadToComfy(item.url, n));
    const plan = await jsonFetch('/api/canvas/resources/compose', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        class: 'video', tool: wf, node: n,
        ref_convert: refConvertOn(),
        values: {
          prompt: promptForEngine(withStyle(n, prompt), n),
          aspect_ratio: aspect, duration, megapixels, seed
        }, refs
      })
    });
    const res = plan || {};
    if (res.missing && res.missing.length) {
      throw new Error(`这个模板缺少参数：${res.missing.join('、')}`);
    }
    if (!res.body) throw new Error('没有组装出请求（工具声明可能不完整）');
    const body = res.body;
    body.client_id = CLIENT_ID;
    body.prompt = promptForEngine(prompt, n);
    /* 语义名回执：补丁层改写请求时优先用它，不按节点号猜（口径同 buildImageBody） */
    body.filled = res.filled || {};
    /* 接了外部/自定义模型的节点：把**已上传的 ComfyUI 文件名**原样随 body 带走。
     * 为什么不能只靠 compose 的 params：画布模板的 136 号是 AudioConditioning，
     * 只有 ref_images / drive_audio，没有 ref_audios 槽，补丁层从 params 反推时
     * 只能拿到参考图、拿不到驱动音频 —— 口型会对着模板自带示例音频跑。
     * 只对接入的外部/自定义模型生效（builtin/* 的内置模板一个字都不改）：内置
     * 模板的 drive_audio 是模板里已有的连线，多塞一份文件名反而可能顶掉它。 */
    if (n.customModel && String(n.customModel.id || '').indexOf('builtin/') !== 0) {
      body.refs = refs;
    }
    /* snapshot 字段是给后端落「跑片快照」用的：谁、哪一段、哪一版。后端会连同
     * 最终 workflow 副本与素材指纹一起存下来，之后可以按字节原样重跑。 */
    body.snapshot = {
      canvas_id: CANVAS_ID,
      node_id: n.id,
      segment_id: seg.id,
      label: `${n.id}${n.title ? ' · ' + String(n.title).slice(0, 40) : ''}`,
      seed
    };
    /* 静音出片（显式开关）：节点开了 muteAudio 就补顶层字段，由后端在组图收尾
     * 摘掉输出节点的 audio 可选输入，出纯画面（画面与不静音完全一致）。 */
    if (n.muteAudio) body.mute_audio = true;
    /* 执行渠道：节点上选了就钉这台（后端展开成 exec_targets），没选跟随全局。
     * 画布旧契约没有 model_id，不带这个字段后端就只能按「执行池随便挑」跑。 */
    body.channel_id = channelOf(n);
    const task = await jsonFetch('/api/canvas-comfy-tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    addPending(n.id, task.task_id, { prompt, seed });
    const result = await waitTask(task.task_id, p => {
      const st = state.running[n.id];
      if (!st) return;
      st.progress = p;
      paintPanelRun(n.id);
      updateRunBadge(n.id);
    });
    applyVideoResult(n, result, started, seed, prompt);
    clearRunFailed(n);   // 成了就收掉上一轮的失败角标/红条
  } catch (err) {
    n.runStatus = 'failed';
    /* 失败留痕：卡上有产物（前一段/前一轮）→ 角标；空卡 → 红条 */
    const segNow = segOf(n, false);
    const hasPrev = !!(segNow && (segNow.results.length || segNow.result));
    markRunFailed(n, err.message, { badge: hasPrev });
    toast('生成失败：' + err.message, true);
  } finally {
    clearPending(n.id);
    setRunning(n.id, false);
    render();
    // 出片结果立刻落盘，不等防抖计时器
    state.dirty = true;
    saveNow();
  }
}

/* 任务记录：刷新/关闭页面后还能把已完成的结果接回来 */
function pendingKey() { return 'h3.pending.' + (CANVAS_ID || 'none'); }
function loadPending() {
  try { return JSON.parse(localStorage.getItem(pendingKey()) || '{}'); } catch (e) { return {}; }
}
function addPending(nodeId, taskId, meta) {
  const p = loadPending();
  // 记下提交时的提示词/种子：刷新后接回结果时也能把这一版的提示词写进历史
  const row = {
    taskId, startedAt: Date.now(),
    prompt: (meta && typeof meta.prompt === 'string') ? meta.prompt : '',
    seed: meta && Number.isFinite(meta.seed) ? meta.seed : undefined
  };
  /* 图片任务接回结果还需要提交时的尺寸 / 模型 / 张数：只留提示词和种子，
     新标签页接回来那一版就没有尺寸名、模型名对不上，张数也只能猜。 */
  ['kind', 'dims', 'label', 'key', 'count', 'batch', 'webCount', 'refs'].forEach(k => {
    if (meta && meta[k] !== undefined && meta[k] !== null) row[k] = meta[k];
  });
  p[nodeId] = row;
  try { localStorage.setItem(pendingKey(), JSON.stringify(p)); } catch (e) { }
}
function clearPending(nodeId) {
  const p = loadPending();
  delete p[nodeId];
  try { localStorage.setItem(pendingKey(), JSON.stringify(p)); } catch (e) { }
}

function applyVideoResult(n, result, started, seed, prompt) {
  const seg = segOf(n, true);
  const videos = pickOutputs(result, 'video');
  if (!videos.length) throw new Error('工作流没有返回视频');
  const url = videos[0];
  const prev = Array.isArray(seg.results) ? seg.results.filter(r => r && mediaUrl(r)) : [];
  //旧画布可能只有单条 result：先并进历史，避免第一次出新片时把老版本顶掉
  if (!prev.length && seg.result && mediaUrl(seg.result)) prev.push(seg.result);
  const now = Date.now();
  const next = [];
  videos.forEach((u, i) => {
    const vurl = mediaUrl(u);
    if (!vurl || next.some(r => r.url === vurl) || prev.some(r => mediaUrl(r) === vurl)) return;
    next.push({
      url: vurl, kind: 'video',
      createdAt: now + i,
      duration: Number(seg.duration || n.duration || 0) || 0,
      seed: Number.isFinite(seed) ? seed : (seg.lastSeed ?? seg.seed ?? n.seed ?? ''),
      // 这版出片时用的提示词快照：之后改提示词也不会覆盖历史
      prompt: typeof prompt === 'string' ? prompt : (seg.prompt || '')
    });
  });
  if (Number.isFinite(seed)) seg.lastSeed = seed;
  // 每次出片都进历史，全部保留；同一条视频再次回来（刷新接回）不重复入列
  seg.results = [...next, ...prev];
  /* 出片即切到最新一版（手动采纳过的旧版留在 results 里，还能再采纳）；
     finalPicked 只作「当前这张是手动选的」标记，不再挡住更新。 */
  seg.result = { url, kind: 'video' };
  seg.finalPicked = false;
  n.running = false;
  n.runStatus = 'done';
  n.runError = '';
  const out = downstreamOutput(n.id) || createOutputFor(n);
  out.images = [{
    url: (seg.result && seg.result.url) || url,
    kind: 'video',
    name: `${n.id} · ${seg.duration || n.duration || ''}s`
  }];
  const secs = ((Date.now() - (started || Date.now())) / 1000).toFixed(0);
  seg.lastRunSecs = Number(secs) || 0;   // 下次生成时用来估进度
  toast(`C 段出片完成 · ${secs}s · 共 ${seg.results.length} 个版本 · 已切到最新一版`);
  if (state.panelId === n.id) renderPanel();
}

async function resumePendingTasks() {
  const entries = Object.entries(loadPending());
  for (const [nodeId, info] of entries) {
    const n = nodeById(nodeId);
    if (!n || !info || !info.taskId) { clearPending(nodeId); continue; }
    /* 图片任务也要接：老记录里没有 kind 字段，按节点卡片类型兜底判断。 */
    const isImage = info.kind === 'image'
      || (!isVoiceGen(n) && !isVideoGen(n) && cardKind(n) === 'image');
    setRunning(nodeId, true);
    try {
      const st = await jsonFetch('/api/canvas-comfy-tasks/' + encodeURIComponent(info.taskId));
      if (st.status === 'failed') throw new Error(st.error || '生成失败');
      const result = st.status === 'succeeded' ? (st.result || {}) : await waitTask(info.taskId, p => {
        const cur = state.running[nodeId];
        if (!cur) return;
        cur.progress = p;
        paintPanelRun(nodeId);
        updateRunBadge(nodeId);
      });
      if (isImage) {
        const imgs = pickOutputs(result, 'image');
        if (!imgs.length) throw new Error('没有返回图片');
        const added = applyImageResult(n, imgs, {
          prompt: info.prompt, seed: info.seed, dims: info.dims,
          label: info.label, key: info.key, startedAt: info.startedAt, refs: info.refs
        });
        if (added) toast(`已接回 ${nodeId} 的生成结果 · ${added} 张`);
      } else if (isVoiceGen(n)) {
        applyVoiceResult(n, result, info.startedAt, info.seed, info.prompt);
      } else {
        applyVideoResult(n, result, info.startedAt, info.seed, info.prompt);
      }
    } catch (err) {
      const gone = /不存在|404/.test(err.message || '');
      if (!gone) toast('恢复 ' + nodeId + ' 失败：' + err.message, true);
    } finally {
      clearPending(nodeId);
      setRunning(nodeId, false);
      render();
      scheduleSave();
    }
  }
}

/* VOSR2 放大任务持久化：刷新后继续显示进度并接回结果 */
function vosr2PendingKey() { return 'h3.vosr2.' + (CANVAS_ID || 'none'); }
function loadVosr2Pending() {
  try {
    const list = JSON.parse(localStorage.getItem(vosr2PendingKey()) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}
function saveVosr2Pending(list) {
  try { localStorage.setItem(vosr2PendingKey(), JSON.stringify(list)); } catch (e) { }
}
function addVosr2Pending(info) {
  const list = loadVosr2Pending().filter(x => x.taskId !== info.taskId);
  list.push(info);
  saveVosr2Pending(list);
}
function clearVosr2Pending(taskId) {
  saveVosr2Pending(loadVosr2Pending().filter(x => x.taskId !== taskId));
}

/* 放大占位卡：点下放大那一刻就落一张空卡（标题「放大 ×2」+ 进度角标），
   别等任务跑完才建节点 —— 上传底图 + 组装 + 排队要几十秒，画布上什么都不动，
   用户以为没点到、只看到一条线连出去（2026-12-08 用户口径
   「点击放大其实可以立刻生成一个子节点，然后给进度就好」）。
   结果回来由 placeVosr2Result 往这张卡里填图，节点位置因此不会在完成时跳一下。 */
function addUpscalePlaceholder(n, factor, isVideo) {
  const out = {
    id: uid(isVideo ? 'vid' : 'img'),
    type: 'image',
    x: Number(n.x || 0) + (Number(n.w) || 430) + 60,
    y: Number(n.y || 0),
    w: isVideo ? 430 : 332,
    h: isVideo ? 242 : 220,
    title: `放大 ×${factor}`,
    images: [],
    name: `VOSR2 ×${factor}`
  };
  state.nodes.push(out);
  state.connections.push({ id: uid('conn'), from: n.id, to: out.id });
  state.selId = out.id;
  return out;
}

/* 失败/取消时把占位卡连同它的连线一起撤掉：画布上不留一张永远空着的「放大 ×2」 */
function dropUpscalePlaceholder(id) {
  if (!id || !nodeById(id)) return;
  setRunning(id, false);
  removeNodeAt(id);
}

/* 任务进度 → 卡片角标 / 面板进度条（与生成链同一份数据源：ComfyUI 队列） */
function runProgressHook(id) {
  return function (p) {
    const cur = state.running[id];
    if (!cur) return;
    cur.progress = p;
    updateRunBadge(id);
    paintPanelRun(id);
  };
}

function placeVosr2Result(n, result, factor, isVideo, outId) {
  const outUrl = pickOutputs(result, isVideo ? 'video' : 'image')[0];
  if (!outUrl) throw new Error('工作流没有返回结果');
  /* 优先填回提交时那张占位卡：节点已经在画布上等着，填图即可。
     outId 缺失（老 pending 记录）才补建一张，兼容刷新前提交的任务。 */
  const out = (outId && nodeById(outId)) || addUpscalePlaceholder(n, factor, isVideo);
  out.images = [{ url: outUrl, kind: isVideo ? 'video' : 'image', name: `VOSR2 ×${factor}` }];
  out.name = `VOSR2 ×${factor}`;
  delete out.title;                    // 占位期的「放大 ×2」撤掉，标题回落到素材名
  state.selId = out.id;
  return out;
}

async function resumeVosr2Pending() {
  const list = loadVosr2Pending();
  for (const info of list) {
    const n = nodeById(info.nodeId);
    if (!n) { clearVosr2Pending(info.taskId); continue; }
    const isVideo = info.kind === 'video';
    const outId = info.outId && nodeById(info.outId) ? info.outId : '';
    if (isVideoGen(n)) setRunning(n.id, true);
    if (outId) setRunning(outId, true);
    try {
      const st = await jsonFetch('/api/canvas-comfy-tasks/' + encodeURIComponent(info.taskId));
      if (st.status === 'failed') throw new Error(st.error || '放大失败');
      const result = st.status === 'succeeded' ? (st.result || {}) : await waitTask(info.taskId, runProgressHook(outId));
      placeVosr2Result(n, result, info.scale, isVideo, outId);
      toast(`放大完成（×${info.scale}）`);
    } catch (err) {
      const gone = /不存在|404/.test(err.message || '');
      if (!gone) toast('恢复放大任务失败：' + err.message, true);
      dropUpscalePlaceholder(outId);
    } finally {
      clearVosr2Pending(info.taskId);
      if (isVideoGen(n)) setRunning(n.id, false);
      if (outId) setRunning(outId, false);
      render();
      scheduleSave();
    }
  }
}

function createOutputFor(gen) {
  const o = {
    id: uid('out'), type: 'output',
    x: Number(gen.x || 0) + 470, y: Number(gen.y || 0),
    w: 430, h: 266, images: [], _pending: []
  };
  state.nodes.push(o);
  state.connections.push({ id: uid('conn'), from: gen.id, to: o.id });
  return o;
}

/* 一次生成的请求体：优先按目录声明组装（/api/canvas/resources/compose），
 * 目录拉不到的离线场景走内置工作流的老分支。
 *
 * 为什么要走服务端：参数落在工作流哪个节点哪个输入，是「这个工具」的属性，
 * 不是画布的属性。以前 4 个 if/else 写在这里，目录里的新工具前端根本不认；
 * 现在前端只递 prompt / 尺寸 / 种子 / 底图，落点由 app/gen_catalog.py 的
 * request 声明决定，服务端组装不出来就如实报 missing，不会静默丢参数。
 */
async function buildImageBody(n, model, ctx) {
  const { prompt, seed, d, editSource, count, refPics } = ctx;
  if (model.fromCatalog) {
    /* 组装用哪个工具，必须和「实际会执行的那个」一致：节点上接了内置/本地导入的
       模型（customModel）时，执行链是补丁层按 customModel 重写的，参数落点也只能
       按它的声明算。旧数据里 imageModel 可能还停在上一套模板（qwen），照它组装会
       把提示词写到 500.value，补丁层按 MOSS 的契约（6.text）翻译时整批丢参数，
       最后跑的是模板默认值（2026-11-22 实测：一个时尚美女 → 老汉、16:9 2K → 1024²）。 */
    const cmId = String((n && n.customModel && n.customModel.id) || '');
    const local = /^(builtin|imported|local)\//.test(cmId);
    const toolId = local ? cmId : (model.catalogId || model.key);
    // 张数是画布的标准量（1/2/4），契约落到哪一号 latent 由服务端决定。
    // 没声明 batch_size 的工具会忽略这个值，行为与改造前完全一致。
    /* 提示词先过提交入口：{{Mixed N}} 指向音频/视频时，服务端只会写成 <Picture N> */
    const values = { prompt: promptForEngine(prompt, n), seed, width: d.w, height: d.h,
                     batch_size: clamp(Number(count || 1), 1, 4) };
    /* 上游素材全部走 refs 通道，第几张落哪个槽由契约的 request.refs 声明
       （和视频 runVideo 同一条路，那边从一开始就是全送）。以前这里只送
       values.source 一张，模板里另外几个图片槽（431/447）就永远留着模板自带
       样图：用户明明连了脸源图，提示词里的 <image2> 指的却是一张样图，
       「人物替换怎么都不生效」（2026-11-29 实测）。这里不认模型名、不数张数：
       模板声明几个槽就铺几个，只连一张时剩下的槽连同加载链一起摘掉。 */
    const pics = Array.isArray(refPics) ? refPics.filter(Boolean) : [];
    let refs = null;
    if (pics.length) {
      refs = { images: await Promise.all(pics.map(url => uploadToComfy(url, n))) };
    } else if (needsSourceOf(model)) {
      // 没有上游素材：节点自己上传过 / 有最终版的，仍按底图送（单图编辑的老路径）
      if (!editSource) throw new Error(`${model.label} 需要一张底图（先连线或上传）`);
      values.source = await uploadToComfy(editSource, n);
    }
    const compose = { class: 'image', tool: toolId, node: n,
                      ref_convert: refConvertOn(), values };
    if (refs) compose.refs = refs;
    const out = await jsonFetch('/api/canvas/resources/compose', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(compose)
    });
    const res = out || {};
    if (res.missing && res.missing.length) {
      throw new Error(`${model.label} 缺少参数：${res.missing.join('、')}`);
    }
    if (!res.body) throw new Error(`${model.label} 没有组装出请求（工具声明可能不完整）`);
    res.body.client_id = CLIENT_ID;
    /* 把「语义名 → 真正填进去的值」随 body 带走（filled 是服务端组装时的回执）。
     * 补丁层（接了「接入模型」时把请求改写成 /api/gen/tasks）以前只能按节点号
     * 猜提示词/尺寸，猜不到就整批丢参数——MOSS 的提示词在 6.text、尺寸在 8，
     * 不在它的名单里，结果「一个时尚美女」跑成了模板默认的老汉、16:9 2K 跑成
     * 1024×1024（2026-11-22 实测）。有 filled 就不再猜节点号。 */
    res.body.filled = res.filled || {};
    /* 执行渠道：与视频/语音同口径（节点没选 = 跟随全局默认渠道） */
    res.body.channel_id = channelOf(n);
    return res.body;
  }
  throw new Error('生成目录不可用：拉不到图片工具清单，先在服务端 /api/canvas/resources/tools 看错误');
}

/* 画面风格：只影响「发出去的那一段」，不改提示词框里的正文。
   组件没加载（测试页、老页面）就原样返回，行为与之前一个字节都不差。 */
function withStyle(n, text) {
  try {
    return window.__styleKit ? window.__styleKit.wrap(n, text) : text;
  } catch (e) {
    return text;
  }
}

/* 一次出图结果落进节点：版本池、图片历史、最终版、操作日志、尺寸指针。
   runImage 与「新标签页接回」共用。接回时手上没有当次的 model 对象（目录可能
   已经换过），所以尺寸 / 模型名都优先用提交时记下的那一份。 */
function applyImageResult(n, imgs, meta) {
  const m = meta || {};
  const prompt = String(m.prompt || '');
  const model = imageModelOf(n) || {};
  const label = String(m.label || (model.missing ? '' : model.label) || '');
  const key = String(m.key || model.key || '');
  const d = (m.dims && m.dims.w) ? m.dims : imgDims(aspectOf(n), imgLongOf(n));
  const seeds = (Array.isArray(m.seeds) && m.seeds.length) ? m.seeds : [m.seed];
  const startedAt = Number(m.startedAt) || Date.now();
  const refs = Array.isArray(m.refs) ? m.refs.slice() : (m.source ? [m.source] : []);
  /* 同一条结果可能被两个标签页各接一次（旧标签页还在轮询，新标签页也在接）：
     按 url 去重，否则版本池里会多出一张一模一样的图。 */
  const seen = new Set();
  (Array.isArray(n.images) ? n.images : []).forEach(x => { if (x && x.url) seen.add(x.url); });
  (Array.isArray(n.history) ? n.history : []).forEach(x => { if (x && x.url) seen.add(x.url); });
  const fresh = (imgs || []).filter(u => u && !seen.has(u));
  if (!fresh.length) return 0;

  n.images = Array.isArray(n.images) ? n.images : [];
  n.history = Array.isArray(n.history) ? n.history : [];
  const ts = Date.now();
  const nm = label ? `${label} · ${d.w}×${d.h}` : `${d.w}×${d.h}`;
  fresh.forEach((u, idx) => {
    const seed = seeds[idx] ?? seeds[seeds.length - 1] ?? '';
    // 版本池：旧版一张都不删，新的一版往后追加（卡片显示「最终版」，历史里都在）
    n.images.push({
      url: u, kind: 'image', name: nm, ts, prompt,
      model: label, modelKey: key, seed, origin: 'gen'
    });
    // 图片历史：每次出图都留一份 url + 提示词，便于回看与复用
    n.history.push({ url: u, prompt, model: label, modelKey: key, seed, ts });
  });
  delete n.url;
  /* 出新版本就把最终版改指最新一版：手动采纳过的旧版留在版本池里，随时能再采纳。
     2026-12-10 用户：采纳过某一版之后，后续生成的新版必须自动上卡，不能一直停在旧版。 */
  n.finalUrl = fresh[fresh.length - 1];
  n.finalPicked = false;
  state.imgIndex[n.id] = n.images.length - 1;
  // 同步写画布操作日志，让「操作日志」也能按图 + 提示词 review
  if (!Array.isArray(state.canvas.logs)) state.canvas.logs = [];
  state.canvas.logs.unshift({
    status: 'success',
    createdAt: ts,
    prompt,
    model: label,
    seed: seeds[0] ?? '',
    outputs: fresh.slice(),
    refs,
    runMs: ts - startedAt,
    nodeType: 'image',
    unit: '图片'
  });
  state.canvas.logs = state.canvas.logs.slice(0, 500);
  return fresh.length;
}

async function runImage(n) {
  if (state.running[n.id]) return toast('正在生成中');
  const prompt = promptOf(n).trim();
  if (!prompt) return toast('提示词是空的', true);
  /* 引用了第 N 份素材、节点上却没有第 N 份 —— 发下去只会拿错图或者直接报错。
   * 与视频段同口径拦截；只在「确实接了素材」时拦，避免把故意先写编号的空节点挡住。 */
  const up0 = upstreamMedia(n.id);
  const refIssue0 = h3RefIssue(n, prompt);
  if (refIssue0 && refIssue0.hard && (up0.images.length || up0.videos.length || up0.audios.length)) {
    const el = $('#promptBox');
    if (el) { el.focus(); el.classList.add('h3-flash'); setTimeout(() => el.classList.remove('h3-flash'), 900); }
    markRunFailed(n, `提示词里的 ${refIssue0.text}，改完再跑`);
    return toast(`提示词里的 ${refIssue0.text}，改完再跑`, true);
  }
  let d = imgDims(aspectOf(n), imgLongOf(n));
  /* 声明式模型（豆包这类）的张数由网页决定：它一次固定出 N 张，节点上的
     imgCount 是历史值 —— 照它循环只会把同一个提示词提交 N 次、白烧额度，
     而下面的 imgs.slice(count) 又会把对方多给的张数截掉（2026-12-03 用户：
     「我看豆包出了4张，你怎么就给了一张」）。所以：只提交一次、全部保留。 */
  let count = clamp(Number(n.imgCount || 1), 1, 4);
  let webDecidesCount = false;
  try {
    const decl = window.__cmm && window.__cmm.decl ? window.__cmm.decl(n) : null;
    if (decl && !decl.count) { count = 1; webDecidesCount = true; }
  } catch (e) { /* 补丁没加载时保持原逻辑 */ }
  n.runError = '';
  /* 节点上存的模型 id 目录里没有（下架 / 改过 id / 老画布）时不许换一个跑：
   * 产物会带着错的 modelKey，界面与结果对不上。如实报，让用户自己选一个存在的。 */
  const model = imageModelOf(n);
  if (model.missing) {
    markRunFailed(n, `目录里没有「${model.key}」，换一个模型再跑`);
    toast(n.runError, true);
    return;
  }
  setRunning(n.id, true);
  /* 工作流契约认 batch_size 时，张数一次交给它（真张数、真分辨率一次出齐）；
   * 不认的老模板保持「循环 N 次、每次 1 张」，别因为前端改造反而少出图。 */
  const batchInWorkflow = !!model.batchSupported;
  const runs = batchInWorkflow ? 1 : count;
  const startedAt = Date.now();
  const seeds = [];
  try {
    // 编辑模式需要一张底图：优先上游参考，其次节点自己当前的「最终版」
    let editSource = '';
    /* 上游图片顺序 = 提示词里的 P1..Pn（面板缩略图编号同序），整体交给 refs 通道，
       前端不再截成一张：截断的那一下就是「多图编辑永远只有第一张生效」的根因。 */
    const refPics = up0.images.map(item => item.url);
    if (needsSourceOf(model)) {
      const own = finalImageUrl(n);
      editSource = refPics[0] || own || '';
      if (!editSource) throw new Error(`${model.label} 需要一张底图（先连线或上传）`);
      /* 「保持原图比例」/「清晰度原图」：量底图真实像素，比例取底图宽高比
         （比例选了具体画幅就按那个画幅），长边取底图本身（清晰度选了档位就按档位）。
         仍走 445 latent 那条通道（426 on_true），契约/工作流不动；量不到尺寸
         就回退到 imgDims 的兜底并提示，不让 NaN 传下去。 */
      const arNow = aspectOf(n), longNow = imgLongOf(n);
      if (arNow === '原图' || !longNow) {
        const size = await fetchImageSize(editSource);
        if (size && size.w && size.h) {
          let r = size.w / size.h;
          if (arNow !== '原图') {
            const [rw, rh] = String(arNow).split(':').map(Number);
            if (rw && rh) r = rw / rh;
          }
          const L = longNow > 0 ? longNow : Math.min(Math.max(size.w, size.h), 4096);
          d = fitDims(r, L);
        } else {
          toast('量不到底图尺寸，已按默认尺寸出图', true);
        }
      }
    }
    for (let i = 0; i < runs; i++) {
      // 所有图片模型都走 params 通道（旧的 Z-Image 专用分支已移除）
      /* seed 必须在循环体作用域声明：下面的 body.snapshot 要用它把节点号/种子
       * 带给补丁层（接了「接入模型」时据此改写成 /api/gen/tasks）。此前它写在
       * 内层 `{}` 里，snapshot 引用时抛 ReferenceError「seed is not defined」，
       * 画布上所有图片节点一点生成就失败。 */
      const seed = Math.floor(Math.random() * (VIDEO_SEED_MAX || 4294967295));
      seeds.push(seed);
      const body = await buildImageBody(n, model,
        { prompt: withStyle(n, prompt), seed, d, editSource, refPics,
          count: batchInWorkflow ? count : 1 });
      /* 节点号给补丁层认人：接了「接入模型」就靠它把请求改写成 /api/gen/tasks，
         不接时 snapshot 只是落一份跑片快照，与原行为一致 */
      body.snapshot = {
        canvas_id: CANVAS_ID, node_id: n.id, label: nodeTitle(n), seed
      };
      /* 产物记的是「谁真的跑了」：接了声明式模型（豆包这类）时执行链由补丁层按
         customModel 重写，照节点的 imageModel（可能停在上一套模板 qwen）写名字，
         版本池 / 历史 / 日志里就全变成别的模型（2026-12-03 用户：「模型也不对」）。
         提交前就定下来：待接清单里也要存这一份，新标签页接回时才能写对名字。 */
      const effInfo = (webDecidesCount && window.__cmm && window.__cmm.info)
        ? (window.__cmm.info(n) || null) : null;
      const outLabel = (effInfo && effInfo.label) || model.label;
      const outKey = (effInfo && effInfo.id) || model.key;
      const logRefs = refPics.length ? refPics.slice() : (editSource ? [editSource] : []);
      const task = await jsonFetch('/api/canvas-comfy-tasks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      /* 记进待接清单：新开标签页 / 刷新后靠它显示「生成中」，出图后接回结果。
         以前只有视频和语音记了这条，图片没记 —— 另开一页就什么也看不到，
         任务跑完了那张图也不会自己出现在画布上。 */
      addPending(n.id, task.task_id, {
        prompt, seed, kind: 'image',
        dims: { w: d.w, h: d.h }, label: outLabel, key: outKey, refs: logRefs
      });
      const result = await waitTask(task.task_id);
      let imgs = pickOutputs(result, 'image');
      if (!imgs.length) throw new Error('没有返回图片');
      // 一次批量只收用户要的张数：工作流多挂了并行保存路也不该把版本池撑爆。
      // 张数由网页/第三方决定时（webDecidesCount）不截：它多给几张就收几张。
      if (batchInWorkflow && !webDecidesCount) imgs = imgs.slice(0, count);
      /* 出图就是成品，链路里没有任何「再放大一遍」的步骤（2026-11-29 用户：
         「去掉默认放大开关，一律不自己放大」）。要放大走右键「放大图片…」，
         那是用户当场看着图点的，同一条 builtin/upscale-vosr2-seedvr2。
         历史：2026-11-28 从「文生图默认开」改成「节点显式开」；今天连开关一起撤掉——
         旧画布上残留的 upscale 字段照旧被忽略（不迁移、不改用户数据），
         否则接一张放大过的底图当输入，每轮都再 ×2，编辑端顶到 4096 上限、成片 8192。 */
      applyImageResult(n, imgs, {
        prompt, seeds, dims: d, label: outLabel, key: outKey,
        startedAt, refs: logRefs
      });
    }
    const versN = imageVersions(n).length;
    clearRunFailed(n);   // 成了就收掉上一轮的失败角标/红条
    toast(`${isEditModel(model) ? '图片编辑完成' : '图片生成完成'} · 共 ${versN} 版 · 已切到最新一版`);
  } catch (err) {
    /* 失败留痕（契约 §18.7 同一口径）：卡上已有产物 → 角标；空卡 → 红条。
       toast 只有三秒，节点上的这份才是用户回头能查的记录。 */
    markRunFailed(n, err.message, { badge: !!finalImageUrl(n) });
    toast('生成失败：' + err.message, true);
  } finally {
    clearPending(n.id);
    setRunning(n.id, false);
    render();
    // 面板开着就别让它停在旧内容：新版本要立刻出现在「生成历史」里
    if (state.panelId === n.id) renderPanel();
    scheduleSave();
  }
}

