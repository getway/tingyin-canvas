/* ----------------------------- 单镜头生成历史 ----------------------------- */
/* 该镜头所有版本，新的在前（全部保留，不做条数截断） */
function segVersions(n) {
  const s = segOf(n, false);
  if (!s) return [];
  const list = Array.isArray(s.results) ? s.results.filter(r => r && (r.url || r.path)) : [];
  if (!list.length && s.result && (s.result.url || s.result.path)) list.push(s.result);
  return list;
}
function versionName(n, index) {
  return 'v' + (segVersions(n).length - index);
}
/* 当前最终输出的 url（历史里可能只是其中一个版本） */
function finalVideoUrl(n) {
  const s = segOf(n, false);
  const r = s && (s.result || (Array.isArray(s.results) ? s.results[0] : null));
  return r ? mediaUrl(r) : '';
}
function setFinalVersion(n, url) {
  const seg = segOf(n, true);
  const hit = segVersions(n).find(r => mediaUrl(r) === url);
  if (!hit) return;
  seg.result = { url: hit.url, kind: 'video', name: hit.name || '' };
  seg.finalPicked = true;
  const out = downstreamOutput(n.id);
  if (out) out.images = [{ url: hit.url, kind: 'video', name: `${n.id} · ${seg.duration || n.duration || ''}s` }];
  render();
  if (state.panelId === n.id) renderPanel();
  saveNow();
  toast('已设为最终输出');
}

/* 上游参考素材明细：按连线顺序铺开，每张图/每条视频音频一条，
   带上「来自哪条连线、哪个素材节点的第几张」——换顺序就是改这两层顺序 */
function upstreamRefList(genId) {
  const out = [];
  connTo(genId).forEach(c => {
    const src = nodeById(c.from);
    if (!src) return;
    // 版本化节点（生成/编辑过多次）：下游只吃「最终版」这一张，
    // 历史版本不该变成 P1..Pn 多张参考图（同一个提示词会突然多出几张图）
    const fin = src.finalUrl ? finalImageUrl(src) : '';
    const picked = fin ? nodeImages(src).filter(m => mediaUrl(m) === fin) : [];
    (picked.length ? picked : nodeImages(src)).forEach((m, idx) => {
      const url = mediaUrl(m);
      if (!url) return;
      out.push({
        url,
        kind: m.kind || guessKind(url),
        name: m.name || m.label || '',
        connId: c.id,
        srcId: src.id,
        imgIndex: idx,
        media: m
      });
    });
  });
  return out;
}

/* 上游参考素材（按连线顺序，不在读取时截断：超限由生成前统一报错，避免静默丢素材） */
function upstreamMedia(genId) {
  const res = { images: [], videos: [], audios: [] };
  upstreamRefList(genId).forEach(r => {
    if (r.kind === 'video') res.videos.push(r.media);
    else if (r.kind === 'audio') res.audios.push(r.media);
    else res.images.push(r.media);
  });
  res.total = res.images.length + res.videos.length + res.audios.length;
  res.over = overRefLimit(res);
  return res;
}

function overRefLimit(up) {
  const over = [];
  if (up.images.length > MAX_REF_IMAGE) over.push(`图 ${up.images.length}/${MAX_REF_IMAGE}`);
  if (up.videos.length > MAX_REF_VIDEO) over.push(`视频 ${up.videos.length}/${MAX_REF_VIDEO}`);
  if (up.audios.length > MAX_REF_AUDIO) over.push(`音频 ${up.audios.length}/${MAX_REF_AUDIO}`);
  if (up.total > MAX_REF_TOTAL) over.push(`合计 ${up.total}/${MAX_REF_TOTAL}`);
  return over;
}

/* H3 帧网格：每镜必须是 17k+5 帧（24fps），把秒数换算成实际帧与时长。
   必须**向上**补到网格：模板 224 的表达式是 n + (5 - n%17)%17，向下取整会显示
   比实际短的时长（14s 显示 13.67s，实际 345 帧 14.38s），用户按显示对不上片子。 */
function h3FramePlan(sec) {
  const target = Math.max(5, Math.round((Number(sec) || 5) * H3_FPS));
  const frames = 17 * Math.ceil((target - 5) / 17) + 5;
  return { frames, seconds: +(frames / H3_FPS).toFixed(2) };
}

/* 提示词里的 <Picture n> / <Video n> / <Audio n> 引用检查 */
/* 提示词里的参考素材引用：旧画布的 {{Mixed N}} 与 H3 的 <Picture N> 是同一件事。
   画布上保留用户原文，只在提交前改写 —— 这里先把两种写法统一认出来，
   否则 `{{Mixed 2}}` 会被当成「没引用任何参考图」，既不校验越界也会误报。
   服务端 resource_spec / h3_engine 还会再转一次（前端只负责显示与拦截）。 */
