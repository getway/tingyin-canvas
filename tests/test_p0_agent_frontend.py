# -*- coding: utf-8 -*-
"""P0-4 / P0-5 前端侧回归（2026-12-18 审查）：

- 设置页助手测试：测表单钉的型号（不是 model_options[0]），表单 dirty
  先保存再测，结果文案明说型号并原样带出 reason / warning / stages；
- 画布上下文：截断口径与界面文案共用 CTX_LIMIT 一个常量，多选进上下文，
  节点 ≤30 发 brief 清单、超过提示 node.list，截断带标记且结构先行；
- temperature：0 保留，空回落草稿/默认，不许再被 `|| 0.7` 改掉；
- notice 事件：流式处理接住 {"type":"notice"}，独立成块展示，
  不进 textOf（历史正文），不污染回喂模型的上下文。

静态断言锁接线；有 node 时再用 vm 真跑 buildContext / pushNotice 验行为。
"""
import pathlib
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


class SettingsAgentTestTests(unittest.TestCase):
    def setUp(self):
        self.js = read("static/js/settings-modal.js")

    def test_model_comes_from_pinned_not_catalog_head(self):
        body = self.js.split("async function testAgent", 1)[1][:900]
        self.assertIn("String((a.models || [])[0] || '')", body,
                      "列表行测试应测用户钉的 models[0]")
        self.assertNotIn("model_options", body,
                         "测试型号不许再取候选清单 model_options[0]")
        self.assertIn("return agModelTokens()[0] || ''", self.js,
                      "表单测试应测型号框钉的第一个")

    def test_dirty_form_saves_before_testing(self):
        body = self.js.split("async function testCurrentAgent", 1)[1][:1200]
        self.assertIn("agFormDirty()", body)
        self.assertLess(body.index("saveAgent(true)"), body.index("testAgent("),
                        "dirty 时必须先保存再测")
        self.assertIn("if (!await saveAgent(true)) return;", body,
                      "保存失败不许拿旧配置接着测")

    def test_result_text_names_model_and_keeps_backend_detail(self):
        self.assertIn("function agTestText(out, model, emptyLabel)", self.js)
        self.assertIn("'连接正常 · 型号 '", self.js)
        self.assertIn("'连不上（型号 '", self.js)
        for token in ("out.reason", "out.warning", "out.stages"):
            self.assertIn(token, self.js, "后端字段不许被吞：" + token)


class CanvasContextTests(unittest.TestCase):
    def setUp(self):
        self.js = read("static/js/canvas-agent.js")

    def test_single_limit_constant_drives_truncation_and_copy(self):
        self.assertIn("const CTX_LIMIT = 12000;", self.js)
        self.assertIn("${CTX_LIMIT / 1000}k 字会被截断", self.js,
                      "界面文案必须读同一常量")
        ctx = self.js.split("function buildContext()", 1)[1][:4200]
        self.assertNotIn("slice(0, 3000)", ctx,
                         "旧的 3000 无声截断不许回来")
        self.assertNotIn("超过 12k 字", self.js, "文案不许再写死第二份口径")

    def test_multi_select_and_node_brief_enter_context(self):
        body = self.js.split("function buildContext()", 1)[1][:4200]
        self.assertIn("multiSelectedIds()", body)
        self.assertIn("window.__msel", self.js)
        self.assertIn("【多选节点】共", body)
        self.assertIn("nodes.length <= CTX_NODE_LIST_MAX", body)
        self.assertIn("node.list(query,type,limit)", body,
                      "超过上限不发清单时要明说可用 node.list")
        self.assertIn("提示词已截断", body, "截断必须带标记")
        # 结构（上下游/模型）排在提示词正文之前拼，截断只截正文
        self.assertLess(body.index("选中节点上游"), body.index("选中节点提示词"))

    def test_temperature_zero_survives(self):
        self.assertNotIn("Number(val('temperature')) || 0.7", self.js,
                         "0 不许再被 || 0.7 改掉")
        body = self.js.split("temperature: (() => {", 1)[1][:500]
        self.assertIn("raw !== ''", body, "空才回落，'0' 要保留")
        self.assertIn("state.draft.temperature", body,
                      "无温度输入框时回落草稿现值，别每次保存打回默认")


