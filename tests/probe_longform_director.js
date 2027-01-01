/* 长视频导演台前端探针（node tests/probe_longform_director.js）。
 *
 * 从 canvas-longform.js / canvas-longform-director.js 原样切出纯逻辑段执行，
 * 不复制实现（复制就会漂）：
 *   1. parseCuts         —— 手动切点文本 → 升序去重秒数组
 *   2. mergeSegments     —— 排分镜：同边界保留段词/参考图/种子/运行态
 *      planMergeSegments —— 改切点重排：按重叠≥40% 继承旧稿（不清空长提示词）
 *   3. outUrl            —— 段成片地址（裸文件名补 /assets/output/）
 *   4. runLabel / promptPreview —— 生成按钮文案与段块提示词预览（空词回退统一词）
 *   5. tokenizedHtml     —— 提示词 token 高亮底衬（<Picture N>/<Subject N>/<d>）
 *   6. draftBody / draftCuts / draftOverrides —— 导演稿 → 提交/PATCH 请求体
 *   7. applyJob          —— 服务端 job 只回填运行态，不覆盖本地导演稿；旧 job 的
 *                          segment_prompts 回填空段词（含本地重排 / 派发 lfd:job）
 *   8. 接线              —— h3.html 顺序与无写死版本号、菜单入口、PATCH/rerun/resume/merge 路径、
 *                          原版风 1280×930 #lfdDirector 浮层（时间轴 clip / 工具条 / 9 格参考图 /
 *                          token 提示词 / 单显 / 公共参数）与导出表
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const DIR = fs.readFileSync(path.join(ROOT, 'static/js/canvas-longform-director.js'), 'utf8');
const LF = fs.readFileSync(path.join(ROOT, 'static/js/canvas-longform.js'), 'utf8');
const HTML = fs.readFileSync(path.join(ROOT, 'static/h3.html'), 'utf8');

function slice(src, from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error('源码里找不到 ' + from + ' … ' + to);
  return src.slice(a, b);
}

/* ---- 导演台纯函数（整个 IIFE 里只取函数声明，其余依赖用参数注入） ---- */
let lfStub = null;
const pureSrc = [
  slice(DIR, '  function fmt1(', '  function thumb('),
  slice(DIR, '  /* 切点输入：', '  function statusText('),
  slice(DIR, '  function statusText(', '  function jobText('),
  slice(DIR, '  function segDur(', '  function upstreamAudioInfo('),
  slice(DIR, '  /* 类型（配方）判定：', '  function upstreamVideos('),
  slice(DIR, '  function pendingList(', '  function segIndexAt('),
  slice(DIR, '  function tokenizedHtml(', '  function refsVisibleKey('),
  slice(DIR, '  function draftBody(', '  function syncDraft('),
  slice(DIR, '  /* 粘贴剧本/提示词本地自动分段', '  /* 剧本分镜给 AI 看的公共参考图')
].join('\n');
let probeH3 = null;
let probeNodes = [];
function probeSt() { return { nodes: probeNodes }; }
function probeNodeById(id) {
  return probeNodes.find(function (n) { return n && String(n.id) === String(id); }) || null;
}
function probeH3Fn() { return probeH3; }
const pure = new Function(
  'h3Prompt', 'lf', 'esc', 'h3', 'st', 'nodeById',
  pureSrc +
  '\n; return { fmt1, outUrl, parseCuts, statusText, statusCls, newSeg, mergeSegments,' +
  ' planMergeSegments, pendingList, runLabel, promptPreview, tokenizedHtml, maxPicRef, draftBody,' +
  ' recOf, needsAudio, isMulti, typeLabel, refUrl, nodeRefOfUrl, refMissing, sharedMediaRefs,' +
  ' ensureSharedMediaArr, nodeRefOfMediaUrl, parsePastedScript };'
)(
  function (n) { return n._h3prompt || ''; },
  function () { return lfStub; },
  function (v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  },
  probeH3Fn, probeSt, probeNodeById
);

/* ---- 1. parseCuts ---- */
{
  assert.deepStrictEqual(pure.parseCuts('6.44, 16.46'), [6.44, 16.46]);
  assert.deepStrictEqual(pure.parseCuts('16.46，6.44 6.44'), [6.44, 16.46], '中文逗号/空格/重复要归一');
  assert.deepStrictEqual(pure.parseCuts('abc, 0, -3, 8.5'), [8.5], '非法与 <=0 丢弃');
  assert.deepStrictEqual(pure.parseCuts('5、10；11;12'), [5, 10, 11, 12], '顿号/分号也能分隔');
  assert.deepStrictEqual(pure.parseCuts(''), []);
  assert.deepStrictEqual(pure.parseCuts(null), []);
}

/* ---- 1b. 素材引用 node:<画布节点id>（默认从当前素材库引用，换版自动跟上） ---- */
{
  probeNodes = [
    { id: 'asset_a', type: 'image', finalUrl: '/assets/output/v1.png',
      images: [{ url: '/assets/output/v1.png' }, { url: '/assets/output/v2.png' }] },
    { id: 'asset_b', type: 'image', images: [{ url: '/api/view?filename=x.jpeg&type=input' }] }
  ];
  probeH3 = {
    finalImageUrl: function (n) {
      const list = (n.images || []).map(function (i) { return (i && i.url) || i; }).filter(Boolean);
      if (!list.length) return '';
      if (n.finalUrl && list.indexOf(n.finalUrl) >= 0) return n.finalUrl;
      return list[list.length - 1];
    }
  };
  assert.strictEqual(pure.nodeRefOfUrl('/assets/output/v1.png'), 'node:asset_a',
    '画布图片节点当前素材 → 存节点身份 node:<id>');
  assert.strictEqual(pure.nodeRefOfUrl('/api/view?filename=x.jpeg&type=input'), 'node:asset_b',
    '导入素材节点（/api/view）同样认节点身份');
  assert.strictEqual(pure.nodeRefOfUrl('/assets/output/none.png'), '/assets/output/none.png',
    '对不上画布节点的保持普通 URL');
  assert.strictEqual(pure.refUrl('node:asset_a'), '/assets/output/v1.png',
    'node: 引用按节点当前最终素材解析');
  assert.strictEqual(pure.refUrl('node:gone'), '', '节点不在时解析为空，不把 node: 当 URL 发');
  assert.strictEqual(pure.refUrl('/assets/output/v1.png'), '/assets/output/v1.png',
    '普通 URL 原样返回');
  probeNodes[0].finalUrl = '/assets/output/v2.png';
  assert.strictEqual(pure.refUrl('node:asset_a'), '/assets/output/v2.png',
    '资产换版（选定新版）后同一引用解析跟着变');
  probeNodes = [];
  probeH3 = null;
}

/* ---- 2. mergeSegments / planMergeSegments ---- */
{
  const old = [
    { index: 1, start: 0, end: 6.44, duration: 6.44, prompt: '第一段自写', images: null, seed: 7,
      status: 'succeeded', stale: false, produced: 6.58, videoFile: '/assets/output/a.mp4',
      taskId: 't1', error: '', history: [] },
    { index: 2, start: 6.44, end: 16.46, duration: 10.02, prompt: '', images: ['/assets/input/x.png'], seed: -1,
      status: 'succeeded', stale: false, produced: 10.6, videoFile: '/assets/output/b.mp4',
      taskId: 't2', error: '', history: [] },
    { index: 3, start: 16.46, end: 25, duration: 8.54, prompt: '会被删掉', images: null, seed: -1,
      status: 'succeeded', stale: false, produced: 9.2, videoFile: '/assets/output/c.mp4',
      taskId: 't3', error: '', history: [] }
  ];
  const fresh = [
    { start: 0, end: 6.44, duration: 6.44 },
    { start: 6.44, end: 16.46, duration: 10.02 },
    { start: 16.46, end: 20.0, duration: 3.54 },   // 新边界
    { start: 20.0, end: 25.0, duration: 5.0 }
  ];
  const merged = pure.mergeSegments(old, fresh);
  assert.strictEqual(merged.length, 4);
  assert.strictEqual(merged[0].prompt, '第一段自写', '始末相同要保留段词');
  assert.strictEqual(merged[0].status, 'succeeded', '保留运行态');
  assert.strictEqual(merged[0].videoFile, '/assets/output/a.mp4');
  assert.strictEqual(merged[0].seed, 7);
  assert.deepStrictEqual(merged[1].images, ['/assets/input/x.png'], '保留段参考图覆盖');
  assert.strictEqual(merged[2].status, 'pending', '边界变了的新段是待生成');
  assert.strictEqual(merged[2].prompt, '', 'mergeSegments 新段不继承被删段（16.46–25）的稿');
  assert.strictEqual(merged[2].seed, -1);
  assert.strictEqual(merged[2].index, 3);
  assert.strictEqual(merged[3].index, 4);

  // 改切点重排：长提示词按重叠 ≥40% 继承，只清运行态
  const old2 = [
    { index: 1, start: 0, end: 8, duration: 8, prompt: '老段1很长很长的词', images: null, seed: 3,
      status: 'succeeded', stale: false, produced: 8.1, videoFile: '/assets/output/a.mp4',
      taskId: 't1', error: '', history: [{ url: 'x' }] },
    { index: 2, start: 8, end: 16, duration: 8, prompt: '老段2词', images: ['/assets/input/y.png'], seed: -1,
      status: 'succeeded', stale: false, produced: 8.2, videoFile: '/assets/output/b.mp4',
      taskId: 't2', error: 'err', history: [] }
  ];
  const fresh2 = [
    { start: 0, end: 9, duration: 9 },       // 与老段1重叠 8 / 9 = 89% → 继承词
    { start: 9, end: 16, duration: 7 },      // 与老段2重叠 7 / 7 = 100% → 继承词+图
    { start: 16, end: 25, duration: 9 }      // 无重叠 → 白纸新段
  ];
  const pm = pure.planMergeSegments(old2, fresh2);
  assert.strictEqual(pm[0].prompt, '老段1很长很长的词', '重叠≥40% 继承提示词');
  assert.strictEqual(pm[0].status, 'pending', '继承稿但运行态清零');
  assert.strictEqual(pm[0].videoFile, '', '旧成片地址要清');
  assert.strictEqual(pm[0].produced, null);
  assert.strictEqual(pm[0].stale, false);
  assert.deepStrictEqual(pm[0].history, [], '旧产物历史清空');
  assert.strictEqual(pm[0].seed, 3, '种子继承');
  assert.strictEqual(pm[1].prompt, '老段2词');
  assert.deepStrictEqual(pm[1].images, ['/assets/input/y.png'], '参考图继承');
  assert.strictEqual(pm[2].prompt, '', '重叠不足不继承');
  assert.strictEqual(pm[0].start, 0);
  assert.strictEqual(pm[0].end, 9);
  assert.strictEqual(pm[0].index, 1);
  assert.strictEqual(pm[2].index, 3);
}

