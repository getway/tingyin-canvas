/* 长视频工作台双视图 · 接线与契约探针（纯静态 + 纯函数，不需要浏览器/服务）
   运行：node tests/probe_longform_workbench.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = path.resolve(__dirname, '..');
const DIR = fs.readFileSync(path.join(R, 'static/js/canvas-longform-director.js'), 'utf8');
const LF = fs.readFileSync(path.join(R, 'static/js/canvas-longform.js'), 'utf8');
const CSS = fs.readFileSync(path.join(R, 'static/css/canvas-longform-director.css'), 'utf8');
const PY_SCOPE = fs.readFileSync(path.join(R, 'app/longform_scope.py'), 'utf8');
const FIT = fs.readFileSync(path.join(R, 'static/js/canvas-media-fit.js'), 'utf8');
const DOCK = fs.readFileSync(path.join(R, 'static/js/canvas-node-dock.js'), 'utf8');

/* 1. 画布端：稳定段 ID / 子节点展开收起 / 按范围执行接线 */
for (const tok of [
  'function ensureSegIds', 'function syncChildren', 'lf.setExpanded', 'lfChild',
  'lf-proxy-row', 'lfd-child-hidden', 'applyChildVisibility', '/api/longform/jobs/',
  '/run', 'segment_ids', 'include_dependencies', 'merge_when_ready', 'request_id',
  'draftSegments', 'ref_mode', 'runSegmentById', 'isChild', 'isParent',
  'function projectChild', 'projectAllChildren', 'lfSegPrompt', 'lf-child-ov',
  'lf-child-prompt', 'CHILD_W', 'needRender'
]) {
  assert.ok((LF + DIR).indexOf(tok) >= 0, '工作台缺接线：' + tok);
}

/* 2. 导演台：三栏 + 时间线 + 分区渲染（不重建输入框/视频） */
for (const tok of [
  'data-lfd-region="top"', 'data-lfd-region="left"', 'data-lfd-region="stage"',
  'data-lfd-region="right"', 'data-lfd-region="bottom"',
  'data-lfd="run-selected"', 'data-lfd="confirm-scope"', 'data-lfd="confirm-deps"',
  'data-lfd="cancel-scope"', 'data-lfd="retry-failed"', 'data-lfd="play-seg"',
  'data-lfd="play-all"', 'data-lfd="prev-seg"', 'data-lfd="next-seg"', 'data-lfd="fullscreen"',
  'data-lfd="filter"', 'data-lfd="clear-checks"', 'data-lfd="noref-refs"', 'data-lfd="open-director"',
  'data-lfd-check', 'data-lfd-search', 'data-lfd-row', 'data-lfd-pick-node',
  'scopeOf', 'execScope', 'confirmDepsNow', 'missingDependencies', 'runSegmentById',
  '/api/longform/assets/upload', 'reused', 'lfd-wb-left', 'lfd-wb-center', 'lfd-wb-right',
  'lfd-common-box', 'lfd-notice', 'lfViewBar', 'resetSessionIfCanvasChanged',
  "addEventListener('timeupdate'", 'nextPlay', 'playCurrent'
]) {
  assert.ok(DIR.indexOf(tok) >= 0, '导演台缺接线：' + tok);
}

/* 3. 状态文本/参考模式/取消范围语义 */
for (const lb of ['待生成', '排队', '生成中', '已完成', '失败', '已取消', '需复核', '引用缺失', '草稿待同步']) {
  assert.ok(DIR.indexOf("'" + lb + "'") >= 0, '缺状态文本：' + lb);
}
assert.ok(DIR.indexOf("refMode = 'none'") >= 0 && DIR.indexOf("refMode = 'inherit'") >= 0 &&
  DIR.indexOf("refMode = 'custom'") >= 0, '参考模式三态必须显式落字段');

/* 4. 勾选只收范围、不开跑：run-selected 走 askScope（确认条）而非直接提交 */
const rsBody = DIR.slice(DIR.indexOf('function doRunSelected'), DIR.indexOf('function doRerun('));
assert.ok(rsBody.indexOf('askScope') >= 0 && rsBody.indexOf('execScope') < 0,
  '勾选后必须先列范围确认，不能一点就开跑');
