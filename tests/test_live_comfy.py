# -*- coding: utf-8 -*-
"""真实 ComfyUI 门禁：模板依赖 + （可选）真跑一张图。

为什么不是 test_core 里那种测法
------------------------------
`tests/fake_comfy.py` 是假货：它回答「请求发得对不对」，回答不了「这台机器上真能跑」。
2026-12-01 的 Krea2 事故就是假货全绿、真机撞墙 —— 目录里那条模型 11-15 就退役了，
前端仍拿它当默认，用户点生成才看到「目录里没有」。所以这里连真的 `/object_info`，
把每个内置模板的 class_type 与权重名（含占位符映射到的真实文件）逐个核对。

真跑一张图要占 GPU 几十秒到几分钟，默认关；要跑就显式开：

    COMFY_LIVE_GEN=1    python -m unittest tests.test_live_comfy -v   # 真跑一张
    COMFY_LIVE_EFFECT=1 python -m unittest tests.test_live_comfy -v   # 真跑横/竖两张，验产物

ComfyUI 没起时整类跳过（不是失败）—— 本机没装 ComfyUI 的机器也该能跑单测，
但**发版门禁**（scripts/release_check.py）会把它记为 skip 并提示先起 ComfyUI。

命令行等价物：`python scripts/live_comfy_check.py [--gen]`
"""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for extra in (ROOT, ROOT / "scripts"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

import live_comfy_check as live  # noqa: E402


class CatalogMatrixTests(unittest.TestCase):
    """不需要 ComfyUI：目录默认值与「改了尺寸会不会落到工作流」必须成立。"""

    def test_default_and_size_matrix(self):
        result = live.check_catalog_matrix()
        self.assertTrue(result["ok"], "矩阵失败：\n" + "\n".join(result["problems"]))
        self.assertEqual(len(result["default"]), 1,
                         f"图片默认工具应唯一，实际 {result['default']}")
        self.assertTrue(any(r["status"] == "ok" for r in result["models"]),
                         "没有任何图片工具通过尺寸矩阵，门禁等于没测")


class LiveComfyTests(unittest.TestCase):
    """对着真 ComfyUI 体检内置模板。"""

    info: dict = {}

    @classmethod
    def setUpClass(cls) -> None:
        base = live.comfy_url()
        try:
            cls.info = live.object_info(base, timeout=20)
        except Exception as exc:  # noqa: BLE001 - 连不上就整类跳过，不算失败
            raise unittest.SkipTest(f"ComfyUI 不可达（{base}）：{exc}")
        cls.base = base

    def test_every_builtin_template_resolves(self):
        """每个内置模板的节点与权重都在这台机器上；缺哪个点名报出来。"""
        mapping = live.model_mapping()
        rows = live.templates(include_imported=False)
        self.assertTrue(rows, "没找到任何内置模板")
        bad: list[str] = []
        for name, graph in rows:
            for problem in live.check_graph(name, graph, self.info, mapping):
                bad.append(f"{name}: {problem}")
        self.assertEqual(bad, [], "模板在这台 ComfyUI 上跑不起来：\n" + "\n".join(bad[:20]))

    def test_object_info_covers_core_classes(self):
        """连的是 ComfyUI 而不是别的什么服务：核心节点必须在。"""
        for class_type in ("UNETLoader", "CLIPLoader", "VAELoader", "KSampler"):
            self.assertIn(class_type, self.info, f"object_info 里没有 {class_type}")

    @unittest.skipUnless(os.environ.get("COMFY_LIVE_GEN") == "1",
                         "真跑图要占 GPU：设 COMFY_LIVE_GEN=1 才跑")
    def test_default_image_tool_really_generates(self):
        """走画布那条链路真跑一张：组参数 → 提交 → 等结果 → 产物能下载。"""
        result = live.run_generation(self.base, tool="", timeout=420)
        self.assertTrue(result.get("ok"), result.get("detail") or result)
        self.assertGreater(int(result.get("bytes") or 0), 1024, "产物太小，不像一张图")

    @unittest.skipUnless(os.environ.get("COMFY_LIVE_EFFECT") == "1",
                         "横竖两次真跑要占 GPU：设 COMFY_LIVE_EFFECT=1 才跑")
    def test_two_shapes_really_change_output(self):
        """同样提示词和种子，只换画幅：产物像素必须跟着换，且不是纯色。"""
        result = live.check_effect(self.base, "", 420)
        self.assertTrue(result["ok"], "生成效果失败：\n" + "\n".join(result["problems"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
