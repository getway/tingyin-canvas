/* 旧画布 {{Mixed N}} 编号口径探针（node tests/probe_libtv_mixed_ref.js）。
 *
 * 从 static/js/h3-canvas.js 原样切出逻辑段执行，不复制实现（复制就会漂）：
 *   libtvMixedEntry / mediaKindOf / localRefIndex / legacyRefTarget
 *   promptTokens / promptRefNormalize
 *
 * 钉的是 2026-12-07 用户截图那条：4 图 + 2 音频的节点，正文写 {{Mixed 5}} /
 * {{Mixed 6}}，界面报「P5 P6 缺 2 份」。libtv 的 Mixed 编的是本节点全部素材的
 * 序号（图在前、音频在后），这两条其实是 A1 / A2 —— 判据只能来自导入时带下来的
 * libtv.refTokens，不能写死任何编号。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const FILE = path.join(__dirname, '..', 'static', 'js', 'h3-canvas.js');
const src = fs.readFileSync(FILE, 'utf8');

function slice(startMark, endMark) {
  const from = src.indexOf(startMark);
  const to = src.indexOf(endMark, from + startMark.length);
  if (from < 0 || to < 0) throw new Error('源码里找不到 ' + startMark + ' … ' + endMark);
  return src.slice(from, to);
}

const CODE = [
  slice('const MEDIA_KIND_OF = {', 'function refLackCount('),
  slice('const PROMPT_TOKEN_RE =', 'function serializePromptNode('),
  /* 别名表 + promptRefNormalize 在同一段里（中间只隔一句注释） */
  slice('const PROMPT_REF_ALIAS = {', '/* 「H3 转换」开关')
].join('\n');

/* 拼出一个最小环境：连线表由用例给，转换开关恒开（关位不解析旧写法，与本次无关） */
function boot(upstream) {
  const body = CODE + '\n;return { promptTokens, promptRefNormalize, legacyRefTarget };';
  return new Function('upstreamRefList', 'refConvertOn', body)(
    () => upstream,
    () => true
  );
}

const img = id => ({ url: '/assets/output/' + id + '.png', kind: 'image', srcId: id });
const aud = id => ({ url: '/assets/output/' + id + '.wav', kind: 'audio', srcId: id });

/* 与画布上「视频节点 29」同构：4 图 + 2 音频，refTokens 按 libtv 口径编号 */
const BOOK = {
  '{{image 1}}': { nodeId: 'i1', mediaType: '' },
  '{{image 2}}': { nodeId: 'i2', mediaType: '' },
  '{{image 3}}': { nodeId: 'i3', mediaType: '' },
  '{{image 4}}': { nodeId: 'i4', mediaType: '' },
  '{{audio 1}}': { nodeId: 'a1', label: '杨氏音频' },
  '{{audio 2}}': { nodeId: 'a2', label: '王大头' },
  '{{mixed 1}}': { nodeId: 'i1', mediaType: 'image' },
  '{{mixed 2}}': { nodeId: 'i2', mediaType: 'image' },
  '{{mixed 3}}': { nodeId: 'i3', mediaType: 'image' },
  '{{mixed 4}}': { nodeId: 'i4', mediaType: 'image' },
  '{{mixed 5}}': { nodeId: 'a1', mediaType: 'audio' },
  '{{mixed 6}}': { nodeId: 'a2', mediaType: 'audio' }
};
const MEDIA = ['i1', 'i2', 'i3', 'i4', 'a1', 'a2'];
const upstreamAll = MEDIA.map(id => (id[0] === 'a' ? aud(id) : img(id)));
const node = { id: 'v1', libtv: { refTokens: BOOK } };

/* 1) 4 图 + 2 音频：Mixed 5/6 解析成 A1/A2，不是 P5/P6 */
{
  const H = boot(upstreamAll);
  const text = '{{Mixed 1}} 尾帧\n{{Mixed 2}} 环境\n{{Mixed 3}} 王大头\n'
    + '{{Mixed 4}} 杨氏\n{{Mixed 5}} 杨氏音频\n{{Mixed 6}} 王大头音频';
  const refs = H.promptTokens(text, node).filter(t => t.text == null).map(t => t.ref + t.idx);
  assert.deepStrictEqual(refs, ['picture1', 'picture2', 'picture3', 'picture4', 'audio1', 'audio2'],
    'Mixed 5/6 应该落在音频上，实际：' + refs.join(','));

  const out = H.promptRefNormalize(text, node);
  assert.ok(out.includes('<Audio 1>') && out.includes('<Audio 2>'),
    '提交给引擎的文案要写成 <Audio N>：' + out);
  assert.ok(!/<Picture [56]>/.test(out), '不能把音频写成 <Picture 5/6>：' + out);
  assert.ok(out.indexOf('Mixed') < 0, '转换后不该残留旧写法：' + out);
}

/* 2) 改过连线：音频节点被删了 → 退回 libtv 编号，调用方按「缺」处理（不崩、不乱指） */
{
  const H = boot([img('i1'), img('i2'), img('i3'), img('i4')]);
  const t = H.legacyRefTarget(node, 'mixed', 5);
  assert.deepStrictEqual(t, { kind: 'audio', idx: 5 },
    '素材不在了也要保持 audio 类型（缺就是缺，不能错落到第 5 张图）');
  const out = H.promptRefNormalize('看 {{Mixed 5}}', node);
  assert.ok(out.includes('<Audio 5>'), '缺素材时仍按音频类型输出：' + out);
}

/* 3) 手写的老画布没有 refTokens：老口径一个字都不能变（Mixed = 第 N 张图） */
{
  const H = boot(upstreamAll);
  const plain = { id: 'v2' };
  const refs = H.promptTokens('{{Mixed 5}}', plain).filter(t => t.text == null);
  assert.deepStrictEqual(refs.map(t => t.ref + t.idx), ['picture5'],
    '没有 libtv 数据时维持老行为');
  assert.ok(H.promptRefNormalize('{{Mixed 5}}', plain).includes('<Picture 5>'));
  assert.ok(H.promptRefNormalize('{{Mixed 5}}').includes('<Picture 5>'),
    '不给节点（纯文本入口）也要维持老行为');
}

/* 4) mixed 指向视频：按 <Video k> 出，不是 <Picture k> */
{
  const book = { '{{mixed 1}}': { nodeId: 'v9', mediaType: 'video' } };
  const H = boot([{ url: '/assets/output/v9.mp4', kind: 'video', srcId: 'v9' }]);
  const t = H.legacyRefTarget({ id: 'v3', libtv: { refTokens: book } }, 'mixed', 1);
  assert.deepStrictEqual(t, { kind: 'video', idx: 1 });
}

/* 5) 类型大小写/空白不该影响判定（导入数据是外部来的，写法不受我们控制） */
{
  const book = { '{{  Mixed 2 }}': { nodeId: 'a1', mediaType: 'Audio' } };
  const H = boot(upstreamAll);
  const t = H.legacyRefTarget({ id: 'v4', libtv: { refTokens: book } }, 'mixed', 2);
  assert.deepStrictEqual(t, { kind: 'audio', idx: 1 });
}

console.log('probe_libtv_mixed_ref: ok');
