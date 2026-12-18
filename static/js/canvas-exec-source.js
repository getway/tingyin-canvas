/* canvas-exec-source.js —— 画布级执行源：顶栏 chip + 弹层
 *
 * 背景：渠道里登记了多台机器之后，「这条任务发给谁」散在三处 —— 节点参数条上的
 *   ⇄ pill（node.channelId，节点级）、渠道页的全局默认、以及应用页每个模型自己的
 *   渠道。画布上没有「这张画布整体用哪个渠道」的入口，想让整张画布都走某一台，
 *   只能逐个节点点 pill；渠道里有多台机器时也没法说「这张画布只用一台」。
 *
 * 口径（与后端 app_exec.channel_keys / _pin 同一份，显示与请求都只走 resolve()）：
 *   - 优先级：节点 n.channelId > 画布 settings.execChannel > 全局默认。
 *     请求里的 channel_id = 前两者里非空的那个；都空就不带（后端按全局算）。
 *   - 画布 settings.execNode = '<pid>:<endpoint_id>'：渠道内「只用一台（单发）」。
 *     只在 cid 等于画布渠道时随请求带 channel_node；钉的机器下线 / 不在渠道里
 *     → 后端 _pin 原样返回候选（回到自动分流），前端把下拉标成离线。
 *   - 排队发生在 ComfyUI 自己的队列里（客户端不排），所以这里不再有「并发」开关；
 *     渠道里多台机器时每条任务只派给最闲的一台，不存在同一条任务群发。
 *
 * 落点：顶栏中列「排版模板 / 适配视图」旁边一颗 chip（#execSrcBtn，文案常显当前渠道名，
 *   位置与「文案不许被纯图标规则藏掉」见 2026-12-13 口径）→ 弹层 #xesPop（渠道单选 /
 *   渠道内机器 / 本机浏览器）。请求侧包一层 window.fetch：本脚本在 h3.html 里排在
 *   其它包过 fetch 的补丁之后，所以是最外层 —— 改完 body 再交给它们（模型菜单会
 *   重建 payload，那边也把 channel_node 带上）。
 * 数据：GET /api/exec-channels、state.canvas.settings。
 * 约束：不改基线 h3-canvas.js（R3）；按钮用 data-x / data-xch，避开基线 [data-act]
 *   与分组浮条 [data-a] 的委托；Esc 挂 window 捕获，抢在 dock / 框选的 document
 *   捕获之前，否则关一次弹层选中集就没了。逻辑与 DOM 分开装：测试用假 DOM 只跑
 *   逻辑（window.__execSrc），不碰顶栏。 */
