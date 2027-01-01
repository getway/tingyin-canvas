/* 首页与外观设置共用同一份配置和绘制逻辑。只有应用时才上传图片、写入偏好。 */
const key = 'tingyin.homeBanner.v1';
const styles = [
  ['wave', '蓝调流光'], ['dusk', '落日胶片'], ['landscape', '云海山月'],
  ['plain', '极简留白'], ['wall', '灵感拼贴'], ['custom', '自选图片']
];
const sizes = [['compact', '紧凑'], ['standard', '标准'], ['tall', '宽景']];
const defaults = {view:'hub', style:'wave', title:'创作工作台', size:'standard', stats:true, y:50, shade:8, image:''};
const clamp = (n, max, fallback) => Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : fallback;
const localImage = s => typeof s === 'string' && /^\/assets\/(input|output)\/[^?#\\]+$/.test(s) &&
  !/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(s);
const picture = id => ['wave','dusk','landscape'].includes(id)
  ? '/static/images/home-' + id + '.webp?v=' + (window.__ASSET_V__ || '') : '';

export function normalizeBanner(raw) {
  if (!raw || typeof raw !== 'object') return {...defaults};
  const image = localImage(raw.image) ? raw.image : '';
  const style = styles.some(([id]) => id === raw.style) && (raw.style !== 'custom' || image)
    ? raw.style : defaults.style;
  const view = raw.view === 'banner' ? 'banner' : 'hub';
  return {
    view, style, image,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0,22) : defaults.title,
    size: sizes.some(([id]) => id === raw.size) ? raw.size : defaults.size,
    stats: raw.stats !== false,
    y: clamp(raw.y, 100, defaults.y),
    shade: clamp(raw.shade, 70, defaults.shade)
  };
}

function read() {
  try { return normalizeBanner(JSON.parse(localStorage.getItem(key))); }
  catch { return {...defaults}; }
}

function paint(box, config) {
  const art = box.querySelector('.bn-art');
  const url = config.style === 'custom' ? config.image : picture(config.style);
  box.dataset.style = config.style;
  box.dataset.size = config.size;
  box.querySelector('.bn-title').textContent = config.title.trim() || defaults.title;
  box.querySelector('.bn-stats').hidden = !config.stats;
  box.style.setProperty('--bn-shade', url ? config.shade / 100 : 0);
  art.style.objectPosition = '50% ' + config.y + '%';
  art.hidden = !url;
  if (!url) art.removeAttribute('src');
  else if (url !== art.getAttribute('src')) {
    art.onerror = () => {
      if (art.getAttribute('src') !== url) return;
      if (config.style === 'custom') art.src = picture('wave');
      else art.hidden = true;
    };
    art.src = url;
  }
}

const home = document.querySelector('.home-hero');
const hubWrap = document.getElementById('homeHubWrap');
const bannerWrap = document.getElementById('homeBannerWrap');
function refreshHome() {
  if (!home) return;
  const cfg = read();
  /* 极简/谷歌式首页会隐藏经典横幅、只保留居中创作综合台；此时若仍按旧偏好
     隐藏 hubWrap，会导致横幅和综合台同时消失（上方留白只剩折叠条）。 */
  const showBanner = cfg.view === 'banner'
    && !document.documentElement.classList.contains('ui-home-google');
  if (hubWrap) hubWrap.hidden = showBanner;
  if (bannerWrap) bannerWrap.hidden = !showBanner;
  const prev = home.dataset.style;
  paint(home, cfg);
  if (prev !== home.dataset.style) document.dispatchEvent(new Event('home:banner'));
}
if (home) {
  refreshHome();
  window.addEventListener('storage', e => { if (!e.key || e.key === key) refreshHome(); });
}

function editorMarkup() {
  return `<div class="bn-head"><button type="button" data-back aria-label="返回外观">‹</button>
    <h3>首页横幅</h3><button type="button" data-reset>恢复默认</button></div>
    <div class="bn-preview" aria-label="横幅预览">
      <img class="bn-art" alt="" hidden><div class="bn-mosaic"></div>
      <div class="bn-copy"><strong class="bn-title"></strong>
        <div class="bn-stats"></div>
        <div class="bn-actions"><span>＋ 新建画布</span><span>灵感市集</span></div>
      </div>
    </div>
    <fieldset class="bn-options">
      <legend>横幅风格</legend>
      <div class="bn-tiles">${styles.map(([id,name]) =>
        `<button type="button" data-choice="${id}"><span class="bn-swatch" data-style="${id}"></span>${name}</button>`).join('')}</div>
      <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
      <button type="button" class="btn" data-replace hidden>更换图片</button>
      <div class="bn-fields">
        <label>横幅标题<input type="text" maxlength="22" placeholder="创作工作台"></label>
        <div>横幅高度<div class="bn-sizes">${sizes.map(([id,name]) =>
          `<button type="button" data-dim="${id}">${name}</button>`).join('')}</div></div>
        <label data-adjust><span>画面位置 <output></output></span><input type="range" name="y" min="0" max="100"></label>
        <label data-adjust><span>蒙层深度 <output></output></span><input type="range" name="shade" min="0" max="70"></label>
      </div>
      <label class="bn-info"><input type="checkbox"> 显示画布和素材统计</label>
    </fieldset>
    <div class="bn-save"><span role="status"></span>
      <button type="button" class="btn" data-use-hub>恢复综合台</button>
      <button type="button" class="btn" data-back>取消</button>
      <button type="button" class="btn primary" data-apply>应用横幅</button></div>`;
}

