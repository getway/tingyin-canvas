/* canvas-mask-studio.js —— 画布蒙版工作室
 *   遮罩笔刷（画笔 / 橡皮 / 矩形 / 套索）· 蒙版导入 · 扩图画板
 *   产物：新派生节点（原图不动，R2），走 /api/gen/tasks 的统一任务通道。
 *
 * 为什么在前端画：蒙版是「显示坐标下的意图」，服务端拿到的必须是原图坐标；
 * 只在前端换算一次（display → natural），服务端只当文件仓库。导出的 PNG 用
 * **alpha 通道**表达选区：涂过的地方 alpha=0，其余不透明 —— 这与 ComfyUI 侧
 * LoadImageGoohai 的口径一致（MASK = 1 - alpha），所以局部重绘 / 元素移除
 * 两条链路拿到就能直接用，不需要额外的蒙版图。
 *
 * 三条模式各自对应一个「工具槽位」，**背后跑哪个应用不写在这里**：
 *   inpaint  → image.inpaint（选区内按提示词重画）
 *   remove   → image.remove（选区物体抹掉、补背景）
 *   outpaint → image.outpaint（四边扩/裁，外补灰底）
 * 槽位 → 应用 的绑定在 workflows/_spec/tool_links.json，用户在「设置 → 画布工具」
 * 里换（2026-11-29 用户：「这种界面是联动的配置……同时用户可以换为自己的」）。
 *
 * 扩图画板的四边参数写的是契约里的 c_pad_left/right/top/bottom（百分比：
 * 左右按宽、上下按高），负值 = 向内裁 —— 与孤海外补画板节点口径逐字一致。
 * 棋盘格 = 输出画布（总尺寸 = 原图 + 四边），两种拖拽各管一件事：
 *   拖**画布边/角**（外框两侧各 12px 带，含框线外侧那一圈）→ 改画布大小，
 *     即改相邻那条边的 pad；角上两向一起改。
 *   拖**图片内部** → 一增一减成对改对边 pad（左右和 / 上下和不变），于是总尺寸
 *     不变、图片在固定棋盘格里平移 —— 对应「拖拽图片调整位置」。
 * 命中判定、pad 增量、光标三件事都是纯函数（padHit / padDragPct / cursorFor），
 * 挂到 API 上给回归用例验算，别在事件里现编几何（12-12 用户：「中间的图片要能
 * 自己拖动位置，画布也能自己拖动大小」—— 原来是拖图不重算 g.ox/g.oy，画面上纹丝
 * 不动；且可拖区只在图片边那 14px，画布外框根本抓不到）。
 *
 * 入口：图片节点右键 →「AI 图像工具」（canvas-img-context.js 调 __maskstudio.open）。
 * 执行渠道与画布节点同一口径（AGENTS 13.1）：默认跟随宿主节点 channelId，
 * 弹窗里可临时改，提交时作为 channel_id 走 /api/gen/tasks。
 */
