# -*- coding: utf-8 -*-
"""版本与扩展能力门的离线用例（标准库 unittest）。

单主干时代：开源版 = 纯主干（无 internal 级扩展），内部版 = 主干 + internal 级本地扩展。
本文件只测主干自己的版本/能力门契约，不依赖任何具体私有扩展。
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

TEMP_ROOT = Path(tempfile.mkdtemp(prefix="edition_test_"))
os.environ["SIMPLE_HOME"] = str(TEMP_ROOT)
os.environ["SIMPLE_DATA_DIR"] = str(TEMP_ROOT / "data")
os.environ["SIMPLE_EXT_DISABLE"] = "1"

from app import edition, ext  # noqa: E402
from app.ext.sdk import FeatureSpec  # noqa: E402


class EditionContractTests(unittest.TestCase):
    def setUp(self):
        ext.registry.reset()
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        if cfg.exists():
            cfg.unlink()

    def tearDown(self):
        ext.registry.reset()

    def test_open_trunk_defaults_to_open_pack(self):
        self.assertFalse(edition.internal())
        self.assertEqual(edition.mark()["kind"], "open")
        self.assertFalse(edition.available("nonexistent"))
        self.assertFalse(edition.available("doubao"))

    def test_internal_catalog_keeps_entry_without_implementation(self):
        """开源/云端版没装扩展时仍留豆包入口，标「内部版专享」并给出打赏获取方式。"""
        row = edition.features()["doubao"]
        self.assertFalse(row["available"])
        self.assertEqual(row["label"], "豆包")
        self.assertEqual(row["tag"], "本机浏览器")
        self.assertIn("内部版专享", row["how"]["note"])
        self.assertIn("打赏用户", row["how"]["note"])
        self.assertTrue(row["how"]["contact"])
        self.assertEqual(edition.gate("doubao")["available"], False)

    def test_baseline_cannot_be_unlocked_by_config(self):
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"features": {"doubao": {"enabled": True}}}), encoding="utf-8")
        self.assertFalse(edition.available("doubao"))
        self.assertFalse(edition.features()["doubao"]["available"])

    def test_loaded_extension_overrides_baseline(self):
        ext.registry._features["doubao"] = FeatureSpec(
            ext_id="doubao", name="doubao", label="豆包·扩展", tag="本机浏览器",
            summary="s", detail="d",
        )
        row = edition.features()["doubao"]
        self.assertTrue(row["available"])
        self.assertEqual(row["label"], "豆包·扩展")
        self.assertEqual(row["how"], {})

    def test_preview_is_never_gated(self):
        self.assertNotIn("preview", edition.features())
        self.assertTrue((ROOT / "app" / "preview_inject.py").is_file())
        self.assertTrue((ROOT / "static" / "js" / "canvas-gen-preview.js").is_file())

    def test_config_cannot_open_missing_feature(self):
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"features": {"demo": {"enabled": True}}}), encoding="utf-8")
        self.assertFalse(edition.available("demo"))

    def test_config_can_close_loaded_feature(self):
        ext.registry._features["demo"] = FeatureSpec(
            ext_id="demo", name="demo", label="Demo", tag="测试", summary="s", detail="d",
        )
        self.assertTrue(edition.available("demo"))
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"features": {"demo": {"enabled": False}}}), encoding="utf-8")
        self.assertFalse(edition.available("demo"))
        row = edition.features()["demo"]
        self.assertFalse(row["available"])
        self.assertTrue(row["how"].get("contact"))

    def test_broken_config_is_ignored(self):
        ext.registry._features["demo"] = FeatureSpec(
            ext_id="demo", name="demo", label="Demo", tag="测试", summary="s", detail="d",
        )
        cfg = TEMP_ROOT / "data" / edition.FILE_NAME
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text("{ bad json", encoding="utf-8")
        self.assertTrue(edition.available("demo"))


if __name__ == "__main__":
    try:
        unittest.main()
    finally:
        shutil.rmtree(TEMP_ROOT, ignore_errors=True)
