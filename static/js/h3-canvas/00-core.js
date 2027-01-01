/* 分镜画布 · 极简无限画布
 * 与旧版 canvas.html 共用同一份画布数据（/api/canvases/:id）。
 * 节点约定沿用 canvas.js：132 时长 / 138 提示词 / 129 种子 / 115 比例·像素 / 136 参考。
 */
(() => {
'use strict';

/* ---------------------------------- 常量 ---------------------------------- */
const QS = new URLSearchParams(location.search);
/* 兼容旧链接：曾出现 /h3.html?v=...?id=xxx 这种参数错位，URLSearchParams 取不到 id */
function queryValue(key) {
  const direct = QS.get(key);
  if (direct) return direct;
  const m = location.search.match(new RegExp('[?&]' + key + '=([^&?]+)'));
  return m ? decodeURIComponent(m[1]) : '';
}
/* 分镜台路由：/h3/<canvasId> 直接定位到某一台，?id= 保持向后兼容 */
function pathCanvasId() {
  const m = location.pathname.match(/^\/h3\/([^/?#]+)\/?$/);
  return m ? decodeURIComponent(m[1]) : '';
}
const CANVAS_ID = queryValue('id') || pathCanvasId();
const CLIENT_ID = 'h3_' + Math.random().toString(36).slice(2, 10);

/* 以下这些「事实」不在前端写死，启动时由 loadUiSpec() 从
 * GET /api/canvas/resources/ui 灌进来（画幅来自 H3 契约，档位/分类在
 * workflows/_spec/canvas_ui.json）。改档位、加分类、换默认模板都不用动前端。
 *
 * 声明成 let + 空值：接口挂了就明确报错，不悄悄用一份迟早会过期的副本。 */
let MAX_REF_IMAGE = 0;
let MAX_REF_VIDEO = 0;
let MAX_REF_AUDIO = 0;
let MAX_REF_TOTAL = 0;
let H3_FPS = 24;

let ASPECTS = [];              // ['16:9', ...]
let IMAGE_ASPECTS = [];        // 图片面板的排列顺序（视频用 ASPECTS）
let ASPECT_LABEL = {};         // 短名 → 契约里的枚举全文
let ASPECT_ICON = {};          // 短名 → [宽, 高]（比例图标，不是像素）
let MP_OPTIONS = [];           // [{ v: 0.7, t: '640P', d: true }]
/* 清晰度默认档：由 canvas_ui.json 标记（`"default": true`），拿不到就用 0.7。
   以前这里至少两套兜底（面板读 0.7、生成读 MP_OPTIONS[0]=0.4），新建节点
   面板显示 720p、实际出 480p —— 用户看到的和拿到的不一样（2026-11-25 实测）。 */
let MP_DEFAULT = 0.7;
let IMG_OPTIONS = [];          // [{ v: '1024', t: '1K' }]
let IMG_COUNTS = [1, 2, 4];
/* 时长口径：标准档 5 / 10 / 15 秒，滑块与数字框覆盖 1 秒以上的自定义值。
   canvas_ui.json 的 video.duration 会整份覆盖这里（applyUiSpec），这份只是
   接口没回来时的兜底，两处口径必须一致。`max` 只是滑轨默认刻度（不是提交上限），
   `clamp` 第二项为 null = 不设上限（2026-12-12 用户：「取消时长上限设置，有的
   需要大于15s」）。 */
let DURATION_UI = { min: 1, max: 30, step: 1, default: 5, options: [5, 10, 15], clamp: [1, null] };
/* 记住上一次选的时长：新建视频节点 / 新段直接沿用它，不用每次重填
   （2026-12-12 用户：「设置了一次以后还要再设置」）。补丁层（dock / 模型菜单）
   用 window.__h3.lastDuration / rememberDuration 读写同一份。 */
const LAST_DURATION_KEY = 'h3.lastDuration';
function rememberedDuration() {
  try {
    const v = Number(localStorage.getItem(LAST_DURATION_KEY));
    if (isFinite(v) && v > 0) return v;
  } catch (e) { /* 隐私模式：落回默认 */ }
  return Number(DURATION_UI.default) || 5;
}
function rememberDuration(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return;
  try { localStorage.setItem(LAST_DURATION_KEY, String(n)); } catch (e) { /* 同上 */ }
}

/* 默认工具（视频模板 / 音色模板 / 图片工具）也由接口给：这三处以前各有一份
 * 工作流文件名的副本，换默认模板要改好几个文件。 */
let VIDEO_TPL = '';
let VOICE_TPL = '';
/* 音色工具的门面（短名 / 全名）：面板胶囊要显示「这是哪个工具」，
 * 以前写死了 LongCat 3.5B，换成 Qwen3 之后那句话就成了假话。 */
let VOICE_TOOL = { label: '', short: '' };
let VOICE_SEED_MAX = 2147483647;
let VIDEO_SEED_MAX = 4294967295;

/* 图片节点的模型选择：全部是本地 ComfyUI 工作流
 * mode: t2i = 文生图，edit = 图生图（需要一张底图）
 *
 * 清单是空的，启动时 syncImageTools() 用 /api/canvas/resources/tools?class=image
 * 的目录条目填进来。参数落点见 app/gen_catalog.py 每个条目的 request 声明。 */
const IMAGE_MODELS = [];

/* 按 id 在目录里取条目：查不到就如实说查不到，绝不换成列表里的第一个。
 * 换成别的模型跑出来的产物会带着错的 modelKey 写进版本池，事后查不出是哪一步换的
 * （2026-11-29 用户口径：通用方案不按具体值兜底）。返回 {model, key, missing}：
 *   missing=true            → 节点上存着一个目录里没有的 id（下架 / 改过 id / 老画布）
 *   model=null, missing=false → 根本没指定（新建节点走默认） */
function modelByKey(list, key) {
  const id = String(key == null ? '' : key);
  if (!id) return { model: null, key: '', missing: false };
  const hit = (Array.isArray(list) ? list : []).find(m => m && m.key === id);
  return hit ? { model: hit, key: id, missing: false } : { model: null, key: id, missing: true };
}
/* 目录里没有这个 id 时的占位：label 用原值，卡片与角标照实说「目录里没有 X」，
 * 不要显示成另一个模型的名字 —— 那会让人以为选中的就是它。 */
function unknownModel(key) {
  const id = String(key == null ? '' : key);
  return { key: id, label: id, missing: true };
}
/* 取图片节点的模型：显式指定优先，没指定才用默认。指定了但目录里没有 → 返回
 * missing 占位（提交前会被挡住），不静默替换。 */
function pickImageModel(key) {
  const hit = modelByKey(IMAGE_MODELS, key);
  if (hit.missing) return unknownModel(hit.key);
  /* hardcode-ok: model 为 null 表示「节点上压根没指定」，走默认；「指定了但查不到」在上面已拦掉 */
  return hit.model || defaultImageModel();
}
function imageModelOf(n) {
  return pickImageModel(n && n.imageModel);
}
const isEditModel = m => !!m && m.mode === 'edit';
/* 要不要底图。目录下发的条目带 needsSource（来自工具 request 里的 source 落点），
   没有这个字段时按 mode 判断 —— 两种说法在这里收口，别处不再各猜各的。 */
function needsSourceOf(m) {
  if (!m) return false;
  return m.needsSource === undefined ? isEditModel(m) : !!m.needsSource;
}
function defaultImageModel() {
  return IMAGE_MODELS.find(m => m.default && !needsSourceOf(m))
    || IMAGE_MODELS.find(m => m.default)
    || IMAGE_MODELS.find(m => !needsSourceOf(m))
    || IMAGE_MODELS[0] || {};   // hardcode-ok: 清单没声明默认时才取首项，这里不存在「指定了 id 却查不到」
}
/* 编辑类工具的默认项：判据与 defaultImageModel 同一套，只是把「要不要底图」反过来。
   新建编辑节点、双击菜单都用它 —— 不写具体模型名，目录里换默认就自动跟着换。
   以前这里写死 'krea2-edit'，Krea2 内置模板退役后新节点一建出来就绑着下架 id。 */
function defaultEditImageModel() {
  const needs = IMAGE_MODELS.filter(m => m && needsSourceOf(m));
  return needs.find(m => m.defaultEdit) || needs.find(m => m.default) || needs[0] || {};
}
/* 换过一次模型就把该类型（t2i / i2i / 视频 / 音频）的默认跟着改掉：后端已经把槽位默认
   落进注册表，这里只同步手里的清单标记，下一个新建节点立刻用新默认，不用等刷新画布。 */
function noteDefault(slot, catalogId, workflow) {
  const id = String(catalogId || '');
  if (!id && !workflow) return;
  if (slot === 't2i' || slot === 'i2i') {
    IMAGE_MODELS.forEach(m => {
      const hit = !!id && String(m.catalogId || '') === id;
      if (slot === 't2i') m.default = hit;
      else m.defaultEdit = hit;
    });
    return;
  }
  if (slot === 'omniVideo' && workflow) VIDEO_TPL = String(workflow);
  if (slot === 'audio' && workflow) VOICE_TPL = String(workflow);
}
/* 节点此刻的资源状态（模式 / 工具 / 冲突）由服务端算一份：/api/canvas/resources/resolve，
 * 补丁层 canvas-node-standard.js 把它存在 __nodeStd 里。卡片上的字必须跟着它说 ——
 * 「模型能干什么」是一回事，「这个节点现在在干什么、缺什么」是另一回事，自己按模型
 * 再猜一遍就会打架（角标写「文生图」、卡上写「待编辑」）。 */
function resolvedOf(n) {
  const std = window.__nodeStd;
  if (!n || !std || std.off || typeof std.resourceOf !== 'function') return null;
  try { return std.resourceOf(n.id) || null; } catch (e) { return null; }
}
/* 图片节点空态文案，顺序是「能不能跑 → 缺什么 → 下一步该做什么」：
 * 选了只做编辑的模型又没接底图时，服务端算出来的是「文生图 + 工具不支持」，
 * 这时候在卡上写「待编辑 · 需一张底图」是自说自话；写「先接一张底图」才是能动的手。 */
function imageEmptyHint(n) {
  const res = resolvedOf(n);
  if (!res) return isEditModel(imageModelOf(n)) ? '待编辑 · 需一张底图' : '待生成图片';
  const ready = Number((res.refs && res.refs.ready && res.refs.ready.images) || 0) > 0;
  if (res.mode === 'edit') return ready ? '待编辑 · 底图已就绪' : '待编辑 · 需一张底图';
  const bad = (res.conflicts || []).some(c => c.code === 'tool_mode_unsupported');
  const modes = (res.tool && res.tool.modes) || [];
  const onlyEdit = modes.length > 0 && modes.every(m => m === 'edit' || m === 'i2i');
  if (bad && onlyEdit) return '先接一张底图 · 该模型只做编辑';
  if (bad) return '换一个模型 · 它不支持文生图';
  return '待生成图片';
}
/* 图片工具单一来源：/api/canvas/resources/tools?class=image。加一个图片工具 =
 * 目录加一条 + 声明 request，前端不用改：下拉、默认项、是否需要底图、能不能挂
 * 基座/LoRA 都按目录渲染。返回 false 表示目录没有可用条目 —— 这时候画布会报错，
 * 不再退回一份内置副本（副本改一次就和目录对不上一次）。 */
function applyImageTools(rows) {
  const list = [];
  const seen = new Set();
  (rows || []).forEach(r => {
    if (!r || !r.runnable || !r.workflow || !r.key) return;
    // 已接入的云端工作流可能和内置撞短名（都叫 krea2）：先到先得，别覆盖内置
    if (seen.has(r.key)) return;
    seen.add(r.key);
    const modes = Array.isArray(r.modes) ? r.modes : [];
    list.push({
      key: r.key, label: r.name || r.id, workflow: r.workflow,
      type: r.id, steps: Number(r.steps || 0),
      mode: (modes.indexOf('edit') >= 0 && modes.indexOf('t2i') < 0) ? 'edit' : 't2i',
      modes, needsSource: !!r.needs_source,
      // 契约声明了 batch_size → 张数一次进工作流；没声明 → 仍按老口径循环出图
      batchSupported: !!r.batch_supported,
      catalogId: r.id, default: !!r.default, defaultEdit: !!r.edit_default, fromCatalog: true,
      // 4K 等档位是否超出模型声明能力（WxH → over_cap）：与应用页同一份数据层口径
      sizeOverCap: r.size_over_cap || {},
      // 能不能挂基座 / LoRA 由目录的 request.base_lora 决定，前端不再按短名分支
      baseLora: !!r.base_lora, baseLoraMatch: r.base_lora_match || {}
    });
  });
  if (!list.length) return false;
  IMAGE_MODELS.splice(0, IMAGE_MODELS.length, ...list);
  return true;
}
async function syncImageTools() {
  try {
    const res = await jsonFetch('/api/canvas/resources/tools', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ class: 'image' })
    });
    return applyImageTools(res && res.ok ? res.tools : []);
  } catch (e) {
    return false;
  }
}

/* 本地 ComfyUI 的基座（UNET）/ LoRA 候选：首次从 object_info 枚举约 3-5 秒，随后走服务端 60 秒缓存 */
let comfyUnetOptions = null;
let comfyLoraOptions = null;
let comfyOptionsLoading = false;
/* 基座 / LoRA 写进哪个节点号，是「这个工具」的事，声明在目录的 request.base_lora
 * 里，由服务端组装时应用。前端只负责把用户选的基座 / LoRA 写进节点字段。 */
function supportsBaseLora(model) {
  return !!model && !!model.baseLora;
}
function shortModelName(v) {
  return String(v || '').split(/[\\/]/).pop().replace(/\.(safetensors|ckpt|pt|bin)$/i, '');
}
/* 不同模型族只列自家基座 / LoRA，避免把 Krea2 的 LoRA 挂到 Qwen 上。
 * 「哪个族的模型配哪个族的权重」是目录里 base_lora.match 声明的正则，
 * 前端不再按短名前缀猜。 */
function baseLoraCandidates(model) {
  const match = (model && model.baseLoraMatch) || {};
  const unetRe = match.unet ? new RegExp(match.unet, 'i') : null;
  const loraRe = match.lora ? new RegExp(match.lora, 'i') : null;
  return {
    unet: (comfyUnetOptions || []).filter(v => (unetRe ? unetRe.test(v) : true)),
    lora: (comfyLoraOptions || []).filter(v => (loraRe ? loraRe.test(v) : true))
  };
}
function loadComfyImageOptions() {
  if (comfyOptionsLoading) return;
  if (comfyUnetOptions && comfyLoraOptions) return;
  comfyOptionsLoading = true;
  Promise.all([
    fetch('/api/comfy-options?class_type=UNETLoader&input_name=unet_name').then(r => r.json()).catch(() => ({})),
    fetch('/api/comfy-options?class_type=LoraLoader&input_name=lora_name').then(r => r.json()).catch(() => ({}))
  ]).then(([unet, lora]) => {
    comfyUnetOptions = unet.options || [];
    comfyLoraOptions = lora.options || [];
    const pop = $('#popover');
    const cur = nodeById(state.panelId);
    if (pop && !pop.hidden && cur && cardKind(cur) === 'image') renderPopover(cur);
  }).finally(() => { comfyOptionsLoading = false; });
}

/* 视频模板清单：以前是 5 条写死的 {name, short, label, title}，和 gen_catalog 的
 * h3/* 条目是同一批东西的副本。现在从 /api/gen/models/presets 取本地工作流，
 * 短名与说明也由目录给（`short` / `note`）。 */
let H3_VIDEO_WORKFLOWS = [];
let videoToolsLoading = null;
async function loadVideoTools() {
  if (H3_VIDEO_WORKFLOWS.length) return H3_VIDEO_WORKFLOWS;
  if (videoToolsLoading) return videoToolsLoading;
  videoToolsLoading = (async () => {
    try {
      const res = await jsonFetch('/api/gen/models/presets');
      const rows = [];
      const seen = new Set();
      ((res && res.groups) || []).forEach(g => (g.models || []).forEach(m => {
        if (!m || !m.workflow || !m.local || seen.has(m.workflow)) return;
        seen.add(m.workflow);
        rows.push({ name: m.workflow, short: m.short || m.label || '', label: m.label || m.workflow,
                    title: m.description || '', id: m.id || '', purpose: m.purpose || '' });
      }));
      if (rows.length) H3_VIDEO_WORKFLOWS = rows;
      else toast('视频模板清单是空的：目录里没有可本地执行的工作流', true);
    } catch (e) {
      toast('取视频模板清单失败：' + e.message, true);
    } finally {
      videoToolsLoading = null;
    }
    return H3_VIDEO_WORKFLOWS;
  })();
  return videoToolsLoading;
}

/* 面板形态数据：画幅、清晰度档、尺寸档、分类、布局、默认工具、参考槽上限。
 * 接口不可用就明确报错 —— 这些值没有本地副本。 */
let UI_SPEC = null;
async function loadUiSpec() {
  if (UI_SPEC) return UI_SPEC;
  const spec = await jsonFetch('/api/canvas/resources/ui');
  applyUiSpec(spec || {});
  UI_SPEC = spec || {};
  return UI_SPEC;
}
function applyUiSpec(spec) {
  const aspects = Array.isArray(spec.aspects) ? spec.aspects : [];
  ASPECTS = aspects.map(a => a.value);
  ASPECT_LABEL = {};
  ASPECT_ICON = {};
  aspects.forEach(a => { ASPECT_LABEL[a.value] = a.label; ASPECT_ICON[a.value] = a.icon || [28, 16]; });
  MP_OPTIONS = (spec.megapixels || []).map(o => ({ v: Number(o.value), t: o.label || String(o.value),
                                                    d: !!o.default }));
  /* 只认 spec 标了 default 的那一档；没标就 0.7，**不回退到第一档**——
     档位顺序是给人看的（从低到高），不该顺手决定默认画质。 */
  MP_DEFAULT = (MP_OPTIONS.find(o => o.d) || {}).v || 0.7;
  IMG_OPTIONS = (spec.image_long_edges || []).map(o => ({ v: String(o.value), t: o.label || String(o.value) }));
  IMG_COUNTS = (spec.image_counts && spec.image_counts.length) ? spec.image_counts : [1];
  if (spec.duration) DURATION_UI = { ...DURATION_UI, ...spec.duration };
  if (spec.fps) H3_FPS = Number(spec.fps) || H3_FPS;
  const refs = spec.refs || {};
  MAX_REF_IMAGE = Number(refs.images || 0);
  MAX_REF_VIDEO = Number(refs.videos || 0);
  MAX_REF_AUDIO = Number(refs.audios || 0);
  MAX_REF_TOTAL = MAX_REF_IMAGE + MAX_REF_VIDEO + MAX_REF_AUDIO;
  // 图片面板的画幅排列只影响顺序，取值仍然来自契约
  IMAGE_ASPECTS = (Array.isArray(spec.image_aspects) && spec.image_aspects.length)
    ? spec.image_aspects.slice() : ASPECTS.slice();
  const defaults = spec.defaults || {};
  if (defaults.video && defaults.video.workflow) VIDEO_TPL = defaults.video.workflow;
  if (defaults.audio && defaults.audio.workflow) VOICE_TPL = defaults.audio.workflow;
  VOICE_TOOL = { label: String((defaults.audio || {}).label || ''),
                 short: String((defaults.audio || {}).short || '') };
  const seedMax = spec.seed_max || {};
  if (seedMax.audio) VOICE_SEED_MAX = Number(seedMax.audio);
  if (seedMax.video) VIDEO_SEED_MAX = Number(seedMax.video);
  if (Array.isArray(spec.node_categories) && spec.node_categories.length) {
    NODE_CATEGORIES.splice(0, NODE_CATEGORIES.length,
      ...spec.node_categories.map(c => ({ key: c.key, label: c.label, color: c.color })));
    CATEGORY_MAP = NODE_CATEGORIES.reduce((m, c) => { m[c.key] = c; return m; }, {});
  }
  if (Array.isArray(spec.layout_presets) && spec.layout_presets.length) {
    LAYOUT_PRESETS.splice(0, LAYOUT_PRESETS.length,
      ...spec.layout_presets.map(p => ({ key: p.key, name: p.name, tip: p.tip })));
  }
}
let h3WorkflowCache = null;
async function h3WorkflowList() {
  if (h3WorkflowCache) return h3WorkflowCache;
  await loadVideoTools();
  let names = [];
  try {
    const d = await jsonFetch('/api/workflows');
    names = (d.workflows || []).map(w => w.name || '');
  } catch (e) { }
  h3WorkflowCache = H3_VIDEO_WORKFLOWS.filter(w => !names.length || names.includes(w.name));
  // 一个都没有就返回空：调用方按空清单提示，别硬塞一个可能不存在的模板
  return h3WorkflowCache;
}
function shortWorkflowLabel(w) {
  const raw = String(w.title || w.name || '');
  const m = raw.match(/FXN-[A-Z0-9-]+[^（(]*/);
  if (m) return m[0].trim();
  return raw.replace(/^canvas\//, '').replace(/\.json$/, '');
}

const SIX_SECTION = `subject_definitions:
<Subject 1>（角色名）：外貌、年龄、发型、服装、体态与标志物。
<Subject 2>（角色名）：同上；没有第二主体就删掉这一行。

summary:
一句话：任务类型 + 主体锁定 + 镜头流。

retention_analysis:
<Subject 1>（出现在 [镜头 1]、[镜头 2]）：完全保留 - 哪些特征必须跨镜一致。
<Subject 2>（出现在 [镜头 2]）：完全保留 - ...

detailed_description:
镜头 1（0.0–2.5s）：景别、机位、人物动作、场景细节、光线。
镜头 2（2.5–5.0s）：...

overall_soundscape:
环境声、动作音效、对白与语气，按时间顺序写。

non_diegetic_music:
无配乐，或写明乐器、节奏、情绪与进出点。`;

/* ---------------------------------- 工具 ---------------------------------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
/* 节点/连线 ID 一律 UUIDv4（保留 `img_` 这类前缀便于肉眼认类型）。
 * 旧实现是「时间戳 36 进制 + 4 位随机」：同一毫秒里连造十几个节点时时间戳全同，
 * 只剩 36^4 的碰撞空间 —— 2026-11-22 真撞出过同 ID 两条节点，画布上表现为
 * 「卡片在一处、端口在另一处」的断头线。randomUUID 要安全上下文（localhost 有、
 * 局域网 IP 走 HTTP 没有），所以留一条 getRandomValues 的退路。 */
const uuid4 = () => {
  const c = window.crypto || {};
  if (typeof c.randomUUID === 'function') return c.randomUUID().replace(/-/g, '');
  const b = new Uint8Array(16);
  if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
};
const uid = p => (p ? p + '_' : '') + uuid4();
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', !!isErr);
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), isErr ? 4200 : 2200);
}

/* 默认请求超时。**必须存在**：boot() 是串行 await，浏览器侧任何一个请求被挂住
 * （连接池被视频 range 占满、杀软/代理拦截、服务半死）都会让页面永久停在
 * 「载入中… 同步画布…」，而且因为 fetch 不 reject，连 catch 都进不去 —— 表现就是
 * 「画布加载中」无限转。超时把这种情况变成可 catch 的失败，boot 才能给出可见提示。
 * 可覆盖：window.__apiTimeoutMs，或每次调用传 opt.timeoutMs。 */
const API_TIMEOUT_MS = Number(window.__apiTimeoutMs) || 20000;
async function jsonFetch(url, opt = {}) {
  const ms = Number(opt.timeoutMs) > 0 ? Number(opt.timeoutMs) : API_TIMEOUT_MS;
  /* 调用方自己给了 signal 就不抢：那是有意取消（例如切画布），不该被超时掩盖 */
  const ctl = (opt.signal || typeof AbortController === 'undefined') ? null : new AbortController();
  const timer = ctl ? setTimeout(() => ctl.abort(), ms) : null;
  const init = ctl ? { ...opt, signal: ctl.signal } : opt;
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError' && ctl) {
      const t = new Error(`请求超时 ${Math.round(ms / 1000)}s：${url}`);
      t.timeout = true;
      throw t;
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = typeof d.detail === 'string' ? d.detail : JSON.stringify(d.detail || d); } catch (_) { }
    const err = new Error(detail || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/* ---------------------------------- 状态 ---------------------------------- */
const state = {
  canvas: null,
  nodes: [],
  connections: [],
  title: '',
  view: { x: 90, y: 90, s: 1 },
  selId: '',
  panelId: '',
  segId: '',
  wireSel: '',
  imgIndex: {},          // nodeId -> 当前显示第几张
  running: {},           // nodeId -> { startedAt }
  dirty: false,
  saving: false,
  baseUpdatedAt: 0,
  // 左侧节点列表的类型筛选（all / video / image / audio / text），记住上次选择
  sideFilter: (() => {
    try {
      const v = localStorage.getItem('h3.sideFilter');
      return ['all', 'video', 'image', 'audio', 'text'].includes(v) ? v : 'all';
    } catch (e) { return 'all'; }
  })()
};

const nodeById = id => state.nodes.find(n => id && n.id === id);
/* 同 ID 两条节点是数据事故：renderNodes() 用 getElementById 复用同一个 DOM（后者覆盖
 * 前者），而连线端口走 nodeById() 的 find（永远第一条），两边算出来的坐标不一致 ——
 * 卡片被搬到一处、端口留在另一处，画面上就剩「一个端口 + 一根线」的断头。
 * 载入时按 ID 合并，保留第一次出现的那条（与 nodeById 的语义一致），合并后端口、
 * 卡片、下游解析全指同一个位置。 */
function dedupeNodeIds(list) {
  const seen = new Set();
  const nodes = [];
  for (const n of list) {
    const id = n && n.id;
    if (!id) { nodes.push(n); continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    nodes.push(n);
  }
  return { nodes, dropped: list.length - nodes.length };
}
const isGen = n => !!n && ['minimax', 'comfy', 'video', 'generator', 'rh', 'voice'].includes(n.type);
const isVideoGen = n => !!n && (n.type === 'minimax');
const isVoiceGen = n => !!n && (n.type === 'voice');
const connFrom = id => state.connections.filter(c => c.from === id);
const connTo = id => state.connections.filter(c => c.to === id);

/* 节点 vs 素材（用户 2026-11-08 口径：上传的图片/音频/视频是素材，由提示词生成的才是节点）。
   n.nodeKind：'asset'=素材 / 'gen'=生成节点 / 空=老数据，走启发式推断（migrateNodeKinds 会补写落盘）。
   判定优先级：显式 nodeKind > 结构特征（图片生成节点必有 imageModel / prompt / history）。 */
function nodeKindOf(n) {
  if (!n) return '';
  if (n.nodeKind === 'asset' || n.nodeKind === 'gen') return n.nodeKind;
  if (n.type === 'minimax' || n.type === 'voice' || n.type === 'prompt') return 'gen';
  if (n.type === 'output') return 'asset';
  /* type:'image'：有生成语义字段的是生成节点，只装媒体的是素材 */
  if (n.imageModel || String(n.prompt || '').trim() || (Array.isArray(n.history) && n.history.length)) return 'gen';
  if (Array.isArray(n.images) && n.images.length) return 'asset';
  return 'gen';   // 空的 image 卡按「待生成的节点」看待（右键新建图片生成就是这个形状）
}
const isAssetNode = n => nodeKindOf(n) === 'asset';

