/* hardcode-audit: ui-form —— TABS 是分类导航（与 app-nav.js 的导航项同一性质），
   属于界面形态而不是业务模型清单；文件里出现的 `127.0.0.1` 只在说明文案里，
   真正的地址由后端 /api/mcp/config 下发，前端不另存一份。 */
/* 设置 · 全局弹窗（AGENTS 9.3）
 *
 * 为什么从「一页」改成「一层」：设置是一堆互不相干的东西（开关、外观、接入、
 * 插件、互通），做成整页时用户点进去-改一项-再返回，来回三次就不知道自己
 * 从哪来的。收进弹窗之后，脚下那页画布不动，改完关掉就回到原位。
 *
 * 三条规矩：
 *   1. **一份实现**。五个接入分类用 iframe 载入原页面（?embed=1 里 app-nav 已把
 *      侧栏隐藏），功能一字不改；设置这边只负责「摆入口 + 报状态」，不在两处
 *      各长一半表单。所以这里没有第二套「新建连接」。
 *   2. **MCP 是一个开关，不是一张登记表**。打开 = 本项目变成 MCP 服务器，外面的
 *      AI 连 `/api/mcp` 操作画布；关掉端点直接 404。这里只有滑块 + 两个勾选项。
 *   3. **令牌默认遮蔽**。显示 `mcp-••••` + 末四位，配置片段里也是掩码；
 *      点「显示/复制」才 POST /api/mcp/reveal 一次性取明文（后端只对
 *      回环请求给）。换令牌立刻生效，旧令牌当场失效。
 *
 * 挂载：任意页面引一行 <script src="/static/js/settings-modal.js">，它会自己往
 * 有 .topbar 的页面顶栏插一个设置按钮，并接管侧栏「设置」项（app-nav.js 的
 * data-settings-open）。画布页没有 .topbar，也不再在侧栏放设置项：那边由
 * canvas-topbar-tools.js 挂顶栏右列的齿轮「设置」，调 __settingsModal.open()。
 * 快捷键 Ctrl/Cmd + , 与 Esc 全站可用。
 */
