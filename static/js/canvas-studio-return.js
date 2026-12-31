/* canvas-studio-return.js —— 画布顶栏「返回创作台」入口
 *
 * 创作台同步出的画布（项目 canvas_id 命中 /api/studio/by-canvas/<id>）
 * 顶栏中列显示一颗 chip，点回对应创作台项目；普通画布接口 404
 * 时显示通用「创作台」入口跳 /studio（全流程 P1 互跳对称）。双项目同画布时接口回 projects 全部项目，chip
 * 点开选择菜单逐个列出，当前选中节点所属项目标「当前选中」排在
 * 前面；单项目保持一键直达。挂法与 canvas-xgy-status.js 同档：
 * 补丁层注入，不改基线 h3-canvas.js/css（R3），样式只用 --h3-* 变量。 */
(function () {
  'use strict';
  if (window.__studioReturn) return;
  window.__studioReturn = true;

  /* 画布 URL 有两种形态：/h3?id=<id> 与重写后的 /h3/<id>，两种都认 */
  var canvasId = new URLSearchParams(location.search).get('id') ||
    (location.pathname.match(/^\/h3\/([^/]+)/) || [])[1] || '';
  if (!canvasId) return;

  function injectCss() {
    if (document.querySelector('style[data-studio-return-css]')) return;
    var style = document.createElement('style');
    style.setAttribute('data-studio-return-css', '1');
    style.textContent = [
      '.h3-top .h3-chip.studio-return-chip{width:auto;max-width:260px;padding:0 10px;gap:6px;',
      'justify-content:flex-start;border:1px solid color-mix(in srgb,var(--h3-accent,#5b8cff) 45%,transparent);',
      'color:var(--h3-accent,#5b8cff);background:color-mix(in srgb,var(--h3-accent,#5b8cff) 10%,transparent)}',
      '.h3-top .h3-chip.studio-return-chip>.studio-return-txt{display:inline-block;max-width:228px;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle;font-size:12px}',
      '.studio-return-menu{position:fixed;z-index:120;min-width:240px;max-width:320px;padding:6px;',
      'border-radius:12px;border:1px solid var(--h3-line,rgba(255,255,255,.14));',
      'background:var(--h3-panel,#1b1e24);box-shadow:0 12px 32px rgba(0,0,0,.35)}',
      '.studio-return-menu>button{display:flex;width:100%;align-items:center;gap:8px;',
      'padding:9px 10px;border:0;border-radius:8px;background:transparent;cursor:pointer;',
      'color:var(--h3-text,#f4f1ea);font-size:13px;text-align:left}',
      '.studio-return-menu>button:hover{background:color-mix(in srgb,var(--h3-accent,#5b8cff) 14%,transparent)}',
      '.studio-return-menu .studio-return-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.studio-return-menu .studio-return-tag{flex:none;font-size:11px;color:var(--h3-accent,#5b8cff)}',
      '.h3-top .h3-menu .h3-chip.studio-return-chip{max-width:none;width:100%}',
      '.h3-top .h3-menu .h3-chip.studio-return-chip>.studio-return-txt{max-width:none}'
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  /* 当前选中节点所属的创作台项目 id（没有选中/选中非同步节点回空） */
  function selectedProjectId() {
    try {
      var h = window.__h3;
      var s = h && h.state;
      if (!s || !s.selId || !h.nodeById) return '';
      var node = h.nodeById(s.selId);
      var ref = node && node.studioRef;
      return (ref && ref.project_id) || '';
    } catch (e) { return ''; }
  }

  function closeMenu() {
    var menu = document.getElementById('studioReturnMenu');
    if (menu) menu.remove();
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onKey, true);
  }
  function onDocClick(e) {
    var menu = document.getElementById('studioReturnMenu');
    if (menu && !menu.contains(e.target)) closeMenu();
  }
  function onKey(e) { if (e.key === 'Escape') closeMenu(); }

  function openMenu(chip, projects) {
    if (document.getElementById('studioReturnMenu')) { closeMenu(); return; }
    var selPid = selectedProjectId();
    var ordered = projects.slice().sort(function (a, b) {
      return (b.id === selPid) - (a.id === selPid);
    });
    var menu = document.createElement('div');
    menu.id = 'studioReturnMenu';
    menu.className = 'studio-return-menu';
    menu.setAttribute('role', 'menu');
    ordered.forEach(function (p) {
      var item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.dataset.projectId = p.id;
      var name = document.createElement('span');
      name.className = 'studio-return-name';
      name.textContent = '返回创作台 · ' + (p.title || '');
      item.appendChild(name);
      if (p.id === selPid) {
        var tag = document.createElement('span');
        tag.className = 'studio-return-tag';
        tag.textContent = '当前选中节点';
        item.appendChild(tag);
      }
      item.addEventListener('click', function () {
        window.location.href = p.url || ('/studio?project=' + p.id);
      });
      menu.appendChild(item);
    });
    document.body.appendChild(menu);
    var r = chip.getBoundingClientRect();
    menu.style.top = (r.bottom + 6) + 'px';
    menu.style.left = Math.max(8, Math.min(r.left,
      window.innerWidth - menu.offsetWidth - 8)) + 'px';
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKey, true);
  }

  function paint(projects) {
    var center = document.querySelector('.h3-top-center');
    if (!center || document.getElementById('studioReturnBtn')) return !!center;
    injectCss();
    var multi = projects.length > 1;
    var chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'studioReturnBtn';
    chip.className = 'h3-chip studio-return-chip';
    chip.innerHTML = '<span class="studio-return-txt"></span>';
    chip.querySelector('.studio-return-txt').textContent = !projects.length
      ? '创作台'
      : multi
        ? '返回创作台 · ' + projects.length + ' 个项目 ▾'
        : '返回创作台 · ' + (projects[0].title || '');
    chip.title = !projects.length
      ? '打开导演台 / AI 创作台'
      : multi
        ? '这张画布有 ' + projects.length + ' 个创作台项目，点开选择要回的项目'
        : '回到 AI 创作台项目「' + (projects[0].title || '') + '」';
    chip.setAttribute('aria-label', chip.title);
    if (multi) chip.setAttribute('aria-haspopup', 'menu');
    chip.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (multi) openMenu(chip, projects);
      else if (projects.length) window.location.href = projects[0].url ||
        ('/studio?project=' + projects[0].id);
      else window.location.href = '/studio';
    });
    var more = center.querySelector('.h3-more');
    if (more && more.parentNode === center) center.insertBefore(chip, more);
    else center.appendChild(chip);
    return true;
  }

  async function boot() {
    try {
      var res = await fetch('/api/studio/by-canvas/' + encodeURIComponent(canvasId) + '?optional=1',
                            { headers: { Accept: 'application/json' } });
      var d = res.ok ? await res.json().catch(function () { return null; }) : null;
      var projects = !d || !d.project ? []
        : (d.projects && d.projects.length) ? d.projects
        : [Object.assign({}, d.project, { url: d.url })];
      if (!paint(projects)) {
        /* 顶栏还没渲染出来：等一小会重试几次 */
        var tries = 0;
        var timer = setInterval(function () {
          if (paint(projects) || ++tries > 20) clearInterval(timer);
        }, 300);
      }
    } catch (e) { paint([]); }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else { boot(); }
})();
