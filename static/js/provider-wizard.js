/* 新建连接向导：选择 API 厂商 → 填连接信息 → 勾选型号（AGENTS 13.5 / 4.59）
 *
 * 厂商清单来自 `workflows/_spec/vendors.json` 与已装渠道插件（`GET /api/model-providers/vendors`
 * 合并读出来）。**纯对话（只有 text）的厂商不摆在这里**：那几家归「AI 助手」（它的厂商卡
 * 默认就带三家对话厂商）。要加一家生图 / 视频厂商 = 装一个厂商插件包，这一页不用动；
 * 表里没有的走「自定义接口」，字段与协议自己填。
 *
 * 四条不破的规矩：
 *   1. **草稿不落盘**。验证 / 拉模型走 `/api/provider-wizard/{test,catalog}`，不写
 *      providers.json、不写 Key；点取消什么都不留下。只有「添加厂商」才 commit。
 *   2. **只读探测**。验证连接打 GET /models，绝不发 /chat/completions —— 后者是一次
 *      真实计费调用，设置页不该有「点一下就扣钱」的按钮。
 *   3. **Key 只写不读**：密码框不预填、不回显，列表里只显示后端给的末四位。
 *   4. **来源如实**：内置预设型号标「预设」，拉到的标「目录」，手工填的标「手填」；
 *      只有拉成功那次才允许把目录来源写成 remote。
 *
 * 挂载 window.top.document：设置弹窗用 iframe ?embed=1 嵌了 /model-providers，
 * 浮层挂在 iframe 里会被裁掉。CSS 动态注入，版本戳只认 __ASSET_V__。
 */
