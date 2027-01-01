/* 已接入的模型：合并页里的统一管理表（原「模型接入」页并入「模型接入与互通」）。
 *
 * 一行一个模型，四个动作都在这一行完成：
 *   上线到画布  = PATCH enabled（画布菜单可见可选，关掉后接口也拒绝调用）
 *   参数        = /param-panel?source=model|<id>
 *   试跑        = /model-app?id=<id>
 *   导出到 ComfyUI = 交给 workflow-exchange.js 的 __weExportModel（切到导出、选好来源、跑一次）
 * 另外保留「编辑门面」（名称 / 分类标记 / 说明）与「移除」（只摘目录登记，文件保留）。
 *
 * 数据只有 /api/gen/workflows/imported 一个来源；导入仍由 workflow-exchange.js 负责。
 */
(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };
  var $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
  var KIND_LABEL = { image: '图片', video: '视频', audio: '音频' };

  var state = { models: [], broken: [], filter: '', search: '', category: '',
                editing: null, editDirty: false, busy: false };

  /* 从模型应用页的「编辑」跳过来：?edit=<model id> 直接开那张弹窗 */
  var editWanted = new URLSearchParams(location.search).get('edit') || '';

  function esc(text) { return window.TingyinDOM.esc(text); }

  function toast(msg, isErr) {
    var el = $('#toast');
    if (!el) { if (isErr) console.warn(msg); return; }
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('show'); }, isErr ? 5600 : 2400);
  }

  async function api(url, opt) { return window.TingyinAPI.getDetail(url, opt); }

  function tagsOf(model) {
    var raw = model.tags;
    if (Array.isArray(raw)) return raw.filter(Boolean);
    return String(raw || '').split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean);
  }

  function countOf(bag) {
    return bag && typeof bag === 'object' ? Object.keys(bag).length : 0;
  }

  function kindLabel(kind) {
    return KIND_LABEL[kind] || KIND_LABEL[String(kind || '').split('-')[0]] || kind || '模型';
  }

  function rowHtml(model) {
    var off = model.enabled === false;
    var tags = tagsOf(model);
    /* 「N 项参数」用后端算好的 param_count：三处各数一份时同一条模型会出现
       3 / 6 / 7 三个数（decl 全集、真落点、扣掉素材槽）。没有这个字段
       （老响应 / 外部拼的临时对象）才退回自己数。 */
    var paramCount = typeof model.param_count === 'number'
      ? model.param_count : countOf(model.params);
    var inputCount = countOf(model.inputs);
    var meta = [paramCount ? paramCount + ' 项参数' : '', inputCount ? inputCount + ' 个素材槽' : '']
      .filter(Boolean).join(' · ') || '无可调参数';
    return '<article class="wm-row' + (off ? ' off' : '') + '" data-id="' + esc(model.id) + '">' +
      '<div class="wm-main">' +
        '<span class="wm-kind ' + esc(String(model.kind || '').split('-')[0]) + '">' +
          esc(kindLabel(model.kind)) + '</span>' +
        '<div class="wm-title"><b title="' + esc(model.label || model.id) + '">' +
          esc(model.label || model.id) + '</b><code>' + esc(model.id) + '</code></div>' +
        '<div class="wm-meta">' + esc(meta) +
          (tags.length ? ' · ' + tags.map(function (t) { return esc(t); }).join(' / ') : '') +
        '</div>' +
      '</div>' +
      '<label class="wm-switch' + (off ? ' off' : '') + '" title="' +
        (off ? '已下线：画布菜单里看不到，接口也拒绝调用；点这里重新上线'
            : '上线中：点这里下线（工作流文件保留，随时可再上线）') + '">' +
        '<input type="checkbox" data-act="toggle"' + (off ? '' : ' checked') + '><i></i>' +
        '<span>' + (off ? '已下线' : '上线到画布') + '</span>' +
      '</label>' +
      '<div class="wm-acts">' +
        '<a class="btn mini ghost" href="/param-panel?source=' +
          encodeURIComponent('model|' + model.id) + '" title="决定哪些参数开放给用户调">参数</a>' +
        '<a class="btn mini ghost" href="/model-app?id=' +
          encodeURIComponent(model.id) + '" title="用这个模型跑一次">试跑</a>' +
        '<button class="btn mini ghost" type="button" data-act="trial" ' +
          'title="小尺寸组装+模型映射体检，不提交生成、不占执行端">试运行小样</button>' +
        '<button class="btn mini ghost" type="button" data-act="duplicate" ' +
          'title="复制工作流与契约成独立副本（默认下线）">复制</button>' +
        '<button class="btn mini" type="button" data-act="export" ' +
          'title="切到导出并生成 ComfyUI 的 API 工作流">导出到 ComfyUI</button>' +
        '<button class="btn mini ghost" type="button" data-act="edit">编辑</button>' +
        '<button class="btn mini ghost danger" type="button" data-act="remove">移除</button>' +
      '</div>' +
    '</article>';
  }

  function syncCategories() {
    var sel = $('#wmCategory');
    if (!sel) return;
    var cats = {};
    state.models.forEach(function (m) {
      (m.tags || []).forEach(function (t) { if (t) cats[t] = 1; });
    });
    var current = state.category;
    sel.innerHTML = '<option value="">全部分类</option>' +
      Object.keys(cats).sort().map(function (c) {
        return '<option value="' + esc(c) + '"' +
          (c === current ? ' selected' : '') + '>' + esc(c) + '</option>';
      }).join('');
    if (current && !cats[current]) state.category = '';
  }

  function render() {
    var list = $('#wmList');
    if (!list) return;
    syncCategories();
    var q = state.search.trim().toLowerCase();
    var rows = state.models.filter(function (model) {
      if (state.filter && String(model.kind || '').indexOf(state.filter) !== 0)
        return false;
      if (state.category && (model.tags || []).indexOf(state.category) < 0)
        return false;
      if (!q) return true;
      var hay = [model.id, model.label, model.title, model.description, model.kind,
                 (model.tags || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
    var html = '';
    if (state.broken.length) {
      html += '<div class="wm-warn">有 ' + state.broken.length +
        ' 个模型找不到工作流文件，已跳过：' + esc(state.broken.join('、')) + '</div>';
    }
    html += rows.map(rowHtml).join('');
    list.innerHTML = html;
    $('#wmEmpty').hidden = rows.length > 0;
    var online = state.models.filter(function (m) { return m.enabled !== false; }).length;
    $('#wmSummary').textContent = state.models.length
      ? state.models.length + ' 个 · 上线 ' + online + ' · 下线 ' + (state.models.length - online)
      : '0 个';
    var anchor = $('#modelAnchor');
    if (anchor) anchor.textContent = '已接入模型 ' + state.models.length;
    $$('#wmFilter [data-kind]').forEach(function (btn) {
      btn.classList.toggle('on', btn.dataset.kind === state.filter);
    });
  }

  async function load() {
    try {
      var data = await api('/api/gen/workflows/imported');
      state.models = data.models || [];
      state.broken = data.broken || [];
      render();
      if (editWanted) {
        var target = byId(editWanted);
        editWanted = '';
        if (target) openEdit(target);
      }
    } catch (err) {
      $('#wmSummary').textContent = '读取失败';
      toast('模型清单读不出来：' + err.message, true);
    }
  }

  /* 任何会改变「已接入清单」的操作都要让导出页的来源下拉跟着更新 */
  function notify() {
    window.dispatchEvent(new CustomEvent('we:models-changed'));
  }

  function byId(id) {
    return state.models.filter(function (model) { return model.id === id; })[0];
  }

  /* ---------------- 上线 / 下线 ---------------- */

  async function setEnabled(model, next, box) {
    try {
      await api('/api/gen/models/' + encodeURIComponent(model.id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next })
      });
      model.enabled = next;
      render();
      notify();
      toast(next ? '「' + (model.label || model.id) + '」已上线到画布'
                 : '「' + (model.label || model.id) + '」已下线（模板保留，随时可再上线）');
    } catch (err) {
      if (box) box.checked = !next;      // 失败回弹
      toast('操作失败：' + err.message, true);
    }
  }

  /* ---------------- 导出到 ComfyUI ---------------- */

  function exportModel(model) {
    if (typeof window.__weExportModel === 'function') {
      window.__weExportModel(model.id);
      return;
    }
    location.href = '/workflow-exchange?direction=export&source=' +
      encodeURIComponent('model|' + model.id);
  }

  /* ---------------- 编辑门面 ---------------- */

  function openEdit(model) {
    state.editing = model;
    state.editDirty = false;
    $('#wmLabel').value = model.label || model.id;
    $('#wmTags').value = tagsOf(model).join(', ');
    $('#wmDesc').value = model.description || '';
    $('#wmEditModal').hidden = false;
    setTimeout(function () { $('#wmLabel').focus(); }, 20);
  }

  async function closeEdit(force) {
    if (!force && state.editDirty) {
      var ok = window.siteConfirm
        ? await window.siteConfirm({
          title: '有未保存的修改',
          message: '模板信息改过还没保存，放弃这些修改吗？',
          okText: '放弃修改', danger: true
        })
        : confirm('模板信息改过还没保存，放弃这些修改吗？');
      if (!ok) return;
    }
    state.editing = null;
    state.editDirty = false;
    $('#wmEditModal').hidden = true;
  }

  async function saveEdit() {
    var model = state.editing;
    if (!model) return;
    var label = ($('#wmLabel').value || '').trim();
    if (!label) { toast('名称不能为空', true); return; }
    var btn = $('#wmEditSave');
    btn.disabled = true;
    try {
      await api('/api/gen/models/' + encodeURIComponent(model.id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: label,
          tags: ($('#wmTags').value || '').split(/[,，]/)
            .map(function (t) { return t.trim(); }).filter(Boolean),
          description: ($('#wmDesc').value || '').trim()
        })
      });
      state.editDirty = false;
      closeEdit(true);
      await load();
      notify();
      toast('已保存');
    } catch (err) {
      toast('保存失败：' + err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- 复制 / 试运行小样 ---------------- */

  async function duplicateModel(model) {
    try {
      var out = await api('/api/gen/models/' + encodeURIComponent(model.id) +
                          '/duplicate', { method: 'POST' });
      await load();
      notify();
      toast('已复制为「' + ((out.model || {}).label || (out.model || {}).id) +
            '」，默认下线，改好参数再上线');
    } catch (err) {
      toast('复制失败：' + err.message, true);
    }
  }

  async function trialModel(model) {
    try {
      var out = await api('/api/gen/models/' + encodeURIComponent(model.id) +
                          '/trial', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ params: {} })
      });
      var lines = [];
      if (out.ok) {
        lines.push('组装成功：' + out.node_count + ' 个节点，小样参数 ' +
          Object.keys(out.vars || {}).map(function (k) {
            return k + '=' + out.vars[k];
          }).join('、'));
      } else {
        lines.push('组装失败：' + (out.error || '未知原因'));
      }
      if ((out.unmatched_models || []).length) {
        lines.push('未命中模型：' + out.unmatched_models.join('、') +
                   '（去导入页模型映射里选替代）');
      } else if (out.model_map && out.model_map.checked) {
        lines.push('模型清单全部命中');
      } else {
        lines.push('执行端未连上，模型清单未核对');
      }
      lines.push('这是试运行小样：没有提交生成、不占执行端。');
      if (window.siteConfirm) {
        await window.siteConfirm({
          title: '试运行小样 · ' + (model.label || model.id),
          message: lines[0], note: lines.slice(1).join('\n'), okText: '知道了'
        });
      } else {
        alert(lines.join('\n'));
      }
    } catch (err) {
      toast('试运行失败：' + err.message, true);
    }
  }

  /* ---------------- 移除 ---------------- */

  async function removeModel(model) {
    const okDel = window.siteConfirm
      ? await window.siteConfirm({
        title: '移除应用',
        message: '移除「' + (model.label || model.id) + '」？',
        note: '只摘目录登记，工作流文件与契约还留在 workflows/imported/，以后能重新导入。',
        okText: '移除', danger: true
      })
      : confirm('移除「' + (model.label || model.id) + '」？\n' +
        '只摘目录登记，工作流文件与契约保留在 workflows/imported/，以后还能重新导入。');
    if (!okDel) return;
    try {
      await api('/api/gen/models/' + encodeURIComponent(model.id), { method: 'DELETE' });
      await load();
      notify();
      toast('已移除「' + (model.label || model.id) + '」');
    } catch (err) {
      toast('移除失败：' + err.message, true);
    }
  }

  /* ---------------- 事件 ---------------- */

  function bind() {
    $('#wmFilter').addEventListener('click', function (event) {
      var btn = event.target.closest('[data-kind]');
      if (!btn) return;
      state.filter = btn.dataset.kind || '';
      render();
    });

    $('#wmList').addEventListener('click', function (event) {
      var btn = event.target.closest('button[data-act]');
      if (!btn) return;
      var row = btn.closest('.wm-row');
      var model = row && byId(row.dataset.id);
      if (!model) return;
      if (btn.dataset.act === 'export') exportModel(model);
      else if (btn.dataset.act === 'edit') openEdit(model);
      else if (btn.dataset.act === 'remove') removeModel(model);
      else if (btn.dataset.act === 'duplicate') duplicateModel(model);
      else if (btn.dataset.act === 'trial') trialModel(model);
    });

    var search = $('#wmSearch');
    if (search) search.addEventListener('input', function () {
      state.search = search.value || '';
      render();
    });
    var category = $('#wmCategory');
    if (category) category.addEventListener('change', function () {
      state.category = category.value || '';
      render();
    });
    ['wmLabel', 'wmTags', 'wmDesc'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('input', function () {
        state.editDirty = true;
      });
    });
    window.addEventListener('beforeunload', function (event) {
      if (!state.editDirty) return;
      event.preventDefault();
      event.returnValue = '模板信息改过还没保存';
    });

    $('#wmList').addEventListener('change', function (event) {
      var box = event.target.closest('input[data-act="toggle"]');
      if (!box) return;
      var row = box.closest('.wm-row');
      var model = row && byId(row.dataset.id);
      if (model) setEnabled(model, box.checked, box);
    });

    $('#wmRefresh').addEventListener('click', function () { load(); });
    $('#wmImport').addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      var btn = $('#dirTabs [data-dir="import"]');
      if (btn) btn.click();
    });

    $('#wmEditClose').addEventListener('click', function () { closeEdit(); });
    $('#wmEditCancel').addEventListener('click', function () { closeEdit(); });
    $('#wmEditSave').addEventListener('click', saveEdit);
    $('#wmEditModal').addEventListener('click', function (event) {
      if (event.target === $('#wmEditModal')) closeEdit();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !$('#wmEditModal').hidden) closeEdit();
    });
  }

  /* 给 workflow-exchange.js 用：导入成功后立刻刷新这一张表 */
  window.__weModels = { reload: load };

  bind();
  load();
})();