const PROMPT_REF_ALIAS = {
  mixed: 'Picture', image: 'Picture', img: 'Picture',
  picture: 'Picture', ref: 'Picture', video: 'Video',
  audio: 'Audio', voice: 'Audio'
};
/* 旧画布引用改写成 H3 写法。两种写法都认：
     {{Mixed 1}}（双花括号，旧画布原生）与 (Mixed 1) / （Mixed 1）（圆括号，
     多半是粘贴时被转掉的）—— 语义一样，都是「本节点第 N 份素材」。
   类型与序号走 legacyRefTarget：Mixed 跨素材类型编号，指向音频的那几条
   要写成 <Audio k> 而不是 <Picture 5>（否则引擎按第 5 张图去找，找不到就是缺图）。 */
function promptRefNormalize(text, n) {
  if (typeof text !== 'string') return '';
  if (text.indexOf('{{') < 0 && text.indexOf('(') < 0 && text.indexOf('（') < 0) return text;
  const swap = (all, tag, num) => {
    const i = Number(num);
    if (!(i >= 1 && i <= 32)) return all;
    const target = legacyRefTarget(n, tag, i);
    const out = target.kind === 'audio' ? 'Audio' : target.kind === 'video' ? 'Video' : 'Picture';
    return '<' + out + ' ' + target.idx + '>';
  };
  return text
    .replace(/\{\{\s*(mixed|image|img|picture|ref|video|audio|voice)\s*(\d{1,3})\s*\}\}/gi, swap)
    .replace(/[（(]\s*(mixed|image|img|picture|ref|video|audio|voice)\s*(\d{1,3})\s*[)）]/gi, swap);
}
/* 「H3 转换」开关（面板工具栏上那颗按钮，记在本机）：
   开 —— 提示框里 {{Mixed 1}} 显示成 P1 缩略图（指向音频的那几条显示成 A1），
        提交给 ComfyUI 前改写成 <Picture 1> / <Audio 1>；
   关 —— 认不出也不改，原文一个字不动地进去。
   默认开：画布上多数提示词是从旧画布搬过来的，不转就是一堆 {{...}} 直送工作流。
   关掉是有正经用处的：外部接口模板里的 {{prompt}} / {{refs.images.0}} 长得像，
   虽然白名单已经挡住，但有人就是想让原文原样过去。 */
const REF_CONVERT_KEY = 'h3.refConvert';
function refConvertOn() {
  try { return localStorage.getItem(REF_CONVERT_KEY) !== '0'; } catch (e) { return true; }
}
function setRefConvert(on) {
  try { localStorage.setItem(REF_CONVERT_KEY, on ? '1' : '0'); } catch (e) { }
}
/* 提交前的唯一入口：开关关掉时一个字都不动。
   带节点是为了让 Mixed → Picture/Audio 的类型判断与界面同一份（legacyRefTarget）。 */
function promptForEngine(text, n) {
  const src = typeof text === 'string' ? text : '';
  return refConvertOn() ? promptRefNormalize(src, n) : src;
}
/* 面板脚注用：这段提示词里有几处待转换的旧画布引用 */
function mixedRefCount(text) {
  /* 双花括号和圆括号都是旧画布引用：{{Mixed 1}} 与 (Mixed 1) 语义一样 */
  if (typeof text !== 'string') return 0;
  if (text.indexOf('{{') < 0 && text.indexOf('(') < 0 && text.indexOf('（') < 0) return 0;
  const re = /\{\{\s*(?:mixed|image|img|picture|ref|video|audio|voice)\s*\d{1,3}\s*\}\}|[（(]\s*(?:mixed|image|img|picture|ref|video|audio|voice)\s*\d{1,3}\s*[)）]/gi;
  return (text.match(re) || []).length;
}

function h3RefUsage(text, n) {
  const src = promptRefNormalize(text, n);
  const pick = tag => {
    const out = [];
    const re = new RegExp('<' + tag + '\\s*(\\d+)>', 'gi');
    let m;
    while ((m = re.exec(src))) out.push(Number(m[1]));
    return out;
  };
  return { images: pick('Picture'), videos: pick('Video'), audios: pick('Audio') };
}

/* 上传到 ComfyUI 前先让后端确认 input 里真有这份素材。
 *
 * 以前这里看到 /api/view?filename=...&type=input 就直接把文件名交给 ComfyUI，
 * 假定它一定在 input 目录里。实际两种情况都会失败：ComfyUI 清理过 input，
 * 或者画布是从别处导入的（素材只落在本项目 assets/）。报错信息是
 * `LoadImage: Custom validation failed（Invalid image file）`，看着像图片坏了，
 * 其实文件好好的，只是 ComfyUI 那边没有。
 * 后端 /api/upload/ensure 按「同名 + 同大小」复用，否则覆盖上传（overwrite=true），
 * 返回真正可用的 ComfyUI 文件名；本地文件读流式上传，不整读进内存。 */
async function uploadToComfy(url, n) {
  const data = await jsonFetch('/api/upload/ensure', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    /* 带上渠道：上传发生在建任务之前，后端不能靠任务反推该传到哪台机器。
       不给（老调用点）就是跟随全局默认渠道，与后端 `channel_keys('')` 同口径。 */
    body: JSON.stringify({ url: url, channel_id: channelOf(n) })
  });
  const got = data && data.comfy_name;
  if (!got) throw new Error('素材上传失败');
  return got;
}