class NoticeEventTests(unittest.TestCase):
    def setUp(self):
        self.js = read("static/js/canvas-agent.js")

    def test_notice_event_is_handled_and_rendered(self):
        self.assertIn("obj.type === 'notice'", self.js)
        self.assertIn("pushNotice(msg, obj.text)", self.js)
        self.assertIn("kind: 'notice'", self.js)
        self.assertIn('class="ag-note"', self.js, "notice 要可见展示")

    def test_notice_stays_out_of_history_text(self):
        # textOf 只读 kind==='text'，thinkOf 只读 kind==='think'：
        # notice 两边都不进，落盘/回喂读的正是这两条。
        self.assertIn("filter((b) => b.kind === 'text')", self.js)
        self.assertIn("filter((b) => b.kind === 'think')", self.js)


@unittest.skipUnless(shutil.which("node"), "本机没有 node")
class CanvasContextBehaviorTests(unittest.TestCase):
    def test_build_context_and_notice_in_vm(self):
        script = r"""
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(process.argv[1], 'utf8');
function run(nodes, selId, multi) {
  const sandbox = { console, setTimeout, clearTimeout, setInterval,
    clearInterval, requestAnimationFrame: (f) => f(),
    localStorage: { getItem: () => '{}', setItem() {} },
    location: { pathname: '/other', href: 'http://x/other', origin: 'http://x' },
    document: { readyState: 'complete', addEventListener() {},
      querySelector: () => null, querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({ style: {}, dataset: {},
        classList: { add() {}, toggle() {} } }),
      head: { appendChild() {} }, body: { appendChild() {} } },
    navigator: {}, crypto: {} };
  sandbox.window = sandbox;
  sandbox.window.TingyinDOM = { esc: (s) => String(s == null ? '' : s) };
  sandbox.window.__h3 = { state: { canvas: { title: 'T' }, nodes,
      connections: [{ from: 'n1', to: 'n0' }, { from: 'n0', to: 'n2' }],
      selId },
    imageModels: [{ key: 'm-a', default: true }],
    nodeTitle: (n) => n.title };
  sandbox.window.__msel = { selection: () => multi };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const a = sandbox.window.__agent;
  a.state.canvasId = 'c1';
  return a;
}
const few = Array.from({ length: 5 }, (_, i) => ({ id: 'n' + i,
  type: 'image', title: '节点' + i, x: 0, y: 0,
  prompt: i === 0 ? '长'.repeat(20000) : 'p' + i, imageModel: 'm-a' }));
let a = run(few, 'n0', ['n1', 'n2', 'n3']);
let ctx = a.buildContext();
assert.ok(ctx.length <= a.CTX_LIMIT, '总长超预算: ' + ctx.length);
assert.ok(ctx.includes('【多选节点】共 3 个'), '多选没进上下文');
assert.ok(ctx.includes('- n3 [image] 节点3'), '多选清单缺 id/类型/标题');
assert.ok(ctx.includes('【节点清单】共 5 个'), '≤30 应发 brief 清单');
assert.ok(ctx.includes('选中节点上游：n1；下游：n2'), '上下游被截没了');
assert.ok(ctx.includes('选中节点模型：m-a'), '模型信息被截没了');
assert.ok(ctx.includes('提示词已截断'), '截断没带标记');

const many = Array.from({ length: 40 }, (_, i) => ({ id: 'n' + i,
  type: 'image', title: '节点' + i, x: 0, y: 0, prompt: 'p' }));
a = run(many, '', Array.from({ length: 35 }, (_, i) => 'n' + i));
ctx = a.buildContext();
assert.ok(ctx.length <= a.CTX_LIMIT, '大画布总长超预算: ' + ctx.length);
assert.ok(ctx.includes('超过 30 个不随每轮重发'), '>30 不该发全量清单');
assert.ok(ctx.includes('node.list'), '没提示可用 node.list');
assert.ok(ctx.includes('多选清单已截断：共 35 个'), '多选截断要报总数');

const msg = { id: 'm1', role: 'assistant',
  blocks: [{ kind: 'text', text: 'hi' }] };
a.pushNotice(msg, 'tools 已降级');
a.pushNotice(msg, 'tools 已降级');
assert.strictEqual(msg.blocks.length, 2, '重复 notice 应去重');
assert.strictEqual(a.textOf(msg), 'hi', 'notice 进了历史正文');
assert.ok(a.msgBodyHtml(msg, 0).includes('ag-note'), 'notice 没渲染出来');
console.log('p0 agent frontend vm OK');
"""
        proc = subprocess.run(
            ["node", "-e", script, str(ROOT / "static/js/canvas-agent.js")],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


if __name__ == "__main__":
    unittest.main()
