/* -*- coding: utf-8 -*- */
/* 画布节点的自定义 LoRA 选择器（最多 5 路串联）。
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

  var MAX_LORAS = 5;   /* 2026-12-27: 3 → 5（动作类 LoRA 常要成套叠，留足余量） */

  /* 所有节点都能挂额外 LoRA（2026-12-22 用户：「对所有节点增加 lora」）：
     不再按 type / nodeKind 白名单挡 —— 语音、提示词、文本、素材、自定义工具节点
     都保留入口（画布 JSON 里统一存 node.loras，提交/导出不丢）。真正跑起来有没有
     扩散权重由执行端判：带 model 链的模板注入，没有的记 skipped 不炸任务。 */

  var options = null;      // /api/lora/options 的结果缓存（按渠道）
  var optionsChannel = null;
  var loading = null;
  var loadFailed = '';
  var mountedKey = '';     // popover 本次注入对应的签名（节点 + 已选值）
  var modelSeen = new Map();   // 节点 id → 上次见到的模型键（换模型就清 LoRA）

  function canvasApi() { return window.__h3 || null; }

  function esc(text) { return window.TingyinDOM.esc(text); }

  /* 「现在跑的是哪套权重」。换模型 = 换一套权重，旧 LoRA 不属于新模板：留着它会
     被注入到新模型上，出图风格突变且没人查得出原因。三条换模型入口里只有两条会
     顺手清旧字段（基线那条右键「设为默认」动不了），所以这里按「模型键变了」兜一刀。 */
  function modelKeyOf(node) {
    if (!node) return '';
    if (String(node.type) === 'longform') {
      var lf = window.__longform;
      var rec = lf && typeof lf.recipeOf === 'function' ? lf.recipeOf(node.recipeId) : null;
      return 'lf:' + String(node.recipeId || '') + '|' +
        String(node.firstWorkflow || (rec && rec.first_workflow) || '');
    }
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
    var h3 = canvasApi();
    if (h3 && h3.scheduleSave) h3.scheduleSave();
    return true;
  }

  function canLora(node) {
    if (!node || !node.id) return false;
    /* 「这个节点跑的是谁」只有 canvas-model-menu 认得（customModel / workflow /
       imageModel 三处反查同一口径）：豆包 / 厂商连接的模型没有本地权重，挂 LoRA
       是假的——后端 400 说清，入口也不给。判不到（__cmm 未装载 / 模型目录没到）
       按允许处理，别把本地模板的入口挡掉。其余节点类型（语音 / 提示词 / 文本 /
       素材 / 自定义节点）一律保留入口。 */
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
      /* 提交形状与后端契约一致：{name, strength}，模板自带行才多带 node。
         空 node 不落键，免得后端把普通追加行误认成「调自带强度」。 */
      var row = { name: name, strength: Number(item.strength || 0.8) };
      if (item.node) row.node = String(item.node);
      out.push(row);
    });
    if (!out.length && node.loraName) {
      out.push({ name: String(node.loraName), strength: Number(node.loraStrength || 0.8) });
    }
    return out;
  }

  /* 这个节点跑的是哪条目录模型（拿「模板自带 LoRA」清单用）。
     口径与 modelKeyOf 一致：customModel / workflow / imageModel 三处反查。 */
  function modelIdOf(node) {
    if (!node) return '';
    if (String(node.type) === 'longform') {
      if (node.firstWorkflow) return String(node.firstWorkflow);
      var lf = window.__longform;
      var rec = lf && typeof lf.recipeOf === 'function' ? lf.recipeOf(node.recipeId) : null;
      return rec && rec.first_workflow ? String(rec.first_workflow) : '';
    }
    if (node.customModel && node.customModel.id) return String(node.customModel.id);
    if (node.workflow) return String(node.workflow);
    if (node.imageModel) return String(node.imageModel);
    /* 其余节点类型（语音 / 视频 default workflow 等）问统一菜单要它此刻真正
       会跑的那条目录条目，拿「模板自带 LoRA」清单用。 */
    try {
      var cmm = window.__cmm;
      if (cmm && typeof cmm.modelForNode === 'function') {
        var m = cmm.modelForNode(node);
        if (m && m.id) return String(m.id);
      }
    } catch (err) { /* 判定失败按没有模型处理 */ }
    return '';
  }

  /* 模板自带的 LoRA（`GET /api/lora/builtin?model=`）。按模型键缓存；
     自带的行落 node.loras（带 node 字段），提交时与额外的一起走 —— 执行层
     见到的顺序天然是「先调自带的强度、再追加新的」。 */
  var builtinCache = new Map();

  function builtinOf(node) {
    var mid = modelIdOf(node);
    if (!mid) return [];
    if (builtinCache.has(mid)) return builtinCache.get(mid);
    builtinCache.set(mid, []);           // 先占位，避免重入风暴
    fetch('/api/lora/builtin?model=' + encodeURIComponent(mid))
      .then(function (res) { return res.ok ? res.json() : { items: [] }; })
      .then(function (data) {
        builtinCache.set(mid, data.items || []);
        /* 到货后原位补段：面板（浮层 / 参数区）可能正显示着，首帧是占位空段。
           不整块重画 —— 用户可能正在调强度，只把「模板自带」那一段补进去。 */
        paintBuiltinEverywhere(node);
      })
      .catch(function () { /* 拉不到就按没有处理：面板照常，只是少了那段 */ });
    return [];
  }

  /* 清单到货后，把当前文档里所有 LoRA 区的「模板自带」段补上/换新。
     浮层（#popover）与参数区（#cmmParams / .ndpp-cp）都走同一份 html()，
     这里只换 data-builtin-block，不碰额外 LoRA 的行。 */
  function paintBuiltinEverywhere(node) {
    Array.prototype.forEach.call(
      document.querySelectorAll('[data-lora-block]'), function (loraBlock) {
        var host = loraBlock.parentNode;
        if (!host) return;
        var old = host.querySelector('[data-builtin-block]');
        var freshHtml = builtinHtml(node);
        if (old && !freshHtml) { old.remove(); return; }
        if (!freshHtml) return;
        if (old) { old.outerHTML = freshHtml; return; }
        loraBlock.insertAdjacentHTML('beforebegin', freshHtml);
      });
  }

  /* 自带的行 + 用户额外选的行，合成一份 node.loras。自带的只保留「被调过」的
     （强度 != 模板原值），没动过的按模板原值跑 —— 不给执行层塞无意义的行。 */
  function mergedLoras(node) {
    var rows = lorasOf(node);
    var items = builtinOf(node);
    var extra = rows.filter(function (row) { return !row.node; });
    items.forEach(function (item) {
      var touched = rows.filter(function (row) { return row.node === item.node; })[0];
      if (touched && Math.abs(touched.strength - item.strength) > 0.001) {
        extra.unshift({ name: item.name, strength: touched.strength, node: item.node });
      }
    });
    return extra;
  }

  /* 清单跟随渠道：节点钉了渠道就问那条渠道的机器（远程渠道有自己的 LoRA 库），
     没钉就跟随全局默认。以前不带渠道、后端回落本机地址，远程用户选择器恒空。 */
  function channelOf(node) {
    return String((node && node.channelId) || '').trim();
  }

  function loadOptions(node) {
    var channel = channelOf(node);
    if (options && optionsChannel === channel) return Promise.resolve(options);
    if (loading && optionsChannel === channel) return loading;
    optionsChannel = channel;
    var url = '/api/lora/options' + (channel ? '?channel=' + encodeURIComponent(channel) : '');
    loading = fetch(url).then(function (res) { return res.json(); })
      .then(function (data) {
        if (optionsChannel !== channel) return options;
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
      var remote = options.comfy && options.comfy.remote;
      return '<div class="h3-lora-note">' + (remote
        ? '当前渠道的机器上一个 LoRA 都没有（或连不上）：确认远程 ComfyUI 在线且 models/loras 里有文件'
        : '本机一个 LoRA 都没有：到「设置 → ComfyUI」配 LoRA 目录') + '</div>';
    }
    return '';
  }

  /* 「模板自带」段：模板作者预置的权重，名字 + 当前强度。强度可改 —— 改动写成
     带 node 的行进 node.loras（不占额外路数），执行时直接改那个节点的 strength。
     没改过的（== 模板原值）不进提交数据，面板上原样显示默认值。 */
  function builtinHtml(node) {
    var items = builtinOf(node);
    if (!items.length) return '';
    var rows = lorasOf(node);
    var inner = items.map(function (item) {
      var touched = rows.filter(function (row) { return row.node === item.node; })[0];
      var value = touched ? touched.strength : item.strength;
      var short = item.name.replace(/[\\/]/g, '\u203a');
      return '<div class="h3-lora-row h3-lora-builtin" data-builtin-row="' + esc(item.node) + '">' +
        '<span class="h3-lora-name" title="' + esc(item.name) + '">' + esc(short) + '</span>' +
        '<input class="h3-lora-num" data-builtin-strength="' + esc(item.node) +
        '" type="number" min="0" max="2" step="0.05" value="' + value +
        '" title="模板自带 · 强度 0–2；调低它，你自己的 LoRA 才显出来">' +
        '<span class="h3-lora-tag">自带</span>' +
        '</div>';
    }).join('');
    return '<div class="h3-pop-sec" data-builtin-block>' +
      '<label>模板自带 LoRA</label>' + inner +
      '<div class="h3-lora-note">模板作者预置的权重，先于你追加的生效；' +
      '嫌它抢风格就把强度调低</div>' +
      '</div>';
  }

  /* 「现在跑的是哪套权重」。换模型 = 换一套权重，旧 LoRA 不属于新模板：留着它会 */
  function html(node) {
    loadOptions(node);
    var rows = lorasOf(node);
    return builtinHtml(node) +
      '<div class="h3-pop-sec" data-lora-block>' +
      '<label>额外 LoRA' + (rows.length ? '（' + rows.length + '/' + MAX_LORAS + '）' : '') + '</label>' +
      '<div data-lora-rows>' + rowsHtml(node) + '</div>' +
      '<button type="button" class="h3-lora-add" data-lora-add' +
      (rows.length >= MAX_LORAS ? ' hidden' : '') + '>＋ 添加 LoRA</button>' +
      (node && String(node.type) === 'longform'
        ? '<div class="h3-lora-note">作用于整条长视频的全部分段（含重烧段）；改完重烧才生效</div>'
        : '') +
      (node && String(node.type) !== 'longform' &&
       ['image', 'minimax', 'video', 'custom'].indexOf(String(node.type)) < 0
        ? '<div class="h3-lora-note">该节点会保存 LoRA 并随提交/导出带上；'
          + '模板没有扩散权重或节点不参与生成时不生效</div>'
        : '') +
      notesHtml() +
      '</div>';
  }

  /* 把界面上的选择写回节点。空行（没选名字）直接跳过，不产出半条记录。
     模板自带的强度改动也在这份 node.loras 里（带 node 字段的行），
     与额外的一起提交 —— 执行顺序：先调自带强度，再追加新的。 */
  function commit(host, node) {
    if (!host || !node) return;
    var picked = [];
    Array.prototype.forEach.call(host.querySelectorAll('[data-lora-row]'), function (row) {
      var select = row.querySelector('[data-lora-name]');
      if (!select || !select.value) return;
      var strength = Number(row.querySelector('[data-lora-strength]').value);
      picked.push({ name: select.value, strength: Number.isFinite(strength) ? strength : 0.8 });
    });
    Array.prototype.forEach.call(host.querySelectorAll('[data-builtin-strength]'), function (input) {
      var nodeNo = String(input.getAttribute('data-builtin-strength') || '');
      var item = builtinOf(node).filter(function (x) { return x.node === nodeNo; })[0];
      if (!item) return;
      var strength = Number(input.value);
      /* 没改过的按模板原值跑，不塞无意义的行 */
      if (!Number.isFinite(strength) || Math.abs(strength - item.strength) <= 0.001) return;
      picked.unshift({ name: item.name, strength: strength, node: nodeNo });
    });
    node.loras = picked.slice(0, MAX_LORAS);
    /* 旧字段让位：后端以 loras 为准，但留在节点上会让「切回只挂一个」的旧画布读到过期名字 */
    delete node.loraName;
    delete node.loraStrength;
    var h3 = canvasApi();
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
      if (!ev.target || !ev.target.hasAttribute) return;
      if (ev.target.hasAttribute('data-lora-strength') ||
          ev.target.hasAttribute('data-builtin-strength')) {
        commit(host, host.__loraNode);
      }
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
    if (options && optionsChannel === channelOf(host.__loraNode)) {
      Array.prototype.forEach.call(host.querySelectorAll('[data-lora-name]'), function (sel) {
        var picked = sel.value;
        sel.innerHTML = optionHtml(picked);
      });
      var note = host.querySelector('[data-lora-note]');
      if (note && options.total) note.remove();
      return;
    }
    loadOptions(host.__loraNode).then(function () {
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
    var h3 = canvasApi();
    if (!h3 || !h3.state) return null;
    var id = h3.state.panelId;
    return id && h3.nodeById ? h3.nodeById(id) : null;
  }

  function keyOf(node) {
    var rows = lorasOf(node).map(function (row) { return row.name + ':' + row.strength; });
    return String(node && node.id) + '|' + rows.join(',') + '|' + (options ? options.total : -1) +
      '|' + (loadFailed ? 'err' : '') + '|' + builtinOf(node).length;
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
    var oldBuiltin = el.querySelector('[data-builtin-block]');
    if (oldBuiltin) oldBuiltin.remove();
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
    loadOptions(node);
    injectPopover(node);
  }

  function schedule() {
    if (!canvasApi()) return;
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
