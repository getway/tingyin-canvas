# -*- coding: utf-8 -*-
"""上下文窗口的来源顺序（agent_context）。

契约：**型号名只出现在数据里**（`workflows/_spec/model_windows.json`），`app/` 里
不许有厂商/型号名字面量；窗口解析顺序是 模型行声明 → 窗口表 → 表里的 default。
用例锁的是这条顺序与「表可热改」，不是某个具体数字。

运行：
  python tests/test_agent_windows.py
"""
from __future__ import annotations

import json
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import agent_context as ac  # noqa: E402
from app import config, provider_store  # noqa: E402


class WindowTableTests(unittest.TestCase):
    def setUp(self):
        ac._CACHE.clear()

    def test_spec_file_ships_with_repo(self):
        path = ac.windows_path()
        self.assertTrue(path.exists(), "窗口表必须随仓库走（发布集含 workflows/_spec/）")
        doc = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(doc.get("schema"), ac.SCHEMA)
        self.assertGreater(len(doc.get("families") or []), 0)

    def test_table_order_is_the_priority(self):
        """长片段排前面：gpt-4 不许把 gpt-4.1 吃掉（顺序由数据保证，不靠排序）。"""
        rows = ac.families()
        gpt41 = next(i for i, row in enumerate(rows) if "gpt-4.1" in row["match"])
        gpt4 = next(i for i, row in enumerate(rows) if row["match"] == ["gpt-4"])
        self.assertLess(gpt41, gpt4)

    def test_family_lookup_reads_data(self):
        hit = ac._family_of("gpt-4.1-mini")
        self.assertIsNotNone(hit)
        self.assertEqual(hit[0], 1_047_576)
        self.assertIsNone(ac._family_of("qqq-unknown-model"))

    def test_spec_is_hot_reloadable(self):
        """改 JSON 就生效：加一家厂商不该动代码（mtime 缓存失效）。"""
        tmp = Path(tempfile.mkdtemp(prefix="win-"))
        try:
            (tmp / "_spec").mkdir()
            spec = tmp / "_spec" / "model_windows.json"
            spec.write_text(json.dumps({
                "schema": ac.SCHEMA, "default": 12_000,
                "families": [{"match": ["demo-x"], "tokens": 77_000, "label": "示例 77K"}],
            }), encoding="utf-8")
            old = config.WORKFLOW_DIR
            config.WORKFLOW_DIR = str(tmp)
            try:
                ac._CACHE.clear()
                self.assertEqual(ac._family_of("demo-x-1"), (77_000, "示例 77K"))
                self.assertEqual(ac.default_window(), 12_000)
                # 再改一次：不重启进程也要生效
                spec.write_text(json.dumps({
                    "schema": ac.SCHEMA, "default": 12_000,
                    "families": [{"match": ["demo-x"], "tokens": 88_000, "label": "示例 88K"}],
                }), encoding="utf-8")
                ac._CACHE.clear()
                self.assertEqual(ac._family_of("demo-x-1")[0], 88_000)
            finally:
                config.WORKFLOW_DIR = old
                ac._CACHE.clear()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_missing_spec_falls_back_without_raising(self):
        """表读不到只影响兜底值，不许让助手整条链路抛异常。"""
        old = config.WORKFLOW_DIR
        config.WORKFLOW_DIR = str(Path(tempfile.mkdtemp(prefix="empty-")))
        try:
            ac._CACHE.clear()
            self.assertEqual(ac.families(), [])
            self.assertEqual(ac.default_window(), ac.DEFAULT_WINDOW)
        finally:
            shutil.rmtree(config.WORKFLOW_DIR, ignore_errors=True)
            config.WORKFLOW_DIR = old
            ac._CACHE.clear()

    def test_broken_spec_falls_back(self):
        tmp = Path(tempfile.mkdtemp(prefix="bad-"))
        try:
            (tmp / "_spec").mkdir()
            (tmp / "_spec" / "model_windows.json").write_text("{not json", encoding="utf-8")
            old = config.WORKFLOW_DIR
            config.WORKFLOW_DIR = str(tmp)
            try:
                ac._CACHE.clear()
                self.assertEqual(ac.families(), [])
                self.assertEqual(ac.default_window(), ac.DEFAULT_WINDOW)
            finally:
                config.WORKFLOW_DIR = old
                ac._CACHE.clear()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class WindowResolutionTests(unittest.TestCase):
    """解析顺序：模型行声明 > 窗口表 > default。"""

    def setUp(self):
        ac._CACHE.clear()
        self.assertTrue(provider_store.upsert_provider({
            "id": "win-demo", "name": "窗口示例", "policy_id": "openai-compatible",
        }))
        provider_store.upsert_model({
            "id": "win-demo/demo-128k", "provider": "win-demo", "name": "demo-128k",
            "capability": "text", "context_window": 128_000,
        })
        provider_store.upsert_model({
            "id": "win-demo/gpt-4.1-mini", "provider": "win-demo", "name": "gpt-4.1-mini",
            "capability": "text",
        })

    def tearDown(self):
        for row in provider_store.models("win-demo"):
            provider_store.remove_model(row["id"])

    def test_declared_row_wins(self):
        got = ac.window_of({"provider_ref": "win-demo"}, "demo-128k")
        self.assertEqual(got["source"], "model")
        self.assertEqual(got["tokens"], 128_000)

    def test_table_used_when_row_is_silent(self):
        got = ac.window_of({"provider_ref": "win-demo"}, "gpt-4.1-mini")
        self.assertEqual(got["source"], "family")
        self.assertEqual(got["tokens"], 1_047_576)

    def test_unknown_name_uses_data_default(self):
        got = ac.window_of({"provider_ref": "win-demo"}, "totally-unknown-zzz")
        self.assertEqual(got["source"], "default")
        self.assertEqual(got["tokens"], ac.default_window())


class NoModelNamesInCoreTests(unittest.TestCase):
    """`app/` 里不许把型号名当判定依据（AGENTS §22 第 12 条）。"""

    NAMES = ("flux", "seedream", "seedance", "qwen-image", "kling", "sora", "krea",
             "nano-banana", "gpt-image", "midjourney", "doubao-seed", "wan2.6")

    def test_agent_context_has_no_vendor_names(self):
        src = Path(ac.__file__).read_text(encoding="utf-8")
        # 文档字符串里提厂商名不算判定，只看「出现在字符串里又参与比较」的那类词：
        # 窗口表搬走后这些词不该再出现在本模块的代码段里。
        body = re.sub(r'""".*?"""', "", src, flags=re.S)
        for name in self.NAMES:
            self.assertNotIn(name, body.lower(), f"agent_context 里还有型号名 {name}")

    def test_catalog_rank_has_no_vendor_names(self):
        from app import catalog_rank as cr
        body = re.sub(r'""".*?"""', "", Path(cr.__file__).read_text(encoding="utf-8"), flags=re.S)
        for name in self.NAMES:
            self.assertNotIn(name, body.lower(), f"catalog_rank 里还有型号名 {name}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
