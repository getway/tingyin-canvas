/* 主页 · 总览
 * ---------------------------------------------------------------------------
 * 进页面并发取六份数据（全部 allSettled），各段独立降级：任何一块挂了只留空态：
 *
 *   /api/canvases                 画布（继续创作 + 融合墙/网格里的「画布」）
 *   /api/inspirations?source=all  市集条目 + 总条数（首屏「1754 条灵感」就是它）
 *   /api/inspirations/facets      精选条数（只能问 facets，别拿来源计数凑）
 *   /api/inspirations/sources     来源清单（底部「灵感从哪来」+ 首屏来源数）
 *   /api/assets/stats             素材计数
 *   /api/edition                  版本 / 作者
 *
 * 首屏右侧那堵墙是**装饰**：aria-hidden、不接点击。真实的入口都在下面的
 * 继续创作与画布 × 灵感两段里 —— 墙只负责「一眼看见这里有什么」。
 */
(() => {
  'use strict';

  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
  ));

  const state = {
    canvases: [], market: [], sources: [], totalInsp: 0,
    filter: 'all',
    /* 融合墙的完整序列（画布/灵感交替）。渲染从中按列数取整行，不在这里截断。 */
    fuseAll: [],
  };

  /* ------------------------------- 小工具 ------------------------------- */

  function toast(msg, isErr) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 2200);
  }

  async function api(path, options) { return window.TingyinAPI.strict(path, options); }

  /* 本地素材走缩略图接口；远端封面本身已经是代理地址，只补宽度。
     两路分开是因为 /api/media-preview 只认本地文件（远端会 404 成破图）。 */
  function thumb(url, w = 520) {
    if (!url) return '';
    if (/^\/assets\//.test(url)) return `/api/media-preview?url=${encodeURIComponent(url)}&w=${w}`;
    return url;
  }

  function marketCover(item, w = 360) {
    if (!item || !item.has_image || !item.image_url) return '';
    if (item.remote) return `${item.image_url}${item.image_url.includes('?') ? '&' : '?'}w=${w}`;
    return thumb(item.image_url, w);
  }

  function ago(ms) {
    const t = Number(ms) || 0;
    if (!t) return '';
    const d = Date.now() - t;
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.round(d / 60e3) + ' 分钟前';
    if (d < 86400e3) return Math.round(d / 3600e3) + ' 小时前';
    if (d < 7 * 86400e3) return Math.round(d / 86400e3) + ' 天前';
    const dt = new Date(t);
    return `${dt.getMonth() + 1} 月 ${dt.getDate()} 日`;
  }

  const num = n => (Number(n) || 0).toLocaleString('zh-CN');

  const ICON_FRAME =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4">' +
    '<rect x="3" y="4" width="18" height="16" rx="2.4"/><path d="M3 16l5-4 4 3 3-2 6 4"/></svg>';
  const ICON_ARROW =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
    '<path d="M5 12h13M12 5l7 7-7 7"/></svg>';

  /* ------------------------------ 首屏画壁 ------------------------------ */

  /* 画壁三列，每列复制一份做无缝循环（CSS 位移 -50%）。
     内容严格「画布 / 灵感」交替：这堵墙本身就是两种内容融合的声明。
     列内不取模兜底——同一个模会让同一张图在一屏里出现两三次（第一版就是这样），
     所以按 pool 的实际大小降到每列 2~6 张，宁可墙矮一点也不要重样。 */
  const WALL_RATIOS = ['4 / 5', '1 / 1', '3 / 4', '4 / 5', '1 / 1', '5 / 6'];

  function buildWall(canvases, market) {
    const box = $('#heroWall');
    if (!box) return;

    /* 视频封面要服务端抽帧（首次几百毫秒起），排在图片封面后面：
       墙上先出图，慢的那几张在下面补位，不会让左上角空一片。 */
    const isVideo = c => /\.(mp4|webm|mov|mkv|avi)$/i.test(String(c.cover || ''));
    const canv = canvases.filter(c => c.cover)
      .sort((a, b) => (isVideo(a) ? 1 : 0) - (isVideo(b) ? 1 : 0))
      .map(c => ({ src: thumb(c.cover, 320), canvas: true }));
    const insp = market.map(m => ({ src: marketCover(m, 320), canvas: false })).filter(x => x.src);

    const pool = [];
    for (let i = 0; i < Math.max(canv.length, insp.length); i += 1) {
      if (insp[i]) pool.push(insp[i]);
      if (canv[i]) pool.push(canv[i]);
    }
    if (pool.length < 3) { box.hidden = true; return; }

    const perCol = Math.max(2, Math.min(5, Math.floor(pool.length / 3)));
    const cols = box.querySelectorAll('.wall-col');
    cols.forEach((col, ci) => {
      const track = col.querySelector('.wall-track');
      let html = '';
      for (let i = 0; i < perCol; i += 1) {
        const entry = pool[(ci * perCol + i) % pool.length];
        const ratio = WALL_RATIOS[(ci + i) % WALL_RATIOS.length];
        /* 不要 lazy：轨道靠 transform 循环，复制出去那一组永远在可视区外，
           浏览器不会为它触发加载——动画一转上来就是空格子（实测滚 7 秒仍有 18 张没请求）。
           30 个 img 只有 15 个不同 URL，浏览器去重，代价就是一屏缩略图。 */
        html += `<div class="wall-item${entry.canvas ? ' is-canvas' : ''}" style="aspect-ratio:${ratio}">` +
          `<img src="${esc(entry.src)}" alt="" decoding="async" ` +
          `onload="this.parentNode.classList.add('ready')" ` +
          `onerror="this.parentNode.classList.add('is-empty');this.remove()"></div>`;
      }
      // 复制一份：轨道位移到 -50% 时正好接回第一张，看不出接缝
      track.innerHTML = html + html;
    });
  }

  /* ---------------------------- 继续创作 ---------------------------- */

  function renderRecent(list) {
    const row = $('#recentRow');
    const sub = $('#recentSub');
    if (!row) return;
    /* 接口失败 ≠ 还没有画布（2026-12-18 QA）：失败显错误态 + 重试，
       不许把「读不到」画成「你什么都没有」。 */
    if (state.canvasesFailed) {
      if (sub) sub.textContent = '画布读取失败';
      row.innerHTML = `<div class="empty" style="grid-column:1/-1">
        <b>画布没读出来</b><small>服务暂时没响应，你的画布还在。点重试再读一次。</small>
        <button class="rv-new" id="recentRetry" type="button">重试</button></div>`;
      const retry = $('#recentRetry');
      if (retry) retry.onclick = async () => {
        retry.disabled = true;
        await loadCanvases();
        state.fuseAll = fuseItems(state.canvases, state.market);
        renderFuse();
      };
      return;
    }
    if (sub) sub.textContent = list.length ? `${list.length} 台最近打开` : '还没有画布';

    const cards = list.slice(0, 8).map(c => {
      const cover = thumb(c.cover, 560);
      const coverHtml = cover
        ? `<img src="${esc(cover)}" alt="" loading="lazy" data-cover>`
        : ICON_FRAME;
      const kindLabel = c.shots ? `${c.shots} 段` : (c.kind === 'h3' ? '分镜' : '画布');
      return `<a class="rv-card" href="/h3/${esc(c.id)}" title="${esc(c.title)}">
        <div class="rv-cover${cover ? '' : ' is-empty'}" data-cid="${esc(c.id)}">${coverHtml}
          <span class="rv-play">${esc(kindLabel)}</span>
        </div>
        <div class="rv-body">
          <div class="rv-title">${esc(c.title)}</div>
          <div class="rv-meta">
            <span>${c.node_count || 0} 节点</span><i></i><span>${esc(ago(c.updated_at))}</span>
          </div>
        </div>
        <span class="rv-go">${ICON_ARROW}</span>
      </a>`;
    }).join('');

    row.innerHTML = cards +
      `<button class="rv-new" id="recentNew" title="新建一台空画布">
        <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 5v14M5 12h14"/></svg></span>
        新建画布
      </button>`;
    const btn = $('#recentNew');
    if (btn) btn.onclick = createCanvas;

    wireCovers(row);
    syncRecentPaging();
  }

  /* --------------------------- 画布 × 灵感 --------------------------- */

  /* 两种内容交替排，不做「画布一段、灵感一段」：交替才叫融合。 */
  function fuseItems(canvases, market) {
    const cItems = canvases.map(c => ({
      type: 'canvas',
      id: c.id,
      title: c.title,
      cover: thumb(c.cover, 480),
      meta: `${c.node_count || 0} 节点 · ${ago(c.updated_at)}`,
      href: `/h3/${c.id}`,
      action: '打开画布',
    }));
    const mItems = market.map(m => ({
      type: 'insp',
      title: m.title,
      cover: marketCover(m, 360),
      meta: [m.category, m.style].filter(Boolean).join(' · ') || '提示词配方',
      href: `/asset-manager.html?tab=market&item=${encodeURIComponent(m.id)}`,
      action: '查看配方',
    }));

    const merged = [];
    const max = Math.max(cItems.length, mItems.length);
    for (let i = 0; i < max; i += 1) {
      if (mItems[i]) merged.push(mItems[i]);
      if (cItems[i]) merged.push(cItems[i]);
    }
    return merged;
  }

  /* 一列有多宽由 CSS 的 auto-fill 说了算，条数就得跟着列数走。
     原先写死 12 张（注释按 ≥1400 的 6 列算）：实际 1680 视口排 7 列，
     首行 7 张、末行只剩 5 张，右边空两格，看着像「没加载完」。
     现在读实际列数、按整行取，最多两行。 */
  function fuseCols(grid) {
    const tpl = getComputedStyle(grid).gridTemplateColumns;
    return Math.max(1, tpl.split(' ').filter(v => v.trim()).length);
  }

  /* 能排满几整行就取几行；连一行都排不满时全给 —— 那种缺格是数据不够，不是排版错。 */
  function fuseTake(n, cols, maxRows = 2) {
    if (!n) return 0;
    const take = Math.min(n, cols * maxRows);
    const rows = Math.floor(take / cols);
    return rows ? rows * cols : n;
  }

  let fuseColsSeen = 0;

  function tileHtml(it) {
    const badge = it.type === 'canvas'
      ? '<span class="fz-badge is-canvas">画布</span>'
      : '<span class="fz-badge is-insp">灵感</span>';
    const img = it.cover
      ? `<img src="${esc(it.cover)}" alt="" loading="lazy" data-cover>`
      : ICON_FRAME;
    return `<a class="fz-tile${it.cover ? '' : ' is-empty'}" data-f="${it.type}"${it.id ? ` data-cid="${esc(it.id)}"` : ''}
      href="${esc(it.href)}" title="${esc(it.title)}">
      ${img}${badge}
      <div class="fz-cap">
        <div class="fz-title">${esc(it.title)}</div>
        <div class="fz-meta">${esc(it.meta)}</div>
        <span class="fz-act">${esc(it.action)} ${ICON_ARROW}</span>
      </div>
    </a>`;
  }

  /* 筛选也走重排：只把不合的 tile 藏起来会留下半行空洞，条数得跟着变。 */
  function renderFuse() {
    const grid = $('#fuseGrid');
    if (!grid) return;
    const cols = fuseCols(grid);
    fuseColsSeen = cols;

    const pool = state.filter === 'all'
      ? state.fuseAll
      : state.fuseAll.filter(it => it.type === state.filter);
    if (!pool.length) {
      /* 空态按当前筛选说话：筛「画布」时劝人去市集挑配方是错的口径 */
      const hint = state.canvasesFailed && state.filter !== 'insp'
        ? ['画布没读出来', '服务暂时没响应，在上方「继续创作」点重试']
        : state.filter === 'canvas'
        ? ['还没有画布', '新建一台，它会出现在这堵墙上']
        : state.filter === 'insp'
          ? ['市集里还没有带图的样片', '去灵感市集翻一条带样片的配方']
          : ['还没有可展示的内容', '新建一台画布，或去市集挑一条配方'];
      grid.innerHTML = `<div class="empty" style="grid-column:1/-1">
        <b>${hint[0]}</b><small>${hint[1]}</small></div>`;
      return;
    }

    grid.innerHTML = pool.slice(0, fuseTake(pool.length, cols)).map(tileHtml).join('');
    wireCovers(grid);
  }

  /* 骨架也按列数铺两行：占位高度接近终态，数据回来时下方内容不会跳。 */
  function skeletonFuse() {
    const grid = $('#fuseGrid');
    if (!grid) return;
    const cols = fuseCols(grid);
    fuseColsSeen = cols;
    grid.innerHTML = Array.from({ length: cols * 2 }, () => '<div class="sk sk-tile"></div>').join('');
  }

  /* ---------------------------- 灵感来源 ---------------------------- */

  function renderSources(sources, localTotal) {
    const grid = $('#srcGrid');
    if (!grid) return;
    const rows = [];
    /* 精选 0 条时不摆一个「0」的空入口，免得点进去是空页（正常应恒为 12） */
    if (localTotal) {
      rows.push(`<a class="src-pill is-local" href="/asset-manager.html?tab=market">
      <span class="src-mark">精</span>
      <span class="src-txt"><b>精选配方</b><small>带样片、负面词与推荐尺寸</small></span>
      <em>${num(localTotal)}</em>
    </a>`);
    }
    (sources || []).filter(s => s.enabled).forEach(s => {
      const mark = s.state === 'error' ? '×' : (s.count ? '' : '…');
      rows.push(`<a class="src-pill" href="/asset-manager.html?tab=market&src=${encodeURIComponent(s.id)}"
        title="${esc(s.note || s.url || '')}">
        <span class="src-mark">${esc((s.name || '?').trim().slice(0, 1))}</span>
        <span class="src-txt"><b>${esc(s.name)}</b><small>开源提示词库 · 本地缓存</small></span>
        <em>${mark || num(s.count)}</em>
      </a>`);
    });
    grid.innerHTML = rows.join('');
  }

  /* ------------------------------ 首屏数字 ------------------------------ */

  function setStat(id, value) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = value;
    el.animate?.([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 260, easing: 'ease-out' });
  }

  /* ------------------------------ 新建画布 ------------------------------ */

  async function createCanvas() {
    const title = window.sitePrompt
      ? await window.sitePrompt({
        title: '新建画布', label: '画布名称', value: '画布',
        note: '建好直接进分镜台，名字随时能改。', okText: '创建',
      })
      : prompt('画布名称', '画布');
    if (title === null) return;
    try {
      const data = await api('/api/canvases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: String(title).trim() || '画布', kind: 'h3', icon: '🎬' }),
      });
      if (data.canvas) location.href = `/h3/${data.canvas.id}`;
    } catch (err) {
      toast('新建失败：' + err.message, true);
    }
  }

  /* --------------------------- 封面兜底：节点图片拼贴 --------------------------- */

  /* 列表接口只给一张 cover。封面缺失或加载失败（远端死链、视频抽帧失败）时，
     用这台画布自己的节点图片拼一张，免得卡片只剩一个空占位图标。
     详情按需取一次，结果连同「一张都没有」一起缓存 —— 重排网格不会再取第二遍。 */
  const mediaCache = new Map();
  const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif)(\?|$)/i;
  const VIDEO_EXT = /\.(mp4|webm|mov|mkv|avi)(\?|$)/i;

  function mediaUrl(item) {
    if (typeof item === 'string') return item;
    if (item && typeof item === 'object') return String(item.url || item.path || item.src || '');
    return '';
  }

  async function canvasMedia(id) {
    if (mediaCache.has(id)) return mediaCache.get(id);
    let urls = [];
    try {
      const data = await api('/api/canvases/' + encodeURIComponent(id));
      const seen = new Set();
      const push = u => { if (u && !seen.has(u)) { seen.add(u); urls.push(u); } };
      for (const node of (data.canvas && data.canvas.nodes) || []) {
        if (!node || typeof node !== 'object') continue;
        for (const seg of node.segments || []) {
          if (!seg || typeof seg !== 'object') continue;
          push(mediaUrl(seg.result));
          for (const it of seg.results || []) push(mediaUrl(it));
        }
        for (const it of node.images || []) {
          if (it && typeof it === 'object' && it.kind === 'audio') continue;
          push(mediaUrl(it));
        }
      }
      /* 图片先出：视频要服务端抽帧，慢的那几张排后面 */
      const stills = urls.filter(u => IMAGE_EXT.test(u.split('#')[0]));
      const clips = urls.filter(u => !IMAGE_EXT.test(u.split('#')[0]) && VIDEO_EXT.test(u.split('#')[0]));
      urls = stills.concat(clips).slice(0, 4);
    } catch (err) {
      urls = [];
    }
    mediaCache.set(id, urls);
    return urls;
  }

  function mosaicHtml(urls) {
    const n = Math.min(4, urls.length);
    if (!n) return '';
    const imgs = urls.slice(0, n)
      .map(u => `<img src="${esc(thumb(u, 360))}" alt="" loading="lazy" data-mosaic>`).join('');
    return `<div class="rv-mosaic n${n}">${imgs}</div>`;
  }

  /* 把拼贴塞进一个封面盒；一张都没有就退回占位图标 */
  async function fillMosaic(box) {
    const id = box.dataset.cid;
    if (!id || box.dataset.mosaic) return;
    box.dataset.mosaic = '1';
    const urls = await canvasMedia(id);
    box.querySelectorAll('img[data-cover], .rv-mosaic, :scope > svg').forEach(el => el.remove());
    if (!urls.length) {
      box.classList.add('is-empty');
      box.insertAdjacentHTML('afterbegin', ICON_FRAME);
      return;
    }
    box.classList.remove('is-empty');
    box.insertAdjacentHTML('afterbegin', mosaicHtml(urls));
    /* 拼贴里某张也坏了：直接摘掉；全摘光就退回图标 */
    box.querySelectorAll('img[data-mosaic]').forEach(img => img.addEventListener('error', () => {
      img.remove();
      if (!box.querySelector('img')) {
        box.classList.add('is-empty');
        box.insertAdjacentHTML('afterbegin', ICON_FRAME);
      }
    }));
  }

  function wireCovers(root) {
    root.querySelectorAll('[data-cid]').forEach(box => {
      const img = box.querySelector('img[data-cover]');
      if (!img) { fillMosaic(box); return; }
      img.addEventListener('error', () => fillMosaic(box), { once: true });
    });
  }

  /* ------------------------------ 搜索下拉 ------------------------------ */

  /* 输入即筛：画布按标题、灵感按标题/分类/风格，各取前 5 条。
     回车仍然直达市集（?q=）—— 首页只负责「一眼找到」，翻全量是市集页的事。 */
  let matchItems = [];
  let matchIndex = -1;

  function searchMatches(q) {
    const key = q.toLowerCase();
    const hit = s => String(s || '').toLowerCase().includes(key);
    const canvases = state.canvases.filter(c => hit(c.title)).slice(0, 5).map(c => ({
      type: 'canvas', kind: '画布', title: c.title,
      meta: `${c.node_count || 0} 节点 · ${ago(c.updated_at)}`,
      href: '/h3/' + c.id,
    }));
    const market = state.market
      .filter(m => hit(m.title) || hit(m.category) || hit(m.style)).slice(0, 5).map(m => ({
        type: 'insp', kind: '灵感', title: m.title,
        meta: [m.category, m.style].filter(Boolean).join(' · ') || '提示词配方',
        href: '/asset-manager.html?tab=market&item=' + encodeURIComponent(m.id),
      }));
    return canvases.concat(market);
  }

  function closeMatches() {
    const box = $('#homeMatches');
    const input = $('#heroQ');
    if (box) box.hidden = true;
    if (input) {
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }
    matchItems = [];
    matchIndex = -1;
  }

  function paintMatchIndex() {
    const box = $('#homeMatches');
    if (!box) return;
    box.querySelectorAll('.hm-item').forEach((el, i) => {
      const on = i === matchIndex;
      el.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) {
        $('#heroQ').setAttribute('aria-activedescendant', el.id);
        el.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function renderMatches(q) {
    const box = $('#homeMatches');
    const input = $('#heroQ');
    if (!box || !input) return;
    if (!q) { closeMatches(); return; }
    input.removeAttribute('aria-activedescendant');
    matchItems = searchMatches(q);
    matchIndex = -1;
    const rows = matchItems.map((m, i) => `<a class="hm-item" id="hm-result-${i}" role="option" aria-selected="false" data-i="${i}" href="${esc(m.href)}">
        <span class="hm-kind ${m.type === 'canvas' ? 'is-canvas' : 'is-insp'}">${m.kind}</span>
        <span class="hm-txt"><b>${esc(m.title)}</b><small>${esc(m.meta)}</small></span>
      </a>`).join('');
    box.innerHTML = rows +
      `<a class="hm-all" href="/asset-manager.html?tab=market&q=${encodeURIComponent(q)}">在灵感市集里搜「${esc(q)}」 →</a>`;
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  /* --------------------------- 最近项目翻页 --------------------------- */

  let recentPager = null;

  function syncRecentPaging() { if (recentPager) recentPager(); }

  function bindRecentPaging() {
    const row = $('#recentRow');
    const box = $('#recentControls');
    const prev = $('#recentPrev');
    const next = $('#recentNext');
    if (!row || !box || !prev || !next) return;
    recentPager = () => {
      box.hidden = row.scrollWidth - row.clientWidth <= 8;
      prev.disabled = row.scrollLeft <= 4;
      next.disabled = row.scrollLeft + row.clientWidth >= row.scrollWidth - 4;
    };
    const page = dir => row.scrollBy({ left: dir * Math.max(280, row.clientWidth * 0.8), behavior: 'smooth' });
    prev.onclick = () => page(-1);
    next.onclick = () => page(1);
    row.addEventListener('scroll', recentPager, { passive: true });
    window.addEventListener('resize', recentPager);
  }

  /* ------------------------------- 启动 ------------------------------- */

  async function loadCanvases() {
    try {
      const data = await api('/api/canvases');
      state.canvasesFailed = false;
      state.canvases = (data.canvases || []).filter(c => !c.deleted_at);
      setStat('stCanvas', num(state.canvases.length));
    } catch {
      state.canvasesFailed = true;
      setStat('stCanvas', '—');
      toast('暂时无法读取最近画布', true);
    }
    renderRecent(state.canvases);
  }

  function showTotal() {
    setStat('stInsp', num(state.totalInsp));
  }

  async function boot() {
    // 骨架先占位，数据回来再换掉：三段同时请求，谁先回谁先画
    $('#recentRow').innerHTML = '<div class="sk sk-card"></div><div class="sk sk-card"></div><div class="sk sk-card"></div>';
    skeletonFuse();

    const [, market, sources, stats, edition, facets] = await Promise.allSettled([
      loadCanvases(),
      api('/api/inspirations?source=all&limit=18'),
      api('/api/inspirations/sources'),
      api('/api/assets/stats'),
      api('/api/edition'),
      api('/api/inspirations/facets?source=local'),
    ]);

    /* 市集 */
    if (market.status === 'fulfilled') {
      const items = market.value.items || [];
      /* 首屏只放「精选」里自带样片的配方：远端来源的封面挂在第三方图床，
         有连不上的（403 死链），画风也和画布调性不一定合。总条数照旧用返回的 total，
         所以「1754 条灵感」是真的，只是墙上不拿它赌。 */
      const local = items.filter(m => m.has_image && !m.remote);
      state.market = local.length ? local : items.filter(m => m.has_image);
      state.totalInsp = market.value.total || items.length;
    }
    /* 来源 */
    if (sources.status === 'fulfilled') {
      state.sources = sources.value.sources || [];
      /* 「精选」的条数只能问 facets：拿远端来源计数去凑会把 1754 写到精选头上 */
      const localTotal = facets.status === 'fulfilled' ? (facets.value.total || 0) : 0;
      renderSources(state.sources, localTotal);
      setStat('stSource', state.sources.filter(s => s.enabled).length || '—');
      /* 来源在冷启动（12h TTL 到期后头几秒）会短暂拿不到条目，这时 source=all 只回精选条目。
         首页写死条数是错的——用来源表里的计数把总数托住。 */
      const srcSum = state.sources.filter(s => s.enabled)
        .reduce((sum, s) => sum + (Number(s.count) || 0), 0);
      if (localTotal && srcSum) state.totalInsp = Math.max(state.totalInsp, localTotal + srcSum);
    } else {
      renderSources([], 0);
    }

    state.fuseAll = fuseItems(state.canvases, state.market);
    renderFuse();
    function syncWall() {
      if ($('.home-hero').dataset.style === 'wall') buildWall(state.canvases, state.market);
      else document.querySelectorAll('#heroWall .wall-track').forEach(track => track.replaceChildren());
    }
    syncWall();
    document.addEventListener('home:banner', syncWall);

    /* 数字 */
    showTotal();
    if (stats.status === 'fulfilled') {
      const by = stats.value.by_kind || {};
      const total = Object.values(by).reduce((a, b) => a + (Number(b) || 0), 0);
      setStat('stAsset', num(stats.value.assets ?? total));
    }
    const crumb = $('#crumbCount');
    if (crumb) crumb.textContent = state.canvasesFailed ? '画布读取失败 · 点刷新重试' : `${state.canvases.length} 台画布 · ${num(state.totalInsp)} 条灵感`;

    /* 版本 */
    if (edition.status === 'fulfilled') {
      const v = edition.value.version || '';
      const ver = $('#appVersion'); if (ver) ver.textContent = 'v' + v;
      const foot = $('#footVer'); if (foot) foot.textContent = 'v' + v;
    }
  }

  /* ------------------------------- 事件 ------------------------------- */

  function bind() {
    $('#newCanvasBtn').onclick = createCanvas;

    $('#fuseSeg').addEventListener('click', e => {
      const btn = e.target.closest('[data-f]');
      if (!btn) return;
      state.filter = btn.dataset.f;
      $('#fuseSeg').querySelectorAll('button').forEach(b => b.classList.toggle('on', b === btn));
      renderFuse();
    });

    /* 窗口拖动 / 侧栏折叠都会改列数：列数一变就重排，否则末行又缺格。 */
    if (window.ResizeObserver) {
      let raf = 0;
      new ResizeObserver(() => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          const grid = $('#fuseGrid');
          if (grid && fuseCols(grid) !== fuseColsSeen) renderFuse();
        });
      }).observe($('#fuseGrid'));
    }

    /* 搜索：输入即筛（画布 + 灵感），回车直达市集（?q=）；选中某条就直奔那条。 */
    const input = $('#heroQ');
    $('#heroSearch').addEventListener('submit', e => {
      e.preventDefault();
      const picked = matchIndex >= 0 ? matchItems[matchIndex] : null;
      const q = input.value.trim();
      if (picked) { location.href = picked.href; return; }
      location.href = '/asset-manager.html?tab=market' + (q ? '&q=' + encodeURIComponent(q) : '');
    });
    input.addEventListener('input', () => renderMatches(input.value.trim()));
    input.addEventListener('focus', () => { if (input.value.trim()) renderMatches(input.value.trim()); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') { closeMatches(); return; }
      if (!matchItems.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        matchIndex = (matchIndex + step + matchItems.length) % matchItems.length;
        paintMatchIndex();
      }
    });
    document.addEventListener('click', e => {
      if (!e.target.closest('#heroSearch')) closeMatches();
    });

    bindRecentPaging();

    /* 侧栏收起：只在桌面上给一颗按钮（窄屏 shell.css 自己收成图标条）。 */
    const shell = $('.home-shell');
    const toggle = $('#navToggle');
    if (shell && toggle) {
      toggle.onclick = () => {
        const open = shell.classList.toggle('nav-compact') === false;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.title = open ? '收起菜单' : '展开菜单';
        toggle.setAttribute('aria-label', toggle.title);
      };
    }

    /* Ctrl/⌘ + K 聚焦搜索；`/` 也行，但输入框里不抢 */
    document.addEventListener('keydown', e => {
      if (e.isComposing || e.target.closest?.('[role="dialog"]')) return;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target.tagName || '').toUpperCase())
        || e.target.isContentEditable;
      if ((e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey)) {
        e.preventDefault(); $('#heroQ').focus(); $('#heroQ').select();
      } else if (e.key === '/' && !typing) {
        e.preventDefault(); $('#heroQ').focus();
      }
    });

    /* 顶栏只有滚起来才有底色，避免首屏被一条横线切断 */
    const scroll = $('#homeScroll');
    scroll.addEventListener('scroll', () => {
      $('.home-topbar').classList.toggle('stuck', scroll.scrollTop > 6);
    }, { passive: true });

    /* 「网页打开」：只在桌面壳里出现 —— 浏览器里本来就是网页版，摆一个再打开
       自己的按钮没有意义。地址取 location.origin，端口跟着后端实际监听走
       （桌面壳按端口探测挑的，不是写死的 3200），所以随时切换都对得上。 */
    const webBtn = $('#webOpenBtn');
    const bridge = window.__TINGYIN_CANVAS_DESKTOP__;
    if (webBtn && bridge && typeof bridge.openExternal === 'function') {
      const url = location.origin;
      const text = $('#webOpenText');
      if (text) text.textContent = url.replace(/^https?:\/\//, '');
      webBtn.hidden = false;
      webBtn.title = '在系统浏览器打开 ' + url + '，方便桌面 / 网页随时切换';
      webBtn.addEventListener('click', () => {
        bridge.openExternal(url).catch(() => {
          toast('打不开系统浏览器，可手动复制：' + url, true);
        });
      });
    }
  }

  bind();
  boot().catch(err => toast('加载失败：' + err.message, true));
})();
