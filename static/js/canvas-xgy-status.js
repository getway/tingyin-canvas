/* canvas-xgy-status.js —— 云端 GPU 状态片：画布顶栏中列一颗 chip
 *
 * 背景：抢卡 / 部署 / 计费都在设置 → 云端 GPU 里管，但用户人在画布上干活，
 * 机器还剩多久销毁、抢到没有，不该非得打开设置才知道。这里只报状态，
 * 点 chip 直达设置云端 GPU 一栏，管理动作仍只有那一份实现（AGENTS R20）。
 *
 * 落点：顶栏中列「排版模板 / 适配视图 / 执行源」旁边（.h3-top-center，
 * 排在「更多」菜单之前，与 canvas-exec-source.js 同一挂法）。
 * 只在 job 为 grabbing / deploying / running 时出现；无 job 不占顶栏。
 * 轮询 30 秒，页面隐藏时停、回来立刻刷一次；接口失败静默（保留上一帧，
 * 不弹提示、不刷屏）——后端没配云端 GPU 时这颗 chip 永远不出现。
 * 不改基线 h3-canvas.js / h3-canvas.css（R3）：样式由本脚本注入，
 * 只用 --h3-* 变量，深浅主题都能看清。 */
(function () {
  'use strict';
  if (window.__xgyStatus) return;

  var PHASE_LABEL = { grabbing: '抢卡中', deploying: '部署中', running: '运行中' };
  /* 实例电源态：后端把平台 status 同步进 job.instance_status（与云端 GPU 页同一口径）。
     没有该字段（旧任务 / LightCC）→ 空串，按 phase 老逻辑显示。 */
  var INST_OFF_RE = /^(shutdown|stop|off|backing|hold|freez)/;
  var INST_BOOT_RE = /^(boot|start|deploy|pending|creating|restart)/;
  var INST_LABEL = {
    shutdown: '已关机', stopped: '已关机', stop: '已关机', off: '已关机',
    shutdown_backing_up: '正在备份数据', backing_up: '正在备份数据',
    shutting_down: '正在关机', freezing: '正在冻结', freeze: '已冻结',
    saving_image: '正在储存镜像', replacing_image: '正在更换镜像',
    booting: '开机中', starting: '开机中', deploying: '部署中'
  };
  var ACTIVE = ['grabbing', 'deploying', 'running'];
  var POLL_MS = 30000;   // 有云端 job 时的校准间隔；无 job 空闲翻倍
  var chip = null, timer = 0, job = null, source = 'xiangongyun', fetchedAt = 0, loading = false;

  function fmtDur(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    if (sec < 60) return sec + '秒';
    var m = Math.floor(sec / 60);
    if (m < 60) return m + '分';
    var h = Math.floor(m / 60);
    m = m % 60;
    if (h < 24) return h + '小时' + (m ? m + '分' : '');
    return Math.floor(h / 24) + '天' + (h % 24) + '小时';
  }
  function destroyIn() {
    if (!job) return null;
    if (job.destroy_in_seconds != null) {
      return Number(job.destroy_in_seconds) - Math.max(0, (Date.now() - fetchedAt) / 1000);
    }
    if (job.destroy_at) {
      var at = new Date(job.destroy_at).getTime();
      if (isFinite(at)) return (at - Date.now()) / 1000;
    }
    return null;
  }
  function instStatusOf(j) { return String((j && j.instance_status) || '').toLowerCase().trim(); }
  function instPowerOf(j) {
    var st = instStatusOf(j);
    if (!st) return '';
    if (st.indexOf('backing') >= 0) return 'backing';
    if (INST_OFF_RE.test(st)) return 'off';
    if (INST_BOOT_RE.test(st)) return 'booting';
    if (/run|online|ready/.test(st)) return 'running';
    return '';
  }
  /* 运行中阶段按实例电源态对齐平台：已关机 / 正在备份数据 / 开机中 */
  function stateLabelOf() {
    var phase = String((job && job.phase) || '').toLowerCase();
    if (phase !== 'running') return PHASE_LABEL[phase] || phase;
    var p = instPowerOf(job), st = instStatusOf(job);
    if (p === 'backing') return '正在备份数据';
    if (p === 'off') return INST_LABEL[st] || '已关机';
    if (p === 'booting') return INST_LABEL[st] || '开机中';
    return PHASE_LABEL[phase] || phase;
  }
  function chipText() {
    if (!job) return '';
    var phase = stateLabelOf();
    var parts = [source === 'lightcc' ? 'LightCC' : '云端GPU'];
    /* gpu_model 可能是全称 id（NVIDIA GeForce RTX 4090 D），顶栏只留型号尾巴 */
    if (job.gpu_model) parts.push(String(job.gpu_model).replace(/^NVIDIA GeForce\s+/i, ''));
    parts.push(phase);
    var left = destroyIn();
    if (left != null) parts.push(left <= 0 ? '已到销毁时间' : '销毁 ' + fmtDur(left));
    else if (job.phase === 'grabbing' && job.attempts) parts.push('已尝试 ' + job.attempts + ' 次');
    return parts.join(' · ');
  }

  function injectCss() {
    if (document.querySelector('style[data-xgy-status-css]')) return;
    var style = document.createElement('style');
    style.setAttribute('data-xgy-status-css', '1');
    /* 顶栏默认纯图标（canvas-topbar-hub.css 藏 .h3-chip > span）：状态片的
       文案就是它的全部信息，按更高权重把宽度与文案放回来，与执行源 chip 同档。 */
    style.textContent = [
      '.h3-top .h3-chip.xgy-chip{width:auto;max-width:260px;padding:0 10px;gap:6px;',
      'justify-content:flex-start;border:1px solid color-mix(in srgb,var(--h3-accent,#5b8cff) 45%,transparent);',
      'color:var(--h3-accent,#5b8cff);background:color-mix(in srgb,var(--h3-accent,#5b8cff) 10%,transparent)}',
      '.h3-top .h3-chip.xgy-chip>.xgy-chip-txt{display:inline-block;max-width:228px;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap;vertical-align:middle;font-size:12px}',
      '.h3-chip.xgy-chip .xgy-dot{width:7px;height:7px;border-radius:50%;flex:none;',
      'background:var(--h3-accent,#5b8cff)}',
      '.h3-chip.xgy-chip.is-busy .xgy-dot{animation:xgy-pulse 1.2s ease-in-out infinite}',
      '.h3-chip.xgy-chip.is-off{opacity:.72}',
      '.h3-chip.xgy-chip.is-off .xgy-dot{background:var(--h3-text-dim,#8a93a6)}',
      '@keyframes xgy-pulse{0%,100%{opacity:1}50%{opacity:.25}}',
      '@media (prefers-reduced-motion:reduce){.h3-chip.xgy-chip.is-busy .xgy-dot{animation:none}}'
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }
  function ensureChip() {
    if (chip && chip.isConnected) return true;
    var center = document.querySelector('.h3-top-center');
    if (!center) return false;
    chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'xgyStatusBtn';
    chip.className = 'h3-chip xgy-chip';
    chip.innerHTML = '<span class="xgy-dot" aria-hidden="true"></span>'
      + '<span class="xgy-chip-txt"></span>';
    chip.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (source === 'lightcc') {
        try {
          if (window.__settingsModal && window.__settingsModal.open) {
            window.__settingsModal.open('lightcc');
            return;
          }
        } catch (e) { /* 设置弹窗没起来就走落地页深链 */ }
        window.location.href = '/settings?tab=lightcc';
        return;
      }
      try {
        if (window.__settingsModal && window.__settingsModal.open) {
          window.__settingsModal.open('xiangongyun');
          return;
        }
      } catch (e) { /* 设置弹窗没起来就走落地页深链 */ }
      window.location.href = '/settings?tab=xiangongyun';
    });
    var more = center.querySelector('.h3-more');
    if (more && more.parentNode === center) center.insertBefore(chip, more);
    else center.appendChild(chip);
    return true;
  }
  function paint() {
    var show = !!job && !!PHASE_LABEL[String(job.phase || '').toLowerCase()];
    if (!show) {
      if (chip) chip.remove();
      chip = null;
      return;
    }
    if (!ensureChip()) return;
    var text = chipText();
    var txt = chip.querySelector('.xgy-chip-txt');
    if (txt && txt.textContent !== text) txt.textContent = text;
    var label = stateLabelOf();
    chip.classList.toggle('is-busy', label !== '运行中' && label !== '已关机');
    chip.classList.toggle('is-off', label === '已关机');
    chip.title = '云端 GPU ' + text.replace(/^(?:云端GPU|LightCC) · /, '')
      + '（点击打开设置 → ' + (source === 'lightcc' ? 'LightCC' : '仙宫云') + '）';
    chip.setAttribute('aria-label', chip.title);
  }
  async function loadOne(path) {
    var res = await fetch(path, { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    return res.json().catch(function () { return null; });
  }
  async function load() {
    if (loading || document.hidden) return;
    loading = true;
    try {
      var pair = await Promise.all([
        loadOne('/api/xiangongyun/status'),
        loadOne('/api/lightcc/status')
      ]);
      var xgyJob = (pair[0] && pair[0].job) || null;
      var lccJob = (pair[1] && pair[1].job) || null;
      if (xgyJob && ACTIVE.indexOf(String(xgyJob.phase || '').toLowerCase()) >= 0) {
        job = xgyJob; source = 'xiangongyun';
      } else if (lccJob && ACTIVE.indexOf(String(lccJob.phase || '').toLowerCase()) >= 0) {
        job = lccJob; source = 'lightcc';
      } else {
        job = xgyJob || lccJob || null;
        source = lccJob && !xgyJob ? 'lightcc' : 'xiangongyun';
      }
      fetchedAt = Date.now();
      paint();
    } catch (e) {
      /* 网络抖动保留上一帧，下一轮再试 */
    } finally {
      loading = false;
    }
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async function () {
      await load();
      schedule();
    }, job ? POLL_MS : POLL_MS * 2);
  }
  function boot() {
    try {
      injectCss();
      load();
      schedule();
      /* 倒计时本地走秒，30 秒轮询只校准真值 */
      setInterval(function () { if (job && chip) paint(); }, 1000);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) { load(); schedule(); }
      });
    } catch (e) { /* 状态片挂不上也不许拖垮画布 */ }
  }

  window.__xgyStatus = { load: load, paint: paint, job: function () { return job; } };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
