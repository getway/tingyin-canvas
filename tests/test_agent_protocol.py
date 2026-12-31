# -*- coding: utf-8 -*-
"""AI 助手工具协议的流式切片器（app/agent_protocol.py）。

这一层唯一的难点是**流式边界**：围栏是三个反引号，模型一次吐一个字符时它会被
切在最难受的位置。线上所有「工具卡片时有时无 / 正文少一段 / 卡片里是半截 JSON」
的故障，根因都是这里没扛住边界。
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.agent_protocol import (  # noqa: E402
    ToolStreamParser, brief_of, label_of, result_digest,
)

TOOL = '```agent-tool\n{"tool": "node.create", "args": {"node_type": "video"}}\n```'
SAMPLE = "先建一个节点。\n\n" + TOOL + "\n\n建好了。"


def run(chunks: list[str]) -> tuple[str, list[dict], list[dict]]:
    parser = ToolStreamParser()
    events: list[dict] = []
    for chunk in chunks:
        events.extend(parser.feed(chunk))
    events.extend(parser.close())
    text = "".join(str(e.get("delta") or "") for e in events if e.get("type") == "text")
    steps = [e for e in events if e.get("type") == "step"]
    return text, steps, events


class AgentProtocolTest(unittest.TestCase):
    def test_single_chunk_splits_text_and_step(self):
        text, steps, _ = run([SAMPLE])
        self.assertEqual(len(steps), 1)
        self.assertEqual(steps[0]["tool"], "node.create")
        self.assertEqual(steps[0]["label"], "新建节点")
        # 工具块不能留在正文里，否则界面上会同时出现卡片和一坨花括号
        self.assertNotIn("agent-tool", text)
        self.assertIn("先建一个节点", text)
        self.assertIn("建好了", text)

    def test_char_by_char_matches_single_chunk(self):
        """逐字符喂必须和一次喂完全一致——这是整层最重要的不变式。"""
        one = run([SAMPLE])
        many = run(list(SAMPLE))
        self.assertEqual(one[0], many[0], "逐字符喂出来的正文不一样")
        self.assertEqual(len(one[1]), len(many[1]))
        self.assertEqual(one[1][0]["tool"], many[1][0]["tool"])
        self.assertEqual(one[1][0]["args"], many[1][0]["args"])

    def test_plain_code_block_passes_through(self):
        src = '看这段：\n```json\n{"a": 1}\n```\n完。'
        text, steps, _ = run([src])
        self.assertEqual(steps, [], "普通代码块被误判成工具调用")
        self.assertIn("```json", text)
        self.assertIn('{"a": 1}', text)

    def test_json_fenced_tool_calls_become_steps(self):
        """2026-11-23 现场：deepseek-chat 把工具写进 ```json 代码块，
        解析器只认 agent-tool → 前端把花括号原样贴出来，工具一次都没跑。"""
        src = ('我先读画布概况。\n'
               '```json\n{"tool": "canvas.stats", "args": {}}\n```\n'
               '```json\n{"tool": "node.get", "args": {"node_id": "H3-C09"}}\n```\n'
               '读完再说。')
        text, steps, _ = run([src])
        self.assertEqual([s["tool"] for s in steps], ["canvas.stats", "node.get"])
        self.assertEqual(steps[1]["args"], {"node_id": "H3-C09"})
        self.assertNotIn('"tool"', text, "工具 JSON 还留在正文里")
        self.assertIn("我先读画布概况", text)
        self.assertIn("读完再说", text)
        one, many = run([src]), run(list(src))
        self.assertEqual(one[0], many[0], "逐字符喂与整段喂的正文不一致")
        self.assertEqual([s["tool"] for s in one[1]], [s["tool"] for s in many[1]])

    def test_bare_fence_alias_is_normalized(self):
        _, steps, _ = run(['```\n{"tool": "node_get", "args": {"node_id": "x"}}\n```'])
        self.assertEqual(len(steps), 1)
        self.assertEqual(steps[0]["tool"], "node.get")

    def test_unknown_tool_in_json_fence_stays_text(self):
        """举例用的 JSON 不是动作：别把用户/模型的一段示例变成失败卡片。"""
        src = '示例：```json\n{"tool": "foo", "args": {}}\n``` 结束'
        text, steps, _ = run([src])
        self.assertEqual(steps, [])
        self.assertIn('{"tool": "foo"', text)

    def test_unclosed_json_fence_returns_to_text(self):
        text, steps, _ = run(['说话\n```json\n{"tool": "node.get"'])
        self.assertEqual(steps, [])
        self.assertIn('{"tool": "node.get"', text)
        self.assertIn("说话", text)

    def test_protocol_doc_native_or_fence_not_dual(self):
        """协议说明按有无 native tools 二选一，不再发条件式 dual 版。"""
        from app import agent_protocol as proto
        groups = {"node.get": "read", "ui.ask": "read"}
        native = proto.protocol_doc(groups, native=True)
        self.assertIn("函数调用", native)
        self.assertIn("node_get", native)
        self.assertIn("ui_ask", native)
        self.assertNotIn("只**输出", native)
        self.assertNotIn("若已作为函数", native)
        fence = proto.protocol_doc(groups, native=False)
        self.assertIn("```agent-tool", fence)
        self.assertIn("node.get", fence)
        self.assertNotIn("node_get(", fence)
        # 旧 dual 参数兼容：按 native 处理，不再产生条件式说明
        self.assertEqual(proto.protocol_doc(groups, dual=True), native)

    def test_bad_json_becomes_bad_step_and_keeps_text(self):
        src = '开始\n```agent-tool\n{"tool": "node.get", "args": {\n```\n结束'
        text, steps, _ = run([src])
        self.assertEqual(len(steps), 1)
        self.assertTrue(steps[0].get("bad"), steps)
        self.assertEqual(steps[0]["tool"], "")
        self.assertIn("开始", text)
        self.assertIn("结束", text)

    def test_alias_normalized_to_protocol_name(self):
        src = '```agent-tool\n{"tool": "create_node", "args": {}}\n```'
        _, steps, _ = run([src])
        self.assertEqual(steps[0]["tool"], "node.create")

    def test_unclosed_block_at_eof_is_reported(self):
        """流被掐断（用户点了停止）时不能悄悄吞掉半截块。"""
        text, steps, _ = run(['说话\n```agent-tool\n{"tool": "node.get"'])
        self.assertEqual(len(steps), 1)
        self.assertTrue(steps[0].get("bad"))
        self.assertIn("说话", text)

    def test_multiple_steps_keep_order(self):
        src = (SAMPLE + "\n```agent-tool\n" '{"tool": "node.generate", "args": {}}'
               + "\n```\n收尾")
        _, steps, _ = run([src])
        self.assertEqual([s["tool"] for s in steps], ["node.create", "node.generate"])
        self.assertEqual([s["index"] for s in steps], [1, 2])

    def test_brief_and_label_never_raise(self):
        """模型给的 args 什么形状都可能：摘要层不许抛，否则整条流会断。"""
        for args in ({}, {"nodes": "不是数组"}, {"node_ids": None}, {"text": 123},
                     {"params": "x"}, {"shots": 7}):
            for name in ("node.move", "node.copy", "node.set_params",
                         "flow.batch", "prompt.set", "未知工具"):
                self.assertIsInstance(brief_of(name, args), str)
        self.assertEqual(label_of("node.get"), "读取节点")
        self.assertEqual(label_of("没这个工具"), "没这个工具")

    def test_result_digest_is_human_readable(self):
        text = result_digest([
            {"tool": "node.create", "ok": True, "summary": "新节点 「镜头 1」，类型 video"},
            {"tool": "node.move", "ok": False, "summary": "找不到节点 n9"},
        ])
        self.assertIn("1. 新建节点 · 成功", text)
        self.assertIn("2. 移动节点 · 失败", text)
        # 回灌给模型的是摘要，不是 JSON：留 {} 就说明又把原样数据贴回去了
        self.assertNotIn("{", text)
        self.assertEqual(result_digest([]), "")

    def test_long_data_keeps_head_and_tail(self):
        """长数据留头留尾并写清省略了多少字：只留头会把结尾的游标 / 结论切掉。"""
        text = result_digest(
            [{"tool": "node.get", "ok": True, "summary": "读到 C01",
              "data": {"prompt": "头" * 400 + "尾" * 400}}], step_budget=200)
        self.assertIn("已省略", text)
        self.assertIn("头", text)
        self.assertIn("尾", text)
        self.assertIn("节选", text)


# 全角竖线包裹的那套文本工具格式（实测「DeepSeek 接口 / deepseek-flash」）。
# 字面量里一个全角竖线容易看成两个，所以用常量拼，测试和实现同源。
BAR = "\uff5c\uff5c"
DSML = "<" + BAR + "DSML" + BAR
CLOSE = "</" + BAR + "DSML" + BAR
DSML_SAMPLE = (
    "好的，我先查一下。\n"
    + DSML + " calls>\n"
    + DSML + ' invoke name="node.get">\n'
    + DSML + ' parameter name="node_id">a-1' + CLOSE + " parameter>\n"
    + DSML + ' parameter name="limit">3' + CLOSE + " parameter>\n"
    + CLOSE + " invoke>\n"
    + CLOSE + " calls>\n"
    + "拿到了。"
)


class DsmlToolFormatTest(unittest.TestCase):
    """模型不回 tool_calls、把调用写成尖括号标签流进正文时的兜底。

    线上表现：界面上出现一屏 `<｜｜DSML｜｜invoke ...>`，工具一步没执行，
    模型下一轮还说「没拿到结果」——用户看到的是「助手光说不动」。
    """

    def test_parses_one_call_with_typed_args(self):
        text, steps, _ = run([DSML_SAMPLE])
        self.assertEqual([s["tool"] for s in steps], ["node.get"])
        self.assertEqual(steps[0]["args"], {"node_id": "a-1", "limit": 3})
        # 标记不许漏进正文
        self.assertNotIn("DSML", text)
        self.assertIn("我先查一下", text)
        self.assertIn("拿到了", text)

    def test_char_by_char_matches_whole(self):
        """逐字符喂和整段喂必须一模一样：这是这一层唯一的难点。"""
        whole = run([DSML_SAMPLE])
        drip = run(list(DSML_SAMPLE))
        self.assertEqual(whole[0].replace("\n", ""), drip[0].replace("\n", ""))
        self.assertEqual([s["tool"] for s in whole[1]], [s["tool"] for s in drip[1]])
        self.assertEqual(whole[1][0]["args"], drip[1][0]["args"])

    def test_two_calls_in_one_block(self):
        src = (DSML + " calls>\n"
               + DSML + ' invoke name="node.get">\n' + CLOSE + " invoke>\n"
               + DSML + ' invoke name="canvas.stats">\n' + CLOSE + " invoke>\n"
               + CLOSE + " calls>")
        _, steps, _ = run([src])
        self.assertEqual([s["tool"] for s in steps], ["node.get", "canvas.stats"])
        self.assertEqual([s["index"] for s in steps], [1, 2])

    def test_invoke_without_outer_calls_is_accepted(self):
        """实测有的模型省掉外层 calls，只发一条 invoke。"""
        src = DSML + ' invoke name="canvas.stats">\n' + CLOSE + " invoke>"
        _, steps, _ = run([src])
        self.assertEqual([s["tool"] for s in steps], ["canvas.stats"])

    def test_text_mentioning_the_format_is_left_alone(self):
        """正文里只是「提到」这种写法，不该变成一步工具。"""
        src = "这种写法是 " + DSML + " 分隔的，不是围栏。"
        text, steps, events = run([src])
        self.assertEqual(steps, [])
        self.assertFalse([e for e in events if e.get("type") == "error"])
        self.assertIn("分隔的", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
