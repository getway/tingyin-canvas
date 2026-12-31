/* hardcode-audit: ui-form —— 导航项是界面形态，随组件走；审计跳过，新增模型/模板清单不在此列 */
/* 统一侧栏导航（独立组件，DOM 只写 #appNav 容器，不碰各页特有功能槽）
 *
 * 以前 7 个自建页各自硬编码一份侧栏：顺序不一、缺分组、高亮靠手写 on、
 * 加一个入口要改 7 个文件。现在一份 NAV_CONFIG 生成四组，按当前路径自动高亮。
 *
 * 用法：页面侧栏里放 <div id="appNav"></div>，末尾引本脚本（defer）。
 *   - 各页特有的项目树 / 分类树 / 引擎状态仍在页面自己的 side-foot 里，组件不接管。
 *     这类「当前页的对象树」放侧栏最上面（比全局导航更靠前），本组件不抢位置。
 *   - data-hide-current="1"：本页对象树里已有同一入口时，导航里那一项不再重复出现
 *     （画布管理页顶部已有「全部画布」，导航就不再来一条）。
 *   - 组件会派发 appnav:render 事件；计数徽标统一从 /api/apps 取真值，0 时隐藏，
 *     不再渲染占位 0（以前只有本页脚本会填，跨页面全是假 0）。
 *   - 分两组：创作 / 设置。**接入类页面不再单独成组**（2026-11-15 用户口径
 *     「接入全部放进设置」）：模型接入、执行端、插件、工作流互通收进 `/settings`
 *     的入口卡片，侧栏只留「设置」一项；这四个页面自己打开时高亮「设置」。
 *   - ?embed=1 时隐藏侧栏，供需要嵌入的页面复用整页。
 *   - 带界面的 v2 插件**不再**在侧栏各占一条（2026-12-09 用户口径：「插件界面这两个
 *     显示有点丑，默认都集成在插件管理里面」）。侧栏只在「设置」组留一条「插件管理」，
 *     上传 ZIP、看插件、打开插件界面都在那一页里完成，不再按 appid 动态发现。
 */
