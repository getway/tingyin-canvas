# -*- coding: utf-8 -*-
"""任务D：ComfyUI 工作流导入/参数配置/模型映射/模板管理/控件/同步。

离线 mock：模型清单注入、ComfyUI 同步走粘贴 JSON 路径，不连真机、不占 GPU。
数据与工作流目录全部指到临时目录（_spec 从仓库拷一份），不碰主服务数据。

运行：python tests/test_comfy_workflow_d.py
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TEMP = Path(tempfile.mkdtemp(prefix="comfy_d_test_"))
os.environ["SIMPLE_HOME"] = ""
os.environ["SIMPLE_DATA_DIR"] = str(_TEMP / "data")
os.environ["SIMPLE_WORKFLOW_DIR"] = str(_TEMP / "workflows")
os.environ["SIMPLE_CANVAS_DIR"] = str(_TEMP / "data" / "canvases")
os.environ["SIMPLE_ASSET_DIR"] = str(_TEMP / "assets")
os.environ["SIMPLE_LOG_DIR"] = str(_TEMP / "logs")
(_TEMP / "workflows").mkdir(parents=True, exist_ok=True)
shutil.copytree(ROOT / "workflows" / "_spec", _TEMP / "workflows" / "_spec")

from app import (param_presets, param_studio, workflow_bridge,  # noqa: E402
                 workflow_exchange, workflow_import, workflow_model_map)

MOCK = {
    "1": {"class_type": "CheckpointLoaderSimple",
          "inputs": {"ckpt_name": "missing-model-xyz.safetensors"}},
    "2": {"class_type": "CLIPTextEncode",
          "inputs": {"text": "a cat", "clip": ["1", 1]}},
    "3": {"class_type": "CLIPTextEncode",
          "inputs": {"text": "blurry", "clip": ["1", 1]}},
    "4": {"class_type": "EmptyLatentImage",
          "inputs": {"width": 1024, "height": 1024, "batch_size": 1}},
    "5": {"class_type": "KSampler",
          "inputs": {"seed": 42, "steps": 20, "cfg": 7.0,
                     "sampler_name": "euler", "scheduler": "normal",
                     "denoise": 1.0, "model": ["8", 0], "positive": ["2", 0],
                     "negative": ["3", 0], "latent_image": ["4", 0]}},
    "6": {"class_type": "VAEDecode",
          "inputs": {"samples": ["5", 0], "vae": ["1", 2]}},
    "7": {"class_type": "SaveImage",
          "inputs": {"filename_prefix": "x", "images": ["6", 0]}},
    "8": {"class_type": "LoraLoader",
          "inputs": {"lora_name": "missing-lora.safetensors",
                     "strength_model": 0.8, "strength_clip": 0.8,
                     "model": ["1", 0], "clip": ["1", 1]}},
    "9": {"class_type": "LoadImage", "inputs": {"image": "ref.png"}},
}
INVENTORY = {"checkpoint": ["real-ckpt.safetensors"],
             "lora": ["real-lora.safetensors"]}


def _design(quota=None):
    fields = {}
    for nid, node in MOCK.items():
        for name, value in node["inputs"].items():
            if isinstance(value, list):
                continue
            fields[f"{nid}.{name}"] = {"mode": "fixed", "value": value}
    opens = {
        "2.text": {"var": "prompt", "label": "提示词", "group": "text",
                   "widget": "textarea", "type": "textarea", "value": "a cat"},
        "4.width": {"var": "width", "label": "宽", "group": "size",
                    "widget": "number", "type": "number", "value": 1024,
                    "min": 64, "max": 4096, "step": 8},
        "5.seed": {"var": "seed", "label": "随机种子", "group": "sampling",
                   "widget": "number", "type": "number", "value": 42},
        "5.steps": {"var": "steps", "label": "步数改名", "group": "sampling",
                    "widget": "number", "type": "number", "value": 24,
                    "min": 1, "max": 60, "step": 1},
        "5.cfg": {"var": "cfg", "label": "CFG改名", "group": "sampling",
                  "widget": "number", "type": "number", "value": 6.5,
                  "min": 0, "max": 20, "step": 0.5},
        "5.sampler_name": {"label": "采样方法", "group": "sampling",
                           "widget": "select", "type": "select",
                           "value": "dpmpp_2m",
                           "options": ["euler", "dpmpp_2m", "ddim"]},
        "1.ckpt_name": {"label": "大模型", "group": "model",
                        "widget": "select", "type": "select",
                        "value": "missing-model-xyz.safetensors",
                        "options": ["missing-model-xyz.safetensors",
                                    "real-ckpt.safetensors"]},
        "8.lora_name": {"label": "LoRA 模型", "group": "model",
                        "widget": "select", "type": "select",
                        "value": "missing-lora.safetensors",
                        "options": ["missing-lora.safetensors",
                                    "real-lora.safetensors"]},
        "8.strength_model": {"label": "LoRA 强度", "group": "model",
                             "widget": "number", "type": "number",
                             "value": 0.8, "min": 0, "max": 1.5, "step": 0.05},
        "9.image": {"var": "input_image", "label": "参考图", "group": "media",
                    "widget": "image", "type": "image", "value": "ref.png"},
    }
    for key, item in opens.items():
        fields[key] = {"mode": "open", **item}
    design = {"fields": fields, "order": list(fields)}
    if quota is not None:
        design["custom_quota"] = quota
    return design


class AnalyzeTest(unittest.TestCase):
    def test_suggest_and_model_map(self):
        out = workflow_exchange.analyze(MOCK, inventory=INVENTORY)
        suggest = {}
        for node in out["expert"]["nodes"]:
            for field in node.get("fields") or []:
                suggest[f"{node['id']}.{field['name']}"] = field.get("suggest") or {}
        self.assertEqual(suggest["5.steps"]["var"], "steps")
        self.assertEqual(suggest["5.cfg"]["var"], "cfg")
        self.assertEqual(suggest["5.sampler_name"]["widget"], "select")
        self.assertEqual(suggest["1.ckpt_name"]["group"], "model")
        self.assertEqual(suggest["8.lora_name"]["label"], "LoRA 模型")
        self.assertEqual(suggest["9.image"]["var"], "input_image")
        self.assertEqual(suggest["9.image"]["widget"], "image")
        rows = {r["value"]: r for r in out["model_map"]["rows"]}
        self.assertEqual(rows["missing-model-xyz.safetensors"]["status"],
                         "unmatched")
        self.assertEqual(rows["missing-model-xyz.safetensors"]["candidates"],
                         ["real-ckpt.safetensors"])
        self.assertEqual(rows["missing-lora.safetensors"]["candidates"],
                         ["real-lora.safetensors"])

    def test_ui_format_document(self):
        ui = {"nodes": [
            {"id": 1, "type": "CheckpointLoaderSimple",
             "widgets_values": {"ckpt_name": "missing-model-xyz.safetensors"}},
            {"id": 2, "type": "SaveImage",
             "widgets_values": {"filename_prefix": "x"},
             "inputs": [{"name": "images", "link": 1}]},
        ], "links": [[1, 1, 0, 2, 0, "IMAGE"]]}
        api, _notes = workflow_import.parse_document(ui)
        self.assertIn("1", api)
        self.assertEqual(api["1"]["class_type"], "CheckpointLoaderSimple")


class CompileDesignTest(unittest.TestCase):
    def test_open_config_roundtrip(self):
        contract, _notes, warnings = param_studio.compile_design(
            MOCK, {"workflow": "imported/mock.json", "title": "mock"},
            _design(quota=6))
        self.assertEqual(warnings, [])
        text = json.dumps(contract, ensure_ascii=False)
        for needle in ("步数改名", "CFG改名", "dpmpp_2m", "real-ckpt.safetensors",
                       "input_image"):
            self.assertIn(needle, text)
        panel = param_studio.panel_of(contract, MOCK)
        panel_text = json.dumps(panel, ensure_ascii=False)
        self.assertIn("步数改名", panel_text)
        self.assertIn("dpmpp_2m", panel_text)
        # 参考图槽默认值不得预填原作者文件名（current 是模板原值，仅供对照）
        self.assertEqual(panel["params"]["input_image"]["default"], "")
        decls = workflow_import.parameter_decls(contract)
        decl_text = json.dumps(decls, ensure_ascii=False)
        self.assertIn("步数改名", decl_text)
        self.assertIn("dpmpp_2m", decl_text)

    def test_quota_not_raised_downgrades(self):
        _contract, _notes, warnings = param_studio.compile_design(
            MOCK, {"workflow": "imported/mock.json", "title": "mock"},
            _design(quota=None))
        self.assertTrue(warnings, "未显式提升配额时应降级并警告")


class ModelMapTest(unittest.TestCase):
    def test_save_match_delete_and_default_untouched(self):
        default_file = ROOT / "workflows" / "_spec" / "model_map.default.json"
        before = hashlib.md5(default_file.read_bytes()).hexdigest() \
            if default_file.is_file() else ""
        workflow_model_map.save(
            {"missing-model-xyz.safetensors": "real-ckpt.safetensors"},
            endpoint_id="mock-ep", inventory=INVENTORY, workflow=MOCK)
        out = workflow_model_map.match(MOCK, inventory=INVENTORY,
                                       endpoint_id="mock-ep")
        rows = {r["value"]: r for r in out["rows"]}
        self.assertEqual(rows["missing-model-xyz.safetensors"]["status"],
                         "mapped")
        self.assertEqual(rows["missing-lora.safetensors"]["status"],
                         "unmatched")
        with self.assertRaises(Exception):
            workflow_model_map.save(
                {"missing-lora.safetensors": "not-in-list.safetensors"},
                endpoint_id="mock-ep", inventory=INVENTORY, workflow=MOCK)
        workflow_model_map.save({"missing-model-xyz.safetensors": ""},
                                endpoint_id="mock-ep", inventory=INVENTORY,
                                workflow=MOCK)
        out = workflow_model_map.match(MOCK, inventory=INVENTORY,
                                       endpoint_id="mock-ep")
        rows = {r["value"]: r for r in out["rows"]}
        self.assertEqual(rows["missing-model-xyz.safetensors"]["status"],
                         "unmatched")
        if before:
            self.assertEqual(
                hashlib.md5(default_file.read_bytes()).hexdigest(), before)


class TemplateManageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report = workflow_import.import_workflow(
            MOCK, title="mock 模板", name="mock-template")
        cls.model_id = cls.report["model"]["id"]

    def test_duplicate_independent_and_disabled(self):
        out = workflow_import.duplicate_model(self.model_id)
        copy = out["model"]
        self.assertNotEqual(copy["id"], self.model_id)
        self.assertFalse(copy.get("enabled", True))
        self.assertNotEqual(copy.get("workflow"),
                            self.report["model"].get("workflow"))

    def test_trial_sample_no_submit(self):
        out = workflow_import.trial_sample(self.model_id,
                                           inventory=INVENTORY)
        self.assertFalse(out["submitted"])
        self.assertIn("missing-model-xyz.safetensors",
                      out.get("unmatched_models") or [])
        hit = workflow_import.trial_sample(
            self.model_id,
            inventory={"checkpoint": ["missing-model-xyz.safetensors"],
                       "lora": ["missing-lora.safetensors"]})
        self.assertTrue(hit["ok"], hit)


class PresetTest(unittest.TestCase):
    def test_crud(self):
        param_presets.save_preset("custom/x", "竖屏",
                                  {"prompt": "cat", "steps": 24,
                                   "slot": ["should-drop"]})
        rows = param_presets.list_presets("custom/x")
        self.assertEqual(len(rows), 1)
        self.assertNotIn("slot", rows[0]["params"])
        param_presets.save_preset("custom/x", "竖屏", {"steps": 30})
        rows = param_presets.list_presets("custom/x")
        self.assertEqual(rows[0]["params"]["steps"], 30)
        param_presets.delete_preset("custom/x", "竖屏")
        self.assertEqual(param_presets.list_presets("custom/x"), [])
        with self.assertRaises(param_presets.PresetError):
            param_presets.save_preset("custom/x", "空", {})


class BridgeSyncTest(unittest.TestCase):
    def test_diff_preview_apply_rollback(self):
        report = workflow_import.import_workflow(
            MOCK, title="sync 模板", name="sync-template")
        rel = report["model"]["workflow"]
        changed = json.loads(json.dumps(MOCK))
        changed["5"]["inputs"]["steps"] = 33
        changed["10"] = {"class_type": "PreviewImage",
                         "inputs": {"images": ["6", 0]}}
        del changed["9"]
        diff = workflow_bridge.diff_workflows(MOCK, changed)
        self.assertTrue(diff["changed"])
        self.assertEqual(diff["summary"]["added"], 1)
        self.assertEqual(diff["summary"]["removed"], 1)
        self.assertTrue(any(r["input"] == "steps"
                            for r in diff["param_changes"]))
        preview = workflow_bridge.preview_sync(rel, changed)
        self.assertTrue(preview["diff"]["changed"])
        applied = workflow_bridge.apply_sync(rel, changed)
        self.assertTrue(applied["applied"])
        self.assertTrue(applied["backup_id"])
        on_disk = json.loads(
            (_TEMP / "workflows" / rel).read_text(encoding="utf-8"))
        self.assertEqual(on_disk["5"]["inputs"]["steps"], 33)
        rolled = workflow_bridge.rollback_sync(applied["backup_id"])
        self.assertTrue(rolled["ok"])
        on_disk = json.loads(
            (_TEMP / "workflows" / rel).read_text(encoding="utf-8"))
        self.assertEqual(on_disk["5"]["inputs"]["steps"], 20)


class FrontendStaticTest(unittest.TestCase):
    def _read(self, rel):
        return (ROOT / rel).read_text(encoding="utf-8")

    def test_exchange_embed_and_diff(self):
        html = self._read("static/workflow-exchange.html")
        js = self._read("static/js/workflow-exchange.js")
        self.assertIn('id="exComfyFrame"', html)
        self.assertIn("粘贴 JSON 同步", html)
        self.assertIn("sync-preview", js)
        self.assertIn("sync-apply", js)
        self.assertIn("sync-rollback", js)
        self.assertIn("modelMapSave", html)
        self.assertIn("wmSearch", html)

    def test_controls_and_dirty(self):
        self.assertIn("data-param-range", self._read("static/js/model-app.js"))
        self.assertIn("presetSave", self._read("static/model-app.html"))
        self.assertIn("param-switch", self._read("static/js/model-app.js"))
        panel = self._read("static/js/param-panel.js")
        self.assertIn("confirmDiscard", panel)
        self.assertIn("pp-img-slot", panel)
        self.assertIn("beforeunload", panel)
        models = self._read("static/js/workflow-models.js")
        self.assertIn("duplicateModel", models)
        self.assertIn("trialModel", models)


if __name__ == "__main__":
    unittest.main(verbosity=2)