(function () {
  'use strict';

  if (window.__settingsModal) return;

  var CSS_HREF = '/static/css/settings.css?v=' + (window.__ASSET_V__ || '');
  /* iframe 里的页面（?embed=1）不再套一层设置：那层在外头，里头上设置只会叠罗汉 */
  var IN_FRAME = /[?&]embed=1(?:&|$)/.test(location.search) && window.self !== window.top;

  var CFG = '/api/mcp/config';

  var ICON = {
    slider: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/>',
    palette: '<path d="M12 3a9 9 0 100 18h1.4a2.2 2.2 0 001.6-3.8c-.5-.5-.1-1.5.6-1.5H18a3 3 0 003-3A8.8 8.8 0 0012 3z"/><circle cx="7.6" cy="11.6" r="1"/><circle cx="10.6" cy="7.9" r="1"/><circle cx="15.2" cy="8.6" r="1"/>',
    box: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
    swap: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
    comfy: '<rect x="3" y="3" width="18" height="18" rx="4"/><rect x="8" y="8" width="8" height="8" rx="1"/><path d="M12 3v5M12 16v5M3 12h5M16 12h5"/>',
    /* 云端 GPU：一朵云。租的是远端机器，不是本机那块芯片，别和 comfy 图标混。 */
    cloud: '<path d="M17.5 19a4.5 4.5 0 10-.4-9A6 6 0 006 12a3.5 3.5 0 00.5 7z"/>',
    /* 本机浏览器（豆包账号在这一栏管）：浏览器窗口 + 里面一个人。别用「聊天气泡」
       ——这里管的是账号（哪个窗口登没登录），不是对话。 */
    browser: '<rect x="3" y="4" width="18" height="16" rx="2.6"/><path d="M3 8.6h18"/>'
      + '<circle cx="6.1" cy="6.3" r=".85"/><circle cx="8.6" cy="6.3" r=".85"/>'
      + '<circle cx="12" cy="13.4" r="2"/><path d="M8.5 18.6a3.7 3.7 0 017 0"/>',
    flow: '<circle cx="6" cy="6" r="2.4"/><circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="12" r="2.4"/><path d="M8.2 7.2l7.6 3.6M8.2 16.8l7.6-3.6"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.6v.01"/>',
    /* 技能包：一本翻开的册子。它是「一整套规则库」，不是单个开关。 */
    book: '<path d="M4 5.5A2.5 2.5 0 016.5 3H20v15H6.5A2.5 2.5 0 004 20.5z"/>'
      + '<path d="M4 20.5A2.5 2.5 0 016.5 18H20v3H6.5A2.5 2.5 0 014 20.5z"/><path d="M9 7.5h6"/>',
    plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0V8zM12 17v4"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>'
  };

  /* 分类就是这几个，顺序按「越常用越靠上」，并按三段收拢：
     应用（外观 / 常规）→ 接入与扩展（ComfyUI / 模型接入 / 工作流互通）→ 其它（关于）。
     2026-11-17 外观提到第一位并作为默认打开的那栏：常规里只有 MCP 一个低频开关，
     不该占着「打开设置第一眼」的位置。MCP 本身没动，仍在常规里。
     七条平铺时用户要一条条读完才知道哪几条说的是同一件事，分段之后扫三个小标题就够。
     接入页各自带自己的页面，收在这里以后侧栏就不用再排四五条。
     4.25 新增 ComfyUI：一页汇总地址 / 工作流 / 显存，同样是 iframe，不写第二套表单。
     4.31 执行端并进来：那一栏原来单列，点开是第二个「执行端」整页，与本页的地址摘要
     说同一件事却分两处改。现在执行端由 exec-pool.js 就地挂在 ComfyUI 页里，
     分类表里不再有「执行端」，它的人头数挂到 ComfyUI 这一栏的徽标上。
     4.36 插件撤掉：渠道插件是后台能力，本机 ComfyUI 已经内置且 ComfyUI 那一栏就是
     它的配置入口，再单列一栏只是让人以为「插件要自己配」。页面 /plugins 仍在（ZIP 导入、
     启停、检查连接），入口收进 ComfyUI 页「高级」里的一个链接——平时看不见，要用点得到。 */
  var GROUPS = [
    { id: 'app', label: '应用' },
    { id: 'link', label: '接入与扩展' },
    { id: 'other', label: '其它' }
  ];
  var TABS = [
    { id: 'appearance', label: '外观', icon: 'palette', group: 'app' },
    { id: 'general', label: '常规', icon: 'slider', group: 'app' },
    /* 2026-11-29 用户：「这种界面是联动的配置，比如放大，关联工作流或 AI 应用，
       需要有地方配置，要不然用户也懵，同时用户可以换为自己的」——画布右键里的
       「放大图片…」「局部重绘…」「视频高清…」背后调哪条工作流，原本写死在前端代码里，
       用户既看不见也换不了。收成一栏：一条入口一行，下拉就换，恢复默认一键回出厂。 */
    { id: 'tools', label: '画布工具', icon: 'swap', group: 'app' },
    /* 2026-11-29 用户口径「配置里的 ComfyUI 和工作流互通合并」：这两栏本来
       说的是同一件事的两半——「连的是哪台机器」和「这台机器上的图怎么进出」。
       分成两个入口时，用户要知道自己去哪儿找，还得先分清这两件事。
       现在一栏两个子页（subs），左栏少一条，进来默认执行端，要导图/调参切
       「工作流互通」，都在同一个 ComfyUI 里，不用再猜是哪个入口。 */
    /* 2026-12-01 改名：这栏本来叫「ComfyUI」。豆包接进来以后，它就同时装了
       ComfyUI 节点（算什么）和外部 API 渠道（借谁算），再叫 ComfyUI 就成了
       把豆包也框进 ComfyUI 里——用户点进来找豆包，找到的是另一套东西。
       豆包不在这栏：它跑在用户自己的浏览器里，账号在下面那栏单独管。
       id 仍是 comfy —— 深链 /settings?tab=comfy 与画布里的 open('comfy') 不改。 */
    /* 2026-12-09 与画布执行厂商三档对齐（用户截图口径「配置最好和这个对应，
       一类的放在一起」）：画布参数条第一层是 ComfyUI / 外部 API / 本机浏览器，
       设置左栏就挂同样名字的三栏、彼此相邻——用户在画布看到哪一档，
       进设置就能找到同名的那一栏。内部仍是 ComfyUI 的两半（执行端 + 互通）。 */
    /* 2026-12-12 用户口径：「远端 GPU 涉及到外部交互，可以单独搞一个设置页，不要都搞在一起」。
       所以 ComfyUI 一栏拆成三段：执行端（本机 / 地址 / 自建，含扫描与启停）、
       云端 GPU（租卡、令牌、镜像、计费、开关机）、工作流互通。
       云端不再是执行端页里的一块，租 GPU 的人点这一段，只管自己的机器的人看不到它。
       2026-12-12 晚：云端 GPU 整套封存到私有仓库 archive/cloud-gpu-20261212，
       设置只留「执行端 / 工作流互通」两段，恢复方式见该分支的提交说明。 */
    /* 2026-12-24 用户口径：仙宫云操作单独搞个页面。ComfyUI 只管端点/
       执行端/互通；抢卡策略、GPU、预算、定时销毁、通知全在下面
       「仙宫云」一栏（整页 /xiangongyun iframe 载入，一份实现）。
       云端实例抢到后仍自动进 ComfyUI 端点列表，两边不重复表单。 */
    { id: 'comfy', label: 'ComfyUI', icon: 'comfy', count: 'navComfy', group: 'link',
      subs: [
        { id: 'server', label: '执行端', page: '/comfy-simple' },
        { id: 'interop', label: '工作流互通', page: '/workflow-exchange' }
      ] },
    { id: 'xiangongyun', label: '仙宫云', icon: 'cloud', page: '/xiangongyun', group: 'link' },
    { id: 'lightcc', label: 'LightCC', icon: 'cloud', page: '/lightcc', group: 'link' },
    { id: 'models', label: '外部 API', icon: 'box', page: '/model-providers', count: 'navProviders', group: 'link' },
    /* 扩展分栏（如本机浏览器渠道）由 /api/extensions/ui 动态插入到此位置之后，
       不在此硬编码任何具体扩展。 */
    /* 仙宫云已单列在 ComfyUI 之后（2026-12-24），深链 ?tab=xiangongyun 直达。 */
    /* 2026-11-28 用户口径「助手配置放到配置 UI 里」：这一栏从「iframe 载 /pipelines」
       改成弹窗内直接管理助手（新建 / 编辑 / 删除 / 测连接）。/pipelines 那页（步骤、
       技能、厂商）仍在，入口收在本栏底部一个链接里——两件事别混成一件。 */
    { id: 'pipelines', label: 'AI 助手', icon: 'flow', group: 'link' },
    /* 技能包（AGENTS 27）：运行数据里的规则库。装 / 覆盖 / 卸载在这一屏，
       源目录只给下拉 —— 路径由后端枚举，不让用户手打本机路径。 */
    { id: 'skills', label: '技能包', icon: 'book', group: 'link' },
    { id: 'extensions', label: '扩展', icon: 'plug', count: 'navExts', group: 'link' },
    { id: 'about', label: '关于', icon: 'info', group: 'other' }
  ];

  /* 默认落在外观：打开设置第一眼是选主题（高频），MCP 留在常规那一栏（低频）。
     深链 /settings?tab=xxx 与侧栏 data-settings-tab 仍可覆盖它。 */
  /* 旧栏 id 别名：合并/改名后旧入口（深链、画布 chip、postMessage）跳到
     合并区对应锚点，而不是落到兜底栏。anchor 传给 iframe 页内滚动。 */
  var TAB_ALIASES = {};
  var state = { tab: 'appearance', anchor: '', mcp: null, tokenShown: false, plain: '', frames: {},
                /* 一栏多子页时记住每栏停在哪一段（键是栏 id，值是子页 id）；
                   不落盘：重新打开设置回到该栏的默认段，不做半年前的记忆。 */
                sub: {},
                status: null, lastFocus: null, built: false,
                auth: null, net: null,
                agents: null, agDraft: null,
                /* 画布工具联动：槽位清单 + 是否已挂过事件（重渲染不该重复挂） */
                toolLinks: [], tlWired: false,
                /* 渠道清单（/api/exec-channels）与每条工具的体检结论：只活在内存里 */
                tlChannels: null, tlHealth: {},
                /* 「拉取模型」拉回来的清单：只活在内存里，保存助手时不带它 */
                agCatalog: [], agShowAll: false,
                /* 厂商卡：/api/agents/vendors 下发的整份清单（一家一条，含它支持的
                   全部接法与计费口径）。前端不存厂商 id / 地址 / 域名。 */
                agVendors: [], agVendorError: '',
                /* 网页版账号：null = 还没拉过。和画布面板共用 /api/webchat，
                   前端不存站点或选择器（那些在服务端的站点表里）。 */
                agWc: null,
                /* 技能包：已装清单 + 源目录候选 + 源根路径（都问后端，前端不存路径） */
                packs: null, packSources: [], packRoot: '' };

  function svg(body) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" '
      + 'stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
  }
  function esc(v) { return window.TingyinDOM.esc(v); }
  function $(id) { return document.getElementById(id); }

  /* 轻提示只有一份实现（lib/dom.js 队列叠加，层级压过本弹窗），一行转发 */
  function toast(msg, bad) { return window.TingyinDOM.toast(msg, bad); }

  async function api(path, method, body, opts) { return window.TingyinAPI.json(path, method, body, opts); }

  /* ------------------------------------------------------------ 表单草稿
   * 切 tab / 关弹窗不许洗掉未保存输入（实测：端口改到 3999 切栏回来
   * 变回 3200——showTab('general') 每次 loadNet/loadAuth 重画表单）。
   * 口径选「保留草稿」而不是「离开确认」：不打断操作，回来还在，
   * 左栏对应分类挂一个未保存圆点提醒。只盯主路径两组表单：
   * 常规（监听 + 鉴权，保存按钮提交的那种；MCP 开关是即时生效不算）
   * 与 AI 助手编辑表单（值本就在 DOM 里，徽标提醒即可）。
   * iframe 分类（模型接入等）切走只是隐藏不销毁，草稿天然保留。 */
  var DIRTY_FIELDS = {
    general: ['netHost', 'netHostCustom', 'netPort', 'authSwitch', 'authUser', 'authPass'],
    pipelines: ['smAgName', 'smAgBase', 'smAgKey', 'smAgModels', 'smAgCliModel',
      'smAgCliExec', 'smAgCliArgs', 'smAgTemp', 'smAgMaxTokens',
      'smAgRead', 'smAgWrite', 'smAgDelete', 'smAgEnabled', 'smAgWcReuse']
  };
  var dirtyDraft = {};   // 字段 id -> { value } 或 { checked }
  var escArmedAt = 0;    // 有脏草稿时第一次 Esc 只提示，3 秒内再按才关

  function dirtyTabOf(id) {
    for (var tab in DIRTY_FIELDS) {
      if (DIRTY_FIELDS[tab].indexOf(id) >= 0) return tab;
    }
    return '';
  }

  function paintDirty() {
    Object.keys(DIRTY_FIELDS).forEach(function (tab) {
      var has = DIRTY_FIELDS[tab].some(function (id) { return id in dirtyDraft; });
      var btn = document.querySelector('[data-sm-tab="' + tab + '"]');
      if (!btn) return;
      btn.classList.toggle('has-dirty', has);
      var label = (TABS.filter(function (t) { return t.id === tab; })[0] || {}).label || tab;
      btn.setAttribute('aria-label', has ? label + '（有未保存改动）' : label);
      btn.title = has ? '有未保存改动，回来还在' : '';
    });
  }

  function noteDirty(el) {
    if (!el || !dirtyTabOf(el.id)) return;
    dirtyDraft[el.id] = el.type === 'checkbox' ? { checked: !!el.checked } : { value: el.value };
    paintDirty();
  }

  function clearDirty(tab) {
    (DIRTY_FIELDS[tab] || []).forEach(function (id) { delete dirtyDraft[id]; });
    paintDirty();
  }

  /* 常规栏里监听与鉴权是两张表单、两个保存键：存一张只清它自己的草稿 */
  function clearDirtyFields(ids) {
    ids.forEach(function (id) { delete dirtyDraft[id]; });
    paintDirty();
  }

  /* 重画表单后把草稿盖回去：renderNet/renderAuth 末尾调用。
     只盖用户动过的字段，没动过的继续跟服务端值走。 */
  function restoreDirty() {
    var restored = false;
    Object.keys(dirtyDraft).forEach(function (id) {
      var el = $(id);
      if (!el) return;
      if ('checked' in dirtyDraft[id]) el.checked = dirtyDraft[id].checked;
      else if (el.value !== dirtyDraft[id].value) el.value = dirtyDraft[id].value;
      restored = true;
    });
    if (!restored) return;
    var customRow = $('netCustomRow');
    if (customRow && $('netHost')) customRow.hidden = $('netHost').value !== '__custom';
    var hint = $('netHint');
    if (hint && DIRTY_FIELDS.general.some(function (id) { return id in dirtyDraft; })) {
      hint.className = 'mcp-check';
      hint.textContent = '有未保存改动（切栏回来还在），点对应「保存」才生效。';
    }
    paintDirty();
  }

  function copyText(text) {
    if (!text) return Promise.reject(new Error('没有可复制的内容'));
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    // 127.0.0.1 在老浏览器里不算安全上下文：退回执行命令
    var box = document.createElement('textarea');
    box.value = text;
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(box);
    return ok ? Promise.resolve() : Promise.reject(new Error('浏览器不允许复制，请手动选中'));
  }

  /* ------------------------------------------------------------ 弹窗骨架 */

  function injectCss() {
    if (document.querySelector('link[data-sm-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-sm-css', '1');
    document.head.appendChild(link);
  }

  /* 画布页（h3.html）没有引 shell.css，`--card` 这类变量名在那边不存在，
     sm-bare 兜底块（settings.css）里有全套自带默认值的变量。以前按「--card 是否
     为空」猜有没有外壳：外观设置过一次后，canvas-themes.css 会在画布页把 --card
     映射出来（映射块不带 --st-overlay / --st-shadow 这批结构量），弹窗就误判成
     有外壳——遮罩和阴影全丢，整个叠在画布上。改看 shell.css 这张表在不在，
     与主题无关，怎么都不会猜错。 */
  function bareHost() {
    try {
      return !document.querySelector('link[href*="shell.css"]');
    } catch (e) {
      return false;
    }
  }

  /* 「常规」= 服务监听 + MCP 服务 + 访问鉴权。
     监听是整站的地址，排最前面；它与另外两块不同：**改完要重启才生效**
     （socket 在启动时就绑定了），所以这里是「表单 + 保存 + 重启」，
     不是开关。MCP 与鉴权都是「只有开不开一个决定」，用开关 + 说明牌。 */
  function generalHtml() {
    return ''
      + '<div class="sm-tab" data-tab="general">'
      + '<div class="sm-sec"><h3>本机独立推理</h3>'
      + '<p>用本机显卡生成图片、视频或高清放大。引擎按需下载，模型单独准备。原有工作流保持可用。</p>'
      + '<div class="mcp-panel"><div class="mcp-hero"><div>'
      + '<b id="nativeState">检测中…</b><p class="mcp-sub" id="nativeGpu"></p>'
      + '</div></div><div class="mcp-rows"><div class="mcp-row">'
      + '<label for="nativeOn">启用独立推理</label><input type="checkbox" id="nativeOn" disabled></div>'
      + '<div class="mcp-row"><label for="nativeDirs">模型目录</label><div class="mcp-copy">'
      + '<textarea class="auth-input" rows="3" id="nativeDirs" disabled placeholder="包含 diffusion_models 的目录，每行一个。留空复用已配置目录"></textarea></div></div></div>'
      + '<p id="nativeInfo" class="mcp-sub" role="status"></p>'
      + '<div class="mcp-foot-row"><button type="button" id="nativeInstall" class="btn" hidden>安装引擎</button>'
      + '<button type="button" class="btn primary" disabled id="nativeSave">保存并检测</button>'
      + '<a href="https://github.com/sfumato-ai/tela/blob/v0.5.23/LICENSE" target="_blank" rel="noopener noreferrer">查看引擎许可</a>'
      + '</div></div></div>'
      + '  <div class="sm-sec">'
      + '    <h3>远程独立推理</h3>'
      + '<p>填写已启用访问鉴权的同版服务地址。选择远程模型时，提示词和所用素材会发送并保留在该服务器。</p>'
      + '<div class="mcp-row"><label for="nativeBase">服务地址</label><input class="auth-input" type="url" id="nativeBase" placeholder="https://…" autocomplete="off"></div>'
      + '<div class="mcp-row"><label for="nativeKey">API Key</label><input class="auth-input" id="nativeKey" type="password" autocomplete="new-password" placeholder="同地址留空可复用"></div>'
      + '<p class="mcp-sub" id="nativeRemoteInfo" role="status"></p>'
      + '<div class="mcp-foot-row"><button type="button" class="btn" id="nativeDisconnect" disabled>断开</button>'
      + '<button type="button" class="btn primary" id="nativeConnect" disabled>检测并保存</button></div>'
      + '<details><summary>内置工作流适配情况</summary><div id="nativeRoutes"></div></details></div>'
      + '  <div class="sm-sec">'
      + '    <h3>服务监听</h3>'
      + '    <p>这一套在哪个地址、哪个端口上提供服务。改完点保存，<b>重启后生效</b>——'
      + '       监听地址在启动那一刻就绑定了，运行中换不掉。改成「所有网卡」之前，'
      + '       先打开下面的访问鉴权。</p>'
      + '    <div class="mcp-panel" id="netPanel">'
      + '      <div class="mcp-hero">'
      + '        <div>'
      + '          <div class="mcp-state"><span class="mcp-dot"></span>'
      + '            <b id="netState">127.0.0.1:3200</b>'
      + '            <span class="mcp-badge" id="netBadge">仅本机</span>'
      + '            <span class="mcp-badge write" id="netPending" hidden>待重启</span></div>'
      + '          <p class="mcp-sub" id="netSub">读取中…</p>'
      + '        </div>'
      + '      </div>'
      + '      <div class="mcp-rows">'
      + '        <div class="mcp-row"><label>监听地址</label>'
      + '          <div class="mcp-copy"><select class="auth-input" id="netHost">'
      + '            <option value="127.0.0.1">仅本机（127.0.0.1）</option>'
      + '            <option value="0.0.0.0">所有网卡（0.0.0.0，局域网可访问）</option>'
      + '            <option value="__custom">自定义 IP…</option>'
      + '          </select></div></div>'
      + '        <div class="mcp-row" id="netCustomRow" hidden><label>自定义地址</label>'
      + '          <div class="mcp-copy"><input class="auth-input" id="netHostCustom"'
      + '            type="text" spellcheck="false" placeholder="比如 192.168.1.10"></div></div>'
      + '        <div class="mcp-row"><label>端口</label>'
      + '          <div class="mcp-copy"><input class="auth-input" id="netPort" type="number"'
      + '            min="1" max="65535" step="1" inputmode="numeric"></div></div>'
      + '      </div>'
      + '      <div class="mcp-foot-row">'
      + '        <button class="btn primary" type="button" id="netSave">保存</button>'
      + '        <button class="btn ghost" type="button" id="netRestart" hidden>立即重启</button>'
      + '        <span class="mcp-check" id="netHint"></span>'
      + '      </div>'
      + '      <p class="sm-hint" id="netFoot"></p>'
      + '    </div>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>MCP 服务</h3>'
      + '    <p>打开后，本项目就是一台 MCP 服务器：外面的 AI（Claude Desktop、Cursor、'
      + '       其它 agent）连上这个地址，就能读画布、加节点、改提示词、连线、提交生成。'
      + '       默认可写，令牌必填。AI 助手里改画布会先问你确认范围；改开关不用重启。</p>'
      + '    <div class="mcp-panel" id="mcpPanel">'
      + '      <div class="mcp-hero">'
      + '        <div>'
      + '          <div class="mcp-state"><span class="mcp-dot"></span><b id="mcpState">已关闭</b>'
      + '            <span class="mcp-badge write" id="mcpMode">可写</span></div>'
      + '          <p class="mcp-sub" id="mcpSub">关闭时端点回 404，外面连不上。打开即生效。</p>'
      + '        </div>'
      + '        <label class="st-switch" title="打开后外面的 AI 才能连进来">'
      + '          <input type="checkbox" id="mcpSwitch"><span class="st-switch-track"><i></i></span>'
      + '        </label>'
      + '      </div>'
      + '      <div class="mcp-rows">'
      + '        <div class="mcp-row"><label>连接地址</label>'
      + '          <div class="mcp-copy"><code id="mcpUrl">读取中…</code>'
      + '            <button class="btn ghost" type="button" data-copy="mcpUrl">复制</button></div></div>'
      + '        <div class="mcp-row"><label>访问令牌</label>'
      + '          <div class="mcp-copy"><code id="mcpToken">—</code>'
      + '            <button class="btn ghost" type="button" id="mcpTokenToggle">显示</button>'
      + '            <button class="btn ghost" type="button" data-copy="mcpToken">复制</button>'
      + '            <button class="btn ghost" type="button" id="mcpRotate" title="换一个令牌，旧的立刻失效">换一个</button>'
      + '          </div></div>'
      + '      </div>'
      + '      <div class="mcp-opts">'
      + '        <label class="mcp-opt"><input type="checkbox" id="mcpReadOnly">'
      + '          <div><b>只读模式</b><span>只放开查询类工具；加节点、改提示词、连线、提交生成'
      + '            连清单里都不出现</span></div></label>'
      + '        <label class="mcp-opt"><input type="checkbox" id="mcpLan">'
      + '          <div><b>允许局域网访问</b><span>关着时只有本机 <code>127.0.0.1</code> 能连；'
      + '            打开后同网段可连，令牌照样要</span></div></label>'
      + '      </div>'
      + '      <div class="mcp-tools">'
      + '        <div class="mcp-tools-head"><b>开放的工具</b><span id="mcpToolCount">—</span></div>'
      + '        <div class="mcp-tool-list" id="mcpToolList"></div>'
      + '      </div>'
      + '      <div class="mcp-snippet">'
      + '        <div class="mcp-snippet-head"><b>客户端配置</b>'
      + '          <span>粘到 Claude Desktop 的 <code>claude_desktop_config.json</code> 或 '
      + '            Cursor 的 MCP 设置里，重启客户端即生效</span>'
      + '          <button class="btn ghost" type="button" id="mcpCopySnippet">复制</button></div>'
      + '        <pre id="mcpSnippet">读取中…</pre>'
      + '      </div>'
      + '      <div class="mcp-foot-row">'
      + '        <button class="btn primary" type="button" id="mcpSelfCheck">自检</button>'
      + '        <span class="mcp-check" id="mcpCheck">自检只做握手 + 拉工具清单，不调工具、不会产生生成任务。</span>'
      + '      </div>'
      + '      <p class="sm-hint" id="mcpLast"></p>'
      + '    </div>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>访问鉴权</h3>'
      + '    <p>默认关闭，只有本机能打开这一套。打开后浏览器会要用户名和密码，'
      + '       页面、图片、iframe 嵌入页一起受保护（<code>/api/mcp</code> 除外，'
      + '       那里仍用 MCP 自己的令牌）。改完点保存，立即生效。</p>'
      + '    <div class="mcp-panel" id="authPanel">'
      + '      <div class="mcp-hero">'
      + '        <div>'
      + '          <div class="mcp-state"><span class="mcp-dot"></span><b id="authState">已关闭</b>'
      + '            <span class="mcp-badge" id="authBadge">不需要密码</span></div>'
      + '          <p class="mcp-sub" id="authSub">关闭时打开这一页不需要任何凭据。</p>'
      + '        </div>'
      + '        <label class="st-switch" title="打开后访问需要用户名和密码">'
      + '          <input type="checkbox" id="authSwitch"><span class="st-switch-track"><i></i></span>'
      + '        </label>'
      + '      </div>'
      + '      <div class="mcp-rows">'
      + '        <div class="mcp-row"><label>用户名</label>'
      + '          <div class="mcp-copy"><input class="auth-input" id="authUser" type="text"'
      + '            autocomplete="username" spellcheck="false" placeholder="比如 admin"></div></div>'
      + '        <div class="mcp-row"><label>密码</label>'
      + '          <div class="mcp-copy"><input class="auth-input" id="authPass" type="password"'
      + '            autocomplete="new-password" placeholder="留空表示不修改"></div></div>'
      + '      </div>'
      + '      <div class="mcp-foot-row">'
      + '        <button class="btn primary" type="button" id="authSave">保存</button>'
      + '        <span class="mcp-check" id="authHint">密码只存派生值，不存明文。</span>'
      + '      </div>'
      + '      <p class="sm-hint" id="authFoot"></p>'
      + '    </div>'
      /* 风险提醒常驻，不做成弹一次就被点掉的确认框：它说的四件事
         （明文传输、账号即权限、与局域网开关是两道闸、端口不归软件管）
         在打开鉴权之后依然成立，属于「用的时候要记得」而不是「开的时候点一下」。 */
      + '    <div class="auth-risk" id="authRisk">'
      + '      <h4><span class="auth-risk-dot"></span>开启前的风险提醒</h4>'
      + '      <ul>'
      + '        <li><b>它只拦「不知道密码的人」。</b>用户名和密码是明文随请求发出去的，'
      + '          HTTP 下同网段抓包能看到凭据和页面内容。要防这一层，得在前面套 HTTPS '
      + '          反向代理——本软件不做加密。</li>'
      + '        <li><b>能登录就等于能用你的一切。</b>画布、素材、生成记录、已配置的模型'
      + '          凭据都在同一个数据目录里；账号给出去，别人看到的是这些，'
      + '          也能消耗你的模型额度。</li>'
      + '        <li><b>和「允许局域网访问」是两道闸。</b>上面 MCP 面板那个开关放行网络，'
      + '          这里要求密码；只开其中一个，都挡不住同网段的人。</li>'
      + '        <li><b>端口、防火墙、路由器映射不归本软件管。</b>把 3200 暴露到公网之前，'
      + '          先确认这三层，再打开鉴权。</li>'
      + '      </ul>'
      + '      <span class="auth-risk-note">继续开启或使用，即表示你已知悉上述风险，'
      + '        并同意自行承担对外暴露带来的后果；完整条款见「关于 → 风险提醒与免责条款」。</span>'
      + '    </div>'
      + '  </div>'
      + '</div>';
  }

  function appearanceHtml() {
    return ''
      + '<div class="sm-tab" data-tab="appearance" hidden>'
      + '<div id="smBannerHost" hidden></div><div id="smAppearanceBody">'
      + '  <div class="sm-sec">'
      + '    <h3>全站主题</h3>'
      + '    <p>一个页面上切换，画布与其它页面一起生效。主题只改色板与连线基调，'
      + '       不动任何数据。</p>'
      + '    <div class="sm-themes" id="smThemes"></div>'
      + '    <p class="sm-hint" id="smThemeHint"></p>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>首页横幅</h3>'
      + '    <button class="btn" type="button" data-sm-banner>配置首页横幅</button>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>背景图</h3>'
      + '    <p>给画布和其余页面挂一张自己的图。它和主题互不影响：换主题不动图，换图不改主题；'
      + '       图会盖住主题自带的天幕，上面自动压一层随主题深浅变化的罩子，正文仍然看得清。</p>'
      + '    <div class="sm-wall">'
      + '      <button type="button" class="btn" data-wall-pick="1">选择图片…</button>'
      + '      <button type="button" class="btn ghost" data-wall-clear="1">清除</button>'
      + '      <span class="sm-hint" id="smWallState">当前：主题自带天幕</span>'
      + '    </div>'
      + '    <input type="file" id="smWallFile" accept="image/*" hidden>'
      + '  </div>'
      + paramCardHtml()
      + windowSizeHtml()
      + '</div></div>';
  }

  /* 参数卡档位形态（2026-12-10 用户：「后续可配置不同类型显示就行，反正参数就这些，
     放到外观配置里」）。参数集合固定（比例 / 清晰度 / 数量 / 时长 / 画质 / 其它），
     这里只配它们摊开的样子。分组与形态表由画布 dock 的 window.__ndForm 提供 ——
     设置这边不抄第二份清单；独立设置页（没加载画布 dock）时整块不出现，不给假入口。
     2026-12-28 用户「样式支持多种模式选择，可拆可合」：加整体样式预设一行（拆分 / 合并 /
     横排选项卡），一键把全部档位设成同一种形态；下方逐类微调仍保留，偏离预设即显示「自定义」。 */
  function paramCardHtml() {
    var api = window.__ndForm;
    if (!api) return '';
    var cur = api.read();
    var preset = typeof api.preset === 'function' ? api.preset() : 'custom';
    var presets = api.PRESETS || [];
    return ''
      + '<div class="sm-sec" id="smParamCard">'
      + '  <h3>参数卡档位</h3>'
      + '  <p>画布底栏参数卡里，档位怎么摊开。参数就这些，这里只换样子：'
      + '     整体样式可拆可合——合并（一张卡全部摊开，比例·清晰度·时长并排常驻，默认）/ '
      + '     拆分（每类各自独立下拉，点哪颗只弹哪组）/ '
      + '     连体（同组选项连成一条分段）/ 横排选项卡；'
      + '     下方还能按类型单独微调，改过任一项就归为「自定义」。</p>'
      + '  <div class="sm-pmodes" role="group" aria-label="参数卡整体样式">'
      + presets.map(function (p) {
        var on = preset === p.v;
        return '<button type="button" class="sm-pmode' + (on ? ' on' : '') + '"'
          + ' data-ppreset="' + esc(p.v) + '" aria-pressed="' + (on ? 'true' : 'false') + '">'
          + '<b>' + esc(p.t) + '</b><span>' + esc(p.meta || '') + '</span></button>';
      }).join('')
      + '  </div>'
      + '  <div class="sm-pcustom" id="smParamCustom"' + (preset === 'custom' ? '' : ' hidden')
      + '>当前：自定义（按下方逐类设置生效）</div>'
      + '  <div class="sm-params">'
      + api.GROUPS.map(function (g) {
        return '<div class="sm-param-row"><span class="sm-param-k">' + esc(g.label) + '</span>'
          + '<div class="sm-param-opts" role="group" aria-label="' + esc(g.label) + '">'
          + api.FORMS.map(function (f) {
            var on = cur[g.key] === f.v;
            return '<button type="button" class="sm-pform' + (on ? ' on' : '') + '"'
              + ' data-pform="' + esc(f.v) + '" data-pgroup="' + esc(g.key) + '"'
              + ' aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(f.t) + '</button>';
          }).join('')
          + '</div></div>';
      }).join('')
      + '  </div>'
      + '  <p class="sm-hint">改完立刻生效：回到画布重新点开「参数」就是新样子。'
      + '     这只是显示偏好（存本机），不动画布数据，也不改参数本身。</p>'
      + '</div>';
  }

  /* 参数卡档位的联动刷新：整体预设高亮、逐类按钮选中态、自定义提示一次对齐。
     整体预设一键改全部组，逐类改一格后也要回写「自定义 / 又凑成全同一形态」的状态。 */
  function syncParamFormUI() {
    var api = window.__ndForm;
    var card = document.getElementById('smParamCard');
    if (!card || !api) return;
    var preset = typeof api.preset === 'function' ? api.preset() : 'custom';
    var cur = api.read();
    Array.prototype.forEach.call(card.querySelectorAll('[data-ppreset]'), function (b) {
      var on = b.getAttribute('data-ppreset') === preset;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    Array.prototype.forEach.call(card.querySelectorAll('[data-pform]'), function (b) {
      var on = cur[b.getAttribute('data-pgroup')] === b.getAttribute('data-pform');
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var cus = document.getElementById('smParamCustom');
    if (cus) cus.hidden = preset !== 'custom';
  }

  /* 应用窗口大小只对桌面版有意义：浏览器里窗口是浏览器自己的，页面既改不了也
     记不住。所以整块默认 hidden，由 loadWinSize 确认有壳、且有这条命令才显示——
     和「更新」块一个口径，不给假入口。 */
  function windowSizeHtml() {
    return ''
      + '<div class="sm-sec" id="smWinSec" hidden>'
      + '  <h3>应用窗口大小</h3>'
      + '  <p>只影响桌面版窗口本身，不改画布内容。选一档立刻生效，下次打开也按这一档来；'
      + '     手动拖过的尺寸只在本次有效。</p>'
      + '  <div class="sm-wratio" id="smWinRatio" role="group" aria-label="窗口宽高比">'
      + WIN_RATIOS.map(function (r) {
        return '<button type="button" data-win-ratio="' + esc(r.key) + '">' + esc(r.key) + '</button>';
      }).join('')
      + '  </div>'
      + '  <div class="sm-wsize" id="smWinSizes"></div>'
      + '  <p class="sm-hint" id="smWinHint"></p>'
      + '</div>';
  }

  /* 「AI 助手」栏（2026-11-28）：直接管 data/agents.json 里的助手，不再 iframe 载
     /pipelines。理由：用户问「DS-flash 在哪配」——它其实是一条助手记录，配置入口
     以前只在画布面板的齿轮里，任务台/设置里都只能选不能改。现在收进设置弹窗，
     与 ComfyUI、模型接入并列；步骤/技能那套仍在 /pipelines，底部留一个链接。 */
  /* 画布工具（2026-11-29 用户：联动配置要有地方配、也要能换成自己的）。
     「入口 → 应用」的绑定由后端 `/api/tool-links` 给：槽位清单在
     `workflows/_spec/tool_links.json`，候选直接问目录，所以这里不抄任何应用 id，
     用户导入了新工作流，下拉里就自动多一条。 */
  function toolsHtml() {
    return ''
      + '<div class="sm-tab" data-tab="tools" hidden>'
      + '  <div class="sm-sec">'
      + '    <div class="sm-tl-top">'
      + '      <h3>画布工具</h3>'
      + '      <div class="sm-acts">'
      + '        <button class="btn ghost" type="button" id="smTlNew">＋ 新增自定义工具</button>'
      + '        <a class="btn ghost" href="/apps" target="_blank" rel="noopener">应用库</a>'
      + '      </div>'
      + '    </div>'
      + '    <p class="sm-hint">右键里的「放大图片…」「局部重绘…」「视频高清…」只是入口，真正干活的'
      + '       是一个应用 / 工作流。这里就是那条连线：每条入口现在指向谁、跑在哪台机器上、可以换成谁。</p>'
      + '    <p class="sm-hint">远程 GPU 也是一条渠道里的执行端：先到「ComfyUI」把机器加进来（云端租卡在「仙宫云」或「LightCC」栏），'
      + '       回这里选「跑在哪个渠道」，再点「体检这些机器」看那台机器认不认这条应用'
      + '       （缺节点包、缺权重、模型名还是占位符，都会当场说出来）。</p>'
      + '    <p class="sm-hint">想用自己的：到「应用库」把 ComfyUI 工作流导进来（它就成了一个应用），'
      + '       回这里在下拉里选它；或者点「＋ 新增自定义工具」加一条自己的图片 / 视频入口。'
      + '       改完立刻生效，画布刷新即用；「恢复默认」回出厂那条。</p>'
      + '    <div class="sm-tl-form" id="smTlForm" hidden></div>'
      + '    <div class="sm-tl-list" id="smToolList"><p class="sm-hint">读取中…</p></div>'
      + '  </div>'
      + '</div>';
  }

  /* 技能包（AGENTS 27）：正文不进上下文，助手用 skill.read 分页读原文；
     只装文本，包内脚本不装也不执行；覆盖与卸载都把旧版挪进回收站。 */
  function skillsHtml() {
    return ''
      + '<div class="sm-tab" data-tab="skills" hidden>'
      + '  <div class="sm-sec">'
      + '    <div class="sm-tl-top">'
      + '      <h3>技能包</h3>'
      + '      <div class="sm-acts">'
      + '        <button class="btn ghost" type="button" id="smSkUpdateAll">全部更新外部包</button>'
      + '        <button class="btn ghost" type="button" id="smSkReload">刷新</button>'
      + '      </div>'
      + '    </div>'
      + '    <p class="sm-hint">一套创作规则库（几十上百份 md）。装进来以后<b>正文不进上下文</b>：'
      + '       助手只看到一行索引，要用时自己用 <code>skill.read</code> 分页读原文，不会把上下文撑爆。'
      + '       要在某一轮指定用哪个技能，在助手输入框里打 <code>/</code> 点名它。</p>'
      + '    <p class="sm-hint">只装文本（.md / .txt / .json），包里的脚本一律不装、不执行。'
      + '       覆盖与卸载都是把旧版挪进回收站（<code>packs/.trash</code>），不会真删。</p>'
      + '    <p class="sm-hint"><b>只收标准技能包</b>（Agent Skills 格式）：技能 = 一个目录，'
      + '       目录里放 <code>SKILL.md</code>，<b>目录名必须等于</b> frontmatter 的 <code>name</code>'
      + '       （小写字母 / 数字 / 连字符），<code>description</code> 必填且 ≤1024 字符。'
      + '       不合规的包会被拒并列出所有问题；装进来的东西<b>不改写一个字节</b>，'
      + '       整个目录拷到别的 agent 的技能目录照样能用。</p>'
      + '    <p class="sm-hint">照抄的起点在仓库里：<code>examples/skill-packs/</code>'
      + '       （<code>minimal/</code> 单技能、<code>suite/</code> 总控 + 子技能）。</p>'
      + '    <div class="sm-sk-list" id="smSkList"><p class="sm-hint">读取中…</p></div>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>从 GitHub 链接安装 / 更新</h3>'
      + '    <p class="sm-hint">贴入外部仓库地址（支持 GitHub / Gitee / GitCode，仅 <code>https://</code>），'
      + '       优先走 <code>git clone / pull</code> 同步到源目录，无 git 时自动流式拉取归档包；仍只装文本不装脚本。</p>'
      + '    <div class="sm-sk-form">'
      + '      <label class="sm-ag-field"><span>仓库链接</span>'
      + '        <input id="smSkUrl" placeholder="https://github.com/作者/仓库名"></label>'
      + '      <label class="sm-ag-field"><span>包 id（留空 = 用仓库名）</span>'
      + '        <input id="smSkUrlId" placeholder="小写字母、数字、点、下划线、连字符"></label>'
      + '      <label class="sm-ag-check"><input type="checkbox" id="smSkUrlReplace" checked>'
      + '        若已安装则覆盖更新（旧版自动进回收站）</label>'
      + '      <div class="sm-acts"><button class="btn primary" type="button" id="smSkUrlGo">拉取并安装</button>'
      + '        <span class="sm-sk-msg" id="smSkUrlMsg"></span></div>'
      + '    </div>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>从源目录装</h3>'
      + '    <p class="sm-hint">源目录：<code id="smSkRoot">—</code>。把规则库 clone 到那里，'
      + '       换版就 <code>git pull</code> 之后回这里重装。</p>'
      + '    <div class="sm-sk-form">'
      + '      <label class="sm-ag-field"><span>源目录</span><select id="smSkSrc"></select></label>'
      + '      <label class="sm-ag-field"><span>包 id（留空 = 用目录名）</span>'
      + '        <input id="smSkId" placeholder="小写字母、数字、点、下划线、连字符"></label>'
      + '      <label class="sm-ag-check"><input type="checkbox" id="smSkReplace">'
      + '        覆盖已装的同名包（旧版进回收站）</label>'
      + '      <div class="sm-acts"><button class="btn primary" type="button" id="smSkInstall">安装</button>'
      + '        <span class="sm-sk-msg" id="smSkMsg"></span></div>'
      + '    </div>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>从 zip 装</h3>'
      + '    <p class="sm-hint">zip 里只收文本；非法路径（<code>..</code>、绝对路径、盘符、符号链接）直接拒绝；'
      + '       目录结构照上面那条标准（技能 = 目录，目录名 = name，description 必填）。</p>'
      + '    <div class="sm-sk-form">'
      + '      <label class="sm-ag-field"><span>zip 文件</span>'
      + '        <input type="file" id="smSkZip" accept=".zip,application/zip"></label>'
      + '      <label class="sm-ag-field"><span>包 id（留空 = 用 zip 顶层目录名）</span>'
      + '        <input id="smSkZipId"></label>'
      + '      <label class="sm-ag-check"><input type="checkbox" id="smSkZipReplace">'
      + '        覆盖已装的同名包（旧版进回收站）</label>'
      + '      <div class="sm-acts"><button class="btn primary" type="button" id="smSkUpload">上传并安装</button>'
      + '        <span class="sm-sk-msg" id="smSkZipMsg"></span></div>'
      + '    </div>'
      + '  </div>'
      + '</div>';
  }

  /* 本地扩展管理栏（纯主干内置，不硬编码任何具体扩展名）：
     展示已发现扩展的状态 / 缺失依赖 / 前置扩展 / 子能力开关与启停切换。 */
  function extensionsHtml() {
    return ''
      + '<div class="sm-tab" data-tab="extensions" hidden>'
      + '  <div class="sm-sec">'
      + '    <div class="sm-tl-top">'
      + '      <h3>本地扩展</h3>'
      + '      <div class="sm-acts"><button class="btn ghost" type="button" id="smExtReload">刷新</button></div>'
      + '    </div>'
      + '    <p class="sm-hint">仅从本机目录（<code id="smExtDir">—</code>）或安装包加载，不开放网页上传。</p>'
      + '    <p class="sm-hint" id="smExtNotice" hidden></p>'
      + '    <div class="sm-ext-list" id="smExtList"><p class="sm-hint">读取中…</p></div>'
      + '  </div>'
      + '  <div class="sm-sec" id="smExtHowSec" hidden>'
      + '    <h3>获取更多扩展</h3>'
      + '    <p class="sm-hint" id="smExtHowText"></p>'
      + '  </div>'
      + '</div>';
  }
  function agentsHtml() {
    return ''
      + '<div class="sm-tab" data-tab="pipelines" hidden>'
      + '  <div class="sm-sec">'
      + '    <div class="sm-ag-head">'
      + '      <div><h3>AI 助手</h3>'
      + '        <p>选一家厂商，走它的 OpenAI 接口：填地址与 Key，按量计费，'
      + '           画布面板与任务台读到同一份配置；「本机 CLI」用这台机器上装的助理，'
      + '           不按 token 扣费。提示词框的 AI 扩写 / 润色另有网页版通道，'
      + '           由提示词框自己管理，不在这里建。</p></div>'
      + '      <div class="sm-acts sm-ag-headacts">'
      + '        <button class="btn primary" type="button" id="smAgNew">＋ 新建助手</button>'
      + '        <a class="btn ghost" href="/pipelines" target="_blank" rel="noopener">步骤 / 技能</a>'
      + '      </div>'
      + '    </div>'
      + '    <div class="sm-ag-list" id="smAgList"><p class="sm-hint">读取中…</p></div>'
      + '  </div>'
      + '  <div class="sm-sec" id="smAgEditSec" hidden>'
      + '    <h3 id="smAgEditTitle">新建助手</h3>'
      + '    <p id="smAgEditSub">选一家、选一种接法；保存后画布面板与任务台立刻可用。</p>'
      + '    <div class="sm-ag-form">'
      + '      <label class="sm-ag-field"><span>显示名</span>'
      + '        <input id="smAgName" placeholder="例如 DeepSeek 网页版"></label>'
      /* 厂商卡：内容全由 /api/agents/vendors 下发。每张卡自己说清要不要积分。 */
      + '      <div class="sm-ag-block"><span>厂商</span>'
      + '        <div class="sm-ag-vgrid" id="smAgVendorGrid"></div>'
      + '        <p class="sm-ag-note" id="smAgVendorHint"></p>'
      + '      </div>'
      + '      <div class="sm-ag-block"><span>接入方式</span>'
      + '        <div class="sm-ag-modes" id="smAgModeGrid"></div>'
      + '      </div>'
      /* OpenAI 接口：需积分那条的字段（地址 / Key / 型号）。 */
      + '      <div class="sm-ag-api" id="smAgApiSec" hidden>'
      + '        <label class="sm-ag-field"><span>API 地址</span>'
      + '          <input id="smAgBase" placeholder="https://api.example.com/v1"></label>'
      + '        <label class="sm-ag-field"><span>API Key</span>'
      + '          <input id="smAgKey" type="password" autocomplete="new-password" placeholder="尚未设置"></label>'
      + '        <div class="sm-ag-field"><span>模型</span>'
      + '          <div class="sm-ag-modelrow">'
      + '            <input id="smAgModels" placeholder="逗号或换行分隔，第一个为默认">'
      + '            <button class="btn ghost sm-ag-fetch" type="button" id="smAgFetch">拉取模型</button>'
      + '          </div>'
      + '          <p class="sm-ag-note" id="smAgFetchHint"></p>'
      + '          <div class="sm-ag-models" id="smAgModelBox" hidden></div>'
      + '        </div>'
      + '        <label class="sm-ag-field"><span>温度 temperature</span>'
      + '          <input id="smAgTemp" type="number" min="0" max="2" step="0.1" placeholder="0.7；留空 = 不发送（只接受默认温度的模型填空）"></label>'
      + '        <label class="sm-ag-field"><span>最大输出 max_tokens</span>'
      + '          <input id="smAgMaxTokens" type="number" min="0" max="32000" step="1" placeholder="留空 / 0 = 按模型默认上限"></label>'
      + '        <p class="sm-ag-note">温度留空表示请求里不带 temperature，只接受默认温度或 temperature=1 的模型靠这个；测试与聊天用同一份设置。</p>'
      + '        <p class="sm-ag-note">这条路按 token 计费（需积分）；Key 只存服务端，不回传前端。</p>'
      + '      </div>'
      /* 本机 CLI：自动检测已装命令行工具（Codex / Gemini / Claude / CodeBuddy / 自定义），
         一键打开终端安装或登录、点选模型胶囊、直接测试，不用对着文档折腾。 */
      + '      <div class="sm-ag-cli" id="smAgCliSec" hidden>'
      + '        <div class="sm-ag-cli-head"><span>选择本机 CLI 工具</span>'
      + '          <button class="sm-mini" type="button" id="smAgCliRescan">重新检测</button>'
      + '        </div>'
      + '        <div class="sm-ag-cli-grid" id="smAgCliGrid"></div>'
      + '        <div class="sm-ag-field"><span>模型</span>'
      + '          <input id="smAgCliModel" list="smAgCliModels" placeholder="留空自动走 CLI 默认档；也可点下方胶囊或手填">'
      + '          <datalist id="smAgCliModels"></datalist>'
      + '          <div class="sm-ag-cli-chips" id="smAgCliChips"></div>'
      + '        </div>'
      + '        <details class="sm-ag-cli-adv" id="smAgCliAdv">'
      + '          <summary>高级：自定义命令路径 / 参数模板</summary>'
      + '          <div class="sm-ag-cli-adv-body">'
      + '            <div class="sm-ag-field"><span>命令 / 路径</span>'
      + '              <input id="smAgCliExec" placeholder="如 kimi / aider / C:\\path\\to\\cli.exe（内置 CLI 留空自动识别）">'
      + '            </div>'
      + '            <div class="sm-ag-field"><span>参数模板</span>'
      + '              <input id="smAgCliArgs" placeholder="留空默认 stdin 传提示词；或写 -p {prompt} --model {model}">'
      + '            </div>'
      + '          </div>'
      + '        </details>'
      + '      </div>'
      + '      <div class="sm-ag-guide" id="smAgCliGuide" hidden></div>'
      /* 网页版：用本机已登录的网页当模型。不填 Key、不按量计费，
         代价是需要一个开着并登录了的窗口；账号与站点都由 /api/webchat 管。 */
      + '      <div class="sm-ag-field" id="smAgWcSec" hidden><span>本机账号</span>'
      + '        <div class="sm-ag-modelrow">'
      + '          <select id="smAgWcAccount"><option value="">正在读取账号…</option></select>'
      + '          <button class="btn ghost" type="button" id="smAgWcNew">＋ 新建账号</button>'
      + '        </div>'
      + '        <p class="sm-ag-note" id="smAgWcHint">用本机已登录的网页当模型：不用填 Key、不扣积分，'
      + '           消耗的是账号自己的额度。</p>'
      + '        <label class="sm-ag-check" id="smAgWcReuseRow"><input type="checkbox" id="smAgWcReuse" checked>'
      + '           复用网页会话（省 token；关掉则每轮新对话）</label>'
      + '        <div class="sm-acts">'
      + '          <button class="btn ghost" type="button" id="smAgWcOpen">打开登录窗口</button>'
      + '          <button class="btn ghost" type="button" id="smAgWcCheck">检查登录</button>'
      + '        </div>'
      + '      </div>'
      + '      <div class="sm-ag-caps"><b>画布操作权限</b>'
      + '        <label class="sm-ag-check"><input type="checkbox" id="smAgRead"> 读取</label>'
      + '        <label class="sm-ag-check"><input type="checkbox" id="smAgWrite"> 写入</label>'
      + '        <label class="sm-ag-check"><input type="checkbox" id="smAgDelete"> 删除节点</label>'
      + '        <label class="sm-ag-check"><input type="checkbox" id="smAgEnabled"> 启用</label>'
      + '      </div>'
      + '      <div class="sm-acts">'
      + '        <button class="btn primary" type="button" id="smAgSave">保存</button>'
      + '        <button class="btn ghost" type="button" id="smAgCancel">取消</button>'
      + '        <button class="btn ghost" type="button" id="smAgTest" hidden>测试连接</button>'
      + '        <span class="sm-ag-msg" id="smAgMsg"></span>'
      + '      </div>'
      + '    </div>'
      + '  </div>'
      + '</div>';
  }

  /* 安装包不在仓库里、也不在本机服务上，实际放在网盘共享目录。
     这一块全部由 /api/dist 下发（配置在数据目录的 distribution.json），
     页面上不留第二份地址：换网盘只需要改那个 JSON，刷新即生效。 */
  function distHtml() {
    return ''
      + '<div class="sm-sec" id="smDistSec">'
      + '  <h3>Windows 安装包</h3>'
      + '  <p>安装包放在网盘共享目录里，仓库与服务都不存这份二进制。版本以网盘里的实际'
      + '     文件为准——这里的清单只记地址，可能落后于网盘。</p>'
      + '  <div class="sm-rows" id="smDist"></div>'
      + '  <p class="sm-hint" id="smDistHint"></p>'
      + '  <div class="sm-acts">'
      + '    <button class="btn primary" type="button" id="smDistOpen">打开网盘</button>'
      + '    <button class="btn ghost" type="button" id="smDistCopy">复制链接</button>'
      + '  </div>'
      + '</div>';
  }

  function aboutHtml() {
    return ''
      + '<div class="sm-tab" data-tab="about" hidden>'
      + '  <div class="sm-sec">'
      + '    <h3>作者</h3>'
      /* 作者与体验站由 /api/status 下发（state.author 等），页面不存第二份地址。 */
      + '    <div class="sm-rows" id="smAuthor"></div>'
      + '  </div>'
      + '  <div class="sm-sec">'
      + '    <h3>本机环境</h3>'
      + '    <p>排错时对一下这几行：页面与静态资源的版本戳不一致，说明浏览器拿的是旧缓存。</p>'
      + '    <div class="sm-rows" id="smAbout"></div>'
      /* 版本类型的说法（内部版 / 开源版）：两棵树共用同一批页面与同一个版本号，
         光看版本号区分不开，所以这里给人话；判据在服务端（模块在不在），
         文案来自 /api/status 的 pack，页面不写第二份。 */
      + '    <p class="sm-hint" id="smEditionHint"></p>'
      /* 桌面版才有的说明：换目录会把 data/assets/library.db 整份复制过去，
         由后端做（SQLite 在线备份），页面只负责选目录与重启。 */
      + '    <p class="sm-hint" id="smHomeHint" hidden></p>'
      + '  </div>'
      + distHtml()
      + updateHtml()
      + disclaimerHtml()
      + '</div>';
  }

  /* 免责条款常驻「关于」栏，不做勾选流程。开源软件把「同意」做成阻断式弹窗，
     等于在 Apache-2.0 之上加了额外条件——许可不允许。所以这里只做「可查」：
     条款可读、可复制，权利仍以 LICENSE 全文为准。 */
  function disclaimerHtml() {
    return ''
      + '<div class="sm-sec" id="smTerms">'
      + '  <h3>风险提醒与免责条款</h3>'
      + '  <p>这一节写给两种用法：要拿它交付东西，和要把它开放给别的机器。'
      + '     条款不改变开源许可授予你的权利，冲突时以 <code>LICENSE</code> 为准。</p>'
      + '  <ol class="sm-terms">'
      + '    <li><b>按「现状」提供。</b>软件不附带任何明示或默示担保，包括适销性、'
      + '      特定用途适用性与不侵权担保。代码以 Apache-2.0 授权，'
      + '      本页提示不构成对该许可的额外限制。</li>'
      + '    <li><b>生成内容由使用者负责。</b>图片、视频、音频、文本由第三方模型生成，'
      + '      可能有错误、偏见或与事实不符。商用、发布或用于训练之前，请自行核验'
      + '      著作权、肖像权、商标权与平台规则；因发布内容产生的纠纷与处罚，'
      + '      由使用者承担。</li>'
      + '    <li><b>对外开放的风险自负。</b>内置鉴权只是基础的账号密码门槛，'
      + '      不加密传输，也不替代防火墙与访问控制。开放到局域网或公网'
      + '      （含 <code>SIMPLE_ALLOW_REMOTE=1</code>）之前，请自行配置 HTTPS、'
      + '      网络隔离与备份；因暴露导致的未授权访问、额度消耗、数据泄露，'
      + '      作者不承担责任。</li>'
      + '    <li><b>数据与密钥自负。</b>画布、素材、模型凭据保存在本机数据目录，'
      + '      请自行备份与保管。磁盘故障、误删、系统重装造成的丢失，'
      + '      以及凭据泄露后的损失，作者不承担责任。</li>'
      + '    <li><b>不承诺不中断、无错误。</b>软件可能出错、卡住，或与新版模型/接口'
      + '      不兼容；在法律允许的范围内，作者不对间接损失、利润损失与商誉损失'
      + '      承担责任。</li>'
      + '    <li><b>第三方服务另有条款。</b>调用外部模型、云盘、更新源时，适用其各自的'
      + '      服务条款与隐私政策；本软件不对第三方服务的行为负责。</li>'
      + '  </ol>'
      + '  <p class="sm-hint">许可与来源见 <code>LICENSING.md</code>'
      + '    （核心 Apache-2.0 / 示例 MIT）；数据处理口径见 <code>PRIVACY.md</code>。</p>'
      + '</div>';
  }

  /* 更新只对桌面版有意义：浏览器里没有安装包可换，也不该假装能换。
     整块默认 hidden，由 loadUpdate 判断有壳才显示。 */
  function updateHtml() {
    return ''
      + '<div class="sm-sec" id="smUpdateSec" hidden>'
      + '  <h3>更新</h3>'
      + '  <p>桌面版按整包更新：应用代码与内置模板一起换。画布、素材、导入的应用都在数据目录，'
      + '     升级不会动它们。</p>'
      + '  <div class="sm-rows">'
      + '    <div class="sm-row"><span>当前版本</span><b id="smUpdNow">—</b></div>'
      + '    <div class="sm-row"><span>线上最新</span><b id="smUpdLatest">—</b></div>'
      + '    <div class="sm-row"><span>安装包</span><b id="smUpdPkg">—</b></div>'
      + '    <div class="sm-row"><span>版本类型</span><b id="smUpdEdition">—</b></div>'
      + '    <div class="sm-row" id="smUpdPluginRow" hidden><span>插件更新</span><b id="smUpdPlugins">—</b></div>'
      + '  </div>'
      + '  <p class="sm-hint" id="smUpdHint">点「检查更新」向清单服务问一次；清单只给版本号、'
      + '     下载地址与校验值，包本身走直链或网盘。</p>'
      + '  <div class="sm-acts">'
      + '    <button class="btn ghost" type="button" id="smUpdCheck">检查更新</button>'
      + '    <button class="btn primary" type="button" id="smUpdGet" hidden>下载更新包</button>'
      + '    <button class="btn ghost" type="button" id="smUpdVerify" hidden>核对安装包</button>'
      + '    <button class="btn ghost" type="button" id="smUpdCopy" hidden>复制校验值</button>'
      + '  </div>'
      + '</div>';
  }

  /* --------------------------------------------------- 一栏多子页（subs） */

  /* 合并后的「ComfyUI」一栏是两段：执行端 / 工作流互通。两段各用各的 iframe，
     切段只换显示，不重建——互通里填了一半的导入表单不该被切段冲掉。
     单页的栏（模型接入等）没有 subs，下面这些函数对它们退化成原样。 */
  function subsOf(tab) { return (tab && tab.subs) || []; }

  function curSub(tab) {
    var subs = subsOf(tab);
    if (!subs.length) return null;
    var want = state.sub[tab.id];
    for (var i = 0; i < subs.length; i++) if (subs[i].id === want) return subs[i];
    return subs[0];
  }

  /* 这一栏当前该载/该打开的地址：多子页取当前段，单页取 page。
     刷新、「新标签打开」、iframe src 都从这里取，别各自再判断一次。 */
  function curPage(tab) {
    if (!tab) return '';
    var s = curSub(tab);
    return s ? s.page : (tab.page || '');
  }

  /* 子页 id → { tab, sub }：深链 `?tab=<子页id>` 与外部 open() 都靠它认栏。
     有了这个，加一段只改 TABS，不用回头补一条「按 id 写死的 if」——那种写法
     每加一段就得再写一条，漏一条就是一个「打开就空白」的深链。 */
  function subsOwner(subId) {
    if (!subId) return null;
    for (var i = 0; i < TABS.length; i++) {
      var subs = subsOf(TABS[i]);
      for (var j = 0; j < subs.length; j++) {
        if (subs[j].id === subId) return { tab: TABS[i], sub: subs[j] };
      }
    }
    return null;
  }

  function frameHtml(tab) {
    var subs = subsOf(tab);
    if (!subs.length) {
      return ''
        + '<div class="sm-tab" data-tab="' + tab.id + '" hidden>'
        + '  <iframe class="sm-frame" title="' + esc(tab.label) + '" hidden></iframe>'
        + '</div>';
    }
    var seg = '<div class="sm-seg" role="tablist">';
    var frames = '';
    subs.forEach(function (s) {
      seg += '<button type="button" role="tab" data-sm-sub="' + tab.id + ':' + s.id + '">'
        + esc(s.label) + '</button>';
      frames += '<iframe class="sm-frame" data-sub="' + s.id + '" hidden'
        + ' title="' + esc(tab.label + ' · ' + s.label) + '"></iframe>';
    });
    seg += '</div>';
    return '<div class="sm-tab" data-tab="' + tab.id + '" hidden>' + seg + frames + '</div>';
  }

  function mergeExtTabs(list) {
    if (!Array.isArray(list) || !list.length) return false;
    var added = [];
    list.forEach(function (item) {
      if (!item || !item.id || !item.page) return;
      if (TABS.some(function (t) { return t.id === item.id; })) return;
      var row = {
        id: String(item.id),
        label: String(item.label || item.id),
        icon: ICON[item.icon] ? item.icon : 'browser',
        page: String(item.page),
        count: String(item.count || ''),
        group: String(item.group || 'link')
      };
      var idx = TABS.findIndex(function (t) { return t.id === 'models'; });
      if (idx >= 0) TABS.splice(idx + 1 + added.length, 0, row);
      else TABS.push(row);
      added.push(row);
    });
    if (added.length && state.built) {
      var navList = document.querySelector('#smRoot .smodal-nav-list');
      var pane = $('smPane');
      if (navList && pane) {
        var anchorBtn = navList.querySelector('[data-sm-tab="models"]');
        added.forEach(function (t) {
          var em = t.count ? '<em id="' + t.count + '">—</em>' : '';
          var btn = document.createElement('button');
          btn.className = 'smodal-item';
          btn.type = 'button';
          btn.setAttribute('data-sm-tab', t.id);
          btn.innerHTML = svg(ICON[t.icon]) + '<span>' + esc(t.label) + '</span>' + em;
          if (anchorBtn && anchorBtn.parentNode === navList) {
            navList.insertBefore(btn, anchorBtn.nextSibling);
            anchorBtn = btn;
          } else {
            navList.appendChild(btn);
          }
          var wrap = document.createElement('div');
          wrap.innerHTML = frameHtml(t);
          if (wrap.firstElementChild) pane.appendChild(wrap.firstElementChild);
        });
      }
    }
    return added.length > 0;
  }

  function syncExtTabs() {
    var ui = window.__extUI;
    if (!ui) return;
    if (typeof ui.manifest === 'function') mergeExtTabs(ui.manifest().settings_tabs);
    if (ui.ready && typeof ui.ready.then === 'function') {
      ui.ready.then(function (m) {
        if (m && mergeExtTabs(m.settings_tabs) && state.built) loadCounts();
      });
    }
  }

  function build() {
    /* boot() 会建一次，深链 `?tab=` 的 open() 也会建一次：没有这道闸，
       从 /settings?tab=general 进来会得到两个 #smRoot（同 id 的元素取第一个，
       显示的是它，但两份事件监听与两套 iframe 都挂着）。只许建一次。 */
    if (state.built) return;
    syncExtTabs();
    injectCss();

    /* 左栏按 GROUPS 分段渲染：保持 TABS 里的顺序，分段只是插小标题。
       分段信息只在这一处，别在别处再手写一遍分类顺序。 */
    var nav = '';
    GROUPS.forEach(function (g) {
      var rows = TABS.filter(function (t) { return t.group === g.id; });
      if (!rows.length) return;
      nav += '<div class="smodal-nav-cap"><span>' + esc(g.label) + '</span></div>';
      rows.forEach(function (t) {
        var em = t.count ? '<em id="' + t.count + '">—</em>' : '';
        nav += '<button class="smodal-item" type="button" data-sm-tab="' + t.id + '">'
          + svg(ICON[t.icon]) + '<span>' + esc(t.label) + '</span>' + em + '</button>';
      });
    });

    var panes = generalHtml() + appearanceHtml() + agentsHtml() + toolsHtml() + skillsHtml() + extensionsHtml();
    /* 有 page 的载单页，有 subs 的载多子页——两种都是 iframe 栏，共用 frameHtml */
    TABS.forEach(function (t) { if (t.page || subsOf(t).length) panes += frameHtml(t); });
    panes += aboutHtml();

    var root = document.createElement('div');
    root.className = 'smodal';
    root.id = 'smRoot';
    root.hidden = true;
    root.innerHTML = ''
      + '<div class="smodal-mask" data-sm-close></div>'
      + '<div class="smodal-win" role="dialog" aria-modal="true" aria-label="设置">'
      + '  <div class="smodal-head"><b>设置</b><div class="spacer"></div>'
      + '    <div class="smodal-acts" id="smActs" hidden></div>'
      + '    <button class="smodal-x" type="button" data-sm-close aria-label="关闭设置">'
      + svg(ICON.close) + '</button></div>'
      + '  <div class="smodal-body">'
      + '    <div class="smodal-nav"><div class="smodal-nav-list">' + nav + '</div>'
      + '      <div class="smodal-nav-foot"><span class="dot" id="smDot"></span>'
      + '        <span id="smVer">v—</span></div></div>'
      + '    <div class="smodal-pane" id="smPane">' + panes + '</div>'
      + '    <i class="smodal-fade" id="smFade" hidden></i>'
      + '  </div>'
      + '</div>';
    document.body.appendChild(root);

    if (bareHost()) root.classList.add('sm-bare');

    bind();
    state.built = true;

    /* iframe 高度兜底：窗口缩放、弹窗从隐藏到显示、首帧还没算完，都会让
       「占满剩余空间」这件事在某些尺寸下算不出来（见 fitFrames 注释）。
       pane 的盒子一变就重测，比监听 window.resize 多覆盖「弹窗内切栏」这种
       不改窗口尺寸但改 pane 高度的情况。 */
    var paneEl = $('smPane');
    if (paneEl) {
      if (window.ResizeObserver) {
        try {
          new ResizeObserver(function () { fitFrames(paneEl); }).observe(paneEl);
        } catch (e) { /* 老浏览器：下面这条够了 */ }
      }
      window.addEventListener('resize', function () { fitFrames(paneEl); });
    }
  }

  /* 右栏 iframe 的高度不靠百分比去猜：pane 的盒子一确定，就实测一次「段条
     以外还剩多高」，显式写到 iframe 上。2026-12-01 用户截图「算力与渠道只
     显示一半内容」：pane 撑满了，iframe 却退回默认高度，下半全是空白——只写
     `height: 100%` / `flex: 1` 时，百分比要父级高度 definite 才算得出来，
     任何一层（弹窗铺满屏、外层 max-height、首帧测量）没就位就退回 150px。
     CSS 仍按 flex 布局，这里只做兜底测量；值没变不写，免得拖窗口时每帧改
     内联样式打断 iframe 里的页面。 */
  function fitFrames(pane) {
    if (!pane || !pane.classList.contains('has-frame')) return;
    var tab = pane.querySelector('.sm-tab:not([hidden])');
    if (!tab) return;
    var seg = tab.querySelector('.sm-seg');
    var h = tab.clientHeight - (seg ? seg.offsetHeight : 0);
    if (h <= 0) return;
    Array.prototype.forEach.call(tab.querySelectorAll('iframe.sm-frame'), function (fr) {
      if (fr.hidden) return;
      var want = h + 'px';
      if (fr.style.height !== want) fr.style.height = want;
    });
  }

  /* ------------------------------------------------------------- 分类切换 */

  function frameOf(id, subId) {
    var pane = paneOf(id);
    if (!pane) return null;
    if (subId) return pane.querySelector('iframe[data-sub="' + subId + '"]');
    return pane.querySelector('iframe');
  }
  function paneOf(id) {
    return document.querySelector('#smPane .sm-tab[data-tab="' + id + '"]');
  }

  /* iframe 只在第一次切到该分类时载入，之后切走不销毁：来回点几下不该
     让「模型接入」重新拉一次三张表。 */
  /* iframe 的 URL 带上全站版本戳：改过接入页的 JS（如模型删除从显示名改成
     slug）后，用户重开设置 / 点刷新能拿到新脚本，不会继续跑缓存里的旧逻辑。
     戳由 render() 注入的 window.__ASSET_V__ 提供，出 HTML 时已按 static/ 最新
     mtime 算好，跟页内其它 /static/ 引用同一个值（app/asset_version.py）。 */
  function frameUrl(page, anchor) {
    var sep = page.indexOf('?') < 0 ? '?' : '&';
    var v = window.__ASSET_V__ || '';
    return page + sep + 'embed=1' + (v ? '&v=' + encodeURIComponent(v) : '')
      + (anchor ? '#' + encodeURIComponent(anchor) : '');
  }

  /* 把待跳锚点送进已载入的 iframe：同源改 hash + postMessage 双保险
     （hash 只在首次载入生效，页内滚动靠消息）。 */
  function sendAnchor(fr) {
    if (!fr || !state.anchor) return;
    try { fr.contentWindow.location.hash = state.anchor; } catch (e) { /* 跨源忽略 */ }
    try {
      fr.contentWindow.postMessage(
        { type: 'tingyin:scroll-anchor', anchor: state.anchor }, location.origin);
    } catch (e) { /* 忽略 */ }
    state.anchor = '';
  }

  function ensureFrame(id) {
    var tab = TABS.filter(function (t) { return t.id === id; })[0];
    var page = curPage(tab);
    if (!page) return;
    var sub = curSub(tab);
    var fr = frameOf(id, sub && sub.id);
    if (!fr) return;
    if (fr.getAttribute('data-loaded')) { sendAnchor(fr); return; }
    fr.src = frameUrl(page, state.anchor);
    state.anchor = '';
    fr.setAttribute('data-loaded', '1');
    fr.hidden = false;
  }

  /* 段的状态（哪一段高亮、哪个 iframe 露出来）单独抽出来：切栏和切段
     都要走同一套，别在 showTab 里写一遍、在 showSub 里再写一遍。 */
  function paintSub(tab) {
    var subs = subsOf(tab);
    if (!subs.length) return;
    var pane = paneOf(tab.id);
    if (!pane) return;
    var on = curSub(tab);
    Array.prototype.forEach.call(pane.querySelectorAll('[data-sm-sub]'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-sm-sub') === tab.id + ':' + on.id);
    });
    Array.prototype.forEach.call(pane.querySelectorAll('iframe[data-sub]'), function (fr) {
      fr.hidden = fr.getAttribute('data-sub') !== on.id;
    });
  }

  /* 弹窗头部右侧那两个按钮跟着当前段走：切到互通，「新标签打开」就该是
     /workflow-exchange，而不是还指着执行端。 */
  function paintActs(id) {
    var cur = TABS.filter(function (t) { return t.id === id; })[0] || {};
    var page = curPage(cur);
    var acts = $('smActs');
    if (!acts) return;
    if (!page) {
      acts.innerHTML = '';
      acts.hidden = true;
      return;
    }
    acts.innerHTML = '<button class="btn ghost" type="button" data-frame-reload="' + id + '">刷新</button>'
      + '<a class="btn ghost" href="' + esc(page) + '" target="_blank" rel="noopener">新标签打开</a>';
    acts.hidden = false;
  }

  function showSub(key) {
    var parts = String(key || '').split(':');
    var tab = TABS.filter(function (t) { return t.id === parts[0]; })[0];
    if (!tab || !subsOf(tab).length) return;
    state.sub[tab.id] = parts[1];
    paintSub(tab);
    ensureFrame(tab.id);
    paintActs(tab.id);
    /* 换段后露出来的那个 iframe 是第一次量高度，趁这一帧补上 */
    fitFrames($('smPane'));
  }

  /* 「下面还有」提示：右栏内容超出一屏时，底部浮一层渐隐；滚到底自动收掉。
     iframe 分类由页面自己滚，这里不管——否则会在页面上盖一层假影子。
     纯 CSS 做不到（要读 scrollHeight），所以按滚动 / 尺寸变化实时算。 */
  function syncFade() {
    var pane = $('smPane'), fade = $('smFade');
    if (!pane || !fade) return;
    if (pane.classList.contains('has-frame')) {
      fade.hidden = true;
      fade.classList.remove('more');
      return;
    }
    var more = pane.scrollHeight - pane.scrollTop - pane.clientHeight > 8;
    fade.hidden = !more;
    fade.classList.toggle('more', more);
  }

  var disposeBanner, bannerSession = 0;
  function endBanner() {
    bannerSession++;
    if (disposeBanner) disposeBanner();
    disposeBanner = null;
    var host = $('smBannerHost');
    if (!host) return;
    host.replaceChildren();
    host.hidden = true;
    $('smAppearanceBody').hidden = false;
  }

  async function startBanner() {
    var session = bannerSession;
    var host = $('smBannerHost');
    $('smAppearanceBody').hidden = true;
    host.hidden = false;
    host.textContent = '正在载入横幅配置…';
    var version = '?v=' + (window.__ASSET_V__ || '');
    if (!document.querySelector('link[href^="/static/css/home-banner.css"]')) {
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/static/css/home-banner.css' + version;
      document.head.appendChild(link);
    }
    try {
      var editor = await import('/static/js/home-banner.js' + version);
      if (session !== bannerSession) return;
      disposeBanner = editor.mountBanner(host, uploadBackground, function () {
        showTab('appearance');
      }, function () {
        close();
        toast('首页横幅已应用');
      });
      syncFade();
    } catch (e) {
      if (session === bannerSession) host.textContent = '横幅配置载入失败，请刷新重试。';
    }
  }

  function showTab(id) {
    if (!state.built) build();
    endBanner();
    var banner = id === 'banner';
    if (banner) id = 'appearance';
    /* 深链可以直接给子页 id（/settings?tab=interop，合并前「工作流互通」是
       独立一栏，用户可能收藏过）：认出来就落到它所属的栏并展开那一段。
       识别走 subsOwner()，不在这里列白名单——以后再并一段不用改这里。 */
    var alias = TAB_ALIASES[id];
    if (alias) {
      state.sub[alias.tab] = alias.sub;
      state.anchor = alias.anchor || '';
      id = alias.tab;
    }
    var hit = subsOwner(id);
    if (hit) { state.sub[hit.tab.id] = hit.sub.id; id = hit.tab.id; }
    if (!paneOf(id)) id = 'general';
    state.tab = id;
    Array.prototype.forEach.call(document.querySelectorAll('#smPane .sm-tab'), function (el) {
      el.hidden = el.getAttribute('data-tab') !== id;
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-sm-tab]'), function (el) {
      el.classList.toggle('on', el.getAttribute('data-sm-tab') === id);
    });
    var pane = $('smPane');
    var cur = TABS.filter(function (t) { return t.id === id; })[0] || {};
    /* 嵌入页要整块给 iframe（不要内边距，否则页面里再滚一层）；
       「刷新 / 新标签打开」放在弹窗头部右侧——它属于这一栏，不属于页面内容。 */
    if (pane) {
      pane.scrollTop = 0;
      pane.classList.toggle('has-frame', !!curPage(cur));
    }
    if (window.requestAnimationFrame) requestAnimationFrame(function () { syncFade(); fitFrames(pane); });
    else { syncFade(); fitFrames(pane); }
    paintSub(cur);
    paintActs(id);
    if (id === 'general') { loadNet(); loadMcp(); loadAuth(); loadNative(); }
    else if (banner) startBanner();
    else if (id === 'appearance') { renderThemes(); renderWall(); loadWinSize(); }
    else if (id === 'pipelines') loadAgents();
    else if (id === 'tools') loadToolLinks();
    else if (id === 'skills') loadPacks();
    else if (id === 'extensions') loadExtensions();
    else if (id === 'about') loadAbout();
    else ensureFrame(id);
  }

  /* --------------------------------------------------------------- 开关 */

  /* 浏览器后退关弹窗：打开时 push 一条同 URL 的 history 记录，后退
     先退掉这条（关弹窗）而不是离开当前页；前进再回来则重开。
     只动 state 不动 URL，路由/深链口径不变。iframe 嵌入态不推
     （那层设置在外头）。UI 主动关闭时把这条记录 back 掉，
     免得用户之后后退落到一条「弹窗已关」的幽灵记录上。 */
  var histActive = false;     // 我们推的那条记录正在当前位且弹窗开着
  var histForward = false;    // 刚被后退关掉，前进回来可以重开

  function histPush() {
    if (IN_FRAME || histActive) return;
    try {
      history.pushState({ __sm: 1 }, '', location.href);
      histActive = true;
      histForward = false;
    } catch (e) { /* file:// 等环境 push 不了就退回旧口径 */ }
  }

  window.addEventListener('popstate', function (ev) {
    var root = $('smRoot');
    if (ev.state && ev.state.__sm) {
      if (histForward && root && root.hidden) {
        histForward = false;
        histActive = true;
        open();
      }
      return;
    }
    if (histActive && root && !root.hidden) {
      histActive = false;
      histForward = true;
      close(true);
    }
  });

  function open(tab) {
    if (!state.built) build();
    /* 从外面「打开设置到某一栏」时回到该栏的第一段：画布上的执行端入口
       （canvas-exec-source.js 调 open('comfy')）要的是执行端，不是上次停的
       互通。传的要是子页 id（open('interop')），就落到它所属的栏并展开那段。
       弹窗内部左右横跳（showTab）则保留子页，那是用户自己的上下文。 */
    if (tab && TAB_ALIASES[tab]) {
      var al = TAB_ALIASES[tab];
      state.sub[al.tab] = al.sub; state.anchor = al.anchor || ''; tab = al.tab;
    }
    if (tab) {
      var hit = subsOwner(tab);
      if (hit) { state.sub[hit.tab.id] = hit.sub.id; state.tab = hit.tab.id; }
      else { state.sub[tab] = null; state.tab = tab; }
    }
    var root = $('smRoot');
    if (root.hidden) {
      state.lastFocus = document.activeElement;
      root.hidden = false;
      document.documentElement.setAttribute('data-sm-open', '1');
      document.body.style.overflow = 'hidden';
      histPush();
    }
    showTab(state.tab);
    loadStatus();
    loadCounts();
    var btn = document.querySelector('[data-sm-tab="' + state.tab + '"]');
    if (btn && btn.focus) btn.focus({ preventScroll: true });
    /* 弹窗铺满整屏后，背后那个输入框不该再吃键盘：焦点没落进弹窗时（宿主壳/输入法
       抢焦点），用户敲的字会写进页面上的搜索框，看着像「自己冒出来的」。 */
    var ae = document.activeElement;
    if (ae && ae !== root && !root.contains(ae)
        && /^(INPUT|TEXTAREA|SELECT)$/.test(String(ae.tagName || ''))) {
      try { ae.blur(); } catch (e) { /* 已不在 */ }
    }
  }

  /* fromPop=true 表示这次关闭来自浏览器后退，记录已经退掉，不要再 back */
  function close(fromPop) {
    var root = $('smRoot');
    if (!root || root.hidden) return;
    stopCliWatch();
    endBanner();
    root.hidden = true;
    document.documentElement.removeAttribute('data-sm-open');
    document.body.style.overflow = '';
    if (!fromPop && histActive) {
      histActive = false;
      /* 当前位正是我们推的那条才 back；用户中途改过 hash 之类
         记录不在当前位时只关弹窗，不替用户乱退历史 */
      try {
        if (history.state && history.state.__sm) history.back();
      } catch (e) { /* 忽略 */ }
    }
    /* 焦点还回去，但**不还给输入框**：用户 2026-11-28 截图「新建助手后
       『新助手』自己出现在画布搜索框里」——画布搜索框没有 name、也没有任何
       代码给它写值，唯一能落进去的路径就是关闭弹窗时焦点还给了它，
       输入法/宿主壳的残留字符在焦点回来的那一瞬写进了框里。文本框只 blur。 */
    var t = state.lastFocus;
    state.lastFocus = null;
    if (!t || !t.focus) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(String(t.tagName || ''))) {
      try { t.blur(); } catch (e) { /* 元素已不在 */ }
      return;
    }
    try { t.focus({ preventScroll: true }); } catch (e) { /* 元素已不在 */ }
  }

  /* --------------------------------------------------------- 计数与版本 */

  function loadStatus() {
    api('/api/status').then(function (s) {
      state.status = s;
      if ($('smVer') && s.version) $('smVer').textContent = 'v' + s.version;
      var dot = $('smDot');
      if (dot) dot.className = 'dot' + (s.generation === false ? '' : ' ok');
      var nav = document.querySelector('[data-nav="settings"]');
      if (nav) nav.title = '设置（v' + s.version + '）';
    }).catch(function () {
      if ($('smVer')) $('smVer').textContent = '离线';
    });
  }

  /* 计数都从各自原页面的接口取：弹窗里不另存一份统计，省得两边对不上。
     任何一项失败只影响它自己那一格（显示「—」），不把整块卡成空白。 */
  function setCount(id, value) {
    var el = $(id);
    if (el) el.textContent = value == null ? '—' : String(value);
  }

  function loadCounts() {
    api('/api/model-providers').then(function (d) {
      var c = d.counts || {};
      setCount('navProviders', (c.providers || 0) + ' 条');
    }).catch(function () { setCount('navProviders', '—'); });

    /* 执行端的人头数挂在「ComfyUI」那一栏（4.31 起并进去的；2026-12-09 改名后
       与画布执行厂商第一档同名）。
       口径与老「执行端」栏一致：/api/exec-channels 的总数，含历史外部 API 行。
       豆包不算在内——它在「本机浏览器」栏（2026-12-09 改名），算进来的话左栏
       会出现「3 台」，用户点进这栏只数出两台机器，剩下那台要去上一栏找。 */
    api('/api/exec-channels').then(function (d) {
      var all = d.channels || [];
      var rows = all.filter(function (c) { return c.protocol !== 'browser'; });
      setCount('navComfy', rows.length + ' 台');
      all.filter(function (c) { return c.protocol === 'browser'; }).forEach(function (c) {
        var st = c.status || {};
        var countId = c.count_id || ('navExt_' + (c.provider || c.id));
        var ac = Number(st.accounts || 0);
        if (!ac) setCount(countId, '未建');
        else if (st.connected) setCount(countId, (st.ready || 0) + ' 就绪');
        else setCount(countId, ac + ' 个号');
      });
    }).catch(function () { setCount('navComfy', '—'); });

    api('/api/extensions').then(function (d) {
      var rows = (d && d.extensions) || [];
      var on = rows.filter(function (r) { return r.status === 'loaded'; }).length;
      setCount('navExts', rows.length ? (on + '/' + rows.length) : '0 个');
    }).catch(function () { setCount('navExts', '—'); });
  }

  var EXT_TIER_LABEL = {
    internal: '内部扩展',
    pro: '商业扩展',
    official: '官方扩展',
    community: '社区扩展',
    standard: '扩展'
  };
  var EXT_STATUS_LABEL = {
    loaded: '已启用',
    disabled: '已停用',
    missing_deps: '缺少依赖',
    missing_requires: '缺少前置',
    error: '加载失败'
  };

  function paintExtensions(data) {
    var dirEl = $('smExtDir');
    if (dirEl) dirEl.textContent = (data && data.ext_dir) || 'extensions/';
    var listEl = $('smExtList');
    var rows = (data && data.extensions) || [];
    if (listEl) {
      if (!rows.length) {
        listEl.innerHTML = '<div class="sm-ext-empty">'
          + '<b>当前运行的是纯开源主干，尚未安装本地扩展</b>'
          + '<p class="sm-hint">将扩展目录放进 <code>' + esc((data && data.ext_dir) || '<SIMPLE_HOME>/extensions/') + '</code>'
          + '（或配置环境变量 <code>SIMPLE_EXT_DIRS</code>）后重启服务即可自动装载。</p></div>';
      } else {
        listEl.innerHTML = rows.map(function (r) {
          var tierText = EXT_TIER_LABEL[r.tier] || '扩展';
          var stText = EXT_STATUS_LABEL[r.status] || r.status;
          var tone = r.status === 'loaded' ? 'ok' : (r.status === 'disabled' ? 'muted' : 'err');
          var subs = r.sub_features && typeof r.sub_features === 'object' ? Object.keys(r.sub_features) : [];
          var subHtml = subs.length
            ? '<div class="sm-ext-subs">' + subs.map(function (s) {
              var ck = r.sub_features[s] !== false ? ' checked' : '';
              return '<label class="sm-ext-sub"><input type="checkbox" data-ext-sub="' + esc(r.id) + ':' + esc(s) + '"' + ck + '> ' + esc(s) + '</label>';
            }).join('') + '</div>' : '';
          var errHtml = r.error ? '<p class="sm-ext-err">' + esc(r.error) + '</p>' : '';
          var rawDesc = String(r.description || '').trim();
          var descHtml = '';
          if (rawDesc) {
            if (rawDesc.length > 120) {
              descHtml = '<p class="sm-hint sm-ext-desc">' + esc(rawDesc.slice(0, 120)) + '…</p>'
                + '<details class="sm-ext-more"><summary>查看完整说明</summary>'
                + '<p class="sm-hint">' + esc(rawDesc) + '</p></details>';
            } else {
              descHtml = '<p class="sm-hint sm-ext-desc">' + esc(rawDesc) + '</p>';
            }
          }
          return '<div class="sm-ext-card is-' + tone + '">'
            + '  <div class="sm-ext-head">'
            + '    <div class="sm-ext-title"><b>' + esc(r.name || r.id) + '</b>'
            + '      <span class="sm-ext-ver">v' + esc(r.version || '0.0.0') + '</span>'
            + '      <span class="sm-ext-badge">' + esc(tierText) + '</span>'
            + '      <span class="sm-ext-status is-' + tone + '">' + esc(stText) + '</span></div>'
            + '    <button type="button" class="btn ghost sm-ext-toggle" data-ext-toggle="' + esc(r.id) + '" data-ext-cur="' + (r.enabled ? '1' : '0') + '">'
            + (r.enabled ? '停用' : '启用') + '</button>'
            + '  </div>'
            + descHtml
            + subHtml + errHtml
            + '</div>';
        }).join('');
      }
    }
    var how = (data && data.howto) || {};
    var howSec = $('smExtHowSec');
    var howTxt = $('smExtHowText');
    if (howSec && howTxt) {
      var parts = [];
      if (how.note) parts.push(esc(how.note));
      if (how.contact) parts.push('联系方式：<code>' + esc(how.contact) + '</code>');
      if (how.url) parts.push('<a href="' + esc(how.url) + '" target="_blank" rel="noopener">查看扩展说明</a>');
      howSec.hidden = !parts.length;
      howTxt.innerHTML = parts.join(' · ');
    }
  }

  function loadExtensions() {
    var listEl = $('smExtList');
    if (listEl) listEl.innerHTML = '<p class="sm-hint">读取中…</p>';
    api('/api/extensions').then(function (data) {
      paintExtensions(data || {});
    }).catch(function (err) {
      if (listEl) listEl.innerHTML = '<p class="sm-ext-err">读取扩展清单失败：' + esc((err && err.message) || err) + '</p>';
    });
  }

  function toggleExtension(extId, nextEnabled, subPatch) {
    var notice = $('smExtNotice');
    var body = { enabled: !!nextEnabled };
    if (subPatch) body.sub_features = subPatch;
    api('/api/extensions/' + encodeURIComponent(extId) + '/enabled', 'POST', body).then(function () {
      if (notice) {
        notice.hidden = false;
        notice.textContent = '已保存扩展「' + extId + '」开关状态，重启服务后完全生效。';
      }
      loadExtensions();
      loadCounts();
    }).catch(function (err) {
      toast('修改扩展开关失败：' + ((err && err.message) || err), true);
    });
  }

  /* ---------------------------------------------------------------- 外观 */

  /* 窗口尺寸档位：宽度定死三档，高度按选中的比例算出来。
     为什么不是九宫格（3 比例 × 3 尺寸全列）：那要摆九个按钮，读起来像价目表；
     常见需求只有「小一点 / 默认 / 大屏」三档，比例是附属微调。
     1280×720 / 1600×900 / 1920×1080 这三档在 1080p、2K、笔记本上都落得下，
     更大的屏选 1920 也不会被撑爆（壳里还有一层屏幕收敛）。 */
  var WIN_RATIOS = [
    { key: '16:9', ar: 9 / 16 },
    { key: '16:10', ar: 10 / 16 },
    { key: '4:3', ar: 3 / 4 }
  ];
  var WIN_STEPS = [
    { w: 1280, tag: '紧凑' },
    { w: 1600, tag: '标准' },
    { w: 1920, tag: '大屏' }
  ];
  /* ratio/info/busy 是这一块的运行时状态：info 是壳回报的当前值（含 hasPrefs），
     ratio 是 UI 上选中的比例——点比例但还没点尺寸时，两者可以暂时不一致。 */
  var WIN = { ratio: '16:9', info: null, busy: false };

  function winAr(ratio) {
    var hit = WIN_RATIOS.filter(function (r) { return r.key === ratio; })[0];
    return hit ? hit.ar : 9 / 16;
  }

  /* 点比例时落到哪一档：优先当前选过的宽度，没选过就就近取档
     （1280 的窗口点 16:10 应该是 1280×800，而不是跳去 1600×1000）。 */
  function winBaseWidth() {
    var cur = WIN.info ? (WIN.info.targetWidth || WIN.info.width) : 0;
    if (!cur) return WIN_STEPS[1].w;
    var best = WIN_STEPS[1], gap = Infinity;
    WIN_STEPS.forEach(function (s) {
      var d = Math.abs(s.w - cur);
      if (d < gap) { gap = d; best = s; }
    });
    return best.w;
  }

  function renderWinSize() {
    var sizes = $('smWinSizes');
    if (!sizes) return;
    var info = WIN.info;
    var ar = winAr(WIN.ratio);
    sizes.innerHTML = WIN_STEPS.map(function (s) {
      var h = Math.round(s.w * ar);
      var on = !!info && info.targetWidth === s.w && info.targetHeight === h
        && (!info.ratio || info.ratio === WIN.ratio);
      return '<button type="button" class="sm-wstep' + (on ? ' on' : '') + '"'
        + ' data-win-size="' + s.w + '" aria-pressed="' + (on ? 'true' : 'false') + '">'
        + '<b>' + s.w + ' × ' + h + '</b><span>' + s.tag + '</span></button>';
    }).join('');

    Array.prototype.forEach.call(document.querySelectorAll('[data-win-ratio]'), function (b) {
      var on = b.getAttribute('data-win-ratio') === WIN.ratio;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    var hint = $('smWinHint');
    if (!hint) return;
    if (!info) { hint.textContent = '正在读取窗口大小…'; return; }
    if (info.hasPrefs) {
      hint.textContent = '下次打开按 ' + info.targetWidth + ' × ' + info.targetHeight
        + '（' + (info.ratio || WIN.ratio) + '）来。此刻窗口 '
        + info.width + ' × ' + info.height
        + (info.width !== info.targetWidth || info.height !== info.targetHeight
          ? '——屏幕放不下，已收缩' : '') + '。';
    } else {
      hint.textContent = '还没选过，当前窗口 ' + info.width + ' × ' + info.height
        + '。选一档之后，每次打开都固定用它。';
    }
  }

  function loadWinSize() {
    var sec = $('smWinSec');
    if (!sec) return;
    var bridge = desk();
    if (!bridge || typeof bridge.windowSize !== 'function') {
      sec.hidden = true;               // 浏览器：不出现，不给假入口
      return;
    }
    sec.hidden = false;
    renderWinSize();
    bridge.windowSize().then(function (info) {
      WIN.info = info || null;
      WIN.ratio = (info && info.ratio) || '16:9';
      renderWinSize();
    }).catch(function (err) {
      WIN.info = null;
      var hint = $('smWinHint');
      if (hint) hint.textContent = '读不到窗口大小：' + why(err);
    });
  }

  /* 改窗由壳执行（页面改不了原生窗口），返回的 width/height 是**生效后**的尺寸，
     拿它重画而不是拿自己算的数——屏幕小的时候壳会收缩，两者会不一样。

     4 秒超时是保险：0.2.31 的壳在命令线程里直接调窗口 API，会和 WebView2 的
     消息循环互等，命令永不返回；那时 busy 会一直为 true，之后点任何档位都没反应，
     看起来就是「点一下程序死了」。超时只是把控制权还给页面并说清原因。 */
  async function applyWinSize(width, ratio) {
    var bridge = desk();
    if (!bridge || typeof bridge.windowSize !== 'function' || WIN.busy) return;
    var height = Math.round(width * winAr(ratio));
    WIN.busy = true;
    try {
      var info = await Promise.race([
        bridge.windowSize({ width: width, height: height, ratio: ratio }),
        new Promise(function (_, reject) {
          setTimeout(function () { reject(new Error('改窗口超时')); }, 4000);
        })
      ]);
      WIN.info = info || null;
      WIN.ratio = (info && info.ratio) || ratio;
      renderWinSize();
      var shrunk = info && (info.width !== width || info.height !== height);
      toast('窗口已设为 ' + width + ' × ' + height
        + (shrunk ? '；屏幕放不下，实际 ' + info.width + ' × ' + info.height : ''));
    } catch (err) {
      toast('改窗口失败：' + why(err), true);
    } finally {
      WIN.busy = false;
    }
  }

  function pickWinRatio(ratio) {
    WIN.ratio = ratio;
    applyWinSize(winBaseWidth(), ratio);
  }

  /* 主题表在 site-theme.js（自建页）与 canvas-theme.js（画布页）里各有一份，
     但都是同一批 key。这里只借它们的表和 setTheme，不复制第三份色板。 */
  function themeSource() {
    if (window.__siteTheme && window.__siteTheme.THEMES) return 'site';
    if (window.__ct && window.__ct.THEMES && window.__ct.ui && window.__ct.ui.setTheme) return 'canvas';
    return '';
  }

  function currentTheme() {
    var src = themeSource();
    if (src === 'site') return window.__siteTheme.current();
    if (src === 'canvas') {
      var el = document.documentElement.getAttribute('data-h3-theme');
      return el || 'default';
    }
    return '';
  }

  function applyTheme(key) {
    var src = themeSource();
    if (src === 'site') window.__siteTheme.setTheme(key);
    else if (src === 'canvas') window.__ct.ui.setTheme(key);
    /* 通知 UI 主题插件：选了原主题 = 回到原始主题（兼容之前设置，互通） */
    document.documentElement.removeAttribute('data-ui-theme');
    try { window.dispatchEvent(new CustomEvent('tingyin-base-theme', { detail: { key: key } })); } catch (e) {}
    renderThemes();
  }

  /* 新版 UI 主题与原主题同列表：内置扩展所有版本默认加载，九套新主题
     全版本开放无锁（AGENTS §8.5）。清单在 theme-registry。 */
  function internalThemes() {
    return (window.__themeRegistry && window.__themeRegistry.INTERNAL_THEMES) || [];
  }
  function internalUnlocked() {
    return true; /* 全版本九主题开放，不设内部版锁 */
  }
  function applyInternalTheme(key) {
    var t = internalThemes().filter(function (x) { return x.key === key; })[0];
    if (t && t.base) { /* 先落兼容的原主题（连线基调），再套新版 UI 主题 */
      var src = themeSource();
      if (src === 'site') window.__siteTheme.setTheme(t.base);
      else if (src === 'canvas') window.__ct.ui.setTheme(t.base);
    }
    if (!window.__uiModernThemes) { toast('新版 UI 尚未加载完成，稍等一下再切。', true); return; }
    window.__uiModernThemes.set(key === 'aurora-ui' ? 'aurora' : key);
    renderThemes();
  }

  window.addEventListener('tingyin-ui-theme', function () { renderThemes(); });
  /* 扩展脚本（defer）就绪后再画一次主题表：插件到位后当前主题高亮
     要跟上，不等用户重切栏。 */
  window.addEventListener('extui:ready', function () { renderThemes(); });
  function renderThemes() {
    var host = $('smThemes');
    if (!host) return;
    var src = themeSource();
    var list = src === 'site' ? window.__siteTheme.THEMES
      : (src === 'canvas' ? window.__ct.THEMES : []);
    var cur = currentTheme();
    if (!list.length) {
      host.innerHTML = '';
      if ($('smThemeHint')) {
        $('smThemeHint').textContent = '这个页面没有加载主题组件：在画布左侧面板或自建页顶栏里切换。';
      }
      return;
    }
    var unlocked = internalUnlocked();
    var pluginCur = window.__uiModernThemes ? window.__uiModernThemes.current() : '';
    if (pluginCur === 'aurora') pluginCur = 'aurora-ui';
    var pluginOn = pluginCur && pluginCur !== 'original';
    host.innerHTML = list.map(function (t) {
      return '<button class="sm-theme' + (!pluginOn && t.key === cur ? ' on' : '') + '" type="button" '
        + 'data-sm-theme="' + esc(t.key) + '">'
        + '<i class="sm-sw" style="background:' + esc(t.bg || '#000') + ';'
        + 'box-shadow:inset 0 0 0 2px ' + esc(t.accent || '#888') + '"></i>'
        + '<div><b>' + esc(t.label) + '</b><span>' + esc(t.hint || '') + '</span></div></button>';
    }).join('') + internalThemes().map(function (t) {
      var on = pluginOn && t.key === pluginCur;
      var canUse = unlocked || t.open;
      return '<button class="sm-theme sm-theme-internal' + (on ? ' on' : '') + (canUse ? '' : ' locked') + '" type="button" '
        + 'data-sm-internal-theme="' + esc(t.key) + '" aria-disabled="' + (canUse ? 'false' : 'true') + '">'
        + '<i class="sm-sw" style="background:' + esc(t.bg) + ';box-shadow:inset 0 0 0 2px ' + esc(t.accent) + '"></i>'
        + '<div><b>' + esc(t.label) + (t.open
            ? ' <em class="sm-tier open">开源</em>'
            : ' <em class="sm-tier">内部版</em>') + '</b>'
        + '<span>' + (canUse ? esc(t.hint) : '🔒 内部版可用') + '</span></div></button>';
    }).join('');
    if ($('smThemeHint')) {
      $('smThemeHint').textContent = '连线样式（粗细 / 形状 / 颜色）仍只在画布的左侧面板里调。';
    }
    syncFade();
  }

  /* ---------------------------------------------------------------- 背景图 */
  /* 壁纸存在主题偏好的同一个 key 里（wall 字段），设置是唯一入口（AGENTS R20）：
     画布左侧的主题面板只切主题，不再做第二套上传。上传走 /api/upload（落 assets），
     存的是本站地址，重启后仍然有效；文件被清掉时自动退回主题天幕（CSS 里的
     --ct-wall 拿不到图，浏览器就只画罩子，不报错、不白屏）。 */
  var WALL = { busy: false };

  function themeKeyName() {
    if (window.__siteTheme && window.__siteTheme.KEY) return window.__siteTheme.KEY;
    if (window.__ct && window.__ct.KEY) return window.__ct.KEY;
    return '';
  }

  function wallNow() {
    var k = themeKeyName();
    if (!k) return '';
    try {
      var raw = JSON.parse(localStorage.getItem(k) || 'null');
      return raw && typeof raw.wall === 'string' ? raw.wall : '';
    } catch (e) { return ''; }
  }

  function writeWall(url) {
    var k = themeKeyName();
    if (!k) return;
    var raw = {};
    try { raw = JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch (e) { raw = {}; }
    if (url) raw.wall = url; else delete raw.wall;
    try { localStorage.setItem(k, JSON.stringify(raw)); } catch (e) { /* 隐私模式：只本次生效 */ }
    if (window.__themeRegistry && window.__themeRegistry.applyWall) {
      window.__themeRegistry.applyWall(url || '');
    }
  }

  function renderWall() {
    var st = $('smWallState');
    if (!st) return;
    var cur = wallNow();
    var name = cur ? decodeURIComponent(cur.split('/').pop() || '') : '';
    st.textContent = WALL.busy ? '正在上传…'
      : (cur ? '当前：' + name : '当前：主题自带天幕');
    Array.prototype.forEach.call(document.querySelectorAll('[data-wall-pick]'), function (b) {
      b.disabled = WALL.busy;
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-wall-clear]'), function (b) {
      b.disabled = WALL.busy || !cur;
    });
  }

  async function uploadBackground(file) {
    var fd = new FormData();
    fd.append('file', file);
    var res = await fetch('/api/upload', { method: 'POST', body: fd, cache: 'no-store' });
    var text = await res.text();
    var data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { detail: text }; }
    if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
    var url = (data.files && data.files[0] && data.files[0].url) || data.url || '';
    if (!url) throw new Error('上传没有返回地址');
    return url;
  }

  async function uploadWall(file) {
    if (!file || WALL.busy) return;
    if (!/^image\//.test(file.type || '')) { toast('只能选图片文件', true); return; }
    WALL.busy = true;
    renderWall();
    try {
      var url = await uploadBackground(file);
      writeWall(url);
      toast('背景图已更新');
    } catch (err) {
      toast('背景图上传失败：' + why(err), true);
    } finally {
      WALL.busy = false;
      renderWall();
    }
  }

  /* ---------------------------------------------------------------- 关于 */

  /* 作者信息块：抖音号 + 赞赏区 + 开源仓库 + 体验站。数据全部来自 /api/status
     （后端唯一来源，app/__init__.py 是那份唯一清单）；接口挂了就整块不画，
     不留死链接。 */
  function loadAuthor() {
    var host = $('smAuthor');
    if (!host) return;
    var draw = function (s) {
      if (!s || !s.author) { host.innerHTML = ''; return; }
      var rows = [['作者', s.author]];
      if (s.author_douyin) rows.push(['抖音', s.author_douyin]);
      host.innerHTML = rows.map(function (r) {
        return '<div class="sm-row"><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>';
      }).join('');
      /* 版本能力：开源/云端版里哪几项是「内部版专享」。判据与文案都来自
         /api/edition（app/edition.py 的扩展声明 + INTERNAL_CATALOG 基线说明是
         唯一来源），这里只负责排；全都在（内部版）时整块不画，不给自己的
         安装包挂一句「什么都没缺」。有几项画几行 —— 清单由后端给，前端不假设数量。 */
      var edBox = document.createElement('div');
      edBox.className = 'sm-edition';
      edBox.id = 'smEdition';
      host.appendChild(edBox);
      fillEdition(edBox);
      /* 赞赏区：文案 + 码 + 微信号。图片自带一句「觉得对你有帮助的话…」，
         reward_note 是项目层面的说明（开源免费），两者不重复。地址由
         /api/status 下发文件名，页面不存第二份；图加载失败就不画，不占位。 */
      if (s.reward_qr || s.reward_note || s.reward_wechat) {
        var wrap = document.createElement('div');
        wrap.className = 'sm-reward';
        if (s.reward_note) {
          var note = document.createElement('p');
          note.className = 'sm-reward-note';
          note.textContent = s.reward_note;
          wrap.appendChild(note);
        }
        if (s.reward_qr && /^[\w.-]+$/.test(s.reward_qr)) {
          var img = document.createElement('img');
          img.className = 'sm-reward-img';
          img.alt = '赞赏码';
          img.loading = 'lazy';
          img.src = '/static/images/' + encodeURIComponent(s.reward_qr) + '?v=' + (window.__ASSET_V__ || '');
          img.onerror = function () { img.remove(); };
          wrap.appendChild(img);
        }
        if (s.reward_wechat) {
          var wl = document.createElement('p');
          wl.className = 'sm-reward-wechat';
          var code = document.createElement('code');
          code.textContent = s.reward_wechat;
          wl.appendChild(document.createTextNode('赞赏用户加我微信：'));
          wl.appendChild(code);
          wl.appendChild(document.createTextNode('（备注「已打赏」），可优先答疑与体验内部新版。'));
          var cp = document.createElement('button');
          cp.className = 'sm-mini';
          cp.type = 'button';
          cp.textContent = '复制';
          cp.addEventListener('click', function () {
            copyText(s.reward_wechat).then(function () {
              cp.textContent = '已复制';
              setTimeout(function () { cp.textContent = '复制'; }, 1500);
            }).catch(function () {});
          });
          wl.appendChild(cp);
          wrap.appendChild(wl);
        }
        host.appendChild(wrap);
      }
      /* 开源仓库：一行横排。体验站已下线，「在线体验」入口撤掉——
         status 不再发 demo_url，内部版获取方式只走设置页的赞赏/微信号。 */
      var links = [];
      if (s.repo_url && /^https?:\/\//.test(s.repo_url)) {
        links.push([s.repo_url, '开源仓库 · ' + s.repo_url.replace(/^https?:\/\/(www\.)?/, '')]);
      }
      if (links.length) {
        var line = document.createElement('div');
        line.className = 'sm-reward-links';
        links.forEach(function (p) {
          var a = document.createElement('a');
          a.className = 'btn ghost';
          a.href = p[0];
          a.target = '_blank';
          a.rel = 'noopener';
          a.textContent = p[1];
          line.appendChild(a);
        });
        host.appendChild(line);
      }
    };
    if (state.status) { draw(state.status); return; }
    api('/api/status').then(function (s) { state.status = s; draw(s); })
      .catch(function () { host.innerHTML = ''; });
  }

  /* 版本能力那一小块：只列**这一版没有**的项，留「内部版专享」入口与获取方式。
     全都在（内部版）时整块移除，不让自己的安装包挂着「什么都没缺」这种废话。 */
  function fillEdition(box) {
    api('/api/edition').then(function (d) {
      var feats = (d && d.features) || {};
      var miss = Object.keys(feats).filter(function (k) {
        return feats[k] && feats[k].available === false;
      });
      if (!miss.length) { box.remove(); return; }
      var how = (feats[miss[0]] || {}).how || {};
      box.innerHTML = '<div class="sm-edition-head">内部版专享 · 这一版没有集成</div>' +
        miss.map(function (k) {
          var f = feats[k] || {};
          return '<div class="sm-edition-row"><b>' + esc(f.label || k) + '</b>' +
            (f.tag ? '<span>' + esc(f.tag) + '</span>' : '') +
            '<a href="/internal?f=' + encodeURIComponent(k) + '"' +
            ' target="_blank" rel="noopener">怎么拿 →</a></div>';
        }).join('') +
        (how.note ? '<p class="sm-edition-note">' + esc(how.note) + '</p>' : '') +
        (how.contact
          ? '<p class="sm-edition-note">内部版联系：<code>' + esc(how.contact) + '</code></p>'
          : '');
    }).catch(function () { box.remove(); });
  }

  function loadAbout(force) {
    var host = $('smAbout');
    if (!host) return;
    loadAuthor();
    loadUpdate();
    loadDist();
    /* force：换过数据目录 / 改过配置后要拿最新值。先用缓存画一版（不闪空白），
       接口回来再重画一次。 */
    if (force) {
      api('/api/status').then(function (data) { state.status = data; loadAbout(); }).catch(function () {});
    }
    var s = state.status;
    if (!s) {
      host.innerHTML = '<div class="sm-row"><span>状态</span><b>正在读取…</b></div>';
      api('/api/status').then(function (data) { state.status = data; loadAbout(); })
        .catch(function (err) {
          host.innerHTML = '<div class="sm-row"><span>状态</span><b>接口没响应：'
            + esc(err.message) + '</b></div>';
        });
      return;
    }
    var rows = [
      ['版本', 'v' + (s.version || '—')],
      /* 版本类型只看这一行：内部版带内部能力模块，开源版在构建期已剔除。
         侧栏品牌名后面那枚徽标是同一份数据（出口注入），别按版本号去猜。 */
      ['版本类型', (s.pack && s.pack.label) || '—'],
      ['静态版本戳', s.asset_version || '—'],
      /* 「数据目录」= 整个家（data / assets / logs 的上一级）。老后端没有
         home_dir，退回 data_dir 至少不会显示空行。 */
      ['数据目录', s.home_dir || s.data_dir || '—', 'home'],
      ['素材目录', s.asset_dir || '—'],
      ['画布 / 素材', (s.canvas_count || 0) + ' 台 / ' + (s.asset_count || 0) + ' 个'],
      ['端口', s.port || '—']
    ];
    var canMove = !!window.__TINGYIN_CANVAS_DESKTOP__;
    host.innerHTML = rows.map(function (r) {
      var body = '<div class="sm-row"><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>';
      if (r[2] === 'home' && canMove) {
        body = '<div class="sm-row with-act"><span>' + esc(r[0]) + '</span><b>' + esc(r[1])
          + '</b><button class="sm-mini" type="button" id="smHomeBtn">更改</button></div>';
      }
      return body;
    }).join('');

    var hint = $('smHomeHint');
    if (hint) {
      hint.hidden = !canMove;
      if (canMove) {
        hint.innerHTML = '画布、素材、素材库索引都在数据目录下。换目录会把它们<strong>复制</strong>到新位置，'
          + '旧目录保留不删；复制完应用自动重启。安装时也可以直接选这个位置。';
      }
    }
    var edhint = $('smEditionHint');
    if (edhint) {
      var pack = s.pack || {};
      edhint.innerHTML = pack.note
        ? esc(pack.note) + '。侧栏品牌名后面的徽标写的就是这一种；'
          + '两棵树页面完全一致，<strong>只看版本号分不出包类型</strong>。'
        : '';
      edhint.hidden = !pack.note;
    }
    syncFade();
  }

  /* ---------------------------------------------------------- 换数据目录 */

  /* 顺序不能变：**先复制、再写指针、最后重启**。
   * 复制失败就停在这里，指针仍是旧的——最坏结果是「多了一份拷贝」，而不是
   * 「切到空目录、原数据找不回来」。反过来（先切后拷）一旦中途失败，用户下次
   * 打开就是一片空白，那种事故没法用日志补救。
   *
   * 复制由后端做（`/api/home/relocate`）：它能在自己进程里用 SQLite 的在线备份
   * 接口拿到一致的 library.db，壳没法安全地拷一个正在写的库。 */
  async function changeHome() {
    var bridge = window.__TINGYIN_CANVAS_DESKTOP__;
    if (!bridge) {
      toast('网页版的数据目录由启动参数 SIMPLE_HOME 决定，改启动命令即可', true);
      return;
    }
    var picked;
    try {
      picked = await bridge.pickFiles({ directory: true });
    } catch (err) {
      toast('打开选择框失败：' + err.message, true);
      return;
    }
    var dir = picked && picked[0];
    if (!dir) return;                       // 用户取消

    var plan;
    try {
      plan = await api('/api/home/relocate', 'POST', { target: dir, migrate: false });
    } catch (err) {
      toast('这个位置不能用：' + err.message, true);
      return;
    }

    var size = plan.bytes ? (plan.bytes / 1048576).toFixed(1) + ' MB' : '不到 1 MB';
    var where = plan.empty ? '目标目录是空的。' : '目标目录里已有内容，同名文件会被覆盖。';
    var msg = '把数据复制到：\n' + plan.target + '\n\n'
      + plan.files + ' 个文件 · ' + size + '\n' + where
      + '\n\n复制完会重启应用；旧目录原样保留，随时可以再改回来。';
    /* 站内深色确认框；弹层没加载时回退原生 confirm */
    var ok = window.siteConfirm
      ? await window.siteConfirm({ title: '迁移数据目录', message: msg, okText: '开始复制' })
      : window.confirm(msg);
    if (!ok) return;

    var btn = $('smHomeBtn');
    if (btn) { btn.disabled = true; btn.textContent = '复制中…'; }
    toast('正在复制到新目录，文件多时可能要几分钟…');

    var res;
    try {
      /* 复制可能几分钟：关掉 api 默认超时，别把还在复制报成失败 */
      res = await api('/api/home/relocate', 'POST', { target: dir, migrate: true }, { timeoutMs: 0 });
    } catch (err) {
      // 复制失败：数据目录没动，可以直接再来一次。
      toast('复制失败：' + err.message + '（数据目录没变）', true);
      if (btn) { btn.disabled = false; btn.textContent = '更改'; }
      return;
    }

    try {
      await bridge.setHome(res.target);
    } catch (err) {
      toast('数据已复制到新目录，但写配置失败：' + err.message, true);
      if (btn) { btn.disabled = false; btn.textContent = '更改'; }
      return;
    }

    if (res.db && String(res.db).indexOf('skipped') === 0) {
      // 索引没备成不影响用，但要说明白：新目录里首次打开会重建素材库索引。
      toast('已切换，素材库索引需要重建（' + String(res.db).slice(8) + '）');
    } else {
      toast('已切换到新目录，正在重启…');
    }
    setTimeout(function () { bridge.restart(); }, 900);
  }

  /* ------------------------------------------------------------ 安装包分发 */

  /* 全部来自 /api/dist（配置在数据目录的 distribution.json）。页面上不留第二份
     地址：换网盘 / 换提取码只改那个 JSON，刷新即生效。
     `ensure_file=1` 让后端在首次读取时把默认配置落成文件——用户想改时就有东西可改。 */
  var DIST = null;

  function loadDist() {
    var host = $('smDist');
    if (!host) return;
    if (DIST) { renderDist(); return; }
    host.innerHTML = '<div class="sm-row"><span>状态</span><b>正在读取…</b></div>';
    api('/api/dist?ensure_file=1').then(function (d) {
      DIST = d;
      renderDist();
    }).catch(function (err) {
      host.innerHTML = '<div class="sm-row"><span>状态</span><b>接口没响应：'
        + esc(err.message) + '</b></div>';
    });
  }

  function renderDist() {
    var host = $('smDist'), hint = $('smDistHint');
    if (!host || !DIST) return;
    var w = DIST.windows || {};
    /* 刻意不显示清单里的版本号、也不拿它跟本机比：这份清单是首次安装时用代码
       默认值生成的用户数据，升级不覆盖，永远停在装那一刻的版本。拿它做版本
       比较只会产生假警报（网盘其实早有新版）。这里只留静态、正确的信息，
       版本对照交给网盘里的实际文件——和下面的「更新」块一个口径。 */
    var rows = [
      ['提取码', w.passcode || '（不需要）'],
      ['共享目录', w.folder || '—'],
      ['配置文件', DIST.config_path || '—']
    ];
    host.innerHTML = rows.map(function (r) {
      return '<div class="sm-row"><span>' + esc(r[0]) + '</span><b>'
        + esc(r[1]) + '</b></div>';
    }).join('');

    if (hint) {
      /* 版本对照不看这张本地清单：它永不同步，比出来的「旧」是假警报。
         只校验链接可用，把版本判断交给网盘里的实际文件。 */
      hint.textContent = w.link
        ? '版本以网盘目录里的实际安装包为准；这里的清单只提供下载地址。'
        : '配置里没有可用的共享链接（share_url 必须 http/https）。';
    }
    var open = $('smDistOpen'), copy = $('smDistCopy');
    /* 按钮把链接挂在 dataset 上：点开走的是同一个值，「链接到底是什么」也能
       直接从 DOM 读出来核对（不用为了一次断言再去请求一遍接口）。 */
    if (open) { open.disabled = !w.link; open.dataset.link = w.link || ''; }
    if (copy) copy.disabled = !w.link;
    syncFade();
  }

  /* ---------------------------------------------------------------- 更新 */

  /* 更新分三步，界面只负责「把每一步的真相说出来」：
     ① 检查：问 `/api/update`（服务端已归一化 + 缓存，前端不自己算版本号，
        也不自己判渠道 —— 版本比较只有一处实现，见 app/update_check.py）；
     ② 取包：清单给了 direct 地址就由后端代下（流式 + 边下边算 sha256，校验过才
        落成正式文件名）；只给网盘地址时不假装能下，打开网盘让用户自己取；
     ③ 装上：安装包由用户双击运行 —— 壳不替人执行从网络下载回来的可执行文件。
     校验值全程可见可复制，所以「从网盘取回的那一份」也能和清单对上账。 */
  var UPD = { current: '', info: null, busy: '', message: '', job: null, timer: 0 };

  function desk() { return window.__TINGYIN_CANVAS_DESKTOP__ || null; }

  function why(e) { return (e && e.message) ? e.message : String(e || '未知错误'); }

  function mb(n) { return n ? (Number(n) / 1048576).toFixed(1) + ' MB' : ''; }

  function updEntry() {
    var files = (UPD.info && UPD.info.files) || [];
    return files.length ? files[0] : null;
  }

  /* 网盘那条：分享页只给人看，程序下不了，所以单独拎出来。 */
  function updNetdisk(entry) {
    var urls = (entry && entry.urls) || [];
    for (var i = 0; i < urls.length; i++) {
      if (urls[i] && urls[i].kind === 'netdisk') return urls[i];
    }
    return null;
  }

  function loadUpdate() {
    var sec = $('smUpdateSec');
    if (!sec) return;   // 浏览器/云端也能手动检查；下载安装仍只桌面壳
    sec.hidden = false;
    if (!UPD.current && desk() && desk().info) {
      desk().info().then(function (info) {
        if (info && info.version) { UPD.current = info.version; renderUpdate(); }
      }).catch(function () { /* 读不到版本就让「—」顶着，不影响检查更新 */ });
    }
    renderUpdate();
    /* 打开「关于」就顺手查一次（服务端有 6h 缓存，代价约等于零）。
       用户自己点「检查更新」时才 force 跳过缓存。 */
    if (!UPD.info && !UPD.busy) checkUpdateNow(0);
  }

  function renderUpdate() {
    var now = $('smUpdNow'), latest = $('smUpdLatest'), pkg = $('smUpdPkg');
    var hint = $('smUpdHint'), check = $('smUpdCheck'), get = $('smUpdGet');
    var verify = $('smUpdVerify'), copy = $('smUpdCopy');
    if (!now || !hint || !check || !get) return;

    var info = UPD.info || {};
    var entry = updEntry();
    var netdisk = updNetdisk(entry);
    var job = UPD.job || {};
    var done = job.state === 'done' && job.path;

    now.textContent = (UPD.current || info.current) ? 'v' + (UPD.current || info.current) : '—';
    var ed = $('smUpdEdition');
    if (ed) ed.textContent = ({ open: '开源版', internal: '内部版', cloud: '云端版' })[info.edition] || '—';
    var prow = $('smUpdPluginRow'), ptxt = $('smUpdPlugins');
    var pups = info.plugin_updates || [];
    if (prow && ptxt) {
      prow.hidden = !pups.length;
      ptxt.textContent = pups.map(function (u) {
        return u.name + ' ' + u.current + ' → ' + u.latest;
      }).join('；');
    }
    latest.textContent = info.latest ? ('v' + String(info.latest).replace(/^v/i, '')) : '—';
    pkg.textContent = entry && entry.name
      ? (entry.name + (entry.size ? '（' + mb(entry.size) + '）' : ''))
      : '—';
    if (pkg) pkg.title = (entry && entry.sha256) ? 'sha256 ' + entry.sha256 : '';

    /* 主按钮四态：检查中 → 下载中（带进度）→ 已下好（去文件夹）→ 可下载 */
    check.disabled = UPD.busy === 'check';
    get.hidden = !(info.available && (info.direct_url || netdisk)) && !done;
    if (UPD.busy === 'down') {
      var total = Number(job.total || (entry && entry.size) || 0);
      var got = Number(job.downloaded || 0);
      get.textContent = total
        ? '下载中 ' + (got / 1048576).toFixed(1) + '/' + (total / 1048576).toFixed(1) + ' MB'
        : '下载中 ' + (got / 1048576).toFixed(1) + ' MB';
    } else if (done) {
      get.textContent = '打开所在文件夹';
    } else {
      get.textContent = info.direct_url ? '下载更新包' : '从网盘下载';
    }
    /* 只给了网盘地址时，「核对」是唯一能证明「我下的这份对不对」的手段 */
    verify.hidden = !(entry && entry.sha256);
    copy.hidden = !(entry && entry.sha256);

    hint.textContent = UPD.message || defaultHint(info, netdisk, job);
    syncFade();
  }

  function defaultHint(info, netdisk, job) {
    if (!info.state) return '点「检查更新」向清单服务问一次。';
    if (info.state !== 'ok') return info.message || '这次没查成，稍后再试。';
    if (info.blocked_by_channel) return info.message;
    if (!info.available) return info.message || '已是最新版本。';
    if (job.state === 'running') return '正在下载并计算校验值，下完会自动核对。';
    if (job.state === 'error') return '下载失败：' + (job.message || '未知原因');
    if (job.state === 'done') {
      return '已下好并校验通过（' + mb(job.size) + '）。点「打开所在文件夹」，双击安装包即可，'
        + '安装器会自己关掉旧进程。';
    }
    if (netdisk && !info.direct_url) {
      return (info.notes ? info.notes + ' ' : '')
        + '这份包只给了网盘地址：点「从网盘下载」取回文件，再用「核对安装包」比一次 sha256。'
        + (netdisk.passcode ? '（提取码 ' + netdisk.passcode + '）' : '');
    }
    return (info.notes ? info.notes + ' ' : '') + '点「下载更新包」由本机后端取回并核对校验值。'
      + (info.rollback_hint ? ' ' + info.rollback_hint : '');
  }

  function checkUpdateNow(force) {
    if (UPD.busy) return;
    UPD.busy = 'check';
    UPD.message = '';
    renderUpdate();
    api('/api/update?force=' + (force ? 1 : 0) + '&_=' + Date.now()).then(function (data) {
      UPD.info = data || null;
      UPD.busy = '';
      /* 拿到的清单如果没有比本地新的版本，之前下好的包就不该再亮着 */
      if (!UPD.info || !UPD.info.available) { UPD.job = null; stopPoll(); }
      renderUpdate();
    }).catch(function (e) {
      UPD.busy = '';
      UPD.message = '检查更新失败：' + why(e);
      renderUpdate();
    });
  }

  function stopPoll() {
    if (UPD.timer) { clearInterval(UPD.timer); UPD.timer = 0; }
  }

  function pollDownload() {
    stopPoll();
    UPD.timer = setInterval(function () {
      api('/api/update/download?_=' + Date.now()).then(function (st) {
        UPD.job = st || null;
        if (st && (st.state === 'running' || st.state === 'idle')) { renderUpdate(); return; }
        stopPoll();
        UPD.busy = '';
        renderUpdate();
      }).catch(function () { stopPoll(); UPD.busy = ''; renderUpdate(); });
    }, 800);
  }

  function getPackage() {
    if (UPD.busy) return;
    var entry = updEntry();
    var job = UPD.job || {};
    if (job.state === 'done' && job.path) {
      /* 下好之后主按钮变成「去文件夹」：这里只定位，不替用户执行 exe */
      var bridge = desk();
      if (bridge && typeof bridge.revealPath === 'function') {
        bridge.revealPath(job.path).catch(function (e) {
          UPD.message = '打不开文件夹：' + why(e); renderUpdate();
        });
      }
      return;
    }
    var info = UPD.info || {};
    var netdisk = updNetdisk(entry);
    if (!info.direct_url) {
      if (!netdisk) { UPD.message = '清单里没有可用的下载地址'; renderUpdate(); return; }
      var d = desk();
      if (d && typeof d.openExternal === 'function') {
        d.openExternal(netdisk.url).then(function () {
          UPD.message = '已打开网盘：取回 ' + (entry && entry.name ? entry.name : '安装包')
            + '，再用「核对安装包」比 sha256。'
            + (netdisk.passcode ? '（提取码 ' + netdisk.passcode + '）' : '');
          renderUpdate();
        }).catch(function (e) {
          UPD.message = '打不开网盘：' + why(e) + '　地址：' + netdisk.url;
          renderUpdate();
        });
      } else {
        window.open(netdisk.url, '_blank', 'noopener');
      }
      return;
    }
    UPD.busy = 'down';
    UPD.job = { state: 'running', downloaded: 0, total: (entry && entry.size) || 0 };
    UPD.message = '';
    renderUpdate();
    api('/api/update/download', 'POST', { name: (entry && entry.name) || '' }).then(function (st) {
      UPD.job = st || null;
      if (st && st.state === 'done') {
        UPD.busy = '';
        renderUpdate();
        return;
      }
      pollDownload();
    }).catch(function (e) {
      UPD.busy = '';
      UPD.job = { state: 'error', message: why(e) };
      UPD.message = '下载没能开始：' + why(e);
      renderUpdate();
    });
  }

  /* 核对：让用户挑一份本地文件（多半是从网盘下回来的），和后端算的 sha256 比 */
  function verifyPackage() {
    var entry = updEntry();
    var bridge = desk();
    if (!entry || !entry.sha256 || !bridge || typeof bridge.pickFiles !== 'function') return;
    bridge.pickFiles({ multiple: false, extensions: ['exe', 'msi'] }).then(function (picked) {
      var path = (picked && picked[0]) || '';
      if (!path) return null;
      UPD.message = '正在计算校验值…';
      renderUpdate();
      return api('/api/update/verify', 'POST', { path: path, name: entry.name })
        .then(function (res) {
          UPD.message = (res && res.message ? res.message : '核对完成')
            + (res && res.sha256 ? '（实际 ' + String(res.sha256).slice(0, 12) + '…）' : '');
          renderUpdate();
        });
    }).catch(function (e) {
      UPD.message = '核对失败：' + why(e);
      renderUpdate();
    });
  }

  function copySha() {
    var entry = updEntry();
    if (!entry || !entry.sha256) return;
    copyText(entry.sha256)
      .then(function () { toast('校验值已复制，可粘贴到命令行比对'); })
      .catch(function (err) { toast(err.message, true); });
  }

  /* ------------------------------------------------------------- MCP 状态 */

  function fmtTime(ms) {
    if (!ms) return '';
    var d = new Date(Number(ms));
    var pad = function (n) { return n < 10 ? '0' + n : String(n); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function renderTools(data) {
    var host = $('mcpToolList');
    if (!host) return;
    var rows = data.tools || [];
    var writes = rows.filter(function (t) { return t.write; }).length;
    setCount('mcpToolCount', rows.length + ' 个' + (data.read_only
      ? '（只读：' + data.write_count + ' 个写工具已隐藏）'
      : '，其中 ' + writes + ' 个会改画布'));
    host.innerHTML = rows.map(function (t) {
      return '<span class="mcp-tool' + (t.write ? ' write' : '') + '" title="'
        + esc(t.description || '') + '">' + esc(t.name) + '</span>';
    }).join('') || '<span class="mcp-tool">没有可用工具</span>';
  }

  function renderMcp() {
    var data = state.mcp;
    if (!data || !$('mcpPanel')) return;
    var on = !!data.enabled;
    $('mcpPanel').classList.toggle('is-on', on);
    $('mcpState').textContent = on ? '已开启' : '已关闭';
    $('mcpMode').textContent = data.read_only ? '只读' : '可写';
    $('mcpMode').className = 'mcp-badge' + (data.read_only ? '' : ' write');
    $('mcpSub').textContent = on
      ? (data.read_only
        ? '外面的 AI 现在能连进来读画布；要让它改画布，关掉下面的「只读模式」。'
        : '外面的 AI 现在能连进来读写画布；内置助手改画布前会先问你确认范围。')
      : '关闭时端点回 404，外面连不上。打开即生效，不用重启。';

    $('mcpSwitch').checked = on;
    $('mcpReadOnly').checked = !!data.read_only;
    $('mcpLan').checked = !!data.allow_lan;

    $('mcpUrl').textContent = data.url || '—';
    $('mcpToken').textContent = (state.tokenShown && state.plain)
      ? state.plain : (data.token || '—');
    $('mcpTokenToggle').textContent = state.tokenShown ? '隐藏' : '显示';
    $('mcpSnippet').textContent = data.snippet || '—';

    renderTools(data);

    var st = data.stats || {};
    $('mcpLast').innerHTML = st.calls
      ? '已经接过 <b>' + st.calls + '</b> 次调用（失败 ' + (st.errors || 0) + ' 次），上次 '
        + esc(fmtTime(st.last_at)) + ' 调了 <code>' + esc(st.last_tool || '') + '</code>'
        + (st.last_client ? '，来源 ' + esc(st.last_client) : '') + '。'
      : '还没有外部调用过。工具表与 stdio 模式共用同一份（'
        + '<code>scripts/listening_bridge.py</code>），客户端不支持 http 时可以让它直接起 '
        + '<code>' + esc(data.stdio_command || 'python scripts/listening_bridge.py mcp') + '</code>。';
    syncFade();
  }

  /* ------------------------------------------------------- AI 助手管理 */
  /* 与画布面板（canvas-agent.js）的齿轮读写同一份 data/agents.json：
     这里不复制 Key，也不另开一套字段——只把 REST 接口搬到一个全局能到的地方。 */

  function agMsg(text, bad) {
    var el = $('smAgMsg');
    if (el) {
      el.textContent = text || '';
      el.className = 'sm-ag-msg' + (bad ? ' bad' : '');
    }
    if (text && bad) toast(text, true);
  }

  function agModelCount(a) {
    var opts = (a && a.model_options) || [];
    return opts.length || ((a && a.models) || []).length;
  }

  /* ---- 厂商卡：数据全部来自 `/api/agents/vendors`（服务端把厂商表与网页站点表配上）----
     页面这里不认识任何厂商 id / 域名 / 地址，只认两种**接法**：
       - `openai`：填这家给的地址 + Key，按 token 扣费（卡片标「需积分」）；
       - `webchat`：用本机已登录的网页账号，不填 Key、不扣积分（「免积分」）。
     加一家厂商 / 一个网页站点都是服务端加一条数据，这里不用改。 */
  var AG_MODE_OPENAI = 'openai';
  var AG_MODE_WEB = 'webchat';
  /* 本机命令行 agent：不填地址与 Key，工具仍在画布这一侧执行。
     它单独一种接法，因为计费口径与前两种都不同（用 CLI 自己的账号额度）。 */
  var AG_MODE_CLI = 'cli';

  function agVendors() { return state.agVendors || []; }

  function agVendor(id) {
    var rows = agVendors();
    var want = String(id || '');
    for (var i = 0; i < rows.length; i++) { if (rows[i].id === want) return rows[i]; }
    for (var j = 0; j < rows.length; j++) { if (rows[j].custom) return rows[j]; }
    return null;
  }

  function agModeOf(card, mode) {
    var rows = (card && card.modes) || [];
    var want = String(mode || '');
    for (var i = 0; i < rows.length; i++) { if (rows[i].mode === want) return rows[i]; }
    return rows[0] || null;
  }

  async function loadAgVendors(force) {
    if (!force && agVendors().length) return state.agVendors;
    try {
      var d = await api('/api/agents/vendors');
      state.agVendors = (d && d.vendors) || [];
      state.agVendorError = ((d && d.errors) || [])[0] || '';
    } catch (err) {
      state.agVendors = [];
      state.agVendorError = String((err && err.message) || err);
    }
    return state.agVendors;
  }

  /* 老配置没有 vendor 字段：按 type / site / 地址反推，编辑时才能高亮回原来那张卡。 */
  function agGuessPick(a) {
    var type = String((a && a.type) || '').toLowerCase();
    var rows = agVendors();
    var i, j, modes;
    /* 本机 CLI 助手：vendor 可能是空的（老配置），按 type 直接认回那张卡，
       否则会掉进「自定义」表单，用户看到一堆跟他无关的地址与 Key 输入框。 */
    if (type === 'cli-agent' || type === 'cli_agent' || type === 'codex-cli' || type === 'codex_cli') {
      return { vendor: 'local-cli', mode: AG_MODE_CLI };
    }
    if ((a && a.vendor) && agVendor(a.vendor)) {
      return { vendor: a.vendor, mode: type.slice(-4) === '-web' ? AG_MODE_WEB : AG_MODE_OPENAI };
    }
    var site = String((a && a.site) || '');
    for (i = 0; i < rows.length; i++) {
      modes = rows[i].modes || [];
      for (j = 0; j < modes.length; j++) {
        if (modes[j].mode !== AG_MODE_WEB) continue;
        if ((site && modes[j].site === site) || (!site && type === modes[j].agent_type)) {
          return { vendor: rows[i].id, mode: AG_MODE_WEB };
        }
      }
    }
    var base = String((a && a.base_url) || '').trim().replace(/\/+$/, '');
    if (base) {
      for (i = 0; i < rows.length; i++) {
        modes = rows[i].modes || [];
        for (j = 0; j < modes.length; j++) {
          if (modes[j].mode !== AG_MODE_OPENAI) continue;
          if (String(modes[j].base_url || '').replace(/\/+$/, '') === base) {
            return { vendor: rows[i].id, mode: AG_MODE_OPENAI };
          }
        }
      }
    }
    /* 地址对不上任何一家 = 自定义；Type 是 -web 却认不出站点时也退回自定义，别把
       用户丢进一个没有对应选项的表单。 */
    return { vendor: 'custom', mode: AG_MODE_OPENAI };
  }

  /* 新建时的默认：**头一张有 OpenAI 接口的厂商**（2026-12-13 用户口径「默认是第一个
     智谱 GLM 或 DeepSeek API」）。此前按「免积分优先」会默认落到本机 CLI，用户点开
     新建助手就想填 Key 走接口，却先看到一个要先去终端登录的选项。
     网页版接法仍然排除（2026-12-09 起不在这栏里建）；本机 CLI 与自定义兜底。 */
  function agDefaultPick() {
    var rows = agVendors();
    var i, j;
    for (i = 0; i < rows.length; i++) {
      if (rows[i].custom) continue;
      var modes = rows[i].modes || [];
      for (j = 0; j < modes.length; j++) {
        if (modes[j].mode === AG_MODE_OPENAI) return { vendor: rows[i].id, mode: modes[j].mode };
      }
    }
    var first = rows[0] || null;
    if (!first) return { vendor: 'custom', mode: AG_MODE_OPENAI };
    var firstModes = (first.modes || []).filter(function (m) { return m.mode !== AG_MODE_WEB; });
    return { vendor: first.id, mode: (firstModes[0] || {}).mode || AG_MODE_OPENAI };
  }

  function agVendorLinks(v) {
    var out = [];
    if (v && v.console) {
      out.push('<a href="' + esc(v.console) + '" target="_blank" rel="noreferrer noopener">控制台</a>');
    }
    if (v && v.signup) {
      out.push('<a href="' + esc(v.signup) + '" target="_blank" rel="noreferrer noopener">邀请码注册</a>');
    }
    if (v && v.docs) {
      out.push('<a href="' + esc(v.docs) + '" target="_blank" rel="noreferrer noopener">文档</a>');
    }
    return out.join('<span>·</span>');
  }

  function agTag(mode) {
    var credits = !!(mode && mode.credits);
    return '<i class="sm-ag-tag ' + (credits ? 'pay' : 'free') + '">'
      + esc((mode && mode.badge) || (credits ? '需积分' : '免积分')) + '</i>';
  }

  /* 卡片上的两个徽标直接回答「要不要积分」：一家两种都支持时两个都挂上。 */
  function agVendorTags(card) {
    var free = false, pay = false;
    (card.modes || []).forEach(function (m) {
      /* 网页版接法已藏（2026-12-09）：豆包那种只剩 webchat 的厂商，徽标不该
         再宣传「免积分」——用户选了它却发现没有可选接法。 */
      if (m.mode === AG_MODE_WEB) return;
      if (m.credits) pay = true; else free = true;
    });
    return (free ? '<i class="sm-ag-tag free">免积分</i>' : '')
      + (pay ? '<i class="sm-ag-tag pay">需积分</i>' : '');
  }

  function agPaintVendorOptions() {
    var grid = $('smAgVendorGrid');
    if (!grid) return;
    var d = state.agDraft || {};
    var rows = agVendors();
    grid.innerHTML = rows.map(function (v) {
      var on = String(d.vendor || '') === v.id;
      return '<button type="button" class="sm-ag-vcard' + (on ? ' on' : '')
        + (v.custom ? ' is-custom' : '') + '" data-ag-vendor="' + esc(v.id) + '">'
        + '<span class="sm-ag-vav" data-tone="' + esc(v.tone || 'info') + '">' + esc(v.abbr || 'LL') + '</span>'
        + '<span class="sm-ag-vmain"><b>' + esc(v.label || v.id) + agVendorTags(v) + '</b>'
        + '<small>' + esc(v.desc || '') + '</small>'
        + '<i class="sm-ag-vlinks">' + (agVendorLinks(v) || (v.local ? '<b>本机</b>' : '')) + '</i></span>'
        + '</button>';
    }).join('') || '<p class="sm-ag-note">读不到厂商清单：' + esc(state.agVendorError || '还没有配置') + '</p>';
    var hint = $('smAgVendorHint');
    if (hint) {
      hint.textContent = state.agVendorError || (rows.length
        ? '接法一律走厂商的 OpenAI 接口：填 Key、按量计费；'
          + '「本机 CLI」用这台机器上装的助理，不按 token 扣费。'
        : '');
    }
  }

  /* 同一家有两种接法时，这一排决定走哪条；只有一种也照常显示，免得用户
     以为「这家只能这么连」。徽标沿用卡片那套，颜色一致。
     2026-12-09 用户口径「AI助手还是隐藏网页版，默认用OpenAPI」：网页版接法
     不再出现在新建/换接法的选项里（默认永远落 OpenAI 接口）；只有编辑一条
     已经是 -web 的旧助手时才放行它自己那条，否则那份配置就没法改了。 */
  function agPaintModes() {
    var box = $('smAgModeGrid');
    if (!box) return;
    var d = state.agDraft || {};
    var card = agVendor(d.vendor);
    var modes = (card && card.modes) || [];
    if (d.mode !== AG_MODE_WEB) {
      modes = modes.filter(function (m) { return m.mode !== AG_MODE_WEB; });
    }
    box.innerHTML = modes.map(function (m) {
      /* 进程型接法带 status（这台机器上装没装、在哪）：装在哪不该让人猜，
         路径放 title，列表里只留一句结论。 */
      var st = m.status || null;
      var tip = st ? (st.found ? '已找到：' + st.path : '没找到可执行文件，先安装：' + st.hint) : '';
      return '<button type="button" class="sm-ag-mode' + (m.mode === d.mode ? ' on' : '') + '"'
        + ' data-ag-mode="' + esc(m.mode) + '"'
        + (tip ? ' title="' + esc(tip) + '"' : '') + '>'
        + '<b>' + esc(m.label || m.mode) + agTag(m)
        + (m.mode === d.mode ? '<i class="sm-ag-tag cur">当前</i>' : '') + '</b>'
        + '<small>' + esc(m.note || '') + '</small>'
        + (st ? '<small>' + esc(st.found ? '已检测到可执行文件'
          : '未检测到：先跑 ' + st.hint) + '</small>' : '')
        + '</button>';
    }).join('');
  }

  /* 地址与预设型号按接法预填：换厂商时强制刷新（那是另一家的地址与型号），
     只是切接法时只在空着的时候补——用户手填过的别覆盖。
     型号框必须和地址一起换：只换地址会把上一家的型号带过去，测的时候把 A 家型号
     发给 B 家地址（智谱的型号配 DeepSeek 的地址，报 400）。 */
  function agFillFromMode(mode, force) {
    if (!mode || mode.mode !== AG_MODE_OPENAI) return;
    var box = $('smAgBase');
    var d = state.agDraft || {};
    if (box && (force || !(box.value || '').trim())) {
      box.value = mode.base_url || '';
      d.base_url = box.value;
    }
    var mb = $('smAgModels');
    if (mb && (force || !(mb.value || '').trim())) {
      var preset = (mode.models || []).slice();
      mb.value = preset.join(', ');
      d.models = preset.slice();
      d.autoModels = preset.slice();
    }
  }

  function agAutoName(card, mode) {
    if (!card) return '';
    mode = mode || {};
    return mode.mode === AG_MODE_WEB ? (mode.label || '网页版助手')
      : mode.mode === AG_MODE_CLI ? (mode.label || '本机 CLI')
      : (card.custom ? '新助手' : (card.label || '新助手') + ' 接口');
  }

  /* 换一家：默认落到 OpenAI 接口（2026-12-09 网页版接法已藏，别再被选中）。 */
  function agPickVendor(vendorId) {
    var d = state.agDraft || {};
    var card = agVendor(vendorId);
    if (!card) return;
    var prevCard = agVendor(d.vendor);
    var prevAuto = agAutoName(prevCard, agModeOf(prevCard, d.mode) || {});
    var nameBox = $('smAgName');
    var curName = String((nameBox && nameBox.value) || '').trim();
    var keepCustomName = !!curName && curName !== prevAuto && curName !== d.autoName;
    var changed = !!d.vendor && d.vendor !== card.id;
    d.vendor = card.id;
    d.mode = '';
    var modes = (card.modes || []).filter(function (m) { return m.mode !== AG_MODE_WEB; });
    for (var i = 0; i < modes.length; i++) {
      if (!modes[i].credits) { d.mode = modes[i].mode; break; }
    }
    if (!d.mode) d.mode = (modes[0] || {}).mode || '';
    agFillFromMode(agModeOf(card, AG_MODE_OPENAI), true);
    /* 换厂商就得把上一条的型号清单、目录与 Key 都作废，否则会勾到别人家的东西 */
    state.agCatalog = [];
    state.agRecommended = '';
    state.agShowAll = false;
    agSetFetchHint('');
    if (changed) {
      var keyBox = $('smAgKey');
      if (keyBox) {
        keyBox.value = '';
        keyBox.placeholder = d.id ? '换了厂商，原 Key 不沿用；要重新填写' : '尚未设置';
      }
      d.has_key = false;
      d.provider_ref = '';
      d.model_ref = '';
      if (d.id) d._vendorChanged = true;
      /* 同步清掉上一家厂商留下的脏草稿，免得切栏回来把上一家地址/模型/Key 盖回来 */
      clearDirtyFields(['smAgBase', 'smAgModels', 'smAgKey', 'smAgCliModel', 'smAgCliExec', 'smAgCliArgs']);
      if (!keepCustomName) clearDirtyFields(['smAgName']);
    }
    if (d.mode === AG_MODE_CLI) {
      /* 切到本机 CLI 时清掉上一家 OpenAI 厂商的型号（避免 glm-5.3-flash 带进 CLI 模型框） */
      if (changed) {
        d.models = [];
        d.cli_id = agDefaultCliId();
        d.exec = '';
        d.cli_args = '';
        if ($('smAgCliModel')) $('smAgCliModel').value = '';
        if ($('smAgCliExec')) $('smAgCliExec').value = '';
        if ($('smAgCliArgs')) $('smAgCliArgs').value = '';
      } else if (!d.cli_id) {
        d.cli_id = agDefaultCliId();
      }
    }
    if (keepCustomName) {
      d.autoName = '';
    } else {
      var cliItem = d.mode === AG_MODE_CLI ? agCliOf(d.cli_id) : null;
      var name = (cliItem && cliItem.label) || agAutoName(card, agModeOf(card, d.mode) || {});
      d.name = name;
      d.autoName = name;
      if (nameBox) nameBox.value = name;
    }
    agApplyMode();
  }

  /* 只改「还没被人改过」的显示名：新建时按卡片 + 接法给个能直接用的名字。 */
  function agFillAutoName(card) {
    var d = state.agDraft || {};
    if (d.id) return;
    var box = $('smAgName');
    var cur = String((box && box.value) || '').trim();
    if (cur && cur !== d.autoName && cur !== agAutoName(card, agModeOf(card, d.mode) || {})) return;
    var name = agAutoName(card, agModeOf(card, d.mode) || {});
    d.name = name;
    d.autoName = name;
    if (box) box.value = name;
  }

  function agPickMode(modeId) {
    var d = state.agDraft || {};
    var card = agVendor(d.vendor);
    var mode = agModeOf(card, modeId);
    if (!mode) return;
    d.mode = mode.mode;
    if (mode.mode === AG_MODE_WEB) d.site = mode.site || d.site || '';
    agFillFromMode(mode, false);
    agFillAutoName(card);
    agApplyMode();
  }

  function agApplyMode() {
    var d = state.agDraft || {};
    var card = agVendor(d.vendor);
    var mode = agModeOf(card, d.mode);
    d.mode = mode ? mode.mode : d.mode;
    agPaintVendorOptions();
    agPaintModes();
    agPaintForm();
    /* 预设里没有对话型号（如 A2A Fans 只声明了生图型号）：模型框留空，
       明说去「拉取模型」，别让用户存一条必然测不通的助手（§13.7）。 */
    if (mode && mode.mode === AG_MODE_OPENAI) {
      var mb = $('smAgModels');
      if (mb && !(mb.value || '').trim() && !(state.agCatalog || []).length) {
        agSetFetchHint('这家预设没有对话型号。点「拉取模型」取真实清单，'
          + '或直接在「模型」里手填型号名。');
      }
    }
  }

  function renderAgentList() {
    var box = $('smAgList');
    if (!box) return;
    var rows = state.agents || [];
    if (!rows.length) {
      box.innerHTML = '<p class="sm-hint">还没有助手。点右上角「新建助手」：'
        + '选一家厂商、填 Key，走它的 OpenAI 接口按量计费。</p>';
      return;
    }
    box.innerHTML = rows.map(function (a) {
      var n = agModelCount(a);
      var kind = String(a.type || '').toLowerCase();
      var isWeb = kind.slice(-4) === '-web';
      /* 本机 CLI 与接口接法在列表里必须长得不一样：它没有地址、不按 token 计费，
         以前一律套「OpenAI 接口 · 需积分 ·（未填地址）」，看着像配置漏填了。 */
      var isCli = kind === 'cli-agent';
      var dead = a.enabled === false;
      /* 接法被撤（豆包网页版 2026-12-13）或开源包剔了驱动：配置还在，但跑不动。
         以前它照样显示「网页版 · 免积分」，用户点开对话才收到「未知的助手类型」。 */
      var retired = a.supported === false;
      var tested = !!a.tested_at && a.last_test_ok !== false;
      var failed = !!a.tested_at && a.last_test_ok === false;
      /* 徽标先回答「要不要积分」，再回答「测没测过」：网页版没有「测试连接」
         这一步（能不能用取决于本机窗口登没登录），挂个永远「未测试」的灰标只会误导。 */
      var pinned = String((a.models || [])[0] || '');
      var badge = retired ? '接法已移除'
        : isWeb ? '网页版 · 免积分'
        : isCli ? '本机 CLI · 免积分'
        : 'OpenAI 接口 · 需积分';
      var sub = retired
        ? '这个接法已从 AI 助手里撤掉（只剩接口型）：删掉这条，或新建一个走 OpenAI 接口的助手'
        : isWeb
        ? ('仅用于提示词框的 AI 扩写 / 润色（画布助手与任务台不可选） · 本机账号 '
          + (a.account ? String(a.account).slice(0, 8) : '未选')
          + ' · 站点 ' + String(a.site || '')
          + (a.web_session_reuse === false ? ' · 每轮新对话' : ' · 复用会话'))
        : isCli
          /* 「可选 N 个」是 CLI 自己声明的清单条数，不等于账号都能用——别写成
             「N 个可用」。真正用哪个由「用 XXX / CLI 默认档」这一半回答。 */
          ? ('本机 CLI · 用 ' + (pinned ? pinned : 'CLI 默认档')
             + (n ? ' · 清单里有 ' + n + ' 个可选' : ''))
          : ((a.base_url || '（未填地址）') + (n ? ' · ' + n + ' 个模型' : ' · 未设模型'));
      return '<div class="sm-ag-card' + (dead || retired ? ' off' : '') + '">'
        + '<div class="sm-ag-main">'
        + '<div class="sm-ag-name"><b>' + esc(a.name || a.id) + '</b>'
        + '<span class="sm-ag-badge' + (retired ? ' off' : '') + '">' + esc(badge) + '</span>'
        + (retired ? '' : isWeb ? '' : '<span class="sm-ag-badge ' + (tested ? 'ok' : failed ? 'bad' : 'wait') + '">'
          + (tested ? '已测试' : failed ? '最近测试失败' : '未测试 · 对话里隐藏') + '</span>')
        + (dead ? '<span class="sm-ag-badge off">已停用</span>' : '')
        + '</div>'
        + '<code>' + esc(sub) + '</code>'
        + '</div>'
        + '<div class="sm-ag-acts">'
        + '<button class="sm-mini" type="button" data-ag-edit="' + esc(a.id) + '">编辑</button>'
        + (retired ? '' : '<button class="sm-mini" type="button" data-ag-test="' + esc(a.id) + '">测试</button>')
        + '<button class="sm-mini" type="button" data-ag-del="' + esc(a.id) + '">删除</button>'
        + '</div></div>';
    }).join('');
  }

  /* ------------------------------------------------------------ 画布工具 */

  function tlKindLabel(kind) {
    switch (String(kind || '')) {
      case 'image': return '图片';
      case 'upscale': return '放大 / 高清';
      case 'video-generic': return '视频';
      case 'video-h3': return '视频（H3）';
      case 'audio': return '音频';
      default: return kind || '应用';
    }
  }

  async function loadToolLinks() {
    var box = $('smToolList');
    if (!box) return;
    if (!(state.toolLinks || []).length) box.innerHTML = '<p class="sm-hint">读取中…</p>';
    try {
      var d = await api('/api/tool-links');
      state.toolLinks = (d && d.slots) || [];
      /* 渠道清单单独取：读不到就只给「跟随画布」一个选项，不挡整个面板 */
      try { state.tlChannels = await api('/api/exec-channels'); }
      catch (e) { state.tlChannels = null; }
      state.tlHealth = state.tlHealth || {};
      renderToolLinks();
    } catch (err) {
      if (box) box.innerHTML = '<p class="sm-hint">读取失败：' + esc(err.message) + '</p>';
    }
  }

  function tlRow(slotId) {
    return (state.toolLinks || []).filter(function (x) { return x.id === slotId; })[0] || {};
  }

  /* 画布那边有一份缓存：不刷新的话，同一个页面里右键还是旧的说明 */
  function refreshCanvasLinks() {
    if (window.__toolLinks && window.__toolLinks.refresh) {
      try { window.__toolLinks.refresh().catch(function () { }); } catch (e) { }
    }
  }

  function tlGroupLabel(group) {
    switch (String(group || '')) {
      case 'image.upscale': return '图片右键 → AI 图像工具 → 超分高清…';
      case 'image.mask': return '图片右键 → AI 图像工具（蒙版工作室）';
      case 'image.tools': return '图片右键 → 我的工具';
      case 'video.tools': return '视频右键 → 视频工具';
      default: return '';
    }
  }

  function tlOptionHtml(row, item) {
    var current = (row.app && row.app.id) || '';
    var extra = [];
    if (item.kind) extra.push(tlKindLabel(item.kind));
    /* 显示厂商名而不是执行端 id：`comfy-local` 会让人以为只能跑本机 */
    if (item.provider_label || item.provider) extra.push(item.provider_label || item.provider);
    if (item.unavailable) extra.push(item.unavailable);
    var tail = extra.length ? ' · ' + extra.join(' · ') : '';
    return '<option value="' + esc(item.id) + '"' + (item.id === current ? ' selected' : '') + '>'
      + esc(item.label) + esc(tail) + '</option>';
  }

  function tlChannelName(cid) {
    var chans = (state.tlChannels && state.tlChannels.channels) || [];
    var hit = chans.filter(function (c) { return c && c.id === cid; })[0];
    return hit ? (hit.name || hit.id) : cid;
  }

  /* 渠道下拉：跟随画布 / 随机可用 / 各条 ComfyUI 渠道（后面带上它现在挂的机器）。
     外部 API 与浏览器渠道没有 ComfyUI 节点，工具跑不了，所以不列。 */
  function tlChannelOptions(row) {
    var cur = row.channel || '';
    var out = '<option value=""' + (cur ? '' : ' selected') + '>跟随画布（节点钉的那台，没有就全局默认）</option>'
      + '<option value="any"' + (cur === 'any' ? ' selected' : '') + '>随机可用（谁闲给谁）</option>';
    var chans = (state.tlChannels && state.tlChannels.channels) || [];
    var seen = false;
    chans.forEach(function (c) {
      if (!c || !c.id || c.protocol !== 'comfyui') return;
      if (c.id === cur) seen = true;
      var nodes = (c.live_nodes || []).map(function (n) { return n.label || n.url; }).filter(Boolean);
      out += '<option value="' + esc(c.id) + '"' + (c.id === cur ? ' selected' : '') + '>'
        + esc(c.name || c.id) + esc(nodes.length ? ' · ' + nodes.join(' / ') : ' · 没有可用节点')
        + '</option>';
    });
    if (cur && cur !== 'any' && !seen) {
      out += '<option value="' + esc(cur) + '" selected>' + esc(cur) + '（这个渠道已经不在了）</option>';
    }
    return out;
  }

  /* 体检结论：一台机器一块，说清「可以跑 / 跑不了」与缺什么、怎么补。 */
  function tlHealthHtml(h) {
    if (!h) return '';
    if (h.pending) {
      return '<div class="sm-tl-health pending">正在体检…（要向每台机器拉节点表，远程机器可能要几秒）</div>';
    }
    if (h.error) {
      return '<div class="sm-tl-health"><div class="sm-tl-hitem error"><b>体检没跑成</b><span>'
        + esc(h.error) + '</span></div></div>';
    }
    var rows = (h.machines || []).map(function (m) {
      var bad = (m.items || []).filter(function (i) { return i.level !== 'ok'; }).map(function (i) {
        return '<div class="sm-tl-hitem ' + esc(i.level) + '"><b>' + esc(i.title) + '</b>'
          + (i.detail ? '<span>' + esc(i.detail) + '</span>' : '')
          + ((i.steps || []).length
            ? '<ol>' + i.steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>'
            : '')
          + '</div>';
      }).join('');
      return '<div class="sm-tl-machine"><div class="sm-tl-mhead"><b>' + esc(m.label || m.key) + '</b>'
        + '<span>' + esc(m.url || '') + '</span>'
        + '<em class="' + (m.ok ? 'ok' : 'bad') + '">' + (m.ok ? '可以跑' : '跑不了') + '</em></div>'
        + (bad || '<div class="sm-tl-hitem ok">节点齐、模型齐。</div>') + '</div>';
    }).join('');
    if (!rows) {
      rows = '<div class="sm-tl-machine"><div class="sm-tl-mhead"><em class="bad">这个渠道下没有可用节点</em></div></div>';
    }
    return '<div class="sm-tl-health">' + rows + '</div>';
  }

  function tlRowHtml(row) {
    var app = row.app || {};
    var opts = '<option value=""' + (row.bound ? '' : ' selected') + '>未绑定（画布上不出现这条入口）</option>';
    (row.options || []).forEach(function (item) {
      if (!item || !item.id) return;
      opts += tlOptionHtml(row, item);
    });
    var notes = [];
    if (!row.bound) {
      notes.push('未绑定：画布上不会出现这个入口。用自己的工作流就选它（先导进应用库）。');
    } else if (row.missing) {
      notes.push('⚠ 关联的应用「' + (app.id || '') + '」已经不在了（被删或改名）：选一个，或恢复默认。');
    } else if (app.unavailable) {
      notes.push('⚠ 现在指向的「' + (app.label || app.id) + '」' + app.unavailable
        + '：仍按它会跑，但建议换一个或恢复默认。');
    } else {
      notes.push('现在跑：' + (app.label || app.id) + '（' + tlKindLabel(app.kind) + ' · ' + (app.id || '') + '）');
    }
    if (row.tiers && row.tiers.length) {
      var factor = row.tiers_kind === 'factor';
      notes.push('跑之前会问' + (factor ? '放大倍数：' : '目标长边：')
        + row.tiers.map(function (v) {
          return factor ? String(v).replace(/^x/i, '×') : (v + 'px');
        }).join(' / ')
        + '（落到应用的 ' + row.tiers_param + ' 参数）');
    }
    notes.push('跑在：' + (row.channel
      ? (row.channel === 'any' ? '随机可用（谁闲给谁）' : tlChannelName(row.channel))
      : '跟随画布（节点钉的那台，没有就全局默认）'));
    if (row.bound && row.source === 'user') {
      notes.push('这条是你改过的；出厂默认：' + (row.default || '不绑定'));
    }
    return ''
      + '<div class="sm-tl" data-tl="' + esc(row.id) + '">'
      + '  <div class="sm-tl-head"><b>' + esc(row.label) + '</b>'
      + (row.custom ? '<span class="sm-tl-tag">自定义</span>' : '')
      + '    <span class="sm-tl-entry">' + esc(row.entry || tlGroupLabel(row.group)) + '</span></div>'
      + '  <div class="sm-tl-row">'
      + '    <select class="sm-tl-sel" data-tl-slot="' + esc(row.id) + '" aria-label="'
      + esc(row.label) + ' 关联应用">' + opts + '</select>'
      + '    <button class="btn ghost" type="button" data-tl-reset="' + esc(row.id) + '"'
      + '      title="回出厂默认：' + esc(row.default || '未绑定') + '">恢复默认</button>'
      + (row.custom
        ? '    <button class="btn ghost" type="button" data-tl-edit="' + esc(row.id) + '">编辑</button>'
          + '    <button class="btn ghost danger" type="button" data-tl-del="' + esc(row.id) + '">删除</button>'
        : '')
      + '  </div>'
      + '  <div class="sm-tl-row">'
      + '    <select class="sm-tl-sel sm-tl-ch" data-tl-ch="' + esc(row.id) + '" aria-label="'
      + esc(row.label) + ' 跑在哪个渠道">' + tlChannelOptions(row) + '</select>'
      + '    <button class="btn ghost" type="button" data-tl-health="' + esc(row.id) + '"'
      + (row.bound ? '' : ' disabled') + '>体检这些机器</button>'
      + '  </div>'
      + '  <p class="sm-tl-note">' + notes.map(esc).join('<br>') + '</p>'
      + tlHealthHtml((state.tlHealth || {})[row.id])
      + '</div>';
  }

  function renderToolLinks() {
    var box = $('smToolList');
    if (!box) return;
    wireToolNew();
    var rows = state.toolLinks || [];
    if (!rows.length) {
      box.innerHTML = '<p class="sm-hint">这份配置里没有工具联动清单（workflows/_spec/tool_links.json）。</p>';
      return;
    }
    box.innerHTML = rows.map(tlRowHtml).join('');
    if (state.tlWired) return;
    state.tlWired = true;
    box.addEventListener('change', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var sel = t.closest('[data-tl-slot]');
      if (sel) { saveToolLink(sel.getAttribute('data-tl-slot'), sel.value); return; }
      var ch = t.closest('[data-tl-ch]');
      if (ch) saveToolChannel(ch.getAttribute('data-tl-ch'), ch.value);
    });
    box.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var reset = t.closest('[data-tl-reset]');
      if (reset) { saveToolLink(reset.getAttribute('data-tl-reset'), null); return; }
      var health = t.closest('[data-tl-health]');
      if (health) { checkToolHealth(health.getAttribute('data-tl-health')); return; }
      var edit = t.closest('[data-tl-edit]');
      if (edit) { openCustomForm(edit.getAttribute('data-tl-edit')); return; }
      var del = t.closest('[data-tl-del]');
      if (del) deleteCustomSlot(del.getAttribute('data-tl-del'));
    });
  }

  /* 「＋ 新增自定义工具」只挂一次：按钮在页签骨架里，重渲染不换它 */
  function wireToolNew() {
    if (state.tlNewWired) return;
    var btn = $('smTlNew');
    if (!btn) return;
    state.tlNewWired = true;
    btn.addEventListener('click', function () { openCustomForm(''); });
  }

  /* appId 传 null = 恢复出厂（后端按「删掉覆盖」处理，不是写空串关掉入口）。 */
  async function saveToolLink(slotId, appId) {
    var row = tlRow(slotId);
    var want = appId;
    if (appId === null) want = row.default || '';
    try {
      var d = await api('/api/tool-links', 'POST', { slot: slotId, app: want || '' });
      state.toolLinks = (d && d.slots) || state.toolLinks;
      delete (state.tlHealth || {})[slotId];      /* 换了应用，旧体检结论作废 */
      renderToolLinks();
      refreshCanvasLinks();
      toast(appId === null
        ? '「' + (row.label || slotId) + '」已恢复默认'
        : (want ? '「' + (row.label || slotId) + '」已换成 ' + want : '「' + (row.label || slotId) + '」已关闭'));
    } catch (err) {
      toast('没改成：' + err.message, true);
      loadToolLinks();
    }
  }

  async function saveToolChannel(slotId, channelId) {
    var row = tlRow(slotId);
    try {
      var d = await api('/api/tool-links/channel', 'POST', { slot: slotId, channel: channelId || '' });
      state.toolLinks = (d && d.slots) || state.toolLinks;
      delete (state.tlHealth || {})[slotId];      /* 换了渠道，旧体检结论作废 */
      renderToolLinks();
      refreshCanvasLinks();
      toast('「' + (row.label || slotId) + '」' + (channelId
        ? '现在跑在：' + (channelId === 'any' ? '随机可用' : tlChannelName(channelId))
        : '改回跟随画布'));
    } catch (err) {
      toast('没改成：' + err.message, true);
      loadToolLinks();
    }
  }

  /* 现场体检：这条工具绑的应用，在所选渠道的每台机器上能不能跑。
     远程机器要拉整份节点表，所以按一下查一次，不在打开面板时自动跑。 */
  async function checkToolHealth(slotId) {
    state.tlHealth = state.tlHealth || {};
    state.tlHealth[slotId] = { pending: true };
    renderToolLinks();
    try {
      state.tlHealth[slotId] = await api('/api/tool-links/health', 'POST', { slot: slotId });
    } catch (err) {
      state.tlHealth[slotId] = { error: err.message };
    }
    renderToolLinks();
  }

  /* ------------------------------ 自定义工具 ------------------------------ */

  function tlGroupOptions(accept, current) {
    var rows = accept === 'video'
      ? [['video.tools', '视频右键 → 视频工具']]
      : [['image.upscale', '图片右键 → AI 图像工具 → 超分高清…（放大倍数档）'],
         ['image.tools', '图片右键 → 我的工具']];
    return rows.map(function (r) {
      return '<option value="' + esc(r[0]) + '"' + (r[0] === current ? ' selected' : '') + '>'
        + esc(r[1]) + '</option>';
    }).join('');
  }

  function tlTierValuesText(tiers) {
    if (!tiers) return '';
    return (tiers.kind === 'factor' ? (tiers.values || []) : (tiers.sides || [])).join(',');
  }

  function tlTiersFromForm() {
    var param = (($('smTlTierParam') || {}).value || '').trim();
    var raw = ((($('smTlTierValues') || {}).value) || '').split(',')
      .map(function (s) { return s.trim(); }).filter(Boolean);
    if (!param) return null;
    var kind = (($('smTlTierKind') || {}).value) === 'factor' ? 'factor' : 'long_side';
    /* 倍数档留空 = 按应用声明现取（推荐）：同一份选项只有应用那一处，
       不会出现「这里写 x2、应用只认 2」的坏单。 */
    if (kind === 'factor') return raw.length
      ? { kind: kind, param: param, values: raw }
      : { kind: kind, param: param };
    if (!raw.length) return null;
    var sides = raw.filter(function (s) { return /^\d+$/.test(s); }).map(Number);
    return sides.length ? { kind: kind, param: param, sides: sides } : null;
  }

  function openCustomForm(slotId) {
    var box = $('smTlForm');
    if (!box) return;
    var row = slotId ? tlRow(slotId) : {};
    var accept = row.accept === 'video' ? 'video' : 'image';
    var tiers = row.tiers || {};
    box.hidden = false;
    box.innerHTML = ''
      + '<div class="sm-tl-formhead"><b>' + (slotId ? '编辑自定义工具' : '新增自定义工具') + '</b>'
      + '  <button class="btn ghost" type="button" id="smTlFormClose">收起</button></div>'
      + '<div class="sm-tl-grid">'
      + '  <label><span>名字（最多 24 个字）</span>'
      + '    <input id="smTlName" maxlength="24" placeholder="例如：我的视频放大" value="' + esc(row.label || '') + '"></label>'
      + '  <label><span>处理哪种素材</span><select id="smTlAccept">'
      + '    <option value="image"' + (accept === 'image' ? ' selected' : '') + '>图片</option>'
      + '    <option value="video"' + (accept === 'video' ? ' selected' : '') + '>视频</option>'
      + '  </select></label>'
      + '  <label><span>出现在哪个菜单</span><select id="smTlGroup">'
      + tlGroupOptions(accept, row.group || '') + '</select></label>'
      + '  <label><span>菜单里的说明（可选）</span>'
      + '    <input id="smTlTip" maxlength="80" placeholder="灰字那句，写不写都行" value="' + esc(row.tip || '') + '"></label>'
      + '  <label><span>档位参数名（可选）</span>'
      + '    <input id="smTlTierParam" placeholder="应用里那个参数名，如 upscale_factor" value="' + esc(tiers.param || '') + '"></label>'
      + '  <label><span>档位形态</span><select id="smTlTierKind">'
      + '    <option value="long_side"' + (tiers.kind === 'factor' ? '' : ' selected') + '>长边（像素）</option>'
      + '    <option value="factor"' + (tiers.kind === 'factor' ? ' selected' : '') + '>倍数（原样字符串）</option>'
      + '  </select></label>'
      + '  <label><span>档位取值（可选，逗号分隔）</span>'
      + '    <input id="smTlTierValues" placeholder="留空 = 按应用声明的选项（推荐）；也可填 2,4 或 2048,4096" value="' + esc(tlTierValuesText(tiers)) + '"></label>'
      + '</div>'
      + '<p class="sm-hint">保存后它会出现在下面列表里：再在那一行选「关联应用」就能用。'
      + '   档位只有应用真的声明了那个参数名才会问；没声明就不问、也不传（执行器对未知参数是 400）。</p>'
      + '<div class="sm-acts"><button class="btn primary" type="button" id="smTlSave" data-id="'
      + esc(slotId || '') + '">保存</button></div>';
    var close = $('smTlFormClose');
    if (close) close.addEventListener('click', function () { box.hidden = true; });
    var acc = $('smTlAccept');
    if (acc) acc.addEventListener('change', function () {
      var g = $('smTlGroup');
      if (g) g.innerHTML = tlGroupOptions(acc.value === 'video' ? 'video' : 'image', '');
    });
    var save = $('smTlSave');
    if (save) save.addEventListener('click', function () {
      saveCustomSlot(save.getAttribute('data-id') || '');
    });
    var name = $('smTlName');
    if (name) { try { name.focus(); } catch (e) { } }
  }

  async function saveCustomSlot(slotId) {
    var name = (($('smTlName') || {}).value || '').trim();
    var accept = (($('smTlAccept') || {}).value) === 'video' ? 'video' : 'image';
    var body = {
      id: slotId || '',
      label: name,
      accept: accept,
      group: (($('smTlGroup') || {}).value) || '',
      tip: (($('smTlTip') || {}).value || '').trim(),
      tiers: tlTiersFromForm()
    };
    try {
      var d = await api('/api/tool-links/slots', 'POST', body);
      state.toolLinks = (d && d.slots) || state.toolLinks;
      var form = $('smTlForm');
      if (form) form.hidden = true;
      renderToolLinks();
      refreshCanvasLinks();
      toast(slotId ? '已更新「' + name + '」' : '已新增「' + name + '」：在它那一行选一个应用就能用');
    } catch (err) {
      toast('没保存成：' + err.message, true);
    }
  }

  async function deleteCustomSlot(slotId) {
    var row = tlRow(slotId);
    var msg = '删除自定义工具「' + (row.label || slotId) + '」？它在画布上的入口会一起消失。';
    var ok = window.siteConfirm
      ? await window.siteConfirm({ title: '删除自定义工具', message: msg, danger: true })
      : window.confirm(msg);
    if (!ok) return;
    try {
      var d = await api('/api/tool-links/slots/' + encodeURIComponent(slotId), 'DELETE');
      state.toolLinks = (d && d.slots) || state.toolLinks;
      delete (state.tlHealth || {})[slotId];
      renderToolLinks();
      refreshCanvasLinks();
      toast('已删除「' + (row.label || slotId) + '」');
    } catch (err) {
      toast('没删掉：' + err.message, true);
    }
  }

  async function loadAgents() {
    var box = $('smAgList');
    if (box && !(state.agents || []).length) box.innerHTML = '<p class="sm-hint">读取中…</p>';
    try {
      var d = await api('/api/agents');
      state.agents = (d && d.agents) || [];
      renderAgentList();
      /* 厂商卡跟助手清单一起取：点「新建 / 编辑」时表单得立刻有卡，不再等一次往返 */
      loadAgVendors(true).then(function () {
        var sec = $('smAgEditSec');
        if (sec && !sec.hidden) agApplyMode();
      }).catch(function () { /* 读不到厂商：表单里会写出原因，仍可手填地址 */ });
    } catch (err) {
      state.agents = [];
      if (box) box.innerHTML = '<p class="sm-hint">读取失败：' + esc(err.message) + '</p>';
    }
  }

  function showAgentForm(id) {
    clearDirty('pipelines');
    var rows = state.agents || [];
    var a = id ? rows.filter(function (x) { return x.id === id; })[0] : null;
    /* 草稿只放「表单里的东西」：厂商与接法是两个草稿字段（vendor / mode），
       接法决定露出哪一块字段——两边都是数据（见 agApplyMode）。 */
    state.agDraft = a ? Object.assign({}, a) : { id: '', name: '', autoName: '',
      vendor: '', mode: '', site: '', account: '', base_url: '', models: [],
      enabled: true, capabilities: { read: true, write: true, delete: false },
      has_key: false, key_hint: '' };
    var sec = $('smAgEditSec'), list = $('smAgList');
    if (!sec) return;
    sec.hidden = false;
    if (list) list.hidden = true;
    var d = state.agDraft;
    $('smAgEditTitle').textContent = a ? ('编辑 · ' + (a.name || a.id)) : '新建助手';
    $('smAgEditSub').textContent = a
      ? '改完保存即可。想换接法就换一张卡，下面字段跟着切。'
      : '选一家厂商：默认走它的 OpenAI 接口，填 Key 后画布助手与任务台都能用。';
    agMsg('');
    /* 厂商卡可能还没到（刚打开设置就点新建）：取回来再按草稿画卡片与字段。
       已经有缓存时这里是同步继续，不闪。 */
    loadAgVendors().then(function () {
      var pick = a ? agGuessPick(a) : agDefaultPick();
      d.vendor = d.vendor || pick.vendor;
      d.mode = a ? pick.mode : (d.mode || pick.mode);
      var caps = d.capabilities || {};
      if ($('smAgName')) $('smAgName').value = d.name || '';
      if ($('smAgBase')) $('smAgBase').value = String(d.base_url || '');
      if ($('smAgModels')) $('smAgModels').value = (d.models || []).join(', ');
      if ($('smAgCliModel')) $('smAgCliModel').value = (d.mode === AG_MODE_CLI && (d.models || [])[0]) || '';
      if ($('smAgCliExec')) $('smAgCliExec').value = String(d.exec || '');
      if ($('smAgCliArgs')) $('smAgCliArgs').value = String(d.cli_args || '');
      if (d.mode === AG_MODE_CLI) {
        var tLow = String(d.type || '').toLowerCase();
        d.cli_id = d.cli_id || ((tLow === 'codex-cli' || tLow === 'codex_cli') ? 'codex'
          : (d.exec ? 'custom' : agDefaultCliId()));
      }
      /* 温度三态：null = 不发送（输入框留空）；没存过的新助手默认 0.7 */
      if ($('smAgTemp')) $('smAgTemp').value = d.temperature == null ? (a ? '' : '0.7') : d.temperature;
      if ($('smAgMaxTokens')) $('smAgMaxTokens').value = d.max_tokens ? d.max_tokens : '';
      /* 换助手就得把上一条的型号清单清掉，否则会勾到别人家的型号 */
      state.agCatalog = [];
      state.agRecommended = '';
      state.agShowAll = false;
      agSetFetchHint('');
      var hint = d.has_key ? ('已保存 ' + (d.key_hint || '••••') + '，留空不修改') : '尚未设置';
      if ($('smAgKey')) {
        $('smAgKey').value = '';
        $('smAgKey').placeholder = hint;
      }
      $('smAgRead').checked = caps.read !== false;
      $('smAgWrite').checked = caps.write !== false;
      $('smAgDelete').checked = !!caps.delete;
      $('smAgEnabled').checked = d.enabled !== false;
      /* 网页会话复用：老配置没有这个字段，按新默认开（与后端 sites 表一致）。 */
      if ($('smAgWcReuse')) $('smAgWcReuse').checked = d.web_session_reuse !== false;
      /* 「测试连接」显不显示由接法决定（见 agPaintForm），这里不再重复设一次：
         同一件事两处写，早晚会有一处忘了改。 */
      if (!a) {
        agFillAutoName(agVendor(d.vendor));
        /* 新建时按接法把地址与预设型号填上：用户只剩「贴 Key」这一步 */
        agFillFromMode(agModeOf(agVendor(d.vendor), d.mode), true);
      }
      agApplyMode();
      if ($('smAgName')) $('smAgName').focus();
    });
  }

  /* 接法决定露出哪一块：OpenAI 接口看地址 / Key / 型号，网页版看账号，CLI 看型号名。
     这里只切显隐，不重建 DOM——重建会把刚填的显示名冲掉。
     三段互斥：同一时刻只有被选中的那条接法的字段可见，保存也只按它组 payload。 */
  function agPaintForm() {
    var d = state.agDraft || {};
    var card = agVendor(d.vendor);
    var mode = agModeOf(card, d.mode) || {};
    var kind = mode.mode || AG_MODE_OPENAI;
    if ($('smAgApiSec')) $('smAgApiSec').hidden = kind !== AG_MODE_OPENAI;
    if ($('smAgCliSec')) $('smAgCliSec').hidden = kind !== AG_MODE_CLI;
    if ($('smAgCliGuide')) $('smAgCliGuide').hidden = kind !== AG_MODE_CLI;
    if ($('smAgWcSec')) $('smAgWcSec').hidden = kind !== AG_MODE_WEB;
    /* 「测试连接」：网页版不露——它能不能用取决于本机窗口登没登录，用那条接法自己的
       「检查登录」验，挂一个必然测不通的按钮只会误导。OpenAI 接口新建时还没有 id，
       走不了 /{id}/test，也先不露；**本机 CLI 两态都露**（新建走 test-draft）：
       它最常见的失败是「没登录 / 型号不带额度」，而原因只有测一次才拿得到。 */
    if ($('smAgTest')) {
      $('smAgTest').hidden = kind === AG_MODE_WEB;
    }
    if (kind === AG_MODE_CLI) {
      if (!d.cli_id) d.cli_id = agDefaultCliId();
      var box = $('smAgCliModel');
      if (box && !(box.value || '').trim() && d.id && (d.models || []).length) box.value = d.models[0];
      agPaintCliGrid(d);
      agPaintCliModels(d);
      agPaintCliGuide(mode, d);
      var adv = $('smAgCliAdv');
      if (adv && (d.cli_id === 'custom' || String(d.exec || '').trim() || String(d.cli_args || '').trim())) {
        adv.open = true;
      }
    }
    if (kind === AG_MODE_WEB) agPaintWcAccounts();
    if (kind === AG_MODE_OPENAI) agPaintModelBox();
  }

  function agCliCatalog() {
    if (Array.isArray(state.agCliCatalog) && state.agCliCatalog.length) return state.agCliCatalog;
    var card = agVendor('local-cli');
    var mode = agModeOf(card, AG_MODE_CLI) || {};
    return Array.isArray(mode.cli_catalog) ? mode.cli_catalog : [];
  }

  function agCliOf(cliId) {
    var list = agCliCatalog();
    var want = String(cliId || '').trim().toLowerCase();
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id || '').toLowerCase() === want) return list[i];
    }
    return list[0] || null;
  }

  function agDefaultCliId() {
    var list = agCliCatalog();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id !== 'custom' && list[i].status && list[i].status.found) return list[i].id;
    }
    return (list[0] && list[0].id) || 'codebuddy';
  }

  function agPickCli(cliId) {
    var d = state.agDraft || {};
    var prev = agCliOf(d.cli_id);
    var next = agCliOf(cliId);
    if (!next) return;
    var changed = d.cli_id !== next.id;
    d.cli_id = next.id;
    var nameBox = $('smAgName');
    var curName = String((nameBox && nameBox.value) || '').trim();
    var isAuto = !curName || curName === d.autoName || curName === '本机 CLI'
      || (prev && curName === prev.label);
    if (isAuto && nameBox) {
      nameBox.value = next.label;
      d.name = next.label;
      d.autoName = next.label;
    }
    if (changed) {
      if (typeof stopCliWatch === 'function') stopCliWatch();
      d.models = [];
      if ($('smAgCliModel')) $('smAgCliModel').value = '';
      if (next.id !== 'custom') {
        d.exec = '';
        d.cli_args = '';
        if ($('smAgCliExec')) $('smAgCliExec').value = '';
        if ($('smAgCliArgs')) $('smAgCliArgs').value = '';
      }
      var adv = $('smAgCliAdv');
      if (adv) adv.open = next.id === 'custom';
      agMsg('');
    }
    agPaintForm();
  }

  function agPaintCliGrid(d) {
    var grid = $('smAgCliGrid');
    if (!grid) return;
    var list = agCliCatalog();
    var curId = String((d && d.cli_id) || agDefaultCliId());
    grid.innerHTML = list.map(function (c) {
      var st = c.status || {};
      var stateCls = c.id === 'custom' ? 'cust' : (st.found ? 'ok' : (st.broken ? 'warn' : 'miss'));
      var stateTxt = c.id === 'custom' ? '任意命令'
        : (st.found ? '已检测到' : (st.broken ? '包不完整' : '未安装'));
      var tip = st.path ? ('路径：' + st.path) : (st.reason || c.install || c.desc || '');
      return '<button type="button" class="sm-ag-clicard' + (c.id === curId ? ' on' : '') + '"'
        + ' data-ag-cli="' + esc(c.id) + '" title="' + esc(tip) + '">'
        + '<span class="sm-ag-cli-av">' + esc(c.abbr || 'CL') + '</span>'
        + '<span class="sm-ag-cli-info">'
        + '<b>' + esc(c.label) + '<i class="sm-ag-cli-st ' + stateCls + '">' + stateTxt + '</i></b>'
        + '<small>' + esc(c.desc || '') + '</small>'
        + '</span></button>';
    }).join('');
  }

  /* 本机 CLI 的模型候选来自后端 `model_options`：除了 datalist，再画一排可点胶囊，
     第一颗永远是「自动（CLI 默认）」，点一下即填，不必背型号名。 */
  function agPaintCliModels(d) {
    var list = $('smAgCliModels');
    var chips = $('smAgCliChips');
    var cli = agCliOf(d && d.cli_id);
    var rows = (cli && Array.isArray(cli.model_options) && cli.model_options.length)
      ? cli.model_options
      : ((d && d.model_options) || []);
    if (list) {
      list.innerHTML = rows.map(function (m) {
        return '<option value="' + esc(m.name) + '">' + esc(m.label || m.name) + '</option>';
      }).join('');
    }
    if (chips) {
      var curVal = String(($('smAgCliModel') && $('smAgCliModel').value) || '').trim();
      var html = '<button type="button" class="sm-cli-chip' + (!curVal ? ' on' : '') + '"'
        + ' data-ag-cli-model="">自动（CLI 默认）</button>';
      html += rows.slice(0, 10).map(function (m) {
        var on = curVal && curVal.toLowerCase() === String(m.name || '').toLowerCase();
        return '<button type="button" class="sm-cli-chip' + (on ? ' on' : '') + '"'
          + ' data-ag-cli-model="' + esc(m.name) + '" title="' + esc(m.name) + '">'
          + esc(m.label || m.name) + '</button>';
      }).join('');
      chips.innerHTML = html;
    }
  }

  /* 本机 CLI 的交互动作区：不再堆三段纯文字文档，直接给「打开终端登录 / 一键安装 / 测试连接」
     按钮 + 当前状态与路径，点完就能跑通。 */
  function agPaintCliGuide(mode, d) {
    var box = $('smAgCliGuide');
    if (!box) return;
    var cli = agCliOf(d && d.cli_id);
    if (!cli) {
      var g = (mode && mode.guide) || {};
      box.innerHTML = '<p class="sm-ag-guide-path">' + esc(g.exe || g.install || '') + '</p>';
      return;
    }
    var st = cli.status || {};
    var isCustom = cli.id === 'custom';
    var html = '<div class="sm-cli-bar">';
    if (isCustom) {
      html += '<b>自定义命令行工具</b><span class="sm-cli-badge cust">填命令即用</span>';
    } else if (st.found) {
      html += '<b>' + esc(cli.label) + '</b><span class="sm-cli-badge ok">已检测到可执行文件</span>';
    } else if (st.broken) {
      html += '<b>' + esc(cli.label) + '</b><span class="sm-cli-badge warn">安装不完整，需重装</span>';
    } else {
      html += '<b>' + esc(cli.label) + '</b><span class="sm-cli-badge miss">本机未安装</span>';
    }
    if (cli.docs) {
      html += '<a class="sm-cli-doc" href="' + esc(cli.docs) + '" target="_blank" rel="noreferrer noopener">官方文档 ↗</a>';
    }
    html += '</div>';
    if (cli.login_note) {
      html += '<p>' + esc(st.broken && st.reason ? st.reason : cli.login_note) + '</p>';
    }
    html += '<div class="sm-cli-acts">';
    if (!isCustom && st.found && cli.login) {
      html += '<button type="button" class="btn ghost sm-mini-btn" data-ag-cli-launch="login">联动终端扫码登录</button>'
        + '<button type="button" class="btn ghost sm-mini-btn" data-ag-cli-copy="' + esc(cli.login) + '">复制登录命令</button>';
    } else if (!isCustom && !st.found && cli.install) {
      html += '<button type="button" class="btn ghost sm-mini-btn" data-ag-cli-launch="install">'
        + (st.broken ? '打开终端重装' : '打开终端安装') + '</button>'
        + '<button type="button" class="btn ghost sm-mini-btn" data-ag-cli-copy="' + esc(cli.install) + '">复制安装命令</button>';
    }
    html += '<button type="button" class="btn ghost sm-mini-btn" data-ag-cli-test="1">立即测试连接</button>';
    html += '</div>';
    if (cliWatch.active && cliWatch.cliId === cli.id) {
      html += '<div class="sm-cli-watch' + (cliWatch.ok ? ' ok' : '') + '">'
        + '<span class="sm-cli-watch-dot" aria-hidden="true"></span>'
        + '<span class="sm-cli-watch-txt">' + esc(cliWatch.text || '') + '</span>'
        + (cliWatch.ok ? ''
          : '<button type="button" class="btn ghost sm-mini-btn" data-ag-cli-watch-stop="1">停止等待</button>')
        + '</div>';
    }
    if (st.path) {
      html += '<p class="sm-ag-guide-path' + (st.broken ? ' bad' : '') + '">'
        + (st.broken ? '残留脚本：' : '可执行文件：') + '<code>' + esc(st.path) + '</code></p>';
    } else if (!isCustom && cli.install) {
      html += '<p class="sm-ag-guide-path bad">安装命令：<code>' + esc(cli.install) + '</code></p>';
    }
    if (d && d.id && d.last_test_ok === false && !(cliWatch.active && cliWatch.ok)) {
      html += '<p class="sm-ag-guide-path bad">上次测试没通过'
        + (d.last_test_model ? '（当时测的型号 <code>' + esc(d.last_test_model) + '</code>）' : '')
        + '：先点「联动终端扫码登录」或切换「自动（CLI 默认）」再测一次。</p>';
    }
    box.innerHTML = html;
  }

  /* 联动终端自动检测：弹完终端后后台按间隔探测登录态 / 安装状态，
     扫码或安装完成即自动打通并停表；切工具 / 关弹窗 / 点停止都会干净回收。 */
  var cliWatch = { active: false, timer: 0, token: 0, cliId: '', action: '', ok: false, text: '' };
  function stopCliWatch(keepBanner) {
    if (cliWatch.timer) { clearTimeout(cliWatch.timer); cliWatch.timer = 0; }
    cliWatch.token += 1;
    if (!keepBanner) {
      var was = cliWatch.active;
      cliWatch.active = false;
      cliWatch.ok = false;
      cliWatch.text = '';
      if (was && state.agDraft) {
        var mode = agModeOf(agVendor(state.agDraft.vendor), state.agDraft.mode) || {};
        agPaintCliGuide(mode, state.agDraft);
      }
    }
  }
  function repaintCliWatch() {
    if (!state.agDraft) return;
    var mode = agModeOf(agVendor(state.agDraft.vendor), state.agDraft.mode) || {};
    agPaintCliGuide(mode, state.agDraft);
  }
  function startCliLoginWatch(cli) {
    stopCliWatch();
    var tok = ++cliWatch.token;
    var stepHint = (cli.id === 'codebuddy' || cli.id === 'workbuddy' || cli.id === 'claude')
      ? '在终端输入 /login 完成扫码/账号登录' : '按终端提示完成扫码/账号登录';
    cliWatch.active = true;
    cliWatch.cliId = cli.id;
    cliWatch.action = 'login';
    cliWatch.ok = false;
    cliWatch.text = '已联动终端：请' + stepHint + '，页面正在自动检测打通（第 1 次探测中）…';
    repaintCliWatch();
    var round = 0;
    var maxRounds = 36;
    var probe = async function () {
      if (tok !== cliWatch.token || !state.agDraft) return;
      round += 1;
      cliWatch.text = '等待终端登录完成 · 自动检测中（' + round + '/' + maxRounds + '）…';
      repaintCliWatch();
      var d = state.agDraft || {};
      var model = agFormModel();
      try {
        var out;
        if (d.id && !agFormDirty()) {
          out = await api('/api/agents/' + encodeURIComponent(d.id) + '/test', 'POST', { model: model });
        } else {
          out = await api('/api/agents/test-draft', 'POST', {
            type: 'cli-agent',
            cli_id: String(d.cli_id || cli.id || 'codebuddy'),
            exec: String(($('smAgCliExec') && $('smAgCliExec').value) || '').trim(),
            cli_args: String(($('smAgCliArgs') && $('smAgCliArgs').value) || '').trim(),
            model: model
          });
        }
        if (tok !== cliWatch.token) return;
        if (out && out.ok) {
          cliWatch.ok = true;
          cliWatch.text = '✓ 终端登录已打通（' + (out.model || model || 'CLI 默认档')
            + (out.latency_ms ? ' · ' + out.latency_ms + 'ms' : '') + '）';
          if (state.agDraft) state.agDraft.last_test_ok = true;
          stopCliWatch(true);
          repaintCliWatch();
          agMsg(agTestText(out, model, 'CLI 默认档'), false);
          if (d.id) await loadAgents();
          return;
        }
      } catch (e) { /* 尚未登录完或启动中，下一轮继续测 */ }
      if (tok !== cliWatch.token) return;
      if (round >= maxRounds) {
        stopCliWatch();
        agMsg('自动检测已等待 3 分钟：终端完成登录后，随时点「立即测试连接」即可。');
        return;
      }
      cliWatch.timer = setTimeout(probe, 5000);
    };
    cliWatch.timer = setTimeout(probe, 4000);
  }
  function startCliInstallWatch(cli) {
    stopCliWatch();
    var tok = ++cliWatch.token;
    cliWatch.active = true;
    cliWatch.cliId = cli.id;
    cliWatch.action = 'install';
    cliWatch.ok = false;
    cliWatch.text = '已打开安装终端，页面正在自动检测安装完成…';
    repaintCliWatch();
    var round = 0;
    var maxRounds = 45;
    var poll = async function () {
      if (tok !== cliWatch.token || !state.agDraft) return;
      round += 1;
      try {
        var out = await api('/api/agents/cli/catalog');
        if (tok !== cliWatch.token) return;
        state.agCliCatalog = (out && out.clis) || [];
        var now = agCliOf(cli.id);
        if (now && now.status && now.status.found) {
          cliWatch.ok = true;
          cliWatch.text = '✓ 已检测到 ' + now.label + ' 安装完成，现在可点「联动终端扫码登录」';
          stopCliWatch(true);
          agPaintForm();
          agMsg('已检测到 ' + now.label + ' 安装完成，可直接点「联动终端扫码登录」');
          return;
        }
      } catch (e) { /* 继续等 */ }
      if (tok !== cliWatch.token) return;
      if (round >= maxRounds) {
        stopCliWatch();
        agMsg('等待安装检测已超时，装完后点「重新检测」即可。');
        return;
      }
      cliWatch.timer = setTimeout(poll, 4000);
    };
    cliWatch.timer = setTimeout(poll, 4000);
  }

  async function rescanCliCatalog() {
    var btn = $('smAgCliRescan');
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '检测中…'; }
    try {
      var out = await api('/api/agents/cli/catalog');
      state.agCliCatalog = (out && out.clis) || [];
      var found = state.agCliCatalog.filter(function (c) { return c.status && c.status.found; }).length;
      agPaintForm();
      agMsg('已重新检测本机 CLI：找到 ' + found + ' 个可用工具');
    } catch (err) {
      agMsg('检测失败：' + ((err && err.message) || err), true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prev; }
    }
  }

  async function launchCliTerminal(action) {
    var d = state.agDraft || {};
    var cli = agCliOf(d.cli_id);
    if (!cli) return;
    try {
      var out = await api('/api/agents/cli/launch', 'POST', { cli_id: cli.id, action: action });
      if (action === 'install') {
        agMsg('已打开系统终端执行安装（' + (out.command || cli.install) + '），装完后页面会自动检测');
        startCliInstallWatch(cli);
      } else {
        agMsg('已联动终端（' + (out.command || cli.login) + '）：完成扫码/账号登录后，页面会自动检测打通');
        startCliLoginWatch(cli);
      }
    } catch (err) {
      agMsg('未能自动打开终端：' + ((err && err.message) || err), true);
    }
  }

  function copyCliCmd(cmd) {
    if (!cmd) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmd).then(function () {
        agMsg('已复制命令：' + cmd);
      }, function () { agMsg('复制失败，请手动复制：' + cmd, true); });
    } else {
      agMsg('请手动复制命令：' + cmd);
    }
  }

  /* 网页版用哪个站点，由「接法」那条数据说了算（`mode.site`），这里不写站名。 */
  function agSiteId() {
    var d = state.agDraft || {};
    var mode = agModeOf(agVendor(d.vendor), d.mode) || {};
    return String(mode.site || d.site || '');
  }

  /* 网页版账号：首次用到才拉，取回来再画一次。站点换了缓存就作废。 */
  async function loadAgWc(force) {
    var site = agSiteId();
    if (!site) { state.agWc = { site: '', rows: [] }; return state.agWc; }
    if (!force && state.agWc && state.agWc.site === site) return state.agWc;
    try {
      var d = await api('/api/webchat/accounts?site=' + encodeURIComponent(site));
      state.agWc = { site: d.site || site, rows: d.accounts || [] };
    } catch (err) {
      state.agWc = { site: site, rows: [], error: String((err && err.message) || err) };
    }
    return state.agWc;
  }

  function agPaintWcAccounts() {
    var sel = $('smAgWcAccount'), hint = $('smAgWcHint');
    if (!sel) return;
    var site = agSiteId();
    var wc = (state.agWc && state.agWc.site === site) ? state.agWc : null;
    if (!wc) {
      sel.innerHTML = '<option value="">正在读取账号…</option>';
      loadAgWc(true).then(function () {
        if (agSiteId() === site) agPaintWcAccounts();
      });
      return;
    }
    var rows = wc.rows || [];
    var cur = String((state.agDraft && state.agDraft.account) || (rows[0] && rows[0].id) || '');
    var picked = rows.filter(function (r) { return r.id === cur; })[0] || null;
    sel.innerHTML = rows.length
      ? rows.map(function (r) {
        return '<option value="' + esc(r.id) + '"' + (r.id === cur ? ' selected' : '') + '>'
          + esc(r.name)
          + (r.logged === true ? ' · 已登录' : r.logged === false ? ' · 未登录' : '')
          + '</option>';
      }).join('')
      : '<option value="">（还没有账号）</option>';
    if (state.agDraft) state.agDraft.account = cur;
    if (hint) {
      hint.textContent = wc.error || (!rows.length
        ? '还没有账号：点「＋ 新建账号」，再打开登录窗口扫码。'
        : picked && picked.logged === true
          ? '这个账号已登录，保存后就能直接对话。'
          : picked && picked.logged === false
            ? '这个账号还没登录：点「打开登录窗口」扫码，登录后点「检查登录」。'
            : '还没探测过登录态：点「检查登录」。');
    }
    if ($('smAgWcOpen')) $('smAgWcOpen').disabled = !picked;
    if ($('smAgWcCheck')) $('smAgWcCheck').disabled = !picked;
  }

  async function agWcAction(kind) {
    var d = state.agDraft || {};
    var site = agSiteId();
    var id = String(d.account || '');
    if (!site) { agMsg('这条接法没指定站点，先换一张厂商卡', true); return; }
    if (!id) { agMsg('先新建或选一个本机账号', true); return; }
    try {
      if (kind === 'new') {
        var made = await api('/api/webchat/accounts', 'POST', { site: site, name: '' });
        d.account = String(made.id || '');
        await loadAgWc(true);
        agPaintWcAccounts();
        agMsg('账号已建好：点「打开登录窗口」扫码');
        return;
      }
      agMsg(kind === 'open' ? '正在打开登录窗口…' : '正在检查登录…');
      var out = kind === 'open'
        ? await api('/api/webchat/accounts/' + encodeURIComponent(id) + '/open', 'POST', { site: site })
        : await api('/api/webchat/accounts/' + encodeURIComponent(id) + '/probe', 'POST', { site: site });
      await loadAgWc(true);
      agPaintWcAccounts();
      if (out && out.logged === true) agMsg('已登录：可以保存并开始对话了');
      else if (kind === 'open') agMsg('窗口已打开：在那个窗口里登录，登录后再点「检查登录」');
      else agMsg('还没登录：点「打开登录窗口」扫码', true);
    } catch (err) {
      agMsg(String((err && err.message) || err), true);
    }
  }

  function hideAgentForm() {
    stopCliWatch();
    clearDirty('pipelines');
    var sec = $('smAgEditSec'), list = $('smAgList');
    if (sec) sec.hidden = true;
    if (list) list.hidden = false;
    state.agDraft = null;
    agMsg('');
  }

  function collectAgentForm() {
    var d = state.agDraft || {};
    var card = agVendor(d.vendor) || {};
    var mode = agModeOf(card, d.mode) || {};
    var kind = mode.mode || AG_MODE_OPENAI;
    var payload = {
      name: ($('smAgName').value || '').trim()
        || (mode.label || card.label || '新助手'),
      /* 记下连的是哪一家：编辑时高亮回原来那张卡，列表也能一眼看出接法 */
      vendor: card.id || '',
      capabilities: {
        read: !!($('smAgRead') && $('smAgRead').checked),
        write: !!($('smAgWrite') && $('smAgWrite').checked),
        delete: !!($('smAgDelete') && $('smAgDelete').checked)
      },
      enabled: !!($('smAgEnabled') && $('smAgEnabled').checked)
    };
    /* 关联「模型接入」的旧数据：原样带回引用，别因为表单里没有这两项就把关联清掉 */
    if (d.provider_ref) payload.provider_ref = d.provider_ref;
    if (d.model_ref) payload.model_ref = d.model_ref;
    /* 换过厂商且没重填 Key：别把上一家的 Key 悄悄留给这一家（测起来是另一家报 401/400） */
    if (d.id && d._vendorChanged && !String(($('smAgKey') && $('smAgKey').value) || '').trim()) {
      payload.api_key = '__clear__';
    }
    if (kind === AG_MODE_WEB) {
      /* 网页版没有地址 / Key / 型号名：models 只放一个占位，列表里才不是「未设模型」。 */
      payload.type = mode.agent_type || (String(mode.site) + '-web');
      payload.site = String(mode.site || d.site || '');
      payload.account = ($('smAgWcAccount') ? String($('smAgWcAccount').value || '') : '')
        || String(d.account || '');
      payload.web_session_reuse = !($('smAgWcReuse') && !$('smAgWcReuse').checked);
      payload.base_url = '';
      payload.models = [mode.label || '网页版'];
      return payload;
    }
    if (kind === AG_MODE_CLI) {
      /* 本机 CLI：支持 CodeBuddy / WorkBuddy / Claude / Codex / Gemini / OpenCode / 自定义 CLI。
         模型留空就交给 CLI 自己的默认档；填了就传给对应 CLI 的 --model/-m。 */
      payload.type = 'cli-agent';
      payload.cli_id = String(d.cli_id || agDefaultCliId() || 'codebuddy');
      payload.exec = String(($('smAgCliExec') && $('smAgCliExec').value) || '').trim();
      payload.cli_args = String(($('smAgCliArgs') && $('smAgCliArgs').value) || '').trim();
      payload.base_url = '';
      var want = String(($('smAgCliModel') && $('smAgCliModel').value) || '').trim();
      payload.models = want ? [want] : [];
      return payload;
    }
    var keyBox = $('smAgKey');
    var k = String((keyBox && keyBox.value) || '').trim();
    if (k) payload.api_key = k;
    payload.type = 'openai-http';
    payload.base_url = String(($('smAgBase') && $('smAgBase').value) || '').trim();
    payload.models = agModelTokens();
    /* 温度留空 = null（不发送）；填了数字原样带（0 是合法值） */
    var tempRaw = String(($('smAgTemp') && $('smAgTemp').value) || '').trim();
    payload.temperature = tempRaw === '' ? null : Number(tempRaw);
    var mtRaw = String(($('smAgMaxTokens') && $('smAgMaxTokens').value) || '').trim();
    payload.max_tokens = mtRaw === '' ? 0 : Number(mtRaw);
    return payload;
  }

  /* keepForm=true 是「测试前先保存」那条路：存完不收表单、不弹已保存，
     结果文案由测试自己报。返回值告诉调用方存没存上——存不上就不许接着测，
     否则测的还是旧配置，正是 P0-4 的原病。 */
  async function saveAgent(keepForm) {
    var d = state.agDraft || {};
    var payload = collectAgentForm();
    var btn = $('smAgSave');
    if (btn) btn.disabled = true;
    try {
      var out = await (d.id
        ? api('/api/agents/' + encodeURIComponent(d.id), 'PUT', payload)
        : api('/api/agents', 'POST', payload));
      clearDirty('pipelines');
      await loadAgents();
      if (keepForm) {
        var saved = (out && out.agent) || {};
        if (saved.id) {
          state.agDraft = Object.assign({}, d, saved,
            { vendor: d.vendor, mode: d.mode });
        }
        /* 刚存进去的 Key 从输入框清掉：留着会让下一次测试误判 dirty 反复保存，
           placeholder 改成「已保存」口径与重开表单一致。 */
        if (payload.api_key && $('smAgKey')) {
          $('smAgKey').value = '';
          $('smAgKey').placeholder = '已保存，留空不修改';
        }
      } else {
        hideAgentForm();
        toast(d.id ? '助手已保存' : '助手已创建');
      }
      return true;
    } catch (err) {
      agMsg(String((err && err.message) || err), true);
      return false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function deleteAgent(id) {
    var a = (state.agents || []).filter(function (x) { return x.id === id; })[0] || {};
    var msg = '删除助手「' + (a.name || id) + '」？\n\n'
      + '会话记录会保留，只是从助手清单里移除。';
    /* 站内深色确认框；弹层没加载时回退原生 confirm */
    var ok = window.siteConfirm
      ? await window.siteConfirm({ title: '删除助手', message: msg, danger: true })
      : window.confirm(msg);
    if (!ok) return;
    try {
      await api('/api/agents/' + encodeURIComponent(id), 'DELETE');
      await loadAgents();
      toast('已删除');
    } catch (err) {
      toast('删除失败：' + err.message, true);
    }
  }

  /* 测试结果文案：必须明说测的型号，后端给的 reason / warning / stages 原样带出。
     probe 分段报告（连通 / 流式 / tools / 温度）是后端的事，这里只负责不吞：
     有 stages 就逐段列（name/label/stage + ok + detail/reason），有 warning
     就附在后面；老后端只有 ok/latency_ms/model/reason 时照旧能显示。 */
  function agTestDetail(out) {
    var bits = [];
    var warn = out && (out.warning || out.warnings);
    (Array.isArray(warn) ? warn : (warn ? [warn] : [])).forEach(function (w) {
      var text = String((w && (w.message || w.detail || w.reason)) || w || '').trim();
      if (text) bits.push('警告：' + text);
    });
    var stages = out && out.stages;
    var rows = Array.isArray(stages) ? stages
      : (stages && typeof stages === 'object'
        ? Object.keys(stages).map(function (k) {
          var v = stages[k];
          if (v && typeof v === 'object') return Object.assign({ name: k }, v);
          /* 后端 probe 的 stages 是 {connect:true, stream:false, tools:null} */
          return { name: k, ok: typeof v === 'boolean' ? v : undefined,
            detail: typeof v === 'boolean' || v == null ? '' : v };
        }) : []);
    rows.forEach(function (s) {
      if (!s || typeof s !== 'object') return;
      var name = String(s.label || s.name || s.stage || '').trim();
      var detail = String(s.detail || s.reason || s.message || '').trim();
      var mark = s.ok === true ? '✓' : s.ok === false ? '✗' : '';
      var line = [name, mark, detail].filter(Boolean).join(' ');
      if (line) bits.push(line);
    });
    return bits.length ? '（' + bits.join('；') + '）' : '';
  }

  function agTestText(out, model, emptyLabel) {
    var shown = String((out && out.model) || model || emptyLabel || '未指定型号');
    var detail = agTestDetail(out || {});
    if (out && out.ok) {
      return '连接正常 · 型号 ' + shown + ' · ' + (out.latency_ms || 0) + 'ms' + detail;
    }
    return '连不上（型号 ' + shown + '）：'
      + String((out && out.reason) || '未知原因') + detail;
  }

  /* 表单里钉的型号：接口接法是型号框第一个（占位文案「第一个为默认」），
     本机 CLI 是它那个输入框。测试测这个，不测候选清单排第一的那个。 */
  function agFormModel() {
    var d = state.agDraft || {};
    var kind = (agModeOf(agVendor(d.vendor), d.mode) || {}).mode;
    if (kind === AG_MODE_CLI) {
      return String(($('smAgCliModel') && $('smAgCliModel').value) || '').trim();
    }
    if (kind === AG_MODE_WEB) return '';
    return agModelTokens()[0] || '';
  }

  /* 表单与已保存配置是否不一致。只比 collectAgentForm 会落盘的字段；
     Key 框里有字 = 要换 Key，当然算 dirty。vendor 老配置可能没存（编辑时
     靠反推高亮），没存就不拿它判 dirty，免得没改也先保存一遍。 */
  function agFormDirty() {
    var d = state.agDraft || {};
    if (!d.id) return true;
    var a = (state.agents || []).filter(function (x) { return x.id === d.id; })[0];
    if (!a) return true;
    var p = collectAgentForm();
    if (p.api_key) return true;
    var caps = a.capabilities || {};
    var sameList = function (x, y) {
      return JSON.stringify((x || []).map(String)) === JSON.stringify((y || []).map(String));
    };
    if (String(p.name || '') !== String(a.name || '')) return true;
    if (a.vendor && String(p.vendor || '') !== String(a.vendor || '')) return true;
    if (String(p.type || '') !== String(a.type || '')) return true;
    if (String(p.base_url || '') !== String(a.base_url || '')) return true;
    if (!sameList(p.models, a.models)) return true;
    if (!!p.enabled !== (a.enabled !== false)) return true;
    if (!!p.capabilities.read !== (caps.read !== false)) return true;
    if (!!p.capabilities.write !== (caps.write !== false)) return true;
    if (!!p.capabilities.delete !== !!caps.delete) return true;
    if (String(p.provider_ref || '') !== String(a.provider_ref || '')) return true;
    if (String(p.model_ref || '') !== String(a.model_ref || '')) return true;
    if (String(p.cli_id || '') !== String(a.cli_id || '')) return true;
    if (String(p.exec || '') !== String(a.exec || '')) return true;
    if (String(p.cli_args || '') !== String(a.cli_args || '')) return true;
    if ('temperature' in p && (p.temperature == null ? null : Number(p.temperature)) !==
        (a.temperature == null ? null : Number(a.temperature))) return true;
    if ('max_tokens' in p && Number(p.max_tokens || 0) !== Number(a.max_tokens || 0)) return true;
    if (String(p.site || '') !== String(a.site || '')) return true;
    if (String(p.account || '') !== String(a.account || '')) return true;
    return false;
  }

  /* 测一条已保存的助手。测哪个型号是这里最容易错的一步：
   *
   * 只测**用户钉的那个**（models[0]，表单里就是型号框第一个；本机 CLI 留空
   * 就交给 CLI 默认档）。以前接口接法取 model_options[0]——那是候选清单的
   * 排序，不是用户选的（2026-12-10 CLI 上实测排第一的是 `auto`，一测就撞
   * 429「额度已用尽」；2026-12-18 审查确认接口接法同病）。挑一个他没选过
   * 的型号去测，等于替他选模型（§19.2），测绿了聊天照样红。
   *
   * 结果同时写进表单的提示行与 toast：列表行点「测试」时表单是收起的，只看 toast；
   * 表单里点「测试连接」时提示行留在原地，不用回头翻。
   */
  async function testAgent(id, btn, modelOverride) {
    var a = (state.agents || []).filter(function (x) { return x.id === id; })[0] || {};
    var isCli = String(a.type || '').toLowerCase() === 'cli-agent';
    var model = typeof modelOverride === 'string'
      ? modelOverride : String((a.models || [])[0] || '');
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
    try {
      var out = await api('/api/agents/' + encodeURIComponent(id) + '/test', 'POST',
        { model: model });
      agMsg(agTestText(out, model, isCli ? 'CLI 默认档' : ''), !out.ok);
    } catch (err) {
      agMsg('测试失败（型号 ' + (model || (isCli ? 'CLI 默认档' : '未指定型号'))
        + '）：' + err.message, true);
    }
    await loadAgents();  // 刷新“已测试 / 未测试”徽标，状态由服务端落盘
    if (btn) { btn.disabled = false; btn.textContent = prev; }
  }

  /* 还没保存的「本机 CLI」：没有 id，走 test-draft（只发一句话，不落盘、不建任务）。
     这条路存在，是因为「先去终端登录」这件事只能在测完后才知道有没有做。 */
  async function testCliDraft() {
    var d = state.agDraft || {};
    var mode = agModeOf(agVendor(d.vendor), d.mode) || {};
    var btn = $('smAgTest');
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
    agMsg('正在起一次 CLI 试一句：冷启动通常 10 秒左右…');
    var model = agFormModel();
    try {
      var out = await api('/api/agents/test-draft', 'POST', {
        type: 'cli-agent',
        cli_id: String(d.cli_id || agDefaultCliId() || 'codebuddy'),
        exec: String(($('smAgCliExec') && $('smAgCliExec').value) || '').trim(),
        cli_args: String(($('smAgCliArgs') && $('smAgCliArgs').value) || '').trim(),
        model: model
      });
      agMsg(agTestText(out, model, 'CLI 默认档'), !out.ok);
    } catch (err) {
      agMsg('测试失败（型号 ' + (model || 'CLI 默认档') + '）：' + err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prev; }
    }
  }

  /* 「测试连接」按钮的去处。已保存的：表单 dirty 就**先保存再测**（与画布面板
     旧表单 saveConfig 后测同一口径，P0-4）——不保存直接测，测的是旧地址/旧
     Key/旧型号，绿了也不代表眼前这份能聊。后端 test-draft 只收
     type/base_url/api_key/model，编辑已存 Key 时前端拿不到明文，走它会把
     已存 Key 测丢，所以这里选先保存。保存失败就停，不拿旧配置冒充结果。
     还没保存的本机 CLI 走 draft；OpenAI 接口在新建时不露这个按钮（见 agPaintForm）。 */
  async function testCurrentAgent() {
    stopCliWatch();
    var d = state.agDraft || {};
    var kind = (agModeOf(agVendor(d.vendor), d.mode) || {}).mode;
    if (d.id) {
      var model = agFormModel();
      if (agFormDirty()) {
        agMsg('表单有未保存改动，先保存再测试…');
        if (!await saveAgent(true)) return;
        agMsg('已保存，正在测试型号 ' + (model || 'CLI 默认档') + '…');
      }
      return testAgent((state.agDraft || {}).id || d.id, $('smAgTest'), model);
    }
    if (kind === AG_MODE_CLI) return testCliDraft();
    return testOpenAiDraft();
  }

  /* 还没保存的 OpenAI 接口助手：走 test-draft 按表单当前值测（含温度/max_tokens，
     与保存后聊天同口径），不用先保存才能知道 Key/温度对不对。 */
  async function testOpenAiDraft() {
    var payload = collectAgentForm();
    var btn = $('smAgTest');
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
    var model = (payload.models || [])[0] || '';
    try {
      var out = await api('/api/agents/test-draft', 'POST', {
        type: 'openai-http', base_url: payload.base_url,
        api_key: payload.api_key || '', model: model,
        temperature: payload.temperature, max_tokens: payload.max_tokens
      });
      agMsg(agTestText(out, model, ''), !out.ok);
    } catch (err) {
      agMsg('测试失败（型号 ' + (model || '未指定型号') + '）：' + err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prev; }
    }
  }

  /* --------------------------------------------------- 「拉取模型」 */
  /* 复用「模型接入」向导那条只读端口（POST /api/provider-wizard/catalog）：
     只打一次 GET /models，不落盘、不扣费，分类口径也同一份（见 §13.4）。
     以前这里只能手输型号名，用户得先去别处查一遍、再用逗号拼回来。
     编辑已有助手时 Key 在服务端，前端拿不到明文，所以只传 agent_id 让后端补。 */

  var AG_CHAT_USE = 'chat';

  function agModelTokens() {
    var el = $('smAgModels');
    return (el ? el.value : '').split(/[,，\n]+/)
      .map(function (s) { return s.trim(); }).filter(Boolean);
  }

  function agHasToken(name) {
    var low = String(name || '').toLowerCase();
    return agModelTokens().some(function (x) { return x.toLowerCase() === low; });
  }

  function agSetFetchHint(text, bad) {
    var el = $('smAgFetchHint');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'sm-ag-note' + (bad ? ' bad' : '') + (text ? ' on' : '');
  }

  /* 勾选直接写回「模型」输入框：不另存一份清单，避免「界面勾了、保存时没带上」。
     手输的型号不会被这里吞掉——只增删被点的那一个。 */
  function agToggleModel(name, on) {
    var rows = agModelTokens();
    var low = String(name || '').toLowerCase();
    var hit = rows.filter(function (x) { return x.toLowerCase() === low; }).length > 0;
    if (on && !hit) rows.push(name);
    if (!on && hit) rows = rows.filter(function (x) { return x.toLowerCase() !== low; });
    var el = $('smAgModels');
    if (el) el.value = rows.join(', ');
    agPaintModelBox();
  }

  function agApplyRecommended(models, recommended) {
    var rec = String(recommended || '').trim();
    if (!rec) return { picked: '', dropped: [] };
    var d = state.agDraft || {};
    var cur = agModelTokens();
    var live = {};
    (models || []).forEach(function (m) {
      var k = String((m && m.name) || '').trim().toLowerCase();
      if (k) live[k] = 1;
    });
    var valid = cur.filter(function (x) { return !!live[x.toLowerCase()]; });
    var dropped = cur.filter(function (x) { return !live[x.toLowerCase()]; });
    var auto = (d.autoModels || []).map(function (x) { return String(x).toLowerCase(); });
    var isAuto = !cur.length || (auto.length > 0 && cur.length === auto.length
      && cur.every(function (x, i) { return x.toLowerCase() === auto[i]; }));
    if (!isAuto && !dropped.length) return { picked: '', dropped: [] };
    var next = [rec];
    if (!isAuto) {
      valid.forEach(function (x) {
        if (next.every(function (y) { return y.toLowerCase() !== x.toLowerCase(); })) next.push(x);
      });
    }
    var el = $('smAgModels');
    if (el) el.value = next.join(', ');
    d.models = next.slice();
    d.autoModels = next.slice();
    return { picked: rec, dropped: dropped };
  }

  function agPaintModelBox() {
    var box = $('smAgModelBox');
    if (!box) return;
    var all = state.agCatalog || [];
    if (!all.length) { box.hidden = true; box.innerHTML = ''; return; }
    var chat = all.filter(function (r) {
      return (r.uses || []).indexOf(AG_CHAT_USE) >= 0;
    });
    /* 助手只吃对话模型：默认只列能 chat 的，剩下那些是生图 / 生视频型号。
       有些中转站型号名没法分类，所以留一个「看全部」的开关兜底。 */
    var list = state.agShowAll ? all : chat;
    var head = '<div class="sm-ag-mhead">'
      + '<b>' + (state.agShowAll ? '全部型号' : '可用于对话')
      + ' ' + list.length + ' 个</b>'
      + '<button class="sm-mini" type="button" data-ag-mshow="1">'
      + (state.agShowAll ? '只看对话' : '看全部 ' + all.length + ' 个') + '</button>'
      + '</div>';
    var recLow = String(state.agRecommended || '').toLowerCase();
    var body = list.map(function (r) {
      var on = agHasToken(r.name);
      var tag = (r.vision && r.capability === 'text')
        ? '文本 · 看图'
        : (r.capability_label || r.capability || '');
      if (recLow && String(r.name || '').toLowerCase() === recLow) {
        tag = '推荐 · ' + tag;
      }
      return '<label class="sm-ag-mrow' + (on ? ' on' : '') + '">'
        + '<input type="checkbox" data-ag-model="' + esc(r.name) + '"'
        + (on ? ' checked' : '') + '>'
        + '<span>' + esc(r.label || r.name) + '</span>'
        + '<code>' + esc(r.name) + '</code>'
        + '<em>' + esc(tag) + '</em>'
        + '</label>';
    }).join('');
    box.hidden = false;
    box.innerHTML = head + (body || '<p class="sm-ag-note">这条连接下没有可识别的对话模型，'
      + '可以点「看全部」手挑，或直接在输入框里填型号名。</p>');
  }

  async function fetchAgentModels() {
    var d = state.agDraft || {};
    var base = ($('smAgBase') ? $('smAgBase').value : '').trim();
    if (!/^https?:\/\//i.test(base)) {
      agSetFetchHint('先填 API 地址（http:// 或 https:// 开头），再拉模型', true);
      if ($('smAgBase')) $('smAgBase').focus();
      return;
    }
    var typed = ($('smAgKey') ? $('smAgKey').value : '').trim();
    /* Key 三种来源：刚输的 / 服务端已存的（只给 id）/ 都没有（本地服务可留空） */
    var stored = !!(d.id && d.has_key);
    var btn = $('smAgFetch');
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '拉取中…'; }
    agSetFetchHint('正在向厂商要模型清单（只读 GET /models，不扣费）…');
    try {
      var vendor = agVendors().filter(function (v) {
        return (v.modes || []).some(function (m) {
          return m.mode === AG_MODE_OPENAI
            && String(m.base_url || '').replace(/\/+$/, '') === base.replace(/\/+$/, '');
        });
      })[0];
      var body = { base: base, policy_id: (vendor && vendor.policy_id) || 'openai-compatible' };
      if (typed) body.key = typed;
      else if (stored) body.agent_id = d.id;
      var r = await api('/api/provider-wizard/catalog', 'POST', body);
      if (!r || !r.ok) {
        agSetFetchHint('拉取失败：' + ((r && r.reason) || '未知原因')
          + ((typed || stored) ? '' : '（这条还没存 Key，先在上面填一次）'), true);
        return;
      }
      state.agCatalog = r.models || [];
      state.agRecommended = String(r.recommended_chat || '');
      state.agShowAll = false;
      var autoPick = agApplyRecommended(state.agCatalog, state.agRecommended);
      agPaintModelBox();
      var chat = state.agCatalog.filter(function (x) {
        return (x.uses || []).indexOf(AG_CHAT_USE) >= 0;
      }).length;
      var note = '拉到 ' + (r.count || state.agCatalog.length) + ' 个型号，其中 '
        + chat + ' 个能用于对话；';
      if (autoPick.picked) {
        note += '已自动勾选最新推荐型号 ' + autoPick.picked
          + (autoPick.dropped.length ? '（已移除过时型号：' + autoPick.dropped.join(', ') + '）' : '')
          + '。';
      } else {
        note += '勾上就写进上面的输入框。';
      }
      agSetFetchHint(note);
    } catch (err) {
      agSetFetchHint('拉取失败：' + ((err && err.message) || err), true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prev; }
    }
  }

  /* ------------------------------------------------------------ 服务监听 */
  /* 「改完重启生效」不是偷懒：uvicorn 在启动那一刻就把 socket 绑死了，运行中
     换不掉。所以保存只写 `<数据目录>/network.json`，页面必须把「待重启」讲清楚。
     桌面版顺手给一个「立即重启」——bridge.restart() 会重新走 prepare → pick_port，
     后端也跟着换到新端口；网页版没法自我重启，只能把新地址告诉用户。 */
  var NET = '/api/net/config';
  var NET_HOSTS = { '127.0.0.1': 1, '0.0.0.0': 1 };

  function remotePanel(s) {
    var connect = $('nativeConnect'), disconnect = $('nativeDisconnect'), info = $('nativeRemoteInfo');
    var base = $('nativeBase'), token = $('nativeKey');
    if (!connect) return;
    base.value = s.remote;
    info.textContent = s.remote ? s.remoteModels.join(' · ') : '未连接';
    connect.disabled = false;
    disconnect.disabled = !s.remote;
    $('nativeRoutes').replaceChildren(...(s.routes || []).map(function (item) {
      var p = document.createElement('p');
      p.textContent = item.label + ' · ' + item.note + (item.options.length ? ' → ' + item.options.join(' / ') : ' · 仅原执行端可用');
      return p;
    }));
    async function change(body) {
      connect.disabled = disconnect.disabled = true;
      info.textContent = '正在检测…';
      try {
        var result = await api('/api/gen/native', 'POST', body);
        token.value = '';
        remotePanel(result);
        toast('执行端已更新，刷新画布后生效');
      } catch (err) {
        info.textContent = err.message;
        connect.disabled = false;
        disconnect.disabled = !s.remote;
      }
    }
    connect.onclick = function () { change({action: 'connect', base: base.value.trim(), token: token.value.trim()}); };
    disconnect.onclick = function () { change({action: 'disconnect'}); };
  }

  var nativeTimer;
  async function loadNative(body, polling) {
    clearTimeout(nativeTimer);
    var save = $('nativeSave'), install = $('nativeInstall'), dirs = $('nativeDirs'), on = $('nativeOn');
    save.disabled = install.disabled = true;
    try {
      var s = await api('/api/gen/native', body ? 'POST' : 'GET', body);
      if (!polling) remotePanel(s);
      $('nativeState').textContent = (s.installed ? '已安装' : '未安装') + ' · ' + s.version;
      $('nativeGpu').textContent = s.gpu || '未检测到兼容显卡，请检查驱动';
      if (!polling && !body) {
        dirs.value = s.directories.join('\n');
        on.checked = s.enabled;
      }
      install.hidden = s.installed || !s.installable;
      install.disabled = save.disabled = on.disabled = dirs.disabled = s.busy;
      $('nativeInfo').textContent = s.busy || !s.installed
        ? s.message || (s.installable ? '安装约需 1.5 GB 临时空间' : '自动安装需要 Windows x64 和兼容驱动')
        : !s.enabled ? '勾选启用后保存，系统将检测模型目录'
        : s.models.length ? s.models.join(' · ') : '尚未检测到成套权重，请检查模型目录和配套编码器';
      if (body && !body.action) toast('已保存。刷新画布后可在模型菜单和工具联动中选择独立模型');
      install.onclick = function () {
        if (window.confirm('请先阅读引擎许可（BSL 1.1，商业使用有限制）。同意后下载并校验独立程序，是否继续？'))
          loadNative({ action: 'install', accept: true });
      };
      save.onclick = function () { loadNative({enabled: on.checked, directories: dirs.value}); };
      if (s.busy) nativeTimer = setTimeout(function () {
        if (state.tab === 'general' && save.isConnected) loadNative(null, true);
      }, 2500);
    } catch (err) {
      $('nativeState').textContent = err.message || '检测失败';
      if (save.onclick) save.disabled = install.disabled = on.disabled = dirs.disabled = false;
    }
  }

  async function loadNet() {
    try {
      state.net = await api(NET);
      renderNet();
    } catch (err) {
      if ($('netHint')) {
        $('netHint').className = 'mcp-check bad';
        $('netHint').textContent = '读不到监听配置：' + err.message;
      }
    }
  }

  function renderNet() {
    var d = state.net;
    if (!d || !$('netPanel')) return;
    var host = d.host || '127.0.0.1';
    var port = d.port || 3200;
    var running = (d.running_host || host) + ':' + (d.running_port || port);
    $('netState').textContent = host + ':' + port;
    var badge = $('netBadge');
    badge.textContent = host === '0.0.0.0' ? '所有网卡'
      : (host === '127.0.0.1' ? '仅本机' : '自定义地址');
    badge.className = 'mcp-badge' + (host === '127.0.0.1' ? '' : ' write');
    if ($('netPending')) $('netPending').hidden = !d.pending;
    $('netPanel').classList.toggle('is-on', !!d.pending);
    $('netSub').textContent = d.pending
      ? '当前监听 ' + running + '；已保存 ' + host + ':' + port + '，重启后生效。'
      : '当前监听 ' + running + '。';

    var sel = $('netHost');
    if (sel) sel.value = NET_HOSTS[host] ? host : '__custom';
    var custom = $('netHostCustom');
    var isCustom = !NET_HOSTS[host];
    if ($('netCustomRow')) $('netCustomRow').hidden = !isCustom;
    if (custom && document.activeElement !== custom) custom.value = isCustom ? host : '';
    var portEl = $('netPort');
    if (portEl && document.activeElement !== portEl) portEl.value = String(port);

    if ($('netRestart')) $('netRestart').hidden = !(d.pending && !!desk());

    var hint = $('netHint');
    if (hint) {
      hint.className = 'mcp-check';
      hint.textContent = d.external
        ? '对外监听：Host 白名单已随之放行，但访问仍要账号密码。'
        : '端口 1–65535；小于 1024 的需要管理员权限。';
    }
    var foot = $('netFoot');
    if (foot) {
      var bits = [];
      var envs = [];
      if (d.env_host) envs.push('SIMPLE_HOST=' + d.env_host);
      if (d.env_port) envs.push('SIMPLE_PORT=' + d.env_port);
      if (envs.length) bits.push('环境变量里有 ' + envs.join('、') + '，这里保存的值优先于它。');
      bits.push('配置写在 ' + (d.config_path || 'network.json') + '。');
      foot.textContent = bits.join(' ');
    }
    restoreDirty();
    syncFade();
  }

  function setNetHint(msg, bad) {
    var el = $('netHint');
    if (!el) return;
    el.className = 'mcp-check' + (bad ? ' bad' : '');
    el.textContent = msg || '';
  }

  async function saveNet() {
    var sel = (($('netHost') || {}).value) || '127.0.0.1';
    var host = sel === '__custom'
      ? ((($('netHostCustom') || {}).value) || '').trim()
      : sel;
    var port = parseInt(((($('netPort') || {}).value) || '').trim(), 10);
    if (!host) { setNetHint('自定义地址不能为空', true); return; }
    if (!(port >= 1 && port <= 65535)) {
      setNetHint('端口要填 1–65535 之间的数字', true);
      return;
    }
    var btn = $('netSave');
    var old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      var view = await api(NET, 'POST', { host: host, port: port });
      state.net = view;
      clearDirtyFields(['netHost', 'netHostCustom', 'netPort']);
      renderNet();
      setNetHint(view.hint || '');
      if (!view.pending) { toast('已保存，与当前监听一致'); return; }
      if (desk()) {
        toast('已保存，正在重启…');
        setTimeout(function () { desk().restart(); }, 900);
      } else {
        toast('已保存：重启后用 http://' + view.host + ':' + view.port + '/ 打开');
      }
    } catch (err) {
      setNetHint(err.message, true);
      toast(err.message, true);
      await loadNet();
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = old; }
    }
  }

  /* ------------------------------------------------------------ 访问鉴权 */
  /* 和 MCP 的开关不同：这里三样东西（开关 / 用户名 / 密码）是一个表单，
     点「保存」一次性提交。开启要求已有密码，所以不能做成「勾一下就生效」。 */
  var AUTH = '/api/auth/config';

  async function loadAuth() {
    try {
      state.auth = await api(AUTH);
      renderAuth();
    } catch (err) {
      if ($('authHint')) {
        $('authHint').className = 'mcp-check bad';
        $('authHint').textContent = '读不到鉴权配置：' + err.message;
      }
    }
  }

  function renderAuth() {
    var d = state.auth;
    if (!d || !$('authPanel')) return;
    var on = !!d.enabled;
    $('authPanel').classList.toggle('is-on', on);
    $('authState').textContent = on ? '已开启' : '已关闭';
    $('authBadge').textContent = on ? '需要登录' : '不需要密码';
    $('authBadge').className = 'mcp-badge' + (on ? ' write' : '');
    $('authSub').textContent = on
      ? '访问这一套需要用户名和密码；浏览器记住后，图片与嵌入页也会自动带上。'
      : '关闭时打开这一页不需要任何凭据，和以前一样。';
    $('authSwitch').checked = on;
    var user = $('authUser');
    if (user && document.activeElement !== user) user.value = d.username || '';
    var foot = $('authFoot');
    if (!foot) { restoreDirty(); return; }
    if (d.forced_off) {
      foot.textContent = '环境变量 SIMPLE_AUTH_DISABLED=1 正在强制关闭鉴权，'
        + '这个开关现在不生效；去掉它重启才会按这里的设置走。';
    } else if (d.has_password) {
      foot.textContent = '密码已设好。忘了的话：删掉 ' + (d.config_path || 'auth.json')
        + '，或设 SIMPLE_AUTH_DISABLED=1 重启，都能进来重新设。';
    } else {
      foot.textContent = '还没有密码：填好用户名和密码，打开开关，再点保存。';
    }
    restoreDirty();
  }

  function setAuthHint(msg, bad) {
    var el = $('authHint');
    if (!el) return;
    el.className = 'mcp-check' + (bad ? ' bad' : '');
    el.textContent = msg || '密码只存派生值，不存明文。';
  }

  async function saveAuth() {
    var btn = $('authSave');
    var old = btn ? btn.textContent : '';
    var body = {
      enabled: !!($('authSwitch') || {}).checked,
      username: (($('authUser') || {}).value || '').trim()
    };
    var pw = (($('authPass') || {}).value || '');
    if (pw) body.password = pw;
    var turningOn = body.enabled && !(state.auth && state.auth.enabled);
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      state.auth = await api(AUTH, 'POST', body);
      if ($('authPass')) $('authPass').value = '';
      clearDirtyFields(['authSwitch', 'authUser', 'authPass']);
      renderAuth();
      setAuthHint('');
      toast(turningOn
        ? '鉴权已开启：浏览器马上会弹出登录框，用刚设的账号密码'
        : (body.enabled ? '已保存' : '鉴权已关闭：之后访问不再要密码'));
    } catch (err) {
      setAuthHint(err.message, true);
      toast(err.message, true);
      await loadAuth();
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = old; }
    }
  }

  async function loadMcp() {
    try {
      state.mcp = await api(CFG);
      state.tokenShown = false;
      state.plain = '';
    } catch (err) {
      if ($('mcpCheck')) {
        $('mcpCheck').className = 'mcp-check bad';
        $('mcpCheck').textContent = '读不到 MCP 配置：' + err.message
          + '（服务是旧进程时重启一次；接口在 /api/mcp/config）';
      }
      return;
    }
    renderMcp();
  }

  /* 改动一律「先打接口、再用返回重画」：本地先改 UI 再等服务端确认，会出现
     「界面显示已开、端点实际还 404」的错觉。 */
  async function patch(payload, msg) {
    try {
      state.mcp = await api(CFG, 'POST', payload);
      state.tokenShown = false;
      state.plain = '';
      renderMcp();
      if (msg) toast(msg);
    } catch (err) {
      toast(err.message, true);
      await loadMcp();
    }
  }

  async function toggleToken() {
    if (state.tokenShown) {
      state.tokenShown = false;
      renderMcp();
      return;
    }
    try {
      var out = await api('/api/mcp/reveal', 'POST', {});
      state.plain = out.token || '';
      state.tokenShown = true;
      renderMcp();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function rotate() {
    var rotMsg = '换一个令牌后，已经连着的老客户端会立刻掉线，要在那边改成新令牌。继续？';
    /* 站内深色确认框；弹层没加载时回退原生 confirm */
    var rotOk = window.siteConfirm
      ? await window.siteConfirm({ title: '更换 MCP 令牌', message: rotMsg })
      : window.confirm(rotMsg);
    if (!rotOk) return;
    try {
      var out = await api('/api/mcp/rotate', 'POST', {});
      await loadMcp();
      state.plain = out.token || '';
      state.tokenShown = true;
      renderMcp();
      toast('已换新令牌：复制到客户端即可，旧的已失效');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function selfcheck() {
    var btn = $('mcpSelfCheck');
    var line = $('mcpCheck');
    if (!btn || !line) return;
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '自检中…';
    try {
      var res = await api('/api/mcp/selfcheck', 'POST', {});
      line.className = 'mcp-check ' + (res.ok ? 'ok' : 'bad');
      line.textContent = (res.ok ? '通过 · ' : '没通过 · ') + (res.detail || '')
        + (res.ms != null ? ' · ' + res.ms + 'ms' : '');
      await loadMcp();
    } catch (err) {
      line.className = 'mcp-check bad';
      line.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  /* -------------------------------------------------------------- 技能包 */

  function skBytes(n) {
    n = Number(n || 0);
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }

  function skMsg(id, text, bad) {
    var el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'sm-sk-msg' + (bad ? ' bad' : '');
  }

  function renderPacks() {
    var box = $('smSkList');
    if (!box) return;
    var packs = state.packs || [];
    if (!packs.length) {
      box.innerHTML = '<p class="sm-hint">还没有装技能包。源目录里放好规则库后，在下面装一次。</p>';
    } else {
      box.innerHTML = packs.map(function (p) {
        var sk = (p.skills || [])[0] || {};
        var ver = sk.version ? ' v' + sk.version : '';
        var attr = p.attribution || {};
        var attrUrl = /^https:\/\//i.test(String(attr.url || '')) ? String(attr.url) : '';
        var attrBits = [];
        if (attr.label) {
          attrBits.push('<span class="sm-sk-badge' + (attr.origin === 'third_party' ? ' third' : '') + '">'
            + esc(attr.label) + '</span>');
        }
        if (attr.license) attrBits.push('<span class="sm-sk-badge">' + esc(attr.license) + '</span>');
        if (attr.author && attr.origin === 'third_party') {
          attrBits.push('<span>作者：' + esc(attr.author) + '</span>');
        }
        if (attrUrl) {
          var shortUrl = attrUrl.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
          attrBits.push('<a class="sm-sk-link" href="' + esc(attrUrl) + '" target="_blank" rel="noopener">'
            + esc(shortUrl) + ' ↗</a>');
        }
        var canSync = /^https:\/\/(?:github|gitee|gitcode)\.com\//i.test(attrUrl);
        return '<div class="sm-sk">'
          + '<div class="sm-sk-head"><b>' + esc(p.id) + '</b>'
          + '<span class="sm-sk-meta">' + esc(sk.name || '') + esc(ver) + ' · '
          + (p.skills || []).length + ' 个技能 · ' + (p.files || 0) + ' 个文件 · '
          + skBytes(p.bytes) + '</span>'
          + '<div class="sm-sk-acts">'
          + (canSync ? '<button class="btn ghost" type="button" data-sk-update="' + esc(p.id) + '">更新</button>' : '')
          + '<button class="btn ghost danger" type="button" data-sk-del="' + esc(p.id) + '">卸载</button>'
          + '</div></div>'
          + (attrBits.length ? '<div class="sm-sk-attr">' + attrBits.join('') + '</div>' : '')
          + '<p class="sm-sk-entry">入口：<code>' + esc(p.entry || '（包里没有 SKILL.md）') + '</code></p>'
          + (sk.desc ? '<p class="sm-sk-desc">' + esc(sk.desc) + '</p>' : '')
          + '</div>';
      }).join('');
    }
    var sel = $('smSkSrc');
    if (sel) {
      var srcs = state.packSources || [];
      sel.innerHTML = srcs.length
        ? srcs.map(function (s) {
          return '<option value="' + esc(s.path) + '">' + esc(s.name) + '</option>';
        }).join('')
        : '<option value="">（源目录里还没有子目录）</option>';
    }
    var root = $('smSkRoot');
    if (root) root.textContent = state.packRoot || '—';
  }

  async function loadPacks() {
    var box = $('smSkList');
    if (!box) return;
    if (!state.packs) box.innerHTML = '<p class="sm-hint">读取中…</p>';
    try {
      var d = await api('/api/prompt-skills/packs');
      state.packs = (d && d.packs) || [];
      state.packSources = (d && d.sources) || [];
      state.packRoot = (d && d.source_root) || '';
      renderPacks();
    } catch (err) {
      box.innerHTML = '<p class="sm-hint">读取失败：' + esc(err.message) + '</p>';
    }
  }

  /* 装完提示「新开会话」：索引在每轮对话开头现读，进行中的会话不会刷新。 */
  async function installFromDir() {
    var sel = $('smSkSrc');
    var src = sel ? String(sel.value || '').trim() : '';
    if (!src) { skMsg('smSkMsg', '先在源目录里放一个规则库', true); return; }
    var btn = $('smSkInstall');
    if (btn) btn.disabled = true;
    skMsg('smSkMsg', '安装中…');
    try {
      var body = { source_dir: src };
      var pid = String(($('smSkId') || {}).value || '').trim();
      if (pid) body.pack_id = pid;
      if ($('smSkReplace') && $('smSkReplace').checked) body.replace = true;
      var d = await api('/api/prompt-skills/packs', 'POST', body);
      skMsg('smSkMsg', '已装 ' + ((d.pack || {}).id || ''));
      toast('技能包已安装：新开会话后助手才看得到新索引');
      await loadPacks();
    } catch (err) {
      skMsg('smSkMsg', err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function installFromZip() {
    var input = $('smSkZip');
    var file = input && input.files && input.files[0];
    if (!file) { skMsg('smSkZipMsg', '先选一个 zip', true); return; }
    var btn = $('smSkUpload');
    if (btn) btn.disabled = true;
    skMsg('smSkZipMsg', '上传中…');
    try {
      var fd = new FormData();
      fd.append('file', file);
      var pid = String(($('smSkZipId') || {}).value || '').trim();
      if (pid) fd.append('pack_id', pid);
      fd.append('replace', ($('smSkZipReplace') && $('smSkZipReplace').checked) ? 'true' : 'false');
      var res = await fetch('/api/prompt-skills/packs/upload', { method: 'POST', body: fd });
      var text = await res.text();
      var data;
      try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { detail: text }; }
      if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
      skMsg('smSkZipMsg', '已装 ' + ((data.pack || {}).id || ''));
      input.value = '';
      toast('技能包已安装：新开会话后助手才看得到新索引');
      await loadPacks();
    } catch (err) {
      skMsg('smSkZipMsg', err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function installFromUrl() {
    var url = String(($('smSkUrl') || {}).value || '').trim();
    if (!url) { skMsg('smSkUrlMsg', '先贴入 GitHub / Gitee / GitCode 仓库链接', true); return; }
    var btn = $('smSkUrlGo');
    if (btn) btn.disabled = true;
    skMsg('smSkUrlMsg', '正在拉取仓库并校验标准…');
    try {
      var body = { url: url, replace: !($('smSkUrlReplace') && !$('smSkUrlReplace').checked) };
      var pid = String(($('smSkUrlId') || {}).value || '').trim();
      if (pid) body.pack_id = pid;
      var d = await api('/api/prompt-skills/packs/remote', 'POST', body);
      skMsg('smSkUrlMsg', (d && d.message) || ('已装 ' + ((d.pack || {}).id || '')));
      if ($('smSkUrl')) $('smSkUrl').value = '';
      toast('外部技能包已同步：新开会话后助手将使用最新规则');
      await loadPacks();
    } catch (err) {
      skMsg('smSkUrlMsg', err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function updatePack(packId, btn) {
    if (!packId) return;
    var oldText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
    try {
      var d = await api('/api/prompt-skills/packs/' + encodeURIComponent(packId) + '/update', 'POST', {});
      toast('「' + packId + '」' + ((d && d.message) || '已更新'));
      await loadPacks();
    } catch (err) {
      toast('更新「' + packId + '」失败：' + err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = oldText || '更新'; }
    }
  }

  async function updateAllPacks() {
    var btn = $('smSkUpdateAll');
    var oldText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
    try {
      var d = await api('/api/prompt-skills/packs/update-all', 'POST', {});
      var ok = (d && d.updated) || [];
      var bad = (d && d.failed) || [];
      if (!ok.length && !bad.length) {
        toast('没有可从外部 GitHub 更新的技能包');
      } else {
        var changed = ok.filter(function (x) { return x.changed; }).length;
        var summary = '同步完成：' + ok.length + ' 个成功'
          + (changed ? '（' + changed + ' 个有新提交）' : '（均已是最新）')
          + (bad.length ? '，' + bad.length + ' 个失败' : '');
        toast(summary, bad.length > 0 && !ok.length);
      }
      await loadPacks();
    } catch (err) {
      toast('批量更新失败：' + err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = oldText || '全部更新外部包'; }
    }
  }

  async function removePack(packId) {
    if (!packId) return;
    var msg = '把「' + packId + '」挪进回收站？\n不会真删，packs/.trash 里还能搬回来。';
    var ok = window.siteConfirm
      ? await window.siteConfirm({ title: '卸载技能包', message: msg, okText: '挪进回收站' })
      : window.confirm(msg);
    if (!ok) return;
    try {
      await api('/api/prompt-skills/packs/' + encodeURIComponent(packId), 'DELETE');
      toast('已挪进回收站');
      await loadPacks();
    } catch (err) {
      toast(err.message, true);
    }
  }
  /* --------------------------------------------------------------- 事件 */

  function bind() {
    var root = $('smRoot');
    /* 草稿记录：input 记文本、change 记开关/下拉（见 DIRTY_FIELDS） */
    root.addEventListener('input', function (ev) { noteDirty(ev.target); });
    root.addEventListener('change', function (ev) { noteDirty(ev.target); });
    root.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;

      if (t.closest('[data-sm-close]')) { close(); return; }
      if (t.closest('[data-sm-banner]')) { showTab('banner'); return; }

      var tabBtn = t.closest('[data-sm-tab]');
      if (tabBtn) { showTab(tabBtn.getAttribute('data-sm-tab')); return; }

      var subBtn = t.closest('[data-sm-sub]');
      if (subBtn) { showSub(subBtn.getAttribute('data-sm-sub')); return; }

      var ith = t.closest('[data-sm-internal-theme]');
      if (ith) { applyInternalTheme(ith.getAttribute('data-sm-internal-theme')); return; }
      var th = t.closest('[data-sm-theme]');
      if (th) { applyTheme(th.getAttribute('data-sm-theme')); return; }

      if (t.closest('[data-wall-pick]')) {
        var pick = $('smWallFile');
        if (pick) pick.click();
        return;
      }
      if (t.closest('[data-wall-clear]')) { writeWall(''); renderWall(); return; }

      var wr = t.closest('[data-win-ratio]');
      if (wr) { pickWinRatio(wr.getAttribute('data-win-ratio')); return; }

      /* 参数卡整体样式（2026-12-28）：一键拆 / 合 / 选项卡，全部档位一起换 */
      var pp = t.closest('[data-ppreset]');
      if (pp && window.__ndForm) {
        var pv = pp.getAttribute('data-ppreset');
        if (typeof window.__ndForm.applyPreset === 'function' && window.__ndForm.applyPreset(pv)) {
          syncParamFormUI();
          var pt = pp.querySelector('b');
          toast('参数卡已切到「' + (pt ? pt.textContent : pp.textContent) + '」，回到画布重新点开参数就能看到');
        }
        return;
      }

      /* 参数卡档位形态（外观）：一组只换一格，写进同一份偏好并通知画布 */
      var pf = t.closest('[data-pform]');
      if (pf && window.__ndForm) {
        var g = pf.getAttribute('data-pgroup');
        var v = pf.getAttribute('data-pform');
        var next = window.__ndForm.read();
        next[g] = v;
        window.__ndForm.write(next);
        syncParamFormUI();
        toast('已换成「' + pf.textContent + '」，回到画布重新点开参数就能看到');
        return;
      }

      var ws = t.closest('[data-win-size]');
      if (ws) { applyWinSize(Number(ws.getAttribute('data-win-size')), WIN.ratio); return; }

      var reload = t.closest('[data-frame-reload]');
      if (reload) {
        var rid = reload.getAttribute('data-frame-reload');
        var rt = TABS.filter(function (t2) { return t2.id === rid; })[0];
        var rs = curSub(rt);
        var fr = frameOf(rid, rs && rs.id);
        // 重建带戳 URL：单纯把 src 赋回自身会命中浏览器缓存，改过的 JS 不生效，
        // 用户会继续拿旧逻辑删模型 / 测连接（2026-11-18 实测踩过）。
        if (fr && fr.getAttribute('data-loaded')) fr.src = frameUrl(curPage(rt));
        return;
      }

      var copyBtn = t.closest('button[data-copy]');
      if (copyBtn) {
        var copyId = copyBtn.getAttribute('data-copy');
        if (copyId === 'mcpToken' && !(state.tokenShown && state.plain)) {
          /* 令牌格里是掩码，复制掩码没用：显式取明文再复制 */
          api('/api/mcp/reveal', 'POST', {})
            .then(function (out) { return copyText(out.token || ''); })
            .then(function () { toast('已复制'); })
            .catch(function (err) { toast(err.message, true); });
          return;
        }
        var el = $(copyId);
        copyText(el ? (el.textContent || '').trim() : '')
          .then(function () { toast('已复制'); })
          .catch(function (err) { toast(err.message, true); });
      }
    });

    /* AI 助手：列表行用 data-ag-*，表单按钮用固定 id，统一委托到弹窗根。
       与画布面板共用同一套 REST，不在这里另写一份落盘逻辑。 */
    root.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      /* 厂商卡里的「控制台 / 文档」是外链，点了不该当成选卡片 */
      var link = t.closest('.sm-ag-vlinks a');
      if (link) return;
      var vc = t.closest('[data-ag-vendor]');
      if (vc && vc.closest('#smAgVendorGrid')) {
        agPickVendor(vc.getAttribute('data-ag-vendor'));
        return;
      }
      var mc = t.closest('[data-ag-mode]');
      if (mc && mc.closest('#smAgModeGrid')) {
        agPickMode(mc.getAttribute('data-ag-mode'));
        return;
      }
      if (t.closest('#smAgNew')) { showAgentForm(''); return; }
      if (t.closest('#smAgSave')) { saveAgent(); return; }
      if (t.closest('#smAgCancel')) { hideAgentForm(); return; }
      if (t.closest('#smAgTest')) { testCurrentAgent(); return; }
      if (t.closest('#smAgFetch')) { fetchAgentModels(); return; }
      if (t.closest('#smAgCliRescan')) { rescanCliCatalog(); return; }
      var cliBtn = t.closest('[data-ag-cli]');
      if (cliBtn && cliBtn.closest('#smAgCliGrid')) {
        agPickCli(cliBtn.getAttribute('data-ag-cli'));
        return;
      }
      var chipBtn = t.closest('[data-ag-cli-model]');
      if (chipBtn && chipBtn.closest('#smAgCliChips')) {
        var val = chipBtn.getAttribute('data-ag-cli-model') || '';
        if ($('smAgCliModel')) $('smAgCliModel').value = val;
        if (state.agDraft) state.agDraft.models = val ? [val] : [];
        agPaintCliModels(state.agDraft || {});
        return;
      }
      var launchBtn = t.closest('[data-ag-cli-launch]');
      if (launchBtn) { launchCliTerminal(launchBtn.getAttribute('data-ag-cli-launch')); return; }
      if (t.closest('[data-ag-cli-watch-stop]')) { stopCliWatch(); agMsg('已停止自动检测，登录完成后可随时点「立即测试连接」'); return; }
      var copyBtn = t.closest('[data-ag-cli-copy]');
      if (copyBtn) { copyCliCmd(copyBtn.getAttribute('data-ag-cli-copy')); return; }
      if (t.closest('[data-ag-cli-test]')) { testCurrentAgent(); return; }
      /* 网页版账号：新建 / 开窗 / 查登录态。三处都只走 /api/webchat，
         不在设置里另写一份「怎么开窗口」。 */
      if (t.closest('#smAgWcNew')) { agWcAction('new'); return; }
      if (t.closest('#smAgWcOpen')) { agWcAction('open'); return; }
      if (t.closest('#smAgWcCheck')) { agWcAction('check'); return; }
      if (t.closest('[data-ag-mshow]')) {
        state.agShowAll = !state.agShowAll;
        agPaintModelBox();
        return;
      }
      var eb = t.closest('[data-ag-edit]');
      if (eb) { showAgentForm(eb.getAttribute('data-ag-edit')); return; }
      var tb = t.closest('[data-ag-test]');
      if (tb) { testAgent(tb.getAttribute('data-ag-test'), tb); return; }
      var db = t.closest('[data-ag-del]');
      if (db) { deleteAgent(db.getAttribute('data-ag-del')); return; }
    });

    /* 技能包：装 / 覆盖 / 卸载。源路径只来自后端枚举的下拉，不收手打路径。 */
    root.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      if (t.closest('#smSkReload')) { loadPacks(); return; }
      if (t.closest('#smSkUpdateAll')) { updateAllPacks(); return; }
      if (t.closest('#smSkUrlGo')) { installFromUrl(); return; }
      if (t.closest('#smExtReload')) { loadExtensions(); return; }
      var extBtn = t.closest('[data-ext-toggle]');
      if (extBtn) {
        toggleExtension(extBtn.getAttribute('data-ext-toggle'), extBtn.getAttribute('data-ext-cur') !== '1');
        return;
      }
      var extSub = t.closest('[data-ext-sub]');
      if (extSub && extSub.tagName === 'INPUT') {
        var pair = String(extSub.getAttribute('data-ext-sub') || '').split(':');
        if (pair.length === 2) {
          var patch = {};
          patch[pair[1]] = !!extSub.checked;
          toggleExtension(pair[0], true, patch);
        }
        return;
      }
      if (t.closest('#smSkInstall')) { installFromDir(); return; }
      if (t.closest('#smSkUpload')) { installFromZip(); return; }
      var skUp = t.closest('[data-sk-update]');
      if (skUp) { updatePack(skUp.getAttribute('data-sk-update'), skUp); return; }
      var skDel = t.closest('[data-sk-del]');
      if (skDel) { removePack(skDel.getAttribute('data-sk-del')); }
    });

    /* 厂商 / 接法 / 本机账号 / 型号勾选都是草稿字段：改完只重画可见块，不落盘。 */
    root.addEventListener('change', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      if (t.id === 'smAgBase') {
        /* 改了地址就把上次拉的清单作废：那是另一个端点上的型号 */
        if (state.agDraft) state.agDraft.base_url = String(t.value || '').trim();
        state.agCatalog = [];
        agPaintModelBox();
        agSetFetchHint('');
        return;
      }
      if (t.id === 'smAgWcAccount') {
        if (state.agDraft) state.agDraft.account = String(t.value || '');
        agPaintWcAccounts();
        return;
      }
      var box = t.closest('input[data-ag-model]');
      if (box) agToggleModel(box.getAttribute('data-ag-model'), !!box.checked);
    });

    /* 背景图：选完立刻上传，上传完立刻挂上（不等保存按钮 —— 这里没有保存按钮） */
    root.addEventListener('change', function (ev) {
      var t = ev.target;
      if (!t || t.id !== 'smWallFile') return;
      var f = t.files && t.files[0];
      t.value = '';
      if (f) uploadWall(f);
    });

    root.addEventListener('change', function (ev) {
      var id = ev.target && ev.target.id;
      if (id === 'netHost') {
        // 只在「自定义」时才露出输入框；切走时把值清掉，避免切换回预置值后
        // 还拿着上一次手填的地址去保存。
        var custom = ev.target.value === '__custom';
        if ($('netCustomRow')) $('netCustomRow').hidden = !custom;
        if (custom && $('netHostCustom')) $('netHostCustom').focus();
        else if ($('netHostCustom')) { $('netHostCustom').value = ''; clearDirtyFields(['netHostCustom']); }
        return;
      }
      if (id === 'mcpSwitch') {
        var on = ev.target.checked;
        patch({ enabled: on }, on ? '已打开：外面的 AI 现在可以连了' : '已关闭：端点现在回 404');
      } else if (id === 'mcpReadOnly') {
        var ro = ev.target.checked;
        patch({ read_only: ro }, ro ? '已切回只读：写工具从清单里隐藏了' : '已允许改画布：写工具已放开');
      } else if (id === 'mcpLan') {
        var lan = ev.target.checked;
        patch({ allow_lan: lan }, lan ? '已允许局域网访问（仍需令牌）' : '只允许本机访问了');
      } else if (id === 'authSwitch') {
        setAuthHint('改动还没生效：点「保存」后才开始要求登录（或不再要求）。');
      }
    });

    root.addEventListener('click', function (ev) {
      var id = ev.target && ev.target.id;
      if (id === 'mcpTokenToggle') toggleToken();
      else if (id === 'mcpRotate') rotate();
      else if (id === 'mcpSelfCheck') selfcheck();
      else if (id === 'netSave') saveNet();
      else if (id === 'netRestart') {
        if (!desk()) return;
        toast('正在重启应用…');
        setTimeout(function () { desk().restart(); }, 400);
      }
      else if (id === 'authSave') saveAuth();
      else if (id === 'smHomeBtn') changeHome();
      else if (id === 'smUpdCheck') checkUpdateNow();
      else if (id === 'smUpdGet') getPackage();
      else if (id === 'smUpdVerify') verifyPackage();
      else if (id === 'smUpdCopy') copySha();
      else if (id === 'smDistOpen') {
        var link = DIST && DIST.windows && DIST.windows.link;
        if (link) window.open(link, '_blank', 'noopener');
      }
      else if (id === 'smDistCopy') {
        var url = DIST && DIST.windows && DIST.windows.link;
        copyText(url || '')
          .then(function () { toast('下载链接已复制，提取码也在链接里'); })
          .catch(function (err) { toast(err.message, true); });
      }
      else if (id === 'mcpCopySnippet') {
        /* 片段常驻的是掩码版；复制时才显式取完整配置，不落 DOM */
        api('/api/mcp/reveal', 'POST', {})
          .then(function (out) { return copyText(out.snippet || ''); })
          .then(function () { toast('配置已复制，粘到客户端里重启就生效'); })
          .catch(function (err) { toast(err.message, true); });
      }
    });

    /* 嵌进来的页面会把浮层挂到顶层文档（provider-wizard 的「新建连接」.pw-modal、
       import-simple 的导入弹窗 .im-modal）：它们在设置弹窗 DOM 之外，却是合法落点。
       focusin 兜底曾把它们当「焦点跑到遮罩后面」，把焦点抢回分类按钮 —— 结果是在设置里
       打开向导后，Key 输入框怎么点都聚不上焦、什么都打不进去（2026-12-20 实测）。 */
    var TOP_OVERLAYS = '.cdlg-mask, .ux-toast-stack, .pw-modal, .im-modal';
    var TOP_OVERLAYS_OPEN =
      '.cdlg-mask:not([hidden]), .pw-modal:not([hidden]), .im-modal:not([hidden]), #uiThemePanel.open';
    function inTopOverlay(node) {
      return !!(node && node.closest && node.closest(TOP_OVERLAYS));
    }

    document.addEventListener('keydown', function (ev) {
      var key = (ev.key || '').toLowerCase();
      if ((ev.ctrlKey || ev.metaKey) && key === ',') { ev.preventDefault(); open(); return; }
      if (!root || root.hidden) return;
      /* 确认框（siteConfirm）与挂顶层的浮层压在设置之上时 Esc/Tab 归它们，一层一层退 */
      if (document.querySelector(TOP_OVERLAYS_OPEN)) return;
      if (key === 'escape') {
        ev.preventDefault();
        /* 有未保存草稿时 Esc 不许一声不吭关掉（2026-12-18 QA）：草稿机制
           本身是保留的，但用户不知道。第一次只提示，再按一次才关。 */
        if (Object.keys(dirtyDraft).length && Date.now() - escArmedAt > 3000) {
          escArmedAt = Date.now();
          toast('有未保存改动：草稿已保留，回来还在；再按一次 Esc 关闭', true);
          return;
        }
        escArmedAt = 0;
        close(); return;
      }
      if (key === 'tab') trapTab(ev);
    });

    /* 焦点陷阱：Tab 只在弹窗内循环（iframe 内部的 Tab 由嵌入页自己
       循环，焦点落到 iframe 元素本身仍在弹窗内）。focusin 兜底：
       程序/宿主把焦点挪到遮罩后面时拉回当前分类按钮；
       确认框、toast 栈与挂顶层的浮层是合法的弹窗外落点，不拦。 */
    function trapTab(ev) {
      /* 焦点在挂顶层的浮层里：Tab 归浮层自己循环，别把焦点拽回设置 */
      if (inTopOverlay(document.activeElement)) return;
      var items = Array.prototype.filter.call(
        root.querySelectorAll('button, input, select, textarea, a[href], iframe, [tabindex]:not([tabindex="-1"])'),
        function (el) { return !el.disabled && el.offsetParent !== null; });
      if (!items.length) { ev.preventDefault(); return; }
      var first = items[0];
      var last = items[items.length - 1];
      var active = document.activeElement;
      if (ev.shiftKey && (active === first || !root.contains(active))) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && (active === last || !root.contains(active))) {
        ev.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('focusin', function (ev) {
      if (!root || root.hidden) return;
      var t = ev.target;
      if (!t || root.contains(t)) return;
      if (inTopOverlay(t)) return;
      var btn = document.querySelector('[data-sm-tab="' + state.tab + '"]');
      if (btn && btn.focus) btn.focus({ preventScroll: true });
    });

    /* 鉴权表单里敲回车 = 点保存（两个输入框都算），省得每次去够鼠标 */
    root.addEventListener('keydown', function (ev) {
      var t = ev.target;
      if (ev.key !== 'Enter' || !t || (t.id !== 'authUser' && t.id !== 'authPass')) return;
      ev.preventDefault();
      saveAuth();
    });

    /* 右栏滚动 / 窗口改尺寸都会改变「下面还有没有」 */
    var pane = $('smPane');
    if (pane) pane.addEventListener('scroll', syncFade, { passive: true });
    window.addEventListener('resize', syncFade);
  }

  /* ------------------------------------------------------ 顶栏按钮注入 */

  /* 每个页面都能直达设置：有 .topbar 的页面在右侧挂一个滑块按钮（主题按钮旁边）。
     画布页没有 .topbar，也不再有侧栏项——顶栏右列的齿轮「设置」由
     canvas-topbar-tools.js 挂，它调本组件的 open()。
     /settings 落地页自己已经有按钮（data-sm-host），不再叠一个。 */
  function mountButton() {
    var bar = document.querySelector('.topbar');
    if (!bar || bar.querySelector('#smBtn')) return;
    if (document.body.getAttribute('data-sm-host') === '1') return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'smBtn';
    btn.className = 'icon-btn st-btn';
    btn.title = '设置（Ctrl+,）';
    btn.setAttribute('aria-label', '设置');
    btn.innerHTML = svg(ICON.slider);
    btn.addEventListener('click', function (ev) { ev.stopPropagation(); open(); });
    var themeBtn = bar.querySelector('#stBtn');
    if (themeBtn) bar.insertBefore(btn, themeBtn);
    else bar.appendChild(btn);
  }

  function boot() {
    if (IN_FRAME) return;              // iframe 里不叠第二层设置
    build();
    mountButton();
    // 侧栏「设置」项：app-nav / canvas-app-nav 用 data-settings-open 标它
    document.addEventListener('click', function (ev) {
      var link = ev.target && ev.target.closest
        ? ev.target.closest('[data-settings-open]') : null;
      if (!link) return;
      ev.preventDefault();
      open(link.getAttribute('data-settings-tab') || undefined);
    });
  }

  /* 栏里的 iframe 想让设置「跳到另一栏」时走这一条（执行端点「管理账号」→ 豆包账号）。
     为什么不用 href 直接跳 /doubao：iframe 里改 location 只换掉这一格的内容，
     弹窗还开着，用户看到的是一个没有侧栏的半页；改成父窗口开新页又把设置关掉了。
     所以发消息、由外层换栏——iframe 只表达「我要去哪一栏」，不自己改路由。
     校验 origin：只有同源的自己人（本项目页面）能让设置换栏。 */
  window.addEventListener('message', function (ev) {
    if (ev.origin !== location.origin) return;
    var data = ev.data || {};
    if (data.type !== 'tingyin:settings-tab' || !data.tab) return;
    var root = $('smRoot');
    if (data.anchor) state.anchor = String(data.anchor);
    if (root && !root.hidden) showTab(String(data.tab));
  });

  window.__settingsModal = {
    open: open, close: close, tab: function () { return state.tab; },
    /* 「AI 助手」栏的读写出口：用例直接调这里的纯逻辑，不必真点 DOM。
       与画布面板的 window.__agent.openConfig 写的是同一份 data/agents.json。 */
    agents: {
      load: loadAgents,
      list: function () { return state.agents || []; },
      open: showAgentForm,
      save: saveAgent,
      remove: deleteAgent,
      test: testAgent
    },
    /* refresh 是「我改了配置，重读一次」的入口：分发配置也要跟着重新拉，
       否则改完 distribution.json 还得重启页面才看到。 */
    refresh: function () {
      DIST = null;
      loadStatus();
      loadCounts();
      if (state.tab === 'general') loadMcp();
      /* 关于页要整块重画：数据目录、版本戳、安装包版本都可能刚变过。
         loadAbout 内部会重新拉 /api/status 并顺带 loadUpdate / loadDist。 */
      else if (state.tab === 'about') loadAbout(true);
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
