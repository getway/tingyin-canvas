# -*- coding: utf-8 -*-
"""导入结构门禁自身的用例（标准库，离线，秒级）。

锁三件事：
  ① 建模口径：`from . import 子模块` 不算依赖父包，`from . import 父包里的名字` 才算；
     模块顶层的 if / try 里的 import 算顶层边，函数体里的才算延迟导入。
  ② 仓库现状必须过门禁（`scripts/import_lint.py --check`）。
  ③ 下沉的叶子模块不许长出反向依赖：只能 import 配置与同层叶子。

运行：python -m unittest tests.test_import_lint
"""
from __future__ import annotations

import importlib.util
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def _load_lint():
    spec = importlib.util.spec_from_file_location("import_lint_under_test",
                                                  ROOT / "scripts" / "import_lint.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


LINT = _load_lint()

# 叶子模块 → 它允许 import 的 app 内模块。新增叶子或要加依赖时改这里，并写清理由。
LEAVES = {
    "app.workflow_paths": {"app.config"},
    "app.plugin_base": set(),
    "app.exec_contract": {"app.config", "app.node_secrets", "app.plugin_base"},
    "app.plugin_v2_rules": {"app.config", "app.plugin_base"},
    "app.plugin_registry": {"app.config", "app.diag", "app.plugin_base"},
    "app.workflow_request": {"app.workflow_slots", "app.workflow_spec"},
    "app.agent_kinds": set(),
    "app.tool_links_slots": set(),
    "app.url_kinds": set(),
    "app.comfy_shell": set(),
    "app.import_hooks": set(),
    "app.health_last_run": set(),
    "app.canvas_index": {"app.config", "app.diag"},
    "app.instance_lock": {"app.config", "app.procutil"},
}

# 基线里允许保留的「撑环延迟边」：现在是空的 —— 这类边一条都不许再留。
# 真要留一条（比如外部模块必须互相调用），改这里的同时在 AGENTS §21.1 写清原因。
ALLOWED_BASELINE_EDGES: set = set()


class ModelTests(unittest.TestCase):
    """在临时目录里搭几棵小树，验建模口径。"""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="import_lint_test_"))
        self._old_app = LINT.APP
        LINT.APP = self.tmp / "app"
        (LINT.APP / "p").mkdir(parents=True)

    def tearDown(self) -> None:
        LINT.APP = self._old_app
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, rel: str, text: str) -> None:
        path = LINT.APP / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def graphs(self):
        return LINT.build_graphs(LINT.scan_modules())

    def test_submodule_import_is_not_a_parent_edge(self):
        self.write("__init__.py", "")
        self.write("p/__init__.py", "from . import sub\n")
        self.write("p/sub.py", "from . import leaf\n")
        self.write("p/leaf.py", "")
        top, deferred = self.graphs()
        self.assertEqual(top["app.p"], {"app.p.sub"})
        self.assertEqual(top["app.p.sub"], {"app.p.leaf"})
        self.assertEqual(LINT.sccs(top), [])

    def test_parent_namespace_name_is_a_parent_edge(self):
        self.write("__init__.py", "")
        self.write("p/__init__.py", "from . import sub\nNAME = 1\n")
        self.write("p/sub.py", "from . import NAME\n")      # 不是子模块 → 依赖父包
        top, _ = self.graphs()
        self.assertIn("app.p", top["app.p.sub"])
        groups = LINT.sccs(top)
        self.assertEqual([sorted(g) for g in groups], [["app.p", "app.p.sub"]])

    def test_function_level_import_is_deferred(self):
        self.write("__init__.py", "")
        self.write("a.py", "def f():\n    from . import b\n    return b\n")
        self.write("b.py", "from . import a\n")
        top, deferred = self.graphs()
        self.assertEqual(top["app.a"], set())
        self.assertEqual([row["to"] for row in deferred["app.a"]], ["app.b"])
        self.assertEqual(LINT.sccs(top), [])
        self.assertIn("app.a", LINT.reachable("app.b", top))

    def test_module_level_conditional_import_is_top_level(self):
        self.write("__init__.py", "")
        self.write("a.py", "try:\n    from . import b\nexcept ImportError:\n    b = None\n")
        self.write("b.py", "")
        top, deferred = self.graphs()
        self.assertEqual(top["app.a"], {"app.b"})
        self.assertEqual(deferred["app.a"], [])


class GateTests(unittest.TestCase):
    def test_repo_passes_gate(self):
        now = LINT.measure()
        self.assertEqual(LINT.compare(now, LINT.load_baseline()), [])
        self.assertEqual(now["top_cycles"], [], "顶层导入图必须无环")
        base = LINT.load_baseline()
        self.assertLessEqual(now["backward_count"], int(base.get("backward_count", 0) or 0),
                             "逆序延迟边只许减少")

    def test_baseline_edges_are_the_documented_ones(self):
        base = LINT.load_baseline()
        edges = {(row["from"], row["to"]) for row in base.get("cycle_edges", [])}
        self.assertLessEqual(edges, ALLOWED_BASELINE_EDGES,
                             "新增「暂不拆」的边要同时改这条用例与 AGENTS §21")
        self.assertEqual(base.get("top_cycles", []), [], "基线里不许有顶层环")

    def test_leaf_modules_only_import_leaves(self):
        top, _ = LINT.build_graphs(LINT.scan_modules())
        for name, allowed in LEAVES.items():
            self.assertIn(name, top, "叶子模块不见了：" + name)
            self.assertLessEqual(top[name], allowed, f"{name} 长出了反向依赖：{sorted(top[name] - allowed)}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
