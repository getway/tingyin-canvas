# -*- coding: utf-8 -*-
"""H3-03 Pika+Singularity 双采模板契约（离线）：结构/占位符/双采链完整性。"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.workflow_models import is_placeholder  # noqa: E402

WF = ROOT / "workflows/canvas/H3-03_Pika-Singularity_双采.json"
CFG = ROOT / "workflows/canvas/H3-03_Pika-Singularity_双采.config.json"


class PikaSingularityTemplateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.w = json.loads(WF.read_text(encoding="utf-8"))
        cls.cfg = json.loads(CFG.read_text(encoding="utf-8"))

    def test_all_links_resolve(self):
        for nid, node in self.w.items():
            for key, val in node["inputs"].items():
                if isinstance(val, list) and len(val) == 2 and isinstance(val[0], str):
                    self.assertIn(val[0], self.w, f"{nid}.{key} -> {val[0]} 不存在")

    def test_dual_sampling_chain(self):
        classes = [n["class_type"] for n in self.w.values()]
        for cls in ("SplitSigmas", "LTXVSeparateAVLatent", "LatentUpscaleBy",
                    "LTXVConcatAVLatent"):
            self.assertIn(cls, classes)
        self.assertEqual(classes.count("SamplerCustomAdvanced"), 2)
        # 一采吃 SplitSigmas 高段、二采吃低段
        self.assertEqual(self.w["125"]["inputs"]["sigmas"], ["320", 0])
        self.assertEqual(self.w["324"]["inputs"]["sigmas"], ["320", 1])
        # 二采 latent 来自放大合并，一采 latent 来自 ref2va
        self.assertEqual(self.w["324"]["inputs"]["latent_image"], ["323", 0])
        self.assertEqual(self.w["125"]["inputs"]["latent_image"], ["136", 1])
        # 解码吃二采输出
        self.assertEqual(self.w["122"]["inputs"]["samples"], ["324", 0])
        self.assertEqual(self.w["121"]["inputs"]["samples"], ["324", 0])

    def test_model_placeholders(self):
        names = {self.w[n]["inputs"][k] for n, k in
                 (("127", "unet_name"), ("145", "lora_name"),
                  ("310", "lora_name"), ("311", "lora_name"))}
        self.assertEqual(names, {
            "model-h3-singularity-v2.safetensors",
            "model-pika-h3-flex-turbo-4step.safetensors",
            "model-h3-lms-detail.safetensors",
            "model-h3-realism-people.safetensors",
        })
        for name in names:
            self.assertTrue(is_placeholder(name), name)

    def test_config_fields_and_locked(self):
        field_ids = {f["id"] for f in self.cfg["fields"]}
        self.assertIn("f_upscale", field_ids)
        locked = {(i["node"], i["input"]): i["value"] for i in self.cfg["locked"]}
        self.assertEqual(locked[("320", "step")], 4)
        self.assertEqual(self.cfg["outputs"]["primary"]["node"], "150")

    def test_nine_ref_slots(self):
        refs = [k for k in self.w["136"]["inputs"]
                if k.startswith("ref_images.ref_image_")]
        self.assertEqual(len(refs), 9)
        for i in range(9):
            self.assertEqual(self.w["136"]["inputs"][f"ref_images.ref_image_{i}"],
                             [str(201 + i), 0])
            self.assertEqual(self.w[str(201 + i)]["class_type"], "LoadImage")
        std = {s["var"] for s in self.cfg["standard"]}
        self.assertTrue({f"ref_image_{i}" for i in range(1, 10)} <= std)
        field_ids = {f["id"] for f in self.cfg["fields"]}
        self.assertTrue({f"f_img{i}" for i in range(1, 10)} <= field_ids)

    def test_builtin_entry_not_shipped(self):
        apps = json.loads((ROOT / "workflows/_spec/builtin_apps.json")
                          .read_text(encoding="utf-8"))["apps"]
        row = next(a for a in apps if a["id"] == "builtin/h3-pika-singularity-dual")
        self.assertFalse(row["ship"])
        self.assertEqual(row["capabilities"]["ref_slots"]["image"], 9)


if __name__ == "__main__":
    unittest.main()