/* ---- 3. outUrl ---- */
{
  assert.strictEqual(pure.outUrl('/assets/output/a.mp4'), '/assets/output/a.mp4');
  assert.strictEqual(pure.outUrl('https://x/y.mp4'), 'https://x/y.mp4');
  assert.strictEqual(pure.outUrl('lf_dc3f2da7_final.mp4'), '/assets/output/lf_dc3f2da7_final.mp4');
  assert.strictEqual(pure.outUrl(''), '');
}

/* ---- 4. runLabel / pendingList / promptPreview ---- */
{
  const ok = { status: 'succeeded', stale: false };
  assert.strictEqual(pure.runLabel({ jobId: '', jobStatus: '', segments: [] }), '▶ 生成', '无 job 生成');
  assert.strictEqual(pure.runLabel({ jobId: 'j', jobStatus: 'staged',
    segments: [ok, { status: 'pending' }, { status: 'succeeded', stale: true }] }),
    '▶ 生成（2 段待烧）', '待生成 + stale 段都算待烧');
  assert.strictEqual(pure.runLabel({ jobId: 'j', jobStatus: 'done',
    segments: [ok, ok, ok] }), '↻ 全部重烧');
  assert.strictEqual(pure.runLabel({ jobId: 'j', jobStatus: 'running',
    segments: [ok] }), '运行中…');
  assert.deepStrictEqual(pure.pendingList({ segments: [ok, { status: 'pending' }, { status: 'failed' }] }),
    [1, 2]);

  assert.strictEqual(pure.promptPreview({}, { prompt: '自写词' }), '自写词', '段自写词优先');
  assert.strictEqual(pure.promptPreview({ _h3prompt: '统一词' }, { prompt: '' }),
    '统一词：统一词', '空段词回退统一提示词（段块直接看到词）');
  assert.strictEqual(pure.promptPreview({}, { prompt: '  ' }), '未填提示词（空 = 沿用统一提示词）');
  assert.strictEqual(pure.statusText('succeeded'), '已成片');
  assert.strictEqual(pure.statusText('running'), '生成中');
  assert.strictEqual(pure.statusCls('failed'), 'bad');
}

/* ---- 5. tokenizedHtml：token 上色、未用到图标 miss、原文等价 ---- */
{
  const out = pure.tokenizedHtml('Subject: <Subject 1> of <Picture 1> and <Picture 3> <d>唱</d>', 1);
  assert.ok(out.indexOf('<span class="lfd-tk subj">&lt;Subject 1&gt;</span>') >= 0, 'Subject 要上蓝标');
  assert.ok(out.indexOf('<span class="lfd-tk pic">&lt;Picture 1&gt;</span>') >= 0, 'Picture 1 绿标');
  assert.ok(out.indexOf('<span class="lfd-tk pic miss">&lt;Picture 3&gt;</span>') >= 0,
    '超出参考图数的 Picture 3 要标 miss');
  assert.ok(out.indexOf('<span class="lfd-tk lyric">&lt;d&gt;</span>') >= 0, '<d> 标歌词');
  assert.strictEqual(pure.maxPicRef('<Picture 2> ... <Picture 7>'), 7);
  assert.strictEqual(pure.maxPicRef('无'), 0);
  assert.strictEqual(pure.tokenizedHtml('<script>', 0), '&lt;script&gt;', '普通文本要转义');
}

/* ---- 6. director draftBody（薄封装）---- */
{
  const n = { cutMode: 'cuts', cutPoints: [6.44, 16.46], segments: [{ prompt: 'a' }] };
  let seen = null;
  const run = new Function('h3Prompt', 'lf', 'isMulti', slice(DIR, '  function draftBody(', '  function syncDraft(') +
    '\n; return draftBody;')(
    function () { return n._h3prompt || '统一'; },
    function () {
      return {
        draftCuts: function () { seen = 'cuts'; return [6.44]; },
        draftOverrides: function () { return [{ index: 1, prompt: 'a' }]; }
      };
    },
    function () { return false; });
  const b = run(n);
  assert.strictEqual(b.prompt, '统一');
  assert.deepStrictEqual(b.cut_points, [6.44]);
  assert.deepStrictEqual(b.segment_overrides, [{ index: 1, prompt: 'a' }]);
  assert.strictEqual(seen, 'cuts');
}

/* ---- 7. canvas-longform.js 的 draftCuts / draftOverrides ---- */
const draft = new Function(
  slice(LF, '  function draftCuts(', '  lf.draftCuts = draftCuts;') +
  '\n; return { draftCuts, draftOverrides };')();
{
  const n3 = {
    cutMode: 'auto', cutPoints: [],
    segments: [
      { index: 1, start: 0, end: 6.44, prompt: 'a', seed: 5, images: null },
      { index: 2, start: 6.44, end: 16.46, prompt: '', seed: -1, images: ['/assets/input/x.png'] },
      { index: 3, start: 16.46, end: 25, prompt: 'c', seed: 0, images: [] },
      { index: 4, start: 25, end: 30, prompt: '', seed: -1, images: null, _promptTouched: true }
    ]
  };
  assert.deepStrictEqual(draft.draftCuts(n3), [6.44, 16.46, 25], '多段：切点=中间段边界，末段终点母带不外发');
  const ovs = draft.draftOverrides(n3);
  assert.deepStrictEqual(ovs.map(o => [o.index, o.seed, o.images]), [
    [1, 5, null],
    [2, -1, ['/assets/input/x.png']],
    [3, 0, null],      // 空数组 = 跟随上游（images=null）；seed 0 保留不吞
    [4, -1, null]
  ]);
  assert.strictEqual(ovs[0].prompt, 'a');
  assert.strictEqual(ovs[2].prompt, 'c');
  assert.ok(!('prompt' in ovs[1]), '空段词且没动过：不发 prompt（PATCH 不清旧 job 的 segment_prompts）');
  assert.strictEqual(ovs[3].prompt, '', '用户显式清空（_promptTouched）要发空串');
  const noSeg = { cutMode: 'cuts', cutPoints: [16.46, 6.44], segments: [] };
  assert.deepStrictEqual(draft.draftCuts(noSeg), [6.44, 16.46], '无段时 manually 切点升序外发');
  assert.deepStrictEqual(draft.draftCuts({ cutMode: 'auto', cutPoints: [5], segments: [] }), [],
    '自动模式没有段时不乱发切点');
}

