/* 简版导演台：模式真值、长描述保留与生成范围语义。 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const events = {};
const recipes = [{ id: 'multi', audio_required: false }, { id: 'drive', audio_required: true }];
const ctx = { document: { addEventListener: (name, fn) => { events[name] = fn; } },
  window: { __lfdUx: { compose: { labels: { 'tail-frame': '连续衔接', 'hard-cut': '独立切镜' } } },
    TingyinDOM: { esc: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;') },
    __longform: { recipeList: recipes, recipeOf: () => recipes[0] } } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../static/js/canvas-longform-simple-shots.js'), 'utf8'), ctx);
const S = ctx.window.__lfdUx.simpleShots;
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks++; }
const D = { sel: 0, doneCount: n => n.segments.filter(s => s.videoFile).length,
  totalOf: () => 16, isPaused: () => false, segRefs: () => [], segDur: s => s.end - s.start,
  outUrl: file => '/assets/output/' + file, thumb: url => url,
  statusLabelOf: () => '待生成', statusClsOf: () => '', refsSecHtml: () => '' };
const n = { segments: [{ start: 0, end: 8, videoFile: 'old.mp4' }, { start: 8, end: 16 }] };
let html = S.modePickerHtml(n, D, false);
ok(html.includes('value="rec:multi" selected'), '老节点显示推导出的真实配方，不能暗选清单第一项');
html = S.modePickerHtml({ recipeId: 'missing' }, D, false);
ok(html.includes('selected disabled>请选择创作方式'), '目录缺失时不冒充可用模式');
html = S.modePickerHtml({ recipeId: 'drive' }, D, true);
ok(html.includes('value="rec:drive" selected') && html.includes('disabled'), '运行期间显示正确模式且不能改');
html = S.modePickerHtml({ firstWorkflow: 'custom/task' }, D, false);
ok(html.includes('value="wf:custom/task" selected'), '自定义模型仍如实显示');
const prompt = 'subject_definitions\n人物A\nsummary\n会议室对话\ndetailed_description\n<d>[Chinese]我回来了。</d>\n<d>[Chinese]我回来了。</d>';
const seg = { prompt };
html = S.promptEditorHtml(seg, 1, false);
ok(html.includes('<details') && html.includes('本镜台词') && html.includes('我回来了。'), '台词由提示词提取，按需展开');
ok(html.indexOf('<textarea') < html.indexOf('<details') && html.includes('本镜提示词'), '结构化提示词始终直接编辑');
for (const file of ['static/h3.html', 'static/js/canvas-longform-simple.js', 'static/js/canvas-longform-director.js']) {
  ok(!/longform-recorder|recorder\.triggerHtml|data-lfr=/.test(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')), '无录制功能 ' + file);
}
ok(seg.prompt === prompt && html.includes('&lt;d>'), '全文不丢失、不改写，标记不会作为 HTML 执行');
html = S.promptEditorHtml({ prompt: '女生缓慢转身。' }, 0, false);
ok(!html.includes('<details') && html.includes('女生缓慢转身。'), '普通短描述直接可编辑');
html = S.runHtml(n, D, false);
ok(html.includes('data-lfd="rerun" data-idx="0"') && html.includes('重新生成本镜'), '默认生成只指向当前镜头');
ok(/<details[^>]*>[\s\S]*补齐未完成（1 镜）[\s\S]*全部重新生成（2 镜）/.test(html), '全片操作收进批量菜单并展示影响数量');
ok(/disabled[^>]*>合并成片/.test(html), '未补齐全部片段不能误合并');
n._lfRunScope = { targets: ['one'] };
html = S.runHtml(n, D, true);
ok(html.includes('本次生成 1 镜'), '运行范围按本次选择计数');
n.continuityEnabled = false;
html = S.stripHtml(n, D, false);
ok(html.includes('>独立</button>') && !html.includes('>衔接</button>'), '全局关闭衔接时镜头条不假显示连续');
html = S.inspectorHtml(n, D, false, { rewriting: {} });
ok(html.includes('value="hard-cut" selected'), '首镜显示独立切镜');
console.log('PASS ' + checks + ' 简版导演台语义检查');
