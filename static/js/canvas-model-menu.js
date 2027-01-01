/* 画布补丁：让三类生成节点都能调用「已接入的模型」（模型接入页导入的 ComfyUI
 * 工作流、云端模型、内置 H3 引擎），并且能用上模型在设计器里开放的参数。
 *
 * 不动 h3-canvas.js 的提交逻辑，只做三层：
 *   1. 面板工具条多一枚「接入模型」胶囊：按当前节点类型（视频/图片/语音）列出
 *      /api/gen/models 里对应 output_kind 的模型。选中写节点字段 `n.customModel`，
 *      随画布正常落盘、导出导入都带着走。
 *   2. 面板里注入「模型参数」区：模型契约开放了什么就渲染什么（含 c_ 自定义变量）。
 *      显式填过的值存 `n.customParams`，留空就是「跟随画布 / 按模板默认」。
 *   3. 包一层 window.fetch：POST /api/canvas-comfy-tasks 时，若 snapshot.node_id 的
 *      节点有 customModel，就把请求改写成 POST /api/gen/tasks——提示词、种子、时长、
 *      画幅、宽高、参考素材按契约声明映射，模型不认识的参数一个都不传。
 *
 * 为什么按「契约声明」取值而不是写死节点号：导入的工作流节点号千变万化，写死
 * 129/132/115 只对内置 H3 成立。这里有值来源表（SOURCES），但只有模型声明了同名
 * 参数才取值；声明里没有的，说明这个模型不吃这个参数，硬塞只会 400。
 *
 * 范围：视频镜头（type=minimax）、图片生成（type=image 且非素材）、语音（type=voice）。
 * 素材节点、提示词节点不显示胶囊。清除选择 = 菜单里点「恢复内置模板」；
 * 关掉补丁 = window.__canvasModelMenu.off = true。
 */