const cfBody = DIR.slice(DIR.indexOf('function confirmScopeNow'), DIR.indexOf('function confirmDepsNow'));
assert.ok(cfBody.indexOf('execScope') >= 0, '确认条才真正提交');

/* 4.1 生成前清单 / 范围确认 / 合并确认 / AI 重新分镜：统一居中弹窗 #lfdModal（2026-12-25）
   · 不再内联在顶栏下挤压工作台；画布点生成时导演台没开也要弹得出来（.lfd-only-modal）
   · 低频按钮（清单/AI 配词/AI 重新分镜/全部重烧）收进顶栏「更多」菜单，精简操作 */
for (const tok of ['function renderModal', "id = 'lfdModal'", 'lfd-only-modal', 'function noticeModalCards',
  'data-lfd="top-more"', 'lfd-more-menu', 'function closeModalCard']) {
  assert.ok(DIR.indexOf(tok) >= 0, '弹窗/更多菜单缺接线：' + tok);
}
assert.ok(DIR.indexOf("'</div>' + preflightHtml(n) + notice") < 0,
  '清单/确认条不许再内联挂在顶栏返回里');

/* 5. 收起/展开不能走「删除节点」或直接改 expanded 绕过子节点管理 */
assert.ok(DIR.indexOf("lf().setExpanded(n, !n.expanded)") >= 0 &&
  DIR.indexOf("lf().setExpanded(n, false)") >= 0, 'toggle/collapse 必须走 setExpanded');
assert.ok(!/st\.nodes\.splice|nodes\.filter\([^)]*lfChild/.test(LF), '收起不得删除子节点');

/* 6. 分区签名不含段词（打字不重建编辑器/不重载预览） */
for (const fn of ['function topSig', 'function leftSig', 'function rightSig', 'function bottomSig']) {
  const a = DIR.indexOf(fn);
  assert.ok(a > 0, '缺签名函数：' + fn);
  const b = DIR.indexOf('\n  function ', a + 10);
  const body = DIR.slice(a, b);
  assert.ok(body.indexOf('s.prompt') < 0 && body.indexOf('seg.prompt') < 0,
    fn + ' 混入段词会在打字时重建输入框');
}
assert.ok(DIR.indexOf("setRegion(el, 'stage', stageHtml(n, active), stageSig(n))") >= 0 &&
  DIR.indexOf("if (r.dataset.sig === sig && !d._force) return false") >= 0,
  '分区签名没变就不重建（保留 textarea 焦点与 video 播放）');

/* 7. 后端范围执行契约仍在源里 */
for (const tok of ['MODES = ("selected", "pending", "all")', 'missing_dependencies',
  'include_dependencies', 'merge_when_ready', 'def resolve(']) {
  assert.ok(PY_SCOPE.indexOf(tok) >= 0, 'longform_scope 缺：' + tok);
}

/* 8. 当前导演台三栏变量 + 1050/760 双抽屉；隐藏子卡不得留下端口。 */
for (const tok of ['.lfd-wb-main', '--lfd-l:255px', '--lfd-r:326px',
  '.lfd-wb-center{flex:1', '.h3-node.lfd-child-hidden,.h3-node.lfd-child-hidden .h3-port{display:none',
  '.lf-viewbar{position:fixed', '@media (max-width:1050px)', '@media (max-width:760px)',
  '.lfd-wb.show-left .lfd-wb-left{transform:none}', '.lfd-wb.show-right .lfd-wb-right{transform:none}',
  '.lf-child-ov', '.lf-child-prompt']) {
  assert.ok(CSS.indexOf(tok) >= 0, 'CSS 缺：' + tok);
}

/* 9. 画布节点卡（2026-12-20 用户口径）：
   · 父长视频卡/子视频卡都在媒体下方有独立底部条：提示词单行预览 + 独立查看浮层（不贴视频面）
   · 每张卡都能单独生成（父 ▶ 生成 / 子段 ▶ 生成 / ↻ 重烧）
   · 「衔接上一个」的子→子连线标 lfAnchor，橙色虚线 */
