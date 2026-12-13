/* -*- coding: utf-8 -*- */
/* 「本地 LoRA」区块：配扫哪些目录、配完立刻能扫出多少个可用。
 *
 * 为什么放在模型接入页：LoRA 是「本地权重」的一部分，跟连接 / 模型 / 协议同属
 * 「这台机器能跑什么」。放进设置弹窗就得在弹窗里再写一套表单（AGENTS R20 明令禁止），
 * 而设置里的「模型接入」本来就 iframe 载入本页。
 *
 * 一条硬事实写在界面上，不藏：ComfyUI 只认它自己 models/loras 与
 * extra_model_paths.yaml 挂载的目录。配了目录但 ComfyUI 没挂，文件会列出来但选不了
 * —— 藏起来只会让人以为「明明有这个文件却说没有」。
 *
 * 2026-12-12 布局重排：默认只留一行（扫到多少 / 几个目录），点「配置目录」才摊开
 * 编辑区——路径动辄七八十字，摊开时会把上面的执行端列表挤出首屏。
 */
(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };

  function esc(text) { return window.TingyinDOM.esc(text); }

  function toast(msg, isErr) {
    var el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    el.classList.toggle('err', !!isErr);
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.hidden = true; }, isErr ? 5000 : 2400);
  }

  async function api(url, opt) { return window.TingyinAPI.get(url, opt); }

  var state = { dirs: [], defaultDirs: [], source: 'default', stats: null, busy: false, open: false };

  function dirRow(path, index) {
    /* placeholder 不写具体盘符示例：那既是「数据写进代码」（§6.1 门禁会红），
       也会让用户以为必须放这个位置。 */
    return '<div class="mp-lora-dir" data-dir-row>' +
      '<input class="mp-lora-input" data-dir-input="' + index + '" value="' + esc(path) + '"' +
      ' placeholder="ComfyUI 里 models/loras 这一级的完整路径" spellcheck="false">' +
      '<button class="btn ghost mp-lora-del" type="button" data-dir-del="' + index + '"' +
      ' title="从列表移除（不删磁盘上的文件）">移除</button>' +
      '</div>';
  }

  function statsHtml() {
    if (!state.stats) return '<span class="mp-list-hint">正在扫描…</span>';
    var s = state.stats;
    var parts = [];
    parts.push('扫到 <b>' + s.total + '</b> 个');
    if (s.loadable < s.total) {
      parts.push('其中 <b>' + s.loadable + '</b> 个 ComfyUI 已加载');
      parts.push('<span class="mp-tag warn">' + (s.total - s.loadable) + ' 个未挂载</span>');
    }
    parts.push(s.comfy && s.comfy.online
      ? '<span class="mp-tag ok">ComfyUI 在线</span>'
      : '<span class="mp-tag bad">ComfyUI 未连上</span>');
    if (s.source === 'default') parts.push('<span class="mp-tag info">跟随 ComfyUI 默认</span>');
    return parts.join(' ');
  }

  /* 收起态只给一行：几个目录、各自的尾段（完整路径在 title 里）。 */
  function tailOf(path) {
    var parts = String(path || '').split(/[\\/]+/).filter(Boolean);
    return parts.length <= 4 ? parts.join('\\') : '…\\' + parts.slice(-4).join('\\');
  }

  function summaryHtml() {
    if (!state.dirs.length) {
      return '<p class="mp-lora-sum">没有自定义目录：跟随本机 ComfyUI 的 models/loras。</p>';
    }
    var items = state.dirs.map(function (path) {
      return '<code title="' + esc(path) + '">' + esc(tailOf(path)) + '</code>';
    }).join(' ');
    return '<p class="mp-lora-sum">' + state.dirs.length + ' 个自定义目录：' + items + '</p>';
  }

  function bodyHtml() {
    var rows = state.dirs.length
      ? state.dirs.map(function (path, index) { return dirRow(path, index); }).join('')
      : '<div class="mp-empty">没有配目录：跟随本机 ComfyUI 的 models/loras。' +
        '权重放在其它盘（外接硬盘 / 另一块 SSD）时在这里加一行。</div>';
    return '<div class="mp-lora-body">' + rows +
      '<div class="mp-lora-acts">' +
      '<button class="btn ghost" type="button" data-lora-add>＋ 添加目录</button>' +
      '<button class="btn ghost" type="button" data-lora-default title="清空自定义目录，回到本机 ComfyUI 默认">跟随默认</button>' +
      '<button class="btn primary" type="button" data-lora-save>保存并重新扫描</button>' +
      '</div>' +
      '<p class="mp-foot" style="margin-top:10px">ComfyUI 只认它自己 models/loras 与 ' +
      '<code>extra_model_paths.yaml</code> 挂载的目录：这里配的目录用于「更快挑到」，' +
      '没有挂到 ComfyUI 的权重会标成未加载、选不了。要挂上：在 extra_model_paths.yaml 里给' +
      '该目录加一行 <code>loras: &lt;相对路径&gt;</code>，重启 ComfyUI 生效。</p>' +
      '</div>';
  }

  function render() {
    var box = $('#mpLora');
    if (!box) return;
    box.innerHTML =
      '<div class="mp-list-head"><b>本地 LoRA</b><span class="mp-list-hint" id="mpLoraStats">' +
      statsHtml() + '</span>' +
      '<button class="btn ghost mp-lora-toggle" type="button" data-lora-toggle aria-expanded="' +
      (state.open ? 'true' : 'false') + '">' + (state.open ? '收起' : '配置目录') + '</button></div>' +
      (state.open ? bodyHtml() : summaryHtml());
    paintStats();
  }

  function paintStats() {
    var el = $('#mpLoraStats');
    if (el) el.innerHTML = statsHtml();
  }

  function readDirs() {
    var out = [];
    document.querySelectorAll('[data-dir-input]').forEach(function (input) {
      var value = String(input.value || '').trim();
      if (value) out.push(value);
    });
    return out;
  }

  async function refreshStats(fresh) {
    try {
      var data = await api('/api/lora/options' + (fresh ? '?fresh=1' : ''));
      state.stats = { total: data.total || 0, loadable: data.loadable || 0,
                      comfy: data.comfy || {}, source: data.source || state.source };
    } catch (e) {
      state.stats = { total: 0, loadable: 0, comfy: { online: false }, error: e.message };
    }
    paintStats();
  }

  async function load() {
    if (state.busy || !$('#mpLora')) return;
    state.busy = true;
    try {
      var data = await api('/api/lora/dirs');
      state.dirs = data.dirs || [];
      state.defaultDirs = data.default || [];
      state.source = data.source || 'default';
    } catch (e) {
      state.dirs = [];
      state.defaultDirs = [];
    } finally {
      state.busy = false;
    }
    render();
    refreshStats();
  }

  async function save(dirs) {
    var data = await api('/api/lora/dirs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dirs: dirs })
    });
    state.dirs = data.dirs || [];
    state.defaultDirs = data.default || [];
    state.source = data.source || 'default';
    render();
    await refreshStats(true);
    toast(state.stats && (state.stats.total - state.stats.loadable) > 0
      ? '已保存：' + (state.stats.total - state.stats.loadable) + ' 个权重 ComfyUI 还没挂载，见下方说明'
      : '已保存：' + ((state.stats && state.stats.total) || 0) + ' 个 LoRA 可选');
  }

  function bind() {
    var box = $('#mpLora');
    if (!box || box.dataset.bound) return;
    box.dataset.bound = '1';
    box.addEventListener('click', async function (ev) {
      var toggle = ev.target.closest('[data-lora-toggle]');
      if (toggle) {
        /* 收起前把输入框里的改动收回来：否则没保存的编辑会被重画悄悄丢掉 */
        if (state.open) state.dirs = readDirs();
        state.open = !state.open;
        render();
        return;
      }
      var add = ev.target.closest('[data-lora-add]');
      if (add) {
        state.dirs = readDirs();
        state.dirs.push('');
        render();
        var inputs = document.querySelectorAll('[data-dir-input]');
        var last = inputs[inputs.length - 1];
        if (last) last.focus();
        return;
      }
      var reset = ev.target.closest('[data-lora-default]');
      if (reset) {
        try { await save([]); } catch (e) { toast(e.message, true); }
        return;
      }
      var del = ev.target.closest('[data-dir-del]');
      if (del) {
        var index = Number(del.getAttribute('data-dir-del'));
        var keep = readDirs();
        /* 空行不占位：先按界面上的值重取一次，再按序号删 */
        keep.splice(index, 1);
        state.dirs = keep;
        render();
        return;
      }
      var saveBtn = ev.target.closest('[data-lora-save]');
      if (saveBtn) {
        saveBtn.disabled = true;
        try {
          await save(readDirs());
        } catch (e) {
          toast(e.message, true);
        } finally {
          saveBtn.disabled = false;
        }
      }
    });
  }

  function boot() {
    if (!$('#mpLora')) return;
    bind();
    load();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