(function () {
  'use strict';

  var LEGACY = '/api/canvas-comfy-tasks';
  var NARROW = '/api/gen/tasks';
  var state = {
    models: [], off: false, open: false, loading: false,
    renderedFor: '', paramsBusy: false,
    /* 菜单内的视图状态：搜索词、模态页签、收藏（星标）——都只活在这次打开里，
       收藏落 localStorage，刷新后还在。 */
    q: '', tab: '', fav: [],
    /* 「系列卡」的展开状态：key = 标签里「｜」前的同名前缀（Qwen2.1 Turbo 九步）。
       没记过的按「当前节点是不是就在这个系列里」决定，选中的那个系列默认摊开。 */
    series: {},
    /* 「需要参考图」分组的展开状态：默认收起，点标题展开；搜到东西时强制摊开。
       当前选中的模型恰好在这一组里时也摊开，免得「明明选了它却看不见」。 */
    fold: {},
    /* 全局默认渠道：节点不单独指定模型时，就是它在跑（渠道页统一改）。
       菜单第一行要把这个名字写出来，否则「恢复内置模板」到底跑在哪台机器上没人知道。 */
    channelDefault: '', channelProtocol: '', channelLoading: null,
    /* 渠道 id → 名字：菜单头部要写「这个节点现在跑在哪」，只存默认那一条不够
       （节点钉的是仙云宫-1，头里却写全局默认，用户会以为钉的没生效）。 */
    channelNames: {},
    /* 外部 API 厂商 id → 显示名：目录里 provider_label 是 `a2afans` 这种裸 id，
       给人看的是「A2A Fans」。这一层的唯一用途就是别再让裸 id 出现在界面上。 */
    vendorOf: {}, vendorLoading: null,
    /* 任务号 → 提交它的节点/模型：失败时要能说「是哪条渠道、哪个节点」，
       也只对远程渠道提供降级。超过 40 条自动丢最老的。 */
    taskOf: {}
  };
  window.__canvasModelMenu = state;

  var FAV_KEY = 'canvasModelFav.v1';
  var KIND_LABEL = { video: '视频', image: '图片', audio: '音频' };
  /* 模态页签：节点产物决定「能看到哪几页」——视频节点只留视频/多模态，
     图片节点只留图片/多模态（2026-11-25 用户口径：跨模态模型禁止互选）。
     multimodal 单列，因为它同时吃图/视频/文本，塞进任何一页都会被误解。 */
  var TAB_ORDER = ['video', 'image', 'audio', 'multimodal'];
  var TAB_LABEL = { video: '视频生成', image: '图片生成', audio: '音频生成',
                    multimodal: '多模态' };

  var SOURCE_LABEL = { h3: '内置', 'comfy-local': '本地', runninghub: '云端' };
  // 统一来源口径：与 /api/gen/models 的 source_kind 一致
  var SOURCE_KIND_LABEL = { builtin: '内置', local: '本地', imported: '已接入',
                            cloud: '云端', browser: '本机浏览器', external: '外部 API' };
  var CAP_LABEL = { image: '图片', video: '视频', text: '文本', audio: '音频', multimodal: '多模态' };
  function sourceText(model) {
    /* 插件包封装的应用单独成组：来源一眼可辨，插件停用后这组会整组消失 */
    if (model.owner_appid) return '插件应用';
    if (model.promoted) return '内置';
    var sk = String(model.source_kind || '');
    if (SOURCE_KIND_LABEL[sk]) return SOURCE_KIND_LABEL[sk];
    if (String(model.id || '').indexOf('custom/') === 0) return '已接入';
    return SOURCE_LABEL[model.provider] || model.provider_label || model.provider || '模型';
  }
  function costText(est) {
    if (!est || !isFinite(Number(est.amount))) return '';
    var cur = String(est.currency || '').toUpperCase();
    var sym = cur === 'CNY' ? '¥' : cur === 'USD' ? '$' : (cur ? cur + ' ' : '');
    var num = Number(est.amount);
    var text = String(Math.round(num * 1000000) / 1000000);
    var unit = String(est.unit || '').trim();
    return '≈ ' + sym + text + (unit ? ' / ' + unit : '');
  }
  function billingText(model) {
    var b = String(model.billing || '');
    if (b === 'free') return '免费';
    if (b === 'credits') {
      var est = costText(model.cost_estimate);
      if (est) return model.credit_hint ? (est + ' · ' + model.credit_hint) : est;
      return model.credit_hint ? ('≈ ' + model.credit_hint) : '按次计费';
    }
    return '';
  }

  /* ------------------------- 收藏 / 渠道 / 可用性 ------------------------- */

  /* 星标只存 id：模型改名、换封面都不影响；重装后 id 一样就还在常用里。 */
  function loadFav() {
    try {
      var raw = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw.filter(function (x) { return typeof x === 'string' && x; }).slice(0, 40);
    } catch (err) { return []; }
  }

  function saveFav() {
    try { localStorage.setItem(FAV_KEY, JSON.stringify(state.fav.slice(0, 40))); }
    catch (err) { /* 隐私模式禁写：收藏只在本次会话有效，不影响选模型 */ }
  }

  function hasFav(id) { return state.fav.indexOf(String(id)) >= 0; }

  function toggleFav(id) {
    id = String(id || '');
    if (!id) return;
    var at = state.fav.indexOf(id);
    if (at >= 0) state.fav.splice(at, 1);
    else state.fav.unshift(id);
    saveFav();
  }

  /* 渠道三件事一句话说完：跑在哪、要不要钱、现在能不能跑。
     以前只有「需配置」一处提示，用户点了外部 API 才知道余额/密钥有问题。
     外部模型标的是**厂商名**，不是笼统的「外部 API」：画布上执行渠道那颗
     pill 写的就是这个名字，两处对不上时用户会以为换了模型渠道没跟着走。 */
  function channelOf(model) {
    if (model.owner_appid) return { key: 'plugin', label: '插件', tag: 'cmm-src-plugin' };
    /* 转内置的导入模型和原生模板一样，产出的东西没有区别，标「内置」而不是「已接入」 */
    if (model.promoted) return { key: 'local', label: '内置', tag: 'cmm-src-local' };
    var sk = String(model.source_kind || '');
    /* browser = 跑在用户自己浏览器里的渠道（豆包）：没有接口地址，不是「外部 API」 */
    if (sk === 'external' || sk === 'browser') {
      var vm = String(model.provider || '');
      /* 目录已经算好的品牌名优先：豆包这类「不是 HTTP 连接」的渠道在厂商清单里
         没有连接记录，只查 state.vendorOf 会显示成「外部 API」，用户认不出是谁。 */
      var vn = (vm && state.vendorOf[vm]) || String(model.vendor_label || '');
      return { key: 'external', label: vn || '外部 API', tag: 'cmm-src-external' };
    }
    if (sk === 'cloud') return { key: 'cloud', label: '云端', tag: 'cmm-src-cloud' };
    if (sk === 'builtin') return { key: 'local', label: '内置', tag: 'cmm-src-local' };
    if (sk === 'local' || sk === 'imported') return { key: 'local', label: '本地', tag: 'cmm-src-local' };
    return { key: 'local', label: sourceText(model), tag: 'cmm-src-local' };
  }

  /* 不可用要有具体原因：置灰却不说为什么，用户只会反复点。 */
  function availOf(model) {
    if (model.enabled === false) return { ok: false, why: '已停用' };
    if (model.available === false) {
      return { ok: false, why: '需自备模型映射' };
    }
    if (model.needs_config) return { ok: false, why: '密钥未配' };
    return { ok: true, why: '' };
  }

  /* 模型声明的输入槽（inputs.images / videos / audios）→ 它能吃哪些素材。
     这是「有图就推荐吃图的模型」唯一靠得住的依据，不靠名字猜 t2v/i2v。 */
  function acceptsOf(model) {
    var inputs = model.inputs || {};
    var out = [];
    ['images', 'videos', 'audios'].forEach(function (bucket) {
      var row = inputs[bucket];
      if (!row) return;
      var max = Number(row.max || (row.slots || []).length || 0);
      if (max > 0) out.push({ kind: bucket.slice(0, -1), max: max, label: row.label || '' });
    });
    return out;
  }

  /* 节点上游已经连了什么（图/视频/音频）。连了图就该优先推能吃图的模型。 */
  function upstreamOf(node) {
    try {
      if (window.__h3 && window.__h3.upstreamMedia && node) {
        var up = window.__h3.upstreamMedia(node.id);
        return { image: (up.images || []).length, video: (up.videos || []).length,
                 audio: (up.audios || []).length };
      }
    } catch (err) { /* 拿不到上游就按「纯文本」推荐，不阻塞菜单 */ }
    return { image: 0, video: 0, audio: 0 };
  }

  /* 是否必须带参考图才能跑：目录的 capabilities.ops 已经写了文生 vs 图生
     （image.t2i / video.t2v 能空手生成，image.edit / i2v / flf2v / r2v 必须带素材）。
     不能只看 inputs：KREA2 人物资产流声明了 5 张参考槽，但 ops 是 image.t2i，
     它属于「可带图」而不是「没图跑不了」，不该被折叠。ops 缺失的老模板才按 inputs 猜。 */
  function needsRefOf(model) {
    var caps = (model && model.capabilities) || {};
    var ops = (caps.ops || []).map(function (x) { return String(x); });
    var inputs = (model && model.inputs) || {};
    var meta = null;
    try { meta = (window.TingyinUI2 && window.TingyinUI2.asset) ? window.TingyinUI2.asset(model.id) : null; } catch (e) {}
    var mode = String((meta && meta.mode) || '');
    var brief = [model.id, model.label, (model.tags || []).join(' ')].join(' ').toLowerCase();
    var derived = model.ops_declared === false || model.ops_source === 'derived' ||
      caps.ops_source === 'derived';
    /* 必填底图（局部重绘/移除/扩图等）或任务模式明摆着要底图，不能空手跑：
       目录对派生 ops 也会塞一个 image.t2i，不能只看 ops 就放行。 */
    if (inputs.images && inputs.images.required) return true;
    if (mode === 'image.inpaint' || mode === 'image.outpaint') return true;
    if (derived && /编辑|重绘|移除|扩图|蒙版|inpaint|outpaint|erase|remove|edit/.test(brief) &&
        !/图片生成|生图|文生|t2i/.test(brief)) return true;
    /* 文生图 / 文生视频 / 文生音乐（audio.ttm）都是文本进、空手就能跑；
       音频模型按实际音频槽区分：音色设计 / 纯配音没有参考音频槽可以空手跑，
       音色克隆（含 source_audio 槽或必填音频）没有参考音频跑不了，归「必须带素材」。 */
    if (ops.some(function (op) { return /\.(t2i|t2v|ttm)$/.test(op); })) return false;
    if (ops.every(function (op) { return op === 'audio.tts'; }) && ops.length) {
      if (/voicedesign|voice[-_ ]?design|音色设计/.test(brief)) return false;
      var audIn = inputs.audios || {};
      var audMax = Number(audIn.max || (audIn.slots && audIn.slots.length) || 0) || 0;
      if (audIn.required || (audIn.slots || []).indexOf('source_audio') >= 0 ||
          /voiceclone|voice[-_ ]?clone|clone|克隆/.test(brief)) return true;
      return audMax > 0 && acceptsOf(model).some(function (r) { return r.kind === 'audio'; });
    }
    if (ops.length) return true;
    return acceptsOf(model).length > 0;
  }

  /* 排序分：连了素材时「能吃掉」+2、吃不了 -1；没连素材时反过来——
     t2i/t2v 模型 +2（现在就能生成），必须带素材的 -1。
     旧版无素材时所有模型都算 0 分，「推荐」组永远空、一堆模型全堆「其余模型」。 */
  function fitScore(model, up) {
    var accepts = acceptsOf(model).map(function (row) { return row.kind; });
    var score = 0, hasUp = false;
    ['image', 'video', 'audio'].forEach(function (kind) {
      if (!up[kind]) return;
      hasUp = true;
      score += (accepts.indexOf(kind) >= 0) ? 2 : -1;
    });
    if (!hasUp) return needsRefOf(model) ? -1 : 2;
    return score;
  }

  function capOf(model) {
    var cap = String(model.capability || '').toLowerCase();
    if (cap) return cap;
    return String(model.output_kind || model.mode || 'image');
  }

  /* 节点能不能吃这个模型的产物。kind 为空（没选中生成节点）才不收窄；
     multimodal 是目录里同时兼容多种产物的条目，两边都留。
     这层判定同时管页签计数、搜索、星标和点选，避免只把异类置灰却还能点进去。 */
  function fitsKind(model, kind) {
    if (!kind) return true;
    var cap = capOf(model);
    /* 多模态条目两边都留（AGENTS 14 的既有口径，先短路，行为不变）。 */
    if (cap === 'multimodal') return true;
    /* 多产物模型：后端给的 `outputs`（产物模态）才是权威清单——勾了「图片＋视频」
       的模型两页都能选，只勾一个就只进那一页。拿主产物 `capability` 单值判，
       用户勾的第二项会被静默吞掉，菜单里看不到它。 */
    var outs = (Array.isArray(model.outputs) && model.outputs.length) ? model.outputs
      : ((Array.isArray(model.kinds) && model.kinds.length) ? model.kinds : null);
    if (outs) return outs.indexOf(kind) >= 0;
    return cap === kind;
  }

  /* 素材类参数归上传区，不在参数表单里再渲染一个输入框。
     negative_prompt 不在其列：它是文本参数，画布也没有对应的输入框，
     挡在这里等于让用户永远调不了它（MOSS 这类模板把它当正经旋钮）。 */
  var MEDIA_TYPES = ['image', 'audio', 'video', 'file', 'slot'];
  var MEDIA_NAMES = ['prompt', 'source_audio', 'drive_audio',
    'input_image', 'source_video', 'context_video', 'first_frame', 'last_frame'];

  function nodeById(id) {
    try {
      return (window.__h3 && window.__h3.nodeById) ? window.__h3.nodeById(id) : null;
    } catch (err) { return null; }
  }

  /* dock 接管后 panelId 会被清空，但选中的节点还在 state.selId 上：
     两处都认，胶囊和菜单才不至于「点了节点却弹出空菜单」。 */
  function currentNode() {
    try {
      var st = window.__h3 && window.__h3.state;
      if (!st) return null;
      return nodeById(st.panelId || st.selId || '');
    } catch (err) { return null; }
  }

  function modelOf(id) {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === id) return state.models[i];
    }
    return null;
  }

  /* 节点类型 → 产物类型。素材节点也是 type=image，但它不该有「接入模型」。 */
  function kindOf(node) {
    if (!node) return '';
    if (node.type === 'minimax') return 'video';
    if (node.type === 'voice') return 'audio';
    if (node.type !== 'image') return '';
    try {
      if (window.__h3 && window.__h3.isAssetNode && window.__h3.isAssetNode(node)) return '';
    } catch (err) { /* 判定失败按生成节点处理，宁可多显示一个入口 */ }
    return 'image';
  }

  function customModelOf(node) {
    var cm = node && node.customModel;
    return (cm && cm.id) ? cm : null;
  }

  /* 内置 / 本地导入的工作流不是「外部模型」：画布本来就有一条原生通道（n.workflow），
     选它只该换掉工作流字段。一旦写成 customModel，参数条就会整排让位
     （只剩「⚒ 名称 · 参数(3)」），用户切完模板发现「比例 · 清晰度 · 时长」不见了。 */
  function isLocalTool(model) {
    if (!model || !model.workflow || model.owner_appid) return false;
    var sk = String(model.source_kind || '');
    return sk === 'builtin' || sk === 'local' || sk === 'imported';
  }

  /* 节点此刻跑的模型挂不挂得了自定义 LoRA：只有本地 ComfyUI 工作流（内置模板 /
     导入模板 / 本地 AI 应用 / H3 引擎）才有本地权重，豆包与厂商连接那边没有这回事。
     口径与后端 gen_resolutions.LOCAL_PROVIDERS 同源；「跟着默认模板跑」的节点
     （modelForNode 查不到条目）跑的也是本地模板，保持有入口。
     为什么由这里判而不是 lora-picker 自己判：只有本文件认得「节点此刻真正会跑
     哪条目录条目」（customModel / workflow / imageModel 三处反查同一口径）。 */
  function loraAllowed(node) {
    /* 长视频节点只跑本机 H3 模板（多参 / 口型 / 锚点接续），不参与云端厂商通道 */
    if (node && String(node.type) === 'longform') return true;
    var model = modelForNode(node);
    if (!model) return true;
    if (independent(model)) return false;
    var provider = String(model.provider || '');
    if (provider === 'h3' || provider === 'comfy-local') return true;
    var sk = String(model.source_kind || '');
    return sk === 'builtin' || sk === 'local' || sk === 'imported';
  }

  /* 节点当前跑的是哪条目录条目：自定义模型优先，其次是原生 workflow 命中的本地模板。
     返回 '' 表示「跟随全局默认」，菜单第一行才高亮。
     工具类（重绘/移除/扩图/超分）不算「选了模型」—— 它们不进下拉，
     节点上是工具跑出的产物时按「跟随默认」显示。 */
  function currentIdOf(node) {
    var cm = customModelOf(node);
    if (cm) return cm.id;
    var wf = String((node && node.workflow) || '');
    if (!wf) {
      /* 图片节点的「当前模型」还可能只写在 imageModel 上（底栏 pill 读的就是它）。
         老画布（Krea2 时代）只有 imageModel、没有 workflow：菜单以前只看
         workflow / customModel，会显示成「跟随默认」，与 pill 各说各话。
         这里按 imageModel 反查目录，命中才算当前；查不到返回空，由菜单如实报缺。 */
      var im = String((node && node.type === 'image' && node.imageModel) || '');
      if (!im) return '';
      var imHit = null;
      state.models.forEach(function (m) {
        if (!imHit && !m.tool && imageModelKeyOf(m.id) === im) imHit = m;
      });
      return imHit ? imHit.id : '';
    }
    var hit = null;
    state.models.forEach(function (m) {
      if (!hit && !m.tool && isLocalTool(m) && String(m.workflow || '') === wf) hit = m;
    });
    return hit ? hit.id : '';
  }

  /* 节点此刻真正在跑的那条目录条目 —— 不区分「接入了模型」还是「选了内置模板」。
     参数区、参数条、能力面都以它为准：内置模板也是模板，它的 seed / LoRA 权重
     一样该有入口，不能因为走的是 n.workflow 通道就把参数区整块关掉。 */
  function modelForNode(node) {
    var cm = customModelOf(node);
    if (cm) {
      var byId = modelOf(cm.id);
      if (byId) return byId;
    }
    var wf = String((node && node.workflow) || '');
    if (!wf && kindOf(node) === 'video') {
      /* 没显式选过模板的视频节点跑的是全局默认：参数条显示的就是它，
         参数区也得是它，否则「看着 A、调的是空」。 */
      try { wf = String((window.__h3.defaults() || {}).video || ''); } catch (err) { /* 规格没到就按无模型处理 */ }
    }
    if (!wf) {
      /* 图片节点还可能只写了 imageModel（老画布、以及刚 addImageGenNode 出来的节点：
         建节点时只落 imageModel，要等用户在菜单里选一次才补 workflow）。执行时模板
         本来也是按 imageModel 挑的，反查到的就是真正要跑的那条 —— 这里以前直接
         return null，于是这类节点连参数区都没有（LoRA 也就没有入口），选过一次模型
         之后又突然整块冒出来。与 currentIdOf 同一口径。 */
      var curId = currentIdOf(node);
      return curId ? modelOf(curId) : null;
    }
    var hit = null;
    state.models.forEach(function (m) {
      if (!hit && isLocalTool(m) && String(m.workflow || '') === wf) hit = m;
    });
    return hit;
  }

  /* 契约变量名 → 画布值名（values 里叫 duration，契约里叫 duration_seconds）。
     只有这一个例外，其余同名；写在映射表里比散落各处的字符串判断好查。 */
  var VAR_TO_VALUE = { duration_seconds: 'duration' };

  /* ---------------- 声明式参数（没有工作流落点的模型） ----------------
     浏览器渠道（豆包）这类模型：目录 params 里写清了 options / min / max，可
     request.params 一个落点都没有（本来就没有工作流文件）。它们的参数条**不能**
     套画布 H3 那套档位表 —— 网页只认 4–15 秒、7 种比例，摆出 5/10/15、1–30 和
     2:3 就是假旋钮（2026-12-01 用户：「豆包是有参数的呀，你不支持吗」）。

     判据只看数据：**有声明、没有落点、也不是像素档** = 声明式；不认模型名、
     不认 provider。以后加一个对话式渠道，只要目录写清声明就自动有参数面板。 */
  var DECL_SKIP = ['prompt', 'seed'];

  function declaredPanelOf(model, kind) {
    var params = (model && model.params) || {};
    var names = Object.keys(params);
    if (!names.length) return null;
    var writes = (model && Array.isArray(model.writes)) ? model.writes : [];
    if (writes.length) return null;              // 有真实落点 → 画布自己那套参数管
    if (virtualSizeOf(model)) return null;       // 像素档（1024x1024）走虚拟尺寸卡
    var out = { kind: kind, ratios: [], ratio: '', duration: null,
                size: null, selects: [], count: false };
    var hasOther = false;
    names.forEach(function (name) {
      if (DECL_SKIP.indexOf(name) >= 0) return;
      var d = params[name] || {};
      var options = (d.options || []).map(function (opt) {
        return (opt && typeof opt === 'object') ? String(opt.value) : String(opt);
      }).filter(function (v) { return v !== ''; });
      if (name === 'aspect_ratio') {
        out.ratios = options;
        out.ratio = String(d.default || options[0] || '');
        return;
      }
      /* 张数只有声明了才摆：豆包网页一次固定出 4 张，画布「× 1」改了也不生效，
         不声明就不显示（2026-12-03 用户：「豆包参数这个个数好像没用」）。 */
      if (name === 'n' || name === 'batch_size' || name === 'count') {
        out.count = true;
        return;
      }
      if (name === 'duration_seconds' || name === 'duration' || name === 'seconds') {
        if (d.min === undefined && d.max === undefined && d.default === undefined) return;
        var dmin = Number(d.min);
        /* max 缺省 / null = 不设上限（取消时长上限后本地模板只写下限） */
        var dmax = (d.max === undefined || d.max === null || !isFinite(Number(d.max)))
          ? null : Number(d.max);
        var dlo = isFinite(dmin) ? dmin : 1;
        out.duration = {
          name: name, label: String(d.label || '时长'),
          min: dlo, max: dmax,
          step: Number(d.step) || 1,
          def: d.default === undefined ? dlo : Number(d.default),
          hint: String(d.hint || '')
        };
        return;
      }
      /* 分辨率档（megapixels）是「清晰度」那颗 pill 的语义位，跟本地模板的
         megapixels 同档：摆成尺寸下拉，而不是混进参数区。 */
      if (name === 'megapixels' || name === 'mp') {
        if (options.length >= 2) {
          out.size = { name: name, label: String(d.label || '分辨率'),
                       options: options,
                       value: String(d.default === undefined ? options[0] : d.default) };
          return;
        }
      }
      /* 其余一律不上面板（生成模式 / 采样步数 / 画质 / CFG / 种子…）：它们和本地模板
         的 c_* / switch 参数一样，只在「参数 (N)」表单里带标题与网格按钮出现 ——
         声明式模型以前把每个 select 都摊成一颗 pill，点开是一摞没有标题的选项列
         （2026-12-17 用户截图：三组选项堆在同一张卡里），和之前模型的参数面板两套样子。 */
      hasOther = true;
    });
    if (!out.ratios.length && !out.size && !out.duration && !out.count && !hasOther) return null;
    return out;
  }

  /* 当前值：用户在参数卡上选过的以 customParams 为准，没选过用声明默认。
     只有这一个读口 —— 卡片、pill、提交前的兜底都要同一份。 */
  function declaredValues(node, model, kind) {
    var d = declaredPanelOf(model, kind);
    if (!d) return null;
    var custom = (node && node.customParams) || {};
    if (custom.aspect_ratio !== undefined) d.ratio = String(custom.aspect_ratio);
    if (d.duration) {
      var raw = custom[d.duration.name];
      d.duration.value = raw === undefined ? d.duration.def : Number(raw);
    }
    if (d.size) {
      var rawSize = custom[d.size.name];
      if (rawSize !== undefined && rawSize !== null && String(rawSize) !== '') {
        d.size.value = String(rawSize);
      }
    }
    d.selects.forEach(function (s) {
      if (custom[s.name] !== undefined) s.value = String(custom[s.name]);
    });
    return d;
  }

  /* 写入口：只写 customParams，不回写 n.aspectRatio —— 画布的 aspectRatio 是
     H3 语义（有「原图」、有 (Widescreen) 长名），两边混用就会「选了 自动、
     报出去 16:9」。提交时补丁层以 customParams 覆盖，语义唯一。 */
  function setDeclared(node, patch) {
    if (!node) return null;
    var model = modelForNode(node);
    var kind = kindOf(node);
    var d = declaredPanelOf(model, kind);
    if (!d) return null;
    var custom = node.customParams || (node.customParams = {});
    if (patch && patch.reset) {
      /* 整份清掉：声明给的面板只占比例/分辨率/时长，但「参数 (N)」里的值也写在同一份
         customParams，模板参数区的「恢复默认」也是全清（两处口径一致）。 */
      node.customParams = {};
      custom = node.customParams;
    } else if (patch) {
      /* 三个键各自独立：一次调用可能同时改比例与时长（脚本、验收脚本都这么用），
         写成 else-if 就会静默丢掉后面的那个。 */
      if (patch.ratio !== undefined) custom.aspect_ratio = String(patch.ratio);
      if (patch.duration !== undefined && d.duration) {
        /* 按声明步长吸附再夹进声明区间：step 0.5 的模型（1–15 秒半秒一档）写 8.5
           必须留成 8.5，`Math.round` 会把它改成 9 —— 卡片上选的和提交的不一样。
           声明没写上限于就只保下限；12-12 取消时长上限后本地模板也不再有 max。 */
        var lo = Number(d.duration.min) || 1;
        var hi = (d.duration.max === null || d.duration.max === undefined
          || !isFinite(Number(d.duration.max))) ? null : Number(d.duration.max);
        var st = Number(d.duration.step) > 0 ? Number(d.duration.step) : 1;
        var v = Number(patch.duration);
        if (!isFinite(v)) v = d.duration.def;
        var asked = v;
        v = lo + Math.round((v - lo) / st) * st;
        v = Math.max(lo, hi === null ? v : Math.min(hi, v));
        v = Math.round(v * 1000) / 1000;
        /* 超界被钳制时轻提示一次：静默改成另一个值会让人以为没生效 */
        if (asked < lo - 1e-6 || (hi !== null && asked > hi + 1e-6)) {
          try {
            window.TingyinDOM.toast('时长 ' + asked + 's 超出当前模型范围，已自动调整为 ' + v + 's');
          } catch (e) { /* 提示失败不影响写入 */ }
        }
        custom[d.duration.name] = v;
        /* 同步到节点的通用时长字段 / 当前段：换成本地模板或换另一个声明式模型时
           还能接着用；以前只存 customParams，一换模板就被 pruneParams 丢掉 →
           用户又要重设一遍（2026-12-12：「设置了一次以后还要再设置」）。 */
        node.duration = v;
        var sseg = null;
        if (Array.isArray(node.segments) && node.segments.length) {
          sseg = node.segments.filter(function (x) { return x.id === node.selectedSegmentId; })[0]
            || node.segments[0];
        }
        if (sseg) { sseg.duration = v; sseg.trimOut = v; }
        try {
          if (window.__h3 && typeof window.__h3.rememberDuration === 'function') {
            window.__h3.rememberDuration(v);
          }
        } catch (e) { /* 记忆失败不影响写入 */ }
      }
      if (patch.size !== undefined && d.size) custom[d.size.name] = String(patch.size);
      if (patch.select) custom[patch.select.name] = String(patch.select.value);
    }
    try {
      if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave();
    } catch (err) { /* 落盘失败不打断调参 */ }
    /* 参数条上的「▭ 自动 · 5s」跟着变：它是读 customParams 画的，不重画就会
       停在「自动」，用户以为没选上（2026-12-01 探针实测）。 */
    try { paintPill(); } catch (err) { /* 参数条没渲染时无事可做 */ }
    try {
      if (window.__nd && window.__nd.paintParams) window.__nd.paintParams(node);
    } catch (err) { /* dock 没挂载：卡片自己会重画 */ }
    /* 画幅写在 customParams 上，卡片尺寸的扫描不认这个字段的变更事件：
       这里主动请它重扫一次，选完比例节点当场换框。 */
    try { if (window.__mf && window.__mf.rescan) window.__mf.rescan(); } catch (err) { }
    return declaredValues(node, model, kind);
  }

  /* resolution 展开后的真实落点。本地 ComfyUI 模板也被 gen_resolutions.attach
     挂上同一份 resolution 声明（应用页/API 用统一尺寸档），提交时由服务端展开
     成这些字段，画布的比例/清晰度 pill 写的也是它们。目录一旦声明了真实落点，
     resolution 就只是前端别名，不是外部 API 的「一个值装两件事」。 */
  var SIZE_WRITES = ['width', 'height', 'aspect_ratio', 'megapixels'];

  /* 虚拟尺寸：外部 API 的 `resolution` 是**一个值装两件事**（比例 + 清晰度档），
     options 里每项带 aspect_value / tier / pixels，例如 a2afans 的 "1024x1024"。
     这类模型没有 aspect_ratio / megapixels 两个独立变量，按名字判 pill 会得出
     「这颗也没有那颗也没有」——于是 24 个 WxH 全塞进「参数 (N)」，必须点开才调得到
     （2026-11-28 用户：「第三方API这个参数怎么这么乱，还要单独打开一个参数？」）。
     识别出这种声明，参数条才摆得出「比例 / 清晰度」两颗，和平板模板一致。 */
  function virtualSizeOf(model) {
    var decl = ((model && model.params) || {}).resolution;
    if (!decl || typeof decl !== 'object') return null;
    /* 有真实尺寸落点 = 画布自己的比例/清晰度已经在管这件事。再摆虚拟卡就成
       两个入口：卡写 customParams.resolution，pill 与出图走 n.aspectRatio +
       n.imgLong，用户点完看不到变化（2026-12-01 MOSS 导入模板实测）。按声明
       判断，不按模型名/id —— 新导入的本地模板自动走同一条路。 */
    var writes = (model && Array.isArray(model.writes)) ? model.writes : [];
    for (var i = 0; i < writes.length; i++) {
      if (SIZE_WRITES.indexOf(String(writes[i])) >= 0) return null;
    }
    var groups = sizeGroupsOfDecl(decl);
    /* 比例以模型自己声明的 `ratio` 为准，不止 resolution 里出现过的那几种。
       外部 API 常见「ratio 声明了 8 种，但像素表只登记了其中 5 种」——只按像素表
       归组，用户看到的下拉就比模型真能画的少一截（2026-12-10 用户：「比例怎么这么
       少」）。没登记像素的那几种补成「无档位」组：选它只写 ratio、不写分辨率，
       上游按比例自己算像素（zzai 实测 4:3 / 3:4 / 21:9 都出得来）。 */
    var extras = ratioExtraGroups(model, groups);
    if (extras.length) groups = groups.concat(extras);
    return groups.length ? { decl: decl, groups: groups } : null;
  }

  /* `a:b` 才认（有的连接把 ratio 声明成 auto / 固定 / 中文，那些不是比例）。 */
  var RATIO_RE = /^\d{1,3}(?:\.\d+)?\s*:\s*\d{1,3}(?:\.\d+)?$/;

  /* resolution 里没出现过、但画幅声明里有的 —— 补成「没有像素档」的组。
     这类组只决定画幅，清晰度交给上游默认（约 1MP），所以 tiers 留空。

     画幅的声明名不止一个：参数卡按标准名写 `ratio`，但厂商常声明 `aspect_ratio`
     （zzai / seedream 系八个比例、像素表只登记五种）。只认 `ratio` 时这些比例永远
     补不出来，卡片上就少一截（2026-12-12 实测：声明 8 个、卡片只列 5 个）。
     名字从 `ratioDeclName`（服务端 `param_panel.names` 的角色映射）取，前端不抄别名。 */
  function ratioExtraGroups(model, groups) {
    var key = ratioDeclName(model);
    var decl = key ? (((model || {}).params || {})[key]) : null;
    if (!decl || typeof decl !== 'object') return [];
    var have = {};
    (groups || []).forEach(function (g) { have[String(g.value)] = true; });
    var out = [];
    ((decl.options) || []).forEach(function (opt) {
      var raw = (opt && typeof opt === 'object') ? opt.value : opt;
      var value = String(raw == null ? '' : raw).replace(/\s+/g, '');
      if (!RATIO_RE.test(value) || have[value]) return;
      have[value] = true;
      out.push({
        value: value,
        label: (opt && typeof opt === 'object' && opt.label) ? String(opt.label) : value,
        tiers: []
      });
    });
    return out;
  }

  /* 虚拟尺寸模型会从画布 H3 语义那边收到、但**不该发**的尺寸键。
     画布记的是上一次本机模板的比例/长边（`n.aspectRatio` 还带着 (Widescreen) 长名），
     卡片记的是这次用户手上的选择；两条链一起发出去，上游按其中一个出图、界面按
     另一个显示 —— 2026-12-12 实测：卡片「9:16 · 1K」、请求里 16:9、出图 1672×941。 */
  var VS_SIZE_KEYS = ['resolution', 'aspect_ratio', 'ratio', 'width', 'height', 'megapixels'];

  /* 一个尺寸值里是不是已经写着比例：像素表登记过（`864x1536`）或本身就是 W×H。
     写明了就说明这一个值带着画幅，另一个 ratio 键再发一遍只会互相打架。 */
  function sizeValueHasRatio(model, value) {
    var text = String(value == null ? '' : value).trim();
    if (!text) return false;
    if (/^\d{2,5}\s*[x×]\s*\d{2,5}$/i.test(text)) return true;
    var decl = ((model || {}).params || {}).resolution;
    return !!sizeGroupOfTier(sizeGroupsOfDecl(decl), text);
  }

  /* 画幅在声明里的名字：尺寸卡按标准名写 `ratio`（`param_standard.json` 的口径），
     厂商可能声明成 `aspect_ratio` / `aspect` / 别的。名字从服务端面板的
     `param_panel.names`（角色 → 声明名）取，不在前端另抄一份别名表。
     返回 '' = 这个模型不吃画幅。 */
  function ratioDeclName(model) {
    var spec = paramSpec(model);
    var names = (spec && spec.names) || {};
    if (names.ratio && wantsParam(model, names.ratio)) return names.ratio;
    var known = ['aspect_ratio', 'ratio'];
    for (var i = 0; i < known.length; i++) {
      if (wantsParam(model, known[i])) return known[i];
    }
    return '';
  }

  /* 卡片里写的画幅值：标准名 `ratio` 优先（尺寸卡只写这一个），老节点/脚本写的
     `aspect_ratio` 也认 —— 两个是同一件事，谁写着用谁。 */
  function ratioCardValue(model, custom) {
    var decl = ratioDeclName(model);
    if (!decl) return '';
    if (custom[decl] !== undefined) return String(custom[decl]);
    if (custom.ratio !== undefined) return String(custom.ratio);
    if (custom.aspect_ratio !== undefined) return String(custom.aspect_ratio);
    return '';
  }

  /* 提交前的尺寸收口：虚拟尺寸模型（外部 API 用 `resolution` 一个值装「比例 + 清晰度」）
     的尺寸**只认卡片**写进 customParams 的那一份，画布派生的一条都不留。返回新对象。
     判据只看声明（`virtualSizeOf`），不认模型名 —— 本地模板有真实尺寸落点，不走这里。

     一个值装两件事：`resolution` 在像素表里登记过（`864x1536`）就自带着画幅，这时
     画幅不再单独发 —— 两个键一起发，上游按其中一个出图、卡片按另一个显示，就是
     「选 9:16 出 16:9」（2026-12-12 现场）。没有像素行的比例（4:3 / 21:9）与档位词
     （`1k`）说不清画幅，才把卡片那一格按**声明的名字**发出去。 */
  function finalSizeParams(model, params, custom) {
    var out = Object.assign({}, params || {});
    custom = custom || {};
    var vs = virtualSizeOf(model);
    if (vs) VS_SIZE_KEYS.forEach(function (name) { delete out[name]; });
    var res = custom.resolution;
    var hasRes = res !== undefined && res !== null && String(res).trim() !== '';
    Object.keys(custom).forEach(function (name) {
      if (name === 'prompt') return;
      if (!wantsParam(model, name)) return;         // 模型没声明过的一律不传，避免 400
      if (vs && VS_SIZE_KEYS.indexOf(name) >= 0 && name !== 'resolution') return;
      if (vs && name === 'resolution' && !hasRes) return;   // 空串 = 这一档没有像素行
      out[name] = custom[name];
    });
    if (!vs) return out;
    var ratio = ratioCardValue(model, custom);
    if (ratio && (!hasRes || !sizeValueHasRatio(model, res))) {
      /* 没有像素/档位值（4:3、21:9 这种没有像素行的比例），或档位词（`1k`）说不清
         画幅 —— 这时比例才是独立的那一格，按声明名原样带上。 */
      out[ratioDeclName(model)] = ratio;
    }
    return out;
  }

  /* 参数条那几颗档位到底能不能生效。旧版按节点类型写死「视频三颗 / 图片三颗」，
     结果模板把画幅焊死时那颗 pill 改了不生效（用户以为调过了）。现在的口径：
       · 有 writes（request.params 的真实落点）就只认它；
       · 老接口 / 云端条目没有 writes，才退回 params 声明；
       · 声明里也没有就干脆不摆 —— 摆了就是假旋钮。
     数量是画布自己循环出的张数（不是模板的 batch 变量），永远有效，不参与判定。 */
  function pillVisible(model, kind) {
    var writes = (model && Array.isArray(model.writes)) ? model.writes : [];
    var params = (model && model.params) || {};
    function landed(keys) {
      var i;
      if (writes.length) {
        for (i = 0; i < keys.length; i++) { if (writes.indexOf(keys[i]) >= 0) return true; }
        return false;
      }
      for (i = 0; i < keys.length; i++) {
        if (Object.prototype.hasOwnProperty.call(params, keys[i])) return true;
      }
      return false;
    }
    if (kind === 'image') {
      /* 虚拟 resolution：比例与清晰度都在这个值里，两颗 pill 都该摆 */
      if (virtualSizeOf(model)) {
        return { aspect: true, size: true, count: true, duration: false, vsize: true };
      }
      return { aspect: landed(['aspect_ratio', 'width']),
               size: landed(['megapixels', 'height']),
               count: true, duration: false };
    }
    if (kind === 'audio') return { aspect: false, size: false, count: false, duration: false };
    return { aspect: landed(['aspect_ratio']),
             size: landed(['megapixels']),
             duration: landed(['duration', 'duration_seconds', 'seconds']),
             count: false };
    }

  /* 参数条已经摆成 pill 的键：参数区不再重复摆同一个东西（一份值两个控件，
     改错的那个静默不生效）。prompt 永远归画布提示词框。 */
  function pillOwnedNames(kind, vis) {
    var owned = ['prompt'];
    var v = vis || {};
    if (kind === 'image') {
      if (v.aspect) owned.push('aspect_ratio', 'width');
      if (v.size) owned.push('megapixels', 'height');
      /* 虚拟尺寸三件套全在参数条那张卡里：比例/清晰度写 resolution，画质写
         quality，张数写 n。不在这里收走的话，参数区会再摆一套同名控件，
         一份值两个入口，改错那个静默不生效（跟当初 megapixels 重复一个道理）。 */
      if (v.vsize) owned.push('resolution', 'quality', 'n');
    } else if (kind !== 'audio') {
      if (v.aspect) owned.push('aspect_ratio');
      if (v.size) owned.push('megapixels');
      if (v.duration) owned.push('duration_seconds', 'duration', 'seconds');
    }
    return owned;
  }

  /* 这条模板真正能写的参数声明：params 里有、且 request.params 真的落了点。
     writes 缺失（老接口 / 云端条目）时退回全量声明，不误伤。 */
  function writableDecls(model) {
    var params = (model && model.params) || {};
    var writes = model && model.writes;
    var out = [];
    Object.keys(params).forEach(function (name) {
      if (writes && writes.length) {
        var valueName = VAR_TO_VALUE[name] || name;
        if (writes.indexOf(valueName) < 0) return;
      }
      out.push({ name: name, decl: params[name] || {} });
    });
    return out;
  }

  /* 参数条「参数 (N)」里的 N：可写的、且画布没给专用控件的那些。 */
  function extrasOf(model, kind) {
    var owned = pillOwnedNames(kind, pillVisible(model, kind));
    var slots = slotNames(model);
    return writableDecls(model).filter(function (row) {
      if (owned.indexOf(row.name) >= 0) return false;
      if (slots.indexOf(row.name) >= 0) return false;
      var type = String((row.decl || {}).type || '').toLowerCase();
      if (MEDIA_TYPES.indexOf(type) >= 0) return false;
      if (MEDIA_NAMES.indexOf(row.name) >= 0) return false;
      return true;
    });
  }

  /* 卡片上「可调 N 项」的那个 N：**只用后端算好的 `param_count`**。
     这个数以前在三个地方各数一遍（应用库数声明全集、接入页数 `Object.keys`、
     这里数「声明 ∩ 真落点」），同一条模型能出 4 / 6 / 7 三个数，用户看到的就是
     「怎么说开放 6 项，点开只有 4 个」。算法已经收进 gen_catalog（一处），
     这里只管显示；老响应没有该字段时才退回本地算。 */
  function adjustableOf(model, kind) {
    if (model && typeof model.param_count === 'number') return model.param_count;
    var slots = slotNames(model);
    return writableDecls(model).filter(function (row) {
      if (row.name === 'prompt') return false;
      if (slots.indexOf(row.name) >= 0) return false;
      var type = String((row.decl || {}).type || '').toLowerCase();
      if (MEDIA_TYPES.indexOf(type) >= 0) return false;
      if (MEDIA_NAMES.indexOf(row.name) >= 0) return false;
      return true;
    }).length;
  }

  /* ------------------------- 模型目录 ------------------------- */

  function loadModels(force) {
    if (state.models.length && !force) return Promise.resolve(state.models);
    if (state.loading) return state.loading;
    state.loading = fetch('/api/gen/models?canvas=1', { headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        state.models = data.models || [];
        state.loading = false;
        restoreHomeImageBinding();
        /* 目录回来时底栏可能还停在「裸 id + 没有参数」（首帧目录没到、或
           豆包这类声明式模型的条目不在旧表里）：重画一次参数条。 */
        try { refreshBarAfterCatalog(); } catch (err) { /* 底栏没就绪时忽略 */ }
        return state.models;
      })
      .catch(function (err) { state.loading = false; throw err; });
    return state.loading;
  }

  /* 目录拉完后的补画：只重画当前宿主节点，签名没变时 paintParams 自己会跳过 */
  function refreshBarAfterCatalog() {
    var node = currentNode();
    if (node && window.__nd && window.__nd.paintParams) window.__nd.paintParams(node);
  }

  /* 全局默认渠道只为了「把名字写出来」：用户选「默认执行端」时，得知道那是一台
     本机 ComfyUI 还是一条外部 API。读失败不吵，按「本机」兜底。
     顺带把 id → 名字存下来：节点钉的是哪条渠道，菜单头里也要写它的名字。 */
  function loadChannels() {
    if (state.channelLoading) return state.channelLoading;
    state.channelLoading = fetch('/api/exec-channels', { headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        state.channelLoading = null;
        var rows = (data && data.channels) || [];
        var defId = String((data && data.default) || '');
        var names = {};
        rows.forEach(function (row) {
          if (row && row.id) names[String(row.id)] = String(row.name || row.id);
        });
        state.channelNames = names;
        var hit = rows.filter(function (row) { return row && row.id === defId; })[0] || {};
        state.channelDefault = String((data && data.default_name) || '');
        state.channelProtocol = String(hit.protocol || '');
        return data;
      })
      .catch(function () { state.channelLoading = null; return null; });
    return state.channelLoading;
  }

  /* 外部 API 厂商的显示名：`/api/gen/models` 里只有裸 provider id（a2afans），
     真正给人看的是模型接入页登记的 label（A2A Fans）。 */
  function loadVendors() {
    if (state.vendorLoading) return state.vendorLoading;
    state.vendorLoading = fetch('/api/model-providers', { headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        state.vendorLoading = null;
        var map = {};
        ((data && data.providers) || []).forEach(function (p) {
          if (p && p.id) map[String(p.id)] = String(p.label || p.id);
        });
        state.vendorOf = map;
        return map;
      })
      .catch(function () { state.vendorLoading = null; return null; });
    return state.vendorLoading;
  }

  function defaultExecLabel() {
    var name = state.channelDefault || '本机 ComfyUI';
    if (state.channelProtocol === 'external') return name + '（外部 API）';
    /* 写「ComfyUI」而不是「本机」：全局默认可能是云端那台（仙云宫-1），
       一律标「本机」等于报错地址；厂商二分只有 ComfyUI / 外部 API。 */
    return name + '（ComfyUI）';
  }

  /* 执行厂商是第一层（2026-11-28 用户：「执行厂商：comfyui 或 外部API」）：
     节点上显式写了 vendor 就按它，老画布没有这个字段时用模型反推。 */
  function vendorOfNode(node) {
    var v = String((node && node.vendor) || '');
    if (v === 'comfyui' || v === 'external') return v;
    var cm = customModelOf(node);
    if (cm) {
      var model = modelOf(cm.id);
      if (model && String(model.source_kind || '') === 'external') return 'external';
    }
    return 'comfyui';
  }

  function vendorNameOf(model) {
    var pid = String((model && model.provider) || '');
    return (pid && state.vendorOf[pid]) || (model && model.provider_label) || pid || '外部 API';
  }

  /* 「这个节点现在到底跑在哪」——菜单头与外部模型行的提示共用这一句。
     模型是外部 API 时执行厂商由模型决定，画布上钉的 channelId 对这条链路无效；
     这里就不能再把渠道名报出来，否则 Menu 说「仙云宫-1」、pill 说「A2A Fans」。 */
  function execOf(node) {
    var bound = modelForNode(node);
    if (independent(bound)) return {kind: 'native', label: bound.provider_label || '本机独立推理'};
    var vd = vendorOfNode(node);
    if (vd === 'external') {
      var cm = customModelOf(node);
      var model = cm ? modelOf(cm.id) : null;
      if (model) return { kind: 'external', label: vendorNameOf(model) };
      /* 厂商切了但还没挑模型：别报渠道名（这条链上它不生效），如实说等模型。 */
      return { kind: 'external', label: '外部 API · 还没选模型' };
    }
    var cid = String((node && node.channelId) || '');
    if (!cid) return { kind: 'follow', label: '跟随全局 · ' + (state.channelDefault || '本机 ComfyUI') };
    if (cid === 'any') {
      /* 画布执行源选了渠道时，「随机可用」已经收窄成「所选渠道里随机」
         （h3-canvas.js channelOf）——菜单头与参数条 pill 统一写成「画布 · 渠道」，
         否则用户以为画布选的渠道没生效、任务还会飘到别的机器。 */
      var scope = '';
      try {
        var cs = (window.__h3.state.canvas && window.__h3.state.canvas.settings) || {};
        scope = String(cs.execChannel || '');
      } catch (e) { scope = ''; }
      if (scope) return { kind: 'any', label: '画布 · ' + (state.channelNames[scope] || scope) };
      return { kind: 'any', label: '随机可用' };
    }
    return { kind: 'ch', id: cid, label: state.channelNames[cid] || cid };
  }

  /* ------------------------- 胶囊按钮 ------------------------- */

  function ensurePill() {
    var bar = document.querySelector('#panel .h3-panel-bar') || document.querySelector('#panel');
    if (!bar || document.getElementById('customModelPill')) return;
    var pill = document.createElement('button');
    pill.id = 'customModelPill';
    pill.className = 'h3-pill h3-pill-ghost';
    pill.title = '把这一镜交给「已接入的模型」生成；内置 H3、导入的工作流、云端模型都在里面';
    pill.addEventListener('click', function (ev) {
      ev.stopPropagation();
      state.open ? closeMenu() : openMenu(pill);
    });
    var ref = document.getElementById('modelPill');
    if (ref && ref.parentNode === bar) bar.insertBefore(pill, ref.nextSibling);
    else bar.appendChild(pill);
  }

  function paintPill() {
    var node = currentNode();
    var kind = kindOf(node);
    var pill = document.getElementById('customModelPill');
    if (pill) {
      pill.hidden = !kind;
      if (kind) {
        /* 内置模板走原生 workflow，没有 customModel 可读：这里按 workflow 反查，
           否则选完模板胶囊还写「选择模型」，看起来像没选中。 */
        var curId = currentIdOf(node);
        var cur = curId ? modelOf(curId) : null;
        var label = cur ? ((window.TingyinUI2 && window.TingyinUI2.displayName)
          ? window.TingyinUI2.displayName(cur) : (cur.short || cur.label || curId)) : '选择模型';
        if (pill.textContent !== label) pill.textContent = label;
        pill.style.borderColor = curId ? 'rgba(91,140,255,.55)' : '';
        pill.style.color = curId ? 'var(--st-on-accent)' : '';
      }
    }
    syncBar(node);
  }

  /* 绑定模型后底栏不该同时挂三套东西（基线模型名 / 基线参数 / 模型参数区）：
     - 基线「MiniMax H3」让位给模型胶囊，否则用户以为跑的还是 H3；
     - 基线「16:9 · 2.1MP · 5s」只在模型自己没声明尺寸/时长时保留，
       否则同一个时长有两个控件，改错的那个静默不生效。 */
  function syncBar(node) {
    var cm = customModelOf(node);
    var model = cm ? modelOf(cm.id) : null;
    var params = (model && model.params) || {};
    var ownsSize = ['duration', 'duration_seconds', 'aspect_ratio', 'resolution',
                    'width', 'height', 'megapixels'].some(function (name) {
      return !!params[name];
    });
    var modelPill = document.getElementById('modelPill');
    var paramPill = document.getElementById('paramPill');
    if (modelPill) modelPill.hidden = !!cm;
    if (paramPill) paramPill.hidden = !!(cm && ownsSize);
    /* UI2：节点素材变了沿用意图路由刷新任务模式提示与 placeholder（手动锁定不覆盖） */
    try {
      if (window.TingyinUI2 && window.TingyinUI2.syncIntent) window.TingyinUI2.syncIntent(node);
    } catch (err) { /* UI2 补丁层缺失不影响参数条 */ }
  }

  function openParamsPanel() {
    var node = currentNode();
    if (!node) return;
    try {
      if (window.__nd && window.__nd.openFullPanel) window.__nd.openFullPanel(node);
    } catch (err) { /* 面板打不开时参数区本来也不在，按钮只是入口 */ }
    setTimeout(function () {
      var box = document.getElementById('cmmParams');
      if (!box) return;
      box.scrollIntoView({ block: 'nearest' });
      var first = box.querySelector('[data-cp]');
      if (first && first.focus) first.focus({ preventScroll: true });
    }, 300);
  }

  /* ------------------------- 模型菜单 ------------------------- */

  function closeMenu() {
    state.open = false;
    var menu = document.getElementById('customModelMenu');
    if (menu) menu.remove();
    document.removeEventListener('click', onDocClick, true);
  }

  function onDocClick(ev) {
    var menu = document.getElementById('customModelMenu');
    if (menu && !menu.contains(ev.target)) closeMenu();
  }

  function openMenu(anchor) {
    closeMenu();
    state.open = true;
    /* 每次打开都从当前节点的产物类型落到对应页签；用户切过的页签不跨节点记忆——
       在视频节点上下次打开却停在「音频」，比每次都回到默认更让人困惑。 */
    var node = currentNode();
    state.tab = kindOf(node) || 'video';
    state.q = '';
    var menu = document.createElement('div');
    menu.id = 'customModelMenu';
    menu.innerHTML =
      '<div class="cmm-head"><b>选择要用的模型</b>' +
        '<span id="cmmHeadNote">读取模型目录…</span></div>' +
      '<div class="cmm-tools">' +
        '<label class="cmm-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">' +
          '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
          '<input id="cmmSearch" type="text" placeholder="搜模型名 / 标签 / 渠道" autocomplete="off" spellcheck="false">' +
        '</label>' +
        /* 小面板一屏只放得下六七条；要看厂商维度、要看近 7 天用量，去大一点的卡片弹窗 */
        '<button type="button" class="cmm-all" data-cmm-all="1" title="卡片列表：按厂商浏览、看近 7 天用量">' +
          '全部模型</button>' +
      '</div>' +
      '<div class="cmm-tabs" id="cmmTabs"></div>' +
      '<div class="cmm-body"><i class="cmm-loading">读取模型目录…</i></div>';
    document.body.appendChild(menu);
    var rect = anchor.getBoundingClientRect();
    menu.style.left = Math.max(10, Math.min(rect.left, window.innerWidth - 420)) + 'px';
    menu.style.top = (rect.bottom + 8) + 'px';
    menu._anchorRect = { top: rect.top, bottom: rect.bottom };
    document.addEventListener('click', onDocClick, true);

    var input = menu.querySelector('#cmmSearch');
    if (input) {
      input.addEventListener('input', function () {
        state.q = input.value || '';
        paintMenuBody();
      });
      // 输入框回车 = 选第一条可用模型，键盘一路走完
      input.addEventListener('keydown', function (ev) {
        if (ev.key !== 'Enter') return;
        var first = menu.querySelector('.cmm-item:not(.cmm-off)');
        if (first) { ev.preventDefault(); first.click(); }
      });
    }
    menu.querySelector('#cmmTabs').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-cmm-tab]');
      if (!btn) return;
      state.tab = btn.getAttribute('data-cmm-tab');
      paintMenuBody();
    });
    /* 「全部模型」：换成卡片弹窗。它是独立面板，先把小菜单收掉，别两层叠着。 */
    var allBtn = menu.querySelector('[data-cmm-all]');
    if (allBtn) {
      allBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        browseAll();
      });
    }
    menu.querySelector('.cmm-body').addEventListener('click', function (ev) {
      /* UI2：锁定 / 恢复自动任务模式、专业模式开关、不兼容行一键适配 */
      var intentBtn = ev.target.closest('[data-cmm-intent]');
      if (intentBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        var nd0 = currentNode();
        var ui2c = window.TingyinUI2;
        if (nd0 && ui2c) {
          var next = ui2c.setIntentLock(nd0, intentBtn.getAttribute('data-cmm-intent') || '');
          ui2c.syncIntent(nd0, true);
          try { window.TingyinDOM.toast(next.locked ? '已手动锁定任务模式：' + next.label
            : '已恢复自动任务模式：' + next.label); } catch (e) { /* 忽略 */ }
          paintMenuBody();
        }
        return;
      }
      var proBtn = ev.target.closest('[data-cmm-pro]');
      if (proBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        if (window.TingyinUI2) window.TingyinUI2.setProMode(!window.TingyinUI2.proMode());
        paintMenuBody();
        return;
      }
      var adaptBtn = ev.target.closest('[data-cmm-adapt]');
      if (adaptBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        var am = modelOf(adaptBtn.getAttribute('data-cmm-adapt'));
        var nd1 = currentNode();
        var meta1 = (window.TingyinUI2 && am) ? window.TingyinUI2.asset(am.id) : null;
        if (nd1 && meta1 && window.TingyinUI2) {
          window.TingyinUI2.setIntentLock(nd1, meta1.mode);
          window.TingyinUI2.syncIntent(nd1, true);
          try { window.TingyinDOM.toast('已把任务模式切到「' + (meta1.mode_label || meta1.mode) +
            '」，请确认素材满足它的要求'); } catch (e) { /* 忽略 */ }
          paintMenuBody();
        }
        return;
      }
      /* 系列卡的卡片头：只开合，不选模型（里面每一行才是模型） */
      var ser = ev.target.closest('[data-cmm-series]');
      if (ser) {
        ev.preventDefault();
        ev.stopPropagation();
        var key = ser.getAttribute('data-cmm-series');
        var card = ser.parentNode;
        state.series[key] = !(card && card.classList.contains('open'));
        paintMenuBody();
        return;
      }
      // 星标按钮不能顺带把模型选掉
      var star = ev.target.closest('[data-cmm-fav]');
      if (star) {
        ev.preventDefault();
        ev.stopPropagation();
        toggleFav(star.getAttribute('data-cmm-fav'));
        paintMenuBody();
        paintPill();
        return;
      }
      // 「需要参考图」分组头只做开合；不抢下面模型行的点击
      var fold = ev.target.closest('[data-cmm-fold]');
      if (fold) {
        ev.preventDefault();
        ev.stopPropagation();
        var fk = fold.getAttribute('data-cmm-fold');
        var fhost = fold.parentNode;
        state.fold[fk] = !(fhost && fhost.classList.contains('open'));
        paintMenuBody();
        return;
      }
      var item = ev.target.closest('.cmm-item');
      if (!item || item.classList.contains('cmm-off')) return;
      pickModel(item.dataset.id);
      closeMenu();
    });
    /* 小白引导卡：悬停模型行在右侧显示说明（不改选中、不挡点击） */
    var bodyEl = menu.querySelector('.cmm-body');
    bodyEl.addEventListener('mouseover', function (ev) {
      var hov = ev.target.closest('.cmm-item[data-id]');
      if (hov && hov.getAttribute('data-id')) guideShow(menu, hov.getAttribute('data-id'));
      else guideHide(menu);
    });
    bodyEl.addEventListener('mouseleave', function () { guideHide(menu); });

    loadModels(true)
      .then(function () { paintMenuBody(); })
      .catch(function () {
        var body = menu.querySelector('.cmm-body');
        if (body) body.innerHTML = '<i class="cmm-loading">模型目录读不到，稍后再试</i>';
      });
    /* 渠道名只是为了那句「默认执行端 · xxx」：到了再重绘，菜单不会因此空着 */
    loadChannels().then(function (data) { if (data && state.open) paintMenuBody(); });
    /* 外部模型行要写厂商名（A2A Fans），裸 id「a2afans」没人认得出 */
    loadVendors().then(function (map) { if (map && state.open) paintMenuBody(); });
  }

  /* 目录里所有产物类型（按固定顺序），只列真的有模型的页签 */
  function tabList(rows) {
    var has = {};
    rows.forEach(function (m) {
      var cap = capOf(m);
      has[cap] = (has[cap] || 0) + 1;
    });
    var out = [{ key: '', label: '全部', count: rows.length }];
    TAB_ORDER.forEach(function (key) {
      if (has[key]) out.push({ key: key, label: TAB_LABEL[key], count: has[key] });
    });
    return out;
  }

  function renderTabs(rows) {
    var host = document.getElementById('cmmTabs');
    if (!host) return;
    var tabs = tabList(rows);
    // 当前页签在这个节点上没有模型时（比如音频节点切去看视频），自动落回「全部」
    if (!tabs.some(function (t) { return t.key === state.tab; })) state.tab = '';
    host.innerHTML = tabs.map(function (tab) {
      return '<button type="button" class="cmm-tab' + (tab.key === state.tab ? ' on' : '') +
        '" data-cmm-tab="' + esc(tab.key) + '">' + esc(tab.label) +
        '<em>' + tab.count + '</em></button>';
    }).join('');
  }

  function matchesQuery(model, q) {
    if (!q) return true;
    var hay = [model.label, model.id, model.provider_label, model.provider,
               sourceText(model), (model.tags || []).join(' '),
               model.description].join(' ').toLowerCase();
    // 空格分词，全部命中才算（「krea 高清」不会因为只中一个就跑出来）
    return q.toLowerCase().split(/\s+/).filter(Boolean).every(function (word) {
      return hay.indexOf(word) >= 0;
    });
  }

  function itemHtml(model, current, up, nodeKind, compact) {
    var ui2 = window.TingyinUI2 || null;
    var shownName = (ui2 && ui2.displayName) ? ui2.displayName(model) : (model.label || model.id);
    var ch = channelOf(model);
    var av = availOf(model);
    /* 列表已在 paintMenuBody 按节点产物收窄，这里再挡一道：视频节点选个出图模型，
       提交时产物和节点期待的两回事，报错又说不清是谁错。 */
    var mismatch = !fitsKind(model, nodeKind);
    if (mismatch && av.ok) av = { ok: false, why: '当前节点吃' + KIND_LABEL[nodeKind] + '产物' };
    var bill = billingText(model);
    var accepts = acceptsOf(model);
    var score = fitScore(model, up);
    var tags = compact ? '' : (model.tags || []).slice(0, 3).map(function (t) { return '#' + t; }).join(' ');
    var open = adjustableOf(model, nodeKind);
    // 能吃什么素材写清楚：连了图的节点一眼知道这个模型吃不吃图
    var eats = accepts.map(function (row) {
      return row.kind === 'image' ? '图' : row.kind === 'video' ? '视频' : '音频';
    }).join('/');
    /* compact = 系列卡里的一行：内联来源/计费已经写在卡片头上，这里再念五遍是噪音；
       只留「能不能跑、吃不吃素材、开几个参数」这三件逐条才不一样的事。 */
    var meta = [];
    if (!compact) {
      meta.push('<i class="cmm-src ' + ch.tag + '">' + esc(ch.label) + '</i>');
      if (bill) meta.push('<i class="cmm-bill">' + esc(bill) + '</i>');
    }
    if (!av.ok) meta.push('<i class="cmm-bad">不可用 · ' + esc(av.why) + '</i>');
    /* 文字项各自包一层：徽标之间的 gap 管不到裸文本，两段会粘成
       「可带 图/视频/音频开放 19 个参数」这种读不断句的一串。 */
    meta.push(eats ? '<span class="cmm-meta-t">可带 ' + esc(eats) + '</span>'
                   : '<span class="cmm-meta-t">纯文本</span>');
    if (open) meta.push('<span class="cmm-meta-t">可调 ' + open + ' 项</span>');
    /* 专业模式：展示底层原名（UI 上显示的是别名时）与技术指标，默认收起更清爽 */
    if (!compact && ui2 && ui2.proMode && ui2.proMode()) {
      var rawName = String(model.label || model.id || '');
      if (rawName && rawName !== shownName) {
        meta.push('<span class="cmm-meta-t">原名 ' + esc(rawName) + '</span>');
      }
    }
    var cls = 'cmm-item' + (model.id === current ? ' on' : '')
      + (av.ok ? '' : ' cmm-off') + (score > 0 ? ' cmm-fit' : '');
    var noUp = !up.image && !up.video && !up.audio;
    var fitTitle = noUp ? '不用连素材也能直接生成' : '和当前节点已连的素材匹配';
    /* 节点钉着 ComfyUI 渠道、却选了个外部 API 模型：这条渠道对那次提交无效
       （外部链路按模型找厂商）。不挡住选择，但要在悬停里说清会改去哪家。 */
    var pinned = String(((currentNode() && currentNode().channelId) || ''));
    var chHint = (String(model.source_kind || '') === 'external' && pinned && pinned !== 'any')
      ? '这是外部 API 模型：选它会把这个节点的执行厂商换成「' + ch.label + '」，'
        + '画布上钉的渠道对这条链路不生效'
      : '';
    var title = !av.ok ? ' title="' + esc(av.why) + '，选了也跑不了"'
      : (chHint ? ' title="' + esc(chHint) + '"' : '');
    return '<div class="cmm-row">' +
      '<button class="' + cls + '" data-id="' + (av.ok ? esc(model.id) : '') + '"' + title + '>' +
        (model.cover && !compact ? '<img class="cmm-thumb" src="' + esc(model.cover) + '" alt="">' : '') +
        '<div class="cmm-text"><b>' + esc(compact || shownName) +
          (score > 0 ? '<i class="cmm-fit-tag" title="' + esc(fitTitle) + '">适配</i>' : '') +
        '</b><em>' + meta.join('') + '</em>' +
        (model.description ? '<span>' + esc(model.description) + '</span>' : '') +
        (tags ? '<span>' + esc(tags) + '</span>' : '') +
        '</div></button>' +
      '<button class="cmm-star' + (hasFav(model.id) ? ' on' : '') + '" type="button"' +
        ' data-cmm-fav="' + esc(model.id) + '" title="' +
        (hasFav(model.id) ? '取消收藏' : '收藏，下次排最前') + '">' +
        (hasFav(model.id) ? '★' : '☆') + '</button>' +
      '</div>';
  }

  /* ---------------------------- 系列卡 ---------------------------- */

  /* 同一份工作流拆出来的几种玩法，在目录里是几条独立条目：模型 id、参数契约、
     参考槽各自成立（提交链路一个字都不用改），只是列表里不必把
     「Qwen2.1 Turbo 九步」这串前缀念五遍。这里只做显示层收口：
     按标签「｜」前的同名前缀收成一张可展开的卡，展开后仍是一行一个玩法。 */
  function seriesOf(model) {
    var label = String((model && model.label) || '');
    var at = label.indexOf('｜');
    if (at <= 0) return null;
    var key = label.slice(0, at).trim();
    var mode = label.slice(at + 1).trim();
    return (key && mode) ? { key: key, mode: mode } : null;
  }

  function seriesOpen(key, list, current) {
    if (state.q) return true;                 // 搜出来的东西不能藏在折叠里
    if (state.series[key] !== undefined) return !!state.series[key];
    // 没手动开合过：节点正在用这个系列里的某一条，就默认摊开
    return list.some(function (m) { return m.id === current; });
  }

  function seriesHtml(key, list, current, up, kind) {
    var open = seriesOpen(key, list, current);
    var inUse = list.some(function (m) { return m.id === current; });
    var head = list[0];
    var ch = channelOf(head);
    var bill = billingText(head);
    var modes = list.map(function (m) { return (seriesOf(m) || {}).mode || m.label; });
    var body = list.map(function (m, i) {
      return itemHtml(m, current, up, kind, modes[i]);
    }).join('');
    return '<div class="cmm-series-card' + (open ? ' open' : '') + (inUse ? ' on' : '') + '">' +
      '<button type="button" class="cmm-series" data-cmm-series="' + esc(key) + '"' +
        ' aria-expanded="' + (open ? 'true' : 'false') + '">' +
        '<div class="cmm-text"><b>' + esc(key) +
          '<i class="cmm-series-n">' + list.length + ' 种玩法</i></b>' +
        '<em><i class="cmm-src ' + ch.tag + '">' + esc(ch.label) + '</i>' +
          (bill ? '<i class="cmm-bill">' + esc(bill) + '</i>' : '') +
          '<span class="cmm-meta-t">' + esc(modes.join(' / ')) + '</span></em></div>' +
        '<svg class="cmm-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
          'stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>' +
      '</button>' +
      '<div class="cmm-series-body">' + body + '</div></div>';
  }

  /* 把一段行按系列收口；只剩一条的系列不值得做卡，退回普通行 */
  function rowsHtml(list, current, up, kind) {
    var order = [], bucket = {};
    list.forEach(function (m) {
      var s = seriesOf(m);
      if (!s) { order.push({ one: m }); return; }
      if (!bucket[s.key]) { bucket[s.key] = []; order.push({ key: s.key, list: bucket[s.key] }); }
      bucket[s.key].push(m);
    });
    return order.map(function (row) {
      if (row.list && row.list.length > 1) return seriesHtml(row.key, row.list, current, up, kind);
      return itemHtml(row.one || row.list[0], current, up, kind);
    }).join('');
  }

  /* 菜单里所有筛选（页签 → 搜索 → 节点产物）都在这一个函数里，重绘只换 body。 */
  function paintMenuBody() {
    var menu = document.getElementById('customModelMenu');
    if (!menu) return;
    var node = currentNode();
    var kind = kindOf(node);
    var current = currentIdOf(node);
    /* 节点绑着目录里没有的图片模型（老画布留下的旧 id）：菜单里没有任何一条会被
       标成「当前」，用户只看到底栏 pill 有个名字、菜单却在说「跟随默认」。
       这里如实写一行，告诉他下一步是「选下面任一模型替换」，字段出处也一并写明。 */
    var staleImage = (node && node.type === 'image' && node.imageModel && !current)
      ? String(node.imageModel) : '';
    var note = menu.querySelector('#cmmHeadNote');
    var up = upstreamOf(node);
    var exec = execOf(node);
    var upText = [];
    if (up.image) upText.push('已连 ' + up.image + ' 张图');
    if (up.video) upText.push(up.video + ' 段视频');
    if (up.audio) upText.push(up.audio + ' 段音频');
    if (note) {
      note.textContent = (kind ? '当前节点吃' + KIND_LABEL[kind] + '产物 · 只列兼容模型'
                               : '未选中生成节点') +
        (upText.length ? ' · ' + upText.join('、') : ' · 还没连素材') +
        /* 执行归属写在头里：渠道与模型是同一件事的两面，菜单里不写清就得靠
           底下那颗 pill 去猜「这个模型到底跑在哪台机器 / 哪家厂商」。 */
        (exec && exec.label ? ' · 执行：' + exec.label : '');
    }

    // 目录全集按节点产物过滤：节点工具（重绘/移除/扩图/超分）不进这里。
    // 它们作用在「已经有的图」上，入口在节点右键的「图像工具」里；
    // 摆进选模型下拉会被当成「另一种生成模型」，选了还不知道该挂哪张图。
    var rows = state.models.filter(function (model) {
      if (model && model.tool) return false;
      if (String(model.kind || '') === 'upscale') return false;
      return true;
    });
    /* 2026-11-25：视频节点只列视频/多模态，图片节点只列图片/多模态。
       在 renderTabs 之前收窄：页签计数、搜索、星标、折叠都继承这份兼容子集，
       异类模型连页签都进不去，自然也选不到。没选中节点时不收窄。 */
    rows = rows.filter(function (model) { return fitsKind(model, kind); });
    /* 执行厂商是更上一层：ComfyUI 的渠道/策略跑的是画布模板，外部 API 模型根本
       不经过那些机器；反过来，选了外部 API 就不该再混着本地模板。
       （2026-11-28 用户：「执行厂商：comfyui 或 外部API … 然后根据这个策略再
       进一步筛选可用模型」）同样放在页签之前，计数与搜索一起收窄。 */
    var vd = vendorOfNode(node);
    var hiddenByVendor = 0;
    rows = rows.filter(function (model) {
      var isExt = String(model.source_kind || '') === 'external';
      if ((vd === 'external') !== isExt) { hiddenByVendor += 1; return false; }
      return true;
    });
    renderTabs(rows);

    // 页签过滤（多模态对任何页签都可见：它本来就是同时吃多种输入）
    if (state.tab) {
      rows = rows.filter(function (model) {
        var cap = capOf(model);
        return cap === state.tab || cap === 'multimodal';
      });
    }
    rows = rows.filter(function (model) { return matchesQuery(model, state.q); });

    /* UI2：意图路由（素材数量/类型 → 任务模式）+ 自动/手动锁定 + 专业模式开关。
       必须先于下面的兼容过滤赋值：var 会提升，原来这段写在过滤之后，判断那一刻
       intent / ui2 都还是 undefined，「不兼容当前模式」的分离、折叠与一键适配整段
       恒不执行（2026-12-20 修）。 */
    var ui2 = window.TingyinUI2 || null;
    var intent = null;
    try { intent = (ui2 && ui2.intentOf) ? ui2.intentOf(node) : null; } catch (err) { intent = null; }

    /* 按当前任务模式分可用的与不兼容的；搜索时全部摊平（搜到的不能藏起来） */
    var offRows = [];
    if (intent && kind && ui2 && ui2.modelCompat && !state.q) {
      var compatRows = [];
      rows.forEach(function (m) {
        if (ui2.modelCompat(m, intent)) compatRows.push(m); else offRows.push(m);
      });
      rows = compatRows;
    }

    var body = menu.querySelector('.cmm-body');
    var html = [];
    if (intent && kind) {
      html.push('<div class="cmm-intent' + (intent.locked ? ' locked' : '') + '">' +
        '<span class="cmm-intent-txt">任务模式 <b>' + esc(intent.label) + '</b>' +
        '<em>' + (intent.locked ? '手动锁定' : '自动识别 · ' + esc(intent.reason)) + '</em></span>' +
        '<button type="button" class="cmm-intent-btn" data-cmm-intent="' +
          (intent.locked ? '' : esc(intent.mode)) + '">' +
          (intent.locked ? '恢复自动' : '锁定此模式') + '</button>' +
        '<button type="button" class="cmm-intent-btn' + (ui2.proMode && ui2.proMode() ? ' on' : '') +
          '" data-cmm-pro="1" title="专业模式：显示底层原名与技术指标">专业</button></div>');
    }
    /* 第一行不是「另一个模型」，而是「不单独指定」：节点一旦手选了外部模型就
       覆盖全局默认，选回这一行才重新跟随。名字写出来，才知道跟着谁跑。 */
    html.push('<button class="cmm-item cmm-reset' + (current || staleImage ? '' : ' on') + '" data-id="">' +
      '<div class="cmm-text"><b>' +
        (exec.kind === 'external' ? '换回本地模板 · ' : '默认执行端 · ') +
        esc(defaultExecLabel()) + '</b>' +
      '<em><i class="cmm-src cmm-src-default">跟随全局默认</i>按画布模板生成，不单独指定模型</em>' +
      '<span>' + (exec.kind === 'external'
        ? '现在跑的是「' + esc(exec.label) + '」的模型；选这一行会换回画布默认模板，'
          + '执行也回到渠道设置'
        : '全局默认在「渠道」页统一改；这里选过外部模型，就只覆盖这一台节点') +
      '</span></div></button>');

    if (staleImage) {
      html.push('<div class="cmm-item cmm-stale">' +
        '<div class="cmm-text"><b>⚠ 当前 · ' + esc(staleImage) + '（目录里没有）</b>' +
        '<em><i class="cmm-bad">已下架</i>这个节点还绑着旧模型，选下面任一模型替换</em>' +
        '<span>底栏 pill 读节点上的 imageModel；替换后会一起更新</span></div></div>');
    }

    if (!rows.length) {
      var emptyTip = state.q
        ? '没搜到「' + esc(state.q) + '」相关的模型'
        : (kind ? '当前节点没有可用的' + esc(KIND_LABEL[kind]) + '模型' : '这个页签下还没有模型') +
          '。去「AI 应用」导入工作流，或在「渠道」页接一个外部 API。';
      html.push('<div class="cmm-empty">' + emptyTip + '</div>');
    } else {
      /* 先挑出成系列的（同一份工作流的几种玩法），收成一张卡摆在最上面；
         它们不再进「常用/推荐/其余」三段——同一行出现在两个地方，用户会以为能选两次。 */
      var counts = {};
      rows.forEach(function (m) {
        var s = seriesOf(m);
        if (s) counts[s.key] = (counts[s.key] || 0) + 1;
      });
      var plain = [], cards = [], cardAt = {};
      rows.forEach(function (m) {
        var s = seriesOf(m);
        if (s && counts[s.key] > 1) {
          if (!cardAt[s.key]) { cardAt[s.key] = []; cards.push({ key: s.key, list: cardAt[s.key] }); }
          cardAt[s.key].push(m);
          return;
        }
        plain.push(m);
      });
      cards.forEach(function (card) {
        html.push(seriesHtml(card.key, card.list, current, up, kind));
      });

      /* UI2 小白推荐区：当前模式 + 当前素材下最匹配的 2–3 个（已收藏的不重复出现） */
      var recRows = [];
      if (intent && kind && ui2) {
        recRows = plain.filter(function (m) { return !hasFav(m.id); })
          .slice().sort(function (a, b) { return fitScore(b, up) - fitScore(a, up); })
          .filter(function (m) { return fitScore(m, up) > 0; })
          .slice(0, 3);
      }
      var recIds = {};
      recRows.forEach(function (m) { recIds[m.id] = 1; });
      var favRows = plain.filter(function (m) { return hasFav(m.id); });
      var fitRows = plain.filter(function (m) {
        return !hasFav(m.id) && !recIds[m.id] && fitScore(m, up) > 0;
      });
      var restRows = plain.filter(function (m) {
        return !hasFav(m.id) && !recIds[m.id] && fitScore(m, up) <= 0;
      });
      var noUp = !up.image && !up.video && !up.audio;
      /* 没连素材：图片节点当下就是文生图，把「必须带素材」的模型收进默认折叠的
         分组。默认视图只剩能直接跑的模型；要编辑时点一下标题就全回来了。 */
      var refRows = noUp ? restRows.filter(needsRefOf) : [];
      if (noUp) restRows = restRows.filter(function (m) { return !needsRefOf(m); });

      function section(title, list, hint) {
        if (!list.length) return;
        html.push('<div class="cmm-group"><div class="cmm-title">' + esc(title) +
          (hint ? '<span>' + esc(hint) + '</span>' : '') + '</div>' +
          list.map(function (m) { return itemHtml(m, current, up, kind); }).join('') + '</div>');
      }

      function foldSection(key, title, list, hint, forceOpen) {
        if (!list.length) return;
        var open = forceOpen || (state.fold[key] !== undefined ? !!state.fold[key] : false);
        html.push('<div class="cmm-fold' + (open ? ' open' : '') + '">' +
          '<button type="button" class="cmm-fold-head" data-cmm-fold="' + esc(key) + '"' +
            ' aria-expanded="' + (open ? 'true' : 'false') + '">' +
            esc(title) + '<span class="cmm-fold-n">' + list.length + '</span>' +
            '<svg class="cmm-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
              'stroke-width="2"><path d="M6 9l6 6 6-6"/></svg></button>' +
          '<div class="cmm-fold-body">' +
            (hint ? '<div class="cmm-title">' + esc(hint) + '</div>' : '') +
            list.map(function (m) { return itemHtml(m, current, up, kind); }).join('') +
          '</div></div>');
      }

      section('小白推荐', recRows, '按当前素材与任务模式挑的，点一下就能用');
      section('常用', favRows, '星标置顶，换画布也记得');
      section('按当前输入推荐', fitRows, noUp ? '不连素材也能直接生成' : '能吃掉你已经连上的素材');
      /* 搜索里找到的、以及节点当前正用着的，都不能藏在折叠里 */
      foldSection('ref', '需要参考图', refRows, '连上素材后会自动排到「推荐」里',
        !!state.q || refRows.some(function (m) { return m.id === current; }));
      section('其余模型', restRows, '');
    }
    /* 不兼容当前模式的模型：折叠放最后，写清为什么 + 一键把任务模式切过去 */
    if (offRows.length && intent) {
      var offOpen = !!state.fold.off;
      html.push('<div class="cmm-fold cmm-off-fold' + (offOpen ? ' open' : '') + '">' +
        '<button type="button" class="cmm-fold-head" data-cmm-fold="off" aria-expanded="' +
          (offOpen ? 'true' : 'false') + '">不兼容「' + esc(intent.label) + '」<span class="cmm-fold-n">' +
          offRows.length + '</span>' +
          '<svg class="cmm-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
            'stroke-width="2"><path d="M6 9l6 6 6-6"/></svg></button>' +
        '<div class="cmm-fold-body">' +
          offRows.map(function (m) {
            var meta = (ui2 && ui2.asset) ? ui2.asset(m.id) : null;
            return '<div class="cmm-off-row"><div class="cmm-text"><b>' +
              esc((ui2 && ui2.displayName) ? ui2.displayName(m) : (m.label || m.id)) + '</b>' +
              '<em><span class="cmm-meta-t">' +
              esc(meta ? (meta.mode_label || meta.mode) : '') + '</span>' +
              '<span class="cmm-meta-t">' +
              esc((ui2 && ui2.incompatReason) ? ui2.incompatReason(m, intent) : '') + '</span></em></div>' +
              '<button type="button" class="cmm-intent-btn" data-cmm-adapt="' + esc(m.id) +
              '">一键适配</button></div>';
          }).join('') +
        '</div></div>');
    }
    html.push('<div class="cmm-foot">不同模型开放的参数不一样，选中后底部参数栏会跟着动态变化；' +
      '本地与外部 API 的差异也在每行的标签里写清了。</div>');
    /* 被厂商策略挡掉的模型要说清「为什么没列、去哪切」：不写的话用户会以为
       模型丢了（尤其刚在参数条里把厂商切成外部 API 之后）。 */
    if (hiddenByVendor) {
      html.push('<div class="cmm-foot cmm-foot-dim">执行厂商是「'
        + (vd === 'external' ? '外部 API' : 'ComfyUI') + '」，另有 ' + hiddenByVendor
        + ' 个「' + (vd === 'external' ? '本地/内置' : '外部 API')
        + '」模型按这个策略已隐藏 —— 要换一类，点参数条上的「⇄」。'
        + '</div>');
    }
    body.innerHTML = html.join('');
    try {
      if (ui2 && ui2.paintPromptHint) ui2.paintPromptHint(node, intent);
    } catch (err) { /* 引导提示失败不影响菜单 */ }
    placeMenu(menu);
  }

  /* UI2 小白引导卡：悬停模型时在菜单右侧说明用途 / 素材要求 / 擅长标签 / 底层原名 */
  function guideHide(menu) {
    var g = menu && menu.querySelector('.cmm-guide');
    if (g) g.remove();
  }

  function guideShow(menu, id) {
    var model = modelOf(id);
    if (!model) return;
    guideHide(menu);
    var ui2 = window.TingyinUI2 || {};
    var meta = ui2.asset ? ui2.asset(id) : null;
    var shown = ui2.displayName ? ui2.displayName(model) : (model.label || model.id);
    var accepts = acceptsOf(model).map(function (row) {
      return row.kind === 'image' ? '图片' : row.kind === 'video' ? '视频' : '音频';
    });
    var need = needsRefOf(model) ? '必须带参考素材' : (accepts.length
      ? '可不带素材（也能带 ' + accepts.join(' / ') + '）' : '纯文本');
    var tags = (model.tags || []).slice(0, 4).map(function (t) { return '#' + t; }).join(' ');
    var oneLine = (meta && meta.short_desc) || model.description || '在下方选中即可查看可调参数';
    var g = document.createElement('div');
    g.className = 'cmm-guide';
    g.innerHTML = '<b>' + esc(shown) + '</b>' +
      (meta && meta.mode_label ? '<i class="cmm-guide-mode">' + esc(meta.mode_label) + '</i>' : '') +
      '<p>' + esc(oneLine) + '</p>' +
      '<dl><dt>素材要求</dt><dd>' + esc(need) + '</dd>' +
      (tags ? '<dt>擅长</dt><dd>' + esc(tags) + '</dd>' : '') +
      '<dt>底层原名</dt><dd>' + esc(String(model.label || model.id || '')) + '</dd></dl>';
    menu.appendChild(g);
    var mr = menu.getBoundingClientRect();
    var w = 236;
    var left = mr.right + 8 + w <= window.innerWidth ? mr.right + 8 : Math.max(8, mr.left - w - 8);
    var top = Math.max(8, Math.min(mr.top, window.innerHeight - 230));
    g.style.left = Math.round(left) + 'px';
    g.style.top = Math.round(top) + 'px';
  }

  /* 按钮贴着画布底部时，向下弹会被视口切掉：量完真实高度再决定朝上还是朝下，
     同时按可用空间限高，避免菜单高过锚点上方空间时向下盖住触发按钮。 */
  function placeMenu(menu) {
    var anchor = menu._anchorRect;
    if (!anchor) return;
    requestAnimationFrame(function () {
      if (!menu.isConnected) return;
      menu.style.maxHeight = '';
      var gap = 8;
      var topEl = document.querySelector('.h3-top');
      var topBar = topEl ? Math.ceil(topEl.getBoundingClientRect().bottom) : 0;
      var topSafe = (topBar > 0 && anchor.top - topBar - gap * 2 >= 220) ? (topBar + gap) : 10;
      var rawAbove = Math.floor(anchor.top - topSafe - gap);
      var rawBelow = Math.floor(window.innerHeight - anchor.bottom - gap - 10);
      var height = menu.getBoundingClientRect().height;
      var openBelow = (height <= rawBelow) || (height > rawAbove && rawBelow > rawAbove);
      var avail = openBelow ? rawBelow : rawAbove;
      if (avail > 0) menu.style.maxHeight = Math.max(160, avail) + 'px';
      height = menu.getBoundingClientRect().height;
      var top = openBelow
        ? Math.round(anchor.bottom + gap)
        : Math.max(topSafe, Math.round(anchor.top - height - gap));
      menu.style.top = top + 'px';
    });
  }

  function esc(text) { return window.TingyinDOM.escNoQuote(text); }

  /* 切模型时参数该不该留：同名、同类型、新模型也认这个值，才搬过去。
     以前是一律清空——在两个视频模型之间来回比，每次都要重设 16:9 / 5s。 */
  function valueFits(decl, value) {
    var type = String(decl.type || 'text').toLowerCase();
    if (type === 'select') {
      var opts = (decl.options || []).map(function (opt) {
        return String(opt && typeof opt === 'object' ? opt.value : opt);
      });
      return opts.length ? opts.indexOf(String(value)) >= 0 : true;
    }
    if (type === 'number' || type === 'int' || type === 'float') {
      var num = Number(value);
      if (!isFinite(num)) return false;
      if (decl.min !== undefined && decl.min !== null && num < Number(decl.min)) return false;
      if (decl.max !== undefined && decl.max !== null && num > Number(decl.max)) return false;
      return true;
    }
    if (type === 'switch' || type === 'bool') {
      return value === true || value === false || value === 'true' || value === 'false';
    }
    return true;
  }

  function carryParams(node, nextModel) {
    var kept = {};
    var values = node.customParams || {};
    var prevId = (node.customModel || {}).id;
    var prev = prevId ? modelOf(prevId) : null;
    var before = (prev && prev.params) || {};
    var after = (nextModel && nextModel.params) || {};
    Object.keys(values).forEach(function (name) {
      var next = after[name];
      if (!next) return;                       // 新模型没有这个参数
      var prevDecl = before[name];
      if (prevDecl && String(prevDecl.type || '') !== String(next.type || '')) return;
      if (!valueFits(next, values[name])) return;
      kept[name] = values[name];
    });
    return kept;
  }

  /* 目录里的接续模板（purpose=anchor）：切到别的模板要放掉手工接的接续源，
     语义与「工具」下拉里换工作流一致。 */
  function anchorToolWorkflow() {
    var wf = '';
    state.models.forEach(function (m) {
      if (!wf && isLocalTool(m) && String(m.purpose || '') === 'anchor') wf = String(m.workflow || '');
    });
    return wf;
  }

  /* 换模板就换一套基线。时长沿用原值，新模板声明了边界就把越界值夹到边界，
     **不再落回模板默认**（2026-12-12 用户：「设置了一次以后还要再设置」）。
     声明里没写 max = 不设上限（取消时长上限后本地模板只写下限）。
     只有节点上从来没有时长（prev=0）才取模板默认；清晰度吸附到画布档位。 */
  function applyTemplateBaseline(node, model, prevDur) {
    var seg = null;
    if (Array.isArray(node.segments) && node.segments.length) {
      seg = node.segments.filter(function (x) { return x.id === node.selectedSegmentId; })[0]
        || node.segments[0];
    }
    var decl = (((model || {}).params || {}).duration_seconds) || {};
    var lo = Number(decl.min);
    var hasLo = isFinite(lo);
    var hi = (decl.max === undefined || decl.max === null || !isFinite(Number(decl.max)))
      ? null : Number(decl.max);
    var prev = Number(prevDur || node.duration || (seg && seg.duration) || 0);
    var dur = prev > 0 ? prev : Number(decl.default);
    if (isFinite(dur) && dur > 0) {
      if (hasLo) dur = Math.max(lo, dur);
      if (hi !== null) dur = Math.min(hi, dur);
      node.duration = dur;
      if (seg) { seg.duration = dur; seg.trimOut = dur; }
    }
    var spec = (window.__h3 && window.__h3.uiSpec) ? window.__h3.uiSpec() : null;
    var tiers = ((spec || {}).megapixels) || [];
    var cur = Number(node.megapixels || (seg && seg.megapixels) || 0);
    var fitted = tiers.some(function (o) { return Math.abs(Number(o.value) - cur) < 0.01; });
    if (tiers.length && cur > 0 && !fitted) {
      var best = tiers[0];
      tiers.forEach(function (o) {
        if (Math.abs(Number(o.value) - cur) < Math.abs(Number(best.value) - cur)) best = o;
      });
      node.megapixels = Number(best.value);
      if (seg) seg.megapixels = Number(best.value);
    }
  }

  /* 换模板 = 只换工作流（2026-11-28）：节点上带着的内嵌图属于它当初那个模板，
     换走时寄存在 workflowInlineByWorkflow 下、换回时取回，**不删**。
     素材入参（连线、提示词、种子）一律不动 —— 工作流和入参是两层，换一层不动另一层。
     补丁没装（老页面）时无事可做。 */
  function parkInline(node, next) {
    try {
      var hook = window.__ggInlineWorkflow;
      if (hook && typeof hook.rebind === 'function') hook.rebind(node, next);
    } catch (err) { /* 寄存失败不影响换模板本身 */ }
  }

  /* 换模板时参数的取舍：新模板认得的才留下。
     seed 这类通用项跟着用户走；c_lora_strength 这类某条工作流独有的，
     留给下一个模板只会在参数区装成「已填」，提交时被服务端过滤掉。 */
  function pruneParams(node, model) {
    var src = node && node.customParams;
    if (!src || typeof src !== 'object') return {};
    var keep = {};
    extrasOf(model, kindOf(node)).forEach(function (row) {
      var value = src[row.name];
      if (value !== '' && value !== null && value !== undefined) keep[row.name] = value;
    });
    return keep;
  }

  /* 目录 id（builtin/moss-t2i）→ 画布节点的短名（moss-t2i）。
     短名的规则就是「别名优先，否则 id 最后一段」，服务端 tools 响应里已经按这条
     规则算好 key，这里只做一次对照，不在前端另抄一份规则。 */
  function imageModelKeyOf(id) {
    var h3 = window.__h3;
    var list = (h3 && h3.imageModels) || [];
    var want = String(id || '');
    for (var i = 0; i < list.length; i++) {
      var row = list[i] || {};
      if (String(row.catalogId || '') === want || String(row.key || '') === want) {
        return String(row.key || '');
      }
    }
    return '';
  }

  /* 「全部模型…」：小菜单一屏只放得下六七条，也没有厂商维度的入口；卡片弹窗
     能按厂商浏览、能看近 7 天用量（model-picker.js）。选中后仍走 pickModel 这
     一条落绑定通道 —— 不新增第二套写入路径，节点上的参数条 / 底栏 / 落盘都照旧。 */
  function browseAll() {
    if (!window.ModelPicker) {
      try {
        if (window.__h3 && window.__h3.toast) window.__h3.toast('选择弹窗没加载，刷新页面再试', true);
      } catch (err) { /* 提示失败不影响原菜单 */ }
      return;
    }
    var node = currentNode();
    if (!node) return;
    var kind = kindOf(node) || 'video';
    closeMenu();
    var ctx = null, task = '';
    try {
      var up = upstreamOf(node) || {};
      ctx = { images: up.image || 0, videos: up.video || 0, audios: up.audio || 0 };
      if (window.TingyinUI2 && window.TingyinUI2.intentOf) {
        var intent = window.TingyinUI2.intentOf(node);
        task = (intent && intent.mode) || '';
      }
    } catch (err) { /* 意图读不到就按 kind 默认走 */ }
    window.ModelPicker.open({
      kind: kind,
      canvas: true,
      currentId: String((node.customModel && node.customModel.id) || ''),
      context: ctx,
      task: task || undefined,
      onPick: function (row) {
        if (!pickModel(row.id, node)) return;
        try {
          if (window.__h3 && window.__h3.toast) {
            window.__h3.toast('已换成 ' + (row.label || row.id));
          }
        } catch (err) { /* 提示失败不影响已落盘的选择 */ }
      }
    });
  }

  /* forNode：渠道弹层里点「这一家的某个模型」时，弹层的宿主不一定是当前选中的
     节点（面板可以停在上一个节点上）。传进来就按它写，不传仍按选中节点。 */
  function independent(model) {
    return model && (model.provider === 'native' || model.provider === 'tela-studio');
  }

  // 素材预上传只带 channel_id，不带节点号。用独立通道标记保持并发节点互不影响。
  var localMediaChannel = '__local_media__';
  function bindLocalMedia(node, model) {
    if (independent(model)) {
      if (node.channelId !== localMediaChannel) node.previousChannelId = node.channelId || '';
      node.channelId = localMediaChannel;
    } else if (node.channelId === localMediaChannel) {
      node.channelId = node.previousChannelId || '';
      delete node.previousChannelId;
    }
  }

  /* 节点上换过模型 = 把这类节点的默认也跟着改掉（注册表槽位默认，写回一次）。
     后端拒绝（模型不在该槽位）就静默忽略，不打断这次选择。 */
  function rememberTypeDefault(node, model) {
    if (!model || !isLocalTool(model) || !model.id) return;
    var kind = kindOf(node);
    var slot = '';
    if (kind === 'video') slot = 'omniVideo';
    else if (kind === 'audio') slot = 'audio';
    else if (kind === 'image') {
      var list = (window.__h3 && window.__h3.imageModels) || [];
      var hit = list.filter(function (m) { return m && m.catalogId === model.id; })[0];
      slot = (hit && (hit.needsSource || hit.mode === 'edit')) ? 'i2i' : 't2i';
    }
    if (!slot) return;
    fetch('/api/workflow-registry/default', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: slot, item_id: model.id })
    }).then(function (r) { return r.ok ? r.json() : null; }).then(function (out) {
      if (!out || !out.ok) return;
      var h = window.__h3 || {};
      if (typeof h.noteDefault === 'function') h.noteDefault(slot, model.id, model.workflow || '');
    }).catch(function () { /* 回写失败不改这次选择 */ });
  }

  function pickModel(id, forNode) {
    var node = forNode || currentNode();
    if (!node) return false;
    var model = id ? modelOf(id) : null;
    /* 目录没到 / 刚被清空时 modelOf 查不到：这时直接写节点会落成 label=裸 id
       的绑定，豆包这类**声明式参数**模型的参数条也会整排消失（2026-12-03 用户
       截图「怎么没有参数，模型也不对」就是从渠道弹层选的，弹层自带模型清单、
       但 pick 只认 state.models）。先补拉一次目录再落绑定；仍然查不到就如实
       拒绝，写下去只会得到一个「目录里没有」的假绑定。 */
    if (id && !model) {
      var pending = state.loading || loadModels(true);
      pending.then(function () {
        if (modelOf(id)) { pickModel(id, node); return; }
        try {
          if (window.__h3 && window.__h3.toast) {
            window.__h3.toast('模型目录里没有「' + id + '」，先刷新模型列表再选', true);
          }
        } catch (err) { /* 提示失败不影响不写盘这件事本身 */ }
      }).catch(function () { /* 目录读不到：保持原状，用户再试 */ });
      return false;
    }
    /* 长视频分镜子节点固定走本机 H3 工作流，不绑定云端/浏览器 customModel */
    if (node.lfChild && id && model && !isLocalTool(model)) {
      try {
        if (window.__h3 && window.__h3.toast) {
          window.__h3.toast('长视频分镜段固定使用本机 H3 工作流，请在「导演台」切换长视频配方', true);
        }
      } catch (err) { }
      return false;
    }
    /* 兜底守卫：列表已经不列异类模型，但「默认执行端」之外仍可能有别的入口
       或竞态把 id 传进来；写节点前再判一次，视频/图片永远不串台。 */
    if (model && !fitsKind(model, kindOf(node))) return false;
    bindLocalMedia(node, model);
    if (!id) {
      /* 默认执行端：清掉显式选择，让节点回落到画布默认工作流 */
      parkInline(node, '');
      delete node.customModel;
      delete node.customParams;
      delete node.workflow;
      /* 图片节点的模型写在 imageModel 上（底栏 pill 读的也是它）：只清 customModel
         会让这一行看起来没生效 —— pill 还挂着去年那个下架 id，点了像没反应。
         清空 = 跟随目录默认，与新建节点同一条路径。
         基座 / LoRA 是「上一套工作流的权重」，跟着一起清：默认模板若有 unet 槽，
         留着旧基座会被它写进去（_apply_base_lora），跑的是别人的权重。 */
      if (node.type === 'image') {
        delete node.imageModel;
        delete node.baseModel; delete node.loraName; delete node.loraStrength;
        delete node.loras;
      }
      /* 回到模板 = 回到 ComfyUI 这一侧（渠道策略随之重新生效）。 */
      node.vendor = 'comfyui';
    } else if (isLocalTool(model) && kindOf(node) === 'video') {
      /* 视频换内置模板 = 换工作流。走原生 n.workflow：参数条仍是
         「⚒ 短名 | ▭ 比例 · ▣ 清晰度 · ⏱ 时长」，执行也走原来的 compose 通道，
         不必绕 /api/gen/tasks 那一层改写。 */
      /* 换模板保留新模板也认的参数（seed 跟着走），别把 A 模板独有的键留给 B */
      var kept = pruneParams(node, model);
      parkInline(node, model.workflow);
      node.workflow = model.workflow;
      delete node.customModel;
      node.customParams = kept;
      applyTemplateBaseline(node, model);
      node.vendor = 'comfyui';
      var at = anchorToolWorkflow();
      if (node.anchor && !node.anchorBuiltin && at && model.workflow !== at) delete node.anchor;
    } else if (isLocalTool(model) && kindOf(node) === 'image' && imageModelKeyOf(id)) {
      /* 图片的内置 / 本地工具 = 换「画布工具本身」（imageModel），不是「接入模型」。
         以前一律写 customModel，于是两条链各说各话：compose 仍按旧工具（qwen）把
         参数组装成 500.value / 498.aspect_ratio，补丁层却按新工具（MOSS）的契约
         （只认 prompt/seed/width/height）去翻译 —— 提示词与宽高全被过滤掉，跑出来
         是模板默认的老汉、1024×1024（2026-11-22 实测）。与视频分支同一口径。 */
      var nextKey = imageModelKeyOf(id);
      if (nextKey && node.imageModel !== nextKey) {
        /* 换工具 = 换一套权重：旧基座 / LoRA 不属于新模板，留着会被 unet 槽写进去
           （与 h3 画布右键菜单、dock 模型胶囊同一口径）。 */
        delete node.baseModel; delete node.loraName; delete node.loraStrength;
        delete node.loras;
      }
      node.imageModel = nextKey;
      if (model.workflow) { parkInline(node, model.workflow); node.workflow = model.workflow; }
      delete node.customModel;
      node.customParams = pruneParams(node, model);
      node.vendor = 'comfyui';
    } else {
      var kept = carryParams(node, model);
      node.customModel = {
        id: id,
        label: (model && model.label) || id,
        kind: (model && (model.output_kind || model.mode)) || kindOf(node)
      };
      node.customParams = kept;
      /* 选外部模型 = 把执行厂商一起切过去；选接进来的本地工作流仍走 ComfyUI；
         浏览器渠道（豆包）是第三档 —— 它既不是 ComfyUI 节点，也没有接口地址，
         曾经被写死成 comfyui，节点看上去像要跑本地（2026-12-01 修）。 */
      var srcKind = String((model && model.source_kind) || '');
      node.vendor = srcKind === 'external' ? 'external'
        : (srcKind === 'browser' ? 'browser' : 'comfyui');
    }
    rememberTypeDefault(node, model);
    state.renderedFor = '';
    renderParamsBlock();
    paintPill();
    /* 节点卡上的「16:9 / 710P」是画布自己画的：换模板后不重绘会停在上一条模板的
       徽标上（与底栏参数条对不上）。重绘失败不影响选择。 */
    try { if (window.__h3 && window.__h3.render) window.__h3.render(); } catch (err) { /* 忽略 */ }
    /* dock 底栏是另一套渲染（canvas-node-dock 的 paintParams）：切了工作流
       参数条得立刻重画，否则要等下一次节点同步才变成新模板。 */
    try { if (window.__nd && window.__nd.syncHost) window.__nd.syncHost(); } catch (err) { /* 无 dock 时忽略 */ }
    try {
      if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave();
    } catch (err) { /* 落盘失败不打断选择 */ }
    return true;
  }

  /* ------------------------- 模型参数区 ------------------------- */

  /* 素材槽在 params 里是 text（它的值是文件名），但那是上传位不是参数：
     契约的 inputs.*.slots 才是权威清单，别在参数区摆一排空文本框。 */
  function slotNames(model) {
    var inputs = (model && model.inputs) || {};
    var out = [];
    Object.keys(inputs).forEach(function (bucket) {
      var row = inputs[bucket] || {};
      (row.slots || []).forEach(function (name) { out.push(String(name)); });
    });
    return out;
  }

  /* 面板参数区渲染哪些字段，两条通道同一个口径：参数条上一颗 pill 管的事，
     参数区不再重复摆；剩下「画布没给入口」的才进参数区。
     - 画布模板（workflow 通道）：pill 按能力面摆，剩下的进参数区；
     - 接入模型（customModel）：早先「全量渲染」是图片侧的老口径 —— 内置生图模板
       靠 /^builtin\// 前缀特判才不重复，换成新导入的图片模板又会退回去。
       现在一视同仁：能写的（writes 落了点）且 pill 没管的才出现。 */
  function panelDecls(node, model) {
    var kind = kindOf(node);
    if (!customModelOf(node)) return extrasOf(model, kind);
    var owned = pillOwnedNames(kind, pillVisible(model, kind));
    var slots = slotNames(model);
    var hidden = ((model && model.panel && model.panel.hidden) || []).map(String);
    return writableDecls(model).filter(function (row) {
      if (owned.indexOf(row.name) >= 0) return false;
      if (slots.indexOf(row.name) >= 0) return false;
      if (hidden.indexOf(row.name) >= 0) return false;
      var type = String((row.decl || {}).type || '').toLowerCase();
      if (MEDIA_TYPES.indexOf(type) >= 0) return false;
      if (MEDIA_NAMES.indexOf(row.name) >= 0) return false;
      return true;
    });
  }

  function groupOrder(model) {
    var panel = (model && model.panel) || null;
    if (!panel || !panel.groups || !panel.groups.length) return null;
    return panel.groups;
  }

  /* 参数区 HTML 的**唯一生成点**：两处落点共用 —— 右侧面板的 #cmmParams（打开完整
     面板时），与画布底栏合并参数卡里的 .ndpp-cp 段（点「参数」pill 时）。
     2026-12-10 用户：「参数点出来是独立的东西，和原来的其他框怎么不在一个频道上」
     —— 原来那颗 pill 打开的是整个右侧面板，位置与观感都跟「比例 / 清晰度 / 数量」
     那张贴着 pill 的小卡不是一套。现在两处同一份 HTML、同一套样式，入口也同一张卡。
     返回 null 表示这个节点没东西可调（模型查不到 / 什么都没开）。 */
  function paramsBlock(node) {
    var model = node ? modelForNode(node) : null;
    /* LoRA 区独立于「模型开放了哪些参数」：所有节点都能挂（2026-12-22 用户：
       「对所有节点增加 lora」）。豆包 / 厂商模型没有本地权重，不显示（loraAllowed
       与后端 LOCAL_PROVIDERS 同口径）。没有模型的节点（语音 / 提示词 / 文本 /
       素材 / 自定义节点）也给一块只含 LoRA 的参数区，入口不丢。 */
    var loraOn = !!(window.__loraPicker &&
                    window.__loraPicker.canLora(node) && loraAllowed(node));
    if (!model) {
      if (!loraOn) return null;
      var bareTitle = String((node && (node.title || node.name)) || (node && node.type) || '节点');
      return {
        html: '<div class="cp-head"><b>' + esc(bareTitle) + '</b>'
          + '<span>该节点没有模型参数，可挂额外 LoRA</span></div>'
          + '<div class="cp-sec cp-lora">' + window.__loraPicker.html(node) + '</div>',
        loraOn: true,
        key: String(node.id) + '|no-model'
      };
    }
    var rows = panelDecls(node, model);
    /* 顺序与中文名听统一参数面板（服务端 `param_panel`）：第三方型号的裸键名
       （ratio / seconds / tier）在画布与应用页都摆成同一个中文名、同一行位置。 */
    var spec = paramSpec(model);
    if (spec) rows = orderByPanel(rows, spec);
    if (!rows.length && !loraOn) return null;
    var groups = groupOrder(model) || panelGroupsOf(spec, rows);
    var bound = !!customModelOf(node);
    var shownModel = (window.TingyinUI2 && window.TingyinUI2.displayName)
      ? window.TingyinUI2.displayName(model) : (model.label || model.id || '');
    var strat = (window.TingyinUI2 && window.TingyinUI2.strategyOf)
      ? window.TingyinUI2.strategyOf(model.label) : '';
    var stratTip = '模型内置的采样策略（导入模板标题里原先拼在名称后面）：属实现细节，'
      + '不随单次生成改动，调整会影响画质基线。';
    var html = ['<div class="cp-head"><b>' + esc(shownModel) + '</b>' +
      '<span>' + (bound ? '模型开放参数 · 选中才提交，「默认」跟模板'
                       : '模板参数 · 留空按模板默认，填了才随这次生成提交') + '</span>' +
      '<button class="cp-reset" data-cp-reset="1">恢复默认</button></div>',
      (strat ? '<div class="cp-strategy"><span>采样策略</span><b>' + esc(strat) + '</b>'
        + '<i class="fp-q" role="img" aria-label="说明" title="' + esc(stratTip) + '">?</i></div>' : ''),
      '<div class="cp-map">' + esc(mapSummary(kindOf(node), model)) + '</div>'];
    var byName = {};
    rows.forEach(function (row) { byName[row.name] = row; });
    var placed = {};
    function fieldOf(row) {
      placed[row.name] = true;
      return paramFieldHtml(row.name, row.decl, node);
    }
    if (groups) {
      html.push(groups.map(function (group) {
        var inner = (group.names || []).filter(function (name) {
          return byName[name];
        }).map(function (name) { return fieldOf(byName[name]); }).join('');
        return inner ? '<div class="cp-sec"><h5>' + esc(group.label || group.id) +
          '</h5>' + inner + '</div>' : '';
      }).join(''));
      var rest = rows.filter(function (row) { return !placed[row.name]; })
        .map(fieldOf).join('');
      if (rest) html.push('<div class="cp-sec"><h5>其他</h5>' + rest + '</div>');
    } else {
      /* 没有设计器分组时按「通用参数 → 自定义参数」两段排：通用是标准变量
         （画幅/清晰度/种子/时长…），自定义是模型自己开放的（c_* 之类）。 */
      var stdRows = rows.filter(function (row) { return isStandardParam(row.name, model); });
      var customRows = rows.filter(function (row) { return !isStandardParam(row.name, model); });
      if (stdRows.length) {
        html.push('<div class="cp-sec"><h5>通用参数</h5>' + stdRows.map(fieldOf).join('') + '</div>');
      }
      if (customRows.length) {
        html.push('<div class="cp-sec"><h5>自定义参数</h5>' + customRows.map(fieldOf).join('') + '</div>');
      }
    }
    if (loraOn) {
      /* 挂在参数段末尾：用户先看模板开了什么，再决定这次要不要额外挂权重。
         cp-sec 是参数区的段落外壳，LoRA 块自带 h3-pop-sec（与浮层同一套控件）。 */
      html.push('<div class="cp-sec cp-lora">' + window.__loraPicker.html(node) + '</div>');
    }
    return { html: html.join(''), loraOn: loraOn,
             key: String(node.id) + '|' + (model.id || model.workflow || '') };
  }

  function paramsHtmlFor(node) {
    var blk = paramsBlock(node);
    return blk ? blk.html : '';
  }

  /* 参数区的事件绑定 + LoRA 绑定：面板与底栏卡共用这一份（两个容器互斥，
     同一时刻只有一个在显示）。 */
  function bindParamsBox(box, node, loraOn) {
    if (!box) return;
    if (!box.dataset.bound) {
      box.dataset.bound = '1';
      box.addEventListener('input', onParamInput);
      box.addEventListener('change', onParamInput);
      box.addEventListener('click', onParamClick);
    }
    /* 调用方没传 loraOn（dock 合并卡只给容器+节点）时按 DOM 里有没有
       LoRA 块派生：paramsBlock 画出这块时已经过 canLora+loraAllowed
       判定。以前这里只认显式参数，dock 卡里的 LoRA 选择器从未绑定——
       选了只改 select 的显示值，node.loras 一直是空，提交体自然没有
       loras（2026-12-22 全流程 P1）。 */
    if (loraOn === undefined) {
      loraOn = !!(box.querySelector && box.querySelector('[data-lora-block]'));
    }
    /* 底栏参数卡（dock）只传 (box, node)：非布尔一律按段里有没有
       LoRA 块自动判定，不能只信调用方传的 loraOn（漏传时下拉只有
       「不使用」、选完也不落库）。有块就必定绑定并补选项。 */
    var hasLora = typeof loraOn === 'boolean' ? loraOn
      : !!(window.__loraPicker && box.querySelector &&
           box.querySelector('[data-lora-block]'));
    if (hasLora && window.__loraPicker) {
      window.__loraPicker.bind(box, node);
      window.__loraPicker.paint(box);
    }
    paintParamsValues(node, box);
  }

  /* 参数区的容器：右侧面板里是 #cmmParams，画布底栏合并卡里是 .ndpp-cp。
     两处互斥（dock 在 #panel 未隐藏时会让位，见 canvas-node-dock 的 hostOf），
     所以「谁在显示就用谁」；都不可见时退回面板那个，保持原来「按 id 找」的语义。 */
  function paramsBox() {
    var dockBox = document.querySelector('.nd-param-pop .ndpp-cp');
    if (dockBox && dockBox.offsetParent !== null) return dockBox;
    var panelBox = document.getElementById('cmmParams');
    if (panelBox && panelBox.offsetParent !== null) return panelBox;
    return panelBox || dockBox || null;
  }

  function renderParamsBlock() {
    var node = currentNode();
    var host = document.querySelector('#panel');
    if (!host) return;
    var bar = host.querySelector('.h3-panel-bar');
    var box = document.getElementById('cmmParams');
    var blk = paramsBlock(node);
    if (!blk) {
      if (box) box.remove();
      state.renderedFor = '';
      syncBar(node);
      return;
    }
    if (box && state.renderedFor === blk.key) {
      /* 命中缓存不重建 DOM：LoRA 块留在原地，但节点对象可能已经换成新的
         （撤销 / 重新加载画布），把闭包里的引用换成当前这个。 */
      if (blk.loraOn) window.__loraPicker.bind(box, node);
      paintParamsValues(node, box);
      return;
    }

    if (!box) {
      box = document.createElement('div');
      box.id = 'cmmParams';
      box.className = 'cmm-params';
      if (bar && bar.parentNode === host) host.insertBefore(box, bar);
      else host.appendChild(box);
    }
    box.innerHTML = blk.html;
    state.renderedFor = blk.key;
    bindParamsBox(box, node, blk.loraOn);
    syncBar(node);
  }

  /* ---------------------- 控件：按钮网格 / 滑块（与底栏参数卡同一套） ----------------------
     用户 2026-11-15：「这个自定义的也需要和上面类似的」——接入模型的参数区原来是一排
     原生 select / input：要点开下拉才看得到有哪些档位，选完也不知道还有别的。
     改成和底栏参数卡一致：字段标题 + 可选按钮网格（画幅带等比小图标）+ 滑块，
     选中描边、点一下就地生效，不用收起面板再点第二次。 */

  /* 契约里的 label 往往很长（"1152×640 · 横屏 16:9 · 0.7MP（快速试错）"），
     网格里塞不下：拆成主文（尺寸/比例）+ 副文（备注），按钮只显主文。 */
  function optParts(label) {
    var s = String(label === null || label === undefined ? '' : label).trim();
    var m = s.match(/^(\d+(?:\.\d+)?\s*[:x×]\s*\d+(?:\.\d+)?)\s*(.*)$/i);
    if (m) {
      var ratio = m[1].replace(/\s+/g, '');
      var sub = m[2].replace(/^[（(\s·,，、\-]+/, '').replace(/[）)]\s*$/, '').trim();
      /* 纯英文括注（"16:9 (Widescreen)"）是模板自带的名字，中文界面里只是噪音，
         留着会把网格从 4 列挤成 2 列 */
      if (/^[\x20-\x7e]*$/.test(sub)) sub = '';
      /* 分辨率档位的 label 是「16:9 横屏 · 1024×576 · 试错档」：
         比值放副文、像素尺寸当主文——选分辨率时用户看的是尺寸。 */
      var dm = sub.match(/(\d{3,5})\s*[×x]\s*(\d{3,5})/i);
      if (dm) {
        var rest = sub.replace(dm[0], '').replace(/[·、,，]\s*[·、,，]/g, '·')
          .replace(/^[\s·、,，]+|[\s·、,，]+$/g, '').trim();
        return { main: dm[1] + '×' + dm[2], sub: rest, ratio: ratio };
      }
      return { main: ratio, sub: sub, ratio: ratio };
    }
    var cut = s.split(/\s*[·|]\s*/);
    if (cut.length > 1) return { main: cut[0], sub: cut.slice(1).join(' · ') };
    return { main: s, sub: '' };
  }

  /* 画幅小图标：按比例算宽高（16:9 → 18×10，9:16 → 10×18）。
     原来九宫格里全是同样大小的方块，光看图标分不出横竖。 */
  function ratioIcon(text) {
    var m = String(text || '').match(/^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/);
    if (!m) return null;
    var a = Number(m[1]);
    var b = Number(m[2]);
    if (!a || !b) return null;
    var r = a / b;
    /* 与画布参数卡同一口径：长边 20、短边按真实比例半像素步进（4:3→20×15、3:4→15×20） */
    var short = Math.max(5, Math.round(20 * (r >= 1 ? 1 / r : r) * 2) / 2);
    if (r >= 1) return [20, short];
    return [short, 20];
  }

  function declDefault(decl) {
    if (decl.template !== undefined && decl.template !== null) return decl.template;
    if (decl.default !== undefined && decl.default !== null) return decl.default;
    return '';
  }

  function cpPlaceholder(name, decl) {
    var fb = declDefault(decl);
    /* 种子的模板值动辄 9e15，塞进 placeholder 会把输入框撑满还挤掉「随机」 */
    if (name === 'seed') return '随机';
    if (fb === '' || fb === null || fb === undefined
      || (typeof fb === 'number' && Math.abs(fb) > 1000000)) return '按模板默认';
    return String(fb);
  }

  function numOrNull(v) {
    if (v === undefined || v === null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  function cpEnumHtml(name, decl, value) {
    var options = declEnumOptions(decl);
    var parts = options.map(function (o) { return { o: o, p: optParts(o.label) }; });
    var wide = parts.some(function (x) { return x.p.sub.length > 10 || x.p.main.length > 11; });
    /* 选项名本身就是一句话的（"只留二次放大成片（1 路结果）"）塞进格子只能截断，
       干脆整行铺开、允许换行——按钮里读得全，比排成小方块有用。 */
    var prose = parts.some(function (x) { return x.p.main.length > 14; });
    /* 档位多的（清晰度那种 8-10 档）宁可三列：两列会撑成五排，滚动太深；
       档位少的又带副文的才用两列，副文才有地方放。 */
    var cols = prose ? 1 : (parts.length >= 8 ? 3 : (wide ? 2 : (parts.length >= 6 ? 4 : (parts.length >= 4 ? 3 : 2))));
    var cur = (value === null || value === undefined) ? '' : String(value);
    var out = '<div class="cp-grid g' + cols + (prose ? ' is-prose' : '') + '">'
      + '<button type="button" class="cp-opt is-def' + (cur === '' ? ' on' : '')
      + '" data-cp-btn="' + esc(name) + '" data-cp-val="" title="不显式传这个参数，跟模板走">'
      + esc(decl.placeholder || '默认') + '</button>';
    parts.forEach(function (x) {
      var on = cur === String(x.o.value);
      var ic = ratioIcon(x.p.ratio || x.p.main);
      out += '<button type="button" class="cp-opt' + (on ? ' on' : '') + '"'
        + ' data-cp-btn="' + esc(name) + '" data-cp-val="' + esc(String(x.o.value)) + '"'
        + ' title="' + esc(x.o.label) + '">'
        + (ic ? '<i class="cp-ratio" style="width:' + ic[0] + 'px;height:' + ic[1] + 'px"></i>' : '')
        + '<b>' + esc(x.p.main) + '</b>'
        + (x.p.sub ? '<em>' + esc(x.p.sub) + '</em>' : '')
        + '</button>';
    });
    return out + '</div>';
  }

  function cpBoolHtml(name, value) {
    var cur = (value === true || value === 'true') ? 'true'
      : ((value === false || value === 'false') ? 'false' : '');
    return '<div class="cp-grid g3">' + [['', '默认'], ['true', '开'], ['false', '关']]
      .map(function (o) {
        return '<button type="button" class="cp-opt' + (o[0] === cur ? ' on' : '')
          + (o[0] === '' ? ' is-def' : '') + '" data-cp-btn="' + esc(name)
          + '" data-cp-val="' + o[0] + '"><b>' + esc(o[1]) + '</b></button>';
      }).join('') + '</div>';
  }

  function cpNumHtml(name, decl, value) {
    var has = !(value === '' || value === null || value === undefined);
    var fallback = declDefault(decl);
    var min = numOrNull(decl.min);
    var max = numOrNull(decl.max);
    var step = numOrNull(decl.step);
    var attrs = (min !== null ? ' min="' + min + '"' : '') + (max !== null ? ' max="' + max + '"' : '')
      + (step !== null ? ' step="' + step + '"' : '');
    var dice = name === 'seed'
      ? '<button type="button" class="cp-dice" data-cp-rand="1" title="清空 = 每次随机">随机</button>' : '';
    var input = '<input data-cp="' + esc(name) + '" type="number"' + attrs
      + ' value="' + esc(has ? String(value) : '') + '" placeholder="' + esc(cpPlaceholder(name, decl)) + '">';
    /* 有上下界且跨度可控才给滑块：种子那种 -1 ~ 9e15 的滑不动，只留输入框 */
    var sliderable = min !== null && max !== null && max > min && (max - min) <= 5000;
    if (!sliderable) return '<div class="cp-inline">' + input + dice + '</div>';
    var cur = has ? Number(value) : Number(fallback);
    if (!isFinite(cur)) cur = min;
    if (cur < min) cur = min;
    if (cur > max) cur = max;
    var defAt = Number(fallback);
    if (!isFinite(defAt)) defAt = min;
    return '<div class="cp-slide">'
      + '<input type="range" data-cp-range="' + esc(name) + '" data-def="' + defAt + '"' + attrs
      + ' value="' + cur + '" aria-label="' + esc(decl.label || name) + '">'
      + '<span class="cp-numbox">' + input + '</span>'
      + '<button type="button" class="cp-def' + (has ? '' : ' on') + '" data-cp-def="' + esc(name)
      + '" title="回到模板默认（不显式传这个参数）">默认</button>'
      + dice + '</div>';
  }

  function cpTextHtml(name, decl, value) {
    /* 目录采纳的型号把白名单值写成自由文本（resolution: text + hint「如 480p / 1080p」）：
       后端把 hint 里的值挂成 `decl.suggest`，这里用 datalist 给一份可选清单——
       画布侧不改成下拉，是因为同一型号常有 hint 没列全的档（H3 的 1440p），必须留手填。 */
    var suggest = (decl.suggest || []).filter(function (v) { return String(v) !== ''; });
    var listId = suggest.length ? 'cpdl_' + String(name).replace(/[^\w-]/g, '') : '';
    var list = suggest.length
      ? '<datalist id="' + esc(listId) + '">' + suggest.map(function (v) {
        return '<option value="' + esc(v) + '"></option>';
      }).join('') + '</datalist>'
      : '';
    var multi = !!decl.multiline;
    var control = multi
      ? '<textarea data-cp="' + esc(name) + '" rows="3" placeholder="'
        + esc(decl.placeholder || cpPlaceholder(name, decl)) + '">'
        + esc(value === null || value === undefined ? '' : String(value)) + '</textarea>'
      : '<input data-cp="' + esc(name) + '" type="text" value="'
        + esc(value === null || value === undefined ? '' : String(value)) + '" placeholder="'
        + esc(decl.placeholder || cpPlaceholder(name, decl)) + '"'
        + (listId ? ' list="' + esc(listId) + '"' : '') + '>';
    return '<div class="cp-inline' + (multi ? ' cp-inline-multi' : '') + '">' + control + list + '</div>';
  }

  function paramFieldHtml(name, decl, node) {
    var type = String(decl.type || 'text').toLowerCase();
    var current = node.customParams && node.customParams[name];
    var value = (current === undefined || current === null) ? '' : current;
    /* 比例与清晰度拆成两组按钮：原来一条 resolution 网格把「16:9」和「1376×768」
       焊在同一个按钮上，同比例换清晰度得翻遍 18 个格子。 */
    if (name === 'resolution' && sizeGroupsOfDecl(decl).length) {
      return sizeFieldHtml(name, decl, node);
    }
    var body;
    if (type === 'select') body = cpEnumHtml(name, decl, value);
    else if (type === 'switch' || type === 'bool') body = cpBoolHtml(name, value);
    else if (type === 'number' || type === 'int' || type === 'float') body = cpNumHtml(name, decl, value);
    else body = cpTextHtml(name, decl, value);
    /* 模板预置权重的强度（c_lora_strength / c_lora_strength_219）与参数区末尾那块
       用户自己追加的 LoRA 不是一回事：目录里不少条目的 label 就是裸变量名，摆一行
       `c_lora_strength` 没人知道它管什么；统一改口径，多个 LoRA 节点时带节点号。
       与应用页（model-app.js 的 paramRowHtml）同一处理，两个前端不各说各话。 */
    var label = String(decl.label || name);
    var labelHint = String(decl.hint || '');
    /* UI2：高级参数的中文名与问号 Tooltip 走统一词表（lib/footer-bar.js），
       应用页与画布参数卡同一种解释，不各写一套注释。 */
    var fb = window.TingyinFooter || null;
    if (fb && fb.labelOf) {
      label = fb.labelOf(name, decl.label);
      if (!labelHint) labelHint = fb.tipOf(name, decl.hint);
    }
    if (/lora_?strength/i.test(name)) {
      var loraNodeNo = (String(name).match(/_(\d+)$/) || [])[1] || '';
      label = '模板 LoRA' + (loraNodeNo ? ' ·' + loraNodeNo : ' 强度');
      labelHint = '模板里预置那条权重的强度' +
        (loraNodeNo ? '（工作流节点 ' + loraNodeNo + '）' : '') +
        '；下面「LoRA」区是这次执行额外追加的，两者互不影响' +
        (decl.hint ? ' · ' + decl.hint : '');
    }
    var qmark = (fb && fb.q) ? fb.q(labelHint) : '';
    return '<div class="cp-field" data-field="' + esc(name) + '">'
      + '<label class="cp-label" title="' + esc(labelHint) + '">'
      + esc(label) + qmark + '</label>' + body + '</div>';
  }

  function declEnumOptions(decl) {
    var raw = decl.options || [];
    return raw.map(function (opt) {
      if (opt && typeof opt === 'object') {
        return { value: opt.value, label: opt.label || opt.value, vars: opt.vars || null };
      }
      return { value: opt, label: String(opt) };
    });
  }

  /* ---------------- 比例 / 清晰度：一条 resolution 拆成两组 ----------------
     后端 `decl.groups` 是权威分组（比例 → 该比例下所有清晰度档）。旧缓存没有
     groups 就按档位自带的 aspect_value 现归一次，两处口径必须一致。 */
  function sizeGroupsOfDecl(decl) {
    if (!decl) return [];
    if (decl.groups && decl.groups.length) return decl.groups;
    var order = [];
    var map = {};
    (decl.options || []).forEach(function (opt) {
      if (!opt || typeof opt !== 'object') return;
      var key = String(opt.aspect_value || '');
      if (!key) return;
      if (!map[key]) {
        map[key] = { value: key, label: String(opt.aspect_label || key), tiers: [] };
        order.push(map[key]);
      }
      map[key].tiers.push({
        value: String(opt.value),
        mp: Number(opt.mp) || 0,
        mp_label: String(opt.mp_label || ''),
        pixels: String(opt.pixels || ''),
        tier: String(opt.tier || ''),
        over_cap: !!opt.over_cap
      });
    });
    return order;
  }

  function sizeGroupOfTier(groups, value) {
    for (var i = 0; i < groups.length; i++) {
      var tiers = groups[i].tiers || [];
      for (var j = 0; j < tiers.length; j++) {
        if (String(tiers[j].value) === String(value)) return groups[i];
      }
    }
    return null;
  }

  function sizeRecommendedTier(group) {
    var tiers = (group && group.tiers) || [];
    for (var i = 0; i < tiers.length; i++) if (tiers[i].standard) return tiers[i];
    return tiers[0] || null;
  }

  /* 清晰度按 1K / 2K / 4K 分组（用户口径），每组一个小标题 + 细分档网格。
     tier 由后端按长边打标；旧缓存没有 tier 时退回原来的单网格，不破坏行为。 */
  var CP_TIER_ORDER = ['1K', '2K', '4K'];
  function sizeTierGridHtml(group, cur) {
    var tiers = (group && group.tiers) || [];
    if (!tiers.length) {
      return '<div class="cp-grid g3"><button type="button" class="cp-opt is-def" disabled>'
        + '<b>先选比例</b></button></div>';
    }
    function btn(tier) {
      /* over_cap：图片档位一律列出，超限的只加角标与说明，不隐藏（2026-11-23 口径）。 */
      var over = tier.over_cap ? ' is-overcap' : '';
      var note = (tier.tier || '') + ' · ' + (tier.mp_label || '') + ' · 实际输出 '
        + (tier.pixels || tier.value)
        + (tier.over_cap ? ' · 超出模型声明档位，更吃显存' : '');
      return '<button type="button" class="cp-opt' + over + (String(tier.value) === String(cur) ? ' on' : '')
        + '" data-cp-btn="resolution" data-cp-val="' + esc(String(tier.value)) + '"'
        + ' title="' + esc(note) + '">'
        + '<b>' + esc(tier.tier || tier.mp_label || tier.value) + '</b>'
        + (tier.pixels ? '<em>' + esc(tier.pixels) + '</em>' : '') + '</button>';
    }
    var labelled = tiers.filter(function (t) { return CP_TIER_ORDER.indexOf(t.tier) >= 0; });
    if (!labelled.length) {
      return '<div class="cp-grid g3">' + tiers.map(btn).join('') + '</div>';
    }
    return '<div class="cp-tier-groups">' + CP_TIER_ORDER.map(function (name) {
      var rows = tiers.filter(function (t) { return t.tier === name; });
      if (!rows.length) return '';
      return '<div class="cp-tier"><span class="cp-tier-name">' + esc(name) + '</span>'
        + '<div class="cp-grid g3">' + rows.map(btn).join('') + '</div></div>';
    }).join('') + '</div>';
  }

  function sizeFieldHtml(name, decl, node) {
    var groups = sizeGroupsOfDecl(decl);
    var cur = String((node.customParams && node.customParams[name]) || '');
    var group = cur ? sizeGroupOfTier(groups, cur) : null;
    var ratioBtns = groups.map(function (item) {
      var ic = ratioIcon(item.value);
      var note = String(item.label || '').replace(item.value, '').trim();
      return '<button type="button" class="cp-opt' + (group && item.value === group.value ? ' on' : '')
        + '" data-cp-aspect="' + esc(item.value) + '" title="' + esc(item.label || item.value) + '">'
        + (ic ? '<i class="cp-ratio" style="width:' + ic[0] + 'px;height:' + ic[1] + 'px"></i>' : '')
        + '<b>' + esc(item.value) + '</b>' + (note ? '<em>' + esc(note) + '</em>' : '')
        + '</button>';
    }).join('');
    return '<div class="cp-field" data-field="' + esc(name) + '">'
      + '<label class="cp-label" title="画面宽高比，决定形状">比例</label>'
      + '<div class="cp-grid g4">'
      + '<button type="button" class="cp-opt is-def' + (group ? '' : ' on')
      + '" data-cp-aspect="" title="不显式传尺寸，跟模板走"><b>跟随模板</b></button>'
      + ratioBtns + '</div></div>'
      + '<div class="cp-field" data-field="' + esc(name) + '-tier">'
      + '<label class="cp-label" title="像素总量，不改变宽高比">清晰度</label>'
      + sizeTierGridHtml(group, cur)
      + '</div>'
      + '<div class="cp-field cp-custom-size" data-field="' + esc(name) + '-custom">'
      + '<label class="cp-label" title="档位之外自己填宽高，原样出图不放大">自定义宽高</label>'
      + '<button type="button" class="cp-custom-toggle' + (/^\d+x\d+$/i.test(cur) ? ' on' : '')
      + '" data-cp-custom-toggle="1">' + '手动输入' + '</button>'
      + '<div class="cp-custom-box"' + (/^\d+x\d+$/i.test(cur) ? '' : ' hidden') + '>'
      + '<input type="number" min="64" max="4096" step="8" data-cp-cw placeholder="宽"'
      + ' value="' + esc(customWOf(cur)) + '">'
      + '<span>×</span>'
      + '<input type="number" min="64" max="4096" step="8" data-cp-ch placeholder="高"'
      + ' value="' + esc(customHOff(cur)) + '">'
      + '<button type="button" class="cp-custom-apply" data-cp-custom-apply>应用</button>'
      + '</div></div>';
  }

  function customWOf(cur) { var m = /^(\d+)x(\d+)$/i.exec(String(cur || '')); return m ? m[1] : ''; }
  function customHOff(cur) { var m = /^(\d+)x(\d+)$/i.exec(String(cur || '')); return m ? m[2] : ''; }

  /* 换比例只重建清晰度那一格，不整块重绘：参数区是可滚动的，整块重建会把
     滚动位置弹回顶部。比例按钮的选中态交给 paintParamsValues。 */
  function refreshTierField(node, box) {
    box = box || paramsBox();
    if (!box) return;
    var field = box.querySelector('[data-field="resolution-tier"]');
    if (!field) return;
    var cm = customModelOf(node);
    var model = cm ? modelOf(cm.id) : null;
    if (!model) return;
    var groups = sizeGroupsOfDecl(((model.params || {}).resolution) || {});
    var cur = String((node.customParams && node.customParams.resolution) || '');
    field.innerHTML = '<label class="cp-label" title="像素总量，不改变宽高比">清晰度</label>'
      + sizeTierGridHtml(cur ? sizeGroupOfTier(groups, cur) : null, cur);
  }

  /* 选比例 → 落到该比例的推荐档（最接近 1MP）。写入走 applyParam 这条唯一通道，
     清晰度网格随比例变，再单独刷那一格。 */
  function pickAspect(node, aspect) {
    var cm = customModelOf(node);
    var model = cm ? modelOf(cm.id) : null;
    if (!model) return;
    var groups = sizeGroupsOfDecl(((model.params || {}).resolution) || {});
    var value = '';
    if (aspect) {
      var group = null;
      for (var i = 0; i < groups.length; i++) {
        if (String(groups[i].value) === String(aspect)) group = groups[i];
      }
      if (!group) return;
      var pick = sizeRecommendedTier(group);
      if (!pick) return;
      value = String(pick.value);
    }
    applyParam(node, 'resolution', value, false);
    refreshTierField(node);
    paintParamsValues(node);
  }

  /* 面板重绘后把值写回控件（不动焦点中的那个，否则打字会被光标跳走打断） */
  function paintParamsValues(node, box) {
    box = box || paramsBox();
    if (!box || !node) return;
    var active = document.activeElement;
    var values = node.customParams || {};
    Array.prototype.forEach.call(box.querySelectorAll('[data-cp]'), function (el) {
      if (el === active) return;
      var name = el.dataset.cp;
      var value = values[name];
      var next = (value === undefined || value === null) ? '' : String(value);
      if (el.value !== next) el.value = next;
    });
    /* 滑块：没显式设值就停在模板默认那一格，拖了才写 customParams */
    Array.prototype.forEach.call(box.querySelectorAll('[data-cp-range]'), function (el) {
      if (el === active) return;
      var v = values[el.dataset.cpRange];
      var num = (v === undefined || v === null || v === '') ? Number(el.dataset.def) : Number(v);
      if (isFinite(num) && Number(el.value) !== num) el.value = String(num);
    });
    /* 按钮网格：按值比对选中态；'' 就是「默认」那颗 */
    Array.prototype.forEach.call(box.querySelectorAll('[data-cp-btn]'), function (btn) {
      var v = values[btn.dataset.cpBtn];
      var cur = (v === undefined || v === null) ? '' : String(v);
      btn.classList.toggle('on', String(btn.dataset.cpVal) === cur);
    });
    Array.prototype.forEach.call(box.querySelectorAll('[data-cp-def]'), function (b) {
      var v = values[b.dataset.cpDef];
      b.classList.toggle('on', v === undefined || v === null || v === '');
    });
    /* 比例按钮：按当前 resolution 落在哪个分组点亮（'' = 跟随模板） */
    var cm = customModelOf(node);
    var model = cm ? modelOf(cm.id) : null;
    var groups = sizeGroupsOfDecl(((model && model.params) || {}).resolution || {});
    var group = values.resolution ? sizeGroupOfTier(groups, values.resolution) : null;
    Array.prototype.forEach.call(box.querySelectorAll('[data-cp-aspect]'), function (btn) {
      var key = btn.dataset.cpAspect;
      btn.classList.toggle('on', group ? String(group.value) === String(key) : key === '');
    });
  }

  /* 一条写入通道：网格按钮 / 滑块 / 数字框 / 输入框都走这里，
     免得「点按钮存 number、打字存 string」两种类型混在 customParams 里。 */
  function applyParam(node, name, raw, numeric) {
    if (!name) return;
    node.customParams = node.customParams || {};
    if (raw === '' || raw === null || raw === undefined) {
      delete node.customParams[name];
    } else if (raw === 'true' || raw === 'false') {
      node.customParams[name] = (raw === 'true');
    } else if (numeric) {
      var num = Number(raw);
      if (String(raw).trim() !== '' && isFinite(num)) node.customParams[name] = num;
      else delete node.customParams[name];
    } else {
      node.customParams[name] = raw;
    }
    syncResolution(node, name, raw === undefined || raw === null ? '' : String(raw));
    try {
      if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave();
    } catch (err) { /* 保存失败不影响继续调 */ }
  }

  function onParamInput(ev) {
    var node = currentNode();
    /* 两条通道都收：接入模型走 customModel，选内置/导入模板走 workflow ——
       后者以前在这里被挡掉，参数区看起来能填，值其实一个都没写进去。 */
    if (!node || !modelForNode(node)) return;
    var range = ev.target.closest('[data-cp-range]');
    if (range) {
      applyParam(node, range.dataset.cpRange, range.value, true);
      paintParamsValues(node);   // 旁边的数字框和「默认」标记跟着走
      return;
    }
    var el = ev.target.closest('[data-cp]');
    if (!el) return;
    applyParam(node, el.dataset.cp, el.value, el.type === 'number');
    paintParamsValues(node);
  }

  /* 分辨率 ↔ 画幅 / 清晰度 / 宽高联动：面板里两套控件表示的是同一个尺寸，
     各填各的会互相打架（后端显式参数优先，用户选的那档静默失效）。
     选档位 → 把展开值写进同名字段；手改尺寸 → 分辨率回「按模板默认」。
     DOM 不在这里写：调用方紧接着 paintParamsValues 一次，网格/滑块一起刷。 */
  var SIZE_VARS = ['aspect_ratio', 'megapixels', 'width', 'height'];

  function resolutionVars(model, value) {
    var decl = ((model.params || {}).resolution) || {};
    var opts = (decl.options || []).filter(function (opt) {
      return opt && typeof opt === 'object';
    });
    var hit = opts.filter(function (opt) { return String(opt.value) === String(value); })[0];
    return (hit && hit.vars) || null;
  }

  function syncResolution(node, name, raw) {
    var cm = customModelOf(node);
    var model = cm ? modelOf(cm.id) : null;
    if (!model) return;
    if (name === 'resolution') {
      var vars = raw ? resolutionVars(model, raw) : null;
      if (!vars) return;
      Object.keys(vars).forEach(function (key) {
        var value = vars[key];
        node.customParams[key] = typeof value === 'number' ? value : String(value);
      });
      return;
    }
    if (raw !== '' && SIZE_VARS.indexOf(name) >= 0 && node.customParams.resolution) {
      delete node.customParams.resolution;
    }
  }

  function onParamClick(ev) {
    var node = currentNode();
    if (!node || !modelForNode(node)) return;
    /* 一次清掉全部显式参数。确认不走弹窗（居中框抢焦点、还压住参数区，
       2026-12-01 用户：框确认交互不太好）——按钮两段式：第一下上膛
       （变红改文案 + 3 秒倒计时），再点一下才真清；点别的档位走下面
       各分支原地刷值，不重建 DOM，上膛态留在按钮上靠倒计时解除。 */
    var resetBtn = ev.target.closest('[data-cp-reset]');
    if (resetBtn) {
      if (!resetBtn.classList.contains('is-arm')) {
        resetBtn.classList.add('is-arm');
        resetBtn.textContent = '再点一次确认';
        resetBtn._armTimer = setTimeout(function () {
          resetBtn.classList.remove('is-arm');
          resetBtn.textContent = '恢复默认';
          resetBtn._armTimer = 0;
        }, 3000);
        return;
      }
      if (resetBtn._armTimer) { clearTimeout(resetBtn._armTimer); resetBtn._armTimer = 0; }
      resetBtn.classList.remove('is-arm');
      resetBtn.textContent = '恢复默认';
      node.customParams = {};
      paintParamsValues(node);
      try { if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave(); } catch (err) { }
      return;
    }
    /* 自定义宽高：展开输入框 / 应用写 resolution=WxH，走和档位同一条展开链路 */
    var cToggle = ev.target.closest('[data-cp-custom-toggle]');
    if (cToggle) {
      var cBox = cToggle.closest('.cp-custom-size').querySelector('.cp-custom-box');
      if (cBox) cBox.hidden = !cBox.hidden;
      return;
    }
    if (ev.target.closest('[data-cp-custom-apply]')) {
      var box = ev.target.closest('.cp-custom-box');
      var w = Number(box.querySelector('[data-cp-cw]').value);
      var h = Number(box.querySelector('[data-cp-ch]').value);
      if (!(w >= 64 && w <= 4096 && h >= 64 && h <= 4096)) {
        if (window.__h3 && window.__h3.toast) window.__h3.toast('宽高需在 64–4096 之间');
        return;
      }
      applyParam(node, 'resolution', w + 'x' + h, false);
      state.renderedFor = '';
      renderParamsBlock();
      try { if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave(); } catch (err) { }
      return;
    }
    var def = ev.target.closest('[data-cp-def]');
    if (def) {
      ev.preventDefault();
      applyParam(node, def.dataset.cpDef, '', true);
      paintParamsValues(node);
      return;
    }
    /* 比例按钮：选完要重绘（清晰度网格随比例变），不走 applyParam 的原地刷新 */
    var aspectBtn = ev.target.closest('[data-cp-aspect]');
    if (aspectBtn) {
      ev.preventDefault();
      pickAspect(node, aspectBtn.dataset.cpAspect);
      return;
    }
    var btn = ev.target.closest('[data-cp-btn]');
    if (btn) {
      ev.preventDefault();
      applyParam(node, btn.dataset.cpBtn, btn.dataset.cpVal, false);
      paintParamsValues(node);
      return;
    }
    var dice = ev.target.closest('[data-cp-rand]');
    if (dice) {
      var field = dice.closest('.cp-field');
      var input = field && field.querySelector('[data-cp]');
      if (input) {
        input.value = '';
        applyParam(node, input.dataset.cp, '', true);
        paintParamsValues(node);
      }
    }
  }

  /* ------------------------- 请求改写 ------------------------- */

  function slotBuckets(key) {
    if (key.indexOf('ref_images.ref_image_') === 0) return ['images', 'ref_image_', Number(key.slice(21))];
    if (key.indexOf('ref_videos.ref_video_') === 0) return ['videos', 'ref_video_', Number(key.slice(21))];
    if (key.indexOf('ref_audios.ref_audio_') === 0) return ['audios', 'ref_audio_', Number(key.slice(21))];
    return null;
  }

  function fileNameOf(params, link) {
    var src = params[String(link[0])];
    if (!src || !src.inputs) return null;
    return src.inputs.image || src.inputs.file || src.inputs.audio || null;
  }

  /* 画布某个参数值的来源：只有模型声明了同名参数才会被取走 */
  var SOURCES = {
    seed: function (kind, p) {
      if (kind === 'video') return p['129'] && p['129'].noise_seed;
      if (kind === 'audio') return p['7'] && p['7'].seed;
      var slots = [p['4'], p['13'], p['5'], p['268'], p['202']];
      for (var i = 0; i < slots.length; i++) {
        if (slots[i] && slots[i].seed !== undefined) return slots[i].seed;
      }
      return undefined;
    },
    steps: function (kind, p) {
      if (kind === 'audio') return p['7'] && p['7'].steps;
      var slots = [p['4'], p['13'], p['5'], p['202']];
      for (var i = 0; i < slots.length; i++) {
        if (slots[i] && slots[i].steps !== undefined) return slots[i].steps;
      }
      return undefined;
    },
    guidance_strength: function (kind, p) {
      return kind === 'audio' ? (p['7'] && p['7'].guidance_strength) : undefined;
    },
    duration_seconds: function (kind, p) {
      return kind === 'video' ? (p['132'] && p['132'].value) : undefined;
    },
    aspect_ratio: function (kind, p) {
      return kind === 'video' && p['115'] ? p['115'].aspect_ratio : undefined;
    },
    megapixels: function (kind, p) {
      return kind === 'video' && p['115'] ? p['115'].megapixels : undefined;
    },
    width: function (kind, p) {
      if (kind !== 'image') return undefined;
      return (p['3'] && p['3'].width) || (p['261'] && p['261'].width);
    },
    height: function (kind, p) {
      if (kind !== 'image') return undefined;
      return (p['3'] && p['3'].height) || (p['261'] && p['261'].height);
    },
    batch_size: function (kind, p) {
      return kind === 'image' && p['3'] ? p['3'].batch_size : undefined;
    }
  };

  function promptOfBody(kind, body) {
    var p = body.params || {};
    /* compose 的 filled 是「用户填的值服务端真写进去了」的回执：提示词到底落在
       6.text 还是 500.value，由工具声明决定。只按节点号猜会整批落空——MOSS 的
       提示词在 6.text，不在下面这张名单里，于是「一个时尚美女」带着空 prompt
       提交，模型吃模板默认的老汉长句（2026-11-22 实测）。 */
    var filled = body.filled || {};
    if (typeof filled.prompt === 'string' && filled.prompt) return filled.prompt;
    if (kind === 'video') return String(body.prompt || '');
    if (kind === 'audio') return String((p['6'] && p['6'].prompt) || body.prompt || '');
    return String((p['1'] && p['1'].text) || (p['264'] && p['264'].text) ||
      (p['10'] && p['10'].prompt) || (p['4'] && p['4'].prompt) || body.prompt || '');
  }

  function wantsParam(model, name) {
    return !!(model.params && Object.prototype.hasOwnProperty.call(model.params, name));
  }

  /* 标准变量表达不了的参数在设计器里会落成 c_ 前缀（c_guidance_strength 这种）。
     画布侧的值还是按语义名取，这里把两边对上。 */
  var SOURCE_ALIASES = {
    guidance_strength: ['c_guidance_strength'],
    steps: ['c_steps'],
    seed: ['c_seed'],
    cfg: ['c_cfg'],
    denoise: ['c_denoise'],
    batch_size: ['c_batch_size'],
    duration_seconds: ['c_duration_seconds']
  };

  /* 「画布会带入哪几项」的名字：面板给的 `names`（role → 声明里的键）优先。
     只看 `model.params` 会漏掉第三方口径——zzai 声明的是 `ratio` / `seconds`，
     面板已经把它们摆成「画面比例 / 时长」，这里却报「没有声明常用参数」，
     同一块面板上一句话和下面几行互相打脸。 */
  var SOURCE_ROLE = {
    aspect_ratio: 'ratio', duration_seconds: 'duration',
    batch_size: 'count', seed: 'seed'
  };

  function declaredNameFor(model, source) {
    var spec = paramSpec(model);
    var role = SOURCE_ROLE[source];
    var mapped = role && spec && spec.names ? spec.names[role] : '';
    if (mapped && wantsParam(model, mapped)) return mapped;
    if (wantsParam(model, source)) return source;
    var aliases = SOURCE_ALIASES[source] || [];
    for (var i = 0; i < aliases.length; i++) {
      if (wantsParam(model, aliases[i])) return aliases[i];
    }
    return '';
  }

  var SOURCE_LABEL_CN = {
    seed: '种子', steps: '步数', duration_seconds: '时长', aspect_ratio: '画幅',
    megapixels: '清晰度', width: '宽', height: '高', batch_size: '批量',
    guidance_strength: '贴合度'
  };

  /* 参数区顶部的一句话：让用户看到「画布会给什么、这个模型吃不吃」。
     这也解释了为什么换一个工作流，面板里的字段会整体变一遍——参数是按模型
     契约渲染的，不是画布写死的。 */
  function mapSummary(kind, model) {
    var taken = [];
    Object.keys(SOURCES).forEach(function (source) {
      if (declaredNameFor(model, source)) taken.push(SOURCE_LABEL_CN[source] || source);
    });
    if (!taken.length) {
      return '这个模型没有声明画布的常用参数，将完全按模板默认跑';
    }
    return '画布自动带入：' + taken.join('、') + '；模型没声明的参数不会提交';
  }

  /* 标准变量 = 通用参数；其余（c_* 之类）是模型自己开放的自定义参数。
     参数区按这个分两段排，用户先看到熟悉的尺寸/种子，再看模型特有的东西。

     2026-12-10 起这份名单只是**兜底**：服务端 `param_panel`（统一参数封装层）给出
     字段、中文名与归段，面板认得的名字一律听面板的（`ratio` / `seconds` / `tier`
     这些各家叫法都归到同一颗旋钮）；面板没表态的老模板参数才落到这份表。 */
  var STANDARD_PARAMS = ['resolution', 'aspect_ratio', 'megapixels', 'width', 'height',
    'seed', 'steps', 'cfg', 'duration_seconds', 'total_frames', 'guidance_strength',
    'batch_size', 'negative_prompt', 'fps'];

  function paramSpec(model) {
    var spec = (model && model.param_panel) || null;
    return (spec && spec.schema) ? spec : null;
  }

  /* 归段：面板说通用 **或** 老白名单说通用，都算通用。面板认得的是第三方型号的
     口径（ratio / seconds / tier），老白名单认得的是本地模板的（megapixels / steps）；
     两边都说不是，才进自定义参数。 */
  function isStandardParam(name, model) {
    var spec = paramSpec(model);
    if (spec) {
      var list = spec.fields || [];
      for (var i = 0; i < list.length; i++) {
        if (String(list[i].name) === String(name)) {
          return list[i].group === 'standard' || isLegacyStandard(name);
        }
      }
    }
    return isLegacyStandard(name);
  }

  function isLegacyStandard(name) {
    return STANDARD_PARAMS.indexOf(name) >= 0;
  }

  /* 参数区顺序与中文名都听面板：同一颗旋钮在画布与应用页排同一行、叫同一个名字。 */
  function orderByPanel(rows, spec) {
    var order = {}, labels = {};
    (spec.fields || []).forEach(function (field, index) {
      var name = String(field.name);
      order[name] = index;
      if (field.label) labels[name] = String(field.label);
    });
    rows.forEach(function (row) {
      var want = labels[row.name];
      if (want && String((row.decl || {}).label || '') !== want) {
        row.decl = Object.assign({}, row.decl, { label: want });
      }
    });
    var base = {};
    rows.forEach(function (row, index) { base[row.name] = index; });
    rows.sort(function (a, b) {
      var ia = order[a.name] === undefined ? 999 : order[a.name];
      var ib = order[b.name] === undefined ? 999 : order[b.name];
      if (ia !== ib) return ia - ib;
      return base[a.name] - base[b.name];
    });
    return rows;
  }

  /* 面板给的分段（通用参数 / 自定义参数）+ 面板没登记的名字兜回去，
     免得它们落进「其他」——那等于又长出第三种分法。
     兜底看老白名单：本地模板的 `steps` / `cfg` / `megapixels` 面板里没有，
     但它们一直是「通用参数」，不能因为接了这一层就整批滑进自定义。 */
  function panelGroupsOf(spec, rows) {
    if (!spec || !spec.groups || !spec.groups.length) return null;
    var listed = {};
    var groups = spec.groups.map(function (group) {
      (group.names || []).forEach(function (name) { listed[String(name)] = true; });
      return { id: String(group.id || ''), label: String(group.label || ''),
               names: (group.names || []).map(String) };
    });
    var stdGroup = groups.filter(function (group) { return group.id === 'standard'; })[0];
    var rest = rows.filter(function (row) { return !listed[row.name]; });
    var extraCustom = [];
    rest.forEach(function (row) {
      if (isLegacyStandard(row.name) && stdGroup) stdGroup.names.push(row.name);
      else extraCustom.push(row.name);
    });
    if (extraCustom.length) {
      var customGroup = groups.filter(function (group) { return group.id === 'custom'; })[0];
      if (customGroup) customGroup.names = customGroup.names.concat(extraCustom);
      else groups.push({ id: 'custom', label: '自定义参数', names: extraCustom });
    }
    return groups;
  }

  /* 素材槽不在 params 里（params 只装可调参数），要看契约声明的 slots。
     两处都认：契约槽名优先，标准变量形式的素材参数也接受。 */
  function hasSlot(model, name) {
    var inputs = (model && model.inputs) || {};
    var buckets = ['images', 'videos', 'audios'];
    for (var i = 0; i < buckets.length; i++) {
      var slots = (inputs[buckets[i]] || {}).slots || [];
      if (slots.indexOf(name) >= 0) return true;
    }
    return wantsParam(model, name);
  }

  function collectCommon(kind, model, bodyParams, out, given) {
    /* 画布递上来的**语义值**（body.values）：{prompt, seed, width, height,
       aspect_ratio, duration, megapixels, batch_size, source}。
       优先用它，`SOURCES` 的节点号反推只当兜底：那套号位只对内置模板成立，
       新模板换一套号（不叫 129/132/115/3）就整批猜空，值静默丢、只能吃模板默认。 */
    var values = (given && typeof given === 'object') ? given : {};
    Object.keys(SOURCES).forEach(function (source) {
      var name = declaredNameFor(model, source);
      if (!name) return;
      var semantic = values[VAR_TO_VALUE[source] || source];
      var value = (semantic !== undefined && semantic !== null)
        ? semantic : SOURCES[source](kind, bodyParams);
      if (value !== undefined && value !== null && value !== '') out[name] = value;
    });
    /* 图片节点只有宽高，模型若用 resolution 表达尺寸：能在选项里对上才传。
       宽高要从画布请求体里直接取：多数生图模型（img/*）只声明 resolution，
       不声明 width/height，此时 out.width 根本不存在，尺寸会被静默丢掉、只能吃
       模板的 1024×1024——画布上选的 9:16 竖版就跑不出来。 */
    if (kind === 'image' && wantsParam(model, 'resolution') && !out.resolution) {
      var w = out.width, h = out.height;
      if (!w || !h) {
        var latent = bodyParams['3'] || bodyParams['261'] || {};
        w = w || (values && values.width) || latent.width;
        h = h || (values && values.height) || latent.height;
      }
      if (w && h) {
        var decl = model.params.resolution || {};
        var hit = declEnumOptions(decl).filter(function (opt) {
          return String(opt.value).toLowerCase() === (w + 'x' + h);
        })[0];
        if (hit) out.resolution = hit.value;
      }
    }
    /* 画布没给宽高却给了 resolution 的情况（H3 之外的视频模型），原样透传 */
    return out;
  }

  /* 顺着补丁链取一个素材节点真正的文件名：
     LoadImage.image / LoadAudio.audio / LoadVideo.file 是字符串；
     参考视频走 GetVideoComponents（video → [LoadVideo, 0]），要递归一层。 */
  function mediaNameAt(params, id, depth) {
    var node = params[String(id)];
    if (!node || !node.inputs || (depth || 0) > 3) return null;
    var ins = node.inputs;
    var direct = ins.image || ins.file || ins.audio;
    if (typeof direct === 'string' && direct) return direct;
    if (ins.video && ins.video.length) return mediaNameAt(params, ins.video[0], (depth || 0) + 1);
    return null;
  }

  /* 窄接口的 refs：h3 / runninghub 这类 provider 的目录**不带 slots**，
     后端只认 `refs`，收到空 refs 就沿用模板自带示例图（历史事故：小猫跳舞跑成
     大圣，就是因为这里只发了 vars）。槽位号 ref_image_N 就是 <Picture N+1> 顺序，
     顺序必须保留，不能排序去重。 */
  function collectRefsPayload(kind, bodyParams, model) {
    var p = bodyParams || {};
    var slot = p['136'] || {};
    var out = { images: [], videos: [], audios: [] };
    var i, link, name;
    if (kind === 'video') {
      for (i = 0; i < 9; i++) {
        link = slot['ref_images.ref_image_' + i];
        name = link && link.length ? mediaNameAt(p, link[0]) : null;
        if (name) out.images.push(name);
      }
      for (i = 0; i < 3; i++) {
        link = slot['ref_videos.ref_video_' + i];
        name = link && link.length ? mediaNameAt(p, link[0]) : null;
        if (name) out.videos.push(name);
      }
      for (i = 0; i < 3; i++) {
        link = slot['ref_audios.ref_audio_' + i];
        name = link && link.length ? mediaNameAt(p, link[0]) : null;
        if (name) out.audios.push(name);
      }
      if (slot.drive_audio && slot.drive_audio.length) {
        name = mediaNameAt(p, slot.drive_audio[0]);
        /* 只在契约真有 drive_audio 槽时才发单值键：没有的话数组桶里已经有了
           （ref_audios 循环），硬发会被 _assign_refs 拒（契约外单值键 = 400）。 */
        if (name && (!model || hasSlot(model, 'drive_audio'))) out.drive_audio = name;
      }
      var context = slot['context_video'] || slot.context_video;
      if (context && context.length) {
        name = mediaNameAt(p, context[0]);
        /* 同 drive_audio：契约没有 context_video 槽的模板发了就是 400。 */
        if (name && (!model || hasSlot(model, 'context_video'))) out.context_video = name;
      }
      return out;
    }
    if (kind === 'audio') {
      var audio = p['1'] && p['1'].audio;
      /* 音频铺数组桶，不挑单值键名：后端 _assign_refs 按契约槽位顺序落
         （音色克隆 → source_audio，口型窄接口 → drive_audio 槽）。以前写死
         refs.drive_audio，音色克隆这类契约里没有 drive_audio 的模板提交必 400
         （「audio 槽位不可用」，2026-12-05 用户实测）。 */
      if (typeof audio === 'string' && audio) out.audios.push(audio);
      return out;
    }
    /* 图片：krea2-edit 底图在 '1'.image，有些模板在 '261' */
    var image = (p['1'] && p['1'].image) || (p['261'] && p['261'].image);
    if (typeof image === 'string' && image) out.images.push(image);
    return out;
  }

  /* 模型能吃几张图：契约声明了 slots 就按槽位数，只给 max 的退回 max。
     多图编辑（Qwen2.1 Turbo｜多图编辑 = input_image + ref_image_2/3）就是靠这个
     认出「这里该送 3 张」，而不是按单图编辑那样只送底图。 */
  function imageSlotCount(model) {
    var decl = ((model && model.inputs) || {}).images || {};
    var slots = decl.slots;
    if (Object.prototype.toString.call(slots) === '[object Array]' && slots.length) {
      return slots.length;
    }
    var max = Number(decl.max);
    return isFinite(max) && max > 0 ? max : 1;
  }

  /* 上游图片，顺序 = 提示词里的 P1..Pn。
     画布 buildImageBody 只解一张底图（values.source → '1'.image），三张连线也只有
     第一张进 params；这里按上游同一条 upstreamRefList 取全，顺序天然一致，
     所以提示词里的 <image1>/<image2>/<image3> 一定指用户看到的那三张。 */
  function upstreamPictures(node, limit) {
    var h3 = window.__h3;
    if (!node || !h3 || typeof h3.promptRefUrls !== 'function') return [];
    try {
      var urls = h3.promptRefUrls(node, 'picture') || [];
      return urls.filter(Boolean).slice(0, limit || 9);
    } catch (err) {
      return [];
    }
  }

  /* 按模型契约的素材上限检查 refs，超限返回中文描述，否则返回空串。
     只比较契约里显式声明了 max 的桶；没声明的桶不拦（老模板/无契约时不误伤）。
     与后端 gen_api._assign_refs 的口径一致：上限 = 契约槽位数，超出即拒。 */
  var REF_BUCKET_LABEL = { images: '参考图', videos: '参考视频', audios: '参考音频' };
  function refLimitOver(model, refs) {
    var inputs = (model && model.inputs) || {};
    for (var i = 0; i < ['images', 'videos', 'audios'].length; i++) {
      var bucket = ['images', 'videos', 'audios'][i];
      var decl = inputs[bucket];
      var max = decl && Number(decl.max);
      if (!isFinite(max) || max <= 0) continue;
      var list = (refs && refs[bucket]) || [];
      if (list.length > max) {
        return REF_BUCKET_LABEL[bucket] + '最多 ' + max + ' 张，当前 ' + list.length + ' 张';
      }
    }
    return '';
  }

  function collectRefs(kind, model, bodyParams, vars) {
    var p = bodyParams;
    if (kind === 'video') {
      Object.keys(p['136'] || {}).forEach(function (key) {
        var link = p['136'][key];
        if (!link || !link.length) return;
        if (key === 'drive_audio') {
          var name = fileNameOf(p, link);
          if (name && hasSlot(model, 'drive_audio')) vars.drive_audio = name;
          return;
        }
        var bucket = slotBuckets(key);
        if (!bucket) return;
        var varName = bucket[1] + (bucket[2] + 1);
        if (!hasSlot(model, varName)) return;
        var fileName = fileNameOf(p, link);
        if (fileName) vars[varName] = fileName;
      });
      return;
    }
    if (kind === 'audio') {
      var audio = p['1'] && p['1'].audio;
      if (audio && hasSlot(model, 'source_audio')) vars.source_audio = audio;
      if (audio && hasSlot(model, 'drive_audio')) vars.drive_audio = audio;
      return;
    }
    /* 图片编辑：底图在 '1'.image（krea2-edit / qwen21-edit 都是这个位置） */
    var image = (p['1'] && p['1'].image) || (p['261'] && p['261'].image);
    if (!image) return;
    if (hasSlot(model, 'input_image')) vars.input_image = image;
    else if (hasSlot(model, 'source_image')) vars.source_image = image;
  }

  function rewrite(input, init) {
    if (state.off) return null;
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url || url.indexOf(LEGACY) < 0) return null;
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'POST') return null;
    var raw = init && init.body;
    if (typeof raw !== 'string') return null;
    var body;
    try { body = JSON.parse(raw); } catch (err) { return null; }
    if (!body || typeof body !== 'object') return null;

    var nodeId = ((body.snapshot || {}).node_id) || '';
    var node = nodeId ? nodeById(nodeId) : null;
    var cm = customModelOf(node);
    if (!cm) return null;
    var model = modelOf(cm.id);
    if (body.localModelId) {
      if (!independent(model) || cm.id !== body.localModelId)
        return { blocked: true, message: '独立模型已切换或不可用，请重新选择' };
      var localParams = {};
      Object.keys(model.params || {}).forEach(function (key) {
        if (key === 'prompt') return;
        var value = (node.customParams || {})[key];
        if (key === 'seed' && (value == null || value === '')) {
          /* 只沿用独立引擎范围内的种子，超出范围时按模型声明随机。 */
          var explicit = Number((body.filled || {}).seed);
          value = Number.isInteger(explicit) && explicit > 0 && explicit <= 4294967295
            ? explicit : (model.params[key] || {}).default;
        }
        if (value != null && value !== '') localParams[key] = value;
      });
      var localPayload = { model_id: cm.id, prompt: body.filled.prompt, params: localParams,
        ref_convert: body.localConvert,
        refs: body.refs || {}, snapshot: body.snapshot, client_id: body.client_id };
      state.lastRewrite = { model: cm.id, kind: kindOf(node), payload: localPayload,
        nodeId: nodeId, channel: 'native', label: model.label };
      return { url: NARROW, body: JSON.stringify(localPayload) };
    }
    if (!model) return null;
    var kind = kindOf(node);
    if (!kind) return null;
    /* 模型产物类型与节点不符时绝不改写：图片产物写不进视频节点，跑完也是白跑。
       多产物条目（勾了图片＋视频 → 目录带 outputs/kinds 数组）按 `fitsKind` 判，
       用单值 `output_kind` 判会把菜单里能选的第二项在这里静默拒掉（能选不能用）。 */
    var outKind = model.output_kind || model.mode || 'image';
    if (cm.kind && cm.kind !== kind) return null;
    var multi = (Array.isArray(model.outputs) && model.outputs.length)
      || (Array.isArray(model.kinds) && model.kinds.length);
    if (multi ? !fitsKind(model, kind) : outKind !== kind) return null;

    var bodyParams = body.params || {};
    /* 接入的模型**就是画布这次用的工具**时，body.params 已经是服务端按工具声明
       组装好的节点补丁（8.width / 6.text / 9.seed …），最忠实的就是原样带上。
       再翻译一遍反而会丢：compose 回执里尺寸是 aspect_ratio + megapixels 两个
       语义名（宽高在服务端已展开落进 8.width/8.height），而 MOSS 的目录条目只
       声明 width/height —— 按名字过滤时两边对不上，16:9 2K 就退回模板默认
       1024×1024（2026-11-22 实测）。 */
    var sameTool = !!(body.type && cm.id && String(body.type) === String(cm.id));
    var params = sameTool ? JSON.parse(JSON.stringify(bodyParams))
      : collectCommon(kind, model, bodyParams, {}, body.values);
    /* 补漏：collectCommon 是按节点号猜的（p['3'].width 这类），换一套模板就猜空。
       compose 回执 filled 里是语义名 → 实际写入值，只补「模型声明了但没猜到」的键，
       已猜到的保持原值，老报文（没有 filled）行为完全不变。 */
    var filled = (body.filled && typeof body.filled === 'object') ? body.filled : {};
    if (!sameTool) {
      Object.keys(filled).forEach(function (name) {
        if (name === 'prompt' || name === 'source') return;
        if (!wantsParam(model, name)) return;
        if (params[name] !== undefined) return;
        var value = filled[name];
        if (value === null || value === undefined || value === '') return;
        params[name] = value;
      });
    }
    var custom = node.customParams || {};
    /* 卡片的显式值并进来，同时按 `finalSizeParams` 的口径把画布派生的尺寸键收掉：
       「两个入口各说各的」在这里只留一个（见该函数的说明）。 */
    params = finalSizeParams(model, params, custom);
    /* 声明式模型（没有工作流落点）：参数只认声明与用户的显式选择，**不从画布
       H3 语义反推**。豆包的「自动」在画布语义里不存在，反推出来就是 16:9；时长
       同理会带成 H3 的整秒档。所以这里按声明整体接管：选过的用选过的，没选过的
       用声明默认 —— 否则卡片写「自动 · 5s」、发出去却是「16:9 · 5s」。 */
    var decl = declaredPanelOf(model, kind);
    if (decl) {
      Object.keys(model.params || {}).forEach(function (name) {
        if (name === 'prompt' || name === 'seed') return;
        var d = model.params[name] || {};
        if (custom[name] !== undefined) { params[name] = custom[name]; return; }
        if (d.default !== undefined) params[name] = d.default;
        else delete params[name];
      });
    }
    var vars = {};
    collectRefs(kind, model, bodyParams, vars);
    /* refs 与 vars 同时带上：契约有素材槽的（comfy-local）走 vars，槽位不进契约的
       （h3 / runninghub）只能走 refs；后端 _assign_refs 遇到同名 slot 会跳过，
       两条通道并存不会把同一条素材喂两遍。 */
    var refs = collectRefsPayload(kind, bodyParams, model);
    /* 图片素材：契约声明了哪些槽，就按 `inputs.images.slots` 一条对一条地送。
       不补这一步的话，三张连线只有第一张进 params（画布 buildImageBody 只解
       一张底图），后端只能拿同一张图填 input_image + ref_image_2，第三个槽
       留着模板自带的示例图 —— 用户看到的是「三张图连好了，出来却是陌生人」。

       **必须显式带 slot 名，而且一张也要带**：后端的槽位顺序现在是契约声明顺序
       （input_image 在前），但画布这条 params 通道解出来的 refs 没有槽名，
       只连一张时会被塞进「第一个空槽」而不是主图位。带上槽名，P1..Pn 与
       `<image1>`..`<imageN>` 才是同一套编号。

       没声明 slots 的窄接口模型（豆包只给 max=9，参考图没有槽位概念）也按上游
       顺序全量铺进 refs.images —— 否则只剩 collectRefsPayload 从模板底图槽
       反推出的那 1 张，P2..Pn 整体丢失：豆包图片编辑提示词里写着 <image1>/<image2>，
       网页只收到 1 张参考图，第二张素材（裙子）根本没传（2026-12-05 实测）。
       声明了 slots 的带槽名铺，没声明的按序铺裸 URL：map 里那一个三元已经
       把两种形态都处理了，判据只看「有没有上游图」。 */
    if (kind === 'image') {
      var ups = upstreamPictures(node, imageSlotCount(model));
      if (ups.length) {
        var names = (((model.inputs || {}).images || {}).slots) || [];
        refs.images = ups.map(function (url, i) {
          return names[i] ? { slot: String(names[i]), url: url } : url;
        });
      }
    }
    /* 画布已经把「上传后的 ComfyUI 文件名」直接塞进 body.refs（h3-canvas.js 的
       runVideo 只对接了自定义模型的节点这么做）。这比从 params 的 136 槽反推更
       可靠：画布模板的 136 是 AudioConditioning，只有 ref_images / drive_audio，
       没有 ref_audios 槽 —— 光反推只能拿到参考图，驱动音频会整个丢掉，口型就
       对着模板自带示例音频跑了。两份都有时以 body.refs 为准（它就是本次上传结果）。 */
    var bodyRefs = body.refs;
    if (bodyRefs && typeof bodyRefs === 'object') {
      ['images', 'videos', 'audios'].forEach(function (bucket) {
        var list = bodyRefs[bucket];
        if (Object.prototype.toString.call(list) === '[object Array]' && list.length) {
          refs[bucket] = list.slice();
        }
      });
      if (bodyRefs.drive_audio) refs.drive_audio = bodyRefs.drive_audio;
      if (bodyRefs.context_video) refs.context_video = bodyRefs.context_video;
    }
    var refCount = refs.images.length + refs.videos.length + refs.audios.length
      + (refs.drive_audio ? 1 : 0) + (refs.context_video ? 1 : 0);

    var payload = {
      model_id: cm.id,
      prompt: promptOfBody(kind, body),
      params: params,
      snapshot: body.snapshot || {},
      client_id: body.client_id || '',
      /* 节点上选的执行渠道跟着请求走：窄接口本来就认 channel_id（只作用于本次，
         不落盘）。不带就等于把画布上刚选的那台机器丢了，又落回应用默认。 */
      channel_id: body.channel_id || '',
      /* 「libtv 转换」开关跟着请求走：服务端对第三方模型也会把 {{Mixed 1}} /
         @image#1:image.png 改写成 <Picture 1>，但开关关着时用户要的是原文，
         不带这个字段服务端只能按「默认开」处理。 */
      ref_convert: (window.__h3 && window.__h3.refConvertOn)
        ? !!window.__h3.refConvertOn() : true
    };
    if (Object.keys(vars).length) payload.vars = vars;
    /* 节点上选的自定义 LoRA（本地 ComfyUI 工作流才有）：compose 的 body 里带着
       （resource_spec 已收进 body.loras），但这条改写通道的 payload 是重建的，
       不补就静默丢失 —— 用户挂了打斗 LoRA，跑完才发现没生效。只在模型确实挂得
       了 LoRA 时带上（豆包 / 厂商模型不带，避免后端 400 拒整单）。 */
    var nodeLoras = (window.__loraPicker && window.__loraPicker.lorasOf && loraAllowed(node))
      ? window.__loraPicker.lorasOf(node) : [];
    if (nodeLoras.length) payload.loras = nodeLoras;
    /* 提交前按「模型契约声明的素材上限」拦截，别让用户挂满素材、跑一次才在后端
       收到「images 最多 3 条，收到 7 条」那种英文/后端报文。原生 H3 节点的
       MAX_REF_IMAGE 校验（h3-canvas.js:overRefLimit）只管内置引擎那条路；自定义
       模型节点走本文件改写的 /api/gen/tasks，之前没有任何前置校验。
       上限以 model.inputs[bucket].max 为准——契约是唯一事实，前端不另存一份。 */
    var over = refLimitOver(model, refs);
    if (over) {
      note('「' + (model.label || cm.id) + '」' + over + '，请减少引用后再生成', true);
      return { blocked: true, message: over };
    }
    if (refCount) {
      if (!refs.images.length) delete refs.images;
      if (!refs.videos.length) delete refs.videos;
      if (!refs.audios.length) delete refs.audios;
      payload.refs = refs;
    }
    state.lastRewrite = { model: cm.id, kind: kind, payload: payload,
                          nodeId: nodeId, channel: channelOf(model).key,
                          label: model.label || cm.id };
    console.info('[canvas-model-menu] ' + nodeId + ' → ' + cm.id + '（' + kind + '：' +
      Object.keys(params).length + ' 参数，' + refCount + ' 素材）');
    return { url: NARROW, body: JSON.stringify(payload) };
  }

  /* ------------------------- 渠道不可用的降级 -------------------------
     本地模板永远在：外部渠道挂了（网络不通 / Key 失效 / 对方 5xx）时，用户要的是
     「这一镜先跑出来」，不是一句英文错误。这里做两件事：
       - 提交阶段就失败 → 问一句，同意就切回本机模板、原样重发（请求还没落地，
         重跑是安全的）；
       - 生成中途失败 → 只把节点切回本机模板并说清楚，重跑由用户点（那条任务
         在对方那边可能已经计费，不该替他再跑一次）。 */

  function isRemoteChannel(key) {
    return key === 'external' || key === 'cloud' || key === 'plugin';
  }

  function switchToBuiltin(nodeId) {
    var node = nodeById(nodeId);
    if (!node) return;
    delete node.customModel;
    delete node.customParams;
    state.renderedFor = '';
    try { renderParamsBlock(); } catch (err) { }
    try { paintPill(); } catch (err) { }
    try {
      if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave();
    } catch (err) { /* 落盘失败不影响已切回来的选择 */ }
  }

  function note(text, isErr) {
    try {
      if (window.__h3 && window.__h3.toast) window.__h3.toast(text, !!isErr);
    } catch (err) { /* 没有画布 toast 时静默：弹窗已经说过一遍 */ }
  }

  function askDialog(opts) {
    var dlg = window.__dlg;
    if (dlg && typeof dlg.confirm === 'function') return dlg.confirm(opts);
    // 极端情况下（画布对话框没加载）退回原生确认，不能因为美化组件缺失就不问了
    return Promise.resolve(window.confirm ? window.confirm(opts.title + '\n\n' + opts.message) : false);
  }

  function rememberTask(res, ctx) {
    if (!res || !res.clone) return;
    try {
      res.clone().json().then(function (body) {
        var id = String((body && (body.task_id || body.id)) || '');
        if (!id) return;
        state.taskOf[id] = { nodeId: ctx.nodeId, modelId: ctx.model, channel: ctx.channel,
                             label: ctx.label };
        var keys = Object.keys(state.taskOf);
        if (keys.length > 40) keys.slice(0, keys.length - 40).forEach(function (key) {
          delete state.taskOf[key];
        });
      }).catch(function () { /* 响应不是 JSON 就不记，降级只是少一条线索 */ });
    } catch (err) { /* 已被消费的响应无法 clone：忽略 */ }
  }

  /* 提交就 4xx/5xx：多半是渠道挂了或 Key/余额有问题，这时切本机重跑是安全的 */
  function downgradeSubmit(ctx, res, self, args) {
    if (!isRemoteChannel(ctx.channel)) return res;
    var detail = 'HTTP ' + res.status;
    var read = (res.clone ? res.clone().json() : Promise.reject(new Error('no-clone')))
      .then(function (body) {
        var text = (body && (body.detail || body.error)) || '';
        if (text) detail = String(text).slice(0, 300);
      })
      .catch(function () { /* 非 JSON 错误体：保留 HTTP 状态码 */ });
    return read.then(function () {
      var msg = '「' + ctx.label + '」这条外部渠道没跑通：\n' + detail + '\n\n' +
        '要不要改用本机模板（画布原本的工作流）重新执行？\n' +
        '本机执行需要先配置好本地引擎、模型和工作流，生成效果也可能不同。';
      return askDialog({ title: '外部渠道不可用', message: msg,
                         okText: '改用本机执行', cancelText: '先不跑' });
    }).then(function (go) {
      if (!go) return res;
      switchToBuiltin(ctx.nodeId);
      note('外部渠道不可用，已切回本机模板重跑', true);
      // 原样重发：模型绑定已清掉，这次不会再被改写成窄接口请求
      return original.apply(self, args);
    });
  }

  /* 轮询期间失败：保留原模型，用户确认后才切回本机模板，是否重跑交给用户。 */
  function offerSwitch(info, detail) {
    var msg = '「' + (info.label || info.modelId) + '」生成失败：\n' +
      (detail || '对方没有返回失败原因') + '\n\n' +
      '当前保留原模型。也可以切换本机模板，需先配置好本地引擎、模型和工作流。';
    askDialog({ title: '外部渠道生成失败', message: msg,
                okText: '切回本机模板', cancelText: '保留原选择' })
      .then(function (ok) { if (ok) switchToBuiltin(info.nodeId); });
  }

  /* 失败钉到节点上（唯一落点是补丁层的 __cgp.error，badge 模式不盖已有产物）。
     空占位卡由 __mt.markFailed 那条链自己处理（盖红条），这里只管「已经有图的卡」。 */
  function failOnNode(nodeId, reason) {
    var cgp = window.__cgp;
    if (!cgp || typeof cgp.error !== 'function' || !nodeId) return;
    try { cgp.error(String(nodeId), reason, { badge: true }); } catch (err) { /* 装饰层出错不影响生成 */ }
  }

  function watchPoll(url, promise) {
    var tail = String(url).split(LEGACY + '/')[1] || '';
    var taskId = decodeURIComponent(tail.split('?')[0]);
    if (!taskId || !state.taskOf[taskId]) return;
    promise.then(function (res) {
      var info = state.taskOf[taskId];
      if (!info || !res || !res.ok || !res.clone) return;
      try {
        res.clone().json().then(function (body) {
          var status = String((body && body.status) || '');
          if (status === 'succeeded' || status === 'cancelled') {
            delete state.taskOf[taskId];
            return;
          }
          if (status !== 'failed') return;
          delete state.taskOf[taskId];
          var reason = String((body && body.error) || '任务失败');
          /* 失败钉在这张卡上（角标，不盖已有产物）：以前本地失败画布上什么都不留，
             只有右侧一条消息，用户看不出「刚点的那次挂了」（2026-12-13 现场）。 */
          failOnNode(info.nodeId, reason);
          if (!isRemoteChannel(info.channel)) return;
          offerSwitch(info, reason);
        }).catch(function () { /* 查询响应解析不了：等下一轮 */ });
      } catch (err) { /* 同上 */ }
    }).catch(function () { /* 网络抖动：轮询本身会重试 */ });
  }

  /* ------------------------- 启动 ------------------------- */

  var COMPOSE = '/api/canvas/resources/compose';

  /* 画布模板的自定义参数：runVideo / buildImageBody 只递提示词、尺寸、种子，
     模板自己开放的 c_lora_strength / steps / upscale_enabled 没有插槽位置。
     这里在组装请求前把它们并进 values —— 只并模板 request 落了点的键，
     服务端还会按同一份声明再过滤一次，A 模板的残留参数进不了 B 模板。 */
  function injectTemplateParams(input, init) {
    if (!init || !init.body) return init;
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (String(url).indexOf(COMPOSE) !== 0) return init;
    var body;
    try { body = JSON.parse(String(init.body)); } catch (err) { return init; }
    var node = body && body.node;
    var values = body && body.values;
    if (!node || !values || typeof values !== 'object') return init;
    var extra = node.customParams;
    if (!extra || typeof extra !== 'object') return init;
    var model = modelForNode(node);
    var writes = (model && model.writes) || null;
    var merged = null;
    Object.keys(extra).forEach(function (name) {
      var value = extra[name];
      if (value === '' || value === null || value === undefined) return;
      var key = VAR_TO_VALUE[name] || name;
      /* 目录没加载到时不拦：服务端按 request 过滤，不认识的值本来就不会写进图 */
      if (writes && writes.length && writes.indexOf(key) < 0) return;
      merged = merged || {};
      merged[key] = value;
    });
    if (!merged) return init;
    body.values = Object.assign({}, values, merged);
    return Object.assign({}, init, { body: JSON.stringify(body) });
  }

  /* 不走 ComfyUI 执行池的模型（本机独立引擎、本机浏览器渠道、外部 REST API）
     参考素材直接读本地 assets/，提交前不该把素材上传到 ComfyUI：
     本机没开 ComfyUI 时，基线 runVideo / buildImageBody / runVoice 会先打
     /api/upload/ensure，画布选了浏览器 / 外部渠道或节点换了这类模型也会在
     上传一步报连接拒绝。 */
  function skipsComfyUpload(node) {
    if (!node) return false;
    var cm = customModelOf(node);
    if (!cm) return false;
    var model = modelOf(cm.id);
    if (model) {
      if (independent(model)) return true;
      var sk = String(model.source_kind || '');
      return sk === 'browser' || sk === 'external';
    }
    /* 目录尚未加载完时的兜底：节点已记录 vendor（browser / external）或独立推理前缀 */
    var v = String(node.vendor || '');
    if (v === 'browser' || v === 'external') return true;
    var id = String(cm.id || '');
    return id.indexOf('native/') === 0 || id.indexOf('tela-studio/') === 0;
  }

  function nodeUsesMediaUrl(node, targetUrl) {
    if (!node || !targetUrl) return false;
    var h3 = window.__h3;
    if (h3 && typeof h3.upstreamMedia === 'function') {
      try {
        var up = h3.upstreamMedia(node.id) || {};
        var buckets = ['images', 'videos', 'audios'];
        for (var i = 0; i < buckets.length; i++) {
          var list = up[buckets[i]] || [];
          for (var j = 0; j < list.length; j++) {
            if (list[j] && list[j].url === targetUrl) return true;
          }
        }
      } catch (_) { /* ignore */ }
    }
    if (node.finalUrl === targetUrl || node.url === targetUrl) return true;
    var imgs = Array.isArray(node.images) ? node.images : [];
    for (var k = 0; k < imgs.length; k++) {
      if (imgs[k] && imgs[k].url === targetUrl) return true;
    }
    return false;
  }

  /* 判断这次 /api/upload/ensure 是否可以跳过 ComfyUI 上传：
     1) 节点显式打了 localMediaChannel（native / tela-studio 兼容旧契约）；
     2) 当前正在运行的节点里，所有引用到这份素材的节点都无需 ComfyUI。
     同一画布上若混排了 ComfyUI 节点与豆包 / 外部节点，或对豆包产物右键「放大」
     （超分占位卡无 customModel），ComfyUI 侧仍照常上传，互不误伤。 */
  function shouldSkipEnsure(data) {
    if (!data || !data.url) return false;
    if (data.channel_id === localMediaChannel) return true;
    var h3 = window.__h3;
    var running = h3 && h3.state && h3.state.running;
    if (!running || typeof running !== 'object') return false;
    var ids = Object.keys(running);
    if (!ids.length) return false;
    var matched = [];
    for (var i = 0; i < ids.length; i++) {
      var n = nodeById(ids[i]);
      if (n && nodeUsesMediaUrl(n, data.url)) matched.push(n);
    }
    if (!matched.length) return false;
    for (var m = 0; m < matched.length; m++) {
      if (!skipsComfyUpload(matched[m])) return false;
    }
    return true;
  }

  function localPreparation(input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!init || typeof init.body !== 'string' || (url !== COMPOSE && url !== '/api/upload/ensure')) return;
    var data;
    try { data = JSON.parse(init.body); } catch (_) { return; }
    if (url !== COMPOSE) {
      if (shouldSkipEnsure(data)) return { comfy_name: data.url };
      return;
    }
    var cm = customModelOf(data.node);
    if (!cm || !independent(modelOf(cm.id))) return;
    var values = data.values || {};
    var refs = data.refs || {};
    var group = data.class === 'audio' ? 'audios' : 'images';
    if (!refs[group] && values.source) refs[group] = [values.source];
    return { filled: values, body: { localModelId: cm.id, localConvert: data.ref_convert, params: {}, refs: refs } };
  }

  /* legacy 提交兜底：节点上选了 LoRA、组装体却没带 loras 时按 snapshot
     节点补齐（{name, strength[, node]}，与后端 lora_inject.collect 同
     形状）。正常链 compose 已把 node.loras 收进 body.loras，这里只补
     缺口（内嵌工作流/自定义组装等没收的路），已有 loras 一字不动；
     挂不了 LoRA 的模型（豆包/厂商）不带，避免后端整单 400。 */
  function injectNodeLoras(input, init) {
    if (!init || typeof init.body !== 'string') return init;
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (String(url).split('?')[0] !== LEGACY) return init;
    var method = String(init.method || 'GET').toUpperCase();
    if (method !== 'POST') return init;
    var body;
    try { body = JSON.parse(init.body); } catch (err) { return init; }
    if (!body || typeof body !== 'object') return init;
    if (Array.isArray(body.loras) && body.loras.length) return init;
    var nodeId = ((body.snapshot || {}).node_id) || '';
    var node = nodeId ? nodeById(nodeId) : null;
    if (!node || !window.__loraPicker || !window.__loraPicker.lorasOf) return init;
    if (window.__loraPicker.canLora && !window.__loraPicker.canLora(node)) return init;
    if (!loraAllowed(node)) return init;
    var loras = window.__loraPicker.lorasOf(node);
    if (!loras.length) return init;
    body.loras = loras;
    return Object.assign({}, init, { body: JSON.stringify(body) });
  }

  var original = window.fetch;
  if (typeof original === 'function') {
    window.fetch = function patchedFetch(input, init) {
      var prepared = localPreparation(input, init);
      if (prepared) return Promise.resolve(new Response(JSON.stringify(prepared),
        { headers: { 'Content-Type': 'application/json' } }));
      init = injectTemplateParams(input, init);
      init = injectNodeLoras(input, init);
      var rw = rewrite(input, init);
      if (rw && rw.blocked) {
        /* 提交前校验没过：不发任何后端请求。返回一个 ok:false 的 Response，
           上游 res.json() 拿得到中文原因，且不该触发渠道降级（那是网络故障用的）。 */
        return Promise.resolve(new Response(
          JSON.stringify({ detail: rw.message || '素材数量超过模型上限' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }));
      }
      if (!rw) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        if (String(url).indexOf(LEGACY + '/') === 0) {
          /* 用改过的 init：compose 注入就是走的这条路，回退 arguments 会把它丢掉 */
          var pending = original.call(this, input, init);
          watchPoll(String(url), pending);
          return pending;
        }
        return original.call(this, input, init);
      }
      var ctx = state.lastRewrite || {};
      var self = this;
      /* 降级重发要用注入后的 init（模板参数/LoRA 都在里面），
         回退原始 arguments 会把注入丢掉 */
      var args = [input, init];
      return original.call(this, rw.url, Object.assign({}, init, { body: rw.body }))
        .then(function (res) {
          if (res && res.ok) { rememberTask(res, ctx); return res; }
          return downgradeSubmit(ctx, res, self, args);
        });
    };
  }

  function injectCss() {
    if (document.getElementById('cmmCss')) return;
    var link = document.createElement('link');
    link.id = 'cmmCss';
    link.rel = 'stylesheet';
    link.href = '/static/css/canvas-model-menu.css?v=' + (window.__ASSET_V__ || '');
    document.head.appendChild(link);
  }

  /* 右侧 AI 助手栏 380px 挂在 body 上（z-index 111），而 #panel 在 fixed 的
     #h3app 里自成堆叠上下文：面板 z-index 再高也盖不住助手栏。上游 placePanel
     只按 innerWidth 夹 left，靠右的节点（实测图片节点 left=888、宽 640，助手栏
     left=1300）会把右缘 228px 压进助手栏下面，种子「随机」等按钮看得见点不到。
     这里不动上游定位/拖拽，只做水平避让：面板可见时把 left 夹到助手栏左侧。 */
  var panelClampObserver = null;
  function keepPanelClear() {
    var panel = document.getElementById('panel');
    if (!panel || panel.hidden) return;
    var dock = document.getElementById('agentDock');
    if (!dock || dock.hidden || dock.hasAttribute('hidden')) return;
    var dr = dock.getBoundingClientRect();
    if (!dr.left || dr.left <= 0) return;
    var pr = panel.getBoundingClientRect();
    var left = parseFloat(panel.style.left);
    if (!isFinite(left)) return;
    /* 只有真压住才让位。助手栏现在是一扇能拖到屏幕中间、也不占满高度的浮窗，
       「面板右缘超过 dockLeft」不再等于被盖住 —— 它可能在窗口右边，也可能在
       窗口下边。按老口径无差别往左夹，会把根本没被遮的参数面板推到左边去。 */
    if (pr.bottom <= dr.top + 1 || pr.top >= dr.bottom - 1) return;
    if (pr.right <= dr.left + 1 || pr.left >= dr.right - 1) return;
    var maxLeft = Math.max(8, dr.left - pr.width - 16);
    if (left <= maxLeft) return;
    panel.style.left = maxLeft + 'px';
  }

  function watchPanel() {
    var panel = document.getElementById('panel');
    if (!panel || panelClampObserver || typeof MutationObserver !== 'function') return;
    panelClampObserver = new MutationObserver(function () {
      if (panel.__cmmClampBusy) return;
      panel.__cmmClampBusy = true;
      try { keepPanelClear(); } finally { panel.__cmmClampBusy = false; }
    });
    panelClampObserver.observe(panel, { attributes: true, attributeFilter: ['style', 'hidden'] });
  }

  /* 老版首页只写了生成目录 id。只在载入时修正仍保持原状的首页结果，
     不替换用户已选择的模型，不修改全局默认，不为修复单独触发保存。 */
  var checkedHomeCanvas = null;
  function restoreHomeImageBinding() {
    var h = window.__h3, s = h && h.state;
    if (!s || !s.canvas || checkedHomeCanvas === s.canvas || !state.models.length) return;
    var node = h.nodeById && h.nodeById('img_1');
    if (node && node.type === 'image' && node.nodeKind === 'gen' && node.genTaskId &&
        node.imageModel && !node.workflow && !node.customModel && !node.modelPinned && !node.vendor) {
      var model = modelOf(node.imageModel);
      if (model && model.capability === 'image' && window.TingyinUI2) {
        var binding = window.TingyinUI2.homeImageBinding(model, h.imageModels);
        if (binding) {
          if (binding.customModel) delete node.imageModel;
          Object.assign(node, binding);
          refreshBarAfterCatalog();
        }
      }
    }
    checkedHomeCanvas = s.canvas;
  }

  function tick() {
    restoreHomeImageBinding();
    ensurePill();
    /* dock 不再单独插「接入模型」「参数」按钮：模型选择与参数都在参数 pill 上
       （内置模板与已接入模型同一个菜单），避免同一件事有两个入口。 */
    hideBuiltinModelPicker();
    paintPill();
    renderParamsBlock();
    watchPanel();
    keepPanelClear();
  }

  /* 完整面板里上游还有一个内置模型/工作流下拉（#modelPill）：它和「模型」胶囊
     并列，会让人以为模型有两处可选。统一菜单已经包含内置模板，把它藏起来。
     上游每次重绘都会重建这个按钮，所以放在 tick 里兜底。 */
  function hideBuiltinModelPicker() {
    var el = document.getElementById('modelPill');
    if (el && !el.hidden) el.hidden = true;
  }

  function boot() {
    injectCss();
    state.fav = loadFav();
    tick();
    /* 目录先预拉一次：打开菜单就不用等；失败也不吵，开菜单时会再试 */
    loadModels().catch(function () { });
    /* 面板由上游重绘：胶囊会一起被摘，参数区也可能换节点，用轻量定时器保证跟手 */
    setInterval(tick, 700);
    /* 目录懒加载：每 5 分钟后台重拉一次。
       **不能清成 []**：豆包这类声明式模型的参数条全靠目录条目，清掉后下一次
       重画就查不到模型 —— 比例/时长整排消失、胶囊退回裸 id，而且在用户点开
       一次模型菜单之前都不会恢复（2026-12-03 用户截图「怎么没有参数，模型
       也不对」）。保留旧表继续用，拉到新表再整体替换。 */
    setInterval(function () { loadModels(true).catch(function () { }); }, 5 * 60 * 1000);
    /* 画布那边的 boot 可能比本脚本（defer）先恢复：它拿不到 __cmmLand 时
       会把深链挂到 __pendingLand，这里接手跑一次，谁先就绪都不丢落点 */
    if (window.__pendingLand) {
      var pendingId = window.__pendingLand;
      window.__pendingLand = '';
      try { landGuidance(String(pendingId)); } catch (err) { }
    }
  }

  /* 参数条渲染虚拟尺寸要的全套：当前落在「哪个比例 / 哪档清晰度」+ 可选项。
     值一律从 customParams 读（提交链路只认它），没显式设过就回落到契约默认值，
     所以「没动过」和「动过但等于默认」在参数条上看不出差别 —— 这里只做显示，
     不替用户把默认值写进节点，否则「恢复默认」就没法区分了。 */
  function virtualSizeInfo(node, model) {
    var vs = virtualSizeOf(model);
    if (!vs) return null;
    var params = model.params || {};
    var custom = (node && node.customParams) || {};
    var decl = vs.decl;
    /* 「显式说过的」优先于「契约默认值」：`custom.resolution` 是像素/档位，`ratio` 是
       没有像素行的比例跟档位词型厂商的那一格。先按显式分辨率归组，再按显式比例，
       两者都没有才把契约默认摆出来当预览 —— 与 `finalSizeParams` 的取舍同一顺序，
       否则就是「卡片显示 4:3、实际按 9:16 出图」（2026-12-12）。 */
    var explicit = String(custom.resolution || '').trim();
    var cur = explicit || String(decl.default || '');
    var group = explicit ? sizeGroupOfTier(vs.groups, cur) : null;
    if (!group) {
      var picked = String(custom.ratio || custom.aspect_ratio || '');
      if (picked) {
        vs.groups.forEach(function (g) {
          if (String(g.value) === picked) group = g;
        });
      }
    }
    if (!group) group = cur ? sizeGroupOfTier(vs.groups, cur) : null;
    var tier = null;
    if (group) {
      (group.tiers || []).forEach(function (row) {
        if (String(row.value) === cur) tier = row;
      });
    }
    if (!tier) {
      /* 没显式值：契约默认值多半是第一组的推荐档，摆出来让用户知道「现在会出什么」 */
      group = group || vs.groups[0];
      tier = (group && (sizeRecommendedTier(group) || (group.tiers || [])[0])) || null;
    }
    function optionsOf(name) {
      var d = params[name];
      if (!d) return [];
      return (d.options || []).map(function (opt) {
        return (opt && typeof opt === 'object') ? opt.value : opt;
      });
    }
    var qOpts = optionsOf('quality');
    var nOpts = optionsOf('n');
    var qCur = custom.quality !== undefined ? String(custom.quality)
      : (params.quality && params.quality.default !== undefined ? String(params.quality.default) : '');
    var nCur = custom.n !== undefined ? Number(custom.n)
      : Number((params.n && params.n.default) || 1);
    return {
      virtual: true,
      value: tier ? String(tier.value) : cur,
      aspect: group ? String(group.value) : '',
      aspectLabel: group ? String(group.label || group.value) : '',
      tier: tier ? String(tier.tier || tier.mp_label || '') : '',
      pixels: tier ? String(tier.pixels || tier.value) : '',
      groups: vs.groups.map(function (g) {
        return { value: String(g.value), label: String(g.label || g.value),
                 tiers: (g.tiers || []).map(function (t) {
                   return { value: String(t.value), tier: String(t.tier || ''),
                            pixels: String(t.pixels || t.value),
                            mp_label: String(t.mp_label || ''), standard: !!t.standard };
                 }) };
      }),
      quality: qCur,
      qualityOptions: qOpts,
      qualityLabel: String((params.quality || {}).label || '画质'),
      count: isFinite(nCur) ? nCur : 1,
      countOptions: nOpts.length ? nOpts : [1, 2, 3, 4]
    };
  }

  /* 用户手填的尺寸/比例：「16:9」或「1920x1080」两种写法都收。
     外部 API 的 ratio 与 resolution 都是上游白名单（zzai 实测：比例只认型号声明的
     那几种，像素由档位决定），所以这里不做「随便填」，只做「就近归位」——
     填的比例如实不在白名单里就当场说清，不提交一个注定 400 的请求。 */
  function parseSizeText(text) {
    var s = String(text || '').trim().replace(/[×✕＊*]/g, 'x').replace(/：/g, ':');
    var m = /^(\d{2,5})\s*x\s*(\d{2,5})$/i.exec(s);
    if (m) return { w: Number(m[1]), h: Number(m[2]) };
    m = /^(\d{1,3}(?:\.\d+)?)\s*:\s*(\d{1,3}(?:\.\d+)?)$/.exec(s);
    if (m && Number(m[1]) > 0 && Number(m[2]) > 0) return { aw: Number(m[1]), ah: Number(m[2]) };
    return null;
  }

  /* 把「16:9 / 1920x1080」落到声明里最近的比例与档位。
     返回 ok:false 时带 reason —— dock 直接把这句话显示在输入框下面。 */
  function matchVirtualSize(node, text) {
    var model = modelForNode(node);
    var vs = virtualSizeOf(model);
    if (!vs) return { ok: false, reason: '这个模型没有可选的画面尺寸' };
    var parsed = parseSizeText(text);
    if (!parsed) return { ok: false, reason: '填 16:9 或 1920x1080 这种形式' };
    var wantW = parsed.w || 0;
    var wantH = parsed.h || 0;
    var target = wantW && wantH ? wantW / wantH : parsed.aw / parsed.ah;
    var best = null;
    vs.groups.forEach(function (g) {
      var pair = String(g.value || '').split(':');
      var r = Number(pair[0]) / Number(pair[1]);
      if (!(r > 0)) return;
      var diff = Math.abs(r - target) / target;
      if (!best || diff < best.diff) best = { group: g, diff: diff };
    });
    /* 容差 6%：真实尺寸和名义比例都带取整（3000×1600 是 1.875、16:9 是 1.778，
       差 5.2%；3440×1440 与 21:9 差 2.3%），卡在 2% 会把用户真会填的值全拒掉。
       再宽就不像「同一个形状」了（5:4 与 4:3 差 6.7%，视觉上能看出来，宁可拒绝）。 */
    if (!best || best.diff > 0.06) {
      var names = vs.groups.map(function (g) { return String(g.value); });
      return { ok: false, reason: '上游只认这 ' + names.length + ' 种比例：' + names.join(' / ') };
    }
    var tiers = (best.group.tiers || []).filter(function (t) { return t && t.value; });
    if (!tiers.length) {
      /* 这个比例只声明了画幅、没登记像素档：交给上游按比例算（它会给个约 1MP 的
         默认尺寸），所以这里不带分辨率，只把图幅传过去。 */
      return {
        ok: true, aspect: String(best.group.value), value: '', tier: '',
        pixels: '', mp_label: '', adjusted: true
      };
    }
    var pick = null;
    var wantMp = wantW && wantH ? wantW * wantH / 1e6 : 0;
    if (wantMp) {
      pick = tiers.reduce(function (acc, t) {
        var d = Math.abs((Number(t.mp) || 0) - wantMp);
        return (!acc || d < acc.d) ? { tier: t, d: d } : acc;
      }, null).tier;
    } else {
      pick = sizeRecommendedTier(best.group) || tiers[0];
    }
    /* 比例被归到相近的另一档（16:10 → 16:9）、或者像素差一截（3000×1600 归到 1K），
       dock 都要如实说出来 —— 用户填的是具体数，不能装作没差别。 */
    var hitPair = String(best.group.value || '').split(':');
    var hitRatio = Number(hitPair[0]) / Number(hitPair[1]);
    var ratioShift = hitRatio > 0 && Math.abs(hitRatio - target) / target > 0.01;
    var mpShift = !!wantMp && Math.abs((Number(pick.mp) || 0) - wantMp) / wantMp > 0.08;
    return {
      ok: true,
      aspect: String(best.group.value),
      value: String(pick.value),
      tier: String(pick.tier || ''),
      pixels: String(pick.pixels || pick.value),
      mp_label: String(pick.mp_label || ''),
      adjusted: ratioShift || mpShift
    };
  }

  /* 参数条那张卡改虚拟尺寸的唯一入口。比例与清晰度是同一个值的两个切面：
     换比例要尽量保住当前档（1K → 1K），保不住才退推荐档；换档则留在当前比例里。
     以前参数区换比例走 pickAspect，一律重挑推荐档，在 4K 上调比例会静默掉回 1K。 */
  function setVirtualSize(node, patch) {
    var model = modelForNode(node);
    var vs = virtualSizeOf(model);
    if (!vs) return null;
    var custom = node.customParams || {};
    if (patch && patch.reset) {
      /* 「恢复默认」= 删掉显式值，不是把默认值写进去：写进去之后所有档位都变成
         「用户选过」，面板再也分不出哪些是原始状态，换模型也带不过去。 */
      node.customParams = custom;
      delete custom.resolution;
      delete custom.quality;
      delete custom.n;
      /* ratio 也要一起清：留着 4:3 而分辨率回到默认 1:1，提交就成了「像素 1:1、
         画幅 4:3」的自相矛盾，上游按 ratio 出图、界面却显示 1:1。 */
      delete custom.ratio;
      try {
        if (window.__h3 && window.__h3.scheduleSave) window.__h3.scheduleSave();
      } catch (err) { /* 落盘失败不打断调参 */ }
      return virtualSizeInfo(node, model);
    }
    var cur = String(custom.resolution || vs.decl.default || '');
    var curGroup = sizeGroupOfTier(vs.groups, cur) || vs.groups[0];
    var curTier = '';
    if (curGroup) {
      (curGroup.tiers || []).forEach(function (t) {
        if (String(t.value) === cur) curTier = String(t.tier || '');
      });
    }
    var next = '';
    if (patch && patch.value) {
      next = String(patch.value);
    } else if (patch && (patch.aspect || patch.tier)) {
      var group = curGroup;
      if (patch.aspect) {
        vs.groups.forEach(function (g) {
          if (String(g.value) === String(patch.aspect)) group = g;
        });
      }
      var want = patch.tier ? String(patch.tier) : curTier;
      var pick = null;
      (group.tiers || []).forEach(function (t) {
        if (!pick && want && String(t.tier) === want) pick = t;
      });
      if (!pick) pick = sizeRecommendedTier(group) || (group.tiers || [])[0];
      next = pick ? String(pick.value) : '';
    }
    /* 三格都走 applyParam 这一条通道（类型归一、清空即删、分辨率联动、落盘都在里面）。
       参数条那张卡只是把「比例/清晰度合成的值 + 画质 + 张数」一次提交，不开新路。 */
    var writes = [];
    /* 比例必须单独写一格：resolution 带的是像素/档位，画幅归 ratio 管。
       zzai 实测（2026-12-10）：resolution 声明 send=tier 时上游收到的是 1k/2k，
       像素由它按 ratio 自算；4:3 / 3:4 / 21:9 没有像素行，ratio 是唯一能把画幅
       传过去的字段。只写 resolution 的话，这三个比例会被当成默认画幅出图。 */
    if (patch && patch.aspect) writes.push(['ratio', String(patch.aspect), false]);
    if (next) writes.push(['resolution', next, false]);
    /* 比例声明了但一档像素都没有：把旧分辨率清掉，别拿上一个比例的值冒充这一档 */
    else if (patch && patch.aspect) writes.push(['resolution', '', false]);
    if (patch && patch.quality !== undefined) writes.push(['quality', String(patch.quality), false]);
    if (patch && patch.n !== undefined) writes.push(['n', Number(patch.n), true]);
    writes.forEach(function (row) { applyParam(node, row[0], row[1], row[2]); });
    return virtualSizeInfo(node, model);
  }

  /* 给 dock 用的统一入口：模型菜单只有一个（内置模板 + 已接入模型同一列表），
     dock 的模型 pill 直接开它，不再自己维护一份只列内置几项的下拉。 */
  function modelInfo(node) {
    var cm = customModelOf(node);
    var model = modelForNode(node);
    if (!model) return null;
    var kind = kindOf(node);
    var rows = panelDecls(node, model);
    return {
      id: model.id || '',
      label: model.label || model.id || '',
      kind: model.kind || '',
      bound: !!cm,
      params: rows.length,
      /* 参数条按这个过滤：没落的键不摆控件，摆了就是假旋钮 */
      writes: (model.writes || []).slice(),
      /* 参数条摆哪几颗：图片「比例 / 清晰度 / 数量」、视频「比例 / 清晰度 / 时长」，
         但不是每颗都摆 —— 模板把画幅/时长焊死时就该空着（dock 只读这个，不再自己判） */
      pills: pillVisible(model, kind),
      /* 虚拟尺寸（外部 API 的 resolution + quality + n）：非空时参数条自己摆
         比例/清晰度/画质/张数，参数区不再重复这三项 */
      size: virtualSizeInfo(node, model),
      extraNames: rows.map(function (row) { return row.name; }),
      loaded: true
    };
  }

  /* 按 id 或 workflow 查目录条目：dock 只有 workflow 字符串，菜单里只有 id。 */
  function specOf(key) {
    var s = String(key || '');
    if (!s) return null;
    var byId = modelOf(s);
    if (byId) return byId;
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i] && String(state.models[i].workflow || '') === s) return state.models[i];
    }
    return null;
  }

  /* 节点提示词：视频节点存在当前段（h3-canvas.js 的口径），其余就是正文。
     dock 有自己的 promptSig，这里独立一份是因为菜单层也拿不到那个闭包，
     两边都只是「读一下正文」，不涉及写入。 */
  function nodePrompt(node) {
    if (!node) return '';
    if (node.type === 'minimax') {
      var segs = Array.isArray(node.segments) ? node.segments : [];
      var seg = segs.length
        ? (segs.filter(function (s) { return s && s.id === node.selectedSegmentId; })[0] || segs[0])
        : null;
      return String((seg && seg.prompt) || node.prompt || '');
    }
    return String(node.prompt || node.text || '');
  }

  /* 本次预估要发的三件：型号 / 提示词 / 参数。
     参数取「模型声明的默认值 + 用户显式选过的」，与提交链路同源（customParams
     是唯一写入口，见 setDeclared / setVirtualSize）；refs 不带——它是提交时才
     解析的素材，需要参考图才报数的型号会由上游回「参数被拒」，如实显示。 */
  function quoteOf(node) {
    if (!customModelOf(node)) return null;
    var model = modelForNode(node);
    if (!model) return null;
    var custom = (node && node.customParams) || {};
    var params = {};
    Object.keys(model.params || {}).forEach(function (name) {
      if (name === 'prompt' || name === 'seed') return;
      var d = model.params[name] || {};
      if (custom[name] !== undefined) params[name] = custom[name];
      else if (d.default !== undefined) params[name] = d.default;
    });
    /* 尺寸走提交那一份收口：虚拟尺寸模型的画幅是 `resolution` 一个值，
       不能一边带着声明默认的 aspect_ratio —— 否则「按 1:1 报价、按 9:16 出图」。 */
    params = finalSizeParams(model, params, custom);
    return { model_id: model.id, prompt: nodePrompt(node), params: params };
  }

  window.__cmm = {
    open: function (anchor) { openMenu(anchor); },
    /* 换模型只有这一个写入口。渠道弹层选了某家厂商的某个模型时也从这儿走，
       免得两处各写一套 customModel / workflow / params 的连带规则。 */
    pick: pickModel,
    /* 系列卡的判定（同名前缀收口）：应用页/测试要能验证「五条 Qwen 玩法是一张卡」 */
    seriesOf: seriesOf,
    /* 输入适配判定：测试直接喂目录条目，验证「没连素材时只推能空手跑的模型」 */
    fitScore: fitScore,
    /* 产物兼容判定：测试直接喂模型/节点类型，验证视频与图片互不串台 */
    fits: fitsKind,
    needsRef: needsRefOf,
    accepts: acceptsOf,
    /* 单测用：喂假的 node/目录，直接看没连素材时菜单真渲染出什么分组 */
    paint: paintMenuBody,
    info: modelInfo,
    /* 声明式参数（没有工作流落点的模型，例如跑在本机浏览器里的豆包）：
       dock 只读这一份视图，写只走 setDecl —— 与 customParams 的唯一写入口一致。 */
    decl: function (node) {
      var model = modelForNode(node);
      return model ? declaredValues(node, model, kindOf(node)) : null;
    },
    /* 底栏发现「有 customModel 但目录里查不到」时补拉一次：声明式模型的
       参数条全靠目录条目，查不到就整排消失（见 dock paintParams）。 */
    reload: function () { return loadModels(true); },
    setDecl: setDeclared,
    /* 参数条上「比例 / 清晰度 / 画质 / 张数」那张卡：读当前值、按一次写一格。
       写入口只有这一个 —— dock 不直接碰 customParams，免得两处拼值拼出两种格式。 */
    size: function (node) {
      var model = modelForNode(node);
      return model ? virtualSizeInfo(node, model) : null;
    },
    setSize: setVirtualSize,
    /* 参数卡「自定义…」用：把用户填的 16:9 / 1920x1080 落到声明里最近的比例与档位。
       上游对比例和像素都是白名单，所以这里只做归位 + 说清差异，不假装能随便填。 */
    matchSize: matchVirtualSize,
    spec: specOf,
    /* 目录**只读**出口：画布渠道弹层的本地模板卡片按 kind / provider 筛这一份，
       不另拉一个接口、也不在 dock 里再存一份模型清单（两份清单必然漂）。 */
    catalog: function () { return state.models || []; },
    /* 来源文案（内置 / 已接入 / 插件应用 / 云端 …）：卡片上的「这是谁给的」
       只认这一份映射，dock 不另写一张表 —— 两边各写一份就会一边叫「内置」
       一边叫「系统内置」，同一个条目在应用库和画布上看着像两回事。 */
    srcText: sourceText,
    /* 节点此刻跑的模型能不能挂自定义 LoRA（画布浮层落点用）：只有本地 ComfyUI
       工作流 / H3 才有本地权重，豆包与厂商连接没有。与参数区 loraOn 同一份判定。 */
    loraAllowed: loraAllowed,
    /* 模板真正能写的画布值名（没有落点的不出现） */
    writes: function (key) {
      var row = specOf(key);
      return row ? (row.writes || []).slice() : null;
    },
    /* 参数条「参数 (N)」要的几个字段名 */
    extras: function (node) {
      var model = modelForNode(node);
      return model ? extrasOf(model, kindOf(node)).map(function (row) { return row.name; }) : [];
    },
    /* 参数条 / 参数卡上的「本次预估」：只给要发的三件，报价在后端做
       （厂商声明了报价接口就问一次，免费；没有就回「完成后结算」）。 */
    quote: quoteOf,
    openParams: openParamsPanel,
    /* 参数区的唯一生成点（画布底栏合并卡用同一份）：HTML 与绑定分开导出，
       免得 dock 抄一套自己的参数控件。 */
    paramsHtml: paramsHtmlFor,
    bindParamsBox: bindParamsBox,
    /* 排查「素材没送到」用：喂旧格式 params，看会往外发什么 refs */
    collectRefs: collectRefsPayload,
    /* 换模型时哪些参数会被带过去：排障 / 单测直接调，不用读代码猜 */
    pickParams: carryParams,
    lastRewrite: function () { return state.lastRewrite || null; }
  };

  /* --------------------- 应用页「去画布使用」落点引导 ---------------------
     /h3/<id>?model=<model_id>：画布上没有同类生成节点就新建一台并绑上模型；
     有就选中最近的一台、把面板带出来。模型目录走本文件已有的缓存（boot 时
     预拉过），不再发第二个请求——上游 boot 尾部同步调用，不怕页面收尾。 */
  function landGuidance(modelId) {
    var h3 = window.__h3;
    var trace = window.__landTrace = window.__landTrace || [];
    trace.push('guidance:' + modelId + ' h3=' + !!h3 + ' nodes=' + (h3 && h3.state ? h3.state.nodes.length : -1));
    if (!h3 || !h3.state) return;
    /* 本文件是独立 IIFE，toast 在画布那边（__h3.toast）；直接裸调会抛
       「toast is not a function」，整段引导被 promise 的 catch 判成失败再跑一遍 */
    function toast(msg, isErr) {
      try { if (h3.toast) h3.toast(msg, isErr); } catch (err) { }
    }
    function bindAndOpen(node, model) {
      node.customModel = { id: model.id, label: model.label || model.id,
        kind: String(model.output_kind || model.mode || 'image') };
      node.customParams = {};
      // add*NodeAt 内部已经 render 过一次（那时还没绑定），这里补一次让徽标即时可见
      try { h3.render(); } catch (err) { }
      try { h3.scheduleSave(); } catch (err) { }
      try {
        if (window.__nd && window.__nd.openFullPanel) window.__nd.openFullPanel(node);
        else if (h3.focusNode) { h3.focusNode(node.id); }
      } catch (err) { }
      toast('已新建节点并绑定「' + ((window.TingyinUI2 && window.TingyinUI2.displayName)
        ? window.TingyinUI2.displayName(model) : (model.label || model.id)) + '」，写提示词就能生成');
    }
    function apply(models) {
      var s = h3.state;
      var model = null;
      (models || []).forEach(function (m) { if (m && m.id === modelId) model = m; });
      trace.push('apply: models=' + ((models || []).length) + ' found=' + !!model);
      if (!model) { toast('画布里没找到模型 ' + modelId, true); return; }
      var kind = String(model.output_kind || model.mode || 'image');
      function sameKind(n) {
        if (kind === 'video') return n.type === 'minimax';
        if (kind === 'audio') return n.type === 'voice';
        return n.type === 'image' && h3.nodeKindOf(n) === 'gen' && !h3.isAssetNode(n);
      }
      var picks = (s.nodes || []).filter(sameKind);
      if (picks.length) {
        var pick = picks[picks.length - 1];
        s.selId = pick.id;
        try {
          if (h3.focusNode) h3.focusNode(pick.id);
          if (window.__nd && window.__nd.openFullPanel) window.__nd.openFullPanel(pick);
        } catch (err) { }
        toast('画布上已有同类节点，已帮你选中：在「模型」胶囊里选「' +
          (model.label || model.id) + '」即可使用');
        return;
      }
      var c = (h3.boardCenter && h3.boardCenter()) || { x: 200, y: 160 };
      var node = null;
      if (kind === 'video' && h3.addVideoNodeAt) node = h3.addVideoNodeAt(c.x, c.y);
      else if (kind === 'audio' && h3.addVoiceNodeAt) node = h3.addVoiceNodeAt(c.x, c.y);
      else if (h3.addImageGenNodeAt) node = h3.addImageGenNodeAt(c.x, c.y,
        (h3.defaultImageModel && (h3.defaultImageModel() || {}).key) || '');
      if (!node) { toast('这台模型暂不支持画布落点，请在节点面板的「模型」胶囊里手动选择', true); return; }
      bindAndOpen(node, model);
    }
    loadModels().then(apply).catch(function (err) {
      trace.push('loadModels-failed:' + (err && err.message || err));
      /* 缓存拉不到再直取一次；再失败就明说，别静默 */
      fetch('/api/gen/models?canvas=1', { headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json(); })
        .then(function (d) { apply(d && d.models); })
        .catch(function () { toast('模型信息读取失败，请从应用页重试', true); });
    });
  }
  window.__cmmLand = landGuidance;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