(function () {
  'use strict';

  var host;
  try { host = (window.top && window.top.document) ? window.top : window; }
  catch (e) { host = window; }
  var inFrame = host !== window;
  var doc = host.document;

  if (host.__providerWizardOpen) {
    window.__providerWizardOpen = host.__providerWizardOpen;
    window.__providerWizardClose = host.__providerWizardClose;
    if (inFrame) {
      host.__providerWizardFrame = document;
      bindDelegate(document, host.__providerWizardOpen);
    }
    return;
  }
  if (inFrame) host.__providerWizardFrame = document;

  var CSS_HREF = '/static/css/provider-wizard.css?v=' +
    (host.__ASSET_V__ || window.__ASSET_V__ || '');
  var WIZ = '/api/provider-wizard';
  var VENDORS = '/api/model-providers/vendors';
  var PROVIDERS = '/api/model-providers';
  var CAPS = [
    ['text', '文本'], ['image', '图片'], ['video', '视频'],
    ['audio', '音频'], ['multimodal', '多模态']
  ];
  /* 筛选按**产物类型**分：这个弹窗要回答的只有一件事 —— 这个型号产什么。
     不再提供「AI 助手 / 画布生成」两个用途档：助手模型归设置 →「AI 助手」栏
     自己建（那里管 `data/agents.json`），在这里勾了也进不去助手下拉；留着只会
     让人以为「勾了 AI 助手就能用」，实际白勾（2026-12-09 用户口径）。
     每行的 capability 下拉仍是唯一可编辑源，`uses` 由它推（见 `usesForCap`）。 */
  var FILTERS = [['all', '全部']].concat(CAPS);
  var CAP_GROUPS = [
    ['text', '文本', '对话 / 理解类型号；要当助手用请到设置 →「AI 助手」栏'],
    ['image', '图片', '产物是图片：进画布「图片」节点菜单'],
    ['video', '视频', '产物是视频：进画布「视频」节点菜单'],
    ['audio', '音频', '产物是语音 / 音乐'],
    ['multimodal', '多模态', '文本与图像都能处理']
  ];

  /* 用途与能力由「模态」推：文本→助手，图片/视频/音频→生成，多模态两边都算。
     与后端 domains.uses_of 同一套判定，只是这里给的是候选值。 */
  function usesForCap(cap) {
    if (cap === 'multimodal') return ['chat', 'generate'];
    return cap === 'text' ? ['chat'] : ['generate'];
  }

  function kindsForCap(cap) {
    return cap === 'multimodal' ? ['text', 'image', 'audio', 'video'] : [cap];
  }
  var POLICY_NOTE = {
    'openai-compatible': '使用 Chat Completions、Bearer Key 和 OpenAI SSE；验证连接打 GET /models，不产生计费。',
    'local-openai': '本地 OpenAI 兼容服务；可不填 Key，验证连接打 GET /models。',
    'media-async': '通用 REST 媒体：提交 + 轮询，参考图按公网链接传；协议可在高级表单里改。',
    'openai-video': '视频 / 图片异步任务：提交回任务号 → 轮询 → 取成片，参考素材会自动换成上游公网链接。型号可以直接勾下面的预设；手填时大小写与空格要和厂商文档一致。',
    'media-sync': '通用 REST 同步返回，参考图按公网链接传；协议可在高级表单里改。',
    'generic-rest': '未分类外部 REST：只登记连接，协议骨架需要在高级表单里补齐。'
  };
  var SOURCE_LABEL = { remote: '目录', preset: '预设', manual: '手填' };

  var state = {
    vendors: [], vendorsPath: '', vendorErrors: [], vendorsLoaded: false,
    /* mode：`connect` = 新建连接（两步）；`models` = 给已有连接加型号
       （跳过第一步与连接信息，只留型号列表 + 手填）。两条走同一份界面，
       所以「加型号」看到的就是「刚接入」那个样子，不再另有一张长表单。 */
    mode: 'connect', provider: null,
    step: 'pick', vendor: null, siteId: '',
    policies: [], rows: [], filter: 'all', q: '', emptyText: '', busy: false,
    catalogSource: 'manual', catalogIds: [], catalogAll: [], verified: false,
    onlySelected: false, catalogTruncated: false, dirtyBase: ''
  };
  var CATALOG_LIMIT = 200, COMMIT_LIMIT = 60;
  var modal = null;

  function esc(v) { return window.TingyinDOM.esc(v); }
  function $(id) { return doc.getElementById(id); }
  function capLabel(v) {
    for (var i = 0; i < CAPS.length; i++) if (CAPS[i][0] === v) return CAPS[i][1];
    return '文本';
  }
  /* 价格/上下文统一口径（与接入页、picker 同一套文案）：有价写 ≈¥x/次起，
     没声明明说未声明，不编数。 */
  function priceText(r) {
    var v = String((r && (r.price || r.credit_hint)) || '').trim();
    if (v) return v.indexOf('¥') >= 0 && v.indexOf('≈') < 0 ? '≈' + v : v;
    if (r && r.billing === 'free') return '本地免费';
    if (r && r.billing === 'credits') return '按点数计费';
    return '价格未声明';
  }
  function ctxText(r) {
    var n = Number((r && (r.context_window || r.context_length || r.ctx)) || 0);
    if (!(n > 0)) return '';
    var v = n >= 1000000 ? (Math.round(n / 100000) / 10) + 'M'
      : n >= 1000 ? Math.round(n / 1000) + 'K' : String(n);
    return '上下文 ' + v;
  }
  function metaBadges(r) {
    var ctx = ctxText(r);
    return '<span class="pw-mmeta" title="价格为厂商目录/插件声明的起价，实际以厂商账单为准">'
      + esc(priceText(r)) + '</span>'
      + (ctx ? '<span class="pw-mmeta">' + esc(ctx) + '</span>' : '');
  }
  /* 错误人话：errno/英文原文不许漏到界面（ux-gap-C #9）。 */
  function humanize(msg) {
    var t = String(msg || '未知原因');
    if (/Connection refused|Errno 111|ECONNREFUSED/i.test(t))
      return '连不上这个地址：对方拒绝连接——多半是地址/端口不对，或服务没启动';
    if (/timed out|timeout|Errno 110/i.test(t)) return '连接超时：地址可能不对，或网络/代理挡住了';
    if (/Name or service not known|getaddrinfo|Errno -2|nodename/i.test(t))
      return '域名解析不了：检查地址拼写与网络';
    if (/SSL|certificate/i.test(t)) return 'HTTPS 证书校验失败：检查地址是不是 https、证书是否过期';
    return t.replace(/^连不上[:：]\s*连不上地址[:：]\s*/,'连不上这个地址：')
      .replace(/\[Errno \d+\]\s*/g, '');
  }
  function askClose() {
    var opts = { title: '放弃未保存的修改？',
      message: '向导里填的内容和勾选还没保存，关掉就没了。',
      okText: '放弃并关闭', danger: true };
    if (host.siteConfirm) return host.siteConfirm(opts);
    if (window.siteConfirm) return window.siteConfirm(opts);
    return Promise.resolve(confirm(opts.message));
  }

  var TEMPLATE = ''
    + '<div class="pw-modal" id="providerWizard" hidden>'
    + '  <div class="pw-card" role="dialog" aria-modal="true" aria-label="新建连接">'
    /* ---- 第一步：挑厂商 ---- */
    + '    <div class="pw-screen" id="pwPick">'
    + '      <div class="pw-head">'
    + '        <div><div class="pw-crumb">新建连接</div><h3>选择 API 厂商</h3></div>'
    + '        <div class="spacer"></div>'
    + '        <button class="pw-x" id="pwPickClose" type="button" title="关闭">✕</button>'
    + '      </div>'
    + '      <div class="pw-body">'
    + '        <p class="pw-lead">选定厂商后只需填 Key：地址、认证方式、接线策略按预设带出来。</p>'
    + '        <div class="pw-grid" id="pwGrid"></div>'
    + '        <p class="pw-preset-path" id="pwPresetPath"></p>'
    + '      </div>'
    + '    </div>'
    /* ---- 第二步：连接信息 + 启用模型 ---- */
    + '    <div class="pw-screen" id="pwForm" hidden>'
    + '      <div class="pw-head">'
    + '        <div class="pw-ident"><span class="pw-av" id="pwAv">自</span>'
    + '          <div><div class="pw-crumb" id="pwCrumb">新建连接</div><h3 id="pwTitle">自定义接口</h3></div></div>'
    + '        <div class="spacer"></div>'
    + '        <button class="pw-link" id="pwAdvanced" type="button">高级表单</button>'
    + '        <button class="pw-x" id="pwClose" type="button" title="关闭">✕</button>'
    + '      </div>'
    + '      <div class="pw-body">'
    + '        <div id="pwConnBox">'
    + '        <div class="pw-sec"><b>连接信息</b>'
    + '          <span id="pwSecHint">兼容接口；非标准协议在高级表单里单独声明</span>'
    + '          <button class="pw-link" id="pwSwitch" type="button">更换厂商</button></div>'
    + '        <div class="pw-notice" id="pwVendorNote" hidden></div>'
    + '        <label class="pw-field"><span>连接名称</span>'
    + '          <input id="pwLabel" type="text" maxlength="60" placeholder="给这条连接起个名字"></label>'
    + '        <div class="pw-field" id="pwSiteField" hidden><span>API 站点</span>'
    + '          <select id="pwSite"></select></div>'
    + '        <div class="pw-field" id="pwPolicyField"><span>接口协议</span>'
    + '          <select id="pwPolicy"></select>'
    + '          <em id="pwPolicyNote"></em></div>'
    + '        <div class="pw-grid2">'
    + '          <label class="pw-field"><span>API Key <i id="pwKeyNeed">*</i></span>'
    + '            <input id="pwKey" type="password" autocomplete="new-password" spellcheck="false" placeholder="只写不读，保存后仅显示末四位"></label>'
    + '          <label class="pw-field"><span>接口地址 <i>*</i></span>'
    + '            <input id="pwBase" type="text" spellcheck="false" placeholder="https://api.example.com/v1"></label>'
    + '        </div>'
    + '        <div class="pw-links" id="pwLinks" hidden></div>'
    + '        <div class="pw-verify" id="pwVerify">'
    + '          <button class="pw-btn" id="pwTest" type="button">验证连接</button>'
    + '          <span id="pwTestState">只读探测，不产生计费</span>'
    + '        </div>'
    + '        <div class="pw-stages" id="pwStages" hidden></div>'
    + '        <details class="pw-more"><summary>高级选项（认证方式 / 请求头 / 备注）</summary>'
    + '          <div class="pw-more-grid">'
    + '            <label class="pw-field"><span>认证方式</span><select id="pwAuthMode">'
    + '              <option value="header">请求头（Bearer）</option><option value="query">查询参数</option>'
    + '              <option value="jwt-aksk">AK/SK 签 JWT（可灵）</option><option value="none">不需要认证</option></select></label>'
    + '            <label class="pw-field"><span>请求头名</span>'
    + '              <input id="pwAuthHeader" type="text" value="Authorization"></label>'
    + '            <label class="pw-field"><span>前缀</span>'
    + '              <input id="pwAuthPrefix" type="text" value="Bearer "></label>'
    + '            <label class="pw-field"><span>备注（可选）</span>'
    + '              <input id="pwNotes" type="text" placeholder="例如：走代理、限流 10 次/分"></label>'
    + '          </div>'
    + '          <p>参考图怎么发由「接口协议」对应的接线策略决定（base64 / 公网链接），'
    + '            这里不额外登记图床；需要自定义上传端点时，在高级表单里补请求头与协议。</p>'
    + '        </details>'
    + '        </div>'
    /* 给已有连接加型号时，连接信息不再可编辑：这里只摆一行只读摘要
       （地址 / 协议 / Key 末四位），剩下的与新建连接完全同一套界面。 */
    + '        <div class="pw-ro" id="pwRo" hidden></div>'
    + '        <div class="pw-sec pw-sec-models"><b id="pwModelsTitle">启用模型</b>'
    + '          <span id="pwModelsHint">按产物类型筛：文本 / 图片 / 视频 / 音频</span>'
    + '          <button class="pw-btn" id="pwFetch" type="button">拉取模型</button></div>'
    + '        <div class="pw-find"><input id="pwSearch" type="search" spellcheck="false"'
    + '          autocomplete="off" placeholder="搜型号名（不区分大小写，与上面的类型筛选叠加）"></div>'
    + '        <div class="pw-filters" id="pwFilters"></div>'
    + '        <div class="pw-batch" id="pwBatch">'
    + '          <button class="pw-btn" id="pwSelVisible" type="button">全选当前筛选</button>'
    + '          <button class="pw-btn" id="pwSelInvert" type="button">反选当前筛选</button>'
    + '          <button class="pw-btn" id="pwSelClear" type="button">清空已选</button>'
    + '          <button class="pw-btn" id="pwOnlySel" type="button" aria-pressed="false">只看已选</button>'
    + '          <span id="pwBatchHint"></span></div>'
    + '        <div class="pw-trunc" id="pwTrunc" hidden></div>'
    + '        <div class="pw-empty" id="pwEmpty">还没有模型。点「拉取模型」向厂商要目录，或在下面手动输入模型 ID。</div>'
    + '        <div class="pw-rows" id="pwRows"></div>'
    + '        <div class="pw-add">'
    + '          <input id="pwManualId" type="text" spellcheck="false" placeholder="手动输入模型 ID">'
    + '          <input id="pwManualLabel" type="text" placeholder="显示名称（可选）">'
    + '          <select id="pwManualCap"></select>'
    + '          <button class="pw-btn" id="pwManualAdd" type="button" title="添加到清单">＋</button>'
    + '        </div>'
    + '      </div>'
    + '      <div class="pw-foot">'
    + '        <span id="pwFootHint">至少选择一个模型</span>'
    + '        <div class="spacer"></div>'
    + '        <button class="pw-btn" id="pwCancel" type="button">取消</button>'
    + '        <button class="pw-btn primary" id="pwSubmit" type="button" disabled>添加厂商</button>'
    + '      </div>'
    + '    </div>'
    + '  </div>'
    + '</div>';

  function injectCss() {
    if (doc.querySelector('link[data-pw-css]')) return;
    var link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-pw-css', '1');
    doc.head.appendChild(link);
  }

  function bareIfNeeded() {
    var card = '';
    try { card = host.getComputedStyle(doc.documentElement).getPropertyValue('--card'); }
    catch (e) { card = ''; }
    modal.classList.toggle('pw-bare', !String(card || '').trim());
  }

  function ensure() {
    if (modal) return modal;
    injectCss();
    var box = doc.createElement('div');
    box.innerHTML = TEMPLATE;
    modal = box.firstChild;
    doc.body.appendChild(modal);
    bareIfNeeded();
    modal.addEventListener('click', onClick);
    modal.addEventListener('change', onFormChange);
    modal.addEventListener('input', onFormInput);
    doc.addEventListener('keydown', onKey);
    return modal;
  }

  async function api(path, body, method) { return window.TingyinAPI.jsonWizard(path, body, method); }

  function note(msg, bad) {
    var el = $('pwFootHint');
    if (!el) return;
    el.textContent = msg;
    el.className = bad ? 'is-bad' : (msg.indexOf('已添加') >= 0 ? 'is-ok' : '');
  }
  function busy(on) {
    state.busy = !!on;
    ['pwTest', 'pwFetch', 'pwSubmit', 'pwManualAdd'].forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = !!on || (id === 'pwSubmit' && !selected().length);
    });
  }

  /* ------------------------------------------------------------ 第一步：厂商表 */

  // 这条厂商是插件带来的还是随包内置的。两处来源共用一个列表，但用户有权知道
  // 「这一家是哪来的」——卸载插件后它会消失，内置那份不会。
  function isPlugin(v) {
    return String((v && v.source) || '').indexOf('plugin:') === 0;
  }

  // 只出文本的厂商不在这里新建连接：放进 AI 助手设置里选厂商、填 Key、测通再用。
  // 图像 / 视频 / 多模态厂商仍走这套向导，避免把生成模型入口一起搬走。
  function isLlmOnly(v) {
    var domains = (v && v.domains) || [];
    if (!domains.length) return false;
    for (var i = 0; i < domains.length; i++) {
      if (String(domains[i]) !== 'text') return false;
    }
    return true;
  }

  /* 厂商头像：包里有图标就用图，没有才回落到 abbr 色块。
     图标地址由后端拼好（/plugin/<appid>/assets/<file>），前端不碰插件目录结构。 */
  function avatar(v) {
    if (v && v.icon_url) {
      return '<span class="pw-av has-icon"><img src="' + esc(v.icon_url) + '" alt=""'
        + ' loading="lazy" onerror="this.parentNode.classList.remove(\'has-icon\')"></span>';
    }
    return '<span class="pw-av" data-tone="' + esc((v && v.tone) || 'info') + '">'
      + esc((v && v.abbr) || '') + '</span>';
  }

  function renderGrid() {
    var rows = state.vendors.filter(function (v) { return !isLlmOnly(v); });
    var cards = rows.map(function (v) {
      return '<button class="pw-vcard" type="button" data-vendor="' + esc(v.id) + '">'
        + avatar(v)
        + '<span class="pw-vmain"><b>' + esc(v.label) + '</b>'
        + '<small>' + esc(v.desc || v.policy_label || '') + '</small>'
        + ((v.badges || []).length ? '<span class="pw-vbadges">'
            + v.badges.map(function (x) {
                return '<i class="pw-vbadge" data-tone="' + esc(x.tone || 'info') + '">'
                  + esc(x.label) + '</i>';
              }).join('') + '</span>' : '')
        + (isPlugin(v) ? '<i class="pw-vbadge is-plugin">插件 · '
            + esc(v.plugin_label || String(v.source).split(':')[1] || '') + '</i>' : '')
        + (v.installed ? '<i class="pw-vbadge">已有连接</i>' : '') + '</span>'
        + '<span class="pw-vchev">›</span></button>';
    }).join('');
    var custom = '<button class="pw-vcard is-custom" type="button" data-vendor="">'
      + '<span class="pw-av" data-tone="warn">自</span>'
      + '<span class="pw-vmain"><b>自定义接口</b>'
      + '<small>表里没有的中转站 / 自建网关：自己填地址与协议</small></span>'
      + '<span class="pw-vchev">›</span></button>';
    $('pwGrid').innerHTML = cards + custom;
    var errs = (state.vendorErrors || []).length
      ? '（配置有 ' + state.vendorErrors.length + ' 处问题：' + state.vendorErrors.join('；') + '）'
      : '';
    var byPlugin = rows.filter(isPlugin).length;
    var moved = state.vendors.length - rows.length;
    // 纯对话厂商已过滤（上面 isLlmOnly 那段），这一页剩下的靠插件带进来：文案先说「插件」，
    // 别再把用户引去改内置文件。
    $('pwPresetPath').textContent = state.vendorsPath
      ? (byPlugin
        ? '厂商清单来自 ' + state.vendorsPath + '：其中 ' + byPlugin
          + ' 家由渠道插件带入，装卸插件即时生效。'
        : '厂商一律由插件带进来：装上厂商插件包，这里就会多出一家；'
          + '表里没有的中转站 / 自建网关用下面的「自定义接口」。')
        + (moved ? '仅 LLM 的 ' + moved + ' 家已移到「AI 助手」里配置。' : '') + errs
      : errs || '暂时读不到厂商清单，先用「自定义接口」。';
  }

  async function loadVendors() {
    if (state.vendorsLoaded) return;
    try {
      var data = await api(VENDORS, null, 'GET');
      state.vendors = data.vendors || [];
      state.vendorsPath = data.path || '';
      state.vendorErrors = data.errors || [];
      state.vendorsLoaded = true;
    } catch (e) {
      state.vendors = [];
      state.vendorErrors = ['读不到厂商预设：' + e.message];
    }
    renderGrid();
  }

  /* 选中一家厂商：把地址 / 认证 / 策略 / 领域按预设带出来，只说一遍的地方说一遍。 */
  function pickVendor(id) {
    var v = null;
    state.vendors.forEach(function (row) { if (row.id === id) v = row; });
    state.vendor = v || null;
    state.siteId = v ? (v.default_site || '') : '';
    state.step = 'form';
    state.rows = [];
    state.catalogIds = []; state.catalogAll = [];
    state.catalogSource = 'manual';
    state.filter = 'all';
    clearQuery();
    var av = $('pwAv');
    av.className = 'pw-av' + (v && v.icon_url ? ' has-icon' : '');
    av.setAttribute('data-tone', v ? (v.tone || 'info') : 'warn');
    if (v && v.icon_url) {
      av.innerHTML = '<img src="' + esc(v.icon_url) + '" alt=""'
        + ' onerror="this.parentNode.className=\'pw-av\'">';
    } else {
      av.textContent = v ? v.abbr : '自';
    }
    $('pwCrumb').textContent = '新建连接';
    $('pwTitle').textContent = v ? v.label : '自定义接口';
    $('pwSecHint').textContent = v
      ? '地址、认证与接线策略按预设填好，一般只需要填 Key'
      : '兼容接口；非标准协议在高级表单里单独声明';
    $('pwLabel').value = v ? v.label : '自定义接口';
    $('pwPolicy').value = v ? v.policy_id : ($('pwPolicy').value || state.defaultPolicy || '');
    $('pwBase').value = v ? siteBase(v, state.siteId) : '';
    $('pwKey').value = '';
    /* 认证方式也必须按预设带出来：Ollama / LM Studio 是免鉴权，默认成「请求头 Bearer」
       会让它们被标成「未配 Key」，还会往本机请求里塞一个空的 Authorization。 */
    var auth = (v && v.auth) || { mode: 'header', header: 'Authorization', prefix: 'Bearer ' };
    $('pwAuthMode').value = auth.mode || 'header';
    $('pwAuthHeader').value = auth.header || 'Authorization';
    $('pwAuthPrefix').value = auth.prefix == null ? 'Bearer ' : auth.prefix;
    $('pwAuthHeader').disabled = (auth.mode || 'header') !== 'header';
    $('pwAuthPrefix').disabled = (auth.mode || 'header') !== 'header';
    $('pwKeyNeed').textContent = (auth.mode || 'header') === 'none' ? '（不需要）' : '*';
    var noteBox = $('pwVendorNote');
    var notes = [];
    if (v && v.note) notes.push(v.note);
    /* 已经建过连接的厂商：与其让用户填完 Key 再吃一个 409，不如现在说清楚。 */
    if (v && v.installed) {
      notes.push('这家已经有一条连接了：要改它请回列表点「编辑」，这里再加会被拒绝。');
    }
    noteBox.textContent = notes.join(' ');
    noteBox.hidden = !notes.length;
    renderSite(v);
    renderLinks(v);
    renderPolicies();
    $('pwTestState').textContent = '只读探测，不产生计费';
    $('pwTestState').className = '';
    /* 预设里带型号的厂商先把候选摆出来（标「预设」，不是「已验证」）：
       不点「拉取模型」也看得到东西，但来源一眼能分清。 */
    if (v && (v.models || []).length) {
      state.rows = v.models.map(function (m) {
        return { name: m.name, label: m.label || m.name,
                 capability: m.capability || 'text',
                 kinds: m.kinds || kindsForCap(m.capability || 'text'),
                 uses: m.uses || usesForCap(m.capability || 'text'),
                 price: m.price || '', billing: m.billing || '',
                 context_window: m.context_window || m.context_length || 0,
                 description: m.description || '', aliases: m.aliases || [],
                 selected: false, source: 'preset' };
      });
      note('下面是内置预设型号（未验证权限），勾选后可直接添加');
    } else {
      note('至少选择一个模型');
    }
    showStep('form');
    renderRows();
    markClean();
    try { $('pwKey').focus(); } catch (e) { /* noop */ }
  }

  function siteBase(v, siteId) {
    var sites = (v && v.sites) || [];
    for (var i = 0; i < sites.length; i++) if (sites[i].id === siteId) return sites[i].base;
    return sites.length ? sites[0].base : '';
  }

  function renderSite(v) {
    var sites = (v && v.sites) || [];
    var field = $('pwSiteField');
    if (sites.length < 2) { field.hidden = true; $('pwSite').innerHTML = ''; return; }
    field.hidden = false;
    $('pwSite').innerHTML = sites.map(function (s) {
      return '<option value="' + esc(s.id) + '"' + (s.id === state.siteId ? ' selected' : '') + '>'
        + esc(s.label) + '（' + esc(String(s.base).replace(/^https?:\/\//, '')) + '）</option>';
    }).join('');
  }

  function renderLinks(v) {
    var box = $('pwLinks');
    var out = [];
    if (v && v.console) {
      out.push('<a href="' + esc(v.console) + '" target="_blank" rel="noreferrer noopener">'
        + '前往厂商控制台</a>');
    }
    if (v && v.signup) {
      out.push('<a href="' + esc(v.signup) + '" target="_blank" rel="noreferrer noopener">'
        + '注册 / 邀请码</a>');
    }
    if (v && v.docs) {
      out.push('<a href="' + esc(v.docs) + '" target="_blank" rel="noreferrer noopener">接口文档</a>');
    }
    box.innerHTML = out.join('<span> · </span>');
    box.hidden = !out.length;
  }

  function showStep(step) {
    state.step = step;
    $('pwPick').hidden = step !== 'pick';
    $('pwForm').hidden = step !== 'form';
    if (step === 'pick') { loadVendors(); renderGrid(); }
  }

  /* ------------------------------------------------------------ 第二步：表单 */

  function authOf() {
    return {
      mode: $('pwAuthMode').value,
      header: $('pwAuthHeader').value.trim() || 'Authorization',
      prefix: $('pwAuthPrefix').value,
      query: 'api_key'
    };
  }

  function shape() {
    return {
      vendor_id: state.vendor ? state.vendor.id : '',
      site_id: state.siteId || '',
      label: $('pwLabel').value.trim() || '自定义接口',
      base: $('pwBase').value.trim(),
      policy_id: $('pwPolicy').value,
      key: $('pwKey').value.trim(),
      auth: authOf(),
      headers: {},
      notes: $('pwNotes').value.trim(),
      domains: state.vendor ? (state.vendor.domains || []) : []
    };
  }

  function requireBase() {
    var base = shape().base;
    if (!/^https?:\/\//i.test(base)) {
      note('接口地址要以 http:// 或 https:// 开头', true);
      return false;
    }
    return true;
  }

  function selected() {
    syncRows();
    return state.rows.filter(function (r) { return r.selected; });
  }

  function syncRows() {
    var nodes = $('pwRows').querySelectorAll('.pw-row');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var name = node.getAttribute('data-name');
      var row = null;
      for (var j = 0; j < state.rows.length; j++) if (state.rows[j].name === name) row = state.rows[j];
      if (!row) continue;
      /* 已添加那几行只有一个禁用的勾选框，没有可改的控件：按元素在不在读，
         不给「灰行」硬套一份不存在的输入框。 */
      var selEl = node.querySelector('.pw-sel');
      if (selEl) row.selected = selEl.checked;
      var labelEl = node.querySelector('.pw-mlabel');
      if (labelEl) row.label = labelEl.value.trim() || row.name;
      var capEl = node.querySelector('.pw-mcap');
      if (!capEl) continue;
      var capValue = capEl.value;
      /* 改模态 = 同时改用途与能力：文本进助手，图片/视频/音频进生成，多模态两边。
         三处必须一起变，只改一个会让这一行在界面上属于 A 组、落盘却在 B 组。 */
      if (row.capability !== capValue) {
        row.capability = capValue;
        row.kinds = kindsForCap(capValue);
        row.uses = usesForCap(capValue);
      }
    }
  }

  function renderPolicies() {
    var opts = state.policies.map(function (p) {
      return '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>';
    }).join('');
    $('pwPolicy').innerHTML = opts;
    var manual = CAPS.map(function (c) {
      return '<option value="' + c[0] + '"' + (c[0] === 'text' ? ' selected' : '') + '>' + c[1] + '</option>';
    }).join('');
    $('pwManualCap').innerHTML = manual;
    if (state.defaultPolicy && !$('pwPolicy').value) $('pwPolicy').value = state.defaultPolicy;
    if (state.vendor) $('pwPolicy').value = state.vendor.policy_id;
    renderFilters();
    onPolicyChange();
  }

  function renderFilters() {
    $('pwFilters').innerHTML = FILTERS.map(function (f) {
      var n = f[0] === 'all' ? state.rows.length
        : state.rows.filter(function (r) { return r.capability === f[0]; }).length;
      return '<button type="button" data-filter="' + f[0] + '"' +
        (state.filter === f[0] ? ' class="on"' : '') + '>' + f[1] + '（' + n + '）</button>';
    }).join('');
  }
  function visibleRows() {
    var q = String(state.q || '').trim().toLowerCase();
    return state.rows.filter(function (r) {
      if (state.filter !== 'all' && r.capability !== state.filter) return false;
      if (state.onlySelected && !r.selected && !r.has) return false;
      if (!q) return true;
      var hay = [r.name, r.label, r.description, capLabel(r.capability),
        (r.aliases || []).join(' '), r.family || ''].join(' ').toLowerCase();
      return q.split(/\s+/).filter(Boolean).every(function (w) { return hay.indexOf(w) >= 0; });
    });
  }
  function dirtySnapshot() {
    var ids = ['pwLabel','pwBase','pwKey','pwNotes','pwManualId','pwManualLabel'];
    var vals = ids.map(function (id) { var el = $(id); return el ? el.value : ''; });
    var sel = state.rows.filter(function (r) { return r.selected; })
      .map(function (r) { return r.name; }).join(',');
    return vals.join('\u0001') + '\u0002' + sel + '\u0002' + state.rows.length;
  }
  function markClean() { try { syncRows(); } catch (e) {} state.dirtyBase = dirtySnapshot(); }
  function isDirty() {
    if (!modal || modal.hidden || state.step !== 'form') return false;
    try { syncRows(); } catch (e) {}
    return dirtySnapshot() !== state.dirtyBase;
  }

  /* 清搜索词（含输入框）。型号过滤是「类型 + 名字」两层，换数据源（拉取 / 手填 / 换厂商）
     时必须拆掉名字这层，否则用户对着筛空的列表会以为拉取失败或没加上。 */
  function clearQuery() {
    state.q = '';
    var box = $('pwSearch');
    if (box) box.value = '';
  }

  function rowHtml(r) {
    var caps = CAPS.map(function (c) {
      return '<option value="' + c[0] + '"' + (r.capability === c[0] ? ' selected' : '') + '>' + c[1] + '</option>';
    }).join('');
    /* 已经在这条连接里的型号：整行灰掉只留一个「已添加」。
       它本来就是拿来回答「目录总貌」的，留着可编辑控件只会让人以为能改两遍。 */
    if (r.has) {
      return '<div class="pw-row is-has" data-name="' + esc(r.name) + '">'
        + '<label class="pw-check"><input class="pw-sel" type="checkbox" disabled></label>'
        + '<code class="pw-mid" title="' + esc(r.name) + '">' + esc(r.name) + '</code>'
        + metaBadges(r)
        + '<span class="pw-mhas">已添加</span>'
        + '</div>';
    }
    return '<div class="pw-row" data-name="' + esc(r.name) + '">'
      + '<label class="pw-check"><input class="pw-sel" type="checkbox"' + (r.selected ? ' checked' : '') + '></label>'
      + '<code class="pw-mid" title="' + esc(r.name) + '">' + esc(r.name) + '</code>'
      + '<input class="pw-mlabel" type="text" value="'
      + esc(r.label && r.label !== r.name ? r.label : '') + '" placeholder="显示名称（可选）">'
      + '<select class="pw-mcap">' + caps + '</select>'
      + metaBadges(r)
      + '<span class="pw-msrc" data-src="' + esc(r.source) + '">' + (SOURCE_LABEL[r.source] || '手填') + '</span>'
      + '<button class="pw-mdel" type="button" data-del="' + esc(r.name) + '" title="移除">✕</button>'
      + '</div>';
  }

  /* 型号按**产物类型**分组摆：组头写的是「这批产什么」，与上面的筛选同一套词。
     以前按用途分两组（AI 助手 / 画布生成），但助手那条路在这个弹窗里是死的：
     勾了也只是往 providers.json 写一行，助手栏读的是 agents.json。
     搜索词与类型筛选是**叠加**的：先按类型，再按名字；一条型号几十上百时，
     靠类型分组仍需滚很久才能找到某个型号。 */
  function renderRows() {
    var q = String(state.q || '').trim().toLowerCase();
    var visible = visibleRows();
    var html = CAP_GROUPS.map(function (group) {
      var rows = visible.filter(function (r) {
        return r.capability === group[0];
      });
      if (!rows.length) return '';
      return '<div class="pw-group" data-cap="' + group[0] + '">'
        + '<div class="pw-group-head"><b>' + group[1] + '（' + rows.length + '）</b>'
        + '<span>' + group[2] + '</span></div>'
        + rows.map(rowHtml).join('') + '</div>';
    }).join('');
    /* 兜底：capability 不在上面五档里的（老数据 / 手填乱值）也别整条消失。 */
    var rest = visible.filter(function (r) {
      return !CAP_GROUPS.some(function (g) { return g[0] === r.capability; });
    });
    if (rest.length) {
      html += '<div class="pw-group" data-cap="other">'
        + '<div class="pw-group-head"><b>未分类（' + rest.length + '）</b>'
        + '<span>改一下每行的类型就能归组</span></div>'
        + rest.map(rowHtml).join('') + '</div>';
    }
    $('pwRows').innerHTML = html;
    /* 空态三种原因，出路不同，文案必须分开：一条型号都没有（去拉取）/ 类型筛空了（点「全部」）/
       搜索没命中（清搜索框）。写成同一句话，用户会去点错按钮。 */
    var empty = $('pwEmpty');
    if (visible.length) {
      empty.hidden = true;
    } else {
      empty.hidden = false;
      if (!state.rows.length) empty.textContent = state.emptyText || '还没有模型。点「拉取模型」向厂商要目录，或在下面手动输入模型 ID。';
      else if (q) empty.textContent = '没有名字含「' + String(state.q).trim() + '」的型号；清空搜索框看全部。';
      else empty.textContent = '「' + capLabel(state.filter) + '」下暂无型号，点「全部」看其它类型。';
    }
    $('pwRows').hidden = !visible.length;
    var bh = $('pwBatchHint');
    if (bh) {
      var selN = state.rows.filter(function (r) { return r.selected; }).length;
      bh.textContent = '当前筛选 ' + visible.length + ' 个 · 已选 ' + selN + ' 个'
        + (state.mode === 'connect' ? '（一次最多添加 ' + COMMIT_LIMIT + ' 个）' : '');
    }
    var only = $('pwOnlySel');
    if (only) { only.classList.toggle('on', !!state.onlySelected);
      only.setAttribute('aria-pressed', state.onlySelected ? 'true' : 'false'); }
    var tr = $('pwTrunc');
    if (tr) {
      tr.hidden = !state.catalogTruncated;
      if (state.catalogTruncated) tr.textContent =
        '注意：列表只显示前 ' + CATALOG_LIMIT + ' 个型号；其余型号仍会记入这条连接的目录，'
        + '需要的型号可在下面手填 ID，不会再被误判成失效。';
    }
    renderFilters();
    refreshFoot();
  }

  function refreshFoot() {
    var n = selected().length;
    if (state.mode === 'connect' && n > COMMIT_LIMIT) {
      $('pwFootHint').textContent = '已选 ' + n + ' 个，超过一次添加上限 ' + COMMIT_LIMIT
        + ' 个：请取消 ' + (n - COMMIT_LIMIT) + ' 个再添加（多出来的后端会静默丢弃，这里先拦住）';
      $('pwFootHint').className = 'is-bad';
      $('pwSubmit').disabled = true;
      return;
    }
    var noun = state.mode === 'models' ? '型号' : '模型';
    $('pwFootHint').textContent = n
      ? ('已选 ' + n + ' 个' + noun + '，添加后立刻出现在画布与应用里')
      : ('至少勾选一个' + noun);
    $('pwFootHint').className = n ? 'is-ok' : '';
    $('pwSubmit').disabled = !n || state.busy;
  }

  function onPolicyChange() {
    var id = $('pwPolicy') ? $('pwPolicy').value : '';
    $('pwPolicyNote').textContent = POLICY_NOTE[id] || '';
    /* 本地服务允许不填 Key；其余协议的 Key 是硬要求，占位符直接把规矩说出来。 */
    $('pwKey').placeholder = (id === 'local-openai')
      ? '本地服务可留空' : '只写不读，保存后仅显示末四位';
    /* 视频类接口的 /models 里往往只有对话模型，列出来全是无关项。但有的厂商自己
       声明了目录端点（probe_path）——那种就该让用户点「拉取」。按厂商声明说话，
       不按协议名一刀切。 */
    var empty = $('pwEmpty');
    if (empty) {
      var hasCatalog = !!(state.vendor && state.vendor.probe_path);
      /* 文案存进 state：列表为空时 renderRows 要拿它兜底，否则一次「搜索没命中」
         的提示会一直留在框里，等型号全删光了还在说「清空搜索框」。 */
      state.emptyText = (id === 'openai-video')
        ? (hasCatalog
            ? '点「拉取模型」按这家声明的目录端点要型号；也可以直接手填（大小写与空格要和文档一致）。'
            : '视频型号请手动填（例如 minimax H3，大小写与空格要和厂商文档一致）。'
              + '这类接口的 /models 只有对话模型，拉取不会列出视频目录。')
        : '还没有模型。点「拉取模型」向厂商要目录，或在下面手动输入模型 ID。';
      empty.textContent = state.emptyText;
    }
  }

  /* ------------------------------------------------------------ 动作 */

  async function loadPolicies() {
    if (state.policies.length) { renderPolicies(); return; }
    try {
      var data = await api('/api/model-providers/policies', null, 'GET');
      state.policies = data.policies || [];
      var hit = state.policies.filter(function (p) { return p.id === 'openai-compatible'; })[0];
      state.defaultPolicy = hit ? hit.id : (state.policies[0] || {}).id || '';
      renderPolicies();
    } catch (e) {
      note('读不到协议清单，请刷新页面重试', true);
    }
  }

  /* 分段结果留卡片：可达 / 鉴权与目录接口 / 型号清单。单次只读探测只能
     证前两段，第三段明说要点「拉取模型」确认，不冒充已验证。 */
  function renderStages(r) {
    var box = $('pwStages');
    if (!box) return;
    if (!r) { box.hidden = true; box.innerHTML = ''; return; }
    var reason = humanize(r.reason || '');
    var status = Number(r.status || 0);
    var unreachable = !r.ok && !status;
    var authBad = status === 401 || status === 403 || /Key|鉴权|401|403/.test(reason);
    var stages = [
      ['地址可达', !unreachable, unreachable ? reason : '已连上对方服务'],
      ['鉴权与目录接口', !!r.ok, r.ok ? ('HTTP ' + (status || 200) + ' · ' + (r.latency_ms || 0) + 'ms')
        : (authBad ? 'Key 不对或没权限：' + reason : reason)],
      ['型号清单', null, r.ok ? '点「拉取模型」确认能拿到哪些型号' : '前一段没过，暂未确认']
    ];
    box.hidden = false;
    box.innerHTML = stages.map(function (st) {
      var mark = st[1] === null ? '○' : st[1] ? '✓' : '✗';
      var cls = st[1] === null ? 'is-wait' : st[1] ? 'is-ok' : 'is-bad';
      return '<div class="pw-stage ' + cls + '"><i>' + mark + '</i><b>' + st[0]
        + '</b><span>' + esc(st[2]) + '</span></div>';
    }).join('');
  }

  async function doTest() {
    if (!requireBase()) return;
    busy(true);
    $('pwTestState').textContent = '正在探测…';
    renderStages(null);
    try {
      var r = await api(WIZ + '/test', shape());
      state.verified = !!r.ok;
      $('pwTestState').textContent = r.ok
        ? ('连接正常 · HTTP ' + (r.status || 200) + ' · ' + (r.latency_ms || 0) + 'ms')
        : humanize(r.reason);
      $('pwTestState').className = r.ok ? 'is-ok' : 'is-bad';
      renderStages(r);
      note(r.ok ? '连接可用，接下来点「拉取模型」' : '请先核对地址与 Key', !r.ok);
    } catch (e) {
      $('pwTestState').textContent = '验证失败：' + humanize(e.message);
      $('pwTestState').className = 'is-bad';
      renderStages({ ok: false, reason: e.message });
      note(humanize(e.message), true);
    } finally { busy(false); }
  }

  async function doFetch() {
    if (state.mode === 'models') { await refreshCatalog(); return; }
    if (!requireBase()) return;
    busy(true);
    note('正在向厂商拉取模型目录…');
    try {
      var r = await api(WIZ + '/catalog', shape());
      if (!r.ok) { note('拉取失败：' + humanize(r.reason), true); renderStages(r); return; }
      syncRows();
      var known = {};
      state.rows.forEach(function (x) { known[String(x.name).toLowerCase()] = true; });
      (r.models || []).forEach(function (m) {
        var key = String(m.name || '').toLowerCase();
        if (!key || known[key]) return;
        known[key] = true;
        state.rows.push({ name: m.name, label: m.label || m.name,
                          capability: m.capability || 'text',
                          kinds: m.kinds || kindsForCap(m.capability || 'text'),
                          uses: m.uses || usesForCap(m.capability || 'text'),
                          price: m.price || '', billing: m.billing || '',
                          context_window: m.context_window || m.context_length || 0,
                          description: m.description || '', aliases: m.aliases || [],
                          family: m.family || '',
                          selected: false, source: 'remote' });
      });
      state.catalogSource = 'remote';
      state.catalogIds = (r.models || []).map(function (m) { return m.name; });
      /* 目录记录要用全集：列表只展示前 200 个，但手填的型号也得算在目录里，
         否则后端记下的目录会缺后半段，刚加完就被判「目录里已消失」。 */
      state.catalogAll = (r.all_names && r.all_names.length) ? r.all_names : [];
      state.catalogTruncated = !!(r.truncated || (r.total && r.total > (r.count || 0))
        || (r.count || 0) >= CATALOG_LIMIT);
      clearQuery();
      renderRows();
      note('拉到 ' + (r.count || 0) + ' 个模型，勾选要启用的型号'
        + (state.catalogTruncated ? '（列表只显示前 ' + CATALOG_LIMIT + ' 个，其余会记入目录，可手填 ID）' : ''),
        state.catalogTruncated);
    } catch (e) {
      note('拉取失败：' + humanize(e.message), true);
    } finally { busy(false); }
  }

  function doManualAdd() {
    var name = $('pwManualId').value.trim();
    if (!name) { note('先填模型 ID', true); return; }
    syncRows();
    var dup = null;
    state.rows.forEach(function (r) { if (r.name.toLowerCase() === name.toLowerCase()) dup = r; });
    if (dup) { dup.selected = true; note('这个型号已在清单里，已帮你勾上'); }
    else {
      var cap = $('pwManualCap').value;
      state.rows.push({ name: name, label: $('pwManualLabel').value.trim() || name,
                        capability: cap, kinds: kindsForCap(cap), uses: usesForCap(cap),
                        selected: true, source: 'manual' });
      note('已添加并勾选 ' + name);
    }
    $('pwManualId').value = '';
    $('pwManualLabel').value = '';
    /* 手填完就清搜索 + 回到「全部」：否则刚加的型号可能被搜索词或旧类型筛挡在外面，
       用户看到的仍是那张没变化的列表，以为没加上。 */
    clearQuery();
    state.filter = 'all';
    renderFilters();
    renderRows();
  }

  function payload() {
    var s = shape();
    var rows = selected();
    s.models = rows.map(function (r) {
      return { name: r.name, label: r.label, capability: r.capability,
               kinds: r.kinds || kindsForCap(r.capability),
               uses: r.uses || usesForCap(r.capability) };
    });
    var catNames = state.catalogAll.length ? state.catalogAll : state.catalogIds;
    s.catalog = catNames.map(function (name) { return { name: name }; });
    s.catalog_source = state.catalogSource;
    return s;
  }

  /* ---------------------------------------------- 只加型号（复用同一套界面） */
  /* 用户口径（2026-12-12）：「这个模型添加要和刚接入的时候那个样式」。
     所以这里不另做一张表单：同一个弹窗、同一份型号行列表、同一个类型筛选与搜索，
     只有三处不同 —— 没有第一步选厂商、连接信息换成只读摘要、提交改成加型号。
     型号从目录来的走 `catalog/adopt`（id 规范化 + 分类 + 可跑契约一次做完），
     手填的走 `models/draft` 拿同族协议再 `POST /models`。 */

  function roHtml(p) {
    var bits = [];
    var base = String(p.base || '').replace(/^https?:\/\//, '');
    if (base) bits.push('<code>' + esc(base) + '</code>');
    if (p.policy_id) bits.push(esc(p.policy_id));
    bits.push(p.has_key ? ('Key ' + esc(p.key_hint || '已配置')) : '未配 Key');
    if (p.model_count) bits.push('已加 ' + p.model_count + ' 个型号');
    return '<span class="pw-ro-tag">这条连接</span>' + bits.join('<span>·</span>') +
      '<em>连接信息不用再填，只挑型号。</em>';
  }

  /* 两种模式的界面差异只在这几个开关里，型号区两边完全共用。 */
  function applyMode() {
    var models = state.mode === 'models';
    $('pwConnBox').hidden = models;
    $('pwRo').hidden = !models;
    $('pwAdvanced').hidden = models;
    $('pwVerify').hidden = models;
    $('pwModelsTitle').textContent = models ? '目录型号' : '启用模型';
    $('pwModelsHint').textContent = models
      ? '勾选要加的型号；已经加过的会灰掉。目录里没有的，可在下面手填。'
      : '按产物类型筛：文本 / 图片 / 视频 / 音频';
    $('pwFetch').textContent = models ? '刷新目录' : '拉取模型';
    $('pwSubmit').textContent = models ? '添加模型' : '添加厂商';
    if (models) $('pwRo').innerHTML = roHtml(state.provider || {});
  }

  async function loadProviderModels() {
    var p = state.provider;
    if (!p) return;
    var pid = encodeURIComponent(p.id);
    state.emptyText = '正在读这条连接的目录…';
    renderRows();
    busy(true);
    try {
      var r = await api(PROVIDERS + '/' + pid + '/catalog/entries', null, 'GET');
      state.rows = (r.entries || []).map(function (row) {
        var cap = row.capability || 'image';
        return { name: row.name, label: row.label || row.name,
                 capability: cap, kinds: kindsForCap(cap), uses: usesForCap(cap),
                 has: !!row.imported, price: row.price || '',
                 context_window: row.context_window || row.context_length || 0,
                 description: row.description || '', aliases: row.aliases || [],
                 family: row.family || '',
                 selected: false, source: 'remote' };
      });
      state.catalogSource = 'remote';
      state.catalogIds = state.rows.map(function (row) { return row.name; });
      state.catalogAll = state.catalogIds.slice();
      state.emptyText = state.rows.length
        ? ''
        : '这条连接的目录还是空的：点「刷新目录」向厂商要一次，或在下面直接手填型号 ID。';
      note(state.rows.length
        ? ('目录里有 ' + state.rows.length + ' 个型号，勾选要加的；已加过的会灰掉')
        : '目录为空：刷新一次，或手填型号 ID');
    } catch (e) {
      state.rows = [];
      state.emptyText = '读目录失败：' + e.message + '；可以点「刷新目录」重拉，或手填型号 ID。';
      note('读目录失败：' + e.message, true);
    } finally {
      busy(false);
      state.catalogTruncated = false;   /* entries 给的是完整目录，不是前 200 个 */
      applyMode();
      renderRows();
      markClean();
    }
  }

  async function refreshCatalog() {
    var p = state.provider;
    if (!p) return;
    busy(true);
    note('正在向厂商拉取目录…');
    try {
      var r = await api(PROVIDERS + '/' + encodeURIComponent(p.id) + '/catalog/refresh', {}, 'POST');
      var cat = r.catalog || {};
      if (!(cat.models || []).length) {
        note(cat.warning || '没拉到型号（这家可能没有目录接口），手填型号名即可', true);
      }
    } catch (e) {
      note('拉取失败：' + e.message, true);
    } finally { busy(false); }
    /* 无论拉没拉到都重读一次：目录可能刚被换掉，界面要显示真实清单。 */
    await loadProviderModels();
  }

  async function commitModels() {
    var rows = selected();
    if (!rows.length) { note('至少勾一个型号', true); return; }
    var fromCatalog = [], manual = [];
    rows.forEach(function (row) {
      (row.source === 'manual' ? manual : fromCatalog).push(row);
    });
    var pid = encodeURIComponent(state.provider.id);
    var added = 0, failed = [];
    busy(true);
    note('正在添加…');
    try {
      if (fromCatalog.length) {
        var r = await api(PROVIDERS + '/' + pid + '/catalog/adopt',
          { names: fromCatalog.map(function (row) { return row.name; }), apply: true }, 'POST');
        added += (r.added || []).length;
        (r.failed || []).forEach(function (item) {
          failed.push(String(item.id) + '：' + String(item.error || '失败'));
        });
      }
      for (var i = 0; i < manual.length; i++) {
        try {
          var d = await api(PROVIDERS + '/' + pid + '/models/draft',
            { name: manual[i].name }, 'POST');
          if (d.exists) continue;
          var draft = d.draft || {};
          await api(PROVIDERS + '/' + pid + '/models', {
            provider: state.provider.id,
            name: draft.name,
            label: draft.label || draft.name,
            capability: (draft.kinds || ['text'])[0],
            kinds: draft.kinds,
            uses: draft.uses,
            domains: draft.kinds,
            billing: draft.billing || 'unknown',
            context_window: draft.context_window || 0,
            max_output: draft.max_output || 0,
            protocol: draft.protocol || {},
            capabilities: draft.capabilities || {}
          }, 'POST');
          added += 1;
        } catch (e) {
          failed.push(manual[i].name + '：' + (e.message || e));
        }
      }
      note('已添加 ' + added + ' 个型号' +
        (failed.length ? ('；' + failed.length + ' 个没加上：' + failed.join('；')) : ''),
        !!failed.length);
      if (added) { notifyChanged(); setTimeout(function () { close(true); }, 600); }
    } catch (e) {
      note('添加失败：' + e.message, true);
    } finally { busy(false); }
  }

  /* 从「＋ 添加」进来：不选厂商、不填连接信息，直接到型号列表。 */
  function openModels(p) {
    ensure();
    state.mode = 'models';
    state.provider = p;
    state.vendor = null;
    state.rows = [];
    state.filter = 'all';
    state.q = '';
    state.emptyText = '';
    state.catalogIds = []; state.catalogAll = [];
    state.catalogSource = 'remote';
    state.onlySelected = false; state.catalogTruncated = false;
    state.verified = true;
    clearQuery();
    var av = $('pwAv');
    av.className = 'pw-av';
    av.removeAttribute('data-tone');
    av.textContent = String(p.label || p.id || '自').slice(0, 1);
    $('pwCrumb').textContent = '添加模型';
    $('pwTitle').textContent = p.label || p.id;
    $('pwLabel').value = p.label || p.id;
    applyMode();
    renderFilters();
    renderRows();
    showStep('form');
    modal.hidden = false;
    doc.body.classList.add('pw-locked');
    markClean();
    loadProviderModels();
  }

  async function doCommit() {
    if (state.mode === 'models') { await commitModels(); return; }
    var rows = selected();
    if (!rows.length) { note('至少选择一个模型', true); return; }
    if (rows.length > COMMIT_LIMIT) {
      note('已选 ' + rows.length + ' 个，超过一次添加上限 ' + COMMIT_LIMIT
        + ' 个，请先取消 ' + (rows.length - COMMIT_LIMIT) + ' 个', true);
      return;
    }
    if (!requireBase()) return;
    var mode = $('pwAuthMode').value;
    var policy = $('pwPolicy').value;
    if (!shape().key && mode !== 'none' && policy !== 'local-openai') {
      note('这个协议需要 API Key', true);
      /* 报错就把它送到该填的地方：底栏一句话离输入框太远，用户不知道该改哪。 */
      try { $('pwKey').focus(); } catch (e) { /* noop */ }
      return;
    }
    busy(true);
    note('正在添加厂商…');
    try {
      var r = await api(WIZ + '/commit', payload());
      /* 后端明示的截断/撞名改名/重复不能吞：有 warning 就停久一点给人看完 */
      note('已添加 ' + (r.count || rows.length) + ' 个模型'
        + (r.warning ? '。' + r.warning : ''), !!r.warning);
      notifyChanged();
      setTimeout(function () { close(true); }, r.warning ? 2600 : 420);
    } catch (e) {
      note('添加失败：' + humanize(e.message), true);
    } finally { busy(false); }
  }

  function notifyChanged() {
    try { if (host.__mpReload) host.__mpReload(); } catch (e) { /* 顶层没有列表 */ }
    try { if (window !== host && window.__mpReload) window.__mpReload(); } catch (e) { /* noop */ }
    try { host.dispatchEvent(new Event('provider:changed')); } catch (e) { /* noop */ }
    try { if (window !== host) window.dispatchEvent(new Event('provider:changed')); } catch (e) { /* noop */ }
  }

  async function openAdvanced() {
    if (isDirty() && !(await askClose())) return;
    close(true);
    var target = (host.__providerWizardFrame || doc);
    var btn = target.querySelector('[data-act="new-adv"]');
    if (btn) btn.click();
  }

  /* ------------------------------------------------------------ 事件 */

  function onClick(ev) {
    var el = ev.target;
    if (el === modal) { close(); return; }
    var vendor = el.closest ? el.closest('[data-vendor]') : null;
    if (vendor && !$('pwPick').hidden) {
      var vid = vendor.getAttribute('data-vendor');
      if (vid) pickVendor(vid); else { pickVendor(''); }
      return;
    }
    var hit = el.closest ? el.closest('button') : null;
    if (!hit) return;
    var id = hit.id;
    if (id === 'pwClose' || id === 'pwCancel' || id === 'pwPickClose') close();
    else if (id === 'pwAdvanced') openAdvanced();
    else if (id === 'pwSwitch') {
      if (isDirty()) { askClose().then(function (ok) { if (ok) { showStep('pick'); markClean(); } }); }
      else showStep('pick');
    }
    else if (id === 'pwTest') doTest();
    else if (id === 'pwFetch') doFetch();
    else if (id === 'pwManualAdd') doManualAdd();
    else if (id === 'pwSubmit') doCommit();
    else if (id === 'pwSelVisible' || id === 'pwSelInvert' || id === 'pwSelClear') {
      syncRows();
      var vis = visibleRows();
      vis.forEach(function (r) {
        if (r.has) return;
        if (id === 'pwSelVisible') r.selected = true;
        else if (id === 'pwSelInvert') r.selected = !r.selected;
      });
      if (id === 'pwSelClear') state.rows.forEach(function (r) { r.selected = false; });
      renderRows();
    }
    else if (id === 'pwOnlySel') {
      syncRows(); state.onlySelected = !state.onlySelected; renderRows();
    }
    else if (hit.hasAttribute('data-filter')) {
      syncRows();
      state.filter = hit.getAttribute('data-filter');
      renderFilters(); renderRows();
    } else if (hit.hasAttribute('data-del')) {
      syncRows();
      var gone = hit.getAttribute('data-del');
      state.rows = state.rows.filter(function (r) { return r.name !== gone; });
      renderRows();
    }
  }

  function onFormChange(ev) {
    var t = ev.target;
    if (t.id === 'pwPolicy') onPolicyChange();
    if (t.id === 'pwSite' && state.vendor) {
      state.siteId = t.value;
      $('pwBase').value = siteBase(state.vendor, state.siteId);
      state.verified = false;
      $('pwTestState').textContent = '只读探测，不产生计费';
      $('pwTestState').className = '';
    }
    if (t.id === 'pwAuthMode') {
      var off = t.value !== 'header';
      $('pwAuthHeader').disabled = off;
      $('pwAuthPrefix').disabled = off;
    }
    if (t.className === 'pw-sel') {
      /* 先回写再重绘：直接 renderRows() 会拿「还没同步的 state」重建列表，
         刚勾上的那一行会被旧值刷回去（点了没反应的样子）。勾选本身不改变
         可见性，所以只更新行高亮与底部提示就够。 */
      syncRows();
      var row = t.closest ? t.closest('.pw-row') : null;
      if (row) row.classList.toggle('on', !!t.checked);
      refreshFoot();
      return;
    }
    if (t.className === 'pw-mcap') { syncRows(); renderRows(); }
  }

  function onFormInput(ev) {
    var t = ev.target;
    /* 搜索会重建行：先把行里改了一半的显示名 / 勾选收回 state，否则边搜边勾的
       结果会被旧值刷掉（同一类问题在切换类型筛选时也踩过，见 onClick）。 */
    if (t.id === 'pwSearch') {
      syncRows();
      state.q = t.value || '';
      renderRows();
      return;
    }
    if (t.id === 'pwBase' || t.id === 'pwKey') {
      state.verified = false;
      $('pwTestState').textContent = '只读探测，不产生计费';
      $('pwTestState').className = '';
    }
  }

  function onKey(ev) {
    /* 搜索框里的 Esc 先清词，不关弹窗：手滑打错字时，重新打开一遍太贵。 */
    var s = $('pwSearch');
    if (ev.key === 'Escape' && s && doc.activeElement === s && s.value) {
      s.value = '';
      state.q = '';
      renderRows();
      return;
    }
    if (ev.key === 'Escape' && modal && !modal.hidden) close();
  }

  function open(opts) {
    ensure();
    /* 从连接页「＋ 添加」进来时带 connection：直接进「只挑型号」那一步。 */
    if (opts && opts.provider) { openModels(opts.provider); return; }
    state.mode = 'connect';
    state.provider = null;
    state.rows = [];
    state.filter = 'all';
    clearQuery();
    state.catalogIds = []; state.catalogAll = [];
    state.catalogSource = 'manual';
    state.onlySelected = false; state.catalogTruncated = false;
    state.verified = false;
    state.vendor = null;
    state.siteId = '';
    $('pwLabel').value = '自定义接口';
    $('pwKey').value = '';
    $('pwBase').value = '';
    $('pwNotes').value = '';
    $('pwAuthMode').value = 'header';
    $('pwAuthHeader').value = 'Authorization';
    $('pwAuthHeader').disabled = false;
    $('pwAuthPrefix').value = 'Bearer ';
    $('pwAuthPrefix').disabled = false;
    $('pwKeyNeed').textContent = '*';
    $('pwTestState').textContent = '只读探测，不产生计费';
    $('pwTestState').className = '';
    $('pwManualId').value = '';
    $('pwManualLabel').value = '';
    $('pwVendorNote').hidden = true;
    $('pwLinks').hidden = true;
    $('pwSiteField').hidden = true;
    applyMode();
    renderFilters();
    renderRows();
    renderStages(null);
    loadPolicies();
    showStep('pick');
    markClean();
    modal.hidden = false;
    doc.body.classList.add('pw-locked');
  }

  async function close(force) {
    if (!modal || modal.hidden) return;
    if (!force && isDirty() && !(await askClose())) return;
    modal.hidden = true;
    if (doc.body) doc.body.classList.remove('pw-locked');
  }

  function bindDelegate(target, opener) {
    if (!target || !target.addEventListener) return;
    target.addEventListener('click', function (ev) {
      var el = ev.target && ev.target.closest && ev.target.closest('[data-provider-open]');
      if (!el) return;
      ev.preventDefault();
      opener();
    });
  }

  bindDelegate(doc, open);
  if (inFrame) bindDelegate(document, open);
  host.__providerWizardOpen = open;
  host.__providerWizardClose = close;
  window.__providerWizardOpen = open;
  window.__providerWizardClose = close;
})();
