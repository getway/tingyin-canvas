"""存量工具产物补写 `promptless`：判据从哪来、补哪一类、不许猜。

2026-12-13 用户截图：老画布上那张放大出来的 4096 卡下面还顶着提示词框，问
「存量的需要人工改吗」。结论是页面自己补 —— 本文件锁住这条补写的口径：

1. 「哪些应用不吃提示词」只能来自后端 `needs_prompt === false`（`tool-links` 候选），
   前端不许另立一份名单；
2. 「这个节点是哪次任务产出的」只能来自任务账本（`node_id` ↔ `model_id`）；
3. 只补没标的、查不到不猜、只补不删。
"""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class ToolResultFlagsTests(unittest.TestCase):
    def setUp(self):
        self.js = (ROOT / "static/js/canvas-tool-flags.js").read_text(encoding="utf-8")
        self.links = (ROOT / "static/js/tool-links.js").read_text(encoding="utf-8")
        self.html = (ROOT / "static/h3.html").read_text(encoding="utf-8")
        self.dock = (ROOT / "static/js/canvas-node-dock.js").read_text(encoding="utf-8")

    def test_script_ships_after_tool_links(self):
        self.assertIn("canvas-tool-flags.js", self.html, "画布页没挂补写脚本")
        self.assertLess(self.html.index("tool-links.js"),
                        self.html.index("canvas-tool-flags.js"),
                        "补写要读 __toolLinks.promptlessIds()，必须排在它后面")
        baseline = (ROOT / "static/js/h3-canvas.js").read_text(encoding="utf-8")
        self.assertNotIn("tool-flags", baseline, "补写进了基线（R3：补丁层不许动基线）")

    def test_promptless_set_comes_from_the_backend(self):
        """判据唯一来源：tool-links 候选上的 needs_prompt，不在前端拼名单。"""
        self.assertIn("function promptlessIds()", self.links)
        self.assertIn("c.needs_prompt === false", self.links)
        self.assertIn("promptlessIds: promptlessIds", self.links)
        self.assertIn("__toolLinks.promptlessIds", self.js)
        # 判据代码里不许出现应用名/型号名（注释里讲来历可以，逻辑里不行）
        code = re.sub(r"/\*.*?\*/", "", self.js, flags=re.S)
        code = re.sub(r"^\s*//.*$", "", code, flags=re.M)
        for bad in ("upscale", "VOSR2", "SeedVR2", "Kandinsky", "超分", "放大"):
            self.assertNotIn(bad, code, "补写逻辑里出现了应用名/型号名：" + bad)

    def test_node_to_model_comes_from_the_task_ledger(self):
        self.assertIn("/api/task-center/tasks", self.js)
        self.assertIn("node_id", self.js)
        self.assertIn("model_id", self.js)
        self.assertIn("&offset=", self.js, "账本 limit 上限 100，必须翻页（`limit=500` 只会回来 100）")

    def test_only_fills_missing_flag_and_never_deletes(self):
        # 只碰「账本说是工具产物」或「本来就标了 promptless」的节点，其余一个字段不动
        self.assertIn("if (!tool && !n.promptless) return;", self.js)
        self.assertIn("if (!n.promptless) { n.promptless = true; changed = true; }", self.js)
        self.assertIn("if (state.mapComplete)", self.js,
                      "账本没翻完不许把节点记成「查过了」，否则一次接口抖动就永久漏补")
        self.assertNotIn("delete n.promptless", self.js)
        # 标题截断只走 __mt.shortLabel（唯一实现），别在补写里另抄一份 24
        self.assertIn("__mt", self.js)
        self.assertIn("shortLabel", self.js)
        self.assertIn("shortLabel: shortLabel", (ROOT / "static/js/canvas-media-tools.js").read_text(encoding="utf-8"))

    def test_hit_lists_only_nodes_that_really_changed(self):
        """命中清单会触发 `scheduleSave`，而这个函数每 1.5 秒跑一次。

        2026-12-13 用户截图：顶栏「未保存 / 已同步」一直来回跳、画布每 2 秒一次 PUT。
        原因是把「已经补过 flag 的节点」也算成命中 → 每轮都存一次盘。这条钉住：只有
        真改了字段（补 flag / 补标题）才进 hit。回归探针 `scripts/cdp_save_poll_check.py`。
        """
        self.assertIn("var changed = false;", self.js)
        self.assertIn("if (changed) hit.push(n.id);", self.js)
        self.assertNotIn("touched[n.id] = true; hit.push(n.id);", self.js,
                         "已补过的节点又被算成命中：存盘会跟着 1.5 秒一轮，顶栏文案来回跳")
        # 存盘也只能挂在「这一轮真有变化」的分支里
        self.assertIn("if (hit.length) {", self.js)

    def test_restricts_to_current_canvas_and_saves(self):
        """补写只落在当前这一本上，补完要落盘（否则刷新又变回来）。"""
        self.assertIn("function canvasReady()", self.js)
        self.assertIn("s.canvas && s.canvas.id", self.js)
        self.assertIn("scheduleSave", self.js)
        # 只补「有产物、不是占位卡、不是工具节点」
        for token in ("n.pending", "hasResult(n)", "isTool(n)"):
            self.assertIn(token, self.js, "待补清单少了过滤条件：" + token)

    def test_dock_and_panel_both_read_the_flag(self):
        self.assertIn("return isToolNode(n) || !!(n && n.promptless);", self.dock)
        self.assertIn("setHidden(wrap, promptless)", self.dock)
        self.assertIn("if (cur && promptlessNode(cur)", self.dock)


if __name__ == "__main__":
    unittest.main()
