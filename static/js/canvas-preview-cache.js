/* 旧浏览器可能缓存过失败的预览。只修复实际加载失败的同源图片和视频封面，
 * 不枚举卡片的高清候选地址，避免冷启动时和首屏资源争抢连接。 */
(function () {
  'use strict';
  var EPOCH = '2026-12-21a';
  var KEY = 'h3.previewHealEpoch';
  try { if (localStorage.getItem(KEY) === EPOCH) return; } catch (e) { /* 无存储 */ }

  var seen = new Set(), pending = [];
  var active = 0, done = false, observer;

  function retry(url) {
    if (!url || done || seen.size >= 800) return;
    var u;
    try { u = new URL(url, location.href); } catch (e) { return; }
    if (u.origin !== location.origin || u.pathname !== '/api/media-preview' || seen.has(u.href)) return;
    seen.add(u.href);
    pending.push(u.href);
    drain();
  }

  function drain() {
    while (active < 2 && pending.length) refresh(pending.shift());
  }

  async function refresh(url) {
    active++;
    try {
      var response = await fetch(url, { cache: 'reload', credentials: 'same-origin' });
      if (!response.ok) return;
      if (response.body) {
        var reader = response.body.getReader();
        while (!(await reader.read()).done) { /* 等缓存填充完，不保留副本 */ }
      }
      // 回源期间卡片可能换版、换档或被移除，只刷新仍引用该地址的失败元素。
      document.querySelectorAll('img[src],video[poster]').forEach(function (el) {
        if (el.tagName === 'IMG' && el.src === url && el.complete && !el.naturalWidth) el.src = url;
        if (el.tagName === 'VIDEO' && el.poster === url) el.poster = url;
      });
    } catch (e) { /* 保持原错误状态，同一地址不循环重试 */ }
    finally { active--; drain(); }
  }

  function onError(event) {
    var el = event.target;
    if (el && el.tagName === 'IMG') retry(el.currentSrc || el.src);
  }

  function finish() {
    if (done) return;
    done = true;
    document.removeEventListener('error', onError, true);
    if (observer) observer.disconnect();
    try { localStorage.setItem(KEY, EPOCH); } catch (e) { /* 无存储 */ }
  }

  document.addEventListener('error', onError, true);
  // video.poster 的 HTTP 错误不会触发 video.error，补查实际发生过的资源请求。
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      observer = new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (entry) {
          if (entry.responseStatus >= 400 && entry.initiatorType !== 'fetch') retry(entry.name);
        });
      });
      observer.observe({ type: 'resource', buffered: true });
    } catch (e) { /* 老浏览器只依赖图片错误事件 */ }
  }
  setTimeout(finish, 12000);
  window.__previewHeal = {
    epoch: EPOCH, count: function () { return seen.size; },
    done: function () { return done; }, finish: finish
  };
})();
