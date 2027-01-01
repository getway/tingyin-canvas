/* 画布按类型默认工作流的前端探针（node tests/probe_canvas_defaults.js）。
 *
 * 从 h3-canvas.js 原样切出 applyImageTools / defaultImageModel / defaultEditImageModel /
 * noteDefault 执行，不复制实现：
 *   1. 目录里的 edit_default 要落成画布清单的 defaultEdit
 *   2. 编辑默认按 defaultEdit 选，不被第一条编辑工具抢走
 *   3. 换过模型后 noteDefault 把该类型默认标记同步过去（下个新建节点立刻用新默认）
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'h3-canvas.js'), 'utf8');
function slice(startMark, endMark) {
  const from = src.indexOf(startMark);
  const to = src.indexOf(endMark, from + startMark.length);
  if (from < 0 || to < 0) throw new Error('源码里找不到 ' + startMark + ' … ' + endMark);
  return src.slice(from, to);
}

const models = [];
const apply = new Function('IMAGE_MODELS', 'rows',
  slice('function applyImageTools', 'async function syncImageTools')
  + '\n return applyImageTools(rows);');
const rows = [
  { id: 'a/t2i', key: 't2i-a', name: '文生图 A', workflow: 'w/t2i.json', modes: ['t2i'],
    needs_source: false, default: true, runnable: true },
  { id: 'a/t2i2', key: 't2i-b', name: '文生图 B', workflow: 'w/t2i2.json', modes: ['t2i'],
    needs_source: false, default: false, runnable: true },
  { id: 'a/edit1', key: 'edit-a', name: '编辑 A', workflow: 'w/e1.json', modes: ['edit'],
    needs_source: true, default: false, edit_default: false, runnable: true },
  { id: 'a/edit2', key: 'edit-b', name: '编辑 B', workflow: 'w/e2.json', modes: ['edit'],
    needs_source: true, default: false, edit_default: true, runnable: true }
];
assert.strictEqual(apply(models, rows), true);
assert.strictEqual(models[3].defaultEdit, true, 'edit_default 要落成画布清单的 defaultEdit');

const defs = new Function('IMAGE_MODELS', 'VIDEO_TPL', 'VOICE_TPL',
  slice('const isEditModel', 'function resolvedOf')
  + '\n return { defaultImageModel, defaultEditImageModel, noteDefault,'
  + ' vget: function () { return VIDEO_TPL; } };')(models, '', '');

assert.strictEqual(defs.defaultImageModel().key, 't2i-a');
assert.strictEqual(defs.defaultEditImageModel().key, 'edit-b', '编辑默认跟注册表 i2i 默认走');
defs.noteDefault('i2i', 'a/edit1', '');
assert.strictEqual(defs.defaultEditImageModel().key, 'edit-a', '换过编辑模型，编辑默认跟着换');
assert.strictEqual(defs.defaultImageModel().key, 't2i-a', '改编辑默认不该动到文生图默认');
defs.noteDefault('t2i', 'a/t2i2', '');
assert.strictEqual(defs.defaultImageModel().key, 't2i-b', '换过文生图模型，文生图默认跟着换');
defs.noteDefault('omniVideo', '', 'w/video.json');
assert.strictEqual(defs.vget(), 'w/video.json', '视频默认模板跟着改');

console.log('probe_canvas_defaults: ok');
