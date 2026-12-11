/* canvas-export-menu.js —— 画布页「更多」里补「导出画布包（.zip）」与「导出核验清单（.md）」
 *
 * 2026-11-14（用户口径）：导入导出统一走 zip —— 画布列表页的默认导出已经是
 * 「画布 + 引用素材」的 .zip，但画布页的「更多」只有裸 JSON，两边口径不一致。
 * 这里把 .zip 放到 JSON 之上（JSON 留在下面并标明「不含素材」），
 * 全部以补丁层追加，不改基线 h3-canvas.js（R3）。
 *
 * 2026-12-05：再加一条「导出核验清单」—— 跑片快照早已在存（模型、seed、
 * 最终工作流副本、素材指纹、父子谱系），但只有 `/api/snapshots/manifest`
 * 这一个内部评审用的口子，界面上摸不到。这里给一条人读的 .md 出口，
 * 原始数据仍走 `/api/snapshots/audit`（JSON），不重复实现取数逻辑。
 */
(function () {
  'use strict';

  function canvasId() {
    var m = location.pathname.match(/\/h3\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function saveText(name, text) {
    var blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function injectAudit(menu) {
    if (menu.querySelector('[data-audit-export]')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-audit-export', '1');
    btn.innerHTML = '<span>导出核验清单</span><em>模型 / seed / 指纹</em>';
    btn.title = '这台画布每次提交的跑片快照清单：模型、seed、素材指纹、快照号。'
      + '原始数据走 /api/snapshots/audit（JSON）';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var id = canvasId();
      if (!id) {
        if (typeof toast === 'function') toast('先打开一台画布', true);
        return;
      }
      if (typeof toast === 'function') toast('正在整理核验清单…');
      fetch('/api/snapshots/audit?format=md&canvas_id=' + encodeURIComponent(id))
        .then(function (res) { return res.json(); })
        .then(function (data) {
          var text = (data && data.markdown) || '';
          if (!text || text === '（没有快照）') {
            if (typeof toast === 'function') toast('这台画布还没有跑片快照', true);
            return;
          }
          saveText('核验清单-' + id.slice(0, 8) + '.md', text);
          if (typeof toast === 'function') toast('核验清单已下载');
        })
        .catch(function () {
          if (typeof toast === 'function') toast('取不到快照，导出失败', true);
        });
    });
    var jsonBtn = menu.querySelector('[data-act="export-canvas"]');
    if (jsonBtn && jsonBtn.parentNode === menu) {
      menu.insertBefore(btn, jsonBtn.nextSibling);
    } else {
      menu.appendChild(btn);
    }
  }

  function inject() {
    var menu = document.getElementById('moreMenu');
    if (!menu) return;
    injectAudit(menu);
    if (menu.querySelector('[data-pt-export]')) return;
    var jsonBtn = menu.querySelector('[data-act="export-canvas"]');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-pt-export', '1');
    btn.innerHTML = '<span>导出画布包</span><em>.zip</em>';
    btn.title = '导出这台画布 + 它引用的全部素材（.zip）';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var id = canvasId();
      if (!id) return;
      location.href = '/api/export/all?kind=h3&canvas_ids=' + encodeURIComponent(id);
    });
    if (jsonBtn && jsonBtn.parentNode === menu) {
      menu.insertBefore(btn, jsonBtn);
      // 裸 JSON 不带上素材，标题里说清楚，免得用户导完发现图全缺
      jsonBtn.innerHTML = '<span>导出画布 JSON</span><em>不含素材</em>';
    } else {
      menu.appendChild(btn);
    }
  }

  inject();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', inject);
  }
  window.addEventListener('load', inject);
})();
