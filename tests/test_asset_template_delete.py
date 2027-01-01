# -*- coding: utf-8 -*-
"""资产库「提示词模板」自定义删除（隐藏）与恢复测试（隔离 SIMPLE_HOME）。"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

_TMP_HOME = tempfile.mkdtemp(prefix="ty-asset-tpl-del-")
os.environ["SIMPLE_HOME"] = _TMP_HOME
os.environ["SIMPLE_HOST"] = "127.0.0.1"
os.environ["SIMPLE_PORT"] = "0"

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient

from app import asset_template_state, asset_templates, config as app_config
from app.main import app

assert app_config.DATA_DIR.resolve().is_relative_to(Path(_TMP_HOME).resolve()), "SIMPLE_HOME isolation failed"


class TestAssetTemplateDelete(unittest.TestCase):
    def setUp(self):
        asset_template_state.restore_all()
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def test_single_delete_persists_and_restore(self):
        r0 = self.client.get("/api/asset-templates?include_hidden=true")
        self.assertEqual(r0.status_code, 200)
        all_ids = [t["id"] for t in r0.json()["templates"]]
        self.assertIn("four-view-character", all_ids)
        self.assertEqual(r0.json()["hidden_count"], 0)

        # 删除未知 ID → 404
        r_bad = self.client.delete("/api/asset-templates/no-such-tpl")
        self.assertEqual(r_bad.status_code, 404)

        # 删除单条
        r_del = self.client.delete("/api/asset-templates/four-view-character")
        self.assertEqual(r_del.status_code, 200)
        self.assertEqual(r_del.json()["hidden_count"], 1)

        # 列表不再返回已删除模板；include_hidden=true 可见于 hidden
        r1 = self.client.get("/api/asset-templates")
        self.assertNotIn("four-view-character", [t["id"] for t in r1.json()["templates"]])
        self.assertEqual(r1.json()["hidden_count"], 1)

        r1_h = self.client.get("/api/asset-templates?include_hidden=true")
        self.assertIn("four-view-character", [t["id"] for t in r1_h.json()["hidden"]])

        # 渲染旧链接仍可用（不破坏兼容性）
        r_ren = self.client.post(
            "/api/asset-templates/render",
            json={"id": "four-view-character", "values": {"人物描述": "银发少女"}},
        )
        self.assertEqual(r_ren.status_code, 200)

        # 恢复
        r_res = self.client.post("/api/asset-templates/four-view-character/restore")
        self.assertEqual(r_res.status_code, 200)
        self.assertEqual(r_res.json()["hidden_count"], 0)
        r2 = self.client.get("/api/asset-templates")
        self.assertIn("four-view-character", [t["id"] for t in r2.json()["templates"]])

    def test_batch_delete_and_restore_all(self):
        tpls = asset_templates.list_templates()
        pick = [tpls[0]["id"], tpls[1]["id"]]
        r_bad = self.client.post("/api/asset-templates/batch-delete", json={"ids": "not-a-list"})
        self.assertEqual(r_bad.status_code, 400)

        r_batch = self.client.post(
            "/api/asset-templates/batch-delete",
            json={"ids": pick + ["missing-id"]},
        )
        self.assertEqual(r_batch.status_code, 200)
        body = r_batch.json()
        self.assertEqual(body["hidden_count"], 2)
        self.assertEqual(body["missing"], ["missing-id"])

        r_all = self.client.post("/api/asset-templates/restore-all")
        self.assertEqual(r_all.status_code, 200)
        self.assertEqual(r_all.json()["hidden_count"], 0)

    def test_corrupt_state_file_degrades_safely(self):
        p = app_config.DATA_DIR / "asset_templates_hidden.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("{invalid json", encoding="utf-8")
        self.assertEqual(asset_template_state.hidden_ids(), [])

    def test_preview_set_persist_validate_and_clear(self):
        # 拒绝外部链接与路径穿越
        for bad in ("https://evil.example/x.png", "//evil.example/x.png", "/assets/output/../secret.png", "javascript:alert(1)"):
            r_bad = self.client.post(
                "/api/asset-templates/four-view-character/preview",
                json={"url": bad},
            )
            self.assertEqual(r_bad.status_code, 400, f"should reject {bad}: {r_bad.text}")

        # 未知模板 404
        r_404 = self.client.post(
            "/api/asset-templates/no-such-tpl/preview",
            json={"url": "/assets/input/demo.png"},
        )
        self.assertEqual(r_404.status_code, 404)

        # 设置合法本地预览图
        r_set = self.client.post(
            "/api/asset-templates/four-view-character/preview",
            json={"url": "/assets/input/demo_preview.png"},
        )
        self.assertEqual(r_set.status_code, 200)
        self.assertEqual(r_set.json()["preview"], "/assets/input/demo_preview.png")

        # 列表回读
        r_list = self.client.get("/api/asset-templates")
        four = next(t for t in r_list.json()["templates"] if t["id"] == "four-view-character")
        self.assertEqual(four["preview"], "/assets/input/demo_preview.png")
        self.assertTrue(four["has_custom_preview"])

        # 删除后再恢复：预览图不能丢
        self.client.delete("/api/asset-templates/four-view-character")
        self.client.post("/api/asset-templates/four-view-character/restore")
        r_after = self.client.get("/api/asset-templates")
        four2 = next(t for t in r_after.json()["templates"] if t["id"] == "four-view-character")
        self.assertEqual(four2["preview"], "/assets/input/demo_preview.png")

        # 清除预览图
        r_clr = self.client.delete("/api/asset-templates/four-view-character/preview")
        self.assertEqual(r_clr.status_code, 200)
        r_list2 = self.client.get("/api/asset-templates")
        four3 = next(t for t in r_list2.json()["templates"] if t["id"] == "four-view-character")
        self.assertEqual(four3["preview"], "")
        self.assertFalse(four3["has_custom_preview"])


if __name__ == "__main__":
    unittest.main()
