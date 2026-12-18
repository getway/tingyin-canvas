/* canvas-studio-return.js —— 画布顶栏「返回创作台」入口
 *
 * 创作台同步出的画布（项目 canvas_id 命中 /api/studio/by-canvas/<id>）
 * 顶栏中列显示一颗 chip，点回对应创作台项目；普通画布接口 404，
 * 不显示、不占顶栏。挂法与 canvas-xgy-status.js 同档：补丁层注入，
 * 不改基线 h3-canvas.js/css（R3），样式只用 --h3-* 变量。 */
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
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle;font-size:12px}'
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  function paint(project, url) {
    var center = document.querySelector('.h3-top-center');
    if (!center || document.getElementById('studioReturnBtn')) return !!center;
    injectCss();
    var chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'studioReturnBtn';
    chip.className = 'h3-chip studio-return-chip';
    chip.innerHTML = '<span class="studio-return-txt"></span>';
    chip.querySelector('.studio-return-txt').textContent =
      '返回创作台 · ' + (project.title || '');
    chip.title = '回到 AI 创作台项目「' + (project.title || '') + '」';
    chip.setAttribute('aria-label', chip.title);
    chip.addEventListener('click', function (ev) {
      ev.stopPropagation();
      window.location.href = url;
    });
    var more = center.querySelector('.h3-more');
    if (more && more.parentNode === center) center.insertBefore(chip, more);
    else center.appendChild(chip);
    return true;
  }

  async function boot() {
    try {
      var res = await fetch('/api/studio/by-canvas/' + encodeURIComponent(canvasId),
                            { headers: { Accept: 'application/json' } });
      if (!res.ok) return;  /* 普通画布：不显示 */
      var d = await res.json().catch(function () { return null; });
      if (!d || !d.project) return;
      if (!paint(d.project, d.url)) {
        /* 顶栏还没渲染出来：等一小会重试几次 */
        var tries = 0;
        var timer = setInterval(function () {
          if (paint(d.project, d.url) || ++tries > 20) clearInterval(timer);
        }, 300);
      }
    } catch (e) { /* 静默：不打扰画布 */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else { boot(); }
})();