/* 节点上选的执行渠道；空 = 跟随全局默认渠道（与 app_exec.channel_keys 同口径）。 */
function channelOf(n) {
  /* 这个节点这次投给谁。三个来源，说得越具体越优先：
       ① 节点钉了具体渠道（模型菜单里选了某一家）→ 就是它；
       ② 节点钉的是「随机可用」（any）/「跟随默认」（auto）→ 看画布执行源：
          顶栏弹层选了渠道，就收窄成「所选渠道里随机」。以前这里直接返回
          `any`，后端 expand 会展开成**全部启用端点**（app/channels.py），
          画布级 execChannel 等于没人看 —— 用户「右侧选了仙宫云，结果没用上」
          就是这条路径，任务随机落到已关闭的本机或没装节点包的容器；
       ③ 画布也没选 → 原值（any 仍全局随机，空仍跟随全局默认），
          与 app_exec.channel_keys 同口径。
     media 工具链（放大 / 截帧 / 局部重绘）走同一个函数：上传发生在建任务之前，
     后端没法靠任务反推该传到哪台，只能靠这里给的 channel_id。 */
  const own = String((n && n.channelId) || '').trim();
  if (own && own !== 'any' && own !== 'auto') return own;
  const s = (state.canvas && state.canvas.settings) || {};
  const mine = String(s.execChannel || '').trim();
  if (mine) return mine;
  return own;
}

/* ---------------------------------- 渲染 ---------------------------------- */
const nodeLayer = $('#nodeLayer');
const wireLayer = $('#wireLayer');

let wfScale = -1;
function applyView() {
  const v = state.view;
  $('#world').style.transform = `translate3d(${v.x}px,${v.y}px,0) scale(${v.s})`;
  /* 连线层已经移出 #world（铺满视口），得自己复刻同一套变换，
     否则线和节点会错位；坐标仍是世界坐标，path 的 d 不用动。 */
  if (wireLayer) {
    wireLayer.setAttribute('transform', `translate(${v.x} ${v.y}) scale(${v.s})`);
  }
  $('#zoomLabel').textContent = Math.round(v.s * 100) + '%';
  /* 看全景时，卡片标题/角标/播放条全被缩成 2px 高的白点，一片卡片就是一片雪花噪点。
     缩到 34% 以下才整体淡出这些细字（节点少的小画布本来就在 35–40%，不能误伤）。 */
  const far = v.s < 0.34;
  if (far !== state.farView) { state.farView = far; $('#board').classList.toggle('h3-far', far); }
  // 网格走 transform（合成层），只在平移时移动，不因缩放重绘整屏
  $('#grid').style.transform = `translate3d(${v.x}px,${v.y}px,0)`;
  // 连线是 SVG，线宽/虚线长度会跟着 scale 一起缩，缩到 20% 以下高亮线就成了亚像素。
  // 按 1/缩放 反补成 px 写在 CSS 变量里，让"选中态"在全景下也看得见（静止态仍走上游/主题线宽）
  // 只在缩放真的变了才写：平移时每帧重写 5 个自定义属性会牵动整棵连线层的样式重算
  if (wireLayer && Math.abs(v.s - wfScale) > 0.002) {
    wfScale = v.s;
    const k = clamp(1 / Math.max(v.s, 0.01), 1, 8);
    const st = wireLayer.style;
    st.setProperty('--wf-lit-w', (1.35 * k).toFixed(2) + 'px');
    st.setProperty('--wf-w', (0.95 * k).toFixed(2) + 'px');
    st.setProperty('--wf-a', (3.5 * k).toFixed(1) + 'px');
    st.setProperty('--wf-b', (24 * k).toFixed(1) + 'px');
    st.setProperty('--wf-off', (27.5 * k).toFixed(1) + 'px');
    /* 连线命中宽按屏幕像素恒定（约 12px）：基线 CSS 写死 14 逻辑宽，缩到
       10% 只剩 1.4 屏幕 px 根本点不中。逻辑宽 = clamp(12/缩放, 14, 500)，
       下限保住常态手感、上限防全景下命中带互相吞没；renderWires 建命中层
       时以 var(--wf-hit-w) 引用，这里随缩放更新。 */
    st.setProperty('--wf-hit-w', clamp(12 / Math.max(v.s, 0.01), 14, 500).toFixed(1) + 'px');
  }
}

function render() {
  renderNodes();
  renderWires();
  applyView();
  $('#canvasMeta').textContent = `${displayNodes().length} 个节点 · ${videoNodes().length} 段`;
  $('#emptyState').hidden = state.nodes.length > 0;
  renderSide();
  // 面板开着时，连线/素材一变（增删、换序、删节点）参考条立刻跟上
  if (state.panelId) renderRefStrip(nodeById(state.panelId));
  placePanel();
}