for (const tok of ['lf-parent-foot', 'lf-pv', 'lfPromptPop', 'lf-child-ov', 'lf-child-prompt',
  'data-lf="pv-toggle"', 'data-lf="seg-gen"', 'data-lf="seg-edit"', 'syncAnchorConn',
  'isAnchorConn', 'decorateAnchorWires', 'lf-anchor-wire', 'CHILD_FOOT_H', 'PARENT_FOOT_H']) {
  assert.ok(LF.indexOf(tok) >= 0, '画布节点卡缺：' + tok);
}
for (const tok of ['.lf-foot', '.lf-parent-node .h3-media', '.lf-child-node .h3-media',
  '.lf-pv', '.lf-pp-card', '.h3-wire.lf-anchor-wire', 'stroke-dasharray', '.lf-viewbar[hidden]']) {
  assert.ok(CSS.indexOf(tok) >= 0, 'CSS 缺：' + tok);
}
/* 旧 780×632 展开大卡样式必须撤掉 */
assert.ok(!/\.h3-node\.lfd-expanded\{width:780px/.test(CSS), '父长视频卡不许再强制拉伸 780 宽');
/* 底部画布↔导演台切换条默认 hidden、只在选中长视频父节点时显示 */
assert.ok(DIR.indexOf('bar.hidden = true') >= 0 && DIR.indexOf('s.selId ? nodeById(s.selId)') >= 0,
  '切换条默认隐藏、只在选中长视频时显示');
/* syncCards 不再往卡里贴 192 高分镜条 / 旧刻度条 */
assert.ok(DIR.indexOf(':scope .h3-card > .lfd-strip') >= 0 &&
  DIR.indexOf("el.classList.remove('lfd-expanded')") >= 0, '画布卡不再贴旧分镜条');

/* 10. 长视频卡底部操作条高度计入 media-fit 尺寸规范：扫描不能把 cardH 压回媒体高
   （2026-12-20 拖动节点时复现：cardH 被写回 187、--lf-mh 只剩 91px，媒体区挤成一条缝） */
assert.ok(LF.indexOf('lf.footH = footH') >= 0, '长视频层必须导出 footH');
assert.ok(FIT.indexOf('function footH(n)') >= 0 && FIT.indexOf('lf.footH') >= 0,
  'media-fit 必须读取长视频脚注高');
assert.ok(FIT.indexOf('box.h + footH(n)') >= 0, 'inSpec 比较必须含脚注高');
assert.ok(FIT.indexOf('n.cardH = box.h + fh') >= 0, 'scan 写回 cardH 必须加回脚注高');
assert.ok(FIT.indexOf('__longform.decorate') >= 0, '写回 cardH 后要让长视频层重算 --lf-mh');

/* 11. 子视频节点 = 真正的视频节点（type=minimax）+ 生成过程预览 + 单独改提示词
   （2026-12-20 用户：「这个长视频的子视频还是要用视频节点，生成过程要有预览以及也可以单独修改提示词等」） */
for (const tok of [
  "type: 'minimax'", 'minimaxEngine', 'function ensureChildShape', 'function childSegOf',
  'segEffectivePrompt', '_lfProjPrompt', '_promptTouched', 'childSegOf(c)',
  'cs.result', 'cs.results', 'selectedSegmentId', 'outUrlOf',
  'lf.runChild', 'panelChildNode', 'syncChildPromptFromInput', 'lf:draft',
  'paintChildLive', 'cgp.watch', 'cgp.paint', 'liveWatch', 'wrapRunCurrent',
  'function ensureFootBox', 'footH'
]) {
  assert.ok(LF.indexOf(tok) >= 0, '子视频节点缺接线：' + tok);
}
/* 子卡装饰必须先于 !isLongform(n) 返回：minimax 子节点不是 longform */
const decBody = LF.slice(LF.indexOf('function decorateCard()'), LF.indexOf('function decorateProxyRows'));
assert.ok(decBody.indexOf('if (isChild(n)) { decorateChildCard(n); return; }') >= 0 &&
  decBody.indexOf('if (isChild(n)) { decorateChildCard(n); return; }') <
  decBody.indexOf('if (!isLongform(n)) return;'),
  'decorateCard 必须先认 lfChild 子节点再判 longform');
/* 子节点运行态预览：live 保留在段账目里、job 视图只读补 */
assert.ok(LF.indexOf('live: (s && s.live') >= 0, 'mergeSegmentRuntime 必须保留 live');
const fpBody = LF.slice(LF.indexOf('var fp = function (n)'), LF.indexOf('var before = fp(cur)'));
assert.ok(fpBody.indexOf('!!s.live') >= 0, '轮询指纹必须含 live（段起跑/结束触发重绘）');
assert.ok(LF.indexOf('paintChildLive(cur)') >= 0, '轮询每拍都要刷子节点预览层');
/* 预览层只盖媒体区，不挡子卡底部提示词条/重烧按钮 */
assert.ok(CSS.indexOf('.h3-node.lf-child-node .cgp-layer{bottom:72px}') >= 0,
  '子节点 .cgp-layer 必须让出 72px 底部条');
/* 面板 #runBtn / Ctrl+Enter 改道单段编排（不能落到基线 runVideo） */
assert.ok(LF.indexOf("closest('#runBtn')") >= 0 && LF.indexOf("closest('#promptBox')") >= 0 &&
  LF.indexOf('stopImmediatePropagation') >= 0, '子节点生成按钮必须在捕获阶段改道');
/* 导演台改段词要通知画布同步，单段入口缺依赖自动带上（不再弹只有导演台里才看得到的确认条） */
assert.ok(DIR.indexOf('draftChanged(') >= 0 && DIR.indexOf("addEventListener('lf:draft'") < 0,
  '导演台改词要广播 lf:draft');
const rsb = DIR.slice(DIR.indexOf('d.runSegmentById = function'), DIR.indexOf('/* ---- 预览播放'));
assert.ok(rsb.indexOf('include_dependencies: true') >= 0, '子节点单段生成自动带上必需的前置依赖段');

/* 12. 子节点参考信息显示（2026-12-21 用户：「长视频子节点也要有参考信息显示」）：
   参考素材挂在父段上（seg.images / 父上游共享图 + 参考音），dock 的参考条/引用条/
   提示词 chip 都按段实际生效的参考解析；参考条只读（不拖排序、不给 +），
   非子节点仍走原来的连线口径。 */
for (const tok of [
  'function childRefBuckets', 'lf.childRefsOf', 'lf.childRefBuckets', 'childRefBuckets(c)',
  'NODE_REF_PREFIX', 'function resolveRefUrl', 'REF_SLOT_LIMIT',
  'wrapPromptRefUrls', 'x._lfRefUrlsWrapped', 'promptImageThumbs',
  "seg._custom === true || refMode === 'custom'", "refMode === 'none'",
  'rec.audio_mode', 'drive ? 1 : 3'
]) {
  assert.ok(LF.indexOf(tok) >= 0, '子节点参考信息缺接线（canvas-longform）：' + tok);
}
for (const tok of [
  'window.__longform.childRefsOf(nodeId)', '分镜段的参考顺序在导演台里改',
  'draggable="${lfChild ? \'false\' : \'true\'}"', "lfChild ? '' : '<button class=\"nd-ref-add\""
]) {
  assert.ok(DOCK.indexOf(tok) >= 0, 'dock 子节点参考条缺接线：' + tok);
}
/* wrapPromptRefUrls 必须在 boot 与 decorateCard 里安装（dock 在画布启动后才读 __h3） */
assert.ok(LF.indexOf('wrapPromptRefUrls(); reattach();') >= 0, 'boot 里要装 promptRefUrls 包装');
assert.ok(LF.indexOf('wrapPromptRefUrls();\n    var st = stateOf();') >= 0, 'decorateCard 里也要幂等补装');
/* childRefsOf：非子节点必须返回 null，dock 才能退回连线口径 */
const crf = LF.slice(LF.indexOf('lf.childRefsOf = function'), LF.indexOf('lf.childRefBuckets = function'));
assert.ok(crf.indexOf('if (!isChild(c)) return null;') >= 0, 'childRefsOf 非子节点返回 null');
assert.ok(crf.indexOf("'P'") >= 0 && crf.indexOf("'V'") >= 0 && crf.indexOf("'A'") >= 0,
  'childRefsOf 分组编号 P/V/A');
/* 解析不到的 node: 引用要留空占位（保 P 编号不错位），不能直接丢 */
assert.ok(LF.indexOf("if (!it || !it.url) return;") >= 0, '空 url 占位不出参考条');
assert.ok(LF.indexOf("function refItemOf(raw)") >= 0 && LF.indexOf("raw.url || raw.path || ''") >= 0,
  '节点引用按当前最终版解析');

/* 13. 导演台分镜首帧清晰度 + 提示词框（2026-12-21 用户：首帧太糊、提示词格式乱、框做大） */
assert.ok(CSS.indexOf('.lfd-main{display:flex;flex-direction:column') >= 0 &&
  CSS.indexOf('.lfd-main{display:grid') < 0, '右栏提示词区单列（不再被空预览列挤成竖排）');
assert.ok(CSS.indexOf('.lfd-wb-right .lfd-token-wrap{height:clamp(') >= 0 &&
  CSS.indexOf('font-size:12.5px;line-height:1.55') >= 0, '提示词框加高、字号放大');
assert.ok(DIR.indexOf("thumb(outUrl(seg.videoFile), 640)") >= 0 &&
  DIR.indexOf("thumb(vf, 240)") >= 0 &&
  DIR.indexOf("thumb(vf, 1280)") >= 0 &&
  DIR.indexOf("thumb(vu, 360)") < 0 && DIR.indexOf("thumb(vf, 96)") < 0,
  '分镜首帧：时间轴 640 / 列表 240 / 主舞台 poster 1280');
/* 14. 生成中实时预览：画布子卡 + 导演台（2026-12-21 用户：生成中没预览，导演台也要） */
for (const tok of [
  'var RUN_LIVE = [\'queued\', \'submitting\', \'running\']',
  "xhr.open('GET', '/api/gen/tasks/' + encodeURIComponent(tid)",
  'lf.taskLiveOf = taskLiveOf', 'lf.liveTick = liveTick', 'lf.ensureLiveTick =',
  "document.dispatchEvent(new CustomEvent('lf:live'))",
  'var live = (tid && taskLive[tid]) ||', 'cgp.paint(c.id, live)'
]) {
  assert.ok(LF.indexOf(tok) >= 0, '画布子卡实时预览缺接线：' + tok);
}
for (const tok of [
  'function liveOfSeg', 'function livePctOf', 'function liveTextOf', 'function paintLiveHost',
  'function paintDirectorLive', "document.addEventListener('lf:live'",
  'l.taskLiveOf(tid)', 'lf().ensureLiveTick', 'paintDirectorLive();',
  "el.querySelector('[data-lfd-stage=\"' + i + '\"] .lfd-preview')",
  "el.querySelector('.lfd-clip[data-lfd-clip=\"' + i + '\"]')",
  "el.querySelector('.lfd-li[data-lfd-row=\"' + i + '\"] .lfd-li-thumb')",
  "pv.kind) || '') === 'video' ? 'video' : 'image'", 'muted loop autoplay playsinline'
]) {
  assert.ok(DIR.indexOf(tok) >= 0, '导演台实时预览缺接线：' + tok);
}
for (const tok of ['.lfd-lv{position:absolute', '.lfd-lv-bar', '.lfd-lv.lv-clip', '.lfd-lv.lv-thumb']) {
  assert.ok(CSS.indexOf(tok) >= 0, '导演台实时预览缺样式：' + tok);
}
/* 子视频节点的模型名按实际工作流显示（2026-12-22：所有段都错显默认模板「无损融合」）：
   job 段带 workflow → mergeSegmentRuntime 保留 → projectChild 投影到子节点 n.workflow；
   没跑过的段按配方 first_workflow / continuation_workflows 推；隐藏模板（WF-16 口播接续）
   走 include_hidden 短名映射，dock 不再退回裸文件名 */
for (const tok of [
  'workflow: (s && s.workflow) || (base && base.workflow)',
  'rec0.first_workflow', 'rec0.continuation_workflows',
  "String(c.workflow || '') !== wf",
  'lf.wfLabelOf = wfLabelOf', "/api/gen/models?include_hidden=1"
]) {
  assert.ok(LF.indexOf(tok) >= 0, '子节点实际工作流投影缺接线：' + tok);
}
assert.ok(DOCK.indexOf('window.__longform.wfLabelOf') >= 0,
  'dock 取子节点模型名时对隐藏模板要走 longform 的 wfLabelOf 短名映射（否则显示 WF-16-… 裸文件名）');

/* 15. 子节点当前成片（results[0]）的版本说明齐全：提示词 / 时长 / 时间 / 种子
   （2026-12-22 截图：从子节点单独提交的最新版在生成历史里提示词、时长、时间全是 —；
   childResultItem 以前只塞了 url/kind/name，而旧的 history 条目有 prompt，当前版反而没有） */
for (const tok of [
  'function tsOfOutUrl', 'function childResultItem(seg, parent)',
  'parent ? segEffectivePrompt(parent, seg) :', 'createdAt: tsOfOutUrl(url)',
  'duration: dur', 'prompt: String(prompt || \'\')',
  'childResultItem(seg, p)', 'function resultSig',
  'if (resultSig(list[i]) !== resultSig(want[i])) return false;',
  'prevCur && String(prevCur.prompt || \'\')'
]) {
  assert.ok(LF.indexOf(tok) >= 0, '子节点当前版提示词/参数投影缺接线：' + tok);
}

/* 16. 创建长视频弹窗 AI 提示词辅助 + 显式 LLM 选择 + 导演台 LLM 同步
   （创建弹窗直接带 扩写/H3 适配/翻译/润色/撤销，LLM 下拉配置即显；导演台打开即拉取模型并在 AI 栏直选） */
const UX = fs.readFileSync(path.join(R, 'static/js/canvas-longform-ux.js'), 'utf8');
for (const tok of [
  'id="lfCreateAiBar"', 'data-lf-prompt-ai="expand"', 'data-lf-prompt-ai="adapt"',
  'data-lf-prompt-ai="translate"', 'data-lf-prompt-ai="polish"', 'data-lf-prompt-ai="undo"',
  'function runCreatePromptAi', 'function createDialogRefs',
  'modelRow.hidden = !list.length;'
]) {
  assert.ok(LF.indexOf(tok) >= 0, '创建弹窗 AI 提示词辅助与 LLM 选择缺接线：' + tok);
}
assert.ok(UX.indexOf('provider: opts.provider, model: opts.model') >= 0,
  'runAiPrompt 必须透传显式选择的 provider/model 给 aiRewrite');
for (const tok of [
  'function aiBarModelSelectHtml', 'class="lfd-ai-model-sel" data-lfd-ai-model="1"',
  'ensureAiModels().then(function () { if (d.openNode) forceRender(); })',
  'provider: aiPick.provider || \'\'', 'model: aiPick.model || \'\''
]) {
  assert.ok(DIR.indexOf(tok) >= 0, '导演台 AI 工具栏 LLM 选择缺接线：' + tok);
}

/* 17. 长视频父卡实时状态舞台 + 子卡预览层不压底部状态条
   （父卡运行中不再显示静态「待生成视频」；子卡 .cgp-layer 挂进 .h3-media 彻底避开底栏与元信息行） */
const CGP = fs.readFileSync(path.join(R, 'static/js/canvas-gen-preview.js'), 'utf8');
for (const tok of [
  'function parentStageInfo', 'lf.parentStageInfo = parentStageInfo',
  'function parentStageHtml', 'function decorateParentStage',
  'data-lfd="cancel"', 'lf-parent-stage'
]) {
  assert.ok(LF.indexOf(tok) >= 0, '父长视频卡实时状态舞台缺接线：' + tok);
}
assert.ok(CGP.indexOf("host.classList.contains('lf-child-node')") >= 0 &&
  CGP.indexOf("host.querySelector('.h3-media')") >= 0,
  'canvas-gen-preview 必须将长视频子节点预览层挂进 .h3-media 内');
for (const tok of [
  '.h3-node.lf-child-node .h3-media > .cgp-layer{top:0;left:0;right:0;bottom:0;border-radius:0}',
  '.h3-node.lf-child-node:has(> .h3-node-meta) .cgp-layer{bottom:93px}',
  '.lf-parent-stage{', '.lf-st-ring{', '.lf-st-segs{', '.lf-create-ai-bar{'
]) {
  assert.ok(CSS.indexOf(tok) >= 0, '长视频节点状态/AI 辅助样式缺失：' + tok);
}

/* 18. 多参生视频专项修复回归：
   - 默认模板按实际参考图数量裁剪 <Picture 2>/<Picture 3>（1 图不硬写服装/场景空槽）
   - 空幽灵段（lfMissing 且无产物无下游连线）自动清理 + 左侧栏过滤 lfMissing
   - sharedAudios: [] 未显式清空时回落上游连线；创建时不为未传桶写空数组
   - 长视频子段清除被误写的云端 customModel / browser vendor，模型菜单拦截云端改绑 */
const SIDE = fs.readFileSync(path.join(R, 'static/js/canvas-side-search.js'), 'utf8');
const CMM = fs.readFileSync(path.join(R, 'static/js/canvas-model-menu.js'), 'utf8');
const CVM = fs.readFileSync(path.join(R, 'static/js/canvas-video-models.js'), 'utf8');
const RS = fs.readFileSync(path.join(R, 'app/resource_spec.py'), 'utf8');

for (const tok of [
  'function adaptTemplatePrompt', 'lf.adaptTemplatePrompt = adaptTemplatePrompt',
  'if (c.customModel) { delete c.customModel; delete c.customParams; changed = true; }',
  'var pruneIds = Object.create(null);',
  "if (list0.length || n['_empty_' + field]) return list0;",
  'if (shAuds.length) n.sharedAudios = shAuds.slice(0, 3);',
  '总时长 ≤15s 建议设为 1 段直出'
]) {
  assert.ok(LF.indexOf(tok) >= 0, '多参生视频修复缺接线（canvas-longform）：' + tok);
}
assert.ok(SIDE.indexOf('function isHiddenOrphan') >= 0 && SIDE.indexOf('if (n.lfMissing) return true;') >= 0,
  '左侧栏搜索/列表必须过滤 lfMissing 幽灵子节点');
assert.ok(CMM.indexOf('if (node.lfChild && id && model && !isLocalTool(model))') >= 0,
  'canvas-model-menu 必须禁止把云端/浏览器模型写到长视频子节点');
assert.ok(CVM.indexOf('else if (n.lfChild)') >= 0,
  'canvas-video-models 必须禁止把云端/浏览器模型写到长视频子节点');
assert.ok(RS.indexOf('if str(node.get("type") or "").strip() == "longform":') >= 0,
  'resource_spec.tool_status 不应对 longform 父节点误报未绑定视频工作流');
assert.ok(CSS.indexOf('.lfd-ai-model-sel{height:22px;line-height:18px;box-sizing:border-box') >= 0,
  '专业版导演台 .lfd-ai-model-sel 必须限制行高与盒模型防止溢出压住按钮');

/* 真函数行为验证：adaptTemplatePrompt 对 0/1/2/3 张参考图的裁剪 */
const fnStart = LF.indexOf('function adaptTemplatePrompt(');
const fnEnd = LF.indexOf('function templatesFor(', fnStart);
const adaptFn = new Function(LF.slice(fnStart, fnEnd) + '\nreturn adaptTemplatePrompt;')();
const tplSample = '按参考图生成连贯电影感画面：第1张（<Picture 1>）定主体角色，第2张（<Picture 2>）定场景环境，第3张（<Picture 3>）定服装画风；主体完成起势。';
const a1 = adaptFn(tplSample, 1);
assert.ok(a1.includes('<Picture 1>') && !a1.includes('<Picture 2>') && !a1.includes('<Picture 3>'),
  '1 张图模板不应残留 <Picture 2>/<Picture 3>：' + a1);
const a2 = adaptFn(tplSample, 2);
assert.ok(a2.includes('<Picture 1>') && a2.includes('<Picture 2>') && !a2.includes('<Picture 3>'),
  '2 张图模板应保留 P1/P2 去掉 P3：' + a2);
const a0 = adaptFn(tplSample, 0);
assert.ok(!a0.includes('<Picture ') && a0.includes('主体完成起势'),
  '0 张图模板不应残留悬空 <Picture N>：' + a0);
assert.strictEqual(adaptFn(tplSample, 3), tplSample, '3+ 张图保持原模板');

console.log('probe_longform_workbench: 18 组断言全部通过');

