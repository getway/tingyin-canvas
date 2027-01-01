/* 统一 ComfyUI 端点列表：本地 / 远端 / 仙宫云一处看。
   本质都是 ComfyUI 端点——状态、设默认、启停、删除、新标签页打开真实页面。
   仙宫云抢到卡自动注册进这里，销毁自动注销；抢卡管理在同页 #cloud-gpu 区。 */
(function () {
  'use strict';
  var mount = document.getElementById('comfyEndpoints');
  if (!mount) return;
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function gb(n) { return n ? (n / 1073741824).toFixed(1) + 'GB' : '—'; }
  async function api(path, method, body) {
    var r = await fetch(path, {
      method: method || 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(d.detail || ('HTTP ' + r.status));
    return d;
  }
  function toast(msg, bad) {
    var t = document.getElementById('toast');
    if (!t) { console.log(msg); return; }
    t.textContent = msg; t.hidden = false;
    t.style.background = bad ? '#7a2b25' : '';
    setTimeout(function () { t.hidden = true; }, 3200);
  }
  var lastData = null;
  var activeFilter = 'all';

  function notifyChanged() {
    try { window.dispatchEvent(new CustomEvent('tingyin:comfy-changed', { detail: { source: 'endpoints' } })); } catch (e) {}
  }

  function openCloudTab() {
    if (window.parent && window.parent !== window && window.parent.__settingsModal && window.parent.__settingsModal.open) {
      window.parent.__settingsModal.open('xiangongyun');
      return;
    }
    var sec = document.getElementById('cloud-gpu');
    if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else location.href = '/settings?tab=xiangongyun'; /* 旧入口别名→合并区锚点 */
  }
  function openLightccTab() {
    if (window.parent && window.parent !== window && window.parent.__settingsModal && window.parent.__settingsModal.open) {
      window.parent.__settingsModal.open('lightcc');
      return;
    }
    location.href = '/settings?tab=lightcc';
  }

  async function load(probe) {
    if (!lastData) mount.innerHTML = '<div class="ce-empty">读取端点中…</div>';
    else {
      var pb = mount.querySelector('[data-ce="probe"]');
      if (pb) { pb.disabled = true; pb.textContent = '刷新中…'; }
    }
    try {
      var d = await api('/api/comfy-endpoints' + (probe ? '?probe=1' : ''));
      lastData = d;
      render(d);
      try { window.dispatchEvent(new CustomEvent('tingyin:comfy-endpoints-loaded', { detail: d })); } catch (e) {}
    } catch (e) {
      mount.innerHTML = '<div class="ce-empty">端点列表读取失败：' + esc(e.message) + '</div>';
    }
  }
  function render(d) {
    var allRows = d.endpoints || [];
    var counts = d.counts || {};
    var rows = activeFilter === 'all' ? allRows : allRows.filter(function (r) { return r.source === activeFilter; });
    var tabs = [
      ['all', '全部', allRows.length],
      ['local', '本地 ComfyUI', counts.local || 0],
      ['remote', '远端 · 自建云', counts.remote || 0],
      ['xiangongyun', '仙宫云', counts.xiangongyun || 0],
      ['lightcc', 'LightCC', counts.lightcc || 0]
    ];
    var html = '<div class="ce-head"><strong>本地与云端 ComfyUI 端点</strong>' +
      '<span class="ce-count">' +
      (d.default_auto ? '当前调度：自动（优先最闲在线机器）' : '当前调度：已指定全局默认端点') + '</span>' +
      '<span class="spacer"></span>' +
      '<button class="btn mini primary" type="button" data-ce="add-cloud">＋ 添加云端 / 远端</button>' +
      '<button class="btn mini ghost" type="button" data-ce="cloud">仙宫云抢卡</button>' +
      '<button class="btn mini ghost" type="button" data-ce="lightcc">LightCC 抢卡</button>' +
      '<button class="btn mini ghost" type="button" data-ce="probe">刷新状态</button></div>' +
      '<div class="ce-filters" role="tablist" aria-label="按来源筛选端点">' +
      tabs.map(function (t) {
        return '<button type="button" class="ce-tab' + (activeFilter === t[0] ? ' on' : '') +
          '" data-ce-filter="' + t[0] + '">' + t[1] + '<em>' + t[2] + '</em></button>';
      }).join('') + '</div>';
    if (!rows.length) {
      var emptyHint = activeFilter === 'xiangongyun'
        ? '当前暂无运行中的仙宫云实例，点右上「仙宫云抢卡」租卡后会自动出现在这里。'
        : activeFilter === 'lightcc'
          ? '当前暂无运行中的 LightCC 实例，点右上「LightCC 抢卡」租卡后会自动出现在这里。'
          : activeFilter === 'remote'
          ? '还没有添加远端或云端镜像 ComfyUI，点右上「＋ 添加云端 / 远端」粘贴地址即可连通。'
          : '还没有端点，点右上「＋ 添加云端 / 远端」添加本地或云端 ComfyUI。';
      html += '<div class="ce-empty">' + emptyHint + '</div>';
    }
    html += rows.map(function (r) {
      var st = r.status;
      var dotCls = !r.enabled ? '' : (st && st.online ? ' on' : (st ? ' off' : ''));
      var vramHtml = '';
      if (st && st.online && st.vram_total) {
        var usedPct = Math.max(0, Math.min(100, Math.round((st.vram_total - (st.vram_free || 0)) / st.vram_total * 100)));
        vramHtml = '<span class="ce-vram-bar"><span class="ce-vram-track"><i style="width:' + usedPct + '%"' +
          (usedPct >= 85 ? ' class="warn"' : '') + '></i></span>空闲 ' + gb(st.vram_free) + '/' + gb(st.vram_total) + '</span>';
      }
      var status = !r.enabled ? '<span class="ce-off">已停用 · 不参与派单</span>'
        : !st ? '<span class="ce-unknown">未探测</span>'
        : st.online ? '<span class="ce-on">在线</span>' +
            (st.gpu ? '<span>' + esc(st.gpu) + '</span>' : '') +
            vramHtml +
            '<span>队列 ' + ((st.queue || {}).running || 0) + ' 运行 / ' + ((st.queue || {}).pending || 0) + ' 排队</span>' +
            (st.version ? '<span>v' + esc(st.version) + '</span>' : '')
        : '<span class="ce-off">离线</span><span>' + esc(st.error || '无法连接') + '</span>';
      return '<div class="ce-row' + (r.is_default ? ' ce-default' : '') + (!r.enabled ? ' ce-disabled' : '') + '">' +
        '<span class="ce-dot' + dotCls + '" aria-hidden="true"></span>' +
        '<span class="ce-badge ce-' + esc(r.source) + '">' + esc(r.source_label) + '</span>' +
        '<div class="ce-main"><div class="ce-label">' + esc(r.label) +
        (r.is_default ? ' <span class="ce-def">全局默认</span>' : '') + '</div>' +
        '<div class="ce-url">' + esc(r.url) +
        (r.channels && r.channels.length ? ' · 渠道：' + esc(r.channels.join('、')) : '') +
        (r.has_token ? ' · ' + esc(r.auth_type === 'basic' ? 'Basic 鉴权' : '令牌鉴权') : '') +
        '</div><div class="ce-status">' + status + '</div></div>' +
        '<div class="ce-actions">' +
        '<a class="btn mini" data-ce="open" data-key="' + esc(r.key) + '" href="' +
          esc(r.embed_url) + '" target="_blank" rel="noopener" title="在新标签页打开 ComfyUI（同源鉴权代理）">新标签页打开</a>' +
        (r.is_default
          ? '<button class="btn mini ghost" type="button" data-ce="auto" title="取消固定默认，自动挑选空闲在线端点">切回自动</button>'
          : '<button class="btn mini ghost" type="button" data-ce="default" data-key="' + esc(r.key) + '">设为默认</button>') +
        (r.enabled && st && st.online
          ? '<button class="btn mini ghost" type="button" data-ce="free" data-key="' + esc(r.key) + '">释放显存</button>'
          : '') +
        '<button class="btn mini ghost" type="button" data-ce="toggle" data-key="' + esc(r.key) +
        '" data-on="' + (r.enabled ? '0' : '1') + '">' + (r.enabled ? '停用' : '启用') + '</button>' +
        (r.source === 'xiangongyun' || r.source === 'lightcc'
          ? '<button class="btn mini ghost" type="button" data-ce="' +
            (r.source === 'lightcc' ? 'lightcc' : 'cloud') + '">抢卡管理</button>'
          : '<button class="btn mini ghost" type="button" data-ce="delete" data-key="' + esc(r.key) + '">删除</button>') +
        '</div></div>';
    }).join('');
    mount.innerHTML = html;
    mount.querySelectorAll('[data-ce-filter]').forEach(function (b) {
      b.onclick = function () { activeFilter = b.dataset.ceFilter || 'all'; render(d); };
    });
    mount.querySelector('[data-ce="probe"]').onclick = function () { load(true); };
    var addBtn = mount.querySelector('[data-ce="add-cloud"]');
    if (addBtn) {
      addBtn.onclick = function () {
        if (window.__comfySimple && typeof window.__comfySimple.openNew === 'function') {
          window.__comfySimple.openNew(activeFilter === 'local' ? 'local' : 'cloud');
        } else {
          var newBtn = document.querySelector('#csPool [data-act="new"]');
          if (newBtn) { newBtn.click(); newBtn.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        }
      };
    }
    mount.querySelectorAll('[data-ce="cloud"]').forEach(function (b) {
      b.onclick = openCloudTab;
    });
    mount.querySelectorAll('[data-ce="lightcc"]').forEach(function (b) {
      b.onclick = openLightccTab;
    });
    mount.querySelectorAll('[data-ce="default"]').forEach(function (b) {
      b.onclick = async function () {
        try {
          await api('/api/comfy-endpoints/' + encodeURIComponent(b.dataset.key) + '/default', 'POST', {});
          toast('已设为全局默认端点'); await load(true); notifyChanged();
        } catch (e) { toast(e.message, true); }
      };
    });
    mount.querySelectorAll('[data-ce="auto"]').forEach(function (b) {
      b.onclick = async function () {
        try {
          await api('/api/exec-channels/default/reset', 'POST', {});
          toast('已切回自动调度（优先挑空闲在线机器）'); await load(true); notifyChanged();
        } catch (e) { toast(e.message, true); }
      };
    });
    mount.querySelectorAll('[data-ce="free"]').forEach(function (b) {
      b.onclick = async function () {
        var prev = b.textContent;
        b.disabled = true; b.textContent = '释放中…';
        try {
          var out = await api('/api/comfy/free', 'POST', { node: b.dataset.key, mode: 'unload' });
          toast(out.skipped ? (out.reason || '队列忙，已跳过') : (out.ok ? '已提交显存释放' : (out.reason || '释放失败')), !out.ok && !out.skipped);
          setTimeout(function () { load(true); }, 900);
        } catch (e) { toast('释放失败：' + e.message, true); }
        b.disabled = false; b.textContent = prev;
      };
    });
    mount.querySelectorAll('[data-ce="toggle"]').forEach(function (b) {
      b.onclick = async function () {
        try {
          await api('/api/exec-channels/nodes/' + encodeURIComponent(b.dataset.key) + '/enabled',
            'POST', { enabled: b.dataset.on === '1' });
          toast(b.dataset.on === '1' ? '已启用该端点' : '已停用该端点');
          await load(true); notifyChanged();
        } catch (e) { toast(e.message, true); }
      };
    });
    mount.querySelectorAll('[data-ce="delete"]').forEach(function (b) {
      b.onclick = async function () {
        var yes = window.siteConfirm
          ? await window.siteConfirm({ title: '删除端点', danger: true, message: '删除这个 ComfyUI 端点？渠道引用与令牌会一并清理。' })
          : confirm('删除这个端点？渠道引用与令牌会一并清理。');
        if (!yes) return;
        try {
          await api('/api/exec-channels/nodes/' + encodeURIComponent(b.dataset.key), 'DELETE');
          toast('端点已删除'); await load(true); notifyChanged();
        } catch (e) { toast(e.message, true); }
      };
    });
  }
  window.addEventListener('tingyin:comfy-changed', function (ev) {
    if (ev && ev.detail && ev.detail.source === 'endpoints') return;
    load(true);
  });
  window.__comfyEndpoints = { reload: function () { return load(true); } };
  load(true);
})();
