# -*- coding: utf-8 -*-
"""导入工作流时的两项登记能力：自动适配面板、接进来就体检一次（标准库，离线，秒级）。

锁三件事：
  ① 叶子本身：登记后按名字调用、参数原样透传；没人登记抛 LookupError；登记的是晚绑定 ——
     patch 原模块属性时钩子跟着变；
  ② workflow_import 确实走这两个钩子（不是自己偷偷 import）；
  ③ 没人登记时导入照常成功：体检为空、自动适配留一条说明，不抛异常。

运行：python -m unittest tests.test_import_hooks
"""
from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import import_hooks, workflow_import  # noqa: E402

WF = {
    "1": {"class_type": "UNETLoader",
          "inputs": {"unet_name": "fake.safetensors", "weight_dtype": "default"}},
    "2": {"class_type": "CLIPLoader",
          "inputs": {"clip_name": "fake.safetensors", "type": "stable_diffusion"}},
    "20": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": "a cat"}},
    "3": {"class_type": "EmptyLatentImage",
          "inputs": {"width": 512, "height": 288, "batch_size": 1}},
    "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": ["20", 0]}},
    "4": {"class_type": "KSampler",
          "inputs": {"seed": 7, "steps": 8, "cfg": 6.5, "sampler_name": "euler",
                     "scheduler": "normal", "denoise": 1.0, "model": ["1", 0],
                     "positive": ["5", 0], "negative": ["5", 0], "latent_image": ["3", 0]}},
    "9": {"class_type": "SaveImage", "inputs": {"images": ["4", 0], "filename_prefix": "t"}},
}


class _Hooks(unittest.TestCase):
    """每个用例从「没人登记」开始，结束还原。"""

    def setUp(self) -> None:
        self._saved = dict(import_hooks._HOOKS)
        import_hooks._HOOKS.clear()
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        import_hooks._HOOKS.clear()
        import_hooks._HOOKS.update(self._saved)


class LeafTests(_Hooks):
    def test_call_passes_args_and_kwargs(self):
        seen = []
        import_hooks.bind("health_check", lambda *a, **k: seen.append((a, k)) or {"ok": True})
        self.assertEqual(import_hooks.call("health_check", "m1", save=True), {"ok": True})
        self.assertEqual(seen, [(("m1",), {"save": True})])

    def test_unregistered_raises_lookup_error(self):
        with self.assertRaises(LookupError):
            import_hooks.call("autopanel", {})

    def test_binding_is_late(self):
        class Provider:
            @staticmethod
            def run(value):
                return value * 2

        import_hooks.bind("autopanel", lambda value: Provider.run(value))
        self.assertEqual(import_hooks.call("autopanel", 3), 6)
        with mock.patch.object(Provider, "run", staticmethod(lambda value: value * 3)):
            self.assertEqual(import_hooks.call("autopanel", 3), 9)


class ImportTests(_Hooks):
    """真跑一次 import_workflow：写到临时目录，目录读写与执行端都替掉。"""

    def setUp(self) -> None:
        super().setUp()
        self.tmp = Path(tempfile.mkdtemp(prefix="import_hooks_test_"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.rows: list = []
        patches = [
            mock.patch.object(workflow_import, "IMPORT_DIR", self.tmp / "imported"),
            mock.patch.object(workflow_import, "TRASH_DIR", self.tmp / "imported" / ".trash"),
            mock.patch.object(workflow_import, "_catalog_read", return_value={"models": []}),
            mock.patch.object(workflow_import, "_catalog_write", side_effect=self.rows.append),
            mock.patch.object(workflow_import.comfy, "object_info",
                              side_effect=RuntimeError("离线")),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_import(self) -> dict:
        return workflow_import.import_workflow(WF, model_id="hook-case", title="钩子用例",
                                               name="hook-case", auto_design=True, overwrite=True)

    def test_hooks_are_used(self):
        seen = []

        def autopanel(workflow, meta, profile, cfg):
            seen.append(("autopanel", workflow, meta, profile))
            return {"contract": cfg, "warnings": ["fake"], "stats": {"open": 1}}

        def health_check(model_id, **kw):
            seen.append(("health_check", model_id, kw))
            return {"ok": True}

        import_hooks.bind("autopanel", autopanel)
        import_hooks.bind("health_check", health_check)
        out = self.run_import()
        self.assertEqual([row[0] for row in seen], ["autopanel", "health_check"])
        self.assertEqual(seen[0][2], {"workflow": "imported/hook-case.json"})
        self.assertEqual(seen[1][1], out["model"]["id"])
        self.assertEqual(seen[1][2], {"save": True, "allow_network": False})
        self.assertEqual(out["health"], {"ok": True})
        self.assertEqual(out["auto"], {"open": 1})
        self.assertIn("fake", out["notes"])

    def test_import_succeeds_without_registration(self):
        out = self.run_import()
        self.assertEqual(out["health"], {})
        self.assertIsNone(out["auto"])
        self.assertTrue(any("自动适配面板失败" in note for note in out["notes"]), out["notes"])
        self.assertTrue((self.tmp / "imported" / "hook-case.json").is_file())
        self.assertEqual([row.get("id") for row in self.rows[-1]], [out["model"]["id"]])


if __name__ == "__main__":
    unittest.main(verbosity=2)
