/* hardcode-audit: ui-form —— 模型供应商预设（ollama/openai…）是连接配置模板；审计跳过，新增模型/模板清单不在此列 */
/* 画布右侧 AI Agent（补丁层 追加组件）
 *
 * 设计约束（AGENTS.md）：
 *   R3  h3.html / h3-canvas.js / h3-canvas.css 一行不改：只往 .h3-top-right 插一个 chip，
 *       侧栏 / 管理弹窗 append 到 body，全部样式在新文件 canvas-agent.css。
 *   R10 原生 ES，无构建链、无 CDN；R6 浏览器不直连模型服务，Key 只在服务端。
 *   画布状态只读 window.__h3.state，写操作只改 state + scheduleSave + __ab.renderBridge，
 *       不复制上游生成逻辑（生成入口复用 #runBtn）。
 *
 * 「自动加载本画布的 agent」：打开画布时 GET /api/agents/state 拿本画布绑定的助手与该画布的会话；
 * 绑定同时双写到画布 settings.agentId，导出画布也带着走。每次发消息自动注入画布上下文。
 * 工具调用是文本块协议；阶段 2 起由服务端（app/agent_protocol.py）从正文里切出来，
 * 前端只认 type=step 事件，本地不再切块（finishStream 保留一层兜底）。
 *
 * 消息模型：一条助手消息是 **blocks 序列**——{kind:'text'} 与
 * {kind:'step', tool, args, status, result, ms} 按发生顺序交错，
 * 所以「先说一句 → 调工具 → 再总结」的时序不会被压成上下两堆。
 * 工具块边流边出卡片，执行结果写回同一张卡，再以结构化 tool_results 回传下一轮。
 * 不要求模型支持 function calling：协议仍是正文里的 ```` ```agent-tool ```` 块。
 *
 * 「默认隐藏」（2026-11-10 用户口径）：打开画布不展开助手栏，也不在右缘挂悬浮 tab——
 * 唯一入口是顶栏的「AI 助手」chip。只有本会话里点开过（state.opened）之后，收起时才
 * 给右缘 tab 方便再展开；刷新后回到全隐藏。开合状态刻意不写 localStorage，
 * 否则上次开着 = 下次开机又弹出来，又变成「默认显示」。
 */
