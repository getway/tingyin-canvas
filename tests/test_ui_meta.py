# -*- coding: utf-8 -*-
"""资产元数据层用例：任务模式分类 + ui_meta 覆盖存储 + 路由契约。

不联网，按 test_tela_studio.py 的口径把 SIMPLE_HOME 指向临时目录再 import app。
运行：python tests/test_ui_meta.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TEMP_ROOT = Path(tempfile.mkdtemp(prefix="ui-meta-test-"))
os.environ["SIMPLE_HOME"] = str(_TEMP_ROOT)
os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")
os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP_ROOT / "assets")
os.environ["SIMPLE_LOG_DIR"] = str(_TEMP_ROOT / "logs")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import routes_ui_meta, ui_meta, ui_modes  # noqa: E402


def _row(**kw) -> dict:
    row = {"id": "demo/model", "label": "Demo", "capability": "image", "ops": []}
    row.update(kw)
    return row


class ModeClassifyTests(unittest.TestCase):
    def test_taxonomy_has_eleven_user_modes(self) -> None:
        ids = [m["id"] for m in ui_modes.taxonomy()]
        self.assertEqual(len(ids), 11)
        self.assertEqual(ids[0], "image.t2i")
        self.assertIn("video.vedit", ids)
        self.assertIn("audio.gen", ids)
        self.assertNotIn("text.gen", ids)

    def test_image_modes(self) -> None:
        self.assertEqual(ui_modes.classify(_row())["mode"], "image.t2i")
        self.assertEqual(
            ui_modes.classify(_row(ops=["image.edit"], role_specs={"source": {}}))["mode"],
            "image.edit")
        multi = _row(ops=["image.edit"], inputs={"images": {"max": 3}})
        self.assertEqual(ui_modes.classify(multi)["mode"], "image.multi_edit")
        self.assertEqual(
            ui_modes.classify(_row(label="一键扩图", ops=["image.edit"]))["mode"],
            "image.outpaint")
        self.assertEqual(
            ui_modes.classify(_row(params={"mask_image": {}}, ops=["image.edit"]))["mode"],
            "image.inpaint")

    def test_video_modes(self) -> None:
        base = dict(capability="video")
        self.assertEqual(ui_modes.classify(_row(**base))["mode"], "video.t2v")
        self.assertEqual(
            ui_modes.classify(_row(**base, ops=["video.i2v"],
                                   role_specs={"first_frame": {}}))["mode"],
            "video.i2v")
        self.assertEqual(
            ui_modes.classify(_row(**base, ops=["video.flf2v"],
                                   role_specs={"first_frame": {}, "last_frame": {}}))["mode"],
            "video.flf2v")
        self.assertEqual(
            ui_modes.classify(_row(**base, ops=["video.r2v"],
                                   role_specs={"subject": {}}))["mode"],
            "video.r2v")
        self.assertEqual(
            ui_modes.classify(_row(**base, ops=["video.t2v"],
                                   inputs={"videos": {"max": 1}}))["mode"],
            "video.vedit")
        self.assertEqual(
            ui_modes.classify(_row(**base, label="动作复刻换脸"))["mode"], "video.vedit")

    def test_audio_and_text(self) -> None:
        self.assertEqual(ui_modes.classify(_row(capability="audio"))["mode"], "audio.gen")
        self.assertEqual(ui_modes.classify(_row(capability="text", ops=["text.chat"]))["mode"],
                         "text.gen")


class UiMetaStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        ui_meta.save(ui_meta._empty())

    def test_alias_and_restore(self) -> None:
        item = ui_meta.update("custom/foo", {"userAlias": "  我的应用  "})
        self.assertEqual(item["userAlias"], "我的应用")
        eff = ui_meta.effective(_row(id="custom/foo", label="原始名"), item)
        self.assertEqual(eff["display_name"], "我的应用")
        self.assertEqual(eff["raw_name"], "原始名")
        cleared = ui_meta.update("custom/foo", {"userAlias": ""})
        self.assertNotIn("userAlias", cleared)
        eff2 = ui_meta.effective(_row(id="custom/foo", label="原始名"), cleared)
        self.assertEqual(eff2["display_name"], "原始名")

    def test_manual_mode_survives_auto_refresh_and_resets(self) -> None:
        item = ui_meta.update("custom/foo", {"mode": "image.outpaint"})
        self.assertTrue(item["modeManual"])
        eff = ui_meta.effective(_row(id="custom/foo", ops=["image.edit"]), item)
        self.assertEqual(eff["mode"], "image.outpaint")
        self.assertEqual(eff["auto_mode"], "image.edit")
        self.assertTrue(eff["mode_manual"])
        # 清除 mode 回到自动分类
        cleared = ui_meta.update("custom/foo", {"mode": ""})
        self.assertNotIn("mode", cleared)
        eff2 = ui_meta.effective(_row(id="custom/foo", ops=["image.edit"]), cleared)
        self.assertEqual(eff2["mode"], "image.edit")
        self.assertFalse(eff2["mode_manual"])

    def test_reset_flag_and_validation(self) -> None:
        ui_meta.update("custom/foo", {"userAlias": "甲", "shortDesc": "一句话"})
        self.assertEqual(ui_meta.update("custom/foo", {"reset": True}), {})
        self.assertEqual(ui_meta.items(), {})
        with self.assertRaises(ValueError):
            ui_meta.update("custom/foo", {"mode": "nope.mode"})
        with self.assertRaises(ValueError):
            ui_meta.update("custom/foo", {"userAlias": "很" * 41})
        with self.assertRaises(ValueError):
            ui_meta.update("", {"userAlias": "x"})

    def test_file_is_written_atomically_and_survives_reload(self) -> None:
        ui_meta.update("custom/foo", {"shortDesc": "冷调人像"})
        raw = ui_meta.path().read_text(encoding="utf-8")
        self.assertIn("冷调人像", raw)
        self.assertIn("custom/foo", ui_meta.items())


class UiMetaRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        ui_meta.save(ui_meta._empty())
        app = FastAPI()
        app.include_router(routes_ui_meta.router)
        self.client = TestClient(app)

    def test_get_put_delete_roundtrip(self) -> None:
        res = self.client.get("/api/ui-meta")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(res.json()["modes"]), 11)
        self.assertEqual(res.json()["items"], {})

        res = self.client.put("/api/ui-meta/custom%2Ffoo", json={
            "userAlias": "白底图", "shortDesc": "电商白底", "mode": "image.inpaint"})
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["item"]["userAlias"], "白底图")
        self.assertEqual(body["item"]["mode"], "image.inpaint")

        self.assertEqual(self.client.put("/api/ui-meta/custom%2Ffoo",
                                         json={"mode": "bad"}).status_code, 400)
        res = self.client.delete("/api/ui-meta/custom%2Ffoo")
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.json()["removed"])

    def test_assets_cover_catalog(self) -> None:
        res = self.client.get("/api/ui-meta/assets")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertIsInstance(body["assets"], dict)
        for mid, item in body["assets"].items():
            self.assertEqual(item["id"], mid)
            self.assertIn(item["mode"], ui_modes.MODE_IDS)


if __name__ == "__main__":
    unittest.main(verbosity=2)