/* ---- 8. applyJob：只回填运行态，不覆盖导演稿；旧 job 的 segment_prompts 回填空段词 ---- */
const events = [];
const applyJob = new Function('document', 'lf',
  slice(LF, '  /* 后期 post 契约', '  function isLongform(n)') +
  slice(LF, '  function ensureShotOrder(n) {', '  lf.shotOrderOf = shotOrderOf;') +
  slice(LF, '  /* 单段运行态回填：', '  function poll(nodeId, quiet) {') +
  '\n; return applyJob;')({
  dispatchEvent: function (ev) { events.push(ev); }
}, {});
{
  global.CustomEvent = function (type, init) { return { type: type, detail: init && init.detail }; };

  const draft = {recipeId: 'multi', jobId: 'old', segments: [{prompt: '原提示词', videoFile: 'clip.mp4'}]};
  applyJob(draft, {id: 'old', recipe_id: 'song', orchestration: 'whole', status: 'failed',
    segments: [{status: 'failed'}], error: '整曲组装失败'});
  assert.strictEqual(draft.recipeId, 'multi');
  assert.strictEqual(draft._lfRecoverJob, 'old');
  assert.strictEqual(draft.jobError, '');
  assert.deepStrictEqual(draft.segments, [{prompt: '原提示词', videoFile: 'clip.mp4'}]);

  /* 8a. 边界一致：本地改过的词/图/种子保留；空词段从 segment_prompts 回填 */
  const n = {
    id: 'lf_x', jobStatus: '', jobResult: null, images: [],
    segments: [
      { index: 1, start: 0, end: 6.44, prompt: '本地改过的段1词', images: null, seed: 11 },
      { index: 2, start: 6.44, end: 16.46, prompt: '本地改过的段2词', images: ['/assets/input/x.png'], seed: -1 },
      { index: 3, start: 16.46, end: 25, prompt: '', images: null, seed: -1 }
    ]
  };
  const job = {
    id: 'j1', status: 'staged', error: '',
    segment_prompts: ['旧job逐段词1', '旧job逐段词2', '旧job逐段词3'],
    segments: [
      { index: 1, start: 0, end: 6.44, duration: 6.44, status: 'succeeded', produced_seconds: 6.58,
        video_file: '/assets/output/a.mp4', prompt: '服务端旧词', seed: 99, stale: true, error: '' },
      { index: 2, start: 6.44, end: 16.46, duration: 10.02, status: 'pending', prompt: '服务端旧词2',
        images: [], seed: 2 },
      { index: 3, start: 16.46, end: 25, duration: 8.54, status: 'succeeded', produced_seconds: 9.2,
        video_file: '/assets/output/c.mp4', prompt: '', seed: -1 }
    ],
    result: null
  };
  applyJob(n, job);
  assert.strictEqual(n.jobStatus, 'staged');
  assert.strictEqual(n._draftCuts, false);
  assert.strictEqual(n.segments[0].prompt, '本地改过的段1词', 'applyJob 不许用服务端词覆盖本地稿');
  assert.strictEqual(n.segments[0].seed, 11);
  assert.strictEqual(n.segments[1].prompt, '本地改过的段2词');
  assert.deepStrictEqual(n.segments[1].images, ['/assets/input/x.png'], '本地段参考图覆盖保留');
  assert.strictEqual(n.segments[0].status, 'succeeded', '运行态来自服务端');
  assert.strictEqual(n.segments[0].videoFile, '/assets/output/a.mp4');
  assert.strictEqual(n.segments[0].produced, 6.58);
  assert.strictEqual(n.segments[0].stale, true);
  assert.strictEqual(n.segments[1].status, 'pending');
  assert.strictEqual(n.segments[2].prompt, '旧job逐段词3',
    '本地空词段从 job.segment_prompts 回填（导演台要能看到真实在用的词）');
  assert.strictEqual(n.jobResult, null, 'staged 要清旧成片');
  assert.strictEqual(events.length, 1, '每次 applyJob 派发 lfd:job');
  assert.strictEqual(events[0].type, 'lfd:job');
  assert.strictEqual(events[0].detail.nodeId, 'lf_x');

  /* 8b. 本地重排过边界：保留本地结构（_draftCuts），但空词仍从 segment_prompts 回填 */
  const n2 = {
    id: 'lf_y', jobStatus: '', images: [],
    segments: [
      { index: 1, start: 0, end: 6.44, prompt: '', images: null, seed: -1, status: 'succeeded' },
      { index: 2, start: 6.44, end: 15.48, prompt: '', images: null, seed: -1, status: 'pending' },
      { index: 3, start: 15.48, end: 25, prompt: '本地保留词', images: null, seed: -1, status: 'pending' }
    ]
  };
  applyJob(n2, job);
  assert.strictEqual(n2._draftCuts, true, '边界对不上：本地重排保留，等生成时重排');
  assert.strictEqual(n2.segments[1].end, 15.48, '本地边界不被旧 job 覆盖');
  assert.strictEqual(n2.segments[0].prompt, '服务端旧词', '边界对上的段：段对象里的词优先');
  assert.strictEqual(n2.segments[1].prompt, '旧job逐段词2', '对不上边界的本地旧段词也要按段序从 segment_prompts 回填');
  assert.strictEqual(n2.segments[1].status, 'pending', '旧 job 对不上的本地段保持待生成');
  assert.strictEqual(n2.segments[2].prompt, '本地保留词', '本地自写词保留');

  /* 8c. done + result：成片进节点版本池，事件带上 job */
  const job2 = {
    id: 'j1', status: 'done',
    segments: job.segments.map(s => Object.assign({}, s, { status: 'succeeded' })),
    result: { url: '/assets/output/lf_j1_final.mp4', video_seconds: 25 }
  };
  applyJob(n, job2);
  assert.strictEqual(n.finalUrl, '/assets/output/lf_j1_final.mp4');
  assert.ok(n.images.some(i => i.url === '/assets/output/lf_j1_final.mp4' && i.kind === 'video'));
  assert.strictEqual(events.length, 3);
}

/* ---- 8b. 类型判定（recipeOf / needsAudio / isMulti / typeLabel） + 多参 draftBody ---- */
{
  const RECIPES = [
    { id: 'h3-song', menu_label: '数字人对口型', audio_required: true, audio_mode: 'drive',
      target_seconds: 8, total_seconds: 24 },
    { id: 'h3-multiref', menu_label: '多参生视频', audio_required: false, audio_mode: 'condition',
      target_seconds: 8, total_seconds: 24 }
  ];
  lfStub = { recipeOf: function (id) {
    for (const r of RECIPES) if (r.id === String(id || '')) return r;
    return RECIPES[0];
  } };
  assert.strictEqual(pure.needsAudio({ recipeId: 'h3-song' }), true);
  assert.strictEqual(pure.needsAudio({ recipeId: 'h3-multiref' }), false);
  assert.strictEqual(pure.needsAudio({}), true, '历史节点（无 recipeId）回退第一条 = 口型链');
  assert.strictEqual(pure.isMulti({ recipeId: 'h3-multiref' }), true);
  assert.strictEqual(pure.isMulti({}), false);
  assert.strictEqual(pure.typeLabel({ recipeId: 'h3-multiref' }), '多参生视频');
  assert.strictEqual(pure.typeLabel({}), '数字人对口型');
  assert.strictEqual(pure.typeLabel({ recipeId: 'h3-multiref' }) === '数字人对口型', false);

  const isMultiRef = pure.isMulti;
  const draftFn = new Function('h3Prompt', 'lf', 'isMulti',
    slice(DIR, '  function draftBody(', '  function syncDraft(') + '\n; return draftBody;')(
    function () { return '统一词'; },
    function () { return { draftCuts: function () { return [8, 16]; }, draftOverrides: function () { return []; } }; },
    isMultiRef);
  const bm = draftFn({ recipeId: 'h3-multiref', totalSeconds: 24, cutMode: 'auto' });
  assert.strictEqual(bm.total_seconds, 24, '多参 draftBody 要带 total_seconds（PATCH 先改总时长再重排）');
  assert.deepStrictEqual(bm.cut_points, [8, 16]);
  const bd = draftFn({ recipeId: 'h3-song', totalSeconds: 24, cutMode: 'auto' });
  assert.ok(!('total_seconds' in bd), '口型节点 draftBody 不发 total_seconds');
}

