/* canvas-import-menu.js —— 画布页「更多」里补「导入画布包（.zip）」
 *
 * 为什么要有它：画布页原来只有基线那条「导入画布 JSON」——一个几 MB 的裸 JSON 不需要
 * 进度，但带素材的 .zip 包（实测常见几百 MB 到几 GB）才是列表页的**默认口径**。画布页
 * 缺这一条，用户只能先去「画布管理」再导，或者以为这里不能导包。
 *
 * 收件与进度一律复用唯一那份长任务层（`static/js/job-dock.js` → `POST /api/imports`）：
 * 上传走 XHR（有 `upload.onprogress`）、服务端解包进度靠 `done_bytes/total_bytes`、
 * 刷新后由 `/api/jobs/active` 捡回来。这里只做「补一个菜单项 + 选文件 + 导完跳转」。
 *
 * 全部追加在补丁层：不改基线 `h3-canvas.js`（R3）。
 */
(function () {
  'use strict';

  /* 提示统一走画布的 toast（h3-canvas 挂在 __h3.toast 上），补丁层不另抄一份实现 */
  function toastOf(text, bad) {
    var h = window.__h3;
    if (h && typeof h.toast === 'function') h.toast(text, !!bad);
  }

  function pickedCanvas(job) {
    var items = (job && job.items) || [];
    var first = items.filter(function (item) { return item && item.canvas_id; })[0];
    return first ? first.canvas_id : '';
  }

  function finish(job) {
    if (!job) return;
    if (job.status === 'failed') return;          // 失败原因由进度卡留在屏幕上
    if (job.status === 'cancelled') return;
    var one = pickedCanvas(job);
    if (one && Number(job.imported || 0) === 1) {
      toastOf('导入完成，正在打开…');
      setTimeout(function () {
        location.href = '/h3/' + encodeURIComponent(one);
      }, 600);
      return;
    }
    toastOf('导入完成：' + (job.imported || 0) + ' 台画布'
      + (job.assets ? '、' + job.assets + ' 个素材' : '') + '，可在「画布管理」查看');
  }

  function submitZip(file) {
    if (!file) return;
    var dock = window.JobDock;
    if (!dock || typeof dock.submit !== 'function') {
      toastOf('进度组件没加载，刷新页面后再试', true);
      return;
    }
    var form = new FormData();
    form.append('files', file, file.name);
    dock.submit('/api/imports', form, {
      sources: [file.name],
      size: file.size || 0,
      onDone: finish
    }).catch(function () {
      /* 失败详情已经在进度卡上（不自动收），这里不再叠第二条红条 */
    });
  }

  function inject() {
    var menu = document.getElementById('moreMenu');
    if (!menu || menu.querySelector('[data-pt-import]')) return;
    var jsonBtn = menu.querySelector('[data-act="import-canvas"]');

    var input = document.getElementById('importCanvasZip');
    if (!input) {
      input = document.createElement('input');
      input.type = 'file';
      input.id = 'importCanvasZip';
      input.accept = '.zip,application/zip';
      input.hidden = true;
      input.addEventListener('change', function () {
        var file = input.files && input.files[0];
        input.value = '';
        submitZip(file);
      });
      document.body.appendChild(input);
    }

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-pt-import', '1');
    btn.innerHTML = '<span>导入画布包</span><em>.zip</em>';
    btn.title = '导入「画布 + 引用素材」的 .zip 包（新建画布，不动当前这台）';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      menu.hidden = true;
      input.click();
    });

    if (jsonBtn && jsonBtn.parentNode === menu) {
      menu.insertBefore(btn, jsonBtn);            // 排在裸 JSON 之上：带素材的包才是默认口径
      jsonBtn.innerHTML = '<span>导入画布 JSON</span><em>不含素材</em>';
    } else {
      menu.appendChild(btn);
    }
  }

  inject();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', inject);
  window.addEventListener('load', inject);
})();