(function () {
  'use strict';

  var VERSION = '2026.12.12.2';

  /* 模式表：只管界面语义（涂什么、说什么、产物叫什么）。**背后跑哪个应用不在这里**：
     2026-11-29 起归「设置 → 画布工具」（`workflows/_spec/tool_links.json` 的槽位
     image.inpaint / image.remove / image.outpaint），用户能换成自己导进来的工作流。
     这里只留槽位 id —— 换应用不动代码，绑定了但应用被删也由绑定如实报出来。 */
  var modelPromise = null;
  var MODES = {
    inpaint: {
      label: '局部重绘', slot: 'image.inpaint', kind: 'mask',
      note: '涂出要重画的区域', action: '重绘选区', verb: '重绘',
      prompt: '把选区里的内容按提示重画，保持人物与光影一致'
    },
    remove: {
      label: '元素移除', slot: 'image.remove', kind: 'mask',
      note: '涂掉要去掉的东西', action: '移除选区', verb: '移除',
      prompt: '移除选区中的物体，自然补全背景与光影'
    },
    outpaint: {
      label: '扩图画板', slot: 'image.outpaint', kind: 'pad',
      note: '拖图片调整位置，拖四边改画布大小', action: '开始扩图', verb: '扩图',
      prompt: '把画面自然向外延展，保持主体与光影一致'
    }
  };
  /* 比例档位是界面形态（与裁剪工坊同一套），常量用小写声明：
     数据类清单走 model_list 审计，这里不该被当成模型清单豁免掉。 */
  var ratioStops = [
    { k: 'free', label: '自由', r: 0 },
    { k: '1:1', label: '1:1', r: 1 },
    { k: '4:3', label: '4:3', r: 4 / 3 },
    { k: '3:4', label: '3:4', r: 3 / 4 },
    { k: '16:9', label: '16:9', r: 16 / 9 },
    { k: '9:16', label: '9:16', r: 9 / 16 },
    { k: '2:1', label: '2:1', r: 2 },
    { k: '3:2', label: '3:2', r: 3 / 2 }
  ];
  var MAXSIDE = { min: 512, max: 4096, def: 2048 };
  /* 采样长边就是「模型真正看到的分辨率」：工作流的缩放节点会把外补后的画布缩到
     这个长边再送进采样，出图后再还原成输出画布尺寸。低于画布长边 = 先缩小再放大，
     缩得越多细节丢得越多（512 在 1873×2341 的画布上要放大 4.6 倍，脸和布纹全糊）。
     建议值跟画布长边走，但不超过 2048：再往上显存和耗时涨得比画质快。 */
  var MAXSIDE_TARGET = 2048;

  function suggestMaxSide(total) {
    var longest = Math.max((total && total.w) || 0, (total && total.h) || 0);
    if (!longest) return MAXSIDE.def;
    return Math.min(MAXSIDE_TARGET,
      Math.max(MAXSIDE.min, Math.round(longest / 64) * 64));
  }

  var modal = null;
  var st = null;

  /* ------------------------------ 小工具 ------------------------------ */
  function mt() { return window.__mt || null; }
  function h3() { return window.__h3 || null; }
  /* snapshot 带画布号：任务账本按 canvas_id 查（canvas-task-recover 刷新回写、
     任务中心过滤），缺了蒙版/扩图/选区任务在账本里「无主」，刷新后产物回不到画布。
     基线没把 CANVAS_ID 出到 __h3，补丁层自己解析（同 canvas-task-recover.js）。 */
  function canvasId() {
    try {
      var q = new URLSearchParams(location.search).get('id');
      if (q) return q;
      var m = location.pathname.match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function $(id) { return document.getElementById(id); }
  function toast(msg, bad) { if (mt() && mt().toast) mt().toast(msg, bad); }
  function rnd(n) { return Math.floor(Math.random() * n); }

  /* 渠道名来自本机配置，不能信它不带尖括号 */
  function esc(s) { return window.TingyinDOM.esc(s); }

  /* ------------------------------ 执行渠道 ------------------------------
     图片工具与画布节点共用一套渠道口径（AGENTS 13.1.x）：
       ''   = 跟随全局默认；'any' = 池里随机可用；ch-* = 钉在具体渠道。
     清单取 /api/exec-channels?probe=1，只留启用的 comfyui 行。全停用的渠道
     后端 expand() 会回落本机，选了等于骗人，直接置灰。
     默认取宿主节点的 channelId —— 节点钉在哪台，作用在这张图上的处理也得
     跟着走；弹窗里改只影响本次提交，不写回节点（调试态覆盖，见 13.1）。 */
  var chState = { rows: null, defaultName: '', any: null,
    loading: false, failed: false };

  function channelRefresh() {
    if (chState.loading) return;
    chState.loading = true;
    fetch('/api/exec-channels?probe=1', { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        chState.rows = ((d && d.channels) || []).filter(function (c) {
          return c && c.enabled !== false && c.protocol === 'comfyui';
        });
        chState.defaultName = String((d && d.default_name) || '');
        chState.any = (d && d.any) || null;
        chState.failed = false;
      })
      .catch(function () { chState.rows = []; chState.failed = true; })
      .then(function () {
        chState.loading = false;
        paintChannels();
      });
  }

  function channelRows() {
    if (!chState.rows && !chState.loading) channelRefresh();
    return chState.rows || [];
  }

  function channelStatus(c) {
    /* 节点全停用的渠道即使 /queue 显示为闲置也沉底：后端会回落本机，
       排前面会让人以为还能选。 */
    var live = Array.isArray(c && c.live_nodes) ? c.live_nodes.length : -1;
    if (live === 0) return { rank: 4, txt: '' };
    var h = c && c.health;
    if (!h) return { rank: 2, txt: '' };
    if (!h.online) return { rank: 3, txt: '不可用 · 离线' };
    var busy = (Number(h.queue) || 0) + (Number(h.local) || 0);
    return busy
      ? { rank: 1, txt: '可用 · 排队 ' + busy }
      : { rank: 0, txt: '可用 · 闲置' };
  }

  function anyLabel(a) {
    if (!a) return '';
    if (!a.online) return '当前没有在线执行端';
    var busy = (Number(a.queue) || 0) + (Number(a.local) || 0);
    if (busy) return '都在排队 · 共 ' + busy;
    return '当前 ' + (a.pick || '最闲那台') + ' 闲置';
  }

  /* 纯函数：下拉选项表，给界面与用例共用。顺序固定
     跟随 → 随机 → 闲置 → 排队 → 离线；全停用的渠道禁用。 */
  function channelOptions(rows, defaultName, anyInfo, cur) {
    var out = [{
      value: '', label: defaultName ? '跟随全局（' + defaultName + '）' : '跟随全局',
      disabled: false
    }];
    var anyTxt = anyLabel(anyInfo);
    out.push({ value: 'any', label: '随机可用' + (anyTxt ? ' · ' + anyTxt : ''),
      disabled: false });
    (rows || []).slice().sort(function (x, y) {
      var sx = channelStatus(x), sy = channelStatus(y);
      return sx.rank - sy.rank
        || ((x.health && x.health.queue) || 0) - ((y.health && y.health.queue) || 0);
    }).forEach(function (c) {
      var live = Array.isArray(c.live_nodes) ? c.live_nodes.length : -1;
      var dead = live === 0;
      var s = channelStatus(c);
      out.push({
        value: String(c.id || ''),
        label: String(c.name || c.id || '') + ' · ' + (Number(c.node_count) || 0) + ' 台'
          + (s.txt ? ' · ' + s.txt : '')
          + (dead ? ' · 不可用 · 节点全部停用' : ''),
        disabled: dead
      });
    });
    /* 当前渠道被删/停用也留一项：否则 select 会悄悄跳到「跟随全局」，
       用户以为还钉在旧机器上。标签写明「已不在列表」让他自己改。 */
    if (cur && !out.some(function (o) { return o.value === cur; })) {
      out.unshift({ value: cur, label: cur + '（已不在列表）', disabled: false });
    }
    return out;
  }

  function paintChannels() {
    var sel = $('mksChannel');
    if (!sel || !st) return;
    var cur = st.channelId || '';
    var opts = channelOptions(chState.rows, chState.defaultName, chState.any, cur);
    if (!chState.rows && !chState.loading) {
      opts.push({ value: '', label: chState.failed
        ? '渠道列表读取失败（按默认渠道跑）' : '没有可用的 ComfyUI 渠道', disabled: true });
    }
    sel.innerHTML = opts.map(function (o) {
      return '<option value="' + esc(o.value) + '"' + (o.disabled ? ' disabled' : '')
        + (o.value === cur ? ' selected' : '') + '>' + esc(o.label) + '</option>';
    }).join('');
  }

  function nodeOf(id) {
    var h = h3();
    var s = h && h.state;
    if (!s || !id) return null;
    return (s.nodes || []).find(function (n) { return n.id === id; }) || null;
  }

  /* 缩略预览 URL（/api/media-preview?url=…）要还原成真实资源再上画布 */
  function realUrl(src) {
    try {
      var u = new URL(src, (window.location && window.location.origin) || 'http://localhost');
      var inner = u.searchParams.get('url');
      if (inner && inner.charAt(0) === '/') return inner;
    } catch (e) { /* 相对路径按原样用 */ }
    return src;
  }

  /* 节点当前「最终版」的图片地址：与媒体工具同一套取法，都有兜底 */
  function nodeImageUrl(n) {
    if (!n) return '';
    var m = mt();
    var url = '';
    if (m && typeof m.finalUrl === 'function') {
      try { url = m.finalUrl(n) || ''; } catch (e) { url = ''; }
    }
    if (!url && window.__ab && window.__ab.nodeFinalUrl) {
      try { url = window.__ab.nodeFinalUrl(n) || ''; } catch (e) { url = ''; }
    }
    if (!url) {
      var imgs = n.images || [];
      for (var i = imgs.length - 1; i >= 0; i--) {
        if (imgs[i] && imgs[i].url) { url = imgs[i].url; break; }
      }
    }
    if (!url) url = n.finalUrl || n.url || '';
    return url ? realUrl(url) : '';
  }

  function fileNameOf(url) {
    try {
      var p = realUrl(url).split('?')[0];
      return p.slice(p.lastIndexOf('/') + 1) || 'image.png';
    } catch (e) { return 'image.png'; }
  }

  /* ------------------------------- 外壳 ------------------------------- */
  function build() {
    if (modal) return;
    modal = document.createElement('div');
    modal.className = 'h3-modal mt-modal mks-modal';
    modal.id = 'mksModal';
    modal.hidden = true;
    modal.innerHTML =
      '<div class="mt-card mks-card" role="dialog" aria-modal="true" aria-labelledby="mksTitle">' +
        '<div class="mt-head">' +
          '<h3 id="mksTitle">蒙版工作室</h3>' +
          '<div class="mks-tabs" id="mksTabs">' +
            Object.keys(MODES).map(function (k) {
              return '<button type="button" class="mks-tab" data-mks-mode="' + k + '">' +
                MODES[k].label + '</button>';
            }).join('') +
          '</div>' +
          '<span class="mks-headnote" id="mksHeadNote"></span>' +
          '<button class="mt-x" type="button" data-mks-close aria-label="关闭">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">' +
            '<path d="M6 6l12 12M18 6L6 18"/></svg></button>' +
        '</div>' +
        '<div class="mks-body">' +
          '<div class="mks-stagewrap" id="mksWrap">' +
            '<div class="mks-stage" id="mksStage">' +
              '<canvas id="mksImg"></canvas>' +
              '<canvas id="mksMask" class="mks-mask"></canvas>' +
              '<div class="mks-note" id="mksNote"></div>' +
            '</div>' +
          '</div>' +
          '<aside class="mks-side">' +
            /* --- 遮罩笔刷 --- */
            '<div class="mks-pane" data-pane="mask">' +
              '<div class="mks-sect">选区工具</div>' +
              '<div class="mks-tools" id="mksTools">' +
                '<button type="button" class="mks-tool" data-mks-tool="brush" title="画笔（B）">画笔</button>' +
                '<button type="button" class="mks-tool" data-mks-tool="erase" title="橡皮（E）">橡皮</button>' +
                '<button type="button" class="mks-tool" data-mks-tool="rect" title="矩形（R）">矩形</button>' +
                '<button type="button" class="mks-tool" data-mks-tool="lasso" title="套索（L）">套索</button>' +
              '</div>' +
              '<div class="mks-row"><span>笔刷</span>' +
                '<input type="range" id="mksSize" min="6" max="240" step="2"><em id="mksSizeVal"></em></div>' +
              '<div class="mks-row"><span>羽化</span>' +
                '<input type="range" id="mksFeather" min="0" max="40" step="1"><em id="mksFeatherVal"></em></div>' +
              '<div class="mks-mini">' +
                '<button type="button" data-mks-act="undo" title="撤销上一笔（Ctrl+Z）">撤销</button>' +
                '<button type="button" data-mks-act="fill" title="把闭合描边围起来的内部也选上（描一圈边时用）">填充内部</button>' +
                '<button type="button" data-mks-act="invert" title="反选选区">反选</button>' +
                '<button type="button" data-mks-act="clear" title="清空选区">清空</button>' +
              '</div>' +
              '<div class="mks-mini">' +
                '<button type="button" data-mks-act="import" title="把一张 PNG 的透明区/白色区当蒙版">导入蒙版</button>' +
                '<button type="button" data-mks-act="save" title="把当前选区存成黑白蒙版节点">蒙版存节点</button>' +
              '</div>' +
              '<input type="file" id="mksFile" accept="image/png,image/jpeg,image/webp" hidden>' +
            '</div>' +
            /* --- 扩图画板 --- */
            '<div class="mks-pane" data-pane="pad" hidden>' +
              '<div class="mks-sect">画幅比例</div>' +
              '<div class="mks-chips" id="mksRatios">' +
                ratioStops.map(function (r) {
                  return '<button type="button" class="mks-chip" data-mks-ratio="' + r.k + '">' +
                    r.label + '</button>';
                }).join('') +
              '</div>' +
              '<div class="mks-padinfo" id="mksPadInfo"></div>' +
              '<div class="mks-sect">四边外补（%，负值向内裁）</div>' +
              '<div class="mks-pads">' +
                '<label class="mks-pad"><span>上</span><input type="number" id="mksPadTop" step="5" min="-90" max="300"><em>%</em></label>' +
                '<label class="mks-pad"><span>下</span><input type="number" id="mksPadBottom" step="5" min="-90" max="300"><em>%</em></label>' +
                '<label class="mks-pad"><span>左</span><input type="number" id="mksPadLeft" step="5" min="-90" max="300"><em>%</em></label>' +
                '<label class="mks-pad"><span>右</span><input type="number" id="mksPadRight" step="5" min="-90" max="300"><em>%</em></label>' +
              '</div>' +
              '<div class="mks-mini">' +
                '<button type="button" data-mks-act="pad-reset" title="四周各 20%">复位</button>' +
                '<button type="button" data-mks-act="pad-symmetric" title="左右/上下对称">对称</button>' +
                '<button type="button" data-mks-act="pad-center" title="保持画布大小，把图片放回正中">居中</button>' +
              '</div>' +
              '<div class="mks-field"><span>外补底色</span>' +
                '<input type="text" id="mksPadColor" value="#808080" readonly></div>' +
            '</div>' +
            /* --- 提交区 --- */
            '<div class="mks-pane" data-pane="run">' +
              '<div class="mks-field"><span>执行渠道</span>' +
                '<select class="mks-select" id="mksChannel" ' +
                'title="本次生成打到哪台执行端；改这里不会改节点上的渠道"></select></div>' +
              '<div class="mks-sect">提示词</div>' +
              '<textarea class="mks-prompt" id="mksPrompt" spellcheck="false"></textarea>' +
              '<div class="mks-row"><span title="模型实际按这个长边生成，再放大回输出画布：越大越清晰，也越吃显存">采样长边</span>' +
                '<input type="range" id="mksMaxSide" min="' + MAXSIDE.min + '" max="' + MAXSIDE.max +
                '" step="64"><em id="mksMaxSideVal"></em></div>' +
              '<div class="mks-hint" id="mksMaxSideHint"></div>' +
              '<div class="mks-field"><span>随机种子（留空 = 每次随机）</span>' +
                '<input type="number" id="mksSeed" placeholder="随机" min="-1" step="1"></div>' +
            '</div>' +
          '</aside>' +
        '</div>' +
        '<div class="mt-foot">' +
          '<span class="mks-info" id="mksInfo"></span>' +
          '<span class="mt-spacer"></span>' +
          '<span class="mks-status" id="mksStatus"></span>' +
          '<button class="mt-btn" type="button" data-mks-close>取消</button>' +
          '<button class="mt-btn primary" type="button" id="mksRun">重绘选区</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);

    modal.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    modal.addEventListener('click', function (e) {
      if (e.target === modal || e.target.closest('[data-mks-close]')) { close(); return; }
      var tab = e.target.closest('[data-mks-mode]');
      if (tab) { setMode(tab.getAttribute('data-mks-mode')); return; }
      var tool = e.target.closest('[data-mks-tool]');
      if (tool) { setTool(tool.getAttribute('data-mks-tool')); return; }
      var ratio = e.target.closest('[data-mks-ratio]');
      if (ratio) { applyRatio(ratio.getAttribute('data-mks-ratio')); return; }
      var act = e.target.closest('[data-mks-act]');
      if (act) { doAction(act.getAttribute('data-mks-act')); return; }
    });

    /* 拖拽监听挂在 wrap 上而不是 stage 上：画布外侧那一圈（stage 与 wrap 之间的
       空隙）也该能抓到，否则「拖画布大小」只剩画布内 12px 带，手一抖就落空。 */
    var stage = $('mksStage');
    $('mksWrap').addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    stage.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    $('mksSize').addEventListener('input', function () {
      if (!st) return;
      st.size = Number(this.value) || 40;
      $('mksSizeVal').textContent = st.size + 'px';
    });
    $('mksFeather').addEventListener('input', function () {
      if (!st) return;
      st.feather = Number(this.value) || 0;
      $('mksFeatherVal').textContent = st.feather ? st.feather + 'px' : '关';
    });
    $('mksMaxSide').addEventListener('input', function () {
      if (!st) return;
      st.maxSide = Number(this.value) || MAXSIDE.def;
      syncMaxSide();
    });
    ['Top', 'Bottom', 'Left', 'Right'].forEach(function (k) {
      $('mksPad' + k).addEventListener('input', function () {
        if (!st) return;
        var v = Number(this.value);
        st.pads[k.toLowerCase()] = isFinite(v) ? clamp(Math.round(v), -90, 300) : 0;
        /* 手输也走同一道成对约束：把左、右都填 -90 等于把图裁没 */
        var rx = clampPadPair(st.pads.left, st.pads.right);
        var ry = clampPadPair(st.pads.top, st.pads.bottom);
        st.pads = { left: rx[0], right: rx[1], top: ry[0], bottom: ry[1] };
        st.ratio = 'free';
        paintChips();
        syncPadInputs();
        /* 必须走 layout：改 pad 就是改画布尺寸，g.dw/g.dh/g.ox/g.oy 全要重算。
           只 repaintPad 用的是旧几何，画面和读数会对不上（12-12 用户截图：
           读数 左 189 / 右 -90，画布里图片却还完整居中 —— 就是这条路径）。 */
        layout();
      });
    });
    $('mksFile').addEventListener('change', onMaskFile);
    $('mksChannel').addEventListener('change', function () {
      if (!st) return;
      st.channelId = this.value || '';
      paintChannels();
    });
    $('mksRun').addEventListener('click', run);

    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', function () {
      if (modal && !modal.hidden) layout();
    });
  }

  /* ------------------------------- 打开 ------------------------------- */
  function open(nodeId, mode) {
    var node = nodeOf(nodeId);
    if (!node) { toast('找不到这个节点，刷新后再试', true); return; }
    var url = nodeImageUrl(node);
    if (!url) { toast('这个节点还没有图片', true); return; }
    build();
    var m = mt();
    if (!m || !m.loadImage) { toast('媒体工具还没加载，刷新后再试', true); return; }

    st = {
      nodeId: nodeId, node: node, url: url, img: null,
      mode: MODES[mode] ? mode : 'inpaint',
      tool: 'brush', size: 48, feather: 0, maxSide: MAXSIDE.def,
      pads: { left: 20, right: 20, top: 20, bottom: 20 },
      ratio: 'free', ops: [], busy: false, taskId: '',
      channelId: String(node.channelId || ''),
      last: null, drag: null, lasso: null, rect: null, hover: null,
      raf: 0, pat: null, geomRect: null, edge: null,
      hollow: '', hollowSig: '',
      g: { scale: 1, ox: 0, oy: 0, dw: 0, dh: 0 },
      w: 0, h: 0
    };

    st.mctx = null;
    modal.hidden = false;
    $('mksPrompt').value = MODES[st.mode].prompt;
    $('mksSeed').value = '';
    $('mksSize').value = st.size;
    $('mksSizeVal').textContent = st.size + 'px';
    $('mksFeather').value = 0;
    $('mksFeatherVal').textContent = '关';
    $('mksMaxSide').value = st.maxSide;
    syncMaxSide();
    ['Top', 'Bottom', 'Left', 'Right'].forEach(function (k) {
      $('mksPad' + k).value = st.pads[k.toLowerCase()];
    });
    paintChips();
    setTool('brush');
    setMode(st.mode);
    /* 先拿缓存画一版（点开就有内容），再每开一次重探一轮 —— 队列是实时量，
       服务端 5 秒缓存兜底，不会为一次翻弹窗付出多轮超时。 */
    channelRows();
    paintChannels();
    channelRefresh();

    m.loadImage(url).then(function (img) {
      if (!st) return;
      st.img = img;
      st.w = img.naturalWidth;
      st.h = img.naturalHeight;
      var mask = document.createElement('canvas');
      mask.width = st.w;
      mask.height = st.h;
      st.mask = mask;
      st.mctx = mask.getContext('2d');
      st.mctx.lineCap = 'round';
      st.mctx.lineJoin = 'round';
      /* 有了原图尺寸才能算建议值：默认落在「画布长边」（上限 2048），
         等于用户不用懂这个参数，打开就是不糊的一档。 */
      st.maxSide = suggestMaxSide(padTotal());
      layout();
      syncInfo();
    }).catch(function (err) {
      toast('图片打不开：' + (err && err.message ? err.message : err), true);
    });
  }

  function close() {
    if (!modal) return;
    modal.hidden = true;
    if (st && st.busy) toast('任务在后台继续跑，好了会落到新节点');
    if (st && st.raf) cancelAnimationFrame(st.raf);
    st = null;
  }

  /* 底图地址归一：生成链路只吃 assets/ 下的文件（h3_engine.refs 会拒 /static/…）。
     画布上有些节点用的是站内静态图（示例图、logo、旧素材），这里先抓成 blob 再
     上传一次，落到 assets/input 再提交 —— 比在服务端放宽路径白名单安全。 */
  function ensureAssetUrl(url) {
    if (!url) return Promise.resolve('');
    if (/^\/assets\//.test(url) || /^\/api\/view\?/.test(url)) return Promise.resolve(url);
    var m = mt();
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('底图读不到（HTTP ' + res.status + '）');
      return res.blob();
    }).then(function (blob) {
      return m.uploadBlob(blob, 'mask-src-' + Date.now() + '.png');
    }).then(function (file) {
      if (!file || !file.url) throw new Error('底图转存失败');
      return file.url;
    });
  }

  /* ------------------------------- 模式 ------------------------------- */
  function setMode(mode) {
    if (!st || !MODES[mode]) return;
    /* 用户主动换挡：把拖拽时钉住的画布放回居中（拖完保持钉着是为了不回弹） */
    unpinStage();
    var prevDefault = MODES[st.mode].prompt;
    st.mode = mode;
    var txt = $('mksPrompt');
    if (!txt.value.trim() || txt.value.trim() === prevDefault.trim()) {
      txt.value = MODES[mode].prompt;
    }
    Array.prototype.forEach.call(modal.querySelectorAll('[data-mks-mode]'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-mks-mode') === mode);
    });
    var maskPane = modal.querySelector('[data-pane="mask"]');
    var padPane = modal.querySelector('[data-pane="pad"]');
    var isPad = MODES[mode].kind === 'pad';
    if (maskPane) maskPane.hidden = isPad;
    if (padPane) padPane.hidden = !isPad;
    $('mksRun').textContent = MODES[mode].action;
    $('mksHeadNote').textContent = MODES[mode].note;
    $('mksNote').innerHTML = isPad
      ? '<b>拖动</b> = 移图 · <b>拖边/角</b> = 改画布 · 方向键微调'
      : '左键涂抹 = 选中（红）· 右键/橡皮擦回 · <b>B</b> 画笔 <b>E</b> 橡皮 <b>[ ]</b> 调笔刷';
    st.hover = null;
    if (isPad) $('mksStage').style.cursor = 'default';
    st.ratio = st.ratio || 'free';
    paintChips();
    layout();
    syncInfo();
  }

  function setTool(tool) {
    if (!st) return;
    st.tool = tool;
    Array.prototype.forEach.call(modal.querySelectorAll('[data-mks-tool]'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-mks-tool') === tool);
    });
    $('mksStage').style.cursor = tool === 'erase' ? 'cell' : 'crosshair';
  }

  /* ------------------------------- 布局 ------------------------------- */
  function layout() {
    if (!st || !st.img) return;
    var wrap = $('mksWrap');
    var availW = Math.max(200, wrap.clientWidth - 24);
    /* 顶部那条 26px 是提示条的位置（见 canvas-mask-studio.css 的 padding） */
    var availH = Math.max(160, wrap.clientHeight - 40);
    var g = st.g;

    if (MODES[st.mode].kind === 'pad') {
      var pad = padPx();
      var total = padTotal();
      var totalW = Math.max(32, total.w);
      var totalH = Math.max(32, total.h);
      /* 拖边时锁住比例：否则每帧重算 scale，画布会跟着手一起缩放，手感像在追鼠标 */
      g.scale = (st.drag && st.drag.scale) || Math.min(availW / totalW, availH / totalH, 1.2);
      g.dw = Math.round(totalW * g.scale);
      g.dh = Math.round(totalH * g.scale);
      g.ox = Math.round(pad.left * g.scale);
      g.oy = Math.round(pad.top * g.scale);
    } else {
      g.scale = Math.min(availW / st.w, availH / st.h, 1.6);
      g.dw = Math.max(32, Math.round(st.w * g.scale));
      g.dh = Math.max(32, Math.round(st.h * g.scale));
      g.ox = 0;
      g.oy = 0;
    }
    var stage = $('mksStage');
    stage.style.width = g.dw + 'px';
    stage.style.height = g.dh + 'px';
    setCanvasSize($('mksImg'), g.dw, g.dh);
    setCanvasSize($('mksMask'), g.dw, g.dh);
    $('mksMask').hidden = MODES[st.mode].kind === 'pad';
    if (MODES[st.mode].kind === 'pad') repaintPad();
    else repaintMask();
    syncInfo();
    /* 舞台屏幕矩形缓存一版：悬停判定每帧都要它，而 layout 刚写过 style，
       直接 getBoundingClientRect 会逼浏览器同步重排（拖起来就是那种「迟一帧」） */
    st.geomRect = stage.getBoundingClientRect();
  }

  /* 背板尺寸只在真变化时重设：改 cv.width 会重新分配整块画布内存并清空，
     拖边时每帧都改一次就是纯粹的浪费（大画布上直接掉帧）。
     另外按面积封顶：画布拉到 300% 时 2dpr 的背板能到上亿像素，降一档更划算。 */
  function setCanvasSize(cv, w, h) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var area = Math.max(1, w * h) * dpr * dpr;
    if (area > 8e6) dpr = Math.max(1, Math.sqrt(8e6 / Math.max(1, w * h)));
    var bw = Math.max(1, Math.round(w * dpr));
    var bh = Math.max(1, Math.round(h * dpr));
    if (cv.width !== bw || cv.height !== bh) {
      cv.width = bw;
      cv.height = bh;
      cv.style.width = w + 'px';
      cv.style.height = h + 'px';
    }
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  /* ------------------------------- 绘制 ------------------------------- */
  function repaintMask() {
    if (!st || !st.img) return;
    var g = st.g;
    var ctx = $('mksImg').getContext('2d');
    ctx.clearRect(0, 0, g.dw, g.dh);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(st.img, 0, 0, g.dw, g.dh);

    var mv = $('mksMask').getContext('2d');
    mv.clearRect(0, 0, g.dw, g.dh);
    mv.drawImage(st.mask, 0, 0, g.dw, g.dh);
    /* 用 source-in 把蒙版整体染成品牌红，避免每帧做一份 tint 画布 */
    mv.globalCompositeOperation = 'source-in';
    mv.fillStyle = 'rgba(255,72,96,.95)';
    mv.fillRect(0, 0, g.dw, g.dh);
    mv.globalCompositeOperation = 'source-over';

    /* 矩形 / 套索的进行中预览 */
    if (st.rect && st.rect.live) {
      mv.strokeStyle = 'rgba(255,255,255,.9)';
      mv.lineWidth = 1;
      mv.setLineDash([5, 4]);
      mv.strokeRect(st.rect.x * g.scale, st.rect.y * g.scale,
        st.rect.w * g.scale, st.rect.h * g.scale);
      mv.setLineDash([]);
    }
    if (st.lasso && st.lasso.length > 1) {
      mv.beginPath();
      st.lasso.forEach(function (p, i) {
        var x = p.x * g.scale, y = p.y * g.scale;
        if (i) mv.lineTo(x, y); else mv.moveTo(x, y);
      });
      mv.strokeStyle = 'rgba(255,255,255,.9)';
      mv.lineWidth = 1;
      mv.setLineDash([5, 4]);
      mv.stroke();
      mv.setLineDash([]);
    }
  }

  function repaintPad() {
    if (!st || !st.img) return;
    var g = st.g;
    var ctx = $('mksImg').getContext('2d');
    ctx.clearRect(0, 0, g.dw, g.dh);
    /* 外补区：灰底 + 斜纹，和节点里的「外补颜色 #808080」是同一个语义。
       斜纹做一次 pattern 平铺，别再每帧画上百条 line（拖起来每一帧都走这里） */
    ctx.fillStyle = 'rgba(128,128,128,.42)';
    ctx.fillRect(0, 0, g.dw, g.dh);
    var pat = padPattern(ctx);
    if (pat) {
      ctx.fillStyle = pat;
      ctx.fillRect(0, 0, g.dw, g.dh);
    }

    var iw = st.w * g.scale, ih = st.h * g.scale;
    /* 拖拽中降一档平滑：每帧都要重采样这张大图，'high' 是纯浪费；
       松手那一下 onUp 会再按高质量重绘一次 */
    ctx.imageSmoothingQuality = st.drag ? 'low' : 'high';
    ctx.drawImage(st.img, g.ox, g.oy, iw, ih);
    var hov = st.hover;
    var moveHot = !!(hov && hov.kind === 'move');
    ctx.strokeStyle = moveHot ? 'rgba(120,220,255,1)' : 'rgba(120,220,255,.85)';
    ctx.lineWidth = moveHot ? 2 : 1;
    ctx.strokeRect(g.ox + .5, g.oy + .5, iw - 1, ih - 1);

    /* 图片中心画一个四向拖拽手柄：告诉用户「图片可以拖」，hover 时放大 */
    var cx = g.ox + iw / 2, cy = g.oy + ih / 2;
    var rr = moveHot ? 15 : 13;
    ctx.save();
    ctx.fillStyle = moveHot ? 'rgba(20,60,90,.62)' : 'rgba(0,0,0,.4)';
    ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.92)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx - 5, cy); ctx.lineTo(cx + 5, cy);
    ctx.moveTo(cx, cy - 5); ctx.lineTo(cx, cy + 5);
    ctx.stroke();
    ctx.restore();

    /* 画布外框 + 把手：没有这圈线，画布边界在灰底斜纹里几乎看不出来 */
    drawPadFrame(ctx, g);

    /* 四边数值：贴着画布边缘写，和截图里那块可视化画板一个读法 */
    var pad = st.pads;
    var pl = Math.round(pad.left), pr = Math.round(pad.right);
    var pt = Math.round(pad.top), pb = Math.round(pad.bottom);
    ctx.font = '11px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,.86)';
    ctx.textAlign = 'center';
    if (g.oy > 14) ctx.fillText(pt + '%', g.dw / 2, Math.max(12, g.oy / 2));
    if (g.dh - (g.oy + ih) > 14) {
      ctx.fillText(pb + '%', g.dw / 2, g.oy + ih + (g.dh - g.oy - ih) / 2 + 4);
    }
    ctx.textAlign = 'left';
    if (g.ox > 26) ctx.fillText(pl + '%', Math.max(3, g.ox / 2 - 10), g.oy + ih / 2);
    ctx.textAlign = 'right';
    var rightW = g.dw - (g.ox + iw);
    if (rightW > 26) ctx.fillText(pr + '%', g.dw - Math.max(3, rightW / 2 - 10), g.oy + ih / 2);

    var total = padTotal();
    var totalW = total.w, totalH = total.h;
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255,255,255,.75)';
    ctx.font = '11.5px system-ui, -apple-system, "Segoe UI", sans-serif';
    /* 让开右下角的方点把手，别让读数压在手柄上 */
    ctx.fillText(totalW + ' × ' + totalH, g.dw - 12, g.dh - 12);
  }

  /* 斜纹平铺块：一件 14px 见方的 45° 线，按 dpr 建一次，之后只是 fillRect。
     dpr 折进 tile 尺寸，图案粗细与原来 1px 线一致。 */
  function padPattern(ctx) {
    if (st.pat) return st.pat;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var step = 14;
    var tile = document.createElement('canvas');
    tile.width = Math.max(1, Math.round(step * dpr));
    tile.height = Math.max(1, Math.round(step * dpr));
    var c = tile.getContext('2d');
    if (!c) return null;
    c.scale(dpr, dpr);
    c.strokeStyle = 'rgba(255,255,255,.05)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(-0.5, -0.5);
    c.lineTo(step + 0.5, step + 0.5);
    c.stroke();
    try { st.pat = ctx.createPattern(tile, 'repeat'); } catch (e) { st.pat = null; }
    return st.pat;
  }

  /* 画布外框线 + 四边中点短杠 + 四角方点；hover 哪条就亮哪条。
     手柄贴框线内侧画，正好落在 padHit 的抓取带里。 */
  function drawPadFrame(ctx, g) {
    var hov = st.hover;
    var hot = {};
    var corner = Math.max(6, Math.min(CORNER_BAND, Math.floor(Math.min(g.dw, g.dh) / 5)));
    if (hov && hov.kind === 'frame') {
      (hov.keys || []).forEach(function (k) { hot[k] = true; });
    }
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,.26)';
    ctx.lineWidth = 1;
    ctx.strokeRect(.5, .5, g.dw - 1, g.dh - 1);

    var on = 'rgba(120,220,255,.98)';
    var off = 'rgba(255,255,255,.6)';
    /* 拖图片撞到这一边（图片只剩 15%）时画成暖色：明确告诉用户「到底了」 */
    var edge = st.edge || {};
    var warn = 'rgba(255,176,64,.95)';
    var len = Math.max(8, Math.min(22, Math.round(Math.min(g.dw, g.dh) / 3)));
    var th = 3;
    var mx = Math.round(g.dw / 2), my = Math.round(g.dh / 2);
    ctx.fillStyle = hot.top ? on : (edge.top ? warn : off);
    ctx.fillRect(mx - len / 2, 1, len, th);
    ctx.fillStyle = hot.bottom ? on : (edge.bottom ? warn : off);
    ctx.fillRect(mx - len / 2, g.dh - th - 1, len, th);
    ctx.fillStyle = hot.left ? on : (edge.left ? warn : off);
    ctx.fillRect(1, my - len / 2, th, len);
    ctx.fillStyle = hot.right ? on : (edge.right ? warn : off);
    ctx.fillRect(g.dw - th - 1, my - len / 2, th, len);

    var s = Math.max(4, Math.min(7, Math.round(corner * .45)));
    [[0, 0, 'left', 'top'], [1, 0, 'right', 'top'],
      [0, 1, 'left', 'bottom'], [1, 1, 'right', 'bottom']].forEach(function (c) {
      ctx.fillStyle = (hot[c[2]] && hot[c[3]]) ? on : off;
      ctx.fillRect(c[0] ? g.dw - s - 1 : 1, c[1] ? g.dh - s - 1 : 1, s, s);
    });
    ctx.restore();
  }

  /* ------------------------------ 蒙版操作 ------------------------------ */

  /* 补「被选区完全围住」的内部。判据是连通性，不是形状：从画布四条边出发走不到的
     非选区 = 圈在里面 → 涂上；圈有缺口就都走得到，一律不动（不强改用户意图）。
     alpha 是长度 w*h 的选区强度（0~255），原地改写；返回补了多少像素。 */
  function fillAlphaHoles(w, h, alpha) {
    var n = w * h, i;
    var sel = new Uint8Array(n), out = new Uint8Array(n);
    var before = 0;
    for (i = 0; i < n; i++) if (alpha[i] > 8) { sel[i] = 1; before++; }
    if (!before) return { added: 0, before: 0 };
    var stack = new Int32Array(n), sp = 0;
    function want(p) {
      if (sel[p] || out[p]) return;
      out[p] = 1;
      stack[sp++] = p;
    }
    for (var x = 0; x < w; x++) { want(x); want((h - 1) * w + x); }
    for (var y = 0; y < h; y++) { want(y * w); want(y * w + w - 1); }
    while (sp) {
      var p = stack[--sp];
      var px = p % w, py = (p - px) / w;
      if (px > 0) want(p - 1);
      if (px < w - 1) want(p + 1);
      if (py > 0) want(p - w);
      if (py < h - 1) want(p + w);
    }
    var added = 0;
    for (i = 0; i < n; i++) if (!sel[i] && !out[i]) { alpha[i] = 255; added++; }
    return { added: added, before: before };
  }

  /* 把当前选中区当「一圈描边」补成实心块，保留补前/补后两张快照以支持撤销。 */
  function fillHoles() {
    if (!st || !st.mask) return 0;
    var w = st.w, h = st.h, n = w * h;
    var before = st.mctx.getImageData(0, 0, w, h);
    var alpha = new Uint8Array(n);
    for (var i = 0; i < n; i++) alpha[i] = before.data[i * 4 + 3];
    var r = fillAlphaHoles(w, h, alpha);
    if (!r.added) {
      toast('没有可填的内部：选区不是闭合的一圈，或者已经涂满了');
      return 0;
    }
    var after = st.mctx.getImageData(0, 0, w, h);
    for (var j = 0; j < n; j++) {
      var o = j * 4;
      after.data[o] = 255; after.data[o + 1] = 255; after.data[o + 2] = 255;
      after.data[o + 3] = alpha[j];
    }
    st.mctx.putImageData(after, 0, 0);
    st.ops = [{ t: 'raw', data: before }, { t: 'raw', data: after }];
    repaintMask();
    syncInfo();
    toast('已填上圈内 ' + r.added + ' 像素（原选区 ' + r.before + '）');
    return r.added;
  }

  /* 提交前的提醒（不拦）：在 128 宽探针上跑连通性检测，能补面积 ≥ 现选区 25% 才提示。 */
  function hollowProbe() {
    if (!st || !st.mask || !st.w) return '';
    var pw = 128, ph = Math.max(1, Math.round(128 * st.h / st.w));
    var c = document.createElement('canvas');
    c.width = pw; c.height = ph;
    var cx = c.getContext('2d');
    cx.drawImage(st.mask, 0, 0, pw, ph);
    var data = cx.getImageData(0, 0, pw, ph).data;
    var n = pw * ph, alpha = new Uint8Array(n), sel = 0;
    for (var i = 0; i < n; i++) {
      alpha[i] = data[i * 4 + 3];
      if (alpha[i] > 8) sel++;
    }
    if (!sel) return '';
    var r = fillAlphaHoles(pw, ph, alpha);
    if (!r.added || r.added < sel * 0.25) return '';
    return '选区像一圈描边 — 点「填充内部」把圈内一起选上';
  }

  function refreshHollow() {
    if (!st) return;
    var sig = (st.ops.length || 0) + ':' + st.w + 'x' + st.h;
    if (st.hollowSig === sig) return;
    st.hollowSig = sig;
    st.hollow = hollowProbe();
  }

  function maskHasInk() {
    if (!st || !st.mask) return false;
    var probe = document.createElement('canvas');
    probe.width = 128;
    probe.height = Math.max(1, Math.round(128 * st.h / st.w));
    var c = probe.getContext('2d');
    c.drawImage(st.mask, 0, 0, probe.width, probe.height);
    var data = c.getImageData(0, 0, probe.width, probe.height).data;
    for (var i = 3; i < data.length; i += 4) if (data[i] > 8) return true;
    return false;
  }

  function clearMask() {
    if (!st) return;
    st.mctx.clearRect(0, 0, st.w, st.h);
    st.ops = [];
    repaintMask();
    syncInfo();
  }

  function invertMask() {
    if (!st || !st.mask) return;
    var img = st.mctx.getImageData(0, 0, st.w, st.h);
    var d = img.data;
    for (var i = 0; i < d.length; i += 4) {
      var a = d[i + 3];
      d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
      d[i + 3] = 255 - a;
    }
    st.mctx.putImageData(img, 0, 0);
    /* 反选是「当前结果的函数」，用它当基线：旧笔画全部折叠掉，撤销仍可用 */
    st.ops = [{ t: 'raw', data: st.mctx.getImageData(0, 0, st.w, st.h) }];
    repaintMask();
    syncInfo();
  }

  function applyOp(op) {
    var c = st.mctx;
    c.save();
    if (op.t === 'brush') {
      c.globalCompositeOperation = op.erase ? 'destination-out' : 'source-over';
      c.strokeStyle = '#fff';
      c.fillStyle = '#fff';
      c.lineWidth = op.size;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      var pts = op.pts;
      if (pts.length === 1) {
        c.beginPath();
        c.arc(pts[0].x, pts[0].y, op.size / 2, 0, Math.PI * 2);
        c.fill();
      } else {
        c.beginPath();
        c.moveTo(pts[0].x, pts[0].y);
        for (var i = 1; i < pts.length; i++) c.lineTo(pts[i].x, pts[i].y);
        c.stroke();
      }
    } else if (op.t === 'rect') {
      c.globalCompositeOperation = op.erase ? 'destination-out' : 'source-over';
      c.fillStyle = '#fff';
      c.fillRect(op.x, op.y, op.w, op.h);
    } else if (op.t === 'lasso') {
      c.globalCompositeOperation = op.erase ? 'destination-out' : 'source-over';
      c.fillStyle = '#fff';
      c.beginPath();
      op.pts.forEach(function (p, i) {
        if (i) c.lineTo(p.x, p.y); else c.moveTo(p.x, p.y);
      });
      c.closePath();
      c.fill();
    } else if (op.t === 'raw' && op.data) {
      c.putImageData(op.data, 0, 0);
    } else if (op.t === 'clear') {
      c.clearRect(0, 0, st.w, st.h);
    }
    c.restore();
  }

  function replay() {
    st.mctx.clearRect(0, 0, st.w, st.h);
    st.ops.forEach(applyOp);
    repaintMask();
    syncInfo();
  }

  function undo() {
    if (!st || !st.ops.length) { toast('没有可撤销的笔画'); return; }
    st.ops.pop();
    replay();
  }

  /* 导出合成图：原图 + 选区 alpha=0（羽化按像素模糊 alpha 边）。
     **按底图原始像素烘焙，不要先缩**（12-12 试过一轮，又撤回）：
     工作流的尺寸链是「输入图 → 裁切扩展（原像素）→ 缩到 ≤ 采样长边 → 采样 →
     CropRestore 贴回接缝原尺寸」，产物尺寸跟着**输入图**走，不跟采样边长走
     （实测：输入 944×1664 + 采样边长 512，产物仍是 944×1664）。
     所以在前端先缩一档，只是把产物分辨率一起缩掉 —— 采样画质不会变好，
     存下来的文件却不可逆地变小了。想让采样更轻，调面板上的「采样边长」。 */
  function exportComposite() {
    var m = mt();
    var c = document.createElement('canvas');
    c.width = st.w;
    c.height = st.h;
    var x = c.getContext('2d');
    x.drawImage(st.img, 0, 0);
    x.globalCompositeOperation = 'destination-out';
    if (st.feather > 0) x.filter = 'blur(' + st.feather + 'px)';
    x.drawImage(st.mask, 0, 0);
    x.filter = 'none';
    x.globalCompositeOperation = 'source-over';
    return m.canvasToBlob(c);
  }

  /* 黑白蒙版图（白 = 选区），给需要独立蒙版的链路用 */
  function exportMaskImage() {
    var m = mt();
    var c = document.createElement('canvas');
    c.width = st.w;
    c.height = st.h;
    var x = c.getContext('2d');
    x.fillStyle = '#000';
    x.fillRect(0, 0, st.w, st.h);
    var src = st.mask;
    var tint = document.createElement('canvas');
    tint.width = st.w; tint.height = st.h;
    var tc = tint.getContext('2d');
    tc.drawImage(src, 0, 0);
    tc.globalCompositeOperation = 'source-in';
    tc.fillStyle = '#fff';
    tc.fillRect(0, 0, st.w, st.h);
    x.drawImage(tint, 0, 0);
    return m.canvasToBlob(c);
  }

  /* ------------------------------ 扩图参数 ------------------------------ */
  function padPx() {
    var p = st.pads, w = st.w, h = st.h;
    return {
      left: Math.round(p.left * w / 100),
      right: Math.round(p.right * w / 100),
      top: Math.round(p.top * h / 100),
      bottom: Math.round(p.bottom * h / 100)
    };
  }

  /* 输出画布总尺寸：用百分比「和」一次性换算，不用四边各自 round 后相加。
     否则 20%+20% 各自取整，与 25%+15% 各自取整可能差 1px，拖图时读数会跳。
     后端节点收的也是百分比，和不变 ⇒ 真实输出尺寸本就不变，读数要跟它一致。 */
  function padTotal() {
    var p = st.pads;
    return {
      w: st.w + Math.round((p.left + p.right) * st.w / 100),
      h: st.h + Math.round((p.top + p.bottom) * st.h / 100)
    };
  }

  var MIN_VISIBLE = 15;

  /* 一条轴上的两个留白要成对约束：图片在画布里的可见比例 =
     1 - 左裁 - 右裁（负留白才是裁切，正留白只是把图往后推）。
     各自夹到 -85 还不够 —— 左 -85 且右 -85 时图片一张都看不见，
     画布宽度还是负的。这里按「两侧裁切量之和 ≤ 85%」收一次。
     12-12 用户画板：左 189 / 右 -90 → 图只剩 10% 宽在画布右下角，
     模型看到几乎全是外补灰，只好凭空重画一张（整张换场景）。 */
  function clampPadPair(a, b) {
    var cut = 100 - MIN_VISIBLE;
    a = clamp(a, -cut, 300);
    b = clamp(b, -cut, 300);
    var used = Math.max(0, -a) + Math.max(0, -b);
    if (used > cut + 1e-6) {
      var k = cut / used;
      if (a < 0) a = round1(a * k);
      if (b < 0) b = round1(b * k);
    }
    return [a, b];
  }

  /* 图片落在输出画布里的比例（0~1）。扩图最要紧的一条：
     这个值太小，模型看到的主体就不够，它会自己编内容。 */
  function padVisible(pads) {
    var x = 1 - Math.max(0, -pads.left) / 100 - Math.max(0, -pads.right) / 100;
    var y = 1 - Math.max(0, -pads.top) / 100 - Math.max(0, -pads.bottom) / 100;
    return { x: Math.max(0, x), y: Math.max(0, y) };
  }

  /* 拖图片 = 纯平移：**左右和 / 上下和严格守恒** ⇒ 输出画布尺寸恒定。
     这是手感的前提（12-12 用户：「很卡，一次只能一点点」）：
     画布尺寸一变，视图就得重新适配/居中，画面于是「追不上手」、松手还回弹。
     单边夹在 [-85, 300]：下界 = 图片至少留 15% 在画布里（旧实现放到 -90%，
     等于允许把图裁成一条缝，用户就以为拖不动了）；上界是画布能拉多宽。 */
  function padShift(pads, dxPx, dyPx, scale, w, h) {
    var s = scale > 0 ? scale : 1;
    var rx = shiftAxis(pads.left, pads.right, dxPx / s / Math.max(w, 1) * 100);
    var ry = shiftAxis(pads.top, pads.bottom, dyPx / s / Math.max(h, 1) * 100);
    return { left: rx[0], right: rx[1], top: ry[0], bottom: ry[1] };
  }

  /* 单轴：a = 左/上留白，b = 右/下留白，d > 0 = 内容往右/下移。
     a 先动，b 用「和 - a」反推，和永远守恒（各自取整会每帧漂 0.1）。
     进来先过 clampPadPair：旧画布可能存着「两侧都裁」的非法组合，
     第一次拖动就把它修正掉。 */
  function shiftAxis(a, b, d) {
    var cut = 100 - MIN_VISIBLE;
    var pair = clampPadPair(a, b);
    a = pair[0];
    b = pair[1];
    var sum = a + b;
    a = clamp(a + d, -cut, 300);
    b = sum - a;
    if (b < -cut || b > 300) {
      b = clamp(b, -cut, 300);
      a = sum - b;
    }
    var ra = round1(a);
    return [ra, round1(sum - ra)];
  }

  function round1(v) { return Math.round(v * 10) / 10; }

  function shiftImage(dxPx, dyPx, base) {
    if (!st) return;
    var g = st.g;
    st.pads = padShift(base || st.pads, dxPx, dyPx, g.scale, st.w, st.h);
    st.ratio = 'free';
    /* 撞到画布边（图片只剩 15% 可见）时记一下：那一条框线画成暖色，
       告诉用户「到底了」，而不是让他以为又卡住了 */
    st.edge = {
      right: dxPx > 0 && st.pads.right <= 0.05,
      left: dxPx < 0 && st.pads.left <= 0.05,
      bottom: dyPx > 0 && st.pads.bottom <= 0.05,
      top: dyPx < 0 && st.pads.top <= 0.05
    };
    paintChips();
    syncPadInputs();
    /* 和守恒 ⇒ 画布总尺寸不变，但图片在画布里的位置变了：
       g.ox/g.oy 必须就地重算，否则只改了读数、画面纹丝不动（12-12 的真 bug）。
       pads 是「相对图宽的百分比」，换算成屏幕像素要 /100 * 图宽 * scale —— 
       漏掉图宽时 ox 只有几像素，拖 400px 画面几乎不动（用户原话「一次只能一点点」）。 */
    g.ox = Math.round(st.pads.left / 100 * st.w * g.scale);
    g.oy = Math.round(st.pads.top / 100 * st.h * g.scale);
    repaintPad();
    syncInfo();
  }

  /* 拖拽命中：拖画布（边/角）改大小，拖图片内部平移。
     画布外框的抓取带**包含框线外侧**那一圈 —— 用户习惯去拖最外那条线，而 stage
     里只有 pad 那片灰区，不往外扩就永远抓不到。geom 全部是 stage 内屏幕坐标
     （允许为负 = 点在画布外）。纯函数，挂到 API 上供回归用例验算。 */
  var FRAME_BAND = 12;
  var CORNER_BAND = 16;

  function padHit(px, py, geom) {
    var dw = Number(geom && geom.dw) || 0;
    var dh = Number(geom && geom.dh) || 0;
    if (dw <= 0 || dh <= 0) return null;
    var dl = px, dr = dw - px, dt = py, db = dh - py;
    var sideX = Math.abs(dl) <= Math.abs(dr) ? 'left' : 'right';
    var sideY = Math.abs(dt) <= Math.abs(db) ? 'top' : 'bottom';
    var cx = Math.min(Math.abs(dl), Math.abs(dr));
    var cy = Math.min(Math.abs(dt), Math.abs(db));
    /* 带宽跟着画布尺寸收缩：裁到只剩几十像素时满屏都是「角」，就拖不了单边了 */
    var corner = Math.max(6, Math.min(CORNER_BAND, Math.floor(Math.min(dw, dh) / 5)));
    var band = Math.max(4, Math.min(FRAME_BAND, Math.floor(Math.min(dw, dh) / 4)));
    if (cx <= corner && cy <= corner) return { kind: 'frame', keys: [sideX, sideY] };
    if (cx <= band) return { kind: 'frame', keys: [sideX] };
    if (cy <= band) return { kind: 'frame', keys: [sideY] };
    /* 画布内部的整块都算平移 —— 包括图片外那圈灰底。用户按在灰底上拖，
       期望的是「挪这张图」，旧实现返回 null（完全不动），就被当成卡住了。 */
    if (px >= 0 && px <= dw && py >= 0 && py <= dh) {
      return { kind: 'move', keys: [] };
    }
    return null;
  }

  /* 拖动一条边/一个角 → pad 的增量（百分比）。
     方向口径：右边界往右 = 右留白变大（画布变宽）；左边界往右 = 左留白变小
     （画布变窄，从左边裁掉）。上下同理。纯函数。 */
  function padDragPct(keys, dxs, dys, scale, w, h) {
    var s = scale > 0 ? scale : 1;
    var out = {};
    (keys || []).forEach(function (k) {
      var horizontal = (k === 'left' || k === 'right');
      var d = horizontal ? dxs : dys;
      var side = (k === 'left' || k === 'top') ? -d : d;
      out[k] = side / s / (horizontal ? (w || 1) : (h || 1)) * 100;
    });
    return out;
  }

  function cursorFor(hit) {
    if (!hit) return 'default';
    if (hit.kind === 'move') return 'move';
    var k = (hit.keys || []).join('+');
    if (k === 'left' || k === 'right') return 'ew-resize';
    if (k === 'top' || k === 'bottom') return 'ns-resize';
    if (k === 'left+top' || k === 'right+bottom') return 'nwse-resize';
    return 'nesw-resize';
  }

  function stageGeom() {
    var g = st.g;
    return {
      dw: g.dw, dh: g.dh, ox: g.ox, oy: g.oy,
      iw: st.w * g.scale, ih: st.h * g.scale
    };
  }

  function syncPadInputs() {
    if (!st) return;
    ['Top', 'Bottom', 'Left', 'Right'].forEach(function (k) {
      var el = $('mksPad' + k);
      if (!el) return;
      /* 只在真变了才写：拖拽时每帧写 4 个 input 会连带样式重算 */
      var v = String(Math.round(st.pads[k.toLowerCase()]));
      if (el.value !== v) el.value = v;
    });
  }

  /* 采样长边的读数与建议。口径是「模型真正看到的长边」：
     低于输出画布长边 = 先缩小再放大，缩得越多越糊；建议值 = 画布长边（≤2048）。
     工作流侧还有一层 min(max(1024, 画布长边), 采样长边)，所以设 512 时它不会
     被抬回 1024 —— 512 就是 512，脸和布料纹理直接消失。 */
  function syncMaxSide() {
    if (!st) return;
    var el = $('mksMaxSide');
    var val = $('mksMaxSideVal');
    var hint = $('mksMaxSideHint');
    if (el && Number(el.value) !== st.maxSide) el.value = st.maxSide;
    if (!val) return;
    var total = padTotal();
    var longest = Math.max(total.w, total.h);
    if (!longest) { val.textContent = st.maxSide + 'px'; return; }
    var tip = suggestMaxSide(total);
    /* 一半以下基本就是「放大截图」了：细节回不来，构图也容易跑 */
    var low = st.maxSide < Math.round(longest * 0.5);
    val.textContent = st.maxSide + 'px';
    val.classList.toggle('low', low);
    if (hint) {
      hint.textContent = low
        ? '低于画布长边一半（' + longest + 'px）会先缩小再放大，脸和纹理都会糊'
        : '画布长边 ' + longest + 'px · 建议 ' + tip + 'px';
      hint.classList.toggle('warn', low);
    }
  }

  /* 指针事件比屏幕刷新快得多（高刷鼠标 1000Hz）：同一帧里可能来十几条，
     每条都重绘一遍是纯浪费，而且会把手感拖成「迟一拍」。
     指针只记最新位移，每帧最多落一次画面。 */
  function queueDragFrame() {
    if (!st || st.raf) return;
    st.raf = requestAnimationFrame(function () {
      if (!st) return;
      st.raf = 0;
      applyDragLive();
    });
  }

  function applyDragLive() {
    var d = st && st.drag;
    if (!d) return;
    if (d.kind === 'move') shiftImage(d.dx || 0, d.dy || 0, d.pads);
    else applyPadDrag(d.dx || 0, d.dy || 0);
  }

  /* 拖拽期间把画布钉在当时的屏幕位置。
     wrap 是 flex 居中：画布一变宽，整块就往左挪 —— 用户往右拖 160px、图片却只
     前进几十像素，看起来就是「很卡，一次只能一点点」。钉住左上角后，画布变大
     只向右/下长，手和画面才一一对应。松手复原（居中交给 flex）。 */
  function pinStage() {
    var wr = $('mksWrap'), stg = $('mksStage');
    if (!wr || !stg) return;
    var wrR = wr.getBoundingClientRect(), r0 = stg.getBoundingClientRect();
    var cs = window.getComputedStyle(wr);
    var pl = parseFloat(cs.paddingLeft) || 0, pt = parseFloat(cs.paddingTop) || 0;
    st.pin = { left: stg.style.marginLeft, top: stg.style.marginTop };
    wr.classList.add('mks-live');
    stg.style.marginLeft = Math.max(0, Math.round(r0.left - wrR.left - pl)) + 'px';
    stg.style.marginTop = Math.max(0, Math.round(r0.top - wrR.top - pt)) + 'px';
  }

  function unpinStage() {
    var wr = $('mksWrap'), stg = $('mksStage');
    if (!st || !wr || !stg) return;
    wr.classList.remove('mks-live');
    stg.style.marginLeft = (st.pin && st.pin.left) || '';
    stg.style.marginTop = (st.pin && st.pin.top) || '';
    st.pin = null;
  }

  /* 拖画布边/角：基准取按下时的 pads，增量按按下时的 scale 折回原图像素 */
  function applyPadDrag(dx, dy) {
    var d = st.drag;
    if (!d) return;
    var pct = padDragPct(d.keys, dx, dy, d.scale, st.w, st.h);
    var raw = {};
    ['left', 'right', 'top', 'bottom'].forEach(function (k) {
      raw[k] = clamp(Math.round(d.pads[k] + (pct[k] || 0)), -90, 300);
    });
    /* 成对收：拖一条边不能把图片从对面那条边挤出去 —— 两侧一起裁到
       「可见不足 15%」时，模型就看不到主体了（12-12 那次整张换场景）。 */
    var rx = clampPadPair(raw.left, raw.right);
    var ry = clampPadPair(raw.top, raw.bottom);
    st.pads = { left: rx[0], right: rx[1], top: ry[0], bottom: ry[1] };
    st.ratio = 'free';
    paintChips();
    syncPadInputs();
    layout();
  }

  /* 拖边时比例锁着（否则画布跟着手一起缩放，手感像在追鼠标），画布变大就可能
     超出可视区；松手后按需重算一次，让人看到完整画布。 */
  function refitIfClipped() {
    if (!st || !st.img) return;
    var wrap = $('mksWrap');
    var availW = Math.max(200, wrap.clientWidth - 24);
    var availH = Math.max(160, wrap.clientHeight - 40);
    var g = st.g;
    if (g.dw > availW + 1 || g.dh > availH + 1) layout();
    else repaintPad();
  }

  function paintChips() {
    if (!modal) return;
    Array.prototype.forEach.call(modal.querySelectorAll('[data-mks-ratio]'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-mks-ratio') === (st && st.ratio));
    });
  }

  function applyRatio(key) {
    if (!st) return;
    var hit = ratioStops.filter(function (r) { return r.k === key; })[0];
    if (!hit) return;
    unpinStage();
    st.ratio = key;
    paintChips();
    if (!hit.r) { repaintPad(); return; }
    var W = st.w, H = st.h;
    var extraW = Math.max(0, Math.round(H * hit.r) - W);
    var extraH = Math.max(0, Math.round(W / hit.r) - H);
    var pl = Math.round(extraW / 2 / W * 100);
    var pt = Math.round(extraH / 2 / H * 100);
    st.pads = { left: pl, right: pl, top: pt, bottom: pt };
    syncPadInputs();
    layout();
  }

  function syncInfo() {
    if (!st || !modal || !st.w) return;
    var info = $('mksInfo');
    if (!info) return;
    if (MODES[st.mode].kind === 'pad') {
      var px = padPx();
      var total = padTotal();
      var line = '原图 ' + st.w + '×' + st.h + ' → ' + total.w + '×' + total.h;
      if (info.textContent !== line) info.textContent = line;
      var read = $('mksPadInfo');
      if (read) {
        /* 图片在输出画布里的可见比例：扩图最容易踩的坑 —— 边拖得越多、
           图剩得越少，模型就只剩「编一张」这条路（12-12 整张换场景）。 */
        var vis = padVisible(st.pads);
        var visPct = Math.round(vis.x * 100) + '% × ' + Math.round(vis.y * 100) + '%';
        var html =
          '<div><span>输出画布</span><b>' + total.w + ' × ' + total.h + '</b></div>' +
          '<div><span>上 / 下</span><b>' + px.top + ' / ' + px.bottom + ' px</b></div>' +
          '<div><span>左 / 右</span><b>' + px.left + ' / ' + px.right + ' px</b></div>' +
          '<div' + (Math.min(vis.x, vis.y) < 0.5 ? ' class="warn"' : '') + '>' +
            '<span>图片可见</span><b>' + visPct + '</b></div>';
        /* innerHTML 每帧重建三个 div 太贵，文本没变就跳过 */
        if (read.getAttribute('data-sig') !== html) {
          read.innerHTML = html;
          read.setAttribute('data-sig', html);
        }
      }
      /* 画布尺寸变了，采样长边的建议值跟着走（提示只是文案，不动用户已选的值） */
      syncMaxSide();
    } else {
      refreshHollow();
      var mine = '原图 ' + st.w + '×' + st.h + ' · ' +
        (st.ops.length ? st.ops.length + ' 步选区' : '还没涂选区');
      if (st.hollow) mine += ' · ' + st.hollow;
      info.textContent = mine;
      if (info.classList) info.classList.toggle('warn', !!st.hollow);
    }
  }

  /* ------------------------------ 指针交互 ------------------------------ */
  function pointOf(ev) {
    var r = $('mksStage').getBoundingClientRect();
    var g = st.g;
    return {
      x: clamp((ev.clientX - r.left - g.ox) / g.scale, 0, st.w),
      y: clamp((ev.clientY - r.top - g.oy) / g.scale, 0, st.h)
    };
  }

  function onDown(ev) {
    if (!st || !st.img || st.busy) return;
    if (ev.button !== 0) return;
    ev.preventDefault();
    if (ev.currentTarget && ev.currentTarget.setPointerCapture) {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    }

    var rect = $('mksStage').getBoundingClientRect();
    var px = ev.clientX - rect.left, py = ev.clientY - rect.top;

    if (MODES[st.mode].kind === 'pad') {
      var hit = padHit(px, py, stageGeom());
      if (!hit) return;
      st.drag = {
        kind: hit.kind, keys: hit.keys,
        x: ev.clientX, y: ev.clientY, scale: st.g.scale,
        pads: {
          left: st.pads.left, right: st.pads.right,
          top: st.pads.top, bottom: st.pads.bottom
        }
      };
      st.hover = hit;
      st.edge = null;
      pinStage();
      $('mksStage').classList.add('panning');
      $('mksStage').style.cursor = hit.kind === 'move' ? 'grabbing' : cursorFor(hit);
      return;
    }

    /* 蒙版只在图片像素范围内涂：wrap 上多出来的空隙不是画布 */
    if (px < 0 || px >= st.g.dw || py < 0 || py >= st.g.dh) return;
    var p = pointOf(ev);
    if (st.tool === 'brush' || st.tool === 'erase') {
      st.cur = { t: 'brush', pts: [p], size: st.size, erase: st.tool === 'erase' };
      st.last = p;
      applyOp(st.cur);
      repaintMask();
    } else if (st.tool === 'rect') {
      st.rect = { x: p.x, y: p.y, w: 0, h: 0, live: true };
    } else if (st.tool === 'lasso') {
      st.lasso = [p];
    }
  }

  function onMove(ev) {
    if (!st || !st.img) return;
    if (st.drag) {
      st.drag.dx = ev.clientX - st.drag.x;
      st.drag.dy = ev.clientY - st.drag.y;
      queueDragFrame();
      return;
    }
    if (MODES[st.mode].kind === 'pad') {
      /* 悬停：画布边/角 → 拉伸光标；画布内 → move 光标；手柄跟着亮。
         用 layout 缓存的矩形，别每帧读一次布局 */
      var r0 = st.geomRect || $('mksStage').getBoundingClientRect();
      var hit = padHit(ev.clientX - r0.left, ev.clientY - r0.top, stageGeom());
      var sig = hit ? hit.kind + ':' + hit.keys.join('+') : '';
      var cur = st.hover ? st.hover.kind + ':' + st.hover.keys.join('+') : '';
      if (sig !== cur) {
        st.hover = hit;
        $('mksStage').style.cursor = cursorFor(hit);
        repaintPad();
      }
      return;
    }
    if (st.rect && st.rect.live) {
      var p = pointOf(ev);
      st.rect.w = p.x - st.rect.x;
      st.rect.h = p.y - st.rect.y;
      repaintMask();
      return;
    }
    if (st.lasso) {
      var q = pointOf(ev);
      var last = st.lasso[st.lasso.length - 1];
      if (Math.abs(q.x - last.x) + Math.abs(q.y - last.y) > 2) st.lasso.push(q);
      repaintMask();
      return;
    }
    if (!st.cur) return;
    var p2 = pointOf(ev);
    if (st.last && Math.abs(p2.x - st.last.x) + Math.abs(p2.y - st.last.y) < 0.6) return;
    st.cur.pts.push(p2);
    st.last = p2;
    applyOp({ t: 'brush', pts: st.cur.pts.slice(-2), size: st.size, erase: st.tool === 'erase' });
    repaintMask();
  }

  function onUp() {
    if (!st) return;
    if (st.drag) {
      /* 最后一帧还挂在 rAF 里就先落定，再收尾 —— 否则松手瞬间会少一截位移 */
      if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
      applyDragLive();
      var resized = st.drag.kind === 'frame';
      st.drag = null;
      st.edge = null;
      $('mksStage').classList.remove('panning');
      $('mksStage').style.cursor = cursorFor(st.hover);
      unpinStage();
      /* 拖边时比例锁着，松手把画布放回可视区；拖图片尺寸不变，原地重绘一版 */
      if (resized) refitIfClipped();
      else repaintPad();
      syncInfo();
      return;
    }
    if (st.rect && st.rect.live) {
      var r = st.rect;
      st.rect = null;
      var x = Math.min(r.x, r.x + r.w), y = Math.min(r.y, r.y + r.h);
      var w = Math.abs(r.w), h = Math.abs(r.h);
      if (w >= 2 && h >= 2) {
        st.ops.push({ t: 'rect', x: x, y: y, w: w, h: h });
        applyOp({ t: 'rect', x: x, y: y, w: w, h: h });
      }
      repaintMask();
      syncInfo();
      return;
    }
    if (st.lasso) {
      var pts = st.lasso;
      st.lasso = null;
      if (pts.length > 2) {
        st.ops.push({ t: 'lasso', pts: pts });
        applyOp({ t: 'lasso', pts: pts });
      }
      repaintMask();
      syncInfo();
      return;
    }
    if (st.cur) {
      if (st.cur.pts.length) st.ops.push(st.cur);
      st.cur = null;
      st.last = null;
      repaintMask();
      syncInfo();
    }
  }

  /* ------------------------------ 动作分发 ------------------------------ */
  function doAction(act) {
    if (!st) return;
    if (act === 'pad-reset' || act === 'pad-symmetric' || act === 'pad-center') unpinStage();
    if (act === 'undo') undo();
    else if (act === 'fill') fillHoles();
    else if (act === 'invert') invertMask();
    else if (act === 'clear') clearMask();
    else if (act === 'import') $('mksFile').click();
    else if (act === 'save') saveMaskNode();
    else if (act === 'pad-reset') {
      st.pads = { left: 20, right: 20, top: 20, bottom: 20 };
      st.ratio = 'free';
      syncPadInputs();
      paintChips();
      layout();
    } else if (act === 'pad-symmetric') {
      /* 对称：取较大的一边，画布会变大（老「对称」语义，保留） */
      var lr = Math.max(st.pads.left, st.pads.right);
      var tb = Math.max(st.pads.top, st.pads.bottom);
      st.pads = { left: lr, right: lr, top: tb, bottom: tb };
      st.ratio = 'free';
      syncPadInputs();
      paintChips();
      layout();
    } else if (act === 'pad-center') {
      /* 居中：左右/上下和不变（画布大小不变），把图片放回正中。
         和本身超过「可裁量」上限（旧画布留着的非法组合）时，居中会变成
         「两侧都裁 85%」，所以同样过一遍成对约束。 */
      var sx = st.pads.left + st.pads.right, sy = st.pads.top + st.pads.bottom;
      var halfX = Math.floor(sx / 2), halfY = Math.floor(sy / 2);
      var cx = clampPadPair(halfX, sx - halfX);
      var cy = clampPadPair(halfY, sy - halfY);
      st.pads = { left: cx[0], right: cx[1], top: cy[0], bottom: cy[1] };
      st.ratio = 'free';
      syncPadInputs();
      paintChips();
      layout();
    }
  }

  /* 把一张 PNG 当蒙版：有 alpha 用 alpha（不透明 = 保留），否则用亮度 */
  function onMaskFile() {
    var input = $('mksFile');
    var file = input.files && input.files[0];
    input.value = '';
    if (!file || !st) return;
    var url = URL.createObjectURL(file);
    mt().loadImage(url).then(function (img) {
      URL.revokeObjectURL(url);
      var c = document.createElement('canvas');
      c.width = st.w;
      c.height = st.h;
      var x = c.getContext('2d');
      x.drawImage(img, 0, 0, st.w, st.h);
      var data = x.getImageData(0, 0, st.w, st.h);
      var d = data.data;
      var hasAlpha = false;
      for (var i = 3; i < d.length; i += 4) {
        if (d[i] < 250) { hasAlpha = true; break; }
      }
      var out = x.createImageData(st.w, st.h);
      for (var j = 0; j < d.length; j += 4) {
        var sel = hasAlpha
          ? d[j + 3] > 127
          : (d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114) > 127;
        out.data[j] = 255; out.data[j + 1] = 255; out.data[j + 2] = 255;
        out.data[j + 3] = sel ? 255 : 0;
      }
      st.mctx.putImageData(out, 0, 0);
      st.ops = [{ t: 'raw', data: st.mctx.getImageData(0, 0, st.w, st.h) }];
      repaintMask();
      syncInfo();
      toast(hasAlpha ? '已按透明通道导入蒙版' : '已按亮色区域导入蒙版');
    }).catch(function () {
      URL.revokeObjectURL(url);
      toast('这张图读不出来', true);
    });
  }

  /* ------------------------------ 提交任务 ------------------------------ */
  function seedValue() {
    var raw = $('mksSeed').value.trim();
    if (!raw || Number(raw) < 0) return rnd(2147483000);
    return Math.floor(Number(raw));
  }

  function setStatus(text, kind) {
    var el = $('mksStatus');
    if (!el) return;
    el.className = 'mks-status' + (kind ? ' ' + kind : '');
    el.innerHTML = text || '';
  }

  function setBusy(on) {
    if (!st) return;
    st.busy = !!on;
    $('mksRun').disabled = !!on;
    $('mksRun').textContent = on ? '生成中…' : MODES[st.mode].action;
  }

  function fail(err) {
    setBusy(false);
    var msg = err && err.message ? err.message : String(err || '任务失败');
    setStatus('失败：' + msg, 'bad');
    toast('生成失败：' + msg, true);
  }

  /* 提交前问一次「这个模式现在绑的是哪个应用」：应用被删 / 被隐藏 / 用户没绑，
     都在这里说清楚，别让人涂半天再吃一个 400。绑定取不到也不拦（服务端照样会报）。
     返回 null 表示「别提交」。 */
  function resolveModeApp(mode) {
    var links = window.__toolLinks;
    if (!links || typeof links.load !== 'function') {
      toast('工具配置还没加载，刷新后再试', true);
      return Promise.resolve(null);
    }
    return links.load().then(function () {
      var binding = links.get(mode.slot);
      if (!binding) { toast('工具配置里没有「' + mode.label + '」这条入口，刷新后再试', true); return null; }
      if (!binding.bound) {
        toast('「' + mode.label + '」还没关联应用：去「设置 → 画布工具」选一个', true);
        return null;
      }
      if (binding.missing) {
        toast('「' + mode.label + '」关联的应用已经不在了：去「设置 → 画布工具」重选', true);
        return null;
      }
      if (!binding.ref_slot) {
        toast('「' + (binding.app.label || binding.app.id) + '」没有声明图片输入槽，换一个应用', true);
        return null;
      }
      return binding;
    }).catch(function () {
      toast('读不到工具配置，刷新后再试', true);
      return null;
    });
  }

  function run() {
    if (!st || st.busy) return;
    var mode = MODES[st.mode];
    if (!window.__mt || !window.__mt.uploadBlob) { toast('媒体工具还没加载，刷新后再试', true); return; }
    var prompt = $('mksPrompt').value.trim();
    if (!prompt) { toast('先写一句要做什么（提示词不能空）', true); return; }
    resolveModeApp(mode).then(function (binding) {
      if (!st || !binding) return;
      var modelId = binding.app.id;
      ensureModels().then(function (ids) {
        if (!st) return;
        if (ids && !ids[modelId]) {
          toast('没找到「' + mode.label + '」关联的应用（' + modelId + '），先去应用库确认它已接入', true);
          return;
        }
        proceed(mode, prompt, binding);
      });
    });
  }

  /* 图片节点的「放大 / 高清修复」快捷入口（旧入口，保留给外部脚本）：
     现在画布右键直接走 __toolLinks.run('image.upscale', …)，档位与应用都来自
     「设置 → 画布工具」。这里不再写死任何应用 id，只做转发，免得两套放大通道
     各跑各的（2026-11-29 用户：「用户可以换为自己的」）。 */
  function upscaleViaLink(nodeId, opts) {
    var links = window.__toolLinks;
    if (!links || typeof links.run !== 'function') {
      toast('工具配置还没加载，刷新后再试', true);
      return Promise.resolve(null);
    }
    return links.run('image.upscale', nodeId, opts || {}).catch(function (err) {
      toast((err && err.message) || '放大提交失败', true);
      return null;
    });
  }

  function ensureModels() {
    if (modelPromise) return modelPromise;
    modelPromise = fetch('/api/gen/models').then(function (r) { return r.json(); })
      .then(function (data) {
        var map = {};
        (data && data.models || []).forEach(function (m) { if (m && m.id) map[m.id] = m; });
        return map;
      })
      .catch(function () { modelPromise = null; return null; });   // 拉不到就别拦
    return modelPromise;
  }

  function proceed(mode, prompt, binding) {
    if (!st.img) { toast('底图还在加载，稍等一下再点', true); return; }
    var params = {
      seed: seedValue(),
      c_max_size: st.maxSide
    };
    /* 提交成功就关弹窗（2026-12-12 用户：「点生成直接新扩一个节点，当前页面关闭即可」）：
       宿主节点、渠道、输出像素这三样必须在关之前抓住 —— 占位卡的落点、卡框尺寸全靠它们。 */
    var host = st.node;
    var channelId = st.channelId || '';
    var outPx = mode.kind === 'pad' ? padTotal() : { w: st.w, h: st.h };

    if (mode.kind === 'mask') {
      if (!maskHasInk()) { toast('先在图上涂出要处理的区域', true); return; }
      setBusy(true);
      setStatus('<i class="mks-spin"></i>正在上传蒙版…', 'run');
      exportComposite()
        .then(function (blob) { return window.__mt.uploadBlob(blob, 'mask-' + Date.now() + '.png'); })
        .then(function (file) { submit(mode, params, file.url, prompt, host, channelId, binding, outPx); })
        .catch(fail);
    } else {
      /* 画板上是 0.1% 精度（拖起来才跟手），提交口径仍是整数百分比 */
      var pads = {
        left: Math.round(st.pads.left), right: Math.round(st.pads.right),
        top: Math.round(st.pads.top), bottom: Math.round(st.pads.bottom)
      };
      var sum = pads.left + pads.right + pads.top + pads.bottom;
      if (!sum) { toast('至少给一边留出扩图空间（负值是向内裁）', true); return; }
      /* 图被裁到只剩一角时别再花钱：模型看到的主体不够，会自己编一张
         （12-12 实测：左 189 / 右 -90 → 输出整张换场景，沙发和人都没了） */
      var vis = padVisible(pads);
      if (vis.x * 100 < MIN_VISIBLE - 0.01 || vis.y * 100 < MIN_VISIBLE - 0.01) {
        toast('图片只剩 ' + Math.round(vis.x * 100) + '% × ' + Math.round(vis.y * 100) +
          '% 在画布内，主体不够模型会自己编。先把它拖回画布，或点「居中」再扩', true);
        return;
      }
      params.c_pad_left = pads.left;
      params.c_pad_right = pads.right;
      params.c_pad_top = pads.top;
      params.c_pad_bottom = pads.bottom;
      setBusy(true);
      setStatus('<i class="mks-spin"></i>正在准备底图…', 'run');
      ensureAssetUrl(st.url)
        .then(function (assetUrl) { submit(mode, params, assetUrl, prompt, host, channelId, binding, outPx); })
        .catch(fail);
    }
  }

  function submit(mode, params, imageUrl, prompt, hostNode, channelId, binding, outPx) {
    /* 这一次点击属于哪个弹窗实例：POST 往返期间用户可能已经关掉它、又打开另一张图的
       画板。收尾只允许关「自己那一份」，别把人家刚打开的面板一起关掉。 */
    var mine = st;
    /* 先落占位卡再提交（12-12 用户：「执行元素移除、局部重绘、扩图的时候，
       原图的节点也跟着执行中显示」）—— 旧实现把 snapshot.node_id 指向宿主节点，
       __cgp 按它画进度，原图就跟着转圈；占位卡反而只能停在「排队中」的假计时上。
       现在任务一提交就挂在占位卡上：真实排队位/采样百分比长在产物卡，
       原图从头到尾不动。占位卡建不出来（画布没准备好）才退回宿主，至少进度有地方落。 */
    var holder = spawnPending(mode, '', hostNode, outPx);
    setStatus('<i class="mks-spin"></i>排队中…', 'run');
    var body = {
      model_id: (binding && binding.app && binding.app.id) || '',
      prompt: prompt,
      params: params,
      /* 槽名跟着绑定走：用户换了自己的工作流，底图该落哪个槽由它的契约决定 */
      refs: { images: [{ slot: (binding && binding.ref_slot) || '', url: imageUrl }] },
      /* 空串 = 跟随全局默认（后端 app_exec.resolve_run 同一口径） */
      channel_id: channelId || '',
      snapshot: {
        node_id: (holder && holder.id) || (hostNode && hostNode.id) || '',
        canvas_id: canvasId(),
        label: mode.label, seed: params.seed
      }
    };
    var label = pendingLabel(mode);
    var detail = {
      modelId: body.model_id,
      label: label,
      workflow: (binding && binding.app && binding.app.workflow) || '',
      params: params,
      refs: imageUrl ? String(imageUrl).split('/').pop() : '',
      taskId: ''
    };
    /* 失败卡「重试」按这份说明原样再提交（同一张占位卡继续用） */
    var retrySpec = { url: '/api/gen/tasks', body: body, kind: 'image',
                      label: label, detail: detail };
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
        if (!res.ok) throw new Error(data && data.detail ? data.detail : 'HTTP ' + res.status);
        return data;
      });
    }).then(function (task) {
      if (!task || !task.task_id) throw new Error('提交没有返回任务号');
      detail.taskId = task.task_id;
      /* 交互口径（12-12 用户）：「点生成直接新扩一个节点，当前页面关闭即可」。
         占位卡已经先摆好了，这里把任务号补上、弹窗立刻关 —— 进度长在卡上（__cgp），
         产物回来由 __mt.trackPending 填进同一张卡，失败则留在卡上标红；刷新后 resumePending
         接着轮询。弹窗不再留着干等，用户可以直接接着排下一张。 */
      if (holder) {
        holder.pending = { label: label, taskId: task.task_id, t0: Date.now(),
                           kind: 'image', detail: detail, retry: retrySpec };
        var hh = h3();
        if (hh && hh.scheduleSave) { try { hh.scheduleSave(); } catch (e) { } }
        mt().trackPending(holder, task.task_id, label, 'image', retrySpec);
      } else {
        spawnPending(mode, task.task_id, hostNode, outPx);
      }
      if (st === mine) { setBusy(false); close(); }
      return null;
    }).catch(function (err) {
      /* 提交没成：占位卡留在画布上标红（AGENTS 18.7），不静默撤卡 ——
         撤掉等于把「刚点的那次怎么了」从画面上抹掉 */
      if (holder) {
        var m = mt();
        if (m && m.markFailed) {
          try {
            m.markFailed(holder, label, err && err.message || err, detail, retrySpec);
          } catch (e) { }
        }
      }
      fail(err);
    });
  }

  /* 占位卡的名字：spawnPending 与提交收尾共用一份（卡名就是「这次在做什么」） */
  function pendingLabel(mode) {
    return mode.resultLabel ||
      (mode.kind === 'pad' ? mode.verb : mode.label + ' · 选区');
  }

  /* 先占坑：点生成的那一下新建节点（原节点不动），卡框按「提交出去的输出尺寸」预摆，
     产物落地时同一比例 ⇒ 卡片不会跳一下。建不出节点不抛：任务已经在跑了，
     顶多是画布上暂时看不见进度（任务列表里还在）。
     taskId 传空串 = 占位先落、任务还没提交（submit 现在的顺序）；拿到任务号后
     由 submit 把 taskId 补进 holder.pending 并接上 trackPending。 */
  function spawnPending(mode, taskId, hostNode, px) {
    var m = mt();
    if (!m || !m.derive || !m.trackPending) return null;
    var label = pendingLabel(mode);
    var ph = m.derive(hostNode, { url: '', kind: 'image' }, label, px, { pending: true });
    if (!ph) return null;
    /* taskId 与 kind 一起写进节点：刷新后 resumePending 靠 kind 决定从 result.images 取产物 */
    ph.pending = { label: label, taskId: taskId, t0: Date.now(), kind: 'image' };
    if (h3() && h3().scheduleSave) { try { h3().scheduleSave(); } catch (e) { } }
    /* 任务号有了才接跟踪：占位先落时（taskId 空）由 submit 拿到任务号后再接，
       空号接上去只会让 waitTask 对着空串轮询 */
    if (taskId) m.trackPending(ph, taskId, label, 'image');
    return ph;
  }

  /* 蒙版存成节点：白 = 选区，黑 = 保留；给需要独立蒙版图的链路用 */
  function saveMaskNode() {
    if (!st || !st.mask) return;
    if (!maskHasInk()) { toast('选区是空的，先涂两笔', true); return; }
    var host = st.node;                 // 存盘期间可能被关掉，先把宿主抓住
    setStatus('正在保存蒙版…', 'run');
    exportMaskImage()
      .then(function (blob) { return mt().uploadBlob(blob, 'mks-mask-' + Date.now() + '.png'); })
      .then(function (file) {
        return mt().loadImage(file.url).then(function (img) {
          var node = mt().derive(host, { url: file.url, kind: 'image' }, '蒙版 · 选区',
            { w: img.naturalWidth, h: img.naturalHeight });
          setStatus('');
          if (node) toast('蒙版已存成节点');
        });
      })
      .catch(function (err) {
        setStatus('保存失败：' + (err && err.message ? err.message : err), 'bad');
      });
  }

  /* ------------------------------- 键盘 ------------------------------- */
  function onKey(e) {
    if (!modal || modal.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    var tag = (e.target && e.target.tagName) || '';
    var typing = tag === 'INPUT' || tag === 'TEXTAREA';
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); return; }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault(); undo(); return;
    }
    if (typing) return;
    /* 扩图画板：方向键微调图片位置（Shift = 5%），比拖准 */
    if (MODES[st.mode].kind === 'pad' && String(e.key).indexOf('Arrow') === 0) {
      var step = e.shiftKey ? 5 : 1;
      var ax = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
      var ay = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
      if (ax || ay) {
        e.preventDefault();
        var gg = st.g;
        shiftImage(ax * st.w * gg.scale / 100, ay * st.h * gg.scale / 100);
      }
      return;
    }
    var k = e.key.toLowerCase();
    if (k === 'b') setTool('brush');
    else if (k === 'e') setTool('erase');
    else if (k === 'r') setTool('rect');
    else if (k === 'l') setTool('lasso');
    else if (k === '[' || k === ']') {
      st.size = clamp(st.size + (k === '[' ? -6 : 6), 6, 240);
      $('mksSize').value = st.size;
      $('mksSizeVal').textContent = st.size + 'px';
    }
  }

  function boot() {
    if (window.__maskstudio) return;
    injectCss();
    window.__maskstudio = {
      version: VERSION,
      open: open,
      close: close,
      modes: Object.keys(MODES),
      padShift: padShift,
      padHit: padHit,
      padDragPct: padDragPct,
      cursorFor: cursorFor,
      clampPadPair: clampPadPair,
      padVisible: padVisible,
      suggestMaxSide: suggestMaxSide,
      fillAlphaHoles: fillAlphaHoles,
      fillHoles: fillHoles,
      channelOptions: channelOptions,
      upscale: upscaleViaLink
    };
  }

  /* 画布补丁层的惯例：canvas-*.css 由各自脚本运行时注入，h3.html 只留基线那两张 */
  function injectCss() {
    if (document.querySelector('link[data-mks-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    /* 版本戳走服务端注入的那份（R16）：没有它，改完样式用户刷新还是旧 CSS */
    link.href = '/static/css/canvas-mask-studio.css?v=' + (window.__ASSET_V__ || '');
    link.setAttribute('data-mks-css', '1');
    document.head.appendChild(link);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
