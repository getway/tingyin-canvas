/* hardcode-audit: ui-form —— 尺寸/质量按钮是界面形态；审计跳过，新增模型/模板清单不在此列 */
/* canvas-media-tools.js —— 本地媒体工具入口：图片裁剪 / 旋转 / 翻转，视频截帧
 *
 * 2026-11-12：用户口径「图片、视频的节点以及图片裁剪、视频截帧等手段，重新写」。
 * 这里只做「入口 + 公共动作」，两个工坊各自成文件：
 *   · canvas-image-crop.js  —— 裁剪（浏览器 canvas 烘焙，比例/自由，8 个把手）
 *   · canvas-frame-studio.js —— 视频截帧（时间轴选帧，浏览器抓帧 + 后端 ffmpeg 兜底）
 *
 * 约束：
 *   R3  不改 h3-canvas.js / h3-canvas.css：工具入口挂在补丁层 dock 与图片右键菜单上；
 *   R2  产物一律「新派生节点 + 连线」，原节点与版本池一个字节都不动；
 *   R8  图片走 canvas → Blob → /api/upload，视频只把时间点交给 /api/media/frame。
 */
(function () {
  'use strict';

  var CSS_HREF = '/static/css/canvas-media-tools.css?v=' + (window.__ASSET_V__ || '');
  var menu = null;

  function h3() { return window.__h3 || null; }
  function ab() { return window.__ab || null; }
  function state() { var h = h3(); return (h && h.state) || null; }
  /* snapshot 带画布号：插帧任务也进统一账本，按 canvas_id 查（刷新回写/任务中心过滤）。
     基线没把 CANVAS_ID 出到 __h3，补丁层自己解析（同 canvas-task-recover.js）。 */
  function canvasId() {
    try {
      var q = new URLSearchParams(location.search).get('id');
      if (q) return q;
      var m = location.pathname.match(/^\/h3\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function nodeOf(ref) {
    if (!ref) return null;
    if (typeof ref === 'string') {
      var s = state();
      return s ? (s.nodes || []).find(function (x) { return x.id === ref; }) || null : null;
    }
    return ref;
  }

  /* 入参既可以是节点对象，也可以是节点 id 字符串：调用方有两类 —— 本文件内部
     一律先 nodeOf(ref) 再传对象；批量放大（canvas-groups.js）与超分面板
     （canvas-upscale-dialog.js）直接传 id。原先只认对象，传 id 时 nodeFinalUrl
     不报错、静默返回空串，于是「批量放大」入口整条不出现、超分面板的尺寸预览 /
     自定义倍数 / 4K 提醒整块失效（2026-12-20 修）。解析统一走 nodeOf，别在
     调用方各写一份。 */
  function finalUrl(ref) {
    var b = ab();
    var n = nodeOf(ref);
    if (n && b && b.nodeFinalUrl) return b.nodeFinalUrl(n) || '';
    return '';
  }

  function kindOf(n) {
    if (!n) return '';
    if (n.type === 'minimax') return 'video';
    if (n.type === 'image' || n.type === 'output') return 'image';
    return '';
  }

  /* ------------------------------- toast ------------------------------- */
  var toastEl = null, toastTimer = 0;
  function toast(msg, bad) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'mt-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.toggle('bad', !!bad);
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, bad ? 3800 : 2200);
  }

  function injectCss() {
    if (document.querySelector('link[data-mt-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-mt-css', '1');
    document.head.appendChild(link);
  }

  /* --------------------------- 上传 / 派生节点 --------------------------- */
  function jsonFetch(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data && data.detail ? data.detail : 'HTTP ' + res.status);
        return data;
      });
    });
  }

  function uploadBlob(blob, filename) {
    var fd = new FormData();
    fd.append('files', blob, filename || ('image-' + Date.now() + '.png'));
    return fetch('/api/upload', { method: 'POST', body: fd }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data && data.detail ? data.detail : 'HTTP ' + res.status);
        var file = (data.files || [])[0];
        if (!file || !file.url) throw new Error('上传没有返回地址');
        return file;
      });
    });
  }

  /* 派生落点（2026-11-12 用户口径「从一个图片派生的排列要重新优化」）：
     旧实现按 332×244 默认卡占位，再把左上角目标硬加 +166/+122 当「中心」返回，
     竖版大图与旋转横版会整体往右下漂；链式派生（裁剪→旋转→翻转）一列参差、
     互相压线，只有最上面一张看得清。
     现在：以「图片祖先链的根」为锚，同根派生排在根右侧同一列——左缘对齐、
     卡高统一、自上而下顺延；占位尺寸按真实图片比例算，并在创建后写回
     cardW/cardH/w/h，渲染尺寸与占位一致，不再跳。
     at 是「节点中心」，addAssetNode 会按 332×244 减一半落左上角，
     所以返回前必须按真实整框尺寸换算中心（derive() 里再校正一次 x/y）。 */
  var SPOT_GAP = 24;
  var SPOT_TRIES = 60;
  var DERIVE_GAP_X = 72;     /* 派生列与根右缘的距离 */
  /* 派生卡的尺寸不再自己拍：一律读 canvas-media-fit.js 的尺寸规范（window.__nodeSpec），
     否则同一张画布上「拖出来的派生卡」和「普通素材卡」又会长得不一样。 */

  /* 卡片整框（宽 × 整框高）：绘制只认 cardW/cardH，竖版卡是 249×356 / 187×356，
     而 n.w/n.h 常停在 332×220（排版模板写的）。占位与避让读 n.h 就会把新卡压在
     竖版邻居上 —— 尺寸口径只有一份：media-fit 的 __mf.cardBox。 */
  function boxOf(n) {
    var mf = window.__mf;
    if (mf && mf.cardBox) return mf.cardBox(n);
    return { w: Number(n.w) || 332, h: Number(n.h) || 244 };
  }

  function spotTaken(others, x, y, w, h) {
    return others.some(function (n) {
      var nx = Number(n.x || 0), ny = Number(n.y || 0);
      var b = boxOf(n), nw = b.w, nh = b.h;
      return x < nx + nw + SPOT_GAP && nx < x + w + SPOT_GAP &&
        y < ny + nh + SPOT_GAP && ny < y + h + SPOT_GAP;
    });
  }

  /* 直接上游里的图片类节点；没有就说明宿主自己是一段内容链的根 */
  function upstreamImage(s, id) {
    var nodes = s.nodes || [];
    var hit = (s.connections || []).filter(function (c) { return c.to === id; })
      .map(function (c) {
        return nodes.find(function (n) { return n.id === c.from; }) || null;
      })
      .find(function (n) { return n && (n.type === 'image' || n.type === 'output'); });
    return hit || null;
  }

  /* 沿图片→图片连线向上找根（防环、限深 12），找不到上游就停在宿主 */
  function deriveRoot(s, live) {
    var cur = live, seen = {};
    for (var i = 0; cur && i < 12; i++) {
      if (seen[cur.id]) break;
      seen[cur.id] = 1;
      var up = upstreamImage(s, cur.id);
      if (!up) break;
      cur = up;
    }
    return cur || live;
  }

  /* 按图片像素比例换算卡片尺寸：列内等高，宽度随横竖版走，限幅防极端比例 */
  function cardSizeFor(pxW, pxH) {
    var spec = window.__nodeSpec;
    if (!spec) return { w: 332, h: 187 };          /* 规范层还没起来：给同宽的横版档 */
    var pw = Number(pxW) || 0, ph = Number(pxH) || 0;
    var ar = (pw > 0 && ph > 0) ? pw / ph : 0;      /* 不知道原图比例就按空占位档 */
    var box = spec.box(ar);
    return { w: box.w, h: box.h };
  }

  /* 2026-11-15：旧避让只会一路向下推，遇到模板排好的整列节点（x 相交）时把新
     派生卡顶到画布最底下（d95feb08 实测裁剪节点 y=1886）。本列向下试若干格仍挤，
     就右移一列再从头试，不再无限下沉。

     `anchor`：贴在谁右边。不传就是整条链的根（derive 的默认口径）；整理派生时
     传「直接上游」，深度 2 的节点才会贴在父节点旁边而不是顶到链尾。
     `pending`：这一轮还要摆、但还没落到新位置的节点 id 集合。它们此刻的坐标是
     旧值，既不该当成「同列兄弟」累加下缘，也不该参与避让——否则整理一条链时
     第一张会被后面的兄弟顶下去，越排越远。 */
  var DERIVE_COLS = 3;          /* 派生列最多往右试几列 */
  var SPOT_WINDOW_ROWS = 4;     /* 允许的竖直漂移：源图行上下各 4 格 */

  function deriveSpot(s, live, w, h, anchor, pending) {
    var skip = function (n) { return !!(pending && pending[n.id]); };
    var root = anchor || deriveRoot(s, live) || live;
    var rx = Number(root.x || 0), ry = Number(root.y || 0);
    var colX = Math.round(rx + Number(root.w || 332) + DERIVE_GAP_X);
    var others = (s.nodes || []).filter(function (n) {
      return n.id !== live.id && !skip(n);
    });
    /* 2026-12-12（用户：「图片节点 15 怎么和原图离这么远，其他图片也都类似」）：
       旧实现「撞了就取撞车卡的下缘」，在繁忙画布上会连锁跳远——目标列被一张
       无关的横版卡压住 127px，就落到它下缘，那张下面又是一张竖卡……实测同一
       张源图的派生结果落到 1082/1462/1842/2222/2602，最远 2602px，用户得滚
       半屏才找得到刚点出来的那张。
       现在把落点锁在**源图这一排**附近：候选只有「源图行」+「本列挡路卡的下缘
       （且落在上下 4 格窗口内）」，按离源图行由近到远试；这一列排不下就右移
       一列重来，最多 3 列；三列都满才退回旧的一路向下兜底（宁可远，也不叠）。 */
    var pitch = h + SPOT_GAP;
    var lo = ry - pitch * SPOT_WINDOW_ROWS;
    var hi = ry + pitch * SPOT_WINDOW_ROWS;
    for (var col = 0; col < DERIVE_COLS; col++) {
      var cx = Math.round(colX + col * (w + DERIVE_GAP_X));
      var cand = [ry];
      others.forEach(function (n) {
        var b = boxOf(n), ny = Number(n.y || 0), nx = Number(n.x || 0);
        if (nx + b.w + SPOT_GAP <= cx || nx >= cx + w + SPOT_GAP) return;   /* 不在这一列 */
        var bottomY = Math.round(ny + b.h + SPOT_GAP);
        if (bottomY >= lo && bottomY <= hi) cand.push(bottomY);
      });
      cand.sort(function (a, c) {
        return Math.abs(a - ry) - Math.abs(c - ry) || a - c;
      });
      for (var i = 0; i < cand.length; i++) {
        if (!spotTaken(others, cx, cand[i], w, h)) {
          return { x: Math.round(cx + w / 2), y: Math.round(cand[i] + h / 2) };
        }
      }
    }
    /* 兜底：三列都塞满（一行派生十几张），退回「一路贴着挡路卡下缘往下」，
       保证一定给出落点，宁可排远也不压卡。 */
    var bx = Math.round(colX), by = ry;
    for (var g2 = 0; g2 < SPOT_TRIES; g2++) {
      if (!spotTaken(others, bx, by, w, h)) break;
      var floorY = by + SPOT_GAP;
      others.forEach(function (n) {
        if (!spotTaken([n], bx, by, w, h)) return;
        floorY = Math.max(floorY, Math.round(Number(n.y || 0) + boxOf(n).h + SPOT_GAP));
      });
      by = floorY;
    }
    return { x: Math.round(bx + w / 2), y: Math.round(by + h / 2) };
  }

  /* 一张图派生出的全部图片节点（沿连线向下收集，含链式；防环） */
  function descendantsOf(s, root) {
    var kids = {};
    (s.connections || []).forEach(function (c) {
      (kids[c.from] = kids[c.from] || []).push(c.to);
    });
    var out = [], seen = {}, stack = [root.id];
    var nodes = s.nodes || [];
    while (stack.length) {
      var id = stack.pop();
      (kids[id] || []).forEach(function (kid) {
        if (seen[kid]) return;
        seen[kid] = 1;
        var n = nodes.find(function (x) { return x.id === kid; });
        if (n && (n.type === 'image' || n.type === 'output')) {
          out.push(n);
          stack.push(kid);
        }
      });
    }
    return out;
  }

  /* 整理派生（2026-12-10 用户口径「每张派生卡贴自己的直接上游」）。
     旧实现把一根下的全部后代不分深度排成一列：直连根的「AI 超分」被排到
     「高清修复」下面，离它真正的上游隔了半屏（0559926d 实测 y 差 506）。
     现在逐张落位，锚点是**直接上游**——父先子后遍历，深度 2 的节点自然贴在
     它父节点右边，不会顶到链尾；被用户拖走的兄弟不占位、不参与累加，
     「拖走的不算同列」这条判据与 deriveSpot 共用一份实现。
     用户手动拖过的卡片尺寸（cardW / cardH）保留。
     入口在顶栏「排版模板」面板（canvas-layout-tidy.js 注入），不放图片菜单。 */
  function layoutDerivedTree(s, root, rows) {
    if (!rows || !rows.length) return [];
    var byId = {};
    (s.nodes || []).forEach(function (n) { byId[n.id] = n; });
    /* 分组口径只有一份：upstreamImage 认「第一条图片/输出上游」。
       派生节点没有图片上游时挂到 root 组，仍然有地方落。 */
    var kids = {};
    rows.forEach(function (r) {
      var up = upstreamImage(s, r.id);
      var p = (up && up.id) || root.id;
      (kids[p] = kids[p] || []).push(r);
    });
    var touched = [], queue = [root.id], guard = 0;
    /* 待摆集合：每摆完一张就移出。留在里面的节点坐标还是旧值，
       既不算同列兄弟也不参与避让（见 deriveSpot 的 pending 说明）。 */
    var pending = {};
    rows.forEach(function (r) { pending[r.id] = 1; });
    while (queue.length && guard < 400) {
      guard += 1;
      var pid = queue.shift();
      var group = kids[pid];
      if (!group) continue;
      var parent = byId[pid] || root;
      /* 组内按原来的上下顺序摆，谁在上谁先占第一格 */
      group.sort(function (a, c) {
        return (Number(a.y) || 0) - (Number(c.y) || 0) ||
          String(a.id).localeCompare(String(c.id));
      });
      group.forEach(function (r) {
        var b = boxOf(r);
        var w = Math.max(160, Math.min(900, Math.round(b.w)));
        var h = Math.max(124, Math.min(924, Math.round(b.h)));
        var ch = h - 24;
        delete pending[r.id];
        var at = deriveSpot(s, r, w, h, parent, pending);
        r.x = Math.round(at.x - w / 2);
        r.y = Math.round(at.y - h / 2);
        r.w = w; r.h = h;
        r.cardW = w; r.cardH = ch;
        if (touched.indexOf(r) < 0) touched.push(r);
        queue.push(r.id);
      });
    }
    return touched;
  }

  function renderTouched(s, touched) {
    var b = ab();
    if (!b) return;
    touched.forEach(function (n) {
      try { b.renderNodeLocal(n.id); } catch (e) { }
    });
    if (window.__h3 && window.__h3.renderWires) {
      try { window.__h3.renderWires(); } catch (e) { }
    }
    try { window.__h3.scheduleSave && window.__h3.scheduleSave(); } catch (e) { }
  }

  function tidyDerived(ref, opts) {
    var quiet = !!(opts && opts.silent);
    var s = state(), n = nodeOf(ref);
    if (!s || !n) { if (!quiet) toast('画布还没准备好，稍后再试', true); return null; }
    /* 2026-12-10：生成后**只摆这一张**，锚点是它的直接上游，其它兄弟一并不动。
       旧口径是整链重排，deriveSpot 刚算好的落点会被覆盖，直连上游的卡被排到
       链尾（0559926d 实测「AI 超分」比参考图低 506px）。整链整理仍走
       tidyAllDerived（排版模板面板手动触发），两条路都得用户点头才搬别人的卡。 */
    var anchor = upstreamImage(s, n.id);
    if (!anchor) { if (!quiet) toast('这张图没有上游，没地方贴'); return null; }
    var touched = layoutDerivedTree(s, anchor, [n]);
    if (!touched.length) { if (!quiet) toast('这张图还没有派生节点'); return null; }
    renderTouched(s, touched);
    if (!quiet) toast('已归位到上游右侧');
    return touched;
  }

  /* 全画布自动整理：排版模板面板的「整理派生排列」。找出每条派生链的根
     （无上游图片的图片节点），逐根把它的派生按「各自直接上游」分组落位；
     先落位的列会被后处理的列自动避让，源图与无关节点一律不动。 */
  function tidyAllDerived(opts) {
    var quiet = !!(opts && opts.silent);
    var s = state();
    if (!s) { if (!quiet) toast('画布还没准备好，稍后再试', true); return null; }
    var roots = (s.nodes || []).filter(function (n) {
      return (n.type === 'image' || n.type === 'output') && !upstreamImage(s, n.id);
    });
    var touched = [];
    roots.forEach(function (root) {
      touched = touched.concat(
        layoutDerivedTree(s, root, descendantsOf(s, root)));
    });
    if (!touched.length) { if (!quiet) toast('没有需要整理的派生节点'); return null; }
    renderTouched(s, touched);
    if (!quiet) toast('已整理 ' + touched.length + ' 个派生节点');
    return touched;
  }

  /* 新节点：按真实图片比例算卡片尺寸（同根派生等高、左缘对齐根右侧一列），
     布局尺寸写回节点，渲染不再跳；连线走 __ab.commit（它负责局部重画 + 存盘）

     `opts.pending`：占位节点。file.url 可以是空的，卡片先显示「待生成视频」，
     真正的进度由 canvas-gen-preview.js 那层盖上去（__cgp.watch）。插帧这种要等
     GPU 的操作必须这样：先让节点出现在画布上，用户才看得到「它在跑」。 */
  /* 卡头标题的字数上限：基线 `nodeTitle()` 只认 `n.title` 的前 24 个字，`name` 超过
     24 就退化成「图片节点 7」—— 超分卡上只剩一个序号，看不出放大了几倍、用了什么
     技术（2026-12-13 用户截图里那张 4096 的卡就是这样）。派生时把长名字顺手收进
     `title`（截断后去掉尾巴上的分隔符，卡片自己还有省略号）。 */
  var TITLE_MAX = 24;
  function shortLabel(label) {
    var t = String(label || '').trim();
    if (t.length <= TITLE_MAX) return '';
    var cut = t.slice(0, TITLE_MAX);
    /* 截断不能停在半个括号里：「放大 · 视频超分 · RelayVSR 2x（均衡档）」切到第 24 字
       正好落在左括号上，末尾悬一个「（」像排版坏了（2026-12-20 用户截图）。截断处
       若落在未闭合的括号组内，整组退回括号前，保留前面完整的描述。 */
    var open = Math.max(cut.lastIndexOf('（'), cut.lastIndexOf('('));
    if (open >= 0) {
      var close = Math.max(cut.lastIndexOf('）'), cut.lastIndexOf(')'));
      if (close < open) cut = cut.slice(0, open);
    }
    return cut.replace(/[\s·\-–—:：,，/|、]+$/, '');
  }

  function derive(host, file, label, px, opts) {
    var b = ab(), h = h3(), s = state();
    var live = nodeOf(host);
    if (!b || !s || !live || !file) { toast('画布还没准备好，稍后再试', true); return null; }
    if (!file.url && !(opts && opts.pending)) { toast('画布还没准备好，稍后再试', true); return null; }
    var size = cardSizeFor(px && px.w, px && px.h);
    var frameH = size.h + 24;   /* 整框含标题栏（基线 n.h = cardH + 24） */
    /* 贴**直接上游**（host 就是产生这张卡的节点），不贴链根：
       否则从 A 派生的 B 会飞到链首参考图旁边，看着像掉队。 */
    var at = deriveSpot(s, live, size.w, frameH, live);
    var node = b.addAssetNode(s, {
      url: file.url || '', kind: file.kind || 'image', name: label
    }, at);
    if (node) {
      /* addAssetNode 按 332×244 的中心换算左上角；这里按真实整框尺寸校正占位 */
      node.cardW = size.w;
      node.cardH = size.h;
      node.w = size.w;
      node.h = frameH;
      node.x = Math.round(at.x - size.w / 2);
      node.y = Math.round(at.y - frameH / 2);
      if (node.images && node.images[0]) {
        node.images[0].name = label;
        node.images[0].ts = Date.now();
      }
      node.name = label;
      /* 占位标记：告诉刷新后的页面「这个节点还在跑」，resumePending 靠它续上轮询 */
      if (opts && opts.pending) {
        node.pending = { label: label, t0: Date.now() };
        /* 占位卡代表「一次生成正在跑」，不是「手动收录的素材」：addAssetNode 给的
           nodeKind='asset' 会挂上「素材」角标，把卡头标题挤成「扩图画板 · …」。 */
        node.nodeKind = 'gen';
      }
      /* 不吃提示词的工具产物（超分 / 放大这类纯图像处理）：节点上打一个标记，
         坞与完整面板都不给它提示词框（2026-12-13 用户：「通过超分的节点就不用提示词框了」）。
         标记随画布落盘，刷新后仍然成立。 */
      if (opts && opts.promptless) node.promptless = true;
      /* 长名字（「放大到 4K · VOSR2 + SeedVR2 · 极速高清修复」）顺手收进 title，
         否则卡头只剩「图片节点 N」—— 看不出这张是放大出来的哪一档、哪套技术。 */
      var shortTitle = shortLabel(label);
      if (shortTitle && !node.title) node.title = shortTitle;
    }
    b.commit(s, node, live.id);
    /* 2026-11-15 用户口径「裁剪的没有按照之前排版的模板来，搞到最底下了，
       需要遵循一样的规范」：裁剪 / 旋转 / 翻转 / 截帧 / 放大生成的新派生节点，
       一律按画布当前排版模板的同一套动作（模板 → 分类收紧 → 派生整理）归位；
       自由画布至少把本条派生链收拢成整齐一列。落点不再由 deriveSpot 定终局。 */
    if (node && window.__ltidy && window.__ltidy.placeDerived) {
      try { window.__ltidy.placeDerived(node.id); } catch (e) { }
    }
    if (node && h && h.focusNode) { try { h.focusNode(node.id); } catch (e) { } }
    toast(node && node.pending
      ? '已新建节点：' + label + '，等 GPU 出片'
      : '已生成新节点：' + label);
    return node;
  }

  /* ------------------------------ 图片处理 ------------------------------ */
  function loadImage(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('图片加载失败（路径失效或跨域）')); };
      img.src = url;
    });
  }

  function canvasToBlob(canvas) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (blob) resolve(blob);
        else reject(new Error('图片导出失败'));
      }, 'image/png');
    });
  }

  /* 旋转 / 翻转 /（可选）裁剪：一次性画到新 canvas，输出 PNG（不想为一次翻转引入服务端往返）。
     回传烘焙后的像素宽高，派生卡按它换算占位尺寸。
     ops.rect = { x, y, w, h }（原图像素坐标）时先裁后转：裁剪工坊与 agent 的
     media.crop 共用这一个烘焙入口，坐标换算只留一份。 */
  function bakeImage(url, ops) {
    ops = ops || {};
    return loadImage(url).then(function (img) {
      var iw = img.naturalWidth, ih = img.naturalHeight;
      var rect = ops.rect;
      var sx = 0, sy = 0, sw = iw, sh = ih;
      if (rect && Number(rect.w) > 0 && Number(rect.h) > 0) {
        /* 与 canvas-image-crop.cropRect 同口径：夹到原图内，宽高至少 1px */
        sx = Math.max(0, Math.min(Math.round(Number(rect.x) || 0), iw - 1));
        sy = Math.max(0, Math.min(Math.round(Number(rect.y) || 0), ih - 1));
        sw = Math.max(1, Math.min(Math.round(Number(rect.w)), iw - sx));
        sh = Math.max(1, Math.min(Math.round(Number(rect.h)), ih - sy));
      }
      var rot = ((Number(ops.rot) || 0) % 360 + 360) % 360;
      var swap = rot === 90 || rot === 270;
      var canvas = document.createElement('canvas');
      canvas.width = swap ? sh : sw;
      canvas.height = swap ? sw : sh;
      var ctx = canvas.getContext('2d');
      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate(rot * Math.PI / 180);
      var fx = ops.flipH ? -1 : 1, fy = ops.flipV ? -1 : 1;
      ctx.scale(fx, fy);
      ctx.drawImage(img, sx, sy, sw, sh, -sw / 2, -sh / 2, sw, sh);
      ctx.restore();
      return canvasToBlob(canvas).then(function (blob) {
        return { blob: blob, w: canvas.width, h: canvas.height };
      });
    });
  }

  var IMAGE_OPS = {
    'rot-l': { label: '向左旋转 90°', ops: { rot: -90 } },
    'rot-r': { label: '向右旋转 90°', ops: { rot: 90 } },
    'flip-h': { label: '水平翻转', ops: { flipH: true } },
    'flip-v': { label: '垂直翻转', ops: { flipV: true } }
  };

  function runImageOp(ref, op) {
    var n = nodeOf(ref);
    var spec = IMAGE_OPS[op];
    var url = finalUrl(n);
    if (!n || !spec) return Promise.resolve(null);
    if (!url) { toast('这个节点还没有图片', true); return Promise.resolve(null); }
    toast('正在处理图片…');
    /* 尺寸要跨 then 传下去：原来第二个 then 里直接读 `out`，那是上一个闭包的局部变量，
       运行时必抛 ReferenceError（被 catch 吞成「处理失败：out is not defined」），
       四个旋转/翻转动作在真实画布上一直是坏的 —— 探针桩掉了 __mt，才没暴露。 */
    var box = null;
    return bakeImage(url, spec.ops).then(function (out) {
      box = out;
      return uploadBlob(out.blob, 'edit-' + Date.now() + '.png');
    }).then(function (file) {
      return derive(n, file, spec.label, { w: box.w, h: box.h });
    }).catch(function (err) {
      toast('处理失败：' + (err && err.message ? err.message : err), true);
      return null;
    });
  }

  /* headless 裁剪（agent 通道）：rect 是原图像素坐标，烘焙与坐标换算都在
     bakeImage 一处；产物与菜单裁剪完全同形（新派生节点 + 连线，原图不动）。 */
  function runCropOp(ref, rect) {
    var n = nodeOf(ref);
    var url = finalUrl(n);
    if (!n || !url) { toast('这个节点还没有图片', true); return Promise.resolve(null); }
    if (!rect || !(Number(rect.w) > 0 && Number(rect.h) > 0)) {
      throw new Error('rect 必填，且 w / h 必须大于 0（原图像素坐标）');
    }
    toast('正在裁剪…');
    var box = null;
    return bakeImage(url, { rect: rect }).then(function (out) {
      box = out;
      return uploadBlob(out.blob, 'crop-' + Date.now() + '.png');
    }).then(function (file) {
      var label = '裁剪 ' + box.w + '×' + box.h;
      return derive(n, file, label, { w: box.w, h: box.h });
    }).catch(function (err) {
      toast('裁剪失败：' + (err && err.message ? err.message : err), true);
      return null;
    });
  }

  /* ------------------------------ 视频截帧 ------------------------------ */
  function frameOnServer(url, at, seconds) {
    return jsonFetch('/api/media/frame', { url: url, at: at, seconds: seconds || 0 });
  }

  /* 首帧 / 尾帧：交给后端 ffmpeg（浏览器 seek 到 duration 常常是黑帧） */
  function quickFrame(ref, at) {
    return runFrameOp(ref, at);
  }

  /* headless 截帧（agent / 菜单同一条通道）：at = first | last | time。
     time 时 seconds 必填（原片时间轴上的秒数）；产物一律新派生节点 + 连线。 */
  function runFrameOp(ref, at, seconds) {
    var n = nodeOf(ref);
    var url = finalUrl(n);
    var mode = (at === 'last' || at === 'time') ? at : 'first';
    if (!n || !url) { toast('这个节点还没有视频', true); return Promise.resolve(null); }
    if (mode === 'time' && !(Number(seconds) >= 0)) {
      throw new Error('at="time" 时必须给 seconds（原片时间轴上的秒数）');
    }
    toast(mode === 'last' ? '正在截取尾帧…' : '正在截取首帧…');
    return frameOnServer(url, mode, Number(seconds) || 0).then(function (file) {
      var label = mode === 'last' ? '尾帧' : mode === 'time'
        ? '截帧 ' + (Math.round(Number(seconds) * 100) / 100) + 's' : '首帧';
      return derive(n, file, label,
        file && file.w && file.h ? { w: file.w, h: file.h } : null);
    }).catch(function (err) {
      toast('截帧失败：' + (err && err.message ? err.message : err), true);
      return null;
    });
  }

  /* ------------------------------ 视频插帧（RIFE） ------------------------------
   * 帧率 ×2 / ×3：后端把三段固定图（LoadVideo → RIFE VFI → VideoCombine）提交进
   * ComfyUI，产物仍走统一任务通道。这里只负责「轮询 + 建派生节点」，原片一个字节
   * 都不动（R2），也不复制后端任何组装逻辑。
   */
  function waitTask(taskId, onProgress) {
    var tries = 0;
    return new Promise(function (resolve, reject) {
      function tick() {
        fetch('/api/gen/tasks/' + encodeURIComponent(taskId))
          .then(function (r) { return r.json().catch(function () { return {}; }); })
          .then(function (data) {
            var status = String((data && data.status) || '');
            if (status === 'succeeded') { resolve(data.result || {}); return; }
            if (status === 'failed' || status === 'cancelled') {
              reject(new Error(data.error || (status === 'cancelled' ? '插帧已取消' : '插帧失败')));
              return;
            }
            if (typeof onProgress === 'function') { try { onProgress(data); } catch (e) { } }
            if (++tries > 3600) { reject(new Error('插帧超时')); return; }
            setTimeout(tick, 1000);
          })
          .catch(function (err) {
            /* 服务抖一下不算失败（跟基线 waitTask 一个口径），连续太多次才放弃 */
            if (++tries > 3600) { reject(err); return; }
            setTimeout(tick, 1500);
          });
      }
      tick();
    });
  }

  /* 占位节点拿到源视频宽高后校正卡片尺寸（提交响应里带着，探不到就是 0） */
  function resizeDerived(n, w, h) {
    if (!n || !(Number(w) > 0 && Number(h) > 0)) return;
    var box = cardSizeFor(w, h);
    n.cardW = box.w;
    n.cardH = box.h;
    n.w = box.w;
    n.h = box.h + 24;
    var b = ab();
    if (b && b.renderNodeLocal) { try { b.renderNodeLocal(n.id); } catch (e) { } }
  }

  /* 产物落地：把占位节点换成真视频。不新建第二个节点——用户看到的就是他刚才
     点出来那个，进度和结果长在同一张卡上。 */
  /* 收尾填产物：kind 默认 video（插帧那条先占的坑），放大 / 超分这类传 'image'；
     px 是产物真实像素，给了就按它重算卡片尺寸 —— 占位卡用的是横版默认档，
     竖图直接填进去会两侧留黑。 */
  function commitDerived(n, url, label, kind, px) {
    var s = state(), b = ab(), h = h3();
    if (!s || !n) return;
    var k = kind === 'image' ? 'image' : 'video';
    n.images = n.images || [];
    if (!n.images[0]) n.images[0] = { kind: k, name: label };
    n.images[0].url = url;
    n.images[0].kind = k;
    n.images[0].name = label;
    n.images[0].ts = Date.now();
    if (px && Number(px.w) > 0 && Number(px.h) > 0) {
      var size = cardSizeFor(px.w, px.h);
      n.cardW = size.w;
      n.cardH = size.h;
      n.w = size.w;
      n.h = size.h + 24;
    }
    delete n.pending;
    var cgp = window.__cgp;
    if (cgp && cgp.done) { try { cgp.done(n.id); } catch (e) { } }
    if (b && b.refreshOne && k === 'video') { try { b.refreshOne(n.id); } catch (e) { } }
    /* refreshOne 只改已有 <video> 的 src；占位卡里没有播放器，走不到 patch 那条路 ——
       资产桥会退而把整张卡换成 minimalNodeHTML（只有卡头 + 裸 <video>，没有比例/分辨率
       角标、没有播放条），并标一个 _html='ab:minimal:<id>' 等「下一次」整页 render 再重建。
       那个 <video> 已经带 src，所以「没有 src 才整页重画」的老判据会漏掉它：产物落地后
       卡片一直停在极简形态，看上去像放大出来的卡「没有比例和分辨率」（2026-12-19 现场）。
       这里把 minimal 签名一并当需要重画的判据，完成后立刻回到基线完整卡。 */
    var el = document.getElementById('n_' + n.id);
    var minimal = !!(el && /^ab:minimal:/.test(String(el._html || '')));
    var v = el && el.querySelector('.h3-media video');
    if ((minimal || !v || !v.getAttribute('src')) && h && h.render) { try { h.render(); } catch (e) { } }
    if (h && h.scheduleSave) { try { h.scheduleSave(); } catch (e) { } }
    if (h && h.focusNode) { try { h.focusNode(n.id); } catch (e) { } }
    toast('已生成新节点：' + label);
  }

  /* 失败就把占位节点撤掉：留一个空壳在画布上只会让人以为还有戏。
     注意这**不是**失败的默认归宿：任务本身失败走 `markFailed`（卡留着标红），
     这条只给「用户明确不要这张卡了」的场合（取消、重开一份）。 */
  function dropDerived(n) {
    var s = state(), h = h3();
    if (!s || !n) return;
    var cgp = window.__cgp;
    if (cgp && cgp.fail) { try { cgp.fail(n.id); } catch (e) { } }
    s.nodes = (s.nodes || []).filter(function (x) { return x.id !== n.id; });
    s.connections = (s.connections || []).filter(function (c) {
      return c.from !== n.id && c.to !== n.id;
    });
    if (s.selId === n.id) s.selId = '';
    if (h && h.render) { try { h.render(); } catch (e) { } }
    if (h && h.scheduleSave) { try { h.scheduleSave(); } catch (e) { } }
  }

  /* 任务失败：卡**留在画布上**，标红并写明原因（原因悬停看全文）。
     以前是撤卡 + 一条 toast：toast 三秒就没、卡也没了，画布上看不出刚才点的那次
     怎么了，用户只能去任务中心翻（2026-12-13 现场反问「报错了不在执行单显示了吗」）。
     `n.pending.failed` 写进节点数据，刷新后 resumePending 会把红条重放回来。
     `extra` 是这次失败的现场（模型 / 参数 / 任务号），一条落进节点数据给红条重放用，
     一条直接交给预览层 —— 卡片上的「AI 诊断」靠它把问题问准（2026-12-13 用户：
     「这个报错怎么没有 copy 以及 ai 诊断，最好都打通」）。 */
  /* 从任务结果里挑出符合 kind 的第一个产物（工具重试与 trackPending 共用）。
     有的任务把产物放 images/videos 桶，有的只放 items；两处都认，别让重试回来
     报「成功但没有产物」。 */
  function pickOutput(result, kind) {
    var k = kind === 'video' ? 'video' : 'image';
    var direct = result && result[k === 'video' ? 'videos' : 'images'];
    if (Array.isArray(direct) && direct[0]) return String(direct[0]);
    var items = (result && result.items) || [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i] || {};
      if (!it.url) continue;
      var ik = it.kind || (/\.(mp4|mov|webm|mkv)(\?|$)/i.test(it.url) ? 'video' : 'image');
      if (ik === k) return String(it.url);
    }
    return '';
  }

  function markFailed(n, label, message, extra, retrySpec) {
    if (!n) return;
    var h = h3(), b = ab();
    var msg = String(message == null ? '' : message).replace(/\s+/g, ' ').trim() || '任务失败';
    var prev = n.pending || {};
    var detail = extra || prev.detail || null;
    /* 可重放请求跟着失败状态一起落盘：刷新后 resumePending 仍能把「重试」接回来 */
    var retry = retrySpec || prev.retry || null;
    n.pending = {
      label: label || prev.label || '任务',
      t0: prev.t0 || Date.now(),
      failed: msg,
      detail: detail,
      kind: prev.kind || (retry && retry.kind) || '',
      retry: retry
    };
    delete n.pending.taskId;
    var cgp = window.__cgp;
    /* 先重画卡片（标题、空壳样式回到正常态），再把红条贴上去：顺序反过来会被重建冲掉 */
    if (b && b.renderNodeLocal) { try { b.renderNodeLocal(n.id); } catch (e) { } }
    if (cgp && cgp.error) {
      try {
        cgp.error(n.id, msg, { detail: detail,
          retry: retry ? function () { return resubmitDerived(n); } : null });
      } catch (e) { }
    }
    if (h && h.scheduleSave) { try { h.scheduleSave(); } catch (e) { } }
    toast((label || '任务') + ' 失败：' + msg, true);
  }

  /* 按落盘的重放说明重新提交（工具类失败卡上的「重试」唯一实现）：
     · 同一张占位卡接着用，不新建节点、不重开弹窗；
     · body 原样带回去（参数 / 通道 / 素材槽都保持用户那次的选择），只把
       snapshot.node_id 钉回本卡，进度与产物继续长在这张卡上；
     · 失败再标红并保留重试入口，成功走 trackPending → commitDerived 收尾。 */
  function resubmitDerived(n) {
    var prev = (n && n.pending) || {};
    var spec = prev.retry;
    if (!n || !spec || !spec.url) return Promise.resolve(null);
    var label = spec.label || prev.label || '任务';
    var kind = spec.kind === 'video' ? 'video' : 'image';
    var detail = prev.detail || spec.detail || null;
    /* 深拷一份再改：spec.body 留在 pending.retry 里，下一次失败还能接着重试 */
    var body = {};
    try { body = JSON.parse(JSON.stringify(spec.body || {})); } catch (e) { body = {}; }
    body.snapshot = body.snapshot || {};
    body.snapshot.node_id = n.id;
    if (!body.snapshot.canvas_id) body.snapshot.canvas_id = canvasId();
    if (!body.snapshot.label) body.snapshot.label = label;
    n.pending = { label: label, taskId: '', t0: Date.now(), kind: kind,
                  detail: detail, retry: spec };
    var cgp = window.__cgp;
    if (cgp && cgp.watch) { try { cgp.watch(n.id, label); } catch (e) { } }
    var h = h3();
    if (h && h.scheduleSave) { try { h.scheduleSave(); } catch (e) { } }
    return jsonFetch(spec.url, body).then(function (info) {
      if (!info || !info.task_id) throw new Error('重试没有返回任务号');
      n.pending.taskId = info.task_id;
      if (detail && typeof detail === 'object') detail.taskId = info.task_id;
      if (spec.resize && Number(info.width) > 0 && Number(info.height) > 0) {
        resizeDerived(n, info.width, info.height);
      }
      if (h && h.scheduleSave) { try { h.scheduleSave(); } catch (e) { } }
      trackPending(n, info.task_id, label, kind, spec);
      return n;
    }).catch(function (err) {
      markFailed(n, label, err && err.message ? err.message : err, detail, spec);
      return null;
    });
  }

  /* 一个占位节点正在跟着一个任务跑：进度铺在它自己身上，成功后回写产物。
     tracking 是内存里的去重表（不写进节点数据，免得跟着存盘）。
     kind 默认 video（插帧）；放大 / 超分传 'image'，产物从 result.images 取。
     retrySpec 可选：任务失败时一并记进失败卡，供「重试」原样再提交。 */
  var tracking = Object.create(null);

  function trackPending(n, taskId, label, kind, retrySpec) {
    if (!n || !taskId || tracking[n.id]) return;
    var k = kind === 'image' ? 'image' : 'video';
    tracking[n.id] = label || n.pending && n.pending.label || '插帧';
    var cgp = window.__cgp;
    /* taskId 一起登记：卡片右上角的「取消」靠它发 /cancel（没有任务号就只显示进度） */
    if (cgp && cgp.watch) { try { cgp.watch(n.id, tracking[n.id], taskId); } catch (e) { } }
    waitTask(taskId).then(function (result) {
      var out = pickOutput(result, k);
      if (!out) throw new Error(k === 'image' ? '任务没有返回图片' : '插帧没有返回视频');
      if (k !== 'image') { commitDerived(n, out, tracking[n.id], k); return null; }
      /* 图片产物要量到真实像素再落卡，否则重试/刷新接回来的卡只能停在占位尺寸 */
      return loadImage(out).then(function (img) {
        commitDerived(n, out, tracking[n.id], 'image',
          img ? { w: img.naturalWidth, h: img.naturalHeight } : null);
      }, function () {
        commitDerived(n, out, tracking[n.id], 'image', null);
      });
    }).catch(function (err) {
      markFailed(n, tracking[n.id], err && err.message ? err.message : err, null, retrySpec);
    }).then(function () {
      delete tracking[n.id];
    });
  }

  /* 刷新后把还在跑的占位节点接回来：任务号写在 node.pending.taskId 里，
     半小时以内还算有效（再久的话 ComfyUI 那边早就没了，直接清标记）。
     没有任务号的占位卡（蒙版工作室「先落卡、后提交」那一瞬被刷新撞上）
     等不到任务号了：超过 2 分钟就撤掉，别留一张永远空着的壳。 */
  function resumePending() {
    var s = state();
    if (!s) return;
    (s.nodes || []).slice().forEach(function (n) {
      var p = n.pending;
      if (!p) return;
      if (p.failed) {
        /* 上一轮就失败了：任务已经没了，但红条要重放回来（卡本来就留在画布上）。
           失败现场（detail）一起带上，「AI 诊断」刷新后仍然问得准；有可重放请求的
           同时把「重试」接回来，刷新后不必回原节点重开工具。 */
        var cgp = window.__cgp;
        if (cgp && cgp.error) {
          try {
            var retry = (p.retry && p.retry.url)
              ? function () { return resubmitDerived(n); } : null;
            cgp.error(n.id, p.failed, { detail: p.detail || null, retry: retry });
          } catch (e) { }
        }
        return;
      }
      if (!p.taskId) {
        if (Date.now() - Number(p.t0 || 0) > 2 * 60 * 1000) dropDerived(n);
        return;
      }
      if (Date.now() - Number(p.t0 || 0) > 30 * 60 * 1000) { delete n.pending; return; }
      trackPending(n, p.taskId, p.label, p.kind, p.retry || null);
    });
  }

  function interpolate(ref, multiplier) {
    var n = nodeOf(ref);
    var url = finalUrl(n);
    if (!n || !url) { toast('这个节点还没有视频', true); return Promise.resolve(null); }
    var mult = Number(multiplier) === 3 ? 3 : 2;
    var label = '插帧 ×' + mult;
    /* 先占坑：节点立刻出现在画布上（原节点不动），进度也长在它身上 */
    var ph = derive(n, { url: '', kind: 'video' }, label, null, { pending: true });
    if (!ph) return Promise.resolve(null);
    var cgp = window.__cgp;
    if (cgp && cgp.watch) { try { cgp.watch(ph.id, label); } catch (e) { } }
    var body = {
      video: url,
      multiplier: mult,
      snapshot: { node_id: ph.id, canvas_id: canvasId() }
    };
    var spec = { url: '/api/canvas/tools/interpolate', body: body,
                 kind: 'video', label: label, resize: true };
    ph.pending = { label: label, t0: Date.now(), retry: spec };
    return jsonFetch(spec.url, body).then(function (info) {
      if (!info || !info.task_id) throw new Error('插帧任务没起来');
      ph.pending = { label: label, taskId: info.task_id, t0: Date.now(), retry: spec };
      resizeDerived(ph, info.width, info.height);
      if (info.silent_added) toast('这个视频没有音轨，已补一条静音轨再插帧');
      else if (info.guessed_fps) toast('没探到源帧率，按 24fps 算输出帧率');
      trackPending(ph, info.task_id, label, 'video', spec);
      return ph;
    }).catch(function (err) {
      markFailed(ph, label, err && err.message ? err.message : err, null, spec);
      return null;
    });
  }

  /* ------------------------------- 工具菜单 ------------------------------- */
  var IMAGE_ITEMS = [
    { k: 'crop', label: '裁剪图片…', tip: '拖框选区域，可锁 1:1 / 16:9 / 9:16 等比例' },
    { sep: true },
    { k: 'rot-l', label: '向左旋转 90°', tip: '生成一个新节点，原图不动' },
    { k: 'rot-r', label: '向右旋转 90°' },
    { k: 'flip-h', label: '水平翻转' },
    { k: 'flip-v', label: '垂直翻转' }
  ];
  /* 2026-11-29 用户：「视频两个插帧不要了」—— dock「工具」菜单的插帧 ×2 / ×3 两项
     撤掉，右键侧同步撤掉。__mt.interpolate 本身保留（MCP/助手走同一份实现），
     只是不再给 UI 入口。 */
  var VIDEO_ITEMS = [
    { k: 'frame', label: '截帧工作室…', tip: '时间轴选帧、逐帧步进，可连续截多张' },
    { sep: true },
    { k: 'first', label: '截取首帧', tip: '后端 ffmpeg 抽第一帧（新节点 + 连线）' },
    { k: 'last', label: '截取尾帧', tip: '尾帧会往回收几帧，避开末帧不可解码' }
  ];

  function closeMenu() {
    if (!menu) return;
    menu.remove();
    menu = null;
    document.removeEventListener('pointerdown', onDocDown, true);
    document.removeEventListener('keydown', onDocEsc, true);
  }

  function onDocDown(e) {
    if (menu && !menu.contains(e.target)) closeMenu();
  }

  function onDocEsc(e) {
    if (e.key === 'Escape' && menu) { e.stopPropagation(); closeMenu(); }
  }

  function placeMenu(anchor) {
    var r = anchor.getBoundingClientRect();
    var w = menu.offsetWidth, h = menu.offsetHeight;
    var left = Math.min(Math.max(8, r.left), Math.max(8, innerWidth - w - 8));
    var top = (r.bottom + 6 + h > innerHeight) ? Math.max(8, r.top - h - 6) : r.bottom + 6;
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function pick(n, item) {
    closeMenu();
    if (item.k === 'crop') {
      if (window.__icrop) window.__icrop.open(n);
      else toast('裁剪组件还没加载，刷新后再试', true);
    } else if (item.k === 'frame') {
      if (window.__fv) window.__fv.open(n);
      else toast('截帧组件还没加载，刷新后再试', true);
    } else if (item.k === 'first' || item.k === 'last') {
      quickFrame(n, item.k);
    } else if (item.k === 'tool') {
      runTool(n, item.slot, item.pick);
    } else {
      runImageOp(n, item.k);
    }
  }

  /* 「设置 → 画布工具」里绑好的工具入口：视频走 video.tools 分组，图片走 image.tools。
     出厂不带实现的入口没绑就不出现 —— 不给假入口（2026-11-25 的教训：
     菜单里有、点下去报错）。只有一条候选时标签直接写现在指向哪个应用；
     有多条候选（如视频高清：RelayVSR 2x / 4x、SeedVR2、FlashVSR…）点开先选工作流，
     标签就不必只报默认那一条。 */
  function toolItems(kind) {
    var links = window.__toolLinks;
    if (!links || typeof links.byGroup !== 'function') return [];
    var rows = kind === 'video' ? links.byGroup('video.tools') : links.byGroup('image.tools');
    return rows.map(function (b) {
      /* 内置槽位点下去先按候选选工作流（视频高清：RelayVSR 2x / 4x、SeedVR2、FlashVSR…）；
         用户自己加的槽位仍直接跑绑定那条（他绑的就是他要的）。
         只有一条候选时标签直接写现在指向哪个应用。 */
      var multi = !b.custom && ((b.candidates || []).length > 1);
      return {
        k: 'tool',
        slot: b.id,
        pick: !b.custom,
        label: b.label + '…' + ((b.custom || !multi) ? '（' + links.appName(b) + '）' : ''),
        tip: b.tip || '用「设置 → 画布工具」里关联的应用跑一遍；产物落新节点，原片不动'
      };
    });
  }

  function runTool(n, slotId, pick) {
    var links = window.__toolLinks;
    if (pick && links && typeof links.pickSlot === 'function') {
      links.pickSlot(slotId, n && n.id)
        .catch(function (err) { toast((err && err.message) || '提交失败', true); });
      return;
    }
    if (!links || typeof links.pickAndRun !== 'function') {
      toast('工具配置还没加载，刷新后再试', true);
      return;
    }
    links.pickAndRun(slotId, n && n.id)
      .catch(function (err) { toast((err && err.message) || '提交失败', true); });
  }

  function openMenu(anchor, ref) {
    var n = nodeOf(ref);
    var kind = kindOf(n);
    if (!n || !kind) return;
    if (!finalUrl(n)) { toast('这个节点还没有可处理的' + (kind === 'video' ? '视频' : '图片'), true); return; }
    closeMenu();
    var items = kind === 'video' ? VIDEO_ITEMS.slice() : IMAGE_ITEMS.slice();
    /* 菜单末尾按绑定追加工具入口：没绑就没有这条（不是灰着，是不出现） */
    var extra = toolItems(kind);
    if (extra.length) items = items.concat([{ sep: true }], extra);
    menu = document.createElement('div');
    menu.className = 'mt-menu';
    menu.innerHTML = '<div class="mt-menu-head">' + (kind === 'video' ? '视频工具' : '图片工具') + '</div>';
    items.forEach(function (item) {
      if (item.sep) {
        var sep = document.createElement('div');
        sep.className = 'mt-menu-sep';
        menu.appendChild(sep);
        return;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mt-menu-item';
      btn.textContent = item.label;
      if (item.tip) btn.title = item.tip;
      btn.addEventListener('click', function () { pick(n, item); });
      menu.appendChild(btn);
    });
    document.body.appendChild(menu);
    placeMenu(anchor);
    setTimeout(function () {
      document.addEventListener('pointerdown', onDocDown, true);
      document.addEventListener('keydown', onDocEsc, true);
    }, 0);
  }

  /* 画布 state 是异步灌进来的（__h3 先有、nodes 后到）：轮询到有节点再续跑占位任务 */
  function bootResume() {
    var tries = 0;
    (function tick() {
      var s = state();
      if (s && (s.nodes || []).length) { resumePending(); return; }
      if (++tries < 40) setTimeout(tick, 300);
    })();
  }

  function boot() {
    if (window.__mt) return;
    injectCss();
    /* 工具联动先取一次，菜单是同步渲染的：视频「高清放大」有没有、指向谁，
       靠的是这份缓存。取不到就不出现那条（菜单本身照常可用）。 */
    if (window.__toolLinks && window.__toolLinks.load) {
      try { window.__toolLinks.load().catch(function () { }); } catch (e) { }
    }
    window.__mt = {
      openMenu: openMenu,
      crop: function (ref) { var n = nodeOf(ref); if (n && window.__icrop) window.__icrop.open(n); },
      frame: function (ref) { var n = nodeOf(ref); if (n && window.__fv) window.__fv.open(n); },
      runImageOp: runImageOp,
      /* headless 入口（agent / 实时桥）：与菜单同一套 derive / upload / bake，
         产物形状完全一致——不要在这里另写一份「AI 版裁剪」。 */
      runCropOp: runCropOp,
      runFrameOp: runFrameOp,
      quickFrame: quickFrame,
      frameOnServer: frameOnServer,
      interpolate: interpolate,
      waitTask: waitTask,
      derive: derive,
      commitDerived: commitDerived,
      dropDerived: dropDerived,
      /* 「先落占位卡、关掉面板、后台跑完自己填产物」的唯一实现。
         蒙版工作室 / 扩图画板点生成后立刻建节点并关弹窗，就靠它续命（含刷新恢复）。 */
      trackPending: trackPending,
      /* 任务失败：卡留在画布上标红（唯一实现，别在调用方各写一套「删卡 + toast」） */
      markFailed: markFailed,
      /* 按落盘的重放说明重新提交（失败卡「重试」的执行端；刷新后也能用） */
      resubmitDerived: resubmitDerived,
      resizeDerived: resizeDerived,
      resumePending: resumePending,
      deriveSpot: deriveSpot,
      /* 卡头标题截断：唯一实现在这里（TITLE_MAX 与基线 nodeTitle 的 slice(0,24) 同源），
         存量节点补写 `canvas-tool-flags.js` 也走它，别再各写一套截断。 */
      shortLabel: shortLabel,
      deriveRoot: deriveRoot,
      cardSizeFor: cardSizeFor,
      tidyDerived: tidyDerived,
      tidyAllDerived: tidyAllDerived,
      descendantsOf: descendantsOf,
      bakeImage: bakeImage,
      uploadBlob: uploadBlob,
      loadImage: loadImage,
      canvasToBlob: canvasToBlob,
      toast: toast,
      nodeOf: nodeOf,
      finalUrl: finalUrl,
      kindOf: kindOf
    };
    bootResume();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