export function mountBanner(host, upload, back, done) {
  let draft = read(), file, blob, disposed = false;
  host.innerHTML = editorMarkup();
  const get = sel => host.querySelector(sel);
  const preview = get('.bn-preview');
  const status = get('[role=status]');
  const picker = get('input[type=file]');
  const title = get('input[type=text]');
  const stats = get('input[type=checkbox]');
  const options = get('fieldset');
  const apply = get('[data-apply]');
  for (const [id] of styles) {
    const src = picture(id);
    if (src) get('[data-style="' + id + '"]').style.backgroundImage = 'url("' + src + '")';
  }
  const statsBox = get('.bn-stats');
  if (home) {
    for (const item of home.querySelector('.bn-stats').children) {
      const copy = item.cloneNode(true);
      copy.querySelector('dd').removeAttribute('id');
      statsBox.append(copy);
    }
  } else statsBox.textContent = '画布　 ·　 灵感配方　 ·　 素材　 ·　 提示词来源';
  const sources = [...document.querySelectorAll('#recentRow img')].map(img => img.src).filter(Boolean);
  for (const dest of [get('.bn-mosaic'), get('[data-style="wall"]')]) {
    for (let i = 0; i < 6; i++) {
      const img = new Image();
      img.alt = '';
      img.src = sources[i] || picture(styles[i % 3][0]);
      dest.append(img);
    }
  }

  function render() {
    paint(preview, draft);
    title.value = draft.title;
    stats.checked = draft.stats;
    host.querySelectorAll('[data-choice]').forEach(b => b.setAttribute('aria-pressed', b.dataset.choice === draft.style));
    host.querySelectorAll('[data-dim]').forEach(b => b.setAttribute('aria-pressed', b.dataset.dim === draft.size));
    get('[data-replace]').hidden = draft.style !== 'custom';
    const custom = get('[data-style="custom"]');
    if (!draft.image) custom.textContent = '＋';
    else if (custom.firstElementChild?.getAttribute('src') !== draft.image) {
      const thumb = new Image();
      thumb.alt = '';
      thumb.src = draft.image;
      custom.replaceChildren(thumb);
    }
    for (const label of host.querySelectorAll('[data-adjust]')) {
      const range = label.querySelector('input');
      label.hidden = preview.querySelector('img').hidden;
      range.value = draft[range.name];
      label.querySelector('output').textContent = range.value + '%';
    }
    status.textContent = draft.style === 'wall' ? '首页会轮播画布和灵感缩略图' : '仅在当前浏览器生效';
  }
  function release() {
    if (blob) URL.revokeObjectURL(blob);
    blob = file = null;
  }
  function busy(value) {
    if (disposed) return;
    options.disabled = apply.disabled = get('[data-reset]').disabled = value;
  }
  async function chooseImage() {
    const next = picker.files[0];
    picker.value = '';
    if (!next) return;
    if (!['image/png','image/jpeg','image/webp'].includes(next.type)) {
      status.textContent = '请选择 PNG、JPG 或 WebP 图片';
      return;
    }
    busy(true);
    const url = URL.createObjectURL(next);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (disposed) return;
      release();
      file = next;
      draft.image = blob = url;
      draft.style = 'custom';
      render();
      status.textContent = '应用后将图片保存到本地服务';
    } catch { status.textContent = '图片读取失败，请换一张'; }
    finally {
      if (url !== blob) URL.revokeObjectURL(url);
      busy(false);
    }
  }
  async function save() {
    busy(true);
    try {
      if (file && draft.style === 'custom') {
        status.textContent = '正在保存图片…';
        const url = await upload(file);
        if (disposed) return;
        if (!localImage(url)) throw new Error('图片路径无效');
        draft.image = url;
        file = null;
      }
      const config = normalizeBanner({...draft, view: 'banner'});
      if (blob && draft.image === blob) config.image = read().image;
      localStorage.setItem(key, JSON.stringify(config));
      refreshHome();
      done();
    } catch (err) {
      status.textContent = '保存失败，请重试。' + err.message;
    } finally { busy(false); }
  }
  options.oninput = ({target}) => {
    if (target === title) draft.title = title.value;
    else if (target === stats) draft.stats = stats.checked;
    else if (target.type === 'range') {
      draft[target.name] = target.valueAsNumber;
      target.parentNode.querySelector('output').textContent = target.value + '%';
    } else return;
    paint(preview, draft);
  };
  picker.onchange = chooseImage;
  host.onclick = e => {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    if (btn.hasAttribute('data-back')) return back();
    if (btn.hasAttribute('data-use-hub')) {
      const config = normalizeBanner({...read(), view: 'hub'});
      localStorage.setItem(key, JSON.stringify(config));
      refreshHome();
      return done();
    }
    if (btn === apply) return save();
    if (btn.hasAttribute('data-reset')) { release(); draft = {...defaults}; }
    if (btn.hasAttribute('data-replace') || (btn.dataset.choice === 'custom' && !draft.image)) return picker.click();
    if (btn.dataset.choice) draft.style = btn.dataset.choice;
    if (btn.dataset.dim) draft.size = btn.dataset.dim;
    render();
  };
  render();
  return () => { disposed = true; release(); host.onclick = null; };
}
