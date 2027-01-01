/* 多图节点角标收口（2026-12-23 取消叠片层）
 *
 * 背景：2026-11-21 曾按用户要求给多图节点在卡片背后铺两层压暗缩略图（「叠片」），
 * 2026-12-23 用户口径「取消节点的默认模糊处理」——那两层从卡边露出来像一圈模糊的影，
 * 取消铺层，节点默认只显示卡片本身这一张。
 *
 * 现在只剩一件事：角标前那枚叠片图标由 CSS 给；基线图片角标文字自带「›」
 * （h3-canvas.js:2075），而 .h3-ver-badge::after 又补一个「›」（h3-canvas.css:711）——
 * 这里把文字里多出来的那个摘掉，只留 CSS 那一个。
 *
 * 约束（AGENTS.md R3）：基线 h3-canvas.js / h3-canvas.css 一行不改。
 */
(() => {
  'use strict';

  const h3 = () => window.__h3 || null;

  function sweep() {
    if (!h3()) return;
    const layer = document.getElementById('nodeLayer');
    if (!layer || !layer.querySelectorAll) return;
    layer.querySelectorAll('.h3-ver-badge').forEach(badge => {
      if (/\s*›\s*$/.test(badge.textContent)) {
        badge.textContent = badge.textContent.replace(/\s*›\s*$/, '');
      }
    });
  }

  let queued = false;
  let running = false;
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (running) return;
      running = true;
      try { sweep(); } catch (e) { /* 画布没就绪时静默，下一次 DOM 变动再来 */ }
      running = false;
    });
  }

  function boot() {
    if (!document.getElementById('nodeLayer')) return;
    /* 基线 renderNodes 重建节点后文字里又带回「›」，只关心节点重绘 */
    const obs = new MutationObserver(muts => {
      for (const m of muts) {
        if (m.type === 'attributes' || [...m.addedNodes, ...m.removedNodes].some(el =>
          el.nodeType === 1 && el.matches('.h3-node, .h3-card, .h3-ver-badge'))) {
          schedule();
          return;
        }
      }
    });
    obs.observe(document.getElementById('nodeLayer'), {
      childList: true, subtree: true, attributes: true, attributeFilter: ['data-full']
    });
    schedule();
    setTimeout(schedule, 300);
  }

  /* 测试钩子（headless 起不来，靠 node + DOM stub 跑真脚本断言行为） */
  window.__nstack = { sweep };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