/* ---- 9. 接线与界面契约 ---- */
for (const tok of [
  '/api/longform/plan', '/api/longform/jobs/', '/resume', '/merge', '/cancel',
  'PATCH', "'/segments/' + k + '/rerun'", 'cascade', 'window.__lfd', 'syncAndRun',
  '/api/upload', 'data-lfd="plan"', 'data-lfd="apply-cuts"', 'data-lfd="run"',
  'data-lfd="rerun"', 'data-lfd="rerun-all"', 'data-lfd="rerun-cascade"',
  'data-lfd="save"', 'data-lfd="merge"', 'data-lfd="cancel"',
  'data-lfd="close-director"', 'data-lfd="toggle"', 'data-lfd="collapse"',
  'data-lfd="director"', 'data-lfd="prev-group"', 'data-lfd="next-group"',
  'data-lfd="add-group"', 'data-lfd="dup-group"', 'data-lfd="del-group"',
  'data-lfd="single-mode"', 'data-lfd="common-toggle"',
  'data-lfd="pick-start"', 'data-lfd="close-picker"', 'data-lfd="pick-img"',
  'data-lfd="slot-pick"', 'data-lfd="more-slots"', 'data-lfd="rm-ref"',
  'data-lfd="custom-refs"', 'data-lfd="up-refs"', 'data-lfd="clear-prompt"',
  'data-lfd-prompt', 'data-lfd-seed', 'data-lfd-upload', 'data-lfd-drop',
  'data-lfd-global-prompt', 'data-lfd-cuts', 'data-lfd-cutmode', 'data-lfd-card',
  'data-lfd-root', 'lfdDirector', 'lfd-tl', 'lfd-clip', 'lfd-card',
  'lfd-token-back', 'lfd-token-in', 'lfd-tok-hint', 'lfd-refs', 'lfd-refs-toggle',
  'lfd-picker', 'lfd-common-panel', 'lfd-mini', 'lfd-strip', 'lfd-seg-prompt',
  'lfd-seg-run', 'lfd:job', 'data-lfd-play',
  'window.__longform', 'applyJob', 'draftCuts', 'draftOverrides'
]) {
  assert.ok(DIR.indexOf(tok) >= 0, '导演台脚本缺接线：' + tok);
}
/* 浮层不挂 #panel（canvas-node-dock 的 syncPanelTakeover 会在打开瞬间关掉面板） */
assert.ok(!/getElementById\(['"]panel['"]\)|#lfPanelBlock|#lfdInspector|#lfdTools/.test(DIR),
  '导演台不许再依赖 #panel（会被 dock 抢走/关掉）');
assert.ok(/id = 'lfdDirector'/.test(DIR), '导演台用独立浮层 #lfdDirector');
/* 时间轴 clip 必须在 .lfd-tl flex 容器里（不包会纵向堆叠） */
assert.ok(DIR.indexOf('<div class="lfd-tlrow"><div class="lfd-tl">') >= 0, '时间轴缺 .lfd-tl 横排容器');
/* 段块直接显示提示词预览 + 单段按钮 */
assert.ok(DIR.indexOf('lfd-seg-prompt') >= 0 && DIR.indexOf('promptPreview(n, s)') >= 0,
  '段块必须包含提示词预览');
assert.ok(DIR.indexOf('data-lfd="seg-run"') >= 0, '段块要有单段生成/重烧按钮');
/* 导演台重建签名不含段词（段词在 textarea 里打字，重建会刷掉输入/焦点）；
   段块分镜条的签名才带段词预览（重画的是节点卡上的预览，不动浮层焦点） */
const sigBody = slice(DIR, '  function directorSig(', '  function renderDirector(');
assert.ok(sigBody.indexOf('seg.prompt') < 0 && sigBody.indexOf('s.prompt') < 0,
  'directorSig 混入段词会在打字时重建导演台');
assert.ok(slice(DIR, '  function cardSig(', '  function syncCards(').indexOf('s.prompt') >= 0,
  '段块提示词预览变了要重画分镜条');
/* 参考图 9 槽 + 默认 9 格可见 */
assert.ok(DIR.indexOf('var REF_SLOTS = 9') >= 0 && DIR.indexOf('REF_SLOTS') >= 0);
assert.ok(DIR.indexOf('|| REF_SLOTS') >= 0, '参考图槽默认应展开 9 格（对照原版 3×3）');
/* 导出表：探针可读的入口都要存在 */
for (const exp of ['REF_SLOTS', 'parseCuts', 'mergeSegments', 'planMergeSegments', 'outUrl',
  'draftBody', 'directorSig', 'promptPreview', 'runLabel', 'tokenizedHtml', 'selectSegment',
  'openDirector', 'closeDirector', 'applyPlan', 'segRefs', 'syncAndRun']) {
  assert.ok(DIR.indexOf('d.' + exp + ' = ' + exp) >= 0, '导演台缺少导出：' + exp);
}
/* 基线不改：补丁只能走 __h3 / __longform */
assert.ok(DIR.indexOf('window.__h3') >= 0);
/* 新建菜单入口：按配方清单生成类型按钮（数字人对口型 / 多参生视频），
   追加 data-new="longform" + data-lf-recipe，由基线 click 分支建节点，handleMenuNew 打类型 */
assert.ok(DIR.indexOf('.h3-createmenu') >= 0 && DIR.indexOf("'data-new'") >= 0 &&
  DIR.indexOf("'longform'") >= 0 && DIR.indexOf('data-lf-recipe') >= 0 &&
  DIR.indexOf('recipeMenuItems') >= 0 && DIR.indexOf('lfd-menu-txt') >= 0,
  '新建菜单缺按配方生成的类型入口');
assert.ok(DIR.indexOf('多参生视频') >= 0 && DIR.indexOf('数字人对口型') >= 0,
  '类型兜底标签缺失');
assert.ok(DIR.indexOf('data-lfd-total') >= 0 && DIR.indexOf('lfd-total') >= 0,
  '多参导演台缺总时长输入');
assert.ok(DIR.indexOf('videosSecHtml') >= 0 && DIR.indexOf('参考视频') >= 0 &&
  DIR.indexOf('参考音频（音色条件）') >= 0, '多参导演台缺参考视频/参考音色区');
assert.ok(DIR.indexOf("addEventListener('lf:recipes'") >= 0, '配方加载完成后要重画菜单/导演台');
assert.ok(LF.indexOf('/api/longform/recipes') >= 0 && LF.indexOf('recipeList') >= 0 &&
  LF.indexOf('recipeOf') >= 0 && LF.indexOf('needsAudio') >= 0 && LF.indexOf('planFor') >= 0,
  'canvas-longform.js 缺配方清单/类型判定');
assert.ok(LF.indexOf('recipe_id: n.recipeId') >= 0 && LF.indexOf('total_seconds: totalSeconds') >= 0,
  'submitJob 缺 recipe_id / total_seconds');
assert.ok(LF.indexOf('videos: drive ? [] : inputs.videos') >= 0 &&
  LF.indexOf('audios: drive ? [] : inputs.audios') >= 0, '多参 submitJob 要发参考视频/音频');
/* 长视频素材默认从当前素材库引用：提交收集走 node:<画布图片节点id>，导演台统一经 refUrl 渲染 */
assert.ok(LF.indexOf('function nodeRefUrl(') >= 0 && LF.indexOf('nodeRefUrl(i && i.url)') >= 0 &&
  LF.indexOf("return 'node:' + m.id") >= 0,
  'collectInputs 必须把上游图片发成 node:<节点id>（默认从当前素材库引用）');
assert.ok(DIR.indexOf('url = refUrl(url);') >= 0 && DIR.indexOf('data-zoom-src="\' + esc(refUrl(') >= 0 &&
  DIR.indexOf('nodeId ? NODE_REF + nodeId : nodeRefOfUrl(url)') >= 0 &&
  DIR.indexOf('segRefs(n, seg).map(refUrl)') >= 0 && DIR.indexOf('upstreamImgs(n).slice(0, REF_SLOTS).map(refUrl)') >= 0,
  '导演台渲染/选中/池子都要经 refUrl 解析 node: 引用');
/* 配方清单：h3-multiref 类型声明 */
const RECIPES = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows/_spec/longform_recipes.json'), 'utf8'));
const multi = (RECIPES.recipes || []).find(r => r.id === 'h3-multiref');
assert.ok(multi && multi.audio_required === false && multi.audio_mode === 'condition' &&
  multi.menu_label === '多参生视频', '配方缺 h3-multiref 多参声明');
assert.ok(multi.first_workflow.indexOf('WF-13') >= 0 &&
  multi.continuation_workflows.join(' ').indexOf('WF-15') >= 0,
  '多参类型要配 WF-13 + WF-15 锚点续写');
const song = (RECIPES.recipes || []).find(r => r.id === 'h3-song');
assert.ok(song.audio_required === true && song.audio_mode === 'drive' &&
  song.menu_label === '数字人对口型', 'h3-song 要声明口型类型');
/* h3.html：脚本顺序 + 样式 + 无写死版本号 */
const iLf = HTML.indexOf('/static/js/canvas-longform.js');
const iUx = HTML.indexOf('/static/js/canvas-longform-ux.js');
const iDir = HTML.indexOf('/static/js/canvas-longform-director.js');
assert.ok(iLf >= 0 && iUx > iLf && iDir > iUx, '脚本顺序必须为 longform → longform-ux → longform-director');
assert.ok(HTML.indexOf('/static/css/canvas-longform-director.css') >= 0, 'h3.html 缺导演台样式');
assert.ok(HTML.indexOf('?v=') < 0, 'h3.html 不许写死版本号（由服务端注入）');
assert.ok(DIR.indexOf('?v=') < 0, '脚本里不许写死版本号');
const UX = fs.readFileSync(path.join(ROOT, 'static/js/canvas-longform-ux.js'), 'utf8');
assert.ok(UX.indexOf('?v=') < 0, 'canvas-longform-ux.js 不许写死版本号');

/* ---- 10. 导演台升级：刻度尺/拖拽/衔接/提示词胶囊/节点统一标准 ---- */
{
  const fakeWin = {};
  new Function('window', 'document', UX)(fakeWin, { body: {}, createElement: () => ({}) });
  const u = fakeWin.__lfdUx;
  assert.ok(u && typeof u.calcResolution === 'function' && typeof u.alignFrames === 'function');
  const r16 = u.calcResolution('16:9 (Widescreen)', 1.0);
  assert.strictEqual(r16.width % 32, 0, '宽需 32 对齐');
  assert.strictEqual(r16.height % 32, 0, '高需 32 对齐');
  assert.strictEqual(r16.width, 1376);
  assert.strictEqual(r16.height, 768);
  assert.strictEqual(u.alignFrames(5, 24), 124, '5s@24fps 落 17k+5 网格 = 124f');
  const usage = u.refUsage('主角 <Picture 1> 与 {{Mixed 2}} 和 <Picture 3>', { images: ['/a.png', '/b.png'] });
  assert.strictEqual(usage.list.length, 3);
  assert.strictEqual(usage.lack, 1, 'P3 缺图要标缺 1 份');
  const ovsAnchor = draft.draftOverrides({
    segments: [
      { index: 1, start: 0, end: 6, prompt: '', seed: -1, images: null },
      { index: 2, start: 6, end: 12, prompt: '', seed: -1, images: null, anchor: false },
      { index: 3, start: 12, end: 18, prompt: '', seed: -1, images: null }
    ]
  });
  assert.strictEqual(ovsAnchor[0].anchor, false, '段1永不衔接');
  assert.strictEqual(ovsAnchor[1].anchor, false, '段2显式硬切');
  assert.strictEqual(ovsAnchor[2].anchor, true, '段3默认衔接上段');
  for (const tok of [
    'lfd-ruler', 'lfd-seam', 'lfd-joint', 'lfd-playhead', 'data-lfd-zoom',
    'data-lfd-model-std', 'lfd-stdbar', 'data-lfd-aspect', 'data-lfd-mp',
    'data-lfd-continuity', 'data-lfd-anchor', 'data-lfd-dur',
    'lfd-ai-bar', 'lfd-refbar', 'lfd-ovl', 'applySelectionFast', 'reorderSegment'
  ]) {
    assert.ok(DIR.indexOf(tok) >= 0, '升级后导演台缺关键交互：' + tok);
  }
}

/* 版本记录 / 跨刷新保持 / 预览缓存自愈接线 */
assert.ok(DIR.indexOf('function versionsHtml(') >= 0 && DIR.indexOf('data-lfd="use-ver"') >= 0 &&
  DIR.indexOf('data-lfd="ver-compare"') >= 0 && DIR.indexOf('data-lfd-ver-check') >= 0 &&
  DIR.indexOf('data-lfd="vercmp-close"') >= 0,
  '导演台缺版本记录条 / 选用 / 对比浮层');
assert.ok(DIR.indexOf('sessionStorage') >= 0 && DIR.indexOf('restoreDirectorState') >= 0 &&
  DIR.indexOf('persistDirectorState') >= 0, '导演台视图要跨刷新保持（openNode/sel）');
assert.ok(LF.indexOf('switchSegVersion') >= 0 && LF.indexOf("'/segments/'") >= 0 &&
  LF.indexOf("'/version'") >= 0 && LF.indexOf('data-ver-set') >= 0 &&
  LF.indexOf('data-cmp-set') >= 0,
  '子节点版本选用要落到服务端 version 接口（基线设为最终输出只改本地）');
assert.ok(HTML.indexOf('/static/js/canvas-preview-cache.js') >= 0,
  'h3.html 缺预览缓存自愈脚本（旧错误响应被缓存后封面永久黑）');

/* AI 提示词改写契约（2026-12-21 导演台 AI 用不了：发 text 字段 + refs 对象形状） */
assert.ok(UX.indexOf('function aiRewrite(') >= 0 && /prompt:\s*String\(o\.text/.test(UX) &&
  !/text:\s*String\(o\.text/.test(UX),
  '导演台 AI 改写要发 /api/prompt-tasks 的 prompt 字段（发 text 后端读不到 → 400 提示词是空的）');
assert.ok(UX.indexOf("kind: 'picture', url:") >= 0 && UX.indexOf("kind: 'video', url:") >= 0 &&
  UX.indexOf("kind: 'audio', url:") >= 0,
  'refs 必须转成扁平 [{kind,url}] 数组（prompt_materials.collect 只认 list）');
assert.ok(UX.indexOf('opts.fallbackText') >= 0 && DIR.indexOf('fallbackText:') >= 0,
  '段提示词为空（沿用公共词）时要带公共提示词做文本源，否则后端 400 提示词是空的');
assert.ok(UX.indexOf('ux.aiRewrite = aiRewrite') >= 0 && UX.indexOf('body.extra = String(o.extra)') >= 0,
  '导演台逐段 AI 配词要复用 aiRewrite 并把段上下文写进 extra');

/* 规划分镜 + AI 配词（2026-12-21：段词留空沿用公共词，首段还行、第 2 段接续就对不上） */
assert.ok(DIR.indexOf('function aiFillSegs(') >= 0 && DIR.indexOf('data-lfd="ai-prompts"') >= 0,
  '导演台缺逐段 AI 配词入口/函数');
assert.ok(DIR.indexOf('aiFillSegs(n, { onlyEmpty: true })') >= 0 && DIR.indexOf('aiPlanOn()') >= 0,
  '规划分镜完成后没有按开关自动接 AI 配词');
assert.ok(DIR.indexOf('lfd.aiPlan') >= 0 && DIR.indexOf('data-lfd-aiplan') >= 0,
  '缺「规划后 AI 配词」开关（localStorage 记忆）');
assert.ok(DIR.indexOf('本段承接上一段尾帧继续') >= 0 && DIR.indexOf('不要重新起唱') >= 0,
  '第 2 段起的配词说明要写清「接续，不重新起唱，口型自然接上」');
assert.ok(DIR.indexOf('d.aiFill') >= 0 && DIR.indexOf('seg._promptTouched = true') >= 0,
  'AI 配词要有进行中防重入并写回段 prompt/_promptTouched');

/* 单段重烧下标（2026-12-21：点段 2「↻ 重烧本段」实际把段 3 重置成生成中，段 2 状态没变）
   doRerun 的 pos 是 segments 数组 0 基下标（data-idx / d.sel），scopeOf 也按 0 基取段；
   segIndexAt 返回 1 基的 seg.index，拿它喂 scopeOf 会整段错一位（点 2 烧 3、点末段越界空目标）。 */
const rerunBody = slice(DIR, '  function doRerun(', '  function doRerunAll(');
assert.ok(!/segIndexAt\s*\(/.test(rerunBody) && /var k = pos;/.test(rerunBody) &&
  rerunBody.indexOf('scopeOf(n, [k]') >= 0,
  '单段重烧必须把 0 基 pos 直接交给 scopeOf（不能走 1 基的 segIndexAt，否则点段 2 重烧的是段 3）');
assert.ok(rerunBody.indexOf('var k = pos;') >= 0 && rerunBody.indexOf('cascade && k < segs.length - 1') >= 0,
  '「重烧及之后」的起点 k 也必须是 0 基 pos');
assert.ok(/if \(!\(k >= 0 && k < segs\.length\)\) return;/.test(rerunBody),
  '单段重烧要校验数组越界，不能把空目标提交到服务端');
/* AI 配词与重烧互锁 + 配词按 segmentId 写回（poll 重建 segments 后闭包里的旧 seg 引用失效） */
assert.ok(DIR.indexOf('function aiFillBusy(') >= 0 && rerunBody.indexOf('aiFillBusy(n)') >= 0 &&
  slice(DIR, '  function execScope(', '  function confirmScopeNow(').indexOf('aiFillBusy(n)') >= 0,
  'AI 配词进行中要拦住单段重烧/执行（否则配词没写完就按空提示词开烧）');
assert.ok(DIR.indexOf('if (segIdOf(cur[q]) === sid)') >= 0 && DIR.indexOf('var sid = segIdOf(seg);') >= 0,
  'AI 配词结果要按稳定 segmentId 写回当前在册的段对象（poll 重建 segments 后旧引用失效）');
/* 按范围执行前必须先 PATCH 导演稿（2026-12-21 实测：AI 配词后点重烧，任务参数 138 仍是 118 字公共词）
   /run 只带 run_scope，不走 PATCH 的话 job.segments 的段 prompt 还是空 → run_job 退回公共统一词 */
const execBody = slice(DIR, '  function execScope(', '  function confirmScopeNow(');
const syncPos = execBody.indexOf('var synced = n.jobId ? syncDraft(n, sc)');
const runPos = execBody.indexOf('l.runScope(n, sc)');
assert.ok(syncPos >= 0 && runPos > syncPos && execBody.indexOf('syncDraft(n, sc)') >= 0,
  'execScope 必须先 syncDraft(n, sc) PATCH 导演稿再 l.runScope（否则重烧用空段词/公共词，AI 配词白配）');
/* 按范围 PATCH：范围内段带完整草稿，范围外段只带身份（index + segmentId）。
   全发内容会把范围外已成功段打回 pending；只发范围内那一个会让老任务其余段被服务端
   发新 ID（子节点绑定/run_scope 用的是画布侧 ID → 对不上、报未知段）。 */
const syncBody = slice(DIR, '  function syncDraft(', '  function applyJobLocal(');
assert.ok(syncBody.indexOf('body.segment_overrides.map(function (o)') >= 0 &&
  syncBody.indexOf('return { index: o.index, segmentId: o.segmentId };') >= 0 &&
  syncBody.indexOf('want[String(o.segmentId') >= 0,
  'syncDraft(n, scope) 范围内段带内容、范围外段只带 {index, segmentId} 身份（不重置范围外段，且让老任务对齐画布稳定 ID）');

/* 轮询掉线自愈（2026-12-21 实测：服务端 job 已 done，页面一直转圈、画布文件停在 running）：
   原来 poll 的 catch 直接 polling=false 永久停摆；现在要退避重试 + 切回标签页兜底接回 */
const pollBody = slice(LF, '  function poll(nodeId, quiet) {', '  /* 子视频节点运行态预览');
assert.ok(pollBody.indexOf('fails += 1') >= 0 && pollBody.indexOf('setTimeout(tick, Math.min(5000') >= 0 &&
  pollBody.indexOf('encodeURIComponent(jid)') >= 0,
  'poll 的 catch 要退避重试（不能一次失败就 polling=false 永久停摆），并按发起时的 jobId 取数');
assert.ok(LF.indexOf('function ensureActivePolls()') >= 0 &&
  LF.indexOf("window.addEventListener('focus', ensureActivePolls)") >= 0 &&
  LF.indexOf("document.addEventListener('visibilitychange'") >= 0,
  '切回标签页/窗口聚焦要能把手动停掉的轮询接回（ensureActivePolls）');

/* 连播试片走整片合并成片：按段切 video 连播会在每个接缝重新 load/黑屏/断音（2026-12-21 实测） */
const playBody = slice(DIR, '  function finalPlayUrlOf(n)', '  function nextPlay(n)');
assert.ok(playBody.indexOf('d.finalPlay = {') >= 0 &&
  playBody.indexOf("String(n.jobStatus || '') !== 'done'") >= 0 &&
  playBody.indexOf('n._draftCuts') >= 0,
  '连播优先用 finalUrl 整片：要求 job done / 分段未改（无 _draftCuts）/ 各段都有成片，从本段起点播到末段终点');
assert.ok(DIR.indexOf('data-lfd-final="1"') >= 0 && DIR.indexOf("hasAttribute('data-lfd-final')") >= 0 &&
  DIR.indexOf('function startFinalPlay()') >= 0,
  '整片连播：stage 主视频挂 finalUrl（data-lfd-final）、重建后从段起点起播，timeupdate 播到片尾收尾');
assert.ok(DIR.indexOf("data-lfd-final") >= 0 && DIR.indexOf('v.hasAttribute') >= 0,
  'timeupdate 要识别 data-lfd-final 走整片收尾分支，不再按段长暂停换段');

/* 按提示词/剧本分镜（2026-12-22）：不再只按总时长均分。
   - cutMode 三档 auto/script/cuts；auto 检测到镜头时间码/条目也自动走剧本（不劳用户切档）
   - doPlan 发 script + ai(=1 允许后端调 AI 拆无时间码的剧情) + 参考图 refs
   - 规划返回的逐段 prompt/shotLabel 必须经 newSeg/planMergeSegments 带进来（旧实现 newSeg 丢词） */
const planBody = slice(DIR, '  function scriptHasShots(', '  function aiPlanOn(');
assert.ok(DIR.indexOf('按提示词/剧本分镜') >= 0 && DIR.indexOf('按剧本重排') >= 0 &&
  DIR.indexOf("t.value === 'script'") >= 0 && DIR.indexOf('function scriptHasShots(') >= 0,
  '映射：切点模式要支持「按提示词/剧本分镜」档（下拉项 + change 事件 + 自动检测函数）');
assert.ok(planBody.indexOf('var useScript = isMulti(n) && !!script') >= 0 &&
  planBody.indexOf('body.script = script') >= 0 && planBody.indexOf('body.ai = 1') >= 0 &&
  planBody.indexOf('body.refs = aiRefs') >= 0,
  'doPlan 要在 auto 检测到镜头表或 script 档时发 script；同时带 ai=1 与参考图 refs');
assert.ok(/var wantFill = .*opts\.aiFill.*: aiPlanOn\(\);/.test(planBody) &&
  /if \(wantFill && hasEmpty\)\s*\{\s*return aiFillSegs\(n, \{ onlyEmpty: true/.test(planBody),
  '剧本分镜已有段词时不该再触发「规划后 AI 配词」（否则误弹「每段都已有提示词」）');
const psSrc = slice(DIR, '  function newSeg(', '  function planFreshMeta(');
assert.ok(/prompt:\s*String\(\(s && s\.prompt\) \|\| ''\)/.test(psSrc),
  'newSeg 要保留规划返回的段提示词（空串兜底），否则剧本分镜排完每段词全空');
assert.ok(psSrc.indexOf('shotLabel:') >= 0, 'newSeg 要保留规划返回的 shotLabel');
assert.ok(DIR.indexOf('function planFreshMeta(') >= 0 &&
  DIR.indexOf('return planFreshMeta(hit, s);') >= 0 &&
  DIR.indexOf('return planFreshMeta(keep, s);') >= 0 &&
  DIR.indexOf('return planFreshMeta(exact, s);') >= 0,
  '三处合并（mergeSegments/planMergeSegments exact+重叠继承）都要走 planFreshMeta 覆盖未被手改的段词');
const segFresh = pure.planMergeSegments(
  [{ start: 0, end: 3, prompt: '旧词', shotLabel: '9' },
   { start: 3, end: 5, prompt: '手改词', _promptTouched: true, shotLabel: '8' }],
  [{ start: 0, end: 3, prompt: '新词A', shotLabel: '1' },
   { start: 3, end: 5, prompt: '新词B', shotLabel: '2' }]);
assert.deepStrictEqual([segFresh[0].prompt, segFresh[0].shotLabel], ['新词A', '1'],
  '未手改的旧段要接受新剧本的段提示词与镜头号（时间码相同也要更新）');
assert.deepStrictEqual([segFresh[1].prompt, segFresh[1].shotLabel], ['手改词', '2'],
  '_promptTouched 的手改段词必须保留（不能被重排覆盖），镜头号可更新');
const ns = pure.newSeg(0, { start: 0, end: 3, prompt: '剧本词', shotLabel: '3' });
assert.deepStrictEqual([ns.prompt, ns.shotLabel], ['剧本词', '3'], 'newSeg 直接承载 prompt/shotLabel');


/* ---- 11. 后期 post 内嵌（BGM + 字幕烧入 + 原声策略） ---- */
{
  const postPure = new Function(
    slice(DIR, '  /* 后期 post 契约', '  function defaultBgm(') +
    '\n; return { normalizePost, postOf, mergeLabel };')();
  assert.deepStrictEqual(postPure.normalizePost(null),
    { bgm: null, subtitle: { burn: false, style: 'vertical', speaker_prefix: false },
      audio_policy: 'keep' }, 'post 缺省归一化');
  assert.deepStrictEqual(postPure.normalizePost({
      bgm: { file: '/a/bgm.mp3', volume: 1.7, loop: false, fade_in: -2, fade_out: 99 },
      subtitle: { burn: 1, style: 'nope', speaker_prefix: 1 }, audio_policy: 'loud' }),
    { bgm: { file: '/a/bgm.mp3', volume: 1, loop: false, fade_in: 0, fade_out: 10 },
      subtitle: { burn: true, style: 'vertical', speaker_prefix: true },
      audio_policy: 'keep' }, 'post 越界/非法值钳制');
  assert.strictEqual(postPure.normalizePost({ bgm: { file: '  ' } }).bgm, null,
    'bgm 无 file = null');
  assert.strictEqual(postPure.mergeLabel({}), '只合并成片');
  assert.strictEqual(postPure.mergeLabel({ post: { bgm: { file: '/b.mp3' } } }),
    '合并成片（含BGM）');
  assert.strictEqual(postPure.mergeLabel({ post: { subtitle: { burn: true } } }),
    '合并成片（含字幕）');
  assert.strictEqual(postPure.mergeLabel({ post: {
    bgm: { file: '/b.mp3' }, subtitle: { burn: true } } }), '合并成片（含BGM/字幕）');
  /* applyJob 回填：节点无 post 用 job.post，节点有本地稿不覆盖 */
  const np1 = { id: 'lf_p1', segments: [], images: [] };
  applyJob(np1, { status: 'staged', segments: [], result: null,
    post: { bgm: { file: '/b.mp3', volume: 0.5 },
      subtitle: { burn: true, style: 'horizontal', speaker_prefix: true },
      audio_policy: 'duck' } });
  assert.deepStrictEqual(np1.post.bgm,
    { file: '/b.mp3', volume: 0.5, loop: true, fade_in: 0, fade_out: 0 },
    '节点无 post 时 job.post 回填');
  assert.strictEqual(np1.post.audio_policy, 'duck');
  const localPost = { bgm: null,
    subtitle: { burn: false, style: 'vertical', speaker_prefix: false },
    audio_policy: 'keep' };
  const np2 = { id: 'lf_p2', segments: [], images: [], post: localPost };
  applyJob(np2, { status: 'staged', segments: [], result: null,
    post: { bgm: { file: '/x.mp3' }, subtitle: { burn: true }, audio_policy: 'mute' } });
  assert.strictEqual(np2.post, localPost, '节点已有 post 本地稿优先，不被 job 覆盖');
  /* 表单控件 + 接线 */
  for (const tok of [
    'data-lfd-post-bgm-file', 'data-lfd-post-bgm-upstream', 'data-lfd-post-bgm-path',
    'data-lfd-post-volume', 'data-lfd-post-loop', 'data-lfd-post-fade-in',
    'data-lfd-post-fade-out', 'data-lfd-post-preview', 'data-lfd-post-clear',
    'data-lfd-post-sub-burn', 'data-lfd-post-sub-style', 'data-lfd-post-sub-speaker',
    'data-lfd-post-export-srt', 'data-lfd-post-export-ass', 'data-lfd-post-audio-policy',
    'vertical-large', '竖屏大字', '横屏', '说话人前缀', '原声策略',
    "'/post'", '{ post: postOf(n) }', 'schedulePostSync', 'flushPostSync',
    '/api/longform/assets/upload', "fd.append('files'"
  ]) {
    assert.ok(DIR.indexOf(tok) >= 0, '后期内嵌缺接线：' + tok);
  }
  assert.ok(DIR.indexOf('data-lfd="post-bgm"') < 0 && DIR.indexOf('data-lfd="post-sub"') < 0,
    '旧 BGM/字幕提示按钮要被内嵌表单替换');
  assert.ok(slice(DIR, '  function doMerge(', '  /* ---- 按范围执行')
      .indexOf('{ post: post }') >= 0, 'merge POST body 要带 post');
  assert.ok(slice(DIR, '  function preflightBody(', '  function pfIssueText(')
      .indexOf('post: postOf(n)') >= 0, 'preflight body 要带 post');
  assert.ok(slice(DIR, '  function preflightFp(', '  function preflightBody(')
      .indexOf('postOf(n)') >= 0, 'preflightFp 要纳入 post');
  assert.ok(slice(DIR, '  function rightSig(', '  function bottomSig(')
      .indexOf('postOf(n)') >= 0, 'rightSig 要纳入 post');
  const expBody = slice(DIR, '  function doExport(', '  function doSave(');
  assert.ok(expBody.indexOf("'ass'") >= 0 && expBody.indexOf('&style=') >= 0 &&
    expBody.indexOf('&speaker_prefix=') >= 0, 'ASS 导出要带 style/speaker_prefix query');
  assert.ok(LF.indexOf('post: postOf(n)') >= 0, 'create body 要带 post');
  const CSS = fs.readFileSync(path.join(ROOT, 'static/css/canvas-longform-director.css'), 'utf8');
  for (const tok of ['.lfd-post-sec', '.lfd-post-grid', '.lfd-post-vol', '.lfd-post-path',
    '.lfd-post-preview', '.lfd-post-sel']) {
    assert.ok(CSS.indexOf(tok) >= 0, '后期表单缺样式：' + tok);
  }
}

/* ---- 12. 公共视频/音频引用 + 粘贴剧本分段（2026-12-24） ---- */
{
  probeNodes = [
    { id: 'vid_a', type: 'image', name: '动作参考', finalUrl: '/assets/output/a.mp4',
      images: [{ url: '/assets/output/a.mp4', kind: 'video' }] },
    { id: 'aud_a', type: 'image', name: '音色参考', images: [{ url: '/assets/input/voice.wav', kind: 'audio' }] },
    { id: 'vid_dup', type: 'image', images: [{ url: '/assets/output/a.mp4', kind: 'video' }] }
  ];
  probeH3 = {
    finalImageUrl: function (n) {
      const list = (n.images || []).map(function (i) { return (i && i.url) || i; }).filter(Boolean);
      if (!list.length) return '';
      if (n.finalUrl && list.indexOf(n.finalUrl) >= 0) return n.finalUrl;
      return list[list.length - 1];
    },
    upstreamMedia: function () {
      return { images: [], videos: [{ url: '/assets/output/up.mp4' }],
        audios: [{ url: '/assets/input/voice.wav' }] };
    }
  };
  const lfNode = { id: 'lf1', type: 'longform' };
  assert.deepStrictEqual(pure.sharedMediaRefs(lfNode, 'video'), ['/assets/output/up.mp4'],
    '没自定义时公共视频跟随画布连线');
  lfNode.sharedVideos = ['node:vid_a', '/assets/input/up2.mp4'];
  assert.deepStrictEqual(pure.sharedMediaRefs(lfNode, 'video'),
    ['node:vid_a', '/assets/input/up2.mp4'], '自定义公共视频以 sharedVideos 为准（引用+上传混排）');
  assert.strictEqual(pure.refUrl('node:vid_a'), '/assets/output/a.mp4', '视频节点引用按最终素材解析');
  assert.strictEqual(pure.refUrl('node:aud_a'), '/assets/input/voice.wav', '音频节点引用按最终素材解析');
  assert.strictEqual(pure.refMissing('node:gone'), true, '源节点删除 → 引用失效可识别');
  assert.strictEqual(pure.refMissing('node:vid_a'), false);
  assert.strictEqual(pure.refMissing('/assets/x.mp4'), false, '上传 URL 不是节点引用');
  /* 上游音频唯一对上 aud_a → 转节点引用；视频同素材两个节点 → 保留 URL 不引错 */
  const lf2 = { id: 'lf2', type: 'longform' };
  assert.deepStrictEqual(pure.ensureSharedMediaArr(lf2, 'audio'), ['node:aud_a'],
    '首次改公共音频时把连线清单转成节点引用');
  assert.strictEqual(pure.nodeRefOfMediaUrl('/assets/output/a.mp4', 'video'),
    '/assets/output/a.mp4', '同素材多节点时不张冠李戴');
  probeNodes = []; probeH3 = null;

  const rows = pure.parsePastedScript(
    '镜头1：雨夜街道，女主撑伞走来（5秒）\n镜头2：男主回头\n镜头3：伞下远去', { total: 15 });
  assert.deepStrictEqual(rows.map(r => [r.start, r.end]), [[0, 5], [5, 10], [10, 15]],
    '镜头条目粘贴自动分段（标注时长+均分）');
  assert.ok(rows[0].prompt.indexOf('雨夜街道') >= 0, '段提示词自动填入');
  const tc = pure.parsePastedScript('00:00-00:05 开场\n00:05-00:12 对白\n00:12-00:15 结尾', {});
  assert.deepStrictEqual(tc.map(r => r.duration), [5, 7, 3], '时间码段按码长分段');
  const paras = pure.parsePastedScript('第一场 山门外。\n\n第二场 大殿内。\n\n第三场 御剑离去。', { total: 30 });
  assert.strictEqual(paras.length, 3, '空行分段');
  assert.deepStrictEqual(paras.map(r => r.duration), [10, 10, 10], '按总时长均分');
  const num = pure.parsePastedScript('1. 开场\n2. 冲突\n3. 结局', {});
  assert.deepStrictEqual(num.map(r => r.prompt), ['开场', '冲突', '结局'], '编号列表分段');
  assert.strictEqual(pure.parsePastedScript('', {}).length, 0, '空粘贴不分段');
  for (const tok of ['data-lfd-gmupload', 'gm-pick', 'gm-rm', 'sharedVideos', 'sharedAudios',
    'data-lfd-paste-text', 'paste-apply', '引用不复制']) {
    assert.ok(DIR.indexOf(tok) >= 0, '公共素材/粘贴分段缺接线：' + tok);
  }
  assert.ok(LF.indexOf('sharedMediaRefsOf') >= 0, 'collectInputs 要吃公共视频/音频');
}

/* ---- 13. 原 job 不在本机（导入/复制画布带着原机器 jobId，2026-12-26 云端实测） ----
   现象：云端导入的画布上点子卡「↻ 重烧」/ 父卡「生成」→ 400「找不到长视频任务：<id>」。
   根因：导入保留节点结构（R9），jobId 指向原机器 data/longform/<id>.json；此前 poll 遇 404
   只置 _jobMissing 停轮询、不清绑定，后续 PATCH /run 仍拿死 jobId 打接口。
   口径：isMissingJobError 认错 → forgetJob 摘绑定（导演稿/段状态/成片保留）→ 按稿新建任务。 */
const HELP = slice(LF, '  function isMissingJobError(', '  lf.jobPost = jobPost;');
const RUN_SCOPE = slice(LF, '  function runScope(n, scope) {', '  lf.runScope = runScope;');
let H = null;
{
  let saved = 0;
  const ev = [];
  H = new Function('lf', 'document', 'CustomEvent', 'saveSoon', 'api', 'window',
    HELP + '\n; return { isMissingJobError, forgetJob, jobPost, shapeJobError };')(
    {}, { dispatchEvent: function (e) { ev.push(e); } },
    function (type, init) { return { type: type, detail: init && init.detail }; },
    function () { saved += 1; },
    function () { throw new Error('不该走 api'); }, {});
  assert.strictEqual(H.isMissingJobError(new Error('找不到长视频任务：538b584557fc42fd8f4d2baf747c9d9b')), true);
  assert.strictEqual(H.isMissingJobError('找不到长视频任务：x'), true);
  assert.strictEqual(H.isMissingJobError(new Error('HTTP 500')), false);
  assert.strictEqual(H.isMissingJobError(null), false);

  const segs = [
    { index: 1, segmentId: 'seg_a', status: 'succeeded', videoFile: '/assets/output/a.mp4', prompt: '镜1词' },
    { index: 2, segmentId: 'seg_b', status: 'succeeded', videoFile: '/assets/output/b.mp4', prompt: '镜2词' }
  ];
  const n = { id: 'lf_x', jobId: '538b584557fc42fd8f4d2baf747c9d9b', jobStatus: 'done', jobError: '',
    _lfRunScope: { targets: ['seg_a'] }, segments: segs, jobResult: { url: '/assets/output/final.mp4' } };
  assert.strictEqual(H.forgetJob(n), true, '有绑定时要报摘除成功');
  assert.strictEqual(n.jobId, '');
  assert.strictEqual(n.jobStatus, '');
  assert.strictEqual(n.jobError, '');
  assert.strictEqual(n._lfRunScope, null);
  assert.strictEqual(n._jobMissing, true);
  assert.strictEqual(n.segments, segs, 'forgetJob 不动段表');
  assert.strictEqual(n.segments[0].status, 'succeeded', '已成的段状态保留（子卡仍「已成片/↻ 重烧」）');
  assert.strictEqual(n.segments[0].videoFile, '/assets/output/a.mp4');
  assert.deepStrictEqual(n.jobResult, { url: '/assets/output/final.mp4' }, '已成片保留');
  assert.strictEqual(saved, 1, '摘绑定要落盘');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].type, 'lfd:job');
  assert.deepStrictEqual(ev[0].detail, { nodeId: 'lf_x', job: {} }, '派发空 job 让导演台停轮询/重画');
  const fresh = { id: 'lf_y', segments: [] };
  assert.strictEqual(H.forgetJob(fresh), false, '本来无绑定不派发事件');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(H.forgetJob(null), false);

  const err = new Error('x');
  err.detail = { missing_dependencies: [{ index: 1 }], preflight_blockers: [{ code: 'a' }], quality_warnings: [] };
  H.shapeJobError(err);
  assert.deepStrictEqual(err.missingDependencies, [{ index: 1 }]);
  assert.deepStrictEqual(err.preflight_blockers, [{ code: 'a' }]);
  assert.deepStrictEqual(err.quality_warnings, []);

  /* 接线契约：认错/摘绑定/新建任务三处都得接上，不能只留一个 _jobMissing 标记 */
  for (const tok of ['lf.isMissingJobError = isMissingJobError;', 'lf.forgetJob = forgetJob;',
    'lf.jobPost = jobPost;']) {
    assert.ok(LF.indexOf(tok) >= 0, 'canvas-longform.js 缺导出：' + tok);
  }
  const submitBody = slice(LF, '  function submitJob(', '  function runScope(');
  assert.ok(submitBody.indexOf("jobPost('/api/longform/jobs', body)") >= 0,
    'submitJob 要统一走 jobPost（失败保留 status/detail）');
  assert.ok(submitBody.indexOf('n._jobMissing = false;') >= 0, '提交成功要清 _jobMissing');
  assert.ok(submitBody.indexOf('shapeJobError(e);') >= 0, '提交失败要把 409 的 detail 提到 err 上');
  assert.ok(RUN_SCOPE.indexOf('if (!n.jobId || n._jobMissing) return submitJob(n, { scope: payload });') >= 0,
    'runScope：无 job 或 _jobMissing 时直接按导演稿新建任务');
  assert.ok(RUN_SCOPE.indexOf('if (isMissingJobError(e2)) {') >= 0 &&
    RUN_SCOPE.indexOf('forgetJob(n);') >= 0 &&
    RUN_SCOPE.indexOf('return submitJob(n, { scope: payload });') >= 0,
    'runScope：/run 报找不到长视频任务 → 摘死绑定 + 按同范围重建任务');
  assert.ok(RUN_SCOPE.indexOf('err.detail = data.detail;') >= 0, '409 对象 detail 要整份保留');
  assert.ok(pollBody.indexOf('forgetJob(c);') >= 0 && pollBody.indexOf("String(c.jobId || '') === jid") >= 0 &&
    pollBody.indexOf('c._jobMissing = true') < 0,
    'poll 遇 404 要摘绑定（且只摘发起时的那个 jobId），不能只置标记');
  const runTail = slice(LF, '    window.__lfd.syncAndRun(n);', '    submitJob(n).then(function () {');
  assert.ok(runTail.indexOf('window.__lfd.runPrimary(n)') >= 0,
    '父卡「生成」在无 jobId 但有导演稿时走 runPrimary（带完整段表 + run_scope 新建）');
  assert.ok(execBody.indexOf('execScope(n, scope, _again)') >= 0 &&
    execBody.indexOf('L.isMissingJobError(e)') >= 0 && execBody.indexOf('L.forgetJob(n)') >= 0 &&
    execBody.indexOf('return execScope(n, scope, true);') >= 0,
    'execScope：PATCH/run 报任务不存在 → 摘绑定后重试一次（带完整段表新建任务）');
  const syncBody2 = slice(DIR, '  function syncAndRun(n) {', '  d.syncAndRun = syncAndRun;');
  assert.ok(syncBody2.indexOf('L.isMissingJobError(e)') >= 0 && syncBody2.indexOf('L.forgetJob(n)') >= 0 &&
    syncBody2.indexOf('runPrimary(n);') >= 0,
    'syncAndRun：续跑报任务不存在 → 摘绑定后走 runPrimary 新建任务');
  const saveBody = slice(DIR, '  function doSave(n) {', '  function syncAndRun(n) {');
  assert.ok(saveBody.indexOf('L.isMissingJobError(e)') >= 0 && saveBody.indexOf('L.forgetJob(n)') >= 0 &&
    saveBody.indexOf('这个任务不在这台机器上') >= 0,
    'doSave：PATCH 报任务不存在 → 摘绑定 + 提示「导演稿已存到节点，点生成会按稿新建任务」');
  assert.ok(DIR.indexOf('d.runPrimary = runPrimary;') >= 0 && LF.indexOf('window.__lfd.runPrimary(n)') >= 0,
    'd.runPrimary 要导出（lf.run 调它）');
}

/* 纯 Node 语法校验（整个文件能被解析，不执行） */
new Function(DIR);
new Function(UX);

/* async：runScope 在 /run 400「找不到长视频任务」时回退 submitJob（同范围、稳定段 ID） */
(async function () {
  let fetchCalls = 0;
  let submits = [];
  let forgot = [];
  function res(status, data) {
    return { ok: status >= 200 && status < 300, status: status, json: function () { return Promise.resolve(data); } };
  }
  function mkRunScope(fetchImpl) {
    return new Function('lf', 'submitJob', 'fetch', 'applyJob', 'saveSoon', 'poll',
      'ensureSegIds', 'isMissingJobError', 'forgetJob', RUN_SCOPE + '\n; return runScope;')(
      {}, function (node, o) { submits.push({ node: node, opts: o }); return Promise.resolve({ id: 'newjob' }); },
      fetchImpl, function () {}, function () {}, function () {}, function () {},
      function (e) { return H.isMissingJobError(e); },
      function (node) { forgot.push(node); });
  }
  /* A. 死 jobId → /run 400「找不到长视频任务」→ 摘绑定 + 同范围新建任务 */
  const nA = { id: 'lf_a', jobId: '538b584557fc42fd8f4d2baf747c9d9b', jobStatus: 'done',
    segments: [{ index: 1, segmentId: 'seg_a', status: 'succeeded', videoFile: '/assets/output/a.mp4' }] };
  const runA = mkRunScope(function () {
    fetchCalls += 1;
    return Promise.resolve(res(400, { detail: '找不到长视频任务：538b584557fc42fd8f4d2baf747c9d9b' }));
  });
  const outA = await runA(nA, { mode: 'selected', segment_ids: ['seg_a'], merge_when_ready: true });
  assert.strictEqual(fetchCalls, 1, '先按原 job 打 /run 发现不在本机');
  assert.strictEqual(forgot.length, 1);
  assert.strictEqual(forgot[0], nA, '要摘原节点的死绑定');
  assert.strictEqual(submits.length, 1);
  assert.deepStrictEqual(submits[0].opts.scope, {
    mode: 'selected', segment_ids: ['seg_a'], include_dependencies: false,
    merge_when_ready: true, request_id: submits[0].opts.scope.request_id
  }, '回退新建仍带同一范围（只重烧目标段、自动合并）');
  assert.strictEqual(nA.segments[0].status, 'succeeded', '回退不清已成的段');
  assert.deepStrictEqual(outA, { id: 'newjob' });
  /* B. 节点已无 jobId → 不碰 /run，直接新建 */
  fetchCalls = 0; submits = []; forgot = [];
  const nB = { id: 'lf_b', jobId: '', segments: [{ index: 1, segmentId: 'seg_a' }] };
  const runB = mkRunScope(function () { fetchCalls += 1; return Promise.resolve(res(500, {})); });
  await runB(nB, { mode: 'selected', segment_ids: ['seg_a'] });
  assert.strictEqual(fetchCalls, 0, '无 jobId 不该再打 /run');
  assert.strictEqual(submits.length, 1);
  assert.strictEqual(forgot.length, 0);
  /* C. _jobMissing 标记（poll 已摘）→ 同样直接新建 */
  fetchCalls = 0; submits = []; forgot = [];
  const nC = { id: 'lf_c', jobId: 'deadjob', _jobMissing: true, segments: [{ index: 1, segmentId: 'seg_a' }] };
  const runC = mkRunScope(function () { fetchCalls += 1; return Promise.resolve(res(500, {})); });
  await runC(nC, { mode: 'all', segment_ids: ['seg_a', 'seg_b'] });
  assert.strictEqual(fetchCalls, 0, '_jobMissing 为真时不再拿死 jobId 打 /run');
  assert.strictEqual(submits.length, 1);
  assert.deepStrictEqual(submits[0].opts.scope.segment_ids, ['seg_a', 'seg_b']);
  /* D. 409 缺锚点前置（对象 detail）：抛错带 missingDependencies + 整份 detail，不摘绑定不新建 */
  fetchCalls = 0; submits = []; forgot = [];
  const nD = { id: 'lf_d', jobId: 'okjob', segments: [{ index: 1, segmentId: 'seg_a' }] };
  const runD = mkRunScope(function () {
    return Promise.resolve(res(409, { detail: { message: '缺锚点前置成片',
      missing_dependencies: [{ index: 1, segmentId: 'seg_a' }] } }));
  });
  let errD = null;
  try { await runD(nD, { mode: 'selected', segment_ids: ['seg_a'], include_dependencies: true }); } catch (e) { errD = e; }
  assert.ok(errD && errD.status === 409 && errD.message === '缺锚点前置成片');
  assert.deepStrictEqual(errD.missingDependencies, [{ index: 1, segmentId: 'seg_a' }]);
  assert.ok(errD.detail && errD.detail.missing_dependencies, '409 对象 detail 要整份留在 err 上');
  assert.strictEqual(forgot.length, 0, '缺前置不是任务丢失：不许摘绑定');
  assert.strictEqual(submits.length, 0);
  /* E. 其它 500：原样抛错，不摘绑定不新建 */
  submits = []; forgot = [];
  const nE = { id: 'lf_e', jobId: 'okjob2', segments: [{ index: 1, segmentId: 'seg_a' }] };
  const runE = mkRunScope(function () { return Promise.resolve(res(500, { detail: '服务器内部错误' })); });
  let errE = null;
  try { await runE(nE, { mode: 'selected', segment_ids: ['seg_a'] }); } catch (e) { errE = e; }
  assert.ok(errE && errE.message === '服务器内部错误');
  assert.strictEqual(forgot.length, 0);
  assert.strictEqual(submits.length, 0);

  const audioNode = { id: 'lf_master', segments: [], _audioDuration: 24 };
  applyJob(audioNode, { status: 'done', audio_mode: 'drive', audio: { duration: 25 }, segments: [] });
  assert.strictEqual(audioNode._audioDuration, 25, '驱动母带显示真实音频时长，不能沿用旧多参总时长');
  console.log('probe_longform_director: 13 组断言全部通过');
})().catch(function (e) {
  console.error(e && e.stack || e);
  process.exitCode = 1;
});
