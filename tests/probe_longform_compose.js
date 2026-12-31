/* 一键分镜行为探针：真实控制器 + 假 API；不读用户素材，不调用外部模型。 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../static/js/canvas-longform-compose.js'), 'utf8');
let checks = 0;
function ok(value, msg) { assert.ok(value, msg); checks++; }
function fixture(opts = {}) {
  const calls = [], n = { id: 'test', prompt: '人物走到窗边微笑', totalSeconds: 24, targetSeconds: 8,
    segments: [{ segmentId: 'seg_a', prompt: '旧镜头', start: 0, end: 8 }] };
  const D = { h3Prompt: x => x.prompt || '', sharedImgs: x => x.sharedImages || [],
    sharedMediaRefs: (x, k) => x[k === 'audio' ? 'sharedAudios' : 'sharedVideos'] || [],
    refMissing: r => r === 'missing', refName: r => '素材' + r, refUrl: r => '/assets/input/' + r,
    totalOf: x => x.totalSeconds || 15, needsAudio: x => !!x.drive,
    isActiveStatus: s => s === 'running', isPaused: x => x.jobStatus === 'paused',
    saveSoon: () => {}, forceRender: () => {},
    applyRestory: x => { x._restoryBackup = { segments: x.segments }; x.segments = D.restory.segments; D.restory = null; } };
  const out = { segments: [{ start: 0, end: 12, duration: 12, prompt: '新镜头1', seam: 'hard-cut' },
    { start: 12, end: 24, duration: 12, prompt: '新镜头2', seam: 'tail-frame' }], notes: [], fidelity: { ok: true } };
  const context = { window: { __lfdUx: {}, TingyinAPI: { json: async (url, method, body) => {
    assert.equal(method, 'POST'); calls.push({ url, body });
    if (opts.request) return opts.request(url, body, out);
    return url.endsWith('audio-segment') ? { duration: 25, segments: [{ start: 0, end: 8 }, { start: 8, end: 16 }, { start: 16, end: 25 }] } : out;
  } } } };
  vm.runInNewContext(source, context);
  return { n, D, C: context.window.__lfdUx.compose, calls };
}
async function main() {
  {
    const { n, D, C, calls } = fixture();
    const old = n.segments;
    await C.plan(n, D);
    ok(n.segments === old, '预览不得覆盖导演稿');
    ok(calls.length === 1 && calls[0].url === '/api/longform/restoryboard', '剧本一次调用保真分镜');
    ok(calls[0].body.prompt === n.prompt && calls[0].body.max_segment_seconds === 8.5, '原剧本与合法段长进入请求');
    C.apply(n, D); ok(n.segments !== old, '确认后才采用预览');
  }
  {
    const { n, D, C, calls } = fixture();
    n.prompt = ''; n.boardSource = 'images'; n.sharedImages = ['a.png', 'b.png']; n.boardImage = 'b.png';
    await C.plan(n, D);
    ok(calls[0].body.prompt.includes('<Picture 2>'), '指定图以实际编号传入');
    ok(calls[0].body.refs[0].url.endsWith('a.png') && calls[0].body.refs[1].url.endsWith('b.png'), '不改变图片编号顺序');
  }
  {
    const { n, D, C, calls } = fixture();
    n.boardSource = 'music'; n.sharedAudios = ['a.wav', 'b.wav']; n.boardMusic = 'b.wav';
    await C.plan(n, D);
    ok(calls[0].url.endsWith('audio-segment') && calls[0].body.url.endsWith('b.wav'), '选择的音乐先分析');
    ok(calls[1].body.total_seconds === 25 && calls[1].body.audio_text.includes('8.00–16.00') && calls[1].body.audio_text.includes('<Audio 2>'), '选定音频的真实时长、气口区间与编号传入分镜');
    ok(n.totalSeconds === 24, '预览前不改变原时长');
  }
  {
    const { n, D, C, calls } = fixture();
    n.drive = true; n.sharedAudios = ['drive.wav'];
    await C.plan(n, D);
    ok(calls[1].body.audio_text.includes('驱动音频全程对口型'), '数字人口型仍使用驱动音频时长');
  }
  {
    const { n, D, C, calls } = fixture();
    D.selectedAiModel = () => ({ provider: 'configured-agent', model: 'configured-model' });
    await C.plan(n, D);
    ok(calls[0].body.provider === 'configured-agent' && calls[0].body.model === 'configured-model', '分镜复用当前选择的 AI 模型');
  }
  for (const type of ['locked', 'running', 'paused']) {
    const { n, D, C, calls } = fixture();
    if (type === 'locked') n.segments[0].editLocked = true; else n.jobStatus = type;
    await assert.rejects(C.plan(n, D)); ok(calls.length === 0, type + ' 无调用、无覆盖');
  }
  for (const type of ['script', 'music', 'images']) {
    const { n, D, C } = fixture(); n.prompt = ''; n.boardSource = type;
    await assert.rejects(C.plan(n, D)); checks++;
  }
  {
    const { n, D, C } = fixture();
    await C.plan(n, D); n.segments[0].prompt = '用户新改动';
    assert.throws(() => C.apply(n, D), /过期/); ok(n.segments[0].prompt === '用户新改动', '过期预览不得覆盖新稿');
  }
  {
    let finish;
    const { n, D, C } = fixture({ request: () => new Promise(resolve => { finish = resolve; }) });
    const req = C.plan(n, D); await Promise.resolve(); await Promise.resolve();
    n.sharedImages = ['changed.png']; finish({ segments: [{ prompt: '旧结果' }] });
    await assert.rejects(req, /已改变/); ok(!D.restory, '请求期间素材变化时丢弃旧结果');
  }
  {
    const { n, D, C } = fixture({ request: () => { throw new Error('音频解码失败'); } });
    n.boardSource = 'music'; n.sharedAudios = ['music.wav'];
    await assert.rejects(C.plan(n, D), /解码失败/); ok(!D.restory && n.segments[0].prompt === '旧镜头', '分析失败保留原稿');
  }
  {
    const { n, D, C } = fixture(); n.boardSeam = 'hard-cut';
    await C.plan(n, D); ok(D.restory.segments.every(s => s.seam === 'hard-cut' && !s.anchor), '独立切镜偏好落到每个镜头');
  }
  {
    const { n, D, C } = fixture(); n.boardSeam = 'tail-frame';
    await C.plan(n, D); ok(!D.restory.segments[0].anchor && D.restory.segments[1].anchor, '首镜不衔接，后镜接续');
    n.continuityEnabled = false;
    await C.plan(n, D); C.apply(n, D);
    ok(n.continuityEnabled === true && n._restoryBackup.continuityEnabled === false, '应用时启用全局衔接并保留可回退值');
  }
  {
    const { n, D, C } = fixture(); await C.plan(n, D); n.prompt = '另一份稿';
    D.restory = { segments: [{ prompt: '来自专业版的新预览' }] }; C.apply(n, D);
    ok(n.segments[0].prompt === '来自专业版的新预览', '已取消的简版预览不阻止专业版新预览');
  }
  {
    const { n, D, C, calls } = fixture();
    n.targetSeconds = 20;
    await C.plan(n, D);
    ok(calls[0].body.max_segment_seconds === 20.5, '大于 12s 的目标段长不再被 12.5s 截断');
    ok(calls[0].body.audio_mode === 'condition', '多参生视频传入 condition 模式');
    ok(calls[0].body.audio_text.includes('分段越少越好'), '自动分镜携带少分段抗劣化约束');
  }
  {
    const { n, D, C, calls } = fixture();
    n.drive = true; n.sharedAudios = ['drive.wav'];
    await C.plan(n, D);
    ok(calls[1].body.audio_mode === 'drive', '数字人对口型传入 drive 模式');
  }
  console.log('PASS ' + checks + ' 自动分镜行为检查');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
