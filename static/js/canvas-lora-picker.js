/* -*- coding: utf-8 -*- */
/* 画布节点的自定义 LoRA 选择器（最多 3 路串联）。
 *
 * 为什么在补丁层、而不是改基线的 renderPopover：
 * `h3-canvas.js` 是与完整版共用的基线（AGENTS R3），默认不动。LoRA 只是「参数区
 * 末尾多一块」，所以走补丁层的常规做法（同 canvas-node-ux / canvas-node-dock）。
 *
 * 两个落点，同一份控件：
 *   1. `#cmmParams`（canvas-model-menu.js 的参数区）—— dock 接管后用户真正调参的地方；
 *   2. `#popover`（基线的参数浮层）—— 完整面板模式下点参数胶囊弹出的那个。
 * 两处都用 `window.__loraPicker.html()/bind()`，不各写一套，否则改一处另一处就旧了。
 *
 * 候选来自 `/api/lora/options`（服务端扫目录 + 与 ComfyUI 枚举对齐后按业务分组），
 * 前端不猜文件名、不按模型族过滤 ——「打斗 LoRA 想挂到哪个模型上」是用户的事。
 */
(() => {
  'use strict';

  var MAX_LORAS = 3;

  /* 能挂 LoRA 的节点：生成类的图 / 视频 / 自定义节点。语音（TTS）与提示词节点
     没有扩散模型权重，挂上去只会让整条链多一个没人用的节点。 */
  var LORA_TYPES = ['image', 'minimax', 'video', 'custom'];

  var options = null;      // /api/lora/options 的结果缓存
  var loading = null;
  var loadFailed = '';
  var mountedKey = '';     // popover 本次注入对应的签名（节点 + 已选值）
  var modelSeen = new Map();   // 节点 id → 上次见到的模型键（换模型就清 LoRA）

  function api() { return window.__h3 || null; }

  function esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  /* 「现在跑的是哪套权重」。换模型 = 换一套权重，旧 LoRA 不属于新模板：留着它会
     被注入到新模型上，出图风格突变且没人查得出原因。三条换模型入口里只有两条会
     顺手清旧字段（基线那条右键「设为默认」动不了），所以这里按「模型键变了」兜一刀。 */
  function modelKeyOf(node) {
    if (!node) return '';
    if (node.imageModel) return 'image:' + node.imageModel;
    if (node.workflow) return 'wf:' + node.workflow;
    if (node.customModel && node.customModel.id) return 'custom:' + node.customModel.id;
    if (node.minimaxModel) return 'mm:' + node.minimaxModel;
    return 'type:' + String(node.type || '');
  }

  function guardModelChange(node) {
    if (!node || !node.id) return false;
    var key = modelKeyOf(node);
    var seen = modelSeen.get(String(node.id));
    modelSeen.set(String(node.id), key);
    if (!seen || seen === key) return false;
    if (!lorasOf(node).length) return false;
    node.loras = [];
    delete node.loraName;
    delete node.loraStrength;
    var h3 = api();
    if (h3 && h3.scheduleSave) h3.scheduleSave();
    return true;
  }

  function canLora(node) {
    if (!node || !node.type) return false;
    if (LORA_TYPES.indexOf(String(node.type)) < 0) return false;
    var kind = api() && api().nodeKindOf ? api().nodeKindOf(node) : 'gen';
    if (kind === 'asset') return false;
    /* 「这个节点跑的是谁」只有 canvas-model-menu 认得（customModel / workflow /
       imageModel 三处反查同一口径）：豆包 / 厂商连接的模型没有本地权重，挂 LoRA
       是假的——后端 400 说清，但入口都不该给。判不到（__cmm 未装载 / 模型目录
       没到）按允许处理，别把本地模板的入口挡掉。 */
    try {
      var cmm = window.__cmm;
      if (cmm && typeof cmm.loraAllowed === 'function' && !cmm.loraAllowed(node)) {
        return false;
      }
    } catch (err) { /* 判定失败按允许处理 */ }
    return true;
  }

  function lorasOf(node) {
    if (!node) return [];
    var rows = Array.isArray(node.loras) ? node.loras : [];
    var out = [];
    rows.forEach(function (item) {
      if (!item) return;
      var name = String(item.name || item.lora || '');
      if (!name) return;
      out.push({ name: name, strength: Number(item.strength || 0.8) });
    });
    if (!out.length && node.loraName) {
      out.push({ name: String(node.loraName), strength: Number(node.loraStrength || 0.8) });
    }
    return out;
  }

  function loadOptions() {
    if (options) return Promise.resolve(options);
    if (loading) return loading;
    loading = fetch('/api/lora/options').then(function (res) { return res.json(); })
      .then(function (data) {
        options = data && data.items ? data : { groups: [], items: [], total: 0 };
        loadFailed = '';
        return options;
      })
      .catch(function (err) {
        loadFailed = (err && err.message) || '拿不到 LoRA 清单';
        return null;
      })
      .finally(function () { loading = null; });
    return loading;
  }

  function optionHtml(selected) {
    var groups = (options && options.groups) || [];
    var parts = ['<option value="">不使用</option>'];
    var picked = String(selected || '');
    var found = !picked;
    groups.forEach(function (group) {
      var inner = [];
      (group.items || []).forEach(function (row) {
        var name = String(row.name || '');
        var label = (row.label || name) + (row.loadable === false ? '（ComfyUI 未加载）' : '');
        if (name === picked) found = true;
        inner.push('<option value="' + esc(name) + '"' + (name === picked ? ' selected' : '') +
          (row.loadable === false ? ' disabled' : '') + ' title="' + esc(name) + '">' +
          esc(label) + '</option>');
      });
      if (inner.length) {
        parts.push('<optgroup label="' + esc(group.label || '') + '">' + inner.join('') + '</optgroup>');
      }
    });
    /* 选过、但清单里已经没有（换了机器 / 文件被移走）：照原值显示，别静默改成「不使用」 */
    if (!found) {
      parts.push('<optgroup label="已选（不在当前清单）"><option value="' + esc(picked) + '" selected>' +
        esc(picked.split(/[\\/]/).pop()) + '</option></optgroup>');
    }
    return parts.join('');
  }

  function rowsHtml(node) {
    var rows = lorasOf(node);
    if (!rows.length) rows = [{ name: '', strength: 0.8 }];
    return rows.map(function (row) {
      return '<div class="h3-lora-row" data-lora-row>' +
        '<select class="h3-select" data-lora-name>' + optionHtml(row.name) + '</select>' +
        '<input class="h3-lora-num" data-lora-strength type="number" min="0" max="2" step="0.05"' +
        ' value="' + (Number.isFinite(row.strength) ? row.strength : 0.8) + '" title="强度 0–2，常用 0.6–1">' +
        '<button type="button" class="h3-lora-del" data-lora-del title="移除这一路">×</button>' +
        '</div>';
    }).join('');
  }

  function notesHtml() {
    if (loadFailed) return '<div class="h3-lora-note">' + esc(loadFailed) + '</div>';
    if (!options) return '<div class="h3-lora-note">正在读 LoRA 清单…</div>';
    if (!options.total) {
      return '<div class="h3-lora-note">本机一个 LoRA 都没有：到「设置 → ComfyUI」配 LoRA 目录</div>';
    }
    return '';
  }

  /* 一块完整的 LoRA 区：3 路行 + 添加按钮 + 状态提示。
     `cls` 由落点决定（浮层用 h3-pop-sec，参数区用 cp-sec 的外壳由调用方给）。
     标题写「额外 LoRA」而不是「LoRA」：模板自己预置的那条权重有独立一行
     （c_lora_strength，标题「模板 LoRA 强度」），两个「LoRA」挨着必须能分开——
     一个是模板写死名字的，一个是这次执行追加的。应用页同一口径。 */
  function html(node) {
    var rows = lorasOf(node);
    return '<div class="h3-pop-sec" data-lora-block>' +
      '<label>额外 LoRA' + (rows.length ? '（' + rows.length + '/' + MAX_LORAS + '）' : '') + '</label>' +
      '<div data-lora-rows>' + rowsHtml(node) + '</div>' +
      '<button type="button" class="h3-lora-add" data-lora-add' +
      (rows.length >= MAX_LORAS ? ' hidden' : '') + '>＋ 添加 LoRA</button>' +
      notesHtml() +
      '</div>';
  }

  /* 把界面上的选择写回节点。空行（没选名字）直接跳过，不产出半条记录。 */
  function commit(host, node) {
    if (!host || !node) return;
    var picked = [];
    Array.prototype.forEach.call(host.querySelectorAll('[data-lora-row]'), function (row) {
      var select = row.querySelector('[data-lora-name]');
      if (!select || !select.value) return;
      var strength = Number(row.querySelector('[data-lora-strength]').value);
      picked.push({ name: select.value, strength: Number.isFinite(strength) ? strength : 0.8 });
    });
    node.loras = picked.slice(0, MAX_LORAS);
    /* 旧字段让位：后端以 loras 为准，但留在节点上会让「切回只挂一个」的旧画布读到过期名字 */
    delete node.loraName;
    delete node.loraStrength;
    var h3 = api();
    if (h3 && h3.scheduleSave) h3.scheduleSave();
  }

  /* 只同步计数与「还能不能再加」，**不重画行**。
     行是用户操作出来的：点「＋ 添加」会多一条还没选名字的空行，它天然不在
     node.loras 里；原来这里按 node.loras 重建 rows，于是刚点出来的空行立刻被
     抹掉（实测点「添加」像没反应）。整块重画交给外层 html()（节点或清单变了才走）。 */
  function repaint(host, node) {
    var block = host.querySelector('[data-lora-block]');
    if (!block) return;
    var rows = lorasOf(node);
    var label = block.querySelector('label');
    if (label) label.textContent = '额外 LoRA' +
      (rows.length ? '（' + rows.length + '/' + MAX_LORAS + '）' : '');
    var add = block.querySelector('[data-lora-add]');
    if (add) add.hidden = rowCount(host) >= MAX_LORAS;
  }

  function rowCount(host) {
    return host ? host.querySelectorAll('[data-lora-row]').length : 0;
  }

  /* 绑事件（幂等）。host 上只绑一次，节点引用存到 host 属性里，重绑时更新。 */
  function bind(host, node) {
    if (!host) return;
    host.__loraNode = node;
    if (host.dataset.loraBound === '1') return;
    host.dataset.loraBound = '1';
    host.addEventListener('mousedown', function (ev) {
      if (ev.target.closest && ev.target.closest('[data-lora-block]')) ev.stopPropagation();
    });
    host.addEventListener('input', function (ev) {
      if (!ev.target || !ev.target.hasAttribute('data-lora-strength')) return;
      commit(host, host.__loraNode);
    });
    host.addEventListener('change', function (ev) {
      if (!ev.target || !ev.target.hasAttribute('data-lora-name')) return;
      commit(host, host.__loraNode);
      repaint(host, host.__loraNode);
    });
    host.addEventListener('click', function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;
      var del = target.closest('[data-lora-del]');
      if (del) {
        ev.stopPropagation();
        var row = del.closest('[data-lora-row]');
        if (row) row.remove();
        /* 删空了要留一条空行：否则整块只剩「＋ 添加」，用户得先点添加才有的选，
           看起来像「LoRA 被我删没了」 */
        var rowsBox = host.querySelector('[data-lora-rows]');
        if (rowsBox && !rowsBox.querySelector('[data-lora-row]')) {
          rowsBox.innerHTML = rowsHtml({ loras: [] });
        }
        commit(host, host.__loraNode);
        repaint(host, host.__loraNode);
        return;
      }
      var add = target.closest('[data-lora-add]');
      if (add) {
        ev.stopPropagation();
        var box = host.querySelector('[data-lora-rows]');
        if (box) box.insertAdjacentHTML('beforeend', rowsHtml({ loras: [] }));
        repaint(host, host.__loraNode);
      }
    });
  }

  /* 清单是异步的：先画空壳（已选值直接写进 option），拿到清单后原位补选项，
     不能整块重画（用户可能正在调强度）。 */
  function paintOptions(host) {
    if (!host) return;
    if (options) {
      Array.prototype.forEach.call(host.querySelectorAll('[data-lora-name]'), function (sel) {
        var picked = sel.value;
        sel.innerHTML = optionHtml(picked);
      });
      var note = host.querySelector('[data-lora-note]');
      if (note && options.total) note.remove();
      return;
    }
    loadOptions().then(function () {
      if (!host.isConnected) return;
      Array.prototype.forEach.call(host.querySelectorAll('[data-lora-name]'), function (sel) {
        var picked = sel.value;
        sel.innerHTML = optionHtml(picked);
      });
      var note = host.querySelector('[data-lora-note]');
      var text = notesHtml();
      if (note) {
        if (text) note.outerHTML = text; else note.remove();
      } else if (text) {
        var block = host.querySelector('[data-lora-block]');
        if (block) block.insertAdjacentHTML('beforeend', text);
      }
    });
  }

  /* ------------------------------ 落点一：参数浮层 ------------------------------ */

  function popover() { return document.getElementById('popover'); }

  function currentNode() {
    var h3 = api();
    if (!h3 || !h3.state) return null;
    var id = h3.state.panelId;
    return id && h3.nodeById ? h3.nodeById(id) : null;
  }

  function keyOf(node) {
    var rows = lorasOf(node).map(function (row) { return row.name + ':' + row.strength; });
    return String(node && node.id) + '|' + rows.join(',') + '|' + (options ? options.total : -1) +
      '|' + (loadFailed ? 'err' : '');
  }

  function injectPopover(node) {
    var el = popover();
    if (!el) return;
    /* 基线那块单 LoRA 下拉（只有声明了 request.base_lora 的模型才有）：有本补丁
       就不需要它，留着会出现两个不同的值，用户改了一个另一个还显示旧的。 */
    Array.prototype.forEach.call(el.querySelectorAll('[data-lora], [data-lora-strength]'), function (item) {
      var sec = item.closest ? item.closest('.h3-pop-sec') : null;
      if (sec && !sec.hasAttribute('data-lora-block')) sec.remove();
    });
    var old = el.querySelector('[data-lora-block]');
    if (old) old.remove();
    el.insertAdjacentHTML('beforeend', html(node));
    var host = el.querySelector('[data-lora-block]');
    if (host) {
      bind(el, node);
      paintOptions(el);
    }
    mountedKey = keyOf(node);
  }

  function mountPopover() {
    var el = popover();
    if (!el || el.hidden) { mountedKey = ''; return; }
    var node = currentNode();
    if (!canLora(node)) return;
    if (guardModelChange(node)) { mountedKey = ''; }
    if (mountedKey === keyOf(node) && el.querySelector('[data-lora-block]')) return;
    loadOptions();
    injectPopover(node);
  }

  function schedule() {
    if (!api()) return;
    if (schedule.timer) return;
    schedule.timer = setTimeout(function () {
      schedule.timer = 0;
      mountPopover();
    }, 30);
  }

  function bootPopover() {
    var el = popover();
    if (!el) return;
    new MutationObserver(schedule).observe(el, {
      childList: true,
      attributes: true,
      attributeFilter: ['hidden', 'style', 'class']
    });
    document.addEventListener('click', schedule, true);
  }

  /* 给 canvas-model-menu.js 用的公开入口：html 出结构、bind 绑事件、paint 补选项。 */
  window.__loraPicker = {
    max: MAX_LORAS,
    canLora: canLora,
    lorasOf: lorasOf,
    html: html,
    bind: bind,
    paint: paintOptions,
    repaint: repaint,
    commit: commit
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootPopover);
  } else {
    bootPopover();
  }
})();
