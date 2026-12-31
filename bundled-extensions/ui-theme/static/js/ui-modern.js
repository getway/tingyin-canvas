/* ui-modern.js — UI 现代化一期（feat/ui-modern-20261223）
 * 主题骨架/菜单统一/节点动效/背景动态/画布宠物/性能首批。
 * 宠物数据源复用现有接口，合并轮询、隐藏暂停、失败静默。 */
(function () {
  'use strict';
  if (window.__uiModern) return; window.__uiModern = true;
  /* 设置弹窗以 iframe ?embed=1 载各配置页，父页面已有宠物/🎨；
     iframe 内再注入就是截图里的两个宠物。帧内只应用主题，不建宠物/面板。 */
  var IN_FRAME = window.self !== window.top;
  var KEY = 'tingyin-ui-modern-v1';
  var DEF = { theme: 'minimal-dark', accent: '', radius: 14, fontScale: 1,
    nodeFx: 'pop', genFx: 'marquee', genPet: 'random', wireFx: 'off', bg: 'grid', wireScheme: 'minimal', boxFx: 'aurora',
    /* 画布背景：theme 跟随主题网格 / dots 点阵 / lines 方格 / none 无网格 / solid 纯色；
       密度/透明度 0/-1 = 跟随主题，用户拖过滑杆才覆盖 */
    canvasBg: 'theme', canvasGridSize: 0, canvasGridOpacity: -1,
    /* 连线特效：生成中/常态分别设置。style: dots光点流/stream流光线/
       pulse脉冲/particles粒子/off无；colorMode theme跟随主题/custom自定义 */
    wireRun: { style: 'band', colorMode: 'theme', color: '#7c6cff', speed: 1, width: 1.6, glow: 0.3 },
    wireIdle: { style: 'off', colorMode: 'theme', color: '#7c6cff', speed: 1, width: 2, glow: 0.3 },
    pet: true, petKind: 'softBunny', petImg: '', petPos: null, balanceWarn: 50, balancePrivacy: true, logoFx: true,
    petStyle: '3d', petSize: 96, petOpacity: 1, petPack: 'auto', petFrame: 'auto', petAgentMerge: true };
  var cfg = Object.assign({}, DEF);
  try { Object.assign(cfg, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) {}
  /* 旧二次元形象迁移到 Q 版胖圆 */
  cfg.petKind = ({ robot: 'penguin', axolotl: 'mochi', sakura: 'mochi' })[cfg.petKind] || cfg.petKind;
  /* 萌宠不允许自定义图（避免搞乱）：已有自定义自动回默认连帽小羊并清图 */
  if (cfg.petKind === 'custom' || cfg.petImg) { cfg.petKind = 'msheep'; cfg.petImg = ''; delete cfg.petImgFixed; }
  /* 默认形象切为连帽小羊（一次性迁移旧默认 mcream，用户手动选过别的保留） */
  if (!cfg.petDefaultV0327) {
    cfg.petDefaultV0327 = 1;
    if (!cfg.petKind || cfg.petKind === 'mcream') cfg.petKind = 'msheep';
  }
  /* 宠物默认尺寸放大到 96px（旧默认 72 偏小，一次性迁移；已调更大尺寸的保留） */
  if (!cfg.petSizeV0325) { cfg.petSizeV0325 = 1; if (!cfg.petSize || cfg.petSize <= 76) cfg.petSize = 96; }
  cfg.petSize = Math.min(180, Math.max(56, +cfg.petSize || 96));
  if (['auto', 'none', 'glow', 'candy', 'neon'].indexOf(cfg.petFrame) < 0) cfg.petFrame = 'auto';
  try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) {}
  if (cfg.genFx === 'glow') cfg.genFx = 'marquee'; /* 呼吸光晕退役，生成动效默认跑马灯 */
  if (['random','off','yarn','bubble','pinwheel','butterfly','drum'].indexOf(cfg.genPet) < 0) cfg.genPet = 'random';
  /* 1.25 宠物真 3D 默认开：旧配置一次性迁到 3d，之后用户可改回 2d */
  if (!cfg.pet3dV125) { cfg.pet3dV125 = 1; cfg.petStyle = '3d'; }
  /* 连线特效配置补齐/校验；旧「连线流动 flow」迁移为常态流光线 */
  var WIRE_STYLES = ['off', 'band', 'dots', 'stream', 'pulse', 'particles'];
  if (['minimal','glass','neon'].indexOf(cfg.wireScheme) < 0) cfg.wireScheme = 'minimal';
  if (['off','winter','guofeng','sakura','aurora'].indexOf(cfg.boxFx) < 0) cfg.boxFx = 'aurora';
  /* 默认框体氛围动效（星光流萤）回归：旧默认值写入的 boxFx='off' 一次性迁到 aurora；
     标记立即落盘，之后用户手动选「关闭」不会再被改回。 */
  if (!cfg.boxFxMigratedV0325) {
    cfg.boxFxMigratedV0325 = 1;
    if (cfg.boxFx === 'off') cfg.boxFx = 'aurora';
    try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) {}
  }
  if (['theme','dots','lines','none','solid'].indexOf(cfg.canvasBg) < 0) cfg.canvasBg = 'theme';
  cfg.canvasGridSize = (+cfg.canvasGridSize >= 14 && +cfg.canvasGridSize <= 64) ? +cfg.canvasGridSize : 0;
  cfg.canvasGridOpacity = (+cfg.canvasGridOpacity >= 0 && +cfg.canvasGridOpacity <= 1) ? +cfg.canvasGridOpacity : -1;
  /* 1.19 现代连线：旧默认粗光点一次性迁移为细腻光带，用户之后可改回 */
  if (!cfg.wireModernV119) { cfg.wireModernV119 = 1; if (cfg.wireRun && cfg.wireRun.style === 'dots') { cfg.wireRun.style = 'band'; cfg.wireRun.width = 1.6; cfg.wireRun.glow = 0.3; } }
  ['wireRun', 'wireIdle'].forEach(function (k) {
    var w = (cfg[k] && typeof cfg[k] === 'object') ? cfg[k] : {};
    cfg[k] = Object.assign({}, DEF[k], w);
    if (WIRE_STYLES.indexOf(cfg[k].style) < 0) cfg[k].style = DEF[k].style;
    if (cfg[k].colorMode !== 'custom') cfg[k].colorMode = 'theme';
    cfg[k].speed = Math.min(3, Math.max(0.2, +cfg[k].speed || 1));
    cfg[k].width = Math.min(8, Math.max(0.5, +cfg[k].width || DEF[k].width));
    cfg[k].glow = Math.min(1, Math.max(0, +cfg[k].glow || 0));
  });
  if (cfg.wireFx === 'flow' && cfg.wireIdle.style === 'off') cfg.wireIdle.style = 'stream';
  function save() { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) {} }

  /* ---- 余额保密（默认开）：服务端 balance_privacy 为真源，shared
     localStorage 镜像供各处首帧打码；余额默认 ¥ ••••，点眼睛/长按金额
     放开 5 秒自动回隐藏。播报/对话/AI 上下文在保密时永不带具体金额
     （会落聊天记录/外发），低余额只说「有点低」。 ---- */
  var BAL_PRIV_KEY = 'tingyin:balance-privacy';
  try {
    var balPrivMirror = localStorage.getItem(BAL_PRIV_KEY);
    if (balPrivMirror === '0') cfg.balancePrivacy = false;
    else if (balPrivMirror === '1') cfg.balancePrivacy = true;
  } catch (e) {}
  if (cfg.balancePrivacy == null) cfg.balancePrivacy = true;
  var balRevealedUntil = 0, balRevealTimer = 0;
  function balHidden() { return cfg.balancePrivacy !== false && Date.now() >= balRevealedUntil; }
  function balText() {
    if (petState.balance == null) return '';
    return balHidden() ? '¥ ••••' : '¥' + Number(petState.balance).toFixed(2);
  }
  function balEyeHtml() {
    if (cfg.balancePrivacy === false) return '';
    var open = !balHidden();
    return ' <button type="button" class="ui-bal-eye" data-bal-eye aria-label="'
      + (open ? '隐藏余额' : '显示余额（5 秒后自动隐藏）') + '" aria-pressed="' + open
      + '" title="' + (open ? '隐藏余额' : '显示余额，5 秒后自动隐藏') + '">'
      + (open ? '🙈' : '👁') + '</button>';
  }
  function balHtml() {
    return '<span data-bal-amount title="长按显示金额">' + balText() + '</span>' + balEyeHtml();
  }
  function applyBalPrivacyClass() {
    document.documentElement.classList.toggle('ui-bal-privacy', balHidden());
  }
  function repaintBal() { applyBalPrivacyClass(); paintBubble(); }
  function revealBal() {
    balRevealedUntil = Date.now() + 5000;
    clearTimeout(balRevealTimer);
    balRevealTimer = setTimeout(function () { balRevealedUntil = 0; repaintBal(); }, 5000);
    repaintBal();
  }
  function hideBal() { balRevealedUntil = 0; clearTimeout(balRevealTimer); repaintBal(); }
  function setBalancePrivacy(on, pushServer) {
    cfg.balancePrivacy = !!on; save();
    try { localStorage.setItem(BAL_PRIV_KEY, on ? '1' : '0'); } catch (e) {}
    if (!on) { balRevealedUntil = 0; clearTimeout(balRevealTimer); }
    repaintBal();
    if (pushServer) {
      fetch('/api/xiangongyun/config', { method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ balance_privacy: !!on }) }).catch(function () {});
    }
  }
  /* 眼睛点击 + 长按金额：全局委托一次，宠物气泡/播报区/首页状态卡共用 */
  document.addEventListener('click', function (ev) {
    var eye = ev.target && ev.target.closest ? ev.target.closest('[data-bal-eye]') : null;
    if (!eye) return;
    ev.preventDefault(); ev.stopPropagation();
    if (balHidden()) revealBal(); else hideBal();
  }, true);
  (function bindBalLongPress() {
    var t = 0;
    document.addEventListener('pointerdown', function (ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('[data-bal-amount]') : null;
      if (!el || !balHidden()) return;
      clearTimeout(t); t = setTimeout(revealBal, 450);
    });
    ['pointerup', 'pointercancel'].forEach(function (name) {
      document.addEventListener(name, function () { clearTimeout(t); });
    });
  })();

  function isOriginal() { return cfg.theme === 'original'; }

  /* 读 html 上的主题 CSS 变量（老主题色板由 canvas-themes.css 挂在同一个 <html> 上） */
  function cssVar(name) {
    try { return (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim(); } catch (e) { return ''; }
  }
  /* 原始主题（老主题）没有 --ui-* 令牌：强调色直接取画布老皮肤的 --h3-accent / shell 的 --accent */
  function oldAccent() {
    return cssVar('--h3-accent') || cssVar('--accent') || cssVar('--ct-logo-a') || '#5b8cff';
  }

  /* 连线特效：样式走 data 属性，颜色/速度/粗细/发光走 CSS 变量，
     具体画法在 ui-theme-canvas.css。颜色跟随主题时不写变量，CSS 回退 --tc-run。 */
  var WIRE_BASE_DUR = { band: 2.4, dots: 1.6, stream: 1.1, pulse: 1.8, particles: 1.2 };
  function applyWireFx(h) {
    [['run', cfg.wireRun], ['idle', cfg.wireIdle]].forEach(function (pair) {
      var k = pair[0], w = pair[1];
      h.setAttribute('data-ui-wire-' + k, w.style);
      if (w.colorMode === 'custom' && w.color) h.style.setProperty('--uw-' + k + '-color', w.color);
      else h.style.removeProperty('--uw-' + k + '-color');
      h.style.setProperty('--uw-' + k + '-w', w.width + 'px');
      h.style.setProperty('--uw-' + k + '-glow', w.glow);
      h.style.setProperty('--uw-' + k + '-dur', ((WIRE_BASE_DUR[w.style] || 1.6) / w.speed).toFixed(3) + 's');
    });
    h.setAttribute('data-ui-wire-scheme', cfg.wireScheme);
    h.setAttribute('data-ui-wire-fx', cfg.wireIdle.style === 'off' ? 'off' : 'flow'); /* 旧属性兼容 */
    wireFxTick(true);
  }

  /* 生成中连线特效层：主干流光层只挂选中节点的线，生成中的线没有标记。
     这里按几何匹配（线端点落在 running 节点的左右端口边上）把生成中
     节点的连线拼成一条合并 path 叠加特效，500ms 轮询、隐藏暂停。 */
  var wireFxEl = null, wireFxD = null;
  function wireFxTick(force) {
    var layer = document.getElementById('wireLayer');
    if (!layer) return;
    var running = cfg.wireRun.style === 'off' ? [] :
      Array.prototype.slice.call(document.querySelectorAll('.h3-node.running'));
    if (!running.length) {
      if (wireFxEl) wireFxEl.setAttribute('display', 'none');
      wireFxD = '';
      return;
    }
    var boxes = [];
    running.forEach(function (el) {
      var m = /translate3d\((-?[\d.]+)px,\s*(-?[\d.]+)px/.exec(el.style.transform || '');
      if (m) boxes.push({ x: +m[1], y: +m[2], w: el.offsetWidth, h: el.offsetHeight });
    });
    function touches(x, y) {
      return boxes.some(function (b) {
        return y > b.y - 8 && y < b.y + b.h + 8 &&
          (Math.abs(x - b.x) < 8 || Math.abs(x - (b.x + b.w)) < 8);
      });
    }
    var ds = [], wires = layer.querySelectorAll('.h3-wire');
    for (var i = 0; i < wires.length && ds.length < 80; i++) {
      var d = wires[i].getAttribute('d') || '';
      var nums = d.match(/-?[\d.]+/g);
      if (!nums || nums.length < 4) continue;
      if (touches(+nums[0], +nums[1]) ||
          touches(+nums[nums.length - 2], +nums[nums.length - 1])) ds.push(d);
    }
    var nd = ds.join(' ');
    if (nd === wireFxD && !force) return;
    wireFxD = nd;
    if (!nd) { if (wireFxEl) wireFxEl.setAttribute('display', 'none'); return; }
    if (!wireFxEl || !wireFxEl.isConnected) {
      wireFxEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      wireFxEl.setAttribute('class', 'ui-wire-run-fx');
      wireFxEl.setAttribute('pointer-events', 'none');
    }
    layer.appendChild(wireFxEl); /* 保持在连线层最上 */
    wireFxEl.setAttribute('d', nd);
    wireFxEl.removeAttribute('display');
  }
  /* 框体氛围动效（踏雪寻梅 / 锦灯祥云 / 落英缤纷 / 星光流萤）：
     主页创作框挂一层轻量化指针穿透装饰（顶边积雪脊线 + 飘落粒子 + 国风角标 + 内角柔霜）；
     画布节点卡纯 CSS 渲染，零额外 DOM，大画布不掉帧。 */
  var BFX_PLUM_SVG =
    '<svg viewBox="0 0 88 76" fill="none" aria-hidden="true">' +
      '<path d="M6 62 C18 46, 30 34, 48 26 C58 21, 68 20, 80 14" stroke="#4a2e2b" stroke-width="4" stroke-linecap="round"/>' +
      '<path d="M28 40 C30 28, 36 18, 46 12" stroke="#5c3a36" stroke-width="2.6" stroke-linecap="round"/>' +
      '<path d="M52 24 C60 28, 67 34, 73 36" stroke="#5c3a36" stroke-width="2.2" stroke-linecap="round"/>' +
      '<path d="M14 52 C26 40, 38 30, 50 24" stroke="rgba(240,248,255,.85)" stroke-width="1.8" stroke-linecap="round"/>' +
      '<g transform="translate(46 24)">' +
        '<circle cx="0" cy="-7" r="5.2" fill="#e03a4b"/><circle cx="6.6" cy="-2.2" r="5.2" fill="#d12c3e"/>' +
        '<circle cx="4.1" cy="5.6" r="5.2" fill="#e6495a"/><circle cx="-4.1" cy="5.6" r="5.2" fill="#d12c3e"/>' +
        '<circle cx="-6.6" cy="-2.2" r="5.2" fill="#eb5c6c"/><circle cx="0" cy="0" r="2.6" fill="#fef08a"/>' +
      '</g>' +
      '<g transform="translate(24 44) scale(.78)">' +
        '<circle cx="0" cy="-7" r="5" fill="#e6495a"/><circle cx="6.5" cy="-2" r="5" fill="#d12c3e"/>' +
        '<circle cx="4" cy="5.5" r="5" fill="#f06776"/><circle cx="-4" cy="5.5" r="5" fill="#d12c3e"/>' +
        '<circle cx="-6.5" cy="-2" r="5" fill="#e6495a"/><circle cx="0" cy="0" r="2.5" fill="#fde047"/>' +
      '</g>' +
      '<g transform="translate(69 17) scale(.62)">' +
        '<circle cx="0" cy="-7" r="5" fill="#eb5c6c"/><circle cx="6.5" cy="-2" r="5" fill="#d12c3e"/>' +
        '<circle cx="4" cy="5.5" r="5" fill="#e03a4b"/><circle cx="-4" cy="5.5" r="5" fill="#eb5c6c"/>' +
        '<circle cx="-6.5" cy="-2" r="5" fill="#d12c3e"/><circle cx="0" cy="0" r="2.5" fill="#fef08a"/>' +
      '</g>' +
      '<circle cx="46" cy="11" r="3.4" fill="#e03a4b"/><circle cx="74" cy="36" r="3" fill="#eb5c6c"/>' +
    '</svg>';
  var BFX_LANTERN_SVG =
    '<svg viewBox="0 0 64 84" fill="none" aria-hidden="true">' +
      '<defs>' +
        '<radialGradient id="bfxLanG" cx="50%" cy="46%" r="54%">' +
          '<stop offset="0%" stop-color="#ff8a5b"/><stop offset="45%" stop-color="#dc2626"/><stop offset="100%" stop-color="#88131d"/>' +
        '</radialGradient>' +
      '</defs>' +
      '<line x1="32" y1="2" x2="32" y2="14" stroke="#d97706" stroke-width="2" stroke-linecap="round"/>' +
      '<rect x="22" y="13" width="20" height="5" rx="2.5" fill="#b45309" stroke="#fcd34d" stroke-width="1"/>' +
      '<ellipse cx="32" cy="36" rx="20" ry="18" fill="url(#bfxLanG)" stroke="#f59e0b" stroke-width="1.2"/>' +
      '<ellipse cx="32" cy="36" rx="11" ry="17.5" stroke="rgba(253,224,71,.55)" stroke-width="1.1"/>' +
      '<line x1="32" y1="18" x2="32" y2="54" stroke="rgba(253,224,71,.45)" stroke-width="1"/>' +
      '<rect x="22" y="53" width="20" height="5" rx="2.5" fill="#b45309" stroke="#fcd34d" stroke-width="1"/>' +
      '<circle cx="32" cy="61" r="2.6" fill="#f59e0b"/>' +
      '<path d="M30 63 L28 79 M32 63 L32 81 M34 63 L36 79" stroke="#dc2626" stroke-width="1.6" stroke-linecap="round"/>' +
    '</svg>';
  var BFX_SNOW_SVG =
    '<svg viewBox="0 0 800 26" preserveAspectRatio="none" aria-hidden="true">' +
      '<defs><linearGradient id="bfxSnowG" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" stop-color="#dcebff" stop-opacity=".95"/>' +
        '<stop offset="55%" stop-color="#eff6ff" stop-opacity=".96"/>' +
        '<stop offset="100%" stop-color="#ffffff" stop-opacity=".88"/>' +
      '</linearGradient></defs>' +
      '<path d="M0 24 Q28 11 66 15 T146 13 T232 15 T318 11 T408 14 T502 12 T592 15 T684 11 T756 14 Q784 12 800 24 Z" fill="url(#bfxSnowG)"/>' +
    '</svg>';
  var BFX_SAKURA_SVG =
    '<svg viewBox="0 0 64 64" fill="none" aria-hidden="true">' +
      '<g transform="translate(32 32)">' +
        '<path d="M0 -4 C-8 -18, 8 -26, 0 -24 C-8 -26, 8 -18, 0 -4 Z" fill="#ffb3cd" transform="rotate(0)"/>' +
        '<ellipse cx="0" cy="-14" rx="7" ry="11" fill="#ffc4d9" transform="rotate(0)"/>' +
        '<ellipse cx="0" cy="-14" rx="7" ry="11" fill="#ff9ec2" transform="rotate(72)"/>' +
        '<ellipse cx="0" cy="-14" rx="7" ry="11" fill="#ffc4d9" transform="rotate(144)"/>' +
        '<ellipse cx="0" cy="-14" rx="7" ry="11" fill="#ff9ec2" transform="rotate(216)"/>' +
        '<ellipse cx="0" cy="-14" rx="7" ry="11" fill="#ffc4d9" transform="rotate(288)"/>' +
        '<circle cx="0" cy="0" r="5" fill="#fff0f6"/><circle cx="0" cy="0" r="2.5" fill="#ff6fa5"/>' +
      '</g>' +
    '</svg>';
  var BFX_STAR_SVG =
    '<svg viewBox="0 0 64 64" fill="none" aria-hidden="true">' +
      '<path d="M32 6 L37 25 L56 30 L37 35 L32 54 L27 35 L8 30 L27 25 Z" fill="#7dd3fc" opacity=".92"/>' +
      '<path d="M48 10 L50 17 L57 19 L50 21 L48 28 L46 21 L39 19 L46 17 Z" fill="#c4b5fd" opacity=".9"/>' +
    '</svg>';
  function syncBoxFxDecor() {
    var mode = isOriginal() ? 'off' : (cfg.boxFx || 'aurora');
    var box = document.querySelector('.hub-box');
    if (!box) return;
    var old = box.querySelector(':scope > .ui-bfx-layer');
    if (mode === 'off') { if (old) old.remove(); return; }
    if (old && old.dataset.mode === mode) return;
    if (old) old.remove();
    var layer = document.createElement('div');
    layer.className = 'ui-bfx-layer ui-bfx-' + mode;
    layer.dataset.mode = mode;
    layer.setAttribute('aria-hidden', 'true');
    var particles = '';
    var pts = [
      [8, 0, 5.2, 4], [15, 1.4, 6.4, 3], [23, 0.7, 5.8, 5], [31, 2.2, 7.0, 3.5],
      [40, 0.3, 6.1, 4.5], [48, 1.9, 5.5, 3], [56, 0.9, 6.8, 4], [64, 2.5, 5.9, 5],
      [73, 0.4, 6.6, 3.5], [81, 1.7, 5.4, 4.5], [89, 1.1, 6.2, 3.5], [95, 2.8, 5.7, 4]
    ];
    for (var i = 0; i < pts.length; i++) {
      particles += '<i class="ui-bfx-p" style="left:' + pts[i][0] + '%;animation-delay:-' + pts[i][1] +
        's;animation-duration:' + pts[i][2] + 's;--bfx-sz:' + pts[i][3] + 'px"></i>';
    }
    var corner = mode === 'winter' ? BFX_PLUM_SVG
      : (mode === 'guofeng' ? BFX_LANTERN_SVG : (mode === 'sakura' ? BFX_SAKURA_SVG : BFX_STAR_SVG));
    var ridge = mode === 'winter' ? '<div class="ui-bfx-ridge">' + BFX_SNOW_SVG + '</div>' : '';
    layer.innerHTML =
      '<div class="ui-bfx-frost"></div>' +
      '<div class="ui-bfx-sky">' + particles + '</div>' +
      ridge +
      '<div class="ui-bfx-corner">' + corner + '</div>';
    box.insertBefore(layer, box.firstChild);
  }

  function accentForeground(color) {
    var hex = String(color || '').replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(hex)) return '#ffffff';
    var rgb = [0, 2, 4].map(function (i) {
      var v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    var light = rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
    return (light + .05) / .05 > 1.05 / (light + .05) ? '#000000' : '#ffffff';
  }

  function apply() {
    var h = document.documentElement;
    var orig = isOriginal();
    var themeChanged = lastTheme !== null && lastTheme !== cfg.theme;
    if (themeChanged) {
      h.classList.add('ui-theme-anim');
      setTimeout(function () { h.classList.remove('ui-theme-anim'); }, 420);
    }
    h.setAttribute('data-ui-theme', cfg.theme);
    /* 原始主题：主题 CSS 全部排除 original，动效/背景一并关，恢复画布原版 UI；
       宠物/组件/面板独立保留（走 :root 默认 token，不映射站点变量） */
    h.setAttribute('data-ui-node-fx', cfg.nodeFx); /* 用户在面板显式配的动效原始主题也生效，不再被吞 */
    h.setAttribute('data-ui-gen-fx', orig && cfg.genFx !== 'marquee' ? 'off' : cfg.genFx); /* 原始主题只叠跑马灯 */
    h.setAttribute('data-ui-box-fx', orig ? 'off' : (cfg.boxFx || 'aurora'));
    syncBoxFxDecor();
    applyWireFx(h); /* 连线特效与跑马灯一样是叠加层，原始主题也可自定义 */
    h.setAttribute('data-ui-bg', cfg.bg);
    h.setAttribute('data-ui-canvas-bg', cfg.canvasBg);
    if (cfg.canvasGridSize) h.style.setProperty('--ui-canvas-grid-size', cfg.canvasGridSize + 'px');
    else h.style.removeProperty('--ui-canvas-grid-size');
    if (cfg.canvasGridOpacity >= 0) h.style.setProperty('--ui-canvas-grid-opacity', cfg.canvasGridOpacity);
    else h.style.removeProperty('--ui-canvas-grid-opacity');
    h.style.setProperty('--ui-radius', cfg.radius + 'px');
    h.style.setProperty('--ui-font-scale', cfg.fontScale);
    h.style.fontSize = (16 * cfg.fontScale) + 'px'; /* rem 布局跟着缩放，不只 body 一行 */
    if (cfg.accent) h.style.setProperty('--ui-accent', cfg.accent);
    else h.style.removeProperty('--ui-accent');
    var accent = cfg.accent || (orig ? oldAccent() : (THEME_META[cfg.theme] || {}).accent) || '#7c6cff';
    h.style.setProperty('--ui-on-accent', accentForeground(accent));
    startParticles();
    renderPet();
    /* 老主题也要换 Logo / favicon：不再跳过原始主题 */
    applyLogo(themeChanged);
    lastTheme = cfg.theme;
  }


  /* Logo 随主题：听音声波条统一芯片（主题强调色渐变底 + 白色声波，favicon 同步） */
  var THEME_META = {
    'original': { accent: '#5b8cff', accent2: '#8b5bff', chip: ['#5b8cff', '#8b5bff'], bar: '#ffffff', meta: '#0a0a0b' },
    'minimal-dark': { accent: '#7c6cff', accent2: '#4cc2ff', chip: ['#7c6cff', '#4cc2ff'], bar: '#ffffff', meta: '#101114' },
    'minimal-light': { accent: '#5b4ee6', accent2: '#0e9bd8', chip: ['#5b4ee6', '#0e9bd8'], bar: '#ffffff', meta: '#f6f5f2' },
    'anime': { accent: '#ff6fa5', accent2: '#8a7cff', chip: ['#ffb3cd', '#ff6fa5'], bar: '#ffffff', meta: '#fff3f7', radius: 20 },
    'cyber': { accent: '#00e5ff', accent2: '#ff2ea6', chip: ['#00e5ff', '#ff2ea6'], bar: '#ffffff', meta: '#070812', radius: 10 },
    'forest': { accent: '#4e9464', accent2: '#c9a86a', chip: ['#7cb98a', '#4e9464'], bar: '#ffffff', meta: '#f3f6ee', radius: 18 },
    'ocean': { accent: '#0e9bd8', accent2: '#2fd4c4', chip: ['#38bdf8', '#2fd4c4'], bar: '#ffffff', meta: '#eef7fa', radius: 16 },
    'sakura': { accent: '#f06a9a', accent2: '#ffb3cd', chip: ['#ffb3cd', '#f06a9a'], bar: '#ffffff', meta: '#fff5f7', radius: 20 },
    'retro': { accent: '#b06a35', accent2: '#d9a441', chip: ['#d9a441', '#b06a35'], bar: '#ffffff', meta: '#f6efe6', radius: 8 },
    'aurora': { accent: '#34d399', accent2: '#a78bfa', chip: ['#34d399', '#a78bfa'], bar: '#ffffff', meta: '#0a1020', radius: 16 }
  };
  /* 兼容之前主题设置值迁移：旧键名/原主题名 → 插件主题键，未知值回简约深 */
  cfg.theme = ({ 'dark': 'minimal-dark', 'light': 'minimal-light', 'default': 'original',
    'paper': 'original', 'aurora-ui': 'aurora' })[cfg.theme] || cfg.theme;
  if (!THEME_META[cfg.theme]) cfg.theme = 'minimal-dark';
  /* 新版 UI 已内置到所有版本（主干 bundled-extensions/ui-theme 默认加载）。
     主题开放口径（AGENTS §8.5）：九套新主题 + 原始主题全版本开放，不设
     internal 锁；新用户默认简约深，框体氛围默认星光流萤。 */
  var OPEN_THEMES = ['minimal-dark','minimal-light','anime','cyber','forest','ocean','sakura','retro','aurora']; /* 全版本九主题开放 */
  function themeAllowed(key) {
    return key === 'original' || OPEN_THEMES.indexOf(key) >= 0;
  }
  var PLUGIN_THEMES = ['minimal-dark','minimal-light','anime','cyber','forest','ocean','sakura','retro','aurora'];
  function setPluginTheme(key, opts) {
    opts = opts || {};
    if (key !== 'original' && PLUGIN_THEMES.indexOf(key) < 0) return false;
    if (!themeAllowed(key)) return false;
    var crossOrig = (key === 'original') !== isOriginal();
    cfg.theme = key; var m = THEME_META[key];
    if (m && m.radius) cfg.radius = m.radius;
    save();
    try { window.dispatchEvent(new CustomEvent('tingyin-ui-theme', { detail: { key: key } })); } catch (e) {}
    if (crossOrig && !opts.noReload) { location.reload(); return true; }
    apply();
    return true;
  }
  /* 设置页统一入口接口：主干设置-外观与原主题同列表渲染内部主题，
     靠这个接口判锁与切换（见 theme-registry INTERNAL_THEMES）。 */
  /* 非法主题值回退默认简约深；九主题全开，无版本锁 */
  if (!themeAllowed(cfg.theme)) cfg.theme = 'minimal-dark';
  window.__uiModernThemes = {
    unlocked: true,
    openThemes: OPEN_THEMES.slice(),
    allowed: function (key) { return themeAllowed(key); },
    current: function () { return cfg.theme; },
    set: function (key) { return setPluginTheme(key); },
    list: PLUGIN_THEMES.slice()
  };
  /* 在设置页选原主题 = 回原始主题，与之前主题设置互通兼容 */
  window.addEventListener('tingyin-base-theme', function () {
    if (!isOriginal()) setPluginTheme('original');
  });
  /* 跨页同步：别的标签页 / 设置弹窗里已载入的 iframe 改了主题，
     storage 事件只发给「其它文档」。新主题之间热切换（apply），
     跨越原始主题边界才整页刷新一次（与 setPluginTheme 同口径）。
     只同步外观类字段，宠物位置等每页自己的状态不跟着跳。 */
  var SYNC_KEYS = ['theme', 'accent', 'radius', 'fontScale', 'bg', 'canvasBg',
    'canvasGridSize', 'canvasGridOpacity', 'wireScheme', 'nodeFx', 'genFx', 'boxFx'];
  window.addEventListener('storage', function (e) {
    if (e.key !== KEY || !e.newValue) return;
    var nv; try { nv = JSON.parse(e.newValue) || {}; } catch (err) { return; }
    if (nv.theme && !THEME_META[nv.theme]) return;
    var changed = SYNC_KEYS.some(function (k) { return k in nv && nv[k] !== cfg[k]; });
    if (!changed) return;
    var crossOrig = ('theme' in nv) && ((nv.theme === 'original') !== isOriginal());
    SYNC_KEYS.forEach(function (k) { if (k in nv) cfg[k] = nv[k]; });
    if (!themeAllowed(cfg.theme)) cfg.theme = 'minimal-dark';
    if (crossOrig) { location.reload(); return; }
    apply();
    try { window.dispatchEvent(new CustomEvent('tingyin-ui-theme', { detail: { key: cfg.theme, synced: true } })); } catch (err) {}
  });
  function logoColors() {
    /* 老主题：芯片取 canvas-themes.css 的 --ct-logo-*（缺省回落 --h3-accent / --accent），
       与新主题同一个形状，只换强调色；favicon 同步换色 */
    if (cfg.theme === 'original') {
      var a = cssVar('--ct-logo-a') || oldAccent();
      var b = cssVar('--ct-logo-b') || cssVar('--h3-accent') || '#8b5bff';
      var bg = cssVar('--bg') || cssVar('--h3-bg') || '#101114';
      return { accent: a, accent2: b, chip: [a, b], bar: '#ffffff', meta: bg };
    }
    var m = THEME_META[cfg.theme] || THEME_META['minimal-dark'];
    var acc = cfg.accent || m.accent;
    return { accent: acc, accent2: m.accent2, chip: cfg.accent ? [cfg.accent, m.accent2] : m.chip, bar: m.bar, meta: m.meta };
  }
  var logoSeq = 0;
  function logoSVG() {
    var c = logoColors(), id = 'uiLogoGrad' + (++logoSeq);
    var bars = [[2.1, 8.6, 6.8, .5], [6.4, 5.4, 13.2, .72], [10.7, 3, 18, 1], [15, 6.6, 10.8, .8], [19.3, 9.6, 4.8, .45]];
    var barFill = c.bar || ('url(#' + id + ')');
    var deco = '';
    if (cfg.theme === 'anime') {
      deco = '<g class="ui-logo-deco"><path d="M19.5 2.6c1.2.9 1.2 2.6 0 3.6-1.2-1-1.2-2.7 0-3.6z" fill="#fff" opacity=".95"/>' +
        '<path d="M4.2 3.4l.55 1.25 1.35.2-1 .95.25 1.35L4.2 6.5l-1.15.65L3.3 5.8l-1-.95 1.35-.2z" fill="#ffd166"/></g>';
    }
    return '<svg class="ui-logo-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="' + c.accent + '"/><stop offset="1" stop-color="' + c.accent2 + '"/></linearGradient></defs>' +
      bars.map(function (b, i) {
        return '<rect class="ui-logo-bar" style="--i:' + i + '" x="' + b[0] + '" y="' + b[1] + '" width="2.6" height="' + b[2] + '" rx="1.3" fill="' + barFill + '" opacity="' + b[3] + '"/>';
      }).join('') + deco + '</svg>';
  }
  function faviconURI() {
    var c = logoColors();
    var bars = [[5, 15, 18], [11.5, 9, 30], [18, 5, 38], [24.5, 11, 26], [31, 16, 16]].map(function (b, i) {
      return '<rect x="' + b[0] + '" y="' + b[1] + '" width="6" height="' + b[2] + '" rx="3" fill="' + (c.bar || c.accent) + '" opacity="' + [0.5, 0.72, 1, 0.8, 0.45][i] + '"/>';
    }).join('');
    var deco = cfg.theme === 'anime'
      ? '<path d="M38 3c2.4 1.8 2.4 5.2 0 7.2-2.4-2-2.4-5.4 0-7.2z" fill="#fff"/><path d="M7 5l1.1 2.5 2.7.4-2 1.9.5 2.7L7 11.2 4.7 12.5l.5-2.7-2-1.9 2.7-.4z" fill="#ffd166"/>' : '';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + c.chip[0] + '"/><stop offset="1" stop-color="' + c.chip[1] + '"/></linearGradient></defs>' +
      '<rect width="48" height="48" rx="' + (cfg.theme === 'anime' ? 14 : 11) + '" fill="url(#g)"/>' + bars + deco + '</svg>';
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }
  var lastTheme = null;
  function applyLogo(animate) {
    document.querySelectorAll('.brand-logo,.h3-logo').forEach(function (el) {
      el.classList.add('ui-logo-host');
      el.innerHTML = logoSVG();
      if (animate && cfg.logoFx) { el.classList.remove('ui-logo-flip'); void el.offsetWidth; el.classList.add('ui-logo-flip'); }
    });
    /* 创作台品牌区原本无 logo 块：补一个，与全站统一 */
    document.querySelectorAll('.brand').forEach(function (el) {
      if (!el.querySelector('.brand-logo,.h3-logo') && el.querySelector('.brand-name')) {
        var d = document.createElement('div'); d.className = 'brand-logo ui-logo-host'; d.innerHTML = logoSVG();
        el.insertBefore(d, el.firstChild);
      }
    });
    var link = document.querySelector('link[rel="icon"]');
    if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.appendChild(link); }
    link.type = 'image/svg+xml'; link.href = faviconURI();
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = logoColors().meta;
    /* 宠物与 logo 联动：切主题时宠物小跳一下（可关、reduced-motion 由 CSS 关） */
    if (animate && cfg.logoFx && petEl) {
      petEl.classList.remove('ui-pet-hop'); void petEl.offsetWidth; petEl.classList.add('ui-pet-hop');
    }
  }

  /* 背景粒子：单 canvas、限帧、隐藏停、节点多自动降级 */
  var raf = 0, parts = [];
  function startParticles() {
    cancelAnimationFrame(raf);
    var old = document.getElementById('uiBgFx'); if (old) old.remove();
    if (cfg.bg === 'off') return; /* 面板显式开的背景动态原始主题也生效 */
    var c = document.createElement('canvas'); c.id = 'uiBgFx';
    document.body.prepend(c);
    if (cfg.bg !== 'particles') return;
    var ctx = c.getContext('2d'), W, H, last = 0;
    function size() { W = c.width = innerWidth; H = c.height = innerHeight; }
    size(); addEventListener('resize', size);
    var n = document.querySelectorAll('.h3-node').length > 200 ? 0 : 60;
    parts = Array.from({ length: n }, function () {
      return { x: Math.random() * innerWidth, y: Math.random() * innerHeight,
        r: 1 + Math.random() * 2.2, s: .15 + Math.random() * .4, o: .25 + Math.random() * .5 };
    });
    function tick(t) {
      raf = requestAnimationFrame(tick);
      if (document.hidden || document.documentElement.getAttribute('data-ui-perf') === 'low' || t - last < 33) return; last = t;
      ctx.clearRect(0, 0, W, H);
      var col = getComputedStyle(document.documentElement).getPropertyValue('--ui-accent') || '#7c6cff';
      ctx.fillStyle = col;
      parts.forEach(function (p) {
        p.y -= p.s; if (p.y < -4) { p.y = H + 4; p.x = Math.random() * W; }
        ctx.globalAlpha = p.o; ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
      });
      ctx.globalAlpha = 1;
    }
    raf = requestAnimationFrame(tick);
  }

  /* ===== 宠物个人助理：形象/风格档/互动/对话面板/主动播报 =====
   * 形象自绘 SVG 流行 Q 版胖圆（大肥鱼/胖猫/胖兔/胖狐/胖企鹅/团子精灵，不抄 IP），配色走 --pet-* 变量，
   * 主题包 auto 时跟随站点主题与自定义强调色。风格档：2d 平面 / pseudo3d 分层
   * 视差+渐变光影 / 3d CSS 3D 立体翻转+景深+高光（不引库）。
   * 问答走现有 POST /api/agents/chat SSE；未配助手后端 400，面板给快速配置入口。
   * 快捷指令本地执行/跳转，查任务/抢卡/余额用现有接口在面板里直接回答。 */
  var REDUCED = false;
  try { REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
  var PET_NAMES = { fish: '大肥鱼·团团', cat: '胖猫·年糕', bunny: '胖兔·奶糖', fox: '胖狐·柿子', penguin: '胖企鹅·冰冰', mochi: '团子精灵·麻薯', pcat: '毛绒猫·布丁', pdog: '毛绒狗·豆豆', pcow: '奶牛·牛奶', psheep: '小羊·棉花', ppig: '小猪·桃桃', ppanda: '熊猫·芝麻', prab: '毛绒兔·雪球', pduck: '小鸭·黄黄', mcream: '奶油团团', mcat: '连帽小猫', mdog: '连帽小狗', mcow: '连帽奶牛', msheep: '连帽小羊', mpig: '连帽小猪', mpanda: '连帽熊猫', mrab: '连帽小兔', mduck: '连帽小鸭', capy: '水豚·卡皮', shiba: '柴犬·阿柴', dino: '小恐龙·墩墩', dragon: '奶龙·云云', owl: '猫头鹰·咕咕', ghost: '小幽灵·幽宝', astro: '太空兔·星仔', cybercat: '机甲猫·零号', bear: '蜂蜜熊·布朗', jelly: '水母·泡泡' };
  var PET_SERIES = Object.create(null);
  function collection(id, label, names) {
    Object.keys(names).forEach(function (kind) {
      PET_NAMES[kind] = names[kind];
      PET_SERIES[kind] = id;
    });
    return { id: id, label: label, kinds: Object.keys(names) };
  }
  var PET_GROUPS = [
    collection('soft', '软绒玩偶', {
      softBunny: '蜜桃兔', softPanda: '松果小熊猫', softPenguin: '雪绒企鹅',
      softPuppy: '奶油小狗', softCat: '星糖小猫', softBear: '草莓熊'
    }),
    collection('toy', '3D 潮玩', {
      toyPanda: '枫糖小熊猫', toyAxolotl: '桃汽小螈', toyOtter: '海盐水獭',
      toySeal: '蜜柑海豹', toyDino: '薄荷角龙', toyChick: '飞行小啾'
    }),
    collection('anime', '二次元', {
      aniFox: '铃樱狐', aniCat: '星月猫', aniRabbit: '花邮兔',
      aniWolf: '霜羽狼', aniDragon: '青岚龙', aniSpirit: '云海灵'
    }),
    { id: 'fun', label: '奇趣新宠', kinds: ['capy', 'shiba', 'dino', 'dragon', 'owl', 'ghost', 'astro', 'cybercat', 'bear', 'jelly'] },
    { id: 'muse', label: '毛绒连帽', kinds: ['msheep', 'mcream', 'mcat', 'mdog', 'mcow', 'mpig', 'mpanda', 'mrab', 'mduck'] },
    { id: 'q', label: 'Q版胖圆', kinds: ['fish', 'cat', 'bunny', 'fox', 'penguin', 'mochi'] },
    { id: 'plush', label: '毛绒萌宠', kinds: ['pcat', 'pdog', 'pcow', 'psheep', 'ppig', 'ppanda', 'prab', 'pduck'] }
  ];
  function petOptions() {
    return PET_GROUPS.map(function (g) {
      return '<optgroup label="' + g.label + '">' + g.kinds.map(function (kind) {
        return '<option value="' + kind + '">' + esc(PET_NAMES[kind]) + '</option>';
      }).join('') + '</optgroup>';
    }).join('');
  }
  var FUN_PETS = { capy: 1, shiba: 1, dino: 1, dragon: 1, owl: 1, ghost: 1, astro: 1, cybercat: 1, bear: 1, jelly: 1 };
  /* 每形象自带马卡龙配色；主题包选中时整套换色，native 用形象本色，auto 时奇趣新宠保留本色 */
  var PET_PALETTES = {
    fish:    { main: '#8fd0ff', light: '#d8f1ff', shade: '#5aa9e6', belly: '#ffffff', accent: '#ffb7d5', dark: '#33506e', cheek: '#ffb3c8' },
    cat:     { main: '#ffd9a8', light: '#fff0da', shade: '#f0b978', belly: '#fffaf2', accent: '#ff9eb8', dark: '#5e4633', cheek: '#ffb3a0' },
    bunny:   { main: '#ffd3e4', light: '#ffeef6', shade: '#f5a8c6', belly: '#ffffff', accent: '#b8a7ff', dark: '#5e3a4e', cheek: '#ff9ec2' },
    fox:     { main: '#ffb27a', light: '#ffe3c4', shade: '#f08c4a', belly: '#fff6ec', accent: '#ffd166', dark: '#5e3d2b', cheek: '#ffab91' },
    penguin: { main: '#7d94b8', light: '#b9cbe4', shade: '#5d7599', belly: '#ffffff', accent: '#ffb84d', dark: '#33415e', cheek: '#ffb3c8' },
    mochi:   { main: '#b8ecd2', light: '#e6fff2', shade: '#7ed6a5', belly: '#ffffff', accent: '#ffb7d5', dark: '#33594a', cheek: '#ffb3c8' },
    pcat:    { main: '#f6c177', light: '#ffe3c2', shade: '#e09a52', belly: '#fff7ea', accent: '#ff8fab', dark: '#5e4633', cheek: '#ffb3a0' },
    pdog:    { main: '#e8b07d', light: '#fbe3c2', shade: '#c98a4b', belly: '#fff7ea', accent: '#8a5a33', dark: '#54381f', cheek: '#ffb3a0' },
    pcow:    { main: '#fdf6ec', light: '#ffffff', shade: '#e8dcc8', belly: '#fff7ea', accent: '#8d8577', dark: '#5a5044', cheek: '#ffb3c8' },
    psheep:  { main: '#f7efdd', light: '#fffaf0', shade: '#e2d2b4', belly: '#fffdf6', accent: '#c9ab8c', dark: '#6b5a44', cheek: '#ffc7da' },
    ppig:    { main: '#ffc7d6', light: '#ffe6ee', shade: '#f5a0ba', belly: '#fff0f4', accent: '#ff8fab', dark: '#6e3a4e', cheek: '#ff9ec2' },
    ppanda:  { main: '#ffffff', light: '#ffffff', shade: '#e3e3ea', belly: '#ffffff', accent: '#3a3a44', dark: '#33333d', cheek: '#ffb3c8' },
    prab:    { main: '#f2eefc', light: '#ffffff', shade: '#d5cbf2', belly: '#ffffff', accent: '#ffb7d5', dark: '#54486e', cheek: '#ffc7da' },
    mcream:  { main: '#f3e7d7', light: '#fffaf2', shade: '#dec9ae', belly: '#fffaf2', accent: '#ffb7d5', dark: '#6b5a44', cheek: '#ffb3c8' },
    mcat:    { main: '#f2efe9', light: '#ffffff', shade: '#d8d2c8', belly: '#ffffff', accent: '#ffb7d5', dark: '#5e5648', cheek: '#ffb3c8' },
    mdog:    { main: '#e6c39c', light: '#fbeedd', shade: '#c99a68', belly: '#fff7ea', accent: '#b07a4a', dark: '#5e4633', cheek: '#ffb3a0' },
    mcow:    { main: '#f7f4ef', light: '#ffffff', shade: '#d9d4cc', belly: '#ffffff', accent: '#4a4a55', dark: '#44444e', cheek: '#ffb3c8' },
    msheep:  { main: '#f7efdd', light: '#fffaf0', shade: '#e2d2b4', belly: '#fffdf6', accent: '#c9ab8c', dark: '#6b5a44', cheek: '#ffc7da' },
    mpig:    { main: '#ffd3de', light: '#ffeef3', shade: '#f5a8bc', belly: '#fff0f4', accent: '#ff8fab', dark: '#6e3a4e', cheek: '#ff9ec2' },
    mpanda:  { main: '#ffffff', light: '#ffffff', shade: '#e3e3ea', belly: '#ffffff', accent: '#3a3a44', dark: '#33333d', cheek: '#ffb3c8' },
    mrab:    { main: '#ddd0f7', light: '#f1ebff', shade: '#bda8ec', belly: '#ffffff', accent: '#ffb7d5', dark: '#54486e', cheek: '#ffc7da' },
    mduck:   { main: '#ffedb3', light: '#fff9db', shade: '#f2d67c', belly: '#fff9db', accent: '#ffb84d', dark: '#6e521f', cheek: '#ffb3a0' },
    pduck:   { main: '#ffe066', light: '#fff3bf', shade: '#f5c542', belly: '#fff9db', accent: '#ff922b', dark: '#6e521f', cheek: '#ffb3a0' },
    capy:    { main: '#c89b6e', light: '#e8caa8', shade: '#9e7045', belly: '#f2dec5', accent: '#ff922b', dark: '#4f3520', cheek: '#f29e8a' },
    shiba:   { main: '#f5b461', light: '#ffe0b2', shade: '#d98a36', belly: '#fff9ef', accent: '#ff7043', dark: '#5a381d', cheek: '#ffa68a' },
    dino:    { main: '#8ce09b', light: '#d7f9dc', shade: '#58b86c', belly: '#f3ffe6', accent: '#ffd166', dark: '#275234', cheek: '#ff9eb8' },
    dragon:  { main: '#ffe07d', light: '#fff5cc', shade: '#ebb942', belly: '#fffdf2', accent: '#ff85a2', dark: '#5c4218', cheek: '#ff9eb8' },
    owl:     { main: '#b89f8d', light: '#e8dbd0', shade: '#8d7260', belly: '#fff6ee', accent: '#f5b841', dark: '#47362b', cheek: '#f2a696' },
    ghost:   { main: '#eef2ff', light: '#ffffff', shade: '#cfd8ff', belly: '#ffffff', accent: '#a78bfa', dark: '#3c3866', cheek: '#ffb3d9' },
    astro:   { main: '#f4f6fb', light: '#ffffff', shade: '#d4dcee', belly: '#ffffff', accent: '#4cc2ff', dark: '#2c3a57', cheek: '#ffb7d5' },
    cybercat:{ main: '#384666', light: '#657aa8', shade: '#222b42', belly: '#d8f8ff', accent: '#00e5ff', dark: '#111626', cheek: '#ff4d9e' },
    bear:    { main: '#b98258', light: '#deb491', shade: '#8c5a35', belly: '#f7e4cf', accent: '#f5b841', dark: '#4a2e1a', cheek: '#f2998e' },
    jelly:   { main: '#a5d8ff', light: '#e3f4ff', shade: '#6bb4f5', belly: '#f5fbff', accent: '#ff99cc', dark: '#2c4c70', cheek: '#ffb3d9' }
  };
  var PET_PACKS = {
    candy:  { main: '#ffb7d5', light: '#ffe6f1', shade: '#f28bb4', belly: '#ffffff', accent: '#a5b4fc', dark: '#5e3a4e', cheek: '#ff9ec2' },
    mint:   { main: '#8fe3c0', light: '#dcfbef', shade: '#4fc793', belly: '#ffffff', accent: '#ffc98a', dark: '#2c5344', cheek: '#ffb3a0' },
    grape:  { main: '#c4b5fd', light: '#ede9fe', shade: '#9b7ff0', belly: '#ffffff', accent: '#ffb7d5', dark: '#43356e', cheek: '#ffc7da' },
    cream:  { main: '#ffd9a8', light: '#fff0da', shade: '#f0b978', belly: '#fffaf2', accent: '#ff9eb8', dark: '#5e4633', cheek: '#ffb3a0' },
    sunset: { main: '#ffad85', light: '#ffe2d1', shade: '#e8794d', belly: '#fff8f2', accent: '#ffd166', dark: '#5e3120', cheek: '#ff8da1' },
    starry: { main: '#7f8cff', light: '#cfd5ff', shade: '#535ed6', belly: '#f3f5ff', accent: '#ffe066', dark: '#262b61', cheek: '#ff9ec8' },
    matcha: { main: '#a9d68d', light: '#e4f5d6', shade: '#74ab57', belly: '#f9fff2', accent: '#f4c76b', dark: '#304d24', cheek: '#f5a99c' }
  };
  var THEME_PET_PACKS = {
    'minimal-dark': { main: '#b8b0ff', light: '#e3dfff', shade: '#8a7cff', belly: '#ffffff', accent: '#4cc2ff', dark: '#3d3670', cheek: '#ffb7d5' },
    'minimal-light': { main: '#c9c2ff', light: '#ece9ff', shade: '#9a8cff', belly: '#ffffff', accent: '#0e9bd8', dark: '#443a8a', cheek: '#ffb7d5' },
    'anime': PET_PACKS.candy,
    'cyber': { main: '#7df3ff', light: '#d8fbff', shade: '#22c3e6', belly: '#eafcff', accent: '#ff2ea6', dark: '#173a5e', cheek: '#ff9ecf' },
    'forest': { main: '#a8d5a2', light: '#e4f3dc', shade: '#6fae72', belly: '#fffdf2', accent: '#c9a86a', dark: '#33503a', cheek: '#ffb7a5' },
    'ocean': { main: '#8fd8f2', light: '#dcf4fd', shade: '#4fb3dd', belly: '#ffffff', accent: '#2fd4c4', dark: '#1d4e63', cheek: '#ffb7c9' },
    'sakura': { main: '#ffc2d6', light: '#ffe9f1', shade: '#f28bb4', belly: '#fff7fa', accent: '#ff8fab', dark: '#6e3a4e', cheek: '#ff8fb8' },
    'retro': { main: '#e3b98a', light: '#f7e8d2', shade: '#c08a52', belly: '#fff6e8', accent: '#d9a441', dark: '#5e3d24', cheek: '#f0a58a' },
    'aurora': { main: '#8ef0c8', light: '#dcfdf0', shade: '#3ecf9a', belly: '#f2fffa', accent: '#a78bfa', dark: '#1e4a3f', cheek: '#ffb7d5' }
  };
  function petColors(kind) {
    if (cfg.petPack === 'native') return PET_PALETTES[kind] || PET_PALETTES.fish;
    if (cfg.petPack && PET_PACKS[cfg.petPack]) return PET_PACKS[cfg.petPack];
    /* 奇趣新宠默认展示辨识度最高的形象本色；经典胖圆在 auto 下跟随主题色 */
    if (FUN_PETS[kind]) return PET_PALETTES[kind] || PET_PALETTES.fish;
    if (THEME_PET_PACKS[cfg.theme]) return THEME_PET_PACKS[cfg.theme];
    return PET_PALETTES[kind] || PET_PALETTES.fish;
  }
/* 流行 Q 版胖圆自绘 + 2.5D 分层参数化（Live2D 式，不引库）：
   layer-back 耳/鳍/尾 · layer-feet 脚 · layer-body 身体/肚皮 · layer-arms 手 ·
   layer-head 头饰/腮红/眼/嘴，各层由参数 rig 驱动转头视差/呼吸/口型/耳鳍摆动。 */
  var PLUSH = { pcat: 1, pdog: 1, pcow: 1, psheep: 1, ppig: 1, ppanda: 1, prab: 1, pduck: 1 };
  function qFace(kind) {
    /* 乖萌统一脸：豆豆眼+粉腮红+小嘴，特征只留最简口鼻，不堆元素 */
    var eyes = '<g class="layer-eyes"><g class="eye pupil"><ellipse class="q-eye" cx="46" cy="56" rx="3.4" ry="4.6"/>' +
      '<circle cx="47.2" cy="54.2" r="1.3" fill="#fff"/></g>' +
      '<g class="eye pupil"><ellipse class="q-eye" cx="74" cy="56" rx="3.4" ry="4.6"/>' +
      '<circle cx="75.2" cy="54.2" r="1.3" fill="#fff"/></g></g>' +
      '<g class="layer-cheeks"><ellipse class="q-cheek" cx="34" cy="66" rx="7" ry="4"/>' +
      '<ellipse class="q-cheek" cx="86" cy="66" rx="7" ry="4"/></g>';
    var normal = kind === 'fish'
      ? '<ellipse class="q-mouth-open" cx="60" cy="67" rx="3" ry="3.6"/>'
      : '<path class="q-mouth" d="M55 65 Q57.5 68 60 65 Q62.5 68 65 65"/>' +
        (kind === 'bunny' ? '<path class="q-tooth" d="M56.5 69 h7 v6 q-3.5 2 -7 0 Z"/><path class="q-tooth-line" d="M60 69 v6"/>' : '');
    /* 有口鼻/喙的形象嘴下移，不压在口鼻上 */
    var mouthDy = { pcow: 7, ppig: 6, pduck: 6, pdog: 3, capy: 6, shiba: 3, bear: 4, owl: 4 }[kind] || 0;
    var mouths = '<g class="layer-mouth"' + (mouthDy ? ' transform="translate(0 ' + mouthDy + ')"' : '') + '>' +
      '<g class="expr expr-normal">' + normal + '</g>' +
      '<g class="expr expr-happy"><path class="q-mouth-open" d="M53 64 Q60 74 67 64 Q60 68 53 64 Z"/>' +
      '<path class="q-tongue" d="M56.5 68.5 Q60 72 63.5 68.5 Q60 70 56.5 68.5 Z"/></g>' +
      '<g class="expr expr-work"><ellipse class="q-mouth-open" cx="60" cy="67" rx="2.4" ry="3"/></g>' +
      '<g class="expr expr-sleep"><path class="q-mouth" d="M56.5 66 Q60 68.4 63.5 66"/></g>' +
      '<g class="expr expr-comfort"><path class="q-mouth" d="M55.5 68 Q58 65.8 60 68 Q62 70.2 64.5 68"/></g>' +
      '<g class="expr expr-poke"><ellipse class="q-mouth-open" cx="60" cy="67.5" rx="3.4" ry="4.2"/>' +
      '<path class="q-tongue" d="M57 69.5 Q60 72.5 63 69.5 Q60 71 57 69.5 Z"/></g>' +
      '<g class="expr expr-talk"><ellipse class="q-mouth-talk" cx="60" cy="' + (kind === 'penguin' ? 76 : 67.5) + '" rx="3.2" ry="4"/>' +
      '<path class="q-tongue" d="M57.2 69.8 Q60 72.4 62.8 69.8 Q60 71 57.2 69.8 Z"/></g></g>';
    var beak = '';
    if (kind === 'penguin') beak = '<path class="q-beak" d="M52 64 Q60 60 68 64 Q64 72 60 72 Q56 72 52 64 Z"/>';
    if (kind === 'pduck') beak = '<path class="q-beak" d="M53 63 Q60 60 67 63 Q64 69 60 69 Q56 69 53 63 Z"/>';
    if (kind === 'pcat') beak = '<ellipse class="q-nose-pink" cx="60" cy="61.5" rx="2.4" ry="1.7"/>';
    if (kind === 'ppig') beak = '<ellipse class="q-snout" cx="60" cy="63" rx="7.5" ry="5"/>' +
      '<circle class="q-nostril" cx="57.2" cy="63" r="1.2"/><circle class="q-nostril" cx="62.8" cy="63" r="1.2"/>';
    if (kind === 'pcow') beak = '<ellipse class="q-snout q-snout-cow" cx="60" cy="64" rx="10" ry="6.4"/>' +
      '<circle class="q-nostril" cx="56" cy="64" r="1.3"/><circle class="q-nostril" cx="64" cy="64" r="1.3"/>';
    if (kind === 'pdog') beak = '<ellipse class="q-muzzle" cx="60" cy="64" rx="9.5" ry="6.5"/>' +
      '<ellipse class="q-nose" cx="60" cy="60.5" rx="3.2" ry="2.3"/>';
    if (kind === 'ppanda') beak = '<ellipse class="q-patch" cx="46" cy="56" rx="6" ry="7.6" transform="rotate(-16 46 56)"/>' +
      '<ellipse class="q-patch" cx="74" cy="56" rx="6" ry="7.6" transform="rotate(16 74 56)"/>';
    if (kind === 'capy') beak = '<ellipse class="q-snout q-capy-snout" cx="60" cy="63.5" rx="10.5" ry="6.4"/>' +
      '<ellipse class="q-nose" cx="60" cy="60" rx="4.2" ry="2.5"/>';
    if (kind === 'shiba') beak = '<ellipse class="q-nose" cx="60" cy="60.5" rx="3.1" ry="2.1"/>';
    if (kind === 'bear') beak = '<ellipse class="q-muzzle" cx="60" cy="64.5" rx="10" ry="6.8"/>' +
      '<ellipse class="q-nose" cx="60" cy="60.5" rx="3.4" ry="2.4"/>';
    if (kind === 'owl') beak = '<path class="q-beak" d="M55 61 L65 61 L60 68.5 Z"/>';
    if (kind === 'cybercat') {
      eyes = '<rect class="q-visor" x="30" y="45" width="60" height="20" rx="10"/>' +
        '<g class="layer-eyes"><g class="eye pupil"><rect class="q-cyber-eye" x="40" y="51" width="11" height="8" rx="4"/></g>' +
        '<g class="eye pupil"><rect class="q-cyber-eye" x="69" y="51" width="11" height="8" rx="4"/></g></g>' +
        '<g class="layer-cheeks"><ellipse class="q-cheek" cx="33" cy="68" rx="6" ry="3.2"/><ellipse class="q-cheek" cx="87" cy="68" rx="6" ry="3.2"/></g>';
    }
    if (kind === 'capy') {
      /* 水豚佛系半眯眼 */
      eyes = '<g class="layer-eyes"><g class="eye pupil"><path class="q-capy-eye" d="M40 56 Q46 53 52 56"/></g>' +
        '<g class="eye pupil"><path class="q-capy-eye" d="M68 56 Q74 53 80 56"/></g></g>' +
        '<g class="layer-cheeks"><ellipse class="q-cheek" cx="33" cy="65" rx="7" ry="4"/><ellipse class="q-cheek" cx="87" cy="65" rx="7" ry="4"/></g>';
    }
    /* 熊猫眼斑要在眼睛下层：拼到 eyes 前 */
    if (kind === 'ppanda') { eyes = beak + eyes; beak = ''; }
    return eyes + beak + mouths;
  }
  function petSVG(kind) {
    if (!PET_PALETTES[kind]) kind = 'fish';
    var defs = '<defs><radialGradient id="petGrad-' + kind + '" cx="38%" cy="26%" r="90%">' +
      '<stop class="q-stop-light" offset="0"/><stop class="q-stop-main" offset=".55"/>' +
      '<stop class="q-stop-shade" offset="1"/></radialGradient></defs>';
    var body = '<path class="q-body" style="fill:url(#petGrad-' + kind + ')" ' +
      'd="M60 16 C82 16 97 34 99 58 C101 84 86 103 60 103 C34 103 19 84 21 58 C23 34 38 16 60 16 Z"/>' +
      '<ellipse class="q-belly" cx="60" cy="82" rx="24" ry="17"/>' +
      '<ellipse class="q-shine" cx="42" cy="34" rx="13" ry="7" transform="rotate(-24 42 34)"/>';
    var arms = '<ellipse class="q-arm q-arm-l" cx="22" cy="76" rx="6" ry="10"/>' +
      '<ellipse class="q-arm q-arm-r" cx="98" cy="76" rx="6" ry="10"/>';
    var feet = '<ellipse class="q-foot" cx="42" cy="104" rx="9" ry="5"/><ellipse class="q-foot" cx="78" cy="104" rx="9" ry="5"/>';
    var back = '', bodyExtra = '', headExtra = '';
    if (kind === 'fish') {
      back = '<path class="q-accent q-line" d="M94 60 Q112 44 114 58 Q115 66 106 68 Q115 72 112 84 Q104 92 94 76 Q90 68 94 60 Z"/>';
      headExtra = '<path class="q-accent q-line" d="M46 20 Q52 6 66 10 Q74 13 72 20 Q60 14 46 20 Z"/>' +
        '<circle class="q-bubble" cx="88" cy="30" r="4"/><circle class="q-bubble" cx="96" cy="20" r="2.6"/>';
      bodyExtra = '<path class="q-scale" d="M30 70 Q36 76 30 82 M90 70 Q84 76 90 82"/>';
    } else if (kind === 'cat') {
      back = '<path class="q-main q-line" d="M30 30 L26 10 Q27 6 31 8 L48 18 Q38 20 30 30 Z"/>' +
        '<path class="q-main q-line" d="M90 30 L94 10 Q93 6 89 8 L72 18 Q82 20 90 30 Z"/>' +
        '<path class="q-cheek-solid" d="M32 24 L30 14 L41 20 Z"/><path class="q-cheek-solid" d="M88 24 L90 14 L79 20 Z"/>' +
        '<path class="q-main q-line" d="M98 92 Q116 88 112 70 Q110 62 103 64 Q108 78 96 82 Z"/>';
      headExtra = '<path class="q-stripes" d="M50 26 v6 M60 24 v7 M70 26 v6"/>';
      bodyExtra = '<circle class="q-bell" cx="60" cy="76" r="4"/>';
    } else if (kind === 'bunny') {
      back = '<path class="q-main q-line" d="M40 20 Q22 6 15 30 Q10 58 24 72 Q32 74 33 64 Q30 40 42 28 Z"/>' +
        '<path class="q-main q-line" d="M80 20 Q98 6 105 30 Q110 58 96 72 Q88 74 87 64 Q90 40 78 28 Z"/>' +
        '<path class="q-cheek-solid" d="M36 24 Q25 16 21 32 Q18 52 26 63 Q27 40 36 24 Z"/>' +
        '<path class="q-cheek-solid" d="M84 24 Q95 16 99 32 Q102 52 94 63 Q93 40 84 24 Z"/>';
    } else if (kind === 'fox') {
      back = '<path class="q-main q-line" d="M28 32 L22 8 Q22 4 27 6 L50 18 Q38 22 28 32 Z"/>' +
        '<path class="q-main q-line" d="M92 32 L98 8 Q98 4 93 6 L70 18 Q82 22 92 32 Z"/>' +
        '<path class="q-belly" d="M31 25 L28 14 L42 20 Z"/><path class="q-belly" d="M89 25 L92 14 L78 20 Z"/>' +
        '<path class="q-main q-line" d="M96 96 Q118 92 114 66 Q112 54 102 58 Q108 80 92 84 Z"/>' +
        '<path class="q-belly" d="M114 66 Q112 54 102 58 Q105 68 109 74 Q113 72 114 66 Z"/>';
      headExtra = '<path class="q-belly" d="M38 62 Q60 52 82 62 Q80 84 60 86 Q40 84 38 62 Z"/>';
    } else if (kind === 'penguin') {
      bodyExtra = '<path class="q-belly" d="M60 30 C78 30 88 44 88 62 C88 84 76 98 60 98 C44 98 32 84 32 62 C32 44 42 30 60 30 Z"/>';
    } else if (kind === 'mochi') {
      headExtra = '<path class="q-leaf q-line" d="M60 16 Q58 6 48 4 Q56 12 56 17 Z"/>' +
        '<path class="q-leaf2 q-line" d="M60 16 Q64 5 75 5 Q66 12 64 17 Z"/>';
      bodyExtra = '<circle class="q-dot" cx="38" cy="44" r="2.4"/><circle class="q-dot" cx="84" cy="40" r="1.8"/>';
    } else if (kind === 'pcat') {
      back = '<path class="q-main q-line" d="M31 33 Q24 12 33 10 Q44 12 51 21 Q40 23 31 33 Z"/>' +
        '<path class="q-main q-line" d="M89 33 Q96 12 87 10 Q76 12 69 21 Q80 23 89 33 Z"/>' +
        '<path class="q-cheek-solid" d="M35 27 Q33 18 37 18 Q43 20 45 24 Q39 25 35 27 Z"/>' +
        '<path class="q-cheek-solid" d="M85 27 Q87 18 83 18 Q77 20 75 24 Q81 25 85 27 Z"/>';
    } else if (kind === 'pdog') {
      back = '<path class="q-ear-dark q-line" d="M36 24 Q18 28 20 52 Q21 70 33 70 Q40 68 39 52 Q38 34 44 27 Z"/>' +
        '<path class="q-ear-dark q-line" d="M84 24 Q102 28 100 52 Q99 70 87 70 Q80 68 81 52 Q82 34 76 27 Z"/>';
    } else if (kind === 'pcow') {
      back = '<path class="q-horn q-line" d="M39 24 Q32 18 35 12 Q41 14 45 20 Z"/>' +
        '<path class="q-horn q-line" d="M81 24 Q88 18 85 12 Q79 14 75 20 Z"/>' +
        '<ellipse class="q-main q-line" cx="25" cy="39" rx="9" ry="5.5" transform="rotate(-30 25 39)"/>' +
        '<ellipse class="q-main q-line" cx="95" cy="39" rx="9" ry="5.5" transform="rotate(30 95 39)"/>' +
        '<ellipse class="q-cheek-solid" cx="26" cy="39" rx="4.5" ry="2.6" transform="rotate(-30 26 39)"/>' +
        '<ellipse class="q-cheek-solid" cx="94" cy="39" rx="4.5" ry="2.6" transform="rotate(30 94 39)"/>';
      bodyExtra = '<ellipse class="q-spot" cx="33" cy="42" rx="7" ry="9"/>';
    } else if (kind === 'psheep') {
      back = '<ellipse class="q-ear-dark q-line" cx="24" cy="48" rx="8" ry="5" transform="rotate(-35 24 48)"/>' +
        '<ellipse class="q-ear-dark q-line" cx="96" cy="48" rx="8" ry="5" transform="rotate(35 96 48)"/>';
      headExtra = '<ellipse class="q-face-soft" cx="60" cy="59" rx="25" ry="23"/>' +
        '<g class="q-wool"><circle cx="40" cy="30" r="10"/><circle cx="53" cy="22" r="11"/>' +
        '<circle cx="67" cy="22" r="11"/><circle cx="80" cy="30" r="10"/></g>';
    } else if (kind === 'ppig') {
      back = '<path class="q-main q-line" d="M35 28 Q30 14 42 14 Q48 20 45 29 Z"/>' +
        '<path class="q-main q-line" d="M85 28 Q90 14 78 14 Q72 20 75 29 Z"/>' +
        '<path class="q-cheek-solid" d="M37 24 Q35 18 41 18 Q44 22 41 26 Z"/>' +
        '<path class="q-cheek-solid" d="M83 24 Q85 18 79 18 Q76 22 79 26 Z"/>';
    } else if (kind === 'ppanda') {
      back = '<circle class="q-ear-dark q-line" cx="34" cy="26" r="12"/><circle class="q-ear-dark q-line" cx="86" cy="26" r="12"/>' +
        '<circle class="q-cheek-solid" cx="34" cy="26" r="5.5"/><circle class="q-cheek-solid" cx="86" cy="26" r="5.5"/>';
    } else if (kind === 'prab') {
      back = '<path class="q-main q-line" d="M45 23 Q40 0 31 3 Q23 7 30 38 Q34 49 41 41 Q39 29 49 25 Z"/>' +
        '<path class="q-main q-line" d="M75 23 Q80 0 89 3 Q97 7 90 38 Q86 49 79 41 Q81 29 71 25 Z"/>' +
        '<path class="q-cheek-solid" d="M43 21 Q40 7 34 9 Q30 13 35 33 Q36 25 45 23 Z"/>' +
        '<path class="q-cheek-solid" d="M77 21 Q80 7 86 9 Q90 13 85 33 Q84 25 75 23 Z"/>';
    } else if (kind === 'pduck') {
      headExtra = '<path class="q-tuft" d="M57 17 Q55 9 48 8 M63 17 Q64 9 71 9"/>';
    } else if (kind === 'capy') {
      back = '<ellipse class="q-main q-line" cx="31" cy="30" rx="8" ry="6" transform="rotate(-24 31 30)"/>' +
        '<ellipse class="q-main q-line" cx="89" cy="30" rx="8" ry="6" transform="rotate(24 89 30)"/>';
      headExtra = '<circle class="q-orange q-line" cx="60" cy="14" r="10.5"/>' +
        '<path class="q-leaf q-line" d="M60 4 Q66 -1 72 4 Q66 9 60 6 Z"/>' +
        '<circle class="q-shine" cx="56" cy="11" r="2.6"/>';
    } else if (kind === 'shiba') {
      back = '<path class="q-main q-line" d="M31 32 L25 11 Q26 7 31 9 L48 19 Q38 22 31 32 Z"/>' +
        '<path class="q-main q-line" d="M89 32 L95 11 Q94 7 89 9 L72 19 Q82 22 89 32 Z"/>' +
        '<path class="q-belly" d="M33 25 L30 15 L42 21 Z"/><path class="q-belly" d="M87 25 L90 15 L78 21 Z"/>' +
        '<path class="q-main q-line" d="M96 86 Q114 82 110 65 Q106 55 96 63 Q102 74 92 78 Z"/>';
      headExtra = '<path class="q-belly" d="M34 62 Q46 53 60 58 Q74 53 86 62 Q86 84 60 88 Q34 84 34 62 Z"/>' +
        '<ellipse class="q-belly" cx="46" cy="45" rx="4.2" ry="2.6"/><ellipse class="q-belly" cx="74" cy="45" rx="4.2" ry="2.6"/>';
      bodyExtra = '<path class="q-scarf q-line" d="M32 76 Q60 85 88 76 Q86 85 60 91 Q34 85 32 76 Z"/>';
    } else if (kind === 'dino') {
      back = '<path class="q-accent q-line" d="M51 18 Q56 4 63 14 Q71 6 76 19 Q86 15 88 27 Q96 28 96 39"/>' +
        '<path class="q-main q-line" d="M93 84 Q114 82 112 68 Q106 60 95 72 Z"/>';
      bodyExtra = '<path class="q-stripes" d="M46 78 Q60 82 74 78 M49 87 Q60 90 71 87"/>';
    } else if (kind === 'dragon') {
      back = '<path class="q-accent q-line" d="M40 21 Q32 7 40 5 Q46 10 47 19 Z"/>' +
        '<path class="q-accent q-line" d="M80 21 Q88 7 80 5 Q74 10 73 19 Z"/>' +
        '<path class="q-wing q-line" d="M22 58 Q6 44 10 66 Q16 74 24 68 Z"/>' +
        '<path class="q-wing q-line" d="M98 58 Q114 44 110 66 Q104 74 96 68 Z"/>';
      headExtra = '<circle class="q-accent" cx="60" cy="34" r="3.4"/>';
    } else if (kind === 'owl') {
      back = '<path class="q-main q-line" d="M28 31 L20 14 Q28 11 40 20 Z"/>' +
        '<path class="q-main q-line" d="M92 31 L100 14 Q92 11 80 20 Z"/>';
      headExtra = '<circle class="q-belly q-owl-ring" cx="46" cy="56" r="13"/><circle class="q-belly q-owl-ring" cx="74" cy="56" r="13"/>';
      bodyExtra = '<path class="q-scale" d="M44 79 Q50 85 56 79 M64 79 Q70 85 76 79 M54 88 Q60 93 66 88"/>';
    } else if (kind === 'ghost') {
      body = '<path class="q-body" style="fill:url(#petGrad-ghost)" d="M60 16 C83 16 97 34 97 62 L97 96 Q88 106 79 97 Q70 107 60 97 Q50 107 41 97 Q32 106 23 96 L23 62 C23 34 37 16 60 16 Z"/>' +
        '<ellipse class="q-shine" cx="42" cy="34" rx="12" ry="6.5" transform="rotate(-24 42 34)"/>';
      feet = '';
      headExtra = '<path class="q-crown q-line" d="M46 20 L49 9 L55 15 L60 7 L65 15 L71 9 L74 20 Z"/>';
      bodyExtra = '<circle class="q-bubble" cx="92" cy="34" r="3.4"/><circle class="q-bubble" cx="27" cy="40" r="2.4"/>';
    } else if (kind === 'astro') {
      back = '<path class="q-main q-line" d="M43 22 Q36 3 28 7 Q23 13 33 34 Z"/>' +
        '<path class="q-main q-line" d="M77 22 Q84 3 92 7 Q97 13 87 34 Z"/>' +
        '<path class="q-cheek-solid" d="M41 20 Q36 10 31 12 Q29 17 35 28 Z"/>' +
        '<path class="q-cheek-solid" d="M79 20 Q84 10 89 12 Q91 17 85 28 Z"/>';
      headExtra = '<circle class="q-helmet" cx="60" cy="57" r="38"/>' +
        '<path class="q-helmet-glint" d="M35 37 Q44 28 56 27"/>';
      bodyExtra = '<rect class="q-accent q-line" x="48" y="82" width="24" height="10" rx="5"/><circle class="q-shine" cx="55" cy="87" r="2.2"/>';
    } else if (kind === 'cybercat') {
      back = '<path class="q-main q-line" d="M30 30 L24 9 L48 18 Z"/><path class="q-main q-line" d="M90 30 L96 9 L72 18 Z"/>' +
        '<path class="q-cyber-glow" d="M31 23 L29 14 L41 19 Z"/><path class="q-cyber-glow" d="M89 23 L91 14 L79 19 Z"/>';
      bodyExtra = '<circle class="q-cyber-core" cx="60" cy="83" r="6"/><circle class="q-shine" cx="58" cy="81" r="2"/>';
    } else if (kind === 'bear') {
      back = '<circle class="q-main q-line" cx="32" cy="26" r="12"/><circle class="q-main q-line" cx="88" cy="26" r="12"/>' +
        '<circle class="q-belly" cx="32" cy="26" r="5.5"/><circle class="q-belly" cx="88" cy="26" r="5.5"/>';
      bodyExtra = '<path class="q-honey q-line" d="M47 80 L55 84 L47 88 Z M73 80 L65 84 L73 88 Z"/><circle class="q-honey q-line" cx="60" cy="84" r="4.5"/>';
    } else if (kind === 'jelly') {
      body = '<path class="q-body" style="fill:url(#petGrad-jelly)" d="M22 66 C22 30 38 16 60 16 C82 16 98 30 98 66 Q88 75 78 68 Q69 76 60 68 Q51 76 42 68 Q32 75 22 66 Z"/>' +
        '<ellipse class="q-shine" cx="43" cy="34" rx="14" ry="7.5" transform="rotate(-22 43 34)"/>';
      arms = '';
      feet = '<path class="q-jelly-tent" d="M36 72 Q32 86 38 100 M50 73 Q55 88 48 104 M70 73 Q65 88 72 104 M84 72 Q88 86 82 100"/>';
      headExtra = '<circle class="q-bubble" cx="92" cy="28" r="4"/><circle class="q-bubble" cx="25" cy="32" r="2.6"/>';
    }
    return '<svg viewBox="0 0 120 118" aria-hidden="true" class="' + (PLUSH[kind] ? 'pet-plush' : '') + '">' + defs +
      '<g class="layer-back">' + back + '</g>' +
      '<g class="layer-feet">' + feet + '</g>' +
      '<g class="layer-body layer-mid">' + body + bodyExtra + '</g>' +
      '<g class="layer-arms">' + arms + '</g>' +
      '<g class="layer-head layer-front">' + headExtra + qFace(kind) + '</g></svg>';
  }

  /* ===== 宠物状态机 + 参数 rig + 渲染器可插拔（二期 Live2D/VRM/序列帧留口）=====
   * 状态机与渲染器分离：machine 只管六态与参数，renderer 只管把参数画出来。
   * 渲染器接口：mount(host,ctx) / setParams(el,params) / setState(el,state) / destroy()。
   * 外部注册：window.TingyinPet.registerRenderer('live2d', factory) 后 setRenderer('live2d')。 */
  var PET_STATES = ['idle', 'working', 'celebrate', 'comfort', 'sleep', 'poke'];
  var PET_LINES = {
    idle: ['陪你创作中，有事戳我 🐾', '今天也一起把片子跑出来吧', '盯着队列呢，放心'],
    working: ['⌨️ 任务开跑，我帮你盯着', '生成中…我数着进度呢', '机器在干活，我在陪跑'],
    celebrate: ['🎉 成啦！快去看看成果', '🎉 漂亮，又完成一个', '🎉 撒花！这一镜稳了'],
    comfort: ['没关系，歇口气再试，我陪你 🐾', '别慌，问题不大，我们慢慢来', '抱抱，下一把肯定顺'],
    sleep: ['💤 我先睡一会儿，长按唤醒我'],
    poke: ['哎呀，被戳啦', '嘿嘿，痒', '在呢在呢，什么事？', '戳我干嘛，想我啦？']
  };
  function petLine(state) {
    var a = PET_LINES[state] || PET_LINES.idle;
    return a[Math.floor(Math.random() * a.length)];
  }
  var petParams = { lookX: 0, lookY: 0, headX: 0, headY: 0, breath: 1, mouth: 0,
    earRot: 0, lean: 0, speaking: false, floatY: 0, squash: 1, dragRot: 0, dragRotT: 0,
    phase: 0, pokedAt: -Infinity, blink: 0, gazeX: 0, gazeY: 0, interest: 0, joy: 0, tender: 0, focus: 0, doze: 0 };
  var petMachine = { state: 'idle', until: 0, since: 0 };
  var petRenderers = {}, activeRenderer = null, activeRendererName = 'svg';
  function applyPetParams(el, p) {
    if (!el) return;
    function put(key, value) {
      if (el.style.getPropertyValue(key) !== value) el.style.setProperty(key, value);
    }
    if (!PET_FACE[cfg.petKind] && !PET_SERIES[cfg.petKind]) {
      put('--look-x', p.gazeX.toFixed(2));
      put('--look-y', p.gazeY.toFixed(2));
      put('--pet-body-x', (p.headX * 0.35).toFixed(2));
      put('--pet-back-x', (p.headX * -0.9).toFixed(2));
      put('--pet-arm-x', (p.headX * 0.6).toFixed(2));
      put('--pet-ear-rot', p.earRot.toFixed(2) + 'deg');
      put('--mouth', p.mouth.toFixed(3));
    }
    put('--pet-head-x', (p.headX * 1.7).toFixed(2));
    put('--pet-head-y', (p.headY * 1.3 + p.doze * 5 + p.focus * 1.5).toFixed(2));
    put('--pet-breath', p.breath.toFixed(4));
    put('--pet-lean', p.lean.toFixed(2) + 'deg');
    if (cfg.petStyle !== '3d') return;
    put('--tilt-y', (p.headX * 2.2).toFixed(1) + 'deg');
    put('--tilt-x', (p.headY * -1.8).toFixed(1) + 'deg');
    /* 真 3D：浮动高度/挤压拉伸/拖拽倾斜/地面影随高度缩放/高光随转头移 */
    put('--pet-float', p.floatY.toFixed(2) + 'px');
    put('--pet-squash-x', (2 - p.squash).toFixed(3));
    put('--pet-squash-y', p.squash.toFixed(3));
    put('--pet-drag-rot', p.dragRot.toFixed(2) + 'deg');
    var lift = Math.max(0, -p.floatY) / 7;
    put('--pet-shadow-scale', (1.12 - lift * 0.16).toFixed(3));
    put('--pet-shadow-opacity', (0.92 - lift * 0.3).toFixed(3));
    put('--pet-shine-x', (p.headX * 2.4).toFixed(2) + 'px');
  }
  function registerPetRenderer(name, factory) {
    if (name && typeof factory === 'function') petRenderers[name] = factory;
  }
  registerPetRenderer('svg', function () {
    return {
      mount: function (host, ctx) { host.innerHTML = petSVG(ctx.kind); },
      setParams: applyPetParams,
      setState: function () {},
      destroy: function () {}
    };
  });
  /* 毛绒连帽（AI 生成图切图透明化，图片渲染器）：整体变换+表情叠加兼容六态/转头/口型/眨眼 */
  var PET_MUSE_IMG = {
    mcream: 'data:image/webp;base64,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',
    mcat: 'data:image/webp;base64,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',
    mdog: 'data:image/webp;base64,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',
    mcow: 'data:image/webp;base64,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',
    msheep: 'data:image/webp;base64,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',
    mpig: 'data:image/webp;base64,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',
    mpanda: 'data:image/webp;base64,UklGRtA7AABXRUJQVlA4WAoAAAAQAAAAEwEAPwEAQUxQSC8OAAAB8EZt27Kn1bZt+3FeJAQiSKl7A7OC14vUfUDd3Y26u7fTqLu7u7tNxaWKW3GHGOTa9+1HUmav8zxy7bl1RMQE4P8dLtJaIBCR5gQARKQFk6YQCdKSSSjNIREgiEgIqKzKJQCCtEgSQoKmCQBIsy0TsO2VJcjt2AnN7vbtu2ujfKe2AKQFatpl4MAdcijbZbdqNCtNW5pQuu8Lyx+98p65bxxWXlZ1ys3fs+buK5+a/8RebdtAIC2LJFWn33TVm7U18+656tFFq+4paVdWVlaCpiG0JEE6PT2fzS/56otvakhlszO/vr0dQssS0PeLWq7prC++/OKLbx7bsXfvvhug5QwBwBErqVRVUzZVI1XVlMz/tSJJktBiCFB2J03VzExVzdj84kULl3150YEhBGkRsNmZ1dXvMc/mTVWNv23Khk9ff28QgrQEIhLCQR+vNOOamjY1NvtNFdAChLD+kTcvnDWrxljYt/fKIbUSQgjSRMIaSyqabjiev7OZmWrDI8f3ggSJHNCvloU2VeWSszvnCiHNh6ZoNpRUBfyHIYQgIlKIyg03vubZ12vUfp81HP3s0YBETFCy54HX1hvNCtLUWPNuJ8jvt+a9Dhk8+MCOqL4IXQav6QFVKHjAZVN/Wc2Cm5EfDe4DkVgJZMjSfCPTqZy4JX5XkRBCmw6dOnXquP4V9919zz13j7fVjfWv//mlUUPfXd24hnWvDb3n3pu36NCpg0gQEfld/kKaaqFolm+0HwYgiZSELa9cTmVarXbMJd3kPxFBs5t+MXrEyJFjG9mssYA/jhj5r8PQrDRdI0nkTsszpcafBgASJVS8QRpT/Vwi0oyIhBASQEp7XH/T9Y+sZrN5VVVrqqqmamusqmokOf2OWw8ta1+GpkHWAMBfqalR/nBlF4T4iOzxySIa05znS/gNCJp26nXGl9+zqTVlCs1MSS74+tsPBvXerk8ZRKS50L33MVNoaSGNdSd2QnyTio+ZduWYnhJEQkBOqs+/6OIhLyypJVVVmWrTPEmuWLx4/sN7JICEEJLk2JlLaphqa6x5dYPoVAz9ZKFaysx4jiQiwFbPvTOMzasxi6ZqbPrr07tshmZfodFS1fSZUkhMBB3GMYNmZyIg7HP6FyRVVc2YYTMzJRdMuOrEU0455ZRhpky72Zw94oKy7mNV00f+++nnn3txDqlqjKMZs6y8R0JEAnafUM8MqzGi9pvZsKFI4iGofJoZNVVVY2yzYxzZFRKR9SbRslFkGu3mriLRCCctNbowr08BEgngaaoPjPPO2yxEosOZw818QLLxxRJIBET6L6EfjQsHI2RPkDxj6gcqL4pBwL6zaZ6wIXG4hEZP8PwYCHqPo7Y+4FVnDJEkc4IuN06iueJSRHC9U+roSuP3R2yYtYBL61ebK0hO3A0hUyIl91HpS7UvSiHZwo7zzbzBr9plTTq+THXHZ20yhoCr3WH8uU/m5AZ30Hg9QsZwvT/UrmuN4G0QaW0wTuyFrF1D80ddv4wJthpHc0f98SFrJV9QnUHm7yhBxspeN3OGceWOkExBsNsSuqPx0jaZG+APXXJ+xgRtX1LzBu8Dslb2d6ovrH5cPwRkvPQv0+lK492bIvshd6GZI5QTtkfInmDjv1M98YaIREDwuuXNEW/m4pB7yxFmyw8VQRTeptENfLcDYgDI7qedfPynZh5Qfrc5BPEcSvXBkwixkJALt9flrfjTxrr7RRDRdc+qo1lxZyQvW18QUcHuCxpY1Kuy4fFrtkBUUHHinsd++0ODFW/kpJtLAUFUQ3ugfLvZ1GJt5TO3bpMgCGIrgpKr62hFmXHW5gAEMRbkrqot1n7dMgREOqDLT7Qi7Q+QWAn2nleszaqOVsDOE2gsyq3+iiRe+y+wIk35nkDiJAHPUIu1if0QIoWqD4o1Ki+ROEly4EuraMWaXYQkRoI2H9BYrBtHbg+JUvKmatFG45gdITHq+CmLOOZ5E0J8gpxab1bEqd0oMcL5VBZzvBYRkpJ7ir2nK0RiI+HqWmMxb1yxN2Ij6DqexR3N3ihHZAOuNS32OKYzJCqC7j/QWOwNq4jOHvUO+HVviQvaPZE3FvvKoQgxEXQeRwfY++tColI5zAHG1YMRorL9FBc0xiXgr1S2PtxjrRFD6YLVh8VE0P45D9Ds3QpINAL2XUHzAJceLjE5KO8CKp+ESEQanWDfbBaTA1b7wIzHIsRC2lyZNxfQeFsikRCs/xONPrSVFwWJxi9uUL6fiMRBNp3gB3szGrh6ldELfCsSgm4jqK0NAafSrPWh32S6AlEQweNULxhn7YMQBWz4pR+ovDgOAcfTzA92TixOcAWHlkoU5ERPGOf2hMQAR/tiUZ8oSPkjNDpiQa8YCLrN9oTy/jJBDLrO9MU5CK0QF0gcus32xfmIAaT9g764QKIQcAzNHHEOInGcJ4xvrQWJgOSuodERNdvHQLD5JF+8u3Ycus7yhPJcBLQ+XCitEeegNeLh9tLqYFzYGxKFmc7oE4duc3yxtG8cNviHL8ZuEQMITjNHKC+DIIIBJ9HMEUMQ4rDTBHri/DiI4FGqH2xIJLDZd44wXhCL6n/4QTm2ByQKgsfMEW8gFvIC3WB8OSeIouDKiV4wLtxDIoGQO3KVG6ZuimjgYKM54eYSQTS6j/KBGY9FiAUEQ01dwBWHRCTIvXSB8rV2kGgI9phL84A9CYlJydPqAj4XEwTssZJW9Bl/PQyCeAr2aCj+zBrPhiAqG33mAOYHSYgJAq6lFn02e1dERm4p/pQPJpC44ALSijvj1J0giKqg0wOri77hlbGBoPsiWpE3qnN8kpNqWNwbh1fFRlD6GbW4oy0+OScSmS3H0Yo9zt8FISoBV1FZ7Js90jGRiIiUPewAml2HmAoGLKY5gKNO6xgRtH/ejA40zu0GiUUIncfSBzajq0QDOHGZ0YXWcA0gcZAdDvuITlCO7iohBiJ4jI1GJxovRxSCrPuJKd1gk/aHRCDByXkzN9A47UCRzAm2G0mjI5WTtoZkSxJsP5pGT5rmb8xlDNh+NJW+NP7STSRT650xkkpvqt2MJEOCXWqpdKdx0p8rIdnJnV9v5g8al+6THUHHYTR6NM8XSkWyIh2HO8Vs8X4IGQG6jHIKjS+vI5KNtj3+Wm90qnEoRDKx1nCjW5W/9EXIQtWe02huofFWSPoCjli42ugYW3B6Ihk4muYZGpcegpA2lP7ZjK5VvlIlkrK2O/1K55itPCBlQY6e0kDvmr3TTiRVuJzmHtriQxBSJNjjR3OQ8tUqSGoCBkyk0b9mK/cPIS0ipQ9Q6SGu2hvpwc7zzTxErn58gKSm3ZNq9LHyKRFJhaByFN1kjwHpQNstHcUXu+SQRsGAH+vo5+VfbQIpnKD8MTra+Oum6VhvgpmjbP5e6dj4JzqKyldLRFJwzSqjo42LDkIolAieobrKeH7hAgZOo3mKaudKCo6jOYvnoGCCs83oauPn60MKI9hwJN21pGfhtpjlLVr9tQIp1Ax/cXy31geaXYHQ6qC8pmDVLrtWCrXxNI9dgQLJUUs99konkQKIhDep9LZxZX8URl4zjy3vVxi0f48eW1GYgKNW0DzWv0BDqPTYTgU61xxG1h0rhTmLNH8Zv65EAQWb/p3qsX9XQQqBV3z2r8JI8obH2DAkERQivO4w4/Id0ApRu2uhXnPZuC0L9Za/zHglAgop4S6auzhiM0hhsPaLNGcpP25TIATsu5jmra/LCiVS+jzVWatvyRUOj5mvlJO7QlCwJ5n3lHL2EUFQaMH+06mOYt0xEBResN9Uqrnp16e6SBogGPio0snKJ3MJ0hmw5ec1TsrbExBJB0KbimvrzUNqfFhSA0H3BTQHcdlnO0KQGuk9T/Oq5hurf+foCqS6w/5DVpBm5hazPF+sQOo73v3c1/TtosFIJGUhCDY67ubpDU5ZNXv2lJODIP0iQNJzGM0hVn9b162qE2RTguD8WvrT+PMGyHJAr6U0j6wvQbID6fKmS8atC0GGA86hesPYeGFOkCkZQvNHw74ImRJU/5vqDOXbXSAZw5sO+TMCsi25Z2juuEsyh53m0tyB7FXP9obxtgis940zjD9vBckYAk6hmS/+1S4GJ7hjQq8YHG/emD0oe4INPjd1hLHhLAgyJ3icvqjtFwFAtrsn74o5O0YhYN9VNDeo/TUnUQiHmid4AwJigJ0m+8FYc1IcIHiQ6gXWXV4iiGLApQ3mBOPC7oiEYP3xNCfY/N6xACo+MCeo3VsmiKRgUD3NBXmejRCP7We7wLjskmqRaEjuLqoLPqyEIJoB13vArO4IJIjJTR5QvlclEhPxgHH5URDEBNd6wD6qkpgkyYYfFX+mjUchIKr96mlFHxfuGhGR9seeObSBxf/i03OQaATZcBKLf2PDEMQwCAAJAqz7k6oDavtDIgAIBMDZT7+w1KzoU765tkSg3Z4bA+g6aNBIulB5LQKyK6GJYPOp57dbq/2t1tCYVx/cnOSCZKZZCdJ15ox/jfj3r/Si8lpkN0iPi9YSANhkBpuaOcH45VU3ntcxI4mctGgbqejZp8eguaZmRl9eJ5KJNjjx1+7oN2PxgiVKZ5o28nlAUiey6TNvjKj//LXvlC5Vm36opA/osZzNm5lDaPx5c0jKZO119lygSlWlU81mbi5pq3h18tQ8XWtcPAjpElSNoHuNkwcipOzfNO9QeXHqvllVU5snzTxj5yc5SVFh3YC4/nc7bZVga8TS91sfjCO7tDqY6oiOkTHSrHgzMyPJcZ0jw8a8WWOxnm+yZMSw0c9WxobMs3i3/Cq+t1aHjhUSmb4Ddumzbf8BRfouffv03nYztE6KSGyS4j/g/70LAFZQOCB6LQAAkLoAnQEqFAFAAT49HIxEIiGhEslNrCADxLO3fRCLsNDJW64TwmqtVLiM78AnhRluw63yrOefPrdYH1Z0ZMTO7VfO9Pe4U8Y71rvTV/ifSA/gHW0+gB+s3Wxf2rzeswz/Cv9Dfmf5ofl/yQ/b71t9Ffy32p/J7oqxQfnf5k/b/cBzW8Av8x/oP+Y/MrjmwEfpv9f/3/5tf374DO6nqJ4gf82/qH+c9gf+3/vPLp9O9gL+Z/2r/W/5T94P8f9N/+t/3/9p+WvvL+uf+r9032D/yv+j/57/B/5f/xf4r////b74vZv+5HsafqZ9+Zjx/0Clbne3IT2fcZrYd07pQtk+6pC4kXAkl0q/bzmxXk+6cAkQRPrKW4H/IFhJprofrAPRNyi/wVZN2uCdiVzWwy2/lvmRnHGWyylQRrhrTAB/pR18t8SJh72gQKyTfpHuH/rj16d9YOBspGifjum/JbqN/ceMKPWDMysog2uXg2dU+A7v/iCHUaqXk45KXr+ra9u3nd7kEOXY9EdfOA/o4LkUXEhYpq251LiDs18Ulihgz1WdrpFKxgTputQLsHRlWa6LSyjeo3ch85txzejKQajz0bEgTGZm+TIPuzOhbEM+8m9mS9lh6Vp3xdZwhXVxzuYZqZ2QNdRTkvN46FTO4KdkfHtVSZUFk2GhOdcFyR1eje2R19O/g1iI4aiodF+IY3Y1YxKcNxpTmC00fmG+9GGqjfKTovYTXcH2eL1hcvcoDnXMgabwTXadiUnU7TmK6WurHSZw/9ZPjiPXUvdhzOuen7yhE/mXCSM7Q+hfo14fCPlIxOD7APdpzn+FNTPa/rV2ehPOfyKNM0VZoPrylEdkvxhDR4oDjkSOxC1w1KctPfs4d0x07Awlkvip/cGCjOS9w/fm99Iola+LDVjC7pn4Dz7c+aoIYXcMsEWWZbYsu0DuG+eJpDIpTNaTMIWxkQ2JG+Kg5G8IDyk1cyC1wRW8+OXoU2RdpmOS8pgV2hEHmHYm/zWray4lKnmVb/GZsEWRChSm3sr7ywWNFN6oMW8o7qm1FrGNhRGT1yEIFWKJhCeeDnR3xDsni6e0gqBw9aXW6iGKiK+lYgDTvlppMyeR/Ux8aicjZQo2gtuqqz27kGt/o2EiMmocXvIv6+uA3oZjnycgVp0LmrwE/X1KsM6enmtZejWzxWRUa4EF4O8gYWSHqdRRjoyF7cloPdo1S0JcmjLqPTH9fJZCsVLo2Stz7sqQhBP3uiU9Vww9800lTQyqVdPJBQg2IHtMZMajqbm+22pjGsvZWSxufRS7waBy04jN/fO43DNvw5Ji4ymL88Q1ECOpHsl2JoxjxYzCHPYl/s9bqW8unUQOygvtLnNy8dX8MqS4lPVnGQ84aatu7Q2XsXEtMCW6GxoBho1Lq8yYbRsNgidLmXhiHxRqmhQSILSOLT3Ns71Gy6t0+zFg3ENCstbpIv6GsLO0cX0KvnaHvqt9Jb+LjE981Ll8s5nCeIUG0m4uhLcTu0ik8AWz1rYb6gyW5/sYSdq2kQ99OBbaGkx38rKqYt50DTtoQXOQm3UQYyUZ6wO5jNaflBx1tzvEiWsVktzdHniGNbBSrq6eP4qyV2zCFGm2WVKos9+dPawI9MUX8rqU9+jDcqfYHKCwoJBJchJAmOCAXCvg1KIZFPYull2e9FQ+lNW/AFSEuDF/NE9LMWS3OXbT2Cfm5sLN8Kw4GXbEUFTf/O/c8MPX6hJNexKnUU3bPE5U6XHe4GB9ZlxuuNtxXEHetwi+EMksWMkWZ+1tG/tnRbZK4CfV77naWlgd+XERZP23ia+zWSZQIi1HJVd6WVK+Sm2bXu6FzMQk5oax40OEae4ztxaxV/U5WUNb5KKslDhD6bBlwqzQQf+0JaYcu2Uxt8g9fgeuO1LqqoQfGfUB0qap7tv67pasvfaChSvL56dcHtPec1kESrnHhWEn1+jfh8rk+bgn6r0t+y5wHb3LtMCn6789TVlI7IFvulPvEoACAAD+7UoBWAjcbm7e+UYQ710oYc2idPWDyUA3tfJzBaxxnD1jMeVIf1iJrjIfZFg5f3PvlpFdvbIa45QTPbmIlxUKU5g+cLz58rJQW73swzCKeqpoFpP+747D9E6mIng8AsgHvfp6LemsMlJC37fMe/ePdr1iE6t+tQBS3k5FfJL6JL/YQdGibAvr2j+0ydHUQwlkCPuCIoz4RStfAAcP01N1v6cnQS9eG4O2orJJPWfmTLcc7lNS/5ditt0qbsF9cfrPkXryiZq17xv276BI5urnUuHT3GSPwj/kJaYwGXAJEHBhKNYi8bGj6ow//xivqvQ9yNcAxpn8E7G/HaBLEctTjSH3zYMO+ehf+JKALk379N541OrO0+0PHJYAOXbTEGdFZo3aqCZdhr4hspiPhXxZIlbz+i5bT+WmrjyXRmF+1XtDyHBN62aapqesF/Q9OC+ZR5Uv92VVPwhMsPKwcVQv0lcmoJEKHWLOOoooRmGwHq/x36SHCsJb3rox9F+nHU8N5K9tPlgjMbNZZFbC8i+LeELW0QO+UkafwqpgcnhKjMHDb3IUxtqfQOpD+6dLjI82P9Mb2R1VmkXpfkycKfHeD71E7dGwKGdUwGloY2oFTvAWwsG/GkoW9Mlc8xG7q+OANyfsfaHVgjpjbApzSRn8jb3mTtEEp/WddguYGg+Wt7PFoFNf1Cy/ZHGoeiCiUv/wnGP/i2Bm00JCspkPrpjgQNdwRdOGAHS/G7anbfh9/V4g22HN6IT/Xx4fVhJmQROJv7LblEkiP9jfnBIecJMZOyrTfz4snK7/eYBe3ct+xfD7yrVYzta5d3LabfTCh88IbNVkZ1G7d9bHJ6VagO6ahyyKCchZPStIinrRvRGOKUzLYTHhgBW5rXZxvvjyg41Uh7Raof+wIB9JJoOZAQLpyTUwu2ZgadwabSH9oiihtNY5BTARjpyM1j+fH9KY2bX7Uf0ZmTIkLP1GOOO7S2/oW8HEWGcSj5HSTSlqIjipgp7rCiWcI+ixmrv7t/7sHhcBcFkOAGln0gq8JOQr4fDlx0yZk9JGp9QkwZYEoF/Dcmxhoxm/i7IrW6/ptxBTwTS4HV6q9L4K3L1sDDDx1u8EjCyrCtjmcL3VH64Utj6Kyjsx2zhPty3/R3MkBPx8gz139cPpAMOM+Pu5tSjVrMBL36ifN4zNMEPWzcA9IihgZ8kmqtXv2E1VX8kwnc/6+QiyAwNcZtnuD+EtJT+sy33IsiX3lffxzJV3ngRnh7jTA6Bv24KdYbPl5Qs3vM6NsYl1xylq6KaFpsP/4uN9K5G8iWBcceMHUZqvAAATOkwdM2bcOOHTN1t1Qa3gTJyymS2WKLTME4xzTCeK30dbZWm3llUrkX7gynK7o7rjdYr+foOGzf2CHutnB8YOM+MWMgC8NlntJHHbsw+nMKdiqUqoTUjBdCOVHCNM/YjTNuWJH1hgi8IwHXblE7T6my80ogsSo8nVqW7u43XQGq2FiPtHm6RCh9FsVvvw5/M601BKovuN5PGOrps4k3T32C74aG4k/wZpSnbRyPUAeua88eP8Qj5kZqt9mYie2f9Dl9erlvtQcTb9XAeXnzfQoVmCAolKT60JySECtHv9+ELLud8IBNhOqjfudBqMWX7bA1pyVurGAAUrxoljrLZOr/DTQms2SKV34m8NDBep1/xQD7+/7QlzGSaTOTh0H9+mhC3aFjBLhEw5NmN820k3VgEgJQplgIU07fMtIGVNygKAkqwCXHxSQJTeWtSUQcivp2BRNkWJLED9lMmj1pyVF2GQXhTuJV2xCSLA0luc85oOhKl0GxD04f7zJq4LzlGO3AZFBkfA3DTklTPVoDigxBdaHDFdTRMWqVxNtK/uzsBq8aeqI+aQ6GICa49VBpFKn5dHNg05gxuRTRxd8Vwxr/CcGpQrBjQynO3sLbR0fqNX60t3khyPPx2pcpFpl0Kp4AgDeJJ7i7GOpSXl2yX07KczkMxPgU2tS4+nvkWWr4VEOPszlk7nKN9flYuigc2v42przObte6LBAOcxdIesF9Z3/raUme7KgDYMd+Aj2A4fIl5q+PjtA0rgrjne9Pz7+te3emOTMqazp28O8k7aT2Vqm6rk1At9T429YpcrvcpJY43w2SxZ0UoFldb8shlt83Wjlwu2R+3En3Gjafzk6csRvCwqgIJHaBdlmFU3KUYoej3cSMVmxz8V62YMXvnLK2fyfIN/lud17w9+JK4wiIlxV4dLHn1ANfZwAXRBDqwhWMKDTlXs75yc2HaKcjMtNZmXeaYJMfcsQA8/I6hEfME2cnYaBAiXHzLlLmO/yhfaEjEp2Bftt9ixxPqF9rntmfsMXswuUEVIERGMHRFHlbvKCxDxDgMxqNVHdE6rydP59kZD7g4WGoec2TIja8ozEwHBPyeFgXdeuDi/wLftuYh5Mvb7dNKTD7VFYKiFNsRF2IIMhx16TuUsJ053bNx2uymzVe9MwE90PjXmaGFjIy4JNKioZmu6XUR+N9ZtUSbmokfnh2YTzEILZO/GbLcrSatyU8qPXUT2Uc0FA+gAfUcjA8PFhz781hekDXUgMatn2ITFRR5waKUDuVTTk20ywKU5qkS94SMBntKUJ4+Fad10zOmU+dSziNnUsBbIis2HFN/Fc18DsRok3Ns3IiCFEe1dIGHS5od61YO7Y5gOmFfuxqps26TH3ZmYQ/mzHKGDc/AW5Ys7KivLtXZOaIzK7ofCpOPP3ns2m1fdpT6ox4qUw8JCRsut7BsOZNe3Zng3Sapqr6CGHHS7O3TQWjT68l8w4oS2xOPA6YupFwUeiOwCBjbqjCQNB5Ff78FMiCp9q5+wDDdo+tq3EQqnVG2t+ekWR+k2AwE5aRxqi75WmlhkAUC5J5ERNgz5quKd54yAxj+Lk2wDlmEvRsVl3lpPhW8ZNKk5RCTJ/RIMBth8T8l2COUyigek3Ub5E/Un/8KO58Z70q5ZgpCaO8DHJwZ+tdx+x/K8uj8zFcw0ZV23q48HlRGx4Rk39G5gax+jK0EPME3ZQXOWyHEbbWWOzCLJF3GKvg0m+8ogdJCD9p7dKpw+8qxeIPrVsVIyd2tTQHHMsIA/q/UJOclgUNSaRiNmJtCLr//Y95NsWSK7SVNamsDvSzKbHV0OoURl3AVSRvynY+6bHt+s4ZQnL/ubTVRqYLboM3G8Y+rZ47WGZHN2efCrsMJ568KlE2IbxTLJbsMrFpJB+R7iYL21/DRznJROgvbBZVGg6mk6/CQ277TM3/JiuVLnGikHJ03bsk2xO4W9eDfbXmSsLVb1Fmaf7obg1hN6V9Oo8OX5ZdIwOLN0P5g4BAIK5yKzQ5Y873us2MNGj1Cw1+rMXsNttVbjt+UGvw4ElFQegixFjNFdUpsV1NuipL45rsOn3Y01DKcpM46Ri4oxR+91menZVxsRzVmuw8ButbVKoDrSQoHzqyaAhmGjHL2cSZN8a864db4gj9TAExQHMeweH7E8JW3lIY5aY2G+/7uZVKxyl3oNnpQ5JUnnEXXclKcFTfbw8zgoNz0Q2XErZpFm/KuTKc638JPNKni8CYRadeNjRzXUWaB/QPfiWsExEcV8/SNVFYOw0ZcdoA9Vg3w83nIfYaASvd2V6YTlkbiMx0unt24uAkVJ9wImNirGbgf+myV+jdQxtuccH30doDQDP8bm30u40fJLL5K33yZdK2s5x9pc8z8MlqPNWJVOMygnwOR5tnjdIDZUYokAQPR+SYt89kWMg49lNy0NHiv+Qcb0OXChsIzvq4FuRPVOaMykhZ1y9TUpccn1AKt8RL6eScslSqqur/VXLiTO/SEz2Wv9oMt4nXQjiXLcqy59UlN+Run6lnMUNQCDMFKu8udsZ7J/QqP6m5A1Ux85ziFh4vFIxoKEY66gWCaYRywa9X5EuKQXEdtIywzkfnZARQ7uqkncO1KdGdQoMbNbABJNuAK7roI4LT9r4uCWC9V+zyDIovbLUephwu8cq976B9ZAJ2+PkXDiJ0iqJ9DYgJI4LjsHy//ytnCPR0cPZ4Gp9yS8xTTLzqNZAG32/j0IgAFp8DgOpF4sHCfzTdmtMh0rgBLrdLqQtLb/aaiChwK9JRoQsZeHaqoazxLD7Vm/z6iyeB3H+w7FoUTcmN8OAkVEBpovakYtuWQYV8qKq8++ewNxApu9Yt6xnDaRgTGcMYgyIQv/3TpvdRlimgCDnFEBlWq0FruXzKdOcI12ahzzTbcIelMcpNBaShoefAYjrS+SNe/oHrQrdAk6mazbHSSj1fNI8wBg4l9HUwT5xBzA74b3SQysl+M+vpwK4s0etT0X4njZ0Z6mOUPIdooHFzlY9/I6g30MYuXnaysLpihx8iC2t9+9tCzIVMHaiFloR+Gjjmog3Sd2IDTxHX6FqDx8U6PSkN8ObDBNdSB5ubjpJ8jvPXavslF2bGMaHvFYtk3uobXOImlmWLHPSz67Efnp/qu1sCrjBx3kO+duuFm5+WonV1ztgS6d7Lo9hi/K8VYiRvu6dIRtSFU+Gdwv8WKx2kc5qzSPr9QgKFLQJsqblV4ZKB/dCXLt7y+Kik0jt6nnl8Vo7DAAKDqlR31LeNIB4Nqp7dr88I5iZ530ONc+iltWdJDO9vOpNLVi2+Hbylest6t4k7zBbYX92Utbmit4gufnj1WuNjPZit8nJ8lDjtIs4q56x4aaS2i1pT9nx6AN2S3fdCyRSykXSjSmJOjt7FhHZMAu96bMEjBJN9KhysqPDRLbTTQ/Dq3i/Vztk1rla4pyZgwQogn4c5GD8rwQSFj1+wRcBTMVw4kwL4E+g0aiaUeeGwy7hVRJ/aRj0lKoCyfmOp1+FhC7JTQNSgsjFLtgAXm41SQJTsRodSbzjJQDrHAlqKXj867gbQG0nIuYL8Qv8fhqoFOj/PAC/HTD2o6yLQYFVxkhNq8T/xnUsjThfj7+ycJjJr1XJ+4yxbESCvjCz6dZsl+S0EMbMlVQ596iVQFvSmpozFMueh1nck7Gv0WGj7Xkt0f6tLmRlc9T5VoDB7NfMKYwM33MFD/kcCetQ18PsTv6DIJG+NpmXJeu04Cl+aEUDTKxed7Kov1UGgRH+3bfkLAZrkA9zvRSFL2kPDy+BtYMiL/sniDuwYvyD3DnlX4rxJ8mTH49iU1ZsME1OpRTIzHNhjYP/b3Rw0r6Ew5YxQGh+O03YC8aAju3FMA/PI8f2WmBlEYJJsTzlAJx0aN9qotK4YmGejX+WRs6jZTg2OjhqsklzGgcBwlvauSc9MD0w1O6mzsn8w2CuD3I817mpWcXrXG5as4iNfD+gfSet91WrXWsgQFrGSFd2IEvvLnU9gEe0/JY44ee6x++a6/6P0Nu72HlscVwJ6dEsGP+T+a65DMYcRYx6YSNnDSSggwuVWGgib6GbDxCEj57HcAp3SOGdE07v0AW8yfkREsKbceK5m0F5Mqt5E8GDAc7JmssBi+igazbI71LXmOkGjnJPur5+41QfVLK3o71XkICSgf94yoTtQVJBZcYmAA3Us2npHtPrZC49t1Nz9e7W+Jglj9wQrfkFy00XG3PMru+tS8iabdN5LvaRNfvBW02POQu8aFtwUkJdLjRjrnt+8KAP8jk7Ynbk8Y6BuqSGdh31MrdXIQp1lQgH/Kt9X9sdKEtM5SoXEFLuGLTgGc0skgpyrlkfNz6l0fOPZfFlqlMYAplQufzrnvknzy/8+O8Dre6Rf+eMid1dhfbC9GP//CtR3OiBQUZE4l/xijAJLgVeb7+RU4JPUKk64PIuHbiuKlZMCcEVRzyrYW49wNTrwOEm+qRPop6tol+o2KriZjYZJk+V2MGvLxm4KJwohRfK2mFLslb54LZ9nxhOBLBzgzxEUDo6rstucf3MOIw4rxa3Fe2oys9TXSDId+963S3vSr8NRSp3jEZ7szrYolR7sFtYnVXzIKiy2ZGB/BpzKFlfC8kKlXnx97YoGKkecKMlfrQhYeypLyme9qJj/upFkTews6rGI38JZGNeED+F7hyfIL+ux78OXXQYPKEFhbqC6pzTthjiy3X/orCJcDcQ3deuFrQuCnGTbAF7wEttRL6e67rin5JARV5VDNnjd1Y5OINRGKWyj3/UAhDTTca8eqhgp7weiKyntRPF1J+kFlVsJhAHSsIng0MNrpq7AXi4BR1t/yfOvwcnj6WVMz9b4yCz2fDhgaLZEB8+9dx/jgj4cqkldVHR/KxfkDuHi+ek/BhJ7oRlhMgYzXUqnpm/yKcD2Q4OpVF+ZkEIUJb9A55zcAb7mIRjV778JGs8/uNms9hF9uOlXBJYHkPFhEyaPNVL7jozNXuTTzjPVo01OTyFvmUfQghA2D3KJ3N4KLKLxF4/2Lu2N7UZKgmzl9UO6b6dO6d/Ytm2uDCDvC8eE0UtttrytNBqHOj5zDl94ClckuSUmnmIHyUUPwz5qs0+flg0gIEC/V1akHXPr8e2hTxPRvkLw8cpciWkI+pNhpykpm3FvK/VBRLifCzngtXli2zCCyLpkS7VdF/cM64sCYdny7pR9dxH7yNb6FjNtx9bBjdcWjJyNLrGmsB7P3zZFGdtpRiiHoqNseqBtLORP1uQDkMyAe00QabaMBHawfrxdbUdCHT7YV0L6Izy6D2GvEUGTiR/LsloMqNNB+wlpc7C0F3BIdXyUTDunIUTK6IIqMC5MuTpk7DkUcRg/JLBvJgZC76phZ0febfEu0kLU0jbx9UhgEqXvWVlih+aNeE0gGKYxTUD5g1ePsxMWZzRLuoCKxs95pmHgvVIypYUHFZQvpZPX3z2KAF6pQY0UABg6YVysYIOEKXMNR1jrMSd1C+ROl6RYM1i2VY3mX6viskZc5s70Q6s3wVo+uCoGC7ZyGf9OK7YObu8JaYCYQWrwsHq3LexrH30sHqAyvI62T2LgItdMUBMYQxJWyjUeJgO25hq/WPGp6lZX422wu6mWAgMFQegNfZ6u6IJkZChidWyRVOH4KOTvq0LS1CFa+yN0XtiUrrEBJOzczcdxOOZvOrtKuX+WCnaN+J56L3MQ+mkRlFAuBY9snGMC1B7UEyG+0OJSLx7cGm6g0nfIZked5ZDbZ9kO2F4FoEzWpYFC/f/LgZ0HL0zpHe/GpY6PCdHy6ILoM8J0rAYHeoPnbbZttafIJA9n0l2AAVYFq1uQU6FNGVh0yB3+JAiqFaaNzILAp3/p+MHSDoNmFCfzrckYFDLhUy9bHKMvhmX/ipPQ3wVtZUDSngfvPkTGICHR/+6oAggKIPLfLNioujBjVwn2cbAQPWDAMtfwJBmiNcpgNqRv9AwvzuG9I2NAKXhL/k4XmAPN75i5cMar5AA/73aILPOAFaOxFzhLNp1aLmxxNRJ/VrrRKWCeTmfG9SLX8PfkVFDWkwgZxh+qWxfHVPZQ1z9LgL1xZ5IXacaN0esmrZFJLKKDR2ru6gAGU6W6vWjwVOh5DiGBWdoG8KsaDWl39UDhrbFd9Yp6i+6uD2IZEOz4W79Bs4tSN410JhwoDzv0t6RAAaLUOa5OFxYzhp9CxR/CCJ/n/IXl0fQJdkBCaRma4s6q9rmTxyCNE5xsujhaMsiD27Tp3e4dUMAKDYmKswccYQJAxsyIP3QoMcZEbX+J4N48AMVdIaT58ils9FUOmvbo4yc32B7OLcuvS1gy7kp9Kny9jsSq5mTyWJfEnHcAmqnWJ9LYuO7ua5ScGu9ilOXo+Ir9sKf0Ep1OPY01K0H2sZv83GiROVMvqfkQ/yTtjbdnTgORbQp6jUqelG9eeG8dAxCoJ56gXHldi3UPvNzVUD2/I8vUgFiRVoBHXJcUGYiiGSgcxo6wB6rSFPGfNfCJKKN7Aw6CMQmtrfTYawJC1Ed4fJy/Quw+6eduu8Y43e7HTrMRt3HS2dXvRNvr982UPly2xLnM9Khofb0L+K+qjaIxYslZddjdwcsqO03U07NpUzMkMXE5Tip4rREPyykTdtXJorE96SmvqiZ0TxX7XsuTVG5Lp61CMDjs5BrH/Wz8KaHqY6RxPxvydXdj/zhxeVoNZgLgOMXXhetbwiS9oKxOpRRg3R+dVw9rV1H7dIo/UkeMbk2m/5XBeC209e/TqQJLLHEb00TNhNwTmlqGUVW3T3jYgUiJJurltJosAcpTcKl8BJ686GxKkYNdQLBaS4t7GGK4hlq2y6yBke1IOQTNHlnBvY6d/B93fHf8e6nj+8dyhFOsX+YVLhDvpkEm/oupmJyRScwGmvkPc9euC7mflPFV5t9nP//clP/3C///clY6Gjt3ePzhwM/LbUxsiHyq+yQqvHYlplLkXoWmumvhjI8stbmzJfvX9tSsIx3e+CDT/rwXZk3jSUwrYZqQ6X5P/XMgTqax92g/yvJwWpORw8hp6f3w12xbSnm9PsKGH8L+CBpW7HIkXGX2Hg1867s4kaoaYUFp4g63axIfysxc9CrodYX7VZxz8JoMCLYLliE2IMar1UPEKm1ROh48I1xHmT7za+u5xveTfTD8VO2GMdtK2xnK2JFlkVAVVBFolaQZjWOhHiPOALKHMXNXRJ2R9ylMR13QnhcdrZqG/diQKgmzf0gGcEj2BCrOLLf4QVBYNu6b3A0UOldspGemoceChDswV6XKivwTWkI5qZHiSEANnSPY4OoDXYf8p9DkJJxJVf4fBD8BdWpM2M9XnvVpiM6r9S+NX3eZhCcaudMT5rPz/Mw0XVVrEsSuo1K0BusmbodQM06A5Kg7z1CKfjZAA56YT+/ZHKjewOV96gS9ydshcP20NAwGNLsRmZldSCG5HmUDKhIhqNp5+9yIWQftiOnDyrNjRc/TnkkDJVIQM29MR4FO3Vv9F76cCC/ezqSg4EN0a/kPzi20V6/yeK311BKfxB/tdQhl4B1lVtOOOsMqbvPNSJXoUqsld93aOwvYYCMliUArRoqI0uDCav2FjzAs/iKGaWrct3yROuAyL52HPgFm/rXA9O/nNYaGRZNysOZSP3mKFX17QwftDZwtazQx1dYk7rPcdGNX+OFfXq4EwBb7AnHzzzJlzheqUTAGG2uRGINg0aCGvVLVi6Xkw7d91cdezLhuWCHaBdSTOE4O9HNcz0qxeZMhUAugJxVIi3BvmGi5W8p9xc5cFTXNiyMpgNGOo03o1QTFRP10HtARSvmeICkD4Q09sy1F47p8NkYM7Ch12uWvHMjsaM1Bk4FYncYib+8Gd7Zp3SFEr2J1mIWPnw//y4WIIElQGgkVRXUuOCqDg1S0OecL/+6OoBwoOzj77eBdiitZ7RhvgJPJA+g6N4qLwSC7shxqzPhMEQLdxFPhfg4Bg1cKdD8iqcCvosRiLUD8fld/7PzklMVW7krre72/41QWMzQq6fT9lBoSNsbihVvdov7fYmN6pF0+7XJ9ZGNym3JL+ZNdpWTUp7QO5seTbkDXaPzHQxu/W4ftxVt2WFMKLihTFDBLqTdTxlCONGsbalqv2fikcuVaSehHwKqx56dEKTGdGapKDcoWadtBo10pUEYbKn+FvPueZEP/iE2JKShxRZr1Aafy3pQJ1l61KIgIMSvZ67nEJjPMDtBEDCTPaFtF1VqK0FXJ/s0i0s/Qw1Qj28kZE894zOh+niza+zae3ktbUhOlDQHOkbNwKBzDqz+Yhu1+a8fC8Ippiafl43wJntziQHoEL6biWjQDbnTQuOfkoiXI7cS67cGrNwmVs3RoXCe0zRaIgqDWhqnl2Pq53ggHgCrMBWlwdMzZXalxZFwxMnaQzP95zZNxGLnuXMDbkCShEA+mWVitlKhEvYuOMRdlrjMvHmy4vPLywLI8V13i4LAS2tRCeEUXDoZbEQy7ccj1hDa0eZnWqHw1QEdC4GLLvwPAD2iVkzvjnA18wjoKc7dPS4f4b7/UkzV5i68Z/xMQ4VC++5Oj6R42OR3+uLV3Yt0P8V5quMAMcUOUXxG1QnDZ12tyHS79T1WoY7hxsgo1jYfoORxFzjXrK/Gzoy9B4an98fJ94goOSWQuk5ThGZn8xHJaxHB/BGph3qPlPiFB9Ez8POOoTOHxX0l3ezfhrShY5grGPWfU6DR3+6C3ktH5Rm3IRaBq+oBFBk/ylIpzqkL4HAys/jesy7o//lxRmBL/5aCR/zmoRruY9hWG7EIZ9E9pYAW/5Bna4f+6lmqFoTU68d1EGVVUmfq0RjnhwOx6B02BMkdmk2JMVNn2e2rPYIJt0iEUG98IGl9sgpt9Plx9eXZqcRzNKhbySvmFfu2oF10dSfCrvrb4S7dHgEHPHOEHRRkZCtJdUnYk6pGi9Ccgx0UNRz5ouFBk7rIMGvc4knHlL4z8YwXqZgbfE6DgFOxzp1mwzjFw6UtcG6UqPiYEeDvOKwU1vkbEjndc03ij6qYVpMBOxXzkW8469sD8mpmYWc+zHoQ8kXfHTFUt7Fk4wj5zRaB4tB66LD2MmDQPxUMSkn/TvX69zPgvSFvKyUOTQ9nEKLZduoeRx1mfQfDBKMs5MKUrW1wOSHHNQqhLaV27/G+6bDqsxVPHrqMK14myAzGd2T5RA6uvMuu1AUIoypkMIMZOf1oCOKbT/PY4BVtnxuYemfrdnGkkgA5UEBgdoKIAQ8fjQGjAmJqntzncSgmfPVrn+q+Xam3ON/Z0ikkzOMupbcfaUDTMqJMi8ufDxHHCQnkM4WPRjanID8P0qJ8U343qPcKd+ZK2MAlOJYOvjDP6CrqV8vgPik1fzu3NIC8hOPjPQUFzEmIr9O0XQyAbav/HaoAqi/D25vsqjNqPmrw8wHHVPUVkizZmER5zXQPh8qGy/WY/SeZdHzrfc/IDjWTu8QH/WdlEnGtH3ez8mNojwNWJswV2w28sdjtvt7IjtUHB73rD7qdQYQSxnUxDzBuv1t1ELvp1tuF/SJW0WqY9OsqEfeQMUiEOkEzmm6d39PZWPv81ShwjDeV4PC3MLNBmPKR/NM1D2ex++3pCyfgCenj61U8iy7SM0eg3QjnJcLycYd3fus7pwL5lGthiv/zhV+U5m1pDNcPPnKPIOGf51pOZgwRqhwWB2Fz+NJU+BlCD2FXjJfaZgMWjvRrNIu5aYNrnE4iL8KyvrjDbiRddithrZyCxbDx80BbM6TQJT1m5cs5zj/11/Ve1g60r5kb19S1JhLjcPasT6YWdzrf7rigi4ebSCDsjxFW+Hee3TXDyYugZ+iC5puz+u325eDyJqG1cj/qpnIf/MxeHdtxG2qbp/Xs0gvlAyqOE+KRvANqVbQsVy4CxEEV7Ue7WByq4W1ZVOzYSUzjlYj835VLpze8oq6x4g6jd1or6wjnVWy2dddG/IoLOPOKP+5RSiIP+8sPDkr59e22OsgBpYoJCgdlyWMY3zTNsh9ltc41o4Q+c1DbilIw/SHSB5WYEWnoz8mlra3H1/xoQqkXk9GXFuxadL7vLO3JGRyeBQDrOu2Y+Ct/453OT+cDxXp0qsDbh96TOnez6GU3BFR3rCKms0jsf0J3BZ8LHH2yqv//2XKSsZAbf3n+HSiR/Nl2tjIoPSAwfblh+qsx60pf5Gu8YSTMdGnggsOS4OMOdqMi2YQEgyJB5k6RaT4BvqHdyldUU+9g8GYpyRGTF+fYtM7KOQXsFQkEGeV3u+eMgptkTxV7H7cedQXYZk6Psol7QaHjdF3vbqjOIpBgjY05izR+BrZzQSZzSo4BnHVblEG19GLPRBu+uUr0uEKXGCAq1FIRWVbvukROCjeTeJuNIZHiG7v5WwqeqFHPWNQLKU+FE9JSTn2VrpRQWbwPi0CnYuQi8O3ecD/KjAder6hYje7cmVhePWiHOdUoQFlk0J3cKzuJ5Fx8KQd81Vx+BBu5agFs0xe1QV1EOgXUzdJpn7Tx/pQ2UvdbzuQ9OTi6O7SAhEOiqT9Ko0j8NgyQo3/5+Ah3D+6yIdymeaVx6YFfkDqO7lilTdwV69EdvlyeGJqYE2BwEFvwAv/bVj3ebbGCmXlncGU7wM4cqih71fN3WbLpZSfAikkAzfAPR4CnT51afhca3a016CCPcAiVxyu9iK0KBQCtHr2HIVWDfWVxAK0eZe/hYAcsQibZswIzImWVgwF1g3Y2xtE0KafnMS+4KL1vrIbNtHxBj74OYlcrtI1FFBqdR0NG2/lB+wfbo1EK2gBDwoI0Q64Sz34/bfFn2hxZ/dFnRTiqQPzJ+GdzUD62UKB1PvSELDZHuBEUaD//9g36RN8w7+zu9lwg4SI0zkB+S+xtcms3U6qyQzJ5w24BGbZiajiUQ8cGkbp8fb/RiIZycn3D/olVR/snJC1j0fnhrOhh5le5ChskyJikIUzZWDBXScVocytGfyw/zDhnwtBVvWBUP6Ob+wIzTzJbg5/VWDlwKra3PVj0MXfn1aI/qoCGklDOC/5vqLUZWZql3rpt9hF/bmLY/h0nrHShGNo+MZkagN794aE+3ya+DfPHWGgDYBiG7NUO9CJf1roc+0sxeXQCue1osKFQ8yXTmauSzdVgG+4eytetDPSyYahIAHczS/UyU6NzOLv349WeNVsJoBsTjSF8Ky9JHvFwidTe9edzgsm6LxsagYWUf6OCAQhSBOzmddRIdTgArGgX5YPT2+S4EINtO6W0hz95pJnXQZ0bf4/SHdNKvcLSqT8WWDNP/AmoD0pYQ9Ab/9NpBVcMY5EpotK9Kb5Uwbtkp2VHptEOQH7kc6skhx/T+vVoSQfsm4euT5RyVSBZqOSWFb1dYweivY1tA6LyR/cVCasNzthEtePmwSGo+bPJjSZro49Q+n/1vWUXrZs5oDYVAzTUVn0/XD3xqfhB+7f5xGHEovcsz+Rh6+mowD+Rtwjk0wvfBi8aWm1RTDOBrb7/GaSG8C/yFrPQcBBCFsEb8XmHa1Yy6laW0XRUGuyWp46ygkONjPSae3wivutPhIzogD+5ixaeMrRO+ys3Vou2sbgJGXb1mLHfcocr9FQpNNNLgbaHBW/43+LeoW7yUindWlPI1+ssKcpi7Wx7QhNIpREKwJLMlvgj790DpMOlFOkVg0tbkSknPwDbRnnLeZ9dHtKBZftY75ngiEhC5/s6/miClKfbrkXclzv4scgKZD9/SdS7KPRVV2wcKf35eg87HQ/tyglRk18S/CmGGAn14ch4hkLfWKZASRPapmjnaTbFzN4hxvULyNe9SBbss+Lvi/zGWDuS2Ms/FtVQixLnXMoU1SoCv2ZacL2HlVg9F3jqe6hilByHtK+UEVKkKePPJVybkE6JZcLqRVBezx6lG41lLWIhDvfB3rHrFqReKbu3QuegIT0DUZE6VNyf7mFR4LlRE01gPYF+PoLWrBzzNi7OKghYMbTKrR8AGvpEgl7K1C4NxlZXGhBcO3bXnJnOxGUsZfuz3dIRotoPSTLb+y5nsl97MuHSdVmdxSm+bzgFxMaLVI4Z6Hvw68dy0WtbtgNgGRI0k8ainqv8C/HZrcVUcq6JtlRhA575/D26Er/0VkdguRwnHKD8scK6yJXGtsmV4CdqXZhBJM+Ki63eGpbjQOJKQeqktRbPDSRUNMW90iwqvOurHhABrbmqKYg7vZygAAAAAA=',
    mrab: 'data:image/webp;base64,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',
    mduck: 'data:image/webp;base64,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'
  };
  /* 毛绒连帽的原图比例与脸部位置不同。按每张图的原生坐标定位眼睛和嘴，
     帽子与五官共用颈部支点，眼神、眼睑和嘴形只在脸部的小画布上重画。 */
  var PET_FACE = {
    // 宽、高、左眼 x、右眼 x、眼高、嘴中心 x、嘴高
    mcream: [318, 320, 136, 207, 111, 172, 127],
    mcat:   [272, 320, 108, 172, 115, 140, 129],
    mdog:   [320, 313, 127, 191, 104, 159, 118],
    mcow:   [284, 320, 111, 174, 114, 143, 128],
    msheep: [297, 320, 115, 180, 114, 148, 128],
    mpig:   [268, 320, 105, 169, 121, 137, 135],
    mpanda: [276, 320, 106, 173, 117, 139, 133],
    mrab:   [237, 320, 94, 148, 148, 121, 160],
    mduck:  [283, 320, 113, 177, 113, 145, 128]
  };

  function plushFace(canvas, kind) {
    var f = PET_FACE[kind], panda = kind === 'mpanda';
    var width = 132, height = 68, left = f[5] - width / 2, top = f[4] - 30;
    canvas.width = width * 2; canvas.height = height * 2;
    canvas.style.cssText = 'left:' + 100 * left / f[0] + '%;top:' + 100 * top / f[1] +
      '%;width:' + 100 * width / f[0] + '%;height:' + 100 * height / f[1] + '%';
    var c = canvas.getContext('2d');
    if (!c) return function () {};
    c.scale(2, 2); c.translate(-left, -top);
    c.lineCap = c.lineJoin = 'round';
    var ink = panda ? '#ffeede' : '#3a211d', last = '';
    function oval(x, y, w, h, fill) {
      c.beginPath(); c.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
      c.fillStyle = fill; c.fill();
    }
    function soft(x, y, w, h, color, radius) {
      c.save(); c.translate(x, y); c.scale(w, h);
      var grad = c.createRadialGradient(0, 0, radius, 0, 0, 1);
      grad.addColorStop(0, color); grad.addColorStop(1, color.slice(0, 7) + '00');
      oval(0, 0, 1, 1, grad);
      c.restore();
    }
    function arc(x, y, half, bend, color, weight) {
      c.beginPath(); c.moveTo(x - half, y);
      c.quadraticCurveTo(x, y + bend, x + half, y);
      c.lineWidth = weight; c.strokeStyle = color; c.stroke();
    }
    function eye(side, p) {
      var x = f[side < 0 ? 2 : 3], y = f[4];
      var wink = side === 1 && petMachine.state === 'poke';
      var smile = p.joy * (wink ? .1 : 1), sleepy = p.doze;
      var blink = p.blink * (wink ? 1 - p.joy : 1);
      var open = (1 - blink) * (1 - sleepy) * (1 - smile) * (1 - .16 * p.focus - .19 * p.tender);
      soft(x, y, 15, 15, panda ? '#1d1918' : (side < 0 ? '#e3b9a3' : '#f6d6c1'), .62);
      soft(x + side * 5, y + 15, 18, 11, '#fa818057', .02);
      if (smile > .05) {
        c.globalAlpha = smile;
        soft(x + side * 5, y + 14, 20, 12, '#ff777781', .1);
        c.globalAlpha = 1;
      }
      x += p.gazeX * (1 - sleepy) * 1.08;
      y += p.gazeY * (1 - sleepy) + 1.6 * (1 - open);
      if (open < .24) {
        arc(x, y, 7, 5 - 13 * smile, ink, 3.3);
      } else {
        var h = 8.1 * open, w = 7.1 + p.interest * .6;
        if (panda) oval(x, y, w + 1, h + 1, '#5c443d');
        oval(x, y, w, h, '#271915');
        oval(x, y + h * .42, w * .76, h * .45, '#55342a');
        oval(x - 2.1, y - h * .36, 2.35, 2.4 * open, '#fff9ec');
        oval(x + 2.6, y + h * .25, 1.15, 1.1 * open, '#fcd3a9');
      }
      if (p.tender > .04) {
        c.save(); c.translate(x, y - 13); c.rotate(side * .32);
        c.globalAlpha = p.tender * .68;
        arc(0, 0, 5.2, -2.7, ink, 2.2); c.restore();
      }
    }
    function mouth(p) {
      var x = f[5], y = f[6];
      soft(x, y, 19, 11, '#efd6be', .64);
      x += p.gazeX * .42; y += p.gazeY * .4;
      var open = Math.max(p.mouth, p.joy * .76) * (1 - p.doze);
      var half = 9 + p.joy * 1.7 - p.tender * 2 - p.doze * 2 - p.mouth * 2;
      var curve = 8 + p.interest * 2 - p.focus * 4 - p.tender * 6 - p.doze * 3;
      if (open < .09) {
        arc(x, y - 1.8, half, curve, '#462422', 2.9);
        return;
      }
      var lip = y - 2.2, deep = 4 + open * 19;
      c.beginPath(); c.moveTo(x - half, lip);
      c.quadraticCurveTo(x, lip + 4 * (1 - open), x + half, lip);
      c.bezierCurveTo(x + half * .7, lip + deep * .64, x - half * .7, lip + deep * .64, x - half, lip);
      c.closePath(); c.fillStyle = '#602932'; c.fill();
      c.lineWidth = 2.1; c.strokeStyle = '#44211d'; c.stroke();
      c.save(); c.clip();
      oval(x, lip + deep * .54, half * .78, deep * .24, '#f28d93');
      c.restore();
    }
    return function (p) {
      var sig = petMachine.state + [p.gazeX, p.gazeY, p.blink, p.joy, p.tender, p.focus, p.doze, p.mouth, p.interest]
        .map(function (v) { return Math.round(v * 32); }).join('/');
      if (sig === last) return;
      last = sig;
      c.clearRect(left, top, width, height);
      eye(-1, p); eye(1, p); mouth(p);
    };
  }
  registerPetRenderer('muse-image', function () {
    var paint;
    return {
      mount: function (host, ctx) {
        var f = PET_FACE[ctx.kind], url = PET_MUSE_IMG[ctx.kind];
        host.innerHTML = '<div class="pet-img-wrap" style="--neck:' + (100 * (f[6] + 34) / f[1]) + '%">' +
          '<img class="pet-torso" alt="" src="' + url + '">' +
          '<div class="pet-hood"><img alt="" src="' + url + '">' +
          '<canvas class="pet-face-overlay" aria-hidden="true"></canvas></div></div>';
        paint = plushFace(host.querySelector('canvas'), ctx.kind);
      },
      setParams: function (el, p) { applyPetParams(el, p); paint(p); },
      setState: function () {},
      destroy: function () { paint = null; }
    };
  });
  registerPetRenderer('image', function () {
    return {
      mount: function (host, ctx) {
        host.innerHTML = petSVG(ctx.kind);
      },
      setParams: applyPetParams,
      setState: function () {},
      destroy: function () {}
    };
  });
  function setPetState(state, opts) {
    opts = opts || {};
    if (PET_STATES.indexOf(state) < 0) state = 'idle';
    if (petSleeping && state !== 'sleep') return 'sleep';
    if (petMachine.state !== state) nextGlance = 0;
    petMachine.state = state;
    petMachine.since = performance.now();
    if (state === 'poke') petParams.pokedAt = petMachine.since;
    petMachine.until = opts.ms ? Date.now() + opts.ms : 0;
    if (petEl) {
      petEl.dataset.petState = state;
      PET_STATES.forEach(function (st) { petEl.classList.toggle('state-' + st, st === state); });
      petEl.classList.toggle('working', state === 'working');
      petEl.classList.toggle('sleeping', state === 'sleep');
      if (state !== 'idle') petEl.classList.remove('idle-hop', 'idle-sway');
      if (state !== 'celebrate') petEl.classList.remove('celebrate');
    }
    if (activeRenderer && activeRenderer.setState) {
      try { activeRenderer.setState(petEl, state); } catch (e) {}
    }
    if (petMotionPaused()) restPet();
    if (opts.line) announce(state, typeof opts.line === 'string' ? opts.line : petLine(state), opts.cool || 0);
    return state;
  }
  function derivePetState() {
    if (petSleeping) { if (petMachine.state !== 'sleep') setPetState('sleep'); return; }
    // 旧动作的超时回调、状态轮询都不能提前结束刚触发的动作。
    if (Date.now() < petMachine.until) return;
    var busy = gaBusySeen || petState.jobs > 0 || petState.phase === 'grabbing' || petState.phase === 'deploying';
    var next = busy ? 'working' : 'idle';
    if (petMachine.state !== next) setPetState(next);
  }
  function transientPetState(state, ms, line) {
    setPetState(state, { ms: ms, line: line });
    setTimeout(derivePetState, ms + 30);
  }
  /* 口型按文字分拍。短句有收尾，标点处合嘴，下一句再张开。 */
  var speech = [], speechStart = 0, speechTimer = 0;
  function speakPet(text) {
    if (REDUCED || petSleeping || !petEl) return;
    var chars = Array.from(String(text || '').slice(0, 120)), time = 0;
    speech = [];
    for (var i = 0; i < chars.length && time < 5050; i++) {
      var pause = /[，。！？、,.!?：:\s…]/.test(chars[i]);
      var duration = pause ? 200 : 135 + (i * 37 % 71);
      speech.push({ start: time, duration: duration, amplitude: pause ? 0 : .52 + .42 * Math.random() });
      time += duration;
    }
    if (!speech.length) { stopSpeakPet(); return; }
    speechStart = performance.now();
    clearTimeout(speechTimer);
    speechTimer = setTimeout(stopSpeakPet, time + 45);
    petParams.speaking = true;
    petEl.classList.add('speaking');
  }
  function stopSpeakPet() {
    clearTimeout(speechTimer); speech = [];
    petParams.speaking = false; petParams.mouth = 0;
    if (petEl) petEl.classList.remove('speaking');
  }
  function mouthAt(t) {
    var age = t - speechStart;
    while (speech.length && age >= speech[0].start + speech[0].duration) speech.shift();
    if (!speech.length || age < 0) return 0;
    var beat = speech[0];
    return beat.amplitude * Math.sin(Math.PI * (age - beat.start) / beat.duration);
  }

  // 用经过的毫秒数平滑运动，帧率变化时不改变跟随速度。
  function approach(value, target, dt, ms) {
    return target + (value - target) * Math.exp(-dt / ms);
  }
  function blinkAt(age) {
    if (age < 0 || age >= 210) return 0;
    if (age < 70) return .5 - .5 * Math.cos(Math.PI * age / 70);
    if (age < 103) return 1;
    return .5 + .5 * Math.cos(Math.PI * (age - 103) / 107);
  }
  var rigRaf = 0, rigLast = 0, blinkAtTime = 0, doubleBlink = false;
  var nextGlance = 0, glanceX = 0, glanceY = 0, pointerAt = -Infinity, pointer = null;
  function lookAround(p, t, dt, state) {
    if (pointer) {
      var r = petEl.getBoundingClientRect();
      var x = pointer.x - r.left - r.width / 2, y = pointer.y - r.top - r.height * .36;
      var distance = Math.max(115, Math.hypot(x, y));
      p.lookX = x / distance * 3.2; p.lookY = y / distance * 2.5;
      pointer = null;
    }
    if (t >= nextGlance) {
      var busy = state === 'working';
      glanceX = busy ? (glanceX > 0 ? -1.8 : 1.8) : (Math.random() - .5) * 3;
      glanceY = busy ? 1.55 : (Math.random() - .6) * 1.7;
      nextGlance = t + (busy ? 700 + Math.random() * 800 : 2300 + Math.random() * 3200);
    }
    var tracking = !drag && t - pointerAt < 1550;
    var tx = tracking ? p.lookX : glanceX, ty = tracking ? p.lookY : glanceY;
    if (drag || state === 'sleep' || state === 'poke' || state === 'celebrate') tx = ty = 0;
    p.gazeX = approach(p.gazeX, tx, dt, 62);
    p.gazeY = approach(p.gazeY, ty, dt, 73);
    p.headX = approach(p.headX, p.gazeX, dt, 215);
    p.headY = approach(p.headY, p.gazeY, dt, 235);
    p.interest = approach(p.interest, tracking ? 1 : 0, dt, 230);
  }
  function petExpression(p, state, t, dt) {
    var elapsed = t - petMachine.since;
    var smiling = state === 'celebrate' || (state === 'poke' && elapsed < 460);
    p.joy = approach(p.joy, smiling ? 1 : 0, dt, smiling ? 78 : 145);
    p.tender = approach(p.tender, state === 'comfort' ? 1 : 0, dt, 205);
    p.focus = approach(p.focus, state === 'working' ? 1 : 0, dt, 155);
    p.doze = approach(p.doze, state === 'sleep' ? 1 : 0, dt, 155);
    if (!blinkAtTime || t - blinkAtTime >= 210) {
      var again = !doubleBlink && blinkAtTime && t - blinkAtTime < 350 && Math.random() < .15;
      blinkAtTime = t + (again ? 105 : 2350 + Math.random() * 3550);
      doubleBlink = !!again;
    }
    p.blink = blinkAt(t - blinkAtTime);
    p.mouth = approach(p.mouth, p.speaking ? mouthAt(t) : 0, dt, 39);
  }
  function petPosture(p, t, dt) {
    // 连续相位，睡着只放慢，不切断本次呼吸。胸口先起伏，头稍后跟随。
    p.phase += dt * (1.48 - .55 * p.doze + .24 * p.focus) / 1000;
    var breath = Math.sin(p.phase) * .8 + Math.sin(p.phase * 2 - .75) * .2;
    var nod = Math.sin(t / 350) * p.focus + Math.sin(t / 460) * p.tender;
    p.breath = 1 + breath * (.011 + .006 * p.doze);
    p.earRot = approach(p.earRot, p.headX * -.8 + Math.sin(p.phase - .6) * 2, dt, 115);
    p.lean = p.headX * (1 + .55 * p.interest) + 5 * p.tender - 4 * p.doze + 1.5 * nod;
    p.floatY = -.95 * Math.sin(p.phase - .32) + .7 * nod;
    p.dragRot = approach(p.dragRot, p.dragRotT, dt, 105);
    if (!drag) p.dragRotT = approach(p.dragRotT, 0, dt, 90);
    // 短暂按压与回弹，脚底保持接地。
    var age = Math.max(0, t - p.pokedAt);
    p.squash = age >= 620 ? 1 : 1 - .135 * Math.sin(age / 55) * Math.exp(-age / 164);
  }
  function posePet() {
    if (!petEl || !activeRenderer) return;
    if (!PET_FACE[cfg.petKind] && !PET_SERIES[cfg.petKind]) petEl.classList.toggle('blinking', petParams.blink > .46);
    try { activeRenderer.setParams(petEl, petParams); } catch (e) { applyPetParams(petEl, petParams); }
  }
  function petMotionPaused() {
    var root = document.documentElement;
    return !petEl || REDUCED || document.hidden || root.getAttribute('data-ui-perf') === 'low' ||
      root.getAttribute('data-h3-far') === '1';
  }
  function restPet() {
    var state = petMachine.state;
    Object.assign(petParams, { headX: 0, headY: 0, gazeX: 0, gazeY: 0, interest: 0, mouth: 0,
      blink: 0, floatY: 0, squash: 1, dragRot: 0, dragRotT: 0, lean: 0, breath: 1, earRot: 0,
      joy: state === 'celebrate' || state === 'poke' ? 1 : 0, tender: state === 'comfort' ? 1 : 0,
      focus: state === 'working' ? 1 : 0, doze: state === 'sleep' ? 1 : 0 });
    posePet();
  }
  function petRigTick(t) {
    rigRaf = 0;
    if (petMotionPaused()) return;
    rigRaf = requestAnimationFrame(petRigTick);
    if (t - rigLast < 32) return;
    var dt = Math.min(80, t - rigLast);
    rigLast = t;
    lookAround(petParams, t, dt, petMachine.state);
    petExpression(petParams, petMachine.state, t, dt);
    petPosture(petParams, t, dt);
    posePet();
  }
  function refreshPetRig() {
    if (rigRaf) cancelAnimationFrame(rigRaf);
    rigRaf = rigLast = blinkAtTime = 0;
    pointer = null; pointerAt = -Infinity;
    if (!petEl) return;
    restPet();
    if (!petMotionPaused()) rigRaf = requestAnimationFrame(petRigTick);
  }
  document.addEventListener('visibilitychange', refreshPetRig);
  new MutationObserver(refreshPetRig).observe(document.documentElement,
    { attributes: true, attributeFilter: ['data-ui-perf', 'data-h3-far'] });
  if (window.matchMedia) {
    var motionPreference = matchMedia('(prefers-reduced-motion: reduce)');
    if (motionPreference.addEventListener) motionPreference.addEventListener('change', function (e) {
      REDUCED = e.matches;
      if (REDUCED) stopSpeakPet();
      refreshPetRig();
    });
  }
  window.TingyinPet = {
    version: '3d-1',
    poke: function () { if (!petSleeping) transientPetState('poke', 820); },
    states: PET_STATES.slice(),
    registerRenderer: registerPetRenderer,
    renderers: function () { return Object.keys(petRenderers); },
    setRenderer: function (name) {
      if (!petRenderers[name]) return false;
      activeRendererName = name; renderPet(); return true;
    },
    getRenderer: function () { return activeRendererName; },
    setState: function (state, opts) { transientPetState(state, (opts && opts.ms) || 1600, opts && opts.line); },
    getState: function () { return petMachine.state; },
    speak: speakPet,
    params: petParams
  };

  var petEl = null, bubbleEl = null, panelEl = null;
  var petState = { unread: 0, jobs: 0, jobsList: [], xgy: '', phase: '', gpu: '', balance: null, attempts: 0 };
  var petOpen = false, petSleeping = false, petBusy = false;
  var CHAT_KEY = 'tingyin-pet-chat-v1';
  var chatHist = [];
  try { chatHist = JSON.parse(localStorage.getItem(CHAT_KEY) || '[]'); if (!Array.isArray(chatHist)) chatHist = []; } catch (e) { chatHist = []; }
  function saveChat() {
    chatHist = chatHist.slice(-30);
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(chatHist)); } catch (e) {}
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* 安全 Markdown 子集：先整体 esc（裸 HTML 进不了 innerHTML），再只加自产标签。
     流式增量时未闭合的 ** / ` / ``` 临时补齐，避免闪烁破版（不改存储内容）。 */
  function mdHtml(raw) {
    var text = String(raw == null ? '' : raw);
    if ((text.match(/```/g) || []).length % 2) text += '\n```';
    var blocks = [];
    text = text.replace(/```([A-Za-z0-9_-]*)\r?\n?([\s\S]*?)```/g, function (a, lang, code) {
      blocks.push('<pre class="pet-md-code"><code>' + esc(code.replace(/^\r?\n|\r?\n$/g, '')) + '</code></pre>');
      return '\n\u0000B' + (blocks.length - 1) + '\u0000\n';
    });
    function inline(t) {
      var codes = [];
      t = t.replace(/`([^`\n]+)`/g, function (a, c) { codes.push('<code>' + c + '</code>'); return '\u0000C' + (codes.length - 1) + '\u0000'; });
      if ((t.match(/\*\*/g) || []).length % 2) t += '**';
      return t.replace(/\[([^\]\n]{0,160})\]\((https?:\/\/[^\s)]{0,400})\)/g,
          '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[\s(（])\*([^*\n]+)\*/g, '$1<em>$2</em>')
        .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
        .replace(/\u0000C(\d+)\u0000/g, function (a, i) { return codes[+i] || ''; });
    }
    var lines = esc(text).split(/\r?\n/), out = [], i = 0;
    var isItem = function (l) { return /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/.exec(l); };
    while (i < lines.length) {
      var line = lines[i];
      if (!line.trim()) { i++; continue; }
      var bm = /^\u0000B(\d+)\u0000$/.exec(line.trim());
      if (bm) { out.push(blocks[+bm[1]]); i++; continue; }
      var h = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (h) { var lv = Math.min(5, h[1].length + 1); out.push('<h' + lv + ' class="pet-md-h">' + inline(h[2]) + '</h' + lv + '>'); i++; continue; }
      if (/^\s{0,3}([-*_])[ \t]*(\1[ \t]*){2,}$/.test(line)) { out.push('<hr class="pet-md-hr">'); i++; continue; }
      if (isItem(line)) {
        var items = [];
        while (i < lines.length && isItem(lines[i])) { var r = isItem(lines[i]); items.push({ ordered: /\d/.test(r[2]), text: r[3] }); i++; }
        var tag = items[0].ordered ? 'ol' : 'ul';
        out.push('<' + tag + ' class="pet-md-list">' + items.map(function (it) { return '<li>' + inline(it.text) + '</li>'; }).join('') + '</' + tag + '>');
        continue;
      }
      var para = [];
      while (i < lines.length && lines[i].trim() && !isItem(lines[i]) &&
             !/^\s{0,3}#{1,6}\s/.test(lines[i]) && !/^\u0000B\d+\u0000$/.test(lines[i].trim())) para.push(lines[i++]);
      if (!para.length) { i++; continue; }
      out.push('<p class="pet-md-p">' + para.map(inline).join('<br>') + '</p>');
    }
    return out.join('');
  }

  function isMock() { return !!new URLSearchParams(location.search).get('uiMock'); }

  function renderPet() {
    if (activeRenderer && activeRenderer.destroy) { try { activeRenderer.destroy(); } catch (e) {} }
    activeRenderer = null;
    if (petEl) petEl.remove(); petEl = null; bubbleEl = null; panelEl = null;
    if (!cfg.pet || IN_FRAME) { stopSpeakPet(); refreshPetRig(); return; }
    var c = petColors(cfg.petKind);
    petEl = document.createElement('div'); petEl.id = 'uiPet';
    petEl.className = 'pet-style-' + (cfg.petStyle || '2d') + ' state-' + petMachine.state +
      (petMachine.state === 'sleep' ? ' sleeping' : '') + (petMachine.state === 'working' ? ' working' : '');
    petEl.dataset.petState = petMachine.state;
    petEl.dataset.petFamily = PET_SERIES[cfg.petKind] || '';
    petEl.dataset.petPack = cfg.petPack || 'auto';
    petEl.dataset.petFrame = cfg.petFrame || 'auto';
    petEl.style.width = cfg.petSize + 'px';
    petEl.style.opacity = cfg.petOpacity;
    petEl.style.setProperty('--pet-main', c.main);
    petEl.style.setProperty('--pet-soft', c.belly);
    petEl.style.setProperty('--pet-light', c.light);
    petEl.style.setProperty('--pet-shade', c.shade);
    petEl.style.setProperty('--pet-belly', c.belly);
    petEl.style.setProperty('--pet-accent', c.accent);
    petEl.style.setProperty('--pet-dark', c.dark);
    petEl.style.setProperty('--pet-cheek', c.cheek);
    petEl.setAttribute('role', 'button');
    petEl.setAttribute('aria-label', (PET_NAMES[cfg.petKind] || '宠物') + '助理，单击打开对话，右键调大小与样式，长按睡觉或唤醒');
    petEl.innerHTML =
      '<div id="uiPetDot"></div>' +
      '<div class="pet-stage"><div class="pet-shadow"></div><div class="pet-tilt"><div class="pet-body">' +
      '<div class="pet-render"></div><div class="pet-shine"></div></div></div>' +
      '<div class="pet-badge" title="任务进行中">⌨️</div><div class="pet-zzz">💤</div><div class="pet-hearts"></div>' +
      '</div>' +
      '<div id="uiPetBubble" role="status"></div>' +
      '<div id="uiPetPanel" aria-label="宠物助理面板">' +
        '<div class="pet-panel-head"><b>' + esc(PET_NAMES[cfg.petKind] || '宠物助理') + '</b>' +
        '<span class="pet-panel-sub">你的个人助理</span>' +
        '<button type="button" class="pet-panel-clear" title="清空对话">清空</button>' +
        '<button type="button" class="pet-panel-close" title="关闭">✕</button></div>' +
        '<div class="pet-broadcast"></div>' +
        '<div class="pet-quick">' +
          '<button type="button" data-cmd="new-canvas">＋ 新建画布</button>' +
          '<button type="button" data-cmd="jobs">查任务</button>' +
          '<button type="button" data-cmd="grab">抢卡状态</button>' +
          '<button type="button" data-cmd="balance">余额</button>' +
          '<button type="button" data-cmd="home">打开主页</button>' +
          '<button type="button" data-cmd="settings">打开设置</button>' +
        '</div>' +
        '<div class="pet-chat"></div>' +
        '<div class="pet-input-row"><input class="pet-input" type="text" placeholder="问我点什么…（Enter 发送）" autocomplete="off">' +
        '<button type="button" class="pet-send">发送</button></div>' +
      '</div>';
    if (!cfg.petPos) {
      if (/\/h3(\/|$)/.test(location.pathname)) {
        /* 画布页左下角是小地图 + 侧栏折叠按钮，宠物默认位抬到小地图上方；
           用户拖过（petPos 有值）就尊重其位置。 */
        petEl.style.bottom = '196px';
      } else {
        /* 非画布页默认停右下角空白区，彻底避免与左侧导航栏、底部版本号互相遮挡 */
        petEl.style.left = 'auto'; petEl.style.right = '24px'; petEl.style.bottom = '22px';
        petEl.classList.add('pet-side-r');
      }
    }
    document.body.appendChild(petEl);
    var rendererName = PET_FACE[cfg.petKind] ? 'muse-image' :
      (activeRendererName === 'muse-image' ? 'svg' : activeRendererName);
    activeRenderer = PET_SERIES[cfg.petKind] ? seriesRenderer() : (petRenderers[rendererName] || petRenderers.svg)();
    activeRenderer.mount(petEl.querySelector('.pet-render'),
      { kind: cfg.petKind, style: cfg.petStyle });
    if (activeRenderer.setState) { try { activeRenderer.setState(petEl, petMachine.state); } catch (e) {} }
    refreshPetRig();
    bubbleEl = petEl.querySelector('#uiPetBubble');
    panelEl = petEl.querySelector('#uiPetPanel');
    /* 有自定义拖拽坐标时必须按当前视口夹紧：以前直接写旧像素坐标且没监听 resize，
       大窗/缩放态拖过的团团切到小窗（缩小窗口或缩放）就会掉出可视区、彻底消失。 */
    if (cfg.petPos) {
      applyPetPos();
      requestAnimationFrame(applyPetPos);
    }
    bindPet();
    paintBubble();
    renderChat();
    if (petOpen) openPanel(true);
  }

  /* ---- 播报区 / 气泡 ---- */
  function statusLines() {
    var lines = [];
    if (petState.unread) lines.push('📩 <a href="/messages">' + petState.unread + ' 条未读消息</a>');
    if (petState.jobs) lines.push('⏳ <a href="/tasks">' + petState.jobs + ' 个任务进行中</a>');
    if (petState.xgy) lines.push('🎮 ' + esc(petState.xgy) + ' <a href="/settings">去管理</a>');
    if (petState.balance != null) {
      var low = petState.balance < cfg.balanceWarn;
      lines.push(low ? '<span class="warn">⚠️ 余额 ' + balHtml() + '，注意充值</span>'
        : '💰 余额 ' + balHtml());
    }
    return lines;
  }
  function paintBubble() {
    applyBalPrivacyClass();
    paintHomeRail(); /* 主页状态卡与宠物气泡同源，宠物关掉时也要刷 */
    if (!petEl) return;
    var lines = statusLines();
    var html = lines.length ? lines.join('<br>') : '一切正常，安心创作 ✨';
    if (bubbleEl && !bubbleEl.dataset.announce) bubbleEl.innerHTML = html;
    syncAgentMerge();
    var bc = panelEl && panelEl.querySelector('.pet-broadcast');
    if (bc) bc.innerHTML = html;
    var dot = petEl.querySelector('#uiPetDot');
    if (dot) {
      var n = petState.unread + petState.jobs;
      dot.style.display = n ? 'block' : 'none'; dot.textContent = n;
    }
    derivePetState();
  }
  /* 主动播报：状态变化才说，同类冷却 + 全局最小间隔，不刷屏 */
  var announceAt = 0, announceCool = {}, announceTimer = 0;
  function announce(kind, text, coolMs) {
    var now = Date.now();
    if (announceCool[kind] && now - announceCool[kind] < (coolMs || 60000)) return;
    if (now - announceAt < 6000 && kind !== 'done' && kind !== 'sleep') return;
    announceCool[kind] = now; announceAt = now;
    speakPet(text);
    if (petOpen) { /* 面板开着：播报进对话区当系统消息，不再弹气泡 */
      pushChat('sys', text); return;
    }
    if (!bubbleEl) return;
    bubbleEl.dataset.announce = '1';
    bubbleEl.innerHTML = esc(text);
    bubbleEl.classList.add('show');
    clearTimeout(announceTimer);
    announceTimer = setTimeout(function () {
      if (!bubbleEl) return;
      delete bubbleEl.dataset.announce;
      bubbleEl.classList.remove('show');
      paintBubble();
    }, 5200);
  }
  var heartsTimer = 0;
  function celebrate(big) {
    if (!petEl || petSleeping) return;
    transientPetState('celebrate', 1900);
    if (petMotionPaused()) return;
    petEl.classList.add('celebrate');
    var box = petEl.querySelector('.pet-hearts');
    if (!box) return;
    box.innerHTML = '';
    clearTimeout(heartsTimer);
    var n = big ? 6 : 4;
    for (var i = 0; i < n; i++) {
      var s = document.createElement('span');
      s.textContent = i % 3 === 2 ? '✨' : '❤️';
      // 两侧依次浮起，不遮住笑眼。小尺寸下同步缩小。
      var edge = 4 + Math.random() * 10;
      s.style.left = (i % 2 ? 100 - edge : edge) + '%';
      s.style.animationDelay = (i * .085) + 's';
      s.style.fontSize = Math.max(9, cfg.petSize * (.07 + Math.random() * .035)) + 'px';
      box.appendChild(s);
    }
    heartsTimer = setTimeout(function () { box.innerHTML = ''; petEl && petEl.classList.remove('celebrate'); }, 1800);
  }

  /* ---- 对话面板 ---- */
  function renderChat() {
    if (!panelEl) return;
    var box = panelEl.querySelector('.pet-chat');
    if (!chatHist.length) {
      box.innerHTML = '<div class="pet-msg sys">你好呀，我是你的宠物助理。点上面的快捷指令，或直接问我问题都可以。</div>';
    } else {
      box.innerHTML = chatHist.map(function (m) {
        var extra = m.setup ? '<div class="pet-setup"><a href="/settings">⚙️ 去快速配置 AI 助手</a></div>' : '';
        return '<div class="pet-msg ' + m.role + '">' + (m.role === 'assistant' ? mdHtml(m.content) : esc(m.content)) + extra + '</div>';
      }).join('');
    }
    box.scrollTop = box.scrollHeight;
  }
  function pushChat(role, content, opts) {
    if (role === 'assistant' && content && content !== '…') speakPet(content);
    var m = { role: role, content: String(content || ''), ts: Date.now() };
    if (opts && opts.setup) m.setup = true;
    chatHist.push(m); saveChat(); renderChat();
    return m;
  }
  function placePanel() {
    if (!petEl || !panelEl) return;
    var r = petEl.getBoundingClientRect();
    panelEl.classList.toggle('flip-x', r.left > innerWidth - 360);
    panelEl.classList.toggle('below', r.top < 430);
  }
  /* ===== 宠物与 AI 助手合并：宠物即助手唯一入口 =====
     合并开（默认）：隐藏全局助手✨浮钮，点宠物开完整助手面板（对话/工具执行/
     画布上下文/权限确认全保留），宠物播报+快捷指令注入助手面板顶部；
     助手思考/执行/完成/失败驱动宠物六态。关掉则恢复双入口各自面板。 */
  function petMerged() { return cfg.pet && cfg.petAgentMerge !== false; }
  var gaBusySeen = false;
  function gaPanel() { return document.getElementById('gaPanel'); }
  function gaOpen() { var g = gaPanel(); return !!(g && !g.hidden); }
  function syncAgentMerge() {
    var launch = document.getElementById('gaLaunch');
    var g = gaPanel();
    document.body.classList.toggle('ui-pet-agent-merged', !!petMerged());
    if (launch) launch.style.display = petMerged() ? 'none' : '';
    if (!g) return;
    var strip = g.querySelector('.pet-ga-strip');
    if (!petMerged()) { if (strip) strip.remove(); return; }
    if (!strip) {
      strip = document.createElement('div');
      strip.className = 'pet-ga-strip';
      strip.innerHTML = '<div class="pet-ga-broadcast"></div><div class="pet-ga-quick">' +
        '<button type="button" data-cmd="new-canvas">＋ 新建画布</button>' +
        '<button type="button" data-cmd="jobs">查任务</button>' +
        '<button type="button" data-cmd="grab">抢卡状态</button>' +
        '<button type="button" data-cmd="balance">余额</button>' +
        '<button type="button" data-cmd="home">打开主页</button>' +
        '<button type="button" data-cmd="settings">打开设置</button></div>';
      var head = g.querySelector('.ga-head');
      if (head) head.insertAdjacentElement('afterend', strip); else g.prepend(strip);
      strip.querySelectorAll('button').forEach(function (b) {
        b.onclick = function () {
          var cmd = b.dataset.cmd;
          if (cmd === 'jobs' || cmd === 'grab' || cmd === 'balance') {
            /* 查询类交给完整助手回答（带工具/上下文），不再走宠物只读问答 */
            var q = { jobs: '现在有哪些任务在跑？', grab: '抢卡状态怎么样？', balance: '仙宫云余额还有多少？' }[cmd];
            var t = g.querySelector('#gaText'), send = g.querySelector('[data-ga="send"]');
            if (t && send) { t.value = q; send.click(); return; }
          }
          quickCmd(cmd);
        };
      });
      /* 助手状态联动：停止钮可见=思考/执行中→working；由忙转闲→celebrate；
         状态栏报错→comfort。只观察 DOM，不改主干。 */
      var stop = g.querySelector('[data-ga="stop"]');
      var status = g.querySelector('#gaStatus');
      var check = function () {
        var busy = !!(stop && !stop.hidden);
        if (busy && !gaBusySeen) { gaBusySeen = true; setPetState('working'); speakPet('working'); }
        if (!busy && gaBusySeen) {
          gaBusySeen = false;
          var err = status && /失败|错误|没连上|异常/.test(status.textContent || '');
          transientPetState(err ? 'comfort' : 'celebrate', 2600, err ? '这轮没成，别急，再试一次 🐾' : '搞定啦 🎉');
        }
      };
      if (stop) new MutationObserver(check).observe(stop, { attributes: true, attributeFilter: ['hidden'] });
      if (status) new MutationObserver(check).observe(status, { childList: true, characterData: true, subtree: true });
      /* 面板被助手自己的 ×/遮罩关掉时同步 petOpen，否则宠物以为还开着，
         下一次点宠物只会「关」一个已关的面板、点页面任意处还会误关。 */
      new MutationObserver(function () { if (petMerged()) petOpen = gaOpen(); })
        .observe(g, { attributes: true, attributeFilter: ['hidden'] });
    }
    var bc = strip.querySelector('.pet-ga-broadcast');
    if (bc) {
      var lines = statusLines();
      bc.innerHTML = '🐾 ' + esc(PET_NAMES[cfg.petKind] || '宠物') + ' · ' +
        (lines.length ? lines.join(' · ') : '一切正常，安心创作 ✨');
    }
  }
  /* 全局助手 DOM 可能晚于插件注入：观察 body 补挂合并 */
  if (!window.__uiPetMergeWatch) {
    window.__uiPetMergeWatch = true;
    var mergeTimer = 0;
    new MutationObserver(function () {
      clearTimeout(mergeTimer);
      mergeTimer = setTimeout(function () { if (typeof syncAgentMerge === 'function') syncAgentMerge(); }, 120);
    }).observe(document.body, { childList: true });
  }
  function openPanel(keep) {
    if (petMerged() && document.getElementById('gaLaunch')) {
      petOpen = true;
      if (bubbleEl) { bubbleEl.classList.remove('show'); delete bubbleEl.dataset.announce; }
      syncAgentMerge();
      if (!gaOpen()) document.getElementById('gaLaunch').click();
      /* 打开后把光标稳稳放进输入框（toggle 内部也会 focus，这里再兜一帧，
         避免宠物 click 的后续处理把焦点抢走导致 placeholder 消失却打不了字） */
      requestAnimationFrame(function () {
        var t = document.querySelector('#gaPanel #gaText');
        if (t && gaOpen() && document.activeElement !== t) t.focus();
      });
      if (!keep) poll();
      return;
    }
    if (!panelEl) return;
    petOpen = true;
    if (bubbleEl) { bubbleEl.classList.remove('show'); delete bubbleEl.dataset.announce; }
    placePanel();
    panelEl.classList.add('open');
    paintBubble(); renderChat();
    if (!keep) poll();
    var inp = panelEl.querySelector('.pet-input');
    if (inp && innerWidth > 640) inp.focus();
  }
  function closePanel() {
    petOpen = false;
    if (panelEl) panelEl.classList.remove('open');
    if (petMerged() && gaOpen()) document.getElementById('gaLaunch').click();
  }

  /* 快捷指令：本地直接执行/跳转；查询类用现有接口在面板里回答 */
  function quickCmd(cmd) {
    if (cmd === 'home') { location.href = '/'; return; }
    if (cmd === 'settings') { location.href = '/settings'; return; }
    if (cmd === 'new-canvas') {
      if (isMock()) { pushChat('assistant', '（演示模式）正式使用时我会直接新建一块画布并带你进去 🎬'); return; }
      pushChat('assistant', '正在新建画布…');
      fetch('/api/canvases', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '画布', kind: 'h3', icon: '🎬' }) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.canvas && d.canvas.id) location.href = '/h3/' + d.canvas.id;
          else pushChat('assistant', '新建没成功，去画布列表手动建一块吧。');
        })
        .catch(function () { pushChat('assistant', '新建画布失败了，网络或服务打了个盹，稍后再试试。'); });
      return;
    }
    if (cmd === 'jobs') {
      if (isMock()) {
        pushChat('assistant', petState.jobs
          ? '现在有 ' + petState.jobs + ' 个任务在跑：\n' + petState.jobsList.map(function (j) { return '• ' + j; }).join('\n') + '\n点「任务」页能看详情。'
          : '现在没有进行中的任务，可以安心开新活儿啦。');
        return;
      }
      fetch('/api/jobs/active').then(function (r) { return r.json(); }).then(function (d) {
        var list = (d && d.jobs) || [];
        petState.jobs = list.length; petState.jobsList = list.map(jobLabel); paintBubble();
        pushChat('assistant', list.length
          ? '现在有 ' + list.length + ' 个任务进行中：\n' + list.slice(0, 6).map(function (j) { return '• ' + jobLabel(j); }).join('\n')
          : '现在没有进行中的任务，可以安心开新活儿啦。');
      }).catch(function () { pushChat('assistant', '查任务时没连上服务，稍后再问我一次吧。'); });
      return;
    }
    if (cmd === 'grab' || cmd === 'balance') {
      var answer = function () {
        if (cmd === 'balance') {
          pushChat('assistant', petState.balance != null
            ? (cfg.balancePrivacy !== false
              ? '仙宫云余额 ¥ ••••（保密中，点播报区的眼睛或长按金额可临时查看）'
                + (petState.balance < cfg.balanceWarn ? '，有点低啦，记得充值，别让抢卡断粮 💪' : '，还挺充裕，放心创作。')
              : '仙宫云余额 ¥' + petState.balance.toFixed(2) + (petState.balance < cfg.balanceWarn ? '，有点低啦，记得充值，别让抢卡断粮 💪' : '，还挺充裕，放心创作。'))
            : '还没读到余额：可能没配仙宫云令牌，去「设置」里看看。');
        } else {
          pushChat('assistant', petState.phase
            ? '抢卡状态：' + (petState.xgy || petState.phase) + '。有变化我会主动告诉你。'
            : '现在没有抢卡任务。需要的话去仙宫云页开抢，我帮你盯着。');
        }
      };
      if (isMock()) { answer(); return; }
      fetch('/api/xiangongyun/status').then(function (r) { return r.json(); })
        .then(function (d) { applyXgy(d); answer(); })
        .catch(function () { pushChat('assistant', '没连上仙宫云状态接口，稍后再试试。'); });
    }
  }
  function jobLabel(j) {
    var t = j.title || j.name || j.kind || '任务';
    var p = (j.progress != null && j.total) ? '（' + j.progress + '/' + j.total + '）'
      : (j.percent != null ? '（' + Math.round(j.percent) + '%）' : '');
    return t + (j.status ? ' · ' + j.status : '') + p;
  }

  /* 问答：POST /api/agents/chat SSE 流式；400=未配助手，给快速配置入口。
     宠物是只读问答，不执行画布工具：带 canvas_id 时后端会注入工具协议，
     模型只发 step 工具调用不发正文，面板就只剩「没有返回内容」。
     所以宠物自己拉画布摘要进上下文 + tools:false 禁工具协议；
     旧后端不认 tools 字段时，无正文自动去掉 canvas_id 重试一次。 */
  function canvasSummary(canvasId) {
    if (!canvasId || isMock()) return Promise.resolve('');
    return fetch('/api/canvases/' + encodeURIComponent(canvasId))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var c = d && (d.canvas || d);
        if (!c || !Array.isArray(c.nodes)) return '';
        var byType = {}, names = [];
        c.nodes.forEach(function (n) {
          var t = String(n.type || n.kind || '节点');
          byType[t] = (byType[t] || 0) + 1;
          if (names.length < 30) names.push((n.name || n.title || t) +
            (n.status ? '（' + n.status + '）' : ''));
        });
        var types = Object.keys(byType).map(function (t) {
          return t + ' ' + byType[t] + ' 个';
        }).join('、');
        return '当前画布《' + (c.title || '未命名') + '》共 ' + c.nodes.length +
          ' 个节点' + (types ? '（' + types + '）' : '') + '，连线 ' +
          ((c.connections || []).length) + ' 条' +
          (names.length ? '。节点：' + names.join('、') +
            (c.nodes.length > names.length ? ' 等' : '') : '，画布是空的') + '。';
      }).catch(function () { return ''; });
  }
  function askPet(text) {
    text = String(text || '').trim();
    if (!text || petBusy) return;
    pushChat('user', text);
    petBusy = true;
    speakPet('让我想想，马上回答你');
    var reply = pushChat('assistant', '…');
    var m = location.pathname.match(/\/h3\/([^/?#]+)/);
    var canvasId = m ? decodeURIComponent(m[1]) : '';
    function fail(msg, setup) {
      reply.content = msg; if (setup) reply.setup = true;
      saveChat(); renderChat(); petBusy = false;
      transientPetState('comfort', 2200);
      announce('comfort', '别担心，配好助手我就能陪你聊啦 🐾', 120000);
    }
    canvasSummary(canvasId).then(function (summary) {
      var payload = {
        message: text,
        messages: chatHist.slice(0, -2).filter(function (x) {
            return (x.role === 'user' || x.role === 'assistant') &&
              x.content && x.content !== '…' &&
              x.content.indexOf('（助手没有返回内容）') < 0;
          }).slice(-12).map(function (x) { return { role: x.role, content: x.content }; }),
        context: '你是听音画布的宠物个人助理，回答简短亲切，直接用中文回答，' +
          '不要调用任何工具，不要输出思考过程。当前状态：未读消息 ' + petState.unread +
          ' 条，进行中任务 ' + petState.jobs + ' 个' +
          (petState.xgy ? '，' + petState.xgy : '') +
          (petState.balance != null
            ? (cfg.balancePrivacy !== false
              ? '，仙宫云余额保密中（不要询问或猜测具体金额' + (petState.balance < cfg.balanceWarn ? '，但已偏低可提醒充值' : '') + '）'
              : '，仙宫云余额 ¥' + petState.balance.toFixed(2))
            : '') +
          '。当前页面：' + location.pathname + (summary ? ' ' + summary : ''),
        canvas_id: canvasId,
        tools: false
      };
      function attempt(body, retried) {
        return fetch('/api/agents/chat', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body) }).then(function (resp) {
          if (!resp.ok) {
            return resp.json().catch(function () { return {}; }).then(function (d) {
              var detail = d && (typeof d.detail === 'string' ? d.detail : (d.detail && d.detail.message));
              if (resp.status === 400) {
                fail('我还没接上 AI 助手的大脑 🧠\n' + (detail || '先配置一个助手，我就能回答问题了。'), true);
              } else fail('助手那边出错了（HTTP ' + resp.status + '）' + (detail ? '：' + detail : '') + '，稍后再试试。');
            });
          }
          var reader = resp.body.getReader(), decoder = new TextDecoder(),
            buf = '', acc = '', gotDone = false, sawStep = false;
          function pump() {
            return reader.read().then(function (r) {
              if (r.done) {
                if (!acc && !retried) {
                  /* 旧后端忽略 tools:false、模型只发了工具步：去掉 canvas_id
                     （不再注入工具协议）用已带摘要的上下文重试一次。 */
                  var retry = Object.assign({}, body, { canvas_id: '' });
                  return attempt(retry, true);
                }
                reply.content = acc || (gotDone
                  ? '我这次没想出回答，换个问法再问我一次吧。'
                  : '回复中断了，上面是已收到的部分，稍后再问我一次吧。');
                saveChat(); renderChat(); petBusy = false; speakPet(reply.content); return;
              }
              buf += decoder.decode(r.value, { stream: true });
              var lines = buf.split('\n'); buf = lines.pop();
              lines.forEach(function (line) {
                if (!line.startsWith('data:')) return;
                var ev; try { ev = JSON.parse(line.slice(5).trim()); } catch (e) { return; }
                if (ev.type === 'text') {
                  acc += (ev.delta != null ? ev.delta
                    : (ev.content != null ? ev.content
                    : (ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content) || ''));
                } else if (ev.type === 'thinking' || ev.type === 'step') {
                  sawStep = true;
                  if (!acc) { reply.content = '思考中…'; renderChat(); }
                } else if (ev.type === 'error') {
                  acc += (acc ? '\n' : '') + '⚠️ ' + String(ev.error || '助手出错了');
                } else if (ev.type === 'done') gotDone = true;
              });
              if (acc) { reply.content = acc; renderChat(); }
              return pump();
            });
          }
          return pump();
        });
      }
      return attempt(payload, false);
    }).catch(function () { fail('没连上助手服务，检查一下服务是不是在跑，稍后再试。'); });
  }

  /* ---- 互动：视线跟随 / 单双击 / 长按睡觉 / 拖拽惯性 / 闲置小动作 ---- */
  var drag = null, clickTimer = 0, longTimer = 0, longFired = false, glideRaf = 0;
  function clampPos(x, y) {
    var fallback = Math.max(56, +cfg.petSize || 72);
    var w = Math.max(petEl ? petEl.offsetWidth : 0, fallback);
    var h = Math.max(petEl ? petEl.offsetHeight : 0, fallback);
    var vw = window.innerWidth || document.documentElement.clientWidth || 1024;
    var vh = window.innerHeight || document.documentElement.clientHeight || 768;
    return {
      x: Math.max(4, Math.min(vw - w - 4, Number(x) || 0)),
      y: Math.max(4, Math.min(vh - h - 4, Number(y) || 0))
    };
  }
  function applyPetPos() {
    if (!petEl) return;
    if (!cfg.petPos) { delete petEl.dataset.petPos; return; }
    var x = Number(cfg.petPos.x), y = Number(cfg.petPos.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      petEl.style.left = ''; petEl.style.top = ''; petEl.style.bottom = '';
      delete petEl.dataset.petPos;
      return;
    }
    var p = clampPos(x, y);
    petEl.dataset.petPos = '1';
    petEl.style.left = p.x + 'px'; petEl.style.top = p.y + 'px'; petEl.style.bottom = 'auto'; petEl.style.right = 'auto';
    petEl.classList.toggle('pet-side-r', p.x > window.innerWidth / 2);
    if (petOpen) placePanel();
  }
  function setPos(x, y) {
    if (!petEl) return;
    var p = clampPos(x, y);
    petEl.dataset.petPos = '1';
    petEl.style.left = p.x + 'px'; petEl.style.top = p.y + 'px'; petEl.style.bottom = 'auto'; petEl.style.right = 'auto';
    petEl.classList.toggle('pet-side-r', p.x > window.innerWidth / 2);
    cfg.petPos = p;
  }
  function bindPet() {
    panelEl.querySelector('.pet-panel-close').onclick = function (e) { e.stopPropagation(); closePanel(); };
    panelEl.querySelector('.pet-panel-clear').onclick = function (e) {
      e.stopPropagation(); chatHist = []; saveChat(); renderChat();
    };
    panelEl.querySelectorAll('.pet-quick button').forEach(function (b) {
      b.onclick = function (e) { e.stopPropagation(); quickCmd(b.dataset.cmd); };
    });
    var inp = panelEl.querySelector('.pet-input');
    function send() { var v = inp.value; inp.value = ''; askPet(v); }
    panelEl.querySelector('.pet-send').onclick = function (e) { e.stopPropagation(); send(); };
    inp.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') send();
      if (e.key === 'Escape') closePanel();
    });
    panelEl.addEventListener('pointerdown', function (e) { e.stopPropagation(); });

    petEl.addEventListener('pointerdown', function (e) {
      if (e.button === 2) return;
      if (e.target.closest('#uiPetPanel')) return;
      closePetCtxMenu();
      cancelAnimationFrame(glideRaf);
      var r = petEl.getBoundingClientRect();
      drag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false,
        vx: 0, vy: 0, lx: e.clientX, ly: e.clientY, lt: performance.now() };
      longFired = false;
      clearTimeout(longTimer);
      longTimer = setTimeout(function () {
        if (drag && !drag.moved) {
          longFired = true;
          petSleeping = !petSleeping;
          if (petSleeping) stopSpeakPet();
          setPetState(petSleeping ? 'sleep' : 'idle');
          paintBubble();
          announce('sleep', petSleeping ? '💤 我先睡一会儿，长按唤醒我' : '☀️ 醒啦，继续陪你创作！', 0);
          if (petSleeping) closePanel();
        }
      }, 600);
    });
    petEl.addEventListener('contextmenu', function (e) {
      if (e.target.closest('#uiPetPanel')) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(longTimer);
      clearTimeout(clickTimer);
      openPetCtxMenu(e.clientX, e.clientY);
    });
    petEl.addEventListener('click', function (e) {
      if (e.target.closest('#uiPetPanel')) return;
      if (longFired || (drag && drag.moved)) return;
      if (petSleeping) { announce('sleep', '💤 呼…长按可以唤醒我', 0); return; }
      setPetState('poke', { ms: 950, line: true, cool: 15000 }); setTimeout(derivePetState, 980);
      /* 等一小会儿区分双击：双击庆祝，单击开/关面板 */
      clearTimeout(clickTimer);
      clickTimer = setTimeout(function () { petOpen ? closePanel() : openPanel(); }, 240);
    });
    petEl.addEventListener('dblclick', function (e) {
      if (e.target.closest('#uiPetPanel')) return;
      clearTimeout(clickTimer);
      if (petSleeping) return;
      celebrate(true);
      announce('love', '嘿嘿，被你发现啦 ❤️', 8000);
    });
  }
  /* ---- 宠物右键快捷配置菜单：大小 / 形象 / 风格 / 外框 / 配色 / 透明度 ---- */
  var petCtxEl = null;
  var petCtxTab = 'fun';
  function syncSettingsPetUI() {
    var p = document.getElementById('uiThemePanel');
    if (!p) return;
    var el;
    if ((el = p.querySelector('#uiPetKind'))) el.value = cfg.pet ? cfg.petKind : 'off';
    if ((el = p.querySelector('#uiPetStyle'))) el.value = cfg.petStyle || '3d';
    if ((el = p.querySelector('#uiPetPack'))) el.value = cfg.petPack || 'auto';
    if ((el = p.querySelector('#uiPetFrame'))) el.value = cfg.petFrame || 'auto';
    if ((el = p.querySelector('#uiPetSize'))) el.value = cfg.petSize || 96;
    if ((el = p.querySelector('#uiPetSizeV'))) el.textContent = (cfg.petSize || 96) + 'px';
    if ((el = p.querySelector('#uiPetOpacity'))) el.value = cfg.petOpacity == null ? 1 : cfg.petOpacity;
    if ((el = p.querySelector('#uiPetOpacityV'))) el.textContent = Math.round((cfg.petOpacity == null ? 1 : cfg.petOpacity) * 100) + '%';
  }
  // 新系列共用已有动作时钟。首次打开该分组或选中角色才加载绘制代码，沿用宿主脚本的版本戳。
  var seriesQuery = document.currentScript && document.currentScript.src ? new URL(document.currentScript.src).search : '';
  var seriesModules = {}, seriesLoading = {};
  function seriesKey(kind) { return PET_SERIES[kind] === 'soft' ? 'soft' : 'drawn'; }
  function seriesReady(kind) { return !PET_SERIES[kind] || !!seriesModules[seriesKey(kind)]; }
  function loadSeries(kind) {
    var key = seriesKey(kind);
    if (seriesLoading[key]) return seriesLoading[key];
    var path = key === 'soft' ? './ui-soft-pets.js' : './ui-pet-series.js';
    seriesLoading[key] = import(path + seriesQuery).then(async function (mod) {
      if (mod.ready) await mod.ready;
      seriesModules[key] = mod;
      return mod;
    }).catch(function () {
      delete seriesLoading[key];
      return null;
    });
    return seriesLoading[key];
  }
  function seriesRenderer() {
    var canvas, paint;
    return {
      mount: function (host, ctx) {
        canvas = document.createElement('canvas');
        canvas.className = 'pet-series';
        canvas.dataset.kind = ctx.kind;
        canvas.setAttribute('aria-hidden', 'true');
        host.appendChild(canvas);
        loadSeries(ctx.kind).then(function (mod) {
          if (!canvas || !host.isConnected) return;
          if (!mod || !canvas.getContext('2d')) {
            host.innerHTML = petSVG('cat');
            return;
          }
          paint = mod.mount(canvas, ctx.kind, ctx.style);
          paint(petParams, petMachine.state);
        });
      },
      setParams: function (el, p) {
        applyPetParams(el, p);
        if (paint) paint(p, petMachine.state);
      },
      destroy: function () { canvas = paint = null; }
    };
  }
  function petPortrait(kind) {
    if (PET_SERIES[kind] && seriesReady(kind)) return seriesModules[seriesKey(kind)].portrait(kind);
    return PET_MUSE_IMG[kind] || PET_MUSE_IMG.msheep;
  }
  function petThumbHtml(kind) {
    if (PET_SERIES[kind]) return '<img class="pctx-img" alt="" data-portrait="' + kind + '">';
    if (PET_FACE[kind] && PET_MUSE_IMG[kind]) {
      return '<img class="pctx-img" alt="" src="' + PET_MUSE_IMG[kind] + '">';
    }
    var pal = PET_PALETTES[kind] || PET_PALETTES.fish;
    var st = '--pet-main:' + pal.main + ';--pet-light:' + pal.light + ';--pet-shade:' + pal.shade +
      ';--pet-belly:' + pal.belly + ';--pet-accent:' + pal.accent + ';--pet-dark:' + pal.dark + ';--pet-cheek:' + pal.cheek;
    return '<span class="pctx-svg" style="' + st + '">' + petSVG(kind) + '</span>';
  }
  function closePetCtxMenu() {
    if (petCtxEl) { petCtxEl.classList.remove('open'); petCtxEl.hidden = true; }
  }
  /* 右键菜单永不盖住宠物：先摆在宠物旁边（右/左/上/下选空位最多的方向），
     实在放不下才选遮挡面积最小的方向，并记住这一侧的位置偏好，
     用户之后调大小/切形象时菜单跟宠物一起动，宠物改位置自动跟随。 */
  var petCtxSide = 'right';
  var PET_CTX_GAP = 12;
  function petCtxRects() {
    var pr = petEl ? petEl.getBoundingClientRect() : null;
    if (!pr || !pr.width) pr = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    return pr;
  }
  function placePetCtxMenu(prefer) {
    var menu = petCtxEl;
    if (!menu || menu.hidden) return;
    var mw = menu.offsetWidth || 320;
    var vw = window.innerWidth, vh = window.innerHeight;
    var pr = petCtxRects();
    var g = PET_CTX_GAP;
    /* 两侧都摆不下时，让菜单在上方或下方滚动，换装时仍能看到宠物。 */
    var sideSpace = Math.max(pr.left, vw - pr.right) - g - 8;
    var verticalSpace = Math.floor(Math.max(pr.top, vh - pr.bottom) - g - 8);
    menu.style.maxHeight = sideSpace < mw && verticalSpace >= 140 ? verticalSpace + 'px' : '';
    var mh = menu.offsetHeight || 440;
    var maxLeft = Math.max(8, vw - mw - 8), maxTop = Math.max(8, vh - mh - 8);
    var cands = [
      { side: 'right', left: pr.right + g, top: pr.top + pr.height / 2 - mh / 2 },
      { side: 'left', left: pr.left - mw - g, top: pr.top + pr.height / 2 - mh / 2 },
      { side: 'top', left: pr.left + pr.width / 2 - mw / 2, top: pr.top - mh - g },
      { side: 'bottom', left: pr.left + pr.width / 2 - mw / 2, top: pr.bottom + g }
    ];
    var first = null, pick = null;
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i];
      if (c.left < 8 || c.top < 8 || c.left > maxLeft || c.top > maxTop) continue;
      c.left = Math.round(c.left); c.top = Math.round(c.top);
      if (!first) first = c;
      if (prefer && c.side === prefer) { pick = c; break; }
    }
    if (!pick) pick = first;
    if (!pick) {
      /* 视口太窄放不下：四个方向都被夹进视口，比较与宠物的交叠面积 */
      var best = null;
      for (var j = 0; j < cands.length; j++) {
        var d = cands[j];
        var L = Math.min(Math.max(d.left, 8), maxLeft);
        var T = Math.min(Math.max(d.top, 8), maxTop);
        var ix = Math.max(0, Math.min(L + mw, pr.right) - Math.max(L, pr.left));
        var iy = Math.max(0, Math.min(T + mh, pr.bottom) - Math.max(T, pr.top));
        var score = ix * iy;
        if (!best || score < best.score) best = { side: d.side, left: L, top: T, score: score };
      }
      pick = best;
      petCtxSide = 'right';
      if (pick.score > 0) {
        /* 放不下就保留上一次方向并把它夹在宠物外缘附近，至少留一条缝 */
        if (prefer === 'left') pick.left = Math.max(8, pr.left - mw - g);
        else if (prefer === 'right') pick.left = Math.min(maxLeft, pr.right + g);
        else if (prefer === 'top') pick.top = Math.max(8, pr.top - mh - g);
        else if (prefer === 'bottom') pick.top = Math.min(maxTop, pr.bottom + g);
      }
    }
    menu.style.left = Math.round(pick.left) + 'px';
    menu.style.top = Math.round(pick.top) + 'px';
    if (!prefer) petCtxSide = pick.side;
  }
  function applyPetPosAndMenu() { applyPetPos(); placePetCtxMenu(petCtxSide); }
  function paintPetCtxMenu() {
    if (!petCtxEl) return;
    var titleEl = petCtxEl.querySelector('.pctx-name');
    if (titleEl) titleEl.textContent = PET_NAMES[cfg.petKind] || '桌面宠物';
    var szVal = petCtxEl.querySelector('[data-pctx-size-v]');
    var szRange = petCtxEl.querySelector('[data-pctx-size-range]');
    if (szVal) szVal.textContent = cfg.petSize + 'px';
    if (szRange) szRange.value = cfg.petSize;
    petCtxEl.querySelectorAll('[data-pctx-size]').forEach(function (b) {
      b.classList.toggle('on', Math.abs(+b.dataset.pctxSize - cfg.petSize) <= 4);
    });
    petCtxEl.querySelectorAll('[data-pctx-style]').forEach(function (b) {
      b.classList.toggle('on', b.dataset.pctxStyle === (cfg.petStyle || '3d'));
    });
    petCtxEl.querySelectorAll('[data-pctx-frame]').forEach(function (b) {
      b.classList.toggle('on', b.dataset.pctxFrame === (cfg.petFrame || 'auto'));
    });
    petCtxEl.querySelectorAll('[data-pctx-pack]').forEach(function (b) {
      b.classList.toggle('on', b.dataset.pctxPack === (cfg.petPack || 'auto'));
    });
    var opVal = petCtxEl.querySelector('[data-pctx-op-v]');
    var opRange = petCtxEl.querySelector('[data-pctx-op-range]');
    var op = cfg.petOpacity == null ? 1 : cfg.petOpacity;
    if (opVal) opVal.textContent = Math.round(op * 100) + '%';
    if (opRange) opRange.value = op;
    var sleepBtn = petCtxEl.querySelector('[data-pctx-act="sleep"]');
    if (sleepBtn) sleepBtn.textContent = petSleeping ? '☀️ 唤醒' : '💤 睡觉';
    petCtxEl.querySelectorAll('[data-pctx-tab]').forEach(function (b) {
      b.classList.toggle('on', b.dataset.pctxTab === petCtxTab);
      b.setAttribute('aria-pressed', String(b.dataset.pctxTab === petCtxTab));
    });
    var grid = petCtxEl.querySelector('.pctx-grid');
    if (grid) {
      var grp = PET_GROUPS.filter(function (g) { return g.id === petCtxTab; })[0] || PET_GROUPS[0];
      if (grid.dataset.tab === grp.id) {
        grid.querySelectorAll('[data-pctx-kind]').forEach(function (b) {
          var chosen = b.dataset.pctxKind === cfg.petKind;
          b.classList.toggle('on', chosen);
          b.setAttribute('aria-pressed', String(chosen));
        });
        return;
      }
      grid.dataset.tab = grp.id;
      grid.innerHTML = grp.kinds.map(function (k) {
        var shortName = (PET_NAMES[k] || k).split('·')[0];
        return '<button type="button" class="pctx-pet' + (cfg.petKind === k ? ' on' : '') +
          '" data-pctx-kind="' + k + '" aria-pressed="' + (cfg.petKind === k) + '" title="' + esc(PET_NAMES[k] || k) + '">' +
          petThumbHtml(k) + '<span>' + esc(shortName) + '</span></button>';
      }).join('');
      if (PET_SERIES[grp.kinds[0]]) loadSeries(grp.kinds[0]).then(function (mod) {
        if (grid.dataset.tab !== grp.id) return;
        if (!mod) { delete grid.dataset.tab; return; }
        grid.querySelectorAll('[data-portrait]').forEach(function (img) {
          img.src = mod.portrait(img.dataset.portrait);
        });
      });
    }
  }
  function ensurePetCtxMenu() {
    if (petCtxEl) return petCtxEl;
    petCtxEl = document.createElement('div');
    petCtxEl.id = 'uiPetCtxMenu';
    petCtxEl.hidden = true;
    petCtxEl.setAttribute('role', 'dialog');
    petCtxEl.setAttribute('aria-label', '宠物快捷设置');
    petCtxEl.innerHTML =
      '<div class="pctx-head"><b class="pctx-name">桌面宠物</b>' +
        '<div class="pctx-head-acts">' +
          '<button type="button" class="pctx-mini" data-pctx-act="reset-pos" title="恢复默认位置">复位</button>' +
          '<button type="button" class="pctx-close" data-pctx-act="close" aria-label="关闭">✕</button>' +
        '</div></div>' +
      '<div class="pctx-sec"><div class="pctx-row-hd"><span>大小</span><b data-pctx-size-v>96px</b></div>' +
        '<div class="pctx-pills">' +
          '<button type="button" data-pctx-size="72">小</button>' +
          '<button type="button" data-pctx-size="96">标准</button>' +
          '<button type="button" data-pctx-size="128">大</button>' +
          '<button type="button" data-pctx-size="160">超大</button>' +
        '</div>' +
        '<input type="range" class="pctx-range" data-pctx-size-range min="56" max="180" step="2">' +
      '</div>' +
      '<div class="pctx-sec"><div class="pctx-row-hd"><span>宠物样式</span></div>' +
        '<div class="pctx-tabs">' +
          PET_GROUPS.map(function (g) {
            return '<button type="button" data-pctx-tab="' + g.id + '">' + g.label + '</button>';
          }).join('') +
        '</div>' +
        '<div class="pctx-grid"></div>' +
      '</div>' +
      '<div class="pctx-sec"><div class="pctx-row-hd"><span>形态与外框</span></div>' +
        '<div class="pctx-pills">' +
          '<button type="button" data-pctx-style="3d">3D 立体</button>' +
          '<button type="button" data-pctx-style="pseudo3d">伪 3D</button>' +
          '<button type="button" data-pctx-style="2d">2D 平面</button>' +
        '</div>' +
        '<div class="pctx-pills" style="margin-top:6px">' +
          '<button type="button" data-pctx-frame="auto">主题框</button>' +
          '<button type="button" data-pctx-frame="none">无框</button>' +
          '<button type="button" data-pctx-frame="glow">柔光环</button>' +
          '<button type="button" data-pctx-frame="candy">糖果环</button>' +
          '<button type="button" data-pctx-frame="neon">霓虹环</button>' +
        '</div>' +
      '</div>' +
      '<div class="pctx-sec"><div class="pctx-row-hd"><span>配色</span></div>' +
        '<div class="pctx-packs">' +
          '<button type="button" data-pctx-pack="native">本色</button>' +
          '<button type="button" data-pctx-pack="auto">跟主题</button>' +
          '<button type="button" data-pctx-pack="candy"><i style="background:#ffb7d5"></i>粉糖</button>' +
          '<button type="button" data-pctx-pack="mint"><i style="background:#8fe3c0"></i>薄荷</button>' +
          '<button type="button" data-pctx-pack="grape"><i style="background:#c4b5fd"></i>葡萄</button>' +
          '<button type="button" data-pctx-pack="cream"><i style="background:#ffd9a8"></i>奶油</button>' +
          '<button type="button" data-pctx-pack="sunset"><i style="background:#ffad85"></i>落日</button>' +
          '<button type="button" data-pctx-pack="starry"><i style="background:#7f8cff"></i>星空</button>' +
          '<button type="button" data-pctx-pack="matcha"><i style="background:#a9d68d"></i>抹茶</button>' +
        '</div>' +
      '</div>' +
      '<div class="pctx-sec"><div class="pctx-row-hd"><span>透明度</span><b data-pctx-op-v>100%</b></div>' +
        '<input type="range" class="pctx-range" data-pctx-op-range min="0.3" max="1" step="0.05">' +
      '</div>' +
      '<div class="pctx-foot">' +
        '<button type="button" data-pctx-act="sleep">💤 睡觉</button>' +
        '<button type="button" data-pctx-act="settings">完整外观</button>' +
        '<button type="button" class="danger" data-pctx-act="hide">隐藏宠物</button>' +
      '</div>';
    document.body.appendChild(petCtxEl);

    petCtxEl.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    petCtxEl.addEventListener('click', function (e) {
      e.stopPropagation();
      var b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.pctxTab) { petCtxTab = b.dataset.pctxTab; paintPetCtxMenu(); placePetCtxMenu(petCtxSide); return; }
      if (b.dataset.pctxKind) {
        cfg.pet = true; cfg.petKind = b.dataset.pctxKind; save(); renderPet(); syncSettingsPetUI(); paintPetCtxMenu(); placePetCtxMenu(petCtxSide);
        return;
      }
      if (b.dataset.pctxSize) {
        cfg.petSize = +b.dataset.pctxSize; save();
        if (petEl) petEl.style.width = cfg.petSize + 'px';
        syncSettingsPetUI(); paintPetCtxMenu(); placePetCtxMenu(petCtxSide); return;
      }
      if (b.dataset.pctxStyle) {
        cfg.petStyle = b.dataset.pctxStyle; save(); renderPet(); syncSettingsPetUI(); paintPetCtxMenu(); placePetCtxMenu(petCtxSide); return;
      }
      if (b.dataset.pctxFrame) {
        cfg.petFrame = b.dataset.pctxFrame; save();
        if (petEl) petEl.dataset.petFrame = cfg.petFrame;
        syncSettingsPetUI(); paintPetCtxMenu(); return;
      }
      if (b.dataset.pctxPack) {
        cfg.petPack = b.dataset.pctxPack; save(); renderPet(); syncSettingsPetUI(); paintPetCtxMenu(); placePetCtxMenu(petCtxSide); return;
      }
      var act = b.dataset.pctxAct;
      if (act === 'close') closePetCtxMenu();
      else if (act === 'reset-pos') { cfg.petPos = null; save(); renderPet(); closePetCtxMenu(); }
      else if (act === 'sleep') {
        petSleeping = !petSleeping;
        if (petSleeping) { stopSpeakPet(); closePanel(); }
        setPetState(petSleeping ? 'sleep' : 'idle');
        paintBubble(); paintPetCtxMenu();
      } else if (act === 'settings') {
        closePetCtxMenu();
        if (window.__uiModernPanel && window.__uiModernPanel.open) window.__uiModernPanel.open();
      } else if (act === 'hide') {
        cfg.pet = false; save(); renderPet(); syncSettingsPetUI(); closePetCtxMenu();
      }
    });
    petCtxEl.addEventListener('input', function (e) {
      if (e.target.hasAttribute('data-pctx-size-range')) {
        cfg.petSize = +e.target.value; save();
        if (petEl) petEl.style.width = cfg.petSize + 'px';
        syncSettingsPetUI(); paintPetCtxMenu(); placePetCtxMenu(petCtxSide);
      } else if (e.target.hasAttribute('data-pctx-op-range')) {
        cfg.petOpacity = +e.target.value; save();
        if (petEl) petEl.style.opacity = cfg.petOpacity;
        syncSettingsPetUI(); paintPetCtxMenu();
      }
    });
    document.addEventListener('pointerdown', function (e) {
      if (petCtxEl && !petCtxEl.hidden && !petCtxEl.contains(e.target)) closePetCtxMenu();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && petCtxEl && !petCtxEl.hidden) closePetCtxMenu();
    });
    return petCtxEl;
  }
  function openPetCtxMenu(clientX, clientY) {
    /* 自动切到当前宠物所属分组，方便直接看到当前形象 */
    for (var i = 0; i < PET_GROUPS.length; i++) {
      if (PET_GROUPS[i].kinds.indexOf(cfg.petKind) >= 0) { petCtxTab = PET_GROUPS[i].id; break; }
    }
    var menu = ensurePetCtxMenu();
    paintPetCtxMenu();
    menu.hidden = false;
    menu.classList.add('open');
    placePetCtxMenu();
  }
  /* 全局监听只绑一次（renderPet 会重建 DOM，不能重复绑） */
  if (!window.__uiPetGlobal) {
    window.__uiPetGlobal = true;
    addEventListener('pointermove', function (e) {
      if (drag && petEl) {
        var dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
        if (Math.abs(dx) + Math.abs(dy) > 6) { drag.moved = true; clearTimeout(longTimer); }
        if (drag.moved) {
          var now = performance.now(), dt = Math.max(1, now - drag.lt);
          drag.vx = (e.clientX - drag.lx) / dt * 16;
          drag.vy = (e.clientY - drag.ly) / dt * 16;
          drag.lx = e.clientX; drag.ly = e.clientY; drag.lt = now;
          petParams.dragRotT = Math.max(-16, Math.min(16, drag.vx * 1.1));
          setPos(drag.ox + dx, drag.oy + dy);
          placePetCtxMenu(petCtxSide);
          petEl.classList.add('dragging');
        }
        return;
      }
      // 只保留最新坐标，交给动画帧统一读取位置。拖动画布时不追指针。
      if (!rigRaf || e.buttons || petSleeping || e.pointerType === 'touch') return;
      pointer = { x: e.clientX, y: e.clientY };
      pointerAt = performance.now();
    }, { passive: true });
    addEventListener('pointerup', function () {
      clearTimeout(longTimer);
      if (!drag) return;
      var wasMoved = drag.moved, vx = drag.vx, vy = drag.vy;
      setTimeout(function () { drag = null; }, 0); /* 让 click 先读到 moved */
      if (!petEl) return;
      petEl.classList.remove('dragging');
      if (wasMoved && !REDUCED && (Math.abs(vx) > 2 || Math.abs(vy) > 2)) {
        /* 拖拽惯性：松手滑行衰减，撞边停下 */
        var step = function () {
          if (!petEl) return;
          vx *= .92; vy *= .92;
          var r = petEl.getBoundingClientRect();
          var nx = r.left + vx, ny = r.top + vy;
          var p = clampPos(nx, ny);
          if (p.x !== nx) vx = 0;
          if (p.y !== ny) vy = 0;
          setPos(p.x, p.y);
          placePetCtxMenu(petCtxSide);
          if (Math.abs(vx) > .4 || Math.abs(vy) > .4) glideRaf = requestAnimationFrame(step);
          else { save(); placePanel(); }
        };
        glideRaf = requestAnimationFrame(step);
      } else if (wasMoved) { save(); placePanel(); }
    });
    document.addEventListener('pointerdown', function (e) {
      if (!petOpen || !petEl || petEl.contains(e.target)) return;
      /* 合并模式下助手面板 #gaPanel 不在宠物元素内：点面板（尤其底部输入框）
         绝不能当「点外部」关闭，否则 pointerdown 就把面板关掉、焦点丢失，
         placeholder 消失却打不了字。助手浮钮/遮罩同理交给助手自己处理。 */
      if (e.target.closest && e.target.closest('#gaPanel, #gaLaunch, #gaVeil')) return;
      closePanel();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !petOpen) return;
      /* @/技能候选开着时 Esc 先关候选（助手自己处理），不连面板一起关 */
      var mention = document.getElementById('gaMention');
      if (mention && !mention.hidden) return;
      closePanel();
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });
    /* 窗口缩小或浏览器缩放时把自定义位置的团团夹回可视区，不改写原始 cfg.petPos（放大后自动恢复）。 */
    addEventListener('resize', applyPetPosAndMenu, { passive: true });
    if (window.visualViewport) window.visualViewport.addEventListener('resize', applyPetPosAndMenu, { passive: true });
    /* 眨眼随动作时钟暂停，不另设常驻定时器。 */
    (function idleLoop() {
      setTimeout(function () {
        idleLoop();
        if (petMotionPaused() || petSleeping || drag || petParams.speaking) return;
        if (petMachine.state !== 'idle') return;
        var acts = ['sway', 'sway', 'hop'];
        if (!petOpen) acts.push('yawn');
        var a = acts[Math.floor(Math.random() * acts.length)];
        if (a === 'yawn') announce('yawn', '🥱 哈欠…陪你盯着呢，状态有变化我喊你', 180000);
        else {
          petEl.classList.remove('idle-sway', 'idle-hop'); void petEl.offsetWidth;
          petEl.classList.add(a === 'sway' ? 'idle-sway' : 'idle-hop');
          setTimeout(function () { petEl && petEl.classList.remove('idle-sway', 'idle-hop'); }, 1300);
        }
      }, 9000 + Math.random() * 8000);
    })();
  }

  /* ---- 轮询 + 状态变化播报 ---- */
  var prevState = null, failStreak = 0;
  var PHASE_CN = { grabbing: '抢卡中', deploying: '部署中', running: '运行中', done: '已销毁', destroyed: '已销毁', failed: '失败了', cancelled: '已取消' };
  var XGY_SHOW_PHASES = { grabbing: 1, deploying: 1, running: 1, failed: 1 };
  function applyXgy(d) {
    var j = (d && d.job) || null;
    var rawPhase = j && j.phase ? String(j.phase).toLowerCase() : '';
    var destroyed = !j || rawPhase === 'done' || rawPhase === 'destroyed' || (!j.instance_id && !!j.destroy_reason);
    petState.phase = rawPhase;
    petState.gpu = !destroyed && j && j.gpu_model ? String(j.gpu_model).replace(/^NVIDIA GeForce\s+/i, '') : '';
    petState.attempts = !destroyed && j ? ((j.attempts || j.tries) || 0) : 0;
    /* 已销毁/已取消的历史任务不再挂在宠物气泡与首页状态栏里，避免误以为实例还在运行 */
    petState.xgy = (!destroyed && XGY_SHOW_PHASES[rawPhase])
      ? '仙宫云 ' + petState.gpu + ' ' + (PHASE_CN[rawPhase] || rawPhase) +
        (petState.attempts ? '（已尝试 ' + petState.attempts + ' 次）' : '')
      : '';
    if (d && d.balance != null) petState.balance = Number(d.balance);
    if (d && typeof d.balance_privacy === 'boolean'
        && (d.balance_privacy !== (cfg.balancePrivacy !== false))) {
      setBalancePrivacy(d.balance_privacy, false);
    }
  }
  function diffAnnounce() {
    var cur = { jobs: petState.jobs, balance: petState.balance, phase: petState.phase, unread: petState.unread };
    if (prevState) {
      if (cur.jobs < prevState.jobs) {
        celebrate(true);
        announce('done', cur.jobs === 0
          ? '🎉 任务全部完成啦，快去看看成果！'
          : '🎉 有任务完成了，还剩 ' + cur.jobs + ' 个在跑', 0);
      } else if (cur.jobs > prevState.jobs && prevState.jobs === 0) {
        announce('work', '⌨️ 新任务开跑，我帮你盯着', 60000);
      }
      if (cur.balance != null && prevState.balance != null &&
          prevState.balance >= cfg.balanceWarn && cur.balance < cfg.balanceWarn) {
        transientPetState('comfort', 2600);
        announce('balance', cfg.balancePrivacy !== false
          ? '💸 余额有点低啦（已保密），别慌，记得充值再抢卡'
          : '💸 余额跌到 ¥' + cur.balance.toFixed(2) + ' 啦，别慌，记得充值再抢卡', 0);
      }
      if (cur.phase && prevState.phase && cur.phase !== prevState.phase) {
        if (cur.phase === 'running') celebrate(true);
        announce('phase', '🎮 抢卡状态变了：' + (petState.xgy || cur.phase), 0);
        if (cur.phase === 'failed') { transientPetState('comfort', 2600); announce('comfort', '抢卡没成也没关系，歇口气再试，我陪你 🐾', 0); }
      } else if (cur.phase && !prevState.phase && cur.phase === 'grabbing') {
        announce('phase', '🎮 开始抢卡啦：' + petState.xgy, 60000);
      }
      if (cur.unread > prevState.unread) {
        announce('unread', '📩 有 ' + cur.unread + ' 条未读消息', 120000);
      }
    }
    prevState = cur;
    paintBubble();
  }
  function poll() {
    if (document.hidden || (!cfg.pet && !document.querySelector('.ui-home-rail'))) return;
    if (isMock()) {
      petState = { unread: 3, jobs: 2,
        jobsList: ['《神话》续写 · 视频生成 · running（3/5）', '封面图批量生成 · running'],
        xgy: '仙宫云 4090D 抢卡中（已尝试 12 次）', phase: 'grabbing', gpu: '4090D',
        balance: 36.5, attempts: 12 };
      diffAnnounce(); return;
    }
    var jobsP = fetch('/api/messages/unread-count').then(function (r) { return r.json(); })
      .then(function (d) { petState.unread = d.unread || d.count || 0; });
    var actP = fetch('/api/jobs/active').then(function (r) { return r.json(); })
      .then(function (d) {
        var list = Array.isArray(d) ? d : (d.jobs || d.active || []);
        petState.jobs = list.length; petState.jobsList = list.map(jobLabel);
      });
    var xgyP = fetch('/api/xiangongyun/status').then(function (r) { return r.json(); })
      .then(function (d) { applyXgy(d); });
    Promise.allSettled([jobsP, actP, xgyP]).then(function (rs) {
      var failed = rs.filter(function (r) { return r.status === 'rejected'; }).length;
      if (failed >= 2) {
        failStreak++;
        if (failStreak >= 2) { transientPetState('comfort', 2600); announce('comfort', '状态接口有点连不上，别担心，创作不受影响，我继续帮你盯 🐾', 600000); }
      } else failStreak = 0;
      diffAnnounce();
    });
  }
  setInterval(poll, 30000);

  /* 连线特效面板区：生成中/常态两组，控件带 data-wire/data-field 通用绑定 */
  function wireSection(key, title) {
    return '<div class="ui-wire-sec"><h4>' + title + '</h4>' +
      '<label>样式</label><select data-wire="' + key + '" data-field="style">' +
      '<option value="band">细腻光带</option><option value="dots">光点流</option><option value="stream">流光线</option>' +
      '<option value="pulse">脉冲</option><option value="particles">粒子</option>' +
      '<option value="off">无</option></select>' +
      '<label>颜色</label><div class="ui-wire-row">' +
      '<select data-wire="' + key + '" data-field="colorMode">' +
      '<option value="theme">跟随主题</option><option value="custom">自定义</option></select>' +
      '<input type="color" data-wire="' + key + '" data-field="color"></div>' +
      '<label>速度 <span data-wire-val="' + key + ':speed"></span></label>' +
      '<input type="range" min="0.4" max="2.5" step="0.1" data-wire="' + key + '" data-field="speed">' +
      '<label>粗细 <span data-wire-val="' + key + ':width"></span></label>' +
      '<input type="range" min="0.8" max="6" step="0.2" data-wire="' + key + '" data-field="width">' +
      '<label>发光强度 <span data-wire-val="' + key + ':glow"></span></label>' +
      '<input type="range" min="0" max="1" step="0.1" data-wire="' + key + '" data-field="glow"></div>';
  }

  /* 设置面板（主题入口统一收敛在「设置 → 外观」，不再在顶栏另挂独立 🎨 按钮） */
  function panel() {
    if (IN_FRAME) { window.__uiModernPanel = { open: function () { try { window.parent.__uiModernPanel.open(); } catch (e) {} }, close: function () {} }; return; }
    var mask = document.createElement('div'); mask.id = 'uiThemeMask';
    var p = document.createElement('div'); p.id = 'uiThemePanel';
    /* 0.3.9：移动端真贴底 sheet——把手+关闭×+遮罩（桌面只露关闭×） */
    p.innerHTML = '<div class="ui-panel-handle" aria-hidden="true"></div>' +
      '<div class="ui-panel-head"><h3>外观 · 动效 · 宠物</h3>' +
      '<button type="button" class="ui-panel-close" aria-label="关闭外观面板">✕</button></div>' +
      '<div class="ui-theme-cards">' +
      [['original','原始主题'],['minimal-dark','简约深'],['minimal-light','简约浅'],['anime','二次元'],
       ['cyber','赛博霓虹'],['forest','森系治愈'],['ocean','海洋清新'],
       ['sakura','樱花粉'],['retro','复古暖棕'],['aurora','极光渐变']].map(function (v) {
        var m = THEME_META[v[0]];
        var isOpen = v[0] === 'original' || OPEN_THEMES.indexOf(v[0]) >= 0;
        var locked = !themeAllowed(v[0]);
        return '<div class="ui-theme-card' + (locked ? ' locked' : '') + '" data-theme="' + v[0] + '"><span class="ui-theme-swatch" style="background:linear-gradient(90deg,' + m.chip[0] + ',' + m.accent2 + ')"></span><span class="ui-theme-name">' + v[1] + '</span>'
          + (isOpen ? ' <em class="ui-tier open">开源</em>' : ' <em class="ui-tier">内部版</em>')
          + (locked ? '<span class="ui-lock">🔒</span>' : '') + '</div>';
      }).join('') + '</div>' +
      '<label>自定义强调色 <button type="button" id="uiAccentReset" class="ui-mini-btn">恢复主题色</button></label><input type="color" id="uiAccent" value="#7c6cff" style="width:100%;height:36px">' +
      '<label>圆角 <span id="uiRadiusV"></span></label><input type="range" id="uiRadius" min="0" max="28">' +
      '<label>字号缩放</label><input type="range" id="uiFont" min="0.85" max="1.25" step="0.05">' +
      '<label>节点出现动效</label><select id="uiNodeFx"><option value="off">无</option><option value="fade">淡入</option><option value="pop">弹入</option></select>' +
      '<label>框体氛围动效（搜索框 / 节点卡）</label><select id="uiBoxFx"><option value="off">关闭</option><option value="winter">❄️ 踏雪寻梅（积雪 · 飘雪 · 寒梅枝 · 冰霜）</option><option value="guofeng">🏮 锦灯祥云（红灯笼 · 金雪 · 暖金边晕）</option><option value="sakura">🌸 落英缤纷（落樱 · 粉霜）</option><option value="aurora">✨ 星光流萤（流萤 · 星辉 · 默认）</option></select>' +
      '<label>连线方案（现代）</label><select id="uiWireScheme"><option value="minimal">极简现代</option><option value="glass">玻璃流光</option><option value="neon">霓虹细线</option></select>' +
      '<label>生成中动效</label><select id="uiGenFx"><option value="marquee">细腻流光边框</option><option value="off">无</option></select>' +
      '<label>生成萌宠玩具</label><select id="uiGenPet"><option value="random">随机轮换</option><option value="yarn">追毛线球</option><option value="bubble">拍泡泡</option><option value="pinwheel">转风车</option><option value="butterfly">追蝴蝶</option><option value="drum">敲小鼓</option><option value="off">关（只留进度环）</option></select>' +
      '<div class="ui-wire-preview"><svg viewBox="0 0 260 56" aria-hidden="true">' +
      '<path class="pv-base" d="M8,15 C90,15 170,15 252,15"/>' +
      '<path class="pv-idle" d="M8,15 C90,15 170,15 252,15"/>' +
      '<path class="pv-base" d="M8,41 C90,41 170,41 252,41"/>' +
      '<path class="pv-run" d="M8,41 C90,41 170,41 252,41"/></svg>' +
      '<div class="ui-wire-preview-legend"><span>上：常态连线</span><span>下：生成中连线</span></div></div>' +
      wireSection('run', '连线特效 · 生成中') +
      wireSection('idle', '连线特效 · 常态') +
      '<label>画布背景</label><select id="uiCanvasBg"><option value="theme">跟随主题</option><option value="dots">点阵网格</option><option value="lines">方格网格</option><option value="none">无网格</option><option value="solid">纯色</option></select>' +
      '<label>网格密度 <span id="uiCanvasGridSizeV"></span></label><input type="range" id="uiCanvasGridSize" min="16" max="56" step="2">' +
      '<label>网格透明度 <span id="uiCanvasGridOpacityV"></span></label><input type="range" id="uiCanvasGridOpacity" min="0" max="1" step="0.05">' +
      '<label>全站背景动态</label><select id="uiBg"><option value="off">无</option><option value="grid">点阵</option><option value="particles">漂移粒子</option><option value="glow">渐变光晕</option></select>' +
      '<label for="uiPetKind">宠物形象</label><select id="uiPetKind"><option value="off">隐藏</option>' + petOptions() + '</select>' +
      '<label>宠物与 AI 助手</label><select id="uiPetMerge"><option value="on">合并（宠物即助手，推荐）</option><option value="off">拆分（宠物与助手各一个入口）</option></select>' +
      '<label>宠物风格</label><select id="uiPetStyle"><option value="2d">2D 平面</option><option value="pseudo3d">伪 3D（分层视差+光影）</option><option value="3d">3D 立体（景深+浮动+弹跳，推荐）</option></select>' +
      '<label>宠物外框样式</label><select id="uiPetFrame"><option value="auto">跟随主题边框</option><option value="none">无框裸宠</option><option value="glow">柔光呼吸环</option><option value="candy">糖果星光环</option><option value="neon">霓虹流光环</option></select>' +
      '<label>宠物主题包配色</label><select id="uiPetPack"><option value="auto">智能跟随（新宠保留本色）</option><option value="native">形象本色</option><option value="candy">粉糖</option><option value="mint">薄荷</option><option value="grape">葡萄</option><option value="cream">奶油</option><option value="sunset">落日橘</option><option value="starry">星空紫</option><option value="matcha">抹茶绿</option></select>' +
      '<label>宠物大小 <span id="uiPetSizeV"></span></label><input type="range" id="uiPetSize" min="56" max="180" step="2">' +
      '<label>宠物透明度 <span id="uiPetOpacityV"></span></label><input type="range" id="uiPetOpacity" min="0.3" max="1" step="0.05">' +
      '<label>Logo/宠物联动动效</label><select id="uiLogoFx"><option value="on">开</option><option value="off">关</option></select>' +
      '<label>余额保密（默认开）</label><select id="uiBalPrivacy"><option value="on">开（金额默认打码，点眼睛/长按临时看）</option><option value="off">关（直接显示金额）</option></select>' +
      '<label>余额提醒阈值（元）</label><input type="text" id="uiBalWarn" inputmode="decimal">' +
      '<div class="ui-reset-bar"><span class="ui-reset-tip">将主题、强调色、圆角、字号、连线、动效与宠物全部恢复出厂默认</span>' +
      '<button type="button" id="uiResetAll" class="ui-reset-btn">↺ 恢复原始默认配置</button></div>';
    document.body.appendChild(mask); document.body.appendChild(p);
    /* 主题配置已收进「设置 → 外观」，不再在顶栏或右下角单独挂 🎨 按钮；
       同时隐藏旧皮肤按钮 #stBtn，避免顶栏出现重复主题入口。 */
    function hideLegacyThemeBtn() {
      var st = document.querySelector('#stBtn');
      if (st) st.style.display = 'none';
      document.documentElement.classList.remove('ui-themebtn-top');
    }
    hideLegacyThemeBtn();
    var mountObs = new MutationObserver(function () { hideLegacyThemeBtn(); });
    mountObs.observe(document.body, { childList: true, subtree: true });
    setTimeout(function () { mountObs.disconnect(); hideLegacyThemeBtn(); }, 8000);
    function openUnified() {
      sync();
      if (window.__settingsModal && window.__settingsModal.open) {
        window.__settingsModal.open('appearance');
        setTimeout(injectSettingsEntry, 60);
        setTimeout(injectSettingsEntry, 350);
        return;
      }
      if (p.parentElement !== document.body) document.body.appendChild(p);
      p.classList.remove('ui-panel-embedded');
      p.classList.toggle('open');
    }
    mask.onclick = function () { p.classList.remove('open'); };
    p.querySelector('.ui-panel-close').onclick = function () { p.classList.remove('open'); };
    /* 点面板外关闭（无设置弹窗回退时） */
    document.addEventListener('click', function (e) {
      if (!p.classList.contains('open') || p.classList.contains('ui-panel-embedded')) return;
      if (p.contains(e.target)) return;
      if (e.target.closest && e.target.closest('.ui-settings-open-panel')) return;
      p.classList.remove('open');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') p.classList.remove('open');
    });
    window.__uiModernPanel = { open: openUnified,
      close: function () { p.classList.remove('open'); } };
    /* 配置搞一起：设置-外观「全站主题」段后内嵌整块外观配置（主题卡/动效/
       连线/画布背景/宠物），不再另开顶栏入口或浮层。 */
    var injectSettingsEntry = function () {
      document.querySelectorAll('#smPane h3').forEach(function (el) {
        if (el.textContent.trim() !== '全站主题') return;
        var sec = el.closest('.sm-sec') || el.parentElement;
        if (!sec || !sec.parentElement) return;
        var host = sec.parentElement.querySelector('.ui-settings-host');
        if (!host) {
          host = document.createElement('div'); host.className = 'sm-sec ui-settings-host';
          host.innerHTML = '<div class="ui-settings-head"><div><h3>🎨 外观 · 动效 · 宠物</h3>' +
            '<p>主题、动效、连线、画布背景、宠物统一在这里配置。</p></div>' +
            '<button type="button" class="ui-reset-btn" data-ui-reset-all title="恢复主题、动效、连线与宠物为出厂默认配置">↺ 重置默认</button></div>';
          var topReset = host.querySelector('[data-ui-reset-all]');
          if (topReset) topReset.onclick = function () { resetAllDefaults(topReset); };
          sec.insertAdjacentElement('afterend', host);
        }
        if (p.parentElement === host && p.classList.contains('ui-panel-embedded')) return;
        host.appendChild(p);
        p.classList.add('ui-panel-embedded'); p.classList.add('open'); sync();
      });
    };
    /* 仅监听设置弹窗挂载与 #smPane 切栏，避免 document.body 全子树观察拖慢大画布 */
    var smPaneObs = null, smObservedPane = null;
    function watchSettingsPane() {
      var pane = document.getElementById('smPane');
      if (pane && pane !== smObservedPane) {
        if (smPaneObs) smPaneObs.disconnect();
        smObservedPane = pane;
        smPaneObs = new MutationObserver(injectSettingsEntry);
        smPaneObs.observe(pane, { childList: true });
        injectSettingsEntry();
      }
    }
    new MutationObserver(watchSettingsPane).observe(document.body, { childList: true });
    watchSettingsPane();
    injectSettingsEntry();
    function sync() {
      p.querySelectorAll('.ui-theme-card').forEach(function (c) { c.classList.toggle('on', c.dataset.theme === cfg.theme); });
      p.querySelector('#uiRadius').value = cfg.radius;
      p.querySelector('#uiRadiusV').textContent = cfg.radius + 'px';
      p.querySelector('#uiFont').value = cfg.fontScale;
      p.querySelector('#uiNodeFx').value = cfg.nodeFx;
      p.querySelector('#uiBoxFx').value = cfg.boxFx || 'aurora';
      p.querySelector('#uiGenFx').value = cfg.genFx;
      p.querySelector('#uiGenPet').value = cfg.genPet;
      p.querySelector('#uiWireScheme').value = cfg.wireScheme;
      syncWire();
      p.querySelector('#uiBg').value = cfg.bg;
      p.querySelector('#uiCanvasBg').value = cfg.canvasBg;
      p.querySelector('#uiCanvasGridSize').value = cfg.canvasGridSize || 28;
      p.querySelector('#uiCanvasGridSizeV').textContent = cfg.canvasGridSize ? cfg.canvasGridSize + 'px' : '跟随主题';
      p.querySelector('#uiCanvasGridOpacity').value = cfg.canvasGridOpacity >= 0 ? cfg.canvasGridOpacity : 0.65;
      p.querySelector('#uiCanvasGridOpacityV').textContent = cfg.canvasGridOpacity >= 0 ? Math.round(cfg.canvasGridOpacity * 100) + '%' : '跟随主题';
      p.querySelector('#uiPetKind').value = cfg.pet ? cfg.petKind : 'off';
      p.querySelector('#uiPetStyle').value = cfg.petStyle || '2d';
      p.querySelector('#uiPetFrame').value = cfg.petFrame || 'auto';
      p.querySelector('#uiPetMerge').value = cfg.petAgentMerge === false ? 'off' : 'on';
      p.querySelector('#uiPetPack').value = cfg.petPack || 'auto';
      p.querySelector('#uiPetSize').value = cfg.petSize || 96;
      p.querySelector('#uiPetSizeV').textContent = (cfg.petSize || 96) + 'px';
      p.querySelector('#uiPetOpacity').value = cfg.petOpacity == null ? 1 : cfg.petOpacity;
      p.querySelector('#uiPetOpacityV').textContent = Math.round((cfg.petOpacity == null ? 1 : cfg.petOpacity) * 100) + '%';
      p.querySelector('#uiBalWarn').value = cfg.balanceWarn;
      p.querySelector('#uiBalPrivacy').value = cfg.balancePrivacy === false ? 'off' : 'on';
      applyBalPrivacyClass();
      p.querySelector('#uiLogoFx').value = cfg.logoFx ? 'on' : 'off';
      p.querySelector('#uiAccent').value = cfg.accent || (THEME_META[cfg.theme] || {}).accent || '#7c6cff';
    }
    p.querySelectorAll('.ui-theme-card').forEach(function (c) {
      c.onclick = function () {
        if (c.classList.contains('locked')) { c.title = '内部版主题，开源版不可用'; return; }
        /* 进/出原始主题刷新一次：主页简约化改过 DOM，干净启动才能完全恢复原版 */
        if (setPluginTheme(c.dataset.theme)) sync();
      };
    });
    function resetAllDefaults(triggerBtn) {
      var doReset = function () {
        var wasOrig = isOriginal();
        var keepPriv = cfg.balancePrivacy;
        var keepWarn = cfg.balanceWarn;
        var fresh = Object.assign({}, DEF, {
          wireRun: Object.assign({}, DEF.wireRun),
          wireIdle: Object.assign({}, DEF.wireIdle),
          balancePrivacy: keepPriv,
          balanceWarn: keepWarn,
          petSizeV0325: 1,
          pet3dV125: 1,
          wireModernV119: 1
        });
        Object.keys(cfg).forEach(function (k) { delete cfg[k]; });
        Object.assign(cfg, fresh);
        save();
        try { localStorage.removeItem('libtvs.canvasTheme.v1'); } catch (e) {}
        try { window.dispatchEvent(new CustomEvent('tingyin-ui-theme', { detail: { key: cfg.theme, reset: true } })); } catch (e) {}
        if (wasOrig !== isOriginal()) { location.reload(); return; }
        apply();
        sync();
        if (triggerBtn) {
          var oldTxt = triggerBtn.textContent;
          triggerBtn.textContent = '✓ 已恢复默认';
          setTimeout(function () { if (triggerBtn) triggerBtn.textContent = oldTxt; }, 1800);
        }
      };
      if (window.__dlg && typeof window.__dlg.confirm === 'function') {
        window.__dlg.confirm({
          title: '恢复默认主题配置',
          message: '将主题、强调色、圆角、字号、框体动效、连线、画布背景与宠物设置全部恢复为初始默认？（不影响余额保密设置）',
          confirmText: '恢复默认'
        }).then(function (ok) { if (ok) doReset(); });
      } else if (window.confirm('确认将主题、动效、连线、画布背景与宠物设置全部恢复为初始默认？')) {
        doReset();
      }
    }
    var resetBtn = p.querySelector('#uiResetAll');
    if (resetBtn) resetBtn.onclick = function () { resetAllDefaults(resetBtn); };
    p.querySelector('#uiAccent').oninput = function (e) { cfg.accent = e.target.value; save(); apply(); };
    p.querySelector('#uiAccentReset').onclick = function () { cfg.accent = ''; save(); apply(); sync(); };
    p.querySelector('#uiRadius').oninput = function (e) { cfg.radius = +e.target.value; save(); apply(); sync(); };
    p.querySelector('#uiFont').oninput = function (e) { cfg.fontScale = +e.target.value; save(); apply(); };
    p.querySelector('#uiNodeFx').onchange = function (e) { cfg.nodeFx = e.target.value; save(); apply(); };
    p.querySelector('#uiBoxFx').onchange = function (e) { cfg.boxFx = e.target.value; save(); apply(); };
    p.querySelector('#uiGenFx').onchange = function (e) { cfg.genFx = e.target.value; save(); apply();
      if (cfg.genFx !== 'marquee') document.querySelectorAll('.ui-gen-ph').forEach(function (n) { n.remove(); }); };
    p.querySelector('#uiGenPet').onchange = function (e) { cfg.genPet = e.target.value; save(); document.querySelectorAll('.ui-gen-ph').forEach(function (n) { n.remove(); }); };
    p.querySelector('#uiWireScheme').onchange = function (e) { cfg.wireScheme = e.target.value; save(); apply(); };
    /* 连线特效控件：改完即 save+apply，面板预览与画布实时跟随 */
    function syncWire() {
      p.querySelectorAll('[data-wire]').forEach(function (el) {
        var w = el.dataset.wire === 'run' ? cfg.wireRun : cfg.wireIdle;
        el.value = w[el.dataset.field];
        if (el.dataset.field === 'color') el.disabled = w.colorMode !== 'custom';
      });
      p.querySelectorAll('[data-wire-val]').forEach(function (el) {
        var parts = el.dataset.wireVal.split(':');
        var w = parts[0] === 'run' ? cfg.wireRun : cfg.wireIdle;
        el.textContent = parts[1] === 'width' ? w.width + 'px' :
          parts[1] === 'glow' ? Math.round(w.glow * 100) + '%' : w.speed + '×';
      });
    }
    p.querySelectorAll('[data-wire]').forEach(function (el) {
      var handler = function () {
        var w = el.dataset.wire === 'run' ? cfg.wireRun : cfg.wireIdle;
        var f = el.dataset.field;
        w[f] = (f === 'speed' || f === 'width' || f === 'glow') ? +el.value : el.value;
        cfg.wireFx = cfg.wireIdle.style === 'off' ? 'off' : 'flow';
        save(); apply(); syncWire();
      };
      el.oninput = handler; el.onchange = handler;
    });
    p.querySelector('#uiBg').onchange = function (e) { cfg.bg = e.target.value; save(); apply(); };
    p.querySelector('#uiCanvasBg').onchange = function (e) { cfg.canvasBg = e.target.value; save(); apply(); };
    p.querySelector('#uiCanvasGridSize').oninput = function (e) { cfg.canvasGridSize = +e.target.value; save(); apply(); sync(); };
    p.querySelector('#uiCanvasGridOpacity').oninput = function (e) { cfg.canvasGridOpacity = +e.target.value; save(); apply(); sync(); };
    p.querySelector('#uiPetKind').onchange = function (e) {
      if (e.target.value === 'off') cfg.pet = false; else { cfg.pet = true; cfg.petKind = e.target.value; }
      save(); apply();
    };
    p.querySelector('#uiPetMerge').onchange = function (e) {
      cfg.petAgentMerge = e.target.value !== 'off'; save();
      if (!cfg.petAgentMerge && gaOpen()) document.getElementById('gaLaunch').click();
      syncAgentMerge(); apply(); sync();
    };
    p.querySelector('#uiPetStyle').onchange = function (e) { cfg.petStyle = e.target.value; cfg.pet = true; save(); apply(); sync(); };
    p.querySelector('#uiPetFrame').onchange = function (e) { cfg.petFrame = e.target.value; save(); if (petEl) petEl.dataset.petFrame = cfg.petFrame; sync(); };
    p.querySelector('#uiPetPack').onchange = function (e) { cfg.petPack = e.target.value; save(); apply(); };
    p.querySelector('#uiPetSize').oninput = function (e) {
      cfg.petSize = +e.target.value; save();
      p.querySelector('#uiPetSizeV').textContent = cfg.petSize + 'px';
      if (petEl) petEl.style.width = cfg.petSize + 'px';
    };
    p.querySelector('#uiPetOpacity').oninput = function (e) {
      cfg.petOpacity = +e.target.value; save();
      p.querySelector('#uiPetOpacityV').textContent = Math.round(cfg.petOpacity * 100) + '%';
      if (petEl) petEl.style.opacity = cfg.petOpacity;
    };
    p.querySelector('#uiLogoFx').onchange = function (e) { cfg.logoFx = e.target.value === 'on'; save(); apply(); };
    p.querySelector('#uiBalWarn').onchange = function (e) { cfg.balanceWarn = parseFloat(e.target.value) || 50; save(); paintBubble(); };
    p.querySelector('#uiBalPrivacy').onchange = function (e) { setBalancePrivacy(e.target.value === 'on', true); };
  }


  /* 主页简约化：取消创作台入口、撤灵感图片墙，创作收敛到主页大输入框 */
  function hideStudioEntries(root) {
    (root || document).querySelectorAll('a[href="/studio"],a[href^="/studio?"],a[href^="/studio/"]').forEach(function (a) {
      if (location.pathname.indexOf('/studio') === 0) return;
      var item = a.closest('li,.nav-item,.hub-chip') || a;
      item.style.display = 'none'; item.setAttribute('data-ui-hidden-studio', '1');
    });
  }
  function homeMinimal() {
    hideStudioEntries(document);
    if (!document.querySelector('.home-shell')) return;
    document.documentElement.classList.add('ui-home-minimal');
    /* 谷歌式首页：页面融为一体——单一创作框居中（无中央大 Logo）、框下轻量区，
       侧栏默认图标栏（hover 展开），弱化一切卡片边界 */
    document.documentElement.classList.add('ui-home-google');
    var shell = document.querySelector('.home-shell');
    if (shell && window.innerWidth > 820 && !shell.dataset.uiNavInit) {
      shell.dataset.uiNavInit = '1';
      var navCompact = true;
      try {
        var savedNav = localStorage.getItem('tingyin-home-nav-compact');
        if (savedNav === '0') navCompact = false;
        else if (savedNav === '1') navCompact = true;
      } catch (e) {}
      shell.classList.toggle('nav-compact', navCompact);
      var tg = document.getElementById('navToggle');
      var brand = shell.querySelector('#homeSide .brand');
      if (tg) {
        if (brand && tg.parentElement !== brand) {
          tg.classList.add('ui-side-toggle');
          brand.appendChild(tg);
        }
        var syncToggleLabel = function () {
          var open = !shell.classList.contains('nav-compact');
          tg.setAttribute('aria-expanded', String(open));
          tg.title = open ? '收起菜单' : '展开菜单';
          tg.setAttribute('aria-label', tg.title);
        };
        syncToggleLabel();
        if (!tg.dataset.uiNavBound) {
          tg.dataset.uiNavBound = '1';
          tg.addEventListener('click', function () {
            setTimeout(function () {
              var compact = shell.classList.contains('nav-compact');
              try { localStorage.setItem('tingyin-home-nav-compact', compact ? '1' : '0'); } catch (e) {}
              syncToggleLabel();
            }, 0);
          });
        }
      }
    }
    /* 窄图标栏模式下给每条导航补齐原生提示文字，避免 hover 撑宽抖动 */
    document.querySelectorAll('#homeSide #appNav .side-item').forEach(function (a) {
      var sp = a.querySelector('span');
      if (sp && sp.textContent && !a.title) a.title = sp.textContent.trim();
    });
    /* 中央大 Logo 已去掉（太突兀）：只保留侧栏小 logo，创作框上移居中 */
    var sub = document.querySelector('.brand-sub');
    if (sub) sub.textContent = '无限画布';
    var q = document.getElementById('heroQ');
    if (q) q.placeholder = '搜索画布、素材、功能、模型…';
    /* 搜索收敛为单一命令面板入口：顶栏只留小胶囊，⌘K/点击开居中面板 */
    var form = document.getElementById('heroSearch');
    if (form && !document.querySelector('.ui-cmd-trigger')) {
      var trigger = document.createElement('button');
      trigger.type = 'button'; trigger.className = 'ui-cmd-trigger';
      trigger.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><span>搜索</span><kbd>⌘K</kbd>';
      form.parentNode.insertBefore(trigger, form);
      var overlay = document.createElement('div');
      overlay.className = 'ui-cmd-overlay'; overlay.hidden = true;
      overlay.appendChild(form);
      document.body.appendChild(overlay);
      var openCmd = function () { overlay.hidden = false; document.documentElement.classList.add('ui-cmd-open'); if (q) { q.focus(); q.select(); } };
      var closeCmd = function () { overlay.hidden = true; document.documentElement.classList.remove('ui-cmd-open'); };
      trigger.onclick = openCmd;
      overlay.addEventListener('pointerdown', function (e) { if (e.target === overlay) closeCmd(); });
      document.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); overlay.hidden ? openCmd() : closeCmd(); }
        else if (e.key === 'Escape' && !overlay.hidden) closeCmd();
      }, true);
      form.addEventListener('click', function (e) { if (e.target.closest('.hm-item')) setTimeout(closeCmd, 50); });
    }
    /* 删冗余计数/重复标签：顶栏计数、hub 标签行（与模式行重复）、经典横幅、技能市场 CTA、统计行 */
    ['crumbCount', 'recentSub'].forEach(function (id) { var el = document.getElementById(id); if (el) el.style.display = 'none'; });
    document.querySelectorAll('.hub-tabs-bar,.hub-foot-cta,.hub-stats-line,.home-foot').forEach(function (el) { el.style.display = 'none'; });
    document.querySelectorAll('.hm-scopes [data-scope="insp"]').forEach(function (el) { el.style.display = 'none'; });
    /* 撤灵感墙/来源/经典横幅大图 */
    /* 横幅视图兜底：首页被设成「横幅」时综合台是 hidden 的，而本主题隐藏横幅，
       两者叠在一起会只剩折叠条（整页上方空白）。这里把综合台放回来。 */
    var hubBox = document.querySelector('.home-hub-wrap');
    var bannerBox = document.querySelector('.banner-wrap');
    if (hubBox && hubBox.hidden) {
      hubBox.hidden = false;
      if (bannerBox) bannerBox.hidden = true;
    }
    document.querySelectorAll('.banner-wrap,.hero-wall').forEach(function (el) { el.style.display = 'none'; });
    document.querySelectorAll('.home-scroll .sec').forEach(function (sec) {
      if (sec.querySelector('.fuse-grid,.src-grid')) sec.style.display = 'none';
    });
    document.querySelectorAll('.hub-chip[href*="tab=market"]').forEach(function (a) { a.style.display = 'none'; });
    var inspStat = document.getElementById('hubStInsp');
    if (inspStat && inspStat.parentElement) inspStat.parentElement.style.display = 'none';
    /* 模式行：Agent/图片/视频/音频/画布，映射现有 hub tab（音乐生成本版本停用，不再放入口）
       （hub-tabs-bar 被隐藏，Agent 入口必须在模式行常驻，P2-4） */
    var hub = document.querySelector('.hub-inner');
    if (hub && !document.querySelector('.ui-home-modes')) {
      var modes = document.createElement('div');
      modes.className = 'ui-home-modes';
      modes.innerHTML = [['agent','Agent'],['image','图片'],['video','视频'],['audio','音频'],['canvas','画布']]
        .map(function (m) { return '<button type="button" data-ui-mode="' + m[0] + '">' + m[1] + '</button>'; }).join('');
      var head = hub.querySelector('.hub-head');
      if (head) head.insertAdjacentElement('afterend', modes); else hub.prepend(modes);
      modes.querySelectorAll('button').forEach(function (b) {
        b.onclick = function () {
          modes.querySelectorAll('button').forEach(function (x) { x.classList.remove('on'); });
          b.classList.add('on');
          var mode = b.dataset.uiMode;
          if (mode === 'canvas') {
            var cm = document.querySelector('[data-hub-mode="canvas"]'); if (cm) cm.click();
            var title = document.getElementById('hubCanvasTitle');
            if (title) {
              if (!title.dataset.uiOrigPh) title.dataset.uiOrigPh = title.placeholder;
              title.placeholder = title.dataset.uiOrigPh;
              title.focus();
            }
          } else {
            var gm = document.querySelector('[data-hub-mode="gen"]'); if (gm) gm.click();
            var tab = document.querySelector('[data-hub-tab="' + mode + '"]'); if (tab) tab.click();
            var prompt = document.getElementById('hubPrompt'); if (prompt) prompt.focus();
          }
        };
      });
      /* 长视频（P2-1）：主干已增长视频 tab 真建节点，模式行只切 gen+longvideo tab 传提示词 */
      var first = modes.querySelector('[data-ui-mode="agent"]');
      if (first && !modes.querySelector('button.on')) first.click();
    }
    /* 宽屏布局：主栏 + 两侧轻量信息卡（布局分档见 ui-modern-pages.css）。
       左=最近画布快捷（同步继续创作卡片，不另发请求）；右=状态（宠物轮询
       同源：任务/未读/抢卡/余额，无数据行隐藏）+ 快捷入口。 */
    var scroll = document.getElementById('homeScroll');
    var hubWrap = document.querySelector('.home-hub-wrap');
    if (scroll && hubWrap && !document.querySelector('.ui-home-layout')) {
      var layout = document.createElement('div');
      layout.className = 'ui-home-layout';
      var left = document.createElement('aside');
      left.className = 'ui-home-rail ui-home-rail-left';
      left.innerHTML =
        '<section class="ui-home-card ui-home-card-recent"><h3>最近画布' +
        '<a href="/canvas-list.html">全部 →</a></h3>' +
        '<div class="ui-home-recent" data-ui-recent><div class="ui-home-empty">读取中…</div></div></section>';
      var center = document.createElement('div');
      center.className = 'ui-home-center';
      var right = document.createElement('aside');
      right.className = 'ui-home-rail ui-home-rail-right';
      right.innerHTML =
        '<section class="ui-home-card"><h3>状态</h3>' +
        '<a class="ui-home-stat" href="/tasks"><span>任务</span><b data-stat="jobs">读取中…</b></a>' +
        '<div class="ui-home-jobs" data-stat="jobs-list" hidden></div>' +
        '<a class="ui-home-stat" href="/messages" data-stat-row="unread" hidden><span>未读消息</span><b data-stat="unread"></b></a>' +
        '<a class="ui-home-stat" href="/settings" data-stat-row="grab" hidden><span>抢卡</span><b data-stat="grab"></b></a>' +
        '<div class="ui-home-stat" data-stat-row="balance" hidden><span>仙宫云余额</span><b data-stat="balance"></b></div>' +
        '</section>' +
        '<section class="ui-home-card"><h3>快捷入口</h3><div class="ui-home-quick">' +
        '<button type="button" data-ui-new>＋ 新建画布</button>' +
        '<a href="/canvas-list.html">全部画布</a>' +
        '<a href="/asset-manager.html">素材库</a>' +
        '<a href="/tasks">任务记录</a>' +
        '</div></section>';
      center.appendChild(hubWrap);
      layout.appendChild(left); layout.appendChild(center); layout.appendChild(right);
      scroll.insertBefore(layout, scroll.firstChild);
      right.querySelector('[data-ui-new]').onclick = function () {
        var b = document.getElementById('hubBlankCanvasBtn') || document.getElementById('recentNew');
        if (b) b.click();
        else { var m = document.querySelector('[data-ui-mode="canvas"]'); if (m) m.click(); }
      };
      var row = document.getElementById('recentRow');
      if (row) {
        syncHomeRecent();
        new MutationObserver(syncHomeRecent).observe(row, { childList: true });
      }
      paintHomeRail();
    }
    /* 框下轻量区折叠：默认展开，创作框下方直接继续创作画布卡片
       （时钟/日历等组件默认隐藏，见 ui-widgets）；用户收起后持久化尊重。 */
    var layoutEl = document.querySelector('.ui-home-layout');
    if (layoutEl && !document.querySelector('.ui-home-below-toggle')) {
      var belowBtn = document.createElement('button');
      belowBtn.type = 'button';
      belowBtn.className = 'ui-home-below-toggle';
      var belowOpen = true;
      try { belowOpen = localStorage.getItem('tingyin-home-below') !== '0'; } catch (e) {}
      var paintBelow = function () {
        document.documentElement.classList.toggle('ui-below-open', belowOpen);
        belowBtn.innerHTML = belowOpen ? '收起工作台 <span>⌃</span>' : '工作台 · 最近画布 <span>⌄</span>';
        belowBtn.setAttribute('aria-expanded', String(belowOpen));
      };
      belowBtn.onclick = function () {
        belowOpen = !belowOpen;
        try { localStorage.setItem('tingyin-home-below', belowOpen ? '1' : '0'); } catch (e) {}
        paintBelow();
        if (belowOpen) belowBtn.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      layoutEl.insertAdjacentElement('afterend', belowBtn);
      paintBelow();
    }
  }

  /* 最近画布快捷列表：从继续创作卡片同步标题/元信息/链接 */
  function syncHomeRecent() {
    var box = document.querySelector('[data-ui-recent]');
    var row = document.getElementById('recentRow');
    if (!box || !row) return;
    var cards = row.querySelectorAll('a.rv-card');
    box.innerHTML = '';
    if (!cards.length) {
      if (row.querySelector('.sk')) box.innerHTML = '<div class="ui-home-empty">读取中…</div>';
      else box.innerHTML = '<div class="ui-home-empty">还没有画布，点「新建画布」开始吧</div>';
      return;
    }
    Array.prototype.slice.call(cards, 0, 6).forEach(function (c) {
      var a = document.createElement('a');
      a.href = c.getAttribute('href') || '#';
      var t = document.createElement('span'); t.className = 't';
      var title = c.querySelector('.rv-title');
      t.textContent = title ? title.textContent : '未命名画布';
      t.title = t.textContent;
      var m = document.createElement('span'); m.className = 'm';
      var meta = c.querySelector('.rv-meta');
      m.textContent = meta ? Array.prototype.map.call(meta.querySelectorAll('span'),
        function (s) { return s.textContent.trim(); }).filter(Boolean).join(' · ') : '';
      a.appendChild(t); a.appendChild(m); box.appendChild(a);
    });
  }

  /* 主页状态卡：与宠物气泡同源（petState），无数据行隐藏 */
  function paintHomeRail() {
    var rail = document.querySelector('.ui-home-rail-right');
    if (!rail) return;
    var set = function (name, text) {
      var el = rail.querySelector('[data-stat="' + name + '"]');
      if (el) el.textContent = text;
      return el;
    };
    var row = function (name, show) {
      var el = rail.querySelector('[data-stat-row="' + name + '"]');
      if (el) el.hidden = !show;
    };
    set('jobs', petState.jobs ? petState.jobs + ' 个进行中' : '暂无进行中');
    var jl = rail.querySelector('[data-stat="jobs-list"]');
    if (jl) {
      jl.hidden = !petState.jobsList.length;
      jl.textContent = petState.jobsList.slice(0, 3).join('；');
      jl.title = petState.jobsList.join('\n');
    }
    row('unread', !!petState.unread);
    if (petState.unread) set('unread', petState.unread + ' 条');
    row('grab', !!petState.xgy);
    if (petState.xgy) set('grab', petState.xgy.replace(/^仙宫云\s*/, ''));
    row('balance', petState.balance != null);
    if (petState.balance != null) {
      var b = rail.querySelector('[data-stat="balance"]');
      if (b) {
        b.innerHTML = balHtml();
        b.classList.toggle('warn', petState.balance < cfg.balanceWarn);
      }
    }
  }


  /* 生成跑马灯同步：面板进度条宽度 -> 节点 --tc-prog 进度弧；
     running 消失 -> 完成闪一下。800ms 轮询（隐藏暂停），不挂 MutationObserver
     免得大画布每帧重渲染时被回调拖慢。 */

  /* 生成占位萌宠玩玩具：二次元小剧场，毛绒连帽萌宠追稀罕玩具，
     五种玩具随机轮换（约 6s 换一个），进度环/百分比保留，预览淡入替换。 */
  var GEN_TOYS = ['yarn', 'bubble', 'pinwheel', 'butterfly', 'drum'];
  var GEN_TOY_LINE = { yarn: '追毛线球中…', bubble: '拍泡泡中…', pinwheel: '风车转呀转…',
    butterfly: '追蝴蝶中…', drum: '敲小鼓中…' };
  function genToySVG(toy) {
    var spark = '<path class="gp-spark s1" d="M14 18l2.2 5.2L21.5 25l-5.3 1.8L14 32l-2.2-5.2L6.5 25l5.3-1.8z"/>' +
      '<path class="gp-spark s2" d="M186 10l1.8 4.2L192 16l-4.2 1.8L186 22l-1.8-4.2L180 16l4.2-1.8z"/>' +
      '<circle class="gp-dot d1" cx="34" cy="44" r="2.4"/><circle class="gp-dot d2" cx="172" cy="52" r="2"/>';
    var body = '';
    if (toy === 'yarn') body =
      '<path class="gp-yarn-string" d="M118 96 C140 84 128 66 150 62 C168 59 172 74 186 70"/>' +
      '<g class="gp-yarn"><circle cx="0" cy="0" r="15" fill="#ff9ec6"/>' +
      '<path d="M-14-4C-5-12 8-12 14-3M-15 3C-6-4 7-4 15 4M-11 10C-4 3 6 3 12 9M-5-14C-9-5-9 6-4 14M6-14C2-5 2 6 7 13" fill="none" stroke="#e56aa0" stroke-width="2.4" stroke-linecap="round"/></g>';
    else if (toy === 'bubble') body =
      '<g class="gp-bub b1"><circle r="13"/><circle cx="-4" cy="-5" r="3.4" class="gp-bub-hl"/></g>' +
      '<g class="gp-bub b2"><circle r="9"/><circle cx="-3" cy="-3.5" r="2.4" class="gp-bub-hl"/></g>' +
      '<g class="gp-bub b3"><circle r="6.5"/><circle cx="-2" cy="-2.5" r="1.8" class="gp-bub-hl"/></g>' +
      '<path class="gp-spark s3" d="M158 30l1.6 3.8 3.8 1.6-3.8 1.6L158 41l-1.6-3.8-3.8-1.6 3.8-1.6z"/>';
    else if (toy === 'pinwheel') body =
      '<line class="gp-pin-stick" x1="160" y1="104" x2="160" y2="52"/>' +
      '<g class="gp-pinwheel"><g transform="translate(160 44)">' +
      '<path d="M0 0 L7-24 A25 25 0 0 1 18-17 Z" fill="#ff9ec6"/><path d="M0 0 L24 7 A25 25 0 0 1 17 18 Z" fill="#ffd166"/>' +
      '<path d="M0 0 L-7 24 A25 25 0 0 1 -18 17 Z" fill="#7ee0c3"/><path d="M0 0 L-24-7 A25 25 0 0 1 -17-18 Z" fill="#8ecbff"/>' +
      '<circle r="4.4" fill="#fff"/></g></g>' +
      '<path class="gp-wind w1" d="M96 34h34M104 48h26"/>';
    else if (toy === 'butterfly') body =
      '<path class="gp-bfly-trail" d="M104 88 C126 96 132 60 152 66 C168 71 164 44 184 40"/>' +
      '<g class="gp-bfly"><g class="gp-wing wl"><ellipse cx="-8" cy="-5" rx="9" ry="6" fill="#c4a6ff"/><ellipse cx="-7" cy="5" rx="7" ry="5" fill="#ff9ec6"/></g>' +
      '<g class="gp-wing wr"><ellipse cx="8" cy="-5" rx="9" ry="6" fill="#c4a6ff"/><ellipse cx="7" cy="5" rx="7" ry="5" fill="#ff9ec6"/></g>' +
      '<ellipse cx="0" cy="0" rx="2.6" ry="7" fill="#5b4a7a"/><path d="M-1-7C-4-12-8-13-10-15M1-7C4-12 8-13 10-15" stroke="#5b4a7a" stroke-width="1.8" fill="none" stroke-linecap="round"/></g>';
    else body =
      '<g class="gp-drum"><ellipse cx="158" cy="78" rx="24" ry="8" fill="#fff3e2"/>' +
      '<path d="M134 78v18a24 8 0 0 0 48 0V78" fill="#ff8fab"/>' +
      '<path d="M134 84l12 8 12-8 12 8 12-8" fill="none" stroke="#fff" stroke-width="2.6" stroke-linejoin="round"/>' +
      '<ellipse cx="158" cy="78" rx="24" ry="8" fill="none" stroke="#e56a8a" stroke-width="2.4"/></g>' +
      '<g class="gp-stick st1"><line x1="128" y1="44" x2="148" y2="70"/><circle cx="150" cy="72" r="4.6" fill="#ffd166"/></g>' +
      '<g class="gp-stick st2"><line x1="188" y1="44" x2="170" y2="70"/><circle cx="168" cy="72" r="4.6" fill="#ffd166"/></g>' +
      '<text class="gp-note n1" x="118" y="40">♪</text><text class="gp-note n2" x="186" y="34">♫</text>';
    return '<svg class="ui-gen-scene-svg" viewBox="0 0 200 118" aria-hidden="true">' + spark + body + '</svg>';
  }
  function genPetSceneHTML(toy) {
    var img = petPortrait(cfg.petKind);
    return '<div class="ui-gen-scene toy-' + toy + '">' + genToySVG(toy) +
      '<div class="ui-gen-pet"><img alt="" src="' + img + '"></div>' +
      '<div class="ui-gen-shadow"></div></div>' +
      '<div class="ui-gen-toyline">' + GEN_TOY_LINE[toy] + '</div>';
  }
  function pickGenToy(prev) {
    if (cfg.genPet !== 'random') return cfg.genPet;
    var t = GEN_TOYS[Math.floor(Math.random() * GEN_TOYS.length)];
    if (t === prev) t = GEN_TOYS[(GEN_TOYS.indexOf(t) + 1) % GEN_TOYS.length];
    return t;
  }
  var prevRunning = [];
  /* 0.3.17 宠物趴边框/探头：生成中节点/素材卡顶边趴小宠物双爪搭框，
     选中节点只探头。800ms 随 marqueeTick 同步，数量封顶防密集画布吵；
     形象跟随当前宠物，genPet=off 时不出现。 */
  function peekTick() {
    var want = new Map();
    if (cfg.genPet !== 'off') {
      document.querySelectorAll('.h3-node.running .h3-card').forEach(function (c, i) {
        if (i < 6) want.set(c, '');
      });
      document.querySelectorAll('.h3-node.sel:not(.running) .h3-card').forEach(function (c, i) {
        if (i < 3 && !want.has(c)) want.set(c, 'peek-sel');
      });
      document.querySelectorAll('.asset-thumb.running,.asset-thumb.generating,.ab-card.running,.ab-card.generating,.tpl-card.running,.mk-card.running,.ab-sheet-card.running')
        .forEach(function (c, i) { if (i < 6) want.set(c, ''); });
    }
    document.querySelectorAll('.tc-pet-peek').forEach(function (el) {
      if (!want.has(el.parentElement)) el.remove();
    });
    if (!want.size || !seriesReady(cfg.petKind)) return;
    var img = petPortrait(cfg.petKind);
    want.forEach(function (mode, card) {
      var el = card.querySelector(':scope > .tc-pet-peek');
      if (!el) {
        el = document.createElement('div');
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = '<img alt="">';
        card.appendChild(el);
      }
      el.className = 'tc-pet-peek' + (mode ? ' ' + mode : '');
      if (el.dataset.kind !== cfg.petKind) {
        el.dataset.kind = cfg.petKind;
        el.querySelector('img').src = img;
      }
    });
  }
  function marqueeTick() {
    if (document.hidden) return;
    peekTick();
    if (cfg.genFx !== 'marquee') return;
    var running = Array.prototype.slice.call(document.querySelectorAll('.h3-node.running'));
    prevRunning.forEach(function (el) {
      if (running.indexOf(el) < 0 && el.isConnected) {
        var ph0 = el.querySelector('.ui-gen-ph'); if (ph0) ph0.remove(); /* 预览接管，媒体淡入 */
        if (!el.classList.contains('h3-res-error')) {
          el.classList.add('tc-just-done');
          setTimeout(function () { el.classList.remove('tc-just-done'); }, 950);
        }
      }
    });
    prevRunning = running;
    var track = document.getElementById('runTrack');
    var pct = track ? parseFloat(track.style.width) : NaN;
    running.forEach(function (el) {
      if (isFinite(pct)) el.style.setProperty('--tc-prog', Math.max(0, Math.min(100, pct)));
      else el.style.removeProperty('--tc-prog');
      /* 生成中占位动效：黑屏预览区注入骨架微光+进度/预计时间 */
      var media = el.querySelector('.h3-media'); if (!media) return;
      /* 视频生成预览帧已到（主干 .cgp-layer 有画面）：占位萌宠立刻让位，
         不许盖住采样预览——此前占位只在任务结束才撤，预览被压在下面看不见。 */
      var cgp = el.querySelector('.cgp-layer:not(.cgp-bare)');
      if (cgp && cgp.getAttribute('data-media-src')) {
        var phOld = media.querySelector('.ui-gen-ph'); if (phOld) phOld.remove();
        return;
      }
      var ph = media.querySelector('.ui-gen-ph');
      if (!ph) {
        ph = document.createElement('div'); ph.className = 'ui-gen-ph';
        var toy0 = cfg.genPet === 'off' ? '' : pickGenToy('');
        ph.dataset.toy = toy0; ph.dataset.toyAt = Date.now();
        if (seriesReady(cfg.petKind)) ph.dataset.petKind = cfg.petKind;
        ph.innerHTML = (toy0 ? genPetSceneHTML(toy0) : '') +
          '<div class="ui-gen-row"><div class="ui-gen-ring"></div><div class="ui-gen-pct"></div></div>' +
          '<div class="ui-gen-sub"></div><div class="ui-gen-bar"><i></i></div>';
        media.appendChild(ph);
        if (!el.dataset.uiGenStart) el.dataset.uiGenStart = Date.now();
      }
      // 已在生成的卡片也跟随换装；只替换角色，不重启道具、计时或进度。
      if (ph.dataset.toy && ph.dataset.petKind !== cfg.petKind && seriesReady(cfg.petKind)) {
        var portrait = ph.querySelector('.ui-gen-pet img');
        if (portrait) portrait.src = petPortrait(cfg.petKind);
        ph.dataset.petKind = cfg.petKind;
      }
      if (cfg.genPet === 'random' && ph.dataset.toy && Date.now() - (+ph.dataset.toyAt || 0) > 6000) {
        var nt = pickGenToy(ph.dataset.toy);
        var sc = ph.querySelector('.ui-gen-scene'), tl = ph.querySelector('.ui-gen-toyline');
        if (sc && tl) { var tmp = document.createElement('div'); tmp.innerHTML = genPetSceneHTML(nt);
          sc.replaceWith(tmp.children[0]); tl.replaceWith(tmp.children[0]); }
        ph.dataset.toy = nt; ph.dataset.toyAt = Date.now();
      }
      var elapsed = Math.max(0, Math.round((Date.now() - (+el.dataset.uiGenStart || Date.now())) / 1000));
      var hasPct = isFinite(pct) && pct > 0;
      ph.classList.toggle('indeterminate', !hasPct);
      ph.querySelector('.ui-gen-pct').textContent = hasPct ? Math.round(Math.min(100, pct)) + '%' : '生成中';
      var sub = '已用 ' + elapsed + 's';
      if (hasPct && pct > 4 && pct < 100) sub += ' · 预计还需约 ' + Math.max(1, Math.round(elapsed / pct * (100 - pct))) + 's';
      ph.querySelector('.ui-gen-sub').textContent = sub;
    });
  }

  /* ===== 0.3.9 UI 专家评估高优先级（插件层 JS 部分）=====
   * ①列表/表单页宠物收起+滚动淡出 ②移动底栏 4 项+更多 sheet
   * ⑦主页 placeholder 改短提示（淡化在 CSS）。其余项纯 CSS。 */
  function expertFix039() {
    if (IN_FRAME) return;
    /* ① 非画布页 = 列表/表单页：宠物视觉收起（CSS .ui-float-compact） */
    if (!/\/h3(\/|$)/.test(location.pathname)) document.body.classList.add('ui-float-compact');
    /* 滚动时浮层淡出、停滚 700ms 恢复；面板内滚动不触发 */
    var scrollTimer = 0;
    document.addEventListener('scroll', function (e) {
      var t = e.target;
      if (t && t.closest && t.closest('#uiThemePanel,#uiPetPanel,.ui-nav-more-sheet')) return;
      document.body.classList.add('ui-scrolling');
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(function () { document.body.classList.remove('ui-scrolling'); }, 700);
    }, { capture: true, passive: true });
    /* ⑦ placeholder 示例句像已填内容：改短提示，示例交给框下灵感 chip。
     * 主页模式 tab 切换会重写 placeholder（home-hub.js TABS），
     * 用 MutationObserver 持续收短，长示例只留 dataset。 */
    var prompt = document.getElementById('hubPrompt');
    if (prompt) {
      var shortenPh = function () {
        if (prompt.placeholder && prompt.placeholder.length > 14) {
          prompt.dataset.uiOrigPlaceholder = prompt.placeholder;
          prompt.placeholder = '描述你想生成的画面…';
        }
      };
      shortenPh();
      new MutationObserver(shortenPh).observe(prompt,
        { attributes: true, attributeFilter: ['placeholder'] });
    }
    setupNavMore();
    document.addEventListener('appnav:render', setupNavMore);
    setTimeout(setupNavMore, 700);
    setTimeout(setupNavMore, 2000);
  }

  /* ② 移动底栏：只留 主页/画布/素材/任务（当前页不在其中则顶替任务）
   * +「更多」sheet 收其余项；桌面 CSS 不隐藏溢出项、更多钮不显示，
   * 故无需按宽度开关，resize 自动切换形态。 */
  function setupNavMore() {
    var scrollEl = document.querySelector('.shell > .side .side-scroll');
    if (!scrollEl) return;
    var items = Array.prototype.slice.call(scrollEl.querySelectorAll('.side-item'))
      .filter(function (el) { return !el.classList.contains('ui-nav-more-btn'); });
    if (items.length <= 5) return;
    items.forEach(function (el) { el.classList.remove('ui-nav-overflow'); });
    var byNav = {};
    items.forEach(function (el) { if (el.dataset.nav) byNav[el.dataset.nav] = el; });
    var keep = [];
    ['home', 'canvas', 'assets', 'tasks'].forEach(function (id) {
      if (byNav[id] && keep.indexOf(byNav[id]) < 0) keep.push(byNav[id]);
    });
    var active = items.filter(function (el) { return el.classList.contains('on'); })[0];
    if (active && keep.indexOf(active) < 0) {
      if (keep.length >= 4) keep[keep.length - 1] = active; else keep.push(active);
    }
    /* 优先项不足 4（如资产页素材被 hide-current）时按原序补齐 */
    for (var i = 0; i < items.length && keep.length < 4; i++) {
      if (keep.indexOf(items[i]) < 0) keep.push(items[i]);
    }
    var overflow = items.filter(function (el) { return keep.indexOf(el) < 0; });
    overflow.forEach(function (el) { el.classList.add('ui-nav-overflow'); });
    var moreBtn = scrollEl.querySelector('.ui-nav-more-btn');
    if (!moreBtn) {
      moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'side-item ui-nav-more-btn';
      moreBtn.setAttribute('aria-label', '更多导航');
      moreBtn.setAttribute('aria-haspopup', 'dialog');
      moreBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">' +
        '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg><span>更多</span>';
      scrollEl.appendChild(moreBtn);
      moreBtn.addEventListener('click', function () { openNavMore(overflow); });
    } else {
      moreBtn.onclick = function () { openNavMore(overflow); };
    }
    moreBtn.classList.toggle('on', !!(active && overflow.indexOf(active) >= 0));
    document.documentElement.classList.add('ui-nav-more-ready');
  }

  function openNavMore(overflow) {
    var mask = document.getElementById('uiNavMoreMask');
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'uiNavMoreMask';
      mask.setAttribute('role', 'dialog');
      mask.setAttribute('aria-label', '更多导航');
      mask.innerHTML = '<div class="ui-nav-more-sheet"><div class="ui-sheet-handle" aria-hidden="true"></div>' +
        '<div class="ui-nav-more-grid"></div></div>';
      document.body.appendChild(mask);
      mask.addEventListener('click', function (e) { if (e.target === mask) closeNavMore(); });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeNavMore(); });
    }
    var grid = mask.querySelector('.ui-nav-more-grid');
    grid.innerHTML = '';
    overflow.forEach(function (orig) {
      var clone = orig.cloneNode(true);
      clone.classList.remove('ui-nav-overflow');
      clone.removeAttribute('id');
      clone.querySelectorAll('[id]').forEach(function (n) { n.removeAttribute('id'); });
      clone.addEventListener('click', function (e) {
        e.preventDefault(); closeNavMore(); orig.click();
      });
      grid.appendChild(clone);
    });
    mask.classList.add('open');
  }
  function closeNavMore() {
    var mask = document.getElementById('uiNavMoreMask');
    if (mask) mask.classList.remove('open');
  }

  function boot() {
    apply(); panel(); expertFix039(); poll(); setInterval(marqueeTick, 800);
    setInterval(function () { if (!document.hidden) wireFxTick(); }, 500);
    /* 最新首页（谷歌式极简）所有主题通用：老主题同样适配，不再退回旧模板 */
    homeMinimal();
    setTimeout(homeMinimal, 600);
    if (!isOriginal()) { syncBoxFxDecor(); setTimeout(syncBoxFxDecor, 600); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
  window.__uiModernApply = apply;
})();