(function () {
  'use strict';

  // 四组信息架构：工作台（我在哪）/ 创作（怎么用模型）/ 资产（素材与提示词）/ 配置
  // 「模型应用」单应用调试页合并到「AI 应用」，不再单列，避免两个名字混淆。
  // 配置类三个子页由「插件管理」页内的配置台承载，侧栏不再各占一项。
  /* 一条链接一件事，不再用「工作台 / 创作 / 资产 / 配置」四个标题去装五个链接——
     每个标题底下只有 1~2 项时，标题本身比内容还占地方（用户 2026-11-14 口径：
     「精简化平台的菜单」）。分组留空则这一段不渲染标题。 */
  var ICON_CANVAS = '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>';
  var ICON_HOME = '<path d="M4 11.2 12 4l8 7.2"/><path d="M6.4 10v9.2h11.2V10"/>';
  var ICON_H3 = '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14M15 5v14M3 10h18"/>';
  var ICON_ASSETS = '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>';
  var ICON_TASKS = '<path d="M3 6l1.6 1.6L8 4M3 13l1.6 1.6L8 11M12 6h9M12 13h9M4 20h17"/>';
  var ICON_APPS = '<path d="M10 3c.8 6 2 7.2 8 8-6 .8-7.2 2-8 8-.8-6-2-7.2-8-8 6-.8 7.2-2 8-8ZM19 2v5m-2.5-2.5h5M18 16v6m-3-3h6"/>';
  var ICON_BELL = '<path d="M18 9a6 6 0 10-12 0c0 5-2.5 6-3 8h18c-.5-2-3-3-3-8"/><path d="M10 19h4"/>';
  /* 设置用滑块图标：两条横线带圆点 = 拧参数，比齿轮更像「偏好设置」且线条更少。
     接入组的四个图标（模型 / 服务器 / 插件 / 互换）已随分组删除：那四项现在只在
     设置页里以卡片出现，图标写在 settings.html 里，导航不再需要。 */
  var ICON_GEAR = '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/>';
  /* 插件管理用拼图，与应用、画布的图标区分。 */
  var ICON_PLUGIN = '<path d="M9 6V4a2.5 2.5 0 0 1 5 0v2h5v5h1a2.5 2.5 0 0 1 0 5h-1v5h-6v-1a2.5 2.5 0 0 0-5 0v1H3v-6h1a2.5 2.5 0 0 0 0-5H3V6z"/>';

  /* 两组：创作（我做什么）/ 设置（能力从哪来）。
     2026-11-15 第二次调整：用户口径「接入部分全部放到设置里面」，所以接入组
     不再占侧栏四条，全部收进 /settings——那页上半是四张入口卡（模型接入 /
     执行端 / 插件 / 工作流互通），下半是本机 MCP 工具登记表。
     设置单独成组而不是并进创作组：它管的是「配置」，不是「干活」。
     分组沿用 11-14 的口径：**每组至少三条才配一个标题**，但设置这一组是
     用户点名的区域标题，一条也保留——否则「设置」会看起来像创作组的第六项。

     2026-12-11 第三次调整：创作组按**工序**排，不再是功能罗列。
     开场是主页（总览），随后「分镜台」（审片），再是画布与素材，
     最后才是任务/消息这类与创作无关的记录。id 一个都没改：currentId() 与 e2e
     断言都按 id 走，改 id 会静默断高亮。 */
  var FULL = [
    { group: '创作', items: [
      /* 主页是落地页（/）：一张屏里给「继续创作」与「画布 × 灵感」。 */
      { id: 'home', label: '主页', href: '/', icon: ICON_HOME },
      /* 分镜台紧跟主页，是整条工序里最长的一段活。 */
      { id: 'h3', label: '分镜台', href: '/h3', icon: ICON_H3 },
      { id: 'canvas', label: '全部画布', href: '/canvas-list.html', icon: ICON_CANVAS },
      { id: 'assets', label: '素材库', href: '/asset-manager.html', icon: ICON_ASSETS },
      { id: 'apps', label: 'AI 应用', href: '/apps', badge: 'sideAppCount', icon: ICON_APPS },
      { id: 'tasks', label: '任务记录', href: '/tasks', icon: ICON_TASKS },
      /* 系统通知与右上角铃铛同一份未读徽标：铃铛负责填数，这里只留挂载点。
         与「任务记录」分工固定：任务跑完的结果归那边 + 画布活动栏，这里只收公告。 */
      { id: 'messages', label: '系统通知', href: '/messages', badge: 'sideMsgCount', icon: ICON_BELL },
    ]},
    { group: '设置', items: [
      /* 设置是浮层不是页面（AGENTS 9.3）：点击由 settings-modal.js 接管直接开弹窗，
         href 仍指 /settings —— 中键新开标签、JS 没起来时都还能落到落地页。
         插件管理单独留一条直达入口（2026-12-09 用户口径：上传与管理要有一个入口）：
         它只包含一页，却要先进设置弹窗再点卡片，等于把最常做的事藏两层。 */
      { id: 'plugins', label: '插件管理', href: '/plugins', icon: ICON_PLUGIN },
      { id: 'settings', label: '设置', href: '/settings', icon: ICON_GEAR, open: true },
    ]},
  ];

  /* 只有一张导航表。以前还有一份精简集，里面挂着「星图工作台 / 3D 导演台」，
     但这两个页面在本版本根本没有路由（实测 404），而精简集也从来没有任何
     页面启用过 —— 等于两条永远不会显示、显示了也是死链的配置。整份删掉。 */

  /* 插件界面以前按 /api/channel-plugins 动态发现、每装一个插件就在侧栏多一条，
     装两个就多出「插件界面」这一组两条链接——分组标题比内容还显眼，且入口有两个
     （侧栏一条、插件管理详情里一条）。现在只保留插件管理里的入口，侧栏不再发现。 */

  var ICON = function (body) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">' + body + '</svg>';
  };
  var esc = function (v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };

  function currentId(path) {
    path = (path || location.pathname).replace(/\.html$/, '').replace(/\/$/, '') || '/';
    // /static/<page>.html 是同一页的别名出口（app/main.py static_page），
    // 高亮判据按页面本身走，别让别名落到兜底的「全部画布」。
    if (path.indexOf('/static/') === 0) path = path.slice('/static'.length);
    // 主页：/ 与 /home 都算。必须排在最前——它和其它规则没有前缀冲突，
    // 但放在最后会被默认的 'canvas' 兜走，侧栏就永远高亮不出「主页」。
    if (path === '/' || path === '/home') return 'home';
    if (path.indexOf('/apps') === 0 || path.indexOf('/model-app') === 0) return 'apps';
    // 接入类页面都归到「设置」：它们只是设置里的几个入口，
    // 各自打开时高亮设置，用户才知道自己还在同一片区域里。
    // 高级调参是执行端的抽屉、参数面板是互通的抽屉，一并归进去，不再各占一项。
    // 插件管理是设置组里唯一有自己链接的一项，打开时就高亮它自己；
    // 其余接入页（含插件执行端）仍归「设置」，表示还在同一片配置区域里。
    if (path.indexOf('/plugins') === 0) return 'plugins';
    if (path.indexOf('/settings') === 0 || path.indexOf('/model-providers') === 0 ||
        path.indexOf('/pipelines') === 0 ||
        path.indexOf('/channels') === 0 || path.indexOf('/ext/') === 0 ||
        path.indexOf('/doubao') === 0 || path.indexOf('/internal') === 0 ||
        path.indexOf('/plugin-roots') === 0 || path.indexOf('/workflow-exchange') === 0 ||
        path.indexOf('/workflow-hub') === 0 || path.indexOf('/param-panel') === 0 ||
        /* 执行端（/comfy-simple）也是设置里的入口页，自己打开时归「设置」，
           别落到兜底的「全部画布」上（那会让侧栏指着不相干的一项）。 */
        path.indexOf('/comfy-simple') === 0 ||
        /* 云端 GPU（/xiangongyun）同理：设置弹窗的入口页，高亮「设置」，
           别落到兜底的「全部画布」（QA 2026-12-18）。 */
        path.indexOf('/xiangongyun') === 0 || path.indexOf('/lightcc') === 0) {
      return 'settings';
    }
    var extNav = window.__extUI && window.__extUI.manifest && window.__extUI.manifest().nav_prefixes;
    if (Array.isArray(extNav) && extNav.some(function (p) { return p && path.indexOf(p) === 0; })) {
      return 'settings';
    }
    if (path.indexOf('/asset-manager') === 0 || path.indexOf('/assets') === 0) return 'assets';
    if (path.indexOf('/tasks') === 0) return 'tasks';
    if (path.indexOf('/messages') === 0) return 'messages';
    // 插件界面（/plugin/<appid>/）不再单列，它一定是从插件管理打开的，高亮那一项。
    if (path.indexOf('/plugin/') === 0) return 'plugins';
    if (path === '/h3' || path.indexOf('/h3/') === 0) return 'h3';    // 画布管理页（含根路径 /canvases）
    return 'canvas';
  }

  function itemHtml(item, active) {
    var on = item.id === active ? ' on' : '';
    // 徽标默认隐藏；真实数量由 loadCounts() 填，取不到就干脆不显示。
    var badge = item.badge ? '<em id="' + esc(item.badge) + '" hidden></em>' : '';
    // open:true 的项由 settings-modal.js 拦下改成开弹窗（href 留作降级）
    var open = item.open ? ' data-settings-open="1"' : '';
    return '<a class="side-item' + on + '" href="' + esc(item.href) + '"' + open +
      (on ? ' aria-current="page"' : '') + ' aria-label="' + esc(item.label) + '"' +
      ' data-nav="' + esc(item.id) + '" title="' + esc(item.label) + '">' +
      ICON(item.icon) + '<span>' + esc(item.label) + '</span>' + badge + '</a>';
  }

  function render(host) {
    var cfg = FULL;
    var active = currentId();
    // 页面顶部已经有同一入口（画布管理页的「全部画布」）时，导航里不再重复一条
    var skipActive = host.getAttribute('data-hide-current') === '1';
    var html = '';
    cfg.forEach(function (section) {
      var items = section.items.filter(function (item) {
        return !(skipActive && item.id === active);
      });
      if (!items.length) return;          // 组内被清空就整组不渲染，不留孤立标题
      // group 为空 = 扁平列表：不画标题，避免「一个标题管一条链接」
      if (section.group) html += '<div class="side-group">' + esc(section.group) + '</div>';
      items.forEach(function (item) { html += itemHtml(item, active); });
    });
    host.innerHTML = html;
    appendExtNav(host, active, skipActive);
    host.setAttribute('data-nav-rendered', '1');
    document.dispatchEvent(new CustomEvent('appnav:render', {
      detail: { edition: 'full', active: active }
    }));
  }

  function appendExtNav(host, active, skipActive) {
    var ui = window.__extUI;
    var list = (ui && typeof ui.navItems === 'function') ? ui.navItems() : [];
    if (!list.length || host.querySelector('[data-ext-nav-group]')) return;
    var grouped = {};
    list.forEach(function (it) {
      if (!it || !it.id || !it.href) return;
      if (skipActive && it.id === active) return;
      var g = String(it.group || '扩展');
      (grouped[g] = grouped[g] || []).push(it);
    });
    Object.keys(grouped).forEach(function (gName) {
      var wrap = document.createElement('div');
      wrap.setAttribute('data-ext-nav-group', gName);
      var out = '<div class="side-group">' + esc(gName) + '</div>';
      grouped[gName].forEach(function (it) { out += itemHtml(it, active); });
      wrap.innerHTML = out;
      host.appendChild(wrap);
    });
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('extui:ready', function () {
      var host = document.getElementById('appNav');
      if (host && host.getAttribute('data-nav-rendered') === '1') {
        appendExtNav(host, currentId(), host.getAttribute('data-hide-current') === '1');
      }
    });
  }

  // 配置台把设置 / 互通 / 参数页嵌进插件管理页的 iframe：?embed=1 时
  // 只去掉侧栏与「返回插件管理」，页面功能与业务脚本一字不改。
  //
  // 2026-11-29 补一条判据：**被 iframe 嵌着也算嵌入**。原来只看 query，但页面
  // 内部的跳转会丢掉它（互通页点「参数面板」是普通 <a href>，iframe 里整页跳过去
  // 就变成 /param-panel，embed=1 没了），结果是设置弹窗里又长出一整套侧栏、
  // 页面套页面。判断「是不是在 iframe 里」比判断 query 稳，对所有嵌入方都成立，
  // 也不用逼每个链接自己记得带参数。
  function embedded() {
    return /[?&]embed=1(?:&|$)/.test(location.search) || window.self !== window.top;
  }

  function applyEmbed() {
    if (!embedded()) return false;
    document.documentElement.setAttribute('data-embed', '1');
    Array.prototype.forEach.call(document.querySelectorAll('.side'), function (el) {
      el.style.display = 'none';
    });
    Array.prototype.forEach.call(
      document.querySelectorAll('.topbar a[href="/plugins"]'), function (el) {
        el.style.display = 'none';
      });
    return true;
  }

  // 与应用页的统计口径一致，包含已接入的外部模型。
  function loadCounts() {
    if (!window.fetch || !document.getElementById('sideAppCount')) return;
    fetch('/api/apps?scope=all').then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        var badge = document.getElementById('sideAppCount');
        if (!badge || !data) return;
        var n = Number((data.totals || {}).apps || 0);
        badge.textContent = String(n);
        badge.hidden = !n;
      }).catch(function () { /* 接口不可用：徽标保持隐藏，不显示假 0 */ });
  }

  function boot() {
    var isFrame = applyEmbed();
    var host = document.getElementById('appNav');
    if (host && !host.getAttribute('data-nav-rendered')) render(host);
    // iframe 里仍渲染侧栏 DOM（业务脚本靠 null 守卫跳过），但不发计数请求
    if (host && !isFrame && !host.hasAttribute('data-counts-started')) {
      host.setAttribute('data-counts-started', '1');
      loadCounts();
    }
  }

  // 脚本同步放在 body 末尾、业务脚本之前：此刻 #appNav 容器已解析完，立即渲染，
  // 这样业务脚本里 $('#sideXxxCount') 更新徽标时元素已存在，不会拿到 null。
  // 兜底：万一被改成 defer / 异步，DOMContentLoaded 再补一次（render 有幂等保护）。
  boot();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  }
  window.__appNav = { render: render, currentId: currentId, boot: boot,
                      loadCounts: loadCounts, embedded: embedded };
})();