(() => {
  'use strict';

  const API = '/api';
  const CSS_HREF = '/static/css/canvas-agent.css?v=' + (window.__ASSET_V__ || '');
  const UI_KEY = 'libtvs.agent.ui.v1';
  /* 工具轮次：每批最多连跑 MAX_ROUNDS 轮；到顶不再马上停下来问人，先自动再续
     MAX_BATCHES 批（模型一次要读七八个东西是常态，5 轮就断等于逼用户当人肉
     调度器）。整批全失败就不续了 —— 那不是轮次不够，是它卡住了。 */
  const MAX_ROUNDS = 6;
  const MAX_BATCHES = 3;
  /* 画布上下文总预算（字）：buildContext 的截断与界面文案共用这一个常量。
     以前界面写「超过 12k 截断」、实际 slice(0, 3000)，模型每轮只看到三千字
     还被无声截掉尾巴的上下游/模型信息（P0-5）。12k 与界面原口径一致；
     结构信息先占位，提示词正文吃剩下的，超了带「已截断」标记。 */
  const CTX_LIMIT = 12000;
  const CTX_NODE_LIST_MAX = 30;   // 节点 ≤30 直接发 brief 清单，超过让模型 node.list
  const CTX_MULTI_MAX = 30;       // 多选清单最多列这么多，余下报总数

  /* 快捷指令是“交互借形”的最小集：不引入外部聊天库，先解决小白不知道能问什么。 */
  const QUICK_PROMPTS = [
    { title: '体检画布', prompt: '请检查当前画布结构，指出提示词、参考图和连线上最需要修的问题。' },
    { title: '优化选中提示词', prompt: '请把选中节点的提示词优化成分镜式描述，保留人物、动作和镜头主体。' },
    { title: '补一个分镜', prompt: '请根据当前画布内容新建一个视频片段节点，并给出一段可直接使用的提示词。' },
    { title: '梳理节点', prompt: '请列出当前节点和连线，说明哪里可能断链或缺参考。' },
  ];

  const state = {
    canvasId: '', agents: [], tools: {}, agentId: '', model: '', messages: [],
    /* 每个「画布 × 助手」记住自己上次选的模型：换模型不该把会话打回默认，
       刷新一次又变回第一个模型——用户会以为刚才那段对话被重置了。 */
    models: {},
    open: false, opened: false, ctxOn: true, autoRun: true, width: 420,
    turnModifyCount: 0,   // 本轮（用户一句话）累计已声明的修改影响节点数，防拆批绕过批量授权
    /* 画面：把当前视口里的卡片拼成一张图随消息发出去。
       默认关 —— 它不是免费的（每轮多一张图的 token），而且会为「看画面」把模型
       切到视觉模型上。用户点了才发，是对「这一轮要谈画面」的显式声明。 */
    shotOn: false,
    /* 贴边吸附默认关：用户口径是「拖到哪停哪」。喜欢对齐的人自己在副标题栏打开。 */
    snap: false,
    /* 形态默认「贴右停靠」：助手是工作区的一部分，飘在画布上会盖住内容。
       要自由窗口的人点标题栏那个 ⇥ 切过去；切过一次就记住。 */
    edge: true,
    /* 窗口化：rect = 自由位置与大小（视口坐标），null 表示「还没挪过」，
       按老样子贴右侧。ball = 已经缩成球；ballPos = 球停在哪；unread = 球上红点。 */
    rect: null, ball: false, ballPos: null, unread: 0,
    /* 任务台：把「画布右侧小面板」放大成「左栏会话 + 主区对话」的工作区。
       左栏按画布分组（画布 ≈ 项目），和常见桌面助手按项目分组是同一套信息结构。 */
    desk: false, threads: [], threadId: '', groups: [], railBusy: false,
    mention: { open: false, kind: 'node', query: '', index: 0, start: 0 },
    /* 已装技能包（null = 还没拉过）：`/` 菜单的「技能」那一段从这来。
       只做候选，正文不进上下文——选中只是把 pack + path 附在这一轮，读不读、
       读多少由助手自己 skill.read 决定。 */
    packs: null,
    busy: false, controller: null, runningMsg: null, aborted: false,
    /* 输入区草稿：@ 点名的节点（带 id）与已上传的附件，发消息时一起交给后端 */
    refs: [], attachments: [], uploading: false,
    configOpen: false, draft: null, selectedId: '', clearKey: false,
    /* 「设置 → 模型接入」的目录快照：只在打开配置弹窗时拉一次。
       助手可以关联其中一条连接，地址 / Key / 模型都从那边读。 */
    catalog: { providers: [], models: [] },
    /* 厂商卡：来自服务端（/api/agents/vendors），页面不写厂商地址、也不写站名。 */
    vendors: null,
    hops: 0, deadTools: {}, error: '',
  };

  /* 面板宽度（变大变小）：默认 380，窄 380 / 宽 560 两档；拖动左缘可自由调 */
  const NARROW_W = 420;
  const WIDE_W = 640;
  const MIN_W = 320;
  const MAX_W = 760;
  const MIN_H = 240;
  const EDGE = 10;      // 贴边时留的呼吸位
  const SNAP = 20;      // 松手时离边多近算「吸附」
  const BALL = 54;      // 球的直径：和 CSS 里的 .ag-ball 必须一致

  function clampWidth(width) {
    const vw = Math.max(320, window.innerWidth);
    if (vw <= 720) return vw;
    /* 0.62：长回答在 380px 里要来回横向滚才读得完一行，太窄是这个面板最劝退的地方 */
    const hardMax = Math.min(MAX_W, Math.max(MIN_W, Math.round(vw * 0.62)));
    const value = Number(width) || Math.min(NARROW_W, hardMax);
    return Math.round(Math.min(Math.max(value, MIN_W), hardMax));
  }

  const el = {};

  /* ------------------------------ 小工具 ------------------------------ */

  function esc(text) { return window.TingyinDOM.esc(text); }

  /* UUIDv4：agent 一帧里可能连造十几条节点/连线，旧的「时间戳 + 5 位随机」会撞 */
  function uid() {
    const c = window.crypto || {};
    if (typeof c.randomUUID === 'function') return 'm' + c.randomUUID().replace(/-/g, '');
    const b = new Uint8Array(16);
    if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return 'm' + Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  }

  function isNearBottom() {
    const box = el.messages;
    if (!box) return true;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 96;
  }

  function scrollMessages(force) {
    if (el.messages && (force || isNearBottom())) el.messages.scrollTop = el.messages.scrollHeight;
  }

  async function copyText(text) {
    const value = String(text || '');
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch (err) {
      const box = document.createElement('textarea');
      box.value = value;
      box.style.position = 'fixed';
      box.style.opacity = '0';
      document.body.appendChild(box);
      box.select();
      document.execCommand('copy');
      box.remove();
    }
  }

  function st() { return (window.__h3 && window.__h3.state) || null; }

  function h3() { return window.__h3 || null; }

  function ab() { return window.__ab || null; }

  function currentAgent() {
    return (state.agents || []).find((a) => a.id === state.agentId) || null;
  }

  function canvasIdFromUrl() {
    const hit = String(location.pathname || '').match(/\/h3\/([^/?#]+)/);
    return hit ? decodeURIComponent(hit[1]) : '';
  }

  async function apiJson(url, options) {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data && data.detail;
      throw new Error(typeof detail === 'string' ? detail : `请求失败 ${res.status}`);
    }
    return data;
  }

  function postJson(url, body) {
    return apiJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}) });
  }

  function loadPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
      /* 开合状态不恢复（默认隐藏）；旧版本存过的 open=true 也一并忽略 */
      if (typeof saved.ctxOn === 'boolean') state.ctxOn = saved.ctxOn;
      if (typeof saved.shotOn === 'boolean') state.shotOn = saved.shotOn;
      if (typeof saved.autoRun === 'boolean') state.autoRun = saved.autoRun;
      if (typeof saved.snap === 'boolean') state.snap = saved.snap;
      if (typeof saved.width === 'number') state.width = clampWidth(saved.width);
      if (typeof saved.desk === 'boolean') state.desk = saved.desk;
      if (typeof saved.edge === 'boolean') state.edge = saved.edge;
      if (typeof saved.edgeW === 'number') state.edgeW = clampWidth(saved.edgeW);
      if (saved.models && typeof saved.models === 'object') state.models = saved.models;
      /* 位置 / 大小 / 球：存的是「上次的样子」。夹取放在 apply 里做——
         存的时候屏幕可能是 4K，读的时候是笔记本，越界要在这里重算。
         uiV < 2 是「贴右通高」的老分栏；uiV = 2 是「右缘 + 高 620」那一版浮窗；
         uiV = 3 是「右下角 420×420 浮窗」。默认形态换成贴右停靠（uiV = 4）之后，
         前三版的 rect 都不能沿用——否则用户看到的还是老样子、以为根本没改
         （实测就是这样：打开过一次就存下了旧 rect）。
         球位不属于窗口形状，照旧恢复。 */
      if (saved.uiV === 4 && saved.rect && typeof saved.rect === 'object') {
        state.rect = saved.rect;
      }
      if (saved.ballPos && typeof saved.ballPos === 'object') state.ballPos = saved.ballPos;
    } catch (err) { /* 坏数据忽略 */ }
  }

  function savePrefs() {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify({
        ctxOn: state.ctxOn, autoRun: state.autoRun, width: state.width, snap: state.snap,
        shotOn: state.shotOn,
        desk: state.desk, edge: state.edge, edgeW: state.edgeW, models: state.models,
        /* uiV：窗口几何的版本号。改了默认形状就加一，老存档的 rect 随之作废。 */
        uiV: 4, rect: state.rect, ballPos: state.ballPos,
      }));
    } catch (err) { /* 隐私模式写不进去 */ }
  }

  function injectCss() {
    if (document.querySelector('link[data-agent-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.dataset.agentCss = '1';
    document.head.appendChild(link);
  }

  /* ------------------------------ 画布上下文 ------------------------------ */

  function promptOf(n) {
    if (!n) return '';
    if (n.type === 'minimax') {
      const segs = Array.isArray(n.segments) ? n.segments : [];
      const seg = segs.find((x) => x.id === n.selectedSegmentId) || segs[0];
      return (seg && seg.prompt) || n.prompt || '';
    }
    return n.prompt || n.text || '';
  }

  function nodeName(n) {
    /* 名字只有一份来源：画布卡片上那个 nodeTitle（自定义标题 > 素材文件名 >
       「图片生成 N」这类默认名），由 h3-canvas.js 挂在 window.__h3 上。
       以前这里先读 n.name：素材卡的 name 是 comfy_xxx.png 这种裸文件名、
       生成卡根本没有 name 就落到裸 id —— 卡片叫「现代女子」、@ 候选叫
       comfy_xxx.png，用户照着卡片名打 @ 永远搜不到（2026-11-21 用户实测）。 */
    const t = window.__h3 && window.__h3.nodeTitle;
    if (typeof t === 'function') {
      try { const s = String(t(n) || '').trim(); if (s) return s; }
      catch (e) { /* 怪节点让基线抛错就掉回下面的旧链 */ }
    }
    return String(n.title || n.name || (n.segments && n.segments[0] && n.segments[0].title) || '');
  }

  function nodeBrief(n) {
    const p = String(promptOf(n) || '').replace(/\s+/g, ' ').slice(0, 110);
    return `- ${n.id} [${n.type}] ${nodeName(n).slice(0, 40)} @(${Math.round(n.x || 0)},${Math.round(n.y || 0)})`
      + (p ? ` 提示词: ${p}` : '');
  }

  function urlOf(item) {
    if (!item) return '';
    return typeof item === 'string' ? item : String(item.url || item.path || item.src || '');
  }

  function nodeDetail(n, s) {
    const conns = s.connections || [];
    const nameOf = (id) => {
      const hit = (s.nodes || []).find((x) => x.id === id);
      return hit ? `${id} [${hit.type}] ${nodeName(hit)}` : id;
    };
    return {
      id: n.id, type: n.type, name: nodeName(n),
      /* 节点用哪个模型跑是「生成前要用户拍板」的核心信息，但不给助手就等于
         让它瞎猜：以前 node.get 只回提示词与连线，助手根本看不见模型，
         于是直接 generate_many，用默认模型就把钱花出去了（2026-12-12）。 */
      model: modelOfNode(n),
      modelWorkflow: String(n.workflow || ''),
      x: Math.round(n.x || 0), y: Math.round(n.y || 0),
      prompt: promptOf(n),
      images: (n.images || []).map(urlOf).slice(0, 10),
      finalUrl: n.finalUrl || '',
      segments: (n.segments || []).map((g) => ({ id: g.id, start: g.start,
        duration: g.duration, prompt: String(g.prompt || '').slice(0, 600) })),
      upstream: conns.filter((c) => c.to === n.id).map((c) => nameOf(c.from)),
      downstream: conns.filter((c) => c.from === n.id).map((c) => nameOf(c.to)),
    };
  }

  /* 多选集只读补丁层暴露的 window.__msel.selection()（与 canvas-groups /
     canvas-multi-plus 同一取法）；没加载就当没有多选，不猜基线字段。 */
  function multiSelectedIds() {
    try {
      const m = window.__msel;
      if (!m || typeof m.selection !== 'function') return [];
      const seen = new Set();
      return (m.selection() || []).map(String).filter((id) => {
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    } catch (err) { return []; }
  }

  function ctxNodeLine(n) {
    return `- ${n.id} [${n.type}] ${nodeName(n).slice(0, 40)}`;
  }

  /* id 清单封顶：上下游连了上百条时只列前 20 个并报总数，结构信息不许
     把整个预算吃光，更不许被总截断无声切掉一半。 */
  function ctxIdList(ids) {
    if (!ids.length) return '无';
    const head = ids.slice(0, 20).join(', ');
    return ids.length > 20 ? `${head} …（共 ${ids.length} 个，已截断）` : head;
  }

  function buildContext() {
    const s = st();
    if (!s) return '画布尚未载入';
    const nodes = s.nodes || [];
    const byId = {};
    nodes.forEach((n) => { byId[n.id] = n; });
    const counts = {};
    nodes.forEach((n) => { counts[n.type] = (counts[n.type] || 0) + 1; });
    /* 结构信息先拼、提示词正文最后吃剩余预算：以前整串 slice 把排在后面的
       上下游与可用模型无声截掉，模型还以为自己看全了（P0-5）。 */
    const lines = [
      `画布 id：${state.canvasId}`,
      `标题：${String((s.canvas && s.canvas.title) || '(未命名)').slice(0, 120)}`,
      `节点总数 ${nodes.length}，连线 ${(s.connections || []).length}`,
      `类型分布：${Object.keys(counts).map((k) => `${k}=${counts[k]}`).join(', ') || '空画布'}`,
    ];
    const sel = nodes.find((n) => n.id === s.selId);
    if (sel) {
      lines.push(`【当前选中节点】${nodeBrief(sel)}`);
      const model = modelOfNode(sel);
      lines.push(`选中节点模型：${model || '(未钉，生成时走默认)'}`
        + (sel.workflow ? `；工作流：${String(sel.workflow).slice(0, 80)}` : ''));
      const up = (s.connections || []).filter((c) => c.to === sel.id).map((c) => c.from);
      const down = (s.connections || []).filter((c) => c.from === sel.id).map((c) => c.to);
      lines.push(`选中节点上游：${ctxIdList(up)}；下游：${ctxIdList(down)}`);
    } else {
      lines.push('【当前选中节点】无');
    }
    /* 多选状态进上下文：用户说「把这几个连起来」时，模型得知道「这几个」是谁，
       以前多选只在补丁层里，上下文一个字没提（P0-5）。 */
    const multi = multiSelectedIds();
    if (multi.length) {
      lines.push(`【多选节点】共 ${multi.length} 个：`);
      multi.slice(0, CTX_MULTI_MAX).forEach((id) => {
        lines.push(byId[id] ? ctxNodeLine(byId[id]) : `- ${id} [已不在画布]`);
      });
      if (multi.length > CTX_MULTI_MAX) {
        lines.push(`…多选清单已截断：共 ${multi.length} 个，只列前 ${CTX_MULTI_MAX} 个`);
      }
    } else {
      lines.push('【多选节点】无');
    }
    /* 节点不多就直接发 brief 清单（id/类型/标题），省掉每轮先 node.list 探路；
       超过上限不发并明说可用 node.list——大画布全量 brief 会白烧几千 token。 */
    if (nodes.length <= CTX_NODE_LIST_MAX) {
      lines.push(`【节点清单】共 ${nodes.length} 个：`);
      nodes.forEach((n) => lines.push(ctxNodeLine(n)));
    } else {
      lines.push(`【节点清单】共 ${nodes.length} 个，超过 ${CTX_NODE_LIST_MAX} 个不随每轮重发。`
        + '需要全量时调 node.list(query,type,limit)；'
        + '需要某个节点的完整参数或提示词时调 node.get(node_id)。');
    }
    /* 生成前要让用户拍板模型，助手就得知道目录里有哪些（写死型号清单是另一份
       来源，永远会与目录不一致）。 */
    try {
      const models = (window.__h3 && window.__h3.imageModels) || [];
      if (models.length) {
        lines.push('可用图片模型：' + models.slice(0, 24).map((m) => String(m.key)
          + (m.default ? '（默认）' : '') + (m.mode === 'edit' ? '[编辑]' : '')).join('、'));
      }
    } catch (err) { /* 清单读不到不影响对话 */ }
    const head = lines.join('\n');
    /* 结构段本身都超预算（id/型号名异常长）时的最后兜底：截断必须带标记，
       不许无声切掉。正常画布走不到这里——各清单都已封顶。 */
    if (head.length > CTX_LIMIT - 128) {
      return head.slice(0, CTX_LIMIT - 24) + '\n…（上下文已截断）';
    }
    if (!sel) return head;
    const prompt = promptOf(sel) || '(空)';
    const label = '\n选中节点提示词';
    /* 给截断标记留位，保证拼完仍在 CTX_LIMIT 内且标记不被切掉。 */
    const room = Math.max(0, CTX_LIMIT - head.length - label.length - 64);
    if (prompt.length <= room) return `${head}${label}全文：\n${prompt}`;
    return `${head}${label}（已截断）：\n${prompt.slice(0, room)}`
      + `\n…（提示词已截断，还有 ${prompt.length - room} 字，用 node.get 读全文）`;
  }

  /* 画布概览：把「当前视口里能看到的卡片」按 DOM 实测矩形拼成一张 JPEG。

     为什么是拼图而不是真截图：画布是 DOM 卡片（`.h3-card`），不是 `<canvas>`，
     没有 toDataURL 可直接调；上 dom-to-image 那类库要额外引依赖（R10 无构建链），
     而且它对 transform/backdrop-filter 的还原一向不准。卡片缩略图本来就在页面上
     加载好了，按 rect 贴回去反而更准、更省。

     为什么不截整幅画布：缩到 1280 长边之后，一张 A4 宽的画布上每张卡只剩几十
     像素，模型什么也看不清。而「用户正看着的这一屏」恰好就是他说「这几个镜头」
     时指的范围 —— 视口语义比「全图」更贴近问题。

     为什么不把节点名写进正文图例：正文预算是 CTX_LIMIT，一份图例就吃掉小半；
     名字画在卡片自己的位置上，图本身就自带「哪块是哪条」。 */
  function fitText(g, text, maxW) {
    if (g.measureText(text).width <= maxW) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (g.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid; else hi = mid - 1;
    }
    return lo > 0 ? text.slice(0, lo) + '…' : '';
  }

  /* 只认同源地址：跨域图一旦 drawImage 进来，整个 canvas 就被污染，
     toDataURL 会直接抛 SecurityError —— 一张远程素材就能让概览整体失效。
     跳过的卡仍画底和名字，模型知道「这里有个节点，只是没看到画面」。
     参数收的是**地址字符串**而不是元素：视频卡要的是 `poster`，不是 `src`
     （`src` 是 mp4 本身，`new Image()` 加载它必然 onerror，画出来就是空卡）。 */
  function sameOriginSrc(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    try {
      return new URL(text, location.href).origin === location.origin ? text : '';
    } catch (err) { return ''; }
  }

  async function canvasOverview() {
    const board = document.getElementById('board');
    const layer = document.getElementById('nodeLayer');
    if (!board || !layer) return '';
    const box = board.getBoundingClientRect();
    if (box.width < 80 || box.height < 80) return '';
    const s = st();
    const byId = {};
    ((s && s.nodes) || []).forEach((n) => { byId[n.id] = n; });
    const cards = [];
    layer.querySelectorAll('.h3-node').forEach((el) => {
      const r = el.getBoundingClientRect();
      const x = Math.max(r.left, box.left);
      const y = Math.max(r.top, box.top);
      const w = Math.min(r.right, box.right) - x;
      const h = Math.min(r.bottom, box.bottom) - y;
      /* 露出来不到 40px 的不画：既看不清，又会在图上留一条没信息的长条，
         反而让模型以为那里有个「很窄的节点」。 */
      if (w < 40 || h < 40) return;
      const n = byId[el.dataset.id] || null;
      const media = el.querySelector('.h3-media');
      const mr = media ? media.getBoundingClientRect() : null;
      const img = el.querySelector('.h3-media img');
      const video = el.querySelector('.h3-media video');
      const mx = mr ? Math.max(mr.left, x) : x;
      const my = mr ? Math.max(mr.top, y) : y;
      cards.push({
        x, y, w, h,
        mx, my,
        mw: mr ? Math.max(0, Math.min(mr.right, x + w) - mx) : 0,
        mh: mr ? Math.max(0, Math.min(mr.bottom, y + h) - my) : 0,
        name: n ? String(nodeName(n) || '').slice(0, 24) : '',
        prompt: n ? String(promptOf(n) || '').replace(/\s+/g, ' ').slice(0, 40) : '',
        src: sameOriginSrc(img && img.getAttribute('src'))
          || sameOriginSrc(video && video.getAttribute('poster')),
        el: img && img.complete && img.naturalWidth
          && sameOriginSrc(img.getAttribute('src')) ? img : null,
      });
    });
    if (!cards.length) return '';
    /* 图要先备好再画：lazy 图可能还没请求完，直接 drawImage 会画出空白。
       整体给 2.5s 上限 —— 一张缩略图卡住不该把发消息也卡住，宁可少画一张。 */
    const pending = cards.filter((c) => !c.el && c.src).map((c) => new Promise((done) => {
      const im = new Image();
      im.onload = () => { c.el = im; done(); };
      im.onerror = () => done();
      im.src = c.src;
    }));
    if (pending.length) {
      let timer = 0;
      await Promise.race([
        Promise.all(pending),
        new Promise((done) => { timer = setTimeout(done, 2500); }),
      ]);
      clearTimeout(timer);
    }
    /* 裁到「有卡片的那块」而不是整块板面：fitView 之后内容常只占板面三成，
       其余是空网格 —— 那部分像素对模型毫无信息，却会按比例吃掉每张卡的分辨率。
       同时允许 k > 1：卡片缩略图本身是 400 档（屏幕只显示 143px），放大到
       300px 画出来是**还原了被屏幕丢掉的细节**，不是插值变糊。 */
    const pad = 14;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    cards.forEach((c) => {
      minX = Math.min(minX, c.x);
      minY = Math.min(minY, c.y);
      maxX = Math.max(maxX, c.x + c.w);
      maxY = Math.max(maxY, c.y + c.h);
    });
    const cropX = Math.max(box.left, minX - pad);
    const cropY = Math.max(box.top, minY - pad);
    const cropW = Math.min(box.right, maxX + pad) - cropX;
    const cropH = Math.min(box.bottom, maxY + pad) - cropY;
    const k = Math.min(2.5, 1280 / Math.max(cropW, cropH));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(cropW * k));
    cv.height = Math.max(1, Math.round(cropH * k));
    const g = cv.getContext('2d');
    if (!g) return '';
    paintOverview(g, cards, { x: cropX, y: cropY, w: cropW, h: cropH }, k);
    try {
      return cv.toDataURL('image/jpeg', 0.82);
    } catch (err) { return ''; }
  }

  /* 纯绘制：只吃「卡片矩形 + 裁剪原点 + 缩放」，不读 DOM 也不查状态 ——
     这样 vm 回归里能用假 2D 上下文把「每张卡都画了、标签写了、contain 没裁」
     钉住，而不必起浏览器。 */
  function paintOverview(g, cards, crop, k) {
    const sx = (v) => (v - crop.x) * k;
    const sy = (v) => (v - crop.y) * k;
    g.fillStyle = '#0d0f13';
    g.fillRect(0, 0, Math.round(crop.w * k), Math.round(crop.h * k));
    cards.forEach((c, i) => {
      const x = sx(c.x);
      const y = sy(c.y);
      const w = c.w * k;
      const h = c.h * k;
      g.fillStyle = '#171b22';
      g.fillRect(x, y, w, h);
      if (c.el && c.mw > 0 && c.mh > 0) {
        const ix = sx(c.mx);
        const iy = sy(c.my);
        const iw = c.mw * k;
        const ih = c.mh * k;
        /* contain 而不是 cover：卡片本身就是 contain（非清单比例时两侧留边），
           按 cover 裁会把主体切掉 —— 模型看到的画幅会和用户看到的不是一回事。 */
        const sc = Math.min(iw / c.el.naturalWidth, ih / c.el.naturalHeight);
        const dw = c.el.naturalWidth * sc;
        const dh = c.el.naturalHeight * sc;
        g.save();
        g.beginPath();
        g.rect(ix, iy, iw, ih);
        g.clip();
        g.drawImage(c.el, ix + (iw - dw) / 2, iy + (ih - dh) / 2, dw, dh);
        g.restore();
      }
      g.strokeStyle = '#39404e';
      g.lineWidth = 1;
      g.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
      /* 标签条压在卡片底部：卡片自己的标题缩到 0.9 倍后只有 8~9px，读不出来。 */
      const bar = Math.min(18 * k, h * 0.3);
      if (bar >= 9) {
        g.fillStyle = 'rgba(8,10,14,0.8)';
        g.fillRect(x, y + h - bar, w, bar);
        g.fillStyle = '#d7dee9';
        g.font = `${Math.max(9, Math.round(bar * 0.62))}px system-ui, -apple-system, sans-serif`;
        g.textBaseline = 'middle';
        g.fillText(fitText(g, `#${i + 1} ${c.name || c.prompt || '未命名'}`, w - 8),
          x + 4, y + h - bar / 2);
      }
    });
  }

  /* ------------------------------ 画布工具执行 ------------------------------ */

  function resolveNode(args) {
    const s = st();
    if (!s) throw new Error('画布尚未载入');
    const id = String((args && args.node_id) || s.selId || '');
    const n = (s.nodes || []).find((x) => x.id === id);
    if (!n) throw new Error(`找不到节点 ${id || '(未选中任何节点)'}`);
    return n;
  }

  function commit(s) {
    try { if (h3()) h3().scheduleSave(); } catch (err) { /* 钩子缺失 */ }
    /* 整屏重画一次。只靠 renderBridge 补卡片时，标题栏的节点数、中间的
       「这块画布还是空的」都停在旧状态——实测 6 个节点建好了，画布中央
       还写着「还是空的」。live bridge 的 commit 也是这么收尾的。 */
    try { if (h3() && h3().render) h3().render(); } catch (err) { /* 兜底见下 */ }
    try { if (ab() && ab().renderBridge) ab().renderBridge(); } catch (err) { /* 兜底见下 */ }
  }

  function centerForNew(s) {
    const sel = (s.nodes || []).find((n) => n.id === s.selId);
    if (sel) return { x: (sel.x || 0) + 560, y: (sel.y || 0) };
    /* 空画布：直接放视口中央。
       原来那条 `maxX` 的初值是 1400，第一个节点会落在 x = 1880，
       而初始视口只到 950 左右 —— 用户点「新建」/「放上画布」之后，
       左侧节点列表多了一条，画布上却什么都没有，看起来就是没建上。 */
    if (!(s.nodes || []).length && h3() && typeof h3().boardCenter === 'function') {
      return h3().boardCenter();
    }
    const maxX = (s.nodes || []).reduce((m, n) => Math.max(m, Number(n.x || 0)), 1400);
    return { x: maxX + 480, y: 120 };
  }

  /* 素材卡按扩展名判类型：成片 mp4 放上画布时若被标成 image，下游
     upstreamRefList 直接采信 m.kind，会把视频当参考图塞进 136.ref_images。 */
  function mediaKindOf(url) {
    const u = String(url || '').split('?')[0].toLowerCase();
    if (/\.(mp4|webm|mov|m4v)$/.test(u)) return 'video';
    if (/\.(wav|mp3|m4a|aac|flac|ogg)$/.test(u)) return 'audio';
    return 'image';
  }

  function createNodeLocal(s, type, args) {
    const at = centerForNew(s);
    const text = String(args.text || '');
    let n = null;
    if (ab()) {
      /* 资产卡：把已有成片 / 音频放上画布当下游参考。没有这条通道，
         「上一段的成片喂给锚点接续节点」就只能手拖素材，AI 驱动断在这里。 */
      if (type === 'asset') {
        const first = Array.isArray(args.materials) ? String(args.materials[0] || '') : '';
        if (first && ab().addAssetNode) {
          n = ab().addAssetNode(s, { url: first, kind: mediaKindOf(first), name: String(args.name || '') }, at);
        }
      }
      if (!n && type === 'video') n = ab().addVideoNode(s, at);
      else if (!n && type === 'image') n = ab().addImageGenNode(s, at);
      else if (!n && type === 'audio') n = ab().addVoiceNode(s, at);
      else if (!n && type === 'prompt') n = ab().addPromptNode(s, at);
    }
    if (!n) {
      n = { id: uid() + '_n', type: 'prompt', x: Math.round(at.x - 150),
        y: Math.round(at.y - 60), text: '' };
      s.nodes.push(n);
    }
    if (text && h3()) h3().setPromptOf(n, text);
    else if (text) { if (n.type === 'prompt') n.text = text; else n.prompt = text; }
    if (args.name) n.title = String(args.name).trim().slice(0, 24);
    if (type === 'image' && Array.isArray(args.materials) && args.materials.length) {
      n.images = args.materials.slice(0, 5).map((u) => ({ url: String(u), kind: 'image', name: '' }));
    }
    if (args.connect_from && ab() && ab().connectBridge) {
      ab().connectBridge(s, String(args.connect_from), n.id);
    }
    s.selId = n.id;
    return n;
  }

  function yArg(args) {
    return args && args.y !== undefined ? args.y : args && args.position && args.position.y;
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* 参数白名单。刻意不放开任意键：`params` 是模型写的自由对象，
     直接 `n[k] = v` 等于让模型能改 id / type / 坐标，一条写错整张画布就散了。 */
  const PARAM_KEYS = ['model', 'aspectRatio', 'duration', 'seed', 'megapixels',
    'resolution', 'imgCount', 'imgLong'];
  const NUMBER_PARAMS = ['duration', 'seed', 'megapixels', 'imgCount', 'imgLong'];

  function segmentsOf(n) {
    return n && Array.isArray(n.segments) ? n.segments : [];
  }

  /* 视频节点的参数是「一段一份」的：面板读写 seg，节点上那份只是兜底副本。
     只写一处会出现「界面显示 4 秒、实际按 5 秒生成」——所以两处一起写。 */
  function activeSegment(n) {
    const segs = segmentsOf(n);
    if (!segs.length) return null;
    return segs.find((x) => x.id === n.selectedSegmentId) || segs[0];
  }

  /* 模型字段在各节点上不叫同一个名字：图片读 `imageModel`，视频读 `customModel.id`。
     写在 `n.model` 上谁都不读——那是最坏的一种「成功」：卡片说改了，生成还是旧模型。 */
  /* 模型目录桥（canvas-video-models.js）把 presets 直接挂在 window.__canvasVideoModels
     上；早期版本套过一层 .state。两种都认——只认一种时读不到目录，校验会静默失效：
     编造的模型 id 也能写进节点，等生成才发现，用户对不上是哪一步干的。 */
  function videoModelGroups() {
    try {
      const bridge = window.__canvasVideoModels;
      const presets = bridge && (bridge.presets || (bridge.state && bridge.state.presets));
      return presets && Array.isArray(presets.groups) ? presets.groups : null;
    } catch (err) { return null; }
  }

  /* 目录原本只在用户点开模型下拉时才拉（canvas-video-models.js openMenu 里 fetch）。
     AI 改模型不走下拉，所以这里主动拉一次并写回同一个桥：校验和中文标签才有数据，
     下拉之后打开也不用再请求。失败返回 null，退回「不拦」的老行为。 */
  let _modelsInFlight = null;
  function ensureVideoModels() {
    const bridge = window.__canvasVideoModels;
    if (!bridge || videoModelGroups()) return Promise.resolve(null);
    if (_modelsInFlight) return _modelsInFlight;
    _modelsInFlight = fetch('/api/gen/models/presets', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => { bridge.presets = d; return d; })
      .catch(() => null)
      .then((d) => { _modelsInFlight = null; return d; });
    return _modelsInFlight;
  }

  function videoModelLabel(id) {
    const groups = videoModelGroups();
    if (groups) {
      for (const group of groups) {
        for (const m of (group.models || [])) {
          if (m && m.id === id) return String(m.label || id);
        }
      }
    }
    return id;
  }

  function videoModelItem(id) {
    const groups = videoModelGroups();
    if (!groups) return null;
    for (const group of groups) {
      for (const m of (group.models || [])) {
        if (m && m.id === id) return m;
      }
    }
    return null;
  }

  /* 换模型必须同时换**工作流**：生成只认 n.workflow，只写 customModel 会出现
     「标签改了、实际还跑旧模板」——比完全不改更坏的假成功。目录里有 workflow
     的本地模板（builtin / imported）走原生通道，不写 customModel：一旦写了，
     参数条会整排让位，请求也会被改道到外部模型接口。 */
  function applyModel(n, value) {
    const id = String(value == null ? '' : value).trim();
    if (!id) return false;
    if (n.type === 'image') { n.imageModel = id; return true; }
    if (n.type === 'minimax' || n.type === 'video') {
      const item = videoModelItem(id);
      const wf = item && String(item.workflow || '').trim();
      if (wf) {
        n.workflow = wf;
        delete n.customModel;
        n.vendor = 'comfyui';
      } else {
        n.customModel = { id, label: videoModelLabel(id), kind: 'video' };
        /* 厂商交给 vendorOf 自己认（browserOf / extVendorOf 查渠道行），
           别在这儿按 id 猜 —— 猜错的代价是节点挂着「本机 ComfyUI」不更新。 */
        delete n.vendor;
      }
      return true;
    }
    return false;
  }

  /* 模型目录：用来挡住「编一个 id 写进去」——写进去不报错，等到生成才失败，
     而且失败在几秒之后，用户根本对不上是哪一步干的。目录没加载时返回 null
     （那种情况不拦，宁可让它试，也不要在页面刚起来时误伤）。 */
  function videoModelIds() {
    const groups = videoModelGroups();
    if (!groups) return null;
    const ids = [];
    groups.forEach((g) => (g.models || []).forEach((m) => { if (m && m.id) ids.push(String(m.id)); }));
    return ids.length ? ids : null;
  }

  function imageModelIds() {
    try {
      const list = window.__h3 && window.__h3.imageModels;
      if (!Array.isArray(list) || !list.length) return null;
      return list.map((m) => String((m && m.key) || m || '')).filter(Boolean);
    } catch (err) { return null; }
  }

  function modelIdsFor(n) {
    return n && n.type === 'image' ? imageModelIds() : videoModelIds();
  }

  /* 当前节点「会拿哪个模型跑」：图片读 imageModel，视频/语音读 customModel.id，
     与生成链同一条字段，只读不猜。node.get 回它，助手才能在生成前把模型列给
     用户确认，而不是拿默认值直接花钱。 */
  function modelOfNode(n) {
    if (!n) return '';
    if (n.type === 'image') return String(n.imageModel || '');
    /* 视频/语音：外部模型在 customModel.id；本机模板只落 workflow（applyModel
       的既定口径），这里不拿 workflow 冒充模型 id，另用 model_workflow 说明。 */
    return String((n.customModel && n.customModel.id) || '');
  }

  function applyParams(n, params) {
    const seg = activeSegment(n);
    const applied = {};
    Object.keys(params || {}).forEach((key) => {
      if (!PARAM_KEYS.includes(key)) return;
      if (key === 'model') {
        if (applyModel(n, params[key])) applied.model = String(params[key]);
        return;
      }
      let value = params[key];
      if (NUMBER_PARAMS.includes(key)) {
        const num = Number(value);
        if (!Number.isFinite(num)) return;
        value = num;
      } else {
        value = String(value == null ? '' : value);
        if (!value) return;
      }
      n[key] = value;
      if (seg) seg[key] = value;
      applied[key] = value;
    });
    return applied;
  }

  function findNodeIn(s, id) {
    const n = (s.nodes || []).find((x) => x.id === String(id || ''));
    if (!n) {
      /* 同 node.connect：把「最近建的节点」带上，让模型下一轮能自己改对，
         不用用户替它翻 id。 */
      const last = (s.nodes || []).slice(-1)[0];
      throw new Error(`找不到节点 ${id}`
        + (last ? `；最近新建的节点是 ${last.id}（node.create 的返回值里就有）` : ''));
    }
    return n;
  }

  /* 连线一律走资产桥：它负责避免自环 / 去重 / 局部重画；
     桥没加载时才退回直接 push（沙箱与旧页面的兜底路径）。 */
  function linkNodes(s, from, to) {
    if (!from || !to || from === to) return false;
    if (ab() && ab().connectBridge) {
      try { ab().connectBridge(s, from, to); return true; } catch (err) { /* 退回下面 */ }
    }
    if ((s.connections || []).some((c) => c.from === from && c.to === to)) return false;
    s.connections.push({ id: uid() + '_c', from, to });
    return true;
  }

  /* ---------------------------- 媒体工具（media.*） ----------------------------
     旋转 / 翻转 / 裁剪 / 截帧 / 插帧 / 放大：界面上一整套能力，实现只有一份
     （canvas-media-tools.js 的 __mt 与 h3-canvas 的 submitVosr2/finishVosr2）。
     这里只做参数校验与转发——不要在助手层再画一次 canvas 或另拼一个工作流。 */
  const MEDIA_BRIDGE = () => window.__mt || null;

  function needMediaBridge() {
    const mt = MEDIA_BRIDGE();
    if (!mt || typeof mt.runImageOp !== 'function') {
      throw new Error('媒体工具层没就绪（页面可能还是旧版，刷新画布再试）');
    }
    return mt;
  }

  /* 节点的最终产物地址（和 media-tools 的 finalUrl 同源：资产桥 nodeFinalUrl） */
  function mediaUrlOf(n) {
    const bridge = ab();
    if (n && bridge && bridge.nodeFinalUrl) return String(bridge.nodeFinalUrl(n) || '');
    return '';
  }

  /* 媒体节点认这几类：minimax（视频生成）/ image / output（素材与产物卡）。
     其它类型（prompt / voice…）没有「最终产物」可派生。 */
  function mediaKindOfNode(n) {
    if (!n) return '';
    if (n.type === 'minimax') return 'video';
    if (n.type === 'image' || n.type === 'output') return 'image';
    return '';
  }

  const MEDIA_OPS = {
    'rot-l': '向左旋转 90°', 'rot-r': '向右旋转 90°',
    'flip-h': '水平翻转', 'flip-v': '垂直翻转',
  };

  /* 批量节点的落点。沿用「选中节点右侧」这条老规矩，但有一个例外：
     选中节点本身已经飘到视野外时（连着跑几次就会这样，实测能飘到 x=2757），
     还按老规矩落点等于「建在屏幕外」——用户看到的是「什么都没发生」。
     这种情况改落在当前视野中间，让新建的东西出现在眼前。 */
  function visibleWorld(s) {
    const view = s.view || { x: 0, y: 0, s: 1 };
    const scale = Number(view.s) || 1;
    const vw = Number(window.innerWidth) || 1280;
    const vh = Number(window.innerHeight) || 800;
    return {
      x0: (0 - (Number(view.x) || 0)) / scale,
      y0: (0 - (Number(view.y) || 0)) / scale,
      x1: (vw - (Number(view.x) || 0)) / scale,
      y1: (vh - (Number(view.y) || 0)) / scale,
    };
  }

  function batchAnchor(s, hasImage, count) {
    const spot = centerForNew(s);
    const box = visibleWorld(s);
    const inside = spot.x >= box.x0 && spot.x <= box.x1 && spot.y >= box.y0 && spot.y <= box.y1;
    if (inside) return spot;
    let center = null;
    try { if (h3() && h3().boardCenter) center = h3().boardCenter(); } catch (err) { /* 无钩子 */ }
    if (!center) center = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
    /* 整链大致居中：有首帧时链条宽约 470 + 332 */
    const width = hasImage ? 802 : 332;
    const height = Math.max(240, count * 340);
    return { x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2) };
  }

  /* 建完把视图框到这一批身上。不做这一步，批量出来的卡片大多在视野外——
     「我让它建 4 个镜头，屏幕上什么都没有」比「没建」更让人怀疑。 */
  function frameNodes(s, list) {
    if (!list.length || !h3() || !h3().applyView) return null;
    const xs = list.map((n) => Number(n.x) || 0);
    const ys = list.map((n) => Number(n.y) || 0);
    const xe = list.map((n, i) => xs[i] + (Number(n.w) || 332));
    const ye = list.map((n, i) => ys[i] + (Number(n.h) || 240));
    const pad = 60;
    const minX = Math.min.apply(null, xs) - pad;
    const minY = Math.min.apply(null, ys) - pad;
    const width = Math.max(Math.max.apply(null, xe) - minX + pad, 420);
    const height = Math.max(Math.max.apply(null, ye) - minY + pad, 320);
    const vw = Math.max(640, (Number(window.innerWidth) || 1280) - 240);
    const vh = Math.max(480, (Number(window.innerHeight) || 800) - 150);
    const scale = Math.min(Math.min(vw / width, vh / height), 1);
    s.view = s.view || { x: 0, y: 0, s: 1 };
    s.view.s = Math.max(0.18, Number(scale.toFixed(3)));
    s.view.x = Math.round(vw / 2 - (minX + width / 2) * s.view.s);
    s.view.y = Math.round(vh / 2 - (minY + height / 2) * s.view.s);
    try { h3().applyView(); } catch (err) { /* 视图钩子缺失 */ }
    return { x: s.view.x, y: s.view.y, s: s.view.s };
  }

  /* 点一次生成并等它真的进队列。页面拦下（提示词空 / 上游素材对不上）时
     `state.running` 永远不会出现那条记录——只 click 不看结果，就会把
     「被拦下」报成「已提交」，这是最会骗人的一种成功。 */
  async function startOne(s, n) {
    if (s.running && s.running[n.id]) return { ok: false, note: '这个节点正在生成中' };
    const btn = document.getElementById('runBtn');
    if (!btn) return { ok: false, note: '找不到生成入口（runBtn）' };
    if (btn.disabled) return { ok: false, note: '生成按钮是灰的：提示词为空或缺上游素材' };
    s.panelId = n.id;
    s.selId = n.id;
    btn.click();
    for (let i = 0; i < 8; i += 1) {
      await wait(150);
      if (s.running && s.running[n.id]) return { ok: true };
    }
    return { ok: false, note: '点了生成但任务没起来（多半是页面拦下了）' };
  }

  /* ------------------------------ 等出片（自动回传） ------------------------------
     生成是异步的：点完按钮只能算「已提交」。要让助手能说「出片了，你看这条」，
     就必须在这里等产物真的落回节点上，再把结果当工具返回值带回去。
     不这么做的话，模型只能收到「已排队」，于是每轮都要用户催一句「生成了吗」。 */

  const WAIT_TICK = 900;        // 轮询间隔：比页面里 1s 的计时器略快，卡片不至于落后
  const WAIT_DEFAULT = 600;     // 默认等 10 分钟：5s 视频常见 3–6 分钟，图片 1–2 分钟
  const WAIT_MAX = 1800;        // 再长也不该由一个工具调用扛着，交给用户自己看

  /* 只读分段：activeSegment 在空节点上会补一段，探针只许看、不许改数据 */
  function segRead(n) {
    const segs = segmentsOf(n);
    if (!segs.length) return null;
    return segs.find((x) => x.id === n.selectedSegmentId) || segs[0];
  }

  /* 产物指纹。等生成时不能只看 `state.running` 消失：用户点取消、刷新把结果
     接回来、模板缺参数，都会让它提前消失。按「产物条数 + 最新地址」判，
     才分得清「出片了」和「跑完了但什么都没出来」。 */
  function probeOut(n) {
    const urls = [];
    const seg = segRead(n);
    if (seg) {
      if (Array.isArray(seg.results)) {
        seg.results.forEach((r) => { if (r && r.url) urls.push(r.url); });
      }
      if (seg.result && seg.result.url && urls.indexOf(seg.result.url) < 0) urls.push(seg.result.url);
    }
    if (h3() && h3().imageVersions) {
      try {
        h3().imageVersions(n).forEach((v) => {
          if (v && v.url && urls.indexOf(v.url) < 0) urls.push(v.url);
        });
      } catch (err) { /* 图片版本池钩子缺失 */ }
    }
    /* 音频节点没有 segments：产物落在 n.history（applyVoiceResult / 账本回补都写这里），
       以前只探结果、不探 history，音频一出片就被 waitRuns 判成「任务结束了但没有新产物」。 */
    if (Array.isArray(n.history)) {
      n.history.forEach((h) => {
        const u = typeof h === 'string' ? h : (h && h.url);
        if (u && urls.indexOf(u) < 0) urls.push(u);
      });
    }
    if (!urls.length && n.finalUrl) urls.push(n.finalUrl);
    return { count: urls.length, url: urls[urls.length - 1] || '',
      err: String(n.runError || '') };
  }

  /* ---------------- 服务端任务产物挂回画布 ----------------
     generation_submit 只把任务交给服务端账本：画布节点上不会自己长出产物。
     这里提供「挂回」口径（与 canvas-task-recover.js 的 kindOf/put 对齐）：节点按类型
     分音频 / 视频 / 图片；已有同 URL 不重复写；节点正在等别的任务时不动运行态。 */
  function outKind(n) {
    if (!n) return '';
    if (n.type === 'voice') return 'audio';
    if (n.type === 'video' || (Array.isArray(n.segments) && n.segments.length)) return 'video';
    if (n.type === 'image' || n.type === 'output') return 'image';
    return '';
  }

  function collectUrlsOf(n, kind) {
    const set = new Set();
    const add = (u) => {
      const x = typeof u === 'string' ? u : (u && u.url);
      if (x) set.add(String(x).split('?')[0]);
    };
    if (kind === 'video') {
      (n.segments || []).forEach((s) => {
        (s.results || []).forEach(add);
        if (s.result) add(s.result);
      });
    } else if (kind === 'audio') (n.history || []).forEach(add);
    else (n.images || []).forEach(add);
    if (n.finalUrl) add(n.finalUrl);
    return set;
  }

  /* rows: [{ url, prompt, model, name?, ts?, runMs? }] → 写进节点；返回新增条数 */
  function mountRows(s, n, kind, rows) {
    const have = collectUrlsOf(n, kind);
    const now = Date.now();
    const fresh = (rows || []).filter((r) => r && r.url && !have.has(String(r.url).split('?')[0]));
    if (!fresh.length) return 0;
    const cur = (h3() && h3().pendingTaskOf) ? String(h3().pendingTaskOf(n.id) || '') : '';
    fresh.forEach((r) => {
      const row = { url: r.url, kind, name: r.name || String(r.url).split('/').pop(),
        prompt: String(r.prompt || ''), model: String(r.model || ''),
        ts: Number(r.ts) || now, origin: 'agent' };
      if (Number(r.runMs) > 0) row.runMs = Number(r.runMs);
      if (kind === 'video') {
        const segs = Array.isArray(n.segments) ? n.segments : (n.segments = []);
        const seg = segs.find((x) => x.id === n.selectedSegmentId) || segs[0]
          || (segs.push({ id: uid() + '_seg' }), segs[0]);
        seg.results = Array.isArray(seg.results) ? seg.results : [];
        seg.results.unshift(row);
        if (!seg.result || !seg.result.url) seg.result = { url: row.url, kind: 'video' };
      } else if (kind === 'audio') {
        n.history = Array.isArray(n.history) ? n.history : [];
        n.history.push(row);
        n.images = [{ url: row.url, kind: 'audio', name: row.name }];
      } else {
        n.images = Array.isArray(n.images) ? n.images : [];
        n.images.push(row);
        n.finalUrl = row.url;
        const st = h3() && h3().state;
        if (st && st.imgIndex) st.imgIndex[n.id] = n.images.length - 1;
      }
      have.add(String(r.url).split('?')[0]);
    });
    if (!cur) {
      n.runStatus = 'done';
      n.runError = '';
      if (kind === 'audio') {
        const last = fresh[fresh.length - 1];
        if (last.runMs > 0) n.lastRunSecs = Math.max(1, Math.round(last.runMs / 1000));
      }
    }
    return fresh.length;
  }

  /* 一行任务 → 待挂产物列表（images/videos/audios/items 都认，按 URL 去重） */
  function mountTaskRows(row) {
    const pv = (row && (row.result_preview || row.result || row)) || {};
    const urls = [].concat(pv.images || [], pv.videos || [], pv.audios || [], pv.items || [])
      .map((x) => (typeof x === 'string' ? x : (x && x.url))).filter(Boolean);
    const uniq = [];
    urls.forEach((u) => { if (uniq.indexOf(u) < 0) uniq.push(u); });
    const runS = Number(row.run_s || 0);
    const ts = Number(row.created_at || 0)
      ? (Number(row.created_at) + runS) * 1000 : Date.now();
    return uniq.map((u) => ({
      url: u, prompt: String(row.prompt_full || row.prompt || ''), model: String(row.model_id || ''),
      name: String(u).split('/').pop(), ts, runMs: runS > 0 ? runS * 1000 : 0,
    }));
  }

  /* `wait` 参数：不写 true/false，也可以直接给秒数。
     返回 0 表示「提交完就返回」（老行为）。 */
  function waitSeconds(args, fallback) {
    const v = args && args.wait;
    if (v === false || v === 0) return 0;
    if (v === true || v === undefined || v === null) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(WAIT_MAX, n);
  }

  /* 等一组任务落地。jobs: [{ id, name, base }]，base 是**提交前**的产物指纹。
     返回 { done, failed, pending, aborted, timedOut }——pending 是「还没好」，
     必须如实交回去，不能让模型把「还在跑」说成「已完成」。 */
  async function waitRuns(s, jobs, opts) {
    const limit = waitSeconds(opts, WAIT_DEFAULT) * 1000;
    const onTick = (opts && opts.onTick) || null;
    const t0 = Date.now();
    const out = new Map();
    const miss = new Map();   // running 消失但产物没涨的次数：连续几次才认失败

    for (;;) {
      let live = 0;
      jobs.forEach((job) => {
        if (out.has(job.id)) return;
        const n = findNodeIn(s, job.id);
        const busy = !!(s.running && s.running[job.id]);
        const pr = probeOut(n);
        if (busy) { live += 1; miss.delete(job.id); return; }
        if (pr.count > job.base.count || (pr.url && pr.url !== job.base.url)) {
          out.set(job.id, { node_id: job.id, name: job.name, ok: true, url: pr.url,
            added: Math.max(1, pr.count - job.base.count) });
          return;
        }
        if (pr.err) {
          out.set(job.id, { node_id: job.id, name: job.name, ok: false, error: pr.err });
          return;
        }
        /* 刚提交那一下 running 还没写进去属于正常抖动，连续几轮都「既不忙也没产物」
           才算失败——否则会把刚点下去的任务误判成失败。 */
        const m = (miss.get(job.id) || 0) + 1;
        miss.set(job.id, m);
        if (m >= 3) {
          out.set(job.id, { node_id: job.id, name: job.name, ok: false,
            error: '任务结束了但没有新产物（多半是页面拦下或生成失败）' });
        }
      });
      if (onTick) {
        const rowsNow = [...out.values()];
        onTick({ done: rowsNow.filter((r) => r.ok).length,
          failed: rowsNow.filter((r) => !r.ok).length,
          pending: jobs.length - rowsNow.length, total: jobs.length });
      }
      if (out.size >= jobs.length) break;
      if (state.aborted) break;
      const spent = Date.now() - t0;
      if (spent > limit) break;
      /* 前两秒快问、之后放慢：图片有时十几秒就回来，用 900ms 起步会让卡片
         每次都慢半拍；而几分钟的长任务没必要一直高频打转。 */
      await wait(spent < 2000 ? 300 : WAIT_TICK);
    }

    const rows = jobs.map((job) => out.get(job.id)).filter(Boolean);
    return {
      done: rows.filter((r) => r.ok),
      failed: rows.filter((r) => !r.ok),
      pending: jobs.filter((job) => !out.has(job.id)).map((job) => ({ node_id: job.id, name: job.name })),
      aborted: !!state.aborted,
      timedOut: Date.now() - t0 > limit,
    };
  }

  /* 等出片的进度回写：步骤卡片是异步等待期间唯一的反馈。
     没有它，用户看到的就只有「执行中」三个字，干等十分钟。 */
  let stepReport = null;

  function reportWait(text) {
    if (stepReport) stepReport(text);
  }

  /* 把一轮等待压成一句话：「等出片 · 2/5 好 · 3 个还在跑 · 12s」 */
  function waitLine(prefix, counts, t0) {
    const secs = Math.round((Date.now() - t0) / 1000);
    const parts = [prefix];
    if (counts.done) parts.push(`${counts.done}/${counts.total} 好`);
    const live = counts.pending || 0;
    if (live) parts.push(`${live} 个还在跑`);
    if (counts.failed) parts.push(`${counts.failed} 个失败`);
    parts.push(`${secs}s`);
    return parts.join(' · ');
  }

  /* ---- 流水线：执行在后端线程里，前端只负责「发起 / 查 / 表态」 ----------
     为什么工具不把 run 等到底：一步模型调用就可能几十秒，工具同步等会把
     整个对话卡住。等一小会儿只是为了「刚好停在确认点」时能当场把闸转述给用户。 */
  async function waitRun(id, ms) {
    const until = Date.now() + (ms || 0);
    let run = await apiJson(`${API}/pipeline-runs/${id}`);
    while (run.status === 'running' && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 400));
      run = await apiJson(`${API}/pipeline-runs/${id}`);
    }
    return run;
  }

  /* 回给模型的是摘要，不是整份 run：产物正文可能几万字，塞进上下文就把
     后面的推理挤没了。要看产物让模型用 node.get / 前端面板去看。 */
  function runSummary(run) {
    const out = {
      ok: run.status !== 'failed',
      run_id: run.id,
      pipeline: run.pipeline_name || run.pipeline_id || '',
      status: run.status,
      cursor: run.cursor,
      total: (run.steps || []).length,
      error: run.error || '',
      steps: (run.steps || []).map((x) => ({
        id: x.id, name: x.name, status: x.status, waiting: x.waiting || '',
        error: x.error || '',
        chars: x.artifacts && x.artifacts.chars ? x.artifacts.chars : 0,
      })),
    };
    const wait = run.waiting_step;
    if (wait) {
      out.waiting = {
        step_id: wait.id, name: wait.name, why: wait.waiting,
        note: (wait.gate && wait.gate.note) || '',
        groups: (wait.gate && wait.gate.groups) || [],
      };
    }
    return out;
  }

  /* 取一条任务详情（task_get 与自动挂回共用；接口返回 {task, result} 与扁平两种都认） */
  async function taskById(id) {
    try {
      const one = await apiJson(`${API}/gen/tasks/${encodeURIComponent(id)}`);
      return Object.assign({}, one.task || one, one.result || {});
    } catch (err) { return null; }
  }

  /* 把一个已成功的服务端任务写进它的节点（节点缺了/类型不支持就如实报原因） */
  function mountTask(s, merged) {
    const rows = mountTaskRows(merged);
    if (!rows.length) return { mounted: 0, reason: '任务没有产物' };
    const nodeId = String((merged && merged.node_id) || '').trim();
    const node = nodeId ? (s.nodes || []).find((x) => x.id === nodeId) : null;
    if (!node) return { mounted: 0, reason: '找不到对应节点', node_id: nodeId };
    const kind = outKind(node);
    if (!kind) return { mounted: 0, reason: '节点类型挂不了产物', node_id: nodeId };
    const added = mountRows(s, node, kind, rows);
    return { mounted: added, node_id: nodeId, url: rows[rows.length - 1].url };
  }

  /* 自动挂回：把本轮 generation_submit 成功、且账本已 succeeded 的任务产物写进对应节点。
     没成功的任务号留在 state.autoMount 下一轮再试（最多 40 个）。 */
  async function autoMount(s, tokens) {
    const mounted = [];
    const skipped = [];
    const pending = [];
    if (!s || !s.canvasId || !tokens.length) return { mounted, skipped };
    try {
      const data = await apiJson(`${API}/gen/tasks?canvas_id=${encodeURIComponent(s.canvasId)}&limit=50`);
      const bySid = new Map();
      ((data && data.tasks) || []).forEach((r) => {
        const sid = String((r && r.snapshot_id) || '').trim();
        if (sid) bySid.set(sid, r);
      });
      for (const token of tokens) {
        let row = bySid.get(String(token || '')) || null;
        if (!row) {
          try {
            const one = await apiJson(`${API}/gen/tasks/${encodeURIComponent(token)}`);
            row = Object.assign({}, one.task || one, one.result || {});
          } catch (err) { row = null; }
        }
        if (!row) continue;
        const st = String(row.status || '');
        if (st !== 'succeeded' && st !== 'completed') { pending.push(token); continue; }
        const res = mountTask(s, row);
        if (res.node_id) mounted.push({ task_id: token, node_id: res.node_id, added: res.mounted || 0, url: res.url || '' });
        else if (res.reason === '找不到对应节点') skipped.push({ task_id: token, node_id: res.node_id || '', reason: res.reason });
      }
      state.autoMount = pending.slice(-40);
      if (mounted.length) commit(s);
      return { mounted, skipped };
    } catch (err) {
      state.autoMount = tokens.slice(-40);
      return { mounted: [], skipped: [] };
    }
  }

  /* 收尾挂回：把本轮 generation_submit 已成功的任务产物写进节点。
     任务成功但账本没记节点、或节点已被删时，最终一轮补一个按产物类型判定的节点再挂，
     保证画布上一定能看到产物；过程写进流水（notice），用户看得见。 */
  async function flushAutoMount(msg, finalPass) {
    const tokens = Array.isArray(state.autoMount) ? state.autoMount.slice() : [];
    if (!tokens.length) return;
    const s = st();
    if (!s) return;
    const note = [];
    const still = [];
    let addedTotal = 0;
    for (const token of tokens) {
      const row = await taskById(token);
      if (!row) continue;
      const stt = String(row.status || '');
      if (stt !== 'succeeded' && stt !== 'completed') { still.push(token); continue; }
      const rows = mountTaskRows(row);
      if (!rows.length) continue;
      let node = String(row.node_id || '').trim()
        ? (s.nodes || []).find((x) => x.id === String(row.node_id)) : null;
      if (node && !outKind(node)) node = null;
      let made = false;
      if (!node) {
        if (!finalPass) { still.push(token); continue; }   /* 等最终一轮再补节点 */
        const raw = mediaKindOf(rows[0].url);
        node = createNodeLocal(s, raw === 'audio' ? 'audio' : raw,
          { name: `任务产物 · ${String(token).slice(-6)}` });
        made = true;
      }
      const kind = outKind(node);
      const added = kind ? mountRows(s, node, kind, rows) : 0;
      if (made && added === 0) {
        /* 新建了节点却没挂上任何产物（节点类型不支持）：不留空壳 */
        const i = (s.nodes || []).indexOf(node);
        if (i >= 0) s.nodes.splice(i, 1);
        continue;
      }
      addedTotal += added;
      if (added > 0) commit(s);
    }
    state.autoMount = still.slice(-40);
    if (addedTotal > 0) {
      note.push(`已自动挂回 ${addedTotal} 条产物到画布节点`);
      try { toast(`已挂回 ${addedTotal} 条产物`); } catch (err) { /* 无 toast 钩子 */ }
    }
    if (note.length && msg) {
      try { pushNotice(msg, note.join('；')); renderMessages(); } catch (err) { /* 渲染失败不影响 */ }
    }
  }

  async function runTool(name, args) {
    args = args || {};
    const s = st();
    if (!s) throw new Error('画布尚未载入');
    switch (name) {
      case 'canvas.stats': {
        const counts = {};
        (s.nodes || []).forEach((n) => { counts[n.type] = (counts[n.type] || 0) + 1; });
        return { ok: true, title: (s.canvas && s.canvas.title) || '', nodes: (s.nodes || []).length,
          connections: (s.connections || []).length, counts, selected: s.selId || '' };
      }
      case 'canvas.create': {
        const title = String(args.title || args.name || '画布').trim() || '画布';
        const body = { title, kind: 'h3' };
        if (args.project) body.project = String(args.project);
        const data = await postJson(`${API}/canvases`, body);
        const c = (data && data.canvas) || {};
        if (!c.id) throw new Error('未能创建新画布');
        const url = `/h3/${encodeURIComponent(c.id)}`;
        return { ok: true, canvas_id: c.id, title: c.title || title, url,
          summary: `已新建画布「${c.title || title}」` };
      }
      case 'node.list': {
        const q = String(args.query || '').toLowerCase();
        const limit = Math.min(60, Math.max(1, Number(args.limit) || 30));
        const list = (s.nodes || []).filter((n) => (!args.type || n.type === args.type)
          && (!q || `${n.id} ${nodeName(n)} ${promptOf(n)}`.toLowerCase().includes(q)));
        return { ok: true, total: list.length,
          nodes: list.slice(0, limit).map((n) => ({ id: n.id, type: n.type, name: nodeName(n),
            x: Math.round(n.x || 0), y: Math.round(n.y || 0),
            prompt: String(promptOf(n)).slice(0, 200) })) };
      }
      case 'node.get':
        return { ok: true, node: nodeDetail(resolveNode(args), s) };
      case 'asset.search': {
        const q = String(args.query || '').trim();
        if (!q) throw new Error('query 必填');
        const url = `${API}/assets?q=${encodeURIComponent(q)}&limit=${Math.min(30, Number(args.limit) || 12)}`
          + (args.kind ? `&kind=${encodeURIComponent(args.kind)}` : '');
        const data = await apiJson(url);
        return { ok: true, total: (data.assets || []).length,
          assets: (data.assets || []).map((a) => ({ id: a.id, name: a.name, kind: a.kind, url: a.url })) };
      }
      case 'prompt.set': {
        if (typeof args.text !== 'string') throw new Error('text 必填');
        const n = resolveNode(args);
        if (h3()) h3().setPromptOf(n, args.text);
        else if (n.type === 'prompt') n.text = args.text;
        else n.prompt = args.text;
        commit(s);
        return { ok: true, node_id: n.id, length: args.text.length };
      }
      case 'prompt.append': {
        if (typeof args.text !== 'string') throw new Error('text 必填');
        const n = resolveNode(args);
        const next = `${promptOf(n)}${promptOf(n) ? '\n' : ''}${args.text}`;
        if (h3()) h3().setPromptOf(n, next);
        else if (n.type === 'prompt') n.text = next;
        else n.prompt = next;
        commit(s);
        return { ok: true, node_id: n.id, length: next.length };
      }
      case 'node.create': {
        /* 一次建多个：模型常把「两个镜头」写成 {nodes: [...]} 一个调用（2026-12-05
           DeepSeek 网页版实测），而契约是单节点。只认单节点时整条指令被吞掉——
           参数里没有 node_type，就建出一个空提示词节点。这里把 nodes 展开成
           多次建节点，返回值仍保留单节点的形状（node_id / type / x / y）。 */
        const specs = Array.isArray(args.nodes) && args.nodes.length
          ? args.nodes.filter((one) => one && typeof one === 'object') : [args];
        if (!specs.length) throw new Error('node.create 需要节点参数');
        const made = specs.map((one) => {
          /* 自定义节点（视频合成台这类 runtime.driver=http 的类型）不在四类基线节点里，
             但它们是「往目录加一条就上架」的：助手要能建，否则合成台只能手点菜单，
             「AI 驱动画布」在拼接这一步就断链。type_id 优先，认不出来再退回基线四类。 */
          const typeId = String(one.type_id || '').trim();
          if (typeId) {
            const ext = window.__extNodes;
            if (!ext || typeof ext.create !== 'function') throw new Error('本机没有自定义节点能力');
            const node = ext.create(typeId, { x: Number(one.x), y: Number(one.y) });
            if (!node) throw new Error('建不出自定义节点：' + typeId);
            return node;
          }
          const type = ['prompt', 'image', 'video', 'audio', 'asset'].includes(one.node_type)
            ? one.node_type : 'prompt';
          const n = createNodeLocal(s, type, one);
          const at = { x: Number(one.x ?? n.x), y: Number(one.y ?? n.y) };
          if (Number.isFinite(at.x)) n.x = Math.round(at.x);
          if (Number.isFinite(at.y)) n.y = Math.round(at.y);
          return n;
        });
        commit(s);
        /* 返回值带上提示词回执：模型建完节点常为了确认「文字真的写进去了」
           连开两三轮 node.get，把工具预算与 token 全烧在读回显上（2026-12-12
           六套衣服：两轮 node.get×3 之后正好撞上轮次上限，生成一步没跑）。
           给字数与前 120 字，它一轮就能确认，不必再读。 */
        if (made.length === 1) {
          const n = made[0];
          return { ok: true, node_id: n.id, type: n.type, x: n.x, y: n.y,
            chars: promptOf(n).length, prompt: promptOf(n).slice(0, 120) };
        }
        return { ok: true, nodes: made.map((n) => ({ id: n.id, type: n.type, x: n.x, y: n.y,
          chars: promptOf(n).length })),
        node_ids: made.map((n) => n.id), note: '已建 ' + made.length + ' 个节点' };
      }
      case 'node.move': {
        const items = Array.isArray(args.nodes)
          ? args.nodes
          : [{ id: args.node_id, x: args.x, y: yArg(args), dx: args.dx, dy: args.dy }];
        if (!items.length) throw new Error('node.move 需要 node_id 或 nodes');
        const moved = [];
        for (const item of items) {
          const n = (s.nodes || []).find((x) => x.id === String(item.id));
          if (!n) throw new Error(`找不到节点 ${item.id}`);
          if (Number.isFinite(Number(item.x))) n.x = Math.round(Number(item.x));
          if (Number.isFinite(Number(item.y))) n.y = Math.round(Number(item.y));
          if (Number.isFinite(Number(item.dx))) n.x = Math.round(Number(n.x || 0) + Number(item.dx));
          if (Number.isFinite(Number(item.dy))) n.y = Math.round(Number(n.y || 0) + Number(item.dy));
          moved.push({ id: n.id, x: Math.round(n.x || 0), y: Math.round(n.y || 0) });
        }
        commit(s);
        return { ok: true, moved };
      }
      case 'node.rename': {
        const n = resolveNode(args);
        /* 用户可见名唯一落在 n.title（手动「重命名 / 分类」弹窗、资产插入都写它）；
           n.name 只是上传文件名/建节点时的回退字段，素材卡的 nodeTitle 还优先取
           images[0].name。以前这里写 n.name，AI 改完名字卡片照旧显示原名，
           看似「没生效、要刷新」（2026-12-15 用户实测）。 */
        const name = String(args.name || '').trim();
        if (name) n.title = name.slice(0, 24);
        else delete n.title;
        commit(s);
        return { ok: true, node_id: n.id, name: nodeName(n) };
      }
      case 'node.connect': {
        const from = String(args.from || '');
        const to = String(args.to || '');
        if (!from || !to) throw new Error('from / to 必填');
        const missing = [from, to].filter((id) => !(s.nodes || []).some((n) => n.id === id));
        /* 报错要能自愈：模型常在「建节点 + 连线」同一轮里把新节点 id 写成占位符
           （<新节点id> / new_node）。只说「不是画布上的节点」，它下一轮只能瞎猜；
           把最近建的 id 直接给它，一次就能改对。 */
        if (missing.length) {
          const last = (s.nodes || []).slice(-1)[0];
          throw new Error(`节点 ${missing.join(' / ')} 不在画布上`
            + (last ? `；最近新建的节点是 ${last.id}（node.create 的返回值里就有）` : ''));
        }
        if (!(s.connections || []).some((c) => c.from === from && c.to === to)) {
          s.connections.push({ id: uid() + '_c', from, to });
        }
        commit(s);
        return { ok: true, from, to };
      }
      case 'node.focus': {
        const n = resolveNode(args);
        s.selId = n.id;
        try { if (h3() && h3().focusNode) h3().focusNode(n.id); } catch (err) { /* 视图钩子缺失 */ }
        return { ok: true, node_id: n.id };
      }
      case 'node.generate': {
        const n = resolveNode(args);
        if (s.running && s.running[n.id]) throw new Error('该节点正在生成中');
        s.panelId = n.id;
        s.selId = n.id;
        const btn = document.getElementById('runBtn');
        if (!btn) throw new Error('找不到生成入口（runBtn）');
        const base = probeOut(n);
        btn.click();
        /* 默认**不等待**：live bridge 的 clickGenerate 内部就调这个工具，
           默认等会变成「它等它自己」，一路挂到超时。要产物就显式写 wait:true。 */
        const flag = args.wait;
        const secs = (flag === undefined || flag === null || flag === false || flag === 0)
          ? 0 : waitSeconds(args, WAIT_DEFAULT);
        if (!secs) return { ok: true, node_id: n.id, note: '已触发上游生成按钮' };
        const t0 = Date.now();
        const w = await waitRuns(s, [{ id: n.id, name: nodeName(n), base }],
          { wait: secs, onTick: (c) => reportWait(waitLine('等出片', c, t0)) });
        const hit = w.done[0];
        if (hit) {
          return { ok: true, node_id: n.id, status: 'done', url: hit.url,
            note: '出片了', aborted: w.aborted };
        }
        const bad = w.failed[0];
        if (bad) {
          return { ok: false, node_id: n.id, status: 'failed', error: bad.error,
            aborted: w.aborted };
        }
        return { ok: true, node_id: n.id, status: 'pending', aborted: w.aborted,
          timed_out: w.timedOut, note: '还在跑，先别声称已经出片' };
      }
      case 'node.delete': {
        const n = resolveNode(args);
        const id = n.id;
        s.nodes = (s.nodes || []).filter((x) => x.id !== id);
        s.connections = (s.connections || []).filter((c) => c.from !== id && c.to !== id);
        if (s.selId === id) s.selId = '';
        if (s.panelId === id) s.panelId = '';
        commit(s);
        return { ok: true, node_id: id, note: '已删除（画布有备份，可重新打开恢复）' };
      }
      /* ---------------- 批量编排 ----------------
         这 6 个工具在系统提示、TOOL_GROUPS、中文标签里挂了很久，但执行器一直
         没接线：模型照着「拆镜头 → 一次建链 → 统一参数 → 批量生图」走，
         第 2 步就撞「未知工具」。壳立好了肉没填，模型只会许下做不到的承诺。 */
      case 'node.set_params': {
        const ids = (Array.isArray(args.node_ids) && args.node_ids.length
          ? args.node_ids : [args.node_id]).map(String).filter(Boolean);
        if (!ids.length) throw new Error('node_ids 必填');
        const params = args.params && typeof args.params === 'object'
          ? Object.assign({}, args.params) : {};
        const unknown = Object.keys(params).filter((k) => !PARAM_KEYS.includes(k));
        // 换模型前把目录拉齐：否则 known 恒为 null，编造的 id 会被静默写进节点。
        if (params.model != null) await ensureVideoModels();
        const changed = [];
        ids.forEach((id) => {
          const n = findNodeIn(s, id);
          if (params.model != null) {
            const want = String(params.model).trim();
            const known = modelIdsFor(n);
            /* 短名要认：目录里的 id 带来源前缀（custom/h3-flf2v），而模型和用户
               嘴里说的都是 h3-flf2v。只认全长 id 时，助手一次消息里写的四个动作
               会卡在这一步，后面的连线与生成全都不发生（2026-11-23 现场）。 */
            const hit = !want ? '' : ((known && known.includes(want)) ? want
              : ((known && known.find((k) => String(k).split('/').pop() === want)) || ''));
            if (want && known && !hit) {
              throw new Error(`${n.type === 'image' ? '图片' : '视频'}模型目录里没有「${want}」，`
                + `可用：${known.slice(0, 6).join(' / ')}`);
            }
            if (hit) params.model = hit;
          }
          const applied = applyParams(n, params);
          if (Object.keys(applied).length) changed.push({ id: n.id, params: applied });
        });
        if (!changed.length) {
          throw new Error(`没有可改的字段：只认 ${PARAM_KEYS.join(' / ')}`
            + (unknown.length ? `（收到 ${unknown.join(', ')}）` : ''));
        }
        commit(s);
        return { ok: true, count: changed.length, changed, ignored: unknown };
      }
      case 'node.copy': {
        const ids = (Array.isArray(args.node_ids) && args.node_ids.length
          ? args.node_ids : [args.node_id]).map(String).filter(Boolean);
        if (!ids.length) throw new Error('node_ids 必填');
        const count = Math.min(8, Math.max(1, Number(args.count) || 1));
        const dx = Number.isFinite(Number(args.dx)) ? Number(args.dx) : 48;
        const dy = Number.isFinite(Number(args.dy)) ? Number(args.dy) : 48;
        const srcs = ids.map((id) => findNodeIn(s, id));
        const made = [];
        for (let round = 0; round < count; round += 1) {
          const map = {};
          srcs.forEach((src) => {
            /* 深拷一份：节点上挂着 segments / images / 参数，浅拷会让两份共用一个数组，
               改副本的时长连原件一起变。 */
            const clone = JSON.parse(JSON.stringify(src));
            clone.id = uid() + '_n';
            clone.x = Math.round((Number(src.x) || 0) + dx * (round + 1));
            clone.y = Math.round((Number(src.y) || 0) + dy * (round + 1));
            s.nodes.push(clone);
            map[src.id] = clone.id;
            made.push(clone.id);
          });
          /* 只复制「两端都在这一批里」的连线。把外部上游也连过来会凭空多出
             一串参考关系（复制出来的图突然以别人的素材为首帧），比不连更糟。 */
          (s.connections || []).slice().forEach((c) => {
            if (map[c.from] && map[c.to]) {
              s.connections.push({ id: uid() + '_c', from: map[c.from], to: map[c.to] });
            }
          });
        }
        commit(s);
        return { ok: true, copied: made.length, node_ids: made };
      }
      case 'node.group': {
        const ids = (Array.isArray(args.node_ids) && args.node_ids.length
          ? args.node_ids : [args.node_id]).map(String).filter(Boolean);
        if (!ids.length) throw new Error('node_ids 必填');
        ids.forEach((id) => findNodeIn(s, id));
        if (!s.canvas) throw new Error('画布还没载入，暂不能分组');
        /* 分组只写在 settings.canvasGroups 里（服务端 save_nodes 只透传 settings），
           节点对象一字不改——这是 canvas-groups.js 定的唯一真源，别另起一份。 */
        const settings = (s.canvas.settings = s.canvas.settings || {});
        const groups = Array.isArray(settings.canvasGroups)
          ? settings.canvasGroups : (settings.canvasGroups = []);
        const name = String(args.name || `分组 ${groups.length + 1}`);
        groups.forEach((g) => {
          g.nodeIds = (g.nodeIds || []).filter((id) => !ids.includes(id));
        });
        for (let i = groups.length - 1; i >= 0; i -= 1) {
          if (!(groups[i].nodeIds || []).length) groups.splice(i, 1);
        }
        const COLORS = ['#6f8dff', '#39b98a', '#e79a3c', '#b483ff', '#ef6b8a', '#3fb6d8'];
        const used = groups.map((g) => String(g.color || ''));
        const color = COLORS.find((c) => !used.includes(c)) || COLORS[groups.length % COLORS.length];
        const group = { id: uid(), name, color, nodeIds: ids.slice(), ts: Date.now() };
        groups.push(group);
        /* 组框的绘制归 canvas-groups.js：自己不画，只让它重算一次包围盒 */
        try { if (window.__grp && window.__grp.sync) window.__grp.sync(); } catch (err) { /* 组件未加载 */ }
        commit(s);
        return { ok: true, group_id: group.id, name, count: ids.length };
      }
      case 'assets.save': {
        const ids = (Array.isArray(args.node_ids) && args.node_ids.length
          ? args.node_ids : [args.node_id || s.selId]).map(String).filter(Boolean);
        if (!ids.length) throw new Error('node_ids 必填（或先选中一个节点）');
        const saved = [];
        const skipped = [];
        for (const id of ids) {
          const n = findNodeIn(s, id);
          /* 产物地址三种来源都认：最终产物 / 生成结果首图 / 节点上的 images。
             都没有就是「还没出东西」，如实跳过，不要入库一条空记录。 */
          const first = (n.images || [])[0];
          const url = String((ab() && ab().nodeFinalUrl ? ab().nodeFinalUrl(n) : '')
            || n.finalUrl || urlOf(first) || '');
          if (!url) { skipped.push({ node_id: id, reason: '还没有产物' }); continue; }
          const body = { url, prompt: promptOf(n).slice(0, 4000), source: 'canvas',
            name: nodeName(n) || undefined, tags: Array.isArray(args.tags) ? args.tags : [] };
          const data = await postJson(`${API}/hooks/capture`, body);
          const asset = data.asset || {};
          saved.push({ node_id: id, asset_id: data.id || asset.id || '', url: data.url || asset.url || url });
        }
        if (!saved.length) throw new Error('这些节点都还没有产物，没什么可存的');
        return { ok: true, saved, skipped };
      }
      case 'node.generate_many': {
        const ids = (Array.isArray(args.node_ids) && args.node_ids.length
          ? args.node_ids : [args.node_id]).map(String).filter(Boolean);
        if (!ids.length) throw new Error('node_ids 必填');
        const rows = [];
        const jobs = [];
        const t0 = Date.now();
        /* 一个个提交：生成入口读的是 state.panelId，同时点等于用同一个面板互相覆盖
           （页面上也只有 #runBtn 一个按钮）。提交完再统一等，别边提边等。 */
        for (const id of ids) {
          const n = findNodeIn(s, id);
          const base = probeOut(n);
          const out = await startOne(s, n);
          rows.push({ node_id: n.id, name: nodeName(n), ok: out.ok, note: out.note || '已排队' });
          if (out.ok) jobs.push({ id: n.id, name: nodeName(n), base });
        }
        commit(s);
        const queued = rows.filter((r) => r.ok).length;
        const secs = waitSeconds(args, WAIT_DEFAULT);
        if (!secs || !jobs.length) {
          return { ok: queued > 0, queued, failed: rows.length - queued, rows };
        }
        const w = await waitRuns(s, jobs, { wait: secs,
          onTick: (c) => reportWait(waitLine('等出片', c, t0)) });
        const byId = new Map(w.done.concat(w.failed).map((r) => [r.node_id, r]));
        rows.forEach((row) => {
          const hit = byId.get(row.node_id);
          if (hit && hit.ok) { row.status = 'done'; row.url = hit.url; }
          else if (hit) { row.status = 'failed'; row.error = hit.error; }
          else if (row.ok) row.status = 'pending';
        });
        return { ok: queued > 0, queued, failed: rows.length - queued, rows,
          done: w.done.length, missing: rows.length - w.done.length,
          timed_out: w.timedOut, aborted: w.aborted };
      }
      case 'flow.batch': {
        const shots = Array.isArray(args.shots) ? args.shots : [];
        if (!shots.length) throw new Error('shots 不能为空（每项至少要有 prompt）');
        if (shots.length > 24) throw new Error('一次最多 24 个镜头，多了请分两批');
        let stages = (Array.isArray(args.stages) ? args.stages : [])
          .map(String).filter((x) => x === 'image' || x === 'video');
        /* 没写 stages = 只建视频节点（老口径）；写 ['image','video'] 才是首帧 + 成片两段 */
        if (!stages.length) stages = ['video'];
        const hasImage = stages.includes('image');
        const spot = batchAnchor(s, hasImage, shots.length);
        const baseX = Math.round(Number.isFinite(Number(args.x)) ? Number(args.x) : spot.x);
        const baseY = Math.round(Number.isFinite(Number(args.y)) ? Number(args.y) : spot.y);
        const refs = (Array.isArray(args.reference_ids) ? args.reference_ids : [])
          .map(String).filter((id) => (s.nodes || []).some((n) => n.id === id));
        const made = [];
        shots.forEach((shot, i) => {
          const text = String((shot && shot.prompt) || '').trim();
          if (!text) throw new Error(`第 ${i + 1} 个镜头缺 prompt`);
          const name = String(shot.name || `镜头 ${i + 1}`);
          const rowY = Math.round(baseY + i * 340);
          let imageNode = null;
          if (hasImage) {
            imageNode = createNodeLocal(s, 'image', { text, name: `${name} · 首帧` });
            imageNode.x = baseX;
            imageNode.y = rowY;
          }
          /* 提示词必须写在生成节点自己身上：上游的提示词卡只是草稿，不参与生成。 */
          const videoNode = createNodeLocal(s, 'video', hasImage ? { name } : { text, name });
          if (hasImage) {
            if (h3()) h3().setPromptOf(videoNode, text);
            else videoNode.prompt = text;
          }
          videoNode.x = Math.round(baseX + (hasImage ? 470 : 0));
          videoNode.y = rowY;
          if (imageNode) linkNodes(s, imageNode.id, videoNode.id);
          refs.forEach((id) => linkNodes(s, id, (imageNode || videoNode).id));
          const params = {};
          if (shot.duration != null) params.duration = shot.duration;
          if (shot.aspectRatio) params.aspectRatio = shot.aspectRatio;
          if (Object.keys(params).length) {
            applyParams(videoNode, params);
            if (imageNode) applyParams(imageNode, { aspectRatio: params.aspectRatio });
          }
          made.push({ name, image_id: imageNode ? imageNode.id : '',
            video_id: videoNode.id, prompt: text.slice(0, 40) });
        });
        commit(s);
        const view = frameNodes(s, made.map((row) => findNodeIn(s, row.video_id))
          .concat(made.filter((row) => row.image_id).map((row) => findNodeIn(s, row.image_id))));
        let queued = 0;
        const t0 = Date.now();
        const secs = waitSeconds(args, WAIT_DEFAULT);
        let ran = null;
        const fails = [];   // 每条失败都要带原因：只说「有几个没出」等于没说
        if (args.auto_run) {
          /* 有首帧阶段就先跑首帧：视频节点此时还没有上游图，
             一起提交会被页面按「缺参考」拦掉。 */
          const stage1 = [];
          for (const row of made) {
            const node = findNodeIn(s, row.image_id || row.video_id);
            row.first_id = node.id;
            const base = probeOut(node);
            const out = await startOne(s, node);
            row.first_ok = !!out.ok;
            if (out.ok) { queued += 1; stage1.push({ id: node.id, name: row.name, base }); }
          }
          if (secs && stage1.length) {
            const w1 = await waitRuns(s, stage1, { wait: secs,
              onTick: (c) => reportWait(waitLine(hasImage ? '等首帧' : '等出片', c, t0)) });
            const hit1 = new Map(w1.done.map((r) => [r.node_id, r]));
            const bad1 = new Map(w1.failed.map((r) => [r.node_id, r]));
            made.forEach((row) => {
              const hit = hit1.get(row.first_id);
              const bad = bad1.get(row.first_id);
              if (hit) {
                if (row.image_id) row.image_url = hit.url; else row.video_url = hit.url;
                row.state = row.image_id ? '首帧好' : '出片';
              } else if (bad) {
                row.state = '没出片';
                row.error = bad.error;
                fails.push({ name: row.name, node_id: row.first_id, error: bad.error });
              } else if (row.first_ok) row.state = '没出片（还在跑）';
            });
            /* 首帧回来了就接着跑成片：整条链在**一次调用**里走完，
               否则用户还得再说一句「继续」，那就不算闭环。 */
            if (hasImage && stages.includes('video') && w1.done.length) {
              const stage2 = [];
              for (const hit of w1.done) {
                const row = made.find((r) => r.image_id === hit.node_id);
                if (!row) continue;
                const vnode = findNodeIn(s, row.video_id);
                const base = probeOut(vnode);
                const out = await startOne(s, vnode);
                if (out.ok) stage2.push({ id: vnode.id, name: row.name, base });
                else row.state = '成片没起来';
              }
              if (stage2.length) {
                const w2 = await waitRuns(s, stage2, { wait: secs,
                  onTick: (c) => reportWait(waitLine('等成片', c, t0)) });
                const hit2 = new Map(w2.done.map((r) => [r.node_id, r]));
                const bad2 = new Map(w2.failed.map((r) => [r.node_id, r]));
                made.forEach((row) => {
                  const hit = hit2.get(row.video_id);
                  const bad = bad2.get(row.video_id);
                  if (hit) { row.video_url = hit.url; row.state = '成片好'; }
                  else if (bad) {
                    row.state = '成片没出';
                    row.error = bad.error;
                    fails.push({ name: row.name, node_id: row.video_id, error: bad.error });
                  } else if (row.state === '首帧好') row.state = '成片还在跑';
                });
                ran = { first: w1.done.length, video: w2.done.length, queued,
                  pending: w1.pending.length + w2.pending.length,
                  timedOut: w1.timedOut || w2.timedOut, aborted: w1.aborted || w2.aborted };
              } else {
                ran = { first: w1.done.length, video: 0, queued,
                  pending: w1.pending.length, timedOut: w1.timedOut, aborted: w1.aborted };
              }
            } else {
              ran = { first: w1.done.length, video: 0, queued,
                pending: w1.pending.length, timedOut: w1.timedOut, aborted: w1.aborted };
            }
          }
        }
        const madeGood = made.filter((row) => row.state === '成片好' || row.state === '出片').length;
        return { ok: true, count: made.length, shots: made, stages, view,
          auto_run: queued, ran, made: madeGood, failed: fails,
          aborted: !!(ran && ran.aborted),
          note: !args.auto_run ? ''
            : (ran ? (ran.timedOut ? '等到超时，还没全出片；剩下的还在跑'
              : (madeGood >= made.length ? ''
                : (fails.length ? '有镜头没出片：' + fails[0].error
                  : '还有镜头在跑，没等到产物')))
              : (hasImage && stages.includes('video')
                ? '首帧已排队，视频等图回来再跑' : '')) };
      }
      case 'sys.check': {
        /* agent 自诊断（学 dsh 的 deploy_check）：后端聚合执行端状态 + 最近失败任务，
           每条问题带修法。生成异常时模型先调这个，不再空口道歉。 */
        const lim = Math.min(10, Math.max(1, Number(args.limit) || 3));
        return await apiJson(`${API}/agents/syscheck?limit=${lim}`);
      }
      case 'h3.lint': {
        /* 出稿后的确定性体检：不花模型 token，也不改画布。
           只回 FAIL/WARN 的条数与前若干条，整份 detail 太长约模型也读不完。 */
        const text = String(args.text || '');
        if (!text.trim()) throw new Error('text 必填');
        const body = { text };
        if (args.duration != null && args.duration !== '') body.duration = Number(args.duration);
        if (args.aspect) body.aspect = String(args.aspect);
        const data = await postJson(`${API}/h3/lint`, body);
        return { ok: data.ok !== false, title: data.headline || '机检完成',
          summary: data.headline || '', counts: data.counts || {},
          fails: (data.fails || []).slice(0, 12),
          warns: (data.warns || []).slice(0, 12) };
      }
      case 'skill.files': {
        /* 技能包的文件清单：上下文里只有索引（包名 + 入口），正文要先知道路径才读得到。 */
        const pack = String(args.pack || '').trim();
        if (!pack) throw new Error('pack 必填（技能包 id）');
        const data = await apiJson(`${API}/prompt-skills/packs/${encodeURIComponent(pack)}/files`);
        const rows = data.files || [];
        return { ok: true, title: `列技能包 ${pack}`,
          summary: `共 ${data.total || rows.length} 个文件`,
          files: rows.slice(0, 200) };
      }
      case 'skill.read': {
        /* 分页读原文：content 一字不改，只切页。next_cursor 非空就接着读，
           游标绑了内容指纹，文件被改过会直接失效（不会把两版拼成一页）。 */
        const pack = String(args.pack || '').trim();
        const path = String(args.path || '').trim();
        if (!pack || !path) throw new Error('pack 与 path 必填');
        const body = { path };
        if (args.cursor) body.cursor = String(args.cursor);
        if (args.limit) body.limit = Number(args.limit);
        const data = await postJson(`${API}/prompt-skills/packs/${encodeURIComponent(pack)}/read`, body);
        const text = String(data.content || '');
        return { ok: true, title: `读 ${pack}/${data.path || path}`,
          summary: `${data.offset || 0}–${(data.offset || 0) + text.length} / ${data.chars || 0} 字`
            + (data.complete ? '（已读完）' : '（还有后续页，带 next_cursor 接着读）'),
          content: text, next_cursor: data.next_cursor || '', complete: !!data.complete };
      }
      case 'pipeline.start': {
        /* 一次执行 = 从这一步跑到那一步：不填 = 整跑，填 only_step = 只跑一步，
           填 stop_after = 跑到这步为止。不另开「跑下一步」的工具，
           否则三种意图要三套停止条件，迟早长歪。 */
        const pid = String(args.pipeline_id || '').trim();
        if (!pid) throw new Error('pipeline_id 必填（取 /pipelines 里配好的流程 id）');
        if (!state.canvasId) throw new Error('当前没有画布：流水线必须挂在某张画布上');
        const made = await postJson(`${API}/pipeline-runs`, {
          pipeline_id: pid, canvas_id: state.canvasId,
          source: String(args.source || ''),
        });
        const only = String(args.only_step || '').trim();
        await postJson(`${API}/pipeline-runs/${made.run.id}/start`, {
          only_step: only,
          stop_after: only ? '' : String(args.stop_after || '').trim(),
        });
        // 把面板拉起来：执行在后端线程，用户能不能「看见过程」全靠这块面板。
        // 不自动打开的话，工具卡一收起，屏幕上就只剩「执行中」三个字。
        if (window.__runPanel) window.__runPanel.open(made.run.id);
        const run = await waitRun(made.run.id, 2500);
        return runSummary(run);
      }
      case 'pipeline.status': {
        const id = String(args.run_id || '').trim();
        if (id) {
          const run = await apiJson(`${API}/pipeline-runs/${id}`);
          if (window.__runPanel) window.__runPanel.open(id);
          return runSummary(run);
        }
        if (!state.canvasId) throw new Error('当前没有画布；要查具体执行请给 run_id');
        const lim = Math.min(20, Math.max(1, Number(args.limit) || 5));
        const data = await apiJson(
          `${API}/pipeline-runs?canvas_id=${encodeURIComponent(state.canvasId)}&limit=${lim}`);
        return { ok: true, runs: (data.runs || []).map((r) => ({
          run_id: r.id, pipeline: r.pipeline_name || '', status: r.status,
          cursor: r.cursor, total: r.total, error: r.error || '',
          waiting: r.waiting_step
            ? { step_id: r.waiting_step.id, why: r.waiting_step.waiting,
                note: (r.waiting_step.gate && r.waiting_step.gate.note) || '' }
            : null,
        })) };
      }
      case 'pipeline.confirm': {
        const id = String(args.run_id || '').trim();
        const sid = String(args.step_id || '').trim();
        if (!id || !sid) throw new Error('run_id 与 step_id 都必填');
        const act = String(args.action || 'approve');
        if (['approve', 'keep', 'rerun'].indexOf(act) < 0) {
          throw new Error('action 只能是 approve / keep / rerun');
        }
        const body = { step_id: sid, action: act };
        if (args.edits && typeof args.edits === 'object') body.edits = args.edits;
        await postJson(`${API}/pipeline-runs/${id}/confirm`, body);
        return runSummary(await waitRun(id, 2500));
      }
      /* ---------------- 媒体工具（界面同一套实现） ----------------
         全部走「产物 = 新派生节点 + 连线，原素材不动」的 R2 口径。
         旋转/翻转/裁剪/截帧在本地（canvas 烘焙或后端 ffmpeg）几秒内完成；
         插帧/放大是 ComfyUI 任务：这里只回 task_id，跟结果用 generation_status。 */
      case 'media.op': {
        const op = String(args.op || '').trim();
        if (!MEDIA_OPS[op]) {
          throw new Error(`op 只能是 ${Object.keys(MEDIA_OPS).join(' / ')}`);
        }
        const mt = needMediaBridge();
        const n = resolveNode(args);
        if (mediaKindOfNode(n) !== 'image') throw new Error('旋转 / 翻转只支持图片节点（image / output）');
        if (!mediaUrlOf(n)) throw new Error('这个节点还没有图片');
        const made = await mt.runImageOp(n, op);
        if (!made) throw new Error('图片处理没有产出节点（看页面上的报错提示）');
        commit(s);
        return { ok: true, op, node_id: n.id, new_node_id: made.id, name: nodeName(made) };
      }
      case 'media.crop': {
        const rect = args.rect && typeof args.rect === 'object' ? args.rect : null;
        if (!rect) throw new Error('rect 必填：{ x, y, w, h }（原图像素坐标）');
        const mt = needMediaBridge();
        const n = resolveNode(args);
        if (mediaKindOfNode(n) !== 'image') throw new Error('裁剪只支持图片节点（image / output）');
        if (!mediaUrlOf(n)) throw new Error('这个节点还没有图片');
        const made = await mt.runCropOp(n, rect);
        if (!made) throw new Error('裁剪没有产出节点（看页面上的报错提示）');
        commit(s);
        return { ok: true, rect, node_id: n.id, new_node_id: made.id, name: nodeName(made) };
      }
      case 'media.frame': {
        const at = ['first', 'last', 'time'].includes(String(args.at)) ? String(args.at) : 'first';
        const seconds = Number(args.seconds);
        if (at === 'time' && !(seconds >= 0)) {
          throw new Error('at="time" 时必须给 seconds（原片时间轴上的秒数）');
        }
        const mt = needMediaBridge();
        const n = resolveNode(args);
        if (mediaKindOfNode(n) !== 'video') throw new Error('截帧只支持视频节点（minimax）');
        if (!mediaUrlOf(n)) throw new Error('这个节点还没有视频');
        const made = await mt.runFrameOp(n, at, seconds || 0);
        if (!made) throw new Error('截帧没有产出节点（看页面上的报错提示）');
        commit(s);
        return { ok: true, at, seconds: at === 'time' ? seconds : null,
          node_id: n.id, new_node_id: made.id, name: nodeName(made) };
      }
      case 'media.interpolate': {
        /* 与 __mt.interpolate 同口径：只认 2 / 3，越界落 2（不是夹到 3） */
        const mult = Number(args.multiplier) === 3 ? 3 : 2;
        const mt = needMediaBridge();
        const n = resolveNode(args);
        if (mediaKindOfNode(n) !== 'video') throw new Error('插帧只支持视频节点（minimax）');
        if (!mediaUrlOf(n)) throw new Error('这个节点还没有视频');
        /* interpolate 自己建占位节点并开始轮询（占位卡上有进度）；任务号在
           ph.pending.taskId 上，提交失败时它把占位撤掉并抛错。 */
        const ph = await mt.interpolate(n, mult);
        if (!ph || !ph.pending || !ph.pending.taskId) {
          throw new Error('插帧任务没起来（看页面上的报错提示）');
        }
        commit(s);
        return { ok: true, multiplier: mult, node_id: n.id, new_node_id: ph.id,
          task_id: ph.pending.taskId, name: nodeName(ph),
          note: '插帧已提交，进度在占位卡上；结果用 generation_status{task_id} 查' };
      }
      case 'media.upscale': {
        const scale = Number(args.scale) === 3 ? 3 : 2;
        const h = h3();
        if (!h || typeof h.submitVosr2 !== 'function') {
          throw new Error('放大通道没就绪（页面可能还是旧版，刷新画布再试）');
        }
        const n = resolveNode(args);
        /* 2026-12-09 用户「图片和视频放大默认用 kandinsky」：视频放大已支持，
           两类素材都走同一条放大通道，背后应用由「设置 → 画布工具」的
           image.upscale / video.upscale 绑定决定（默认 kandinsky）；音频仍不支持。 */
        if (mediaKindOfNode(n) === 'audio') {
          throw new Error('音频不支持分辨率放大');
        }
        const url = mediaUrlOf(n);
        if (!url) throw new Error('这个节点还没有可放大的产物');
        const submitted = await h.submitVosr2(n.id, scale, url);
        commit(s);
        /* 收尾放页面后台：finishVosr2 等任务 → 落新节点 → 清 pending。
           pending 队列里有记录，页面刷新后 resumeVosr2Pending 也能接回 ——
           与插帧的 trackPending 同一口径，agent 断开不影响出片。 */
        Promise.resolve(h.finishVosr2(submitted.taskId))
          .catch(() => { /* 失败细节 pending 恢复链与页面上已可见，这里不再重复 */ });
        return { ok: true, scale, node_id: n.id, task_id: submitted.taskId,
          kind: submitted.kind,
          note: '放大已提交（ComfyUI），结果用 generation_status{task_id} 查；'
            + '出片后新节点自动落在原节点旁' };
      }
      case 'node.mount': {
        /* 服务端统一提交（generation_submit）的产物挂回画布：
           这条路不经过画布基线 runXxx，任务跑完产物只躺在任务账本里、节点上是空的。
           task_id 给任务号（账本取产物与提示词快照）；或 url 直接给产物地址。
           node_id 省略时用账本记录的节点 / 当前选中节点；都没有就新建节点。 */
        const taskId = String(args.task_id || '').trim();
        let nodeId = String(args.node_id || '').trim();
        let rows = [];
        let taskRow = null;
        if (taskId) {
          taskRow = await taskById(taskId);
          if (!taskRow) throw new Error(`查不到任务 ${taskId}`);
          const status = String(taskRow.status || '');
          if (status && status !== 'succeeded' && status !== 'completed') {
            throw new Error(`任务还没成功（状态 ${status}），先用 task_get 确认再挂回`);
          }
          rows = mountTaskRows(taskRow);
          if (!rows.length) throw new Error('这个任务没有可挂回的产物');
        } else if (args.url) {
          rows = [{ url: String(args.url), prompt: String(args.prompt || ''), model: '' }];
        } else {
          throw new Error('node.mount 需要 task_id 或 url');
        }
        if (!nodeId) nodeId = String((taskRow && taskRow.node_id) || s.selId || '');
        let n = nodeId ? (s.nodes || []).find((x) => x.id === nodeId) : null;
        if (!n && nodeId && !args.create && args.url) {
          /* 显式给了 node_id 却不存在、又是裸 url 挂法：报错让模型先建节点，
             别悄悄新建一个「游离节点」冒充它指的那个 */
          throw new Error(`找不到节点 ${nodeId}（先 node.create 或去掉 node_id 让它新建）`);
        }
        if (!n) {
          const raw = mediaKindOf(rows[0].url);
          n = createNodeLocal(s, raw === 'audio' ? 'audio' : raw, { name: String(args.name || '') });
        }
        const kind = outKind(n);
        if (!kind) throw new Error(`节点 ${n.id} 的类型挂不了产物`);
        const added = mountRows(s, n, kind, rows);
        commit(s);
        return { ok: true, node_id: n.id, name: nodeName(n), kind, url: rows[rows.length - 1].url,
          added, total: (kind === 'audio' ? (n.history || []).length : (n.images || []).length),
          note: added ? `已挂回画布节点 ${n.id}` : '该节点已有这份产物（未重复挂）' };
      }
      default:
        throw new Error(`未知工具 ${name}`);
    }
  }

  /* 工具名 → 能力分组（read / write / delete）。
     后端 `/api/agents` 与 `/api/agents/state` 下发的是**扁平表**
     `{ "node.get": "read" }`，而这里以前按 `{ read: ["node.get"] }` 去找，
     于是每个名字都匹配不上 —— 表现就是「连 node.get 都说未支持」，而且报错还
     建议它改用 node.get。两种形态都认：这种故障一旦复发是全体失灵，代价太大。 */
  function groupOf(name) {
    const groups = state.tools || {};
    const key = String(name || '');
    if (!key) return '';
    for (const group of Object.keys(groups)) {
      const value = groups[group];
      if (typeof value === 'string') {
        if (group === key) return value;
        continue;
      }
      if (Array.isArray(value) && value.includes(key)) return group;
    }
    return '';
  }

  /* 当前真正可用的工具名（错误提示要报「能用什么」，不能报一句猜的）。 */
  function toolNames() {
    const groups = state.tools || {};
    const names = [];
    for (const group of Object.keys(groups)) {
      const value = groups[group];
      if (typeof value === 'string') names.push(group);
      else if (Array.isArray(value)) names.push(...value.map(String));
    }
    return names;
  }

  function isAllowed(name) {
    const group = groupOf(name);
    if (!group) return false;
    const caps = (currentAgent() || {}).capabilities || { read: true, write: true, delete: false };
    return caps[group] !== false && !(group === 'delete' && !caps.delete);
  }

  /* 删除 / 大批量修改授权（2026-12-25 用户口径）：「自动」只免小改动的逐条确认，
     删除（任意数量）和大批量修改永远先停在确认卡，用户点了执行才跑。
     大批量 = 单步、单批或本轮累计影响 > BULK_LIMIT 个已有节点；累计计数防
     模型把 20 个节点拆成四批各改 5 个绕过。新建/复制/存素材是加法，不计；
     flow.batch 只有 auto_run 真开跑生成时才按镜头数计（花钱的批量动作）。 */
  const BULK_LIMIT = 5;
  const MODIFY_TOOLS = new Set([
    'prompt.set', 'prompt.append', 'node.move', 'node.rename', 'node.connect',
    'node.set_params', 'node.group', 'node.generate', 'node.generate_many',
    'media.op', 'media.crop', 'media.frame', 'media.interpolate', 'media.upscale',
    'pipeline.start', 'pipeline.confirm',
  ]);
  function affectedCount(step) {
    const args = (step && step.args) || {};
    for (const key of ['node_ids', 'ids', 'nodes', 'items', 'connections']) {
      if (Array.isArray(args[key]) && args[key].length) return args[key].length;
    }
    if (step.tool === 'flow.batch') {
      return args.auto_run && Array.isArray(args.shots) ? args.shots.length : 0;
    }
    return MODIFY_TOOLS.has(step.tool) || step.tool === 'node.delete' ? 1 : 0;
  }
  function isModifyStep(step) {
    return MODIFY_TOOLS.has(step.tool)
      || (step.tool === 'flow.batch' && !!(step.args && step.args.auto_run));
  }
  /* 给一批步骤标风险并定状态。返回前把本批修改量记进本轮累计（跳过也算，
     保守口径：声明过的大批量不因用户跳过一次就让下一批免确认）。 */
  function gateSteps(steps) {
    const batchModify = steps.filter(isModifyStep)
      .reduce((sum, step) => sum + affectedCount(step), 0);
    const turnModify = (state.turnModifyCount || 0) + batchModify;
    state.turnModifyCount = turnModify;
    steps.forEach((step) => {
      if (step.status === 'server' || step.bad) return;
      const group = groupOf(step.tool);
      if (!group) { step.status = 'pending'; return; }
      const n = affectedCount(step);
      if (step.tool === 'node.delete' || group === 'delete') {
        if (!isAllowed(step.tool)) {
          step.status = 'blocked';
          step.note = '该助手未开启删除权限（管理界面可开）';
          return;
        }
        step.risk = '删除操作，需你授权后才执行';
        step.status = 'confirm';
      } else if (isModifyStep(step)
          && (n > BULK_LIMIT || batchModify > BULK_LIMIT || turnModify > BULK_LIMIT)) {
        step.risk = `大批量修改（本批影响 ${batchModify} 个节点、本轮累计 ${turnModify} 个），需你授权后才执行`;
        step.status = 'confirm';
      } else {
        step.status = (group === 'write' || group === 'delete') && !state.autoRun
          ? 'confirm' : 'pending';
      }
    });
  }

  /* ------------------------------ 消息与工具协议 ------------------------------ */

  /* 通用轻量代码着色：只处理安全转义后的 token，不引 Prism / highlight.js。 */
  function highlightCode(source, lang) {
    let text = String(source || '');
    if (String(lang || '').toLowerCase() === 'json') {
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch (err) { /* 原样显示 */ }
    }
    const rx = /((?:\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(const|let|var|function|return|if|else|elif|for|while|class|new|await|async|import|from|export|def|try|except|catch|finally|type|interface)\b|\b(true|false|null|None|True|False|undefined)\b|\b(\d+(?:\.\d+)?)\b/g;
    let out = '';
    let last = 0;
    let match;
    while ((match = rx.exec(text)) !== null) {
      out += esc(text.slice(last, match.index));
      const cls = match[1] ? 'com' : match[2] ? 'str' : match[3] ? 'kw' : match[4] ? 'bool' : 'num';
      out += `<span class="tok-${cls}">${esc(match[0])}</span>`;
      last = match.index + match[0].length;
    }
    out += esc(text.slice(last));
    return out;
  }

  function codeBlockHtml(code, lang) {
    const type = String(lang || '').toLowerCase();
    const label = type || 'text';
    return '<figure class="ag-code"><figcaption><span>' + esc(label) + '</span></figcaption>'
      + '<pre><code class="lang-' + esc(label) + '">' + highlightCode(code, type) + '</code></pre></figure>';
  }

  /* 行内标记：外层已经整体 esc 过（模型输出的裸 HTML 永远进不了 innerHTML），
     这里只把自产的 code / 链接 / 强调 / 删除线标签加回去。 */
  function inlineMarkdown(text) {
    const parts = [];
    const marked = String(text || '').replace(/`([^`\n]+)`/g, (all, code) => {
      parts.push(`<code>${code}</code>`);
      return `\u0000C${parts.length - 1}\u0000`;
    });
    return marked
      /* 链接只放行 http(s)：esc 之后已经没有裸引号，href 里不会再逃出属性。 */
      .replace(/\[([^\]\n]{0,160})\]\((https?:\/\/[^\s)]{0,400})\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(（])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
      .replace(/\u0000C(\d+)\u0000/g, (all, idx) => parts[Number(idx)] || '');
  }

  /* 表格分隔行：认 `---|---`、`|:--|--:|`、`:--:`，并给出每一列的对齐。 */
  function isTableSep(line) {
    const t = String(line || '').trim();
    if (!t || t.indexOf('-') < 0) return false;
    return /^\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?$/.test(t);
  }

  function tableAlign(sep) {
    return String(sep || '').trim().replace(/^\|/, '').replace(/\|$/, '')
      .split('|').map((cell) => {
        const t = cell.trim();
        const left = t.charAt(0) === ':';
        const right = t.charAt(t.length - 1) === ':';
        if (left && right) return 'center';
        if (right) return 'right';
        if (left) return 'left';
        return '';
      });
  }

  function tableHtml(header, rows, align) {
    const cells = (line) => line.replace(/^\s*\|/, '').replace(/\|\s*$/, '')
      .split('|').map((cell) => inlineMarkdown(cell.trim()));
    const at = (i) => {
      const a = (align || [])[i];
      return a ? ` style="text-align:${a}"` : '';
    };
    const head = cells(header).map((cell, i) => `<th${at(i)}>${cell}</th>`).join('');
    const body = rows.map((row) => '<tr>' + cells(row)
      .map((cell, i) => `<td${at(i)}>${cell}</td>`).join('') + '</tr>').join('');
    return '<div class="ag-table-wrap"><table><thead><tr>' + head
      + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  }

  function pushLines(out, kind, lines, blocks) {
    if (!lines.length) return;
    if (kind === 'paragraph') {
      out.push('<p>' + lines.map(inlineMarkdown).join('<br>') + '</p>');
    } else if (kind === 'quote') {
      out.push('<blockquote>' + lines.map((line) =>
        inlineMarkdown(line.replace(/^\s{0,3}\u0000Q\u0000[ \t]?/, ''))).join('<br>') + '</blockquote>');
    } else if (kind === 'code') {
      out.push(lines.map((line) => line.replace(/^\u0000B(\d+)\u0000$/, (all, idx) => blocks[Number(idx)] || '')).join(''));
    }
  }

  function mdToHtml(raw) {
    const blocks = [];
    let text = String(raw || '').replace(/```([A-Za-z0-9_-]*)\r?\n?([\s\S]*?)```/g, (all, lang, code) => {
      blocks.push(codeBlockHtml(code.replace(/^\r?\n/, ''), lang));
      return `\n\u0000B${blocks.length - 1}\u0000\n`;
    });
    /* 行首的 `>` 必须在整体转义**之前**换成哨兵：esc 会把它变成 `&gt;`，
       之后引用块的判定就成了死代码 —— 这正是「引用显示成一行普通文字」的根因。
       围栏代码在这一步之前已经抽走了，所以不会误伤代码块里的 `>`。 */
    text = text.replace(/^([ \t]{0,3})>[ \t]?/gm, '$1\u0000Q\u0000');
    const lines = esc(text).split(/\r?\n/);
    const isCode = (line) => /^\u0000B\d+\u0000$/.test(String(line).trim());
    const isHr = (line) => /^\s{0,3}([-*_])[ \t]*(\1[ \t]*){2,}$/.test(line);
    const isQuote = (line) => /^\s{0,3}\u0000Q\u0000/.test(line);
    const isItem = (line) => /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/.exec(line);
    const isHead = (line) => /^\s{0,3}#{1,6}\s/.test(line);
    const startsBlock = (i) => {
      const l = lines[i];
      if (!l || !l.trim()) return true;
      if (isCode(l) || isHr(l) || isQuote(l) || isHead(l) || isItem(l)) return true;
      return l.indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1]);
    };
    const out = [];
    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      if (isCode(line)) {
        pushLines(out, 'code', [line.trim()], blocks); i++; continue;
      }
      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (heading) {
        /* 气泡里不放 h1 / h2：页面的标题层级不该被聊天内容顶掉 */
        const level = Math.min(5, heading[1].length + 1);
        out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
        i++; continue;
      }
      if (isHr(line)) { out.push('<hr>'); i++; continue; }
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const rows = [line, lines[i + 1]];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0) rows.push(lines[i++]);
        out.push(tableHtml(rows[0], rows.slice(2), tableAlign(rows[1])));
        continue;
      }
      if (isQuote(line)) {
        const quote = [];
        while (i < lines.length && isQuote(lines[i])) quote.push(lines[i++]);
        pushLines(out, 'quote', quote, blocks); continue;
      }
      if (isItem(line)) {
        const list = [];
        while (i < lines.length) {
          const row = isItem(lines[i]);
          if (!row) break;
          list.push({ depth: Math.floor(row[1].replace(/\t/g, '  ').length / 2),
            ordered: /\d/.test(row[2]), text: row[3] });
          i += 1;
        }
        out.push(listHtml(list));
        continue;
      }
      const paragraph = [];
      while (i < lines.length && !startsBlock(i)) paragraph.push(lines[i++]);
      /* 兜底：一条都没吃也要前进，绝不能在这里死循环 */
      if (!paragraph.length) { i++; continue; }
      pushLines(out, 'paragraph', paragraph, blocks);
    }
    return out.join('');
  }

  /* 列表按缩进分层：模型很爱用二级列表，只认一层的话二级会塌成同级。
     （放在 mdToHtml 之后：主函数在前，细节在后。） */
  function listItemHtml(text) {
    const task = /^\[([ xX])\]\s+([\s\S]*)$/.exec(text);
    if (!task) return inlineMarkdown(text);
    const on = task[1].toLowerCase() === 'x';
    return `<span class="ag-task${on ? ' is-on' : ''}" aria-hidden="true"></span>`
      + `<span class="ag-task-t${on ? ' is-on' : ''}">${inlineMarkdown(task[2])}</span>`;
  }

  function listHtml(items) {
    const out = [];
    let i = 0;
    while (i < items.length) {
      const base = items[i];
      const rows = [];
      while (i < items.length && items[i].depth === base.depth) {
        const text = items[i].text;
        i += 1;
        const kids = [];
        while (i < items.length && items[i].depth > base.depth) kids.push(items[i++]);
        rows.push({ text, kids });
      }
      const body = rows.map((row) => '<li>' + listItemHtml(row.text)
        + (row.kids.length ? listHtml(row.kids) : '') + '</li>').join('');
      out.push(base.ordered ? '<ol>' + body + '</ol>' : '<ul>' + body + '</ul>');
    }
    return out.join('');
  }
  /* 常见模型会按自然语言造工具名；这里先归一到协议名，避免被误报成“没权限”。 */
  const TOOL_ALIASES = {
    'get_node': 'node.get', 'read_node': 'node.get', 'list_nodes': 'node.list',
    'create_node': 'node.create', 'add_node': 'node.create',
    'move_node': 'node.move', 'update_node_position': 'node.move',
    'connect_nodes': 'node.connect', 'connect_node': 'node.connect',
    'generate': 'node.generate', 'delete_node': 'node.delete',
  };

  /* 网页版模型（DeepSeek 网页实测 2026-12-05）会把工具调用写成自家的
     `<tool_call>名字<tool_sep>{...}</tool_call>`，而不是项目的 ```agent-tool 围栏。
     这里一并认：不认的话，历史记录重新打开时整段 XML 会怼在气泡里，工具卡一张
     都没有——用户看到的就是「助手光说不做」。 */
  function tagCallOf(raw) {
    const body = String(raw || '').trim();
    if (!body) return null;
    const sep = body.indexOf('<tool_sep>');
    if (sep >= 0) {
      const name = body.slice(0, sep).trim().replace(/^["']|["']$/g, '');
      try {
        const args = JSON.parse(body.slice(sep + '<tool_sep>'.length).trim());
        if (!name) return null;
        return { name, args: (args && args.args) || args };
      } catch (err) { return null; }
    }
    try {
      const obj = JSON.parse(body);
      if (obj && typeof obj.tool === 'string') return { name: obj.tool, args: obj.args };
    } catch (err) { /* 正文里提到标签，不是调用 */ }
    return null;
  }

  function parseToolCalls(text) {
    const calls = [];
    const addCall = (name, args) => {
      if (!name) return;
      calls.push({ name: TOOL_ALIASES[name] || name,
        args: (args && typeof args === 'object') ? args : {}, status: 'pending', result: null });
    };
    const fence = /```agent-tool\s*([\s\S]*?)```/g;
    let hit;
    while ((hit = fence.exec(text)) !== null) {
      try {
        const obj = JSON.parse(hit[1].trim());
        if (obj && typeof obj.tool === 'string') addCall(obj.tool, obj.args);
      } catch (err) { /* 半个块 / 坏 JSON，忽略 */ }
    }
    let rest = text.replace(fence, '');
    const tag = /<tool_call>([\s\S]*?)(?:<\/tool_call>|(?=<tool_call>)|$)/g;
    rest = rest.replace(tag, (whole, body) => {
      const parsed = tagCallOf(body);
      if (!parsed) return whole;
      addCall(parsed.name, parsed.args);
      return '';
    });
    return { text: rest.trim(), calls };
  }

  /* ------------------------- 步骤时间线（阶段 2） -------------------------
   * 步骤卡的价值不在组件，在**每一步都回答三件事**：
   *   做了什么（标题）、动到了谁（字段）、现在什么状态（徽标）。
   * 以前只有一张 JSON 卡，用户得自己从 {"ok":true,"node_id":"n3"} 里读结论，
   * 读一条回复等于读五段花括号。现在的规矩：默认只显示结论，原始参数与返回
   * 折在 <details> 里——要追责才展开。
   * 卡片按**发生顺序**和正文交错排在同一个气泡里（blocks 序列），
   * 所以「先说一句 → 调工具 → 再说结论」的时序不会被压成上下两堆。
   */

  const STATUS_TEXT = { pending: '待执行', confirm: '待确认', running: '执行中',
    done: '已执行', error: '失败', blocked: '未授权', skipped: '已跳过',
    server: '服务端' };

  const TOOL_LABEL = {
    'canvas.stats': '读取画布统计', 'canvas.create': '新建画布',
    'node.list': '列出节点', 'node.get': '读取节点',
    'asset.search': '搜索资产', 'prompt.set': '替换提示词', 'prompt.append': '追加提示词',
    'node.create': '新建节点', 'node.move': '移动节点', 'node.rename': '重命名节点',
    'node.connect': '连接节点',
    'node.focus': '聚焦节点', 'node.generate': '触发生成', 'node.delete': '删除节点',
    /* 下面 6 个长期漏在标签表外，卡片标题直接显示协议名（node.set_params 原样怼用户
       脸上），看起来就像「工具坏了」。和 app/agent_protocol.LABELS 保持一致。 */
    'node.set_params': '改生成参数', 'node.copy': '复制节点',
    'node.generate_many': '批量生成', 'flow.batch': '批量建镜头',
    'node.group': '编组节点', 'assets.save': '存入资产库', 'node.mount': '产物挂回画布',
    /* 媒体工具：实现只在 canvas-media-tools / h3-canvas 一份，这里只是入口名 */
    'media.op': '图片旋转翻转', 'media.crop': '裁剪图片', 'media.frame': '视频截帧',
    'media.interpolate': '视频插帧', 'media.upscale': '分辨率放大',
    'sys.check': '执行端体检',
    'h3.lint': '提示稿机检',
    'skill.files': '列技能包文件', 'skill.read': '读技能包原文',
    'pipeline.start': '开跑流水线',
    'pipeline.status': '查流水线进度',
    'pipeline.confirm': '确认这一步',
    /* 服务端工具（原生 function calling，后端 agent_server_tools）：标签与
       app/agent_protocol.LABELS 保持一致 */
    'listening_status': '执行端体检', 'models_list': '列模型目录',
    'generation_submit': '提交生成任务', 'task_get': '查任务详情',
    'task_list': '列最近任务', 'task_cancel': '取消任务', 'skill_search': '检索技能',
    /* 确认卡：只渲染、不执行（见 agent_store.NON_EXECUTABLE_TOOLS）。
       它走的是 ask 事件而不是 step，标签表留着只是为了契约完整。 */
    'ui.ask': '向用户确认',
  };

  /* runTool 真正认的动作名（**不看**助手的能力位）：MCP 的 canvas_tools 报的是
     「画布能做什么」，「这个助手被允许做什么」是另一件事（state.tools + isAllowed），
     两者混用会让外部 agent 看到一份被某个助手配置裁过的清单。
     加 case 时把名字一起加进来；漏写只是清单少一项，工具本身照旧能用。 */
  const AGENT_TOOL_NAMES = [
    'canvas.stats', 'canvas.create', 'node.list', 'node.get', 'asset.search',
    'prompt.set', 'prompt.append', 'node.create', 'node.move', 'node.rename',
    'node.connect', 'node.focus', 'node.generate', 'node.delete', 'node.set_params',
    'node.copy', 'node.group', 'assets.save', 'node.generate_many', 'flow.batch',
    'media.op', 'media.crop', 'media.frame', 'media.interpolate', 'media.upscale',
    'sys.check', 'h3.lint', 'pipeline.start', 'pipeline.status', 'pipeline.confirm',
    'skill.files', 'skill.read', 'node.mount',
  ];
  const AGENT_TOOL_WRITE = new Set([
    'canvas.create',
    'prompt.set', 'prompt.append', 'node.create', 'node.move', 'node.rename',
    'node.connect', 'node.focus', 'node.generate', 'node.delete', 'node.set_params',
    'node.copy', 'node.group', 'assets.save', 'node.generate_many', 'flow.batch',
    'media.op', 'media.crop', 'media.frame', 'media.interpolate', 'media.upscale',
    'pipeline.start', 'pipeline.confirm', 'node.mount',
  ]);

  function stepsOf(msg) {
    return ((msg && msg.blocks) || []).filter((b) => b.kind === 'step');
  }

  function textOf(msg) {
    return ((msg && msg.blocks) || []).filter((b) => b.kind === 'text')
      .map((b) => b.text || '').join('');
  }

  /* 思考过程：只给人回看。落盘走这个字段，回喂模型走 textOf —— 两条路分开，
     推理过程才不会跟着下一轮发出去。 */
  function thinkOf(msg) {
    return ((msg && msg.blocks) || []).filter((b) => b.kind === 'think')
      .map((b) => b.text || '').join('');
  }

  /* 上游把安全判定块（<ds_safety>…</ds_safety>）混在正文里发过来：原样显示会变成
     一段乱码，回喂模型还会让它照着模仿（2026-12-13 现场）。流式、落盘、回喂、
     读回四处都过这一遍。 */
  const SAFETY_BLOCK = /<[a-z_]*safety>[\s\S]*?(?:<\/[a-z_]*safety>|$)/gi;
  /* 轨迹块是给模型看的机器说明，绝不能出现在正文里（全局助手那边有版本把它落盘了）。 */
  const TRACE_BLOCK = /【这一轮你已经执行过的工具[^\n]*】\n?(?:[ \t]*\d+\.[^\n]*\n?)*/g;
  function scrub(text) {
    return String(text == null ? '' : text)
      .replace(SAFETY_BLOCK, '').replace(TRACE_BLOCK, '')
      .replace(/\n{3,}/g, '\n\n').trim();
  }

  function compact(value, limit) {
    if (value == null || value === '') return '';
    let text;
    try { text = JSON.stringify(value); } catch (err) { text = String(value); }
    const max = limit || 600;
    return text.length > max ? text.slice(0, max) + '…已截断' : text;
  }

  /* 一轮里已经跑过的工具（入参 + 结果摘要）必须跟着历史回喂。
     以前只回喂正文，模型下一轮看不到自己读过什么，于是反复重读、反复说
     「上一轮结果没回来」——整段空转就是这么来的。 */
  const TRACE_MESSAGES = 8;      // 只给最近几条带轨迹，再早的正文够了
  const TRACE_CHARS = 1200;      // 单条消息的轨迹总长上限
  const TRACE_STEP_CHARS = 320;  // 单步结果摘要上限
  const TRACE_STATUS = new Set(['done', 'error', 'blocked', 'skipped']);
  function traceText(msg) {
    const steps = stepsOf(msg).filter((s) => s && s.tool && TRACE_STATUS.has(s.status));
    if (!steps.length) return '';
    const lines = [];
    let used = 0;
    steps.forEach((s, i) => {
      if (used > TRACE_CHARS) return;
      const mark = s.status === 'done' ? '成功' : (s.status === 'skipped' ? '已跳过' : '失败');
      const bits = [`${i + 1}. ${s.tool} · ${mark}`];
      const args = compact(s.args, 160);
      if (args) bits.push('入参 ' + args);
      const brief = String(stepResultText(s) || '').slice(0, 120);
      if (brief) bits.push(brief);
      const data = compact(s.result, TRACE_STEP_CHARS);
      if (data) bits.push('数据 ' + data);
      /* 入参和结果都没存下来（老会话读回来的）：不能装作「已经读过」，否则模型会把
         「读另一个节点」当成重读而直接收尾 —— 2026-12-13 现场就是这么卡住的。 */
      if (!args && !data) {
        bits.push('（入参与结果没存下来，不确定当时读的是哪个：要确认就照常再读一次）');
      }
      const line = bits.join('｜');
      used += line.length;
      lines.push(line);
    });
    return '【这一轮你已经执行过的工具（结果仍在上下文里；同一个工具 + 同一个入参不要重读，' +
      '要读别的对象照常调用）】\n' + lines.join('\n');
  }

  function historyText(msg, withTrace) {
    const base = scrub(textOf(msg));
    const tail = withTrace === false ? '' : traceText(msg);
    return base && tail ? base + '\n\n' + tail : (base || tail);
  }

  /* 落盘的入参 / 结果是紧凑 JSON 字符串（超长带「…已截断」尾巴，解析不了就退回空）。 */
  function parseSaved(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'object') return value;
    try { return JSON.parse(String(value)); } catch (err) { return null; }
  }

  function restoreStep(saved) {
    const tool = String((saved && saved.tool) || '');
    const status = String((saved && saved.status) || '');
    const result = parseSaved(saved && saved.result);
    const known = TRACE_STATUS.has(status);
    return { kind: 'step', tool, label: TOOL_LABEL[tool] || tool,
      brief: String((saved && saved.brief) || ''), args: parseSaved(saved && saved.args) || {},
      status: known ? status : (status === 'server' ? 'done' : 'skipped'),
      result, ms: 0, bad: false,
      /* 备注别一律写「历史记录」：失败步骤要显示当时的原因，状态认不出来才标一句。 */
      note: result && result.error ? String(result.error) : (known ? '' : '历史记录') };
  }

  /* 卡片上的 data-si 是**块下标**（步骤和正文交错，不能按步骤序号反查）。 */
  function stepAt(msg, index) {
    const block = (msg && msg.blocks || [])[Number(index)];
    return block && block.kind === 'step' ? block : null;
  }

  function nodeRef(id) {
    const s = st();
    const n = s && (s.nodes || []).find((x) => x.id === String(id || ''));
    if (!n) return String(id || '');
    const name = nodeName(n).slice(0, 16);
    return name ? `「${name}」` : String(id);
  }

  /* 每个工具「跑完」给人看的字段。取不到就不显示，绝不显示 undefined。 */

  /* 产物地址一长串塞进卡片会把整行挤爆：只留最后一段文件名，
     完整地址仍在「原始参数与返回」里，要查再展开。 */
  function fileOf(url) {
    const text = String(url || '');
    if (!text) return '';
    const tail = text.split(/[\\/]/).pop() || text;
    return tail.length > 34 ? tail.slice(0, 31) + '…' : tail;
  }
  function resultFields(step) {
    const r = step.result || {};
    const rows = [];
    const push = (label, value) => {
      if (value === undefined || value === null || value === '') return;
      rows.push([label, String(value)]);
    };
    if (step.status === 'error' || step.status === 'blocked') {
      push('原因', step.note || r.error || '未知错误');
      return rows;
    }
    /* 还没跑、等确认、被跳过的步骤没有结果可报。少了这一条，「触发生成」在
       还躺在待执行队列里的时候就会印一句「状态 已提交」——卡片说了谎。 */
    if (!step.result) return rows;
    switch (step.tool) {
      case 'canvas.stats':
        push('节点', r.nodes); push('连线', r.connections);
        push('选中', r.selected ? nodeRef(r.selected) : '无');
        break;
      case 'canvas.create':
        push('画布', r.title || r.canvas_id);
        push('链接', r.url || '');
        break;
      case 'node.list': push('命中', `${r.total || 0} 个节点`); break;
      case 'node.get': push('节点', r.node ? `${nodeRef(r.node.id)} · ${r.node.type}` : ''); break;
      case 'asset.search': push('命中', `${r.total || 0} 个素材`); break;
      case 'prompt.set': push('节点', nodeRef(r.node_id)); push('字数', r.length); break;
      case 'prompt.append': push('节点', nodeRef(r.node_id)); push('总字数', r.length); break;
      case 'node.create':
        push('新节点', nodeRef(r.node_id));
        push('类型', r.type);
        push('位置', r.x === undefined ? '' : `${r.x}, ${r.y}`);
        break;
      case 'node.move': push('已移动', `${(r.moved || []).length} 个节点`); break;
      case 'node.rename': push('新名称', r.name); break;
      case 'node.connect': push('连线', `${nodeRef(r.from)} → ${nodeRef(r.to)}`); break;
      case 'node.focus': push('聚焦', nodeRef(r.node_id)); break;
      case 'node.generate': {
        /* 三种结局要分开说：出片了 / 还在跑 / 没出片。
           混成一句「已提交」，用户永远不知道要不要再等。 */
        if (r.status === 'done') {
          push('状态', '出片了');
          if (r.url) push('产物', fileOf(r.url));
        } else if (r.status === 'failed') push('原因', r.error || '生成失败');
        else if (r.status === 'pending') push('状态', '还在跑（没等到产物）');
        else push('状态', '已提交，等结果回来');
        break;
      }
      case 'node.delete': push('已删除', nodeRef(r.node_id)); break;
      case 'node.set_params': {
        push('已改', `${r.count || (r.changed || []).length} 个节点`);
        const first = (r.changed || [])[0];
        if (first) {
          push('参数', Object.keys(first.params || {})
            .map((k) => `${k}=${first.params[k]}`).join(' · '));
        }
        if ((r.ignored || []).length) push('未识别', r.ignored.join(', '));
        break;
      }
      case 'node.copy': push('已复制', `${r.copied || 0} 个节点`); break;
      case 'node.group':
        push('分组', r.name); push('成员', `${r.count || 0} 个节点`);
        break;
      case 'node.mount':
        push('挂回', nodeRef(r.node_id));
        push('新增', `${r.added || 0} 个产物`);
        if (r.url) push('产物', fileOf(r.url));
        break;
      case 'assets.save': {
        push('已入库', `${(r.saved || []).length} 条`);
        if ((r.skipped || []).length) push('跳过', `${r.skipped.length} 个（无产物）`);
        break;
      }
      /* 服务端工具：结果统一走 summary 一行，数据本体在「原始参数与返回」里 */
      case 'listening_status': case 'models_list': case 'generation_submit':
      case 'task_get': case 'task_list': case 'task_cancel':
        push('结果', r.summary || ''); break;
      case 'node.generate_many':
        push('已排队', `${r.queued || 0} 个`);
        if (r.failed) push('未起来', `${r.failed} 个`);
        if (r.done) push('出片', `${r.done} 个`);
        if (r.missing) push('没出', `${r.missing} 个`);
        const badRow = (r.rows || []).find((x) => x.status === 'failed');
        if (badRow && badRow.error) push('原因', badRow.error);
        break;
      case 'flow.batch': {
        push('镜头', `${r.count || 0} 个`);
        push('链路', (r.stages || []).join(' → ') || '视频');
        if (r.auto_run) push('已排队', `${r.auto_run} 个`);
        if (r.ran) {
          push('出片', `${r.ran.video || r.ran.first || 0} 个`);
          if (r.ran.pending) push('还在跑', `${r.ran.pending} 个`);
        }
        if ((r.failed || []).length) push('原因', r.failed[0].error);
        break;
      }
      case 'media.op':
        push('操作', MEDIA_OPS[r.op] || r.op || '');
        push('新节点', nodeRef(r.new_node_id));
        break;
      case 'media.crop':
        if (r.rect) push('裁剪', `${r.rect.w}×${r.rect.h}`);
        push('新节点', nodeRef(r.new_node_id));
        break;
      case 'media.frame':
        push('帧', r.at === 'time' ? `${r.seconds}s` : (r.at === 'last' ? '尾帧' : '首帧'));
        push('新节点', nodeRef(r.new_node_id));
        break;
      case 'media.interpolate':
        push('插帧', `×${r.multiplier}`);
        push('新节点', nodeRef(r.new_node_id));
        break;
      case 'media.upscale':
        push('放大', `×${r.scale}`);
        push('任务', r.task_id);
        break;
      default: break;
    }
    return rows;
  }

  const DIFF_LIMIT = 24;

  /* 提示词差异只对齐首尾相同行再做替换，不做 LCS：
     助手改提示词基本是「整段重写」或「末尾追加」，首尾对齐已经够读，
     而全文 LCS 在几千字的提示词上会明显卡顿。 */
  function diffLines(before, after) {
    const a = String(before || '').split(/\r?\n/);
    const b = String(after || '').split(/\r?\n/);
    const rows = [];
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) {
      rows.push({ t: 'ctx', v: a[head] });
      head += 1;
    }
    let tailA = a.length;
    let tailB = b.length;
    while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
      tailA -= 1;
      tailB -= 1;
    }
    for (let i = head; i < tailA; i += 1) rows.push({ t: 'del', v: a[i] });
    for (let i = head; i < tailB; i += 1) rows.push({ t: 'add', v: b[i] });
    for (let i = tailA; i < a.length; i += 1) rows.push({ t: 'ctx', v: a[i] });
    if (rows.length <= DIFF_LIMIT) return rows;
    return rows.slice(0, DIFF_LIMIT)
      .concat([{ t: 'ctx', v: `…还有 ${rows.length - DIFF_LIMIT} 行` }]);
  }

  /* 审批前就要看到「会改成什么样」——等执行完再显示差异等于没审批。
     只做能算出 before 的工具：批量类（generate_many / flow.batch）不逐节点展开，
     420px 窄面板塞不下，审批卡会失去可读性；done 之后 before 已经等于 after
     （或节点已消失），再算只会显示假差异。 */
  const PREVIEW_TOOLS = {
    'prompt.set': 1, 'prompt.append': 1, 'node.rename': 1, 'node.move': 1,
    'node.set_params': 1, 'node.delete': 1, 'node.create': 1, 'node.connect': 1,
  };

  /* 预览只读不抛：findNodeIn 找不到会 throw，那是执行期的语义，
     渲染期拿它算差异会让整条消息炸掉。 */
  function nodeIn(s, id) {
    return (s.nodes || []).find((x) => x.id === String(id || '')) || null;
  }

  function fmtParam(value) {
    if (value === undefined || value === null || value === '') return '—';
    if (typeof value === 'object') {
      try { return JSON.stringify(value); } catch (err) { return String(value); }
    }
    return String(value);
  }

  function cutRows(rows) {
    if (rows.length <= DIFF_LIMIT) return rows;
    return rows.slice(0, DIFF_LIMIT)
      .concat([{ t: 'ctx', v: `…还有 ${rows.length - DIFF_LIMIT} 行` }]);
  }

  function promptDiff(step, s) {
    const args = step.args || {};
    const id = String(args.node_id || s.selId || '');
    const n = nodeIn(s, id);
    if (!n) return [];
    const before = promptOf(n);
    const text = String(args.text || '');
    const after = step.tool === 'prompt.set'
      ? text : (before ? `${before}\n${text}` : text);
    if (before === after) return [];
    return diffLines(before, after);
  }

  function renameDiff(args, s) {
    const n = nodeIn(s, args.node_id);
    if (!n) return [];
    const after = String(args.name || '').trim();
    const before = nodeName(n);
    if (!after || before === after) return [];
    return [{ t: 'del', v: `名称 ${before || n.id}` }, { t: 'add', v: `名称 ${after}` }];
  }

  function moveDiff(args, s) {
    const ids = (Array.isArray(args.node_ids) && args.node_ids.length
      ? args.node_ids : (args.node_id ? [args.node_id] : [])).map(String);
    const rows = [];
    ids.slice(0, 4).forEach((id) => {
      const n = nodeIn(s, id);
      if (!n) return;
      const bx = Math.round(Number(n.x) || 0);
      const by = Math.round(Number(n.y) || 0);
      let ax = bx;
      let ay = by;
      if (args.x !== undefined) ax = Math.round(Number(args.x));
      if (args.y !== undefined) ay = Math.round(Number(args.y));
      if (args.dx !== undefined) ax = bx + Math.round(Number(args.dx));
      if (args.dy !== undefined) ay = by + Math.round(Number(args.dy));
      if (!Number.isFinite(ax) || !Number.isFinite(ay)) return;
      if (ax === bx && ay === by) return;
      const name = nodeName(n) || n.id;
      rows.push({ t: 'del', v: `${name} (${bx}, ${by})` });
      rows.push({ t: 'add', v: `${name} (${ax}, ${ay})` });
    });
    if (ids.length > 4) rows.push({ t: 'ctx', v: `…另 ${ids.length - 4} 个节点` });
    return cutRows(rows);
  }

  function paramsDiff(args, s) {
    const params = args.params && typeof args.params === 'object' ? args.params : {};
    const keys = Object.keys(params).filter((k) => PARAM_KEYS.includes(k));
    if (!keys.length) return [];
    const ids = (Array.isArray(args.node_ids) && args.node_ids.length
      ? args.node_ids : (args.node_id ? [args.node_id] : [])).map(String);
    const targets = ids.slice(0, 3).map((id) => nodeIn(s, id)).filter(Boolean);
    const rows = [];
    keys.slice(0, 8).forEach((k) => {
      const after = fmtParam(params[k]);
      if (!targets.length) {
        rows.push({ t: 'add', v: `${k} ${after}` });
        return;
      }
      /* 视频节点的参数是「一段一份」：面板读写 seg，节点上那份只是兜底副本。
         预览跟执行同一条口径，否则会出现「预览 4 秒、实际按 5 秒改」。 */
      const befores = targets.map((n) => {
        const seg = activeSegment(n);
        const value = seg && seg[k] !== undefined ? seg[k] : n[k];
        return fmtParam(value);
      });
      const uniq = Array.from(new Set(befores));
      const before = uniq.length === 1 ? uniq[0] : `${uniq[0]} 等 ${targets.length} 个`;
      if (before === after) return;
      rows.push({ t: 'del', v: `${k} ${before}` });
      rows.push({ t: 'add', v: `${k} ${after}` });
    });
    if (keys.length > 8) rows.push({ t: 'ctx', v: `…另 ${keys.length - 8} 个参数` });
    return cutRows(rows);
  }

  function deleteDiff(args, s) {
    const n = nodeIn(s, args.node_id);
    if (!n) return [];
    const links = (s.connections || [])
      .filter((c) => c.from === n.id || c.to === n.id).length;
    return [
      { t: 'del', v: `节点 ${nodeName(n) || n.id} [${n.type || '?'}]` },
      { t: 'ctx', v: links ? `连带删除 ${links} 条连线` : '无连线' },
    ];
  }

  function createDiff(args) {
    const type = String(args.node_type || args.type_id || '').trim() || '?';
    const rows = [{ t: 'add', v: `新建 ${type} 节点` }];
    const text = String(args.text || args.prompt || '').trim();
    if (text) rows.push({ t: 'add', v: `提示词 ${text.slice(0, 80)}${text.length > 80 ? '…' : ''}` });
    if (args.x !== undefined && args.y !== undefined) {
      rows.push({ t: 'add', v: `位置 (${args.x}, ${args.y})` });
    }
    if (args.connect_from) rows.push({ t: 'add', v: `上游 ${nodeRef(args.connect_from)}` });
    if (Array.isArray(args.materials) && args.materials.length) {
      rows.push({ t: 'add', v: `素材 ${args.materials.length} 个` });
    }
    return cutRows(rows);
  }

  function connectDiff(args) {
    if (!args.from || !args.to) return [];
    return [{ t: 'add', v: `${nodeRef(args.from)} → ${nodeRef(args.to)}` }];
  }

  function stepDiff(step) {
    if (step.status === 'skipped' || step.status === 'done') return [];
    if (!PREVIEW_TOOLS[step.tool]) return [];
    const s = st();
    if (!s) return [];
    const args = step.args || {};
    switch (step.tool) {
      case 'prompt.set':
      case 'prompt.append': return promptDiff(step, s);
      case 'node.rename': return renameDiff(args, s);
      case 'node.move': return moveDiff(args, s);
      case 'node.set_params': return paramsDiff(args, s);
      case 'node.delete': return deleteDiff(args, s);
      case 'node.create': return createDiff(args);
      case 'node.connect': return connectDiff(args);
      default: return [];
    }
  }

  function jsonPreview(value, limit = 1800) {
    let text = '';
    try { text = JSON.stringify(value, null, 2) || ''; }
    catch (err) { text = String(value || ''); }
    if (text.length > limit) text = text.slice(0, limit) + '\n…已截断';
    return `<pre class="ag-json">${highlightCode(text, 'json')}</pre>`;
  }

  const STEP_ICON = { done: '✓', error: '!', blocked: '⊘', running: '◍',
    skipped: '–', confirm: '?' };

  function stepHtml(step, mi, si) {
    const status = step.status || 'pending';
    const failed = status === 'error' || status === 'blocked';
    /* 正在跑的时候优先显示实时进度：两者并排会在窄面板里互相挤，
       而「1/3 好 · 2 个还在跑」本来就比「3 个镜头」更该看。 */
    const brief = failed || step.live ? '' : (step.brief || '');
    const actions = status === 'confirm'
      ? `<span class="ag-step-acts">`
        + `<button class="ag-mini" data-ag="skipstep" data-mi="${mi}" data-si="${si}">跳过</button>`
        + `<button class="ag-tool-btn" data-ag="runstep" data-mi="${mi}" data-si="${si}">执行</button></span>`
      : '';
    const fields = resultFields(step);
    const diff = stepDiff(step);
    let body = '';
    if (status === 'confirm' && step.risk) {
      body += `<div class="ag-step-note">⚠ ${esc(step.risk)}</div>`;
    }
    if (fields.length) {
      body += '<dl class="ag-step-fields">' + fields.map(([k, v]) =>
        `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('') + '</dl>';
    }
    if (diff.length) {
      body += '<div class="ag-diff">' + diff.map((row) =>
        `<div class="ag-dline ${row.t}">${row.t === 'del' ? '−' : row.t === 'add' ? '+' : ' '} `
        + `${esc(row.v)}</div>`).join('') + '</div>';
    }
    /* 失败原因已经作为「原因」字段出现在上面时，不再重复一遍红块。 */
    if (failed && step.note && !fields.length) {
      body += `<div class="ag-step-note">${esc(step.note)}</div>`;
    }
    const hasRaw = (step.args && Object.keys(step.args).length) || step.result;
    const raw = hasRaw
      ? '<details class="ag-step-raw"><summary>原始参数'
        + `${step.result ? '与返回' : ''}</summary>`
        + jsonPreview(step.args || {}, 700)
        + (step.result ? jsonPreview(step.result, 1200) : '') + '</details>'
      : '';
    return `<div class="ag-step s-${esc(status)}" data-mi="${mi}" data-si="${si}">`
      + `<div class="ag-step-head"><i class="ag-step-ico">${STEP_ICON[status] || '·'}</i>`
      + `<b>${esc(step.label || step.tool || '工具')}</b>`
      + (brief ? `<span class="ag-step-brief">${esc(brief)}</span>` : '')
      + (step.live ? `<span class="ag-step-live">${esc(step.live)}</span>` : '')
      + (step.ms ? `<em class="ag-step-ms">${step.ms}ms</em>` : '')
      + `<span class="ag-step-state">${esc(STATUS_TEXT[status] || status)}</span>`
      + actions + '</div>' + body + raw + '</div>';
  }

  /* 只改这一张卡上的进度文字：整条消息 innerHTML 重排会把用户正在选中的
     文字、正在展开的 `<details>` 一起重置，等待期间每秒一次更明显。 */
  function paintStepLive(mi, si, text) {
    if (!el.messages) return;
    const root = el.messages.querySelector(`.ag-step[data-mi="${mi}"][data-si="${si}"]`);
    if (!root) return;
    const head = root.querySelector('.ag-step-head');
    if (!head) return;
    let node = head.querySelector('.ag-step-live');
    if (!node) {
      node = document.createElement('span');
      node.className = 'ag-step-live';
      const chip = head.querySelector('.ag-step-state');
      head.insertBefore(node, chip || null);
    }
    node.textContent = text;
  }

  /* 思考过程：默认收起的一行，流式期间展开。纯文本渲染、不过 md —— 思考内容常带
     未闭合的符号，走 md 会渲染出怪东西；每帧重跑 md 也是白花的开销。 */
  function thinkHtml(block, bi, msg) {
    const blocks = (msg && msg.blocks) || [];
    const live = !!(msg && msg.streaming) && block === blocks[blocks.length - 1];
    return `<details class="ag-think" data-blk="${bi}"${live ? ' open' : ''}>`
      + '<summary>思考过程</summary>'
      + `<div class="ag-think-body">${esc(block.text || '')}</div></details>`;
  }

  /* 扁平渲染（测试钩子 / 兜底用）：一块一张卡，不做聚合。 */
  function blocksHtml(msg, mi) {
    const blocks = msg.blocks || [];
    if (!blocks.length) return '';
    return blocks.map((b, bi) => (b.kind === 'step'
      ? stepHtml(b, mi, bi)
      : b.kind === 'think'
        ? thinkHtml(b, bi, msg)
        : b.kind === 'notice'
          ? `<div class="ag-note" data-blk="${bi}">${esc(b.text || '')}</div>`
          : `<div class="ag-btext" data-blk="${bi}">${mdToHtml(b.text)}</div>`)).join('');
  }

  /* ---------------- 过程聚合：把一串步骤卡收成一条 ----------------
   * 用户要的是「它现在在干什么、结果是什么」，不是十几张卡。
   * 连续的思考 / 步骤块合并成一条「过程」：默认只给一行摘要，展开才看得到每张卡；
   * 还在跑 / 等确认时自动展开，跑完自动收起；用户手动展开或收起会被记住，
   * 否则每次重绘都会把人刚点开的东西又合上。 */
  const runOpen = {};

  /* 名字不能叫 segmentsOf：那是「读节点分段」的函数（segRead / applyParams 在用），
     函数声明会后声明覆盖先声明，重名会让节点分段整片失效。 */
  function msgSegments(msg) {
    const out = [];
    let run = null;
    (msg.blocks || []).forEach((block, bi) => {
      if (block.kind === 'text') { run = null; out.push({ kind: 'text', bi, block }); return; }
      /* notice 不进过程聚合：降级提示被折进「已完成 N 步」里等于没提示 */
      if (block.kind === 'notice') { run = null; out.push({ kind: 'notice', bi, block }); return; }
      if (!run) { run = { kind: 'run', first: bi, items: [] }; out.push(run); }
      run.items.push({ bi, block });
    });
    return out;
  }

  function runCounts(steps) {
    const by = {};
    steps.forEach((s) => {
      const label = s.label || TOOL_LABEL[s.tool] || s.tool || '工具';
      by[label] = (by[label] || 0) + 1;
    });
    return Object.keys(by).map((k) => (by[k] > 1 ? `${k} ×${by[k]}` : k));
  }

  function runState(items) {
    const steps = items.filter((x) => x.block.kind === 'step').map((x) => x.block);
    const failed = steps.filter((s) => s.status === 'error' || s.status === 'blocked');
    const waiting = steps.filter((s) => s.status === 'confirm');
    const running = steps.filter((s) => s.status === 'running');
    if (running.length) {
      const at = steps.indexOf(running[0]) + 1;
      return { tone: 'run', title: `正在执行：${running[0].label || TOOL_LABEL[running[0].tool] || running[0].tool}`,
        note: `第 ${at} / ${steps.length} 步` };
    }
    if (waiting.length) return { tone: 'ask', title: `${waiting.length} 步等你确认`, note: `共 ${steps.length} 步` };
    if (failed.length && failed.length === steps.length) {
      return { tone: 'bad', title: `${failed.length} 步没成功`, note: '' };
    }
    if (steps.length) {
      return { tone: failed.length ? 'warn' : 'ok',
        title: failed.length
          ? `完成 ${steps.length - failed.length} 步 · ${failed.length} 步没成功`
          : `已完成 ${steps.length} 步`, note: '' };
    }
    return { tone: 'think', title: '思考过程', note: '' };
  }

  function runHtml(seg, msg, mi) {
    const key = `${msg.id}:${seg.first}`;
    const steps = seg.items.filter((x) => x.block.kind === 'step').map((x) => x.block);
    const head = runState(seg.items);
    const busy = seg.items.some((x) => x.block.status === 'running' || x.block.status === 'confirm');
    const auto = !!(msg.streaming || msg.active) || busy;
    const open = Object.prototype.hasOwnProperty.call(runOpen, key) ? runOpen[key] : auto;
    const chips = runCounts(steps).slice(0, 4);
    const waiting = steps.filter((s) => s.status === 'confirm').length;
    const acts = waiting > 1
      ? '<span class="ag-proc-acts">'
        + `<button class="ag-mini" data-ag="skipall" data-mi="${mi}">全部跳过</button>`
        + `<button class="ag-primary" data-ag="runall" data-mi="${mi}">全部执行</button></span>`
      : '';
    const body = seg.items.map((x) => (x.block.kind === 'step'
      ? stepHtml(x.block, mi, x.bi)
      : thinkHtml(x.block, x.bi, msg))).join('');
    return `<details class="ag-proc t-${head.tone}" data-run="${esc(key)}"${open ? ' open' : ''}>`
      + '<summary><i class="ag-proc-ico"></i>'
      + `<b class="ag-proc-t">${esc(head.title)}</b>`
      + (head.note ? `<em class="ag-proc-n">${esc(head.note)}</em>` : '')
      + (chips.length ? `<span class="ag-proc-chips">${chips.map((c) => `<i>${esc(c)}</i>`).join('')}</span>` : '')
      + acts + '</summary>'
      + `<div class="ag-proc-body">${body}</div></details>`;
  }

  /* 用户自己的话按纯文本渲染：自己打的 `---`、`<` 不该被当成排版语法。 */
  function plainHtml(text) {
    return esc(text).split(/\r?\n/).map((line) => line || '&nbsp;').join('<br>');
  }

  function msgBodyHtml(msg, mi, plain) {
    const segs = msgSegments(msg);
    if (!segs.length) return '';
    return segs.map((seg) => (seg.kind === 'run'
      ? runHtml(seg, msg, mi)
      : seg.kind === 'notice'
        ? `<div class="ag-note" data-blk="${seg.bi}">${esc(seg.block.text || '')}</div>`
        : `<div class="ag-btext" data-blk="${seg.bi}">${plain ? plainHtml(seg.block.text) : mdToHtml(seg.block.text)}</div>`)).join('');
  }

  /* 等待态要把「在等什么、等了多久」说出来。原来只有一句「正在作答」，
     而且从响应头到达那一刻就开始算——首字出来前那几秒屏幕上没有任何变化，
     用户唯一的判断依据就是「它死了没有」。这里改成两段 + 计时。 */
  function waited(m) {
    if (!m.phaseStart) return 0;
    return Math.max(0, Math.round((Date.now() - m.phaseStart) / 1000));
  }

  function actText(m) {
    const steps = stepsOf(m);
    const running = steps.find((s) => s.status === 'running');
    if (running) return `正在执行：${running.label || TOOL_LABEL[running.tool] || running.tool}`;
    if (m.active) return `正在执行第 ${m.active} 步 · 共 ${steps.length} 步`;
    const secs = waited(m);
    const clock = secs >= 1 ? ` · ${secs}s` : '';
    if (m.phase === 'connecting') {
      /* 进程型接法（本机 CLI）这段时间花在拉起进程上，说清楚比含糊的「连接模型」有用 */
      return (isCliKind() ? '启动本机 CLI' : '正在连接模型') + clock;
    }
    if (m.phase === 'answering') return '等待首字' + clock;
    return '正在处理' + clock;
  }

  function msgHtml(m, index) {
    if (m.kind === 'tool') return `<div class="ag-note">${esc(m.content || '')}</div>`;
    const isUser = m.role === 'user';
    const who = isUser ? '我' : ((currentAgent() && currentAgent().name) || '助手');
    const act = (m.streaming || m.active)
      ? `<div class="ag-act"><span class="ag-act-dot"></span>${esc(actText(m))}</div>` : '';
    const err = m.error ? `<div class="ag-err">${esc(m.error)}</div>` : '';
    const caret = m.streaming ? '<span class="ag-caret" aria-hidden="true"></span>' : '';
    const body = textOf(m);
    const actions = (body && !m.streaming)
      ? '<div class="ag-msg-actions">'
        + `<button class="ag-action" data-ag="copy" data-mi="${index}">复制</button>`
        + `<button class="ag-action" data-ag="quote" data-mi="${index}">引用</button>`
        + (isUser ? '' : `<button class="ag-action" data-ag="reask" data-mi="${index}">重问</button>`)
        + '</div>'
      : '';
    const extras = isUser && (m.refs || []).length ? refsHtml(m.refs, false) : '';
    const files = (m.attachments || []).length ? attsHtml(m.attachments, false) : '';
    return `<div class="ag-msg ${m.role}" data-mid="${esc(m.id)}">`
      + `<div class="ag-who"><i class="ag-av">${isUser ? '你' : '✦'}</i>${esc(who)}</div>${act}`
      + `<div class="ag-bubble"><div class="ag-bubble-text">${msgBodyHtml(m, index, isUser)}${caret}</div>`
      + extras + files + err + actions + '</div></div>';
  }

  function renderMessages() {
    if (!el.messages) return;
    if (el.quick) el.quick.hidden = state.messages.length > 0;
    const stick = isNearBottom() || el.messages.dataset.forceBottom === '1';
    if (!state.messages.length) {
      el.messages.innerHTML = state.agents.length
        ? '<div class="ag-empty"><b>可以从下面一个问题开始</b><br>'
          + '我可以读画布、改提示词、建节点、连线或触发生成。</div>'
        : '<div class="ag-empty"><b>还没有配置 AI 助手</b><br>在「设置 → AI 助手」里填一个 API 地址、Key 和模型就能用。'
          + '<br><button class="ag-primary" data-ag="manage">打开设置</button></div>';
    } else {
      el.messages.innerHTML = state.messages.map(msgHtml).join('');
    }
    el.messages.dataset.forceBottom = '0';
    scrollMessages(stick);
  }

  /* 流式增量只补最后一个文本块，不重排整条消息——
     每来一个字就 innerHTML 整棵树，长回答会肉眼可见地卡。 */
  let flushRaf = 0;

  function scheduleFlush(msg, index) {
    if (flushRaf) return;
    flushRaf = requestAnimationFrame(() => {
      flushRaf = 0;
      patchStreaming(msg, index);
      scrollMessages();
    });
  }

  function patchStreaming(msg, index) {
    const host = el.messages && el.messages.querySelector(`[data-mid="${msg.id}"] .ag-bubble-text`);
    if (!host) { renderMessages(); return; }
    const last = msg.blocks[msg.blocks.length - 1];
    const bi = msg.blocks.length - 1;
    if (last && last.kind === 'text') {
      const cell = host.querySelector(`[data-blk="${bi}"]`);
      if (cell) {
        cell.innerHTML = mdToHtml(last.text);
        return;
      }
    }
    host.innerHTML = msgBodyHtml(msg, index)
      + (msg.streaming ? '<span class="ag-caret" aria-hidden="true"></span>' : '');
  }

  function autosizeInput() {
    if (!el.text) return;
    el.text.style.height = 'auto';
    el.text.style.height = `${Math.min(180, Math.max(62, el.text.scrollHeight))}px`;
  }

  function usePrompt(text) {
    if (!el.text) return;
    el.text.value = String(text || '');
    autosizeInput();
    el.text.focus();
  }

  /* ------------------------------ 消息与步骤执行 ------------------------------ */

  /* 推理模型的思考增量：单独成块（kind='think'），**不进 msg.content** ——
     content 会随历史回喂模型，模型会把自己上次的推理过程当成对话内容。 */
  function pushThinking(msg, delta) {
    const text = String(delta || '');
    if (!text) return;
    const last = msg.blocks[msg.blocks.length - 1];
    if (last && last.kind === 'think') {
      last.raw = (last.raw || '') + text;
      last.text = scrub(last.raw);
    } else msg.blocks.push({ kind: 'think', text: scrub(text), raw: text });
  }

  /* 后端系统提示（契约：{"type":"notice","text":"..."}，如 tools 被上游拒绝后
     降级为无工具重试）。单独成块（kind='notice'）只给人看：textOf/thinkOf/
     saveSession 都不读它，所以不进历史正文、不回喂模型污染上下文——
     与 think 块同一待遇，只是渲染成常显的一行系统提示而不是折叠思考。 */
  function pushNotice(msg, text) {
    const value = String(text || '').trim();
    if (!value) return;
    const last = msg.blocks[msg.blocks.length - 1];
    if (last && last.kind === 'notice' && last.text === value) return;
    msg.blocks.push({ kind: 'notice', text: value });
  }

  function pushText(msg, delta) {
    const text = String(delta || '');
    if (!text) return;
    const last = msg.blocks[msg.blocks.length - 1];
    if (last && last.kind === 'text') {
      last.raw = (last.raw || '') + text;
      last.text = scrub(last.raw);
    } else msg.blocks.push({ kind: 'text', text: scrub(text), raw: text });
    /* content 跟着块走（已清洗）：落盘、回看、渲染读的是同一份。 */
    msg.content = textOf(msg);
  }

  function pushStep(msg, event) {
    msg.blocks.push({
      kind: 'step', tool: String(event.tool || ''), label: String(event.label || ''),
      brief: String(event.brief || ''), args: event.args || {},
      status: 'pending', result: null, ms: 0, note: String(event.error || ''),
      bad: !!event.bad,
    });
  }

  /* 服务端执行的工具（原生 function calling）：卡片到达时已经执行完。
     status 用 'server' —— 不进 runPending（前端没有这些工具的实现），
     也不进 sendResults（结果已在服务端回喂过模型，再传就是重复）。 */
  function pushServerStep(msg, event) {
    /* 后端先发 step 宣告、再发 step_done：把同名 pending 卡就地合并成
       已完成卡，别另建一张——否则 pending 卡会被当画布工具执行，
       每个服务端工具都多一张「未支持」红卡（2026-12-25 实测）。 */
    const pending = [...msg.blocks].reverse().find((b) => b.kind === 'step'
      && b.status === 'pending' && b.tool === String(event.tool || ''));
    if (pending) {
      pending.status = 'server';
      pending.label = String(event.label || pending.label || '');
      pending.brief = String(event.brief || pending.brief || '');
      pending.result = { ok: event.ok !== false, summary: event.note || '' };
      pending.note = String(event.note || '');
      pending.bad = false;
      return;
    }
    msg.blocks.push({
      kind: 'step', tool: String(event.tool || ''), label: String(event.label || ''),
      brief: String(event.brief || ''), args: event.args || {},
      status: 'server', result: { ok: event.ok !== false, summary: event.note || '' },
      ms: 0, note: String(event.note || ''), bad: false,
    });
  }

  function saveSession() {
    if (!state.agentId || !state.canvasId) return;
    const messages = state.messages.filter((m) => !m.kind && (m.role === 'user' || m.role === 'assistant')
      && !m.streaming).map((m) => {
      const row = { role: m.role, content: textOf(m), thinking: thinkOf(m) };
      if (m.role === 'user' && (m.attachments || []).length) row.attachments = m.attachments;
      if (m.role === 'user' && (m.refs || []).length) row.refs = m.refs;
      /* 步骤连入参带结果一起落盘：以前只存正文，刷新之后助手只剩一句「我先读一下…」，
         既看不到它调了什么，也看不到返回了什么。 */
      const steps = stepsOf(m);
      if (steps.length) {
        row.steps = steps.map((s) => ({ tool: s.tool, brief: s.brief || stepResultText(s),
          status: s.status, args: s.args, result: s.result }));
      }
      return row;
    });
    postJson(`${API}/agents/session`, { canvas_id: state.canvasId,
      agent_id: state.agentId, thread_id: state.threadId, messages })
      /* 首次会话后端顺手建了线程并把 id 交回来，这里回填 —— 不回填的话下一轮
         还带空 id，只能靠后端「落到当前线程」兜着，切过线程后就会写错地方。
         标题跟着第一条消息走：存完把左栏刷一遍，不然新任务在侧栏里还叫「新会话」。 */
      .then((box) => {
        if (!state.threadId && box && box.thread_id) state.threadId = box.thread_id;
        if (state.desk) loadOverview();
      })
      .catch(() => { /* 会话没存上不打断对话 */ });
  }

  /* 一步的执行：权限、能力、异常都在这里收口，卡片状态就地更新。
     不抛给调用方——一轮里有 5 步，第 2 步失败不该让后 3 步全不跑。 */
  async function execStep(step, msg) {
    if (!groupOf(step.tool)) {
      step.status = 'error';
      /* 提示必须报「能用什么」。以前这里写死了「请改用 node.get / node.connect」，
         一旦 node.get 本身被判成未支持，这句话就变成自我矛盾，模型只能反复重试。 */
      const known = toolNames();
      /* 熔断：同一个名字这轮已经被拒过，就别再让模型试 —— 它没有新信息可用，
         重试只会刷出第二张一样的红卡，用户看到的就是「一直在报错」。 */
      const dead = state.deadTools || (state.deadTools = {});
      const repeats = Number(dead[step.tool] || 0);
      dead[step.tool] = repeats + 1;
      step.note = repeats
        ? `「${step.tool}」这一轮已被拒绝，不再重试。可选工具见下：`
          + (known.join(' / ') || '（当前没有可用的画布工具）')
        : `助手返回了未支持的画布工具：${step.tool}。这不是权限问题，`
          + (known.length ? `当前可用的工具是：${known.join(' / ')}` : '当前没有可用的画布工具');
      return;
    }
    if (!isAllowed(step.tool)) {
      step.status = 'blocked';
      step.note = '该助手未开启此工具权限（管理界面可开）';
      return;
    }
    /* 硬门：删除 / 大批量步骤没被用户点过「执行」就不许跑，哪怕别的路径
       把它误标成 pending。authorized 只由确认卡的执行按钮设置。 */
    if (step.risk && !step.authorized) {
      step.status = 'confirm';
      renderMessages();
      return;
    }
    const started = Date.now();
    step.status = 'running';
    renderMessages();
    /* 长任务（等出片）要把进度写回这张卡片：等待期间没有别的反馈，
       只显示「执行中」会让人以为卡死了。 */
    const mi = state.messages.indexOf(msg);
    const si = (msg.blocks || []).indexOf(step);
    step.live = '';
    stepReport = (text) => {
      if (step.live === text) return;
      step.live = text;
      paintStepLive(mi, si, text);
    };
    try {
      step.result = await runTool(step.tool, step.args || {});
      step.status = step.result && step.result.ok === false ? 'error' : 'done';
      /* generation_submit 提交成功：记下任务号，本轮收尾把产物自动挂回画布节点。
         服务端任务不经过画布生成链，不挂回的话画布上永远是空的（2026-12-26）。 */
      if (step.tool === 'generation_submit' && step.result && step.result.ok !== false) {
        const tid = String(step.result.task_id || step.result.id || '').trim();
        if (tid) {
          state.autoMount = Array.isArray(state.autoMount) ? state.autoMount : [];
          if (state.autoMount.indexOf(tid) < 0) state.autoMount.push(tid);
        }
      }
      /* 用户按了停止：这一步没跑完，但不是失败，别标红 */
      if (step.result && step.result.aborted) {
        step.status = 'skipped';
        step.note = '已停止：这一步没跑完';
      }
    } catch (err) {
      /* 用户按了停止：这一步没跑完，但不是失败，别标红 */
      if (state.aborted) {
        step.status = 'skipped';
        step.note = '已停止：这一步没跑完';
        step.result = null;
      } else {
        step.status = 'error';
        step.result = { ok: false, error: String((err && err.message) || err) };
      }
    } finally {
      stepReport = null;
      step.live = '';
    }
    step.ms = Date.now() - started;
    renderMessages();
    saveSession();
  }

  function stepResultText(step) {
    const fields = resultFields(step)
      .filter(([label]) => label !== '原因')
      .map(([label, value]) => `${label} ${value}`);
    if (step.status === 'error' || step.status === 'blocked') {
      return step.note || (step.result && step.result.error) || '失败';
    }
    if (step.status === 'skipped') return '用户跳过';
    return fields.join('，') || step.brief || '完成';
  }

  /* 顺序执行待办步骤，每步都当场把卡片点亮——用户看得到「第 2 步在跑」，
     这正是以前那版最缺的东西（旧版一次只跑一步、跑完还要等模型回话）。 */
  async function runPending(msg) {
    if (state.runningMsg) return;
    const steps = stepsOf(msg);
    if (!steps.some((step) => step.status === 'pending')) return;
    state.runningMsg = msg;
    try {
      for (let i = 0; i < steps.length; i += 1) {
        if (state.aborted) break;
        if (steps[i].status !== 'pending') continue;
        msg.active = i + 1;
        renderMessages();
        await execStep(steps[i], msg);
      }
      if (state.aborted) {
        // 点了「停止」就把没跑的步骤标成跳过，别让卡片永远停在「待执行」——
        // 那会让用户以为助手还在后台干活。
        steps.forEach((step) => { if (step.status === 'pending') step.status = 'skipped'; });
      }
    } finally {
      msg.active = 0;
      state.runningMsg = null;
      renderMessages();
    }
    /* 停了就是停了：不再把结果回喂给模型。否则「停止」之后助手会自己再发一轮，
       用户看到的就是「怎么点了停止还在跑」。 */
    if (state.aborted) return;
    /* 回喂前兜底：本批 generation_submit 若已成功、产物还没挂回，先补挂。 */
    try { await flushAutoMount(msg, true); } catch (err) { /* 挂回失败不挡回喂 */ }
    await sendResults(msg);
  }

  /* 把这一轮的执行结果结构化回传。改成传对象而不是把 JSON 贴进用户消息里：
     后端能把它整理成「第 2 步失败：找不到节点」这种人话，
     比让模型自己读嵌套 JSON 准，也不再污染会话正文。 */
  async function sendResults(msg) {
    const done = stepsOf(msg).filter((step) => ['done', 'error', 'blocked', 'skipped']
      .includes(step.status));
    if (!done.length) return;
    if (state.aborted) return;
    /* 轮次上限挪到结果算完之后再判：要先知道这一批是不是整批全失败。 */
    /* 结果带 data（工具返回的结构化数据）：模型跑完 node.list 要能
       看到节点 id、跑完 generate 要能看到产物 URL，否则它只能瞎猜或反问用户。
       摘要给人看，data 给模型用——两头都要。长字符串截 300 字，总量由后端
       result_digest 的 step/data 预算控制。 */
    const results = done.map((step) => {
      const row = { tool: step.tool,
        ok: step.status === 'done', summary: stepResultText(step) };
      if (step.result && typeof step.result === 'object'
        && step.status !== 'skipped') {
        try {
          row.data = JSON.parse(JSON.stringify(step.result, (key, value) =>
            (typeof value === 'string' && value.length > 300
              ? value.slice(0, 300) + '…' : value)));
        } catch (err) { row.data = null; }
      }
      return row;
    });
    /* 到顶先别停：还有步骤要跑、且上一批不是整批全失败，就自动再续一批。
       整批全失败说明它卡住了，再续只是把同一个错再犯一遍。 */
    const allFailed = !!results.length && results.every((r) => !r.ok);
    const over = state.hops >= MAX_ROUNDS;
    if (over && (allFailed || (state.batches || 0) >= MAX_BATCHES - 1)) {
      msg.blocks.push({ kind: 'text',
        text: `\n（已自动连跑 ${MAX_BATCHES} 批（每批 ${MAX_ROUNDS} 轮）工具，先停在这里。要继续就再发一句。）` });
      renderMessages();
      return;
    }
    if (over) { state.batches = (state.batches || 0) + 1; state.hops = 0; }
    state.hops += 1;
    await send('', { internal: true, results });
  }

  /* 流结束：把「待执行 / 待确认」的结论先落到卡片状态上。
     只读工具直接排进队列（读不会破坏画布）；write / delete 在「自动执行」关闭时
     停在待确认——审批要发生在动作之前，不是事后给个撤销按钮。 */
  function finishStream(msg) {
    msg.streaming = false;
    msg.phase = '';
    if (!textOf(msg) && !stepsOf(msg).length) {
      msg.blocks.push({ kind: 'text', text: '（没有收到回复）' });
    }
    /* 兜底：老后端 / 第三方 provider 不切块时，正文里还留着工具块。
       不兜这一下，升级顺序反过来（服务端未更新）就会变成「工具静默消失」。 */
    if (!stepsOf(msg).length && textOf(msg).indexOf('```agent-tool') >= 0) {
      const parsed = parseToolCalls(textOf(msg));
      /* 思考过程与 notice 块要留着：这条兜底只该重建正文与步骤，把它们一起
         抹掉，界面上「思考过程」/降级提示会在流结束后凭空消失。 */
      const keepThink = (msg.blocks || [])
        .filter((b) => b.kind === 'think' || b.kind === 'notice');
      msg.blocks = [...keepThink, { kind: 'text', text: parsed.text }];
      parsed.calls.forEach((call) => msg.blocks.push({ kind: 'step', tool: call.name,
        label: TOOL_LABEL[call.name] || call.name, brief: '', args: call.args,
        status: 'pending', result: null, ms: 0, note: '', bad: false }));
      msg.content = parsed.text;
    }
    stepsOf(msg).forEach((step) => {
      if (step.bad) {
        step.status = 'error';
        step.note = step.note || '工具块没读懂，已跳过';
      }
    });
    gateSteps(stepsOf(msg));
  }

  async function send(text, opts) {
    const options = opts || {};
    const results = Array.isArray(options.results) ? options.results : [];
    const body = String(text || '').trim();
    const files = Array.isArray(options.attachments) ? options.attachments : [];
    const refs = Array.isArray(options.mentions) ? options.mentions : [];
    if (state.busy && !options.internal) return;
    /* 停止之后的续发一律作废 —— 这是「停了还在跑」的另一半原因。 */
    if (options.internal && state.aborted) return;
    if (!body && !results.length && !files.length) return;
    const agent = currentAgent();
    if (!agent) { openConfig(); return; }
    if (!options.internal) { state.hops = 0; state.batches = 0; }
    if (!options.internal) state.aborted = false;
    /* 熔断计数按「用户发一句话」为一轮重置：上一句话里被拒的工具名不该连带
       影响下一句（用户可能正是改了问法来绕开它）。 */
    if (!options.internal) { state.deadTools = {}; state.turnModifyCount = 0; }
    /* 用户消息也要有正文块：历史回喂、落盘、渲染都走 textOf(m)，
       blocks 留空的话用户自己说的话在下一轮就消失了（多轮对话等于只有最后一句）。 */
    state.messages.push({ id: uid(), role: 'user', kind: options.internal ? 'tool' : '',
      blocks: options.internal ? [] : [{ kind: 'text', text: body }],
      content: options.internal ? `已执行 ${results.length} 步 · 结果已回传` : body,
      attachments: files, refs });
    const msg = { id: uid(), role: 'assistant', blocks: [], content: '',
      streaming: true, phase: 'connecting', phaseStart: Date.now(), active: 0, error: '' };
    state.messages.push(msg);
    const index = state.messages.length - 1;
    // 工具结果回传是「同一轮对话的续发」，不抢外层 send 的 busy/controller 所有权
    const ownsBusy = !options.internal;
    if (ownsBusy) state.busy = true;
    state.error = '';
    renderMessages();
    render();
    const controller = new AbortController();
    state.controller = controller;
    /* 等待态要「动」：秒数每 500ms 走一格，用户才知道它还活着。
       首字一到 phase 就清空，这时这条计时自然变成空转，最后一帧会自己停。 */
    const tick = setInterval(() => {
      if (!msg.streaming) { clearInterval(tick); return; }
      if (msg.phase) renderMessages();
    }, 500);
    try {
      const history = state.messages.slice(0, index - 1)
        .filter((m) => !m.kind && (m.role === 'user' || m.role === 'assistant') && !m.streaming)
        .slice(-24)
        /* 工具轨迹只给最近 TRACE_MESSAGES 条：再早的轮次正文已经够用，
           全量带上会把上下文撑大，反而挤掉用户真正说过的话。 */
        .map((m, i, all) => ({ role: m.role,
          content: historyText(m, i >= all.length - TRACE_MESSAGES) }));
      /* canvas_id 不能省：后端靠它决定要不要拼「画布工具协议」（工具清单 + 参数
         格式 + 一轮最多 4 个动作）与流程配置，也靠它回退到本画布绑定的助手。
         漏了它，模型从没收到过工具清单，只能凭先验猜工具名 —— 表现就是
         「未支持的画布工具」和「光说不做」（2026-12-07 现场）。 */
      /* 画布概览在这里才拼：上面已经把「等待首字」的态渲染出去了，拼图最坏要
         2.5s（等缩略图），放在消息气泡之前会让用户以为「点了发送没反应」。
         工具结果续跑（internal）不带：一轮对话可能续跑三四次，每次都塞一张
         几十 KB 的图，既贵又会把用户自己 @ 的图挤出 MAX_IMAGES 名额 —— 而
         续跑时模型要的是「上一轮改成了什么」，不是「画布长什么样」。 */
      let shot = '';
      if (state.shotOn && !options.internal) {
        try { shot = await canvasOverview(); } catch (err) { shot = ''; }
      }
      const payload = { agent_id: state.agentId, model: state.model,
        message: body, messages: history, tool_results: results,
        canvas_id: state.canvasId,
        /* 附件与 @ 引用：后端 routes_agent 早就读这两个字段（全局助手一直在用），
           画布面板不传就等于「传了图助手看不见、@ 了节点只能靠猜名字」。
           mentions 的契约只有节点 / 素材（agent_mentions 只认这两种），
           技能走下面那条独立字段。 */
        attachments: files,
        mentions: refs.filter((r) => r && r.kind !== 'skill'),
        /* `/` 点名的技能：只带 pack + path，正文不进上下文 —— 后端拼一句
           「先读原文再动手」，读多少页由助手自己 skill.read 决定。 */
        skills: refs.filter((r) => r && r.kind === 'skill' && r.pack && r.path)
          .map((r) => ({ pack: r.pack, path: r.path, name: r.name || '' })),
        /* 画布概览单独一个字段，不塞进 attachments：它不是用户上传的东西，
           混进清单会让模型以为「用户给了我一屏截图」；而且 attachments 会跟着
           消息存进会话，一张 200KB 的 data URL 留在历史里既撑爆存档也没用。 */
        canvas_image: shot,
        context: state.ctxOn ? buildContext() : '' };
      const res = await fetch(`${API}/agents/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal: controller.signal,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(typeof data.detail === 'string' ? data.detail : `请求失败 ${res.status}`);
      }
      msg.phase = 'answering';
      renderMessages();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        let cut;
        while ((cut = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, cut).trim();
          buf = buf.slice(cut + 1);
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw || raw === '[DONE]') continue;
          let obj;
          try { obj = JSON.parse(raw); } catch (err) { continue; }
          /* 只有 type=error 才是这一轮的致命错误。step 事件里也带 error
             （模型吐了不合法的工具块），后端明说「已跳过，不影响后面的回复」，
             pushStep 会把它当卡片备注 —— 这里若照旧抛，整轮回复就被掐断，
             后面的正文全丢。type 缺省的裸 {"error":…} 仍按老后端兼容处理。 */
          if (obj.type === 'error' || (!obj.type && obj.error)) throw new Error(obj.error);
          if (obj.type === 'step') { pushStep(msg, obj); renderMessages(); continue; }
          if (obj.type === 'step_done') { pushServerStep(msg, obj); renderMessages(); continue; }
          if (obj.type === 'thinking') { pushThinking(msg, obj.delta); scheduleFlush(msg, index); continue; }
          if (obj.type === 'notice') { pushNotice(msg, obj.text); renderMessages(); continue; }
          if (obj.type === 'text') {
            /* 字一出来，等待态就该消失：计时器停在「等待首字 6s」只会碍眼 */
            if (msg.phase) { msg.phase = ''; renderMessages(); }
            pushText(msg, obj.delta);
            scheduleFlush(msg, index);
            continue;
          }
          if (obj.type === 'done') continue;
          // 老后端只发 choices：留着这条分支，前端能先升级、后升级服务端
          const delta = obj.choices && obj.choices[0] && obj.choices[0].delta;
          if (delta && delta.content) {
            pushText(msg, delta.content);
            scheduleFlush(msg, index);
          }
        }
      }
      finishStream(msg);
      renderMessages();
      saveSession();
      if (stepsOf(msg).some((step) => step.status === 'pending')) {
        /* 先挂回已成功的服务端任务：模型下一轮读到的画布已经带着产物，
           不会再当它「没出来」。补节点放到 runPending 收尾（finalPass）。 */
        try { await flushAutoMount(msg, false); } catch (err) { /* 挂回失败不挡续跑 */ }
        if (!state.aborted) await runPending(msg);
      } else {
        /* 这一轮已结束（没有待执行步骤）：挂回 + 必要时补节点，画布上看得见产物。 */
        try { await flushAutoMount(msg, true); } catch (err) { /* 挂回失败不影响正文 */ }
      }
    } catch (err) {
      msg.streaming = false;
      msg.phase = '';
      if (state.aborted) {
        /* 用户自己点了停止：这不是错误，别把 abort 的英文原文甩到脸上；
           没跑的步骤标成「已跳过」，否则卡片会永远停在「待执行」。 */
        stepsOf(msg).forEach((step) => {
          if (step.status === 'pending' || step.status === 'confirm') step.status = 'skipped';
        });
        if (!textOf(msg) && !stepsOf(msg).length) {
          msg.blocks.push({ kind: 'text', text: '（已停止）' });
        }
      } else {
        if (!textOf(msg) && !stepsOf(msg).length) {
          msg.blocks.push({ kind: 'text', text: '（没有收到回复）' });
        }
        msg.error = String((err && err.message) || err);
      }
      renderMessages();
    } finally {
      clearInterval(tick);
      if (ownsBusy) state.busy = false;
      if (state.controller === controller) state.controller = null;
      /* 收在球里也在干活：这一轮结束给球挂个红点，别让用户以为它没动 */
      if (ownsBusy && state.ball && !state.aborted) state.unread += 1;
      render();
    }
  }

  /* ------------------------------ 助手状态 ------------------------------ */

  /* 画布助手只认「内置本地代理」（模型 + 本地工具循环）：网页版（`<站点>-web`）
     不进这里的选择器，也不进设置列表（2026-12-05 拍板——网页账号禁不起画布助手
     的高频调用，会封号；网页模型只在提示词框的扩写 / 润色里可选）。过滤只有这一处。 */
  function panelAgents(rows) {
    return (rows || []).filter((a) => a && a.id && !isWebKind(a.type));
  }

  async function loadAgents() {
    const data = await apiJson(`${API}/agents`);
    state.agents = panelAgents(data.agents);
    state.tools = data.tools || {};
  }

  /* 模型是「这条会话的偏好」，不是「新会话的开关」：记住它、换掉它，
     线程和消息都一动不动。键用「画布 × 助手」，同一块画布换助手各记各的。 */
  function modelKey() {
    return `${state.canvasId}#${state.agentId}`;
  }

  /* 候选清单只有一个来源：`agent.model_options`（后端按助手接法算的）。
     `agent.models` 是「用户在设置里钉的那个模型」，不是清单 —— 拿它当候选就会
     出现「换个模型就没得选」或者「替用户选了一个他没选过的」。 */
  function modelNames(agent) {
    const rows = (agent && agent.model_options) || [];
    if (rows.length) {
      return rows.map((m) => String((m && m.name) || '')).filter(Boolean);
    }
    return ((agent && agent.models) || []).map((m) => String(m || '')).filter(Boolean);
  }

  /* 「什么都不选」这一项的文字：后端说得出默认档叫什么就照它写（本机 CLI 会说清是
     用哪个模型），说不出的接口型接法就没有这一项，保持原来的「第一项即默认」。 */
  function autoModelLabel(agent) {
    return String((agent && agent.model_default_label) || '');
  }

  function restoreModel() {
    const agent = currentAgent();
    const list = modelNames(agent);
    const saved = state.models[modelKey()];
    state.model = list.indexOf(saved) >= 0
      ? saved
      : (autoModelLabel(agent) ? '' : (list[0] || ''));
  }

  /* 模型下拉里的能力标签：把「设置 → 模型接入」里勾的领域压成单字（文 / 图 / 视 / 音）。
     用户要在「会写字的」和「能看图的」之间挑，只看到名字是挑不出来的。 */
  const MODALITY_SHORT = { text: '文', image: '图', video: '视', audio: '音' };

  function modelOptionLabel(name) {
    const agent = currentAgent();
    const row = ((agent && agent.model_options) || [])
      .filter((m) => m && m.name === name)[0];
    const text = String((row && row.label) || name);
    const tags = ((row && row.domains) || [])
      .map((key) => MODALITY_SHORT[key] || '').filter(Boolean).join('');
    return tags ? `${text} · ${tags}` : text;
  }

  function chooseModel(name) {
    const agent = currentAgent();
    const list = modelNames(agent);
    const next = String(name || '');
    /* 空值 = 回到助手的默认档：只有声明得出默认档的接法才有这一项（本机 CLI）。
       接口型接法没有「默认档」这个概念，空值一律忽略。 */
    if (next === '' && autoModelLabel(agent)) {
      if (state.model === '') { syncSelects(); return; }
      state.model = '';
      state.models[modelKey()] = '';
      savePrefs();
      maybePrewarm();          // 换了模型就是另一个进程（键里有模型名）
      render();
      return;
    }
    if (!list.length) { state.model = ''; render(); return; }
    /* 不在列表里的值一律忽略：宁可留在旧模型，也不要悄悄换成第一个 */
    if (list.indexOf(next) < 0) { syncSelects(); return; }
    if (next === state.model) return;
    state.model = next;
    state.models[modelKey()] = next;
    savePrefs();
    maybePrewarm();            // 新模型是一个新会话：趁用户还没发，先建好
    /* 只重画下拉与状态，**不碰** state.messages / state.threadId / 正在跑的流：
       换模型的意思就是「下一轮换个脑子接着说」，不是「重开一段」。 */
    render();
  }

  async function loadState() {
    try {
      const data = await apiJson(`${API}/agents/state?canvas_id=${encodeURIComponent(state.canvasId)}`);
      state.agents = panelAgents(data.agents);
      state.tools = data.tools || state.tools;
      state.agentId = data.agent_id || '';
      /* 这块画布还没绑助手时，后端会「退而取第一个可用助手」（见 _pick_agent），
         前端必须按同一套口径显示，否则面板上模型下拉永远是「（未设置模型）」，
         用户以为模型没配好，其实只是这里没选——2026-11-23 CDP 复现过。
         只改本地显示，不写绑定：用户没选过就还没选过，别偷偷改画布设置。
         绑定的是网页版也不显示（面板不可选 web）：退到第一个可用助手会让用户
         以为网页版还在用，说清楚比默默换号强。 */
      if (!state.agentId && (state.agents || []).length) {
        state.agentId = state.agents[0].id;
      }
      if (state.agentId && !(state.agents || []).some((a) => a.id === state.agentId)) {
        const wasWeb = (data.agents || []).some((a) => a.id === state.agentId
          && isWebKind(a.type));
        state.agentId = ((state.agents || [])[0] || {}).id || '';
        if (wasWeb) {
          /* 绑定的是网页版助手：面板不可选 web（2026-12-05 拍板，网页账号禁不起
             画布助手高频调用），退到第一个可用助手，并明说换过号，不静默。 */
          state.error = '本画布绑定的网页版助手已停用（网页账号禁不起画布助手高频调用）';
          if (state.agentId) {
            state.error += '，已换用「' + (((state.agents || [])[0] || {}).name || '第一个可用助手') + '」';
          }
          state.error += '。网页版只在提示词框的扩写 / 润色里可选。';
        }
      }
      state.threadId = data.thread_id || '';
      state.threads = data.threads || [];
      state.messages = toMessages(data.messages);
      restoreModel();
      /* 助手与模型定下来就该预热：用户接着要读历史、想句子，这几秒不花白不花 */
      if (state.open) maybePrewarm();
    } catch (err) {
      state.error = String((err && err.message) || err);
    }
    render();
  }

  function mirrorCanvasSetting(id) {
    try {
      const s = st();
      if (s && s.canvas) {
        s.canvas.settings = Object.assign({}, s.canvas.settings || {}, { agentId: id });
        if (h3()) h3().scheduleSave();
      }
    } catch (err) { /* 画布还没载入，服务端绑定仍然有效 */ }
  }

  async function switchAgent(id) {
    if (!id || id === state.agentId) return;
    state.agentId = id;
    restoreModel();
    try {
      await postJson(`${API}/agents/bind`, { canvas_id: state.canvasId, agent_id: id });
      mirrorCanvasSetting(id);
      await loadState();
      savePrefs();
    } catch (err) {
      state.error = String((err && err.message) || err);
      render();
    }
  }

  function reconcileCanvasBinding() {
    const s = st();
    const id = s && s.canvas && s.canvas.settings && s.canvas.settings.agentId;
    if (id && id !== state.agentId && (state.agents || []).some((a) => a.id === id)) {
      switchAgent(id);
    }
  }

  /* ------------------------------ 管理配置界面 ------------------------------ */

  function newDraft() {
    /* 新建默认走 OpenAI 接口。网页版不在 AI 助手的选择器里（2026-12-05 拍板：
       网页账号被画布助手高频测试跑到封禁，web 通道只留给提示词框的扩写等
       低频一单——那里的模型选择器才列 `<站点>-web`）。 */
    return { id: '', name: '新助手', type: 'openai-http',
      site: '', account: '', base_url: '', models: [], system_prompt: '',
      temperature: 0.7, max_tokens: 0, enabled: true,
      has_key: false, key_hint: '',
      capabilities: { read: true, write: true, delete: false } };
  }

  function cfgMsg(text, bad) {
    const box = el.cfg && el.cfg.querySelector('#agCfgMsg');
    if (box) { box.textContent = text || ''; box.className = bad ? 'bad' : ''; }
  }

  function providerKind(d) {
    return String(d.type || 'openai-http').trim().toLowerCase();
  }

  /* `<站点>-web` 是网页版的类型名，站点本身在服务端站点表里：这里只拆前缀。 */
  function isWebKind(kind) {
    return String(kind || '').slice(-4) === '-web';
  }

  /* 本机命令行 agent：它在界面里是一种「运行方式」，不是可编辑的地址。
     工具仍在这台画布执行（见 app/agent_providers/cli_agent.py 的模块注释）。 */
  function isCliKind(kind) {
    return String(kind || '').trim().toLowerCase() === 'cli-agent';
  }

  /* 厂商卡（只有「OpenAI 接口」那一种接法用得上）：地址与控制台链接都来自服务端，
     页面不写任何厂商地址。选一家就把地址按它预填。 */
  function apiVendors() {
    /* 「自定义」那张卡不从这里出：下拉第一项就是「不预填地址」，再列一次是重复项 */
    return (state.vendors || []).filter((v) => !v.custom && (v.modes || [])
      .some((m) => m.mode === 'openai'));
  }

  function apiVendorOf(base) {
    const want = String(base || '').trim().replace(/\/+$/, '');
    return apiVendors().find((v) => (v.modes || []).some((m) => m.mode === 'openai'
      && String(m.base_url || '').replace(/\/+$/, '') === want)) || null;
  }

  async function loadVendors(force) {
    if (!force && state.vendors) return state.vendors;
    try {
      const data = await apiJson(`${API}/agents/vendors`);
      state.vendors = data.vendors || [];
    } catch (err) {
      state.vendors = [];
    }
    return state.vendors;
  }

  /* 「OpenAI 接口」那块：厂商下拉（选一家就把地址预填）+ 地址 + Key + 型号。
     厂商清单来自服务端，面板里不出现任何厂商地址；型号名放高级折叠里，
     因为多数人是选厂商 + 拉一个默认型号，不该天天对着两行输入框。 */
  function apiBlock(d, keyHint) {
    const rows = apiVendors();
    const picked = apiVendorOf(d.base_url);
    const opts = ['<option value="">自定义 / 不预填地址</option>'].concat(rows.map((v) => {
      const mode = (v.modes || []).find((m) => m.mode === 'openai') || {};
      return `<option value="${esc(v.id)}" ${picked && picked.id === v.id ? 'selected' : ''}>`
        + `${esc(v.label || v.id)}${mode.credits === false ? ' · 免积分' : ''}</option>`;
    })).join('');
    return `<label>厂商<select name="vendor">${opts}</select></label>`
      + (picked && picked.console
        ? `<div class="ag-provider-help"><span>已按这家预填地址；Key 在这里拿：</span>`
          + `<a href="${esc(picked.console)}" target="_blank" rel="noopener">控制台</a></div>`
        : '')
      + `<label>API 地址<input name="base_url" value="${esc(d.base_url)}" `
      + `placeholder="https://api.example.com/v1"></label>`
      + `<label>API Key<input name="api_key" type="password" autocomplete="off" `
      + `placeholder="${esc(keyHint)}"></label>`
      + `<div class="ag-key-row"><span>Key 只存服务端，列表只显示后四位。</span>`
      + `<button class="ag-mini" data-cfg="clearkey">清除已保存的 Key</button></div>`
      + '<details class="ag-advanced"><summary>高级：模型名 / 温度</summary><div class="ag-adv-body">'
      + `<label>模型（逗号分隔，第一个为默认）<input name="models" `
      + `value="${esc((d.models || []).join(', '))}"></label>`
      + `<label>温度 temperature（留空 = 不发送，只接受默认温度的模型填空）`
      + `<input name="temperature" type="number" min="0" max="2" step="0.1" `
      + `value="${d.temperature == null ? '' : esc(d.temperature)}" placeholder="0.7"></label>`
      + `<label>最大输出 max_tokens（留空 / 0 = 按模型默认）`
      + `<input name="max_tokens" type="number" min="0" max="32000" step="1" `
      + `value="${d.max_tokens ? esc(d.max_tokens) : ''}" placeholder="自动"></label>`
      + '</div></details>';
  }

  /* ---------------------------- 模型接入关联 ----------------------------
     「设置 → 模型接入」是连接 / Key / 模型目录的唯一来源。助手这边只存
     provider_ref / model_ref 两个 id，运行时由后端解引用；前端不碰明文 Key。
     只列 text / multimodal 且连接未停用的模型——图片 / 视频模型不能拿来聊天。 */
  function catalogProviderMap() {
    const map = {};
    ((state.catalog && state.catalog.providers) || []).forEach((p) => {
      if (p && p.id) map[p.id] = p;
    });
    return map;
  }

  function chatModels() {
    const provs = catalogProviderMap();
    return ((state.catalog && state.catalog.models) || []).filter((m) => {
      if (!m || !m.id) return false;
      const cap = String(m.capability || '').toLowerCase();
      if (cap !== 'text' && cap !== 'multimodal') return false;
      const provider = provs[String(m.provider || '')];
      return !!provider && provider.enabled !== false && m.enabled !== false;
    }).map((m) => {
      const provider = provs[String(m.provider || '')] || {};
      const short = String(m.id).split('/').pop();
      return { id: String(m.id), provider: String(m.provider || ''), name: short,
        label: `${provider.label || m.provider} / ${m.label || short}` };
    });
  }

  function linkModelsOf(pid) {
    return chatModels().filter((m) => m.provider === String(pid || ''));
  }

  function chatProviderOptions() {
    const ids = [];
    chatModels().forEach((m) => { if (ids.indexOf(m.provider) < 0) ids.push(m.provider); });
    const provs = catalogProviderMap();
    return ids.map((id) => {
      const provider = provs[id] || {};
      return `<option value="${esc(id)}">${esc(provider.label || id)}</option>`;
    }).join('');
  }

  function modelOptionsFor(pid, selected) {
    const rows = linkModelsOf(pid);
    if (!rows.length) return '<option value="">（这条连接没有文本模型）</option>';
    return rows.map((m) => `<option value="${esc(m.id)}"`
      + `${m.id === selected ? ' selected' : ''}>${esc(m.label)}</option>`).join('');
  }

  async function loadCatalog() {
    try {
      const data = await apiJson(`${API}/model-providers`);
      state.catalog = { providers: data.providers || [], models: data.models || [] };
    } catch (err) {
      /* 接入页打不开不该挡住助手配置：下拉空着，用户仍能手填地址与模型 */
      state.catalog = { providers: [], models: [] };
    }
  }

  /* 选了关联后，地址 / Key / 模型输入框改成只读展示：真正的值由服务端从
     模型接入读。这样界面上看得见用的是哪条连接，又不会误导用户去改一个
     根本不生效的字段。 */
  function syncLinkFields() {
    if (!el.cfg || !state.draft) return;
    const d = state.draft;
    const pid = String(d.provider_ref || '');
    const rows = linkModelsOf(pid);
    if (pid && !rows.some((m) => m.id === d.model_ref)) {
      d.model_ref = rows.length ? rows[0].id : '';
    }
    if (!pid) d.model_ref = '';
    const sel = el.cfg.querySelector('[name="provider_ref"]');
    if (sel) sel.value = pid;
    const msel = el.cfg.querySelector('[name="model_ref"]');
    if (msel) msel.innerHTML = modelOptionsFor(pid, d.model_ref);
    /* 没关联时这个下拉没有可选值，露出「（这条连接没有文本模型）」只会误导。 */
    const mrow = el.cfg.querySelector('#agModelRefRow');
    if (mrow) mrow.hidden = !pid;
    const provider = catalogProviderMap()[pid] || {};
    const hint = el.cfg.querySelector('#agLinkInfo');
    if (hint) {
      const linkable = chatModels().length;
      hint.textContent = pid
        ? `地址、Key 与模型都来自「设置 → 模型接入」的“${provider.label || pid}”，手工填写的地址与 Key 会忽略。`
        : (linkable
          ? `已检测到 ${linkable} 个可用文本模型；选一条连接后地址、Key、模型都会自动读取，不用手填。`
          : '还没有可用的文本模型，可先到「设置 → 模型接入」添加，或继续手工填写地址与 Key。');
    }
    ['base_url', 'api_key', 'models'].forEach((name) => {
      const node = el.cfg.querySelector(`[name="${name}"]`);
      if (node) node.readOnly = !!pid;
    });
    const clear = el.cfg.querySelector('[data-cfg="clearkey"]');
    if (clear) clear.disabled = !!pid;
    const base = el.cfg.querySelector('[name="base_url"]');
    if (base && pid) base.value = provider.base || '';
    const models = el.cfg.querySelector('[name="models"]');
    if (models && pid) models.value = rows.map((m) => m.name).join(', ');
  }

  function renderConfig() {
    if (!el.cfg) return;
    if (!state.draft) state.draft = newDraft();
    const d = state.draft;
    const caps = d.capabilities || {};
    const agents = state.agents || [];
    let kind = providerKind(d);
    /* 运行方式有两种：内置本地代理（模型接口 + 本地工具循环）与本机命令行 agent。
       codex-cli 与网页版（`<站点>-web`）仍不在界面里：老数据按接口那条呈现。
       网页版不进 AI 助手（2026-12-05 拍板：网页账号禁不起画布助手的高频调用，
       web 通道只留给提示词框的扩写 / 润色）：老 web 草稿打开时直接按本地代理
       呈现并提示，保存后就落回接口型。 */
    state.webFallback = false;
    if (kind !== 'openai-http' && !isCliKind(kind)) {
      state.webFallback = isWebKind(kind);
      d.type = 'openai-http';
      kind = 'openai-http';
    }
    const isCli = isCliKind(kind);
    const keyHint = d.has_key ? `已保存 ${esc(d.key_hint || '••••')}（留空不修改）` : '尚未设置';
    const headNote = isCli
      ? '本机命令行 agent：模型走你本机已登录的那个 CLI（不填 Key），读画布 / 建节点 / 触发生成仍在这台画布执行。'
      : '内置本地代理：模型走你选的厂商接口（按量计费），读画布 / 建节点 / 触发生成都在本机执行（网页版只在提示词框的扩写 / 润色里可选）';
    el.cfg.innerHTML = `<div class="ag-cfg-mask" data-cfg="close"></div>`
      + '<div class="ag-cfg-card">'
      + `<div class="ag-cfg-head"><div><b>AI 助手设置</b><span>${headNote}</span></div>`
      + '<button class="ag-x" data-cfg="close" title="关闭">×</button></div>'
      + '<div class="ag-cfg-body"><div class="ag-cfg-list"><div class="ag-cfg-list-head">'
      + '<b>我的助手</b><span class="ag-cfg-headbtns">'
      + '<button class="ag-mini" data-cfg="new">＋ 新增</button></span></div><ul>'
      + (agents.length ? agents.map((a) => `<li data-cfg="pick" data-id="${esc(a.id)}" `
        + `class="${a.id === d.id ? 'on' : ''}"><span>${esc(a.name)}</span>`
        + `<small>${esc((a.models || [])[0] || (isCliKind(a.type) ? '本机 CLI' : '未设模型'))}</small></li>`).join('')
        : '<li class="ag-cfg-none">还没有助手</li>')
      + '</ul><p class="ag-cfg-tip">切换助手前请先保存当前修改。</p></div>'
      + '<div class="ag-cfg-form">'
      + `<label>显示名<input name="name" value="${esc(d.name)}"></label>`
      + `<input type="hidden" name="type" value="${isCli ? 'cli-agent' : 'openai-http'}">`
      + `<p class="ag-provider-help"><span>运行方式：${isCli ? '本机命令行 agent' : '内置本地代理'}</span>`
      + (isCli
          ? '——CLI 只负责推理，工具调用与执行仍在这台画布完成；第一次使用要先在本机终端完成一次登录。</p>'
          : '——模型走下面填的接口，工具调用与执行都在画布本机完成，不依赖任何外部客户端。</p>')
        + (state.webFallback
          ? '<p class="ag-provider-help">网页版助手已不再支持：网页账号禁不起画布助手的高频调用（会封号）。'
          + '提示词框的「AI 扩写 / 润色」仍可选网页模型；这里请改用本地代理。</p>'
          : '')
      + (isCli ? '' : apiBlock(d, keyHint))
      + '<details class="ag-advanced"><summary>高级设置：人设</summary><div class="ag-adv-body">'
      + `<label>系统提示词（留空用默认画布助手人设）<textarea name="system_prompt" rows="3">`
      + `${esc(d.system_prompt || '')}</textarea></label>`
      + '</div></details>'
      + '<div class="ag-caps"><b>画布操作权限</b>'
      + `<label><input type="checkbox" name="cap_read" ${caps.read === false ? '' : 'checked'}> 读取（列节点 / 读提示词 / 搜资产）</label>`
      + `<label><input type="checkbox" name="cap_write" ${caps.write === false ? '' : 'checked'}> 写入（改提示词 / 建节点 / 连线 / 生成）</label>`
      + `<label><input type="checkbox" name="cap_delete" ${caps.delete ? 'checked' : ''}> 删除节点（默认关闭）</label>`
      + `<label><input type="checkbox" name="enabled" ${d.enabled === false ? '' : 'checked'}> 启用此助手</label>`
      + '</div>'
      + '</div></div></div>'
      + '<div class="ag-cfg-foot"><span id="agCfgMsg"></span>'
      + '<button class="ag-mini danger" data-cfg="delete">删除</button>'
      + '<button class="ag-mini" data-cfg="bind">设为本画布默认</button>'
      + '<button class="ag-mini" data-cfg="test">测试连接</button>'
      + '<button class="ag-primary" data-cfg="save">保存</button></div></div>';
    cfgMsg('');
  }

  function collectForm() {
    const q = (name) => el.cfg.querySelector(`[name="${name}"]`);
    const val = (name) => (q(name) ? String(q(name).value || '').trim() : '');
    const checked = (name) => !!(q(name) && q(name).checked);
    const payload = {
      name: val('name') || '新助手',
      base_url: val('base_url'),
      models: val('models').split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean),
      provider_ref: val('provider_ref'),
      model_ref: val('model_ref'),
      vendor: val('vendor'),
      type: val('type') || 'openai-http',
      system_prompt: val('system_prompt'),
      /* 0 是合法温度（只接受 temperature=1 的模型另说，0 本身不许被 || 0.7
         改掉，P0-4）；空/读不到才回落草稿现值，再没有才用默认 0.7，
         与后端 agent_store._clamp(..., 0.0, 2.0, 0.7) 同口径。旧表单没有
         温度输入框时 val 恒为空——以前每次保存都把已存温度打回 0.7。 */
      temperature: (() => {
        /* 有输入框且留空 = 不发送（null）；没输入框（CLI 表单）才回落草稿现值 */
        if (!q('temperature')) {
          const cur = state.draft && state.draft.temperature;
          return cur == null ? null : Number(cur);
        }
        const raw = val('temperature');
        if (raw === '') return null;
        return Number.isFinite(Number(raw)) ? Number(raw) : 0.7;
      })(),
      // 留空 / 0 = 自动：后端不发 max_tokens，按模型默认上限输出
      max_tokens: Number(val('max_tokens')) > 0 ? Number(val('max_tokens')) : 0,
      enabled: checked('enabled'),
      capabilities: { read: checked('cap_read'), write: checked('cap_write'),
        delete: checked('cap_delete') },
    };
    const key = q('api_key') ? String(q('api_key').value || '').trim() : '';
    if (state.clearKey) payload.api_key = '__clear__';
    else if (key) payload.api_key = key;
    return payload;
  }

  async function saveConfig() {
    const payload = collectForm();
    const id = state.draft && state.draft.id;
    try {
      const data = id
        ? await apiJson(`${API}/agents/${encodeURIComponent(id)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload) })
        : await postJson(`${API}/agents`, payload);
      state.draft = Object.assign({}, state.draft || {}, data.agent);
      state.selectedId = data.agent.id;
      state.clearKey = false;
      await loadAgents();
      state.agentId = state.agentId || data.agent.id;
      renderConfig();
      render();
      cfgMsg(id ? '已保存，Key 未改动' : '已创建助手');
      return data.agent;
    } catch (err) {
      cfgMsg(String((err && err.message) || err), true);
      return null;
    }
  }

  /* 助手配置只有一份实现：设置 → AI 助手（settings-modal.js）。
     面板里的齿轮改开那个弹窗；下面这份旧表单只留作「设置弹窗没加载」的兜底，
     免得老页面 / 独立页上点齿轮没反应。 */
  async function openConfig(id) {
    const modal = window.__settingsModal;
    if (modal && typeof modal.open === 'function') { modal.open('pipelines'); return; }
    state.configOpen = true;
    state.clearKey = false;
    if (el.cfg) el.cfg.hidden = false;
    /* 厂商卡与站点表跟助手清单一起取：面板里的下拉要立刻有内容，
       而且这些清单只有服务端知道（页面不写厂商地址与站名）。 */
    try { await Promise.all([loadAgents(), loadVendors()]); }
    catch (err) { cfgMsg(String(err), true); }
    const wanted = id || state.agentId;
    const agent = (state.agents || []).find((a) => a.id === wanted);
    state.draft = agent ? Object.assign({}, agent) : newDraft();
    state.selectedId = state.draft.id;
    renderConfig();
  }

  function closeConfig() {
    state.configOpen = false;
    if (el.cfg) el.cfg.hidden = true;
  }

  async function onConfigAction(action, target) {
    if (action === 'close') { closeConfig(); return; }
    if (action === 'new') { state.draft = newDraft(); state.clearKey = false; renderConfig(); return; }
    if (action === 'pick') {
      const id = target.dataset.id;
      const agent = (state.agents || []).find((a) => a.id === id);
      if (agent) { state.draft = Object.assign({}, agent); state.clearKey = false; renderConfig(); }
      return;
    }
    if (action === 'clearkey') {
      state.clearKey = true;
      const input = el.cfg.querySelector('[name="api_key"]');
      if (input) input.value = '';
      cfgMsg('已标记清除，点保存生效');
      return;
    }
    if (action === 'save') { await saveConfig(); return; }
    if (action === 'delete') {
      const id = state.draft && state.draft.id;
      if (!id) { cfgMsg('这是新建草稿，还没有可删的助手', true); return; }
      const okDel = window.siteConfirm
        ? await window.siteConfirm({
          title: '删除助手',
          message: `删除助手「${state.draft.name}」？`,
          note: '会话与绑定会保留，只把配置做软删。',
          okText: '确定删除', danger: true
        })
        : window.confirm(`删除助手「${state.draft.name}」？会话与绑定会保留，配置做软删。`);
      if (!okDel) return;
      try {
        await apiJson(`${API}/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
        await loadAgents();
        state.draft = (state.agents[0] && Object.assign({}, state.agents[0])) || newDraft();
        state.clearKey = false;
        renderConfig();
        await loadState();
        cfgMsg('已删除');
      } catch (err) { cfgMsg(String((err && err.message) || err), true); }
      return;
    }
    if (action === 'bind') {
      const saved = await saveConfig();
      if (!saved) return;
      try {
        await postJson(`${API}/agents/bind`, { canvas_id: state.canvasId, agent_id: saved.id });
        mirrorCanvasSetting(saved.id);
        state.agentId = saved.id;
        await loadState();
        cfgMsg(`「${saved.name}」已设为本画布默认，打开画布自动加载`);
      } catch (err) { cfgMsg(String((err && err.message) || err), true); }
      return;
    }
    if (action === 'test') {
      cfgMsg('正在测试…');
      const saved = await saveConfig();
      if (!saved) return;
      try {
        const wantModel = state.model || (saved.models || [])[0] || '';
        const result = await postJson(`${API}/agents/${encodeURIComponent(saved.id)}/test`,
          { model: wantModel });
        const shownModel = result.model || wantModel || '未指定型号';
        const warn = result.warning ? `（警告：${result.warning}）` : '';
        cfgMsg(result.ok
          ? `连接正常 · 型号 ${shownModel} · ${result.latency_ms}ms${warn} ${result.preview || ''}`
          : `连不上（型号 ${shownModel}）：${result.reason || '未知原因'}${warn}`, !result.ok);
      } catch (err) { cfgMsg(String((err && err.message) || err), true); }
    }
  }

  /* ------------------------------ DOM 与渲染 ------------------------------ */

  function syncSelects() {
    if (!el.agentSel || !el.modelSel) return;
    const sig = (state.agents || []).map((a) => `${a.id}:${a.name}`).join('|') + '#' + state.agentId;
    if (el.agentSel.dataset.sig !== sig) {
      el.agentSel.innerHTML = (state.agents || []).length
        ? state.agents.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')
        : '<option value="">（未配置助手）</option>';
      el.agentSel.value = state.agentId || '';
      el.agentSel.dataset.sig = sig;
    }
    const agent = currentAgent();
    const models = modelNames(agent);
    const auto = autoModelLabel(agent);
    /* 只配了一个助手时，「换助手」是没有选项的下拉：藏掉，把整行让给模型 */
    el.agentSel.hidden = (state.agents || []).length <= 1;
    const msig = (auto ? 'auto:' + auto : '') + '|'
      + models.map(modelOptionLabel).join('|') + '#' + state.model;
    if (el.modelSel.dataset.sig !== msig) {
      const head = auto ? `<option value="">自动 · ${esc(auto)}</option>` : '';
      el.modelSel.innerHTML = (models.length || auto)
        ? head + models.map((m) => `<option value="${esc(m)}">${esc(modelOptionLabel(m))}</option>`).join('')
        : '<option value="">（未设置模型）</option>';
      el.modelSel.value = state.model || '';
      el.modelSel.dataset.sig = msig;
    }
  }

  /* ---------------- 窗口几何：位置 / 大小 / 贴边吸附 / 球 ----------------
   * 面板从「贴右侧的分栏」变成「可以随便放的一扇窗」。位置只记一个 {x,y,w,h}，
   * 全部用视口坐标：这样拖动、缩放、窗口 resize 都是同一套夹取逻辑，不会出现
   * 「拖到右下角，屏幕一缩小就跑没了」。窄屏（<=720）不做窗口化——那里铺满才合理。
   */

  function viewport() {
    return { vw: Math.max(320, window.innerWidth), vh: Math.max(360, window.innerHeight) };
  }

  /* 默认位置 = 右下角一扇矮窗，不是贴右通高的分栏。
     右、下都留出真正的空隙，高度封顶 —— 用户一眼能看出它是随手放的小窗，
     拖走、缩放、收成球都有地方可拖。起点还贴着右缘从顶栏往下占满的话，
     用户只会看到「它定死在右边」，哪怕其实能拖。 */
  const FLOAT_GAP = 24;      // 浮窗离右缘 / 下缘的呼吸位
  const FLOAT_TOP = 64;      // 顶栏底下：窗口再高也不许顶到导航上
  const FLOAT_MAX_H = 420;   // 矮窗：一眼是浮窗，不是侧栏

  function defaultRect() {
    const { vw, vh } = viewport();
    const w = clampWidth(state.width);
    const h = Math.max(MIN_H, Math.min(FLOAT_MAX_H, vh - FLOAT_TOP - FLOAT_GAP));
    return { x: vw - w - FLOAT_GAP, y: vh - h - FLOAT_GAP, w, h };
  }

  /* 夹取：宽高有上限，位置始终完整留在视口里。
     宁可「拖到边就停住」，也不让窗口探出去半截——拖丢一扇窗比拖不动更糟。 */
  function clampRect(raw) {
    const { vw, vh } = viewport();
    const src = raw || defaultRect();
    const w = Math.round(Math.min(Math.max(Number(src.w) || 0, MIN_W), Math.min(MAX_W, vw - EDGE * 2)));
    const h = Math.round(Math.min(Math.max(Number(src.h) || 0, MIN_H), vh - EDGE * 2));
    const x = Math.round(Math.min(Math.max(Number(src.x) || 0, EDGE), Math.max(EDGE, vw - w - EDGE)));
    const y = Math.round(Math.min(Math.max(Number(src.y) || 0, EDGE), Math.max(EDGE, vh - h - EDGE)));
    return { x, y, w, h };
  }

  function rectOrDefault() {
    return clampRect(state.rect || defaultRect());
  }

  /* 松手吸附：离边 20px 内就贴上去。窗口化之后，「差一点点对齐」是最常见的丑。 */
  function snapRect(rect) {
    const { vw, vh } = viewport();
    const out = { ...rect };
    if (Math.abs(out.x - EDGE) <= SNAP) out.x = EDGE;
    if (Math.abs((out.x + out.w) - (vw - EDGE)) <= SNAP) out.x = vw - EDGE - out.w;
    if (Math.abs(out.y - EDGE) <= SNAP) out.y = EDGE;
    if (Math.abs((out.y + out.h) - (vh - EDGE)) <= SNAP) out.y = vh - EDGE - out.h;
    return clampRect(out);
  }

  /* 让出/收回画布右侧那一条：面板贴右停靠时不遮内容，画布要跟着缩。
     `invalidateBoardRect` 只挂在 window.resize 上（画布把自身矩形缓存在 JS 里），
     所以这里补一次 resize —— 否则 fitView 与坐标换算还按旧宽度算，节点会错位。 */
  function setEdgeInset(on, width) {
    const body = document.body;
    const was = body.classList.contains('ag-docked');
    body.classList.toggle('ag-docked', !!on);
    if (on && width) body.style.setProperty('--ag-dock-w', Math.round(width) + 'px');
    if (was !== !!on) window.dispatchEvent(new Event('resize'));
  }

  /* 把几何写到面板上：任务台 / 贴右停靠（默认）/ 自由窗口；窄屏一律交给 CSS。
     三种形态共用同一份 innerHTML，靠类名切换排版 —— 不做第二套界面。 */
  function applyWidth() {
    if (!el.dock) return;
    const { vw } = viewport();
    if (state.desk || vw <= 720) {
      ['left', 'top', 'width', 'height', 'right', 'bottom']
        .forEach((key) => { el.dock.style[key] = ''; });
      el.dock.classList.remove('wide', 'is-edge');
      el.dock.classList.toggle('compact', !state.desk);
      if (el.grip) el.grip.hidden = true;
      if (el.size) el.size.hidden = true;
      setEdgeInset(false);
      return;
    }
    if (state.edge) {
      const w = clampWidth(state.edgeW || 380);
      el.dock.style.left = 'auto';
      el.dock.style.right = '0';
      el.dock.style.top = '';
      el.dock.style.bottom = '';
      el.dock.style.height = '';
      el.dock.style.width = w + 'px';
      el.dock.classList.remove('compact', 'wide');
      el.dock.classList.add('is-edge');
      /* 停靠时仍可拖左缘调宽（左侧画布随之让位）；等比缩放手柄只属于浮窗 */
      if (el.grip) el.grip.hidden = false;
      if (el.size) el.size.hidden = true;
      /* 面板收着（或收成球）时不能让画布继续空出那一条：那是白占 */
      setEdgeInset(!!state.open && !state.ball, w);
      return;
    }
    const rect = rectOrDefault();
    state.rect = rect;
    state.width = rect.w;
    el.dock.classList.remove('compact', 'is-edge');
    el.dock.classList.toggle('wide', rect.w >= 520);
    el.dock.style.left = rect.x + 'px';
    el.dock.style.top = rect.y + 'px';
    el.dock.style.right = 'auto';
    el.dock.style.bottom = 'auto';
    el.dock.style.width = rect.w + 'px';
    el.dock.style.height = rect.h + 'px';
    if (el.grip) el.grip.hidden = false;
    if (el.size) el.size.hidden = false;
    setEdgeInset(false);
  }

  /* 从标题栏拖动 = 整扇窗跟着走。指针拖出窗口边缘时提示「松手收成球」，
     松手即缩成球——这就是「拖到边上就藏起来」的手势，不用先找按钮。 */
  function bindMove(dock) {
    const head = dock.querySelector('.ag-head');
    if (!head) return;
    let drag = null;

    const move = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.sx;
      const dy = event.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
        drag.moved = true;
        head.classList.add('is-drag');
        document.body.classList.add('ag-dragging');
      }
      if (!drag.moved) return;
      const { vw, vh } = viewport();
      /* 探出窗口 = 想收起来。上下左右都算，松手落点决定球停在哪条边 */
      drag.toBall = event.clientX <= 1 || event.clientX >= vw - 2
        || event.clientY <= 1 || event.clientY >= vh - 2;
      showDropHint(drag.toBall);
      state.rect = clampRect({ x: drag.ox + dx, y: drag.oy + dy, w: drag.w, h: drag.h });
      applyWidth();
    };

    const up = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const done = drag;
      drag = null;
      head.classList.remove('is-drag');
      document.body.classList.remove('ag-dragging');
      showDropHint(false);
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      try { head.releasePointerCapture(done.id); } catch (err) { /* 已释放 */ }
      if (!done.moved) return;
      if (done.toBall) {
        const { vw } = viewport();
        toBall({ x: event.clientX < vw / 2 ? EDGE : vw - BALL - EDGE,
          y: Math.round(event.clientY - BALL / 2) });
        return;
      }
      /* 拖到哪停哪：只有开了「贴边吸附」才往边上贴。clampRect 仍然保证
         整扇窗完整留在视口里 —— 「随意」不等于能拖丢。 */
      state.rect = state.snap ? snapRect(rectOrDefault()) : clampRect(rectOrDefault());
      applyWidth();
      savePrefs();
    };

    head.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      /* 标题栏里的按钮、复选框该点就点，别被拖动吃掉 */
      if (event.target.closest('button, select, input, textarea, a, label')) return;
      if (state.desk || window.innerWidth <= 720) return;
      const rect = rectOrDefault();
      drag = { id: event.pointerId, sx: event.clientX, sy: event.clientY,
        ox: rect.x, oy: rect.y, w: rect.w, h: rect.h, moved: false, toBall: false };
      event.preventDefault();
      try { head.setPointerCapture(event.pointerId); } catch (err) { /* 不支持就算了 */ }
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up);
      head.addEventListener('pointercancel', up);
    });
    /* 双击标题栏 = 收 / 展：比去右上角找按钮快 */
    head.addEventListener('dblclick', (event) => {
      if (event.target.closest('button, select, input')) return;
      if (state.desk) return;
      toBall();
    });
  }

  /* 右下角缩放：同时改宽高（左下角那条只改宽，保持老手感） */
  function bindSize(dock) {
    const handle = dock.querySelector('.ag-size');
    if (!handle) return;
    let drag = null;

    const move = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      state.rect = clampRect({ x: drag.x, y: drag.y,
        w: drag.w + (event.clientX - drag.sx), h: drag.h + (event.clientY - drag.sy) });
      applyWidth();
    };
    const up = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      drag = null;
      handle.classList.remove('is-drag');
      try { handle.releasePointerCapture(event.pointerId); } catch (err) { /* 已释放 */ }
      savePrefs();
    };

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = rectOrDefault();
      drag = { id: event.pointerId, sx: event.clientX, sy: event.clientY,
        x: rect.x, y: rect.y, w: rect.w, h: rect.h };
      handle.classList.add('is-drag');
      try { handle.setPointerCapture(event.pointerId); } catch (err) { /* 不支持就算了 */ }
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
    handle.addEventListener('click', (event) => event.stopPropagation());
  }

  /* 左缘把手：拖动 = 自由调宽（右边界钉住不动）；单击 = 窄 / 宽两档切换。 */
  function bindGrip(dock) {
    const grip = dock.querySelector('.ag-grip');
    if (!grip) return;
    let drag = null;
    let moved = false;

    const move = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      if (Math.abs(event.clientX - drag.sx) > 3) moved = true;
      if (!moved) return;
      const w = clampWidth(drag.w + (drag.sx - event.clientX));
      if (state.edge && !state.desk && window.innerWidth > 720) {
        state.edgeW = w;                  // 停靠时只有宽度这一个自由度
        applyWidth();
        return;
      }
      state.rect = clampRect({ x: drag.x + drag.w - w, y: drag.y, w, h: drag.h });
      applyWidth();
    };
    const up = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      drag = null;
      grip.classList.remove('is-drag');
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      try { grip.releasePointerCapture(event.pointerId); } catch (err) { /* 已释放 */ }
      if (!moved) {
        if (state.edge && !state.desk && window.innerWidth > 720) {
          const cur = state.edgeW || 380;
          state.edgeW = clampWidth(cur >= (NARROW_W + WIDE_W) / 2 ? 380 : WIDE_W);
          applyWidth();
          savePrefs();
          return;
        }
        // 没拖动 = 单击：窄 / 宽两档切换（右边界仍钉住）
        const rect = rectOrDefault();
        const w = clampWidth(rect.w >= (NARROW_W + WIDE_W) / 2 ? NARROW_W : WIDE_W);
        state.rect = clampRect({ x: rect.x + rect.w - w, y: rect.y, w, h: rect.h });
        applyWidth();
      }
      savePrefs();
    };

    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = rectOrDefault();
      drag = { id: event.pointerId, sx: event.clientX,
        x: rect.x, y: rect.y, w: rect.w, h: rect.h };
      moved = false;
      grip.classList.add('is-drag');
      try { grip.setPointerCapture(event.pointerId); } catch (err) { /* 不支持就算了 */ }
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
    /* 拖动结束的 click 不要漏给画布（dock 内本来也 stopPropagation，这里双保险） */
    grip.addEventListener('click', (event) => event.stopPropagation());
  }

  /* ---------------- 球：缩起来但还在，点一下原地长回来 ---------------- */

  function defaultBall() {
    const { vw, vh } = viewport();
    return { x: vw - BALL - EDGE, y: Math.round(vh * 0.42) };
  }

  function clampBall(raw) {
    const { vw, vh } = viewport();
    const src = raw || defaultBall();
    return {
      x: Math.round(Math.min(Math.max(Number(src.x) || 0, EDGE), vw - BALL - EDGE)),
      y: Math.round(Math.min(Math.max(Number(src.y) || 0, 52), vh - BALL - EDGE)),
    };
  }

  function applyBall() {
    if (!el.ball) return;
    const pos = clampBall(state.ballPos);
    state.ballPos = pos;
    el.ball.style.left = pos.x + 'px';
    el.ball.style.top = pos.y + 'px';
  }

  /* 收成球：面板不是「关掉」，而是缩成一个能拖的球（球上带未读点 / 忙动画）。
     右上角那颗「AI 助手」按钮仍然在，两条路都能回来。 */
  function toBall(at) {
    if (state.desk) setDesk(false);
    state.ball = true;
    state.open = false;
    state.opened = true;
    if (at) state.ballPos = clampBall(at);
    savePrefs();
    render();
  }

  function fromBall() {
    state.ball = false;
    state.open = true;
    state.opened = true;
    state.unread = 0;
    savePrefs();
    render();
    if (el.text) setTimeout(() => el.text.focus(), 80);
  }

  function bindBall(ball) {
    let drag = null;

    ball.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const pos = clampBall(state.ballPos);
      drag = { id: event.pointerId, sx: event.clientX, sy: event.clientY,
        ox: pos.x, oy: pos.y, moved: false };
      ball.classList.add('is-drag');
      try { ball.setPointerCapture(event.pointerId); } catch (err) { /* 不支持就算了 */ }
    });
    ball.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.sx;
      const dy = event.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (!drag.moved) return;
      state.ballPos = clampBall({ x: drag.ox + dx, y: drag.oy + dy });
      applyBall();
    });
    const up = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const moved = drag.moved;
      drag = null;
      ball.classList.remove('is-drag');
      try { ball.releasePointerCapture(event.pointerId); } catch (err) { /* 已释放 */ }
      if (!moved) { fromBall(); return; }
      /* 球只认左右两侧：停在屏幕中间会一直挡着画布 */
      const pos = clampBall(state.ballPos);
      const { vw } = viewport();
      state.ballPos = { x: (pos.x + BALL / 2) < vw / 2 ? EDGE : vw - BALL - EDGE, y: pos.y };
      applyBall();
      savePrefs();
    };
    ball.addEventListener('pointerup', up);
    ball.addEventListener('pointercancel', up);
    ball.addEventListener('click', (event) => event.stopPropagation());
  }

  function showDropHint(on) {
    if (!el.drop) return;
    el.drop.hidden = !on;
    el.drop.classList.toggle('is-on', !!on);
  }

  /* -------------------------- 任务台：左栏会话 / 主区对话 --------------------------
   * 布局：左栏按项目分组的会话 + 主区可折叠步骤 + 底部输入区。
   * GitHub 上能找到同构的实现（hermes-webui: 零构建 + MIT + 三栏 + 会话分组，
   * PI-Desktop / claude-ui: 同一 IA），但没有一个能整包塞进来——它们都绑定自己的
   * 后端协议。所以这层只借信息结构，渲染沿用本文件已有的 blocks（见 AGENTS.md 记录）。
   */

  function relTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const gap = Math.max(0, Math.floor(Date.now() / 1000) - n);
    if (gap < 60) return '刚刚';
    if (gap < 3600) return `${Math.floor(gap / 60)} 分钟前`;
    if (gap < 86400) return `${Math.floor(gap / 3600)} 小时前`;
    if (gap < 86400 * 2) return '昨天';
    if (gap < 86400 * 30) return `${Math.floor(gap / 86400)} 天前`;
    const day = new Date(n * 1000);
    return `${day.getMonth() + 1} 月 ${day.getDate()} 日`;
  }

  function toMessages(rows) {
    return (rows || []).filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
      .map((m) => {
        const content = scrub(m.content || '');
        /* 历史里存的是模型原文：围栏 / `<tool_call>` 都要还原成步骤卡，
           否则重新打开会话看到的是满屏 XML（用户以为助手坏了）。 */
        const parsed = m.role === 'assistant' ? parseToolCalls(content)
          : { text: content, calls: [] };
        const blocks = [];
        /* 思考过程排在正文前面：它本来就发生在作答之前。服务端单独存的字段，
           不在 content 里，所以这里读出来不会带出工具围栏。 */
        if (m.thinking) blocks.push({ kind: 'think', text: scrub(String(m.thinking)) });
        if (parsed.text) blocks.push({ kind: 'text', text: parsed.text });
        /* 服务端存了步骤（工具名 / 入参 / 结果摘要）就按它还原：状态是真的，
           刷新后看到的卡片和当时一样，而不是一律「历史记录」。 */
        const saved = Array.isArray(m.steps) ? m.steps : [];
        if (saved.length) {
          saved.forEach((s) => blocks.push(restoreStep(s)));
        } else {
          parsed.calls.forEach((call) => blocks.push({ kind: 'step', tool: call.name,
            args: call.args, status: 'done', result: null, note: '历史记录' }));
        }
        if (!blocks.length) blocks.push({ kind: 'text', text: '' });
        return { id: uid(), role: m.role, content, phase: '', blocks,
          attachments: Array.isArray(m.attachments) ? m.attachments : [],
          refs: Array.isArray(m.refs) ? m.refs : [] };
      });
  }

  function currentThreadRow() {
    const group = (state.groups || []).find((g) => g.canvas_id === state.canvasId
      && g.agent_id === state.agentId);
    const hit = group ? (group.threads || []).find((t) => t.id === state.threadId) : null;
    return hit || (state.threads || []).find((t) => t.id === state.threadId) || null;
  }

  /* 总览里没有「一块消息都没有」的会话；但当前这块画布得在左栏里有个位置，
     否则刚打开任务台会看不见自己在哪。这一行用 /agents/state 带回的 threads 补。 */
  function railGroups() {
    const groups = (state.groups || []).map((group) => Object.assign({}, group));
    const has = groups.some((group) => group.canvas_id === state.canvasId
      && group.agent_id === state.agentId);
    if (!has && state.canvasId && state.agentId && (state.threads || []).length) {
      const canvas = st() && st().canvas;
      groups.unshift({
        canvas_id: state.canvasId,
        agent_id: state.agentId,
        canvas_title: String((canvas && canvas.title) || '本画布'),
        canvas_icon: String((canvas && canvas.icon) || '🎬'),
        updated_at: 0,
        threads: (state.threads || []).map((thread) => ({ id: thread.id,
          title: thread.title, updated_at: thread.updated_at,
          count: thread.count, current: !!thread.current })),
      });
    }
    return groups;
  }

  function railHtml() {
    const groups = railGroups();
    if (!groups.length) {
      return '<div class="ag-rail-empty"><b>还没有任务</b>'
        + '<span>下面直接提问，或者点上面的「新建任务」</span></div>';
    }
    return groups.map((group) => {
      const here = group.canvas_id === state.canvasId;
      const rows = (group.threads || []).map((thread) => {
        const on = here && group.agent_id === state.agentId && thread.id === state.threadId;
        const attrs = ` data-ag="openthread" data-cid="${esc(group.canvas_id)}"`
          + ` data-aid="${esc(group.agent_id)}" data-tid="${esc(thread.id)}"`;
        return `<div class="ag-thread${on ? ' is-on' : ''}"${attrs} title="${esc(thread.title)}">`
          + `<span class="ag-thread-t">${esc(thread.title)}</span>`
          + `<button class="ag-thread-x" type="button" data-ag="dropthread" data-cid="${esc(group.canvas_id)}"`
          + ` data-aid="${esc(group.agent_id)}" data-tid="${esc(thread.id)}"`
          + ` title="删除这条任务">✕</button>`
          + `<i class="ag-thread-n">${thread.count ? relTime(thread.updated_at) : '空'}</i></div>`;
      }).join('');
      return `<div class="ag-group${here ? ' is-here' : ''}">`
        + `<div class="ag-group-h"><span class="ag-group-i">${esc(group.canvas_icon || '🎬')}</span>`
        + `<span class="ag-group-t">${esc(group.canvas_title || '未命名画布')}</span>`
        + `<i>${here ? '本画布' : relTime(group.updated_at)}</i></div>${rows}</div>`;
    }).join('');
  }

  function renderRail() {
    if (el.railList) el.railList.innerHTML = railHtml();
    if (el.railFoot) {
      const agent = currentAgent();
      el.railFoot.innerHTML = agent
        ? `<span class="ag-rail-dot"></span>${esc(agent.name)}`
        : '<span class="ag-rail-dot is-off"></span>未配置助手';
    }
  }

  async function loadOverview() {
    try {
      const data = await apiJson(`${API}/agents/threads/overview?limit=24`);
      state.groups = data.groups || [];
    } catch (err) {
      /* 左栏取不到不该打断对话：留空比报错有用 */
    }
    renderRail();
  }

  async function openThread(canvasId, agentId, threadId) {
    if (!canvasId || !threadId) return;
    if (state.busy) { state.error = '正在回复中，先等这一轮结束或点停止'; render(); return; }
    if (canvasId !== state.canvasId || agentId !== state.agentId) {
      /* 别的画布：画布内容也得换，局部刷新做不到——切好线程再整页跳过去 */
      try {
        await postJson(`${API}/agents/threads/switch`,
          { canvas_id: canvasId, agent_id: agentId, thread_id: threadId });
      } catch (err) { /* 线程没了就按当前线程打开那块画布 */ }
      location.href = `/h3/${encodeURIComponent(canvasId)}`;
      return;
    }
    try {
      await postJson(`${API}/agents/threads/switch`,
        { canvas_id: canvasId, agent_id: agentId, thread_id: threadId });
      const query = `canvas_id=${encodeURIComponent(canvasId)}`
        + `&agent_id=${encodeURIComponent(agentId)}&thread_id=${encodeURIComponent(threadId)}`;
      const data = await apiJson(`${API}/agents/threads/messages?${query}`);
      state.threadId = threadId;
      state.messages = toMessages(data.messages);
      state.hops = 0; state.batches = 0;
      state.error = '';
      renderMessages();
      await loadOverview();
    } catch (err) {
      state.error = String((err && err.message) || err);
      render();
    }
  }

  async function newThread() {
    if (!state.agentId) { openConfig(); return; }
    try {
      const data = await postJson(`${API}/agents/threads`,
        { canvas_id: state.canvasId, agent_id: state.agentId });
      state.threadId = (data.thread && data.thread.id) || data.current || '';
      state.messages = [];
      state.hops = 0; state.batches = 0;
      state.error = '';
      renderMessages();
      await loadOverview();
      if (el.text) el.text.focus();
    } catch (err) {
      state.error = String((err && err.message) || err);
      render();
    }
  }

  /* 删除是两段式：第一次点亮成「删?」，三秒内再点才真删。
     项目里禁原生 confirm（c111 那条测试就是为这个立的规矩），也不值得为它开个弹窗。 */
  async function dropThread(btn, canvasId, agentId, threadId) {
    if (btn.dataset.sure !== '1') {
      btn.dataset.sure = '1';
      btn.classList.add('is-sure');
      setTimeout(() => {
        btn.dataset.sure = '';
        btn.classList.remove('is-sure');
      }, 3000);
      return;
    }
    try {
      await postJson(`${API}/agents/threads/delete`,
        { canvas_id: canvasId, agent_id: agentId, thread_id: threadId });
      if (threadId === state.threadId) {
        if (canvasId === state.canvasId) await loadState();
        else state.messages = [];
        renderMessages();
      }
      await loadOverview();
    } catch (err) {
      state.error = String((err && err.message) || err);
      render();
    }
  }

  function setDesk(on) {
    state.desk = !!on;
    if (state.desk) { state.open = true; state.opened = true; }
    savePrefs();
    applyWidth();
    render();
    if (state.desk) loadOverview();
  }

  /* 停靠 / 浮窗：两形态共用同一份内容，只换几何与是否让出画布空间。
     浮窗记忆保留上次的位置大小（state.rect），切回来还是原样。 */
  function setEdge(on) {
    state.edge = !!on;
    if (!state.edge && !state.rect) state.rect = defaultRect();
    savePrefs();
    applyWidth();
    render();
  }

  /* ------------------------------ @ 引用 / 斜杠指令 ------------------------------ */
  /* 画布场景下「@ 第 3 镜」比一句文字描述准得多：模型不用猜你说的是哪个节点。
     指令集直接复用空态那几条（QUICK_PROMPTS），不另立一套词表。 */

  /* 节点类型的中文名：列表里直接印 "minimax" 对用户没有意义 */
  const NODE_KIND = { minimax: '视频', video: '视频', image: '图片', audio: '音频',
    text: '文本', group: '分组', comfy: '生成', asset: '素材' };

  /* 已装技能包：`/` 菜单里「技能」那一段的候选。拉不到就当成没装，
     对话照常——没有候选等于「只有索引」的原状，不是错误。
     **空清单不算「拉过了」**：`[]` 是真值，只判 `if (state.packs)` 会把「一个都没装」
     永久缓存住，用户在设置里装完包回来打 `/` 仍看不到技能，得刷新页面才好。
     空结果给 1.5 秒冷却，既不让人等，也不会每敲一个字发一次请求。 */
  let packFetchAt = 0;
  function ensurePacks() {
    if (state.packs && state.packs.length) return;
    if (Date.now() - packFetchAt < 1500) return;
    packFetchAt = Date.now();
    if (typeof fetch !== 'function') return;
    fetch(`${API}/prompt-skills/packs`)
      .then((r) => (r.ok ? r.json() : { packs: [] }))
      .then((box) => {
        state.packs = (box && box.packs) || [];
        if (state.mention.open && state.mention.kind === 'cmd') renderMention();
      })
      .catch(() => { state.packs = state.packs || []; });
  }

  function skillRows(q) {
    const out = [];
    (state.packs || []).forEach((p) => {
      (p.skills || []).forEach((s) => {
        const label = String(s.name || s.path || '');
        const path = String(s.path || '');
        if (!p.id || !path || !label) return;
        /* 检索面比显示面宽：包名也在命中词里，按「manju」能一口气捞出整套 */
        const hay = `${label} ${p.id} ${s.desc || ''}`.toLowerCase();
        if (q && !hay.includes(q)) return;
        out.push({ kind: 'skill', label, note: '技能', pack: p.id, path,
          version: s.version || '',
          /* 包的入口技能（`pack.entry`，那一份总控）排最前：技能多的包
             不该让子技能把总控挤到列表后面。 */
          rank: s.path === p.entry ? 0 : 1 });
      });
    });
    return out.sort((a, b) => a.rank - b.rank);
  }

  function mentionRows(kind, query) {
    const q = String(query || '').trim().toLowerCase();
    if (kind === 'cmd') {
      const cmds = QUICK_PROMPTS.filter((item) => !q || item.title.toLowerCase().includes(q))
        .map((item) => ({ kind: 'cmd', label: item.title, note: '指令', value: item.prompt }));
      /* 指令在上、技能在下：指令是「说什么」，技能是「按哪套规则做」。
         技能排在后面，是因为它得先被用户知道存在——第一段永远是最好找的那段。 */
      return cmds.concat(skillRows(q));
    }
    /* 节点在 `st().nodes`，画布对象在 `st().canvas`——和 buildContext / stepDiff 保持同一取法 */
    const s = st();
    const nodes = ((s && s.nodes) || []).filter((n) => n && n.type !== 'group');
    return nodes.filter((n) => {
      const label = nodeName(n) || n.id;
      /* 检索面比显示面宽：卡片名 + 改名前留着的裸文件名 + id 都算命中词，
         「@现代」能搜到改过名的卡，「@comfy_」也能捞回没改名的那张。 */
      const text = `${label} ${n.title || ''} ${n.name || ''} ${n.id || ''} ${n.type || ''} ${promptOf(n).slice(0, 40)}`.toLowerCase();
      return !q || text.includes(q);
    }).slice(0, 24).map((n) => ({ label: nodeName(n) || n.id,
      note: NODE_KIND[n.type] || String(n.type || '节点'), value: n.id, node: n }));
  }

  function closeMention() {
    state.mention.open = false;
    if (el.mention) el.mention.hidden = true;
  }

  function renderMention() {
    if (!el.mention) return;
    if (!state.mention.open) { el.mention.hidden = true; return; }
    const rows = mentionRows(state.mention.kind, state.mention.query);
    state.mention.rows = rows;
    if (!rows.length) {
      el.mention.innerHTML = '<div class="ag-mrow is-empty">'
        + (state.mention.kind === 'cmd' ? '没有匹配的指令或技能'
          : (((st() && st().nodes) || []).length ? '没有匹配的节点' : '这块画布还没有节点'))
        + '</div>';
    } else {
      if (state.mention.index > rows.length - 1) state.mention.index = rows.length - 1;
      el.mention.innerHTML = rows.map((row, i) => (
        `<button type="button" class="ag-mrow${i === state.mention.index ? ' is-on' : ''}"`
        + ` data-ag="mention" data-mi="${i}"`
        + (row.kind === 'skill'
          ? ` title="包 ${esc(row.pack)} · ${esc(row.path)}${row.version ? ' · v' + esc(row.version) : ''}"` : '')
        + `><em>${esc(row.note)}</em>`
        + `<span>${esc(row.label)}</span></button>`)).join('');
    }
    el.mention.hidden = false;
  }

  function syncMention() {
    const text = el.text ? el.text.value : '';
    const caret = el.text ? (el.text.selectionStart || 0) : 0;
    const head = text.slice(0, caret);
    const hit = /(^|\s)([@/])([^\s@/]{0,24})$/.exec(head);
    if (!hit) { closeMention(); return; }
    state.mention.open = true;
    state.mention.kind = hit[2] === '@' ? 'node' : 'cmd';
    state.mention.query = hit[3];
    state.mention.start = hit.index + hit[1].length;
    state.mention.index = 0;
    /* 斜杠菜单里有「技能」一段，候选来自已装技能包：第一次打开就拉一次 */
    if (state.mention.kind === 'cmd') ensurePacks();
    renderMention();
  }

  function insertTrigger(ch) {
    if (!el.text) return;
    const text = el.text.value;
    const from = el.text.selectionStart || 0;
    const to = el.text.selectionEnd || from;
    el.text.value = text.slice(0, from) + ch + text.slice(to);
    el.text.selectionStart = from + 1;
    el.text.selectionEnd = from + 1;
    autosizeInput();
    syncMention();
    el.text.focus();
  }

  function pickMention(index) {
    const row = (state.mention.rows || [])[index];
    if (!row || !el.text) { closeMention(); return; }
    const kind = state.mention.kind;
    const start = state.mention.start;
    const caret = el.text.selectionStart || 0;
    let insert;
    if (kind === 'node') insert = `@${row.label} `;
    else if (row.kind === 'skill') insert = `/${row.pack}/${row.label} `;
    else insert = `${row.value} `;
    el.text.value = el.text.value.slice(0, start) + insert + el.text.value.slice(caret);
    el.text.selectionStart = start + insert.length;
    el.text.selectionEnd = start + insert.length;
    /* 正文里的 `@名字` 只是给人看的；模型要的是 id。挑中就把结构化引用记下来一起发，
       否则助手只能凭名字猜是哪张卡（画布上同名节点很常见）。 */
    if (kind === 'node' && row.node) {
      const n = row.node;
      if (!state.refs.some((r) => r.id === n.id)) {
        state.refs.push({ kind: 'node', id: n.id, type: n.type || '', name: row.label,
          xy: `${Math.round(n.x || 0)},${Math.round(n.y || 0)}`,
          prompt: promptOf(n).slice(0, 160) });
      }
      renderDraft();
    } else if (row.kind === 'skill') {
      /* 技能引用同样靠 token 锚定：正文里删掉 `/包/技能`，这一轮就不再点名它。
         pack + path 原样带走（正是 skill.read 的两个必填参数），前端不拼路径。 */
      const token = `/${row.pack}/${row.label}`;
      if (!state.refs.some((r) => r.token === token)) {
        state.refs.push({ kind: 'skill', pack: row.pack, path: row.path,
          name: row.label, token });
      }
      renderDraft();
    }
    closeMention();
    autosizeInput();
    el.text.focus();
  }

  function mentionKey(event) {
    if (!state.mention.open) return false;
    const rows = state.mention.rows || [];
    if (event.key === 'Escape') { event.preventDefault(); closeMention(); return true; }
    if (!rows.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      state.mention.index = (state.mention.index + step + rows.length) % rows.length;
      renderMention();
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      pickMention(state.mention.index);
      return true;
    }
    return false;
  }

  /* ------------------------------ 停止 ------------------------------ */

  /* 停止 = 这一轮到此为止：断流、放弃排队中的步骤、正在等的那一步如实标成已跳过，
     并且**不再把结果回喂给模型**。以前只做了「断流」这一半，
     所以用户看到的是「点了停止，助手又自己跑了一轮」。 */
  function stopRun() {
    state.aborted = true;
    if (state.controller) {
      try { state.controller.abort(); } catch (err) { /* 已经断了 */ }
    }
    state.messages.forEach((m) => stepsOf(m).forEach((step) => {
      if (step.status === 'pending' || step.status === 'confirm' || step.status === 'running') {
        step.status = 'skipped';
        step.note = '已停止：这一步没跑完';
      }
    }));
    renderMessages();
    render();
  }

  /* -------------------------- 引用与附件（输入区草稿） -------------------------- */

  function refsHtml(list, removable) {
    if (!list || !list.length) return '';
    return '<div class="ag-refs">' + list.map((r, i) =>
      `<span class="ag-ref"><i>${esc(r.kind === 'skill' ? '技能'
        : (NODE_KIND[r.type] || '节点'))}</i>${esc(r.name || r.id)}`
      + (removable
        ? `<button type="button" data-ag="dropref" data-i="${i}" title="去掉这个引用">✕</button>`
        : '')
      + '</span>').join('') + '</div>';
  }

  function attsHtml(list, removable) {
    if (!list || !list.length) return '';
    return '<div class="ag-atts">' + list.map((a, i) => {
      const url = String(a.url || '');
      const isImg = String(a.kind || '') === 'image' || /\.(png|jpe?g|gif|webp|bmp)$/i.test(url);
      const rm = removable
        ? `<button type="button" data-ag="dropatt" data-i="${i}" title="去掉这个附件">✕</button>`
        : '';
      return isImg
        ? `<span class="ag-att is-img"><img src="${esc(url)}" alt="">`
          + `<em>${esc(a.name || '图片')}</em>${rm}</span>`
        : `<span class="ag-att"><i>◧</i><em>${esc(a.name || '附件')}</em>${rm}</span>`;
    }).join('') + '</div>';
  }

  /* 正文里已经删掉名字的引用不再发：用户删了文字却没点 ✕ 的，
     再把 id 发上去就是「点名了一个没提到的东西」。
     节点 / 素材认 `@名字`，技能认自己的 `/包/技能` token —— 后者带斜杠，
     用 `@名字` 那一套判会把技能引用一律判成「已删」。 */
  function refAlive(r, text) {
    return text.indexOf(r.token || ('@' + r.name)) >= 0;
  }

  function pruneRefs() {
    const text = el.text ? el.text.value : '';
    const before = (state.refs || []).length;
    state.refs = (state.refs || []).filter((r) => refAlive(r, text));
    return state.refs.length !== before;
  }

  function liveRefs() {
    const text = el.text ? el.text.value : '';
    return (state.refs || []).filter((r) => refAlive(r, text));
  }

  function renderDraft() {
    if (el.refs) { el.refs.innerHTML = refsHtml(state.refs, true); el.refs.hidden = !state.refs.length; }
    if (el.atts) { el.atts.innerHTML = attsHtml(state.attachments, true); el.atts.hidden = !state.attachments.length; }
    if (el.attachBtn) el.attachBtn.disabled = !!state.uploading;
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || state.uploading) return;
    const fd = new FormData();
    files.forEach((f) => fd.append('files', f));
    state.uploading = true;
    state.error = '';
    render();
    try {
      const res = await fetch(`${API}/upload`, { method: 'POST', body: fd });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const box = await res.json();
      (box.files || []).forEach((f) => state.attachments.push({
        name: f.name || f.filename || '附件', filename: f.filename, url: f.url,
        kind: f.kind, size: f.size, comfy_name: f.comfy_name }));
    } catch (err) {
      state.error = `附件上传失败：${(err && err.message) || err}`;
    } finally {
      state.uploading = false;
      renderDraft();
      render();
    }
  }

  /* 输入框 → 一轮对话：正文、附件、还留在正文里的 @ 引用一起发。 */
  function submitInput() {
    if (!el.text) return;
    const text = el.text.value.trim();
    const files = state.attachments.slice();
    const refs = liveRefs();
    if (!text && !files.length) return;
    el.text.value = '';
    state.attachments = [];
    state.refs = [];
    autosizeInput();
    closeMention();
    renderDraft();
    send(text || '请处理这些附件。', { attachments: files, mentions: refs });
  }

  /* 空态任务 chip：只在「输入框空着、也没有附件」时出现 */
  function syncQuick() {
    if (!el.quick) return;
    const empty = !(el.text && el.text.value.trim())
      && !state.refs.length && !state.attachments.length;
    el.quick.hidden = !empty;
  }

  /* 预热：打开面板时让服务端先把常驻会话建好。
     实测首轮首字 9.8s、同进程第二轮 1.4s —— 这 8 秒本可以花在用户打字上。
     同一「画布 × 助手 × 模型」只发一次；接口型助手会被后端跳过（skipped）。 */
  let prewarmSig = '';
  function maybePrewarm() {
    if (!state.agentId || !state.canvasId) return;
    /* 纯前端跑单测的沙箱里没有 fetch（c189 就是那样跑的），没有就当成「预热不可用」 */
    if (typeof fetch !== 'function') return;
    const sig = [state.canvasId, state.agentId, state.model].join('|');
    if (sig === prewarmSig) return;
    prewarmSig = sig;
    fetch(`${API}/agents/prewarm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: state.agentId, model: state.model,
        canvas_id: state.canvasId }),
    }).catch(() => { /* 预热失败不打扰用户：正式发消息时该报的错照报 */ });
  }

  function render() {
    if (!el.dock) return;
    el.dock.hidden = !state.open || state.ball;
    el.dock.classList.toggle('is-desk', state.desk);
    renderRail();
    applyWidth();
    /* 球：本会话没打开过就什么都没有（入口只有顶栏那颗按钮），
       打开过后收起才有球可点；任务台里不挂球，那里已经有「回画布」。 */
    if (el.ball) {
      el.ball.hidden = state.desk || !state.opened || !state.ball;
      el.ball.classList.toggle('is-busy', !!state.busy);
      el.ball.classList.toggle('has-dot', state.unread > 0);
      el.ball.title = state.busy ? 'AI 助手正在回复 · 点击展开' : 'AI 助手 · 点击展开（可拖动）';
      if (!el.ball.hidden) applyBall();
    }
    const chip = document.getElementById('agentOpenBtn');
    if (chip) chip.classList.toggle('is-on', state.open && !state.ball);
    syncSelects();
    syncQuick();
    if (el.ctx) el.ctx.checked = state.ctxOn;
    if (el.shot) el.shot.checked = state.shotOn;
    if (el.auto) el.auto.checked = state.autoRun;
    if (el.snap) el.snap.checked = state.snap;
    /* 吸附开关只在浮窗形态出现：停靠时窗口不属于「拖到哪停哪」这套语义 */
    if (el.snapWrap) el.snapWrap.hidden = !!state.edge || state.desk;
    if (el.status) {
      /* 副标题行不再重复助手名：底部下拉和每条消息头都已经写了，这里再写一遍
         只会在 380px 宽里被挤成「Dee…」，还把三个开关顶掉。只在没配对助手时留一句提示。 */
      el.status.textContent = currentAgent() ? '' : '未配置助手';
    }
    if (el.title) {
      const row = currentThreadRow();
      el.title.textContent = state.desk
        ? (row && row.title) || '新任务'
        : 'AI 助手';
      el.title.title = state.desk ? '当前任务' : '';
    }
    if (el.edgeBtn) {
      /* 一个按钮表达「另一种形态」：停靠时给浮窗图标，浮窗时给停靠图标 */
      el.edgeBtn.textContent = state.edge ? '⧉' : '⇥';
      el.edgeBtn.classList.toggle('is-on', !state.edge);
      el.edgeBtn.title = state.edge ? '改成浮窗（可以拖到画面任意位置）' : '停靠在右侧（画布让位，不遮内容）';
      el.edgeBtn.hidden = state.desk;
    }
    if (el.deskBtn) {
      /* 任务台里这个按钮变成「回画布」：图标 ⇤ 太隐蔽，用户找不到出口 */
      el.deskBtn.textContent = state.desk ? '‹ 回画布' : '⤢';
      el.deskBtn.classList.toggle('is-wide', state.desk);
      el.deskBtn.title = state.desk
        ? '收起任务台，回到画布'
        : '展开成任务台（左栏会话 + 大对话区）';
    }
    if (el.collapseBtn) el.collapseBtn.hidden = state.desk;
    /* 上下文占用：让用户看见「这次模型会看到多少画布」。
       面板小，只报量级；真正在意的人可以把开关关掉对比效果。 */
    if (el.ctxBar) {
      const size = state.ctxOn ? buildContext().length : 0;
      el.ctxBar.hidden = !state.agentId;
      el.ctxBar.textContent = state.ctxOn ? `上下文 ${(size / 1000).toFixed(1)}k 字` : '上下文已关';
      el.ctxBar.classList.toggle('is-off', !state.ctxOn);
      el.ctxBar.title = state.ctxOn
        ? `每条消息都会把画布结构注入系统提示；超过 ${CTX_LIMIT / 1000}k 字会被截断`
        : '不注入画布结构，助手只能按你的文字理解';
    }
    if (el.send) el.send.disabled = state.busy || !state.agentId;
    /* 已经点了停止就别再给一个「停止」按钮：那一轮已经收尾了 */
    if (el.stop) el.stop.hidden = !state.busy || state.aborted;
    if (el.attachBtn) el.attachBtn.disabled = !!state.uploading;
    if (el.error) {
      const msg = state.error || '';
      /* 换了一条就重新折回两行：上一条被点开过，新消息不该继承展开态 */
      if (el.error.textContent !== msg) {
        el.error.textContent = msg;
        el.error.classList.remove('is-open');
      }
      el.error.title = msg ? msg + '（点一下展开/收起）' : '';
      el.error.hidden = !msg;
    }
    syncMore();
  }

  /* 消息区底部渐隐只在「下面还有」时开：触底了还留着会糊住真正的最后一行 */
  function syncMore() {
    const box = el.messages;
    if (!box) return;
    const more = box.scrollHeight - box.scrollTop - box.clientHeight > 6;
    box.classList.toggle('is-more', more);
  }

  function toggle(force) {
    const want = typeof force === 'boolean' ? force : !(state.open && !state.ball);
    state.ball = false;
    state.open = want;
    if (want) {
      state.opened = true;   // 本会话点开过：收起后才有球可点
      state.unread = 0;
      if (el.messages) el.messages.dataset.forceBottom = '1';
      maybePrewarm();        // 打开就开始建会话：第一句要等的那 9 秒提前花掉
      /* `/` 菜单里的「技能」一段要有候选才叫能用：打开就拉一次已装技能包，
         别等用户打了斜杠才第一次往返（那一下会先闪一段「只有指令」）。 */
      ensurePacks();
    }
    savePrefs();
    render();
  }

  function mount() {
    state.canvasId = canvasIdFromUrl();
    if (!state.canvasId) return;
    loadPrefs();
    /* 上次是任务台就还开任务台：这是工作区，不是临时弹层 */
    if (state.desk) { state.open = true; state.opened = true; }
    injectCss();

    const right = document.querySelector('.h3-top-right');
    if (right && !document.getElementById('agentOpenBtn')) {
      const btn = document.createElement('button');
      btn.className = 'h3-chip';
      btn.id = 'agentOpenBtn';
      btn.title = '画布右侧 AI 助手（可配置自己的 API / Key / 模型）';
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">'
        + '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>'
        + '<path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/></svg>'
        + '<span>AI 助手</span>';
      btn.addEventListener('click', (event) => { event.stopPropagation(); toggle(); });
      right.insertBefore(btn, right.firstChild);
    }

    const dock = document.createElement('aside');
    dock.id = 'agentDock';
    dock.className = 'ag-dock';
    dock.hidden = true;
    dock.innerHTML = '<nav class="ag-rail" id="agRail">'
      + '<div class="ag-rail-top"><span class="ag-logo">✦</span><b>任务台</b>'
      + '<span class="ag-rail-sp"></span>'
      + '<button class="ag-icon" data-ag="newthread" title="新建任务">＋</button></div>'
      + '<div class="ag-rail-list" id="agRailList"></div>'
      + '<div class="ag-rail-foot" id="agRailFoot"></div></nav>'
      + '<div class="ag-maincol">'
      + '<div class="ag-head"><span class="ag-logo">✦</span>'
      + '<b class="ag-title" id="agTitle">AI 助手</b>'
      /* 标题栏不再放下拉：换助手、换模型都属于「这一轮怎么答」，全挪到输入框上方，
         标题栏只留标题和按钮。以前两个下拉挤在右上角，长得一样、职责不同，分不清。 */
      + '<button class="ag-icon" id="agEdgeBtn" data-ag="edge"'
      + ' title="停靠在右侧（画布让位）/ 改成浮窗">⇥</button>'
      + '<button class="ag-icon" id="agDeskBtn" data-ag="desk" title="展开成任务台">⤢</button>'
      + '<button class="ag-icon" data-ag="manage" title="管理与配置">⚙</button>'
      + '<button class="ag-icon" id="agCollapseBtn" data-ag="collapse"'
      + ' title="收起成球：球可以拖着走，点一下就回来（双击标题栏同样）">›</button></div>'
      /* 副标题行只留「这一轮怎么答」的两个开关。贴边吸附是窗口摆法，不是回答方式，
         没有位置留它——停靠形态下它本来就无意义。 */
      + '<div class="ag-sub"><span id="agStatus"></span>'
      + '<span class="ag-ctxbar" id="agCtxBar" hidden></span>'
      + '<label title="把画布结构一并给助手（节点、连线、选中项）">'
      + '<input type="checkbox" id="agCtx">画布</label>'
      /* 「画面」和「画布」是两件事：画布给的是结构（id/坐标/提示词），画面给的是
         像素（这一屏长什么样）。用户说「风格不统一」「这个构图怪」时，只有后者有用。 */
      + '<label title="把当前视口里的卡片拼成一张图给助手看；会为读图切到能看图的模型，每轮多花一张图的 token">'
      + '<input type="checkbox" id="agShot">画面</label>'
      + '<label title="小改动直接执行；删除和大批量修改（影响超过 5 个节点）始终先经你授权">'
      + '<input type="checkbox" id="agAuto">自动</label>'
      /* 贴边吸附只对「浮窗」有意义：停靠形态下窗口钉死在右边，没有可吸附的位置。
         所以它留在 DOM 里（切到浮窗就出现），但不占停靠时的界面。 */
      + '<label id="agSnapWrap" hidden title="松手时离屏幕边 20px 内自动贴上去；关掉就是拖到哪停哪">'
      + '<input type="checkbox" id="agSnap">贴边吸附</label></div>'
      + '<div class="ag-error" id="agError" hidden></div>'
      + '<div class="ag-quick" id="agQuick"></div>'
      + '<div class="ag-msgs" id="agMsgs"></div>'
      + '<div class="ag-input"><div class="ag-mention" id="agMention" hidden></div>'
      + '<div id="agRefs" hidden></div>'
      + '<div id="agAtts" hidden></div>'
      /* 助手 + 模型：都贴在输入框上方一行。换助手 = 换「谁在回答」，
         换模型 = 换「用哪个脑子」，都是发之前顺手改的事。 */
      + '<div class="ag-picks">'
      + '<select id="agAgentSel" class="ag-agent" title="切换助手（自动绑定本画布）"></select>'
      + '<select id="agModelSel" class="ag-model"'
      + ' title="模型：切换只影响下一轮，这段对话继续在"></select></div>'
      + '<textarea id="agText" rows="3" '
      + 'placeholder="问点什么，或直接说要改哪一镜。@ 引用节点，/ 点名技能，可拖入图片"></textarea>'
      + '<input type="file" id="agFiles" multiple hidden>'
      + '<div class="ag-actions">'
      + '<button class="ag-mini ag-tool" type="button" data-ag="trigger" data-trigger="@" '
      + 'title="引用画布里的节点（也可以直接打 @）">＠</button>'
      + '<button class="ag-mini ag-tool" type="button" id="agAttachBtn" data-ag="attach" '
      + 'title="上传图片 / 文档 / 音频给助手看">附件</button>'
      + '<button class="ag-mini" data-ag="stop" hidden>停止</button>'
      + '<button class="ag-primary" data-ag="send">发送</button></div></div>'
      /* 两个把手是「这扇窗」的，不是输入框的：必须挂在 .ag-input 外面。
         以前 grip 写在 ag-input 里，而 ag-input 是 position:sticky——把手就
         跟着粘在输入框左边，看着像输入区的一个装饰，拖起来也不跟面板边缘。 */
      + '<button class="ag-grip" type="button"'
      + ' title="拖动调整宽度：向左变大、向右变小；单击切换宽 / 窄">'
      + '<span>‹</span><span>›</span></button>'
      /* 右下角：一次调宽 + 调高（自由窗口才需要，任务台里自动藏掉） */
      + '<button class="ag-size" type="button" title="拖动缩放面板大小"></button></div>';
    document.body.appendChild(dock);

    /* 球：收起后的形态。能拖、贴边、带未读点，点一下原地长回面板。
       以前这里是右缘一条竖 tab：只能点、不能拖、还挡画布边缘。 */
    const ball = document.createElement('button');
    ball.id = 'agentBall';
    ball.className = 'ag-ball';
    ball.type = 'button';
    ball.hidden = true;
    ball.innerHTML = '<span class="ag-ball-core">✦</span><i class="ag-ball-dot"></i>';
    document.body.appendChild(ball);

    /* 拖出窗口时的提示：不给提示，「拖出去松手」没人猜得到 */
    const drop = document.createElement('div');
    drop.id = 'agDrop';
    drop.className = 'ag-drop';
    drop.hidden = true;
    drop.innerHTML = '<span>松手收成球</span>';
    document.body.appendChild(drop);

    const cfg = document.createElement('div');
    cfg.id = 'agentCfg';
    cfg.className = 'ag-cfg';
    cfg.hidden = true;
    document.body.appendChild(cfg);

    el.dock = dock;
    el.ball = ball;
    el.drop = drop;
    el.cfg = cfg;
    el.quick = dock.querySelector('#agQuick');
    el.messages = dock.querySelector('#agMsgs');
    el.text = dock.querySelector('#agText');
    el.agentSel = dock.querySelector('#agAgentSel');
    el.modelSel = dock.querySelector('#agModelSel');
    el.ctx = dock.querySelector('#agCtx');
    el.shot = dock.querySelector('#agShot');
    el.ctxBar = dock.querySelector('#agCtxBar');
    el.auto = dock.querySelector('#agAuto');
    el.snap = dock.querySelector('#agSnap');
    el.snapWrap = dock.querySelector('#agSnapWrap');
    el.status = dock.querySelector('#agStatus');
    el.send = dock.querySelector('[data-ag="send"]');
    /* 按键提示挂在按钮的 title 上，不再占输入区一行字：那一行每句话都在那儿，
       挤掉的正是输入框本来的宽度。 */
    if (el.send) el.send.title = 'Enter 发送 · Shift+Enter 换行';
    el.stop = dock.querySelector('[data-ag="stop"]');
    el.error = dock.querySelector('#agError');
    el.railList = dock.querySelector('#agRailList');
    el.railFoot = dock.querySelector('#agRailFoot');
    el.mention = dock.querySelector('#agMention');
    el.title = dock.querySelector('#agTitle');
    el.deskBtn = dock.querySelector('#agDeskBtn');
    el.edgeBtn = dock.querySelector('#agEdgeBtn');
    el.collapseBtn = dock.querySelector('#agCollapseBtn');
    el.grip = dock.querySelector('.ag-grip');
    el.size = dock.querySelector('.ag-size');
    el.refs = dock.querySelector('#agRefs');
    el.atts = dock.querySelector('#agAtts');
    el.files = dock.querySelector('#agFiles');
    el.attachBtn = dock.querySelector('#agAttachBtn');
    el.quick.innerHTML = QUICK_PROMPTS.map((q) =>
      `<button class="ag-chip" type="button" data-ag="suggest" data-prompt="${esc(q.prompt)}"`
      + ` title="${esc(q.prompt)}">${esc(q.title)}</button>`).join('');
    applyWidth();
    applyBall();
    bindGrip(dock);
    bindSize(dock);
    bindMove(dock);
    bindBall(ball);
    autosizeInput();
    /* 窗口变了先夹几何：不然拖到右下的面板会跟着屏幕一起「出界」 */
    window.addEventListener('resize', () => { applyWidth(); applyBall(); });
    /* 提示条默认折两行，点一下看全文。真报错基本一两行，展开没有副作用；
       三行以上的只有「为什么不是网页版」那条配置说明。 */
    if (el.error) {
      el.error.addEventListener('click', () => el.error.classList.toggle('is-open'));
    }
    if (el.messages) el.messages.addEventListener('scroll', syncMore, { passive: true });

    // 面板内的键盘/指针事件不能漏给上游（Delete 删节点、Ctrl+S 保存…）
    ['click', 'pointerdown'].forEach((type) => {
      dock.addEventListener(type, (event) => event.stopPropagation());
      cfg.addEventListener(type, (event) => event.stopPropagation());
    });
    dock.addEventListener('keydown', (event) => event.stopPropagation());
    cfg.addEventListener('keydown', (event) => event.stopPropagation());

    dock.addEventListener('click', async (event) => {
      const hit = event.target.closest('[data-ag]');
      if (!hit) {
        /* 点空白处收起 @ / 指令选择器；点选择器本身和输入框不算「外面」 */
        if (!event.target.closest('#agMention, #agText')) closeMention();
        return;
      }
      const action = hit.dataset.ag;
      if (action === 'collapse') {
        /* 任务台里的「收起」= 退回画布上的面板，不是把助手整个关掉 */
        if (state.desk) { setDesk(false); return; }
        toBall();
        return;
      }
      if (action === 'desk') { setDesk(!state.desk); return; }
      if (action === 'edge') { setEdge(!state.edge); return; }
      if (action === 'manage') { openConfig(); return; }
      if (action === 'newthread') { await newThread(); return; }
      if (action === 'trigger') { insertTrigger(hit.dataset.trigger || '@'); return; }
      if (action === 'mention') { pickMention(Number(hit.dataset.mi)); return; }
      if (action === 'openthread') {
        await openThread(hit.dataset.cid, hit.dataset.aid, hit.dataset.tid);
        return;
      }
      if (action === 'dropthread') {
        event.stopPropagation();
        await dropThread(hit, hit.dataset.cid, hit.dataset.aid, hit.dataset.tid);
        return;
      }
      if (action === 'stop') { stopRun(); return; }
      if (action === 'send') { submitInput(); return; }
      if (action === 'attach') { if (el.files) el.files.click(); return; }
      if (action === 'dropref') { state.refs.splice(Number(hit.dataset.i), 1); renderDraft(); return; }
      if (action === 'dropatt') { state.attachments.splice(Number(hit.dataset.i), 1); renderDraft(); return; }
      if (action === 'suggest') { usePrompt(hit.dataset.prompt); return; }
      if (action === 'copy') {
        const msg = state.messages[Number(hit.dataset.mi)];
        await copyText(textOf(msg || {}));
        return;
      }
      if (action === 'quote') {
        const msg = state.messages[Number(hit.dataset.mi)];
        usePrompt(textOf(msg || {}));
        return;
      }
      if (action === 'reask') {
        const index = Number(hit.dataset.mi);
        const source = [...state.messages.slice(0, index)].reverse()
          .find((m) => m.role === 'user' && !m.kind);
        if (source) usePrompt(source.content);
        return;
      }
      if (action === 'runstep' || action === 'skipstep') {
        const msg = state.messages[Number(hit.dataset.mi)];
        const step = stepAt(msg, hit.dataset.si);
        if (!step) return;
        if (action === 'skipstep') {
          step.status = 'skipped';
          renderMessages();
          if (!stepsOf(msg).some((row) => row.status === 'pending' || row.status === 'confirm')) {
            await sendResults(msg);
          }
          return;
        }
        step.authorized = true;
        step.status = 'pending';
        await runPending(msg);
        return;
      }
      if (action === 'runall' || action === 'skipall') {
        const msg = state.messages[Number(hit.dataset.mi)];
        if (!msg) return;
        stepsOf(msg).forEach((step) => {
          if (step.status === 'confirm') {
            if (action === 'runall') step.authorized = true;
            step.status = action === 'runall' ? 'pending' : 'skipped';
          }
        });
        renderMessages();
        if (action === 'runall') await runPending(msg);
        else await sendResults(msg);
      }
    });

    dock.addEventListener('change', (event) => {
      if (event.target === el.agentSel) { switchAgent(el.agentSel.value); return; }
      if (event.target === el.modelSel) { chooseModel(el.modelSel.value); return; }
      if (event.target === el.ctx) { state.ctxOn = el.ctx.checked; savePrefs(); render(); return; }
      if (event.target === el.shot) { state.shotOn = el.shot.checked; savePrefs(); return; }
      if (event.target === el.auto) { state.autoRun = el.auto.checked; savePrefs(); return; }
      if (event.target === el.snap) { state.snap = el.snap.checked; savePrefs(); }
    });

    el.text.addEventListener('input', () => {
      autosizeInput();
      syncMention();
      if (pruneRefs()) renderDraft();
      /* 空态那排任务 chip 只属于「还没想好说什么」的那一刻：一开始打字就收起，
         否则输入框上永远压着四行别人的句子，看着像功能，实际是噪音。 */
      syncQuick();
    });
    el.text.addEventListener('click', syncMention);
    el.text.addEventListener('paste', (event) => {
      const items = (event.clipboardData && event.clipboardData.items) || [];
      const blobs = [];
      for (let i = 0; i < items.length; i += 1) {
        if (items[i].kind !== 'file' || !/^image\//.test(items[i].type)) continue;
        const blob = items[i].getAsFile();
        if (blob) blobs.push(new File([blob], `paste-${Date.now()}.png`, { type: blob.type }));
      }
      if (!blobs.length) return;
      event.preventDefault();
      uploadFiles(blobs);
    });
    el.text.addEventListener('blur', () => setTimeout(() => {
      /* 点选择器里的项时输入框会先 blur：留一点时间让 click 落地再收 */
      if (document.activeElement !== el.text) closeMention();
    }, 160));
    el.text.addEventListener('keydown', (event) => {
      if (mentionKey(event)) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        /* 中文输入法合成中按 Enter 是「选词」，不是「发送」。
           少这一条，打「yuyejie」会直接把半截拼音发出去。 */
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        submitInput();
      }
    });

    cfg.addEventListener('click', (event) => {
      const hit = event.target.closest('[data-cfg]');
      if (!hit) return;
      onConfigAction(hit.dataset.cfg, hit);
    });
    cfg.addEventListener('change', (event) => {
      /* 选了厂商就按这家的地址预填；「自定义」保留用户已填的地址。 */
      if (event.target.name === 'vendor') {
        if (!state.draft) state.draft = newDraft();
        const picked = apiVendors().find((v) => v.id === event.target.value);
        const mode = picked ? (picked.modes || []).find((m) => m.mode === 'openai') : null;
        if (mode && mode.base_url) state.draft.base_url = mode.base_url;
        if (mode && (mode.models || []).length && !(state.draft.models || []).length) {
          state.draft.models = mode.models.slice();
        }
        renderConfig();
        return;
      }
      if (event.target.name === 'account') {
        if (!state.draft) state.draft = newDraft();
        state.draft.account = event.target.value;
        renderConfig();
        return;
      }
      if (event.target.name === 'type') {
        state.draft.type = event.target.value;
        renderConfig();
        cfgMsg('已切换运行方式，请补齐对应配置');
        return;
      }
    });

    if (el.files) el.files.addEventListener('change', () => {
      uploadFiles(el.files.files);
      el.files.value = '';
    });

    /* 拖文件进面板 = 加附件：比先点按钮再选文件顺手 */
    const hasFiles = (event) => !!(event.dataTransfer
      && Array.from(event.dataTransfer.types || []).indexOf('Files') >= 0);
    dock.addEventListener('dragover', (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dock.classList.add('is-drop');
    });
    dock.addEventListener('dragleave', (event) => {
      if (!dock.contains(event.relatedTarget)) dock.classList.remove('is-drop');
    });
    dock.addEventListener('drop', (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dock.classList.remove('is-drop');
      uploadFiles(event.dataTransfer.files);
    });

    /* 过程条：用户手动展开 / 收起要记住，否则下次重绘又把人刚点开的合上。
       toggle 不冒泡，只能捕获阶段听。 */
    dock.addEventListener('toggle', (event) => {
      const box = event.target;
      if (!box || !box.classList || !box.classList.contains('ag-proc')) return;
      runOpen[box.dataset.run] = box.open;
    }, true);

    // Esc 只接管管理弹窗：上游自己也用 Esc 关面板，别抢
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.configOpen) {
        event.stopPropagation();
        closeConfig();
      }
    }, true);

    renderMessages();
    render();
    loadState().then(() => {
      renderMessages();
      if (state.desk) loadOverview();
    });
    // 画布是异步载入的，settings.agentId 可能晚到；到了就以「本画布的 agent」为准
    setTimeout(reconcileCanvasBinding, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();

  /* 画布编排的共享入口：实时桥（canvas-live-bridge.js）与外部 AI 都从这里改画布。
     「怎么建节点 / 怎么算落点 / 改完怎么落盘重绘」只有这一份实现，别在别处再写一遍。 */
  window.__cagent = { runTool, createNodeLocal, commit, canvasState: st, promptOf, nodeBrief,
    /* 实时桥（MCP 的 canvas_tools / canvas_agent_tool）报能力用：名字 + 中文标签 + 读写 */
    toolList: () => AGENT_TOOL_NAMES.map((name) => ({
      name, label: TOOL_LABEL[name] || name, write: AGENT_TOOL_WRITE.has(name) })) };

  /* 测试钩子（vm 回归用）：阶段 2 的纯函数（切块后的解析、差异、卡片）都在这里，
     浏览器里跑不了单测，但它们是「看得对不对」的全部依据。 */
  window.__agent = { state, buildContext, CTX_LIMIT, pushNotice,
    canvasOverview, paintOverview, fitText,
    parseToolCalls, runTool,
    promptOf, nodeBrief,
    isAllowed, groupOf, gateSteps, affectedCount, BULK_LIMIT, renderMessages, render, renderConfig, mount, toggle,
    loadState, switchAgent, openConfig, closeConfig, send,
    diffLines, stepDiff, stepsOf, textOf, stepAt, stepHtml, finishStream, blocksHtml,
    /* 过程聚合 / 停止 / 输入区（vm 回归用） */
    msgBodyHtml, msgSegments, stopRun, submitInput, refsHtml, attsHtml,
    mdToHtml: (text) => mdToHtml(text), plainHtml,
    /* 任务台：左栏分组与会话切换（渲染是纯函数，vm 里可断言） */
    railHtml, relTime, mentionRows, currentThreadRow, toMessages,
    setDesk, openThread, newThread, dropThread, loadOverview, insertTrigger,
    /* 模型：记住选择、换模型不动会话（e2e c189 锁这条） */
    chooseModel, restoreModel, modelKey,
    /* 窗口手势：几何夹取 / 吸附 / 球（c190 在 vm 里直接调这些） */
    clampRect, snapRect, clampBall, rectOrDefault, applyWidth, applyBall,
    toBall, fromBall };
})();