(() => {
  'use strict';
  if (window.__execSrc) return;   // 测试里可能重复装载

  const H = () => window.__h3 || null;
  const esc = s => String(s ?? '').replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const liveOf = row => (row && Array.isArray(row.live_nodes)) ? row.live_nodes : [];

  /* ============================ 画布设置 ============================
     getter 不建对象：只是读一下就把 settings 建出来，会让每张老画布的存盘多一个
     空壳。写走 setCfg（基线写法 state.canvas.settings = {...spread, k: v}）。 */
  function cfg() {
    const h = H();
    return (h && h.state && h.state.canvas && h.state.canvas.settings) || null;
  }
  function canvasChannel() { const c = cfg(); return c ? String(c.execChannel || '').trim() : ''; }
  function canvasNode() { const c = cfg(); return c ? String(c.execNode || '').trim() : ''; }
  function setCfg(key, val) {
    const h = H();
    const cv = h && h.state && h.state.canvas;
    if (!cv) return;
    const next = Object.assign({}, cv.settings || {});
    if (val) next[key] = val; else delete next[key];
    cv.settings = next;
    try { h.scheduleSave && h.scheduleSave(); } catch (e) { /* 存盘尽力而为 */ }
  }

  /* ============================ 清单 ============================ */
  const S = {
    every: null, rows: null, defId: '', defName: '', at: 0, loading: false, failed: false, ver: '',
    /* exec-channels 的原始行（/api/model-providers 的厂商投影要拼在它后面算，
       两份清单各自刷新，拼完写回 every / all / rows 三个视图） */
    raw: null,
    /* 外部 API 渠道：`/api/model-providers` 里已接入的厂商（ZZ AI / A2A Fans 这类）。
       它们不挂在执行池上（没有 ComfyUI 机器），所以不在 exec-channels 的 external
       投影里 —— 但用户照样想「这张画布就走这家」，而且新节点要默认用这家的模型
       （2026-12-13 用户：「渠道增加下 外部 API，还是画布默认的话，新的节点就用这个默认」）。
       形状按渠道行拼（protocol='external'），复用 whyOf / resolve / defaultModelFor。 */
    providers: [], provAt: 0,
    /* 浏览器渠道（豆包）：执行端是浏览器里的账号，不是机器，所以不进上面的
       渠道单选（画布级 channel_id 对它无效），单独一段摆状态与入口。 */
    browsers: [],
    /* 豆包内联管理：账号明细 + 展开态 + 正在进行的动作（都在弹层里完成，
       不再跳 /doubao 独立页 —— 2026-12-02 用户：「点击后就切另一个界面，体验非常差」） */
    dbAccounts: null, dbExpanded: false, dbBusy: '', dbMsg: '', dbErr: false
  };
  const FRESH_MS = 45000, FAIL_MS = 5000, PROV_MS = 90000;  // 空闲降频（原 15s/30s）；弹层打开走 loadProbed 即时探

  function rowOf(id) {
    const k = String(id || '');
    return k && S.every ? S.every.find(r => r.id === k) || null : null;
  }
  function nameOf(id) { const r = rowOf(id); return (r && r.name) || String(id || ''); }
  function defaultName() { return S.defName || nameOf(S.defId) || ''; }
  function loaded() { return !!S.every; }

  /* 版本串：只有它变了才重画（2.5s 轮询不该每轮都重建弹层 DOM）。
     浏览器渠道的账号摘要也并进来：它现在是执行源单选，状态变了顶栏与行副标题
     都得跟着变，不能只在打开那一帧画一次。 */
  function ver() {
    const parts = (S.all || []).map(r => [r.id, r.enabled === false ? 0 : 1, r.name,
      liveOf(r).map(n => n.key).join(','),
      /* 外部渠道的状态在「密钥配没配 / 模型有没有变」上：这两样不并进版本串，
         用户刚在模型接入页加了模型，弹层里那一行仍报旧数字（2.5s 轮询白跑）。 */
      r.protocol === 'external'
        ? [r.configured === false ? 0 : 1, Number(r.model_count || (r.models || []).length)].join(':')
        : ''].join(':'));
    const brw = (S.browsers || []).map(r => {
      const st = r.status || {};
      return [r.id, r.enabled === false ? 0 : 1, r.name,
        st.connected ? 1 : 0, Number(st.ready || 0), Number(st.quota_out || 0)].join(':');
    });
    return [S.failed ? 1 : 0, S.defId, S.defName].concat(parts, brw).join('|');
  }
  function applyChannels(d) {
    S.raw = ((d && d.channels) || []).filter(c => c && c.id);
    S.defId = String((d && d.default) || '');
    S.defName = String((d && d.default_name) || '');
    S.at = Date.now();
    S.failed = false;
    remerge();
  }
  /* 渠道行 + 外部 API 厂商行 → 三个视图。厂商行的字段形状与渠道行一致
     （protocol='external' / configured / models），下游 whyOf / resolve /
     defaultModelFor 不用为「厂商」再开一套分支。 */
  function provRows(rows) {
    const list = S.providers || [];
    if (!list.length) return [];
    const taken = new Set((rows || []).map(c => String(c.id || '')));
    /* 同一家别列两遍：老 external 投影或手工建的渠道已经占了它，按 base 认 */
    const bases = new Set((rows || []).filter(c => c.protocol === 'external')
      .map(c => String(c.base || '').replace(/\/+$/, '')).filter(Boolean));
    return list.filter(p => {
      const base = String(p.base || '').replace(/\/+$/, '');
      return !taken.has(p.id) && !(base && bases.has(base));
    }).map(p => ({
      id: p.id, name: p.name, protocol: 'external', source: 'provider',
      base: p.base, note: p.note, enabled: true,
      configured: p.has_key !== false,
      models: p.models || [], model_count: Number(p.model_count || (p.models || []).length)
    }));
  }
  function remerge() {
    const rows = S.raw || [];
    S.every = rows.concat(provRows(rows));
    /* 渠道单选列 ComfyUI 与外部 API 两类（2026-12-13 用户：「渠道增加下 外部 API」）。
       外部渠道没有机器，但它是合法的执行源：选中后新增节点默认用它的模型出片，
       任务走厂商接口而不是 ComfyUI 队列 —— 与浏览器渠道同一套「按能力取模型」。
       浏览器渠道仍不进这一列：它的执行端是账号，另有「本机浏览器」那一段。 */
    S.all = S.every.filter(c => c.protocol === 'comfyui' || c.protocol === 'external');
    S.rows = S.all.filter(c => c.enabled !== false);
    S.browsers = rows.filter(c => c.protocol === 'browser' && c.enabled !== false);
  }
  async function getJson(url, opt) {
    const r = await window.fetch(url, Object.assign(
      { headers: { Accept: 'application/json' } }, opt || {}));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  /* 外部 API 厂商（模型接入里登记的那些）：投影成渠道行，供渠道单选用。
     单独一个接口 + 30s 节流：它跟着模型接入页变动，没有探活，不需要 2.5s 一轮。
     读失败沿用上一份 —— 外部一段少一行，ComfyUI 渠道照样能选。 */
  async function loadProviders(force) {
    if (!force && S.provAt && Date.now() - S.provAt < PROV_MS) return;
    try {
      const d = await getJson('/api/model-providers');
      const byProv = {};
      (d.models || []).forEach(m => {
        if (!m || !m.id || m.enabled === false) return;
        const pid = String(m.provider || '');
        const cap = String(m.capability || (Array.isArray(m.kinds) ? m.kinds[0] : '') || '');
        (byProv[pid] = byProv[pid] || []).push({
          id: String(m.id), label: String(m.label || m.id), capability: cap, enabled: true
        });
      });
      S.providers = (d.providers || [])
        .filter(p => p && p.id && p.enabled !== false)
        .map(p => {
          const id = String(p.id);
          const models = byProv[id] || [];
          return { id, name: String(p.label || id), base: String(p.base || ''),
            note: String(p.base || ''), has_key: p.has_key !== false,
            models, model_count: Number(p.model_count || models.length) };
        });
      S.provAt = Date.now();
    } catch (e) { /* 读不到沿用上一份（或为空）：不当失败态，别把弹层整块标红 */ }
  }
  async function load(force) {
    if (S.loading) return;
    if (!force && ((S.every && Date.now() - S.at < FRESH_MS) || (S.failed && Date.now() - S.at < FAIL_MS))) return;
    const before = S.ver;
    S.loading = true;
    try {
      await loadProviders(force);
      applyChannels(await getJson('/api/exec-channels'));
    } catch (e) {
      S.failed = true;
      S.at = Date.now();
    } finally { S.loading = false; }
    S.ver = ver();
    if (S.ver !== before) onData();
  }
  /* 真实在线状态：probe=1 后端会并发探每个端点的 /queue（1.2s 超时、5s 缓存）。
     轮询不带它（2.5s 一次的探测会把弹层拖成秒级）；**弹层打开时**探一次 +
     打开期间的轮询带 probe，关掉即恢复轻量。2026-12-02 用户口径：
     「1 台可用」数的是登记的端点数，不是真的在线 —— 状态要如实。 */
  async function loadProbed(force) {
    if (!isOpen()) return;
    try {
      const d = await getJson('/api/exec-channels?probe=1');
      applyChannels(d);
      S.probed = true;
      S.probedAt = Date.now();
    } catch (e) { /* 探测失败沿用上一份清单，不弹错误 */ }
    if (S.ver !== ver()) onData();
    else if (isOpen()) renderPopKeepScroll();
  }
  function onData() {
    paintChip();
    emitChange();
    refreshPop();
  }
  function emitChange() {
    try { window.dispatchEvent(new CustomEvent('execsrc:change')); } catch (e) { /* 旧环境没 CustomEvent */ }
  }

  /* ============================ 口径 ============================ */
  /* 渠道为什么不可用：'' 可用 / 'gone' 不存在或停用 / 'nokey' 外部渠道没配密钥 /
     'nomodel' 外部渠道一个模型都没登记 / 'external' 既不是 ComfyUI 也不是我们
     认识的外部渠道 / 'offline' 登记的机器一台都不在线。清单没回来时一律当可用，
     别闪一帧琥珀。
     浏览器渠道（protocol='browser'）与 external 分开：它虽不是 ComfyUI 机器，
     但确实是合法执行源（跑在用户自己电脑的浏览器里），不能当「不可用」标黄/驳回。
     外部 API 渠道（protocol='external'）也没有机器，可用性看配置而不是探活 ——
     早先它落到「非 ComfyUI 渠道」被驳回，渠道单选里根本点不到它。 */
  function whyOf(row, show) {
    if (!S.every || !show) return '';
    if (!row || row.enabled === false) return 'gone';
    if (row.protocol === 'browser') return '';
    if (row.protocol === 'external') {
      if (row.configured === false) return 'nokey';
      if (!((row.models || []).length)) return 'nomodel';
      return '';
    }
    if (row.protocol !== 'comfyui') return 'external';
    if (liveOf(row).length === 0) return 'offline';
    return '';
  }
  function deadSuffix(why) {
    if (why === 'offline') return '（无可用机器）';
    if (why === 'nokey') return '（没配密钥）';
    if (why === 'nomodel') return '（没登记模型）';
    return why === 'external' ? '（非 ComfyUI 渠道）' : '（已停用）';
  }
  /* n 省略 = 画布本身（顶栏 chip 用）。
     cid   = 请求里会写的 channel_id（节点自己钉的，否则画布的）；
     show  = 显示用渠道（都没有就是全局默认）；
     pin   = 随请求带的 channel_node，只在 cid 等于画布渠道时生效；
     machine = 钉住且在线的那台；钉了但离线 → null（后端同样回到自动分流）。 */
  function resolve(n) {
    const own = String((n && n.channelId) || '').trim();
    const cc = canvasChannel();
    const cid = own || cc;
    const show = own || cc || S.defId;
    const row = rowOf(show);
    const why = whyOf(row, show);
    const pin = (cid && cid === cc && !why) ? canvasNode() : '';
    const machine = pin ? liveOf(row).find(x => x.key === pin) || null : null;
    const name = (row && row.name) || (show === S.defId && S.defName) || show;
    const scope = own ? 'node' : (cc ? 'canvas' : 'global');
    return { scope, cid, show, row, dead: !!why, why, pin, machine, name };
  }
  /* 新节点默认模型：画布没指定时跟全局默认。带「按能力声明的模型清单」
     （image / video）的渠道有两种 —— 本机浏览器（豆包）与外部 API；两者的行
     结构一致（models[]），所以这里一套取值，不按渠道类型各写一遍。ComfyUI
     渠道继续走 h3-canvas.js 的目录默认（工具清单那一套，不在这里另存一份）。
     顺序就是默认：数据层把免费档排在前面，前端不按 id 猜。 */
  function defaultModelFor(kind) {
    const r = resolve(null);
    const row = r && r.row;
    if (!row || (row.protocol !== 'browser' && row.protocol !== 'external')) return null;
    const want = String(kind || '');
    const hit = (row.models || []).find(m => m && m.enabled !== false
      && String(m.capability || '') === want && m.id);
    if (!hit) return null;
    return { id: String(hit.id), label: String(hit.label || hit.id),
      channel: String(row.id), channelName: String(row.name || row.id) };
  }
  /* ============================ 顶栏 chip ============================ */
  const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">'
    + '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/>'
    + '<path d="M7 7.5h.01M7 16.5h.01"/></svg>';
  let chip = null, pop = null, timer = 0;
  const isOpen = () => !!(pop && !pop.hidden);
  function q(root, sel) {
    try { return root && root.querySelector ? root.querySelector(sel) : null; } catch (e) { return null; }
  }
  function toast(msg, isErr) {
    const el = typeof document.getElementById === 'function' ? document.getElementById('toast') : null;
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), isErr ? 4200 : 2200);
  }

  function chipTitle(r) {
    const head = r.scope === 'canvas' ? '本画布的执行渠道：' + r.name : '跟随全局默认渠道：' + r.name;
    const isBrowser = !!(r && r.row && r.row.protocol === 'browser');
    /* 外部 API 渠道也没有机器：说「模型 / 走厂商接口」，不说「多台机器自动分流」 */
    const isExternal = !!(r && r.row && r.row.protocol === 'external');
    const tail = r.dead ? '——' + deadSuffix(r.why).slice(1, -1) + '，任务会按应用自己的渠道配置派发'
      : isBrowser ? '，用本机浏览器里已登录的账号出片' + (r.row.status && Number(r.row.status.ready || 0) > 0
        ? '（' + Number(r.row.status.ready) + ' 个号就绪）' : '')
        : isExternal ? '，走它接入的外部 API 出片（' + (r.row.models || []).length + ' 个模型），不占 ComfyUI 机器'
        : r.machine ? '，只用一台：' + r.machine.label + '（单发）' : '，渠道内多台机器自动分流';
    return head + tail + '。点开可改；节点参数条上的 ⇄ 可单独覆盖';
  }
  function paintChip() {
    const b = chip || (typeof document.getElementById === 'function' ? document.getElementById('execSrcBtn') : null);
    if (!b) return;
    const txt = q(b, '.xes-chip-txt');
    const base = 'h3-chip xes-chip';
    if (!loaded()) {
      if (txt) txt.textContent = '执行源';
      b.className = base;
      b.title = S.failed ? '读不到渠道清单，点开重试' : '执行源：正在读取渠道清单…';
      return;
    }
    const r = resolve(null);
    /* 常显渠道名（2026-12-13 用户：「要显示当前默认的渠道，这样方便查看」）：
       没指定渠道时只写名字（那时候它就是全局默认，加前缀纯属占宽）；
       本画布自己指定了才写「画布 · 名字」—— 例外态得一眼看得出来。
       单发钉了机器就写机器名，道理一样：显示的是「任务实际会发给谁」。 */
    if (txt) {
      txt.textContent = (r.machine ? '单发 · ' + r.machine.label
        : (r.scope === 'canvas' ? '画布 · ' : '') + r.name) + (r.dead ? deadSuffix(r.why) : '');
    }
    b.className = base + (r.scope === 'canvas' ? ' is-canvas' : '')
      + (r.dead ? ' is-dead' : '') + (isOpen() ? ' is-open' : '');
    b.title = chipTitle(r);
  }

  /* ============================ 弹层 ============================ */
  function item(id, name, sub, on, dead, disabled) {
    return '<button type="button" class="xes-item' + (on ? ' on' : '') + (dead ? ' is-dead' : '')
      + '" data-xch="' + esc(id) + '"' + (disabled ? ' disabled' : '') + '><i class="xes-dot"></i><b>'
      + esc(name) + '</b><span class="xes-sub">' + esc(sub || '') + '</span></button>';
  }
  /* 浏览器渠道（豆包这类）：执行端是浏览器里的账号，不是机器。
     状态读渠道行自带的轻量摘要（connected / ready / accounts）；
     账号的开 / 关 / 检查登录都在弹层内联完成（dbAccounts），不再跳独立页。 */
  function browserSub(row) {
    /* 段标题已经是「本机浏览器」，这里只说状态；入口是旁边那颗「管理」按钮，
       不再在副标题里重复一遍动作。 */
    const st = (row && row.status) || null;
    if (!st) return { text: '状态未知', bad: false, ok: false };
    const ready = Number(st.available || (Number(st.ready || 0) - Number(st.quota_out || 0)));
    if (st.connected && ready > 0) {
      return { text: ready + ' 个号可接活', bad: false, ok: true };
    }
    if (st.connected) return { text: '账号额度用尽', bad: true, ok: false };
    if (Number(st.accounts || 0) > 0) {
      return { text: '未连接 · 点管理检查登录', bad: true, ok: false };
    }
    return { text: '还没有账号 · 点管理创建', bad: true, ok: false };
  }
  /* 豆包账号明细：GET /api/doubao/accounts。读失败不挡弹层其它部分。 */
  async function loadDb() {
    try {
      const d = await getJson('/api/doubao/accounts');
      S.dbAccounts = d;
      S.dbErr = false;
    } catch (e) {
      S.dbErr = true;
      S.dbMsg = '账号读取失败：' + (e && e.message || e);
    }
    if (isOpen()) renderPopKeepScroll();
  }
  async function dbAction(path, busyText, doneText) {
    if (S.dbBusy) return;
    S.dbBusy = path;
    S.dbMsg = busyText;
    S.dbErr = false;
    if (isOpen()) renderPopKeepScroll();
    try {
      const res = await getJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (doneText) S.dbMsg = typeof doneText === 'function' ? doneText(res) : doneText;
      await loadDb();
    } catch (e) {
      S.dbErr = true;
      S.dbMsg = String((e && e.message) || e);
      S.dbBusy = '';
      if (isOpen()) renderPopKeepScroll();
    }
  }
  /* 检查登录是异步的：POST /connect 立即返回，之后轮询 /status 等 connected。
     弹层里就地显示 phase（正在拉起浏览器 / 检查账号 N），不跳页。 */
  async function dbCheck() {
    if (S.dbBusy) return;
    try {
      await getJson('/api/doubao/connect', { method: 'POST' });
    } catch (e) {
      S.dbErr = true;
      S.dbMsg = String((e && e.message) || e);
      if (isOpen()) renderPopKeepScroll();
      return;
    }
    S.dbBusy = 'check';
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1200));
      try {
        const st = await getJson('/api/doubao/status');
        if (st.phase) S.dbMsg = st.phase;
        if (!st.connecting) {
          if (st.connected) {
            const usable = typeof st.available_count === 'number' ? st.available_count : st.ready_count;
            S.dbMsg = '已连接：' + usable + ' 个账号可接活'
              + (st.ready_count > usable ? '（' + (st.ready_count - usable) + ' 个额度用尽）' : '');
            S.dbErr = false;
          } else {
            S.dbMsg = st.error || '没有已登录的账号：在窗口里登录豆包后再点检查';
            S.dbErr = true;
          }
          break;
        }
      } catch (e) { break; }
    }
    S.dbBusy = '';
    await loadDb();
  }
  function dbRowHtml(row) {
    const q = row.quota || {};
    const busy = S.dbBusy === 'start:' + row.id;
    const state = row.busy ? '正在生成'
      : (q.exhausted ? '额度用尽'
        : (row.ready ? (row.status || '已登录，可以使用')
          : (row.running ? (row.status || '窗口开着，未登录') : '未打开')));
    const tone = row.busy || row.ready ? 'good' : (row.running || q.exhausted ? 'warn' : '');
    return '<div class="xes-db-row' + (tone === 'good' ? ' ok' : (tone === 'warn' ? ' warn' : '')) + '">'
      + '<span class="xes-db-dot"></span><b>' + esc(row.name) + '</b>'
      + '<span class="xes-db-state">' + esc(state)
      + (q.exhausted ? ' · ' + esc(Math.max(0, Math.ceil(Number(q.resume_in) || 0) / 60)) + ' 分钟后恢复' : '')
      + '</span>'
      + '<span class="xes-db-acts">'
      + (q.exhausted
        ? '<button type="button" class="xes-link" data-x="db-clear" data-id="' + esc(row.id) + '">恢复</button>'
        : '')
      + (row.running
        ? '<button type="button" class="xes-link" data-x="db-stop" data-id="' + esc(row.id) + '"' + (S.dbBusy ? ' disabled' : '') + '>关闭</button>'
        : '<button type="button" class="xes-link" data-x="db-start" data-id="' + esc(row.id) + '"' + (busy ? ' disabled' : '') + '>' + (busy ? '打开中…' : '打开') + '</button>')
      + '</span></div>';
  }
  function dbSectionHtml(row) {
    const st = (row && row.status) || {};
    const accounts = (S.dbAccounts && S.dbAccounts.accounts) || [];
    let html = '<div class="xes-db">';
    html += '<div class="xes-db-actions">'
      + '<button type="button" class="xes-link" data-x="db-check"' + (S.dbBusy ? ' disabled' : '') + '>检查登录</button>'
      + '<button type="button" class="xes-link" data-x="db-add"' + (S.dbBusy ? ' disabled' : '') + '>添加账号</button>'
      + '<button type="button" class="xes-link" data-x="db-open" ' + (S.dbBusy ? 'disabled' : '') + '>打开窗口</button>'
      + '<a class="xes-link" href="' + esc(row.manage_url || '/doubao') + '" target="_blank" rel="noopener" '
      + 'title="批量改名 / 移除 / 额度明细等完整管理仍在新页">完整管理…</a></div>';
    if (S.dbBusy === 'add') {
      html += '<div class="xes-db-row add"><input class="xes-db-name" id="xesDbAddName" maxlength="40" '
        + 'placeholder="账号名字，例如 豆包-1">'
        + '<button type="button" class="xes-link" data-x="db-add-ok">创建</button>'
        + '<button type="button" class="xes-link" data-x="db-add-cancel">取消</button></div>';
    }
    if (S.dbErr || S.dbMsg) {
      html += '<p class="xes-note' + (S.dbErr ? ' warn' : '') + '" data-x="db-msg">' + esc(S.dbMsg) + '</p>';
    }
    if (S.dbAccounts === null) {
      html += '<p class="xes-note">账号明细读取中…</p>';
    } else if (!accounts.length) {
      html += '<p class="xes-note">还没有账号：点「添加账号」建一个，再「打开窗口」登录豆包。</p>';
    } else {
      html += accounts.map(dbRowHtml).join('');
      const avail = Number(S.dbAccounts.available_count || 0);
      html += '<p class="xes-note">' + accounts.length + ' 个账号 · ' + avail + ' 个可接活'
        + (accounts.length > avail ? '（其余未登录或额度用尽）' : '') + '</p>';
    }
    return html + '</div>';
  }
  function browsersHtml() {
    const rows = S.browsers || [];
    if (!rows.length) return '';
    const cc = canvasChannel();
    return '<div class="xes-sec"><label>本机浏览器</label>'
      + rows.map(r => {
        const sub = browserSub(r);
        /* 浏览器渠道也是合法执行源：这一行和上面的渠道单选同一个 data-xch 口径，
           点它就写画布 execChannel；账号管理的展开另给一颗小按钮，别把「选中」
           和「展开」挤在一个 hotspot 上（2026-12-03 用户：选了豆包全局还是本机）。 */
        const picked = r.id === cc;
        return '<div class="xes-brw-row">'
          + '<button type="button" class="xes-item xes-brw' + (sub.bad ? ' is-dead' : '')
          + (picked ? ' on' : '') + '" data-xch="' + esc(r.id) + '"'
          + ' title="' + esc('把这条浏览器渠道设为画布执行源：新增节点按类型默认用它的模型出片') + '">'
          + '<i class="xes-dot"></i><b>' + esc(r.name || '本机浏览器') + '</b>'
          + '<span class="xes-sub">' + esc(sub.text) + '</span></button>'
          + '<button type="button" class="xes-link xes-brw-edit" data-x="db-toggle"'
          + ' title="' + esc('展开 / 收起账号管理') + '">' + (S.dbExpanded ? '收起' : '管理') + '</button></div>';
      }).join('')
      + (S.dbExpanded ? (S.browsers || []).map(r => dbSectionHtml(r)).join('') : '')
      + '<p class="xes-note">选中后，这张画布新增的图片 / 视频节点会默认用它的模型；'
      + '出片跑在你电脑上的浏览器里，不占 ComfyUI 机器。账号没就绪时先展开「管理」登录。</p></div>';
  }

  /* 一条渠道行（两类共用一个渲染器：形状一样，只有副标题的「几个模型 / 几台机器」不同） */
  function channelRow(c, cc) {
    const why = whyOf(c, c.id);
    const total = Number(c.node_count) || 0;
    /* 探测过的渠道用真实在线数与健康详情；没探到（弹层刚开第一帧）才退回登记数。
       detail 是探测原文（如 x-gpu 的「实例可能正在启动中」→ HTTP 503），比
       「1 台可用」这种配置口径诚实得多。外部渠道不探活（没有机器可探）。 */
    const h = c.health || null;
    const probed = !!h && c.protocol !== 'external';
    const defaultTag = c.id === S.defId ? ' · 全局默认' : '';
    /* 外部 API 渠道没有机器，副标题说「几个模型」而不是「0 台可用」
       （2026-12-13 用户要求渠道里能选到外部 API）。 */
    const extra = c.protocol === 'external'
      ? ((c.models || []).length + ' 个模型 · 外部 API'
        + (why === 'nokey' ? ' · 没配密钥' : why === 'nomodel' ? ' · 没登记模型' : '')
        + defaultTag)
      : why === 'gone' ? '已停用'
      : why === 'offline' ? (total ? total + ' 台机器都不可用' : '没有可用机器')
      : probed
        ? (h.online
          ? (h.online_nodes + '/' + (h.nodes || liveOf(c).length) + ' 台在线'
            + (h.queue ? ' · 队列 ' + h.queue : h.idle ? ' · 闲置' : '')
            + defaultTag)
          : '不可用 · ' + (h.detail || '探测失败')
            + defaultTag)
      : liveOf(c).length + ' 台可用' + (c.stale ? ' · 有机器不可用' : '')
        + defaultTag;
    const dead = !!why || (probed && !h.online);
    return item(c.id, c.name, extra, c.id === cc, dead, !!why);
  }
  function chHtml() {
    const cc = canvasChannel();
    const r = resolve(null);
    let html = '<div class="xes-head"><b>执行源</b><button type="button" class="xes-x" data-x="close" title="关闭（Esc）">✕</button></div>'
      + '<p class="xes-lead">没单独指定渠道的节点，都按这里的设置发。</p>'
      + '<div class="xes-sec"><label>渠道</label>';
    if (!loaded()) {
      return html + (S.failed
        ? '<p class="xes-note warn">读不到渠道清单。<button type="button" class="xes-link" data-x="retry">重试</button></p>'
        : '<p class="xes-note">正在读取渠道清单…</p>') + '</div>';
    }
    const whyDef = whyOf(rowOf(S.defId), S.defId);
    /* 画布引用的渠道已不可用：跟随行顺带说明「点这里就是清除」 */
    const followSub = '全局默认：' + defaultName() + (whyDef ? deadSuffix(whyDef) : '')
      + (cc && r.dead ? ' · 点这里清除' : '');
    html += item('', '跟随', followSub, !cc);
    /* 渠道被删：列表里没有它，单独补一行让人能清掉 */
    if (cc && !rowOf(cc)) html += item('', cc + '（已不存在）', '点这里清除，回到跟随', true, true);
    const all = S.all || [];
    html += all.filter(c => c.protocol === 'comfyui').map(c => channelRow(c, cc)).join('');
    /* 跟随全局时机器由全局渠道定：想钉一台得先给画布选渠道，这里说清楚 */
    if (!cc && liveOf(rowOf(S.defId)).length >= 2) {
      html += '<p class="xes-note">跟随时机器按全局渠道自动分流；要「只用一台」，先给本画布选渠道。</p>';
    }
    html += '</div>';
    /* 外部 API 单独一段：它是「走到哪家厂商」，和「哪台机器」不是同一件事，
       混在渠道列里会被当成又一台 ComfyUI（2026-12-13 用户要求加这一类）。 */
    const ext = all.filter(c => c.protocol === 'external');
    if (ext.length) {
      html += '<div class="xes-sec"><label>外部 API</label>'
        + ext.map(c => channelRow(c, cc)).join('')
        + '<p class="xes-note">选中后，这张画布新增的图片 / 视频节点默认用它的模型出片；'
        + '任务走厂商接口，不占 ComfyUI 机器。没配密钥 / 没登记模型的行不能选。</p></div>';
    }
    return html + browsersHtml();
  }
  function machineLabel(m) {
    const c = Number(m.concurrency) || 0;
    return m.label + (c > 1 ? ' · 并发 ' + c : '');
  }
  function machineHtml() {
    const cc = canvasChannel();
    const r = resolve(null);
    if (!cc || r.dead) return '';
    const live = liveOf(r.row);
    const pin = canvasNode();
    if (live.length < 2 && !pin) return '';
    const one = !!pin;
    let html = '<div class="xes-sec"><label>渠道内机器</label><div class="xes-seg">'
      + '<button type="button" data-x="auto"' + (one ? '' : ' class="on"') + '>自动分流（并发）</button>'
      + '<button type="button" data-x="one"' + (one ? ' class="on"' : '') + '>只用一台（单发）</button></div>';
    if (one) {
      html += '<div class="xes-row"><select class="xes-select" data-x="machine" aria-label="只用一台">';
      if (!r.machine) html += '<option value="' + esc(pin) + '" selected disabled>原机器已离线（暂按自动分流）</option>';
      html += live.map(m => '<option value="' + esc(m.key) + '"' + (m.key === pin ? ' selected' : '') + '>'
        + esc(machineLabel(m)) + '</option>').join('') + '</select></div>';
    }
    html += '<p class="xes-note">' + (one
      ? (r.machine ? '本画布所有任务都发给这一台，多节点按顺序排队。'
        : '钉的机器不在渠道可用列表里，暂时回到自动分流；重新选一台即可钉住。')
      : '每条任务只派给当前最闲的一台，不会同一条任务群发。') + '</p></div>';
    return html;
  }
  function footHtml() {
    return '<div class="xes-foot"><p>节点参数条上的「⇄」可单独覆盖本画布设置。</p>'
      + '<button type="button" data-x="settings">渠道与机器…</button></div>';
  }
  function renderPop() {
    if (!pop || pop.hidden) return;
    pop.innerHTML = chHtml() + machineHtml() + footHtml();
  }
  function renderPopKeepScroll() {
    if (!isOpen()) return;
    const top = pop.scrollTop;
    renderPop();
    pop.scrollTop = top;
  }
  /* 轮询刷新：焦点还在弹层里（下拉 / 数字框）就不重建 DOM，别把用户正在操作的东西抽走 */
  function refreshPop() {
    if (!isOpen() || pop.contains(document.activeElement)) return;
    renderPopKeepScroll();
  }
  function position() {
    if (!chip || !pop) return;
    const r = chip.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.right = clamp(innerWidth - r.right, 8, Math.max(8, innerWidth - w - 8)) + 'px';
    pop.style.top = (r.bottom + 8 + h > innerHeight - 8 ? Math.max(8, r.top - h - 8) : r.bottom + 8) + 'px';
  }
  function open() {
    if (!pop || isOpen()) return;
    pop.hidden = false;
    renderPopKeepScroll();
    position();
    paintChip();
    load(true);
    loadProbed(true);          /* 打开即探真实在线状态（弹层可见才有这次开销） */
    if (S.dbExpanded) loadDb();
    clearInterval(timer);
    timer = setInterval(() => {
      if (!isOpen()) { clearInterval(timer); timer = 0; return; }
      load(true);
      /* 弹层开着时轮询也带探测：在线状态跟着变（探活有 5s 服务端缓存，不叠加） */
      if (Date.now() - (S.probedAt || 0) > 6000) loadProbed(true);
      else loadProbed(false);
    }, 2500);
  }
  function close() {
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    pop.innerHTML = '';
    paintChip();
    clearInterval(timer);
    timer = 0;
  }
  function toggle() { if (isOpen()) close(); else open(); }
  function openSettings() {
    try {
      if (window.__settingsModal && window.__settingsModal.open) window.__settingsModal.open('comfy');
    } catch (e) { /* 设置弹窗没加载：chip 本身照常可用 */ }
  }

  /* ============================ 交互 ============================ */
  function afterChange() { paintChip(); renderPop(); emitChange(); }
  function pickChannel(id) {
    const before = canvasChannel();
    if (!id) {
      setCfg('execChannel', '');
      setCfg('execNode', '');
      toast('执行源：跟随全局默认' + (defaultName() ? '（' + defaultName() + '）' : ''));
    } else {
      const row = rowOf(id);
      if (!row || whyOf(row, id)) return;
      setCfg('execChannel', id);
      /* 换渠道时原来钉的机器多半不在新渠道里：清掉，回到新渠道的自动分流 */
      if (before !== id) setCfg('execNode', '');
      toast('执行源：本画布走「' + row.name + '」');
    }
    afterChange();
  }
  function setMachine(key) {
    const live = liveOf(resolve(null).row);
    const m = key ? live.find(x => x.key === key) : null;
    if (key && !m) return;
    setCfg('execNode', key);
    toast(key ? '本画布只用一台：' + machineLabel(m) : '渠道内自动分流');
    afterChange();
  }
  function onPopClick(e) {
    const el = e.target.closest('[data-x],[data-xch]');
    if (!el) return;
    e.stopPropagation();
    if (el.hasAttribute('data-xch')) return pickChannel(el.dataset.xch || '');
    const act = el.dataset.x;
    if (act === 'close') return close();
    if (act === 'retry') return load(true).then(renderPopKeepScroll);
    if (act === 'auto') return setMachine('');
    if (act === 'one') {
      const live = liveOf(resolve(null).row);
      return live.length ? setMachine(live[0].key) : undefined;
    }
    if (act === 'settings') { close(); return openSettings(); }
    /* ---- 豆包内联管理：展开 / 账号动作，全部在弹层里完成 ---- */
    if (act === 'db-toggle') {
      S.dbExpanded = !S.dbExpanded;
      if (S.dbExpanded && S.dbAccounts === null) loadDb();
      return renderPopKeepScroll();
    }
    if (act === 'db-check') { dbCheck(); return; }
    if (act === 'db-add') { S.dbMsg = ''; S.dbErr = false; S.dbBusy = 'add'; return renderPopKeepScroll(); }
    if (act === 'db-add-cancel') { S.dbBusy = ''; S.dbMsg = ''; return renderPopKeepScroll(); }
    if (act === 'db-add-ok') {
      const input = pop.querySelector('#xesDbAddName');
      const name = input ? String(input.value || '').trim() : '';
      if (!name) { S.dbErr = true; S.dbMsg = '先给账号起个名字'; return renderPopKeepScroll(); }
      S.dbBusy = '';
      getJson('/api/doubao/accounts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }).then(() => {
        S.dbMsg = '已创建「' + name + '」：点「打开」登录豆包';
        S.dbErr = false;
        return loadDb();
      }).catch(e2 => {
        S.dbErr = true;
        S.dbMsg = '创建失败：' + (e2 && e2.message || e2);
        if (isOpen()) renderPopKeepScroll();
      });
      return;
    }
    if (act === 'db-open') {
      /* 打第一个账号的窗口（或全部）：登录 / 过验证码都在那个窗口里做 */
      const accounts = (S.dbAccounts && S.dbAccounts.accounts) || [];
      const first = accounts.find(a => !a.running) || accounts[0];
      if (!first) { S.dbErr = true; S.dbMsg = '还没有账号：先「添加账号」'; return renderPopKeepScroll(); }
      dbAction('/api/doubao/accounts/' + encodeURIComponent(first.id) + '/start',
        '正在打开窗口…（第一次要选浏览器，可能要十几秒）',
        res2 => '窗口已打开（' + (res2.name || first.name) + '）：在里面登录豆包，然后点「检查登录」');
      return;
    }
    if (act === 'db-start' || act === 'db-stop') {
      const id = el.dataset.id || '';
      dbAction('/api/doubao/accounts/' + encodeURIComponent(id)
        + (act === 'db-start' ? '/start' : '/stop'),
        act === 'db-start' ? '正在打开窗口…' : '正在关闭…',
        act === 'db-start'
          ? '窗口已打开：在里面登录豆包，然后点「检查登录」'
          : '已关闭');
      return;
    }
    if (act === 'db-clear') {
      dbAction('/api/doubao/quota/' + encodeURIComponent(el.dataset.id || '') + '/clear',
        '正在解除…', '已解除额度冷却，现在可以派任务给它');
      return;
    }
    return undefined;
  }
  /* 添加账号输入框：Enter 创建，Esc 取消（重绘会抽走 DOM，绑在 pop 上委托） */
  function onPopKeydown(e) {
    if (e.target && e.target.id === 'xesDbAddName' && S.dbBusy === 'add') {
      if (e.key === 'Enter') { e.preventDefault(); onPopClick({ target: e.target, stopPropagation() {} }); }
      if (e.key === 'Escape') { e.preventDefault(); S.dbBusy = ''; S.dbMsg = ''; renderPopKeepScroll(); }
    }
  }
  function onPopChange(e) {
    const sel = e.target.closest('[data-x="machine"]');
    if (sel) return setMachine(sel.value);
    return undefined;
  }
  function onChipClick(e) {
    e.stopPropagation();
    e.preventDefault();
    toggle();
  }
  function onDocDown(e) {
    if (!isOpen()) return;
    const t = e.target;
    if ((pop && pop.contains(t)) || (chip && chip.contains(t))) return;
    close();
    /* 点画布只是为了关弹层：别让这一下顺带清掉选中 / 起一次框选 */
    if (t && t.closest && t.closest('#board')) e.stopPropagation();
  }
  function onKey(e) {
    if (e.key !== 'Escape' || !isOpen()) return;
    close();
    e.stopPropagation();
    e.preventDefault();
  }

  /* ============================ 请求侧：补渠道与钉子 ============================ */
  const JSON_POSTS = new Set(['/api/canvas-comfy-tasks', '/api/gen/tasks', '/api/upload/ensure']);
  const FORM_POSTS = new Set(['/api/upload', '/api/ai/upload']);
  const nativeFetch = window.fetch;
  function pathOf(u) {
    let p = String(u || '');
    const q1 = p.indexOf('?');
    if (q1 >= 0) p = p.slice(0, q1);
    const q2 = p.indexOf('#');
    if (q2 >= 0) p = p.slice(0, q2);
    const m = p.match(/^(?:[a-z]+:\/\/[^/]+)?(\/.*)?$/i);
    return m ? (m[1] || '/') : p;
  }
  /* 请求里的渠道：body 已经指定就用它；否则按基线的 channelOf 算（节点具体渠道 →
     画布执行源 → any/空）。这一段以前自己重写了一遍「节点钉的 || 画布」，
     节点钉 any 时永远返回 any，画布选的渠道被绕过 —— 生成链和工具链必须同一口径。 */
  function channelIdOf(body) {
    const own = String((body && body.channel_id) || '').trim();
    if (own) return own;
    const nid = body && body.snapshot && body.snapshot.node_id;
    const h = H();
    let n = null;
    try { n = (nid && h && h.nodeById) ? h.nodeById(nid) : null; } catch (e) { n = null; }
    try {
      if (h && typeof h.channelOf === 'function') return String(h.channelOf(n) || '').trim();
    } catch (e) { /* 老页面没有这个导出：退回下面的旧口径 */ }
    return String((n && n.channelId) || '').trim() || canvasChannel();
  }
  function patchJson(body) {
    const cc = canvasChannel();
    const cid = channelIdOf(body);
    if (!cid) return null;
    body.channel_id = cid;
    const pin = cid === cc ? canvasNode() : '';
    if (pin && !String(body.channel_node || '').trim()) body.channel_node = pin;
    return body;
  }
  function wrapFetch(input, init) {
    let out = init;
    try {
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method === 'POST' && init) {
        const p = pathOf(typeof input === 'string' ? input : (input && input.url) || '');
        if (JSON_POSTS.has(p) && typeof init.body === 'string') {
          const body = JSON.parse(init.body);
          if (body && typeof body === 'object' && !Array.isArray(body) && patchJson(body)) {
            out = Object.assign({}, init, { body: JSON.stringify(body) });
          }
        } else if (FORM_POSTS.has(p) && canvasChannel() && typeof FormData !== 'undefined'
                   && init.body instanceof FormData && !init.body.get('channel_id')) {
          const fd = new FormData(init.body);
          fd.append('channel_id', canvasChannel());
          const pin = canvasNode();
          if (pin) fd.append('channel_node', pin);
          out = Object.assign({}, init, { body: fd });
        }
      }
    } catch (e) { /* 改不动就原样发：后端按「没带渠道」走全局，不会更糟 */ }
    return nativeFetch.call(this, input, out);
  }

  /* ============================ DOM 装配 ============================ */
  function injectCss() {
    if (typeof document.querySelector !== 'function' || document.querySelector('link[data-xes-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.setAttribute('data-xes-css', '1');
    link.href = '/static/css/canvas-exec-source.css?v=' + (window.__ASSET_V__ || '');
    (document.head || document.documentElement).appendChild(link);
  }
  function ensureDom() {
    if (typeof document.querySelector !== 'function') return false;
    /* 挂顶栏中列（2026-12-13 用户：「渠道切换，这个放到排版模板那里，要显示当前默认的
       渠道，这样方便查看」）：右列是「保存 / 缩放 / 设置」这类操作位，且顶栏默认纯图标
       （canvas-topbar-hub.css 把 .h3-chip > span 全藏了），渠道名在那里等于看不见。
       中列和「排版模板 / 适配视图」并排 —— 这张画布走哪条渠道，和怎么排版一样是整张
       画布的取舍；文案由 canvas-exec-source.css 按更高权重放回来（和排版模板同档）。 */
    const center = document.querySelector('.h3-top-center');
    if (!center) return false;
    if (!chip) {
      chip = document.createElement('button');
      chip.type = 'button';
      chip.id = 'execSrcBtn';
      chip.className = 'h3-chip xes-chip';
      chip.innerHTML = ICON + '<span class="xes-chip-txt">执行源</span>';
      chip.addEventListener('click', onChipClick);
      /* 排在「更多」菜单之前（没有它就直接末尾）：排版两个动作仍挨在一起，
         渠道是它自己一件事，别插到「排版模板 / 适配视图」中间把这一对拆开。 */
      const more = q(center, '.h3-more');
      if (more && more.parentNode === center) center.insertBefore(chip, more);
      else center.appendChild(chip);
    }
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'xesPop';
      pop.className = 'xes-pop';
      pop.hidden = true;
      pop.addEventListener('pointerdown', e => e.stopPropagation());
      pop.addEventListener('click', onPopClick);
      pop.addEventListener('change', onPopChange);
      pop.addEventListener('keydown', e => { e.stopPropagation(); onPopKeydown(e); });
      (document.body || document.documentElement).appendChild(pop);
    }
    paintChip();
    return true;
  }
  function bootDom() {
    try {
      injectCss();
      document.addEventListener('mousedown', onDocDown, true);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('resize', () => { if (isOpen()) position(); });
      load();
      setInterval(function () { if (!document.hidden) load(); }, FRESH_MS);
      /* 顶栏极少数情况下由别的补丁晚建：3 秒内重试 */
      let n = 0;
      const t = setInterval(() => { n += 1; if (ensureDom() || n > 30) clearInterval(t); }, 100);
    } catch (e) { /* 顶栏没建出来也不许拖垮画布 */ }
  }

  window.__execSrc = {
    load, rows: () => S.rows || [], all: () => S.all || [],
    loaded, loading: () => S.loading, failed: () => S.failed, defaultName,
    resolve, defaultModelFor, deadSuffix, canvasChannel, canvasNode, setCfg,
    open, close, toggle, isOpen, paintChip, renderPop, state: S
  };
  window.fetch = wrapFetch;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootDom, { once: true });
  else bootDom();
})();