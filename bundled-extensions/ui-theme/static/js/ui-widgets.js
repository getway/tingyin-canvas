/* ui-widgets.js — 主页自定义组件工作台（规范见插件 WIDGETS.md）
 * 注册 API: window.TingyinWidgets.register(manifest, factory)
 * manifest: {id,name,icon,sizes:['s','m','l','w'],defaultSize,slot:'home',
 *            refreshMs,permissions:['storage','audio','fetch:/api/...'],description}
 * factory(ctx) -> 可选 {refresh(), destroy()}；ctx={el,config,saveConfig,fetchJSON}
 * 安全：组件拿不到密钥；fetchJSON 只允许同源 /api/ 且须在 permissions 声明；
 *       外部组件可用 manifest.render='iframe' + manifest.src 走沙箱 iframe。 */
(function () {
  'use strict';
  if (window.TingyinWidgets) return;
  var LAYOUT_KEY = 'tingyin-home-widgets-v1';
  var registry = {};   // id -> {manifest, factory}
  var instances = {};  // id -> {destroy, timer}
  var editing = false;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function validate(m) {
    if (!m || !/^[a-z][a-z0-9-]{1,40}$/.test(m.id || '')) return 'id 须为小写字母开头的 slug';
    if (!m.name) return '缺 name';
    var sizes = (m.sizes || ['m']).filter(function (s) { return ['s', 'm', 'l', 'w'].indexOf(s) >= 0; });
    if (!sizes.length) return 'sizes 须含 s/m/l/w 之一';
    m.sizes = sizes;
    if (sizes.indexOf(m.defaultSize) < 0) m.defaultSize = sizes[0];
    m.slot = m.slot || 'home';
    m.permissions = (m.permissions || []).filter(function (p) {
      return p === 'storage' || p === 'audio' || /^fetch:\/api\/[a-z0-9/_-]+$/i.test(p);
    });
    m.refreshMs = Math.max(0, Math.min(3600000, m.refreshMs || 0));
    return '';
  }

  function register(manifest, factory) {
    var err = validate(manifest);
    if (err) { console.warn('[widgets] 注册拒绝', manifest && manifest.id, err); return false; }
    if (registry[manifest.id]) { console.warn('[widgets] id 重复', manifest.id); return false; }
    registry[manifest.id] = { manifest: manifest, factory: factory };
    if (wallEl) renderWall();
    return true;
  }

  /* ---------- 布局持久化 ---------- */
  /* 默认全部隐藏：首页框下直接继续创作画布，时钟/日历等组件在
     「自定义工作台」里勾选才显示，避免首页太乱。 */
  var DEFAULT_LAYOUT = [
    { id: 'clock', size: 'm', hidden: true }, { id: 'calendar', size: 'm', hidden: true },
    { id: 'music', size: 'l', hidden: true }, { id: 'note', size: 's', hidden: true },
    { id: 'countdown', size: 's', hidden: true }
  ];
  function loadLayout() {
    try {
      var raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
      if (Array.isArray(raw)) {
        var items = raw.filter(function (x) { return x && x.id; });
        /* 旧默认布局（五件套全显示、无配置）视为未自定义，一次性迁到全隐藏；
           用户改过顺序/大小/显隐/配置的布局原样尊重。 */
        var oldDefault = items.length === DEFAULT_LAYOUT.length && items.every(function (x, i) {
          return x.id === DEFAULT_LAYOUT[i].id && x.size === DEFAULT_LAYOUT[i].size &&
            !x.hidden && !x.config;
        });
        if (oldDefault) return DEFAULT_LAYOUT.map(function (x) { return Object.assign({}, x); });
        return items;
      }
    } catch (e) {}
    return DEFAULT_LAYOUT.map(function (x) { return Object.assign({}, x); });
  }
  function saveLayout() { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch (e) {} }
  var layout = loadLayout();

  function makeCtx(item, bodyEl) {
    var m = registry[item.id].manifest;
    return {
      el: bodyEl,
      config: item.config || {},
      saveConfig: function (cfg) { item.config = cfg; saveLayout(); },
      fetchJSON: function (path) {
        var ok = m.permissions.some(function (p) {
          return p.indexOf('fetch:') === 0 && path.indexOf(p.slice(6)) === 0;
        });
        if (!ok || path.indexOf('/api/') !== 0 || path.indexOf('..') >= 0)
          return Promise.reject(new Error('未声明的数据接口: ' + path));
        return fetch(path, { credentials: 'same-origin' }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status); return r.json();
        });
      }
    };
  }

  /* ---------- 组件墙渲染 ---------- */
  var wallEl = null, gridEl = null;
  function destroyInstance(id) {
    var inst = instances[id];
    if (!inst) return;
    if (inst.timer) clearInterval(inst.timer);
    if (inst.api && inst.api.destroy) { try { inst.api.destroy(); } catch (e) {} }
    delete instances[id];
  }
  function renderWall() {
    if (!gridEl) return;
    Object.keys(instances).forEach(destroyInstance);
    gridEl.innerHTML = '';
    layout.forEach(function (item, idx) {
      var reg = registry[item.id];
      if (!reg || item.hidden) return;
      var m = reg.manifest;
      if (m.sizes.indexOf(item.size) < 0) item.size = m.defaultSize;
      var card = document.createElement('section');
      card.className = 'ui-widget ui-widget-' + item.size;
      card.dataset.widgetId = item.id;
      card.draggable = editing;
      card.innerHTML =
        '<header class="ui-widget-head"><span class="ui-widget-icon">' + esc(m.icon || '🧩') + '</span>' +
        '<h3>' + esc(m.name) + '</h3>' +
        '<span class="ui-widget-tools">' +
        '<button type="button" data-act="size" title="调整大小">⤢</button>' +
        '<button type="button" data-act="left" title="前移">←</button>' +
        '<button type="button" data-act="right" title="后移">→</button>' +
        '<button type="button" data-act="hide" title="隐藏">✕</button></span></header>' +
        '<div class="ui-widget-body"></div>';
      var body = card.querySelector('.ui-widget-body');
      try {
        if (m.render === 'iframe' && m.src) {
          var fr = document.createElement('iframe');
          fr.className = 'ui-widget-frame';
          fr.setAttribute('sandbox', 'allow-scripts');
          fr.src = m.src; fr.title = m.name;
          body.appendChild(fr);
          instances[item.id] = {};
        } else {
          var api = reg.factory(makeCtx(item, body)) || {};
          instances[item.id] = { api: api };
          if (m.refreshMs && api.refresh)
            instances[item.id].timer = setInterval(function () {
              if (!document.hidden) { try { api.refresh(); } catch (e) {} }
            }, m.refreshMs);
        }
      } catch (e) {
        body.innerHTML = '<div class="ui-widget-empty">组件加载失败：' + esc(e.message) + '</div>';
      }
      card.querySelector('.ui-widget-tools').addEventListener('click', function (e) {
        var act = e.target.dataset && e.target.dataset.act;
        if (!act) return;
        if (act === 'size') {
          var i = m.sizes.indexOf(item.size);
          item.size = m.sizes[(i + 1) % m.sizes.length];
        } else if (act === 'hide') item.hidden = true;
        else if (act === 'left' && idx > 0) { layout.splice(idx, 1); layout.splice(idx - 1, 0, item); }
        else if (act === 'right' && idx < layout.length - 1) { layout.splice(idx, 1); layout.splice(idx + 1, 0, item); }
        saveLayout(); renderWall(); renderPicker();
      });
      card.addEventListener('dragstart', function (e) {
        e.dataTransfer.setData('text/plain', item.id);
        card.classList.add('dragging');
      });
      card.addEventListener('dragend', function () { card.classList.remove('dragging'); });
      card.addEventListener('dragover', function (e) { if (editing) e.preventDefault(); });
      card.addEventListener('drop', function (e) {
        e.preventDefault();
        var dragId = e.dataTransfer.getData('text/plain');
        var from = layout.findIndex(function (x) { return x.id === dragId; });
        if (from < 0 || dragId === item.id) return;
        var moved = layout.splice(from, 1)[0];
        layout.splice(layout.indexOf(item), 0, moved);
        saveLayout(); renderWall();
      });
      gridEl.appendChild(card);
    });
    if (!gridEl.children.length && editing)
      gridEl.innerHTML = '<div class="ui-widget-empty ui-widget-none">还没有组件，在上方组件库勾选添加吧</div>';
    if (wallEl) wallEl.classList.toggle('is-empty', !gridEl.children.length);
  }

  /* ---------- 编辑面板（组件库） ---------- */
  var pickerEl = null;
  function renderPicker() {
    if (!pickerEl) return;
    pickerEl.innerHTML = '<div class="ui-widget-picker-head"><b>组件库</b>' +
      '<span>勾选显示 · 编辑模式下可拖拽排序、⤢ 改大小、✕ 隐藏</span>' +
      '<button type="button" data-act="reset">恢复默认布局</button></div>' +
      '<div class="ui-widget-picker-list">' +
      Object.keys(registry).map(function (id) {
        var m = registry[id].manifest;
        var item = layout.find(function (x) { return x.id === id; });
        var on = item && !item.hidden;
        return '<label class="ui-widget-pick"><input type="checkbox" data-pick="' + id + '"' +
          (on ? ' checked' : '') + '><span>' + esc(m.icon || '🧩') + ' ' + esc(m.name) + '</span>' +
          '<small>' + esc(m.description || '') + '</small></label>';
      }).join('') + '</div>';
    pickerEl.querySelectorAll('[data-pick]').forEach(function (cb) {
      cb.onchange = function () {
        var id = cb.dataset.pick;
        var item = layout.find(function (x) { return x.id === id; });
        if (!item) { item = { id: id, size: registry[id].manifest.defaultSize }; layout.push(item); }
        item.hidden = !cb.checked;
        saveLayout(); renderWall();
      };
    });
    pickerEl.querySelector('[data-act="reset"]').onclick = function () {
      layout = DEFAULT_LAYOUT.map(function (x) { return Object.assign({}, x); });
      saveLayout(); renderWall(); renderPicker();
    };
  }

  function mount() {
    var scroll = document.getElementById('homeScroll');
    if (!scroll || wallEl) return;
    wallEl = document.createElement('section');
    wallEl.className = 'ui-widget-wall';
    wallEl.innerHTML =
      '<div class="ui-widget-wall-head"><h2>我的工作台</h2>' +
      '<button type="button" class="ui-widget-edit-btn">自定义工作台</button></div>' +
      '<div class="ui-widget-picker" hidden></div>' +
      '<div class="ui-widget-grid"></div>';
    /* 组件墙排在继续创作（.sec）之后：框下先画布卡片，组件在最下面。
       .sec 可能晚于本脚本渲染，挂载后再观察补位一次。 */
    var placeWall = function () {
      var secs = scroll.querySelectorAll('.sec');
      var anchor = secs.length ? secs[secs.length - 1]
        : scroll.querySelector('.ui-home-layout');
      if (anchor && wallEl.previousElementSibling !== anchor)
        anchor.insertAdjacentElement('afterend', wallEl);
      else if (!anchor && wallEl.parentNode !== scroll) scroll.appendChild(wallEl);
    };
    placeWall();
    new MutationObserver(placeWall).observe(scroll, { childList: true });
    gridEl = wallEl.querySelector('.ui-widget-grid');
    pickerEl = wallEl.querySelector('.ui-widget-picker');
    var btn = wallEl.querySelector('.ui-widget-edit-btn');
    btn.onclick = function () {
      editing = !editing;
      wallEl.classList.toggle('editing', editing);
      pickerEl.hidden = !editing;
      btn.textContent = editing ? '完成' : '自定义工作台';
      if (editing) renderPicker();
      renderWall();
    };
    renderWall();
  }

  /* ---------- 内置组件 ---------- */
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  register({ id: 'clock', name: '时钟', icon: '🕐', sizes: ['s', 'm', 'l'], defaultSize: 'm',
    description: '数字/模拟时钟 + 番茄钟', permissions: ['storage'] }, function (ctx) {
    var mode = ctx.config.mode || 'digital';
    var pomo = { left: 25 * 60, running: false, timer: null };
    ctx.el.innerHTML =
      '<div class="w-clock-face"></div>' +
      '<div class="w-clock-bar">' +
      ['digital:数字', 'analog:模拟', 'pomo:番茄钟'].map(function (x) {
        var p = x.split(':');
        return '<button type="button" data-mode="' + p[0] + '"' +
          (mode === p[0] ? ' class="on"' : '') + '>' + p[1] + '</button>';
      }).join('') + '</div><div class="w-pomo" hidden>' +
      '<button type="button" data-pomo="toggle">开始专注</button>' +
      '<button type="button" data-pomo="reset">重置</button></div>';
    var face = ctx.el.querySelector('.w-clock-face');
    function draw() {
      var now = new Date();
      if (mode === 'analog') {
        var s = now.getSeconds() * 6, mi = now.getMinutes() * 6 + now.getSeconds() * .1,
            h = (now.getHours() % 12) * 30 + now.getMinutes() * .5;
        face.innerHTML = '<svg viewBox="0 0 100 100" class="w-analog">' +
          '<circle cx="50" cy="50" r="46" class="w-dial"/>' +
          '<line x1="50" y1="50" x2="50" y2="28" class="w-hand h" transform="rotate(' + h + ' 50 50)"/>' +
          '<line x1="50" y1="50" x2="50" y2="18" class="w-hand m" transform="rotate(' + mi + ' 50 50)"/>' +
          '<line x1="50" y1="56" x2="50" y2="14" class="w-hand s" transform="rotate(' + s + ' 50 50)"/>' +
          '<circle cx="50" cy="50" r="3" class="w-pin"/></svg>';
      } else if (mode === 'pomo') {
        face.innerHTML = '<div class="w-clock-time">' + pad(Math.floor(pomo.left / 60)) + ':' +
          pad(pomo.left % 60) + '</div><div class="w-clock-date">番茄钟 · 25 分钟专注</div>';
      } else {
        face.innerHTML = '<div class="w-clock-time">' + pad(now.getHours()) + ':' + pad(now.getMinutes()) +
          '<span class="w-clock-sec">' + pad(now.getSeconds()) + '</span></div>' +
          '<div class="w-clock-date">' + now.getFullYear() + '年' + (now.getMonth() + 1) + '月' +
          now.getDate() + '日 星期' + '日一二三四五六'[now.getDay()] + '</div>';
      }
      ctx.el.querySelector('.w-pomo').hidden = mode !== 'pomo';
    }
    ctx.el.querySelector('.w-clock-bar').addEventListener('click', function (e) {
      if (!e.target.dataset.mode) return;
      mode = e.target.dataset.mode;
      ctx.saveConfig({ mode: mode });
      ctx.el.querySelectorAll('[data-mode]').forEach(function (b) {
        b.classList.toggle('on', b.dataset.mode === mode); });
      draw();
    });
    ctx.el.querySelector('.w-pomo').addEventListener('click', function (e) {
      var act = e.target.dataset.pomo;
      if (act === 'reset') { pomo.left = 25 * 60; pomo.running = false; clearInterval(pomo.timer); }
      if (act === 'toggle') {
        pomo.running = !pomo.running;
        e.target.textContent = pomo.running ? '暂停' : '开始专注';
        clearInterval(pomo.timer);
        if (pomo.running) pomo.timer = setInterval(function () {
          if (pomo.left > 0) { pomo.left--; draw(); }
          else { clearInterval(pomo.timer); pomo.running = false; }
        }, 1000);
      }
      draw();
    });
    draw();
    var t = setInterval(function () { if (!document.hidden && mode !== 'pomo') draw(); }, 1000);
    return { destroy: function () { clearInterval(t); clearInterval(pomo.timer); } };
  });

  register({ id: 'calendar', name: '日历', icon: '📅', sizes: ['m', 'l'], defaultSize: 'm',
    description: '月视图 · 今日高亮', permissions: [] }, function (ctx) {
    var cur = new Date(); cur.setDate(1);
    function draw() {
      var y = cur.getFullYear(), mo = cur.getMonth();
      var first = new Date(y, mo, 1), days = new Date(y, mo + 1, 0).getDate();
      var startDay = (first.getDay() + 6) % 7; // 周一开头
      var today = new Date();
      var cells = '';
      for (var i = 0; i < startDay; i++) cells += '<span class="w-cal-cell dim"></span>';
      for (var d = 1; d <= days; d++) {
        var isToday = y === today.getFullYear() && mo === today.getMonth() && d === today.getDate();
        cells += '<span class="w-cal-cell' + (isToday ? ' today' : '') + '">' + d + '</span>';
      }
      ctx.el.innerHTML =
        '<div class="w-cal-head"><button type="button" data-cal="-1">‹</button>' +
        '<b>' + y + ' 年 ' + (mo + 1) + ' 月</b>' +
        '<button type="button" data-cal="1">›</button>' +
        '<button type="button" data-cal="0" class="w-cal-today-btn">今天</button></div>' +
        '<div class="w-cal-week">' + '一二三四五六日'.split('').map(function (w) {
          return '<span>' + w + '</span>'; }).join('') + '</div>' +
        '<div class="w-cal-grid">' + cells + '</div>';
      ctx.el.querySelectorAll('[data-cal]').forEach(function (b) {
        b.onclick = function () {
          var v = +b.dataset.cal;
          if (v === 0) { cur = new Date(); cur.setDate(1); }
          else cur.setMonth(cur.getMonth() + v);
          draw();
        };
      });
    }
    draw();
    return {};
  });

  register({ id: 'music', name: '音乐播放器', icon: '🎵', sizes: ['m', 'l', 'w'], defaultSize: 'l',
    description: '本地音频播放 · 播放列表', permissions: ['audio'] }, function (ctx) {
    var tracks = [], idx = -1, audio = new Audio();
    ctx.el.innerHTML =
      '<div class="w-music-now">还没有歌曲，添加本地音频开始听</div>' +
      '<input type="range" class="w-music-prog" min="0" max="100" value="0">' +
      '<div class="w-music-bar">' +
      '<button type="button" data-m="prev" title="上一首">⏮</button>' +
      '<button type="button" data-m="toggle" class="w-music-play">▶</button>' +
      '<button type="button" data-m="next" title="下一首">⏭</button>' +
      '<span class="w-music-time">0:00 / 0:00</span>' +
      '<input type="range" class="w-music-vol" min="0" max="100" value="80" title="音量">' +
      '<label class="w-music-add">＋ 添加音乐<input type="file" accept="audio/*" multiple hidden></label>' +
      '</div><div class="w-music-list"></div>';
    var nowEl = ctx.el.querySelector('.w-music-now'),
        prog = ctx.el.querySelector('.w-music-prog'),
        timeEl = ctx.el.querySelector('.w-music-time'),
        playBtn = ctx.el.querySelector('.w-music-play'),
        listEl = ctx.el.querySelector('.w-music-list');
    function fmt(s) { s = Math.floor(s || 0); return Math.floor(s / 60) + ':' + pad(s % 60); }
    function renderList() {
      listEl.innerHTML = tracks.map(function (t, i) {
        return '<button type="button" data-track="' + i + '"' + (i === idx ? ' class="on"' : '') +
          '>' + esc(t.name) + '</button>';
      }).join('');
      listEl.querySelectorAll('[data-track]').forEach(function (b) {
        b.onclick = function () { play(+b.dataset.track); };
      });
    }
    function play(i) {
      if (i < 0 || i >= tracks.length) return;
      idx = i; audio.src = tracks[i].url; audio.play();
      nowEl.textContent = '🎵 ' + tracks[i].name;
      playBtn.textContent = '⏸'; renderList();
    }
    ctx.el.querySelector('input[type=file]').onchange = function (e) {
      Array.prototype.forEach.call(e.target.files, function (f) {
        tracks.push({ name: f.name.replace(/\.[^.]+$/, ''), url: URL.createObjectURL(f) });
      });
      renderList();
      if (idx < 0 && tracks.length) play(0);
    };
    ctx.el.querySelector('.w-music-bar').addEventListener('click', function (e) {
      var act = e.target.dataset && e.target.dataset.m;
      if (act === 'toggle') {
        if (!tracks.length) return;
        if (audio.paused) { audio.play(); playBtn.textContent = '⏸'; }
        else { audio.pause(); playBtn.textContent = '▶'; }
      } else if (act === 'next') play((idx + 1) % tracks.length);
      else if (act === 'prev') play((idx - 1 + tracks.length) % tracks.length);
    });
    audio.ontimeupdate = function () {
      if (audio.duration) prog.value = audio.currentTime / audio.duration * 100;
      timeEl.textContent = fmt(audio.currentTime) + ' / ' + fmt(audio.duration);
    };
    audio.onended = function () { if (tracks.length > 1) play((idx + 1) % tracks.length); };
    prog.oninput = function () { if (audio.duration) audio.currentTime = prog.value / 100 * audio.duration; };
    ctx.el.querySelector('.w-music-vol').oninput = function (e) { audio.volume = e.target.value / 100; };
    audio.volume = .8;
    return { destroy: function () { audio.pause(); tracks.forEach(function (t) { URL.revokeObjectURL(t.url); }); } };
  });

  register({ id: 'note', name: '便签', icon: '📝', sizes: ['s', 'm', 'l'], defaultSize: 's',
    description: '随手记 · 自动保存', permissions: ['storage'] }, function (ctx) {
    ctx.el.innerHTML = '<textarea class="w-note" placeholder="记点什么…（自动保存）"></textarea>';
    var ta = ctx.el.querySelector('.w-note');
    ta.value = ctx.config.text || '';
    var timer;
    ta.oninput = function () {
      clearTimeout(timer);
      timer = setTimeout(function () { ctx.saveConfig({ text: ta.value }); }, 400);
    };
    return {};
  });

  register({ id: 'countdown', name: '倒计时', icon: '⏳', sizes: ['s', 'm'], defaultSize: 's',
    description: '目标日倒计时', permissions: ['storage'] }, function (ctx) {
    function draw() {
      var target = ctx.config.date || '', label = ctx.config.label || '目标日';
      var days = target ? Math.ceil((new Date(target + 'T00:00:00') - new Date()) / 86400000) : null;
      ctx.el.innerHTML =
        '<div class="w-count-main">' + (days == null ? '设个目标日吧' :
          days > 0 ? '距「' + esc(label) + '」还有 <b>' + days + '</b> 天' :
          days === 0 ? '就是今天：' + esc(label) : '「' + esc(label) + '」已过 ' + (-days) + ' 天') + '</div>' +
        '<div class="w-count-form"><input type="text" class="w-count-label" placeholder="名称" value="' +
        esc(label === '目标日' ? '' : label) + '">' +
        '<input type="date" class="w-count-date" value="' + esc(target) + '"></div>';
      var save = function () {
        ctx.config = { label: ctx.el.querySelector('.w-count-label').value || '目标日',
                       date: ctx.el.querySelector('.w-count-date').value };
        ctx.saveConfig(ctx.config); draw();
      };
      ctx.el.querySelector('.w-count-label').onchange = save;
      ctx.el.querySelector('.w-count-date').onchange = save;
    }
    draw();
    return {};
  });

  register({ id: 'hello-widget', name: '示例组件', icon: '👋', sizes: ['s', 'm'], defaultSize: 's',
    description: '第三方组件示例（默认隐藏）', permissions: ['storage'] }, function (ctx) {
    var n = ctx.config.clicks || 0;
    ctx.el.innerHTML = '<div class="w-hello">你好，我是按规范接入的示例组件 👋</div>' +
      '<button type="button" class="w-hello-btn">点我计数：' + n + '</button>';
    ctx.el.querySelector('.w-hello-btn').onclick = function () {
      n++; ctx.saveConfig({ clicks: n });
      this.textContent = '点我计数：' + n;
    };
    return {};
  });

  window.TingyinWidgets = { register: register, registry: registry,
    getLayout: function () { return JSON.parse(JSON.stringify(layout)); } };

  function boot() {
    if (!document.querySelector('.home-shell')) return;
    mount();
    /* ui-modern.js 的 homeMinimal 可能晚于本脚本建布局：补挂一次 */
    setTimeout(function () {
      var scroll = document.getElementById('homeScroll');
      var layoutEl = scroll && scroll.querySelector('.ui-home-layout');
      if (wallEl && layoutEl && wallEl.previousElementSibling !== layoutEl)
        layoutEl.insertAdjacentElement('afterend', wallEl);
    }, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
